-- ============================================================================
-- Dongvan Ville du H'mong Hotel PMS — Supabase PostgreSQL Schema & RBAC (v1.4.2)
-- 26 Guest Rooms (4 Floors) + 1 Internal Dorm (8 Independent Slots) + F5 Buffet
-- Includes per-account pgcrypto bcrypt login, unique Tổng quản lý (super_admin),
-- 4-tier PostgreSQL RBAC, live session revocation, Housekeeping & Operating Costs.
--
-- CÁCH CHẠY (AN TOÀN — KHÔNG XÓA DỮ LIỆU ĐẶT PHÒNG HIỆN CÓ):
--   1. Mở dự án Supabase -> mục "SQL Editor" (thanh bên trái) -> "New query"
--   2. Dán toàn bộ nội dung file này -> bấm nút "Run" (Ctrl+Enter)
--   3. Mở lại app -> đăng nhập bằng:
--      - Tài khoản: tranbinh25102003 (👑 Trần Bình — Tổng quản lý)
--      - Mật khẩu : 2510
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS public.pms_bookings (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  checkin TEXT NOT NULL,
  checkout TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  idempotency_key TEXT UNIQUE,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_pms_bookings_room_dates
  ON public.pms_bookings (room_id, checkin, checkout);

CREATE TABLE IF NOT EXISTS public.pms_audit_logs (
  seq BIGSERIAL PRIMARY KEY,
  id TEXT UNIQUE NOT NULL,
  ts TIMESTAMPTZ NOT NULL DEFAULT now(),
  action TEXT NOT NULL,
  payload JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS public.pms_auto_backups (
  seq BIGSERIAL PRIMARY KEY,
  id TEXT UNIQUE NOT NULL,
  ts TIMESTAMPTZ NOT NULL DEFAULT now(),
  action TEXT NOT NULL,
  summary TEXT NOT NULL,
  count INTEGER NOT NULL,
  payload JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS public.pms_meta (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Individual Staff Accounts (bcrypt password hashes; strictly NO direct REST access)
CREATE TABLE IF NOT EXISTS public.pms_staff_accounts (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  staff_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('super_admin', 'manager', 'reception', 'housekeeping')),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pms_staff_accounts_lower_username
  ON public.pms_staff_accounts (LOWER(username));

-- Enforce at database constraint level: ONLY ONE Tổng quản lý (super_admin) can ever exist!
CREATE UNIQUE INDEX IF NOT EXISTS idx_pms_staff_accounts_single_super_admin
  ON public.pms_staff_accounts ((1))
  WHERE role = 'super_admin';

-- Active Per-Account Sessions (SHA-256 hashed tokens; CASCADE delete on account removal)
CREATE TABLE IF NOT EXISTS public.pms_staff_sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES public.pms_staff_accounts(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pms_staff_sessions_account_id
  ON public.pms_staff_sessions (account_id);

-- Seed initial store_version meta row safely (idempotent)
INSERT INTO public.pms_meta (key, value, updated_at)
VALUES ('store_version', jsonb_build_object('version', 0, 'action', 'INIT', 'ts', now()), now())
ON CONFLICT (key) DO NOTHING;

-- Seed the ONE unique Tổng quản lý (super_admin) account safely (idempotent — preserves password if changed later)
DO $$
BEGIN
  PERFORM set_config('search_path', 'public, auth, extensions', true);
  IF NOT EXISTS (SELECT 1 FROM public.pms_staff_accounts WHERE role = 'super_admin') THEN
    INSERT INTO public.pms_staff_accounts (id, username, staff_name, role, active, password_hash, created_at, updated_at)
    VALUES (
      'acc_super_admin',
      'tranbinh25102003',
      'Trần Bình',
      'super_admin',
      TRUE,
      crypt('2510', gen_salt('bf', 10)),
      now(),
      now()
    )
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;

-- ============================================================================
-- ROW LEVEL SECURITY (RLS) — Bảo vệ dữ liệu khách hàng & mật khẩu tuyệt đối
-- ============================================================================

ALTER TABLE public.pms_bookings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pms_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pms_auto_backups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pms_meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pms_staff_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pms_staff_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "pms_bookings_auth_only" ON public.pms_bookings;
CREATE POLICY "pms_bookings_auth_only" ON public.pms_bookings
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "pms_audit_logs_auth_only" ON public.pms_audit_logs;
CREATE POLICY "pms_audit_logs_auth_only" ON public.pms_audit_logs
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "pms_auto_backups_auth_only" ON public.pms_auto_backups;
CREATE POLICY "pms_auto_backups_auth_only" ON public.pms_auto_backups
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "pms_meta_auth_only" ON public.pms_meta;
CREATE POLICY "pms_meta_auth_only" ON public.pms_meta
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

-- Enable Supabase Realtime on pms_meta (emits 1 clean post-commit event per transaction)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'pms_meta'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.pms_meta;
  END IF;
END $$;

-- ============================================================================
-- RBAC & SESSION VALIDATION HELPERS
-- ============================================================================

CREATE OR REPLACE FUNCTION public._pms_role_has_permission(p_role TEXT, p_perm TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  IF p_perm IS NULL OR p_perm = '' THEN
    RETURN TRUE;
  END IF;

  IF p_role = 'super_admin' THEN
    RETURN TRUE;
  END IF;

  IF p_role = 'manager' THEN
    RETURN p_perm IN (
      'bookings:read', 'bookings:write', 'bookings:checkout', 'bookings:pdf', 'bookings:export',
      'housekeeping:read', 'housekeeping:create', 'housekeeping:execute',
      'issues:read', 'issues:create', 'issues:manage',
      'photos:upload', 'photos:read',
      'costs:read', 'costs:write',
      'finance:collect', 'finance:ar_read', 'finance:shift_read', 'finance:shift_write', 'finance:shift_manage',
      'finance:cashbook_read', 'finance:approve_refund', 'finance:approve_adjustment',
      'finance:transfer', 'finance:reconcile', 'finance:opening_balance', 'finance:export',
      'finance:payables_read', 'finance:payables_write', 'finance:payables_pay',
      'reports:daily', 'reports:management',
      'admin:backup', 'admin:restore', 'admin:reset'
    );
  END IF;

  IF p_role = 'reception' THEN
    RETURN p_perm IN (
      'bookings:read', 'bookings:write', 'bookings:checkout', 'bookings:pdf',
      'housekeeping:read', 'housekeeping:create',
      'issues:read', 'issues:create', 'issues:manage',
      'photos:upload', 'photos:read',
      'finance:collect', 'finance:ar_read', 'finance:shift_read', 'finance:shift_write',
      'reports:daily'
    );
  END IF;

  IF p_role = 'housekeeping' THEN
    RETURN p_perm IN (
      'housekeeping:read', 'housekeeping:execute',
      'issues:read', 'issues:create',
      'photos:upload', 'photos:read'
    );
  END IF;

  RETURN FALSE;
END;
$$;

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
  IF auth.uid() IS NOT NULL THEN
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

CREATE OR REPLACE FUNCTION public._pms_require_auth()
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public._pms_accounts_public_json(p_only_active BOOLEAN DEFAULT FALSE)
RETURNS JSONB
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    (
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', a.id,
          'username', a.username,
          'staffName', a.staff_name,
          'role', a.role,
          'active', a.active,
          'createdAt', a.created_at,
          'updatedAt', a.updated_at
        )
        ORDER BY
          CASE a.role
            WHEN 'super_admin' THEN 0
            WHEN 'manager' THEN 1
            WHEN 'reception' THEN 2
            ELSE 3
          END,
          a.staff_name ASC
      )
      FROM public.pms_staff_accounts a
      WHERE (NOT p_only_active OR a.active = TRUE)
    ),
    '[]'::jsonb
  );
$$;

CREATE OR REPLACE FUNCTION public._pms_touch_accounts_meta()
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
BEGIN
  INSERT INTO public.pms_meta (key, value, updated_at)
  VALUES ('staff_accounts_meta', jsonb_build_object('updatedAt', v_now), v_now)
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = v_now;
  RETURN v_now;
END;
$$;

CREATE OR REPLACE FUNCTION public._pms_current_bookings_json()
RETURNS JSONB
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    (SELECT jsonb_agg(payload ORDER BY checkin ASC, room_id ASC, id ASC) FROM public.pms_bookings),
    '[]'::jsonb
  );
$$;

CREATE OR REPLACE FUNCTION public._pms_bump_version(
  p_action TEXT,
  p_booking_id TEXT DEFAULT '',
  p_room_id TEXT DEFAULT '',
  p_actor TEXT DEFAULT ''
)
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_next INTEGER;
BEGIN
  SELECT COALESCE((value->>'version')::INTEGER, 0) + 1
    INTO v_next
    FROM public.pms_meta
   WHERE key = 'store_version';

  IF v_next IS NULL THEN
    v_next := 1;
  END IF;

  INSERT INTO public.pms_meta (key, value, updated_at)
  VALUES (
    'store_version',
    jsonb_build_object(
      'version', v_next,
      'action', p_action,
      'bookingId', COALESCE(p_booking_id, ''),
      'roomId', COALESCE(p_room_id, ''),
      'actor', COALESCE(p_actor, ''),
      'ts', now()
    ),
    now()
  )
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = now();

  RETURN v_next;
END;
$$;

CREATE OR REPLACE FUNCTION public._pms_save_rollback_and_backup(
  p_prev_bookings JSONB,
  p_next_bookings JSONB,
  p_action TEXT,
  p_summary TEXT,
  p_room_id TEXT DEFAULT '',
  p_guest_name TEXT DEFAULT '',
  p_confirmed_by TEXT DEFAULT ''
)
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  v_snap_id TEXT;
  v_now TIMESTAMPTZ := now();
  v_entry JSONB;
BEGIN
  INSERT INTO public.pms_meta (key, value, updated_at)
  VALUES ('rollback_snapshot', jsonb_build_object('savedAt', v_now, 'bookings', p_prev_bookings), v_now)
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = v_now;

  v_snap_id := 'snap_' || floor(extract(epoch FROM v_now) * 1000)::BIGINT::TEXT || '_' || substr(md5(random()::TEXT), 1, 5);
  v_entry := jsonb_build_object(
    'id', v_snap_id,
    'ts', v_now,
    'action', p_action,
    'summary', p_summary,
    'roomId', COALESCE(p_room_id, ''),
    'guestName', COALESCE(p_guest_name, ''),
    'confirmedBy', COALESCE(p_confirmed_by, ''),
    'count', jsonb_array_length(p_next_bookings),
    'bookings', p_next_bookings
  );

  INSERT INTO public.pms_auto_backups (id, ts, action, summary, count, payload)
  VALUES (v_snap_id, v_now, p_action, p_summary, jsonb_array_length(p_next_bookings), v_entry);

  DELETE FROM public.pms_auto_backups
   WHERE seq NOT IN (SELECT seq FROM public.pms_auto_backups ORDER BY seq DESC LIMIT 30);

  RETURN v_snap_id;
END;
$$;

CREATE OR REPLACE FUNCTION public._pms_append_audit(p_entry JSONB)
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_id TEXT := 'log_' || floor(extract(epoch FROM v_now) * 1000)::BIGINT::TEXT || '_' || substr(md5(random()::TEXT), 1, 5);
  v_full JSONB;
BEGIN
  v_full := jsonb_build_object('id', v_id, 'ts', v_now) || p_entry;
  INSERT INTO public.pms_audit_logs (id, ts, action, payload)
  VALUES (v_id, v_now, COALESCE(p_entry->>'action', 'UNKNOWN'), v_full);

  DELETE FROM public.pms_audit_logs
   WHERE seq NOT IN (SELECT seq FROM public.pms_audit_logs ORDER BY seq DESC LIMIT 300);

  RETURN v_full;
END;
$$;

-- ============================================================================
-- PUBLIC AUTH & PER-ACCOUNT MANAGEMENT RPCs
-- ============================================================================

-- A. Public active account list for Login dropdown (ZERO passwords, ZERO guest data)
CREATE OR REPLACE FUNCTION public.pms_public_accounts()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
BEGIN
  RETURN jsonb_build_object(
    'ok', true,
    'accounts', public._pms_accounts_public_json(TRUE)
  );
END;
$$;

-- B. Individual Staff Account Login (pgcrypto bcrypt + 30-day random SHA-256 session token)
CREATE OR REPLACE FUNCTION public.pms_staff_login(
  p_login TEXT,
  p_passcode TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_clean_login TEXT := BTRIM(COALESCE(p_login, ''));
  v_clean_pass TEXT := COALESCE(p_passcode, '');
  v_acc_id TEXT;
  v_acc_username TEXT;
  v_acc_name TEXT;
  v_acc_role TEXT;
  v_acc_active BOOLEAN;
  v_acc_hash TEXT;
  v_token TEXT;
  v_token_hash TEXT;
  v_expires TIMESTAMPTZ := now() + INTERVAL '30 days';
BEGIN
  IF v_clean_login = '' OR v_clean_pass = '' THEN
    RETURN jsonb_build_object(
      'ok', false, 'status', 400, 'code', 'MISSING_CREDENTIALS',
      'error', 'Vui lòng chọn hoặc nhập tên đăng nhập và mật khẩu.'
    );
  END IF;

  SELECT id, username, staff_name, role, active, password_hash
    INTO v_acc_id, v_acc_username, v_acc_name, v_acc_role, v_acc_active, v_acc_hash
    FROM public.pms_staff_accounts
   WHERE LOWER(username) = LOWER(v_clean_login)
      OR LOWER(staff_name) = LOWER(v_clean_login)
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok', false, 'status', 401, 'code', 'INVALID_CREDENTIALS',
      'error', 'Sai tên đăng nhập hoặc mật khẩu.'
    );
  END IF;

  IF NOT v_acc_active THEN
    RETURN jsonb_build_object(
      'ok', false, 'status', 403, 'code', 'ACCOUNT_LOCKED',
      'error', 'Tài khoản này đã bị Tổng quản lý chặn truy cập. Vui lòng liên hệ Tổng quản lý.'
    );
  END IF;

  IF crypt(v_clean_pass, v_acc_hash) <> v_acc_hash THEN
    RETURN jsonb_build_object(
      'ok', false, 'status', 401, 'code', 'INVALID_CREDENTIALS',
      'error', 'Sai tên đăng nhập hoặc mật khẩu.'
    );
  END IF;

  DELETE FROM public.pms_staff_sessions WHERE expires_at <= now();

  v_token := encode(gen_random_bytes(32), 'hex');
  v_token_hash := encode(digest(convert_to(v_token, 'UTF8'), 'sha256'), 'hex');

  INSERT INTO public.pms_staff_sessions (token_hash, account_id, expires_at)
  VALUES (v_token_hash, v_acc_id, v_expires);

  RETURN jsonb_build_object(
    'ok', true,
    'sessionToken', v_token,
    'expiresAt', floor(extract(epoch FROM v_expires))::BIGINT,
    'user', jsonb_build_object(
      'id', v_acc_id,
      'username', v_acc_username,
      'staffName', v_acc_name,
      'role', v_acc_role
    )
  );
END;
$$;

-- C. Logout (revoke session token)
CREATE OR REPLACE FUNCTION public.pms_staff_logout(p_session_token TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_clean_tok TEXT := BTRIM(COALESCE(p_session_token, ''));
BEGIN
  IF v_clean_tok <> '' THEN
    DELETE FROM public.pms_staff_sessions
     WHERE token_hash = encode(digest(convert_to(v_clean_tok, 'UTF8'), 'sha256'), 'hex');
  END IF;
  RETURN jsonb_build_object('ok', true);
END;
$$;

-- D. List Staff Accounts (Tổng quản lý — super_admin ONLY)
CREATE OR REPLACE FUNCTION public.pms_list_accounts(p_session_token TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
BEGIN
  PERFORM public._pms_require_session(p_session_token, 'accounts:manage');
  RETURN jsonb_build_object('ok', true, 'accounts', public._pms_accounts_public_json(FALSE));
END;
$$;

-- E. Create Staff Account & Password (Tổng quản lý — super_admin ONLY)
CREATE OR REPLACE FUNCTION public.pms_create_account(
  p_username TEXT,
  p_staff_name TEXT,
  p_role TEXT,
  p_passcode TEXT,
  p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_user TEXT := LOWER(regexp_replace(BTRIM(COALESCE(p_username, '')), '\s+', '', 'g'));
  v_name TEXT := LEFT(BTRIM(COALESCE(p_staff_name, '')), 80);
  v_pass TEXT := BTRIM(COALESCE(p_passcode, ''));
  v_role TEXT;
  v_id TEXT;
  v_now TIMESTAMPTZ := now();
BEGIN
  PERFORM public._pms_require_session(p_session_token, 'accounts:create');

  IF v_user = '' OR v_user !~ '^[a-z0-9._-]{3,60}$' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_USERNAME', 'error', 'Tên đăng nhập phải từ 3–60 ký tự (chữ không dấu, số, ., _, -).');
  END IF;
  IF v_name = '' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_NAME', 'error', 'Vui lòng nhập họ tên nhân viên.');
  END IF;
  IF char_length(v_pass) < 4 THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'WEAK_PASSWORD', 'error', 'Mật khẩu phải có ít nhất 4 ký tự.');
  END IF;

  v_role := CASE LOWER(BTRIM(COALESCE(p_role, 'reception')))
    WHEN 'super_admin' THEN 'super_admin'
    WHEN 'superadmin' THEN 'super_admin'
    WHEN 'tongquanly' THEN 'super_admin'
    WHEN 'tổng quản lý' THEN 'super_admin'
    WHEN 'manager' THEN 'manager'
    WHEN 'admin' THEN 'manager'
    WHEN 'quanly' THEN 'manager'
    WHEN 'quản lý' THEN 'manager'
    WHEN 'housekeeping' THEN 'housekeeping'
    WHEN 'hk' THEN 'housekeeping'
    WHEN 'buongphong' THEN 'housekeeping'
    WHEN 'buồng phòng' THEN 'housekeeping'
    ELSE 'reception'
  END;

  IF v_role = 'super_admin' THEN
    RETURN jsonb_build_object('ok', false, 'status', 403, 'code', 'SUPER_ADMIN_UNIQUE', 'error', 'Hệ thống chỉ cho phép duy nhất 1 tài khoản Tổng quản lý.');
  END IF;

  IF EXISTS (SELECT 1 FROM public.pms_staff_accounts WHERE LOWER(username) = v_user) THEN
    RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'DUPLICATE_USERNAME', 'error', 'Tên đăng nhập "' || v_user || '" đã tồn tại.');
  END IF;

  v_id := 'acc_' || floor(extract(epoch FROM v_now) * 1000)::BIGINT::TEXT || '_' || substr(md5(random()::TEXT), 1, 5);
  INSERT INTO public.pms_staff_accounts (id, username, staff_name, role, active, password_hash, created_at, updated_at)
  VALUES (v_id, v_user, v_name, v_role, TRUE, crypt(v_pass, gen_salt('bf', 10)), v_now, v_now);

  PERFORM public._pms_touch_accounts_meta();

  RETURN jsonb_build_object(
    'ok', true,
    'account', jsonb_build_object(
      'id', v_id, 'username', v_user, 'staffName', v_name,
      'role', v_role, 'active', true, 'createdAt', v_now, 'updatedAt', v_now
    ),
    'accounts', public._pms_accounts_public_json(FALSE)
  );
END;
$$;

-- F. Update Account / Change Password / Block or Unblock Access (Tổng quản lý — super_admin ONLY)
CREATE OR REPLACE FUNCTION public.pms_update_account(
  p_account_id TEXT,
  p_staff_name TEXT DEFAULT NULL,
  p_role TEXT DEFAULT NULL,
  p_active BOOLEAN DEFAULT NULL,
  p_passcode TEXT DEFAULT NULL,
  p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_cur_id TEXT;
  v_cur_user TEXT;
  v_cur_name TEXT;
  v_cur_role TEXT;
  v_cur_active BOOLEAN;
  v_cur_hash TEXT;
  v_cur_created TIMESTAMPTZ;
  v_next_name TEXT;
  v_next_role TEXT;
  v_next_active BOOLEAN;
  v_next_hash TEXT;
  v_clean_pass TEXT;
  v_now TIMESTAMPTZ := now();
BEGIN
  PERFORM public._pms_require_session(p_session_token, 'accounts:manage');

  SELECT id, username, staff_name, role, active, password_hash, created_at
    INTO v_cur_id, v_cur_user, v_cur_name, v_cur_role, v_cur_active, v_cur_hash, v_cur_created
    FROM public.pms_staff_accounts
   WHERE id = BTRIM(COALESCE(p_account_id, ''))
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'NOT_FOUND', 'error', 'Không tìm thấy tài khoản nhân viên.');
  END IF;

  v_next_name := CASE WHEN p_staff_name IS NOT NULL THEN LEFT(BTRIM(p_staff_name), 80) ELSE v_cur_name END;
  IF v_next_name = '' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_NAME', 'error', 'Họ tên nhân viên không được để trống.');
  END IF;

  v_next_role := CASE WHEN p_role IS NOT NULL THEN
    CASE LOWER(BTRIM(p_role))
      WHEN 'super_admin' THEN 'super_admin'
      WHEN 'superadmin' THEN 'super_admin'
      WHEN 'tongquanly' THEN 'super_admin'
      WHEN 'tổng quản lý' THEN 'super_admin'
      WHEN 'manager' THEN 'manager'
      WHEN 'admin' THEN 'manager'
      WHEN 'quanly' THEN 'manager'
      WHEN 'quản lý' THEN 'manager'
      WHEN 'housekeeping' THEN 'housekeeping'
      WHEN 'hk' THEN 'housekeeping'
      WHEN 'buongphong' THEN 'housekeeping'
      WHEN 'buồng phòng' THEN 'housekeeping'
      ELSE 'reception'
    END
  ELSE v_cur_role END;

  v_next_active := COALESCE(p_active, v_cur_active);

  IF v_cur_role = 'super_admin' THEN
    IF NOT v_next_active THEN
      RETURN jsonb_build_object('ok', false, 'status', 403, 'code', 'SUPER_ADMIN_PROTECTED', 'error', 'Không thể chặn truy cập hoặc khóa tài khoản Tổng quản lý duy nhất.');
    END IF;
    IF v_next_role <> 'super_admin' THEN
      RETURN jsonb_build_object('ok', false, 'status', 403, 'code', 'SUPER_ADMIN_PROTECTED', 'error', 'Không thể thay đổi vai trò của tài khoản Tổng quản lý duy nhất.');
    END IF;
  ELSIF v_next_role = 'super_admin' THEN
    RETURN jsonb_build_object('ok', false, 'status', 403, 'code', 'SUPER_ADMIN_UNIQUE', 'error', 'Hệ thống chỉ cho phép duy nhất 1 tài khoản Tổng quản lý.');
  END IF;

  v_clean_pass := BTRIM(COALESCE(p_passcode, ''));
  IF v_clean_pass <> '' THEN
    IF char_length(v_clean_pass) < 4 THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'WEAK_PASSWORD', 'error', 'Mật khẩu mới phải có ít nhất 4 ký tự.');
    END IF;
    v_next_hash := crypt(v_clean_pass, gen_salt('bf', 10));
  ELSE
    v_next_hash := v_cur_hash;
  END IF;

  UPDATE public.pms_staff_accounts
     SET staff_name = v_next_name,
         role = v_next_role,
         active = v_next_active,
         password_hash = v_next_hash,
         updated_at = v_now
   WHERE id = v_cur_id;

  -- Immediately revoke all active sessions when blocking an account
  IF NOT v_next_active THEN
    DELETE FROM public.pms_staff_sessions WHERE account_id = v_cur_id;
  END IF;

  PERFORM public._pms_touch_accounts_meta();

  RETURN jsonb_build_object(
    'ok', true,
    'account', jsonb_build_object(
      'id', v_cur_id, 'username', v_cur_user, 'staffName', v_next_name,
      'role', v_next_role, 'active', v_next_active, 'createdAt', v_cur_created, 'updatedAt', v_now
    ),
    'accounts', public._pms_accounts_public_json(FALSE)
  );
END;
$$;

-- G. Permanently Delete Staff Account (Tổng quản lý — super_admin ONLY)
CREATE OR REPLACE FUNCTION public.pms_delete_account(
  p_account_id TEXT,
  p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_cur_id TEXT;
  v_cur_user TEXT;
  v_cur_name TEXT;
  v_cur_role TEXT;
  v_cur_active BOOLEAN;
  v_cur_created TIMESTAMPTZ;
  v_cur_updated TIMESTAMPTZ;
BEGIN
  PERFORM public._pms_require_session(p_session_token, 'accounts:delete');

  SELECT id, username, staff_name, role, active, created_at, updated_at
    INTO v_cur_id, v_cur_user, v_cur_name, v_cur_role, v_cur_active, v_cur_created, v_cur_updated
    FROM public.pms_staff_accounts
   WHERE id = BTRIM(COALESCE(p_account_id, ''))
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'NOT_FOUND', 'error', 'Không tìm thấy tài khoản cần xóa.');
  END IF;

  IF v_cur_role = 'super_admin' THEN
    RETURN jsonb_build_object('ok', false, 'status', 403, 'code', 'SUPER_ADMIN_PROTECTED', 'error', 'Không thể xóa tài khoản Tổng quản lý duy nhất.');
  END IF;

  -- Cascades immediately to pms_staff_sessions, signing the user out instantly!
  DELETE FROM public.pms_staff_accounts WHERE id = v_cur_id;
  PERFORM public._pms_touch_accounts_meta();

  RETURN jsonb_build_object(
    'ok', true,
    'deleted', jsonb_build_object(
      'id', v_cur_id, 'username', v_cur_user, 'staffName', v_cur_name,
      'role', v_cur_role, 'active', v_cur_active, 'createdAt', v_cur_created, 'updatedAt', v_cur_updated
    ),
    'accounts', public._pms_accounts_public_json(FALSE)
  );
END;
$$;

-- ============================================================================
-- INTERNAL FINANCE LEDGER HELPERS (v1.9.0 — Server-Authoritative Per-Op RPCs)
-- ============================================================================

CREATE OR REPLACE FUNCTION public._pms_default_finance_state()
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT jsonb_build_object(
    'version', 3,
    'ledgerVersion', 0,
    'voucherSeq', 0,
    'transactions', '[]'::jsonb,
    'openingBalances', '[]'::jsonb,
    'reconciliationChecks', '[]'::jsonb,
    'supplierInvoices', '[]'::jsonb,
    'cashShifts', '[]'::jsonb,
    'syncLogs', '[]'::jsonb,
    'migrationHistory', '[]'::jsonb,
    'updatedAt', ''
  );
$$;

CREATE OR REPLACE FUNCTION public._pms_read_finance_state()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_raw JSONB;
  v_base JSONB := public._pms_default_finance_state();
BEGIN
  SELECT value INTO v_raw FROM public.pms_meta WHERE key = 'finance_ledger_v1';
  IF v_raw IS NULL OR jsonb_typeof(v_raw) <> 'object' THEN
    RETURN v_base;
  END IF;
  RETURN jsonb_build_object(
    'version', COALESCE((v_raw->>'version')::INTEGER, 3),
    'ledgerVersion', GREATEST(0, COALESCE((v_raw->>'ledgerVersion')::INTEGER, 0)),
    'voucherSeq', GREATEST(
      COALESCE((v_raw->>'voucherSeq')::INTEGER, 0),
      CASE WHEN jsonb_typeof(v_raw->'transactions') = 'array' THEN jsonb_array_length(v_raw->'transactions') ELSE 0 END
    ),
    'transactions', CASE WHEN jsonb_typeof(v_raw->'transactions') = 'array' THEN v_raw->'transactions' ELSE '[]'::jsonb END,
    'openingBalances', CASE WHEN jsonb_typeof(v_raw->'openingBalances') = 'array' THEN v_raw->'openingBalances' ELSE '[]'::jsonb END,
    'reconciliationChecks', CASE WHEN jsonb_typeof(v_raw->'reconciliationChecks') = 'array' THEN v_raw->'reconciliationChecks' ELSE '[]'::jsonb END,
    'supplierInvoices', CASE WHEN jsonb_typeof(v_raw->'supplierInvoices') = 'array' THEN v_raw->'supplierInvoices' ELSE '[]'::jsonb END,
    'cashShifts', CASE WHEN jsonb_typeof(v_raw->'cashShifts') = 'array' THEN v_raw->'cashShifts' ELSE '[]'::jsonb END,
    'syncLogs', CASE WHEN jsonb_typeof(v_raw->'syncLogs') = 'array' THEN v_raw->'syncLogs' ELSE '[]'::jsonb END,
    'migrationHistory', CASE WHEN jsonb_typeof(v_raw->'migrationHistory') = 'array' THEN v_raw->'migrationHistory' ELSE '[]'::jsonb END,
    'updatedAt', COALESCE(v_raw->>'updatedAt', '')
  );
END;
$$;

CREATE OR REPLACE FUNCTION public._pms_write_finance_state(
  p_finance JSONB,
  p_action TEXT DEFAULT 'FINANCE_OP',
  p_actor TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_next_ver INTEGER := GREATEST(0, COALESCE((p_finance->>'ledgerVersion')::INTEGER, 0)) + 1;
  v_next JSONB;
  v_store_ver INTEGER;
BEGIN
  v_next := jsonb_set(
    jsonb_set(p_finance, '{ledgerVersion}', to_jsonb(v_next_ver), true),
    '{updatedAt}', to_jsonb(v_now_txt), true
  );

  INSERT INTO public.pms_meta (key, value, updated_at)
  VALUES ('finance_ledger_v1', v_next, now())
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = now();

  v_store_ver := public._pms_bump_version(COALESCE(NULLIF(p_action, ''), 'FINANCE_OP'), '', '', COALESCE(p_actor, ''));
  RETURN jsonb_build_object('financeState', v_next, 'storeVersion', v_store_ver);
END;
$$;

CREATE OR REPLACE FUNCTION public._pms_filter_finance_for_role(
  p_finance JSONB,
  p_role TEXT,
  p_username TEXT DEFAULT '',
  p_staff_name TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_user_l TEXT := LOWER(BTRIM(COALESCE(p_username, '')));
  v_name_l TEXT := LOWER(BTRIM(COALESCE(p_staff_name, '')));
  v_latest_confirmed_id TEXT := '';
  v_txs JSONB := '[]'::jsonb;
  v_shifts JSONB := '[]'::jsonb;
  v_openings JSONB := '[]'::jsonb;
  v_checks JSONB := '[]'::jsonb;
BEGIN
  IF p_role = 'housekeeping' THEN
    RETURN NULL;
  END IF;
  IF p_role <> 'reception' THEN
    RETURN p_finance;
  END IF;

  -- Latest confirmed cash_frontdesk shift for opening carry-forward context
  SELECT s->>'id'
    INTO v_latest_confirmed_id
    FROM jsonb_array_elements(COALESCE(p_finance->'cashShifts', '[]'::jsonb)) AS s
   WHERE s->>'fundId' = 'cash_frontdesk'
     AND s->>'status' = 'confirmed'
   ORDER BY COALESCE(s->>'confirmedAt', s->>'closedAt', s->>'openedAt', '') DESC
   LIMIT 1;

  SELECT COALESCE(jsonb_agg(s), '[]'::jsonb)
    INTO v_shifts
    FROM jsonb_array_elements(COALESCE(p_finance->'cashShifts', '[]'::jsonb)) AS s
   WHERE s->>'fundId' = 'cash_frontdesk'
     AND (
       s->>'status' IN ('open', 'pending_handover')
       OR (v_latest_confirmed_id IS NOT NULL AND v_latest_confirmed_id <> '' AND s->>'id' = v_latest_confirmed_id)
       OR (v_user_l <> '' AND (LOWER(COALESCE(s->>'outgoingUsername', '')) = v_user_l OR LOWER(COALESCE(s->>'incomingUsername', '')) = v_user_l))
       OR (v_name_l <> '' AND (
            LOWER(COALESCE(s->>'outgoingStaffName', '')) = v_name_l
         OR LOWER(COALESCE(s->>'incomingStaffName', '')) = v_name_l
         OR LOWER(COALESCE(s->>'targetIncomingStaffName', '')) = v_name_l
       ))
     );

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb)
    INTO v_txs
    FROM jsonb_array_elements(COALESCE(p_finance->'transactions', '[]'::jsonb)) AS t
   WHERE t->>'txType' IN ('customer_payment', 'customer_refund', 'legacy_payment', 'legacy_opening')
      OR t->>'fundId' = 'cash_frontdesk'
      OR t->>'fromFundId' = 'cash_frontdesk'
      OR t->>'toFundId' = 'cash_frontdesk';

  SELECT COALESCE(jsonb_agg(o), '[]'::jsonb)
    INTO v_openings
    FROM jsonb_array_elements(COALESCE(p_finance->'openingBalances', '[]'::jsonb)) AS o
   WHERE o->>'fundId' = 'cash_frontdesk';

  SELECT COALESCE(jsonb_agg(c), '[]'::jsonb)
    INTO v_checks
    FROM jsonb_array_elements(COALESCE(p_finance->'reconciliationChecks', '[]'::jsonb)) AS c
   WHERE c->>'fundId' = 'cash_frontdesk';

  RETURN jsonb_build_object(
    'version', COALESCE((p_finance->>'version')::INTEGER, 3),
    'ledgerVersion', COALESCE((p_finance->>'ledgerVersion')::INTEGER, 0),
    'voucherSeq', COALESCE((p_finance->>'voucherSeq')::INTEGER, 0),
    'transactions', v_txs,
    'supplierInvoices', '[]'::jsonb,
    'cashShifts', v_shifts,
    'openingBalances', v_openings,
    'reconciliationChecks', v_checks,
    'syncLogs', '[]'::jsonb,
    'migrationHistory', '[]'::jsonb,
    'updatedAt', COALESCE(p_finance->>'updatedAt', '')
  );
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
    v_code := v_prefix || '-' || v_ym || '-' || LPAD(v_seq::TEXT, 4, '0');
    SELECT EXISTS(
      SELECT 1
        FROM jsonb_array_elements(COALESCE(p_finance->'transactions', '[]'::jsonb)) AS t
       WHERE t->>'voucherNo' = v_code OR t->>'voucherCode' = v_code
    ) INTO v_exists;
  END LOOP;

  RETURN jsonb_build_object('voucherCode', v_code, 'voucherSeq', v_seq);
END;
$$;

CREATE OR REPLACE FUNCTION public._pms_active_open_shift_id(
  p_finance JSONB,
  p_fund_id TEXT DEFAULT 'cash_frontdesk'
)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE((
    SELECT s->>'id'
      FROM jsonb_array_elements(COALESCE(p_finance->'cashShifts', '[]'::jsonb)) AS s
     WHERE s->>'fundId' = p_fund_id AND s->>'status' = 'open'
     ORDER BY COALESCE(s->>'openedAt', '') DESC
     LIMIT 1
  ), '');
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
     WHERE LOWER(COALESCE(t->>'groupCode', '')) = LOWER(BTRIM(p_group_code))
       AND COALESCE(t->>'status', 'posted') <> 'voided';

    v_rem := GREATEST(0, ROUND(v_net));
    FOR v_booking IN
      SELECT id, payload FROM public.pms_bookings
       WHERE LOWER(COALESCE(payload->>'groupCode', '')) = LOWER(BTRIM(p_group_code))
       ORDER BY checkin ASC, room_id ASC, id ASC
    LOOP
      v_total := GREATEST(0, COALESCE((v_booking.payload->>'totalAmount')::NUMERIC, 0) + COALESCE((v_booking.payload->>'serviceAmount')::NUMERIC, 0));
      v_alloc := LEAST(v_rem, v_total);
      v_rem := GREATEST(0, v_rem - v_alloc);
      UPDATE public.pms_bookings
         SET payload = jsonb_set(
               jsonb_set(payload, '{paidAmount}', to_jsonb(ROUND(v_alloc)::BIGINT), true),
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
       SET payload = jsonb_set(
             jsonb_set(payload, '{paidAmount}', to_jsonb(GREATEST(0, ROUND(v_net))::BIGINT), true),
             '{ledgerManaged}', 'true'::jsonb, true
           ),
           updated_at = now()
     WHERE id = p_booking_id;
  END IF;
END;
$$;

-- ============================================================================
-- CORE PMS DATA & SYNC RPCs (Role-Filtered & Protected by Session Token or JWT)
-- Drop legacy 0-token overloads first so PostgREST has zero overload ambiguity!
-- ============================================================================

DROP FUNCTION IF EXISTS public.pms_get_state();
DROP FUNCTION IF EXISTS public.pms_save_booking(JSONB, INTEGER, TEXT, TEXT, TEXT, JSONB);
DROP FUNCTION IF EXISTS public.pms_delete_booking(TEXT, INTEGER, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.pms_replace_all(JSONB, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.pms_rollback_last(TEXT);
DROP FUNCTION IF EXISTS public.pms_restore_autobackup(TEXT, TEXT);

-- 1. Role-Filtered Full State Snapshot (Housekeeping receives ZERO guest PII/prices/finance!)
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

-- 1b. Lightweight Sync & Live Revocation Probe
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
    'user', v_session
  );
END;
$$;

-- 1c. RBAC-Protected Meta Persistence (Operating Costs, Housekeeping, Maintenance Issues ONLY)
-- SECURITY (v1.9.0): finance_ledger_v1 whole-blob overwrite is PERMANENTLY REMOVED!
-- All finance mutations MUST go through atomic per-operation pms_finance_* RPCs or pms_restore_full_backup.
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

  INSERT INTO public.pms_meta (key, value, updated_at)
  VALUES (p_key, COALESCE(p_value, '{}'::jsonb), v_now)
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = v_now;

  RETURN jsonb_build_object('ok', true, 'key', p_key, 'updatedAt', v_now);
END;
$$;

-- 2. Atomic Create / Update Booking (Idempotency + Optimistic Revision + Room/Dorm Conflict Lock)
CREATE OR REPLACE FUNCTION public.pms_save_booking(
  p_booking JSONB,
  p_expected_revision INTEGER DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL,
  p_actor_name TEXT DEFAULT '',
  p_audit_summary TEXT DEFAULT '',
  p_audit_changes JSONB DEFAULT '[]'::jsonb,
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
  v_id TEXT;
  v_room_id TEXT;
  v_ci TEXT;
  v_co TEXT;
  v_is_create BOOLEAN;
  v_idem TEXT;
  v_has_existing BOOLEAN := FALSE;
  v_existing_rev INTEGER := 0;
  v_existing_payload JSONB := NULL;
  v_existing_idem TEXT := NULL;
  v_dup_payload JSONB := NULL;
  v_conflict_payload JSONB := NULL;
  v_prev_bookings JSONB;
  v_next_bookings JSONB;
  v_new_rev INTEGER;
  v_record JSONB;
  v_snap_id TEXT;
  v_audit JSONB;
  v_store_ver INTEGER;
  v_new_slots INTEGER[];
  v_action TEXT;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'bookings:write');
  v_actor := COALESCE(NULLIF(BTRIM(p_actor_name), ''), v_session->>'staffName', '');
  PERFORM pg_advisory_xact_lock(72839104);

  v_id := NULLIF(BTRIM(COALESCE(p_booking->>'id', '')), '');
  v_is_create := (v_id IS NULL);
  v_idem := NULLIF(BTRIM(COALESCE(p_idempotency_key, p_booking->>'idempotencyKey', '')), '');

  -- Idempotency check on new booking creation
  IF v_is_create AND v_idem IS NOT NULL THEN
    SELECT payload INTO v_dup_payload FROM public.pms_bookings WHERE idempotency_key = v_idem LIMIT 1;
    IF FOUND THEN
      SELECT COALESCE((value->>'version')::INTEGER, 0) INTO v_store_ver FROM public.pms_meta WHERE key = 'store_version';
      RETURN jsonb_build_object(
        'ok', true,
        'idempotentHit', true,
        'booking', v_dup_payload,
        'bookings', public._pms_current_bookings_json(),
        'storeVersion', COALESCE(v_store_ver, 0)
      );
    END IF;
  END IF;

  v_room_id := BTRIM(COALESCE(p_booking->>'roomId', ''));
  v_ci := BTRIM(COALESCE(p_booking->>'checkin', ''));
  v_co := BTRIM(COALESCE(p_booking->>'checkout', ''));

  IF v_room_id = '' OR v_ci = '' OR v_co = '' OR v_co <= v_ci THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'VALIDATION_ERROR', 'error', 'Thông tin phòng hoặc ngày nhận/trả không hợp lệ.');
  END IF;

  -- Check existing record & optimistic revision lock
  IF NOT v_is_create THEN
    SELECT revision, payload, idempotency_key
      INTO v_existing_rev, v_existing_payload, v_existing_idem
      FROM public.pms_bookings
     WHERE id = v_id;
    IF FOUND THEN
      v_has_existing := TRUE;
      IF p_expected_revision IS NOT NULL AND v_existing_rev <> p_expected_revision THEN
        SELECT COALESCE((value->>'version')::INTEGER, 0) INTO v_store_ver FROM public.pms_meta WHERE key = 'store_version';
        RETURN jsonb_build_object(
          'ok', false,
          'status', 409,
          'code', 'CONFLICT_STALE_EDIT',
          'currentBooking', v_existing_payload,
          'storeVersion', COALESCE(v_store_ver, 0),
          'error', 'Đặt phòng này vừa được cập nhật ở thiết bị khác. Nội dung bạn đang nhập vẫn được giữ lại để đối chiếu.'
        );
      END IF;
    END IF;
  END IF;

  -- Check Overbooking inside transaction lock
  IF v_room_id <> 'DORM' THEN
    SELECT payload INTO v_conflict_payload
      FROM public.pms_bookings
     WHERE room_id = v_room_id
       AND (v_id IS NULL OR id <> v_id)
       AND checkin < v_co
       AND checkout > v_ci
     LIMIT 1;
    IF FOUND THEN
      SELECT COALESCE((value->>'version')::INTEGER, 0) INTO v_store_ver FROM public.pms_meta WHERE key = 'store_version';
      RETURN jsonb_build_object(
        'ok', false,
        'status', 409,
        'code', 'CONFLICT_OVERBOOKING',
        'storeVersion', COALESCE(v_store_ver, 0),
        'error', 'Phòng ' || v_room_id || ' đã có khách "' || COALESCE(v_conflict_payload->>'guestName', '') || '" trong khoảng ngày này.'
      );
    END IF;
  ELSE
    SELECT ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_booking->'slots', '[]'::jsonb))::INTEGER) INTO v_new_slots;
    IF v_new_slots IS NULL OR array_length(v_new_slots, 1) IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'VALIDATION_ERROR', 'error', 'Vui lòng chọn ít nhất 1 slot Dorm (1-8).');
    END IF;
    SELECT b.payload INTO v_conflict_payload
      FROM public.pms_bookings b
     WHERE b.room_id = 'DORM'
       AND (v_id IS NULL OR b.id <> v_id)
       AND b.checkin < v_co
       AND b.checkout > v_ci
       AND EXISTS (
         SELECT 1
           FROM jsonb_array_elements_text(COALESCE(b.payload->'slots', '[]'::jsonb)) AS s(val)
          WHERE s.val::INTEGER = ANY(v_new_slots)
       )
     LIMIT 1;
    IF FOUND THEN
      SELECT COALESCE((value->>'version')::INTEGER, 0) INTO v_store_ver FROM public.pms_meta WHERE key = 'store_version';
      RETURN jsonb_build_object(
        'ok', false,
        'status', 409,
        'code', 'CONFLICT_OVERBOOKING',
        'storeVersion', COALESCE(v_store_ver, 0),
        'error', 'Một hoặc nhiều slot Dorm đã bị đặt bởi "' || COALESCE(v_conflict_payload->>'guestName', '') || '" trong khoảng ngày này.'
      );
    END IF;
  END IF;

  v_prev_bookings := public._pms_current_bookings_json();

  IF NOT v_has_existing THEN
    IF v_id IS NULL THEN
      v_id := 'bk_' || floor(extract(epoch FROM now()) * 1000)::BIGINT::TEXT || '_' || substr(md5(random()::TEXT), 1, 6);
    END IF;
    v_new_rev := 1;
    v_action := 'CREATE';
  ELSE
    v_new_rev := v_existing_rev + 1;
    v_action := 'UPDATE';
  END IF;

  v_record := p_booking || jsonb_build_object(
    'id', v_id,
    'revision', v_new_rev,
    'updatedAt', now(),
    'createdAt', COALESCE(CASE WHEN v_has_existing THEN v_existing_payload->>'createdAt' ELSE NULL END, p_booking->>'createdAt', now()::TEXT)
  );
  IF NOT v_has_existing AND v_idem IS NOT NULL THEN
    v_record := v_record || jsonb_build_object('idempotencyKey', v_idem);
  END IF;

  INSERT INTO public.pms_bookings (id, room_id, checkin, checkout, revision, idempotency_key, payload, updated_at, updated_by)
  VALUES (
    v_id, v_room_id, v_ci, v_co, v_new_rev,
    CASE WHEN NOT v_has_existing THEN v_idem ELSE v_existing_idem END,
    v_record, now(), v_actor
  )
  ON CONFLICT (id) DO UPDATE
    SET room_id = EXCLUDED.room_id,
        checkin = EXCLUDED.checkin,
        checkout = EXCLUDED.checkout,
        revision = EXCLUDED.revision,
        payload = EXCLUDED.payload,
        updated_at = now(),
        updated_by = EXCLUDED.updated_by;

  v_next_bookings := public._pms_current_bookings_json();
  v_store_ver := public._pms_bump_version(v_action, v_id, v_room_id, v_actor);
  v_snap_id := public._pms_save_rollback_and_backup(
    v_prev_bookings,
    v_next_bookings,
    v_action,
    COALESCE(NULLIF(p_audit_summary, ''), (CASE WHEN v_has_existing THEN 'Cập nhật' ELSE 'Đặt mới' END) || ' P.' || v_room_id || ' — ' || COALESCE(v_record->>'guestName', '')),
    v_room_id,
    COALESCE(v_record->>'guestName', ''),
    COALESCE(v_record->>'confirmedBy', v_actor, '')
  );

  v_audit := public._pms_append_audit(jsonb_build_object(
    'action', v_action,
    'bookingId', v_id,
    'roomId', v_room_id,
    'guestName', COALESCE(v_record->>'guestName', ''),
    'confirmedBy', COALESCE(v_record->>'confirmedBy', ''),
    'actor', v_actor,
    'totalAmount', COALESCE((v_record->>'totalAmount')::NUMERIC, 0),
    'paidAmount', COALESCE((v_record->>'paidAmount')::NUMERIC, 0),
    'changes', COALESCE(p_audit_changes, '[]'::jsonb),
    'snapshotId', v_snap_id,
    'summary', COALESCE(NULLIF(p_audit_summary, ''), 'Lưu đặt phòng P.' || v_room_id)
  ));

  RETURN jsonb_build_object(
    'ok', true,
    'isUpdate', v_has_existing,
    'booking', v_record,
    'bookings', v_next_bookings,
    'snapshotId', v_snap_id,
    'auditEntry', v_audit,
    'storeVersion', v_store_ver
  );
