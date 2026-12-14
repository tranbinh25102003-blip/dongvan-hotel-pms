#!/usr/bin/env node
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Core = require("../pms-core.js");
const { createSqliteStore } = require("./db.js");
const { createAuthManager, hashPasscodeScrypt } = require("./auth.js");
const { computeAppVersionInfo } = require("./version.js");

const ROOT_DIR = path.resolve(__dirname, "..");
const MAX_BODY_BYTES = 12 * 1024 * 1024; // 12MB safe cap for v5 JSON backup imports with attachments

const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
});

const PUBLIC_FILES = new Set([
  "index.html",
  "styles.css",
  "mobile.css",
  "install-app.js",
  "ops24.js",
  "ops24-ui.js",
  "ta-contracts.js",
  "ta-contracts-ui.js",
  "control-audit.js",
  "controls-ui.js",
  "folio.js",
  "folio-ui.js",
  "pms-core.js",
  "supabase-config.js",
  "pms-supabase.js",
  "pms-client.js",
  "app.js",
  "deposit-holds-ui.js",
  "finance-ui.js",
  "enterprise-report.js",
  "enterprise-ui.js",
  "mobile.js",
  "logo.jpg",
  "apple-touch-icon.png",
  "icon-192.png",
  "icon-512.png",
  "manifest.json",
  "version.json",
  "sw.js"
]);

function getLanUrls(port) {
  const urls = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const info of list || []) {
      if (info.family === "IPv4" && !info.internal) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return urls;
}

function getSecurityHeaders(req, isHttps) {
  const headers = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin"
  };
  if (isHttps) {
    headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains";
  }
  return headers;
}

