"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const Core = require("../pms-core");
const { createSqliteStore } = require("../server/db");
const { createPmsServer } = require("../server/index");

function makeTempDbPath(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pms-fin2-${tag}-`));
  return { dir, dbPath: path.join(dir, "hotel.db") };
}

function cleanupTemp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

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

describe("16. Phase 2 Finance — 3+1 Reconciliation Points & Supplier Invoices / Payables", () => {
  it("P2-1: Legacy paid source split + opening-included verification never double-adds fund", () => {
    const { dir, dbPath } = makeTempDbPath("legacy-opening");
    try {
      const db = createSqliteStore(dbPath, { seedOnEmpty: false });
      const bkRes = db.saveBooking({
        roomId: "101",
        guestName: "Khách cũ 101",
        checkin: "2026-10-20",
        checkout: "2026-10-22",
        totalAmount: 2000000,
        paidAmount: 1500000,
        bookingDate: "2026-10-15"
      }, { skipInitialLedger: true, actorName: "Hệ thống cũ" });
      assert.equal(bkRes.ok, true);

      // Declare Opening Balance for Cash = 5,000,000 (which already contains the 1,500,000 legacy cash!)
      const obRes = db.setFundOpeningBalance({
        fundId: "cash_frontdesk",
        asOfDate: "2026-11-01",
        amount: 5000000,
        voucherRef: "BBKK-01/11",
        note: "Kiểm kê đầu tháng 11 (đã gồm tiền đơn cũ T10)"
      }, { actorName: "Trần Bình" });
      assert.equal(obRes.ok, true);

      // Migrate legacy payment
      const mig = db.migrateLegacyPayments({ dryRun: false, actorName: "Trần Bình", actorRole: "super_admin" });
      assert.equal(mig.ok, true);
      assert.equal(mig.createdCount, 1);
      const legTx = db.getFinanceState().transactions.find((t) => t.txType === "legacy_payment");
      assert.ok(legTx);
      const legTxId = legTx.id;

      // Before verification: AR separates confirmed (0) vs unassigned legacy (1.5M)
      let ar = Core.computeReceivablesReport(db.getState().bookings, db.getFinanceState(), { asOfDate: "2026-11-10" });
      assert.equal(ar.totalNetPaid, 1500000);
      assert.equal(ar.totalConfirmedFundNetPaid, 0);
      assert.equal(ar.totalOpeningIncludedLegacyPaid, 0);
      assert.equal(ar.totalUnassignedLegacyPaid, 1500000);
      assert.equal(ar.totalRemaining, 500000);

      // Reject missing evidence
      const badVerify = db.reconcileFinanceTransaction(legTxId, {
        reconciled: true,
        legacyResolution: "included_in_opening",
        reconcileEvidence: ""
      }, { actorName: "Trần Bình" });
      assert.equal(badVerify.ok, false);
      assert.equal(badVerify.status, 400);

      // Verify as "Đã nằm trong số dư đầu kỳ" with evidence
      const okVerify = db.reconcileFinanceTransaction(legTxId, {
        reconciled: true,
        legacyResolution: "included_in_opening",
        reconcileEvidence: "BBKK-01/11 (tiền mặt đã nằm trong số dư đầu kỳ 5.000.000đ)"
      }, { actorName: "Trần Bình" });
      assert.equal(okVerify.ok, true);
      assert.equal(okVerify.transaction.legacyStatus, "reconciled_in_opening");

      // Check Cashbook: suspended legacy cleared, Cash fund strictly stays 5,000,000 (NOT 6,500,000!)
      const cb = Core.computeCashbookReport(db.getFinanceState(), db.getState().bookings, {});
      const cashFund = cb.activeFunds.find((f) => f.id === "cash_frontdesk");
      assert.equal(cb.legacyUnreconciled.length, 0);
      assert.equal(cb.resolvedOpeningLegacy.length, 1);
      assert.equal(cashFund.closingBalance, 5000000, "Cash balance MUST NOT double-count opening-included legacy receipt");

      // Check AR after verification: totalNetPaid preserved, openingIncluded = 1.5M, unassigned = 0
      ar = Core.computeReceivablesReport(db.getState().bookings, db.getFinanceState(), { asOfDate: "2026-11-10" });
      assert.equal(ar.totalNetPaid, 1500000);
      assert.equal(ar.totalConfirmedFundNetPaid, 0);
      assert.equal(ar.totalOpeningIncludedLegacyPaid, 1500000);
      assert.equal(ar.totalUnassignedLegacyPaid, 0);
      assert.equal(ar.legacyCount, 0);

      db.close();
    } finally {
      cleanupTemp(dir);
    }
  });

  it("P2-2: Strict fund reconciliation status (never Đã đối chiếu without real check)", () => {
    const { dir, dbPath } = makeTempDbPath("strict-rec");
    try {
      const db = createSqliteStore(dbPath, { seedOnEmpty: false });
      db.setFundOpeningBalance({
        fundId: "bank_main",
        asOfDate: "2026-11-01",
        amount: 10000000
      }, { actorName: "Trần Bình" });

      // No check yet (even though unreconciledCount === 0!)
      let cb = Core.computeCashbookReport(db.getFinanceState(), [], {});
      let bank = cb.activeFunds.find((f) => f.id === "bank_main");
      assert.equal(bank.unreconciledCount, 0);
      assert.equal(bank.latestCheck, null);
      assert.equal(bank.reconciliationStatus, "unreconciled");
      assert.equal(bank.reconciliationLabel, "Chưa đối chiếu");

      // Save exact bank statement check
      const chkExact = db.saveFundReconciliationCheck({
        fundId: "bank_main",
        asOfDate: "2026-11-05",
        actualBalance: 10000000,
        note: "Sao kê VietinBank 05/11"
      }, { actorName: "Trần Bình" });
      assert.equal(chkExact.ok, true);

      cb = Core.computeCashbookReport(db.getFinanceState(), [], {});
      bank = cb.activeFunds.find((f) => f.id === "bank_main");
      assert.equal(bank.reconciliationStatus, "reconciled_exact");
      assert.equal(bank.reconciliationLabel, "Đã đối chiếu");
      assert.equal(bank.latestCheck.checkedBy, "Trần Bình");
      assert.equal(bank.liveDiscrepancy, 0);

      // Save mismatch check -> shows Lệch and does NOT create fake plug
      db.saveFundReconciliationCheck({
        fundId: "bank_main",
        asOfDate: "2026-11-06",
        actualBalance: 9850000,
        note: "Thiếu 150k chờ kiểm tra phí NH"
      }, { actorName: "Trần Bình" });
      cb = Core.computeCashbookReport(db.getFinanceState(), [], {});
      bank = cb.activeFunds.find((f) => f.id === "bank_main");
      assert.equal(bank.reconciliationStatus, "reconciled_discrepancy");
      assert.equal(bank.reconciliationLabel, "Đã đối chiếu (Lệch)");
      assert.equal(bank.closingBalance, 10000000);
      assert.equal(bank.liveDiscrepancy, -150000);

      db.close();
    } finally {
      cleanupTemp(dir);
    }
  });

  it("P2-3: Clickable AR due-date buckets separate Overdue, Due, Not-Due, and Missing-Due-Date accurately", () => {
    const bookings = [
      Core.sanitizeBookingRecord({
        id: "bk_overdue", roomId: "101", guestName: "Quá hạn", bookingDate: "2026-11-01",
        checkin: "2026-11-12", checkout: "2026-11-13", totalAmount: 1000000, paidAmount: 0, paymentDueDate: "2026-11-05"
      }).record,
      Core.sanitizeBookingRecord({
        id: "bk_due", roomId: "102", guestName: "Đến hạn hôm nay", bookingDate: "2026-11-01",
        checkin: "2026-11-14", checkout: "2026-11-15", totalAmount: 1200000, paidAmount: 0, depositDueDate: "2026-11-10"
      }).record,
      Core.sanitizeBookingRecord({
        id: "bk_notdue", roomId: "201", guestName: "Chưa đến hạn", bookingDate: "2026-11-01",
        checkin: "2026-11-20", checkout: "2026-11-21", totalAmount: 1500000, paidAmount: 0, paymentDueDate: "2026-11-20"
      }).record,
      Core.sanitizeBookingRecord({
        id: "bk_nodue", roomId: "202", guestName: "Đơn cũ không hạn", bookingDate: "2026-11-01",
        checkin: "2026-11-15", checkout: "2026-11-16", totalAmount: 800000, paidAmount: 0
      }).record
    ];
    const fState = Core.createDefaultFinanceState();
    const base = Core.computeReceivablesReport(bookings, fState, { asOfDate: "2026-11-10" });

    assert.equal(base.allDebtAmount, 4500000);
    assert.equal(base.overdueAmount, 1000000);
    assert.equal(base.overdueCount, 1);
    assert.equal(base.dueAmount, 1200000);
    assert.equal(base.dueCount, 1);
    assert.equal(base.notDueAmount, 1500000);
    assert.equal(base.noDueDateAmount, 800000);
    assert.equal(base.noDueDateCount, 1);

    assert.deepEqual(
      Core.computeReceivablesReport(bookings, fState, { asOfDate: "2026-11-10", dueFilter: "overdue" }).rows.map((r) => r.bookingId),
      ["bk_overdue"]
    );
    assert.deepEqual(
      Core.computeReceivablesReport(bookings, fState, { asOfDate: "2026-11-10", dueFilter: "due" }).rows.map((r) => r.bookingId),
      ["bk_due"]
    );
    assert.deepEqual(
      Core.computeReceivablesReport(bookings, fState, { asOfDate: "2026-11-10", dueFilter: "no_due_date" }).rows.map((r) => r.bookingId),
      ["bk_nodue"]
    );
  });

  it("P2-4: Operating Costs 4-state basis distinction + profit readiness + supplier invoice & legacy de-dup", () => {
    let costState = Core.createDefaultOperatingCostsState();
    // Add a legacy manual Oct electricity voucher = 4,500,000
    const added = Core.addActualCostEntry(costState, {
      id: "v_old_elec_10",
      itemId: "ci_electricity",
      expenseDate: "2026-10-31",
      accountingMonth: "2026-10",
      amount: 4500000,
      note: "Ghi tay cũ tiền điện T10"
    });
    assert.equal(added.ok, true);
    costState = added.state;
    const legacyEntryId = added.entry.id;

    const bookings = [
      Core.sanitizeBookingRecord({
        id: "bk_oct", roomId: "101", guestName: "Khách T10", checkin: "2026-10-10", checkout: "2026-10-12",
        guestCount: 2, totalAmount: 3000000, paidAmount: 3000000
      }).record
    ];

    // Default state has unrated items (electricity, water, salary...) -> Chưa đủ dữ liệu tính lãi!
    let rep = Core.computeMonthlyOperatingCosts(costState, bookings, "2026-10", Core.createDefaultFinanceState());
    assert.equal(rep.profitBasisSufficient, false);
    assert.equal(rep.profitStatusLabel, "Chưa đủ dữ liệu tính lãi");
    assert.ok(rep.missingBasisCount >= 1);
    const elecRowBefore = rep.rows.find((r) => r.itemId === "ci_electricity");
    assert.equal(elecRowBefore.costBasisStatus, "missing_basis");

    // Create Oct electricity supplier invoice = 4,500,000 LINKED to legacy entry
    const fState = Core.createDefaultFinanceState();
    fState.supplierInvoices.push(Core.sanitizeSupplierInvoice({
      id: "sinv_elec_10",
      supplierName: "Điện lực Đồng Văn (EVN)",
      voucherNo: "HD-EVN-202610",
      invoiceDate: "2026-11-01",
      accountingMonth: "2026-10",
      dueDate: "2026-11-10",
      lines: [{ costItemId: "ci_electricity", costItemName: "Điện", description: "Tiền điện T10", amount: 4500000 }],
      linkedLegacyEntryIds: [legacyEntryId]
    }));

    // Finalize all missing-basis items: electricity = 4.5M actual, other unrated items finalized at 0 đ!
    for (const row of rep.rows) {
      if (!row.hasRate) {
        costState = Core.setCostItemFinalized(costState, "2026-10", row.itemId, true, "Trần Bình").state;
      }
    }

    rep = Core.computeMonthlyOperatingCosts(costState, bookings, "2026-10", fState);
    const elecRowAfter = rep.rows.find((r) => r.itemId === "ci_electricity");
    const waterRowAfter = rep.rows.find((r) => r.itemId === "ci_water");
    assert.equal(elecRowAfter.actualAmount, 4500000, "Linked legacy entry MUST NOT be double-counted with supplier invoice!");
    assert.equal(elecRowAfter.usedAmount, 4500000);
    assert.equal(elecRowAfter.costBasisStatus, "finalized_actual");
    assert.equal(elecRowAfter.linkedLegacyEntries.length, 1, "Legacy entry history MUST be preserved");
    assert.equal(waterRowAfter.actualAmount, 0);
    assert.equal(waterRowAfter.costBasisStatus, "finalized_zero");
    assert.equal(rep.missingBasisCount, 0);
    assert.equal(rep.profitBasisSufficient, true);
    assert.equal(rep.profitStatusLabel, "Đủ căn cứ tính lãi");
  });

  it("P2-5: Full HTTP API + SQLite E2E — Oct electricity invoice, 2-step Nov payment, idempotency, 409 concurrency, RBAC 403 & CSV", async () => {
    const { dir, dbPath } = makeTempDbPath("http-ap");
    const srv = createPmsServer({
      dbPath,
      authRequired: true,
      seedOnEmpty: false
    });
    await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

    try {
      const saLogin = await requestJson(baseUrl, "/api/auth/login", {
        method: "POST",
        body: { staffName: "tranbinh25102003", passcode: "2510" }
      });
      assert.equal(saLogin.status, 200);
      const saCookie = saLogin.headers["set-cookie"][0].split(";")[0];

      // Create Reception, Manager, Housekeeping accounts
      for (const acc of [
        { username: "letan_p2", staffName: "Lễ tân P2", role: "reception", passcode: "1111" },
        { username: "quanly_p2", staffName: "Quản lý P2", role: "manager", passcode: "2222" },
        { username: "buong_p2", staffName: "Buồng P2", role: "housekeeping", passcode: "3333" }
      ]) {
        const r = await requestJson(baseUrl, "/api/accounts", { method: "POST", cookie: saCookie, body: acc });
        assert.equal(r.status, 201);
      }

      const mgrCookie = (await requestJson(baseUrl, "/api/auth/login", { method: "POST", body: { staffName: "quanly_p2", passcode: "2222" } })).headers["set-cookie"][0].split(";")[0];
      const recCookie = (await requestJson(baseUrl, "/api/auth/login", { method: "POST", body: { staffName: "letan_p2", passcode: "1111" } })).headers["set-cookie"][0].split(";")[0];
      const hkCookie = (await requestJson(baseUrl, "/api/auth/login", { method: "POST", body: { staffName: "buong_p2", passcode: "3333" } })).headers["set-cookie"][0].split(";")[0];

      // Set opening balances on 2026-11-01: Bank 10,000,000; Cash 5,000,000
      for (const ob of [
        { fundId: "bank_main", asOfDate: "2026-11-01", amount: 10000000, voucherRef: "OB-BANK" },
        { fundId: "cash_frontdesk", asOfDate: "2026-11-01", amount: 5000000, voucherRef: "OB-CASH" }
      ]) {
        const r = await requestJson(baseUrl, "/api/finance/opening-balance", { method: "POST", cookie: mgrCookie, body: ob });
        assert.equal(r.status, 200);
      }

      // RBAC check: Reception & Housekeeping MUST get 403 creating supplier invoice or exporting payables
      for (const actorCookie of [recCookie, hkCookie]) {
        const rCreate = await requestJson(baseUrl, "/api/finance/supplier-invoices", {
          method: "POST",
          cookie: actorCookie,
          body: {
            supplierName: "EVN", voucherNo: "HD-DENY", invoiceDate: "2026-11-01",
            accountingMonth: "2026-10", lines: [{ costItemId: "ci_electricity", amount: 100000 }]
          }
        });
        assert.equal(rCreate.status, 403);
        const rExp = await requestJson(baseUrl, "/api/finance/export/payables", { cookie: actorCookie });
        assert.equal(rExp.status, 403);
      }

      // Scenario A: Manager creates Oct electricity invoice = 4,500,000
      const invCreate = await requestJson(baseUrl, "/api/finance/supplier-invoices", {
        method: "POST",
        cookie: mgrCookie,
        body: {
          supplierName: "Điện lực Đồng Văn (EVN)",
          voucherNo: "HD-DIEN-202610",
          invoiceDate: "2026-11-02",
          accountingMonth: "2026-10",
          dueDate: "2026-11-10",
          lines: [{ costItemId: "ci_electricity", costItemName: "Điện", description: "Tiền điện kỳ 10/2026", amount: 4500000 }],
          note: "Thanh toán 2 đợt"
        }
      });
      assert.equal(invCreate.status, 201);
      const invId = invCreate.data.invoice.id;
      assert.equal(invCreate.data.invoice.totalAmount, 4500000);

      // Reception state MUST NOT leak supplierInvoices
      const recState = await requestJson(baseUrl, "/api/state", { cookie: recCookie });
      assert.deepEqual(recState.data.financeState.supplierInvoices, []);

      // Payment 1: 2,000,000 via Bank on 2026-11-05 (with idempotencyKey)
      const idem1 = "spay_oct_elec_part1";
      const pay1 = await requestJson(baseUrl, `/api/finance/supplier-invoices/${invId}/payments`, {
        method: "POST",
        cookie: mgrCookie,
        body: {
          amount: 2000000,
          paymentDate: "2026-11-05",
          fundId: "bank_main",
          expectedRemaining: 4500000,
          note: "Đợt 1 chuyển khoản",
          idempotencyKey: idem1
        }
      });
      assert.equal(pay1.status, 201);
      assert.ok(pay1.data.transaction.voucherCode.startsWith("PC-"));
      assert.equal(pay1.data.remainingAmount, 2500000);

      // Scenario B: Idempotent replay with same idempotencyKey -> returns exact same PC voucher, NO duplicate!
      const pay1Replay = await requestJson(baseUrl, `/api/finance/supplier-invoices/${invId}/payments`, {
        method: "POST",
        cookie: mgrCookie,
        body: {
          amount: 2000000,
          paymentDate: "2026-11-05",
          fundId: "bank_main",
          expectedRemaining: 4500000,
          note: "Đợt 1 chuyển khoản",
          idempotencyKey: idem1
        }
      });
      assert.equal(pay1Replay.status, 200);
      assert.equal(pay1Replay.data.idempotentReplay, true);
      assert.equal(pay1Replay.data.transaction.id, pay1.data.transaction.id);

      // Scenario C: Two Managers concurrently pay the remaining 2,500,000 via Cash on 2026-11-15
      const [p2A, p2B] = await Promise.all([
        requestJson(baseUrl, `/api/finance/supplier-invoices/${invId}/payments`, {
          method: "POST",
          cookie: saCookie,
          body: {
            amount: 2500000, paymentDate: "2026-11-15", fundId: "cash_frontdesk",
            expectedRemaining: 2500000, note: "Đợt 2 tiền mặt A", idempotencyKey: "spay_concurrent_A"
          }
        }),
        requestJson(baseUrl, `/api/finance/supplier-invoices/${invId}/payments`, {
          method: "POST",
          cookie: mgrCookie,
          body: {
            amount: 2500000, paymentDate: "2026-11-15", fundId: "cash_frontdesk",
            expectedRemaining: 2500000, note: "Đợt 2 tiền mặt B", idempotencyKey: "spay_concurrent_B"
          }
        })
      ]);
      const statuses = [p2A.status, p2B.status].sort();
      assert.deepEqual(statuses, [201, 409], "Strictly 1 concurrent pay succeeds (201) and 1 gets conflict (409)");

      // Verify final reconciliation numbers across Cashbook, AP (as-of 05/11 and 15/11), Oct & Nov Costs, and CSV!
      const stateRes = await requestJson(baseUrl, "/api/state", { cookie: mgrCookie });
      const full = stateRes.data;

      const cb = Core.computeCashbookReport(full.financeState, full.bookings, {});
      const bank = cb.activeFunds.find((f) => f.id === "bank_main");
      const cash = cb.activeFunds.find((f) => f.id === "cash_frontdesk");
      assert.equal(bank.supplierOut, 2000000);
      assert.equal(bank.closingBalance, 8000000);
      assert.equal(cash.supplierOut, 2500000);
      assert.equal(cash.closingBalance, 2500000);
      assert.equal(cb.ledgerLines.filter((l) => l.txType === "supplier_payment").length, 2);

      const ap05 = Core.computeSupplierPayablesReport(full.financeState, full.operatingCosts, { asOfDate: "2026-11-05" });
      assert.equal(ap05.totalInvoiced, 4500000);
      assert.equal(ap05.totalPaid, 2000000);
      assert.equal(ap05.totalRemaining, 2500000);

      const ap15 = Core.computeSupplierPayablesReport(full.financeState, full.operatingCosts, { asOfDate: "2026-11-15" });
      assert.equal(ap15.totalPaid, 4500000);
      assert.equal(ap15.totalRemaining, 0);
      assert.equal(ap15.rows[0].status, "paid");

      // Oct cost includes 4,500,000; Nov cost has 0 đ electricity (NO double-counting on payment dates!)
      const octCosts = Core.computeMonthlyOperatingCosts(full.operatingCosts, full.bookings, "2026-10", full.financeState);
      const novCosts = Core.computeMonthlyOperatingCosts(full.operatingCosts, full.bookings, "2026-11", full.financeState);
      assert.equal(octCosts.rows.find((r) => r.itemId === "ci_electricity").actualAmount, 4500000);
      assert.equal(novCosts.rows.find((r) => r.itemId === "ci_electricity").actualAmount, 0);

      // Export CSV check
      const csvRes = await requestJson(baseUrl, "/api/finance/export/payables?asOfDate=2026-11-05", { cookie: mgrCookie });
      assert.equal(csvRes.status, 200);
      assert.ok(csvRes.text.includes("HD-DIEN-202610"));
      assert.ok(csvRes.text.includes("2500000"));
    } finally {
      await new Promise((resolve) => srv.server.close(resolve));
      if (srv.store && typeof srv.store.close === "function") srv.store.close();
      cleanupTemp(dir);
    }
  });
});