END;
$$;

-- 3. Atomic Delete Booking
CREATE OR REPLACE FUNCTION public.pms_delete_booking(
  p_booking_id TEXT,
  p_expected_revision INTEGER DEFAULT NULL,
  p_actor_name TEXT DEFAULT '',
  p_audit_summary TEXT DEFAULT '',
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
  v_target RECORD;
  v_prev_bookings JSONB;
  v_next_bookings JSONB;
  v_store_ver INTEGER;
  v_snap_id TEXT;
  v_audit JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'bookings:write');
  v_actor := COALESCE(NULLIF(BTRIM(p_actor_name), ''), v_session->>'staffName', '');
  PERFORM pg_advisory_xact_lock(72839104);

  SELECT * INTO v_target FROM public.pms_bookings WHERE id = p_booking_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'NOT_FOUND', 'error', 'Đặt phòng không tồn tại hoặc đã bị xóa ở thiết bị khác.');
  END IF;

  IF p_expected_revision IS NOT NULL AND v_target.revision <> p_expected_revision THEN
    SELECT COALESCE((value->>'version')::INTEGER, 0) INTO v_store_ver FROM public.pms_meta WHERE key = 'store_version';
    RETURN jsonb_build_object(
      'ok', false, 'status', 409, 'code', 'CONFLICT_STALE_EDIT',
      'currentBooking', v_target.payload, 'storeVersion', COALESCE(v_store_ver, 0),
      'error', 'Đặt phòng này vừa được chỉnh sửa ở thiết bị khác. Vui lòng xem bản mới nhất trước khi xóa.'
    );
  END IF;

  v_prev_bookings := public._pms_current_bookings_json();
  DELETE FROM public.pms_bookings WHERE id = p_booking_id;
  v_next_bookings := public._pms_current_bookings_json();
  v_store_ver := public._pms_bump_version('DELETE', p_booking_id, v_target.room_id, v_actor);
  v_snap_id := public._pms_save_rollback_and_backup(
    v_prev_bookings, v_next_bookings, 'DELETE',
    COALESCE(NULLIF(p_audit_summary, ''), 'Xóa đặt phòng P.' || v_target.room_id || ' — ' || COALESCE(v_target.payload->>'guestName', '')),
    v_target.room_id, COALESCE(v_target.payload->>'guestName', ''), COALESCE(v_target.payload->>'confirmedBy', v_actor, '')
  );
  v_audit := public._pms_append_audit(jsonb_build_object(
    'action', 'DELETE',
    'bookingId', v_target.id,
    'roomId', v_target.room_id,
    'guestName', COALESCE(v_target.payload->>'guestName', ''),
    'confirmedBy', COALESCE(v_target.payload->>'confirmedBy', ''),
    'actor', v_actor,
    'snapshotId', v_snap_id,
    'summary', COALESCE(NULLIF(p_audit_summary, ''), 'Xóa đặt phòng P.' || v_target.room_id)
  ));

  RETURN jsonb_build_object(
    'ok', true,
    'deleted', v_target.payload,
    'bookings', v_next_bookings,
    'snapshotId', v_snap_id,
    'auditEntry', v_audit,
    'storeVersion', v_store_ver
  );
