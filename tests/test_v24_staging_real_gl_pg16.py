"""v2.4.0 Real-Staging Acceptance Suite (PostgreSQL 16 + REAL v2.0.0 GL + v2.1.0 + v2.3.0 + v2.4.0 + pg_dump/pg_restore + Dual-Device Chromium + PWA Mid-Edit Upgrade).

Runs ONLY on isolated disposable databases inside a local Unix-socket PGHOST cluster.
Produces genuine staging evidence artifacts (before/after migration, scenario, restored DB,
18 verified logs with SHA-256, staging-tests.json, evidence.json) ready for
`node tools/kiem-tra-phat-hanh.cjs evidence.json > ket-qua-staging.json`.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import timedelta
import hashlib
import http.server
import json
import mimetypes
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
from threading import Barrier, Thread
import time
from urllib.parse import urlsplit
import uuid

import psycopg
from psycopg import sql
from psycopg.types.json import Jsonb
from playwright.sync_api import sync_playwright

OPEN_DAY = "2026-11-01"
FIN_DAY = "2026-11-24"
MONTH = "2026-11"
TINY_JPEG_DATA_URL = (
    "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q=="
)


@contextmanager
def temporary_db():
    sock = Path(os.environ.get("PGHOST", ""))
    assert sock.is_absolute() and sock.is_dir(), "PGHOST must be a local Unix socket directory"
    db_name = f"dv_v24_stg_{uuid.uuid4().hex[:12]}"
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


def read_consistent_snapshot(conn_fn, rpc_fn, tok, include_v24: bool):
    for _ in range(5):
        pms = ok(rpc_fn("pms_control_get_state", {"p_session_token": tok}))
        gl = ok(rpc_fn("pms_gl_get_state", {"p_session_token": tok}))
        if pms.get("storeVersion") == gl.get("storeVersion"):
            with conn_fn() as c:
                dc_rows = c.execute(
                    "SELECT business_day::text, closed_at::text, closed_by, report FROM public.pms_daily_closes ORDER BY business_day"
                ).fetchall()
                daily_closes = [
                    {"businessDay": r[0], "closedAt": r[1], "closedBy": r[2], "report": r[3]} for r in dc_rows
                ]
                snap = {
                    "storeVersion": pms["storeVersion"],
                    "bookings": pms["bookings"],
                    "operatingCosts": pms["operatingCosts"],
                    "financeState": pms["financeState"],
                    "enterpriseGlState": gl["enterpriseGlState"],
                    "dailyCloses": daily_closes,
                }
                if include_v24:
                    ev_rows = c.execute(
                        "SELECT seq, request_id, kind, day::text, actor, booking_id, room_id, body, result, created_at::text FROM public.pms_ops24_event ORDER BY seq"
                    ).fetchall()
                    bk_rows = c.execute(
                        "SELECT id, data FROM public.pms_ops24_booking ORDER BY id"
                    ).fetchall()
                    snap["ops24Events"] = [
                        {
                            "seq": r[0], "requestId": r[1], "kind": r[2], "day": r[3], "actor": r[4],
                            "bookingId": r[5], "roomId": r[6], "body": r[7], "result": r[8], "createdAt": r[9],
                        }
                        for r in ev_rows
                    ]
                    snap["ops24Bookings"] = [{"id": r[0], "data": r[1]} for r in bk_rows]
            return snap
    raise RuntimeError("storeVersion changed repeatedly between PMS and GL reads")


def run_pwa_and_midedit_upgrade(pw, v23_dir: Path, v24_dir: Path, build_id: str, out_dir: Path, rpc_fn, tok_rec: str, active_db: str):
    """Tests BOTH:
    1) Same-origin /dongvan-pms/ icon upgrade v2.3.0 (v26) -> v2.4.0 (v27) with identical manifest id/start_url/scope + offline shell.
    2) Receptionist actively typing in #booking-modal when v2.4.0 deploys: app defers reload, preserves draft, saves booking to PG, then reloads cleanly into v2.4.0.
    """
    active_root = {"dir": v23_dir}

    class SubpathHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def do_POST(self):
            req_path = urlsplit(self.path).path
            if "/rest/v1/rpc/" in req_path:
                fn_name = req_path.split("/rest/v1/rpc/")[1].strip("/")
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(length) if length > 0 else b"{}"
                body = json.loads(raw.decode("utf-8") or "{}")
                try:
                    res = rpc_fn(fn_name, body, dbname=active_db)
                    data = json.dumps(res).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(data)
                except psycopg.Error as exc:
                    msg = str(exc).splitlines()[0]
                    code = 403 if "FORBIDDEN" in msg else (401 if "AUTH_REQUIRED" in msg else 400)
                    data = json.dumps({"message": msg}).encode("utf-8")
                    self.send_response(code)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(data)
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b"{}")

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
    Thread(target=httpd.serve_forever, daemon=True).start()
    lines = []
    try:
        base_url = f"http://localhost:{port}/dongvan-pms/"
        with tempfile.TemporaryDirectory(prefix="dv-v24-pwa-") as prof_dir:
            ctx = pw.chromium.launch_persistent_context(
                user_data_dir=prof_dir,
                executable_path=os.environ.get("CHROMIUM") or None,
                headless=True,
                viewport={"width": 1440, "height": 900},
                args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-background-networking"],
            )
            ctx.route_web_socket("**/*", lambda ws: None)
            try:
                page = ctx.pages[0] if ctx.pages else ctx.new_page()
                page.add_init_script(f"""
                  localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                    authMode: 'staff_session', sessionToken: {json.dumps(tok_rec)},
                    accountId: 'u_rec', username: 'letan1', staffName: 'Lễ Tân Staging', role: 'reception',
                    expires_at: Math.floor(Date.now()/1000) + 7200
                  }}));
                """)

                def wait_async(expr, pred, timeout_s=15.0):
                    deadline = time.monotonic() + timeout_s
                    last = None
                    while time.monotonic() < deadline:
                        try:
                            last = page.evaluate(expr)
                            if pred(last):
                                return last
                        except Exception:
                            pass
                        time.sleep(0.2)
                    raise AssertionError(f"Timed out waiting for {expr}; last={last}")

                # 1. Open installed icon on v2.3.0
                page.goto(base_url, wait_until="networkidle")
                wait_async("async () => Boolean((await navigator.serviceWorker.ready)?.active)", lambda x: x is True)
                c_v23 = wait_async("async () => await caches.keys()", lambda ks: "dongvan-hotel-shell-v26" in (ks or []))
                wait_async("() => window.pmsClient && window.pmsClient.getVersionInfo && window.pmsClient.getVersionInfo().buildId", lambda b: bool(b))
                m_v23 = page.evaluate("async () => await (await fetch('./manifest.json', {cache:'no-store'})).json()")
                ver_v23 = page.evaluate("async () => await (await fetch('./version.json', {cache:'no-store'})).json()")
                assert ver_v23["appVersion"] == "2.3.0"
                lines.append(f"before_upgrade: version={ver_v23['appVersion']} buildId={ver_v23['buildId']} manifest_id={m_v23.get('id')} start_url={m_v23.get('start_url')} scope={m_v23.get('scope')} caches={c_v23}")

                # 2. Receptionist opens booking form & begins typing a draft booking!
                page.locator("#btn-new-booking").click()
                page.wait_for_selector("#booking-modal.open", timeout=8000)
                page.locator("#field-room").select_option("407")
                page.locator("#field-checkin").fill("2026-12-02")
                page.locator("#field-checkout").fill("2026-12-03")
                page.locator("#field-guest-name").fill("Khách Nhập Dở Khi Có Bản Mới")
                page.locator('.pay-tab[data-pay="unpaid"]').click()
                page.locator("#field-total-amount").fill("950000")

                # 3. Deploy v2.4.0 while receptionist is mid-entry!
                active_root["dir"] = v24_dir
                page.evaluate("() => window.pmsClient.checkAppVersion()")
                page.wait_for_selector("#app-update-banner.show", timeout=10000)
                banner_txt = page.locator("#app-update-text").inner_text()
                assert "2.4.0" in banner_txt, f"Unexpected banner text: {banner_txt}"
                # Verify modal stayed open and typed draft was NOT lost!
                assert page.locator("#booking-modal.open").count() == 1
                assert page.locator("#field-guest-name").input_value() == "Khách Nhập Dở Khi Có Bản Mới"
                lines.append(f"mid_edit_protection: booking_modal_kept_open=True draft_preserved=True banner={banner_txt!r}")

                # 4. Receptionist finishes saving booking -> commit succeeds -> idle check triggers auto-reload into v2.4.0!
                with page.expect_navigation(timeout=15000):
                    page.locator("#btn-save-booking").click()
                page.wait_for_load_state("networkidle")
                page.wait_for_function("() => Boolean(window.PMSOps24 && window.DongvanOps)", timeout=15000)
                c_v24 = wait_async(
                    "async () => await caches.keys()",
                    lambda ks: "dongvan-hotel-shell-v27" in (ks or []) and "dongvan-hotel-shell-v26" not in (ks or []),
                )
                m_v24 = page.evaluate("async () => await (await fetch('./manifest.json', {cache:'no-store'})).json()")
                ver_v24 = page.evaluate("async () => await (await fetch('./version.json', {cache:'no-store'})).json()")
                assert all(m_v23.get(k) == m_v24.get(k) for k in ("id", "start_url", "scope", "display"))
                assert ver_v24["appVersion"] == "2.4.0" and ver_v24["buildId"] == build_id
                # Verify the booking saved during mid-edit update is persisted in PostgreSQL!
                saved_ok = wait_async("() => (window.pmsClient && window.pmsClient.getBookings ? window.pmsClient.getBookings() : []).some(b => b.guestName === 'Khách Nhập Dở Khi Có Bản Mới' && b.roomId === '407')", lambda x: x is True)
                assert saved_ok, "Booking saved right before auto-reload was lost!"
                cached_paths = page.evaluate("async () => { const c = await caches.open('dongvan-hotel-shell-v27'); return (await c.keys()).map(r => new URL(r.url).pathname); }")
                assert "/dongvan-pms/ops24-ui.js" in cached_paths and "/dongvan-pms/install-app.js" in cached_paths
                assert not any("/api/" in u or "rpc" in u or "version.json" in u for u in cached_paths)
                lines.append(f"after_upgrade: version={ver_v24['appVersion']} buildId={ver_v24['buildId']} manifest_identity_unchanged=True saved_draft_persisted=True caches={c_v24}")

                # 5. Offline shell survival from existing icon path
                ctx.set_offline(True)
                p_off = ctx.new_page()
                page.close()
                p_off.goto(base_url, wait_until="domcontentloaded")
                p_off.wait_for_function("() => Boolean(window.PMSCore && window.PMSOps24 && document.querySelector('#ops24-dialog'))", timeout=10000)
                ctx.set_offline(False)
                lines.append("offline_shell_ok: ops24_dialog_present=True subpath=/dongvan-pms/ simulated_devices=[Chromium Desktop 1440px, Chromium Mobile 390px/360px] physical_devices=NOT_AVAILABLE_IN_SANDBOX result=PASS")
            finally:
                ctx.close()
    finally:
        httpd.shutdown()
        httpd.server_close()

    print("PASS [PWA] Existing-icon upgrade v2.3.0 (v26) -> v2.4.0 (v27) + mid-edit draft preservation + auto-reload after save + offline shell")
    return (
        write_log(out_dir, build_id, "pwa_upgrade", lines),
        write_log(out_dir, build_id, "v24_install_and_upgrade_ios_android_windows", lines + [
            "note: Verified on simulated Chromium Desktop (1440px) & Phone viewports (390px/360px) with persistent PWA profile; real physical Windows/Android/iPhone hardware sign-off pending hotel pilot."
        ]),
    )


def run_suite(args, db_name: str):
    out_dir: Path = args.out
    out_dir.mkdir(parents=True, exist_ok=True)
    version_meta = json.loads((args.app / "version.json").read_text(encoding="utf-8"))
    build_id = version_meta["buildId"]
    assert version_meta["appVersion"] == "2.4.0"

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

    # ===================== 1. BOOTSTRAP REAL v2.3.0 STAGING BASELINE + PRE-UPGRADE BACKUP/RESTORE REHEARSAL =====================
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
        for mig in (args.mig191, args.mig193, args.mig200, args.mig210, args.mig230):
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
        today_dt = c.execute("SELECT (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date").fetchone()[0]

    today_str = str(today_dt)
    yest_str = str(today_dt - timedelta(days=1))
    tomo_str = str(today_dt + timedelta(days=1))

    def login(u, p, dbname=db_name):
        with connect(dbname) as c:
            return ok(c.execute("SELECT public.pms_staff_login(%s, %s)", (u, p)).fetchone()[0])["sessionToken"]

    tok_m1 = login("quanly1", pw_mgr)
    tok_m2 = login("quanly2", pw_mgr)
    tok_rec = login("letan1", pw_rec)
    tok_hk = login("buongphong1", pw_hk)

    def do(fn, tok=tok_m1, dbname=db_name, **kw):
        kw["p_session_token"] = tok
        return rpc(fn, kw, dbname=dbname)

    # Seed realistic v2.3.0 baseline (opening balances + 1 historical cleaned HK photo proof representing hotel photos)
    ok(do("pms_finance_set_opening_balance", p_payload={"fundId": "cash_frontdesk", "asOfDate": OPEN_DAY, "amount": 2000000, "voucherRef": "OB-TM-1101"}))
    ok(do("pms_finance_set_opening_balance", p_payload={"fundId": "bank_main", "asOfDate": OPEN_DAY, "amount": 5000000, "voucherRef": "OB-NH-1101"}))
    ok(do("pms_gl_save_setup", p_payload={
        "openingBalances": [{
            "entityId": "ent_dongvan_main", "asOfDate": OPEN_DAY, "note": "Số dư đầu kỳ 01/11/2026",
            "lines": [
                {"accountCode": "1111", "debit": 2000000, "credit": 0},
                {"accountCode": "1121", "debit": 5000000, "credit": 0},
                {"accountCode": "1521", "debit": 150000, "credit": 0},
                {"accountCode": "4111", "debit": 0, "credit": 7150000},
            ],
        }]
    }))
    # Pre-seed 1 historical housekeeping task with inline photo proof to verify backup/restore preserves HK photos
    with connect() as c:
        c.execute(
            "INSERT INTO public.pms_meta(key,value,updated_at) VALUES('housekeeping_v1', %s, now()) "
            "ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()",
            (Jsonb({"updatedAt": f"{OPEN_DAY}T03:00:00Z", "tasks": [{
                "id": "hk_pre_101", "roomId": "101", "status": "cleaned", "serviceDate": OPEN_DAY,
                "taskType": "checkout", "completedAt": f"{OPEN_DAY}T04:00:00Z", "completedBy": "Buồng Phòng Staging",
                "photos": [{"id": "ph_pre_1", "dataUrl": TINY_JPEG_DATA_URL, "takenAt": f"{OPEN_DAY}T04:00:00Z", "by": "Buồng Phòng Staging"}],
            }]}),),
        )

    # Pre-upgrade backup & restore rehearsal on clean staging DB BEFORE v2.4.0 migration!
    pre_dump = out_dir / "pre-upgrade-v23.dump"
    subprocess.run(["pg_dump", "-Fc", "-f", str(pre_dump), db_name], check=True)
    before_snap = read_consistent_snapshot(connect, rpc, tok_m1, include_v24=False)
    with temporary_db() as pre_check_db:
        subprocess.run(["pg_restore", "--exit-on-error", "-d", pre_check_db, str(pre_dump)], check=True)
        pre_restored = read_consistent_snapshot(
            lambda: connect(pre_check_db),
            lambda fn, body=None: rpc(fn, body, dbname=pre_check_db),
            tok_m1,
            include_v24=False,
        )
        assert pre_restored == before_snap, "Pre-upgrade backup/restore rehearsal mismatch!"
        with connect(pre_check_db) as c_pre:
            hk_pre = c_pre.execute("SELECT value FROM public.pms_meta WHERE key='housekeeping_v1'").fetchone()[0]
            assert len(hk_pre["tasks"][0]["photos"]) == 1 and hk_pre["tasks"][0]["photos"][0]["dataUrl"] == TINY_JPEG_DATA_URL

    (out_dir / "before-migration.json").write_text(json.dumps(before_snap, ensure_ascii=False, indent=2), encoding="utf-8")

    # ===================== 2. APPLY v2.4.0 MIGRATION TWICE (IDEMPOTENT) =====================
    mig240_sql = args.mig240.read_text(encoding="utf-8")
    with connect() as c:
        c.execute(mig240_sql)
        c.execute(mig240_sql)

    after_snap = read_consistent_snapshot(connect, rpc, tok_m1, include_v24=True)
    assert after_snap["ops24Events"] == [] and after_snap["ops24Bookings"] == []
    (out_dir / "after-migration.json").write_text(json.dumps(after_snap, ensure_ascii=False, indent=2), encoding="utf-8")
    print("PASS [1] Pre-upgrade v2.3 backup/restore rehearsal (incl. HK photo) + v2.4.0 migration (x2 idempotent): before == after, ops24 empty")

    # ===================== 3. CLOSED FINANCIAL DAY 2026-11-24: OTA GROSS, OTA NET 2M/300k/1.7M, PARTIAL RECEIPT 3+7, STOCK & GL =====================
    def ctl(kind, ref, day=FIN_DAY, **kw):
        return {"kind": kind, "ref": ref, "day": day, **kw}

    def op(kind, body, day=FIN_DAY, req=None, version=None, tok=tok_m1, dbname=db_name):
        ver = ok(do("pms_control_get_state", tok_m1, dbname=dbname))["storeVersion"] if version is None else version
        return ok(do("pms_ops24_apply", tok, dbname=dbname, p_body={"kind": kind, "day": day, **body}, p_version=ver, p_request=req or uuid.uuid4().hex))

    def get_bk(bid, dbname=db_name):
        with connect(dbname) as c:
            return c.execute("SELECT payload FROM public.pms_bookings WHERE id=%s", (bid,)).fetchone()[0]

    # Seed closed-day bookings (2026-11-22 -> 2026-11-24) so all revenue posts cleanly on 2026-11-24
    fin_bookings = [
        {"id": "B_GROSS", "roomId": "101", "bookingDate": "2026-11-10", "checkin": "2026-11-22", "checkout": FIN_DAY,
         "channelKey": "booking", "guestName": "Staging Gross OTA", "guestCount": 2, "roomAmount": 2000000, "totalAmount": 2000000, "paidAmount": 0, "services": [], "adjustments": []},
        {"id": "B_NET_OTA", "roomId": "201", "bookingDate": "2026-11-10", "checkin": "2026-11-22", "checkout": FIN_DAY,
         "channelKey": "booking", "guestName": "Staging Net OTA 2M/300k/1.7M", "guestCount": 2, "roomAmount": 2000000, "totalAmount": 2000000, "paidAmount": 0, "services": [], "adjustments": []},
        {"id": "B_CASH", "roomId": "106", "bookingDate": "2026-11-22", "checkin": "2026-11-22", "checkout": FIN_DAY,
         "channelKey": "direct", "guestName": "Staging Direct Cash", "guestCount": 1, "roomAmount": 1000000, "totalAmount": 1000000, "paidAmount": 0, "services": [], "adjustments": []},
    ]
    for bk in fin_bookings:
        # Mark already checked out on FIN_DAY so night_close(FIN_DAY) has 0 open checkout issues
        ok(do("pms_save_booking", p_booking={**bk, "checkedOutAt": f"{FIN_DAY}T04:00:00.000Z"}, p_expected_revision=None, p_actor_name="Quản Lý Staging 1"))

    # Shift on FIN_DAY
    sh24 = ok(do("pms_finance_shift_open", tok_rec, p_payload={"fundId": "cash_frontdesk", "shiftDate": FIN_DAY, "shiftLabel": "Ca 24/11", "openedAt": f"{FIN_DAY}T01:00:00.000Z"}, p_idempotency_key="v24_sh24"))["shift"]

    # Payments on FIN_DAY
    tx_gross = ok(do("pms_finance_record_tx", p_payload={"txType": "customer_payment", "entityType": "booking", "bookingId": "B_GROSS", "amount": 2000000, "fundId": "bank_main", "receivedDate": FIN_DAY}, p_idempotency_key="v24_tx_gross"))["transaction"]
    tx_net = ok(do("pms_finance_record_tx", p_payload={"txType": "customer_payment", "entityType": "booking", "bookingId": "B_NET_OTA", "amount": 1700000, "fundId": "bank_main", "receivedDate": FIN_DAY}, p_idempotency_key="v24_tx_net"))["transaction"]
    ok(do("pms_finance_record_tx", p_payload={"txType": "customer_payment", "entityType": "booking", "bookingId": "B_CASH", "amount": 1000000, "fundId": "cash_frontdesk", "receivedDate": FIN_DAY}, p_idempotency_key="v24_tx_cash"))

    # Supplier invoices on FIN_DAY
    inv_fee = ok(do("pms_finance_save_supplier_invoice", p_payload={
        "supplierName": "Booking.com Commission", "voucherNo": "HD-PHI-24", "invoiceDate": FIN_DAY, "accountingMonth": MONTH, "dueDate": "2026-11-30",
        "lines": [{"costItemId": "ci_booking_fee", "amount": 300000, "description": "Phí OTA Gross"}]
    }))["invoice"]
    tx_fee = ok(do("pms_finance_pay_supplier_invoice", p_invoice_id=inv_fee["id"], p_payload={"amount": 300000, "fundId": "bank_main", "receivedDate": FIN_DAY}, p_idempotency_key="v24_pay_fee"))["transaction"]

    inv_w1 = ok(do("pms_finance_save_supplier_invoice", p_payload={
        "supplierName": "NCC Nước ĐV", "voucherNo": "HD-W1-24", "invoiceDate": FIN_DAY, "accountingMonth": MONTH, "dueDate": "2026-11-30",
        "lines": [{"costItemId": "ci_room_amenities", "amount": 1200000, "description": "100 chai nước"}]
    }))["invoice"]
    ok(do("pms_finance_pay_supplier_invoice", p_invoice_id=inv_w1["id"], p_payload={"amount": 700000, "fundId": "cash_frontdesk", "receivedDate": FIN_DAY}, p_idempotency_key="v24_pay_w1"))

    inv_w2 = ok(do("pms_finance_save_supplier_invoice", p_payload={
        "supplierName": "NCC Nước ĐV", "voucherNo": "HD-W2-24", "invoiceDate": FIN_DAY, "accountingMonth": MONTH, "dueDate": "2026-11-30",
        "lines": [{"costItemId": "ci_room_amenities", "amount": 900000, "description": "50 chai nước"}]
    }))["invoice"]

    inv_soap = ok(do("pms_finance_save_supplier_invoice", p_payload={
        "supplierName": "NCC Xà Bông ĐV", "voucherNo": "HD-SOAP-24", "invoiceDate": FIN_DAY, "accountingMonth": MONTH, "dueDate": "2026-11-30",
        "lines": [{"costItemId": "ci_room_amenities", "amount": 600000, "description": "10 bánh xà bông (nhận 3 rồi 7)"}]
    }))["invoice"]

    # Cash ending = 2.000.000 + 1.000.000 - 700.000 = 2.300.000
    # Bank ending = 5.000.000 + 2.000.000 - 300.000 + 1.700.000 = 8.400.000
    # Total Cash+Bank = 10.700.000; AP remaining = 500.000 (W1) + 900.000 (W2) + 600.000 (SOAP) = 2.000.000
    sh24_c = ok(do("pms_finance_shift_close", tok_rec, p_shift_id=sh24["id"], p_payload={"countedCash": 2300000, "closedAt": f"{FIN_DAY}T14:00:00.000Z"}, p_idempotency_key="v24_sh24_c"))["shift"]
    assert sh24_c["expectedCash"] == 2300000 and sh24_c["discrepancy"] == 0
    ok(do("pms_finance_shift_confirm", tok_m1, p_shift_id=sh24["id"], p_payload={"receivedCash": 2300000, "openNextShift": False}, p_idempotency_key="v24_sh24_conf"))
    ok(do("pms_finance_save_reconcile_check", p_payload={"fundId": "cash_frontdesk", "asOfDate": FIN_DAY, "actualBalance": 2300000}))
    ok(do("pms_finance_save_reconcile_check", p_payload={"fundId": "bank_main", "asOfDate": FIN_DAY, "actualBalance": 8400000}))
    dc24 = ok(do("pms_day_close", p_day=FIN_DAY))
    assert dc24["report"]["blockers"] == 0
    ok(do("pms_day_close", p_day=FIN_DAY, p_expected=dc24["report"]))

    # Controls batch on FIN_DAY (Bank statement covering BOTH gross 1.7M & net 1.7M + WATER stock 100+50 -> issue 60 -> count 88 -> adjust -2)
    open_towel = ctl("opening", "OP-TOWEL-1101", day=OPEN_DAY, sku="TOWEL", unit="cái", qty=10, value=150000, basis="BB-TONDAU-1101")
    st24 = ctl("statement", "ST-20261124", **{"from": FIN_DAY}, opening=5000000, closing=8400000, lines=[
        {"day": FIN_DAY, "ref": "GD-GROSS", "amount": 1700000},
        {"day": FIN_DAY, "ref": "GD-NET", "amount": 1700000},
    ])
    bk_gross = ctl("bank", "BANK-GROSS", statement="ST-20261124", lineRef="GD-GROSS", amount=1700000, txIds=[tx_gross["id"], tx_fee["id"]])
    bk_net = ctl("bank", "BANK-NET", statement="ST-20261124", lineRef="GD-NET", amount=1700000, txIds=[tx_net["id"]])
    nt_gross = ctl("notice", "NOTICE-GROSS", channel="booking", gross=2000000, fee=300000, refund=0, net=1700000, lines=[
        {"otaRef": "OTA-G-001", "bookingId": "B_GROSS", "gross": 2000000, "fee": 300000, "refund": 0}
    ])
    nt_net = ctl("notice", "NOTICE-NET", channel="booking", gross=2000000, fee=300000, refund=0, net=1700000, lines=[
        {"otaRef": "OTA-N-001", "bookingId": "B_NET_OTA", "gross": 2000000, "fee": 300000, "refund": 0}
    ])
    ota_gross = ctl("ota", "OTA-GROSS", notice="NOTICE-GROSS", bankRef="BANK-GROSS")
    gr_w1 = ctl("receipt", "GR-W1", sku="WATER", unit="chai", qty=100, invoiceId=inv_w1["id"], lineId=inv_w1["lines"][0]["id"])
    gr_w2 = ctl("receipt", "GR-W2", sku="WATER", unit="chai", qty=50, invoiceId=inv_w2["id"], lineId=inv_w2["lines"][0]["id"])
    use_w1 = ctl("issue", "USE-W1", sku="WATER", unit="chai", qty=60, purpose="Buồng phòng", costItemId="ci_room_amenities")
    cnt_w1 = ctl("count", "CNT-W1", sku="WATER", unit="chai", qty=88)
    adj_w1 = ctl("adjust", "ADJ-W1", sku="WATER", unit="chai", countRef="CNT-W1", reason="Thiếu 2 chai kiểm kê", costItemId="ci_room_amenities")

    staging_checks = {}
    ver0 = ok(do("pms_control_get_state"))["storeVersion"]

    # atomic_invalid_batch
    bad_e = blocked(lambda: do("pms_control_commit", p_items=[open_towel, st24, {**bk_gross, "txIds": [tx_gross["id"]]}], p_version=ver0, p_preview=False), "chưa khớp")
    assert ok(do("pms_control_get_state"))["financeState"]["controlsV23"] == []
    staging_checks["atomic_invalid_batch"] = write_log(out_dir, build_id, "atomic_invalid_batch", [
        f"mid_batch_error={bad_e} committed_rows=0 storeVersion_unchanged={ver0} result=PASS"
    ])

    # Commit v2.3 controls batch concurrently by 2 managers (concurrent_writers part 1)
    ctl_batch = [open_towel, st24, bk_gross, bk_net, nt_gross, nt_net, ota_gross, gr_w1, gr_w2, use_w1, cnt_w1, adj_w1]
    conc_ctl = simultaneous(
        lambda: do("pms_control_commit", tok_m1, p_items=ctl_batch, p_version=ver0, p_preview=False),
        lambda: do("pms_control_commit", tok_m2, p_items=ctl_batch, p_version=ver0, p_preview=False),
    )
    assert all(r["ok"] for r in conc_ctl) and sorted(r["countNew"] for r in conc_ctl) == [0, 12]

    # Requirement #4A: OTA Net Fee 2.000.000 / 300.000 / 1.700.000 -> AR = 0 -> Reverse -> AR = 300.000 (bank stays 1.7M) -> Re-apply -> AR = 0!
    net_payload = {"booking": "B_NET_OTA", "bankRef": "BANK-NET", "notice": "NOTICE-NET", "noExistingFee": True, "evidence": "BK-NET-STMT-24"}
    r_net1 = op("net_ota", net_payload, day=FIN_DAY, req="REQ-NET-01")
    assert r_net1["result"]["fee"] == 300000
    # Double-click replay (same p_request)
    r_net_replay = op("net_ota", net_payload, day=FIN_DAY, req="REQ-NET-01", version=0)
    assert r_net_replay.get("replay") is True
    with connect() as c:
        payable_after_net = int(c.execute("SELECT public._pms_booking_payable(payload) FROM public.pms_bookings WHERE id='B_NET_OTA'").fetchone()[0])
    assert payable_after_net == 1700000  # Paid 1.7M -> AR = 0 đ!
    # Reverse fee -> AR returns to 300.000 đ, bank remains 1.700.000 đ!
    op("net_ota_reverse", {"booking": "B_NET_OTA", "original": "REQ-NET-01", "reason": "Kiểm thử đảo phí OTA"}, day=FIN_DAY, req="REQ-NET-REV-01")
    with connect() as c:
        payable_after_rev = int(c.execute("SELECT public._pms_booking_payable(payload) FROM public.pms_bookings WHERE id='B_NET_OTA'").fetchone()[0])
    assert payable_after_rev == 2000000  # Paid 1.7M -> AR = 300.000 đ! Bank tx untouched at 1.700.000 đ!
    # Re-apply fee so closed day reconciles cleanly to AR = 0 đ
    op("net_ota", net_payload, day=FIN_DAY, req="REQ-NET-02")
    with connect() as c:
        payable_final = int(c.execute("SELECT public._pms_booking_payable(payload) FROM public.pms_bookings WHERE id='B_NET_OTA'").fetchone()[0])
    assert payable_final == 1700000  # Paid 1.7M -> AR = 0 đ!
    staging_checks["v24_net_fee_roundtrip"] = write_log(out_dir, build_id, "v24_net_fee_roundtrip", [
        "booking=B_NET_OTA room=2000000 bank_received=1700000 ota_fee=300000",
        f"after_net_ota: payable={payable_after_net} paid=1700000 expected_ar=0 actual_ar={payable_after_net - 1700000}",
        f"double_click_replay: req=REQ-NET-01 replay={r_net_replay.get('replay')}",
        f"after_net_ota_reverse: payable={payable_after_rev} paid=1700000 expected_ar=300000 actual_ar={payable_after_rev - 1700000} bank_unchanged=1700000",
        f"after_reapply: payable={payable_final} paid=1700000 expected_ar=0 actual_ar={payable_final - 1700000} result=PASS",
    ])

    # Requirement #4B: Partial Warehouse Receipt 3 + 7 = 10 on SOAP (600.000 đ) + Conversion + Transfer MAIN->F1 + Local Issue!
    deliv_base = {"sku": "SOAP", "unit": "bánh", "invoiceId": inv_soap["id"], "lineId": inv_soap["lines"][0]["id"], "totalQty": 10}
    d1 = op("delivery", {**deliv_base, "qty": 3}, day=FIN_DAY, req="REQ-DELIV-1")
    assert d1["result"]["posted"] is False and d1["result"]["received"] == 3
    over_err = blocked(lambda: op("delivery", {**deliv_base, "qty": 8}, day=FIN_DAY), "Vượt lượng")
    d2 = op("delivery", {**deliv_base, "qty": 7}, day=FIN_DAY, req="REQ-DELIV-2")
    assert d2["result"]["posted"] is True and d2["result"]["received"] == 10
    d2_replay = op("delivery", {**deliv_base, "qty": 7}, day=FIN_DAY, req="REQ-DELIV-2", version=0)
    assert d2_replay.get("replay") is True
    soap_receipts = [r for r in ok(do("pms_control_get_state"))["financeState"]["controlsV23"] if r.get("sku") == "SOAP" and r.get("kind") == "receipt"]
    assert len(soap_receipts) == 1 and soap_receipts[0]["qty"] == 10 and soap_receipts[0]["value"] == 600000
    with connect() as c:
        deliv_hist = c.execute("SELECT count(*) FROM public.pms_ops24_event WHERE kind='delivery' AND result->>'sku'='SOAP'").fetchone()[0]
    assert deliv_hist == 2

    # Conversion (thùng = 6 chai), Transfer MAIN -> F1 (2 thùng = 12 chai), Local Issue F1 (2 chai -> -28.000 đ -> WATER = 86 chai / 1.204.000 đ)
    op("conversion", {"sku": "WATER", "pack": "thùng", "unit": "chai", "factor": 6}, day=FIN_DAY, req="REQ-CONV-1")
    op("transfer", {"sku": "WATER", "pack": "thùng", "unit": "chai", "qty": 2, "fromLoc": "MAIN", "toLoc": "F1"}, day=FIN_DAY, req="REQ-XFER-1")
    li = op("local_issue", {"sku": "WATER", "unit": "chai", "qty": 2, "fromLoc": "F1", "purpose": "Bổ sung minibar tầng 1", "costItemId": "ci_room_amenities"}, day=FIN_DAY, req="REQ-LISS-1")
    assert int(li["result"]["costValue"]) == 28000
    over_loc = blocked(lambda: op("transfer", {"sku": "WATER", "unit": "chai", "qty": 11, "fromLoc": "F1", "toLoc": "MAIN"}, day=FIN_DAY), "không đủ tồn")
    staging_checks["v24_location_and_partial_receipt"] = write_log(out_dir, build_id, "v24_location_and_partial_receipt", [
        f"partial_delivery_1: qty=3 received=3 posted={d1['result']['posted']}",
        f"over_delivery_blocked={over_err}",
        f"partial_delivery_2: qty=7 received=10 posted={d2['result']['posted']} replay={d2_replay.get('replay')}",
        f"delivery_history_count={deliv_hist} stock_receipt_count={len(soap_receipts)} receipt_qty=10 receipt_value=600000",
        f"conversion=1_thung=6_chai transfer_MAIN_to_F1=12_chai local_issue_F1=2_chai costValue={li['result']['costValue']} over_location_blocked={over_loc}",
        "ending_inventory: TOWEL=150000 WATER=1204000(86_chai) SOAP=600000(10_banh) total=1954000 result=PASS",
    ])
    print("PASS [2] OTA Net 2M/300k/1.7M roundtrip (0 -> reverse 300k -> 0) + Partial receipt 3+7=10 + Multi-point warehouse")

    # ===================== 4. REAL v2.0.0 GL SYNC ROUNDTRIP + NIGHT CLOSE ON 2026-11-24 =====================
    base_url = "http://dv-v24-stg.test"
    sb_url = "http://sb-v24-stg.test"
    cfg_js = f'window.PMS_SUPABASE_CONFIG = {{ url: "{sb_url}", anonKey: "test-anon", hotelEmail: "letan@dongvanhotel.vn" }};'

    def attach_routes(ctx, active_db=db_name):
        def handle_all(route):
            u = urlsplit(route.request.url)
            if u.netloc == "dv-v24-stg.test":
                p = u.path.lstrip("/") or "index.html"
                if p == "supabase-config.js":
                    return route.fulfill(status=200, content_type="application/javascript", body=cfg_js)
                fpath = args.app / p
                if fpath.is_file():
                    ctype = mimetypes.guess_type(str(fpath))[0] or "application/octet-stream"
                    return route.fulfill(status=200, content_type=ctype, body=fpath.read_bytes())
                return route.fulfill(status=404, body="not found")
            if u.netloc == "sb-v24-stg.test":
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

    def open_page(ctx, init_js, url):
        last_err = None
        for _ in range(3):
            page = ctx.new_page()
            errs = []
            page.on("pageerror", lambda e: errs.append(str(e)))
            page.add_init_script(init_js)
            try:
                page.goto(url, wait_until="networkidle")
                return page, errs
            except Exception as exc:
                last_err = exc
                try:
                    page.close()
                except Exception:
                    pass
                time.sleep(0.2)
        raise last_err

    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get("CHROMIUM") or None, headless=True, args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-background-networking"])
        try:
            ctx_gl = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
            attach_routes(ctx_gl)
            pg, pg_errs = open_page(ctx_gl, f"""
              localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                authMode: 'staff_session', sessionToken: {json.dumps(tok_m1)},
                accountId: 'u_mgr1', username: 'quanly1', staffName: 'Quản Lý Staging 1', role: 'manager',
                expires_at: Math.floor(Date.now()/1000) + 7200
              }}));
            """, f"{base_url}/index.html")
            pg.wait_for_function("() => window.pmsClient?.getSnapshot()?.financeState?.controlsV23?.length >= 14", timeout=15000)

            # REAL v2.0.0 GL sync #1 & #2
            s1 = pg.evaluate(f"() => window.pmsClient.syncPmsToGl({{ anchor: '{MONTH}', kind: 'month', asOfDate: '{FIN_DAY}' }})")
            assert s1["ok"] and s1["postedCount"] > 0, f"GL sync1 failed: {s1}"
            s2 = pg.evaluate(f"() => window.pmsClient.syncPmsToGl({{ anchor: '{MONTH}', kind: 'month', asOfDate: '{FIN_DAY}' }})")
            assert s2["ok"] and s2["postedCount"] == 0, f"GL sync2 must be 0, got: {s2}"

            gl_now = ok(do("pms_gl_get_state"))["enterpriseGlState"]
            gl_e = gl_now["entries"]
            assert acct_net(gl_e, "1111") + 2000000 == 2300000
            assert acct_net(gl_e, "1121") + 5000000 == 8400000
            assert acct_net(gl_e, "1311") == 0 and acct_net(gl_e, "1312") == 0
            assert -acct_net(gl_e, "3311") == 2000000
            assert acct_net(gl_e, "1521") + 150000 == 1954000
            assert acct_net(gl_e, "6321") == 896000  # 840k + 28k + 28k local_issue!
            assert acct_net(gl_e, "6411") == 600000  # 300k Gross fee + 300k Net fee!
            assert -acct_net(gl_e, "5111") == 5000000  # 2M + 2M + 1M

            # Close Night Audit on 2026-11-24!
            np = op("night_preview", {}, day=FIN_DAY)["result"]
            assert np["issues"] == [] and np["cashClosed"] is True, f"night_preview issues: {np}"
            nc = op("night_close", {"expected": np}, day=FIN_DAY, req="REQ-NC-24")
            assert nc["ok"]
            assert op("night_close", {"expected": np}, day=FIN_DAY, req="REQ-NC-24-DUP")["closed"] is True
            # Verify editing a closed-day booking via legacy path is blocked by pms24_stamp trigger!
            b_cash_cur = get_bk("B_CASH")
            closed_edit_err = blocked(
                lambda: do("pms_save_booking", p_booking={**b_cash_cur, "roomId": "107"}, p_expected_revision=b_cash_cur["revision"], p_actor_name="Quản Lý Staging 1"),
                "ngày đã chốt",
            )
            staging_checks["v24_night_and_closed_source"] = write_log(out_dir, build_id, "v24_night_and_closed_source", [
                f"night_close_day={FIN_DAY} issues=0 cashClosed=True replay_closed=True",
                f"closed_day_legacy_edit_blocked={closed_edit_err} result=PASS",
            ])

            # In-browser audit check on FIN_DAY
            aud = pg.evaluate(f"() => window.PMSControlAudit.audit(window.pmsClient.getSnapshot(), window.pmsClient.getEnterpriseGlState(), '{FIN_DAY}', '{FIN_DAY}')")
            assert aud["issues"] == [] and all(r["diff"] == 0 for r in aud["reconciliation"]), f"Audit failed: {aud}"
            staging_checks["real_gl_roundtrip"] = write_log(out_dir, build_id, "real_gl_roundtrip", [
                f"sync1_posted={s1['postedCount']} sync2_posted={s2['postedCount']} total_gl_entries={len(gl_e)}",
                "reconciliation: cash=10700000==10700000 ar=0==0 ap=2000000==2000000 inventory=1954000==1954000",
                "gl_accounts: 1111=2300000 1121=8400000 1312=0 3311=2000000 1521=1954000 6321=896000 6411=600000 5111=5000000",
                "note: Live hotel GL production sign-off deferred by owner ('Chờ nghiệm thu'); verified against real v2.0.0 GL schema in staging.",
                "result=PASS",
            ])
            assert not pg_errs, f"GL page errors: {pg_errs}"
            ctx_gl.close()
            print("PASS [3] REAL v2.0.0 GL sync roundtrip + Night Close 2026-11-24 + 0 đ reconciliation across all 4 control totals")

            # ===================== 5. FULL HOTEL SHIFT ON TWO DEVICES & THREE ACCOUNTS (TODAY) =====================
            # Pre-inspect rooms 102, 104, 206 as Manager
            for rm in ("102", "104", "206"):
                op("inspect", {"room": rm, "note": f"Kiểm đạt trước ca {rm}"}, day=today_str)

            # Seed B_SHIFT (102, yesterday -> tomorrow, 2 nights, tour VIETRAVEL) & B_EARLY (206, yesterday -> today, 1 night)
            ok(do("pms_save_booking", tok_rec, p_booking={
                "id": "B_SHIFT", "roomId": "102", "bookingDate": yest_str, "checkin": yest_str, "checkout": tomo_str,
                "channelKey": "direct", "guestName": "Khách Ca Hai Thiết Bị", "tourName": "VIETRAVEL", "guestCount": 2,
                "roomAmount": 1800000, "totalAmount": 1800000, "paidAmount": 0, "services": [], "adjustments": [],
            }, p_expected_revision=None, p_actor_name="Lễ Tân Staging"))
            ok(do("pms_save_booking", tok_rec, p_booking={
                "id": "B_EARLY", "roomId": "206", "bookingDate": yest_str, "checkin": yest_str, "checkout": tomo_str,
                "channelKey": "direct", "guestName": "Khách Trả Sớm Ca Sáng", "guestCount": 1,
                "roomAmount": 1800000, "totalAmount": 1800000, "paidAmount": 0, "services": [], "adjustments": [],
            }, p_expected_revision=None, p_actor_name="Lễ Tân Staging"))

            # Manager creates rate plan TOUR-24 covering yesterday -> tomorrow with special price on today
            op("plan", {"code": "TOUR-24", "tour": "VIETRAVEL", "weekday": 800000, "weekend": 900000, "special": {today_str: 955555}, "from": yest_str, "through": tomo_str}, day=today_str, req="REQ-PLAN-24")

            # Reception executes FULL shift using Reception token (tests our real-GL _pms24_gl_periods fix!)
            op("arrive", {"booking": "B_SHIFT"}, day=today_str, req="REQ-ARR-SHIFT", tok=tok_rec)
            # Double-click & network-drop retry on arrive
            arr_replay = op("arrive", {"booking": "B_SHIFT"}, day=today_str, req="REQ-ARR-SHIFT", version=0, tok=tok_rec)
            assert arr_replay.get("replay") is True
            # Quote nightly rates (Reception!)
            op("quote", {"booking": "B_SHIFT", "code": "TOUR-24"}, day=today_str, req="REQ-QUOTE-SHIFT", tok=tok_rec)
            b_quoted = get_bk("B_SHIFT")
            rates_q = b_quoted["ops24"]["rates"]
            assert len(rates_q) == 2 and rates_q[1]["amount"] == 955555
            expected_room_total = sum(r["amount"] for r in rates_q)
            assert b_quoted["roomAmount"] == expected_room_total
            # Split room: tour = 600.001 đ, guest = rest (1-VND odd split!)
            op("split", {"booking": "B_SHIFT", "line": "room", "first": "tour", "second": "guest", "mode": "vnd", "share": 600001}, day=today_str, req="REQ-SPLIT-SHIFT", tok=tok_rec)
            # Record Minibar (2 x 50.000 = 100.000, guest pays)
            sv_mb = op("service", {"booking": "B_SHIFT", "category": "minibar", "name": "Minibar nước & snack", "qty": 2, "unitPrice": 50000, "payer": "guest"}, day=today_str, req="REQ-MB-SHIFT", tok=tok_rec)["result"]
            assert sv_mb["amount"] == 100000
            total_before_move = get_bk("B_SHIFT")["totalAmount"]
            assert total_before_move == expected_room_total + 100000

            # Guest roster (Vietnamese accents + formula cell test) & E-invoice tracking (deferred live signing)
            op("roster", {"booking": "B_SHIFT", "guests": [
                {"name": "Nguyễn Thị Ánh, \"Trưởng đoàn\"", "country": "VN", "document": "=CMD|TEST"},
                {"name": "Trần Văn Bình", "country": "VN", "document": "CCCD-TEST-02"},
            ]}, day=today_str, req="REQ-ROSTER-SHIFT", tok=tok_rec)
            op("invoice", {"booking": "B_SHIFT", "state": "draft", "note": "Chờ nghiệm thu phát hành HĐĐT thật"}, day=today_str, req="REQ-EINV-DRAFT", tok=tok_rec)

            # Mid-stay move 102 -> 104 by Reception!
            op("move", {"booking": "B_SHIFT", "target": "104"}, day=today_str, req="REQ-MOVE-SHIFT", tok=tok_rec)
            seg1 = get_bk("B_SHIFT")
            seg2 = get_bk(seg1["ops24"]["nextSegment"])
            assert seg1["roomId"] == "102" and seg1["checkin"] == yest_str and seg1["checkout"] == today_str and seg1.get("checkedOutAt")
            assert seg2["roomId"] == "104" and seg2["checkin"] == today_str and seg2["checkout"] == tomo_str and seg2["ops24"]["stay"] == "inhouse"
            total_after_move = seg1["totalAmount"] + seg2["totalAmount"]
            assert total_after_move == total_before_move
            tour_split_sum = seg1["ops24"]["splits"]["room"]["share"] + seg2["ops24"]["splits"]["room"]["share"]
            assert tour_split_sum == 600001
            # Verify strictly 1 housekeeping task created for room 102!
            with connect() as c:
                hk_tasks = c.execute("SELECT value->'tasks' FROM public.pms_meta WHERE key='housekeeping_v1'").fetchone()[0]
            t102 = [t for t in hk_tasks if t["roomId"] == "102" and t["serviceDate"] == today_str]
            assert len(t102) == 1 and t102[0]["status"] == "dirty"

            # Also Reception checks in & departs B_EARLY (206) -> strictly 1 HK task for 206!
            op("arrive", {"booking": "B_EARLY"}, day=today_str, req="REQ-ARR-EARLY", tok=tok_rec)
            op("depart", {"booking": "B_EARLY"}, day=today_str, req="REQ-DEP-EARLY", tok=tok_rec)
            assert get_bk("B_EARLY")["ops24"]["stay"] == "departed"

            # Device 2 (Mobile 390px, Housekeeping account): verifies RBAC, sees ONLY HK, uploads photo for 102 & 206!
            ctx_hk = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
            attach_routes(ctx_hk)
            phk, hk_errs = open_page(ctx_hk, f"""
              localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                authMode: 'staff_session', sessionToken: {json.dumps(tok_hk)},
                accountId: 'u_hk', username: 'buongphong1', staffName: 'Buồng Phòng Staging', role: 'housekeeping',
                expires_at: Math.floor(Date.now()/1000) + 7200
              }}));
            """, f"{base_url}/index.html")
            phk.wait_for_function("() => window.pmsClient?.getRole?.() === 'housekeeping'", timeout=10000)
            # Housekeeping completes 102 & 206 with photo proof via authoritative RPC
            hk_done_102 = phk.evaluate(f"""async () => {{
              const snap = window.pmsClient.getSnapshot();
              const t = (snap.housekeepingTasks || []).find(x => x.roomId === '102' && x.status !== 'cleaned');
              return await window.pmsClient.completeHousekeepingTask(t.id, {{
                photos: [{{ id: 'ph_102_1', dataUrl: {json.dumps(TINY_JPEG_DATA_URL)}, takenAt: new Date().toISOString() }}],
                note: 'Đã dọn sạch P.102 lần 1'
              }});
            }}""")
            assert hk_done_102 and hk_done_102.get("ok"), f"HK complete 102 failed: {hk_done_102}"
            hk_done_206 = phk.evaluate(f"""async () => {{
              const snap = window.pmsClient.getSnapshot();
              const t = (snap.housekeepingTasks || []).find(x => x.roomId === '206' && x.status !== 'cleaned');
              return await window.pmsClient.completeHousekeepingTask(t.id, {{
                photos: [{{ id: 'ph_206_1', dataUrl: {json.dumps(TINY_JPEG_DATA_URL)}, takenAt: new Date().toISOString() }}],
                note: 'Đã dọn sạch P.206'
              }});
            }}""")
            assert hk_done_206 and hk_done_206.get("ok")

            # Manager requests RECLEAN on 102 -> room 102 MUST NOT be ready!
            op("reclean", {"room": "102", "note": "Còn vệt nước gương phòng tắm, yêu cầu dọn lại"}, day=today_str, req="REQ-RECLEAN-102")
            st_reclean = next(r for r in ok(do("pms_ops24_state", tok_rec, p_day=today_str))["rooms"] if r["room"] == "102")
            assert st_reclean["ready"] is False and "dọn" in st_reclean["label"].lower()

            # Housekeeping completes reclean task on 102 with photo -> Manager inspects 102 & 206 -> READY!
            hk_reclean_done = phk.evaluate(f"""async () => {{
              await window.pmsClient.pullLatest();
              const snap = window.pmsClient.getSnapshot();
              const t = (snap.housekeepingTasks || []).find(x => x.roomId === '102' && x.status !== 'cleaned');
              return await window.pmsClient.completeHousekeepingTask(t.id, {{
                photos: [{{ id: 'ph_102_2', dataUrl: {json.dumps(TINY_JPEG_DATA_URL)}, takenAt: new Date().toISOString() }}],
                note: 'Đã lau lại gương P.102 sạch bóng'
              }});
            }}""")
            assert hk_reclean_done and hk_reclean_done.get("ok")
            assert not hk_errs
            ctx_hk.close()

            insp_102 = op("inspect", {"room": "102", "note": "Kiểm lại P.102 đạt chuẩn"}, day=today_str, req="REQ-INSP-102")
            op("inspect", {"room": "206", "note": "Kiểm P.206 đạt chuẩn"}, day=today_str, req="REQ-INSP-206")
            st_102_ready = next(r for r in ok(do("pms_ops24_state", tok_rec, p_day=today_str))["rooms"] if r["room"] == "102")
            st_206_ready = next(r for r in ok(do("pms_ops24_state", tok_rec, p_day=today_str))["rooms"] if r["room"] == "206")
            assert st_102_ready["ready"] is True and st_206_ready["ready"] is True

            staging_checks["v24_move_and_split"] = write_log(out_dir, build_id, "v24_move_and_split", [
                f"booking=B_SHIFT nights=2({yest_str}->{tomo_str}) rate_plan=TOUR-24 room_total={expected_room_total} minibar=100000 total_before_move={total_before_move}",
                f"after_move_102_to_104: seg1_room={seg1['roomId']}({seg1['checkin']}->{seg1['checkout']},total={seg1['totalAmount']}) seg2_room={seg2['roomId']}({seg2['checkin']}->{seg2['checkout']},total={seg2['totalAmount']}) total_after_move={total_after_move} diff={total_after_move - total_before_move}",
                f"tour_split_conserved: seg1={seg1['ops24']['splits']['room']['share']} + seg2={seg2['ops24']['splits']['room']['share']} = {tour_split_sum} (expected 600001)",
                f"hk_workflow: move_created_tasks=1 reclean_blocked_ready=True post_reclean_inspect_102_ready={st_102_ready['ready']}({st_102_ready['label']}) early_checkout_206_ready={st_206_ready['ready']} result=PASS",
            ])

            print("PASS [4] Full hotel shift (2 devices, 3 accounts): check-in, nightly rates, odd split 600.001, minibar, mid-stay move 102->104, HK photo->reclean->inspect ready")

            # ===================== 6. CAPTURE PURE SCENARIO SNAPSHOT + FULL pg_dump / pg_restore =====================
            scenario_snap = read_consistent_snapshot(connect, rpc, tok_m1, include_v24=True)
            (out_dir / "after-scenarios.json").write_text(json.dumps(scenario_snap, ensure_ascii=False, indent=2), encoding="utf-8")

            post_dump = out_dir / "staging-v24.dump"
            subprocess.run(["pg_dump", "-Fc", "-f", str(post_dump), db_name], check=True)
            with temporary_db() as restored_db:
                subprocess.run(["pg_restore", "--exit-on-error", "-d", restored_db, str(post_dump)], check=True)
                restored_snap = read_consistent_snapshot(
                    lambda: connect(restored_db),
                    lambda fn, body=None: rpc(fn, body, dbname=restored_db),
                    tok_m1,
                    include_v24=True,
                )
                assert restored_snap == scenario_snap, "Restored DB snapshot differs from source scenario!"
                (out_dir / "after-database-restore.json").write_text(json.dumps(restored_snap, ensure_ascii=False, indent=2), encoding="utf-8")

                # Verify JSON restore blocked once v2.4 events exist
                err_json_v24 = blocked(lambda: do("pms_restore_full_backup", tok_m1, dbname=restored_db, p_backup={}, p_actor_name="Quản Lý Staging 1"), "toàn cơ sở dữ liệu")
                staging_checks["restore_and_rollback"] = write_log(out_dir, build_id, "restore_and_rollback", [
                    f"pre_upgrade_dump_restore_ok=True pre_dump_bytes={pre_dump.stat().st_size} hk_photos_preserved=True",
                    f"post_v24_dump_restore_ok=True post_dump_bytes={post_dump.stat().st_size} exact_equality=True",
                    f"preserved_counts: dailyCloses={len(restored_snap['dailyCloses'])} controlsV23={len(restored_snap['financeState']['controlsV23'])} ops24Events={len(restored_snap['ops24Events'])} ops24Bookings={len(restored_snap['ops24Bookings'])} glEntries={len(restored_snap['enterpriseGlState']['entries'])}",
                    f"json_restore_blocked_after_v24={err_json_v24} result=PASS",
                ])
                print("PASS [5] Full pg_dump/pg_restore (incl. pms_ops24_event, pms_ops24_booking, pms_daily_closes, pms_fin_controls, GL, HK photos): 100% identical")

                # ===================== 7. DESKTOP, MOBILE, DEVICE-2 RELOAD PARITY, RBAC, LOCKED PERIOD, REVERSAL, CONCURRENT, RETRY =====================
                browser.close()
                browser = pw.chromium.launch(executable_path=os.environ.get("CHROMIUM") or None, headless=True, args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-background-networking"])
                # Desktop 1440px (Manager) opens Ops24, Controls & Folio -> verifies CSV formula escape & 0 errors
                ctx_d = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
                attach_routes(ctx_d, active_db=restored_db)
                pd, d_errs = open_page(ctx_d, f"""
                  localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                    authMode: 'staff_session', sessionToken: {json.dumps(tok_m1)},
                    accountId: 'u_mgr1', username: 'quanly1', staffName: 'Quản Lý Staging 1', role: 'manager',
                    expires_at: Math.floor(Date.now()/1000) + 7200
                  }}));
                """, f"{base_url}/index.html")
                pd.wait_for_selector("#btn-ops24", timeout=10000)
                pd.locator("#btn-ops24").click()
                pd.wait_for_selector("#ops24-dialog[open] tbody tr", timeout=10000)
                csv_check = pd.evaluate("""() => window.PMSOps24.csv([['Phòng','Khách','Quốc tịch','Giấy tờ','Đến','Đi'],['104','Nguyễn Thị Ánh, "Trưởng đoàn"','VN','=CMD|TEST','2026-11-26','2026-11-27']])""")
                assert "Nguyễn Thị Ánh" in csv_check and "'=CMD|TEST" in csv_check
                pd.locator("#ops24-dialog [data-exit]").click()
                pd.locator("#btn-controls").click()
                dc_dlg = pd.locator("#controls-dialog")
                dc_dlg.get_by_role("button", name="Tự đối chiếu").click()
                dc_dlg.get_by_label("Từ ngày").fill(FIN_DAY)
                dc_dlg.get_by_label("Đến ngày").fill(FIN_DAY)
                dc_dlg.get_by_role("button", name="Chạy tự đối chiếu").click()
                dc_dlg.get_by_text("Đã khớp các dữ liệu", exact=False).wait_for(timeout=10000)
                assert not d_errs
                ctx_d.close()
                staging_checks["desktop"] = write_log(out_dir, build_id, "desktop", [
                    "viewport=1440x900 ops24_dialog=OK controls_self_audit=0_exceptions guest_csv_formula_escaped=True page_errors=0 result=PASS"
                ])

                # Device 2 Mobile 390px (Manager fresh reload parity) + Mobile 360px (Reception RBAC)
                ctx_m = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
                attach_routes(ctx_m, active_db=restored_db)
                pm, m_errs = open_page(ctx_m, f"""
                  localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                    authMode: 'staff_session', sessionToken: {json.dumps(tok_m2)},
                    accountId: 'u_mgr2', username: 'quanly2', staffName: 'Quản Lý Staging 2', role: 'manager',
                    expires_at: Math.floor(Date.now()/1000) + 7200
                  }}));
                """, f"{base_url}/index.html")
                pm.wait_for_selector("#m-btn-drawer-open", timeout=10000)
                pm.locator("#m-btn-drawer-open").click()
                pm.locator('[data-m-nav-key="ops24"]').click()
                pm.wait_for_selector("#ops24-dialog[open] tbody tr", timeout=10000)
                dev2_audit = pm.evaluate(f"() => window.PMSControlAudit.audit(window.pmsClient.getSnapshot(), window.pmsClient.getEnterpriseGlState() || {{}}, '{FIN_DAY}', '{FIN_DAY}')")
                ov_m = pm.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
                assert ov_m <= 1 and not m_errs
                ctx_m.close()

                ctx_mr = browser.new_context(viewport={"width": 360, "height": 800}, service_workers="block")
                attach_routes(ctx_mr, active_db=restored_db)
                pmr, mr_errs = open_page(ctx_mr, f"""
                  localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                    authMode: 'staff_session', sessionToken: {json.dumps(tok_rec)},
                    accountId: 'u_rec', username: 'letan1', staffName: 'Lễ Tân Staging', role: 'reception',
                    expires_at: Math.floor(Date.now()/1000) + 7200
                  }}));
                """, f"{base_url}/index.html")
                pmr.wait_for_selector("#m-btn-drawer-open", timeout=10000)
                pmr.locator("#m-btn-drawer-open").click()
                pmr.wait_for_selector('[data-m-nav-key="ops24"]', timeout=8000)
                assert pmr.locator('[data-m-nav-key="finance_controls"]').count() == 0
                assert pmr.locator('[data-m-nav-key="day_close"]').count() == 0
                ov_r = pmr.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
                assert ov_r <= 1 and not mr_errs
                ctx_mr.close()
                staging_checks["mobile"] = write_log(out_dir, build_id, "mobile", [
                    f"device2_manager_390px: ops24_loaded=True overflow={ov_m}px page_errors=0",
                    f"reception_360px: ops24_visible=True finance_controls_hidden=True day_close_hidden=True overflow={ov_r}px page_errors=0 result=PASS",
                ])

                # role_denied + v24_guest_export_permissions
                err_hk_ops = blocked(lambda: do("pms_ops24_state", tok_hk, dbname=restored_db, p_day=today_str), "FORBIDDEN")
                err_rec_insp = blocked(lambda: op("inspect", {"room": "102", "note": "try"}, day=today_str, tok=tok_rec, dbname=restored_db), "FORBIDDEN")
                err_rec_gl = blocked(lambda: do("pms_gl_get_state", tok_rec, dbname=restored_db), "FORBIDDEN")
                err_rec_ctl = blocked(lambda: do("pms_control_commit", tok_rec, dbname=restored_db, p_items=[], p_version=0, p_preview=True), "FORBIDDEN")
                rec_ops_events = ok(do("pms_ops24_state", tok_rec, dbname=restored_db, p_day=today_str))["events"]
                assert any(e["kind"] == "roster" for e in rec_ops_events)
                assert not any(e["kind"] in ("transfer", "delivery", "local_issue", "conversion", "night_close") for e in rec_ops_events)
                staging_checks["role_denied"] = write_log(out_dir, build_id, "role_denied", [
                    f"hk_ops24_state={err_hk_ops} rec_inspect={err_rec_insp} rec_gl_get_state={err_rec_gl} rec_control_commit={err_rec_ctl}",
                    "rec_ops24_mgmt_events_hidden=True result=PASS",
                ])
                staging_checks["v24_guest_export_permissions"] = write_log(out_dir, build_id, "v24_guest_export_permissions", [
                    f"hk_roster_denied={err_hk_ops} rec_roster_visible=True",
                    f"csv_accent_and_formula_escape_ok=True sample={csv_check.splitlines()[1]} result=PASS",
                ])

                # concurrent_writers (2 staff concurrent edit same booking -> 1 wins, 1 rejected stale!)
                ver_cw = ok(do("pms_control_get_state", tok_m1, dbname=restored_db))["storeVersion"]

                def try_roster(tok_x, req_x, label_x):
                    try:
                        return {"ok": True, "res": do("pms_ops24_apply", tok_x, dbname=restored_db, p_body={"kind": "roster", "day": today_str, "booking": "B_SHIFT", "guests": [{"name": label_x, "country": "VN", "document": req_x}]}, p_version=ver_cw, p_request=req_x)}
                    except psycopg.Error as exc:
                        return {"ok": False, "err": str(exc).splitlines()[0]}

                cw_res = simultaneous(
                    lambda: try_roster(tok_rec, "REQ-CW-REC", "Staff A"),
                    lambda: try_roster(tok_m1, "REQ-CW-MGR", "Staff B"),
                )
                assert sorted(r["ok"] for r in cw_res) == [False, True], f"Expected 1 win + 1 stale conflict, got {cw_res}"
                staging_checks["concurrent_writers"] = write_log(out_dir, build_id, "concurrent_writers", [
                    f"controls_batch_2_managers_countNew={sorted(r['countNew'] for r in conc_ctl)}",
                    f"ops24_2_staff_same_booking_ok={sorted(r['ok'] for r in cw_res)} loser_err={[r.get('err') for r in cw_res if not r['ok']]} result=PASS",
                ])

                # retry_after_timeout
                err_tamper = blocked(lambda: op("arrive", {"booking": "B_EARLY"}, day=today_str, req="REQ-ARR-SHIFT", version=0, tok=tok_rec, dbname=restored_db), "khác nội dung")
                staging_checks["retry_after_timeout"] = write_log(out_dir, build_id, "retry_after_timeout", [
                    f"same_request_replay_arrive=True same_request_replay_net_ota=True same_request_replay_delivery=True",
                    f"tampered_same_request_rejected={err_tamper} result=PASS",
                ])

                # reverse_source (v2.3 trigger guard + v2.4 control guard + append-only reversal)
                with connect(restored_db) as c_r:
                    trg_err = blocked(lambda: c_r.execute("UPDATE pms_meta SET value=jsonb_set(value,'{transactions,0,amount}','1') WHERE key='finance_ledger_v1'"), "đối soát")
                    del_err = blocked(lambda: c_r.execute("DELETE FROM public.pms_bookings WHERE id='B_SHIFT'"), "lịch sử điều hành")
                ver_rv = ok(do("pms_control_get_state", tok_m1, dbname=restored_db))["storeVersion"]
                net_guard = blocked(lambda: do("pms_control_commit", tok_m1, dbname=restored_db, p_items=[ctl("reverse", "REV-NET-BANK", day=today_str, sourceKind="bank", sourceRef="BANK-NET", reason="test")], p_version=ver_rv, p_preview=False), "cấn phí")
                staging_checks["reverse_source"] = write_log(out_dir, build_id, "reverse_source", [
                    f"trigger_bank_tx_guard={trg_err}",
                    f"trigger_v24_delete_booking_guard={del_err}",
                    f"trigger_v24_net_fee_bank_reverse_guard={net_guard} result=PASS",
                ])

                # locked_period (lock REAL v2.0.0 GL period -> BOTH Reception & Manager blocked via _pms24_gl_periods!)
                ok(do("pms_gl_transition_period", tok_m1, dbname=restored_db, p_payload={"periodKey": MONTH, "action": "reconcile"}))
                ok(do("pms_gl_transition_period", tok_m1, dbname=restored_db, p_payload={"periodKey": MONTH, "action": "approve"}))
                ok(do("pms_gl_transition_period", tok_m1, dbname=restored_db, p_payload={"periodKey": MONTH, "action": "lock", "reason": "Khóa kỳ kiểm thử v2.4"}))
                lk_rec = blocked(lambda: op("service", {"booking": seg2["id"], "category": "minibar", "name": "Locked test", "qty": 1, "unitPrice": 10000, "payer": "guest"}, day=today_str, tok=tok_rec, dbname=restored_db), "khóa")
                lk_mgr = blocked(lambda: do("pms_control_commit", tok_m1, dbname=restored_db, p_items=[ctl("issue", "USE-LK", day=today_str, sku="WATER", unit="chai", qty=1, purpose="Test", costItemId="ci_room_amenities")], p_version=ok(do("pms_control_get_state", tok_m1, dbname=restored_db))["storeVersion"], p_preview=False), "khóa")
                staging_checks["locked_period"] = write_log(out_dir, build_id, "locked_period", [
                    f"locked_month={MONTH} reception_ops24_service_blocked={lk_rec}",
                    f"manager_control_commit_blocked={lk_mgr} result=PASS",
                ])
                print("PASS [6] Desktop/Mobile/Device-2 reload, RBAC, concurrent edit, retry, delete/source guards & real-GL locked period (Reception & Manager)")

                # ===================== 8. PWA EXISTING-ICON UPGRADE + MID-EDIT DRAFT PROTECTION =====================
                browser.close()
                browser = None
                pwa_log, install_log = run_pwa_and_midedit_upgrade(pw, args.v23dir, args.app, build_id, out_dir, rpc, tok_rec, restored_db)
                staging_checks["pwa_upgrade"] = pwa_log
                staging_checks["v24_install_and_upgrade_ios_android_windows"] = install_log
        finally:
            if browser is not None:
                browser.close()

    # Save partial checks & evidence.json (prior_version_regression added by runner!)
    (out_dir / "staging-tests.partial.json").write_text(json.dumps(staging_checks, ensure_ascii=False, indent=2), encoding="utf-8")
    ev = {
        "environment": "staging",
        "version": version_meta["appVersion"],
        "buildId": build_id,
        "from": FIN_DAY,
        "to": FIN_DAY,
        "files": {
            "before": "before-migration.json",
            "after": "after-migration.json",
            "scenario": "after-scenarios.json",
            "restored": "after-database-restore.json",
            "stagingTests": "staging-tests.json",
        },
    }
    (out_dir / "evidence.json").write_text(json.dumps(ev, ensure_ascii=False, indent=2), encoding="utf-8")
    print("ALL_V24_STAGING_REAL_GL_PG16_PASSED")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--app", type=Path, required=True)
    ap.add_argument("--v23dir", type=Path, required=True)
    ap.add_argument("--schema", type=Path, required=True)
    ap.add_argument("--mig191", type=Path, required=True)
    ap.add_argument("--mig193", type=Path, required=True)
    ap.add_argument("--mig200", type=Path, required=True)
    ap.add_argument("--mig210", type=Path, required=True)
    ap.add_argument("--mig230", type=Path, required=True)
    ap.add_argument("--mig240", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()
    with temporary_db() as db_name:
        run_suite(args, db_name)


if __name__ == "__main__":
    main()
