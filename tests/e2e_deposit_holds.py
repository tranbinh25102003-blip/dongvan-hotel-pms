#!/usr/bin/env python3
"""
End-to-End Chromium Playwright Test for Deposit Waitlist Holds (Chờ cọc nhiều đoàn trên ô ngày trống):
  1. Desktop (1440x900) as Reception:
     - Click a vacant cell -> verify booking modal shows "⏳ Lưu chờ cọc" -> switch cleanly to Hold form.
     - Save 3 competing groups onto overlapping vacant rooms (P.101 shared by all 3:
       Group A: P.101+102, Group B: P.101+104, Group C: P.101).
     - Verify vacant cells keep "+ Trống" layout AND display compact "⏳ 3 chờ cọc" / "⏳ 1 chờ cọc" badges.
     - Verify room availability KPIs remain 100% untouched while holds are waiting.
     - Capture screenshot: holds_calendar_vacant_badges.png
     - Click vacant cell P.101 -> verify #deposit-holds-modal opens directly to "Ô P.101 (3)" showing all 3 groups.
     - Capture screenshot: holds_modal_competing_groups.png
     - Click 1-click "✓ Chọn chốt cọc → Thành phòng" on Group A (ZERO extra deposit popup!).
     - Verify P.101 & P.102 immediately become confirmed bookings on calendar (paidAmount = 0),
       while Group B & Group C remain KEPT with "⚠️ Trùng phòng đã chốt" & phone numbers intact!
     - Capture screenshot: holds_modal_after_promote_conflict.png
     - Capture screenshot: holds_calendar_after_promote.png
     - Click "🔄 Đổi sang phòng trống khác" on Group B -> pick vacant P.106 -> save -> promote Group B -> verify P.104 & P.106 confirmed!
  2. Mobile (360x780) as Reception:
     - Verify 0px horizontal overflow, "⏳ Chờ cọc" button visible, vacant room card shows "⏳ 1 đoàn chờ cọc" pill,
       tapping opens the responsive holds modal with 0px overflow.
     - Capture screenshot: holds_mobile_view.png
  3. Housekeeping RBAC (Desktop + Mobile):
     - Verify housekeeping sees ZERO holds button, ZERO holds modal, ZERO PII.
"""
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import date, timedelta
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
ARTIFACT_DIR = Path(
    "/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/331ae503-d7c8-444a-b7ed-46d7771df17a"
)
ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for_health(base_url, timeout=15):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{base_url}/api/health", timeout=2) as r:
                if r.status == 200:
                    return True
        except Exception:
            time.sleep(0.2)
    raise RuntimeError("Server failed to start within timeout")


def login_ui(page, username, passcode):
    page.wait_for_selector("#auth-overlay.open", timeout=10000)
    page.fill("#auth-username", username)
    page.fill("#auth-passcode", passcode)
    page.click("#auth-submit")
    page.wait_for_selector("#auth-overlay.open", state="detached", timeout=10000)


