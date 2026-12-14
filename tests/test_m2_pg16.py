"""MỐC 2 (2A, 2B, 2C) Real PostgreSQL 16 + Dual-Machine Playwright Chromium Acceptance Suite.
Runs ONLY on an isolated disposable local PostgreSQL database (PGHOST socket dir).
Applies schema-1.sql -> v1.9.1-migration.sql (x2) -> v1.9.3-m2-shifts-cancel-charges.sql (x2).
"""
import argparse
from contextlib import contextmanager
from pathlib import Path
import json
import mimetypes
import os
import secrets
from urllib.parse import urlsplit
import uuid

import psycopg
from psycopg import sql
from psycopg.types.json import Jsonb
from playwright.sync_api import sync_playwright


def ok(res):
    assert res and res.get("ok"), f"Expected ok=True, got: {res}"
    return res


@contextmanager
def temporary_db():
    socket = Path(os.environ["PGHOST"])
    assert socket.is_absolute() and socket.is_dir(), "PGHOST must be a local Unix socket directory"
    name = "pms_m2_" + uuid.uuid4().hex
    with psycopg.connect(dbname="postgres", autocommit=True) as admin:
        admin.execute(sql.SQL("CREATE DATABASE {} TEMPLATE template0 ENCODING 'UTF8'").format(sql.Identifier(name)))
        try:
            yield name
        finally:
            admin.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))


