import json
import os
import shutil
import subprocess
import tempfile
import time
import urllib.request
from playwright.sync_api import sync_playwright

ROOT = "/home/antigravity/hotel-manager"
SCREENSHOT_DIR = "/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/331ae503-d7c8-444a-b7ed-46d7771df17a/scratch"


def start_server(port, db_path):
    env = os.environ.copy()
    env["PORT"] = str(port)
    env["HOST"] = "127.0.0.1"
    env["PMS_DB_PATH"] = db_path
    env["PMS_AUTH_REQUIRED"] = "true"
    env["PMS_SEED_ON_EMPTY"] = "false"
    proc = subprocess.Popen(
        ["node", "server/index.js"],
        cwd=ROOT,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    url = f"http://127.0.0.1:{port}"
    for _ in range(40):
        try:
            with urllib.request.urlopen(f"{url}/api/health", timeout=1) as resp:
                if resp.status == 200:
                    return proc, url
        except Exception:
            time.sleep(0.15)
    raise RuntimeError(f"Server on port {port} failed to start")


def api_req(url, method, path, body=None, cookie=""):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if cookie:
        headers["Cookie"] = cookie
    req = urllib.request.Request(f"{url}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=10) as resp:
        set_cookie = resp.headers.get("Set-Cookie", "")
        next_cookie = set_cookie.split(";")[0] if set_cookie else cookie
        return resp.status, json.loads(resp.read().decode("utf-8")), next_cookie


def ui_login(page, username, passcode):
    page.wait_for_selector("#auth-overlay.open", timeout=12000)
    page.fill("#auth-username", username)
    page.fill("#auth-passcode", passcode)
    page.click("#auth-submit")
    page.wait_for_selector("#auth-overlay.open", state="detached", timeout=12000)


def seed_rich_source(url):
    _, _, sa_cookie = api_req(url, "POST", "/api/auth/login", {"username": "tranbinh25102003", "passcode": "2510"})
    api_req(url, "POST", "/api/accounts", {"username": "lt_a", "staffName": "Lễ tân A", "role": "reception", "passcode": "3333"}, sa_cookie)
    api_req(url, "POST", "/api/accounts", {"username": "lt_b", "staffName": "Lễ tân B", "role": "reception", "passcode": "4444"}, sa_cookie)
    _, _, lta = api_req(url, "POST", "/api/auth/login", {"username": "lt_a", "passcode": "3333"})
    _, _, ltb = api_req(url, "POST", "/api/auth/login", {"username": "lt_b", "passcode": "4444"})

    api_req(url, "POST", "/api/finance/opening-balance", {"fundId": "cash_frontdesk", "amount": 2000000, "asOfDate": "2026-11-01"}, sa_cookie)
    api_req(url, "POST", "/api/finance/opening-balance", {"fundId": "bank_main", "amount": 10000000, "asOfDate": "2026-11-01"}, sa_cookie)

    _, g1, _ = api_req(url, "POST", "/api/bookings", {
        "booking": {
            "roomId": "101", "guestName": "Đoàn E2E", "groupCode": "E2E-GRP",
            "checkin": "2026-11-25", "checkout": "2026-11-27", "totalAmount": 1500000, "paidAmount": 0,
            "confirmationPdf": {"name": "confirm.pdf", "size": 32, "dataUrl": "data:application/pdf;base64,JVBERi0xLjQK"}
        }
    }, sa_cookie)
    api_req(url, "POST", "/api/bookings", {
        "booking": {
            "roomId": "102", "guestName": "Đoàn E2E", "groupCode": "E2E-GRP",
            "checkin": "2026-11-25", "checkout": "2026-11-27", "totalAmount": 1500000, "paidAmount": 0
        }
    }, sa_cookie)
    _, s1, _ = api_req(url, "POST", "/api/bookings", {
        "booking": {"roomId": "104", "guestName": "Khách Lẻ E2E", "checkin": "2026-11-25", "checkout": "2026-11-26", "totalAmount": 1200000, "paidAmount": 0}
    }, sa_cookie)

    _, sh, _ = api_req(url, "POST", "/api/finance/shifts/open", {"fundId": "cash_frontdesk", "shiftLabel": "Ca sáng E2E"}, lta)
    api_req(url, "POST", "/api/finance/transactions", {"txType": "customer_payment", "entityType": "group", "groupCode": "E2E-GRP", "bookingId": g1["booking"]["id"], "amount": 1000000, "fundId": "cash_frontdesk", "paymentMethod": "cash", "receivedDate": "2026-11-25"}, lta)
    api_req(url, "POST", "/api/finance/transactions", {"txType": "customer_payment", "entityType": "single", "bookingId": s1["booking"]["id"], "amount": 600000, "fundId": "cash_frontdesk", "paymentMethod": "cash", "receivedDate": "2026-11-25"}, lta)
    api_req(url, "POST", "/api/finance/transactions", {"txType": "customer_refund", "entityType": "single", "bookingId": s1["booking"]["id"], "amount": 200000, "fundId": "cash_frontdesk", "paymentMethod": "cash", "receivedDate": "2026-11-25", "reason": "Hoàn cọc E2E"}, sa_cookie)
    api_req(url, "POST", "/api/finance/transfers", {"fromFundId": "cash_frontdesk", "toFundId": "bank_main", "amount": 500000, "receivedDate": "2026-11-25", "note": "Nộp về NH"}, sa_cookie)

    _, inv, _ = api_req(url, "POST", "/api/finance/supplier-invoices", {
        "supplierName": "NCC E2E", "voucherNo": "HD-E2E-1", "accountingMonth": "2026-11",
        "invoiceDate": "2026-11-20", "dueDate": "2026-11-30",
        "lines": [{"costItemId": "electricity", "description": "Điện T11", "amount": 3000000}]
    }, sa_cookie)
    api_req(url, "POST", f"/api/finance/supplier-invoices/{inv['invoice']['id']}/payments", {
        "amount": 1200000, "expectedRemaining": 3000000, "fundId": "bank_main", "paymentMethod": "bank_transfer", "receivedDate": "2026-11-25"
    }, sa_cookie)

    api_req(url, "POST", f"/api/finance/shifts/{sh['shift']['id']}/close", {"countedCash": 2900000}, lta)
    api_req(url, "POST", f"/api/finance/shifts/{sh['shift']['id']}/confirm", {"receivedCash": 2900000}, ltb)
    return sa_cookie


import socket


def get_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def main():
    tmp_dir = tempfile.mkdtemp(prefix="dongvan-e2e-v190-")
    procs = []
    try:
        p1, url_src = start_server(get_free_port(), os.path.join(tmp_dir, "src.db"))
        p2, url_dst_pc = start_server(get_free_port(), os.path.join(tmp_dir, "dst_pc.db"))
        p3, url_dst_mob = start_server(get_free_port(), os.path.join(tmp_dir, "dst_mob.db"))
        procs.extend([p1, p2, p3])

        seed_rich_source(url_src)

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--disable-dev-shm-usage", "--disable-gpu"])

            # 1. DESKTOP: Export v5 JSON from Server 1
            ctx = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True, service_workers="block")
            page = ctx.new_page()
            console_errors = []
            page.on("pageerror", lambda e: (console_errors.append(str(e)), print("PAGEERROR:", e)))
            page.goto(url_src, wait_until="domcontentloaded")
            ui_login(page, "tranbinh25102003", "2510")

            # Open Backup & Restore modal from sidebar nav and download PC backup JSON
            page.click("#btn-open-backup-restore")
            page.wait_for_selector("#backup-restore-modal.open", timeout=8000)
            with page.expect_download(timeout=10000) as dl_info:
                page.click("#btn-backup-json")
            pc_backup_path = os.path.join(tmp_dir, "pc_backup.json")
            dl_info.value.save_as(pc_backup_path)
            with open(pc_backup_path, "r", encoding="utf-8") as f:
                pc_json = json.load(f)
            assert pc_json["version"] == 5, f"Expected v5 backup, got {pc_json.get('version')}"
            assert len(pc_json["bookings"]) == 3
            assert len(pc_json["financeState"]["transactions"]) == 5
            assert "password_hash" not in json.dumps(pc_json)
            ctx.close()

            # 2. DESKTOP: Upload v5 JSON into Empty Server 2 -> Inspect Preview Modal -> Confirm -> Verify 0 đ diff!
            ctx2 = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
            page2 = ctx2.new_page()
            page2.on("pageerror", lambda e: console_errors.append(str(e)))
            page2.goto(url_dst_pc, wait_until="domcontentloaded")
            ui_login(page2, "tranbinh25102003", "2510")
            page2.click("#btn-open-backup-restore")
            page2.wait_for_selector("#backup-restore-modal.open", timeout=8000)
            page2.set_input_files("#input-restore-json", pc_backup_path)
            page2.wait_for_selector("#restore-preview-modal.open", timeout=8000)
            assert "v5" in page2.inner_text("#rp-version")
            assert "5 phiếu" in page2.inner_text("#rp-tx-count")
            assert "2.900.000" in page2.inner_text("#rp-fund-cash")
            assert "9.300.000" in page2.inner_text("#rp-fund-bank")
            assert "2.800.000" in page2.inner_text("#rp-ar-total")
            assert "1.800.000" in page2.inner_text("#rp-ap-total")

            os.makedirs(SCREENSHOT_DIR, exist_ok=True)
            page2.screenshot(path=os.path.join(SCREENSHOT_DIR, "v190_desktop_restore_preview.png"))

            page2.click("#btn-confirm-restore-preview")
            page2.wait_for_selector("#restore-preview-modal.open", state="detached", timeout=10000)

            # Reload and open Cashbook to verify authoritative persisted balances
            page2.reload(wait_until="domcontentloaded")
            page2.wait_for_selector("#btn-open-cashbook", timeout=10000)
            page2.click("#btn-open-cashbook")
            page2.wait_for_selector("#cashbook-modal.open", timeout=8000)
            assert "2.900.000" in page2.inner_text("#cb-bal-cash_frontdesk")
            assert "9.300.000" in page2.inner_text("#cb-bal-bank_main")

            # 3. DESKTOP: Legacy v3 Backup (missing financeState) -> Amber Warning -> Confirm -> Existing 5 vouchers preserved!
            v3_path = os.path.join(tmp_dir, "legacy_v3.json")
            with open(v3_path, "w", encoding="utf-8") as f:
                json.dump({"version": 3, "bookings": pc_json["bookings"]}, f)
            page2.click("#btn-close-cashbook")
            page2.click("#btn-open-backup-restore")
            page2.wait_for_selector("#backup-restore-modal.open", timeout=8000)
            page2.set_input_files("#input-restore-json", v3_path)
            page2.wait_for_selector("#restore-preview-modal.open", timeout=8000)
            preview_text = page2.inner_text("#restore-preview-body")
            assert "GIỮ NGUYÊN" in preview_text, "v3 preview MUST warn that existing financeState will be preserved"
            page2.click("#btn-confirm-restore-preview")
            page2.wait_for_selector("#restore-preview-modal.open", state="detached", timeout=10000)
            page2.reload(wait_until="domcontentloaded")
            page2.wait_for_selector("#btn-open-cashbook", timeout=10000)
            page2.click("#btn-open-cashbook")
            page2.wait_for_selector("#cashbook-modal.open", timeout=8000)
            assert "2.900.000" in page2.inner_text("#cb-bal-cash_frontdesk"), "v3 restore MUST NOT wipe existing cashbook!"
            ctx2.close()

            # 4. MOBILE 360px: Export v5 JSON from Server 1 & Restore to Empty Server 3 + Check Zero Horizontal Overflow!
            ctx_m1 = browser.new_context(viewport={"width": 360, "height": 780}, is_mobile=True, has_touch=True, accept_downloads=True, service_workers="block")
            pm1 = ctx_m1.new_page()
            pm1.goto(url_src, wait_until="domcontentloaded")
            ui_login(pm1, "tranbinh25102003", "2510")
            pm1.click('[data-m-tab="more"]')
            pm1.wait_for_selector("#m-menu-backup-json", state="visible", timeout=8000)
            with pm1.expect_download(timeout=10000) as dl_mob:
                pm1.click("#m-menu-backup-json")
            mob_backup_path = os.path.join(tmp_dir, "mob_backup.json")
            dl_mob.value.save_as(mob_backup_path)
            with open(mob_backup_path, "r", encoding="utf-8") as f:
                mob_json = json.load(f)
            assert mob_json["version"] == 5 and len(mob_json["financeState"]["transactions"]) == 5
            ctx_m1.close()

            ctx_m2 = browser.new_context(viewport={"width": 360, "height": 780}, is_mobile=True, has_touch=True, service_workers="block")
            pm2 = ctx_m2.new_page()
            pm2.goto(url_dst_mob, wait_until="domcontentloaded")
            ui_login(pm2, "tranbinh25102003", "2510")
            pm2.click('[data-m-tab="more"]')
            pm2.wait_for_selector("#m-menu-restore-json", state="visible", timeout=8000)
            pm2.set_input_files("#m-input-restore-json", mob_backup_path)
            pm2.wait_for_selector("#restore-preview-modal.open", timeout=8000)
            pm2.wait_for_timeout(250)
            overflow = pm2.evaluate("() => document.documentElement.scrollWidth > document.documentElement.clientWidth")
            assert not overflow, "Mobile 360px Restore Preview modal must have ZERO horizontal overflow"
            pm2.screenshot(path=os.path.join(SCREENSHOT_DIR, "v190_mobile_360_restore_preview.png"))
            pm2.click("#btn-confirm-restore-preview")
            pm2.wait_for_selector("#restore-preview-modal.open", state="detached", timeout=10000)
            # Verify via API that empty Server 3 now matches 100%
            _, _, sa3 = api_req(url_dst_mob, "POST", "/api/auth/login", {"username": "tranbinh25102003", "passcode": "2510"})
            _, st3, _ = api_req(url_dst_mob, "GET", "/api/state", None, sa3)
            assert len(st3["bookings"]) == 3 and len(st3["financeState"]["transactions"]) == 5
            ctx_m2.close()

            # 5. LOAD-STATE GUARD: Simulate /api/state failure -> "Không tải được sổ" shown, NEVER fake 0 đ, write buttons disabled!
            ctx_err = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
            p_err = ctx_err.new_page()
            p_err.goto(url_src, wait_until="domcontentloaded")
            ui_login(p_err, "tranbinh25102003", "2510")
            # Now intercept /api/state with 500 on reload so session loads into error state
            p_err.route("**/api/state", lambda route: route.fulfill(status=500, content_type="application/json", body='{"ok":false,"error":"DB unreachable"}'))
            p_err.reload(wait_until="domcontentloaded")
            p_err.wait_for_function(
                "() => (document.getElementById('kpi-month-paid')?.textContent || '').includes('Không tải được sổ')",
                timeout=10000
            )
            kpi_text = p_err.inner_text("#kpi-month-paid")
            assert "Không tải được sổ" in kpi_text, f"Expected load error label, got: {kpi_text}"
            p_err.click("#btn-open-cashbook")
            p_err.wait_for_selector("#cashbook-modal.open", timeout=8000)
            assert "Không tải được sổ" in p_err.inner_text("#cb-pending-intents-bar")
            assert p_err.is_disabled("#btn-cb-open-transfer"), "Transfer button MUST be disabled when ledger failed to load!"
            assert p_err.is_disabled("#btn-cb-open-opening"), "Opening balance button MUST be disabled when ledger failed to load!"
            assert p_err.is_disabled("#btn-cb-open-reconcile"), "Reconcile button MUST be disabled when ledger failed to load!"
            assert p_err.is_disabled("#btn-cb-open-adjust"), "Adjust button MUST be disabled when ledger failed to load!"
            ctx_err.close()

            assert not console_errors, f"Unexpected page errors: {console_errors}"
            browser.close()

        print("E2E_FINANCE_SYNC_BACKUP_PASS")
    finally:
        for pr in procs:
            try:
                pr.terminate()
                pr.wait(timeout=5)
            except Exception:
                try:
                    pr.kill()
                except Exception:
                    pass
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