END;
$$;

-- 4. Atomic Replace All (used by Validated Import, Rollback, Auto-Backup Restore)
CREATE OR REPLACE FUNCTION public.pms_replace_all(
  p_bookings JSONB,
  p_action TEXT DEFAULT 'RESTORE',
  p_summary TEXT DEFAULT 'Khôi phục dữ liệu đặt phòng',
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
  v_prev_bookings JSONB;
  v_next_bookings JSONB;
  v_store_ver INTEGER;
  v_snap_id TEXT;
  v_audit JSONB;
  v_item JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'admin:restore');
  v_actor := COALESCE(NULLIF(BTRIM(p_actor_name), ''), v_session->>'staffName', '');
  PERFORM pg_advisory_xact_lock(72839104);

  IF p_bookings IS NULL OR jsonb_typeof(p_bookings) <> 'array' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_IMPORT', 'error', 'Danh sách đặt phòng không hợp lệ.');
  END IF;

  v_prev_bookings := public._pms_current_bookings_json();
  DELETE FROM public.pms_bookings WHERE id IS NOT NULL;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_bookings) LOOP
    INSERT INTO public.pms_bookings (id, room_id, checkin, checkout, revision, idempotency_key, payload, updated_at, updated_by)
    VALUES (
      v_item->>'id',
      v_item->>'roomId',
      v_item->>'checkin',
      v_item->>'checkout',
      COALESCE((v_item->>'revision')::INTEGER, 1),
      NULLIF(BTRIM(COALESCE(v_item->>'idempotencyKey', '')), ''),
      v_item,
      now(),
      v_actor
    );
  END LOOP;

  v_next_bookings := public._pms_current_bookings_json();
  v_store_ver := public._pms_bump_version(COALESCE(p_action, 'RESTORE'), '', '', v_actor);
  v_snap_id := public._pms_save_rollback_and_backup(v_prev_bookings, v_next_bookings, COALESCE(p_action, 'RESTORE'), p_summary, '', '', v_actor);
  v_audit := public._pms_append_audit(jsonb_build_object(
    'action', COALESCE(p_action, 'RESTORE'),
    'actor', v_actor,
    'snapshotId', v_snap_id,
    'summary', p_summary
  ));

  RETURN jsonb_build_object(
    'ok', true,
    'bookings', v_next_bookings,
    'snapshotId', v_snap_id,
    'auditEntry', v_audit,
    'storeVersion', v_store_ver
  );
