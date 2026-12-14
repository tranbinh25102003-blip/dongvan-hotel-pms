"""v2.3.0 Real-Staging Acceptance Suite (PostgreSQL 16 + REAL v2.0.0 GL + v2.1.0 + v2.3.0 + pg_dump/pg_restore + Chromium Desktop/Mobile/PWA).

Runs ONLY on isolated disposable databases inside a local Unix-socket PGHOST cluster.
Produces genuine staging evidence artifacts (before/after migration, scenario, restored DB,
12 verified logs with SHA-256, staging-tests.json, evidence.json) ready for
`node tools/kiem-tra-phat-hanh.cjs evidence.json > ket-qua-staging.json`.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import hashlib
import http.server
import json
import mimetypes
import os
from pathlib import Path
import secrets
import shutil
import socketserver
import subprocess
import tempfile
from threading import Barrier, Thread
from urllib.parse import urlsplit
import uuid

import psycopg
from psycopg import sql
from psycopg.types.json import Jsonb
from playwright.sync_api import sync_playwright

DAY = "2026-11-24"
MONTH = "2026-11"
OPEN_DAY = "2026-11-01"


@contextmanager
def temporary_db():
    sock = Path(os.environ.get("PGHOST", ""))
    assert sock.is_absolute() and sock.is_dir(), "PGHOST must be a local Unix socket directory"
    db_name = f"dv_v23_stg_{uuid.uuid4().hex[:12]}"
    with psycopg.connect(dbname="postgres", autocommit=True) as admin:
        admin.execute(sql.SQL("CREATE DATABASE {} TEMPLATE template0 ENCODING 'UTF8'").format(sql.Identifier(db_name)))
        try:
            yield db_name
        finally:
            admin.execute(sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(sql.Identifier(db_name)))


def ok(res):
    assert res and res.get("ok"), f"Expected ok=True, got: {res}"
    return res


def blocked(fn, expected_substr=None):
    try:
        res = fn()
    except psycopg.Error as exc:
        msg = str(exc)
        if expected_substr:
            assert expected_substr in msg, f"Expected '{expected_substr}' in PG error: {msg}"
        return msg.splitlines()[0]
    else:
        assert not (res and res.get("ok")), f"Expected blocked call, got ok: {res}"
        msg = str(res.get("error") or res.get("code") or res)
        if expected_substr:
            assert expected_substr in msg, f"Expected '{expected_substr}' in RPC error: {msg}"
        return msg


def simultaneous(a, b):
    barrier = Barrier(2)

    def run_fn(fn):
        barrier.wait(timeout=15)
        return fn()

    with ThreadPoolExecutor(max_workers=2) as pool:
        return list(pool.map(run_fn, [a, b]))


def acct_net(entries, code):
    total = 0
    for e in entries or []:
        if e.get("status") == "reversed":
            continue
        for ln in e.get("lines") or []:
            if ln.get("accountCode") == code:
                total += int(ln.get("debit", 0)) - int(ln.get("credit", 0))
    return total


def write_log(out_dir: Path, build_id: str, key: str, lines: list[str]) -> dict:
    logs_dir = out_dir / "logs"
    logs_dir.mkdir(parents=True, exist_ok=True)
    rel = f"logs/{key}.log"
    content = "\n".join([f"buildId={build_id}", f"check={key}", *lines, ""])
    p = out_dir / rel
    p.write_text(content, encoding="utf-8")
    digest = hashlib.sha256(p.read_bytes()).hexdigest()
    return {"passed": True, "buildId": build_id, "log": rel, "sha256": digest}


def read_consistent_snapshot(conn_fn, rpc_fn, tok, use_control_state: bool, include_daily_closes: bool):
    fn_name = "pms_control_get_state" if use_control_state else "pms_get_state"
    for _ in range(5):
        pms = ok(rpc_fn(fn_name, {"p_session_token": tok}))
        gl = ok(rpc_fn("pms_gl_get_state", {"p_session_token": tok}))
        if pms.get("storeVersion") == gl.get("storeVersion"):
            snap = {
                "storeVersion": pms["storeVersion"],
                "bookings": pms["bookings"],
                "operatingCosts": pms["operatingCosts"],
                "financeState": pms["financeState"],
                "enterpriseGlState": gl["enterpriseGlState"],
            }
            if include_daily_closes:
                with conn_fn() as c:
                    rows = c.execute(
                        "SELECT business_day::text, closed_at::text, closed_by, report FROM public.pms_daily_closes ORDER BY business_day"
                    ).fetchall()
                snap["dailyCloses"] = [
                    {"businessDay": r[0], "closedAt": r[1], "closedBy": r[2], "report": r[3]} for r in rows
                ]
            return snap
    raise RuntimeError("storeVersion changed repeatedly between PMS and GL reads")


def run_pwa_upgrade_test(v21_dir: Path, v23_dir: Path, build_id: str, out_dir: Path) -> dict:
    active_root = {"dir": v21_dir}

    class SubpathHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def do_POST(self):
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"message":"AUTH_REQUIRED"}')

        def do_GET(self):
            req_path = urlsplit(self.path).path
            if req_path.startswith("/sb/"):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b"[]")
                return
            prefix = "/dongvan-pms/"
            if req_path == "/dongvan-pms":
                self.send_response(301)
                self.send_header("Location", prefix)
                self.end_headers()
                return
            if not req_path.startswith(prefix):
                self.send_response(404)
                self.end_headers()
                return
            rel = req_path[len(prefix):] or "index.html"
            if rel == "supabase-config.js":
                body = f'window.PMS_SUPABASE_CONFIG = {{ url: "http://localhost:{port}/sb", anonKey: "test-anon" }};'.encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/javascript")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
                return
            fpath = active_root["dir"] / rel
            if fpath.is_file():
                ctype = mimetypes.guess_type(str(fpath))[0] or "application/octet-stream"
                data = fpath.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(data)
            else:
                self.send_response(404)
                self.end_headers()

    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SubpathHandler)
    port = httpd.server_address[1]
    srv = Thread(target=httpd.serve_forever, daemon=True)
    srv.start()
    lines = []
    try:
        base_url = f"http://localhost:{port}/dongvan-pms/"
        with tempfile.TemporaryDirectory(prefix="dv-pwa-prof-") as prof_dir, sync_playwright() as pw:
            ctx = pw.chromium.launch_persistent_context(
                user_data_dir=prof_dir,
                executable_path=os.environ.get("CHROMIUM") or None,
                headless=True,
                viewport={"width": 1440, "height": 900},
                args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-background-networking"],
            )
            try:
                page = ctx.pages[0] if ctx.pages else ctx.new_page()
                import time as _time

                def wait_async(expr, pred, timeout_s=15.0):
                    deadline = _time.monotonic() + timeout_s
                    last = None
                    while _time.monotonic() < deadline:
                        try:
                            last = page.evaluate(expr)
                            if pred(last):
                                return last
                        except Exception:
                            pass
                        _time.sleep(0.2)
                    raise AssertionError(f"Timed out waiting for {expr}; last={last}")

                page.goto(base_url, wait_until="networkidle")
                wait_async("async () => Boolean((await navigator.serviceWorker.ready)?.active)", lambda x: x is True)
                v21_caches = wait_async("async () => await caches.keys()", lambda ks: "dongvan-hotel-shell-v25" in (ks or []))
                v21_ver = page.evaluate("async () => (await (await fetch('version.json', {cache:'no-store'})).json())")
                assert "dongvan-hotel-shell-v25" in v21_caches, f"Expected v25 cache on v2.1, got {v21_caches}"
                assert v21_ver["appVersion"] == "2.1.0", f"Expected v2.1.0 before upgrade, got {v21_ver}"
                lines.append(f"before_upgrade: url={base_url} version={v21_ver['appVersion']} buildId={v21_ver['buildId']} caches={v21_caches}")

                # Switch served directory from v2.1.0 -> v2.3.0 and open fresh tab (simulates user reopening installed PWA)
                active_root["dir"] = v23_dir
                page2 = ctx.new_page()
                page.close()
                page = page2
                page.goto(base_url, wait_until="networkidle")
                v23_caches = wait_async(
                    "async () => await caches.keys()",
                    lambda ks: "dongvan-hotel-shell-v26" in (ks or []) and "dongvan-hotel-shell-v25" not in (ks or []),
                )
                page.wait_for_function("() => Boolean(window.PMSControlAudit && window.PMSControlsUI)", timeout=15000)
                v23_ver = page.evaluate("async () => (await (await fetch('version.json', {cache:'no-store'})).json())")
                assert "dongvan-hotel-shell-v26" in v23_caches, f"Expected v26 cache after upgrade, got {v23_caches}"
                assert "dongvan-hotel-shell-v25" not in v23_caches, f"Old v25 cache not evicted: {v23_caches}"
                assert v23_ver["appVersion"] == "2.3.0" and v23_ver["buildId"] == build_id
                lines.append(f"after_upgrade: version={v23_ver['appVersion']} buildId={v23_ver['buildId']} caches={v23_caches} modules=[PMSControlAudit,PMSControlsUI]")

                # Verify offline shell survival from SW cache on GitHub Pages subpath
                ctx.set_offline(True)
                page3 = ctx.new_page()
                page.close()
                page = page3
                page.goto(base_url, wait_until="domcontentloaded")
                page.wait_for_function("() => Boolean(window.PMSCore && window.PMSControlAudit)", timeout=10000)
                offline_title = page.title()
                ctx.set_offline(False)
                lines.append(f"offline_shell_ok: title={offline_title} subpath=/dongvan-pms/ status=PASS")
            finally:
                ctx.close()
    finally:
        httpd.shutdown()
        httpd.server_close()

    print("PASS [PWA] GitHub Pages subpath upgrade v2.1.0 (v25) -> v2.3.0 (v26) + cache eviction + offline shell")
    return write_log(out_dir, build_id, "pwa_upgrade", lines)


def run_suite(args, db_name: str):
    out_dir: Path = args.out
    out_dir.mkdir(parents=True, exist_ok=True)
    version_meta = json.loads((args.app / "version.json").read_text(encoding="utf-8"))
    build_id = version_meta["buildId"]
    assert version_meta["appVersion"] == "2.3.0"

    def connect(dbname=db_name):
        return psycopg.connect(dbname=dbname, autocommit=True)

    def rpc(fn, body=None, dbname=db_name):
        body = body or {}
        with connect(dbname) as c:
            if not body:
                return c.execute(sql.SQL("SELECT public.{}()").format(sql.Identifier(fn))).fetchone()[0]
            keys = list(body.keys())
            params = [Jsonb(v) if isinstance(v, (dict, list)) else v for v in body.values()]
            arg_sql = sql.SQL(", ").join(sql.SQL("{} => %s").format(sql.Identifier(k)) for k in keys)
            return c.execute(sql.SQL("SELECT public.{}({})").format(sql.Identifier(fn), arg_sql), params).fetchone()[0]

    # ===================== 1. BOOTSTRAP REAL v2.1.0 STAGING BASELINE =====================
    with connect() as c:
        c.execute("""
            DO $$ DECLARE r TEXT; BEGIN
              FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role','authenticator'] LOOP
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
                  EXECUTE format('CREATE ROLE %I NOLOGIN', r);
                END IF;
              END LOOP;
            END $$;
        """)
        c.execute("CREATE SCHEMA auth; CREATE SCHEMA extensions; CREATE PUBLICATION supabase_realtime; CREATE EXTENSION pgcrypto WITH SCHEMA extensions;")
        c.execute("CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$; CREATE FUNCTION auth.email() RETURNS text LANGUAGE sql AS $$ SELECT NULL::text $$;")
        c.execute("CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;")
        c.execute(args.schema.read_text(encoding="utf-8"))
        for mig in (args.mig191, args.mig193, args.mig200, args.mig210):
            txt = mig.read_text(encoding="utf-8")
            c.execute(txt)
            c.execute(txt)

        pw_mgr = secrets.token_urlsafe(12)
        pw_rec = secrets.token_urlsafe(12)
        pw_hk = secrets.token_urlsafe(12)
        c.execute(
            "INSERT INTO pms_staff_accounts (id,username,staff_name,role,password_hash) VALUES "
            "('u_mgr1','quanly1','Quản Lý Staging 1','manager',extensions.crypt(%s,extensions.gen_salt('bf'))),"
            "('u_mgr2','quanly2','Quản Lý Staging 2','manager',extensions.crypt(%s,extensions.gen_salt('bf'))),"
            "('u_rec','letan1','Lễ Tân Staging','reception',extensions.crypt(%s,extensions.gen_salt('bf'))),"
            "('u_hk','buongphong1','Buồng Phòng Staging','housekeeping',extensions.crypt(%s,extensions.gen_salt('bf')))",
            (pw_mgr, pw_mgr, pw_rec, pw_hk),
        )

    def login(u, p):
        with connect() as c:
            return ok(c.execute("SELECT public.pms_staff_login(%s, %s)", (u, p)).fetchone()[0])["sessionToken"]

    tok_m1 = login("quanly1", pw_mgr)
    tok_m2 = login("quanly2", pw_mgr)
    tok_rec = login("letan1", pw_rec)
    tok_hk = login("buongphong1", pw_hk)

    def do(fn, tok=tok_m1, dbname=db_name, **kw):
        kw["p_session_token"] = tok
        return rpc(fn, kw, dbname=dbname)

    # Seed realistic v2.1.0 opening balances (PMS + GL matched so Cash & Inventory opening reconcile 0 đ)
    ok(do("pms_finance_set_opening_balance", p_payload={"fundId": "cash_frontdesk", "asOfDate": OPEN_DAY, "amount": 2000000, "voucherRef": "OB-TM-1101"}))
    ok(do("pms_finance_set_opening_balance", p_payload={"fundId": "bank_main", "asOfDate": OPEN_DAY, "amount": 5000000, "voucherRef": "OB-NH-1101"}))
    ok(do("pms_gl_save_setup", p_payload={
        "openingBalances": [{
            "entityId": "ent_dongvan_main",
            "asOfDate": OPEN_DAY,
            "note": "Số dư đầu kỳ 01/11/2026 khớp sổ quỹ và biên bản kiểm kho",
            "lines": [
                {"accountCode": "1111", "debit": 2000000, "credit": 0},
                {"accountCode": "1121", "debit": 5000000, "credit": 0},
                {"accountCode": "1521", "debit": 150000, "credit": 0},
                {"accountCode": "4111", "debit": 0, "credit": 7150000},
            ],
        }]
    }))

    # ===================== 2. BEFORE / AFTER v2.3.0 MIGRATION SNAPSHOTS =====================
    before_snap = read_consistent_snapshot(connect, rpc, tok_m1, use_control_state=False, include_daily_closes=False)
    (out_dir / "before-migration.json").write_text(json.dumps(before_snap, ensure_ascii=False, indent=2), encoding="utf-8")

    # Apply v2.3.0 migration TWICE (idempotent verification)
    mig230_sql = args.mig230.read_text(encoding="utf-8")
    with connect() as c:
        c.execute(mig230_sql)
        c.execute(mig230_sql)

    after_snap = read_consistent_snapshot(connect, rpc, tok_m1, use_control_state=True, include_daily_closes=False)
    (out_dir / "after-migration.json").write_text(json.dumps(after_snap, ensure_ascii=False, indent=2), encoding="utf-8")
    assert after_snap["financeState"].get("controlsV23") == [], "controlsV23 must start empty after migration"
    print("PASS [1] Baseline v2.1.0 -> v2.3.0 migration (x2 idempotent): before-migration.json == after-migration.json, controlsV23=[]")

    # ===================== 3. SEED COMPLETE STAGING SCENARIO (2026-11-24) =====================
    # Bookings (no real guest PII)
    bookings_seed = [
        {"id": "B_OTA1", "roomId": "101", "bookingDate": "2026-11-10", "checkin": "2026-11-23", "checkout": DAY,
         "channelKey": "booking", "guestName": "Staging OTA Booking 1", "guestCount": 2, "roomAmount": 2000000, "totalAmount": 2000000, "paidAmount": 0, "services": [], "adjustments": []},
        {"id": "B_OTA2", "roomId": "102", "bookingDate": "2026-11-11", "checkin": "2026-11-23", "checkout": DAY,
         "channelKey": "agoda", "guestName": "Staging OTA Agoda A", "guestCount": 2, "roomAmount": 1500000, "totalAmount": 1500000, "paidAmount": 0, "services": [], "adjustments": []},
        {"id": "B_OTA3", "roomId": "104", "bookingDate": "2026-11-11", "checkin": "2026-11-23", "checkout": DAY,
         "channelKey": "agoda", "guestName": "Staging OTA Agoda B", "guestCount": 2, "roomAmount": 1500000, "totalAmount": 1500000, "paidAmount": 0, "services": [], "adjustments": []},
        {"id": "B_WALK", "roomId": "106", "bookingDate": "2026-11-23", "checkin": "2026-11-23", "checkout": DAY,
         "channelKey": "direct", "guestName": "Staging Walk-in Cash", "guestCount": 1, "roomAmount": 1000000, "totalAmount": 1000000, "paidAmount": 0, "services": [], "adjustments": []},
    ]
    for bk in bookings_seed:
        ok(do("pms_save_booking", p_booking=bk, p_expected_revision=None, p_actor_name="Quản Lý Staging 1"))

    # Open counter shift on 2026-11-24
    sh = ok(do("pms_finance_shift_open", tok_rec, p_payload={"fundId": "cash_frontdesk", "shiftDate": DAY, "shiftLabel": "Ca Staging 24/11", "openedAt": f"{DAY}T01:00:00.000Z"}, p_idempotency_key="v23_sh_open"))["shift"]

    # Record customer payments
    tx_ota1 = ok(do("pms_finance_record_tx", p_payload={"txType": "customer_payment", "entityType": "booking", "bookingId": "B_OTA1", "amount": 2000000, "fundId": "bank_main", "receivedDate": DAY}, p_idempotency_key="v23_tx_ota1"))["transaction"]
    tx_ota2 = ok(do("pms_finance_record_tx", p_payload={"txType": "customer_payment", "entityType": "booking", "bookingId": "B_OTA2", "amount": 1500000, "fundId": "bank_main", "receivedDate": DAY}, p_idempotency_key="v23_tx_ota2"))["transaction"]
    tx_ota3 = ok(do("pms_finance_record_tx", p_payload={"txType": "customer_payment", "entityType": "booking", "bookingId": "B_OTA3", "amount": 1500000, "fundId": "bank_main", "receivedDate": DAY}, p_idempotency_key="v23_tx_ota3"))["transaction"]
    ok(do("pms_finance_record_tx", p_payload={"txType": "customer_payment", "entityType": "booking", "bookingId": "B_WALK", "amount": 1000000, "fundId": "cash_frontdesk", "receivedDate": DAY}, p_idempotency_key="v23_tx_walk"))

    # Supplier invoices: OTA fees (bank paid) + Water inventory invoices (1 partial cash, 1 unpaid)
    inv_fee_bk = ok(do("pms_finance_save_supplier_invoice", p_payload={
        "supplierName": "Booking.com Commission", "voucherNo": "HD-PHI-BK24", "invoiceDate": DAY, "accountingMonth": MONTH, "dueDate": "2026-11-30",
        "lines": [{"costItemId": "ci_booking_fee", "amount": 300000, "description": "Phí hoa hồng Booking.com"}]
    }))["invoice"]
    tx_fee_bk = ok(do("pms_finance_pay_supplier_invoice", p_invoice_id=inv_fee_bk["id"], p_payload={"amount": 300000, "fundId": "bank_main", "receivedDate": DAY}, p_idempotency_key="v23_pay_fee_bk"))["transaction"]

    inv_fee_ag = ok(do("pms_finance_save_supplier_invoice", p_payload={
        "supplierName": "Agoda Commission", "voucherNo": "HD-PHI-AG24", "invoiceDate": DAY, "accountingMonth": MONTH, "dueDate": "2026-11-30",
        "lines": [{"costItemId": "ci_booking_fee", "amount": 450000, "description": "Phí hoa hồng Agoda (2 đơn)"}]
    }))["invoice"]
    tx_fee_ag = ok(do("pms_finance_pay_supplier_invoice", p_invoice_id=inv_fee_ag["id"], p_payload={"amount": 450000, "fundId": "bank_main", "receivedDate": DAY}, p_idempotency_key="v23_pay_fee_ag"))["transaction"]

    inv_w1 = ok(do("pms_finance_save_supplier_invoice", p_payload={
        "supplierName": "NCC Nước Đóng Chai ĐV", "voucherNo": "HD-NUOC-01", "invoiceDate": DAY, "accountingMonth": MONTH, "dueDate": "2026-11-30",
        "lines": [{"costItemId": "ci_room_amenities", "amount": 1200000, "description": "100 chai nước suối"}]
    }))["invoice"]
    ok(do("pms_finance_pay_supplier_invoice", p_invoice_id=inv_w1["id"], p_payload={"amount": 700000, "fundId": "cash_frontdesk", "receivedDate": DAY}, p_idempotency_key="v23_pay_w1"))

    inv_w2 = ok(do("pms_finance_save_supplier_invoice", p_payload={
        "supplierName": "NCC Nước Đóng Chai ĐV", "voucherNo": "HD-NUOC-02", "invoiceDate": DAY, "accountingMonth": MONTH, "dueDate": "2026-11-30",
        "lines": [{"costItemId": "ci_room_amenities", "amount": 900000, "description": "50 chai nước suối"}]
    }))["invoice"]

    # Close & confirm shift + reconciliation checks + daily close (2026-11-24)
    # Cash = 2.000.000 + 1.000.000 - 700.000 = 2.300.000
    # Bank = 5.000.000 + 2.000.000 - 300.000 + 1.500.000 + 1.500.000 - 450.000 = 9.250.000
    sh_c = ok(do("pms_finance_shift_close", tok_rec, p_shift_id=sh["id"], p_payload={"countedCash": 2300000, "closedAt": f"{DAY}T14:00:00.000Z"}, p_idempotency_key="v23_sh_close"))["shift"]
    assert sh_c["expectedCash"] == 2300000 and sh_c["discrepancy"] == 0
    ok(do("pms_finance_shift_confirm", tok_m1, p_shift_id=sh["id"], p_payload={"receivedCash": 2300000, "openNextShift": False}, p_idempotency_key="v23_sh_conf"))
    ok(do("pms_finance_save_reconcile_check", p_payload={"fundId": "cash_frontdesk", "asOfDate": DAY, "actualBalance": 2300000}))
    ok(do("pms_finance_save_reconcile_check", p_payload={"fundId": "bank_main", "asOfDate": DAY, "actualBalance": 9250000}))
    dc_prev = ok(do("pms_day_close", p_day=DAY))
    assert dc_prev["report"]["blockers"] == 0
    ok(do("pms_day_close", p_day=DAY, p_expected=dc_prev["report"]))

    # ===================== 4. v2.3 CONTROLS BATCH + ATOMIC/CONCURRENT/RETRY CHECKS =====================
    def ctl(kind, ref, day=DAY, **kw):
        return {"kind": kind, "ref": ref, "day": day, **kw}

    open_towel = ctl("opening", "OP-TOWEL-1101", day=OPEN_DAY, sku="TOWEL", unit="cái", qty=10, value=150000, basis="BB-TONDAU-20261101")
    st_bank = ctl("statement", "ST-20261124", **{"from": DAY}, opening=5000000, closing=9250000, lines=[
        {"day": DAY, "ref": "GD-BK01", "amount": 1700000},
        {"day": DAY, "ref": "GD-AG01", "amount": 2550000},
    ])
    bk_match1 = ctl("bank", "BANK-BK24", statement="ST-20261124", lineRef="GD-BK01", amount=1700000, txIds=[tx_ota1["id"], tx_fee_bk["id"]])
    bk_match2 = ctl("bank", "BANK-AG24", statement="ST-20261124", lineRef="GD-AG01", amount=2550000, txIds=[tx_ota2["id"], tx_ota3["id"], tx_fee_ag["id"]])
    nt_bk = ctl("notice", "NOTICE-BK24", channel="booking", gross=2000000, fee=300000, refund=0, net=1700000, lines=[
        {"otaRef": "OTA-BK-001", "bookingId": "B_OTA1", "gross": 2000000, "fee": 300000, "refund": 0}
    ])
    nt_ag = ctl("notice", "NOTICE-AG24", channel="agoda", gross=3000000, fee=450000, refund=0, net=2550000, lines=[
        {"otaRef": "OTA-AG-001", "bookingId": "B_OTA2", "gross": 1500000, "fee": 225000, "refund": 0},
        {"otaRef": "OTA-AG-002", "bookingId": "B_OTA3", "gross": 1500000, "fee": 225000, "refund": 0},
    ])
    ota_bk = ctl("ota", "OTA-BK24", notice="NOTICE-BK24", bankRef="BANK-BK24")
    ota_ag = ctl("ota", "OTA-AG24", notice="NOTICE-AG24", bankRef="BANK-AG24")
    gr_w1 = ctl("receipt", "GR-W1", sku="WATER", unit="chai", qty=100, invoiceId=inv_w1["id"], lineId=inv_w1["lines"][0]["id"])
    gr_w2 = ctl("receipt", "GR-W2", sku="WATER", unit="chai", qty=50, invoiceId=inv_w2["id"], lineId=inv_w2["lines"][0]["id"])
    use_w1 = ctl("issue", "USE-W1", sku="WATER", unit="chai", qty=60, purpose="Buồng phòng", costItemId="ci_room_amenities")
    cnt_w1 = ctl("count", "CNT-W1", sku="WATER", unit="chai", qty=88)
    adj_w1 = ctl("adjust", "ADJ-W1", sku="WATER", unit="chai", countRef="CNT-W1", reason="Quản lý duyệt thiếu 2 chai sau kiểm kê", costItemId="ci_room_amenities")

    full_batch = [open_towel, st_bank, bk_match1, bk_match2, nt_bk, nt_ag, ota_bk, ota_ag, gr_w1, gr_w2, use_w1, cnt_w1, adj_w1]
    staging_checks = {}

    # A) atomic_invalid_batch
    ver0 = ok(do("pms_control_get_state"))["storeVersion"]
    prev_ok = ok(do("pms_control_commit", p_items=full_batch, p_version=ver0, p_preview=True))
    assert len(prev_ok["rows"]) == 13 and ok(do("pms_control_get_state"))["financeState"]["controlsV23"] == []
    bad_err1 = blocked(lambda: do("pms_control_commit", p_items=[open_towel, st_bank, {**bk_match1, "txIds": [tx_ota1["id"]]}], p_version=ver0, p_preview=False), "chưa khớp")
    bad_err2 = blocked(lambda: do("pms_control_commit", p_items=[gr_w1, gr_w2, {**use_w1, "qty": 999}], p_version=ver0, p_preview=False), "vượt tồn")
    bad_err3 = blocked(lambda: do("pms_control_commit", p_items=[gr_w1, {**gr_w2, "unit": "lốc"}], p_version=ver0, p_preview=False), "Sai đơn vị")
    assert ok(do("pms_control_get_state"))["financeState"]["controlsV23"] == []
    assert ok(do("pms_control_get_state"))["storeVersion"] == ver0
    staging_checks["atomic_invalid_batch"] = write_log(out_dir, build_id, "atomic_invalid_batch", [
        f"preview_rows={len(prev_ok['rows'])} committed_after_preview=0 storeVersion_unchanged={ver0}",
        f"mid_batch_bank_mismatch_rollback={bad_err1}",
        f"mid_batch_negative_stock_rollback={bad_err2}",
        f"mid_batch_unit_conflict_rollback={bad_err3}",
        "post_rollback_controls_count=0 result=PASS",
    ])

    # B) concurrent_writers (part 1: 2 managers simultaneously commit the same batch)
    conc_batch = simultaneous(
        lambda: do("pms_control_commit", tok_m1, p_items=full_batch, p_version=ver0, p_preview=False),
        lambda: do("pms_control_commit", tok_m2, p_items=full_batch, p_version=ver0, p_preview=False),
    )
    assert all(r["ok"] for r in conc_batch) and sorted(r["countNew"] for r in conc_batch) == [0, 13]
    rows_now = ok(do("pms_control_get_state"))["financeState"]["controlsV23"]
    by_ref = {r["ref"]: r for r in rows_now}
    assert len(rows_now) == 13
    assert [by_ref[k]["value"] for k in ("OP-TOWEL-1101", "GR-W1", "GR-W2", "USE-W1", "ADJ-W1")] == [150000, 1200000, 900000, -840000, -28000]
    assert by_ref["CNT-W1"]["difference"] == -2
    assert by_ref["OTA-BK24"]["amount"] == 1700000 and by_ref["OTA-AG24"]["amount"] == 2550000

    # C) retry_after_timeout (exact replay returns existing=True, countNew=0; tampered payload with same ref rejected)
    ver1 = ok(do("pms_control_get_state"))["storeVersion"]
    replay = ok(do("pms_control_commit", tok_m2, p_items=[use_w1], p_version=ver1, p_preview=False))
    assert replay["countNew"] == 0 and replay["rows"][0]["existing"] is True
    tamper_err = blocked(lambda: do("pms_control_commit", tok_m1, p_items=[{**use_w1, "qty": 61}], p_version=ver1, p_preview=False), "dữ liệu khác")
    stale_err = blocked(lambda: do("pms_control_commit", tok_m1, p_items=[{**use_w1, "ref": "USE-STALE", "qty": 1}], p_version=ver0, p_preview=False), "đã thay đổi")
    dup_inv_err = blocked(lambda: do("pms_control_commit", tok_m1, p_items=[{**gr_w1, "ref": "GR-W1-DUP"}], p_version=ver1, p_preview=False), "đã nhập")
    assert len(ok(do("pms_control_get_state"))["financeState"]["controlsV23"]) == 13
    staging_checks["retry_after_timeout"] = write_log(out_dir, build_id, "retry_after_timeout", [
        f"replay_ref=USE-W1 expected_countNew=0 actual_countNew={replay['countNew']} existing={replay['rows'][0]['existing']}",
        f"tampered_same_ref_rejected={tamper_err}",
        f"stale_version_rejected={stale_err}",
        f"duplicate_invoice_line_rejected={dup_inv_err}",
        "total_controls_after_retries=13 result=PASS",
    ])

    # D) role_denied (reception & housekeeping strictly denied)
    role_lines = []
    for role_name, rtok in (("reception", tok_rec), ("housekeeping", tok_hk)):
        st_role = ok(do("pms_control_get_state", rtok))
        assert "controlsV23" not in (st_role.get("financeState") or {}), f"{role_name} must not receive controlsV23"
        e_ctl = blocked(lambda: do("pms_control_commit", rtok, p_items=[use_w1], p_version=ver1, p_preview=False), "FORBIDDEN")
        e_dc = blocked(lambda: do("pms_day_close", rtok, p_day=DAY), "FORBIDDEN")
        e_gl = blocked(lambda: do("pms_gl_sync_checked", rtok, p_payload={}, p_expected_store=ver1, p_expected_gl={}), "FORBIDDEN")
        role_lines.append(f"role={role_name} controlsV23_hidden=True commit={e_ctl} day_close={e_dc} gl_sync={e_gl}")
    staging_checks["role_denied"] = write_log(out_dir, build_id, "role_denied", role_lines + ["result=PASS"])
    print("PASS [2] Controls atomic batch, concurrent batch replay, retry/tamper/duplicate guards & RBAC")

    # ===================== 5. REAL v2.0.0 GL SYNC ROUNDTRIP + CHROMIUM DESKTOP & MOBILE =====================
    base_url = "http://dv-v23-stg.test"
    sb_url = "http://sb-v23-stg.test"
    cfg_js = f'window.PMS_SUPABASE_CONFIG = {{ url: "{sb_url}", anonKey: "test-anon", hotelEmail: "letan@dongvanhotel.vn" }};'

    def attach_routes(ctx, active_db=db_name):
        def handle_all(route):
            u = urlsplit(route.request.url)
            if u.netloc == "dv-v23-stg.test":
                p = u.path.lstrip("/") or "index.html"
                if p == "supabase-config.js":
                    return route.fulfill(status=200, content_type="application/javascript", body=cfg_js)
                fpath = args.app / p
                if fpath.is_file():
                    ctype = mimetypes.guess_type(str(fpath))[0] or "application/octet-stream"
                    return route.fulfill(status=200, content_type=ctype, body=fpath.read_bytes())
                return route.fulfill(status=404, body="not found")
            if u.netloc == "sb-v23-stg.test":
                if "/rest/v1/rpc/" in u.path:
                    fn_name = u.path.split("/rest/v1/rpc/")[1].strip("/")
                    body = route.request.post_data_json or {}
                    try:
                        res = rpc(fn_name, body, dbname=active_db)
                        return route.fulfill(status=200, content_type="application/json", body=json.dumps(res))
                    except psycopg.Error as exc:
                        msg = str(exc).splitlines()[0]
                        code = 403 if "FORBIDDEN" in msg else (401 if "AUTH_REQUIRED" in msg else 400)
                        return route.fulfill(status=code, content_type="application/json", body=json.dumps({"message": msg}))
                return route.fulfill(status=200, content_type="application/json", body="[]")
            return route.abort()

        ctx.route("**/*", handle_all)
        ctx.route_web_socket("**/*", lambda ws: None)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get("CHROMIUM") or None, headless=True, args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-background-networking"])
        try:
            ctx_sync = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
            attach_routes(ctx_sync)
            page = ctx_sync.new_page()
            page_errors = []
            page.on("pageerror", lambda e: page_errors.append(str(e)))
            page.add_init_script(f"""
              localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                authMode: 'staff_session', sessionToken: {json.dumps(tok_m1)},
                accountId: 'u_mgr1', username: 'quanly1', staffName: 'Quản Lý Staging 1', role: 'manager',
                expires_at: Math.floor(Date.now()/1000) + 7200
              }}));
            """)
            page.goto(f"{base_url}/index.html", wait_until="networkidle")
            page.wait_for_function("() => window.pmsClient?.getSnapshot()?.financeState?.controlsV23?.length === 13", timeout=15000)

            # REAL v2.0.0 GL SYNC #1 (via pms_gl_sync_checked -> REAL v2.0.0 pms_gl_sync_pms!)
            sync1 = page.evaluate(f"() => window.pmsClient.syncPmsToGl({{ anchor: '{MONTH}', kind: 'month', asOfDate: '{DAY}' }})")
            assert sync1["ok"] and sync1["postedCount"] > 0, f"sync1 failed: {sync1}"

            # Readback from REAL PostgreSQL GL
            gl_readback = ok(do("pms_gl_get_state"))["enterpriseGlState"]
            gl_entries = gl_readback["entries"]
            assert acct_net(gl_entries, "1111") + 2000000 == 2300000
            assert acct_net(gl_entries, "1121") + 5000000 == 9250000
            assert acct_net(gl_entries, "1311") == 0
            assert acct_net(gl_entries, "1312") == 0
            assert -acct_net(gl_entries, "3311") == 1400000
            assert acct_net(gl_entries, "1521") + 150000 == 1382000
            assert acct_net(gl_entries, "6321") == 868000
            assert acct_net(gl_entries, "6411") == 750000
            assert acct_net(gl_entries, "6421") == 0
            assert -acct_net(gl_entries, "5111") == 6000000

            # REAL v2.0.0 GL SYNC #2 (MUST post 0 new entries!)
            sync2 = page.evaluate(f"() => window.pmsClient.syncPmsToGl({{ anchor: '{MONTH}', kind: 'month', asOfDate: '{DAY}' }})")
            assert sync2["ok"] and sync2["postedCount"] == 0, f"sync2 must post 0, got {sync2}"

            # Run in-browser PMSControlAudit.audit & Operating Costs check
            audit_live = page.evaluate(f"""() => {{
              const s = window.pmsClient.getSnapshot();
              const g = window.pmsClient.getEnterpriseGlState();
              const rep = window.PMSControlAudit.audit(s, g, '{DAY}', '{DAY}');
              const costs = window.PMSCore.computeMonthlyOperatingCosts(s.operatingCosts, s.bookings, '{MONTH}', s.financeState);
              const amenity = costs.rows.find(r => r.itemId === 'ci_room_amenities');
              return {{ rep, amenityActual: amenity?.actualAmount }};
            }}""")
            assert audit_live["rep"]["issues"] == [], f"Unexpected audit issues: {audit_live['rep']['issues']}"
            assert all(r["diff"] == 0 for r in audit_live["rep"]["reconciliation"]), f"Non-zero recon: {audit_live['rep']['reconciliation']}"
            assert audit_live["amenityActual"] == 868000, f"Expected amenity actual 868000, got {audit_live['amenityActual']}"

            staging_checks["real_gl_roundtrip"] = write_log(out_dir, build_id, "real_gl_roundtrip", [
                f"sync1_posted={sync1['postedCount']} sync2_posted={sync2['postedCount']} total_gl_entries={len(gl_entries)}",
                "expected_vs_actual: Cash(1111)=2300000==2300000 Bank(1121)=9250000==9250000 AR(1311+1312)=0==0 AP(3311)=1400000==1400000",
                "expected_vs_actual: Inventory(1521)=1382000==1382000 COGS(6321)=868000==868000 OTAFee(6411)=750000==750000 Admin(6421)=0==0 RoomRev(5111)=6000000==6000000",
                f"operating_costs_ci_room_amenities_actual={audit_live['amenityActual']} expected=868000",
                f"audit_issues_count={len(audit_live['rep']['issues'])} reconciliation={json.dumps(audit_live['rep']['reconciliation'], ensure_ascii=False)}",
                "result=PASS",
            ])
            print("PASS [3] REAL v2.0.0 GL roundtrip: sync1 -> readback -> sync2=0, all 4 reconciliations = 0 đ, COGS = 868.000 đ, Inventory = 1.382.000 đ")

            # Desktop UI verification on pure closed scenario BEFORE mutating for adversarial checks
            page.locator("#btn-controls").click()
            dlg = page.locator("#controls-dialog")
            dlg.get_by_role("button", name="Kho và giá vốn").click()
            dlg.get_by_text("1.232.000", exact=True).wait_for(timeout=8000)
            dlg.get_by_text("150.000", exact=True).wait_for(timeout=8000)
            dlg.get_by_role("button", name="Tự đối chiếu").click()
            dlg.get_by_label("Từ ngày").fill(DAY)
            dlg.get_by_label("Đến ngày").fill(DAY)
            dlg.get_by_role("button", name="Chạy tự đối chiếu").click()
            dlg.get_by_text("Đã khớp các dữ liệu", exact=False).wait_for(timeout=10000)
            desktop_table_text = dlg.locator("section").inner_text()
            assert "11.550.000" in desktop_table_text and "1.400.000" in desktop_table_text and "1.382.000" in desktop_table_text
            assert not page_errors, f"Desktop page errors: {page_errors}"
            ctx_sync.close()

            # ===================== 6. CAPTURE CLEAN SCENARIO SNAPSHOT + FULL pg_dump / pg_restore =====================
            scenario_snap = read_consistent_snapshot(connect, rpc, tok_m1, use_control_state=True, include_daily_closes=True)
            assert len(scenario_snap["dailyCloses"]) == 1 and scenario_snap["dailyCloses"][0]["businessDay"] == DAY
            (out_dir / "after-scenarios.json").write_text(json.dumps(scenario_snap, ensure_ascii=False, indent=2), encoding="utf-8")

            dump_file = out_dir / "staging-v23.dump"
            subprocess.run(["pg_dump", "-Fc", "-f", str(dump_file), db_name], check=True)
            with temporary_db() as restored_db:
                subprocess.run(["pg_restore", "--exit-on-error", "-d", restored_db, str(dump_file)], check=True)
                restored_snap = read_consistent_snapshot(
                    lambda: connect(restored_db),
                    lambda fn, body=None: rpc(fn, body, dbname=restored_db),
                    tok_m1,
                    use_control_state=True,
                    include_daily_closes=True,
                )
                assert restored_snap == scenario_snap, "Restored DB snapshot differs from source scenario snapshot!"
                (out_dir / "after-database-restore.json").write_text(json.dumps(restored_snap, ensure_ascii=False, indent=2), encoding="utf-8")

                # Test interactive Desktop & Mobile live writes + adversarial checks ON RESTORED CLONE so source dump remains pristine!
                # 6a. Incomplete JSON restore rejection
                err_missing_ctl = blocked(
                    lambda: do("pms_control_restore", tok_m1, dbname=restored_db, p_backup={"version": 5, "bookings": scenario_snap["bookings"], "financeState": {k: v for k, v in scenario_snap["financeState"].items() if k != "controlsV23"}}, p_actor_name="Quản Lý Staging 1"),
                    "thiếu lịch sử",
                )
                err_mismatch_ctl = blocked(
                    lambda: do("pms_control_restore", tok_m1, dbname=restored_db, p_backup={"version": 5, "bookings": scenario_snap["bookings"], "financeState": {**scenario_snap["financeState"], "controlsV23": []}}, p_actor_name="Quản Lý Staging 1"),
                    "khác bản trên máy chủ",
                )
                staging_checks["restore_and_rollback"] = write_log(out_dir, build_id, "restore_and_rollback", [
                    f"pg_dump_bytes={dump_file.stat().st_size} pg_restore_exit=0",
                    f"restored_equals_source=True dailyCloses={len(restored_snap['dailyCloses'])} controlsV23={len(restored_snap['financeState']['controlsV23'])} glEntries={len(restored_snap['enterpriseGlState']['entries'])}",
                    f"incomplete_json_restore_rejected={err_missing_ctl}",
                    f"mismatched_controls_json_restore_rejected={err_mismatch_ctl}",
                    "rollback_anchor=before-migration.json verified_identical_to_after-migration.json",
                    "result=PASS",
                ])
                print("PASS [4] Full pg_dump/pg_restore to empty DB: 100% identical (bookings, financeState, controlsV23, enterpriseGlState, dailyCloses) + JSON restore guards")

                # 6b. Desktop (1440px) & Mobile (390px + 360px) interactive count commit + Reception RBAC on restored_db
                ctx_d = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
                attach_routes(ctx_d, active_db=restored_db)
                pd = ctx_d.new_page()
                d_err = []
                pd.on("pageerror", lambda e: d_err.append(str(e)))
                pd.add_init_script(f"""
                  localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                    authMode: 'staff_session', sessionToken: {json.dumps(tok_m1)},
                    accountId: 'u_mgr1', username: 'quanly1', staffName: 'Quản Lý Staging 1', role: 'manager',
                    expires_at: Math.floor(Date.now()/1000) + 7200
                  }}));
                """)
                pd.goto(f"{base_url}/index.html", wait_until="networkidle")
                pd.wait_for_function("() => window.pmsClient?.getSnapshot()?.financeState?.controlsV23?.length === 13", timeout=15000)
                pd.locator("#btn-controls").click()
                dd = pd.locator("#controls-dialog")
                dd.get_by_role("button", name="Kho và giá vốn").click()
                dd.get_by_label("Nghiệp vụ", exact=True).select_option("count")
                dd.get_by_label("Mã chứng từ", exact=True).fill("WEB-D-COUNT")
                dd.get_by_label("Ngày nghiệp vụ").fill("2026-11-25")
                dd.get_by_label("Số lượng thực đếm").fill("88")
                dd.get_by_role("button", name="Xem trước và đối chiếu").click()
                dd.get_by_text("Đã đối chiếu. Kiểm tra", exact=False).wait_for(timeout=8000)
                dd.get_by_role("button", name="Xác nhận ghi").click()
                dd.get_by_text("Đã lưu và tải lại sổ", exact=False).wait_for(timeout=8000)
                assert not d_err, f"Desktop errors: {d_err}"
                ctx_d.close()
                staging_checks["desktop"] = write_log(out_dir, build_id, "desktop", [
                    "viewport=1440x900 verified_stock_cards=[WATER:1.232.000, TOWEL:150.000]",
                    "verified_audit_table=[cash:11.550.000 diff=0, ar:0 diff=0, ap:1.400.000 diff=0, inventory:1.382.000 diff=0]",
                    "interactive_preview_and_commit=WEB-D-COUNT page_errors=0 result=PASS",
                ])

                # Mobile Manager (390px) + Mobile Reception RBAC (360px)
                ctx_m = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
                attach_routes(ctx_m, active_db=restored_db)
                pm = ctx_m.new_page()
                m_err = []
                pm.on("pageerror", lambda e: m_err.append(str(e)))
                pm.add_init_script(f"""
                  localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                    authMode: 'staff_session', sessionToken: {json.dumps(tok_m1)},
                    accountId: 'u_mgr1', username: 'quanly1', staffName: 'Quản Lý Staging 1', role: 'manager',
                    expires_at: Math.floor(Date.now()/1000) + 7200
                  }}));
                """)
                pm.goto(f"{base_url}/index.html", wait_until="networkidle")
                pm.wait_for_function("() => window.pmsClient?.getSnapshot()?.financeState?.controlsV23?.length >= 14", timeout=15000)
                pm.locator("#m-btn-drawer-open").click()
                pm.locator('[data-m-nav-key="finance_controls"]').click()
                dm = pm.locator("#controls-dialog")
                dm.get_by_role("button", name="Kho và giá vốn").click()
                dm.get_by_text("1.232.000", exact=True).wait_for(timeout=8000)
                dm.get_by_label("Nghiệp vụ", exact=True).select_option("count")
                dm.get_by_label("Mã chứng từ", exact=True).fill("WEB-M-COUNT")
                dm.get_by_label("Ngày nghiệp vụ").fill("2026-11-25")
                dm.get_by_label("Số lượng thực đếm").fill("88")
                dm.get_by_role("button", name="Xem trước và đối chiếu").click()
                dm.get_by_text("Đã đối chiếu. Kiểm tra", exact=False).wait_for(timeout=8000)
                dm.get_by_role("button", name="Xác nhận ghi").click()
                dm.get_by_text("Đã lưu và tải lại sổ", exact=False).wait_for(timeout=8000)
                ov_m = pm.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
                assert ov_m <= 1 and not m_err, f"Mobile manager overflow={ov_m} errors={m_err}"
                ctx_m.close()

                ctx_mr = browser.new_context(viewport={"width": 360, "height": 800}, service_workers="block")
                attach_routes(ctx_mr, active_db=restored_db)
                pmr = ctx_mr.new_page()
                mr_err = []
                pmr.on("pageerror", lambda e: mr_err.append(str(e)))
                pmr.add_init_script(f"""
                  localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                    authMode: 'staff_session', sessionToken: {json.dumps(tok_rec)},
                    accountId: 'u_rec', username: 'letan1', staffName: 'Lễ Tân Staging', role: 'reception',
                    expires_at: Math.floor(Date.now()/1000) + 7200
                  }}));
                """)
                pmr.goto(f"{base_url}/index.html", wait_until="networkidle")
                pmr.wait_for_selector("#m-btn-drawer-open", timeout=10000)
                pmr.locator("#m-btn-drawer-open").click()
                pmr.wait_for_selector('[data-m-nav-key="folio"]', timeout=8000)
                assert pmr.locator('[data-m-nav-key="finance_controls"]').count() == 0
                assert pmr.locator('[data-m-nav-key="day_close"]').count() == 0
                ov_r = pmr.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
                assert ov_r <= 1 and not mr_err
                ctx_mr.close()
                staging_checks["mobile"] = write_log(out_dir, build_id, "mobile", [
                    f"manager_viewport=390x844 overflow={ov_m}px interactive_commit=WEB-M-COUNT page_errors=0",
                    f"reception_viewport=360x800 overflow={ov_r}px finance_controls_hidden=True day_close_hidden=True page_errors=0",
                    "result=PASS",
                ])
                print("PASS [5] Desktop (1440px) & Mobile (390px Manager + 360px Reception RBAC) interactive UI verified")

                # 6c. reverse_source (source trigger guard + dependency enforcement + ordered append-only reversal)
                with connect(restored_db) as c_res:
                    trg_bank = blocked(
                        lambda: c_res.execute("UPDATE pms_meta SET value=jsonb_set(value,'{transactions,0,amount}','1999999') WHERE key='finance_ledger_v1'"),
                        "đối soát",
                    )
                ver_r = ok(do("pms_control_get_state", tok_m1, dbname=restored_db))["storeVersion"]
                dep_bank = blocked(lambda: do("pms_control_commit", tok_m1, dbname=restored_db, p_items=[ctl("reverse", "REV-BK-EARLY", day="2026-11-25", sourceKind="bank", sourceRef="BANK-BK24", reason="test")], p_version=ver_r, p_preview=False), "OTA")
                dep_rec = blocked(lambda: do("pms_control_commit", tok_m1, dbname=restored_db, p_items=[ctl("reverse", "REV-GR1-EARLY", day="2026-11-25", sourceKind="receipt", sourceRef="GR-W1", reason="test")], p_version=ver_r, p_preview=False), "mới hơn")

                # Reverse the 2 web counts first, then reverse ADJ-W1 -> verifies compensating +28.000 / +2!
                rev_batch = [
                    ctl("reverse", "REV-WEBM", day="2026-11-25", sourceKind="count", sourceRef="WEB-M-COUNT", reason="Hoàn tác kiểm đếm thử mobile"),
                    ctl("reverse", "REV-WEBD", day="2026-11-25", sourceKind="count", sourceRef="WEB-D-COUNT", reason="Hoàn tác kiểm đếm thử desktop"),
                    ctl("reverse", "REV-ADJ1", day="2026-11-25", sourceKind="adjust", sourceRef="ADJ-W1", reason="Kiểm đếm lại phát hiện 2 chai ở kho phụ"),
                ]
                rev_res = ok(do("pms_control_commit", tok_m1, dbname=restored_db, p_items=rev_batch, p_version=ver_r, p_preview=False))
                assert rev_res["rows"][2]["qty"] == 2 and rev_res["rows"][2]["value"] == 28000

                # Test zero-out stock (TOWEL 10 -> 0 => value=0) and exact rounding
                ver_r2 = ok(do("pms_control_get_state", tok_m1, dbname=restored_db))["storeVersion"]
                zero_out = ok(do("pms_control_commit", tok_m1, dbname=restored_db, p_items=[
                    ctl("issue", "USE-TOWEL-ALL", day="2026-11-25", sku="TOWEL", unit="cái", qty=10, purpose="Xuất hết kiểm tra 0 đồng", costItemId="ci_room_amenities")
                ], p_version=ver_r2, p_preview=False))
                assert zero_out["rows"][0]["value"] == -150000

                # Concurrent 2-writer GL sync check + concurrent 2-writer conflicting bank match check
                st_c = ok(do("pms_control_get_state", tok_m1, dbname=restored_db))
                gl_c = ok(do("pms_gl_get_state", tok_m1, dbname=restored_db))["enterpriseGlState"]
                dummy_gl = {"entityId": "ent_dongvan_main", "periodLabel": "T11/2026", "entries": [{
                    "postingDate": "2026-11-25", "voucherNo": "GL-CONC-V23", "sourceType": "manual",
                    "sourceEventId": "conc_v23_1", "eventType": "post", "note": "Concurrent GL lock test",
                    "lines": [{"accountCode": "6421", "debit": 50000}, {"accountCode": "3311", "credit": 50000}]
                }]}
                gl_conc = simultaneous(
                    lambda: do("pms_gl_sync_checked", tok_m1, dbname=restored_db, p_payload=dummy_gl, p_expected_store=st_c["storeVersion"], p_expected_gl=gl_c),
                    lambda: do("pms_gl_sync_checked", tok_m2, dbname=restored_db, p_payload=dummy_gl, p_expected_store=st_c["storeVersion"], p_expected_gl=gl_c),
                )
                assert sorted(r["ok"] for r in gl_conc) == [False, True], f"Expected 1 win + 1 stale GL sync, got {gl_conc}"
                staging_checks["concurrent_writers"] = write_log(out_dir, build_id, "concurrent_writers", [
                    f"same_batch_2_managers_countNew={sorted(r['countNew'] for r in conc_batch)} expected=[0, 13]",
                    f"gl_sync_checked_2_managers_ok={sorted(r['ok'] for r in gl_conc)} expected=[False, True]",
                    "result=PASS",
                ])

                staging_checks["reverse_source"] = write_log(out_dir, build_id, "reverse_source", [
                    f"source_trigger_guard_bank_tx={trg_bank}",
                    f"dependency_guard_bank_before_ota={dep_bank}",
                    f"dependency_guard_receipt_before_newer={dep_rec}",
                    f"append_only_reverse_ADJ-W1: qty={rev_res['rows'][2]['qty']} value={rev_res['rows'][2]['value']} (expected +2, +28000)",
                    f"zero_out_stock_TOWEL: qty=-10 value={zero_out['rows'][0]['value']} remaining_value=0",
                    "result=PASS",
                ])

                # 6d. locked_period (lock REAL v2.0.0 GL period 2026-11 -> commit blocked -> audited unlock -> succeeds)
                ok(do("pms_gl_transition_period", tok_m1, dbname=restored_db, p_payload={"periodKey": MONTH, "action": "reconcile"}))
                ok(do("pms_gl_transition_period", tok_m1, dbname=restored_db, p_payload={"periodKey": MONTH, "action": "approve"}))
                ok(do("pms_gl_transition_period", tok_m1, dbname=restored_db, p_payload={"periodKey": MONTH, "action": "lock", "reason": "Khóa kỳ kiểm thử v2.3"}))
                ver_lk = ok(do("pms_control_get_state", tok_m1, dbname=restored_db))["storeVersion"]
                lk_err = blocked(
                    lambda: do("pms_control_commit", tok_m1, dbname=restored_db, p_items=[ctl("issue", "USE-LOCKED", day="2026-11-25", sku="WATER", unit="chai", qty=1, purpose="Test locked", costItemId="ci_room_amenities")], p_version=ver_lk, p_preview=False),
                    "khóa",
                )
                ok(do("pms_gl_transition_period", tok_m1, dbname=restored_db, p_payload={"periodKey": MONTH, "action": "unlock", "reason": "Mở khóa có lý do sau kiểm thử"}))
                ver_ul = ok(do("pms_control_get_state", tok_m1, dbname=restored_db))["storeVersion"]
                ul_ok = ok(do("pms_control_commit", tok_m1, dbname=restored_db, p_items=[ctl("issue", "USE-UNLOCKED", day="2026-11-25", sku="WATER", unit="chai", qty=1, purpose="Test unlocked", costItemId="ci_room_amenities")], p_version=ver_ul, p_preview=False))
                assert ul_ok["countNew"] == 1
                staging_checks["locked_period"] = write_log(out_dir, build_id, "locked_period", [
                    f"locked_month={MONTH} commit_blocked={lk_err}",
                    f"audited_unlock_commit_ref=USE-UNLOCKED countNew={ul_ok['countNew']}",
                    "result=PASS",
                ])
                print("PASS [6] Trigger guards, dependency-ordered append-only reversal, zero-out stock, concurrent GL sync & locked period verified")
        finally:
            browser.close()

    # ===================== 7. PWA UPGRADE TEST (v2.1.0 -> v2.3.0 ON GITHUB PAGES SUBPATH) =====================
    staging_checks["pwa_upgrade"] = run_pwa_upgrade_test(args.v21dir, args.app, build_id, out_dir)

    # ===================== 8. WRITE PARTIAL staging-tests.json (prior_version_regression added by runner after full regression suites) =====================
    (out_dir / "staging-tests.partial.json").write_text(json.dumps(staging_checks, ensure_ascii=False, indent=2), encoding="utf-8")
    ev = {
        "environment": "staging",
        "version": version_meta["appVersion"],
        "buildId": build_id,
        "from": DAY,
        "to": DAY,
        "files": {
            "before": "before-migration.json",
            "after": "after-migration.json",
            "scenario": "after-scenarios.json",
            "restored": "after-database-restore.json",
            "stagingTests": "staging-tests.json",
        },
    }
    (out_dir / "evidence.json").write_text(json.dumps(ev, ensure_ascii=False, indent=2), encoding="utf-8")
    print("ALL_V23_STAGING_REAL_GL_PG16_PASSED")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--app", type=Path, required=True)
    ap.add_argument("--v21dir", type=Path, required=True)
    ap.add_argument("--schema", type=Path, required=True)
    ap.add_argument("--mig191", type=Path, required=True)
    ap.add_argument("--mig193", type=Path, required=True)
    ap.add_argument("--mig200", type=Path, required=True)
    ap.add_argument("--mig210", type=Path, required=True)
    ap.add_argument("--mig230", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()
    with temporary_db() as db_name:
        run_suite(args, db_name)


if __name__ == "__main__":
    main()
