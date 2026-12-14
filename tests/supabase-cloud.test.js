"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const vm = require("node:vm");
const Core = require("../pms-core.js");

const ROOT_DIR = path.resolve(__dirname, "..");

function listenRandom(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function createMockSupabaseServer() {
  let storeVersion = 1;
  let bookings = [];
  let auditLogs = [];
  let autoBackups = [];
  const validToken = "jwt_valid_token_1";
  const refreshedToken = "jwt_refreshed_token_2";
  const validRefresh = "refresh_token_abc";

  const server = http.createServer((req, res) => {
    const urlObj = new URL(req.url, "http://127.0.0.1");
    let bodyText = "";
    req.on("data", (c) => { bodyText += c.toString("utf8"); });
    req.on("end", () => {
      const body = bodyText ? JSON.parse(bodyText) : {};
      const send = (code, obj) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };

      if (urlObj.pathname === "/auth/v1/token") {
        const grant = urlObj.searchParams.get("grant_type");
        if (grant === "password") {
          if (body.email === "letan@dongvanhotel.vn" && body.password === "Dongvan2026!") {
            return send(200, { access_token: validToken, refresh_token: validRefresh, expires_in: 3600 });
          }
          return send(400, { error: "invalid_grant" });
        }
        if (grant === "refresh_token" && body.refresh_token === validRefresh) {
          return send(200, { access_token: refreshedToken, refresh_token: validRefresh, expires_in: 3600 });
        }
        return send(401, { error: "invalid_refresh" });
      }

      if (urlObj.pathname === "/auth/v1/logout") {
        return send(200, { ok: true });
      }

      if (urlObj.pathname.startsWith("/rest/v1/rpc/")) {
        const authHdr = req.headers.authorization || "";
        if (authHdr !== `Bearer ${validToken}` && authHdr !== `Bearer ${refreshedToken}`) {
          return send(401, { message: "AUTH_REQUIRED" });
        }
        const rpc = urlObj.pathname.replace("/rest/v1/rpc/", "");
        if (rpc === "pms_get_state" || rpc === "pms_control_get_state") {
          return send(200, {
            ok: true,
            storeVersion,
            bookings,
            auditLogs,
            autoBackups,
            hasRollbackBackup: bookings.length > 0,
            serverTime: new Date().toISOString()
          });
        }
        if (rpc === "pms_save_booking") {
          const bk = { ...body.p_booking, id: body.p_booking.id || `bk_${Date.now()}`, revision: 1 };
          bookings = [...bookings.filter((x) => x.id !== bk.id), bk];
          storeVersion += 1;
          return send(200, { ok: true, isUpdate: false, booking: bk, bookings, storeVersion });
        }
        if (rpc === "pms_delete_booking") {
          bookings = bookings.filter((x) => x.id !== body.p_booking_id);
          storeVersion += 1;
          return send(200, { ok: true, bookings, storeVersion });
        }
      }
      send(404, { error: "not_found" });
    });
  });

  return { server };
}

