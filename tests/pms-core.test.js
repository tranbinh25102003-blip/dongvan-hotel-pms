"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../pms-core.js");

function createMemoryStorage(options = {}) {
  const map = new Map();
  let failWrites = Boolean(options.failWrites);
  let failOnKey = options.failOnKey || null;
  return {
    _map: map,
    setFailWrites(v, key = null) { failWrites = v; failOnKey = key; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) {
      if (failWrites && (!failOnKey || failOnKey === k)) {
        const err = new Error("QuotaExceededError: storage full");
        err.name = "QuotaExceededError";
        throw err;
      }
      map.set(k, String(v));
    },
    removeItem(k) { map.delete(k); }
  };
}

describe("01. Room Inventory & PMS Configuration Invariants", () => {
  it("contains exactly 26 regular guest rooms across 4 floors plus 1 internal 8-slot Dorm", () => {
    const regular = Core.ROOMS.filter((r) => !r.isDorm);
    const dorms = Core.ROOMS.filter((r) => r.isDorm);
    assert.equal(regular.length, 26);
    assert.equal(dorms.length, 1);
    assert.equal(dorms[0].id, "DORM");
    assert.equal(dorms[0].capacity, 8);
    assert.equal(Core.DORM_SLOTS.length, 8);

    // Floor 2 exact requirement: 2 Twins Mountain (202, 206) + 1 Twins Valley (203)
    const f2Twins = regular.filter((r) => r.floor === 2 && r.type === "Twins");
    assert.equal(f2Twins.filter((r) => r.view === "View núi").length, 2);
    assert.equal(f2Twins.filter((r) => r.view === "View thung lũng").length, 1);
  });

  it("sample bookings pass full consistency audit with zero conflicts", () => {
    const sample = Core.createSampleBookings("2026-11-21");
    const audit = Core.auditBookingConsistency(sample);
    assert.equal(audit.ok, true, audit.errors.join("; "));
  });
});

describe("02. Strict Date Validation, Leap Years & Midnight Boundary", () => {
  it("rejects impossible calendar dates like Feb 30 and non-ISO strings", () => {
    assert.equal(Core.isValidISODate("2026-02-30"), false);
    assert.equal(Core.isValidISODate("2026-02-29"), false); // 2026 not leap year
    assert.equal(Core.isValidISODate("2028-02-29"), true);  // 2028 leap year
    assert.equal(Core.isValidISODate("2026-13-01"), false);
    assert.equal(Core.isValidISODate("21/11/2026"), false);
    assert.equal(Core.isValidISODate(null), false);
    assert.equal(Core.formatDateVN(undefined), "—");
  });

  it("handles date arithmetic accurately across month, year, and midnight rollovers", () => {
    assert.equal(Core.addDaysISO("2026-11-30", 1), "2026-12-01");
    assert.equal(Core.addDaysISO("2026-12-31", 1), "2027-01-01");
    assert.equal(Core.diffNights("2026-11-30", "2026-12-03"), 3);

    // Midnight rollover simulation (23:59 -> 00:01 local)
    const beforeMidnight = new Date(2026, 10, 21, 23, 59, 59);
    const afterMidnight = new Date(2026, 10, 22, 0, 0, 1);
    assert.equal(Core.getTodayISO(beforeMidnight), "2026-11-21");
    assert.equal(Core.getTodayISO(afterMidnight), "2026-11-22");
  });

  it("rejects invalid check-in/check-out ranges (same day, reversed, > 365 nights)", () => {
    const storage = createMemoryStorage();
    const store = Core.createBookingStore(storage, { seedOnEmpty: false });
    store.load();

    const sameDay = store.saveBooking({ roomId: "101", checkin: "2026-11-21", checkout: "2026-11-21", guestName: "A" });
    assert.equal(sameDay.ok, false);

    const reversed = store.saveBooking({ roomId: "101", checkin: "2026-11-25", checkout: "2026-11-21", guestName: "A" });
    assert.equal(reversed.ok, false);

    const tooLong = store.saveBooking({ roomId: "101", checkin: "2026-01-01", checkout: "2027-06-01", guestName: "A" });
    assert.equal(tooLong.ok, false);
  });
});

describe("03. Concurrency Simulations (2 Receptionists / 2 Tabs)", () => {
  it("Scenario 1: Two receptionists simultaneously book the same room -> blocks double booking", () => {
    const sharedStorage = createMemoryStorage();
    const tabA = Core.createBookingStore(sharedStorage, { seedOnEmpty: false });
    const tabB = Core.createBookingStore(sharedStorage, { seedOnEmpty: false });
    tabA.load();
    tabB.load();

    const resA = tabA.saveBooking({
      roomId: "101", checkin: "2026-11-21", checkout: "2026-11-23",
      channelKey: "booking", sourceName: "Booking.com", guestName: "Khách A",
      totalAmount: 2000000, paidAmount: 1000000
    });
    assert.equal(resA.ok, true);

    // Tab B still had stale empty in-memory cache; saveBooking must re-read sharedStorage and block!
    const resB = tabB.saveBooking({
      roomId: "101", checkin: "2026-11-22", checkout: "2026-11-24",
      channelKey: "agoda", sourceName: "Agoda", guestName: "Khách B",
      totalAmount: 2000000, paidAmount: 2000000
    });
    assert.equal(resB.ok, false);
    assert.equal(resB.code, "CONFLICT_OVERBOOKING");
    assert.equal(Core.auditBookingConsistency(tabA.refreshLatest()).ok, true);
  });

  it("Scenario 2: Two requests concurrently edit the same booking -> optimistic lock rejects stale overwrite", () => {
    const sharedStorage = createMemoryStorage();
    const tabA = Core.createBookingStore(sharedStorage, { seedOnEmpty: false });
    const tabB = Core.createBookingStore(sharedStorage, { seedOnEmpty: false });
    tabA.load();
    tabB.load();

    const created = tabA.saveBooking({
      roomId: "202", checkin: "2026-11-21", checkout: "2026-11-23",
      channelKey: "zalo", sourceName: "Zalo", guestName: "Khách Gốc",
      totalAmount: 2000000, paidAmount: 500000
    });
    assert.equal(created.ok, true);
    const origId = created.booking.id;
    const origRev = created.booking.revision; // 1

    // Tab A settles payment first -> revision becomes 2
    const editA = tabA.saveBooking({
      ...created.booking, paidAmount: 2000000
    }, { expectedRevision: origRev });
    assert.equal(editA.ok, true);
    assert.equal(editA.booking.revision, 2);

    // Tab B tries to save stale edit using old revision 1 -> must fail with CONFLICT_STALE_EDIT
    const editB = tabB.saveBooking({
      ...created.booking, notes: "Ghi chú cũ từ Tab B", paidAmount: 500000
    }, { expectedRevision: origRev });
    assert.equal(editB.ok, false);
    assert.equal(editB.code, "CONFLICT_STALE_EDIT");

    // Verify Tab A's 2,000,000 payment was NOT overwritten
    const latest = tabA.refreshLatest().find((b) => b.id === origId);
    assert.equal(latest.paidAmount, 2000000);
  });

  it("Scenario 3: Concurrent Dorm slot bookings block overlapping slots while allowing free slots", () => {
    const sharedStorage = createMemoryStorage();
    const tabA = Core.createBookingStore(sharedStorage, { seedOnEmpty: false });
    const tabB = Core.createBookingStore(sharedStorage, { seedOnEmpty: false });
    tabA.load();
    tabB.load();

    const r1 = tabA.saveBooking({
      roomId: "DORM", checkin: "2026-11-21", checkout: "2026-11-23",
      slots: [1, 2], channelKey: "tour", sourceName: "Tour A", guestName: "HDV A"
    });
    assert.equal(r1.ok, true);

    // Overlapping slot 2 must fail
    const r2 = tabB.saveBooking({
      roomId: "DORM", checkin: "2026-11-22", checkout: "2026-11-24",
      slots: [2, 3], channelKey: "tour", sourceName: "Tour B", guestName: "HDV B"
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.code, "CONFLICT_OVERBOOKING");

    // Non-overlapping slot 3 must succeed
    const r3 = tabB.saveBooking({
      roomId: "DORM", checkin: "2026-11-22", checkout: "2026-11-24",
      slots: [3], channelKey: "tour", sourceName: "Tour B", guestName: "HDV B"
    });
    assert.equal(r3.ok, true);
  });

  it("Scenario 9: Simultaneous check-in/check-out (back-to-back same day) is allowed cleanly", () => {
    const storage = createMemoryStorage();
    const store = Core.createBookingStore(storage, { seedOnEmpty: false });
    store.load();

    const first = store.saveBooking({
      roomId: "301", checkin: "2026-11-20", checkout: "2026-11-22", guestName: "Khách Trả Phòng 22"
    });
    assert.equal(first.ok, true);

    // Next guest checks in on exact check-out day 22/11 -> must be ALLOWED (zero overlap!)
    const second = store.saveBooking({
      roomId: "301", checkin: "2026-11-22", checkout: "2026-11-24", guestName: "Khách Nhận Phòng 22"
    });
    assert.equal(second.ok, true);
    assert.equal(Core.auditBookingConsistency(store.getBookings()).ok, true);
  });
});

describe("04. Payment Integrity, Idempotency & Cross-Month Revenue Accuracy", () => {
  it("prevents duplicate booking creation on double-submit with same idempotencyKey", () => {
    const storage = createMemoryStorage();
    const store = Core.createBookingStore(storage, { seedOnEmpty: false });
    store.load();

    const payload = {
      roomId: "401", checkin: "2026-11-21", checkout: "2026-11-23",
      channelKey: "walkin", sourceName: "Khách lẻ", guestName: "Lê Văn C",
      totalAmount: 1800000, paidAmount: 1800000
    };

    const first = store.saveBooking(payload, { idempotencyKey: "req_12345" });
    const duplicate = store.saveBooking(payload, { idempotencyKey: "req_12345" });

    assert.equal(first.ok, true);
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.idempotentHit, true);
    assert.equal(store.getBookings().length, 1);
  });

  it("blocks overpayment (paidAmount > totalAmount) and paid > 0 when total = 0", () => {
    const storage = createMemoryStorage();
    const store = Core.createBookingStore(storage, { seedOnEmpty: false });
    store.load();

    const over = store.saveBooking({
      roomId: "107", checkin: "2026-11-21", checkout: "2026-11-22",
      guestName: "Test Overpay", totalAmount: 1000000, paidAmount: 10000000
    });
    assert.equal(over.ok, false);
    assert.equal(over.code, "VALIDATION_ERROR");

    const zeroTotal = store.saveBooking({
      roomId: "107", checkin: "2026-11-21", checkout: "2026-11-22",
      guestName: "Test Zero", totalAmount: 0, paidAmount: 500000
    });
    assert.equal(zeroTotal.ok, false);
  });

  it("does NOT double-count revenue for stays spanning across two months", () => {
    const bookings = [{
      id: "cross_1", roomId: "101", checkin: "2026-11-30", checkout: "2026-12-03",
      totalAmount: 3000000, paidAmount: 2000000
    }];
    const nov = Core.computeMonthlyFinancials(bookings, 2026, 10); // Nov (0-indexed 10)
    const dec = Core.computeMonthlyFinancials(bookings, 2026, 11); // Dec (0-indexed 11)
    assert.equal(nov.totalRevenue, 3000000);
    assert.equal(nov.totalPaid, 2000000);
    assert.equal(nov.totalDebt, 1000000);
    assert.equal(dec.totalRevenue, 0);
    assert.equal(dec.totalPaid, 0);
    assert.equal(dec.totalDebt, 0);
  });
});