END;
$$;

-- 5. Rollback Last Change (Restores bookings + financeState + operatingCosts + HK/Issues if captured in rollback snapshot)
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

-- 6. Restore Specific Auto-Backup Snapshot
CREATE OR REPLACE FUNCTION public.pms_restore_autobackup(
  p_snapshot_id TEXT,
  p_actor_name TEXT DEFAULT '',
  p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_snap JSONB;
  v_bookings JSONB;
BEGIN
  PERFORM public._pms_require_session(p_session_token, 'admin:restore');
  SELECT payload INTO v_snap FROM public.pms_auto_backups WHERE id = p_snapshot_id LIMIT 1;
  IF v_snap IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'NOT_FOUND', 'error', 'Không tìm thấy mốc sao lưu tự động tương ứng.');
  END IF;
  v_bookings := v_snap->'bookings';
  RETURN public.pms_replace_all(
    v_bookings,
    'AUTOBACKUP_RESTORE',
    'Khôi phục về mốc sao lưu tự động (' || jsonb_array_length(v_bookings) || ' đơn — ' || COALESCE(v_snap->>'summary', '') || ').',
    p_actor_name,
    p_session_token
  );
END;
$$;

-- ============================================================================
-- 7. SERVER-AUTHORITATIVE PER-OPERATION FINANCE & ATOMIC BACKUP RESTORE RPCs (v1.9.0)
-- Every write acquires pg_advisory_xact_lock(72839104), checks RBAC + idempotency +
-- server-side balances, and returns role-filtered financeState.
-- ============================================================================

