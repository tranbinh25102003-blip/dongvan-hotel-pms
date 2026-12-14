-- ============================================================================
-- Dongvan Ville du H'mong Hotel PMS — v2.8.0 Migration
-- 1. Room Inventory Blocks / Stop-Sell Locks ('room_blocks_v1') in pms_meta
--    (extend pms_save_meta, pms_get_state, pms_check_sync)
-- 2. Exclude blocked/locked rooms from Public Website Availability AND
--    prevent blocked rooms from being allocated in Public Website Bookings
-- 3. Ensure pms_public_lookup_booking is installed & granted
-- 100% idempotent — safe to run on any v2.6.x / v2.7.x Supabase database.
-- ============================================================================

-- 1. Extend pms_save_meta to allow 'room_blocks_v1' under bookings:write RBAC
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
  ELSIF p_key IN ('deposit_holds_v1', 'room_blocks_v1') THEN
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

-- 2. Extend pms_get_state to include role-filtered roomBlocks alongside depositHolds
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
  v_blocks JSONB := '[]'::jsonb;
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

    SELECT COALESCE(value->'blocks', '[]'::jsonb) INTO v_blocks
      FROM public.pms_meta WHERE key = 'room_blocks_v1';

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
    'roomBlocks', COALESCE(v_blocks, '[]'::jsonb),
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

-- 3. Extend pms_check_sync to return roomBlocksUpdatedAt & depositHoldsUpdatedAt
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
  v_blocks_ts TEXT := '';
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
    SELECT COALESCE(value->>'updatedAt', updated_at::TEXT, '') INTO v_blocks_ts FROM public.pms_meta WHERE key = 'room_blocks_v1';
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
    'roomBlocksUpdatedAt', COALESCE(v_blocks_ts, ''),
    'user', v_session
  );
END;
$$;

-- 4. Update Public Availability Check RPC to ALSO exclude active locked/blocked rooms ('room_blocks_v1')
CREATE OR REPLACE FUNCTION public.pms_public_check_availability(
  p_checkin TEXT,
  p_checkout TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_ci TEXT := BTRIM(COALESCE(p_checkin, ''));
  v_co TEXT := BTRIM(COALESCE(p_checkout, ''));
  v_ci_date DATE;
  v_co_date DATE;
  v_nights INTEGER;
  v_occupied TEXT[] := ARRAY[]::TEXT[];
  v_blocked TEXT[] := ARRAY[]::TEXT[];
  v_cat TEXT;
  v_rooms TEXT[];
  v_avail INTEGER;
  v_total_avail INTEGER := 0;
  v_by_cat JSONB := '{}'::jsonb;
  v_total_by_cat JSONB := '{}'::jsonb;
  v_cats TEXT[] := ARRAY[
    'double_valley',
    'double_mountain',
    'twins_valley',
    'twins_mountain',
    'triple_mountain',
    'family_valley',
    'family_mountain'
  ];
BEGIN
  IF v_ci !~ '^\d{4}-\d{2}-\d{2}$' OR v_co !~ '^\d{4}-\d{2}-\d{2}$' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'error', 'Ngày nhận/trả phòng không hợp lệ.');
  END IF;

  v_ci_date := v_ci::DATE;
  v_co_date := v_co::DATE;
  v_nights := v_co_date - v_ci_date;
  IF v_nights < 1 OR v_nights > 60 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'error', 'Số đêm lưu trú phải từ 1 đến 60 đêm.');
  END IF;

  -- A. Confirmed bookings occupying rooms on [v_ci, v_co)
  SELECT COALESCE(array_agg(DISTINCT b.room_id), ARRAY[]::TEXT[])
    INTO v_occupied
    FROM public.pms_bookings b
   WHERE b.room_id <> 'DORM'
     AND b.checkin < v_co
     AND b.checkout > v_ci
     AND LOWER(COALESCE(b.payload->>'status', 'confirmed')) NOT IN ('cancelled', 'canceled', 'no_show');

  -- B. Active non-expired 15-minute website deposit holds on [v_ci, v_co)
  SELECT COALESCE(v_occupied, ARRAY[]::TEXT[]) || COALESCE(array_agg(DISTINCT rid), ARRAY[]::TEXT[])
    INTO v_occupied
    FROM (
      SELECT jsonb_array_elements_text(COALESCE(h->'roomIds', '[]'::jsonb)) AS rid
        FROM public.pms_meta m,
             jsonb_array_elements(COALESCE(m.value->'holds', '[]'::jsonb)) AS h
       WHERE m.key = 'deposit_holds_v1'
         AND COALESCE(h->>'status', '') = 'waiting'
         AND COALESCE(h->>'holdType', '') = 'website_15m'
         AND COALESCE(h->>'checkin', '') < v_co
         AND COALESCE(h->>'checkout', '') > v_ci
         AND COALESCE(h->>'expiresAt', '') <> ''
         AND (h->>'expiresAt')::timestamptz > now()
    ) active_holds;

  -- C. Active Room Blocks / Stop-Sell Locks ('room_blocks_v1') on [v_ci, v_co)
  SELECT COALESCE(array_agg(DISTINCT rid), ARRAY[]::TEXT[])
    INTO v_blocked
    FROM (
      SELECT jsonb_array_elements_text(COALESCE(blk->'roomIds', '[]'::jsonb)) AS rid
        FROM public.pms_meta m,
             jsonb_array_elements(COALESCE(m.value->'blocks', '[]'::jsonb)) AS blk
       WHERE m.key = 'room_blocks_v1'
         AND COALESCE(blk->>'status', 'active') = 'active'
         AND COALESCE(blk->>'startDate', '') < v_co
         AND COALESCE(blk->>'endDate', '') > v_ci
    ) active_blocks;

  v_occupied := COALESCE(v_occupied, ARRAY[]::TEXT[]) || COALESCE(v_blocked, ARRAY[]::TEXT[]);

  FOREACH v_cat IN ARRAY v_cats LOOP
    v_rooms := public._pms_category_room_ids(v_cat);
    SELECT COUNT(*)::INTEGER
      INTO v_avail
      FROM unnest(v_rooms) AS r(room_id)
     WHERE NOT (r.room_id = ANY(v_occupied));

    v_by_cat := v_by_cat || jsonb_build_object(v_cat, COALESCE(v_avail, 0));
    v_total_by_cat := v_total_by_cat || jsonb_build_object(v_cat, array_length(v_rooms, 1));
    v_total_avail := v_total_avail + COALESCE(v_avail, 0);
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'checkin', v_ci,
    'checkout', v_co,
    'nights', v_nights,
    'totalRooms', 26,
    'totalAvailable', v_total_avail,
    'blockedRoomsCount', COALESCE(array_length(v_blocked, 1), 0),
    'byCategory', v_by_cat,
    'totalByCategory', v_total_by_cat,
    'checkedAt', now()
  );
