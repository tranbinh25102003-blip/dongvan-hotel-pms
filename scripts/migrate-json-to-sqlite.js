#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const Core = require("../pms-core.js");
const { createSqliteStore } = require("../server/db.js");

function parseArgs(argv) {
  const opts = {
    input: null,
    db: path.resolve(__dirname, "..", "data", "hotel-pms.sqlite"),
    dryRun: false,
    force: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if ((a === "--input" || a === "-i") && argv[i + 1]) opts.input = path.resolve(argv[++i]);
    else if ((a === "--db" || a === "-d") && argv[i + 1]) opts.db = path.resolve(argv[++i]);
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--force") opts.force = true;
  }
  return opts;
}

function summarizeLedger(bookings) {
  let regularCount = 0;
  let dormBookingCount = 0;
  let dormTotalSlots = 0;
  let totalAmount = 0;
  let paidAmount = 0;
  let remainingAmount = 0;

  for (const b of bookings || []) {
    const t = Core.parseVND(b.totalAmount);
    const p = Core.parseVND(b.paidAmount);
    const r = Core.getRemaining(b);
    totalAmount += t;
    paidAmount += p;
    remainingAmount += r;
    if (b.roomId === "DORM") {
      dormBookingCount += 1;
      dormTotalSlots += Array.isArray(b.slots) ? b.slots.length : 0;
    } else {
      regularCount += 1;
    }
  }

  return {
    bookingCount: (bookings || []).length,
    regularCount,
    dormBookingCount,
    dormTotalSlots,
    totalAmount,
    paidAmount,
    remainingAmount
  };
}

function summariesMatch(a, b) {
  return (
    a.bookingCount === b.bookingCount &&
    a.regularCount === b.regularCount &&
    a.dormBookingCount === b.dormBookingCount &&
    a.dormTotalSlots === b.dormTotalSlots &&
    a.totalAmount === b.totalAmount &&
    a.paidAmount === b.paidAmount &&
    a.remainingAmount === b.remainingAmount
  );
}

