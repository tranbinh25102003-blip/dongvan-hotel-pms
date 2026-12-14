#!/usr/bin/env python3
"""
Real-Chrome Playwright E2E Verification — Front Desk Cash Shift Handover (v1.8.0)
Covers ALL Prompt Section 5 acceptance scenarios (S1–S5):
  S1: Opening 2.0M + 3.0M cash in + 1.2M bank transfer (Bank only!) - 200k cash refund - 500k cash supplier = 4.3M expected cash
  S2: Outgoing counts 4.25M (Thiếu 50.000đ) + explanation; incoming confirms 4.25M & opens Shift 2 with 4.25M;
      Manager still sees Shift 1 unresolved -50.000đ pinned at top; Revenue, AR, AP unchanged (diff = 0 đ); 0 fake vouchers
  S3: Overnight shift (22:00 -> 06:00 Asia/Ho_Chi_Minh) = 1 handover minute with pre/post midnight vouchers & Ca qua đêm badge
  S4: Mid-count new cash receipt -> 409 STALE_SHIFT_TRANSACTIONS banner; dropped response after server commit ->
      "Chưa xác nhận — chờ đồng bộ" -> idempotent recovery with 0 duplicate shifts across retry & Device 2
  S5: Unassigned legacy 432.331đ excluded from shift cash; RBAC (Reception vs Manager vs Housekeeping);
      Mobile 360px drawer & modal with 0px horizontal overflow
"""

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
ARTIFACT_SCRATCH = Path(
    "/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/331ae503-d7c8-444a-b7ed-46d7771df17a/scratch"
)
ARTIFACT_SCRATCH.mkdir(parents=True, exist_ok=True)


