-- ============================================================================
-- Dongvan Ville du H'mong Hotel PMS — v2.6.0 Migration
-- Deposit Waitlist Holds (Nhiều đoàn chờ cọc trên cùng ô ngày trống + Chốt 1 chạm)
-- 100% idempotent — safe to run on any v2.0.0–v2.5.0 Supabase database.
-- ============================================================================

-- 1. Extend pms_save_meta to allow 'deposit_holds_v1' under bookings:write RBAC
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
  ELSIF p_key = 'deposit_holds_v1' THEN
    IF NOT public._pms_role_has_permission(v_role, 'bookings:write') THEN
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

-- 2. Extend pms_get_state to include role-filtered depositHolds (empty [] for housekeeping)
--    Preserves all v2.0.0–v2.5.0 fields (enterpriseGlState, financeState, etc.);
--    pms_control_get_state delegates to pms_get_state automatically.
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
  v_holds JSONB := '[]'::jsonb;
  v_audits JSONB := '[]'::jsonb;
  v_backups JSONB := '[]'::jsonb;
  v_has_rb BOOLEAN := FALSE;
  v_costs JSONB := NULL;
  v_finance_raw JSONB := NULL;
  v_finance JSONB := NULL;
  v_gl JSONB := NULL;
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

    SELECT COALESCE(value->'holds', '[]'::jsonb) INTO v_holds
      FROM public.pms_meta WHERE key = 'deposit_holds_v1';

    SELECT COALESCE(jsonb_agg(payload ORDER BY seq DESC), '[]'::jsonb) INTO v_audits
      FROM (SELECT seq, payload FROM public.pms_audit_logs ORDER BY seq DESC LIMIT 300) a;

    SELECT COALESCE(jsonb_agg(payload ORDER BY seq DESC), '[]'::jsonb) INTO v_backups
      FROM (SELECT seq, payload FROM public.pms_auto_backups ORDER BY seq DESC LIMIT 30) b;

    SELECT EXISTS(SELECT 1 FROM public.pms_meta WHERE key = 'rollback_snapshot') INTO v_has_rb;
  END IF;

  IF public._pms_role_has_permission(v_role, 'costs:read') THEN
    SELECT value INTO v_costs FROM public.pms_meta WHERE key = 'operating_costs_v1';
  END IF;

  IF public._pms_role_has_permission(v_role, 'reports:management') THEN
    v_gl := public._pms_read_enterprise_gl();
  END IF;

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
    'depositHolds', COALESCE(v_holds, '[]'::jsonb),
    'auditLogs', COALESCE(v_audits, '[]'::jsonb),
    'autoBackups', COALESCE(v_backups, '[]'::jsonb),
    'hasRollbackBackup', COALESCE(v_has_rb, FALSE),
    'operatingCosts', v_costs,
    'financeState', v_finance,
    'enterpriseGlState', v_gl,
    'financeLoaded', true,
    'housekeepingTasks', COALESCE(v_hk, '[]'::jsonb),
    'maintenanceIssues', COALESCE(v_issues, '[]'::jsonb),
    'accounts', COALESCE(v_accounts, '[]'::jsonb),
    'user', v_session,
    'serverTime', now()
  );
END;
$$;

