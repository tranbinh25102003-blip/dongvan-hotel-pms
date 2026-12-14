-- ==========================================================================
-- Dongvan Ville du H'mong Hotel PMS — v2.0.0 Incremental Migration (MỐC 3–5)
-- Server-Authoritative Enterprise General Ledger (GL), Atomic JSON Import,
-- Period Closing Workflow (Draft -> Reconciled -> Approved -> Locked/Unlock),
-- Immutable Published Snapshots, and Versioned Backup v6 Restore/Preservation.
--
-- Apply AFTER: supabase/schema.sql -> v1.9.1-migration.sql -> v1.9.3-m2-shifts-cancel-charges.sql
-- Safe to run multiple times (idempotent, single transaction).
-- ==========================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public._pms_default_enterprise_gl()
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT jsonb_build_object(
    'schemaVersion', 1,
    'glVersion', 0,
    'sourceMode', 'pms_plus_external',
    'activeEntityId', 'ent_dongvan_main',
    'entities', jsonb_build_array(
      jsonb_build_object(
        'id', 'ent_dongvan_main',
        'name', 'Dongvan Ville du H''mong Hotel',
        'taxCode', '',
        'currency', 'VND',
        'regimeNote', 'Sổ kế toán quản trị nội bộ (VND). Cần kế toán trưởng xác nhận chế độ kế toán TT200/TT133 trước khi nộp báo cáo pháp định.',
        'properties', jsonb_build_array(jsonb_build_object('id', 'prop_dongvan_1', 'name', 'Cơ sở chính Đồng Văn (26 phòng + 8 giường Dorm)')),
        'active', true
      )
    ),
    'accounts', jsonb_build_array(
      jsonb_build_object('code','1111','name','Tiền mặt tại quầy lễ tân','groupKey','cash','normalSide','debit','fundId','cash_frontdesk','active',true),
      jsonb_build_object('code','1121','name','Tiền gửi ngân hàng','groupKey','cash','normalSide','debit','fundId','bank_main','active',true),
      jsonb_build_object('code','1311','name','Phải thu khách lưu trú & đoàn','groupKey','ar','normalSide','debit','active',true),
      jsonb_build_object('code','1312','name','Phải thu kênh OTA','groupKey','ar','normalSide','debit','active',true),
      jsonb_build_object('code','1521','name','Hàng tồn kho & vật tư khách sạn','groupKey','inventory','normalSide','debit','active',true),
      jsonb_build_object('code','1421','name','Chi phí trả trước & công cụ phân bổ','groupKey','otherCurrent','normalSide','debit','active',true),
      jsonb_build_object('code','2111','name','Nguyên giá tài sản cố định','groupKey','fixed','normalSide','debit','active',true),
      jsonb_build_object('code','2141','name','Hao mòn lũy kế TSCĐ','groupKey','depreciation','normalSide','credit','active',true),
      jsonb_build_object('code','2421','name','Tài sản dài hạn khác','groupKey','longAssets','normalSide','debit','active',true),
      jsonb_build_object('code','3311','name','Phải trả nhà cung cấp','groupKey','ap','normalSide','credit','active',true),
      jsonb_build_object('code','131C','name','Khách trả trước & tiền cọc đặt phòng','groupKey','deposits','normalSide','credit','active',true),
      jsonb_build_object('code','3331','name','Thuế và các khoản phải nộp Nhà nước','groupKey','taxes','normalSide','credit','active',true),
      jsonb_build_object('code','3341','name','Phải trả người lao động & BHXH','groupKey','wages','normalSide','credit','active',true),
      jsonb_build_object('code','3351','name','Chi phí phải trả / vay ngắn hạn khác','groupKey','shortDebt','normalSide','credit','active',true),
      jsonb_build_object('code','3411','name','Vay và nợ thuê tài chính ngắn hạn','groupKey','shortDebt','normalSide','credit','active',true),
      jsonb_build_object('code','3412','name','Vay và nợ dài hạn','groupKey','longDebt','normalSide','credit','active',true),
      jsonb_build_object('code','4111','name','Vốn góp của chủ sở hữu','groupKey','capital','normalSide','credit','active',true),
      jsonb_build_object('code','4211','name','Lợi nhuận sau thuế chưa phân phối','groupKey','retained','normalSide','credit','active',true),
      jsonb_build_object('code','4181','name','Quỹ & vốn chủ sở hữu khác','groupKey','otherEquity','normalSide','credit','active',true),
      jsonb_build_object('code','5111','name','Doanh thu dịch vụ phòng nghỉ','groupKey','room','normalSide','credit','active',true),
      jsonb_build_object('code','5112','name','Doanh thu Dorm nội bộ','groupKey','dorm','normalSide','credit','active',true),
      jsonb_build_object('code','5113','name','Doanh thu dịch vụ ngoài phòng','groupKey','service','normalSide','credit','active',true),
      jsonb_build_object('code','5118','name','Doanh thu bán hàng khác','groupKey','salesOther','normalSide','credit','active',true),
      jsonb_build_object('code','5211','name','Chiết khấu & giảm trừ doanh thu','groupKey','discounts','normalSide','debit','active',true),
      jsonb_build_object('code','6321','name','Giá vốn dịch vụ lưu trú','groupKey','cogs','normalSide','debit','active',true),
      jsonb_build_object('code','6411','name','Chi phí bán hàng & hoa hồng OTA','groupKey','selling','normalSide','debit','active',true),
      jsonb_build_object('code','6421','name','Chi phí quản lý doanh nghiệp','groupKey','admin','normalSide','debit','active',true),
      jsonb_build_object('code','5151','name','Doanh thu hoạt động tài chính','groupKey','finIncome','normalSide','credit','active',true),
      jsonb_build_object('code','6351','name','Chi phí tài chính & phí ngân hàng','groupKey','finExpense','normalSide','debit','active',true),
      jsonb_build_object('code','7111','name','Thu nhập khác (giữ cọc hủy phòng theo chính sách)','groupKey','otherIncome','normalSide','credit','active',true),
      jsonb_build_object('code','8111','name','Chi phí khác & chênh lệch kiểm kê đã duyệt','groupKey','otherExpense','normalSide','debit','active',true),
      jsonb_build_object('code','8211','name','Chi phí thuế thu nhập doanh nghiệp','groupKey','incomeTax','normalSide','debit','active',true)
    ),
    'mapping', jsonb_build_object(
      'cashFrontdesk','1111','bankMain','1121','arCustomer','1311','arOta','1312',
      'customerDeposit','131C','apSupplier','3311','roomRevenue','5111','dormRevenue','5112',
      'serviceRevenue','5113','discounts','5211','retainedCancelDeposit','7111','cashDiscrepancy','8111'
    ),
    'openingBalances', '[]'::jsonb,
    'entries', '[]'::jsonb,
    'periods', '{}'::jsonb,
    'budgets', '{}'::jsonb,
    'notes', jsonb_build_array(
      jsonb_build_object('title','Phạm vi báo cáo','text','Áp dụng cho Dongvan Ville du H''mong Hotel (đơn vị tiền tệ: VND nguyên đồng).')
    ),
    'auditLogs', '[]'::jsonb,
    'publishedSnapshots', '[]'::jsonb,
    'updatedAt', now()::text
  );
$$;

CREATE OR REPLACE FUNCTION public._pms_read_enterprise_gl()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_val JSONB;
  v_def JSONB := public._pms_default_enterprise_gl();
BEGIN
  SELECT value INTO v_val FROM public.pms_meta WHERE key = 'enterprise_gl_v1';
  IF v_val IS NULL OR jsonb_typeof(v_val) <> 'object' THEN
    RETURN v_def;
  END IF;
  RETURN v_def || v_val;
END;
$$;

