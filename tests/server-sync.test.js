"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const Core = require("../pms-core.js");
const { createPmsServer } = require("../server/index.js");
const { migrateJsonToSqlite } = require("../scripts/migrate-json-to-sqlite.js");

function httpJson(baseUrl, method, reqPath, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const data = body !== undefined ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: {
        "Accept": "application/json",
        ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {})
      }
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

function openSseClient(baseUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL("/api/events", baseUrl);
    const events = [];
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: "GET" }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buf += chunk;
        let sep;
        while ((sep = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          if (block.startsWith(":")) continue;
          let eventName = "message";
          let dataLine = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            if (line.startsWith("data:")) dataLine += line.slice(5).trim();
          }
          if (dataLine) {
            events.push({ event: eventName, data: JSON.parse(dataLine), receivedAt: Date.now() });
          }
        }
      });
      resolve({
        events,
        close: () => { try { req.destroy(); } catch {} }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

describe("09. Shared SQLite Server, REST API, SSE Realtime & Safe Migration", () => {
  let tmpDir;
  let dbPath;
  let srv;
  let baseUrl;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dongvan-pms-srv-"));
    dbPath = path.join(tmpDir, "test.sqlite");
    srv = createPmsServer({ dbPath, seedOnEmpty: false });
    await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
    const addr = srv.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (srv) await srv.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("serves health check & initial empty SQLite state cleanly", async () => {
    const health = await httpJson(baseUrl, "GET", "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.backend, "sqlite");

    const state = await httpJson(baseUrl, "GET", "/api/state");
    assert.equal(state.status, 200);
    assert.equal(state.body.ok, true);
    assert.deepEqual(state.body.bookings, []);
  });

  it("enforces server-side idempotency, blocks concurrent overbooking on same room & Dorm slot, and emits SSE ONLY after commit", async () => {
    const sse = await openSseClient(baseUrl);
    await new Promise((r) => setTimeout(r, 80));
    const initialCount = sse.events.length;

    // 1. Idempotency: double submit with same idempotencyKey creates ONLY 1 booking & 1 SSE event
    const idemKey = "srv_idem_101";
    const [r1, r2] = await Promise.all([
      httpJson(baseUrl, "POST", "/api/bookings", {
        idempotencyKey: idemKey,
        booking: {
          roomId: "101", checkin: "2026-12-01", checkout: "2026-12-03",
          channelKey: "booking", sourceName: "Booking.com", guestName: "Nguyễn Văn A",
          totalAmount: 1800000, paidAmount: 500000, confirmedBy: "Ngọc"
        }
      }),
      httpJson(baseUrl, "POST", "/api/bookings", {
        idempotencyKey: idemKey,
        booking: {
          roomId: "101", checkin: "2026-12-01", checkout: "2026-12-03",
          channelKey: "booking", sourceName: "Booking.com", guestName: "Nguyễn Văn A",
          totalAmount: 1800000, paidAmount: 500000, confirmedBy: "Ngọc"
        }
      })
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r1.body.booking.id, r2.body.booking.id);

    // 2. Concurrent booking for SAME room 102 from 2 devices -> ONLY ONE succeeds
    const [c1, c2] = await Promise.all([
      httpJson(baseUrl, "POST", "/api/bookings", {
        idempotencyKey: "race_pc_102",
        booking: {
          roomId: "102", checkin: "2026-12-01", checkout: "2026-12-02",
          channelKey: "agoda", sourceName: "Agoda", guestName: "PC Guest",
          totalAmount: 900000, paidAmount: 0, mergeBed: true, confirmedBy: "Tường Vi"
        }
      }),
      httpJson(baseUrl, "POST", "/api/bookings", {
        idempotencyKey: "race_mob_102",
        booking: {
          roomId: "102", checkin: "2026-12-01", checkout: "2026-12-02",
          channelKey: "zalo", sourceName: "Zalo", guestName: "Mobile Guest",
          totalAmount: 900000, paidAmount: 0, confirmedBy: "Trần Bình"
        }
      })
    ]);
    const okCount = [c1, c2].filter((x) => x.status === 200 && x.body.ok).length;
    const conflictCount = [c1, c2].filter((x) => x.status === 409 && x.body.code === "CONFLICT_OVERBOOKING").length;
    assert.equal(okCount, 1, "Exactly one device must win room 102");
    assert.equal(conflictCount, 1, "Second device must receive 409 CONFLICT_OVERBOOKING");

    // 3. Concurrent Dorm Slot 4 booking -> ONLY ONE succeeds
    const [d1, d2] = await Promise.all([
      httpJson(baseUrl, "POST", "/api/bookings", {
        idempotencyKey: "race_dorm_1",
        booking: {
          roomId: "DORM", checkin: "2026-12-01", checkout: "2026-12-02",
          channelKey: "tour", sourceName: "Tour A", guestName: "HDV 1", slots: [4],
          totalAmount: 200000, paidAmount: 200000, confirmedBy: "Lan Anh"
        }
      }),
      httpJson(baseUrl, "POST", "/api/bookings", {
        idempotencyKey: "race_dorm_2",
        booking: {
          roomId: "DORM", checkin: "2026-12-01", checkout: "2026-12-02",
          channelKey: "tour", sourceName: "Tour B", guestName: "HDV 2", slots: [4],
          totalAmount: 200000, paidAmount: 0, confirmedBy: "Trần Minh"
        }
      })
    ]);
    assert.equal([d1, d2].filter((x) => x.status === 200).length, 1);
    assert.equal([d1, d2].filter((x) => x.status === 409 && x.body.code === "CONFLICT_OVERBOOKING").length, 1);

    // 4. Stale revision conflict on concurrent edit returns 409 + currentBooking
    const bkId = r1.body.booking.id;
    const upd1 = await httpJson(baseUrl, "POST", "/api/bookings", {
      expectedRevision: 1,
      booking: { ...r1.body.booking, paidAmount: 1800000, confirmedBy: "Trần Minh" }
    });
    assert.equal(upd1.status, 200);
    assert.equal(upd1.body.booking.revision, 2);

    const staleUpd = await httpJson(baseUrl, "POST", "/api/bookings", {
      expectedRevision: 1,
      booking: { ...r1.body.booking, notes: "Stale mobile draft" }
    });
    assert.equal(staleUpd.status, 409);
    assert.equal(staleUpd.body.code, "CONFLICT_STALE_EDIT");
    assert.equal(staleUpd.body.currentBooking.revision, 2);
    assert.equal(staleUpd.body.currentBooking.paidAmount, 1800000);

    await new Promise((r) => setTimeout(r, 120));
    const stateChanges = sse.events.slice(initialCount).filter((e) => e.event === "state_changed");
    // Exactly 4 commits succeeded (101 create, 102 create, dorm create, 101 update); 0 SSE for rejected conflicts
    assert.equal(stateChanges.length, 4, `Expected 4 committed SSE broadcasts, got ${stateChanges.length}`);
    sse.close();
  });

  it("supports safe JSON-to-SQLite migration with dry-run, backup creation, and idempotent re-run", () => {
    const sampleJsonPath = path.join(tmpDir, "backup-sample.json");
    const migDbPath = path.join(tmpDir, "migrated.sqlite");
    const sample = Core.createSampleBookings("2026-12-01");
    fs.writeFileSync(sampleJsonPath, JSON.stringify({ version: 2, bookings: sample }), "utf8");

    // 1. Dry-run must validate without creating DB
    const dry = migrateJsonToSqlite({ inputPath: sampleJsonPath, dbPath: migDbPath, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.bookingCount, sample.length);
    assert.equal(fs.existsSync(migDbPath), false);

    // 2. Actual migration
    const run1 = migrateJsonToSqlite({ inputPath: sampleJsonPath, dbPath: migDbPath });
    assert.equal(run1.ok, true);
    assert.equal(run1.migrated, true);
    assert.equal(run1.bookingCount, sample.length);

    // 3. Re-running with same data is idempotent and creates a backup of existing SQLite DB
    const run2 = migrateJsonToSqlite({ inputPath: sampleJsonPath, dbPath: migDbPath });
    assert.equal(run2.ok, true);
    assert.equal(run2.skippedIdempotent, true);
    assert.ok(run2.backupCreated && fs.existsSync(run2.backupCreated));
  });
});
