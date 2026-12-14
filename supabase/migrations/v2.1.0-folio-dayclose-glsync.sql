BEGIN;

CREATE TABLE IF NOT EXISTS public.pms_daily_closes (
  business_day date PRIMARY KEY,
  closed_at timestamptz NOT NULL DEFAULT now(),
  closed_by text NOT NULL,
  report jsonb NOT NULL
);
ALTER TABLE public.pms_daily_closes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pms_daily_closes FROM PUBLIC, anon, authenticated;

-- Daily cashier close. Build the complete report inside the same transaction as the write.
CREATE OR REPLACE FUNCTION public.pms_day_close(p_day date, p_expected jsonb DEFAULT NULL, p_session_token text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  actor jsonb; fin jsonb; report jsonb; saved public.pms_daily_closes%ROWTYPE;
  shift_count int; legacy_count int; txs jsonb; funds jsonb := '[]'; fund text;
  opening jsonb; chk jsonb; movement numeric; difference numeric; balance numeric;
  active_today boolean; blockers int := 0;
BEGIN
  actor := public._pms_require_session(p_session_token,'reports:management');
  IF p_day IS NULL OR p_day > (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN
    RETURN jsonb_build_object('ok',false,'error','Ngày nghiệp vụ không hợp lệ.');
  END IF;
  PERFORM pg_advisory_xact_lock(72839104);
  SELECT * INTO saved FROM public.pms_daily_closes WHERE business_day=p_day;
  IF FOUND THEN
    RETURN jsonb_build_object('ok',true,'closed',true,'report',saved.report,'closedBy',saved.closed_by,'closedAt',saved.closed_at);
  END IF;
  fin := public._pms_read_finance_state();
  IF jsonb_typeof(fin->'transactions') IS DISTINCT FROM 'array' THEN
    RETURN jsonb_build_object('ok',false,'error','Chưa tải được dữ liệu tài chính.');
  END IF;
  SELECT count(*) INTO shift_count FROM jsonb_array_elements(fin->'cashShifts') s
   WHERE s->>'shiftDate' <= p_day::text AND (s->>'status' NOT IN ('confirmed','resolved') OR s->>'discrepancyStatus'='pending_review');
  SELECT count(*) INTO legacy_count FROM jsonb_array_elements(fin->'transactions') t
   WHERE t->>'txType'='legacy_payment' AND coalesce(t->>'legacyStatus','') NOT IN ('reconciled','reconciled_in_opening')
     AND coalesce(t->>'status','posted')<>'voided' AND coalesce(t->>'receivedDate',left(t->>'recordedAt',10),p_day::text)<=p_day::text;
  SELECT coalesce(jsonb_agg(t ORDER BY t->>'id'),'[]') INTO txs FROM jsonb_array_elements(fin->'transactions') t
   WHERE t->>'receivedDate'=p_day::text AND coalesce(t->>'status','posted') <> 'voided'
     AND (t->>'txType'<>'legacy_payment' OR t->>'legacyStatus'='reconciled');
  FOREACH fund IN ARRAY ARRAY['cash_frontdesk','bank_main'] LOOP
    SELECT o INTO opening FROM jsonb_array_elements(fin->'openingBalances') o WHERE o->>'fundId'=fund
      AND coalesce(o->>'asOfDate',o->>'effectiveDate')<=p_day::text ORDER BY coalesce(o->>'asOfDate',o->>'effectiveDate') DESC LIMIT 1;
    SELECT c INTO chk FROM jsonb_array_elements(fin->'reconciliationChecks') c
     WHERE c->>'fundId'=fund AND c->>'asOfDate'=p_day::text ORDER BY c->>'checkedAt' DESC LIMIT 1;
    SELECT coalesce(sum((t->>'amount')::numeric * CASE
      WHEN t->>'txType'='fund_transfer' AND t->>'fromFundId'=fund THEN -1
      WHEN t->>'txType'='fund_transfer' AND t->>'toFundId'=fund THEN 1
      WHEN t->>'fundId' IS DISTINCT FROM fund THEN 0
      WHEN t->>'txType' IN ('customer_payment','balance_adjustment') THEN 1
      WHEN t->>'txType'='legacy_payment' AND t->>'legacyStatus'='reconciled' THEN 1
      WHEN t->>'txType' IN ('customer_refund','supplier_payment') THEN -1 ELSE 0 END),0)
      INTO movement FROM jsonb_array_elements(fin->'transactions') t WHERE coalesce(t->>'status','posted')<>'voided'
      AND t->>'receivedDate' BETWEEN coalesce(opening->>'asOfDate',opening->>'effectiveDate','0001-01-01') AND p_day::text;
    balance := coalesce((opening->>'amount')::numeric,0)+movement;
    difference := (chk->>'actualBalance')::numeric-balance;
    SELECT EXISTS(SELECT 1 FROM jsonb_array_elements(txs) t WHERE fund IN (t->>'fundId',t->>'fromFundId',t->>'toFundId')) INTO active_today;
    IF (active_today AND chk IS NULL) OR coalesce(difference,0)<>0 THEN blockers:=blockers+1; END IF;
    funds:=funds||jsonb_build_array(jsonb_build_object('fund',fund,'balance',balance,'actual',chk->'actualBalance','difference',difference,'active',active_today));
  END LOOP;
  report:=jsonb_build_object('day',p_day,'funds',funds,'openShifts',shift_count,'pendingLegacy',legacy_count,
     'blockers',blockers+shift_count+legacy_count,'ledgerVersion',fin->'ledgerVersion','transactions',txs);
  IF p_expected IS NULL THEN RETURN jsonb_build_object('ok',true,'closed',false,'report',report); END IF;
  IF report IS DISTINCT FROM p_expected THEN RETURN jsonb_build_object('ok',false,'error','Dữ liệu vừa thay đổi. Hãy tải lại để kiểm tra.'); END IF;
  IF (report->>'blockers')::int>0 THEN RETURN jsonb_build_object('ok',false,'error','Còn ca, số dư hoặc chứng từ chưa đối chiếu.'); END IF;
  INSERT INTO public.pms_daily_closes(business_day,closed_by,report) VALUES(p_day,coalesce(actor->>'staffName',actor->>'username'),report) RETURNING * INTO saved;
  RETURN jsonb_build_object('ok',true,'closed',true,'report',saved.report,'closedBy',saved.closed_by,'closedAt',saved.closed_at);
END $$;
REVOKE ALL ON FUNCTION public.pms_day_close(date,jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pms_day_close(date,jsonb,text) TO anon,authenticated;

-- Serialize v2.1 auto-posts and reject stale GL/PMS inputs. The existing v2.0 GL
-- functions remain responsible for authorization, posting and locked-period checks.
CREATE OR REPLACE FUNCTION public.pms_gl_sync_checked(p_payload jsonb,p_expected_store bigint,p_expected_gl jsonb,p_session_token text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE actual jsonb; ver bigint;
BEGIN
  PERFORM public._pms_require_session(p_session_token,'reports:management');
  PERFORM pg_advisory_xact_lock(72839104);
  SELECT coalesce((value->>'version')::bigint,0) INTO ver FROM public.pms_meta WHERE key='store_version';
  actual:=public.pms_gl_get_state(p_session_token=>p_session_token);
  IF coalesce(ver,0) IS DISTINCT FROM p_expected_store OR actual->'enterpriseGlState' IS NULL OR p_expected_gl IS NULL OR ((actual->'enterpriseGlState') - 'updatedAt'::text) IS DISTINCT FROM (p_expected_gl - 'updatedAt'::text) THEN
    RETURN jsonb_build_object('ok',false,'error','Sổ vừa thay đổi. Tải lại rồi đồng bộ lại.');
  END IF;
  RETURN public.pms_gl_sync_pms(p_payload=>p_payload,p_session_token=>p_session_token);
END $$;
REVOKE ALL ON FUNCTION public.pms_gl_sync_checked(jsonb,bigint,jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pms_gl_sync_checked(jsonb,bigint,jsonb,text) TO anon,authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
