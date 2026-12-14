#!/usr/bin/env python3
"""
End-to-End Playwright Verification for v1.2.3 Features:
1. Separated Dorm nội bộ at VERY TOP of room list (PC & Mobile)
2. Copy / Paste booking cells (PC & Mobile) with Twins-only mergeBed & zeroed deposit
3. Multi-room, multi-date Group financial aggregation & lump-sum payment auto-allocation (PC & Mobile)
"""

import json
import os
import socket
import subprocess
import tempfile
import time
import urllib.request
from datetime import date, timedelta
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
    raise RuntimeError("Server failed to become healthy")


def assert_no_horizontal_overflow(page, label):
    metrics = page.evaluate("""() => ({
        scrollW: document.documentElement.scrollWidth,
        clientW: document.documentElement.clientWidth,
        shellScrollW: document.getElementById('mobile-shell')?.scrollWidth || 0,
        shellClientW: document.getElementById('mobile-shell')?.clientWidth || 0
    })""")
    assert metrics["scrollW"] <= metrics["clientW"] + 1, f"[{label}] Page overflow: {metrics}"
    assert metrics["shellScrollW"] <= metrics["shellClientW"] + 1, f"[{label}] Shell overflow: {metrics}"
    return metrics


def main():
    root_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    tmp_dir = tempfile.mkdtemp(prefix="dongvan-e2e-v123-")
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

    try:
        health = wait_for_health(base_url)
        assert health["ok"] is True

        # Pick dates in NEXT month (days 10..12) so sample seed bookings near today never collide
        today = date.today()
        if today.month == 12:
            next_m_first = date(today.year + 1, 1, 1)
        else:
            next_m_first = date(today.year, today.month + 1, 1)
        d1 = next_m_first.replace(day=10)
        d2 = d1 + timedelta(days=2)  # 2 nights
        d_other = d1 + timedelta(days=1)  # staggered checkin for different-date group test
        d1_iso = d1.isoformat()
        d2_iso = d2.isoformat()
        d_other_iso = d_other.isoformat()

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            pc_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
            mob_ctx = browser.new_context(viewport={"width": 360, "height": 780}, is_mobile=True, has_touch=True)

            pc = pc_ctx.new_page()
            mob = mob_ctx.new_page()

            pc_errors = []
            mob_errors = []
            pc.on("pageerror", lambda err: pc_errors.append(str(err)))
            mob.on("pageerror", lambda err: mob_errors.append(str(err)))

            pc.goto(base_url, wait_until="networkidle")
            mob.goto(base_url, wait_until="networkidle")
            pc.wait_for_selector("#calendar-tbody tr.floor-row")
            mob.wait_for_selector("#m-rooms-list .m-floor-section")

            # ------------------------------------------------------------------
            # 1. VERIFY SEPARATED DORM AT VERY TOP ON BOTH PC AND MOBILE
            # ------------------------------------------------------------------
            pc_sections = pc.evaluate("""() => Array.from(document.querySelectorAll('#calendar-tbody tr.floor-row')).map(tr => ({
                key: tr.dataset.sectionKey,
                text: tr.textContent.trim(),
                isDormClass: tr.classList.contains('is-dorm-section')
            }))""")
            assert len(pc_sections) == 5, f"Expected 5 PC sections, got {pc_sections}"
            assert pc_sections[0]["key"] == "dorm" and pc_sections[0]["isDormClass"] is True, f"Dorm must be FIRST on PC: {pc_sections}"
            assert pc_sections[1]["key"] == "1" and "5 phòng ngủ" in pc_sections[1]["text"], f"Floor 1 must be 2nd with 5 rooms: {pc_sections[1]}"

            # Verify first room row under tbody is DORM
            first_pc_room = pc.locator("#calendar-tbody tr.room-row").first.get_attribute("data-room-id")
            assert first_pc_room == "DORM", f"First room row on PC must be DORM, got {first_pc_room}"

            mob_sections = mob.evaluate("""() => Array.from(document.querySelectorAll('#m-rooms-list .m-floor-section')).map(el => ({
                sec: el.dataset.mSection,
                hdr: el.querySelector('.m-floor-header')?.textContent.trim() || ''
            }))""")
            assert len(mob_sections) == 5, f"Expected 5 Mobile sections, got {mob_sections}"
            assert mob_sections[0]["sec"] == "dorm" and "Dorm nội bộ" in mob_sections[0]["hdr"], f"Dorm must be FIRST on Mobile: {mob_sections}"
            assert mob_sections[1]["sec"] == "1" and "5 phòng ngủ" in mob_sections[1]["hdr"], f"Floor 1 must be 2nd with 5 rooms: {mob_sections[1]}"
            assert_no_horizontal_overflow(mob, "Mobile Schedule Dorm Top")

            # Switch PC calendar to next month (guaranteed vacant)
            pc.click("#btn-next-month")
            pc.wait_for_selector(f'td.grid-cell[data-room="102"][data-date="{d1_iso}"]')

            # ------------------------------------------------------------------
            # 2. PC: CREATE BOOKING ON TWINS P.102 -> COPY -> PASTE TO DOUBLE P.101 & TWINS P.202 (DIFF DATES)
            # ------------------------------------------------------------------
            pc.locator(f'td.grid-cell[data-room="102"][data-date="{d1_iso}"]').click()
            pc.wait_for_selector("#booking-modal.open")
            pc.fill("#field-checkin", d1_iso)
            pc.fill("#field-checkout", d2_iso)
            pc.locator('#platform-chips button[data-ch="tour"]').click()
            pc.fill("#field-tour-name", "Đoàn Hà Giang")
            pc.fill("#field-booking-code", "DOAN-E2E-88")
            pc.fill("#field-guest-name", "Anh Nam Trưởng Đoàn")
            pc.fill("#field-total-amount", "1500000")
            pc.fill("#field-paid-amount", "500000")
            pc.click('#pc-initial-payment-dest-box [data-init-fund="bank_main"]')
            pc.check("#field-merge-bed")
            pc.select_option("#field-confirmed-by", "Trần Bình")
            pc.click("#btn-save-booking")
            pc.wait_for_selector("#booking-modal.open", state="detached", timeout=5000)

            # Re-open P.102 and click Copy
            pc.locator(f'td.grid-cell[data-room="102"][data-date="{d1_iso}"]').click()
            pc.wait_for_selector("#booking-modal.open")
            assert pc.locator("#btn-copy-booking").is_visible()
            pc.click("#btn-copy-booking")
            pc.wait_for_selector("#pc-clipboard-bar.show")

            # Paste into Double P.101 on d1_iso (different room type -> mergeBed must become false, paidAmount 0)
            pc.locator(f'td.grid-cell[data-room="101"][data-date="{d1_iso}"]').click()
            pc.wait_for_selector(f'td.grid-cell[data-room="101"][data-date="{d1_iso}"][data-booking-id]')

            # Paste into Twins P.202 on d_other_iso (different room + different date -> mergeBed stays true, paidAmount 0)
            pc.locator(f'td.grid-cell[data-room="202"][data-date="{d_other_iso}"]').click()
            pc.wait_for_selector(f'td.grid-cell[data-room="202"][data-date="{d_other_iso}"][data-booking-id]')

            # Exit paste mode
            pc.click("#btn-cancel-clipboard")
            pc.wait_for_selector("#pc-clipboard-bar.show", state="detached")

            # Verify pasted P.101 invariants (mergeBed=false, paid=0, bookingCode=DOAN-E2E-88)
            pc.locator(f'td.grid-cell[data-room="101"][data-date="{d1_iso}"]').click()
            pc.wait_for_selector("#booking-modal.open")
            assert pc.input_value("#field-booking-code") == "DOAN-E2E-88"
            assert pc.input_value("#field-paid-amount") == "", f"Pasted paidAmount must be 0/empty, got {pc.input_value('#field-paid-amount')}"
            assert pc.is_checked("#field-merge-bed") is False
            # Also verify live Group Summary Box inside Booking Modal!
            assert pc.locator("#pc-group-summary-box").is_visible()
            assert "4.500.000" in pc.locator("#pc-group-total").inner_text()
            assert "500.000" in pc.locator("#pc-group-paid").inner_text()
            assert "4.000.000" in pc.locator("#pc-group-remaining").inner_text()
            pc.click("#btn-close-modal")

            # ------------------------------------------------------------------
            # 3. PC GROUP REPORT & LUMP-SUM ALLOCATION (2,500,000 across 3 rooms)
            # ------------------------------------------------------------------
            assert pc.locator("#groups-count-pill").inner_text().strip() != ""
            pc.click("#btn-open-groups")
            pc.wait_for_selector("#group-report-modal.open")
            card = pc.locator('.group-card[data-group-code="DOAN-E2E-88"]')
            assert card.is_visible()
            assert "4.500.000" in card.inner_text()
            assert "500.000" in card.inner_text()

            card.locator(".group-lump-input").fill("2500000")
            card.locator('[data-group-allocate="DOAN-E2E-88"]').click()
            # Wait for updated totals in group report
            pc.wait_for_function("""() => {
                const c = document.querySelector('.group-card[data-group-code="DOAN-E2E-88"]');
                return c && c.innerText.includes('2.500.000') && c.innerText.includes('2.000.000');
            }""", timeout=5000)
            pc.click("#btn-close-group-report")

            # Verify ALL 3 PC calendar cells show the EXACT SAME unified group deposit badge ("Cọc -2tr"), NOT split per-room amounts!
            for r_id, dt_iso in [("102", d1_iso), ("101", d1_iso), ("202", d_other_iso)]:
                pay_el = pc.locator(f'td.grid-cell[data-room="{r_id}"][data-date="{dt_iso}"] .booking-pay')
                txt = pay_el.inner_text().strip()
                cls = pay_el.get_attribute("class") or ""
                assert txt == "Cọc -2tr" and "deposit" in cls, f"Room {r_id} must display unified group badge 'Cọc -2tr', got '{txt}' ({cls})"

            # ------------------------------------------------------------------
            # 4. MOBILE: VERIFY SYNCED GROUP REPORT + THU ĐỦ ĐOÀN + COPY/PASTE ON MOBILE (360px 0px OVERFLOW)
            # ------------------------------------------------------------------
            mob.locator('[data-m-tab="report"]').click()
            mob.wait_for_selector('[data-m-rpt-group="DOAN-E2E-88"]', timeout=5000)
            mob_grp = mob.locator('[data-m-rpt-group="DOAN-E2E-88"]')
            assert "4.500.000" in mob_grp.inner_text()
            assert "2.500.000" in mob_grp.inner_text()
            assert "2.000.000" in mob_grp.inner_text()
            assert_no_horizontal_overflow(mob, "Mobile Report Group Box")

            # Tap "✓ Thu đủ đoàn" on Mobile
            mob_grp.locator('[data-m-rpt-group-paid="DOAN-E2E-88"]').click()
            mob.wait_for_function("""() => {
                const c = document.querySelector('[data-m-rpt-group="DOAN-E2E-88"]');
                return c && c.innerText.includes('4.500.000') && c.querySelector('[data-m-rpt-group-paid]')?.disabled === true;
            }""", timeout=5000)

            # Verify ALL 3 PC calendar cells simultaneously turned green "✓ Đủ 4,5tr" via SSE!
            pc.wait_for_function(f"""() => {{
                const a = document.querySelector('td.grid-cell[data-room="102"][data-date="{d1_iso}"] .booking-pay')?.innerText?.trim();
                const b = document.querySelector('td.grid-cell[data-room="101"][data-date="{d1_iso}"] .booking-pay')?.innerText?.trim();
                const c = document.querySelector('td.grid-cell[data-room="202"][data-date="{d_other_iso}"] .booking-pay')?.innerText?.trim();
                return a === '✓ Đủ 4,5tr' && b === '✓ Đủ 4,5tr' && c === '✓ Đủ 4,5tr';
            }}""", timeout=5000)

            # Verify Mobile Copy/Paste flow: jump to P.102 -> tap Chép -> switch to Schedule on d1_iso -> tap 📋 Dán on P.104
            mob_grp.locator("button.m-group-room-tag").first.click()
            mob.wait_for_selector("#m-sheet-booking.open")
            assert mob.locator("#m-group-summary-box").is_visible()
            assert_no_horizontal_overflow(mob, "Mobile Booking Sheet Group Box")
            mob.click("#m-bk-copy")
            mob.wait_for_selector("#m-clipboard-bar.show")
            mob.locator('[data-m-tab="schedule"]').click()
            mob.fill("#m-date-input", d1_iso)
            mob.dispatch_event("#m-date-input", "change")
            mob.wait_for_selector('[data-m-paste-room="104"]', timeout=5000)
            assert_no_horizontal_overflow(mob, "Mobile Schedule Paste Mode")
            mob.locator('[data-m-paste-room="104"]').click()

            # Verify PC receives the 4th room in DOAN-E2E-88 via SSE!
            pc.wait_for_selector(f'td.grid-cell[data-room="104"][data-date="{d1_iso}"][data-booking-id]', timeout=5000)
            pc.click("#btn-open-groups")
            pc.wait_for_selector("#group-report-modal.open")
            pc.wait_for_function("""() => {
                const c = document.querySelector('.group-card[data-group-code="DOAN-E2E-88"]');
                return c && c.innerText.includes('4 phòng') && c.innerText.includes('6.000.000');
            }""", timeout=5000)
            pc.click("#btn-close-group-report")

            # ------------------------------------------------------------------
            # 5. GROUP-WIDE EDIT PROPAGATION: EDIT P.102 -> ALL SIBLINGS (P.101, P.202, P.104) AUTO-UPDATE!
            # ------------------------------------------------------------------
            pc.locator(f'td.grid-cell[data-room="102"][data-date="{d1_iso}"]').click()
            pc.wait_for_selector("#booking-modal.open")
            assert pc.locator("#pc-group-sync-wrap").is_visible()
            assert pc.is_checked("#chk-pc-sync-group") is True
            pc.fill("#field-guest-name", "Mr Hải Đinh HDV")
            pc.fill("#field-phone", "0967453222")
            pc.fill("#field-notes", "Đoàn ăn sáng sớm 6h30")
            pc.click("#btn-save-booking")
            pc.wait_for_selector("#booking-modal.open", state="detached", timeout=5000)

            # Verify sibling P.202 (different floor + different date) automatically got the updated info while keeping its dates!
            pc.locator(f'td.grid-cell[data-room="202"][data-date="{d_other_iso}"]').click()
            pc.wait_for_selector("#booking-modal.open")
            assert pc.input_value("#field-guest-name") == "Mr Hải Đinh HDV", f"Sibling P.202 guestName did not sync!"
            assert pc.input_value("#field-phone") == "0967453222", f"Sibling P.202 phone did not sync!"
            assert pc.input_value("#field-notes") == "Đoàn ăn sáng sớm 6h30", f"Sibling P.202 notes did not sync!"
            assert pc.input_value("#field-checkin") == d_other_iso, "Sibling P.202 checkin date must stay preserved!"
            pc.click("#btn-close-modal")

            # Verify Mobile also synced P.104's updated guest name via SSE!
            mob.wait_for_function("""() => document.body.innerText.includes('Mr Hải Đinh HDV')""", timeout=5000)

            # ------------------------------------------------------------------
            # 6. NEW ROOM TYPING EXISTING GROUP CODE -> AUTO-FILLS GUEST/PHONE/CHANNEL & SAVES CLEANLY
            # ------------------------------------------------------------------
            pc.locator(f'td.grid-cell[data-room="106"][data-date="{d1_iso}"]').click()
            pc.wait_for_selector("#booking-modal.open")
            pc.fill("#field-booking-code", "DOAN-E2E-88")
            assert pc.input_value("#field-guest-name") == "Mr Hải Đinh HDV", "New room must auto-fill guestName from matched group!"
            assert pc.input_value("#field-phone") == "0967453222", "New room must auto-fill phone from matched group!"
            assert pc.locator("#pc-group-summary-box .group-lump-row").is_visible() is False, "Lump-sum row must be hidden while creating a new room!"
            pc.click("#btn-save-booking")
            pc.wait_for_selector("#booking-modal.open", state="detached", timeout=5000)
            pc.wait_for_selector(f'td.grid-cell[data-room="106"][data-date="{d1_iso}"][data-booking-id]', timeout=5000)

            # ------------------------------------------------------------------
            # 7. GMAIL REPLACES TOUR + ZALO HAS TOUR/COMPANY NAME FIELD (PC & MOBILE)
            # ------------------------------------------------------------------
            legend_text = pc.locator("#legend-strip").inner_text()
            assert "Gmail" in legend_text, f"Expected Gmail in PC legend strip, got: {legend_text}"
            assert "Tour" not in legend_text, f"Tour label should be replaced by Gmail in legend strip: {legend_text}"

            # PC: open new booking on P.203, check Gmail chip + Zalo tourName input
            pc.locator(f'td.grid-cell[data-room="203"][data-date="{d1_iso}"]').click()
            pc.wait_for_selector("#booking-modal.open")
            assert pc.locator('#platform-chips [data-ch="tour"]').inner_text().strip() == "Gmail"
            pc.locator('#platform-chips [data-ch="tour"]').click()
            assert pc.locator("#wrap-tour-name").is_visible(), "Gmail must show Tên tour / Công ty tour!"
            pc.locator('#platform-chips [data-ch="zalo"]').click()
            assert pc.locator("#wrap-tour-name").is_visible(), "Zalo must show Tên tour / Công ty tour!"
            pc.fill("#field-tour-name", "HaGiang Travel")
            pc.fill("#field-guest-name", "Đoàn Zalo Test")
            pc.fill("#field-total-amount", "1200000")
            pc.click("#btn-save-booking")
            pc.wait_for_selector("#booking-modal.open", state="detached", timeout=5000)

            # Re-open P.203 on PC and verify Zalo + tourName persisted
            pc.locator(f'td.grid-cell[data-room="203"][data-date="{d1_iso}"]').click()
            pc.wait_for_selector("#booking-modal.open")
            assert pc.locator('#platform-chips [data-ch="zalo"].active').count() == 1
            assert pc.locator("#wrap-tour-name").is_visible()
            assert pc.input_value("#field-tour-name") == "HaGiang Travel"
            pc.click("#btn-close-modal")

            # Mobile: open P.203 via SSE sync, verify Gmail chip label + Zalo tourName visible & preserved
            mob.locator('[data-m-tab="schedule"]').click()
            mob.fill("#m-date-input", d1_iso)
            mob.dispatch_event("#m-date-input", "change")
            mob.wait_for_function("""() => document.body.innerText.includes('Đoàn Zalo Test')""", timeout=5000)
            mob.locator('.m-room-card', has_text='Đoàn Zalo Test').first.click()
            mob.wait_for_selector("#m-sheet-booking.open")
            assert mob.locator('#m-f-channels [data-m-ch="tour"]').inner_text().strip() == "Gmail"
            assert mob.locator('#m-f-channels [data-m-ch="zalo"].active').count() == 1
            assert mob.locator("#m-wrap-tour-name").is_visible(), "Mobile Zalo must show Tên tour / Công ty tour!"
            assert mob.input_value("#m-f-tour-name") == "HaGiang Travel"
            mob.click("#m-bk-close")

            # ------------------------------------------------------------------
            # 8. OPTIONAL +VAT 8% ROOM TOTAL CALCULATION & SYNC (PC & MOBILE)
            # ------------------------------------------------------------------
            pc.locator(f'td.grid-cell[data-room="205"][data-date="{d1_iso}"]').click()
            pc.wait_for_selector("#booking-modal.open")
            pc.fill("#field-guest-name", "Khách VAT 8%")
            pc.fill("#field-total-amount", "1000000")
            assert pc.is_checked("#field-include-vat") is False
            # Tick VAT 8%: 1,000,000 -> 1,080,000 (VAT 80,000)
            pc.check("#field-include-vat")
            assert pc.locator("#pc-vat-breakdown").is_visible()
            assert pc.input_value("#field-pre-vat-amount") == "1.000.000"
            assert pc.input_value("#field-total-amount") == "1.080.000"
            assert "80.000" in pc.locator("#pc-vat-amount-display").inner_text()
            assert "1.080.000" in pc.locator("#display-remaining").inner_text()
            # Untick restores base 1,000,000 cleanly
            pc.uncheck("#field-include-vat")
            assert pc.input_value("#field-total-amount") == "1.000.000"
            # Tick again and change base to 2,000,000 -> 2,160,000
            pc.check("#field-include-vat")
            pc.fill("#field-pre-vat-amount", "2000000")
            assert pc.input_value("#field-total-amount") == "2.160.000"
            assert "160.000" in pc.locator("#pc-vat-amount-display").inner_text()
            pc.click("#btn-save-booking")
            pc.wait_for_selector("#booking-modal.open", state="detached", timeout=5000)

            # Verify Mobile receives P.205 via SSE and displays VAT 8% checked with exact breakdown & 0 overflow
            mob.wait_for_function("""() => document.body.innerText.includes('Khách VAT 8%')""", timeout=5000)
            mob.locator('.m-room-card', has_text='Khách VAT 8%').first.click()
            mob.wait_for_selector("#m-sheet-booking.open")
            assert mob.is_checked("#m-f-include-vat") is True
            assert mob.locator("#m-vat-breakdown").is_visible()
            assert mob.input_value("#m-f-pre-vat") == "2.000.000"
            assert mob.input_value("#m-f-total") == "2.160.000"
            assert "160.000" in mob.locator("#m-vat-amount-display").inner_text()
            assert_no_horizontal_overflow(mob, "Mobile Booking Sheet with VAT 8% active")
            mob.click("#m-bk-close")

            # ------------------------------------------------------------------
            # 9. OFFICIAL BOOKING CONFIRMATION (A4 PDF) EXPORT ON PC & MOBILE
            # ------------------------------------------------------------------
            # Open group room P.102 on PC -> verify Phòng dropdown is hidden & Ngày đặt phòng is visible -> edit bookingDate & guestName live -> click Export PDF
            pc.locator(f'td.grid-cell[data-room="102"][data-date="{d1_iso}"]').click()
            pc.wait_for_selector("#booking-modal.open")
            assert not pc.locator("#wrap-field-room").is_visible(), "Phòng dropdown must be hidden when opening from a calendar cell!"
            assert pc.locator("#field-booking-date").is_visible(), "Ngày đặt phòng input must replace Phòng slot!"
            assert pc.locator("#btn-export-confirm-pdf").is_visible()
            assert "Xuất PDF xác nhận đặt phòng" in pc.locator("#btn-export-confirm-pdf").inner_text()
            pc.fill("#field-booking-date", "2026-11-18")
            pc.fill("#field-guest-name", "Đoàn Trải Nghiệm PDF Live")
            pc.click("#btn-export-confirm-pdf")
            pc.wait_for_selector("#confirm-pdf-modal.open")
            preview_text = pc.locator("#confirm-pdf-preview").inner_text()
            assert "DONGVAN VILLE DU H'MONG HOTEL" in preview_text
            assert "8695558888" in preview_text
            assert "Công ty cổ phần phát triển đầu tư ABT Việt Nam" in preview_text
            assert "18/11/2026" in preview_text, "Confirmation PDF date must follow Ngày đặt phòng!"
            assert "Đoàn Trải Nghiệm PDF Live" in preview_text, "Confirmation PDF must reflect latest live unsaved edit!"
            assert "DOAN-E2E-88" in preview_text
            assert pc.locator("#cpdf-scope-wrap").is_visible(), "Multi-room group must show group/single scope toggle!"
            # Apply 10% discount and VAT 8% override live in preview
            pc.fill("#cpdf-discount", "10")
            pc.select_option("#cpdf-vat", "8")
            updated_preview = pc.locator("#confirm-pdf-preview").inner_text()
            assert "10%" in updated_preview and "8%" in updated_preview
            # Close preview via Escape (underlying booking modal must remain open!)
            pc.keyboard.press("Escape")
            pc.wait_for_selector("#confirm-pdf-modal.open", state="detached", timeout=3000)
            assert pc.locator("#booking-modal.open").is_visible()
            pc.click("#btn-close-modal")

            # Multi-night single guest stay (P.301 for 3 nights, total=7.53M, deposit=7k):
            # ALL 3 days MUST show unified "Cọc -7,52tr" (deposit), NEVER "Cọc 7k" on day 1 vs "Nợ 7,52tr" on days 2-3!
            stay_days = [(d1 + timedelta(days=i)).isoformat() for i in range(3)]
            d4_iso = (d1 + timedelta(days=3)).isoformat()
            pc.locator(f'td.grid-cell[data-room="301"][data-date="{d1_iso}"]').click()
            pc.wait_for_selector("#booking-modal.open")
            pc.fill("#field-booking-date", "2026-11-19")
            pc.fill("#field-checkout", d4_iso)
            pc.fill("#field-guest-name", "Khách Ở 3 Đêm")
            pc.fill("#field-total-amount", "7530000")
            pc.fill("#field-paid-amount", "7000")
            pc.click('#pc-initial-payment-dest-box [data-init-fund="cash_frontdesk"]')
            pc.click("#btn-save-booking")
            pc.wait_for_selector("#booking-modal.open", state="detached", timeout=5000)
            for stay_day in stay_days:
                badge = pc.locator(f'td.grid-cell[data-room="301"][data-date="{stay_day}"] .booking-pay')
                b_txt = badge.inner_text().strip()
                b_cls = badge.get_attribute("class") or ""
                assert b_txt == "Cọc -7,52tr" and "deposit" in b_cls, f"P.301 on {stay_day} must show unified 'Cọc -7,52tr' (deposit), got '{b_txt}' ({b_cls})"

            # Mobile: open P.205 (VAT 8%) -> verify Phòng dropdown hidden, Ngày đặt phòng visible, Export PDF follows Ngày đặt phòng + 0px overflow
            mob.locator('.m-room-card', has_text='Khách VAT 8%').first.click()
            mob.wait_for_selector("#m-sheet-booking.open")
            assert not mob.locator("#m-wrap-room").is_visible()
            assert mob.locator("#m-f-booking-date").is_visible()
            mob.fill("#m-f-booking-date", "2026-11-20")
            assert mob.locator("#m-btn-export-confirm-pdf").is_visible()
            assert_no_horizontal_overflow(mob, "Mobile Booking Sheet with Ngày đặt phòng & Export PDF button")
            mob.click("#m-btn-export-confirm-pdf")
            mob.wait_for_selector("#confirm-pdf-modal.open")
            mob_preview = mob.locator("#confirm-pdf-preview").inner_text()
            assert "Khách VAT 8%" in mob_preview
            assert "20/11/2026" in mob_preview, "Mobile PDF confirmation date must follow Ngày đặt phòng!"
            assert "8695558888" in mob_preview
            assert "2.160.000" in mob_preview
            mob.click("#btn-close-confirm-pdf")
            mob.wait_for_selector("#confirm-pdf-modal.open", state="detached", timeout=3000)
            mob.click("#m-bk-close")

            assert not pc_errors, f"PC page errors: {pc_errors}"
            assert not mob_errors, f"Mobile page errors: {mob_errors}"

            print(json.dumps({
                "ok": True,
                "pc_sections_order": [s["key"] for s in pc_sections],
                "mobile_sections_order": [s["sec"] for s in mob_sections],
                "verified_scenarios": [
                    "Dorm nội bộ separated to VERY TOP on PC & Mobile (above Tầng 1 with 5 rooms)",
                    "PC Copy P.102 (Twins+mergeBed) -> Paste P.101 (Double: mergeBed=false, paid=0) & P.202 (different date)",
                    "PC Group Summary Box & Group Report Modal lump-sum deposit (2.5M) auto-allocation across 3 rooms",
                    "Mobile Report Tab Group Summary synced via SSE -> 1-tap Thu đủ đoàn (4.5M) across all rooms",
                    "Mobile Copy -> Paste P.104 -> synced live to PC as 4th room (6.0M total)",
                    "Editing P.102 auto-synced guestName, phone & notes to all sibling rooms (P.101, P.202, P.104) while preserving per-room dates",
                    "Creating new room P.106 and typing DOAN-E2E-88 auto-filled group info and saved with 0 errors",
                    "Gmail replaces Tour (legend + PC/Mobile chips) and Zalo shows & persists Tên tour / Công ty tour on PC & Mobile",
                    "Optional +VAT 8% toggle calculates 1M->1.08M, untick restores 1M, base edit 2M->2.16M, saves & syncs live to Mobile with 0px overflow",
                    "Official Booking Confirmation A4 PDF Export replaces upload button on PC & Mobile, pulls live latest data & multi-room groups, supports Discount/VAT controls, and preserves 0px mobile overflow",
                    "0px horizontal overflow at 360px across Schedule, Paste Mode, Booking Sheet Group Box, and Report Tab"
                ]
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
