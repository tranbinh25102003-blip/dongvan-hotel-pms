// ============================================================================
// Dongvan Ville du H'mong Hotel — Automated Booking Email Edge Function
// Deploy on Supabase Edge Functions (Deno) + Resend (3,000 free emails/month)
//
// Handles 2 branded HTML email types:
//   1. "new_website_booking"     -> Alert sent to Hotel Email (dongvanvilleduhmong@gmail.com)
//   2. "payment_confirmed_guest" -> Branded confirmation voucher sent to Customer's Email
//                                   automatically after payment is confirmed in PMS!
//
// Secrets required on Supabase Dashboard -> Edge Functions -> Secrets:
//   - RESEND_API_KEY   (free key from https://resend.com)
//   - MAIL_FROM        (e.g. "Dongvan Ville du H'mong Hotel <booking@dongvanvilleduhmong.com>"
//                       or "Dongvan Ville du H'mong Hotel <onboarding@resend.dev>" for instant testing)
//   - HOTEL_EMAIL      (default: dongvanvilleduhmong@gmail.com)
// ============================================================================

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function esc(val: unknown): string {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtVnd(amount: unknown): string {
  const n = Math.round(Number(amount) || 0);
  return `${n.toLocaleString("vi-VN")} đ`;
}

function fmtDate(iso: unknown): string {
  const s = String(iso || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const [y, m, d] = s.split("-");
  return `${d}/${m}/${y}`;
}

function buildHotelAlertHtml(p: Record<string, unknown>): string {
  const roomsText = Array.isArray(p.items) && p.items.length > 0
    ? (p.items as Array<Record<string, unknown>>)
        .map((it) => `${esc(it.roomCategoryName || it.roomCategoryId)} × ${esc(it.roomQty || 1)} phòng`)
        .join("<br/>")
    : `${esc(p.roomCategoryName || p.roomCategoryId)} × ${esc(p.roomQty || 1)} phòng`;

  const assigned = Array.isArray(p.assignedRooms) && p.assignedRooms.length > 0
    ? (p.assignedRooms as string[]).map((r) => `P.${esc(r)}`).join(", ")
    : "Xem trong Ô Giữ phòng 15 phút trên PMS";

  const isStaffContact = String(p.paymentChoice || "") === "staff_contact";
  const payLabel = String(p.paymentChoice || "") === "full_100"
    ? "Chuyển khoản trọn gói 100% BIDV"
    : isStaffContact
      ? "⚠ YÊU CẦU LỄ TÂN LIÊN HỆ TƯ VẤN TRƯỚC KHI CỌC"
      : "Chuyển khoản cọc 50% BIDV";

  return `
  <div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:0 auto;background:#f7f3ec;padding:24px;border-radius:14px;">
    <div style="background:#521807;color:#fff8ee;padding:22px 26px;border-radius:12px 12px 0 0;">
      <div style="font-size:12px;letter-spacing:1.4px;text-transform:uppercase;color:#fcd34d;">⏳ KHÁCH ĐANG CHỜ ĐẶT CỌC (GIỮ PHÒNG 15 PHÚT) — WEBSITE</div>
      <h1 style="margin:6px 0 0;font-size:22px;">Dongvan Ville du H'mong Hotel</h1>
      <div style="margin-top:6px;font-size:14px;opacity:0.95;">Mã giữ phòng: <strong>${esc(p.requestCode)}</strong></div>
    </div>
    <div style="background:#ffffff;padding:24px 26px;border-radius:0 0 12px 12px;border:1px solid #e6dccf;border-top:none;">
      <div style="margin:0 0 16px;padding:12px 14px;background:#fffbeb;border:1px solid #f59e0b;border-radius:8px;font-size:13.5px;color:#92400e;">
        <strong>⏳ Trạng thái:</strong> Hệ thống đang tạm giữ phòng trên <strong>Dongvan Hotel PMS</strong> trong <strong>15 phút</strong>. Nếu sau 15 phút khách chưa thanh toán cọc, giữ phòng sẽ tự động hủy để mở lại trên website.
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:14px;color:#2b211b;">
        <tr><td style="padding:8px 0;border-bottom:1px solid #efe7dc;color:#6e5d52;width:38%;">Khách hàng</td><td style="padding:8px 0;border-bottom:1px solid #efe7dc;"><strong>${esc(p.guestName)}</strong></td></tr>
        <tr><td style="padding:8px 0;border-bottom:1px solid #efe7dc;color:#6e5d52;">SĐT / Zalo / WhatsApp</td><td style="padding:8px 0;border-bottom:1px solid #efe7dc;"><strong>${esc(p.phone)}</strong></td></tr>
        <tr><td style="padding:8px 0;border-bottom:1px solid #efe7dc;color:#6e5d52;">Email khách</td><td style="padding:8px 0;border-bottom:1px solid #efe7dc;">${esc(p.email || "—")}</td></tr>
        <tr><td style="padding:8px 0;border-bottom:1px solid #efe7dc;color:#6e5d52;">Phương án khách chọn</td><td style="padding:8px 0;border-bottom:1px solid #efe7dc;"><strong style="color:${isStaffContact ? "#b45309" : "#15803d"};">${payLabel}</strong></td></tr>
        <tr><td style="padding:8px 0;border-bottom:1px solid #efe7dc;color:#6e5d52;">Hạng phòng</td><td style="padding:8px 0;border-bottom:1px solid #efe7dc;"><strong>${roomsText}</strong></td></tr>
        <tr><td style="padding:8px 0;border-bottom:1px solid #efe7dc;color:#6e5d52;">Phòng đang giữ tạm</td><td style="padding:8px 0;border-bottom:1px solid #efe7dc;"><strong>${assigned}</strong></td></tr>
        <tr><td style="padding:8px 0;border-bottom:1px solid #efe7dc;color:#6e5d52;">Nhận / Trả phòng</td><td style="padding:8px 0;border-bottom:1px solid #efe7dc;"><strong>${fmtDate(p.checkin)} → ${fmtDate(p.checkout)}</strong> (${esc(p.nights || 1)} đêm)</td></tr>
        <tr><td style="padding:8px 0;border-bottom:1px solid #efe7dc;color:#6e5d52;">Số khách</td><td style="padding:8px 0;border-bottom:1px solid #efe7dc;">${esc(p.adults || 2)} người lớn${Number(p.child6To10) > 0 ? `, ${esc(p.child6To10)} trẻ 6–10t` : ""}${Number(p.extraBeds) > 0 ? `, ${esc(p.extraBeds)} giường phụ` : ""}</td></tr>
        <tr><td style="padding:8px 0;border-bottom:1px solid #efe7dc;color:#6e5d52;">Tổng tạm tính</td><td style="padding:8px 0;border-bottom:1px solid #efe7dc;"><strong style="color:#521807;font-size:16px;">${fmtVnd(p.estimatedTotal)}</strong> (Cọc 50%: ${fmtVnd(p.depositAmount)})</td></tr>
        <tr><td style="padding:8px 0;color:#6e5d52;">Ghi chú / Giờ nhận-trả</td><td style="padding:8px 0;">${esc(p.notes || "Không có")}</td></tr>
      </table>
      <div style="margin-top:18px;padding:12px 14px;background:#f4ece0;border-radius:8px;font-size:13px;color:#521807;">
        <strong>Thao tác lễ tân:</strong> Mở app <strong>Dongvan Hotel PMS</strong> → mục <strong>⏳ Chờ cọc / 🔔 Thông báo</strong> → liên hệ khách qua SĐT/Zalo <strong>${esc(p.phone)}</strong> → sau khi khách chuyển khoản BIDV 8695558888, bấm <strong>Chốt cọc → Thành phòng</strong> &amp; xác nhận thanh toán để gửi <strong>Phiếu xác nhận đặt phòng</strong> cho khách.
      </div>
    </div>
  </div>`;
}

function buildGuestConfirmationHtml(p: Record<string, unknown>): string {
  const roomDisplay = p.roomsLabel || (p.roomId ? `Phòng ${p.roomId}` : "Phòng tiêu chuẩn");
  const paid = Number(p.paidAmount) || 0;
  const total = Number(p.totalAmount) || 0;
  const remaining = Math.max(0, total - paid);

  return `
  <div style="font-family:Arial,Helvetica,sans-serif;max-width:660px;margin:0 auto;background:#f7f3ec;padding:24px;border-radius:14px;">
    <div style="background:#521807;color:#fff8ee;padding:28px 26px;border-radius:12px 12px 0 0;text-align:center;">
      <div style="font-size:12px;letter-spacing:1.8px;text-transform:uppercase;color:#e8c594;">PHIẾU XÁC NHẬN ĐẶT PHÒNG • BOOKING CONFIRMATION VOUCHER</div>
      <h1 style="margin:8px 0 4px;font-size:25px;">Dongvan Ville du H'mong Hotel</h1>
      <div style="font-size:13px;opacity:0.9;">Cao nguyên đá Đồng Văn • Hà Giang, Việt Nam • Hotline: 0912 883 025</div>
      <div style="display:inline-block;margin-top:12px;padding:6px 16px;background:#15803d;color:#ffffff;border-radius:999px;font-size:12px;font-weight:700;letter-spacing:0.6px;">✓ ĐÃ XÁC NHẬN THANH TOÁN • CONFIRMED</div>
    </div>
    <div style="background:#ffffff;padding:26px;border-radius:0 0 12px 12px;border:1px solid #e6dccf;border-top:none;">
      <p style="margin:0 0 14px;font-size:15px;color:#2b211b;">
        Kính chào Quý khách <strong>${esc(p.guestName)}</strong>,
      </p>
      <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#3d3028;">
        <strong>Dongvan Ville du H'mong Hotel</strong> trân trọng gửi tới Quý khách <strong>Phiếu Xác Nhận Đặt Phòng chính thức</strong> sau khi hệ thống xác nhận đã nhận thanh toán thành công:
      </p>

      <div style="background:#f9f5ef;border:1.5px solid #d9c8b2;border-radius:10px;padding:16px 18px;margin-bottom:18px;">
        <table style="width:100%;border-collapse:collapse;font-size:14px;color:#2b211b;">
          <tr><td style="padding:8px 0;border-bottom:1px solid #ebe2d5;color:#6e5d52;width:44%;">Mã phiếu / Booking Code</td><td style="padding:8px 0;border-bottom:1px solid #ebe2d5;"><strong style="color:#521807;font-size:15px;">${esc(p.bookingCode || "DVH")}</strong></td></tr>
          <tr><td style="padding:8px 0;border-bottom:1px solid #ebe2d5;color:#6e5d52;">Tên khách hàng</td><td style="padding:8px 0;border-bottom:1px solid #ebe2d5;"><strong>${esc(p.guestName)}</strong> ${p.phone ? `• ${esc(p.phone)}` : ""}</td></tr>
          <tr><td style="padding:8px 0;border-bottom:1px solid #ebe2d5;color:#6e5d52;">Phòng đã xác nhận</td><td style="padding:8px 0;border-bottom:1px solid #ebe2d5;"><strong>${esc(roomDisplay)}</strong></td></tr>
          <tr><td style="padding:8px 0;border-bottom:1px solid #ebe2d5;color:#6e5d52;">Nhận phòng (Check-in)</td><td style="padding:8px 0;border-bottom:1px solid #ebe2d5;"><strong>${fmtDate(p.checkin)}</strong> (sau 14:00)</td></tr>
          <tr><td style="padding:8px 0;border-bottom:1px solid #ebe2d5;color:#6e5d52;">Trả phòng (Check-out)</td><td style="padding:8px 0;border-bottom:1px solid #ebe2d5;"><strong>${fmtDate(p.checkout)}</strong> (trước 12:00)</td></tr>
          <tr><td style="padding:8px 0;border-bottom:1px solid #ebe2d5;color:#6e5d52;">Tổng tiền lưu trú</td><td style="padding:8px 0;border-bottom:1px solid #ebe2d5;"><strong>${fmtVnd(total)}</strong></td></tr>
          <tr><td style="padding:8px 0;border-bottom:1px solid #ebe2d5;color:#6e5d52;">Số tiền đã thanh toán</td><td style="padding:8px 0;border-bottom:1px solid #ebe2d5;"><strong style="color:#15803d;font-size:15px;">✓ ${fmtVnd(paid)}</strong></td></tr>
          <tr><td style="padding:8px 0;color:#6e5d52;">Còn lại thanh toán khi nhận phòng</td><td style="padding:8px 0;"><strong style="color:#521807;">${fmtVnd(remaining)}</strong></td></tr>
        </table>
      </div>

      <div style="background:#edf5f1;border:1px solid #cce3d8;border-radius:10px;padding:14px 16px;font-size:13px;color:#1e4b3a;line-height:1.65;margin-bottom:14px;">
        <strong>Quyền lợi &amp; Tiện ích đã bao gồm:</strong><br/>
        • Buffet sáng hàng ngày tại Tầng 5: <strong>06:30 – 09:30</strong><br/>
        • Wi-Fi miễn phí toàn khách sạn (Tầng 1 – Tầng 5), mật khẩu: <strong>88888888</strong><br/>
        • Trà, cà phê &amp; 02 chai nước khoáng miễn phí mỗi ngày • Điều hòa 2 chiều nóng/lạnh<br/>
        • Bãi đậu xe con, xe máy, xe khách miễn phí ngay tại sân khách sạn
      </div>

      <div style="background:#fcfaf6;border:1px solid #e6dccf;border-radius:10px;padding:12px 15px;font-size:12.5px;color:#5a4a40;line-height:1.6;">
        <strong>Nội quy Nhận / Trả phòng:</strong> Check-in tiêu chuẩn sau 14:00 (07:00–trước 13:00: 50%; trước 07:00: 100%) • Check-out tiêu chuẩn trước 12:00 (sau 14:00–16:00: 30%; sau 16:00–18:00: 50%; sau 18:00: 100%). Vui lòng xuất trình Phiếu xác nhận này cùng CCCD/Hộ chiếu khi nhận phòng.
      </div>

      <p style="margin:18px 0 6px;font-size:13px;color:#5a4a40;line-height:1.6;">
        📍 <strong>Chỉ đường Google Maps:</strong> <a href="https://maps.app.goo.gl/Pei97nPDmJuwmZFC9" style="color:#521807;">Dongvan Ville du H'mong Hotel</a><br/>
        📞 <strong>Hotline / Zalo / WhatsApp (24/7):</strong> 0912 883 025 (+84 912 883 025)<br/>
        ✉️ <strong>Email:</strong> dongvanvilleduhmong@gmail.com
      </p>
    </div>
  </div>`;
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
    const body = await req.json();
    const type = String(body?.type || "");
    const payload = (body?.payload && typeof body.payload === "object") ? body.payload : {};

    const apiKey = Deno.env.get("RESEND_API_KEY") || "";
    const mailFrom = Deno.env.get("MAIL_FROM") || "Dongvan Ville du H'mong Hotel <onboarding@resend.dev>";
    const hotelEmail = Deno.env.get("HOTEL_EMAIL") || "dongvanvilleduhmong@gmail.com";

    if (!apiKey) {
      return new Response(JSON.stringify({ ok: false, code: "NOT_CONFIGURED", error: "RESEND_API_KEY not configured on Edge Function" }), {
        status: 503,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    let toEmail = "";
    let subject = "";
    let html = "";
    let replyTo = hotelEmail;

    if (type === "new_website_booking") {
      toEmail = hotelEmail;
      const prefix = String(payload.paymentChoice || "") === "staff_contact"
        ? `[CHỜ ĐẶT CỌC 15P • LIÊN HỆ LỄ TÂN ${payload.requestCode || ""}]`
        : `[CHỜ ĐẶT CỌC 15 PHÚT ${payload.requestCode || ""}]`;
      subject = `${prefix} ${payload.guestName || "Khách mới"} (${fmtDate(payload.checkin)} → ${fmtDate(payload.checkout)})`;
      html = buildHotelAlertHtml(payload);
      if (payload.email && String(payload.email).includes("@")) {
        replyTo = String(payload.email).trim();
      }
    } else if (type === "payment_confirmed_guest") {
      toEmail = String(payload.guestEmail || payload.email || "").trim();
      if (!toEmail || !toEmail.includes("@")) {
        return new Response(JSON.stringify({ ok: false, code: "MISSING_EMAIL", error: "Thiếu email khách hàng." }), {
          status: 400,
          headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
        });
      }
      subject = `[Phiếu xác nhận đặt phòng ${payload.bookingCode || ""}] Dongvan Ville du H'mong Hotel`;
      html = buildGuestConfirmationHtml(payload);
      replyTo = hotelEmail;
    } else {
      return new Response(JSON.stringify({ ok: false, code: "INVALID_TYPE", error: "Unsupported email type" }), {
        status: 400,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    const resendRes = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: mailFrom,
        to: [toEmail],
        reply_to: replyTo,
        subject,
        html,
      }),
    });

    const resendData = await resendRes.json().catch(() => ({}));
    if (!resendRes.ok) {
      return new Response(JSON.stringify({ ok: false, error: resendData?.message || "Resend error", detail: resendData }), {
        status: 502,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ ok: true, id: resendData?.id || "", to: toEmail, type }), {
      status: 200,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: String(err) }), {
      status: 500,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }
});
