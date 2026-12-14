#!/usr/bin/env python3
"""
E2E Playwright Verification: Per-Booking Payment Accounts (TK Công ty / TK Lễ tân / Tiền mặt),
2-Installment Flow (Đặt cọc + Check-out), 100% Upfront, Mandatory Selection Guard,
Manager 1-Click Confirmation, Cashbook 3-Account Transfer, and Mobile Parity.
"""

import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from datetime import date, timedelta
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
ARTIFACT_DIR = Path("/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/331ae503-d7c8-444a-b7ed-46d7771df17a")


def find_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def login_ui(page, username, passcode):
    page.wait_for_selector("#auth-overlay.open", timeout=8000)
    page.fill("#auth-username", username)
    page.fill("#auth-passcode", passcode)
    page.click("#auth-submit")
    page.wait_for_selector("#auth-overlay.open", state="detached", timeout=8000)


def main():
    tmp_dir = tempfile.mkdtemp(prefix="pms-e2e-payacct-")
    db_path = os.path.join(tmp_dir, "pms.sqlite")
    port = find_free_port()
    base_url = f"http://127.0.0.1:{port}"
    env = os.environ.copy()
    env["PORT"] = str(port)
    env["HOST"] = "127.0.0.1"
    env["PMS_DB_PATH"] = db_path
    env["PMS_SEED_ON_EMPTY"] = "false"
    env["PMS_AUTH_REQUIRED"] = "true"
    proc = subprocess.Popen(
        ["node", "server/index.js"],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

    try:
        # Wait for server ready
        for _ in range(40):
            try:
                import urllib.request
                with urllib.request.urlopen(f"{base_url}/api/health", timeout=1) as r:
                    if r.status == 200:
                        break
            except Exception:
                time.sleep(0.2)
        else:
            raise RuntimeError("Server did not start in time")

        from datetime import datetime, timezone
        vn_today = (datetime.now(timezone.utc) + timedelta(hours=7)).date()
        d1 = vn_today.isoformat()
        d2 = (vn_today + timedelta(days=1)).isoformat()
        d3 = (vn_today + timedelta(days=2)).isoformat()

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)

            # 1. Desktop context (Manager / Super Admin, Vietnam timezone)
            pc_ctx = browser.new_context(viewport={"width": 1440, "height": 900}, timezone_id="Asia/Ho_Chi_Minh")
            pc = pc_ctx.new_page()
            console_errors = []
            pc.on("pageerror", lambda err: console_errors.append(str(err)))
            pc.goto(f"{base_url}/?view=pc", wait_until="networkidle")
            login_ui(pc, "tranbinh25102003", "2510")
            pc.wait_for_selector("#btn-new-booking", timeout=8000)

            # Step A: Open New Booking modal, fill 2.000.000 total + 500.000 deposit, verify mandatory account guard!
            pc.click("#btn-new-booking")
            pc.wait_for_selector("#booking-modal.open", timeout=5000)
            pc.select_option("#field-room", "101")
            pc.fill("#field-checkin", d1)
            pc.fill("#field-checkout", d3)
            pc.fill("#field-guest-name", "Nguyễn Văn Hùng (2 Đợt)")
            pc.fill("#field-phone", "0912345678")
            pc.fill("#field-total-amount", "2000000")
            pc.fill("#field-paid-amount", "500000")
            pc.wait_for_selector("#pc-initial-payment-dest-box", state="visible", timeout=3000)

            # Try saving WITHOUT picking an account -> MUST be blocked with error message!
            pc.click("#btn-save-booking")
            time.sleep(0.25)
            err_txt = pc.locator("#form-error").inner_text().strip()
            assert "tài khoản nhận tiền" in err_txt.lower(), f"Expected mandatory account error, got: {err_txt}"
            assert pc.locator("#booking-modal.open").is_visible()

            # Pick 📱 Tài khoản lễ tân for Đợt 1 Đặt cọc + add note, capture screenshot!
            pc.click('#pc-initial-payment-dest-box [data-init-fund="bank_reception"]')
            pc.fill("#field-init-pay-note", "Khách CK cọc qua QR lễ tân")
            time.sleep(0.25)
            pc.locator("#booking-modal .modal-card").screenshot(path=str(ARTIFACT_DIR / "pay_acct_create_booking_pc.png"))
            pc.click("#btn-save-booking")
            pc.wait_for_selector("#booking-modal.open", state="detached", timeout=6000)

            # Step B: Create 2nd booking with 100% upfront payment into 🏦 Tài khoản công ty
            pc.click("#btn-new-booking")
            pc.wait_for_selector("#booking-modal.open", timeout=5000)
            pc.select_option("#field-room", "102")
            pc.fill("#field-checkin", d1)
            pc.fill("#field-checkout", d2)
            pc.fill("#field-guest-name", "Trần Thị Lan (TT 100%)")
            pc.fill("#field-total-amount", "1500000")
            pc.fill("#field-paid-amount", "1500000")
            pc.wait_for_selector("#pc-initial-payment-dest-box", state="visible", timeout=3000)
            stage_val = pc.input_value("#field-init-pay-stage")
            assert stage_val == "full", f"Expected auto stage 'full' for 100% paid, got {stage_val}"
            pc.click('#pc-initial-payment-dest-box [data-init-fund="bank_main"]')
            pc.fill("#field-init-pay-note", "Khách CK 100% vào TK Công ty")
            pc.click("#btn-save-booking")
            pc.wait_for_selector("#booking-modal.open", state="detached", timeout=6000)

            # Step C: Re-open Booking 1 (P.101), verify Đợt 1 in TK Lễ tân, record Đợt 2 Check-out 1.500.000 into 🏦 TK Công ty
            pc.locator(f'td.grid-cell[data-room="101"][data-date="{d1}"]').click()
            pc.wait_for_selector("#booking-modal.open", timeout=5000)
            pc.wait_for_selector("#fin-bk-account-split", state="visible", timeout=5000)
            assert pc.locator("#fin-bk-fund-bank_reception").inner_text().strip() == "500.000 đ"
            assert pc.locator("#fin-bk-fund-bank_main").inner_text().strip() == "0 đ"
            assert "chờ ql xác nhận" in pc.locator("#fin-bk-confirm-status").inner_text().lower()

            # Click + Thu tiền / Cọc / Check-out
            pc.click("#btn-fin-open-collect")
            pc.wait_for_selector("#fin-inline-collect-form", state="visible", timeout=4000)
            assert pc.input_value("#fin-pay-stage") == "checkout", "Expected default stage 'checkout' for 2nd installment"
            pc.select_option("#fin-pay-fund", "bank_main")
            pc.fill("#fin-pay-note", "Khách CK nốt khi check-out vào TK Công ty")
            pc.click("#btn-fin-submit-collect")
            pc.wait_for_selector("#fin-inline-collect-form", state="detached", timeout=5000)
            time.sleep(0.35)

            assert pc.locator("#fin-bk-fund-bank_main").inner_text().strip() == "1.500.000 đ"
            assert pc.locator("#fin-bk-fund-bank_reception").inner_text().strip() == "500.000 đ"
            assert pc.locator("#fin-bk-remaining").inner_text().strip() == "0 đ"

            # Manager clicks "✓ Xác nhận vào TK" on BOTH installments!
            confirm_btns = pc.locator('#pc-booking-finance-panel button[data-fin-confirm-tx][data-fin-confirm-next="1"]')
            assert confirm_btns.count() == 2, f"Expected 2 confirm buttons, got {confirm_btns.count()}"
            confirm_btns.first.click()
            time.sleep(0.35)
            pc.locator('#pc-booking-finance-panel button[data-fin-confirm-tx][data-fin-confirm-next="1"]').first.click()
            time.sleep(0.35)

            assert "QL đã xác nhận đủ 2/2 đợt" in pc.locator("#fin-bk-confirm-status").inner_text()
            pc.locator("#pc-booking-finance-panel").scroll_into_view_if_needed()
            time.sleep(0.25)
            pc.locator("#pc-booking-finance-panel").screenshot(path=str(ARTIFACT_DIR / "pay_acct_booking_2_installments_pc.png"))
            pc.click("#btn-close-modal")
            pc.wait_for_selector("#booking-modal.open", state="detached", timeout=4000)

            # Step D: Open Receivables (Thu khách và phải thu) -> verify account pills & confirmation filter
            pc.click('[data-nav-key="receivables"]')
            pc.wait_for_selector("#receivables-modal.open", timeout=5000)
            time.sleep(0.35)
            ar_txt = pc.locator("#ar-content-area").inner_text()
            assert "TK Công ty" in ar_txt and "TK Lễ tân" in ar_txt, f"Expected account pills in AR: {ar_txt}"
            assert "Đã XN vào TK" in ar_txt and "Chờ QL XN" in ar_txt
            pc.locator("#receivables-modal .modal-card").screenshot(path=str(ARTIFACT_DIR / "pay_acct_receivables_pc.png"))

            # Test unconfirmed filter (must show only Booking B, not confirmed Booking A!)
            pc.select_option("#ar-filter-status", "unconfirmed")
            time.sleep(0.25)
            filtered_txt = pc.locator("#ar-content-area").inner_text()
            assert "Trần Thị Lan" in filtered_txt and "Nguyễn Văn Hùng" not in filtered_txt
            pc.click("#btn-close-receivables")
            pc.wait_for_selector("#receivables-modal.open", state="detached", timeout=4000)

            # Step E: Open Cashbook (Sổ quỹ) -> verify all 3 fund cards & TK Lễ tân -> TK Công ty preset
            pc.click('[data-nav-key="cashbook"]')
            pc.wait_for_selector("#cashbook-modal.open", timeout=5000)
            time.sleep(0.35)
            assert pc.locator("#cb-bal-bank_main").inner_text().strip() == "3.000.000 đ"
            assert pc.locator("#cb-bal-bank_reception").inner_text().strip() == "500.000 đ"
            assert pc.locator("#cb-bal-cash_frontdesk").inner_text().strip() == "0 đ"
            pc.click("#btn-cb-open-transfer")
            pc.wait_for_selector("#btn-cb-preset-rec-to-company", state="visible", timeout=4000)
            pc.click("#btn-cb-preset-rec-to-company")
            time.sleep(0.25)
            assert pc.input_value("#cb-trf-from") == "bank_reception"
            assert pc.input_value("#cb-trf-to") == "bank_main"
            assert pc.input_value("#cb-trf-amount") == "500.000"
            pc.locator("#cashbook-modal .modal-card").screenshot(path=str(ARTIFACT_DIR / "pay_acct_cashbook_3funds_pc.png"))
            pc.click("#btn-cb-submit-transfer")
            time.sleep(0.4)
            assert pc.locator("#cb-bal-bank_main").inner_text().strip() == "3.500.000 đ"
            assert pc.locator("#cb-bal-bank_reception").inner_text().strip() == "0 đ"

            # 2. Mobile context (390x844, Vietnam timezone) -> verify booking sheet payment accounts panel & 0px overflow
            mob_ctx = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True, timezone_id="Asia/Ho_Chi_Minh")
            mob = mob_ctx.new_page()
            mob.on("pageerror", lambda err: console_errors.append(str(err)))
            mob.goto(f"{base_url}/?view=mobile", wait_until="networkidle")
            login_ui(mob, "tranbinh25102003", "2510")
            mob.wait_for_selector("#m-main", timeout=8000)
            time.sleep(0.35)
            mob.locator(".m-room-card", has_text="Nguyễn Văn Hùng").first.click()
            mob.wait_for_selector("#m-sheet-booking.open", timeout=5000)
            mob.wait_for_selector("#m-booking-payment-accounts-panel", state="visible", timeout=5000)
            assert mob.locator("#m-bk-fund-bank_main").inner_text().strip() == "1.500.000 đ"
            assert mob.locator("#m-bk-fund-bank_reception").inner_text().strip() == "500.000 đ"
            mob.locator("#m-booking-payment-accounts-panel").scroll_into_view_if_needed()
            time.sleep(0.3)
            overflow = mob.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
            assert overflow <= 1, f"Mobile horizontal overflow detected: {overflow}px"
            mob.screenshot(path=str(ARTIFACT_DIR / "pay_acct_mobile_booking.png"))

            assert not console_errors, f"Console/Page errors: {console_errors}"
            browser.close()
            print("PASS: e2e_payment_accounts.py (PC + Mobile + 5 screenshots verified, 0 console errors)")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