CREATE OR REPLACE FUNCTION public._pms_gl_is_period_locked(
  p_gl JSONB,
  p_entity_id TEXT,
  p_period_key TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(
    (p_gl->'periods'->(COALESCE(NULLIF(BTRIM(p_entity_id), ''), COALESCE(p_gl->>'activeEntityId', 'ent_dongvan_main')) || ':' || COALESCE(p_period_key, ''))->>'status') = 'locked',
    FALSE
  );
$$;

CREATE OR REPLACE FUNCTION public._pms_gl_resolve_account(
  p_raw_key TEXT,
  p_accounts JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_key TEXT := BTRIM(COALESCE(p_raw_key, ''));
  v_acc JSONB;
BEGIN
  IF v_key = '' THEN RETURN NULL; END IF;
  SELECT a INTO v_acc
    FROM jsonb_array_elements(COALESCE(p_accounts, '[]'::jsonb)) AS a
   WHERE a->>'code' = v_key
   LIMIT 1;
  IF v_acc IS NOT NULL THEN RETURN v_acc; END IF;

  SELECT a INTO v_acc
    FROM jsonb_array_elements(COALESCE(p_accounts, '[]'::jsonb)) AS a
   WHERE a->>'groupKey' = v_key
   LIMIT 1;
  RETURN v_acc;
END;
$$;

CREATE OR REPLACE FUNCTION public._pms_gl_validate_entry(
  p_entry JSONB,
  p_gl JSONB,
  p_actor TEXT DEFAULT 'Quản lý'
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_accounts JSONB := COALESCE(p_gl->'accounts', public._pms_default_enterprise_gl()->'accounts');
  v_posting_date TEXT := BTRIM(COALESCE(NULLIF(p_entry->>'postingDate', ''), p_entry->>'date', ''));
  v_business_date TEXT;
  v_entity_id TEXT := COALESCE(NULLIF(BTRIM(p_entry->>'entityId'), ''), COALESCE(p_gl->>'activeEntityId', 'ent_dongvan_main'));
  v_property_id TEXT := COALESCE(NULLIF(BTRIM(p_entry->>'propertyId'), ''), 'prop_dongvan_1');
  v_lines JSONB := p_entry->'lines';
  v_line JSONB;
  v_acc JSONB;
  v_dr_num NUMERIC;
  v_cr_num NUMERIC;
  v_dr BIGINT;
  v_cr BIGINT;
  v_sum_dr BIGINT := 0;
  v_sum_cr BIGINT := 0;
  v_cash_net BIGINT := 0;
  v_clean_lines JSONB := '[]'::jsonb;
  v_flow TEXT := BTRIM(COALESCE(p_entry->>'flow', ''));
  v_flow_allocs JSONB := NULL;
  v_alloc JSONB;
  v_alloc_num NUMERIC;
  v_alloc_sum BIGINT := 0;
  v_id TEXT;
  v_voucher TEXT;
  v_now TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
BEGIN
  IF p_entry IS NULL OR jsonb_typeof(p_entry) <> 'object' THEN
    RAISE EXCEPTION 'INVALID_ENTRY: Thiếu dữ liệu chứng từ.';
  END IF;
  IF v_posting_date !~ '^\d{4}-\d{2}-\d{2}$' THEN
    RAISE EXCEPTION 'INVALID_ENTRY: Ngày hạch toán không hợp lệ (%).', v_posting_date;
  END IF;
  v_business_date := BTRIM(COALESCE(NULLIF(p_entry->>'businessDate', ''), v_posting_date));
  IF v_business_date !~ '^\d{4}-\d{2}-\d{2}$' THEN
    v_business_date := v_posting_date;
  END IF;
  IF v_lines IS NULL OR jsonb_typeof(v_lines) <> 'array' OR jsonb_array_length(v_lines) < 2 THEN
    RAISE EXCEPTION 'INVALID_ENTRY: Chứng từ phải có ít nhất 2 dòng Nợ/Có.';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(v_lines) LOOP
    IF jsonb_typeof(v_line) <> 'object' THEN
      RAISE EXCEPTION 'INVALID_ENTRY: Dòng hạch toán không hợp lệ.';
    END IF;
    v_acc := public._pms_gl_resolve_account(COALESCE(NULLIF(v_line->>'accountCode', ''), v_line->>'account', ''), v_accounts);
    IF v_acc IS NULL THEN
      RAISE EXCEPTION 'INVALID_ENTRY: Tài khoản chưa được khai báo/ánh xạ: %', COALESCE(v_line->>'accountCode', v_line->>'account', '');
    END IF;

    v_dr_num := COALESCE(NULLIF(BTRIM(COALESCE(v_line->>'debit', '')), '')::NUMERIC, 0);
    v_cr_num := COALESCE(NULLIF(BTRIM(COALESCE(v_line->>'credit', '')), '')::NUMERIC, 0);
    IF v_dr_num <> TRUNC(v_dr_num) OR v_cr_num <> TRUNC(v_cr_num) THEN
      RAISE EXCEPTION 'INVALID_ENTRY: Số tiền Nợ/Có phải là số nguyên VND.';
    END IF;
    v_dr := v_dr_num::BIGINT;
    v_cr := v_cr_num::BIGINT;
    IF v_dr < 0 OR v_cr < 0 OR ((v_dr > 0) = (v_cr > 0)) THEN
      RAISE EXCEPTION 'INVALID_ENTRY: Số tiền Nợ/Có phải dương ở đúng một bên.';
    END IF;

    v_sum_dr := v_sum_dr + v_dr;
    v_sum_cr := v_sum_cr + v_cr;
    IF v_acc->>'groupKey' = 'cash' THEN
      v_cash_net := v_cash_net + (v_dr - v_cr);
    END IF;

    v_clean_lines := v_clean_lines || jsonb_build_array(jsonb_build_object(
      'accountCode', v_acc->>'code',
      'groupKey', v_acc->>'groupKey',
      'accountName', v_acc->>'name',
      'debit', v_dr,
      'credit', v_cr,
      'department', COALESCE(NULLIF(BTRIM(v_line->>'department'), ''), NULLIF(BTRIM(p_entry->>'department'), ''), 'general'),
      'partner', COALESCE(NULLIF(BTRIM(v_line->>'partner'), ''), BTRIM(COALESCE(p_entry->>'partnerName', ''))),
      'memo', COALESCE(NULLIF(BTRIM(v_line->>'memo'), ''), BTRIM(COALESCE(p_entry->>'note', '')))
    ));
  END LOOP;

  IF v_sum_dr <= 0 OR v_sum_dr <> v_sum_cr THEN
    RAISE EXCEPTION 'INVALID_ENTRY: Chứng từ lệch Nợ (%) ≠ Có (%).', v_sum_dr, v_sum_cr;
  END IF;

  IF v_cash_net <> 0 THEN
    IF jsonb_typeof(p_entry->'flowAllocations') = 'array' AND jsonb_array_length(p_entry->'flowAllocations') > 0 THEN
      v_flow_allocs := '[]'::jsonb;
      FOR v_alloc IN SELECT * FROM jsonb_array_elements(p_entry->'flowAllocations') LOOP
        IF COALESCE(v_alloc->>'flow', '') NOT IN ('operating', 'investing', 'financing', 'exchange') THEN
          RAISE EXCEPTION 'INVALID_ENTRY: Loại lưu chuyển tiền không hợp lệ.';
        END IF;
        v_alloc_num := COALESCE((v_alloc->>'amount')::NUMERIC, 0);
        IF v_alloc_num <> TRUNC(v_alloc_num) OR v_alloc_num = 0 THEN
          RAISE EXCEPTION 'INVALID_ENTRY: Phân bổ lưu chuyển tiền phải là số nguyên khác 0.';
        END IF;
        v_alloc_sum := v_alloc_sum + v_alloc_num::BIGINT;
        v_flow_allocs := v_flow_allocs || jsonb_build_array(jsonb_build_object(
          'flow', v_alloc->>'flow',
          'amount', v_alloc_num::BIGINT,
          'note', COALESCE(v_alloc->>'note', '')
        ));
      END LOOP;
      IF v_alloc_sum <> v_cash_net THEN
        RAISE EXCEPTION 'INVALID_ENTRY: Tổng phân bổ lưu chuyển tiền (%) khác biến động tiền ròng (%).', v_alloc_sum, v_cash_net;
      END IF;
      v_flow := v_flow_allocs->0->>'flow';
    ELSE
      IF v_flow NOT IN ('operating', 'investing', 'financing', 'exchange') THEN
        RAISE EXCEPTION 'INVALID_ENTRY: Chứng từ thay đổi tiền ròng bắt buộc có phân loại lưu chuyển tiền (operating/investing/financing/exchange).';
      END IF;
    END IF;
  ELSE
    v_flow := '';
  END IF;

  v_id := COALESCE(NULLIF(BTRIM(p_entry->>'id'), ''), 'gle_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 14));
  v_voucher := COALESCE(NULLIF(BTRIM(p_entry->>'voucherNo'), ''), NULLIF(BTRIM(p_entry->>'id'), ''), 'CT-' || replace(v_posting_date, '-', '') || '-' || upper(substr(v_id, length(v_id) - 3)));

  RETURN jsonb_build_object(
    'id', v_id,
    'voucherNo', v_voucher,
    'entityId', v_entity_id,
    'propertyId', v_property_id,
    'periodKey', substr(v_posting_date, 1, 7),
    'postingDate', v_posting_date,
    'businessDate', v_business_date,
    'currency', 'VND',
    'sourceType', COALESCE(NULLIF(BTRIM(p_entry->>'sourceType'), ''), 'manual'),
    'sourceEventId', BTRIM(COALESCE(p_entry->>'sourceEventId', '')),
    'eventType', COALESCE(NULLIF(BTRIM(p_entry->>'eventType'), ''), 'post'),
    'department', COALESCE(NULLIF(BTRIM(p_entry->>'department'), ''), 'general'),
    'partnerName', BTRIM(COALESCE(p_entry->>'partnerName', '')),
    'invoiceId', BTRIM(COALESCE(p_entry->>'invoiceId', '')),
    'bookingId', BTRIM(COALESCE(p_entry->>'bookingId', '')),
    'groupCode', BTRIM(COALESCE(p_entry->>'groupCode', '')),
    'intercompany', COALESCE((p_entry->>'intercompany')::BOOLEAN, FALSE),
    'isElimination', COALESCE((p_entry->>'isElimination')::BOOLEAN, FALSE) OR (COALESCE(p_entry->>'sourceType', '') = 'elimination'),
    'flow', v_flow,
    'flowAllocations', v_flow_allocs,
    'totalDebit', v_sum_dr,
    'cashMovement', v_cash_net,
    'status', CASE WHEN p_entry->>'status' = 'reversed' THEN 'reversed' ELSE 'posted' END,
    'reversesEntryId', BTRIM(COALESCE(p_entry->>'reversesEntryId', '')),
    'reversedByEntryId', BTRIM(COALESCE(p_entry->>'reversedByEntryId', '')),
    'approvedBy', COALESCE(NULLIF(BTRIM(p_entry->>'approvedBy'), ''), p_actor),
    'note', BTRIM(COALESCE(p_entry->>'note', '')),
    'lines', v_clean_lines,
    'createdAt', COALESCE(NULLIF(BTRIM(p_entry->>'createdAt'), ''), v_now)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public._pms_gl_validate_opening(
  p_ob JSONB,
  p_gl JSONB,
  p_actor TEXT DEFAULT 'Quản lý'
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_accounts JSONB := COALESCE(p_gl->'accounts', public._pms_default_enterprise_gl()->'accounts');
  v_as_of TEXT := BTRIM(COALESCE(NULLIF(p_ob->>'asOfDate', ''), p_ob->>'date', ''));
  v_entity_id TEXT := COALESCE(NULLIF(BTRIM(p_ob->>'entityId'), ''), COALESCE(p_gl->>'activeEntityId', 'ent_dongvan_main'));
  v_line JSONB;
  v_acc JSONB;
  v_amt_num NUMERIC;
  v_amt BIGINT;
  v_sum BIGINT := 0;
  v_clean_lines JSONB := '[]'::jsonb;
BEGIN
  IF p_ob IS NULL OR jsonb_typeof(p_ob) <> 'object' THEN
    RAISE EXCEPTION 'INVALID_OPENING: Chứng từ số dư đầu kỳ không hợp lệ.';
  END IF;
  IF v_as_of !~ '^\d{4}-\d{2}-\d{2}$' THEN
    RAISE EXCEPTION 'INVALID_OPENING: Ngày số dư đầu kỳ không hợp lệ.';
  END IF;
  IF public._pms_gl_is_period_locked(p_gl, v_entity_id, substr(v_as_of, 1, 7)) THEN
    RAISE EXCEPTION 'PERIOD_LOCKED: Kỳ % đã khóa, không thể sửa số dư đầu kỳ.', substr(v_as_of, 1, 7);
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(COALESCE(p_ob->'lines', '[]'::jsonb)) LOOP
    v_acc := public._pms_gl_resolve_account(COALESCE(NULLIF(v_line->>'accountCode', ''), v_line->>'account', ''), v_accounts);
    IF v_acc IS NULL THEN
      RAISE EXCEPTION 'INVALID_OPENING: Tài khoản số dư đầu kỳ chưa khai báo: %', COALESCE(v_line->>'accountCode', v_line->>'account', '');
    END IF;
    IF v_line ? 'amount' THEN
      v_amt_num := COALESCE((v_line->>'amount')::NUMERIC, 0);
    ELSE
      v_amt_num := COALESCE((v_line->>'debit')::NUMERIC, 0) - COALESCE((v_line->>'credit')::NUMERIC, 0);
    END IF;
    IF v_amt_num <> TRUNC(v_amt_num) THEN
      RAISE EXCEPTION 'INVALID_OPENING: Số dư đầu kỳ phải là số nguyên VND.';
    END IF;
    v_amt := v_amt_num::BIGINT;
    IF v_amt = 0 THEN CONTINUE; END IF;
    v_sum := v_sum + v_amt;
    v_clean_lines := v_clean_lines || jsonb_build_array(jsonb_build_object(
      'accountCode', v_acc->>'code',
      'groupKey', v_acc->>'groupKey',
      'accountName', v_acc->>'name',
      'amount', v_amt
    ));
  END LOOP;

  IF v_sum <> 0 THEN
    RAISE EXCEPTION 'INVALID_OPENING: Số dư đầu kỳ không cân bằng (Tổng Nợ - Có = %).', v_sum;
  END IF;

  RETURN jsonb_build_object(
    'id', COALESCE(NULLIF(BTRIM(p_ob->>'id'), ''), 'glob_' || v_entity_id || '_' || replace(v_as_of, '-', '')),
    'entityId', v_entity_id,
    'asOfDate', v_as_of,
    'note', BTRIM(COALESCE(p_ob->>'note', '')),
    'approvedBy', COALESCE(NULLIF(BTRIM(p_ob->>'approvedBy'), ''), p_actor),
    'updatedAt', now()::text,
    'lines', v_clean_lines
  );
END;
$$;

CREATE OR REPLACE FUNCTION public._pms_write_enterprise_gl(
  p_gl JSONB,
  p_audit_item JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_now_txt TEXT := to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_ver INTEGER := GREATEST(0, COALESCE((p_gl->>'glVersion')::INTEGER, 0)) + 1;
  v_logs JSONB := COALESCE(p_gl->'auditLogs', '[]'::jsonb);
  v_out JSONB;
BEGIN
  IF p_audit_item IS NOT NULL THEN
    v_logs := v_logs || jsonb_build_array(
      jsonb_build_object(
        'id', 'gla_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 12),
        'ts', v_now_txt
      ) || p_audit_item
    );
    IF jsonb_array_length(v_logs) > 300 THEN
      SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) INTO v_logs
        FROM (SELECT x FROM jsonb_array_elements(v_logs) WITH ORDINALITY AS t(x, ord) ORDER BY ord DESC LIMIT 300) sub;
    END IF;
  END IF;

  v_out := p_gl || jsonb_build_object(
    'glVersion', v_ver,
    'auditLogs', v_logs,
    'updatedAt', v_now_txt
  );

  INSERT INTO public.pms_meta (key, value, updated_at)
  VALUES ('enterprise_gl_v1', v_out, v_now)
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = v_now;

  RETURN v_out;
END;
$$;

-- -------------------- Public GL RPCs (RBAC: reports:management) --------------------

CREATE OR REPLACE FUNCTION public.pms_gl_get_state(p_session_token TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_ver INTEGER := 0;
BEGIN
  PERFORM public._pms_require_session(p_session_token, 'reports:management');
  PERFORM pg_advisory_xact_lock_shared(72839104);
  SELECT COALESCE((value->>'version')::INTEGER, 0) INTO v_ver FROM public.pms_meta WHERE key = 'store_version';
  RETURN jsonb_build_object(
    'ok', true,
    'enterpriseGlState', public._pms_read_enterprise_gl(),
    'storeVersion', COALESCE(v_ver, 0)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_gl_save_setup(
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
  v_role TEXT;
  v_gl JSONB;
  v_ob JSONB;
  v_clean_obs JSONB := '[]'::jsonb;
  v_clean_ob JSONB;
  v_saved JSONB;
  v_store_ver INTEGER;
  v_audit JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'reports:management');
  v_actor := COALESCE(NULLIF(v_session->>'staffName', ''), v_session->>'username', 'Quản lý');
  v_role := COALESCE(v_session->>'role', 'manager');
  PERFORM pg_advisory_xact_lock(72839104);

  v_gl := public._pms_read_enterprise_gl();
  IF jsonb_typeof(p_payload->'entities') = 'array' AND jsonb_array_length(p_payload->'entities') > 0 THEN
    v_gl := jsonb_set(v_gl, '{entities}', p_payload->'entities', true);
  END IF;
  IF NULLIF(BTRIM(COALESCE(p_payload->>'activeEntityId', '')), '') IS NOT NULL THEN
    v_gl := jsonb_set(v_gl, '{activeEntityId}', to_jsonb(BTRIM(p_payload->>'activeEntityId')), true);
  END IF;
  IF jsonb_typeof(p_payload->'accounts') = 'array' AND jsonb_array_length(p_payload->'accounts') > 0 THEN
    v_gl := jsonb_set(v_gl, '{accounts}', p_payload->'accounts', true);
  END IF;
  IF jsonb_typeof(p_payload->'mapping') = 'object' THEN
    v_gl := jsonb_set(v_gl, '{mapping}', COALESCE(v_gl->'mapping', '{}'::jsonb) || (p_payload->'mapping'), true);
  END IF;
  IF jsonb_typeof(p_payload->'budgets') = 'object' THEN
    v_gl := jsonb_set(v_gl, '{budgets}', p_payload->'budgets', true);
  END IF;
  IF jsonb_typeof(p_payload->'notes') = 'array' THEN
    v_gl := jsonb_set(v_gl, '{notes}', p_payload->'notes', true);
  END IF;
  IF COALESCE(p_payload->>'sourceMode', '') IN ('pms_plus_external', 'external_master') THEN
    v_gl := jsonb_set(v_gl, '{sourceMode}', to_jsonb(p_payload->>'sourceMode'), true);
  END IF;

  IF jsonb_typeof(p_payload->'openingBalances') = 'array' THEN
    FOR v_ob IN SELECT * FROM jsonb_array_elements(p_payload->'openingBalances') LOOP
      v_clean_obs := v_clean_obs || jsonb_build_array(public._pms_gl_validate_opening(v_ob, v_gl, v_actor));
    END LOOP;
    v_gl := jsonb_set(v_gl, '{openingBalances}', v_clean_obs, true);
  ELSIF jsonb_typeof(p_payload->'openingVoucher') = 'object' THEN
    v_clean_ob := public._pms_gl_validate_opening(p_payload->'openingVoucher', v_gl, v_actor);
    SELECT COALESCE(jsonb_agg(o), '[]'::jsonb) INTO v_clean_obs
      FROM jsonb_array_elements(COALESCE(v_gl->'openingBalances', '[]'::jsonb)) AS o
     WHERE NOT (o->>'entityId' = v_clean_ob->>'entityId' AND o->>'asOfDate' = v_clean_ob->>'asOfDate');
    v_gl := jsonb_set(v_gl, '{openingBalances}', v_clean_obs || jsonb_build_array(v_clean_ob), true);
  END IF;

  v_saved := public._pms_write_enterprise_gl(v_gl, jsonb_build_object(
    'action', 'GL_SETUP_SAVE',
    'actor', v_actor,
    'role', v_role,
    'summary', 'Cập nhật cấu hình sổ cái doanh nghiệp (' || jsonb_array_length(v_gl->'accounts') || ' TK)'
  ));
  v_store_ver := public._pms_bump_version('GL_SETUP_SAVE', '', '', v_actor);
  v_audit := public._pms_append_audit(jsonb_build_object(
    'action', 'GL_SETUP_SAVE',
    'actorName', v_actor,
    'summary', '[GL] Cập nhật cấu hình Sổ cái doanh nghiệp.'
  ));

  RETURN jsonb_build_object('ok', true, 'enterpriseGlState', v_saved, 'auditEntry', v_audit, 'storeVersion', v_store_ver);
EXCEPTION
  WHEN OTHERS THEN
    IF SQLERRM LIKE 'PERIOD_LOCKED:%' THEN
      RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'PERIOD_LOCKED', 'error', replace(SQLERRM, 'PERIOD_LOCKED: ', ''));
    ELSIF SQLERRM LIKE 'INVALID_%' THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_SETUP', 'error', regexp_replace(SQLERRM, '^INVALID_[A-Z_]+:\s*', ''));
    END IF;
    RAISE;
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_gl_post_entry(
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
  v_role TEXT;
  v_gl JSONB;
  v_clean JSONB;
  v_dup JSONB;
  v_saved JSONB;
  v_store_ver INTEGER;
  v_audit JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'reports:management');
  v_actor := COALESCE(NULLIF(v_session->>'staffName', ''), v_session->>'username', 'Quản lý');
  v_role := COALESCE(v_session->>'role', 'manager');
  PERFORM pg_advisory_xact_lock(72839104);

  v_gl := public._pms_read_enterprise_gl();
  v_clean := public._pms_gl_validate_entry(p_payload, v_gl, v_actor);

  IF public._pms_gl_is_period_locked(v_gl, v_clean->>'entityId', v_clean->>'periodKey') THEN
    RETURN jsonb_build_object(
      'ok', false,
      'status', 409,
      'code', 'PERIOD_LOCKED',
      'periodKey', v_clean->>'periodKey',
      'error', 'Kỳ ' || (v_clean->>'periodKey') || ' đã khóa. Vui lòng hạch toán bút toán điều chỉnh vào kỳ mở tiếp theo hoặc mở khóa kỳ có lý do & phê duyệt.'
    );
  END IF;

  IF COALESCE(v_clean->>'sourceEventId', '') <> '' THEN
    SELECT e INTO v_dup
      FROM jsonb_array_elements(COALESCE(v_gl->'entries', '[]'::jsonb)) AS e
     WHERE e->>'entityId' = v_clean->>'entityId'
       AND e->>'sourceType' = v_clean->>'sourceType'
       AND e->>'sourceEventId' = v_clean->>'sourceEventId'
       AND e->>'eventType' = v_clean->>'eventType'
       AND COALESCE(e->>'status', 'posted') <> 'reversed'
     LIMIT 1;
    IF v_dup IS NOT NULL THEN
      SELECT COALESCE((value->>'version')::INTEGER, 0) INTO v_store_ver FROM public.pms_meta WHERE key = 'store_version';
      RETURN jsonb_build_object('ok', true, 'idempotentReplay', true, 'entry', v_dup, 'enterpriseGlState', v_gl, 'storeVersion', COALESCE(v_store_ver, 0));
    END IF;
  END IF;

  v_gl := jsonb_set(v_gl, '{entries}', COALESCE(v_gl->'entries', '[]'::jsonb) || jsonb_build_array(v_clean), true);
  v_saved := public._pms_write_enterprise_gl(v_gl, jsonb_build_object(
    'action', 'GL_POST_ENTRY',
    'actor', v_actor,
    'role', v_role,
    'entryId', v_clean->>'id',
    'voucherNo', v_clean->>'voucherNo',
    'periodKey', v_clean->>'periodKey',
    'totalDebit', (v_clean->>'totalDebit')::BIGINT,
    'summary', 'Ghi sổ cái ' || (v_clean->>'voucherNo') || ' (' || (v_clean->>'postingDate') || ')'
  ));
  v_store_ver := public._pms_bump_version('GL_POST_ENTRY', '', '', v_actor);
  v_audit := public._pms_append_audit(jsonb_build_object(
    'action', 'GL_POST_ENTRY',
    'actorName', v_actor,
    'voucherCode', v_clean->>'voucherNo',
    'summary', '[GL] Ghi bút toán ' || (v_clean->>'voucherNo') || ' (' || (v_clean->>'postingDate') || ')'
  ));
  RETURN jsonb_build_object('ok', true, 'idempotentReplay', false, 'entry', v_clean, 'enterpriseGlState', v_saved, 'auditEntry', v_audit, 'storeVersion', v_store_ver);
EXCEPTION
  WHEN OTHERS THEN
    IF SQLERRM LIKE 'INVALID_ENTRY:%' THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_JOURNAL_ENTRY', 'error', replace(SQLERRM, 'INVALID_ENTRY: ', ''));
    END IF;
    RAISE;
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_gl_reverse_entry(
  p_entry_id TEXT,
  p_payload JSONB DEFAULT '{}'::jsonb,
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
  v_role TEXT;
  v_reason TEXT := BTRIM(COALESCE(NULLIF(p_payload->>'reason', ''), p_payload->>'note', ''));
  v_gl JSONB;
  v_orig JSONB;
  v_rev_date TEXT;
  v_rev_period TEXT;
  v_mirror_lines JSONB := '[]'::jsonb;
  v_ln JSONB;
  v_mirror_allocs JSONB := NULL;
  v_al JSONB;
  v_rev JSONB;
  v_new_entries JSONB := '[]'::jsonb;
  v_e JSONB;
  v_orig_updated JSONB;
  v_saved JSONB;
  v_store_ver INTEGER;
  v_audit JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'reports:management');
  v_actor := COALESCE(NULLIF(v_session->>'staffName', ''), v_session->>'username', 'Quản lý');
  v_role := COALESCE(v_session->>'role', 'manager');
  IF v_reason = '' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'REASON_REQUIRED', 'error', 'Vui lòng nhập lý do đảo bút toán.');
  END IF;
  PERFORM pg_advisory_xact_lock(72839104);

  v_gl := public._pms_read_enterprise_gl();
  SELECT e INTO v_orig
    FROM jsonb_array_elements(COALESCE(v_gl->'entries', '[]'::jsonb)) AS e
   WHERE e->>'id' = p_entry_id
   LIMIT 1;
  IF v_orig IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 404, 'code', 'NOT_FOUND', 'error', 'Không tìm thấy bút toán cần đảo.');
  END IF;
  IF v_orig->>'status' = 'reversed' OR COALESCE(v_orig->>'reversedByEntryId', '') <> '' THEN
    RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'ALREADY_REVERSED', 'error', 'Bút toán ' || (v_orig->>'voucherNo') || ' đã được đảo trước đó.');
  END IF;

  v_rev_date := CASE WHEN COALESCE(p_payload->>'reversalDate', '') ~ '^\d{4}-\d{2}-\d{2}$' THEN p_payload->>'reversalDate' ELSE v_orig->>'postingDate' END;
  v_rev_period := substr(v_rev_date, 1, 7);
  IF public._pms_gl_is_period_locked(v_gl, v_orig->>'entityId', v_rev_period) THEN
    RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'PERIOD_LOCKED', 'periodKey', v_rev_period,
      'error', 'Kỳ ' || v_rev_period || ' đã khóa. Hãy chọn ngày đảo bút toán thuộc kỳ mở tiếp theo.');
  END IF;

  FOR v_ln IN SELECT * FROM jsonb_array_elements(v_orig->'lines') LOOP
    v_mirror_lines := v_mirror_lines || jsonb_build_array(jsonb_build_object(
      'accountCode', v_ln->>'accountCode',
      'debit', COALESCE((v_ln->>'credit')::BIGINT, 0),
      'credit', COALESCE((v_ln->>'debit')::BIGINT, 0),
      'department', COALESCE(v_ln->>'department', 'general'),
      'partner', COALESCE(v_ln->>'partner', ''),
      'memo', 'Đảo: ' || COALESCE(NULLIF(v_ln->>'memo', ''), v_orig->>'voucherNo')
    ));
  END LOOP;

  IF jsonb_typeof(v_orig->'flowAllocations') = 'array' AND jsonb_array_length(v_orig->'flowAllocations') > 0 THEN
    v_mirror_allocs := '[]'::jsonb;
    FOR v_al IN SELECT * FROM jsonb_array_elements(v_orig->'flowAllocations') LOOP
      v_mirror_allocs := v_mirror_allocs || jsonb_build_array(jsonb_build_object(
        'flow', v_al->>'flow',
        'amount', -COALESCE((v_al->>'amount')::BIGINT, 0),
        'note', COALESCE(v_al->>'note', '')
      ));
    END LOOP;
  END IF;

  v_rev := public._pms_gl_validate_entry(jsonb_build_object(
    'voucherNo', 'REV-' || (v_orig->>'voucherNo'),
    'entityId', v_orig->>'entityId',
    'propertyId', v_orig->>'propertyId',
    'postingDate', v_rev_date,
    'businessDate', v_orig->>'businessDate',
    'sourceType', 'reversal',
    'sourceEventId', v_orig->>'id',
    'eventType', 'reversal',
    'department', v_orig->>'department',
    'partnerName', v_orig->>'partnerName',
    'bookingId', v_orig->>'bookingId',
    'groupCode', v_orig->>'groupCode',
    'invoiceId', v_orig->>'invoiceId',
    'intercompany', COALESCE((v_orig->>'intercompany')::BOOLEAN, FALSE),
    'isElimination', COALESCE((v_orig->>'isElimination')::BOOLEAN, FALSE),
    'flow', COALESCE(v_orig->>'flow', ''),
    'flowAllocations', v_mirror_allocs,
    'reversesEntryId', v_orig->>'id',
    'approvedBy', v_actor,
    'note', 'Đảo bút toán ' || (v_orig->>'voucherNo') || ': ' || v_reason,
    'lines', v_mirror_lines
  ), v_gl, v_actor);

  v_orig_updated := v_orig || jsonb_build_object('status', 'reversed', 'reversedByEntryId', v_rev->>'id');
  FOR v_e IN SELECT * FROM jsonb_array_elements(COALESCE(v_gl->'entries', '[]'::jsonb)) LOOP
    IF v_e->>'id' = p_entry_id THEN
      v_new_entries := v_new_entries || jsonb_build_array(v_orig_updated);
    ELSE
      v_new_entries := v_new_entries || jsonb_build_array(v_e);
    END IF;
  END LOOP;
  v_new_entries := v_new_entries || jsonb_build_array(v_rev);
  v_gl := jsonb_set(v_gl, '{entries}', v_new_entries, true);

  v_saved := public._pms_write_enterprise_gl(v_gl, jsonb_build_object(
    'action', 'GL_REVERSE_ENTRY',
    'actor', v_actor,
    'role', v_role,
    'originalEntryId', v_orig->>'id',
    'reversalEntryId', v_rev->>'id',
    'voucherNo', v_rev->>'voucherNo',
    'periodKey', v_rev_period,
    'reason', v_reason,
    'summary', 'Đảo bút toán ' || (v_orig->>'voucherNo') || ' → ' || (v_rev->>'voucherNo')
  ));
  v_store_ver := public._pms_bump_version('GL_REVERSE_ENTRY', '', '', v_actor);
  v_audit := public._pms_append_audit(jsonb_build_object(
    'action', 'GL_REVERSE_ENTRY',
    'actorName', v_actor,
    'voucherCode', v_rev->>'voucherNo',
    'summary', '[GL] Đảo bút toán ' || (v_orig->>'voucherNo') || ' → ' || (v_rev->>'voucherNo') || ': ' || v_reason
  ));
  RETURN jsonb_build_object('ok', true, 'originalEntry', v_orig_updated, 'reversalEntry', v_rev, 'enterpriseGlState', v_saved, 'auditEntry', v_audit, 'storeVersion', v_store_ver);
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_gl_import_journal(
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
  v_role TEXT;
  v_journal JSONB;
  v_mode TEXT;
  v_gl JSONB;
  v_entity_id TEXT;
  v_as_of TEXT;
  v_ob_lines JSONB := '[]'::jsonb;
  v_k TEXT;
  v_v TEXT;
  v_ob_clean JSONB := NULL;
  v_raw_entries JSONB;
  v_raw_e JSONB;
  v_idx INTEGER := 0;
  v_clean JSONB;
  v_validated JSONB := '[]'::jsonb;
  v_batch_keys TEXT[] := ARRAY[]::TEXT[];
  v_bkey TEXT;
  v_imp_periods TEXT[] := ARRAY[]::TEXT[];
  v_base_entries JSONB := '[]'::jsonb;
  v_existing_keys TEXT[] := ARRAY[]::TEXT[];
  v_inserted INTEGER := 0;
  v_skipped INTEGER := 0;
  v_e JSONB;
  v_saved JSONB;
  v_store_ver INTEGER;
  v_audit JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'reports:management');
  v_actor := COALESCE(NULLIF(v_session->>'staffName', ''), v_session->>'username', 'Quản lý');
  v_role := COALESCE(v_session->>'role', 'manager');
  PERFORM pg_advisory_xact_lock(72839104);

  v_journal := CASE WHEN jsonb_typeof(p_payload->'journal') = 'object' THEN p_payload->'journal' ELSE p_payload END;
  v_mode := CASE WHEN p_payload->>'mode' = 'append' THEN 'append' ELSE 'replace_external' END;
  v_gl := public._pms_read_enterprise_gl();
  v_entity_id := COALESCE(NULLIF(BTRIM(p_payload->>'entityId'), ''), NULLIF(BTRIM(v_journal->>'entityId'), ''), COALESCE(v_gl->>'activeEntityId', 'ent_dongvan_main'));

  IF v_journal IS NULL OR jsonb_typeof(v_journal) <> 'object' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_JOURNAL', 'error', 'Dữ liệu sổ nhật ký không hợp lệ.');
  END IF;
  IF COALESCE(v_journal->>'format', '') NOT IN ('', 'dongvan-journal-v1', 'dongvan-gl-import-v1') THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'UNSUPPORTED_FORMAT', 'error', 'Định dạng sổ không hỗ trợ.');
  END IF;
  IF COALESCE(v_journal->>'currency', 'VND') <> 'VND' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'UNSUPPORTED_CURRENCY', 'error', 'Chỉ hỗ trợ đơn vị tiền tệ VND.');
  END IF;
  v_raw_entries := v_journal->'entries';
  IF v_raw_entries IS NULL OR jsonb_typeof(v_raw_entries) <> 'array' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'MISSING_ENTRIES', 'error', 'File nhập thiếu danh sách entries.');
  END IF;

  -- 1. Validate opening balance BEFORE mutating anything
  IF jsonb_typeof(v_journal->'opening') = 'object' THEN
    v_as_of := CASE
      WHEN COALESCE(v_journal->>'from', '') ~ '^\d{4}-\d{2}-\d{2}$' THEN v_journal->>'from'
      WHEN jsonb_array_length(v_raw_entries) > 0 AND COALESCE(v_raw_entries->0->>'date', v_raw_entries->0->>'postingDate', '') ~ '^\d{4}-\d{2}-\d{2}$'
        THEN substr(COALESCE(v_raw_entries->0->>'date', v_raw_entries->0->>'postingDate'), 1, 7) || '-01'
      ELSE to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
    END;
    FOR v_k, v_v IN SELECT key, value FROM jsonb_each_text(v_journal->'opening') LOOP
      v_ob_lines := v_ob_lines || jsonb_build_array(jsonb_build_object('account', v_k, 'amount', v_v::NUMERIC));
    END LOOP;
    v_ob_clean := public._pms_gl_validate_opening(jsonb_build_object(
      'id', 'glob_imp_' || v_entity_id || '_' || replace(v_as_of, '-', ''),
      'entityId', v_entity_id,
      'asOfDate', v_as_of,
      'note', 'Nhập số dư đầu kỳ từ ' || COALESCE(v_journal->>'enterprise', 'JSON'),
      'approvedBy', v_actor,
      'lines', v_ob_lines
    ), v_gl, v_actor);
  END IF;

  -- 2. Validate ALL entries strictly BEFORE mutating anything (atomic all-or-nothing!)
  FOR v_raw_e IN SELECT * FROM jsonb_array_elements(v_raw_entries) LOOP
    v_idx := v_idx + 1;
    v_clean := public._pms_gl_validate_entry(
      v_raw_e || jsonb_build_object(
        'id', '',
        'voucherNo', COALESCE(NULLIF(BTRIM(v_raw_e->>'voucherNo'), ''), NULLIF(BTRIM(v_raw_e->>'id'), ''), 'IMP-' || lpad(v_idx::text, 4, '0')),
        'entityId', v_entity_id,
        'sourceType', COALESCE(NULLIF(BTRIM(v_raw_e->>'sourceType'), ''), 'external_import'),
        'sourceEventId', COALESCE(NULLIF(BTRIM(v_raw_e->>'sourceEventId'), ''), NULLIF(BTRIM(v_raw_e->>'id'), ''), NULLIF(BTRIM(v_raw_e->>'voucherNo'), ''), 'imp_' || v_idx::text),
        'eventType', COALESCE(NULLIF(BTRIM(v_raw_e->>'eventType'), ''), 'import'),
        'approvedBy', v_actor
      ),
      v_gl,
      v_actor
    );
    IF public._pms_gl_is_period_locked(v_gl, v_clean->>'entityId', v_clean->>'periodKey') THEN
      RAISE EXCEPTION 'PERIOD_LOCKED: Dòng chứng từ #% (%) thuộc kỳ % đã khóa — hủy toàn bộ đợt nhập.', v_idx, v_clean->>'voucherNo', v_clean->>'periodKey';
    END IF;
    v_bkey := (v_clean->>'entityId') || '|' || (v_clean->>'sourceType') || '|' || (v_clean->>'sourceEventId') || '|' || (v_clean->>'eventType');
    IF v_bkey = ANY(v_batch_keys) THEN
      RAISE EXCEPTION 'INVALID_ENTRY: Trùng mã chứng từ #% (%) trong cùng file nhập — hủy toàn bộ đợt nhập.', v_idx, v_clean->>'voucherNo';
    END IF;
    v_batch_keys := array_append(v_batch_keys, v_bkey);
    IF NOT ((v_clean->>'periodKey') = ANY(v_imp_periods)) THEN
      v_imp_periods := array_append(v_imp_periods, v_clean->>'periodKey');
    END IF;
    v_validated := v_validated || jsonb_build_array(v_clean);
  END LOOP;

  -- 3. Commit atomically
  IF v_ob_clean IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(o), '[]'::jsonb) INTO v_ob_lines
      FROM jsonb_array_elements(COALESCE(v_gl->'openingBalances', '[]'::jsonb)) AS o
     WHERE NOT (o->>'entityId' = v_ob_clean->>'entityId' AND o->>'asOfDate' = v_ob_clean->>'asOfDate');
    v_gl := jsonb_set(v_gl, '{openingBalances}', v_ob_lines || jsonb_build_array(v_ob_clean), true);
  END IF;

  FOR v_e IN SELECT * FROM jsonb_array_elements(COALESCE(v_gl->'entries', '[]'::jsonb)) LOOP
    IF v_mode = 'replace_external'
       AND v_e->>'entityId' = v_entity_id
       AND v_e->>'sourceType' = 'external_import'
       AND NOT public._pms_gl_is_period_locked(v_gl, v_e->>'entityId', v_e->>'periodKey')
       AND (array_length(v_imp_periods, 1) IS NULL OR (v_e->>'periodKey') = ANY(v_imp_periods)) THEN
      CONTINUE;
    END IF;
    v_base_entries := v_base_entries || jsonb_build_array(v_e);
    IF COALESCE(v_e->>'sourceEventId', '') <> '' AND COALESCE(v_e->>'status', 'posted') <> 'reversed' THEN
      v_existing_keys := array_append(v_existing_keys, (v_e->>'entityId') || '|' || (v_e->>'sourceType') || '|' || (v_e->>'sourceEventId') || '|' || (v_e->>'eventType'));
    END IF;
  END LOOP;

  FOR v_e IN SELECT * FROM jsonb_array_elements(v_validated) LOOP
    v_bkey := (v_e->>'entityId') || '|' || (v_e->>'sourceType') || '|' || (v_e->>'sourceEventId') || '|' || (v_e->>'eventType');
    IF v_bkey = ANY(v_existing_keys) THEN
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;
    v_existing_keys := array_append(v_existing_keys, v_bkey);
    v_base_entries := v_base_entries || jsonb_build_array(v_e);
    v_inserted := v_inserted + 1;
  END LOOP;
  v_gl := jsonb_set(v_gl, '{entries}', v_base_entries, true);

  IF COALESCE(p_payload->>'sourceMode', '') IN ('pms_plus_external', 'external_master') THEN
    v_gl := jsonb_set(v_gl, '{sourceMode}', to_jsonb(p_payload->>'sourceMode'), true);
  END IF;
  IF jsonb_typeof(v_journal->'notes') = 'array' AND jsonb_array_length(v_journal->'notes') > 0 THEN
    v_gl := jsonb_set(v_gl, '{notes}', v_journal->'notes', true);
  END IF;

  v_saved := public._pms_write_enterprise_gl(v_gl, jsonb_build_object(
    'action', 'GL_IMPORT_JOURNAL',
    'actor', v_actor,
    'role', v_role,
    'entityId', v_entity_id,
    'mode', v_mode,
    'insertedCount', v_inserted,
    'skippedDuplicateCount', v_skipped,
    'summary', 'Nhập sổ nhật ký JSON (' || v_mode || '): +' || v_inserted || ' bút toán'
  ));
  v_store_ver := public._pms_bump_version('GL_IMPORT_JOURNAL', '', '', v_actor);
  v_audit := public._pms_append_audit(jsonb_build_object(
    'action', 'GL_IMPORT_JOURNAL',
    'actorName', v_actor,
    'summary', '[GL] Nhập sổ nhật ký JSON: +' || v_inserted || ' bút toán.'
  ));
  RETURN jsonb_build_object(
    'ok', true,
    'insertedCount', v_inserted,
    'skippedDuplicateCount', v_skipped,
    'openingUpdated', v_ob_clean IS NOT NULL,
    'enterpriseGlState', v_saved,
    'auditEntry', v_audit,
    'storeVersion', v_store_ver
  );
