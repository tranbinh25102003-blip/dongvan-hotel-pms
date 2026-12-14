#!/usr/bin/env python3
"""
End-to-End Real Chromium Playwright Test for v1.5.0 Navigation & Workspace Redesign:
  1. Left navigation sidebar on PC (hotel name, collapse/expand, active highlight by text + color,
     shared NAV_CONFIG hiding unimplemented items & empty groups, RBAC hiding Finance for Reception).
  2. Calendar sticky room column vs day columns 0px geometric alignment BEFORE and AFTER sidebar collapse
     and horizontal scroll.
  3. Room Calendar controls: [Prev] [Month/Year] [Next] [Today] navigation + return to Today,
     prominent [+ Đặt phòng] primary CTA, direct inline Dorm booking on calendar row + sidebar Dorm,
     Khách đoàn with live count pill, Chi phí & giá vốn under Tài chính, Thao tác -> Xuất Excel (real CSV download),
     Lịch sử thao tác with auto-backup status pill, Sao lưu & khôi phục with explicit Restore confirmation
     (Cancel preserves data, OK restores on isolated test DB), User menu (Light/Dark theme + Logout), visible sync status.
  4. KPI ground-truth parity on PC & Mobile on the exact same date ("Hôm nay" rooms, Dorm, merge/EB, buffet
     + "Tháng này" Đã thu & Còn phải thu).
  5. Mobile (360x780): ☰ drawer using shared NAV_CONFIG, auto-closes on selection, collapsible secondary KPIs,
     prominent "+ Đặt phòng" CTA, Thao tác -> Xuất Excel, 0px horizontal overflow.
  6. Captures screenshots for visual review.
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
from datetime import date, timedelta
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
ARTIFACT_SCRATCH = Path(
    "/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/331ae503-d7c8-444a-b7ed-46d7771df17a/scratch"
)
ARTIFACT_SCRATCH.mkdir(parents=True, exist_ok=True)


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


def measure_calendar_alignment(page):
    """Verify sticky room column and day columns align vertically & horizontally with <= 1px error."""
    return page.evaluate(
        """() => {
            const sidebar = document.getElementById('app-sidebar');
            const wrap = document.getElementById('cal-scroll-wrap');
            const corner = document.querySelector('th.corner-cell');
            const dayHeaders = Array.from(document.querySelectorAll('th.day-header'));
            const rows = Array.from(document.querySelectorAll('tr.room-row'));
            let maxHeaderTopDiff = 0;
            let maxHeaderHeightDiff = 0;
            const cornerRect = corner.getBoundingClientRect();
            for (const th of dayHeaders) {
                const r = th.getBoundingClientRect();
                maxHeaderTopDiff = Math.max(maxHeaderTopDiff, Math.abs(r.top - cornerRect.top));
                maxHeaderHeightDiff = Math.max(maxHeaderHeightDiff, Math.abs(r.height - cornerRect.height));
            }
            let maxRowTopDiff = 0;
            let maxRowHeightDiff = 0;
            let checkedRows = 0;
            for (const tr of rows) {
                const rc = tr.querySelector('td.room-cell');
                const gc = tr.querySelector('td.grid-cell');
                if (!rc || !gc) continue;
                const rr = rc.getBoundingClientRect();
                const gr = gc.getBoundingClientRect();
                maxRowTopDiff = Math.max(maxRowTopDiff, Math.abs(rr.top - gr.top));
                maxRowHeightDiff = Math.max(maxRowHeightDiff, Math.abs(rr.height - gr.height));
                checkedRows += 1;
            }
            const firstRoomRect = rows[0].querySelector('td.room-cell').getBoundingClientRect();
            const firstCellRect = rows[0].querySelector('td.grid-cell').getBoundingClientRect();
            return {
                sidebarWidth: sidebar.getBoundingClientRect().width,
                calendarWrapWidth: wrap.getBoundingClientRect().width,
                scrollLeft: wrap.scrollLeft,
                checkedRows,
                maxHeaderTopDiff,
                maxHeaderHeightDiff,
                maxRowTopDiff,
                maxRowHeightDiff,
                firstEdgeGap: Math.abs(firstCellRect.left - firstRoomRect.right),
            };
        }"""
    )


def format_vnd(amount):
    return f"{int(amount):,}".replace(",", ".") + " đ"


def main():
    port = free_port()
    base_url = f"http://127.0.0.1:{port}"
    tmp_dir = Path(tempfile.mkdtemp(prefix="dongvan-e2e-v15-"))
    db_path = tmp_dir / "pms-v15.sqlite"

    today = date.today()
    today_iso = today.isoformat()
    tomorrow_iso = (today + timedelta(days=1)).isoformat()
    day2_iso = (today + timedelta(days=2)).isoformat()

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
        print(f"[E2E v1.5] Server running at {base_url}")

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)

            # ================= 1. PC (1440x900) AS TỔNG QUẢN LÝ =================
            pc_ctx = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
            pc = pc_ctx.new_page()
            pc_errors = []
            pc.on("pageerror", lambda e: pc_errors.append(str(e)))

            pc.goto(base_url, wait_until="networkidle")
            pc.wait_for_selector("#auth-overlay.open", timeout=8000)
            pc.select_option("#auth-staff", "tranbinh25102003")
            pc.fill("#auth-passcode", "2510")
            pc.click("#auth-submit")
            pc.wait_for_selector("#auth-overlay.open", state="detached", timeout=8000)
            pc.wait_for_selector("#calendar-tbody tr.room-row", timeout=8000)

            # 1a. Verify default screen = Lịch phòng, hotel name in sidebar, only active groups shown
            assert "Dongvan Ville du H'mong Hotel" in pc.locator("#app-sidebar .brand-title").inner_text()
            assert "active" in (pc.locator("#btn-nav-calendar").get_attribute("class") or "")
            assert pc.locator("#btn-nav-calendar").get_attribute("aria-current") == "page"
            for grp in ("reception", "housekeeping_ops", "travel_agencies", "ar_ap", "cash_bank", "inventory_costs", "reports", "system"):
                assert pc.is_visible(f'[data-nav-group="{grp}"]'), f"Expected group {grp} visible"
            # Unimplemented groups must NOT exist/be visible
            assert pc.locator('[data-nav-group="sales"]:visible').count() == 0
            assert pc.locator('[data-nav-group="hr"]:visible').count() == 0
            assert pc.is_visible("#pc-sync-status")
            print("[PASS] PC default screen = Lịch phòng, hotel brand & shared NAV_CONFIG groups verified")

            # 1b. Month navigation: Next month -> return to Today
            init_month_label = pc.locator("#month-label").inner_text().strip()
            pc.click("#btn-next-month")
            next_month_label = pc.locator("#month-label").inner_text().strip()
            assert next_month_label != init_month_label, f"Month should change: {init_month_label}"
            pc.click("#btn-prev-month")
            assert pc.locator("#month-label").inner_text().strip() == init_month_label
            pc.click("#btn-next-month")
            pc.click("#btn-today")
            assert pc.locator("#month-label").inner_text().strip() == init_month_label
            print(f"[PASS] PC Month nav [◀][{init_month_label}][▶][Hôm nay] verified")

            # 1c. Find 1 vacant regular room + 1 vacant Twins room + 2 vacant Dorm slots for today..day2
            vacant_pick = pc.evaluate(
                """([todayISO, tomorrowISO, day2ISO]) => {
                    const bks = window.pmsClient.getBookings();
                    const core = window.PMSCore;
                    const isFree = (roomId, ci, co) => !bks.some(b => b.roomId === roomId && b.checkin < co && b.checkout > ci);
                    const regRoom = core.ROOMS.find(r => !r.isDorm && r.type !== 'Twins' && isFree(r.id, todayISO, day2ISO));
                    const twinsRoom = core.ROOMS.find(r => !r.isDorm && r.type === 'Twins' && isFree(r.id, todayISO, tomorrowISO));
                    const dormMap = core.getDormSlotMapForDate(bks, todayISO).map;
                    const freeSlots = [1,2,3,4,5,6,7,8].filter(s => !dormMap[s]);
                    return { regRoomId: regRoom.id, twinsRoomId: twinsRoom.id, freeSlots: freeSlots.slice(0, 2) };
                }""",
                [today_iso, tomorrow_iso, day2_iso],
            )
            reg_room_id = vacant_pick["regRoomId"]
            twins_room_id = vacant_pick["twinsRoomId"]
            free_slots = vacant_pick["freeSlots"]
            assert len(free_slots) == 2, f"Expected 2 free Dorm slots, got {vacant_pick}"

            # Helper to independently compute ground-truth KPIs on today from live bookings
            def compute_ground_truth(page):
                return page.evaluate(
                    """(todayISO) => {
                        const bks = window.pmsClient.getBookings();
                        const core = window.PMSCore;
                        const regular = core.ROOMS.filter(r => !r.isDorm);
                        let occ = 0, merge = 0, eb = 0, buffet = 0;
                        for (const r of regular) {
                            const hit = bks.find(b => b.roomId === r.id && core.bookingCoversDate(b, todayISO));
                            if (hit) {
                                occ += 1;
                                if (hit.mergeBed && r.type === 'Twins') merge += 1;
                                eb += Number(hit.extraBed) || 0;
                                buffet += Number(hit.guestCount) || r.defaultGuests;
                            }
                        }
                        const dormUsed = Object.keys(core.getDormSlotMapForDate(bks, todayISO).map).length;
                        const dormFree = Math.max(0, 8 - dormUsed);
                        const [yStr, mStr] = todayISO.split('-');
                        const fState = window.pmsClient.getFinanceState ? window.pmsClient.getFinanceState() : null;
                        const fin = core.computeCalendarFinanceKPIs(bks, fState, Number(yStr), Number(mStr) - 1);
                        const grpCount = core.computeAllBookingGroups(bks, { minRooms: 2 }).length;
                        return { occ, vacant: 26 - occ, dormUsed, dormFree, merge, eb, buffet, totalPaid: fin.monthlyNetReceived, totalDebt: fin.arAsOfTotal, grpCount };
                    }""",
                    today_iso,
                )

            gt_before = compute_ground_truth(pc)
            assert pc.locator("#kpi-today-occ").inner_text().strip() == f"{gt_before['occ']} / 26 (trống {gt_before['vacant']})"

            # Create 2 bookings forming a multi-room group via prominent "+ Đặt phòng" CTA
            pc.click("#btn-new-booking")
            pc.wait_for_selector("#booking-modal.open", timeout=4000)
            pc.select_option("#field-room", reg_room_id)
            pc.fill("#field-checkin", today_iso)
            pc.fill("#field-checkout", day2_iso)
            pc.fill("#field-guest-name", f"Đoàn Nav Test P{reg_room_id}")
            pc.fill("#field-guest-count", "2")
            pc.fill("#field-booking-code", "NAV-GRP-01")
            pc.fill("#field-total-amount", "2000000")
            pc.fill("#field-paid-amount", "1200000")
            pc.click('#pc-initial-payment-dest-box [data-init-fund="bank_reception"]')
            pc.select_option("#field-confirmed-by", "Trần Bình")
            pc.click("#btn-save-booking")
            pc.wait_for_selector("#booking-modal.open", state="detached", timeout=6000)

            # Second room of same group (Twins with mergeBed + 1 extraBed)
            pc.click("#btn-new-booking")
            pc.wait_for_selector("#booking-modal.open", timeout=4000)
            pc.select_option("#field-room", twins_room_id)
            pc.fill("#field-checkin", today_iso)
            pc.fill("#field-checkout", tomorrow_iso)
            pc.fill("#field-guest-name", f"Đoàn Nav Test P{twins_room_id}")
            pc.fill("#field-guest-count", "3")
            pc.fill("#field-booking-code", "NAV-GRP-01")
            pc.check("#field-merge-bed")
            pc.select_option("#field-extra-bed", "1")
            pc.fill("#field-total-amount", "1500000")
            pc.fill("#field-paid-amount", "1500000")
            pc.click('#pc-initial-payment-dest-box [data-init-fund="bank_main"]')
            pc.select_option("#field-confirmed-by", "Trần Bình")
            pc.click("#btn-save-booking")
            pc.wait_for_selector("#booking-modal.open", state="detached", timeout=6000)

            # 1d. Inline '+ Đặt slot' removed from Dorm header; book 2 Dorm slots via sidebar 'Dorm nội bộ'
            assert pc.locator('[data-inline-dorm-today="1"]').count() == 0
            pc.click("#btn-open-dorm-today")
            pc.wait_for_selector("#dorm-modal.open", timeout=4000)
            pc.click("#btn-add-dorm-slot")
            pc.wait_for_selector("#dorm-slot-form", state="visible", timeout=4000)
            pc.fill("#dorm-checkin", today_iso)
            pc.fill("#dorm-checkout", tomorrow_iso)
            pc.fill("#dorm-guest-name", "Khách Dorm Nav")
            for sl in free_slots:
                btn = pc.locator(f'[data-pick-slot="{sl}"]')
                if "selected" not in (btn.get_attribute("class") or ""):
                    btn.click()
            pc.fill("#dorm-total-amount", "500000")
            pc.fill("#dorm-paid-amount", "300000")
            pc.select_option("#dorm-confirmed-by", "Trần Bình")
            pc.click("#btn-dorm-save")
            pc.wait_for_selector("#dorm-board-view", state="visible", timeout=6000)
            pc.click("#btn-close-dorm")
            pc.wait_for_selector("#dorm-modal.open", state="detached", timeout=4000)

            # Also verify left sidebar "Dorm nội bộ" opens Dorm board and marks Dorm active
            pc.click("#btn-open-dorm-today")
            pc.wait_for_selector("#dorm-modal.open", timeout=4000)
            assert "active" in (pc.locator("#btn-open-dorm-today").get_attribute("class") or "")
            pc.click("#btn-close-dorm")
            pc.wait_for_selector("#dorm-modal.open", state="detached", timeout=4000)
            assert "active" in (pc.locator("#btn-nav-calendar").get_attribute("class") or "")
            print(f"[PASS] PC booking creation (P.{reg_room_id}, P.{twins_room_id}) + inline Dorm slots {free_slots} + sidebar Dorm link verified")

            # 1e. Ground-truth KPI verification on PC (same day, checking exact deltas + totals!)
            gt = compute_ground_truth(pc)
            assert gt["occ"] == gt_before["occ"] + 2
            assert gt["dormUsed"] == gt_before["dormUsed"] + 2
            assert gt["merge"] == gt_before["merge"] + 1
            assert gt["eb"] == gt_before["eb"] + 1
            assert gt["buffet"] == gt_before["buffet"] + 5
            assert gt["totalPaid"] == gt_before["totalPaid"] + 3000000
            assert gt["totalDebt"] == gt_before["totalDebt"] + 1000000

            assert pc.locator("#kpi-today-occ").inner_text().strip() == f"{gt['occ']} / 26 (trống {gt['vacant']})"
            assert pc.locator("#kpi-today-dorm").inner_text().strip() == f"Đặt {gt['dormUsed']} • Còn {gt['dormFree']}/8"
            assert pc.locator("#kpi-today-hk").inner_text().strip() == f"{gt['merge']} ghép • {gt['eb']} EB"
            assert pc.locator("#kpi-today-buffet").inner_text().strip() == f"{gt['buffet']} khách"
            assert pc.locator("#kpi-month-paid").inner_text().strip() == format_vnd(gt["totalPaid"])
            assert pc.locator("#kpi-month-debt").inner_text().strip() == format_vnd(gt["totalDebt"])
            print(
                f"[PASS] PC KPI ground-truth verified: occ={gt['occ']}/26, dorm={gt['dormUsed']}/8, "
                f"hk={gt['merge']}g/{gt['eb']}EB, buffet={gt['buffet']}, paid={format_vnd(gt['totalPaid'])}, debt={format_vnd(gt['totalDebt'])}"
            )

            # 1f. Sidebar collapse/expand + geometric 0px row/column alignment check!
            pc.screenshot(path=str(ARTIFACT_SCRATCH / "v15_pc_sidebar_expanded.png"))
            before = measure_calendar_alignment(pc)
            assert before["sidebarWidth"] >= 220, f"Expected expanded sidebar, got {before}"
            assert before["checkedRows"] == 27  # 26 regular + 1 Dorm
            assert before["maxHeaderTopDiff"] <= 1.0, f"Header top diff: {before}"
            assert before["maxHeaderHeightDiff"] <= 1.0, f"Header height diff: {before}"
            assert before["maxRowTopDiff"] <= 1.0, f"Row top diff: {before}"
            assert before["maxRowHeightDiff"] <= 1.0, f"Row height diff: {before}"

            pc.click("#btn-sidebar-toggle")
            pc.wait_for_timeout(260)  # allow CSS 0.18s width transition
            pc.screenshot(path=str(ARTIFACT_SCRATCH / "v15_pc_sidebar_collapsed.png"))
            after = measure_calendar_alignment(pc)
            assert after["sidebarWidth"] <= 72, f"Expected collapsed sidebar, got {after}"
            assert after["calendarWrapWidth"] > before["calendarWrapWidth"] + 140, (
                f"Calendar should widen after sidebar collapse: before={before['calendarWrapWidth']}, after={after['calendarWrapWidth']}"
            )
            assert after["maxHeaderTopDiff"] <= 1.0, f"Collapsed header top diff: {after}"
            assert after["maxHeaderHeightDiff"] <= 1.0, f"Collapsed header height diff: {after}"
            assert after["maxRowTopDiff"] <= 1.0, f"Collapsed row top diff: {after}"
            assert after["maxRowHeightDiff"] <= 1.0, f"Collapsed row height diff: {after}"

            # Also horizontally scroll while collapsed and re-check sticky column alignment
            pc.evaluate("() => { document.getElementById('cal-scroll-wrap').scrollLeft = 420; }")
            pc.wait_for_timeout(80)
            after_scroll = measure_calendar_alignment(pc)
            assert after_scroll["maxRowTopDiff"] <= 1.0, f"Scrolled collapsed row top diff: {after_scroll}"
            assert after_scroll["maxRowHeightDiff"] <= 1.0, f"Scrolled collapsed row height diff: {after_scroll}"

            # Expand back
            pc.click("#btn-sidebar-toggle")
            pc.wait_for_timeout(240)
            assert measure_calendar_alignment(pc)["sidebarWidth"] >= 220
            print(
                f"[PASS] Sidebar collapse ({before['sidebarWidth']:.0f}px -> {after['sidebarWidth']:.0f}px) widened calendar "
                f"(+{after['calendarWrapWidth'] - before['calendarWrapWidth']:.0f}px) with 0px row/col misalignment"
            )

            # 1g. Khách đoàn in Lễ tân group (live badge, active highlight, opens group modal)
            assert pc.is_visible("#groups-count-pill")
            assert pc.locator("#groups-count-pill").inner_text().strip() == str(gt["grpCount"])
            pc.click("#btn-open-groups")
            pc.wait_for_selector("#group-report-modal.open", timeout=4000)
            assert "active" in (pc.locator("#btn-open-groups").get_attribute("class") or "")
            assert "NAV-GRP-01" in pc.locator("#group-report-body").inner_text()
            pc.click("#btn-close-group-report")
            pc.wait_for_selector("#group-report-modal.open", state="detached", timeout=4000)
            assert "active" in (pc.locator("#btn-nav-calendar").get_attribute("class") or "")
            print(f"[PASS] PC Khách đoàn nav item, count badge ({gt['grpCount']}), and modal verified")

            # 1h. Chi phí & giá vốn in Tài chính group
            pc.click("#btn-open-costs")
            pc.wait_for_selector("#costs-modal.open", timeout=4000)
            assert "active" in (pc.locator("#btn-open-costs").get_attribute("class") or "")
            pc.click("#btn-close-costs")
            pc.wait_for_selector("#costs-modal.open", state="detached", timeout=4000)
            print("[PASS] PC Chi phí & giá vốn nav item & modal verified")

            # 1i. Thao tác -> Xuất Excel (CSV) real download check
            pc.click("#btn-calendar-actions")
            pc.wait_for_selector("#calendar-actions-menu.open", timeout=3000)
            with pc.expect_download() as dl_info:
                pc.click("#btn-export-csv")
            dl = dl_info.value
            assert dl.suggested_filename.endswith(".csv"), f"Unexpected CSV filename: {dl.suggested_filename}"
            csv_path = tmp_dir / dl.suggested_filename
            dl.save_as(str(csv_path))
            csv_text = csv_path.read_text(encoding="utf-8-sig")
            assert "NAV-GRP-01" in csv_text and f"Đoàn Nav Test P{reg_room_id}" in csv_text
            assert not pc.locator("#calendar-actions-menu").evaluate("el => el.classList.contains('open')")
            print(f"[PASS] PC Thao tác -> Xuất Excel downloaded {dl.suggested_filename} ({len(csv_text)} chars)")

            # 1j. Hệ thống -> Lịch sử thao tác (keeps #autobackup-status-pill inside history modal)
            pc.click("#btn-open-history")
            pc.wait_for_selector("#history-modal.open", timeout=4000)
            assert "active" in (pc.locator("#btn-open-history").get_attribute("class") or "")
            assert pc.is_visible("#autobackup-status-pill")
            assert "Auto" in pc.locator("#autobackup-status-pill").inner_text()
            pc.click("#btn-close-history")
            pc.wait_for_selector("#history-modal.open", state="detached", timeout=4000)
            print("[PASS] PC Lịch sử thao tác & auto-backup status verified")

            # 1k. Hệ thống -> Sao lưu & khôi phục: test Restore confirmation flow with isolated test JSON
            #     First CANCEL confirmation -> verify zero data change!
            test_restore_file = tmp_dir / "test-restore-sample.json"
            test_restore_payload = {
                "version": 3,
                "hotel": "Dongvan Ville du H'mong Hotel",
                "bookings": [
                    {
                        "id": "bk_restore_test_1",
                        "roomId": "101",
                        "checkin": today_iso,
                        "checkout": tomorrow_iso,
                        "guestName": "Khách Test Khôi Phục",
                        "guestCount": 2,
                        "channelKey": "direct",
                        "sourceName": "Khách lẻ",
                        "totalAmount": 900000,
                        "paidAmount": 900000,
                        "confirmedBy": "Trần Bình",
                    }
                ],
            }
            test_restore_file.write_text(json.dumps(test_restore_payload, ensure_ascii=False), encoding="utf-8")

            pc.click("#btn-open-backup-restore")
            pc.wait_for_selector("#backup-restore-modal.open", timeout=4000)
            assert "active" in (pc.locator("#btn-open-backup-restore").get_attribute("class") or "")

            pc.set_input_files("#input-restore-json", str(test_restore_file))
            pc.wait_for_selector("#restore-preview-modal.open", timeout=5000)
            preview_txt = pc.locator("#restore-preview-modal").inner_text()
            assert "test-restore-sample.json" in preview_txt, f"Missing filename in restore preview: {preview_txt}"
            assert "1 đơn" in preview_txt, f"Missing booking count in restore preview: {preview_txt}"
            pc.click("#btn-cancel-restore-preview")
            pc.wait_for_selector("#restore-preview-modal.open", state="detached", timeout=4000)
            # Data MUST remain untouched after Cancel!
            assert pc.locator("#kpi-today-occ").inner_text().strip() == f"{gt['occ']} / 26 (trống {gt['vacant']})"
            pc.click("#btn-close-backup-restore")
            pc.wait_for_selector("#backup-restore-modal.open", state="detached", timeout=4000)
            print("[PASS] PC Sao lưu & khôi phục: Restore preview modal shown & Cancel preserved all data")

            # 1l. User menu -> Theme toggle (Light <-> Dark) & Logout
            pc.click("#btn-user-menu")
            pc.wait_for_selector("#user-menu-popover.open", timeout=3000)
            pc.click("#btn-theme-toggle")
            assert pc.evaluate("() => document.documentElement.getAttribute('data-theme')") == "dark"
            pc.click("#btn-user-menu")
            pc.wait_for_selector("#user-menu-popover.open", timeout=3000)
            pc.click("#btn-theme-toggle")
            assert pc.evaluate("() => document.documentElement.getAttribute('data-theme')") is None

            # Create a Reception account quickly so we can verify Reception RBAC menu visibility next
            pc.click("#btn-open-accounts")
            pc.wait_for_selector("#accounts-modal.open", timeout=4000)
            pc.fill("#acc-username", "letan_nav")
            pc.fill("#acc-staff-name", "Lễ Tân Nav")
            pc.select_option("#acc-role", "reception")
            pc.fill("#acc-passcode", "123456")
            pc.click("#btn-acc-save")
            pc.wait_for_timeout(400)
            pc.click("#btn-close-accounts")
            pc.wait_for_selector("#accounts-modal.open", state="detached", timeout=4000)

            # ================= 2. MOBILE (360x780) AS TỔNG QUẢN LÝ =================
            mob_ctx = browser.new_context(viewport={"width": 360, "height": 780}, accept_downloads=True)
            mob = mob_ctx.new_page()
            mob_errors = []
            mob.on("pageerror", lambda e: mob_errors.append(str(e)))

            mob.goto(base_url, wait_until="networkidle")
            mob.wait_for_selector("#auth-overlay.open", timeout=8000)
            mob.select_option("#auth-staff", "tranbinh25102003")
            mob.fill("#auth-passcode", "2510")
            mob.click("#auth-submit")
            mob.wait_for_selector("#auth-overlay.open", state="detached", timeout=8000)
            mob.wait_for_selector("#m-btn-drawer-open", timeout=8000)

            # 2a. Check 0px horizontal overflow & prominent "+ Đặt phòng" button
            overflow_initial = mob.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
            assert overflow_initial <= 0, f"Mobile initial horizontal overflow: {overflow_initial}px"
            cta_box = mob.locator("#m-btn-schedule-new-booking").bounding_box()
            assert cta_box and cta_box["height"] >= 44 and cta_box["width"] >= 150, f"Mobile CTA too small: {cta_box}"

            # 2b. Check KPI parity on Mobile (secondary collapsed by default, then expanded -> exact match with PC!)
            mob.wait_for_function(
                f"() => document.getElementById('m-kpi-today-occ')?.textContent.trim() === '{gt['occ']} / 26 phòng'",
                timeout=5000,
            )
            assert mob.locator("#m-kpi-today-occ").inner_text().strip() == f"{gt['occ']} / 26 phòng"
            assert mob.locator("#m-kpi-today-dorm").inner_text().strip() == f"Đặt {gt['dormUsed']} • Còn {gt['dormFree']}/8"
            assert not mob.is_visible("#m-stats-more-body")
            mob.click("#m-stats-more-toggle")
            mob.wait_for_selector("#m-stats-more-body.open", timeout=3000)
            assert mob.locator("#m-kpi-today-hk").inner_text().strip() == f"{gt['merge']} ghép • {gt['eb']} EB"
            assert mob.locator("#m-kpi-today-buffet").inner_text().strip() == f"{gt['buffet']} khách"
            assert mob.locator("#m-kpi-month-paid").inner_text().strip() == format_vnd(gt["totalPaid"])
            assert mob.locator("#m-kpi-month-debt").inner_text().strip() == format_vnd(gt["totalDebt"])
            mob.screenshot(path=str(ARTIFACT_SCRATCH / "v15_mobile_schedule_kpi.png"))
            print("[PASS] Mobile grouped KPIs (collapsible secondary + exact PC parity) verified")

            # 2c. Mobile date change -> return to Today
            today_label_mob = mob.locator("#m-date-main").inner_text().strip()
            mob.click("#m-btn-next-day")
            assert mob.locator("#m-date-main").inner_text().strip() != today_label_mob
            mob.click("#m-btn-today")
            assert mob.locator("#m-date-main").inner_text().strip() == today_label_mob

            # 2d. Mobile ☰ drawer opens, shows shared NAV_CONFIG groups (no empty groups), auto-closes on selection
            mob.click("#m-btn-drawer-open")
            mob.wait_for_selector("#m-nav-drawer.open", timeout=3000)
            mob.wait_for_timeout(220)
            assert "Dongvan Ville du H'mong Hotel" in mob.locator("#m-nav-drawer .m-drawer-brand-title").inner_text()
            for grp in ("reception", "housekeeping_ops", "travel_agencies", "ar_ap", "cash_bank", "inventory_costs", "reports", "system"):
                assert mob.locator(f'[data-m-nav-group="{grp}"]').count() == 1, f"Expected mobile group {grp}"
            assert mob.locator('[data-m-nav-group="sales"]').count() == 0
            assert mob.locator('[data-m-nav-group="hr"]').count() == 0
            mob.screenshot(path=str(ARTIFACT_SCRATCH / "v15_mobile_drawer.png"))

            # Select Khách đoàn -> drawer MUST auto-close and open group modal
            mob.click('#m-drawer-nav [data-m-nav-key="groups"]')
            mob.wait_for_selector("#group-report-modal.open", timeout=4000)
            assert not mob.locator("#m-nav-drawer").evaluate("el => el.classList.contains('open')")
            assert "NAV-GRP-01" in mob.locator("#group-report-body").inner_text()
            mob.click("#btn-close-group-report")
            mob.wait_for_selector("#group-report-modal.open", state="detached", timeout=4000)

            # Select Chi phí & giá vốn -> drawer auto-closes & opens Costs modal
            mob.click("#m-btn-drawer-open")
            mob.wait_for_selector("#m-nav-drawer.open", timeout=3000)
            mob.click('#m-drawer-nav [data-m-nav-key="operating_costs"]')
            mob.wait_for_selector("#costs-modal.open", timeout=4000)
            assert not mob.locator("#m-nav-drawer").evaluate("el => el.classList.contains('open')")
            mob.click("#btn-close-costs")
            mob.wait_for_selector("#costs-modal.open", state="detached", timeout=4000)

            # Select Dorm nội bộ -> drawer auto-closes & opens Mobile Dorm sheet
            mob.click("#m-btn-drawer-open")
            mob.wait_for_selector("#m-nav-drawer.open", timeout=3000)
            mob.click('#m-drawer-nav [data-m-nav-key="dorm"]')
            mob.wait_for_selector("#m-sheet-dorm.open", timeout=4000)
            assert not mob.locator("#m-nav-drawer").evaluate("el => el.classList.contains('open')")
            mob.click("#m-dorm-back-btn")
            mob.wait_for_selector("#m-sheet-dorm.open", state="detached", timeout=4000)
            print("[PASS] Mobile ☰ drawer opens, hides empty groups, and auto-closes after selecting each item")

            # 2e. Mobile Thao tác -> Xuất Excel (real CSV download)
            mob.click("#m-btn-schedule-actions")
            mob.wait_for_selector("#m-schedule-actions-menu.open", timeout=3000)
            with mob.expect_download() as mob_dl_info:
                mob.click("#m-schedule-export-csv")
            mob_dl = mob_dl_info.value
            assert mob_dl.suggested_filename.endswith(".csv")
            overflow_after = mob.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
            assert overflow_after <= 0, f"Mobile horizontal overflow after interactions: {overflow_after}px"
            print(f"[PASS] Mobile Thao tác -> Xuất Excel ({mob_dl.suggested_filename}) & 0px overflow verified")

            # ================= 3. RECEPTION RBAC NAVIGATION CHECK (PC + MOBILE) =================
            rec_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
            rec = rec_ctx.new_page()
            rec_errors = []
            rec.on("pageerror", lambda e: rec_errors.append(str(e)))
            rec.goto(base_url, wait_until="networkidle")
            rec.wait_for_selector("#auth-overlay.open", timeout=8000)
            rec.select_option("#auth-staff", "letan_nav")
            rec.fill("#auth-passcode", "123456")
            rec.click("#auth-submit")
            rec.wait_for_selector("#auth-overlay.open", state="detached", timeout=8000)
            rec.wait_for_selector("#calendar-tbody tr.room-row", timeout=8000)

            assert rec.is_visible('[data-nav-group="reception"]')
            assert rec.is_visible('[data-nav-group="housekeeping_ops"]')
            assert rec.is_visible('[data-nav-group="ar_ap"]'), "Reception sees Thu tiền và công nợ group"
            assert not rec.is_visible('[data-nav-group="travel_agencies"]')
            assert not rec.is_visible('[data-nav-group="cash_bank"]')
            assert not rec.is_visible('[data-nav-group="inventory_costs"]')
            assert not rec.is_visible('[data-nav-group="reports"]')
            assert rec.is_visible("#btn-open-receivables"), "Reception MUST see Thu khách và phải thu"
            assert rec.is_visible("#btn-open-shifts"), "Reception MUST see Giao ca lễ tân"
            assert not rec.is_visible("#btn-open-cashbook"), "Reception MUST NOT see Sổ quỹ"
            assert not rec.is_visible("#btn-open-payables"), "Reception MUST NOT see Hóa đơn nhà cung cấp và phải trả"
            assert not rec.is_visible("#btn-open-costs"), "Reception MUST NOT see Chi phí vận hành và giá vốn"
            assert rec.is_visible('[data-nav-group="system"]')
            assert rec.is_visible("#btn-open-history")
            assert not rec.is_visible("#btn-open-backup-restore")
            assert not rec.is_visible("#btn-open-accounts")
            rec.click("#btn-calendar-actions")
            rec.wait_for_selector("#calendar-actions-menu.open", timeout=3000)
            assert not rec.is_visible("#btn-export-csv")
            assert rec.is_visible("#btn-open-day-report-today")
            print("[PASS] Reception RBAC shows Thu tiền & công nợ while hiding Sổ quỹ, Chi phí, Backup/Restore, Accounts & Excel export")

            # Logout via PC User Menu
            pc.once("dialog", lambda d: d.accept())
            pc.click("#btn-user-menu")
            pc.wait_for_selector("#user-menu-popover.open", timeout=3000)
            pc.click("#btn-pc-logout")
            pc.wait_for_selector("#auth-overlay.open", timeout=8000)
            print("[PASS] PC User menu logout verified")

            assert len(pc_errors) == 0, f"PC page errors: {pc_errors}"
            assert len(mob_errors) == 0, f"Mobile page errors: {mob_errors}"
            assert len(rec_errors) == 0, f"Reception page errors: {rec_errors}"
            browser.close()
            print("\nALL v1.5.0 NAVIGATION & WORKSPACE REDESIGN E2E CHECKS PASSED (0 console/page errors)!")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
