-- ============================================================================
-- Dongvan Ville du H'mong Hotel PMS — v2.6.1 Payment Accounts & Confirmation
-- Adds `bank_reception` (Tài khoản lễ tân) alongside `bank_main` (Tài khoản
-- công ty) and `cash_frontdesk` (Tiền mặt tại quầy), persists per-installment
-- `paymentStage` (deposit / checkout / full / other), and ensures Manager
-- confirmation (`reconciled` + `reconciledBy` + `reconciledAt`) matches
-- server/db.js identically. Safe to run repeatedly (100% idempotent).
-- ============================================================================

BEGIN;

-- 1. pms_finance_record_tx: bank_reception + paymentStage + explicit manager confirmation
CREATE OR REPLACE FUNCTION public.pms_finance_record_tx(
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
  v_tx_type TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'txType'), ''), 'customer_payment');
  v_req_perm TEXT := 'finance:collect';
  v_idem TEXT := NULLIF(BTRIM(COALESCE(p_idempotency_key, p_payload->>'idempotencyKey', '')), '');
  v_fin JSONB;
  v_dup JSONB := NULL;
  v_amount BIGINT := ROUND(COALESCE((p_payload->>'amount')::NUMERIC, 0))::BIGINT;
  v_fund_id TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'fundId'), ''), 'cash_frontdesk');
  v_method TEXT := COALESCE(
    NULLIF(BTRIM(p_payload->>'paymentMethod'), ''),
    CASE WHEN v_fund_id IN ('bank_main', 'bank_reception') THEN 'bank_transfer' ELSE 'cash' END
  );
  v_stage TEXT := CASE
    WHEN v_tx_type = 'customer_payment' AND COALESCE(BTRIM(p_payload->>'paymentStage'), '') IN ('deposit', 'checkout', 'full', 'other')
      THEN BTRIM(p_payload->>'paymentStage')
    ELSE ''
  END;
  v_booking_id TEXT := COALESCE(BTRIM(p_payload->>'bookingId'), '');
  v_group_code TEXT := COALESCE(BTRIM(p_payload->>'groupCode'), '');
  v_entity_type TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'entityType'), ''), CASE WHEN v_group_code <> '' THEN 'group' ELSE 'single' END);
  v_date_iso TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'receivedDate'), ''), to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD'));
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_total_due BIGINT := 0;
  v_net_paid BIGINT := 0;
  v_remaining BIGINT := 0;
  v_exp_rem BIGINT := NULL;
  v_voucher JSONB;
  v_tx_id TEXT;
  v_shift_id TEXT := '';
  v_new_tx JSONB;
  v_next_fin JSONB;
  v_saved JSONB;
  v_filtered JSONB;
