-- Dongvan PMS v1.9.1. Apply after the supplied v1.9.0 schema.
BEGIN;

CREATE OR REPLACE FUNCTION public._pms_require_session(
  p_session_token TEXT DEFAULT NULL,
  p_permission TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_clean_tok TEXT := BTRIM(COALESCE(p_session_token, ''));
  v_hash TEXT;
  v_id TEXT;
  v_username TEXT;
  v_staff_name TEXT;
  v_role TEXT;
  v_active BOOLEAN;
BEGIN
  IF v_clean_tok <> '' THEN
    v_hash := encode(digest(convert_to(v_clean_tok, 'UTF8'), 'sha256'), 'hex');
    SELECT a.id, a.username, a.staff_name, a.role, a.active
      INTO v_id, v_username, v_staff_name, v_role, v_active
      FROM public.pms_staff_sessions s
      JOIN public.pms_staff_accounts a ON a.id = s.account_id
     WHERE s.token_hash = v_hash
       AND s.expires_at > now()
     LIMIT 1;

    IF NOT FOUND OR NOT v_active THEN
      RAISE EXCEPTION 'AUTH_REQUIRED';
    END IF;

    IF p_permission IS NOT NULL AND NOT public._pms_role_has_permission(v_role, p_permission) THEN
      RAISE EXCEPTION 'FORBIDDEN';
    END IF;

    RETURN jsonb_build_object(
      'id', v_id,
      'username', v_username,
      'staffName', v_staff_name,
      'role', v_role
    );
  END IF;

  -- Backward-compatible legacy Supabase Auth JWT (never granted super_admin account management!)
  IF auth.uid() IS NOT NULL AND auth.jwt()->'app_metadata'->>'pms_role' = 'manager' THEN
    IF p_permission IS NOT NULL AND NOT public._pms_role_has_permission('manager', p_permission) THEN
      RAISE EXCEPTION 'FORBIDDEN';
    END IF;
    RETURN jsonb_build_object(
      'id', auth.uid()::TEXT,
      'username', COALESCE(auth.email(), 'authenticated'),
      'staffName', 'Quản lý',
      'role', 'manager'
    );
  END IF;

  RAISE EXCEPTION 'AUTH_REQUIRED';
END;
$$;

CREATE OR REPLACE FUNCTION public._pms_next_voucher_code(
  p_finance JSONB,
  p_tx_type TEXT,
  p_date_iso TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_prefix TEXT := 'PT';
  v_ym TEXT;
  v_seq INTEGER := GREATEST(0, COALESCE((p_finance->>'voucherSeq')::INTEGER, 0));
  v_code TEXT;
  v_exists BOOLEAN := TRUE;
BEGIN
  CASE p_tx_type
    WHEN 'customer_payment' THEN v_prefix := 'PT';
    WHEN 'customer_refund' THEN v_prefix := 'HT';
    WHEN 'supplier_payment' THEN v_prefix := 'PC';
    WHEN 'fund_transfer' THEN v_prefix := 'CQ';
    WHEN 'balance_adjustment' THEN v_prefix := 'DC';
    WHEN 'legacy_payment' THEN v_prefix := 'LT';
    WHEN 'legacy_opening' THEN v_prefix := 'LT';
    ELSE v_prefix := 'PT';
  END CASE;

  IF p_date_iso ~ '^[0-9]{4}-[0-9]{2}' THEN
    v_ym := REPLACE(SUBSTRING(p_date_iso FROM 1 FOR 7), '-', '');
  ELSE
    v_ym := to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYYMM');
  END IF;

  WHILE v_exists LOOP
    v_seq := v_seq + 1;
    v_code := v_prefix || '-' || v_ym || '-' || LPAD(v_seq::TEXT, GREATEST(4, length(v_seq::text)), '0');
    SELECT EXISTS(
      SELECT 1
        FROM jsonb_array_elements(COALESCE(p_finance->'transactions', '[]'::jsonb)) AS t
       WHERE t->>'voucherNo' = v_code OR t->>'voucherCode' = v_code
    ) INTO v_exists;
  END LOOP;

  RETURN jsonb_build_object('voucherCode', v_code, 'voucherSeq', v_seq);
END;
$$;

CREATE OR REPLACE FUNCTION public._pms_booking_payable(b JSONB)
RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN b->>'status' = 'cancelled' THEN CASE WHEN b->>'depositDisposition' = 'retained'
      THEN COALESCE((b->>'retainedDepositAmount')::numeric, 0) ELSE 0 END
    WHEN b->>'roomAmount' IS NOT NULL THEN GREATEST(0, (b->>'roomAmount')::numeric
      + COALESCE((SELECT sum((x->>'amount')::numeric) FROM jsonb_array_elements(COALESCE(b->'services', '[]')) x), 0)
      + COALESCE((SELECT sum((x->>'amount')::numeric) FROM jsonb_array_elements(COALESCE(b->'adjustments', '[]')) x), 0))
    ELSE GREATEST(0, COALESCE((b->>'totalAmount')::numeric, 0)) END;
$$;

CREATE OR REPLACE FUNCTION public._pms_invoice_total(inv JSONB)
RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(inv->'lines') = 'array' AND jsonb_array_length(inv->'lines') > 0
    THEN (SELECT sum((line->>'amount')::numeric) FROM jsonb_array_elements(inv->'lines') line)
    ELSE (inv->>'totalAmount')::numeric END;
$$;

CREATE OR REPLACE FUNCTION public._pms_sync_booking_paid_from_ledger(
  p_booking_id TEXT,
  p_group_code TEXT,
  p_finance JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_net NUMERIC := 0;
  v_booking RECORD;
  v_rem NUMERIC;
  v_alloc NUMERIC;
  v_total NUMERIC;
BEGIN
  IF p_group_code IS NOT NULL AND BTRIM(p_group_code) <> '' THEN
    SELECT COALESCE(SUM(
      CASE
        WHEN t->>'txType' IN ('customer_payment', 'legacy_payment', 'legacy_opening') THEN COALESCE((t->>'amount')::NUMERIC, 0)
        WHEN t->>'txType' = 'customer_refund' THEN -COALESCE((t->>'amount')::NUMERIC, 0)
        ELSE 0
      END
    ), 0)
      INTO v_net
      FROM jsonb_array_elements(COALESCE(p_finance->'transactions', '[]'::jsonb)) AS t
     WHERE (LOWER(BTRIM(COALESCE(t->>'groupCode', ''))) = LOWER(BTRIM(p_group_code)) OR t->>'bookingId' IN (SELECT id FROM public.pms_bookings WHERE LOWER(BTRIM(COALESCE(NULLIF(payload->>'bookingCode', ''), payload->>'groupCode', ''))) = LOWER(BTRIM(p_group_code))))
       AND COALESCE(t->>'status', 'posted') <> 'voided';

    v_rem := GREATEST(0, ROUND(v_net));
    FOR v_booking IN
      SELECT id, payload FROM public.pms_bookings
       WHERE LOWER(BTRIM(COALESCE(NULLIF(payload->>'bookingCode', ''), payload->>'groupCode', ''))) = LOWER(BTRIM(p_group_code))
       ORDER BY checkin ASC, room_id ASC, id ASC
    LOOP
      v_total := public._pms_booking_payable(v_booking.payload);
      v_alloc := LEAST(v_rem, v_total);
      v_rem := GREATEST(0, v_rem - v_alloc);
      UPDATE public.pms_bookings
         SET revision = revision + 1, payload = jsonb_set(
               jsonb_set(payload || jsonb_build_object('revision', revision + 1), '{paidAmount}', to_jsonb(ROUND(v_alloc)::BIGINT), true),
               '{ledgerManaged}', 'true'::jsonb, true
             ),
             updated_at = now()
       WHERE id = v_booking.id;
    END LOOP;
  ELSIF p_booking_id IS NOT NULL AND BTRIM(p_booking_id) <> '' THEN
    SELECT COALESCE(SUM(
      CASE
        WHEN t->>'txType' IN ('customer_payment', 'legacy_payment', 'legacy_opening') THEN COALESCE((t->>'amount')::NUMERIC, 0)
        WHEN t->>'txType' = 'customer_refund' THEN -COALESCE((t->>'amount')::NUMERIC, 0)
        ELSE 0
      END
    ), 0)
      INTO v_net
      FROM jsonb_array_elements(COALESCE(p_finance->'transactions', '[]'::jsonb)) AS t
     WHERE t->>'bookingId' = p_booking_id
       AND COALESCE(t->>'status', 'posted') <> 'voided';

    UPDATE public.pms_bookings
       SET revision = revision + 1, payload = jsonb_set(
             jsonb_set(payload || jsonb_build_object('revision', revision + 1), '{paidAmount}', to_jsonb(GREATEST(0, ROUND(v_net))::BIGINT), true),
             '{ledgerManaged}', 'true'::jsonb, true
           ),
           updated_at = now()
     WHERE id = p_booking_id;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_get_state(p_session_token TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_session JSONB;
  v_role TEXT;
  v_ver INTEGER;
  v_bookings JSONB := '[]'::jsonb;
  v_audits JSONB := '[]'::jsonb;
  v_backups JSONB := '[]'::jsonb;
  v_has_rb BOOLEAN := FALSE;
  v_costs JSONB := NULL;
  v_finance_raw JSONB := NULL;
  v_finance JSONB := NULL;
  v_hk JSONB := '[]'::jsonb;
  v_issues JSONB := '[]'::jsonb;
  v_accounts JSONB := '[]'::jsonb;
BEGIN
  v_session := public._pms_require_session(p_session_token, NULL);
  v_role := v_session->>'role';

  PERFORM pg_advisory_xact_lock_shared(72839104);
  SELECT COALESCE((value->>'version')::INTEGER, 0) INTO v_ver
    FROM public.pms_meta WHERE key = 'store_version';

  IF public._pms_role_has_permission(v_role, 'bookings:read') THEN
    v_bookings := public._pms_current_bookings_json();

    SELECT COALESCE(jsonb_agg(payload ORDER BY seq DESC), '[]'::jsonb) INTO v_audits
      FROM (SELECT seq, payload FROM public.pms_audit_logs ORDER BY seq DESC LIMIT 300) a;

    SELECT COALESCE(jsonb_agg(payload ORDER BY seq DESC), '[]'::jsonb) INTO v_backups
      FROM (SELECT seq, payload FROM public.pms_auto_backups ORDER BY seq DESC LIMIT 30) b;

    SELECT EXISTS(SELECT 1 FROM public.pms_meta WHERE key = 'rollback_snapshot') INTO v_has_rb;
  END IF;

  IF public._pms_role_has_permission(v_role, 'costs:read') THEN
    SELECT value INTO v_costs FROM public.pms_meta WHERE key = 'operating_costs_v1';
  END IF;

  -- Authoritative server-side role-filtered financeState (NULL for housekeeping; counter-filtered for reception; full for manager/super_admin)
  v_finance_raw := public._pms_read_finance_state();
  v_finance := public._pms_filter_finance_for_role(
    v_finance_raw,
    v_role,
    COALESCE(v_session->>'username', ''),
    COALESCE(v_session->>'staffName', '')
  );

  SELECT COALESCE(value->'tasks', '[]'::jsonb) INTO v_hk
    FROM public.pms_meta WHERE key = 'housekeeping_v1';

  SELECT COALESCE(value->'issues', '[]'::jsonb) INTO v_issues
    FROM public.pms_meta WHERE key = 'issues_v1';

  IF public._pms_role_has_permission(v_role, 'accounts:manage') THEN
    v_accounts := public._pms_accounts_public_json(FALSE);
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'storeVersion', COALESCE(v_ver, 0),
    'bookings', COALESCE(v_bookings, '[]'::jsonb),
    'auditLogs', COALESCE(v_audits, '[]'::jsonb),
    'autoBackups', COALESCE(v_backups, '[]'::jsonb),
    'hasRollbackBackup', COALESCE(v_has_rb, FALSE),
    'operatingCosts', v_costs,
    'financeState', v_finance,
    'financeLoaded', true,
    'housekeepingTasks', COALESCE(v_hk, '[]'::jsonb),
    'maintenanceIssues', COALESCE(v_issues, '[]'::jsonb),
    'accounts', COALESCE(v_accounts, '[]'::jsonb),
    'user', v_session,
    'serverTime', now()
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_save_meta(
  p_key TEXT,
  p_value JSONB,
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
  v_now TIMESTAMPTZ := now();
BEGIN
  v_session := public._pms_require_session(p_session_token, NULL);
  v_role := v_session->>'role';

  IF p_key = 'operating_costs_v1' THEN
    IF NOT public._pms_role_has_permission(v_role, 'costs:write') THEN
      RAISE EXCEPTION 'FORBIDDEN';
    END IF;
  ELSIF p_key = 'housekeeping_v1' THEN
    IF NOT (public._pms_role_has_permission(v_role, 'housekeeping:create') OR public._pms_role_has_permission(v_role, 'housekeeping:execute')) THEN
      RAISE EXCEPTION 'FORBIDDEN';
    END IF;
  ELSIF p_key = 'issues_v1' THEN
    IF NOT (public._pms_role_has_permission(v_role, 'issues:create') OR public._pms_role_has_permission(v_role, 'issues:manage')) THEN
      RAISE EXCEPTION 'FORBIDDEN';
    END IF;
  ELSE
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;

  PERFORM pg_advisory_xact_lock(72839104);
  INSERT INTO public.pms_meta (key, value, updated_at)
  VALUES (p_key, COALESCE(p_value, '{}'::jsonb), v_now)
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = v_now;

  RETURN jsonb_build_object('ok', true, 'key', p_key, 'updatedAt', v_now);
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_rollback_last(
  p_actor_name TEXT DEFAULT '',
  p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_rb_obj JSONB;
  v_rb_bookings JSONB;
  v_res JSONB;
BEGIN
  PERFORM public._pms_require_session(p_session_token, 'admin:restore');
  PERFORM pg_advisory_xact_lock(72839104);
  SELECT value INTO v_rb_obj FROM public.pms_meta WHERE key = 'rollback_snapshot';
  v_rb_bookings := CASE WHEN v_rb_obj IS NOT NULL THEN v_rb_obj->'bookings' ELSE NULL END;
  IF v_rb_bookings IS NULL OR jsonb_typeof(v_rb_bookings) <> 'array' THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'NO_BACKUP', 'error', 'Chưa có bản dự phòng gần nhất để hoàn tác.');
  END IF;
  IF v_rb_obj ? 'financeState' OR v_rb_obj ? 'operatingCosts' OR v_rb_obj ? 'housekeepingTasks' OR v_rb_obj ? 'maintenanceIssues' THEN
    RETURN public.pms_restore_full_backup(v_rb_obj, p_actor_name, p_session_token);
  END IF;
  v_res := public.pms_replace_all(v_rb_bookings, 'ROLLBACK', 'Hoàn tác dữ liệu về bản dự phòng (' || jsonb_array_length(v_rb_bookings) || ' lượt đặt phòng).', p_actor_name, p_session_token);
  RETURN v_res;
END;
$$;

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
  v_method TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'paymentMethod'), ''), CASE WHEN v_fund_id = 'bank_main' THEN 'bank_transfer' ELSE 'cash' END);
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

  v_session := public._pms_require_session(p_session_token, v_req_perm);
  v_role := v_session->>'role';
  v_actor := COALESCE(NULLIF(BTRIM(p_payload->>'recordedBy'), ''), v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  v_fin := public._pms_read_finance_state();

  -- 1. Idempotency check FIRST (prevents duplicate vouchers on network retry / reload!)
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
    -- A single OTA reservation may also carry a bookingCode.
    IF v_entity_type <> 'group' THEN v_group_code := ''; END IF;
    IF EXISTS (
      SELECT 1 FROM public.pms_bookings b
      WHERE ((v_group_code = '' AND b.id = v_booking_id) OR (v_group_code <> '' AND LOWER(BTRIM(COALESCE(NULLIF(b.payload->>'bookingCode', ''), b.payload->>'groupCode', ''))) = LOWER(v_group_code)))
        AND COALESCE((b.payload->>'paidAmount')::numeric, 0) > 0
        AND NOT COALESCE((b.payload->>'ledgerManaged')::boolean, false)
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_fin->'transactions') t
              WHERE t->>'bookingId' = b.id AND t->>'txType' IN ('customer_payment','legacy_payment','legacy_opening'))
    ) THEN
      RETURN jsonb_build_object('ok', false, 'status', 409, 'code','LEGACY_RECONCILIATION_REQUIRED',
        'error','Đơn có tiền đã thu từ trước. Quản lý cần dùng Chuyển tiếp đơn cũ trước khi thu hoặc hoàn thêm.');
    END IF;
    IF v_group_code <> '' THEN
      SELECT COALESCE(SUM(
        public._pms_booking_payable(payload)
      ), 0)::BIGINT
        INTO v_total_due
        FROM public.pms_bookings
       WHERE LOWER(BTRIM(COALESCE(NULLIF(payload->>'bookingCode', ''), payload->>'groupCode', ''))) = LOWER(v_group_code);
      IF v_total_due = 0 AND NOT EXISTS(SELECT 1 FROM public.pms_bookings WHERE LOWER(BTRIM(COALESCE(NULLIF(payload->>'bookingCode', ''), payload->>'groupCode', ''))) = LOWER(v_group_code)) THEN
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
       WHERE (LOWER(BTRIM(COALESCE(t->>'groupCode', ''))) = LOWER(BTRIM(v_group_code)) OR t->>'bookingId' IN (SELECT id FROM public.pms_bookings WHERE LOWER(BTRIM(COALESCE(NULLIF(payload->>'bookingCode', ''), payload->>'groupCode', ''))) = LOWER(BTRIM(v_group_code))))
         AND COALESCE(t->>'status', 'posted') <> 'voided';
    ELSIF v_booking_id <> '' THEN
      SELECT public._pms_booking_payable(payload)::BIGINT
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
    IF COALESCE(p_payload->>'expectedRemaining',p_payload->>'expectedBalance','') <> '' THEN
      v_exp_rem := ROUND(COALESCE(p_payload->>'expectedRemaining',p_payload->>'expectedBalance')::NUMERIC)::BIGINT;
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
    'receivedDate', v_date_iso,
    'recordedAt', v_now_txt,
    'recordedBy', v_actor,
    'approvedBy', CASE WHEN v_tx_type IN ('customer_refund', 'balance_adjustment') THEN v_actor ELSE COALESCE(p_payload->>'approvedBy', '') END,
    'refundCategory', COALESCE(p_payload->>'refundCategory', ''),
    'note', COALESCE(p_payload->>'note', ''),
    'referenceNo', COALESCE(p_payload->>'referenceNo', ''),
    'shiftId', v_shift_id,
    'idempotencyKey', COALESCE(v_idem, ''),
    'status', 'posted',
    'reconciled', (v_fund_id <> 'unassigned_legacy'),
    'needsReconciliation', (v_fund_id = 'unassigned_legacy')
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
  v_eff_date TEXT := COALESCE(NULLIF(BTRIM(COALESCE(p_payload->>'asOfDate',p_payload->>'effectiveDate')), ''), to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD'));
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_entry JSONB;
  v_others JSONB;
  v_saved JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'finance:opening_balance');
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  IF v_fund_id NOT IN ('cash_frontdesk', 'bank_main') THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_FUND', 'error', 'Quỹ không hợp lệ.');
  END IF;

  v_fin := public._pms_read_finance_state();
  v_entry := jsonb_build_object(
    'id', 'ob_' || v_fund_id || '_' || v_eff_date,
    'asOfDate', v_eff_date,
    'voucherRef', COALESCE(p_payload->>'voucherRef',''),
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
   WHERE o->>'fundId' <> v_fund_id OR COALESCE(o->>'asOfDate', o->>'effectiveDate','') <> v_eff_date;

  v_saved := public._pms_write_finance_state(
    jsonb_set(v_fin, '{openingBalances}', v_others || jsonb_build_array(v_entry), true),
    'FINANCE_OPENING_BALANCE',
    v_actor
  );
  RETURN jsonb_build_object('ok', true, 'openingBalance', v_entry, 'financeState', v_saved->'financeState', 'storeVersion', (v_saved->>'storeVersion')::INTEGER);
END;
$$;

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
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'NOT_FOUND', 'error', 'Không tìm thấy chứng từ cần đối soát.');
  END IF;

  v_updated := v_target || jsonb_build_object(
    'reconciled', COALESCE((p_payload->>'reconciled')::boolean,true),
    'reconciledAt', v_now_txt, 'reconciledBy', v_actor,
    'reconcileNote', COALESCE(p_payload->>'reconcileNote',v_target->>'reconcileNote','')
  );
  IF v_target->>'txType' = 'legacy_payment' THEN
    v_mode := COALESCE(p_payload->>'legacyResolution',CASE p_payload->>'reconciliationMode'
      WHEN 'included_in_opening_balance' THEN 'included_in_opening' WHEN 'assign_fund_additional' THEN 'record_to_fund' END);
    IF v_mode IS NULL OR v_mode NOT IN ('included_in_opening','record_to_fund')
      OR btrim(COALESCE(p_payload->>'reconcileEvidence',p_payload->>'reconciliationBasis','')) = '' THEN
      RETURN jsonb_build_object('ok',false,'status',400,'error','Cần chọn cách xử lý và nhập căn cứ đối soát.');
    END IF;
    IF v_mode = 'record_to_fund' AND (COALESCE(p_payload->>'fundId','') NOT IN ('cash_frontdesk','bank_main')
      OR COALESCE(p_payload->>'receivedDate','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$') THEN
      RETURN jsonb_build_object('ok',false,'status',400,'error','Thiếu ngày hoặc quỹ thực nhận.');
    END IF;
    v_updated := v_updated || jsonb_build_object(
      'legacyResolution',v_mode,'legacyStatus',CASE WHEN v_mode = 'included_in_opening' THEN 'reconciled_in_opening' ELSE 'reconciled' END,
      'fundId',CASE WHEN v_mode = 'included_in_opening' THEN 'unassigned_legacy' ELSE v_fund_id END,
      'receivedDate',CASE WHEN v_mode = 'included_in_opening' THEN NULL ELSE p_payload->>'receivedDate' END,
      'reconcileEvidence',COALESCE(p_payload->>'reconcileEvidence',p_payload->>'reconciliationBasis'),
      'reconciled',true,'needsReconciliation',false
    );
  END IF;

  SELECT COALESCE(jsonb_agg(CASE WHEN t->>'id' = p_tx_id THEN v_updated ELSE t END), '[]'::jsonb)
    INTO v_next_txs
    FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t;

  v_saved := public._pms_write_finance_state(jsonb_set(v_fin, '{transactions}', v_next_txs, true), 'FINANCE_RECONCILE', v_actor);
  RETURN jsonb_build_object('ok', true, 'transaction', v_updated, 'financeState', v_saved->'financeState', 'storeVersion', (v_saved->>'storeVersion')::INTEGER);
END;
$$;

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
  v_date TEXT := COALESCE(NULLIF(p_payload->>'asOfDate',''),to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh','YYYY-MM-DD'));
  v_open_date TEXT;
  v_open numeric;
  v_change numeric;
  v_book numeric;
  v_actual numeric := ROUND((p_payload->>'actualBalance')::numeric);
  v_check JSONB;
  v_saved JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'finance:reconcile');
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  IF v_fund_id NOT IN ('cash_frontdesk', 'bank_main') THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_FUND', 'error', 'Quỹ đối chiếu không hợp lệ.');
  END IF;

  v_fin := public._pms_read_finance_state();
  IF v_actual IS NULL THEN RETURN jsonb_build_object('ok',false,'status',400,'error','Thiếu số thực kiểm.'); END IF;
  SELECT COALESCE(o->>'asOfDate',o->>'effectiveDate'), (o->>'amount')::numeric INTO v_open_date,v_open
    FROM jsonb_array_elements(v_fin->'openingBalances') o
    WHERE o->>'fundId'=v_fund_id AND COALESCE(o->>'asOfDate',o->>'effectiveDate') <= v_date
    ORDER BY COALESCE(o->>'asOfDate',o->>'effectiveDate') DESC LIMIT 1;
  SELECT COALESCE(sum((t->>'amount')::numeric * CASE
    WHEN t->>'txType'='fund_transfer' AND t->>'fromFundId'=v_fund_id THEN -1
    WHEN t->>'txType'='fund_transfer' AND t->>'toFundId'=v_fund_id THEN 1
    WHEN t->>'fundId'<>v_fund_id THEN 0
    WHEN t->>'txType' IN ('customer_payment','balance_adjustment') THEN 1
    WHEN t->>'txType'='legacy_payment' AND t->>'legacyStatus'='reconciled' THEN 1
    WHEN t->>'txType' IN ('customer_refund','supplier_payment') THEN -1 ELSE 0 END),0)
    INTO v_change FROM jsonb_array_elements(v_fin->'transactions') t
    WHERE COALESCE(t->>'status','posted') <> 'voided' AND COALESCE(t->>'receivedDate',left(t->>'recordedAt',10)) <= v_date
      AND (v_open_date IS NULL OR COALESCE(t->>'receivedDate',left(t->>'recordedAt',10)) >= v_open_date);
  v_book := COALESCE(v_open,0) + v_change;
  v_check := jsonb_build_object(
    'id','rchk_' || replace(gen_random_uuid()::text,'-',''), 'fundId',v_fund_id, 'asOfDate',v_date,
    'actualBalance',v_actual,'bookBalanceAtCheck',v_book,'discrepancy',v_actual-v_book,
    'checkedAt',v_now_txt,'checkedBy',v_actor,'note',COALESCE(p_payload->>'note','')
  );

  v_saved := public._pms_write_finance_state(
    jsonb_set(v_fin, '{reconciliationChecks}', jsonb_build_array(v_check) || COALESCE(v_fin->'reconciliationChecks', '[]'::jsonb), true),
    'FINANCE_RECONCILE_CHECK',
    v_actor
  );
  RETURN jsonb_build_object('ok', true, 'check', v_check, 'financeState', v_saved->'financeState', 'storeVersion', (v_saved->>'storeVersion')::INTEGER);
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_finance_migrate_legacy(
  p_dry_run BOOLEAN DEFAULT FALSE,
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
  v_rec RECORD;
  v_paid BIGINT;
  v_has_tx BOOLEAN;
  v_candidates JSONB := '[]'::jsonb;
  v_voucher JSONB;
  v_tx JSONB;
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_migrated_count INTEGER := 0;
  v_saved JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'finance:reconcile');
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  v_fin := public._pms_read_finance_state();

  FOR v_rec IN SELECT id, payload FROM public.pms_bookings ORDER BY checkin ASC, id ASC LOOP
    v_paid := ROUND(COALESCE((v_rec.payload->>'paidAmount')::NUMERIC, 0))::BIGINT;
    IF v_paid <= 0 OR COALESCE((v_rec.payload->>'ledgerManaged')::boolean, false) THEN CONTINUE; END IF;
    SELECT EXISTS(
      SELECT 1 FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
       WHERE t->>'bookingId' = v_rec.id
         AND COALESCE(t->>'status', 'posted') <> 'voided'
    ) INTO v_has_tx;
    IF v_has_tx THEN CONTINUE; END IF;

    v_candidates := v_candidates || jsonb_build_array(jsonb_build_object(
      'bookingId', v_rec.id,
      'guestName', COALESCE(v_rec.payload->>'guestName', ''),
      'roomId', COALESCE(v_rec.payload->>'roomId', ''),
      'amount', v_paid
    ));

    IF NOT COALESCE(p_dry_run, FALSE) THEN
      v_voucher := public._pms_next_voucher_code(v_fin, 'legacy_payment', COALESCE(v_rec.payload->>'checkin', ''));
      v_tx := jsonb_build_object(
        'id', 'ftx_leg_' || replace(gen_random_uuid()::TEXT, '-', ''),
        'voucherNo', v_voucher->>'voucherCode',
        'voucherCode', v_voucher->>'voucherCode',
        'txType', 'legacy_payment',
        'entityType', CASE WHEN COALESCE(NULLIF(v_rec.payload->>'bookingCode',''), v_rec.payload->>'groupCode', '') <> '' THEN 'group' ELSE 'single' END,
        'bookingId', v_rec.id,
        'groupCode', COALESCE(NULLIF(v_rec.payload->>'bookingCode',''), v_rec.payload->>'groupCode', ''),
        'guestName', COALESCE(v_rec.payload->>'guestName', ''),
        'amount', v_paid,
        'fundId', 'unassigned_legacy',
        'paymentMethod', 'legacy',
        'receivedDate', NULL,
        'recordedAt', v_now_txt,
        'recordedBy', v_actor,
        'note', 'Chuyển tiếp số đã thu từ đơn cũ (chưa xác định quỹ)',
        'status', 'posted',
        'reconciled', false,
        'needsReconciliation', true
      );
      v_fin := jsonb_set(
        jsonb_set(v_fin, '{transactions}', COALESCE(v_fin->'transactions', '[]'::jsonb) || jsonb_build_array(v_tx), true),
        '{voucherSeq}', to_jsonb((v_voucher->>'voucherSeq')::INTEGER), true
      );
      UPDATE public.pms_bookings
         SET payload = jsonb_set(payload, '{ledgerManaged}', 'true'::jsonb, true),
             updated_at = now()
       WHERE id = v_rec.id;
      v_migrated_count := v_migrated_count + 1;
    END IF;
  END LOOP;

  IF COALESCE(p_dry_run, FALSE) THEN
    RETURN jsonb_build_object('ok', true, 'dryRun', true, 'candidates', v_candidates, 'candidateCount', jsonb_array_length(v_candidates), 'financeState', v_fin);
  END IF;

  IF v_migrated_count > 0 THEN
    v_fin := jsonb_set(
      v_fin,
      '{migrationHistory}',
      jsonb_build_array(jsonb_build_object('migratedAt', v_now_txt, 'migratedBy', v_actor, 'count', v_migrated_count)) || COALESCE(v_fin->'migrationHistory', '[]'::jsonb),
      true
    );
    v_saved := public._pms_write_finance_state(v_fin, 'FINANCE_MIGRATE_LEGACY', v_actor);
    RETURN jsonb_build_object(
      'ok', true,
      'dryRun', false,
      'migratedCount', v_migrated_count,
      'financeState', v_saved->'financeState',
      'bookings', public._pms_current_bookings_json(),
      'storeVersion', (v_saved->>'storeVersion')::INTEGER
    );
  END IF;

  RETURN jsonb_build_object('ok', true, 'dryRun', false, 'migratedCount', 0, 'financeState', v_fin, 'bookings', public._pms_current_bookings_json());
END;
$$;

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
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'VALIDATION_ERROR', 'error', 'Thiếu tên nhà cung cấp.');
  END IF;

  v_fin := public._pms_read_finance_state();
  IF p_payload ? 'lines' AND jsonb_typeof(p_payload->'lines') IS DISTINCT FROM 'array' THEN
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
  v_inv := p_payload || jsonb_build_object(
    'id', v_id,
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

CREATE OR REPLACE FUNCTION public.pms_finance_delete_supplier_invoice(
  p_invoice_id TEXT,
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
  v_has_pay BOOLEAN := FALSE;
  v_next JSONB;
  v_saved JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'finance:payables_write');
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  v_fin := public._pms_read_finance_state();
  SELECT EXISTS(
    SELECT 1 FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
     WHERE COALESCE(NULLIF(t->>'invoiceId',''), t->>'supplierInvoiceId') = p_invoice_id
       AND t->>'txType' = 'supplier_payment'
       AND COALESCE(t->>'status', 'posted') <> 'voided'
  ) INTO v_has_pay;

  IF v_has_pay THEN
    RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'INVOICE_HAS_PAYMENTS', 'error', 'Không thể xóa hóa đơn đã có phiếu chi thanh toán.');
  END IF;

  SELECT COALESCE(jsonb_agg(x), '[]'::jsonb)
    INTO v_next
    FROM jsonb_array_elements(COALESCE(v_fin->'supplierInvoices', '[]'::jsonb)) AS x
   WHERE x->>'id' <> p_invoice_id;

  v_saved := public._pms_write_finance_state(jsonb_set(v_fin, '{supplierInvoices}', v_next, true), 'SUPPLIER_INVOICE_DELETE', v_actor);
  RETURN jsonb_build_object('ok', true, 'deletedId', p_invoice_id, 'financeState', v_saved->'financeState', 'storeVersion', (v_saved->>'storeVersion')::INTEGER);
END;
$$;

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

  -- 1. Idempotency check
  IF v_idem IS NOT NULL THEN
    SELECT t INTO v_dup FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t WHERE t->>'idempotencyKey' = v_idem LIMIT 1;
    IF v_dup IS NOT NULL THEN
      RETURN jsonb_build_object('ok', true, 'idempotentHit', true, 'transaction', v_dup, 'financeState', v_fin);
    END IF;
  END IF;

  -- 2. Locate invoice & compute authoritative remaining AP
  SELECT x INTO v_inv FROM jsonb_array_elements(COALESCE(v_fin->'supplierInvoices', '[]'::jsonb)) AS x WHERE x->>'id' = p_invoice_id LIMIT 1;
  IF v_inv IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'INVOICE_NOT_FOUND', 'error', 'Không tìm thấy hóa đơn nhà cung cấp.');
  END IF;

  v_total := GREATEST(0, ROUND(COALESCE(public._pms_invoice_total(v_inv), 0))::BIGINT);
  SELECT COALESCE(SUM(COALESCE((t->>'amount')::NUMERIC, 0)), 0)::BIGINT
    INTO v_paid_before
    FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
   WHERE COALESCE(NULLIF(t->>'invoiceId',''), t->>'supplierInvoiceId') = p_invoice_id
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

  -- 3. Issue PC-... voucher & link frontdesk cash shift if paid in cash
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
    'paymentMethod', COALESCE(NULLIF(p_payload->>'paymentMethod', ''), CASE WHEN v_fund_id = 'bank_main' THEN 'bank_transfer' ELSE 'cash' END),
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