function migrateJsonToSqlite({ inputPath, dbPath, dryRun = false, force = false }) {
  if (!inputPath || !fs.existsSync(inputPath)) {
    return { ok: false, code: "INPUT_NOT_FOUND", error: `Không tìm thấy file JSON nguồn: ${inputPath || "(chưa chỉ định)"}` };
  }

  const rawText = fs.readFileSync(inputPath, "utf8");
  const validated = Core.validateAndSanitizeImport(rawText);
  if (!validated.ok) {
    return { ok: false, code: "INVALID_INPUT", error: validated.error, details: validated.details };
  }

  Core.normalizeDormSlots(validated.bookings);
  const audit = Core.auditBookingConsistency(validated.bookings);
  if (!audit.ok) {
    return { ok: false, code: "AUDIT_FAILED", error: audit.errors.join("; ") };
  }

  const sourceSummary = summarizeLedger(validated.bookings);
  const dbExists = fs.existsSync(dbPath);
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      bookingCount: validated.bookings.length,
      reconciliation: { source: sourceSummary, target: null, exactMatch: true },
      dbExists,
      backupCreated: null,
      message: `Dry-run hợp lệ: ${sourceSummary.bookingCount} đơn (${sourceSummary.regularCount} phòng + ${sourceSummary.dormBookingCount} đơn Dorm / ${sourceSummary.dormTotalSlots} slot), tổng ${Core.formatVND(sourceSummary.totalAmount)}, đã thu ${Core.formatVND(sourceSummary.paidAmount)}, còn nợ ${Core.formatVND(sourceSummary.remainingAmount)}.`
    };
  }

  // Backup existing SQLite database file before touching it
  let backupCreated = null;
  if (dbExists) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    backupCreated = `${dbPath}.bak-${stamp}`;
    fs.copyFileSync(dbPath, backupCreated);
  }

  const store = createSqliteStore(dbPath, { seedOnEmpty: false });
  try {
    const current = store.getState();
    const sameCount = current.bookings.length === validated.bookings.length;
    const sameContent = sameCount && current.bookings.every((cur) => {
      const inc = validated.bookings.find((x) => x.id === cur.id);
      return inc &&
        inc.roomId === cur.roomId &&
        inc.checkin === cur.checkin &&
        inc.checkout === cur.checkout &&
        inc.guestName === cur.guestName &&
        Number(inc.totalAmount) === Number(cur.totalAmount) &&
        Number(inc.paidAmount) === Number(cur.paidAmount) &&
        JSON.stringify(inc.slots || []) === JSON.stringify(cur.slots || []);
    });

    if (sameContent && !force) {
      const targetSummary = summarizeLedger(current.bookings);
      return {
        ok: true,
        skippedIdempotent: true,
        bookingCount: current.bookings.length,
        reconciliation: { source: sourceSummary, target: targetSummary, exactMatch: summariesMatch(sourceSummary, targetSummary) },
        backupCreated,
        message: `Dữ liệu trong SQLite đã khớp 100% (${current.bookings.length} đơn) — bỏ qua ghi trùng (idempotent).`
      };
    }

    if (current.bookings.length > 0 && !force) {
      return {
        ok: false,
        code: "TARGET_NOT_EMPTY",
        backupCreated,
        error: `Cơ sở dữ liệu đích đang có ${current.bookings.length} đơn. Dùng --force nếu bạn chắc chắn muốn thay thế (đã chụp backup tại ${backupCreated || "rollback table"}).`
      };
    }

    const res = store.restoreFromImport(validated.bookings);
    if (!res.ok) {
      return { ok: false, code: res.code, error: res.error, backupCreated };
    }

    const health = store.runHealthCheck();
    if (!health.ok) {
      return { ok: false, code: "POST_MIGRATION_HEALTH_FAILED", error: health.consistencyErrors.join("; "), backupCreated };
    }

    const targetSummary = summarizeLedger(res.bookings);
    if (!summariesMatch(sourceSummary, targetSummary)) {
      return {
        ok: false,
        code: "RECONCILIATION_MISMATCH",
        reconciliation: { source: sourceSummary, target: targetSummary, exactMatch: false },
        backupCreated,
        error: "Đối chiếu sau chuyển đổi không khớp 100% giữa file nguồn và SQLite."
      };
    }

    return {
      ok: true,
      migrated: true,
      bookingCount: res.bookings.length,
      storeVersion: res.storeVersion,
      reconciliation: { source: sourceSummary, target: targetSummary, exactMatch: true },
      backupCreated,
      message: `Chuyển đổi & đối chiếu khớp 100%: ${targetSummary.bookingCount} đơn (${targetSummary.regularCount} phòng + ${targetSummary.dormBookingCount} đơn Dorm / ${targetSummary.dormTotalSlots} slot), tổng ${Core.formatVND(targetSummary.totalAmount)}, đã thu ${Core.formatVND(targetSummary.paidAmount)}, còn nợ ${Core.formatVND(targetSummary.remainingAmount)}.`
    };
  } finally {
    store.close();
  }
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.input) {
    console.error("Cách dùng: node scripts/migrate-json-to-sqlite.js --input <backup.json> [--db <hotel-pms.sqlite>] [--dry-run] [--force]");
    process.exit(1);
  }
  const res = migrateJsonToSqlite({ inputPath: opts.input, dbPath: opts.db, dryRun: opts.dryRun, force: opts.force });
  if (!res.ok) {
    console.error("[MIGRATION FAILED]", res.error);
    process.exit(1);
  }
  console.log("[MIGRATION OK]", res.message);
  if (res.backupCreated) console.log("[BACKUP CREATED]", res.backupCreated);
}

module.exports = { migrateJsonToSqlite, summarizeLedger, summariesMatch };