function sendJson(res, statusCode, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Payload vượt quá giới hạn cho phép (6MB)."), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("Dữ liệu JSON gửi lên không hợp lệ."), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function createPmsServer(options = {}) {
  const dbPath = options.dbPath || process.env.PMS_DB_PATH || path.join(ROOT_DIR, "data", "hotel-pms.sqlite");
  // Production safety: never silently overwrite or seed sample bookings in NODE_ENV=production unless explicitly requested
  const defaultSeedOnEmpty = process.env.PMS_SEED_ON_EMPTY !== undefined
    ? process.env.PMS_SEED_ON_EMPTY !== "false"
    : process.env.NODE_ENV !== "production";
  const seedOnEmpty = options.seedOnEmpty !== undefined ? options.seedOnEmpty : defaultSeedOnEmpty;

  const store = createSqliteStore(dbPath, { seedOnEmpty });
  const versionInfo = computeAppVersionInfo(ROOT_DIR, {
    appVersion: options.appVersion,
    buildId: options.buildId
  });
  const auth = createAuthManager({
    store,
    authRequired: options.authRequired,
    passcode: options.authPasscode,
    managerPasscode: options.managerPasscode,
    superAdminPasscode: options.superAdminPasscode,
    users: options.authUsers,
    sessionSecret: options.sessionSecret,
    sessionTtlSec: options.sessionTtlSec
  });

  // Track SSE subscribers with role & userId so housekeeping never receives booking PII events
  // and locked accounts are disconnected immediately!
  const sseClients = new Set(); // { res, role, userId }

  const HK_ALLOWED_ACTIONS = new Set([
    "CHECKOUT",
    "HK_TASK_CREATE",
    "HK_TASK_START",
    "HK_TASK_COMPLETE",
    "ISSUE_CREATE",
    "ISSUE_UPDATE"
  ]);

  function broadcastEvent(eventName, data) {
    for (const client of [...sseClients]) {
      try {
        let payload = data;
        if (eventName === "state_changed" && client.role === "housekeeping") {
          if (!data || !HK_ALLOWED_ACTIONS.has(data.action)) {
            continue;
          }
          // Strip any bookingId/guestName/financial fields before forwarding to housekeeping
          payload = {
            storeVersion: data.storeVersion,
            action: data.action,
            roomId: data.roomId || "",
            taskId: data.taskId || "",
            issueId: data.issueId || "",
            actor: data.actor || "",
            ts: data.ts || new Date().toISOString()
          };
        }
        client.res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function disconnectSseForUser(userId) {
    if (!userId) return;
    for (const client of [...sseClients]) {
      if (client.userId === userId) {
        try { client.res.end(); } catch {}
        sseClients.delete(client);
      }
    }
  }

  // Heartbeat keeps Wi-Fi/4G/5G SSE connections alive across proxies and mobile NATs
  const heartbeat = setInterval(() => {
    for (const client of [...sseClients]) {
      try {
        client.res.write(`: ping ${Date.now()}\n\n`);
      } catch {
        sseClients.delete(client);
      }
    }
  }, 15000);
  if (typeof heartbeat.unref === "function") heartbeat.unref();

  function requireAuth(req, res, secHeaders) {
    if (auth.authRequired && !auth.isConfigured()) {
      sendJson(res, 503, {
        ok: false,
        code: "AUTH_NOT_CONFIGURED",
        error: "Máy chủ vận hành chưa được cấu hình mật khẩu đăng nhập (PMS_AUTH_PASSCODE)."
      }, secHeaders);
      return null;
    }
    const session = auth.getSession(req);
    if (!session) {
      sendJson(res, 401, {
        ok: false,
        code: "AUTH_REQUIRED",
        error: "Vui lòng đăng nhập tài khoản Dongvan Hotel để tiếp tục."
      }, secHeaders);
      return null;
    }
    return session;
  }

  function requirePermission(req, res, secHeaders, permission) {
    const session = requireAuth(req, res, secHeaders);
    if (!session) return null;
    if (!Core.hasPermission(session.role, permission)) {
      sendJson(res, 403, {
        ok: false,
        code: "FORBIDDEN",
        error: "Tài khoản của bạn không có quyền thực hiện thao tác hoặc xem dữ liệu này."
      }, secHeaders);
      return null;
    }
    return session;
  }

  function parseBase64DataUrl(dataUrl) {
    const raw = String(dataUrl || "").trim();
    const m = raw.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!m) return null;
    return {
      mimeType: m[1].toLowerCase(),
      buffer: Buffer.from(m[2].replace(/\s+/g, ""), "base64")
    };
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = urlObj.pathname;
    const secHeaders = getSecurityHeaders(req, auth.isHttpsRequest(req));

    try {
      // 1. Public Health Check (no guest PII — safe for Render/Fly/Docker load balancers)
      if (req.method === "GET" && pathname === "/api/health") {
        const health = store.runHealthCheck();
        return sendJson(res, health.ok ? 200 : 503, {
          ...health,
          appVersion: versionInfo.appVersion,
          buildId: versionInfo.buildId,
          startedAt: versionInfo.startedAt,
          authRequired: auth.authRequired,
          authConfigured: auth.isConfigured()
        }, secHeaders);
      }

      // 2. Public App Version Endpoint (enables fast safe A -> B live auto-updates on PC & Mobile)
      if (req.method === "GET" && pathname === "/api/version") {
        return sendJson(res, 200, {
          ok: true,
          appVersion: versionInfo.appVersion,
          buildId: versionInfo.buildId,
          startedAt: versionInfo.startedAt
        }, secHeaders);
      }

      // 3. Auth Status Check
      if (req.method === "GET" && pathname === "/api/auth/status") {
        const session = auth.getSession(req);
        return sendJson(res, 200, {
          ok: true,
          authRequired: auth.authRequired,
          authConfigured: auth.isConfigured(),
          authenticated: Boolean(session),
          user: session ? { id: session.userId || session.id || "", username: session.username || session.staffName, staffName: session.staffName, role: Core.normalizeRole(session.role) } : null,
          staffList: auth.listStaffNames(),
          accountsPublic: auth.listPublicAccounts(),
          appVersion: versionInfo.appVersion,
          buildId: versionInfo.buildId
        }, secHeaders);
      }

      // 4. Auth Login
      if (req.method === "POST" && pathname === "/api/auth/login") {
        if (!auth.verifySameOrigin(req)) {
          return sendJson(res, 403, { ok: false, code: "ORIGIN_MISMATCH", error: "Yêu cầu không hợp lệ (Origin mismatch)." }, secHeaders);
        }
        const body = await readJsonBody(req);
        const resAuth = auth.authenticate(req, {
          username: body && body.username,
          staffName: body && body.staffName,
          passcode: body && body.passcode
        });
        if (!resAuth.ok) {
          return sendJson(res, resAuth.status || 401, resAuth, secHeaders);
        }
        const headers = { ...secHeaders };
        if (auth.authRequired) {
          headers["Set-Cookie"] = auth.buildSessionCookie(req, resAuth.user);
        }
        return sendJson(res, 200, {
          ok: true,
          user: resAuth.user,
          appVersion: versionInfo.appVersion,
          buildId: versionInfo.buildId
        }, headers);
      }

      // 5. Auth Logout
      if (req.method === "POST" && pathname === "/api/auth/logout") {
        const headers = { ...secHeaders, "Set-Cookie": auth.buildClearCookie(req) };
        return sendJson(res, 200, { ok: true }, headers);
      }

      // --- PROTECTED API & SSE ROUTES (require valid login when authRequired=true) ---

      // 6. Role-Filtered State Snapshot (housekeeping receives ZERO guest PII/bookings/prices!)
      if (req.method === "GET" && pathname === "/api/state") {
        const session = requireAuth(req, res, secHeaders);
        if (!session) return;
        const snapshot = store.getStateForRole(session.role, session);
        return sendJson(res, 200, {
          ...snapshot,
          appVersion: versionInfo.appVersion,
          buildId: versionInfo.buildId,
          user: { id: session.userId || session.id || "", username: session.username || session.staffName, staffName: session.staffName, role: Core.normalizeRole(session.role) }
        }, secHeaders);
      }

      // 7. Real-time Server-Sent Events (SSE) — protected by same auth session & filtered by role!
      if (req.method === "GET" && pathname === "/api/events") {
        const session = requireAuth(req, res, secHeaders);
        if (!session) return;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          "Connection": "keep-alive",
          "X-Accel-Buffering": "no",
          ...secHeaders
        });
        const current = store.getStateForRole(session.role, session);
        res.write(`event: connected\ndata: ${JSON.stringify({
          storeVersion: current.storeVersion,
          serverTime: current.serverTime,
          appVersion: versionInfo.appVersion,
          buildId: versionInfo.buildId,
          role: Core.normalizeRole(session.role)
        })}\n\n`);
        const entry = { res, role: Core.normalizeRole(session.role), userId: session.userId || session.id || "" };
        sseClients.add(entry);
        req.on("close", () => {
          sseClients.delete(entry);
        });
        return;
      }

      // Same-origin guard on all mutating API endpoints
      if (pathname.startsWith("/api/") && (req.method === "POST" || req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE")) {
        if (!auth.verifySameOrigin(req)) {
          return sendJson(res, 403, { ok: false, code: "ORIGIN_MISMATCH", error: "Yêu cầu không hợp lệ (Origin mismatch)." }, secHeaders);
        }
      }

      // 8. Create or Update Booking (manager & reception ONLY)
      if (req.method === "POST" && pathname === "/api/bookings") {
        const session = requirePermission(req, res, secHeaders, "bookings:write");
        if (!session) return;
        const body = await readJsonBody(req);
        const payload = body && body.booking ? body.booking : body;
        const opts = {
          expectedRevision: body && body.expectedRevision !== undefined ? body.expectedRevision : undefined,
          idempotencyKey: (body && body.idempotencyKey) || req.headers["x-idempotency-key"] || undefined,
          actorName: session.staffName
        };
        const result = store.saveBooking(payload, opts);
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        if (!result.idempotentHit) {
          broadcastEvent("state_changed", {
            storeVersion: result.storeVersion,
            action: result.isUpdate ? "UPDATE" : "CREATE",
            bookingId: result.booking.id,
            roomId: result.booking.roomId,
            revision: result.booking.revision,
            actor: session.staffName,
            ts: new Date().toISOString()
          });
        }
        return sendJson(res, 200, result, secHeaders);
      }

      // 8b. Atomic Room Check-Out -> Idempotent Housekeeping Task (manager & reception ONLY)
      const checkoutMatch = pathname.match(/^\/api\/bookings\/([^/]+)\/checkout$/);
      if (req.method === "POST" && checkoutMatch) {
        const session = requirePermission(req, res, secHeaders, "bookings:checkout");
        if (!session) return;
        const bookingId = decodeURIComponent(checkoutMatch[1]);
        const body = await readJsonBody(req);
        const result = store.checkoutBooking(bookingId, {
          actorName: session.staffName,
          serviceDate: body && body.serviceDate
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        if (!result.idempotentHit) {
          broadcastEvent("state_changed", {
            storeVersion: result.storeVersion,
            action: "CHECKOUT",
            roomId: result.task ? result.task.roomId : "",
            taskId: result.task ? result.task.id : "",
            actor: session.staffName,
            ts: new Date().toISOString()
          });
        }
        return sendJson(res, 200, result, secHeaders);
      }

      // 8c. Deposit Waitlist Holds (Chờ cọc nhiều đoàn — manager & reception ONLY; strictly blocked for housekeeping)
      if (req.method === "POST" && pathname === "/api/holds") {
        const session = requirePermission(req, res, secHeaders, "bookings:write");
        if (!session) return;
        const body = await readJsonBody(req);
        const payload = body && body.hold ? body.hold : body;
        const result = store.saveDepositHold(payload, { actorName: session.staffName });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: result.isUpdate ? "HOLD_UPDATE" : "HOLD_CREATE",
          holdId: result.hold.id,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      const holdPromoteMatch = pathname.match(/^\/api\/holds\/([^/]+)\/promote$/);
      if (req.method === "POST" && holdPromoteMatch) {
        const session = requirePermission(req, res, secHeaders, "bookings:write");
        if (!session) return;
        const holdId = decodeURIComponent(holdPromoteMatch[1]);
        const result = store.promoteDepositHold(holdId, { actorName: session.staffName });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        if (!result.idempotentHit) {
          broadcastEvent("state_changed", {
            storeVersion: result.storeVersion,
            action: "HOLD_PROMOTE",
            holdId: result.hold.id,
            actor: session.staffName,
            ts: new Date().toISOString()
          });
        }
        return sendJson(res, 200, result, secHeaders);
      }

      const holdDelMatch = pathname.match(/^\/api\/holds\/([^/]+)$/);
      if (req.method === "DELETE" && holdDelMatch) {
        const session = requirePermission(req, res, secHeaders, "bookings:write");
        if (!session) return;
        const holdId = decodeURIComponent(holdDelMatch[1]);
        const result = store.deleteDepositHold(holdId, { actorName: session.staffName });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "HOLD_DELETE",
          holdId,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      // 9. Delete Booking (manager & reception ONLY)
      const delMatch = pathname.match(/^\/api\/bookings\/([^/]+)$/);
      if (req.method === "DELETE" && delMatch) {
        const session = requirePermission(req, res, secHeaders, "bookings:write");
        if (!session) return;
        const bookingId = decodeURIComponent(delMatch[1]);
        const body = await readJsonBody(req);
        const expectedRev = body && body.expectedRevision !== undefined
          ? body.expectedRevision
          : (urlObj.searchParams.has("expectedRevision") ? Number(urlObj.searchParams.get("expectedRevision")) : undefined);
        const result = store.deleteBooking(bookingId, { expectedRevision: expectedRev, actorName: session.staffName });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "DELETE",
          bookingId,
          roomId: result.deleted ? result.deleted.roomId : "",
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      // 10a. Export Unified Versioned Backup JSON (manager ONLY — RBAC admin:backup, scrubbed of secrets)
      if (req.method === "GET" && pathname === "/api/backup/export") {
        const session = requirePermission(req, res, secHeaders, "admin:backup");
        if (!session) return;
        const source = urlObj.searchParams.get("source") || "server";
        const payload = store.exportUnifiedBackup({
          source,
          exportedBy: session.staffName || session.username || ""
        });
        return sendJson(res, 200, { ok: true, backup: payload }, secHeaders);
      }

      // 10b. Inspect Backup JSON Preview Before Restore (manager ONLY — checks target media_photos availability)
      if (req.method === "POST" && pathname === "/api/import/preview") {
        const session = requirePermission(req, res, secHeaders, "admin:restore");
        if (!session) return;
        const body = await readJsonBody(req);
        const rawPayload = body && body.rawPayload !== undefined ? body.rawPayload : body;
        const result = store.inspectImportPreview(rawPayload);
        return sendJson(res, result.ok ? 200 : (result.status || 400), result, secHeaders);
      }

      // 10. Validated Atomic JSON Restore / Import (manager ONLY)
      if (req.method === "POST" && pathname === "/api/import") {
        const session = requirePermission(req, res, secHeaders, "admin:restore");
        if (!session) return;
        const body = await readJsonBody(req);
        const rawPayload = body && body.rawPayload !== undefined ? body.rawPayload : body;
        const result = store.restoreFromImport(rawPayload, {
          actorName: session.staffName || session.username || ""
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "RESTORE",
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      // 11. Rollback Last Change (manager ONLY)
      if (req.method === "POST" && pathname === "/api/rollback") {
        const session = requirePermission(req, res, secHeaders, "admin:restore");
        if (!session) return;
        const result = store.rollbackLastChange();
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "ROLLBACK",
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      // 12. Restore Specific Auto-Backup Snapshot (manager ONLY)
      const snapMatch = pathname.match(/^\/api\/autobackups\/([^/]+)\/restore$/);
      if (req.method === "POST" && snapMatch) {
        const session = requirePermission(req, res, secHeaders, "admin:restore");
        if (!session) return;
        const snapshotId = decodeURIComponent(snapMatch[1]);
        const result = store.restoreFromAutoBackup(snapshotId);
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "AUTOBACKUP_RESTORE",
          snapshotId,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      // 13. Reset to Sample Bookings (manager ONLY, blocked in production unless explicitly allowed)
      if (req.method === "POST" && pathname === "/api/reset-sample") {
        const session = requirePermission(req, res, secHeaders, "admin:reset");
        if (!session) return;
        if (process.env.NODE_ENV === "production" && process.env.PMS_ALLOW_SAMPLE_RESET !== "true" && options.allowSampleReset !== true) {
          return sendJson(res, 403, {
            ok: false,
            code: "SAMPLE_RESET_DISABLED",
            error: "Chức năng ghi đè dữ liệu mẫu đã bị khóa trên bản vận hành để bảo vệ sổ thật."
          }, secHeaders);
        }
        const body = await readJsonBody(req);
        const result = store.resetToSample(body && body.baseDateISO);
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "RESET_SAMPLE",
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      // 13b. Operating Costs & COGS (manager ONLY!)
      if (req.method === "GET" && pathname === "/api/operating-costs") {
        const session = requirePermission(req, res, secHeaders, "costs:read");
        if (!session) return;
        return sendJson(res, 200, { ok: true, operatingCosts: store.getOperatingCosts() }, secHeaders);
      }

      if (req.method === "PUT" && pathname === "/api/operating-costs") {
        const session = requirePermission(req, res, secHeaders, "costs:write");
        if (!session) return;
        const body = await readJsonBody(req);
        const result = store.saveOperatingCosts(body && (body.operatingCosts || body));
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "COSTS_UPDATE",
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      // 13b-2. Phase 1 Finance & Accounting APIs (Thu tiền, Công nợ & Sổ quỹ)
      if (req.method === "GET" && pathname === "/api/finance/state") {
        const session = requirePermission(req, res, secHeaders, "finance:ar_read");
        if (!session) return;
        return sendJson(res, 200, {
          ok: true,
          financeState: store.getFinanceStateForRole(session.role, session),
          storeVersion: store.getStateForRole(session.role, session).storeVersion
        }, secHeaders);
      }

      const finIdemMatch = pathname.match(/^\/api\/finance\/idempotency\/([^/]+)$/);
      if (req.method === "GET" && finIdemMatch) {
        const session = requirePermission(req, res, secHeaders, "finance:collect");
        if (!session) return;
        const key = decodeURIComponent(finIdemMatch[1]);
        const result = store.lookupFinanceByIdempotency(key);
        return sendJson(res, 200, result, secHeaders);
      }

      if (req.method === "POST" && pathname === "/api/finance/transactions") {
        const body = await readJsonBody(req);
        const txType = body && body.txType ? String(body.txType) : "customer_payment";
        const neededPerm = txType === "customer_refund"
          ? "finance:approve_refund"
          : txType === "balance_adjustment"
            ? "finance:approve_adjustment"
            : "finance:collect";
        const session = requirePermission(req, res, secHeaders, neededPerm);
        if (!session) return;
        const allowTestClock = process.env.PMS_ALLOW_TEST_CLOCK === "true";
        const result = store.recordFinanceTransaction(body, {
          actorName: session.staffName,
          actorUsername: session.username || "",
          actorRole: session.role,
          actor: session,
          idempotencyKey: (body && body.idempotencyKey) || req.headers["x-idempotency-key"] || undefined,
          expectedBalance: body && body.expectedBalance !== undefined ? body.expectedBalance : undefined,
          nowISO: allowTestClock && body && body._testNowISO ? body._testNowISO : undefined
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        if (!result.idempotentReplay) {
          broadcastEvent("state_changed", {
            storeVersion: result.storeVersion,
            action: "FINANCE_TX",
            voucherCode: result.transaction && result.transaction.voucherCode,
            actor: session.staffName,
            ts: new Date().toISOString()
          });
        }
        return sendJson(res, result.idempotentReplay ? 200 : 201, result, secHeaders);
      }

      if (req.method === "POST" && pathname === "/api/finance/transfers") {
        const session = requirePermission(req, res, secHeaders, "finance:transfer");
        if (!session) return;
        const body = await readJsonBody(req);
        const result = store.transferBetweenFunds(body, {
          actorName: session.staffName,
          actorRole: session.role,
          idempotencyKey: (body && body.idempotencyKey) || req.headers["x-idempotency-key"] || undefined
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        if (!result.idempotentReplay) {
          broadcastEvent("state_changed", {
            storeVersion: result.storeVersion,
            action: "FINANCE_TRANSFER",
            voucherCode: result.transaction && result.transaction.voucherCode,
            actor: session.staffName,
            ts: new Date().toISOString()
          });
        }
        return sendJson(res, result.idempotentReplay ? 200 : 201, result, secHeaders);
      }

      if (req.method === "POST" && pathname === "/api/finance/opening-balance") {
        const session = requirePermission(req, res, secHeaders, "finance:opening_balance");
        if (!session) return;
        const body = await readJsonBody(req);
        const result = store.setFundOpeningBalance(body, {
          actorName: session.staffName,
          actorRole: session.role
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "FINANCE_OPENING_BALANCE",
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      const finRecMatch = pathname.match(/^\/api\/finance\/transactions\/([^/]+)\/reconcile$/);
      if (req.method === "PATCH" && finRecMatch) {
        const session = requirePermission(req, res, secHeaders, "finance:reconcile");
        if (!session) return;
        const txId = decodeURIComponent(finRecMatch[1]);
        const body = await readJsonBody(req);
        const result = store.reconcileFinanceTransaction(txId, body, {
          actorName: session.staffName,
          actorRole: session.role
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "FINANCE_RECONCILE",
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      if (req.method === "POST" && pathname === "/api/finance/reconcile-check") {
        const session = requirePermission(req, res, secHeaders, "finance:reconcile");
        if (!session) return;
        const body = await readJsonBody(req);
        const result = store.saveFundReconciliationCheck(body, {
          actorName: session.staffName,
          actorRole: session.role
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "FINANCE_RECONCILE_CHECK",
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      if (req.method === "POST" && pathname === "/api/finance/migrate-legacy") {
        const session = requirePermission(req, res, secHeaders, "admin:backup");
        if (!session) return;
        const body = await readJsonBody(req);
        const result = store.migrateLegacyPayments({
          actorName: session.staffName,
          actorRole: session.role,
          dryRun: Boolean(body && body.dryRun)
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        if (!result.dryRun && result.createdCount > 0) {
          broadcastEvent("state_changed", {
            storeVersion: result.storeVersion,
            action: "FINANCE_LEGACY_MIGRATE",
            actor: session.staffName,
            ts: new Date().toISOString()
          });
        }
        return sendJson(res, 200, result, secHeaders);
      }

      if (req.method === "POST" && pathname === "/api/finance/sync-logs") {
        const session = requirePermission(req, res, secHeaders, "finance:collect");
        if (!session) return;
        const body = await readJsonBody(req);
        const result = store.appendFinanceSyncLog({
          ...(body || {}),
          operator: session.staffName
        });
        return sendJson(res, 200, result, secHeaders);
      }

      const cancelMatch = pathname.match(/^\/api\/bookings\/([^/]+)\/cancel$/);
      if (req.method === "POST" && cancelMatch) {
        const session = requirePermission(req, res, secHeaders, "bookings:write");
        if (!session) return;
        const bookingId = decodeURIComponent(cancelMatch[1]);
        const body = await readJsonBody(req);
        const result = store.cancelBookingWithDeposit(bookingId, body, {
          actorName: session.staffName,
          actorRole: session.role
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "BOOKING_CANCEL",
          bookingId,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      const chargesMatch = pathname.match(/^\/api\/bookings\/([^/]+)\/charges$/);
      if (req.method === "POST" && chargesMatch) {
        const session = requirePermission(req, res, secHeaders, "bookings:write");
        if (!session) return;
        const bookingId = decodeURIComponent(chargesMatch[1]);
        const body = await readJsonBody(req);
        const result = store.updateBookingCharges(bookingId, body, {
          actorName: session.staffName,
          actorRole: session.role
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "BOOKING_CHARGES_UPDATE",
          bookingId,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      // Phase 2: Supplier Invoices & Accounts Payable REST API (Manager / Super Admin ONLY)
      if (req.method === "POST" && pathname === "/api/finance/supplier-invoices") {
        const session = requirePermission(req, res, secHeaders, "finance:payables_write");
        if (!session) return;
        const body = await readJsonBody(req);
        const result = store.saveSupplierInvoice(body, {
          actorName: session.staffName,
          actorRole: session.role
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "SUPPLIER_INVOICE_SAVE",
          invoiceId: result.invoice.id,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 201, result, secHeaders);
      }

      const supInvMatch = pathname.match(/^\/api\/finance\/supplier-invoices\/([^/]+)$/);
      if (req.method === "PUT" && supInvMatch) {
        const session = requirePermission(req, res, secHeaders, "finance:payables_write");
        if (!session) return;
        const invoiceId = decodeURIComponent(supInvMatch[1]);
        const body = await readJsonBody(req);
        const result = store.saveSupplierInvoice({ ...(body || {}), id: invoiceId }, {
          actorName: session.staffName,
          actorRole: session.role
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "SUPPLIER_INVOICE_UPDATE",
          invoiceId,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      if (req.method === "DELETE" && supInvMatch) {
        const session = requirePermission(req, res, secHeaders, "finance:payables_write");
        if (!session) return;
        const invoiceId = decodeURIComponent(supInvMatch[1]);
        const result = store.deleteSupplierInvoice(invoiceId, {
          actorName: session.staffName,
          actorRole: session.role
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "SUPPLIER_INVOICE_DELETE",
          invoiceId,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      const supPayMatch = pathname.match(/^\/api\/finance\/supplier-invoices\/([^/]+)\/payments$/);
      if (req.method === "POST" && supPayMatch) {
        const session = requirePermission(req, res, secHeaders, "finance:payables_pay");
        if (!session) return;
        const invoiceId = decodeURIComponent(supPayMatch[1]);
        const body = await readJsonBody(req);
        const headerIdem = String(req.headers["x-idempotency-key"] || "").trim();
        const result = store.paySupplierInvoice(invoiceId, body, {
          actorName: session.staffName,
          actorRole: session.role,
          idempotencyKey: headerIdem || (body && body.idempotencyKey)
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        if (!result.idempotentReplay) {
          broadcastEvent("state_changed", {
            storeVersion: result.storeVersion,
            action: "SUPPLIER_PAYMENT",
            invoiceId,
            voucherCode: result.transaction.voucherCode,
            actor: session.staffName,
            ts: new Date().toISOString()
          });
        }
        return sendJson(res, result.idempotentReplay ? 200 : 201, result, secHeaders);
      }

      // Phase 3 (v1.8.0): Front Desk Cash Shift Handover REST API (Giao ca lễ tân)
      const shiftIdemMatch = pathname.match(/^\/api\/finance\/shifts\/by-idempotency\/([^/]+)$/);
      if (req.method === "GET" && (shiftIdemMatch || pathname === "/api/finance/shifts/by-idempotency")) {
        const session = requirePermission(req, res, secHeaders, "finance:shift_read");
        if (!session) return;
        const key = shiftIdemMatch
          ? decodeURIComponent(shiftIdemMatch[1])
          : String(urlObj.searchParams.get("key") || "").trim();
        const result = store.getCashShiftByIdempotency(key, {
          actorName: session.staffName,
          actorUsername: session.username || "",
          actorRole: session.role,
          actor: session
        });
        return sendJson(res, result.ok ? 200 : (result.status || 400), result, secHeaders);
      }

      if (req.method === "POST" && pathname === "/api/finance/shifts/open") {
        const session = requirePermission(req, res, secHeaders, "finance:shift_write");
        if (!session) return;
        const body = await readJsonBody(req);
        const allowTestClock = process.env.PMS_ALLOW_TEST_CLOCK === "true";
        const result = store.openCashShift(body, {
          actorName: session.staffName,
          actorUsername: session.username || "",
          actorRole: session.role,
          actor: session,
          idempotencyKey: (body && body.idempotencyKey) || req.headers["x-idempotency-key"] || undefined,
          nowISO: allowTestClock && body && body._testNowISO ? body._testNowISO : undefined
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        if (!result.idempotentReplay) {
          broadcastEvent("state_changed", {
            storeVersion: result.storeVersion,
            action: "SHIFT_OPEN",
            shiftId: result.shift.id,
            shiftCode: result.shift.shiftCode,
            actor: session.staffName,
            ts: new Date().toISOString()
          });
        }
        return sendJson(res, result.idempotentReplay ? 200 : 201, result, secHeaders);
      }

      const shiftCloseMatch = pathname.match(/^\/api\/finance\/shifts\/([^/]+)\/close$/);
      if (req.method === "POST" && shiftCloseMatch) {
        const session = requirePermission(req, res, secHeaders, "finance:shift_write");
        if (!session) return;
        const shiftId = decodeURIComponent(shiftCloseMatch[1]);
        const body = await readJsonBody(req);
        const allowTestClock = process.env.PMS_ALLOW_TEST_CLOCK === "true";
        const result = store.closeCashShift(shiftId, body, {
          actorName: session.staffName,
          actorUsername: session.username || "",
          actorRole: session.role,
          actor: session,
          idempotencyKey: (body && body.idempotencyKey) || req.headers["x-idempotency-key"] || undefined,
          nowISO: allowTestClock && body && body._testNowISO ? body._testNowISO : undefined
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        if (!result.idempotentReplay) {
          broadcastEvent("state_changed", {
            storeVersion: result.storeVersion,
            action: "SHIFT_CLOSE",
            shiftId: result.shift.id,
            shiftCode: result.shift.shiftCode,
            actor: session.staffName,
            ts: new Date().toISOString()
          });
        }
        return sendJson(res, 200, result, secHeaders);
      }

      const shiftConfirmMatch = pathname.match(/^\/api\/finance\/shifts\/([^/]+)\/confirm$/);
      if (req.method === "POST" && shiftConfirmMatch) {
        const session = requirePermission(req, res, secHeaders, "finance:shift_write");
        if (!session) return;
        const shiftId = decodeURIComponent(shiftConfirmMatch[1]);
        const body = await readJsonBody(req);
        const allowTestClock = process.env.PMS_ALLOW_TEST_CLOCK === "true";
        const result = store.confirmCashShift(shiftId, body, {
          actorName: session.staffName,
          actorUsername: session.username || "",
          actorRole: session.role,
          actor: session,
          idempotencyKey: (body && body.idempotencyKey) || req.headers["x-idempotency-key"] || undefined,
          nowISO: allowTestClock && body && body._testNowISO ? body._testNowISO : undefined
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        if (!result.idempotentReplay) {
          broadcastEvent("state_changed", {
            storeVersion: result.storeVersion,
            action: "SHIFT_CONFIRM",
            shiftId: result.shift.id,
            shiftCode: result.shift.shiftCode,
            nextShiftId: result.nextShift ? result.nextShift.id : "",
            actor: session.staffName,
            ts: new Date().toISOString()
          });
        }
        return sendJson(res, 200, result, secHeaders);
      }

      const shiftResolveMatch = pathname.match(/^\/api\/finance\/shifts\/([^/]+)\/resolve$/);
      if (req.method === "POST" && shiftResolveMatch) {
        const session = requirePermission(req, res, secHeaders, "finance:shift_manage");
        if (!session) return;
        const shiftId = decodeURIComponent(shiftResolveMatch[1]);
        const body = await readJsonBody(req);
        const result = store.resolveCashShiftDiscrepancy(shiftId, body, {
          actorName: session.staffName,
          actorUsername: session.username || "",
          actorRole: session.role,
          actor: session,
          idempotencyKey: (body && body.idempotencyKey) || req.headers["x-idempotency-key"] || undefined
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "SHIFT_DISCREPANCY_RESOLVED",
          shiftId: result.shift.id,
          shiftCode: result.shift.shiftCode,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      // v2.1.0: Daily Cash Close REST API (Chốt sổ quỹ cuối ngày)
      if (req.method === "POST" && pathname === "/api/finance/day-close") {
        const session = requirePermission(req, res, secHeaders, "reports:management");
        if (!session) return;
        const body = await readJsonBody(req);
        const result = store.dayClose(body && body.day, body ? body.expected : null, {
          actorName: session.staffName,
          actorUsername: session.username || "",
          actorRole: session.role
        });
        if (!result.ok) return sendJson(res, result.status || 400, result, secHeaders);
        if (result.closed && result.storeVersion) {
          broadcastEvent("state_changed", {
            storeVersion: result.storeVersion,
            action: "DAY_CLOSE",
            day: body && body.day,
            actor: session.staffName,
            ts: new Date().toISOString()
          });
        }
        return sendJson(res, 200, result, secHeaders);
      }

      // MỐC 3–5 (v2.0.0): Enterprise General Ledger REST API (Sổ cái, đồng bộ PMS, nhập JSON, khóa kỳ)
      if (req.method === "GET" && pathname === "/api/gl/state") {
        const session = requirePermission(req, res, secHeaders, "reports:management");
        if (!session) return;
        const enterpriseGlState = store.getEnterpriseGlState(session.role);
        return sendJson(res, 200, { ok: true, enterpriseGlState, storeVersion: store.getState().storeVersion }, secHeaders);
      }

      if (req.method === "POST" && pathname === "/api/gl/setup") {
        const session = requirePermission(req, res, secHeaders, "reports:management");
        if (!session) return;
        const body = await readJsonBody(req);
        const result = store.saveEnterpriseGlSetup(body, {
          actorName: session.staffName,
          actorUsername: session.username || "",
          actorRole: session.role
        });
        if (!result.ok) return sendJson(res, result.status || 400, result, secHeaders);
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "GL_SETUP_SAVE",
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      if (req.method === "POST" && pathname === "/api/gl/entries") {
        const session = requirePermission(req, res, secHeaders, "reports:management");
        if (!session) return;
        const body = await readJsonBody(req);
        const result = store.postGlJournalEntry(body, {
          actorName: session.staffName,
          actorUsername: session.username || "",
          actorRole: session.role
        });
        if (!result.ok) return sendJson(res, result.status || 400, result, secHeaders);
        if (!result.idempotentReplay) {
          broadcastEvent("state_changed", {
            storeVersion: result.storeVersion,
            action: "GL_POST_ENTRY",
            entryId: result.entry.id,
            voucherNo: result.entry.voucherNo,
            actor: session.staffName,
            ts: new Date().toISOString()
          });
        }
        return sendJson(res, result.idempotentReplay ? 200 : 201, result, secHeaders);
      }

      const glReverseMatch = pathname.match(/^\/api\/gl\/entries\/([^/]+)\/reverse$/);
      if (req.method === "POST" && glReverseMatch) {
        const session = requirePermission(req, res, secHeaders, "reports:management");
        if (!session) return;
        const entryId = decodeURIComponent(glReverseMatch[1]);
        const body = await readJsonBody(req);
        const result = store.reverseGlJournalEntry(entryId, body, {
          actorName: session.staffName,
          actorUsername: session.username || "",
          actorRole: session.role
        });
        if (!result.ok) return sendJson(res, result.status || 400, result, secHeaders);
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "GL_REVERSE_ENTRY",
          entryId,
          reversalEntryId: result.reversalEntry.id,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      if (req.method === "POST" && pathname === "/api/gl/import") {
        const session = requirePermission(req, res, secHeaders, "reports:management");
        if (!session) return;
        const body = await readJsonBody(req);
        const result = store.importGlJournal(body, {
          actorName: session.staffName,
          actorUsername: session.username || "",
          actorRole: session.role
        });
        if (!result.ok) return sendJson(res, result.status || 400, result, secHeaders);
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "GL_IMPORT_JOURNAL",
          insertedCount: result.insertedCount,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      if (req.method === "POST" && pathname === "/api/gl/sync-pms") {
        const session = requirePermission(req, res, secHeaders, "reports:management");
        if (!session) return;
        const body = await readJsonBody(req);
        const result = store.syncPmsToGl(body, {
          actorName: session.staffName,
          actorUsername: session.username || "",
          actorRole: session.role
        });
        if (!result.ok) return sendJson(res, result.status || 400, result, secHeaders);
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "GL_SYNC_PMS",
          postedCount: result.postedCount,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      if (req.method === "POST" && pathname === "/api/gl/periods/transition") {
        const session = requirePermission(req, res, secHeaders, "reports:management");
        if (!session) return;
        const body = await readJsonBody(req);
        const result = store.transitionGlPeriod(body, {
          actorName: session.staffName,
          actorUsername: session.username || "",
          actorRole: session.role
        });
        if (!result.ok) return sendJson(res, result.status || 400, result, secHeaders);
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "GL_PERIOD_TRANSITION",
          periodKey: result.periodState.periodKey,
          status: result.periodState.status,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      const finExportMatch = pathname.match(/^\/api\/finance\/export\/(receivables|cashbook|payables|operating-costs|shifts)$/);
      if (req.method === "GET" && finExportMatch) {
        const session = requirePermission(req, res, secHeaders, "finance:export");
        if (!session) return;
        const kind = finExportMatch[1];
        const fullState = store.getState();
        const asOfDate = urlObj.searchParams.get("asOfDate") || undefined;
        const fromDate = urlObj.searchParams.get("fromDate") || undefined;
        const toDate = urlObj.searchParams.get("toDate") || undefined;
        const fundId = urlObj.searchParams.get("fundId") || "all";
        const txType = urlObj.searchParams.get("txType") || "all";
        const reconcile = urlObj.searchParams.get("reconcile") || "all";
        const status = urlObj.searchParams.get("status") || "all";
        const dueFilter = urlObj.searchParams.get("dueFilter") || "all";
        const entityType = urlObj.searchParams.get("entityType") || "all";
        const search = urlObj.searchParams.get("search") || "";
        const supplier = urlObj.searchParams.get("supplier") || "all";
        const staff = urlObj.searchParams.get("staff") || "all";
        const accountingMonth = urlObj.searchParams.get("accountingMonth") || "";
        const monthKey = urlObj.searchParams.get("monthKey") || Core.getCurrentMonthKey();
        let csv = "";
        let filename = "";
        if (kind === "receivables") {
          const rpt = Core.computeReceivablesReport(fullState.bookings, fullState.financeState, { asOfDate, status, dueFilter, entityType, search });
          csv = Core.generateReceivablesCsvContent(rpt);
          filename = `cong-no-khach-${rpt.asOfDate}.csv`;
        } else if (kind === "cashbook") {
          const rpt = Core.computeCashbookReport(fullState.financeState, fullState.bookings, { fromDate, toDate, fundId, txType, reconcile });
          csv = Core.generateCashbookCsvContent(rpt);
          filename = `so-quy-doi-soat-${rpt.toDate}.csv`;
        } else if (kind === "payables") {
          const rpt = Core.computeSupplierPayablesReport(fullState.financeState, fullState.operatingCosts, { asOfDate, status, supplier, accountingMonth, search });
          csv = Core.generateSupplierPayablesCsvContent(rpt);
          filename = `cong-no-nha-cung-cap-${rpt.asOfDate}.csv`;
        } else if (kind === "shifts") {
          const rpt = Core.computeShiftsReport(fullState.financeState, fullState.bookings, { dateFrom: fromDate, dateTo: toDate, fundId, status, staff, search });
          csv = Core.generateShiftsCsvContent(rpt);
          filename = `giao-ca-le-tan-${toDate || Core.getVietnamTodayISO()}.csv`;
        } else {
          const rpt = Core.computeMonthlyOperatingCosts(fullState.operatingCosts, fullState.bookings, monthKey, fullState.financeState);
          csv = Core.generateOperatingCostsCsvContent(rpt);
          filename = `chi-phi-van-hanh-${rpt.monthKey}.csv`;
        }
        res.writeHead(200, {
          ...secHeaders,
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Cache-Control": "no-store"
        });
        res.end(csv);
        return;
      }

      // 13c. Staff Accounts Management (Tổng quản lý — super_admin ONLY!)
      if (req.method === "GET" && pathname === "/api/accounts") {
        const session = requirePermission(req, res, secHeaders, "accounts:manage");
        if (!session) return;
        return sendJson(res, 200, { ok: true, accounts: store.listStaffAccounts() }, secHeaders);
      }

      if (req.method === "POST" && pathname === "/api/accounts") {
        const session = requirePermission(req, res, secHeaders, "accounts:create");
        if (!session) return;
        const body = await readJsonBody(req);
        const rawPass = String((body && body.passcode) || "").trim();
        if (rawPass.length < 4) {
          return sendJson(res, 400, { ok: false, code: "WEAK_PASSWORD", error: "Mật khẩu phải có ít nhất 4 ký tự." }, secHeaders);
        }
        const result = store.createStaffAccount({
          username: body && body.username,
          staffName: body && body.staffName,
          role: body && body.role,
          passwordHash: hashPasscodeScrypt(rawPass),
          active: true
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        return sendJson(res, 201, result, secHeaders);
      }

      const accMatch = pathname.match(/^\/api\/accounts\/([^/]+)$/);
      if (req.method === "PATCH" && accMatch) {
        const session = requirePermission(req, res, secHeaders, "accounts:manage");
        if (!session) return;
        const accountId = decodeURIComponent(accMatch[1]);
        const body = await readJsonBody(req);
        if (body && body.active !== undefined && !Core.hasPermission(session.role, "accounts:lock")) {
          return sendJson(res, 403, { ok: false, code: "FORBIDDEN", error: "Chỉ Tổng quản lý mới có quyền chặn hoặc mở khóa tài khoản." }, secHeaders);
        }
        let passwordHash;
        if (body && body.passcode !== undefined && String(body.passcode).trim() !== "") {
          const rawPass = String(body.passcode).trim();
          if (rawPass.length < 4) {
            return sendJson(res, 400, { ok: false, code: "WEAK_PASSWORD", error: "Mật khẩu mới phải có ít nhất 4 ký tự." }, secHeaders);
          }
          passwordHash = hashPasscodeScrypt(rawPass);
        }
        const result = store.updateStaffAccount(accountId, {
          staffName: body ? body.staffName : undefined,
          role: body ? body.role : undefined,
          active: body ? body.active : undefined,
          passwordHash
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        if (result.account && result.account.active === false) {
          disconnectSseForUser(result.account.id);
        }
        return sendJson(res, 200, result, secHeaders);
      }

      if (req.method === "DELETE" && accMatch) {
        const session = requirePermission(req, res, secHeaders, "accounts:delete");
        if (!session) return;
        const accountId = decodeURIComponent(accMatch[1]);
        const result = store.deleteStaffAccount(accountId);
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        disconnectSseForUser(accountId);
        return sendJson(res, 200, result, secHeaders);
      }

      // 13d. Housekeeping Tasks API (shared across manager, reception & housekeeping with strict role actions)
      if (req.method === "GET" && pathname === "/api/housekeeping/tasks") {
        const session = requirePermission(req, res, secHeaders, "housekeeping:read");
        if (!session) return;
        const all = store.listHousekeepingTasks();
        const dateParam = urlObj.searchParams.get("date");
        const roomParam = urlObj.searchParams.get("roomId");
        let tasks = dateParam ? Core.getHousekeepingTasksForDate(all, dateParam) : all;
        if (roomParam) tasks = tasks.filter((t) => t.roomId === roomParam);
        return sendJson(res, 200, { ok: true, housekeepingTasks: tasks }, secHeaders);
      }

      if (req.method === "POST" && pathname === "/api/housekeeping/tasks") {
        const session = requirePermission(req, res, secHeaders, "housekeeping:create");
        if (!session) return;
        const body = await readJsonBody(req);
        const result = store.createHousekeepingTask(body, {
          actorName: session.staffName,
          idempotencyKey: (body && body.idempotencyKey) || req.headers["x-idempotency-key"] || undefined
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        if (!result.idempotentHit) {
          broadcastEvent("state_changed", {
            storeVersion: result.storeVersion,
            action: "HK_TASK_CREATE",
            roomId: result.task.roomId,
            taskId: result.task.id,
            actor: session.staffName,
            ts: new Date().toISOString()
          });
        }
        return sendJson(res, 200, result, secHeaders);
      }

      const hkStartMatch = pathname.match(/^\/api\/housekeeping\/tasks\/([^/]+)\/start$/);
      if (req.method === "POST" && hkStartMatch) {
        const session = requirePermission(req, res, secHeaders, "housekeeping:execute");
        if (!session) return;
        const taskId = decodeURIComponent(hkStartMatch[1]);
        const result = store.startHousekeepingTask(taskId, { actorName: session.staffName });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "HK_TASK_START",
          roomId: result.task.roomId,
          taskId: result.task.id,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      const hkCompleteMatch = pathname.match(/^\/api\/housekeeping\/tasks\/([^/]+)\/complete$/);
      if (req.method === "POST" && hkCompleteMatch) {
        const session = requirePermission(req, res, secHeaders, "housekeeping:execute");
        if (!session) return;
        const taskId = decodeURIComponent(hkCompleteMatch[1]);
        const body = await readJsonBody(req);
        const result = store.completeHousekeepingTask(taskId, {
          actorName: session.staffName,
          photoIds: body && body.photoIds,
          note: body && body.note
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "HK_TASK_COMPLETE",
          roomId: result.task.roomId,
          taskId: result.task.id,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      // 13e. Maintenance Issues API
      if (req.method === "GET" && pathname === "/api/issues") {
        const session = requirePermission(req, res, secHeaders, "issues:read");
        if (!session) return;
        return sendJson(res, 200, { ok: true, maintenanceIssues: store.listMaintenanceIssues() }, secHeaders);
      }

      if (req.method === "POST" && pathname === "/api/issues") {
        const session = requirePermission(req, res, secHeaders, "issues:create");
        if (!session) return;
        const body = await readJsonBody(req);
        const result = store.createMaintenanceIssue(body, { actorName: session.staffName });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "ISSUE_CREATE",
          roomId: result.issue.roomId,
          issueId: result.issue.id,
          description: result.issue.description,
          severity: result.issue.severity,
          blocksRoom: result.issue.blocksRoom,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 201, result, secHeaders);
      }

      const issuePatchMatch = pathname.match(/^\/api\/issues\/([^/]+)$/);
      if (req.method === "PATCH" && issuePatchMatch) {
        const session = requirePermission(req, res, secHeaders, "issues:manage");
        if (!session) return;
        const issueId = decodeURIComponent(issuePatchMatch[1]);
        const body = await readJsonBody(req);
        const result = store.updateMaintenanceIssue(issueId, body || {}, { actorName: session.staffName });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        broadcastEvent("state_changed", {
          storeVersion: result.storeVersion,
          action: "ISSUE_UPDATE",
          roomId: result.issue.roomId,
          issueId: result.issue.id,
          status: result.issue.status,
          actor: session.staffName,
          ts: new Date().toISOString()
        });
        return sendJson(res, 200, result, secHeaders);
      }

      // 13f. Authenticated Photo Upload & Retrieval API
      if (req.method === "POST" && pathname === "/api/photos") {
        const session = requirePermission(req, res, secHeaders, "photos:upload");
        if (!session) return;
        const body = await readJsonBody(req);
        const parsed = parseBase64DataUrl(body && body.dataUrl);
        if (!parsed) {
          return sendJson(res, 400, { ok: false, code: "INVALID_PHOTO_PAYLOAD", error: "Dữ liệu ảnh tải lên không hợp lệ (chỉ hỗ trợ JPG, PNG, WebP)." }, secHeaders);
        }
        const result = store.saveMediaPhoto({
          kind: body && body.kind,
          mimeType: parsed.mimeType,
          buffer: parsed.buffer,
          uploadedBy: session.staffName
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, result, secHeaders);
        }
        return sendJson(res, 201, result, secHeaders);
      }

      const photoMatch = pathname.match(/^\/api\/photos\/([^/]+)$/);
      if ((req.method === "GET" || req.method === "HEAD") && photoMatch) {
        const session = requirePermission(req, res, secHeaders, "photos:read");
        if (!session) return;
        const photoId = decodeURIComponent(photoMatch[1]);
        const photo = store.getMediaPhoto(photoId);
        if (!photo) {
          return sendJson(res, 404, { ok: false, code: "NOT_FOUND", error: "Không tìm thấy ảnh." }, secHeaders);
        }
        res.writeHead(200, {
          "Content-Type": photo.mimeType,
          "Content-Length": String(photo.dataBlob.length),
          "Cache-Control": "private, max-age=86400",
          ...secHeaders
        });
        if (req.method === "HEAD") res.end();
        else res.end(photo.dataBlob);
        return;
      }

      // 14. Static Whitelisted Frontend Assets (PC + Mobile unified index.html)
      if (req.method === "GET" || req.method === "HEAD") {
        const cleanRel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        if (!PUBLIC_FILES.has(cleanRel)) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...secHeaders });
          res.end("Not Found");
          return;
        }
        const absFile = path.join(ROOT_DIR, cleanRel);
        if (!fs.existsSync(absFile)) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...secHeaders });
          res.end("Not Found");
          return;
        }
        const ext = path.extname(absFile).toLowerCase();
        const data = (cleanRel === "supabase-config.js" && process.env.PMS_USE_SUPABASE !== "true")
          ? Buffer.from('window.PMS_SUPABASE_CONFIG = { url: "", anonKey: "", hotelEmail: "letan@dongvanhotel.vn" };\n', "utf8")
          : fs.readFileSync(absFile);
        const isImage = cleanRel === "logo.jpg" || cleanRel.endsWith(".png");
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
          "Cache-Control": isImage ? "public, max-age=3600" : "no-store, no-cache, must-revalidate",
          "X-App-Version": versionInfo.appVersion,
          "X-App-Build": versionInfo.buildId,
          ...secHeaders
        });
        if (req.method === "HEAD") res.end();
        else res.end(data);
        return;
      }

      sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED", error: "Phương thức HTTP không được hỗ trợ." }, secHeaders);
    } catch (err) {
      sendJson(res, err && err.status ? err.status : 500, {
        ok: false,
        code: "INTERNAL_ERROR",
        error: err && err.message ? err.message : "Lỗi máy chủ nội bộ."
      }, secHeaders);
    }
  });

  function closeAll() {
    clearInterval(heartbeat);
    for (const client of [...sseClients]) {
      try { client.res.end(); } catch {}
    }
    sseClients.clear();
    store.close();
    return new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    });
  }

  return { server, store, auth, versionInfo, closeAll, broadcastEvent };
}

if (require.main === module) {
  const host = process.env.HOST || "0.0.0.0";
  const port = Number(process.env.PORT) || 3000;
  const dbPath = process.env.PMS_DB_PATH || path.join(ROOT_DIR, "data", "hotel-pms.sqlite");
  const instance = createPmsServer({ dbPath });

  instance.server.listen(port, host, () => {
    const lanUrls = getLanUrls(port);
    console.log("==================================================================");
    console.log(`  Dongvan Ville du H'mong Hotel PMS — v${instance.versionInfo.appVersion} (${instance.versionInfo.buildId})`);
    console.log("==================================================================");
    console.log(`  Database SQLite : ${dbPath}`);
    console.log(`  Xác thực API/SSE: ${instance.auth.authRequired ? (instance.auth.isConfigured() ? "ĐANG BẬT (Bảo vệ API + SSE)" : "CHƯA CẤU HÌNH PMS_AUTH_PASSCODE!") : "Tắt (chế độ cục bộ)"}`);
    console.log(`  PC (máy này)    : http://localhost:${port}`);
    if (lanUrls.length > 0) {
      lanUrls.forEach((u) => console.log(`  Điện thoại WiFi : ${u}`));
    }
    console.log("==================================================================");
  });

  const shutdown = () => {
    instance.closeAll().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = { createPmsServer, getLanUrls };