CREATE OR REPLACE FUNCTION public.pms_restore_full_backup(
  p_backup JSONB,
  p_actor_name TEXT DEFAULT '',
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
  v_bookings JSONB;
  v_has_fin BOOLEAN := FALSE;
  v_has_costs BOOLEAN := FALSE;
  v_has_hk BOOLEAN := FALSE;
  v_has_iss BOOLEAN := FALSE;
  v_prev_bookings JSONB;
  v_prev_fin JSONB;
  v_prev_costs JSONB;
  v_prev_hk JSONB;
  v_prev_iss JSONB;
  v_rb_full JSONB;
  v_item JSONB;
  v_now TIMESTAMPTZ := now();
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_restored_sections JSONB := '["bookings"]'::jsonb;
  v_preserved_sections JSONB := '[]'::jsonb;
  v_next_bookings JSONB;
  v_next_fin JSONB;
  v_next_costs JSONB;
  v_next_hk JSONB;
  v_next_iss JSONB;
  v_store_ver INTEGER;
  v_snap_id TEXT;
  v_audit JSONB;
  v_summary TEXT;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'admin:restore');
  v_actor := COALESCE(NULLIF(BTRIM(p_actor_name), ''), v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  IF p_backup IS NULL OR (jsonb_typeof(p_backup) <> 'object' AND jsonb_typeof(p_backup) <> 'array') THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_IMPORT', 'error', 'Dữ liệu sao lưu không hợp lệ.');
  END IF;

  IF jsonb_typeof(p_backup) = 'array' THEN
    v_bookings := p_backup;
  ELSE
    v_bookings := p_backup->'bookings';
    v_has_fin := (p_backup ? 'financeState' AND jsonb_typeof(p_backup->'financeState') = 'object');
    v_has_costs := (p_backup ? 'operatingCosts' AND jsonb_typeof(p_backup->'operatingCosts') = 'object');
    v_has_hk := (p_backup ? 'housekeepingTasks' AND jsonb_typeof(p_backup->'housekeepingTasks') = 'array');
    v_has_iss := (p_backup ? 'maintenanceIssues' AND jsonb_typeof(p_backup->'maintenanceIssues') = 'array');
  END IF;

  IF v_bookings IS NULL OR jsonb_typeof(v_bookings) <> 'array' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_IMPORT', 'error', 'Danh sách đặt phòng trong file sao lưu không hợp lệ.');
  END IF;

  IF jsonb_typeof(p_backup) = 'object' THEN
    IF COALESCE((p_backup->>'version')::int, 1) >= 5 AND NOT v_has_fin THEN
      RETURN jsonb_build_object('ok', false, 'status',400,'code','INVALID_FINANCE','error','Bản sao lưu v5 thiếu sổ tài chính.');
    END IF;
    IF p_backup ? 'financeState' AND (NOT v_has_fin OR jsonb_typeof(p_backup->'financeState'->'transactions') IS DISTINCT FROM 'array'
      OR EXISTS (SELECT 1 FROM unnest(ARRAY['openingBalances','reconciliationChecks','supplierInvoices','cashShifts','syncLogs','migrationHistory']) k
        WHERE ((p_backup->'financeState') ? k OR COALESCE((p_backup->>'version')::int,1) >= 5)
          AND jsonb_typeof(p_backup->'financeState'->k) IS DISTINCT FROM 'array')) THEN
      RETURN jsonb_build_object('ok', false, 'status',400,'code','INVALID_FINANCE','error','Cấu trúc sổ tài chính không hợp lệ.');
    END IF;
    IF v_has_fin AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_backup->'financeState'->'transactions') t
       GROUP BY t->>'id' HAVING COALESCE(BTRIM(t->>'id'),'') = '' OR count(*) > 1) THEN
      RETURN jsonb_build_object('ok',false,'status',400,'code','INVALID_FINANCE','error','Phiếu tài chính trùng hoặc thiếu mã.');
    END IF;
  END IF;
  -- 1. Capture FULL pre-restore rollback snapshot inside same transaction
  v_prev_bookings := public._pms_current_bookings_json();
  v_prev_fin := public._pms_read_finance_state();
  SELECT value INTO v_prev_costs FROM public.pms_meta WHERE key = 'operating_costs_v1';
  SELECT COALESCE(value->'tasks', '[]'::jsonb) INTO v_prev_hk FROM public.pms_meta WHERE key = 'housekeeping_v1';
  SELECT COALESCE(value->'issues', '[]'::jsonb) INTO v_prev_iss FROM public.pms_meta WHERE key = 'issues_v1';

  v_rb_full := jsonb_build_object(
    'savedAt', v_now_txt,
    'bookings', v_prev_bookings,
    'financeState', v_prev_fin,
    'operatingCosts', v_prev_costs,
    'housekeepingTasks', COALESCE(v_prev_hk, '[]'::jsonb),
    'maintenanceIssues', COALESCE(v_prev_iss, '[]'::jsonb)
  );
  INSERT INTO public.pms_meta (key, value, updated_at)
  VALUES ('rollback_snapshot', v_rb_full, v_now)
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = v_now;

  -- 2. Replace bookings atomically
  DELETE FROM public.pms_bookings WHERE id IS NOT NULL;
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_bookings) LOOP
    INSERT INTO public.pms_bookings (id, room_id, checkin, checkout, revision, idempotency_key, payload, updated_at, updated_by)
    VALUES (
      v_item->>'id',
      v_item->>'roomId',
      v_item->>'checkin',
      v_item->>'checkout',
      COALESCE((v_item->>'revision')::INTEGER, 1),
      NULLIF(BTRIM(COALESCE(v_item->>'idempotencyKey', '')), ''),
      v_item,
      v_now,
      v_actor
    );
  END LOOP;

  -- 3. Restore financeState ONLY if explicitly present (legacy v3 missing financeState => PRESERVED!)
  IF v_has_fin THEN
    INSERT INTO public.pms_meta (key, value, updated_at)
    VALUES (
      'finance_ledger_v1',
      p_backup->'financeState' || jsonb_build_object('updatedAt',v_now_txt,'ledgerVersion',GREATEST(COALESCE((p_backup->'financeState'->>'ledgerVersion')::int,0), (v_prev_fin->>'ledgerVersion')::int) + 1),
      v_now
    )
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = v_now;
    v_restored_sections := v_restored_sections || '["financeState"]'::jsonb;
  ELSE
    v_preserved_sections := v_preserved_sections || '["financeState"]'::jsonb;
  END IF;

  -- 4. Restore operatingCosts ONLY if explicitly present
  IF v_has_costs THEN
    INSERT INTO public.pms_meta (key, value, updated_at)
    VALUES ('operating_costs_v1', jsonb_set(p_backup->'operatingCosts', '{updatedAt}', to_jsonb(v_now_txt), true), v_now)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = v_now;
    v_restored_sections := v_restored_sections || '["operatingCosts"]'::jsonb;
  ELSE
    v_preserved_sections := v_preserved_sections || '["operatingCosts"]'::jsonb;
  END IF;

  -- 5. Restore housekeeping & maintenanceIssues ONLY if explicitly present
  IF v_has_hk THEN
    INSERT INTO public.pms_meta (key, value, updated_at)
    VALUES ('housekeeping_v1', jsonb_build_object('tasks', p_backup->'housekeepingTasks', 'updatedAt', v_now_txt), v_now)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = v_now;
    v_restored_sections := v_restored_sections || '["housekeepingTasks"]'::jsonb;
  ELSE
    v_preserved_sections := v_preserved_sections || '["housekeepingTasks"]'::jsonb;
  END IF;

  IF v_has_iss THEN
    INSERT INTO public.pms_meta (key, value, updated_at)
    VALUES ('issues_v1', jsonb_build_object('issues', p_backup->'maintenanceIssues', 'updatedAt', v_now_txt), v_now)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = v_now;
    v_restored_sections := v_restored_sections || '["maintenanceIssues"]'::jsonb;
  ELSE
    v_preserved_sections := v_preserved_sections || '["maintenanceIssues"]'::jsonb;
  END IF;

  -- 6. Read back persisted state inside same transaction
  v_next_bookings := public._pms_current_bookings_json();
  v_next_fin := public._pms_read_finance_state();
  SELECT value INTO v_next_costs FROM public.pms_meta WHERE key = 'operating_costs_v1';
  SELECT COALESCE(value->'tasks', '[]'::jsonb) INTO v_next_hk FROM public.pms_meta WHERE key = 'housekeeping_v1';
  SELECT COALESCE(value->'issues', '[]'::jsonb) INTO v_next_iss FROM public.pms_meta WHERE key = 'issues_v1';

  IF NOT v_has_fin AND v_next_fin IS DISTINCT FROM v_prev_fin THEN
    RAISE EXCEPTION 'RESTORE_PRESERVED_FINANCE_MISMATCH';
  END IF;
  IF v_has_fin AND EXISTS (
    SELECT 1 FROM unnest(ARRAY['transactions','openingBalances','reconciliationChecks','supplierInvoices','cashShifts','syncLogs','migrationHistory']) k
    WHERE v_next_fin->k IS DISTINCT FROM COALESCE(p_backup->'financeState'->k,'[]'::jsonb)
  ) THEN
    RAISE EXCEPTION 'RESTORE_FINANCE_MISMATCH';
  END IF;
  v_summary := 'Khôi phục dữ liệu (' || jsonb_array_length(v_next_bookings) || ' đơn' ||
    CASE WHEN v_has_fin THEN ', ' || jsonb_array_length(COALESCE(v_next_fin->'transactions', '[]'::jsonb)) || ' chứng từ tài chính' ELSE ' — giữ nguyên sổ tài chính hiện có' END ||
    ').';
  v_store_ver := public._pms_bump_version('RESTORE', '', '', v_actor);

  v_snap_id := 'snap_' || replace(gen_random_uuid()::TEXT, '-', '');
  INSERT INTO public.pms_auto_backups (id, ts, action, summary, count, payload)
  VALUES (
    v_snap_id,
    v_now,
    'RESTORE',
    v_summary,
    jsonb_array_length(v_next_bookings),
    jsonb_build_object('id', v_snap_id, 'ts', v_now_txt, 'action', 'RESTORE', 'summary', v_summary, 'count', jsonb_array_length(v_next_bookings), 'bookings', v_next_bookings)
  );

  v_audit := public._pms_append_audit(jsonb_build_object(
    'action', 'RESTORE',
    'actor', v_actor,
    'snapshotId', v_snap_id,
    'restoredSections', v_restored_sections,
    'preservedSections', v_preserved_sections,
    'summary', v_summary
  ));

  RETURN jsonb_build_object(
    'ok', true,
    'bookings', v_next_bookings,
    'financeState', v_next_fin,
    'operatingCosts', v_next_costs,
    'housekeepingTasks', COALESCE(v_next_hk, '[]'::jsonb),
    'maintenanceIssues', COALESCE(v_next_iss, '[]'::jsonb),
    'restoredSections', v_restored_sections,
    'preservedSections', v_preserved_sections,
    'snapshotId', v_snap_id,
    'auditEntry', v_audit,
    'storeVersion', v_store_ver
  );
END;
$$;
REVOKE ALL ON TABLE public.pms_bookings, public.pms_auto_backups, public.pms_audit_logs, public.pms_meta FROM PUBLIC, anon, authenticated;
DROP POLICY IF EXISTS "pms_meta_auth_only" ON public.pms_meta;
DROP POLICY IF EXISTS "pms_meta_version_signal" ON public.pms_meta;
CREATE POLICY "pms_meta_version_signal" ON public.pms_meta FOR SELECT TO authenticated
  USING (key = 'store_version' AND auth.jwt()->'app_metadata'->>'pms_role' = 'manager');
GRANT SELECT ON public.pms_meta TO authenticated;

REVOKE ALL ON FUNCTION public._pms_booking_payable(JSONB), public._pms_invoice_total(JSONB) FROM PUBLIC, anon, authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