-- 7.1 Idempotency Lookup (TX or Cash Shift — safe to call after reconnect / reload!)
CREATE OR REPLACE FUNCTION public.pms_finance_lookup_idempotency(
  p_key TEXT,
  p_kind TEXT DEFAULT 'tx',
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
  v_key TEXT := BTRIM(COALESCE(p_key, ''));
  v_fin JSONB;
  v_filtered JSONB;
  v_found JSONB := NULL;
BEGIN
  v_session := public._pms_require_session(p_session_token, NULL);
  v_role := v_session->>'role';
  IF v_role = 'housekeeping' THEN
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;
  IF v_key = '' THEN
    RETURN jsonb_build_object('ok', true, 'found', false);
  END IF;

  v_fin := public._pms_read_finance_state();
  v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, COALESCE(v_session->>'username', ''), COALESCE(v_session->>'staffName', ''));

  IF LOWER(COALESCE(p_kind, 'tx')) = 'shift' THEN
    SELECT s INTO v_found
      FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s
     WHERE s->>'openIdempotencyKey' = v_key
        OR s->>'closeIdempotencyKey' = v_key
        OR s->>'confirmIdempotencyKey' = v_key
     LIMIT 1;
    RETURN jsonb_build_object(
      'ok', true,
      'found', (v_found IS NOT NULL),
      'shift', v_found,
      'financeState', v_filtered
    );
  ELSE
    SELECT t INTO v_found
      FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
     WHERE t->>'idempotencyKey' = v_key
     LIMIT 1;
    RETURN jsonb_build_object(
      'ok', true,
      'found', (v_found IS NOT NULL),
      'transaction', v_found,
      'financeState', v_filtered
    );
  END IF;
END;
$$;

-- 7.2 Atomic Record Finance Transaction (customer_payment, customer_refund, balance_adjustment)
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
    IF v_group_code <> '' THEN
      SELECT COALESCE(SUM(
        GREATEST(0, COALESCE((payload->>'totalAmount')::NUMERIC, 0) + COALESCE((payload->>'serviceAmount')::NUMERIC, 0))
      ), 0)::BIGINT
        INTO v_total_due
        FROM public.pms_bookings
       WHERE LOWER(COALESCE(payload->>'groupCode', '')) = LOWER(v_group_code);
      IF v_total_due = 0 AND NOT EXISTS(SELECT 1 FROM public.pms_bookings WHERE LOWER(COALESCE(payload->>'groupCode', '')) = LOWER(v_group_code)) THEN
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

