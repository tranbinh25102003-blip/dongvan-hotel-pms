-- ============================================================================
-- DONGVAN HOTEL PMS v2.5.0 — TA CONTRACTS, GROUP BOOKING & AGENCY AR
-- Apply AFTER: schema.sql -> v1.9.1 -> v1.9.3 -> v2.0.0 -> v2.1.0 -> v2.3.0 -> v2.4.0
-- Idempotent, single transaction, safe to run multiple times.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.pms_ta_agencies (
  code TEXT PRIMARY KEY,
  data JSONB NOT NULL,
  version BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.pms_ta_contracts (
  id TEXT PRIMARY KEY,
  agency_code TEXT NOT NULL REFERENCES public.pms_ta_agencies(code),
  version_no INTEGER NOT NULL DEFAULT 1,
  data JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pms_ta_contracts_agency ON public.pms_ta_contracts(agency_code, version_no DESC);

CREATE TABLE IF NOT EXISTS public.pms_ta_groups (
  id TEXT PRIMARY KEY,
  group_code TEXT UNIQUE NOT NULL,
  agency_code TEXT NOT NULL REFERENCES public.pms_ta_agencies(code),
  contract_id TEXT NOT NULL REFERENCES public.pms_ta_contracts(id),
  status TEXT NOT NULL CHECK (status IN ('inquiry','quoted','held','confirmed','partially_cancelled','cancelled','completed')),
  data JSONB NOT NULL,
  version BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pms_ta_groups_agency ON public.pms_ta_groups(agency_code, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.pms_ta_allocations (
  seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id TEXT UNIQUE NOT NULL,
  source_tx_id TEXT NOT NULL,
  agency_code TEXT NOT NULL,
  group_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('allocate','reverse','reserve_grant','reserve_use','refund_approve','refund_pay','opening_balance','bank_fee_resolve')),
  amount BIGINT NOT NULL CHECK (amount > 0),
  effective_day DATE NOT NULL,
  ref_seq BIGINT,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pms_ta_alloc_source ON public.pms_ta_allocations(source_tx_id, seq);
CREATE INDEX IF NOT EXISTS idx_pms_ta_alloc_agency ON public.pms_ta_allocations(agency_code, effective_day, seq);

CREATE TABLE IF NOT EXISTS public.pms_ta_statements (
  id TEXT PRIMARY KEY,
  agency_code TEXT NOT NULL,
  period_from DATE NOT NULL,
  period_to DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sent','confirmed','disputed')),
  snapshot JSONB NOT NULL,
  sent_by TEXT NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pms_ta_stmt_agency ON public.pms_ta_statements(agency_code, period_to DESC);

CREATE TABLE IF NOT EXISTS public.pms_ta_audit_events (
  seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id TEXT UNIQUE NOT NULL,
  kind TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  before_val JSONB,
  after_val JSONB,
  reason TEXT NOT NULL DEFAULT '',
  body_hash TEXT NOT NULL,
  result JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.pms_ta_doc_tokens (
  token TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  required_perm TEXT NOT NULL,
  issued_by TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.pms_ta_agencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pms_ta_contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pms_ta_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pms_ta_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pms_ta_statements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pms_ta_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pms_ta_doc_tokens ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.pms_ta_agencies, public.pms_ta_contracts, public.pms_ta_groups,
  public.pms_ta_allocations, public.pms_ta_statements, public.pms_ta_audit_events,
  public.pms_ta_doc_tokens FROM PUBLIC, anon, authenticated;

-- Internal helper: bump global store_version atomically (caller already holds advisory lock 72839104)
CREATE OR REPLACE FUNCTION public._pms25_bump_version(p_actor TEXT)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_next BIGINT;
BEGIN
  INSERT INTO public.pms_meta(key, value)
  VALUES ('store_version', jsonb_build_object('version', 1))
  ON CONFLICT (key) DO UPDATE
    SET value = jsonb_build_object('version', coalesce((public.pms_meta.value->>'version')::bigint, 0) + 1),
        updated_at = now()
  RETURNING (value->>'version')::bigint INTO v_next;
  RETURN v_next;
END $$;
REVOKE ALL ON FUNCTION public._pms25_bump_version(TEXT) FROM PUBLIC, anon, authenticated;

-- Internal helper: read authoritative TA state for bookings:read or reports:management
CREATE OR REPLACE FUNCTION public.pms_ta_get_state(p_session_token TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_user JSONB;
  v_is_mgr BOOLEAN;
  v_ver BIGINT;
BEGIN
  v_user := public._pms_require_session(p_session_token, 'bookings:read');
  v_is_mgr := coalesce(v_user->>'role', '') IN ('manager', 'super_admin');
  SELECT coalesce((value->>'version')::bigint, 0) INTO v_ver FROM public.pms_meta WHERE key = 'store_version';

  RETURN jsonb_build_object(
    'ok', true,
    'storeVersion', coalesce(v_ver, 0),
    'agencies', coalesce((
      SELECT jsonb_agg(
        CASE WHEN v_is_mgr THEN a.data || jsonb_build_object('code', a.code, 'version', a.version)
             ELSE (a.data - 'creditNotes' - 'internalRiskNotes') || jsonb_build_object('code', a.code, 'version', a.version)
        END ORDER BY a.code
      ) FROM public.pms_ta_agencies a
    ), '[]'::jsonb),
    'contracts', coalesce((
      SELECT jsonb_agg(c.data || jsonb_build_object('id', c.id, 'agencyCode', c.agency_code, 'versionNo', c.version_no) ORDER BY c.agency_code, c.version_no DESC)
      FROM public.pms_ta_contracts c
    ), '[]'::jsonb),
    'groups', coalesce((
      SELECT jsonb_agg(g.data || jsonb_build_object('id', g.id, 'groupCode', g.group_code, 'agencyCode', g.agency_code, 'contractId', g.contract_id, 'status', g.status, 'version', g.version) ORDER BY g.updated_at DESC, g.id)
      FROM public.pms_ta_groups g
    ), '[]'::jsonb),
    'allocations', CASE WHEN v_is_mgr THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'seq', al.seq, 'requestId', al.request_id, 'sourceTxId', al.source_tx_id,
        'agencyCode', al.agency_code, 'groupId', al.group_id, 'kind', al.kind,
        'amount', al.amount, 'effectiveDay', al.effective_day::text, 'refSeq', al.ref_seq,
        'detail', al.detail, 'actor', al.actor, 'createdAt', al.created_at
      ) ORDER BY al.seq) FROM public.pms_ta_allocations al
    ), '[]'::jsonb) ELSE '[]'::jsonb END,
    'statements', CASE WHEN v_is_mgr THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', st.id, 'agencyCode', st.agency_code, 'periodFrom', st.period_from::text,
        'periodTo', st.period_to::text, 'status', st.status, 'snapshot', st.snapshot,
        'sentBy', st.sent_by, 'sentAt', st.sent_at
      ) ORDER BY st.sent_at DESC, st.id) FROM public.pms_ta_statements st
    ), '[]'::jsonb) ELSE '[]'::jsonb END,
    'auditEvents', CASE WHEN v_is_mgr THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'seq', ae.seq, 'requestId', ae.request_id, 'kind', ae.kind, 'entityId', ae.entity_id,
        'actor', ae.actor, 'reason', ae.reason, 'beforeVal', ae.before_val, 'afterVal', ae.after_val,
        'createdAt', ae.created_at
      ) ORDER BY ae.seq DESC) FROM (SELECT * FROM public.pms_ta_audit_events ORDER BY seq DESC LIMIT 200) ae
    ), '[]'::jsonb) ELSE '[]'::jsonb END
  );
