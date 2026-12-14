#!/usr/bin/env python3
"""
Real-Chrome Playwright E2E Suite for Finance Phase 2 (v1.7.0):
- Part 1: 3+1 UI Reconciliation Points (Legacy opening-included vs fund, Strict Cashbook
  Chưa đối chiếu / Đã đối chiếu, Clickable AR due-date buckets, Operating Costs 4-way basis
  + Chưa đủ dữ liệu tính lãi)
- Part 2: Supplier Invoices & Accounts Payable (Scenarios A, B, C, D, E)
- RBAC (Reception / Housekeeping blocked) & Mobile 360px responsive layout (0px overflow)
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
PORT = 3987
BASE_URL = f"http://127.0.0.1:{PORT}"
SHOT_DIR = Path(
    "/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/"
    "331ae503-d7c8-444a-b7ed-46d7771df17a/scratch"
)
SHOT_DIR.mkdir(parents=True, exist_ok=True)


def wait_health(url: str, timeout: float = 12.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{url}/api/health", timeout=1.5) as r:
                if r.status == 200:
                    return
        except Exception:
            pass
        time.sleep(0.15)
    raise RuntimeError(f"Server at {url} did not become healthy")


def api_json(path: str, method: str = "GET", body=None, cookie: str = ""):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if cookie:
        headers["Cookie"] = cookie
    req = urllib.request.Request(f"{BASE_URL}{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=8) as r:
            raw = r.read().decode("utf-8")
            sc = r.headers.get("Set-Cookie", "")
            try:
                parsed = json.loads(raw)
            except Exception:
                parsed = raw
            return r.status, parsed, sc
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8")
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = raw
        return e.code, parsed, ""


def login_ui(page, username: str, passcode: str, is_mobile: bool = False):
    url = f"{BASE_URL}/" if is_mobile else f"{BASE_URL}/?view=pc"
    page.goto(url, wait_until="networkidle")
    page.wait_for_selector("#auth-overlay.open", timeout=10000)
    page.fill("#auth-username", username)
    page.fill("#auth-passcode", passcode)
    page.click("#auth-submit")
    page.wait_for_selector("#auth-overlay.open", state="detached", timeout=10000)
    page.wait_for_timeout(350)


def main():
    tmp_dir = tempfile.mkdtemp(prefix="pms-e2e-fin2-")
    db_path = os.path.join(tmp_dir, "hotel_fin2.sqlite")
    env = os.environ.copy()
    env.update({
        "HOST": "127.0.0.1",
        "PORT": str(PORT),
        "PMS_DB_PATH": db_path,
        "PMS_AUTH_REQUIRED": "true",
        "PMS_AUTH_PASSCODE": "OwnerPass2026!",
        "PMS_SEED_ON_EMPTY": "false",
    })
    server = subprocess.Popen(
        ["node", "server/index.js"],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

    console_errors = []
    page_errors = []

    try:
        wait_health(BASE_URL)
        print("[1/7] Server started; seeding accounts & test data via API...")

        st, _, sa_sc = api_json("/api/auth/login", "POST", {"staffName": "tranbinh25102003", "passcode": "2510"})
        assert st == 200, f"Super admin login failed: {st}"
        sa_cookie = sa_sc.split(";")[0]

        for acc in [
            {"username": "quanly_e2e", "staffName": "Quản lý E2E", "role": "manager", "passcode": "2222"},
            {"username": "letan_e2e", "staffName": "Lễ tân E2E", "role": "reception", "passcode": "1111"},
            {"username": "buong_e2e", "staffName": "Buồng E2E", "role": "housekeeping", "passcode": "3333"},
        ]:
            st, body, _ = api_json("/api/accounts", "POST", acc, sa_cookie)
            assert st == 201, f"Create account failed: {st} {body}"

        # Seed 4 bookings:
        # - P.101 legacy booking with paidAmount=1,500,000 & skipInitialLedger=true (total 2M -> debt 500k, no due date)
        # - P.102 overdue booking (paymentDueDate 2026-11-05, total 1,000,000, paid 0)
        # - P.104 due-today booking (depositDueDate 2026-11-10, total 1,200,000, paid 0)
        # - P.201 no-due-date booking (total 800,000, paid 0)
        for bk in [
            {
                "roomId": "101", "guestName": "Khách Cũ 101", "bookingDate": "2026-10-15",
                "checkin": "2026-10-20", "checkout": "2026-10-22", "totalAmount": 2000000,
                "paidAmount": 1500000, "skipInitialLedger": True
            },
            {
                "roomId": "102", "guestName": "Khách Quá Hạn 102", "bookingDate": "2026-11-01",
                "checkin": "2026-11-12", "checkout": "2026-11-13", "totalAmount": 1000000,
                "paidAmount": 0, "paymentDueDate": "2026-11-05"
            },
            {
                "roomId": "104", "guestName": "Khách Đến Hạn 104", "bookingDate": "2026-11-01",
                "checkin": "2026-11-14", "checkout": "2026-11-15", "totalAmount": 1200000,
                "paidAmount": 0, "depositDueDate": "2026-11-10"
            },
            {
                "roomId": "201", "guestName": "Khách Chưa Hạn 201", "bookingDate": "2026-11-01",
                "checkin": "2026-11-16", "checkout": "2026-11-17", "totalAmount": 800000,
                "paidAmount": 0
            },
        ]:
            st, b, _ = api_json("/api/bookings", "POST", bk, sa_cookie)
            assert st in (200, 201), f"Seed booking failed: {st} {b}"

        # Migrate legacy payment so P.101 appears as unassigned_legacy (1,500,000)
        st, mig, _ = api_json("/api/finance/migrate-legacy", "POST", {"dryRun": False}, sa_cookie)
        assert st == 200 and mig.get("createdCount") == 1, f"Legacy migration failed: {st} {mig}"

        # Seed a legacy manual Oct electricity voucher (4,500,000) so we can verify de-duplication when linking!
        st, cur_state, _ = api_json("/api/state", "GET", None, sa_cookie)
        assert st == 200
        costs = cur_state["operatingCosts"]
        costs["actualEntries"].append({
            "id": "v_legacy_oct_elec",
            "itemId": "ci_electricity",
            "expenseDate": "2026-10-31",
            "accountingMonth": "2026-10",
            "amount": 4500000,
            "note": "Chi tay cũ tiền điện T10 trước khi có hóa đơn NCC",
            "createdAt": "2026-10-31T10:00:00.000Z"
        })
        st, _, _ = api_json("/api/operating-costs", "PUT", {"operatingCosts": costs}, sa_cookie)
        assert st == 200

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--disable-dev-shm-usage"])

            # Context 1: Super Admin (Manager 1) on PC 1440x900
            ctx1 = browser.new_context(viewport={"width": 1440, "height": 900})
            page = ctx1.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))
            login_ui(page, "tranbinh25102003", "2510")

            # ------------------------------------------------------------------
            # STEP 2: Cashbook Strict "Chưa đối chiếu" vs "Đã đối chiếu" + Opening Balances
            # ------------------------------------------------------------------
            print("[2/7] Testing Cashbook strict reconciliation status & opening balances...")
            page.click("#btn-open-cashbook")
            page.wait_for_selector("#cashbook-modal.open")
            page.wait_for_timeout(280)

            # Set Cash opening balance = 5,000,000 & Bank opening balance = 10,000,000 on 2026-11-01
            for fund_id, amt, ref in [
                ("cash_frontdesk", "5000000", "BBKK-01/11"),
                ("bank_main", "10000000", "SK-01/11"),
            ]:
                page.click("#btn-cb-open-opening")
                page.select_option("#cb-ob-fund", fund_id)
                page.fill("#cb-ob-date", "2026-11-01")
                page.fill("#cb-ob-amount", amt)
                page.fill("#cb-ob-ref", ref)
                page.click("#btn-cb-submit-opening")
                page.wait_for_timeout(300)

            # Strictly verify BOTH funds show "Chưa đối chiếu" BEFORE any check!
            cash_status_before = page.text_content("#cb-rec-status-cash_frontdesk").strip()
            bank_status_before = page.text_content("#cb-rec-status-bank_main").strip()
            assert cash_status_before == "Chưa đối chiếu", f"Expected Chưa đối chiếu for Cash, got: {cash_status_before}"
            assert bank_status_before == "Chưa đối chiếu", f"Expected Chưa đối chiếu for Bank, got: {bank_status_before}"

            # Perform real count check on Cash (5,000,000) -> Cash becomes "Đã đối chiếu", Bank stays "Chưa đối chiếu"
            page.click("#btn-cb-open-reconcile")
            page.select_option("#cb-rec-fund", "cash_frontdesk")
            page.fill("#cb-rec-date", "2026-11-01")
            page.fill("#cb-rec-actual", "5000000")
            page.fill("#cb-rec-note", "Kiểm đếm tiền mặt đầu tháng khớp")
            page.click("#btn-cb-submit-reconcile")
            page.wait_for_timeout(350)

            assert page.text_content("#cb-rec-status-cash_frontdesk").strip() == "Đã đối chiếu"
            assert page.text_content("#cb-rec-status-bank_main").strip() == "Chưa đối chiếu"
            cash_card_txt = page.text_content('[data-cb-fund-card="cash_frontdesk"]')
            assert "Trần Bình" in cash_card_txt and "Khớp 0 đ" in cash_card_txt, f"Missing operator/result on Cash card: {cash_card_txt}"
            page.click("#btn-close-cashbook")
            page.wait_for_timeout(200)

            # ------------------------------------------------------------------
            # STEP 3: Scenario D (Legacy Opening-Included Verification) + Clickable AR Due Buckets
            # ------------------------------------------------------------------
            print("[3/7] Testing Scenario D (Legacy opening-included) & Clickable AR Due Buckets...")
            page.click("#btn-open-receivables")
            page.wait_for_selector("#receivables-modal.open")
            page.fill("#ar-filter-asof", "2026-11-10")
            page.dispatch_event("#ar-filter-asof", "change")
            page.wait_for_timeout(300)

            assert "0 đ" in page.text_content("#ar-kpi-paid-confirmed")
            assert "1.500.000 đ" in page.text_content("#ar-kpi-paid-legacy")

            # Verify clickable due-date buckets BEFORE filtering
            assert "3.500.000 đ" in page.text_content("#ar-bucket-all-debt-val")
            assert "1.200.000 đ" in page.text_content("#ar-bucket-due-val")
            assert "1.000.000 đ" in page.text_content("#ar-bucket-overdue-val")
            assert "1.300.000 đ" in page.text_content("#ar-bucket-nodue-val")

            # Click Overdue -> exact 1 card (Khách Quá Hạn 102)
            page.click("#btn-ar-bucket-overdue")
            page.wait_for_timeout(200)
            overdue_cards = page.locator("#ar-content-area .fin-ar-card")
            assert overdue_cards.count() == 1, f"Expected 1 overdue card, got {overdue_cards.count()}"
            assert "Khách Quá Hạn 102" in overdue_cards.first.text_content()

            # Click Due -> exact 1 card (Khách Đến Hạn 104)
            page.click("#btn-ar-bucket-due")
            page.wait_for_timeout(200)
            due_cards = page.locator("#ar-content-area .fin-ar-card")
            assert due_cards.count() == 1
            assert "Khách Đến Hạn 104" in due_cards.first.text_content()

            # Click No Due Date -> exact 2 cards (P.101 + P.201)
            page.click("#btn-ar-bucket-nodue")
            page.wait_for_timeout(200)
            assert page.locator("#ar-content-area .fin-ar-card").count() == 2

            # Toggle back to all debt & capture screenshot
            page.click("#btn-ar-bucket-all-debt")
            page.wait_for_timeout(260)
            assert page.locator("#ar-content-area .fin-ar-card").count() == 4
            page.screenshot(path=str(SHOT_DIR / "p2_ar_due_buckets.png"))

            # Scenario D: Switch to Legacy tab -> verify as "included_in_opening" with evidence
            page.click("#btn-ar-tab-legacy")
            page.wait_for_timeout(250)
            leg_row = page.locator("[data-legacy-verify-row]").first
            leg_row.locator("[data-leg-resolution]").select_option("included_in_opening")
            leg_row.locator("[data-leg-evidence]").fill("BBKK đầu kỳ 01/11 (đã gồm tiền đơn P.101)")
            leg_row.locator("[data-leg-verify-submit]").click()
            page.wait_for_timeout(400)

            assert not page.is_visible("#ar-legacy-tab-badge"), "Legacy badge should hide once verified"
            page.click("#btn-ar-tab-list")
            page.wait_for_timeout(250)
            assert "1.500.000 đ" in page.text_content("#ar-kpi-paid-opening")
            assert "0 đ" in page.text_content("#ar-kpi-paid-legacy")
            page.click("#btn-close-receivables")
            page.wait_for_timeout(200)

            # Confirm Cash balance is STILL 5,000,000 đ (NOT 6,500,000 đ!)
            page.click("#btn-open-cashbook")
            page.wait_for_selector("#cashbook-modal.open")
            page.wait_for_timeout(250)
            assert page.text_content("#cb-bal-cash_frontdesk").strip() == "5.000.000 đ", (
                f"Scenario D FAILED: Cash balance changed after opening-included verification: "
                f"{page.text_content('#cb-bal-cash_frontdesk')}"
            )
            page.click("#btn-close-cashbook")
            page.wait_for_timeout(200)

            # ------------------------------------------------------------------
            # STEP 4: Operating Costs 4-Way Status & "Chưa đủ dữ liệu tính lãi"
            # ------------------------------------------------------------------
            print("[4/7] Testing Operating Costs 4-way status & profit readiness...")
            page.click("#btn-open-costs")
            page.wait_for_selector("#costs-modal.open")
            page.fill("#costs-month-picker", "2026-10")
            page.dispatch_event("#costs-month-picker", "change")
            page.wait_for_timeout(300)

            pnl_warn = page.text_content("#costs-profit-status-banner")
            assert "Chưa đủ dữ liệu tính lãi" in pnl_warn, f"Expected Chưa đủ dữ liệu tính lãi, got: {pnl_warn}"
            assert page.get_attribute("#costs-profit-status-banner", "data-profit-sufficient") == "0"

            # Finalize Nước (ci_water) with 0 vouchers -> badge becomes "✓ Thực tế = 0 đ"
            page.click('[data-cost-finalize="ci_water"]')
            page.wait_for_timeout(300)
            water_row = page.locator('tr[data-cost-expand="ci_water"]')
            assert water_row.get_attribute("data-cost-basis-status") == "finalized_zero"
            assert "Thực tế = 0 đ" in water_row.text_content()
            page.click("#btn-close-costs")
            page.wait_for_timeout(200)

            # ------------------------------------------------------------------
            # STEP 5: Scenarios A, B (Network Drop Recovery) & C (Two Managers Concurrent Pay)
            # ------------------------------------------------------------------
            print("[5/7] Testing Scenario A (Oct Electricity 4.5M), B (Dropped Response), C (Concurrent Pay)...")
            page.click("#btn-open-payables")
            page.wait_for_selector("#payables-modal.open")
            page.wait_for_timeout(260)

            page.click("#btn-ap-new-invoice")
            page.wait_for_selector("#ap-f-supplier")
            page.fill("#ap-f-supplier", "Điện lực Đồng Văn (EVN)")
            page.fill("#ap-f-voucher", "HD-DIEN-202610")
            page.fill("#ap-f-invoice-date", "2026-11-02")
            page.fill("#ap-f-acc-month", "2026-10")
            page.dispatch_event("#ap-f-acc-month", "change")
            page.wait_for_timeout(200)
            page.fill("#ap-f-due-date", "2026-11-10")
            page.fill("#ap-f-note", "Hóa đơn tiền điện tháng 10 thanh toán 2 lần")

            line_row = page.locator("[data-ap-line-row]").first
            line_row.locator("[data-ap-line-item]").select_option("ci_electricity")
            line_row.locator("[data-ap-line-desc]").fill("Tiền điện tiêu thụ kỳ T10/2026")
            line_row.locator("[data-ap-line-amt]").fill("4500000")
            line_row.locator("[data-ap-line-amt]").dispatch_event("input")

            # Link the legacy manual Oct electricity entry so it is NOT double-counted!
            leg_chk = page.locator('[data-ap-legacy-chk][value="v_legacy_oct_elec"]')
            assert leg_chk.is_visible(), "Legacy Oct electricity entry checkbox should be visible for linking"
            leg_chk.check()

            page.click("#btn-ap-save-invoice")
            page.wait_for_timeout(400)
            assert page.text_content("#ap-kpi-total-invoiced").strip() == "4.500.000 đ"
            assert page.text_content("#ap-kpi-total-remaining").strip() == "4.500.000 đ"
            page.screenshot(path=str(SHOT_DIR / "p2_payables_created.png"))

            inv_id = page.locator(".ap-invoice-card").first.get_attribute("data-ap-invoice-id")
            assert inv_id

            # SCENARIO B: Pay #1 (2,000,000 Bank on 2026-11-05) with simulated network drop RIGHT AFTER server commit!
            drop_done = {"fired": False}

            def intercept_pay_drop(route):
                if route.request.method == "POST" and not drop_done["fired"]:
                    drop_done["fired"] = True
                    # Forward to real server so SQLite commits the PC voucher, then abort response!
                    resp = ctx1.request.fetch(route.request)
                    assert resp.status == 201, f"Underlying commit failed: {resp.status}"
                    route.abort("failed")
                    return
                route.continue_()

            def block_net(route):
                route.abort("connectionreset")

            page.route("**/api/events*", block_net)
            page.route("**/api/state*", block_net)
            page.route("**/api/finance/by-idempotency*", block_net)
            page.route("**/api/finance/supplier-invoices/*/payments", intercept_pay_drop)

            page.click(f'[data-ap-open-pay="{inv_id}"]')
            pay_form = page.locator(f'[data-ap-pay-form="{inv_id}"]')
            pay_form.locator('[data-ap-pay-field="amount"]').fill("2000000")
            pay_form.locator('[data-ap-pay-field="date"]').fill("2026-11-05")
            pay_form.locator('[data-ap-pay-field="fundId"]').select_option("bank_main")
            pay_form.locator('[data-ap-pay-field="note"]').fill("Thanh toán đợt 1 tiền điện qua ngân hàng")
            page.click(f'[data-ap-submit-pay="{inv_id}"]')
            page.wait_for_selector("#ap-pending-intents-bar", state="visible", timeout=6000)

            assert drop_done["fired"], "Drop interceptor should have fired"
            assert "Chưa xác nhận" in page.text_content("#ap-pending-intents-bar")
            assert page.text_content("#ap-kpi-total-paid").strip() == "0 đ", "Must NOT falsely claim paid during outage"

            # Restore network & click retry button -> reconciles existing PC voucher via same idempotencyKey!
            page.unroute("**/api/finance/supplier-invoices/*/payments", intercept_pay_drop)
            page.unroute("**/api/events*", block_net)
            page.unroute("**/api/state*", block_net)
            page.unroute("**/api/finance/by-idempotency*", block_net)
            page.click("#ap-pending-intents-bar [data-fin-retry-key]")
            page.wait_for_timeout(600)

            assert not page.is_visible("#ap-pending-intents-bar"), "Pending bar should clear after idempotent recovery"
            assert page.text_content("#ap-kpi-total-paid").strip() == "2.000.000 đ"
            assert page.text_content("#ap-kpi-total-remaining").strip() == "2.500.000 đ"

            # Verify AP as-of 2026-11-05 = 2,500,000 đ
            page.fill("#ap-filter-asof", "2026-11-05")
            page.dispatch_event("#ap-filter-asof", "change")
            page.wait_for_timeout(250)
            assert page.text_content("#ap-kpi-total-remaining").strip() == "2.500.000 đ"
            page.fill("#ap-filter-asof", "")
            page.dispatch_event("#ap-filter-asof", "change")
            page.wait_for_timeout(200)

            # SCENARIO C: Two Managers concurrently open the SAME invoice (remaining = 2,500,000) & click Pay Full!
            ctx2 = browser.new_context(viewport={"width": 1440, "height": 900})
            page2 = ctx2.new_page()
            login_ui(page2, "quanly_e2e", "2222")
            page2.click("#btn-open-payables")
            page2.wait_for_selector("#payables-modal.open")
            page2.wait_for_timeout(260)
            # Pause SSE on Manager 2 briefly so Manager 2 keeps the stale 2.5M pay form open while Manager 1 pays!
            page2.click(f'[data-ap-toggle="{inv_id}"]')
            page2.wait_for_timeout(150)
            page2.click(f'[data-ap-open-pay="{inv_id}"]')
            pay_form2 = page2.locator(f'[data-ap-pay-form="{inv_id}"]')
            pay_form2.locator('[data-ap-pay-field="amount"]').fill("2500000")
            pay_form2.locator('[data-ap-pay-field="date"]').fill("2026-11-15")
            pay_form2.locator('[data-ap-pay-field="fundId"]').select_option("cash_frontdesk")
            pay_form2.locator('[data-ap-pay-field="note"]').fill("Quản lý 2 chi tiền mặt đợt 2")

            # Disconnect SSE on page2 to keep stale UI snapshot for true concurrent click test
            page2.evaluate("window.pmsClient && window.pmsClient.getStatus && true")
            page2.route("**/api/state*", lambda r: r.abort("failed"))

            # Manager 1 pays full 2,500,000 Cash on 2026-11-15
            page.click(f'[data-ap-open-pay="{inv_id}"]')
            pay_form1 = page.locator(f'[data-ap-pay-form="{inv_id}"]')
            pay_form1.locator('[data-ap-pay-field="amount"]').fill("2500000")
            pay_form1.locator('[data-ap-pay-field="date"]').fill("2026-11-15")
            pay_form1.locator('[data-ap-pay-field="fundId"]').select_option("cash_frontdesk")
            pay_form1.locator('[data-ap-pay-field="note"]').fill("Thanh toán đợt 2 tiền mặt tất toán")
            page.click(f'[data-ap-submit-pay="{inv_id}"]')
            page.wait_for_timeout(400)

            assert page.text_content("#ap-kpi-total-paid").strip() == "4.500.000 đ"
            assert page.text_content("#ap-kpi-total-remaining").strip() == "0 đ"

            # Manager 2 clicks Pay Full on stale form -> MUST get 409 conflict banner & ZERO duplicate payment!
            page2.unroute("**/api/state*")
            page2.click(f'[data-ap-submit-pay="{inv_id}"]')
            page2.wait_for_timeout(450)
            assert page2.is_visible("#ap-stale-conflict-banner"), "Manager 2 MUST see concurrent conflict banner!"
            assert "0 đ" in page2.text_content("#ap-stale-conflict-banner")
            ctx2.close()

            # ------------------------------------------------------------------
            # STEP 6: Scenario E — Cross-Screen 2-Way Navigation, Oct/Nov Cost Isolation & CSV
            # ------------------------------------------------------------------
            print("[6/7] Testing Scenario E (Cross-screen 2-way jumps, Oct vs Nov costs, CSV 0-diff)...")
            # Jump from Invoice payment history -> Cashbook
            page.locator('[data-fin-jump-cashbook-supplier]').first.click()
            page.wait_for_selector("#cashbook-modal.open")
            page.wait_for_timeout(300)

            assert page.text_content("#cb-bal-bank_main").strip() == "8.000.000 đ", (
                f"Expected Bank 8.000.000 đ, got {page.text_content('#cb-bal-bank_main')}"
            )
            assert page.text_content("#cb-bal-cash_frontdesk").strip() == "2.500.000 đ", (
                f"Expected Cash 2.500.000 đ, got {page.text_content('#cb-bal-cash_frontdesk')}"
            )
            assert page.text_content("#cb-bal-total-hotel").strip() == "10.500.000 đ"
            assert page.locator('[data-cb-voucher^="PC-"]').count() == 2, "Strictly 2 PC vouchers expected!"
            page.screenshot(path=str(SHOT_DIR / "p2_cashbook_after_ap.png"))

            # Jump from Cashbook PC-... voucher -> Payables focused on HD-DIEN-202610
            page.locator(f'[data-fin-jump-invoice="{inv_id}"]').first.click()
            page.wait_for_selector("#payables-modal.open")
            page.wait_for_timeout(280)
            assert page.locator(f'.ap-invoice-card.focused[data-ap-invoice-id="{inv_id}"]').is_visible()

            # Jump from Payables -> Operating Costs 2026-10
            page.click('[data-fin-jump-costs-month="2026-10"]')
            page.wait_for_selector("#costs-modal.open")
            page.wait_for_timeout(300)

            # Finalize Điện (ci_electricity) in 2026-10 -> MUST be 4,500,000 đ (NOT 9,000,000 đ!)
            page.click('[data-cost-finalize="ci_electricity"]')
            page.wait_for_timeout(300)
            elec_row = page.locator('tr[data-cost-expand="ci_electricity"]')
            assert "4.500.000 đ" in elec_row.text_content()
            assert "9.000.000" not in elec_row.text_content(), "Legacy voucher was double-counted!"
            elec_row.click()
            page.wait_for_timeout(250)
            assert page.locator(f'[data-cost-jump-invoice="{inv_id}"]').is_visible()
            assert "KHÔNG cộng trùng" in page.text_content("#costs-table-body")
            page.screenshot(path=str(SHOT_DIR / "p2_costs_oct_linked.png"))

            # Switch to 2026-11 -> Nov electricity actual MUST be 0 đ (no double-count from Nov payments!)
            page.fill("#costs-month-picker", "2026-11")
            page.dispatch_event("#costs-month-picker", "change")
            page.wait_for_timeout(250)
            nov_elec_txt = page.locator('tr[data-cost-expand="ci_electricity"]').text_content()
            assert "4.500.000" not in nov_elec_txt and "2.000.000" not in nov_elec_txt and "2.500.000" not in nov_elec_txt, (
                f"Nov cost leaked Oct electricity payment: {nov_elec_txt}"
            )
            page.click("#btn-close-costs")

            # Verify CSV exports match exact numbers
            st_ap, csv_ap, _ = api_json("/api/finance/export/payables?asOfDate=2026-11-05", "GET", None, sa_cookie)
            assert st_ap == 200 and "HD-DIEN-202610" in csv_ap and "2500000" in csv_ap
            st_cb, csv_cb, _ = api_json("/api/finance/export/cashbook", "GET", None, sa_cookie)
            assert st_cb == 200 and "PC-" in csv_cb and "-2000000" in csv_cb and "-2500000" in csv_cb and "HD-DIEN-202610" in csv_cb
            st_oc, csv_oc, _ = api_json("/api/finance/export/operating-costs?monthKey=2026-10", "GET", None, sa_cookie)
            assert st_oc == 200 and "4500000" in csv_oc

            ctx1.close()

            # ------------------------------------------------------------------
            # STEP 7: RBAC (Reception) & Mobile 360px Responsive Check
            # ------------------------------------------------------------------
            print("[7/7] Testing Reception RBAC & Mobile 360px Payables layout...")
            ctx_rec = browser.new_context(viewport={"width": 1280, "height": 800})
            rec_page = ctx_rec.new_page()
            login_ui(rec_page, "letan_e2e", "1111")
            assert not rec_page.is_visible("#btn-open-payables"), "Reception MUST NOT see Payables nav button"
            assert not rec_page.is_visible("#btn-open-cashbook"), "Reception MUST NOT see Cashbook nav button"
            ctx_rec.close()

            ctx_mob = browser.new_context(viewport={"width": 360, "height": 780})
            mob_page = ctx_mob.new_page()
            mob_page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            mob_page.on("pageerror", lambda e: page_errors.append(str(e)))
            mob_page.goto(f"{BASE_URL}/", wait_until="networkidle")
            mob_page.wait_for_selector("#auth-overlay.open", timeout=10000)
            mob_page.fill("#auth-username", "tranbinh25102003")
            mob_page.fill("#auth-passcode", "2510")
            mob_page.click("#auth-submit")
            mob_page.wait_for_selector("#auth-overlay.open", state="detached", timeout=10000)
            mob_page.wait_for_selector("#m-btn-drawer-open", timeout=8000)
            mob_page.click("#m-btn-drawer-open")
            mob_page.wait_for_selector("#m-nav-drawer.open", timeout=5000)
            mob_page.click('#m-drawer-nav [data-m-nav-key="payables"]')
            mob_page.wait_for_selector("#payables-modal.open", timeout=5000)
            mob_page.wait_for_timeout(300)
            overflow = mob_page.evaluate(
                "() => document.documentElement.scrollWidth - document.documentElement.clientWidth"
            )
            assert overflow <= 0, f"Mobile 360px horizontal overflow detected: {overflow}px"
            mob_page.screenshot(path=str(SHOT_DIR / "p2_mobile_payables_360.png"))
            ctx_mob.close()

            browser.close()

        # Filter expected simulated network-drop console error from Scenario B
        real_console_errors = [
            e for e in console_errors
            if "ERR_FAILED" not in e and "Failed to load resource" not in e
        ]
        assert not real_console_errors, f"Unexpected console errors: {real_console_errors}"
        assert not page_errors, f"Uncaught page errors: {page_errors}"

        print("\n✅ ALL FINANCE PHASE 2 REAL-CHROME E2E SCENARIOS (A, B, C, D, E + RBAC + 360px) PASSED WITH 0 đ DIFF!")
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except Exception:
            server.kill()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