EXCEPTION
  WHEN OTHERS THEN
    IF SQLERRM LIKE 'PERIOD_LOCKED:%' THEN
      RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'PERIOD_LOCKED', 'error', replace(SQLERRM, 'PERIOD_LOCKED: ', ''));
    ELSIF SQLERRM LIKE 'INVALID_%' THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_ENTRY_IN_IMPORT', 'error', regexp_replace(SQLERRM, '^INVALID_[A-Z_]+:\s*', ''));
    END IF;
    RAISE;
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_gl_sync_pms(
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
  v_role TEXT;
  v_gl JSONB;
  v_raw_entries JSONB := COALESCE(p_payload->'entries', '[]'::jsonb);
  v_existing_keys TEXT[] := ARRAY[]::TEXT[];
  v_e JSONB;
  v_clean JSONB;
  v_key TEXT;
  v_posted JSONB := '[]'::jsonb;
  v_skipped_locked JSONB := '[]'::jsonb;
  v_next_entries JSONB;
  v_saved JSONB;
  v_store_ver INTEGER;
  v_audit JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'reports:management');
  v_actor := COALESCE(NULLIF(v_session->>'staffName', ''), v_session->>'username', 'Quản lý');
  v_role := COALESCE(v_session->>'role', 'manager');
  PERFORM pg_advisory_xact_lock(72839104);

  v_gl := public._pms_read_enterprise_gl();
  v_next_entries := COALESCE(v_gl->'entries', '[]'::jsonb);
  FOR v_e IN SELECT * FROM jsonb_array_elements(v_next_entries) LOOP
    IF COALESCE(v_e->>'sourceEventId', '') <> '' AND COALESCE(v_e->>'status', 'posted') <> 'reversed' THEN
      v_existing_keys := array_append(v_existing_keys, (v_e->>'entityId') || '|' || (v_e->>'sourceType') || '|' || (v_e->>'sourceEventId') || '|' || (v_e->>'eventType'));
    END IF;
  END LOOP;

  FOR v_e IN SELECT * FROM jsonb_array_elements(v_raw_entries) LOOP
    v_clean := public._pms_gl_validate_entry(v_e, v_gl, v_actor);
    v_key := (v_clean->>'entityId') || '|' || (v_clean->>'sourceType') || '|' || (v_clean->>'sourceEventId') || '|' || (v_clean->>'eventType');
    IF COALESCE(v_clean->>'sourceEventId', '') <> '' AND v_key = ANY(v_existing_keys) THEN
      CONTINUE;
    END IF;
    IF public._pms_gl_is_period_locked(v_gl, v_clean->>'entityId', v_clean->>'periodKey') THEN
      v_skipped_locked := v_skipped_locked || jsonb_build_array(jsonb_build_object(
        'voucherNo', v_clean->>'voucherNo',
        'periodKey', v_clean->>'periodKey',
        'sourceType', v_clean->>'sourceType',
        'sourceEventId', v_clean->>'sourceEventId'
      ));
      CONTINUE;
    END IF;
    v_existing_keys := array_append(v_existing_keys, v_key);
    v_next_entries := v_next_entries || jsonb_build_array(v_clean);
    v_posted := v_posted || jsonb_build_array(v_clean);
  END LOOP;

  v_gl := jsonb_set(v_gl, '{entries}', v_next_entries, true);
  v_saved := public._pms_write_enterprise_gl(v_gl, jsonb_build_object(
    'action', 'GL_SYNC_PMS',
    'actor', v_actor,
    'role', v_role,
    'postedCount', jsonb_array_length(v_posted),
    'skippedLockedCount', jsonb_array_length(v_skipped_locked),
    'summary', 'Đồng bộ PMS → GL: +' || jsonb_array_length(v_posted) || ' bút toán'
  ));
  v_store_ver := public._pms_bump_version('GL_SYNC_PMS', '', '', v_actor);
  v_audit := public._pms_append_audit(jsonb_build_object(
    'action', 'GL_SYNC_PMS',
    'actorName', v_actor,
    'summary', '[GL] Đồng bộ PMS → Sổ cái: +' || jsonb_array_length(v_posted) || ' bút toán mới.'
  ));
  RETURN jsonb_build_object(
    'ok', true,
    'postedCount', jsonb_array_length(v_posted),
    'postedEntries', v_posted,
    'skippedLocked', v_skipped_locked,
    'enterpriseGlState', v_saved,
    'auditEntry', v_audit,
    'storeVersion', v_store_ver
  );
