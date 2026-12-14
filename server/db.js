"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const Core = require("../pms-core.js");
const EnterpriseReport = require("../enterprise-report.js");

const DEFAULT_MAX_AUTOBACKUPS = Core.MAX_AUTOBACKUPS || 30;
const MAX_AUDIT_ENTRIES = 300;

function createSqliteStore(dbPath, options = {}) {
  const seedOnEmpty = options.seedOnEmpty !== false;
  const maxAutoBackups = Number.isInteger(options.maxAutoBackups) && options.maxAutoBackups >= 1
    ? options.maxAutoBackups
    : DEFAULT_MAX_AUTOBACKUPS;

  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      checkin TEXT NOT NULL,
      checkout TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      idempotency_key TEXT UNIQUE,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bookings_room_dates ON bookings(room_id, checkin, checkout);

    CREATE TABLE IF NOT EXISTS audit_logs (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      ts TEXT NOT NULL,
      action TEXT NOT NULL,
      payload TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS auto_backups (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      ts TEXT NOT NULL,
      action TEXT NOT NULL,
      summary TEXT NOT NULL,
      count INTEGER NOT NULL,
      payload TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rollback_snapshot (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      saved_at TEXT NOT NULL,
      payload TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS staff_accounts (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      staff_name TEXT NOT NULL,
      role TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS housekeeping_tasks (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      task_type TEXT NOT NULL,
      status TEXT NOT NULL,
      service_date TEXT NOT NULL,
      source_booking_id TEXT NOT NULL DEFAULT '',
      idempotency_key TEXT UNIQUE,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_hk_room_date ON housekeeping_tasks(room_id, service_date, status);

    CREATE TABLE IF NOT EXISTS maintenance_issues (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      status TEXT NOT NULL,
      blocks_room INTEGER NOT NULL DEFAULT 0,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_issues_room_status ON maintenance_issues(room_id, status);

    CREATE TABLE IF NOT EXISTS media_photos (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      data_blob BLOB NOT NULL,
      uploaded_by TEXT NOT NULL,
      uploaded_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS finance_transactions (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      voucher_code TEXT UNIQUE NOT NULL,
      tx_type TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      booking_id TEXT NOT NULL DEFAULT '',
      group_code TEXT NOT NULL DEFAULT '',
      amount INTEGER NOT NULL,
      received_date TEXT,
      fund_id TEXT NOT NULL,
      idempotency_key TEXT UNIQUE NOT NULL,
      reconciled INTEGER NOT NULL DEFAULT 0,
      payload TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ftx_booking ON finance_transactions(booking_id);
    CREATE INDEX IF NOT EXISTS idx_ftx_group ON finance_transactions(group_code);
    CREATE INDEX IF NOT EXISTS idx_ftx_date ON finance_transactions(received_date);
    CREATE INDEX IF NOT EXISTS idx_ftx_fund ON finance_transactions(fund_id);

    CREATE TABLE IF NOT EXISTS supplier_invoices (
      id TEXT PRIMARY KEY,
      supplier_name TEXT NOT NULL,
      voucher_no TEXT NOT NULL,
      accounting_month TEXT NOT NULL,
      due_date TEXT NOT NULL DEFAULT '',
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sinv_month ON supplier_invoices(accounting_month);
    CREATE INDEX IF NOT EXISTS idx_sinv_due ON supplier_invoices(due_date);
    CREATE INDEX IF NOT EXISTS idx_sinv_supplier ON supplier_invoices(supplier_name);

    CREATE TABLE IF NOT EXISTS cash_shifts (
      id TEXT PRIMARY KEY,
      shift_code TEXT NOT NULL,
      fund_id TEXT NOT NULL,
      shift_date TEXT NOT NULL,
      status TEXT NOT NULL,
      open_idempotency_key TEXT UNIQUE,
      close_idempotency_key TEXT UNIQUE,
      confirm_idempotency_key TEXT UNIQUE,
      payload TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_shifts_fund_status ON cash_shifts(fund_id, status);
    CREATE INDEX IF NOT EXISTS idx_shifts_date ON cash_shifts(shift_date);

    CREATE TABLE IF NOT EXISTS daily_closes (
      business_day TEXT PRIMARY KEY,
      closed_at TEXT NOT NULL,
      closed_by TEXT NOT NULL,
      report TEXT NOT NULL
    );
  `);

  const stmtGetDailyClose = db.prepare("SELECT business_day, closed_at, closed_by, report FROM daily_closes WHERE business_day = ? LIMIT 1");
  const stmtInsertDailyClose = db.prepare("INSERT INTO daily_closes (business_day, closed_at, closed_by, report) VALUES (?, ?, ?, ?)");
  const stmtGetAllBookings = db.prepare("SELECT payload FROM bookings ORDER BY checkin ASC, room_id ASC, id ASC");
  const stmtDeleteAllBookings = db.prepare("DELETE FROM bookings");
  const stmtUpsertBooking = db.prepare(`
    INSERT OR REPLACE INTO bookings (id, room_id, checkin, checkout, revision, idempotency_key, payload, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtDeleteBookingById = db.prepare("DELETE FROM bookings WHERE id = ?");
  const stmtFindByIdempotency = db.prepare("SELECT payload FROM bookings WHERE idempotency_key = ?");
  const stmtGetAudit = db.prepare("SELECT payload FROM audit_logs ORDER BY seq DESC LIMIT ?");
  const stmtInsertAudit = db.prepare("INSERT INTO audit_logs (id, ts, action, payload) VALUES (?, ?, ?, ?)");
  const stmtTrimAudit = db.prepare("DELETE FROM audit_logs WHERE seq NOT IN (SELECT seq FROM audit_logs ORDER BY seq DESC LIMIT ?)");
  const stmtGetAutoBackups = db.prepare("SELECT payload FROM auto_backups ORDER BY seq DESC LIMIT ?");
  const stmtGetAutoBackupById = db.prepare("SELECT payload FROM auto_backups WHERE id = ?");
  const stmtInsertAutoBackup = db.prepare("INSERT INTO auto_backups (id, ts, action, summary, count, payload) VALUES (?, ?, ?, ?, ?, ?)");
  const stmtTrimAutoBackups = db.prepare("DELETE FROM auto_backups WHERE seq NOT IN (SELECT seq FROM auto_backups ORDER BY seq DESC LIMIT ?)");
  const stmtGetRollback = db.prepare("SELECT payload FROM rollback_snapshot WHERE id = 1");
  const stmtSetRollback = db.prepare("INSERT OR REPLACE INTO rollback_snapshot (id, saved_at, payload) VALUES (1, ?, ?)");
  const stmtGetMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
  const stmtSetMeta = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");

  const stmtListAccounts = db.prepare("SELECT id, username, staff_name, role, active, created_at, updated_at FROM staff_accounts ORDER BY CASE role WHEN 'super_admin' THEN 0 WHEN 'manager' THEN 1 WHEN 'reception' THEN 2 ELSE 3 END, staff_name ASC");
  const stmtFindAccountByLogin = db.prepare("SELECT id, username, staff_name, role, active, password_hash, created_at, updated_at FROM staff_accounts WHERE LOWER(username) = LOWER(?) OR LOWER(staff_name) = LOWER(?) LIMIT 1");
  const stmtGetAccountById = db.prepare("SELECT id, username, staff_name, role, active, password_hash, created_at, updated_at FROM staff_accounts WHERE id = ? LIMIT 1");
  const stmtFindSuperAdmin = db.prepare("SELECT id, username, staff_name, role, active, password_hash, created_at, updated_at FROM staff_accounts WHERE role = 'super_admin' LIMIT 1");
  const stmtCountActiveManagers = db.prepare("SELECT COUNT(*) AS cnt FROM staff_accounts WHERE role IN ('super_admin', 'manager') AND active = 1");
  const stmtInsertAccount = db.prepare("INSERT INTO staff_accounts (id, username, staff_name, role, active, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const stmtUpdateAccount = db.prepare("UPDATE staff_accounts SET staff_name = ?, role = ?, active = ?, password_hash = ?, updated_at = ? WHERE id = ?");
  const stmtDeleteAccountById = db.prepare("DELETE FROM staff_accounts WHERE id = ?");

  const stmtListHkTasks = db.prepare("SELECT payload FROM housekeeping_tasks ORDER BY service_date DESC, updated_at DESC");
  const stmtGetHkTaskById = db.prepare("SELECT payload FROM housekeeping_tasks WHERE id = ? LIMIT 1");
  const stmtGetHkTaskByIdem = db.prepare("SELECT payload FROM housekeeping_tasks WHERE idempotency_key = ? LIMIT 1");
  const stmtUpsertHkTask = db.prepare(`
    INSERT OR REPLACE INTO housekeeping_tasks (id, room_id, task_type, status, service_date, source_booking_id, idempotency_key, payload, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtDeleteAllHkTasks = db.prepare("DELETE FROM housekeeping_tasks");

  const stmtListIssues = db.prepare("SELECT payload FROM maintenance_issues ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END, updated_at DESC");
  const stmtGetIssueById = db.prepare("SELECT payload FROM maintenance_issues WHERE id = ? LIMIT 1");
  const stmtUpsertIssue = db.prepare(`
    INSERT OR REPLACE INTO maintenance_issues (id, room_id, status, blocks_room, payload, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const stmtDeleteAllIssues = db.prepare("DELETE FROM maintenance_issues");

  const stmtInsertPhoto = db.prepare("INSERT INTO media_photos (id, kind, mime_type, size_bytes, data_blob, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const stmtGetPhotoById = db.prepare("SELECT id, kind, mime_type, size_bytes, data_blob, uploaded_by, uploaded_at FROM media_photos WHERE id = ? LIMIT 1");
  const stmtGetPhotoMetaById = db.prepare("SELECT id, kind, mime_type, size_bytes, uploaded_by, uploaded_at FROM media_photos WHERE id = ? LIMIT 1");
  const stmtListPhotoIds = db.prepare("SELECT id FROM media_photos");

  const stmtListFinanceTx = db.prepare("SELECT payload FROM finance_transactions ORDER BY seq ASC");
  const stmtGetFinanceTxById = db.prepare("SELECT payload FROM finance_transactions WHERE id = ? LIMIT 1");
  const stmtGetFinanceTxByIdem = db.prepare("SELECT payload FROM finance_transactions WHERE idempotency_key = ? LIMIT 1");
  const stmtListSupplierInvoices = db.prepare("SELECT payload FROM supplier_invoices ORDER BY accounting_month DESC, due_date ASC, updated_at DESC");
  const stmtGetSupplierInvoiceById = db.prepare("SELECT payload FROM supplier_invoices WHERE id = ? LIMIT 1");
  const stmtUpsertSupplierInvoice = db.prepare(`
    INSERT OR REPLACE INTO supplier_invoices (id, supplier_name, voucher_no, accounting_month, due_date, payload, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtDeleteSupplierInvoiceById = db.prepare("DELETE FROM supplier_invoices WHERE id = ?");
  const stmtDeleteAllSupplierInvoices = db.prepare("DELETE FROM supplier_invoices");

  const stmtListCashShifts = db.prepare("SELECT payload FROM cash_shifts ORDER BY opened_at DESC, id DESC");
  const stmtGetCashShiftById = db.prepare("SELECT payload FROM cash_shifts WHERE id = ? LIMIT 1");
  const stmtGetCashShiftByOpenIdem = db.prepare("SELECT payload FROM cash_shifts WHERE open_idempotency_key = ? LIMIT 1");
  const stmtGetCashShiftByCloseIdem = db.prepare("SELECT payload FROM cash_shifts WHERE close_idempotency_key = ? LIMIT 1");
  const stmtGetCashShiftByConfirmIdem = db.prepare("SELECT payload FROM cash_shifts WHERE confirm_idempotency_key = ? LIMIT 1");
  const stmtGetOpenShiftByFund = db.prepare("SELECT payload FROM cash_shifts WHERE fund_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1");
  const stmtGetPendingHandoverByFund = db.prepare("SELECT payload FROM cash_shifts WHERE fund_id = ? AND status = 'pending_handover' ORDER BY opened_at DESC LIMIT 1");
  const stmtUpsertCashShift = db.prepare(`
    INSERT OR REPLACE INTO cash_shifts (id, shift_code, fund_id, shift_date, status, open_idempotency_key, close_idempotency_key, confirm_idempotency_key, payload, opened_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtDeleteAllCashShifts = db.prepare("DELETE FROM cash_shifts");

  const stmtInsertFinanceTx = db.prepare(`
    INSERT INTO finance_transactions (id, voucher_code, tx_type, entity_type, booking_id, group_code, amount, received_date, fund_id, idempotency_key, reconciled, payload, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtUpdateFinanceTx = db.prepare(`
    UPDATE finance_transactions
    SET received_date = ?, fund_id = ?, reconciled = ?, payload = ?
    WHERE id = ?
  `);
  const stmtDeleteAllFinanceTx = db.prepare("DELETE FROM finance_transactions");

  function runInTransaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  function getStoreVersionInternal() {
    const row = stmtGetMeta.get("storeVersion");
    return row ? Number(row.value) || 0 : 0;
  }

  function bumpStoreVersionInternal() {
    const next = getStoreVersionInternal() + 1;
    stmtSetMeta.run("storeVersion", String(next));
    stmtSetMeta.run("updatedAt", new Date().toISOString());
    return next;
  }

  function readBookingsInternal() {
    const rows = stmtGetAllBookings.all();
    const list = rows.map((r) => JSON.parse(r.payload));
    Core.normalizeDormSlots(list);
    return list;
  }

  function saveRollbackInternal(previousBookings, extraState = null) {
    if (!Array.isArray(previousBookings)) return;
    const payload = {
      savedAt: new Date().toISOString(),
      bookings: previousBookings
    };
    if (extraState && typeof extraState === "object") {
      if (extraState.financeState) payload.financeState = extraState.financeState;
      if (extraState.operatingCosts) payload.operatingCosts = extraState.operatingCosts;
      if (extraState.enterpriseGlState) payload.enterpriseGlState = extraState.enterpriseGlState;
      if (Array.isArray(extraState.housekeepingTasks)) payload.housekeepingTasks = extraState.housekeepingTasks;
      if (Array.isArray(extraState.maintenanceIssues)) payload.maintenanceIssues = extraState.maintenanceIssues;
    }
    stmtSetRollback.run(payload.savedAt, JSON.stringify(payload));
  }

  function recordAutoBackupInternal(action, summary, nextBookings, meta = {}) {
    const snapshotId = `snap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const ts = new Date().toISOString();
    const entry = {
      id: snapshotId,
      ts,
      action,
      summary,
      roomId: meta.roomId || "",
      guestName: meta.guestName || "",
      confirmedBy: meta.confirmedBy || "",
      count: nextBookings.length,
      bookings: nextBookings
    };
    stmtInsertAutoBackup.run(snapshotId, ts, action, summary, nextBookings.length, JSON.stringify(entry));
    stmtTrimAutoBackups.run(maxAutoBackups);
    return snapshotId;
  }

  function appendAuditInternal(entry) {
    const logEntry = {
      id: `log_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      ts: new Date().toISOString(),
      ...entry
    };
    stmtInsertAudit.run(logEntry.id, logEntry.ts, logEntry.action || "UNKNOWN", JSON.stringify(logEntry));
    stmtTrimAudit.run(MAX_AUDIT_ENTRIES);
    return logEntry;
  }

  function replaceBookingsInternal(list) {
    stmtDeleteAllBookings.run();
    for (const b of list) {
      stmtUpsertBooking.run(
        b.id,
        b.roomId,
        b.checkin,
        b.checkout,
        Number(b.revision) || 1,
        b.idempotencyKey || null,
        JSON.stringify(b),
        b.updatedAt || new Date().toISOString()
      );
    }
  }

  function initialize() {
    return runInTransaction(() => {
      const initialized = stmtGetMeta.get("initialized");
      const current = readBookingsInternal();
      if (!initialized) {
        if (current.length === 0 && seedOnEmpty) {
          const sample = Core.createSampleBookings();
          Core.normalizeDormSlots(sample);
          replaceBookingsInternal(sample);
          bumpStoreVersionInternal();
        }
        stmtSetMeta.run("initialized", "1");
      }
      return {
        ok: true,
        storeVersion: getStoreVersionInternal(),
        bookings: readBookingsInternal()
      };
    });
  }

  function getOperatingCosts() {
    try {
      const row = stmtGetMeta.get("operating_costs_v1");
      if (!row || !row.value) return Core.createDefaultOperatingCostsState();
      return Core.sanitizeOperatingCostsState(JSON.parse(row.value));
    } catch {
      return Core.createDefaultOperatingCostsState();
    }
  }

  function saveOperatingCosts(nextState) {
    return runInTransaction(() => {
      const clean = Core.sanitizeOperatingCostsState(nextState);
      clean.updatedAt = new Date().toISOString();
      stmtSetMeta.run("operating_costs_v1", JSON.stringify(clean));
      const storeVersion = bumpStoreVersionInternal();
      return {
        ok: true,
        storeVersion,
        operatingCosts: clean,
        bookings: readBookingsInternal()
      };
    });
  }

  function readEnterpriseGlInternal() {
    try {
      const row = stmtGetMeta.get("enterprise_gl_v1");
      if (!row || !row.value) return EnterpriseReport.createDefaultEnterpriseGlState();
      return EnterpriseReport.sanitizeEnterpriseGlState(JSON.parse(row.value));
    } catch {
      return EnterpriseReport.createDefaultEnterpriseGlState();
    }
  }

  function writeEnterpriseGlInternal(nextGl) {
    const clean = EnterpriseReport.sanitizeEnterpriseGlState(nextGl);
    clean.glVersion = (Number(clean.glVersion) || 0) + 1;
    clean.updatedAt = new Date().toISOString();
    stmtSetMeta.run("enterprise_gl_v1", JSON.stringify(clean));
    return clean;
  }

  function getEnterpriseGlState(role = "manager") {
    const normRole = Core.normalizeRole(role);
    if (!Core.hasPermission(normRole, "reports:management")) return null;
    return readEnterpriseGlInternal();
  }

  function readHousekeepingTasksInternal() {
    return stmtListHkTasks.all().map((r) => Core.sanitizeHousekeepingTask(JSON.parse(r.payload))).filter(Boolean);
  }

  function readMaintenanceIssuesInternal() {
    return stmtListIssues.all().map((r) => Core.sanitizeMaintenanceIssue(JSON.parse(r.payload))).filter(Boolean);
  }

  function readDepositHoldsInternal() {
    try {
      const row = stmtGetMeta.get("deposit_holds_v1");
      if (!row || !row.value) return [];
      const parsed = JSON.parse(row.value);
      const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.holds) ? parsed.holds : []);
      return Core.sanitizeDepositHoldsList(list);
    } catch {
      return [];
    }
  }

  function writeDepositHoldsInternal(holds) {
    const clean = Core.sanitizeDepositHoldsList(holds);
    stmtSetMeta.run("deposit_holds_v1", JSON.stringify({ holds: clean, updatedAt: new Date().toISOString() }));
    return clean;
  }

  function getDepositHolds() {
    return readDepositHoldsInternal();
  }

  function saveDepositHold(rawHold, opts = {}) {
    return runInTransaction(() => {
      const current = readDepositHoldsInternal();
      const existing = rawHold && rawHold.id ? current.find((h) => h.id === rawHold.id) : null;
      const nowIso = new Date().toISOString();
      const actorName = Core.sanitizeText(opts.actorName, 60);
      const merged = {
        ...(existing || {}),
        ...(rawHold || {}),
        createdAt: existing ? existing.createdAt : nowIso,
        createdBy: existing ? existing.createdBy : (actorName || Core.sanitizeText(rawHold && rawHold.createdBy, 60)),
        updatedAt: nowIso
      };
      const sanitized = Core.sanitizeDepositHold(merged);
      if (!sanitized.ok) {
        return { ok: false, status: 400, code: "VALIDATION_ERROR", error: sanitized.error };
      }
      const hold = sanitized.hold;
      const next = existing
        ? current.map((h) => (h.id === hold.id ? hold : h))
        : [hold, ...current];
      const savedList = writeDepositHoldsInternal(next);
      const storeVersion = bumpStoreVersionInternal();
      const auditEntry = appendAuditInternal({
        action: existing ? "HOLD_UPDATE" : "HOLD_CREATE",
        holdId: hold.id,
        actorName,
        summary: `${existing ? "Cập nhật" : "Thêm"} đoàn chờ cọc ${hold.groupName} (${hold.roomIds.map((r) => `P.${r}`).join(", ")} • ${Core.formatDateVN(hold.checkin)} → ${Core.formatDateVN(hold.checkout)})`
      });
      return {
        ok: true,
        isUpdate: Boolean(existing),
        hold,
        depositHolds: savedList,
        bookings: readBookingsInternal(),
        auditEntry,
        storeVersion
      };
    });
  }

  function deleteDepositHold(holdId, opts = {}) {
    return runInTransaction(() => {
      const current = readDepositHoldsInternal();
      const target = current.find((h) => h.id === holdId);
      if (!target) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy đoàn chờ cọc để xóa." };
      }
      const savedList = writeDepositHoldsInternal(current.filter((h) => h.id !== holdId));
      const storeVersion = bumpStoreVersionInternal();
      const actorName = Core.sanitizeText(opts.actorName, 60);
      const auditEntry = appendAuditInternal({
        action: "HOLD_DELETE",
        holdId: target.id,
        actorName,
        summary: `Hủy chờ cọc đoàn ${target.groupName} (${target.roomIds.map((r) => `P.${r}`).join(", ")})`
      });
      return {
        ok: true,
        deletedId: holdId,
        depositHolds: savedList,
        bookings: readBookingsInternal(),
        auditEntry,
        storeVersion
      };
    });
  }

  function promoteDepositHold(holdId, opts = {}) {
    return runInTransaction(() => {
      const holds = readDepositHoldsInternal();
      const target = holds.find((h) => h.id === holdId);
      if (!target) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy đoàn chờ cọc để chốt phòng." };
      }
      const latest = readBookingsInternal();
      if (target.status === "promoted") {
        const created = latest.filter((b) => (target.promotedBookingIds || []).includes(b.id));
        return {
          ok: true,
          idempotentHit: true,
          hold: target,
          createdBookings: created,
          bookings: latest,
          depositHolds: holds,
          storeVersion: getStoreVersionInternal()
        };
      }
      if (target.status !== "waiting") {
        return { ok: false, status: 400, code: "INVALID_HOLD_STATUS", error: "Đoàn chờ cọc này đã bị hủy, không thể chốt phòng." };
      }

      const evalStatus = Core.evaluateDepositHoldStatus(target, latest);
      if (evalStatus.hasConflict) {
        const msg = evalStatus.conflictedRooms
          .map((c) => `P.${c.roomId} (${c.guestName || "đã có khách"})`)
          .join(", ");
        return {
          ok: false,
          status: 409,
          code: "HOLD_CONFLICT",
          conflictedRooms: evalStatus.conflictedRooms,
          availableRoomIds: evalStatus.availableRoomIds,
          storeVersion: getStoreVersionInternal(),
          error: `Không thể chốt vì các phòng sau đã có đoàn khác đặt: ${msg}. Hãy đổi sang phòng trống khác trước khi chốt.`
        };
      }

      const actorName = Core.sanitizeText(opts.actorName, 60);
      const built = Core.buildBookingsFromDepositHold(target, actorName);
      if (!built.ok) {
        return { ok: false, status: 400, code: "VALIDATION_ERROR", error: built.error };
      }

      // Check idempotency keys before inserting any room so retries are 100% atomic & safe
      const existingByIdem = built.bookings
        .map((rec) => (rec.idempotencyKey ? stmtFindByIdempotency.get(rec.idempotencyKey) : null))
        .filter(Boolean);
      if (existingByIdem.length > 0) {
        return {
          ok: true,
          idempotentHit: true,
          hold: target,
          createdBookings: existingByIdem.map((r) => JSON.parse(r.payload)),
          bookings: latest,
          depositHolds: holds,
          storeVersion: getStoreVersionInternal()
        };
      }

      saveRollbackInternal(latest);
      for (const record of built.bookings) {
        stmtUpsertBooking.run(
          record.id,
          record.roomId,
          record.checkin,
          record.checkout,
          Number(record.revision) || 1,
          record.idempotencyKey || null,
          JSON.stringify(record),
          record.updatedAt
        );
      }

      const nowIso = new Date().toISOString();
      const updatedHold = {
        ...target,
        bookingCode: built.sharedBookingCode || target.bookingCode,
        status: "promoted",
        promotedAt: nowIso,
        promotedBy: actorName,
        promotedBookingIds: built.bookings.map((b) => b.id),
        updatedAt: nowIso
      };
      const savedHolds = writeDepositHoldsInternal(holds.map((h) => (h.id === target.id ? updatedHold : h)));
      const nextBookings = readBookingsInternal();
      const storeVersion = bumpStoreVersionInternal();
      const summary = `Chốt cọc thành phòng: ${target.groupName} (${target.roomIds.map((r) => `P.${r}`).join(", ")} • ${Core.formatDateVN(target.checkin)} → ${Core.formatDateVN(target.checkout)})`;
      const snapshotId = recordAutoBackupInternal("HOLD_PROMOTE", summary, nextBookings);
      const auditEntry = appendAuditInternal({
        action: "HOLD_PROMOTE",
        holdId: target.id,
        actorName,
        bookingIds: updatedHold.promotedBookingIds,
        snapshotId,
        summary
      });
      return {
        ok: true,
        idempotentHit: false,
        hold: updatedHold,
        createdBookings: built.bookings,
        bookings: nextBookings,
        depositHolds: savedHolds,
        snapshotId,
        auditEntry,
        storeVersion
      };
    });
  }

  function listStaffAccountsInternal() {
    return stmtListAccounts.all().map((r) => Core.sanitizeStaffAccountPublic({
      id: r.id,
      username: r.username,
      staffName: r.staff_name,
      role: r.role,
      active: Boolean(r.active),
      createdAt: r.created_at,
      updatedAt: r.updated_at
    })).filter(Boolean);
  }

  function readFinanceAuxInternal() {
    try {
      const row = stmtGetMeta.get("finance_aux_v1");
      if (!row || !row.value) return Core.createDefaultFinanceState();
      return Core.sanitizeFinanceState(JSON.parse(row.value));
    } catch {
      return Core.createDefaultFinanceState();
    }
  }

  function writeFinanceAuxInternal(aux) {
    const clean = {
      version: 1,
      ledgerVersion: Math.max(0, Math.trunc(Number(aux.ledgerVersion) || 0)),
      voucherSeq: Math.max(0, Math.trunc(Number(aux.voucherSeq) || 0)),
      openingBalances: Array.isArray(aux.openingBalances) ? aux.openingBalances : [],
      reconciliationChecks: Array.isArray(aux.reconciliationChecks) ? aux.reconciliationChecks : [],
      syncLogs: Array.isArray(aux.syncLogs) ? aux.syncLogs.slice(0, 120) : [],
      migrationHistory: Array.isArray(aux.migrationHistory) ? aux.migrationHistory.slice(0, 20) : [],
      updatedAt: new Date().toISOString()
    };
    stmtSetMeta.run("finance_aux_v1", JSON.stringify(clean));
    return clean;
  }

  function readSupplierInvoicesInternal() {
    return stmtListSupplierInvoices.all().map((r) => Core.sanitizeSupplierInvoice(JSON.parse(r.payload))).filter(Boolean);
  }

  function readCashShiftsInternal() {
    return stmtListCashShifts.all().map((r, i) => Core.sanitizeCashShift(JSON.parse(r.payload), i)).filter(Boolean);
  }

  function upsertCashShiftInternal(shift) {
    const clean = Core.sanitizeCashShift(shift);
    stmtUpsertCashShift.run(
      clean.id,
      clean.shiftCode,
      clean.fundId,
      clean.shiftDate,
      clean.status,
      clean.openIdempotencyKey || null,
      clean.closeIdempotencyKey || null,
      clean.confirmIdempotencyKey || null,
      JSON.stringify(clean),
      clean.openedAt,
      clean.updatedAt
    );
    return clean;
  }

  function findActiveOpenShiftIdInternal(fundId = "cash_frontdesk") {
    const row = stmtGetOpenShiftByFund.get(fundId);
    if (!row) return "";
    try {
      const sh = JSON.parse(row.payload);
      return sh && sh.id ? sh.id : "";
    } catch {
      return "";
    }
  }

  function nextShiftCodeInternal(shiftDateISO) {
    const datePart = (Core.isValidISODate(shiftDateISO) ? shiftDateISO : Core.getVietnamTodayISO()).replace(/-/g, "");
    const existing = readCashShiftsInternal().filter((s) => s.shiftDate === shiftDateISO);
    let seq = existing.length + 1;
    const used = new Set(existing.map((s) => s.shiftCode));
    let code = `CA-${datePart}-${String(seq).padStart(2, "0")}`;
    while (used.has(code)) {
      seq += 1;
      code = `CA-${datePart}-${String(seq).padStart(2, "0")}`;
    }
    return code;
  }

  function readFinanceStateInternal() {
    const aux = readFinanceAuxInternal();
    const transactions = stmtListFinanceTx.all().map((r) => Core.sanitizeFinanceTransaction(JSON.parse(r.payload))).filter(Boolean);
    const supplierInvoices = readSupplierInvoicesInternal();
    const cashShifts = readCashShiftsInternal();
    return {
      ...aux,
      version: 3,
      voucherSeq: Math.max(aux.voucherSeq || 0, transactions.length),
      transactions,
      supplierInvoices,
      cashShifts
    };
  }

  function isShiftOwnedByActor(shift, actor) {
    if (!shift || !actor) return false;
    const actorUser = String(actor.username || "").trim().toLowerCase();
    const actorName = String(actor.staffName || actor.actorName || "").trim().toLowerCase();
    if (actorUser && (String(shift.outgoingUsername || "").toLowerCase() === actorUser || String(shift.incomingUsername || "").toLowerCase() === actorUser)) {
      return true;
    }
    if (actorName && (String(shift.outgoingStaffName || "").toLowerCase() === actorName || String(shift.incomingStaffName || "").toLowerCase() === actorName || String(shift.targetIncomingStaffName || "").toLowerCase() === actorName)) {
      return true;
    }
    return false;
  }

  function getFinanceStateForRole(role, actor = null) {
    const normRole = Core.normalizeRole(role);
    if (normRole === "housekeeping") return null;
    const full = readFinanceStateInternal();
    if (normRole === "reception") {
      // Reception can collect payments, view AR, and operate counter cash shifts (cash_frontdesk),
      // including seeing counter cash vouchers (cash customer/refund/supplier/transfer) and guest bank transfers for lookup.
      // Reception CANNOT view supplier invoices/payables, bank opening balances/adjustments, or other staff's historical manager-only shift archive.
      const cashShiftsAll = (full.cashShifts || []).filter((s) => s && s.fundId === "cash_frontdesk");
      const latestConfirmed = cashShiftsAll
        .filter((s) => s.status === "confirmed")
        .sort((a, b) => String(b.confirmedAt || b.closedAt || b.openedAt).localeCompare(String(a.confirmedAt || a.closedAt || a.openedAt)))[0] || null;
      const visibleShifts = cashShiftsAll.filter((s) => (
        s.status === "open"
        || s.status === "pending_handover"
        || (latestConfirmed && s.id === latestConfirmed.id)
        || (actor ? isShiftOwnedByActor(s, actor) : false)
      ));
      return {
        version: full.version,
        ledgerVersion: full.ledgerVersion,
        voucherSeq: full.voucherSeq,
        transactions: full.transactions.filter((t) => (
          t.txType === "customer_payment"
          || t.txType === "customer_refund"
          || t.txType === "legacy_payment"
          || t.fundId === "cash_frontdesk"
          || t.fromFundId === "cash_frontdesk"
          || t.toFundId === "cash_frontdesk"
        )),
        supplierInvoices: [],
        cashShifts: visibleShifts,
        openingBalances: (full.openingBalances || []).filter((o) => o && o.fundId === "cash_frontdesk"),
        reconciliationChecks: (full.reconciliationChecks || []).filter((c) => c && c.fundId === "cash_frontdesk"),
        syncLogs: [],
        migrationHistory: [],
        updatedAt: full.updatedAt
      };
    }
    return full;
  }

  function nextVoucherCodeInternal(aux, txType, dateISO) {
    const meta = Core.FINANCE_TX_TYPES[txType] || Core.FINANCE_TX_TYPES.customer_payment;
    const ym = (dateISO && /^\d{4}-\d{2}/.test(dateISO) ? dateISO.slice(0, 7) : Core.getVietnamTodayISO().slice(0, 7)).replace("-", "");
    aux.voucherSeq = (Number(aux.voucherSeq) || 0) + 1;
    let candidate = `${meta.prefix}-${ym}-${String(aux.voucherSeq).padStart(4, "0")}`;
    const stmtCheck = db.prepare("SELECT 1 FROM finance_transactions WHERE voucher_code = ? LIMIT 1");
    while (stmtCheck.get(candidate)) {
      aux.voucherSeq += 1;
      candidate = `${meta.prefix}-${ym}-${String(aux.voucherSeq).padStart(4, "0")}`;
    }
    return candidate;
  }

  function insertFinanceTxInternal(tx) {
    stmtInsertFinanceTx.run(
      tx.id,
      tx.voucherCode,
      tx.txType,
      tx.entityType,
      tx.bookingId || "",
      tx.groupCode || "",
      Core.roundVND(tx.amount),
      tx.receivedDate || null,
      tx.fundId,
      tx.idempotencyKey,
      tx.reconciled ? 1 : 0,
      JSON.stringify(tx),
      tx.recordedAt
    );
  }

  // Refresh denormalized paidAmount/paymentStatus on affected booking(s) for legacy calendar badge display ONLY.
  // Authoritative calculations ALWAYS read finance_transactions directly.
  function syncBookingSummaryFromLedgerInternal(bookings, financeState, targetBookingId, targetGroupCode) {
    const { bookingToEntity, entities } = Core.buildFinanceEntities(bookings);
    let entity = targetBookingId ? bookingToEntity.get(targetBookingId) : null;
    if (!entity && targetGroupCode) {
      const nc = Core.normalizeGroupCode(targetGroupCode);
      entity = entities.find((e) => e.entityType === "group" && e.groupCode === nc) || null;
    }
    if (!entity) return;
    const fin = Core.computeEntityFinancials(entity, financeState);
    if (entity.entityType === "booking") {
      const bk = entity.bookings[0];
      const nextPaid = Math.max(0, fin.netPaid);
      const nextStatus = Core.isBookingCancelled(bk)
        ? (nextPaid > Core.parseVND(bk.retainedDepositAmount) ? "overpaid" : "cancelled")
        : (nextPaid > fin.totalPayable ? "overpaid" : fin.remaining === 0 && fin.totalPayable > 0 ? "paid" : nextPaid > 0 ? "deposit" : "unpaid");
      const updated = {
        ...bk,
        paidAmount: nextPaid,
        paymentStatus: nextStatus,
        ledgerManaged: true,
        updatedAt: new Date().toISOString()
      };
      stmtUpsertBooking.run(updated.id, updated.roomId, updated.checkin, updated.checkout, Number(updated.revision) || 1, updated.idempotencyKey || null, JSON.stringify(updated), updated.updatedAt);
    } else {
      // Multi-room group: allocate summary display proportionally ONLY for calendar badge compatibility
      // without duplicating finance_transactions!
      let remToDist = Math.max(0, fin.netPaid);
      const members = entity.bookings;
      for (let i = 0; i < members.length; i++) {
        const bk = members[i];
        const bkPayable = Core.getBookingChargesBreakdown(bk).totalPayable;
        const share = i === members.length - 1 ? remToDist : Math.min(bkPayable, remToDist);
        remToDist = Math.max(0, remToDist - share);
        const nextStatus = Core.isBookingCancelled(bk)
          ? (share > Core.parseVND(bk.retainedDepositAmount) ? "overpaid" : "cancelled")
          : (fin.overpaid > 0 ? "overpaid" : fin.remaining === 0 && fin.totalPayable > 0 ? "paid" : fin.netPaid > 0 ? "deposit" : "unpaid");
        const updated = {
          ...bk,
          paidAmount: share,
          paymentStatus: nextStatus,
          ledgerManaged: true,
          updatedAt: new Date().toISOString()
        };
        stmtUpsertBooking.run(updated.id, updated.roomId, updated.checkin, updated.checkout, Number(updated.revision) || 1, updated.idempotencyKey || null, JSON.stringify(updated), updated.updatedAt);
      }
    }
  }

  function getState() {
    const bookings = readBookingsInternal();
    const auditLogs = stmtGetAudit.all(MAX_AUDIT_ENTRIES).map((r) => JSON.parse(r.payload));
    const autoBackups = stmtGetAutoBackups.all(maxAutoBackups).map((r) => JSON.parse(r.payload));
    const hasRollbackBackup = Boolean(stmtGetRollback.get());
    const operatingCosts = getOperatingCosts();
    const financeState = readFinanceStateInternal();
    const enterpriseGlState = readEnterpriseGlInternal();
    const housekeepingTasks = readHousekeepingTasksInternal();
    const maintenanceIssues = readMaintenanceIssuesInternal();
    const depositHolds = readDepositHoldsInternal();
    const roomStatuses = Core.computeAllRoomOperationalStatuses(housekeepingTasks, maintenanceIssues, Core.getTodayISO());
    return {
      ok: true,
      storeVersion: getStoreVersionInternal(),
      bookings,
      auditLogs,
      autoBackups,
      hasRollbackBackup,
      operatingCosts,
      financeState,
      enterpriseGlState,
      housekeepingTasks,
      maintenanceIssues,
      depositHolds,
      roomStatuses,
      serverTime: new Date().toISOString()
    };
  }

  function getStateForRole(role, actor = null) {
    const normRole = Core.normalizeRole(role);
    const housekeepingTasks = readHousekeepingTasksInternal();
    const maintenanceIssues = readMaintenanceIssuesInternal();
    const roomStatuses = Core.computeAllRoomOperationalStatuses(housekeepingTasks, maintenanceIssues, Core.getTodayISO());
    const base = {
      ok: true,
      storeVersion: getStoreVersionInternal(),
      housekeepingTasks,
      maintenanceIssues,
      roomStatuses,
      serverTime: new Date().toISOString()
    };
    if (normRole === "housekeeping") {
      // STRICT PII ISOLATION: housekeeping receives ZERO guest bookings, ZERO holds, ZERO prices/payments, ZERO costs, ZERO finance, ZERO audit logs
      return {
        ...base,
        bookings: [],
        depositHolds: [],
        auditLogs: [],
        autoBackups: [],
        hasRollbackBackup: false,
        operatingCosts: null,
        financeState: null,
        enterpriseGlState: null
      };
    }
    const bookings = readBookingsInternal();
    const depositHolds = readDepositHoldsInternal();
    const auditLogs = stmtGetAudit.all(MAX_AUDIT_ENTRIES).map((r) => JSON.parse(r.payload));
    if (normRole === "reception") {
      return {
        ...base,
        bookings,
        depositHolds,
        auditLogs,
        autoBackups: [],
        hasRollbackBackup: false,
        operatingCosts: null,
        financeState: getFinanceStateForRole("reception", actor),
        enterpriseGlState: null
      };
    }
    // manager & super_admin: full operational access; ONLY super_admin receives accounts registry!
    return {
      ...base,
      bookings,
      depositHolds,
      auditLogs,
      autoBackups: stmtGetAutoBackups.all(maxAutoBackups).map((r) => JSON.parse(r.payload)),
      hasRollbackBackup: Boolean(stmtGetRollback.get()),
      operatingCosts: getOperatingCosts(),
      financeState: getFinanceStateForRole(normRole, actor),
      enterpriseGlState: readEnterpriseGlInternal(),
      accounts: normRole === "super_admin" ? listStaffAccountsInternal() : []
    };
  }

  function saveBooking(rawInput, opts = {}) {
    return runInTransaction(() => {
      const explicitIdem = Core.sanitizeText(opts.idempotencyKey, 80);
      const isCreateRequest = !(rawInput && rawInput.id);
      const idempotencyKey = explicitIdem || (isCreateRequest ? Core.sanitizeText(rawInput && rawInput.idempotencyKey, 80) : "");

      // Server-side idempotency guard inside SQLite transaction (prevents duplicate creates on double-tap / retry)
      if (isCreateRequest && idempotencyKey) {
        const dupRow = stmtFindByIdempotency.get(idempotencyKey);
        if (dupRow) {
          const dup = JSON.parse(dupRow.payload);
          return {
            ok: true,
            idempotentHit: true,
            booking: dup,
            bookings: readBookingsInternal(),
            financeState: readFinanceStateInternal(),
            storeVersion: getStoreVersionInternal()
          };
        }
      }

      const latest = readBookingsInternal();
      const existingIdx = rawInput && rawInput.id ? latest.findIndex((b) => b.id === rawInput.id) : -1;
      const existingRecord = existingIdx >= 0 ? latest[existingIdx] : null;

      // Optimistic revision lock inside transaction
      if (existingRecord && opts.expectedRevision !== undefined && opts.expectedRevision !== null) {
        const currentRev = Number(existingRecord.revision) || 1;
        if (currentRev !== Number(opts.expectedRevision)) {
          return {
            ok: false,
            status: 409,
            code: "CONFLICT_STALE_EDIT",
            currentBooking: existingRecord,
            storeVersion: getStoreVersionInternal(),
            error: "Đặt phòng này vừa được cập nhật ở thiết bị khác. Nội dung bạn đang nhập vẫn được giữ lại để đối chiếu."
          };
        }
      }

      const sanitized = Core.sanitizeBookingRecord({ ...rawInput, idempotencyKey }, existingRecord);
      if (!sanitized.ok) {
        return { ok: false, status: 400, code: "VALIDATION_ERROR", error: sanitized.error };
      }

      const record = sanitized.record;
      const room = Core.getRoomById(record.roomId);

      // Overbooking check against latest committed SQLite state
      const conflictErr = room.isDorm
        ? Core.checkDormSlotConflict(latest, record, existingRecord ? existingRecord.id : null)
        : Core.checkRegularConflict(latest, record, existingRecord ? existingRecord.id : null);

      if (conflictErr) {
        return {
          ok: false,
          status: 409,
          code: "CONFLICT_OVERBOOKING",
          storeVersion: getStoreVersionInternal(),
          error: conflictErr
        };
      }

      saveRollbackInternal(latest);
      stmtUpsertBooking.run(
        record.id,
        record.roomId,
        record.checkin,
        record.checkout,
        Number(record.revision) || 1,
        record.idempotencyKey || null,
        JSON.stringify(record),
        record.updatedAt
      );

      // Atomic finance ledger sync for initial payment on create OR legacy positive paidAmount delta on edit
      let nextBookings = readBookingsInternal();
      const skipInitialLedger = Boolean(opts.skipInitialLedger || (rawInput && rawInput.skipInitialLedger));
      const actorName = Core.sanitizeText(opts.actorName || record.confirmedBy, 60) || "Lễ tân";
      const prevPaid = existingRecord ? Core.parseVND(existingRecord.paidAmount) : 0;
      const paidDelta = !existingRecord ? Core.parseVND(record.paidAmount) : Math.max(0, Core.parseVND(record.paidAmount) - prevPaid);
      if (!skipInitialLedger && paidDelta > 0) {
        const initIdem = !existingRecord
          ? `init_pay_${record.id}`
          : `edit_pay_${record.id}_r${record.revision}_${paidDelta}`;
        if (!stmtGetFinanceTxByIdem.get(initIdem)) {
          const aux = readFinanceAuxInternal();
          const hasExplicitFund = Boolean(rawInput && rawInput.initialFundId && Core.FINANCE_FUNDS.some((f) => f.id === rawInput.initialFundId && !f.isLegacyBucket));
          const hasExplicitMethod = Boolean(rawInput && rawInput.initialPaymentMethod && Core.PAYMENT_METHODS.some((m) => m.key === rawInput.initialPaymentMethod));
          const methodMeta = hasExplicitMethod
            ? Core.getPaymentMethodMeta(rawInput.initialPaymentMethod)
            : Core.getPaymentMethodMeta(hasExplicitFund && Core.isBankFundId(rawInput.initialFundId) ? "bank_transfer" : "cash");
          const fundId = hasExplicitFund ? rawInput.initialFundId : methodMeta.defaultFundId;
          const totalAmt = Core.parseVND(record.totalAmount);
          const rawStage = Core.sanitizeText(rawInput && rawInput.initialPaymentStage, 32);
          const inferredStage = Core.PAYMENT_STAGES[rawStage]
            ? rawStage
            : (!existingRecord
                ? (totalAmt > 0 && paidDelta >= totalAmt ? "full" : "deposit")
                : "other");
          const customInitNote = Core.sanitizeText(rawInput && rawInput.initialPaymentNote, 300);
          const ts = Core.normalizeFinanceTimestamp((rawInput && rawInput.initialReceivedAt) || Core.getVietnamNowISO());
          const normCode = Core.normalizeGroupCode(record.bookingCode);
          const groupMembers = normCode ? nextBookings.filter((b) => Core.normalizeGroupCode(b.bookingCode) === normCode) : [];
          const isGroup = groupMembers.length >= 2;
          const voucherCode = nextVoucherCodeInternal(aux, "customer_payment", ts.receivedDate);
          const stageLabel = Core.getPaymentStageMeta(inferredStage)?.shortLabel || "Đặt cọc";
          const defaultNote = !existingRecord
            ? `${stageLabel} khi tạo đơn P.${room.name} (${record.guestName})`
            : `Thu bổ sung trên đơn P.${room.name} (${record.guestName})`;
          const tx = Core.sanitizeFinanceTransaction({
            id: `ftx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            voucherCode,
            txType: "customer_payment",
            entityType: isGroup ? "group" : "booking",
            bookingId: record.id,
            groupCode: normCode,
            groupCodeDisplay: record.bookingCode || "",
            amount: paidDelta,
            receivedDate: ts.receivedDate,
            receivedAt: ts.receivedAt,
            recordedAt: new Date().toISOString(),
            paymentMethod: methodMeta.key,
            paymentStage: inferredStage,
            fundId,
            operator: actorName,
            note: customInitNote || defaultNote,
            idempotencyKey: initIdem,
            reconciled: false,
            shiftId: findActiveOpenShiftIdInternal(fundId)
          });
          insertFinanceTxInternal(tx);
          aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
          writeFinanceAuxInternal(aux);
          record.ledgerManaged = true;
          stmtUpsertBooking.run(record.id, record.roomId, record.checkin, record.checkout, Number(record.revision) || 1, record.idempotencyKey || null, JSON.stringify(record), record.updatedAt);
          nextBookings = readBookingsInternal();
        }
      } else if (existingRecord && existingRecord.ledgerManaged) {
        // Price/date/service update on a ledger-managed booking: NEVER wipe payment history — re-sync display summary from ledger!
        const fStateNow = readFinanceStateInternal();
        syncBookingSummaryFromLedgerInternal(nextBookings, fStateNow, record.id, record.bookingCode);
        nextBookings = readBookingsInternal();
      }

      const finalRecord = nextBookings.find((b) => b.id === record.id) || record;
      const storeVersion = bumpStoreVersionInternal();
      const action = existingRecord ? "UPDATE" : "CREATE";
      const summary = `${existingRecord ? "Cập nhật" : "Đặt mới"} P.${room.name} (${Core.formatDateVN(finalRecord.checkin)} → ${Core.formatDateVN(finalRecord.checkout)}) — ${finalRecord.guestName}${finalRecord.confirmedBy ? ` • XN: ${finalRecord.confirmedBy}` : ""}`;
      const changes = existingRecord ? Core.diffBookingChanges(existingRecord, finalRecord) : [];
      const snapshotId = recordAutoBackupInternal(action, summary, nextBookings, {
        roomId: finalRecord.roomId,
        guestName: finalRecord.guestName,
        confirmedBy: finalRecord.confirmedBy || ""
      });
      const auditEntry = appendAuditInternal({
        action,
        bookingId: finalRecord.id,
        roomId: finalRecord.roomId,
        guestName: finalRecord.guestName,
        confirmedBy: finalRecord.confirmedBy || "",
        totalAmount: finalRecord.totalAmount,
        paidAmount: finalRecord.paidAmount,
        remaining: Core.getRemaining(finalRecord),
        changes,
        snapshotId,
        summary
      });

      return {
        ok: true,
        isUpdate: Boolean(existingRecord),
        booking: finalRecord,
        bookings: nextBookings,
        financeState: readFinanceStateInternal(),
        snapshotId,
        auditEntry,
        storeVersion
      };
    });
  }

  function deleteBooking(bookingId, opts = {}) {
    return runInTransaction(() => {
      const latest = readBookingsInternal();
      const target = latest.find((b) => b.id === bookingId);
      if (!target) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Đặt phòng không tồn tại hoặc đã bị xóa ở thiết bị khác." };
      }
      if (opts.expectedRevision !== undefined && opts.expectedRevision !== null) {
        const currentRev = Number(target.revision) || 1;
        if (currentRev !== Number(opts.expectedRevision)) {
          return {
            ok: false,
            status: 409,
            code: "CONFLICT_STALE_EDIT",
            currentBooking: target,
            storeVersion: getStoreVersionInternal(),
            error: "Đặt phòng này vừa được chỉnh sửa ở thiết bị khác. Vui lòng xem bản mới nhất trước khi xóa."
          };
        }
      }

      saveRollbackInternal(latest);
      stmtDeleteBookingById.run(bookingId);
      const nextBookings = readBookingsInternal();
      const storeVersion = bumpStoreVersionInternal();
      const room = Core.getRoomById(target.roomId);
      const summary = `Xóa đặt phòng P.${room ? room.name : target.roomId} (${Core.formatDateVN(target.checkin)} → ${Core.formatDateVN(target.checkout)}) — ${target.guestName}${target.confirmedBy ? ` • XN: ${target.confirmedBy}` : ""}`;
      const snapshotId = recordAutoBackupInternal("DELETE", summary, nextBookings, {
        roomId: target.roomId,
        guestName: target.guestName,
        confirmedBy: target.confirmedBy || ""
      });
      const auditEntry = appendAuditInternal({
        action: "DELETE",
        bookingId: target.id,
        roomId: target.roomId,
        guestName: target.guestName,
        confirmedBy: target.confirmedBy || "",
        totalAmount: target.totalAmount,
        paidAmount: target.paidAmount,
        remaining: Core.getRemaining(target),
        changes: [{ field: "Trạng thái", before: `Đã đặt (${Core.formatVND(target.totalAmount)})`, after: "Đã xóa khỏi lịch" }],
        snapshotId,
        summary
      });

      return { ok: true, deleted: target, bookings: nextBookings, snapshotId, auditEntry, storeVersion };
    });
  }

  function listExistingPhotoIdsInternal() {
    try {
      return new Set(stmtListPhotoIds.all().map((r) => String(r.id || "")).filter(Boolean));
    } catch {
      return new Set();
    }
  }

  function replaceFinanceStateInternal(parsedFinance) {
    stmtDeleteAllFinanceTx.run();
    for (const tx of (parsedFinance.transactions || [])) {
      insertFinanceTxInternal(tx);
    }
    stmtDeleteAllSupplierInvoices.run();
    for (const inv of (parsedFinance.supplierInvoices || [])) {
      stmtUpsertSupplierInvoice.run(
        inv.id, inv.supplierName, inv.voucherNo, inv.accountingMonth,
        inv.dueDate || "", JSON.stringify(inv), inv.updatedAt
      );
    }
    stmtDeleteAllCashShifts.run();
    for (const sh of (parsedFinance.cashShifts || [])) {
      upsertCashShiftInternal(sh);
    }
    writeFinanceAuxInternal(parsedFinance);
  }

  function replaceHousekeepingTasksInternal(tasks) {
    stmtDeleteAllHkTasks.run();
    for (const t of (Array.isArray(tasks) ? tasks : [])) {
      const clean = Core.sanitizeHousekeepingTask(t);
      if (!clean) continue;
      stmtUpsertHkTask.run(
        clean.id,
        clean.roomId,
        clean.taskType,
        clean.status,
        clean.serviceDate,
        clean.sourceBookingId || "",
        clean.idempotencyKey || null,
        JSON.stringify(clean),
        clean.updatedAt
      );
    }
  }

  function replaceMaintenanceIssuesInternal(issues) {
    stmtDeleteAllIssues.run();
    for (const iss of (Array.isArray(issues) ? issues : [])) {
      const clean = Core.sanitizeMaintenanceIssue(iss);
      if (!clean) continue;
      stmtUpsertIssue.run(
        clean.id,
        clean.roomId,
        clean.status,
        clean.blocksRoom ? 1 : 0,
        JSON.stringify(clean),
        clean.updatedAt
      );
    }
  }

  function inspectImportPreview(rawPayload) {
    const existingPhotoIds = listExistingPhotoIdsInternal();
    const inspected = Core.inspectBackupPayload(rawPayload, { existingPhotoIds });
    if (!inspected.ok) {
      return { ok: false, status: 400, code: inspected.code || "INVALID_IMPORT", error: inspected.error, details: inspected.details };
    }
    return {
      ok: true,
      version: inspected.version,
      schema: inspected.schema,
      exportedAt: inspected.exportedAt,
      source: inspected.source,
      hotel: inspected.hotel,
      hasBookings: inspected.hasBookings,
      hasFinanceState: inspected.hasFinanceState,
      hasOperatingCosts: inspected.hasOperatingCosts,
      hasHousekeepingTasks: inspected.hasHousekeepingTasks,
      hasMaintenanceIssues: inspected.hasMaintenanceIssues,
      hasAuditLogs: inspected.hasAuditLogs,
      hasEnterpriseGlState: inspected.hasEnterpriseGlState,
      isLegacyWithoutFinance: inspected.isLegacyWithoutFinance,
      presentSections: inspected.presentSections,
      missingSections: inspected.missingSections,
      warnings: inspected.warnings,
      summary: inspected.summary,
      mediaInventory: inspected.mediaInventory
    };
  }

  function exportUnifiedBackup(meta = {}) {
    const bookings = readBookingsInternal();
    const operatingCosts = getOperatingCosts();
    const financeState = readFinanceStateInternal();
    const enterpriseGlState = readEnterpriseGlInternal();
    const housekeepingTasks = readHousekeepingTasksInternal();
    const maintenanceIssues = readMaintenanceIssuesInternal();
    const depositHolds = readDepositHoldsInternal();
    const auditLogs = stmtGetAudit.all(500).map((r) => JSON.parse(r.payload));
    return Core.buildUnifiedBackupPayload(
      {
        bookings,
        operatingCosts,
        financeState,
        enterpriseGlState,
        housekeepingTasks,
        maintenanceIssues,
        depositHolds,
        auditLogs
      },
      meta
    );
  }

  function restoreFromImport(rawPayload, opts = {}) {
    const existingPhotoIds = listExistingPhotoIdsInternal();
    const inspected = Core.inspectBackupPayload(rawPayload, { existingPhotoIds });
    if (!inspected.ok) {
      return { ok: false, status: 400, code: inspected.code || "INVALID_IMPORT", error: inspected.error, details: inspected.details };
    }
    try {
      return runInTransaction(() => {
        const preExisting = {
          bookings: readBookingsInternal(),
          financeState: readFinanceStateInternal(),
          operatingCosts: getOperatingCosts(),
          enterpriseGlState: readEnterpriseGlInternal(),
          housekeepingTasks: readHousekeepingTasksInternal(),
          maintenanceIssues: readMaintenanceIssuesInternal(),
          depositHolds: readDepositHoldsInternal()
        };
        saveRollbackInternal(preExisting.bookings, preExisting);

        replaceBookingsInternal(inspected.sanitized.bookings);

        if (inspected.hasFinanceState && inspected.sanitized.financeState) {
          replaceFinanceStateInternal(inspected.sanitized.financeState);
        }
        if (inspected.hasOperatingCosts && inspected.sanitized.operatingCosts) {
          const cleanCosts = Core.sanitizeOperatingCostsState(inspected.sanitized.operatingCosts);
          cleanCosts.updatedAt = new Date().toISOString();
          stmtSetMeta.run("operating_costs_v1", JSON.stringify(cleanCosts));
        }
        if (inspected.hasEnterpriseGlState && inspected.sanitized.enterpriseGlState) {
          const cleanGl = EnterpriseReport.sanitizeEnterpriseGlState(inspected.sanitized.enterpriseGlState);
          cleanGl.updatedAt = new Date().toISOString();
          stmtSetMeta.run("enterprise_gl_v1", JSON.stringify(cleanGl));
        }
        if (inspected.hasHousekeepingTasks && inspected.sanitized.housekeepingTasks) {
          replaceHousekeepingTasksInternal(inspected.sanitized.housekeepingTasks);
        }
        if (inspected.hasMaintenanceIssues && inspected.sanitized.maintenanceIssues) {
          replaceMaintenanceIssuesInternal(inspected.sanitized.maintenanceIssues);
        }
        if (inspected.hasDepositHolds && Array.isArray(inspected.sanitized.depositHolds)) {
          writeDepositHoldsInternal(inspected.sanitized.depositHolds);
        }

        if (opts && opts._simulateMidRestoreFailure) {
          throw new Error("SIMULATED_MID_RESTORE_FAILURE");
        }

        // Read back persisted data directly from SQLite and reconcile before committing
        const actualState = {
          bookings: readBookingsInternal(),
          financeState: readFinanceStateInternal(),
          operatingCosts: getOperatingCosts(),
          enterpriseGlState: readEnterpriseGlInternal(),
          housekeepingTasks: readHousekeepingTasksInternal(),
          maintenanceIssues: readMaintenanceIssuesInternal(),
          depositHolds: readDepositHoldsInternal()
        };
        const verification = Core.verifyRestoredState(inspected, actualState, preExisting);
        if (!verification.ok) {
          const mismatch = verification.diffs.map((d) => `${d.label} (lệch ${d.diff})`).join("; ");
          throw new Error(`VERIFY_MISMATCH: ${mismatch}`);
        }

        const storeVersion = bumpStoreVersionInternal();
        const restoredSections = inspected.presentSections.slice();
        const preservedSections = inspected.missingSections.slice();
        const summary = `Khôi phục v${inspected.version}: ${actualState.bookings.length} lượt đặt phòng${
          inspected.hasFinanceState
            ? `, ${actualState.financeState.transactions.length} chứng từ tài chính, ${(actualState.financeState.supplierInvoices || []).length} HĐ NCC, ${(actualState.financeState.cashShifts || []).length} ca`
            : " (giữ nguyên sổ tài chính hiện có)"
        }${inspected.hasOperatingCosts ? ", chi phí vận hành" : ""}${inspected.hasEnterpriseGlState ? `, sổ cái GL (${(actualState.enterpriseGlState.entries || []).length} bút toán)` : ""}.`;
        const snapshotId = recordAutoBackupInternal("RESTORE", summary, actualState.bookings);
        const auditEntry = appendAuditInternal({
          action: "RESTORE",
          actorName: opts && opts.actorName ? Core.sanitizeText(opts.actorName, 60) : "",
          backupVersion: inspected.version,
          restoredSections,
          preservedSections,
          snapshotId,
          summary
        });
        return {
          ok: true,
          bookings: actualState.bookings,
          financeState: actualState.financeState,
          operatingCosts: actualState.operatingCosts,
          enterpriseGlState: actualState.enterpriseGlState,
          housekeepingTasks: actualState.housekeepingTasks,
          maintenanceIssues: actualState.maintenanceIssues,
          depositHolds: actualState.depositHolds,
          restoredSections,
          preservedSections,
          mediaInventory: inspected.mediaInventory,
          verification,
          snapshotId,
          auditEntry,
          storeVersion
        };
      });
    } catch (err) {
      return {
        ok: false,
        status: 500,
        code: "RESTORE_ROLLED_BACK",
        error: `Khôi phục thất bại và đã tự hoàn tác toàn bộ dữ liệu gốc: ${err && err.message ? err.message : "lỗi giao dịch"}`
      };
    }
  }

  function rollbackLastChange() {
    return runInTransaction(() => {
      const row = stmtGetRollback.get();
      if (!row) {
        return { ok: false, status: 404, code: "NO_BACKUP", error: "Chưa có bản dự phòng gần nhất để hoàn tác." };
      }
      const parsed = JSON.parse(row.payload);
      const candidate = Array.isArray(parsed) ? parsed : parsed.bookings;
      const validated = Core.validateAndSanitizeImport(candidate);
      if (!validated.ok) {
        return { ok: false, status: 400, code: "BACKUP_CORRUPTED", error: "Bản dự phòng không hợp lệ: " + validated.error };
      }
      const currentFull = {
        bookings: readBookingsInternal(),
        financeState: readFinanceStateInternal(),
        operatingCosts: getOperatingCosts(),
        enterpriseGlState: readEnterpriseGlInternal(),
        housekeepingTasks: readHousekeepingTasksInternal(),
        maintenanceIssues: readMaintenanceIssuesInternal()
      };
      saveRollbackInternal(currentFull.bookings, currentFull);
      replaceBookingsInternal(validated.bookings);
      if (parsed && !Array.isArray(parsed)) {
        if (parsed.financeState && typeof parsed.financeState === "object") {
          replaceFinanceStateInternal(Core.sanitizeFinanceState(parsed.financeState));
        }
        if (parsed.operatingCosts && typeof parsed.operatingCosts === "object") {
          stmtSetMeta.run("operating_costs_v1", JSON.stringify(Core.sanitizeOperatingCostsState(parsed.operatingCosts)));
        }
        if (parsed.enterpriseGlState && typeof parsed.enterpriseGlState === "object") {
          stmtSetMeta.run("enterprise_gl_v1", JSON.stringify(EnterpriseReport.sanitizeEnterpriseGlState(parsed.enterpriseGlState)));
        }
        if (Array.isArray(parsed.housekeepingTasks)) {
          replaceHousekeepingTasksInternal(parsed.housekeepingTasks);
        }
        if (Array.isArray(parsed.maintenanceIssues)) {
          replaceMaintenanceIssuesInternal(parsed.maintenanceIssues);
        }
      }
      const nextBookings = readBookingsInternal();
      const storeVersion = bumpStoreVersionInternal();
      const summary = `Hoàn tác dữ liệu về bản dự phòng (${nextBookings.length} lượt đặt phòng).`;
      const snapshotId = recordAutoBackupInternal("ROLLBACK", summary, nextBookings);
      const auditEntry = appendAuditInternal({ action: "ROLLBACK", snapshotId, summary });
      return {
        ok: true,
        bookings: nextBookings,
        financeState: readFinanceStateInternal(),
        operatingCosts: getOperatingCosts(),
        enterpriseGlState: readEnterpriseGlInternal(),
        housekeepingTasks: readHousekeepingTasksInternal(),
        maintenanceIssues: readMaintenanceIssuesInternal(),
        snapshotId,
        auditEntry,
        storeVersion
      };
    });
  }

  function restoreFromAutoBackup(snapshotId) {
    return runInTransaction(() => {
      const row = stmtGetAutoBackupById.get(snapshotId);
      if (!row) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy mốc sao lưu tự động tương ứng." };
      }
      const snap = JSON.parse(row.payload);
      const validated = Core.validateAndSanitizeImport(snap.bookings);
      if (!validated.ok) {
        return { ok: false, status: 400, code: "INVALID_IMPORT", error: "Mốc sao lưu không hợp lệ: " + validated.error };
      }
      const latest = readBookingsInternal();
      saveRollbackInternal(latest);
      replaceBookingsInternal(validated.bookings);
      const nextBookings = readBookingsInternal();
      const storeVersion = bumpStoreVersionInternal();
      const summary = `Khôi phục về mốc sao lưu tự động (${nextBookings.length} đơn — ${snap.summary || snap.ts}).`;
      const newSnapId = recordAutoBackupInternal("AUTOBACKUP_RESTORE", summary, nextBookings);
      const auditEntry = appendAuditInternal({ action: "AUTOBACKUP_RESTORE", restoredFromSnapshotId: snapshotId, snapshotId: newSnapId, summary });
      return { ok: true, bookings: nextBookings, snapshotId: newSnapId, auditEntry, storeVersion };
    });
  }

  function resetToSample(baseDateISO) {
    return runInTransaction(() => {
      const latest = readBookingsInternal();
      const sample = Core.createSampleBookings(baseDateISO);
      Core.normalizeDormSlots(sample);
      saveRollbackInternal(latest);
      replaceBookingsInternal(sample);
      const nextBookings = readBookingsInternal();
      const storeVersion = bumpStoreVersionInternal();
      const summary = "Khôi phục danh sách đặt phòng mẫu.";
      const snapshotId = recordAutoBackupInternal("RESET_SAMPLE", summary, nextBookings);
      const auditEntry = appendAuditInternal({ action: "RESET_SAMPLE", snapshotId, summary });
      return { ok: true, bookings: nextBookings, snapshotId, auditEntry, storeVersion };
    });
  }

  /* -------------------- Staff Accounts (RBAC) -------------------- */

  function listStaffAccounts() {
    return listStaffAccountsInternal();
  }

  function findStaffAccountByLogin(loginStr) {
    const clean = Core.sanitizeText(loginStr, 80);
    if (!clean) return null;
    const row = stmtFindAccountByLogin.get(clean, clean);
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      staffName: row.staff_name,
      role: Core.normalizeRole(row.role),
      active: Boolean(row.active),
      passwordHash: row.password_hash,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function getStaffAccountById(id) {
    const cleanId = Core.sanitizeText(id, 64);
    if (!cleanId) return null;
    const row = stmtGetAccountById.get(cleanId);
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      staffName: row.staff_name,
      role: Core.normalizeRole(row.role),
      active: Boolean(row.active),
      passwordHash: row.password_hash,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function createStaffAccount({ username, staffName, role, passwordHash, active = true, allowSuperAdminSeed = false }) {
    return runInTransaction(() => {
      const cleanUser = Core.sanitizeText(username, 60).toLowerCase().replace(/\s+/g, "");
      const cleanName = Core.sanitizeText(staffName, 80);
      const normRole = Core.normalizeRole(role);
      if (!cleanUser || !/^[a-z0-9._-]{2,40}$/.test(cleanUser)) {
        return { ok: false, status: 400, code: "INVALID_USERNAME", error: "Tên đăng nhập chỉ dùng chữ thường, số, dấu chấm/gạch ngang (2-40 ký tự, không dấu cách)." };
      }
      if (!cleanName) {
        return { ok: false, status: 400, code: "INVALID_NAME", error: "Vui lòng nhập họ tên nhân viên." };
      }
      if (!passwordHash || typeof passwordHash !== "string") {
        return { ok: false, status: 400, code: "INVALID_PASSWORD", error: "Vui lòng nhập mật khẩu cho tài khoản." };
      }
      if (normRole === "super_admin") {
        const existingSuper = stmtFindSuperAdmin.get();
        if (!allowSuperAdminSeed || existingSuper || cleanUser !== Core.SUPER_ADMIN_USERNAME) {
          return {
            ok: false,
            status: 403,
            code: "SUPER_ADMIN_UNIQUE",
            error: "Hệ thống chỉ cho phép duy nhất 1 tài khoản Tổng quản lý."
          };
        }
      }
      const existing = stmtFindAccountByLogin.get(cleanUser, cleanUser);
      if (existing && existing.username.toLowerCase() === cleanUser) {
        return { ok: false, status: 409, code: "DUPLICATE_USERNAME", error: `Tên đăng nhập "${cleanUser}" đã tồn tại.` };
      }
      const nowIso = new Date().toISOString();
      const id = normRole === "super_admin"
        ? "acc_super_admin"
        : `acc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      stmtInsertAccount.run(id, cleanUser, cleanName, normRole, active ? 1 : 0, passwordHash, nowIso, nowIso);
      const account = Core.sanitizeStaffAccountPublic({ id, username: cleanUser, staffName: cleanName, role: normRole, active: Boolean(active), createdAt: nowIso, updatedAt: nowIso });
      return { ok: true, account, accounts: listStaffAccountsInternal() };
    });
  }

  function updateStaffAccount(accountId, { staffName, role, active, passwordHash }) {
    return runInTransaction(() => {
      const cleanId = Core.sanitizeText(accountId, 64);
      const current = stmtGetAccountById.get(cleanId);
      if (!current) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy tài khoản nhân viên." };
      }
      const curRole = Core.normalizeRole(current.role);
      const nextName = staffName !== undefined ? Core.sanitizeText(staffName, 80) : current.staff_name;
      if (!nextName) {
        return { ok: false, status: 400, code: "INVALID_NAME", error: "Họ tên nhân viên không được để trống." };
      }
      const nextRole = role !== undefined ? Core.normalizeRole(role) : curRole;
      const nextActive = active !== undefined ? Boolean(active) : Boolean(current.active);
      const nextHash = (passwordHash && typeof passwordHash === "string") ? passwordHash : current.password_hash;

      // Strict protection for the single unique Tổng quản lý (super_admin) account
      if (curRole === "super_admin") {
        if (!nextActive) {
          return {
            ok: false,
            status: 403,
            code: "SUPER_ADMIN_PROTECTED",
            error: "Không thể chặn truy cập hoặc khóa tài khoản Tổng quản lý duy nhất."
          };
        }
        if (nextRole !== "super_admin") {
          return {
            ok: false,
            status: 403,
            code: "SUPER_ADMIN_PROTECTED",
            error: "Không thể thay đổi vai trò của tài khoản Tổng quản lý duy nhất."
          };
        }
      } else if (nextRole === "super_admin") {
        return {
          ok: false,
          status: 403,
          code: "SUPER_ADMIN_UNIQUE",
          error: "Hệ thống chỉ cho phép duy nhất 1 tài khoản Tổng quản lý."
        };
      }

      // Always keep at least one active administrator (super_admin or manager)
      const wasActiveAdmin = (curRole === "super_admin" || curRole === "manager") && Boolean(current.active);
      const willBeActiveAdmin = (nextRole === "super_admin" || nextRole === "manager") && nextActive;
      if (wasActiveAdmin && !willBeActiveAdmin) {
        const cntRow = stmtCountActiveManagers.get();
        if (!cntRow || Number(cntRow.cnt) <= 1) {
          return {
            ok: false,
            status: 400,
            code: "LAST_ACTIVE_MANAGER",
            error: "Hệ thống bắt buộc giữ ít nhất một tài khoản quản trị đang hoạt động."
          };
        }
      }

      const nowIso = new Date().toISOString();
      stmtUpdateAccount.run(nextName, nextRole, nextActive ? 1 : 0, nextHash, nowIso, cleanId);
      const account = Core.sanitizeStaffAccountPublic({
        id: cleanId,
        username: current.username,
        staffName: nextName,
        role: nextRole,
        active: nextActive,
        createdAt: current.created_at,
        updatedAt: nowIso
      });
      return { ok: true, account, accounts: listStaffAccountsInternal() };
    });
  }

  function deleteStaffAccount(accountId) {
    return runInTransaction(() => {
      const cleanId = Core.sanitizeText(accountId, 64);
      const current = stmtGetAccountById.get(cleanId);
      if (!current) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy tài khoản cần xóa." };
      }
      const curRole = Core.normalizeRole(current.role);
      if (curRole === "super_admin") {
        return {
          ok: false,
          status: 403,
          code: "SUPER_ADMIN_PROTECTED",
          error: "Không thể xóa tài khoản Tổng quản lý duy nhất."
        };
      }
      stmtDeleteAccountById.run(cleanId);
      const deleted = Core.sanitizeStaffAccountPublic({
        id: current.id,
        username: current.username,
        staffName: current.staff_name,
        role: curRole,
        active: Boolean(current.active),
        createdAt: current.created_at,
        updatedAt: current.updated_at
      });
      return { ok: true, deleted, accounts: listStaffAccountsInternal() };
    });
  }

  /* -------------------- Authenticated Photo Media Storage -------------------- */

  const ALLOWED_PHOTO_MIMES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);
  const MAX_PHOTO_BYTES = 4 * 1024 * 1024;

  function saveMediaPhoto({ kind = "housekeeping", mimeType = "image/jpeg", buffer, uploadedBy = "" }) {
    const normMime = String(mimeType || "").toLowerCase().trim();
    if (!ALLOWED_PHOTO_MIMES.has(normMime)) {
      return { ok: false, status: 400, code: "INVALID_PHOTO_TYPE", error: "Chỉ chấp nhận ảnh định dạng JPG, PNG hoặc WebP." };
    }
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
    if (!buf || buf.length < 32) {
      return { ok: false, status: 400, code: "EMPTY_PHOTO", error: "Tệp ảnh bị trống hoặc không hợp lệ." };
    }
    if (buf.length > MAX_PHOTO_BYTES) {
      return { ok: false, status: 413, code: "PHOTO_TOO_LARGE", error: "Dung lượng ảnh vượt quá giới hạn 4MB." };
    }
    const id = `ph_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const uploadedAt = new Date().toISOString();
    const cleanBy = Core.sanitizeText(uploadedBy, 60) || "Nhân viên";
    const cleanKind = kind === "issue" ? "issue" : "housekeeping";
    const finalMime = normMime === "image/jpg" ? "image/jpeg" : normMime;
    stmtInsertPhoto.run(id, cleanKind, finalMime, buf.length, buf, cleanBy, uploadedAt);
    return {
      ok: true,
      photo: {
        id,
        url: `/api/photos/${encodeURIComponent(id)}`,
        mimeType: finalMime,
        sizeBytes: buf.length,
        uploadedBy: cleanBy,
        uploadedAt
      }
    };
  }

  function getMediaPhoto(photoId) {
    const cleanId = Core.sanitizeText(photoId, 80);
    if (!cleanId || !/^[a-zA-Z0-9_-]+$/.test(cleanId)) return null;
    const row = stmtGetPhotoById.get(cleanId);
    if (!row) return null;
    return {
      id: row.id,
      kind: row.kind,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      dataBlob: Buffer.from(row.data_blob),
      uploadedBy: row.uploaded_by,
      uploadedAt: row.uploaded_at
    };
  }

  function resolveVerifiedPhotos(photoIds) {
    if (!Array.isArray(photoIds)) return { ok: true, photos: [] };
    const resolved = [];
    const seen = new Set();
    for (const rawId of photoIds) {
      const id = Core.sanitizeText(typeof rawId === "object" && rawId ? rawId.id : rawId, 80);
      if (!id || seen.has(id)) continue;
      const meta = stmtGetPhotoMetaById.get(id);
      if (!meta) {
        return { ok: false, status: 400, code: "PHOTO_NOT_FOUND", error: "Ảnh tải lên chưa được lưu thành công trên máy chủ. Vui lòng thử tải ảnh lại." };
      }
      seen.add(id);
      resolved.push({
        id: meta.id,
        url: `/api/photos/${encodeURIComponent(meta.id)}`,
        mimeType: meta.mime_type,
        uploadedBy: meta.uploaded_by,
        uploadedAt: meta.uploaded_at
      });
      if (resolved.length >= 6) break;
    }
    return { ok: true, photos: resolved };
  }

  /* -------------------- Atomic Room Check-Out -> Idempotent Housekeeping Task -------------------- */

  function checkoutBooking(bookingId, opts = {}) {
    return runInTransaction(() => {
      const cleanId = Core.sanitizeText(bookingId, 64);
      const latest = readBookingsInternal();
      const idx = latest.findIndex((b) => b.id === cleanId);
      if (idx < 0) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy đặt phòng cần xác nhận trả phòng." };
      }
      const target = latest[idx];
      const actor = Core.sanitizeText(opts.actorName, 60) || "Lễ tân";
      const serviceDate = Core.isValidISODate(opts.serviceDate) ? opts.serviceDate : Core.getTodayISO();
      const idemKey = `checkout:${target.id}`;
      const existingRow = stmtGetHkTaskByIdem.get(idemKey);

      let updatedBooking = target;
      const nowIso = new Date().toISOString();
      if (!target.checkedOutAt) {
        saveRollbackInternal(latest);
        updatedBooking = {
          ...target,
          checkedOutAt: nowIso,
          checkedOutBy: actor,
          revision: (Number(target.revision) || 1) + 1,
          updatedAt: nowIso
        };
        stmtUpsertBooking.run(
          updatedBooking.id,
          updatedBooking.roomId,
          updatedBooking.checkin,
          updatedBooking.checkout,
          Number(updatedBooking.revision) || 1,
          updatedBooking.idempotencyKey || null,
          JSON.stringify(updatedBooking),
          updatedBooking.updatedAt
        );
      }

      // Idempotency guarantee: each booking check-out creates AT MOST ONE cleaning task!
      if (existingRow) {
        const existingTask = Core.sanitizeHousekeepingTask(JSON.parse(existingRow.payload));
        return {
          ok: true,
          idempotentHit: true,
          booking: updatedBooking,
          task: existingTask,
          bookings: readBookingsInternal(),
          housekeepingTasks: readHousekeepingTasksInternal(),
          storeVersion: getStoreVersionInternal()
        };
      }

      const newTask = Core.sanitizeHousekeepingTask({
        roomId: target.roomId,
        taskType: "checkout",
        status: "dirty",
        serviceDate,
        sourceBookingId: target.id,
        idempotencyKey: idemKey,
        note: Core.buildCheckoutHousekeepingNote(target),
        createdBy: actor,
        createdAt: nowIso,
        updatedAt: nowIso
      });
      stmtUpsertHkTask.run(
        newTask.id,
        newTask.roomId,
        newTask.taskType,
        newTask.status,
        newTask.serviceDate,
        newTask.sourceBookingId,
        newTask.idempotencyKey,
        JSON.stringify(newTask),
        newTask.updatedAt
      );
      const room = Core.getRoomById(target.roomId);
      const summary = `Check-out P.${room ? room.name : target.roomId} (${target.guestName}) → tự động tạo việc Dọn sau trả phòng (${actor})`;
      const nextBookings = readBookingsInternal();
      const snapshotId = recordAutoBackupInternal("CHECKOUT", summary, nextBookings, { roomId: target.roomId, guestName: target.guestName });
      appendAuditInternal({ action: "CHECKOUT", bookingId: target.id, roomId: target.roomId, guestName: target.guestName, confirmedBy: actor, snapshotId, summary });
      const storeVersion = bumpStoreVersionInternal();
      return {
        ok: true,
        idempotentHit: false,
        booking: updatedBooking,
        task: newTask,
        bookings: nextBookings,
        housekeepingTasks: readHousekeepingTasksInternal(),
        storeVersion
      };
    });
  }

  /* -------------------- Housekeeping Tasks Workflow -------------------- */

  function listHousekeepingTasks() {
    return readHousekeepingTasksInternal();
  }

  function createHousekeepingTask(rawInput, opts = {}) {
    return runInTransaction(() => {
      if (!rawInput || typeof rawInput !== "object") {
        return { ok: false, status: 400, code: "VALIDATION_ERROR", error: "Dữ liệu yêu cầu dọn phòng không hợp lệ." };
      }
      const room = Core.getRoomById(rawInput.roomId);
      if (!room) {
        return { ok: false, status: 400, code: "VALIDATION_ERROR", error: "Vui lòng chọn số phòng hợp lệ." };
      }
      const idemKey = Core.sanitizeText(rawInput.idempotencyKey || opts.idempotencyKey, 96);
      if (idemKey) {
        const dupRow = stmtGetHkTaskByIdem.get(idemKey);
        if (dupRow) {
          return {
            ok: true,
            idempotentHit: true,
            task: Core.sanitizeHousekeepingTask(JSON.parse(dupRow.payload)),
            housekeepingTasks: readHousekeepingTasksInternal(),
            storeVersion: getStoreVersionInternal()
          };
        }
      }
      const taskType = rawInput.taskType === "checkout" ? "checkout" : "stayover";
      const serviceDate = Core.isValidISODate(rawInput.serviceDate) ? rawInput.serviceDate : Core.getTodayISO();
      const actor = Core.sanitizeText(opts.actorName, 60) || "Lễ tân";
      const nowIso = new Date().toISOString();
      const task = Core.sanitizeHousekeepingTask({
        roomId: room.id,
        taskType,
        status: "dirty",
        serviceDate,
        sourceBookingId: Core.sanitizeText(rawInput.sourceBookingId, 64),
        idempotencyKey: idemKey || undefined,
        note: Core.sanitizeText(rawInput.note, 300) || (taskType === "stayover" ? "Dọn trong kỳ lưu trú theo yêu cầu." : "Dọn phòng chuẩn bị đón khách."),
        createdBy: actor,
        createdAt: nowIso,
        updatedAt: nowIso
      });
      stmtUpsertHkTask.run(
        task.id,
        task.roomId,
        task.taskType,
        task.status,
        task.serviceDate,
        task.sourceBookingId,
        task.idempotencyKey || null,
        JSON.stringify(task),
        task.updatedAt
      );
      const storeVersion = bumpStoreVersionInternal();
      return {
        ok: true,
        idempotentHit: false,
        task,
        housekeepingTasks: readHousekeepingTasksInternal(),
        storeVersion
      };
    });
  }

  function startHousekeepingTask(taskId, opts = {}) {
    return runInTransaction(() => {
      const row = stmtGetHkTaskById.get(Core.sanitizeText(taskId, 64));
      if (!row) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy công việc dọn phòng." };
      }
      const current = Core.sanitizeHousekeepingTask(JSON.parse(row.payload));
      if (current.status === "cleaned") {
        return { ok: false, status: 409, code: "ALREADY_CLEANED", error: "Công việc này đã hoàn tất dọn phòng." };
      }
      const actor = Core.sanitizeText(opts.actorName, 60) || "Buồng phòng";
      const nowIso = new Date().toISOString();
      const updated = {
        ...current,
        status: "in_progress",
        startedBy: current.startedBy || actor,
        startedAt: current.startedAt || nowIso,
        updatedAt: nowIso
      };
      stmtUpsertHkTask.run(
        updated.id,
        updated.roomId,
        updated.taskType,
        updated.status,
        updated.serviceDate,
        updated.sourceBookingId,
        updated.idempotencyKey || null,
        JSON.stringify(updated),
        updated.updatedAt
      );
      const storeVersion = bumpStoreVersionInternal();
      return {
        ok: true,
        task: updated,
        housekeepingTasks: readHousekeepingTasksInternal(),
        storeVersion
      };
    });
  }

  function completeHousekeepingTask(taskId, opts = {}) {
    return runInTransaction(() => {
      const row = stmtGetHkTaskById.get(Core.sanitizeText(taskId, 64));
      if (!row) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy công việc dọn phòng." };
      }
      const current = Core.sanitizeHousekeepingTask(JSON.parse(row.payload));
      if (current.status === "dirty") {
        return { ok: false, status: 400, code: "NOT_STARTED", error: "Vui lòng bấm 'Bắt đầu dọn' trước khi hoàn tất công việc." };
      }
      const photoIds = Array.isArray(opts.photoIds) ? opts.photoIds : [];
      if (photoIds.length === 0) {
        return { ok: false, status: 400, code: "PHOTO_REQUIRED", error: "Bắt buộc phải đính kèm ít nhất 1 ảnh chụp phòng sau khi dọn để xác nhận Đã dọn." };
      }
      const photoRes = resolveVerifiedPhotos(photoIds);
      if (!photoRes.ok) return photoRes;
      if (photoRes.photos.length === 0) {
        return { ok: false, status: 400, code: "PHOTO_REQUIRED", error: "Ảnh đính kèm chưa hợp lệ hoặc chưa tải xong. Vui lòng thử lại." };
      }

      const actor = Core.sanitizeText(opts.actorName, 60) || "Buồng phòng";
      const nowIso = new Date().toISOString();
      const extraNote = Core.sanitizeText(opts.note, 300);
      const updated = {
        ...current,
        status: "cleaned",
        startedBy: current.startedBy || actor,
        startedAt: current.startedAt || nowIso,
        completedBy: actor,
        completedAt: nowIso,
        photos: photoRes.photos,
        note: extraNote || current.note,
        updatedAt: nowIso
      };
      stmtUpsertHkTask.run(
        updated.id,
        updated.roomId,
        updated.taskType,
        updated.status,
        updated.serviceDate,
        updated.sourceBookingId,
        updated.idempotencyKey || null,
        JSON.stringify(updated),
        updated.updatedAt
      );
      const storeVersion = bumpStoreVersionInternal();
      return {
        ok: true,
        task: updated,
        housekeepingTasks: readHousekeepingTasksInternal(),
        storeVersion
      };
    });
  }

  /* -------------------- Maintenance Issues Workflow -------------------- */

  function listMaintenanceIssues() {
    return readMaintenanceIssuesInternal();
  }

  function createMaintenanceIssue(rawInput, opts = {}) {
    return runInTransaction(() => {
      if (!rawInput || typeof rawInput !== "object") {
        return { ok: false, status: 400, code: "VALIDATION_ERROR", error: "Dữ liệu báo sự cố không hợp lệ." };
      }
      const room = Core.getRoomById(rawInput.roomId);
      if (!room) {
        return { ok: false, status: 400, code: "VALIDATION_ERROR", error: "Vui lòng chọn số phòng xảy ra sự cố." };
      }
      const description = Core.sanitizeText(rawInput.description, 500);
      if (!description) {
        return { ok: false, status: 400, code: "VALIDATION_ERROR", error: "Vui lòng nhập mô tả sự cố." };
      }
      const photoRes = resolveVerifiedPhotos(rawInput.photoIds || []);
      if (!photoRes.ok) return photoRes;

      const actor = Core.sanitizeText(opts.actorName, 60) || "Nhân viên";
      const nowIso = new Date().toISOString();
      const issue = Core.sanitizeMaintenanceIssue({
        roomId: room.id,
        taskId: Core.sanitizeText(rawInput.taskId, 64),
        description,
        severity: rawInput.severity,
        blocksRoom: rawInput.blocksRoom,
        status: "open",
        photos: photoRes.photos,
        reportedBy: actor,
        reportedAt: nowIso,
        updatedAt: nowIso
      });
      stmtUpsertIssue.run(
        issue.id,
        issue.roomId,
        issue.status,
        issue.blocksRoom ? 1 : 0,
        JSON.stringify(issue),
        issue.updatedAt
      );
      const storeVersion = bumpStoreVersionInternal();
      return {
        ok: true,
        issue,
        maintenanceIssues: readMaintenanceIssuesInternal(),
        storeVersion
      };
    });
  }

  function updateMaintenanceIssue(issueId, patch = {}, opts = {}) {
    return runInTransaction(() => {
      const row = stmtGetIssueById.get(Core.sanitizeText(issueId, 64));
      if (!row) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy báo cáo sự cố." };
      }
      const current = Core.sanitizeMaintenanceIssue(JSON.parse(row.payload));
      const actor = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      const nowIso = new Date().toISOString();
      const nextStatus = Core.ISSUE_STATUSES[patch.status] ? patch.status : current.status;
      const nextBlocks = patch.blocksRoom !== undefined ? Boolean(patch.blocksRoom) : current.blocksRoom;
      const nextSeverity = Core.ISSUE_SEVERITIES[patch.severity] ? patch.severity : current.severity;
      const nextNote = patch.resolutionNote !== undefined ? Core.sanitizeText(patch.resolutionNote, 300) : current.resolutionNote;
      const updated = {
        ...current,
        status: nextStatus,
        blocksRoom: nextBlocks,
        severity: nextSeverity,
        resolutionNote: nextNote,
        resolvedBy: nextStatus === "resolved" ? (current.resolvedBy || actor) : "",
        resolvedAt: nextStatus === "resolved" ? (current.resolvedAt || nowIso) : "",
        updatedAt: nowIso
      };
      stmtUpsertIssue.run(
        updated.id,
        updated.roomId,
        updated.status,
        updated.blocksRoom ? 1 : 0,
        JSON.stringify(updated),
        updated.updatedAt
      );
      const storeVersion = bumpStoreVersionInternal();
      return {
        ok: true,
        issue: updated,
        maintenanceIssues: readMaintenanceIssuesInternal(),
        storeVersion
      };
    });
  }

  /* -------------------- Phase 1 Finance & Accounting Atomic Store Operations -------------------- */

  function getFinanceState() {
    return readFinanceStateInternal();
  }

  function lookupFinanceByIdempotency(idempotencyKey) {
    const key = Core.sanitizeText(idempotencyKey, 120);
    if (!key) return { ok: true, found: false };
    const row = stmtGetFinanceTxByIdem.get(key);
    if (!row) return { ok: true, found: false, storeVersion: getStoreVersionInternal() };
    return {
      ok: true,
      found: true,
      transaction: Core.sanitizeFinanceTransaction(JSON.parse(row.payload)),
      storeVersion: getStoreVersionInternal()
    };
  }

  function appendFinanceSyncLog(entry = {}) {
    return runInTransaction(() => {
      const aux = readFinanceAuxInternal();
      const logItem = {
        id: `slog_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        ts: new Date().toISOString(),
        level: Core.sanitizeText(entry.level, 20) || "warn",
        category: Core.sanitizeText(entry.category, 40) || "sync",
        message: Core.sanitizeText(entry.message, 400),
        idempotencyKey: Core.sanitizeText(entry.idempotencyKey, 120),
        operator: Core.sanitizeText(entry.operator, 60)
      };
      aux.syncLogs = [logItem, ...(aux.syncLogs || [])].slice(0, 120);
      writeFinanceAuxInternal(aux);
      return { ok: true, log: logItem };
    });
  }

  function recordFinanceTransaction(rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const input = Core.stripDangerousKeys(rawInput) || {};
      const actorName = Core.sanitizeText(opts.actorName || input.operator, 60) || "Lễ tân";
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      const txType = Core.FINANCE_TX_TYPES[input.txType] ? input.txType : "customer_payment";

      if (txType === "fund_transfer") {
        return { ok: false, status: 400, code: "USE_TRANSFER_ENDPOINT", error: "Vui lòng dùng chức năng Chuyển quỹ nội bộ." };
      }

      // Server-side RBAC enforcement inside DB transaction
      if (txType === "customer_payment" && !Core.hasPermission(actorRole, "finance:collect")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Bạn không có quyền thu tiền." };
      }
      if (txType === "customer_refund" && !Core.hasPermission(actorRole, "finance:approve_refund")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Hoàn tiền cho khách cần quyền Quản lý duyệt." };
      }
      if (txType === "balance_adjustment" && !Core.hasPermission(actorRole, "finance:approve_adjustment")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Điều chỉnh số dư quỹ cần quyền Quản lý duyệt." };
      }

      const idempotencyKey = Core.sanitizeText(opts.idempotencyKey || input.idempotencyKey, 120)
        || `ftx_${txType}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

      // Strict server-side idempotency guard (UNIQUE index on finance_transactions.idempotency_key)
      const existingRow = stmtGetFinanceTxByIdem.get(idempotencyKey);
      if (existingRow) {
        const existingTx = Core.sanitizeFinanceTransaction(JSON.parse(existingRow.payload));
        return {
          ok: true,
          idempotentReplay: true,
          transaction: existingTx,
          bookings: readBookingsInternal(),
          financeState: getFinanceStateForRole(actorRole),
          storeVersion: getStoreVersionInternal()
        };
      }

      const amount = txType === "balance_adjustment" ? Core.parseSignedVND(input.amount) : Core.parseVND(input.amount);
      if (txType === "balance_adjustment" ? amount === 0 : amount <= 0) {
        return { ok: false, status: 400, code: "INVALID_AMOUNT", error: "Số tiền giao dịch phải khác 0 (số nguyên đồng VNĐ)." };
      }

      const rawFundId = Core.sanitizeText(input.fundId, 48);
      const hasExplicitFund = Core.FINANCE_FUNDS.some((f) => f.id === rawFundId && !f.isLegacyBucket);
      const hasExplicitMethod = Core.PAYMENT_METHODS.some((m) => m.key === input.paymentMethod);
      const methodMeta = hasExplicitMethod
        ? Core.getPaymentMethodMeta(input.paymentMethod)
        : Core.getPaymentMethodMeta(hasExplicitFund && Core.isBankFundId(rawFundId) ? "bank_transfer" : "cash");
      const fundId = hasExplicitFund ? rawFundId : methodMeta.defaultFundId;
      const ts = Core.normalizeFinanceTimestamp(input.receivedAt || input.receivedDate);
      const bookings = readBookingsInternal();
      const financeBefore = readFinanceStateInternal();

      let entityType = "fund";
      let bookingId = Core.sanitizeText(input.bookingId, 80);
      let groupCode = Core.normalizeGroupCode(input.groupCode);
      let groupCodeDisplay = Core.sanitizeText(input.groupCodeDisplay || input.groupCode, 60);
      let linkedVoucherId = Core.sanitizeText(input.linkedVoucherId, 80);
      let linkedVoucherCode = Core.sanitizeText(input.linkedVoucherCode, 48);
      let entity = null;
      let entityFinBefore = null;

      if (txType === "customer_payment" || txType === "customer_refund") {
        const { bookingToEntity, entities } = Core.buildFinanceEntities(bookings);
        if (bookingId && bookingToEntity.has(bookingId)) {
          entity = bookingToEntity.get(bookingId);
        } else if (groupCode) {
          entity = entities.find((e) => e.entityType === "group" && e.groupCode === groupCode)
            || entities.find((e) => e.groupCode === groupCode)
            || null;
        }
        if (!entity) {
          return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy đơn đặt phòng hoặc đoàn cần ghi nhận giao dịch." };
        }
        entityType = entity.entityType;
        bookingId = entity.bookingId;
        groupCode = entity.groupCode || "";
        groupCodeDisplay = entity.groupCodeDisplay || "";
        entityFinBefore = Core.computeEntityFinancials(entity, financeBefore);

        // Concurrent stale-balance guard (blocks overwriting outdated receivable balance from 2nd device!)
        const expectedBalanceRaw = opts.expectedBalance !== undefined ? opts.expectedBalance : input.expectedBalance;
        if (expectedBalanceRaw !== undefined && expectedBalanceRaw !== null && String(expectedBalanceRaw).trim() !== "") {
          const expBal = Core.roundVND(expectedBalanceRaw);
          if (expBal !== entityFinBefore.remaining) {
            return {
              ok: false,
              status: 409,
              code: "STALE_BALANCE",
              currentBalance: entityFinBefore.remaining,
              currentOverpaid: entityFinBefore.overpaid,
              currentNetPaid: entityFinBefore.netPaid,
              currentTotalPayable: entityFinBefore.totalPayable,
              latestLedgerVersion: financeBefore.ledgerVersion,
              storeVersion: getStoreVersionInternal(),
              error: `Số dư công nợ vừa thay đổi từ ${Core.formatVND(expBal)} thành ${Core.formatVND(entityFinBefore.remaining)} bởi nhân viên khác. Vui lòng kiểm tra số dư mới trước khi xác nhận tiếp.`
            };
          }
        }

        if (txType === "customer_refund") {
          const reason = Core.sanitizeText(input.reason, 300);
          if (!reason) {
            return { ok: false, status: 400, code: "REASON_REQUIRED", error: "Vui lòng nhập lý do hoàn tiền cho khách." };
          }
          if (amount > entityFinBefore.netPaid) {
            return {
              ok: false,
              status: 400,
              code: "REFUND_EXCEEDS_PAID",
              error: `Số tiền hoàn (${Core.formatVND(amount)}) vượt quá số đã thu ròng (${Core.formatVND(entityFinBefore.netPaid)}).`
            };
          }
          if (linkedVoucherId) {
            const origRow = stmtGetFinanceTxById.get(linkedVoucherId);
            if (origRow) {
              const origTx = JSON.parse(origRow.payload);
              linkedVoucherCode = origTx.voucherCode || linkedVoucherCode;
            }
          }
        }
      } else if (txType === "balance_adjustment") {
        const reason = Core.sanitizeText(input.reason, 300);
        if (!reason) {
          return { ok: false, status: 400, code: "REASON_REQUIRED", error: "Vui lòng nhập lý do điều chỉnh số dư quỹ." };
        }
      }

      const aux = readFinanceAuxInternal();
      const voucherCode = nextVoucherCodeInternal(aux, txType, ts.receivedDate);
      const nowISO = (opts.nowISO && !Number.isNaN(new Date(opts.nowISO).getTime())) ? new Date(opts.nowISO).toISOString() : new Date().toISOString();
      const explicitShiftId = Core.sanitizeText(input.shiftId, 80);
      const taggedShiftId = explicitShiftId || findActiveOpenShiftIdInternal(fundId);
      const tx = Core.sanitizeFinanceTransaction({
        id: `ftx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        voucherCode,
        txType,
        entityType,
        bookingId,
        groupCode,
        groupCodeDisplay,
        amount,
        receivedDate: ts.receivedDate,
        receivedAt: ts.receivedAt,
        recordedAt: nowISO,
        paymentMethod: methodMeta.key,
        paymentStage: txType === "customer_payment" ? Core.sanitizeText(input.paymentStage, 32) : "",
        fundId,
        operator: actorName,
        approvedBy: (txType === "customer_refund" || txType === "balance_adjustment") ? actorName : "",
        linkedVoucherId,
        linkedVoucherCode,
        refundCategory: txType === "customer_refund" ? input.refundCategory : "",
        reason: Core.sanitizeText(input.reason, 300),
        note: Core.sanitizeText(input.note, 500),
        idempotencyKey,
        reconciled: false,
        shiftId: taggedShiftId
      });

      insertFinanceTxInternal(tx);
      aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
      writeFinanceAuxInternal(aux);

      const nextFinanceFull = readFinanceStateInternal();
      if (entity) {
        syncBookingSummaryFromLedgerInternal(bookings, nextFinanceFull, bookingId, groupCode);
      }

      const nextBookings = readBookingsInternal();
      const storeVersion = bumpStoreVersionInternal();
      const fundMeta = Core.getFinanceFundById(fundId);
      const targetDesc = entity
        ? (entity.entityType === "group" ? `Đoàn ${entity.groupCodeDisplay} (${entity.bookings ? entity.bookings.length : 1} phòng)` : `${entity.roomLabel} - ${entity.guestName}`)
        : fundMeta.shortName;
      const summary = `[${tx.voucherCode}] ${Core.FINANCE_TX_TYPES[txType].label}: ${Core.formatSignedVND(txType === "customer_refund" ? -amount : amount)} • ${fundMeta.shortName} • ${targetDesc} (NV: ${actorName})`;
      const auditEntry = appendAuditInternal({
        action: txType === "customer_refund" ? "FINANCE_REFUND" : txType === "balance_adjustment" ? "FINANCE_ADJUSTMENT" : "FINANCE_PAYMENT",
        bookingId,
        voucherCode: tx.voucherCode,
        confirmedBy: actorName,
        summary
      });

      return {
        ok: true,
        idempotentReplay: false,
        transaction: tx,
        bookings: nextBookings,
        financeState: getFinanceStateForRole(actorRole, opts.actor || { staffName: actorName, username: opts.actorUsername }),
        auditEntry,
        storeVersion
      };
    });
  }

  function transferBetweenFunds(rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const input = Core.stripDangerousKeys(rawInput) || {};
      const actorName = Core.sanitizeText(opts.actorName || input.operator, 60) || "Quản lý";
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      if (!Core.hasPermission(actorRole, "finance:transfer")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Chuyển tiền giữa hai quỹ chỉ dành cho Quản lý." };
      }

      const idempotencyKey = Core.sanitizeText(opts.idempotencyKey || input.idempotencyKey, 120)
        || `ftx_trf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

      const existingRow = stmtGetFinanceTxByIdem.get(idempotencyKey);
      if (existingRow) {
        return {
          ok: true,
          idempotentReplay: true,
          transaction: Core.sanitizeFinanceTransaction(JSON.parse(existingRow.payload)),
          financeState: getFinanceStateForRole(actorRole),
          storeVersion: getStoreVersionInternal()
        };
      }

      const fromFundId = Core.sanitizeText(input.fromFundId, 48);
      const toFundId = Core.sanitizeText(input.toFundId, 48);
      const validFrom = Core.FINANCE_FUNDS.some((f) => f.id === fromFundId && !f.isLegacyBucket);
      const validTo = Core.FINANCE_FUNDS.some((f) => f.id === toFundId && !f.isLegacyBucket);
      if (!validFrom || !validTo || fromFundId === toFundId) {
        return { ok: false, status: 400, code: "INVALID_FUNDS", error: "Vui lòng chọn hai quỹ chuyển và nhận hợp lệ và khác nhau." };
      }
      const amount = Core.parseVND(input.amount);
      if (amount <= 0) {
        return { ok: false, status: 400, code: "INVALID_AMOUNT", error: "Số tiền chuyển quỹ phải lớn hơn 0 đồng." };
      }

      const ts = Core.normalizeFinanceTimestamp(input.receivedAt || input.receivedDate);
      const aux = readFinanceAuxInternal();
      const voucherCode = nextVoucherCodeInternal(aux, "fund_transfer", ts.receivedDate);
      const nowISO = (opts.nowISO && !Number.isNaN(new Date(opts.nowISO).getTime())) ? new Date(opts.nowISO).toISOString() : new Date().toISOString();
      const explicitShiftId = Core.sanitizeText(input.shiftId, 80);
      const taggedShiftId = explicitShiftId || findActiveOpenShiftIdInternal(fromFundId) || findActiveOpenShiftIdInternal(toFundId);
      const tx = Core.sanitizeFinanceTransaction({
        id: `ftx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        voucherCode,
        txType: "fund_transfer",
        entityType: "fund",
        bookingId: "",
        groupCode: "",
        amount,
        receivedDate: ts.receivedDate,
        receivedAt: ts.receivedAt,
        recordedAt: nowISO,
        paymentMethod: (Core.isBankFundId(toFundId) || Core.isBankFundId(fromFundId)) ? "bank_transfer" : "cash",
        fundId: fromFundId,
        fromFundId,
        toFundId,
        operator: actorName,
        approvedBy: actorName,
        note: Core.sanitizeText(input.note, 500) || `Chuyển quỹ ${Core.getFinanceFundById(fromFundId).shortName} → ${Core.getFinanceFundById(toFundId).shortName}`,
        idempotencyKey,
        reconciled: false,
        shiftId: taggedShiftId
      });

      insertFinanceTxInternal(tx);
      aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
      writeFinanceAuxInternal(aux);
      const storeVersion = bumpStoreVersionInternal();
      const summary = `[${tx.voucherCode}] Chuyển quỹ ${Core.formatVND(amount)}: ${Core.getFinanceFundById(fromFundId).shortName} → ${Core.getFinanceFundById(toFundId).shortName} (NV: ${actorName})`;
      const auditEntry = appendAuditInternal({ action: "FINANCE_TRANSFER", voucherCode: tx.voucherCode, confirmedBy: actorName, summary });

      return {
        ok: true,
        idempotentReplay: false,
        transaction: tx,
        financeState: getFinanceStateForRole(actorRole),
        auditEntry,
        storeVersion
      };
    });
  }

  function setFundOpeningBalance(rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const input = Core.stripDangerousKeys(rawInput) || {};
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      if (!Core.hasPermission(actorRole, "finance:opening_balance")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Khai báo số dư đầu kỳ chỉ dành cho Quản lý." };
      }
      const fundId = Core.sanitizeText(input.fundId, 48);
      if (!Core.FINANCE_FUNDS.some((f) => f.id === fundId && !f.isLegacyBucket)) {
        return { ok: false, status: 400, code: "INVALID_FUND", error: "Quỹ khai báo số dư đầu kỳ không hợp lệ." };
      }
      const asOfDate = Core.normalizeFinanceDateISO(input.asOfDate) || Core.getVietnamTodayISO();
      const amount = Core.parseSignedVND(input.amount);
      const voucherRef = Core.sanitizeText(input.voucherRef, 80);
      const note = Core.sanitizeText(input.note, 300);

      const aux = readFinanceAuxInternal();
      const entry = {
        id: `ob_${fundId}_${asOfDate}`,
        fundId,
        amount,
        asOfDate,
        voucherRef,
        note,
        recordedBy: actorName,
        recordedAt: new Date().toISOString()
      };
      aux.openingBalances = [...(aux.openingBalances || []).filter((o) => o.id !== entry.id), entry]
        .sort((a, b) => a.asOfDate.localeCompare(b.asOfDate));
      aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
      writeFinanceAuxInternal(aux);
      const storeVersion = bumpStoreVersionInternal();
      appendAuditInternal({
        action: "FINANCE_OPENING_BALANCE",
        confirmedBy: actorName,
        summary: `Khai báo số dư đầu kỳ ${Core.getFinanceFundById(fundId).shortName} ngày ${Core.formatDateVN(asOfDate)}: ${Core.formatSignedVND(amount)}${voucherRef ? ` (CT: ${voucherRef})` : ""}`
      });
      return { ok: true, openingBalance: entry, financeState: getFinanceStateForRole(actorRole), storeVersion };
    });
  }

  function reconcileFinanceTransaction(txId, rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const input = Core.stripDangerousKeys(rawInput) || {};
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      if (!Core.hasPermission(actorRole, "finance:reconcile")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Đối chiếu sổ quỹ chỉ dành cho Quản lý." };
      }
      const row = stmtGetFinanceTxById.get(Core.sanitizeText(txId, 80));
      if (!row) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy chứng từ giao dịch." };
      }
      const current = Core.sanitizeFinanceTransaction(JSON.parse(row.payload));
      const reconciled = input.reconciled !== undefined ? Boolean(input.reconciled) : true;
      const nowISO = new Date().toISOString();

      let nextFundId = current.fundId;
      let nextReceivedDate = current.receivedDate;
      let nextReceivedAt = current.receivedAt;
      let nextLegacyStatus = current.legacyStatus;
      let nextLegacyResolution = current.legacyResolution || "";
      let nextMethod = current.paymentMethod;
      const evidence = Core.sanitizeText(input.reconcileEvidence !== undefined ? input.reconcileEvidence : (input.reconcileNote !== undefined ? input.reconcileNote : current.reconcileEvidence), 300);

      // Legacy payment verification: explicitly choose "included_in_opening" (already in opening balance -> DO NOT add to fund!)
      // OR "record_to_fund" (assign real date & fund -> add to fund). NEVER guess!
      if (current.isLegacyMigrated) {
        const requestedRes = String(input.legacyResolution || "").trim().toLowerCase();
        if (requestedRes === "included_in_opening") {
          if (!evidence) {
            return { ok: false, status: 400, code: "EVIDENCE_REQUIRED", error: "Vui lòng nhập căn cứ đối soát (VD: Đã gộp trong số dư đầu kỳ ngày 01/11 theo biên bản BBKK...)." };
          }
          nextFundId = "unassigned_legacy";
          nextLegacyStatus = "reconciled_in_opening";
          nextLegacyResolution = "included_in_opening";
        } else if (requestedRes === "record_to_fund" || (input.fundId && Core.FINANCE_FUNDS.some((f) => f.id === input.fundId && !f.isLegacyBucket))) {
          if (!input.fundId || !Core.FINANCE_FUNDS.some((f) => f.id === input.fundId && !f.isLegacyBucket)) {
            return { ok: false, status: 400, code: "FUND_REQUIRED", error: "Vui lòng chọn quỹ thực nhận (Tiền mặt hoặc Ngân hàng)." };
          }
          const assignedDate = Core.normalizeFinanceDateISO(input.receivedDate);
          if (!assignedDate) {
            return { ok: false, status: 400, code: "DATE_REQUIRED", error: "Vui lòng chọn ngày thực nhận khi ghi bổ sung dữ liệu chuyển tiếp vào quỹ." };
          }
          nextFundId = input.fundId;
          nextReceivedDate = assignedDate;
          nextReceivedAt = `${assignedDate}T12:00:00+07:00`;
          nextLegacyStatus = "reconciled";
          nextLegacyResolution = "record_to_fund";
          nextMethod = input.paymentMethod && Core.PAYMENT_METHODS.some((m) => m.key === input.paymentMethod)
            ? input.paymentMethod
            : (Core.isBankFundId(nextFundId) ? "bank_transfer" : "cash");
        }
      }

      const updated = {
        ...current,
        fundId: nextFundId,
        receivedDate: nextReceivedDate,
        receivedAt: nextReceivedAt,
        paymentMethod: nextMethod,
        legacyStatus: nextLegacyStatus,
        legacyResolution: nextLegacyResolution,
        reconciled,
        reconciledAt: reconciled ? nowISO : "",
        reconciledBy: reconciled ? actorName : "",
        reconcileNote: Core.sanitizeText(input.reconcileNote !== undefined ? input.reconcileNote : current.reconcileNote, 300),
        reconcileEvidence: evidence
      };

      stmtUpdateFinanceTx.run(updated.receivedDate || null, updated.fundId, updated.reconciled ? 1 : 0, JSON.stringify(updated), updated.id);
      const aux = readFinanceAuxInternal();
      aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
      writeFinanceAuxInternal(aux);
      const storeVersion = bumpStoreVersionInternal();
      const summaryLabel = nextLegacyStatus === "reconciled_in_opening"
        ? `Xác minh khoản chuyển tiếp đã nằm trong số dư đầu kỳ (không cộng quỹ) • Căn cứ: ${evidence}`
        : (nextLegacyResolution === "record_to_fund"
          ? `Xác minh & ghi bổ sung vào ${Core.getFinanceFundById(updated.fundId).shortName} ngày ${Core.formatDateVN(updated.receivedDate)}${evidence ? ` • Căn cứ: ${evidence}` : ""}`
          : `${reconciled ? "Xác nhận tiền đã vào tài khoản" : "Bỏ xác nhận vào tài khoản"} (${Core.getFinanceFundById(updated.fundId).shortName})`);
      appendAuditInternal({
        action: "FINANCE_RECONCILE",
        voucherCode: updated.voucherCode,
        confirmedBy: actorName,
        summary: `[${updated.voucherCode}] ${summaryLabel}`
      });
      return { ok: true, transaction: updated, financeState: getFinanceStateForRole(actorRole), storeVersion };
    });
  }

  function saveFundReconciliationCheck(rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const input = Core.stripDangerousKeys(rawInput) || {};
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      if (!Core.hasPermission(actorRole, "finance:reconcile")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Đối chiếu thực tế sổ quỹ chỉ dành cho Quản lý." };
      }
      const fundId = Core.sanitizeText(input.fundId, 48);
      if (!Core.FINANCE_FUNDS.some((f) => f.id === fundId && !f.isLegacyBucket)) {
        return { ok: false, status: 400, code: "INVALID_FUND", error: "Quỹ đối chiếu không hợp lệ." };
      }
      const asOfDate = Core.normalizeFinanceDateISO(input.asOfDate) || Core.getVietnamTodayISO();
      const actualBalance = Core.parseSignedVND(input.actualBalance);
      const fullFinance = readFinanceStateInternal();
      const bookings = readBookingsInternal();
      const cashbook = Core.computeCashbookReport(fullFinance, bookings, { toDate: asOfDate });
      const fundReport = cashbook.funds.find((f) => f.id === fundId);
      const bookBalanceAtCheck = fundReport ? fundReport.closingBalance : 0;
      const discrepancy = Core.roundVND(actualBalance - bookBalanceAtCheck);

      // IMPORTANT: NEVER auto-create a plug transaction to force balances equal! Record exact discrepancy transparently.
      const aux = readFinanceAuxInternal();
      const check = {
        id: `rec_${fundId}_${Date.now().toString(36)}`,
        fundId,
        asOfDate,
        actualBalance,
        bookBalanceAtCheck,
        discrepancy,
        note: Core.sanitizeText(input.note, 300),
        checkedBy: actorName,
        checkedAt: new Date().toISOString()
      };
      aux.reconciliationChecks = [...(aux.reconciliationChecks || []).slice(-60), check];
      aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
      writeFinanceAuxInternal(aux);
      const storeVersion = bumpStoreVersionInternal();
      appendAuditInternal({
        action: "FINANCE_RECONCILE_CHECK",
        confirmedBy: actorName,
        summary: `Đối chiếu ${Core.getFinanceFundById(fundId).shortName} ngày ${Core.formatDateVN(asOfDate)}: Thực tế ${Core.formatSignedVND(actualBalance)} vs Sổ ${Core.formatSignedVND(bookBalanceAtCheck)} (Chênh lệch: ${Core.formatSignedVND(discrepancy)})`
      });
      return { ok: true, check, financeState: getFinanceStateForRole(actorRole), storeVersion };
    });
  }

  function cancelBookingWithDeposit(bookingId, rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const input = Core.stripDangerousKeys(rawInput) || {};
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Lễ tân";
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      if (!Core.hasPermission(actorRole, "bookings:write")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Bạn không có quyền hủy đặt phòng." };
      }
      const bookings = readBookingsInternal();
      const target = bookings.find((b) => b.id === bookingId);
      if (!target) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy đặt phòng." };
      }

      const cancelIdempotencyKey = Core.sanitizeText(opts.idempotencyKey || input.idempotencyKey || input.cancelIdempotencyKey, 120);
      const financeState = readFinanceStateInternal();
      if (cancelIdempotencyKey && target.cancelDepositPolicy && target.cancelDepositPolicy.cancelIdempotencyKey === cancelIdempotencyKey) {
        const refIds = target.cancelDepositPolicy.refundVoucherIds || [];
        const existingRefTx = refIds.length > 0
          ? (financeState.transactions || []).find((t) => t.id === refIds[refIds.length - 1]) || null
          : null;
        return {
          ok: true,
          idempotentReplay: true,
          idempotentHit: true,
          booking: target,
          transaction: existingRefTx,
          bookings,
          financeState: getFinanceStateForRole(actorRole),
          heldDeposit: target.cancelDepositPolicy.pendingAmount || 0,
          storeVersion: getStoreVersionInternal()
        };
      }

      const normCode = Core.normalizeGroupCode(target.bookingCode);
      const groupMembers = normCode
        ? bookings.filter((b) => Core.normalizeGroupCode(b.bookingCode) === normCode)
        : [target];
      const isMultiRoomGroup = groupMembers.length >= 2;
      const otherActiveSiblings = isMultiRoomGroup
        ? groupMembers.filter((b) => b.id !== target.id && !Core.isBookingCancelled(b))
        : [];

      const finSummary = Core.computeBookingFinancialSummary(target, bookings, financeState);
      const heldPaid = finSummary ? Math.max(0, finSummary.netPaid) : Core.parseVND(target.paidAmount);
      const linkedVoucherIds = finSummary
        ? (finSummary.transactions || []).filter((t) => t.txType === "customer_payment" || t.txType === "legacy_payment").map((t) => t.id)
        : [];
      const firstDepositTx = finSummary
        ? (finSummary.transactions || []).find((t) => t.txType === "customer_payment" || t.txType === "legacy_payment") || null
        : null;

      const rawDisp = String(input.depositDisposition !== undefined ? input.depositDisposition : (input.disposition || "")).trim().toLowerCase();
      let refundAmount = input.refundAmount !== undefined && input.refundAmount !== null && String(input.refundAmount).trim() !== ""
        ? Core.parseVND(input.refundAmount)
        : 0;
      let retainedDepositAmount = input.retainedDepositAmount !== undefined && input.retainedDepositAmount !== null && String(input.retainedDepositAmount).trim() !== ""
        ? Core.parseVND(input.retainedDepositAmount)
        : (input.retainedAmount !== undefined && input.retainedAmount !== null && String(input.retainedAmount).trim() !== ""
          ? Core.parseVND(input.retainedAmount)
          : 0);

      let depositDisposition = "none";
      if (otherActiveSiblings.length > 0 && rawDisp !== "retained" && rawDisp !== "forfeit" && rawDisp !== "split" && rawDisp !== "partial_refund" && refundAmount === 0) {
        // Cancelling 1 room in a multi-room group while sibling rooms remain active -> deposit stays owned by the group!
        depositDisposition = "transfer_to_group";
        retainedDepositAmount = 0;
      } else if (rawDisp === "split" || rawDisp === "partial_refund" || (refundAmount > 0 && retainedDepositAmount > 0)) {
        depositDisposition = "split";
      } else if (rawDisp === "retained" || rawDisp === "forfeit" || rawDisp === "retain") {
        depositDisposition = "retained";
        if (input.retainedDepositAmount === undefined && input.retainedAmount === undefined) {
          retainedDepositAmount = heldPaid;
        }
      } else if (rawDisp === "refunded" || rawDisp === "refund") {
        depositDisposition = "refunded";
        if (input.refundAmount === undefined && heldPaid > 0 && rawDisp === "refund") {
          refundAmount = heldPaid;
        }
      } else if (heldPaid > 0) {
        depositDisposition = "pending";
      }

      if (refundAmount > 0 && !Core.hasPermission(actorRole, "finance:approve_refund")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Hoàn tiền cọc hủy phòng cần quyền Quản lý duyệt." };
      }
      if (retainedDepositAmount > 0 && !Core.hasPermission(actorRole, "finance:approve_adjustment")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Quyết định giữ cọc / phạt hủy cần quyền Quản lý duyệt." };
      }
      if (otherActiveSiblings.length === 0 && refundAmount + retainedDepositAmount > heldPaid) {
        return {
          ok: false,
          status: 400,
          code: "EXCEEDS_DEPOSIT",
          error: `Tổng hoàn (${Core.formatVND(refundAmount)}) + giữ cọc (${Core.formatVND(retainedDepositAmount)}) vượt quá số cọc đang giữ (${Core.formatVND(heldPaid)}).`
        };
      }

      const reason = Core.sanitizeText(input.reason, 300) || "Khách hủy đặt phòng";
      const effectiveDate = Core.normalizeFinanceDateISO(input.effectiveDate || input.receivedDate) || Core.getVietnamTodayISO();
      const nowISO = new Date().toISOString();
      const fundId = (input.fundId && Core.FINANCE_FUNDS.some((f) => f.id === input.fundId && !f.isLegacyBucket))
        ? input.fundId
        : "cash_frontdesk";

      let refundTx = null;
      if (refundAmount > 0) {
        const refIdemKey = cancelIdempotencyKey ? `${cancelIdempotencyKey}_refund` : `cancel_ref_${bookingId}_${Date.now().toString(36)}`;
        const existingTxRow = stmtGetFinanceTxByIdem.get(refIdemKey);
        if (existingTxRow) {
          refundTx = Core.sanitizeFinanceTransaction(JSON.parse(existingTxRow.payload));
        } else {
          const ts = Core.normalizeFinanceTimestamp(input.receivedDate || effectiveDate);
          const aux = readFinanceAuxInternal();
          const voucherCode = nextVoucherCodeInternal(aux, "customer_refund", ts.receivedDate);
          const openShiftRow = fundId === "cash_frontdesk" ? stmtGetOpenShiftByFund.get("cash_frontdesk") : null;
          refundTx = Core.sanitizeFinanceTransaction({
            id: `ftx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
            voucherCode,
            txType: "customer_refund",
            entityType: isMultiRoomGroup ? "group" : "booking",
            bookingId: target.id,
            groupCode: normCode || "",
            groupCodeDisplay: target.bookingCode || "",
            amount: refundAmount,
            receivedDate: ts.receivedDate,
            receivedAt: ts.receivedAt,
            recordedAt: nowISO,
            paymentMethod: Core.isBankFundId(fundId) ? "bank_transfer" : "cash",
            fundId,
            operator: actorName,
            approvedBy: actorName,
            linkedVoucherId: firstDepositTx ? firstDepositTx.id : "",
            linkedVoucherCode: firstDepositTx ? firstDepositTx.voucherCode : "",
            refundCategory: "cancel_refund",
            reason,
            note: `Hoàn cọc hủy phòng P.${target.roomId}: ${reason}`,
            idempotencyKey: refIdemKey,
            reconciled: true,
            shiftId: openShiftRow ? openShiftRow.id : ""
          });
          insertFinanceTxInternal(refundTx);
          aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
          writeFinanceAuxInternal(aux);
        }
      }

      const prevRefundIds = (target.cancelDepositPolicy && Array.isArray(target.cancelDepositPolicy.refundVoucherIds))
        ? target.cancelDepositPolicy.refundVoucherIds
        : [];
      const refundVoucherIds = refundTx
        ? [...new Set([...prevRefundIds, refundTx.id])]
        : prevRefundIds;
      const totalRefundedSoFar = (finSummary ? finSummary.totalRefunded : 0) + refundAmount;
      const grossDepositTotal = finSummary ? finSummary.grossPaid : heldPaid;
      const pendingAmount = otherActiveSiblings.length > 0
        ? 0
        : Math.max(0, heldPaid - refundAmount - retainedDepositAmount);
      const revenueRecognized = Boolean(
        retainedDepositAmount > 0 && (input.confirmRevenuePolicy === true || input.revenueRecognized === true)
      );
      const recognizedDate = retainedDepositAmount > 0
        ? (Core.normalizeFinanceDateISO(input.recognizedDate || input.effectiveDate) || effectiveDate)
        : "";
      const cancelDepositPolicy = {
        ownerType: isMultiRoomGroup ? "group" : "booking",
        ownerId: isMultiRoomGroup ? normCode : target.id,
        depositTotal: grossDepositTotal,
        refundableAmount: otherActiveSiblings.length > 0 ? 0 : Math.max(0, heldPaid - retainedDepositAmount),
        retainedAmount: retainedDepositAmount,
        refundedAmount: totalRefundedSoFar,
        pendingAmount,
        revenueRecognized,
        recognizedDate,
        policyConfirmedBy: revenueRecognized ? actorName : "",
        approvedBy: (refundAmount > 0 || retainedDepositAmount > 0) ? actorName : "",
        reason,
        linkedVoucherIds,
        refundVoucherIds,
        cancelIdempotencyKey
      };

      const sanitized = Core.sanitizeBookingRecord({
        ...target,
        status: "cancelled",
        cancelledAt: target.cancelledAt || Core.getVietnamNowISO(),
        cancelledBy: target.cancelledBy || actorName,
        cancelReason: reason,
        depositDisposition,
        retainedDepositAmount,
        cancelDepositPolicy,
        chargeEffectiveDate: recognizedDate || effectiveDate,
        chargeOperator: actorName,
        chargeChangeReason: depositDisposition === "split"
          ? `Hủy đơn — hoàn ${Core.formatVND(refundAmount)}, giữ cọc ${Core.formatVND(retainedDepositAmount)}: ${reason}`
          : (depositDisposition === "retained"
            ? `Hủy đơn — giữ cọc ${Core.formatVND(retainedDepositAmount)}: ${reason}`
            : (depositDisposition === "transfer_to_group"
              ? `Hủy 1 phòng trong đoàn (giữ cọc theo đoàn ${target.bookingCode}): ${reason}`
              : `Hủy đơn (${pendingAmount > 0 ? `đang giữ cọc ${Core.formatVND(pendingAmount)} chờ xử lý` : "đã xử lý cọc"}): ${reason}`)),
        allowOverpaid: true,
        ledgerManaged: true
      }, target);

      if (!sanitized.ok) {
        return { ok: false, status: 400, code: "VALIDATION_ERROR", error: sanitized.error };
      }

      saveRollbackInternal(bookings);
      const rec = sanitized.record;
      stmtUpsertBooking.run(rec.id, rec.roomId, rec.checkin, rec.checkout, Number(rec.revision) || 1, rec.idempotencyKey || null, JSON.stringify(rec), rec.updatedAt);

      const latestFinance = readFinanceStateInternal();
      const nextBookings = readBookingsInternal();
      syncBookingSummaryFromLedgerInternal(nextBookings, latestFinance, rec.id, rec.bookingCode);
      const finalBookings = readBookingsInternal();
      const storeVersion = bumpStoreVersionInternal();
      const summary = `Hủy đơn P.${rec.roomId} (${rec.guestName}) — ${depositDisposition === "split" ? `Hoàn ${Core.formatVND(refundAmount)} & giữ cọc ${Core.formatVND(retainedDepositAmount)}` : (depositDisposition === "retained" ? `Giữ cọc ${Core.formatVND(retainedDepositAmount)}` : (depositDisposition === "transfer_to_group" ? `Cọc thuộc đoàn ${rec.bookingCode}` : (pendingAmount > 0 ? `Chờ xử lý cọc ${Core.formatVND(pendingAmount)}` : "Đã hoàn tất xử lý cọc")))} • Lý do: ${reason}`;
      const auditEntry = appendAuditInternal({
        action: "BOOKING_CANCEL",
        bookingId: rec.id,
        roomId: rec.roomId,
        guestName: rec.guestName,
        confirmedBy: actorName,
        summary
      });
      return {
        ok: true,
        idempotentReplay: false,
        idempotentHit: false,
        booking: finalBookings.find((b) => b.id === rec.id) || rec,
        transaction: refundTx,
        bookings: finalBookings,
        financeState: getFinanceStateForRole(actorRole),
        heldDeposit: pendingAmount,
        cancelDepositPolicy,
        auditEntry,
        storeVersion
      };
    });
  }

  function updateBookingCharges(bookingId, rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const input = Core.stripDangerousKeys(rawInput) || {};
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Lễ tân";
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      if (!Core.hasPermission(actorRole, "bookings:write")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Bạn không có quyền cập nhật giá/dịch vụ trên đơn." };
      }
      const bookings = readBookingsInternal();
      const target = bookings.find((b) => b.id === bookingId);
      if (!target) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy đặt phòng." };
      }

      if (input.expectedRevision !== undefined && input.expectedRevision !== null && String(input.expectedRevision).trim() !== "") {
        const expRev = Number(input.expectedRevision);
        const curRev = Number(target.revision) || 1;
        if (Number.isFinite(expRev) && expRev !== curRev) {
          return {
            ok: false,
            status: 409,
            code: "CONFLICT_STALE_EDIT",
            currentRevision: curRev,
            booking: target,
            bookings,
            error: "Đơn đặt phòng vừa được người khác cập nhật. Vui lòng tải lại số mới trước khi sửa dịch vụ / điều chỉnh."
          };
        }
      }

      // If adjustments are being modified/added, require Manager approval permission
      if (input.adjustments !== undefined) {
        const prevAdjJson = JSON.stringify(target.adjustments || []);
        const nextAdjJson = JSON.stringify(input.adjustments || []);
        if (prevAdjJson !== nextAdjJson && !Core.hasPermission(actorRole, "finance:approve_adjustment")) {
          return { ok: false, status: 403, code: "FORBIDDEN", error: "Điều chỉnh giảm/tăng giá trị đơn cần quyền Quản lý duyệt." };
        }
      }

      const nowISO = new Date().toISOString();
      const nextRoomAmount = input.roomAmount !== undefined ? Core.parseVND(input.roomAmount) : Core.getBookingChargesBreakdown(target).roomAmount;
      let nextServices = input.services !== undefined
        ? (Array.isArray(input.services) ? input.services.map((s) => ({
            ...s,
            operator: s.operator || s.addedBy || actorName,
            addedBy: s.addedBy || s.operator || actorName,
            updatedAt: s.updatedAt || nowISO
          })) : [])
        : (target.services || []);
      if (input.cancelServiceId) {
        const cid = String(input.cancelServiceId).trim();
        const cancelReason = Core.sanitizeText(input.cancelReason || input.reason, 300) || "Hủy dịch vụ";
        nextServices = nextServices.map((s) => (s && s.id === cid ? {
          ...s,
          status: "cancelled",
          cancelledAt: nowISO,
          cancelledBy: actorName,
          cancelReason,
          updatedAt: nowISO
        } : s));
      }
      const nextAdjustments = input.adjustments !== undefined
        ? (Array.isArray(input.adjustments) ? input.adjustments.map((a) => ({
            ...a,
            operator: a.operator || a.approvedBy || actorName,
            approvedBy: a.approvedBy || actorName,
            updatedAt: a.updatedAt || nowISO
          })) : [])
        : (target.adjustments || []);

      const effectiveDate = Core.normalizeFinanceDateISO(input.effectiveDate) || Core.getVietnamTodayISO();
      const reason = Core.sanitizeText(input.reason, 200) || "Cập nhật tiền phòng / dịch vụ / điều chỉnh";
      const sanitized = Core.sanitizeBookingRecord({
        ...target,
        roomAmount: nextRoomAmount,
        services: nextServices,
        adjustments: nextAdjustments,
        depositDueDate: input.depositDueDate !== undefined ? input.depositDueDate : target.depositDueDate,
        paymentDueDate: input.paymentDueDate !== undefined ? input.paymentDueDate : target.paymentDueDate,
        chargeEffectiveDate: effectiveDate,
        chargeOperator: actorName,
        chargeChangeReason: reason,
        allowOverpaid: true,
        ledgerManaged: true
      }, target);

      if (!sanitized.ok) {
        return { ok: false, status: 400, code: "VALIDATION_ERROR", error: sanitized.error };
      }

      saveRollbackInternal(bookings);
      const rec = sanitized.record;
      stmtUpsertBooking.run(rec.id, rec.roomId, rec.checkin, rec.checkout, Number(rec.revision) || 1, rec.idempotencyKey || null, JSON.stringify(rec), rec.updatedAt);

      const financeState = readFinanceStateInternal();
      const nextBookings = readBookingsInternal();
      syncBookingSummaryFromLedgerInternal(nextBookings, financeState, rec.id, rec.bookingCode);
      const finalBookings = readBookingsInternal();
      const finalRec = finalBookings.find((b) => b.id === rec.id) || rec;
      const storeVersion = bumpStoreVersionInternal();
      const auditEntry = appendAuditInternal({
        action: "BOOKING_CHARGES_UPDATE",
        bookingId: finalRec.id,
        roomId: finalRec.roomId,
        guestName: finalRec.guestName,
        confirmedBy: actorName,
        summary: `Cập nhật giá trị đơn P.${finalRec.roomId} (${finalRec.guestName}): ${Core.formatVND(target.totalAmount)} → ${Core.formatVND(finalRec.totalAmount)} (${reason})`
      });
      return {
        ok: true,
        booking: finalRec,
        bookings: finalBookings,
        financeState: getFinanceStateForRole(actorRole),
        auditEntry,
        storeVersion
      };
    });
  }

  function migrateLegacyPayments(opts = {}) {
    return runInTransaction(() => {
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      if (!Core.hasPermission(actorRole, "admin:backup")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Chuyển đổi dữ liệu tài chính chỉ dành cho Quản lý." };
      }
      const bookings = readBookingsInternal();
      const currentFinance = readFinanceStateInternal();
      const plan = Core.buildLegacyMigrationPlan(bookings, currentFinance, actorName);

      if (opts.dryRun) {
        return {
          ok: true,
          dryRun: true,
          createdCount: plan.createdCount,
          migratedTotalAmount: plan.migratedTotalAmount,
          comparisonRows: plan.comparisonRows,
          entityDiffs: plan.entityDiffs
        };
      }

      let inserted = 0;
      for (const tx of plan.newTransactions) {
        if (!stmtGetFinanceTxByIdem.get(tx.idempotencyKey)) {
          insertFinanceTxInternal(tx);
          inserted += 1;
        }
      }
      if (inserted > 0) {
        const aux = readFinanceAuxInternal();
        aux.voucherSeq = Math.max(aux.voucherSeq || 0, plan.nextFinanceState.voucherSeq || 0);
        aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
        aux.migrationHistory = [
          {
            ts: new Date().toISOString(),
            operator: actorName,
            createdCount: inserted,
            migratedTotalAmount: plan.migratedTotalAmount
          },
          ...(aux.migrationHistory || [])
        ].slice(0, 20);
        writeFinanceAuxInternal(aux);
        appendAuditInternal({
          action: "FINANCE_LEGACY_MIGRATE",
          confirmedBy: actorName,
          summary: `Chuyển tiếp ${inserted} khoản đã thu từ đơn cũ (${Core.formatVND(plan.migratedTotalAmount)}) sang danh sách "Dữ liệu chuyển tiếp – cần đối soát".`
        });
      }
      const storeVersion = inserted > 0 ? bumpStoreVersionInternal() : getStoreVersionInternal();
      return {
        ok: true,
        dryRun: false,
        createdCount: inserted,
        migratedTotalAmount: plan.migratedTotalAmount,
        comparisonRows: plan.comparisonRows,
        entityDiffs: plan.entityDiffs,
        financeState: getFinanceStateForRole(actorRole),
        storeVersion
      };
    });
  }

  /* -------------------- Phase 2: Supplier Invoices & Accounts Payable (Atomic) -------------------- */

  function saveSupplierInvoice(rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const input = Core.stripDangerousKeys(rawInput) || {};
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      if (!Core.hasPermission(actorRole, "finance:payables_write")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Quản lý hóa đơn nhà cung cấp chỉ dành cho Quản lý / Tổng quản lý." };
      }

      const existingRow = input.id ? stmtGetSupplierInvoiceById.get(Core.sanitizeText(input.id, 80)) : null;
      const existing = existingRow ? Core.sanitizeSupplierInvoice(JSON.parse(existingRow.payload)) : null;

      const allInvoices = readSupplierInvoicesInternal();
      const idx = allInvoices.length;
      const nowISO = new Date().toISOString();
      const costState = getOperatingCosts();
      const costItemMap = new Map((costState.items || []).map((it) => [it.id, it.name]));

      const rawLines = Array.isArray(input.lines) ? input.lines : [];
      const enrichedRawLines = rawLines.map((l) => ({
        ...l,
        costItemName: l && l.costItemName ? l.costItemName : (l && costItemMap.get(l.costItemId)) || ""
      }));

      const candidate = Core.sanitizeSupplierInvoice({
        ...(existing || {}),
        ...input,
        id: existing ? existing.id : (Core.sanitizeText(input.id, 80) || `sinv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`),
        lines: enrichedRawLines,
        createdBy: existing ? existing.createdBy : actorName,
        createdAt: existing ? existing.createdAt : nowISO,
        updatedAt: nowISO,
        revision: existing ? (Number(existing.revision) || 1) + 1 : 1
      }, idx);

      if (!candidate) {
        return { ok: false, status: 400, code: "VALIDATION_ERROR", error: "Vui lòng nhập tên nhà cung cấp và ít nhất 1 dòng khoản mục có số tiền > 0 đ." };
      }
      if (!Array.isArray(candidate.lines) || candidate.lines.length === 0) {
        return { ok: false, status: 400, code: "LINES_REQUIRED", error: "Hóa đơn cần ít nhất 1 dòng khoản mục liên kết Chi phí & giá vốn." };
      }

      // Guard: cannot lower totalAmount below already paid amount on this invoice
      if (existing) {
        const paidSoFar = stmtListFinanceTx.all()
          .map((r) => Core.sanitizeFinanceTransaction(JSON.parse(r.payload)))
          .filter((t) => t && t.txType === "supplier_payment" && t.invoiceId === existing.id)
          .reduce((s, t) => s + Core.parseVND(t.amount), 0);
        if (candidate.totalAmount < paidSoFar) {
          return {
            ok: false,
            status: 400,
            code: "BELOW_PAID_AMOUNT",
            error: `Tổng tiền hóa đơn (${Core.formatVND(candidate.totalAmount)}) không thể nhỏ hơn số đã thanh toán (${Core.formatVND(paidSoFar)}).`
          };
        }
      }

      // Guard: a legacy actualEntry cannot be linked to two different supplier invoices
      if (candidate.linkedLegacyEntryIds.length > 0) {
        for (const other of allInvoices) {
          if (!other || other.id === candidate.id) continue;
          const clash = (other.linkedLegacyEntryIds || []).find((eid) => candidate.linkedLegacyEntryIds.includes(eid));
          if (clash) {
            return {
              ok: false,
              status: 409,
              code: "LEGACY_ALREADY_LINKED",
              error: `Khoản chi cũ đã được liên kết với hóa đơn ${other.voucherNo} (${other.supplierName}) — không thể liên kết trùng.`
            };
          }
        }
      }

      stmtUpsertSupplierInvoice.run(
        candidate.id,
        candidate.supplierName,
        candidate.voucherNo,
        candidate.accountingMonth,
        candidate.dueDate || "",
        JSON.stringify(candidate),
        candidate.updatedAt
      );

      const aux = readFinanceAuxInternal();
      aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
      writeFinanceAuxInternal(aux);
      const storeVersion = bumpStoreVersionInternal();
      appendAuditInternal({
        action: existing ? "SUPPLIER_INVOICE_UPDATE" : "SUPPLIER_INVOICE_CREATE",
        voucherCode: candidate.voucherNo,
        confirmedBy: actorName,
        summary: `${existing ? "Cập nhật" : "Tạo"} hóa đơn NCC [${candidate.voucherNo}] ${candidate.supplierName} • Kỳ ${candidate.accountingMonth} • Tổng ${Core.formatVND(candidate.totalAmount)}`
      });
      return {
        ok: true,
        invoice: candidate,
        financeState: getFinanceStateForRole(actorRole),
        storeVersion
      };
    });
  }

  function deleteSupplierInvoice(invoiceId, opts = {}) {
    return runInTransaction(() => {
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      if (!Core.hasPermission(actorRole, "finance:payables_write")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Chỉ Quản lý được xóa hóa đơn nhà cung cấp." };
      }
      const id = Core.sanitizeText(invoiceId, 80);
      const row = stmtGetSupplierInvoiceById.get(id);
      if (!row) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy hóa đơn nhà cung cấp." };
      }
      const existing = Core.sanitizeSupplierInvoice(JSON.parse(row.payload));
      const hasPayments = stmtListFinanceTx.all()
        .map((r) => Core.sanitizeFinanceTransaction(JSON.parse(r.payload)))
        .some((t) => t && t.txType === "supplier_payment" && t.invoiceId === id);
      if (hasPayments) {
        return { ok: false, status: 409, code: "INVOICE_HAS_PAYMENTS", error: "Hóa đơn đã có phiếu chi thanh toán — không thể xóa để bảo toàn lịch sử sổ quỹ." };
      }
      stmtDeleteSupplierInvoiceById.run(id);
      const aux = readFinanceAuxInternal();
      aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
      writeFinanceAuxInternal(aux);
      const storeVersion = bumpStoreVersionInternal();
      appendAuditInternal({
        action: "SUPPLIER_INVOICE_DELETE",
        voucherCode: existing.voucherNo,
        confirmedBy: actorName,
        summary: `Xóa hóa đơn NCC [${existing.voucherNo}] ${existing.supplierName} (${Core.formatVND(existing.totalAmount)})`
      });
      return { ok: true, deletedId: id, financeState: getFinanceStateForRole(actorRole), storeVersion };
    });
  }

  function paySupplierInvoice(invoiceId, rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const input = Core.stripDangerousKeys(rawInput) || {};
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      if (!Core.hasPermission(actorRole, "finance:payables_pay")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Thanh toán hóa đơn nhà cung cấp chỉ dành cho Quản lý / Tổng quản lý." };
      }

      const idempotencyKey = Core.sanitizeText(opts.idempotencyKey || input.idempotencyKey, 120)
        || `ftx_spay_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

      // Strict idempotency guard: if network dropped right after commit, retry returns existing voucher with ZERO double deduction!
      const existingTxRow = stmtGetFinanceTxByIdem.get(idempotencyKey);
      if (existingTxRow) {
        const existingTx = Core.sanitizeFinanceTransaction(JSON.parse(existingTxRow.payload));
        const invRow0 = stmtGetSupplierInvoiceById.get(existingTx.invoiceId || Core.sanitizeText(invoiceId, 80));
        return {
          ok: true,
          idempotentReplay: true,
          transaction: existingTx,
          invoice: invRow0 ? Core.sanitizeSupplierInvoice(JSON.parse(invRow0.payload)) : null,
          financeState: getFinanceStateForRole(actorRole),
          storeVersion: getStoreVersionInternal()
        };
      }

      const cleanId = Core.sanitizeText(invoiceId, 80);
      const invRow = stmtGetSupplierInvoiceById.get(cleanId);
      if (!invRow) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy hóa đơn nhà cung cấp." };
      }
      const invoice = Core.sanitizeSupplierInvoice(JSON.parse(invRow.payload));
      const amount = Core.parseVND(input.amount);
      if (amount <= 0) {
        return { ok: false, status: 400, code: "INVALID_AMOUNT", error: "Số tiền thanh toán phải lớn hơn 0 đ (VNĐ nguyên đồng)." };
      }

      const fundId = Core.FINANCE_FUNDS.some((f) => f.id === input.fundId && !f.isLegacyBucket)
        ? input.fundId
        : "";
      if (!fundId) {
        return { ok: false, status: 400, code: "INVALID_FUND", error: "Vui lòng chọn quỹ chi (Quỹ tiền mặt lễ tân hoặc Tài khoản ngân hàng)." };
      }

      // Compute exact live remaining inside BEGIN IMMEDIATE transaction!
      const allTx = stmtListFinanceTx.all()
        .map((r) => Core.sanitizeFinanceTransaction(JSON.parse(r.payload)))
        .filter(Boolean);
      const paidSoFar = Core.roundVND(
        allTx.filter((t) => t.txType === "supplier_payment" && t.invoiceId === invoice.id)
          .reduce((s, t) => s + Core.parseVND(t.amount), 0)
      );
      const currentRemaining = Math.max(0, Core.roundVND(invoice.totalAmount - paidSoFar));

      if (currentRemaining <= 0) {
        return {
          ok: false,
          status: 409,
          code: "INVOICE_ALREADY_PAID",
          currentRemaining: 0,
          paidSoFar,
          error: `Hóa đơn ${invoice.voucherNo} (${invoice.supplierName}) đã được thanh toán đủ trước đó — số còn phải trả hiện tại là 0 đ.`
        };
      }

      if (input.expectedRemaining !== undefined && input.expectedRemaining !== null && input.expectedRemaining !== "") {
        const expRem = Core.parseVND(input.expectedRemaining);
        if (expRem !== currentRemaining) {
          return {
            ok: false,
            status: 409,
            code: "STALE_INVOICE_BALANCE",
            currentRemaining,
            paidSoFar,
            error: `Số còn phải trả của hóa đơn ${invoice.voucherNo} vừa thay đổi từ ${Core.formatVND(expRem)} thành ${Core.formatVND(currentRemaining)} (có thể quản lý khác vừa thanh toán). Vui lòng kiểm tra lại số dư mới trước khi xác nhận.`
          };
        }
      }

      if (amount > currentRemaining) {
        return {
          ok: false,
          status: 400,
          code: "EXCEEDS_REMAINING",
          currentRemaining,
          paidSoFar,
          error: `Số tiền chi (${Core.formatVND(amount)}) vượt quá số còn phải trả hiện tại (${Core.formatVND(currentRemaining)}).`
        };
      }

      const ts = Core.normalizeFinanceTimestamp(input.receivedAt || input.receivedDate || input.paymentDate);
      const paymentMethod = Core.PAYMENT_METHODS.some((m) => m.key === input.paymentMethod)
        ? input.paymentMethod
        : (Core.isBankFundId(fundId) ? "bank_transfer" : "cash");
      const aux = readFinanceAuxInternal();
      const voucherCode = nextVoucherCodeInternal(aux, "supplier_payment", ts.receivedDate);
      const nowISO = (opts.nowISO && !Number.isNaN(new Date(opts.nowISO).getTime())) ? new Date(opts.nowISO).toISOString() : new Date().toISOString();
      const explicitShiftId = Core.sanitizeText(input.shiftId, 80);
      const taggedShiftId = explicitShiftId || findActiveOpenShiftIdInternal(fundId);

      const tx = Core.sanitizeFinanceTransaction({
        id: `ftx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        voucherCode,
        txType: "supplier_payment",
        entityType: "supplier_invoice",
        invoiceId: invoice.id,
        invoiceVoucherNo: invoice.voucherNo,
        supplierName: invoice.supplierName,
        amount,
        receivedDate: ts.receivedDate,
        receivedAt: ts.receivedAt,
        recordedAt: nowISO,
        paymentMethod,
        fundId,
        operator: actorName,
        approvedBy: actorName,
        note: Core.sanitizeText(input.note, 500) || `Thanh toán HĐ ${invoice.voucherNo} (${invoice.supplierName})`,
        idempotencyKey,
        reconciled: false,
        shiftId: taggedShiftId
      }, aux.voucherSeq);

      insertFinanceTxInternal(tx);
      aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
      writeFinanceAuxInternal(aux);
      const storeVersion = bumpStoreVersionInternal();
      const nextRemaining = Math.max(0, Core.roundVND(currentRemaining - amount));
      const fundMeta = Core.getFinanceFundById(fundId);
      const summary = `[${tx.voucherCode}] Chi trả NCC ${invoice.supplierName} (HĐ ${invoice.voucherNo}): -${Core.formatVND(amount)} từ ${fundMeta.shortName} ngày ${Core.formatDateVN(ts.receivedDate)} (còn nợ: ${Core.formatVND(nextRemaining)})`;
      const auditEntry = appendAuditInternal({
        action: "SUPPLIER_PAYMENT",
        voucherCode: tx.voucherCode,
        confirmedBy: actorName,
        summary
      });
      return {
        ok: true,
        idempotentReplay: false,
        transaction: tx,
        invoice,
        paidSoFar: Core.roundVND(paidSoFar + amount),
        remainingAmount: nextRemaining,
        financeState: getFinanceStateForRole(actorRole),
        auditEntry,
        storeVersion
      };
    });
  }

  /* -------------------- Front Desk Cash Shift Handover (Atomic SQLite) -------------------- */

  function getCashShiftByIdempotency(idempotencyKey, opts = {}) {
    const actorRole = Core.normalizeRole(opts.actorRole || "manager");
    if (!Core.hasPermission(actorRole, "finance:shift_read")) {
      return { ok: false, status: 403, code: "FORBIDDEN", error: "Bạn không có quyền xem giao ca tiền mặt." };
    }
    const cleanKey = Core.sanitizeText(idempotencyKey, 120);
    if (!cleanKey) {
      return { ok: false, status: 400, code: "INVALID_KEY", error: "Thiếu idempotencyKey." };
    }
    const row = stmtGetCashShiftByOpenIdem.get(cleanKey)
      || stmtGetCashShiftByCloseIdem.get(cleanKey)
      || stmtGetCashShiftByConfirmIdem.get(cleanKey);
    if (!row) {
      return { ok: true, found: false, shift: null, storeVersion: getStoreVersionInternal() };
    }
    const shift = Core.sanitizeCashShift(JSON.parse(row.payload));
    const nextShiftRow = shift.nextShiftId ? stmtGetCashShiftById.get(shift.nextShiftId) : null;
    const nextShift = nextShiftRow ? Core.sanitizeCashShift(JSON.parse(nextShiftRow.payload)) : null;
    return {
      ok: true,
      found: true,
      shift,
      nextShift,
      financeState: getFinanceStateForRole(actorRole, opts.actor || { staffName: opts.actorName, username: opts.actorUsername }),
      storeVersion: getStoreVersionInternal()
    };
  }

  function openCashShift(rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const input = Core.stripDangerousKeys(rawInput) || {};
      const actorName = Core.sanitizeText(opts.actorName || input.staffName, 60) || "Lễ tân";
      const actorUsername = Core.sanitizeText(opts.actorUsername || input.username, 60).toLowerCase();
      const actorRole = Core.normalizeRole(opts.actorRole || "reception");
      const actor = { staffName: actorName, username: actorUsername };
      if (!Core.hasPermission(actorRole, "finance:shift_write")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Bạn không có quyền mở ca lễ tân." };
      }

      const openIdempotencyKey = Core.sanitizeText(opts.idempotencyKey || input.idempotencyKey || input.openIdempotencyKey, 120)
        || `shift_open_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

      const existingByIdem = stmtGetCashShiftByOpenIdem.get(openIdempotencyKey);
      if (existingByIdem) {
        const shift = Core.sanitizeCashShift(JSON.parse(existingByIdem.payload));
        return {
          ok: true,
          idempotentReplay: true,
          shift,
          financeState: getFinanceStateForRole(actorRole, actor),
          storeVersion: getStoreVersionInternal()
        };
      }

      const fundId = (input.fundId && Core.FINANCE_FUNDS.some((f) => f.id === input.fundId && !f.isLegacyBucket))
        ? input.fundId
        : "cash_frontdesk";
      if (actorRole === "reception" && fundId !== "cash_frontdesk") {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Lễ tân chỉ được mở ca trên quỹ Tiền mặt tại quầy." };
      }

      const existingOpen = stmtGetOpenShiftByFund.get(fundId);
      if (existingOpen) {
        const openShift = Core.sanitizeCashShift(JSON.parse(existingOpen.payload));
        return {
          ok: false,
          status: 409,
          code: "SHIFT_ALREADY_OPEN",
          shift: openShift,
          financeState: getFinanceStateForRole(actorRole, actor),
          error: `Quỹ ${Core.getFinanceFundById(fundId).shortName} đang có ca ${openShift.shiftCode} (${openShift.outgoingStaffName}) chưa kết ca.`
        };
      }

      const existingPending = stmtGetPendingHandoverByFund.get(fundId);
      if (existingPending) {
        const pendShift = Core.sanitizeCashShift(JSON.parse(existingPending.payload));
        return {
          ok: false,
          status: 409,
          code: "PENDING_HANDOVER_EXISTS",
          shift: pendShift,
          financeState: getFinanceStateForRole(actorRole, actor),
          error: `Ca trước ${pendShift.shiftCode} (${pendShift.outgoingStaffName}) đang chờ xác nhận nhận bàn giao. Vui lòng xác nhận nhận bàn giao ca trước để tự động mở ca mới.`
        };
      }

      const financeBefore = readFinanceStateInternal();
      const basis = Core.getShiftOpeningBasis(financeBefore, fundId);
      const nowISO = (opts.nowISO && !Number.isNaN(new Date(opts.nowISO).getTime()))
        ? new Date(opts.nowISO).toISOString()
        : new Date().toISOString();
      const vnParts = Core.toVietnamParts(nowISO);
      const shiftDate = vnParts ? Core.formatDateISO(vnParts.year, vnParts.month - 1, vnParts.day) : Core.getVietnamTodayISO();
      const shiftCode = nextShiftCodeInternal(shiftDate);
      const txWindowStart = basis.openingBasisType === "previous_shift" && basis.txWindowStart
        ? basis.txWindowStart
        : nowISO;

      const shift = Core.sanitizeCashShift({
        id: `shift_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        shiftCode,
        fundId,
        shiftDate,
        shiftLabel: Core.sanitizeText(input.shiftLabel, 80) || "",
        status: "open",
        previousShiftId: basis.previousShiftId,
        previousShiftCode: basis.previousShiftCode,
        txWindowStart,
        openingBasisType: basis.openingBasisType,
        openingBasisRef: basis.openingBasisRef,
        openingCash: basis.openingCash,
        expectedCash: basis.openingCash,
        handedOverBy: basis.handedOverBy,
        outgoingStaffName: actorName,
        outgoingUsername: actorUsername,
        openedAt: nowISO,
        openedBy: actorName,
        openNote: Core.sanitizeText(input.note || input.openNote, 400),
        openIdempotencyKey,
        createdAt: nowISO,
        updatedAt: nowISO,
        revision: 1
      });

      // Custody confirmation ONLY — creates ZERO income/expense/plug finance_transactions!
      upsertCashShiftInternal(shift);
      const aux = readFinanceAuxInternal();
      aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
      writeFinanceAuxInternal(aux);
      const storeVersion = bumpStoreVersionInternal();
      const summary = `[${shift.shiftCode}] Mở ca lễ tân (${Core.getFinanceFundById(fundId).shortName}) — NV: ${actorName} • Đầu ca: ${basis.established ? Core.formatVND(shift.openingCash) : "Chưa xác lập số đầu ca"}`;
      const auditEntry = appendAuditInternal({
        action: "SHIFT_OPEN",
        voucherCode: shift.shiftCode,
        confirmedBy: actorName,
        summary
      });

      return {
        ok: true,
        idempotentReplay: false,
        shift,
        openingBasis: basis,
        financeState: getFinanceStateForRole(actorRole, actor),
        auditEntry,
        storeVersion
      };
    });
  }

  function closeCashShift(shiftId, rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const input = Core.stripDangerousKeys(rawInput) || {};
      const actorName = Core.sanitizeText(opts.actorName || input.staffName, 60) || "Lễ tân";
      const actorUsername = Core.sanitizeText(opts.actorUsername || input.username, 60).toLowerCase();
      const actorRole = Core.normalizeRole(opts.actorRole || "reception");
      const actor = { staffName: actorName, username: actorUsername };
      if (!Core.hasPermission(actorRole, "finance:shift_write")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Bạn không có quyền kết ca và bàn giao." };
      }

      const closeIdempotencyKey = Core.sanitizeText(opts.idempotencyKey || input.idempotencyKey || input.closeIdempotencyKey, 120)
        || `shift_close_${shiftId}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

      // Strict idempotency check BEFORE status check -> network drop recovery returns original closed shift cleanly!
      const existingByIdem = stmtGetCashShiftByCloseIdem.get(closeIdempotencyKey);
      if (existingByIdem) {
        const shift = Core.sanitizeCashShift(JSON.parse(existingByIdem.payload));
        const liveSummary = Core.computeShiftLiveSummary(shift, readFinanceStateInternal(), readBookingsInternal());
        return {
          ok: true,
          idempotentReplay: true,
          shift,
          liveSummary,
          financeState: getFinanceStateForRole(actorRole, actor),
          storeVersion: getStoreVersionInternal()
        };
      }

      const row = stmtGetCashShiftById.get(Core.sanitizeText(shiftId, 80));
      if (!row) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy ca lễ tân cần kết ca." };
      }
      const shift = Core.sanitizeCashShift(JSON.parse(row.payload));
      if (actorRole === "reception" && shift.fundId !== "cash_frontdesk") {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Lễ tân chỉ được thao tác trên quỹ Tiền mặt tại quầy." };
      }

      // Concurrency protection: 2 devices clicking Close at once -> 1st succeeds, 2nd gets 409 SHIFT_ALREADY_CLOSED
      if (shift.status !== "open") {
        return {
          ok: false,
          status: 409,
          code: "SHIFT_ALREADY_CLOSED",
          shift,
          financeState: getFinanceStateForRole(actorRole, actor),
          storeVersion: getStoreVersionInternal(),
          error: `Ca ${shift.shiftCode} đã được kết ca trước đó bởi ${shift.closedBy || shift.outgoingStaffName} (${Core.SHIFT_STATUSES[shift.status]?.label || shift.status}). Không tạo biên bản trùng.`
        };
      }

      const financeBefore = readFinanceStateInternal();
      const bookings = readBookingsInternal();
      const live = Core.computeShiftLiveSummary(shift, financeBefore, bookings);

      // Mid-count new cash transaction watermark check -> 409 STALE_SHIFT_TRANSACTIONS
      const hasExpectedTxCount = input.expectedTxCount !== undefined && input.expectedTxCount !== null && String(input.expectedTxCount).trim() !== "";
      const hasExpectedLastTxId = input.expectedLastTxId !== undefined && input.expectedLastTxId !== null;
      const hasExpectedCash = input.expectedCash !== undefined && input.expectedCash !== null && String(input.expectedCash).trim() !== "";
      const staleByCount = hasExpectedTxCount && Number(input.expectedTxCount) !== live.txCount;
      const staleByLastId = hasExpectedLastTxId && String(input.expectedLastTxId || "") !== String(live.lastTxId || "");
      const staleByCash = hasExpectedCash && Core.roundVND(input.expectedCash) !== live.expectedCash;

      if (staleByCount || staleByLastId || staleByCash) {
        const knownSet = new Set(Array.isArray(input.knownTxIds) ? input.knownTxIds.map((x) => String(x)) : []);
        let newTransactions = [];
        if (knownSet.size > 0) {
          newTransactions = live.cashTransactions.filter((t) => !knownSet.has(t.id));
        } else if (hasExpectedLastTxId && input.expectedLastTxId) {
          const idx = live.cashTransactions.findIndex((t) => t.id === input.expectedLastTxId);
          newTransactions = idx >= 0 ? live.cashTransactions.slice(idx + 1) : live.cashTransactions;
        } else {
          newTransactions = live.cashTransactions;
        }
        return {
          ok: false,
          status: 409,
          code: "STALE_SHIFT_TRANSACTIONS",
          liveSummary: live,
          newTransactions,
          liveExpectedCash: live.expectedCash,
          liveTxCount: live.txCount,
          liveLastTxId: live.lastTxId,
          financeState: getFinanceStateForRole(actorRole, actor),
          storeVersion: getStoreVersionInternal(),
          error: `Trong lúc đếm tiền vừa có ${newTransactions.length || "thêm"} chứng từ tiền mặt mới. Số dự kiến tại két đã cập nhật thành ${Core.formatVND(live.expectedCash)}. Vui lòng kiểm tra chứng từ mới và xác nhận lại.`
        };
      }

      const rawCounted = input.countedCash !== undefined && input.countedCash !== null && String(input.countedCash).trim() !== ""
        ? input.countedCash
        : input.actualCountedAmount;
      if (rawCounted === undefined || rawCounted === null || String(rawCounted).trim() === "") {
        return { ok: false, status: 400, code: "COUNTED_CASH_REQUIRED", error: "Vui lòng nhập số tiền mặt thực đếm tại két." };
      }
      const countedCash = Core.parseSignedVND(rawCounted);
      if (countedCash < 0) {
        return { ok: false, status: 400, code: "INVALID_COUNTED_CASH", error: "Số tiền thực đếm tại két không được nhỏ hơn 0 đồng." };
      }
      const discrepancy = Core.roundVND(countedCash - live.expectedCash);
      const explanation = Core.sanitizeText(input.discrepancyExplanation || input.discrepancyReason || input.explanation, 500);
      const evidence = Core.sanitizeText(input.discrepancyEvidence || input.evidence, 400);
      if (discrepancy !== 0 && !explanation) {
        return {
          ok: false,
          status: 400,
          code: "EXPLANATION_REQUIRED",
          discrepancy,
          liveExpectedCash: live.expectedCash,
          error: `Phát hiện chênh lệch ${discrepancy > 0 ? "Thừa" : "Thiếu"} ${Core.formatVND(Math.abs(discrepancy))} — vui lòng nhập giải trình trước khi kết ca.`
        };
      }

      const nowISO = (opts.nowISO && !Number.isNaN(new Date(opts.nowISO).getTime()))
        ? new Date(opts.nowISO).toISOString()
        : new Date().toISOString();

      const updated = Core.sanitizeCashShift({
        ...shift,
        status: "pending_handover",
        closedAt: nowISO,
        closedBy: actorName,
        closeIdempotencyKey,
        cashInTotal: live.cashInTotal,
        cashOutTotal: live.cashOutTotal,
        bankRefTotal: live.bankRefTotal,
        expectedCash: live.expectedCash,
        countedCash,
        discrepancy,
        discrepancyExplanation: explanation,
        discrepancyEvidence: evidence,
        discrepancyStatus: discrepancy !== 0 ? "pending_review" : "none",
        closeNote: Core.sanitizeText(input.closeNote || input.handoverNote || input.note, 500),
        targetIncomingStaffName: Core.sanitizeText(input.targetIncomingStaffName, 60),
        lastTxId: live.lastTxId,
        lastTxRecordedAt: live.lastTxRecordedAt,
        includedTxIds: live.cashTransactions.map((t) => t.id),
        bankRefTxIds: live.bankRefTransactions.map((t) => t.id),
        includedTxSnapshot: live.cashTransactions,
        updatedAt: nowISO,
        revision: (Number(shift.revision) || 1) + 1
      });

      // Handover submission ONLY — creates ZERO income/expense/plug finance_transactions!
      upsertCashShiftInternal(updated);
      const aux = readFinanceAuxInternal();
      aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
      writeFinanceAuxInternal(aux);
      const storeVersion = bumpStoreVersionInternal();
      const diffLabel = discrepancy === 0
        ? "Khớp"
        : `${discrepancy > 0 ? "Thừa" : "Thiếu"} ${Core.formatVND(Math.abs(discrepancy))}`;
      const summary = `[${updated.shiftCode}] Kết ca lễ tân — NV giao: ${actorName} • Sổ: ${Core.formatVND(updated.expectedCash)} • Thực đếm: ${Core.formatVND(updated.countedCash)} (${diffLabel})${explanation ? ` • Giải trình: ${explanation}` : ""}`;
      const auditEntry = appendAuditInternal({
        action: "SHIFT_CLOSE",
        voucherCode: updated.shiftCode,
        confirmedBy: actorName,
        summary
      });

      const nextFinanceFull = readFinanceStateInternal();
      const finalSummary = Core.computeShiftLiveSummary(updated, nextFinanceFull, bookings);

      return {
        ok: true,
        idempotentReplay: false,
        shift: updated,
        liveSummary: finalSummary,
        financeState: getFinanceStateForRole(actorRole, actor),
        auditEntry,
        storeVersion
      };
    });
  }

  function confirmCashShift(shiftId, rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const input = Core.stripDangerousKeys(rawInput) || {};
      const actorName = Core.sanitizeText(opts.actorName || input.staffName, 60) || "Lễ tân";
      const actorUsername = Core.sanitizeText(opts.actorUsername || input.username, 60).toLowerCase();
      const actorRole = Core.normalizeRole(opts.actorRole || "reception");
      const actor = { staffName: actorName, username: actorUsername };
      if (!Core.hasPermission(actorRole, "finance:shift_write")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Bạn không có quyền xác nhận nhận bàn giao ca." };
      }

      const confirmIdempotencyKey = Core.sanitizeText(opts.idempotencyKey || input.idempotencyKey || input.confirmIdempotencyKey, 120)
        || `shift_confirm_${shiftId}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

      const existingByIdem = stmtGetCashShiftByConfirmIdem.get(confirmIdempotencyKey);
      if (existingByIdem) {
        const shift = Core.sanitizeCashShift(JSON.parse(existingByIdem.payload));
        const nextRow = shift.nextShiftId ? stmtGetCashShiftById.get(shift.nextShiftId) : null;
        const nextShift = nextRow ? Core.sanitizeCashShift(JSON.parse(nextRow.payload)) : null;
        return {
          ok: true,
          idempotentReplay: true,
          shift,
          nextShift,
          financeState: getFinanceStateForRole(actorRole, actor),
          storeVersion: getStoreVersionInternal()
        };
      }

      const row = stmtGetCashShiftById.get(Core.sanitizeText(shiftId, 80));
      if (!row) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy biên bản giao ca cần xác nhận." };
      }
      const shift = Core.sanitizeCashShift(JSON.parse(row.payload));
      if (actorRole === "reception" && shift.fundId !== "cash_frontdesk") {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Lễ tân chỉ được xác nhận bàn giao quỹ Tiền mặt tại quầy." };
      }

      if (shift.status === "confirmed") {
        return {
          ok: false,
          status: 409,
          code: "SHIFT_ALREADY_CONFIRMED",
          shift,
          financeState: getFinanceStateForRole(actorRole, actor),
          error: `Ca ${shift.shiftCode} đã được ${shift.incomingStaffName} xác nhận nhận bàn giao trước đó.`
        };
      }
      if (shift.status !== "pending_handover") {
        return {
          ok: false,
          status: 409,
          code: "SHIFT_NOT_PENDING_HANDOVER",
          shift,
          error: `Ca ${shift.shiftCode} chưa kết ca nên chưa thể xác nhận nhận bàn giao.`
        };
      }

      // Incoming staff MUST confirm using their own account (Reception cannot self-confirm own handover)
      const sameUser = Boolean(actorUsername && shift.outgoingUsername && actorUsername === shift.outgoingUsername.toLowerCase());
      const sameName = Boolean(actorName && shift.outgoingStaffName && actorName.toLowerCase() === shift.outgoingStaffName.toLowerCase());
      if (actorRole === "reception" && (sameUser || sameName)) {
        return {
          ok: false,
          status: 403,
          code: "SELF_CONFIRM_FORBIDDEN",
          error: "Người nhận ca phải đăng nhập bằng tài khoản của chính mình để xác nhận — không thể tự xác nhận biên bản do chính mình bàn giao."
        };
      }

      if (input.receivedCash === undefined || input.receivedCash === null || String(input.receivedCash).trim() === "") {
        return { ok: false, status: 400, code: "RECEIVED_CASH_REQUIRED", error: "Vui lòng nhập số tiền mặt thực nhận tại két." };
      }
      const receivedCash = Core.parseSignedVND(input.receivedCash);
      if (receivedCash < 0) {
        return { ok: false, status: 400, code: "INVALID_RECEIVED_CASH", error: "Số tiền thực nhận không được nhỏ hơn 0 đồng." };
      }

      const handoverCountDiff = Core.roundVND(receivedCash - shift.countedCash);
      const confirmNote = Core.sanitizeText(input.confirmNote || input.note, 500);
      if (handoverCountDiff !== 0 && !confirmNote) {
        return {
          ok: false,
          status: 400,
          code: "CONFIRM_NOTE_REQUIRED",
          handoverCountDiff,
          error: `Số tiền thực nhận (${Core.formatVND(receivedCash)}) khác số người giao đếm (${Core.formatVND(shift.countedCash)}). Vui lòng ghi rõ ghi chú để quản lý đối chiếu.`
        };
      }

      const nowISO = (opts.nowISO && !Number.isNaN(new Date(opts.nowISO).getTime()))
        ? new Date(opts.nowISO).toISOString()
        : new Date().toISOString();

      // CRITICAL: Confirming receipt NEVER clears prior shift discrepancy and NEVER creates a plug voucher!
      const nextDiscrepancyStatus = (shift.discrepancy !== 0 || handoverCountDiff !== 0)
        ? "pending_review"
        : shift.discrepancyStatus;

      const shouldOpenNext = input.openNextShift !== false && !stmtGetOpenShiftByFund.get(shift.fundId);
      let nextShift = null;
      if (shouldOpenNext) {
        const vnParts = Core.toVietnamParts(nowISO);
        const nextShiftDate = vnParts ? Core.formatDateISO(vnParts.year, vnParts.month - 1, vnParts.day) : Core.getVietnamTodayISO();
        const nextShiftCode = nextShiftCodeInternal(nextShiftDate);
        nextShift = Core.sanitizeCashShift({
          id: `shift_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          shiftCode: nextShiftCode,
          fundId: shift.fundId,
          shiftDate: nextShiftDate,
          shiftLabel: Core.sanitizeText(input.nextShiftLabel, 80) || "",
          status: "open",
          previousShiftId: shift.id,
          previousShiftCode: shift.shiftCode,
          txWindowStart: shift.closedAt || nowISO,
          openingBasisType: "previous_shift",
          openingBasisRef: `Từ ca trước ${shift.shiftCode} (${shift.outgoingStaffName} bàn giao • thực nhận ${Core.formatVND(receivedCash)})`,
          openingCash: receivedCash,
          expectedCash: receivedCash,
          handedOverBy: shift.outgoingStaffName,
          outgoingStaffName: actorName,
          outgoingUsername: actorUsername,
          openedAt: nowISO,
          openedBy: actorName,
          openNote: confirmNote,
          openIdempotencyKey: `${confirmIdempotencyKey}_next`,
          createdAt: nowISO,
          updatedAt: nowISO,
          revision: 1
        });
      }

      const confirmedShift = Core.sanitizeCashShift({
        ...shift,
        status: "confirmed",
        incomingStaffName: actorName,
        incomingUsername: actorUsername,
        receivedCash,
        handoverCountDiff,
        confirmedAt: nowISO,
        confirmNote,
        confirmIdempotencyKey,
        nextShiftId: nextShift ? nextShift.id : shift.nextShiftId,
        discrepancyStatus: nextDiscrepancyStatus,
        updatedAt: nowISO,
        revision: (Number(shift.revision) || 1) + 1
      });

      upsertCashShiftInternal(confirmedShift);
      if (nextShift) {
        upsertCashShiftInternal(nextShift);
      }

      const aux = readFinanceAuxInternal();
      aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
      writeFinanceAuxInternal(aux);
      const storeVersion = bumpStoreVersionInternal();
      const summary = `[${confirmedShift.shiftCode}] Xác nhận nhận bàn giao — NV nhận: ${actorName} • Thực nhận: ${Core.formatVND(receivedCash)}${handoverCountDiff !== 0 ? ` (chênh lệch đếm lại ${Core.formatSignedVND(handoverCountDiff)} — chờ quản lý)` : ""}${nextShift ? ` • Tự động mở ca ${nextShift.shiftCode}` : ""}`;
      const auditEntry = appendAuditInternal({
        action: "SHIFT_CONFIRM",
        voucherCode: confirmedShift.shiftCode,
        confirmedBy: actorName,
        summary
      });

      return {
        ok: true,
        idempotentReplay: false,
        shift: confirmedShift,
        nextShift,
        financeState: getFinanceStateForRole(actorRole, actor),
        auditEntry,
        storeVersion
      };
    });
  }

  function resolveCashShiftDiscrepancy(shiftId, rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const input = Core.stripDangerousKeys(rawInput) || {};
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      if (!Core.hasPermission(actorRole, "finance:shift_manage")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Xử lý chênh lệch bàn giao ca chỉ dành cho Quản lý." };
      }

      const row = stmtGetCashShiftById.get(Core.sanitizeText(shiftId, 80));
      if (!row) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy biên bản ca cần xử lý." };
      }
      const shift = Core.sanitizeCashShift(JSON.parse(row.payload));
      if (shift.status === "open") {
        return { ok: false, status: 400, code: "SHIFT_STILL_OPEN", error: "Ca này vẫn đang mở — chưa thể xử lý chênh lệch sau kết ca." };
      }

      const resolutionNote = Core.sanitizeText(input.resolutionNote || input.reason || input.note, 500);
      if (!resolutionNote) {
        return { ok: false, status: 400, code: "REASON_REQUIRED", error: "Vui lòng nhập kết luận / lý do xử lý chênh lệch." };
      }

      const nowISO = (opts.nowISO && !Number.isNaN(new Date(opts.nowISO).getTime()))
        ? new Date(opts.nowISO).toISOString()
        : new Date().toISOString();

      let adjustmentTx = null;
      const createAdjustment = Boolean(input.createAdjustment || input.createAdjustmentVoucher || input.resolutionAction === "create_adjustment");
      const resolutionEvidence = Core.sanitizeText(input.resolutionEvidence || input.evidence, 400);
      if (createAdjustment) {
        if (!Core.hasPermission(actorRole, "finance:approve_adjustment")) {
          return { ok: false, status: 403, code: "FORBIDDEN", error: "Bạn không có quyền lập phiếu điều chỉnh sổ quỹ." };
        }
        const defaultAdj = shift.receivedCash !== null
          ? Core.roundVND(shift.receivedCash - shift.expectedCash)
          : shift.discrepancy;
        const adjAmount = (input.adjustmentAmount !== undefined && input.adjustmentAmount !== null && String(input.adjustmentAmount).trim() !== "")
          ? Core.parseSignedVND(input.adjustmentAmount)
          : defaultAdj;
        if (adjAmount === 0) {
          return { ok: false, status: 400, code: "INVALID_AMOUNT", error: "Số tiền điều chỉnh phải khác 0 đồng." };
        }
        const adjIdem = Core.sanitizeText(opts.idempotencyKey || input.idempotencyKey, 120)
          || `sadj_tx_${shift.id}_${Date.now().toString(36)}`;
        const existingTxRow = stmtGetFinanceTxByIdem.get(adjIdem);
        if (existingTxRow) {
          adjustmentTx = Core.sanitizeFinanceTransaction(JSON.parse(existingTxRow.payload));
        } else {
          const ts = Core.normalizeFinanceTimestamp(input.receivedDate || nowISO);
          const aux = readFinanceAuxInternal();
          const voucherCode = nextVoucherCodeInternal(aux, "balance_adjustment", ts.receivedDate);
          adjustmentTx = Core.sanitizeFinanceTransaction({
            id: `ftx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
            voucherCode,
            txType: "balance_adjustment",
            entityType: "fund",
            amount: adjAmount,
            receivedDate: ts.receivedDate,
            receivedAt: ts.receivedAt,
            recordedAt: nowISO,
            paymentMethod: "cash",
            fundId: shift.fundId,
            operator: actorName,
            approvedBy: actorName,
            reason: `Xử lý chênh lệch ca ${shift.shiftCode}: ${resolutionNote}`,
            note: `Liên kết biên bản ${shift.shiftCode} (không ghi đè số liệu giao ca đã ký)`,
            idempotencyKey: adjIdem,
            reconciled: true,
            shiftId: shift.id
          });
          insertFinanceTxInternal(adjustmentTx);
          aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
          writeFinanceAuxInternal(aux);
        }
      }

      // Preserve original signed numbers 100% untouched — only append to adjustmentHistory & mark resolved!
      const historyEntry = {
        id: `sadj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        ts: nowISO,
        operator: actorName,
        approvedBy: actorName,
        action: createAdjustment ? "adjustment_voucher" : "resolve_without_voucher",
        adjustmentAmount: adjustmentTx ? adjustmentTx.amount : 0,
        voucherId: adjustmentTx ? adjustmentTx.id : "",
        voucherCode: adjustmentTx ? adjustmentTx.voucherCode : "",
        reason: resolutionNote,
        evidence: resolutionEvidence,
        note: Core.sanitizeText(input.note, 500)
      };

      const updated = Core.sanitizeCashShift({
        ...shift,
        discrepancyStatus: "resolved",
        resolvedBy: actorName,
        resolvedAt: nowISO,
        resolutionNote,
        resolutionEvidence,
        adjustmentHistory: [...(shift.adjustmentHistory || []), historyEntry],
        updatedAt: nowISO,
        revision: (Number(shift.revision) || 1) + 1
      });

      upsertCashShiftInternal(updated);
      const aux = readFinanceAuxInternal();
      aux.ledgerVersion = (aux.ledgerVersion || 0) + 1;
      writeFinanceAuxInternal(aux);
      const storeVersion = bumpStoreVersionInternal();
      const summary = `[${updated.shiftCode}] Quản lý ${actorName} xử lý chênh lệch (${Core.formatSignedVND(updated.discrepancy)}): ${resolutionNote}${adjustmentTx ? ` • Phiếu điều chỉnh ${adjustmentTx.voucherCode} (${Core.formatSignedVND(adjustmentTx.amount)})` : " • Ghi nhận biên bản, không tạo phiếu điều chỉnh"}`;
      const auditEntry = appendAuditInternal({
        action: "SHIFT_DISCREPANCY_RESOLVED",
        voucherCode: adjustmentTx ? adjustmentTx.voucherCode : updated.shiftCode,
        confirmedBy: actorName,
        summary
      });

      return {
        ok: true,
        shift: updated,
        adjustmentTx,
        financeState: getFinanceStateForRole(actorRole),
        auditEntry,
        storeVersion
      };
    });
  }

  /* -------------------- Enterprise General Ledger (MỐC 3–5) -------------------- */

  function appendGlAuditInternal(gl, entry) {
    const next = Array.isArray(gl.auditLogs) ? gl.auditLogs.slice(-299) : [];
    next.push({
      id: `gla_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      ts: new Date().toISOString(),
      ...entry
    });
    gl.auditLogs = next;
  }

  function validateOpeningVoucherInternal(ob, gl) {
    if (!ob || typeof ob !== "object") throw new Error("Chứng từ số dư đầu kỳ không hợp lệ.");
    const asOfDate = Core.sanitizeText(ob.asOfDate || ob.date, 20);
    if (!Core.isValidISODate(asOfDate)) throw new Error("Ngày số dư đầu kỳ không hợp lệ (YYYY-MM-DD).");
    const entityId = Core.sanitizeText(ob.entityId, 64) || gl.activeEntityId;
    if (EnterpriseReport.isPeriodLocked(gl, entityId, asOfDate.slice(0, 7))) {
      const err = new Error(`Kỳ ${asOfDate.slice(0, 7)} đã khóa, không thể sửa số dư đầu kỳ.`);
      err.code = "PERIOD_LOCKED";
      err.status = 409;
      throw err;
    }
    const rawLines = Array.isArray(ob.lines) ? ob.lines : [];
    const byCode = new Map((gl.accounts || []).map((a) => [a.code, a]));
    const firstByGroup = new Map();
    for (const a of (gl.accounts || [])) {
      if (!firstByGroup.has(a.groupKey)) firstByGroup.set(a.groupKey, a);
    }
    let sum = 0;
    const cleanLines = [];
    for (const ln of rawLines) {
      const rawKey = Core.sanitizeText(ln && (ln.accountCode || ln.account), 40);
      const acc = byCode.get(rawKey) || firstByGroup.get(rawKey);
      if (!acc) throw new Error(`Tài khoản số dư đầu kỳ chưa khai báo: ${rawKey || "(trống)"}`);
      const amt = ln.amount !== undefined
        ? Number(ln.amount)
        : (Number(ln.debit || 0) - Number(ln.credit || 0));
      if (!Number.isSafeInteger(amt)) throw new Error(`Số dư đầu kỳ của TK ${acc.code} phải là số nguyên VND.`);
      if (amt === 0) continue;
      sum += amt;
      cleanLines.push({
        accountCode: acc.code,
        groupKey: acc.groupKey,
        accountName: acc.name,
        amount: amt
      });
    }
    if (sum !== 0) {
      throw new Error(`Số dư đầu kỳ không cân bằng (Tổng Nợ - Có = ${Core.formatSignedVND(sum)}).`);
    }
    return {
      id: Core.sanitizeText(ob.id, 80) || `glob_${entityId}_${asOfDate.replace(/-/g, "")}`,
      entityId,
      asOfDate,
      note: Core.sanitizeText(ob.note, 240),
      approvedBy: Core.sanitizeText(ob.approvedBy, 60),
      updatedAt: new Date().toISOString(),
      lines: cleanLines
    };
  }

  function saveEnterpriseGlSetup(rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      if (!Core.hasPermission(actorRole, "reports:management")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Chỉ Quản lý / Kế toán trưởng mới được cấu hình Sổ cái doanh nghiệp." };
      }
      const input = Core.stripDangerousKeys(rawInput) || {};
      const current = readEnterpriseGlInternal();
      const next = { ...current };

      if (Array.isArray(input.entities) && input.entities.length > 0) next.entities = input.entities;
      if (input.activeEntityId) next.activeEntityId = Core.sanitizeText(input.activeEntityId, 64);
      if (Array.isArray(input.accounts) && input.accounts.length > 0) next.accounts = input.accounts;
      if (input.mapping && typeof input.mapping === "object") next.mapping = { ...next.mapping, ...input.mapping };
      if (input.budgets && typeof input.budgets === "object") next.budgets = input.budgets;
      if (Array.isArray(input.notes)) next.notes = input.notes;
      if (input.sourceMode === "external_master" || input.sourceMode === "pms_plus_external") {
        next.sourceMode = input.sourceMode;
      }

      const preClean = EnterpriseReport.sanitizeEnterpriseGlState(next);
      if (Array.isArray(input.openingBalances)) {
        const cleanObs = [];
        for (const ob of input.openingBalances) {
          cleanObs.push(validateOpeningVoucherInternal({ ...ob, approvedBy: ob.approvedBy || actorName }, preClean));
        }
        preClean.openingBalances = cleanObs;
      } else if (input.openingVoucher && typeof input.openingVoucher === "object") {
        const cleanOb = validateOpeningVoucherInternal({ ...input.openingVoucher, approvedBy: actorName }, preClean);
        const others = preClean.openingBalances.filter((o) => !(o.entityId === cleanOb.entityId && o.asOfDate === cleanOb.asOfDate));
        preClean.openingBalances = [...others, cleanOb];
      }

      appendGlAuditInternal(preClean, {
        action: "GL_SETUP_SAVE",
        actor: actorName,
        role: actorRole,
        summary: `Cập nhật cấu hình sổ cái (${preClean.entities.length} đơn vị, ${preClean.accounts.length} TK, ${preClean.openingBalances.length} số dư đầu kỳ, chế độ ${preClean.sourceMode})`
      });
      const saved = writeEnterpriseGlInternal(preClean);
      const storeVersion = bumpStoreVersionInternal();
      const auditEntry = appendAuditInternal({
        action: "GL_SETUP_SAVE",
        actorName,
        summary: `Cập nhật cấu hình Sổ cái doanh nghiệp (${saved.accounts.length} TK, ${saved.openingBalances.length} số dư đầu kỳ).`
      });
      return { ok: true, enterpriseGlState: saved, auditEntry, storeVersion };
    });
  }

  function postGlJournalEntry(rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      if (!Core.hasPermission(actorRole, "reports:management")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Chỉ Quản lý / Kế toán trưởng mới được ghi bút toán Sổ cái." };
      }
      const input = Core.stripDangerousKeys(rawInput) || {};
      const gl = readEnterpriseGlInternal();
      let clean;
      try {
        clean = EnterpriseReport.validateJournalEntry({ ...input, approvedBy: input.approvedBy || actorName }, gl);
      } catch (err) {
        return { ok: false, status: 400, code: "INVALID_JOURNAL_ENTRY", error: err && err.message ? err.message : "Bút toán không hợp lệ." };
      }

      if (EnterpriseReport.isPeriodLocked(gl, clean.entityId, clean.periodKey)) {
        return {
          ok: false,
          status: 409,
          code: "PERIOD_LOCKED",
          periodKey: clean.periodKey,
          error: `Kỳ ${clean.periodKey} đã khóa. Vui lòng hạch toán bút toán điều chỉnh vào kỳ mở tiếp theo hoặc mở khóa kỳ có lý do & phê duyệt.`
        };
      }

      if (clean.sourceEventId) {
        const dup = gl.entries.find((e) => (
          e.entityId === clean.entityId
          && e.sourceType === clean.sourceType
          && e.sourceEventId === clean.sourceEventId
          && e.eventType === clean.eventType
          && e.status !== "reversed"
        ));
        if (dup) {
          return {
            ok: true,
            idempotentReplay: true,
            entry: dup,
            enterpriseGlState: gl,
            storeVersion: getStoreVersionInternal()
          };
        }
      }

      gl.entries = [...gl.entries, clean];
      appendGlAuditInternal(gl, {
        action: "GL_POST_ENTRY",
        actor: actorName,
        role: actorRole,
        entryId: clean.id,
        voucherNo: clean.voucherNo,
        periodKey: clean.periodKey,
        totalDebit: clean.totalDebit,
        summary: `Ghi sổ cái ${clean.voucherNo} (${clean.postingDate}) • ${Core.formatVND(clean.totalDebit)}`
      });
      const saved = writeEnterpriseGlInternal(gl);
      const storeVersion = bumpStoreVersionInternal();
      const auditEntry = appendAuditInternal({
        action: "GL_POST_ENTRY",
        actorName,
        voucherCode: clean.voucherNo,
        summary: `[GL] Ghi bút toán ${clean.voucherNo} (${clean.postingDate}) — ${Core.formatVND(clean.totalDebit)} (${clean.sourceType})`
      });
      return { ok: true, idempotentReplay: false, entry: clean, enterpriseGlState: saved, auditEntry, storeVersion };
    });
  }

  function reverseGlJournalEntry(entryId, rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      if (!Core.hasPermission(actorRole, "reports:management")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Chỉ Quản lý / Kế toán trưởng mới được đảo bút toán Sổ cái." };
      }
      const input = Core.stripDangerousKeys(rawInput) || {};
      const cleanId = Core.sanitizeText(entryId, 96);
      const reason = Core.sanitizeText(input.reason || input.note, 300);
      if (!reason) {
        return { ok: false, status: 400, code: "REASON_REQUIRED", error: "Vui lòng nhập lý do đảo bút toán." };
      }

      const gl = readEnterpriseGlInternal();
      const idx = gl.entries.findIndex((e) => e.id === cleanId);
      if (idx === -1) {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Không tìm thấy bút toán cần đảo." };
      }
      const orig = gl.entries[idx];
      if (orig.status === "reversed" || orig.reversedByEntryId) {
        return { ok: false, status: 409, code: "ALREADY_REVERSED", error: `Bút toán ${orig.voucherNo} đã được đảo trước đó.` };
      }

      const revDate = Core.isValidISODate(input.reversalDate) ? input.reversalDate : orig.postingDate;
      const revPeriod = revDate.slice(0, 7);
      if (EnterpriseReport.isPeriodLocked(gl, orig.entityId, revPeriod)) {
        return {
          ok: false,
          status: 409,
          code: "PERIOD_LOCKED",
          periodKey: revPeriod,
          error: `Kỳ ${revPeriod} đã khóa. Hãy chọn ngày đảo bút toán thuộc kỳ mở tiếp theo (ví dụ tháng kế tiếp).`
        };
      }

      const mirrorLines = orig.lines.map((ln) => ({
        accountCode: ln.accountCode,
        debit: ln.credit || 0,
        credit: ln.debit || 0,
        department: ln.department,
        partner: ln.partner,
        memo: `Đảo: ${ln.memo || orig.note || orig.voucherNo}`
      }));
      const mirrorFlowAllocs = Array.isArray(orig.flowAllocations)
        ? orig.flowAllocations.map((a) => ({ ...a, amount: -a.amount }))
        : undefined;

      const revEntry = EnterpriseReport.validateJournalEntry({
        voucherNo: `REV-${orig.voucherNo}`,
        entityId: orig.entityId,
        propertyId: orig.propertyId,
        postingDate: revDate,
        businessDate: orig.businessDate,
        sourceType: "reversal",
        sourceEventId: orig.id,
        eventType: "reversal",
        department: orig.department,
        partnerName: orig.partnerName,
        bookingId: orig.bookingId,
        groupCode: orig.groupCode,
        invoiceId: orig.invoiceId,
        intercompany: orig.intercompany,
        isElimination: orig.isElimination,
        flow: orig.flow,
        flowAllocations: mirrorFlowAllocs,
        reversesEntryId: orig.id,
        approvedBy: actorName,
        note: `Đảo bút toán ${orig.voucherNo}: ${reason}`,
        lines: mirrorLines
      }, gl);

      const nextEntries = gl.entries.slice();
      nextEntries[idx] = { ...orig, status: "reversed", reversedByEntryId: revEntry.id };
      nextEntries.push(revEntry);
      gl.entries = nextEntries;

      appendGlAuditInternal(gl, {
        action: "GL_REVERSE_ENTRY",
        actor: actorName,
        role: actorRole,
        originalEntryId: orig.id,
        reversalEntryId: revEntry.id,
        voucherNo: revEntry.voucherNo,
        periodKey: revPeriod,
        reason,
        summary: `Đảo bút toán ${orig.voucherNo} → ${revEntry.voucherNo} (${revDate}): ${reason}`
      });
      const saved = writeEnterpriseGlInternal(gl);
      const storeVersion = bumpStoreVersionInternal();
      const auditEntry = appendAuditInternal({
        action: "GL_REVERSE_ENTRY",
        actorName,
        voucherCode: revEntry.voucherNo,
        summary: `[GL] Đảo bút toán ${orig.voucherNo} → ${revEntry.voucherNo} (${revDate}): ${reason}`
      });
      return { ok: true, originalEntry: nextEntries[idx], reversalEntry: revEntry, enterpriseGlState: saved, auditEntry, storeVersion };
    });
  }

  function importGlJournal(rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      if (!Core.hasPermission(actorRole, "reports:management")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Chỉ Quản lý / Kế toán trưởng mới được nhập sổ nhật ký JSON vào máy chủ." };
      }
      const wrapper = Core.stripDangerousKeys(rawInput) || {};
      const journal = (wrapper.journal && typeof wrapper.journal === "object") ? wrapper.journal : wrapper;
      const mode = wrapper.mode === "append" ? "append" : "replace_external";
      const gl = readEnterpriseGlInternal();
      const entityId = Core.sanitizeText(wrapper.entityId || journal.entityId, 64) || gl.activeEntityId;

      if (!journal || typeof journal !== "object") {
        return { ok: false, status: 400, code: "INVALID_JOURNAL", error: "Dữ liệu sổ nhật ký không hợp lệ." };
      }
      if (journal.format && journal.format !== "dongvan-journal-v1" && journal.format !== "dongvan-gl-import-v1") {
        return { ok: false, status: 400, code: "UNSUPPORTED_FORMAT", error: `Định dạng sổ không hỗ trợ: ${journal.format}` };
      }
      if (journal.currency && journal.currency !== "VND") {
        return { ok: false, status: 400, code: "UNSUPPORTED_CURRENCY", error: "Chỉ hỗ trợ đơn vị tiền tệ VND." };
      }
      const rawEntries = Array.isArray(journal.entries) ? journal.entries : null;
      if (!rawEntries) {
        return { ok: false, status: 400, code: "MISSING_ENTRIES", error: "File nhập thiếu danh sách entries." };
      }

      // 1. Validate opening balance (if present) BEFORE any mutation
      let validatedOpening = null;
      if (journal.opening && typeof journal.opening === "object" && !Array.isArray(journal.opening)) {
        const asOfDate = Core.isValidISODate(journal.from) ? journal.from
          : (rawEntries[0] && Core.isValidISODate(rawEntries[0].date || rawEntries[0].postingDate)
            ? `${String(rawEntries[0].date || rawEntries[0].postingDate).slice(0, 7)}-01`
            : Core.getVietnamTodayISO());
        const obLines = [];
        for (const [k, v] of Object.entries(journal.opening)) {
          if (!Object.hasOwn(EnterpriseReport.groups, k) && !gl.accounts.some((a) => a.code === k)) {
            return { ok: false, status: 400, code: "INVALID_OPENING_ACCOUNT", error: `Số dư đầu kỳ có tài khoản/nhóm không hợp lệ: ${k}` };
          }
          const num = Number(v);
          if (!Number.isSafeInteger(num)) {
            return { ok: false, status: 400, code: "INVALID_OPENING_AMOUNT", error: `Số dư đầu kỳ của ${k} phải là số nguyên VND.` };
          }
          if (num !== 0) obLines.push({ account: k, amount: num });
        }
        try {
          validatedOpening = validateOpeningVoucherInternal({
            id: `glob_imp_${entityId}_${asOfDate.replace(/-/g, "")}`,
            entityId,
            asOfDate,
            note: `Nhập số dư đầu kỳ từ ${Core.sanitizeText(journal.enterprise || "JSON", 80)}`,
            approvedBy: actorName,
            lines: obLines
          }, gl);
        } catch (err) {
          return { ok: false, status: err.status || 400, code: err.code || "INVALID_OPENING", error: err.message };
        }
      }

      // 2. Validate ALL entries atomically — ANY bad line mid-file rejects the ENTIRE batch!
      const validatedEntries = [];
      const seenBatchKeys = new Set();
      for (let i = 0; i < rawEntries.length; i++) {
        const rawE = rawEntries[i];
        try {
          const srcType = Core.sanitizeText(rawE && rawE.sourceType, 48) || "external_import";
          const srcId = Core.sanitizeText(rawE && (rawE.sourceEventId || rawE.id || rawE.voucherNo), 120) || `imp_${i + 1}`;
          const evType = Core.sanitizeText(rawE && rawE.eventType, 48) || "import";
          const clean = EnterpriseReport.validateJournalEntry({
            ...rawE,
            id: undefined,
            voucherNo: Core.sanitizeText(rawE && (rawE.voucherNo || rawE.id), 64) || `IMP-${String(i + 1).padStart(4, "0")}`,
            entityId,
            sourceType: srcType,
            sourceEventId: srcId,
            eventType: evType,
            approvedBy: actorName
          }, gl);
          if (EnterpriseReport.isPeriodLocked(gl, clean.entityId, clean.periodKey)) {
            return {
              ok: false,
              status: 409,
              code: "PERIOD_LOCKED",
              entryIndex: i,
              error: `Dòng chứng từ #${i + 1} (${clean.voucherNo}) thuộc kỳ ${clean.periodKey} đã khóa — hủy toàn bộ đợt nhập.`
            };
          }
          const batchKey = `${clean.entityId}|${clean.sourceType}|${clean.sourceEventId}|${clean.eventType}`;
          if (seenBatchKeys.has(batchKey)) {
            return {
              ok: false,
              status: 400,
              code: "DUPLICATE_IN_BATCH",
              entryIndex: i,
              error: `Trùng mã chứng từ #${i + 1} (${clean.voucherNo}) ngay trong cùng file nhập — hủy toàn bộ đợt nhập.`
            };
          }
          seenBatchKeys.add(batchKey);
          validatedEntries.push(clean);
        } catch (err) {
          return {
            ok: false,
            status: 400,
            code: "INVALID_ENTRY_IN_IMPORT",
            entryIndex: i,
            error: `Lỗi ở chứng từ #${i + 1} (${rawE && (rawE.id || rawE.voucherNo) ? (rawE.id || rawE.voucherNo) : "không mã"}): ${err && err.message ? err.message : "không hợp lệ"} — đã hoàn tác toàn bộ file nhập.`
          };
        }
      }

      // 3. Commit atomically inside SQLite transaction
      if (validatedOpening) {
        gl.openingBalances = [
          ...gl.openingBalances.filter((o) => !(o.entityId === validatedOpening.entityId && o.asOfDate === validatedOpening.asOfDate)),
          validatedOpening
        ];
      }

      let baseEntries = gl.entries.slice();
      if (mode === "replace_external") {
        // Keep PMS auto-posted entries (and entries of other entities or locked periods); replace prior external_import entries in open periods
        const importedPeriods = new Set(validatedEntries.map((e) => e.periodKey));
        baseEntries = baseEntries.filter((e) => {
          if (e.entityId !== entityId) return true;
          if (e.sourceType !== "external_import") return true;
          if (EnterpriseReport.isPeriodLocked(gl, e.entityId, e.periodKey)) return true;
          return importedPeriods.size > 0 && !importedPeriods.has(e.periodKey);
        });
      }

      const existingKeys = new Set(
        baseEntries.filter((e) => e.sourceEventId && e.status !== "reversed")
          .map((e) => `${e.entityId}|${e.sourceType}|${e.sourceEventId}|${e.eventType}`)
      );
      let insertedCount = 0;
      let skippedDuplicateCount = 0;
      for (const e of validatedEntries) {
        const k = `${e.entityId}|${e.sourceType}|${e.sourceEventId}|${e.eventType}`;
        if (existingKeys.has(k)) {
          skippedDuplicateCount += 1;
          continue;
        }
        existingKeys.add(k);
        baseEntries.push(e);
        insertedCount += 1;
      }
      gl.entries = baseEntries;

      if (wrapper.sourceMode === "external_master" || wrapper.sourceMode === "pms_plus_external") {
        gl.sourceMode = wrapper.sourceMode;
      }
      if (Array.isArray(journal.notes) && journal.notes.length > 0) {
        gl.notes = journal.notes
          .filter((n) => n && typeof n.title === "string" && typeof n.text === "string")
          .map((n) => ({ title: Core.sanitizeText(n.title, 160), text: Core.sanitizeText(n.text, 1000) }));
      }
      if (journal.enterprise && typeof journal.enterprise === "string") {
        const entIdx = gl.entities.findIndex((e) => e.id === entityId);
        if (entIdx >= 0 && wrapper.updateEntityName === true) {
          gl.entities[entIdx] = { ...gl.entities[entIdx], name: Core.sanitizeText(journal.enterprise, 140) };
        }
      }

      appendGlAuditInternal(gl, {
        action: "GL_IMPORT_JOURNAL",
        actor: actorName,
        role: actorRole,
        entityId,
        mode,
        insertedCount,
        skippedDuplicateCount,
        hasOpening: Boolean(validatedOpening),
        summary: `Nhập sổ nhật ký JSON (${mode}): +${insertedCount} bút toán${skippedDuplicateCount ? `, bỏ qua ${skippedDuplicateCount} trùng` : ""}${validatedOpening ? ", kèm số dư đầu kỳ" : ""}`
      });
      const saved = writeEnterpriseGlInternal(gl);
      const storeVersion = bumpStoreVersionInternal();
      const auditEntry = appendAuditInternal({
        action: "GL_IMPORT_JOURNAL",
        actorName,
        summary: `[GL] Nhập sổ nhật ký JSON: +${insertedCount} bút toán (chế độ ${saved.sourceMode}).`
      });
      return {
        ok: true,
        insertedCount,
        skippedDuplicateCount,
        openingUpdated: Boolean(validatedOpening),
        enterpriseGlState: saved,
        auditEntry,
        storeVersion
      };
    });
  }

  function syncPmsToGl(rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      if (!Core.hasPermission(actorRole, "reports:management")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Chỉ Quản lý / Kế toán trưởng mới được đồng bộ bút toán PMS vào Sổ cái." };
      }
      const input = Core.stripDangerousKeys(rawInput) || {};
      const gl = readEnterpriseGlInternal();
      const curStoreVer = getStoreVersionInternal();
      if (input.expectedStoreVersion !== undefined && input.expectedStoreVersion !== null && Number(input.expectedStoreVersion) !== curStoreVer) {
        return { ok: false, status: 409, code: "STALE_STATE", error: "Sổ vừa thay đổi. Tải lại rồi đồng bộ lại." };
      }
      if (input.expectedGlVersion !== undefined && input.expectedGlVersion !== null && Number(input.expectedGlVersion) !== Number(gl.glVersion || 0)) {
        return { ok: false, status: 409, code: "STALE_STATE", error: "Sổ vừa thay đổi. Tải lại rồi đồng bộ lại." };
      }
      const entityId = Core.sanitizeText(input.entityId, 64) || gl.activeEntityId;
      const anchor = Core.sanitizeText(input.anchor || input.month, 10) || Core.getVietnamTodayISO().slice(0, 7);
      const kind = ["month", "quarter", "year", "ytd"].includes(input.kind) ? input.kind : "month";
      const p = EnterpriseReport.period(anchor, kind);
      const sourceMode = input.sourceMode || gl.sourceMode || "pms_plus_external";
      const asOfDate = Core.isValidISODate(input.asOfDate) ? input.asOfDate : undefined;

      const pmsSnapshot = {
        bookings: readBookingsInternal(),
        financeState: readFinanceStateInternal(),
        operatingCosts: getOperatingCosts()
      };
      const built = EnterpriseReport.buildPmsAutoPostEntries(pmsSnapshot, gl, p, {
        entityId,
        actorName,
        sourceMode,
        ...(asOfDate ? { asOfDate } : {})
      });

      const posted = [];
      const skippedLocked = [];
      for (const e of built.entries) {
        if (EnterpriseReport.isPeriodLocked(gl, e.entityId, e.periodKey)) {
          skippedLocked.push({ voucherNo: e.voucherNo, periodKey: e.periodKey, sourceType: e.sourceType, sourceEventId: e.sourceEventId });
          continue;
        }
        posted.push(e);
      }

      if (posted.length > 0) {
        gl.entries = [...gl.entries, ...posted];
      }
      appendGlAuditInternal(gl, {
        action: "GL_SYNC_PMS",
        actor: actorName,
        role: actorRole,
        entityId,
        periodLabel: p.label,
        sourceMode: built.sourceMode,
        postedCount: posted.length,
        skippedLockedCount: skippedLocked.length,
        unresolvedLegacyCount: built.unresolvedLegacy.length,
        summary: `Đồng bộ PMS → GL kỳ ${p.label}: +${posted.length} bút toán${skippedLocked.length ? `, bỏ qua ${skippedLocked.length} do kỳ đã khóa` : ""}${built.unresolvedLegacy.length ? `, ${built.unresolvedLegacy.length} khoản chuyển tiếp chờ đối soát` : ""}`
      });
      const saved = writeEnterpriseGlInternal(gl);
      const storeVersion = bumpStoreVersionInternal();
      const auditEntry = appendAuditInternal({
        action: "GL_SYNC_PMS",
        actorName,
        summary: `[GL] Đồng bộ PMS → Sổ cái kỳ ${p.label}: +${posted.length} bút toán mới.`
      });
      return {
        ok: true,
        period: p,
        sourceMode: built.sourceMode,
        postedCount: posted.length,
        postedEntries: posted,
        skippedLocked,
        unresolvedLegacy: built.unresolvedLegacy,
        reconciledExternalLinks: built.reconciledExternalLinks,
        enterpriseGlState: saved,
        auditEntry,
        storeVersion
      };
    });
  }

  function transitionGlPeriod(rawInput = {}, opts = {}) {
    return runInTransaction(() => {
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      if (!Core.hasPermission(actorRole, "reports:management")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Chỉ Quản lý / Kế toán trưởng mới được chuyển trạng thái & khóa kỳ kế toán." };
      }
      const input = Core.stripDangerousKeys(rawInput) || {};
      const gl = readEnterpriseGlInternal();
      const entityId = Core.sanitizeText(input.entityId, 64) || gl.activeEntityId;
      const periodKey = Core.sanitizeText(input.periodKey || input.month || input.anchor, 10);
      if (!/^\d{4}-\d{2}$/.test(periodKey)) {
        return { ok: false, status: 400, code: "INVALID_PERIOD", error: "Kỳ kế toán phải có định dạng YYYY-MM." };
      }
      const action = Core.sanitizeText(input.action, 24).toLowerCase();
      const reason = Core.sanitizeText(input.reason || input.note, 400);
      const stateKey = EnterpriseReport.periodStateKey(entityId, periodKey);
      const prevRec = (gl.periods && gl.periods[stateKey]) || {
        entityId,
        periodKey,
        status: "draft",
        version: 0,
        sourceMode: gl.sourceMode || "pms_plus_external",
        history: [],
        unlockHistory: []
      };

      const p = EnterpriseReport.period(periodKey, "month");
      const pmsSnapshot = {
        bookings: readBookingsInternal(),
        financeState: readFinanceStateInternal(),
        operatingCosts: getOperatingCosts()
      };
      const computed = EnterpriseReport.computeGlStatements(gl, p, { entityId });
      const recon = EnterpriseReport.computeSubledgerReconciliation(gl, pmsSnapshot, p, { entityId });

      const nowISO = new Date().toISOString();
      let nextStatus = prevRec.status;
      let snapshot = null;

      if (action === "reconcile") {
        if (prevRec.status === "locked") {
          return { ok: false, status: 409, code: "PERIOD_LOCKED", error: `Kỳ ${periodKey} đã khóa. Cần mở khóa có lý do trước khi đối chiếu lại.` };
        }
        if (!computed.trialBalance.periodBalanced || !computed.trialBalance.endingBalanced || !computed.balanceSheet.balanced) {
          return {
            ok: false,
            status: 400,
            code: "UNBALANCED_LEDGER",
            error: "Bảng cân đối phát sinh hoặc Bảng CĐKT chưa cân bằng (Tổng Nợ ≠ Tổng Có), không thể chuyển trạng thái Đã đối chiếu."
          };
        }
        nextStatus = "reconciled";
      } else if (action === "approve") {
        if (prevRec.status !== "reconciled") {
          return { ok: false, status: 409, code: "INVALID_TRANSITION", error: "Kỳ kế toán phải ở trạng thái Đã đối chiếu trước khi Phê duyệt." };
        }
        nextStatus = "approved";
      } else if (action === "lock") {
        if (prevRec.status !== "approved") {
          return { ok: false, status: 409, code: "INVALID_TRANSITION", error: "Kỳ kế toán phải được Phê duyệt trước khi Khóa kỳ." };
        }
        if (!computed.trialBalance.endingBalanced || !computed.balanceSheet.balanced) {
          return { ok: false, status: 400, code: "UNBALANCED_LEDGER", error: "Sổ cái chưa cân bằng, không thể khóa kỳ." };
        }
        nextStatus = "locked";
        const nextVersion = (Number(prevRec.version) || 0) + 1;
        snapshot = {
          id: `glsnap_${entityId}_${periodKey.replace("-", "")}_v${nextVersion}_${Date.now().toString(36)}`,
          version: nextVersion,
          entityId,
          periodKey,
          periodLabel: p.label,
          lockedAt: nowISO,
          lockedBy: actorName,
          lockedRole: actorRole,
          note: reason,
          entryCount: computed.trialBalance.inPeriodEntries.length,
          trialBalanceTotals: computed.trialBalance.totals,
          incomeStatement: computed.incomeStatement,
          balanceSheet: computed.balanceSheet,
          cashFlow: computed.cashFlow,
          equityStatement: computed.equityStatement,
          reconciliationSummary: {
            hasIssues: recon.hasIssues,
            cashDiff: recon.cash.diff,
            arDiff: recon.ar.diff,
            apDiff: recon.ap.diff,
            unresolvedLegacyCount: recon.flags.unresolvedLegacy.length
          }
        };
        gl.publishedSnapshots = [...(gl.publishedSnapshots || []), snapshot];
      } else if (action === "unlock") {
        if (prevRec.status !== "locked") {
          return { ok: false, status: 409, code: "NOT_LOCKED", error: `Kỳ ${periodKey} hiện không ở trạng thái Đã khóa.` };
        }
        if (!reason) {
          return { ok: false, status: 400, code: "REASON_REQUIRED", error: "Mở khóa kỳ kế toán bắt buộc phải ghi rõ lý do để lưu dấu vết kiểm toán." };
        }
        nextStatus = "draft";
      } else {
        return { ok: false, status: 400, code: "INVALID_ACTION", error: "Hành động không hợp lệ (hỗ trợ: reconcile, approve, lock, unlock)." };
      }

      const nextRec = {
        ...prevRec,
        entityId,
        periodKey,
        status: nextStatus,
        version: snapshot ? snapshot.version : (Number(prevRec.version) || 0),
        lastSnapshotId: snapshot ? snapshot.id : (prevRec.lastSnapshotId || ""),
        updatedAt: nowISO,
        updatedBy: actorName,
        history: [
          ...(Array.isArray(prevRec.history) ? prevRec.history : []),
          { ts: nowISO, action, from: prevRec.status, to: nextStatus, actor: actorName, role: actorRole, reason }
        ].slice(-50),
        unlockHistory: action === "unlock"
          ? [
              ...(Array.isArray(prevRec.unlockHistory) ? prevRec.unlockHistory : []),
              { ts: nowISO, actor: actorName, role: actorRole, reason, previousVersion: Number(prevRec.version) || 1 }
            ].slice(-30)
          : (Array.isArray(prevRec.unlockHistory) ? prevRec.unlockHistory : [])
      };
      gl.periods = { ...(gl.periods || {}), [stateKey]: nextRec };

      appendGlAuditInternal(gl, {
        action: `GL_PERIOD_${action.toUpperCase()}`,
        actor: actorName,
        role: actorRole,
        entityId,
        periodKey,
        fromStatus: prevRec.status,
        toStatus: nextStatus,
        snapshotId: snapshot ? snapshot.id : "",
        reason,
        summary: `Kỳ ${periodKey}: ${prevRec.status} → ${nextStatus} (${actorName})${reason ? ` • Lý do: ${reason}` : ""}`
      });
      const saved = writeEnterpriseGlInternal(gl);
      const storeVersion = bumpStoreVersionInternal();
      const auditEntry = appendAuditInternal({
        action: `GL_PERIOD_${action.toUpperCase()}`,
        actorName,
        summary: `[GL] Chuyển trạng thái kỳ ${periodKey}: ${prevRec.status} → ${nextStatus}${snapshot ? ` (chốt bản v${snapshot.version})` : ""}${reason ? ` — ${reason}` : ""}`
      });
      return {
        ok: true,
        periodState: nextRec,
        snapshot,
        reconciliation: recon,
        enterpriseGlState: saved,
        auditEntry,
        storeVersion
      };
    });
  }

  function dayClose(dayRaw, expected = null, opts = {}) {
    return runInTransaction(() => {
      const actorRole = Core.normalizeRole(opts.actorRole || "manager");
      const actorName = Core.sanitizeText(opts.actorName, 60) || "Quản lý";
      if (!Core.hasPermission(actorRole, "reports:management")) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Chỉ Quản lý mới có quyền chốt sổ quỹ cuối ngày." };
      }
      const day = Core.sanitizeText(dayRaw, 10);
      if (!Core.isValidISODate(day) || day > Core.getVietnamTodayISO()) {
        return { ok: false, status: 400, code: "INVALID_DAY", error: "Ngày nghiệp vụ không hợp lệ." };
      }

      const savedRow = stmtGetDailyClose.get(day);
      if (savedRow) {
        return {
          ok: true,
          closed: true,
          report: JSON.parse(savedRow.report),
          closedBy: savedRow.closed_by,
          closedAt: savedRow.closed_at
        };
      }

      const fin = readFinanceStateInternal();
      const txsAll = Array.isArray(fin.transactions) ? fin.transactions : [];
      const shiftsAll = Array.isArray(fin.cashShifts) ? fin.cashShifts : [];
      const openingsAll = Array.isArray(fin.openingBalances) ? fin.openingBalances : [];
      const checksAll = Array.isArray(fin.reconciliationChecks) ? fin.reconciliationChecks : [];

      const openShifts = shiftsAll.filter((s) => (
        s && s.shiftDate <= day && (!["confirmed", "resolved"].includes(s.status) || s.discrepancyStatus === "pending_review")
      )).length;

      const pendingLegacy = txsAll.filter((t) => {
        if (!t || t.status === "voided" || t.txType !== "legacy_payment") return false;
        if (["reconciled", "reconciled_in_opening"].includes(t.legacyStatus || "")) return false;
        const dt = t.receivedDate || String(t.recordedAt || "").slice(0, 10) || day;
        return dt <= day;
      }).length;

      const txs = txsAll
        .filter((t) => (
          t && t.receivedDate === day && t.status !== "voided"
          && (t.txType !== "legacy_payment" || t.legacyStatus === "reconciled")
        ))
        .sort((a, b) => String(a.id || "").localeCompare(String(b.id || "")));

      const funds = [];
      let fundBlockers = 0;
      for (const fund of ["cash_frontdesk", "bank_main", "bank_reception"]) {
        const opening = openingsAll
          .filter((o) => o && o.fundId === fund && (o.asOfDate || o.effectiveDate || "") <= day)
          .sort((a, b) => String(b.asOfDate || b.effectiveDate || "").localeCompare(String(a.asOfDate || a.effectiveDate || "")))[0] || null;
        const chk = checksAll
          .filter((c) => c && c.fundId === fund && c.asOfDate === day)
          .sort((a, b) => String(b.checkedAt || "").localeCompare(String(a.checkedAt || "")))[0] || null;
        const openDate = opening ? (opening.asOfDate || opening.effectiveDate || "0001-01-01") : "0001-01-01";
        let movement = 0;
        for (const t of txsAll) {
          if (!t || t.status === "voided" || !t.receivedDate) continue;
          if (t.receivedDate < openDate || t.receivedDate > day) continue;
          const amt = t.txType === "balance_adjustment" ? Core.parseSignedVND(t.amount) : Core.parseVND(t.amount);
          if (t.txType === "fund_transfer") {
            if (t.fromFundId === fund) movement -= amt;
            if (t.toFundId === fund) movement += amt;
          } else if (t.fundId === fund) {
            if (t.txType === "customer_payment" || t.txType === "balance_adjustment") movement += amt;
            else if (t.txType === "legacy_payment" && t.legacyStatus === "reconciled") movement += amt;
            else if (t.txType === "customer_refund" || t.txType === "supplier_payment") movement -= amt;
          }
        }
        const balance = Core.roundVND((opening ? Core.parseSignedVND(opening.amount) : 0) + movement);
        const actual = chk ? Core.parseSignedVND(chk.actualBalance) : null;
        const difference = actual !== null ? Core.roundVND(actual - balance) : null;
        const active = txs.some((t) => t.fundId === fund || t.fromFundId === fund || t.toFundId === fund);
        if ((active && !chk) || (difference !== null && difference !== 0)) fundBlockers += 1;
        funds.push({ fund, balance, actual, difference, active });
      }

      const report = {
        day,
        funds,
        openShifts,
        pendingLegacy,
        blockers: fundBlockers + openShifts + pendingLegacy,
        ledgerVersion: fin.ledgerVersion,
        transactions: txs
      };

      if (expected === null || expected === undefined) {
        return { ok: true, closed: false, report };
      }
      if (JSON.stringify(report) !== JSON.stringify(expected)) {
        return { ok: false, status: 409, code: "STALE_REPORT", error: "Dữ liệu vừa thay đổi. Hãy tải lại để kiểm tra." };
      }
      if (report.blockers > 0) {
        return { ok: false, status: 400, code: "BLOCKERS_PENDING", error: "Còn ca, số dư hoặc chứng từ chưa đối chiếu." };
      }

      const closedAt = new Date().toISOString();
      stmtInsertDailyClose.run(day, closedAt, actorName, JSON.stringify(report));
      const storeVersion = bumpStoreVersionInternal();
      appendAuditInternal({
        action: "DAY_CLOSE",
        actorName,
        summary: `Chốt sổ quỹ ngày ${day} (${txs.length} chứng từ, 0 mục tồn đọng).`
      });
      return { ok: true, closed: true, report, closedBy: actorName, closedAt, storeVersion };
    });
  }

  function runHealthCheck() {
    const bookings = readBookingsInternal();
    const consistency = Core.auditBookingConsistency(bookings);
    const auditLogCount = stmtGetAudit.all(MAX_AUDIT_ENTRIES).length;
    const autoBackupCount = stmtGetAutoBackups.all(maxAutoBackups).length;
    return {
      ok: consistency.ok,
      backend: "sqlite",
      storageReadable: true,
      storageWritable: true,
      storageCorrupted: false,
      consistencyErrors: consistency.errors,
      bookingCount: bookings.length,
      storeVersion: getStoreVersionInternal(),
      hasRollbackBackup: Boolean(stmtGetRollback.get()),
      autoBackupCount,
      auditLogCount,
      checkedAt: new Date().toISOString()
    };
  }

  function getMeta(key) {
    const row = stmtGetMeta.get(String(key));
    return row ? row.value : null;
  }

  function setMeta(key, value) {
    stmtSetMeta.run(String(key), String(value));
  }

  function close() {
    try { db.close(); } catch {}
  }

  initialize();

  return {
    getState,
    getStateForRole,
    getOperatingCosts,
    saveOperatingCosts,
    getEnterpriseGlState,
    saveEnterpriseGlSetup,
    postGlJournalEntry,
    reverseGlJournalEntry,
    importGlJournal,
    syncPmsToGl,
    transitionGlPeriod,
    dayClose,
    getFinanceState,
    getFinanceStateForRole,
    lookupFinanceByIdempotency,
    recordFinanceTransaction,
    transferBetweenFunds,
    setFundOpeningBalance,
    reconcileFinanceTransaction,
    saveFundReconciliationCheck,
    cancelBookingWithDeposit,
    updateBookingCharges,
    migrateLegacyPayments,
    saveSupplierInvoice,
    deleteSupplierInvoice,
    paySupplierInvoice,
    getCashShiftByIdempotency,
    openCashShift,
    closeCashShift,
    confirmCashShift,
    resolveCashShiftDiscrepancy,
    appendFinanceSyncLog,
    saveBooking,
    deleteBooking,
    checkoutBooking,
    getDepositHolds,
    saveDepositHold,
    deleteDepositHold,
    promoteDepositHold,
    listStaffAccounts,
    findStaffAccountByLogin,
    getStaffAccountById,
    createStaffAccount,
    updateStaffAccount,
    deleteStaffAccount,
    saveMediaPhoto,
    getMediaPhoto,
    listHousekeepingTasks,
    createHousekeepingTask,
    startHousekeepingTask,
    completeHousekeepingTask,
    listMaintenanceIssues,
    createMaintenanceIssue,
    updateMaintenanceIssue,
    inspectImportPreview,
    exportUnifiedBackup,
    restoreFromImport,
    rollbackLastChange,
    restoreFromAutoBackup,
    resetToSample,
    runHealthCheck,
    getMeta,
    setMeta,
    close
  };
}

module.exports = { createSqliteStore };
