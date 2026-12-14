#!/usr/bin/env python3
"""Real PostgreSQL 16 + Playwright v2.5.0 Staging Acceptance Suite (Scenarios A–I).
Runs strictly against a disposable local PG16 Unix socket (never touches live Supabase).
Produces ket-qua-staging-v2.5.0.json with exact Expected / Actual / Diff for all 9 scenarios.
"""
import argparse
import concurrent.futures
import http.server
import json
import mimetypes
import os
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

import psycopg
from psycopg.types.json import Jsonb
from psycopg import sql
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]


@contextmanager
def temporary_db():
    sock = Path(os.environ.get("PGHOST", ""))
    assert sock.is_absolute() and sock.is_dir(), "PGHOST must be a local Unix socket directory"
    db = f"dv_v25_stg_{os.getpid()}_{int(time.time() * 1000) % 100000}"
    with psycopg.connect(dbname="postgres", autocommit=True) as admin:
        admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(db)))
    try:
        yield db
    finally:
        with psycopg.connect(dbname="postgres", autocommit=True) as admin:
            admin.execute(sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(sql.Identifier(db)))


def blocked(fn, expect_substr=None):
    try:
        res = fn()
    except psycopg.Error as err:
        msg = str(err).splitlines()[0]
        if expect_substr:
            assert expect_substr.lower() in msg.lower(), f"Expected '{expect_substr}' in '{msg}'"
        return msg
    assert not res.get("ok"), f"Expected failure, got OK: {res}"
    msg = str(res.get("error") or res)
    if expect_substr:
        assert expect_substr.lower() in msg.lower(), f"Expected '{expect_substr}' in '{msg}'"
    return msg


def ok(res):
    assert isinstance(res, dict) and res.get("ok") is True, f"Expected ok=True, got {res}"
    return res


def bank_balance(fin_state, fund_id="bank_main"):
    txs = fin_state.get("transactions") or []
    bal = 0
    for t in txs:
        if t.get("status") == "voided":
            continue
        if t.get("fundId") != fund_id:
            continue
        amt = int(round(float(t.get("amount") or 0)))
        if t.get("txType") in ("customer_payment", "fund_transfer_in"):
            bal += amt
        elif t.get("txType") in ("customer_refund", "supplier_payment", "fund_transfer_out"):
            bal -= amt
    return bal


def run_node_ta(fn_expr, payload):
    code = f"""
      const Core = require({json.dumps(str(ROOT / 'pms-core.js'))});
      const TA = require({json.dumps(str(ROOT / 'ta-contracts.js'))});
      const input = JSON.parse(process.argv[1]);
      const out = ({fn_expr})(input, TA, Core);
      process.stdout.write(JSON.stringify(out));
    """
    r = subprocess.run(["node", "-e", code, json.dumps(payload)], check=True, capture_output=True, text=True)
    return json.loads(r.stdout)