EXCEPTION
  WHEN OTHERS THEN
    IF SQLERRM LIKE 'INVALID_ENTRY:%' THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_JOURNAL_ENTRY', 'error', replace(SQLERRM, 'INVALID_ENTRY: ', ''));
    END IF;
    RAISE;
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_gl_transition_period(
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
  v_role TEXT;
  v_gl JSONB;
  v_entity_id TEXT;
  v_period_key TEXT := BTRIM(COALESCE(NULLIF(p_payload->>'periodKey', ''), NULLIF(p_payload->>'month', ''), p_payload->>'anchor', ''));
  v_action TEXT := LOWER(BTRIM(COALESCE(p_payload->>'action', '')));
  v_reason TEXT := BTRIM(COALESCE(NULLIF(p_payload->>'reason', ''), p_payload->>'note', ''));
  v_state_key TEXT;
  v_prev JSONB;
  v_prev_status TEXT;
  v_next_status TEXT;
  v_next_ver INTEGER;
  v_now_txt TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_period_dr BIGINT := 0;
  v_period_cr BIGINT := 0;
  v_entry_count INTEGER := 0;
  v_snapshot JSONB := NULL;
  v_next_rec JSONB;
  v_saved JSONB;
  v_store_ver INTEGER;
  v_audit JSONB;
BEGIN
  v_session := public._pms_require_session(p_session_token, 'reports:management');
  v_actor := COALESCE(NULLIF(v_session->>'staffName', ''), v_session->>'username', 'Quản lý');
  v_role := COALESCE(v_session->>'role', 'manager');
  IF v_period_key !~ '^\d{4}-\d{2}$' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_PERIOD', 'error', 'Kỳ kế toán phải có định dạng YYYY-MM.');
  END IF;
  PERFORM pg_advisory_xact_lock(72839104);

  v_gl := public._pms_read_enterprise_gl();
  v_entity_id := COALESCE(NULLIF(BTRIM(p_payload->>'entityId'), ''), COALESCE(v_gl->>'activeEntityId', 'ent_dongvan_main'));
  v_state_key := v_entity_id || ':' || v_period_key;
  v_prev := COALESCE(v_gl->'periods'->v_state_key, jsonb_build_object(
    'entityId', v_entity_id,
    'periodKey', v_period_key,
    'status', 'draft',
    'version', 0,
    'sourceMode', COALESCE(v_gl->>'sourceMode', 'pms_plus_external'),
    'history', '[]'::jsonb,
    'unlockHistory', '[]'::jsonb
  ));
  v_prev_status := COALESCE(v_prev->>'status', 'draft');

  -- Server-side double-entry balance verification for the period
  SELECT
    COUNT(*),
    COALESCE(SUM(COALESCE((l->>'debit')::BIGINT, 0)), 0),
    COALESCE(SUM(COALESCE((l->>'credit')::BIGINT, 0)), 0)
  INTO v_entry_count, v_period_dr, v_period_cr
  FROM jsonb_array_elements(COALESCE(v_gl->'entries', '[]'::jsonb)) AS e
  CROSS JOIN LATERAL jsonb_array_elements(COALESCE(e->'lines', '[]'::jsonb)) AS l
  WHERE e->>'entityId' = v_entity_id
    AND e->>'periodKey' = v_period_key;

  IF v_action = 'reconcile' THEN
    IF v_prev_status = 'locked' THEN
      RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'PERIOD_LOCKED', 'error', 'Kỳ ' || v_period_key || ' đã khóa. Cần mở khóa có lý do trước.');
    END IF;
    IF v_period_dr <> v_period_cr THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'UNBALANCED_LEDGER', 'error', 'Tổng Nợ ≠ Tổng Có trong kỳ, không thể đối chiếu.');
    END IF;
    v_next_status := 'reconciled';
  ELSIF v_action = 'approve' THEN
    IF v_prev_status <> 'reconciled' THEN
      RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'INVALID_TRANSITION', 'error', 'Kỳ kế toán phải ở trạng thái Đã đối chiếu trước khi Phê duyệt.');
    END IF;
    v_next_status := 'approved';
  ELSIF v_action = 'lock' THEN
    IF v_prev_status <> 'approved' THEN
      RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'INVALID_TRANSITION', 'error', 'Kỳ kế toán phải được Phê duyệt trước khi Khóa kỳ.');
    END IF;
    IF v_period_dr <> v_period_cr THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'UNBALANCED_LEDGER', 'error', 'Sổ cái chưa cân bằng, không thể khóa kỳ.');
    END IF;
    v_next_status := 'locked';
    v_next_ver := COALESCE((v_prev->>'version')::INTEGER, 0) + 1;
    v_snapshot := jsonb_build_object(
      'id', 'glsnap_' || v_entity_id || '_' || replace(v_period_key, '-', '') || '_v' || v_next_ver::text || '_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6),
      'version', v_next_ver,
      'entityId', v_entity_id,
      'periodKey', v_period_key,
      'lockedAt', v_now_txt,
      'lockedBy', v_actor,
      'lockedRole', v_role,
      'note', v_reason,
      'entryCount', v_entry_count,
      'periodDebit', v_period_dr,
      'periodCredit', v_period_cr
    ) || COALESCE(p_payload->'snapshotPayload', '{}'::jsonb);
    v_gl := jsonb_set(v_gl, '{publishedSnapshots}', COALESCE(v_gl->'publishedSnapshots', '[]'::jsonb) || jsonb_build_array(v_snapshot), true);
  ELSIF v_action = 'unlock' THEN
    IF v_prev_status <> 'locked' THEN
      RETURN jsonb_build_object('ok', false, 'status', 409, 'code', 'NOT_LOCKED', 'error', 'Kỳ ' || v_period_key || ' hiện không ở trạng thái Đã khóa.');
    END IF;
    IF v_reason = '' THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'REASON_REQUIRED', 'error', 'Mở khóa kỳ kế toán bắt buộc phải ghi rõ lý do để lưu dấu vết kiểm toán.');
    END IF;
    v_next_status := 'draft';
  ELSE
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_ACTION', 'error', 'Hành động không hợp lệ (reconcile, approve, lock, unlock).');
  END IF;

  v_next_rec := v_prev || jsonb_build_object(
    'entityId', v_entity_id,
    'periodKey', v_period_key,
    'status', v_next_status,
    'version', CASE WHEN v_snapshot IS NOT NULL THEN (v_snapshot->>'version')::INTEGER ELSE COALESCE((v_prev->>'version')::INTEGER, 0) END,
    'lastSnapshotId', CASE WHEN v_snapshot IS NOT NULL THEN v_snapshot->>'id' ELSE COALESCE(v_prev->>'lastSnapshotId', '') END,
    'updatedAt', v_now_txt,
    'updatedBy', v_actor,
    'history', COALESCE(v_prev->'history', '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
      'ts', v_now_txt, 'action', v_action, 'from', v_prev_status, 'to', v_next_status, 'actor', v_actor, 'role', v_role, 'reason', v_reason
    )),
    'unlockHistory', CASE
      WHEN v_action = 'unlock' THEN COALESCE(v_prev->'unlockHistory', '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
        'ts', v_now_txt, 'actor', v_actor, 'role', v_role, 'reason', v_reason, 'previousVersion', COALESCE((v_prev->>'version')::INTEGER, 1)
      ))
      ELSE COALESCE(v_prev->'unlockHistory', '[]'::jsonb)
    END
  );

  v_gl := jsonb_set(v_gl, ARRAY['periods', v_state_key], v_next_rec, true);
  v_saved := public._pms_write_enterprise_gl(v_gl, jsonb_build_object(
    'action', 'GL_PERIOD_' || UPPER(v_action),
    'actor', v_actor,
    'role', v_role,
    'entityId', v_entity_id,
    'periodKey', v_period_key,
    'fromStatus', v_prev_status,
    'toStatus', v_next_status,
    'snapshotId', COALESCE(v_snapshot->>'id', ''),
    'reason', v_reason,
    'summary', 'Kỳ ' || v_period_key || ': ' || v_prev_status || ' → ' || v_next_status
  ));
  v_store_ver := public._pms_bump_version('GL_PERIOD_' || UPPER(v_action), '', '', v_actor);
  v_audit := public._pms_append_audit(jsonb_build_object(
    'action', 'GL_PERIOD_' || UPPER(v_action),
    'actorName', v_actor,
    'summary', '[GL] Kỳ ' || v_period_key || ': ' || v_prev_status || ' → ' || v_next_status
  ));
  RETURN jsonb_build_object('ok', true, 'periodState', v_next_rec, 'snapshot', v_snapshot, 'enterpriseGlState', v_saved, 'auditEntry', v_audit, 'storeVersion', v_store_ver);
