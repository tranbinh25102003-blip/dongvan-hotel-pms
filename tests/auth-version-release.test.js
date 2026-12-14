"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const Core = require("../pms-core.js");
const { createPmsServer } = require("../server/index.js");
const { migrateJsonToSqlite } = require("../scripts/migrate-json-to-sqlite.js");

function listenRandom(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function listenFixed(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(port));
  });
}

function readFirstSseEvent(url, cookieHeader, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, {
      headers: cookieHeader ? { Cookie: cookieHeader } : {}
    }, (res) => {
      if (res.statusCode !== 200) {
        let body = "";
        res.on("data", (c) => { body += c.toString("utf8"); });
        res.on("end", () => resolve({ status: res.statusCode, body }));
        return;
      }
      let buf = "";
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error("SSE timeout"));
      }, timeoutMs);
      res.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const idx = buf.indexOf("\n\n");
        if (idx >= 0) {
          clearTimeout(timer);
          req.destroy();
          resolve({ status: 200, raw: buf.slice(0, idx) });
        }
      });
    });
    req.on("error", (err) => {
      if (err.code !== "ECONNRESET") reject(err);
    });
  });
}

describe("Suite 10: Production Auth (API + SSE), Persistent Deploy Sessions, Live Versioning & Reconciliation", () => {
  let tmpDir;
  let dbPath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pms-auth-ver-"));
    dbPath = path.join(tmpDir, "hotel-prod.sqlite");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("blocks unauthenticated API and SSE /api/events with 401 while keeping /api/health and /api/version PII-free", async () => {
    const srv = createPmsServer({
      dbPath,
      seedOnEmpty: true,
      authRequired: true,
      authPasscode: "dongvan2026",
      appVersion: "1.2.0-A",
      buildId: "build-AAA"
    });
    const port = await listenRandom(srv.server);
    const base = `http://127.0.0.1:${port}`;
    try {
      const healthRes = await fetch(`${base}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.appVersion, "1.2.0-A");
      assert.equal(health.buildId.startsWith("build-AAA"), true);
      assert.equal(health.authRequired, true);
      assert.equal(health.authConfigured, true);
      assert.equal(health.bookings, undefined, "Health endpoint must never leak guest bookings");

      const verRes = await fetch(`${base}/api/version`);
      assert.equal(verRes.status, 200);
      const ver = await verRes.json();
      assert.equal(ver.appVersion, "1.2.0-A");

      const stateUnauth = await fetch(`${base}/api/state`);
      assert.equal(stateUnauth.status, 401);

      const postUnauth = await fetch(`${base}/api/bookings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomId: "101", checkin: "2026-11-25", checkout: "2026-11-26", guestName: "Hacker" })
      });
      assert.equal(postUnauth.status, 401);

      // SSE must ALSO reject unauthenticated clients!
      const sseUnauth = await readFirstSseEvent(`${base}/api/events`, null);
      assert.equal(sseUnauth.status, 401);
    } finally {
      await srv.closeAll();
    }
  });

  it("fails closed with 503 AUTH_NOT_CONFIGURED when authRequired is true without passcode/users", async () => {
    const srv = createPmsServer({
      dbPath,
      seedOnEmpty: false,
      authRequired: true,
      authPasscode: ""
    });
    const port = await listenRandom(srv.server);
    const base = `http://127.0.0.1:${port}`;
    try {
      const stateRes = await fetch(`${base}/api/state`);
      assert.equal(stateRes.status, 503);
      const body = await stateRes.json();
      assert.equal(body.code, "AUTH_NOT_CONFIGURED");
    } finally {
      await srv.closeAll();
    }
  });

  it("preserves login session cookie AND saved bookings across A -> B server upgrade/restart", async () => {
    // 1. Start Server Version A
    const srvA = createPmsServer({
      dbPath,
      seedOnEmpty: false,
      authRequired: true,
      authPasscode: "dongvan2026",
      appVersion: "1.2.0-A",
      buildId: "rel-A"
    });
    const port = await listenRandom(srvA.server);
    const base = `http://127.0.0.1:${port}`;
    let cookie = "";
    let createdId = "";

    try {
      // Wrong password rejected
      const badLogin = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ staffName: "Ngọc", passcode: "wrong-pass" })
      });
      assert.equal(badLogin.status, 401);

      // Valid login returns HttpOnly session cookie
      const okLogin = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ staffName: "Ngọc", passcode: "dongvan2026" })
      });
      assert.equal(okLogin.status, 200);
      const setCookie = okLogin.headers.get("set-cookie") || "";
      assert.match(setCookie, /pms_session=/);
      assert.match(setCookie, /HttpOnly/i);
      cookie = setCookie.split(";")[0];

      // Authenticated SSE receives version A
      const sseA = await readFirstSseEvent(`${base}/api/events`, cookie);
      assert.equal(sseA.status, 200);
      assert.match(sseA.raw, /1\.2\.0-A/);

      // Save a real booking on Server A
      const saveRes = await fetch(`${base}/api/bookings`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({
          booking: {
            roomId: "203",
            checkin: "2026-12-01",
            checkout: "2026-12-03",
            channelKey: "booking",
            sourceName: "Booking.com",
            guestName: "Khách Test Bền Vững",
            phone: "0912345678",
            totalAmount: 2400000,
            paidAmount: 1000000,
            mergeBed: true,
            confirmedBy: "Ngọc"
          },
          idempotencyKey: "idem_persist_ab_1"
        })
      });
      assert.equal(saveRes.status, 200);
      const saved = await saveRes.json();
      assert.equal(saved.ok, true);
      createdId = saved.booking.id;

      // Cross-origin CSRF attempt rejected even with valid cookie
      const csrfRes = await fetch(`${base}/api/bookings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: "https://attacker.example"
        },
        body: JSON.stringify({ roomId: "101", checkin: "2026-12-05", checkout: "2026-12-06", guestName: "CSRF" })
      });
      assert.equal(csrfRes.status, 403);
    } finally {
      await srvA.closeAll();
    }

    // 2. Restart with Server Version B on SAME SQLite DB (cookie issued by Server A must remain valid!)
    const srvB = createPmsServer({
      dbPath,
      seedOnEmpty: false,
      authRequired: true,
      authPasscode: "dongvan2026",
      appVersion: "1.2.1-B",
      buildId: "rel-B"
    });
    const portB = await listenRandom(srvB.server);
    const baseB = `http://127.0.0.1:${portB}`;

    try {
      // Exact same cookie from Version A MUST still work without re-login!
      const stateBRes = await fetch(`${baseB}/api/state`, { headers: { Cookie: cookie } });
      assert.equal(stateBRes.status, 200);
      const stateB = await stateBRes.json();
      assert.equal(stateB.appVersion, "1.2.1-B");
      assert.equal(stateB.user.staffName, "Ngọc");
      const found = stateB.bookings.find((b) => b.id === createdId);
      assert.ok(found, "Booking saved on Version A must survive deploy to Version B");
      assert.equal(found.paidAmount, 1000000);
      assert.equal(found.mergeBed, true);

      // SSE on Version B immediately broadcasts new buildId
      const sseB = await readFirstSseEvent(`${baseB}/api/events`, cookie);
      assert.equal(sseB.status, 200);
      assert.match(sseB.raw, /1\.2\.1-B/);
      assert.match(sseB.raw, /rel-B/);
    } finally {
      await srvB.closeAll();
    }
  });

  it("migrates PC backup JSON to SQLite with 100% exact reconciliation on counts, totals, and Dorm slots", () => {
    const sample = Core.createSampleBookings("2026-11-21");
    const jsonPath = path.join(tmpDir, "pc-ledger.json");
    fs.writeFileSync(jsonPath, JSON.stringify({ exportedAt: new Date().toISOString(), bookings: sample }, null, 2), "utf8");

    const dry = migrateJsonToSqlite({ inputPath: jsonPath, dbPath, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.reconciliation.exactMatch, true);
    assert.equal(dry.reconciliation.source.bookingCount, sample.length);

    const migrated = migrateJsonToSqlite({ inputPath: jsonPath, dbPath, dryRun: false });
    assert.equal(migrated.ok, true);
    assert.equal(migrated.migrated, true);
    assert.equal(migrated.reconciliation.exactMatch, true);
    assert.deepEqual(migrated.reconciliation.source, migrated.reconciliation.target);
    assert.ok(migrated.reconciliation.target.dormTotalSlots > 0, "Dorm slots must be reconciled");
  });
});
