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

  function escHtml(val) {
    return String(val ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function buildConfirmationVoucherHtml(booking, paymentSummary, groupBookings) {
    const p = buildConfirmationPayload(booking, paymentSummary, groupBookings);
    const issuedAt = new Date().toLocaleString("vi-VN", {
      hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit", year: "numeric"
    });
    const isPaidFull = p.totalAmount > 0 && p.paidAmount >= p.totalAmount;
    const payStatusBadge = isPaidFull
      ? "✓ ĐÃ THANH TOÁN ĐỦ 100% • PAID IN FULL"
      : p.paidAmount > 0
        ? "✓ ĐÃ XÁC NHẬN ĐẶT CỌC • DEPOSIT CONFIRMED"
        : "✓ ĐÃ XÁC NHẬN GIỮ PHÒNG • CONFIRMED";

    return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Phiếu xác nhận đặt phòng ${escHtml(p.bookingCode)} — Dongvan Ville du H'mong Hotel</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 24px 16px; background: #f3ede4; font-family: "Be Vietnam Pro", -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif; color: #2b211b; }
    .voucher-sheet { max-width: 720px; margin: 0 auto; background: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 18px 46px rgba(82, 24, 7, 0.14); border: 1px solid #e4d8c8; }
    .voucher-head { background: linear-gradient(135deg, #3e1206 0%, #521807 65%, #6b220d 100%); color: #fff8ee; padding: 28px 30px; text-align: center; }
    .voucher-kicker { font-size: 11px; letter-spacing: 2px; text-transform: uppercase; color: #e8c594; font-weight: 700; }
    .voucher-head h1 { margin: 8px 0 4px; font-size: 26px; font-family: Georgia, "Times New Roman", serif; letter-spacing: 0.4px; }
    .voucher-sub { font-size: 13px; opacity: 0.9; }
    .voucher-stamp { display: inline-block; margin-top: 14px; padding: 6px 18px; border-radius: 999px; background: #15803d; color: #ffffff; font-size: 12px; font-weight: 700; letter-spacing: 0.5px; }
    .voucher-body { padding: 26px 30px 28px; }
    .voucher-meta-bar { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; padding-bottom: 14px; border-bottom: 1.5px dashed #e2d5c4; margin-bottom: 18px; font-size: 13px; color: #6e5d52; }
    .voucher-code { font-size: 18px; font-weight: 800; color: #521807; }
    table.v-table { width: 100%; border-collapse: collapse; font-size: 14px; margin-bottom: 18px; }
    table.v-table td { padding: 10px 8px; border-bottom: 1px solid #efe7dc; vertical-align: top; }
    table.v-table td.lbl { width: 42%; color: #6e5d52; font-weight: 500; }
    table.v-table td.val { font-weight: 700; color: #221914; text-align: right; }
    .money-box { background: #fbf8f3; border: 1.5px solid #dfd1be; border-radius: 12px; padding: 14px 18px; margin-bottom: 18px; }
    .money-row { display: flex; justify-content: space-between; padding: 6px 0; font-size: 14px; }
    .money-row.paid { color: #15803d; font-weight: 800; font-size: 15px; }
    .money-row.rem { border-top: 1px dashed #d8c8b3; margin-top: 6px; padding-top: 10px; font-weight: 800; color: #521807; font-size: 15px; }
    .perks-box { background: #edf5f1; border: 1px solid #c9e1d5; border-radius: 12px; padding: 14px 18px; font-size: 13px; line-height: 1.65; color: #1e4b3a; margin-bottom: 14px; }
    .rules-box { background: #fcfaf6; border: 1px solid #e6dccf; border-radius: 12px; padding: 12px 16px; font-size: 12.5px; line-height: 1.6; color: #5a4a40; margin-bottom: 18px; }
    .voucher-foot { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; padding-top: 14px; border-top: 1px solid #efe7dc; font-size: 12.5px; color: #6e5d52; }
    .action-bar { max-width: 720px; margin: 0 auto 14px; display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
    .btn { border: 1px solid #d5c5b0; background: #ffffff; color: #521807; border-radius: 999px; padding: 9px 18px; font-size: 13px; font-weight: 700; cursor: pointer; text-decoration: none; }
    .btn.primary { background: #521807; color: #ffffff; border-color: #521807; }
    @media print { body { background: #ffffff; padding: 0; } .action-bar { display: none !important; } .voucher-sheet { box-shadow: none; border: none; } }
  </style>
</head>
<body>
  <div class="action-bar">
    <button type="button" class="btn primary" onclick="window.print()">🖨️ In / Lưu PDF Phiếu xác nhận</button>
    <button type="button" class="btn" onclick="window.close()">Đóng</button>
  </div>
  <article class="voucher-sheet">
    <header class="voucher-head">
      <div class="voucher-kicker">PHIẾU XÁC NHẬN ĐẶT PHÒNG • BOOKING CONFIRMATION VOUCHER</div>
      <h1>Dongvan Ville du H'mong Hotel</h1>
      <div class="voucher-sub">Cao nguyên đá Đồng Văn, Hà Giang • Hotline / Zalo / WhatsApp: 0912 883 025</div>
      <div class="voucher-stamp">${payStatusBadge}</div>
    </header>
    <div class="voucher-body">
      <div class="voucher-meta-bar">
        <div>Mã xác nhận / Booking Code: <span class="voucher-code">${escHtml(p.bookingCode || "DVH")}</span></div>
        <div>Ngày xuất phiếu: <strong>${escHtml(issuedAt)}</strong></div>
      </div>

      <table class="v-table">
        <tr><td class="lbl">Họ và tên khách hàng</td><td class="val">${escHtml(p.guestName)}</td></tr>
        <tr><td class="lbl">Số điện thoại liên hệ</td><td class="val">${escHtml(p.phone || "—")}</td></tr>
        ${p.guestEmail ? `<tr><td class="lbl">Email nhận phiếu</td><td class="val">${escHtml(p.guestEmail)}</td></tr>` : ""}
        <tr><td class="lbl">Phòng đã xác nhận</td><td class="val">${escHtml(p.roomsLabel)}</td></tr>
        <tr><td class="lbl">Nhận phòng (Check-in)</td><td class="val">${escHtml(formatDateVN(p.checkin))} (Sau 14:00)</td></tr>
        <tr><td class="lbl">Trả phòng (Check-out)</td><td class="val">${escHtml(formatDateVN(p.checkout))} (Trước 12:00)</td></tr>
      </table>

      <div class="money-box">
        <div class="money-row"><span>Tổng tiền lưu trú</span><strong>${escHtml(formatVND(p.totalAmount))}</strong></div>
        <div class="money-row paid"><span>✓ Số tiền đã thanh toán xác nhận</span><span>${escHtml(formatVND(p.paidAmount))}</span></div>
        <div class="money-row rem"><span>Còn lại thanh toán khi nhận phòng</span><span>${escHtml(formatVND(p.remainingAmount))}</span></div>
      </div>

      <div class="perks-box">
        <strong>Quyền lợi &amp; Tiện ích bao gồm trong giá phòng:</strong><br/>
        • Buffet sáng hàng ngày tại Tầng 5: <strong>06:30 – 09:30</strong><br/>
        • Wi-Fi miễn phí toàn khách sạn (Tầng 1 – Tầng 5), mật khẩu: <strong>88888888</strong><br/>
        • Trà, cà phê, 02 chai nước khoáng mỗi ngày • Điều hòa 2 chiều nóng/lạnh • Bình nóng lạnh 30L<br/>
        • Bãi đậu xe con, xe máy, xe khách miễn phí ngay tại sân Dongvan Ville du H'mong Hotel
      </div>

      <div class="rules-box">
        <strong>Nội quy Nhận / Trả phòng khách sạn:</strong><br/>
        • Check-in tiêu chuẩn: <strong>Sau 14:00</strong> (Check-in sớm 07:00–trước 13:00: <strong>50%</strong> giá phòng • Trước 07:00: <strong>100%</strong> giá phòng).<br/>
        • Check-out tiêu chuẩn: <strong>Trước 12:00</strong> (Check-out muộn sau 14:00–16:00: <strong>30%</strong> • sau 16:00–18:00: <strong>50%</strong> • sau 18:00: <strong>100%</strong> giá phòng).<br/>
        • Quý khách vui lòng xuất trình Phiếu xác nhận này cùng CCCD/Hộ chiếu tại quầy lễ tân khi nhận phòng.
      </div>

      <footer class="voucher-foot">
        <div>
          <strong>Dongvan Ville du H'mong Hotel</strong><br/>
          CÔNG TY CỔ PHẦN PHÁT TRIỂN ĐẦU TƯ ABT VIỆT NAM • BIDV: 8695558888<br/>
          Email: dongvanvilleduhmong@gmail.com • Maps: maps.app.goo.gl/Pei97nPDmJuwmZFC9
        </div>
        <div style="text-align:right;">
          <strong style="color:#521807;">Bộ phận Lễ tân &amp; Đặt phòng</strong><br/>
          Xác nhận điện tử — Không cần đóng dấu đỏ
        </div>
      </footer>
    </div>
  </article>
</body>
</html>`;
  }

  function openBookingVoucher(booking, paymentSummary, groupBookings) {
    const html = buildConfirmationVoucherHtml(booking, paymentSummary, groupBookings);
    const popup = root.open("", "_blank", "width=820,height=920");
    if (popup && popup.document) {
      popup.document.open();
      popup.document.write(html);
      popup.document.close();
      return { ok: true, mode: "popup" };
    }
    // Fallback if popup blocked: trigger downloadable HTML voucher
    try {
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `Phieu-Xac-Nhan-${String((booking && booking.bookingCode) || "DVH").replace(/[^A-Za-z0-9_-]/g, "")}.html`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      return { ok: true, mode: "download" };
    } catch {
      return { ok: false };
    }
  }

  root.PMSEmailNotify = {
    extractGuestEmail,
    buildConfirmationPayload,
    buildConfirmationMailto,
    buildConfirmationVoucherHtml,
    openBookingVoucher,
    sendGuestPaymentConfirmation
  };
})(typeof window !== "undefined" ? window : globalThis);
