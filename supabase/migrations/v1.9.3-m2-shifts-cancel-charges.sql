-- ============================================================================
-- DONGVAN PMS v1.9.3 INCREMENTAL MIGRATION — MỐC 2 (2A, 2B, 2C)
-- Targets: schema-1.sql (v1.9.0) + Dongvan-PMS-v1.9.1-migration.sql
-- Idempotent, wrapped in a single transaction, safe to run twice.
-- Fixes:
--   2A. Cash Shift Handover field unification, atomic closed snapshot & lock,
--       overnight shifts, 4-eyes confirm guard, explicit discrepancy approval.
--   2B. Booking Cancellation & Deposit split disposition (refund + retain),
--       idempotency, group single-room cancel, cross-fund refund, policy date.
--   2C. Line-level services & adjustments persistence, server recalculation,
--       cancelled service audit, expectedRevision conflict guard & history.
-- ============================================================================

BEGIN;

-- Helper: authoritative payable amount for a booking (excludes cancelled lines,
-- supports retained deposits on both 'retained' and 'split' dispositions)
CREATE OR REPLACE FUNCTION public._pms_booking_payable(b JSONB)
RETURNS NUMERIC
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_status TEXT := LOWER(COALESCE(b->>'status', 'active'));
  v_disp TEXT := LOWER(COALESCE(b->>'depositDisposition', b->>'disposition', ''));
  v_services BIGINT := 0;
  v_adjustments BIGINT := 0;
  v_room BIGINT := 0;
BEGIN
  IF v_status IN ('cancelled', 'canceled') THEN
    IF v_disp IN ('retained', 'split') THEN
      RETURN GREATEST(0, ROUND(COALESCE((b->>'retainedDepositAmount')::NUMERIC, (b->'cancelDepositPolicy'->>'retainedAmount')::NUMERIC, 0))::BIGINT);
    END IF;
    RETURN 0;
  END IF;

  IF b ? 'services' AND jsonb_typeof(b->'services') = 'array' THEN
    SELECT COALESCE(SUM(
      CASE WHEN LOWER(COALESCE(s->>'status', 'active')) IN ('cancelled', 'canceled') THEN 0
           ELSE GREATEST(0, ROUND(COALESCE((s->>'amount')::NUMERIC, 0))::BIGINT)
      END
    ), 0)::BIGINT
      INTO v_services
      FROM jsonb_array_elements(b->'services') AS s;
  END IF;

  IF b ? 'adjustments' AND jsonb_typeof(b->'adjustments') = 'array' THEN
    SELECT COALESCE(SUM(
      CASE WHEN LOWER(COALESCE(a->>'status', 'active')) IN ('cancelled', 'canceled') THEN 0
           ELSE ROUND(COALESCE((a->>'amount')::NUMERIC, 0))::BIGINT
      END
    ), 0)::BIGINT
      INTO v_adjustments
      FROM jsonb_array_elements(b->'adjustments') AS a;
  END IF;

  IF b ? 'roomAmount' AND NULLIF(BTRIM(COALESCE(b->>'roomAmount', '')), '') IS NOT NULL THEN
    v_room := GREATEST(0, ROUND((b->>'roomAmount')::NUMERIC)::BIGINT);
    RETURN GREATEST(0, v_room + v_services + v_adjustments);
  END IF;

  RETURN GREATEST(0, ROUND(COALESCE((b->>'totalAmount')::NUMERIC, 0))::BIGINT);
END;
$$;

