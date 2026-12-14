-- ============================================================================
-- Dongvan Ville du H'mong Hotel PMS — v2.9.1 Migration
-- 1. Lock-Screen Web Push Subscriptions table (`pms_push_subscriptions`) +
--    staff-authenticated RPCs for Apple APNs (iOS PWA) & Google FCM (Android)
-- 2. Atomic monotonic DVM Booking Code Counter (`booking_code_counters_v1` in
--    `pms_meta` + `pms_allocate_booking_code` RPC):
--    Format: DVM-<DD_ci><DD_co><MM_co><YYYY_co>-<seq> (per Check-in date)
--    Monotonic forever: cancelling booking #1 NEVER changes booking #2!
-- 100% idempotent — safe to run on any v2.7.x / v2.8.x Supabase database.
-- ============================================================================

-- 1. Web Push Subscriptions table (RLS enabled; managed via SECURITY DEFINER RPCs & service_role Edge Function)
CREATE TABLE IF NOT EXISTS public.pms_push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  staff_username TEXT NOT NULL DEFAULT '',
  staff_name TEXT NOT NULL DEFAULT '',
  staff_role TEXT NOT NULL DEFAULT 'reception',
  device_label TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_pushed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_pms_push_subs_role_active
  ON public.pms_push_subscriptions (staff_role, active)
  WHERE active = TRUE;

ALTER TABLE public.pms_push_subscriptions ENABLE ROW LEVEL SECURITY;

-- Restrict direct table access from anon/authenticated; all browser writes go through verified RPCs
REVOKE ALL ON public.pms_push_subscriptions FROM anon, authenticated;

