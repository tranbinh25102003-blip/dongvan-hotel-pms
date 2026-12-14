"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");

const Core = require("../pms-core.js");
const Folio = require("../folio.js");
const ER = require("../enterprise-report.js");
const { createPmsServer } = require("../server/index.js");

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

function acctNet(entries, code) {
  return entries
    .flatMap((e) => e.lines || [])
    .filter((l) => l.accountCode === code)
    .reduce((n, l) => n + (l.debit || 0) - (l.credit || 0), 0);
}

describe("Suite 22: v2.1.0 Backend Node/SQLite Parity — Folio Routing, /api/gl/sync-pms (pms_deposit_apply & adjust_N) & /api/finance/day-close", () => {
  let tmpDir;
  let serverObj;
  let port;
  let adminCookie;
  let receptionCookie;
  let hkCookie;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pms-v21-node-"));
    serverObj = createPmsServer({
      dbPath: path.join(tmpDir, "hotel-v21.sqlite"),
      seedOnEmpty: false,
      authRequired: true
    });
    await new Promise((resolve) => serverObj.server.listen(0, "127.0.0.1", resolve));
    port = serverObj.server.address().port;

    const lAdm = await httpReq(port, "POST", "/api/auth/login", { username: Core.SUPER_ADMIN_USERNAME, passcode: "2510" });
    assert.equal(lAdm.status, 200);
    adminCookie = lAdm.cookie;

    await httpReq(port, "POST", "/api/accounts", { username: "rec_v21", staffName: "Lễ tân v21", role: "reception", passcode: "1234" }, adminCookie);
    receptionCookie = (await httpReq(port, "POST", "/api/auth/login", { username: "rec_v21", passcode: "1234" })).cookie;

    await httpReq(port, "POST", "/api/accounts", { username: "hk_v21", staffName: "Buồng phòng v21", role: "housekeeping", passcode: "1234" }, adminCookie);
    hkCookie = (await httpReq(port, "POST", "/api/auth/login", { username: "hk_v21", passcode: "1234" })).cookie;
  });

  after(async () => {
    if (serverObj) await serverObj.closeAll();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it("1. Node /api/gl/sync-pms: OTA 2M (deposit 500k + settle 1.5M) -> AR=0, Deposit=0; discount to 1.8M -> adjust_1 200k + overpaid -200k; retry=0; stale storeVersion blocked", async () => {
    const bkRes = await httpReq(port, "POST", "/api/bookings", {
      roomId: "101", checkin: "2026-11-20", checkout: "2026-11-22", bookingDate: "2026-11-05",
      guestName: "Khách OTA Node", channelKey: "booking", roomAmount: 2000000, totalAmount: 2000000, guestCount: 2
    }, adminCookie);
    assert.equal(bkRes.status, 200);
    const bk = bkRes.data.booking;

    assert.equal((await httpReq(port, "POST", "/api/finance/transactions", {
      txType: "customer_payment", entityType: "booking", bookingId: bk.id, amount: 500000,
      paymentMethod: "bank_transfer", fundId: "bank_main", receivedDate: "2026-11-10"
    }, adminCookie)).status, 201);
    assert.equal((await httpReq(port, "POST", "/api/finance/transactions", {
      txType: "customer_payment", entityType: "booking", bookingId: bk.id, amount: 1500000,
      paymentMethod: "bank_transfer", fundId: "bank_main", receivedDate: "2026-11-22"
    }, adminCookie)).status, 201);

    const st0 = (await httpReq(port, "GET", "/api/state", null, adminCookie)).data;

    // Stale storeVersion rejected with 409
    const staleSync = await httpReq(port, "POST", "/api/gl/sync-pms", {
      anchor: "2026-11", kind: "month", asOfDate: "2026-11-25", expectedStoreVersion: st0.storeVersion - 1
    }, adminCookie);
    assert.equal(staleSync.status, 409);
    assert.equal(staleSync.data.code, "STALE_STATE");

    // Fresh sync -> Bank +2M, RoomRev -2M, AR OTA 1312 = 0, Deposit 131C = 0
    const s1 = await httpReq(port, "POST", "/api/gl/sync-pms", {
      anchor: "2026-11", kind: "month", asOfDate: "2026-11-25",
      expectedStoreVersion: st0.storeVersion, expectedGlVersion: st0.enterpriseGlState.glVersion
    }, adminCookie);
    assert.equal(s1.status, 200);
    assert.ok(s1.data.postedEntries.some((e) => e.sourceType === "pms_deposit_apply"));
    const entries1 = s1.data.enterpriseGlState.entries;
    assert.equal(acctNet(entries1, "1121"), 2000000);
    assert.equal(acctNet(entries1, "5111"), -2000000);
    assert.equal(acctNet(entries1, "1312"), 0);
    assert.equal(acctNet(entries1, "131C"), 0);

    // Discount room 2M -> 1.8M -> re-sync posts ONLY 1 adjust_1 (+200k revenue, AR OTA = -200k overpaid)
    const latestBk = (await httpReq(port, "GET", "/api/state", null, adminCookie)).data.bookings.find((b) => b.id === bk.id);
    const upd = await httpReq(port, "POST", "/api/bookings", {
      ...latestBk, roomAmount: 1800000, totalAmount: 1800000, expectedRevision: latestBk.revision
    }, adminCookie);
    assert.equal(upd.status, 200);

    const s2 = await httpReq(port, "POST", "/api/gl/sync-pms", {
      anchor: "2026-11", kind: "month", asOfDate: "2026-11-25"
    }, adminCookie);
    assert.equal(s2.status, 200);
    assert.equal(s2.data.postedCount, 1);
    assert.equal(s2.data.postedEntries[0].eventType, "adjust_1");
    const entries2 = s2.data.enterpriseGlState.entries;
    assert.equal(acctNet(entries2, "5111"), -1800000);
    assert.equal(acctNet(entries2, "1312"), -200000); // Trả thừa 200.000 đ

    // Retry posts strictly 0 entries
    const s3 = await httpReq(port, "POST", "/api/gl/sync-pms", {
      anchor: "2026-11", kind: "month", asOfDate: "2026-11-25"
    }, adminCookie);
    assert.equal(s3.status, 200);
    assert.equal(s3.data.postedCount, 0);
  });

  it("2. Node /api/bookings folioRouting persistence & audit diff + /api/finance/day-close (RBAC, blockers, stale preview, immutable close)", async () => {
    // Reception & Housekeeping denied on /api/finance/day-close
    assert.equal((await httpReq(port, "POST", "/api/finance/day-close", { day: "2026-11-22" }, receptionCookie)).status, 403);
    assert.equal((await httpReq(port, "POST", "/api/finance/day-close", { day: "2026-11-22" }, hkCookie)).status, 403);

    // 2-room group folio routing
    const g1 = (await httpReq(port, "POST", "/api/bookings", {
      roomId: "201", checkin: "2026-11-18", checkout: "2026-11-20", bookingCode: "DOAN-N21",
      guestName: "Khách P201", tourName: "Saigontourist", channelKey: "tour",
      roomAmount: 2000000, totalAmount: 2000000, guestCount: 2,
      folioRouting: { room: "tour", services: "guest" },
      services: [{ id: "sv_n21", name: "Giặt là", amount: 150000, serviceDate: "2026-11-19" }]
    }, adminCookie)).data.booking;
    const g2 = (await httpReq(port, "POST", "/api/bookings", {
      roomId: "202", checkin: "2026-11-18", checkout: "2026-11-20", bookingCode: "DOAN-N21",
      guestName: "Khách P202", tourName: "Saigontourist", channelKey: "tour",
      roomAmount: 2000000, totalAmount: 2000000, guestCount: 2,
      folioRouting: { room: "tour", services: "guest" }
    }, adminCookie)).data.booking;

    // Update folioRouting on g1 (assign service sv_n21 to tour) -> audit log captures Phân bổ người trả
    const updRoute = await httpReq(port, "POST", "/api/bookings", {
      ...g1, folioRouting: { room: "tour", services: "guest", "service:sv_n21": "tour" }, expectedRevision: g1.revision
    }, adminCookie);
    assert.equal(updRoute.status, 200);
    assert.ok(updRoute.data.auditEntry.changes.some((c) => c.field === "Phân bổ người trả"));

    // Check Folio balances
    const stNow = (await httpReq(port, "GET", "/api/state", null, adminCookie)).data;
    const { sheets } = Folio.statements(stNow.bookings, stNow.financeState);
    const grpSheet = [...sheets.values()].find((s) => s.entity.groupCodeDisplay === "DOAN-N21");
    assert.ok(grpSheet);
    const bals = [...Folio.balances(grpSheet, "2026-11-20").values()];
    assert.equal(bals.find((b) => b.who.role === "tour").balance, 4150000);

    // Daily close on 2026-11-22: bank had 1.5M receipt without bank check -> blocked
    const prevBlocked = await httpReq(port, "POST", "/api/finance/day-close", { day: "2026-11-22" }, adminCookie);
    assert.equal(prevBlocked.status, 200);
    assert.equal(prevBlocked.data.closed, false);
    assert.ok(prevBlocked.data.report.blockers >= 1);

    const tryBlocked = await httpReq(port, "POST", "/api/finance/day-close", { day: "2026-11-22", expected: prevBlocked.data.report }, adminCookie);
    assert.equal(tryBlocked.status, 400);

    // Add exact bank reconciliation check (2.000.000) -> blockers = 0
    assert.equal((await httpReq(port, "POST", "/api/finance/reconcile-check", {
      fundId: "bank_main", asOfDate: "2026-11-22", actualBalance: 2000000
    }, adminCookie)).status, 200);

    const prevOk = await httpReq(port, "POST", "/api/finance/day-close", { day: "2026-11-22" }, adminCookie);
    assert.equal(prevOk.data.report.blockers, 0);

    // Stale expected rejected 409
    assert.equal((await httpReq(port, "POST", "/api/finance/day-close", { day: "2026-11-22", expected: prevBlocked.data.report }, adminCookie)).status, 409);

    // Confirm close -> immutable closed record
    const closed = await httpReq(port, "POST", "/api/finance/day-close", { day: "2026-11-22", expected: prevOk.data.report }, adminCookie);
    assert.equal(closed.status, 200);
    assert.equal(closed.data.closed, true);
    assert.ok(closed.data.closedBy && closed.data.closedAt);

    // Reopening returns exact original closed record
    const reopen = await httpReq(port, "POST", "/api/finance/day-close", { day: "2026-11-22" }, adminCookie);
    assert.equal(reopen.data.closed, true);
    assert.equal(reopen.data.closedAt, closed.data.closedAt);
  });
});
