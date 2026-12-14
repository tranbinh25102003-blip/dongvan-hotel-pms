"""
Real Chrome Playwright E2E Acceptance Test — Chi phí vận hành & Giá vốn (v1.3.4)
Verifies both exact user acceptance scenarios end-to-end on PC (1440x900) and Mobile (360x780),
including SQLite server persistence across full page reload!
"""

import json
import os
import socket
import subprocess
import tempfile
import time
import urllib.request
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for_health(base_url, timeout_s=10):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{base_url}/api/health", timeout=2) as r:
                if r.status == 200:
                    return json.loads(r.read().decode("utf-8"))
        except Exception:
            time.sleep(0.15)
    raise RuntimeError("Server did not start in time")


def main():
    port = free_port()
    tmp_dir = tempfile.mkdtemp(prefix="pms-costs-e2e-")
    db_path = os.path.join(tmp_dir, "pms.sqlite")
    env = os.environ.copy()
    env.update({
        "PORT": str(port),
        "HOST": "127.0.0.1",
        "PMS_DB_PATH": db_path,
        "PMS_AUTH_REQUIRED": "false",
        "PMS_SEED_ON_EMPTY": "false",
    })
    proc = subprocess.Popen(["node", "server/index.js"], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    base_url = f"http://127.0.0.1:{port}"

    try:
        health = wait_for_health(base_url)
        assert health["ok"] is True

        # Seed Scenario 1 booking cleanly via API: Room 101, 2 guests, 2026-10-31 -> 2026-11-02
        req = urllib.request.Request(
            f"{base_url}/api/bookings",
            data=json.dumps({
                "roomId": "101",
                "checkin": "2026-10-31",
                "checkout": "2026-11-02",
                "guestName": "Khách Nghiệm Thu Chi Phí",
                "guestCount": 2,
                "channelKey": "booking",
                "sourceName": "Booking.com",
                "totalAmount": 2000000,
                "paidAmount": 2000000,
            }).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            assert resp.status in (200, 201)

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            pc = browser.new_context(viewport={"width": 1440, "height": 900}).new_page()
            mob = browser.new_context(viewport={"width": 360, "height": 780}, is_mobile=True, has_touch=True).new_page()
            pc_errors, mob_errors = [], []
            pc.on("pageerror", lambda err: pc_errors.append(str(err)))
            mob.on("pageerror", lambda err: mob_errors.append(str(err)))

            pc.goto(base_url, wait_until="networkidle")
            mob.goto(base_url, wait_until="networkidle")
            pc.wait_for_selector("#btn-open-costs")

            # 1. Open Operating Costs modal on PC & configure Breakfast (30k/guest-night) + Electricity (5M/month)
            pc.click("#btn-open-costs")
            pc.wait_for_selector("#costs-modal.open")
            pc.click("#btn-costs-tab-items")

            # Edit Breakfast -> 30,000 from 2026-01
            pc.locator('#costs-items-list [data-cost-edit-item="ci_breakfast"]').click()
            pc.fill("#ci-rate", "30000")
            pc.fill("#ci-effective-month", "2026-01")
            pc.click("#btn-ci-save")
            pc.wait_for_timeout(200)

            # Edit Electricity -> 5,000,000 from 2026-01
            pc.locator('#costs-items-list [data-cost-edit-item="ci_electricity"]').click()
            pc.fill("#ci-rate", "5000000")
            pc.fill("#ci-effective-month", "2026-01")
            pc.click("#btn-ci-save")
            pc.wait_for_timeout(200)

            # 2. Verify Scenario 1 across October 2026 & November 2026
            pc.click("#btn-costs-tab-overview")
            pc.fill("#costs-month-picker", "2026-10")
            pc.dispatch_event("#costs-month-picker", "change")
            assert pc.locator("#costs-kpi-nights").inner_text().strip() == "1 đêm phòng"
            assert pc.locator("#costs-kpi-guests").inner_text().strip() == "2 khách-đêm"
            # Expand Breakfast row & verify formula 2 khách-đêm × 30.000 đ = 60.000 đ
            pc.locator('tr[data-cost-expand="ci_breakfast"]').click()
            oct_table = pc.locator("#costs-table-body").inner_text()
            assert "60.000 đ" in oct_table and "2 khách-đêm × 30.000 đ = 60.000 đ" in oct_table
            assert pc.locator("#costs-kpi-total").inner_text().strip() == "5.060.000 đ"

            # Switch to November 2026 -> also 1 room-night, 2 guest-nights, 60,000 VND breakfast
            pc.fill("#costs-month-picker", "2026-11")
            pc.dispatch_event("#costs-month-picker", "change")
            assert pc.locator("#costs-kpi-nights").inner_text().strip() == "1 đêm phòng"
            assert pc.locator("#costs-kpi-guests").inner_text().strip() == "2 khách-đêm"
            assert "60.000 đ" in pc.locator("#costs-table-body").inner_text()

            # Switch to September 2026 (0 sold room nights) -> fixed 5M still shown, avg says "Chưa có đêm phòng"
            pc.fill("#costs-month-picker", "2026-09")
            pc.dispatch_event("#costs-month-picker", "change")
            assert pc.locator("#costs-kpi-total").inner_text().strip() == "5.000.000 đ"
            assert pc.locator("#costs-kpi-avg").inner_text().strip() == "Chưa có đêm phòng"

            # 3. Scenario 2: October Electricity vouchers (3M + 1.5M received in Nov) + Edit Voucher + Finalize + Page Reload!
            pc.fill("#costs-month-picker", "2026-10")
            pc.dispatch_event("#costs-month-picker", "change")

            # Verify Prorated P&L Strip shows 1.000.000 đ room revenue for Oct 2026 (half of 2M stay 31/10 -> 02/11)
            pnl_text = pc.locator("#costs-pnl-strip").inner_text()
            assert "1.000.000 đ" in pnl_text, f"Expected 1.000.000 đ prorated revenue in P&L strip, got: {pnl_text}"

            pc.click("#btn-costs-tab-voucher")

            pc.select_option("#cv-item-id", "ci_electricity")
            pc.fill("#cv-expense-date", "2026-10-20")
            pc.fill("#cv-accounting-month", "2026-10")
            pc.fill("#cv-amount", "3000000")
            pc.fill("#cv-note", "Hóa đơn điện T10 đợt 1")
            pc.click("#btn-cv-save")
            pc.wait_for_timeout(200)

            pc.select_option("#cv-item-id", "ci_electricity")
            pc.fill("#cv-expense-date", "2026-11-05")
            pc.fill("#cv-accounting-month", "2026-10")
            pc.fill("#cv-amount", "1200000")
            pc.fill("#cv-note", "Hóa đơn điện T10 nhận T11 (nhập nhầm)")
            pc.click("#btn-cv-save")
            pc.wait_for_timeout(200)

            # Edit the 2nd voucher from 1.2M -> 1.5M using the new "✏️ Sửa" button!
            pc.locator('#costs-month-vouchers-list [data-cost-edit-voucher]').first.click()
            assert "Sửa chứng từ" in pc.locator("#cv-form-title").inner_text()
            pc.fill("#cv-amount", "1500000")
            pc.fill("#cv-note", "Hóa đơn điện T10 nhận T11")
            pc.click("#btn-cv-save")
            pc.wait_for_timeout(200)
            assert "4.500.000 đ" in pc.locator("#costs-vouchers-heading").inner_text()

            # Test adding + deleting a mistake rate-history entry & archiving/restoring an item
            pc.click("#btn-costs-tab-items")
            pc.locator('#costs-items-list [data-cost-edit-item="ci_breakfast"]').click()
            pc.fill("#ci-rate", "45000")
            pc.fill("#ci-effective-month", "2026-12")
            pc.click("#btn-ci-save")
            pc.wait_for_timeout(200)
            pc.locator('#costs-items-list [data-cost-del-rate-item="ci_breakfast"][data-cost-del-rate-month="2026-12"]').click()
            pc.wait_for_timeout(200)
            assert pc.locator('#costs-items-list [data-cost-del-rate-item="ci_breakfast"][data-cost-del-rate-month="2026-12"]').count() == 0

            # Archive then restore "Công cụ dụng cụ"
            pc.locator('#costs-items-list [data-cost-toggle-active="ci_tools"]').click()
            pc.wait_for_timeout(150)
            pc.locator('#costs-items-list [data-cost-toggle-active="ci_tools"]').click()
            pc.wait_for_timeout(150)

            pc.click("#btn-costs-tab-overview")
            # Before finalizing: shows partial actual badge and still uses 5M estimate (total 5.06M)
            assert "Mới nhập 1 phần" in pc.locator("#costs-table-body").inner_text()
            assert pc.locator("#costs-kpi-total").inner_text().strip() == "5.060.000 đ"

            # Click "Chốt theo thực tế" on Electricity -> total becomes 4,560,000 VND (4.5M actual + 60k estimated)
            pc.locator('[data-cost-finalize="ci_electricity"]').click()
            pc.wait_for_function("() => document.getElementById('costs-kpi-total').textContent.trim() === '4.560.000 đ'", timeout=4000)
            assert pc.locator("#costs-kpi-actual").inner_text().strip() == "4.500.000 đ"
            assert pc.locator("#costs-kpi-estimated").inner_text().strip() == "60.000 đ"
            assert pc.locator("#costs-kpi-avg").inner_text().strip() == "4.560.000 đ"

            # Verify CSV export triggers clean download
            with pc.expect_download() as dl_info:
                pc.click("#btn-costs-export-csv")
            dl = dl_info.value
            assert dl.suggested_filename == "chi-phi-van-hanh-2026-10.csv"

            # Expand Electricity row and capture PC visual inspection screenshot if requested
            pc.locator('tr[data-cost-expand="ci_electricity"]').click()
            pc.wait_for_timeout(120)
            shot_dir = os.environ.get("COSTS_SCREENSHOT_DIR", "")
            if shot_dir:
                os.makedirs(shot_dir, exist_ok=True)
                pc.screenshot(path=os.path.join(shot_dir, "costs_pc_1440.png"))

            # 4. FULL PAGE RELOAD PERSISTENCE CHECK!
            pc.reload(wait_until="networkidle")
            pc.wait_for_selector("#btn-open-costs")
            pc.click("#btn-open-costs")
            pc.wait_for_selector("#costs-modal.open")
            pc.fill("#costs-month-picker", "2026-10")
            pc.dispatch_event("#costs-month-picker", "change")
            assert pc.locator("#costs-kpi-total").inner_text().strip() == "4.560.000 đ"
            assert pc.locator("#costs-kpi-actual").inner_text().strip() == "4.500.000 đ"
            assert pc.locator("#costs-kpi-estimated").inner_text().strip() == "60.000 đ"
            assert pc.locator("#costs-kpi-nights").inner_text().strip() == "1 đêm phòng"

            # 5. Mobile (360px): Open via More tab -> verify live synced 4.56M, P&L strip & 0px overflow
            mob.locator('[data-m-tab="more"]').click()
            mob.click("#m-menu-costs")
            mob.wait_for_selector("#costs-modal.open")
            mob.fill("#costs-month-picker", "2026-10")
            mob.dispatch_event("#costs-month-picker", "change")
            assert mob.locator("#costs-kpi-total").inner_text().strip() == "4.560.000 đ"
            mob_pnl = mob.locator("#costs-pnl-strip").inner_text()
            assert "1.000.000 đ" in mob_pnl and "-3.560.000 đ" in mob_pnl, f"Unexpected Mobile P&L text: {mob_pnl}"
            overflow = mob.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
            assert overflow == 0, f"Mobile 360px overflow in costs modal: {overflow}px"
            if shot_dir:
                mob.wait_for_timeout(250)
                mob.screenshot(path=os.path.join(shot_dir, "costs_mobile_360.png"))

            assert not pc_errors, f"PC errors: {pc_errors}"
            assert not mob_errors, f"Mobile errors: {mob_errors}"

            print(json.dumps({
                "ok": True,
                "scenario_1_oct_nov_breakfast": "1 room-night, 2 guest-nights, 60.000 đ/month in BOTH Oct & Nov",
                "scenario_2_oct_electricity_finalized": "4.500.000 đ actual (3M + edited 1.5M) + 60.000 đ breakfast = 4.560.000 đ (persisted across reload)",
                "zero_nights_month_sep": "5.000.000 đ fixed cost + 'Chưa có đêm phòng'",
                "pnl_prorated_oct_revenue": "1.000.000 đ",
                "csv_download_filename": dl.suggested_filename,
                "mobile_360_overflow_px": overflow,
            }, indent=2, ensure_ascii=False))
            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()


if __name__ == "__main__":
    main()
