"use strict";

const crypto = require("node:crypto");
const Core = require("../pms-core.js");

const SESSION_COOKIE_NAME = "pms_session";
const DEFAULT_SESSION_TTL_SEC = 30 * 24 * 60 * 60; // 30 days persistent login
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const RATE_LIMIT_MAX_ATTEMPTS = 12;

function base64UrlEncode(buf) {
  return Buffer.from(buf).toString("base64url");
}

function base64UrlDecode(str) {
  return Buffer.from(String(str || ""), "base64url").toString("utf8");
}

function parseCookies(cookieHeader) {
  const map = {};
  if (!cookieHeader || typeof cookieHeader !== "string") return map;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      map[key] = decodeURIComponent(val);
    } catch {
      map[key] = val;
    }
  }
  return map;
}

function sha256Buffer(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest();
}

function timingSafeEqualString(a, b) {
  const bufA = sha256Buffer(a);
  const bufB = sha256Buffer(b);
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyPasscode(inputPasscode, storedSecret) {
  const candidate = String(inputPasscode || "");
  const stored = String(storedSecret || "");
  if (!candidate || !stored) return false;

  // Support optional scrypt hash format: scrypt$<saltHex>$<hashHex>
  if (stored.startsWith("scrypt$")) {
    const parts = stored.split("$");
    if (parts.length !== 3) return false;
    const salt = Buffer.from(parts[1], "hex");
    const expected = Buffer.from(parts[2], "hex");
    const derived = crypto.scryptSync(candidate, salt, expected.length);
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  }

  return timingSafeEqualString(candidate, stored);
}

function hashPasscodeScrypt(plainPasscode) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(String(plainPasscode), salt, 32);
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

function isHttpsRequest(req) {
  if (!req) return false;
  if (process.env.PMS_COOKIE_SECURE === "true") return true;
  if (process.env.PMS_COOKIE_SECURE === "false") return false;
  const xfProto = String((req.headers && req.headers["x-forwarded-proto"]) || "").split(",")[0].trim().toLowerCase();
  if (xfProto === "https") return true;
  return Boolean(req.socket && req.socket.encrypted);
}

function getClientIp(req) {
  const xf = String((req && req.headers && req.headers["x-forwarded-for"]) || "").split(",")[0].trim();
  return xf || (req && req.socket && req.socket.remoteAddress) || "unknown";
}

function parseUsersList(rawUsers) {
  if (!rawUsers) return [];
  let parsed = rawUsers;
  if (typeof rawUsers === "string") {
    try {
      parsed = JSON.parse(rawUsers);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((u) => u && typeof u.staffName === "string" && u.staffName.trim() && typeof u.passcode === "string" && u.passcode.trim())
    .map((u) => ({
      username: String(u.username || u.staffName).trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "") || `user_${Math.random().toString(36).slice(2, 6)}`,
      staffName: u.staffName.trim(),
      passcode: u.passcode.trim(),
      role: Core.normalizeRole(u.role)
    }));
}

function createAuthManager(options = {}) {
  const store = options.store || null;
  const rawPasscode = options.passcode !== undefined ? options.passcode : process.env.PMS_AUTH_PASSCODE;
  const sharedPasscode = rawPasscode ? String(rawPasscode).trim() : "";
  const rawManagerPasscode = options.managerPasscode !== undefined ? options.managerPasscode : process.env.PMS_MANAGER_PASSCODE;
  const managerPasscode = rawManagerPasscode ? String(rawManagerPasscode).trim() : "";
  const rawSuperPasscode = options.superAdminPasscode !== undefined ? options.superAdminPasscode : process.env.PMS_SUPER_ADMIN_PASSCODE;
  const explicitSuperPasscode = rawSuperPasscode ? String(rawSuperPasscode).trim() : "";
  const superAdminPasscode = explicitSuperPasscode || "2510";
  const configuredUsers = parseUsersList(options.users !== undefined ? options.users : process.env.PMS_AUTH_USERS_JSON);

  const preExistingAccounts = (store && typeof store.listStaffAccounts === "function")
    ? store.listStaffAccounts()
    : [];
  const hasPreExistingDbAccounts = preExistingAccounts.some((a) => a.active);

  // Preserve fail-closed 503 when authRequired=true is passed with an explicit empty passcode and no existing accounts
  const explicitEmptyPasscode = options.authRequired === true
    && options.passcode === ""
    && !managerPasscode
    && !explicitSuperPasscode
    && configuredUsers.length === 0
    && preExistingAccounts.length === 0;

  // Bootstrap configured users and ALWAYS ensure the ONE unique Tổng quản lý (super_admin) owner account exists
  if (store && typeof store.listStaffAccounts === "function" && !explicitEmptyPasscode) {
    if (preExistingAccounts.length === 0 && configuredUsers.length > 0) {
      for (const u of configuredUsers) {
        if (u.role === "super_admin") continue; // super_admin is strictly unique & seeded below
        const hash = u.passcode.startsWith("scrypt$") ? u.passcode : hashPasscodeScrypt(u.passcode);
        store.createStaffAccount({
          username: u.username,
          staffName: u.staffName,
          role: u.role,
          passwordHash: hash,
          active: true
        });
      }
    }

    const currentAccounts = store.listStaffAccounts();
    const hasSuperAdmin = currentAccounts.some((a) => Core.normalizeRole(a.role) === "super_admin");
    if (!hasSuperAdmin) {
      const hash = superAdminPasscode.startsWith("scrypt$") ? superAdminPasscode : hashPasscodeScrypt(superAdminPasscode);
      store.createStaffAccount({
        username: Core.SUPER_ADMIN_USERNAME,
        staffName: Core.SUPER_ADMIN_DISPLAY_NAME,
        role: "super_admin",
        passwordHash: hash,
        active: true,
        allowSuperAdminSeed: true
      });
    }

    // Optional explicit secondary manager seed ONLY if PMS_MANAGER_PASSCODE was explicitly supplied
    if (managerPasscode) {
      const afterSuper = store.listStaffAccounts();
      const hasManager = afterSuper.some((a) => Core.normalizeRole(a.role) === "manager" && a.active);
      if (!hasManager) {
        const hash = managerPasscode.startsWith("scrypt$") ? managerPasscode : hashPasscodeScrypt(managerPasscode);
        store.createStaffAccount({
          username: "quanly",
          staffName: "Quản lý",
          role: "manager",
          passwordHash: hash,
          active: true
        });
      }
    }
  }

  const isProd = process.env.NODE_ENV === "production";
  const envForceAuth = process.env.PMS_AUTH_REQUIRED === "true";
  const envDisableAuth = process.env.PMS_AUTH_REQUIRED === "false";

  let authRequired;
  if (options.authRequired !== undefined) {
    authRequired = Boolean(options.authRequired);
  } else if (envForceAuth) {
    authRequired = true;
  } else if (envDisableAuth && !isProd) {
    authRequired = false;
  } else if (isProd || sharedPasscode || managerPasscode || explicitSuperPasscode || configuredUsers.length > 0 || hasPreExistingDbAccounts) {
    authRequired = true;
  } else {
    authRequired = false;
  }

  const sessionTtlSec = Number(options.sessionTtlSec || process.env.PMS_SESSION_TTL_SEC || DEFAULT_SESSION_TTL_SEC);

  // Persist signing secret in SQLite meta table if not provided via env var so sessions survive deploys/restarts
  let sessionSecret = String(options.sessionSecret || process.env.PMS_SESSION_SECRET || "").trim();
  if (!sessionSecret && store && typeof store.getMeta === "function") {
    const existing = store.getMeta("auth_session_secret");
    if (existing && existing.length >= 32) {
      sessionSecret = existing;
    } else {
      sessionSecret = crypto.randomBytes(32).toString("hex");
      store.setMeta("auth_session_secret", sessionSecret);
    }
  }
  if (!sessionSecret) {
    sessionSecret = crypto.randomBytes(32).toString("hex");
  }

  const legacyReceptionNames = [...(Core.CONFIRMERS || [])];
  const failedAttempts = new Map();

  function isConfigured() {
    if (!authRequired) return true;
    const dbActive = store && typeof store.listStaffAccounts === "function"
      ? store.listStaffAccounts().some((a) => a.active)
      : false;
    return Boolean(sharedPasscode) || Boolean(managerPasscode) || configuredUsers.length > 0 || dbActive;
  }

  function listPublicAccounts() {
    const out = [];
    const seenKeys = new Set();
    const lockedNames = new Set();

    if (store && typeof store.listStaffAccounts === "function") {
      for (const acc of store.listStaffAccounts()) {
        if (!acc.active) {
          lockedNames.add(acc.username.toLowerCase());
          lockedNames.add(acc.staffName.toLowerCase());
          continue;
        }
        seenKeys.add(acc.username.toLowerCase());
        seenKeys.add(acc.staffName.toLowerCase());
        out.push({
          id: acc.id,
          username: acc.username,
          staffName: acc.staffName,
          role: Core.normalizeRole(acc.role)
        });
      }
    }

    // Legacy sharedPasscode fallback entries (only if not explicitly superseded/locked by DB account)
    if (sharedPasscode) {
      for (const name of legacyReceptionNames) {
        const lower = name.toLowerCase();
        if (lower === Core.SUPER_ADMIN_DISPLAY_NAME.toLowerCase()) continue;
        if (seenKeys.has(lower) || lockedNames.has(lower)) continue;
        seenKeys.add(lower);
        out.push({
          id: `legacy_${lower}`,
          username: name,
          staffName: name,
          role: "reception",
          isLegacy: true
        });
      }
    }

    return out;
  }

  function listStaffNames() {
    const pub = listPublicAccounts();
    if (pub.length > 0) return pub.map((a) => a.staffName);
    return [Core.SUPER_ADMIN_DISPLAY_NAME, ...legacyReceptionNames.filter((n) => n !== Core.SUPER_ADMIN_DISPLAY_NAME)];
  }

  function signPayload(payloadObj) {
    const payloadB64 = base64UrlEncode(JSON.stringify(payloadObj));
    const sig = crypto.createHmac("sha256", sessionSecret).update(payloadB64).digest("base64url");
    return `${payloadB64}.${sig}`;
  }

  function verifyToken(token) {
    if (!token || typeof token !== "string") return null;
    const dotIdx = token.indexOf(".");
    if (dotIdx <= 0) return null;
    const payloadB64 = token.slice(0, dotIdx);
    const sig = token.slice(dotIdx + 1);
    if (!sig) return null;

    const expectedSig = crypto.createHmac("sha256", sessionSecret).update(payloadB64).digest("base64url");
    const sigBuf = Buffer.from(sig, "utf8");
    const expBuf = Buffer.from(expectedSig, "utf8");
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }

    try {
      const payload = JSON.parse(base64UrlDecode(payloadB64));
      if (!payload || typeof payload.staffName !== "string" || typeof payload.exp !== "number") {
        return null;
      }
      if (Date.now() > payload.exp * 1000) {
        return null;
      }
      return payload;
    } catch {
      return null;
    }
  }

  function getSession(req) {
    if (!authRequired) {
      return {
        id: "acc_super_admin",
        userId: "acc_super_admin",
        username: Core.SUPER_ADMIN_USERNAME,
        staffName: Core.SUPER_ADMIN_DISPLAY_NAME,
        role: "super_admin",
        anonymous: true
      };
    }
    const cookies = parseCookies(req && req.headers ? req.headers.cookie : "");
    const token = cookies[SESSION_COOKIE_NAME];
    const payload = verifyToken(token);
    if (!payload) return null;

    // Live DB check: enforce account block/lock, deletion & role updates immediately on every request!
    if (payload.userId && store && typeof store.getStaffAccountById === "function") {
      const liveAcc = store.getStaffAccountById(payload.userId);
      if (!liveAcc || !liveAcc.active) return null;
      return {
        id: liveAcc.id,
        userId: liveAcc.id,
        username: liveAcc.username,
        staffName: liveAcc.staffName,
        role: Core.normalizeRole(liveAcc.role),
        iat: payload.iat,
        exp: payload.exp
      };
    }

    return {
      ...payload,
      role: Core.normalizeRole(payload.role)
    };
  }

  function buildSessionCookie(req, user, maxAgeSec = sessionTtlSec) {
    const nowSec = Math.floor(Date.now() / 1000);
    const token = signPayload({
      userId: user.id || undefined,
      username: user.username || user.staffName,
      staffName: user.staffName,
      role: Core.normalizeRole(user.role),
      iat: nowSec,
      exp: nowSec + maxAgeSec
    });
    const parts = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAgeSec}`
    ];
    if (isHttpsRequest(req)) {
      parts.push("Secure");
    }
    return parts.join("; ");
  }

  function buildClearCookie(req) {
    const parts = [
      `${SESSION_COOKIE_NAME}=`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      "Max-Age=0"
    ];
    if (isHttpsRequest(req)) {
      parts.push("Secure");
    }
    return parts.join("; ");
  }

  function checkRateLimit(ip) {
    const now = Date.now();
    const rec = failedAttempts.get(ip);
    if (!rec) return { blocked: false };
    if (now - rec.firstAt > RATE_LIMIT_WINDOW_MS) {
      failedAttempts.delete(ip);
      return { blocked: false };
    }
    if (rec.count >= RATE_LIMIT_MAX_ATTEMPTS) {
      const retryMin = Math.ceil((RATE_LIMIT_WINDOW_MS - (now - rec.firstAt)) / 60000);
      return { blocked: true, retryMin };
    }
    return { blocked: false };
  }

  function recordFailure(ip) {
    const now = Date.now();
    const rec = failedAttempts.get(ip);
    if (!rec || now - rec.firstAt > RATE_LIMIT_WINDOW_MS) {
      failedAttempts.set(ip, { count: 1, firstAt: now });
    } else {
      rec.count += 1;
    }
  }

  function authenticate(req, { username, staffName, passcode }) {
    const loginId = String(username || staffName || "").trim();
    if (!authRequired) {
      return {
        ok: true,
        user: {
          id: "acc_super_admin",
          username: loginId || Core.SUPER_ADMIN_USERNAME,
          staffName: loginId || Core.SUPER_ADMIN_DISPLAY_NAME,
          role: "super_admin"
        }
      };
    }
    if (!isConfigured()) {
      return {
        ok: false,
        status: 503,
        code: "AUTH_NOT_CONFIGURED",
        error: "Máy chủ chưa được cấu hình tài khoản hoặc mật khẩu đăng nhập (PMS_AUTH_PASSCODE)."
      };
    }

    const ip = getClientIp(req);
    const limit = checkRateLimit(ip);
    if (limit.blocked) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        error: `Bạn đã nhập sai quá nhiều lần. Vui lòng thử lại sau ${limit.retryMin} phút.`
      };
    }

    const cleanPass = String(passcode || "");
    if (!loginId || !cleanPass) {
      return { ok: false, status: 400, code: "MISSING_CREDENTIALS", error: "Vui lòng chọn hoặc nhập tài khoản và mật khẩu." };
    }

    // 1. Primary check: DB individual staff accounts (username OR display staffName)
    if (store && typeof store.findStaffAccountByLogin === "function") {
      const dbAcc = store.findStaffAccountByLogin(loginId);
      if (dbAcc) {
        if (!dbAcc.active) {
          return {
            ok: false,
            status: 403,
            code: "ACCOUNT_LOCKED",
            error: "Tài khoản này đã bị Tổng quản lý chặn truy cập. Vui lòng liên hệ Tổng quản lý."
          };
        }
        if (verifyPasscode(cleanPass, dbAcc.passwordHash)) {
          failedAttempts.delete(ip);
          return {
            ok: true,
            user: {
              id: dbAcc.id,
              username: dbAcc.username,
              staffName: dbAcc.staffName,
              role: Core.normalizeRole(dbAcc.role)
            }
          };
        }
        recordFailure(ip);
        return { ok: false, status: 401, code: "INVALID_CREDENTIALS", error: "Sai tên đăng nhập hoặc mật khẩu." };
      }
    }

    // 2. Legacy fallback: sharedPasscode for reception names not yet converted to individual DB accounts
    if (sharedPasscode && loginId.toLowerCase() !== Core.SUPER_ADMIN_DISPLAY_NAME.toLowerCase()) {
      const canonical = legacyReceptionNames.find((n) => n.toLowerCase() === loginId.toLowerCase());
      if (canonical && verifyPasscode(cleanPass, sharedPasscode)) {
        failedAttempts.delete(ip);
        return {
          ok: true,
          user: {
            username: canonical,
            staffName: canonical,
            role: "reception"
          }
        };
      }
    }

    recordFailure(ip);
    return { ok: false, status: 401, code: "INVALID_CREDENTIALS", error: "Sai tên đăng nhập hoặc mật khẩu." };
  }

  function verifySameOrigin(req) {
    const origin = req && req.headers ? req.headers.origin : "";
    if (!origin) return true; // Same-origin non-CORS or native client
    const host = (req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim().toLowerCase();
    if (!host) return true;
    try {
      const parsed = new URL(origin);
      return parsed.host.toLowerCase() === host;
    } catch {
      return false;
    }
  }

  return {
    authRequired,
    isConfigured,
    listPublicAccounts,
    listStaffNames,
    getSession,
    authenticate,
    buildSessionCookie,
    buildClearCookie,
    verifySameOrigin,
    isHttpsRequest,
    hashPasscodeScrypt
  };
}

module.exports = { createAuthManager, hashPasscodeScrypt, SESSION_COOKIE_NAME };