-- ============================================================================
-- 2A. CASH SHIFT HANDOVER RPCs (Unified canonical + legacy alias fields)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.pms_finance_shift_open(
  p_payload JSONB,
  p_idempotency_key TEXT DEFAULT NULL,
  p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_session JSONB;
  v_role TEXT;
  v_actor TEXT;
  v_actor_user TEXT;
  v_idem TEXT := NULLIF(BTRIM(COALESCE(p_idempotency_key, p_payload->>'idempotencyKey', p_payload->>'openIdempotencyKey', '')), '');
  v_fund_id TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'fundId'), ''), 'cash_frontdesk');
  v_fin JSONB;
  v_dup JSONB := NULL;
  v_conflict JSONB := NULL;
  v_prev_shift JSONB := NULL;
  v_latest_ob JSONB := NULL;
  v_now_txt TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'openedAt'), ''), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  v_date_iso TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'shiftDate'), ''), to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD'));
  v_opening_cash BIGINT := 0;
  v_basis_type TEXT := 'unestablished';
  v_basis_ref TEXT := '';
  v_tx_window_start TEXT := v_now_txt;
  v_handed_over_by TEXT := '';
  v_prev_shift_id TEXT := '';
  v_prev_shift_code TEXT := '';
  v_seq INTEGER;
  v_code TEXT;
  v_shift JSONB;
  v_saved JSONB;
  v_filtered JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'finance:shift_write');
  v_role := v_session->>'role';
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  v_actor_user := COALESCE(v_session->>'username', '');
  IF v_role = 'reception' AND v_fund_id <> 'cash_frontdesk' THEN
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;
  PERFORM pg_advisory_xact_lock(72839104);

  v_fin := public._pms_read_finance_state();
  IF v_idem IS NOT NULL THEN
    SELECT s INTO v_dup
      FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s
     WHERE s->>'openIdempotencyKey' = v_idem
     LIMIT 1;
    IF v_dup IS NOT NULL THEN
      v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, v_actor_user, v_actor);
      RETURN jsonb_build_object('ok', true, 'idempotentHit', true, 'idempotentReplay', true, 'shift', v_dup, 'financeState', v_filtered);
    END IF;
  END IF;

  SELECT s INTO v_conflict
    FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s
   WHERE s->>'fundId' = v_fund_id
     AND s->>'status' IN ('open', 'pending_handover')
   LIMIT 1;
  IF v_conflict IS NOT NULL THEN
    v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, v_actor_user, v_actor);
    RETURN jsonb_build_object(
      'ok', false,
      'status', 409,
      'code', CASE WHEN v_conflict->>'status' = 'pending_handover' THEN 'SHIFT_PENDING_HANDOVER' ELSE 'SHIFT_ALREADY_OPEN' END,
      'error', CASE WHEN v_conflict->>'status' = 'pending_handover' THEN 'Đang có ca chờ xác nhận nhận bàn giao.' ELSE 'Đang có ca mở trên quỹ này.' END,
      'shift', v_conflict,
      'financeState', v_filtered
    );
  END IF;

  -- Resolve authoritative opening basis: previous confirmed shift -> opening balance -> explicit payload
  SELECT s INTO v_prev_shift
    FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s
   WHERE s->>'fundId' = v_fund_id AND s->>'status' = 'confirmed'
   ORDER BY COALESCE(s->>'confirmedAt', s->>'closedAt', s->>'openedAt', '') DESC
   LIMIT 1;

  IF v_prev_shift IS NOT NULL THEN
    v_opening_cash := ROUND(COALESCE(
      (v_prev_shift->>'receivedCash')::NUMERIC,
      (v_prev_shift->>'countedCash')::NUMERIC,
      (v_prev_shift->>'actualCountedAmount')::NUMERIC,
      0
    ))::BIGINT;
    v_basis_type := 'previous_shift';
    v_prev_shift_id := COALESCE(v_prev_shift->>'id', '');
    v_prev_shift_code := COALESCE(v_prev_shift->>'shiftCode', '');
    v_handed_over_by := COALESCE(v_prev_shift->>'outgoingStaffName', '');
    v_tx_window_start := COALESCE(NULLIF(v_prev_shift->>'closedAt', ''), v_now_txt);
    v_basis_ref := 'Từ ca trước ' || v_prev_shift_code;
  ELSE
    SELECT ob INTO v_latest_ob
      FROM jsonb_array_elements(COALESCE(v_fin->'openingBalances', '[]'::jsonb)) AS ob
     WHERE ob->>'fundId' = v_fund_id
     ORDER BY COALESCE(ob->>'asOfDate', ob->>'effectiveDate', '') DESC, COALESCE(ob->>'recordedAt', ob->>'updatedAt', '') DESC
     LIMIT 1;

    IF (p_payload ? 'openingCash' AND NULLIF(BTRIM(COALESCE(p_payload->>'openingCash', '')), '') IS NOT NULL)
       OR (p_payload ? 'openingAmount' AND NULLIF(BTRIM(COALESCE(p_payload->>'openingAmount', '')), '') IS NOT NULL) THEN
      v_opening_cash := ROUND(COALESCE(
        NULLIF(BTRIM(COALESCE(p_payload->>'openingCash', '')), '')::NUMERIC,
        NULLIF(BTRIM(COALESCE(p_payload->>'openingAmount', '')), '')::NUMERIC,
        0
      ))::BIGINT;
      v_basis_type := COALESCE(NULLIF(BTRIM(COALESCE(p_payload->>'openingBasisType', p_payload->>'openingBasis', '')), ''), CASE WHEN v_latest_ob IS NOT NULL THEN 'opening_balance' ELSE 'opening_count' END);
      v_basis_ref := COALESCE(NULLIF(BTRIM(COALESCE(p_payload->>'openingBasisRef', p_payload->>'openingBasisNote', '')), ''), 'Khai báo số đầu ca');
    ELSIF v_latest_ob IS NOT NULL THEN
      v_opening_cash := ROUND(COALESCE((v_latest_ob->>'amount')::NUMERIC, 0))::BIGINT;
      v_basis_type := 'opening_balance';
      v_basis_ref := 'Số dư đầu kỳ (' || COALESCE(v_latest_ob->>'asOfDate', v_latest_ob->>'effectiveDate', '') || ')';
    ELSE
      v_opening_cash := 0;
      v_basis_type := 'unestablished';
      v_basis_ref := 'Chưa xác lập số đầu ca';
    END IF;
  END IF;

  IF NULLIF(BTRIM(COALESCE(p_payload->>'txWindowStart', '')), '') IS NOT NULL THEN
    v_tx_window_start := BTRIM(p_payload->>'txWindowStart');
  END IF;

  SELECT COUNT(*) + 1 INTO v_seq
    FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s
   WHERE s->>'shiftDate' = v_date_iso;
  v_code := 'CA-' || REPLACE(v_date_iso, '-', '') || '-' || LPAD(v_seq::TEXT, 2, '0');

  v_shift := jsonb_build_object(
    'id', 'shf_' || replace(gen_random_uuid()::TEXT, '-', ''),
    'shiftCode', v_code,
    'fundId', v_fund_id,
    'shiftDate', v_date_iso,
    'shiftLabel', COALESCE(NULLIF(p_payload->>'shiftLabel', ''), 'Ca lễ tân'),
    'status', 'open',
    'openedAt', v_now_txt,
    'openedBy', v_actor,
    'txWindowStart', v_tx_window_start,
    'updatedAt', v_now_txt,
    'createdAt', v_now_txt,
    'shiftOwner', v_actor,
    'outgoingStaffName', v_actor,
    'outgoingUsername', v_actor_user,
    'handedOverBy', v_handed_over_by,
    'openingCash', v_opening_cash,
    'openingAmount', v_opening_cash,
    'expectedCash', v_opening_cash,
    'expectedCashAmount', v_opening_cash,
    'openingBasisType', v_basis_type,
    'openingBasis', v_basis_type,
    'openingBasisRef', v_basis_ref,
    'openingBasisNote', v_basis_ref,
    'openingBasisEstablished', (v_basis_type <> 'unestablished'),
    'previousShiftId', COALESCE(NULLIF(p_payload->>'previousShiftId', ''), v_prev_shift_id),
    'previousShiftCode', v_prev_shift_code,
    'openIdempotencyKey', COALESCE(v_idem, ''),
    'openNote', COALESCE(p_payload->>'openNote', p_payload->>'notes', ''),
    'notes', COALESCE(p_payload->>'openNote', p_payload->>'notes', ''),
    'revision', 1
  );

  v_saved := public._pms_write_finance_state(
    jsonb_set(v_fin, '{cashShifts}', jsonb_build_array(v_shift) || COALESCE(v_fin->'cashShifts', '[]'::jsonb), true),
    'CASH_SHIFT_OPEN',
    v_actor
  );
  v_filtered := public._pms_filter_finance_for_role(v_saved->'financeState', v_role, v_actor_user, v_actor);
  RETURN jsonb_build_object(
    'ok', true,
    'idempotentHit', false,
    'idempotentReplay', false,
    'shift', v_shift,
    'financeState', v_filtered,
    'storeVersion', (v_saved->>'storeVersion')::INTEGER
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_finance_shift_close(
  p_shift_id TEXT,
  p_payload JSONB,
  p_idempotency_key TEXT DEFAULT NULL,
  p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_session JSONB;
  v_role TEXT;
  v_actor TEXT;
  v_actor_user TEXT;
  v_idem TEXT := NULLIF(BTRIM(COALESCE(p_idempotency_key, p_payload->>'idempotencyKey', p_payload->>'closeIdempotencyKey', '')), '');
  v_fin JSONB;
  v_dup JSONB := NULL;
  v_shift JSONB := NULL;
  v_fund_id TEXT;
  v_window_start TEXT;
  v_now_txt TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'closedAt'), ''), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  v_opening_cash BIGINT := 0;
  v_tx_count INTEGER := 0;
  v_last_tx_id TEXT := '';
  v_last_tx_at TEXT := '';
  v_cash_in BIGINT := 0;
  v_cash_out BIGINT := 0;
  v_cash_delta BIGINT := 0;
  v_expected BIGINT := 0;
  v_counted_raw TEXT;
  v_counted BIGINT := 0;
  v_disc BIGINT := 0;
  v_explanation TEXT;
  v_evidence TEXT;
  v_included_ids JSONB := '[]'::jsonb;
  v_included_snap JSONB := '[]'::jsonb;
  v_bank_ids JSONB := '[]'::jsonb;
  v_bank_total BIGINT := 0;
  v_claimed_ids TEXT[] := ARRAY[]::TEXT[];
  v_updated JSONB;
  v_next_shifts JSONB;
  v_saved JSONB;
  v_filtered JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'finance:shift_write');
  v_role := v_session->>'role';
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  v_actor_user := COALESCE(v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  v_fin := public._pms_read_finance_state();
  IF v_idem IS NOT NULL THEN
    SELECT s INTO v_dup
      FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s
     WHERE s->>'closeIdempotencyKey' = v_idem
     LIMIT 1;
    IF v_dup IS NOT NULL THEN
      v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, v_actor_user, v_actor);
      RETURN jsonb_build_object('ok', true, 'idempotentHit', true, 'idempotentReplay', true, 'shift', v_dup, 'financeState', v_filtered);
    END IF;
  END IF;

  SELECT s INTO v_shift
    FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s
   WHERE s->>'id' = p_shift_id
   LIMIT 1;
  IF v_shift IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'SHIFT_NOT_FOUND', 'error', 'Không tìm thấy ca làm việc.');
  END IF;

  v_fund_id := COALESCE(v_shift->>'fundId', 'cash_frontdesk');
  IF v_role = 'reception' AND v_fund_id <> 'cash_frontdesk' THEN
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;
  IF v_shift->>'status' <> 'open' THEN
    v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, v_actor_user, v_actor);
    RETURN jsonb_build_object(
      'ok', false,
      'status', 409,
      'code', 'SHIFT_ALREADY_CLOSED',
      'error', 'Ca này đã kết thúc hoặc đang chờ xác nhận nhận bàn giao.',
      'shift', v_shift,
      'financeState', v_filtered
    );
  END IF;

  v_counted_raw := NULLIF(BTRIM(COALESCE(p_payload->>'countedCash', p_payload->>'actualCountedAmount', '')), '');
  IF v_counted_raw IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'COUNTED_CASH_REQUIRED', 'error', 'Vui lòng nhập số tiền mặt thực đếm tại két.');
  END IF;
  v_counted := ROUND(v_counted_raw::NUMERIC)::BIGINT;
  IF v_counted < 0 THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_COUNTED_CASH', 'error', 'Số tiền thực đếm tại két không được nhỏ hơn 0 đồng.');
  END IF;

  -- Claimed tx IDs already locked into earlier closed/confirmed shifts on the same fund
  SELECT COALESCE(ARRAY_AGG(DISTINCT tid), ARRAY[]::TEXT[])
    INTO v_claimed_ids
    FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s,
         LATERAL jsonb_array_elements_text(COALESCE(s->'includedTxIds', '[]'::jsonb)) AS tid
   WHERE s->>'id' <> p_shift_id
     AND s->>'fundId' = v_fund_id
     AND s->>'status' <> 'open';

  v_window_start := COALESCE(NULLIF(v_shift->>'txWindowStart', ''), NULLIF(v_shift->>'openedAt', ''), '');

  -- Compute exact cash impact + freeze ordered snapshot of vouchers belonging strictly to this shift
  WITH shift_txs AS (
    SELECT
      t,
      CASE
        WHEN t->>'txType' = 'customer_payment' AND t->>'fundId' = v_fund_id THEN ROUND(COALESCE((t->>'amount')::NUMERIC, 0))::BIGINT
        WHEN t->>'txType' = 'legacy_payment' AND t->>'fundId' = v_fund_id AND COALESCE(t->>'legacyStatus', '') = 'reconciled' THEN ROUND(COALESCE((t->>'amount')::NUMERIC, 0))::BIGINT
        WHEN t->>'txType' IN ('customer_refund', 'supplier_payment') AND t->>'fundId' = v_fund_id THEN -ROUND(COALESCE((t->>'amount')::NUMERIC, 0))::BIGINT
        WHEN t->>'txType' = 'balance_adjustment' AND t->>'fundId' = v_fund_id THEN ROUND(COALESCE((t->>'amount')::NUMERIC, 0))::BIGINT
        WHEN t->>'txType' = 'fund_transfer' AND t->>'toFundId' = v_fund_id THEN ROUND(COALESCE((t->>'amount')::NUMERIC, 0))::BIGINT
        WHEN t->>'txType' = 'fund_transfer' AND t->>'fromFundId' = v_fund_id THEN -ROUND(COALESCE((t->>'amount')::NUMERIC, 0))::BIGINT
        ELSE NULL
      END AS impact
      FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
     WHERE COALESCE(t->>'status', 'posted') <> 'voided'
       AND NOT ((t->>'id') = ANY(v_claimed_ids))
       AND NOT (t->>'txType' = 'balance_adjustment' AND COALESCE(t->>'shiftId', '') <> '' AND t->>'shiftId' <> p_shift_id)
       AND (
         t->>'shiftId' = p_shift_id
         OR (
           COALESCE(t->>'shiftId', '') = ''
           AND COALESCE(t->>'recordedAt', '') >= v_window_start
           AND COALESCE(t->>'recordedAt', '') <= v_now_txt
         )
       )
  ),
  valid_cash AS (
    SELECT t, impact
      FROM shift_txs
     WHERE impact IS NOT NULL
     ORDER BY COALESCE(t->>'recordedAt', '') ASC, COALESCE(t->>'id', '') ASC
  )
  SELECT
    COUNT(*)::INTEGER,
    COALESCE((ARRAY_AGG(t->>'id' ORDER BY COALESCE(t->>'recordedAt', '') DESC, COALESCE(t->>'id', '') DESC))[1], ''),
    COALESCE((ARRAY_AGG(COALESCE(t->>'recordedAt', '') ORDER BY COALESCE(t->>'recordedAt', '') DESC, COALESCE(t->>'id', '') DESC))[1], ''),
    COALESCE(SUM(CASE WHEN impact > 0 THEN impact ELSE 0 END), 0)::BIGINT,
    COALESCE(SUM(CASE WHEN impact < 0 THEN ABS(impact) ELSE 0 END), 0)::BIGINT,
    COALESCE(SUM(impact), 0)::BIGINT,
    COALESCE(jsonb_agg(to_jsonb(t->>'id') ORDER BY COALESCE(t->>'recordedAt', '') ASC, COALESCE(t->>'id', '') ASC), '[]'::jsonb),
    COALESCE(jsonb_agg(jsonb_build_object(
      'id', COALESCE(t->>'id', ''),
      'voucherCode', COALESCE(t->>'voucherCode', t->>'voucherNo', ''),
      'txType', COALESCE(t->>'txType', ''),
      'fundId', COALESCE(t->>'fundId', ''),
      'receivedDate', COALESCE(t->>'receivedDate', ''),
      'recordedAt', COALESCE(t->>'recordedAt', ''),
      'signedCashImpact', impact,
      'amount', ROUND(COALESCE((t->>'amount')::NUMERIC, 0))::BIGINT,
      'bookingId', COALESCE(t->>'bookingId', ''),
      'groupCodeDisplay', COALESCE(t->>'groupCodeDisplay', t->>'groupCode', ''),
      'invoiceId', COALESCE(t->>'invoiceId', t->>'supplierInvoiceId', ''),
      'invoiceVoucherNo', COALESCE(t->>'invoiceVoucherNo', ''),
      'supplierName', COALESCE(t->>'supplierName', ''),
      'guestName', COALESCE(t->>'guestName', ''),
      'operator', COALESCE(t->>'operator', t->>'recordedBy', ''),
      'note', COALESCE(t->>'note', '')
    ) ORDER BY COALESCE(t->>'recordedAt', '') ASC, COALESCE(t->>'id', '') ASC), '[]'::jsonb)
    INTO v_tx_count, v_last_tx_id, v_last_tx_at, v_cash_in, v_cash_out, v_cash_delta, v_included_ids, v_included_snap
    FROM valid_cash;

  -- Separate read-only bank reference list during shift window (NEVER included in expected cash!)
  SELECT
    COALESCE(jsonb_agg(to_jsonb(t->>'id') ORDER BY COALESCE(t->>'recordedAt', '') ASC), '[]'::jsonb),
    COALESCE(SUM(CASE WHEN t->>'txType' = 'customer_refund' THEN -ROUND(COALESCE((t->>'amount')::NUMERIC, 0))::BIGINT ELSE ROUND(COALESCE((t->>'amount')::NUMERIC, 0))::BIGINT END), 0)::BIGINT
    INTO v_bank_ids, v_bank_total
    FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
   WHERE COALESCE(t->>'status', 'posted') <> 'voided'
     AND t->>'fundId' = 'bank_main'
     AND t->>'txType' IN ('customer_payment', 'customer_refund')
     AND COALESCE(t->>'recordedAt', '') >= v_window_start
     AND COALESCE(t->>'recordedAt', '') <= v_now_txt;

  v_opening_cash := ROUND(COALESCE((v_shift->>'openingCash')::NUMERIC, (v_shift->>'openingAmount')::NUMERIC, 0))::BIGINT;
  v_expected := v_opening_cash + v_cash_delta;

  -- Watermark guard against mid-count transactions
  IF (p_payload ? 'expectedTxCount' AND NULLIF(BTRIM(COALESCE(p_payload->>'expectedTxCount', '')), '') IS NOT NULL AND (p_payload->>'expectedTxCount')::INTEGER <> v_tx_count)
     OR (p_payload ? 'expectedLastTxId' AND COALESCE(p_payload->>'expectedLastTxId', '') <> '' AND COALESCE(p_payload->>'expectedLastTxId', '') <> v_last_tx_id)
     OR (p_payload ? 'expectedCash' AND NULLIF(BTRIM(COALESCE(p_payload->>'expectedCash', '')), '') IS NOT NULL AND ROUND((p_payload->>'expectedCash')::NUMERIC)::BIGINT <> v_expected) THEN
    v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, v_actor_user, v_actor);
    RETURN jsonb_build_object(
      'ok', false,
      'status', 409,
      'code', 'STALE_SHIFT_TRANSACTIONS',
      'error', 'Vừa có chứng từ tiền mặt mới phát sinh trong ca. Vui lòng kiểm tra lại số dự kiến trước khi chốt giao ca.',
      'currentTxCount', v_tx_count,
      'currentLastTxId', v_last_tx_id,
      'liveExpectedCash', v_expected,
      'financeState', v_filtered
    );
  END IF;

  v_disc := v_counted - v_expected;
  v_explanation := BTRIM(COALESCE(p_payload->>'discrepancyExplanation', p_payload->>'discrepancyReason', p_payload->>'explanation', ''));
  v_evidence := BTRIM(COALESCE(p_payload->>'discrepancyEvidence', p_payload->>'evidence', ''));

  IF v_disc <> 0 AND v_explanation = '' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'status', 400,
      'code', 'EXPLANATION_REQUIRED',
      'discrepancy', v_disc,
      'liveExpectedCash', v_expected,
      'error', 'Phát hiện chênh lệch tiền mặt — vui lòng nhập giải trình trước khi kết ca.'
    );
  END IF;

  v_updated := v_shift || jsonb_build_object(
    'status', 'pending_handover',
    'closedAt', v_now_txt,
    'closedBy', v_actor,
    'updatedAt', v_now_txt,
    'openingCash', v_opening_cash,
    'openingAmount', v_opening_cash,
    'cashInTotal', v_cash_in,
    'cashOutTotal', v_cash_out,
    'bankRefTotal', v_bank_total,
    'expectedCash', v_expected,
    'expectedCashAmount', v_expected,
    'countedCash', v_counted,
    'actualCountedAmount', v_counted,
    'discrepancy', v_disc,
    'discrepancyAmount', v_disc,
    'discrepancyExplanation', v_explanation,
    'discrepancyReason', v_explanation,
    'discrepancyEvidence', v_evidence,
    'discrepancyStatus', CASE WHEN v_disc <> 0 THEN 'pending_review' ELSE 'none' END,
    'targetIncomingStaffName', COALESCE(p_payload->>'targetIncomingStaffName', ''),
    'denominations', COALESCE(p_payload->'denominations', '[]'::jsonb),
    'closeNote', COALESCE(p_payload->>'closeNote', p_payload->>'handoverNote', p_payload->>'note', ''),
    'handoverNote', COALESCE(p_payload->>'closeNote', p_payload->>'handoverNote', p_payload->>'note', ''),
    'lastTxId', v_last_tx_id,
    'lastTxRecordedAt', v_last_tx_at,
    'includedTxIds', v_included_ids,
    'includedTxSnapshot', v_included_snap,
    'bankRefTxIds', v_bank_ids,
    'closeIdempotencyKey', COALESCE(v_idem, ''),
    'revision', COALESCE((v_shift->>'revision')::INTEGER, 1) + 1
  );

  SELECT COALESCE(jsonb_agg(CASE WHEN s->>'id' = p_shift_id THEN v_updated ELSE s END), '[]'::jsonb)
    INTO v_next_shifts
    FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s;

  v_saved := public._pms_write_finance_state(jsonb_set(v_fin, '{cashShifts}', v_next_shifts, true), 'CASH_SHIFT_CLOSE', v_actor);
  v_filtered := public._pms_filter_finance_for_role(v_saved->'financeState', v_role, v_actor_user, v_actor);
  RETURN jsonb_build_object(
    'ok', true,
    'idempotentHit', false,
    'idempotentReplay', false,
    'shift', v_updated,
    'financeState', v_filtered,
    'storeVersion', (v_saved->>'storeVersion')::INTEGER
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_finance_shift_confirm(
  p_shift_id TEXT,
  p_payload JSONB,
  p_idempotency_key TEXT DEFAULT NULL,
  p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_session JSONB;
  v_role TEXT;
  v_actor TEXT;
  v_actor_user TEXT;
  v_idem TEXT := NULLIF(BTRIM(COALESCE(p_idempotency_key, p_payload->>'idempotencyKey', p_payload->>'confirmIdempotencyKey', '')), '');
  v_fin JSONB;
  v_dup JSONB := NULL;
  v_shift JSONB := NULL;
  v_now_txt TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'confirmedAt'), ''), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  v_today TEXT := to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD');
  v_is_self BOOLEAN := FALSE;
  v_counted BIGINT := 0;
  v_received_raw TEXT;
  v_received BIGINT := 0;
  v_handover_diff BIGINT := 0;
  v_confirm_note TEXT;
  v_shift_disc BIGINT := 0;
  v_disc_status TEXT;
  v_open_next BOOLEAN;
  v_has_open_other BOOLEAN := FALSE;
  v_updated JSONB;
  v_next_shift JSONB := NULL;
  v_next_shifts JSONB;
  v_seq INTEGER;
  v_saved JSONB;
  v_filtered JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'finance:shift_write');
  v_role := v_session->>'role';
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  v_actor_user := COALESCE(v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  v_fin := public._pms_read_finance_state();
  IF v_idem IS NOT NULL THEN
    SELECT s INTO v_dup
      FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s
     WHERE s->>'confirmIdempotencyKey' = v_idem
     LIMIT 1;
    IF v_dup IS NOT NULL THEN
      SELECT s INTO v_next_shift
        FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s
       WHERE s->>'id' = COALESCE(v_dup->>'nextShiftId', '')
       LIMIT 1;
      v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, v_actor_user, v_actor);
      RETURN jsonb_build_object('ok', true, 'idempotentHit', true, 'idempotentReplay', true, 'shift', v_dup, 'nextShift', v_next_shift, 'financeState', v_filtered);
    END IF;
  END IF;

  SELECT s INTO v_shift
    FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s
   WHERE s->>'id' = p_shift_id
   LIMIT 1;
  IF v_shift IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'SHIFT_NOT_FOUND', 'error', 'Không tìm thấy ca cần xác nhận.');
  END IF;
  IF v_role = 'reception' AND COALESCE(v_shift->>'fundId', 'cash_frontdesk') <> 'cash_frontdesk' THEN
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;
  IF v_shift->>'status' = 'confirmed' THEN
    v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, v_actor_user, v_actor);
    RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'SHIFT_ALREADY_CONFIRMED', 'error', 'Ca này đã được xác nhận nhận bàn giao trước đó.', 'shift', v_shift, 'financeState', v_filtered);
  END IF;
  IF v_shift->>'status' <> 'pending_handover' THEN
    v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, v_actor_user, v_actor);
    RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'SHIFT_NOT_PENDING_HANDOVER', 'error', 'Ca này không ở trạng thái chờ nhận bàn giao.', 'shift', v_shift, 'financeState', v_filtered);
  END IF;

  v_is_self := (
    (v_actor_user <> '' AND LOWER(COALESCE(v_shift->>'outgoingUsername', '')) = LOWER(v_actor_user))
    OR (v_actor <> '' AND LOWER(COALESCE(v_shift->>'outgoingStaffName', '')) = LOWER(v_actor))
  );
  IF v_is_self AND (v_role = 'reception' OR NOT COALESCE((p_payload->>'managerOverride')::BOOLEAN, FALSE)) THEN
    RETURN jsonb_build_object('ok', false, 'status', 403, 'code', 'SELF_CONFIRM_FORBIDDEN', 'error', 'Người giao ca không được tự xác nhận nhận bàn giao của chính mình. Cần nhân viên ca sau xác nhận (hoặc Quản lý phê duyệt ngoại lệ).');
  END IF;

  v_counted := ROUND(COALESCE((v_shift->>'countedCash')::NUMERIC, (v_shift->>'actualCountedAmount')::NUMERIC, 0))::BIGINT;
  v_received_raw := NULLIF(BTRIM(COALESCE(p_payload->>'receivedCash', p_payload->>'confirmedReceivedCash', '')), '');
  IF v_received_raw IS NULL THEN
    v_received := v_counted;
  ELSE
    v_received := ROUND(v_received_raw::NUMERIC)::BIGINT;
  END IF;
  IF v_received < 0 THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_RECEIVED_CASH', 'error', 'Số tiền thực nhận không được nhỏ hơn 0 đồng.');
  END IF;

  v_handover_diff := v_received - v_counted;
  v_confirm_note := BTRIM(COALESCE(p_payload->>'confirmNote', p_payload->>'note', ''));
  IF v_handover_diff <> 0 AND v_confirm_note = '' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'CONFIRM_NOTE_REQUIRED', 'handoverCountDiff', v_handover_diff, 'error', 'Số tiền thực nhận khác số người giao đếm — vui lòng ghi chú giải thích.');
  END IF;

  v_shift_disc := ROUND(COALESCE((v_shift->>'discrepancy')::NUMERIC, (v_shift->>'discrepancyAmount')::NUMERIC, 0))::BIGINT;
  v_disc_status := CASE WHEN (v_shift_disc <> 0 OR v_handover_diff <> 0) THEN 'pending_review' ELSE COALESCE(NULLIF(v_shift->>'discrepancyStatus', ''), 'none') END;

  v_open_next := COALESCE((p_payload->>'openNextShift')::BOOLEAN, COALESCE((p_payload->>'autoOpenNextShift')::BOOLEAN, TRUE));
  SELECT EXISTS(
    SELECT 1 FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s
     WHERE s->>'fundId' = COALESCE(v_shift->>'fundId', 'cash_frontdesk')
       AND s->>'status' = 'open'
  ) INTO v_has_open_other;

  IF v_open_next AND NOT v_has_open_other THEN
    SELECT COUNT(*) + 1 INTO v_seq
      FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s
     WHERE s->>'shiftDate' = v_today;
    v_next_shift := jsonb_build_object(
      'id', 'shf_' || replace(gen_random_uuid()::TEXT, '-', ''),
      'shiftCode', 'CA-' || REPLACE(v_today, '-', '') || '-' || LPAD(v_seq::TEXT, 2, '0'),
      'fundId', COALESCE(v_shift->>'fundId', 'cash_frontdesk'),
      'shiftDate', v_today,
      'shiftLabel', COALESCE(NULLIF(p_payload->>'nextShiftLabel', ''), 'Ca kế tiếp'),
      'status', 'open',
      'openedAt', v_now_txt,
      'openedBy', v_actor,
      'txWindowStart', COALESCE(NULLIF(v_shift->>'closedAt', ''), v_now_txt),
      'createdAt', v_now_txt,
      'updatedAt', v_now_txt,
      'shiftOwner', v_actor,
      'outgoingStaffName', v_actor,
      'outgoingUsername', v_actor_user,
      'handedOverBy', COALESCE(v_shift->>'outgoingStaffName', ''),
      'openingCash', v_received,
      'openingAmount', v_received,
      'expectedCash', v_received,
      'expectedCashAmount', v_received,
      'openingBasisType', 'previous_shift',
      'openingBasis', 'previous_shift',
      'openingBasisRef', 'Từ ca trước ' || COALESCE(v_shift->>'shiftCode', ''),
      'openingBasisNote', 'Nhận bàn giao từ ca ' || COALESCE(v_shift->>'shiftCode', ''),
      'openingBasisEstablished', TRUE,
      'previousShiftId', p_shift_id,
      'previousShiftCode', COALESCE(v_shift->>'shiftCode', ''),
      'openIdempotencyKey', COALESCE(v_idem, p_shift_id) || '_next',
      'openNote', v_confirm_note,
      'revision', 1
    );
  END IF;

  v_updated := v_shift || jsonb_build_object(
    'status', 'confirmed',
    'confirmedAt', v_now_txt,
    'updatedAt', v_now_txt,
    'incomingStaffName', v_actor,
    'incomingUsername', v_actor_user,
    'receivedCash', v_received,
    'confirmedReceivedCash', v_received,
    'handoverCountDiff', v_handover_diff,
    'confirmNote', v_confirm_note,
    'confirmIdempotencyKey', COALESCE(v_idem, ''),
    'nextShiftId', COALESCE(v_next_shift->>'id', COALESCE(v_shift->>'nextShiftId', '')),
    'discrepancyStatus', v_disc_status,
    'revision', COALESCE((v_shift->>'revision')::INTEGER, 1) + 1
  );

  SELECT COALESCE(jsonb_agg(CASE WHEN s->>'id' = p_shift_id THEN v_updated ELSE s END), '[]'::jsonb)
    INTO v_next_shifts
    FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s;
  IF v_next_shift IS NOT NULL THEN
    v_next_shifts := jsonb_build_array(v_next_shift) || v_next_shifts;
  END IF;

  v_saved := public._pms_write_finance_state(jsonb_set(v_fin, '{cashShifts}', v_next_shifts, true), 'CASH_SHIFT_CONFIRM', v_actor);
  v_filtered := public._pms_filter_finance_for_role(v_saved->'financeState', v_role, v_actor_user, v_actor);
  RETURN jsonb_build_object(
    'ok', true,
    'idempotentHit', false,
    'idempotentReplay', false,
    'shift', v_updated,
    'nextShift', v_next_shift,
    'financeState', v_filtered,
    'storeVersion', (v_saved->>'storeVersion')::INTEGER
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_finance_shift_resolve(
  p_shift_id TEXT,
  p_payload JSONB,
  p_idempotency_key TEXT DEFAULT NULL,
  p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_session JSONB;
  v_role TEXT;
  v_actor TEXT;
  v_fin JSONB;
  v_shift JSONB := NULL;
  v_idem TEXT := NULLIF(BTRIM(COALESCE(p_idempotency_key, p_payload->>'idempotencyKey', '')), '');
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_today TEXT := to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD');
  v_note TEXT;
  v_evidence TEXT;
  v_create_adj BOOLEAN;
  v_default_adj BIGINT := 0;
  v_adj_amount BIGINT := 0;
  v_existing_tx JSONB := NULL;
  v_voucher JSONB;
  v_adj_tx JSONB := NULL;
  v_hist_entry JSONB;
  v_updated JSONB;
  v_next_shifts JSONB;
  v_saved JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'finance:shift_manage');
  v_role := v_session->>'role';
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  v_fin := public._pms_read_finance_state();
  SELECT s INTO v_shift
    FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s
   WHERE s->>'id' = p_shift_id
   LIMIT 1;
  IF v_shift IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'SHIFT_NOT_FOUND', 'error', 'Không tìm thấy ca cần xử lý chênh lệch.');
  END IF;
  IF v_shift->>'status' = 'open' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'SHIFT_STILL_OPEN', 'error', 'Ca này vẫn đang mở — chưa thể xử lý chênh lệch sau kết ca.');
  END IF;

  IF v_idem IS NOT NULL AND v_shift->>'resolveIdempotencyKey' = v_idem THEN
    SELECT t INTO v_existing_tx
      FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
     WHERE t->>'idempotencyKey' = v_idem
     LIMIT 1;
    RETURN jsonb_build_object('ok', true, 'idempotentHit', true, 'idempotentReplay', true, 'shift', v_shift, 'adjustmentTx', v_existing_tx, 'adjustmentTransaction', v_existing_tx, 'financeState', v_fin);
  END IF;

  v_note := BTRIM(COALESCE(p_payload->>'resolutionNote', p_payload->>'reason', p_payload->>'note', ''));
  IF v_note = '' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'REASON_REQUIRED', 'error', 'Vui lòng nhập kết luận / lý do xử lý chênh lệch.');
  END IF;
  v_evidence := BTRIM(COALESCE(p_payload->>'resolutionEvidence', p_payload->>'evidence', ''));

  v_create_adj := COALESCE((p_payload->>'createAdjustment')::BOOLEAN, FALSE)
    OR COALESCE((p_payload->>'createAdjustmentVoucher')::BOOLEAN, FALSE)
    OR LOWER(COALESCE(p_payload->>'resolutionAction', '')) = 'create_adjustment';

  IF v_create_adj THEN
    IF NOT public._pms_role_has_permission(v_role, 'finance:approve_adjustment') THEN
      RAISE EXCEPTION 'FORBIDDEN';
    END IF;
    IF v_shift ? 'receivedCash' AND NULLIF(BTRIM(COALESCE(v_shift->>'receivedCash', '')), '') IS NOT NULL THEN
      v_default_adj := ROUND((v_shift->>'receivedCash')::NUMERIC)::BIGINT - ROUND(COALESCE((v_shift->>'expectedCash')::NUMERIC, (v_shift->>'expectedCashAmount')::NUMERIC, 0))::BIGINT;
    ELSE
      v_default_adj := ROUND(COALESCE((v_shift->>'discrepancy')::NUMERIC, (v_shift->>'discrepancyAmount')::NUMERIC, 0))::BIGINT;
    END IF;
    v_adj_amount := CASE
      WHEN p_payload ? 'adjustmentAmount' AND NULLIF(BTRIM(COALESCE(p_payload->>'adjustmentAmount', '')), '') IS NOT NULL
        THEN ROUND((p_payload->>'adjustmentAmount')::NUMERIC)::BIGINT
      ELSE v_default_adj
    END;
    IF v_adj_amount = 0 THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_AMOUNT', 'error', 'Số tiền điều chỉnh phải khác 0 đồng.');
    END IF;

    IF v_idem IS NOT NULL THEN
      SELECT t INTO v_existing_tx
        FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
       WHERE t->>'idempotencyKey' = v_idem
       LIMIT 1;
    END IF;

    IF v_existing_tx IS NOT NULL THEN
      v_adj_tx := v_existing_tx;
    ELSE
      v_voucher := public._pms_next_voucher_code(v_fin, 'balance_adjustment', COALESCE(NULLIF(BTRIM(p_payload->>'receivedDate'), ''), v_today));
      v_adj_tx := jsonb_build_object(
        'id', 'ftx_' || replace(gen_random_uuid()::TEXT, '-', ''),
        'voucherNo', v_voucher->>'voucherCode',
        'voucherCode', v_voucher->>'voucherCode',
        'txType', 'balance_adjustment',
        'entityType', 'fund',
        'amount', v_adj_amount,
        'fundId', COALESCE(v_shift->>'fundId', 'cash_frontdesk'),
        'paymentMethod', 'cash',
        'receivedDate', COALESCE(NULLIF(BTRIM(p_payload->>'receivedDate'), ''), v_today),
        'recordedAt', v_now_txt,
        'operator', v_actor,
        'recordedBy', v_actor,
        'approvedBy', v_actor,
        'shiftId', p_shift_id,
        'reason', 'Xử lý chênh lệch ca ' || COALESCE(v_shift->>'shiftCode', '') || ': ' || v_note,
        'note', 'Liên kết biên bản ' || COALESCE(v_shift->>'shiftCode', '') || CASE WHEN v_evidence <> '' THEN ' • Bằng chứng: ' || v_evidence ELSE '' END,
        'idempotencyKey', COALESCE(v_idem, ''),
        'status', 'posted',
        'reconciled', true
      );
      v_fin := jsonb_set(
        jsonb_set(v_fin, '{transactions}', COALESCE(v_fin->'transactions', '[]'::jsonb) || jsonb_build_array(v_adj_tx), true),
        '{voucherSeq}', to_jsonb((v_voucher->>'voucherSeq')::INTEGER), true
      );
    END IF;
  END IF;

  v_hist_entry := jsonb_build_object(
    'id', 'sadj_' || replace(gen_random_uuid()::TEXT, '-', ''),
    'ts', v_now_txt,
    'operator', v_actor,
    'approvedBy', v_actor,
    'action', CASE WHEN v_create_adj THEN 'adjustment_voucher' ELSE 'resolve_without_voucher' END,
    'adjustmentAmount', COALESCE((v_adj_tx->>'amount')::BIGINT, 0),
    'voucherId', COALESCE(v_adj_tx->>'id', ''),
    'voucherCode', COALESCE(v_adj_tx->>'voucherCode', ''),
    'reason', v_note,
    'evidence', v_evidence,
    'note', COALESCE(p_payload->>'note', '')
  );

  v_updated := v_shift || jsonb_build_object(
    'discrepancyStatus', 'resolved',
    'discrepancyResolved', true,
    'resolvedAt', v_now_txt,
    'resolvedBy', v_actor,
    'resolutionAction', CASE WHEN v_create_adj THEN 'create_adjustment' ELSE COALESCE(NULLIF(p_payload->>'resolutionAction', ''), 'noted') END,
    'resolutionNote', v_note,
    'resolutionEvidence', v_evidence,
    'resolveIdempotencyKey', COALESCE(v_idem, ''),
    'adjustmentTxId', COALESCE(v_adj_tx->>'id', COALESCE(v_shift->>'adjustmentTxId', '')),
    'adjustmentVoucherNo', COALESCE(v_adj_tx->>'voucherCode', COALESCE(v_shift->>'adjustmentVoucherNo', '')),
    'adjustmentHistory', COALESCE(v_shift->'adjustmentHistory', '[]'::jsonb) || jsonb_build_array(v_hist_entry),
    'updatedAt', v_now_txt,
    'revision', COALESCE((v_shift->>'revision')::INTEGER, 1) + 1
  );

  SELECT COALESCE(jsonb_agg(CASE WHEN s->>'id' = p_shift_id THEN v_updated ELSE s END), '[]'::jsonb)
    INTO v_next_shifts
    FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s;

  v_saved := public._pms_write_finance_state(jsonb_set(v_fin, '{cashShifts}', v_next_shifts, true), 'CASH_SHIFT_RESOLVE', v_actor);
  RETURN jsonb_build_object(
    'ok', true,
    'idempotentHit', false,
    'idempotentReplay', false,
    'shift', v_updated,
    'adjustmentTx', v_adj_tx,
    'adjustmentTransaction', v_adj_tx,
    'financeState', v_saved->'financeState',
    'storeVersion', (v_saved->>'storeVersion')::INTEGER
  );