BEGIN
  IF v_tx_type = 'customer_refund' THEN
    v_req_perm := 'finance:approve_refund';
  ELSIF v_tx_type = 'balance_adjustment' THEN
    v_req_perm := 'finance:approve_adjustment';
  ELSIF v_tx_type = 'customer_payment' THEN
    v_req_perm := 'finance:collect';
  ELSE
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_TX_TYPE', 'error', 'Loại giao dịch không hợp lệ.');
  END IF;

  IF v_fund_id NOT IN ('cash_frontdesk', 'bank_main', 'bank_reception') THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_FUND', 'error', 'Tài khoản / quỹ nhận tiền không hợp lệ.');
  END IF;

  v_session := public._pms_require_session(p_session_token, v_req_perm);
  v_role := v_session->>'role';
  v_actor := COALESCE(NULLIF(BTRIM(p_payload->>'recordedBy'), ''), v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  v_fin := public._pms_read_finance_state();

  -- 1. Idempotency check FIRST
  IF v_idem IS NOT NULL THEN
    SELECT t INTO v_dup
      FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
     WHERE t->>'idempotencyKey' = v_idem
     LIMIT 1;
    IF v_dup IS NOT NULL THEN
      v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, COALESCE(v_session->>'username', ''), COALESCE(v_session->>'staffName', ''));
      RETURN jsonb_build_object(
        'ok', true,
        'idempotentHit', true,
        'transaction', v_dup,
        'financeState', v_filtered,
        'bookings', public._pms_current_bookings_json()
      );
    END IF;
  END IF;

  IF v_tx_type = 'balance_adjustment' THEN
    IF v_amount = 0 THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_AMOUNT', 'error', 'Số tiền điều chỉnh phải khác 0.');
    END IF;
  ELSE
    IF v_amount <= 0 THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_AMOUNT', 'error', 'Số tiền giao dịch phải lớn hơn 0.');
    END IF;
  END IF;

  -- 2. Validate booking / group totals & remaining balance on server
  IF v_tx_type IN ('customer_payment', 'customer_refund') THEN
    IF v_group_code <> '' THEN
      SELECT COALESCE(SUM(
        GREATEST(0, COALESCE((payload->>'totalAmount')::NUMERIC, 0) + COALESCE((payload->>'serviceAmount')::NUMERIC, 0))
      ), 0)::BIGINT
        INTO v_total_due
        FROM public.pms_bookings
       WHERE LOWER(COALESCE(NULLIF(payload->>'groupCode', ''), payload->>'bookingCode', '')) = LOWER(v_group_code);
      IF v_total_due = 0 AND NOT EXISTS(SELECT 1 FROM public.pms_bookings WHERE LOWER(COALESCE(NULLIF(payload->>'groupCode', ''), payload->>'bookingCode', '')) = LOWER(v_group_code)) THEN
        RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'BOOKING_NOT_FOUND', 'error', 'Không tìm thấy đoàn đặt phòng tương ứng.');
      END IF;
      SELECT COALESCE(SUM(
        CASE
          WHEN t->>'txType' IN ('customer_payment', 'legacy_payment', 'legacy_opening') THEN COALESCE((t->>'amount')::NUMERIC, 0)
          WHEN t->>'txType' = 'customer_refund' THEN -COALESCE((t->>'amount')::NUMERIC, 0)
          ELSE 0
        END
      ), 0)::BIGINT
        INTO v_net_paid
        FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
       WHERE LOWER(COALESCE(t->>'groupCode', '')) = LOWER(v_group_code)
         AND COALESCE(t->>'status', 'posted') <> 'voided';
    ELSIF v_booking_id <> '' THEN
      SELECT GREATEST(0, COALESCE((payload->>'totalAmount')::NUMERIC, 0) + COALESCE((payload->>'serviceAmount')::NUMERIC, 0))::BIGINT
        INTO v_total_due
        FROM public.pms_bookings
       WHERE id = v_booking_id;
      IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'BOOKING_NOT_FOUND', 'error', 'Không tìm thấy đơn đặt phòng tương ứng.');
      END IF;
      SELECT COALESCE(SUM(
        CASE
          WHEN t->>'txType' IN ('customer_payment', 'legacy_payment', 'legacy_opening') THEN COALESCE((t->>'amount')::NUMERIC, 0)
          WHEN t->>'txType' = 'customer_refund' THEN -COALESCE((t->>'amount')::NUMERIC, 0)
          ELSE 0
        END
      ), 0)::BIGINT
        INTO v_net_paid
        FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
       WHERE t->>'bookingId' = v_booking_id
         AND COALESCE(t->>'status', 'posted') <> 'voided';
    ELSE
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'MISSING_ENTITY', 'error', 'Thiếu mã đơn hoặc mã đoàn để ghi nhận thanh toán.');
    END IF;

    v_remaining := GREATEST(0, v_total_due - v_net_paid);
    IF p_payload ? 'expectedRemaining' AND (p_payload->>'expectedRemaining') IS NOT NULL AND (p_payload->>'expectedRemaining') <> '' THEN
      v_exp_rem := ROUND((p_payload->>'expectedRemaining')::NUMERIC)::BIGINT;
      IF v_exp_rem <> v_remaining THEN
        v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, COALESCE(v_session->>'username', ''), COALESCE(v_session->>'staffName', ''));
        RETURN jsonb_build_object(
          'ok', false,
          'status', 409,
          'code', 'STALE_BALANCE',
          'error', 'Số còn phải thu của đơn đã thay đổi bởi thao tác khác. Vui lòng kiểm tra lại số dư mới nhất.',
          'currentRemaining', v_remaining,
          'financeState', v_filtered
        );
      END IF;
    END IF;

    IF v_tx_type = 'customer_refund' AND v_amount > v_net_paid THEN
      RETURN jsonb_build_object(
        'ok', false,
        'status', 400,
        'code', 'REFUND_EXCEEDS_PAID',
        'error', 'Số tiền hoàn vượt quá số khách đã thanh toán ròng.',
        'currentNetPaid', v_net_paid
      );
    END IF;
    IF v_tx_type = 'customer_payment' AND v_amount > v_remaining AND COALESCE((p_payload->>'allowOverpay')::BOOLEAN, FALSE) = FALSE THEN
      RETURN jsonb_build_object(
        'ok', false,
        'status', 400,
        'code', 'OVERPAY_EXCEEDS_REMAINING',
        'error', 'Số tiền thu vượt quá số còn phải thu của đơn.',
        'currentRemaining', v_remaining
      );
    END IF;
  END IF;

  -- 3. Generate authoritative voucher code + link active frontdesk shift
  v_voucher := public._pms_next_voucher_code(v_fin, v_tx_type, v_date_iso);
  v_tx_id := 'ftx_' || replace(gen_random_uuid()::TEXT, '-', '');
  IF v_fund_id = 'cash_frontdesk' THEN
    v_shift_id := COALESCE(NULLIF(BTRIM(p_payload->>'shiftId'), ''), public._pms_active_open_shift_id(v_fin, 'cash_frontdesk'));
  END IF;

  v_new_tx := jsonb_build_object(
    'id', v_tx_id,
    'voucherNo', v_voucher->>'voucherCode',
    'voucherCode', v_voucher->>'voucherCode',
    'txType', v_tx_type,
    'entityType', v_entity_type,
    'bookingId', v_booking_id,
    'groupCode', v_group_code,
    'guestName', COALESCE(p_payload->>'guestName', ''),
    'roomLabel', COALESCE(p_payload->>'roomLabel', ''),
    'amount', v_amount,
    'fundId', v_fund_id,
    'paymentMethod', v_method,
    'paymentStage', v_stage,
    'receivedDate', v_date_iso,
    'recordedAt', v_now_txt,
    'recordedBy', v_actor,
    'operator', v_actor,
    'approvedBy', CASE WHEN v_tx_type IN ('customer_refund', 'balance_adjustment') THEN v_actor ELSE COALESCE(p_payload->>'approvedBy', '') END,
    'refundCategory', COALESCE(p_payload->>'refundCategory', ''),
    'note', COALESCE(p_payload->>'note', ''),
    'referenceNo', COALESCE(p_payload->>'referenceNo', ''),
    'shiftId', v_shift_id,
    'idempotencyKey', COALESCE(v_idem, ''),
    'status', 'posted',
    'reconciled', CASE WHEN v_tx_type = 'customer_payment' THEN false ELSE true END,
    'needsReconciliation', false
  );

  v_next_fin := jsonb_set(
    jsonb_set(v_fin, '{transactions}', COALESCE(v_fin->'transactions', '[]'::jsonb) || jsonb_build_array(v_new_tx), true),
    '{voucherSeq}', to_jsonb((v_voucher->>'voucherSeq')::INTEGER), true
  );

  IF v_tx_type IN ('customer_payment', 'customer_refund') THEN
    PERFORM public._pms_sync_booking_paid_from_ledger(v_booking_id, v_group_code, v_next_fin);
  END IF;

  v_saved := public._pms_write_finance_state(v_next_fin, 'FINANCE_TX', v_actor);
  v_filtered := public._pms_filter_finance_for_role(v_saved->'financeState', v_role, COALESCE(v_session->>'username', ''), COALESCE(v_session->>'staffName', ''));

  RETURN jsonb_build_object(
    'ok', true,
    'idempotentHit', false,
    'transaction', v_new_tx,
    'financeState', v_filtered,
    'bookings', public._pms_current_bookings_json(),
    'storeVersion', (v_saved->>'storeVersion')::INTEGER
  );
