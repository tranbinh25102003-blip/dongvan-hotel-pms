-- ============================================================================
-- Dongvan Ville du H'mong Hotel PMS — v2.7.0 Migration
-- Live Public Website Bridge (Real-time Room Availability + Direct Web Booking
-- to Deposit Holds + Email Audit Log)
-- 100% idempotent — safe to run on any v2.6.0 / v2.6.1 Supabase database.
--
-- SECURITY GUARANTEES:
--   1. pms_public_check_availability returns ONLY integer available-room counts
--      per category (ZERO guest names, phone numbers, prices, or booking PII).
--   2. pms_public_submit_booking_request writes ONLY a 'waiting' deposit hold
--      into deposit_holds_v1 (supports 1 or multiple room categories in 1 cart)
--      so reception sees it immediately in Dongvan Hotel PMS and confirms after
--      verifying BIDV payment.
--   3. Direct table RLS remains locked down (anon cannot SELECT/INSERT/UPDATE).
-- ============================================================================

-- 1. Optional Email Notification Audit Log (strictly RLS-protected)
CREATE TABLE IF NOT EXISTS public.pms_email_logs (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  recipient TEXT NOT NULL,
  booking_code TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  detail TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.pms_email_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pms_email_logs_deny_all ON public.pms_email_logs;
CREATE POLICY pms_email_logs_deny_all ON public.pms_email_logs
  FOR ALL USING (false) WITH CHECK (false);

-- 2. Room Category -> Physical Room Numbers Mapping (exact 26 rooms)
CREATE OR REPLACE FUNCTION public._pms_category_room_ids(p_category_id TEXT)
RETURNS TEXT[]
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  CASE REPLACE(LOWER(BTRIM(COALESCE(p_category_id, ''))), '-', '_')
    WHEN 'double_valley'   THEN RETURN ARRAY['101','107','207','307','401','405','407'];
    WHEN 'double_mountain' THEN RETURN ARRAY['302','306'];
    WHEN 'twins_valley'    THEN RETURN ARRAY['203','303','403'];
    WHEN 'twins_mountain'  THEN RETURN ARRAY['102','104','106','202','206','402','406'];
    WHEN 'triple_mountain' THEN RETURN ARRAY['204','304'];
    WHEN 'family_valley'   THEN RETURN ARRAY['201','205','301','305'];
    WHEN 'family_mountain' THEN RETURN ARRAY['404'];
    ELSE RETURN ARRAY[]::TEXT[];
  END CASE;
END;
$$;

-- 3. Public Read-Only Live Availability Check RPC (ZERO PII exposed)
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

  -- 1. Confirmed bookings occupying rooms on [v_ci, v_co)
  SELECT COALESCE(array_agg(DISTINCT b.room_id), ARRAY[]::TEXT[])
    INTO v_occupied
    FROM public.pms_bookings b
   WHERE b.room_id <> 'DORM'
     AND b.checkin < v_co
     AND b.checkout > v_ci
     AND LOWER(COALESCE(b.payload->>'status', 'confirmed')) NOT IN ('cancelled', 'canceled', 'no_show');

  -- 2. Also exclude rooms currently under an ACTIVE non-expired 15-minute website deposit hold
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
    'byCategory', v_by_cat,
    'totalByCategory', v_total_by_cat,
    'checkedAt', now()
  );
END;
$$;