END;
$$;

-- ============================================================================
-- 2B. BOOKING CANCELLATION & DEPOSIT DISPOSITION RPC
-- ============================================================================

CREATE OR REPLACE FUNCTION public.pms_finance_cancel_booking_deposit(
  p_booking_id TEXT,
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
  v_role TEXT;
  v_actor TEXT;
  v_booking JSONB;
  v_fin JSONB;
  v_idem TEXT := NULLIF(BTRIM(COALESCE(p_payload->>'idempotencyKey', p_payload->>'cancelIdempotencyKey', '')), '');
  v_norm_group TEXT;
  v_group_count INTEGER := 1;
  v_other_active_siblings INTEGER := 0;
  v_gross_paid BIGINT := 0;
  v_refunded_before BIGINT := 0;
  v_held_paid BIGINT := 0;
  v_linked_ids JSONB := '[]'::jsonb;
  v_first_dep_id TEXT := '';
  v_first_dep_code TEXT := '';
  v_raw_disp TEXT;
  v_disp TEXT := 'none';
  v_refund_amt BIGINT := 0;
  v_retained_amt BIGINT := 0;
  v_pending_amt BIGINT := 0;
  v_fund_id TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'fundId'), ''), 'cash_frontdesk');
  v_eff_date TEXT := COALESCE(NULLIF(BTRIM(COALESCE(p_payload->>'effectiveDate', p_payload->>'receivedDate', '')), ''), to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD'));
  v_rec_date TEXT;
  v_rev_recognized BOOLEAN := FALSE;
  v_reason TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'reason'), ''), 'Khách hủy đặt phòng');
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_ref_idem TEXT;
  v_existing_ref JSONB := NULL;
  v_voucher JSONB;
  v_refund_tx JSONB := NULL;
  v_prev_ref_ids JSONB := '[]'::jsonb;
  v_refund_ids JSONB := '[]'::jsonb;
  v_policy JSONB;
  v_hist JSONB;
  v_updated_booking JSONB;
  v_saved JSONB;
  v_filtered JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'bookings:write');
  v_role := v_session->>'role';
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  SELECT payload INTO v_booking FROM public.pms_bookings WHERE id = p_booking_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'BOOKING_NOT_FOUND', 'error', 'Không tìm thấy đơn đặt phòng.');
  END IF;

  v_fin := public._pms_read_finance_state();

  -- Strict idempotency replay check BEFORE mutating anything
  IF v_idem IS NOT NULL AND COALESCE(v_booking->'cancelDepositPolicy'->>'cancelIdempotencyKey', '') = v_idem THEN
    SELECT t INTO v_existing_ref
      FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
     WHERE t->>'idempotencyKey' = v_idem || '_refund'
     LIMIT 1;
    v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, COALESCE(v_session->>'username', ''), v_actor);
    RETURN jsonb_build_object(
      'ok', true,
      'idempotentHit', true,
      'idempotentReplay', true,
      'booking', v_booking,
      'transaction', v_existing_ref,
      'bookings', public._pms_current_bookings_json(),
      'financeState', v_filtered,
      'heldDeposit', COALESCE((v_booking->'cancelDepositPolicy'->>'pendingAmount')::BIGINT, 0),
      'cancelDepositPolicy', v_booking->'cancelDepositPolicy'
    );
  END IF;

  v_norm_group := UPPER(BTRIM(COALESCE(v_booking->>'bookingCode', v_booking->>'groupCode', '')));
  IF v_norm_group <> '' THEN
    SELECT
      COUNT(*)::INTEGER,
      COUNT(*) FILTER (WHERE id <> p_booking_id AND LOWER(COALESCE(payload->>'status', 'active')) NOT IN ('cancelled', 'canceled'))::INTEGER
      INTO v_group_count, v_other_active_siblings
      FROM public.pms_bookings
     WHERE UPPER(BTRIM(COALESCE(payload->>'bookingCode', ''))) = v_norm_group;
  END IF;

  -- Authoritative deposit & refund history for this booking/group entity
  WITH entity_ids AS (
    SELECT id FROM public.pms_bookings
     WHERE id = p_booking_id
        OR (v_group_count >= 2 AND v_norm_group <> '' AND UPPER(BTRIM(COALESCE(payload->>'bookingCode', ''))) = v_norm_group)
  ),
  matched_tx AS (
    SELECT t
      FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
     WHERE COALESCE(t->>'status', 'posted') <> 'voided'
       AND t->>'txType' IN ('customer_payment', 'legacy_payment', 'customer_refund')
       AND (
         (t->>'bookingId') IN (SELECT id FROM entity_ids)
         OR (v_group_count >= 2 AND v_norm_group <> '' AND UPPER(BTRIM(COALESCE(t->>'groupCode', ''))) = v_norm_group)
       )
  )
  SELECT
    COALESCE(SUM(CASE WHEN t->>'txType' IN ('customer_payment', 'legacy_payment') THEN ROUND(COALESCE((t->>'amount')::NUMERIC, 0))::BIGINT ELSE 0 END), 0)::BIGINT,
    COALESCE(SUM(CASE WHEN t->>'txType' = 'customer_refund' THEN ROUND(COALESCE((t->>'amount')::NUMERIC, 0))::BIGINT ELSE 0 END), 0)::BIGINT,
    COALESCE(jsonb_agg(to_jsonb(t->>'id') ORDER BY COALESCE(t->>'recordedAt', '') ASC) FILTER (WHERE t->>'txType' IN ('customer_payment', 'legacy_payment')), '[]'::jsonb),
    COALESCE((ARRAY_AGG(t->>'id' ORDER BY COALESCE(t->>'recordedAt', '') ASC) FILTER (WHERE t->>'txType' IN ('customer_payment', 'legacy_payment')))[1], ''),
    COALESCE((ARRAY_AGG(COALESCE(t->>'voucherCode', t->>'voucherNo', '') ORDER BY COALESCE(t->>'recordedAt', '') ASC) FILTER (WHERE t->>'txType' IN ('customer_payment', 'legacy_payment')))[1], '')
    INTO v_gross_paid, v_refunded_before, v_linked_ids, v_first_dep_id, v_first_dep_code
    FROM matched_tx;

  IF v_gross_paid = 0 AND v_refunded_before = 0 THEN
    v_gross_paid := GREATEST(0, ROUND(COALESCE((v_booking->>'paidAmount')::NUMERIC, 0))::BIGINT);
  END IF;
  v_held_paid := GREATEST(0, v_gross_paid - v_refunded_before);

  v_raw_disp := LOWER(BTRIM(COALESCE(p_payload->>'depositDisposition', p_payload->>'disposition', '')));
  IF p_payload ? 'refundAmount' AND NULLIF(BTRIM(COALESCE(p_payload->>'refundAmount', '')), '') IS NOT NULL THEN
    v_refund_amt := GREATEST(0, ROUND((p_payload->>'refundAmount')::NUMERIC)::BIGINT);
  END IF;
  IF p_payload ? 'retainedDepositAmount' AND NULLIF(BTRIM(COALESCE(p_payload->>'retainedDepositAmount', '')), '') IS NOT NULL THEN
    v_retained_amt := GREATEST(0, ROUND((p_payload->>'retainedDepositAmount')::NUMERIC)::BIGINT);
  ELSIF p_payload ? 'retainedAmount' AND NULLIF(BTRIM(COALESCE(p_payload->>'retainedAmount', '')), '') IS NOT NULL THEN
    v_retained_amt := GREATEST(0, ROUND((p_payload->>'retainedAmount')::NUMERIC)::BIGINT);
  END IF;

  IF v_other_active_siblings > 0 AND v_raw_disp NOT IN ('retained', 'forfeit', 'retain', 'split', 'partial_refund') AND v_refund_amt = 0 THEN
    v_disp := 'transfer_to_group';
    v_retained_amt := 0;
  ELSIF v_raw_disp IN ('split', 'partial_refund') OR (v_refund_amt > 0 AND v_retained_amt > 0) THEN
    v_disp := 'split';
  ELSIF v_raw_disp IN ('retained', 'forfeit', 'retain') THEN
    v_disp := 'retained';
    IF NOT (p_payload ? 'retainedDepositAmount') AND NOT (p_payload ? 'retainedAmount') THEN
      v_retained_amt := v_held_paid;
    END IF;
  ELSIF v_raw_disp IN ('refund', 'refunded') THEN
    v_disp := 'refunded';
    IF NOT (p_payload ? 'refundAmount') AND v_held_paid > 0 AND v_raw_disp = 'refund' THEN
      v_refund_amt := v_held_paid;
    END IF;
  ELSIF v_held_paid > 0 THEN
    v_disp := 'pending';
  ELSE
    v_disp := 'none';
  END IF;

  IF v_refund_amt > 0 AND NOT public._pms_role_has_permission(v_role, 'finance:approve_refund') THEN
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;
  IF v_retained_amt > 0 AND NOT public._pms_role_has_permission(v_role, 'finance:approve_adjustment') THEN
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;
  IF v_other_active_siblings = 0 AND (v_refund_amt + v_retained_amt) > v_held_paid THEN
    RETURN jsonb_build_object(
      'ok', false,
      'status', 400,
      'code', 'EXCEEDS_DEPOSIT',
      'error', 'Tổng số tiền hoàn và giữ cọc vượt quá số cọc hiện đang giữ.'
    );
  END IF;

  IF v_refund_amt > 0 THEN
    v_ref_idem := CASE WHEN v_idem IS NOT NULL THEN v_idem || '_refund' ELSE 'cancel_ref_' || p_booking_id || '_' || replace(gen_random_uuid()::TEXT, '-', '') END;
    SELECT t INTO v_existing_ref
      FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
     WHERE t->>'idempotencyKey' = v_ref_idem
     LIMIT 1;
    IF v_existing_ref IS NOT NULL THEN
      v_refund_tx := v_existing_ref;
    ELSE
      v_voucher := public._pms_next_voucher_code(v_fin, 'customer_refund', COALESCE(NULLIF(BTRIM(p_payload->>'receivedDate'), ''), v_eff_date));
      v_refund_tx := jsonb_build_object(
        'id', 'ftx_' || replace(gen_random_uuid()::TEXT, '-', ''),
        'voucherNo', v_voucher->>'voucherCode',
        'voucherCode', v_voucher->>'voucherCode',
        'txType', 'customer_refund',
        'entityType', CASE WHEN v_group_count >= 2 THEN 'group' ELSE 'booking' END,
        'bookingId', p_booking_id,
        'groupCode', CASE WHEN v_group_count >= 2 THEN v_norm_group ELSE '' END,
        'groupCodeDisplay', COALESCE(v_booking->>'bookingCode', ''),
        'guestName', COALESCE(v_booking->>'guestName', ''),
        'amount', v_refund_amt,
        'fundId', v_fund_id,
        'paymentMethod', CASE WHEN v_fund_id = 'bank_main' THEN 'bank_transfer' ELSE 'cash' END,
        'receivedDate', COALESCE(NULLIF(BTRIM(p_payload->>'receivedDate'), ''), v_eff_date),
        'recordedAt', v_now_txt,
        'operator', v_actor,
        'recordedBy', v_actor,
        'approvedBy', v_actor,
        'linkedVoucherId', v_first_dep_id,
        'linkedVoucherCode', v_first_dep_code,
        'refundCategory', 'cancel_refund',
        'reason', v_reason,
        'note', 'Hoàn cọc hủy phòng: ' || v_reason,
        'idempotencyKey', v_ref_idem,
        'shiftId', CASE WHEN v_fund_id = 'cash_frontdesk' THEN public._pms_active_open_shift_id(v_fin, 'cash_frontdesk') ELSE '' END,
        'status', 'posted',
        'reconciled', true
      );
      v_fin := jsonb_set(
        jsonb_set(v_fin, '{transactions}', COALESCE(v_fin->'transactions', '[]'::jsonb) || jsonb_build_array(v_refund_tx), true),
        '{voucherSeq}', to_jsonb((v_voucher->>'voucherSeq')::INTEGER), true
      );
    END IF;
  END IF;

  v_prev_ref_ids := COALESCE(v_booking->'cancelDepositPolicy'->'refundVoucherIds', '[]'::jsonb);
  IF v_refund_tx IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(DISTINCT val), '[]'::jsonb)
      INTO v_refund_ids
      FROM (
        SELECT value AS val FROM jsonb_array_elements(v_prev_ref_ids)
        UNION
        SELECT to_jsonb(v_refund_tx->>'id')
      ) q;
  ELSE
    v_refund_ids := v_prev_ref_ids;
  END IF;

  v_pending_amt := CASE WHEN v_other_active_siblings > 0 THEN 0 ELSE GREATEST(0, v_held_paid - v_refund_amt - v_retained_amt) END;
  v_rev_recognized := (v_retained_amt > 0 AND (COALESCE((p_payload->>'confirmRevenuePolicy')::BOOLEAN, FALSE) OR COALESCE((p_payload->>'revenueRecognized')::BOOLEAN, FALSE)));
  v_rec_date := CASE WHEN v_retained_amt > 0 THEN COALESCE(NULLIF(BTRIM(COALESCE(p_payload->>'recognizedDate', p_payload->>'effectiveDate', '')), ''), v_eff_date) ELSE '' END;

  v_policy := jsonb_build_object(
    'ownerType', CASE WHEN v_group_count >= 2 THEN 'group' ELSE 'booking' END,
    'ownerId', CASE WHEN v_group_count >= 2 THEN v_norm_group ELSE p_booking_id END,
    'depositTotal', v_gross_paid,
    'refundableAmount', CASE WHEN v_other_active_siblings > 0 THEN 0 ELSE GREATEST(0, v_held_paid - v_retained_amt) END,
    'retainedAmount', v_retained_amt,
    'refundedAmount', v_refunded_before + v_refund_amt,
    'pendingAmount', v_pending_amt,
    'revenueRecognized', v_rev_recognized,
    'recognizedDate', v_rec_date,
    'policyConfirmedBy', CASE WHEN v_rev_recognized THEN v_actor ELSE '' END,
    'approvedBy', CASE WHEN (v_refund_amt > 0 OR v_retained_amt > 0) THEN v_actor ELSE '' END,
    'reason', v_reason,
    'linkedVoucherIds', v_linked_ids,
    'refundVoucherIds', v_refund_ids,
    'cancelIdempotencyKey', COALESCE(v_idem, '')
  );

  v_hist := COALESCE(v_booking->'chargeHistory', '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
    'effectiveDate', COALESCE(NULLIF(v_rec_date, ''), v_eff_date),
    'totalPayable', v_retained_amt,
    'roomAmount', ROUND(COALESCE((v_booking->>'roomAmount')::NUMERIC, (v_booking->>'totalAmount')::NUMERIC, 0))::BIGINT,
    'servicesTotal', 0,
    'adjustmentsTotal', 0,
    'status', 'cancelled',
    'operator', v_actor,
    'recordedAt', v_now_txt,
    'reason', v_reason
  ));

  v_updated_booking := v_booking || jsonb_build_object(
    'status', 'cancelled',
    'cancelledAt', COALESCE(NULLIF(v_booking->>'cancelledAt', ''), v_now_txt),
    'cancelledBy', COALESCE(NULLIF(v_booking->>'cancelledBy', ''), v_actor),
    'cancelReason', v_reason,
    'depositDisposition', v_disp,
    'disposition', v_disp,
    'retainedDepositAmount', v_retained_amt,
    'cancelDepositPolicy', v_policy,
    'totalAmount', v_retained_amt,
    'chargeHistory', v_hist,
    'ledgerManaged', true,
    'revision', COALESCE((v_booking->>'revision')::INTEGER, 1) + 1,
    'updatedAt', v_now_txt
  );

  UPDATE public.pms_bookings
     SET payload = v_updated_booking,
         revision = COALESCE((v_updated_booking->>'revision')::INTEGER, 1),
         updated_at = now(),
         updated_by = v_actor
   WHERE id = p_booking_id;

  PERFORM public._pms_sync_booking_paid_from_ledger(p_booking_id, CASE WHEN v_group_count >= 2 THEN v_norm_group ELSE '' END, v_fin);

  SELECT payload INTO v_updated_booking FROM public.pms_bookings WHERE id = p_booking_id;
  v_saved := public._pms_write_finance_state(v_fin, 'CANCEL_BOOKING_DEPOSIT', v_actor);
  v_filtered := public._pms_filter_finance_for_role(v_saved->'financeState', v_role, COALESCE(v_session->>'username', ''), v_actor);

  RETURN jsonb_build_object(
    'ok', true,
    'idempotentHit', false,
    'idempotentReplay', false,
    'booking', v_updated_booking,
    'transaction', v_refund_tx,
    'bookings', public._pms_current_bookings_json(),
    'financeState', v_filtered,
    'heldDeposit', v_pending_amt,
    'cancelDepositPolicy', v_policy,
    'storeVersion', (v_saved->>'storeVersion')::INTEGER
  );