-- 7.3 Atomic Fund Transfer (CQ-...)
CREATE OR REPLACE FUNCTION public.pms_finance_transfer(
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
  v_idem TEXT := NULLIF(BTRIM(COALESCE(p_idempotency_key, p_payload->>'idempotencyKey', '')), '');
  v_fin JSONB;
  v_dup JSONB := NULL;
  v_amount BIGINT := ROUND(COALESCE((p_payload->>'amount')::NUMERIC, 0))::BIGINT;
  v_from TEXT := COALESCE(BTRIM(p_payload->>'fromFundId'), '');
  v_to TEXT := COALESCE(BTRIM(p_payload->>'toFundId'), '');
  v_date_iso TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'receivedDate'), ''), to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD'));
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_voucher JSONB;
  v_shift_id TEXT := '';
  v_new_tx JSONB;
  v_next_fin JSONB;
  v_saved JSONB;
  v_filtered JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'finance:transfer');
  v_role := v_session->>'role';
  v_actor := COALESCE(NULLIF(BTRIM(p_payload->>'recordedBy'), ''), v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  v_fin := public._pms_read_finance_state();
  IF v_idem IS NOT NULL THEN
    SELECT t INTO v_dup FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t WHERE t->>'idempotencyKey' = v_idem LIMIT 1;
    IF v_dup IS NOT NULL THEN
      v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, COALESCE(v_session->>'username', ''), COALESCE(v_session->>'staffName', ''));
      RETURN jsonb_build_object('ok', true, 'idempotentHit', true, 'transaction', v_dup, 'financeState', v_filtered);
    END IF;
  END IF;

  IF v_amount <= 0 OR v_from = '' OR v_to = '' OR v_from = v_to THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_TRANSFER', 'error', 'Thông tin chuyển quỹ không hợp lệ (quỹ nguồn và quỹ đích phải khác nhau, số tiền > 0).');
  END IF;

  v_voucher := public._pms_next_voucher_code(v_fin, 'fund_transfer', v_date_iso);
  IF v_from = 'cash_frontdesk' OR v_to = 'cash_frontdesk' THEN
    v_shift_id := COALESCE(NULLIF(BTRIM(p_payload->>'shiftId'), ''), public._pms_active_open_shift_id(v_fin, 'cash_frontdesk'));
  END IF;

  v_new_tx := jsonb_build_object(
    'id', 'ftx_' || replace(gen_random_uuid()::TEXT, '-', ''),
    'voucherNo', v_voucher->>'voucherCode',
    'voucherCode', v_voucher->>'voucherCode',
    'txType', 'fund_transfer',
    'amount', v_amount,
    'fundId', v_to,
    'fromFundId', v_from,
    'toFundId', v_to,
    'paymentMethod', 'transfer',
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
  v_saved := public._pms_write_finance_state(v_next_fin, 'FINANCE_TRANSFER', v_actor);
  v_filtered := public._pms_filter_finance_for_role(v_saved->'financeState', v_role, COALESCE(v_session->>'username', ''), COALESCE(v_session->>'staffName', ''));
  RETURN jsonb_build_object('ok', true, 'idempotentHit', false, 'transaction', v_new_tx, 'financeState', v_filtered, 'storeVersion', (v_saved->>'storeVersion')::INTEGER);
END;
$$;

-- 7.4 Set Fund Opening Balance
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
  v_eff_date TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'effectiveDate'), ''), to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD'));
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
    'id', 'ob_' || v_fund_id,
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
   WHERE o->>'fundId' <> v_fund_id;

  v_saved := public._pms_write_finance_state(
    jsonb_set(v_fin, '{openingBalances}', v_others || jsonb_build_array(v_entry), true),
    'FINANCE_OPENING_BALANCE',
    v_actor
  );
  RETURN jsonb_build_object('ok', true, 'openingBalance', v_entry, 'financeState', v_saved->'financeState', 'storeVersion', (v_saved->>'storeVersion')::INTEGER);
END;
$$;

-- 7.5 Reconcile Legacy / Unassigned Transaction (supports included_in_opening_balance vs assign_fund_additional)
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
    'fundId', CASE WHEN v_mode = 'included_in_opening_balance' THEN COALESCE(NULLIF(v_fund_id, ''), 'unassigned_legacy') ELSE v_fund_id END,
    'reconciliationMode', v_mode,
    'includedInOpeningBalance', (v_mode = 'included_in_opening_balance'),
    'reconciliationBasis', COALESCE(p_payload->>'reconciliationBasis', p_payload->>'note', ''),
    'reconciled', true,
    'needsReconciliation', false,
    'reconciledAt', v_now_txt,
    'reconciledBy', v_actor
  );

  SELECT COALESCE(jsonb_agg(CASE WHEN t->>'id' = p_tx_id THEN v_updated ELSE t END), '[]'::jsonb)
    INTO v_next_txs
    FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t;

  v_saved := public._pms_write_finance_state(jsonb_set(v_fin, '{transactions}', v_next_txs, true), 'FINANCE_RECONCILE', v_actor);
  RETURN jsonb_build_object('ok', true, 'transaction', v_updated, 'financeState', v_saved->'financeState', 'storeVersion', (v_saved->>'storeVersion')::INTEGER);
END;
$$;

-- 7.6 Save Fund Reconciliation Check (Physical Cash Count / Bank Statement Checkpoint)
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
  v_check := jsonb_build_object(
    'id', 'rchk_' || replace(gen_random_uuid()::TEXT, '-', ''),
    'fundId', v_fund_id,
    'checkType', COALESCE(NULLIF(p_payload->>'checkType', ''), CASE WHEN v_fund_id = 'bank_main' THEN 'bank_statement' ELSE 'cash_count' END),
    'checkedAt', COALESCE(NULLIF(p_payload->>'checkedAt', ''), v_now_txt),
    'checkedBy', v_actor,
    'expectedBalance', ROUND(COALESCE((p_payload->>'expectedBalance')::NUMERIC, 0))::BIGINT,
    'actualBalance', ROUND(COALESCE((p_payload->>'actualBalance')::NUMERIC, 0))::BIGINT,
    'difference', ROUND(COALESCE((p_payload->>'actualBalance')::NUMERIC, 0) - COALESCE((p_payload->>'expectedBalance')::NUMERIC, 0))::BIGINT,
    'result', COALESCE(NULLIF(p_payload->>'result', ''), CASE WHEN ROUND(COALESCE((p_payload->>'actualBalance')::NUMERIC, 0) - COALESCE((p_payload->>'expectedBalance')::NUMERIC, 0)) = 0 THEN 'matched' ELSE 'discrepancy' END),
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

-- 7.7 Cancel Booking with Deposit Disposition (Forfeit vs Refund)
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
  v_disposition TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'disposition'), ''), 'forfeit');
  v_booking JSONB;
  v_updated_booking JSONB;
  v_fin JSONB;
  v_refund_amt BIGINT := ROUND(COALESCE((p_payload->>'refundAmount')::NUMERIC, 0))::BIGINT;
  v_fund_id TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'fundId'), ''), 'cash_frontdesk');
  v_date_iso TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'receivedDate'), ''), to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD'));
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_voucher JSONB;
  v_refund_tx JSONB := NULL;
  v_saved JSONB;
  v_filtered JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'bookings:write');
  v_role := v_session->>'role';
  IF v_disposition = 'refund' AND v_refund_amt > 0 AND NOT public._pms_role_has_permission(v_role, 'finance:approve_refund') THEN
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  SELECT payload INTO v_booking FROM public.pms_bookings WHERE id = p_booking_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'BOOKING_NOT_FOUND', 'error', 'Không tìm thấy đơn đặt phòng.');
  END IF;

  v_fin := public._pms_read_finance_state();
  v_updated_booking := v_booking || jsonb_build_object(
    'status', 'cancelled',
    'cancelledAt', v_now_txt,
    'cancelledBy', v_actor,
    'cancelReason', COALESCE(p_payload->>'reason', ''),
    'depositDisposition', v_disposition,
    'revision', COALESCE((v_booking->>'revision')::INTEGER, 1) + 1
  );

  UPDATE public.pms_bookings
     SET payload = v_updated_booking,
         revision = COALESCE((v_updated_booking->>'revision')::INTEGER, 1),
         updated_at = now(),
         updated_by = v_actor
   WHERE id = p_booking_id;

  IF v_disposition = 'refund' AND v_refund_amt > 0 THEN
    v_voucher := public._pms_next_voucher_code(v_fin, 'customer_refund', v_date_iso);
    v_refund_tx := jsonb_build_object(
      'id', 'ftx_' || replace(gen_random_uuid()::TEXT, '-', ''),
      'voucherNo', v_voucher->>'voucherCode',
      'voucherCode', v_voucher->>'voucherCode',
      'txType', 'customer_refund',
      'entityType', CASE WHEN COALESCE(v_booking->>'groupCode', '') <> '' THEN 'group' ELSE 'single' END,
      'bookingId', p_booking_id,
      'groupCode', COALESCE(v_booking->>'groupCode', ''),
      'guestName', COALESCE(v_booking->>'guestName', ''),
      'amount', v_refund_amt,
      'fundId', v_fund_id,
      'paymentMethod', CASE WHEN v_fund_id = 'bank_main' THEN 'bank_transfer' ELSE 'cash' END,
      'receivedDate', v_date_iso,
      'recordedAt', v_now_txt,
      'recordedBy', v_actor,
      'approvedBy', v_actor,
      'refundCategory', 'cancel_refund',
      'note', COALESCE(p_payload->>'reason', 'Hoàn cọc hủy phòng'),
      'shiftId', CASE WHEN v_fund_id = 'cash_frontdesk' THEN public._pms_active_open_shift_id(v_fin, 'cash_frontdesk') ELSE '' END,
      'status', 'posted',
      'reconciled', true
    );
    v_fin := jsonb_set(
      jsonb_set(v_fin, '{transactions}', COALESCE(v_fin->'transactions', '[]'::jsonb) || jsonb_build_array(v_refund_tx), true),
      '{voucherSeq}', to_jsonb((v_voucher->>'voucherSeq')::INTEGER), true
    );
    PERFORM public._pms_sync_booking_paid_from_ledger(p_booking_id, COALESCE(v_booking->>'groupCode', ''), v_fin);
  END IF;

  v_saved := public._pms_write_finance_state(v_fin, 'CANCEL_BOOKING_DEPOSIT', v_actor);
  v_filtered := public._pms_filter_finance_for_role(v_saved->'financeState', v_role, COALESCE(v_session->>'username', ''), COALESCE(v_session->>'staffName', ''));
  RETURN jsonb_build_object(
    'ok', true,
    'booking', v_updated_booking,
    'transaction', v_refund_tx,
    'bookings', public._pms_current_bookings_json(),
    'financeState', v_filtered,
    'storeVersion', (v_saved->>'storeVersion')::INTEGER
  );
END;
$$;

-- 7.8 Update Booking Charges / Due Dates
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
  v_actor TEXT;
  v_booking JSONB;
  v_updated JSONB;
  v_store_ver INTEGER;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'bookings:write');
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  SELECT payload INTO v_booking FROM public.pms_bookings WHERE id = p_booking_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'BOOKING_NOT_FOUND', 'error', 'Không tìm thấy đơn đặt phòng.');
  END IF;

  v_updated := v_booking || jsonb_strip_nulls(jsonb_build_object(
    'totalAmount', CASE WHEN p_payload ? 'totalAmount' THEN to_jsonb(GREATEST(0, ROUND((p_payload->>'totalAmount')::NUMERIC)::BIGINT)) ELSE NULL END,
    'serviceAmount', CASE WHEN p_payload ? 'serviceAmount' THEN to_jsonb(GREATEST(0, ROUND((p_payload->>'serviceAmount')::NUMERIC)::BIGINT)) ELSE NULL END,
    'depositDueDate', CASE WHEN p_payload ? 'depositDueDate' THEN p_payload->'depositDueDate' ELSE NULL END,
    'paymentDueDate', CASE WHEN p_payload ? 'paymentDueDate' THEN p_payload->'paymentDueDate' ELSE NULL END,
    'revision', to_jsonb(COALESCE((v_booking->>'revision')::INTEGER, 1) + 1)
  ));

  UPDATE public.pms_bookings
     SET payload = v_updated,
         revision = COALESCE((v_updated->>'revision')::INTEGER, 1),
         updated_at = now(),
         updated_by = v_actor
   WHERE id = p_booking_id;

  v_store_ver := public._pms_bump_version('UPDATE_CHARGES', p_booking_id, COALESCE(v_updated->>'roomId', ''), v_actor);
  RETURN jsonb_build_object(
    'ok', true,
    'booking', v_updated,
    'bookings', public._pms_current_bookings_json(),
    'storeVersion', v_store_ver
  );
