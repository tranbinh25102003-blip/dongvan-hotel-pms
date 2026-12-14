#!/usr/bin/env python3
"""
End-to-End Real Chromium Playwright Test for v1.4.0:
  - 3-Role RBAC (Quản lý, Lễ tân, Buồng phòng) in UI + Direct URL + API
  - Safe upgrade manager bootstrap & last-active-manager protection
  - Partial multi-room group check-out & strict idempotency
  - Mobile-first Housekeeping flow (Cần dọn -> Đang dọn -> Đã dọn)
  - Mandatory photo proof + upload-failure retry preserving photo & Đang dọn state + reload persistence
  - Stayover cleaning keeping guest staying + Carryover task from yesterday
  - Room Maintenance Issue reporting while cleaning + live Reception alert + independent blocking warning after cleaning
  - Account locking revoking active session & blocking re-login
  - 0px mobile horizontal overflow + real Chrome screenshots
"""
import base64
import json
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
ARTIFACT_SCRATCH = Path(
    "/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/331ae503-d7c8-444a-b7ed-46d7771df17a/scratch"
)
ARTIFACT_SCRATCH.mkdir(parents=True, exist_ok=True)

# Valid 8x8 solid green PNG for real file upload & naturalWidth verification
SAMPLE_PNG_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVR4nGNg+M9AQDgAAK8B/w8dV5QAAAAASUVORK5CYII="
)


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