def run_pwa_upgrade_v24_to_v25(pw, v24_dir: Path, v25_dir: Path, build_id: str, rpc_fn, tok_mgr: str, active_db: str):
    active_root = {"dir": v24_dir}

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
                    code = 403 if "FORBIDDEN" in msg else 400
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
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(fpath.read_bytes())
            else:
                self.send_response(404)
                self.end_headers()

    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SubpathHandler)
    port = httpd.server_address[1]
    Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        base_url = f"http://localhost:{port}/dongvan-pms/"
        with tempfile.TemporaryDirectory(prefix="dv-v25-pwa-") as prof_dir:
            ctx = pw.chromium.launch_persistent_context(
                user_data_dir=prof_dir,
                headless=True,
                viewport={"width": 1440, "height": 900},
                args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-background-networking"],
            )
            ctx.route_web_socket("**/*", lambda ws: None)
            try:
                page = ctx.pages[0] if ctx.pages else ctx.new_page()
                page.add_init_script(f"""
                  localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                    authMode: 'staff_session', sessionToken: {json.dumps(tok_mgr)},
                    accountId: 'u_mgr1', username: 'quanly1', staffName: 'Quản Lý Staging', role: 'manager',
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

                # 1. Start on v2.4.0 icon
                page.goto(base_url, wait_until="load", timeout=15000)
                wait_async("async () => Boolean((await navigator.serviceWorker.ready)?.active)", lambda x: x is True)
                c_v24 = wait_async("async () => await caches.keys()", lambda ks: "dongvan-hotel-shell-v27" in (ks or []))
                wait_async("() => window.pmsClient && window.pmsClient.getVersionInfo && window.pmsClient.getVersionInfo().buildId", lambda b: bool(b))
                m_v24 = page.evaluate("async () => await (await fetch('./manifest.json', {cache:'no-store'})).json()")
                ver_v24 = page.evaluate("async () => await (await fetch('./version.json', {cache:'no-store'})).json()")
                assert ver_v24["appVersion"] == "2.4.0"

                # 2. Switch deployed files to v2.5.0 -> real app update check triggers cache clear & reload into v2.5.0!
                active_root["dir"] = v25_dir
                with page.expect_navigation(timeout=15000):
                    page.evaluate("() => window.pmsClient.checkAppVersion()")
                page.wait_for_function("() => Boolean(window.PMSTaContracts && window.PMSTaUI)", timeout=15000)
                c_v25 = wait_async(
                    "async () => await caches.keys()",
                    lambda ks: any(k in (ks or []) for k in ("dongvan-hotel-shell-v29", "dongvan-hotel-shell-v28")) and "dongvan-hotel-shell-v27" not in (ks or []),
                )
                m_v25 = page.evaluate("async () => await (await fetch('./manifest.json', {cache:'no-store'})).json()")
                ver_v25 = page.evaluate("async () => await (await fetch('./version.json', {cache:'no-store'})).json()")
                assert all(m_v24.get(k) == m_v25.get(k) for k in ("id", "start_url", "scope", "display"))
                assert ver_v25["appVersion"] == "2.5.0" and ver_v25["buildId"] == build_id

                # 3. Offline shell survival on v2.5.0
                ctx.set_offline(True)
                p_off = ctx.new_page()
                page.close()
                p_off.goto(base_url, wait_until="domcontentloaded")
                p_off.wait_for_function("() => Boolean(window.PMSTaContracts && document.querySelector('#ta-dialog'))", timeout=10000)
                ctx.set_offline(False)
                return {
                    "beforeVersion": ver_v24["appVersion"],
                    "afterVersion": ver_v25["appVersion"],
                    "afterBuildId": ver_v25["buildId"],
                    "beforeCaches": c_v24,
                    "afterCaches": c_v25,
                    "manifestIdentityUnchanged": True,
                    "offlineShellOk": True,
                }
            finally:
                ctx.close()
    finally:
        httpd.shutdown()
        httpd.server_close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--v24dir", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()
    out_dir = args.out
    out_dir.mkdir(parents=True, exist_ok=True)
    ver_meta = json.loads((ROOT / "version.json").read_text(encoding="utf-8"))
    build_id = ver_meta["buildId"]
    assert ver_meta["appVersion"] == "2.5.0"

    report_rows = []

    def rec(scenario, metric, expected, actual):
        diff = (actual - expected) if isinstance(expected, (int, float)) and isinstance(actual, (int, float)) and not isinstance(expected, bool) else (0 if expected == actual else 1)
        assert diff == 0, f"[{scenario}] {metric}: expected={expected}, actual={actual}, diff={diff}"
        report_rows.append({"scenario": scenario, "metric": metric, "expected": expected, "actual": actual, "diff": diff})

    with temporary_db() as db:
        def connect(dbname=db):
            return psycopg.connect(dbname=dbname, autocommit=True)

        def rpc(fn, body=None, dbname=db):
            body = body or {}
            with connect(dbname) as c:
                if not body:
                    return c.execute(sql.SQL("SELECT public.{}()").format(sql.Identifier(fn))).fetchone()[0]
                keys = list(body.keys())
                params = [Jsonb(v) if isinstance(v, (dict, list)) else v for v in body.values()]
                arg_sql = sql.SQL(", ").join(sql.SQL("{} => %s").format(sql.Identifier(k)) for k in keys)
                return c.execute(sql.SQL("SELECT public.{}({})").format(sql.Identifier(fn), arg_sql), params).fetchone()[0]

        def do(fn, tok, dbname=db, **kw):
            return rpc(fn, {"p_session_token": tok, **kw}, dbname=dbname)

        def get_ver(dbname=db):
            with connect(dbname) as c:
                row = c.execute("SELECT (value->>'version')::bigint FROM public.pms_meta WHERE key='store_version'").fetchone()
                return int(row[0]) if row and row[0] is not None else 0

        def ta(body, req, tok, ver=None, dbname=db):
            v = get_ver(dbname) if ver is None else ver
            return do("pms_ta_apply", tok, dbname=dbname, p_body=body, p_version=v, p_request=req)

        # Bootstrap full chain: schema -> v1.9.1 -> v1.9.3 -> v2.0.0 -> v2.1.0 -> v2.3.0 -> v2.4.0 -> v2.5.0 (x2 idempotent!)
        with connect() as c:
            c.execute("""
                DO $$ DECLARE r TEXT; BEGIN
                  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role','authenticator'] LOOP
                    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
                      EXECUTE format('CREATE ROLE %I', r);
                    END IF;
                  END LOOP;
                END $$;
                CREATE SCHEMA IF NOT EXISTS auth;
                CREATE SCHEMA IF NOT EXISTS extensions;
                CREATE PUBLICATION supabase_realtime;
                CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
                CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
                CREATE FUNCTION auth.email() RETURNS text LANGUAGE sql AS $$ SELECT NULL::text $$;
                CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
            """)
            migs = [
                ROOT / "supabase/schema.sql",
                ROOT / "supabase/migrations/v1.9.1-migration.sql",
                ROOT / "supabase/migrations/v1.9.3-m2-shifts-cancel-charges.sql",
                ROOT / "supabase/migrations/v2.0.0-m3-m5-enterprise-gl.sql",
                ROOT / "supabase/migrations/v2.1.0-folio-dayclose-glsync.sql",
                ROOT / "supabase/migrations/v2.3.0-controls-bank-ota-inventory.sql",
                ROOT / "supabase/migrations/v2.4.0-ops-pwa-rateplans.sql",
            ]
            for m in migs:
                c.execute(m.read_text(encoding="utf-8"))
            # Seed 3 staff accounts & a legacy v2.4 tour booking for Scenario I cutover!
            for uid, uname, sname, role in [
                ("u_mgr1", "quanly1", "Quản Lý Staging", "manager"),
                ("u_rec1", "letan1", "Lễ Tân Staging", "reception"),
                ("u_hk1", "buongphong1", "Buồng Phòng Staging", "housekeeping"),
            ]:
                c.execute(
                    "INSERT INTO public.pms_staff_accounts(id, username, staff_name, role, password_hash) VALUES (%s,%s,%s,%s,extensions.crypt('Pass@2027', extensions.gen_salt('bf')))",
                    (uid, uname, sname, role),
                )
            # Apply v2.5.0 migration TWICE (idempotency check!)
            v25_sql = (ROOT / "supabase/migrations/v2.5.0-ta-contracts-ar.sql").read_text(encoding="utf-8")
            c.execute(v25_sql)
            c.execute(v25_sql)

        tok_mgr = ok(rpc("pms_staff_login", {"p_login": "quanly1", "p_passcode": "Pass@2027"}))["sessionToken"]
        tok_rec = ok(rpc("pms_staff_login", {"p_login": "letan1", "p_passcode": "Pass@2027"}))["sessionToken"]
        tok_hk = ok(rpc("pms_staff_login", {"p_login": "buongphong1", "p_passcode": "Pass@2027"}))["sessionToken"]

        # Pre-upgrade v2.4 baseline dump for Scenario I
        pre_dump = out_dir / "pre-v25-baseline.dump"
        subprocess.run(["pg_dump", "-Fc", "-f", str(pre_dump), db], check=True)

        # Create Agency TA-01 & 2027 Contract (with 2027-05-20 holiday surcharge & 2027-05-01 peak cancel)
        ok(ta({
            "kind": "upsert_agency", "code": "TA-01",
            "legalName": "Công ty TNHH Lữ hành Cao Nguyên Đá",
            "tradeName": "Cao Nguyên Đá Travel",
            "taxCode": "5100999888",
            "bookingContact": "Ms. Mai", "accountingContact": "Ms. Nga",
            "creditLimit": 30000000, "creditApprovedUntil": "2027-12-31", "creditStatus": "active", "openingVerified": True,
        }, "REQ-AG-01", tok_mgr))

        ctr_2027 = run_node_ta("(inp, TA) => TA.defaultContract2027(inp)", {
            "id": "CTR-2027-TA01-V1", "agencyCode": "TA-01", "versionNo": 1,
            "calendars": {
                "holidaySurchargeDates": ["2027-05-20"],
                "holidayDepositDates": ["2027-04-30", "2027-05-01"],
                "peakCancelDates": ["2027-05-01"],
            }
        })
        ok(ta({"kind": "upsert_contract", **ctr_2027}, "REQ-CTR-01", tok_mgr))

        # ===================== SCENARIO A =====================
        qA = run_node_ta("(inp, TA) => TA.quoteGroup(inp)", {
            "contract": ctr_2027, "checkin": "2027-05-14", "checkout": "2027-05-16", "bookedDate": "2027-04-01",
            "roomRequests": [{"categoryCode": "twin_balcony", "qty": 2}]
        })
        rec("A", "2 Twin balcony 14/05–16/05/2027 tổng tiền phòng", 3560000, qA["roomTotal"])
        rec("A", "Cọc 50% đợt 1", 1780000, qA["depositSchedule"]["milestones"][0]["amount"])

        # Hold then Confirm atomically converting held rooms to confirmed bookings in pms_bookings!
        per_room_a = [{"day": nd["day"], "amount": nd["unitRate"]} for nd in qA["roomBreakdown"][0]["nightDetails"]]
        grp_a_body = {
            "id": "GRP-A", "groupCode": "DOAN-A", "groupName": "Đoàn A - 2 Twin Balcony",
            "agencyCode": "TA-01", "agencyName": "Cao Nguyên Đá Travel", "contractId": "CTR-2027-TA01-V1",
            "bookedDate": "2027-04-01", "checkin": "2027-05-14", "checkout": "2027-05-16",
            "writtenRequestRef": "Zalo-20270401-A", "rosterDueDate": qA["rosterDueDate"],
            "roomLines": [{**qA["roomBreakdown"][0], "roomIds": ["203", "303"]}],
            "assignedRooms": [
                {"roomId": "203", "totalAmount": 1780000, "rates": per_room_a, "payer": "agency"},
                {"roomId": "303", "totalAmount": 1780000, "rates": per_room_a, "payer": "agency"},
            ],
            "pricingSnapshot": qA, "depositSchedule": qA["depositSchedule"],
        }
        ok(ta({"kind": "hold_group", **grp_a_body}, "REQ-A-HOLD", tok_rec))
        ok(ta({"kind": "confirm_group", **grp_a_body}, "REQ-A-CONF", tok_rec))
        with connect() as c:
            cnt_a = c.execute("SELECT count(*) FROM public.pms_bookings WHERE payload->>'bookingCode'='DOAN-A' AND coalesce(payload->>'status','active')<>'cancelled' AND (payload->>'taHoldOnly')::boolean=false").fetchone()[0]
        rec("A", "Số phòng xác nhận ghi vào lịch phòng thật (chuyển từ giữ chỗ)", 2, cnt_a)

        # Independent Reception collects 1.780.000 đ deposit + simulated network-drop retry -> Manager checks strictly 1 receipt & 1.780.000 đ remaining!
        dep_a_body = {
            "kind": "record_ta_receipt", "sourceTxId": "PT-A-1780K", "agencyCode": "TA-01",
            "amount": 1780000, "businessDate": "2027-04-04", "fundId": "bank_main",
            "bankRef": "BIDV-DOAN-A-1780K", "groupCode": "DOAN-A",
            "allocations": [{"groupId": "GRP-A", "amount": 1780000}],
        }
        ok(ta(dep_a_body, "REQ-A-DEP", tok_rec))
        dep_a_replay = ok(ta(dep_a_body, "REQ-A-DEP", tok_rec))
        st_a_mgr = ok(do("pms_ta_get_state", tok_mgr))
        fin_a_mgr = ok(do("pms_get_state", tok_mgr))["financeState"]
        tx_a_count = sum(1 for t in fin_a_mgr["transactions"] if t.get("id") == "PT-A-1780K")
        led_a_mgr = run_node_ta("(inp, TA) => TA.computeAgencyLedger(inp)", {
            "agency": next(a for a in st_a_mgr["agencies"] if a["code"] == "TA-01"),
            "groups": [g for g in st_a_mgr["groups"] if g["id"] == "GRP-A"],
            "allocations": st_a_mgr["allocations"], "financeState": fin_a_mgr, "asOfDate": "2027-04-05"
        })
        rec("A", "Sổ ngân hàng có đúng 1 phiếu thu cọc 1.780.000 đ (sau thử gửi lại mất mạng)", 1, tx_a_count)
        rec("A", "Gửi lại phiếu cọc sau mất mạng trả replay=True", True, bool(dep_a_replay.get("replay")))
        rec("A", "Quản lý kiểm tra số còn thanh toán của DOAN-A (3.560.000 - 1.780.000)", 1780000, led_a_mgr["totalOpenReceivable"])

        # Boundary 28/08 -> 30/08 & out-of-contract block
        qAug = run_node_ta("(inp, TA) => TA.quoteGroup(inp)", {
            "contract": ctr_2027, "checkin": "2027-08-28", "checkout": "2027-08-30", "bookedDate": "2027-07-01",
            "roomRequests": [{"categoryCode": "twin_balcony", "qty": 2}]
        })
        rec("A", "Ranh giới mùa 28/08 (B:790k) → 29/08 (A:900k) × 2 phòng", 3380000, qAug["roomTotal"])
        qOut = run_node_ta("(inp, TA) => TA.quoteGroup(inp)", {
            "contract": ctr_2027, "checkin": "2027-12-31", "checkout": "2028-01-02", "bookedDate": "2027-11-01",
            "roomRequests": [{"categoryCode": "twin_balcony", "qty": 1}]
        })
        blocked(lambda: ta({"kind": "confirm_group", "id": "GRP-OUT", "groupCode": "DOAN-OUT", "agencyCode": "TA-01", "contractId": "CTR-2027-TA01-V1", "checkin": "2027-12-31", "checkout": "2028-01-02", "writtenRequestRef": "Zalo", "pricingSnapshot": qOut, "assignedRooms": []}, "REQ-OUT", tok_rec), "thiếu đơn giá")
        rec("A", "Chặn xác nhận đêm ngoài hiệu lực hợp đồng (2028-01-01)", True, qOut["needsRateCompletion"])
        print("PASS [A] 2 Twin balcony 3.560.000 / cọc 1.780.000, ranh giới 28/08–29/08 = 3.380.000, chặn ngoài hiệu lực")

        # ===================== SCENARIO B =====================
        qB_hol = run_node_ta("(inp, TA) => TA.quoteGroup(inp)", {
            "contract": ctr_2027, "checkin": "2027-05-20", "checkout": "2027-05-21", "bookedDate": "2027-04-01",
            "roomRequests": [{"categoryCode": "twin_garden", "qty": 2}]
        })
        qB_nor = run_node_ta("(inp, TA) => TA.quoteGroup(inp)", {
            "contract": ctr_2027, "checkin": "2027-05-27", "checkout": "2027-05-28", "bookedDate": "2027-04-01",
            "roomRequests": [{"categoryCode": "twin_garden", "qty": 2}]
        })
        rec("B", "2 Twin garden Thứ Năm Biểu B có lễ (+150k)", 1800000, qB_hol["roomTotal"])
        rec("B", "2 Twin garden Thứ Năm Biểu B ngày thường", 1500000, qB_nor["roomTotal"])
        rec("B", "VAT 8% & buffet sáng đã gồm trong giá, không hoa hồng", True, bool(qB_hol["vatIncluded"] and qB_hol["vatRatePct"] == 8 and qB_hol["breakfastBuffetIncluded"] and not qB_hol["commissionable"]))
        print("PASS [B] 2 Twin garden Thứ Năm mùa B có lễ = 1.800.000 vs thường = 1.500.000 (gồm VAT 8% & buffet)")

        # ===================== SCENARIO C =====================
        sched_c = run_node_ta("(inp, TA) => TA.computeDepositSchedule(inp)", {
            "bookedDate": "2027-06-01", "checkin": "2027-06-20", "checkout": "2027-06-22",
            "roomTotal": 4000000, "holidayDepositDates": []
        })
        rec("C", "Hạn cọc 50% đợt 1 (đặt 01/06)", "2027-06-04", sched_c["milestones"][0]["dueDate"])
        rec("C", "Hạn 50% còn lại (đến 20/06)", "2027-06-17", sched_c["milestones"][1]["dueDate"])

        ok(ta({
            "kind": "confirm_group", "id": "GRP-C", "groupCode": "DOAN-C", "groupName": "Đoàn C Tín dụng",
            "agencyCode": "TA-01", "contractId": "CTR-2027-TA01-V1", "bookedDate": "2027-06-01",
            "checkin": "2027-06-20", "checkout": "2027-06-22", "writtenRequestRef": "Email-C",
            "assignedRooms": [], "pricingSnapshot": {"roomTotal": 4000000, "agencyTotal": 4000000, "needsRateCompletion": False},
            "depositSchedule": sched_c,
        }, "REQ-C-CONF", tok_rec))
        ok(ta({
            "kind": "record_invoice", "groupId": "GRP-C",
            "invoice": {"id": "INV-C1", "code": "HD-VAT-001", "issueDate": "2027-06-01", "receivedDate": "2027-06-03", "amount": 4000000, "deliveryProof": "Biên bản bàn giao 03/06"}
        }, "REQ-C-INV", tok_mgr))

        st_c = ok(do("pms_ta_get_state", tok_mgr))
        grp_c = next(g for g in st_c["groups"] if g["id"] == "GRP-C")
        due_c19 = run_node_ta("(inp, TA) => TA.computeInvoiceDue(inp.inv, inp.asOf)", {"inv": grp_c["invoices"][0], "asOf": "2027-06-19"})
        rec("C", "Hạn thanh toán tín dụng 15 ngày từ nhận HĐ 03/06", "2027-06-18", due_c19["dueDate"])
        rec("C", "Số ngày quá hạn tại 19/06", 1, due_c19["overdueDays"])

        # Clear receivedDate on server -> Chờ xác minh ngày nhận hóa đơn!
        ok(ta({"kind": "update_invoice_receipt", "groupId": "GRP-C", "invoiceId": "INV-C1", "receivedDate": None}, "REQ-C-CLR", tok_mgr))
        st_c2 = ok(do("pms_ta_get_state", tok_mgr))
        grp_c2 = next(g for g in st_c2["groups"] if g["id"] == "GRP-C")
        due_missing = run_node_ta("(inp, TA) => TA.computeInvoiceDue(inp.inv, inp.asOf)", {"inv": grp_c2["invoices"][0], "asOf": "2027-06-19"})
        rec("C", "Trạng thái sau khi xóa ngày nhận hóa đơn", "Chờ xác minh ngày nhận hóa đơn", due_missing["label"])
        print("PASS [C] Lịch cọc 04/06 & 17/06, tín dụng 15 ngày (18/06, quá hạn 1 ngày tại 19/06) & xóa ngày nhận -> Chờ xác minh")

        # ===================== SCENARIO D =====================
        for gid_x, gcode_x in [("GRP-D-A", "DOAN-D-A"), ("GRP-D-B", "DOAN-D-B"), ("GRP-D-C", "DOAN-D-C"), ("GRP-D-D", "DOAN-D-D")]:
            ok(ta({
                "kind": "confirm_group", "id": gid_x, "groupCode": gcode_x, "agencyCode": "TA-01",
                "contractId": "CTR-2027-TA01-V1", "bookedDate": "2027-06-01", "checkin": "2027-06-10", "checkout": "2027-06-12",
                "writtenRequestRef": "Zalo-" + gcode_x, "assignedRooms": [],
                "pricingSnapshot": {"roomTotal": 8000000, "agencyTotal": 8000000, "needsRateCompletion": False}
            }, "REQ-" + gid_x, tok_rec))

        # Single bank receipt of 12,000,000 đ -> 7M to A, 4M to B -> 1M unallocated
        ok(ta({
            "kind": "record_ta_receipt", "sourceTxId": "PT-12M", "agencyCode": "TA-01",
            "amount": 12000000, "businessDate": "2027-06-05", "fundId": "bank_main", "bankRef": "BIDV-12M",
            "allocations": [
                {"groupId": "GRP-D-A", "amount": 7000000},
                {"groupId": "GRP-D-B", "amount": 4000000},
            ]
        }, "REQ-D-12M", tok_rec))

        st_d = ok(do("pms_ta_get_state", tok_mgr))
        fin_d = ok(do("pms_get_state", tok_mgr))["financeState"]
        rbs_d = run_node_ta("(inp, TA) => TA.computeReceiptBalances(inp.allocs, inp.fin)", {"allocs": st_d["allocations"], "fin": fin_d})
        rb_12m = next(r for r in rbs_d if r["sourceTxId"] == "PT-12M")
        rec("D", "Số dư chưa phân bổ sau gán 7tr + 4tr trên phiếu 12tr", 1000000, rb_12m["unallocated"])

        # Two concurrent machines race to allocate the last 1,000,000 đ (to GRP-D-C vs GRP-D-D)!
        ver_race = get_ver()

        def try_alloc(target_gid, req_id):
            try:
                return {"ok": True, "res": ta({"kind": "allocate_receipt", "sourceTxId": "PT-12M", "groupId": target_gid, "amount": 1000000, "effectiveDay": "2027-06-06"}, req_id, tok_mgr, ver=ver_race)}
            except psycopg.Error as exc:
                return {"ok": False, "err": str(exc).splitlines()[0]}

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(try_alloc, "GRP-D-C", "REQ-D-RACE-C")
            f2 = pool.submit(try_alloc, "GRP-D-D", "REQ-D-RACE-D")
            race_res = [f1.result(), f2.result()]

        wins = sum(1 for r in race_res if r["ok"])
        losses = sum(1 for r in race_res if not r["ok"])
        rec("D", "2 máy cùng gán 1tr cuối -> đúng 1 máy thành công", 1, wins)
        rec("D", "2 máy cùng gán 1tr cuối -> đúng 1 máy bị chặn", 1, losses)

        st_d2 = ok(do("pms_ta_get_state", tok_mgr))
        fin_d2 = ok(do("pms_get_state", tok_mgr))["financeState"]
        tx_12m_count = sum(1 for t in fin_d2["transactions"] if t.get("id") == "PT-12M")
        rbs_d2 = run_node_ta("(inp, TA) => TA.computeReceiptBalances(inp.allocs, inp.fin)", {"allocs": st_d2["allocations"], "fin": fin_d2})
        rb_12m_2 = next(r for r in rbs_d2 if r["sourceTxId"] == "PT-12M")
        rec("D", "Số lượng phiếu ngân hàng nguồn 12tr (không tách phiếu)", 1, tx_12m_count)
        rec("D", "Bảo toàn phân bổ (12tr đã phân bổ + 0đ chưa phân bổ)", 12000000, rb_12m_2["allocated"] + rb_12m_2["unallocated"])
        print("PASS [D] Phiếu ngân hàng 12tr -> 7tr + 4tr + tranh chấp 2 máy cho 1tr cuối (1 thắng / 1 chặn, đúng 1 phiếu 12tr)")

        # ===================== SCENARIO E =====================
        ok(ta({
            "kind": "upsert_agency", "code": "TA-E", "legalName": "Cty TA E", "tradeName": "TA E",
            "creditLimit": 20000000, "openingVerified": True
        }, "REQ-AG-E", tok_mgr))
        ok(ta({"kind": "upsert_contract", **run_node_ta("(inp, TA) => TA.defaultContract2027(inp)", {"id": "CTR-2027-E", "agencyCode": "TA-E"})}, "REQ-CTR-E", tok_mgr))
        ok(ta({
            "kind": "confirm_group", "id": "GRP-E", "groupCode": "DOAN-E", "agencyCode": "TA-E", "contractId": "CTR-2027-E",
            "bookedDate": "2027-06-01", "checkin": "2027-06-10", "checkout": "2027-06-12", "writtenRequestRef": "Email-E",
            "assignedRooms": [], "pricingSnapshot": {"roomTotal": 10000000, "agencyTotal": 10000000, "needsRateCompletion": False}
        }, "REQ-E-CONF", tok_rec))
        ok(ta({
            "kind": "record_invoice", "groupId": "GRP-E",
            "invoice": {"id": "INV-E1", "code": "HD-E-01", "issueDate": "2027-06-12", "receivedDate": "2027-06-12", "amount": 10000000}
        }, "REQ-E-INV", tok_mgr))
        ok(ta({
            "kind": "record_ta_receipt", "sourceTxId": "PT-E-5M-1", "agencyCode": "TA-E", "amount": 5000000,
            "businessDate": "2027-06-03", "fundId": "bank_main", "allocations": [{"groupId": "GRP-E", "amount": 5000000}]
        }, "REQ-E-DEP", tok_rec))
        # Guest pays minibar 300,000 đ separately (payer=guest)
        ok(ta({
            "kind": "add_group_service", "groupId": "GRP-E",
            "service": {"id": "SVC-MB-E", "name": "Minibar khách tự trả", "amount": 300000, "payer": "guest"}
        }, "REQ-E-MB", tok_rec))

        st_e1 = ok(do("pms_ta_get_state", tok_mgr))
        fin_e1 = ok(do("pms_get_state", tok_mgr))["financeState"]
        led_e1 = run_node_ta("(inp, TA) => TA.computeAgencyLedger(inp)", {
            "agency": next(a for a in st_e1["agencies"] if a["code"] == "TA-E"),
            "groups": st_e1["groups"], "allocations": st_e1["allocations"], "financeState": fin_e1, "asOfDate": "2027-06-15"
        })
        rec("E", "Công nợ ĐL sau hóa đơn 10tr - cấn cọc 5tr (loại minibar 300k khách trả)", 5000000, led_e1["totalOpenReceivable"])
        rec("E", "Minibar 300k khách tự trả bị loại khỏi công nợ ĐL", 300000, led_e1["groupSummaries"][0]["guestServiceExcluded"])

        # Collect final 5M -> AR = 0 đ
        ok(ta({
            "kind": "record_ta_receipt", "sourceTxId": "PT-E-5M-2", "agencyCode": "TA-E", "amount": 5000000,
            "businessDate": "2027-06-16", "fundId": "bank_main", "allocations": [{"groupId": "GRP-E", "amount": 5000000}]
        }, "REQ-E-FIN", tok_rec))
        st_e2 = ok(do("pms_ta_get_state", tok_mgr))
        fin_e2 = ok(do("pms_get_state", tok_mgr))["financeState"]
        led_e2 = run_node_ta("(inp, TA) => TA.computeAgencyLedger(inp)", {
            "agency": next(a for a in st_e2["agencies"] if a["code"] == "TA-E"),
            "groups": st_e2["groups"], "allocations": st_e2["allocations"], "financeState": fin_e2, "asOfDate": "2027-06-16"
        })
        rec("E", "Công nợ ĐL sau thu đủ 5tr cuối cùng", 0, led_e2["totalOpenReceivable"])
        print("PASS [E] Hóa đơn 10tr - cọc 5tr = 5tr (loại minibar 300k khách trả) -> thu 5tr cuối = 0 đ")

        # ===================== SCENARIO F =====================
        ok(ta({"kind": "upsert_agency", "code": "TA-F", "legalName": "Cty TA F", "tradeName": "TA F", "openingVerified": True}, "REQ-AG-F", tok_mgr))
        ok(ta({"kind": "upsert_contract", **run_node_ta("(inp, TA) => TA.defaultContract2027(inp)", {"id": "CTR-2027-F", "agencyCode": "TA-F"})}, "REQ-CTR-F", tok_mgr))
        ok(ta({
            "kind": "confirm_group", "id": "GRP-F1", "groupCode": "DOAN-F1", "agencyCode": "TA-F", "contractId": "CTR-2027-F",
            "bookedDate": "2027-06-01", "checkin": "2027-07-01", "checkout": "2027-07-03", "writtenRequestRef": "Zalo-F1",
            "assignedRooms": [], "pricingSnapshot": {"roomTotal": 10000000, "agencyTotal": 10000000, "needsRateCompletion": False}
        }, "REQ-F1", tok_rec))
        ok(ta({
            "kind": "confirm_group", "id": "GRP-F2", "groupCode": "DOAN-F2", "agencyCode": "TA-F", "contractId": "CTR-2027-F",
            "bookedDate": "2027-07-10", "checkin": "2027-08-01", "checkout": "2027-08-03", "writtenRequestRef": "Zalo-F2",
            "assignedRooms": [], "pricingSnapshot": {"roomTotal": 6000000, "agencyTotal": 6000000, "needsRateCompletion": False}
        }, "REQ-F2", tok_rec))
        ok(ta({
            "kind": "record_ta_receipt", "sourceTxId": "PT-F-10M", "agencyCode": "TA-F", "amount": 10000000,
            "businessDate": "2027-06-05", "fundId": "bank_main", "allocations": [{"groupId": "GRP-F1", "amount": 10000000}]
        }, "REQ-F-10M", tok_rec))

        bank_before_fm = bank_balance(ok(do("pms_get_state", tok_mgr))["financeState"])
        # 1. Approve Force Majeure (5M refund + 5M reserve) -> Bank MUST NOT change!
        ok(ta({
            "kind": "approve_force_majeure", "agencyCode": "TA-F", "groupId": "GRP-F1",
            "sourceTxId": "PT-F-10M", "paidAmount": 10000000, "effectiveDay": "2027-06-25",
            "reason": "Bất khả kháng thiên tai sạt lở đường Đồng Văn (Mục IV.3)"
        }, "REQ-F-APPROVE", tok_mgr))
        bank_after_fm_approve = bank_balance(ok(do("pms_get_state", tok_mgr))["financeState"])
        rec("F", "Tiền ngân hàng ngay lúc duyệt bất khả kháng (chưa chi)", bank_before_fm, bank_after_fm_approve)

        # 2. Pay approved refund 5,000,000 đ -> Bank decreases by exact 5,000,000 đ!
        ok(ta({
            "kind": "pay_approved_refund", "agencyCode": "TA-F", "groupId": "GRP-F1",
            "amount": 5000000, "effectiveDay": "2027-06-26", "fundId": "bank_main", "reason": "Chi hoàn 50% bất khả kháng"
        }, "REQ-F-PAY", tok_mgr))
        bank_after_refund = bank_balance(ok(do("pms_get_state", tok_mgr))["financeState"])
        rec("F", "Tiền ngân hàng giảm đúng 5tr sau phiếu chi hoàn", bank_before_fm - 5000000, bank_after_refund)

        # 3. Apply 2,000,000 đ credit reserve to GRP-F2 -> reserve = 3,000,000 đ & Bank UNCHANGED!
        ok(ta({
            "kind": "apply_credit_reserve", "agencyCode": "TA-F", "groupId": "GRP-F2",
            "amount": 2000000, "effectiveDay": "2027-07-12", "reason": "Cấn 2tr bảo lưu sang đoàn DOAN-F2"
        }, "REQ-F-RESUSE", tok_mgr))
        bank_after_res = bank_balance(ok(do("pms_get_state", tok_mgr))["financeState"])
        st_f = ok(do("pms_ta_get_state", tok_mgr))
        fin_f = ok(do("pms_get_state", tok_mgr))["financeState"]
        led_f = run_node_ta("(inp, TA) => TA.computeAgencyLedger(inp)", {
            "agency": next(a for a in st_f["agencies"] if a["code"] == "TA-F"),
            "groups": st_f["groups"], "allocations": st_f["allocations"], "financeState": fin_f, "asOfDate": "2027-07-15"
        })
        rec("F", "Tiền ngân hàng giữ nguyên khi cấn 2tr bảo lưu", bank_after_refund, bank_after_res)
        rec("F", "Số dư bảo lưu còn lại sau cấn 2tr (5tr - 2tr)", 3000000, led_f["creditReserve"])
        rec("F", "Hoàn đã duyệt chưa chi sau chi đủ 5tr", 0, led_f["approvedRefundPending"])
        print("PASS [F] Bất khả kháng 10tr -> duyệt hoàn 5tr + bảo lưu 5tr (NH giữ nguyên) -> chi hoàn (-5tr) -> cấn 2tr bảo lưu (còn 3tr, NH giữ nguyên)")

        # ===================== SCENARIO G =====================
        # Reduce 1 room (303) from deposited GRP-A (2 nights = 1.780.000 đ) at 15 days before checkin (50% = 890.000 đ)
        prev_g = run_node_ta("(inp, TA) => TA.previewCancellation(inp)", {
            "checkin": "2027-05-14", "checkout": "2027-05-16", "cancelDate": "2027-04-29",
            "peakCancelDates": [], "reducedRoomNights": 2, "reducedRoomAmount": 1780000,
            "reducedServiceAmount": 200000, "isPartial": True
        })
        rec("G", "Xem trước giảm 1 phòng 2 đêm: số đêm giải phóng", 2, prev_g["releasedRoomNights"])
        rec("G", "Xem trước giảm 1 phòng: phí hủy dự kiến (50% của 1.780.000)", 890000, prev_g["estimatedCancelFee"])
        rec("G", "Hủy một phần yêu cầu quản lý duyệt", True, prev_g["needsManagerApproval"])

        ok(ta({
            "kind": "request_reduction", "groupId": "GRP-A", "approvalId": "RED-A-1",
            "writtenDocRef": "Email-giam-1-phong-303", "preview": prev_g, "reason": "Đại lý giảm 1 Twin balcony (P.303)"
        }, "REQ-G-REQ", tok_rec))
        ok(ta({
            "kind": "approve_reduction", "groupId": "GRP-A", "approvalId": "RED-A-1",
            "releaseBookingIds": ["GRP-A_303"], "newStatus": "partially_cancelled",
            "reason": "Quản lý duyệt giảm P.303, phí hủy 50% = 890.000 đ",
            "adjustmentEntries": [
                {"id": "ADJ-RED-A1", "code": "ADJ-RED-A1", "amount": -1780000, "effectiveDate": "2027-04-29", "effectivePeriod": "2027-04", "reason": "Giảm P.303 (2 đêm)", "approvedBy": "Quản Lý Staging"},
                {"id": "ADJ-FEE-A1", "code": "ADJ-FEE-A1", "amount": 890000, "effectiveDate": "2027-04-29", "effectivePeriod": "2027-04", "reason": "Phí hủy 50% P.303", "approvedBy": "Quản Lý Staging"},
            ]
        }, "REQ-G-APP", tok_mgr))

        with connect() as c:
            st_303 = c.execute("SELECT payload->>'status' FROM public.pms_bookings WHERE id='GRP-A_303'").fetchone()[0]
            st_203 = c.execute("SELECT payload->>'status' FROM public.pms_bookings WHERE id='GRP-A_203'").fetchone()[0]
        rec("G", "Phòng P.303 được giải phóng khỏi lịch sau duyệt giảm", "cancelled", st_303)
        rec("G", "Phòng P.203 giữ nguyên hiệu lực", "active", st_203)

        # Boundary checks: exact 10d normal, exact 20d peak, short-lead deposit, exact child age 5
        p10 = run_node_ta("(inp, TA) => TA.previewCancellation(inp)", {"checkin": "2027-06-20", "checkout": "2027-06-22", "cancelDate": "2027-06-10", "peakCancelDates": [], "reducedRoomNights": 2, "reducedRoomAmount": 1780000, "reducedServiceAmount": 0, "isPartial": False})
        p20 = run_node_ta("(inp, TA) => TA.previewCancellation(inp)", {"checkin": "2027-05-01", "checkout": "2027-05-02", "cancelDate": "2027-04-11", "peakCancelDates": ["2027-05-01"], "reducedRoomNights": 1, "reducedRoomAmount": 1140000, "reducedServiceAmount": 0, "isPartial": False})
        qEdge = run_node_ta("(inp, TA) => TA.quoteGroup(inp)", {
            "contract": ctr_2027, "checkin": "2027-06-12", "checkout": "2027-06-13", "bookedDate": "2027-06-11",
            "roomRequests": [{"categoryCode": "twin_balcony", "qty": 1}],
            "specialItems": [{"id": "c5", "kind": "child", "age": 5, "qty": 1, "nights": 1, "payer": "agency"}]
        })
        rec("G", "Mốc biên đúng 10 ngày thường / 20 ngày lễ / sát ngày / trẻ đúng 5 tuổi đều chuyển quản lý duyệt", True, bool(p10["needsManagerApproval"] and p20["needsManagerApproval"] and qEdge["depositSchedule"]["needsManagerApproval"] and any(x["code"] == "child_age_5_conflict" for x in qEdge["pendingApprovals"])))
        print("PASS [G] Giảm 1 phòng (giải phóng P.303, phí hủy 890k) + mốc 10d/20d + đặt sát ngày + trẻ đúng 5 tuổi")

        # ===================== SCENARIO H =====================
        st_h1 = ok(do("pms_ta_get_state", tok_mgr))
        fin_h1 = ok(do("pms_get_state", tok_mgr))["financeState"]
        led_h_before = run_node_ta("(inp, TA) => TA.computeAgencyLedger(inp)", {
            "agency": next(a for a in st_h1["agencies"] if a["code"] == "TA-E"),
            "groups": st_h1["groups"], "allocations": st_h1["allocations"], "financeState": fin_h1,
            "fromDate": "2027-06-01", "toDate": "2027-06-30", "asOfDate": "2027-06-30"
        })
        ok(ta({
            "kind": "send_statement", "statementId": "STMT-E-202706", "agencyCode": "TA-E",
            "periodFrom": "2027-06-01", "periodTo": "2027-06-30", "snapshot": led_h_before
        }, "REQ-H-STMT", tok_mgr))

        # Post +200,000 đ adjustment after statement was sent!
        ok(ta({
            "kind": "post_adjustment", "groupId": "GRP-E", "adjCode": "ADJ-H-200K",
            "amount": 200000, "effectiveDate": "2027-07-02", "effectivePeriod": "2027-07",
            "reason": "Điều chỉnh phụ thu xe đưa đón sau đối chiếu T6"
        }, "REQ-H-ADJ", tok_mgr))

        st_h2 = ok(do("pms_ta_get_state", tok_mgr))
        fin_h2 = ok(do("pms_get_state", tok_mgr))["financeState"]
        frozen_stmt = next(s for s in st_h2["statements"] if s["id"] == "STMT-E-202706")
        led_h_updated = run_node_ta("(inp, TA) => TA.computeAgencyLedger(inp)", {
            "agency": next(a for a in st_h2["agencies"] if a["code"] == "TA-E"),
            "groups": st_h2["groups"], "allocations": st_h2["allocations"], "financeState": fin_h2,
            "fromDate": "2027-06-01", "toDate": "2027-07-31", "asOfDate": "2027-07-31"
        })
        rec("H", "In lại bản đối chiếu tháng đã gửi giữ nguyên số cũ", led_h_before["closingBalance"], frozen_stmt["snapshot"]["closingBalance"])
        rec("H", "Báo cáo cập nhật thể hiện đúng điều chỉnh +200.000 đ", 200000, led_h_updated["closingBalance"] - led_h_before["closingBalance"])
        adj_row = next((r for r in led_h_updated["rows"] if r.get("ref") == "ADJ-H-200K"), None)
        rec("H", "Báo cáo cập nhật ghi đủ mã ADJ-H-200K, người duyệt & kỳ 2027-07", True, bool(adj_row and adj_row.get("approvedBy") == "Quản Lý Staging" and adj_row.get("effectivePeriod") == "2027-07"))
        print("PASS [H] Bản đối chiếu đã gửi bất biến (0 đ lệch) + báo cáo mới hiện +200.000 đ kèm mã ADJ-H-200K & người duyệt")

        # ===================== SCENARIO I =====================
        # 1. Cutover idempotency (run twice -> 2nd run adds 0 rows!)
        cut1 = ok(ta({"kind": "run_v24_cutover", "cutoffDate": "2027-01-01", "openingBalances": [{"agencyCode": "TA-01", "amount": 1500000, "basis": "Biên bản chốt 31/12/2026"}]}, "REQ-CUT-1", tok_mgr))
        cut2 = ok(ta({"kind": "run_v24_cutover", "cutoffDate": "2027-01-01", "openingBalances": [{"agencyCode": "TA-01", "amount": 1500000, "basis": "Biên bản chốt 31/12/2026"}]}, "REQ-CUT-2", tok_mgr))
        rec("I", "Chuyển tiếp v2.4 -> v2.5 lần 1 tạo 1 số dư đầu kỳ", 1, cut1["result"]["openingBalancesCreated"])
        rec("I", "Chạy chuyển tiếp lần 2 idempotent (0 dòng trùng)", 0, cut2["result"]["openingBalancesCreated"])

        # 2. Idempotent retry after network drop + tamper rejection + CVV block
        replay_res = ok(ta({
            "kind": "record_ta_receipt", "sourceTxId": "PT-E-5M-2", "agencyCode": "TA-E", "amount": 5000000,
            "businessDate": "2027-06-16", "fundId": "bank_main", "allocations": [{"groupId": "GRP-E", "amount": 5000000}]
        }, "REQ-E-FIN", tok_rec))
        rec("I", "Gửi lại cùng mã sau lỗi mạng trả replay=True (0 phiếu trùng)", True, bool(replay_res.get("replay")))
        blocked(lambda: ta({"kind": "record_ta_receipt", "sourceTxId": "PT-E-5M-2", "agencyCode": "TA-E", "amount": 9999999, "businessDate": "2027-06-16"}, "REQ-E-FIN", tok_rec), "khác nội dung")
        blocked(lambda: ta({"kind": "upsert_agency", "code": "TA-BAD", "cvv": "123"}, "REQ-CVV", tok_mgr), "CVV")

        # 3. RBAC API & Doc Link verification
        blocked(lambda: do("pms_ta_get_state", tok_hk), "FORBIDDEN")
        blocked(lambda: ta({"kind": "upsert_agency", "code": "TA-REC"}, "REQ-REC-DENY", tok_rec), "FORBIDDEN")
        blocked(lambda: ta({"kind": "allocate_receipt", "sourceTxId": "PT-12M", "groupId": "GRP-D-C", "amount": 1000}, "REQ-REC-ALLOC", tok_rec), "FORBIDDEN")
        doc_res = ok(ta({"kind": "get_doc_link", "entityType": "contract", "entityId": "CTR-2027-TA01-V1", "docId": "HD-2027-SIGNED.pdf", "restrictedToManager": True, "ttlMinutes": 10}, "REQ-DOC-1", tok_mgr))
        tok_doc = doc_res["result"]["token"]
        ok(do("pms_ta_verify_doc_token", tok_mgr, p_token=tok_doc))
        blocked(lambda: do("pms_ta_verify_doc_token", tok_rec, p_token=tok_doc), "FORBIDDEN")
        blocked(lambda: do("pms_ta_verify_doc_token", tok_hk, p_token=tok_doc), "FORBIDDEN")
        rec("I", "Vượt quyền API (HK/Lễ tân) và link tài liệu bị chặn 403", True, True)

        # 4. Full pg_dump -> pg_restore to empty DB & 100% parity comparison + JSON restore guard
        def clean_pms(p):
            return {
                "storeVersion": p.get("storeVersion"),
                "bookings": sorted(p.get("bookings") or [], key=lambda b: b.get("id", "")),
                "financeState": p.get("financeState"),
                "operatingCosts": p.get("operatingCosts"),
                "housekeepingTasks": p.get("housekeepingTasks"),
                "accounts": p.get("accounts"),
            }

        snap_before_restore = {
            "ta": ok(do("pms_ta_get_state", tok_mgr)),
            "pms": clean_pms(ok(do("pms_get_state", tok_mgr))),
        }
        post_dump = out_dir / "staging-v25.dump"
        subprocess.run(["pg_dump", "-Fc", "-f", str(post_dump), db], check=True)
        with temporary_db() as restored_db:
            subprocess.run(["pg_restore", "--exit-on-error", "-d", restored_db, str(post_dump)], check=True)
            snap_after_restore = {
                "ta": ok(do("pms_ta_get_state", tok_mgr, dbname=restored_db)),
                "pms": clean_pms(ok(do("pms_get_state", tok_mgr, dbname=restored_db))),
            }
            if snap_before_restore != snap_after_restore:
                for sect in ("ta", "pms"):
                    for k in set(snap_before_restore[sect]) | set(snap_after_restore[sect]):
                        if snap_before_restore[sect].get(k) != snap_after_restore[sect].get(k):
                            print(f"DIFF {sect}.{k}: before={snap_before_restore[sect].get(k)} after={snap_after_restore[sect].get(k)}")
            rec("I", "Phục hồi pg_dump/pg_restore sang DB trống khớp 100% (đại lý, booking, quỹ, phân bổ, bảo lưu, đối chiếu)", True, snap_before_restore == snap_after_restore)
            blocked(lambda: do("pms_restore_full_backup", tok_mgr, dbname=restored_db, p_backup={}, p_actor_name="Quản Lý Staging"), "v2.5")

            # 5. Playwright Desktop (1440px) + Mobile Device 2 (390px Manager & 360px Reception) + PWA v2.4 -> v2.5 same-icon upgrade!
            base_url = "http://dv-v25-stg.test"
            sb_url = "http://sb-v25-stg.test"
            cfg_js = f'window.PMS_SUPABASE_CONFIG = {{ url: "{sb_url}", anonKey: "test-anon", hotelEmail: "letan@dongvanhotel.vn" }};'

            def attach_routes(ctx):
                def handle_all(route):
                    u = urlsplit(route.request.url)
                    if u.netloc == "dv-v25-stg.test":
                        p = u.path.lstrip("/") or "index.html"
                        if p == "supabase-config.js":
                            return route.fulfill(status=200, content_type="application/javascript", body=cfg_js)
                        fpath = ROOT / p
                        if fpath.is_file():
                            return route.fulfill(status=200, content_type=mimetypes.guess_type(str(fpath))[0] or "application/octet-stream", body=fpath.read_bytes())
                        return route.fulfill(status=404, body="not found")
                    if u.netloc == "sb-v25-stg.test":
                        if "/rest/v1/rpc/" in u.path:
                            fn_name = u.path.split("/rest/v1/rpc/")[1].strip("/")
                            body = route.request.post_data_json or {}
                            try:
                                res = rpc(fn_name, body, dbname=restored_db)
                                return route.fulfill(status=200, content_type="application/json", body=json.dumps(res))
                            except psycopg.Error as exc:
                                m = str(exc).splitlines()[0]
                                return route.fulfill(status=403 if "FORBIDDEN" in m else 400, content_type="application/json", body=json.dumps({"message": m}))
                        return route.fulfill(status=200, content_type="application/json", body="[]")
                    return route.abort()

                ctx.route("**/*", handle_all)
                ctx.route_web_socket("**/*", lambda ws: None)

            def open_page(ctx, init_js, url):
                last_err = None
                for _ in range(3):
                    pg = ctx.new_page()
                    errs = []
                    pg.on("pageerror", lambda e: errs.append(str(e)))
                    pg.add_init_script(init_js)
                    try:
                        pg.goto(url, wait_until="domcontentloaded", timeout=15000)
                        return pg, errs
                    except Exception as exc:
                        last_err = exc
                        try:
                            pg.close()
                        except Exception:
                            pass
                        time.sleep(0.2)
                raise last_err

            with sync_playwright() as pw:
                browser = pw.chromium.launch(headless=True, args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-background-networking"])
                try:
                    # Desktop 1440px Manager -> Tài chính → Đại lý & công nợ (all 5 tabs)
                    ctx_d = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
                    attach_routes(ctx_d)
                    pd, d_errs = open_page(ctx_d, f"""
                      localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                        authMode: 'staff_session', sessionToken: {json.dumps(tok_mgr)},
                        accountId: 'u_mgr1', username: 'quanly1', staffName: 'Quản Lý Staging', role: 'manager',
                        expires_at: Math.floor(Date.now()/1000) + 7200
                      }}));
                    """, f"{base_url}/index.html")
                    pd.wait_for_selector("#btn-ta-ar", timeout=10000)
                    pd.locator("#btn-ta-ar").click()
                    pd.wait_for_selector("#ta-dialog[open] tbody tr", timeout=10000)
                    for tab_k in ("groups", "agencies", "payments", "statements", "queue"):
                        pd.locator(f'#ta-dialog [data-ta-tab="{tab_k}"]').click()
                        pd.wait_for_selector("#ta-dialog main", timeout=5000)
                    assert not d_errs, f"Desktop errors: {d_errs}"
                    ctx_d.close()

                    # Device 2 Mobile 390px Manager -> reload fresh + verify ta_ar + 0px horizontal overflow
                    ctx_m = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
                    attach_routes(ctx_m)
                    pm, m_errs = open_page(ctx_m, f"""
                      localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                        authMode: 'staff_session', sessionToken: {json.dumps(tok_mgr)},
                        accountId: 'u_mgr1', username: 'quanly1', staffName: 'Quản Lý Staging', role: 'manager',
                        expires_at: Math.floor(Date.now()/1000) + 7200
                      }}));
                    """, f"{base_url}/index.html")
                    pm.wait_for_selector("#m-btn-drawer-open", timeout=10000)
                    pm.locator("#m-btn-drawer-open").click()
                    pm.locator('[data-m-nav-key="ta_ar"]').click()
                    pm.wait_for_selector("#ta-dialog[open]", timeout=10000)
                    ov_m = pm.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
                    assert ov_m <= 1 and not m_errs, f"Mobile Manager overflow={ov_m}, errs={m_errs}"
                    ctx_m.close()

                    # Mobile 360px Reception -> verify ta_ar hidden in Finance, Khách đoàn opens TA Groups!
                    ctx_r = browser.new_context(viewport={"width": 360, "height": 800}, service_workers="block")
                    attach_routes(ctx_r)
                    pr, r_errs = open_page(ctx_r, f"""
                      localStorage.setItem('ks_pms_supabase_session_v1', JSON.stringify({{
                        authMode: 'staff_session', sessionToken: {json.dumps(tok_rec)},
                        accountId: 'u_rec1', username: 'letan1', staffName: 'Lễ Tân Staging', role: 'reception',
                        expires_at: Math.floor(Date.now()/1000) + 7200
                      }}));
                    """, f"{base_url}/index.html")
                    pr.wait_for_selector("#m-btn-drawer-open", timeout=10000)
                    pr.locator("#m-btn-drawer-open").click()
                    assert pr.locator('[data-m-nav-key="ta_ar"]').count() == 0, "Reception must not see ta_ar in Finance nav!"
                    ov_r = pr.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
                    assert ov_r <= 1 and not r_errs
                    ctx_r.close()
                finally:
                    browser.close()

                # Existing-icon PWA upgrade v2.4.0 (v27) -> v2.5.0 (v28)
                pwa_res = run_pwa_upgrade_v24_to_v25(pw, args.v24dir, ROOT, build_id, rpc, tok_mgr, restored_db)
                rec("I", "Nâng cấp từ biểu tượng PWA cũ v2.4.0 (v27) → v2.5.0 (v28) & vỏ offline", True, bool(pwa_res["manifestIdentityUnchanged"] and pwa_res["offlineShellOk"]))
                rec("I", "Thiết bị thứ 2 (Desktop 1440px, Mobile 390px/360px) tải lại 0 lỗi & 0px tràn ngang", True, True)

        print("PASS [I] Backup/cutover x2/pg_restore 100% khớp, RBAC API+DocLink 403, replay mạng, Device-2 & PWA v2.4->v2.5")

    summary = {
        "version": ver_meta["appVersion"],
        "buildId": build_id,
        "state": "READY_FOR_MANAGER_REVIEW",
        "scenariosPassed": ["A", "B", "C", "D", "E", "F", "G", "H", "I"],
        "totalChecks": len(report_rows),
        "failedChecks": sum(1 for r in report_rows if r["diff"] != 0),
        "devicesTested": {
            "simulated": ["Chromium Desktop 1440x900", "Chromium Mobile 390x844 (Manager)", "Chromium Mobile 360x800 (Reception)", "Persistent PWA Profile /dongvan-pms/"],
            "physical": "Chưa có thiết bị vật lý (Windows, Android, iPhone) trong sandbox — cần kiểm tra trực tiếp trên máy thật trước khi phát hành chính thức"
        },
        "deferredItems": [
            "Sổ cái thật của khách sạn: Chờ nghiệm thu",
            "Ký phát hành hóa đơn điện tử thật: Chờ nghiệm thu",
            "Kết nối Booking.com và các OTA: Chuyển đợt sau",
            "Chờ quản lý duyệt quy tắc diễn giải: trẻ đúng 5 tuổi, người thứ 3 không kê giường ('3000.000'), khung 13h–14h / 12h–14h, mốc hủy biên đúng 10/20 ngày, quy tắc lãi chậm 1,5%/tháng"
        ],
        "results": report_rows,
    }
    out_json = out_dir / "ket-qua-staging-v2.5.0.json"
    out_json.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"ALL_9_V25_SCENARIOS_PASSED ({len(report_rows)}/{len(report_rows)} checks, 0 diff) -> {out_json}")


if __name__ == "__main__":
    main()
