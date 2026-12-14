const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");

const Core = require("../pms-core.js");
const { createSqliteStore } = require("../server/db.js");
const { createPmsServer } = require("../server/index.js");

const ROOT_DIR = path.resolve(__dirname, "..");

function makeTempDbPath(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dongvan-v190-${tag}-`));
  return { dir, dbPath: path.join(dir, "hotel.db") };
}

async function reqJson(baseUrl, method, pathname, body, cookie = "") {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const setCookie = res.headers.get("set-cookie") || "";
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, ok: res.ok, data, cookie: setCookie.split(";")[0] || cookie };
}

function loadSupabaseModuleInSandbox(fakeFetch, fakeStorage, broadcastSpy) {
  const vm = require("node:vm");
  const code = fs.readFileSync(path.join(ROOT_DIR, "pms-supabase.js"), "utf8");
  const listeners = {};
  const sandbox = {
    console,
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; },
    clearTimeout,
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); if (t && t.unref) t.unref(); return t; },
    clearInterval,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Promise,
    Set,
    Map,
    Error,
    RegExp,
    URL,
    encodeURIComponent,
    decodeURIComponent,
    fetch: fakeFetch,
    navigator: { onLine: true },
    localStorage: fakeStorage,
    BroadcastChannel: function FakeBC(name) {
      this.name = name;
      this.onmessage = null;
      this.postMessage = (msg) => {
        if (broadcastSpy) broadcastSpy.push(msg);
      };
      this.close = () => {};
    },
    addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
    removeEventListener: () => {},
    document: { hidden: false, addEventListener: () => {} },
    location: { protocol: "https:", origin: "https://test.local" },
    PMSCore: Core
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: "pms-supabase.js" });
  return { PMSSupabase: sandbox.PMSSupabase, sandbox, listeners };
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key: (i) => Array.from(map.keys())[i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(String(k)); },
    clear: () => { map.clear(); },
    _dump: () => Object.fromEntries(map.entries())
  };
}

/**
 * Stateful local mock simulating our v1.9.0 Supabase PostgreSQL RPCs
 * (using the exact same atomic server-side rules as supabase/schema.sql & server/db.js).
 * NEVER touches live production Supabase!
 */
function createStatefulMockSupabaseBackend() {
  const { dir, dbPath } = makeTempDbPath("supa-mock");
  const backingDb = createSqliteStore(dbPath, { seedOnEmpty: false });
  if (typeof backingDb.init === "function") backingDb.init();

  // Seed accounts matching hotel roles
  const superAcc = backingDb.findStaffAccountByLogin("tranbinh25102003");
  const mgrAcc = backingDb.createStaffAccount({ username: "quanly1", staffName: "Quản lý A", role: "manager", passwordHash: "mock_hash_1111" }).account;
  const mgr2Acc = backingDb.createStaffAccount({ username: "quanly2", staffName: "Quản lý B", role: "manager", passwordHash: "mock_hash_2222" }).account;
  const recAcc = backingDb.createStaffAccount({ username: "letan1", staffName: "Lễ tân 1", role: "reception", passwordHash: "mock_hash_3333" }).account;
  const rec2Acc = backingDb.createStaffAccount({ username: "letan2", staffName: "Lễ tân 2", role: "reception", passwordHash: "mock_hash_4444" }).account;
  const hkAcc = backingDb.createStaffAccount({ username: "buongphong1", staffName: "Buồng phòng 1", role: "housekeeping", passwordHash: "mock_hash_5555" }).account;

  const sessions = new Map();
  const rpcLog = [];
  let dropNextResponseForRpc = null; // Simulate server commit + lost network response!
  let failGetStateOnce = false;

  const requireRole = (token, perm) => {
    const sess = sessions.get(token);
    if (!sess) return { err: { status: 401, code: "AUTH_REQUIRED", error: "Phiên đăng nhập không hợp lệ." } };
    if (perm && !Core.hasPermission(sess.role, perm)) {
      return { err: { status: 403, code: "FORBIDDEN", error: "Không có quyền thực hiện thao tác này." } };
    }
    return { sess };
  };

  async function fakeFetch(url, opts = {}) {
    const u = String(url);
    const body = opts.body ? JSON.parse(opts.body) : {};
    const m = u.match(/\/rest\/v1\/rpc\/([a-z0-9_]+)/i);
    if (!m) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ appVersion: "1.9.0", buildId: "test" }) };
    }
    const rpc = m[1];
    rpcLog.push({ rpc, body });

    const respond = (status, payload) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(payload)
    });

    if (rpc === "pms_public_accounts") {
      return respond(200, backingDb.listStaffAccounts());
    }

    if (rpc === "pms_staff_login") {
      const acc = backingDb.findStaffAccountByLogin(body.p_login);
      if (!acc) return respond(200, { ok: false, code: "INVALID_CREDENTIALS", error: "Sai tài khoản." });
      const tok = `tok_${acc.username}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const sess = { id: acc.id, username: acc.username, staffName: acc.staffName, role: acc.role };
      sessions.set(tok, sess);
      return respond(200, { ok: true, sessionToken: tok, expiresAt: Math.floor(Date.now() / 1000) + 3600, user: sess });
    }

    if (rpc === "pms_staff_logout") {
      sessions.delete(body.p_session_token);
      return respond(200, { ok: true });
    }

    const tok = body.p_session_token;

    if (rpc === "pms_save_meta") {
      if (body.p_key === "finance_ledger_v1") {
        return respond(403, { code: "P0001", message: "FORBIDDEN" });
      }
      return respond(200, { ok: true, key: body.p_key });
    }

    if (rpc === "pms_get_state" || rpc === "pms_control_get_state") {
      if (failGetStateOnce) {
        failGetStateOnce = false;
        throw new Error("Simulated network failure on pms_get_state");
      }
      const { sess, err } = requireRole(tok, null);
      if (err) return respond(err.status, { ok: false, ...err });
      const snap = backingDb.getStateForRole(sess.role, sess);
      return respond(200, {
        ok: true,
        storeVersion: snap.storeVersion,
        bookings: snap.bookings,
        auditLogs: snap.auditLogs,
        autoBackups: snap.autoBackups,
        hasRollbackBackup: snap.hasRollbackBackup,
        operatingCosts: snap.operatingCosts,
        financeState: snap.financeState,
        financeLoaded: true,
        housekeepingTasks: snap.housekeepingTasks,
        maintenanceIssues: snap.maintenanceIssues,
        accounts: snap.accounts,
        user: sess
      });
    }

    if (rpc === "pms_check_sync") {
      const { sess, err } = requireRole(tok, null);
      if (err) return respond(err.status, { ok: false, ...err });
      const snap = backingDb.getStateForRole(sess.role, sess);
      const fullFin = backingDb.getFinanceState();
      return respond(200, {
        ok: true,
        storeVersion: snap.storeVersion,
        financeUpdatedAt: fullFin.updatedAt || "",
        financeLedgerVersion: fullFin.ledgerVersion || 0,
        user: sess
      });
    }

    if (rpc === "pms_finance_lookup_idempotency") {
      const { sess, err } = requireRole(tok, null);
      if (err) return respond(err.status, { ok: false, ...err });
      if (sess.role === "housekeeping") return respond(403, { ok: false, code: "FORBIDDEN", error: "Không có quyền." });
      const kind = body.p_kind || "tx";
      if (kind === "shift") {
        const r = backingDb.getCashShiftByIdempotency(body.p_key, { actorRole: sess.role, actor: sess });
        return respond(200, { ok: true, found: Boolean(r.found), shift: r.shift || null, financeState: backingDb.getFinanceStateForRole(sess.role, sess) });
      }
      const r = backingDb.lookupFinanceByIdempotency(body.p_key);
      return respond(200, { ok: true, found: Boolean(r.found), transaction: r.transaction || null, financeState: backingDb.getFinanceStateForRole(sess.role, sess) });
    }

    if (rpc === "pms_finance_record_tx") {
      const payload = body.p_payload || {};
      const perm = payload.txType === "customer_refund"
        ? "finance:approve_refund"
        : (payload.txType === "balance_adjustment" ? "finance:approve_adjustment" : "finance:collect");
      const { sess, err } = requireRole(tok, perm);
      if (err) return respond(err.status, { ok: false, ...err });
      const res = backingDb.recordFinanceTransaction(
        { ...payload, idempotencyKey: body.p_idempotency_key || payload.idempotencyKey },
        { actorRole: sess.role, actorName: sess.staffName, actorUsername: sess.username, actor: sess }
      );
      if (dropNextResponseForRpc === "pms_finance_record_tx") {
        dropNextResponseForRpc = null;
        throw new Error("SIMULATED_LOST_RESPONSE_AFTER_SERVER_COMMIT");
      }
      return respond(res.ok ? 200 : (res.status || 400), res);
    }

    if (rpc === "pms_finance_transfer") {
      const { sess, err } = requireRole(tok, "finance:transfer");
      if (err) return respond(err.status, { ok: false, ...err });
      const payload = body.p_payload || {};
      const res = backingDb.transferBetweenFunds(
        { ...payload, idempotencyKey: body.p_idempotency_key || payload.idempotencyKey },
        { actorRole: sess.role, actorName: sess.staffName, actor: sess }
      );
      return respond(res.ok ? 200 : (res.status || 400), res);
    }

    if (rpc === "pms_finance_save_supplier_invoice") {
      const { sess, err } = requireRole(tok, "finance:payables_write");
      if (err) return respond(err.status, { ok: false, ...err });
      const res = backingDb.saveSupplierInvoice(body.p_payload || {}, { actorRole: sess.role, actorName: sess.staffName });
      return respond(res.ok ? 200 : (res.status || 400), res);
    }

    if (rpc === "pms_finance_pay_supplier_invoice") {
      const { sess, err } = requireRole(tok, "finance:payables_pay");
      if (err) return respond(err.status, { ok: false, ...err });
      const payload = body.p_payload || {};
      const res = backingDb.paySupplierInvoice(
        body.p_invoice_id,
        { ...payload, idempotencyKey: body.p_idempotency_key || payload.idempotencyKey },
        { actorRole: sess.role, actorName: sess.staffName }
      );
      return respond(res.ok ? 200 : (res.status || 400), res);
    }

    if (rpc === "pms_finance_shift_open") {
      const { sess, err } = requireRole(tok, "finance:shift_write");
      if (err) return respond(err.status, { ok: false, ...err });
      const payload = body.p_payload || {};
      const res = backingDb.openCashShift(
        { ...payload, idempotencyKey: body.p_idempotency_key || payload.idempotencyKey },
        { actorRole: sess.role, actorName: sess.staffName, actorUsername: sess.username, actor: sess }
      );
      return respond(res.ok ? 200 : (res.status || 400), res);
    }

    if (rpc === "pms_finance_shift_close") {
      const { sess, err } = requireRole(tok, "finance:shift_write");
      if (err) return respond(err.status, { ok: false, ...err });
      const payload = body.p_payload || {};
      const res = backingDb.closeCashShift(
        body.p_shift_id,
        { ...payload, idempotencyKey: body.p_idempotency_key || payload.idempotencyKey },
        { actorRole: sess.role, actorName: sess.staffName, actorUsername: sess.username, actor: sess }
      );
      return respond(res.ok ? 200 : (res.status || 400), res);
    }

    if (rpc === "pms_finance_shift_confirm") {
      const { sess, err } = requireRole(tok, "finance:shift_write");
      if (err) return respond(err.status, { ok: false, ...err });
      const payload = body.p_payload || {};
      const res = backingDb.confirmCashShift(
        body.p_shift_id,
        { ...payload, idempotencyKey: body.p_idempotency_key || payload.idempotencyKey },
        { actorRole: sess.role, actorName: sess.staffName, actorUsername: sess.username, actor: sess }
      );
      return respond(res.ok ? 200 : (res.status || 400), res);
    }

    if (rpc === "pms_restore_full_backup" || rpc === "pms_control_restore") {
      const { sess, err } = requireRole(tok, "admin:restore");
      if (err) return respond(err.status, { ok: false, ...err });
      const res = backingDb.restoreFromImport(body.p_backup, { actorName: sess.staffName });
      return respond(res.ok ? 200 : (res.status || 400), res);
    }

    return respond(404, { ok: false, code: "RPC_NOT_MOCKED", error: `Unknown RPC ${rpc}` });
  }

  return {
    backingDb,
    fakeFetch,
    rpcLog,
    setDropNextResponse: (rpcName) => { dropNextResponseForRpc = rpcName; },
    setFailGetStateOnce: (val) => { failGetStateOnce = val; },
    cleanup: () => {
      try { backingDb.close(); } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    },
    accounts: { superAcc, mgrAcc, mgr2Acc, recAcc, rec2Acc, hkAcc }
  };
}