describe("05. Failure Recovery, Interrupted Writes & Rollback", () => {
  it("preserves existing data cleanly if storage throws QuotaExceededError mid-save", () => {
    const storage = createMemoryStorage();
    const store = Core.createBookingStore(storage, { seedOnEmpty: false });
    store.load();

    const ok1 = store.saveBooking({
      roomId: "101", checkin: "2026-11-21", checkout: "2026-11-22", guestName: "Safe Guest"
    });
    assert.equal(ok1.ok, true);

    storage.setFailWrites(true);
    const failed = store.saveBooking({
      roomId: "102", checkin: "2026-11-21", checkout: "2026-11-22", guestName: "Lost Write"
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "STORAGE_WRITE_FAILED");

    storage.setFailWrites(false);
    assert.equal(store.refreshLatest().length, 1);
    assert.equal(store.refreshLatest()[0].guestName, "Safe Guest");
  });

  it("auto-recovers from rollback backup when primary localStorage JSON is corrupted", () => {
    const storage = createMemoryStorage();
    const store = Core.createBookingStore(storage, { seedOnEmpty: false });
    store.load();

    store.saveBooking({ roomId: "101", checkin: "2026-11-21", checkout: "2026-11-22", guestName: "Guest 1" });
    store.saveBooking({ roomId: "102", checkin: "2026-11-21", checkout: "2026-11-22", guestName: "Guest 2" });

    // Corrupt primary storage key
    storage._map.set(Core.STORAGE_KEY, "{broken json!!!");

    const store2 = Core.createBookingStore(storage, { seedOnEmpty: false });
    const loaded = store2.load();
    assert.equal(loaded.ok, true);
    assert.equal(loaded.recoveredFromBackup, true);
    assert.equal(loaded.bookings.length, 1);
  });

  it("supports explicit rollback after accidental deletion", () => {
    const storage = createMemoryStorage();
    const store = Core.createBookingStore(storage, { seedOnEmpty: false });
    store.load();

    const created = store.saveBooking({ roomId: "205", checkin: "2026-11-21", checkout: "2026-11-23", guestName: "VIP Guest" });
    assert.equal(store.getBookings().length, 1);

    const del = store.deleteBooking(created.booking.id);
    assert.equal(del.ok, true);
    assert.equal(store.getBookings().length, 0);

    const rb = store.rollbackLastChange();
    assert.equal(rb.ok, true);
    assert.equal(rb.bookings.length, 1);
    assert.equal(rb.bookings[0].guestName, "VIP Guest");
  });
});

describe("06. Security (XSS, CSV Formula Injection, Prototype Pollution & Import Validation)", () => {
  it("escapes XSS payloads in HTML output", () => {
    const payload = `<img src=x onerror="alert('xss')"> & "quotes"`;
    const escaped = Core.escapeHtml(payload);
    assert.equal(escaped.includes("<img"), false);
    assert.equal(escaped.includes("&lt;img"), true);
    assert.equal(escaped.includes("&quot;quotes&quot;"), true);
  });

  it("neutralizes Excel/Sheets CSV Formula Injection (=, +, -, @)", () => {
    assert.equal(Core.sanitizeCsvCell("=CMD|' /C calc'!A0"), `"'=CMD|' /C calc'!A0"`);
    assert.equal(Core.sanitizeCsvCell("+84 934 556 771"), `"'+84 934 556 771"`);
    assert.equal(Core.sanitizeCsvCell("-100+200"), `"'-100+200"`);
    assert.equal(Core.sanitizeCsvCell("@SUM(A1:A5)"), `"'@SUM(A1:A5)"`);
    assert.equal(Core.sanitizeCsvCell("Nguyễn Văn An"), `"Nguyễn Văn An"`);
  });

  it("rejects corrupted/overlapping JSON imports without modifying existing live data", () => {
    const storage = createMemoryStorage();
    const store = Core.createBookingStore(storage, { seedOnEmpty: false });
    store.load();
    store.saveBooking({ roomId: "101", checkin: "2026-11-21", checkout: "2026-11-22", guestName: "Existing Safe" });

    // Overlapping rooms inside import
    const badOverlap = store.restoreFromImport({
      bookings: [
        { id: "a", roomId: "101", checkin: "2026-11-21", checkout: "2026-11-24", guestName: "X" },
        { id: "b", roomId: "101", checkin: "2026-11-22", checkout: "2026-11-25", guestName: "Y" }
      ]
    });
    assert.equal(badOverlap.ok, false);
    assert.equal(store.getBookings().length, 1);
    assert.equal(store.getBookings()[0].guestName, "Existing Safe");

    // Invalid room ID inside import
    const badRoom = store.restoreFromImport({
      bookings: [{ id: "c", roomId: "999", checkin: "2026-11-21", checkout: "2026-11-22", guestName: "Hack" }]
    });
    assert.equal(badRoom.ok, false);

    // Prototype pollution check
    const rawProto = '{"bookings":[{"id":"p1","roomId":"101","checkin":"2026-11-21","checkout":"2026-11-22","guestName":"Clean","__proto__":{"polluted":true}}]}';
    const protoRes = Core.validateAndSanitizeImport(rawProto);
    assert.equal(protoRes.ok, true);
    assert.equal(({}).polluted, undefined);
  });

  it("enforces room-type invariants (blocks mergeBed on non-Twins, clamps guestCount & extraBed)", () => {
    const res = Core.sanitizeBookingRecord({
      roomId: "101", // Double, NOT Twins
      checkin: "2026-11-21",
      checkout: "2026-11-22",
      guestName: "Test",
      mergeBed: true,
      extraBed: 99,
      guestCount: 999
    });
    assert.equal(res.ok, true);
    assert.equal(res.record.mergeBed, false);
    assert.equal(res.record.extraBed, 2);
    assert.equal(res.record.guestCount, 12);
  });

  it("Regression P0-04: legacy Dorm overflow does NOT silently overwrite Slot 1", () => {
    const legacyList = [];
    for (let i = 1; i <= 9; i++) {
      legacyList.push({
        id: `d_${i}`, roomId: "DORM", checkin: "2026-11-21", checkout: "2026-11-22",
        guestName: `Driver ${i}`, dormBeds: 1
      });
    }
    const warnings = Core.normalizeDormSlots(legacyList);
    assert.ok(warnings.length > 0, "Expected overflow warning for 9th Dorm booking");
    assert.deepEqual(legacyList[8].slots, [], "9th booking must not overwrite Slot 1");
  });
});

describe("07. Performance Benchmark (1,000 Bookings)", () => {
  it("audits, checks conflicts, computes financials & exports CSV for 1,000 bookings in < 250ms", () => {
    const regularRooms = Core.ROOMS.filter((r) => !r.isDorm);
    const bulk = [];
    for (let i = 0; i < 1000; i++) {
      const room = regularRooms[i % regularRooms.length];
      const dayOffset = Math.floor(i / regularRooms.length) * 2;
      const ci = Core.addDaysISO("2026-01-01", dayOffset);
      const co = Core.addDaysISO(ci, 1);
      bulk.push({
        id: `perf_${i}`, roomId: room.id, checkin: ci, checkout: co,
        channelKey: "booking", sourceName: "Booking.com", guestName: `Guest ${i}`,
        phone: "0912345678", guestCount: 2, totalAmount: 1000000, paidAmount: 500000
      });
    }

    const t0 = performance.now();
    const audit = Core.auditBookingConsistency(bulk);
    const fin = Core.computeMonthlyFinancials(bulk, 2026, 0);
    const csv = Core.generateCsvContent(bulk);
    const elapsedMs = performance.now() - t0;

    assert.equal(audit.ok, true);
    assert.ok(fin.bookingCount > 0);
    assert.ok(csv.length > 5000);
    assert.ok(elapsedMs < 250, `Expected < 250ms, got ${elapsedMs.toFixed(1)}ms`);
  });
});

describe("08. Codex P0 Regression Suite (Cross-Tab Lost Updates & Storage Fail-Closed)", () => {
  it("Codex P0-1a: interleaved concurrent bookings for 2 different rooms preserve BOTH bookings via CAS retry", () => {
    const shared = new Map();
    const baseStorage = {
      getItem: (k) => (shared.has(k) ? shared.get(k) : null),
      setItem: (k, v) => { shared.set(k, String(v)); },
      removeItem: (k) => { shared.delete(k); }
    };

    const tabB = Core.createBookingStore(baseStorage, { seedOnEmpty: false });
    tabB.load();

    // Simulate Tab B completing a write to Room 102 RIGHT AFTER Tab A reads storage (during Tab A's backup write)
    let injected = false;
    const racingStorageForTabA = {
      getItem: (k) => baseStorage.getItem(k),
      setItem: (k, v) => {
        baseStorage.setItem(k, v);
        if (!injected && k === Core.BACKUP_KEY) {
          injected = true;
          const resB = tabB.saveBooking({
            roomId: "102", checkin: "2026-12-01", checkout: "2026-12-02",
            channelKey: "agoda", sourceName: "Agoda", guestName: "Tab B Guest",
            totalAmount: 900000, paidAmount: 900000
          });
          assert.equal(resB.ok, true, "Tab B save must succeed");
        }
      },
      removeItem: (k) => baseStorage.removeItem(k)
    };

    const tabA = Core.createBookingStore(racingStorageForTabA, { seedOnEmpty: false });
    tabA.load();

    const resA = tabA.saveBooking({
      roomId: "101", checkin: "2026-12-01", checkout: "2026-12-02",
      channelKey: "booking", sourceName: "Booking.com", guestName: "Tab A Guest",
      totalAmount: 1000000, paidAmount: 500000
    });

    assert.equal(resA.ok, true, "Tab A must retry cleanly and succeed");
    assert.equal(injected, true, "Race injection must have executed");

    const finalLedger = JSON.parse(shared.get(Core.STORAGE_KEY));
    assert.equal(finalLedger.length, 2, "Final ledger MUST preserve BOTH Tab A and Tab B bookings");
    const rooms = finalLedger.map((b) => b.roomId).sort();
    assert.deepEqual(rooms, ["101", "102"]);
  });

  it("Codex P0-1b: never falsely reports ok:true if post-write read-back shows booking was clobbered", () => {
    const shared = new Map();
    const clobberingStorage = {
      getItem: (k) => (shared.has(k) ? shared.get(k) : null),
      setItem: (k, v) => {
        if (k === Core.STORAGE_KEY) {
          // Simulate another tab immediately overwriting with a completely different ledger
          shared.set(k, JSON.stringify([{
            id: "other_tab_bk", roomId: "207", checkin: "2026-12-05", checkout: "2026-12-06",
            channelKey: "zalo", sourceName: "Zalo", guestName: "Clobbering Tab",
            totalAmount: 700000, paidAmount: 0, paymentStatus: "unpaid", revision: 1
          }]));
          return;
        }
        shared.set(k, String(v));
      },
      removeItem: (k) => { shared.delete(k); }
    };

    const store = Core.createBookingStore(clobberingStorage, { seedOnEmpty: false, maxRetries: 2 });
    store.load();

    const res = store.saveBooking({
      roomId: "101", checkin: "2026-12-05", checkout: "2026-12-06",
      channelKey: "walkin", sourceName: "Khách lẻ", guestName: "Victim Guest",
      totalAmount: 800000, paidAmount: 0
    });

    assert.equal(res.ok, false, "Must NEVER report ok:true when committed booking was clobbered");
    assert.equal(res.code, "CONFLICT_CONCURRENT_WRITE");
  });

  it("Codex P0-2a: storage read failure before save ABORTS instead of overwriting another tab with stale cache", () => {
    const shared = new Map();
    const baseStorage = {
      getItem: (k) => (shared.has(k) ? shared.get(k) : null),
      setItem: (k, v) => { shared.set(k, String(v)); },
      removeItem: (k) => { shared.delete(k); }
    };

    let failReadsForTabA = false;
    const flakyStorageA = {
      getItem: (k) => {
        if (failReadsForTabA && k === Core.STORAGE_KEY) throw new Error("Simulated transient storage read failure");
        return baseStorage.getItem(k);
      },
      setItem: (k, v) => baseStorage.setItem(k, v),
      removeItem: (k) => baseStorage.removeItem(k)
    };

    const tabA = Core.createBookingStore(flakyStorageA, { seedOnEmpty: false });
    const tabB = Core.createBookingStore(baseStorage, { seedOnEmpty: false });
    tabA.load();
    tabB.load();

    assert.equal(tabA.saveBooking({
      roomId: "101", checkin: "2026-12-10", checkout: "2026-12-11",
      guestName: "Initial Guest", totalAmount: 800000, paidAmount: 0
    }).ok, true);

    // Tab B adds Room 102
    assert.equal(tabB.saveBooking({
      roomId: "102", checkin: "2026-12-10", checkout: "2026-12-11",
      guestName: "Tab B New Guest", totalAmount: 900000, paidAmount: 900000
    }).ok, true);

    // Now Tab A experiences a storage read error when attempting to save Room 104
    failReadsForTabA = true;
    const resA = tabA.saveBooking({
      roomId: "104", checkin: "2026-12-10", checkout: "2026-12-11",
      guestName: "Stale Write Attempt", totalAmount: 850000, paidAmount: 0
    });

    assert.equal(resA.ok, false, "Write MUST abort when latest storage cannot be read");
    assert.equal(resA.code, "STORAGE_READ_FAILED");

    // Verify Tab B's booking was NOT overwritten by Tab A's stale cache
    const persisted = JSON.parse(shared.get(Core.STORAGE_KEY));
    assert.equal(persisted.length, 2);
    assert.ok(persisted.some((b) => b.roomId === "102" && b.guestName === "Tab B New Guest"));
  });

  it("Codex P0-2b: when BOTH primary and backup are corrupted, load() fails closed WITHOUT seeding sample data", () => {
    const shared = new Map();
    const corruptPrimary = "{BROKEN_PRIMARY_JSON_WITH_REAL_HOTEL_DATA";
    const corruptBackup = "{BROKEN_BACKUP_JSON";
    shared.set(Core.STORAGE_KEY, corruptPrimary);
    shared.set(Core.BACKUP_KEY, corruptBackup);

    const storage = {
      getItem: (k) => (shared.has(k) ? shared.get(k) : null),
      setItem: (k, v) => { shared.set(k, String(v)); },
      removeItem: (k) => { shared.delete(k); }
    };

    const store = Core.createBookingStore(storage, { seedOnEmpty: true });
    const loadRes = store.load();

    assert.equal(loadRes.ok, false, "load() MUST NOT report ok:true when both primary and backup are corrupted");
    assert.equal(loadRes.code, "STORAGE_CORRUPTED");
    assert.equal(loadRes.corrupted, true);
    assert.equal(loadRes.bookings.length, 0, "Must NOT silently seed sample bookings");
    assert.equal(shared.get(Core.STORAGE_KEY), corruptPrimary, "Original corrupted primary data MUST remain untouched for recovery");

    // Normal writes must stay blocked while corrupted
    const writeRes = store.saveBooking({
      roomId: "101", checkin: "2026-12-15", checkout: "2026-12-16",
      guestName: "Blocked Guest", totalAmount: 800000, paidAmount: 0
    });
    assert.equal(writeRes.ok, false);
    assert.equal(writeRes.code, "STORAGE_CORRUPTED");

    // Health check must report unhealthy
    const health = store.runHealthCheck();
    assert.equal(health.ok, false);
    assert.equal(health.storageCorrupted, true);

    // Explicit JSON restore must cleanly recover and quarantine the broken raw string
    const recoverRes = store.restoreFromImport(JSON.stringify([{
      id: "rec_1", roomId: "101", checkin: "2026-12-15", checkout: "2026-12-16",
      guestName: "Recovered Guest", totalAmount: 800000, paidAmount: 800000
    }]));
    assert.equal(recoverRes.ok, true);
    assert.equal(recoverRes.bookings.length, 1);
    assert.ok(shared.has(Core.QUARANTINE_KEY), "Corrupted raw payload should be quarantined before manual restore");
  });

  it("supports confirmedBy field with the 5 hotel staff confirmers in save, import, audit, and CSV export", () => {
    assert.deepEqual([...Core.CONFIRMERS], ["Ngọc", "Tường Vi", "Trần Bình", "Lan Anh", "Trần Minh"]);

    const shared = new Map();
    const store = Core.createBookingStore({
      getItem: (k) => (shared.has(k) ? shared.get(k) : null),
      setItem: (k, v) => { shared.set(k, String(v)); },
      removeItem: (k) => { shared.delete(k); }
    }, { seedOnEmpty: false });
    store.load();

    const saveRes = store.saveBooking({
      roomId: "102", checkin: "2026-12-20", checkout: "2026-12-22",
      channelKey: "booking", sourceName: "Booking.com", guestName: "Nguyễn Văn Minh",
      totalAmount: 1800000, paidAmount: 900000, confirmedBy: "Tường Vi"
    });
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.booking.confirmedBy, "Tường Vi");

    const logs = store.getAuditLogs();
    assert.equal(logs[0].confirmedBy, "Tường Vi");
    assert.ok(logs[0].summary.includes("Tường Vi"));

    const csv = Core.generateCsvContent(saveRes.bookings);
    assert.ok(csv.includes("Người xác nhận"), "CSV header must include Người xác nhận column");
    assert.ok(csv.includes("Tường Vi"), "CSV row must include confirmer name");
  });

  it("auto-backups on every edit, records field-level diffs, restores any snapshot, and exports safe audit CSV", () => {
    const shared = new Map();
    const store = Core.createBookingStore({
      getItem: (k) => (shared.has(k) ? shared.get(k) : null),
      setItem: (k, v) => { shared.set(k, String(v)); },
      removeItem: (k) => { shared.delete(k); }
    }, { seedOnEmpty: false, maxAutoBackups: 5 });
    store.load();

    // 1. Create booking -> creates snapshot #1
    const c1 = store.saveBooking({
      roomId: "101", checkin: "2026-12-24", checkout: "2026-12-25",
      channelKey: "walkin", sourceName: "Khách lẻ", guestName: "Lê Minh",
      totalAmount: 1000000, paidAmount: 300000, confirmedBy: "Ngọc"
    });
    assert.equal(c1.ok, true);
    assert.ok(c1.snapshotId);

    // 2. Update booking -> creates snapshot #2 with detailed before->after diffs
    const u1 = store.saveBooking({
      id: c1.booking.id,
      roomId: "101", checkin: "2026-12-24", checkout: "2026-12-26",
      channelKey: "walkin", sourceName: "Khách lẻ", guestName: "Lê Minh",
      totalAmount: 2000000, paidAmount: 2000000, confirmedBy: "Trần Bình"
    }, { expectedRevision: c1.booking.revision });
    assert.equal(u1.ok, true);
    assert.ok(u1.snapshotId);

    const logs = store.getAuditLogs();
    assert.equal(logs[0].action, "UPDATE");
    assert.ok(Array.isArray(logs[0].changes) && logs[0].changes.length >= 3, "Expected field-level diffs on UPDATE");
    assert.ok(logs[0].changes.some((c) => c.field === "Người xác nhận" && c.before === "Ngọc" && c.after === "Trần Bình"));
    assert.ok(logs[0].changes.some((c) => c.field === "Tổng tiền"));

    // 3. Delete booking -> creates snapshot #3
    const d1 = store.deleteBooking(c1.booking.id, { expectedRevision: u1.booking.revision });
    assert.equal(d1.ok, true);
    assert.equal(store.getBookings().length, 0);
    assert.equal(store.getAutoBackups().length, 3);

    // 4. Restore back to snapshot #1 (right after initial create!)
    const r1 = store.restoreFromAutoBackup(c1.snapshotId);
    assert.equal(r1.ok, true);
    assert.equal(r1.bookings.length, 1);
    assert.equal(r1.bookings[0].confirmedBy, "Ngọc");
    assert.equal(r1.bookings[0].paidAmount, 300000);

    // 5. Export audit CSV safely
    const auditCsv = Core.generateAuditCsvContent(store.getAuditLogs());
    assert.ok(auditCsv.includes("Chi tiết thay đổi"));
    assert.ok(auditCsv.includes("Trần Bình"));
  });

  it("validates, stores, preserves, diffs, exports, and blocks unsafe confirmationPdf attachments", () => {
    const shared = new Map();
    const store = Core.createBookingStore({
      getItem: (k) => (shared.has(k) ? shared.get(k) : null),
      setItem: (k, v) => { shared.set(k, String(v)); },
      removeItem: (k) => { shared.delete(k); }
    }, { seedOnEmpty: false });
    store.load();

    const samplePdfDataUrl = "data:application/pdf;base64," + Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n").toString("base64");

    // 1. Reject non-PDF XSS dataUrl
    const badMime = store.saveBooking({
      roomId: "102", checkin: "2026-12-22", checkout: "2026-12-23",
      guestName: "Bad File", totalAmount: 1000000, paidAmount: 0,
      confirmationPdf: { name: "evil.html", size: 20, dataUrl: "data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4=" }
    });
    assert.equal(badMime.ok, false);

    // 2. Save valid confirmation PDF
    const saved = store.saveBooking({
      roomId: "102", checkin: "2026-12-22", checkout: "2026-12-23",
      guestName: "Khách Có PDF", totalAmount: 1500000, paidAmount: 500000,
      confirmedBy: "Ngọc",
      confirmationPdf: { name: "xac-nhan-P102.pdf", size: 4096, dataUrl: samplePdfDataUrl }
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.booking.confirmationPdf.name, "xac-nhan-P102.pdf");
    assert.equal(saved.booking.confirmationPdf.size, 4096);

    // 3. Partial update omitting confirmationPdf preserves existing attachment
    const updated = store.saveBooking({
      id: saved.booking.id,
      roomId: "102", checkin: "2026-12-22", checkout: "2026-12-23",
      guestName: "Khách Có PDF", totalAmount: 1500000, paidAmount: 1500000,
      confirmedBy: "Ngọc"
    }, { expectedRevision: saved.booking.revision });
    assert.equal(updated.ok, true);
    assert.equal(updated.booking.confirmationPdf.name, "xac-nhan-P102.pdf");

    // 4. CSV includes PDF filename (not raw base64)
    const csv = Core.generateCsvContent(updated.bookings);
    assert.ok(csv.includes("Xác nhận PDF"));
    assert.ok(csv.includes("xac-nhan-P102.pdf"));
    assert.equal(csv.includes("data:application/pdf"), false);

    // 5. Removing PDF logs human-readable diff without raw base64
    const cleared = store.saveBooking({
      id: updated.booking.id,
      roomId: "102", checkin: "2026-12-22", checkout: "2026-12-23",
      guestName: "Khách Có PDF", totalAmount: 1500000, paidAmount: 1500000,
      confirmedBy: "Ngọc",
      confirmationPdf: null
    }, { expectedRevision: updated.booking.revision });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.booking.confirmationPdf, null);
    const pdfDiff = store.getAuditLogs()[0].changes.find((c) => c.field === "Xác nhận PDF");
    assert.ok(pdfDiff);
    assert.ok(pdfDiff.before.includes("xac-nhan-P102.pdf"));
    assert.equal(pdfDiff.after, "(trống)");
  });
});