END;
$$;

-- ============================================================================
-- 2C. LINE-LEVEL SERVICES, SURCHARGES & DISCOUNTS RPC
-- ============================================================================

CREATE OR REPLACE FUNCTION public.pms_finance_update_booking_charges(
  p_booking_id TEXT,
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
  v_role TEXT;
  v_actor TEXT;
  v_booking JSONB;
  v_cur_rev INTEGER;
  v_exp_rev INTEGER;
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_today TEXT := to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD');
  v_eff_date TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'effectiveDate'), ''), v_today);
  v_reason TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'reason'), ''), 'Cập nhật tiền phòng / dịch vụ / điều chỉnh');
  v_room_amt BIGINT := 0;
  v_prev_services JSONB;
  v_prev_adjustments JSONB;
  v_raw_services JSONB;
  v_raw_adjustments JSONB;
  v_clean_services JSONB := '[]'::jsonb;
  v_clean_adjustments JSONB := '[]'::jsonb;
  v_services_total BIGINT := 0;
  v_adjustments_total BIGINT := 0;
  v_total_amt BIGINT := 0;
  v_cancel_svc_id TEXT := NULLIF(BTRIM(COALESCE(p_payload->>'cancelServiceId', '')), '');
  v_hist JSONB;
  v_updated JSONB;
  v_fin JSONB;
  v_store_ver INTEGER;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'bookings:write');
  v_role := v_session->>'role';
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  SELECT payload INTO v_booking FROM public.pms_bookings WHERE id = p_booking_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'BOOKING_NOT_FOUND', 'error', 'Không tìm thấy đơn đặt phòng.');
  END IF;

  v_cur_rev := COALESCE((v_booking->>'revision')::INTEGER, 1);
  IF p_payload ? 'expectedRevision' AND NULLIF(BTRIM(COALESCE(p_payload->>'expectedRevision', '')), '') IS NOT NULL THEN
    v_exp_rev := (p_payload->>'expectedRevision')::INTEGER;
    IF v_exp_rev <> v_cur_rev THEN
      RETURN jsonb_build_object(
        'ok', false,
        'status', 409,
        'code', 'CONFLICT_STALE_EDIT',
        'currentRevision', v_cur_rev,
        'booking', v_booking,
        'bookings', public._pms_current_bookings_json(),
        'error', 'Đơn đặt phòng vừa được người khác cập nhật. Vui lòng tải lại số mới trước khi sửa dịch vụ / điều chỉnh.'
      );
    END IF;
  END IF;

  v_prev_services := COALESCE(v_booking->'services', '[]'::jsonb);
  v_prev_adjustments := COALESCE(v_booking->'adjustments', '[]'::jsonb);

  -- Manager approval required when modifying adjustments/discounts
  IF p_payload ? 'adjustments' AND (p_payload->'adjustments') IS DISTINCT FROM v_prev_adjustments THEN
    IF NOT public._pms_role_has_permission(v_role, 'finance:approve_adjustment') THEN
      RAISE EXCEPTION 'FORBIDDEN';
    END IF;
  END IF;

  v_raw_services := CASE WHEN p_payload ? 'services' AND jsonb_typeof(p_payload->'services') = 'array' THEN p_payload->'services' ELSE v_prev_services END;
  v_raw_adjustments := CASE WHEN p_payload ? 'adjustments' AND jsonb_typeof(p_payload->'adjustments') = 'array' THEN p_payload->'adjustments' ELSE v_prev_adjustments END;

  -- Normalize line-level services with stable ID, qty, unitPrice, amount, serviceDate, status, operator, reason
  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'id', COALESCE(NULLIF(BTRIM(s->>'id'), ''), 'sv_' || ord::TEXT),
      'name', COALESCE(NULLIF(BTRIM(s->>'name'), ''), 'Dịch vụ phát sinh'),
      'qty', GREATEST(1, LEAST(999, COALESCE(ROUND((s->>'qty')::NUMERIC)::INTEGER, 1))),
      'unitPrice', CASE
        WHEN s ? 'unitPrice' AND NULLIF(BTRIM(COALESCE(s->>'unitPrice', '')), '') IS NOT NULL
          THEN GREATEST(0, ROUND((s->>'unitPrice')::NUMERIC)::BIGINT)
        ELSE GREATEST(0, ROUND(COALESCE((s->>'amount')::NUMERIC, 0))::BIGINT)
      END,
      'amount', CASE
        WHEN s ? 'unitPrice' AND NULLIF(BTRIM(COALESCE(s->>'unitPrice', '')), '') IS NOT NULL
          THEN GREATEST(0, ROUND((s->>'unitPrice')::NUMERIC)::BIGINT * GREATEST(1, LEAST(999, COALESCE(ROUND((s->>'qty')::NUMERIC)::INTEGER, 1))))
        ELSE GREATEST(0, ROUND(COALESCE((s->>'amount')::NUMERIC, 0))::BIGINT)
      END,
      'serviceDate', COALESCE(NULLIF(BTRIM(COALESCE(s->>'serviceDate', s->>'dateISO', s->>'date', '')), ''), COALESCE(v_booking->>'checkin', v_today)),
      'dateISO', COALESCE(NULLIF(BTRIM(COALESCE(s->>'serviceDate', s->>'dateISO', s->>'date', '')), ''), COALESCE(v_booking->>'checkin', v_today)),
      'status', CASE
        WHEN v_cancel_svc_id IS NOT NULL AND COALESCE(s->>'id', '') = v_cancel_svc_id THEN 'cancelled'
        WHEN LOWER(COALESCE(s->>'status', 'active')) IN ('cancelled', 'canceled') THEN 'cancelled'
        ELSE 'active'
      END,
      'reason', COALESCE(s->>'reason', s->>'note', ''),
      'note', COALESCE(s->>'note', s->>'reason', ''),
      'operator', COALESCE(NULLIF(BTRIM(COALESCE(s->>'operator', s->>'addedBy', '')), ''), v_actor),
      'addedBy', COALESCE(NULLIF(BTRIM(COALESCE(s->>'addedBy', s->>'operator', '')), ''), v_actor),
      'addedAt', COALESCE(NULLIF(BTRIM(s->>'addedAt'), ''), v_now_txt),
      'updatedAt', v_now_txt,
      'cancelledAt', CASE
        WHEN v_cancel_svc_id IS NOT NULL AND COALESCE(s->>'id', '') = v_cancel_svc_id THEN v_now_txt
        WHEN LOWER(COALESCE(s->>'status', 'active')) IN ('cancelled', 'canceled') THEN COALESCE(NULLIF(BTRIM(s->>'cancelledAt'), ''), v_now_txt)
        ELSE ''
      END,
      'cancelledBy', CASE
        WHEN v_cancel_svc_id IS NOT NULL AND COALESCE(s->>'id', '') = v_cancel_svc_id THEN v_actor
        WHEN LOWER(COALESCE(s->>'status', 'active')) IN ('cancelled', 'canceled') THEN COALESCE(NULLIF(BTRIM(s->>'cancelledBy'), ''), v_actor)
        ELSE ''
      END,
      'cancelReason', CASE
        WHEN v_cancel_svc_id IS NOT NULL AND COALESCE(s->>'id', '') = v_cancel_svc_id THEN COALESCE(NULLIF(BTRIM(COALESCE(p_payload->>'cancelReason', p_payload->>'reason', '')), ''), 'Hủy dịch vụ')
        WHEN LOWER(COALESCE(s->>'status', 'active')) IN ('cancelled', 'canceled') THEN COALESCE(s->>'cancelReason', '')
        ELSE ''
      END
    ) ORDER BY ord ASC
  ), '[]'::jsonb)
    INTO v_clean_services
    FROM jsonb_array_elements(v_raw_services) WITH ORDINALITY AS arr(s, ord);

  -- Normalize line-level adjustments (signed VND: negative = discount, positive = surcharge)
  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'id', COALESCE(NULLIF(BTRIM(a->>'id'), ''), 'adj_' || ord::TEXT),
      'amount', ROUND(COALESCE((a->>'amount')::NUMERIC, 0))::BIGINT,
      'reason', COALESCE(NULLIF(BTRIM(a->>'reason'), ''), 'Điều chỉnh giá trị đơn'),
      'kind', COALESCE(NULLIF(BTRIM(a->>'kind'), ''), CASE WHEN ROUND(COALESCE((a->>'amount')::NUMERIC, 0)) < 0 THEN 'discount' ELSE 'surcharge' END),
      'effectiveDate', COALESCE(NULLIF(BTRIM(COALESCE(a->>'effectiveDate', a->>'date', '')), ''), v_eff_date),
      'status', CASE WHEN LOWER(COALESCE(a->>'status', 'active')) IN ('cancelled', 'canceled') THEN 'cancelled' ELSE 'active' END,
      'operator', COALESCE(NULLIF(BTRIM(COALESCE(a->>'operator', a->>'approvedBy', '')), ''), v_actor),
      'approvedBy', COALESCE(NULLIF(BTRIM(COALESCE(a->>'approvedBy', a->>'operator', '')), ''), v_actor),
      'createdAt', COALESCE(NULLIF(BTRIM(a->>'createdAt'), ''), v_now_txt),
      'updatedAt', v_now_txt
    ) ORDER BY ord ASC
  ), '[]'::jsonb)
    INTO v_clean_adjustments
    FROM jsonb_array_elements(v_raw_adjustments) WITH ORDINALITY AS arr(a, ord)
   WHERE ROUND(COALESCE((a->>'amount')::NUMERIC, 0))::BIGINT <> 0;

  -- Server-side authoritative total recalculation
  SELECT COALESCE(SUM(CASE WHEN s->>'status' = 'cancelled' THEN 0 ELSE (s->>'amount')::BIGINT END), 0)::BIGINT
    INTO v_services_total
    FROM jsonb_array_elements(v_clean_services) AS s;

  SELECT COALESCE(SUM(CASE WHEN a->>'status' = 'cancelled' THEN 0 ELSE (a->>'amount')::BIGINT END), 0)::BIGINT
    INTO v_adjustments_total
    FROM jsonb_array_elements(v_clean_adjustments) AS a;

  IF p_payload ? 'roomAmount' AND NULLIF(BTRIM(COALESCE(p_payload->>'roomAmount', '')), '') IS NOT NULL THEN
    v_room_amt := GREATEST(0, ROUND((p_payload->>'roomAmount')::NUMERIC)::BIGINT);
  ELSIF v_booking ? 'roomAmount' AND NULLIF(BTRIM(COALESCE(v_booking->>'roomAmount', '')), '') IS NOT NULL THEN
    v_room_amt := GREATEST(0, ROUND((v_booking->>'roomAmount')::NUMERIC)::BIGINT);
  ELSE
    -- Derive baseline roomAmount cleanly from prior total minus prior active services/adjustments
    v_room_amt := GREATEST(0,
      ROUND(COALESCE((v_booking->>'totalAmount')::NUMERIC, 0))::BIGINT
      - COALESCE((SELECT SUM(CASE WHEN LOWER(COALESCE(ps->>'status', 'active')) IN ('cancelled', 'canceled') THEN 0 ELSE GREATEST(0, ROUND(COALESCE((ps->>'amount')::NUMERIC, 0))::BIGINT) END) FROM jsonb_array_elements(v_prev_services) AS ps), 0)
      - COALESCE((SELECT SUM(CASE WHEN LOWER(COALESCE(pa->>'status', 'active')) IN ('cancelled', 'canceled') THEN 0 ELSE ROUND(COALESCE((pa->>'amount')::NUMERIC, 0))::BIGINT END) FROM jsonb_array_elements(v_prev_adjustments) AS pa), 0)
    );
  END IF;

  IF p_payload ? 'totalAmount' AND NOT (p_payload ? 'roomAmount') AND NOT (p_payload ? 'services') AND NOT (p_payload ? 'adjustments') AND v_cancel_svc_id IS NULL THEN
    v_total_amt := GREATEST(0, ROUND((p_payload->>'totalAmount')::NUMERIC)::BIGINT);
    v_room_amt := GREATEST(0, v_total_amt - v_services_total - v_adjustments_total);
  ELSE
    v_total_amt := GREATEST(0, v_room_amt + v_services_total + v_adjustments_total);
  END IF;

  v_hist := COALESCE(v_booking->'chargeHistory', '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
    'effectiveDate', v_eff_date,
    'totalPayable', v_total_amt,
    'roomAmount', v_room_amt,
    'servicesTotal', v_services_total,
    'adjustmentsTotal', v_adjustments_total,
    'status', COALESCE(v_booking->>'status', 'active'),
    'operator', v_actor,
    'recordedAt', v_now_txt,
    'reason', v_reason
  ));

  v_updated := v_booking || jsonb_build_object(
    'roomAmount', v_room_amt,
    'serviceAmount', v_services_total,
    'services', v_clean_services,
    'adjustments', v_clean_adjustments,
    'totalAmount', v_total_amt,
    'chargeHistory', v_hist,
    'ledgerManaged', true,
    'revision', v_cur_rev + 1,
    'updatedAt', v_now_txt
  ) || jsonb_strip_nulls(jsonb_build_object(
    'depositDueDate', CASE WHEN p_payload ? 'depositDueDate' THEN p_payload->'depositDueDate' ELSE NULL END,
    'paymentDueDate', CASE WHEN p_payload ? 'paymentDueDate' THEN p_payload->'paymentDueDate' ELSE NULL END
  ));

  UPDATE public.pms_bookings
     SET payload = v_updated,
         revision = v_cur_rev + 1,
         updated_at = now(),
         updated_by = v_actor
   WHERE id = p_booking_id;

  v_fin := public._pms_read_finance_state();
  PERFORM public._pms_sync_booking_paid_from_ledger(p_booking_id, COALESCE(v_updated->>'bookingCode', ''), v_fin);
  SELECT payload INTO v_updated FROM public.pms_bookings WHERE id = p_booking_id;

  v_store_ver := public._pms_bump_version('UPDATE_CHARGES', p_booking_id, COALESCE(v_updated->>'roomId', ''), v_actor);
  RETURN jsonb_build_object(
    'ok', true,
    'booking', v_updated,
    'bookings', public._pms_current_bookings_json(),
    'storeVersion', v_store_ver
  );
END;
$$;

REVOKE ALL ON FUNCTION public._pms_booking_payable(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_shift_open(JSONB, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_shift_close(TEXT, JSONB, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_shift_confirm(TEXT, JSONB, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_shift_resolve(TEXT, JSONB, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_cancel_booking_deposit(TEXT, JSONB, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_update_booking_charges(TEXT, JSONB, TEXT) TO anon, authenticated;

COMMIT;