END;
$$;

-- 2. pms_finance_set_opening_balance: allow bank_reception
CREATE OR REPLACE FUNCTION public.pms_finance_set_opening_balance(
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
  v_fund_id TEXT := COALESCE(BTRIM(p_payload->>'fundId'), '');
  v_amount BIGINT := ROUND(COALESCE((p_payload->>'amount')::NUMERIC, 0))::BIGINT;
  v_eff_date TEXT := COALESCE(NULLIF(BTRIM(COALESCE(p_payload->>'asOfDate', p_payload->>'effectiveDate')), ''), to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD'));
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_entry JSONB;
  v_others JSONB;
  v_saved JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'finance:opening_balance');
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  IF v_fund_id NOT IN ('cash_frontdesk', 'bank_main', 'bank_reception') THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_FUND', 'error', 'Quỹ không hợp lệ.');
  END IF;

  v_fin := public._pms_read_finance_state();
  v_entry := jsonb_build_object(
    'id', 'ob_' || v_fund_id || '_' || v_eff_date,
    'asOfDate', v_eff_date,
    'voucherRef', COALESCE(p_payload->>'voucherRef', ''),
    'fundId', v_fund_id,
    'amount', v_amount,
    'effectiveDate', v_eff_date,
    'note', COALESCE(p_payload->>'note', ''),
    'updatedBy', v_actor,
    'updatedAt', v_now_txt
  );
  SELECT COALESCE(jsonb_agg(o), '[]'::jsonb)
    INTO v_others
    FROM jsonb_array_elements(COALESCE(v_fin->'openingBalances', '[]'::jsonb)) AS o
   WHERE o->>'fundId' <> v_fund_id OR COALESCE(o->>'asOfDate', o->>'effectiveDate', '') <> v_eff_date;

  v_saved := public._pms_write_finance_state(
    jsonb_set(v_fin, '{openingBalances}', v_others || jsonb_build_array(v_entry), true),
    'FINANCE_OPENING_BALANCE',
    v_actor
  );
  RETURN jsonb_build_object('ok', true, 'openingBalance', v_entry, 'financeState', v_saved->'financeState', 'storeVersion', (v_saved->>'storeVersion')::INTEGER);
END;
$$;

-- 3. pms_finance_reconcile_tx: allow bank_reception + clean toggle true/false
CREATE OR REPLACE FUNCTION public.pms_finance_reconcile_tx(
  p_tx_id TEXT,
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
  v_target JSONB := NULL;
  v_reconciled BOOLEAN := COALESCE((p_payload->>'reconciled')::BOOLEAN, TRUE);
  v_mode TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'reconciliationMode'), ''), 'assign_fund_additional');
  v_fund_id TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'fundId'), ''), 'cash_frontdesk');
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_updated JSONB;
  v_next_txs JSONB;
  v_saved JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'finance:reconcile');
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  v_fin := public._pms_read_finance_state();
  SELECT t INTO v_target FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t WHERE t->>'id' = p_tx_id LIMIT 1;
  IF v_target IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'NOT_FOUND', 'error', 'Không tìm thấy chứng từ cần xác nhận.');
  END IF;

  v_updated := v_target || jsonb_build_object(
    'reconciled', v_reconciled,
    'reconciledAt', CASE WHEN v_reconciled THEN v_now_txt ELSE '' END,
    'reconciledBy', CASE WHEN v_reconciled THEN v_actor ELSE '' END,
    'reconcileNote', COALESCE(p_payload->>'reconcileNote', v_target->>'reconcileNote', '')
  );

  IF v_target->>'txType' = 'legacy_payment' THEN
    v_mode := COALESCE(p_payload->>'legacyResolution', CASE p_payload->>'reconciliationMode'
      WHEN 'included_in_opening_balance' THEN 'included_in_opening'
      WHEN 'assign_fund_additional' THEN 'record_to_fund'
    END);
    IF v_mode IS NULL OR v_mode NOT IN ('included_in_opening', 'record_to_fund')
      OR btrim(COALESCE(p_payload->>'reconcileEvidence', p_payload->>'reconciliationBasis', '')) = '' THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'error', 'Cần chọn cách xử lý và nhập căn cứ đối soát.');
    END IF;
    IF v_mode = 'record_to_fund' AND (COALESCE(p_payload->>'fundId', '') NOT IN ('cash_frontdesk', 'bank_main', 'bank_reception')
      OR COALESCE(p_payload->>'receivedDate', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$') THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'error', 'Thiếu ngày hoặc quỹ thực nhận.');
    END IF;
    v_updated := v_updated || jsonb_build_object(
      'legacyResolution', v_mode,
      'legacyStatus', CASE WHEN v_mode = 'included_in_opening' THEN 'reconciled_in_opening' ELSE 'reconciled' END,
      'fundId', CASE WHEN v_mode = 'included_in_opening' THEN 'unassigned_legacy' ELSE v_fund_id END,
      'receivedDate', CASE WHEN v_mode = 'included_in_opening' THEN NULL ELSE p_payload->>'receivedDate' END,
      'reconcileEvidence', COALESCE(p_payload->>'reconcileEvidence', p_payload->>'reconciliationBasis'),
      'reconciled', true,
      'reconciledAt', v_now_txt,
      'reconciledBy', v_actor,
      'needsReconciliation', false
    );
  END IF;

  SELECT COALESCE(jsonb_agg(CASE WHEN t->>'id' = p_tx_id THEN v_updated ELSE t END), '[]'::jsonb)
    INTO v_next_txs
    FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t;

  v_saved := public._pms_write_finance_state(jsonb_set(v_fin, '{transactions}', v_next_txs, true), 'FINANCE_RECONCILE', v_actor);
  RETURN jsonb_build_object('ok', true, 'transaction', v_updated, 'financeState', v_saved->'financeState', 'storeVersion', (v_saved->>'storeVersion')::INTEGER);
END;
$$;

-- 4. pms_finance_save_reconcile_check: allow bank_reception
CREATE OR REPLACE FUNCTION public.pms_finance_save_reconcile_check(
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
  v_fund_id TEXT := COALESCE(BTRIM(p_payload->>'fundId'), '');
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_date TEXT := COALESCE(NULLIF(p_payload->>'asOfDate', ''), to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD'));
  v_open_date TEXT;
  v_open NUMERIC;
  v_change NUMERIC;
  v_book NUMERIC;
  v_actual NUMERIC := ROUND((p_payload->>'actualBalance')::NUMERIC);
  v_check JSONB;
  v_saved JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'finance:reconcile');
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  IF v_fund_id NOT IN ('cash_frontdesk', 'bank_main', 'bank_reception') THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_FUND', 'error', 'Quỹ đối chiếu không hợp lệ.');
  END IF;

  v_fin := public._pms_read_finance_state();
  IF v_actual IS NULL THEN RETURN jsonb_build_object('ok', false, 'status', 400, 'error', 'Thiếu số thực kiểm.'); END IF;
  SELECT COALESCE(o->>'asOfDate', o->>'effectiveDate'), (o->>'amount')::NUMERIC INTO v_open_date, v_open
    FROM jsonb_array_elements(COALESCE(v_fin->'openingBalances', '[]'::jsonb)) o
    WHERE o->>'fundId' = v_fund_id AND COALESCE(o->>'asOfDate', o->>'effectiveDate') <= v_date
    ORDER BY COALESCE(o->>'asOfDate', o->>'effectiveDate') DESC LIMIT 1;
  SELECT COALESCE(SUM((t->>'amount')::NUMERIC * CASE
    WHEN t->>'txType' = 'fund_transfer' AND t->>'fromFundId' = v_fund_id THEN -1
    WHEN t->>'txType' = 'fund_transfer' AND t->>'toFundId' = v_fund_id THEN 1
    WHEN t->>'fundId' <> v_fund_id THEN 0
    WHEN t->>'txType' IN ('customer_payment', 'balance_adjustment') THEN 1
    WHEN t->>'txType' = 'legacy_payment' AND t->>'legacyStatus' = 'reconciled' THEN 1
    WHEN t->>'txType' IN ('customer_refund', 'supplier_payment') THEN -1 ELSE 0 END), 0)
    INTO v_change FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) t
    WHERE COALESCE(t->>'status', 'posted') <> 'voided' AND COALESCE(t->>'receivedDate', left(t->>'recordedAt', 10)) <= v_date
      AND (v_open_date IS NULL OR COALESCE(t->>'receivedDate', left(t->>'recordedAt', 10)) >= v_open_date);
  v_book := COALESCE(v_open, 0) + v_change;
  v_check := jsonb_build_object(
    'id', 'rchk_' || replace(gen_random_uuid()::TEXT, '-', ''),
    'fundId', v_fund_id,
    'asOfDate', v_date,
    'actualBalance', v_actual,
    'bookBalanceAtCheck', v_book,
    'discrepancy', v_actual - v_book,
    'status', CASE WHEN v_actual = v_book THEN 'matched' ELSE 'discrepancy' END,
    'checkType', COALESCE(NULLIF(p_payload->>'checkType', ''), CASE WHEN v_fund_id IN ('bank_main', 'bank_reception') THEN 'bank_statement' ELSE 'cash_count' END),
    'checkedAt', COALESCE(NULLIF(p_payload->>'checkedAt', ''), v_now_txt),
    'checkedBy', v_actor,
    'referenceNo', COALESCE(p_payload->>'referenceNo', ''),
    'note', COALESCE(p_payload->>'note', '')
  );

  v_saved := public._pms_write_finance_state(
    jsonb_set(v_fin, '{reconciliationChecks}', jsonb_build_array(v_check) || COALESCE(v_fin->'reconciliationChecks', '[]'::jsonb), true),
    'FINANCE_RECONCILE_CHECK',
    v_actor
  );
  RETURN jsonb_build_object('ok', true, 'check', v_check, 'financeState', v_saved->'financeState', 'storeVersion', (v_saved->>'storeVersion')::INTEGER);
END;
$$;

-- 5. pms_finance_pay_supplier_invoice: bank_reception bank_transfer default
CREATE OR REPLACE FUNCTION public.pms_finance_pay_supplier_invoice(
  p_invoice_id TEXT,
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
  v_actor TEXT;
  v_idem TEXT := NULLIF(BTRIM(COALESCE(p_idempotency_key, p_payload->>'idempotencyKey', '')), '');
  v_fin JSONB;
  v_dup JSONB := NULL;
  v_inv JSONB := NULL;
  v_amount BIGINT := ROUND(COALESCE((p_payload->>'amount')::NUMERIC, 0))::BIGINT;
  v_fund_id TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'fundId'), ''), 'bank_main');
  v_date_iso TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'receivedDate'), ''), to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD'));
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_total BIGINT := 0;
  v_paid_before BIGINT := 0;
  v_remaining BIGINT := 0;
  v_exp_rem BIGINT := NULL;
  v_voucher JSONB;
  v_shift_id TEXT := '';
  v_new_tx JSONB;
  v_next_fin JSONB;
  v_saved JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'finance:payables_pay');
  v_actor := COALESCE(NULLIF(BTRIM(p_payload->>'recordedBy'), ''), v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  v_fin := public._pms_read_finance_state();

  IF v_idem IS NOT NULL THEN
    SELECT t INTO v_dup FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t WHERE t->>'idempotencyKey' = v_idem LIMIT 1;
    IF v_dup IS NOT NULL THEN
      RETURN jsonb_build_object('ok', true, 'idempotentHit', true, 'transaction', v_dup, 'financeState', v_fin);
    END IF;
  END IF;

  SELECT x INTO v_inv FROM jsonb_array_elements(COALESCE(v_fin->'supplierInvoices', '[]'::jsonb)) AS x WHERE x->>'id' = p_invoice_id LIMIT 1;
  IF v_inv IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'INVOICE_NOT_FOUND', 'error', 'Không tìm thấy hóa đơn nhà cung cấp.');
  END IF;

  v_total := GREATEST(0, ROUND(COALESCE(public._pms_invoice_total(v_inv), 0))::BIGINT);
  SELECT COALESCE(SUM(COALESCE((t->>'amount')::NUMERIC, 0)), 0)::BIGINT
    INTO v_paid_before
    FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
   WHERE COALESCE(NULLIF(t->>'invoiceId', ''), t->>'supplierInvoiceId') = p_invoice_id
     AND t->>'txType' = 'supplier_payment'
     AND COALESCE(t->>'status', 'posted') <> 'voided';
  v_remaining := GREATEST(0, v_total - v_paid_before);

  IF v_remaining <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'INVOICE_ALREADY_PAID', 'error', 'Hóa đơn này đã được thanh toán đủ trước đó.', 'currentRemaining', 0, 'financeState', v_fin);
  END IF;

  IF p_payload ? 'expectedRemaining' AND (p_payload->>'expectedRemaining') IS NOT NULL AND (p_payload->>'expectedRemaining') <> '' THEN
    v_exp_rem := ROUND((p_payload->>'expectedRemaining')::NUMERIC)::BIGINT;
    IF v_exp_rem <> v_remaining THEN
      RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'STALE_INVOICE_BALANCE', 'error', 'Số còn phải trả của hóa đơn đã thay đổi. Vui lòng tải lại trước khi chi tiền.', 'currentRemaining', v_remaining, 'financeState', v_fin);
    END IF;
  END IF;

  IF v_amount <= 0 OR v_amount > v_remaining THEN
    RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'OVERPAY_INVOICE', 'error', 'Số tiền chi phải lớn hơn 0 và không vượt quá số còn phải trả (' || v_remaining || ').', 'currentRemaining', v_remaining, 'financeState', v_fin);
  END IF;

  v_voucher := public._pms_next_voucher_code(v_fin, 'supplier_payment', v_date_iso);
  IF v_fund_id = 'cash_frontdesk' THEN
    v_shift_id := COALESCE(NULLIF(BTRIM(p_payload->>'shiftId'), ''), public._pms_active_open_shift_id(v_fin, 'cash_frontdesk'));
  END IF;

  v_new_tx := jsonb_build_object(
    'id', 'ftx_' || replace(gen_random_uuid()::TEXT, '-', ''),
    'voucherNo', v_voucher->>'voucherCode',
    'voucherCode', v_voucher->>'voucherCode',
    'txType', 'supplier_payment',
    'invoiceId', p_invoice_id,
    'supplierInvoiceId', p_invoice_id,
    'supplierName', COALESCE(v_inv->>'supplierName', ''),
    'invoiceVoucherNo', COALESCE(v_inv->>'voucherNo', ''),
    'amount', v_amount,
    'fundId', v_fund_id,
    'paymentMethod', COALESCE(NULLIF(p_payload->>'paymentMethod', ''), CASE WHEN v_fund_id IN ('bank_main', 'bank_reception') THEN 'bank_transfer' ELSE 'cash' END),
    'receivedDate', v_date_iso,
    'recordedAt', v_now_txt,
    'recordedBy', v_actor,
    'approvedBy', v_actor,
    'note', COALESCE(p_payload->>'note', ''),
    'referenceNo', COALESCE(p_payload->>'referenceNo', ''),
    'shiftId', v_shift_id,
    'idempotencyKey', COALESCE(v_idem, ''),
    'status', 'posted',
    'reconciled', true
  );

  v_next_fin := jsonb_set(
    jsonb_set(v_fin, '{transactions}', COALESCE(v_fin->'transactions', '[]'::jsonb) || jsonb_build_array(v_new_tx), true),
    '{voucherSeq}', to_jsonb((v_voucher->>'voucherSeq')::INTEGER), true
  );
  v_saved := public._pms_write_finance_state(v_next_fin, 'SUPPLIER_INVOICE_PAY', v_actor);
  RETURN jsonb_build_object(
    'ok', true,
    'idempotentHit', false,
    'transaction', v_new_tx,
    'remainingAfter', GREATEST(0, v_remaining - v_amount),
    'financeState', v_saved->'financeState',
    'storeVersion', (v_saved->>'storeVersion')::INTEGER
  );