END;
$$;

-- 7.9 Migrate Legacy Payments (Preserves unassigned_legacy + never guesses funds!)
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
    IF v_paid <= 0 THEN CONTINUE; END IF;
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
        'entityType', CASE WHEN COALESCE(v_rec.payload->>'groupCode', '') <> '' THEN 'group' ELSE 'single' END,
        'bookingId', v_rec.id,
        'groupCode', COALESCE(v_rec.payload->>'groupCode', ''),
        'guestName', COALESCE(v_rec.payload->>'guestName', ''),
        'amount', v_paid,
        'fundId', 'unassigned_legacy',
        'paymentMethod', 'legacy',
        'receivedDate', COALESCE(NULLIF(v_rec.payload->>'checkin', ''), to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')),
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

-- 7.10 Save Supplier Invoice (Create / Update)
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
  v_inv := p_payload || jsonb_build_object(
    'id', v_id,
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

-- 7.11 Delete Supplier Invoice (Blocked if already has payments!)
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
     WHERE t->>'supplierInvoiceId' = p_invoice_id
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

-- 7.12 Atomic Pay Supplier Invoice (Strict Concurrency Guard: 2 simultaneous pays => strictly 1 succeeds!)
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

  v_total := GREATEST(0, ROUND(COALESCE((v_inv->>'totalAmount')::NUMERIC, 0))::BIGINT);
  SELECT COALESCE(SUM(COALESCE((t->>'amount')::NUMERIC, 0)), 0)::BIGINT
    INTO v_paid_before
    FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
   WHERE t->>'supplierInvoiceId' = p_invoice_id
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

-- 7.13 Atomic Cash Shift Open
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
  v_idem TEXT := NULLIF(BTRIM(COALESCE(p_idempotency_key, p_payload->>'idempotencyKey', '')), '');
  v_fund_id TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'fundId'), ''), 'cash_frontdesk');
  v_fin JSONB;
  v_dup JSONB := NULL;
  v_conflict JSONB := NULL;
  v_date_iso TEXT := COALESCE(NULLIF(BTRIM(p_payload->>'shiftDate'), ''), to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD'));
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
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
    SELECT s INTO v_dup FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s WHERE s->>'openIdempotencyKey' = v_idem LIMIT 1;
    IF v_dup IS NOT NULL THEN
      v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, v_actor_user, v_actor);
      RETURN jsonb_build_object('ok', true, 'idempotentHit', true, 'shift', v_dup, 'financeState', v_filtered);
    END IF;
  END IF;

  SELECT s INTO v_conflict FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s
   WHERE s->>'fundId' = v_fund_id AND s->>'status' IN ('open', 'pending_handover') LIMIT 1;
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

  SELECT COUNT(*) + 1 INTO v_seq FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s WHERE s->>'shiftDate' = v_date_iso;
  v_code := 'CA-' || REPLACE(v_date_iso, '-', '') || '-' || LPAD(v_seq::TEXT, 2, '0');

  v_shift := jsonb_build_object(
    'id', 'shf_' || replace(gen_random_uuid()::TEXT, '-', ''),
    'shiftCode', v_code,
    'fundId', v_fund_id,
    'shiftDate', v_date_iso,
    'shiftLabel', COALESCE(NULLIF(p_payload->>'shiftLabel', ''), 'Ca lễ tân'),
    'status', 'open',
    'openedAt', v_now_txt,
    'updatedAt', v_now_txt,
    'outgoingStaffName', v_actor,
    'outgoingUsername', v_actor_user,
    'openingAmount', ROUND(COALESCE((p_payload->>'openingAmount')::NUMERIC, 0))::BIGINT,
    'openingBasis', COALESCE(NULLIF(p_payload->>'openingBasis', ''), 'manual_opening'),
    'openingBasisEstablished', COALESCE((p_payload->>'openingBasisEstablished')::BOOLEAN, TRUE),
    'openingBasisNote', COALESCE(p_payload->>'openingBasisNote', ''),
    'previousShiftId', COALESCE(p_payload->>'previousShiftId', ''),
    'openIdempotencyKey', COALESCE(v_idem, ''),
    'notes', COALESCE(p_payload->>'notes', '')
  );

  v_saved := public._pms_write_finance_state(
    jsonb_set(v_fin, '{cashShifts}', jsonb_build_array(v_shift) || COALESCE(v_fin->'cashShifts', '[]'::jsonb), true),
    'CASH_SHIFT_OPEN',
    v_actor
  );
  v_filtered := public._pms_filter_finance_for_role(v_saved->'financeState', v_role, v_actor_user, v_actor);
  RETURN jsonb_build_object('ok', true, 'idempotentHit', false, 'shift', v_shift, 'financeState', v_filtered, 'storeVersion', (v_saved->>'storeVersion')::INTEGER);
END;
$$;

-- 7.14 Atomic Cash Shift Close / Handover Initiation (with Watermark Guard!)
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
  v_idem TEXT := NULLIF(BTRIM(COALESCE(p_idempotency_key, p_payload->>'idempotencyKey', '')), '');
  v_fin JSONB;
  v_dup JSONB := NULL;
  v_shift JSONB := NULL;
  v_fund_id TEXT;
  v_opened_at TEXT;
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_tx_count INTEGER := 0;
  v_last_tx_id TEXT := '';
  v_cash_delta BIGINT := 0;
  v_expected BIGINT := 0;
  v_actual BIGINT := ROUND(COALESCE((p_payload->>'actualCountedAmount')::NUMERIC, 0))::BIGINT;
  v_disc BIGINT := 0;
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
    SELECT s INTO v_dup FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s WHERE s->>'closeIdempotencyKey' = v_idem LIMIT 1;
    IF v_dup IS NOT NULL THEN
      v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, v_actor_user, v_actor);
      RETURN jsonb_build_object('ok', true, 'idempotentHit', true, 'shift', v_dup, 'financeState', v_filtered);
    END IF;
  END IF;

  SELECT s INTO v_shift FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s WHERE s->>'id' = p_shift_id LIMIT 1;
  IF v_shift IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'SHIFT_NOT_FOUND', 'error', 'Không tìm thấy ca làm việc.');
  END IF;
  v_fund_id := COALESCE(v_shift->>'fundId', 'cash_frontdesk');
  IF v_role = 'reception' AND v_fund_id <> 'cash_frontdesk' THEN
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;
  IF v_shift->>'status' <> 'open' THEN
    v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, v_actor_user, v_actor);
    RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'SHIFT_ALREADY_CLOSED', 'error', 'Ca này đã kết thúc hoặc đang chờ xác nhận nhận bàn giao.', 'shift', v_shift, 'financeState', v_filtered);
  END IF;

  v_opened_at := COALESCE(v_shift->>'openedAt', '');
  SELECT
    COUNT(*)::INTEGER,
    COALESCE((ARRAY_AGG(t->>'id' ORDER BY COALESCE(t->>'recordedAt', '') DESC))[1], ''),
    COALESCE(SUM(
      CASE
        WHEN t->>'txType' IN ('customer_payment', 'legacy_payment', 'legacy_opening') AND t->>'fundId' = v_fund_id THEN COALESCE((t->>'amount')::NUMERIC, 0)
        WHEN t->>'txType' IN ('customer_refund', 'supplier_payment') AND t->>'fundId' = v_fund_id THEN -COALESCE((t->>'amount')::NUMERIC, 0)
        WHEN t->>'txType' = 'balance_adjustment' AND t->>'fundId' = v_fund_id THEN COALESCE((t->>'amount')::NUMERIC, 0)
        WHEN t->>'txType' = 'fund_transfer' AND t->>'toFundId' = v_fund_id THEN COALESCE((t->>'amount')::NUMERIC, 0)
        WHEN t->>'txType' = 'fund_transfer' AND t->>'fromFundId' = v_fund_id THEN -COALESCE((t->>'amount')::NUMERIC, 0)
        ELSE 0
      END
    ), 0)::BIGINT
    INTO v_tx_count, v_last_tx_id, v_cash_delta
    FROM jsonb_array_elements(COALESCE(v_fin->'transactions', '[]'::jsonb)) AS t
   WHERE COALESCE(t->>'status', 'posted') <> 'voided'
     AND (t->>'fundId' = v_fund_id OR t->>'fromFundId' = v_fund_id OR t->>'toFundId' = v_fund_id)
     AND (t->>'shiftId' = p_shift_id OR COALESCE(t->>'recordedAt', '') >= v_opened_at);

  IF (p_payload ? 'expectedTxCount' AND (p_payload->>'expectedTxCount')::INTEGER <> v_tx_count)
     OR (p_payload ? 'expectedLastTxId' AND COALESCE(p_payload->>'expectedLastTxId', '') <> '' AND COALESCE(p_payload->>'expectedLastTxId', '') <> v_last_tx_id) THEN
    v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, v_actor_user, v_actor);
    RETURN jsonb_build_object(
      'ok', false,
      'status', 409,
      'code', 'STALE_SHIFT_TRANSACTIONS',
      'error', 'Vừa có chứng từ tiền mặt mới phát sinh trong ca. Vui lòng kiểm tra lại số dự kiến trước khi chốt giao ca.',
      'currentTxCount', v_tx_count,
      'currentLastTxId', v_last_tx_id,
      'financeState', v_filtered
    );
  END IF;

  v_expected := COALESCE((v_shift->>'openingAmount')::BIGINT, 0) + v_cash_delta;
  v_disc := v_actual - v_expected;

  v_updated := v_shift || jsonb_build_object(
    'status', 'pending_handover',
    'closedAt', v_now_txt,
    'updatedAt', v_now_txt,
    'expectedCashAmount', v_expected,
    'actualCountedAmount', v_actual,
    'discrepancyAmount', v_disc,
    'discrepancyReason', COALESCE(p_payload->>'discrepancyReason', ''),
    'targetIncomingStaffName', COALESCE(p_payload->>'targetIncomingStaffName', ''),
    'denominations', COALESCE(p_payload->'denominations', '[]'::jsonb),
    'handoverNote', COALESCE(p_payload->>'handoverNote', ''),
    'closeIdempotencyKey', COALESCE(v_idem, '')
  );

  SELECT COALESCE(jsonb_agg(CASE WHEN s->>'id' = p_shift_id THEN v_updated ELSE s END), '[]'::jsonb)
    INTO v_next_shifts
    FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s;

  v_saved := public._pms_write_finance_state(jsonb_set(v_fin, '{cashShifts}', v_next_shifts, true), 'CASH_SHIFT_CLOSE', v_actor);
  v_filtered := public._pms_filter_finance_for_role(v_saved->'financeState', v_role, v_actor_user, v_actor);
  RETURN jsonb_build_object('ok', true, 'idempotentHit', false, 'shift', v_updated, 'financeState', v_filtered, 'storeVersion', (v_saved->>'storeVersion')::INTEGER);
END;
$$;

