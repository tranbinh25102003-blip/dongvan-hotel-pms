"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../pms-core.js");
const TA = require("../ta-contracts.js");

describe("Suite 23: v2.5.0 TA Contracts & Agency AR Engine (Scenarios A–I)", () => {
  it("Room mapping audit maps all 26 physical rooms into 7 contract categories with 0 duplicates and 0 missing", () => {
    const audit = TA.auditRoomCategoryMapping(Core.ROOMS);
    assert.equal(audit.ok, true);
    assert.equal(audit.totalMappedRooms, 26);
    assert.equal(audit.categoryCount, 7);
    assert.deepEqual(audit.duplicates, []);
    assert.deepEqual(audit.unmapped, []);
  });

  it("Scenario A: 2 Twin balcony 2027-05-14->16 = 3.560.000 đ (deposit 1.780.000 đ); 08/28->08/30 boundary; out-of-contract blocks confirm", () => {
    const ctr = TA.defaultContract2027({ agencyCode: "TA-A" });
    const q = TA.quoteGroup({
      contract: ctr, checkin: "2027-05-14", checkout: "2027-05-16", bookedDate: "2027-04-01",
      roomRequests: [{ categoryCode: "twin_balcony", qty: 2 }]
    });
    assert.equal(q.roomTotal, 3560000);
    assert.equal(q.depositSchedule.milestones[0].amount, 1780000);
    assert.equal(q.depositSchedule.milestones[1].amount, 1780000);
    assert.equal(q.needsRateCompletion, false);

    // Boundary 2027-08-28 (Sat, Season B Thu-Sat = 790k) -> 2027-08-29 (Sun, Season A Sun-Wed = 900k)
    const qAug = TA.quoteGroup({
      contract: ctr, checkin: "2027-08-28", checkout: "2027-08-30", bookedDate: "2027-07-01",
      roomRequests: [{ categoryCode: "twin_balcony", qty: 2 }]
    });
    assert.equal(qAug.roomTotal, 2 * (790000 + 900000));
    assert.equal(qAug.roomTotal, 3380000);

    // Out-of-contract effective date (2028-01-01) -> needs_rate_completion
    const qOut = TA.quoteGroup({
      contract: ctr, checkin: "2027-12-31", checkout: "2028-01-02", bookedDate: "2027-11-01",
      roomRequests: [{ categoryCode: "twin_balcony", qty: 1 }]
    });
    assert.equal(qOut.needsRateCompletion, true);
    assert.equal(qOut.quoteStatus, "needs_rate_completion");
  });

  it("Scenario B: 2 Twin garden Thu Season B holiday = 1.800.000 đ vs normal Thu = 1.500.000 đ (VAT 8% & buffet included)", () => {
    const ctr = TA.defaultContract2027({
      agencyCode: "TA-B",
      calendars: { holidaySurchargeDates: ["2027-05-20"], holidayDepositDates: [], peakCancelDates: [] }
    });
    const qHol = TA.quoteGroup({
      contract: ctr, checkin: "2027-05-20", checkout: "2027-05-21", bookedDate: "2027-04-01",
      roomRequests: [{ categoryCode: "twin_garden", qty: 2 }]
    });
    assert.equal(qHol.roomTotal, 1800000);
    assert.equal(qHol.vatIncluded, true);
    assert.equal(qHol.vatRatePct, 8);
    assert.equal(qHol.breakfastBuffetIncluded, true);
    assert.equal(qHol.commissionable, false);

    const qNor = TA.quoteGroup({
      contract: ctr, checkin: "2027-05-27", checkout: "2027-05-28", bookedDate: "2027-04-01",
      roomRequests: [{ categoryCode: "twin_garden", qty: 2 }]
    });
    assert.equal(qNor.roomTotal, 1500000);
  });

  it("Scenario C: Deposit dates (01/06->20/06 => 04/06 & 17/06), Credit invoice 15d (03/06 => 18/06, overdue 1d on 19/06) & missing receiptDate", () => {
    const sched = TA.computeDepositSchedule({
      bookedDate: "2027-06-01", checkin: "2027-06-20", checkout: "2027-06-22",
      roomTotal: 4000000, holidayDepositDates: []
    });
    assert.equal(sched.milestones[0].dueDate, "2027-06-04");
    assert.equal(sched.milestones[1].dueDate, "2027-06-17");
    assert.equal(sched.needsManagerApproval, false);

    const due19 = TA.computeInvoiceDue({ issueDate: "2027-06-01", receivedDate: "2027-06-03" }, "2027-06-19");
    assert.equal(due19.dueDate, "2027-06-18");
    assert.equal(due19.overdueDays, 1);
    assert.equal(due19.bucket, "overdue_1_7");

    const dueMissing = TA.computeInvoiceDue({ issueDate: "2027-06-01", receivedDate: null }, "2027-06-19");
    assert.equal(dueMissing.status, "awaiting_invoice_receipt");
    assert.equal(dueMissing.label, "Chờ xác minh ngày nhận hóa đơn");
    assert.equal(dueMissing.bucket, "unknown_due");
  });

  it("Scenario D & E: 12M bank receipt split 7M+4M+1M = 12M conserved; 10M invoice - 5M deposit = 5M AR excluding 300k guest minibar -> final 5M = 0 đ", () => {
    const fin = {
      transactions: [
        { id: "PT-12M", txType: "customer_payment", status: "posted", fundId: "bank_main", amount: 12000000, businessDate: "2027-06-05", agencyCode: "TA-DE" }
      ]
    };
    const allocs = [
      { seq: 1, sourceTxId: "PT-12M", agencyCode: "TA-DE", groupId: "GA", kind: "allocate", amount: 7000000, effectiveDay: "2027-06-05" },
      { seq: 2, sourceTxId: "PT-12M", agencyCode: "TA-DE", groupId: "GB", kind: "allocate", amount: 4000000, effectiveDay: "2027-06-05" }
    ];
    let rbs = TA.computeReceiptBalances(allocs, fin);
    assert.equal(rbs.length, 1);
    assert.equal(rbs[0].allocated, 11000000);
    assert.equal(rbs[0].unallocated, 1000000);
    assert.equal(rbs[0].conserved, true);

    allocs.push({ seq: 3, sourceTxId: "PT-12M", agencyCode: "TA-DE", groupId: "GC", kind: "allocate", amount: 1000000, effectiveDay: "2027-06-06" });
    rbs = TA.computeReceiptBalances(allocs, fin);
    assert.equal(rbs.length, 1);
    assert.equal(rbs[0].amount, 12000000);
    assert.equal(rbs[0].unallocated, 0);

    // Scenario E: 10M invoice, 5M deposit applied, 300k guest minibar excluded -> AR = 5M; pay 5M -> AR = 0
    const agency = { code: "TA-E", tradeName: "TA E" };
    const grpE = {
      id: "GE", groupCode: "DOAN-E", agencyCode: "TA-E", status: "confirmed",
      checkin: "2027-06-10", checkout: "2027-06-12", bookedDate: "2027-05-10",
      invoices: [{ id: "INV-E1", code: "HD-E1", issueDate: "2027-06-12", receivedDate: "2027-06-12", amount: 10000000 }],
      serviceLines: [{ id: "MB-1", name: "Minibar", amount: 300000, payer: "guest" }]
    };
    const allocE = [
      { seq: 1, sourceTxId: "PT-E1", agencyCode: "TA-E", groupId: "GE", kind: "allocate", amount: 5000000, effectiveDay: "2027-05-13" }
    ];
    const ledMid = TA.computeAgencyLedger({ agency, groups: [grpE], allocations: allocE, financeState: { transactions: [] }, asOfDate: "2027-06-15" });
    assert.equal(ledMid.totalOpenReceivable, 5000000);
    assert.equal(ledMid.groupSummaries[0].guestServiceExcluded, 300000);

    allocE.push({ seq: 2, sourceTxId: "PT-E2", agencyCode: "TA-E", groupId: "GE", kind: "allocate", amount: 5000000, effectiveDay: "2027-06-16" });
    const ledFinal = TA.computeAgencyLedger({ agency, groups: [grpE], allocations: allocE, financeState: { transactions: [] }, asOfDate: "2027-06-16" });
    assert.equal(ledFinal.totalOpenReceivable, 0);
  });

  it("Scenario G: Partial reduction preview, exact 10d/20d boundaries, short-lead deposit overlap & exact age 5 pause", () => {
    const p10 = TA.previewCancellation({
      checkin: "2027-06-20", checkout: "2027-06-22", cancelDate: "2027-06-10",
      peakCancelDates: [], reducedRoomNights: 2, reducedRoomAmount: 1780000, reducedServiceAmount: 200000, isPartial: true
    });
    assert.equal(p10.daysBefore, 10);
    assert.equal(p10.needsManagerApproval, true);
    assert.ok(p10.approvalReasons.some((r) => r.code === "cancel_boundary_10d"));
    assert.ok(p10.approvalReasons.some((r) => r.code === "partial_cancel_base_decision"));

    const p20 = TA.previewCancellation({
      checkin: "2027-05-01", checkout: "2027-05-02", cancelDate: "2027-04-11",
      peakCancelDates: ["2027-05-01"], reducedRoomNights: 1, reducedRoomAmount: 1140000, reducedServiceAmount: 0, isPartial: false
    });
    assert.equal(p20.daysBefore, 20);
    assert.equal(p20.needsManagerApproval, true);
    assert.ok(p20.approvalReasons.some((r) => r.code === "cancel_boundary_20d"));

    // Short-lead deposit + child age 5 + 3rd adult without extra bed
    const qEdge = TA.quoteGroup({
      contract: TA.defaultContract2027({ agencyCode: "TA-G" }),
      checkin: "2027-06-12", checkout: "2027-06-13", bookedDate: "2027-06-11",
      roomRequests: [{ categoryCode: "twin_balcony", qty: 1 }],
      specialItems: [
        { id: "c5", kind: "child", age: 5, qty: 1, nights: 1, payer: "agency" },
        { id: "a3", kind: "third_adult_no_bed", qty: 1, nights: 1, payer: "agency" }
      ]
    });
    assert.equal(qEdge.depositSchedule.needsManagerApproval, true);
    assert.ok(qEdge.pendingApprovals.some((a) => a.code === "child_age_5_conflict"));
    assert.ok(qEdge.pendingApprovals.some((a) => a.code === "third_adult_no_bed_3000000"));
    assert.ok(qEdge.pendingApprovals.some((a) => a.code === "short_lead_schedule_overlap"));

    // Confidentiality: guest confirmation hides contract prices
    const gView = TA.buildConfirmationView({
      group: { groupCode: "G1", status: "confirmed", checkin: "2027-06-12", checkout: "2027-06-13", roomLines: qEdge.roomBreakdown, pricingSnapshot: qEdge },
      agency: { code: "TA-G", legalName: "Cty G", tradeName: "G Tour", taxCode: "123" },
      contract: TA.defaultContract2027({ agencyCode: "TA-G" }),
      audience: "guest"
    });
    assert.equal(gView.showContractRates, false);
    assert.equal(gView.agencyTotal, null);
    assert.equal(gView.rooms[0].subtotal, null);
  });
});