describe("Suite 18: v1.9.0 Finance Sync Reliability, Per-Op RPCs & Versioned Backup/Restore (A-E)", () => {
  it("Static & Schema Check: supabase/schema.sql returns role-filtered financeState, blocks finance_ledger_v1 in pms_save_meta, and exposes all atomic per-op RPCs", () => {
    const sql = fs.readFileSync(path.join(ROOT_DIR, "supabase", "schema.sql"), "utf8");
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.pms_get_state/);
    assert.match(sql, /'financeState', v_finance/);
    assert.match(sql, /'financeUpdatedAt', COALESCE\(v_fin_ts, ''\)/);
    assert.match(sql, /'financeLedgerVersion', COALESCE\(v_fin_ver, 0\)/);
    // Whole-blob finance_ledger_v1 overwrite MUST NOT exist in pms_save_meta!
    const saveMetaMatch = sql.match(/CREATE OR REPLACE FUNCTION public\.pms_save_meta[\s\S]*?\$\$;/);
    assert.ok(saveMetaMatch, "pms_save_meta found");
    assert.doesNotMatch(saveMetaMatch[0], /ELSIF p_key = 'finance_ledger_v1'/);

    const requiredRpcs = [
      "pms_finance_lookup_idempotency",
      "pms_finance_record_tx",
      "pms_finance_transfer",
      "pms_finance_set_opening_balance",
      "pms_finance_reconcile_tx",
      "pms_finance_save_reconcile_check",
      "pms_finance_cancel_booking_deposit",
      "pms_finance_update_booking_charges",
      "pms_finance_migrate_legacy",
      "pms_finance_save_supplier_invoice",
      "pms_finance_delete_supplier_invoice",
      "pms_finance_pay_supplier_invoice",
      "pms_finance_shift_open",
      "pms_finance_shift_close",
      "pms_finance_shift_confirm",
      "pms_finance_shift_resolve",
      "pms_restore_full_backup"
    ];
    for (const rpc of requiredRpcs) {
      assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${rpc}`), `Missing RPC ${rpc}`);
      assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${rpc}`), `Missing GRANT for ${rpc}`);
    }

    const supaJs = fs.readFileSync(path.join(ROOT_DIR, "pms-supabase.js"), "utf8");
    assert.doesNotMatch(supaJs, /function persistFinanceToCloud/);
    assert.doesNotMatch(supaJs, /function cloudFinanceOp/);
    assert.doesNotMatch(supaJs, /p_key:\s*"finance_ledger_v1"/);
  });

  it("Scenario A (Two Devices + New Session Reload + Zero Peer Blob Leak): Device A +100k & Device B +200k => strictly 2 vouchers, cash +300k, diff = 0 đ", async () => {
    const mock = createStatefulMockSupabaseBackend();
    try {
      const b1 = mock.backingDb.saveBooking({ roomId: "101", guestName: "Khách A", checkin: "2026-11-25", checkout: "2026-11-26", totalAmount: 500000, paidAmount: 0 }).booking;
      const b2 = mock.backingDb.saveBooking({ roomId: "102", guestName: "Khách B", checkin: "2026-11-25", checkout: "2026-11-26", totalAmount: 800000, paidAmount: 0 }).booking;

      const broadcastsA = [];
      const broadcastsB = [];
      const storageA = makeMemoryStorage();
      const storageB = makeMemoryStorage();

      const envA = loadSupabaseModuleInSandbox(mock.fakeFetch, storageA, broadcastsA);
      const envB = loadSupabaseModuleInSandbox(mock.fakeFetch, storageB, broadcastsB);

      const clientA = envA.PMSSupabase.createSupabaseClient({ url: "https://mock.local", anonKey: "anon", hotelEmail: "a@b.c" });
      const clientB = envB.PMSSupabase.createSupabaseClient({ url: "https://mock.local", anonKey: "anon", hotelEmail: "a@b.c" });

      assert.equal(clientA.getFinanceLoadState().status, "loading");
      await clientA.login("letan1", "3333");
      await clientB.login("letan2", "4444");
      assert.equal(clientA.getFinanceLoadState().status, "loaded");
      assert.equal(clientB.getFinanceLoadState().status, "loaded");

      // Device A collects 100.000đ cash for Booking 1
      const payA = await clientA.recordFinanceTransaction({
        txType: "customer_payment",
        entityType: "single",
        bookingId: b1.id,
        amount: 100000,
        fundId: "cash_frontdesk",
        paymentMethod: "cash",
        receivedDate: "2026-11-25"
      });
      assert.equal(payA.ok, true);

      // Device B (even BEFORE pulling A's change!) collects 200.000đ cash for Booking 2
      const payB = await clientB.recordFinanceTransaction({
        txType: "customer_payment",
        entityType: "single",
        bookingId: b2.id,
        amount: 200000,
        fundId: "cash_frontdesk",
        paymentMethod: "cash",
        receivedDate: "2026-11-25"
      });
      assert.equal(payB.ok, true);

      // Verify ZERO financeState blob leaked in any peer broadcast frame!
      for (const frame of [...broadcastsA, ...broadcastsB]) {
        assert.equal(frame.payload.financeState, undefined, "Peer broadcast MUST NEVER include financeState blob");
        assert.equal(frame.payload.action, "STATE_CHANGED");
      }

      // Brand-new Manager session opens fresh (simulates reload on 3rd device)
      const storageMgr = makeMemoryStorage();
      const envMgr = loadSupabaseModuleInSandbox(mock.fakeFetch, storageMgr, []);
      const clientMgr = envMgr.PMSSupabase.createSupabaseClient({ url: "https://mock.local", anonKey: "anon", hotelEmail: "a@b.c" });
      await clientMgr.login("quanly1", "1111");

      const mgrFin = clientMgr.getFinanceState();
      assert.equal(mgrFin.transactions.length, 2);
      const cb = Core.computeCashbookReport(mgrFin, clientMgr.getBookings(), {});
      const cashFund = cb.funds.find((f) => f.id === "cash_frontdesk");
      assert.equal(cashFund.closingBalance, 300000);

      const ar = Core.computeReceivablesReport(clientMgr.getBookings(), mgrFin, {});
      const row1 = ar.rows.find((r) => r.bookingId === b1.id);
      const row2 = ar.rows.find((r) => r.bookingId === b2.id);
      assert.equal(row1.remaining, 400000); // 500k - 100k
      assert.equal(row2.remaining, 600000); // 800k - 200k

      // Also verify load-error guard blocks finance writes & preserves error state
      const storageErr = makeMemoryStorage();
      const envErr = loadSupabaseModuleInSandbox(mock.fakeFetch, storageErr, []);
      const clientErr = envErr.PMSSupabase.createSupabaseClient({ url: "https://mock.local", anonKey: "anon", hotelEmail: "a@b.c" });
      mock.setFailGetStateOnce(true);
      const loginErr = await clientErr.login("quanly1", "1111");
      assert.equal(loginErr.ok, false);
      assert.equal(clientErr.getFinanceLoadState().status, "error");
      const blockedWrite = await clientErr.recordFinanceTransaction({ bookingId: b1.id, amount: 50000, fundId: "cash_frontdesk" });
      assert.equal(blockedWrite.ok, false);
      assert.equal(blockedWrite.code, "FINANCE_NOT_LOADED");
    } finally {
      mock.cleanup();
    }
  });

  it("Scenario B (Lost Response After Server Commit + Reload/Reopen): 500.000đ payment survives reload & retry => strictly 1 voucher, +500.000đ, diff = 0 đ", async () => {
    const mock = createStatefulMockSupabaseBackend();
    try {
      const b1 = mock.backingDb.saveBooking({ roomId: "104", guestName: "Khách Mất Mạng", checkin: "2026-11-25", checkout: "2026-11-26", totalAmount: 1000000, paidAmount: 0 }).booking;
      const sharedStorage = makeMemoryStorage();

      // Session 1: click Thu tiền 500.000đ, server COMMITS, response DROPS!
      const env1 = loadSupabaseModuleInSandbox(mock.fakeFetch, sharedStorage, []);
      const client1 = env1.PMSSupabase.createSupabaseClient({ url: "https://mock.local", anonKey: "anon", hotelEmail: "a@b.c" });
      await client1.login("letan1", "3333");

      mock.setDropNextResponse("pms_finance_record_tx");
      const lostRes = await client1.recordFinanceTransaction({
        txType: "customer_payment",
        entityType: "single",
        bookingId: b1.id,
        amount: 500000,
        fundId: "cash_frontdesk",
        paymentMethod: "cash",
        receivedDate: "2026-11-25",
        idempotencyKey: "idem_lost_500k_001"
      });
      assert.equal(lostRes.ok, false);
      assert.equal(lostRes.unconfirmed, true);
      assert.equal(lostRes.verifying, true);
      assert.equal(client1.getPendingFinanceIntents().length, 1);

      // App is CLOSED and REOPENED (brand-new JS sandbox reading persisted localStorage!)
      const env2 = loadSupabaseModuleInSandbox(mock.fakeFetch, sharedStorage, []);
      const client2 = env2.PMSSupabase.createSupabaseClient({ url: "https://mock.local", anonKey: "anon", hotelEmail: "a@b.c" });
      const storedIntentKeys = Object.keys(sharedStorage._dump()).filter((k) => k.includes("idem_lost_500k_001"));
      assert.equal(storedIntentKeys.length, 1, "Pending intent MUST survive app close/reopen in scoped localStorage");

      // Reconnect / init -> restores session & auto-reconciles by idempotency key without creating a duplicate!
      await client2.init();
      await client2.reconcilePendingFinanceIntents();
      assert.equal(client2.getPendingFinanceIntents().length, 0, "Committed intent cleared cleanly after server verification");

      // Even if user retries explicitly with SAME idempotency key -> server returns idempotentHit!
      const replay = await client2.recordFinanceTransaction({
        txType: "customer_payment",
        entityType: "single",
        bookingId: b1.id,
        amount: 500000,
        fundId: "cash_frontdesk",
        paymentMethod: "cash",
        receivedDate: "2026-11-25",
        idempotencyKey: "idem_lost_500k_001"
      });
      assert.equal(replay.ok, true);
      assert.equal(Boolean(replay.idempotentReplay || replay.idempotentHit), true);

      // Strictly 1 voucher, cash drawer +500.000đ, remaining = 500.000đ
      const fState = mock.backingDb.getFinanceState();
      assert.equal(fState.transactions.length, 1);
      const cb = Core.computeCashbookReport(fState, mock.backingDb.getStateForRole("super_admin").bookings, {});
      assert.equal(cb.funds.find((f) => f.id === "cash_frontdesk").closingBalance, 500000);

      // And a SECOND distinct real payment of the SAME amount (500.000đ, new key) STILL creates a 2nd voucher!
      const secondReal = await client2.recordFinanceTransaction({
        txType: "customer_payment",
        entityType: "single",
        bookingId: b1.id,
        amount: 500000,
        fundId: "cash_frontdesk",
        paymentMethod: "cash",
        receivedDate: "2026-11-25",
        idempotencyKey: "idem_second_real_500k_002"
      });
      assert.equal(secondReal.ok, true);
      assert.equal(mock.backingDb.getFinanceState().transactions.length, 2);
    } finally {
      mock.cleanup();
    }
  });

  it("Scenario C (Concurrent Supplier AP Payment): 2 Managers simultaneously pay 2.500.000đ invoice => strictly 1 PC voucher, AP = 0đ, fund -2.500.000đ", async () => {
    const mock = createStatefulMockSupabaseBackend();
    try {
      const storage1 = makeMemoryStorage();
      const storage2 = makeMemoryStorage();
      const env1 = loadSupabaseModuleInSandbox(mock.fakeFetch, storage1, []);
      const env2 = loadSupabaseModuleInSandbox(mock.fakeFetch, storage2, []);
      const mgr1 = env1.PMSSupabase.createSupabaseClient({ url: "https://mock.local", anonKey: "anon", hotelEmail: "a@b.c" });
      const mgr2 = env2.PMSSupabase.createSupabaseClient({ url: "https://mock.local", anonKey: "anon", hotelEmail: "a@b.c" });
      await mgr1.login("quanly1", "1111");
      await mgr2.login("quanly2", "2222");

      const invRes = await mgr1.saveSupplierInvoice({
        supplierName: "NCC Giặt là Đồng Văn",
        voucherNo: "HD-NCC-2500",
        accountingMonth: "2026-11",
        invoiceDate: "2026-11-20",
        dueDate: "2026-11-30",
        lines: [{ costItemId: "laundry", description: "Giặt là tháng 11", amount: 2500000 }]
      });
      assert.equal(invRes.ok, true);
      const invoiceId = invRes.invoice.id;

      // Both managers fire paySupplierInvoice simultaneously with expectedRemaining: 2500000
      const [r1, r2] = await Promise.all([
        mgr1.paySupplierInvoice(invoiceId, {
          amount: 2500000,
          expectedRemaining: 2500000,
          fundId: "bank_main",
          paymentMethod: "bank_transfer",
          receivedDate: "2026-11-25",
          idempotencyKey: "ap_mgr1_concurrent"
        }),
        mgr2.paySupplierInvoice(invoiceId, {
          amount: 2500000,
          expectedRemaining: 2500000,
          fundId: "bank_main",
          paymentMethod: "bank_transfer",
          receivedDate: "2026-11-25",
          idempotencyKey: "ap_mgr2_concurrent"
        })
      ]);

      const successes = [r1, r2].filter((r) => r.ok);
      const rejects = [r1, r2].filter((r) => !r.ok);
      assert.equal(successes.length, 1, "Strictly 1 manager payment must succeed");
      assert.equal(rejects.length, 1, "Second concurrent manager payment must be rejected");
      assert.ok(["INVOICE_ALREADY_PAID", "STALE_INVOICE_BALANCE"].includes(rejects[0].code));

      const fState = mock.backingDb.getFinanceState();
      const pcTxs = fState.transactions.filter((t) => t.txType === "supplier_payment");
      assert.equal(pcTxs.length, 1);
      assert.match(pcTxs[0].voucherCode || pcTxs[0].voucherNo, /^PC-/);
      const ap = Core.computeSupplierPayablesReport(fState, null, {});
      assert.equal(ap.totalRemaining, 0);
      const cb = Core.computeCashbookReport(fState, [], {});
      assert.equal(cb.funds.find((f) => f.id === "bank_main").closingBalance, -2500000);
    } finally {
      mock.cleanup();
    }
  });

  it("Scenario D & E (Full Backup/Restore PC+Mobile on Real SQLite + Secret Scrubbing + Mid-Restore Rollback + Legacy v3 Safety + Server RBAC)", async () => {
    const src = makeTempDbPath("src");
    const dstPc = makeTempDbPath("dst-pc");
    const dstMob = makeTempDbPath("dst-mob");
    let srvSrc = null;
    let srvDstPc = null;
    let srvDstMob = null;

    try {
      const boot = async (dbPath) => {
        const srv = createPmsServer({ dbPath, seedOnEmpty: false, authRequired: true });
        await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
        return {
          srv,
          port: srv.server.address().port,
          close: async () => {
            await new Promise((resolve) => srv.server.close(resolve));
            if (srv.store && typeof srv.store.close === "function") srv.store.close();
          }
        };
      };
      srvSrc = await boot(src.dbPath);
      srvDstPc = await boot(dstPc.dbPath);
      srvDstMob = await boot(dstMob.dbPath);

      const urlSrc = `http://127.0.0.1:${srvSrc.port}`;
      const urlPc = `http://127.0.0.1:${srvDstPc.port}`;
      const urlMob = `http://127.0.0.1:${srvDstMob.port}`;

      // Create reception + housekeeping + 2nd reception accounts on source server
      const adminSrc = await reqJson(urlSrc, "POST", "/api/auth/login", { username: "tranbinh25102003", passcode: "2510" });
      assert.equal(adminSrc.status, 200);
      await reqJson(urlSrc, "POST", "/api/accounts", { username: "letan_a", staffName: "Lễ tân A", role: "reception", passcode: "3333" }, adminSrc.cookie);
      await reqJson(urlSrc, "POST", "/api/accounts", { username: "letan_b", staffName: "Lễ tân B", role: "reception", passcode: "4444" }, adminSrc.cookie);
      await reqJson(urlSrc, "POST", "/api/accounts", { username: "buong_a", staffName: "Buồng A", role: "housekeeping", passcode: "5555" }, adminSrc.cookie);

      const recASrc = await reqJson(urlSrc, "POST", "/api/auth/login", { username: "letan_a", passcode: "3333" });
      const recBSrc = await reqJson(urlSrc, "POST", "/api/auth/login", { username: "letan_b", passcode: "4444" });
      const hkSrc = await reqJson(urlSrc, "POST", "/api/auth/login", { username: "buong_a", passcode: "5555" });

      // Seed rich dataset on source:
      // 1. Opening balance cash_frontdesk = 2.000.000đ, bank_main = 10.000.000đ
      await reqJson(urlSrc, "POST", "/api/finance/opening-balance", { fundId: "cash_frontdesk", amount: 2000000, asOfDate: "2026-11-01" }, adminSrc.cookie);
      await reqJson(urlSrc, "POST", "/api/finance/opening-balance", { fundId: "bank_main", amount: 10000000, asOfDate: "2026-11-01" }, adminSrc.cookie);

      // 2. Group booking (2 rooms, total 3.000.000đ) + Single booking (1.200.000đ) with inline PDF
      const g1 = (await reqJson(urlSrc, "POST", "/api/bookings", {
        booking: {
          roomId: "101", guestName: "Đoàn Hà Giang", groupCode: "DOAN-HG",
          checkin: "2026-11-25", checkout: "2026-11-27", totalAmount: 1500000, paidAmount: 0,
          confirmationPdf: { name: "xacnhan.pdf", size: 32, dataUrl: "data:application/pdf;base64,JVBERi0xLjQK" }
        }
      }, adminSrc.cookie)).data.booking;
      await reqJson(urlSrc, "POST", "/api/bookings", {
        booking: {
          roomId: "102", guestName: "Đoàn Hà Giang", groupCode: "DOAN-HG",
          checkin: "2026-11-25", checkout: "2026-11-27", totalAmount: 1500000, paidAmount: 0
        }
      }, adminSrc.cookie);
      const s1 = (await reqJson(urlSrc, "POST", "/api/bookings", {
        booking: { roomId: "104", guestName: "Khách Lẻ Hoàn Cọc", checkin: "2026-11-25", checkout: "2026-11-26", totalAmount: 1200000, paidAmount: 0 }
      }, adminSrc.cookie)).data.booking;

      // 3. Open Cash Shift (Lễ tân A)
      const shOpen = (await reqJson(urlSrc, "POST", "/api/finance/shifts/open", { fundId: "cash_frontdesk", shiftLabel: "Ca sáng" }, recASrc.cookie)).data.shift;
      assert.ok(shOpen && shOpen.id);

      // 4. Deposit (1.000.000đ cash on group) + Payment (600.000đ cash on single) + Refund (200.000đ cash on single) + Fund Transfer (500.000đ cash -> bank)
      await reqJson(urlSrc, "POST", "/api/finance/transactions", { txType: "customer_payment", entityType: "group", groupCode: "DOAN-HG", bookingId: g1.id, amount: 1000000, fundId: "cash_frontdesk", paymentMethod: "cash", receivedDate: "2026-11-25" }, recASrc.cookie);
      await reqJson(urlSrc, "POST", "/api/finance/transactions", { txType: "customer_payment", entityType: "single", bookingId: s1.id, amount: 600000, fundId: "cash_frontdesk", paymentMethod: "cash", receivedDate: "2026-11-25" }, recASrc.cookie);
      await reqJson(urlSrc, "POST", "/api/finance/transactions", { txType: "customer_refund", entityType: "single", bookingId: s1.id, amount: 200000, fundId: "cash_frontdesk", paymentMethod: "cash", receivedDate: "2026-11-25", reason: "Hoàn cọc 1 phần" }, adminSrc.cookie);
      await reqJson(urlSrc, "POST", "/api/finance/transfers", { fromFundId: "cash_frontdesk", toFundId: "bank_main", amount: 500000, receivedDate: "2026-11-25", note: "Nộp tiền mặt về NH" }, adminSrc.cookie);

      // 5. Supplier invoice (3.000.000đ) + Partial payment (1.200.000đ bank)
      const inv = (await reqJson(urlSrc, "POST", "/api/finance/supplier-invoices", {
        supplierName: "Điện lực Đồng Văn",
        voucherNo: "HD-DL-01",
        accountingMonth: "2026-11",
        invoiceDate: "2026-11-20",
        dueDate: "2026-11-30",
        lines: [{ costItemId: "electricity", description: "Tiền điện T11", amount: 3000000 }]
      }, adminSrc.cookie)).data.invoice;
      const payInvRes = await reqJson(urlSrc, "POST", `/api/finance/supplier-invoices/${encodeURIComponent(inv.id)}/payments`, {
        amount: 1200000, expectedRemaining: 3000000, fundId: "bank_main", paymentMethod: "bank_transfer", receivedDate: "2026-11-25"
      }, adminSrc.cookie);
      assert.equal(payInvRes.ok, true, "Partial supplier payment should succeed");

      // 6. Close shift (expected cash = 2M + 1M + 600k - 200k - 500k = 2.900.000đ) & Confirm by Lễ tân B
      const shClose = await reqJson(urlSrc, "POST", `/api/finance/shifts/${encodeURIComponent(shOpen.id)}/close`, { countedCash: 2900000 }, recASrc.cookie);
      assert.equal(shClose.status, 200);
      assert.equal(shClose.data.shift.expectedCash, 2900000);
      const shConf = await reqJson(urlSrc, "POST", `/api/finance/shifts/${encodeURIComponent(shOpen.id)}/confirm`, { receivedCash: 2900000 }, recBSrc.cookie);
      assert.equal(shConf.status, 200);
      assert.equal(shConf.data.shift.status, "confirmed");

      // === RBAC Verification (Scenario E) ===
      assert.equal((await reqJson(urlSrc, "GET", "/api/backup/export?source=desktop", undefined, recASrc.cookie)).status, 403);
      assert.equal((await reqJson(urlSrc, "GET", "/api/backup/export?source=desktop", undefined, hkSrc.cookie)).status, 403);
      assert.equal((await reqJson(urlSrc, "POST", "/api/import", { rawPayload: { bookings: [] } }, recASrc.cookie)).status, 403);
      assert.equal((await reqJson(urlSrc, "POST", "/api/import", { rawPayload: { bookings: [] } }, hkSrc.cookie)).status, 403);
      assert.equal((await reqJson(urlSrc, "POST", "/api/finance/supplier-invoices", { supplierName: "X", lines: [{ amount: 100 }] }, recASrc.cookie)).status, 403);
      const hkState = (await reqJson(urlSrc, "GET", "/api/state", undefined, hkSrc.cookie)).data;
      assert.equal(hkState.financeState, null, "Housekeeping receives NULL financeState");
      assert.equal(hkState.bookings.length, 0, "Housekeeping receives ZERO bookings");
      const recState = (await reqJson(urlSrc, "GET", "/api/state", undefined, recASrc.cookie)).data;
      assert.equal(recState.financeState.supplierInvoices.length, 0, "Reception cannot view supplier invoices");
      assert.ok(recState.financeState.transactions.some((t) => t.txType === "fund_transfer" && t.fromFundId === "cash_frontdesk"), "Reception DOES see frontdesk cash transfers affecting counter shift");

      // === Export from PC & Mobile (Scenario D) ===
      const pcExportRes = await reqJson(urlSrc, "GET", "/api/backup/export?source=desktop", undefined, adminSrc.cookie);
      const mobExportRes = await reqJson(urlSrc, "GET", "/api/backup/export?source=mobile", undefined, adminSrc.cookie);
      assert.equal(pcExportRes.status, 200);
      assert.equal(mobExportRes.status, 200);
      const pcBackup = pcExportRes.data.backup;
      const mobBackup = mobExportRes.data.backup;
      assert.equal(pcBackup.version, 5);
      assert.equal(mobBackup.version, 5);

      // Secret scrubbing check: ZERO credentials / hashes / tokens / staff_accounts anywhere in JSON!
      const serialized = JSON.stringify(pcBackup);
      assert.doesNotMatch(serialized, /password_hash|passwordHash|passHash|sessionToken|session_token|anonKey|staffAccounts|staff_accounts|2510/);
      assert.equal(pcBackup.mediaInventory.inlineRestorableCount, 1);

      const srcMetrics = Core.computeFinanceSnapshotMetrics(pcBackup.bookings, pcBackup.financeState);
      // Assert real non-zero figures were computed accurately!
      assert.equal(srcMetrics.fundBalances.cash_frontdesk, 2900000);
      assert.equal(srcMetrics.fundBalances.bank_main, 9300000); // 10M + 500k - 1.2M
      assert.equal(srcMetrics.customerReceivablesTotal, 2800000); // (3M-1M) + (1.2M-400k)
      assert.equal(srcMetrics.supplierPayablesTotal, 1800000); // 3M - 1.2M

      // Restore PC export into empty DB #1 + verify exact 0 đ diff
      const adminPc = await reqJson(urlPc, "POST", "/api/auth/login", { username: "tranbinh25102003", passcode: "2510" });
      const prevPc = await reqJson(urlPc, "POST", "/api/import/preview", { rawPayload: pcBackup }, adminPc.cookie);
      assert.equal(prevPc.status, 200);
      assert.equal(prevPc.data.version, 5);
      assert.equal(prevPc.data.isLegacyWithoutFinance, false);

      const impPc = await reqJson(urlPc, "POST", "/api/import", { rawPayload: pcBackup }, adminPc.cookie);
      assert.equal(impPc.status, 200);
      assert.equal(impPc.data.verification.ok, true);
      assert.equal(impPc.data.verification.diffs.length, 0);

      const pcRestoredState = (await reqJson(urlPc, "GET", "/api/state", undefined, adminPc.cookie)).data;
      const pcMetrics = Core.computeFinanceSnapshotMetrics(pcRestoredState.bookings, pcRestoredState.financeState);
      assert.deepEqual(pcMetrics, srcMetrics, "PC export -> empty DB restore must match 100% with diff = 0 đ");

      // Restore Mobile export into empty DB #2 + verify exact 0 đ diff
      const adminMob = await reqJson(urlMob, "POST", "/api/auth/login", { username: "tranbinh25102003", passcode: "2510" });
      const impMob = await reqJson(urlMob, "POST", "/api/import", { rawPayload: mobBackup }, adminMob.cookie);
      assert.equal(impMob.status, 200);
      assert.equal(impMob.data.verification.ok, true);
      const mobRestoredState = (await reqJson(urlMob, "GET", "/api/state", undefined, adminMob.cookie)).data;
      const mobMetrics = Core.computeFinanceSnapshotMetrics(mobRestoredState.bookings, mobRestoredState.financeState);
      assert.deepEqual(mobMetrics, srcMetrics, "Mobile export -> empty DB restore must match 100% with diff = 0 đ");

      // === Scenario E: Legacy v3 Backup Missing financeState MUST Preserve Existing Finance Vouchers! ===
      const v3LegacyBackup = {
        version: 3,
        exportedAt: "2026-10-01T00:00:00.000Z",
        hotel: "Dongvan Ville du H'mong Hotel",
        bookings: pcBackup.bookings
      };
      const prevV3 = await reqJson(urlPc, "POST", "/api/import/preview", { rawPayload: v3LegacyBackup }, adminPc.cookie);
      assert.equal(prevV3.status, 200);
      assert.equal(prevV3.data.isLegacyWithoutFinance, true);
      assert.ok(prevV3.data.missingSections.includes("financeState"));

      const impV3 = await reqJson(urlPc, "POST", "/api/import", { rawPayload: v3LegacyBackup }, adminPc.cookie);
      assert.equal(impV3.status, 200);
      assert.ok(impV3.data.preservedSections.includes("financeState"));
      assert.equal(impV3.data.verification.ok, true);
      const afterV3 = (await reqJson(urlPc, "GET", "/api/state", undefined, adminPc.cookie)).data;
      assert.equal(afterV3.financeState.transactions.length, srcMetrics.totalTransactions, "All existing finance vouchers MUST stay 100% intact after v3 restore!");
      assert.deepEqual(
        afterV3.financeState.transactions.map((t) => t.voucherCode || t.voucherNo).sort(),
        srcMetrics.voucherCodes
      );

      // === Mid-Restore Atomic Failure Rollback Check ===
      const rbStore = createSqliteStore(dstPc.dbPath, { seedOnEmpty: false });
      try {
        const beforeCount = rbStore.getStateForRole("super_admin").bookings.length;
        const beforeTxCount = rbStore.getFinanceState().transactions.length;
        const failRes = rbStore.restoreFromImport(
          { version: 5, bookings: [], financeState: Core.createDefaultFinanceState() },
          { _simulateMidRestoreFailure: true }
        );
        assert.equal(failRes.ok, false);
        assert.equal(failRes.code, "RESTORE_ROLLED_BACK");
        assert.equal(rbStore.getStateForRole("super_admin").bookings.length, beforeCount, "Bookings rolled back completely on mid-restore error");
        assert.equal(rbStore.getFinanceState().transactions.length, beforeTxCount, "Finance ledger rolled back completely on mid-restore error");
      } finally {
        rbStore.close();
      }
    } finally {
      if (srvSrc) await srvSrc.close();
      if (srvDstPc) await srvDstPc.close();
      if (srvDstMob) await srvDstMob.close();
      for (const d of [src.dir, dstPc.dir, dstMob.dir]) {
        try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
      }
    }
  });
});
