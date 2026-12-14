"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const Core = require("../pms-core.js");
const { createPmsServer } = require("../server/index.js");

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

async function httpReq(baseUrl, reqPath, { method = "GET", body = null, cookie = "" } = {}) {
  const headers = { Accept: "application/json" };
  if (body !== null) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined
  });
  const setCookie = res.headers.get("set-cookie") || "";
  const contentType = res.headers.get("content-type") || "";
  let data = null;
  if (contentType.includes("application/json")) {
    data = await res.json();
  } else {
    data = Buffer.from(await res.arrayBuffer());
  }
  return { status: res.status, ok: res.ok, data, setCookie, contentType };
}

function extractSessionCookie(setCookie) {
  const match = String(setCookie || "").match(/pms_session=[^;]+/);
  return match ? match[0] : "";
}

test.describe("13. RBAC Accounts (Tổng quản lý + 3 Roles), Post-Checkout Housekeeping, Mandatory Photo Proof & Maintenance Issues", () => {
  test("enforces unique super_admin tranbinh25102003 (2510), exclusive account issue/block/delete, 4-tier RBAC, partial group checkout idempotency, photo proof, stayover, carryover & independent blocking issues", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dongvan-rbac-"));
    const dbPath = path.join(tmpDir, "pms.sqlite");
    const srv = createPmsServer({
      dbPath,
      seedOnEmpty: false,
      authRequired: true,
      authPasscode: "AdminPass2026!"
    });

    await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
    const port = srv.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Unique Tổng quản lý (super_admin) account 'tranbinh25102003' exists automatically
      const statusBefore = await httpReq(baseUrl, "/api/auth/status");
      assert.equal(statusBefore.status, 200);
      assert.equal(statusBefore.data.authRequired, true);
      assert.equal(statusBefore.data.authenticated, false);
      const superPub = statusBefore.data.accountsPublic.find((a) => a.username === "tranbinh25102003");
      assert.ok(superPub, "Unique super_admin 'tranbinh25102003' must exist automatically");
      assert.equal(superPub.staffName, "Trần Bình");
      assert.equal(superPub.role, "super_admin");

      // Private super_admin MUST reject legacy shared passcode & wrong passcodes
      const superWrongPass = await httpReq(baseUrl, "/api/auth/login", {
        method: "POST",
        body: { username: "tranbinh25102003", passcode: "AdminPass2026!" }
      });
      assert.equal(superWrongPass.status, 401);

      const superNameWrongPass = await httpReq(baseUrl, "/api/auth/login", {
        method: "POST",
        body: { username: "Trần Bình", passcode: "AdminPass2026!" }
      });
      assert.equal(superNameWrongPass.status, 401);

      // Login as Tổng quản lý Trần Bình with password 2510
      const superLogin = await httpReq(baseUrl, "/api/auth/login", {
        method: "POST",
        body: { username: "tranbinh25102003", passcode: "2510" }
      });
      assert.equal(superLogin.status, 200);
      assert.equal(superLogin.data.user.role, "super_admin");
      assert.equal(superLogin.data.user.staffName, "Trần Bình");
      const superCookie = extractSessionCookie(superLogin.setCookie);
      assert.ok(superCookie.startsWith("pms_session="));

      // Verify super_admin can list accounts and CANNOT be blocked, demoted, deleted, or duplicated
      const listRes = await httpReq(baseUrl, "/api/accounts", { cookie: superCookie });
      assert.equal(listRes.status, 200);
      const superAcc = listRes.data.accounts.find((a) => a.username === "tranbinh25102003");
      assert.ok(superAcc);

      const blockSuper = await httpReq(baseUrl, `/api/accounts/${superAcc.id}`, {
        method: "PATCH",
        cookie: superCookie,
        body: { active: false }
      });
      assert.equal(blockSuper.status, 403);
      assert.equal(blockSuper.data.code, "SUPER_ADMIN_PROTECTED");

      const demoteSuper = await httpReq(baseUrl, `/api/accounts/${superAcc.id}`, {
        method: "PATCH",
        cookie: superCookie,
        body: { role: "manager" }
      });
      assert.equal(demoteSuper.status, 403);
      assert.equal(demoteSuper.data.code, "SUPER_ADMIN_PROTECTED");

      const deleteSuper = await httpReq(baseUrl, `/api/accounts/${superAcc.id}`, {
        method: "DELETE",
        cookie: superCookie,
        body: {}
      });
      assert.equal(deleteSuper.status, 403);
      assert.equal(deleteSuper.data.code, "SUPER_ADMIN_PROTECTED");

      const createSecondSuper = await httpReq(baseUrl, "/api/accounts", {
        method: "POST",
        cookie: superCookie,
        body: { username: "fake_owner", staffName: "Owner 2", role: "super_admin", passcode: "9999" }
      });
      assert.equal(createSecondSuper.status, 403);
      assert.equal(createSecondSuper.data.code, "SUPER_ADMIN_UNIQUE");

      // Tổng quản lý issues regular Manager, Reception & Housekeeping accounts
      const createMgr = await httpReq(baseUrl, "/api/accounts", {
        method: "POST",
        cookie: superCookie,
        body: { username: "quanly1", staffName: "Quản lý Hùng", role: "manager", passcode: "MgrPass123" }
      });
      assert.equal(createMgr.status, 201);
      assert.equal(createMgr.data.account.role, "manager");
      const mgrAccountId = createMgr.data.account.id;

      // Cannot promote regular manager to second super_admin
      const promoteMgr = await httpReq(baseUrl, `/api/accounts/${mgrAccountId}`, {
        method: "PATCH",
        cookie: superCookie,
        body: { role: "super_admin" }
      });
      assert.equal(promoteMgr.status, 403);
      assert.equal(promoteMgr.data.code, "SUPER_ADMIN_UNIQUE");

      const createRec = await httpReq(baseUrl, "/api/accounts", {
        method: "POST",
        cookie: superCookie,
        body: { username: "letan1", staffName: "Lễ tân Mai", role: "reception", passcode: "RecPass123" }
      });
      assert.equal(createRec.status, 201);
      assert.equal(createRec.data.account.role, "reception");

      const createHk = await httpReq(baseUrl, "/api/accounts", {
        method: "POST",
        cookie: superCookie,
        body: { username: "buong1", staffName: "Chị Hoa Buồng", role: "housekeeping", passcode: "HkPass123" }
      });
      assert.equal(createHk.status, 201);
      const hkAccountId = createHk.data.account.id;

      // Login as regular Manager, Reception & Housekeeping
      const mgrLogin = await httpReq(baseUrl, "/api/auth/login", {
        method: "POST",
        body: { username: "quanly1", passcode: "MgrPass123" }
      });
      assert.equal(mgrLogin.status, 200);
      assert.equal(mgrLogin.data.user.role, "manager");
      const mgrCookie = extractSessionCookie(mgrLogin.setCookie);

      // Regular Manager has full operational/costs access, EXCEPT account management is strictly super_admin ONLY!
      const mgrState = await httpReq(baseUrl, "/api/state", { cookie: mgrCookie });
      assert.equal(mgrState.status, 200);
      assert.ok(mgrState.data.operatingCosts, "Regular Manager MUST access operating costs");
      assert.deepEqual(mgrState.data.accounts, [], "Regular Manager MUST NOT receive accounts registry");
      assert.equal((await httpReq(baseUrl, "/api/accounts", { cookie: mgrCookie })).status, 403);
      assert.equal((await httpReq(baseUrl, "/api/accounts", { method: "POST", cookie: mgrCookie, body: { username: "x", staffName: "X", role: "reception", passcode: "1234" } })).status, 403);
      assert.equal((await httpReq(baseUrl, `/api/accounts/${hkAccountId}`, { method: "PATCH", cookie: mgrCookie, body: { active: false } })).status, 403);
      assert.equal((await httpReq(baseUrl, `/api/accounts/${hkAccountId}`, { method: "DELETE", cookie: mgrCookie, body: {} })).status, 403);

      // Super Admin also has full access to operating costs & all system state
      const superState = await httpReq(baseUrl, "/api/state", { cookie: superCookie });
      assert.equal(superState.status, 200);
      assert.ok(superState.data.operatingCosts, "Tổng quản lý MUST access operating costs");
      assert.equal(superState.data.accounts.length, 4);

      const recLogin = await httpReq(baseUrl, "/api/auth/login", {
        method: "POST",
        body: { username: "letan1", passcode: "RecPass123" }
      });
      assert.equal(recLogin.status, 200);
      assert.equal(recLogin.data.user.role, "reception");
      const recCookie = extractSessionCookie(recLogin.setCookie);

      const hkLogin = await httpReq(baseUrl, "/api/auth/login", {
        method: "POST",
        body: { username: "buong1", passcode: "HkPass123" }
      });
      assert.equal(hkLogin.status, 200);
      assert.equal(hkLogin.data.user.role, "housekeeping");
      const hkCookie = extractSessionCookie(hkLogin.setCookie);

      // 2. Reception creates a 2-room group booking (101 & 102)
      const today = Core.getTodayISO();
      const tomorrow = Core.addDaysISO(today, 1);
      const dayAfter = Core.addDaysISO(today, 2);

      const b1Res = await httpReq(baseUrl, "/api/bookings", {
        method: "POST",
        cookie: recCookie,
        body: {
          booking: {
            roomId: "101",
            checkin: today,
            checkout: tomorrow,
            guestName: "Đoàn Khách VIP Nguyễn An",
            phone: "0988777666",
            bookingCode: "GRP-RBAC-01",
            sourceName: "Booking.com",
            totalAmount: 1500000,
            paidAmount: 500000
          }
        }
      });
      assert.equal(b1Res.status, 200);
      const bk101 = b1Res.data.booking;

      const b2Res = await httpReq(baseUrl, "/api/bookings", {
        method: "POST",
        cookie: recCookie,
        body: {
          booking: {
            roomId: "102",
            checkin: today,
            checkout: dayAfter,
            guestName: "Đoàn Khách VIP Nguyễn An",
            phone: "0988777666",
            bookingCode: "GRP-RBAC-01",
            sourceName: "Booking.com",
            totalAmount: 3000000,
            paidAmount: 1000000
          }
        }
      });
      assert.equal(b2Res.status, 200);
      const bk102 = b2Res.data.booking;

      // 3. Strict RBAC matrix checks
      // Reception blocked from Accounts, Operating Costs, Import, Rollback, Reset
      assert.equal((await httpReq(baseUrl, "/api/accounts", { cookie: recCookie })).status, 403);
      assert.equal(
        (await httpReq(baseUrl, "/api/operating-costs", { method: "PUT", cookie: recCookie, body: { operatingCosts: Core.createDefaultOperatingCostsState() } })).status,
        403
      );
      assert.equal((await httpReq(baseUrl, "/api/rollback", { method: "POST", cookie: recCookie, body: {} })).status, 403);
      assert.equal((await httpReq(baseUrl, "/api/reset-sample", { method: "POST", cookie: recCookie, body: {} })).status, 403);

      // Housekeeping sees ZERO guest names, phones, prices, bookings, or costs!
      const hkState = await httpReq(baseUrl, "/api/state", { cookie: hkCookie });
      assert.equal(hkState.status, 200);
      assert.deepEqual(hkState.data.bookings, []);
      assert.deepEqual(hkState.data.auditLogs, []);
      assert.equal(hkState.data.operatingCosts, null);
      const hkStateJson = JSON.stringify(hkState.data);
      assert.equal(hkStateJson.includes("Nguyễn An"), false, "Housekeeping state must NEVER contain guest name");
      assert.equal(hkStateJson.includes("0988777666"), false, "Housekeeping state must NEVER contain guest phone");
      assert.equal(hkStateJson.includes("1500000"), false, "Housekeeping state must NEVER contain room price");
      assert.equal(hkStateJson.includes("GRP-RBAC-01"), false, "Housekeeping state must NEVER contain booking code");

      // Housekeeping blocked from booking write, checkout, task creation, costs, accounts
      assert.equal((await httpReq(baseUrl, "/api/bookings", { method: "POST", cookie: hkCookie, body: { booking: { roomId: "103", checkin: today, checkout: tomorrow, guestName: "Hack" } } })).status, 403);
      assert.equal((await httpReq(baseUrl, `/api/bookings/${bk101.id}/checkout`, { method: "POST", cookie: hkCookie, body: {} })).status, 403);
      assert.equal((await httpReq(baseUrl, "/api/housekeeping/tasks", { method: "POST", cookie: hkCookie, body: { roomId: "103", taskType: "stayover", serviceDate: today } })).status, 403);
      assert.equal((await httpReq(baseUrl, "/api/accounts", { cookie: hkCookie })).status, 403);

      // 4. Partial Group Check-Out + Idempotency (ONLY room 101 checked out -> 1 task; retry -> still 1 task!)
      const co1 = await httpReq(baseUrl, `/api/bookings/${bk101.id}/checkout`, {
        method: "POST",
        cookie: recCookie,
        body: { serviceDate: today }
      });
      assert.equal(co1.status, 200);
      assert.equal(co1.data.idempotentHit, false);
      assert.equal(co1.data.task.roomId, "101");
      assert.equal(co1.data.task.taskType, "checkout");
      assert.equal(co1.data.task.status, "dirty");

      // Double-click / retry check-out -> idempotent (still only 1 task for 101, 0 for 102!)
      const co1Retry = await httpReq(baseUrl, `/api/bookings/${bk101.id}/checkout`, {
        method: "POST",
        cookie: recCookie,
        body: { serviceDate: today }
      });
      assert.equal(co1Retry.status, 200);
      assert.equal(co1Retry.data.idempotentHit, true);
      assert.equal(co1Retry.data.task.id, co1.data.task.id);
      assert.equal(co1Retry.data.housekeepingTasks.filter((t) => t.roomId === "101").length, 1);
      assert.equal(co1Retry.data.housekeepingTasks.filter((t) => t.roomId === "102").length, 0);

      // Verify HK task note contains ZERO guest PII
      const task101 = co1.data.task;
      assert.equal(JSON.stringify(task101).includes("Nguyễn An"), false);
      assert.equal(JSON.stringify(task101).includes("0988777666"), false);

      // 5. Housekeeping flow: dirty -> in_progress -> photo required -> upload -> cleaned
      const startRes = await httpReq(baseUrl, `/api/housekeeping/tasks/${task101.id}/start`, {
        method: "POST",
        cookie: hkCookie,
        body: {}
      });
      assert.equal(startRes.status, 200);
      assert.equal(startRes.data.task.status, "in_progress");
      assert.equal(startRes.data.task.startedBy, "Chị Hoa Buồng");
      assert.ok(startRes.data.task.startedAt);

      // Try completing WITHOUT photo -> rejected 400 PHOTO_REQUIRED
      const compNoPhoto = await httpReq(baseUrl, `/api/housekeeping/tasks/${task101.id}/complete`, {
        method: "POST",
        cookie: hkCookie,
        body: { photoIds: [] }
      });
      assert.equal(compNoPhoto.status, 400);
      assert.equal(compNoPhoto.data.code, "PHOTO_REQUIRED");

      // Try completing with fake photoId -> rejected 400 PHOTO_NOT_FOUND
      const compFakePhoto = await httpReq(baseUrl, `/api/housekeeping/tasks/${task101.id}/complete`, {
        method: "POST",
        cookie: hkCookie,
        body: { photoIds: ["ph_nonexistent"] }
      });
      assert.equal(compFakePhoto.status, 400);
      assert.equal(compFakePhoto.data.code, "PHOTO_NOT_FOUND");

      // Upload real photo -> unauthenticated photo read must be 401; authenticated must be 200 image/png
      const upPhoto = await httpReq(baseUrl, "/api/photos", {
        method: "POST",
        cookie: hkCookie,
        body: { dataUrl: TINY_PNG_DATA_URL, kind: "housekeeping" }
      });
      assert.equal(upPhoto.status, 201);
      const photoId = upPhoto.data.photo.id;

      const unauthPhoto = await httpReq(baseUrl, `/api/photos/${photoId}`);
      assert.equal(unauthPhoto.status, 401);

      const authPhoto = await httpReq(baseUrl, `/api/photos/${photoId}`, { cookie: recCookie });
      assert.equal(authPhoto.status, 200);
      assert.ok(authPhoto.contentType.includes("image/png"));

      // Complete task with verified photoId
      const compOk = await httpReq(baseUrl, `/api/housekeeping/tasks/${task101.id}/complete`, {
        method: "POST",
        cookie: hkCookie,
        body: { photoIds: [photoId], note: "Đã dọn sạch, thay ga gối" }
      });
      assert.equal(compOk.status, 200);
      assert.equal(compOk.data.task.status, "cleaned");
      assert.equal(compOk.data.task.completedBy, "Chị Hoa Buồng");
      assert.equal(compOk.data.task.photos.length, 1);

      // 6. Blocking AC Maintenance Issue persists independently of cleaned room status!
      const issRes = await httpReq(baseUrl, "/api/issues", {
        method: "POST",
        cookie: hkCookie,
        body: {
          roomId: "101",
          taskId: task101.id,
          description: "Điều hòa không mát, chảy nước",
          severity: "urgent",
          blocksRoom: true
        }
      });
      assert.equal(issRes.status, 201);
      const issue101 = issRes.data.issue;
      assert.equal(issue101.status, "open");
      assert.equal(issue101.blocksRoom, true);
      assert.equal(issue101.reportedBy, "Chị Hoa Buồng");

      // Housekeeping CANNOT change issue status to resolved (403)
      const hkPatchIss = await httpReq(baseUrl, `/api/issues/${issue101.id}`, {
        method: "PATCH",
        cookie: hkCookie,
        body: { status: "resolved" }
      });
      assert.equal(hkPatchIss.status, 403);

      // Verify room 101 is simultaneously 'cleaned' AND 'isBlocked: true'
      const recStateWithIssue = await httpReq(baseUrl, "/api/state", { cookie: recCookie });
      const status101 = recStateWithIssue.data.roomStatuses["101"];
      assert.equal(status101.cleanliness, "cleaned");
      assert.equal(status101.isBlocked, true);
      assert.equal(status101.blockingIssues.length, 1);

      // Reception updates issue -> in_progress -> resolved
      const issProg = await httpReq(baseUrl, `/api/issues/${issue101.id}`, {
        method: "PATCH",
        cookie: recCookie,
        body: { status: "in_progress" }
      });
      assert.equal(issProg.status, 200);
      assert.equal(issProg.data.issue.status, "in_progress");

      const issResolved = await httpReq(baseUrl, `/api/issues/${issue101.id}`, {
        method: "PATCH",
        cookie: recCookie,
        body: { status: "resolved" }
      });
      assert.equal(issResolved.status, 200);
      assert.equal(issResolved.data.issue.status, "resolved");
      const recStateAfterResolve = await httpReq(baseUrl, "/api/state", { cookie: recCookie });
      assert.equal(recStateAfterResolve.data.roomStatuses["101"].isBlocked, false);

      // 7. Stayover cleaning keeps guest staying + Carryover unfinished task from yesterday shows today!
      const stayTaskRes = await httpReq(baseUrl, "/api/housekeeping/tasks", {
        method: "POST",
        cookie: recCookie,
        body: { roomId: "102", taskType: "stayover", serviceDate: today, note: "Khách xin thay khăn tắm" }
      });
      assert.equal(stayTaskRes.status, 200);
      await httpReq(baseUrl, `/api/housekeeping/tasks/${stayTaskRes.data.task.id}/start`, { method: "POST", cookie: hkCookie, body: {} });
      const stayComp = await httpReq(baseUrl, `/api/housekeeping/tasks/${stayTaskRes.data.task.id}/complete`, {
        method: "POST",
        cookie: hkCookie,
        body: { photoIds: [photoId] }
      });
      assert.equal(stayComp.status, 200);
      const recStateAfterStay = await httpReq(baseUrl, "/api/state", { cookie: recCookie });
      const freshBk102 = recStateAfterStay.data.bookings.find((b) => b.id === bk102.id);
      assert.equal(freshBk102.checkedOutAt, "", "Completing stayover cleaning MUST keep guest staying (not checked out)");

      // Yesterday unfinished task appears in today's carryover list
      const yesterday = Core.addDaysISO(today, -1);
      const carryRes = await httpReq(baseUrl, "/api/housekeeping/tasks", {
        method: "POST",
        cookie: recCookie,
        body: { roomId: "201", taskType: "checkout", serviceDate: yesterday, note: "Tồn từ hôm qua" }
      });
      assert.equal(carryRes.status, 200);
      const todayList = Core.getHousekeepingTasksForDate(carryRes.data.housekeepingTasks, today);
      const carryTask = todayList.find((t) => t.id === carryRes.data.task.id);
      assert.ok(carryTask, "Unfinished task from yesterday must appear in today's list");
      assert.equal(carryTask.isCarryover, true);

      // 8. Tổng quản lý blocks Housekeeping account -> immediate session revocation (401) & login blocked (403)
      const lockHk = await httpReq(baseUrl, `/api/accounts/${hkAccountId}`, {
        method: "PATCH",
        cookie: superCookie,
        body: { active: false }
      });
      assert.equal(lockHk.status, 200);

      const hkAfterLock = await httpReq(baseUrl, "/api/state", { cookie: hkCookie });
      assert.equal(hkAfterLock.status, 401, "Blocked account cookie must be revoked immediately");

      const hkRelogin = await httpReq(baseUrl, "/api/auth/login", {
        method: "POST",
        body: { username: "buong1", passcode: "HkPass123" }
      });
      assert.equal(hkRelogin.status, 403);
      assert.equal(hkRelogin.data.code, "ACCOUNT_LOCKED");

      // 9. Tổng quản lý permanently deletes accounts -> immediate revocation (401) & removed from DB
      const delHk = await httpReq(baseUrl, `/api/accounts/${hkAccountId}`, {
        method: "DELETE",
        cookie: superCookie,
        body: {}
      });
      assert.equal(delHk.status, 200);
      assert.equal(delHk.data.accounts.some((a) => a.id === hkAccountId), false);

      const hkLoginAfterDel = await httpReq(baseUrl, "/api/auth/login", {
        method: "POST",
        body: { username: "buong1", passcode: "HkPass123" }
      });
      assert.equal(hkLoginAfterDel.status, 401, "Deleted account must NOT be able to log in");

      // Delete active regular Manager -> active manager session immediately revoked (401)
      const delMgr = await httpReq(baseUrl, `/api/accounts/${mgrAccountId}`, {
        method: "DELETE",
        cookie: superCookie,
        body: {}
      });
      assert.equal(delMgr.status, 200);
      const mgrAfterDel = await httpReq(baseUrl, "/api/state", { cookie: mgrCookie });
      assert.equal(mgrAfterDel.status, 401, "Deleted account active session must be revoked immediately");
    } finally {
      await srv.closeAll();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