-- 4. Public Direct Website Booking Request RPC (15-min deposit hold + auto-expire + multi-room cart)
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

  -- Build normalized items array (supports both multi-room cart p_payload->'items' AND single roomCategoryId)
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

  -- Auto-expire any stale 15-minute website holds (status='waiting' & expiresAt <= v_now)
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

  -- Idempotency check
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

  -- Find all currently occupied rooms across [v_ci, v_co) (confirmed bookings + active 15m website holds)
  SELECT COALESCE(array_agg(DISTINCT b.room_id), ARRAY[]::TEXT[])
    INTO v_occupied
    FROM public.pms_bookings b
   WHERE b.room_id <> 'DORM'
     AND b.checkin < v_co
     AND b.checkout > v_ci
     AND LOWER(COALESCE(b.payload->>'status', 'confirmed')) NOT IN ('cancelled', 'canceled', 'no_show');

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

  -- Allocate rooms for each requested category in the cart
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_items) LOOP
    v_cat_id := BTRIM(COALESCE(v_item->>'roomCategoryId', ''));
    v_cat_rooms := public._pms_category_room_ids(v_cat_id);
    IF COALESCE(array_length(v_cat_rooms, 1), 0) = 0 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'error', 'Hạng phòng không hợp lệ: ' || v_cat_id);
    END IF;

    v_cat_qty := LEAST(array_length(v_cat_rooms, 1), GREATEST(1, COALESCE(NULLIF(v_item->>'roomQty', '')::INTEGER, 1)));
    v_cat_name := COALESCE(NULLIF(BTRIM(v_item->>'roomCategoryName'), ''), v_cat_id);

    SELECT COALESCE(array_agg(r_id), ARRAY[]::TEXT[])
      INTO v_cat_picked
      FROM (
        SELECT r.r_id
          FROM unnest(v_cat_rooms) WITH ORDINALITY AS r(r_id, ord)
         WHERE NOT (r.r_id = ANY(v_chosen_rooms))
         ORDER BY (r.r_id = ANY(v_occupied)) ASC, r.ord ASC
         LIMIT v_cat_qty
      ) picked;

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

  -- Audit log the website booking notification event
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

