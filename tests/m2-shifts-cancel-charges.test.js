const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const Core = require("../pms-core.js");
const EnterpriseReport = require("../enterprise-report.js");
const { createSqliteStore } = require("../server/db.js");

function makeTempStore(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dongvan-m2-${tag}-`));
  const store = createSqliteStore(path.join(dir, "hotel.db"), { seedOnEmpty: false });
  if (typeof store.init === "function") store.init();
  return {
    store,
    cleanup() {
      try { store.close(); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

describe("Suite 20: MỐC 2 — 2A Cash Shifts, 2B Cancel & Deposit Split, 2C Line-Level Charges & PDF Parity", () => {
  it("2A: Opening 2.0M + Customer cash 1.0M - Supplier cash 300k - Transfer Cash->Bank 200k = 2.5M; Counted 2.48M => -20k short; bank transfer & post-close excluded; 2nd shift & explicit resolve verified", () => {
    const { store, cleanup } = makeTempStore("2a");
    try {
      // Seed verified opening balance 2,000,000 VND
      const ob = store.setFundOpeningBalance(
        { fundId: "cash_frontdesk", amount: 2000000, asOfDate: "2026-11-24", voucherRef: "OB-2A" },
        { actorName: "Trần Bình", actorRole: "super_admin" }
      );
      assert.equal(ob.ok, true);

      // Seed booking & supplier invoice
      const bk = store.saveBooking({
        id: "bk_2a_1", roomId: "101", checkin: "2026-11-25", checkout: "2026-11-27",
        guestName: "Khách Ca 2A", totalAmount: 3000000, paidAmount: 0
      }).booking;
      const inv = store.saveSupplierInvoice({
        supplierName: "NCC Giặt Là", voucherNo: "HD-2A", invoiceDate: "2026-11-25",
        lines: [{ costItemId: "laundry", amount: 300000 }]
      }, { actorName: "Trần Bình", actorRole: "super_admin" }).invoice;

      // Open Shift 1 (overnight start 2026-11-25T22:00:00Z -> closes after midnight!)
      const open1 = store.openCashShift(
        { fundId: "cash_frontdesk", shiftLabel: "Ca đêm 2A" },
        { actorName: "Lễ Tân A", actorUsername: "lt_a", actorRole: "reception", nowISO: "2026-11-25T15:00:00.000Z" }
      );
      assert.equal(open1.ok, true);
      assert.equal(open1.shift.openingCash, 2000000);

      // Opening a 2nd shift on same fund MUST fail (409 SHIFT_ALREADY_OPEN)
      const openDup = store.openCashShift(
        { fundId: "cash_frontdesk" },
        { actorName: "Lễ Tân B", actorUsername: "lt_b", actorRole: "reception" }
      );
      assert.equal(openDup.ok, false);
      assert.equal(openDup.code, "SHIFT_ALREADY_OPEN");

      // 1. Customer pays 1,000,000 VND cash (+1,000,000)
      assert.equal(store.recordFinanceTransaction({
        txType: "customer_payment", entityType: "booking", bookingId: bk.id,
        amount: 1000000, fundId: "cash_frontdesk", paymentMethod: "cash", receivedDate: "2026-11-25"
      }, { actorName: "Lễ Tân A", actorRole: "reception" }).ok, true);

      // 2. Customer ALSO pays 900,000 VND via bank transfer during shift (MUST NOT affect counter cash!)
      assert.equal(store.recordFinanceTransaction({
        txType: "customer_payment", entityType: "booking", bookingId: bk.id,
        amount: 900000, fundId: "bank_main", paymentMethod: "bank_transfer", receivedDate: "2026-11-25"
      }, { actorName: "Lễ Tân A", actorRole: "reception" }).ok, true);

      // 3. Supplier paid 300,000 VND cash (-300,000)
      assert.equal(store.paySupplierInvoice(inv.id, {
        amount: 300000, fundId: "cash_frontdesk", paymentMethod: "cash", receivedDate: "2026-11-25"
      }, { actorName: "Trần Bình", actorRole: "super_admin" }).ok, true);

      // 4. Transfer 200,000 VND Cash -> Bank (-200,000)
      assert.equal(store.transferBetweenFunds({
        fromFundId: "cash_frontdesk", toFundId: "bank_main", amount: 200000,
        receivedDate: "2026-11-25", reason: "Nộp tiền mặt sang ngân hàng"
      }, { actorName: "Trần Bình", actorRole: "super_admin" }).ok, true);

      // Expected cash = 2,000,000 + 1,000,000 - 300,000 - 200,000 = 2,500,000!
      // Close overnight at 2026-11-26T00:15:00Z with countedCash = 2,480,000 (-20,000 short)
      // Must reject missing explanation first!
      const closeNoReason = store.closeCashShift(open1.shift.id, {
        countedCash: 2480000
      }, { actorName: "Lễ Tân A", actorUsername: "lt_a", actorRole: "reception" });
      assert.equal(closeNoReason.ok, false);
      assert.equal(closeNoReason.code, "EXPLANATION_REQUIRED");

      const close1 = store.closeCashShift(open1.shift.id, {
        countedCash: 2480000,
        discrepancyExplanation: "Nhầm tiền thối lẻ 20.000 đ",
        discrepancyEvidence: "Bien-ban-kiem-dem-01.jpg",
        idempotencyKey: "close_2a_01"
      }, { actorName: "Lễ Tân A", actorUsername: "lt_a", actorRole: "reception", nowISO: "2026-11-26T00:15:00.000Z" });
      assert.equal(close1.ok, true);
      assert.equal(close1.shift.expectedCash, 2500000);
      assert.equal(close1.shift.countedCash, 2480000);
      assert.equal(close1.shift.discrepancy, -20000);
      assert.equal(close1.shift.discrepancyEvidence, "Bien-ban-kiem-dem-01.jpg");
      assert.equal(close1.shift.bankRefTotal, 900000);
      assert.equal(close1.shift.includedTxIds.length, 3); // 1M in, 300k out, 200k transfer

      // Double-close with new key MUST fail (409 SHIFT_ALREADY_CLOSED)
      const close2 = store.closeCashShift(open1.shift.id, {
        countedCash: 2480000, discrepancyExplanation: "Thử đóng lại", idempotencyKey: "close_2a_02"
      }, { actorName: "Lễ Tân A", actorUsername: "lt_a", actorRole: "reception" });
      assert.equal(close2.ok, false);
      assert.equal(close2.code, "SHIFT_ALREADY_CLOSED");

      // Post-close cash voucher (+500k) MUST NOT alter Shift 1 locked snapshot!
      assert.equal(store.recordFinanceTransaction({
        txType: "customer_payment", entityType: "booking", bookingId: bk.id,
        amount: 500000, fundId: "cash_frontdesk", paymentMethod: "cash", receivedDate: "2026-11-26"
      }, { actorName: "Lễ Tân B", actorRole: "reception" }).ok, true);

      const frozenSummary = Core.computeShiftLiveSummary(
        store.getFinanceState().cashShifts.find((s) => s.id === open1.shift.id),
        store.getFinanceState(),
        store.getStateForRole("super_admin").bookings
      );
      assert.equal(frozenSummary.expectedCash, 2500000, "Post-close voucher must NOT mutate locked Shift 1 expectedCash");
      assert.equal(frozenSummary.discrepancy, -20000);

      // Self-confirm blocked (403 SELF_CONFIRM_FORBIDDEN)
      const selfConf = store.confirmCashShift(open1.shift.id, { receivedCash: 2480000 }, {
        actorName: "Lễ Tân A", actorUsername: "lt_a", actorRole: "reception"
      });
      assert.equal(selfConf.ok, false);
      assert.equal(selfConf.code, "SELF_CONFIRM_FORBIDDEN");

      // Incoming Receptionist B confirms -> Shift 2 opens at 2,480,000 with 0 adjustment vouchers created automatically
      const txCountBeforeConf = store.getFinanceState().transactions.length;
      const confB = store.confirmCashShift(open1.shift.id, { receivedCash: 2480000 }, {
        actorName: "Lễ Tân B", actorUsername: "lt_b", actorRole: "reception", nowISO: "2026-11-26T00:20:00.000Z"
      });
      assert.equal(confB.ok, true);
      assert.equal(confB.nextShift.openingCash, 2480000);
      assert.equal(store.getFinanceState().transactions.length, txCountBeforeConf, "Confirming shift must create 0 synthetic vouchers");

      // Explicit manager discrepancy approval WITH createAdjustmentVoucher: true -> creates strictly 1 adjustment voucher (-20,000)
      const resolved = store.resolveCashShiftDiscrepancy(open1.shift.id, {
        resolutionNote: "Duyệt hạch toán thiếu két 20.000 đ sau kiểm tra camera",
        resolutionEvidence: "camera-clip-2611.mp4",
        createAdjustmentVoucher: true,
        idempotencyKey: "res_2a_01"
      }, { actorName: "Trần Bình", actorRole: "super_admin" });
      assert.equal(resolved.ok, true);
      assert.equal(resolved.adjustmentTx.amount, -20000);
      assert.equal(resolved.shift.discrepancyStatus, "resolved");
      assert.equal(resolved.shift.resolutionEvidence, "camera-clip-2611.mp4");
      assert.equal(resolved.shift.expectedCash, 2500000, "Original signed expectedCash stays immutable");
    } finally {
      cleanup();
    }
  });

  it("2B: Deposit 1,000,000 -> Refund 600,000 (cross-fund bank) + Retain 400,000 (split); retry = 0 extra vouchers; group single-room cancel preserves group deposit; prior-period deposit + next-period retain", () => {
    const { store, cleanup } = makeTempStore("2b");
    try {
      const bk = store.saveBooking({
        id: "bk_2b_1", roomId: "201", bookingDate: "2026-10-15", checkin: "2026-11-10", checkout: "2026-11-12",
        guestName: "Khách Hủy Cọc", totalAmount: 2000000, paidAmount: 0
      }).booking;

      // Prior-period cash deposit of 1,000,000 VND in Oct 2026
      assert.equal(store.recordFinanceTransaction({
        txType: "customer_payment", entityType: "booking", bookingId: bk.id,
        amount: 1000000, fundId: "cash_frontdesk", paymentMethod: "cash", receivedDate: "2026-10-20"
      }, { actorName: "Lễ Tân", actorRole: "reception" }).ok, true);

      // Cancel in Nov 2026: refund 600,000 via BANK (cross-fund!) + retain 400,000 with policy confirmation on 2026-11-05
      const cancelPayload = {
        depositDisposition: "split",
        refundAmount: 600000,
        retainedDepositAmount: 400000,
        fundId: "bank_main",
        receivedDate: "2026-11-05",
        recognizedDate: "2026-11-05",
        confirmRevenuePolicy: true,
        reason: "Khách hủy sát ngày — hoàn 600k chuyển khoản, giữ 400k theo chính sách",
        idempotencyKey: "cancel_2b_split_01"
      };
      const c1 = store.cancelBookingWithDeposit(bk.id, cancelPayload, { actorName: "Trần Bình", actorRole: "super_admin" });
      assert.equal(c1.ok, true);
      assert.equal(c1.booking.depositDisposition, "split");
      assert.equal(c1.booking.retainedDepositAmount, 400000);
      assert.equal(c1.transaction.txType, "customer_refund");
      assert.equal(c1.transaction.amount, 600000);
      assert.equal(c1.transaction.fundId, "bank_main");
      assert.equal(c1.cancelDepositPolicy.refundedAmount, 600000);
      assert.equal(c1.cancelDepositPolicy.retainedAmount, 400000);
      assert.equal(c1.cancelDepositPolicy.pendingAmount, 0);
      assert.equal(c1.cancelDepositPolicy.revenueRecognized, true);

      // Retry SAME idempotencyKey -> 0 extra refund vouchers!
      const cRetry = store.cancelBookingWithDeposit(bk.id, cancelPayload, { actorName: "Trần Bình", actorRole: "super_admin" });
      assert.equal(cRetry.ok, true);
      assert.equal(cRetry.idempotentHit, true);

      const fState = store.getFinanceState();
      const allBookings = store.getStateForRole("super_admin").bookings;
      const refunds = fState.transactions.filter((t) => t.txType === "customer_refund");
      assert.equal(refunds.length, 1, "Retry must NEVER create a 2nd refund voucher");

      // Cashbook check: Cash stays +1,000,000; Bank drops ONLY -600,000; Total held = 400,000
      const cb = Core.computeCashbookReport(fState, allBookings, {});
      assert.equal(cb.funds.find((f) => f.id === "cash_frontdesk").closingBalance, 1000000);
      assert.equal(cb.funds.find((f) => f.id === "bank_main").closingBalance, -600000);
      assert.equal(cb.totalHotelCashHeld, 400000);

      // Unified AR, PDF, and Enterprise Report check!
      const arNov = Core.computeReceivablesReport(allBookings, fState, { asOfDate: "2026-11-30" });
      const rowNov = arNov.rows.find((r) => r.bookingId === bk.id);
      assert.equal(rowNov.totalPayable, 400000);
      assert.equal(rowNov.netPaid, 400000);
      assert.equal(rowNov.remaining, 0);
      assert.equal(rowNov.overpaid, 0);

      const pdf = Core.buildBookingConfirmationData(c1.booking, allBookings, { financeState: fState });
      assert.equal(pdf.grandTotal, 400000);
      assert.equal(pdf.depositAmount, 400000);
      assert.equal(pdf.refundedAmount, 600000);
      assert.equal(pdf.paymentLeft, 0);

      // Period check: Oct 2026 has 0 retained deposit revenue; Nov 2026 has 400,000!
      const entOct = EnterpriseReport.hotel({ bookings: allBookings, financeState: fState, operatingCosts: store.getOperatingCosts() }, EnterpriseReport.period("2026-10", "month"));
      const entNov = EnterpriseReport.hotel({ bookings: allBookings, financeState: fState, operatingCosts: store.getOperatingCosts() }, EnterpriseReport.period("2026-11", "month"));
      assert.equal(entOct.retainedDepositRevenue, 0);
      assert.equal(entNov.retainedDepositRevenue, 400000);

      // Single-room cancel inside a 2-room group preserves group deposit!
      const g1 = store.saveBooking({ id: "bk_grp_a", roomId: "301", bookingCode: "DOAN-2B", checkin: "2026-11-20", checkout: "2026-11-22", guestName: "Đoàn 2B", totalAmount: 1500000, paidAmount: 0 }).booking;
      const g2 = store.saveBooking({ id: "bk_grp_b", roomId: "302", bookingCode: "DOAN-2B", checkin: "2026-11-20", checkout: "2026-11-22", guestName: "Đoàn 2B", totalAmount: 1500000, paidAmount: 0 }).booking;
      assert.equal(store.recordFinanceTransaction({
        txType: "customer_payment", entityType: "group", bookingId: g1.id, groupCode: "DOAN-2B",
        amount: 1000000, fundId: "cash_frontdesk", receivedDate: "2026-11-18"
      }, { actorName: "Lễ Tân", actorRole: "reception" }).ok, true);

      const cancelOne = store.cancelBookingWithDeposit(g2.id, { reason: "Đoàn giảm 1 phòng" }, { actorName: "Lễ Tân", actorRole: "reception" });
      assert.equal(cancelOne.ok, true);
      assert.equal(cancelOne.booking.depositDisposition, "transfer_to_group");
      assert.equal(cancelOne.cancelDepositPolicy.ownerType, "group");
      const grpSummary = Core.computeBookingFinancialSummary(g1, store.getStateForRole("super_admin").bookings, store.getFinanceState());
      assert.equal(grpSummary.totalPayable, 1500000); // Only g1 active!
      assert.equal(grpSummary.netPaid, 1000000); // Group deposit 100% preserved!
      assert.equal(grpSummary.remaining, 500000);
    } finally {
      cleanup();
    }
  });

  it("2C: Room 2,000,000 + Service 300,000 - Discount 100,000 = 2,200,000; Paid 500,000 => Remaining 1,700,000; revision conflict 409; cancelled service audit & next-period adjustment; PDF parity", () => {
    const { store, cleanup } = makeTempStore("2c");
    try {
      const bk = store.saveBooking({
        id: "bk_2c_1", roomId: "202", bookingDate: "2026-11-01", checkin: "2026-11-10", checkout: "2026-11-12",
        guestName: "Khách Phụ Thu 2C", totalAmount: 2000000, paidAmount: 0
      }).booking;

      // Pay 500,000 VND
      assert.equal(store.recordFinanceTransaction({
        txType: "customer_payment", entityType: "booking", bookingId: bk.id,
        amount: 500000, fundId: "cash_frontdesk", receivedDate: "2026-11-02"
      }, { actorName: "Lễ Tân", actorRole: "reception" }).ok, true);

      const freshBk = store.getStateForRole("super_admin").bookings.find((b) => b.id === bk.id);
      const revBefore = freshBk.revision;

      // Add service 300,000 + discount -100,000
      const u1 = store.updateBookingCharges(bk.id, {
        expectedRevision: revBefore,
        services: [
          { id: "sv_laundry", name: "Giặt là & Xe đưa đón", qty: 2, unitPrice: 150000, serviceDate: "2026-11-11", reason: "Khách dùng tại quầy" },
          { id: "sv_minibar", name: "Minibar nước ngọt", qty: 1, unitPrice: 80000, serviceDate: "2026-11-11" }
        ],
        adjustments: [
          { id: "adj_disc", amount: -100000, kind: "discount", effectiveDate: "2026-11-11", reason: "Giảm giá khách quen" }
        ],
        effectiveDate: "2026-11-11",
        reason: "Thêm dịch vụ & giảm giá"
      }, { actorName: "Trần Bình", actorRole: "super_admin" });
      assert.equal(u1.ok, true);
      assert.equal(u1.booking.totalAmount, 2280000); // 2.0M + 300k + 80k - 100k

      // Concurrent 2nd editor using stale revBefore MUST get 409 CONFLICT_STALE_EDIT!
      const staleEdit = store.updateBookingCharges(bk.id, {
        expectedRevision: revBefore,
        services: [],
        reason: "Sửa đồng thời cũ"
      }, { actorName: "Lễ Tân B", actorRole: "reception" });
      assert.equal(staleEdit.ok, false);
      assert.equal(staleEdit.status, 409);
      assert.equal(staleEdit.code, "CONFLICT_STALE_EDIT");

      // Cancel minibar service (80k) with audit trail -> total becomes EXACTLY 2,200,000!
      const u2 = store.updateBookingCharges(bk.id, {
        expectedRevision: u1.booking.revision,
        cancelServiceId: "sv_minibar",
        cancelReason: "Khách không sử dụng minibar",
        effectiveDate: "2026-11-11",
        reason: "Hủy dịch vụ minibar"
      }, { actorName: "Lễ Tân", actorRole: "reception" });
      assert.equal(u2.ok, true);
      assert.equal(u2.booking.totalAmount, 2200000);
      assert.equal(u2.booking.services.length, 2, "Cancelled service preserved for audit");
      assert.equal(u2.booking.services.find((s) => s.id === "sv_minibar").status, "cancelled");

      // Reconcile AR, booking summary, and Guest Confirmation PDF -> ALL show 2,200,000 / 500,000 / 1,700,000 (0 đ diff)!
      const allBks = store.getStateForRole("super_admin").bookings;
      const fin = store.getFinanceState();
      const summary = Core.computeBookingFinancialSummary(u2.booking, allBks, fin);
      assert.equal(summary.roomAmount, 2000000);
      assert.equal(summary.servicesTotal, 300000);
      assert.equal(summary.adjustmentsTotal, -100000);
      assert.equal(summary.totalPayable, 2200000);
      assert.equal(summary.netPaid, 500000);
      assert.equal(summary.remaining, 1700000);

      const pdf = Core.buildBookingConfirmationData(u2.booking, allBks, { financeState: fin });
      assert.equal(pdf.grandTotal, 2200000);
      assert.equal(pdf.depositAmount, 500000);
      assert.equal(pdf.paymentLeft, 1700000);
      assert.equal(pdf.servicesNetTotal, 300000);
      assert.equal(pdf.adjustmentsNetTotal, -100000);

      // Next-period adjustment (-50,000 effective 2026-12-02) does NOT retroactively alter 2026-11-30 AR!
      const u3 = store.updateBookingCharges(bk.id, {
        expectedRevision: u2.booking.revision,
        adjustments: [
          ...u2.booking.adjustments,
          { id: "adj_next_period", amount: -50000, kind: "discount", effectiveDate: "2026-12-02", reason: "Chiết khấu kỳ sau T12" }
        ],
        effectiveDate: "2026-12-02",
        reason: "Điều chỉnh kỳ sau T12"
      }, { actorName: "Trần Bình", actorRole: "super_admin" });
      assert.equal(u3.ok, true);
      assert.equal(u3.booking.totalAmount, 2150000);

      const allBks3 = store.getStateForRole("super_admin").bookings;
      const arNov30 = Core.computeReceivablesReport(allBks3, fin, { asOfDate: "2026-11-30" }).rows.find((r) => r.bookingId === bk.id);
      const arDec05 = Core.computeReceivablesReport(allBks3, fin, { asOfDate: "2026-12-05" }).rows.find((r) => r.bookingId === bk.id);
      assert.equal(arNov30.totalPayable, 2200000, "Nov 30 period MUST NOT be altered by Dec 2 adjustment");
      assert.equal(arNov30.remaining, 1700000);
      assert.equal(arDec05.totalPayable, 2150000);
      assert.equal(arDec05.remaining, 1650000);
    } finally {
      cleanup();
    }
  });
});
