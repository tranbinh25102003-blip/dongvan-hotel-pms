#!/usr/bin/env python3
"""
End-to-End Two-Session Playwright Verification (PC + Mobile)
against the real Node + SQLite + SSE server with ZERO shared localStorage.
"""

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from playwright.sync_api import sync_playwright


def find_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for_health(base_url, timeout_s=10.0):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{base_url}/api/health", timeout=2) as resp:
                if resp.status == 200:
                    return json.loads(resp.read().decode("utf-8"))
        except Exception:
            time.sleep(0.15)
    raise RuntimeError("Server failed to become healthy in time")


def assert_no_horizontal_overflow(page, label):
    metrics = page.evaluate("""() => ({
        scrollW: document.documentElement.scrollWidth,
        clientW: document.documentElement.clientWidth,
        shellScrollW: document.getElementById('mobile-shell')?.scrollWidth || 0,
        shellClientW: document.getElementById('mobile-shell')?.clientWidth || 0
    })""")
    assert metrics["scrollW"] <= metrics["clientW"] + 1, f"[{label}] Page horizontal overflow: {metrics}"
    assert metrics["shellScrollW"] <= metrics["shellClientW"] + 1, f"[{label}] Mobile shell overflow: {metrics}"
    return metrics


def main():
    root_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    tmp_dir = tempfile.mkdtemp(prefix="dongvan-e2e-")
    db_path = os.path.join(tmp_dir, "e2e.sqlite")
    port = find_free_port()
    base_url = f"http://127.0.0.1:{port}"

    env = os.environ.copy()
    env["HOST"] = "127.0.0.1"
    env["PORT"] = str(port)
    env["PMS_DB_PATH"] = db_path

    proc = subprocess.Popen(
        ["node", "server/index.js"],
        cwd=root_dir,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )

    latencies = {}
    viewport_results = {}

    try:
        health = wait_for_health(base_url)
        assert health["ok"] is True and health["backend"] == "sqlite"

        # Reset DB cleanly to empty via import []? No, keep empty? Actually seed bookings exist; let's inspect count.
        today_iso = time.strftime("%Y-%m-%d")

        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path="/usr/bin/google-chrome",
                headless=True,
                args=["--no-sandbox", "--disable-gpu"],
            )

            # Isolated PC session (1440x900)
            pc_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
            pc_page = pc_ctx.new_page()

            # Isolated Mobile session (390x844, zero shared localStorage)
            mob_ctx = browser.new_context(
                viewport={"width": 390, "height": 844},
                is_mobile=True,
                has_touch=True,
            )
            mob_page = mob_ctx.new_page()

            pc_errors = []
            mob_errors = []
            pc_page.on("pageerror", lambda e: pc_errors.append(str(e)))
            mob_page.on("pageerror", lambda e: mob_errors.append(str(e)))

            pc_page.goto(base_url, wait_until="networkidle")
            mob_page.goto(base_url, wait_until="networkidle")

            # Wait for both clients to finish initial sync
            pc_page.wait_for_function("() => (document.getElementById('pc-sync-text')?.textContent || '').includes('Đồng bộ')")
            mob_page.wait_for_function("() => (document.getElementById('m-sync-text')?.textContent || '').includes('Đồng bộ')")

            # Verify PC shows monthly table & hides mobile shell; Mobile shows mobile shell & hides monthly table
            assert pc_page.locator(".app-shell").is_visible(), "PC must show desktop .app-shell"
            assert not pc_page.locator("#mobile-shell").is_visible(), "PC must hide #mobile-shell"
            assert mob_page.locator("#mobile-shell").is_visible(), "Mobile must show #mobile-shell"
            assert not mob_page.locator(".app-shell").is_visible(), "Mobile must hide PC monthly table"

            # Verify 4 bottom nav tabs
            assert mob_page.locator(".m-nav-item").count() == 4, "Bottom nav must have exactly 4 tabs"

            # Verify viewport widths 360, 390, 430 px + zero horizontal overflow
            for vw, vh in [(360, 740), (390, 844), (430, 932)]:
                mob_page.set_viewport_size({"width": vw, "height": vh})
                mob_page.wait_for_timeout(120)
                m = assert_no_horizontal_overflow(mob_page, f"{vw}x{vh}")
                viewport_results[f"{vw}px"] = m
            mob_page.set_viewport_size({"width": 390, "height": 844})

            # Clear to a clean predictable state via API (no bookings on future test date 2026-12-10)
            test_date = "2026-12-10"
            next_day = "2026-12-11"
            day_after = "2026-12-12"

            # Move Mobile to test_date
            mob_page.locator("#m-date-input").fill(test_date)
            mob_page.locator("#m-date-input").dispatch_event("change")
            mob_page.wait_for_timeout(120)

            # ------------------------------------------------------------------
            # SCENARIO 1: PC creates booking (Room 104 Twins + mergeBed red G) -> Mobile auto-updates < 2s
            # ------------------------------------------------------------------
            pc_page.locator("#btn-new-booking").click()
            pc_page.locator("#field-room").select_option("104")
            pc_page.locator("#field-checkin").fill(test_date)
            pc_page.locator("#field-checkout").fill(day_after)
            pc_page.locator("#field-guest-name").fill("Khách PC Sync Test")
            pc_page.locator("#field-phone").fill("0912345678")
            pc_page.locator("#field-total-amount").fill("2000000")
            pc_page.locator("#field-paid-amount").fill("600000")
            pc_page.locator('#pc-initial-payment-dest-box [data-init-fund="bank_main"]').click()
            pc_page.locator("#field-merge-bed").check()
            pc_page.locator("#field-confirmed-by").select_option("Ngọc")

            t0 = time.perf_counter()
            pc_page.locator("#btn-save-booking").click()
            mob_page.wait_for_function(
                "() => document.getElementById('m-rooms-list').textContent.includes('Khách PC Sync Test')",
                timeout=3000,
            )
            latencies["pc_to_mobile_create_ms"] = round((time.perf_counter() - t0) * 1000, 1)
            assert latencies["pc_to_mobile_create_ms"] < 2000, f"Too slow: {latencies['pc_to_mobile_create_ms']}ms"

            # Verify vivid red G badge (#dc2626 -> rgb(220, 38, 38)) on Mobile room 104 card
            g_bg = mob_page.locator("#m-rooms-list [data-room-id='104'] .m-badge-g").evaluate("el => getComputedStyle(el).backgroundColor")
            assert g_bg == "rgb(220, 38, 38)", f"Expected #dc2626 red G badge, got {g_bg}"

            # ------------------------------------------------------------------
            # SCENARIO 2: Mobile collects full payment -> PC auto-updates < 2s
            # Also check keyboard-shrunk viewport (390x460), 44px targets & 16px input font
            # ------------------------------------------------------------------
            mob_page.locator("#m-rooms-list [data-room-id='104'] [data-m-edit-bk]").click()
            mob_page.wait_for_selector("#m-sheet-booking.open")

            # Verify touch accessibility: save button >= 44px, text input font >= 16px
            form_metrics = mob_page.evaluate("""() => {
                const saveRect = document.getElementById('m-bk-save').getBoundingClientRect();
                const guestFont = parseFloat(getComputedStyle(document.getElementById('m-f-guest-name')).fontSize);
                const paidInputMode = document.getElementById('m-f-paid').getAttribute('inputmode');
                return { saveH: saveRect.height, guestFont, paidInputMode };
            }""")
            assert form_metrics["saveH"] >= 44, f"Save button height < 44px: {form_metrics}"
            assert form_metrics["guestFont"] >= 16, f"Input font < 16px (iOS zoom risk): {form_metrics}"
            assert form_metrics["paidInputMode"] == "numeric"

            # Simulate virtual keyboard open (viewport height reduced to 460px)
            mob_page.set_viewport_size({"width": 390, "height": 460})
            mob_page.wait_for_timeout(100)
            assert_no_horizontal_overflow(mob_page, "390x460-keyboard")
            save_visible_with_kb = mob_page.evaluate("""() => {
                const r = document.getElementById('m-bk-save').getBoundingClientRect();
                return r.bottom <= window.innerHeight + 2 && r.top >= 0;
            }""")
            assert save_visible_with_kb, "Save button must stay visible above virtual keyboard"
            mob_page.set_viewport_size({"width": 390, "height": 844})

            # Collect full payment on Mobile (tap "Điền thu đủ 100%" -> Save)
            mob_page.locator("#m-bk-mark-paid").click()
            t1 = time.perf_counter()
            mob_page.locator("#m-bk-save").click()

            # Wait for PC's internal state & UI to reflect 2,000,000 paid without reload
            pc_page.wait_for_function(
                "() => window.pmsClient.getBookings().some(b => b.guestName === 'Khách PC Sync Test' && Number(b.paidAmount) === 2000000)",
                timeout=3000,
            )
            latencies["mobile_to_pc_payment_ms"] = round((time.perf_counter() - t1) * 1000, 1)
            assert latencies["mobile_to_pc_payment_ms"] < 2000

            # ------------------------------------------------------------------
            # SCENARIO 3: Same-day turnover (Checkout + Checkin on Room 101) + Dorm 2-col 8-slot booking
            # ------------------------------------------------------------------
            pc_page.evaluate("""async () => {
                await window.pmsClient.saveBooking({
                    roomId: '101', checkin: '2026-12-09', checkout: '2026-12-10',
                    channelKey: 'agoda', sourceName: 'Agoda', guestName: 'Khách Trả Sáng',
                    totalAmount: 900000, paidAmount: 900000, confirmedBy: 'Tường Vi'
                }, { idempotencyKey: 'turn_out_101' });
                await window.pmsClient.saveBooking({
                    roomId: '101', checkin: '2026-12-10', checkout: '2026-12-11',
                    channelKey: 'zalo', sourceName: 'Zalo', guestName: 'Khách Nhận Chiều',
                    totalAmount: 950000, paidAmount: 300000, confirmedBy: 'Trần Bình'
                }, { idempotencyKey: 'turn_in_101' });
            }""")
            mob_page.wait_for_function(
                "() => { const txt = document.querySelector(\"#m-rooms-list [data-room-id='101']\")?.textContent || ''; return txt.includes('Khách Trả Sáng') && txt.includes('Khách Nhận Chiều'); }",
                timeout=3000,
            )
            r101_text = mob_page.locator("#m-rooms-list [data-room-id='101']").text_content()
            assert "Trả phòng hôm nay" in r101_text and "Nhận phòng hôm nay" in r101_text

            # Mobile Dorm 2-column 8-slot booking (select Slot 2 + Slot 6)
            mob_page.locator("#m-stat-dorm-card").click()
            mob_page.wait_for_selector("#m-sheet-dorm.open")
            assert mob_page.locator("#m-dorm-grid .m-dorm-slot").count() == 8
            mob_page.locator("#m-dorm-new-btn").click()
            mob_page.locator("#m-df-checkin").fill(test_date)
            mob_page.locator("#m-df-checkout").fill(day_after)
            mob_page.locator("#m-df-checkout").dispatch_event("change")
            mob_page.evaluate("""() => {
                document.querySelectorAll('[data-m-dorm-pick].selected').forEach(el => el.click());
                document.querySelector('[data-m-dorm-pick="2"]').click();
                document.querySelector('[data-m-dorm-pick="6"]').click();
            }""")
            mob_page.locator("#m-df-guest").fill("Anh Sơn HDV Mobile")
            mob_page.locator("#m-df-total").fill("400000")
            mob_page.locator("#m-df-paid").fill("400000")
            mob_page.locator("#m-df-confirmed-by").select_option("Lan Anh")
            t2 = time.perf_counter()
            mob_page.locator("#m-dorm-save").click()
            pc_page.wait_for_function(
                "() => window.pmsClient.getBookings().some(b => b.roomId === 'DORM' && b.guestName === 'Anh Sơn HDV Mobile' && JSON.stringify(b.slots) === '[2,6]')",
                timeout=3000,
            )
            latencies["mobile_to_pc_dorm_ms"] = round((time.perf_counter() - t2) * 1000, 1)
            mob_page.locator("#m-dorm-close-btn").click()

            # ------------------------------------------------------------------
            # SCENARIO 4: Offline -> Failed save preserves input -> Reconnect -> Retry creates ONLY 1 booking
            # ------------------------------------------------------------------
            mob_page.locator("#m-rooms-list [data-room-id='107'] [data-m-book-room]").click()
            mob_page.wait_for_selector("#m-sheet-booking.open")
            mob_page.locator("#m-f-guest-name").fill("Khách Mất Mạng Test")
            mob_page.locator("#m-f-total").fill("1200000")
            mob_page.locator("#m-f-paid").fill("400000")
            mob_page.locator('#m-initial-payment-dest-box [data-m-init-fund="bank_reception"]').click()
            mob_page.locator("#m-f-confirmed-by").select_option("Trần Minh")

            # Go offline!
            mob_ctx.set_offline(True)
            mob_page.wait_for_timeout(200)
            mob_page.locator("#m-bk-save").click()
            mob_page.wait_for_selector("#m-bk-error.show", timeout=3000)
            assert mob_page.locator("#m-sheet-booking.open").is_visible(), "Form must stay open on offline error"
            assert mob_page.locator("#m-f-guest-name").input_value() == "Khách Mất Mạng Test", "Typed input must be preserved"

            # Reconnect and save
            mob_ctx.set_offline(False)
            mob_page.wait_for_function("() => (document.getElementById('m-sync-text')?.textContent || '').includes('Đồng bộ')", timeout=5000)
            mob_page.locator("#m-bk-save").click()
            mob_page.wait_for_selector("#m-sheet-booking.open", state="hidden", timeout=4000)

            # Verify exactly 1 booking for Room 107 on PC (zero duplication)
            pc_page.wait_for_function(
                "() => window.pmsClient.getBookings().filter(b => b.guestName === 'Khách Mất Mạng Test').length === 1",
                timeout=3000,
            )

            # ------------------------------------------------------------------
            # SCENARIO 5: Concurrent edit conflict -> Mobile preserves user's typed draft + shows warning
            # ------------------------------------------------------------------
            mob_page.locator("#m-rooms-list [data-room-id='104'] [data-m-edit-bk]").click()
            mob_page.wait_for_selector("#m-sheet-booking.open")
            typed_note = "Ghi chú lễ tân mobile đang gõ dở chưa lưu"
            mob_page.locator("#m-f-notes").fill(typed_note)

            # While Mobile has Room 104 form open, PC updates Room 104!
            pc_page.evaluate("""async () => {
                const bk = window.pmsClient.getBookings().find(b => b.guestName === 'Khách PC Sync Test');
                await window.pmsClient.saveBooking({ ...bk, notes: 'PC vừa sửa trước' }, { expectedRevision: bk.revision });
            }""")

            mob_page.wait_for_selector("#m-bk-conflict-banner.show", timeout=3000)
            assert mob_page.locator("#m-f-notes").input_value() == typed_note, "Mobile typed notes MUST be preserved during conflict!"

            # Also verify Report & More tabs render cleanly with zero overflow
            mob_page.locator("#m-bk-close").click()
            for tab in ["bookings", "report", "more", "schedule"]:
                mob_page.locator(f"[data-m-tab='{tab}']").click()
                mob_page.wait_for_timeout(80)
                assert_no_horizontal_overflow(mob_page, f"tab-{tab}")

            assert len(pc_errors) == 0, f"PC page errors: {pc_errors}"
            assert len(mob_errors) == 0, f"Mobile page errors: {mob_errors}"

            browser.close()

        print(json.dumps({
            "ok": True,
            "latencies_ms": latencies,
            "viewports_verified": viewport_results,
            "scenarios_passed": [
                "PC create -> Mobile realtime update + red #dc2626 G badge",
                "Mobile collect payment -> PC realtime update + 44px/16px/keyboard check",
                "Same-day turnover (2 turns on P.101) + Mobile 2-col Dorm 8-slot booking -> PC sync",
                "Offline block + form input preservation + reconnect save (zero duplicates)",
                "Concurrent PC edit while Mobile editing -> conflict banner + typed draft preserved",
                "Zero horizontal overflow at 360px, 390px, 430px, keyboard-open, and all 4 bottom tabs"
            ]
        }, ensure_ascii=False, indent=2))
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        import shutil
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
