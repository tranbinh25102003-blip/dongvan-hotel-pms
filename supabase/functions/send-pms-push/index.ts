// ============================================================================
// Dongvan Ville du H'mong Hotel — Lock-Screen Web Push Edge Function
// (supabase/functions/send-pms-push/index.ts)
//
// Delivers real encrypted Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID ES256)
// directly to Apple APNs (iPhone/iPad Home Screen PWA) & Google FCM (Android/PC)
// so Manager / Super Admin phones receive instant lock-screen alerts even when
// the screen is OFF or the app is closed!
//
// Zero external npm packages — 100% native Deno Web Crypto API.
//
// Required Secrets on Supabase Dashboard -> Edge Functions -> Secrets:
//   - SUPABASE_URL              (auto-injected by Supabase)
//   - SUPABASE_SERVICE_ROLE_KEY (auto-injected by Supabase)
//   - VAPID_PUBLIC_KEY          (base64url uncompressed 65-byte P-256 public key)
//   - VAPID_PRIVATE_KEY_JWK     (JSON string of P-256 private JWK {kty,crv,x,y,d})
//   - VAPID_SUBJECT             (optional, default: mailto:dongvanvilleduhmong@gmail.com)
// ============================================================================

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const te = new TextEncoder();

function b64uEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function b64uDecode(str: string): Uint8Array {
  const norm = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
  const bin = atob(norm + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, data);
  return new Uint8Array(sig);
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const prk = await hmacSha256(salt.length ? salt : new Uint8Array(32), ikm);
  const infoWithCounter = concatBytes(info, new Uint8Array([1]));
  const okm = await hmacSha256(prk, infoWithCounter);
  return okm.slice(0, length);
}

// Convert DER or IEEE P1363 ECDSA signature to 64-byte raw R||S for ES256 JWT
function ensureRawEcdsa64(sig: Uint8Array): Uint8Array {
  if (sig.length === 64) return sig;
  if (sig[0] === 0x30) {
    let idx = 2;
    if (sig[1] & 0x80) idx = 2 + (sig[1] & 0x7f);
    idx += 1; // 0x02
    const rLen = sig[idx++];
    let r = sig.slice(idx, idx + rLen);
    idx += rLen;
    idx += 1; // 0x02
    const sLen = sig[idx++];
    let s = sig.slice(idx, idx + sLen);
    while (r.length > 32 && r[0] === 0) r = r.slice(1);
    while (s.length > 32 && s[0] === 0) s = s.slice(1);
    const out = new Uint8Array(64);
    out.set(r, 32 - r.length);
    out.set(s, 64 - s.length);
    return out;
  }
  return sig;
}

async function buildVapidAuthHeader(
  endpoint: string,
  vapidPublicKeyB64u: string,
  vapidPrivateKey: CryptoKey,
  subject: string
): Promise<string> {
  const aud = new URL(endpoint).origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const headerB64 = b64uEncode(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claimsB64 = b64uEncode(te.encode(JSON.stringify({ aud, exp, sub: subject })));
  const unsigned = `${headerB64}.${claimsB64}`;
  const sigBuf = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    vapidPrivateKey,
    te.encode(unsigned)
  );
  const rawSig = ensureRawEcdsa64(new Uint8Array(sigBuf));
  const jwt = `${unsigned}.${b64uEncode(rawSig)}`;
  return `vapid t=${jwt}, k=${vapidPublicKeyB64u}`;
}

// RFC 8291 Web Push Encryption (Content-Encoding: aes128gcm)
async function encryptWebPushPayload(
  plaintextBytes: Uint8Array,
  uaPublicKeyB64u: string,
  authSecretB64u: string
): Promise<Uint8Array> {
  const uaPubRaw = b64uDecode(uaPublicKeyB64u);
  const authSecret = b64uDecode(authSecretB64u);

  const uaPubKey = await crypto.subtle.importKey(
    "raw",
    uaPubRaw,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );

  // Ephemeral application server ECDH P-256 key pair
  const asKeyPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const asPubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", asKeyPair.publicKey));

  const sharedSecretBuf = await crypto.subtle.deriveBits(
    { name: "ECDH", public: uaPubKey },
    asKeyPair.privateKey,
    256
  );
  const sharedSecret = new Uint8Array(sharedSecretBuf);

  // IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_public || as_public, 32)
  const keyInfo = concatBytes(te.encode("WebPush: info\0"), uaPubRaw, asPubRaw);
  const ikm = await hkdf(authSecret, sharedSecret, keyInfo, 32);

  // Random 16-byte salt
  const salt = crypto.getRandomValues(new Uint8Array(16));

  // CEK (16 bytes) & Nonce (12 bytes)
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);

  // Record plaintext + final delimiter byte 0x02
  const padded = concatBytes(plaintextBytes, new Uint8Array([2]));

  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, padded)
  );

  // RFC 8188 aes128gcm header: salt(16) || rs(4, big-endian 4096) || idlen(1, 65) || keyid(65)
  const rsBytes = new Uint8Array([0x00, 0x00, 0x10, 0x00]); // 4096
  const idLen = new Uint8Array([asPubRaw.length]);
  return concatBytes(salt, rsBytes, idLen, asPubRaw, ciphertext);
}