describe("10. Separated Dorm Top Section, Group Financial Aggregation, Lump-Sum Payment & Copy-Paste", () => {
  it("ROOM_SECTIONS separates Dorm nội bộ as the VERY FIRST section above Floors 1-4 without altering room inventory", () => {
    assert.equal(Core.ROOM_SECTIONS.length, 5);
    assert.equal(Core.ROOM_SECTIONS[0].key, "dorm");
    assert.equal(Core.ROOM_SECTIONS[0].isDorm, true);
    assert.deepEqual(
      Core.ROOM_SECTIONS.slice(1).map((s) => s.floor),
      [1, 2, 3, 4]
    );
    const f1Regular = Core.ROOMS.filter((r) => !r.isDorm && r.floor === 1);
    assert.equal(f1Regular.length, 5, "Floor 1 has 5 guest rooms when Dorm is separated");
    const dormRooms = Core.ROOMS.filter((r) => r.isDorm);
    assert.equal(dormRooms.length, 1);
  });

  it("aggregates multi-room, multi-date, different-floor + Dorm bookings sharing 1 bookingCode (case-insensitive)", () => {
    const bookings = [
      {
        id: "g1", roomId: "201", checkin: "2026-12-01", checkout: "2026-12-03",
        channelKey: "tour", sourceName: "Tour Vietravel", tourName: "Vietravel",
        bookingCode: "vr-doan-99", guestName: "Đoàn A - P201", guestCount: 3,
        totalAmount: 2400000, paidAmount: 0, paymentStatus: "unpaid"
      },
      {
        id: "g2", roomId: "305", checkin: "2026-12-02", checkout: "2026-12-04",
        channelKey: "tour", sourceName: "Tour Vietravel", tourName: "Vietravel",
        bookingCode: "  VR-DOAN-99 ", guestName: "Đoàn A - P305", guestCount: 4,
        totalAmount: 3000000, paidAmount: 500000, paymentStatus: "deposit"
      },
      {
        id: "g3", roomId: "DORM", checkin: "2026-12-01", checkout: "2026-12-04",
        channelKey: "tour", sourceName: "Tour Vietravel", tourName: "Vietravel",
        bookingCode: "VR-DOAN-99", guestName: "Lái xe Đoàn A", slots: [1, 2], guestCount: 2,
        totalAmount: 600000, paidAmount: 0, paymentStatus: "unpaid"
      },
      {
        id: "solo", roomId: "101", checkin: "2026-12-01", checkout: "2026-12-02",
        channelKey: "walkin", sourceName: "Khách lẻ", bookingCode: "SOLO-1",
        guestName: "Khách lẻ", guestCount: 2, totalAmount: 900000, paidAmount: 900000
      }
    ];

    const summary = Core.computeBookingGroupSummary(bookings, "vr-doan-99");
    assert.ok(summary);
    assert.equal(summary.roomCount, 3);
    assert.equal(summary.regularRoomCount, 2);
    assert.equal(summary.dormBookingCount, 1);
    assert.equal(summary.totalNights, 2 + 2 + 3);
    assert.equal(summary.totalGuests, 9);
    assert.equal(summary.totalAmount, 6000000);
    assert.equal(summary.paidAmount, 500000);
    assert.equal(summary.remaining, 5500000);
    assert.equal(summary.earliestCheckin, "2026-12-01");
    assert.equal(summary.latestCheckout, "2026-12-04");
    assert.equal(summary.paymentStatus, "deposit");

    const allGroups = Core.computeAllBookingGroups(bookings, { minRooms: 2 });
    assert.equal(allGroups.length, 1, "Single-room codes must not appear in multi-room groups");
    assert.equal(allGroups[0].normalizedCode, "VR-DOAN-99");
  });

  it("allocateGroupPayment distributes one lump-sum deposit accurately across rooms and rejects invalid/overpaid amounts", () => {
    const groupBookings = [
      { id: "r1", roomId: "101", checkin: "2026-12-01", checkout: "2026-12-02", guestName: "A", totalAmount: 1000000, paidAmount: 0, revision: 1 },
      { id: "r2", roomId: "102", checkin: "2026-12-01", checkout: "2026-12-03", guestName: "A", totalAmount: 2000000, paidAmount: 0, revision: 2 },
      { id: "r3", roomId: "201", checkin: "2026-12-02", checkout: "2026-12-03", guestName: "A", totalAmount: 1500000, paidAmount: 0, revision: 1 }
    ];

    // Partial lump-sum deposit: 2,500,000 across 4,500,000 total
    const partial = Core.allocateGroupPayment(groupBookings, 2500000);
    assert.equal(partial.ok, true);
    assert.equal(partial.groupTotal, 4500000);
    assert.deepEqual(
      partial.allocations.map((a) => a.newPaid),
      [1000000, 1500000, 0]
    );
    assert.equal(partial.allocations.reduce((s, a) => s + a.newPaid, 0), 2500000);

    // Full lump-sum payment: 4,500,000
    const full = Core.allocateGroupPayment(groupBookings, "4.500.000");
    assert.equal(full.ok, true);
    assert.deepEqual(full.allocations.map((a) => a.newPaid), [1000000, 2000000, 1500000]);

    // Reject overpayment & negative values
    assert.equal(Core.allocateGroupPayment(groupBookings, 5000000).ok, false);
    assert.equal(Core.allocateGroupPayment(groupBookings, -100000).ok, false);
    assert.equal(Core.allocateGroupPayment(groupBookings, "-100000").ok, false);
  });

  it("buildCopiedBookingPayload preserves stay length, groupCode & PDF, enforces Twins-only mergeBed, and zeroes paidAmount by default", () => {
    const samplePdf = { name: "confirm.pdf", size: 100, dataUrl: "data:application/pdf;base64,JVBERi0xLjQK" };
    const sourceTwins = {
      id: "src_1",
      roomId: "102", // Twins
      checkin: "2026-12-10",
      checkout: "2026-12-13", // 3 nights
      channelKey: "tour",
      sourceName: "Tour Saigontourist",
      tourName: "Saigontourist",
      bookingCode: "SG-2026-88",
      guestName: "Đoàn Anh Minh",
      phone: "0912345678",
      guestCount: 2,
      totalAmount: 2700000,
      paidAmount: 1000000,
      mergeBed: true,
      extraBed: 1,
      confirmedBy: "Trần Bình",
      confirmationPdf: samplePdf,
      notes: "Nhận phòng sớm"
    };

    // Paste Twins -> Double (101): mergeBed MUST become false, paidAmount MUST be 0, nights MUST stay 3
    const toDouble = Core.buildCopiedBookingPayload(sourceTwins, "101", "2026-12-12");
    assert.equal(toDouble.ok, true);
    assert.equal(toDouble.payload.roomId, "101");
    assert.equal(toDouble.payload.checkin, "2026-12-12");
    assert.equal(toDouble.payload.checkout, "2026-12-15");
    assert.equal(toDouble.payload.bookingCode, "SG-2026-88");
    assert.equal(toDouble.payload.paidAmount, 0);
    assert.equal(toDouble.payload.totalAmount, 2700000);
    assert.equal(toDouble.payload.mergeBed, false);
    assert.equal(toDouble.payload.extraBed, 1);
    assert.equal(toDouble.payload.confirmationPdf.name, "confirm.pdf");

    // Paste Twins -> Twins (202): mergeBed stays true; keepGroupCode: false clears bookingCode
    const toTwins = Core.buildCopiedBookingPayload(sourceTwins, "202", "2026-12-12", { keepGroupCode: false });
    assert.equal(toTwins.ok, true);
    assert.equal(toTwins.payload.mergeBed, true);
    assert.equal(toTwins.payload.bookingCode, "");

    // Reject pasting regular room directly onto DORM
    assert.equal(Core.buildCopiedBookingPayload(sourceTwins, "DORM", "2026-12-12").ok, false);
  });

  it("buildGroupSyncUpdates propagates edited shared fields & group code renames to all sibling rooms while preserving per-room dates, pricing & Dorm driver names", () => {
    const pdf1 = { name: "group-confirm.pdf", size: 512, dataUrl: "data:application/pdf;base64,JVBERi0xLjQK" };
    const r1Before = {
      id: "b1", roomId: "102", checkin: "2026-11-24", checkout: "2026-11-25",
      channelKey: "zalo", sourceName: "Zalo", tourName: "",
      bookingCode: "DVM22231126 - Mr Hải Đinh", guestName: "Mr Hải Đinh", phone: "0967453222",
      totalAmount: 800000, paidAmount: 400000, confirmedBy: "Ngọc", confirmationPdf: null, notes: "", revision: 1
    };
    const r2 = {
      id: "b2", roomId: "104", checkin: "2026-11-25", checkout: "2026-11-27",
      channelKey: "zalo", sourceName: "Zalo", tourName: "",
      bookingCode: "DVM22231126 - Mr Hải Đinh", guestName: "Mr Hải Đinh", phone: "0967453222",
      totalAmount: 1600000, paidAmount: 400000, confirmedBy: "Ngọc", confirmationPdf: null, notes: "", revision: 2
    };
    const dormSib = {
      id: "b3", roomId: "DORM", checkin: "2026-11-24", checkout: "2026-11-27",
      channelKey: "zalo", sourceName: "Zalo", tourName: "",
      bookingCode: "DVM22231126 - Mr Hải Đinh", guestName: "Anh Tuấn (Lái xe)", phone: "0900111222",
      slots: [1], totalAmount: 0, paidAmount: 0, confirmedBy: "Ngọc", confirmationPdf: null, notes: "Xe 29 chỗ", revision: 1
    };
    const otherGroup = {
      id: "b4", roomId: "201", checkin: "2026-11-24", checkout: "2026-11-25",
      channelKey: "booking", sourceName: "Booking.com", tourName: "",
      bookingCode: "OTHER-99", guestName: "Khách Khác", phone: "0911111111",
      totalAmount: 1200000, paidAmount: 0, confirmedBy: "", confirmationPdf: null, notes: "", revision: 1
    };

    // 1. Edit P.102 guestName, phone, channel, PDF, notes & rename bookingCode
    const r1After = {
      ...r1Before,
      bookingCode: "DVM22231126 - VIP",
      channelKey: "tour",
      sourceName: "Tour Hải Đinh",
      tourName: "Hải Đinh",
      guestName: "Mr Hải Đinh HDV",
      phone: "0988999000",
      confirmedBy: "Trần Bình",
      confirmationPdf: pdf1,
      notes: "Đoàn ăn sáng sớm 6h30",
      revision: 2
    };

    const updates = Core.buildGroupSyncUpdates(r1Before, r1After, [r1After, r2, dormSib, otherGroup]);
    assert.equal(updates.length, 2, "Must update sibling P.104 and Dorm, NOT otherGroup or self");

    const updR2 = updates.find((u) => u.id === "b2");
    assert.ok(updR2);
    assert.equal(updR2.expectedRevision, 2);
    assert.equal(updR2.payload.bookingCode, "DVM22231126 - VIP");
    assert.equal(updR2.payload.guestName, "Mr Hải Đinh HDV");
    assert.equal(updR2.payload.phone, "0988999000");
    assert.equal(updR2.payload.sourceName, "Tour Hải Đinh");
    assert.equal(updR2.payload.confirmedBy, "Trần Bình");
    assert.equal(updR2.payload.confirmationPdf.name, "group-confirm.pdf");
    assert.equal(updR2.payload.notes, "Đoàn ăn sáng sớm 6h30");
    // Preserves P.104's own room, dates & pricing!
    assert.equal(updR2.payload.roomId, "104");
    assert.equal(updR2.payload.checkin, "2026-11-25");
    assert.equal(updR2.payload.checkout, "2026-11-27");
    assert.equal(updR2.payload.totalAmount, 1600000);
    assert.equal(updR2.payload.paidAmount, 400000);

    // Dorm sibling gets renamed code, confirmer, PDF, source while keeping driver's own name/phone/slots!
    const updDorm = updates.find((u) => u.id === "b3");
    assert.ok(updDorm);
    assert.equal(updDorm.payload.bookingCode, "DVM22231126 - VIP");
    assert.equal(updDorm.payload.guestName, "Anh Tuấn (Lái xe)");
    assert.equal(updDorm.payload.phone, "0900111222");
    assert.equal(updDorm.payload.confirmationPdf.name, "group-confirm.pdf");

    // 2. Clearing bookingCode to detach 1 room MUST NOT touch former siblings
    const detached = { ...r1Before, bookingCode: "" };
    assert.deepEqual(Core.buildGroupSyncUpdates(r1Before, detached, [detached, r2, dormSib]), []);
  });

  it("getGroupCellPaymentBadge returns one unified final payment badge for all cells in a group (unpaid, deposit, paid)", () => {
    const unpaid = Core.getGroupCellPaymentBadge({
      code: "DVM-1", roomCount: 3, totalAmount: 2040000, paidAmount: 0, remaining: 2040000, paymentStatus: "unpaid"
    });
    assert.equal(unpaid.cls, "unpaid");
    assert.equal(unpaid.text, "Nợ 2,04tr");

    const deposit = Core.getGroupCellPaymentBadge({
      code: "DVM-1", roomCount: 3, totalAmount: 2040000, paidAmount: 2203, remaining: 2037797, paymentStatus: "deposit"
    });
    assert.equal(deposit.cls, "deposit");
    assert.equal(deposit.text, "Cọc -2,04tr");

    const paid = Core.getGroupCellPaymentBadge({
      code: "DVM-1", roomCount: 3, totalAmount: 2040000, paidAmount: 2040000, remaining: 0, paymentStatus: "paid"
    });
    assert.equal(paid.cls, "paid");
    assert.equal(paid.text, "✓ Đủ 2,04tr");
  });

  it("CHANNELS labels key='tour' as Gmail (backward-compatible) and both Gmail and Zalo preserve tourName cleanly", () => {
    const gmailCh = Core.CHANNELS.find((c) => c.key === "tour");
    assert.ok(gmailCh);
    assert.equal(gmailCh.label, "Gmail");
    assert.equal(gmailCh.short, "Gmail");
    assert.equal(Core.CHANNELS.some((c) => c.label === "Tour"), false);

    assert.equal(Core.detectChannelKey("Gmail Vietravel"), "tour");
    assert.equal(Core.detectChannelKey("Tour Vietravel"), "tour");
    assert.equal(Core.detectChannelKey("Zalo Tour Saigontourist"), "zalo");
    assert.equal(Core.detectChannelKey("Zalo"), "zalo");

    const gmailRes = Core.sanitizeBookingRecord({
      id: "bk_gmail_1",
      roomId: "101",
      checkin: "2026-12-01",
      checkout: "2026-12-02",
      channelKey: "tour",
      tourName: "Vietravel",
      guestName: "Đoàn Gmail"
    });
    assert.equal(gmailRes.ok, true);
    assert.equal(gmailRes.record.channelKey, "tour");
    assert.equal(gmailRes.record.tourName, "Vietravel");
    assert.equal(gmailRes.record.sourceName, "Gmail Vietravel");

    const zaloRes = Core.sanitizeBookingRecord({
      id: "bk_zalo_1",
      roomId: "102",
      checkin: "2026-12-01",
      checkout: "2026-12-02",
      channelKey: "zalo",
      tourName: "Saigontourist",
      guestName: "Đoàn Zalo"
    });
    assert.equal(zaloRes.ok, true);
    assert.equal(zaloRes.record.channelKey, "zalo");
    assert.equal(zaloRes.record.tourName, "Saigontourist");
    assert.equal(zaloRes.record.sourceName, "Zalo Saigontourist");
  });

  it("calculates, sanitizes, preserves on copy, exports to CSV, and audits optional +VAT 8% room pricing accurately", () => {
    const off = Core.calculateVatBreakdown(1000000, false);
    assert.equal(off.includeVat, false);
    assert.equal(off.vatRate, 0);
    assert.equal(off.preVatAmount, 1000000);
    assert.equal(off.vatAmount, 0);
    assert.equal(off.totalAmount, 1000000);

    const on = Core.calculateVatBreakdown(1000000, true);
    assert.equal(on.includeVat, true);
    assert.equal(on.vatRate, 8);
    assert.equal(on.preVatAmount, 1000000);
    assert.equal(on.vatAmount, 80000);
    assert.equal(on.totalAmount, 1080000);

    const rev = Core.extractPreVatFromTotal(1080000);
    assert.equal(rev.preVatAmount, 1000000);
    assert.equal(rev.vatAmount, 80000);

    const saved = Core.sanitizeBookingRecord({
      id: "bk_vat_1",
      roomId: "101",
      checkin: "2026-12-01",
      checkout: "2026-12-02",
      guestName: "Khách xuất hóa đơn VAT",
      totalAmount: 1080000,
      includeVat: true,
      preVatAmount: 1000000,
      paidAmount: 500000
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.record.includeVat, true);
    assert.equal(saved.record.vatRate, 8);
    assert.equal(saved.record.preVatAmount, 1000000);
    assert.equal(saved.record.vatAmount, 80000);
    assert.equal(saved.record.totalAmount, 1080000);
    assert.equal(Core.getRemaining(saved.record), 580000);

    const copied = Core.buildCopiedBookingPayload(saved.record, "102", "2026-12-02");
    assert.equal(copied.ok, true);
    assert.equal(copied.payload.includeVat, true);
    assert.equal(copied.payload.preVatAmount, 1000000);
    assert.equal(copied.payload.totalAmount, 1080000);

    const csv = Core.generateCsvContent([saved.record]);
    assert.ok(csv.includes("VAT 8%"));
    assert.ok(csv.includes("Có (+80000)"));

    const noVatRec = Core.sanitizeBookingRecord({
      id: "bk_vat_1",
      roomId: "101",
      checkin: "2026-12-01",
      checkout: "2026-12-02",
      guestName: "Khách xuất hóa đơn VAT",
      totalAmount: 1000000,
      includeVat: false,
      paidAmount: 500000
    }).record;
    const diffs = Core.diffBookingChanges(noVatRec, saved.record);
    assert.ok(diffs.some((d) => d.field === "VAT 8%"));
  });

  it("generates official Dongvan Ville du H'mong Booking Confirmation A4 data & XSS-safe HTML with multi-room group, VAT 8%, Extra Bed, Dorm & live edits", () => {
    assert.equal(Core.getConfirmationRoomCategoryName(Core.getRoomById("101")), "Double with balcony");
    assert.equal(Core.getConfirmationRoomCategoryName(Core.getRoomById("302")), "Double with garden view");
    assert.equal(Core.getConfirmationRoomCategoryName(Core.getRoomById("203")), "Twin with balcony");
    assert.equal(Core.getConfirmationRoomCategoryName(Core.getRoomById("102")), "Twin with garden view");
    assert.equal(Core.getConfirmationRoomCategoryName(Core.getRoomById("201")), "Family with balcony");
    assert.equal(Core.getConfirmationRoomCategoryName(Core.getRoomById("404")), "Family with garden view");
    assert.equal(Core.getConfirmationRoomCategoryName(Core.getRoomById("204")), "Triple room garden view");
    assert.equal(Core.getConfirmationRoomCategoryName(Core.getRoomById("DORM")), "Nội bộ ngủ Dorm");

    const groupBookings = [
      {
        id: "bk_cf_1",
        roomId: "101",
        checkin: "2026-12-09",
        checkout: "2026-12-10",
        channelKey: "tour",
        sourceName: "Gmail HaGiang Travel",
        tourName: "HaGiang <Travel>",
        bookingCode: "GMAIL-0912",
        guestName: "Ms. Thu Trang <script>alert(1)</script>",
        guestCount: 2,
        totalAmount: 1080000,
        includeVat: true,
        preVatAmount: 1000000,
        paidAmount: 600000,
        extraBed: 1,
        confirmedBy: "Trần Minh"
      },
      {
        id: "bk_cf_2",
        roomId: "203",
        checkin: "2026-12-09",
        checkout: "2026-12-10",
        channelKey: "tour",
        sourceName: "Gmail HaGiang Travel",
        tourName: "HaGiang <Travel>",
        bookingCode: "gmail-0912",
        guestName: "Ms. Thu Trang",
        guestCount: 2,
        totalAmount: 1080000,
        includeVat: true,
        preVatAmount: 1000000,
        paidAmount: 400000,
        extraBed: 0,
        confirmedBy: "Trần Minh"
      },
      {
        id: "bk_cf_dorm",
        roomId: "DORM",
        checkin: "2026-12-09",
        checkout: "2026-12-10",
        channelKey: "tour",
        bookingCode: "GMAIL-0912",
        guestName: "Lái xe Anh Hùng",
        slots: [1, 2],
        dormBeds: 2,
        totalAmount: 300000,
        includeVat: false,
        paidAmount: 0,
        confirmedBy: "Trần Minh"
      }
    ];

    // Live unsaved edit on bk_cf_1 (guestName updated before Save) + Extra Bed rate 250k + 10% discount
    const liveEdited = { ...groupBookings[0], guestName: "Ms. Hoàng Mai <VIP>" };
    const data = Core.buildBookingConfirmationData(liveEdited, groupBookings, {
      issueDateISO: "2026-12-01",
      includeGroup: true,
      discountPercent: 10,
      extraBedRate: 250000
    });

    assert.equal(data.isMultiRoomGroup, true);
    assert.equal(data.groupRoomCount, 3);
    assert.equal(data.recipientName, "Ms. Hoàng Mai <VIP>");
    assert.equal(data.unitName, "HaGiang <Travel>");
    assert.equal(data.senderName, "Mr. Trần Minh");
    assert.equal(data.totalRooms, 2);
    assert.equal(data.totalExtraBeds, 1);
    assert.equal(data.rows.length, 4); // Double balcony, Twin balcony, Extra Bed, Dorm
    // Subtotal = 1,000,000 + 1,000,000 + 250,000 + 300,000 = 2,550,000
    assert.equal(data.subtotalAmount, 2550000);
    // 10% discount = 255,000 -> afterDiscount = 2,295,000 -> VAT 8% = 183,600 -> grandTotal = 2,478,600
    assert.equal(data.discountAmount, 255000);
    assert.equal(data.vatPercent, 8);
    assert.equal(data.vatAmount, 183600);
    assert.equal(data.grandTotal, 2478600);
    assert.equal(data.depositAmount, 1000000);
    assert.equal(data.paymentLeft, 1478600);

    const html = Core.renderBookingConfirmationHtml(data, { standalone: true });
    assert.ok(html.includes("DONGVAN VILLE DU H'MONG HOTEL"));
    assert.ok(html.includes("8695558888"));
    assert.ok(html.includes("Công ty cổ phần phát triển đầu tư ABT Việt Nam"));
    assert.ok(html.includes("Double with balcony"));
    assert.ok(html.includes("Twin with balcony"));
    assert.ok(html.includes("Extra Bed"));
    assert.ok(html.includes("Nội bộ ngủ Dorm"));
    assert.ok(html.includes("Ms. Hoàng Mai &lt;VIP&gt;"));
    assert.ok(!html.includes("<script>"));
    assert.ok(html.includes("<!DOCTYPE html>"));
  });

  it("uses bookingDate (Ngày đặt phòng) for PDF confirmation dates and shows one unified final payment badge across all days of a multi-night stay", () => {
    const multiNightDeposit = Core.sanitizeBookingRecord({
      id: "bk_multi_1",
      roomId: "301",
      bookingDate: "2026-11-18",
      checkin: "2026-12-01",
      checkout: "2026-12-04",
      guestName: "Khách ở 3 đêm",
      totalAmount: 7530000,
      paidAmount: 7000
    }).record;

    assert.equal(multiNightDeposit.bookingDate, "2026-11-18");

    // Multi-night deposit MUST show identical "Cọc -7,52tr" on day 1, day 2, and day 3 (never Cọc 7k vs Nợ 7,52tr)
    const day1 = Core.getCellPaymentBadge(multiNightDeposit, true, true);
    const day2 = Core.getCellPaymentBadge(multiNightDeposit, false, true);
    const day3 = Core.getCellPaymentBadge(multiNightDeposit, false, false);
    assert.equal(day1.cls, "deposit");
    assert.equal(day1.text, "Cọc -7,52tr");
    assert.deepEqual(day2, day1);
    assert.deepEqual(day3, day1);

    // Multi-night paid MUST show identical paid badge on every day
    const multiNightPaid = { ...multiNightDeposit, paidAmount: 7530000, paymentStatus: "paid" };
    assert.deepEqual(Core.getCellPaymentBadge(multiNightPaid, true, true), Core.getCellPaymentBadge(multiNightPaid, false, false));
    assert.equal(Core.getCellPaymentBadge(multiNightPaid, false, false).text, "✓ Đủ 7,53tr");

    // PDF confirmation date MUST follow bookingDate automatically (without passing issueDateISO option)
    const pdfData = Core.buildBookingConfirmationData(multiNightDeposit, [multiNightDeposit]);
    assert.equal(pdfData.issueDateISO, "2026-11-18");
    assert.equal(pdfData.issueDateVN, "18/11/2026");
    const pdfHtml = Core.renderBookingConfirmationHtml(pdfData, { standalone: false });
    assert.ok(pdfHtml.includes("Hà Nội, ngày &nbsp;&nbsp;18/11/2026"));
    assert.ok(pdfHtml.includes("Xác nhận đặt phòng ngày 18/11/2026"));

    // CSV and diff track bookingDate cleanly
    const csv = Core.generateCsvContent([multiNightDeposit]);
    assert.ok(csv.includes("Ngày đặt") && csv.includes("2026-11-18"));
    const diffs = Core.diffBookingChanges(multiNightDeposit, { ...multiNightDeposit, bookingDate: "2026-11-20" });
    assert.ok(diffs.some((d) => d.field === "Ngày đặt" && d.after === "20/11/2026"));
  });
});

describe("12. Operating Costs & COGS Engine (Chi phí vận hành & Giá vốn)", () => {
  it("pre-seeds all 12 standard Sheet cost items and isolates versioned rate history across months", () => {
    let costState = Core.createDefaultOperatingCostsState();
    assert.equal(costState.items.length, 12);
    const names = costState.items.map((i) => i.name);
    for (const expected of ["Đồ dùng phòng", "Minibar miễn phí", "Ăn sáng", "Giặt là", "Phí Booking", "Điện", "Nước", "Internet", "Lương", "Sửa chữa", "Khấu hao", "Công cụ dụng cụ"]) {
      assert.ok(names.includes(expected), `Missing default cost item: ${expected}`);
    }

    // Configure Breakfast: 30,000 from 2026-01, then change to 40,000 from 2026-11
    let res = Core.upsertCostItem(costState, { id: "ci_breakfast", name: "Ăn sáng", calcMode: "guest_night", rate: 30000, effectiveMonth: "2026-01" });
    assert.equal(res.ok, true);
    costState = res.state;
    res = Core.upsertCostItem(costState, { id: "ci_breakfast", name: "Ăn sáng", calcMode: "guest_night", rate: 40000, effectiveMonth: "2026-11" });
    assert.equal(res.ok, true);
    costState = res.state;

    const breakfastItem = costState.items.find((i) => i.id === "ci_breakfast");
    assert.equal(Core.getEffectiveCostRate(breakfastItem, "2026-10").rate, 30000);
    assert.equal(Core.getEffectiveCostRate(breakfastItem, "2026-11").rate, 40000);
    assert.equal(Core.getEffectiveCostRate(breakfastItem, "2026-12").rate, 40000);
  });

  it("Scenario 1: splits cross-month stay (31/10 -> 02/11, 2 guests) into 1 room-night & 2 guest-nights per month (60,000 VND breakfast each), ignores cancelled stays & flags missing guests", () => {
    let costState = Core.createDefaultOperatingCostsState();
    costState = Core.upsertCostItem(costState, { id: "ci_breakfast", name: "Ăn sáng", calcMode: "guest_night", rate: 30000, effectiveMonth: "2026-01" }).state;
    costState = Core.upsertCostItem(costState, { id: "ci_laundry", name: "Giặt là", calcMode: "room_night", rate: 50000, effectiveMonth: "2026-01" }).state;
    costState = Core.upsertCostItem(costState, { id: "ci_internet", name: "Internet", calcMode: "monthly", rate: 500000, effectiveMonth: "2026-01" }).state;

    const bookings = [
      { id: "bk_s1", roomId: "101", checkin: "2026-10-31", checkout: "2026-11-02", guestName: "Khách Xuyên Tháng", guestCount: 2, totalAmount: 2000000, paidAmount: 2000000 },
      { id: "bk_cancel", roomId: "102", checkin: "2026-10-31", checkout: "2026-11-02", guestName: "Đơn Hủy", guestCount: 2, status: "cancelled" }
    ];

    const oct = Core.computeMonthlyOperatingCosts(costState, bookings, "2026-10");
    assert.equal(oct.soldRoomNights, 1);
    assert.equal(oct.guestNights, 2);
    assert.equal(oct.rows.find((r) => r.itemId === "ci_breakfast").estimatedAmount, 60000);
    assert.equal(oct.rows.find((r) => r.itemId === "ci_laundry").estimatedAmount, 50000);
    assert.equal(oct.totalMonthlyCost, 610000);
    assert.equal(oct.costPerRoomNight, 610000);

    const nov = Core.computeMonthlyOperatingCosts(costState, bookings, "2026-11");
    assert.equal(nov.soldRoomNights, 1);
    assert.equal(nov.guestNights, 2);
    assert.equal(nov.rows.find((r) => r.itemId === "ci_breakfast").estimatedAmount, 60000);
    assert.equal(nov.totalMonthlyCost, 610000);

    // Month with 0 sold nights still shows fixed monthly cost and null costPerRoomNight
    const sep = Core.computeMonthlyOperatingCosts(costState, bookings, "2026-09");
    assert.equal(sep.soldRoomNights, 0);
    assert.equal(sep.totalMonthlyCost, 500000);
    assert.equal(sep.costPerRoomNight, null);

    // Booking with missing guestCount is flagged explicitly
    const withMissing = [...bookings, { id: "bk_noguest", roomId: "104", checkin: "2026-10-15", checkout: "2026-10-17", guestName: "Thiếu Số Khách", guestCount: null }];
    const octMiss = Core.computeMonthlyStayMetrics(withMissing, "2026-10");
    assert.equal(octMiss.soldRoomNights, 3);
    assert.equal(octMiss.guestNights, 2);
    assert.equal(octMiss.missingGuestBookings.length, 1);
    assert.equal(octMiss.missingGuestRoomNights, 2);
  });

  it("Scenario 2: October electricity estimated 5M + vouchers 3M & 1.5M (incl. Nov invoice for Oct) -> finalized uses exact 4.5M, and 0-VND finalize overrides estimate to 0", () => {
    const store = Core.createBookingStore(createMemoryStorage(), { seedOnEmpty: false });
    let costState = store.getOperatingCosts();
    costState = Core.upsertCostItem(costState, { id: "ci_electricity", name: "Điện", calcMode: "monthly", rate: 5000000, effectiveMonth: "2026-01" }).state;
    costState = Core.upsertCostItem(costState, { id: "ci_maintenance", name: "Sửa chữa", calcMode: "monthly", rate: 1000000, effectiveMonth: "2026-01" }).state;

    // Two vouchers recorded for Oct 2026 (second bill received in Nov 2026)
    costState = Core.addActualCostEntry(costState, { itemId: "ci_electricity", expenseDate: "2026-10-20", accountingMonth: "2026-10", amount: 3000000, note: "Đợt 1" }).state;
    costState = Core.addActualCostEntry(costState, { itemId: "ci_electricity", expenseDate: "2026-11-05", accountingMonth: "2026-10", amount: 1500000, note: "Hóa đơn T10 nhận T11" }).state;

    // Before finalizing: partial actual flagged, still uses estimate (5M + 1M = 6M)
    const before = Core.computeMonthlyOperatingCosts(costState, [], "2026-10");
    const elecBefore = before.rows.find((r) => r.itemId === "ci_electricity");
    assert.equal(elecBefore.estimatedAmount, 5000000);
    assert.equal(elecBefore.actualAmount, 4500000);
    assert.equal(elecBefore.isPartialActual, true);
    assert.equal(elecBefore.usedAmount, 5000000);
    assert.equal(before.totalMonthlyCost, 6000000);

    // Finalize electricity -> contributes exact 4.5M (total = 4.5M + 1M = 5.5M)
    costState = Core.setCostItemFinalized(costState, "2026-10", "ci_electricity", true, "Quản lý").state;
    // Finalize maintenance with 0 actual -> overrides 1M estimate with 0
    costState = Core.setCostItemFinalized(costState, "2026-10", "ci_maintenance", true, "Quản lý").state;

    // Persist and reload from storage
    assert.equal(store.saveOperatingCosts(costState).ok, true);
    const reloaded = store.getOperatingCosts();
    const after = Core.computeMonthlyOperatingCosts(reloaded, [], "2026-10");
    assert.equal(after.rows.find((r) => r.itemId === "ci_electricity").usedAmount, 4500000);
    assert.equal(after.rows.find((r) => r.itemId === "ci_maintenance").usedAmount, 0);
    assert.equal(after.totalActualPortion, 4500000);
    assert.equal(after.totalEstimatedPortion, 0);
    assert.equal(after.totalMonthlyCost, 4500000);
  });

  it("supports editing vouchers (preserving createdAt), deleting extra rate history entries, archiving/restoring items, prorated P&L, and formula-safe CSV export", () => {
    let costState = Core.createDefaultOperatingCostsState();
    costState = Core.upsertCostItem(costState, { id: "ci_breakfast", name: "Ăn sáng", calcMode: "guest_night", rate: 30000, effectiveMonth: "2026-01" }).state;
    costState = Core.upsertCostItem(costState, { id: "ci_breakfast", name: "Ăn sáng", calcMode: "guest_night", rate: 45000, effectiveMonth: "2026-11" }).state;

    // Delete mistake rate history entry for 2026-11 -> falls back cleanly to 30,000
    const delRateRes = Core.deleteCostRateHistoryEntry(costState, "ci_breakfast", "2026-11");
    assert.equal(delRateRes.ok, true);
    costState = delRateRes.state;
    assert.equal(Core.getEffectiveCostRate(costState.items.find((i) => i.id === "ci_breakfast"), "2026-11").rate, 30000);
    // Delete the 2020-01 baseline entry, then verify deleting the final remaining 2026-01 entry is blocked
    const delBaseRes = Core.deleteCostRateHistoryEntry(costState, "ci_breakfast", "2020-01");
    assert.equal(delBaseRes.ok, true);
    costState = delBaseRes.state;
    const cannotDelLast = Core.deleteCostRateHistoryEntry(costState, "ci_breakfast", "2026-01");
    assert.equal(cannotDelLast.ok, false);

    // Archive and restore an item
    costState = Core.toggleCostItemActive(costState, "ci_tools", false).state;
    const reportArchived = Core.computeMonthlyOperatingCosts(costState, [], "2026-10");
    assert.equal(reportArchived.rows.some((r) => r.itemId === "ci_tools"), false);
    costState = Core.toggleCostItemActive(costState, "ci_tools", true).state;
    assert.equal(Core.computeMonthlyOperatingCosts(costState, [], "2026-10").rows.some((r) => r.itemId === "ci_tools"), true);

    // Add and then EDIT a voucher: preserves original createdAt and sets isUpdate: true
    const added = Core.addActualCostEntry(costState, {
      itemId: "ci_electricity",
      expenseDate: "2026-10-20",
      accountingMonth: "2026-10",
      amount: 1000000,
      note: "=SUM(A1:A2) thử tiêm công thức",
      createdBy: "Ngọc"
    });
    assert.equal(added.ok, true);
    assert.equal(added.isUpdate, false);
    const origCreatedAt = added.entry.createdAt;
    const edited = Core.addActualCostEntry(added.state, {
      id: added.entry.id,
      itemId: "ci_electricity",
      expenseDate: "2026-10-21",
      accountingMonth: "2026-10",
      amount: 1200000,
      note: "=SUM(A1:A2) đã sửa",
      createdBy: "Trần Bình"
    });
    assert.equal(edited.ok, true);
    assert.equal(edited.isUpdate, true);
    assert.equal(edited.entry.createdAt, origCreatedAt);
    assert.ok(typeof edited.entry.updatedAt === "string");
    assert.equal(edited.state.actualEntries.length, 1);
    costState = Core.setCostItemFinalized(edited.state, "2026-10", "ci_electricity", true, "Trần Bình").state;

    // Cross-month prorated room revenue: 2,000,000 across 31/10 -> 02/11 = 1,000,000 in Oct & 1,000,000 in Nov
    const bookings = [
      { id: "bk_rev", roomId: "101", checkin: "2026-10-31", checkout: "2026-11-02", guestName: "Khách P&L", guestCount: 2, totalAmount: 2000000, paidAmount: 2000000 },
      { id: "bk_rev_cancel", roomId: "102", checkin: "2026-10-10", checkout: "2026-10-12", guestName: "Đơn hủy", guestCount: 2, totalAmount: 5000000, status: "cancelled" }
    ];
    const oct = Core.computeMonthlyOperatingCosts(costState, bookings, "2026-10");
    assert.equal(oct.proratedRoomRevenue, 1000000);
    assert.equal(oct.totalMonthlyCost, 1260000); // 1.2M electricity + 60k breakfast
    assert.equal(oct.estimatedGrossProfit, -260000);
    assert.equal(oct.costToRevenuePercent, 126);

    const nov = Core.computeMonthlyOperatingCosts(costState, bookings, "2026-11");
    assert.equal(nov.proratedRoomRevenue, 1000000);
    assert.equal(nov.totalMonthlyCost, 60000);
    assert.equal(nov.estimatedGrossProfit, 940000);
    assert.equal(nov.costToRevenuePercent, 6);

    // CSV export includes UTF-8 BOM, P&L summary, and neutralizes formula injection
    const csv = Core.generateOperatingCostsCsvContent(oct);
    assert.ok(csv.startsWith("\uFEFF"));
    assert.ok(csv.includes("Doanh thu phòng phân bổ tháng (VNĐ)"));
    assert.ok(csv.includes("1000000"));
    assert.ok(csv.includes("'=SUM(A1:A2) đã sửa"));
  });
});

describe("14. Shared Navigation Configuration (NAV_CONFIG & getVisibleNavGroups)", () => {
  it("defines all hotel navigation groups and hides unimplemented items & empty groups per role", () => {
    assert.deepEqual(
      Core.NAV_CONFIG.map((g) => g.key),
      ["reception", "housekeeping_ops", "travel_agencies", "ar_ap", "cash_bank", "inventory_costs", "sales", "hr", "reports", "system"]
    );

    const saGroups = Core.getVisibleNavGroups("super_admin");
    assert.deepEqual(saGroups.map((g) => g.key), [
      "reception",
      "housekeeping_ops",
      "travel_agencies",
      "ar_ap",
      "cash_bank",
      "inventory_costs",
      "reports",
      "system"
    ]);
    assert.deepEqual(saGroups[0].items.map((i) => i.key), ["calendar", "ops24", "groups", "dorm", "cash_shifts"]);
    assert.deepEqual(saGroups[1].items.map((i) => i.key), ["housekeeping", "room_issues"]);
    assert.deepEqual(saGroups[2].items.map((i) => i.key), ["ta_contracts", "ta_ar"]);
    assert.deepEqual(saGroups[3].items.map((i) => i.key), ["receivables", "folio", "payables"]);
    assert.deepEqual(saGroups[4].items.map((i) => i.key), ["cashbook", "finance_controls", "day_close"]);
    assert.deepEqual(saGroups[5].items.map((i) => i.key), ["inventory_stock", "operating_costs"]);
    assert.deepEqual(saGroups[6].items.map((i) => i.key), ["enterprise_report"]);
    assert.deepEqual(saGroups[7].items.map((i) => i.key), ["history", "backup_restore", "accounts"]);

    const mgrGroups = Core.getVisibleNavGroups("manager");
    assert.deepEqual(mgrGroups.map((g) => g.key), [
      "reception",
      "housekeeping_ops",
      "travel_agencies",
      "ar_ap",
      "cash_bank",
      "inventory_costs",
      "reports",
      "system"
    ]);
    assert.deepEqual(mgrGroups[7].items.map((i) => i.key), ["history", "backup_restore"]);

    const recGroups = Core.getVisibleNavGroups("reception");
    assert.deepEqual(recGroups.map((g) => g.key), ["reception", "housekeeping_ops", "ar_ap", "system"]);
    assert.deepEqual(recGroups[0].items.map((i) => i.key), ["calendar", "ops24", "groups", "dorm", "cash_shifts"]);
    assert.deepEqual(recGroups[1].items.map((i) => i.key), ["housekeeping", "room_issues"]);
    assert.deepEqual(recGroups[2].items.map((i) => i.key), ["receivables", "folio"]);
    assert.deepEqual(recGroups[3].items.map((i) => i.key), ["history"]);

    const hkGroups = Core.getVisibleNavGroups("housekeeping");
    assert.deepEqual(hkGroups, []);

    // Verify no unimplemented item ever leaks into any role's visible nav
    const unimplementedKeys = new Set(
      Core.NAV_CONFIG.flatMap((g) => g.items.filter((it) => !it.implemented).map((it) => it.key))
    );
    assert.equal(unimplementedKeys.size, 6);
    ["super_admin", "manager", "reception", "housekeeping"].forEach((role) => {
      const visibleKeys = Core.getVisibleNavGroups(role).flatMap((g) => g.items.map((i) => i.key));
      visibleKeys.forEach((k) => {
        assert.equal(unimplementedKeys.has(k), false, `Unimplemented nav item ${k} must be hidden for ${role}`);
      });
    });
  });

  it("v2.9.0 ROOM_CATEGORY_SECTIONS orders Double->Twins->Triple->Family->Dorm(bottom) and sorts Valley before Mountain", () => {
    assert.deepEqual(
      Core.ROOM_CATEGORY_SECTIONS.map((s) => s.type),
      ["Double", "Twins", "Triple", "Family", "Dorm"]
    );
    assert.equal(Core.ROOM_CATEGORY_SECTIONS[4].isDorm, true);

    const counts = Core.ROOM_CATEGORY_SECTIONS.map((sec) => Core.getSortedRoomsForCategorySection(Core.ROOMS, sec).length);
    assert.deepEqual(counts, [9, 10, 2, 5, 1]);

    const doubleRooms = Core.getSortedRoomsForCategorySection(Core.ROOMS, Core.ROOM_CATEGORY_SECTIONS[0]);
    assert.deepEqual(
      doubleRooms.map((r) => r.id),
      ["101", "107", "207", "307", "401", "405", "407", "302", "306"]
    );
    const twinsRooms = Core.getSortedRoomsForCategorySection(Core.ROOMS, Core.ROOM_CATEGORY_SECTIONS[1]);
    assert.deepEqual(
      twinsRooms.map((r) => r.id),
      ["203", "303", "403", "102", "104", "106", "202", "206", "402", "406"]
    );
  });

  it("v2.9.0 getBookingCalendarStatus classifies all 5 statuses accurately (waiting, deposited, paid_full, overdue, cancel_dispute)", () => {
    assert.equal(Core.CALENDAR_STATUS_LEGEND.length, 5);
    assert.deepEqual(
      Core.CALENDAR_STATUS_LEGEND.map((s) => s.key),
      ["waiting_deposit", "deposited", "paid_full", "overdue_deposit", "cancel_dispute"]
    );

    const today = "2026-12-14";

    // 1. Waiting deposit (unpaid & still before or on deadline)
    const stWait = Core.getBookingCalendarStatus(
      { totalAmount: 2400000, paidAmount: 0, depositDueDate: "2026-12-16" },
      null,
      today
    );
    assert.equal(stWait.key, "waiting_deposit");
    assert.equal(stWait.cssClass, "st-waiting-deposit");

    // 2. Partial deposit (light blue)
    const stDep = Core.getBookingCalendarStatus(
      { totalAmount: 2400000, paidAmount: 1000000, depositDueDate: "2026-12-10" },
      null,
      today
    );
    assert.equal(stDep.key, "deposited");
    assert.equal(stDep.cssClass, "st-deposited");

    // 3. Paid 100% (light green)
    const stPaid = Core.getBookingCalendarStatus(
      { totalAmount: 2400000, paidAmount: 2400000 },
      null,
      today
    );
    assert.equal(stPaid.key, "paid_full");
    assert.equal(stPaid.cssClass, "st-paid-full");

    // 4. Overdue deposit (red — today > depositDueDate and paid === 0)
    const stOverdue = Core.getBookingCalendarStatus(
      { totalAmount: 2400000, paidAmount: 0, depositDueDate: "2026-12-12" },
      null,
      today
    );
    assert.equal(stOverdue.key, "overdue_deposit");
    assert.equal(stOverdue.cssClass, "st-overdue-deposit");
    assert.equal(stOverdue.overdueDays, 2);

    // 5. Cancel dispute (purple — overrides payment state)
    const stPurple = Core.getBookingCalendarStatus(
      { totalAmount: 2400000, paidAmount: 2400000, cancelDispute: true, cancelDisputeNote: "Hủy sát ngày" },
      null,
      today
    );
    assert.equal(stPurple.key, "cancel_dispute");
    assert.equal(stPurple.cssClass, "st-cancel-dispute");
  });

  it("v2.9.0 sanitizeBookingRecord, buildGroupSyncUpdates, and buildBookingConfirmationData preserve cancelDispute & depositDueDate", () => {
    const res = Core.sanitizeBookingRecord({
      roomId: "101",
      checkin: "2026-12-20",
      checkout: "2026-12-22",
      guestName: "Nguyễn Thị Lan",
      phone: "0987654321",
      channelKey: "website",
      sourceName: "Website",
      bookingCode: "WEB-261214-ABCD",
      totalAmount: 2400000,
      paidAmount: 0,
      depositDueDate: "2026-12-15",
      cancelDispute: true,
      cancelDisputeNote: "Khách hủy dưới 20 ngày"
    });
    assert.equal(res.ok, true);
    assert.equal(res.record.depositDueDate, "2026-12-15");
    assert.equal(res.record.cancelDispute, true);
    assert.equal(res.record.cancelDisputeNote, "Khách hủy dưới 20 ngày");

    const conf = Core.buildBookingConfirmationData(res.record, [res.record], { issueDateISO: "2026-12-14" });
    assert.equal(conf.recipientPhone, "0987654321");
    assert.equal(conf.depositDueDate, "2026-12-15");
    assert.equal(conf.depositDueDateVN, "15/12/2026");
    assert.equal(conf.channelLabel, "Website");
    assert.equal(conf.paymentState, "cancel_dispute");
  });
});


