/* ==========================================================================
   Dongvan Ville du H'mong Hotel PMS — Customer Email Notification Bridge
   Sends automated "Đặt phòng thành công" confirmation email to the guest
   after payment is recorded / confirmed in Dongvan Hotel PMS.
   Primary: Supabase Edge Function (send-booking-email via Resend)
   Fallback: Pre-filled mailto: confirmation voucher (works 100% offline/no-backend)
   ========================================================================== */

(function initPmsEmailNotify(root) {
  "use strict";

  function extractGuestEmail(booking) {
    if (!booking || typeof booking !== "object") return "";
    const direct = String(booking.guestEmail || booking.email || "").trim();
    if (direct && direct.includes("@")) return direct;
    const notes = String(booking.notes || booking.note || "");
    const m = notes.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    return m ? m[0].trim() : "";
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

  function buildConfirmationPayload(booking, paymentSummary, groupBookings) {
    const list = Array.isArray(groupBookings) && groupBookings.length > 0 ? groupBookings : [booking];
    const roomIds = [...new Set(list.map((b) => String(b.roomId || "")).filter(Boolean))];
    const roomsLabel = roomIds.map((r) => `Phòng ${r}`).join(", ");
    const totalAmount = paymentSummary ? Number(paymentSummary.totalPayable || paymentSummary.roomAmount || 0) : list.reduce((s, b) => s + (Number(b.totalAmount) || 0), 0);
    const paidAmount = paymentSummary ? Number(paymentSummary.netPaid || 0) : list.reduce((s, b) => s + (Number(b.paidAmount) || 0), 0);
    const guestEmail = extractGuestEmail(booking);

    return {
      guestName: String(booking.guestName || "").replace(/^\[Web\]\s*/i, "").trim(),
      guestEmail,
      phone: String(booking.phone || ""),
      bookingCode: String(booking.bookingCode || booking.id || ""),
      roomId: String(booking.roomId || ""),
      roomsLabel,
      checkin: String(booking.checkin || ""),
      checkout: String(booking.checkout || ""),
      totalAmount,
      paidAmount,
      remainingAmount: Math.max(0, totalAmount - paidAmount)
    };
  }

  function buildConfirmationMailto(booking, paymentSummary, groupBookings) {
    const p = buildConfirmationPayload(booking, paymentSummary, groupBookings);
    const subject = `[Xác nhận đặt phòng thành công ${p.bookingCode}] Dongvan Ville du H'mong Hotel`;
    const body = [
      `Kính chào Quý khách ${p.guestName},`,
      ``,
      `Dongvan Ville du H'mong Hotel trân trọng xác nhận đã nhận được thanh toán của Quý khách. Đặt phòng đã được XÁC NHẬN THÀNH CÔNG:`,
      `- Mã đặt phòng: ${p.bookingCode}`,
      `- Phòng đã giữ: ${p.roomsLabel}`,
      `- Nhận phòng (Check-in): ${formatDateVN(p.checkin)} (sau 14:00)`,
      `- Trả phòng (Check-out): ${formatDateVN(p.checkout)} (trước 12:00)`,
      `- Tổng tiền phòng: ${formatVND(p.totalAmount)}`,
      `- Đã thanh toán xác nhận: ${formatVND(p.paidAmount)}`,
      `- Còn lại thanh toán khi đến: ${formatVND(p.remainingAmount)}`,
      ``,
      `Tiện ích đã bao gồm:`,
      `• Buffet sáng Tầng 5 hàng ngày (06:30 – 09:30)`,
      `• Wi-Fi miễn phí Tầng 1–5 (Pass: 88888888)`,
      `• Bãi đậu xe con, xe máy, xe khách miễn phí ngay tại sân khách sạn`,
      ``,
      `Chỉ đường Google Maps: https://maps.app.goo.gl/Pei97nPDmJuwmZFC9`,
      `Hotline / Zalo / WhatsApp: 0912 883 025`,
      `Email: dongvanvilleduhmong@gmail.com`,
      ``,
      `Hân hạnh đón tiếp Quý khách tại Cao nguyên đá Đồng Văn!`
    ].join("\n");

    return {
      email: p.guestEmail,
      subject,
      body,
      mailtoUrl: `mailto:${encodeURIComponent(p.guestEmail)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`
    };
  }

  async function sendGuestPaymentConfirmation(booking, paymentSummary, groupBookings) {
    const payload = buildConfirmationPayload(booking, paymentSummary, groupBookings);
    if (!payload.guestEmail) {
      return { ok: false, code: "NO_EMAIL", error: "Đơn đặt phòng chưa có email khách hàng." };
    }
    const mailto = buildConfirmationMailto(booking, paymentSummary, groupBookings);
    const cfg = root.PMS_SUPABASE_CONFIG || {};
    const fnUrl = cfg.emailFunctionUrl || (cfg.url ? `${cfg.url.replace(/\/$/, "")}/functions/v1/send-booking-email` : "");

    if (!fnUrl || typeof fetch !== "function") {
      return { ok: false, code: "FALLBACK_MAILTO", ...mailto };
    }

    try {
      const headers = { "Content-Type": "application/json" };
      if (cfg.anonKey) {
        headers["apikey"] = cfg.anonKey;
        headers["Authorization"] = `Bearer ${cfg.anonKey}`;
      }
      const res = await fetch(fnUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ type: "payment_confirmed_guest", payload })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data && data.ok) {
        return { ok: true, id: data.id || "", email: payload.guestEmail };
      }
      return {
        ok: false,
        code: (data && data.code) || "FALLBACK_MAILTO",
        error: (data && data.error) || "Chưa kích hoạt dịch vụ gửi email tự động trên Supabase.",
        ...mailto
      };
    } catch {
      return { ok: false, code: "FALLBACK_MAILTO", error: "Không thể kết nối máy chủ email.", ...mailto };
    }
  }

  root.PMSEmailNotify = {
    extractGuestEmail,
    buildConfirmationPayload,
    buildConfirmationMailto,
    sendGuestPaymentConfirmation
  };
})(typeof window !== "undefined" ? window : globalThis);
