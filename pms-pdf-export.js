/* ==========================================================================
   Dongvan Ville du H'mong Hotel — Native Binary PDF Exporter (pms-pdf-export.js)
   Zero-dependency, 100% offline A4 PDF 1.4 generator designed for both
   Mobile PWA (iOS/Android native Share Sheet -> Zalo/Email/Files) and PC.
   Renders full Vietnamese diacritics cleanly at 200 DPI (1654x2339 px).
   ========================================================================== */

(function (root) {
  "use strict";

  const A4_PT_W = 595.28;
  const A4_PT_H = 841.89;
  const CANVAS_W = 1654; // 200 DPI A4 portrait
  const CANVAS_H = 2339;
  const MARGIN_X = 86;
  const CONTENT_W = CANVAS_W - MARGIN_X * 2;
  const FONT_SERIF = '"Times New Roman", "Liberation Serif", "DejaVu Serif", Georgia, serif';
  const FONT_SANS = '"Inter", "DejaVu Sans", "Liberation Sans", system-ui, -apple-system, sans-serif';

  function fmtNum(val) {
    const n = Math.round(Number(val) || 0);
    return n.toLocaleString("en-US");
  }

  function safeStr(val, fallback = "") {
    const s = val == null ? "" : String(val).trim();
    return s || fallback;
  }

  function sanitizeFilenameToken(val) {
    return safeStr(val, "Dongvan")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) || "Dongvan";
  }

  function loadLogoImage() {
    return new Promise((resolve) => {
      if (typeof Image === "undefined") {
        resolve(null);
        return;
      }
      const img = new Image();
      img.crossOrigin = "anonymous";
      const timer = setTimeout(() => resolve(null), 1200);
      img.onload = () => {
        clearTimeout(timer);
        resolve(img);
      };
      img.onerror = () => {
        clearTimeout(timer);
        resolve(null);
      };
      img.src = "./logo.jpg";
    });
  }

  function wrapLines(ctx, text, maxWidth) {
    const raw = String(text || "");
    if (!raw) return [""];
    const words = raw.split(/\s+/);
    const lines = [];
    let current = "";
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const test = current ? `${current} ${w}` : w;
      if (ctx.measureText(test).width <= maxWidth) {
        current = test;
      } else {
        if (current) lines.push(current);
        if (ctx.measureText(w).width > maxWidth) {
          let chunk = "";
          for (const ch of w) {
            if (ctx.measureText(chunk + ch).width > maxWidth && chunk) {
              lines.push(chunk);
              chunk = ch;
            } else {
              chunk += ch;
            }
          }
          current = chunk;
        } else {
          current = w;
        }
      }
    }
    if (current) lines.push(current);
    return lines.length ? lines : [""];
  }

  function drawWrappedText(ctx, text, x, y, maxWidth, lineHeight, opts = {}) {
    const align = opts.align || "left";
    const indentFirst = opts.indentFirst || 0;
    const lines = [];
    const words = String(text || "").split(/\s+/);
    let cur = "";
    let isFirst = true;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const limit = isFirst ? maxWidth - indentFirst : maxWidth;
      const test = cur ? `${cur} ${w}` : w;
      if (ctx.measureText(test).width <= limit) {
        cur = test;
      } else {
        if (cur) {
          lines.push({ text: cur, first: isFirst });
          isFirst = false;
        }
        cur = w;
      }
    }
    if (cur) lines.push({ text: cur, first: isFirst });

    ctx.textAlign = align;
    let curY = y;
    for (const ln of lines) {
      const drawX = align === "left" ? (x + (ln.first ? indentFirst : 0)) : x;
      ctx.fillText(ln.text, drawX, curY);
      curY += lineHeight;
    }
    return curY;
  }

  function getStatusStyle(paymentState) {
    switch (paymentState) {
      case "paid_full":
        return { bg: "#dcfce7", border: "#16a34a", fg: "#166534", label: "ĐÃ THANH TOÁN ĐỦ 100%" };
      case "deposited":
        return { bg: "#dbeafe", border: "#2563eb", fg: "#1e40af", label: "ĐÃ ĐẶT CỌC (CÒN NỢ KHI ĐẾN)" };
      case "overdue_deposit":
        return { bg: "#fee2e2", border: "#dc2626", fg: "#991b1b", label: "QUÁ HẠN ĐẶT CỌC" };
      case "cancel_dispute":
        return { bg: "#f3e8ff", border: "#9333ea", fg: "#6b21a8", label: "HỦY VƯỚNG QUY ĐỊNH KHÁCH SẠN" };
      default:
        return { bg: "#fef9c3", border: "#ca8a04", fg: "#854d0e", label: "CHỜ ĐẶT CỌC" };
    }
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
  }

  async function renderBookingConfirmationCanvas(data) {
    if (!data || typeof document === "undefined") {
      throw new Error("Không có dữ liệu xác nhận đặt phòng hoặc thiếu trình duyệt Canvas.");
    }

    const canvas = document.createElement("canvas");
    canvas.width = CANVAS_W;
    canvas.height = CANVAS_H;
    const ctx = canvas.getContext("2d");

    // Clean white A4 page background
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
    ctx.textBaseline = "top";

    // Subtle double border frame
    ctx.strokeStyle = "#e5dccb";
    ctx.lineWidth = 2;
    ctx.strokeRect(42, 42, CANVAS_W - 84, CANVAS_H - 84);

    let y = 70;
    const logoImg = await loadLogoImage();

    // Top Hotel Header
    const headerLeftX = logoImg ? MARGIN_X + 112 : MARGIN_X;
    if (logoImg) {
      ctx.save();
      drawRoundedRect(ctx, MARGIN_X, y + 4, 92, 92, 14);
      ctx.clip();
      ctx.drawImage(logoImg, MARGIN_X, y + 4, 92, 92);
      ctx.restore();
      ctx.strokeStyle = "#d6c8b0";
      ctx.lineWidth = 1.5;
      drawRoundedRect(ctx, MARGIN_X, y + 4, 92, 92, 14);
      ctx.stroke();
    }

    ctx.textAlign = "left";
    ctx.fillStyle = "#b91c1c";
    ctx.font = `700 32px ${FONT_SERIF}`;
    ctx.fillText("DONGVAN VILLE DU H'MONG HOTEL", headerLeftX, y);
    y += 38;

    ctx.fillStyle = "#92400e";
    ctx.font = `700 21px ${FONT_SERIF}`;
    ctx.fillText("✦  ✦  ✦   Dong Van Karst Plateau • Tuyen Quang   ✦  ✦  ✦", headerLeftX, y);
    y += 30;

    ctx.fillStyle = "#1f2937";
    ctx.font = `400 22px ${FONT_SERIF}`;
    ctx.fillText("Địa chỉ (Address): Tổ 5, xã Đồng Văn, tỉnh Tuyên Quang / Group 5, Dong Van, Tuyen Quang", headerLeftX, y);
    y += 28;
    ctx.fillText("Điện thoại (Tel): 0219.3856885   •   Hotline: 0912.122.721 - 0912.251.169   •   Email: Dongvanvilleduhmong@gmail.com", headerLeftX, y);
    y += 36;

    // Gold divider
    ctx.strokeStyle = "#d97706";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(MARGIN_X, y);
    ctx.lineTo(MARGIN_X + CONTENT_W, y);
    ctx.stroke();
    y += 16;

    // Date line right-aligned
    ctx.textAlign = "right";
    ctx.fillStyle = "#374151";
    ctx.font = `italic 23px ${FONT_SERIF}`;
    ctx.fillText(`Hà Nội / Đồng Văn, ngày ${safeStr(data.issueDateVN, "—")}`, MARGIN_X + CONTENT_W, y);
    y += 32;

    // Document Title
    ctx.textAlign = "center";
    ctx.fillStyle = "#111827";
    ctx.font = `700 34px ${FONT_SERIF}`;
    ctx.fillText("XÁC NHẬN ĐẶT PHÒNG (BOOKING CONFIRMATION)", CANVAS_W / 2, y);
    y += 44;

    // Payment Status & Deposit Due Badge Pill
    const st = getStatusStyle(data.paymentState);
    const dueLabel = data.depositDueDateVN ? `  |  Hạn đặt cọc: ${data.depositDueDateVN}` : "";
    const statusBannerText = `TRẠNG THÁI: ${safeStr(data.paymentStateLabel, st.label).toUpperCase()}${dueLabel}`;
    ctx.font = `700 22px ${FONT_SANS}`;
    const pillW = Math.min(CONTENT_W, Math.max(540, ctx.measureText(statusBannerText).width + 64));
    const pillX = (CANVAS_W - pillW) / 2;
    drawRoundedRect(ctx, pillX, y, pillW, 44, 22);
    ctx.fillStyle = st.bg;
    ctx.fill();
    ctx.strokeStyle = st.border;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = st.fg;
    ctx.textAlign = "center";
    ctx.fillText(statusBannerText, CANVAS_W / 2, y + 10);
    y += 60;

    // Metadata Info Box (2 columns)
    const metaBoxH = 166;
    drawRoundedRect(ctx, MARGIN_X, y, CONTENT_W, metaBoxH, 12);
    ctx.fillStyle = "#faf8f5";
    ctx.fill();
    ctx.strokeStyle = "#d6cec2";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    const col1X = MARGIN_X + 24;
    const col1ValX = MARGIN_X + 248;
    const col2X = MARGIN_X + CONTENT_W * 0.54;
    const col2ValX = col2X + 206;
    const platformDisplay = data.unitName && data.channelLabel && data.unitName !== data.channelLabel
      ? `${data.unitName} (${data.channelLabel})`
      : safeStr(data.unitName || data.channelLabel, "Khách lẻ");

    const metaRows = [
      ["Người nhận (Guest):", safeStr(data.recipientName, "—"), "Người gửi (Sender):", safeStr(data.senderName, "Lễ tân")],
      ["Số điện thoại khách:", safeStr(data.recipientPhone, "—"), "Điện thoại KS:", "0912.122.721 - 0912.251.169"],
      ["Đơn vị / Nền tảng:", platformDisplay, "Email khách sạn:", "Dongvanvilleduhmong@gmail.com"],
      ["Mã đặt phòng (Code):", safeStr(data.bookingCode, "—"), "Hạn đặt cọc:", safeStr(data.depositDueDateVN, "Theo thỏa thuận")]
    ];

    let my = y + 18;
    ctx.textAlign = "left";
    for (let i = 0; i < metaRows.length; i++) {
      const [l1, v1, l2, v2] = metaRows[i];
      ctx.font = `400 22px ${FONT_SERIF}`;
      ctx.fillStyle = "#4b5563";
      ctx.fillText(l1, col1X, my);
      ctx.font = `700 23px ${FONT_SERIF}`;
      ctx.fillStyle = i === 3 ? "#b91c1c" : "#111827";
      ctx.fillText(v1.slice(0, 36), col1ValX, my);

      ctx.font = `400 22px ${FONT_SERIF}`;
      ctx.fillStyle = "#4b5563";
      ctx.fillText(l2, col2X, my);
      ctx.font = `700 22px ${FONT_SERIF}`;
      ctx.fillStyle = i === 3 && data.paymentState === "overdue_deposit" ? "#dc2626" : "#111827";
      ctx.fillText(v2.slice(0, 34), col2ValX, my);
      my += 35;
    }
    y += metaBoxH + 18;

    // Warm Greetings
    ctx.textAlign = "center";
    ctx.fillStyle = "#111827";
    ctx.font = `700 24px ${FONT_SERIF}`;
    ctx.fillText("LỜI CHÀO NỒNG NHIỆT NHẤT TỪ DONGVAN VILLE DU H'MONG HOTEL", CANVAS_W / 2, y);
    y += 28;
    ctx.fillStyle = "#4b5563";
    ctx.font = `italic 21px ${FONT_SERIF}`;
    ctx.fillText("WARMEST GREETINGS FROM DONGVAN VILLE DU H'MONG HOTEL", CANVAS_W / 2, y);
    y += 30;

    ctx.textAlign = "left";
    ctx.fillStyle = "#111827";
    ctx.font = `700 23px ${FONT_SERIF}`;
    ctx.fillText(`Kính gửi: ${safeStr(data.recipientName, "Quý khách")}`, MARGIN_X + 18, y);
    y += 28;

    ctx.font = `400 21.5px ${FONT_SERIF}`;
    y = drawWrappedText(
      ctx,
      "Xin chân thành cảm ơn sự quan tâm của Quý khách đến với DongVan Ville Du H'Mong Hotel. Chúng tôi xin xác nhận đặt phòng của Quý khách / Quý đơn vị như sau (We sincerely thank you for your interest and confirm your reservation as below):",
      MARGIN_X,
      y,
      CONTENT_W,
      27,
      { indentFirst: 22 }
    );
    ctx.textAlign = "right";
    ctx.font = `italic 20px ${FONT_SERIF}`;
    ctx.fillStyle = "#374151";
    ctx.fillText("ĐVT: VNĐ", MARGIN_X + CONTENT_W, y - 4);
    y += 24;

    // 9-Column Official Pricing Table
    const colWidths = [64, 166, 166, 368, 120, 108, 108, 180, 202]; // sum = 1482 = CONTENT_W
    const colHeaders = [
      ["STT", ""],
      ["Arrival date", "Ngày đến"],
      ["Departure", "Ngày đi"],
      ["Room category", "Loại phòng"],
      ["Rooms", "Số lượng"],
      ["Nights", "Số đêm"],
      ["Pax", "Khách"],
      ["Room rate", "Đơn giá"],
      ["Total amount", "Thành tiền"]
    ];

    const headH = 62;
    let cx = MARGIN_X;
    for (let c = 0; c < colWidths.length; c++) {
      ctx.fillStyle = "#ffc000";
      ctx.fillRect(cx, y, colWidths[c], headH);
      ctx.strokeStyle = "#111827";
      ctx.lineWidth = 1.5;
      ctx.strokeRect(cx, y, colWidths[c], headH);

      ctx.fillStyle = "#111827";
      ctx.textAlign = "center";
      ctx.font = `700 20px ${FONT_SERIF}`;
      ctx.fillText(colHeaders[c][0], cx + colWidths[c] / 2, y + (colHeaders[c][1] ? 10 : 20));
      if (colHeaders[c][1]) {
        ctx.font = `italic 19px ${FONT_SERIF}`;
        ctx.fillText(colHeaders[c][1], cx + colWidths[c] / 2, y + 34);
      }
      cx += colWidths[c];
    }
    y += headH;

    // Data Rows (cap display nicely to fit single crisp A4 page)
    const rows = Array.isArray(data.rows) ? data.rows : [];
    const maxDataRows = 10;
    const displayRows = rows.slice(0, maxDataRows);
    const rowFontSize = displayRows.length > 6 ? 19.5 : 21;
    const baseRowH = displayRows.length > 6 ? 38 : 42;

    for (let i = 0; i < displayRows.length; i++) {
      const r = displayRows[i];
      ctx.font = `400 ${rowFontSize}px ${FONT_SERIF}`;
      const catLines = wrapLines(ctx, safeStr(r.roomCategory, "—"), colWidths[3] - 14);
      const rh = Math.max(baseRowH, catLines.length * 24 + 14);

      const vals = [
        String(r.stt || i + 1),
        safeStr(r.arrivalVN, "—"),
        safeStr(r.departureVN, "—"),
        catLines,
        r.noOfRooms === "" || r.noOfRooms == null ? "" : String(r.noOfRooms),
        String(r.noOfNights || 1),
        String(r.noOfPax || ""),
        fmtNum(r.roomRate),
        fmtNum(r.totalAmount)
      ];

      cx = MARGIN_X;
      for (let c = 0; c < colWidths.length; c++) {
        ctx.fillStyle = i % 2 === 1 ? "#fcfbf9" : "#ffffff";
        ctx.fillRect(cx, y, colWidths[c], rh);
        ctx.strokeStyle = "#111827";
        ctx.lineWidth = 1.2;
        ctx.strokeRect(cx, y, colWidths[c], rh);

        ctx.fillStyle = "#111827";
        if (c === 3 && Array.isArray(vals[c])) {
          ctx.textAlign = "left";
          ctx.font = `600 ${rowFontSize}px ${FONT_SERIF}`;
          const startY = y + (rh - vals[c].length * 24) / 2 + 2;
          for (let li = 0; li < vals[c].length; li++) {
            ctx.fillText(vals[c][li], cx + 8, startY + li * 24);
          }
        } else if (c >= 7) {
          ctx.textAlign = "right";
          ctx.font = `${c === 8 ? "700" : "400"} ${rowFontSize}px ${FONT_SERIF}`;
          ctx.fillText(String(vals[c]), cx + colWidths[c] - 10, y + (rh - rowFontSize) / 2);
        } else {
          ctx.textAlign = "center";
          ctx.font = `400 ${rowFontSize}px ${FONT_SERIF}`;
          ctx.fillText(String(vals[c]), cx + colWidths[c] / 2, y + (rh - rowFontSize) / 2);
        }
        cx += colWidths[c];
      }
      y += rh;
    }

    if (rows.length > maxDataRows) {
      const rh = 34;
      ctx.fillStyle = "#f9fafb";
      ctx.fillRect(MARGIN_X, y, CONTENT_W, rh);
      ctx.strokeStyle = "#111827";
      ctx.strokeRect(MARGIN_X, y, CONTENT_W, rh);
      ctx.fillStyle = "#4b5563";
      ctx.textAlign = "center";
      ctx.font = `italic 19px ${FONT_SERIF}`;
      ctx.fillText(`... và ${rows.length - maxDataRows} dòng hạng phòng khác trong cùng mã đặt phòng`, MARGIN_X + CONTENT_W / 2, y + 7);
      y += rh;
    }

    // Summary Rows helper
    const spanLeftW = colWidths[0] + colWidths[1] + colWidths[2] + colWidths[3];
    function drawSummaryRow(label, mid4, mid6, rightVal, bgColor, bold, italicLabel) {
      const rh = 38;
      ctx.fillStyle = bgColor;
      ctx.fillRect(MARGIN_X, y, CONTENT_W, rh);
      ctx.strokeStyle = "#111827";
      ctx.lineWidth = 1.2;

      // Left merged cell (cols 0..3)
      ctx.strokeRect(MARGIN_X, y, spanLeftW, rh);
      let xPos = MARGIN_X + spanLeftW;
      for (let c = 4; c < colWidths.length; c++) {
        ctx.strokeRect(xPos, y, colWidths[c], rh);
        xPos += colWidths[c];
      }

      ctx.fillStyle = "#111827";
      ctx.textAlign = "center";
      ctx.font = `${italicLabel ? "italic " : ""}${bold ? "700" : "400"} 20.5px ${FONT_SERIF}`;
      ctx.fillText(label, MARGIN_X + spanLeftW / 2, y + 8);

      if (mid4 !== "") {
        ctx.font = `${bold ? "700" : "italic 400"} 20px ${FONT_SERIF}`;
        ctx.fillText(String(mid4), MARGIN_X + spanLeftW + colWidths[4] / 2, y + 8);
      }
      if (mid6 !== "") {
        ctx.font = `${bold ? "700" : "400"} 20px ${FONT_SERIF}`;
        const col6X = MARGIN_X + spanLeftW + colWidths[4] + colWidths[5];
        ctx.fillText(String(mid6), col6X + colWidths[6] / 2, y + 8);
      }

      ctx.textAlign = "right";
      ctx.font = `${bold ? "700" : "400"} 21px ${FONT_SERIF}`;
      ctx.fillText(fmtNum(rightVal), MARGIN_X + CONTENT_W - 10, y + 8);
      y += rh;
    }

    drawSummaryRow("Total amount / Tổng trước thuế", data.totalRooms || "", data.totalPax || "", data.subtotalAmount, "#e2efda", true, true);
    drawSummaryRow("Discount / Chiết khấu", `${Number(data.discountPercent) || 0}%`, "", data.discountAmount, "#e2efda", false, true);
    drawSummaryRow("Tax VAT / Thuế VAT", `${Number(data.vatPercent) || 0}%`, "", data.vatAmount, "#e2efda", false, true);
    drawSummaryRow("Grand Total / Tổng thanh toán", "", "", data.grandTotal, "#e2efda", true, false);
    drawSummaryRow("Deposit / Đã đặt cọc & thanh toán", `${Number(data.depositPercent) || 0}%`, "", data.depositAmount, "#e2efda", false, true);
    drawSummaryRow("Payment left / Còn phải thanh toán", "", "", data.paymentLeft, "#ffc000", true, false);

    y += 18;

    // Section 1: Deposit & Bank Transfer
    ctx.textAlign = "left";
    ctx.fillStyle = "#111827";
    ctx.font = `700 22px ${FONT_SERIF}`;
    ctx.fillText("1. Đặt cọc, thanh toán / Deposit & Payment:", MARGIN_X + 12, y);
    y += 28;

    ctx.font = `400 20.5px ${FONT_SERIF}`;
    const dueClause = data.depositDueDateVN
      ? `Quý khách vui lòng hoàn tất đặt cọc trước ngày ${data.depositDueDateVN}. Đề nghị thanh toán 100% giá trị phòng trước khi nhận phòng tại khách sạn / Please complete deposit by ${data.depositDueDateVN} and settle 100% before arrival.`
      : `Quý khách vui lòng thanh toán tiền đặt cọc phòng khi nhận được Xác nhận đặt phòng ngày ${safeStr(data.issueDateVN)}. Đề nghị thanh toán 100% giá trị phòng trước khi nhận phòng tại khách sạn.`;
    y = drawWrappedText(ctx, dueClause, MARGIN_X, y, CONTENT_W, 25);
    y += 6;

    // Bank Transfer Box
    const bankBoxH = 104;
    drawRoundedRect(ctx, MARGIN_X, y, CONTENT_W, bankBoxH, 10);
    ctx.fillStyle = "#fffbeb";
    ctx.fill();
    ctx.strokeStyle = "#f59e0b";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    const bx = MARGIN_X + 18;
    let by = y + 12;
    ctx.font = `400 20.5px ${FONT_SERIF}`;
    ctx.fillStyle = "#111827";
    ctx.fillText("- Ngân hàng (Bank): Ngân hàng TMCP Đầu tư và Phát triển Việt Nam (BIDV)", bx, by);
    by += 27;
    ctx.fillText("- Chủ tài khoản (Account holder): ", bx, by);
    ctx.font = `700 21px ${FONT_SERIF}`;
    ctx.fillStyle = "#b91c1c";
    ctx.fillText("Công ty cổ phần phát triển đầu tư ABT Việt Nam", bx + 312, by);
    by += 28;
    ctx.font = `400 20.5px ${FONT_SERIF}`;
    ctx.fillStyle = "#111827";
    ctx.fillText("- Số tài khoản (Account number): ", bx, by);
    ctx.font = `700 22px ${FONT_SERIF}`;
    ctx.fillStyle = "#b91c1c";
    ctx.fillText("8695558888", bx + 312, by);
    ctx.font = `400 20.5px ${FONT_SERIF}`;
    ctx.fillStyle = "#111827";
    ctx.fillText("•   Nội dung CK: ", bx + 480, by);
    ctx.font = `700 21px ${FONT_SERIF}`;
    ctx.fillStyle = "#b91c1c";
    ctx.fillText(safeStr(data.transferNote, safeStr(data.bookingCode || data.recipientName, "DAT PHONG")).slice(0, 42), bx + 640, by);
    y += bankBoxH + 8;

    ctx.fillStyle = "#b91c1c";
    ctx.font = `italic 700 19.5px ${FONT_SERIF}`;
    y = drawWrappedText(
      ctx,
      "* Sau 01 ngày kể từ ngày xác nhận đặt phòng (hoặc quá hạn đặt cọc ghi trên phiếu) Quý khách chưa hoàn tất đặt cọc, DVM Hotel xin phép không giữ phòng theo Xác nhận đặt phòng đã gửi!",
      MARGIN_X,
      y,
      CONTENT_W,
      24
    );
    y += 10;

    // Section 2: Room Rate Includes
    ctx.fillStyle = "#111827";
    ctx.font = `700 22px ${FONT_SERIF}`;
    ctx.fillText("2. Giá phòng bao gồm / Room rate includes:", MARGIN_X + 12, y);
    y += 27;

    const vatLine = Number(data.vatPercent) > 0
      ? "- Giá phòng đã bao gồm VAT, đã bao gồm phí phục vụ / Rates include VAT and service charge."
      : "- Giá phòng chưa bao gồm VAT, đã bao gồm phí phục vụ / Rates exclude VAT, include service charge.";
    const sec2Lines = [
      vatLine,
      "- Miễn phí: Nước chào mừng khi nhận phòng; Buffet sáng tại Tầng 5 (06:30 – 09:00), 2 chai nước lọc, trà hoặc cà phê mỗi ngày.",
      "- Trẻ em dưới 6 tuổi lưu trú cùng bố mẹ: Miễn phí phòng và ăn sáng (tối đa 1 trẻ/phòng, không kê giường phụ).",
      "- Trẻ em từ 6 đến 12 tuổi lưu trú cùng bố mẹ: Phụ thu 100.000 VNĐ/trẻ/đêm (tối đa 1 trẻ/phòng, không kê giường phụ)."
    ];
    ctx.font = `400 20px ${FONT_SERIF}`;
    for (const ln of sec2Lines) {
      y = drawWrappedText(ctx, ln, MARGIN_X, y, CONTENT_W, 24);
    }
    y += 8;

    // Section 3: Remarks & Cancellation Policy
    ctx.fillStyle = "#111827";
    ctx.font = `700 22px ${FONT_SERIF}`;
    ctx.fillText("3. Lưu ý & Chính sách hủy phòng / Remarks & Cancellation Policy:", MARGIN_X + 12, y);
    y += 27;

    const sec3Lines = [
      "- Lễ tân Khách sạn: 0972.647.172 - 0219.3856885 • Thời gian nhận phòng sau 14:00, trả phòng trước 12:00.",
      "- Nhận phòng sớm: 07:00 – trước 13:00 tính 50% giá phòng; trước 07:00 tính 100%. Trả phòng muộn: sau 14:00–16:00 tính 30%; 16:00–18:00 tính 50%; sau 18:00 tính 100%.",
      "- Chính sách hủy phòng: Báo hủy trước 40 ngày check-in: Miễn phí; Từ 20–40 ngày: Phí hủy 50% giá phòng; Dưới 20 ngày: Phí hủy 100% giá phòng."
    ];
    if (safeStr(data.notes)) {
      sec3Lines.push(`- Ghi chú đơn đặt phòng: ${safeStr(data.notes).slice(0, 220)}`);
    }
    ctx.font = `400 20px ${FONT_SERIF}`;
    for (const ln of sec3Lines) {
      y = drawWrappedText(ctx, ln, MARGIN_X, y, CONTENT_W, 24);
    }

    // Footer Signature (anchor nicely near bottom without overflowing)
    const footerY = Math.min(CANVAS_H - 138, Math.max(y + 18, CANVAS_H - 190));
    const sigCenterX = MARGIN_X + CONTENT_W * 0.77;
    ctx.textAlign = "center";
    ctx.fillStyle = "#b91c1c";
    ctx.font = `700 24px ${FONT_SERIF}`;
    ctx.fillText("DONGVAN VILLE DU H'MONG HOTEL", sigCenterX, footerY);
    ctx.fillStyle = "#111827";
    ctx.font = `700 22px ${FONT_SERIF}`;
    ctx.fillText("Rất hân hạnh được chào đón Quý khách!", sigCenterX, footerY + 32);
    ctx.fillStyle = "#4b5563";
    ctx.font = `italic 19px ${FONT_SERIF}`;
    ctx.fillText(`Người lập phiếu: ${safeStr(data.senderName, "Lễ tân")}`, sigCenterX, footerY + 62);

    return canvas;
  }

  /* -------------------- Standards-Compliant PDF 1.4 Binary Builder -------------------- */

  function base64ToBytes(b64) {
    const binStr = atob(b64);
    const len = binStr.length;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = binStr.charCodeAt(i) & 0xff;
    }
    return out;
  }

  function asciiBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) {
      out[i] = str.charCodeAt(i) & 0xff;
    }
    return out;
  }

  function buildSinglePageJpegPdfBytes(jpegBytes, imgW, imgH) {
    const parts = [];
    let offset = 0;
    const offsets = [0]; // obj 0 is free

    const pushBytes = (bytes) => {
      parts.push(bytes);
      offset += bytes.length;
    };
    const pushStr = (str) => pushBytes(asciiBytes(str));

    // PDF Header with binary marker comment
    pushStr("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

    // 1: Catalog
    offsets.push(offset);
    pushStr("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

    // 2: Pages
    offsets.push(offset);
    pushStr("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");

    // 3: Page (A4 portrait 595.28 x 841.89 pt)
    offsets.push(offset);
    pushStr(
      `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4_PT_W.toFixed(2)} ${A4_PT_H.toFixed(2)}] ` +
      `/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`
    );

    // 4: Image XObject (DCTDecode = raw JPEG bytes)
    offsets.push(offset);
    pushStr(
      `4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`
    );
    pushBytes(jpegBytes);
    pushStr("\nendstream\nendobj\n");

    // 5: Page Content Stream
    const contentStream = `q\n${A4_PT_W.toFixed(2)} 0 0 ${A4_PT_H.toFixed(2)} 0 0 cm\n/Im0 Do\nQ\n`;
    offsets.push(offset);
    pushStr(`5 0 obj\n<< /Length ${contentStream.length} >>\nstream\n${contentStream}endstream\nendobj\n`);

    // xref table
    const xrefOffset = offset;
    pushStr(`xref\n0 ${offsets.length}\n`);
    pushStr("0000000000 65535 f \n");
    for (let i = 1; i < offsets.length; i++) {
      pushStr(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
    }

    // trailer
    pushStr(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

    const totalLen = parts.reduce((s, p) => s + p.length, 0);
    const pdfBytes = new Uint8Array(totalLen);
    let cursor = 0;
    for (const p of parts) {
      pdfBytes.set(p, cursor);
      cursor += p.length;
    }
    return pdfBytes;
  }

  async function buildBookingConfirmationPdfBlob(data) {
    const canvas = await renderBookingConfirmationCanvas(data);
    const jpegDataUrl = canvas.toDataURL("image/jpeg", 0.93);
    const commaIdx = jpegDataUrl.indexOf(",");
    const jpegB64 = commaIdx >= 0 ? jpegDataUrl.slice(commaIdx + 1) : jpegDataUrl;
    const jpegBytes = base64ToBytes(jpegB64);
    const pdfBytes = buildSinglePageJpegPdfBytes(jpegBytes, canvas.width, canvas.height);
    const blob = new Blob([pdfBytes], { type: "application/pdf" });
    const token = sanitizeFilenameToken(data.bookingCode || data.recipientName || "Dongvan");
    const filename = `Xac-nhan-dat-phong-${token}.pdf`;
    return { blob, bytes: pdfBytes, filename, canvas };
  }

  function isLikelyMobileDevice() {
    if (typeof navigator === "undefined") return false;
    const ua = navigator.userAgent || "";
    const touch = (typeof window !== "undefined" && window.innerWidth <= 900) || (navigator.maxTouchPoints || 0) > 1;
    return /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || (touch && /Macintosh/i.test(ua));
  }

  async function exportBookingConfirmationPdf(data, opts = {}) {
    const { blob, filename, bytes } = await buildBookingConfirmationPdfBlob(data);
    const preferShare = opts.preferShare !== undefined ? Boolean(opts.preferShare) : isLikelyMobileDevice();

    // 1. Mobile Native Share Sheet (1-tap send PDF directly to Zalo / WhatsApp / Email / Files)
    if (preferShare && typeof navigator !== "undefined" && typeof navigator.share === "function" && typeof File !== "undefined") {
      try {
        const pdfFile = new File([blob], filename, { type: "application/pdf" });
        if (typeof navigator.canShare === "function" && navigator.canShare({ files: [pdfFile] })) {
          await navigator.share({
            files: [pdfFile],
            title: `Xác nhận đặt phòng - ${safeStr(data.bookingCode || data.recipientName)}`,
            text: `Phiếu xác nhận đặt phòng Dongvan Ville du H'mong Hotel — ${safeStr(data.recipientName)}${data.bookingCode ? ` (${data.bookingCode})` : ""}`
          });
          return { ok: true, method: "share", filename, size: bytes.length };
        }
      } catch (err) {
        if (err && err.name === "AbortError") {
          return { ok: true, method: "cancelled", filename, size: bytes.length };
        }
        // Fall through to direct download
      }
    }

    // 2. Direct Binary PDF Download (PC & Mobile fallback)
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 15000);
    return { ok: true, method: "download", filename, size: bytes.length };
  }

  root.PMSPdfExport = {
    renderBookingConfirmationCanvas,
    buildBookingConfirmationPdfBlob,
    exportBookingConfirmationPdf,
    buildSinglePageJpegPdfBytes
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