END $$;

-- Authoritative transactional command handler for all v2.5 TA Contract & Agency AR mutations
CREATE OR REPLACE FUNCTION public.pms_ta_apply(
  p_body JSONB,
  p_version BIGINT,
  p_request TEXT,
  p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_kind TEXT := coalesce(p_body->>'kind', '');
  v_perm TEXT;
  v_user JSONB;
  v_actor TEXT;
  v_hash TEXT;
  v_old public.pms_ta_audit_events%ROWTYPE;
  v_ver BIGINT;
  v_next_ver BIGINT;
  v_entity_id TEXT := '';
  v_before JSONB := NULL;
  v_after JSONB := NULL;
  v_res JSONB := '{}'::jsonb;
  v_reason TEXT := coalesce(p_body->>'reason', '');
  v_code TEXT;
  v_cid TEXT;
  v_gid TEXT;
  v_gcode TEXT;
  v_status TEXT;
  v_day DATE;
  v_amount BIGINT;
  v_tx_id TEXT;
  v_fin JSONB;
  v_tx JSONB;
  v_tx_amt BIGINT;
  v_alloc_net BIGINT;
  v_unalloc BIGINT;
  v_pending_ref BIGINT;
  v_reserve_rem BIGINT;
  v_gl JSONB;
  v_seq BIGINT;
  v_room_el JSONB;
  v_rid TEXT;
  v_bk_id TEXT;
  v_bk_ids JSONB := '[]'::jsonb;
  v_conflict TEXT;
  v_checkin TEXT;
  v_checkout TEXT;
  v_token TEXT;
  v_item JSONB;
  v_created_count INT := 0;
BEGIN
  IF nullif(btrim(p_request), '') IS NULL OR length(p_request) > 100 THEN
    RAISE EXCEPTION 'Thiếu hoặc sai mã yêu cầu chống lặp (request_id)';
  END IF;

  -- Strictly disallow CVV or card photo storage anywhere in payload
  IF (p_body::text ~* '"(cvv|cvc|cardPhoto|cardFront|cardBack)"') THEN
    RAISE EXCEPTION 'Không được lưu CVV hoặc ảnh thẻ tín dụng trong PMS';
  END IF;

  -- RBAC permission mapping
  v_perm := CASE
    WHEN v_kind IN ('save_group_quote','hold_group','confirm_group','add_group_service','request_reduction','update_roster_status','get_doc_link') THEN 'bookings:write'
    WHEN v_kind IN ('record_ta_receipt') THEN 'finance:collect'
    ELSE 'reports:management'
  END;
  v_user := public._pms_require_session(p_session_token, v_perm);
  v_actor := coalesce(v_user->>'staffName', v_user->>'username', 'staff');

  -- Acquire global store advisory lock for atomic multi-table consistency
  PERFORM pg_advisory_xact_lock(72839104);

  -- Idempotency check with tamper detection
  v_hash := md5(coalesce(p_body::text, '{}'));
  SELECT * INTO v_old FROM public.pms_ta_audit_events WHERE request_id = p_request;
  IF FOUND THEN
    IF v_old.body_hash <> v_hash THEN
      RAISE EXCEPTION 'Mã thao tác trùng nhưng khác nội dung';
    END IF;
    SELECT coalesce((value->>'version')::bigint, 0) INTO v_ver FROM public.pms_meta WHERE key = 'store_version';
    RETURN jsonb_build_object('ok', true, 'replay', true, 'storeVersion', coalesce(v_ver, 0), 'result', v_old.result);
  END IF;

  -- Optimistic concurrency version check
  SELECT coalesce((value->>'version')::bigint, 0) INTO v_ver FROM public.pms_meta WHERE key = 'store_version';
  IF p_version IS NOT NULL AND p_version <> coalesce(v_ver, 0) THEN
    RAISE EXCEPTION 'Dữ liệu đã đổi, tải lại trước khi ghi';
  END IF;

  -- ==================== 1. AGENCY UPSERT ====================
  IF v_kind = 'upsert_agency' THEN
    v_code := upper(btrim(coalesce(p_body->>'code', '')));
    IF v_code = '' THEN RAISE EXCEPTION 'Thiếu mã đại lý thống nhất'; END IF;
    v_entity_id := v_code;
    SELECT data INTO v_before FROM public.pms_ta_agencies WHERE code = v_code;
    v_after := coalesce(v_before, '{}'::jsonb) || (p_body - 'kind') || jsonb_build_object('code', v_code, 'updatedBy', v_actor);
    INSERT INTO public.pms_ta_agencies(code, data, version)
    VALUES (v_code, v_after, 1)
    ON CONFLICT (code) DO UPDATE SET data = EXCLUDED.data, version = public.pms_ta_agencies.version + 1, updated_at = now();
    v_res := jsonb_build_object('agencyCode', v_code, 'agency', v_after);

  -- ==================== 2. CONTRACT UPSERT / APPROVE / ADDENDUM / CLAUSE DECISION ====================
  ELSIF v_kind = 'upsert_contract' THEN
    v_cid := btrim(coalesce(p_body->>'id', ''));
    v_code := upper(btrim(coalesce(p_body->>'agencyCode', '')));
    IF v_cid = '' OR v_code = '' THEN RAISE EXCEPTION 'Thiếu mã hợp đồng hoặc mã đại lý'; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.pms_ta_agencies WHERE code = v_code) THEN RAISE EXCEPTION 'Không tìm thấy đại lý %', v_code; END IF;
    v_entity_id := v_cid;
    SELECT data INTO v_before FROM public.pms_ta_contracts WHERE id = v_cid;
    v_after := coalesce(v_before, '{}'::jsonb) || (p_body - 'kind') || jsonb_build_object('id', v_cid, 'agencyCode', v_code, 'approvedBy', coalesce(p_body->>'approvedBy', v_actor));
    INSERT INTO public.pms_ta_contracts(id, agency_code, version_no, data)
    VALUES (v_cid, v_code, coalesce((p_body->>'versionNo')::int, 1), v_after)
    ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, version_no = EXCLUDED.version_no, updated_at = now();
    v_res := jsonb_build_object('contractId', v_cid, 'contract', v_after);

  ELSIF v_kind = 'add_addendum' THEN
    v_cid := btrim(coalesce(p_body->>'contractId', ''));
    SELECT data INTO v_before FROM public.pms_ta_contracts WHERE id = v_cid;
    IF v_before IS NULL THEN RAISE EXCEPTION 'Không tìm thấy hợp đồng %', v_cid; END IF;
    v_entity_id := v_cid;
    v_after := jsonb_set(v_before, '{addenda}', coalesce(v_before->'addenda', '[]'::jsonb) || jsonb_build_array((p_body->'addendum') || jsonb_build_object('approvedBy', v_actor, 'approvedAt', now()::text)));
    UPDATE public.pms_ta_contracts SET data = v_after, updated_at = now() WHERE id = v_cid;
    v_res := jsonb_build_object('contractId', v_cid, 'addendum', p_body->'addendum');

  ELSIF v_kind = 'decide_clause' THEN
    v_cid := btrim(coalesce(p_body->>'contractId', ''));
    SELECT data INTO v_before FROM public.pms_ta_contracts WHERE id = v_cid;
    IF v_before IS NULL THEN RAISE EXCEPTION 'Không tìm thấy hợp đồng %', v_cid; END IF;
    v_entity_id := v_cid;
    v_after := jsonb_set(
      v_before,
      '{clauseDecisions}',
      coalesce(v_before->'clauseDecisions', '{}'::jsonb) || jsonb_build_object(
        p_body->>'clauseKey',
        (p_body->'decision') || jsonb_build_object('approvedBy', v_actor, 'approvedAt', now()::text)
      )
    );
    UPDATE public.pms_ta_contracts SET data = v_after, updated_at = now() WHERE id = v_cid;
    v_res := jsonb_build_object('contractId', v_cid, 'clauseKey', p_body->>'clauseKey');

  -- ==================== 3. GROUP QUOTE / HOLD / CONFIRM ====================
  ELSIF v_kind IN ('save_group_quote', 'hold_group', 'confirm_group') THEN
    v_gid := btrim(coalesce(p_body->>'id', ''));
    v_gcode := btrim(coalesce(p_body->>'groupCode', v_gid));
    v_code := upper(btrim(coalesce(p_body->>'agencyCode', '')));
    v_cid := btrim(coalesce(p_body->>'contractId', ''));
    v_checkin := p_body->>'checkin';
    v_checkout := p_body->>'checkout';
    IF v_gid = '' OR v_code = '' OR v_cid = '' OR v_checkin IS NULL OR v_checkout IS NULL THEN
      RAISE EXCEPTION 'Thiếu thông tin bắt buộc của hồ sơ đoàn';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.pms_ta_contracts WHERE id = v_cid AND agency_code = v_code) THEN
      RAISE EXCEPTION 'Hợp đồng % không thuộc đại lý %', v_cid, v_code;
    END IF;

    v_entity_id := v_gid;
    SELECT data INTO v_before FROM public.pms_ta_groups WHERE id = v_gid;

    IF v_kind = 'save_group_quote' THEN
      v_status := coalesce(nullif(p_body->>'status', ''), 'quoted');
      IF v_status NOT IN ('inquiry', 'quoted') THEN v_status := 'quoted'; END IF;
      v_after := coalesce(v_before, '{}'::jsonb) || (p_body - 'kind') || jsonb_build_object('id', v_gid, 'groupCode', v_gcode, 'agencyCode', v_code, 'contractId', v_cid, 'status', v_status, 'updatedBy', v_actor);
    ELSE
      -- hold_group or confirm_group: block if rate completion missing or written request missing on confirm
      IF coalesce((p_body->'pricingSnapshot'->>'needsRateCompletion')::boolean, false) THEN
        RAISE EXCEPTION 'Báo giá còn thiếu đơn giá ngoài hiệu lực hoặc giá bán lẻ — chưa thể xác nhận';
      END IF;
      IF v_kind = 'confirm_group' AND nullif(btrim(coalesce(p_body->>'writtenRequestRef', v_before->>'writtenRequestRef', '')), '') IS NULL THEN
        RAISE EXCEPTION 'Cần đính kèm căn cứ yêu cầu đặt bằng văn bản (Zalo/Email) trước khi xác nhận đoàn';
      END IF;

      -- Check server room availability across pms_bookings & write real rooms!
      v_bk_ids := '[]'::jsonb;
      FOR v_room_el IN SELECT * FROM jsonb_array_elements(coalesce(p_body->'assignedRooms', '[]'::jsonb)) LOOP
        v_rid := v_room_el->>'roomId';
        v_bk_id := coalesce(nullif(v_room_el->>'bookingId', ''), v_gid || '_' || v_rid);
        -- Verify no overlapping active booking on another group/booking
        SELECT id INTO v_conflict FROM public.pms_bookings
        WHERE room_id = v_rid
          AND id <> v_bk_id
          AND coalesce(payload->>'status', 'active') <> 'cancelled'
          AND checkin < v_checkout AND checkout > v_checkin
        LIMIT 1;
        IF v_conflict IS NOT NULL THEN
          RAISE EXCEPTION 'Phòng % đã có đơn % trùng ngày (% → %)', v_rid, v_conflict, v_checkin, v_checkout;
        END IF;

        INSERT INTO public.pms_bookings(id, room_id, checkin, checkout, revision, payload, updated_by)
        VALUES (
          v_bk_id, v_rid, v_checkin, v_checkout, 1,
          jsonb_build_object(
            'id', v_bk_id,
            'roomId', v_rid,
            'checkin', v_checkin,
            'checkout', v_checkout,
            'bookingDate', coalesce(p_body->>'bookedDate', (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text),
            'guestName', coalesce(p_body->>'groupName', 'Đoàn ' || v_gcode),
            'channelKey', 'tour',
            'sourceName', 'Tour ' || v_code,
            'tourName', coalesce(p_body->>'agencyName', v_code),
            'bookingCode', v_gcode,
            'agencyCode', v_code,
            'contractId', v_cid,
            'taGroupId', v_gid,
            'taHoldOnly', (v_kind = 'hold_group'),
            'totalAmount', coalesce((v_room_el->>'totalAmount')::bigint, 0),
            'roomChargeAmount', coalesce((v_room_el->>'totalAmount')::bigint, 0),
            'paidAmount', 0,
            'status', 'active',
            'ops24', jsonb_build_object('rates', coalesce(v_room_el->'rates', '[]'::jsonb), 'plan', v_cid),
            'folioRouting', jsonb_build_object('roomPayer', coalesce(v_room_el->>'payer', 'agency'), 'servicePayer', 'guest')
          ),
          v_actor
        )
        ON CONFLICT (id) DO UPDATE SET
          room_id = EXCLUDED.room_id,
          checkin = EXCLUDED.checkin,
          checkout = EXCLUDED.checkout,
          revision = public.pms_bookings.revision + 1,
          payload = public.pms_bookings.payload || EXCLUDED.payload,
          updated_at = now(),
          updated_by = v_actor;

        v_bk_ids := v_bk_ids || jsonb_build_array(v_bk_id);
      END LOOP;

      v_status := CASE WHEN v_kind = 'hold_group' THEN 'held' ELSE 'confirmed' END;
      v_after := coalesce(v_before, '{}'::jsonb) || (p_body - 'kind') || jsonb_build_object(
        'id', v_gid, 'groupCode', v_gcode, 'agencyCode', v_code, 'contractId', v_cid,
        'status', v_status, 'bookingIds', v_bk_ids,
        'confirmedAt', CASE WHEN v_kind = 'confirm_group' THEN now()::text ELSE v_before->>'confirmedAt' END,
        'confirmedBy', CASE WHEN v_kind = 'confirm_group' THEN v_actor ELSE v_before->>'confirmedBy' END,
        'updatedBy', v_actor
      );
    END IF;

    INSERT INTO public.pms_ta_groups(id, group_code, agency_code, contract_id, status, data, version)
    VALUES (v_gid, v_gcode, v_code, v_cid, v_status, v_after, 1)
    ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, data = EXCLUDED.data, version = public.pms_ta_groups.version + 1, updated_at = now();
    v_res := jsonb_build_object('groupId', v_gid, 'status', v_status, 'bookingIds', v_bk_ids);

  -- ==================== 4. SERVICE LINES / INVOICES / RECEIPT DATE ====================
  ELSIF v_kind = 'add_group_service' THEN
    v_gid := p_body->>'groupId';
    SELECT data INTO v_before FROM public.pms_ta_groups WHERE id = v_gid;
    IF v_before IS NULL THEN RAISE EXCEPTION 'Không tìm thấy đoàn %', v_gid; END IF;
    v_entity_id := v_gid;
    v_after := jsonb_set(v_before, '{serviceLines}', coalesce(v_before->'serviceLines', '[]'::jsonb) || jsonb_build_array((p_body->'service') || jsonb_build_object('addedBy', v_actor, 'addedAt', now()::text)));
    UPDATE public.pms_ta_groups SET data = v_after, version = version + 1, updated_at = now() WHERE id = v_gid;
    v_res := jsonb_build_object('groupId', v_gid, 'service', p_body->'service');

  ELSIF v_kind = 'record_invoice' THEN
    v_gid := p_body->>'groupId';
    SELECT data INTO v_before FROM public.pms_ta_groups WHERE id = v_gid;
    IF v_before IS NULL THEN RAISE EXCEPTION 'Không tìm thấy đoàn %', v_gid; END IF;
    v_entity_id := v_gid;
    v_after := jsonb_set(v_before, '{invoices}', coalesce(v_before->'invoices', '[]'::jsonb) || jsonb_build_array((p_body->'invoice') || jsonb_build_object('recordedBy', v_actor, 'recordedAt', now()::text)));
    UPDATE public.pms_ta_groups SET data = v_after, version = version + 1, updated_at = now() WHERE id = v_gid;
    v_res := jsonb_build_object('groupId', v_gid, 'invoice', p_body->'invoice');

  ELSIF v_kind = 'update_invoice_receipt' THEN
    v_gid := p_body->>'groupId';
    SELECT data INTO v_before FROM public.pms_ta_groups WHERE id = v_gid;
    IF v_before IS NULL THEN RAISE EXCEPTION 'Không tìm thấy đoàn %', v_gid; END IF;
    v_entity_id := v_gid;
    v_after := jsonb_set(
      v_before,
      '{invoices}',
      coalesce((
        SELECT jsonb_agg(
          CASE WHEN inv->>'id' = p_body->>'invoiceId'
            THEN inv || jsonb_build_object('receivedDate', p_body->'receivedDate', 'deliveryProof', coalesce(p_body->>'deliveryProof', inv->>'deliveryProof', ''), 'verifiedBy', v_actor)
            ELSE inv
          END
        ) FROM jsonb_array_elements(coalesce(v_before->'invoices', '[]'::jsonb)) inv
      ), '[]'::jsonb)
    );
    UPDATE public.pms_ta_groups SET data = v_after, version = version + 1, updated_at = now() WHERE id = v_gid;
    v_res := jsonb_build_object('groupId', v_gid, 'invoiceId', p_body->>'invoiceId', 'receivedDate', p_body->'receivedDate');

  ELSIF v_kind = 'update_roster_status' THEN
    v_gid := p_body->>'groupId';
    SELECT data INTO v_before FROM public.pms_ta_groups WHERE id = v_gid;
    IF v_before IS NULL THEN RAISE EXCEPTION 'Không tìm thấy đoàn %', v_gid; END IF;
    v_entity_id := v_gid;
    v_after := v_before || jsonb_build_object('rosterStatus', coalesce(p_body->>'rosterStatus', 'submitted'), 'rosterSubmittedAt', now()::text, 'rosterUpdatedBy', v_actor);
    UPDATE public.pms_ta_groups SET data = v_after, version = version + 1, updated_at = now() WHERE id = v_gid;
    v_res := jsonb_build_object('groupId', v_gid, 'rosterStatus', v_after->>'rosterStatus');

  -- ==================== 5. REDUCTION / CANCELLATION ====================
  ELSIF v_kind = 'request_reduction' THEN
    v_gid := p_body->>'groupId';
    SELECT data INTO v_before FROM public.pms_ta_groups WHERE id = v_gid;
    IF v_before IS NULL THEN RAISE EXCEPTION 'Không tìm thấy đoàn %', v_gid; END IF;
    IF nullif(btrim(coalesce(p_body->>'writtenDocRef', '')), '') IS NULL THEN
      RAISE EXCEPTION 'Giảm phòng hoặc hủy phòng bắt buộc có văn bản yêu cầu từ đại lý (Mục III.3.1)';
    END IF;
    v_entity_id := v_gid;
    v_after := jsonb_set(
      v_before,
      '{approvalRequests}',
      coalesce(v_before->'approvalRequests', '[]'::jsonb) || jsonb_build_array((p_body - 'kind') || jsonb_build_object('status', 'pending', 'requestedBy', v_actor, 'requestedAt', now()::text))
    );
    UPDATE public.pms_ta_groups SET data = v_after, version = version + 1, updated_at = now() WHERE id = v_gid;
    v_res := jsonb_build_object('groupId', v_gid, 'approvalId', p_body->>'approvalId', 'status', 'pending');

  ELSIF v_kind = 'approve_reduction' THEN
    v_gid := p_body->>'groupId';
    SELECT data INTO v_before FROM public.pms_ta_groups WHERE id = v_gid;
    IF v_before IS NULL THEN RAISE EXCEPTION 'Không tìm thấy đoàn %', v_gid; END IF;
    v_entity_id := v_gid;

    -- Release cancelled bookings in pms_bookings so those room-nights return to available inventory!
    FOR v_bk_id IN SELECT jsonb_array_elements_text(coalesce(p_body->'releaseBookingIds', '[]'::jsonb)) LOOP
      UPDATE public.pms_bookings
      SET revision = revision + 1,
          payload = payload || jsonb_build_object('status', 'cancelled', 'cancelledAt', now()::text, 'cancelReason', coalesce(p_body->>'reason', 'Giảm phòng đoàn đã duyệt')),
          updated_at = now(),
          updated_by = v_actor
      WHERE id = v_bk_id;
    END LOOP;

    v_after := v_before || jsonb_build_object(
      'status', coalesce(p_body->>'newStatus', 'partially_cancelled'),
      'adjustments', coalesce(v_before->'adjustments', '[]'::jsonb) || coalesce(p_body->'adjustmentEntries', '[]'::jsonb),
      'approvalRequests', coalesce((
        SELECT jsonb_agg(
          CASE WHEN ap->>'approvalId' = p_body->>'approvalId'
            THEN ap || jsonb_build_object('status', 'approved', 'approvedBy', v_actor, 'approvedAt', now()::text)
            ELSE ap
          END
        ) FROM jsonb_array_elements(coalesce(v_before->'approvalRequests', '[]'::jsonb)) ap
      ), '[]'::jsonb)
    );
    UPDATE public.pms_ta_groups SET status = v_after->>'status', data = v_after, version = version + 1, updated_at = now() WHERE id = v_gid;
    v_res := jsonb_build_object('groupId', v_gid, 'status', v_after->>'status', 'releasedBookings', coalesce(p_body->'releaseBookingIds', '[]'::jsonb));

  -- ==================== 6. SINGLE SOURCE BANK RECEIPT & 1-TO-MANY ALLOCATIONS ====================
  ELSIF v_kind = 'record_ta_receipt' THEN
    v_code := upper(btrim(coalesce(p_body->>'agencyCode', '')));
    v_amount := (p_body->>'amount')::bigint;
    v_day := (p_body->>'businessDate')::date;
    IF v_code = '' OR v_amount IS NULL OR v_amount <= 0 OR v_day IS NULL THEN
      RAISE EXCEPTION 'Thiếu mã đại lý, ngày chứng từ hoặc số tiền thực nhận > 0';
    END IF;
    v_tx_id := coalesce(nullif(btrim(p_body->>'sourceTxId'), ''), 'PT-TA-' || substr(md5(p_request), 1, 10));
    v_entity_id := v_tx_id;
    v_fin := public._pms_read_finance_state();

    v_tx := jsonb_build_object(
      'id', v_tx_id,
      'voucherNo', coalesce(nullif(p_body->>'voucherNo', ''), v_tx_id),
      'txType', 'customer_payment',
      'status', 'posted',
      'fundId', coalesce(nullif(p_body->>'fundId', ''), 'bank_main'),
      'amount', v_amount,
      'expectedAmount', coalesce((p_body->>'expectedAmount')::bigint, v_amount),
      'businessDate', v_day::text,
      'agencyCode', v_code,
      'bookingId', nullif(p_body->>'bookingId', ''),
      'bookingCode', nullif(p_body->>'groupCode', ''),
      'bankRef', coalesce(p_body->>'bankRef', ''),
      'note', coalesce(p_body->>'note', 'Thu tiền đại lý ' || v_code),
      'createdBy', v_actor,
      'createdAt', now()::text
    );

    v_fin := jsonb_set(v_fin, '{transactions}', coalesce(v_fin->'transactions', '[]'::jsonb) || jsonb_build_array(v_tx));
    INSERT INTO public.pms_meta(key, value) VALUES ('finance_ledger_v1', v_fin)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

    -- Optional initial allocations in the same atomic transaction
    v_alloc_net := 0;
    FOR v_item IN SELECT * FROM jsonb_array_elements(coalesce(p_body->'allocations', '[]'::jsonb)) LOOP
      v_alloc_net := v_alloc_net + (v_item->>'amount')::bigint;
      IF v_alloc_net > v_amount THEN
        RAISE EXCEPTION 'Tổng phân bổ vượt số tiền thực nhận trên phiếu %', v_tx_id;
      END IF;
      INSERT INTO public.pms_ta_allocations(request_id, source_tx_id, agency_code, group_id, kind, amount, effective_day, detail, actor)
      VALUES (
        p_request || ':a:' || coalesce(v_item->>'groupId', 'g') || ':' || v_alloc_net::text,
        v_tx_id, v_code, v_item->>'groupId', 'allocate', (v_item->>'amount')::bigint, v_day,
        coalesce(v_item->'detail', '{}'::jsonb), v_actor
      );
    END LOOP;

    v_after := jsonb_build_object('sourceTxId', v_tx_id, 'amount', v_amount, 'allocated', v_alloc_net, 'unallocated', v_amount - v_alloc_net);
    v_res := v_after;

  ELSIF v_kind = 'allocate_receipt' THEN
    v_tx_id := btrim(coalesce(p_body->>'sourceTxId', ''));
    v_gid := btrim(coalesce(p_body->>'groupId', ''));
    v_amount := (p_body->>'amount')::bigint;
    v_day := coalesce((p_body->>'effectiveDay')::date, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
    IF v_tx_id = '' OR v_gid = '' OR v_amount IS NULL OR v_amount <= 0 THEN
      RAISE EXCEPTION 'Thiếu phiếu thu nguồn, mã đoàn hoặc số tiền phân bổ > 0';
    END IF;
    v_entity_id := v_tx_id;

    -- Read authoritative source receipt inside global advisory lock
    v_fin := public._pms_read_finance_state();
    SELECT t INTO v_tx FROM jsonb_array_elements(coalesce(v_fin->'transactions', '[]'::jsonb)) t
    WHERE t->>'id' = v_tx_id AND t->>'txType' = 'customer_payment' AND coalesce(t->>'status', 'posted') <> 'voided'
    LIMIT 1;
    IF v_tx IS NULL THEN RAISE EXCEPTION 'Không tìm thấy phiếu thu nguồn hợp lệ %', v_tx_id; END IF;
    v_tx_amt := (v_tx->>'amount')::bigint;
    v_code := coalesce(nullif(v_tx->>'agencyCode', ''), upper(btrim(coalesce(p_body->>'agencyCode', ''))));

    SELECT coalesce(sum(CASE WHEN kind = 'allocate' THEN amount WHEN kind = 'reverse' THEN -amount ELSE 0 END), 0)
    INTO v_alloc_net
    FROM public.pms_ta_allocations WHERE source_tx_id = v_tx_id;

    v_unalloc := v_tx_amt - v_alloc_net;
    IF v_amount > v_unalloc THEN
      RAISE EXCEPTION 'Số tiền chưa phân bổ không đủ (còn % đ, yêu cầu % đ)', v_unalloc, v_amount;
    END IF;

    INSERT INTO public.pms_ta_allocations(request_id, source_tx_id, agency_code, group_id, kind, amount, effective_day, detail, actor)
    VALUES (p_request, v_tx_id, v_code, v_gid, 'allocate', v_amount, v_day, coalesce(p_body->'detail', '{}'::jsonb), v_actor)
    RETURNING seq INTO v_seq;

    v_after := jsonb_build_object('seq', v_seq, 'sourceTxId', v_tx_id, 'groupId', v_gid, 'amount', v_amount, 'remainingUnallocated', v_unalloc - v_amount);
    v_res := v_after;

  ELSIF v_kind = 'reverse_allocation' THEN
    v_seq := (p_body->>'refSeq')::bigint;
    v_day := coalesce((p_body->>'effectiveDay')::date, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
    SELECT source_tx_id, agency_code, group_id, amount INTO v_tx_id, v_code, v_gid, v_amount
    FROM public.pms_ta_allocations WHERE seq = v_seq AND kind = 'allocate';
    IF v_tx_id IS NULL THEN RAISE EXCEPTION 'Không tìm thấy dòng phân bổ #% để đảo', v_seq; END IF;
    IF EXISTS (SELECT 1 FROM public.pms_ta_allocations WHERE kind = 'reverse' AND ref_seq = v_seq) THEN
      RAISE EXCEPTION 'Dòng phân bổ #% đã được đảo trước đó', v_seq;
    END IF;
    v_entity_id := v_tx_id;
    INSERT INTO public.pms_ta_allocations(request_id, source_tx_id, agency_code, group_id, kind, amount, effective_day, ref_seq, detail, actor)
    VALUES (p_request, v_tx_id, v_code, v_gid, 'reverse', v_amount, v_day, v_seq, jsonb_build_object('reason', v_reason), v_actor);
    v_res := jsonb_build_object('reversedSeq', v_seq, 'sourceTxId', v_tx_id, 'amount', v_amount);

  -- ==================== 7. FORCE MAJEURE (50% REFUND + 50% RESERVE), PAYOUT & RESERVE USE ====================
  ELSIF v_kind = 'approve_force_majeure' THEN
    v_code := upper(btrim(coalesce(p_body->>'agencyCode', '')));
    v_gid := p_body->>'groupId';
    v_amount := (p_body->>'paidAmount')::bigint;
    v_day := coalesce((p_body->>'effectiveDay')::date, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
    IF v_code = '' OR v_amount IS NULL OR v_amount <= 0 THEN RAISE EXCEPTION 'Thiếu thông tin bất khả kháng'; END IF;
    v_entity_id := coalesce(v_gid, v_code);
    -- Split 50% approved refund (NOT yet paid out -> bank UNCHANGED) + 50% credit reserve
    INSERT INTO public.pms_ta_allocations(request_id, source_tx_id, agency_code, group_id, kind, amount, effective_day, detail, actor)
    VALUES
      (p_request || ':rf', coalesce(p_body->>'sourceTxId', v_entity_id), v_code, v_gid, 'refund_approve', v_amount / 2, v_day, jsonb_build_object('reason', v_reason, 'policy', 'force_majeure_50_refund'), v_actor),
      (p_request || ':rs', coalesce(p_body->>'sourceTxId', v_entity_id), v_code, v_gid, 'reserve_grant', v_amount - (v_amount / 2), v_day, jsonb_build_object('reason', v_reason, 'policy', 'force_majeure_50_reserve'), v_actor);
    v_res := jsonb_build_object('approvedRefund', v_amount / 2, 'creditReserveGranted', v_amount - (v_amount / 2), 'bankChanged', false);

  ELSIF v_kind = 'pay_approved_refund' THEN
    v_code := upper(btrim(coalesce(p_body->>'agencyCode', '')));
    v_gid := p_body->>'groupId';
    v_amount := (p_body->>'amount')::bigint;
    v_day := coalesce((p_body->>'effectiveDay')::date, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
    SELECT coalesce(sum(CASE WHEN kind = 'refund_approve' THEN amount WHEN kind = 'refund_pay' THEN -amount ELSE 0 END), 0)
    INTO v_pending_ref FROM public.pms_ta_allocations WHERE agency_code = v_code;
    IF v_amount IS NULL OR v_amount <= 0 OR v_amount > v_pending_ref THEN
      RAISE EXCEPTION 'Số tiền chi hoàn (% đ) vượt số hoàn đã duyệt chưa chi (% đ)', coalesce(v_amount, 0), v_pending_ref;
    END IF;
    v_tx_id := coalesce(nullif(p_body->>'refundTxId', ''), 'PC-TA-' || substr(md5(p_request), 1, 10));
    v_entity_id := v_tx_id;

    -- Write real customer_refund voucher reducing bank balance by exact refund amount!
    v_fin := public._pms_read_finance_state();
    v_tx := jsonb_build_object(
      'id', v_tx_id, 'voucherNo', v_tx_id, 'txType', 'customer_refund', 'status', 'posted',
      'fundId', coalesce(nullif(p_body->>'fundId', ''), 'bank_main'),
      'amount', v_amount, 'businessDate', v_day::text, 'agencyCode', v_code,
      'note', coalesce(p_body->>'note', 'Chi hoàn bất khả kháng cho đại lý ' || v_code),
      'createdBy', v_actor, 'createdAt', now()::text
    );
    v_fin := jsonb_set(v_fin, '{transactions}', coalesce(v_fin->'transactions', '[]'::jsonb) || jsonb_build_array(v_tx));
    INSERT INTO public.pms_meta(key, value) VALUES ('finance_ledger_v1', v_fin)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

    INSERT INTO public.pms_ta_allocations(request_id, source_tx_id, agency_code, group_id, kind, amount, effective_day, detail, actor)
    VALUES (p_request, v_tx_id, v_code, v_gid, 'refund_pay', v_amount, v_day, jsonb_build_object('reason', v_reason), v_actor);
    v_res := jsonb_build_object('refundTxId', v_tx_id, 'paidAmount', v_amount, 'remainingApprovedRefund', v_pending_ref - v_amount);

  ELSIF v_kind = 'apply_credit_reserve' THEN
    v_code := upper(btrim(coalesce(p_body->>'agencyCode', '')));
    v_gid := btrim(coalesce(p_body->>'groupId', ''));
    v_amount := (p_body->>'amount')::bigint;
    v_day := coalesce((p_body->>'effectiveDay')::date, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
    SELECT coalesce(sum(CASE WHEN kind = 'reserve_grant' THEN amount WHEN kind = 'reserve_use' THEN -amount ELSE 0 END), 0)
    INTO v_reserve_rem FROM public.pms_ta_allocations WHERE agency_code = v_code;
    IF v_gid = '' OR v_amount IS NULL OR v_amount <= 0 OR v_amount > v_reserve_rem THEN
      RAISE EXCEPTION 'Số tiền dùng bảo lưu (% đ) vượt số dư bảo lưu (% đ)', coalesce(v_amount, 0), v_reserve_rem;
    END IF;
    v_entity_id := v_gid;
    -- Non-cash reserve application -> bank UNCHANGED!
    INSERT INTO public.pms_ta_allocations(request_id, source_tx_id, agency_code, group_id, kind, amount, effective_day, detail, actor)
    VALUES (p_request, 'RESERVE-' || v_code, v_code, v_gid, 'reserve_use', v_amount, v_day, jsonb_build_object('reason', v_reason), v_actor);
    v_res := jsonb_build_object('groupId', v_gid, 'usedReserve', v_amount, 'remainingReserve', v_reserve_rem - v_amount, 'bankChanged', false);

  -- ==================== 8. POST-STATEMENT ADJUSTMENT & IMMUTABLE STATEMENT SNAPSHOT ====================
  ELSIF v_kind = 'post_adjustment' THEN
    v_gid := btrim(coalesce(p_body->>'groupId', ''));
    v_day := coalesce((p_body->>'effectiveDate')::date, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
    SELECT data INTO v_before FROM public.pms_ta_groups WHERE id = v_gid;
    IF v_before IS NULL THEN RAISE EXCEPTION 'Không tìm thấy đoàn %', v_gid; END IF;
    -- Respect GL locked period!
    v_gl := public._pms24_gl_periods(p_session_token);
    IF v_gl->'enterpriseGlState'->'periods'->((v_gl->'enterpriseGlState'->>'activeEntityId') || ':' || to_char(v_day, 'YYYY-MM'))->>'status' = 'locked' THEN
      RAISE EXCEPTION 'Kỳ sổ cái % đã khóa — lập điều chỉnh sang kỳ mở tiếp theo', to_char(v_day, 'YYYY-MM');
    END IF;
    v_entity_id := v_gid;
    v_item := jsonb_build_object(
      'id', coalesce(nullif(p_body->>'adjCode', ''), 'ADJ-' || substr(md5(p_request), 1, 8)),
      'code', coalesce(nullif(p_body->>'adjCode', ''), 'ADJ-' || substr(md5(p_request), 1, 8)),
      'amount', (p_body->>'amount')::bigint,
      'effectiveDate', v_day::text,
      'effectivePeriod', coalesce(nullif(p_body->>'effectivePeriod', ''), to_char(v_day, 'YYYY-MM')),
      'reason', v_reason,
      'approvedBy', v_actor,
      'approvedAt', now()::text
    );
    v_after := jsonb_set(v_before, '{adjustments}', coalesce(v_before->'adjustments', '[]'::jsonb) || jsonb_build_array(v_item));
    UPDATE public.pms_ta_groups SET data = v_after, version = version + 1, updated_at = now() WHERE id = v_gid;
    v_res := jsonb_build_object('groupId', v_gid, 'adjustment', v_item);

  ELSIF v_kind = 'send_statement' THEN
    v_cid := btrim(coalesce(p_body->>'statementId', 'STMT-' || substr(md5(p_request), 1, 10)));
    v_code := upper(btrim(coalesce(p_body->>'agencyCode', '')));
    v_entity_id := v_cid;
    INSERT INTO public.pms_ta_statements(id, agency_code, period_from, period_to, status, snapshot, sent_by)
    VALUES (
      v_cid, v_code, (p_body->>'periodFrom')::date, (p_body->>'periodTo')::date,
      'sent', p_body->'snapshot', v_actor
    );
    v_res := jsonb_build_object('statementId', v_cid, 'status', 'sent');

  ELSIF v_kind = 'update_statement_status' THEN
    v_cid := btrim(coalesce(p_body->>'statementId', ''));
    v_status := p_body->>'status';
    IF v_status NOT IN ('confirmed', 'disputed') THEN RAISE EXCEPTION 'Trạng thái đối chiếu không hợp lệ'; END IF;
    v_entity_id := v_cid;
    -- Only status/note updates — immutable snapshot column is NEVER touched!
    UPDATE public.pms_ta_statements SET status = v_status, updated_at = now() WHERE id = v_cid;
    v_res := jsonb_build_object('statementId', v_cid, 'status', v_status);

  -- ==================== 9. CREDIT DECISION & v2.4 CUTOVER ====================
  ELSIF v_kind = 'credit_decision' THEN
    v_code := upper(btrim(coalesce(p_body->>'agencyCode', '')));
    SELECT data INTO v_before FROM public.pms_ta_agencies WHERE code = v_code;
    IF v_before IS NULL THEN RAISE EXCEPTION 'Không tìm thấy đại lý %', v_code; END IF;
    v_entity_id := v_code;
    v_after := v_before || jsonb_build_object(
      'creditStatus', coalesce(p_body->>'creditStatus', v_before->>'creditStatus', 'active'),
      'creditDecisionNote', v_reason,
      'creditDecisionBy', v_actor,
      'creditDecisionAt', now()::text
    );
    UPDATE public.pms_ta_agencies SET data = v_after, version = version + 1, updated_at = now() WHERE code = v_code;
    v_res := jsonb_build_object('agencyCode', v_code, 'creditStatus', v_after->>'creditStatus');

  ELSIF v_kind = 'run_v24_cutover' THEN
    v_day := coalesce((p_body->>'cutoffDate')::date, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
    v_entity_id := 'cutover:' || v_day::text;
    -- Idempotently insert opening balances ONLY for balances without existing PMS vouchers
    FOR v_item IN SELECT * FROM jsonb_array_elements(coalesce(p_body->'openingBalances', '[]'::jsonb)) LOOP
      INSERT INTO public.pms_ta_allocations(request_id, source_tx_id, agency_code, group_id, kind, amount, effective_day, detail, actor)
      VALUES (
        'CUTOVER:' || v_day::text || ':' || upper(v_item->>'agencyCode'),
        'OPENING-' || upper(v_item->>'agencyCode'),
        upper(v_item->>'agencyCode'), NULL, 'opening_balance', (v_item->>'amount')::bigint, v_day,
        jsonb_build_object('basis', coalesce(v_item->>'basis', 'Chuyển tiếp v2.4 → v2.5'), 'approvedBy', v_actor),
        v_actor
      )
      ON CONFLICT (request_id) DO NOTHING;
      IF FOUND THEN v_created_count := v_created_count + 1; END IF;
    END LOOP;
    v_res := jsonb_build_object('cutoffDate', v_day::text, 'openingBalancesCreated', v_created_count);

  -- ==================== 10. TIME-LIMITED RBAC DOCUMENT LINK ====================
  ELSIF v_kind = 'get_doc_link' THEN
    v_token := encode(extensions.gen_random_bytes(24), 'hex');
    v_entity_id := coalesce(p_body->>'docId', 'doc');
    INSERT INTO public.pms_ta_doc_tokens(token, entity_type, entity_id, doc_id, required_perm, issued_by, expires_at)
    VALUES (
      v_token,
      coalesce(p_body->>'entityType', 'group'),
      coalesce(p_body->>'entityId', ''),
      v_entity_id,
      CASE WHEN coalesce(p_body->>'restrictedToManager', 'false')::boolean THEN 'reports:management' ELSE 'bookings:read' END,
      v_actor,
      now() + make_interval(mins => greatest(1, least(60, coalesce((p_body->>'ttlMinutes')::int, 15))))
    );
    v_res := jsonb_build_object('token', v_token, 'docId', v_entity_id, 'expiresInMinutes', greatest(1, least(60, coalesce((p_body->>'ttlMinutes')::int, 15))));

  ELSE
    RAISE EXCEPTION 'Nghiệp vụ v2.5 không được hỗ trợ: %', v_kind;
  END IF;

  v_next_ver := public._pms25_bump_version(v_actor);

  INSERT INTO public.pms_ta_audit_events(request_id, kind, entity_id, actor, before_val, after_val, reason, body_hash, result)
  VALUES (p_request, v_kind, v_entity_id, v_actor, v_before, v_after, v_reason, v_hash, v_res);

  RETURN jsonb_build_object('ok', true, 'replay', false, 'storeVersion', v_next_ver, 'result', v_res);
END $$;

-- RBAC + expiry verification for time-limited document links (Scenario I)
CREATE OR REPLACE FUNCTION public.pms_ta_verify_doc_token(
  p_token TEXT,
  p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_rec public.pms_ta_doc_tokens%ROWTYPE;
BEGIN
  SELECT * INTO v_rec FROM public.pms_ta_doc_tokens WHERE token = p_token;
  IF NOT FOUND THEN RAISE EXCEPTION 'FORBIDDEN: Liên kết tài liệu không tồn tại hoặc đã bị thu hồi'; END IF;
  IF v_rec.expires_at < now() THEN RAISE EXCEPTION 'FORBIDDEN: Liên kết tài liệu đã hết hạn'; END IF;
  PERFORM public._pms_require_session(p_session_token, v_rec.required_perm);
  RETURN jsonb_build_object('ok', true, 'entityType', v_rec.entity_type, 'entityId', v_rec.entity_id, 'docId', v_rec.doc_id);
END $$;

REVOKE ALL ON FUNCTION public.pms_ta_get_state(TEXT), public.pms_ta_apply(JSONB, BIGINT, TEXT, TEXT), public.pms_ta_verify_doc_token(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pms_ta_get_state(TEXT), public.pms_ta_apply(JSONB, BIGINT, TEXT, TEXT), public.pms_ta_verify_doc_token(TEXT, TEXT) TO anon, authenticated;

-- Guard partial JSON restore once v2.5 TA history exists (require full pg_dump/pg_restore)
DO $$ BEGIN
  IF to_regprocedure('public._pms25_restore_base(jsonb,text,text)') IS NULL THEN
    ALTER FUNCTION public.pms_restore_full_backup(jsonb,text,text) RENAME TO _pms25_restore_base;
  END IF;
END $$;
CREATE OR REPLACE FUNCTION public.pms_restore_full_backup(p_backup JSONB, p_actor_name TEXT DEFAULT '', p_session_token TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM public._pms_require_session(p_session_token, 'admin:restore');
  PERFORM pg_advisory_xact_lock(72839104);
  IF EXISTS (SELECT 1 FROM public.pms_ta_groups) OR EXISTS (SELECT 1 FROM public.pms_ta_allocations) THEN
    RAISE EXCEPTION 'Có lịch sử hợp đồng/công nợ đại lý v2.5. Dùng bản sao lưu toàn cơ sở dữ liệu (pg_dump/pg_restore)';
  END IF;
  RETURN public._pms25_restore_base(p_backup, p_actor_name, p_session_token);
END $$;
REVOKE ALL ON FUNCTION public._pms25_restore_base(jsonb,text,text), public.pms_restore_full_backup(jsonb,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_restore_full_backup(jsonb,text,text) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