-- 5. Public Self-Service Booking Lookup RPC (requires exact bookingCode + matching phone last-4 or email)
CREATE OR REPLACE FUNCTION public.pms_public_lookup_booking(
  p_code TEXT,
  p_contact TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_code TEXT := UPPER(BTRIM(COALESCE(p_code, '')));
  v_contact TEXT := LOWER(BTRIM(COALESCE(p_contact, '')));
  v_digits TEXT := REGEXP_REPLACE(COALESCE(p_contact, ''), '[^0-9]', '', 'g');
  v_now TIMESTAMPTZ := now();
  v_bk_rows JSONB;
  v_bk_first RECORD;
  v_total NUMERIC := 0;
  v_paid NUMERIC := 0;
  v_rooms TEXT[] := ARRAY[]::TEXT[];
  v_match BOOLEAN := false;
  v_hold JSONB := NULL;
  v_h_phone_digits TEXT;
  v_h_email TEXT;
  v_status TEXT;
BEGIN
  IF v_code = '' OR LENGTH(v_code) < 4 OR (v_contact = '' AND LENGTH(v_digits) < 4) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'error', 'Vui lòng nhập Mã đặt phòng và SĐT hoặc Email đã đăng ký.');
  END IF;

  -- A. Check confirmed bookings in pms_bookings first
  SELECT
    array_agg(b.room_id ORDER BY b.room_id) AS room_ids,
    MIN(b.checkin) AS checkin,
    MAX(b.checkout) AS checkout,
    SUM(COALESCE((b.payload->>'totalAmount')::NUMERIC, 0)) AS total_amt,
    SUM(COALESCE((b.payload->>'paidAmount')::NUMERIC, 0)) AS paid_amt,
    (array_agg(b.payload ORDER BY b.room_id))[1] AS first_payload
  INTO v_bk_first
  FROM public.pms_bookings b
  WHERE UPPER(COALESCE(b.payload->>'bookingCode', '')) = v_code
    AND LOWER(COALESCE(b.payload->>'status', 'confirmed')) NOT IN ('cancelled', 'canceled');

  IF v_bk_first.first_payload IS NOT NULL THEN
    v_h_phone_digits := REGEXP_REPLACE(COALESCE(v_bk_first.first_payload->>'phone', ''), '[^0-9]', '', 'g');
    v_h_email := LOWER(BTRIM(COALESCE(v_bk_first.first_payload->>'guestEmail', v_bk_first.first_payload->>'email', '')));
    v_match := (
      (v_h_email <> '' AND v_contact = v_h_email)
      OR (LENGTH(v_digits) >= 4 AND LENGTH(v_h_phone_digits) >= 4 AND RIGHT(v_h_phone_digits, 4) = RIGHT(v_digits, 4))
    );
    IF v_match THEN
      v_total := COALESCE(v_bk_first.total_amt, 0);
      v_paid := COALESCE(v_bk_first.paid_amt, 0);
      RETURN jsonb_build_object(
        'ok', true,
        'source', 'confirmed_booking',
        'status', CASE WHEN v_paid >= v_total AND v_total > 0 THEN 'paid' WHEN v_paid > 0 THEN 'deposit_confirmed' ELSE 'confirmed' END,
        'bookingCode', v_code,
        'guestName', COALESCE(v_bk_first.first_payload->>'guestName', ''),
        'phone', COALESCE(v_bk_first.first_payload->>'phone', ''),
        'email', v_h_email,
        'roomIds', to_jsonb(COALESCE(v_bk_first.room_ids, ARRAY[]::TEXT[])),
        'checkin', v_bk_first.checkin,
        'checkout', v_bk_first.checkout,
        'totalAmount', v_total,
        'paidAmount', v_paid,
        'remainingAmount', GREATEST(0, v_total - v_paid),
        'notes', COALESCE(v_bk_first.first_payload->>'notes', '')
      );
    END IF;
  END IF;

  -- B. Check deposit_holds_v1 (waiting 15m hold / promoted / expired)
  SELECT elem INTO v_hold
    FROM public.pms_meta m,
         jsonb_array_elements(COALESCE(m.value->'holds', '[]'::jsonb)) AS elem
   WHERE m.key = 'deposit_holds_v1'
     AND UPPER(COALESCE(elem->>'bookingCode', '')) = v_code
   LIMIT 1;

  IF v_hold IS NOT NULL THEN
    v_h_phone_digits := REGEXP_REPLACE(COALESCE(v_hold->>'phone', ''), '[^0-9]', '', 'g');
    v_h_email := LOWER(BTRIM(COALESCE(v_hold->>'email', '')));
    v_match := (
      (v_h_email <> '' AND v_contact = v_h_email)
      OR (LENGTH(v_digits) >= 4 AND LENGTH(v_h_phone_digits) >= 4 AND RIGHT(v_h_phone_digits, 4) = RIGHT(v_digits, 4))
    );
    IF v_match THEN
      v_status := COALESCE(v_hold->>'status', 'waiting');
      IF v_status = 'waiting'
         AND COALESCE(v_hold->>'expiresAt', '') <> ''
         AND (v_hold->>'expiresAt')::timestamptz <= v_now THEN
        v_status := 'expired';
      END IF;
      v_total := COALESCE((v_hold->>'totalAmount')::NUMERIC, 0);
      RETURN jsonb_build_object(
        'ok', true,
        'source', 'deposit_hold',
        'status', CASE WHEN v_status = 'waiting' THEN 'waiting_15m' ELSE v_status END,
        'bookingCode', v_code,
        'guestName', REGEXP_REPLACE(COALESCE(v_hold->>'contactName', v_hold->>'groupName', ''), '^\[Web\]\s*', '', 'i'),
        'phone', COALESCE(v_hold->>'phone', ''),
        'email', v_h_email,
        'roomIds', COALESCE(v_hold->'roomIds', '[]'::jsonb),
        'checkin', COALESCE(v_hold->>'checkin', ''),
        'checkout', COALESCE(v_hold->>'checkout', ''),
        'totalAmount', v_total,
        'paidAmount', 0,
        'remainingAmount', v_total,
        'depositAmount', ROUND(v_total * 0.5),
        'expiresAt', COALESCE(v_hold->>'expiresAt', ''),
        'paymentChoice', COALESCE(v_hold->>'paymentChoice', 'deposit_50'),
        'notes', COALESCE(v_hold->>'note', '')
      );
    END IF;
  END IF;

  RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND', 'error', 'Không tìm thấy đơn đặt phòng khớp với Mã đặt phòng và SĐT/Email đã nhập.');
END;
$$;

-- Restrict helper; expose ONLY the three safe public RPCs to anon/authenticated
REVOKE ALL ON FUNCTION public._pms_category_room_ids(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pms_public_check_availability(TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_public_submit_booking_request(JSONB) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_public_lookup_booking(TEXT, TEXT) TO anon, authenticated;
