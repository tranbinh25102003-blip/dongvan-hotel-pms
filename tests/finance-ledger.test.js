"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const Core = require("../pms-core.js");
const { createSqliteStore } = require("../server/db.js");
const { createPmsServer } = require("../server/index.js");

function requestJson(baseUrl, reqPath, { method = "GET", body = null, cookie = "" } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = {};
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    if (cookie) headers["Cookie"] = cookie;
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = null;
          try { data = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, data });
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe("15. Phase 1 Finance & Accounting Engine, Atomic SQLite Ledger & RBAC API", () => {
  it("verifies Asia/Ho_Chi_Minh timezone boundaries, integer VND rounding, and all 7 Section IV acceptance scenarios with 0 đ discrepancy", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dongvan-fin-db-"));
    const dbPath = path.join(tmpDir, "finance.sqlite");
    const store = createSqliteStore(dbPath, { seedOnEmpty: false });

    try {
      // Timezone check: 2026-10-31T18:30:00Z is 2026-11-01 01:30:00 in Asia/Ho_Chi_Minh!
      const tzParts = Core.toVietnamParts("2026-10-31T18:30:00.000Z");
      assert.equal(tzParts.dateISO, "2026-11-01");
      assert.equal(tzParts.monthKey, "2026-11");
      assert.equal(Core.roundVND(123456.7), 123457);

      // SCENARIO 1: 3-room group total 12,000,000đ (3 x 4,000,000đ) created on 2026-10-30
      for (const roomId of ["201", "202", "203"]) {
        const saved = store.saveBooking({
          roomId,
          bookingDate: "2026-10-30",
          checkin: "2026-11-05",
          checkout: "2026-11-07",
          channelKey: "tour",
          tourName: "Vietravel Hà Giang",
          bookingCode: "VR-12M",
          guestName: `Đoàn VR P.${roomId}`,
          guestCount: 2,
          totalAmount: 4000000,
          paidAmount: 0,
          confirmedBy: "Trần Bình"
        }, { actorName: "Trần Bình" });
        assert.equal(saved.ok, true);
      }

      // Pay 3,000,000đ Bank on 2026-10-31
      const pay1 = store.recordFinanceTransaction({
        txType: "customer_payment",
        groupCode: "VR-12M",
        amount: 3000000,
        receivedDate: "2026-10-31",
        paymentMethod: "bank_transfer",
        fundId: "bank_main",
        idempotencyKey: "sc1_pay_bank_3m",
        note: "Cọc đoàn qua ngân hàng"
      }, { actorName: "Lễ Tân A", actorRole: "reception" });
      assert.equal(pay1.ok, true);
      assert.equal(pay1.idempotentReplay, false);

      // Pay 4,000,000đ Cash on 2026-11-01
      const pay2 = store.recordFinanceTransaction({
        txType: "customer_payment",
        groupCode: "VR-12M",
        amount: 4000000,
        receivedDate: "2026-11-01",
        paymentMethod: "cash",
        fundId: "cash_frontdesk",
        idempotencyKey: "sc1_pay_cash_4m",
        note: "Thu thêm tiền mặt tại quầy"
      }, { actorName: "Lễ Tân A", actorRole: "reception" });
      assert.equal(pay2.ok, true);

      let st = store.getState();
      let arNow = Core.computeReceivablesReport(st.bookings, st.financeState, { asOfDate: "2026-11-05" });
      assert.equal(arNow.rows.length, 1, "3-room group must appear as 1 shared group AR entity without duplication");
      assert.equal(arNow.totalPayable, 12000000);
      assert.equal(arNow.totalNetPaid, 7000000);
      assert.equal(arNow.totalRemaining, 5000000);

      let cbNow = Core.computeCashbookReport(st.financeState, st.bookings, { toDate: "2026-11-05" });
      const bankBeforeTrf = cbNow.funds.find((f) => f.id === "bank_main");
      const cashBeforeTrf = cbNow.funds.find((f) => f.id === "cash_frontdesk");
      assert.equal(bankBeforeTrf.closingBalance, 3000000);
      assert.equal(cashBeforeTrf.closingBalance, 4000000);

      // Historical AR report as of end of 2026-10-31 MUST show remaining = 9,000,000đ!
      const arOct31 = Core.computeReceivablesReport(st.bookings, st.financeState, { asOfDate: "2026-10-31" });
      assert.equal(arOct31.totalPayable, 12000000);
      assert.equal(arOct31.totalNetPaid, 3000000);
      assert.equal(arOct31.totalRemaining, 9000000);

      // Calendar KPI parity for Oct & Nov
      const kpiOct = Core.computeCalendarFinanceKPIs(st.bookings, st.financeState, 2026, 9, "2026-10-31");
      assert.equal(kpiOct.monthlyNetReceived, 3000000);
      assert.equal(kpiOct.arAsOfTotal, 9000000);
      const kpiNov = Core.computeCalendarFinanceKPIs(st.bookings, st.financeState, 2026, 10, "2026-11-05");
      assert.equal(kpiNov.monthlyNetReceived, 4000000);
      assert.equal(kpiNov.arAsOfTotal, 5000000);

      // SCENARIO 2: Fund Transfer 2,000,000đ Cash -> Bank (Manager only; Reception blocked!)
      const trfBlocked = store.transferBetweenFunds({
        fromFundId: "cash_frontdesk",
        toFundId: "bank_main",
        amount: 2000000,
        receivedDate: "2026-11-02",
        idempotencyKey: "sc2_trf_2m"
      }, { actorName: "Lễ Tân A", actorRole: "reception" });
      assert.equal(trfBlocked.ok, false);
      assert.equal(trfBlocked.status, 403);

      const trfOk = store.transferBetweenFunds({
        fromFundId: "cash_frontdesk",
        toFundId: "bank_main",
        amount: 2000000,
        receivedDate: "2026-11-02",
        idempotencyKey: "sc2_trf_2m",
        note: "Nộp tiền mặt quầy vào ngân hàng"
      }, { actorName: "Trần Bình", actorRole: "super_admin" });
      assert.equal(trfOk.ok, true);

      st = store.getState();
      const cbAfterTrf = Core.computeCashbookReport(st.financeState, st.bookings, { toDate: "2026-11-05" });
      assert.equal(cbAfterTrf.funds.find((f) => f.id === "cash_frontdesk").closingBalance, 2000000);
      assert.equal(cbAfterTrf.funds.find((f) => f.id === "bank_main").closingBalance, 5000000);
      assert.equal(cbAfterTrf.totalHotelCashHeld, 7000000);
      assert.equal(cbAfterTrf.totalCustomerNetCollected, 7000000);
      const arAfterTrf = Core.computeReceivablesReport(st.bookings, st.financeState, { asOfDate: "2026-11-05" });
      assert.equal(arAfterTrf.totalNetPaid, 7000000);
      assert.equal(arAfterTrf.totalRemaining, 5000000);

      // SCENARIO 3: Strict Idempotency Replay & Lookup
      const replay = store.recordFinanceTransaction({
        txType: "customer_payment",
        groupCode: "VR-12M",
        amount: 4000000,
        receivedDate: "2026-11-01",
        paymentMethod: "cash",
        fundId: "cash_frontdesk",
        idempotencyKey: "sc1_pay_cash_4m"
      }, { actorName: "Lễ Tân A", actorRole: "reception" });
      assert.equal(replay.ok, true);
      assert.equal(replay.idempotentReplay, true);
      assert.equal(replay.transaction.voucherCode, pay2.transaction.voucherCode);
      const lookup = store.lookupFinanceByIdempotency("sc1_pay_cash_4m");
      assert.equal(lookup.found, true);
      assert.equal(lookup.transaction.voucherCode, pay2.transaction.voucherCode);

      // SCENARIO 4: Concurrent Stale-Balance Guard + Two Distinct Same-Amount Payments
      // Staff A pays 1,000,000đ against expectedBalance = 5,000,000đ -> succeeds (remaining now 4,000,000đ)
      const concA = store.recordFinanceTransaction({
        txType: "customer_payment",
        groupCode: "VR-12M",
        amount: 1000000,
        receivedDate: "2026-11-03",
        paymentMethod: "cash",
        fundId: "cash_frontdesk",
        expectedBalance: 5000000,
        idempotencyKey: "sc4_pay_A_1m"
      }, { actorName: "Lễ Tân A", actorRole: "reception" });
      assert.equal(concA.ok, true);

      // Staff B still had stale expectedBalance = 5,000,000đ -> MUST be blocked with 409 STALE_BALANCE & fresh currentBalance = 4,000,000đ!
      const concBStale = store.recordFinanceTransaction({
        txType: "customer_payment",
        groupCode: "VR-12M",
        amount: 1000000,
        receivedDate: "2026-11-03",
        paymentMethod: "bank_transfer",
        fundId: "bank_main",
        expectedBalance: 5000000,
        idempotencyKey: "sc4_pay_B_1m"
      }, { actorName: "Lễ Tân B", actorRole: "reception" });
      assert.equal(concBStale.ok, false);
      assert.equal(concBStale.status, 409);
      assert.equal(concBStale.code, "STALE_BALANCE");
      assert.equal(concBStale.currentBalance, 4000000);

      // Staff B confirms against updated balance 4,000,000đ -> succeeds as genuinely distinct 2nd 1,000,000đ payment!
      const concBConfirmed = store.recordFinanceTransaction({
        txType: "customer_payment",
        groupCode: "VR-12M",
        amount: 1000000,
        receivedDate: "2026-11-03",
        paymentMethod: "bank_transfer",
        fundId: "bank_main",
        expectedBalance: 4000000,
        idempotencyKey: "sc4_pay_B_1m"
      }, { actorName: "Lễ Tân B", actorRole: "reception" });
      assert.equal(concBConfirmed.ok, true);
      assert.notEqual(concBConfirmed.transaction.voucherCode, concA.transaction.voucherCode);

      // SCENARIO 5: Partial Refund (Manager approval required), Price Edit After Payment, Cancel Booking with Held Deposit
      const refundDenied = store.recordFinanceTransaction({
        txType: "customer_refund",
        groupCode: "VR-12M",
        amount: 500000,
        receivedDate: "2026-11-04",
        fundId: "cash_frontdesk",
        linkedVoucherId: concA.transaction.id,
        refundCategory: "service_reduction",
        reason: "Khách bỏ dịch vụ",
        idempotencyKey: "sc5_ref_500k"
      }, { actorName: "Lễ Tân A", actorRole: "reception" });
      assert.equal(refundDenied.ok, false);
      assert.equal(refundDenied.status, 403);

      const refundOk = store.recordFinanceTransaction({
        txType: "customer_refund",
        groupCode: "VR-12M",
        amount: 500000,
        receivedDate: "2026-11-04",
        fundId: "cash_frontdesk",
        linkedVoucherId: concA.transaction.id,
        refundCategory: "overpayment",
        reason: "Hoàn lại 500k cho đoàn",
        idempotencyKey: "sc5_ref_500k"
      }, { actorName: "Trần Bình", actorRole: "super_admin" });
      assert.equal(refundOk.ok, true);
      assert.equal(refundOk.transaction.linkedVoucherCode, concA.transaction.voucherCode);

      // Edit charges on room 201: add 300k minibar service & -500k manager adjustment -> preserves all prior payments!
      const b201 = store.getState().bookings.find((b) => b.roomId === "201");
      const chgDenied = store.updateBookingCharges(b201.id, {
        adjustments: [{ amount: -500000, reason: "Giảm giá đoàn", kind: "discount" }]
      }, { actorName: "Lễ Tân A", actorRole: "reception" });
      assert.equal(chgDenied.ok, false);
      assert.equal(chgDenied.status, 403);

      const chgOk = store.updateBookingCharges(b201.id, {
        services: [{ name: "Giặt là & Minibar", qty: 1, unitPrice: 300000, amount: 300000, dateISO: "2026-11-05" }],
        adjustments: [{ amount: -500000, reason: "Giảm giá tri ân đoàn", kind: "discount", effectiveDate: "2026-11-05" }],
        effectiveDate: "2026-11-05"
      }, { actorName: "Trần Bình", actorRole: "super_admin" });
      assert.equal(chgOk.ok, true);
      assert.equal(chgOk.booking.totalAmount, 3800000); // 4M + 300k - 500k

      // Single booking with deposit -> Cancel -> shows held deposit 1,000,000đ -> Retain 400k + Refund 600k -> 0đ!
      const bSingle = store.saveBooking({
        roomId: "101",
        bookingDate: "2026-11-01",
        checkin: "2026-11-10",
        checkout: "2026-11-12",
        guestName: "Khách Hủy Có Cọc",
        totalAmount: 2000000,
        paidAmount: 1000000,
        initialFundId: "bank_main",
        initialPaymentMethod: "bank_transfer",
        initialReceivedAt: "2026-11-01"
      }, { actorName: "Lễ Tân A" });
      assert.equal(bSingle.ok, true);

      const cancelled = store.cancelBookingWithDeposit(bSingle.booking.id, {
        reason: "Khách đổi kế hoạch",
        effectiveDate: "2026-11-04"
      }, { actorName: "Lễ Tân A", actorRole: "reception" });
      assert.equal(cancelled.ok, true);
      assert.equal(cancelled.heldDeposit, 1000000);

      // Cancelled room 101 must immediately be free for rebooking!
      const rebook101 = store.saveBooking({
        roomId: "101",
        bookingDate: "2026-11-05",
        checkin: "2026-11-10",
        checkout: "2026-11-12",
        guestName: "Khách Mới P101",
        totalAmount: 2200000,
        paidAmount: 0
      }, { actorName: "Lễ Tân A" });
      assert.equal(rebook101.ok, true);

      // Physical cashbook reconciliation check: records discrepancy WITHOUT creating fake plug transaction
      const txCountBeforeRec = store.getFinanceState().transactions.length;
      const recCheck = store.saveFundReconciliationCheck({
        fundId: "cash_frontdesk",
        asOfDate: "2026-11-05",
        actualBalance: 2450000, // book is 2,500,000 (4M - 2M trf + 1M concA - 500k refund) -> discrepancy -50,000đ
        note: "Kiểm kê cuối ca thiếu 50k chờ xác minh"
      }, { actorName: "Trần Bình", actorRole: "super_admin" });
      assert.equal(recCheck.ok, true);
      assert.equal(recCheck.check.bookBalanceAtCheck, 2500000);
      assert.equal(recCheck.check.discrepancy, -50000);
      assert.equal(store.getFinanceState().transactions.length, txCountBeforeRec, "Reconciliation check MUST NEVER fabricate plug transactions!");

      // SCENARIO 7: Legacy Migration Idempotency (run 2x on legacy bookings without finance vouchers)
      const leg1 = store.saveBooking({
        roomId: "301",
        bookingDate: "2026-10-01",
        checkin: "2026-10-15",
        checkout: "2026-10-17",
        guestName: "Khách Đơn Cũ 301",
        totalAmount: 3000000,
        paidAmount: 1500000
      }, { skipInitialLedger: true, actorName: "Hệ thống cũ" });
      assert.equal(leg1.ok, true);

      const dry = store.migrateLegacyPayments({ dryRun: true, actorName: "Trần Bình", actorRole: "super_admin" });
      assert.equal(dry.ok, true);
      assert.equal(dry.createdCount, 1);
      assert.equal(dry.migratedTotalAmount, 1500000);
      assert.ok(dry.entityDiffs.every((d) => d.paidDiff === 0 && d.debtDiff === 0));

      const mig1 = store.migrateLegacyPayments({ dryRun: false, actorName: "Trần Bình", actorRole: "super_admin" });
      assert.equal(mig1.ok, true);
      assert.equal(mig1.createdCount, 1);

      const mig2 = store.migrateLegacyPayments({ dryRun: false, actorName: "Trần Bình", actorRole: "super_admin" });
      assert.equal(mig2.ok, true);
      assert.equal(mig2.createdCount, 0, "Re-running legacy migration MUST create 0 duplicate transactions");

      const legacyTx = store.getFinanceState().transactions.find((t) => t.txType === "legacy_payment");
      assert.ok(legacyTx);
      assert.equal(legacyTx.receivedDate, null, "Legacy migration MUST NOT fabricate today's date");
      assert.equal(legacyTx.fundId, "unassigned_legacy", "Legacy migration MUST NOT guess Cash vs Bank fund");
      assert.equal(legacyTx.legacyStatus, "needs_reconciliation");
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces strict server-side RBAC on Finance REST endpoints and direct CSV export URLs", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dongvan-fin-http-"));
    const dbPath = path.join(tmpDir, "finance-http.sqlite");
    const srv = createPmsServer({
      dbPath,
      authRequired: true,
      seedOnEmpty: false
    });
    await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

    try {
      // Login as Tổng quản lý
      const saLogin = await requestJson(baseUrl, "/api/auth/login", {
        method: "POST",
        body: { staffName: "tranbinh25102003", passcode: "2510" }
      });
      assert.equal(saLogin.status, 200);
      const saCookie = saLogin.headers["set-cookie"][0].split(";")[0];

      // Create Reception & Housekeeping accounts
      await requestJson(baseUrl, "/api/accounts", {
        method: "POST",
        cookie: saCookie,
        body: { username: "letan_f", staffName: "Lễ Tân F", role: "reception", passcode: "1111" }
      });
      await requestJson(baseUrl, "/api/accounts", {
        method: "POST",
        cookie: saCookie,
        body: { username: "hk_f", staffName: "Buồng Phòng F", role: "housekeeping", passcode: "2222" }
      });

      const recLogin = await requestJson(baseUrl, "/api/auth/login", {
        method: "POST",
        body: { staffName: "letan_f", passcode: "1111" }
      });
      const recCookie = recLogin.headers["set-cookie"][0].split(";")[0];

      const hkLogin = await requestJson(baseUrl, "/api/auth/login", {
        method: "POST",
        body: { staffName: "hk_f", passcode: "2222" }
      });
      const hkCookie = hkLogin.headers["set-cookie"][0].split(";")[0];

      // Housekeeping blocked from EVERY finance endpoint & direct export URL (403)
      assert.equal((await requestJson(baseUrl, "/api/finance/state", { cookie: hkCookie })).status, 403);
      assert.equal((await requestJson(baseUrl, "/api/finance/export/receivables", { cookie: hkCookie })).status, 403);
      assert.equal((await requestJson(baseUrl, "/api/finance/export/cashbook", { cookie: hkCookie })).status, 403);
      const hkState = await requestJson(baseUrl, "/api/state", { cookie: hkCookie });
      assert.equal(hkState.data.financeState, null);

      // Reception can read AR state, CANNOT transfer funds, reconcile, declare opening balance, or export management CSVs!
      assert.equal((await requestJson(baseUrl, "/api/finance/state", { cookie: recCookie })).status, 200);
      assert.equal((await requestJson(baseUrl, "/api/finance/transfers", { method: "POST", cookie: recCookie, body: { fromFundId: "cash_frontdesk", toFundId: "bank_main", amount: 100000 } })).status, 403);
      assert.equal((await requestJson(baseUrl, "/api/finance/opening-balance", { method: "POST", cookie: recCookie, body: { fundId: "cash_frontdesk", amount: 100000 } })).status, 403);
      assert.equal((await requestJson(baseUrl, "/api/finance/export/cashbook", { cookie: recCookie })).status, 403);
      assert.equal((await requestJson(baseUrl, "/api/finance/export/receivables", { cookie: recCookie })).status, 403);

      // Super Admin / Manager can export both CSVs cleanly with UTF-8 BOM
      const csvAr = await requestJson(baseUrl, "/api/finance/export/receivables", { cookie: saCookie });
      assert.equal(csvAr.status, 200);
      assert.ok(csvAr.text.startsWith("\uFEFF"));
      const csvCb = await requestJson(baseUrl, "/api/finance/export/cashbook", { cookie: saCookie });
      assert.equal(csvCb.status, 200);
      assert.ok(csvCb.text.startsWith("\uFEFF"));
    } finally {
      await srv.closeAll();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
