/* ==========================================================================
   Dongvan Ville du H'mong Hotel PMS — Notification Center & PWA Push Engine
   (pms-notifications.js)
   - In-app Notification Center (🔔) for PC & Mobile: tracks incoming bookings
     from Website, Booking.com, Agoda, Airbnb, Zalo, Gmail & 15-min deposit holds.
   - Live 15-minute Website Deposit Hold bar + automatic 15-min expiry sweep.
   - Native OS Notifications on Phone & PC (when installed as PWA) via Service
     Worker showNotification + App Badge API + gentle audible chime.
   ========================================================================== */

(function initPMSNotifications(root) {
  "use strict";

  const STORAGE_KEY = "dv_pms_notif_feed_v1";
  const SOUND_KEY = "dv_pms_notif_sound_v1";
  const MAX_FEED = 60;

  const state = {
    initialized: false,
    drawerOpen: false,
    filter: "all", // "all" | "website" | "ota" | "holds"
    knownBookingIds: new Set(),
    knownHoldIds: new Set(),
    notifiedExpiredIds: new Set(),
    feed: [],
    soundEnabled: true,
    expiryBusy: false,
    tickTimer: null,
    sweepTimer: null
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatDateVN(iso) {
    const s = String(iso || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const [y, m, d] = s.split("-");
    return `${d}/${m}/${y}`;
  }

  function formatVND(amount) {
    const n = Math.round(Number(amount) || 0);
    return `${n.toLocaleString("vi-VN")} đ`;
  }

  function formatClock(iso) {
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return "";
      return d.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" }) + " • " +
        d.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit" });
    } catch {
      return "";
    }
  }

  function formatCountdown(expiresAt) {
    const expMs = Date.parse(expiresAt || "");
    if (!Number.isFinite(expMs)) return "";
    const leftSec = Math.max(0, Math.floor((expMs - Date.now()) / 1000));
    const mm = String(Math.floor(leftSec / 60)).padStart(2, "0");
    const ss = String(leftSec % 60).padStart(2, "0");
    return `${mm}:${ss}`;
  }

  function loadFeed() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      state.feed = Array.isArray(parsed) ? parsed.slice(0, MAX_FEED) : [];
    } catch {
      state.feed = [];
    }
    try {
      const snd = localStorage.getItem(SOUND_KEY);
      state.soundEnabled = snd !== "0";
    } catch {
      state.soundEnabled = true;
    }
  }

  function saveFeed() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.feed.slice(0, MAX_FEED)));
    } catch { /* quota ignored */ }
  }

  let sharedAudioCtx = null;

  function unlockAudioContext() {
    try {
      const AudioCtx = root.AudioContext || root.webkitAudioContext;
      if (!AudioCtx) return;
      if (!sharedAudioCtx) sharedAudioCtx = new AudioCtx();
      if (sharedAudioCtx.state === "suspended") {
        sharedAudioCtx.resume().catch(() => {});
      }
    } catch { /* ignore */ }
  }

  function playChime(urgent = false) {
    if (!state.soundEnabled) return;
    try {
      const AudioCtx = root.AudioContext || root.webkitAudioContext;
      if (!AudioCtx) return;
      if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
        sharedAudioCtx = new AudioCtx();
      }
      if (sharedAudioCtx.state === "suspended") {
        sharedAudioCtx.resume().catch(() => {});
      }
      const ctx = sharedAudioCtx;
      const now = ctx.currentTime;
      const notes = urgent ? [880, 1174.66, 1318.51] : [880, 1174.66];
      notes.forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now + idx * 0.11);
        gain.gain.setValueAtTime(0.001, now + idx * 0.11);
        gain.gain.exponentialRampToValueAtTime(0.18, now + idx * 0.11 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.11 + 0.28);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + idx * 0.11);
        osc.stop(now + idx * 0.11 + 0.3);
      });
    } catch { /* autoplay policy */ }
  }

  function getNotificationPermission() {
    if (typeof Notification === "undefined") return "unsupported";
    return Notification.permission || "default";
  }

  const pushState = {
    subscribed: false,
    endpoint: "",
    lastError: "",
    serverHealth: null // { ok, activeManagerDevices, error, checkedAt }
  };

  async function checkPushServerHealth(silent = false) {
    const cfg = root.PMS_SUPABASE_CONFIG;
    if (!cfg || !cfg.pushFunctionUrl || !cfg.anonKey) {
      pushState.serverHealth = { ok: false, error: "Chế độ cục bộ (chưa kết nối Supabase)." };
      if (state.drawerOpen) renderDrawer();
      return pushState.serverHealth;
    }
    try {
      const res = await fetch(cfg.pushFunctionUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: cfg.anonKey,
          Authorization: `Bearer ${cfg.anonKey}`
        },
        body: JSON.stringify({ action: "health" })
      });
      const j = await res.json().catch(() => ({}));
      if (res.ok && j && j.ok) {
        pushState.serverHealth = {
          ok: true,
          activeManagerDevices: Number(j.activeManagerDevices) || 0,
          devices: Array.isArray(j.devices) ? j.devices : [],
          error: "",
          checkedAt: Date.now()
        };
        if (!silent) {
          showToast(`✅ Máy chủ Push nền đang hoạt động! Đã kết nối ${pushState.serverHealth.activeManagerDevices} thiết bị Quản lý.`, "success");
        }
      } else {
        const errMsg = (j && j.error) || (res.status === 404 ? "Chưa deploy Edge Function send-pms-push trên Supabase." : `Lỗi máy chủ Push (HTTP ${res.status})`);
        pushState.serverHealth = { ok: false, error: errMsg, checkedAt: Date.now() };
        if (!silent) showToast(`⚠️ ${errMsg}`, "error");
      }
    } catch {
      pushState.serverHealth = { ok: false, error: "Chưa deploy hoặc không kết nối được Edge Function send-pms-push trên Supabase.", checkedAt: Date.now() };
      if (!silent) showToast(`⚠️ ${pushState.serverHealth.error}`, "error");
    }
    if (state.drawerOpen) renderDrawer();
    return pushState.serverHealth;
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const rawData = atob(base64);
    const out = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; i++) out[i] = rawData.charCodeAt(i);
    return out;
  }

  function bytesToBase64Url(buf) {
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }

  function isStandalonePwa() {
    try {
      return Boolean(
        (root.matchMedia && root.matchMedia("(display-mode: standalone)").matches) ||
        (root.navigator && root.navigator.standalone === true)
      );
    } catch {
      return false;
    }
  }

  function isIOSDevice() {
    try {
      return /iPhone|iPad|iPod/i.test(navigator.userAgent || "");
    } catch {
      return false;
    }
  }

  function detectDeviceLabel() {
    const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
    if (/iPhone/i.test(ua)) return "iPhone PWA";
    if (/iPad/i.test(ua)) return "iPad PWA";
    if (/Android/i.test(ua)) return "Android PWA";
    if (/Macintosh/i.test(ua)) return "Mac Desktop";
    if (/Windows/i.test(ua)) return "Windows PC";
    return "Thiết bị PMS";
  }

  async function subscribeDeviceToWebPush(silent = false) {
    const cfg = root.PMS_SUPABASE_CONFIG;
    const store = root.pmsClient;
    if (!cfg || !cfg.vapidPublicKey) {
      pushState.lastError = "Chưa cấu hình VAPID Public Key.";
      return { ok: false, error: pushState.lastError };
    }
    if (!("serviceWorker" in navigator) || !("PushManager" in root)) {
      pushState.lastError = isIOSDevice() && !isStandalonePwa()
        ? "Trên iPhone cần Thêm vào Màn hình chính (Safari → Chia sẻ → Thêm vào MH chính) để bật Push màn hình khóa."
        : "Trình duyệt chưa hỗ trợ PushManager.";
      return { ok: false, error: pushState.lastError };
    }
    if (getNotificationPermission() !== "granted") {
      return { ok: false, error: "Chưa cấp quyền thông báo." };
    }
    try {
      const reg = await navigator.serviceWorker.ready;
      if (!reg || !reg.pushManager) {
        return { ok: false, error: "Service Worker chưa sẵn sàng." };
      }
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(cfg.vapidPublicKey)
        });
      }
      const p256dhBuf = sub.getKey ? sub.getKey("p256dh") : null;
      const authBuf = sub.getKey ? sub.getKey("auth") : null;
      const p256dh = p256dhBuf ? bytesToBase64Url(p256dhBuf) : "";
      const auth = authBuf ? bytesToBase64Url(authBuf) : "";
      if (!sub.endpoint || !p256dh || !auth) {
        return { ok: false, error: "Không đọc được khóa Push thiết bị." };
      }

      pushState.endpoint = sub.endpoint;
      if (store && typeof store.upsertPushSubscription === "function") {
        const res = await store.upsertPushSubscription({
          endpoint: sub.endpoint,
          p256dh,
          auth,
          deviceLabel: detectDeviceLabel(),
          userAgent: navigator.userAgent || ""
        });
        if (res && res.ok) {
          pushState.subscribed = true;
          pushState.lastError = "";
          checkPushServerHealth(true).catch(() => {});
          if (state.drawerOpen) renderDrawer();
          return { ok: true, endpoint: sub.endpoint };
        }
        pushState.lastError = (res && res.error) || "Chưa lưu được đăng ký Push lên Supabase (hãy chạy SQL migration v2.9.1).";
        if (!silent) showToast(pushState.lastError, "error");
        if (state.drawerOpen) renderDrawer();
        return { ok: false, error: pushState.lastError };
      }
      return { ok: false, error: "Chế độ cục bộ không dùng Push Cloud." };
    } catch (err) {
      pushState.lastError = (err && err.message) || String(err);
      if (!silent) showToast(`Lỗi đăng ký Push màn hình khóa: ${pushState.lastError}`, "error");
      if (state.drawerOpen) renderDrawer();
      return { ok: false, error: pushState.lastError };
    }
  }

  async function requestDevicePermission() {
    unlockAudioContext();
    if (typeof Notification === "undefined") {
      showToast(
        isIOSDevice()
          ? "Trên iPhone: mở Safari → Chia sẻ → Thêm vào Màn hình chính, mở app từ màn hình chính rồi bật thông báo."
          : "Trình duyệt này chưa hỗ trợ thông báo đẩy hệ thống.",
        "error"
      );
      return "unsupported";
    }
    try {
      const perm = await Notification.requestPermission();
      if (perm === "granted") {
        const pushRes = await subscribeDeviceToWebPush(false);
        renderDrawer();
        updatePermissionLabels();
        showToast(
          pushRes.ok
            ? "✓ Đã bật thông báo màn hình khóa (APNs/FCM) cho thiết bị này!"
            : "✓ Đã bật thông báo thiết bị (đăng ký Push nền sẽ kích hoạt ngay sau khi cập nhật Supabase).",
          "success"
        );
        dispatchDeviceNotification({
          title: "Dongvan Hotel PMS — Đã bật thông báo!",
          body: pushRes.ok
            ? "Điện thoại của bạn sẽ nhận thông báo ngay ngoài màn hình khóa khi có nhân viên hoặc khách Website đặt phòng."
            : "Thông báo tức thì trong app đã sẵn sàng.",
          tag: "dvh-notif-enabled",
          urgent: false
        });
      } else {
        renderDrawer();
        updatePermissionLabels();
        if (perm === "denied") {
          showToast("Thông báo đang bị chặn — hãy mở Cài đặt trình duyệt/điện thoại để cho phép Dongvan Hotel gửi thông báo.", "error");
        }
      }
      return perm;
    } catch {
      return getNotificationPermission();
    }
  }

  // Called whenever ANY staff saves a new booking or deposit hold (PC, Mobile, Confirmation Hub)
  // Fires BOTH instant Realtime Broadcast (<300ms foreground) AND real Web Push to Manager/Super Admin lock screens!
  async function notifyManagersNewBooking(info = {}) {
    const store = root.pmsClient;
    const cfg = root.PMS_SUPABASE_CONFIG;
    const authUser = store && typeof store.getAuthState === "function" ? (store.getAuthState().user || {}) : {};
    const actorName = String(info.actorName || authUser.staffName || authUser.username || "Nhân viên").trim();
    const guestName = String(info.guestName || "Khách hàng").trim();
    const roomSummary = String(info.roomSummary || (info.roomId ? `P.${info.roomId}` : "Phòng")).trim();
    const codePart = info.bookingCode ? ` • Mã ${info.bookingCode}` : "";
    const chLabel = String(info.channelLabel || info.sourceName || "App PMS").trim();
    const dateRange = info.checkin && info.checkout
      ? `${formatDateVN(info.checkin)} → ${formatDateVN(info.checkout)}`
      : "";
    const amountTxt = info.totalAmount ? ` • ${formatVND(info.totalAmount)}` : "";

    const title = info.customTitle || `🔔 ${actorName} vừa đặt phòng mới (${chLabel})`;
    const body = `${guestName} • ${roomSummary}${dateRange ? ` • ${dateRange}` : ""}${amountTxt}${codePart}`;

    // 1. Instant foreground Realtime Broadcast for open Manager phones
    if (store && typeof store.broadcastStaffBookingEvent === "function") {
      store.broadcastStaffBookingEvent({
        title,
        body,
        guestName,
        roomSummary,
        bookingCode: info.bookingCode || "",
        refId: info.refId || "",
        channelKey: info.channelKey || "other",
        channelLabel: chLabel
      });
    }

    // 2. Real Lock-Screen Web Push (Apple APNs / Google FCM) via Supabase Edge Function
    if (cfg && cfg.pushFunctionUrl && cfg.anonKey) {
      try {
        const res = await fetch(cfg.pushFunctionUrl, {
          method: "POST",
          keepalive: true,
          headers: {
            "Content-Type": "application/json",
            apikey: cfg.anonKey,
            Authorization: `Bearer ${cfg.anonKey}`
          },
          body: JSON.stringify({
            eventType: info.eventType || "staff_booking_created",
            title,
            body,
            tag: `dvh-bk-${info.bookingCode || info.refId || Date.now()}`,
            refType: info.refType || "booking",
            refId: info.refId || "",
            bookingCode: info.bookingCode || "",
            targetRoles: ["super_admin", "manager"],
            excludeEndpoint: pushState.endpoint || ""
          })
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || (j && j.ok === false)) {
          pushState.serverHealth = {
            ok: false,
            error: (j && j.error) || `HTTP ${res.status}`,
            checkedAt: Date.now()
          };
        }
      } catch { /* non-blocking background push */ }
    }
  }

  // IMPORTANT: Delay happens SERVER-SIDE inside send-pms-push so iPhone can lock screen IMMEDIATELY
  // (iOS freezes client-side setTimeout the instant the screen locks!)
  async function sendLockScreenTestPush(delayMs = 5000) {
    const cfg = root.PMS_SUPABASE_CONFIG;
    if (!pushState.subscribed || !pushState.endpoint) {
      const subRes = await subscribeDeviceToWebPush(false);
      if (!subRes.ok) return subRes;
    }
    if (!cfg || !cfg.pushFunctionUrl || !cfg.anonKey) {
      showToast("Chưa có cấu hình Push Server (chế độ cục bộ).", "error");
      return { ok: false };
    }
    const sec = Math.max(1, Math.round(delayMs / 1000));
    showToast(`🔒 Hãy TẮT MÀN HÌNH ngay! Máy chủ sẽ đẩy thông báo thật sau ${sec} giây...`, "success");
    try {
      const res = await fetch(cfg.pushFunctionUrl, {
        method: "POST",
        keepalive: true,
        headers: {
          "Content-Type": "application/json",
          apikey: cfg.anonKey,
          Authorization: `Bearer ${cfg.anonKey}`
        },
        body: JSON.stringify({
          eventType: "test_push",
          delayMs,
          title: "🔔 Dongvan Hotel PMS — Thông báo màn hình khóa OK!",
          body: "Điện thoại quản lý đã nhận Push nền khi tắt màn hình thành công!",
          tag: `dvh-test-${Date.now()}`,
          onlyEndpoint: pushState.endpoint
        })
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j.ok || j.sent === 0) {
        const errTxt = (j && (j.error || j.message)) || `Lỗi gửi Push (HTTP ${res.status}) — kiểm tra Edge Function send-pms-push & VAPID Secrets trên Supabase.`;
        pushState.serverHealth = { ok: false, error: errTxt, checkedAt: Date.now() };
        if (state.drawerOpen) renderDrawer();
        showToast(`⚠️ ${errTxt}`, "error");
        return { ok: false, error: errTxt };
      }
      pushState.serverHealth = { ok: true, activeManagerDevices: Math.max(1, Number(j.totalTargets) || 1), error: "", checkedAt: Date.now() };
      if (state.drawerOpen) renderDrawer();
      return { ok: true, sent: j.sent };
    } catch {
      const errTxt = "Không kết nối được Edge Function send-pms-push trên Supabase (hãy deploy hàm này trước).";
      pushState.serverHealth = { ok: false, error: errTxt, checkedAt: Date.now() };
      if (state.drawerOpen) renderDrawer();
      showToast(`⚠️ ${errTxt}`, "error");
      return { ok: false, error: errTxt };
    }
  }

  function notifyInstantStaffBooking(delta) {
    if (!delta) return;
    const store = root.pmsClient;
    const role = store && typeof store.getRole === "function" ? store.getRole() : "";
    // Prioritize Super Admin & Manager alerts when another staff creates a booking
    if (role && role !== "super_admin" && role !== "manager") return;
    pushNotification({
      id: `staff_bk_${delta.bookingCode || delta.refId || delta.ts || Date.now()}`,
      kind: "booking",
      channelKey: delta.channelKey || "other",
      channelLabel: delta.channelLabel || "App PMS",
      title: delta.title || `🔔 ${delta.actor || "Nhân viên"} vừa đặt phòng mới`,
      body: delta.body || `${delta.guestName || "Khách"} • ${delta.roomSummary || ""}`,
      refType: "booking",
      refId: delta.refId || "",
      createdAt: delta.ts || new Date().toISOString()
    }, { notifyOS: true, chime: true, urgent: true });
    showToast(delta.title || "🔔 Vừa có nhân viên tạo đặt phòng mới!", "success");
  }

  async function dispatchDeviceNotification({ title, body, tag, refType, refId, urgent = true }) {
    if (getNotificationPermission() !== "granted") return false;
    const opts = {
      body: String(body || ""),
      icon: "./icon-192.png",
      badge: "./icon-192.png",
      tag: tag || `dvh-${Date.now()}`,
      renotify: true,
      requireInteraction: Boolean(urgent),
      silent: false,
      vibrate: urgent ? [240, 100, 240, 100, 360] : [180, 90, 180],
      timestamp: Date.now(),
      data: { url: "./", refType: refType || "notif", refId: refId || "" }
    };
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.ready) {
        const reg = await navigator.serviceWorker.ready;
        if (reg && typeof reg.showNotification === "function") {
          await reg.showNotification(title, opts);
          return true;
        }
      }
    } catch { /* fall through to Window Notification */ }
    try {
      const n = new Notification(title, opts);
      n.onclick = () => {
        try { root.focus(); } catch {}
        openDrawer();
      };
      return true;
    } catch {
      return false;
    }
  }

  function showToast(msg, type = "info") {
    if (root.PMSAppBridge && typeof root.PMSAppBridge.showToast === "function") {
      root.PMSAppBridge.showToast(msg, type);
    }
  }

  function updateAppBadge(unreadCount) {
    try {
      if (typeof navigator !== "undefined" && typeof navigator.setAppBadge === "function") {
        if (unreadCount > 0) navigator.setAppBadge(unreadCount).catch(() => {});
        else if (typeof navigator.clearAppBadge === "function") navigator.clearAppBadge().catch(() => {});
      }
    } catch { /* ignore */ }
  }

  function pushNotification(item, { notifyOS = true, chime = true, urgent = true } = {}) {
    if (!item || !item.id) return;
    if (state.feed.some((x) => x.id === item.id)) return;
    const entry = {
      id: item.id,
      kind: item.kind || "booking", // "website_hold" | "booking" | "hold_expired"
      channelKey: item.channelKey || "website",
      channelLabel: item.channelLabel || "Website",
      title: item.title || "Thông báo mới",
      body: item.body || "",
      refType: item.refType || "booking", // "hold" | "booking"
      refId: item.refId || "",
      createdAt: item.createdAt || new Date().toISOString(),
      read: false
    };
    state.feed.unshift(entry);
    if (state.feed.length > MAX_FEED) state.feed.length = MAX_FEED;
    saveFeed();
    updateBadges();
    if (state.drawerOpen) renderDrawer();

    if (chime) playChime(urgent);
    if (notifyOS) {
      dispatchDeviceNotification({
        title: entry.title,
        body: entry.body,
        tag: entry.id,
        refType: entry.refType,
        refId: entry.refId,
        urgent
      });
    }
  }

  // Instant <300ms handler called directly when Website Realtime Broadcast lands on WebSocket
  function notifyInstantWebsiteHold(delta) {
    if (!delta) return;
    const holdId = String(delta.holdId || delta.requestCode || `web_${Date.now()}`).trim();
    state.knownHoldIds.add(holdId);
    const roomsStr = Array.isArray(delta.roomIds) && delta.roomIds.length
      ? delta.roomIds.map((r) => `P.${r}`).join(", ")
      : (delta.roomsSummary || "Website");
    const payNote = delta.paymentChoice === "staff_contact" ? " • CẦN LỄ TÂN LIÊN HỆ NGAY" : "";
    const guest = String(delta.guestName || "Khách Website").replace(/^\[Web\]\s*/i, "");
    pushNotification({
      id: `hold_${holdId}`,
      kind: "website_hold",
      channelKey: "website",
      channelLabel: "Website • Tức thì",
      title: `⏳ Khách Website chờ đặt cọc 15p: ${guest}`,
      body: `${roomsStr} • ${formatDateVN(delta.checkin)} → ${formatDateVN(delta.checkout)} • ${formatVND(delta.totalAmount)}${delta.phone ? ` • SĐT ${delta.phone}` : ""}${payNote}`,
      refType: "hold",
      refId: holdId,
      createdAt: delta.ts || new Date().toISOString()
    }, { notifyOS: true, chime: true, urgent: true });
    showToast(`🔔 Khách Website vừa giữ phòng 15p: ${guest} (${roomsStr})!`, "success");
  }

  function getActiveWebsite15mHolds() {
    const store = root.pmsClient;
    const Core = root.PMSCore;
    if (!store || typeof store.getDepositHolds !== "function") return [];
    const nowMs = Date.now();
    return (store.getDepositHolds() || []).filter((h) => {
      if (!h || h.status !== "waiting") return false;
      const is15m = h.holdType === "website_15m" || (Boolean(h.expiresAt) && (String(h.id || "").startsWith("web_") || h.channelKey === "website"));
      if (!is15m) return false;
      if (Core && typeof Core.isDepositHoldExpired === "function") {
        return !Core.isDepositHoldExpired(h, nowMs);
      }
      return h.expiresAt ? Date.parse(h.expiresAt) > nowMs : true;
    });
  }

  function syncFromStore(storeInstance) {
    const store = storeInstance || root.pmsClient;
    const Core = root.PMSCore;
    if (!store) return;
    const status = typeof store.getStatus === "function" ? (store.getStatus() || {}) : {};
    const bookings = typeof store.getBookings === "function" ? (store.getBookings() || []) : [];
    const holds = typeof store.getDepositHolds === "function" ? (store.getDepositHolds() || []) : [];

    // Wait until initial cloud sync completes before arming live diff (prevents 60-badge flood on open!)
    if (!state.initialized) {
      if (status.mode === "server" && !status.lastSyncedAt && bookings.length === 0 && holds.length === 0) {
        updateBadges();
        return;
      }
      bookings.forEach((b) => { if (b && b.id) state.knownBookingIds.add(b.id); });
      holds.forEach((h) => { if (h && h.id) state.knownHoldIds.add(h.id); });
      state.initialized = true;

      // Ensure currently active 15m website holds appear in feed if not already recorded
      const active15m = getActiveWebsite15mHolds();
      active15m.forEach((h) => {
        const feedId = `hold_${h.id}`;
        if (!state.feed.some((f) => f.id === feedId)) {
          const roomsStr = (h.roomIds || []).map((r) => `P.${r}`).join(", ");
          const payNote = h.paymentChoice === "staff_contact" ? " • Khách yêu cầu lễ tân liên hệ" : "";
          pushNotification({
            id: feedId,
            kind: "website_hold",
            channelKey: "website",
            channelLabel: "Website",
            title: `⏳ Khách chờ đặt cọc 15p: ${String(h.groupName || "").replace(/^\[Web\]\s*/i, "")}`,
            body: `${roomsStr} • ${formatDateVN(h.checkin)} → ${formatDateVN(h.checkout)} • ${formatVND(h.totalAmount)}${payNote}`,
            refType: "hold",
            refId: h.id,
            createdAt: h.createdAt
          }, { notifyOS: false, chime: false });
        }
      });

      renderLiveHoldBanners();
      updateBadges();
      return;
    }

    // Subsequent live syncs: detect brand-new bookings & brand-new website holds!
    const unseenBookings = [];
    for (let i = 0; i < bookings.length; i++) {
      const b = bookings[i];
      if (!b || !b.id || state.knownBookingIds.has(b.id)) continue;
      state.knownBookingIds.add(b.id);
      if (Core && typeof Core.isBookingCancelled === "function" && Core.isBookingCancelled(b)) continue;
      unseenBookings.push(b);
    }

    // Guard: if >= 6 unseen bookings arrive in a single snapshot (e.g. cloud re-login / JSON restore),
    // seed silently instead of flooding 60 stale alerts when opening the app!
    const isBulkHydrate = unseenBookings.length >= 6;
    const channels = (Core && Core.CHANNELS) || [];
    if (!isBulkHydrate) {
      for (let i = 0; i < unseenBookings.length; i++) {
        const b = unseenBookings[i];
        const chObj = channels.find((c) => c.key === b.channelKey);
        const chLabel = (chObj && chObj.label) || b.sourceName || "Nền tảng liên kết";
        pushNotification({
          id: `bk_${b.id}`,
          kind: "booking",
          channelKey: b.channelKey || "other",
          channelLabel: chLabel,
          title: `📥 Booking mới [${chLabel}]: ${b.guestName || "Khách"}`,
          body: `P.${b.roomId} • ${formatDateVN(b.checkin)} → ${formatDateVN(b.checkout)} • ${formatVND(b.totalAmount)}${b.bookingCode ? ` • Mã ${b.bookingCode}` : ""}`,
          refType: "booking",
          refId: b.id,
          createdAt: b.createdAt || new Date().toISOString()
        }, { notifyOS: true, chime: true });
      }
    }

    for (let i = 0; i < holds.length; i++) {
      const h = holds[i];
      if (!h || !h.id || state.knownHoldIds.has(h.id)) continue;
      state.knownHoldIds.add(h.id);
      if (h.status !== "waiting") continue;
      const isWeb = h.holdType === "website_15m" || h.channelKey === "website" || String(h.id).startsWith("web_");
      const roomsStr = (h.roomIds || []).map((r) => `P.${r}`).join(", ");
      const payNote = h.paymentChoice === "staff_contact" ? " • CẦN LỄ TÂN LIÊN HỆ NGAY" : "";
      pushNotification({
        id: `hold_${h.id}`,
        kind: "website_hold",
        channelKey: isWeb ? "website" : (h.channelKey || "zalo"),
        channelLabel: isWeb ? "Website" : (h.sourceName || "Chờ cọc"),
        title: isWeb
          ? `⏳ Khách chờ đặt cọc 15p (Website): ${String(h.groupName || "").replace(/^\[Web\]\s*/i, "")}`
          : `⏳ Đoàn chờ cọc mới: ${h.groupName}`,
        body: `${roomsStr} • ${formatDateVN(h.checkin)} → ${formatDateVN(h.checkout)} • ${formatVND(h.totalAmount)}${h.phone ? ` • SĐT ${h.phone}` : ""}${payNote}`,
        refType: "hold",
        refId: h.id,
        createdAt: h.createdAt || new Date().toISOString()
      }, { notifyOS: true, chime: true });
    }

    renderLiveHoldBanners();
    updateBadges();
  }

  async function sweepExpired15mHolds() {
    if (state.expiryBusy) return;
    const store = root.pmsClient;
    const Core = root.PMSCore;
    if (!store || !Core || typeof store.getDepositHolds !== "function") return;
    const holds = store.getDepositHolds() || [];
    const nowMs = Date.now();
    const expiredWaiting = holds.filter((h) =>
      h && h.status === "waiting" &&
      (h.holdType === "website_15m" || Boolean(h.expiresAt)) &&
      Core.isDepositHoldExpired(h, nowMs)
    );
    if (!expiredWaiting.length) return;

    // Notify in-app & OS about each newly expired 15m hold
    expiredWaiting.forEach((h) => {
      if (state.notifiedExpiredIds.has(h.id)) return;
      state.notifiedExpiredIds.add(h.id);
      const roomsStr = (h.roomIds || []).map((r) => `P.${r}`).join(", ");
      pushNotification({
        id: `exp_${h.id}`,
        kind: "hold_expired",
        channelKey: "website",
        channelLabel: "Tự động hủy 15p",
        title: `⏰ Hết 15p chờ cọc — Đã tự động hủy giữ phòng`,
        body: `${String(h.groupName || "").replace(/^\[Web\]\s*/i, "")} (${roomsStr} • ${formatDateVN(h.checkin)}) chưa thanh toán trong 15 phút. Phòng đã mở lại trống.`,
        refType: "hold",
        refId: h.id,
        createdAt: new Date().toISOString()
      }, { notifyOS: true, chime: false });
    });

    // Persist status='expired' if current user has write permissions
    const canWrite = typeof store.can === "function" ? store.can("bookings:write") : true;
    if (!canWrite || typeof store.saveDepositHolds !== "function") {
      renderLiveHoldBanners();
      return;
    }

    state.expiryBusy = true;
    try {
      const nowIso = new Date().toISOString();
      const expiredSet = new Set(expiredWaiting.map((h) => h.id));
      const nextHolds = holds.map((h) =>
        expiredSet.has(h.id) ? { ...h, status: "expired", updatedAt: nowIso } : h
      );
      await store.saveDepositHolds(nextHolds);
    } catch {
      // Retry next cycle if offline
    } finally {
      state.expiryBusy = false;
      renderLiveHoldBanners();
      updateBadges();
    }
  }

  function renderLiveHoldBanners() {
    const active = getActiveWebsite15mHolds();
    const pcBanner = $("web-hold-live-banner");
    const mBanner = $("m-web-hold-live-banner");

    if (!active.length) {
      if (pcBanner) pcBanner.style.display = "none";
      if (mBanner) mBanner.style.display = "none";
      return;
    }

    const itemsHtml = active.map((h) => {
      const name = String(h.groupName || "").replace(/^\[Web\]\s*/i, "");
      const roomsStr = (h.roomIds || []).map((r) => `P.${r}`).join(", ");
      const countdown = formatCountdown(h.expiresAt) || "15:00";
      const contactTag = h.paymentChoice === "staff_contact"
        ? `<span class="web-hold-contact-tag">📞 Cần liên hệ lễ tân</span>`
        : "";
      return `
        <div class="web-hold-live-item" data-live-hold-id="${escapeHtml(h.id)}">
          <div class="web-hold-live-info">
            <strong>⏳ Khách Website đang chờ đặt cọc: ${escapeHtml(name)}</strong>
            ${contactTag}
            <span>${escapeHtml(roomsStr)} • ${formatDateVN(h.checkin)} → ${formatDateVN(h.checkout)} • ${formatVND(h.totalAmount)}${h.phone ? ` • 📞 ${escapeHtml(h.phone)}` : ""}</span>
          </div>
          <div class="web-hold-live-right">
            <span class="web-hold-countdown-pill" data-hold-expires="${escapeHtml(h.expiresAt)}">⏱ ${countdown}</span>
            <button type="button" class="btn btn-sm btn-primary" data-notif-open-hold="${escapeHtml(h.id)}">Mở chốt cọc</button>
          </div>
        </div>
      `;
    }).join("");

    if (pcBanner) {
      pcBanner.innerHTML = itemsHtml;
      pcBanner.style.display = "flex";
    }
    if (mBanner) {
      mBanner.innerHTML = itemsHtml;
      mBanner.style.display = "flex";
    }
  }

  function tickCountdowns() {
    document.querySelectorAll("[data-hold-expires]").forEach((el) => {
      const exp = el.getAttribute("data-hold-expires");
      const val = formatCountdown(exp);
      el.textContent = val ? `⏱ ${val}` : "⏱ 00:00";
    });
  }

  function updateBadges() {
    const unread = state.feed.filter((x) => !x.read).length;
    const active15m = getActiveWebsite15mHolds().length;
    const badgeTotal = unread + active15m;

    const pcBadge = $("notif-count-badge");
    const mBadge = $("m-notif-badge");
    const mTopBadge = $("m-topbar-notif-badge");
    const mDrawerBadge = $("m-drawer-notif-badge");
    const pcBtn = $("btn-open-notifications");
    const mBtn = $("m-btn-open-notifications");
    const mTopBtn = $("m-btn-topbar-notif");
    const txt = badgeTotal > 99 ? "99+" : String(badgeTotal);

    [pcBadge, mBadge, mTopBadge, mDrawerBadge].forEach((b) => {
      if (!b) return;
      b.textContent = txt;
      b.style.display = badgeTotal > 0 ? "inline-flex" : "none";
    });
    if (pcBtn) pcBtn.classList.toggle("has-unread", badgeTotal > 0);
    if (mBtn) mBtn.classList.toggle("has-unread", badgeTotal > 0);
    if (mTopBtn) mTopBtn.classList.toggle("has-unread", badgeTotal > 0);

    updateAppBadge(badgeTotal);
  }

  function updatePermissionLabels() {
    const perm = getNotificationPermission();
    const menuLabel = $("pc-notif-perm-label");
    if (menuLabel) {
      menuLabel.textContent = perm === "granted"
        ? "Thông báo thiết bị: Đang bật"
        : (perm === "denied" ? "Thông báo bị chặn (mở Cài đặt)" : "Bật thông báo điện thoại / PC");
    }
  }

  function renderDrawer() {
    const modal = $("pms-notifications-modal");
    const body = $("pms-notif-list");
    const permBar = $("pms-notif-perm-bar");
    if (!modal || !body) return;

    const perm = getNotificationPermission();
    const iosNotInstalled = isIOSDevice() && !isStandalonePwa();
    if (permBar) {
      if (perm === "granted") {
        const sh = pushState.serverHealth;
        const pwaCheck = !iosNotInstalled
          ? `<span style="color:#15803d;">✅ App cài đúng chuẩn</span>`
          : `<span style="color:#b45309;">⚠️ iPhone cần mở từ Màn hình chính</span>`;
        const subCheck = pushState.subscribed
          ? `<span style="color:#15803d;">✅ Thiết bị đã đăng ký Push</span>`
          : `<span style="color:#dc2626;">❌ Chưa lưu thiết bị (${escapeHtml(pushState.lastError || "chạy SQL v2.9.1")})</span>`;
        const srvCheck = !sh
          ? `<span style="color:#64748b;">⏳ Bấm Kiểm tra máy chủ Push</span>`
          : sh.ok
            ? `<span style="color:#15803d;">✅ Máy chủ APNs/FCM OK (${sh.activeManagerDevices || 0} máy Quản lý)</span>`
            : `<span style="color:#dc2626;">❌ ${escapeHtml(sh.error || "Chưa deploy send-pms-push")}</span>`;

        permBar.innerHTML = `
          <div class="notif-perm-row is-granted" style="flex-direction:column; align-items:stretch; gap:8px;">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
              <span>⚡ <strong>Thông báo màn hình khóa (APNs/FCM)</strong></span>
              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                ${!pushState.subscribed ? `<button type="button" class="btn btn-sm btn-primary" id="btn-notif-resub-push">📲 Đăng ký máy này</button>` : ""}
                <button type="button" class="btn btn-sm btn-primary" id="btn-notif-lockscreen-test" title="Gửi Push thật từ máy chủ sau 5 giây — bấm xong tắt màn hình ngay để kiểm tra">🔒 Thử màn hình khóa (5s)</button>
                <button type="button" class="btn btn-sm" id="btn-notif-check-health">🩺 Kiểm tra đẩy nền</button>
                <button type="button" class="btn btn-sm" id="btn-notif-sync-now">🔄 Quét ngay</button>
                <button type="button" class="btn btn-sm" id="btn-notif-toggle-sound">${state.soundEnabled ? "🔊 Chuông: Bật" : "🔇 Chuông: Tắt"}</button>
              </div>
            </div>
            <div style="display:flex; gap:10px; flex-wrap:wrap; font-size:11.5px; line-height:1.45; padding-top:4px; border-top:1px dashed rgba(22,163,74,0.28);">
              ${pwaCheck}
              <span>•</span>
              ${subCheck}
              <span>•</span>
              ${srvCheck}
            </div>
            ${iosNotInstalled ? `<div style="font-size:11.5px; color:#92400e;">💡 Trên iPhone: để nhận thông báo khi <strong>tắt màn hình</strong>, hãy mở Safari → Chia sẻ → <strong>Thêm vào Màn hình chính</strong> rồi mở app từ biểu tượng đó.</div>` : ""}
          </div>
        `;
      } else if (perm === "denied") {
        permBar.innerHTML = `
          <div class="notif-perm-row is-denied">
            <span>⚠️ Trình duyệt đang chặn thông báo. Hãy vào <strong>Cài đặt điện thoại / trình duyệt → Thông báo → Cho phép Dongvan Hotel</strong> để nhận báo khi khóa màn hình.</span>
          </div>
        `;
      } else if (perm === "default") {
        permBar.innerHTML = `
          <div class="notif-perm-row is-default">
            <span>📲 Bật thông báo để nhận cảnh báo ngay ngoài <strong>màn hình khóa điện thoại</strong> khi có nhân viên đặt phòng hoặc khách Website chờ cọc!</span>
            <button type="button" class="btn btn-sm btn-primary" id="btn-notif-enable-push">🔔 Bật thông báo màn hình khóa</button>
          </div>
        `;
      } else {
        permBar.innerHTML = `
          <div class="notif-perm-row is-default">
            <span>🔔 Để nhận thông báo khi <strong>điện thoại đang tắt màn hình</strong> trên iPhone/iPad: mở trang bằng <strong>Safari → Chia sẻ (⬆) → Thêm vào Màn hình chính</strong> (iOS 16.4+), sau đó mở app từ màn hình chính và bấm Bật thông báo.</span>
          </div>
        `;
      }
    }

    // Active 15-min Website holds pinned on top
    const active15m = getActiveWebsite15mHolds();
    const pinnedHtml = active15m.length
      ? `<div class="notif-pinned-section">
          <div class="notif-section-title">⏳ ĐANG GIỮ PHÒNG CHỜ ĐẶT CỌC 15 PHÚT (${active15m.length})</div>
          ${active15m.map((h) => `
            <div class="notif-card is-hold" data-notif-jump-type="hold" data-notif-jump-id="${escapeHtml(h.id)}">
              <div class="notif-card-top">
                <span class="notif-ch-pill ch-website">🌐 Website • Giữ 15p</span>
                <span class="web-hold-countdown-pill" data-hold-expires="${escapeHtml(h.expiresAt)}">⏱ ${formatCountdown(h.expiresAt)}</span>
              </div>
              <div class="notif-card-title">${escapeHtml(String(h.groupName || "").replace(/^\[Web\]\s*/i, ""))} ${h.phone ? `• ${escapeHtml(h.phone)}` : ""}</div>
              <div class="notif-card-body">Phòng ${(h.roomIds || []).map((r) => `P.${escapeHtml(r)}`).join(", ")} • ${formatDateVN(h.checkin)} → ${formatDateVN(h.checkout)} • ${formatVND(h.totalAmount)}${h.paymentChoice === "staff_contact" ? " • <b>Khách yêu cầu lễ tân liên hệ</b>" : ""}</div>
            </div>
          `).join("")}
        </div>`
      : "";

    const filtered = state.feed.filter((item) => {
      if (state.filter === "website") return item.channelKey === "website" || item.kind === "website_hold";
      if (state.filter === "ota") return ["booking", "agoda", "airbnb"].includes(item.channelKey);
      if (state.filter === "holds") return item.kind === "website_hold" || item.kind === "hold_expired";
      return true;
    });

    const listHtml = filtered.length
      ? filtered.map((it) => `
          <div class="notif-card ${it.read ? "is-read" : "is-unread"}" data-notif-id="${escapeHtml(it.id)}" data-notif-jump-type="${escapeHtml(it.refType)}" data-notif-jump-id="${escapeHtml(it.refId)}">
            <div class="notif-card-top">
              <span class="notif-ch-pill ch-${escapeHtml(it.channelKey)}">${escapeHtml(it.channelLabel)}</span>
              <span class="notif-time">${escapeHtml(formatClock(it.createdAt))}</span>
            </div>
            <div class="notif-card-title">${escapeHtml(it.title)}</div>
            <div class="notif-card-body">${escapeHtml(it.body)}</div>
          </div>
        `).join("")
      : `<div class="notif-empty">Chưa có thông báo booking mới nào trong mục này. Mọi đơn đặt phòng mới từ nhân viên, Website, Booking.com, Agoda, Airbnb, Zalo, Gmail sẽ tự động hiển thị tại đây.</div>`;

    body.innerHTML = `${pinnedHtml}<div class="notif-section-title" style="margin-top:${pinnedHtml ? "12px" : "0"};">LỊCH SỬ THÔNG BÁO BOOKING &amp; CHỜ CỌC</div>${listHtml}`;

    document.querySelectorAll("[data-notif-filter]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-notif-filter") === state.filter);
    });
  }

  function openDrawer() {
    const modal = $("pms-notifications-modal");
    if (!modal) return;
    state.drawerOpen = true;
    modal.classList.add("open");
    if (getNotificationPermission() === "granted" && !pushState.subscribed) {
      subscribeDeviceToWebPush(true).catch(() => {});
    }
    renderDrawer();
  }

  function closeDrawer() {
    const modal = $("pms-notifications-modal");
    if (modal) modal.classList.remove("open");
    state.drawerOpen = false;
  }

  function markAllRead() {
    state.feed.forEach((x) => { x.read = true; });
    saveFeed();
    updateBadges();
    if (state.drawerOpen) renderDrawer();
  }

  function handleJump(refType, refId) {
    closeDrawer();
    if (refType === "hold") {
      if (root.PMSDepositHoldsUI && typeof root.PMSDepositHoldsUI.openAll === "function") {
        root.PMSDepositHoldsUI.openAll("waiting");
      }
      return;
    }
    if (refType === "booking" && refId) {
      if (root.PMSAppBridge && typeof root.PMSAppBridge.openBookingById === "function") {
        root.PMSAppBridge.openBookingById(refId);
      } else if (root.PMSMobile && typeof root.PMSMobile.openBooking === "function") {
        root.PMSMobile.openBooking(refId);
      }
    }
  }

  function bindEvents() {
    document.addEventListener("click", (e) => {
      if (e.target.closest("#btn-open-notifications") || e.target.closest("#m-btn-open-notifications") || e.target.closest("#m-btn-topbar-notif")) {
        openDrawer();
        if (getNotificationPermission() === "granted") {
          checkPushServerHealth(true).catch(() => {});
        }
        return;
      }
      if (e.target.closest("#btn-close-notifications") || e.target === $("pms-notifications-modal")) {
        closeDrawer();
        return;
      }
      if (e.target.closest("#btn-notif-mark-all-read")) {
        markAllRead();
        return;
      }
      if (e.target.closest("#btn-notif-enable-push") || e.target.closest("#btn-pc-notif-perm")) {
        requestDevicePermission();
        return;
      }
      if (e.target.closest("#btn-notif-resub-push")) {
        subscribeDeviceToWebPush(false).then((r) => {
          if (r && r.ok) showToast("✓ Đã đăng ký thông báo màn hình khóa thành công!", "success");
        });
        return;
      }
      if (e.target.closest("#btn-notif-check-health")) {
        checkPushServerHealth(false);
        return;
      }
      if (e.target.closest("#btn-notif-lockscreen-test")) {
        sendLockScreenTestPush(5000);
        return;
      }
      if (e.target.closest("#btn-notif-test-push")) {
        playChime();
        dispatchDeviceNotification({
          title: "🔔 Thử nghiệm thông báo Dongvan Hotel PMS",
          body: "Thông báo đẩy trên thiết bị của bạn đang hoạt động chính xác!",
          tag: `dvh-test-${Date.now()}`
        });
        showToast("Đã gửi thông báo thử nghiệm về thiết bị!", "success");
        return;
      }
      if (e.target.closest("#btn-notif-toggle-sound")) {
        state.soundEnabled = !state.soundEnabled;
        try { localStorage.setItem(SOUND_KEY, state.soundEnabled ? "1" : "0"); } catch {}
        renderDrawer();
        return;
      }
      const filterBtn = e.target.closest("[data-notif-filter]");
      if (filterBtn) {
        state.filter = filterBtn.getAttribute("data-notif-filter") || "all";
        renderDrawer();
        return;
      }
      const openHoldBtn = e.target.closest("[data-notif-open-hold]");
      if (openHoldBtn) {
        handleJump("hold", openHoldBtn.getAttribute("data-notif-open-hold"));
        return;
      }
      if (e.target.closest("#btn-notif-sync-now")) {
        const store = root.pmsClient;
        if (store && typeof store.pullLatest === "function") {
          showToast("⚡ Đang quét đơn mới từ Website & PMS...", "info");
          store.pullLatest().then(() => {
            syncFromStore(store);
            renderDrawer();
            showToast("✓ Đã đồng bộ mới nhất!", "success");
          }).catch(() => {});
        }
        return;
      }
      const card = e.target.closest("[data-notif-jump-type]");
      if (card) {
        const nid = card.getAttribute("data-notif-id");
        if (nid) {
          const entry = state.feed.find((x) => x.id === nid);
          if (entry && !entry.read) {
            entry.read = true;
            saveFeed();
            updateBadges();
          }
        }
        handleJump(card.getAttribute("data-notif-jump-type"), card.getAttribute("data-notif-jump-id"));
      }
    });

    // Unlock Web Audio API on first gesture so background notifications play chime immediately!
    const onGesture = () => {
      unlockAudioContext();
      document.removeEventListener("pointerdown", onGesture);
      document.removeEventListener("keydown", onGesture);
    };
    document.addEventListener("pointerdown", onGesture, { passive: true });
    document.addEventListener("keydown", onGesture, { passive: true });

    if (navigator.serviceWorker && typeof navigator.serviceWorker.addEventListener === "function") {
      navigator.serviceWorker.addEventListener("message", (ev) => {
        const d = ev && ev.data ? ev.data : {};
        if (d.type === "NOTIF_CLICK") {
          handleJump(d.refType || "hold", d.refId || "");
        } else if (d.type === "PUSH_RECEIVED" && d.payload) {
          const store = root.pmsClient;
          if (store && typeof store.pullLatest === "function") {
            store.pullLatest().catch(() => {});
          }
        }
      });
    }
  }

  function start() {
    loadFeed();
    bindEvents();
    updatePermissionLabels();
    updateBadges();

    // Hook into pmsClient updates once available
    const attach = () => {
      const store = root.pmsClient;
      if (!store) {
        setTimeout(attach, 250);
        return;
      }
      syncFromStore(store);
      if (typeof store.subscribe === "function") {
        store.subscribe(() => {
          syncFromStore(store);
          // Silently ensure Web Push subscription is registered on Supabase after login
          if (getNotificationPermission() === "granted" && !pushState.subscribed) {
            const auth = typeof store.getAuthState === "function" ? store.getAuthState() : null;
            if (auth && auth.authenticated) {
              subscribeDeviceToWebPush(true).catch(() => {});
            }
          }
        });
      }
      if (getNotificationPermission() === "granted") {
        setTimeout(() => subscribeDeviceToWebPush(true).catch(() => {}), 1800);
      }
      // Run 1-second countdown ticker + 15-second auto-expiry sweep
      if (!state.tickTimer) state.tickTimer = setInterval(tickCountdowns, 1000);
      if (!state.sweepTimer) {
        setTimeout(sweepExpired15mHolds, 2500);
        state.sweepTimer = setInterval(sweepExpired15mHolds, 15000);
      }
    };
    attach();
  }

  root.PMSNotifications = {
    openDrawer,
    closeDrawer,
    requestDevicePermission,
    subscribeDeviceToWebPush,
    checkPushServerHealth,
    sendLockScreenTestPush,
    notifyManagersNewBooking,
    notifyInstantStaffBooking,
    syncFromStore,
    pushNotification,
    notifyInstantWebsiteHold,
    sweepExpired15mHolds,
    renderLiveHoldBanners,
    getActiveWebsite15mHolds,
    getUnreadCount: () => state.feed.filter((x) => !x.read).length + getActiveWebsite15mHolds().length
  };

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
    else start();
  }
})(typeof window !== "undefined" ? window : globalThis);