-- 3. Extend pms_check_sync to return depositHoldsUpdatedAt for automatic background sync
CREATE OR REPLACE FUNCTION public.pms_check_sync(p_session_token TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_session JSONB;
  v_sv JSONB;
  v_costs_ts TEXT := '';
  v_fin_ts TEXT := '';
  v_fin_ver INTEGER := 0;
  v_hk_ts TEXT := '';
  v_iss_ts TEXT := '';
  v_acc_ts TEXT := '';
  v_holds_ts TEXT := '';
BEGIN
  v_session := public._pms_require_session(p_session_token, NULL);

  SELECT value INTO v_sv FROM public.pms_meta WHERE key = 'store_version';
  SELECT COALESCE(value->>'updatedAt', updated_at::TEXT, '') INTO v_costs_ts FROM public.pms_meta WHERE key = 'operating_costs_v1';
  SELECT
    COALESCE(value->>'updatedAt', updated_at::TEXT, ''),
    COALESCE((value->>'ledgerVersion')::INTEGER, 0)
  INTO v_fin_ts, v_fin_ver
  FROM public.pms_meta WHERE key = 'finance_ledger_v1';
  SELECT COALESCE(value->>'updatedAt', updated_at::TEXT, '') INTO v_hk_ts FROM public.pms_meta WHERE key = 'housekeeping_v1';
  SELECT COALESCE(value->>'updatedAt', updated_at::TEXT, '') INTO v_iss_ts FROM public.pms_meta WHERE key = 'issues_v1';
  SELECT COALESCE(value->>'updatedAt', updated_at::TEXT, '') INTO v_acc_ts FROM public.pms_meta WHERE key = 'staff_accounts_meta';
  IF public._pms_role_has_permission(v_session->>'role', 'bookings:read') THEN
    SELECT COALESCE(value->>'updatedAt', updated_at::TEXT, '') INTO v_holds_ts FROM public.pms_meta WHERE key = 'deposit_holds_v1';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'storeVersion', COALESCE((v_sv->>'version')::INTEGER, 0),
    'storeMeta', COALESCE(v_sv, '{}'::jsonb),
    'operatingCostsUpdatedAt', COALESCE(v_costs_ts, ''),
    'financeUpdatedAt', COALESCE(v_fin_ts, ''),
    'financeLedgerVersion', COALESCE(v_fin_ver, 0),
    'housekeepingUpdatedAt', COALESCE(v_hk_ts, ''),
    'issuesUpdatedAt', COALESCE(v_iss_ts, ''),
    'accountsUpdatedAt', COALESCE(v_acc_ts, ''),
    'depositHoldsUpdatedAt', COALESCE(v_holds_ts, ''),
    'user', v_session
  );
END;
$$;