END;
$$;

-- 6. pms_day_close: include bank_reception in daily close check
CREATE OR REPLACE FUNCTION public.pms_day_close(p_day date, p_expected jsonb DEFAULT NULL, p_session_token text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  actor jsonb; fin jsonb; report jsonb; saved public.pms_daily_closes%ROWTYPE;
  shift_count int; legacy_count int; txs jsonb; funds jsonb := '[]'; fund text;
  opening jsonb; chk jsonb; movement numeric; difference numeric; balance numeric;
  active_today boolean; blockers int := 0;
BEGIN
  actor := public._pms_require_session(p_session_token, 'reports:management');
  IF p_day IS NULL OR p_day > (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Ngày nghiệp vụ không hợp lệ.');
  END IF;
  PERFORM pg_advisory_xact_lock(72839104);
  SELECT * INTO saved FROM public.pms_daily_closes WHERE business_day = p_day;
  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'closed', true, 'report', saved.report, 'closedBy', saved.closed_by, 'closedAt', saved.closed_at);
  END IF;
  fin := public._pms_read_finance_state();
  IF jsonb_typeof(fin->'transactions') IS DISTINCT FROM 'array' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Chưa tải được dữ liệu tài chính.');
  END IF;
  SELECT count(*) INTO shift_count FROM jsonb_array_elements(fin->'cashShifts') s
   WHERE s->>'shiftDate' <= p_day::text AND (s->>'status' NOT IN ('confirmed', 'resolved') OR s->>'discrepancyStatus' = 'pending_review');
  SELECT count(*) INTO legacy_count FROM jsonb_array_elements(fin->'transactions') t
   WHERE t->>'txType' = 'legacy_payment' AND coalesce(t->>'legacyStatus', '') NOT IN ('reconciled', 'reconciled_in_opening')
     AND coalesce(t->>'status', 'posted') <> 'voided' AND coalesce(t->>'receivedDate', left(t->>'recordedAt', 10), p_day::text) <= p_day::text;
  SELECT coalesce(jsonb_agg(t ORDER BY t->>'id'), '[]') INTO txs FROM jsonb_array_elements(fin->'transactions') t
   WHERE t->>'receivedDate' = p_day::text AND coalesce(t->>'status', 'posted') <> 'voided'
     AND (t->>'txType' <> 'legacy_payment' OR t->>'legacyStatus' = 'reconciled');
  FOREACH fund IN ARRAY ARRAY['cash_frontdesk', 'bank_main', 'bank_reception'] LOOP
    SELECT o INTO opening FROM jsonb_array_elements(fin->'openingBalances') o WHERE o->>'fundId' = fund
      AND coalesce(o->>'asOfDate', o->>'effectiveDate') <= p_day::text ORDER BY coalesce(o->>'asOfDate', o->>'effectiveDate') DESC LIMIT 1;
    SELECT c INTO chk FROM jsonb_array_elements(fin->'reconciliationChecks') c
     WHERE c->>'fundId' = fund AND c->>'asOfDate' = p_day::text ORDER BY c->>'checkedAt' DESC LIMIT 1;
    SELECT coalesce(sum((t->>'amount')::numeric * CASE
      WHEN t->>'txType' = 'fund_transfer' AND t->>'fromFundId' = fund THEN -1
      WHEN t->>'txType' = 'fund_transfer' AND t->>'toFundId' = fund THEN 1
      WHEN t->>'fundId' IS DISTINCT FROM fund THEN 0
      WHEN t->>'txType' IN ('customer_payment', 'balance_adjustment') THEN 1
      WHEN t->>'txType' = 'legacy_payment' AND t->>'legacyStatus' = 'reconciled' THEN 1
      WHEN t->>'txType' IN ('customer_refund', 'supplier_payment') THEN -1 ELSE 0 END), 0)
      INTO movement FROM jsonb_array_elements(fin->'transactions') t WHERE coalesce(t->>'status', 'posted') <> 'voided'
      AND t->>'receivedDate' BETWEEN coalesce(opening->>'asOfDate', opening->>'effectiveDate', '0001-01-01') AND p_day::text;
    balance := coalesce((opening->>'amount')::numeric, 0) + movement;
    difference := (chk->>'actualBalance')::numeric - balance;
    SELECT EXISTS(SELECT 1 FROM jsonb_array_elements(txs) t WHERE fund IN (t->>'fundId', t->>'fromFundId', t->>'toFundId')) INTO active_today;
    IF (active_today AND chk IS NULL) OR coalesce(difference, 0) <> 0 THEN blockers := blockers + 1; END IF;
    funds := funds || jsonb_build_array(jsonb_build_object('fund', fund, 'balance', balance, 'actual', chk->'actualBalance', 'difference', difference, 'active', active_today));
  END LOOP;
  report := jsonb_build_object('day', p_day, 'funds', funds, 'openShifts', shift_count, 'pendingLegacy', legacy_count,
     'blockers', blockers + shift_count + legacy_count, 'ledgerVersion', fin->'ledgerVersion', 'transactions', txs);
  IF p_expected IS NULL THEN RETURN jsonb_build_object('ok', true, 'closed', false, 'report', report); END IF;
  IF report IS DISTINCT FROM p_expected THEN RETURN jsonb_build_object('ok', false, 'error', 'Dữ liệu vừa thay đổi. Hãy tải lại để kiểm tra.'); END IF;
  IF (report->>'blockers')::int > 0 THEN RETURN jsonb_build_object('ok', false, 'error', 'Còn ca, số dư hoặc chứng từ chưa đối chiếu.'); END IF;
  INSERT INTO public.pms_daily_closes(business_day, closed_by, report) VALUES (p_day, coalesce(actor->>'staffName', actor->>'username'), report) RETURNING * INTO saved;
  RETURN jsonb_build_object('ok', true, 'closed', true, 'report', saved.report, 'closedBy', saved.closed_by, 'closedAt', saved.closed_at);
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