-- 2. Register or update a device's Web Push subscription (requires active PMS staff session)
CREATE OR REPLACE FUNCTION public.pms_upsert_push_subscription(
  p_endpoint TEXT,
  p_p256dh TEXT,
  p_auth TEXT,
  p_device_label TEXT DEFAULT '',
  p_user_agent TEXT DEFAULT '',
  p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_session JSONB;
  v_username TEXT;
  v_name TEXT;
  v_role TEXT;
  v_now TIMESTAMPTZ := now();
BEGIN
  v_session := public._pms_require_session(p_session_token, NULL);
  v_username := COALESCE(v_session->>'username', '');
  v_name := COALESCE(v_session->>'name', v_username);
  v_role := COALESCE(v_session->>'role', 'reception');

  IF p_endpoint IS NULL OR length(trim(p_endpoint)) < 16 THEN
    RAISE EXCEPTION 'INVALID_ENDPOINT';
  END IF;
  IF p_p256dh IS NULL OR length(trim(p_p256dh)) < 16 OR p_auth IS NULL OR length(trim(p_auth)) < 8 THEN
    RAISE EXCEPTION 'INVALID_PUSH_KEYS';
  END IF;

  INSERT INTO public.pms_push_subscriptions (
    endpoint, p256dh, auth, staff_username, staff_name, staff_role,
    device_label, user_agent, active, created_at, updated_at
  )
  VALUES (
    trim(p_endpoint), trim(p_p256dh), trim(p_auth), v_username, v_name, v_role,
    left(COALESCE(p_device_label, ''), 120),
    left(COALESCE(p_user_agent, ''), 300),
    TRUE, v_now, v_now
  )
  ON CONFLICT (endpoint) DO UPDATE SET
    p256dh = EXCLUDED.p256dh,
    auth = EXCLUDED.auth,
    staff_username = EXCLUDED.staff_username,
    staff_name = EXCLUDED.staff_name,
    staff_role = EXCLUDED.staff_role,
    device_label = EXCLUDED.device_label,
    user_agent = EXCLUDED.user_agent,
    active = TRUE,
    updated_at = v_now;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'staffRole', v_role,
    'staffName', v_name,
    'updatedAt', v_now
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_remove_push_subscription(
  p_endpoint TEXT,
  p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_session JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, NULL);
  DELETE FROM public.pms_push_subscriptions WHERE endpoint = trim(COALESCE(p_endpoint, ''));
  RETURN jsonb_build_object('ok', TRUE);
END;
$$;

-- 3. Extend pms_save_meta to allow 'booking_code_counters_v1' (with monotonic merge safety)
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
  v_existing JSONB;
  v_merged JSONB;
  v_k TEXT;
  v_val JSONB;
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
  ELSIF p_key IN ('deposit_holds_v1', 'room_blocks_v1', 'booking_code_counters_v1') THEN
    IF NOT public._pms_role_has_permission(v_role, 'bookings:write') THEN
      RAISE EXCEPTION 'FORBIDDEN';
    END IF;
  ELSE
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;

  PERFORM pg_advisory_xact_lock(72839104);

  IF p_key = 'booking_code_counters_v1' THEN
    SELECT COALESCE(value->'counters', '{}'::jsonb) INTO v_existing
      FROM public.pms_meta WHERE key = 'booking_code_counters_v1';
    v_merged := COALESCE(v_existing, '{}'::jsonb);
    IF jsonb_typeof(p_value->'counters') = 'object' THEN
      FOR v_k, v_val IN SELECT key, value FROM jsonb_each(p_value->'counters') LOOP
        IF v_k ~ '^\d{4}-\d{2}-\d{2}$' AND jsonb_typeof(v_val) = 'number' THEN
          v_merged := jsonb_set(
            v_merged,
            ARRAY[v_k],
            to_jsonb(GREATEST(COALESCE((v_merged->>v_k)::INTEGER, 0), GREATEST(0, (v_val::TEXT)::INTEGER)))
          );
        END IF;
      END LOOP;
    END IF;
    INSERT INTO public.pms_meta (key, value, updated_at)
    VALUES ('booking_code_counters_v1', jsonb_build_object('counters', v_merged, 'updatedAt', v_now), v_now)
    ON CONFLICT (key) DO UPDATE
      SET value = EXCLUDED.value,
          updated_at = v_now;
    RETURN jsonb_build_object('ok', true, 'key', p_key, 'counters', v_merged, 'updatedAt', v_now);
  END IF;

  INSERT INTO public.pms_meta (key, value, updated_at)
  VALUES (p_key, COALESCE(p_value, '{}'::jsonb), v_now)
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = v_now;

  RETURN jsonb_build_object('ok', true, 'key', p_key, 'updatedAt', v_now);
END;
$$;

-- 4. Atomic Monotonic Booking Code Allocator (DVM-<DDci><DDco><MMco><YYYYco>-<seq> per Check-in date)
CREATE OR REPLACE FUNCTION public.pms_allocate_booking_code(
  p_checkin TEXT,
  p_checkout TEXT,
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
  v_counters JSONB := '{}'::jsonb;
  v_prev_seq INTEGER := 0;
  v_existing_max INTEGER := 0;
  v_next_seq INTEGER := 1;
  v_code TEXT;
BEGIN
  v_session := public._pms_require_session(p_session_token, NULL);
  v_role := v_session->>'role';
  IF NOT public._pms_role_has_permission(v_role, 'bookings:write') THEN
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;

  IF p_checkin !~ '^\d{4}-\d{2}-\d{2}$' OR p_checkout !~ '^\d{4}-\d{2}-\d{2}$' THEN
    RAISE EXCEPTION 'INVALID_DATES';
  END IF;

  PERFORM pg_advisory_xact_lock(72839104);

  SELECT COALESCE(value->'counters', '{}'::jsonb) INTO v_counters
    FROM public.pms_meta WHERE key = 'booking_code_counters_v1';
  v_counters := COALESCE(v_counters, '{}'::jsonb);
  v_prev_seq := COALESCE((v_counters->>p_checkin)::INTEGER, 0);

  -- Also scan all bookings (including cancelled) on this check-in date to never reuse any issued seq
  SELECT COALESCE(MAX(
    CASE
      WHEN (payload->>'bookingCode') ~* '^DVM-\d{8,12}-\d+$'
        THEN substring(payload->>'bookingCode' FROM '-(\d+)$')::INTEGER
      ELSE 0
    END
  ), 0) INTO v_existing_max
  FROM public.pms_bookings
  WHERE (payload->>'checkin') = p_checkin;

  v_next_seq := GREATEST(v_prev_seq, v_existing_max) + 1;
  v_counters := jsonb_set(v_counters, ARRAY[p_checkin], to_jsonb(v_next_seq));

  INSERT INTO public.pms_meta (key, value, updated_at)
  VALUES ('booking_code_counters_v1', jsonb_build_object('counters', v_counters, 'updatedAt', v_now), v_now)
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = v_now;

  v_code := 'DVM-' ||
    substr(p_checkin, 9, 2) ||
    substr(p_checkout, 9, 2) ||
    substr(p_checkout, 6, 2) ||
    substr(p_checkout, 1, 4) ||
    '-' || v_next_seq::TEXT;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'code', v_code,
    'seq', v_next_seq,
    'checkin', p_checkin,
    'counters', v_counters,
    'updatedAt', v_now
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.pms_upsert_push_subscription(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_remove_push_subscription(TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_save_meta(TEXT, JSONB, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_allocate_booking_code(TEXT, TEXT, TEXT) TO anon, authenticated;
