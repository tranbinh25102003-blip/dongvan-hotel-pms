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

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); }
  };
}

function httpJson(port, method, reqPath, body = null, cookie = "") {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: reqPath,
      method,
      headers: {
        "Accept": "application/json",
        ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        ...(cookie ? { "Cookie": cookie } : {})
      }
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch {}
        const setCookie = res.headers["set-cookie"] || [];
        resolve({ status: res.statusCode, data, setCookie });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("Deposit Waitlist Holds — Core Engine", () => {
  it("sanitizes hold records, deduplicates & sorts rooms, rejects Dorm and invalid dates", () => {
    const badDorm = Core.sanitizeDepositHold({
      groupName: "Đoàn thử",
      roomIds: ["DORM"],
      checkin: "2026-12-10",
      checkout: "2026-12-12"
    });
    assert.equal(badDorm.ok, false);

    const badDates = Core.sanitizeDepositHold({
      groupName: "Đoàn thử",
      roomIds: ["101"],
      checkin: "2026-12-12",
      checkout: "2026-12-12"
    });
    assert.equal(badDates.ok, false);

    const okRes = Core.sanitizeDepositHold({
      groupName: "  Đoàn Vietravel  ",
      phone: "0912345678",
      roomIds: ["201", "101", "DORM", "101", "102"],
      checkin: "2026-12-10",
      checkout: "2026-12-12",
      totalAmount: "4.500.000",
      channelKey: "tour"
    });
    assert.equal(okRes.ok, true);
    assert.deepEqual(okRes.hold.roomIds, ["101", "102", "201"]);
    assert.equal(okRes.hold.totalAmount, 4500000);
    assert.equal(okRes.hold.status, "waiting");
  });

  it("splits multi-room totalAmount with 0 VND rounding drift and auto-generates shared bookingCode", () => {
    const holdRes = Core.sanitizeDepositHold({
      id: "hold_split_test",
      groupName: "Đoàn 3 phòng",
      phone: "0988000111",
      roomIds: ["101", "102", "104"],
      checkin: "2026-12-15",
      checkout: "2026-12-17",
      totalAmount: 10000000
    });
    assert.equal(holdRes.ok, true);
    const built = Core.buildBookingsFromDepositHold(holdRes.hold, "Ngọc");
    assert.equal(built.ok, true);
    assert.equal(built.bookings.length, 3);
    assert.deepEqual(built.bookings.map((b) => b.totalAmount), [3333334, 3333333, 3333333]);
    assert.equal(built.bookings.reduce((s, b) => s + b.totalAmount, 0), 10000000);
    assert.equal(built.bookings.every((b) => b.paidAmount === 0), true);
    assert.ok(built.sharedBookingCode.length >= 4);
    assert.equal(built.bookings.every((b) => b.bookingCode === built.sharedBookingCode), true);
  });

  it("evaluates competing holds dynamically and flags conflicts once 1 group books", () => {
    const hA = Core.sanitizeDepositHold({
      id: "hA", groupName: "Đoàn A", phone: "0901111111",
      roomIds: ["101", "102"], checkin: "2026-12-20", checkout: "2026-12-22"
    }).hold;
    const hB = Core.sanitizeDepositHold({
      id: "hB", groupName: "Đoàn B", phone: "0902222222",
      roomIds: ["101", "104"], checkin: "2026-12-20", checkout: "2026-12-22"
    }).hold;

    const mapBefore = Core.getWaitingHoldsByCell([hA, hB], [], 2026, 11);
    assert.equal(mapBefore.get("101|2026-12-20").length, 2);
    assert.equal(mapBefore.get("102|2026-12-20").length, 1);
    assert.equal(mapBefore.get("104|2026-12-21").length, 1);

    const bk101 = Core.sanitizeBookingRecord({
      roomId: "101", checkin: "2026-12-20", checkout: "2026-12-22",
      guestName: "Đoàn A", channelKey: "zalo", sourceName: "Zalo", totalAmount: 1200000, paidAmount: 0
    }).record;

    const evB = Core.evaluateDepositHoldStatus(hB, [bk101]);
    assert.equal(evB.hasConflict, true);
    assert.equal(evB.canPromote, false);
    assert.deepEqual(evB.conflictedRooms.map((c) => c.roomId), ["101"]);
    assert.deepEqual(evB.availableRoomIds, ["104"]);
  });

  it("supports full lifecycle in LocalStorage createBookingStore", () => {
    const store = Core.createBookingStore(createMemoryStorage(), { seedOnEmpty: false });
    store.load();

    const sA = store.saveDepositHold({
      groupName: "Đoàn Local A", phone: "0901000001",
      roomIds: ["101", "102"], checkin: "2026-12-10", checkout: "2026-12-12", totalAmount: 2400000
    }, { actorName: "Ngọc" });
    const sB = store.saveDepositHold({
      groupName: "Đoàn Local B", phone: "0901000002",
      roomIds: ["101", "104"], checkin: "2026-12-10", checkout: "2026-12-12", totalAmount: 2600000
    }, { actorName: "Ngọc" });
    assert.equal(sA.ok, true);
    assert.equal(sB.ok, true);
    assert.equal(store.getBookings().length, 0);

    const promA = store.promoteDepositHold(sA.hold.id, { actorName: "Ngọc" });
    assert.equal(promA.ok, true);
    assert.equal(promA.createdBookings.length, 2);
    assert.equal(store.getBookings().length, 2);

    // Double-click idempotency
    const promA2 = store.promoteDepositHold(sA.hold.id, { actorName: "Ngọc" });
    assert.equal(promA2.ok, true);
    assert.equal(promA2.idempotentHit, true);
    assert.equal(store.getBookings().length, 2);

    // Competing Group B must fail cleanly with HOLD_CONFLICT and create ZERO bookings
    const promB = store.promoteDepositHold(sB.hold.id, { actorName: "Ngọc" });
    assert.equal(promB.ok, false);
    assert.equal(promB.code, "HOLD_CONFLICT");
    assert.equal(store.getBookings().length, 2);
  });
});

describe("Deposit Waitlist Holds — SQLite Store, Atomic Promote, RBAC & Backup/Restore", () => {
  it("keeps competing holds, promotes atomically with 0 partial bookings, enforces housekeeping 403, and survives backup/restore", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pms-holds-test-"));
    const dbPath = path.join(tmpDir, "test.sqlite");
    const srv = createPmsServer({
      dbPath,
      seedOnEmpty: false,
      authRequired: true,
      host: "127.0.0.1",
      port: 0
    });

    await new Promise((r) => srv.server.listen(0, "127.0.0.1", r));
    const port = srv.server.address().port;

    try {
      // Create reception & housekeeping accounts via super_admin
      const managerLogin = await httpJson(port, "POST", "/api/auth/login", { username: "tranbinh25102003", passcode: "2510" });
      assert.equal(managerLogin.status, 200);
      const adminCookie = managerLogin.setCookie.map((c) => c.split(";")[0]).join("; ");

      await httpJson(port, "POST", "/api/accounts", {
        username: "letan_test", staffName: "Lễ tân Test", role: "reception", passcode: "1111"
      }, adminCookie);
      await httpJson(port, "POST", "/api/accounts", {
        username: "buong_test", staffName: "Buồng Test", role: "housekeeping", passcode: "2222"
      }, adminCookie);

      const recLogin = await httpJson(port, "POST", "/api/auth/login", { username: "letan_test", passcode: "1111" });
      const recCookie = recLogin.setCookie.map((c) => c.split(";")[0]).join("; ");
      const hkLogin = await httpJson(port, "POST", "/api/auth/login", { username: "buong_test", passcode: "2222" });
      const hkCookie = hkLogin.setCookie.map((c) => c.split(";")[0]).join("; ");

      // 1. Add 3 competing groups onto overlapping vacant rooms (P.101 shared by all 3!)
      const h1 = await httpJson(port, "POST", "/api/holds", {
        hold: {
          groupName: "Đoàn Sao Việt", phone: "0911111111", tourName: "Sao Việt Travel",
          roomIds: ["101", "102"], checkin: "2026-12-20", checkout: "2026-12-22", totalAmount: 3000000
        }
      }, recCookie);
      const h2 = await httpJson(port, "POST", "/api/holds", {
        hold: {
          groupName: "Đoàn Hà Giang Xanh", phone: "0922222222", tourName: "HGX Tour",
          roomIds: ["101", "104"], checkin: "2026-12-20", checkout: "2026-12-22", totalAmount: 3200000
        }
      }, recCookie);
      const h3 = await httpJson(port, "POST", "/api/holds", {
        hold: {
          groupName: "Đoàn Mùa Hoa", phone: "0933333333",
          roomIds: ["101"], checkin: "2026-12-21", checkout: "2026-12-22", totalAmount: 900000
        }
      }, recCookie);

      assert.equal(h1.status, 200);
      assert.equal(h2.status, 200);
      assert.equal(h3.status, 200);

      // Verify holds do NOT create bookings or touch finance/AR
      const stateBefore = await httpJson(port, "GET", "/api/state", null, recCookie);
      assert.equal(stateBefore.data.bookings.length, 0);
      assert.equal(stateBefore.data.depositHolds.length, 3);
      assert.equal(stateBefore.data.financeState.transactions.length, 0);

      // 2. Strict RBAC: housekeeping gets depositHolds: [] and 403 on all hold mutations!
      const hkState = await httpJson(port, "GET", "/api/state", null, hkCookie);
      assert.deepEqual(hkState.data.depositHolds, []);
      const hkPost = await httpJson(port, "POST", "/api/holds", {
        hold: { groupName: "Illegal", roomIds: ["106"], checkin: "2026-12-20", checkout: "2026-12-21" }
      }, hkCookie);
      assert.equal(hkPost.status, 403);
      const hkPromote = await httpJson(port, "POST", `/api/holds/${h1.data.hold.id}/promote`, {}, hkCookie);
      assert.equal(hkPromote.status, 403);
      const hkDel = await httpJson(port, "DELETE", `/api/holds/${h1.data.hold.id}`, {}, hkCookie);
      assert.equal(hkDel.status, 403);

      // 3. 1-click promote Group 1 (P.101 & P.102)
      const prom1 = await httpJson(port, "POST", `/api/holds/${h1.data.hold.id}/promote`, {}, recCookie);
      assert.equal(prom1.status, 200);
      assert.equal(prom1.data.ok, true);
      assert.equal(prom1.data.createdBookings.length, 2);
      assert.equal(prom1.data.createdBookings.every((b) => b.paidAmount === 0), true);
      assert.equal(prom1.data.hold.status, "promoted");

      // Double-click retry is idempotent
      const prom1Retry = await httpJson(port, "POST", `/api/holds/${h1.data.hold.id}/promote`, {}, recCookie);
      assert.equal(prom1Retry.status, 200);
      assert.equal(prom1Retry.data.idempotentHit, true);

      // 4. Group 2 tries to promote while P.101 is taken -> 409 HOLD_CONFLICT & ZERO partial bookings on P.104!
      const prom2Conflict = await httpJson(port, "POST", `/api/holds/${h2.data.hold.id}/promote`, {}, recCookie);
      assert.equal(prom2Conflict.status, 409);
      assert.equal(prom2Conflict.data.code, "HOLD_CONFLICT");
      assert.deepEqual(prom2Conflict.data.conflictedRooms.map((c) => c.roomId), ["101"]);

      const stateMid = await httpJson(port, "GET", "/api/state", null, recCookie);
      assert.equal(stateMid.data.bookings.length, 2); // STILL 2 (P.104 was NOT partially booked!)
      // Both competing holds remain preserved with their phone numbers!
      const savedH2 = stateMid.data.depositHolds.find((x) => x.id === h2.data.hold.id);
      const savedH3 = stateMid.data.depositHolds.find((x) => x.id === h3.data.hold.id);
      assert.equal(savedH2.phone, "0922222222");
      assert.equal(savedH3.phone, "0933333333");
      assert.equal(Core.evaluateDepositHoldStatus(savedH2, stateMid.data.bookings).hasConflict, true);
      assert.equal(Core.evaluateDepositHoldStatus(savedH3, stateMid.data.bookings).hasConflict, true);

      // 5. Reassign Group 2 from [101, 104] -> [106, 104] and promote cleanly!
      const updH2 = await httpJson(port, "POST", "/api/holds", {
        hold: { ...savedH2, roomIds: ["104", "106"] }
      }, recCookie);
      assert.equal(updH2.status, 200);
      const prom2Ok = await httpJson(port, "POST", `/api/holds/${savedH2.id}/promote`, {}, recCookie);
      assert.equal(prom2Ok.status, 200);
      assert.equal(prom2Ok.data.createdBookings.length, 2);

      // 6. Backup & Restore preserves depositHolds cleanly
      const backupRes = await httpJson(port, "GET", "/api/backup/export", null, adminCookie);
      assert.equal(backupRes.status, 200);
      assert.equal(backupRes.data.backup.depositHolds.length, 3);

      // Delete Group 3, then restore backup -> Group 3 comes back!
      const delH3 = await httpJson(port, "DELETE", `/api/holds/${savedH3.id}`, {}, recCookie);
      assert.equal(delH3.status, 200);
      const afterDel = await httpJson(port, "GET", "/api/state", null, recCookie);
      assert.equal(afterDel.data.depositHolds.length, 2);

      const restRes = await httpJson(port, "POST", "/api/import", { rawPayload: backupRes.data.backup }, adminCookie);
      assert.equal(restRes.status, 200);
      const afterRestore = await httpJson(port, "GET", "/api/state", null, recCookie);
      assert.equal(afterRestore.data.depositHolds.length, 3);
      assert.ok(afterRestore.data.depositHolds.some((x) => x.id === savedH3.id && x.phone === "0933333333"));
    } finally {
      await new Promise((r) => srv.server.close(r));
      if (srv.store && typeof srv.store.close === "function") srv.store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