END;
$$;

-- 5. Update Public Direct Website Booking Request RPC to strictly exclude blocked rooms
CREATE OR REPLACE FUNCTION public.pms_public_submit_booking_request(
  p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_now_iso TEXT := to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_hold_minutes INTEGER := 15;
  v_expires_at TIMESTAMPTZ;
  v_expires_iso TEXT;
  v_req_code TEXT;
  v_ci TEXT;
  v_co TEXT;
  v_ci_date DATE;
  v_co_date DATE;
  v_nights INTEGER;
  v_adults INTEGER;
  v_child610 INTEGER;
  v_extra_beds INTEGER;
  v_guest_name TEXT;
  v_phone TEXT;
  v_email TEXT;
  v_pay_choice TEXT;
  v_est_total NUMERIC;
  v_notes TEXT;
  v_occupied TEXT[] := ARRAY[]::TEXT[];
  v_blocked TEXT[] := ARRAY[]::TEXT[];
  v_chosen_rooms TEXT[] := ARRAY[]::TEXT[];
  v_items JSONB;
  v_item JSONB;
  v_cat_id TEXT;
  v_cat_name TEXT;
  v_cat_rooms TEXT[];
  v_cat_qty INTEGER;
  v_cat_picked TEXT[];
  v_room_summary_parts TEXT[] := ARRAY[]::TEXT[];
  v_total_qty INTEGER := 0;
  v_hold_id TEXT;
  v_holds JSONB := '[]'::jsonb;
  v_existing JSONB := NULL;
  v_new_hold JSONB;
  v_note_full TEXT;
  v_deadline TEXT;
  v_guests_per_room INTEGER;
BEGIN
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'error', 'Dữ liệu đặt phòng không hợp lệ.');
  END IF;

  v_guest_name := LEFT(BTRIM(COALESCE(p_payload->>'guestName', '')), 100);
  v_phone := LEFT(BTRIM(COALESCE(p_payload->>'phone', '')), 40);
  v_email := LEFT(BTRIM(COALESCE(p_payload->>'email', '')), 120);
  v_ci := BTRIM(COALESCE(p_payload->>'checkin', ''));
  v_co := BTRIM(COALESCE(p_payload->>'checkout', ''));
  v_pay_choice := LEFT(BTRIM(COALESCE(p_payload->>'paymentChoice', 'deposit_50')), 30);
  v_notes := LEFT(BTRIM(COALESCE(p_payload->>'notes', '')), 300);

  IF v_guest_name = '' OR v_phone = '' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'error', 'Vui lòng nhập họ tên và số điện thoại liên hệ.');
  END IF;

  IF v_ci !~ '^\d{4}-\d{2}-\d{2}$' OR v_co !~ '^\d{4}-\d{2}-\d{2}$' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'error', 'Ngày nhận/trả phòng không hợp lệ.');
  END IF;

  v_ci_date := v_ci::DATE;
  v_co_date := v_co::DATE;
  v_nights := v_co_date - v_ci_date;
  IF v_nights < 1 OR v_nights > 60 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'error', 'Số đêm lưu trú phải từ 1 đến 60 đêm.');
  END IF;

  v_hold_minutes := LEAST(60, GREATEST(5, COALESCE(NULLIF(p_payload->>'holdMinutes', '')::INTEGER, 15)));
  v_expires_at := v_now + make_interval(mins => v_hold_minutes);
  v_expires_iso := to_char(v_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');

  IF jsonb_typeof(p_payload->'items') = 'array' AND jsonb_array_length(p_payload->'items') > 0 THEN
    v_items := p_payload->'items';
  ELSE
    v_items := jsonb_build_array(jsonb_build_object(
      'roomCategoryId', COALESCE(p_payload->>'roomCategoryId', ''),
      'roomCategoryName', COALESCE(p_payload->>'roomCategoryName', ''),
      'roomQty', COALESCE(NULLIF(p_payload->>'roomQty', '')::INTEGER, 1)
    ));
  END IF;

  v_adults := LEAST(60, GREATEST(1, COALESCE(NULLIF(p_payload->>'adults', '')::INTEGER, 2)));
  v_child610 := LEAST(20, GREATEST(0, COALESCE(NULLIF(p_payload->>'child6To10', '')::INTEGER, 0)));
  v_extra_beds := LEAST(15, GREATEST(0, COALESCE(NULLIF(p_payload->>'extraBeds', '')::INTEGER, 0)));
  v_est_total := LEAST(500000000, GREATEST(0, COALESCE(NULLIF(p_payload->>'estimatedTotal', '')::NUMERIC, 0)));

  v_req_code := REGEXP_REPLACE(LEFT(BTRIM(COALESCE(p_payload->>'requestCode', '')), 40), '[^A-Za-z0-9_-]', '', 'g');
  IF v_req_code = '' THEN
    v_req_code := 'DVH-' || to_char(v_now, 'YYMMDD') || '-' || UPPER(SUBSTRING(md5(random()::TEXT || clock_timestamp()::TEXT) FROM 1 FOR 4));
  END IF;
  v_hold_id := 'web_' || LOWER(v_req_code);

  PERFORM pg_advisory_xact_lock(72839104);

  SELECT COALESCE(value->'holds', '[]'::jsonb)
    INTO v_holds
    FROM public.pms_meta
   WHERE key = 'deposit_holds_v1';

  -- Auto-expire any stale 15-minute website holds
  SELECT COALESCE(jsonb_agg(
    CASE
      WHEN COALESCE(elem->>'status', '') = 'waiting'
       AND COALESCE(elem->>'holdType', '') = 'website_15m'
       AND COALESCE(elem->>'expiresAt', '') <> ''
       AND (elem->>'expiresAt')::timestamptz <= v_now
      THEN elem || jsonb_build_object('status', 'expired', 'updatedAt', v_now_iso)
      ELSE elem
    END
  ), '[]'::jsonb)
    INTO v_holds
    FROM jsonb_array_elements(COALESCE(v_holds, '[]'::jsonb)) AS elem;

  SELECT elem INTO v_existing
    FROM jsonb_array_elements(COALESCE(v_holds, '[]'::jsonb)) AS elem
   WHERE elem->>'id' = v_hold_id
   LIMIT 1;

  IF v_existing IS NOT NULL THEN
    RETURN jsonb_build_object(
      'ok', true,
      'idempotentHit', true,
      'holdId', v_hold_id,
      'requestCode', v_req_code,
      'holdMinutes', v_hold_minutes,
      'expiresAt', COALESCE(v_existing->>'expiresAt', v_expires_iso),
      'assignedRooms', COALESCE(v_existing->'roomIds', '[]'::jsonb)
    );
  END IF;

  -- A. Confirmed bookings
  SELECT COALESCE(array_agg(DISTINCT b.room_id), ARRAY[]::TEXT[])
    INTO v_occupied
    FROM public.pms_bookings b
   WHERE b.room_id <> 'DORM'
     AND b.checkin < v_co
     AND b.checkout > v_ci
     AND LOWER(COALESCE(b.payload->>'status', 'confirmed')) NOT IN ('cancelled', 'canceled', 'no_show');

  -- B. Active 15m website holds
  SELECT COALESCE(v_occupied, ARRAY[]::TEXT[]) || COALESCE(array_agg(DISTINCT rid), ARRAY[]::TEXT[])
    INTO v_occupied
    FROM (
      SELECT jsonb_array_elements_text(COALESCE(h->'roomIds', '[]'::jsonb)) AS rid
        FROM jsonb_array_elements(COALESCE(v_holds, '[]'::jsonb)) AS h
       WHERE COALESCE(h->>'status', '') = 'waiting'
         AND COALESCE(h->>'holdType', '') = 'website_15m'
         AND COALESCE(h->>'checkin', '') < v_co
         AND COALESCE(h->>'checkout', '') > v_ci
         AND COALESCE(h->>'expiresAt', '') <> ''
         AND (h->>'expiresAt')::timestamptz > v_now
    ) active_holds;

  -- C. Active Room Blocks / Stop-Sell Locks ('room_blocks_v1') — strictly unbookable from website
  SELECT COALESCE(array_agg(DISTINCT rid), ARRAY[]::TEXT[])
    INTO v_blocked
    FROM (
      SELECT jsonb_array_elements_text(COALESCE(blk->'roomIds', '[]'::jsonb)) AS rid
        FROM public.pms_meta m,
             jsonb_array_elements(COALESCE(m.value->'blocks', '[]'::jsonb)) AS blk
       WHERE m.key = 'room_blocks_v1'
         AND COALESCE(blk->>'status', 'active') = 'active'
         AND COALESCE(blk->>'startDate', '') < v_co
         AND COALESCE(blk->>'endDate', '') > v_ci
    ) active_blocks;

  v_occupied := COALESCE(v_occupied, ARRAY[]::TEXT[]) || COALESCE(v_blocked, ARRAY[]::TEXT[]);

  FOR v_item IN SELECT * FROM jsonb_array_elements(v_items) LOOP
    v_cat_id := BTRIM(COALESCE(v_item->>'roomCategoryId', ''));
    v_cat_rooms := public._pms_category_room_ids(v_cat_id);
    IF COALESCE(array_length(v_cat_rooms, 1), 0) = 0 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'error', 'Hạng phòng không hợp lệ: ' || v_cat_id);
    END IF;

    v_cat_qty := LEAST(array_length(v_cat_rooms, 1), GREATEST(1, COALESCE(NULLIF(v_item->>'roomQty', '')::INTEGER, 1)));
    v_cat_name := COALESCE(NULLIF(BTRIM(v_item->>'roomCategoryName'), ''), v_cat_id);

    -- Pick ONLY rooms that are NOT blocked/locked and NOT occupied
    SELECT COALESCE(array_agg(r_id), ARRAY[]::TEXT[])
      INTO v_cat_picked
      FROM (
        SELECT r.r_id
          FROM unnest(v_cat_rooms) WITH ORDINALITY AS r(r_id, ord)
         WHERE NOT (r.r_id = ANY(v_chosen_rooms))
           AND NOT (r.r_id = ANY(v_occupied))
         ORDER BY r.ord ASC
         LIMIT v_cat_qty
      ) picked;

    IF COALESCE(array_length(v_cat_picked, 1), 0) < v_cat_qty THEN
      RETURN jsonb_build_object(
        'ok', false,
        'code', 'NO_AVAILABILITY',
        'error', 'Rất tiếc, hạng phòng ' || v_cat_name || ' hiện không đủ ' || v_cat_qty::TEXT || ' phòng mở bán cho ngày đã chọn. Vui lòng kiểm tra lại phòng trống hoặc liên hệ lễ tân 0912 883 025.'
      );
    END IF;

    v_chosen_rooms := v_chosen_rooms || COALESCE(v_cat_picked, ARRAY[]::TEXT[]);
    v_total_qty := v_total_qty + COALESCE(array_length(v_cat_picked, 1), 0);
    v_room_summary_parts := array_append(v_room_summary_parts, v_cat_name || ' x' || v_cat_qty::TEXT);
  END LOOP;

  IF v_total_qty < 1 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'error', 'Vui lòng chọn ít nhất 1 phòng.');
  END IF;

  v_guests_per_room := GREATEST(1, LEAST(10, CEIL(v_adults::NUMERIC / v_total_qty)::INTEGER));
  v_deadline := to_char(CURRENT_DATE, 'YYYY-MM-DD');

  v_note_full := LEFT(
    '[Website • Giữ cọc ' || v_hold_minutes::TEXT || 'p] ' || array_to_string(v_room_summary_parts, ' + ')
    || ' | ' || v_adults::TEXT || ' NL'
    || CASE WHEN v_child610 > 0 THEN ', ' || v_child610::TEXT || ' trẻ 6-10t' ELSE '' END
    || CASE WHEN v_extra_beds > 0 THEN ', ' || v_extra_beds::TEXT || ' giường phụ' ELSE '' END
    || ' | TT: ' || CASE v_pay_choice WHEN 'full_100' THEN '100% BIDV' WHEN 'staff_contact' THEN 'Yêu cầu lễ tân liên hệ' ELSE 'Cọc 50% BIDV' END
    || CASE WHEN v_email <> '' THEN ' | Email: ' || v_email ELSE '' END
    || CASE WHEN v_notes <> '' THEN ' | Ghi chú: ' || v_notes ELSE '' END,
    580
  );

  v_new_hold := jsonb_build_object(
    'id', v_hold_id,
    'groupName', LEFT('[Web] ' || v_guest_name, 120),
    'tourName', 'Website chính thức',
    'bookingCode', v_req_code,
    'contactName', v_guest_name,
    'phone', v_phone,
    'email', v_email,
    'channelKey', 'website',
    'sourceName', 'Website',
    'roomIds', to_jsonb(v_chosen_rooms),
    'checkin', v_ci,
    'checkout', v_co,
    'guestsPerRoom', v_guests_per_room,
    'totalAmount', ROUND(v_est_total),
    'depositDeadline', v_deadline,
    'holdType', 'website_15m',
    'holdDurationMinutes', v_hold_minutes,
    'expiresAt', v_expires_iso,
    'paymentChoice', v_pay_choice,
    'note', v_note_full,
    'status', 'waiting',
    'promotedAt', '',
    'promotedBy', '',
    'promotedBookingIds', '[]'::jsonb,
    'createdAt', v_now_iso,
    'createdBy', 'Website',
    'updatedAt', v_now_iso
  );

  v_holds := jsonb_build_array(v_new_hold) || COALESCE(v_holds, '[]'::jsonb);

  INSERT INTO public.pms_meta (key, value, updated_at)
  VALUES (
    'deposit_holds_v1',
    jsonb_build_object('holds', v_holds, 'updatedAt', v_now_iso),
    v_now
  )
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = v_now;

  INSERT INTO public.pms_email_logs (id, event_type, recipient, booking_code, status, detail)
  VALUES (
    'em_' || LOWER(v_req_code) || '_web',
    'new_website_booking_hold_15m',
    'dongvanvilleduhmong@gmail.com',
    v_req_code,
    'recorded',
    LEFT(v_guest_name || ' (' || v_phone || ') — ' || array_to_string(v_room_summary_parts, ' + ') || ' [15m hold]', 240)
  )
  ON CONFLICT (id) DO NOTHING;

  RETURN jsonb_build_object(
    'ok', true,
    'holdId', v_hold_id,
    'requestCode', v_req_code,
    'holdMinutes', v_hold_minutes,
    'expiresAt', v_expires_iso,
    'assignedRooms', to_jsonb(v_chosen_rooms),
    'totalRoomsRequested', v_total_qty
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.pms_public_check_availability(TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_public_submit_booking_request(JSONB) TO anon, authenticated;