function loadSupabaseAdapterInSandbox(mockUrl) {
  const memStorage = new Map();
  const sandbox = {
    PMSCore: Core,
    fetch: global.fetch,
    AbortController: global.AbortController,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    console,
    navigator: { onLine: true },
    location: { protocol: "https:", reload: () => {} },
    document: { hidden: false, addEventListener: () => {} },
    addEventListener: () => {},
    localStorage: {
      getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
      setItem: (k, v) => memStorage.set(k, String(v)),
      removeItem: (k) => memStorage.delete(k)
    }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const code = fs.readFileSync(path.join(ROOT_DIR, "pms-supabase.js"), "utf8");
  vm.runInNewContext(code, sandbox, { filename: "pms-supabase.js" });
  const client = sandbox.PMSSupabase.createSupabaseClient({
    url: mockUrl,
    anonKey: "sb_publishable_test_key",
    hotelEmail: "letan@dongvanhotel.vn"
  });
  return { client, sandbox, memStorage };
}

describe("Suite 11: Supabase Cloud Mode (RLS Schema, Auth, Atomic RPCs & Strict Offline Guard)", () => {
  it("verifies supabase/schema.sql enforces RLS on all 4 tables, advisory locks, Realtime, and all 6 RPCs", () => {
    const sql = fs.readFileSync(path.join(ROOT_DIR, "supabase", "schema.sql"), "utf8");
    for (const tbl of ["pms_bookings", "pms_audit_logs", "pms_auto_backups", "pms_meta"]) {
      assert.match(sql, new RegExp(`ALTER TABLE public\\.${tbl} ENABLE ROW LEVEL SECURITY`, "i"));
    }
    assert.match(sql, /pg_advisory_xact_lock\(/);
    assert.match(sql, /ALTER PUBLICATION supabase_realtime ADD TABLE public\.pms_meta/i);
    for (const fn of ["pms_get_state", "pms_save_booking", "pms_delete_booking", "pms_replace_all", "pms_rollback_last", "pms_restore_autobackup"]) {
      assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\(`, "i"));
    }
    assert.match(sql, /SECURITY DEFINER\s+SET search_path = public, auth/i);
    assert.match(sql, /GRANT SELECT ON TABLE public\.pms_meta TO authenticated/i);
    assert.match(sql, /ALTER TABLE public\.pms_meta REPLICA IDENTITY FULL/i);
    assert.doesNotMatch(sql, /\bv_existing\s+RECORD\b/i, "Must not use unassigned v_existing RECORD in pms_save_booking");
  });

  it("requires login before reading data, commits via authenticated RPC, and strictly blocks offline writes without localStorage fallback", async () => {
    const mock = createMockSupabaseServer();
    const port = await listenRandom(mock.server);
    const mockUrl = `http://127.0.0.1:${port}`;
    try {
      const { client, sandbox, memStorage } = loadSupabaseAdapterInSandbox(mockUrl);

      // 1. Before login -> auth_required, empty bookings
      const initRes = await client.init();
      assert.equal(initRes.authRequired, true);
      assert.equal(initRes.authenticated, false);
      assert.equal(client.getStatus().connectionStatus, "auth_required");

      // 2. Wrong password rejected
      const bad = await client.login("Ngọc", "wrong");
      assert.equal(bad.ok, false);

      // 3. Valid login succeeds & connects
      const okLogin = await client.login("Ngọc", "Dongvan2026!");
      assert.equal(okLogin.ok, true);
      assert.equal(okLogin.user.staffName, "Ngọc");
      assert.equal(client.getStatus().connectionStatus, "connected");

      // 4. Save booking commits via RPC
      const saved = await client.saveBooking({
        roomId: "102",
        checkin: "2026-12-10",
        checkout: "2026-12-12",
        channelKey: "booking",
        sourceName: "Booking.com",
        guestName: "Khách Supabase Test",
        phone: "0912345678",
        totalAmount: 1800000,
        paidAmount: 800000,
        mergeBed: true,
        confirmedBy: "Ngọc"
      }, { idempotencyKey: "idem_sb_1" });
      assert.equal(saved.ok, true);
      assert.equal(client.getBookings().length, 1);
      assert.equal(client.getBookings()[0].guestName, "Khách Supabase Test");

      // 5. Strict offline guard: NEVER writes to localStorage bookings & returns offline error
      sandbox.navigator.onLine = false;
      const offRes = await client.saveBooking({
        roomId: "104",
        checkin: "2026-12-10",
        checkout: "2026-12-11",
        guestName: "Offline Should Fail",
        totalAmount: 900000,
        paidAmount: 0
      });
      assert.equal(offRes.ok, false);
      assert.equal(offRes.code, "NETWORK_OFFLINE");
      assert.equal(memStorage.has(Core.STORAGE_KEY), false, "Must NEVER write bookings into separate localStorage ledger!");

      // 6. Logout clears session & local booking cache
      sandbox.navigator.onLine = true;
      await client.logout();
      assert.equal(client.getAuthState().authenticated, false);
      assert.equal(client.getBookings().length, 0);
    } finally {
      await new Promise((r) => mock.server.close(() => r()));
    }
  });

  it("delivers instant local commits (0 extra pms_get_state pull), pushes <80ms Phoenix Broadcast deltas to peers, and deduplicates concurrent token refreshes", async () => {
    let getStateCalls = 0;
    let refreshCalls = 0;
    let storeVersion = 1;
    let bookings = [];
    const validToken = "jwt_tok_v1";
    const refreshedToken = "jwt_tok_v2";
    const validRefresh = "ref_tok_1";

    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url, "http://127.0.0.1");
      let bodyText = "";
      req.on("data", (c) => { bodyText += c.toString("utf8"); });
      req.on("end", () => {
        const body = bodyText ? JSON.parse(bodyText) : {};
        const send = (code, obj) => {
          res.writeHead(code, { "Content-Type": "application/json" });
          res.end(JSON.stringify(obj));
        };
        if (urlObj.pathname === "/auth/v1/token") {
          const grant = urlObj.searchParams.get("grant_type");
          if (grant === "password") {
            return send(200, { access_token: validToken, refresh_token: validRefresh, expires_in: 3600 });
          }
          if (grant === "refresh_token") {
            refreshCalls += 1;
            return setTimeout(() => send(200, { access_token: refreshedToken, refresh_token: validRefresh, expires_in: 3600 }), 30);
          }
        }
        if (urlObj.pathname === "/rest/v1/pms_meta") {
          return send(200, [{ value: { version: storeVersion, action: "UPDATE" } }]);
        }
        if (urlObj.pathname.startsWith("/rest/v1/rpc/")) {
          const rpc = urlObj.pathname.replace("/rest/v1/rpc/", "");
          if (rpc === "pms_get_state" || rpc === "pms_control_get_state") {
            getStateCalls += 1;
            return send(200, { ok: true, storeVersion, bookings, auditLogs: [], autoBackups: [], hasRollbackBackup: false });
          }
          if (rpc === "pms_save_booking") {
            const bk = { ...body.p_booking, id: body.p_booking.id || `bk_${Date.now()}`, revision: 1 };
            bookings = [...bookings.filter((x) => x.id !== bk.id), bk];
            storeVersion += 1;
            return send(200, { ok: true, isUpdate: false, booking: bk, bookings, storeVersion, auditEntry: { id: "a1", action: "CREATE", summary: "ok" } });
          }
        }
        send(404, { error: "not_found" });
      });
    });

    const port = await listenRandom(server);
    const mockUrl = `http://127.0.0.1:${port}`;

    // Shared in-memory Phoenix WebSocket bus connecting Client A (PC) and Client B (Mobile)
    const wsPeers = new Set();
    class MockPhoenixWebSocket {
      constructor() {
        this.readyState = 1;
        wsPeers.add(this);
        setTimeout(() => { if (this.onopen) this.onopen(); }, 5);
      }
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.event === "phx_join") {
          setTimeout(() => {
            if (this.onmessage) {
              this.onmessage({ data: JSON.stringify({ topic: msg.topic, event: "phx_reply", ref: msg.ref, payload: { status: "ok", response: {} } }) });
            }
          }, 5);
        } else if (msg.event === "broadcast") {
          // Relay broadcast immediately to all OTHER joined sockets (self: false)
          for (const peer of wsPeers) {
            if (peer !== this && peer.readyState === 1 && peer.onmessage) {
              peer.onmessage({ data: JSON.stringify({ topic: msg.topic, event: "broadcast", payload: msg.payload }) });
            }
          }
        }
      }
      close() {
        this.readyState = 3;
        wsPeers.delete(this);
      }
    }

    function createPeerClient() {
      const mem = new Map();
      const sb = {
        PMSCore: Core,
        fetch: global.fetch,
        AbortController: global.AbortController,
        WebSocket: MockPhoenixWebSocket,
        setTimeout,
        clearTimeout,
        setInterval: () => 0,
        clearInterval: () => {},
        console,
        navigator: { onLine: true },
        location: { protocol: "https:", reload: () => {} },
        document: { hidden: false, addEventListener: () => {} },
        addEventListener: () => {},
        localStorage: {
          getItem: (k) => (mem.has(k) ? mem.get(k) : null),
          setItem: (k, v) => mem.set(k, String(v)),
          removeItem: (k) => mem.delete(k)
        }
      };
      sb.window = sb;
      sb.globalThis = sb;
      const code = fs.readFileSync(path.join(ROOT_DIR, "pms-supabase.js"), "utf8");
      vm.runInNewContext(code, sb, { filename: "pms-supabase.js" });
      return {
        client: sb.PMSSupabase.createSupabaseClient({ url: mockUrl, anonKey: "k", hotelEmail: "letan@dongvanhotel.vn" }),
        mem
      };
    }

    try {
      const peerA = createPeerClient();
      const peerB = createPeerClient();

      await peerA.client.login("Ngọc", "Dongvan2026!");
      await peerB.client.login("Trần Bình", "Dongvan2026!");
      await new Promise((r) => setTimeout(r, 30)); // wait for mock phx_join replies

      assert.equal(peerA.client.getStatus().realtimeConnected, true);
      assert.equal(peerB.client.getStatus().realtimeConnected, true);

      const peerBEvents = [];
      peerB.client.subscribe((ev) => peerBEvents.push(ev));

      const pullsBeforeSave = getStateCalls;

      // Client A saves a booking -> must NOT trigger an extra pms_get_state pull AND must push instantly to Client B!
      const saveRes = await peerA.client.saveBooking({
        roomId: "201",
        checkin: "2026-12-15",
        checkout: "2026-12-17",
        channelKey: "zalo",
        sourceName: "Zalo HaGiang",
        tourName: "HaGiang",
        guestName: "Khách Realtime Instant",
        totalAmount: 1080000,
        includeVat: true,
        preVatAmount: 1000000,
        paidAmount: 500000
      });
      assert.equal(saveRes.ok, true);
      assert.equal(getStateCalls, pullsBeforeSave, "Commit must apply RPC response directly with 0 extra pms_get_state pulls!");

      // Client B receives lightweight STATE_CHANGED via Phoenix Broadcast (zero PII in broadcast) and pulls role-filtered state immediately!
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(peerB.client.getBookings().length, 1);
      assert.equal(peerB.client.getBookings()[0].guestName, "Khách Realtime Instant");
      assert.equal(peerB.client.getBookings()[0].includeVat, true);
      const remoteEv = peerBEvents.find((e) => e.type === "remote_change");
      assert.ok(remoteEv && remoteEv.remoteEvent);

      // Single-flight token refresh: expire Peer A's stored session & fire 3 concurrent pullLatest() calls -> ONLY 1 refresh HTTP call!
      const rawSess = JSON.parse(peerA.mem.get("ks_pms_supabase_session_v1"));
      rawSess.expires_at = Math.floor(Date.now() / 1000) - 10;
      peerA.mem.set("ks_pms_supabase_session_v1", JSON.stringify(rawSess));
      // Re-init a fresh client with expired token and trigger 2 concurrent operations
      const peerC = createPeerClient();
      peerC.mem.set("ks_pms_supabase_session_v1", JSON.stringify(rawSess));
      refreshCalls = 0;
      await Promise.all([peerC.client.init(), peerC.client.pullLatest()]);
      assert.equal(refreshCalls, 1, "Concurrent calls with expired token must share ONE single-flight refresh request!");
    } finally {
      await new Promise((r) => server.close(() => r()));
    }
  });

  it("syncs operating_costs_v1 across peers via Broadcast, postgres_changes WAL, AND sleep/offline version probe catch-up even when store_version did not change", async () => {
    let storeVersion = 5;
    let storedCostsRow = null;
    const wsPeers = new Set();

    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        const body = raw ? JSON.parse(raw) : {};
        const urlObj = new URL(req.url, "http://127.0.0.1");
        const send = (code, data) => {
          res.writeHead(code, { "Content-Type": "application/json" });
          res.end(JSON.stringify(data));
        };
        if (urlObj.pathname === "/auth/v1/token") {
          return send(200, {
            access_token: "tok_costs_1",
            refresh_token: "ref_costs_1",
            expires_in: 3600,
            user: { email: "letan@dongvanhotel.vn" }
          });
        }
        if (urlObj.pathname === "/rest/v1/rpc/pms_get_state" || urlObj.pathname === "/rest/v1/rpc/pms_control_get_state") {
          return send(200, { ok: true, storeVersion, bookings: [], auditLogs: [], autoBackups: [], hasRollbackBackup: false });
        }
        if (urlObj.pathname === "/rest/v1/pms_meta" && req.method === "POST") {
          storedCostsRow = {
            key: body.key,
            value: body.value,
            updated_at: body.updated_at || new Date().toISOString()
          };
          return send(201, [storedCostsRow]);
        }
        if (urlObj.pathname === "/rest/v1/pms_meta" && req.method === "GET") {
          const rows = [];
          const keyParam = urlObj.searchParams.get("key") || "";
          if (keyParam.includes("store_version")) {
            rows.push({ key: "store_version", value: { version: storeVersion, action: "SEED" }, updated_at: "2026-10-01T00:00:00.000Z" });
          }
          if (keyParam.includes("operating_costs_v1") && storedCostsRow) {
            rows.push(storedCostsRow);
          }
          return send(200, rows);
        }
        send(404, { error: "not_found" });
      });
    });

    const port = await listenRandom(server);
    const mockUrl = `http://127.0.0.1:${port}`;

    let lastJoinedSocket = null;
    class MockCostsSocket {
      constructor() {
        this.readyState = 1;
        this.dropBroadcast = false;
        wsPeers.add(this);
        lastJoinedSocket = this;
        setTimeout(() => { if (this.onopen) this.onopen(); }, 5);
      }
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.event === "phx_join") {
          setTimeout(() => {
            if (this.onmessage) {
              this.onmessage({ data: JSON.stringify({ topic: msg.topic, event: "phx_reply", ref: msg.ref, payload: { status: "ok", response: {} } }) });
            }
          }, 5);
        } else if (msg.event === "broadcast") {
          for (const peer of wsPeers) {
            if (peer !== this && !peer.dropBroadcast && peer.readyState === 1 && peer.onmessage) {
              peer.onmessage({ data: JSON.stringify({ topic: msg.topic, event: "broadcast", payload: msg.payload }) });
            }
          }
        }
      }
      close() {
        this.readyState = 3;
        wsPeers.delete(this);
      }
    }

    function createPeer() {
      const mem = new Map();
      const docListeners = {};
      const sb = {
        PMSCore: Core,
        fetch: global.fetch,
        AbortController: global.AbortController,
        WebSocket: MockCostsSocket,
        setTimeout,
        clearTimeout,
        setInterval: () => 0,
        clearInterval: () => {},
        console,
        navigator: { onLine: true },
        location: { protocol: "https:", reload: () => {} },
        document: {
          hidden: false,
          addEventListener: (ev, fn) => { docListeners[ev] = fn; }
        },
        addEventListener: () => {},
        localStorage: {
          getItem: (k) => (mem.has(k) ? mem.get(k) : null),
          setItem: (k, v) => mem.set(k, String(v)),
          removeItem: (k) => mem.delete(k)
        }
      };
      sb.window = sb;
      sb.globalThis = sb;
      const code = fs.readFileSync(path.join(ROOT_DIR, "pms-supabase.js"), "utf8");
      vm.runInNewContext(code, sb, { filename: "pms-supabase.js" });
      return {
        client: sb.PMSSupabase.createSupabaseClient({ url: mockUrl, anonKey: "k", hotelEmail: "letan@dongvanhotel.vn" }),
        docListeners
      };
    }

    try {
      const peerA = createPeer();
      const peerB = createPeer();
      await peerA.client.init();
      await peerB.client.init();
      await peerA.client.login("Ngọc", "Dongvan2026!");
      await peerB.client.login("Trần Bình", "Dongvan2026!");
      const sockB = lastJoinedSocket;
      await new Promise((r) => setTimeout(r, 30));

      // Simulate Peer B missing Broadcast (e.g., iOS background sleep) when Peer A saves operating costs!
      sockB.dropBroadcast = true;
      let nextCosts = Core.upsertCostItem(peerA.client.getOperatingCosts(), {
        id: "ci_breakfast",
        name: "Ăn sáng",
        calcMode: "guest_night",
        rate: 35000,
        effectiveMonth: "2026-01"
      }).state;
      const saveRes = await peerA.client.saveOperatingCosts(nextCosts);
      assert.equal(saveRes.ok, true);

      // Peer B wakes up from sleep (visibilitychange) -> version probe catches up operating_costs_v1 even though storeVersion stayed 5!
      const bEvents = [];
      peerB.client.subscribe((ev) => bEvents.push(ev));
      if (peerB.docListeners.visibilitychange) peerB.docListeners.visibilitychange();
      await new Promise((r) => setTimeout(r, 40));

      const bBreakfast = peerB.client.getOperatingCosts().items.find((i) => i.id === "ci_breakfast");
      assert.equal(Core.getEffectiveCostRate(bBreakfast, "2026-10").rate, 35000, "Peer B must catch up operating_costs_v1 on wake-up probe!");
      assert.ok(bEvents.some((e) => e.type === "remote_change" && e.remoteEvent && e.remoteEvent.action === "COSTS_UPDATE"));

      // Also verify authoritative postgres_changes WAL event updates Peer B immediately!
      const walCosts = Core.upsertCostItem(saveRes.operatingCosts, {
        id: "ci_electricity",
        name: "Điện",
        calcMode: "monthly",
        rate: 4800000,
        effectiveMonth: "2026-01"
      }).state;
      walCosts.updatedAt = "2099-01-01T00:00:00.000Z";
      sockB.onmessage({
        data: JSON.stringify({
          topic: "realtime:pms-sync",
          event: "postgres_changes",
          payload: { data: { record: { key: "operating_costs_v1", value: walCosts, updated_at: walCosts.updatedAt } } }
        })
      });
      const bElec = peerB.client.getOperatingCosts().items.find((i) => i.id === "ci_electricity");
      assert.equal(Core.getEffectiveCostRate(bElec, "2026-10").rate, 4800000, "postgres_changes on operating_costs_v1 must update Peer B immediately!");
    } finally {
      await new Promise((r) => server.close(() => r()));
    }
  });

  it("supports v1.4.2 per-account Supabase staff_session auth (tranbinh25102003 / 2510), 4-tier RBAC, pms_save_meta, and instant block/delete revocation", async () => {
    const sql = fs.readFileSync(path.join(ROOT_DIR, "supabase", "schema.sql"), "utf8");
    assert.match(sql, /CREATE EXTENSION IF NOT EXISTS pgcrypto/i);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.pms_staff_accounts/i);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.pms_staff_sessions/i);
    assert.match(sql, /idx_pms_staff_accounts_single_super_admin/i);
    assert.match(sql, /'tranbinh25102003'/);
    assert.match(sql, /crypt\('2510', gen_salt\('bf', 10\)\)/i);
    assert.match(sql, /REVOKE ALL ON TABLE public\.pms_staff_accounts, public\.pms_staff_sessions FROM anon, authenticated/i);
    assert.match(sql, /NOTIFY pgrst, 'reload schema'/i);
    for (const fn of [
      "pms_public_accounts", "pms_staff_login", "pms_staff_logout",
      "pms_list_accounts", "pms_create_account", "pms_update_account", "pms_delete_account",
      "pms_check_sync", "pms_save_meta"
    ]) {
      assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\(`, "i"), `Missing RPC ${fn} in supabase/schema.sql`);
    }

    // Stateful mock of upgraded Supabase PostgREST RPC backend
    const accounts = new Map();
    accounts.set("acc_super_admin", {
      id: "acc_super_admin",
      username: "tranbinh25102003",
      staffName: "Trần Bình",
      role: "super_admin",
      active: true,
      passcode: "2510",
      createdAt: "2026-11-23T00:00:00.000Z",
      updatedAt: "2026-11-23T00:00:00.000Z"
    });
    const sessions = new Map(); // token -> accountId
    const meta = new Map();
    let storeVersion = 1;
    let tokSeq = 1;

    const toPublic = (a) => ({
      id: a.id, username: a.username, staffName: a.staffName,
      role: a.role, active: a.active, createdAt: a.createdAt, updatedAt: a.updatedAt
    });

    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url, "http://127.0.0.1");
      let raw = "";
      req.on("data", (c) => { raw += c.toString("utf8"); });
      req.on("end", () => {
        const body = raw ? JSON.parse(raw) : {};
        const send = (code, obj) => {
          res.writeHead(code, { "Content-Type": "application/json" });
          res.end(JSON.stringify(obj));
        };
        if (!urlObj.pathname.startsWith("/rest/v1/rpc/")) {
          return send(404, { error: "not_found" });
        }
        const rpc = urlObj.pathname.replace("/rest/v1/rpc/", "");
        if (rpc === "pms_public_accounts") {
          return send(200, { ok: true, accounts: [...accounts.values()].filter((a) => a.active).map(toPublic) });
        }
        if (rpc === "pms_staff_login") {
          const login = String(body.p_login || "").trim().toLowerCase();
          const pass = String(body.p_passcode || "");
          const found = [...accounts.values()].find((a) => a.username.toLowerCase() === login || a.staffName.toLowerCase() === login);
          if (!found) return send(200, { ok: false, status: 401, code: "INVALID_CREDENTIALS", error: "Sai tên đăng nhập hoặc mật khẩu." });
          if (!found.active) return send(200, { ok: false, status: 403, code: "ACCOUNT_LOCKED", error: "Tài khoản này đã bị Tổng quản lý chặn truy cập." });
          if (found.passcode !== pass) return send(200, { ok: false, status: 401, code: "INVALID_CREDENTIALS", error: "Sai tên đăng nhập hoặc mật khẩu." });
          const tok = `staff_tok_${tokSeq++}`;
          sessions.set(tok, found.id);
          return send(200, {
            ok: true,
            sessionToken: tok,
            expiresAt: Math.floor(Date.now() / 1000) + 86400,
            user: { id: found.id, username: found.username, staffName: found.staffName, role: found.role }
          });
        }
        if (rpc === "pms_staff_logout") {
          sessions.delete(body.p_session_token);
          return send(200, { ok: true });
        }

        // Protected RPCs require active session token
        const accId = sessions.get(body.p_session_token);
        const acc = accId ? accounts.get(accId) : null;
        if (!acc || !acc.active) {
          return send(400, { message: "AUTH_REQUIRED" });
        }

        if (rpc === "pms_get_state" || rpc === "pms_control_get_state") {
          return send(200, {
            ok: true,
            storeVersion,
            bookings: Core.hasPermission(acc.role, "bookings:read") ? [] : [],
            auditLogs: [],
            autoBackups: [],
            hasRollbackBackup: false,
            operatingCosts: Core.hasPermission(acc.role, "costs:read") ? (meta.get("operating_costs_v1") || null) : null,
            housekeepingTasks: (meta.get("housekeeping_v1") || {}).tasks || [],
            maintenanceIssues: (meta.get("issues_v1") || {}).issues || [],
            accounts: Core.hasPermission(acc.role, "accounts:manage") ? [...accounts.values()].map(toPublic) : [],
            user: { id: acc.id, username: acc.username, staffName: acc.staffName, role: acc.role },
            serverTime: new Date().toISOString()
          });
        }
        if (rpc === "pms_check_sync") {
          return send(200, {
            ok: true,
            storeVersion,
            storeMeta: { version: storeVersion },
            operatingCostsUpdatedAt: (meta.get("operating_costs_v1") || {}).updatedAt || "",
            housekeepingUpdatedAt: (meta.get("housekeeping_v1") || {}).updatedAt || "",
            issuesUpdatedAt: (meta.get("issues_v1") || {}).updatedAt || "",
            accountsUpdatedAt: "",
            user: { id: acc.id, username: acc.username, staffName: acc.staffName, role: acc.role }
          });
        }
        if (rpc === "pms_save_meta") {
          if (body.p_key === "operating_costs_v1" && !Core.hasPermission(acc.role, "costs:write")) {
            return send(400, { message: "FORBIDDEN" });
          }
          meta.set(body.p_key, body.p_value);
          return send(200, { ok: true, key: body.p_key, updatedAt: new Date().toISOString() });
        }
        if (rpc === "pms_list_accounts") {
          if (!Core.hasPermission(acc.role, "accounts:manage")) return send(400, { message: "FORBIDDEN" });
          return send(200, { ok: true, accounts: [...accounts.values()].map(toPublic) });
        }
        if (rpc === "pms_create_account") {
          if (!Core.hasPermission(acc.role, "accounts:create")) return send(400, { message: "FORBIDDEN" });
          const role = Core.normalizeRole(body.p_role);
          if (role === "super_admin") return send(200, { ok: false, status: 403, code: "SUPER_ADMIN_UNIQUE", error: "Chỉ 1 Tổng quản lý." });
          const id = `acc_${accounts.size + 1}`;
          const rec = {
            id, username: body.p_username, staffName: body.p_staff_name,
            role, active: true, passcode: body.p_passcode,
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
          };
          accounts.set(id, rec);
          return send(200, { ok: true, account: toPublic(rec), accounts: [...accounts.values()].map(toPublic) });
        }
        if (rpc === "pms_update_account") {
          if (!Core.hasPermission(acc.role, "accounts:manage")) return send(400, { message: "FORBIDDEN" });
          const target = accounts.get(body.p_account_id);
          if (!target) return send(200, { ok: false, status: 404, code: "NOT_FOUND" });
          if (target.role === "super_admin" && body.p_active === false) {
            return send(200, { ok: false, status: 403, code: "SUPER_ADMIN_PROTECTED" });
          }
          if (body.p_active !== null && body.p_active !== undefined) target.active = Boolean(body.p_active);
          if (!target.active) {
            for (const [k, v] of [...sessions.entries()]) { if (v === target.id) sessions.delete(k); }
          }
          return send(200, { ok: true, account: toPublic(target), accounts: [...accounts.values()].map(toPublic) });
        }
        if (rpc === "pms_delete_account") {
          if (!Core.hasPermission(acc.role, "accounts:delete")) return send(400, { message: "FORBIDDEN" });
          const target = accounts.get(body.p_account_id);
          if (!target) return send(200, { ok: false, status: 404, code: "NOT_FOUND" });
          if (target.role === "super_admin") return send(200, { ok: false, status: 403, code: "SUPER_ADMIN_PROTECTED" });
          accounts.delete(target.id);
          for (const [k, v] of [...sessions.entries()]) { if (v === target.id) sessions.delete(k); }
          return send(200, { ok: true, deleted: toPublic(target), accounts: [...accounts.values()].map(toPublic) });
        }
        send(404, { error: "unknown_rpc" });
      });
    });

    const port = await listenRandom(server);
    const mockUrl = `http://127.0.0.1:${port}`;
    try {
      const superPeer = loadSupabaseAdapterInSandbox(mockUrl);
      const mgrPeer = loadSupabaseAdapterInSandbox(mockUrl);
      const hkPeer = loadSupabaseAdapterInSandbox(mockUrl);

      // 1. Pre-login public accounts fetch exposes tranbinh25102003
      await superPeer.client.init();
      assert.equal(superPeer.client.getAuthState().accountsPublic[0].username, "tranbinh25102003");
      assert.equal(superPeer.client.getAuthState().accountsPublic[0].role, "super_admin");

      // 2. Wrong password rejected with NO fallback to shared email
      const badSuper = await superPeer.client.login("tranbinh25102003", "Dongvan2026!");
      assert.equal(badSuper.ok, false);

      // 3. Tổng quản lý logs in directly with tranbinh25102003 / 2510!
      const okSuper = await superPeer.client.login("tranbinh25102003", "2510");
      assert.equal(okSuper.ok, true);
      assert.equal(superPeer.client.getRole(), "super_admin");
      assert.equal(superPeer.client.can("accounts:delete"), true);
      assert.ok(superPeer.client.getOperatingCosts(), "Tổng quản lý gets default operating costs state");

      // 4. Tổng quản lý creates Manager & Housekeeping accounts with own passwords
      const cMgr = await superPeer.client.createAccount({ username: "quanly_cloud", staffName: "Quản lý Cloud", role: "manager", passcode: "Mgr2026" });
      assert.equal(cMgr.ok, true);
      const cHk = await superPeer.client.createAccount({ username: "buong_cloud", staffName: "Buồng Cloud", role: "housekeeping", passcode: "Hk2026" });
      assert.equal(cHk.ok, true);

      // 5. Regular Manager logs in -> CAN save operating costs, CANNOT manage accounts!
      await mgrPeer.client.init();
      const okMgr = await mgrPeer.client.login("quanly_cloud", "Mgr2026");
      assert.equal(okMgr.ok, true);
      assert.equal(mgrPeer.client.getRole(), "manager");
      const saveCostsRes = await mgrPeer.client.saveOperatingCosts(mgrPeer.client.getOperatingCosts());
      assert.equal(saveCostsRes.ok, true);
      const mgrListAcc = await mgrPeer.client.listAccounts();
      assert.equal(mgrListAcc.ok, false);
      assert.equal(mgrListAcc.code, "FORBIDDEN");

      // 6. Housekeeping logs in -> ZERO operating costs, blocked -> immediately signed out on sync!
      await hkPeer.client.init();
      const okHk = await hkPeer.client.login("buong_cloud", "Hk2026");
      assert.equal(okHk.ok, true);
      assert.equal(hkPeer.client.getRole(), "housekeeping");
      assert.equal(hkPeer.client.getOperatingCosts(), null);

      const blockHk = await superPeer.client.updateAccount(cHk.account.id, { active: false });
      assert.equal(blockHk.ok, true);
      const hkPullAfterBlock = await hkPeer.client.pullLatest();
      assert.equal(hkPullAfterBlock.ok, false);
      assert.equal(hkPeer.client.getAuthState().authenticated, false, "Blocked cloud account must be revoked immediately!");

      // 7. Delete active regular Manager -> active session immediately revoked & login rejected!
      const delMgr = await superPeer.client.deleteAccount(cMgr.account.id);
      assert.equal(delMgr.ok, true);
      const mgrPullAfterDel = await mgrPeer.client.pullLatest();
      assert.equal(mgrPullAfterDel.ok, false);
      assert.equal(mgrPeer.client.getAuthState().authenticated, false, "Deleted cloud account must be revoked immediately!");
      const mgrRelogin = await mgrPeer.client.login("quanly_cloud", "Mgr2026");
      assert.equal(mgrRelogin.ok, false);
    } finally {
      await new Promise((r) => server.close(() => r()));
    }
  });
});


