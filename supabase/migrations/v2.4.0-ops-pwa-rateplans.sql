BEGIN;
CREATE TABLE IF NOT EXISTS public.pms_ops24_event(
 seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, request_id text UNIQUE NOT NULL, kind text NOT NULL,
 day date NOT NULL, actor text NOT NULL, booking_id text, room_id text, body jsonb NOT NULL,
 result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS public.pms_ops24_booking(id text PRIMARY KEY, data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS pms_ops24_by_room ON public.pms_ops24_event(room_id,seq DESC);
CREATE INDEX IF NOT EXISTS pms_ops24_by_kind ON public.pms_ops24_event(kind,day);
ALTER TABLE public.pms_ops24_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pms_ops24_booking ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pms_ops24_event,public.pms_ops24_booking FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public._pms24_booking_stamp() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE x jsonb;
BEGIN
 SELECT data INTO x FROM public.pms_ops24_booking WHERE id=NEW.id;
 NEW.payload:=NEW.payload-'ops24';
 IF TG_OP='UPDATE' AND EXISTS(SELECT FROM public.pms_ops24_event e WHERE e.kind='night_close' AND e.day::text>=least(OLD.checkin,NEW.checkin) AND e.day::text<=greatest(OLD.checkout,NEW.checkout) AND
  ((SELECT row_value FROM jsonb_array_elements(public._pms24_rates(OLD.payload)) row_value WHERE row_value->>'day'=e.day::text) IS DISTINCT FROM
   (SELECT row_value FROM jsonb_array_elements(public._pms24_rates(NEW.payload||jsonb_build_object('ops24',coalesce(x,'{}')))) row_value WHERE row_value->>'day'=e.day::text)
   OR (SELECT jsonb_agg(v ORDER BY v->>'id') FROM jsonb_array_elements(OLD.payload->'services') v WHERE coalesce(v->>'serviceDate',v->>'dateISO',OLD.checkin)=e.day::text) IS DISTINCT FROM
      (SELECT jsonb_agg(v ORDER BY v->>'id') FROM jsonb_array_elements(NEW.payload->'services') v WHERE coalesce(v->>'serviceDate',v->>'dateISO',NEW.checkin)=e.day::text)
   OR OLD.payload->>'status' IS DISTINCT FROM NEW.payload->>'status' OR OLD.room_id IS DISTINCT FROM NEW.room_id)) THEN RAISE EXCEPTION 'Dữ liệu ảnh hưởng ngày đã chốt'; END IF;
 IF x IS NOT NULL THEN
   IF x ? 'rates' AND (NEW.checkin IS DISTINCT FROM x->>'arrival' OR NEW.checkout IS DISTINCT FROM x->>'departure' OR (NEW.payload->>'roomAmount')::numeric IS DISTINCT FROM (SELECT sum((l->>'amount')::numeric) FROM jsonb_array_elements(x->'rates') l)) THEN
     RAISE EXCEPTION 'Số đêm hoặc tổng giá khác giá đã xác nhận. Dùng Điều hành để sửa thời gian lưu trú.'; END IF;
   IF x->>'stay'='inhouse' AND (nullif(NEW.payload->>'checkedOutAt','') IS NOT NULL OR NEW.payload->>'status'='cancelled' OR (x ? 'assignedRoom' AND x->>'assignedRoom' IS DISTINCT FROM NEW.payload->>'roomId')) THEN RAISE EXCEPTION 'Thay đổi lưu trú qua Điều hành trong ngày'; END IF;
   IF x->>'stay'='departed' AND nullif(NEW.payload->>'checkedOutAt','') IS NULL THEN RAISE EXCEPTION 'Phòng đã bàn giao dọn'; END IF;
   NEW.payload:=NEW.payload||jsonb_build_object('ops24',x);
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS pms24_stamp ON public.pms_bookings;
CREATE TRIGGER pms24_stamp BEFORE INSERT OR UPDATE ON public.pms_bookings FOR EACH ROW EXECUTE FUNCTION public._pms24_booking_stamp();
REVOKE ALL ON FUNCTION public._pms24_booking_stamp() FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public._pms24_rates(b jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
 SELECT coalesce(b->'ops24'->'rates',(SELECT jsonb_agg(jsonb_build_object('day',(b->>'checkin')::date+i,'amount',
   round(coalesce((b->>'roomAmount')::numeric,(b->>'totalAmount')::numeric,0)*(i+1)/n)-round(coalesce((b->>'roomAmount')::numeric,(b->>'totalAmount')::numeric,0)*i/n)) ORDER BY i)
 FROM (SELECT (b->>'checkout')::date-(b->>'checkin')::date n) z CROSS JOIN LATERAL generate_series(0,n-1) i),'[]'::jsonb);
$$;
CREATE OR REPLACE FUNCTION public._pms24_room_status(r text, d date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE hk jsonb;issues jsonb;last_event record;pending boolean; latest text;
BEGIN
 SELECT value->'tasks' INTO hk FROM public.pms_meta WHERE pms_meta.key='housekeeping_v1';
 SELECT value->'issues' INTO issues FROM public.pms_meta WHERE pms_meta.key='issues_v1';
 IF EXISTS(SELECT FROM jsonb_array_elements(issues) i WHERE i->>'roomId'=r AND coalesce(i->>'status','open')<>'resolved' AND coalesce((i->>'blocksRoom')::boolean,false)) THEN RETURN jsonb_build_object('ready',false,'label','Sự cố đang chặn phòng');END IF;
 IF r<>'DORM' AND EXISTS(SELECT FROM public.pms_bookings a WHERE a.payload->>'roomId'=r AND a.payload->'ops24'->>'stay'='inhouse' AND nullif(a.payload->>'checkedOutAt','') IS NULL AND a.checkin<=d::text) THEN RETURN jsonb_build_object('ready',false,'label','Phòng đang có khách'); END IF;
 SELECT EXISTS(SELECT FROM jsonb_array_elements(hk) t WHERE t->>'roomId'=r AND t->>'serviceDate'<=d::text AND t->>'status'<>'cleaned') INTO pending;
 IF pending THEN RETURN jsonb_build_object('ready',false,'label','Còn lượt dọn chưa hoàn tất');END IF;
 SELECT kind,result INTO last_event FROM public.pms_ops24_event WHERE room_id=r AND kind IN ('inspect','reclean','arrive','depart','move') AND day<=d ORDER BY seq DESC LIMIT 1;
 SELECT t->>'id' INTO latest FROM jsonb_array_elements(hk) t WHERE t->>'roomId'=r AND t->>'serviceDate'<=d::text AND t->>'status'='cleaned' ORDER BY t->>'completedAt' DESC LIMIT 1;
 IF last_event.kind='inspect' AND coalesce(last_event.result->>'task','')=coalesce(latest,'') THEN RETURN jsonb_build_object('ready',true,'label','Đã kiểm, sẵn sàng giao'); END IF;
 RETURN jsonb_build_object('ready',false,'label','Chờ kiểm phòng');
END $$;

CREATE OR REPLACE FUNCTION public.pms_ops24_state(p_day date,p_session_token text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE u jsonb; v bigint; ev jsonb; rooms jsonb;
BEGIN
 u:=public._pms_require_session(p_session_token,'bookings:read');
 PERFORM pg_advisory_xact_lock_shared(72839104);
 SELECT (value->>'version')::bigint INTO v FROM public.pms_meta WHERE pms_meta.key='store_version';
 SELECT jsonb_agg(jsonb_build_object('room',r)||public._pms24_room_status(r,p_day)) INTO rooms FROM unnest(ARRAY['101','102','104','106','107','DORM','201','202','203','204','205','206','207','301','302','303','304','305','306','307','401','402','403','404','405','406','407']) r;
 SELECT coalesce(jsonb_agg(jsonb_build_object('kind',kind,'day',day,'booking',booking_id,'room',room_id,'actor',actor,'seq',seq,'result',result) ORDER BY seq),'[]') INTO ev
 FROM public.pms_ops24_event e WHERE (kind<>'roster' OR EXISTS(SELECT FROM public.pms_bookings a WHERE (a.id=e.booking_id OR a.payload->'ops24'->>'origin'=e.booking_id) AND a.checkin<=p_day::text AND a.checkout>=p_day::text)) AND kind IN ('plan','transfer','local_issue','delivery','conversion','night_close','roster','invoice') AND (kind<>'invoice' OR day=p_day) AND (kind NOT IN ('transfer','delivery','local_issue','conversion','night_close') OR public._pms_role_has_permission(u->>'role','reports:management'));
 RETURN jsonb_build_object('ok',true,'version',coalesce(v,0),'rooms',rooms,'events',ev);
END $$;

CREATE OR REPLACE FUNCTION public._pms24_dirty(r text, bid text, dt date, rid text, who text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE h jsonb;
BEGIN
 SELECT value INTO h FROM public.pms_meta WHERE pms_meta.key='housekeeping_v1';
 h:=coalesce(h,'{}'::jsonb)||jsonb_build_object('updatedAt',now(),'tasks',jsonb_build_array(jsonb_build_object('id','hk24_'||rid,'roomId',r,'status','dirty','serviceDate',dt,'taskType','checkout','sourceBookingId',bid,'idempotencyKey','checkout:'||bid,'createdBy',who,'createdAt',now(),'updatedAt',now()))||coalesce(h->'tasks','[]'));
 INSERT INTO public.pms_meta(key,value,updated_at) VALUES('housekeeping_v1',h,now()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now();
END $$;

CREATE OR REPLACE FUNCTION public._pms24_save(b jsonb,m jsonb,token text,note text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE r jsonb;sv numeric;adj numeric;room numeric;total numeric; history jsonb;
BEGIN
 SELECT coalesce(sum((s->>'amount')::numeric),0) INTO sv FROM jsonb_array_elements(b->'services') s WHERE coalesce(s->>'status','')<>'cancelled';
 SELECT coalesce(sum((s->>'amount')::numeric),0) INTO adj FROM jsonb_array_elements(b->'adjustments') s WHERE coalesce(s->>'status','')<>'cancelled';
 room:=coalesce((b->>'roomAmount')::numeric,greatest(0,(b->>'totalAmount')::numeric-sv-adj),0);total:=greatest(0,room+sv+adj);
 IF b->>'status'='cancelled' THEN total:=coalesce((b->>'retainedDepositAmount')::numeric,0);END IF;
 history:=coalesce(b->'chargeHistory','[]');
 IF coalesce((b->>'totalAmount')::numeric,-1)<>total OR jsonb_array_length(history)=0 THEN
 history:=history||jsonb_build_array(jsonb_build_object('effectiveDate',(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,'recordedAt',now(),'roomAmount',room,'servicesTotal',sv,'adjustmentsTotal',adj,'totalPayable',total,'status',coalesce(b->>'status','active'),'reason',note)); END IF;
 INSERT INTO public.pms_ops24_booking(id,data) VALUES(b->>'id',m) ON CONFLICT(id) DO UPDATE SET data=excluded.data;
 b:=b||jsonb_build_object('roomAmount',room,'totalAmount',total,'chargeHistory',history);
 r:=public.pms_save_booking(p_booking=>b,p_expected_revision=>(b->>'revision')::int,p_session_token=>token,p_audit_summary=>note);
 IF (r->>'ok')::boolean IS DISTINCT FROM true THEN RAISE EXCEPTION '%',coalesce(r->>'error','Không lưu được phòng');END IF;
END $$;

CREATE OR REPLACE FUNCTION public._pms24_night(d date,token text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE b jsonb; issues jsonb:='[]';expected numeric:=0; count_n int:=0;amt numeric;cash jsonb;service_total numeric:=0; due numeric; actual numeric;g jsonb; es jsonb; line jsonb;
BEGIN
 g:=public.pms_gl_get_state(p_session_token=>token);
 IF (g->>'ok')::boolean IS DISTINCT FROM true OR jsonb_typeof(g->'enterpriseGlState'->'entries') IS DISTINCT FROM 'array' THEN issues:=issues||jsonb_build_array('Chưa đọc được sổ cái của doanh nghiệp');END IF;
 g:=g->'enterpriseGlState';
 SELECT coalesce(jsonb_agg(e),'[]') INTO es FROM jsonb_array_elements(g->'entries') e WHERE e->>'entityId'=g->>'activeEntityId' AND coalesce(e->>'status','posted') NOT IN ('draft','voided');
 FOR b IN SELECT payload FROM public.pms_bookings WHERE coalesce(payload->>'status','')<>'cancelled' LOOP
   FOR line IN SELECT z FROM jsonb_array_elements(b->'services')z WHERE coalesce(z->>'serviceDate',z->>'dateISO',b->>'checkin')=d::text AND coalesce(z->>'status','active')<>'cancelled' LOOP
     due:=coalesce((line->>'amount')::numeric,0);service_total:=service_total+due;
     SELECT coalesce(sum(coalesce((l->>'credit')::numeric,0)-coalesce((l->>'debit')::numeric,0)),0) INTO actual FROM jsonb_array_elements(es)e CROSS JOIN LATERAL jsonb_array_elements(e->'lines')l WHERE e->>'sourceType'='pms_booking_service' AND e->>'sourceEventId'=(b->>'id')||':'||(line->>'id') AND l->>'accountCode'=coalesce(g->'mapping'->>'serviceRevenue','5113');
     IF due<>actual THEN issues:=issues||jsonb_build_array('Dịch vụ chưa khớp sổ cái '||(b->>'id')||' · '||(line->>'id')); END IF;
   END LOOP;
   IF d=least((b->>'checkout')::date,(date_trunc('month',d::timestamp)+interval '1 month - 1 day')::date) THEN
     SELECT coalesce(sum((z->>'amount')::numeric),0) INTO due FROM jsonb_array_elements(public._pms24_rates(b)) z WHERE left(z->>'day',7)=to_char(d,'YYYY-MM');
     SELECT coalesce(sum(coalesce((l->>'credit')::numeric,0)-coalesce((l->>'debit')::numeric,0)),0) INTO actual FROM jsonb_array_elements(es)e CROSS JOIN LATERAL jsonb_array_elements(e->'lines')l WHERE e->>'sourceType'='pms_booking_revenue' AND e->>'sourceEventId'=(b->>'id')||':'||to_char(d,'YYYY-MM') AND l->>'accountCode'=CASE WHEN b->>'roomId'='DORM' THEN coalesce(g->'mapping'->>'dormRevenue','5112') ELSE coalesce(g->'mapping'->>'roomRevenue','5111') END;
     IF due<>actual THEN issues:=issues||jsonb_build_array('Doanh thu phòng chưa khớp sổ cái '||(b->>'id'));END IF;
   END IF;
 END LOOP;
 cash:=public.pms_day_close(d,NULL,token);
 IF (cash->>'closed')::boolean IS DISTINCT FROM true THEN issues:=issues||jsonb_build_array('Chưa chốt sổ quỹ ngày');END IF;
 FOR b IN SELECT payload FROM public.pms_bookings WHERE checkin<=d::text AND checkout>=d::text AND coalesce(payload->>'status','')<>'cancelled' LOOP
   IF b->'ops24'->>'stay'='noshow' THEN CONTINUE;END IF;
   IF (b->>'checkout')::date=d THEN
     IF nullif(b->>'checkedOutAt','') IS NULL THEN issues:=issues||jsonb_build_array('Chưa trả phòng '||(b->>'roomId')||' · '||(b->>'id'));END IF; CONTINUE;
   END IF;
   IF nullif(b->'ops24'->>'arrived','') IS NULL OR (b->'ops24'->>'arrived')::date>d THEN issues:=issues||jsonb_build_array('Chưa xác nhận khách ở '||(b->>'roomId')||' · '||(b->>'id'));CONTINUE; END IF;
   SELECT (x->>'amount')::numeric INTO amt FROM jsonb_array_elements(public._pms24_rates(b)) x WHERE x->>'day'=d::text;
   IF amt IS NULL OR (amt=0 AND nullif(b->'ops24'->>'freeReason','') IS NULL) THEN issues:=issues||jsonb_build_array('Thiếu giá hoặc lý do miễn phí '||(b->>'id')); END IF;
   expected:=expected+coalesce(amt,0);count_n:=count_n+1;
 END LOOP;
 RETURN jsonb_build_object('day',d,'roomNights',count_n,'roomRevenue',expected,'serviceRevenue',service_total,'issues',issues,'cashClosed',coalesce((cash->>'closed')::boolean,false));
END $$;

CREATE OR REPLACE VIEW public._pms24_active_fee AS
SELECT e.* FROM public.pms_ops24_event e WHERE e.kind='net_ota' AND NOT EXISTS(SELECT FROM public.pms_ops24_event r WHERE r.kind='net_ota_reverse' AND r.result->>'original'=e.request_id);
REVOKE ALL ON public._pms24_active_fee FROM PUBLIC,anon,authenticated;


-- Minimal internal period-status lookup so bookings:write staff (Reception) can enforce GL locked-period guards
-- while keeping pms_gl_get_state strictly restricted to reports:management.
CREATE OR REPLACE FUNCTION public._pms24_gl_periods(p_session_token text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $glp$
DECLARE g jsonb;
BEGIN
 PERFORM public._pms_require_session(p_session_token,'bookings:write');
 IF to_regprocedure('public._pms_read_enterprise_gl()') IS NOT NULL THEN
   g:=public._pms_read_enterprise_gl();
   RETURN jsonb_build_object('ok',true,'enterpriseGlState',jsonb_build_object('activeEntityId',coalesce(g->>'activeEntityId','ent_dongvan_main'),'periods',coalesce(g->'periods','{}'::jsonb)));
 END IF;
 RETURN public.pms_gl_get_state(p_session_token=>p_session_token);
END $glp$;
REVOKE ALL ON FUNCTION public._pms24_gl_periods(text) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.pms_ops24_apply(p_body jsonb,p_version bigint,p_request text,p_session_token text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
 k text:=p_body->>'kind'; dt date:=(p_body->>'day')::date; today date:=(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
 u jsonb; who text; bid text:=nullif(p_body->>'booking',''); room text:=nullif(p_body->>'room',''); v bigint;
 b jsonb; m jsonb; res jsonb:='{}'; old public.pms_ops24_event%rowtype; x jsonb; rates jsonb; plan jsonb; b2 jsonb;
 arr date;dep date;nd date; n bigint; qty bigint;amt bigint; more bigint; hk jsonb;tid text;dest text; groupcode text;
 fee numeric; bank jsonb; notice jsonb; f jsonb; source text; sku text; factor int; fromloc text; toloc text; available bigint;
 ctl jsonb; id text; key text; l jsonb; targetday date; gl jsonb; idx int;
BEGIN
 IF nullif(btrim(p_request),'') IS NULL OR length(p_request)>90 OR dt IS NULL THEN RAISE EXCEPTION 'Thiếu ngày hoặc mã thao tác';END IF;
 u:=public._pms_require_session(p_session_token,CASE WHEN k IN ('arrive','depart','move','resize','noshow','service','roster','quote','split','invoice') THEN 'bookings:write' ELSE 'reports:management' END);
 who:=coalesce(u->>'staffName',u->>'username');PERFORM pg_advisory_xact_lock(72839104);
 SELECT * INTO old FROM public.pms_ops24_event WHERE request_id=p_request;
 IF FOUND THEN IF old.body<>p_body THEN RAISE EXCEPTION 'Mã thao tác trùng nhưng khác nội dung';END IF;
 RETURN jsonb_build_object('ok',true,'replay',true,'result',old.result);END IF;
 SELECT (value->>'version')::bigint INTO v FROM public.pms_meta WHERE pms_meta.key='store_version';
 IF coalesce(v,0) IS DISTINCT FROM p_version THEN RAISE EXCEPTION 'Dữ liệu đã đổi, tải lại trước khi ghi';END IF;
 IF dt>today OR (k IN ('arrive','depart','move','resize','service','inspect','reclean','noshow') AND dt<>today) THEN RAISE EXCEPTION 'Thao tác vận hành cần đúng ngày tại khách sạn'; END IF;
 IF k IN ('night_preview','night_close') THEN
   SELECT result INTO res FROM public.pms_ops24_event WHERE kind='night_close' AND day=dt;
   IF FOUND THEN RETURN jsonb_build_object('ok',true,'closed',true,'result',res);END IF;
   res:=public._pms24_night(dt,p_session_token);
   IF k='night_preview' THEN RETURN jsonb_build_object('ok',true,'result',res);END IF;
   IF jsonb_array_length(res->'issues')>0 OR res IS DISTINCT FROM p_body->'expected' THEN RAISE EXCEPTION 'Cần xử lý ngoại lệ và xem trước lại';END IF;
 ELSIF k IN ('inspect','reclean') THEN
   IF room IS NULL OR room NOT IN ('101','102','104','106','107','201','202','203','204','205','206','207','301','302','303','304','305','306','307','401','402','403','404','405','406','407','DORM') THEN RAISE EXCEPTION 'Mã phòng không hợp lệ';END IF;
   SELECT value->'tasks' INTO hk FROM public.pms_meta WHERE pms_meta.key='housekeeping_v1';
   IF k='inspect' THEN
    IF EXISTS(SELECT FROM jsonb_array_elements(hk)t WHERE t->>'roomId'=room AND t->>'serviceDate'<=dt::text AND t->>'status'<>'cleaned') OR public._pms24_room_status(room,dt)->>'label' IN ('Sự cố đang chặn phòng','Phòng đang có khách') THEN RAISE EXCEPTION 'Còn yêu cầu dọn hoặc sự cố chặn phòng';END IF;
    SELECT t INTO x FROM jsonb_array_elements(hk)t WHERE t->>'roomId'=room AND t->>'serviceDate'<=dt::text ORDER BY t->>'completedAt' DESC LIMIT 1;
    IF (x IS NOT NULL AND coalesce(jsonb_array_length(x->'photos'),0)=0) OR nullif(btrim(p_body->>'note'),'') IS NULL THEN RAISE EXCEPTION 'Cần ảnh của lượt dọn và ghi nhận kiểm thực tế';END IF;
    res:=jsonb_build_object('task',x->>'id','note',p_body->>'note');
   ELSE
    IF nullif(btrim(p_body->>'note'),'') IS NULL THEN RAISE EXCEPTION 'Ghi lý do yêu cầu dọn lại';END IF;
    PERFORM public._pms24_dirty(room,'reclean-'||p_request,dt,p_request,who);res:=jsonb_build_object('note',p_body->>'note');
   END IF;
 ELSIF k='plan' THEN
   arr:=(p_body->>'from')::date;dep:=(p_body->>'through')::date;
   IF arr IS NULL OR dep IS NULL OR dep<arr OR nullif(btrim(p_body->>'code'),'') IS NULL OR (p_body->>'weekday')::bigint NOT BETWEEN 0 AND 1000000000 OR (p_body->>'weekend')::bigint NOT BETWEEN 0 AND 1000000000 OR NOT(p_body ?& ARRAY['weekday','weekend']) OR nullif(p_body->>'weekday','') IS NULL OR nullif(p_body->>'weekend','') IS NULL THEN RAISE EXCEPTION 'Kiểm tra tên bảng giá, hiệu lực và giá theo đêm';END IF;
   IF p_body ? 'special' THEN
     IF jsonb_typeof(p_body->'special')<>'object' THEN RAISE EXCEPTION 'Giá ngoại lệ cần ngày và số tiền'; END IF;
     FOR source, dest IN SELECT * FROM jsonb_each_text(p_body->'special') LOOP
       IF source IS DISTINCT FROM (source::date)::text OR source::date NOT BETWEEN arr AND dep OR dest IS NULL OR dest !~ '^[0-9]{1,10}$' OR dest::bigint>1000000000 THEN RAISE EXCEPTION 'Kiểm tra ngày hoặc giá ngoại lệ';END IF;
     END LOOP;
   END IF;
   res:=p_body-'kind'-'day';
 ELSIF k IN ('transfer','local_issue','conversion','delivery') THEN
   sku:=upper(btrim(p_body->>'sku'));fromloc:=btrim(p_body->>'fromLoc');toloc:=btrim(p_body->>'toLoc');
   IF nullif(sku,'') IS NULL THEN RAISE EXCEPTION 'Thiếu SKU';END IF;
   IF k='conversion' THEN
    IF nullif(btrim(p_body->>'pack'),'') IS NULL OR nullif(btrim(p_body->>'unit'),'') IS NULL OR coalesce((p_body->>'factor')::int,0) NOT BETWEEN 1 AND 100000 THEN RAISE EXCEPTION 'Quy đổi không hợp lệ';END IF;res:=(p_body-'kind'-'day')||jsonb_build_object('sku',sku);
   ELSE
    factor:=1;
    IF nullif(p_body->>'pack','') IS NOT NULL THEN
      SELECT (result->>'factor')::int INTO factor FROM public.pms_ops24_event WHERE kind='conversion' AND result->>'sku'=sku AND result->>'pack'=p_body->>'pack' AND result->>'unit'=p_body->>'unit' ORDER BY seq DESC LIMIT 1;
    END IF;
    qty:=(p_body->>'qty')::bigint*factor;
    IF nullif(btrim(p_body->>'unit'),'') IS NULL THEN RAISE EXCEPTION 'Thiếu đơn vị cơ sở'; END IF;
    IF qty IS NULL OR qty NOT BETWEEN 1 AND 1000000000 THEN RAISE EXCEPTION 'Sai số lượng hoặc chưa khai quy đổi';END IF;
    IF k='delivery' THEN
     source:=p_body->>'invoiceId';key:=p_body->>'lineId';
     SELECT li INTO l FROM jsonb_array_elements(public._pms_read_finance_state()->'supplierInvoices') i CROSS JOIN LATERAL jsonb_array_elements(i->'lines') WITH ORDINALITY AS t(li, ord) WHERE i->>'id'=source AND coalesce(nullif(btrim(li->>'id'),''),'sline_'||ord::text)=key AND coalesce(i->>'status','')<>'voided';
     IF l IS NULL OR coalesce((p_body->>'totalQty')::bigint,0)<=0 THEN RAISE EXCEPTION 'Thiếu dòng hóa đơn hoặc tổng lượng phải nhận';END IF;
     IF EXISTS(SELECT FROM public.pms_ops24_event WHERE kind=k AND result->>'invoiceId'=source AND result->>'lineId'=key AND (result->>'sku'<>sku OR result->>'unit'<>p_body->>'unit' OR (result->>'totalQty')::bigint<>(p_body->>'totalQty')::bigint)) THEN RAISE EXCEPTION 'Khác SKU, đơn vị hoặc lượng đặt ban đầu';END IF;
     SELECT coalesce(sum((result->>'qty')::bigint),0)+qty INTO more FROM public.pms_ops24_event WHERE kind=k AND result->>'invoiceId'=source AND result->>'lineId'=key;
     IF EXISTS(SELECT FROM public.pms_fin_controls a WHERE a.kind='receipt' AND a.detail->>'invoiceId'=source AND a.detail->>'lineId'=key AND NOT EXISTS(SELECT FROM public.pms_fin_controls z WHERE z.kind='reverse' AND z.detail->>'sourceSeq'=a.seq::text)) THEN RAISE EXCEPTION 'Dòng chứng từ đã được nhập kho';END IF;
     IF more>(p_body->>'totalQty')::bigint THEN RAISE EXCEPTION 'Vượt lượng phải nhận';END IF;
     res:=p_body||jsonb_build_object('sku',sku,'qty',qty,'received',more,'posted',false);
     IF more=(p_body->>'totalQty')::bigint THEN
       SELECT (i->>'invoiceDate')::date INTO targetday FROM jsonb_array_elements(public._pms_read_finance_state()->'supplierInvoices') i WHERE i->>'id'=source;
       ctl:=public.pms_control_commit(jsonb_build_array(jsonb_build_object('kind','receipt','ref','GR24-'||p_request,'day',targetday,'sku',sku,'qty',more,'unit',p_body->>'unit','invoiceId',source,'lineId',key)),v,false,p_session_token);
       IF (ctl->>'ok')::boolean IS DISTINCT FROM true THEN RAISE EXCEPTION 'Phiếu nhập chưa ghi sổ';END IF;
       res:=res||jsonb_build_object('posted',true,'accountingDay',targetday);
     END IF;
    ELSE
     IF nullif(fromloc,'') IS NULL OR (k='transfer' AND (nullif(toloc,'') IS NULL OR toloc=fromloc)) THEN RAISE EXCEPTION 'Chọn điểm xuất và điểm nhận khác nhau';END IF;
     SELECT coalesce(sum((detail->>'qty')::bigint),0) INTO available FROM public.pms_fin_controls WHERE detail->>'sku'=sku AND day<=dt;
     IF NOT EXISTS(SELECT FROM public.pms_fin_controls WHERE detail->>'sku'=sku AND detail->>'unit'=p_body->>'unit') OR EXISTS(SELECT FROM public.pms_fin_controls WHERE detail->>'sku'=sku AND day>dt) OR EXISTS(SELECT FROM public.pms_ops24_event WHERE kind IN ('transfer','local_issue') AND result->>'sku'=sku AND day>dt) THEN RAISE EXCEPTION 'Sai đơn vị hoặc ngày trước nghiệp vụ kho';END IF;
     IF fromloc='MAIN' THEN
       SELECT available-coalesce(sum(CASE WHEN kind='transfer' AND result->>'toLoc'<>'MAIN' THEN (result->>'qty')::bigint ELSE 0 END - CASE WHEN result->>'fromLoc'<>'MAIN' THEN (result->>'qty')::bigint ELSE 0 END),0) INTO available FROM public.pms_ops24_event WHERE kind IN ('transfer','local_issue') AND result->>'sku'=sku;
     ELSE
       SELECT coalesce(sum(CASE WHEN kind='transfer' AND result->>'toLoc'=fromloc THEN (result->>'qty')::bigint ELSE 0 END - CASE WHEN result->>'fromLoc'=fromloc THEN (result->>'qty')::bigint ELSE 0 END),0) INTO available FROM public.pms_ops24_event WHERE kind IN ('transfer','local_issue') AND result->>'sku'=sku;
     END IF;
     IF available<qty THEN RAISE EXCEPTION 'Điểm xuất không đủ tồn';END IF;
     IF k='local_issue' AND nullif(p_body->>'serviceId','') IS NOT NULL AND NOT EXISTS(SELECT FROM public.pms_bookings a CROSS JOIN LATERAL jsonb_array_elements(a.payload->'services') srv WHERE a.id=bid AND srv->>'id'=p_body->>'serviceId' AND coalesce(srv->>'status','active')<>'cancelled') THEN RAISE EXCEPTION 'Không tìm thấy dịch vụ nguồn';END IF;
     IF k='local_issue' THEN ctl:=public.pms_control_commit(jsonb_build_array(jsonb_build_object('kind','issue','ref','PX24-'||p_request,'day',dt,'qty',qty,'unit',p_body->>'unit','sku',sku,'costItemId',p_body->>'costItemId','purpose',p_body->>'purpose')),v,false,p_session_token);END IF;
     IF k='local_issue' AND (ctl->>'ok')::boolean IS DISTINCT FROM true THEN RAISE EXCEPTION 'Phiếu xuất chưa ghi sổ';END IF;
     res:=p_body||jsonb_build_object('sku',sku,'qty',qty,'costValue',abs(coalesce((ctl->'rows'->0->>'value')::numeric,0)));
    END IF;
   END IF;
 ELSE
   SELECT payload INTO b FROM public.pms_bookings WHERE pms_bookings.id=bid FOR UPDATE;
   IF b IS NULL THEN RAISE EXCEPTION 'Không tìm thấy booking';END IF;
   m:=coalesce(b->'ops24','{}'::jsonb);room:=b->>'roomId';arr:=(b->>'checkin')::date;dep:=(b->>'checkout')::date;
   IF k NOT IN ('invoice','roster') AND (b->>'status'='cancelled' OR nullif(b->>'checkedOutAt','') IS NOT NULL AND k NOT IN ('net_ota','net_ota_reverse','split')) THEN RAISE EXCEPTION 'Đơn đã kết thúc';END IF;
   IF k IN ('arrive','move','depart','service','noshow','resize') AND EXISTS(SELECT FROM public.pms_ops24_event WHERE kind='night_close' AND day=dt) THEN RAISE EXCEPTION 'Ngày vận hành đã chốt';END IF;
   IF k IN ('quote','split') AND EXISTS(SELECT FROM public.pms_ops24_event WHERE kind='night_close' AND day>=arr AND day<dep) THEN RAISE EXCEPTION 'Đã chốt ngày trong kỳ lưu trú';END IF;
   IF k='arrive' THEN
    IF dt<arr OR dt>=dep OR m ? 'arrived' OR (public._pms24_room_status(room,dt)->>'ready'<>'true' AND (room<>'DORM' OR public._pms24_room_status(room,dt)->>'label' IN ('Còn lượt dọn chưa hoàn tất','Sự cố đang chặn phòng'))) THEN RAISE EXCEPTION 'Kiểm tra ngày đến, tình trạng lưu trú và trạng thái kiểm phòng';END IF;
    m:=m||jsonb_build_object('stay','inhouse','arrived',dt,'assignedRoom',room);
   ELSIF k='noshow' THEN
    IF dt<arr OR m ? 'arrived' OR nullif(btrim(p_body->>'reason'),'') IS NULL OR coalesce((b->>'paidAmount')::numeric,0)>0 OR EXISTS(SELECT FROM jsonb_array_elements(public._pms_read_finance_state()->'transactions') t WHERE coalesce(t->>'status','posted')<>'voided' AND t->>'txType' IN ('customer_payment','legacy_payment') AND (t->>'bookingId'=bid OR nullif(b->>'bookingCode','') IS NOT NULL AND t->>'groupCode'=b->>'bookingCode')) THEN RAISE EXCEPTION 'Kiểm tra ngày, lý do, cọc và tình trạng khách trước khi ghi khách không đến';END IF;
    b:=b||jsonb_build_object('status','cancelled','cancelledAt',now(),'cancelReason',p_body->>'reason','retainedDepositAmount',0);m:=m||jsonb_build_object('stay','noshow');
   ELSIF k IN ('quote','resize','move','depart') THEN
    rates:=public._pms24_rates(b);
    IF k='quote' THEN
     SELECT result INTO plan FROM public.pms_ops24_event WHERE kind='plan' AND result->>'code'=p_body->>'code' ORDER BY seq DESC LIMIT 1;
     IF plan IS NULL OR arr<(plan->>'from')::date OR dep-1>(plan->>'through')::date OR (nullif(plan->>'tour','') IS NOT NULL AND plan->>'tour' IS DISTINCT FROM b->>'tourName') OR (nullif(plan->>'room','') IS NOT NULL AND plan->>'room'<>room) THEN RAISE EXCEPTION 'Bảng giá không áp dụng cho phòng, tour hoặc kỳ này'; END IF;
     SELECT jsonb_agg(jsonb_build_object('day',arr+i,'amount',CASE WHEN (plan->'special') ? ((arr+i)::text) THEN (plan->'special'->>((arr+i)::text))::bigint WHEN extract(isodow FROM arr+i) IN (5,6) THEN (plan->>'weekend')::bigint ELSE (plan->>'weekday')::bigint END) ORDER BY i) INTO rates FROM generate_series(0,dep-arr-1)i;
     m:=m||jsonb_build_object('ratePlan',plan,'freeReason',p_body->>'reason');
    ELSE
     IF m->>'stay' IS DISTINCT FROM 'inhouse' THEN RAISE EXCEPTION 'Cần xác nhận khách đang ở';END IF;
     IF k='move' THEN
      dest:=p_body->>'target';IF dest NOT IN ('101','102','104','106','107','201','202','203','204','205','206','207','301','302','303','304','305','306','307','401','402','403','404','405','406','407') OR dt<arr OR dt>=dep OR dest=room OR dest='DORM' OR room='DORM' OR dest IS NULL OR public._pms24_room_status(dest,dt)->>'ready'<>'true' THEN RAISE EXCEPTION 'Kiểm tra phòng mới, ngày chuyển và trạng thái sẵn sàng';END IF;
      IF dt=arr THEN
       PERFORM public._pms24_dirty(room,bid,dt,p_request,who);
       b:=b||jsonb_build_object('roomId',dest);m:=m||jsonb_build_object('assignedRoom',dest);
      ELSE
      id:='seg_'||md5(p_request);groupcode:=coalesce(nullif(b->>'bookingCode',''),'STAY-'||bid);
      SELECT jsonb_agg(z ORDER BY z->>'day') INTO l FROM jsonb_array_elements(rates)z WHERE z->>'day'>=dt::text;
      b2:=(b-'ops24'-'revision'-'chargeHistory'-'confirmationPdf'-'idempotencyKey')||jsonb_build_object('id',id,'roomId',dest,'bookingCode',groupcode,'checkin',dt,'roomAmount',(SELECT sum((z->>'amount')::bigint) FROM jsonb_array_elements(l)z),'totalAmount',0,'paidAmount',0,'services','[]'::jsonb,'adjustments','[]'::jsonb,'checkedOutAt','');
      x:=jsonb_build_object('stay','inhouse','arrived',dt,'assignedRoom',dest,'origin',coalesce(m->>'origin',bid),'rates',l,'arrival',dt,'departure',dep,'ratePlan',m->'ratePlan','freeReason',m->>'freeReason');
      IF m->'splits' ? 'room' THEN
       plan:=m->'splits'->'room';
       SELECT sum((z->>'amount')::numeric) INTO amt FROM jsonb_array_elements(rates)z;
       more:=amt-(b2->>'roomAmount')::bigint;
       qty:=CASE WHEN plan->>'mode'='bps' THEN round(more*(plan->>'share')::numeric/10000) ELSE round(more*(plan->>'share')::numeric/nullif(amt,0)) END;
       n:=CASE WHEN plan->>'mode'='bps' THEN round(amt*(plan->>'share')::numeric/10000) ELSE (plan->>'share')::numeric END;
       m:=jsonb_set(m,'{splits,room}',plan||jsonb_build_object('mode','vnd','share',qty));
       x:=x||jsonb_build_object('splits',jsonb_build_object('room',plan||jsonb_build_object('mode','vnd','share',n-qty)));
      END IF;
      PERFORM public._pms24_save(b2,x,p_session_token,'Chuyển phòng đến');
      b:=b||jsonb_build_object('bookingCode',groupcode);m:=m||jsonb_build_object('nextSegment',id);
      END IF;
     END IF;
     nd:=CASE WHEN k='move' AND dt=arr THEN dep WHEN k='resize' THEN (p_body->>'departure')::date ELSE dt END;
     IF nd IS NULL OR nd<=arr OR nd<dt OR nd-arr>365 THEN RAISE EXCEPTION 'Ngày trả mới không hợp lệ';END IF;
     IF nd>dep THEN
      amt:=(p_body->>'extraRate')::bigint;IF amt IS NULL OR amt<0 THEN RAISE EXCEPTION 'Nhập giá mỗi đêm gia hạn';END IF;
      SELECT rates||jsonb_agg(jsonb_build_object('day',dep+i,'amount',amt) ORDER BY i) INTO rates FROM generate_series(0,nd-dep-1)i;
     ELSE SELECT jsonb_agg(z ORDER BY z->>'day') INTO rates FROM jsonb_array_elements(rates)z WHERE z->>'day'<nd::text;END IF;
     dep:=nd;b:=b||jsonb_build_object('checkout',dep);
     IF k='depart' OR k='move' AND dt<>arr THEN b:=b||jsonb_build_object('checkedOutAt',now(),'checkedOutBy',who);m:=m||jsonb_build_object('stay','departed');PERFORM public._pms24_dirty(room,bid,dt,p_request,who);END IF;
    END IF;
    m:=m||jsonb_build_object('rates',rates,'arrival',arr,'departure',dep);b:=b||jsonb_build_object('roomAmount',(SELECT sum((z->>'amount')::bigint) FROM jsonb_array_elements(rates)z));
   ELSIF k='service' THEN
    IF m->>'stay' IS DISTINCT FROM 'inhouse' OR dt<arr OR dt>dep THEN RAISE EXCEPTION 'Khách chưa ở phòng hoặc ngày dịch vụ không hợp lệ';END IF;
    qty:=(p_body->>'qty')::bigint;amt:=(p_body->>'unitPrice')::bigint;
    IF qty IS NULL OR qty NOT BETWEEN 1 AND 999 OR amt IS NULL OR amt NOT BETWEEN 0 AND 100000000 OR coalesce(p_body->>'payer','') NOT IN ('guest','tour','ota') OR nullif(btrim(p_body->>'name'),'') IS NULL THEN RAISE EXCEPTION 'Kiểm tra dịch vụ, số lượng, giá và người trả';END IF;
    id:='sv24_'||md5(p_request);res:=jsonb_build_object('id',id,'name',p_body->>'name','category',p_body->>'category','qty',qty,'unitPrice',amt,'amount',qty*amt,'serviceDate',dt,'status','active');
    b:=b||jsonb_build_object('services',coalesce(b->'services','[]')||jsonb_build_array(res),'folioRouting',coalesce(b->'folioRouting','{}')||jsonb_build_object('service:'||id,p_body->>'payer'));
   ELSIF k='split' THEN
    key:=p_body->>'line';IF key='room' THEN amt:=coalesce((b->>'roomAmount')::bigint,(b->>'totalAmount')::bigint);ELSE SELECT (s->>'amount')::bigint INTO amt FROM jsonb_array_elements(b->'services')s WHERE 'service:'||(s->>'id')=key AND coalesce(s->>'status','active')<>'cancelled';END IF;
    IF coalesce(amt,0)<=0 OR coalesce(p_body->>'first','') NOT IN ('guest','tour','ota') OR coalesce(p_body->>'second','') NOT IN ('guest','tour','ota') OR p_body->>'first'=p_body->>'second' THEN RAISE EXCEPTION 'Cần dòng tính tiền hợp lệ và hai người trả khác nhau';END IF;
    IF EXISTS(SELECT FROM public._pms24_active_fee WHERE booking_id=bid) THEN RAISE EXCEPTION 'Cần đảo khoản cấn phí trước khi chia lại';END IF;
    qty:=(p_body->>'share')::bigint;IF qty IS NULL OR coalesce(p_body->>'mode','') NOT IN ('vnd','bps') OR qty<0 OR qty>(CASE WHEN p_body->>'mode'='bps' THEN 10000 ELSE amt END) THEN RAISE EXCEPTION 'Phần chia vượt giá trị dòng';END IF;
    m:=m||jsonb_build_object('splits',coalesce(m->'splits','{}')||jsonb_build_object(key,p_body-'day'-'kind'-'booking'));
   ELSIF k='roster' THEN
    IF jsonb_typeof(p_body->'guests') IS DISTINCT FROM 'array' OR jsonb_array_length(p_body->'guests')>100 OR EXISTS(SELECT FROM jsonb_array_elements(p_body->'guests')g WHERE nullif(btrim(g->>'name'),'') IS NULL) THEN RAISE EXCEPTION 'Danh sách khách không hợp lệ';END IF;
    res:=jsonb_build_object('guests',p_body->'guests');
   ELSIF k='invoice' THEN
    IF (p_body->>'state' IN ('adjusted','replaced') AND nullif(btrim(p_body->>'previous'),'') IS NULL) OR coalesce(p_body->>'state','') NOT IN ('draft','issued','adjusted','replaced') OR (p_body->>'state'<>'draft' AND (nullif(btrim(p_body->>'externalId'),'') IS NULL OR nullif(btrim(p_body->>'provider'),'') IS NULL)) THEN RAISE EXCEPTION 'Chứng từ đã phát hành cần mã tra cứu và nhà cung cấp';END IF;
    IF p_body->>'state' IN ('adjusted','replaced') AND NOT EXISTS(SELECT FROM public.pms_ops24_event e WHERE e.kind='invoice' AND e.booking_id=bid AND e.result->>'externalId'=p_body->>'previous' AND e.result->>'provider'=p_body->>'provider' AND e.result->>'state'<>'draft') THEN RAISE EXCEPTION 'Không tìm thấy hóa đơn gốc của đơn phòng';END IF;
    IF p_body->>'state'<>'draft' AND EXISTS(SELECT FROM public.pms_ops24_event e WHERE e.kind='invoice' AND e.result->>'provider'=p_body->>'provider' AND e.result->>'externalId'=p_body->>'externalId' AND e.result->>'state'<>'draft') THEN RAISE EXCEPTION 'Mã hóa đơn đã ghi nhận';END IF;
    res:=p_body-'kind'-'booking'-'day';
   ELSIF k='net_ota_reverse' THEN
    SELECT result INTO x FROM public._pms24_active_fee WHERE booking_id=bid AND request_id=p_body->>'original' AND day<=dt;
    IF x IS NULL OR nullif(btrim(p_body->>'reason'),'') IS NULL THEN RAISE EXCEPTION 'Chọn khoản cấn phí còn hiệu lực và nhập lý do';END IF;
    res:=x||jsonb_build_object('id',p_request,'fee',-(x->>'fee')::numeric,'day',dt,'original',x->>'id','reason',p_body->>'reason');
    m:=m||jsonb_build_object('netFees',coalesce(m->'netFees','[]')||jsonb_build_array(res));
   ELSIF k='net_ota' THEN
    f:=public._pms_read_finance_state();
    SELECT detail INTO bank FROM public.pms_fin_controls a WHERE a.kind='bank' AND ref=p_body->>'bankRef' AND NOT EXISTS(SELECT FROM public.pms_fin_controls z WHERE z.kind='reverse' AND z.detail->>'sourceSeq'=a.seq::text);
    SELECT detail INTO notice FROM public.pms_fin_controls a WHERE a.kind='notice' AND ref=p_body->>'notice' AND NOT EXISTS(SELECT FROM public.pms_fin_controls z WHERE z.kind='reverse' AND z.detail->>'sourceSeq'=a.seq::text);
    IF bank IS NULL OR notice IS NULL OR EXISTS(SELECT FROM public.pms_fin_controls a WHERE kind='ota' AND (detail->>'bankRef'=p_body->>'bankRef' OR detail->>'notice'=p_body->>'notice') AND NOT EXISTS(SELECT FROM public.pms_fin_controls z WHERE z.kind='reverse' AND z.detail->>'sourceSeq'=a.seq::text))
    OR EXISTS(SELECT FROM public._pms24_active_fee WHERE (result->>'bankRef'=p_body->>'bankRef' OR result->>'notice'=p_body->>'notice')) THEN RAISE EXCEPTION 'Nguồn đã dùng hoặc chưa đối soát ngân hàng';END IF;
    IF b->'ops24'->'splits' ? 'room' OR EXISTS(SELECT FROM public.pms_fin_controls a WHERE (a.kind='notice' AND a.ref=p_body->>'notice' OR a.kind='bank' AND a.ref=p_body->>'bankRef') AND a.day>dt) OR notice->>'channel' IS DISTINCT FROM b->>'channelKey' OR coalesce(b->'folioRouting'->>'room','ota')<>'ota' OR (notice->>'fee')::numeric<=0 OR (notice->>'net')::numeric<>(bank->>'amount')::numeric OR bank->>'fee'<>'0' OR notice->>'refund'<>'0' OR bank->>'refund'<>'0' OR EXISTS(SELECT FROM jsonb_array_elements(notice->'lines') z WHERE z->>'bookingId' IS DISTINCT FROM bid) OR EXISTS(SELECT FROM jsonb_array_elements(f->'transactions')t WHERE bank->'txIds' ? (t->>'id') AND (t->>'txType'<>'customer_payment' OR t->>'bookingId' IS DISTINCT FROM bid OR coalesce(b->'folioRouting'->>('receipt:'||(t->>'id')),'ota')<>'ota' OR t->>'receivedDate'<arr::text OR t->>'receivedDate'>dt::text)) THEN RAISE EXCEPTION 'Thu ròng cần cùng booking, kênh thu hộ, thực nhận đúng bảng kê và phí có bằng chứng';END IF;
    IF nullif(btrim(p_body->>'evidence'),'') IS NULL OR coalesce((p_body->>'noExistingFee')::boolean,false)=false THEN RAISE EXCEPTION 'Xác nhận căn cứ phí và kiểm tra chi phí đã ghi';END IF;
    fee:=(notice->>'fee')::numeric;res:=jsonb_build_object('notice',p_body->>'notice','bankRef',p_body->>'bankRef','fee',fee,'day',dt,'id',p_request,'evidence',p_body->>'evidence');
    m:=m||jsonb_build_object('netFees',coalesce(m->'netFees','[]')||jsonb_build_array(res));
   ELSE RAISE EXCEPTION 'Nghiệp vụ không được hỗ trợ';END IF;
   IF k IN ('quote','move','resize','depart','service','split','net_ota','net_ota_reverse') THEN
    gl:=public._pms24_gl_periods(p_session_token);
    IF (gl->>'ok')::boolean IS DISTINCT FROM true OR jsonb_typeof(gl->'enterpriseGlState'->'periods') IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Chưa xác minh kỳ sổ cái';END IF;
    IF k IN ('quote','move','resize','depart','split') AND EXISTS(SELECT FROM generate_series(date_trunc('month',arr::timestamp),date_trunc('month',greatest(dep,(b->>'checkout')::date)::timestamp),interval '1 month') z WHERE gl->'enterpriseGlState'->'periods'->((gl->'enterpriseGlState'->>'activeEntityId')||':'||to_char(z,'YYYY-MM'))->>'status'='locked') THEN RAISE EXCEPTION 'Kỳ lưu trú đã khóa';END IF;
    IF gl->'enterpriseGlState'->'periods'->((gl->'enterpriseGlState'->>'activeEntityId')||':'||to_char(dt,'YYYY-MM'))->>'status'='locked' THEN RAISE EXCEPTION 'Kỳ sổ cái đã khóa';END IF;
   END IF;
   IF k='net_ota' AND fee>public._pms_booking_payable(b)-greatest(coalesce((b->>'paidAmount')::numeric,0),coalesce((SELECT sum((t->>'amount')::numeric*CASE WHEN t->>'txType'='customer_refund' THEN -1 ELSE 1 END) FROM jsonb_array_elements(f->'transactions')t WHERE t->>'bookingId'=bid AND t->>'txType' IN ('customer_payment','customer_refund') AND coalesce(t->>'status','posted')<>'voided'),0)) THEN RAISE EXCEPTION 'Phí vượt số còn phải thu của đơn'; END IF;
   IF m->'splits'->'room'->>'mode'='vnd' AND (m->'splits'->'room'->>'share')::numeric>(b->>'roomAmount')::numeric THEN RAISE EXCEPTION 'Điều chỉnh phần chia VND trước khi giảm giá trị phòng'; END IF;
   IF k NOT IN ('roster','invoice') THEN PERFORM public._pms24_save(b,m,p_session_token,k);END IF;
 END IF;
 INSERT INTO public.pms_ops24_event(request_id,kind,day,actor,booking_id,room_id,body,result) VALUES(p_request,k,dt,who,bid,room,p_body,res);
 v:=public._pms_bump_version('OPS24_'||upper(k),coalesce(bid,''),coalesce(room,''),who);
 RETURN jsonb_build_object('ok',true,'version',v,'result',res);
END $$;
REVOKE ALL ON FUNCTION public._pms24_rates(jsonb),public._pms24_room_status(text,date),public._pms24_dirty(text,text,date,text,text),public._pms24_save(jsonb,jsonb,text,text),public._pms24_night(date,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.pms_ops24_state(date,text),public.pms_ops24_apply(jsonb,bigint,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pms_ops24_state(date,text),public.pms_ops24_apply(jsonb,bigint,text,text) TO anon,authenticated;

-- Keep the installed v2.3 payable rule and subtract only separately documented non-cash clearance.
DO $$BEGIN
 IF to_regprocedure('public._pms24_payable_base(jsonb)') IS NULL THEN
 ALTER FUNCTION public._pms_booking_payable(jsonb) RENAME TO _pms24_payable_base;
 END IF;
END $$;
CREATE OR REPLACE FUNCTION public._pms_booking_payable(b jsonb) RETURNS numeric LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public AS $$
 SELECT greatest(0,public._pms24_payable_base(b)-coalesce((SELECT sum((f->>'fee')::numeric) FROM jsonb_array_elements(b->'ops24'->'netFees') f),0))
$$;
REVOKE ALL ON FUNCTION public._pms_booking_payable(jsonb),public._pms24_payable_base(jsonb) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public._pms24_control_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE original public.pms_fin_controls%ROWTYPE; allocated numeric;
BEGIN
 IF NEW.kind='receipt' AND EXISTS(SELECT FROM public.pms_ops24_event e WHERE e.kind='delivery' AND e.result->>'invoiceId'=NEW.detail->>'invoiceId' AND e.result->>'lineId'=NEW.detail->>'lineId') AND NEW.ref NOT LIKE 'GR24-%' THEN RAISE EXCEPTION 'Hoàn tất phiếu đang nhận từng phần trong Điều hành';END IF;
 IF NEW.kind='ota' AND EXISTS(SELECT FROM public._pms24_active_fee WHERE (result->>'notice'=NEW.detail->>'notice' OR result->>'bankRef'=NEW.detail->>'bankRef')) THEN RAISE EXCEPTION 'Bảng kê đã cấn phí thu ròng';END IF;
 IF NEW.kind='reverse' THEN
 SELECT * INTO original FROM public.pms_fin_controls WHERE seq=(NEW.detail->>'sourceSeq')::bigint;
 IF EXISTS(SELECT FROM public.pms_ops24_event e WHERE (e.kind='local_issue' AND original.kind='issue' AND original.ref='PX24-'||e.request_id) OR (e.kind='delivery' AND original.kind='receipt' AND original.ref='GR24-'||e.request_id)) THEN RAISE EXCEPTION 'Chứng từ gắn điểm kho, cần đối chiếu cả lượng tại điểm và sổ kho trước khi điều chỉnh';END IF;
 IF EXISTS(SELECT FROM public._pms24_active_fee WHERE (original.kind='notice' AND result->>'notice'=original.ref OR original.kind='bank' AND result->>'bankRef'=original.ref)) THEN RAISE EXCEPTION 'Chứng từ đã cấn phí, cần điều chỉnh kế toán có đối ứng';END IF;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public._pms24_control_guard() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS pms24_control_guard ON public.pms_fin_controls;
CREATE TRIGGER pms24_control_guard BEFORE INSERT ON public.pms_fin_controls FOR EACH ROW EXECUTE FUNCTION public._pms24_control_guard();

CREATE OR REPLACE FUNCTION public._pms24_check_location() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE sku_value text:=NEW.detail->>'sku'; total_qty bigint; other_qty bigint;
BEGIN
 IF sku_value IS NULL THEN RETURN NULL;END IF;
 SELECT coalesce(sum((detail->>'qty')::bigint),0) INTO total_qty FROM public.pms_fin_controls WHERE detail->>'sku'=sku_value;
 SELECT coalesce(sum(CASE WHEN kind='transfer' AND result->>'toLoc'<>'MAIN' THEN (result->>'qty')::bigint ELSE 0 END - CASE WHEN result->>'fromLoc'<>'MAIN' THEN (result->>'qty')::bigint ELSE 0 END),0) INTO other_qty FROM public.pms_ops24_event WHERE kind IN ('transfer','local_issue') AND result->>'sku'=sku_value;
 IF total_qty<other_qty THEN RAISE EXCEPTION 'Tồn tại kho chính không đủ, kiểm tra các điểm đang giữ vật tư';END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public._pms24_check_location() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS pms24_location ON public.pms_fin_controls;
CREATE CONSTRAINT TRIGGER pms24_location AFTER INSERT ON public.pms_fin_controls DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public._pms24_check_location();
-- Restore operations and finance at one consistent database point.
DO $$BEGIN
 IF to_regprocedure('public._pms24_restore_base(jsonb,text,text)') IS NULL THEN
   ALTER FUNCTION public.pms_restore_full_backup(jsonb,text,text) RENAME TO _pms24_restore_base;
 END IF;
END $$;
CREATE OR REPLACE FUNCTION public.pms_restore_full_backup(p_backup jsonb,p_actor_name text DEFAULT '',p_session_token text DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM public._pms_require_session(p_session_token,'admin:restore');
 PERFORM pg_advisory_xact_lock(72839104);
 IF EXISTS(SELECT FROM public.pms_ops24_event) THEN RAISE EXCEPTION 'Có lịch sử vận hành v2.4. Dùng bản sao lưu toàn cơ sở dữ liệu và phục hồi đồng bộ';END IF;
 RETURN public._pms24_restore_base(p_backup,p_actor_name,p_session_token);
END $$;
REVOKE ALL ON FUNCTION public._pms24_restore_base(jsonb,text,text),public.pms_restore_full_backup(jsonb,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.pms_restore_full_backup(jsonb,text,text) TO anon,authenticated;
CREATE OR REPLACE FUNCTION public._pms24_delete_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF EXISTS(SELECT FROM public.pms_ops24_event WHERE booking_id=OLD.id) OR EXISTS(SELECT FROM public.pms_ops24_booking WHERE id=OLD.id) THEN RAISE EXCEPTION 'Đơn đã có lịch sử điều hành, cần giữ chứng từ nguồn';END IF;
 RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION public._pms24_delete_guard() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS pms24_delete_guard ON public.pms_bookings;
CREATE TRIGGER pms24_delete_guard BEFORE DELETE ON public.pms_bookings FOR EACH ROW EXECUTE FUNCTION public._pms24_delete_guard();
NOTIFY pgrst, 'reload schema';
COMMIT;