END;
$$;

-- -------------------- Update pms_get_state, pms_restore_full_backup, pms_rollback_last for v6 GL --------------------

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
  v_now TIMESTAMPTZ := now();
  v_now_txt TEXT := to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_bookings JSONB;
  v_has_fin BOOLEAN := FALSE;
  v_has_costs BOOLEAN := FALSE;
  v_has_gl BOOLEAN := FALSE;
  v_has_hk BOOLEAN := FALSE;
  v_has_iss BOOLEAN := FALSE;
  v_prev_bookings JSONB;
  v_prev_fin JSONB;
  v_prev_costs JSONB;
  v_prev_gl JSONB;
  v_prev_hk JSONB;
  v_prev_iss JSONB;
  v_rb_full JSONB;
  v_item JSONB;
  v_restored_sections JSONB := '["bookings"]'::jsonb;
  v_preserved_sections JSONB := '[]'::jsonb;
  v_next_bookings JSONB;
  v_next_fin JSONB;
  v_next_costs JSONB;
  v_next_gl JSONB;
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
    v_has_gl := (p_backup ? 'enterpriseGlState' AND jsonb_typeof(p_backup->'enterpriseGlState') = 'object');
    v_has_hk := (p_backup ? 'housekeepingTasks' AND jsonb_typeof(p_backup->'housekeepingTasks') = 'array');
    v_has_iss := (p_backup ? 'maintenanceIssues' AND jsonb_typeof(p_backup->'maintenanceIssues') = 'array');
  END IF;

  IF v_bookings IS NULL OR jsonb_typeof(v_bookings) <> 'array' THEN
    RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_IMPORT', 'error', 'Danh sách đặt phòng trong file sao lưu không hợp lệ.');
  END IF;

  IF jsonb_typeof(p_backup) = 'object' THEN
    IF COALESCE((p_backup->>'version')::int, 1) >= 5 AND NOT v_has_fin THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_FINANCE', 'error', 'Bản sao lưu v5/v6 thiếu sổ tài chính.');
    END IF;
    IF p_backup ? 'financeState' AND (NOT v_has_fin OR jsonb_typeof(p_backup->'financeState'->'transactions') IS DISTINCT FROM 'array'
      OR EXISTS (SELECT 1 FROM unnest(ARRAY['openingBalances','reconciliationChecks','supplierInvoices','cashShifts','syncLogs','migrationHistory']) k
        WHERE ((p_backup->'financeState') ? k OR COALESCE((p_backup->>'version')::int, 1) >= 5)
          AND jsonb_typeof(p_backup->'financeState'->k) IS DISTINCT FROM 'array')) THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_FINANCE', 'error', 'Cấu trúc sổ tài chính không hợp lệ.');
    END IF;
    IF v_has_fin AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_backup->'financeState'->'transactions') t
       GROUP BY t->>'id' HAVING COALESCE(BTRIM(t->>'id'), '') = '' OR count(*) > 1) THEN
      RETURN jsonb_build_object('ok', false, 'status', 400, 'code', 'INVALID_FINANCE', 'error', 'Phiếu tài chính trùng hoặc thiếu mã.');
    END IF;
  END IF;

  v_prev_bookings := public._pms_current_bookings_json();
  v_prev_fin := public._pms_read_finance_state();
  SELECT value INTO v_prev_costs FROM public.pms_meta WHERE key = 'operating_costs_v1';
  v_prev_gl := public._pms_read_enterprise_gl();
  SELECT COALESCE(value->'tasks', '[]'::jsonb) INTO v_prev_hk FROM public.pms_meta WHERE key = 'housekeeping_v1';
  SELECT COALESCE(value->'issues', '[]'::jsonb) INTO v_prev_iss FROM public.pms_meta WHERE key = 'issues_v1';

  v_rb_full := jsonb_build_object(
    'savedAt', v_now_txt,
    'bookings', v_prev_bookings,
    'financeState', v_prev_fin,
    'operatingCosts', v_prev_costs,
    'enterpriseGlState', v_prev_gl,
    'housekeepingTasks', COALESCE(v_prev_hk, '[]'::jsonb),
    'maintenanceIssues', COALESCE(v_prev_iss, '[]'::jsonb)
  );
  INSERT INTO public.pms_meta (key, value, updated_at)
  VALUES ('rollback_snapshot', v_rb_full, v_now)
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = v_now;

  DELETE FROM public.pms_bookings WHERE id IS NOT NULL;
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_bookings) LOOP
    INSERT INTO public.pms_bookings (id, room_id, checkin, checkout, revision, idempotency_key, payload, updated_at, updated_by)
    VALUES (
      v_item->>'id', v_item->>'roomId', v_item->>'checkin', v_item->>'checkout',
      COALESCE((v_item->>'revision')::INTEGER, 1),
      NULLIF(BTRIM(COALESCE(v_item->>'idempotencyKey', '')), ''),
      v_item, v_now, v_actor
    );
  END LOOP;

  IF v_has_fin THEN
    INSERT INTO public.pms_meta (key, value, updated_at)
    VALUES (
      'finance_ledger_v1',
      p_backup->'financeState' || jsonb_build_object('updatedAt', v_now_txt, 'ledgerVersion', GREATEST(COALESCE((p_backup->'financeState'->>'ledgerVersion')::int, 0), COALESCE((v_prev_fin->>'ledgerVersion')::int, 0)) + 1),
      v_now
    )
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = v_now;
    v_restored_sections := v_restored_sections || '["financeState"]'::jsonb;
  ELSE
    v_preserved_sections := v_preserved_sections || '["financeState"]'::jsonb;
  END IF;

  IF v_has_costs THEN
    INSERT INTO public.pms_meta (key, value, updated_at)
    VALUES ('operating_costs_v1', jsonb_set(p_backup->'operatingCosts', '{updatedAt}', to_jsonb(v_now_txt), true), v_now)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = v_now;
    v_restored_sections := v_restored_sections || '["operatingCosts"]'::jsonb;
  ELSE
    v_preserved_sections := v_preserved_sections || '["operatingCosts"]'::jsonb;
  END IF;

  IF v_has_gl THEN
    INSERT INTO public.pms_meta (key, value, updated_at)
    VALUES (
      'enterprise_gl_v1',
      (public._pms_default_enterprise_gl() || (p_backup->'enterpriseGlState')) || jsonb_build_object(
        'updatedAt', v_now_txt,
        'glVersion', GREATEST(COALESCE((p_backup->'enterpriseGlState'->>'glVersion')::int, 0), COALESCE((v_prev_gl->>'glVersion')::int, 0)) + 1
      ),
      v_now
    )
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = v_now;
    v_restored_sections := v_restored_sections || '["enterpriseGlState"]'::jsonb;
  ELSE
    v_preserved_sections := v_preserved_sections || '["enterpriseGlState"]'::jsonb;
  END IF;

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

  v_next_bookings := public._pms_current_bookings_json();
  v_next_fin := public._pms_read_finance_state();
  SELECT value INTO v_next_costs FROM public.pms_meta WHERE key = 'operating_costs_v1';
  v_next_gl := public._pms_read_enterprise_gl();
  SELECT COALESCE(value->'tasks', '[]'::jsonb) INTO v_next_hk FROM public.pms_meta WHERE key = 'housekeeping_v1';
  SELECT COALESCE(value->'issues', '[]'::jsonb) INTO v_next_iss FROM public.pms_meta WHERE key = 'issues_v1';

  IF NOT v_has_fin AND v_next_fin IS DISTINCT FROM v_prev_fin THEN
    RAISE EXCEPTION 'RESTORE_PRESERVED_FINANCE_MISMATCH';
  END IF;
  IF NOT v_has_gl AND v_next_gl IS DISTINCT FROM v_prev_gl THEN
    RAISE EXCEPTION 'RESTORE_PRESERVED_GL_MISMATCH';
  END IF;
  IF v_has_fin AND EXISTS (
    SELECT 1 FROM unnest(ARRAY['transactions','openingBalances','reconciliationChecks','supplierInvoices','cashShifts','syncLogs','migrationHistory']) k
    WHERE v_next_fin->k IS DISTINCT FROM COALESCE(p_backup->'financeState'->k, '[]'::jsonb)
  ) THEN
    RAISE EXCEPTION 'RESTORE_FINANCE_MISMATCH';
  END IF;

  v_summary := 'Khôi phục dữ liệu (' || jsonb_array_length(v_next_bookings) || ' đơn' ||
    CASE WHEN v_has_fin THEN ', ' || jsonb_array_length(COALESCE(v_next_fin->'transactions', '[]'::jsonb)) || ' chứng từ tài chính' ELSE ' — giữ nguyên sổ tài chính hiện có' END ||
    CASE WHEN v_has_gl THEN ', ' || jsonb_array_length(COALESCE(v_next_gl->'entries', '[]'::jsonb)) || ' bút toán GL' ELSE '' END || ').';
  v_store_ver := public._pms_bump_version('RESTORE', '', '', v_actor);

  v_snap_id := 'snap_' || replace(gen_random_uuid()::TEXT, '-', '');
  INSERT INTO public.pms_auto_backups (id, ts, action, summary, count, payload)
  VALUES (
    v_snap_id, v_now, 'RESTORE', v_summary, jsonb_array_length(v_next_bookings),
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
    'enterpriseGlState', v_next_gl,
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
  IF v_rb_obj ? 'financeState' OR v_rb_obj ? 'operatingCosts' OR v_rb_obj ? 'enterpriseGlState' OR v_rb_obj ? 'housekeepingTasks' OR v_rb_obj ? 'maintenanceIssues' THEN
    RETURN public.pms_restore_full_backup(v_rb_obj, p_actor_name, p_session_token);
  END IF;
  v_res := public.pms_replace_all(v_rb_bookings, 'ROLLBACK', 'Hoàn tác dữ liệu về bản dự phòng (' || jsonb_array_length(v_rb_bookings) || ' lượt đặt phòng).', p_actor_name, p_session_token);
  RETURN v_res;
END;
$$;

-- Security grants: private helpers revoked; public RPCs granted to anon & authenticated (session RBAC enforced inside every RPC)
REVOKE ALL ON FUNCTION
  public._pms_default_enterprise_gl(),
  public._pms_read_enterprise_gl(),
  public._pms_gl_is_period_locked(JSONB, TEXT, TEXT),
  public._pms_gl_resolve_account(TEXT, JSONB),
  public._pms_gl_validate_entry(JSONB, JSONB, TEXT),
  public._pms_gl_validate_opening(JSONB, JSONB, TEXT),
  public._pms_write_enterprise_gl(JSONB, JSONB)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.pms_gl_get_state(TEXT),
  public.pms_gl_save_setup(JSONB, TEXT),
  public.pms_gl_post_entry(JSONB, TEXT),
  public.pms_gl_reverse_entry(TEXT, JSONB, TEXT),
  public.pms_gl_import_journal(JSONB, TEXT),
  public.pms_gl_sync_pms(JSONB, TEXT),
  public.pms_gl_transition_period(JSONB, TEXT),
  public.pms_get_state(TEXT),
  public.pms_restore_full_backup(JSONB, TEXT, TEXT),
  public.pms_rollback_last(TEXT, TEXT)
TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
