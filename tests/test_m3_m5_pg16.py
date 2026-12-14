"""MỐC 3–5 Real PostgreSQL 16 + Dual-Machine Playwright Chromium (PC 1440px & Mobile 360px) Acceptance Suite.
Runs ONLY on an isolated disposable local PostgreSQL database (PGHOST Unix socket dir).
Applies schema.sql -> v1.9.1-migration.sql (x2) -> v1.9.3-m2-shifts-cancel-charges.sql (x2) -> v2.0.0-m3-m5-enterprise-gl.sql (x2).
"""
import argparse
from contextlib import contextmanager
from pathlib import Path
import io
import json
import mimetypes
import os
import secrets
from urllib.parse import urlsplit
import uuid
import zipfile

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
    name = "pms_m35_" + uuid.uuid4().hex
    with psycopg.connect(dbname="postgres", autocommit=True) as admin:
        admin.execute(sql.SQL("CREATE DATABASE {} TEMPLATE template0 ENCODING 'UTF8'").format(sql.Identifier(name)))
        try:
            yield name
        finally:
            admin.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))


def run_suite(args, db):
    def connect():
        return psycopg.connect(dbname=db, autocommit=True)

    with connect() as conn:
        conn.execute("CREATE SCHEMA auth; CREATE SCHEMA extensions; CREATE PUBLICATION supabase_realtime; CREATE EXTENSION pgcrypto WITH SCHEMA extensions;")
        conn.execute("CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$; CREATE FUNCTION auth.email() RETURNS text LANGUAGE sql AS $$ SELECT NULL::text $$;")
        conn.execute("CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;")
        conn.execute(args.schema.read_text())
        conn.execute(args.mig191.read_text())
        conn.execute(args.mig191.read_text())
        conn.execute(args.mig193.read_text())
        conn.execute(args.mig193.read_text())
        conn.execute(args.mig200.read_text())
        conn.execute(args.mig200.read_text())
        if getattr(args, "mig210", None):
            conn.execute(args.mig210.read_text())
            conn.execute(args.mig210.read_text())
        if getattr(args, "mig230", None):
            conn.execute(args.mig230.read_text())
            conn.execute(args.mig230.read_text())

        pw_mgr = secrets.token_urlsafe(12)
        pw_rec = secrets.token_urlsafe(12)
        pw_hk = secrets.token_urlsafe(12)
        conn.execute(
            "INSERT INTO pms_staff_accounts (id,username,staff_name,role,password_hash) VALUES "
            "('u_mgr','quanly','Quản Lý M35','manager',extensions.crypt(%s,extensions.gen_salt('bf'))),"
            "('u_rec','letan','Lễ Tân M35','reception',extensions.crypt(%s,extensions.gen_salt('bf'))),"
            "('u_hk','buongphong','Buồng Phòng M35','housekeeping',extensions.crypt(%s,extensions.gen_salt('bf')))",
            (pw_mgr, pw_rec, pw_hk),
        )
        mgr_login = ok(conn.execute("SELECT pms_staff_login('quanly', %s)", (pw_mgr,)).fetchone()[0])
        rec_login = ok(conn.execute("SELECT pms_staff_login('letan', %s)", (pw_rec,)).fetchone()[0])
        hk_login = ok(conn.execute("SELECT pms_staff_login('buongphong', %s)", (pw_hk,)).fetchone()[0])

    tok_mgr = mgr_login["sessionToken"]
    tok_rec = rec_login["sessionToken"]
    tok_hk = hk_login["sessionToken"]

    def rpc(name, params):
        vals = [Jsonb(v) if isinstance(v, (list, dict)) else v for v in params.values()]
        named = sql.SQL(",").join(sql.SQL("{} => %s").format(sql.Identifier(k)) for k in params)
        stmt = sql.SQL("SELECT public.{}({})").format(sql.Identifier(name), named)
        with connect() as conn:
            return conn.execute(stmt, vals).fetchone()[0]

    def do(name, token=tok_mgr, **kw):
        return rpc(name, dict(kw, p_session_token=token))

    # 1. Verify RBAC & pms_save_meta protection on real PostgreSQL 16
    for tok in (tok_rec, tok_hk):
        st = ok(do("pms_get_state", tok))
        assert st["enterpriseGlState"] is None, "Non-manager MUST NOT receive enterpriseGlState"
        try:
            do("pms_gl_get_state", tok)
            raise AssertionError("Non-manager must be denied pms_gl_get_state")
        except psycopg.Error as exc:
            assert "FORBIDDEN" in str(exc)

    try:
        do("pms_save_meta", tok_mgr, p_key="enterprise_gl_v1", p_value={"hacked": True})
        raise AssertionError("pms_save_meta must block enterprise_gl_v1")
    except psycopg.Error as exc:
        assert "FORBIDDEN" in str(exc)
    print("PASS PG16 RBAC & meta guard: reception/housekeeping blocked, pms_save_meta blocked")

    # 2. Import vi-du-thang-11-2026.json into real PG16 GL + idempotent replay + mid-file atomic rollback
    sample_nov = json.loads(args.fixture.read_text())
    imp1 = ok(do("pms_gl_import_journal", tok_mgr, p_payload={"journal": sample_nov, "mode": "replace_external"}))
    assert imp1["insertedCount"] == len(sample_nov["entries"])
    assert imp1["openingUpdated"] is True

    imp_dup = ok(do("pms_gl_import_journal", tok_mgr, p_payload={"journal": sample_nov, "mode": "append"}))
    assert imp_dup["insertedCount"] == 0 and imp_dup["skippedDuplicateCount"] == len(sample_nov["entries"])

    bad_batch = {
        "format": "dongvan-journal-v1", "currency": "VND", "from": "2026-10-01", "to": "2026-10-31",
        "entries": [
            {"date": "2026-10-01", "id": "PG_OK_1", "lines": [{"account": "ar", "debit": 100000}, {"account": "room", "credit": 100000}]},
            {"date": "2026-10-02", "id": "PG_BAD_2", "lines": [{"account": "ar", "debit": 100000}, {"account": "room", "credit": 99000}]},
            {"date": "2026-10-03", "id": "PG_OK_3", "lines": [{"account": "ar", "debit": 100000}, {"account": "room", "credit": 100000}]}
        ]
    }
    bad_res = do("pms_gl_import_journal", tok_mgr, p_payload={"journal": bad_batch, "mode": "append"})
    assert not bad_res["ok"] and bad_res["code"] == "INVALID_ENTRY_IN_IMPORT"
    gl_now = ok(do("pms_gl_get_state", tok_mgr))["enterpriseGlState"]
    assert len(gl_now["entries"]) == len(sample_nov["entries"]), "Atomic rollback failed: partial rows leaked!"
    print("PASS PG16 Import & Atomic Rollback: 0 partial rows on bad mid-file entry")

    # 3. Manual post + idempotent replay + Reversal-only + Period lock/unlock preserving v1 snapshot
    pe = ok(do("pms_gl_post_entry", tok_mgr, p_payload={
        "postingDate": "2026-11-28", "voucherNo": "PG-PAY-11", "sourceType": "payroll",
        "sourceEventId": "pg_pay_11", "eventType": "accrue", "note": "Lương PG16",
        "lines": [{"accountCode": "6421", "debit": 400000}, {"accountCode": "3341", "credit": 400000}]
    }))
    pe_dup = ok(do("pms_gl_post_entry", tok_mgr, p_payload={
        "postingDate": "2026-11-28", "voucherNo": "PG-PAY-11", "sourceType": "payroll",
        "sourceEventId": "pg_pay_11", "eventType": "accrue", "note": "Retry",
        "lines": [{"accountCode": "6421", "debit": 400000}, {"accountCode": "3341", "credit": 400000}]
    }))
    assert pe_dup["idempotentReplay"] is True

    rev = ok(do("pms_gl_reverse_entry", tok_mgr, p_entry_id=pe["entry"]["id"], p_payload={"reason": "Đảo thử PG16"}))
    assert rev["originalEntry"]["status"] == "reversed"
    rev_again = do("pms_gl_reverse_entry", tok_mgr, p_entry_id=pe["entry"]["id"], p_payload={"reason": "Lần 2"})
    assert not rev_again["ok"] and rev_again["code"] == "ALREADY_REVERSED"

    # Seed 1 booking + finance tx for Hotel KPIs tab + Backup v6/v5/v3 test
    ok(do("pms_restore_full_backup", tok_mgr, p_backup={
        "version": 3,
        "bookings": [
            {"id": "bk_pg1", "roomId": "201", "bookingDate": "2026-11-01", "checkin": "2026-11-10", "checkout": "2026-11-12",
             "channelKey": "direct", "guestName": "Khách PG16", "guestCount": 2, "totalAmount": 2000000, "paidAmount": 0, "revision": 1},
            {"id": "bk_pg_dorm", "roomId": "DORM", "dormBeds": 1, "slots": [1], "bookingDate": "2026-11-01", "checkin": "2026-11-10", "checkout": "2026-11-12",
             "channelKey": "direct", "guestName": "Khách Dorm PG16", "guestCount": 1, "totalAmount": 400000, "paidAmount": 0, "revision": 1}
        ]
    }, p_actor_name="Quản Lý M35"))
    # Verify legacy v3 restore PRESERVED enterpriseGlState!
    gl_after_v3 = ok(do("pms_gl_get_state", tok_mgr))["enterpriseGlState"]
    assert len(gl_after_v3["entries"]) == len(sample_nov["entries"]) + 2, "v3 restore MUST preserve enterpriseGlState!"
    print("PASS PG16 Reversal-only & v3 backup GL preservation")

    # 4. Dual-Machine Playwright Chromium (PC 1440px + Mobile 360px) wired live to PG16!
    base_url = "https://dv-m35-test.local"
    sb_url = "https://sb-m35-test.local"
    cfg_js = f'window.PMS_SUPABASE_CONFIG = {{ url: "{sb_url}", anonKey: "test-anon", hotelEmail: "letan@dongvanhotel.vn" }};'

    def attach_routes(context):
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

        context.route(f"{base_url}/**", handle_app)
        context.route(f"{sb_url}/**", handle_rpc)

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, args=["--no-sandbox", "--disable-dev-shm-usage"])
        try:
            # Machine A: Desktop 1440x900
            ctx_pc = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True, service_workers="block")
            attach_routes(ctx_pc)
            page_pc = ctx_pc.new_page()
            page_pc.add_init_script(f"""
              localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                authMode: 'staff_session', sessionToken: {json.dumps(tok_mgr)},
                accountId: 'u_mgr', username: 'quanly', staffName: 'Quản Lý M35', role: 'manager',
                expires_at: Math.floor(Date.now()/1000) + 7200
              }}));
            """)
            page_pc.goto(f"{base_url}/index.html", wait_until="networkidle")
            page_pc.wait_for_selector("#btn-enterprise-report:not([hidden])", timeout=15000)

            # Open Enterprise Report modal -> Server GL -> 2026-11
            page_pc.click("#btn-enterprise-report")
            page_pc.wait_for_selector("#enterprise-report[open]", timeout=10000)
            page_pc.select_option("#er-mode", "server_gl")
            page_pc.fill("#er-month", "2026-11")
            page_pc.dispatch_event("#er-month", "change")
            page_pc.wait_for_function("() => document.querySelector('#er-body').textContent.includes('11.800.000')", timeout=10000)

            body_text = page_pc.locator("#er-body").inner_text()
            for expected_num in ("3.000.000", "2.300.000", "2.200.000", "1.900.000", "11.800.000", "15.200.000", "3.300.000", "11.900.000"):
                assert expected_num in body_text, f"Missing expected statement value {expected_num} in UI!"

            # Click a clickable row -> verify drilldown traces to voucher DV01
            page_pc.locator("#er-body tr.er-clickable").first.click()
            page_pc.wait_for_selector("#er-drilldown:not([hidden])", timeout=5000)
            assert "DV01" in page_pc.locator("#er-drilldown").inner_text()

            # Download Real XLSX & CSV and verify byte-level parity
            with page_pc.expect_download() as dl_xlsx:
                page_pc.click("#er-xlsx")
            xlsx_bytes = Path(dl_xlsx.value.path()).read_bytes()
            assert xlsx_bytes[:2] == b"PK", "Exported XLSX must be valid OpenXML ZIP"
            with zipfile.ZipFile(io.BytesIO(xlsx_bytes), "r") as zf:
                names = set(zf.namelist())
                assert "[Content_Types].xml" in names and "xl/workbook.xml" in names and "xl/worksheets/sheet1.xml" in names
                all_xml = "".join(zf.read(n).decode("utf-8", errors="ignore") for n in names if n.startswith("xl/worksheets/"))
                assert "3000000" in all_xml and "11800000" in all_xml and "15200000" in all_xml

            with page_pc.expect_download() as dl_csv:
                page_pc.click("#er-csv")
            csv_text = Path(dl_csv.value.path()).read_text(encoding="utf-8")
            assert "3000000" in csv_text and "11800000" in csv_text and "15200000" in csv_text

            # Switch to Hotel KPIs & 13-week forecast tab
            page_pc.click('#er-tabs .er-tab[data-tab="hotel_kpi"]')
            page_pc.wait_for_function("() => document.querySelector('#er-body').textContent.includes('Dự báo dòng tiền 13 tuần')", timeout=10000)
            kpi_text = page_pc.locator("#er-body").inner_text()
            assert "26 phòng" in kpi_text and "8 giường" in kpi_text and "Tuần 13" in kpi_text

            # Switch to Reconcile & Period Close tab -> Reconcile -> Approve -> Lock -> verify v1 locked badge!
            page_pc.click('#er-tabs .er-tab[data-tab="reconcile_close"]')
            page_pc.wait_for_selector("#er-act-reconcile", timeout=10000)
            assert "CÂN ĐỐI 0 đ" in page_pc.locator("#er-body").inner_text()
            page_pc.click("#er-act-reconcile")
            page_pc.wait_for_function("() => !document.querySelector('#er-act-approve').disabled", timeout=10000)
            page_pc.click("#er-act-approve")
            page_pc.wait_for_function("() => !document.querySelector('#er-act-lock').disabled", timeout=10000)
            page_pc.fill("#er-period-reason", "Chốt báo cáo tháng 11/2026 PG16")
            page_pc.click("#er-act-lock")
            page_pc.wait_for_function("() => document.querySelector('#er-lock-badge').textContent.includes('Đã khóa')", timeout=10000)

            # Verify locked period blocks new post on PG16
            blocked = do("pms_gl_post_entry", tok_mgr, p_payload={
                "postingDate": "2026-11-30", "voucherNo": "BLOCKED-11",
                "lines": [{"accountCode": "6421", "debit": 100000}, {"accountCode": "3311", "credit": 100000}]
            })
            assert not blocked["ok"] and blocked["code"] == "PERIOD_LOCKED"

            # Verify v6 backup includes locked snapshot & restores cleanly onto PG16
            v6_backup = page_pc.evaluate("() => window.pmsClient.exportUnifiedBackup({ source: 'pg16_e2e' })")
            assert v6_backup["ok"] and v6_backup["backup"]["version"] == 6
            assert len(v6_backup["backup"]["enterpriseGlState"]["publishedSnapshots"]) >= 1
            print("PASS Desktop 1440px + Real PG16: 4 Statements 0 đ diff, Drilldown, Real XLSX/CSV, Hotel KPIs/13w Forecast, Period Lock v1, v6 Backup")
            ctx_pc.close()

            # Machine B: Mobile 360x800 — verify cross-device parity + 0px horizontal overflow + account switch hide
            ctx_mob = browser.new_context(viewport={"width": 360, "height": 800}, service_workers="block")
            attach_routes(ctx_mob)
            page_mob = ctx_mob.new_page()
            page_mob.add_init_script(f"""
              localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                authMode: 'staff_session', sessionToken: {json.dumps(tok_mgr)},
                accountId: 'u_mgr', username: 'quanly', staffName: 'Quản Lý M35', role: 'manager',
                expires_at: Math.floor(Date.now()/1000) + 7200
              }}));
            """)
            page_mob.goto(f"{base_url}/index.html", wait_until="networkidle")
            page_mob.evaluate("() => window.PMSEnterpriseUI.open()")
            page_mob.wait_for_selector("#enterprise-report[open]", timeout=10000)
            page_mob.select_option("#er-mode", "server_gl")
            page_mob.fill("#er-month", "2026-11")
            page_mob.dispatch_event("#er-month", "change")
            page_mob.wait_for_function("() => document.querySelector('#er-body').textContent.includes('11.800.000')", timeout=10000)
            assert "Đã khóa" in page_mob.locator("#er-lock-badge").inner_text()
            overflow = page_mob.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
            assert overflow <= 1, f"Mobile 360px horizontal overflow detected: {overflow}px"

            # Verify Unlock with reason preserves v1 snapshot on PG16
            bad_unlock = do("pms_gl_transition_period", tok_mgr, p_payload={"periodKey": "2026-11", "action": "unlock"})
            assert not bad_unlock["ok"] and bad_unlock["code"] == "REASON_REQUIRED"
            ok_unlock = ok(do("pms_gl_transition_period", tok_mgr, p_payload={"periodKey": "2026-11", "action": "unlock", "reason": "Kiểm toán đối chiếu cuối năm"}))
            assert ok_unlock["periodState"]["status"] == "draft"
            assert len(ok_unlock["enterpriseGlState"]["publishedSnapshots"]) == 1
            print("PASS Mobile 360px + Dual-Machine Parity + Audited Unlock preserving v1 snapshot")
        finally:
            browser.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--app", type=Path, required=True)
    parser.add_argument("--schema", type=Path, required=True)
    parser.add_argument("--mig191", type=Path, required=True)
    parser.add_argument("--mig193", type=Path, required=True)
    parser.add_argument("--mig200", type=Path, required=True)
    parser.add_argument("--mig210", type=Path, required=False)
    parser.add_argument("--mig230", type=Path, required=False)
    parser.add_argument("--fixture", type=Path, required=True)
    args = parser.parse_args()
    with temporary_db() as db:
        run_suite(args, db)
    print("ALL MỐC 3–5 REAL POSTGRESQL 16 + DUAL-MACHINE CHROMIUM TESTS PASSED!")


if __name__ == "__main__":
    main()
