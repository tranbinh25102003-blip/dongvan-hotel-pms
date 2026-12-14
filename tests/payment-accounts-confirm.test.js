"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const Core = require("../pms-core.js");
const { createPmsServer } = require("../server/index.js");

async function startTempServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pms-payacct-"));
  const dbPath = path.join(tmpDir, "pms.sqlite");
  const srv = createPmsServer({ dbPath, port: 0, host: "127.0.0.1", authRequired: true });
  await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
  const addr = srv.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    srv,
    baseUrl,
    cleanup: () => {
      try { srv.server.close(); } catch {}
      try { srv.store.close(); } catch {}
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  };
}

async function api(baseUrl, method, urlPath, body, cookie) {
  const headers = { "Content-Type": "application/json" };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const setCookie = res.headers.get("set-cookie") || "";
  const data = await res.json();
  return { status: res.status, data, setCookie };
}

async function loginAs(baseUrl, username, passcode) {
  const res = await api(baseUrl, "POST", "/api/auth/login", { username, passcode });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.data)}`);
  assert.equal(res.data.ok, true);
  return res.setCookie.split(";")[0];
}

describe("Payment Accounts (TK Công ty / TK Lễ tân / Tiền mặt) & Manager Confirmation", () => {
  it("supports 2-installment split across TK Lễ tân (cọc) + TK Công ty (check-out), 100% upfront, RBAC confirmation, transfer, and backup/restore", async () => {
    const ctx = await startTempServer();
    try {
      const adminToken = await loginAs(ctx.baseUrl, "tranbinh25102003", "2510");

      // Create reception & manager accounts
      const recCreate = await api(ctx.baseUrl, "POST", "/api/accounts", {
        username: "letan_tk",
        staffName: "Lễ tân Mai",
        role: "reception",
        passcode: "1234"
      }, adminToken);
      assert.equal(recCreate.status, 201);
      assert.equal(recCreate.data.ok, true);

      const mgrCreate = await api(ctx.baseUrl, "POST", "/api/accounts", {
        username: "quanly_tk",
        staffName: "Quản lý Hùng",
        role: "manager",
        passcode: "5678"
      }, adminToken);
      assert.equal(mgrCreate.status, 201);
      assert.equal(mgrCreate.data.ok, true);

      const recToken = await loginAs(ctx.baseUrl, "letan_tk", "1234");
      const mgrToken = await loginAs(ctx.baseUrl, "quanly_tk", "5678");

      // 1. Booking A: 2-installment guest — Đợt 1 Đặt cọc 500k into TK Lễ tân (bank_reception)
      const bkARes = await api(ctx.baseUrl, "POST", "/api/bookings", {
        booking: {
          roomId: "101",
          checkin: "2026-12-10",
          checkout: "2026-12-12",
          channelKey: "zalo",
          sourceName: "Zalo",
          guestName: "Nguyễn Minh Tuấn",
          phone: "0912345678",
          guestCount: 2,
          totalAmount: 2000000,
          paidAmount: 500000,
          initialFundId: "bank_reception",
          initialPaymentMethod: "bank_transfer",
          initialPaymentStage: "deposit",
          initialPaymentNote: "Khách CK cọc vào QR lễ tân Mai"
        }
      }, recToken);
      assert.equal(bkARes.status, 200);
      assert.equal(bkARes.data.ok, true);
      const bkA = bkARes.data.booking;

      // 2. Booking B: 100% upfront payment 1.5M straight into TK Công ty (bank_main)
      const bkBRes = await api(ctx.baseUrl, "POST", "/api/bookings", {
        booking: {
          roomId: "102",
          checkin: "2026-12-10",
          checkout: "2026-12-11",
          channelKey: "booking",
          sourceName: "Booking.com",
          guestName: "Trần Thị Lan",
          phone: "0988776655",
          guestCount: 2,
          totalAmount: 1500000,
          paidAmount: 1500000,
          initialFundId: "bank_main",
          initialPaymentMethod: "bank_transfer",
          initialPaymentStage: "full",
          initialPaymentNote: "Khách CK 100% vào TK công ty"
        }
      }, recToken);
      assert.equal(bkBRes.status, 200);
      assert.equal(bkBRes.data.ok, true);
      const bkB = bkBRes.data.booking;

      // 3. Booking A — Đợt 2 Thanh toán Check-out 1.5M into TK Công ty (bank_main)
      const pay2Res = await api(ctx.baseUrl, "POST", "/api/finance/transactions", {
        txType: "customer_payment",
        entityType: "booking",
        bookingId: bkA.id,
        amount: 1500000,
        receivedDate: "2026-12-12",
        paymentMethod: "bank_transfer",
        paymentStage: "checkout",
        fundId: "bank_main",
        note: "Khách CK nốt khi check-out vào TK Công ty",
        idempotencyKey: "pay_a_checkout_01"
      }, recToken);
      assert.equal(pay2Res.status, 201);
      assert.equal(pay2Res.data.ok, true);
      assert.equal(pay2Res.data.transaction.fundId, "bank_main");
      assert.equal(pay2Res.data.transaction.paymentStage, "checkout");
      assert.equal(pay2Res.data.transaction.reconciled, false);

      // Verify computed summary on Booking A & Booking B
      const stateMgr1 = await api(ctx.baseUrl, "GET", "/api/state", undefined, mgrToken);
      assert.equal(stateMgr1.status, 200);
      const sumA1 = Core.computeBookingFinancialSummary(
        stateMgr1.data.bookings.find((b) => b.id === bkA.id),
        stateMgr1.data.bookings,
        stateMgr1.data.financeState
      );
      assert.equal(sumA1.netPaid, 2000000);
      assert.equal(sumA1.remaining, 0);
      assert.equal(sumA1.paidByFund.bank_reception, 500000);
      assert.equal(sumA1.paidByFund.bank_main, 1500000);
      assert.equal(sumA1.paidByFund.cash_frontdesk, 0);
      assert.equal(sumA1.totalPaymentTxCount, 2);
      assert.equal(sumA1.confirmedTxCount, 0);
      assert.equal(sumA1.unconfirmedTxCount, 2);
      assert.equal(sumA1.allPaymentsConfirmed, false);

      const txA1 = sumA1.allTransactions.find((t) => t.fundId === "bank_reception");
      const txA2 = sumA1.allTransactions.find((t) => t.fundId === "bank_main");
      assert.ok(txA1 && txA1.paymentStage === "deposit");
      assert.ok(txA2 && txA2.paymentStage === "checkout");

      const sumB1 = Core.computeBookingFinancialSummary(
        stateMgr1.data.bookings.find((b) => b.id === bkB.id),
        stateMgr1.data.bookings,
        stateMgr1.data.financeState
      );
      assert.equal(sumB1.paidByFund.bank_main, 1500000);
      assert.equal(sumB1.paidByFund.bank_reception, 0);
      assert.equal(sumB1.allTransactions[0].paymentStage, "full");

      // 4. RBAC Check: Reception CANNOT confirm payment received into account!
      const recConfirmAttempt = await api(ctx.baseUrl, "PATCH", `/api/finance/transactions/${txA1.id}/reconcile`, {
        reconciled: true
      }, recToken);
      assert.equal(recConfirmAttempt.status, 403);
      assert.equal(recConfirmAttempt.data.ok, false);

      // 5. Manager confirms Đợt 1 (TK Lễ tân) and Đợt 2 (TK Công ty)
      const c1 = await api(ctx.baseUrl, "PATCH", `/api/finance/transactions/${txA1.id}/reconcile`, { reconciled: true }, mgrToken);
      assert.equal(c1.status, 200);
      assert.equal(c1.data.transaction.reconciled, true);
      assert.equal(c1.data.transaction.reconciledBy, "Quản lý Hùng");

      const c2 = await api(ctx.baseUrl, "PATCH", `/api/finance/transactions/${txA2.id}/reconcile`, { reconciled: true }, mgrToken);
      assert.equal(c2.status, 200);
      assert.equal(c2.data.transaction.reconciled, true);

      const stateMgr2 = await api(ctx.baseUrl, "GET", "/api/state", undefined, mgrToken);
      const sumA2 = Core.computeBookingFinancialSummary(
        stateMgr2.data.bookings.find((b) => b.id === bkA.id),
        stateMgr2.data.bookings,
        stateMgr2.data.financeState
      );
      assert.equal(sumA2.confirmedTxCount, 2);
      assert.equal(sumA2.unconfirmedTxCount, 0);
      assert.equal(sumA2.allPaymentsConfirmed, true);

      // Cashbook balances before transfer: TK Công ty = 3.0M, TK Lễ tân = 500k, Tiền mặt = 0, Total = 3.5M
      const cbBefore = Core.computeCashbookReport(stateMgr2.data.financeState, stateMgr2.data.bookings, {});
      assert.equal(cbBefore.activeFunds.find((f) => f.id === "bank_main").closingBalance, 3000000);
      assert.equal(cbBefore.activeFunds.find((f) => f.id === "bank_reception").closingBalance, 500000);
      assert.equal(cbBefore.activeFunds.find((f) => f.id === "cash_frontdesk").closingBalance, 0);
      assert.equal(cbBefore.totalHotelCashHeld, 3500000);

      // 6. Transfer 500k from TK Lễ tân -> TK Công ty (total hotel cash MUST stay 3,500,000 đ!)
      const trfRes = await api(ctx.baseUrl, "POST", "/api/finance/transfers", {
        fromFundId: "bank_reception",
        toFundId: "bank_main",
        amount: 500000,
        receivedDate: "2026-12-12",
        note: "Lễ tân Mai nộp 500k tiền cọc về TK Công ty",
        idempotencyKey: "trf_rec_to_comp_01"
      }, mgrToken);
      assert.equal(trfRes.status, 201);
      assert.equal(trfRes.data.ok, true);

      const stateMgr3 = await api(ctx.baseUrl, "GET", "/api/state", undefined, mgrToken);
      const cbAfter = Core.computeCashbookReport(stateMgr3.data.financeState, stateMgr3.data.bookings, {});
      assert.equal(cbAfter.activeFunds.find((f) => f.id === "bank_main").closingBalance, 3500000);
      assert.equal(cbAfter.activeFunds.find((f) => f.id === "bank_reception").closingBalance, 0);
      assert.equal(cbAfter.totalHotelCashHeld, 3500000);

      // 7. Backup & Restore preserves bank_reception, paymentStage, and reconciled flags
      const expRes = await api(ctx.baseUrl, "GET", "/api/backup/export", undefined, adminToken);
      assert.equal(expRes.status, 200);
      const backupPayload = expRes.data.backup;
      const inspected = Core.inspectBackupPayload(backupPayload);
      assert.equal(inspected.ok, true);
      assert.equal(inspected.summary.finance.fundBalances.bank_main, 3500000);
      assert.equal(inspected.summary.finance.fundBalances.bank_reception, 0);

      const ctx2 = await startTempServer();
      try {
        const adminToken2 = await loginAs(ctx2.baseUrl, "tranbinh25102003", "2510");
        const impRes = await api(ctx2.baseUrl, "POST", "/api/import", {
          rawPayload: backupPayload
        }, adminToken2);
        assert.equal(impRes.status, 200);
        assert.equal(impRes.data.ok, true);

        const stRestored = await api(ctx2.baseUrl, "GET", "/api/state", undefined, adminToken2);
        const ver = Core.verifyRestoredState(inspected, stRestored.data);
        assert.equal(ver.ok, true, `Restore verification failed: ${JSON.stringify(ver.diffs)}`);
        const restoredSumA = Core.computeBookingFinancialSummary(
          stRestored.data.bookings.find((b) => b.id === bkA.id),
          stRestored.data.bookings,
          stRestored.data.financeState
        );
        assert.equal(restoredSumA.paidByFund.bank_reception, 500000);
        assert.equal(restoredSumA.paidByFund.bank_main, 1500000);
        assert.equal(restoredSumA.confirmedTxCount, 2);
      } finally {
        ctx2.cleanup();
      }
    } finally {
      ctx.cleanup();
    }
  });
});