interface PushSubRow {
  endpoint: string;
  p256dh: string;
  auth: string;
  staff_username: string;
  staff_name: string;
  staff_role: string;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ ok: false, error: "Method not allowed" }), {
      status: 405,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  try {
    const supabaseUrl = (Deno.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const vapidPublicKey = (Deno.env.get("VAPID_PUBLIC_KEY") || "").trim();
    const vapidPrivJwkStr = (Deno.env.get("VAPID_PRIVATE_KEY_JWK") || "").trim();
    const vapidSubject = (Deno.env.get("VAPID_SUBJECT") || "mailto:dongvanvilleduhmong@gmail.com").trim();

    if (!supabaseUrl || !serviceRoleKey) {
      return new Response(JSON.stringify({ ok: false, error: "Missing Supabase env credentials" }), {
        status: 500,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }
    if (!vapidPublicKey || !vapidPrivJwkStr) {
      return new Response(
        JSON.stringify({
          ok: false,
          code: "VAPID_NOT_CONFIGURED",
          error: "Chưa cấu hình VAPID_PUBLIC_KEY và VAPID_PRIVATE_KEY_JWK trong Supabase Edge Function Secrets.",
        }),
        { status: 503, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } }
      );
    }

    const body = await req.json().catch(() => ({}));

    // Health diagnostic check (used by Manager Phone to verify Edge Function + Secrets + active devices)
    if (body && body.action === "health") {
      const checkUrl = `${supabaseUrl}/rest/v1/pms_push_subscriptions?active=eq.true&staff_role=in.(super_admin,manager)&select=endpoint,staff_name,staff_role,device_label,updated_at`;
      const checkRes = await fetch(checkUrl, {
        headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` },
      });
      if (!checkRes.ok) {
        const errTxt = await checkRes.text().catch(() => "");
        return new Response(
          JSON.stringify({ ok: false, vapidConfigured: true, tableReady: false, error: `Bảng pms_push_subscriptions chưa sẵn sàng: ${errTxt.slice(0, 140)}` }),
          { status: 200, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } }
        );
      }
      const rows = await checkRes.json().catch(() => []);
      return new Response(
        JSON.stringify({
          ok: true,
          vapidConfigured: true,
          tableReady: true,
          activeManagerDevices: Array.isArray(rows) ? rows.length : 0,
          devices: Array.isArray(rows)
            ? rows.map((r: Record<string, string>) => ({
                staffName: r.staff_name || "",
                role: r.staff_role || "",
                device: r.device_label || "",
                updatedAt: r.updated_at || "",
              }))
            : [],
        }),
        { status: 200, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } }
      );
    }

    // Optional server-side delay (for iPhone lock-screen test: phone locks immediately, server waits & pushes!)
    const delayMs = Math.min(10000, Math.max(0, Number(body.delayMs) || 0));
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    const targetRoles: string[] = Array.isArray(body.targetRoles) && body.targetRoles.length > 0
      ? body.targetRoles.map((r: unknown) => String(r).replace(/[^a-zA-Z0-9_]/g, "")).filter(Boolean)
      : ["super_admin", "manager"];
    const onlyEndpoint = typeof body.onlyEndpoint === "string" ? body.onlyEndpoint.trim() : "";
    const excludeEndpoint = typeof body.excludeEndpoint === "string" ? body.excludeEndpoint.trim() : "";

    // Fetch active subscriptions via Service Role REST API
    // IMPORTANT: Do NOT percent-encode the comma separator inside PostgREST in.(...)
    let queryUrl = `${supabaseUrl}/rest/v1/pms_push_subscriptions?active=eq.true&select=endpoint,p256dh,auth,staff_username,staff_name,staff_role`;
    if (onlyEndpoint) {
      queryUrl += `&endpoint=eq.${encodeURIComponent(onlyEndpoint)}`;
    } else {
      const roleIn = targetRoles.map((r) => encodeURIComponent(r)).join(",");
      queryUrl += `&staff_role=in.(${roleIn})`;
    }

    const subsRes = await fetch(queryUrl, {
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
      },
    });
    if (!subsRes.ok) {
      const errTxt = await subsRes.text();
      return new Response(JSON.stringify({ ok: false, error: `DB query failed: ${errTxt}` }), {
        status: 500,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    const allSubs: PushSubRow[] = await subsRes.json();
    let subs = allSubs.filter((s) => s && s.endpoint && (!excludeEndpoint || s.endpoint !== excludeEndpoint));
    if (subs.length === 0 && allSubs.length > 0 && body.allowSelfFallback) {
      subs = allSubs.filter((s) => s && s.endpoint);
    }

    if (subs.length === 0) {
      return new Response(
        JSON.stringify({ ok: true, sent: 0, totalTargets: 0, message: "Chưa có thiết bị quản lý nào đăng ký nhận Push màn hình khóa." }),
        { status: 200, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } }
      );
    }

    const vapidPrivJwk = JSON.parse(vapidPrivJwkStr);
    const vapidPrivateKey = await crypto.subtle.importKey(
      "jwk",
      vapidPrivJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"]
    );

    const notificationPayload = te.encode(
      JSON.stringify({
        title: String(body.title || "🔔 Dongvan Hotel PMS — Có đặt phòng mới"),
        body: String(body.body || "Vừa có thao tác đặt phòng mới trong hệ thống."),
        tag: String(body.tag || `dvh-bk-${Date.now()}`),
        badgeCount: Number(body.badgeCount) || 1,
        data: {
          url: "./",
          refType: String(body.refType || "booking"),
          refId: String(body.refId || ""),
          bookingCode: String(body.bookingCode || ""),
        },
      })
    );

    let sent = 0;
    const failed: Array<{ endpoint: string; status: number; detail: string }> = [];
    const expiredEndpoints: string[] = [];

    await Promise.all(
      subs.map(async (sub) => {
        try {
          const authHeader = await buildVapidAuthHeader(sub.endpoint, vapidPublicKey, vapidPrivateKey, vapidSubject);
          const encryptedBody = await encryptWebPushPayload(notificationPayload, sub.p256dh, sub.auth);

          const pushRes = await fetch(sub.endpoint, {
            method: "POST",
            headers: {
              Authorization: authHeader,
              "Content-Encoding": "aes128gcm",
              "Content-Type": "application/octet-stream",
              TTL: "86400",
              Urgency: "high",
            },
            body: encryptedBody,
          });

          if (pushRes.status >= 200 && pushRes.status < 300) {
            sent += 1;
          } else if (pushRes.status === 404 || pushRes.status === 410) {
            expiredEndpoints.push(sub.endpoint);
            failed.push({ endpoint: sub.endpoint.slice(0, 48), status: pushRes.status, detail: "expired" });
          } else {
            const detail = await pushRes.text().catch(() => "");
            failed.push({ endpoint: sub.endpoint.slice(0, 48), status: pushRes.status, detail: detail.slice(0, 140) });
          }
        } catch (err) {
          failed.push({ endpoint: sub.endpoint.slice(0, 48), status: 0, detail: String(err) });
        }
      })
    );

    // Prune dead/uninstalled endpoints cleanly
    if (expiredEndpoints.length > 0) {
      await Promise.all(
        expiredEndpoints.map((ep) =>
          fetch(`${supabaseUrl}/rest/v1/pms_push_subscriptions?endpoint=eq.${encodeURIComponent(ep)}`, {
            method: "DELETE",
            headers: {
              apikey: serviceRoleKey,
              Authorization: `Bearer ${serviceRoleKey}`,
            },
          }).catch(() => {})
        )
      );
    }

    return new Response(
      JSON.stringify({ ok: true, sent, totalTargets: subs.length, failed }),
      { status: 200, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } }
    );
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: String(err) }), {
      status: 500,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }
});