-- 4. Atomic Multi-Room Deposit Hold Promotion RPC
--    Acquires the exact same pg_advisory_xact_lock(72839104) as pms_save_booking,
--    checks EVERY room of the waiting group for overlap (zero partial booking),
--    inserts all bookings atomically, marks hold='promoted', and bumps storeVersion.
CREATE OR REPLACE FUNCTION public.pms_promote_deposit_hold(
  p_hold_id TEXT,
  p_bookings JSONB,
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
  v_now TIMESTAMPTZ := now();
  v_now_txt TEXT := to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_holds JSONB := '[]'::jsonb;
  v_target JSONB := NULL;
  v_item JSONB;
  v_room_id TEXT;
  v_ci TEXT;
  v_co TEXT;
  v_idem TEXT;
  v_bk_id TEXT;
  v_conflict JSONB;
  v_conflicts JSONB := '[]'::jsonb;
  v_prev_bookings JSONB;
  v_next_bookings JSONB;
  v_created JSONB := '[]'::jsonb;
  v_created_ids JSONB := '[]'::jsonb;
  v_updated_hold JSONB;
  v_next_holds JSONB := '[]'::jsonb;
  v_store_ver INTEGER;
  v_snap_id TEXT;
  v_audit JSONB;
  v_summary TEXT;
  v_first_room TEXT := '';
  v_shared_code TEXT := '';
  v_existing_idem_rows JSONB := '[]'::jsonb;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'bookings:write');
  v_actor := COALESCE(NULLIF(BTRIM(p_actor_name), ''), v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  IF p_hold_id IS NULL OR BTRIM(p_hold_id) = '' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'VALIDATION_ERROR', 'error', 'Thiếu mã đoàn chờ cọc.');
  END IF;

  SELECT COALESCE(value->'holds', '[]'::jsonb) INTO v_holds
    FROM public.pms_meta WHERE key = 'deposit_holds_v1';

  SELECT elem INTO v_target
    FROM jsonb_array_elements(COALESCE(v_holds, '[]'::jsonb)) AS elem
   WHERE elem->>'id' = p_hold_id
   LIMIT 1;

  IF v_target IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'NOT_FOUND', 'error', 'Không tìm thấy đoàn chờ cọc để chốt phòng.');
  END IF;

  SELECT COALESCE((value->>'version')::INTEGER, 0) INTO v_store_ver
    FROM public.pms_meta WHERE key = 'store_version';

  -- Idempotency: already promoted
  IF COALESCE(v_target->>'status', '') = 'promoted' THEN
    SELECT COALESCE(jsonb_agg(b.payload), '[]'::jsonb) INTO v_created
      FROM public.pms_bookings b
     WHERE b.id IN (SELECT jsonb_array_elements_text(COALESCE(v_target->'promotedBookingIds', '[]'::jsonb)));
    RETURN jsonb_build_object(
      'ok', true,
      'idempotentHit', true,
      'hold', v_target,
      'createdBookings', COALESCE(v_created, '[]'::jsonb),
      'bookings', public._pms_current_bookings_json(),
      'depositHolds', COALESCE(v_holds, '[]'::jsonb),
      'storeVersion', COALESCE(v_store_ver, 0)
    );
  END IF;

  IF COALESCE(v_target->>'status', 'waiting') <> 'waiting' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_HOLD_STATUS', 'error', 'Đoàn chờ cọc này đã bị hủy, không thể chốt phòng.');
  END IF;

  IF p_bookings IS NULL OR jsonb_typeof(p_bookings) <> 'array' OR jsonb_array_length(p_bookings) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'VALIDATION_ERROR', 'error', 'Danh sách phòng cần chốt không hợp lệ.');
  END IF;

  -- Check idempotency keys across all rooms first
  SELECT COALESCE(jsonb_agg(b.payload), '[]'::jsonb) INTO v_existing_idem_rows
    FROM public.pms_bookings b
   WHERE b.idempotency_key IS NOT NULL
     AND b.idempotency_key IN (
       SELECT NULLIF(BTRIM(COALESCE(x->>'idempotencyKey', '')), '')
         FROM jsonb_array_elements(p_bookings) AS x
     );
  IF jsonb_array_length(v_existing_idem_rows) > 0 THEN
    RETURN jsonb_build_object(
      'ok', true,
      'idempotentHit', true,
      'hold', v_target,
      'createdBookings', v_existing_idem_rows,
      'bookings', public._pms_current_bookings_json(),
      'depositHolds', COALESCE(v_holds, '[]'::jsonb),
      'storeVersion', COALESCE(v_store_ver, 0)
    );
  END IF;

  -- Validate & check ALL rooms before inserting ANY row (all-or-nothing)
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_bookings) LOOP
    v_room_id := BTRIM(COALESCE(v_item->>'roomId', ''));
    v_ci := BTRIM(COALESCE(v_item->>'checkin', ''));
    v_co := BTRIM(COALESCE(v_item->>'checkout', ''));

    IF v_room_id = '' OR v_room_id = 'DORM' OR v_ci = '' OR v_co = '' OR v_co <= v_ci THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'VALIDATION_ERROR', 'error', 'Thông tin phòng hoặc ngày nhận/trả không hợp lệ.');
    END IF;

    SELECT b.payload INTO v_conflict
      FROM public.pms_bookings b
     WHERE b.room_id = v_room_id
       AND COALESCE(b.payload->>'bookingStatus', 'active') <> 'cancelled'
       AND COALESCE((b.payload->>'cancelled')::BOOLEAN, FALSE) = FALSE
       AND b.checkin < v_co
       AND b.checkout > v_ci
     LIMIT 1;

    IF FOUND THEN
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
        'roomId', v_room_id,
        'bookingId', v_conflict->>'id',
        'guestName', COALESCE(v_conflict->>'guestName', ''),
        'bookingCode', COALESCE(v_conflict->>'bookingCode', ''),
        'checkin', v_conflict->>'checkin',
        'checkout', v_conflict->>'checkout'
      ));
    END IF;
  END LOOP;

  IF jsonb_array_length(v_conflicts) > 0 THEN
    RETURN jsonb_build_object(
      'ok', false,
      'status', 409,
      'code', 'HOLD_CONFLICT',
      'conflictedRooms', v_conflicts,
      'storeVersion', COALESCE(v_store_ver, 0),
      'error', 'Không thể chốt vì có phòng đã bị đoàn khác đặt. Hãy đổi sang phòng trống khác trước khi chốt.'
    );
  END IF;

  v_prev_bookings := public._pms_current_bookings_json();

  -- Insert ALL rooms atomically inside this single transaction
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_bookings) LOOP
    v_room_id := BTRIM(COALESCE(v_item->>'roomId', ''));
    v_ci := BTRIM(COALESCE(v_item->>'checkin', ''));
    v_co := BTRIM(COALESCE(v_item->>'checkout', ''));
    v_idem := NULLIF(BTRIM(COALESCE(v_item->>'idempotencyKey', '')), '');
    v_bk_id := COALESCE(
      NULLIF(BTRIM(COALESCE(v_item->>'id', '')), ''),
      'bk_' || floor(extract(epoch FROM now()) * 1000)::BIGINT::TEXT || '_' || substr(md5(random()::TEXT || v_room_id), 1, 6)
    );
    IF v_first_room = '' THEN v_first_room := v_room_id; END IF;
    IF v_shared_code = '' AND NULLIF(BTRIM(COALESCE(v_item->>'bookingCode', '')), '') IS NOT NULL THEN
      v_shared_code := BTRIM(v_item->>'bookingCode');
    END IF;

    v_item := v_item || jsonb_build_object(
      'id', v_bk_id,
      'revision', 1,
      'createdAt', v_now_txt,
      'updatedAt', v_now_txt
    );
    IF v_idem IS NOT NULL THEN
      v_item := v_item || jsonb_build_object('idempotencyKey', v_idem);
    END IF;

    INSERT INTO public.pms_bookings (id, room_id, checkin, checkout, revision, idempotency_key, payload, updated_at, updated_by)
    VALUES (v_bk_id, v_room_id, v_ci, v_co, 1, v_idem, v_item, v_now, v_actor);

    v_created := v_created || jsonb_build_array(v_item);
    v_created_ids := v_created_ids || jsonb_build_array(v_bk_id);
  END LOOP;

  -- Mark target hold as promoted (keep all competing holds intact for reception follow-up!)
  v_updated_hold := v_target || jsonb_build_object(
    'bookingCode', COALESCE(NULLIF(v_shared_code, ''), COALESCE(v_target->>'bookingCode', '')),
    'status', 'promoted',
    'promotedAt', v_now_txt,
    'promotedBy', v_actor,
    'promotedBookingIds', v_created_ids,
    'updatedAt', v_now_txt
  );

  SELECT COALESCE(jsonb_agg(
    CASE WHEN elem->>'id' = p_hold_id THEN v_updated_hold ELSE elem END
  ), '[]'::jsonb) INTO v_next_holds
    FROM jsonb_array_elements(COALESCE(v_holds, '[]'::jsonb)) AS elem;

  INSERT INTO public.pms_meta (key, value, updated_at)
  VALUES ('deposit_holds_v1', jsonb_build_object('holds', v_next_holds, 'updatedAt', v_now_txt), v_now)
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = v_now;

  v_next_bookings := public._pms_current_bookings_json();
  v_store_ver := public._pms_bump_version('HOLD_PROMOTE', p_hold_id, v_first_room, v_actor);
  v_summary := 'Chốt cọc thành phòng: ' || COALESCE(v_target->>'groupName', '') || ' (' || jsonb_array_length(v_created)::TEXT || ' phòng)';

  v_snap_id := public._pms_save_rollback_and_backup(
    v_prev_bookings,
    v_next_bookings,
    'HOLD_PROMOTE',
    v_summary,
    v_first_room,
    COALESCE(v_target->>'groupName', ''),
    v_actor
  );

  v_audit := public._pms_append_audit(jsonb_build_object(
    'action', 'HOLD_PROMOTE',
    'holdId', p_hold_id,
    'roomId', v_first_room,
    'guestName', COALESCE(v_target->>'groupName', ''),
    'actor', v_actor,
    'bookingIds', v_created_ids,
    'snapshotId', v_snap_id,
    'summary', v_summary
  ));

  RETURN jsonb_build_object(
    'ok', true,
    'idempotentHit', false,
    'hold', v_updated_hold,
    'createdBookings', v_created,
    'bookings', v_next_bookings,
    'depositHolds', v_next_holds,
    'snapshotId', v_snap_id,
    'auditEntry', v_audit,
    'storeVersion', v_store_ver
  );
END;
$$;

REVOKE ALL ON FUNCTION public.pms_promote_deposit_hold(TEXT, JSONB, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pms_promote_deposit_hold(TEXT, JSONB, TEXT, TEXT) TO anon, authenticated;