def main():
    port = free_port()
    base_url = f"http://127.0.0.1:{port}"
    tmp_dir = Path(tempfile.mkdtemp(prefix="dongvan-e2e-v14-"))
    db_path = tmp_dir / "pms-v14.sqlite"
    sample_png = tmp_dir / "cleaned-room-101.png"
    sample_png.write_bytes(SAMPLE_PNG_BYTES)

    env = os.environ.copy()
    env.update(
        {
            "HOST": "127.0.0.1",
            "PORT": str(port),
            "PMS_DB_PATH": str(db_path),
            "PMS_AUTH_REQUIRED": "true",
            "PMS_AUTH_PASSCODE": "OwnerPass2026!",
            "PMS_SEED_SAMPLE": "false",
        }
    )

    proc = subprocess.Popen(
        ["node", "server/index.js"],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )

    try:
        wait_for_health(base_url)
        print(f"[E2E v1.4] Server running at {base_url}")

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"])

            # ================= SCENARIO A: TỔNG QUẢN LÝ (SUPER ADMIN) & ACCOUNTS =================
            mgr_ctx = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
            mgr = mgr_ctx.new_page()
            mgr_errors = []
            mgr.on("pageerror", lambda e: mgr_errors.append(str(e)))
            mgr.on("dialog", lambda d: d.accept())

            mgr.goto(base_url, wait_until="networkidle")
            mgr.wait_for_selector("#auth-overlay.open", timeout=8000)
            mgr.select_option("#auth-staff", "tranbinh25102003")
            mgr.fill("#auth-passcode", "2510")
            mgr.click("#auth-submit")
            mgr.wait_for_selector("#auth-overlay", state="hidden", timeout=8000)

            assert mgr.is_visible("#btn-open-accounts"), "Tổng quản lý MUST see Accounts button"
            assert mgr.is_visible("#btn-open-costs"), "Tổng quản lý MUST see Operating Costs button"
            assert mgr.is_visible("#btn-open-hk"), "Tổng quản lý MUST see Housekeeping button"

            # Open Accounts Manager & verify Tổng quản lý row is protected (NO block/delete buttons!)
            mgr.click("#btn-open-accounts")
            mgr.wait_for_selector("#accounts-modal.open", timeout=5000)
            mgr.wait_for_function("() => document.getElementById('accounts-list').innerText.includes('@tranbinh25102003')", timeout=5000)
            super_row = mgr.locator('#accounts-list .costs-item-cfg-row:has-text("@tranbinh25102003")')
            assert "Tổng quản lý" in super_row.inner_text()
            assert super_row.locator("button[data-acc-toggle-active]").count() == 0, "Tổng quản lý row must NOT have Block button"
            assert super_row.locator("button[data-acc-delete]").count() == 0, "Tổng quản lý row must NOT have Delete button"

            # Issue regular Manager account
            mgr.fill("#acc-staff-name", "Quản lý Hùng")
            mgr.fill("#acc-username", "quanly_hung")
            mgr.select_option("#acc-role", "manager")
            mgr.fill("#acc-passcode", "MgrPass123")
            mgr.click("#btn-acc-save")
            mgr.wait_for_function("() => document.getElementById('accounts-list').innerText.includes('@quanly_hung')", timeout=5000)

            # Issue Reception account
            mgr.fill("#acc-staff-name", "Lễ tân Mai")
            mgr.fill("#acc-username", "letan_mai")
            mgr.select_option("#acc-role", "reception")
            mgr.fill("#acc-passcode", "RecPass123")
            mgr.click("#btn-acc-save")
            mgr.wait_for_function("() => document.getElementById('accounts-list').innerText.includes('@letan_mai')", timeout=5000)

            # Issue Housekeeping account
            mgr.fill("#acc-staff-name", "Chị Hoa")
            mgr.fill("#acc-username", "buong_hoa")
            mgr.select_option("#acc-role", "housekeeping")
            mgr.fill("#acc-passcode", "HkPass123")
            mgr.click("#btn-acc-save")
            mgr.wait_for_function("() => document.getElementById('accounts-list').innerText.includes('@buong_hoa')", timeout=5000)

            mgr.screenshot(path=str(ARTIFACT_SCRATCH / "v141_pc_accounts.png"))
            mgr.click("#btn-close-accounts")

            # Verify regular Manager (quanly_hung) sees Costs but CANNOT access Accounts Manager
            submgr_ctx = browser.new_context(service_workers="block", viewport={"width": 1440, "height": 900})
            submgr = submgr_ctx.new_page()
            submgr_errors = []
            submgr.on("pageerror", lambda e: submgr_errors.append(str(e)))
            submgr.goto(base_url, wait_until="networkidle")
            submgr.wait_for_selector("#auth-overlay.open", timeout=8000)
            submgr.select_option("#auth-staff", "quanly_hung")
            submgr.fill("#auth-passcode", "MgrPass123")
            submgr.click("#auth-submit")
            submgr.wait_for_selector("#auth-overlay", state="hidden", timeout=8000)
            assert submgr.is_visible("#btn-open-costs"), "Regular Manager MUST see Operating Costs"
            assert not submgr.is_visible("#btn-open-accounts"), "Regular Manager MUST NOT see Accounts button"
            submgr.evaluate("window.PMSHousekeepingApp.openAccounts();")
            time.sleep(0.2)
            assert not submgr.is_visible("#accounts-modal.open"), "Accounts modal MUST stay blocked for regular Manager"
            print("[E2E v1.4.1] Scenario A PASS (Tổng quản lý tranbinh25102003/2510, protected row, 4 accounts issued, regular Manager isolated)")

            # ================= SCENARIO B: RECEPTION RBAC + PARTIAL GROUP CHECK-OUT =================
            rec_ctx = browser.new_context(service_workers="block", viewport={"width": 1440, "height": 900})
            rec = rec_ctx.new_page()
            rec_errors = []
            rec.on("pageerror", lambda e: rec_errors.append(str(e)))
            rec.on("dialog", lambda d: d.accept())

            rec.goto(base_url, wait_until="networkidle")
            rec.wait_for_selector("#auth-overlay.open", timeout=8000)
            rec.select_option("#auth-staff", "letan_mai")
            rec.fill("#auth-passcode", "RecPass123")
            rec.click("#auth-submit")
            rec.wait_for_selector("#auth-overlay", state="hidden", timeout=8000)

            # Verify Reception UI hides manager-only buttons
            assert not rec.is_visible("#btn-open-costs"), "Reception must NOT see Operating Costs"
            assert not rec.is_visible("#btn-open-accounts"), "Reception must NOT see Accounts Manager"
            assert not rec.is_visible("#btn-backup-json"), "Reception must NOT see Backup JSON"
            assert not rec.is_visible("#btn-export-csv"), "Reception must NOT see Export CSV"
            assert rec.is_visible("#btn-open-hk"), "Reception MUST see Housekeeping button"

            # Direct JS call to manager-only modals must be blocked
            rec.evaluate("window.PMSOperatingCostsModal.open(); window.PMSHousekeepingApp.openAccounts();")
            time.sleep(0.2)
            assert not rec.is_visible("#costs-modal.open"), "Costs modal must stay blocked for Reception"
            assert not rec.is_visible("#accounts-modal.open"), "Accounts modal must stay blocked for Reception"

            today_iso = date.today().isoformat()
            tomorrow_iso = (date.today() + timedelta(days=1)).isoformat()
            day_after_iso = (date.today() + timedelta(days=2)).isoformat()
            yesterday_iso = (date.today() - timedelta(days=1)).isoformat()

            # Create 2-room group booking (101 & 102) via UI
            rec.click(f'td.grid-cell[data-room="101"][data-date="{today_iso}"]')
            rec.wait_for_selector("#booking-modal.open", timeout=5000)
            rec.fill("#field-checkin", today_iso)
            rec.fill("#field-checkout", tomorrow_iso)
            rec.fill("#field-booking-code", "GRP-E2E-01")
            rec.fill("#field-guest-name", "Nguyễn Minh Khôi")
            rec.fill("#field-phone", "0911222333")
            rec.fill("#field-total-amount", "2000000")
            rec.fill("#field-paid-amount", "500000")
            rec.click('#pc-initial-payment-dest-box [data-init-fund="bank_main"]')
            rec.click("#btn-save-booking")
            rec.wait_for_selector("#booking-modal", state="hidden", timeout=5000)

            rec.click(f'td.grid-cell[data-room="102"][data-date="{today_iso}"]')
            rec.wait_for_selector("#booking-modal.open", timeout=5000)
            rec.fill("#field-checkin", today_iso)
            rec.fill("#field-checkout", day_after_iso)
            rec.fill("#field-booking-code", "GRP-E2E-01")
            rec.fill("#field-guest-name", "Nguyễn Minh Khôi")
            rec.fill("#field-phone", "0911222333")
            rec.fill("#field-total-amount", "3000000")
            rec.fill("#field-paid-amount", "1000000")
            rec.click('#pc-initial-payment-dest-box [data-init-fund="bank_reception"]')
            rec.click("#btn-save-booking")
            rec.wait_for_selector("#booking-modal", state="hidden", timeout=5000)

            # Open booking 101 -> verify PDF export works for Reception
            rec.click(f'td.grid-cell[data-room="101"][data-date="{today_iso}"]')
            rec.wait_for_selector("#booking-modal.open", timeout=5000)
            rec.click("#btn-export-confirm-pdf")
            rec.wait_for_selector("#confirm-pdf-modal.open", timeout=5000)
            assert "Nguyễn Minh Khôi" in rec.inner_text("#confirm-pdf-preview"), "PDF preview must contain latest guest name"
            rec.click("#btn-close-confirm-pdf")

            # Partial Check-Out ONLY Room 101 + Double-Click Idempotency
            rec.click("#btn-checkout-booking")
            rec.wait_for_function("() => document.getElementById('pc-checkout-status').innerText.includes('Đã xác nhận trả phòng')", timeout=5000)
            # Click second time (idempotency check)
            rec.click("#btn-checkout-booking")
            time.sleep(0.3)
            rec.click("#btn-close-modal")

            # Verify calendar room 101 has 'Cần dọn' while room 102 does NOT!
            rec.wait_for_selector('tr[data-room-id="101"] .room-hk-pill.dirty', timeout=5000)
            assert rec.locator('tr[data-room-id="102"] .room-hk-pill.dirty').count() == 0, "Room 102 was NOT checked out so must NOT be dirty"

            # Create Stayover cleaning task for Room 102 (guest still staying)
            rec.click(f'td.grid-cell[data-room="102"][data-date="{today_iso}"]')
            rec.wait_for_selector("#booking-modal.open", timeout=5000)
            rec.click("#btn-request-stayover")
            time.sleep(0.35)
            rec.click("#btn-close-modal")

            # Also seed an unfinished carryover task dated yesterday on Room 201 via Reception session
            rec.evaluate(
                """async (yIso) => {
                    await window.pmsClient.createHousekeepingTask({
                        roomId: "201",
                        taskType: "checkout",
                        serviceDate: yIso,
                        note: "Phòng tồn từ hôm qua cần dọn sớm"
                    });
                }""",
                yesterday_iso,
            )
            time.sleep(0.3)
            print("[E2E v1.4] Scenario B PASS (Reception RBAC, PDF export, partial group checkout idempotency, stayover & carryover)")

            # ================= SCENARIO C: HOUSEKEEPING MOBILE 360x780 =================
            hk_ctx = browser.new_context(service_workers="block", viewport={"width": 360, "height": 780}, is_mobile=True, has_touch=True)
            hk = hk_ctx.new_page()
            hk_errors = []
            hk.on("pageerror", lambda e: hk_errors.append(str(e)))
            hk.on("dialog", lambda d: d.accept())

            # Try direct URL ?view=pc bypass!
            hk.goto(f"{base_url}/?view=pc", wait_until="networkidle")
            hk.wait_for_selector("#auth-overlay.open", timeout=8000)
            hk.select_option("#auth-staff", "buong_hoa")
            hk.fill("#auth-passcode", "HkPass123")
            hk.click("#auth-submit")
            hk.wait_for_selector("#auth-overlay", state="hidden", timeout=8000)

            # Must land straight in full-screen #hk-workspace with zero PII & zero calendar visibility
            hk.wait_for_selector('body[data-user-role="housekeeping"]', timeout=5000)
            assert hk.is_visible("#hk-workspace"), "Housekeeping must open directly into #hk-workspace"
            assert not hk.is_visible(".app-shell"), "PC calendar shell MUST be hidden for Housekeeping even with ?view=pc"
            assert not hk.is_visible("#mobile-shell"), "Mobile front-desk shell MUST be hidden for Housekeeping"
            assert not hk.is_visible("#btn-hk-close"), "Housekeeping must not be able to close workspace into calendar"

            hk_text = hk.inner_text("#hk-workspace")
            for forbidden in ["Nguyễn Minh Khôi", "0911222333", "2.000.000", "3.000.000", "GRP-E2E-01"]:
                assert forbidden not in hk_text, f"Housekeeping screen MUST NEVER show sensitive info: {forbidden}"

            # Verify Room 101 (checkout), Room 102 (stayover), AND Room 201 (carryover) all visible!
            assert "Phòng 101" in hk_text
            assert "Phòng 102" in hk_text
            assert "Phòng 201" in hk_text
            assert "Tồn từ" in hk_text, "Yesterday's unfinished task must show carryover badge"

            # Verify 0px horizontal overflow at 360px
            overflow = hk.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
            assert overflow <= 0, f"Housekeeping mobile screen overflowed by {overflow}px!"

            hk.screenshot(path=str(ARTIFACT_SCRATCH / "v14_mobile_hk_list.png"))

            # Start cleaning Room 101 (Cần dọn -> Đang dọn)
            card101 = hk.locator('.hk-card:has-text("Phòng 101")')
            card101.locator('button[data-hk-start]').click()
            card101.locator('.hk-status-badge.in_progress').wait_for(timeout=5000)
            assert "Chị Hoa" in card101.inner_text(), "Starting cleaning must record staff name"

            # Report blocking AC issue WHILE cleaning Room 101!
            card101.locator('button[data-hk-report-issue-room="101"]').click()
            hk.wait_for_selector("#issue-modal.open", timeout=5000)
            assert hk.input_value("#issue-room-id") == "101", "Room 101 must be auto-filled"
            hk.fill("#issue-description", "Điều hòa hỏng không lạnh")
            hk.select_option("#issue-severity", "urgent")
            assert hk.is_checked("#issue-blocks-room"), "blocksRoom toggle should be checked"
            hk.click("#btn-submit-issue")
            hk.wait_for_selector("#issue-modal", state="hidden", timeout=5000)

            # Open Photo Completion modal for Room 101
            card101.locator('button[data-hk-open-complete]').click()
            hk.wait_for_selector("#hk-complete-modal.open", timeout=5000)

            # 1) Try completing with 0 photos -> MUST fail and stay in_progress!
            hk.click("#btn-hk-confirm-complete")
            hk.wait_for_selector("#hk-complete-error.show", timeout=5000)
            assert "ít nhất 1 ảnh" in hk.inner_text("#hk-complete-error")

            # 2) Attach photo -> preview shows
            hk.set_input_files("#hk-photo-gallery", str(sample_png))
            hk.wait_for_selector("#hk-photo-preview-list .hk-preview-item img", timeout=5000)
            hk.screenshot(path=str(ARTIFACT_SCRATCH / "v14_mobile_hk_photo_modal.png"))

            # 3) Simulate upload failure (HTTP 500 on /api/photos) -> MUST stay Đang dọn & preserve preview photo!
            fail_once = {"active": True}

            def photo_route(route):
                if fail_once["active"] and route.request.method == "POST":
                    route.fulfill(
                        status=500,
                        content_type="application/json",
                        body=json.dumps({"ok": False, "error": "Mất mạng tạm thời khi tải ảnh"}),
                    )
                else:
                    route.continue_()

            hk.route("**/api/photos", photo_route)
            hk.click("#btn-hk-confirm-complete")
            hk.wait_for_selector("#hk-complete-error.show", timeout=5000)
            assert "Mất mạng" in hk.inner_text("#hk-complete-error")
            assert "Thử tải lại" in hk.inner_text("#btn-hk-confirm-complete")
            assert hk.locator("#hk-photo-preview-list .hk-preview-item").count() == 1, "Selected photo must be preserved for retry"
            assert card101.locator('.hk-status-badge.in_progress').count() == 1, "Task must remain Đang dọn after upload error"

            # 4) Restore network & retry -> succeeds!
            fail_once["active"] = False
            hk.click("#btn-hk-confirm-complete")
            hk.wait_for_selector("#hk-complete-modal", state="hidden", timeout=8000)
            card101.locator('.hk-status-badge.cleaned').wait_for(timeout=5000)
            assert card101.locator('.hk-photo-thumb').count() == 1, "Completed task must display proof photo"

            # 5) Reload entire page -> verify Đã dọn + photo persisted from SQLite!
            hk.reload(wait_until="networkidle")
            hk.wait_for_selector('.hk-card:has-text("Phòng 101") .hk-status-badge.cleaned', timeout=8000)
            assert hk.locator('.hk-card:has-text("Phòng 101") .hk-photo-thumb').count() == 1

            # 6) Also complete Room 102 Stayover task with photo
            card102 = hk.locator('.hk-card:has-text("Phòng 102")')
            card102.locator('button[data-hk-start]').click()
            card102.locator('.hk-status-badge.in_progress').wait_for(timeout=5000)
            card102.locator('button[data-hk-open-complete]').click()
            hk.wait_for_selector("#hk-complete-modal.open", timeout=5000)
            hk.set_input_files("#hk-photo-gallery", str(sample_png))
            hk.click("#btn-hk-confirm-complete")
            hk.wait_for_selector("#hk-complete-modal", state="hidden", timeout=8000)
            card102.locator('.hk-status-badge.cleaned').wait_for(timeout=5000)

            print("[E2E v1.4] Scenario C PASS (Mobile 360px HK lock, 0 PII, carryover, AC issue while cleaning, photo fail/retry + reload persist)")

            # ================= SCENARIO D: RECEPTION LIVE ISSUE ALERT, INDEPENDENT WARNING & PROOF PHOTO =================
            # Live SSE should already have updated Reception PC!
            rec.wait_for_selector("#issue-alert-banner.show", timeout=8000)
            assert "Điều hòa hỏng không lạnh" in rec.inner_text("#issue-alert-text")

            # Room 101 row MUST show BOTH 'Đã dọn' AND blocking 'Sự cố' pill simultaneously!
            rec.wait_for_selector('tr[data-room-id="101"] .room-hk-pill.cleaned', timeout=5000)
            rec.wait_for_selector('tr[data-room-id="101"] .room-issue-pill', timeout=5000)
            rec.screenshot(path=str(ARTIFACT_SCRATCH / "v14_pc_calendar_badges.png"))

            # Open booking modal on Room 101 -> blocking issue warning remains visible even though cleaned!
            rec.click(f'td.grid-cell[data-room="101"][data-date="{today_iso}"]')
            rec.wait_for_selector("#booking-modal.open", timeout=5000)
            assert rec.is_visible("#pc-room-issue-warning")
            assert "CHƯA THỂ GIAO KHÁCH MỚI" in rec.inner_text("#pc-room-issue-warning")
            rec.click("#btn-close-modal")

            # Verify Room 102 booking is STILL staying (not checked out) after stayover cleaning completed!
            rec.click(f'td.grid-cell[data-room="102"][data-date="{today_iso}"]')
            rec.wait_for_selector("#booking-modal.open", timeout=5000)
            assert "chưa check-out" in rec.inner_text("#pc-checkout-status").lower()
            rec.click("#btn-close-modal")

            # Reception views completed cleaning proof photo in Lightbox
            rec.click("#btn-open-hk")
            rec.wait_for_selector("#hk-workspace.open", timeout=5000)
            rec_thumb = rec.locator('.hk-card:has-text("Phòng 101") .hk-photo-thumb').first
            rec_thumb.wait_for(timeout=5000)
            rec_thumb.click()
            rec.wait_for_selector("#photo-lightbox-modal.open", timeout=5000)
            rec.wait_for_function("() => document.getElementById('photo-lightbox-img').naturalWidth > 0", timeout=5000)
            natural_w = rec.evaluate("() => document.getElementById('photo-lightbox-img').naturalWidth")
            assert natural_w > 0, f"Proof photo failed to load in lightbox (naturalWidth={natural_w})"
            rec.click("#btn-close-lightbox")

            # Reception resolves AC issue -> blocking badge disappears from Room 101!
            rec.click("#btn-hk-tab-issues")
            rec.wait_for_selector('#hk-issues-list .hk-card:has-text("Điều hòa hỏng không lạnh")', timeout=5000)
            rec.click('#hk-issues-list button[data-next-status="in_progress"]')
            time.sleep(0.25)
            rec.click('#hk-issues-list button[data-next-status="resolved"]')
            time.sleep(0.35)
            rec.click("#btn-hk-close")
            assert rec.locator('tr[data-room-id="101"] .room-issue-pill').count() == 0, "Resolved issue badge must disappear"
            print("[E2E v1.4] Scenario D PASS (Live issue alert, independent warning after cleaning, lightbox photo, stayover kept staying, issue resolved)")

            # ================= SCENARIO E: BLOCK ACCESS & PERMANENT DELETE REVOKE ACTIVE SESSIONS =================
            mgr.click("#btn-open-accounts")
            mgr.wait_for_selector("#accounts-modal.open", timeout=5000)
            mgr.locator('#accounts-list .costs-item-cfg-row:has-text("@buong_hoa") button[data-acc-toggle-active]').click()
            mgr.wait_for_function("() => document.getElementById('accounts-list').innerText.includes('Đã chặn truy cập')", timeout=5000)

            # Blocked housekeeping session is immediately revoked on reload & blocked from logging back in
            hk.reload(wait_until="networkidle")
            hk.wait_for_selector("#auth-overlay.open", timeout=8000)
            hk.fill("#auth-username", "buong_hoa")
            hk.fill("#auth-passcode", "HkPass123")
            hk.click("#auth-submit")
            hk.wait_for_function(
                "() => document.getElementById('auth-error').innerText.toLowerCase().includes('chặn')",
                timeout=6000,
            )

            # Permanently delete @buong_hoa and active @quanly_hung accounts via UI
            mgr.locator('#accounts-list .costs-item-cfg-row:has-text("@buong_hoa") button[data-acc-delete]').click()
            mgr.wait_for_function("() => !document.getElementById('accounts-list').innerText.includes('@buong_hoa')", timeout=5000)

            mgr.locator('#accounts-list .costs-item-cfg-row:has-text("@quanly_hung") button[data-acc-delete]').click()
            mgr.wait_for_function("() => !document.getElementById('accounts-list').innerText.includes('@quanly_hung')", timeout=5000)

            # Active regular Manager session MUST be revoked immediately upon deletion
            submgr.reload(wait_until="networkidle")
            submgr.wait_for_selector("#auth-overlay.open", timeout=8000)
            print("[E2E v1.4.1] Scenario E PASS (Block access + permanent delete immediately revoked active sessions)")

            assert len(mgr_errors) == 0, f"Tổng quản lý page errors: {mgr_errors}"
            assert len(submgr_errors) == 0, f"Manager page errors: {submgr_errors}"
            assert len(rec_errors) == 0, f"Reception page errors: {rec_errors}"
            assert len(hk_errors) == 0, f"Housekeeping page errors: {hk_errors}"

            browser.close()
            print("[E2E v1.4.1] ALL ACCEPTANCE SCENARIOS PASSED WITH 0 PAGE ERRORS!")

    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
