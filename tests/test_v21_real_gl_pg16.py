"""v2.1.0 Full Acceptance Suite on REAL v2.0.0 Supabase GL (PostgreSQL 16 Docker) + Dual-Machine Chromium (PC & Mobile).
Loads REAL stack: schema.sql -> v1.9.1 (x2) -> v1.9.3 (x2) -> v2.0.0 REAL GL (x2, ZERO doubles!) -> v2.1.0 (x2).
Verifies ALL items 1-7 of GUI-ANTIGRAVITY.txt and prints an item-by-item VND reconciliation table.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
import json
import mimetypes
import os
import secrets
from threading import Barrier
from urllib.parse import urlsplit
import uuid

import psycopg
from psycopg import sql
from psycopg.types.json import Jsonb
from playwright.sync_api import sync_playwright


def ok(res):
    assert res and res.get("ok"), f"Expected ok=True, got: {res}"
    return res


@contextmanager
def temporary_db():
    socket = Path(os.environ["PGHOST"])
    assert socket.is_absolute() and socket.is_dir(), "PGHOST must be a local Unix socket directory"
    name = "pms_v21_real_" + uuid.uuid4().hex
    with psycopg.connect(dbname="postgres", autocommit=True) as admin:
        admin.execute(sql.SQL("CREATE DATABASE {} TEMPLATE template0 ENCODING 'UTF8'").format(sql.Identifier(name)))
        try:
            yield name
        finally:
            admin.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))


def acct_net(entries, code):
    total = 0
    for e in entries:
        for ln in e.get("lines", []):
            if ln.get("accountCode") == code:
                total += int(ln.get("debit", 0)) - int(ln.get("credit", 0))
    return total


def run_suite(args, db):
    def connect():
        return psycopg.connect(dbname=db, autocommit=True)

    with connect() as conn:
        conn.execute("""
            DO $$ DECLARE r TEXT; BEGIN
              FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role','authenticator'] LOOP
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
                  EXECUTE format('CREATE ROLE %I NOLOGIN', r);
                END IF;
              END LOOP;
            END $$;
        """)
        conn.execute("CREATE SCHEMA auth; CREATE SCHEMA extensions; CREATE PUBLICATION supabase_realtime; CREATE EXTENSION pgcrypto WITH SCHEMA extensions;")
        conn.execute("CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$; CREATE FUNCTION auth.email() RETURNS text LANGUAGE sql AS $$ SELECT NULL::text $$;")
        conn.execute("CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;")
        # REAL migration stack (x2 idempotency on EVERY migration!)
        conn.execute(args.schema.read_text())
        migs = [args.mig191, args.mig193, args.mig200, args.mig210] + ([args.mig230] if getattr(args, "mig230", None) else [])
        for mig in migs:
            sql_text = mig.read_text()
            conn.execute(sql_text)
            conn.execute(sql_text)

        pw_mgr = secrets.token_urlsafe(12)
        pw_rec = secrets.token_urlsafe(12)
        pw_hk = secrets.token_urlsafe(12)
        conn.execute(
            "INSERT INTO pms_staff_accounts (id,username,staff_name,role,password_hash) VALUES "
            "('u_mgr1','quanly1','Quản Lý 1','manager',extensions.crypt(%s,extensions.gen_salt('bf'))),"
            "('u_mgr2','quanly2','Quản Lý 2','manager',extensions.crypt(%s,extensions.gen_salt('bf'))),"
            "('u_rec','letan1','Lễ Tân 1','reception',extensions.crypt(%s,extensions.gen_salt('bf'))),"
            "('u_hk','buongphong1','Buồng Phòng 1','housekeeping',extensions.crypt(%s,extensions.gen_salt('bf')))",
            (pw_mgr, pw_mgr, pw_rec, pw_hk),
        )
        m1 = ok(conn.execute("SELECT pms_staff_login('quanly1', %s)", (pw_mgr,)).fetchone()[0])
        m2 = ok(conn.execute("SELECT pms_staff_login('quanly2', %s)", (pw_mgr,)).fetchone()[0])
        rec = ok(conn.execute("SELECT pms_staff_login('letan1', %s)", (pw_rec,)).fetchone()[0])
        hk = ok(conn.execute("SELECT pms_staff_login('buongphong1', %s)", (pw_hk,)).fetchone()[0])

    tok_m1, tok_m2, tok_rec, tok_hk = m1["sessionToken"], m2["sessionToken"], rec["sessionToken"], hk["sessionToken"]

    def rpc(name, params):
        vals = [Jsonb(v) if isinstance(v, (list, dict)) else v for v in params.values()]
        named = sql.SQL(",").join(sql.SQL("{} => %s").format(sql.Identifier(k)) for k in params)
        stmt = sql.SQL("SELECT public.{}({})").format(sql.Identifier(name), named)
        with connect() as conn:
            return conn.execute(stmt, vals).fetchone()[0]

    def do(name, token=tok_m1, **kw):
        return rpc(name, dict(kw, p_session_token=token))

    def simultaneous(fn_a, fn_b):
        bar = Barrier(2)
        def run_one(fn):
            bar.wait(timeout=10)
            return fn()
        with ThreadPoolExecutor(max_workers=2) as pool:
            return list(pool.map(run_one, [fn_a, fn_b]))

    # ===================== 1. RBAC ON REAL PG16 RPCs =====================
    for tok in (tok_rec, tok_hk):
        for fn, kw in (
            ("pms_day_close", {"p_day": "2026-11-24"}),
            ("pms_gl_get_state", {}),
            ("pms_gl_sync_checked", {"p_payload": {"entries": []}, "p_expected_store": 0, "p_expected_gl": {}}),
        ):
            try:
                res = do(fn, tok, **kw)
                assert not res.get("ok"), f"{fn} should be forbidden for non-manager"
            except psycopg.Error as exc:
                assert "FORBIDDEN" in str(exc)
    print("PASS [1] PG16 RBAC: reception & housekeeping strictly denied on pms_day_close & pms_gl_sync_checked")

    # ===================== 2. SEED REALISTIC FULL-DAY SHADOW SCENARIO (2026-11-24) =====================
    # Scenario includes:
    # - OTA booking b_ota (2M, deposit 500k on 11-15, settle 1.5M on 11-24 -> Bank +2M, AR=0, Dep=0)
    # - 2-room Group DOAN-V21 (P.201 + P.202, 1.5M each = 3M rooms -> Tour pays rooms; guest pays 250k service on P.201; 1 group cash receipt 1M on 11-24)
    # - Cancelled booking b_can (deposit 1M on 11-10 -> split cancel on 11-24: refund 600k bank + retain 400k revenue)
    # - Direct booking b_leg with legacy deposit 300k (resolved as included_in_opening) + 1 unresolved legacy 100k on b_leg2
    # - Supplier invoice HD-NCC-24 (800k laundry) paid 500k cash on 11-24 (AP remaining 300k)
    # - Internal transfer Cash -> Bank 200k on 11-24
    # - Shift 1 opened at 2.000.000 opening cash -> closed & confirmed cleanly before day close!
    seed_bookings = [
        {
            "id": "b_ota", "roomId": "101", "bookingDate": "2026-11-10", "checkin": "2026-11-22", "checkout": "2026-11-24",
            "channelKey": "booking", "guestName": "Khách OTA 2M", "guestCount": 2,
            "roomAmount": 2000000, "totalAmount": 2000000, "paidAmount": 0, "services": [], "adjustments": [], "revision": 1
        },
        {
            "id": "b_g1", "roomId": "201", "bookingCode": "DOAN-V21", "bookingDate": "2026-11-12", "checkin": "2026-11-22", "checkout": "2026-11-24",
            "channelKey": "tour", "tourName": "Vietravel HN", "guestName": "Trưởng đoàn P201", "guestCount": 2,
            "roomAmount": 1500000, "totalAmount": 1750000, "paidAmount": 0,
            "folioRouting": {"room": "tour", "services": "guest"},
            "services": [{"id": "sv_laundry", "name": "Giặt là P201", "amount": 250000, "serviceDate": "2026-11-23"}],
            "adjustments": [], "revision": 1
        },
        {
            "id": "b_g2", "roomId": "202", "bookingCode": "DOAN-V21", "bookingDate": "2026-11-12", "checkin": "2026-11-22", "checkout": "2026-11-24",
            "channelKey": "tour", "tourName": "Vietravel HN", "guestName": "Khách P202", "guestCount": 2,
            "roomAmount": 1500000, "totalAmount": 1500000, "paidAmount": 0,
            "folioRouting": {"room": "tour", "services": "guest"},
            "services": [], "adjustments": [], "revision": 1
        },
        {
            "id": "b_can", "roomId": "203", "bookingDate": "2026-11-05", "checkin": "2026-11-26", "checkout": "2026-11-28",
            "channelKey": "direct", "guestName": "Khách Hủy Cọc", "guestCount": 2,
            "roomAmount": 2000000, "totalAmount": 2000000, "paidAmount": 0, "services": [], "adjustments": [], "revision": 1
        },
        {
            "id": "b_leg", "roomId": "204", "bookingDate": "2026-11-01", "checkin": "2026-11-23", "checkout": "2026-11-24",
            "channelKey": "direct", "guestName": "Khách Cũ Đã Đầu Kỳ", "guestCount": 1,
            "roomAmount": 1000000, "totalAmount": 1000000, "paidAmount": 300000, "services": [], "adjustments": [], "revision": 1
        },
    ]
    ok(do("pms_restore_full_backup", p_backup={"version": 3, "bookings": seed_bookings}, p_actor_name="Quản Lý 1"))

    # Migrate legacy payment on b_leg (300k) -> mark included_in_opening so it's tracked separately on Folio & excluded from double-counting
    mig_leg = ok(do("pms_finance_migrate_legacy", p_dry_run=False))
    assert mig_leg["migratedCount"] == 1
    leg_tx = next(t for t in ok(do("pms_get_state"))["financeState"]["transactions"] if t["txType"] == "legacy_payment")
    ok(do("pms_finance_reconcile_tx", p_tx_id=leg_tx["id"], p_payload={"legacyResolution": "included_in_opening", "reconcileEvidence": "Đã tính trong số dư đầu kỳ 01/11"}))

    # Opening balances (2026-11-01): Cash = 2.000.000, Bank = 5.000.000
    ok(do("pms_finance_set_opening_balance", p_payload={"fundId": "cash_frontdesk", "asOfDate": "2026-11-01", "amount": 2000000, "voucherRef": "OB-TM-1101"}))
    ok(do("pms_finance_set_opening_balance", p_payload={"fundId": "bank_main", "asOfDate": "2026-11-01", "amount": 5000000, "voucherRef": "OB-NH-1101"}))

    # Pre-stay deposits before 2026-11-24
    ok(do("pms_finance_record_tx", p_payload={"txType": "customer_payment", "entityType": "booking", "bookingId": "b_ota", "amount": 500000, "fundId": "bank_main", "receivedDate": "2026-11-15"}, p_idempotency_key="v21_ota_dep"))
    ok(do("pms_finance_record_tx", p_payload={"txType": "customer_payment", "entityType": "booking", "bookingId": "b_can", "amount": 1000000, "fundId": "bank_main", "receivedDate": "2026-11-10"}, p_idempotency_key="v21_can_dep"))

    # Business day 2026-11-24 operations:
    # 1) Open counter shift (opening cash 2.000.000)
    sh1 = ok(do("pms_finance_shift_open", tok_rec, p_payload={"fundId": "cash_frontdesk", "shiftDate": "2026-11-24", "shiftLabel": "Ca Ngày 24/11", "openedAt": "2026-11-24T01:00:00.000Z"}, p_idempotency_key="v21_sh_open"))["shift"]
    # 2) OTA settlement 1.500.000 (bank)
    ok(do("pms_finance_record_tx", p_payload={"txType": "customer_payment", "entityType": "booking", "bookingId": "b_ota", "amount": 1500000, "fundId": "bank_main", "receivedDate": "2026-11-24"}, p_idempotency_key="v21_ota_settle"))
    # 3) Group DOAN-V21 single lump-sum receipt 1.000.000 (cash)
    ok(do("pms_finance_record_tx", p_payload={"txType": "customer_payment", "entityType": "group", "bookingId": "", "groupCode": "DOAN-V21", "amount": 1000000, "fundId": "cash_frontdesk", "receivedDate": "2026-11-24"}, p_idempotency_key="v21_grp_cash"))
    # 4) Cancel b_can split: refund 600.000 (bank) + retain 400.000 (policy confirmed)
    ok(do("pms_finance_cancel_booking_deposit", tok_m1, p_booking_id="b_can", p_payload={
        "depositDisposition": "split", "refundAmount": 600000, "retainedDepositAmount": 400000,
        "fundId": "bank_main", "receivedDate": "2026-11-24", "recognizedDate": "2026-11-24",
        "confirmRevenuePolicy": True, "reason": "Hủy cận ngày: hoàn 600k NH, giữ 400k", "idempotencyKey": "v21_can_split"
    }))
    # 5) Supplier invoice 800.000 -> pay 500.000 (cash) -> AP remaining 300.000
    inv = ok(do("pms_finance_save_supplier_invoice", p_payload={
        "supplierName": "Giặt Là Đồng Văn", "voucherNo": "HD-NCC-24", "invoiceDate": "2026-11-24", "accountingMonth": "2026-11", "dueDate": "2026-11-30",
        "lines": [{"costItemId": "laundry", "amount": 800000}]
    }))["invoice"]
    ok(do("pms_finance_pay_supplier_invoice", p_invoice_id=inv["id"], p_payload={"amount": 500000, "fundId": "cash_frontdesk", "receivedDate": "2026-11-24"}, p_idempotency_key="v21_ap_pay"))
    # 6) Internal transfer Cash -> Bank 200.000
    ok(do("pms_finance_transfer", p_payload={"fromFundId": "cash_frontdesk", "toFundId": "bank_main", "amount": 200000, "receivedDate": "2026-11-24", "reason": "Nộp tiền mặt cuối ngày"}, p_idempotency_key="v21_xfer"))

    # Expected balances on 2026-11-24:
    # Cash = 2.000.000 + 1.000.000 - 500.000 - 200.000 = 2.300.000
    # Bank = 5.000.000 + 500.000 + 1.000.000 + 1.500.000 - 600.000 + 200.000 = 7.600.000

    # ===================== 3. DAILY CLOSE BLOCKERS + SHIFT CLOSE + CONCURRENT CLOSE =====================
    # Before closing shift & reconciliation checks -> blockers MUST be > 0!
    dc_blocked = ok(do("pms_day_close", p_day="2026-11-24"))
    assert dc_blocked["report"]["openShifts"] == 1 and dc_blocked["report"]["blockers"] >= 3
    assert not do("pms_day_close", p_day="2026-11-24", p_expected=dc_blocked["report"])["ok"]

    # Close & confirm counter shift at exact 2.300.000
    c_sh1 = ok(do("pms_finance_shift_close", tok_rec, p_shift_id=sh1["id"], p_payload={"countedCash": 2300000, "closedAt": "2026-11-24T14:00:00.000Z"}, p_idempotency_key="v21_sh_close"))["shift"]
    assert c_sh1["expectedCash"] == 2300000 and c_sh1["discrepancy"] == 0
    ok(do("pms_finance_shift_confirm", tok_m1, p_shift_id=sh1["id"], p_payload={"receivedCash": 2300000, "openNextShift": False}, p_idempotency_key="v21_sh_conf"))

    # Cash count short by 10.000 -> MUST still block close!
    ok(do("pms_finance_save_reconcile_check", p_payload={"fundId": "cash_frontdesk", "asOfDate": "2026-11-24", "actualBalance": 2290000}))
    ok(do("pms_finance_save_reconcile_check", p_payload={"fundId": "bank_main", "asOfDate": "2026-11-24", "actualBalance": 7600000}))
    dc_short = ok(do("pms_day_close", p_day="2026-11-24"))
    assert dc_short["report"]["blockers"] == 1
    assert dc_short["report"]["funds"][0]["difference"] == -10000

    # Correct physical cash count to exact 2.300.000 -> blockers = 0
    ok(do("pms_finance_save_reconcile_check", p_payload={"fundId": "cash_frontdesk", "asOfDate": "2026-11-24", "actualBalance": 2300000}))
    dc_ready = ok(do("pms_day_close", p_day="2026-11-24"))
    assert dc_ready["report"]["blockers"] == 0
    assert dc_ready["report"]["funds"][0]["balance"] == 2300000
    assert dc_ready["report"]["funds"][1]["balance"] == 7600000

    # Stale preview (from dc_short) rejected!
    assert not do("pms_day_close", p_day="2026-11-24", p_expected=dc_short["report"])["ok"]

    # Concurrent 2 managers confirm close simultaneously -> strictly 1 row in pms_daily_closes, identical record!
    dc_res = simultaneous(
        lambda: do("pms_day_close", tok_m1, p_day="2026-11-24", p_expected=dc_ready["report"]),
        lambda: do("pms_day_close", tok_m2, p_day="2026-11-24", p_expected=dc_ready["report"]),
    )
    assert all(r["ok"] and r["closed"] for r in dc_res) and dc_res[0] == dc_res[1]
    with connect() as conn:
        assert conn.execute("SELECT count(*) FROM public.pms_daily_closes WHERE business_day='2026-11-24'").fetchone()[0] == 1
    print("PASS [2] PG16 pms_day_close: shift/mismatch/stale blockers enforced, concurrent 2-manager close => 1 immutable row (Cash 2.3M, Bank 7.6M)")

    # ===================== 4. REAL v2.0.0 GL + v2.1.0 pms_gl_sync_checked (BROWSER + REAL PG16!) =====================
    base_url = "https://dv-v21-real.local"
    sb_url = "https://sb-v21-real.local"
    cfg_js = f'window.PMS_SUPABASE_CONFIG = {{ url: "{sb_url}", anonKey: "test-anon", hotelEmail: "letan@dongvanhotel.vn" }};'

    def attach_routes(ctx):
        def handle_app(route):
            p = urlsplit(route.request.url).path.lstrip("/") or "index.html"
            if p == "supabase-config.js":
                return route.fulfill(status=200, content_type="application/javascript", body=cfg_js)
            fpath = args.app / p
            if fpath.is_file():
                ctype = mimetypes.guess_type(str(fpath))[0] or "application/octet-stream"
                return route.fulfill(status=200, content_type=ctype, body=fpath.read_bytes())
            return route.fulfill(status=404, body="not found")

        def handle_rpc(route):
            url = route.request.url
            if "/rest/v1/rpc/" in url:
                fn_name = urlsplit(url).path.split("/rest/v1/rpc/")[1].strip("/")
                body = route.request.post_data_json or {}
                try:
                    result = rpc(fn_name, body)
                    return route.fulfill(status=200, content_type="application/json", body=json.dumps(result))
                except psycopg.Error as exc:
                    msg = str(exc).splitlines()[0]
                    code = 403 if "FORBIDDEN" in msg else (401 if "AUTH_REQUIRED" in msg else 400)
                    return route.fulfill(status=code, content_type="application/json", body=json.dumps({"message": msg}))
            return route.fulfill(status=200, content_type="application/json", body="[]")

        ctx.route(f"{base_url}/**", handle_app)
        ctx.route(f"{sb_url}/**", handle_rpc)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, args=["--no-sandbox", "--disable-dev-shm-usage"])
        try:
            # --- Desktop 1440px (Manager 1) ---
            ctx_pc = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
            attach_routes(ctx_pc)
            page = ctx_pc.new_page()
            page_errors = []
            page.on("pageerror", lambda e: page_errors.append(str(e)))
            page.add_init_script(f"""
              localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                authMode: 'staff_session', sessionToken: {json.dumps(tok_m1)},
                accountId: 'u_mgr1', username: 'quanly1', staffName: 'Quản Lý 1', role: 'manager',
                expires_at: Math.floor(Date.now()/1000) + 7200
              }}));
            """)
            page.goto(f"{base_url}/index.html", wait_until="networkidle")
            page.wait_for_selector("#btn-folio", timeout=15000)
            page.wait_for_selector("#btn-day-close", timeout=15000)

            # A) Run REAL v2.1 syncPmsToGl (which calls REAL pms_gl_sync_checked -> REAL v2.0.0 pms_gl_sync_pms!)
            sync1 = page.evaluate("() => window.pmsClient.syncPmsToGl({ anchor: '2026-11', kind: 'month', asOfDate: '2026-11-24' })")
            assert sync1["ok"], f"sync1 failed: {sync1}"
            assert sync1["postedCount"] > 0
            entries_s1 = sync1["enterpriseGlState"]["entries"]

            # Verify OTA b_ota entries on REAL v2.0.0 GL!
            ota_entries = [e for e in entries_s1 if e.get("bookingId") == "b_ota" or (e.get("sourceType") == "pms_deposit_apply" and "b_ota" in e.get("sourceEventId", ""))]
            assert any(e["sourceType"] == "pms_deposit_apply" for e in ota_entries), "Missing pms_deposit_apply for b_ota!"
            assert acct_net(ota_entries, "1121") == 2000000
            assert acct_net(ota_entries, "5111") == -2000000
            assert acct_net(ota_entries, "1312") == 0
            assert acct_net(ota_entries, "131C") == 0

            # Verify Cancel b_can split (deposit 1M bank, refund 600k bank, retain 400k -> 7111 otherIncome!)
            can_entries = [e for e in entries_s1 if e.get("bookingId") == "b_can"]
            assert acct_net(can_entries, "1121") == 400000   # +1.0M - 600k
            assert acct_net(can_entries, "131C") == 0        # -1.0M + 600k + 400k = 0!
            assert acct_net(can_entries, "7111") == -400000  # Retained deposit revenue!

            # Capture PURE Shadow Day 2026-11-24 GL snapshot (before concurrent dummy_batch & post-close discount/lock tests)
            pure_gl_summary = {
                "entryCount": len(entries_s1),
                "openingCash": 2000000,
                "glCashMovement_1111": acct_net(entries_s1, "1111"),
                "glCashEnding": 2000000 + acct_net(entries_s1, "1111"),
                "openingBank": 5000000,
                "glBankMovement_1121": acct_net(entries_s1, "1121"),
                "glBankEnding": 5000000 + acct_net(entries_s1, "1121"),
                "glArCustomer_1311": acct_net(entries_s1, "1311"),
                "glArOta_1312": acct_net(entries_s1, "1312"),
                "glCustomerDeposit_131C": -acct_net(entries_s1, "131C"),
                "glApSupplier_3311": -acct_net(entries_s1, "3311"),
                "glRoomRevenue_5111": -acct_net(entries_s1, "5111"),
                "glDormRevenue_5112": -acct_net(entries_s1, "5112"),
                "glServiceRevenue_5113": -acct_net(entries_s1, "5113"),
                "glRetainedCancelIncome_7111": -acct_net(entries_s1, "7111"),
                "glExpense_6321_6421": acct_net(entries_s1, "6321") + acct_net(entries_s1, "6421"),
            }
            assert pure_gl_summary["glCashEnding"] == 2300000, f"GL Cash mismatch: {pure_gl_summary}"
            assert pure_gl_summary["glBankEnding"] == 7600000, f"GL Bank mismatch: {pure_gl_summary}"
            assert pure_gl_summary["glApSupplier_3311"] == 300000, f"GL AP mismatch: {pure_gl_summary}"
            assert pure_gl_summary["glCustomerDeposit_131C"] == 0, f"GL Deposit mismatch: {pure_gl_summary}"
            assert pure_gl_summary["glRoomRevenue_5111"] == 6000000, f"GL 5111 mismatch: {pure_gl_summary}"
            assert pure_gl_summary["glServiceRevenue_5113"] == 250000, f"GL 5113 mismatch: {pure_gl_summary}"
            assert pure_gl_summary["glRetainedCancelIncome_7111"] == 400000, f"GL 7111 mismatch: {pure_gl_summary}"
            # Also compute live Folio & Finance reconciliation via browser PMSFolio + PMSEnterpriseReport on 2026-11-24
            folio_reconcile = page.evaluate("""() => {
              const snap = window.pmsClient.getSnapshot();
              const gl = window.pmsClient.getEnterpriseGlState();
              const res = window.PMSFolio.statements(snap.bookings, snap.financeState);
              const dump = (id) => {
                const s = res.sheets.get(id);
                if (!s) return null;
                return {
                  title: s.title,
                  rowCount: s.rows.length,
                  pending: s.pending,
                  balances: [...window.PMSFolio.balances(s, '2026-11-24').values()].map(b => ({
                    payer: b.who.name, charges: b.charges, paid: b.paid, deposits: b.deposits, applied: b.applied, held: b.held, balance: b.balance
                  }))
                };
              };
              const p = window.PMSEnterpriseReport.period('2026-11', 'month');
              const recon = window.PMSEnterpriseReport.computeSubledgerReconciliation(gl, snap, p, { asOfDate: '2026-11-24' });
              return {
                groupDOAN: dump('group:DOAN-V21'),
                otaBooking: dump('booking:b_ota'),
                legacyBooking: dump('booking:b_leg'),
                cancelBooking: dump('booking:b_can'),
                subledgerRecon: {
                  trialBalanced: recon.trialBalance.balanced,
                  periodDebit: recon.trialBalance.totals.periodDebit,
                  periodCredit: recon.trialBalance.totals.periodCredit,
                  cash: recon.cash,
                  ar: recon.ar,
                  ap: recon.ap,
                  readyToLock: recon.readyToLock,
                  hasBlockingErrors: recon.hasBlockingErrors,
                  flags: recon.flags
                }
              };
            }""")

            # Verify Retry = 0 new entries
            sync_retry = page.evaluate("() => window.pmsClient.syncPmsToGl({ anchor: '2026-11', kind: 'month', asOfDate: '2026-11-24' })")
            assert sync_retry["ok"] and sync_retry["postedCount"] == 0

            # Verify Concurrent 2-device pms_gl_sync_checked with SAME (expected_store, expected_gl)
            st_before_conc = ok(do("pms_get_state"))
            gl_before_conc = ok(do("pms_gl_get_state"))["enterpriseGlState"]
            dummy_batch = {"entityId": "ent_dongvan_main", "periodLabel": "T11/2026", "entries": [{
                "postingDate": "2026-11-24", "voucherNo": "GL-CONC-24", "sourceType": "manual",
                "sourceEventId": "conc_evt_1", "eventType": "post", "note": "Concurrent check",
                "lines": [{"accountCode": "6421", "debit": 100000}, {"accountCode": "3311", "credit": 100000}]
            }]}
            conc_res = simultaneous(
                lambda: do("pms_gl_sync_checked", tok_m1, p_payload=dummy_batch, p_expected_store=st_before_conc["storeVersion"], p_expected_gl=gl_before_conc),
                lambda: do("pms_gl_sync_checked", tok_m2, p_payload=dummy_batch, p_expected_store=st_before_conc["storeVersion"], p_expected_gl=gl_before_conc),
            )
            assert sorted(r["ok"] for r in conc_res) == [False, True], f"Expected strictly 1 win + 1 stale rejection, got {conc_res}"
            print("PASS [3] REAL v2.0.0 GL + pms_gl_sync_checked: OTA 2M nets AR=0/Dep=0, Cancel split 600k/400k nets Dep=0, Retry=0, Concurrent 2-device => 1 win + 1 stale reject")

            # B) Discount OTA room 2.000.000 -> 1.800.000 -> re-sync creates adjust_1 (+200k rev, AR OTA = -200k overpaid), next retry = 0!
            st_cur = ok(do("pms_get_state"))
            b_ota_cur = next(b for b in st_cur["bookings"] if b["id"] == "b_ota")
            ok(do("pms_save_booking", p_booking={**b_ota_cur, "roomAmount": 1800000, "totalAmount": 1800000}, p_expected_revision=b_ota_cur["revision"], p_actor_name="Quản Lý 1"))
            sync_disc = page.evaluate("() => window.pmsClient.syncPmsToGl({ anchor: '2026-11', kind: 'month', asOfDate: '2026-11-24' })")
            assert sync_disc["ok"] and sync_disc["postedCount"] == 1
            assert sync_disc["postedEntries"][0]["eventType"] == "adjust_1"
            ota_after = [e for e in sync_disc["enterpriseGlState"]["entries"] if e.get("bookingId") == "b_ota" or (e.get("sourceType") == "pms_deposit_apply" and "b_ota" in e.get("sourceEventId", ""))]
            assert acct_net(ota_after, "5111") == -1800000
            assert acct_net(ota_after, "1312") == -200000  # Trả thừa 200.000 đ!
            sync_disc_retry = page.evaluate("() => window.pmsClient.syncPmsToGl({ anchor: '2026-11', kind: 'month', asOfDate: '2026-11-24' })")
            assert sync_disc_retry["ok"] and sync_disc_retry["postedCount"] == 0
            print("PASS [4] REAL v2.0.0 GL adjust_1: OTA room 2M -> 1.8M creates 1 adjust_1 (+200k rev, AR=-200k overpaid), retry=0")

            # C) Test service re-dated to another month + edit after period lock + external_master mode
            st_m = ok(do("pms_get_state"))
            b_g1_cur = next(b for b in st_m["bookings"] if b["id"] == "b_g1")
            b_g1_moved = {**b_g1_cur, "services": [{**b_g1_cur["services"][0], "serviceDate": "2026-12-01"}]}
            ok(do("pms_save_booking", p_booking=b_g1_moved, p_expected_revision=b_g1_cur["revision"], p_actor_name="Quản Lý 1"))
            sync_moved = page.evaluate("() => window.pmsClient.syncPmsToGl({ anchor: '2026-11', kind: 'month', asOfDate: '2026-11-24' })")
            assert sync_moved["ok"] and any("chuyển kỳ" in u.get("reason", "") for u in sync_moved["unresolvedLegacy"]), f"Expected cross-period flag, got {sync_moved['unresolvedLegacy']}"

            # Lock 2026-11 on REAL v2.0.0 GL -> editing b_ota & re-syncing MUST flag locked period & NOT post into locked month!
            ok(do("pms_gl_transition_period", p_payload={"periodKey": "2026-11", "action": "reconcile"}))
            ok(do("pms_gl_transition_period", p_payload={"periodKey": "2026-11", "action": "approve"}))
            ok(do("pms_gl_transition_period", p_payload={"periodKey": "2026-11", "action": "lock", "reason": "Khóa thử v2.1"}))
            st_lk = ok(do("pms_get_state"))
            b_ota_lk = next(b for b in st_lk["bookings"] if b["id"] == "b_ota")
            ok(do("pms_save_booking", p_booking={**b_ota_lk, "roomAmount": 1700000, "totalAmount": 1700000}, p_expected_revision=b_ota_lk["revision"], p_actor_name="Quản Lý 1"))
            sync_locked = page.evaluate("() => window.pmsClient.syncPmsToGl({ anchor: '2026-11', kind: 'month', asOfDate: '2026-11-24' })")
            assert sync_locked["ok"] and sync_locked["postedCount"] == 0 and any("khóa" in u.get("reason", "").lower() for u in sync_locked["unresolvedLegacy"])

            # Switch to external_master -> links without posting duplicate entries
            sync_ext = page.evaluate("() => window.pmsClient.syncPmsToGl({ anchor: '2026-11', kind: 'month', asOfDate: '2026-11-24', sourceMode: 'external_master' })")
            assert sync_ext["ok"] and sync_ext["postedCount"] == 0 and len(sync_ext["reconciledExternalLinks"]) > 0
            print("PASS [5] REAL v2.0.0 GL Edge Cases: cross-month move flagged, post-lock edit blocked & flagged, external_master links cleanly")

            # D) UI Verification: Folio (Bảng kê phòng và đoàn) + Daily Close (Chốt sổ quỹ ngày) + Live Reconciliation button
            page.click("#btn-folio")
            page.wait_for_selector("#folio-dialog[open] tbody tr", timeout=10000)
            assert page.evaluate("() => document.body.classList.contains('print-folio')")
            # Select DOAN-V21 group & inspect tour vs guest routing
            grp_opt = page.evaluate("() => Array.from(document.querySelectorAll('#folio-select option')).find(o => o.textContent.includes('DOAN-V21'))?.value || ''")
            assert grp_opt, "DOAN-V21 missing from folio selector"
            page.select_option("#folio-select", grp_opt)
            page.wait_for_function("() => document.querySelector('#folio-dialog section').textContent.includes('Vietravel HN')", timeout=8000)
            folio_txt = page.locator("#folio-dialog section").inner_text()
            assert "Công ty tour · Vietravel HN" in folio_txt and "1.000.000 đ" in folio_txt
            # Select legacy booking b_leg -> verify pending legacy section shows 'Đã gồm trong đầu kỳ'
            leg_opt = page.evaluate("() => Array.from(document.querySelectorAll('#folio-select option')).find(o => o.textContent.includes('Khách Cũ Đã Đầu Kỳ'))?.value || ''")
            assert leg_opt
            page.select_option("#folio-select", leg_opt)
            page.wait_for_function("() => document.querySelector('#folio-dialog section').textContent.includes('Đã gồm trong đầu kỳ')", timeout=8000)
            page.click("#folio-dialog [data-dismiss]")

            # Open Daily Close -> pick 2026-11-24 -> verify immutable closed record + click live reconcile button
            page.click("#btn-day-close")
            page.wait_for_selector("#folio-dialog[open]", timeout=8000)
            page.locator("#folio-dialog input[type=date]").fill("2026-11-24")
            page.wait_for_function("() => document.querySelector('#folio-dialog [role=status]').textContent.includes('Đã chốt bởi')", timeout=10000)
            dc_txt = page.locator("#folio-dialog section").inner_text()
            assert "2.300.000 đ" in dc_txt and "7.600.000 đ" in dc_txt
            page.locator("#folio-dialog footer button", has_text="Đối chiếu công nợ và sổ cái").click()
            page.wait_for_function("() => document.querySelector('#folio-dialog section').textContent.includes('Đối chiếu lại theo dữ liệu hiện tại đến 2026-11-24')", timeout=10000)
            assert not page_errors, f"Desktop page errors: {page_errors}"
            ctx_pc.close()
            print("PASS [6] Desktop 1440px UI: Folio (group + legacy + print-folio) & Daily Close (immutable snapshot + live GL/AR/AP reconcile)")

            # --- Mobile 360px (Receptionist RBAC check: sees Folio, hidden Day Close, 0px overflow) ---
            ctx_mob = browser.new_context(viewport={"width": 360, "height": 800}, service_workers="block")
            attach_routes(ctx_mob)
            pm = ctx_mob.new_page()
            mob_errors = []
            pm.on("pageerror", lambda e: mob_errors.append(str(e)))
            pm.add_init_script(f"""
              localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                authMode: 'staff_session', sessionToken: {json.dumps(tok_rec)},
                accountId: 'u_rec', username: 'letan1', staffName: 'Lễ Tân 1', role: 'reception',
                expires_at: Math.floor(Date.now()/1000) + 7200
              }}));
            """)
            pm.goto(f"{base_url}/index.html", wait_until="networkidle")
            pm.wait_for_selector("#m-btn-drawer-open", timeout=10000)
            pm.click("#m-btn-drawer-open")
            pm.wait_for_selector('[data-m-nav-key="folio"]', timeout=8000)
            assert pm.locator('[data-m-nav-key="day_close"]').count() == 0, "Reception MUST NOT see day_close in Mobile drawer!"
            pm.click('[data-m-nav-key="folio"]')
            pm.wait_for_selector("#folio-dialog[open] tbody tr", timeout=10000)
            overflow = pm.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
            assert overflow <= 1, f"Mobile 360px horizontal overflow: {overflow}px"
            assert not mob_errors, f"Mobile page errors: {mob_errors}"
            ctx_mob.close()
            print("PASS [7] Mobile 360px Reception RBAC: sees Folio, hidden Day Close, 0px horizontal overflow")
        finally:
            browser.close()

    # ===================== 5. PRINT FULL ITEM-BY-ITEM RECONCILIATION SUMMARY =====================
    final_st = ok(do("pms_get_state"))
    final_gl = ok(do("pms_gl_get_state"))["enterpriseGlState"]
    closed_24 = ok(do("pms_day_close", p_day="2026-11-24"))
    print("\n=== SHADOW DAY 2026-11-24 RECONCILIATION REPORT (REAL PG16 v2.0.0 GL + v2.1.0) ===")
    print(json.dumps({
        "closedDay": closed_24["report"]["day"],
        "closedBy": closed_24["closedBy"],
        "closedSnapshotFunds": closed_24["report"]["funds"],
        "dayTxCount": len(closed_24["report"]["transactions"]),
        "pureGlSummary": pure_gl_summary,
        "folioReconcile": folio_reconcile,
        "postMutationGlEntries": len(final_gl["entries"]),
        "lockedPeriodStatus": final_gl["periods"]["ent_dongvan_main:2026-11"]["status"],
    }, ensure_ascii=False, indent=2))
    print("ALL_V21_REAL_GL_PG16_PASSED")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--app", type=Path, required=True)
    parser.add_argument("--schema", type=Path, required=True)
    parser.add_argument("--mig191", type=Path, required=True)
    parser.add_argument("--mig193", type=Path, required=True)
    parser.add_argument("--mig200", type=Path, required=True)
    parser.add_argument("--mig210", type=Path, required=True)
    parser.add_argument("--mig230", type=Path, required=False)
    args = parser.parse_args()
    with temporary_db() as db:
        run_suite(args, db)


if __name__ == "__main__":
    main()
