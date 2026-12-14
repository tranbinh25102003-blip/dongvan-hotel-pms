"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");

const Core = require("../pms-core.js");
const ER = require("../enterprise-report.js");
const { createSqliteStore } = require("../server/db.js");
const { createPmsServer } = require("../server/index.js");

const SAMPLE_NOV_2026 = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "vi-du-thang-11-2026.json"), "utf8")
);

function httpReq(port, method, urlPath, body, cookie = "") {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined && body !== null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: urlPath,
      method,
      headers: {
        "Accept": "application/json",
        ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        ...(cookie ? { "Cookie": cookie } : {})
      }
    }, (res) => {
      let raw = "";
      res.on("data", (c) => { raw += c; });
      res.on("end", () => {
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
        const setCookie = (res.headers["set-cookie"] || []).map((s) => s.split(";")[0]).join("; ");
        resolve({ status: res.statusCode, data, cookie: setCookie || cookie });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// Minimal pure-JS Stored ZIP reader to verify Real OpenXML .xlsx byte-level structure
function parseStoredZip(u8) {
  const buf = Buffer.from(u8);
  const files = {};
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const compMethod = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.slice(off + 30, off + 30 + nameLen).toString("utf8");
    const dataStart = off + 30 + nameLen + extraLen;
    assert.equal(compMethod, 0, `Expected stored ZIP method for ${name}`);
    files[name] = buf.slice(dataStart, dataStart + compSize).toString("utf8");
    off = dataStart + compSize;
  }
  return files;
}

describe("Suite 21: MỐC 3–5 — Server-Authoritative Enterprise GL, Reports, Exports, Reconciliation, Period Closing & v6 Backup", () => {
  let tmpDir;
  let serverObj;
  let port;
  let adminCookie;
  let receptionCookie;
  let hkCookie;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pms-m3-m5-"));
    const dbPath = path.join(tmpDir, "hotel.sqlite");
    serverObj = createPmsServer({
      dbPath,
      seedOnEmpty: false,
      authRequired: true
    });
    await new Promise((resolve) => serverObj.server.listen(0, "127.0.0.1", resolve));
    port = serverObj.server.address().port;

    const loginAdmin = await httpReq(port, "POST", "/api/auth/login", {
      username: Core.SUPER_ADMIN_USERNAME,
      passcode: "2510"
    });
    assert.equal(loginAdmin.status, 200);
    adminCookie = loginAdmin.cookie;

    // Create reception & housekeeping accounts for RBAC tests
    const rRec = await httpReq(port, "POST", "/api/accounts", {
      username: "letan_gl",
      staffName: "Lễ tân Test GL",
      role: "reception",
      passcode: "1234"
    }, adminCookie);
    assert.equal(rRec.status, 201);
    const loginRec = await httpReq(port, "POST", "/api/auth/login", { username: "letan_gl", passcode: "1234" });
    assert.equal(loginRec.status, 200);
    receptionCookie = loginRec.cookie;

    const rHk = await httpReq(port, "POST", "/api/accounts", {
      username: "hk_gl",
      staffName: "Buồng phòng Test GL",
      role: "housekeeping",
      passcode: "1234"
    }, adminCookie);
    assert.equal(rHk.status, 201);
    const loginHk = await httpReq(port, "POST", "/api/auth/login", { username: "hk_gl", passcode: "1234" });
    assert.equal(loginHk.status, 200);
    hkCookie = loginHk.cookie;
  });

  after(async () => {
    if (serverObj) await serverObj.closeAll();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it("1. Imports vi-du-thang-11-2026.json into Server GL and matches EVERY expected VND figure to 0 đ + idempotent re-import", async () => {
    const imp = await httpReq(port, "POST", "/api/gl/import", {
      journal: SAMPLE_NOV_2026,
      mode: "replace_external"
    }, adminCookie);
    assert.equal(imp.status, 200);
    assert.equal(imp.data.ok, true);
    assert.equal(imp.data.insertedCount, SAMPLE_NOV_2026.entries.length);
    assert.equal(imp.data.openingUpdated, true);

    const glState = imp.data.enterpriseGlState;
    const p = ER.period("2026-11", "month");
    const st = ER.computeGlStatements(glState, p);

    // Exact canonical MỐC 5 reconciliation checkpoints
    assert.equal(st.incomeStatement.netRevenue, 3000000);
    assert.equal(st.incomeStatement.grossProfit, 2300000);
    assert.equal(st.incomeStatement.ebt, 2200000);
    assert.equal(st.incomeStatement.netProfit, 1900000);
    assert.equal(st.cashFlow.openingCash, 10000000);
    assert.equal(st.cashFlow.endingCash, 11800000);
    assert.equal(st.cashFlow.cashflow.operating, 1300000);
    assert.equal(st.cashFlow.cashflow.investing, -1500000);
    assert.equal(st.cashFlow.cashflow.financing, 2000000);
    assert.equal(st.cashFlow.balanced, true);
    assert.equal(st.balanceSheet.totalAssets, 15200000);
    assert.equal(st.balanceSheet.totalLiabilities, 3300000);
    assert.equal(st.balanceSheet.totalEquity, 11900000);
    assert.equal(st.balanceSheet.balanced, true);
    assert.equal(st.balanceSheet.balanceDiff, 0);

    // Trial Balance check (Total Dr === Total Cr for opening, period, ending)
    assert.equal(st.trialBalance.openingBalanced, true);
    assert.equal(st.trialBalance.periodBalanced, true);
    assert.equal(st.trialBalance.endingBalanced, true);
    assert.equal(st.trialBalance.totals.openingDebit, 10000000);
    assert.equal(st.trialBalance.totals.openingCredit, 10000000);
    assert.equal(st.trialBalance.totals.periodDebit, st.trialBalance.totals.periodCredit);
    assert.equal(st.trialBalance.totals.endingDebit, st.trialBalance.totals.endingCredit);

    // Drilldown traces back to exact voucher IDs (DV01, PT01, TS01, etc.)
    assert.ok(st.drilldownByGroup.room.some((d) => d.voucherNo === "DV01" && d.credit === 3000000));
    assert.ok(st.drilldownByGroup.fixed.some((d) => d.voucherNo === "TS01" && d.debit === 1500000));

    // Idempotent append re-import inserts 0 duplicates
    const impAgain = await httpReq(port, "POST", "/api/gl/import", {
      journal: SAMPLE_NOV_2026,
      mode: "append"
    }, adminCookie);
    assert.equal(impAgain.status, 200);
    assert.equal(impAgain.data.insertedCount, 0);
    assert.equal(impAgain.data.skippedDuplicateCount, SAMPLE_NOV_2026.entries.length);
  });

  it("2. Atomic all-or-nothing rollback on 1 invalid/unbalanced line mid-file (leaves existing GL untouched)", async () => {
    const beforeRes = await httpReq(port, "GET", "/api/gl/state", null, adminCookie);
    const beforeCount = beforeRes.data.enterpriseGlState.entries.length;

    const badJournal = {
      format: "dongvan-journal-v1",
      currency: "VND",
      from: "2026-10-01",
      to: "2026-10-31",
      entries: [
        { date: "2026-10-05", id: "GOOD01", lines: [{ account: "ar", debit: 500000 }, { account: "room", credit: 500000 }] },
        { date: "2026-10-06", id: "BAD_MID", lines: [{ account: "ar", debit: 500000 }, { account: "room", credit: 400000 }] },
        { date: "2026-10-07", id: "GOOD02", lines: [{ account: "ar", debit: 300000 }, { account: "room", credit: 300000 }] }
      ]
    };
    const badRes = await httpReq(port, "POST", "/api/gl/import", { journal: badJournal, mode: "append" }, adminCookie);
    assert.equal(badRes.status, 400);
    assert.equal(badRes.data.ok, false);
    assert.equal(badRes.data.code, "INVALID_ENTRY_IN_IMPORT");
    assert.equal(badRes.data.entryIndex, 1);

    const afterRes = await httpReq(port, "GET", "/api/gl/state", null, adminCookie);
    assert.equal(afterRes.data.enterpriseGlState.entries.length, beforeCount);
    assert.ok(!afterRes.data.enterpriseGlState.entries.some((e) => e.voucherNo === "GOOD01"));
  });

  it("3. Enforces Reversal-Only cancellation, Period Closing (draft -> reconciled -> approved -> locked), Post-Lock Guard, Next-Period Adjustment & Audited Unlock preserving v1 snapshot", async () => {
    // Post a manual payroll accrual entry in 2026-11
    const post1 = await httpReq(port, "POST", "/api/gl/entries", {
      postingDate: "2026-11-28",
      voucherNo: "LUONG-1126",
      sourceType: "payroll",
      sourceEventId: "pay_2026_11",
      eventType: "accrue_payroll",
      note: "Trích trước lương tháng 11",
      lines: [
        { accountCode: "6421", debit: 500000 },
        { accountCode: "3341", credit: 500000 }
      ]
    }, adminCookie);
    assert.equal(post1.status, 201);
    assert.equal(post1.data.ok, true);
    const entryId = post1.data.entry.id;

    // Duplicate source key replays idempotently (0 duplicate!)
    const postDup = await httpReq(port, "POST", "/api/gl/entries", {
      postingDate: "2026-11-28",
      voucherNo: "LUONG-1126",
      sourceType: "payroll",
      sourceEventId: "pay_2026_11",
      eventType: "accrue_payroll",
      note: "Retry",
      lines: [
        { accountCode: "6421", debit: 500000 },
        { accountCode: "3341", credit: 500000 }
      ]
    }, adminCookie);
    assert.equal(postDup.status, 200);
    assert.equal(postDup.data.idempotentReplay, true);
    assert.equal(postDup.data.entry.id, entryId);

    // Reverse the payroll entry -> original stays with status='reversed', mirror posted
    const rev1 = await httpReq(port, "POST", `/api/gl/entries/${entryId}/reverse`, {
      reason: "Điều chỉnh lại bảng lương nháp",
      reversalDate: "2026-11-28"
    }, adminCookie);
    assert.equal(rev1.status, 200);
    assert.equal(rev1.data.originalEntry.status, "reversed");
    assert.equal(rev1.data.reversalEntry.reversesEntryId, entryId);

    // Double reversal blocked (409)
    const revDup = await httpReq(port, "POST", `/api/gl/entries/${entryId}/reverse`, {
      reason: "Thử đảo lần 2"
    }, adminCookie);
    assert.equal(revDup.status, 409);
    assert.equal(revDup.data.code, "ALREADY_REVERSED");

    // Period closing workflow: cannot skip straight to lock
    const badLock = await httpReq(port, "POST", "/api/gl/periods/transition", { periodKey: "2026-11", action: "lock" }, adminCookie);
    assert.equal(badLock.status, 409);

    const step1 = await httpReq(port, "POST", "/api/gl/periods/transition", { periodKey: "2026-11", action: "reconcile" }, adminCookie);
    assert.equal(step1.status, 200);
    assert.equal(step1.data.periodState.status, "reconciled");

    const step2 = await httpReq(port, "POST", "/api/gl/periods/transition", { periodKey: "2026-11", action: "approve" }, adminCookie);
    assert.equal(step2.status, 200);
    assert.equal(step2.data.periodState.status, "approved");

    const step3 = await httpReq(port, "POST", "/api/gl/periods/transition", {
      periodKey: "2026-11",
      action: "lock",
      reason: "Chốt báo cáo tháng 11/2026"
    }, adminCookie);
    assert.equal(step3.status, 200);
    assert.equal(step3.data.periodState.status, "locked");
    assert.equal(step3.data.snapshot.version, 1);
    assert.equal(step3.data.snapshot.incomeStatement.netProfit, 1900000);
    assert.equal(step3.data.snapshot.balanceSheet.totalAssets, 15200000);
    const v1SnapId = step3.data.snapshot.id;

    // Post inside locked period -> BLOCKED 409 PERIOD_LOCKED
    const blockedPost = await httpReq(port, "POST", "/api/gl/entries", {
      postingDate: "2026-11-30",
      voucherNo: "LATE-11",
      sourceType: "manual",
      note: "Thử ghi vào kỳ đã khóa",
      lines: [{ accountCode: "6421", debit: 100000 }, { accountCode: "3311", credit: 100000 }]
    }, adminCookie);
    assert.equal(blockedPost.status, 409);
    assert.equal(blockedPost.data.code, "PERIOD_LOCKED");

    // Post adjustment into NEXT open period (2026-12) -> SUCCEEDS (net loss scenario in Dec!)
    const decAdj = await httpReq(port, "POST", "/api/gl/entries", {
      postingDate: "2026-12-02",
      voucherNo: "ADJ-1202",
      sourceType: "accrual",
      note: "Điều chỉnh chi phí phát sinh sau khóa kỳ tháng 11",
      lines: [{ accountCode: "6421", debit: 2500000 }, { accountCode: "3311", credit: 2500000 }]
    }, adminCookie);
    assert.equal(decAdj.status, 201);
    const decStmt = ER.computeGlStatements(decAdj.data.enterpriseGlState, ER.period("2026-12", "month"));
    assert.equal(decStmt.incomeStatement.netProfit, -2500000); // Loss handled cleanly
    assert.equal(decStmt.balanceSheet.balanced, true);         // BS still balanced 0 đ!

    // Unlock without reason -> BLOCKED 400 REASON_REQUIRED
    const badUnlock = await httpReq(port, "POST", "/api/gl/periods/transition", { periodKey: "2026-11", action: "unlock" }, adminCookie);
    assert.equal(badUnlock.status, 400);
    assert.equal(badUnlock.data.code, "REASON_REQUIRED");

    // Unlock WITH reason -> SUCCEEDS, records unlockHistory, PRESERVES immutable v1 snapshot!
    const okUnlock = await httpReq(port, "POST", "/api/gl/periods/transition", {
      periodKey: "2026-11",
      action: "unlock",
      reason: "Kiểm toán bổ sung hóa đơn điện tháng 11"
    }, adminCookie);
    assert.equal(okUnlock.status, 200);
    assert.equal(okUnlock.data.periodState.status, "draft");
    assert.equal(okUnlock.data.periodState.unlockHistory.length, 1);
    assert.ok(okUnlock.data.enterpriseGlState.publishedSnapshots.some((s) => s.id === v1SnapId && s.version === 1));
  });

  it("4. PMS -> GL Auto-Posting Matrix (Rooms vs Dorm, Services, Discounts, Cross-Period Refund, Year-End Deposit, Internal Transfer 0 CF, Multi-Installment AP) + Hotel KPIs + 13-Week Forecast + Real XLSX & A4 PDF", async () => {
    const db2Path = path.join(tmpDir, "hotel-pms-gl.sqlite");
    const st = createSqliteStore(db2Path, { seedOnEmpty: false });
    try {
      // Seed bookings: 1 multi-room group (P.201 + P.202), 1 Dorm booking (2 beds), 1 year-end crossing stay (2026-12-29 -> 2027-01-02)
      const b1 = st.saveBooking({
        roomId: "201", checkin: "2026-12-10", checkout: "2026-12-12",
        guestName: "Đoàn ABC - Phòng 1", bookingCode: "DOAN-ABC", channelKey: "tour", tourName: "Vietravel",
        nightlyRates: [1000000, 1000000], roomAmount: 2000000, totalAmount: 2000000, guestCount: 2,
        services: [{ id: "sv_1", name: "Ăn tối", qty: 2, unitPrice: 150000, amount: 300000, serviceDate: "2026-12-10" }],
        adjustments: [{ id: "adj_1", reason: "Chiết khấu đoàn", amount: -100000, effectiveDate: "2026-12-10" }]
      }, { actorName: "Admin" });
      assert.equal(b1.ok, true);

      const b2 = st.saveBooking({
        roomId: "202", checkin: "2026-12-10", checkout: "2026-12-12",
        guestName: "Đoàn ABC - Phòng 2", bookingCode: "DOAN-ABC", channelKey: "tour", tourName: "Vietravel",
        nightlyRates: [1000000, 1000000], roomAmount: 2000000, totalAmount: 2000000, guestCount: 2
      }, { actorName: "Admin" });
      assert.equal(b2.ok, true);

      const bDorm = st.saveBooking({
        roomId: "DORM", dormBeds: 1, slots: [1], checkin: "2026-12-10", checkout: "2026-12-12",
        guestName: "Khách Dorm", channelKey: "direct",
        nightlyRates: [200000, 200000], roomAmount: 400000, totalAmount: 400000, guestCount: 1
      }, { actorName: "Admin" });
      assert.equal(bDorm.ok, true, bDorm.error || "");

      const bYearEnd = st.saveBooking({
        roomId: "203", checkin: "2026-12-29", checkout: "2027-01-02",
        guestName: "Khách Giao Thừa", channelKey: "booking",
        nightlyRates: [1000000, 1000000, 1000000, 1000000], roomAmount: 4000000, totalAmount: 4000000, guestCount: 2
      }, { actorName: "Admin" });
      assert.equal(bYearEnd.ok, true);

      // Opening cash + customer receipts + year-end deposit + internal transfer Cash->Bank + multi-installment AP
      assert.equal(st.setFundOpeningBalance({ fundId: "cash_frontdesk", openingBalance: 5000000, asOfDate: "2026-12-01" }, { actorRole: "manager", actorName: "Admin" }).ok, true);
      assert.equal(st.recordFinanceTransaction({
        txType: "customer_payment", entityType: "group", groupCode: "DOAN-ABC", amount: 3000000,
        paymentMethod: "cash", fundId: "cash_frontdesk", receivedDate: "2026-12-10"
      }, { actorRole: "manager", actorName: "Admin" }).ok, true);
      // Year-end deposit collected Dec 20 (before Dec 29 check-in -> Dr Cash / Cr 1313 Customer Deposits!)
      assert.equal(st.recordFinanceTransaction({
        txType: "customer_payment", entityType: "booking", bookingId: bYearEnd.booking.id, amount: 1500000,
        paymentMethod: "bank_transfer", fundId: "bank_main", receivedDate: "2026-12-20"
      }, { actorRole: "manager", actorName: "Admin" }).ok, true);
      // Cross-period refund in Jan 2027
      assert.equal(st.recordFinanceTransaction({
        txType: "customer_refund", entityType: "group", groupCode: "DOAN-ABC", amount: 200000,
        paymentMethod: "cash", fundId: "cash_frontdesk", receivedDate: "2027-01-03", reason: "Hoàn tiền chênh lệch dịch vụ"
      }, { actorRole: "manager", actorName: "Admin" }).ok, true);
      // Internal transfer Cash -> Bank (500k): MUST have cashMovement === 0 (neutral on total cash flow!)
      assert.equal(st.transferBetweenFunds({
        fromFundId: "cash_frontdesk", toFundId: "bank_main", amount: 500000, receivedDate: "2026-12-15", reason: "Nộp tiền mặt vào ngân hàng"
      }, { actorRole: "manager", actorName: "Admin" }).ok, true);
      // Supplier invoice + 2 partial payments
      const inv = st.saveSupplierInvoice({
        supplierName: "NCC Giặt Là", voucherNo: "HD-GL-12", invoiceDate: "2026-12-12", accountingMonth: "2026-12", dueDate: "2026-12-25",
        lines: [{ costItemId: "laundry", description: "Giặt là T12", amount: 1200000 }]
      }, { actorRole: "manager", actorName: "Admin" });
      assert.equal(inv.ok, true);
      assert.equal(st.paySupplierInvoice(inv.invoice.id, { amount: 500000, paymentMethod: "cash", fundId: "cash_frontdesk", receivedDate: "2026-12-14" }, { actorRole: "manager", actorName: "Admin" }).ok, true);
      assert.equal(st.paySupplierInvoice(inv.invoice.id, { amount: 400000, paymentMethod: "bank_transfer", fundId: "bank_main", receivedDate: "2026-12-20" }, { actorRole: "manager", actorName: "Admin" }).ok, true);

      // Sync PMS -> GL for 2026-12 (as of 2026-12-31 per v2.1.0 earned-stay rule)
      const sync1 = st.syncPmsToGl({ anchor: "2026-12", kind: "month", asOfDate: "2026-12-31" }, { actorRole: "manager", actorName: "Admin" });
      assert.equal(sync1.ok, true);
      assert.ok(sync1.postedCount >= 10);

      // Re-run sync -> idempotently posts 0 duplicates!
      const sync2 = st.syncPmsToGl({ anchor: "2026-12", kind: "month", asOfDate: "2026-12-31" }, { actorRole: "manager", actorName: "Admin" });
      assert.equal(sync2.ok, true);
      assert.equal(sync2.postedCount, 0);

      const gl = sync2.enterpriseGlState;
      const pDec = ER.period("2026-12", "month");
      const glStmt = ER.computeGlStatements(gl, pDec);
      assert.equal(glStmt.balanceSheet.balanced, true);
      assert.equal(glStmt.trialBalance.endingBalanced, true);

      // Verify internal fund transfer had 0 net cash movement
      const xferEntry = gl.entries.find((e) => e.sourceType === "pms_fund_transfer");
      assert.ok(xferEntry, "Internal transfer entry must be posted");
      assert.equal(xferEntry.cashMovement, 0);

      // Verify year-end booking prorates ONLY 3 nights in Dec 2026 (29, 30, 31 = 3.000.000) and NOT Jan 1!
      const yeEntry = gl.entries.find((e) => e.sourceEventId === `${bYearEnd.booking.id}:2026-12`);
      assert.ok(yeEntry);
      assert.equal(yeEntry.totalDebit, 3000000);

      // Verify Hotel Management Analytics separates 26 rooms from 8 Dorm beds + formulas + 13-week forecast
      const snap = st.getState();
      const kpi = ER.computeHotelManagementAnalytics(snap, gl, pDec);
      assert.equal(kpi.rooms.totalRooms, 26);
      assert.equal(kpi.rooms.availableRoomNights, 26 * 31);
      assert.equal(kpi.rooms.soldRoomNights, 7); // 2 + 2 + 3
      assert.equal(kpi.rooms.revenue, 7000000);
      assert.equal(kpi.dorm.totalBeds, 8);
      assert.equal(kpi.dorm.availableBedNights, 8 * 31);
      assert.equal(kpi.dorm.soldBedNights, 2);
      assert.equal(kpi.dorm.revenue, 400000);
      assert.equal(kpi.forecast13Weeks.weeks.length, 13);
      assert.ok(kpi.forecast13Weeks.updatedAt);
      assert.ok(kpi.forecast13Weeks.assumptions.length >= 2);

      // Verify Real OpenXML .xlsx ZIP/XML bytes match numbers cleanly
      const xlsxSections = [
        { name: "Kết quả kinh doanh", headers: ["Chỉ tiêu", "VND"], rows: [["Doanh thu thuần", glStmt.incomeStatement.netRevenue], ["Lợi nhuận sau thuế", glStmt.incomeStatement.netProfit]] },
        { name: "Quản trị KS", headers: ["Chỉ tiêu", "Giá trị"], rows: [["Doanh thu phòng (26P)", kpi.rooms.revenue], ["Doanh thu Dorm (8G)", kpi.dorm.revenue]] }
      ];
      const xlsxBytes = ER.generateRealXlsxBytes(xlsxSections, { title: "Báo cáo T12/2026" });
      assert.ok(xlsxBytes instanceof Uint8Array && xlsxBytes.length > 500);
      assert.equal(xlsxBytes[0], 0x50); // 'P'
      assert.equal(xlsxBytes[1], 0x4b); // 'K'
      const zipEntries = parseStoredZip(xlsxBytes);
      assert.ok(zipEntries["[Content_Types].xml"]);
      assert.ok(zipEntries["xl/workbook.xml"]);
      assert.ok(zipEntries["xl/worksheets/sheet1.xml"].includes(String(glStmt.incomeStatement.netRevenue)));
      assert.ok(zipEntries["xl/worksheets/sheet2.xml"].includes("7000000"));
      assert.ok(zipEntries["xl/worksheets/sheet2.xml"].includes("400000"));

      // Verify Printable A4 PDF HTML (zero document.write)
      const pdfHtml = ER.generateReportPdfHtml(xlsxSections, { title: "Báo cáo T12/2026", from: "2026-12-01", to: "2026-12-31" });
      assert.ok(pdfHtml.includes("@page"));
      assert.ok(pdfHtml.includes("báo cáo pháp định Việt Nam"));
      assert.ok(!pdfHtml.includes("document.write"));
    } finally {
      st.close();
    }
  });

  it("5. Enforces strict RBAC (blocks reception & housekeeping on /api/gl/* and hides enterpriseGlState) + Versioned Backup v6 & v5/v3 Preservation", async () => {
    // Reception & Housekeeping get 403 on all GL endpoints and null in /api/state
    for (const c of [receptionCookie, hkCookie]) {
      const rState = await httpReq(port, "GET", "/api/state", null, c);
      assert.equal(rState.status, 200);
      assert.equal(rState.data.enterpriseGlState, null);

      const rGl = await httpReq(port, "GET", "/api/gl/state", null, c);
      assert.equal(rGl.status, 403);

      const rImp = await httpReq(port, "POST", "/api/gl/import", { journal: SAMPLE_NOV_2026 }, c);
      assert.equal(rImp.status, 403);

      const rLock = await httpReq(port, "POST", "/api/gl/periods/transition", { periodKey: "2026-11", action: "lock" }, c);
      assert.equal(rLock.status, 403);
    }

    // Export v6 unified backup from populated server (has GL entries + snapshots!)
    const exp = await httpReq(port, "GET", "/api/backup/export?source=test", null, adminCookie);
    assert.equal(exp.status, 200);
    assert.equal(exp.data.ok, true);
    assert.equal(exp.data.backup.version, 6);
    assert.equal(exp.data.backup.schema, "dongvan-pms-backup-v6");
    assert.ok(exp.data.backup.enterpriseGlState);
    assert.ok(exp.data.backup.enterpriseGlState.entries.length > 0);
    assert.ok(exp.data.backup.enterpriseGlState.publishedSnapshots.length >= 1);

    // Restore v6 onto a BRAND NEW SQLite DB -> 100% GL fidelity + verified!
    const dbRestore = createSqliteStore(path.join(tmpDir, "restore-v6.sqlite"), { seedOnEmpty: false });
    try {
      const r6 = dbRestore.restoreFromImport(exp.data.backup, { actorName: "Admin" });
      assert.equal(r6.ok, true);
      assert.equal(r6.verification.allMatched, true);
      assert.equal(r6.enterpriseGlState.entries.length, exp.data.backup.enterpriseGlState.entries.length);
      assert.equal(r6.enterpriseGlState.publishedSnapshots.length, exp.data.backup.enterpriseGlState.publishedSnapshots.length);

      // Restore a legacy v5 backup (NO enterpriseGlState) -> MUST PRESERVE existing GL untouched!
      const v5Copy = { ...exp.data.backup, version: 5, schema: "dongvan-pms-backup-v5" };
      delete v5Copy.enterpriseGlState;
      const r5 = dbRestore.restoreFromImport(v5Copy, { actorName: "Admin" });
      assert.equal(r5.ok, true);
      assert.ok(r5.preservedSections.includes("enterpriseGlState"));
      assert.equal(r5.enterpriseGlState.entries.length, exp.data.backup.enterpriseGlState.entries.length);
      assert.equal(r5.enterpriseGlState.publishedSnapshots.length, exp.data.backup.enterpriseGlState.publishedSnapshots.length);

      // Restore a legacy v3 bookings-only backup -> MUST PRESERVE BOTH financeState AND enterpriseGlState!
      const v3Legacy = { version: 3, bookings: exp.data.backup.bookings };
      const r3 = dbRestore.restoreFromImport(v3Legacy, { actorName: "Admin" });
      assert.equal(r3.ok, true);
      assert.ok(r3.preservedSections.includes("financeState"));
      assert.ok(r3.preservedSections.includes("enterpriseGlState"));
      assert.equal(r3.enterpriseGlState.entries.length, exp.data.backup.enterpriseGlState.entries.length);
    } finally {
      dbRestore.close();
    }
  });
});
