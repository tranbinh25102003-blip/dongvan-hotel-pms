#!/usr/bin/env python3
"""
Production E2E Verification — Auth (API + SSE), Strict Server Mode, Offline Catch-up,
and Live Release Upgrade A (1.2.0-A) -> B (1.2.1-B) across TWO isolated real Chrome sessions
(PC 1440x900 + Mobile 390x844, zero shared localStorage/cookies).
"""

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

REPO_DIR = Path(__file__).resolve().parent.parent
CHROME_PATH = "/usr/bin/google-chrome"
PASSCODE = "Dongvan2026!"


def get_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for_health(base_url, expected_version=None, timeout=12.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{base_url}/api/health", timeout=1.5) as r:
                data = json.loads(r.read().decode("utf-8"))
                if data.get("ok"):
                    if expected_version is None or data.get("appVersion") == expected_version:
                        return data
        except Exception:
            pass
        time.sleep(0.15)
    raise RuntimeError(f"Server at {base_url} did not become healthy (expected_version={expected_version})")


def start_server(port, db_path, app_version, build_id):
    env = os.environ.copy()
    env["HOST"] = "127.0.0.1"
    env["PORT"] = str(port)
    env["PMS_DB_PATH"] = str(db_path)
    env["NODE_ENV"] = "production"
    env["PMS_AUTH_REQUIRED"] = "true"
    env["PMS_AUTH_PASSCODE"] = PASSCODE
    env["PMS_COOKIE_SECURE"] = "false"  # localhost HTTP test; production uses HTTPS + Secure=true
    env["PMS_SEED_ON_EMPTY"] = "false"
    env["APP_VERSION"] = app_version
    env["APP_BUILD_ID"] = build_id
    proc = subprocess.Popen(
        ["node", str(REPO_DIR / "server" / "index.js")],
        cwd=str(REPO_DIR),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    wait_for_health(f"http://127.0.0.1:{port}", expected_version=app_version)
    return proc


def stop_server(proc):
    if proc and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=3)


def check_unauth_401(url):
    try:
        urllib.request.urlopen(url, timeout=2.0)
        raise AssertionError(f"Expected 401 from {url}, got 200")
    except urllib.error.HTTPError as e:
        assert e.code == 401, f"Expected 401 from {url}, got {e.code}"


def main():
    tmp_dir = Path(tempfile.mkdtemp(prefix="pms-e2e-prod-"))
    db_path = tmp_dir / "prod-hotel.sqlite"
    port = get_free_port()
    base_url = f"http://127.0.0.1:{port}"
    today_iso = time.strftime("%Y-%m-%d")
    tomorrow_iso = time.strftime("%Y-%m-%d", time.localtime(time.time() + 86400))

    srv_proc = None
    results = {"pass": [], "timings_ms": {}}

    try:
        # 1. Start Server Version A
        srv_proc = start_server(port, db_path, app_version="1.2.0-A", build_id="release-A-001")

        # Verify API and SSE strictly block unauthenticated access
        check_unauth_401(f"{base_url}/api/state")
        check_unauth_401(f"{base_url}/api/events")
        results["pass"].append("1. Unauthenticated /api/state & SSE /api/events strictly return 401")

        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path=CHROME_PATH,
                headless=True,
                args=["--no-sandbox", "--disable-gpu"],
            )

            pc_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
            mob_ctx = browser.new_context(
                viewport={"width": 390, "height": 844},
                is_mobile=True,
                has_touch=True,
            )

            pc = pc_ctx.new_page()
            mob = mob_ctx.new_page()
            pc_errors = []
            mob_errors = []
            pc.on("pageerror", lambda err: pc_errors.append(str(err)))
            mob.on("pageerror", lambda err: mob_errors.append(str(err)))

            # Open same URL on both PC & Mobile
            pc.goto(base_url, wait_until="networkidle")
            mob.goto(base_url, wait_until="networkidle")

            # Both must show Auth Overlay (no guest data visible before login)
            pc.wait_for_selector("#auth-overlay.open", timeout=6000)
            mob.wait_for_selector("#auth-overlay.open", timeout=6000)

            # Login on PC as Ngọc and on Mobile as Tường Vi (legacy reception accounts)
            pc.select_option("#auth-staff", "Ngọc")
            pc.fill("#auth-passcode", PASSCODE)
            pc.click("#auth-submit")
            pc.wait_for_selector("#auth-overlay.open", state="detached", timeout=6000)
            pc.wait_for_function("() => window.pmsClient && window.pmsClient.getStatus().connectionStatus === 'connected'", timeout=6000)

            mob.select_option("#auth-staff", "Tường Vi")
            mob.fill("#auth-passcode", PASSCODE)
            mob.click("#auth-submit")
            mob.wait_for_selector("#auth-overlay.open", state="detached", timeout=6000)
            mob.wait_for_function("() => window.pmsClient && window.pmsClient.getStatus().connectionStatus === 'connected'", timeout=6000)

            pc_ver_a = pc.evaluate("() => window.pmsClient.getVersionInfo().appVersion")
            mob_ver_a = mob.evaluate("() => window.pmsClient.getVersionInfo().appVersion")
            assert pc_ver_a == "1.2.0-A" and mob_ver_a == "1.2.0-A", f"Expected 1.2.0-A, got PC={pc_ver_a}, Mob={mob_ver_a}"
            results["pass"].append("2. PC & Mobile login via unified overlay, connect SSE & run Version A (1.2.0-A)")

            # 2. PC creates booking on Room 202 (Twins + red G) -> Mobile sees automatically < 2s
            pc.click("#btn-new-booking")
            pc.wait_for_selector("#booking-modal.open")
            pc.select_option("#field-room", "202")
            pc.fill("#field-checkin", today_iso)
            pc.fill("#field-checkout", tomorrow_iso)
            pc.fill("#field-guest-name", "Chị Lan Prod Sync")
            pc.fill("#field-phone", "0988112233")
            pc.fill("#field-total-amount", "1500000")
            pc.fill("#field-paid-amount", "500000")
            pc.click('#pc-initial-payment-dest-box [data-init-fund="bank_main"]')
            pc.check("#field-merge-bed")
            pc.select_option("#field-confirmed-by", "Ngọc")

            t0 = time.perf_counter()
            pc.click("#btn-save-booking")
            mob.wait_for_function(
                "() => document.querySelector('#m-rooms-list') && document.querySelector('#m-rooms-list').innerText.includes('Chị Lan Prod Sync')",
                timeout=5000,
            )
            ms_pc_to_mob = round((time.perf_counter() - t0) * 1000, 1)
            results["timings_ms"]["pc_to_mobile_ms"] = ms_pc_to_mob
            assert ms_pc_to_mob < 2000, f"PC -> Mobile sync took {ms_pc_to_mob}ms (> 2000ms)"
            results["pass"].append(f"3. PC create Room 202 -> Mobile live update in {ms_pc_to_mob}ms")

            # 3. Mobile collects full deposit (500k -> 1.5M) -> PC sees exact paid amount < 2s
            mob.locator("#m-rooms-list [data-room-id='202'] .m-turn-box").first.click()
            mob.wait_for_selector("#m-sheet-booking.open")
            mob.click("#m-bk-mark-paid")
            t1 = time.perf_counter()
            mob.click("#m-bk-save")
            pc.wait_for_function(
                "() => { const b = window.pmsClient.getBookings().find(x => x.guestName === 'Chị Lan Prod Sync'); return b && Number(b.paidAmount) === 1500000; }",
                timeout=5000,
            )
            ms_mob_to_pc = round((time.perf_counter() - t1) * 1000, 1)
            results["timings_ms"]["mobile_to_pc_ms"] = ms_mob_to_pc
            assert ms_mob_to_pc < 2000, f"Mobile -> PC sync took {ms_mob_to_pc}ms (> 2000ms)"
            results["pass"].append(f"4. Mobile collect full payment -> PC live update in {ms_mob_to_pc}ms")

            # 4. Mobile offline test: MUST NOT fall back to localStorage, MUST NOT claim saved, catches up on reconnect with zero duplicates
            mob.locator("#m-rooms-list [data-room-id='101'] [data-m-book-room='101']").click()
            mob.wait_for_selector("#m-sheet-booking.open")
            mob.fill("#m-f-guest-name", "Khách Offline Strict")
            mob.fill("#m-f-total", "1200000")
            mob.fill("#m-f-paid", "400000")
            mob.click('#m-initial-payment-dest-box [data-m-init-fund="bank_main"]')

            mob_ctx.set_offline(True)
            mob.click("#m-bk-save")
            mob.wait_for_selector("#m-bk-error.show", timeout=4000)
            # Verify mode stayed strictly "server" and draft stayed intact
            mob_mode = mob.evaluate("() => window.pmsClient.getStatus().mode")
            assert mob_mode == "server", f"Hosted mobile silently fell back to {mob_mode}!"
            assert mob.input_value("#m-f-guest-name") == "Khách Offline Strict"

            # Meanwhile PC books Dorm Slot 4 while Mobile is offline
            pc.click("#btn-open-dorm-today")
            pc.wait_for_selector("#dorm-modal.open")
            pc.locator("#dorm-slot-grid [data-book-slot='4']").click()
            pc.fill("#dorm-guest-name", "Anh Tài Xế Offline Catchup")
            pc.fill("#dorm-total-amount", "200000")
            pc.fill("#dorm-paid-amount", "200000")
            pc.click("#btn-dorm-save")
            pc.wait_for_function("() => window.pmsClient.getBookings().some(b => b.guestName === 'Anh Tài Xế Offline Catchup')", timeout=5000)
            pc.click("#btn-close-dorm")

            # Mobile comes back online -> catches up PC's Dorm booking AND saves its preserved draft cleanly once
            mob_ctx.set_offline(False)
            mob.wait_for_function("() => window.pmsClient.getBookings().some(b => b.guestName === 'Anh Tài Xế Offline Catchup')", timeout=6000)
            mob.click("#m-bk-save")
            mob.wait_for_selector("#m-sheet-booking.open", state="detached", timeout=5000)
            pc.wait_for_function("() => window.pmsClient.getBookings().filter(b => b.guestName === 'Khách Offline Strict').length === 1", timeout=5000)
            results["pass"].append("5. Mobile offline blocked save (strict server mode), caught up PC Dorm booking, and saved draft once on reconnect")

            # 5. LIVE RELEASE UPGRADE A (1.2.0-A) -> B (1.2.1-B) WHILE BOTH DEVICES ARE OPEN!
            # Mobile opens Room 301 booking form and starts typing a draft (MUST NOT be wiped!)
            mob.locator("#m-rooms-list [data-room-id='301'] [data-m-book-room='301']").click()
            mob.wait_for_selector("#m-sheet-booking.open")
            mob.fill("#m-f-guest-name", "Khách Đang Nhập Khi Upgrade")
            mob.fill("#m-f-total", "2200000")
            mob.fill("#m-f-paid", "1000000")
            mob.click('#m-initial-payment-dest-box [data-m-init-fund="bank_reception"]')
            mob.fill("#m-f-notes", "Khach den muon 21h - giu ban nhap A->B")

            # PC is IDLE on the main calendar!
            assert pc.evaluate("() => !document.getElementById('booking-modal').classList.contains('open')")

            # Deploy Version B (stop Server A -> start Server B on SAME port & SAME SQLite DB!)
            stop_server(srv_proc)
            srv_proc = start_server(port, db_path, app_version="1.2.1-B", build_id="release-B-002")

            # Trigger immediate version/SSE catchup check (or wait for SSE reconnect which runs within ~1s)
            t_up = time.perf_counter()
            pc.wait_for_function(
                "() => window.pmsClient && window.pmsClient.getVersionInfo().appVersion === '1.2.1-B' && window.pmsClient.getStatus().authenticated === true",
                timeout=12000,
            )
            ms_pc_upgrade = round((time.perf_counter() - t_up) * 1000, 1)
            results["timings_ms"]["pc_auto_upgrade_ms"] = ms_pc_upgrade

            # Verify PC stayed logged in & kept all bookings across Version A -> B
            assert not pc.locator("#auth-overlay.open").is_visible()
            pc_has_prev = pc.evaluate("() => window.pmsClient.getBookings().some(b => b.guestName === 'Chị Lan Prod Sync')")
            assert pc_has_prev, "PC lost previous bookings after A->B upgrade!"

            # Verify Mobile (BUSY typing) DID NOT reload mid-edit, showed #app-update-banner, AND kept typed draft intact!
            mob.wait_for_selector("#app-update-banner.show", timeout=10000)
            mob_still_vA = mob.evaluate("() => window.pmsClient.getVersionInfo().appVersion")
            assert mob_still_vA == "1.2.0-A", f"Mobile prematurely reloaded while receptionist was typing! (ver={mob_still_vA})"
            assert mob.locator("#m-sheet-booking.open").is_visible(), "Mobile booking sheet was closed mid-typing!"
            assert mob.input_value("#m-f-notes") == "Khach den muon 21h - giu ban nhap A->B", "Mobile typed draft note was lost!"

            # Now receptionist finishes saving the booking on Mobile -> commits to Server B AND Mobile auto-upgrades to 1.2.1-B!
            mob.click("#m-bk-save")
            mob.wait_for_function(
                "() => window.pmsClient && window.pmsClient.getVersionInfo().appVersion === '1.2.1-B' && window.pmsClient.getStatus().authenticated === true",
                timeout=12000,
            )
            # Verify the booking typed during A->B deploy is saved in SQLite and visible on BOTH PC and Mobile on Version B!
            mob.wait_for_function(
                "() => window.pmsClient.getBookings().some(b => b.guestName === 'Khách Đang Nhập Khi Upgrade' && b.notes.includes('giu ban nhap A->B'))",
                timeout=6000,
            )
            pc.wait_for_function(
                "() => window.pmsClient.getBookings().some(b => b.guestName === 'Khách Đang Nhập Khi Upgrade' && b.notes.includes('giu ban nhap A->B'))",
                timeout=6000,
            )
            assert not mob.locator("#auth-overlay.open").is_visible()
            results["pass"].append(
                f"6. Live Release A (1.2.0-A) -> B (1.2.1-B): Idle PC auto-updated in {ms_pc_upgrade}ms (stayed logged in); "
                "Busy Mobile deferred update, preserved draft note, saved booking to B, then auto-updated to 1.2.1-B!"
            )

            assert len(pc_errors) == 0, f"PC JS page errors: {pc_errors}"
            assert len(mob_errors) == 0, f"Mobile JS page errors: {mob_errors}"
            results["pass"].append("7. Zero uncaught JS page errors on PC & Mobile throughout auth, sync, offline & live A->B upgrade")

            browser.close()

        print(json.dumps(results, ensure_ascii=False, indent=2))
        return 0
    finally:
        stop_server(srv_proc)
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