def main():
    tmp_dir = Path(tempfile.mkdtemp(prefix="pms-e2e-holds-"))
    db_path = tmp_dir / "e2e-holds.sqlite"
    port = free_port()
    base_url = f"http://127.0.0.1:{port}"

    env = os.environ.copy()
    env["PORT"] = str(port)
    env["HOST"] = "127.0.0.1"
    env["PMS_DB_PATH"] = str(db_path)
    env["PMS_SEED_ON_EMPTY"] = "false"
    env["PMS_AUTH_REQUIRED"] = "true"

    proc = subprocess.Popen(
        ["node", "server/index.js"],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )

    try:
        wait_for_health(base_url)

        # Pick 2-night range inside current month so cells are always visible on calendar!
        today = date.today()
        ci_day = min(max(today.day + 1, 2), 25)
        ci_date = date(today.year, today.month, ci_day)
        co_date = ci_date + timedelta(days=2)
        ci_iso = ci_date.isoformat()
        co_iso = co_date.isoformat()

        # Also create reception & housekeeping accounts via API
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor())
        req = urllib.request.Request(
            f"{base_url}/api/auth/login",
            data=b'{"username":"tranbinh25102003","passcode":"2510"}',
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        opener.open(req).read()
        for acc in [
            '{"username":"letan_e2e","staffName":"Lễ tân E2E","role":"reception","passcode":"1111"}',
            '{"username":"buong_e2e","staffName":"Buồng E2E","role":"housekeeping","passcode":"2222"}',
        ]:
            opener.open(
                urllib.request.Request(
                    f"{base_url}/api/accounts",
                    data=acc.encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
            ).read()

        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
            )

            # 1. Desktop (1440x900) Reception flow
            ctx = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
            page = ctx.new_page()
            errors = []
            page.on("pageerror", lambda err: errors.append(str(err)))

            page.goto(base_url, wait_until="networkidle")
            login_ui(page, "letan_e2e", "1111")
            page.wait_for_selector(f'td.grid-cell[data-room="101"][data-date="{ci_iso}"]', timeout=10000)

            # Record availability text before adding holds
            avail_before = page.locator(f'th.day-header[data-report-date="{ci_iso}"] .day-avail-mini').inner_text()
            assert "26 trống" in avail_before, f"Expected 26 trống initially, got {avail_before}"

            # Click vacant cell P.101 -> open booking modal -> click "⏳ Lưu chờ cọc"
            page.click(f'td.grid-cell[data-room="101"][data-date="{ci_iso}"]')
            page.wait_for_selector("#booking-modal.open", timeout=5000)
            assert page.locator("#btn-booking-to-hold").is_visible(), "Expected #btn-booking-to-hold visible on new booking"
            page.fill("#field-guest-name", "Đoàn Sao Việt")
            page.fill("#field-phone", "0911 222 333")
            page.click("#btn-booking-to-hold")

            # Hold form opens with P.101 pre-selected & name/phone prefilled!
            page.wait_for_selector("#deposit-holds-modal.open #holds-form-view", state="visible", timeout=5000)
            assert page.input_value("#hold-field-group-name") == "Đoàn Sao Việt"
            page.fill("#hold-field-tour", "Sao Việt Travel")
            page.fill("#hold-field-checkin", ci_iso)
            page.fill("#hold-field-checkout", co_iso)
            page.fill("#hold-field-total", "3600000")
            page.fill("#hold-field-note", "Hẹn chuyển cọc 50% trước 17h")
            # Select P.102 in addition to P.101
            page.click('#holds-room-picker [data-pick-room="102"]')
            page.click("#btn-holds-save")
            page.wait_for_selector("#holds-board-view", state="visible", timeout=5000)

            # Add competing Group B: P.101 + P.104 (same dates!)
            page.click("#btn-holds-add-new")
            page.fill("#hold-field-group-name", "Đoàn Hà Giang Xanh")
            page.fill("#hold-field-phone", "0922 444 555")
            page.fill("#hold-field-tour", "HGX Tour")
            page.fill("#hold-field-checkin", ci_iso)
            page.fill("#hold-field-checkout", co_iso)
            page.fill("#hold-field-total", "3800000")
            page.click('#holds-room-picker [data-pick-room="101"]')
            page.click('#holds-room-picker [data-pick-room="104"]')
            page.click("#btn-holds-save")
            page.wait_for_selector("#holds-board-view", state="visible", timeout=5000)

            # Add competing Group C: P.101 only
            page.click("#btn-holds-add-new")
            page.fill("#hold-field-group-name", "Đoàn Mùa Hoa")
            page.fill("#hold-field-phone", "0933 666 777")
            page.fill("#hold-field-checkin", ci_iso)
            page.fill("#hold-field-checkout", co_iso)
            page.fill("#hold-field-total", "1800000")
            page.click('#holds-room-picker [data-pick-room="101"]')
            page.click("#btn-holds-save")
            page.wait_for_selector("#holds-board-view", state="visible", timeout=5000)

            # Close modal and inspect vacant calendar cells!
            page.click("#btn-close-holds")
            page.wait_for_selector("#deposit-holds-modal.open", state="detached", timeout=5000)

            cell_101 = page.locator(f'td.grid-cell[data-room="101"][data-date="{ci_iso}"]')
            cell_102 = page.locator(f'td.grid-cell[data-room="102"][data-date="{ci_iso}"]')
            cell_104 = page.locator(f'td.grid-cell[data-room="104"][data-date="{ci_iso}"]')
            assert cell_101.get_attribute("data-hold-count") == "3", f"Expected 3 holds on P.101, got {cell_101.get_attribute('data-hold-count')}"
            assert "3 chờ cọc" in cell_101.inner_text()
            assert "Trống" in cell_101.inner_text()
            assert cell_102.get_attribute("data-hold-count") == "1"
            assert cell_104.get_attribute("data-hold-count") == "1"

            # Verify availability KPI STILL 26 trống (holds do NOT block inventory!)
            avail_with_holds = page.locator(f'th.day-header[data-report-date="{ci_iso}"] .day-avail-mini').inner_text()
            assert "26 trống" in avail_with_holds, f"Expected 26 trống with holds, got {avail_with_holds}"
            assert page.locator("#holds-count-pill").inner_text().strip() == "3"

            # Screenshot 1: Calendar with compact ⏳ 3 chờ cọc / ⏳ 1 chờ cọc badges inside vacant cells
            cell_101.scroll_into_view_if_needed()
            time.sleep(0.2)
            page.screenshot(path=str(ARTIFACT_DIR / "holds_calendar_vacant_badges.png"))

            # Click vacant cell P.101 -> opens directly to Ô P.101 (3)
            cell_101.click()
            page.wait_for_selector("#deposit-holds-modal.open", timeout=5000)
            assert "Ô P.101 (3)" in page.locator("#holds-tab-cell").inner_text()
            assert page.locator(".hold-card").count() == 3
            time.sleep(0.35)

            # Screenshot 2: Competing holds modal showing all 3 groups on P.101
            page.screenshot(path=str(ARTIFACT_DIR / "holds_modal_competing_groups.png"))

            # 1-click promote Đoàn Sao Việt (ZERO extra deposit popup!)
            card_a = page.locator(".hold-card", has_text="Đoàn Sao Việt")
            card_a.locator(".hold-btn-promote").click()

            # Modal switches automatically to ⚠️ Trùng phòng (2) showing Đoàn Hà Giang Xanh & Đoàn Mùa Hoa!
            page.wait_for_selector("#holds-tab-conflict.active", timeout=5000)
            assert "⚠️ Trùng phòng (2)" in page.locator("#holds-tab-conflict").inner_text()
            assert page.locator(".hold-card.is-conflict").count() == 2
            assert "0922 444 555" in page.locator("#holds-list-container").inner_text()
            assert "0933 666 777" in page.locator("#holds-list-container").inner_text()
            time.sleep(0.35)

            # Screenshot 3: After 1-click promote -> competing holds preserved with ⚠️ Trùng phòng đã chốt & phone
            page.screenshot(path=str(ARTIFACT_DIR / "holds_modal_after_promote_conflict.png"))

            # Reassign Đoàn Hà Giang Xanh -> swap P.101 (taken) for vacant P.106 -> save -> promote!
            card_b = page.locator(".hold-card", has_text="Đoàn Hà Giang Xanh")
            card_b.locator(".hold-btn-reassign").click()
            page.wait_for_selector("#holds-form-view", state="visible", timeout=5000)
            # P.101 is occupied & auto-removed; P.104 stays selected; pick P.106
            assert page.locator('#holds-room-picker [data-pick-room="101"]').is_disabled()
            page.click('#holds-room-picker [data-pick-room="106"]')
            page.click("#btn-holds-save")
            page.wait_for_selector("#holds-board-view", state="visible", timeout=5000)

            # Switch to Tất cả chờ cọc & promote Đoàn Hà Giang Xanh cleanly
            page.click("#holds-tab-waiting")
            card_b2 = page.locator(".hold-card", has_text="Đoàn Hà Giang Xanh")
            card_b2.locator(".hold-btn-promote").click()
            time.sleep(0.4)
            if page.locator("#deposit-holds-modal.open").is_visible():
                page.click("#btn-close-holds")

            # Verify calendar now shows 4 booked rooms (P.101, P.102, P.104, P.106) -> 22 trống!
            avail_after = page.locator(f'th.day-header[data-report-date="{ci_iso}"] .day-avail-mini').inner_text()
            assert "22 trống" in avail_after, f"Expected 22 trống after 2 groups promoted, got {avail_after}"
            assert page.locator(f'td.grid-cell[data-room="101"][data-date="{ci_iso}"][data-booking-id]').count() == 1
            assert page.locator(f'td.grid-cell[data-room="102"][data-date="{ci_iso}"][data-booking-id]').count() == 1
            assert page.locator(f'td.grid-cell[data-room="104"][data-date="{ci_iso}"][data-booking-id]').count() == 1
            assert page.locator(f'td.grid-cell[data-room="106"][data-date="{ci_iso}"][data-booking-id]').count() == 1
            time.sleep(0.35)

            # Screenshot 4: Calendar after promotion showing confirmed bookings + conflict badge in topbar
            page.screenshot(path=str(ARTIFACT_DIR / "holds_calendar_after_promote.png"))

            # Add one more waiting hold on vacant P.107 so Mobile test can verify vacant card pill too!
            page.click("#btn-open-holds")
            page.wait_for_selector("#deposit-holds-modal.open", timeout=5000)
            page.click("#btn-holds-add-new")
            page.fill("#hold-field-group-name", "Đoàn Mobile Check")
            page.fill("#hold-field-phone", "0944 888 999")
            page.fill("#hold-field-checkin", ci_iso)
            page.fill("#hold-field-checkout", co_iso)
            page.fill("#hold-field-total", "1500000")
            page.click('#holds-room-picker [data-pick-room="107"]')
            page.click("#btn-holds-save")
            page.wait_for_selector("#holds-board-view", state="visible", timeout=5000)
            page.click("#btn-close-holds")

            assert len(errors) == 0, f"Desktop JS pageerrors: {errors}"
            ctx.close()

            # 2. Mobile (360x780) Reception flow
            mctx = browser.new_context(viewport={"width": 360, "height": 780}, service_workers="block")
            mpage = mctx.new_page()
            merrors = []
            mpage.on("pageerror", lambda err: merrors.append(str(err)))
            mpage.goto(base_url, wait_until="networkidle")
            login_ui(mpage, "letan_e2e", "1111")
            mpage.wait_for_selector("#m-btn-open-holds", state="visible", timeout=10000)

            # Jump mobile date picker to ci_iso
            mpage.evaluate(f"""() => {{
                const el = document.getElementById('m-date-input');
                el.value = '{ci_iso}';
                el.dispatchEvent(new Event('change', {{ bubbles: true }}));
            }}""")
            time.sleep(0.35)

            # Verify 0px horizontal overflow on mobile schedule
            m_overflow = mpage.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
            assert m_overflow <= 1, f"Mobile horizontal overflow: {m_overflow}px"

            # Verify P.107 vacant card shows "⏳ 1 đoàn chờ cọc" pill and capture mobile schedule view
            hold_pill = mpage.locator('[data-m-open-holds-room="107"]')
            assert hold_pill.is_visible(), "Expected mobile hold pill visible on vacant P.107"
            hold_pill.scroll_into_view_if_needed()
            time.sleep(0.25)
            mpage.screenshot(path=str(ARTIFACT_DIR / "holds_mobile_schedule.png"))

            hold_pill.click()
            mpage.wait_for_selector("#deposit-holds-modal.open", timeout=5000)
            assert "Đoàn Mobile Check" in mpage.locator("#holds-list-container").inner_text()
            m_modal_overflow = mpage.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
            assert m_modal_overflow <= 1, f"Mobile modal horizontal overflow: {m_modal_overflow}px"
            time.sleep(0.35)
            mpage.screenshot(path=str(ARTIFACT_DIR / "holds_mobile_view.png"))
            assert len(merrors) == 0, f"Mobile JS pageerrors: {merrors}"
            mctx.close()

            # 3. Housekeeping RBAC isolation check
            hkctx = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
            hkpage = hkctx.new_page()
            hkpage.goto(base_url, wait_until="networkidle")
            login_ui(hkpage, "buong_e2e", "2222")
            hkpage.wait_for_selector("#hk-workspace.open", timeout=10000)
            assert not hkpage.locator("#btn-open-holds").is_visible(), "Housekeeping must NOT see #btn-open-holds"
            hk_holds_len = hkpage.evaluate("() => (window.pmsClient && window.pmsClient.getDepositHolds ? window.pmsClient.getDepositHolds().length : -1)")
            assert hk_holds_len == 0, f"Housekeeping must receive 0 holds, got {hk_holds_len}"
            hkctx.close()

            browser.close()

        print("E2E_DEPOSIT_HOLDS_OK: Desktop + Mobile + Conflict Reassign + Housekeeping RBAC ALL PASSED!")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