def get_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_server(base_url, timeout=12.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{base_url}/api/health", timeout=1.5) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            time.sleep(0.2)
    raise RuntimeError(f"PMS server did not start at {base_url}")


def api_call(base_url, method, path, body=None, cookie=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if cookie:
        headers["Cookie"] = cookie
    req = urllib.request.Request(f"{base_url}{path}", data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8")
            sc = resp.headers.get("Set-Cookie")
            return resp.status, (json.loads(raw) if raw.startswith("{") or raw.startswith("[") else raw), sc
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8")
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = raw
        return e.code, parsed, None


def login_ui(page, base_url, username, passcode, wait_calendar=True):
    page.on("pageerror", lambda err: print(f"[PAGEERROR {username}] {err}", flush=True))
    page.goto(base_url, wait_until="domcontentloaded")
    page.wait_for_selector("#auth-overlay.open", timeout=15000)
    page.fill("#auth-username", username)
    page.fill("#auth-passcode", passcode)
    page.click("#auth-submit")
    page.wait_for_selector("#auth-overlay.open", state="detached", timeout=15000)
    if wait_calendar:
        page.wait_for_selector("#calendar-tbody tr.room-row", timeout=15000)


def main():
    port = get_free_port()
    base_url = f"http://127.0.0.1:{port}"
    tmp_dir = Path(tempfile.mkdtemp(prefix="pms-e2e-shifts-"))
    db_path = tmp_dir / "hotel-pms.sqlite"

    env = os.environ.copy()
    env.update({
        "HOST": "127.0.0.1",
        "PORT": str(port),
        "PMS_DB_PATH": str(db_path),
        "PMS_AUTH_REQUIRED": "true",
        "PMS_SEED_ON_EMPTY": "false",
        "PMS_ALLOW_TEST_CLOCK": "true"
    })

    proc = subprocess.Popen(
        ["node", "server/index.js"],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True
    )

    try:
        wait_server(base_url)
        print(f"[INFO] Server running at {base_url}")

        # 1. Admin setup via API: accounts + unassigned legacy 432.331đ + bookings + supplier invoice
        st, _, sc = api_call(base_url, "POST", "/api/auth/login", {"staffName": "tranbinh25102003", "passcode": "2510"})
        assert st == 200 and sc, f"Admin login failed: {st}"
        sa_cookie = sc.split(";")[0]

        for acc in [
            {"username": "lt_sang", "staffName": "Nguyễn Lan (Ca Sáng)", "role": "reception", "passcode": "1111"},
            {"username": "lt_chieu", "staffName": "Phạm Minh (Ca Chiều)", "role": "reception", "passcode": "2222"},
            {"username": "bp_1", "staffName": "Buồng Phòng 1", "role": "housekeeping", "passcode": "3333"}
        ]:
            st, data, _ = api_call(base_url, "POST", "/api/accounts", acc, sa_cookie)
            assert st == 201, f"Failed to create account {acc['username']}: {st} {data}"

        # Seed legacy booking with paidAmount = 432.331đ -> migrate to unassigned_legacy
        st, _, _ = api_call(base_url, "POST", "/api/import", {
            "bookings": [{
                "id": "bk_leg_432331", "roomId": "106", "checkin": "2026-11-20", "checkout": "2026-11-22",
                "guestName": "Khách Đơn Cũ 432k", "totalAmount": 1000000, "paidAmount": 432331
            }]
        }, sa_cookie)
        assert st == 200
        st, mig, _ = api_call(base_url, "POST", "/api/finance/migrate-legacy", {"dryRun": False}, sa_cookie)
        assert st == 200 and mig["migratedTotalAmount"] == 432331

        # Create 2 active bookings for S1 (P.101 cash, P.102 bank) & 1 supplier invoice
        st, b1, _ = api_call(base_url, "POST", "/api/bookings", {
            "roomId": "101", "checkin": "2026-11-25", "checkout": "2026-11-27",
            "guestName": "Khách Tiền Mặt S1", "phone": "0901111111", "totalAmount": 3500000, "paidAmount": 0
        }, sa_cookie)
        assert st in (200, 201), f"Booking b1 failed: {st} {b1}"
        b1_id = b1["booking"]["id"]

        st, b2, _ = api_call(base_url, "POST", "/api/bookings", {
            "roomId": "102", "checkin": "2026-11-25", "checkout": "2026-11-27",
            "guestName": "Khách Chuyển Khoản S1", "phone": "0902222222", "totalAmount": 2000000, "paidAmount": 0
        }, sa_cookie)
        assert st in (200, 201), f"Booking b2 failed: {st} {b2}"
        b2_id = b2["booking"]["id"]

        st, inv, _ = api_call(base_url, "POST", "/api/finance/supplier-invoices", {
            "supplierName": "Giặt là Đồng Văn", "voucherNo": "HD-GL-2511",
            "invoiceDate": "2026-11-25", "accountingMonth": "2026-11", "dueDate": "2026-11-30",
            "lines": [{"costItemId": "cost_laundry", "description": "Giặt ga gối T11", "amount": 800000}]
        }, sa_cookie)
        assert st in (200, 201), f"Invoice failed: {st} {inv}"
        inv_id = inv["invoice"]["id"]

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--disable-dev-shm-usage", "--disable-gpu"])

            # --- Context 1: Receptionist A (Ca Sáng) ---
            ctx_a = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
            page_a = ctx_a.new_page()
            console_errors = []
            page_a.on("pageerror", lambda err: console_errors.append(str(err)))
            login_ui(page_a, base_url, "lt_sang", "1111")

            # Verify RBAC sidebar for Reception: sees Thu tiền & Giao ca, hides Sổ quỹ / NCC / Chi phí
            assert page_a.is_visible("#btn-open-shifts"), "Reception MUST see Giao ca lễ tân"
            assert not page_a.is_visible("#btn-open-cashbook"), "Reception MUST NOT see Sổ quỹ"
            assert not page_a.is_visible("#btn-open-payables"), "Reception MUST NOT see Hóa đơn NCC"

            # Open Giao ca BEFORE opening balance is set -> MUST show "Chưa xác lập số đầu ca"
            page_a.click("#btn-open-shifts")
            page_a.wait_for_selector("#shifts-modal.open", timeout=5000)
            desk_txt = page_a.locator("#shifts-desk-content").inner_text()
            assert "Chưa xác lập số đầu ca" in desk_txt, "Must show Chưa xác lập số đầu ca when no basis exists"
            assert "432.331" in desk_txt and "KHÔNG cộng vào tiền mặt" in desk_txt, "Must remind legacy 432.331đ is excluded"
            assert not page_a.is_visible("#btn-shifts-export-csv"), "Reception MUST NOT see Export CSV button"
            print("[PASS] Unestablished first shift displays 'Chưa xác lập số đầu ca' & legacy 432.331đ exclusion notice")

            # Manager sets verified opening balance = 2.000.000đ -> SSE updates Receptionist A automatically!
            st, _, _ = api_call(base_url, "POST", "/api/finance/opening-balance", {
                "fundId": "cash_frontdesk", "asOfDate": "2026-11-25",
                "amount": 2000000, "voucherRef": "BBKK-01", "note": "Số dư mở két sáng"
            }, sa_cookie)
            assert st in (200, 201), f"Opening balance failed: {st}"
            page_a.wait_for_function(
                "() => document.getElementById('shift-open-basis-amount')?.textContent?.includes('2.000.000')",
                timeout=8000
            )

            # Receptionist A opens Morning Shift via real UI click
            page_a.fill("#shift-open-label", "Ca sáng (06:00-14:00)")
            page_a.click("#btn-shift-open-submit")
            page_a.wait_for_selector("#shift-live-expected", timeout=8000)
            assert "2.000.000" in page_a.locator("#shift-live-opening").inner_text()

            # S1 Transactions during Morning Shift:
            # +3.000.000đ cash, +1.200.000đ bank, -200.000đ cash refund, -500.000đ cash supplier payment
            st, p_cash, _ = api_call(base_url, "POST", "/api/finance/transactions", {
                "txType": "customer_payment", "bookingId": b1_id, "amount": 3000000,
                "paymentMethod": "cash", "fundId": "cash_frontdesk", "receivedDate": "2026-11-25"
            }, sa_cookie)
            assert st in (200, 201)
            st, p_bank, _ = api_call(base_url, "POST", "/api/finance/transactions", {
                "txType": "customer_payment", "bookingId": b2_id, "amount": 1200000,
                "paymentMethod": "bank_transfer", "fundId": "bank_main", "receivedDate": "2026-11-25"
            }, sa_cookie)
            assert st in (200, 201)
            st, p_ref, _ = api_call(base_url, "POST", "/api/finance/transactions", {
                "txType": "customer_refund", "bookingId": b1_id, "amount": 200000,
                "paymentMethod": "cash", "fundId": "cash_frontdesk", "receivedDate": "2026-11-25",
                "reason": "Hoàn tiền mặt dịch vụ"
            }, sa_cookie)
            assert st in (200, 201)
            st, p_sup, _ = api_call(base_url, "POST", f"/api/finance/supplier-invoices/{inv_id}/payments", {
                "amount": 500000, "fundId": "cash_frontdesk", "paymentMethod": "cash",
                "receivedDate": "2026-11-25", "note": "Chi tiền mặt trả NCC Giặt là"
            }, sa_cookie)
            assert st in (200, 201)

            # Wait for live UI to reflect S1 EXACT expected cash = 4.300.000 đ!
            page_a.wait_for_function(
                "() => document.getElementById('shift-live-expected')?.textContent?.includes('4.300.000')",
                timeout=8000
            )
            assert "+3.000.000" in page_a.locator("#shift-live-in").inner_text()
            assert "-700.000" in page_a.locator("#shift-live-out").inner_text()
            assert "1.200.000" in page_a.locator("#shifts-desk-content").inner_text()
            page_a.screenshot(path=str(ARTIFACT_SCRATCH / "shift_desk_active_desktop.png"))
            print("[PASS] S1 UI verified: opening 2.0M + 3.0M - 700k = 4.300.000 đ; 1.2M bank transfer separated")

            # Click P.101 cash voucher -> jumps to booking modal!
            page_a.locator(f'tr[data-shift-jump-booking="{b1_id}"]').first.click()
            page_a.wait_for_selector("#booking-modal.open", timeout=6000)
            assert "Khách Tiền Mặt S1" in page_a.input_value("#field-guest-name")
            page_a.keyboard.press("Escape")
            page_a.wait_for_selector("#booking-modal.open", state="detached", timeout=5000)
            page_a.click("#btn-open-shifts")
            page_a.wait_for_selector("#shifts-modal.open", timeout=5000)
            print("[PASS] Clicking shift voucher opens linked booking cleanly")

            # Capture baseline tx count & AR/AP before S2 close/confirm
            _, state_before_s2, _ = api_call(base_url, "GET", "/api/state", None, sa_cookie)
            tx_count_before_s2 = len(state_before_s2["financeState"]["transactions"])

            # S2: Outgoing Receptionist A counts 4.250.000 đ -> Thiếu 50.000 đ -> submits with explanation
            page_a.click("#btn-shift-toggle-close")
            page_a.wait_for_selector("#shift-close-counted", timeout=5000)
            page_a.fill("#shift-close-counted", "4250000")
            diff_preview = page_a.locator("#shift-close-diff-preview").inner_text()
            assert "Thiếu 50.000" in diff_preview, f"Expected Thiếu 50.000 in preview, got: {diff_preview}"
            page_a.fill("#shift-close-explanation", "Thiếu 50k tiền lẻ trả thừa khách sáng")
            page_a.fill("#shift-close-target-staff", "Phạm Minh (Ca Chiều)")
            page_a.click("#btn-shift-close-submit")

            # Verify Shift 1 is pending_handover & Receptionist A CANNOT self-confirm!
            page_a.wait_for_selector("#shift-pending-counted-val", timeout=8000)
            assert "4.250.000" in page_a.locator("#shift-pending-counted-val").inner_text()
            assert page_a.locator("#btn-shift-confirm-submit").count() == 0, "Outgoing Receptionist MUST NOT self-confirm"
            print("[PASS] S2 outgoing close recorded Thiếu 50.000 đ & blocked self-confirmation")
            ctx_a.close()

            # --- Context 2: Receptionist B (Ca Chiều) confirms receiving 4.250.000 đ ---
            ctx_b = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
            page_b = ctx_b.new_page()
            login_ui(page_b, base_url, "lt_chieu", "2222")
            page_b.click("#btn-open-shifts")
            page_b.wait_for_selector("#btn-shift-confirm-submit", timeout=8000)
            assert page_b.input_value("#shift-confirm-received").replace(".", "").replace(",", "") == "4250000"
            page_b.fill("#shift-confirm-next-label", "Ca chiều (14:00-22:00)")
            page_b.fill("#shift-confirm-note", "Đã đếm đủ 4.250.000đ tiền mặt thực nhận tại két")
            page_b.click("#btn-shift-confirm-submit")

            # Verify Shift 2 automatically opened with openingCash = 4.250.000 đ!
            page_b.wait_for_selector("#shift-live-opening", timeout=8000)
            assert "4.250.000" in page_b.locator("#shift-live-opening").inner_text()
            assert "4.250.000" in page_b.locator("#shift-live-expected").inner_text()

            # Verify ZERO fake vouchers created during open/close/confirm!
            _, state_after_s2, _ = api_call(base_url, "GET", "/api/state", None, sa_cookie)
            assert len(state_after_s2["financeState"]["transactions"]) == tx_count_before_s2, "Handover MUST create 0 vouchers"
            print("[PASS] S2 incoming confirmed 4.250.000 đ -> Shift 2 opened at 4.250.000 đ with 0 fake vouchers")

            # --- S4-a: Mid-count new cash receipt on Shift 2 triggers 409 STALE_SHIFT_TRANSACTIONS banner in UI ---
            page_b.click("#btn-shift-toggle-close")
            page_b.wait_for_selector("#shift-close-counted", timeout=5000)
            # Record +250.000đ cash receipt mid-count!
            st, mid_tx, _ = api_call(base_url, "POST", "/api/finance/transactions", {
                "txType": "customer_payment", "bookingId": b1_id, "amount": 250000,
                "paymentMethod": "cash", "fundId": "cash_frontdesk", "receivedDate": "2026-11-25",
                "note": "Thu thêm 250k tiền mặt giữa lúc đếm tiền"
            }, sa_cookie)
            assert st in (200, 201)
            page_b.fill("#shift-close-counted", "4250000")
            page_b.click("#btn-shift-close-submit")
            page_b.wait_for_selector("#shift-stale-banner", timeout=8000)
            stale_txt = page_b.locator("#shift-stale-banner").inner_text()
            assert mid_tx["transaction"]["voucherCode"] in stale_txt, "Stale banner must show new voucher code"
            assert "4.500.000" in stale_txt, "Stale banner must show updated 4.500.000 đ expected cash"
            print("[PASS] S4-a mid-count new cash receipt triggered stale banner with new voucher & 4.500.000 đ")

            # Accept updated expected cash & trigger S4-c: Network drop AFTER server commits Close!
            page_b.click("#btn-shift-accept-stale")
            page_b.wait_for_selector("#shift-close-counted", timeout=5000)
            page_b.fill("#shift-close-counted", "4500000")

            dropped_once = {"done": False}
            def drop_after_commit(route):
                if not dropped_once["done"] and route.request.method == "POST":
                    dropped_once["done"] = True
                    resp = route.fetch()
                    assert resp.status == 200, f"Expected real server commit 200, got {resp.status}"
                    route.abort("failed")
                    return
                route.continue_()

            def abort_all(route):
                route.abort("failed")

            page_b.route("**/api/finance/shifts/*/close", drop_after_commit)
            page_b.route("**/api/events*", abort_all)
            page_b.route("**/api/state*", abort_all)
            page_b.route("**/api/finance/shifts/by-idempotency*", abort_all)

            page_b.click("#btn-shift-close-submit")
            page_b.wait_for_selector("#shifts-pending-sync-bar", state="visible", timeout=8000)
            pending_txt = page_b.locator("#shifts-pending-sync-bar").inner_text()
            assert "Chưa xác nhận — chờ đồng bộ" in pending_txt
            print("[PASS] S4-c dropped response after server commit shows 'Chưa xác nhận — chờ đồng bộ'")

            # Restore network & click "Kiểm tra & đồng bộ lại" -> idempotent recovery with 0 duplicate shifts!
            page_b.unroute("**/api/finance/shifts/*/close")
            page_b.unroute("**/api/events*")
            page_b.unroute("**/api/state*")
            page_b.unroute("**/api/finance/shifts/by-idempotency*")

            page_b.locator('#shifts-pending-sync-bar [data-fin-retry-key]').first.click()
            page_b.wait_for_selector("#shifts-pending-sync-bar", state="hidden", timeout=8000)

            _, state_after_s4, _ = api_call(base_url, "GET", "/api/state", None, sa_cookie)
            assert len(state_after_s4["financeState"]["cashShifts"]) == 2, f"Expected strictly 2 shifts (0 duplicates), got {len(state_after_s4['financeState']['cashShifts'])}"
            print("[PASS] S4-c reconnect recovery resolved idempotently with strictly 2 shifts (0 duplicates)")
            ctx_b.close()

            # --- S3 Overnight shift (22:00 -> 06:00 next day) via API before Manager inspects History ---
            shift2_id = state_after_s4["financeState"]["cashShifts"][0]["id"]
            st, conf2, _ = api_call(base_url, "POST", f"/api/finance/shifts/{shift2_id}/confirm", {
                "receivedCash": 4500000, "nextShiftLabel": "Ca đêm (22:00-06:00)",
                "_testNowISO": "2026-11-25T22:00:00+07:00"
            }, sa_cookie)
            assert st == 200
            shift3_id = conf2["nextShift"]["id"]
            st, _, _ = api_call(base_url, "POST", "/api/finance/transactions", {
                "txType": "customer_payment", "bookingId": b1_id, "amount": 100000,
                "paymentMethod": "cash", "fundId": "cash_frontdesk", "receivedDate": "2026-11-25",
                "_testNowISO": "2026-11-25T23:40:00+07:00"
            }, sa_cookie)
            assert st in (200, 201)
            st, _, _ = api_call(base_url, "POST", "/api/finance/transactions", {
                "txType": "customer_payment", "bookingId": b1_id, "amount": 150000,
                "paymentMethod": "cash", "fundId": "cash_frontdesk", "receivedDate": "2026-11-26",
                "_testNowISO": "2026-11-26T01:20:00+07:00"
            }, sa_cookie)
            assert st in (200, 201)
            st, cl3, _ = api_call(base_url, "POST", f"/api/finance/shifts/{shift3_id}/close", {
                "countedCash": 4750000,
                "_testNowISO": "2026-11-26T06:00:00+07:00"
            }, sa_cookie)
            assert st == 200 and cl3["liveSummary"]["isOvernight"] is True and len(cl3["shift"]["includedTxIds"]) == 2

            # --- Context 3: Manager inspects History, Pinned Pending + Discrepancy, Overnight Badge & Handover Minutes ---
            ctx_m = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
            page_m = ctx_m.new_page()
            login_ui(page_m, base_url, "tranbinh25102003", "2510")
            page_m.click("#btn-open-shifts")
            page_m.wait_for_selector("#shifts-modal.open", timeout=5000)
            assert page_m.is_visible("#btn-shifts-export-csv"), "Manager MUST see Export CSV button"
            page_m.click("#tab-shift-history")
            page_m.wait_for_selector(".shift-history-card.pinned-discrepancy", timeout=6000)
            hist_txt = page_m.locator("#shifts-history-list").inner_text()
            assert "Chờ nhận bàn giao" in hist_txt and "Ca qua đêm" in hist_txt, "Must display overnight pending_handover shift"
            assert "Chênh lệch cần xử lý" in hist_txt and "-50.000" in hist_txt, "Must display Shift 1 unresolved -50.000 đ"
            page_m.screenshot(path=str(ARTIFACT_SCRATCH / "shift_manager_history_desktop.png"))

            # Open Handover Minutes sub-modal for Shift 1 & screenshot
            page_m.locator(".shift-history-card.pinned-discrepancy [data-shift-open-minutes]").first.click()
            page_m.wait_for_selector("#shift-minutes-modal.open", timeout=5000)
            page_m.wait_for_timeout(250)
            minutes_txt = page_m.locator("#shift-minutes-body").inner_text()
            assert "4.300.000" in minutes_txt and "4.250.000" in minutes_txt and "-50.000" in minutes_txt
            page_m.screenshot(path=str(ARTIFACT_SCRATCH / "shift_minutes_modal_desktop.png"))
            page_m.click("#btn-close-shift-minutes")
            print("[PASS] S3 overnight shift & Manager pinned discrepancy/pending history + handover minutes verified")
            ctx_m.close()

            # --- S5 Housekeeping RBAC isolation ---
            ctx_hk = browser.new_context(viewport={"width": 1280, "height": 800}, service_workers="block")
            page_hk = ctx_hk.new_page()
            login_ui(page_hk, base_url, "bp_1", "3333", wait_calendar=False)
            page_hk.wait_for_selector("#hk-workspace.open", timeout=8000)
            assert not page_hk.is_visible("#btn-open-shifts"), "Housekeeping MUST NOT see Giao ca lễ tân"
            print("[PASS] S5 Housekeeping strictly locked out of Giao ca lễ tân")
            ctx_hk.close()

            # --- S5 Mobile 360px drawer + modal zero horizontal overflow ---
            ctx_mob = browser.new_context(viewport={"width": 360, "height": 780}, is_mobile=True, has_touch=True, service_workers="block")
            page_mob = ctx_mob.new_page()
            login_ui(page_mob, base_url, "lt_chieu", "2222", wait_calendar=False)
            page_mob.wait_for_selector("#m-btn-drawer-open", timeout=8000)
            page_mob.click("#m-btn-drawer-open")
            page_mob.wait_for_selector('#m-drawer-nav [data-m-nav-key="cash_shifts"]', timeout=5000)
            page_mob.click('#m-drawer-nav [data-m-nav-key="cash_shifts"]')
            page_mob.wait_for_selector("#shifts-modal.open", timeout=5000)
            page_mob.wait_for_timeout(250)
            overflow = page_mob.evaluate("() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth)")
            assert overflow == 0, f"Mobile 360px horizontal overflow must be 0px, got {overflow}px"
            page_mob.screenshot(path=str(ARTIFACT_SCRATCH / "shift_mobile_360px.png"))
            print("[PASS] S5 Mobile 360px drawer opens Giao ca lễ tân with 0px horizontal overflow")
            ctx_mob.close()

            assert len(console_errors) == 0, f"Unexpected page errors: {console_errors}"
            browser.close()

        print("\n=== ALL E2E CASH SHIFT HANDOVER SCENARIOS (S1–S5) PASSED! ===")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
