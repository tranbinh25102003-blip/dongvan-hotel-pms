BEGIN;
CREATE TABLE IF NOT EXISTS public.pms_fin_controls (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK(kind IN ('statement','notice','bank','ota','opening','receipt','issue','count','adjust','reverse')),
  ref text NOT NULL, day date NOT NULL, actor text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  request jsonb NOT NULL, detail jsonb NOT NULL, UNIQUE(kind,ref)
);
ALTER TABLE public.pms_fin_controls ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pms_fin_controls FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public._pms_controls_rows() RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
 SELECT coalesce(jsonb_agg(detail || jsonb_build_object('seq',seq,'kind',kind,'ref',ref,'day',day,'actor',actor,'createdAt',created_at) ORDER BY seq),'[]')
 FROM public.pms_fin_controls
$$;
REVOKE ALL ON FUNCTION public._pms_controls_rows() FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.pms_control_get_state(p_session_token text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE s jsonb;
BEGIN
 PERFORM pg_advisory_xact_lock_shared(72839104);
 s:=public.pms_get_state(p_session_token=>p_session_token);
 IF (s->>'ok')::boolean AND public._pms_role_has_permission(s->'user'->>'role','reports:management') AND jsonb_typeof(s->'financeState')='object' THEN
   s:=jsonb_set(s,'{financeState,controlsV23}',public._pms_controls_rows());
 END IF;
 RETURN s;
END $$;

-- Request replay, source reads, cost calculation and commit share the PMS transaction lock.
CREATE OR REPLACE FUNCTION public.pms_control_commit(p_items jsonb,p_version bigint,p_preview boolean DEFAULT true,p_session_token text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
 u jsonb; f jsonb; gl jsonb; entity text; ver bigint; item jsonb; k text; r text; dt date; d jsonb;
 prev public.pms_fin_controls%ROWTYPE; parent public.pms_fin_controls%ROWTYPE;
 qty bigint; val bigint; onhand bigint; worth bigint; sku text; unit text; category text;
 tx jsonb; tid text; signed_amount numeric; bank_total numeric; gross numeric; fee numeric; refund numeric;
 invoice jsonb; line jsonb; ids jsonb; booking_ids jsonb; tax_refs jsonb; channel text;
 strow jsonb; closing numeric; opening numeric; startday date; endday date; notice jsonb;
 result jsonb:='[]'; n int:=0; fingerprint jsonb; who text;
BEGIN
 u:=public._pms_require_session(p_session_token,'reports:management');
 PERFORM pg_advisory_xact_lock(72839104);
 IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'Lô cần từ 1 đến 500 dòng'; END IF;
 SELECT coalesce((value->>'version')::bigint,0) INTO ver FROM public.pms_meta WHERE key='store_version';
 f:=public._pms_read_finance_state();
 gl:=public.pms_gl_get_state(p_session_token=>p_session_token);
 IF (gl->>'ok')::boolean IS DISTINCT FROM true OR jsonb_typeof(gl->'enterpriseGlState'->'periods') IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Chưa xác minh trạng thái kỳ kế toán'; END IF;
 entity:=gl->'enterpriseGlState'->>'activeEntityId';
 IF nullif(entity,'') IS NULL OR jsonb_array_length(gl->'enterpriseGlState'->'entities') IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'Cần ánh xạ chính xác một doanh nghiệp cho khách sạn'; END IF;
 who:=coalesce(u->>'staffName',u->>'username');
 BEGIN
 FOR item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
   k:=item->>'kind';r:=btrim(item->>'ref');dt:=(item->>'day')::date;d:='{}';fingerprint:=item;
   IF coalesce(nullif(item->>'currency',''),'VND')<>'VND' THEN RAISE EXCEPTION 'Chỉ hỗ trợ sổ VND'; END IF;
   IF coalesce(k,'') NOT IN ('statement','notice','bank','ota','opening','receipt','issue','count','adjust','reverse') OR nullif(r,'') IS NULL OR length(r)>100 OR dt IS NULL OR dt>(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN RAISE EXCEPTION 'Sai nghiệp vụ, mã hoặc ngày'; END IF;
   SELECT * INTO prev FROM public.pms_fin_controls WHERE kind=k AND ref=r;
   IF FOUND THEN
     IF prev.request<>fingerprint THEN RAISE EXCEPTION 'Mã % đã dùng với dữ liệu khác',r; END IF;
     result:=result||jsonb_build_array(prev.detail||jsonb_build_object('kind',k,'ref',r,'existing',true)); CONTINUE;
   END IF;
   IF ver IS DISTINCT FROM p_version THEN RAISE EXCEPTION 'Dữ liệu đã thay đổi. Tải lại và xem trước.'; END IF;
   IF gl->'enterpriseGlState'->'periods'->(entity||':'||to_char(dt,'YYYY-MM'))->>'status'='locked' THEN RAISE EXCEPTION 'Kỳ kế toán đã khóa'; END IF;
   IF k='reverse' THEN
     SELECT * INTO parent FROM public.pms_fin_controls WHERE kind=item->>'sourceKind' AND ref=item->>'sourceRef';
     IF NOT FOUND OR parent.kind='reverse' OR dt<parent.day OR nullif(btrim(item->>'reason'),'') IS NULL THEN RAISE EXCEPTION 'Thiếu chứng từ gốc hoặc lý do đảo'; END IF;
     IF EXISTS(SELECT 1 FROM public.pms_fin_controls WHERE kind='reverse' AND detail->>'sourceSeq'=parent.seq::text) THEN RAISE EXCEPTION 'Chứng từ đã đảo'; END IF;
     IF parent.kind='bank' AND EXISTS(SELECT 1 FROM public.pms_fin_controls a WHERE a.kind='ota' AND a.detail->>'bankRef'=parent.ref AND NOT EXISTS(SELECT FROM public.pms_fin_controls x WHERE x.detail->>'sourceSeq'=a.seq::text)) THEN RAISE EXCEPTION 'Đảo đối soát OTA liên quan trước'; END IF;
     IF parent.kind IN ('statement','notice','count') AND EXISTS(SELECT FROM public.pms_fin_controls a WHERE
          ((parent.kind='statement' AND a.kind='bank' AND a.detail->>'statement'=parent.ref) OR
          (parent.kind='notice' AND a.kind='ota' AND a.detail->>'notice'=parent.ref) OR
          (parent.kind='count' AND a.kind='adjust' AND a.detail->>'countRef'=parent.ref))
          AND NOT EXISTS(SELECT FROM public.pms_fin_controls x WHERE x.detail->>'sourceSeq'=a.seq::text)) THEN RAISE EXCEPTION 'Đảo nghiệp vụ phụ thuộc trước'; END IF;
     IF parent.kind IN ('opening','receipt','issue','adjust') AND EXISTS(SELECT 1 FROM public.pms_fin_controls a WHERE a.detail->>'sku'=parent.detail->>'sku' AND (a.day>dt OR (a.seq>parent.seq AND a.kind IN ('opening','receipt','issue','adjust','count') AND NOT EXISTS(SELECT FROM public.pms_fin_controls x WHERE x.detail->>'sourceSeq'=a.seq::text)))) THEN RAISE EXCEPTION 'Đảo các phiếu kho mới hơn trước'; END IF;
     d:=parent.detail||jsonb_build_object('sourceSeq',parent.seq,'sourceKind',parent.kind,'sourceRef',parent.ref,'reason',item->>'reason','qty',-coalesce((parent.detail->>'qty')::bigint,0),'value',-coalesce((parent.detail->>'value')::bigint,0));
   ELSIF k='statement' THEN
     opening:=(item->>'opening')::bigint; closing:=(item->>'closing')::bigint; startday:=(item->>'from')::date;endday:=dt;
     IF opening IS NULL OR closing IS NULL OR startday IS NULL OR startday>endday OR jsonb_typeof(item->'lines') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Thiếu kỳ hoặc tổng sao kê'; END IF;
     IF EXISTS(SELECT FROM public.pms_fin_controls a WHERE a.kind='statement' AND daterange((a.detail->>'from')::date,a.day,'[]') && daterange(startday,endday,'[]') AND NOT EXISTS(SELECT FROM public.pms_fin_controls x WHERE x.detail->>'sourceSeq'=a.seq::text)) THEN RAISE EXCEPTION 'Kỳ sao kê ngân hàng chồng lấn'; END IF;
     IF EXISTS(SELECT FROM jsonb_array_elements(item->'lines') l WHERE nullif(btrim(l->>'ref'),'') IS NULL OR (l->>'amount')::bigint IS NULL OR (l->>'amount')::bigint=0 OR (l->>'day')::date IS NULL OR (l->>'day')::date NOT BETWEEN startday AND endday) OR
        (SELECT count(*)<>count(DISTINCT l->>'ref') FROM jsonb_array_elements(item->'lines') l) THEN RAISE EXCEPTION 'Dòng sao kê thiếu dữ liệu hoặc trùng mã'; END IF;
     IF opening+(SELECT coalesce(sum((l->>'amount')::bigint),0) FROM jsonb_array_elements(item->'lines') l)<>closing THEN RAISE EXCEPTION 'Đầu kỳ + các dòng ký dấu khác cuối kỳ'; END IF;
     d:=jsonb_build_object('from',startday,'opening',opening,'closing',closing,'lines',item->'lines');
   ELSIF k='notice' THEN
     channel:=lower(btrim(item->>'channel')); gross:=(item->>'gross')::bigint;fee:=(item->>'fee')::bigint;refund:=(item->>'refund')::bigint;val:=(item->>'net')::bigint;
     IF coalesce(channel,'') NOT IN ('booking','agoda','airbnb','expedia','traveloka') OR gross IS NULL OR fee IS NULL OR refund IS NULL OR val IS NULL OR gross<0 OR fee<0 OR refund<0 OR gross-fee-refund<>val THEN RAISE EXCEPTION 'Bảng kê OTA thiếu hoặc sai tổng'; END IF;
     IF jsonb_typeof(item->'lines') IS DISTINCT FROM 'array' OR jsonb_array_length(item->'lines')=0 OR
        EXISTS(SELECT FROM jsonb_array_elements(item->'lines') l WHERE nullif(btrim(l->>'otaRef'),'') IS NULL OR nullif(btrim(l->>'bookingId'),'') IS NULL OR
        (l->>'gross')::bigint IS NULL OR (l->>'fee')::bigint IS NULL OR (l->>'refund')::bigint IS NULL OR least((l->>'gross')::bigint,(l->>'fee')::bigint,(l->>'refund')::bigint)<0) OR
        (SELECT count(*)<>count(DISTINCT (l->>'otaRef',l->>'bookingId')) OR sum((l->>'gross')::bigint)<>gross OR sum((l->>'fee')::bigint)<>fee OR sum((l->>'refund')::bigint)<>refund FROM jsonb_array_elements(item->'lines') l)
     THEN RAISE EXCEPTION 'Chi tiết từng mã OTA phải cộng đúng số gộp, phí và hoàn trên bảng kê'; END IF;
     d:=jsonb_build_object('channel',channel,'gross',gross,'fee',fee,'refund',refund,'net',val,'lines',item->'lines');
   ELSIF k='bank' THEN
     SELECT l INTO strow FROM public.pms_fin_controls a CROSS JOIN LATERAL jsonb_array_elements(a.detail->'lines') l WHERE a.kind='statement' AND a.ref=item->>'statement' AND l->>'ref'=item->>'lineRef' AND NOT EXISTS(SELECT FROM public.pms_fin_controls x WHERE x.detail->>'sourceSeq'=a.seq::text);
     IF strow IS NULL OR (strow->>'day')::date<>dt OR (strow->>'amount')::bigint IS DISTINCT FROM (item->>'amount')::bigint OR EXISTS(SELECT FROM public.pms_fin_controls a WHERE kind='bank' AND a.detail->>'statement'=item->>'statement' AND a.detail->>'lineRef'=item->>'lineRef' AND NOT EXISTS(SELECT FROM public.pms_fin_controls x WHERE x.detail->>'sourceSeq'=a.seq::text)) THEN RAISE EXCEPTION 'Dòng sao kê thiếu, sai số hoặc đã ghép'; END IF;
     ids:=item->'txIds';
     IF jsonb_typeof(ids) IS DISTINCT FROM 'array' OR jsonb_array_length(ids)=0 OR jsonb_array_length(ids)<>(SELECT count(DISTINCT x) FROM jsonb_array_elements_text(ids) x) THEN RAISE EXCEPTION 'Chọn các phiếu duy nhất trên sổ quỹ'; END IF;
     bank_total:=0;gross:=0;fee:=0;refund:=0;booking_ids:='[]';tax_refs:='[]';
     FOR tid IN SELECT * FROM jsonb_array_elements_text(ids) LOOP
       IF EXISTS(SELECT 1 FROM public.pms_fin_controls a WHERE kind='bank' AND a.detail->'txIds' ? tid AND NOT EXISTS(SELECT 1 FROM public.pms_fin_controls x WHERE x.detail->>'sourceSeq'=a.seq::text)) THEN RAISE EXCEPTION 'Phiếu % đã đối soát với sao kê khác',tid; END IF;
       SELECT t INTO tx FROM jsonb_array_elements(f->'transactions') t WHERE t->>'id'=tid AND coalesce(t->>'status','posted')<>'voided';
       IF NOT FOUND OR tx->>'receivedDate' IS NULL OR abs((tx->>'receivedDate')::date-dt)>7 THEN RAISE EXCEPTION 'Sai phiếu hoặc lệch ngày quá 7 ngày, cần rà soát'; END IF;
       signed_amount:=(tx->>'amount')::numeric;
       IF tx->>'txType'='fund_transfer' AND tx->>'fromFundId'='bank_main' THEN signed_amount:=-signed_amount;
       ELSIF tx->>'txType'='fund_transfer' AND tx->>'toFundId'='bank_main' THEN NULL;
       ELSIF tx->>'fundId' IS DISTINCT FROM 'bank_main' THEN RAISE EXCEPTION 'Phiếu không thuộc ngân hàng';
       ELSIF tx->>'txType'='customer_payment' OR (tx->>'txType'='legacy_payment' AND tx->>'legacyStatus'='reconciled') THEN
         gross:=gross+signed_amount;booking_ids:=booking_ids||jsonb_build_array(tx->>'bookingId');
       ELSIF tx->>'txType'='supplier_payment' THEN
         fee:=fee+signed_amount;signed_amount:=-signed_amount;tax_refs:=tax_refs||jsonb_build_array(coalesce(tx->>'invoiceId',tx->>'supplierInvoiceId'));
       ELSIF tx->>'txType'='customer_refund' THEN refund:=refund+signed_amount;signed_amount:=-signed_amount;booking_ids:=booking_ids||jsonb_build_array(tx->>'bookingId');
       ELSIF tx->>'txType'<>'balance_adjustment' THEN RAISE EXCEPTION 'Loại phiếu chưa hỗ trợ'; END IF;
       bank_total:=bank_total+signed_amount;
     END LOOP;
     IF nullif(item->>'amount','') IS NULL OR bank_total IS DISTINCT FROM (item->>'amount')::bigint OR bank_total=0 THEN RAISE EXCEPTION 'Sao kê và tổng phiếu ngân hàng chưa khớp'; END IF;
     d:=jsonb_build_object('statement',item->>'statement','lineRef',item->>'lineRef','amount',bank_total,'txIds',ids,'bookingIds',booking_ids,'invoiceIds',tax_refs,'gross',gross,'fee',fee,'refund',refund);
   ELSIF k='ota' THEN
     SELECT * INTO parent FROM public.pms_fin_controls a WHERE kind='bank' AND ref=item->>'bankRef' AND NOT EXISTS(SELECT FROM public.pms_fin_controls x WHERE x.detail->>'sourceSeq'=a.seq::text);
     IF NOT FOUND THEN RAISE EXCEPTION 'Cần dòng sao kê đã khớp'; END IF;
     IF EXISTS(SELECT FROM public.pms_fin_controls a WHERE kind='ota' AND detail->>'bankRef'=parent.ref AND NOT EXISTS(SELECT FROM public.pms_fin_controls x WHERE x.detail->>'sourceSeq'=a.seq::text)) THEN RAISE EXCEPTION 'Sao kê đã gắn bảng thanh toán OTA'; END IF;
     SELECT a.detail INTO notice FROM public.pms_fin_controls a WHERE kind='notice' AND a.ref=item->>'notice' AND a.day<=dt AND NOT EXISTS(SELECT FROM public.pms_fin_controls x WHERE x.detail->>'sourceSeq'=a.seq::text);
     IF notice IS NULL OR parent.day>dt OR EXISTS(SELECT FROM public.pms_fin_controls a WHERE kind='ota' AND a.detail->>'notice'=item->>'notice' AND NOT EXISTS(SELECT FROM public.pms_fin_controls x WHERE x.detail->>'sourceSeq'=a.seq::text)) THEN RAISE EXCEPTION 'Thiếu bảng kê OTA hoặc bảng kê đã ghép'; END IF;
     channel:=notice->>'channel';gross:=(notice->>'gross')::bigint;fee:=(notice->>'fee')::bigint;refund:=(notice->>'refund')::bigint;
     IF EXISTS(SELECT FROM jsonb_array_elements(f->'transactions') t WHERE parent.detail->'txIds' ? (t->>'id') AND t->>'txType' NOT IN ('customer_payment','legacy_payment','customer_refund','supplier_payment')) THEN RAISE EXCEPTION 'Loại phiếu không phù hợp cho OTA'; END IF;
     IF EXISTS(SELECT FROM jsonb_array_elements(f->'transactions') t JOIN jsonb_array_elements(public._pms_current_bookings_json()) b ON t->>'bookingId'=b->>'id' WHERE parent.detail->'txIds' ? (t->>'id') AND coalesce(b->'folioRouting'->>('receipt:'||(t->>'id')),b->'folioRouting'->>'room','ota')<>'ota') THEN RAISE EXCEPTION 'Phiếu thuộc người trả khác'; END IF;
     IF coalesce(channel,'') NOT IN ('booking','agoda','airbnb','expedia','traveloka') OR gross<=0 OR fee<0 OR refund<0 OR gross-fee-refund IS DISTINCT FROM (parent.detail->>'amount')::numeric OR gross IS DISTINCT FROM (parent.detail->>'gross')::numeric OR fee IS DISTINCT FROM (parent.detail->>'fee')::numeric OR refund IS DISTINCT FROM (parent.detail->>'refund')::numeric THEN RAISE EXCEPTION 'Gộp, phí, hoàn và thực nhận OTA chưa khớp từng thành phần'; END IF;
     IF EXISTS(SELECT FROM jsonb_array_elements_text(parent.detail->'bookingIds') bid WHERE NOT EXISTS(SELECT FROM jsonb_array_elements(public._pms_current_bookings_json()) b WHERE b->>'id'=bid AND lower(b->>'channelKey')=channel )) THEN RAISE EXCEPTION 'Cần đối chiếu đơn do đúng OTA thu hộ'; END IF;
     IF EXISTS(SELECT FROM jsonb_array_elements_text(parent.detail->'invoiceIds') iid WHERE NOT EXISTS(SELECT FROM jsonb_array_elements(f->'supplierInvoices') inv WHERE inv->>'id'=iid AND coalesce(inv->>'status','')<>'voided' AND jsonb_array_length(inv->'lines')>0 AND NOT EXISTS(SELECT FROM jsonb_array_elements(inv->'lines') l WHERE coalesce(l->>'costItemId','') NOT IN ('ci_booking_fee','ota_commission')))) THEN RAISE EXCEPTION 'Phiếu trừ phí cần hóa đơn phí OTA'; END IF;
     IF EXISTS(
       WITH ext AS (SELECT l->>'bookingId' id,sum((l->>'gross')::bigint) g,sum((l->>'refund')::bigint) h FROM jsonb_array_elements(notice->'lines') l GROUP BY 1),
       pms AS (SELECT t->>'bookingId' id,sum(CASE WHEN t->>'txType'<>'customer_refund' THEN (t->>'amount')::bigint ELSE 0 END) g,
                      sum(CASE WHEN t->>'txType'='customer_refund' THEN (t->>'amount')::bigint ELSE 0 END) h FROM jsonb_array_elements(f->'transactions') t
               WHERE parent.detail->'txIds' ? (t->>'id') AND t->>'txType' IN ('customer_payment','legacy_payment','customer_refund') GROUP BY 1)
       SELECT FROM ext FULL JOIN pms USING(id) WHERE ext.g IS DISTINCT FROM pms.g OR ext.h IS DISTINCT FROM pms.h)
     THEN RAISE EXCEPTION 'Chi tiết từng đơn PMS khác bảng kê OTA'; END IF;
     d:=parent.detail||jsonb_build_object('notice',item->>'notice','bankRef',parent.ref,'channel',channel);
   ELSE
     sku:=upper(btrim(item->>'sku'));unit:=btrim(item->>'unit');qty:=(item->>'qty')::bigint;
     IF coalesce(sku,'') !~ '^[A-Z0-9_.-]{1,64}$' OR nullif(unit,'') IS NULL OR length(unit)>30 OR (k NOT IN ('count','adjust') AND (qty IS NULL OR qty NOT BETWEEN 1 AND 1000000000)) THEN RAISE EXCEPTION 'Kiểm tra mã vật tư, đơn vị cơ sở và số lượng nguyên dương'; END IF;
     IF EXISTS(SELECT FROM public.pms_fin_controls a WHERE a.detail->>'sku'=sku AND (a.day>dt OR a.detail->>'unit'<>unit)) THEN RAISE EXCEPTION 'Sai đơn vị cơ sở hoặc ngày trước phiếu kho đã ghi'; END IF;
     SELECT coalesce(sum((detail->>'qty')::bigint),0),coalesce(sum((detail->>'value')::bigint),0) INTO onhand,worth FROM public.pms_fin_controls WHERE detail->>'sku'=sku;
     IF k='opening' THEN
       val:=(item->>'value')::bigint;category:=NULL;
       IF val IS NULL OR val<0 OR nullif(btrim(item->>'basis'),'') IS NULL OR EXISTS(
         SELECT FROM public.pms_fin_controls a WHERE a.detail->>'sku'=sku AND a.kind<>'reverse' AND NOT EXISTS(SELECT FROM public.pms_fin_controls x WHERE x.detail->>'sourceSeq'=a.seq::text))
         THEN RAISE EXCEPTION 'Tồn đầu cần biên bản, giá trị không âm và mã vật tư chưa phát sinh'; END IF;
       d:=jsonb_build_object('basis',item->>'basis');
     ELSIF k='count' THEN
       IF qty IS NULL OR qty NOT BETWEEN 0 AND 1000000000 THEN RAISE EXCEPTION 'Số kiểm thực tế không hợp lệ'; END IF;
       d:=jsonb_build_object('sku',sku,'unit',unit,'observed',qty,'bookQty',onhand,'difference',qty-onhand);qty:=NULL;val:=NULL;category:=NULL;
     ELSIF k='adjust' THEN
       SELECT * INTO parent FROM public.pms_fin_controls a WHERE kind='count' AND ref=item->>'countRef' AND detail->>'sku'=sku AND NOT EXISTS(SELECT FROM public.pms_fin_controls x WHERE x.detail->>'sourceSeq'=a.seq::text);
       IF NOT FOUND OR parent.day>dt OR parent.detail->>'bookQty'<>onhand::text OR nullif(btrim(item->>'reason'),'') IS NULL OR nullif(btrim(item->>'costItemId'),'') IS NULL OR
         EXISTS(SELECT FROM public.pms_fin_controls a WHERE a.detail->>'sku'=sku AND a.seq>parent.seq) THEN RAISE EXCEPTION 'Cần biên bản kiểm mới và lý do điều chỉnh'; END IF;
       qty:=(parent.detail->>'difference')::bigint;
       IF qty=0 OR onhand<=0 OR onhand+qty<0 THEN RAISE EXCEPTION 'Chênh lệch thiếu cơ sở định giá'; END IF;
       val:=round(worth::numeric*qty/onhand)::bigint;category:=item->>'costItemId';d:=jsonb_build_object('countRef',parent.ref,'reason',item->>'reason');
     ELSIF k='receipt' THEN
       SELECT i INTO invoice FROM jsonb_array_elements(f->'supplierInvoices') i WHERE i->>'id'=item->>'invoiceId' AND coalesce(i->>'status','')<>'voided';
       SELECT l INTO line FROM jsonb_array_elements(invoice->'lines') WITH ORDINALITY AS t(l, ord) WHERE coalesce(nullif(btrim(l->>'id'),''), 'sline_' || ord::text)=item->>'lineId';
       IF line IS NULL OR invoice->>'invoiceDate' IS NULL OR dt<>(invoice->>'invoiceDate')::date OR coalesce(invoice->>'accountingMonth',to_char(dt,'YYYY-MM'))<>to_char(dt,'YYYY-MM') THEN RAISE EXCEPTION 'Nhập kho cần dòng hóa đơn cùng ngày và kỳ'; END IF;
       IF EXISTS(SELECT FROM public.pms_fin_controls a WHERE kind='receipt' AND detail->>'invoiceId'=item->>'invoiceId' AND detail->>'lineId'=item->>'lineId' AND NOT EXISTS(SELECT FROM public.pms_fin_controls x WHERE x.detail->>'sourceSeq'=a.seq::text)) THEN RAISE EXCEPTION 'Dòng hóa đơn đã nhập kho'; END IF;
       val:=(line->>'amount')::bigint;category:=line->>'costItemId';
       IF val IS NULL OR val<=0 OR nullif(category,'') IS NULL THEN RAISE EXCEPTION 'Thiếu giá trị hoặc khoản mục của dòng hóa đơn'; END IF;
     ELSE
       IF qty>onhand OR onhand<=0 THEN RAISE EXCEPTION 'Xuất vượt tồn kho'; END IF;
       IF nullif(btrim(item->>'purpose'),'') IS NULL THEN RAISE EXCEPTION 'Ghi bộ phận hoặc mục đích xuất dùng'; END IF;
       val:=-round(worth::numeric*qty/onhand)::bigint;qty:=-qty;
       category:=item->>'costItemId';
       IF nullif(btrim(category),'') IS NULL THEN RAISE EXCEPTION 'Thiếu khoản mục giá vốn'; END IF;
     END IF;
     d:=d||jsonb_strip_nulls(jsonb_build_object('sku',sku,'unit',unit,'qty',qty,'value',val,'costItemId',category,'invoiceId',CASE WHEN k='receipt' THEN item->>'invoiceId' END,'lineId',CASE WHEN k='receipt' THEN item->>'lineId' END,'purpose',item->>'purpose'));
   END IF;
   IF abs(coalesce((d->>'value')::numeric,0))>9007199254740991 OR abs(coalesce((d->>'amount')::numeric,0))>9007199254740991 THEN RAISE EXCEPTION 'Số tiền vượt miền VND an toàn'; END IF;
   INSERT INTO public.pms_fin_controls(kind,ref,day,actor,request,detail) VALUES(k,r,dt,who,fingerprint,d);
   result:=result||jsonb_build_array(d||jsonb_build_object('kind',k,'ref',r,'existing',false));n:=n+1;
 END LOOP;
 IF p_preview IS DISTINCT FROM false THEN RAISE EXCEPTION USING ERRCODE='Z0023',MESSAGE='preview'; END IF;
 EXCEPTION WHEN SQLSTATE 'Z0023' THEN NULL;
 END;
 IF p_preview=false AND n>0 THEN ver:=public._pms_bump_version('FINANCE_CONTROL_BATCH','','',who); END IF;
 RETURN jsonb_build_object('ok',true,'version',ver,'preview',coalesce(p_preview,true),'rows',result,'countNew',n);
END $$;
REVOKE ALL ON FUNCTION public.pms_control_get_state(text),public.pms_control_commit(jsonb,bigint,boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pms_control_get_state(text),public.pms_control_commit(jsonb,bigint,boolean,text) TO anon,authenticated;
-- A PMS JSON restore must not detach the immutable reconciliation history.
CREATE OR REPLACE FUNCTION public.pms_control_restore(p_backup jsonb,p_actor_name text DEFAULT '',p_session_token text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE current_rows jsonb;result jsonb;
BEGIN
 PERFORM public._pms_require_session(p_session_token,'admin:restore');
 PERFORM pg_advisory_xact_lock(72839104);current_rows:=public._pms_controls_rows();
 IF p_backup->'financeState' ? 'controlsV23' AND p_backup->'financeState'->'controlsV23' IS DISTINCT FROM current_rows THEN
   RETURN jsonb_build_object('ok',false,'error','Lịch sử kho và đối soát khác bản trên máy chủ. Khôi phục bản sao PostgreSQL đầy đủ trên môi trường thử trước.');
 END IF;
 IF jsonb_array_length(current_rows)>0 AND NOT coalesce(p_backup->'financeState' ? 'controlsV23',false) THEN
   RETURN jsonb_build_object('ok',false,'error','Bản sao cũ thiếu lịch sử kho và đối soát.');
 END IF;
 result:=public.pms_restore_full_backup(p_backup=>p_backup #- '{financeState,controlsV23}',p_actor_name=>p_actor_name,p_session_token=>p_session_token);
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.pms_control_restore(jsonb,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pms_control_restore(jsonb,text,text) TO anon,authenticated;

-- Protect matched figures at the common write point also used by older finance clients.
CREATE OR REPLACE FUNCTION public._pms_check_control_sources() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE a record;t jsonb;before_tx jsonb;tid text;inv jsonb;line jsonb;newdata jsonb;olddata jsonb;
BEGIN
 IF OLD.key<>'finance_ledger_v1' THEN IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW; END IF;
 newdata:=CASE WHEN TG_OP='DELETE' THEN '{}'::jsonb ELSE NEW.value END;
 olddata:=OLD.value;
 FOR a IN SELECT * FROM public.pms_fin_controls s WHERE s.kind IN ('bank','receipt','ota') AND NOT EXISTS(SELECT FROM public.pms_fin_controls x WHERE x.kind='reverse' AND x.detail->>'sourceSeq'=s.seq::text) LOOP
   IF a.kind='bank' THEN
     FOR tid IN SELECT * FROM jsonb_array_elements_text(a.detail->'txIds') LOOP
       SELECT v INTO t FROM jsonb_array_elements(newdata->'transactions') v WHERE v->>'id'=tid;
       SELECT v INTO before_tx FROM jsonb_array_elements(olddata->'transactions') v WHERE v->>'id'=tid;
       IF t IS NULL OR (SELECT jsonb_agg(t->key ORDER BY key) IS DISTINCT FROM jsonb_agg(before_tx->key ORDER BY key) FROM unnest(ARRAY['fundId','amount','txType','receivedDate','fromFundId','toFundId','bookingId','groupCode','invoiceId','supplierInvoiceId','legacyStatus','status']) key) THEN
         RAISE EXCEPTION 'Phiếu % đang được đối soát. Đảo đối soát trước khi sửa nguồn.',tid;
       END IF;
     END LOOP;
   ELSIF a.kind='receipt' THEN
     SELECT i INTO inv FROM jsonb_array_elements(newdata->'supplierInvoices') i WHERE i->>'id'=a.detail->>'invoiceId' AND coalesce(i->>'status','')<>'voided';
     SELECT l INTO line FROM jsonb_array_elements(inv->'lines') WITH ORDINALITY AS t(l, ord) WHERE coalesce(nullif(btrim(l->>'id'),''), 'sline_' || ord::text)=a.detail->>'lineId';
     IF line IS NULL OR (line->>'amount')::bigint IS DISTINCT FROM (a.detail->>'value')::bigint OR line->>'costItemId' IS DISTINCT FROM a.detail->>'costItemId' OR inv->>'invoiceDate' IS DISTINCT FROM a.day::text OR coalesce(inv->>'accountingMonth',to_char(a.day,'YYYY-MM'))<>to_char(a.day,'YYYY-MM') THEN
       RAISE EXCEPTION 'Hóa đơn đã nhập kho. Đảo phiếu kho liên quan trước.';
     END IF;
   ELSE
     IF EXISTS(SELECT FROM jsonb_array_elements_text(a.detail->'invoiceIds') iid WHERE NOT EXISTS(SELECT FROM jsonb_array_elements(newdata->'supplierInvoices') i WHERE i->>'id'=iid AND coalesce(i->>'status','')<>'voided' AND jsonb_array_length(i->'lines')>0 AND NOT EXISTS(SELECT FROM jsonb_array_elements(i->'lines') l WHERE coalesce(l->>'costItemId','') NOT IN ('ci_booking_fee','ota_commission')))) THEN RAISE EXCEPTION 'Hóa đơn phí đang gắn với bảng kê OTA'; END IF;
   END IF;
 END LOOP;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public._pms_check_control_sources() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS pms_guard_controls ON public.pms_meta;
CREATE TRIGGER pms_guard_controls BEFORE UPDATE OR DELETE ON public.pms_meta FOR EACH ROW
 WHEN (OLD.key='finance_ledger_v1') EXECUTE FUNCTION public._pms_check_control_sources();

-- Persist stable line IDs (sline_<ord>) when saving supplier invoices via UI so v2.3 stock receipts & audit always match raw PG JSON.
CREATE OR REPLACE FUNCTION public.pms_finance_save_supplier_invoice(
  p_payload JSONB,
  p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_session JSONB;
  v_actor TEXT;
  v_fin JSONB;
  v_id TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'id'), ''), 'sinv_' || replace(gen_random_uuid()::TEXT, '-', ''));
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_lines JSONB;
  v_inv JSONB;
  v_total numeric;
  v_paid numeric;
  v_others JSONB;
  v_saved JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'finance:payables_write');
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  IF BTRIM(COALESCE(p_payload->>'supplierName', '')) = '' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_INVOICE', 'error', 'Vui lòng nhập tên nhà cung cấp.');
  END IF;
  v_fin := public._pms_read_finance_state();
  IF jsonb_typeof(COALESCE(p_payload->'lines','[]')) <> 'array' OR jsonb_array_length(COALESCE(p_payload->'lines','[]')) = 0 THEN
    RETURN jsonb_build_object('ok',false,'status',400,'error','Chi tiết hóa đơn không hợp lệ.');
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(p_payload->'lines','[]')) line
    WHERE COALESCE(line->>'amount','') !~ '^[0-9]+$' OR (line->>'amount')::numeric <= 0) THEN
    RETURN jsonb_build_object('ok',false,'status',400,'error','Số tiền từng dòng phải là số nguyên dương.');
  END IF;
  v_total := public._pms_invoice_total(p_payload);
  IF v_total IS NULL OR v_total <= 0 OR v_total <> trunc(v_total) THEN
    RETURN jsonb_build_object('ok',false,'status',400,'error','Tổng hóa đơn phải là số nguyên dương.');
  END IF;
  SELECT COALESCE(sum((t->>'amount')::numeric),0) INTO v_paid FROM jsonb_array_elements(v_fin->'transactions') t
    WHERE t->>'txType' = 'supplier_payment' AND COALESCE(NULLIF(t->>'invoiceId',''),t->>'supplierInvoiceId') = v_id
      AND COALESCE(t->>'status','posted') <> 'voided';
  IF v_total < v_paid THEN
    RETURN jsonb_build_object('ok',false,'status',409,'error','Tổng hóa đơn nhỏ hơn số đã chi trả.');
  END IF;
  SELECT COALESCE(jsonb_agg(
    line || jsonb_build_object('id', COALESCE(NULLIF(BTRIM(line->>'id'), ''), 'sline_' || ord::text))
    ORDER BY ord
  ), '[]'::jsonb)
    INTO v_lines
    FROM jsonb_array_elements(COALESCE(p_payload->'lines', '[]'::jsonb)) WITH ORDINALITY AS t(line, ord);

  v_inv := p_payload || jsonb_build_object(
    'id', v_id,
    'lines', v_lines,
    'totalAmount', v_total,
    'updatedAt', v_now_txt,
    'updatedBy', v_actor,
    'createdAt', COALESCE(NULLIF(p_payload->>'createdAt', ''), v_now_txt),
    'createdBy', COALESCE(NULLIF(p_payload->>'createdBy', ''), v_actor)
  );

  SELECT COALESCE(jsonb_agg(x), '[]'::jsonb)
    INTO v_others
    FROM jsonb_array_elements(COALESCE(v_fin->'supplierInvoices', '[]'::jsonb)) AS x
   WHERE x->>'id' <> v_id;

  v_saved := public._pms_write_finance_state(
    jsonb_set(v_fin, '{supplierInvoices}', jsonb_build_array(v_inv) || v_others, true),
    'SUPPLIER_INVOICE_SAVE',
    v_actor
  );
  RETURN jsonb_build_object('ok', true, 'invoice', v_inv, 'financeState', v_saved->'financeState', 'storeVersion', (v_saved->>'storeVersion')::INTEGER);
END;
$$;
REVOKE ALL ON FUNCTION public.pms_finance_save_supplier_invoice(JSONB, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pms_finance_save_supplier_invoice(JSONB, TEXT) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