def run_suite(args, db):
    def connect():
        return psycopg.connect(dbname=db, autocommit=True)

    with connect() as conn:
        conn.execute("CREATE SCHEMA auth; CREATE SCHEMA extensions; CREATE PUBLICATION supabase_realtime; CREATE EXTENSION pgcrypto WITH SCHEMA extensions;")
        conn.execute("CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$; CREATE FUNCTION auth.email() RETURNS text LANGUAGE sql AS $$ SELECT NULL::text $$;")
        conn.execute("CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;")
        conn.execute(args.schema.read_text())
        conn.execute(args.mig191.read_text())
        conn.execute(args.mig191.read_text())
        conn.execute(args.mig193.read_text())
        conn.execute(args.mig193.read_text())
        if getattr(args, "mig230", None):
            conn.execute(args.mig230.read_text())
            conn.execute(args.mig230.read_text())
        pw_mgr = secrets.token_urlsafe(12)
        pw_rec = secrets.token_urlsafe(12)
        conn.execute(
            "INSERT INTO pms_staff_accounts (id,username,staff_name,role,password_hash) VALUES "
            "('u_mgr','quanly','Quản Lý M2','manager',extensions.crypt(%s,extensions.gen_salt('bf'))),"
            "('u_lta','lt_a','Lễ Tân A','reception',extensions.crypt(%s,extensions.gen_salt('bf'))),"
            "('u_ltb','lt_b','Lễ Tân B','reception',extensions.crypt(%s,extensions.gen_salt('bf')))",
            (pw_mgr, pw_rec, pw_rec),
        )
        mgr_login = ok(conn.execute("SELECT pms_staff_login('quanly', %s)", (pw_mgr,)).fetchone()[0])
        lta_login = ok(conn.execute("SELECT pms_staff_login('lt_a', %s)", (pw_rec,)).fetchone()[0])
        ltb_login = ok(conn.execute("SELECT pms_staff_login('lt_b', %s)", (pw_rec,)).fetchone()[0])

    tok_mgr = mgr_login["sessionToken"]
    tok_lta = lta_login["sessionToken"]
    tok_ltb = ltb_login["sessionToken"]

    def rpc(name, params):
        vals = [Jsonb(v) if isinstance(v, (list, dict)) else v for v in params.values()]
        named = sql.SQL(",").join(sql.SQL("{} => %s").format(sql.Identifier(k)) for k in params)
        stmt = sql.SQL("SELECT public.{}({})").format(sql.Identifier(name), named)
        with connect() as conn:
            return conn.execute(stmt, vals).fetchone()[0]

    def do(name, token=tok_mgr, **kw):
        return rpc(name, dict(kw, p_session_token=token))

    # Seed bookings via v3 restore
    seed_bookings = [
        {"id": "bk_2a", "roomId": "101", "bookingDate": "2026-11-24", "checkin": "2026-11-25", "checkout": "2026-11-27", "channelKey": "direct", "guestName": "Khách Ca 2A", "guestCount": 2, "totalAmount": 3000000, "paidAmount": 0, "revision": 1},
        {"id": "bk_2b", "roomId": "201", "bookingDate": "2026-10-15", "checkin": "2026-11-10", "checkout": "2026-11-12", "channelKey": "direct", "guestName": "Khách Cọc 2B", "guestCount": 2, "totalAmount": 2000000, "paidAmount": 0, "revision": 1},
        {"id": "bk_2b_g1", "roomId": "301", "bookingCode": "DOAN2B", "bookingDate": "2026-11-01", "checkin": "2026-11-20", "checkout": "2026-11-22", "channelKey": "zalo", "guestName": "Đoàn 2B", "guestCount": 2, "totalAmount": 1500000, "paidAmount": 0, "revision": 1},
        {"id": "bk_2b_g2", "roomId": "302", "bookingCode": "DOAN2B", "bookingDate": "2026-11-01", "checkin": "2026-11-20", "checkout": "2026-11-22", "channelKey": "zalo", "guestName": "Đoàn 2B", "guestCount": 2, "totalAmount": 1500000, "paidAmount": 0, "revision": 1},
        {"id": "bk_2c", "roomId": "202", "bookingDate": "2026-11-01", "checkin": "2026-11-10", "checkout": "2026-11-12", "channelKey": "direct", "guestName": "Khách Phụ Thu 2C", "guestCount": 2, "totalAmount": 2000000, "paidAmount": 0, "revision": 1},
    ]
    ok(do("pms_restore_full_backup", p_backup={"version": 3, "bookings": seed_bookings}, p_actor_name="Quản Lý M2"))

    # ===================== 2A: CASH SHIFT HANDOVER =====================
    ok(do("pms_finance_set_opening_balance", p_payload={"fundId": "cash_frontdesk", "asOfDate": "2026-11-24", "amount": 2000000, "voucherRef": "OB-2A"}))
    s1 = ok(do("pms_finance_shift_open", tok_lta, p_payload={"fundId": "cash_frontdesk", "shiftLabel": "Ca Đêm 2A", "openedAt": "2026-11-25T15:00:00.000Z"}, p_idempotency_key="open_2a_1"))["shift"]
    assert s1["openingCash"] == 2000000 and s1["openingAmount"] == 2000000

    # Block 2nd open shift on same fund
    dup_open = do("pms_finance_shift_open", tok_ltb, p_payload={"fundId": "cash_frontdesk"}, p_idempotency_key="open_2a_dup")
    assert not dup_open["ok"] and dup_open["code"] == "SHIFT_ALREADY_OPEN"

    # +1,000,000 cash receipt
    ok(do("pms_finance_record_tx", tok_lta, p_payload={"txType": "customer_payment", "entityType": "booking", "bookingId": "bk_2a", "amount": 1000000, "fundId": "cash_frontdesk", "receivedDate": "2026-11-25"}, p_idempotency_key="tx_2a_cash_in"))
    # +900,000 bank transfer during shift (MUST NOT affect counter cash!)
    ok(do("pms_finance_record_tx", tok_lta, p_payload={"txType": "customer_payment", "entityType": "booking", "bookingId": "bk_2a", "amount": 900000, "fundId": "bank_main", "receivedDate": "2026-11-25"}, p_idempotency_key="tx_2a_bank_in"))
    # -300,000 supplier cash payment
    inv_2a = ok(do("pms_finance_save_supplier_invoice", p_payload={"supplierName": "Giặt là 2A", "voucherNo": "HD-2A", "invoiceDate": "2026-11-25", "lines": [{"costItemId": "laundry", "amount": 300000}]}))["invoice"]
    ok(do("pms_finance_pay_supplier_invoice", p_invoice_id=inv_2a["id"], p_payload={"amount": 300000, "fundId": "cash_frontdesk", "receivedDate": "2026-11-25"}, p_idempotency_key="tx_2a_ap_out"))
    # -200,000 transfer Cash -> Bank
    ok(do("pms_finance_transfer", p_payload={"fromFundId": "cash_frontdesk", "toFundId": "bank_main", "amount": 200000, "receivedDate": "2026-11-25", "reason": "Nộp ngân hàng"}, p_idempotency_key="tx_2a_trf"))

    # Close overnight with countedCash = 2,480,000 -> expected = 2,500,000, discrepancy = -20,000
    no_exp = do("pms_finance_shift_close", tok_lta, p_shift_id=s1["id"], p_payload={"countedCash": 2480000}, p_idempotency_key="close_2a_noexp")
    assert not no_exp["ok"] and no_exp["code"] == "EXPLANATION_REQUIRED"

    c1 = ok(do("pms_finance_shift_close", tok_lta, p_shift_id=s1["id"], p_payload={
        "countedCash": 2480000,
        "discrepancyExplanation": "Thiếu 20k tiền lẻ",
        "discrepancyEvidence": "anh-kiem-ket-2a.jpg",
        "closedAt": "2026-11-26T23:59:00.000Z"
    }, p_idempotency_key="close_2a_ok"))["shift"]
    assert c1["expectedCash"] == 2500000 and c1["countedCash"] == 2480000 and c1["discrepancy"] == -20000
    assert c1["bankRefTotal"] == 900000 and len(c1["includedTxIds"]) == 3

    # Double close blocked
    c_dup = do("pms_finance_shift_close", tok_lta, p_shift_id=s1["id"], p_payload={"countedCash": 2480000, "discrepancyExplanation": "x"}, p_idempotency_key="close_2a_second")
    assert not c_dup["ok"] and c_dup["code"] == "SHIFT_ALREADY_CLOSED"

    # Self-confirm blocked
    self_conf = do("pms_finance_shift_confirm", tok_lta, p_shift_id=s1["id"], p_payload={"receivedCash": 2480000}, p_idempotency_key="conf_self")
    assert not self_conf["ok"] and self_conf["code"] == "SELF_CONFIRM_FORBIDDEN"

    # Post-close cash receipt (+500k) MUST NOT change Shift 1 locked snapshot
    ok(do("pms_finance_record_tx", tok_ltb, p_payload={"txType": "customer_payment", "entityType": "booking", "bookingId": "bk_2a", "amount": 500000, "fundId": "cash_frontdesk", "receivedDate": "2026-11-26"}, p_idempotency_key="tx_2a_after_close"))
    st_after_post = ok(do("pms_get_state"))
    locked_s1 = next(x for x in st_after_post["financeState"]["cashShifts"] if x["id"] == s1["id"])
    assert locked_s1["expectedCash"] == 2500000 and locked_s1["discrepancy"] == -20000

    # Receptionist B confirms -> opens Shift 2 at 2,480,000, ZERO synthetic vouchers
    tx_before_conf = len(st_after_post["financeState"]["transactions"])
    conf_b = ok(do("pms_finance_shift_confirm", tok_ltb, p_shift_id=s1["id"], p_payload={"receivedCash": 2480000}, p_idempotency_key="conf_b_ok"))
    assert conf_b["nextShift"]["openingCash"] == 2480000
    assert len(ok(do("pms_get_state"))["financeState"]["transactions"]) == tx_before_conf

    # Explicit manager resolve with adjustment voucher (-20,000) + idempotent replay
    res_1 = ok(do("pms_finance_shift_resolve", tok_mgr, p_shift_id=s1["id"], p_payload={"resolutionNote": "Duyệt điều chỉnh -20k", "resolutionEvidence": "cam-01.mp4", "createAdjustment": True}, p_idempotency_key="res_2a_1"))
    assert res_1["adjustmentTx"]["amount"] == -20000
    res_replay = ok(do("pms_finance_shift_resolve", tok_mgr, p_shift_id=s1["id"], p_payload={"resolutionNote": "Duyệt điều chỉnh -20k", "createAdjustment": True}, p_idempotency_key="res_2a_1"))
    assert res_replay["idempotentHit"] is True
    adj_txs = [t for t in ok(do("pms_get_state"))["financeState"]["transactions"] if t["txType"] == "balance_adjustment"]
    assert len(adj_txs) == 1 and adj_txs[0]["amount"] == -20000
    print("PASS 2A (PostgreSQL 16): Shift 2.0M+1.0M-300k-200k=2.5M, counted 2.48M (-20k), bank & post-close excluded, 4-eyes confirm, explicit resolve")

    # ===================== 2B: CANCEL & DEPOSIT SPLIT =====================
    ok(do("pms_finance_record_tx", tok_lta, p_payload={"txType": "customer_payment", "entityType": "booking", "bookingId": "bk_2b", "amount": 1000000, "fundId": "cash_frontdesk", "receivedDate": "2026-10-20"}, p_idempotency_key="tx_2b_dep"))
    cancel_p = {
        "depositDisposition": "split", "refundAmount": 600000, "retainedDepositAmount": 400000,
        "fundId": "bank_main", "receivedDate": "2026-11-05", "recognizedDate": "2026-11-05",
        "confirmRevenuePolicy": True, "reason": "Hủy phòng — hoàn 600k ngân hàng, giữ 400k",
        "idempotencyKey": "cancel_2b_idem"
    }
    can_1 = ok(do("pms_finance_cancel_booking_deposit", tok_mgr, p_booking_id="bk_2b", p_payload=cancel_p))
    assert can_1["booking"]["depositDisposition"] == "split" and can_1["booking"]["retainedDepositAmount"] == 400000
    assert can_1["transaction"]["amount"] == 600000 and can_1["transaction"]["fundId"] == "bank_main"
    assert can_1["cancelDepositPolicy"]["revenueRecognized"] is True and can_1["cancelDepositPolicy"]["pendingAmount"] == 0
    # Retry same idempotencyKey -> 0 extra vouchers
    can_retry = ok(do("pms_finance_cancel_booking_deposit", tok_mgr, p_booking_id="bk_2b", p_payload=cancel_p))
    assert can_retry["idempotentHit"] is True
    ref_2b = [t for t in ok(do("pms_get_state"))["financeState"]["transactions"] if t.get("bookingId") == "bk_2b" and t["txType"] == "customer_refund"]
    assert len(ref_2b) == 1 and ref_2b[0]["amount"] == 600000
    # Single room in 2-room group cancelled -> group deposit preserved
    ok(do("pms_finance_record_tx", tok_lta, p_payload={"txType": "customer_payment", "entityType": "group", "bookingId": "bk_2b_g1", "groupCode": "DOAN2B", "amount": 1000000, "fundId": "cash_frontdesk", "receivedDate": "2026-11-18"}, p_idempotency_key="tx_2b_grp_dep"))
    can_grp = ok(do("pms_finance_cancel_booking_deposit", tok_lta, p_booking_id="bk_2b_g2", p_payload={"reason": "Giảm 1 phòng trong đoàn", "idempotencyKey": "cancel_2b_g2"}))
    assert can_grp["booking"]["depositDisposition"] == "transfer_to_group"
    assert can_grp["cancelDepositPolicy"]["ownerType"] == "group"
    print("PASS 2B (PostgreSQL 16): Deposit 1M -> Refund 600k bank + Retain 400k, retry 0 dup, group single-room cancel preserves group deposit")

    # ===================== 2C: LINE-LEVEL SERVICES, DISCOUNTS & REVISION CONFLICT =====================
    ok(do("pms_finance_record_tx", tok_lta, p_payload={"txType": "customer_payment", "entityType": "booking", "bookingId": "bk_2c", "amount": 500000, "fundId": "cash_frontdesk", "receivedDate": "2026-11-02"}, p_idempotency_key="tx_2c_pay"))
    bk2c_now = next(b for b in ok(do("pms_get_state"))["bookings"] if b["id"] == "bk_2c")
    rev0 = bk2c_now["revision"]
    upd1 = ok(do("pms_finance_update_booking_charges", tok_mgr, p_booking_id="bk_2c", p_payload={
        "expectedRevision": rev0,
        "services": [
            {"id": "sv_1", "name": "Giặt là & Xe", "qty": 2, "unitPrice": 150000, "serviceDate": "2026-11-11"},
            {"id": "sv_cancel_me", "name": "Minibar", "qty": 1, "unitPrice": 80000, "serviceDate": "2026-11-11"},
        ],
        "adjustments": [{"id": "adj_1", "amount": -100000, "kind": "discount", "effectiveDate": "2026-11-11", "reason": "Giảm khách quen"}],
        "effectiveDate": "2026-11-11", "reason": "Thêm dịch vụ và giảm giá"
    }))["booking"]
    assert upd1["totalAmount"] == 2280000
    # Stale revision -> 409 CONFLICT_STALE_EDIT
    stale = do("pms_finance_update_booking_charges", tok_lta, p_booking_id="bk_2c", p_payload={"expectedRevision": rev0, "services": [], "reason": "Sửa cũ"})
    assert not stale["ok"] and stale["code"] == "CONFLICT_STALE_EDIT"
    # Cancel minibar -> total becomes 2,200,000; paid 500,000 -> remaining 1,700,000
    upd2 = ok(do("pms_finance_update_booking_charges", tok_lta, p_booking_id="bk_2c", p_payload={
        "expectedRevision": upd1["revision"], "cancelServiceId": "sv_cancel_me", "cancelReason": "Không dùng", "effectiveDate": "2026-11-11"
    }))["booking"]
    assert upd2["totalAmount"] == 2200000 and len(upd2["services"]) == 2
    assert next(s for s in upd2["services"] if s["id"] == "sv_cancel_me")["status"] == "cancelled"
    print("PASS 2C (PostgreSQL 16): Room 2M + Service 300k - Discount 100k = 2.2M (paid 500k -> 1.7M), 409 stale revision, cancelled service preserved")

    # ===================== DUAL-MACHINE CHROMIUM PARITY VERIFICATION =====================
    session_1 = {"authMode": "staff_session", "sessionToken": tok_mgr, "expires_at": mgr_login["expiresAt"], **mgr_login["user"], "accountId": mgr_login["user"]["id"]}
    session_2 = {"authMode": "staff_session", "sessionToken": tok_ltb, "expires_at": ltb_login["expiresAt"], **ltb_login["user"], "accountId": ltb_login["user"]["id"]}

    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get("CHROMIUM", "/opt/ms-playwright/chromium-1255/chrome-linux64/chrome"), args=["--no-sandbox", "--disable-dev-shm-usage"])

        def open_machine(sess):
            ctx = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
            ctx.add_init_script("localStorage.setItem('ks_pms_supabase_session_v1'," + json.dumps(json.dumps(sess)) + ");")
            def route(r):
                u = urlsplit(r.request.url)
                if u.netloc != "hotel.test":
                    return r.abort()
                if u.path.startswith("/rest/v1/rpc/"):
                    name = u.path.rsplit("/", 1)[-1]
                    return r.fulfill(json=rpc(name, r.request.post_data_json or {}))
                if u.path == "/supabase-config.js":
                    return r.fulfill(content_type="application/javascript", body="window.PMS_SUPABASE_CONFIG={url:'http://hotel.test',anonKey:'test'}")
                path = args.web / (u.path.strip("/") or "index.html")
                if path.is_file() and path.parent == args.web:
                    return r.fulfill(content_type=mimetypes.guess_type(path)[0] or "text/plain", body=path.read_bytes())
                return r.fulfill(status=404)
            ctx.route("**/*", route)
            ctx.route_web_socket("**/*", lambda ws: None)
            page = ctx.new_page()
            errs = []
            page.on("pageerror", lambda e: errs.append(str(e)))
            page.goto("http://hotel.test", wait_until="domcontentloaded")
            page.wait_for_function("window.pmsClient && pmsClient.getFinanceState()?.transactions?.length > 0", timeout=10000)
            return ctx, page, errs

        ctx1, p1, err1 = open_machine(session_1)
        ctx2, p2, err2 = open_machine(session_2)

        # Verify BOTH machines see identical Shift 1 locked snapshot (2.5M / 2.48M / -20k), 2B split cancel, and 2C 2.2M / 500k / 1.7M + PDF!
        for label, pg in (("Machine 1 (Manager)", p1), ("Machine 2 (Reception B)", p2)):
            res = pg.evaluate("""() => {
                const f = pmsClient.getFinanceState();
                const bks = pmsClient.getBookings();
                const s1 = f.cashShifts.find(s => s.shiftLabel === 'Ca Đêm 2A');
                const s1Sum = PMSCore.computeShiftLiveSummary(s1, f, bks);
                const bk2b = bks.find(b => b.id === 'bk_2b');
                const sum2b = PMSCore.computeBookingFinancialSummary(bk2b, bks, f);
                const pdf2b = PMSCore.buildBookingConfirmationData(bk2b, bks, { financeState: f });
                const bk2c = bks.find(b => b.id === 'bk_2c');
                const sum2c = PMSCore.computeBookingFinancialSummary(bk2c, bks, f);
                const pdf2c = PMSCore.buildBookingConfirmationData(bk2c, bks, { financeState: f });
                return {
                    s1Expected: s1Sum.expectedCash, s1Counted: s1Sum.countedCash, s1Disc: s1Sum.discrepancy,
                    b2bPayable: sum2b.totalPayable, b2bNetPaid: sum2b.netPaid, b2bRem: sum2b.remaining, pdf2bGrand: pdf2b.grandTotal, pdf2bPaid: pdf2b.depositAmount,
                    b2cPayable: sum2c.totalPayable, b2cNetPaid: sum2c.netPaid, b2cRem: sum2c.remaining, pdf2cGrand: pdf2c.grandTotal, pdf2cPaid: pdf2c.depositAmount, pdf2cLeft: pdf2c.paymentLeft
                };
            }""")
            assert res == {
                "s1Expected": 2500000, "s1Counted": 2480000, "s1Disc": -20000,
                "b2bPayable": 400000, "b2bNetPaid": 400000, "b2bRem": 0, "pdf2bGrand": 400000, "pdf2bPaid": 400000,
                "b2cPayable": 2200000, "b2cNetPaid": 500000, "b2cRem": 1700000, "pdf2cGrand": 2200000, "pdf2cPaid": 500000, "pdf2cLeft": 1700000,
            }, f"{label} mismatch: {res}"
            print(f"PASS Dual-Machine Chromium Parity ({label}): 2A=2.5M/2.48M/-20k, 2B=400k/400k/0, 2C=2.2M/500k/1.7M (AR == PDF, 0 đ diff)")

        assert not err1 and not err2, f"Page errors: {err1} {err2}"
        ctx1.close()
        ctx2.close()
        browser.close()

    print("ALL_M2_PG16_AND_CHROMIUM_PASSED")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--web", type=Path, required=True)
    ap.add_argument("--schema", type=Path, required=True)
    ap.add_argument("--mig191", type=Path, required=True)
    ap.add_argument("--mig193", type=Path, required=True)
    ap.add_argument("--mig230", type=Path, required=False)
    a = ap.parse_args()
    with temporary_db() as db_name:
        run_suite(a, db_name)