-- 7.15 Atomic Cash Shift Confirm Handover (Blocks reception self-confirm, auto-opens next shift!)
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
  v_idem TEXT := NULLIF(BTRIM(COALESCE(p_idempotency_key, p_payload->>'idempotencyKey', '')), '');
  v_fin JSONB;
  v_dup JSONB := NULL;
  v_shift JSONB := NULL;
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_today TEXT := to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD');
  v_is_self BOOLEAN := FALSE;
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
    SELECT s INTO v_dup FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s WHERE s->>'confirmIdempotencyKey' = v_idem LIMIT 1;
    IF v_dup IS NOT NULL THEN
      v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, v_actor_user, v_actor);
      RETURN jsonb_build_object('ok', true, 'idempotentHit', true, 'shift', v_dup, 'financeState', v_filtered);
    END IF;
  END IF;

  SELECT s INTO v_shift FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s WHERE s->>'id' = p_shift_id LIMIT 1;
  IF v_shift IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'SHIFT_NOT_FOUND', 'error', 'Không tìm thấy ca cần xác nhận.');
  END IF;
  IF v_shift->>'status' <> 'pending_handover' THEN
    v_filtered := public._pms_filter_finance_for_role(v_fin, v_role, v_actor_user, v_actor);
    RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'SHIFT_NOT_PENDING', 'error', 'Ca này không ở trạng thái chờ nhận bàn giao.', 'shift', v_shift, 'financeState', v_filtered);
  END IF;

  v_is_self := (
    (v_actor_user <> '' AND LOWER(COALESCE(v_shift->>'outgoingUsername', '')) = LOWER(v_actor_user))
    OR (v_actor <> '' AND LOWER(COALESCE(v_shift->>'outgoingStaffName', '')) = LOWER(v_actor))
  );
  IF v_is_self AND v_role = 'reception' THEN
    RETURN jsonb_build_object('ok', false, 'status', 403, 'code', 'SELF_CONFIRM_FORBIDDEN', 'error', 'Người giao ca không được tự xác nhận nhận bàn giao của chính mình. Cần lễ tân ca sau hoặc Quản lý xác nhận.');
  END IF;

  v_updated := v_shift || jsonb_build_object(
    'status', 'confirmed',
    'confirmedAt', v_now_txt,
    'updatedAt', v_now_txt,
    'incomingStaffName', v_actor,
    'incomingUsername', v_actor_user,
    'confirmNote', COALESCE(p_payload->>'confirmNote', ''),
    'confirmIdempotencyKey', COALESCE(v_idem, '')
  );

  SELECT COALESCE(jsonb_agg(CASE WHEN s->>'id' = p_shift_id THEN v_updated ELSE s END), '[]'::jsonb)
    INTO v_next_shifts
    FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s;

  IF COALESCE((p_payload->>'autoOpenNextShift')::BOOLEAN, TRUE) THEN
    SELECT COUNT(*) + 1 INTO v_seq FROM jsonb_array_elements(v_next_shifts) AS s WHERE s->>'shiftDate' = v_today;
    v_next_shift := jsonb_build_object(
      'id', 'shf_' || replace(gen_random_uuid()::TEXT, '-', ''),
      'shiftCode', 'CA-' || REPLACE(v_today, '-', '') || '-' || LPAD(v_seq::TEXT, 2, '0'),
      'fundId', COALESCE(v_shift->>'fundId', 'cash_frontdesk'),
      'shiftDate', v_today,
      'shiftLabel', COALESCE(NULLIF(p_payload->>'nextShiftLabel', ''), 'Ca kế tiếp'),
      'status', 'open',
      'openedAt', v_now_txt,
      'updatedAt', v_now_txt,
      'outgoingStaffName', v_actor,
      'outgoingUsername', v_actor_user,
      'openingAmount', COALESCE((v_updated->>'actualCountedAmount')::BIGINT, 0),
      'openingBasis', 'previous_shift',
      'openingBasisEstablished', TRUE,
      'openingBasisNote', 'Nhận bàn giao từ ca ' || COALESCE(v_updated->>'shiftCode', ''),
      'previousShiftId', p_shift_id
    );
    v_next_shifts := jsonb_build_array(v_next_shift) || v_next_shifts;
  END IF;

  v_saved := public._pms_write_finance_state(jsonb_set(v_fin, '{cashShifts}', v_next_shifts, true), 'CASH_SHIFT_CONFIRM', v_actor);
  v_filtered := public._pms_filter_finance_for_role(v_saved->'financeState', v_role, v_actor_user, v_actor);
  RETURN jsonb_build_object('ok', true, 'idempotentHit', false, 'shift', v_updated, 'nextShift', v_next_shift, 'financeState', v_filtered, 'storeVersion', (v_saved->>'storeVersion')::INTEGER);
END;
$$;

-- 7.16 Atomic Cash Shift Discrepancy Resolution (Manager ONLY)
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
  v_actor TEXT;
  v_fin JSONB;
  v_shift JSONB := NULL;
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_today TEXT := to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD');
  v_disc BIGINT := 0;
  v_voucher JSONB;
  v_adj_tx JSONB := NULL;
  v_updated JSONB;
  v_next_shifts JSONB;
  v_saved JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'finance:shift_manage');
  v_actor := COALESCE(v_session->>'staffName', v_session->>'username', '');
  PERFORM pg_advisory_xact_lock(72839104);

  v_fin := public._pms_read_finance_state();
  SELECT s INTO v_shift FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s WHERE s->>'id' = p_shift_id LIMIT 1;
  IF v_shift IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'SHIFT_NOT_FOUND', 'error', 'Không tìm thấy ca cần xử lý chênh lệch.');
  END IF;

  v_disc := COALESCE((v_shift->>'discrepancyAmount')::BIGINT, 0);
  IF COALESCE((p_payload->>'createAdjustmentVoucher')::BOOLEAN, FALSE) AND v_disc <> 0 THEN
    v_voucher := public._pms_next_voucher_code(v_fin, 'balance_adjustment', v_today);
    v_adj_tx := jsonb_build_object(
      'id', 'ftx_' || replace(gen_random_uuid()::TEXT, '-', ''),
      'voucherNo', v_voucher->>'voucherCode',
      'voucherCode', v_voucher->>'voucherCode',
      'txType', 'balance_adjustment',
      'amount', v_disc,
      'fundId', COALESCE(v_shift->>'fundId', 'cash_frontdesk'),
      'paymentMethod', 'adjustment',
      'receivedDate', v_today,
      'recordedAt', v_now_txt,
      'recordedBy', v_actor,
      'approvedBy', v_actor,
      'shiftId', p_shift_id,
      'note', COALESCE(NULLIF(p_payload->>'resolutionNote', ''), 'Điều chỉnh chênh lệch bàn giao ca ' || COALESCE(v_shift->>'shiftCode', '')),
      'idempotencyKey', COALESCE(p_idempotency_key, ''),
      'status', 'posted',
      'reconciled', true
    );
    v_fin := jsonb_set(
      jsonb_set(v_fin, '{transactions}', COALESCE(v_fin->'transactions', '[]'::jsonb) || jsonb_build_array(v_adj_tx), true),
      '{voucherSeq}', to_jsonb((v_voucher->>'voucherSeq')::INTEGER), true
    );
  END IF;

  v_updated := v_shift || jsonb_build_object(
    'discrepancyResolved', true,
    'resolvedAt', v_now_txt,
    'resolvedBy', v_actor,
    'resolutionAction', COALESCE(p_payload->>'resolutionAction', 'noted'),
    'resolutionNote', COALESCE(p_payload->>'resolutionNote', ''),
    'adjustmentTxId', COALESCE(v_adj_tx->>'id', COALESCE(v_shift->>'adjustmentTxId', '')),
    'adjustmentVoucherNo', COALESCE(v_adj_tx->>'voucherNo', COALESCE(v_shift->>'adjustmentVoucherNo', '')),
    'updatedAt', v_now_txt
  );

  SELECT COALESCE(jsonb_agg(CASE WHEN s->>'id' = p_shift_id THEN v_updated ELSE s END), '[]'::jsonb)
    INTO v_next_shifts
    FROM jsonb_array_elements(COALESCE(v_fin->'cashShifts', '[]'::jsonb)) AS s;

  v_saved := public._pms_write_finance_state(jsonb_set(v_fin, '{cashShifts}', v_next_shifts, true), 'CASH_SHIFT_RESOLVE', v_actor);
  RETURN jsonb_build_object('ok', true, 'shift', v_updated, 'adjustmentTransaction', v_adj_tx, 'financeState', v_saved->'financeState', 'storeVersion', (v_saved->>'storeVersion')::INTEGER);
END;
$$;

-- 7.17 Atomic Full Backup Restore (Single PostgreSQL transaction; preserves omitted v3 sections!)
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
      jsonb_set(p_backup->'financeState', '{updatedAt}', to_jsonb(v_now_txt), true),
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

-- Full replica identity ensures Realtime delivers complete store_version payloads on every UPDATE
ALTER TABLE public.pms_meta REPLICA IDENTITY FULL;

-- ============================================================================
-- STRICT PRIVILEGES
-- - Direct table access: anon has ZERO access; authenticated has ZERO access to
--   pms_staff_accounts / pms_staff_sessions (password hashes & tokens locked!).
-- - RPC access: SECURITY DEFINER functions enforce _pms_require_session + RBAC!
-- ============================================================================
REVOKE ALL ON TABLE public.pms_bookings, public.pms_audit_logs, public.pms_auto_backups, public.pms_meta FROM anon;
REVOKE ALL ON TABLE public.pms_staff_accounts, public.pms_staff_sessions FROM anon, authenticated;

-- Lock down internal helper functions so ONLY SECURITY DEFINER public RPCs can invoke them
REVOKE ALL ON FUNCTION public._pms_role_has_permission(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pms_require_session(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pms_require_auth() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pms_accounts_public_json(BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pms_touch_accounts_meta() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pms_current_bookings_json() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pms_bump_version(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pms_save_rollback_and_backup(JSONB, JSONB, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pms_append_audit(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pms_default_finance_state() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pms_read_finance_state() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pms_write_finance_state(JSONB, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pms_filter_finance_for_role(JSONB, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pms_next_voucher_code(JSONB, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pms_active_open_shift_id(JSONB, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pms_sync_booking_paid_from_ledger(TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;

GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT ON TABLE public.pms_meta TO authenticated;

GRANT EXECUTE ON FUNCTION public.pms_public_accounts() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_staff_login(TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_staff_logout(TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_list_accounts(TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_create_account(TEXT, TEXT, TEXT, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_update_account(TEXT, TEXT, TEXT, BOOLEAN, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_delete_account(TEXT, TEXT) TO anon, authenticated;

GRANT EXECUTE ON FUNCTION public.pms_get_state(TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_check_sync(TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_save_meta(TEXT, JSONB, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_save_booking(JSONB, INTEGER, TEXT, TEXT, TEXT, JSONB, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_delete_booking(TEXT, INTEGER, TEXT, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_replace_all(JSONB, TEXT, TEXT, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_rollback_last(TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_restore_autobackup(TEXT, TEXT, TEXT) TO anon, authenticated;

GRANT EXECUTE ON FUNCTION public.pms_finance_lookup_idempotency(TEXT, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_record_tx(JSONB, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_transfer(JSONB, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_set_opening_balance(JSONB, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_reconcile_tx(TEXT, JSONB, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_save_reconcile_check(JSONB, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_cancel_booking_deposit(TEXT, JSONB, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_update_booking_charges(TEXT, JSONB, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_migrate_legacy(BOOLEAN, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_save_supplier_invoice(JSONB, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_delete_supplier_invoice(TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_pay_supplier_invoice(TEXT, JSONB, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_shift_open(JSONB, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_shift_close(TEXT, JSONB, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_shift_confirm(TEXT, JSONB, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_finance_shift_resolve(TEXT, JSONB, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_restore_full_backup(JSONB, TEXT, TEXT) TO anon, authenticated;

-- Immediately refresh PostgREST schema cache so the new RPCs work right away
NOTIFY pgrst, 'reload schema';
