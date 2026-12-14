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

function makeTempDb(prefix = "pms-shifts-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, "hotel-pms.sqlite");
  return {
    dir,
    dbPath,
    cleanup() {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  };
}

function httpJson(port, method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: urlPath,
      method,
      headers: {
        ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("Front Desk Cash Shift Handover (v1.8.0) — Acceptance S1–S5", () => {
  it("S1 & S2: Morning shift math (2.0M + 3.0M cash - 200k refund - 500k supplier = 4.3M; 1.2M bank excluded), shortage -50k handover & next shift open with zero fake vouchers and zero AR/AP/revenue drift", () => {
    const tmp = makeTempDb("pms-s1s2-");
    const store = createSqliteStore(tmp.dbPath, { seedOnEmpty: false });
    try {
      // Unestablished opening basis BEFORE setting opening balance
      const basisBefore = Core.getShiftOpeningBasis(store.getFinanceState(), "cash_frontdesk");
      assert.equal(basisBefore.established, false);
      assert.equal(basisBefore.openingBasisType, "unestablished");
      assert.match(basisBefore.openingBasisRef, /Chưa xác lập số đầu ca/);

      // Manager verifies 2.000.000 đ opening cash balance at counter
      const ob = store.setFundOpeningBalance({
        fundId: "cash_frontdesk",
        asOfDate: "2026-11-25",
        amount: 2000000,
        voucherRef: "BBKK-SANG-2511",
        note: "Số dư đầu ca sáng đã kiểm đếm"
      }, { actorName: "Trần Bình", actorRole: "super_admin" });
      assert.equal(ob.ok, true);

      // Prepare two bookings (no initial deposit) & one supplier invoice
      const bCash = store.saveBooking({
        roomId: "101", checkin: "2026-11-25", checkout: "2026-11-27",
        guestName: "Khách Tiền Mặt S1", phone: "0901000001", totalAmount: 3500000, paidAmount: 0
      }, { actorName: "Lễ tân Ca Sáng", actorRole: "reception" });
      assert.equal(bCash.ok, true);

      const bBank = store.saveBooking({
        roomId: "102", checkin: "2026-11-25", checkout: "2026-11-27",
        guestName: "Khách Chuyển Khoản S1", phone: "0901000002", totalAmount: 2000000, paidAmount: 0
      }, { actorName: "Lễ tân Ca Sáng", actorRole: "reception" });
      assert.equal(bBank.ok, true);

      const invRes = store.saveSupplierInvoice({
        supplierName: "Giặt là Đồng Văn",
        voucherNo: "HD-GL-2511",
        invoiceDate: "2026-11-25",
        accountingMonth: "2026-11",
        dueDate: "2026-11-30",
        lines: [{ costItemId: "cost_laundry", description: "Giặt chăn ga", amount: 800000 }]
      }, { actorName: "Trần Bình", actorRole: "super_admin" });
      assert.equal(invRes.ok, true);

      const txCountBeforeOpen = store.getFinanceState().transactions.length;

      // Receptionist A opens morning shift (should inherit 2.000.000 đ opening basis & create ZERO finance_transactions)
      const open1 = store.openCashShift({
        fundId: "cash_frontdesk",
        shiftLabel: "Ca sáng (06:00-14:00)"
      }, {
        actorName: "Nguyễn Lan",
        actorUsername: "letan_a",
        actorRole: "reception",
        nowISO: "2026-11-25T08:00:00+07:00"
      });
      assert.equal(open1.ok, true);
      assert.equal(open1.shift.openingCash, 2000000);
      assert.equal(open1.shift.openingBasisType, "opening_balance");
      assert.equal(store.getFinanceState().transactions.length, txCountBeforeOpen, "Opening shift MUST create 0 vouchers");

      // S1 Transactions during shift:
      // 1) Cash customer payment +3.000.000 đ
      const payCash = store.recordFinanceTransaction({
        txType: "customer_payment",
        bookingId: bCash.booking.id,
        amount: 3000000,
        paymentMethod: "cash",
        fundId: "cash_frontdesk",
        receivedDate: "2026-11-25",
        note: "Thu tiền mặt khách P.101"
      }, { actorName: "Nguyễn Lan", actorUsername: "letan_a", actorRole: "reception", nowISO: "2026-11-25T09:00:00+07:00" });
      assert.equal(payCash.ok, true);

      // 2) Bank transfer customer payment +1.200.000 đ (MUST go to Bank only, NOT counter cash!)
      const payBank = store.recordFinanceTransaction({
        txType: "customer_payment",
        bookingId: bBank.booking.id,
        amount: 1200000,
        paymentMethod: "bank_transfer",
        fundId: "bank_main",
        receivedDate: "2026-11-25",
        note: "Khách P.102 chuyển khoản ngân hàng"
      }, { actorName: "Nguyễn Lan", actorUsername: "letan_a", actorRole: "reception", nowISO: "2026-11-25T09:30:00+07:00" });
      assert.equal(payBank.ok, true);

      // 3) Cash customer refund -200.000 đ (approved by Manager)
      const refCash = store.recordFinanceTransaction({
        txType: "customer_refund",
        bookingId: bCash.booking.id,
        amount: 200000,
        paymentMethod: "cash",
        fundId: "cash_frontdesk",
        receivedDate: "2026-11-25",
        reason: "Khách rút ngắn dịch vụ, hoàn lại 200k tiền mặt"
      }, { actorName: "Trần Bình", actorRole: "super_admin", nowISO: "2026-11-25T10:15:00+07:00" });
      assert.equal(refCash.ok, true);

      // 4) Cash supplier payment -500.000 đ
      const paySup = store.paySupplierInvoice(invRes.invoice.id, {
        amount: 500000,
        fundId: "cash_frontdesk",
        paymentMethod: "cash",
        receivedDate: "2026-11-25",
        note: "Trả trước 500k tiền mặt cho Giặt là"
      }, { actorName: "Trần Bình", actorRole: "super_admin", nowISO: "2026-11-25T11:00:00+07:00" });
      assert.equal(paySup.ok, true);

      // Verify Receptionist A sees the exact live cash calculation (4.300.000 đ) AND bank reference (1.200.000 đ)
      const recFinance = store.getFinanceStateForRole("reception", { username: "letan_a", staffName: "Nguyễn Lan" });
      const liveSummary = Core.computeShiftLiveSummary(open1.shift, recFinance, store.getState().bookings);
      assert.equal(liveSummary.openingCash, 2000000);
      assert.equal(liveSummary.cashInTotal, 3000000);
      assert.equal(liveSummary.cashOutTotal, 700000); // 200k refund + 500k supplier
      assert.equal(liveSummary.expectedCash, 4300000, "S1 expected cash MUST be 4.300.000 đ");
      assert.equal(liveSummary.bankRefTotal, 1200000, "S1 bank transfer reference MUST be 1.200.000 đ");
      assert.equal(liveSummary.cashTransactions.length, 3);
      assert.equal(liveSummary.bankRefTransactions.length, 1);

      // Verify Bank fund balance in Cashbook has +1.200.000 đ
      const cbBeforeClose = Core.computeCashbookReport(store.getFinanceState(), store.getState().bookings, { fromDate: "2026-11-25", toDate: "2026-11-25" });
      assert.equal(cbBeforeClose.activeFunds.find((f) => f.id === "bank_main").closingBalance, 1200000);
      assert.equal(cbBeforeClose.activeFunds.find((f) => f.id === "cash_frontdesk").closingBalance, 4300000);

      // Capture baseline AR, AP, Revenue, and tx count BEFORE close & confirm
      const arBefore = Core.computeReceivablesReport(store.getState().bookings, store.getFinanceState(), { asOfDate: "2026-11-25" });
      const apBefore = Core.computeSupplierPayablesReport(store.getFinanceState(), store.getOperatingCosts(), { asOfDate: "2026-11-25" });
      const txCountBeforeClose = store.getFinanceState().transactions.length;

      // S2: Outgoing Receptionist A counts 4.250.000 đ -> Thiếu 50.000 đ!
      // Missing explanation MUST be blocked (400 EXPLANATION_REQUIRED)
      const badClose = store.closeCashShift(open1.shift.id, {
        countedCash: 4250000,
        expectedTxCount: liveSummary.txCount,
        expectedLastTxId: liveSummary.lastTxId,
        expectedCash: liveSummary.expectedCash
      }, { actorName: "Nguyễn Lan", actorUsername: "letan_a", actorRole: "reception", nowISO: "2026-11-25T14:00:00+07:00" });
      assert.equal(badClose.ok, false);
      assert.equal(badClose.code, "EXPLANATION_REQUIRED");

      // Submit close with explanation -> succeeds with discrepancy = -50.000 đ, status = pending_handover
      const close1 = store.closeCashShift(open1.shift.id, {
        countedCash: 4250000,
        discrepancyExplanation: "Nghi nhầm tiền thừa khách trả phòng sáng",
        targetIncomingStaffName: "Phạm Minh",
        expectedTxCount: liveSummary.txCount,
        expectedLastTxId: liveSummary.lastTxId,
        expectedCash: liveSummary.expectedCash,
        knownTxIds: liveSummary.cashTransactions.map((t) => t.id)
      }, { actorName: "Nguyễn Lan", actorUsername: "letan_a", actorRole: "reception", nowISO: "2026-11-25T14:00:00+07:00" });
      assert.equal(close1.ok, true);
      assert.equal(close1.shift.status, "pending_handover");
      assert.equal(close1.shift.expectedCash, 4300000);
      assert.equal(close1.shift.countedCash, 4250000);
      assert.equal(close1.shift.discrepancy, -50000);
      assert.equal(close1.shift.discrepancyStatus, "pending_review");
      assert.equal(store.getFinanceState().transactions.length, txCountBeforeClose, "Closing shift MUST NOT create any voucher");

      // Self-confirm by Receptionist A MUST be rejected (403 SELF_CONFIRM_FORBIDDEN)
      const selfConfirm = store.confirmCashShift(open1.shift.id, {
        receivedCash: 4250000
      }, { actorName: "Nguyễn Lan", actorUsername: "letan_a", actorRole: "reception" });
      assert.equal(selfConfirm.ok, false);
      assert.equal(selfConfirm.code, "SELF_CONFIRM_FORBIDDEN");

      // Incoming Receptionist B confirms receiving 4.250.000 đ -> opens Shift 2 with openingCash = 4.250.000 đ!
      const confirm1 = store.confirmCashShift(open1.shift.id, {
        receivedCash: 4250000,
        confirmNote: "Đã đếm lại đúng 4.250.000đ tiền mặt tại két",
        nextShiftLabel: "Ca chiều (14:00-22:00)"
      }, { actorName: "Phạm Minh", actorUsername: "letan_b", actorRole: "reception", nowISO: "2026-11-25T14:05:00+07:00" });
      assert.equal(confirm1.ok, true);
      assert.equal(confirm1.shift.status, "confirmed");
      assert.equal(confirm1.shift.receivedCash, 4250000);
      assert.equal(confirm1.shift.discrepancy, -50000, "Prior shift discrepancy MUST remain -50.000 đ");
      assert.equal(confirm1.shift.discrepancyStatus, "pending_review", "Confirming receipt MUST NOT clear discrepancy");
      assert.ok(confirm1.nextShift, "Next shift MUST auto-open");
      assert.equal(confirm1.nextShift.openingCash, 4250000, "Next shift openingCash MUST equal receivedCash (4.250.000 đ)");
      assert.equal(confirm1.nextShift.openingBasisType, "previous_shift");
      assert.equal(confirm1.nextShift.previousShiftId, open1.shift.id);

      // Verify ZERO fake vouchers and ZERO drift in AR, AP, Revenue!
      assert.equal(store.getFinanceState().transactions.length, txCountBeforeClose, "Confirming handover MUST NOT create any voucher");
      const arAfter = Core.computeReceivablesReport(store.getState().bookings, store.getFinanceState(), { asOfDate: "2026-11-25" });
      const apAfter = Core.computeSupplierPayablesReport(store.getFinanceState(), store.getOperatingCosts(), { asOfDate: "2026-11-25" });
      assert.equal(arAfter.totalPayable - arBefore.totalPayable, 0, "Revenue/TotalPayable diff MUST be 0 đ");
      assert.equal(arAfter.totalNetPaid - arBefore.totalNetPaid, 0, "NetPaid diff MUST be 0 đ");
      assert.equal(arAfter.totalRemaining - arBefore.totalRemaining, 0, "Customer AR diff MUST be 0 đ");
      assert.equal(apAfter.totalRemaining - apBefore.totalRemaining, 0, "Supplier AP diff MUST be 0 đ");

      // Manager sees Shift 1 pinned in unresolved discrepancies list
      const mgrReport = Core.computeShiftsReport(store.getFinanceState(), store.getState().bookings, {});
      assert.equal(mgrReport.pendingDiscrepancyCount, 1);
      assert.equal(mgrReport.rows[0].id, open1.shift.id, "Unresolved discrepancy shift MUST be pinned to top for Manager");

      // Manager resolves Shift 1 discrepancy WITH a balance_adjustment (-50k):
      // 1) Original signed numbers on Shift 1 MUST remain untouched (expected 4.3M, counted 4.25M, diff -50k, received 4.25M)
      // 2) Active Shift 2 (which already started at physical 4.25M) MUST NOT double-subtract the -50k post-close adjustment!
      const resolveRes = store.resolveCashShiftDiscrepancy(open1.shift.id, {
        resolutionNote: "Xác nhận thiếu 50k ca sáng, lập phiếu điều chỉnh sổ quỹ",
        createAdjustment: true
      }, { actorName: "Trần Bình", actorRole: "super_admin", nowISO: "2026-11-25T15:00:00+07:00" });
      assert.equal(resolveRes.ok, true);
      assert.equal(resolveRes.shift.expectedCash, 4300000);
      assert.equal(resolveRes.shift.countedCash, 4250000);
      assert.equal(resolveRes.shift.discrepancy, -50000);
      assert.equal(resolveRes.shift.receivedCash, 4250000);
      assert.equal(resolveRes.shift.discrepancyStatus, "resolved");
      assert.equal(resolveRes.shift.adjustmentHistory.length, 1);
      assert.equal(resolveRes.adjustmentTx.amount, -50000);

      // Check Shift 2 expectedCash is STILL 4.250.000 đ (NOT 4.200.000 đ!)
      const shift2Summary = Core.computeShiftLiveSummary(confirm1.nextShift, store.getFinanceState(), store.getState().bookings);
      assert.equal(shift2Summary.expectedCash, 4250000, "Post-close adjustment for Shift 1 MUST NOT distort Shift 2 drawer");

      // Check Cashbook cash_frontdesk closing balance now equals physical 4.250.000 đ!
      const cbAfterAdj = Core.computeCashbookReport(store.getFinanceState(), store.getState().bookings, { fromDate: "2026-11-25", toDate: "2026-11-25" });
      assert.equal(cbAfterAdj.activeFunds.find((f) => f.id === "cash_frontdesk").closingBalance, 4250000);
    } finally {
      store.close();
      tmp.cleanup();
    }
  });

  it("S3: Overnight shift (22:00 -> 06:00 next day in Asia/Ho_Chi_Minh) produces 1 handover minute containing pre-midnight and post-midnight vouchers with 0 omission & 0 duplication", () => {
    const tmp = makeTempDb("pms-s3-");
    const store = createSqliteStore(tmp.dbPath, { seedOnEmpty: false });
    try {
      store.setFundOpeningBalance({ fundId: "cash_frontdesk", asOfDate: "2026-11-25", amount: 1000000 }, { actorName: "Quản lý", actorRole: "manager" });
      const bk = store.saveBooking({
        roomId: "104", checkin: "2026-11-25", checkout: "2026-11-27",
        guestName: "Khách Ca Đêm", totalAmount: 2000000, paidAmount: 0
      }, { actorName: "Lễ tân Đêm", actorRole: "reception" });

      const openNight = store.openCashShift({ shiftLabel: "Ca đêm (22:00-06:00)" }, {
        actorName: "Lễ tân Đêm",
        actorUsername: "letan_dem",
        actorRole: "reception",
        nowISO: "2026-11-25T22:00:00+07:00"
      });
      assert.equal(openNight.ok, true);

      // Pre-midnight voucher (23:30 VN)
      const txPre = store.recordFinanceTransaction({
        txType: "customer_payment", bookingId: bk.booking.id, amount: 600000,
        paymentMethod: "cash", fundId: "cash_frontdesk", receivedDate: "2026-11-25"
      }, { actorName: "Lễ tân Đêm", actorRole: "reception", nowISO: "2026-11-25T23:30:00+07:00" });
      assert.equal(txPre.ok, true);

      // Post-midnight voucher (01:15 next day VN)
      const txPost = store.recordFinanceTransaction({
        txType: "customer_payment", bookingId: bk.booking.id, amount: 400000,
        paymentMethod: "cash", fundId: "cash_frontdesk", receivedDate: "2026-11-26"
      }, { actorName: "Lễ tân Đêm", actorRole: "reception", nowISO: "2026-11-26T01:15:00+07:00" });
      assert.equal(txPost.ok, true);

      const live = Core.computeShiftLiveSummary(openNight.shift, store.getFinanceState(), store.getState().bookings);
      assert.equal(live.cashTransactions.length, 2);
      assert.equal(live.expectedCash, 2000000); // 1M + 600k + 400k

      const closeNight = store.closeCashShift(openNight.shift.id, {
        countedCash: 2000000,
        expectedTxCount: live.txCount,
        expectedLastTxId: live.lastTxId,
        expectedCash: live.expectedCash
      }, { actorName: "Lễ tân Đêm", actorUsername: "letan_dem", actorRole: "reception", nowISO: "2026-11-26T06:00:00+07:00" });
      assert.equal(closeNight.ok, true);
      assert.equal(closeNight.liveSummary.isOvernight, true);
      assert.equal(closeNight.shift.includedTxIds.length, 2);
      assert.ok(closeNight.shift.includedTxIds.includes(txPre.transaction.id));
      assert.ok(closeNight.shift.includedTxIds.includes(txPost.transaction.id));
      assert.equal(store.getFinanceState().cashShifts.length, 1, "Overnight shift MUST remain 1 handover record");

      // Next morning shift confirms & MUST NOT double-count txPre or txPost!
      const confirmNight = store.confirmCashShift(openNight.shift.id, { receivedCash: 2000000 }, {
        actorName: "Lễ tân Sáng", actorUsername: "letan_sang", actorRole: "reception", nowISO: "2026-11-26T06:05:00+07:00"
      });
      assert.equal(confirmNight.ok, true);
      const nextMorningLive = Core.computeShiftLiveSummary(confirmNight.nextShift, store.getFinanceState(), store.getState().bookings);
      assert.equal(nextMorningLive.cashTransactions.length, 0, "Next shift MUST NOT double-count overnight shift vouchers");
      assert.equal(nextMorningLive.expectedCash, 2000000);
    } finally {
      store.close();
      tmp.cleanup();
    }
  });

  it("S4 & S5: Mid-count 409 STALE_SHIFT_TRANSACTIONS, concurrent close 409 SHIFT_ALREADY_CLOSED, idempotent replay, unassigned legacy 432.331đ excluded, and strict HTTP RBAC (403 for Housekeeping & Reception admin endpoints)", async () => {
    const tmp = makeTempDb("pms-s4s5-");
    const srv = createPmsServer({
      dbPath: tmp.dbPath,
      authRequired: true,
      seedOnEmpty: false
    });
    await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
    const port = srv.server.address().port;
    try {
      // Login Super Admin
      const saLogin = await httpJson(port, "POST", "/api/auth/login", { staffName: "tranbinh25102003", passcode: "2510" });
      assert.equal(saLogin.status, 200);
      const saCookie = saLogin.headers["set-cookie"][0].split(";")[0];

      // Create Reception A, Reception B, and Housekeeping accounts
      const r1 = await httpJson(port, "POST", "/api/accounts", { username: "lt_ca1", staffName: "Lễ tân Ca 1", role: "reception", passcode: "1111" }, { Cookie: saCookie });
      assert.equal(r1.status, 201);
      const r2 = await httpJson(port, "POST", "/api/accounts", { username: "lt_ca2", staffName: "Lễ tân Ca 2", role: "reception", passcode: "2222" }, { Cookie: saCookie });
      assert.equal(r2.status, 201);
      const hk = await httpJson(port, "POST", "/api/accounts", { username: "bp_1", staffName: "Buồng phòng 1", role: "housekeeping", passcode: "3333" }, { Cookie: saCookie });
      assert.equal(hk.status, 201);

      const lt1Cookie = (await httpJson(port, "POST", "/api/auth/login", { staffName: "lt_ca1", passcode: "1111" })).headers["set-cookie"][0].split(";")[0];
      const lt2Cookie = (await httpJson(port, "POST", "/api/auth/login", { staffName: "lt_ca2", passcode: "2222" })).headers["set-cookie"][0].split(";")[0];
      const hkCookie = (await httpJson(port, "POST", "/api/auth/login", { staffName: "bp_1", passcode: "3333" })).headers["set-cookie"][0].split(";")[0];

      // Housekeeping MUST get 403 on ALL shift endpoints and null financeState on /api/state!
      const hkState = await httpJson(port, "GET", "/api/state", null, { Cookie: hkCookie });
      assert.equal(hkState.json.financeState, null);
      assert.equal((await httpJson(port, "POST", "/api/finance/shifts/open", {}, { Cookie: hkCookie })).status, 403);
      assert.equal((await httpJson(port, "GET", "/api/finance/shifts/by-idempotency/abc", null, { Cookie: hkCookie })).status, 403);
      assert.equal((await httpJson(port, "GET", "/api/finance/export/shifts", null, { Cookie: hkCookie })).status, 403);

      // Reception MUST get 403 on Manager-only export & resolve!
      assert.equal((await httpJson(port, "GET", "/api/finance/export/shifts", null, { Cookie: lt1Cookie })).status, 403);

      // Seed unassigned legacy booking with paidAmount = 432.331 đ via restoreFromImport -> migrateLegacyPayments
      const legacyImport = await httpJson(port, "POST", "/api/import", {
        bookings: [{
          id: "bk_leg_432331", roomId: "106", checkin: "2026-11-20", checkout: "2026-11-22",
          guestName: "Khách Đơn Cũ 432k", totalAmount: 1000000, paidAmount: 432331
        }]
      }, { Cookie: saCookie });
      assert.equal(legacyImport.status, 200);
      const mig = await httpJson(port, "POST", "/api/finance/migrate-legacy", { dryRun: false }, { Cookie: saCookie });
      assert.equal(mig.status, 200);
      assert.equal(mig.json.migratedTotalAmount, 432331);

      // Set opening balance 1.000.000 đ & open shift
      await httpJson(port, "POST", "/api/finance/opening-balance", { fundId: "cash_frontdesk", asOfDate: "2026-11-25", amount: 1000000 }, { Cookie: saCookie });
      const openRes = await httpJson(port, "POST", "/api/finance/shifts/open", { shiftLabel: "Ca test S4" }, { Cookie: lt1Cookie });
      assert.equal(openRes.status, 201);
      const shiftId = openRes.json.shift.id;

      // Verify unassigned legacy 432.331 đ is EXCLUDED from shift cash!
      const stateAfterOpen = await httpJson(port, "GET", "/api/state", null, { Cookie: lt1Cookie });
      const live0 = Core.computeShiftLiveSummary(openRes.json.shift, stateAfterOpen.json.financeState, stateAfterOpen.json.bookings);
      assert.equal(live0.expectedCash, 1000000, "Unassigned legacy 432.331 đ MUST NOT enter shift cash");
      assert.equal(live0.cashTransactions.length, 0);

      // Create active booking & add a cash receipt MID-COUNT while Receptionist has old watermark (txCount=0, expectedCash=1000000)
      const bkNew = await httpJson(port, "POST", "/api/bookings", {
        roomId: "107", checkin: "2026-11-25", checkout: "2026-11-26",
        guestName: "Khách Đột Xuất Giữa Lúc Đếm", totalAmount: 700000, paidAmount: 0
      }, { Cookie: lt1Cookie });
      assert.ok(bkNew.status === 200 || bkNew.status === 201);

      const midPay = await httpJson(port, "POST", "/api/finance/transactions", {
        txType: "customer_payment", bookingId: bkNew.json.booking.id, amount: 500000,
        paymentMethod: "cash", fundId: "cash_frontdesk", receivedDate: "2026-11-25"
      }, { Cookie: lt2Cookie });
      assert.ok(midPay.status === 200 || midPay.status === 201);

      // S4-a: Submitting close with stale watermark MUST return 409 STALE_SHIFT_TRANSACTIONS with new voucher & updated expectedCash = 1.500.000 đ!
      const staleClose = await httpJson(port, "POST", `/api/finance/shifts/${shiftId}/close`, {
        countedCash: 1000000,
        expectedTxCount: 0,
        expectedLastTxId: "",
        expectedCash: 1000000,
        knownTxIds: [],
        idempotencyKey: "close_stale_attempt"
      }, { Cookie: lt1Cookie });
      assert.equal(staleClose.status, 409);
      assert.equal(staleClose.json.code, "STALE_SHIFT_TRANSACTIONS");
      assert.equal(staleClose.json.liveExpectedCash, 1500000);
      assert.equal(staleClose.json.newTransactions.length, 1);
      assert.equal(staleClose.json.newTransactions[0].voucherCode, midPay.json.transaction.voucherCode);

      // S4-b: Two devices clicking Close concurrently with fresh watermark -> strictly 1 succeeds (200), 2nd gets 409 SHIFT_ALREADY_CLOSED!
      const [cDev1, cDev2] = await Promise.all([
        httpJson(port, "POST", `/api/finance/shifts/${shiftId}/close`, {
          countedCash: 1500000,
          expectedTxCount: 1,
          expectedLastTxId: midPay.json.transaction.id,
          expectedCash: 1500000,
          idempotencyKey: "close_dev1_key"
        }, { Cookie: lt1Cookie }),
        httpJson(port, "POST", `/api/finance/shifts/${shiftId}/close`, {
          countedCash: 1500000,
          expectedTxCount: 1,
          expectedLastTxId: midPay.json.transaction.id,
          expectedCash: 1500000,
          idempotencyKey: "close_dev2_key"
        }, { Cookie: lt1Cookie })
      ]);
      const statuses = [cDev1.status, cDev2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409], "Concurrent close MUST yield strictly one 200 and one 409");
      const winnerKey = cDev1.status === 200 ? "close_dev1_key" : "close_dev2_key";
      const loser = cDev1.status === 409 ? cDev1 : cDev2;
      assert.equal(loser.json.code, "SHIFT_ALREADY_CLOSED");

      // S4-c: Network drop recovery -> lookup by idempotencyKey finds the committed shift & replaying same key returns idempotentReplay with 0 duplicates!
      const lookup = await httpJson(port, "GET", `/api/finance/shifts/by-idempotency/${winnerKey}`, null, { Cookie: lt1Cookie });
      assert.equal(lookup.status, 200);
      assert.equal(lookup.json.found, true);
      assert.equal(lookup.json.shift.id, shiftId);

      const replay = await httpJson(port, "POST", `/api/finance/shifts/${shiftId}/close`, {
        countedCash: 1500000,
        idempotencyKey: winnerKey
      }, { Cookie: lt1Cookie });
      assert.equal(replay.status, 200);
      assert.equal(replay.json.idempotentReplay, true);

      // Reception MUST get 403 on Manager-only /resolve
      const recResolve = await httpJson(port, "POST", `/api/finance/shifts/${shiftId}/resolve`, { resolutionNote: "hack" }, { Cookie: lt1Cookie });
      assert.equal(recResolve.status, 403);

      // Manager CAN export shifts CSV (200 text/csv)
      const csvRes = await httpJson(port, "GET", "/api/finance/export/shifts", null, { Cookie: saCookie });
      assert.equal(csvRes.status, 200);
      assert.match(csvRes.headers["content-type"], /text\/csv/);
      assert.match(csvRes.text, /Mã ca/);
    } finally {
      await new Promise((resolve) => srv.server.close(resolve));
      if (srv.store && typeof srv.store.close === "function") srv.store.close();
      tmp.cleanup();
    }
  });
});
