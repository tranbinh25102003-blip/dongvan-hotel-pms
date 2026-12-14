/* ==========================================================================
   Dongvan Ville du H'mong Hotel — Native Binary PDF Exporter (pms-pdf-export.js)
   Zero-dependency, 100% offline A4 PDF 1.4 generator matching the EXACT official
   Dongvan Ville du H'mong Hotel Booking Confirmation layout (200 DPI, 1654x2339).
   Works on Mobile PWA (iOS/Android native Share Sheet -> Zalo/Email/Files) & PC.
   ========================================================================== */

(function (root) {
  "use strict";

  const A4_PT_W = 595.28;
  const A4_PT_H = 841.89;
  const CANVAS_W = 1654; // 200 DPI A4 portrait
  const CANVAS_H = 2339;
  const MARGIN_X = 72;
  const CONTENT_W = CANVAS_W - MARGIN_X * 2; // 1510 px
  const FONT_SERIF = '"Times New Roman", "Liberation Serif", "DejaVu Serif", Georgia, serif';

  function fmtNumVN(val) {
    const n = Math.round(Number(val) || 0);
    return n.toLocaleString("vi-VN");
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

  function drawWrappedParagraph(ctx, text, x, y, maxWidth, lineHeight, indentFirst = 0) {
    const words = String(text || "").split(/\s+/);
    const lines = [];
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

    ctx.textAlign = "left";
    let curY = y;
    for (const ln of lines) {
      ctx.fillText(ln.text, x + (ln.first ? indentFirst : 0), curY);
      curY += lineHeight;
    }
    return curY;
  }

  async function renderBookingConfirmationCanvas(data) {
    if (!data || typeof document === "undefined") {
      throw new Error("Không có dữ liệu xác nhận đặt phòng hoặc thiếu trình duyệt Canvas.");
    }

    const canvas = document.createElement("canvas");
    canvas.width = CANVAS_W;
    canvas.height = CANVAS_H;
    const ctx = canvas.getContext("2d");

    // Clean pure white A4 sheet (exact match to official template)
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
    ctx.textBaseline = "top";

    // Column geometry (matches 9 columns of the official Excel confirmation sheet, sum = 1510 px)
    const colW = [66, 174, 174, 344, 134, 134, 134, 175, 175];
    const colX = [MARGIN_X];
    for (let i = 0; i < colW.length; i++) colX.push(colX[i] + colW[i]);
    const headBlockCenterX = MARGIN_X + (colW[0] + colW[1] + colW[2] + colW[3]) * 0.54;

    let y = 52;

    // 1. Top-left Hotel Brand Header (Red bold centered over left block)
    ctx.textAlign = "center";
    ctx.fillStyle = "#e60000";
    ctx.font = `700 29px ${FONT_SERIF}`;
    ctx.fillText("DONGVAN VILLE DU H'MONG HOTEL", headBlockCenterX, y);
    y += 34;

    ctx.font = `700 24px ${FONT_SERIF}`;
    ctx.fillText("------***------", headBlockCenterX, y);
    y += 34;

    // Address & Tel / Email (left-aligned, matching image exact wrap)
    ctx.textAlign = "left";
    ctx.fillStyle = "#000000";
    ctx.font = `700 23px ${FONT_SERIF}`;
    const addrPrefix = "Địa chỉ (Address): ";
    ctx.fillText(addrPrefix, MARGIN_X, y);
    const addrPrefixW = ctx.measureText(addrPrefix).width;
    ctx.font = `400 23px ${FONT_SERIF}`;
    ctx.fillText("Tổ 5, xã Đồng Văn, tỉnh Tuyên Quang/Group 5, Dong Van Town,", MARGIN_X + addrPrefixW, y);
    y += 29;
    ctx.fillText("Tuyen Quang Province", MARGIN_X, y);
    y += 33;

    ctx.font = `700 23px ${FONT_SERIF}`;
    const telLbl = "Điện thoại (Tel): ";
    ctx.fillText(telLbl, MARGIN_X, y);
    const telLblW = ctx.measureText(telLbl).width;
    ctx.font = `400 23px ${FONT_SERIF}`;
    ctx.fillText("0219.3856885", MARGIN_X + telLblW, y);

    const emailColX = colX[3] + 24;
    ctx.font = `700 23px ${FONT_SERIF}`;
    const emailLbl = "Email: ";
    ctx.fillText(emailLbl, emailColX, y);
    ctx.font = `400 23px ${FONT_SERIF}`;
    ctx.fillText("Dongvanvilleduhmong@gmail.com", emailColX + ctx.measureText(emailLbl).width + 6, y);
    y += 35;

    // 2. Right-aligned Date line
    ctx.textAlign = "right";
    ctx.fillStyle = "#000000";
    ctx.font = `italic 23px ${FONT_SERIF}`;
    ctx.fillText(`Hà Nội, ngày     ${safeStr(data.issueDateVN, "—")}`, MARGIN_X + CONTENT_W - 10, y);
    y += 34;

    // 3. Document Title (Centered bold black)
    ctx.textAlign = "center";
    ctx.fillStyle = "#000000";
    ctx.font = `700 29px ${FONT_SERIF}`;
    ctx.fillText("XÁC NHẬN ĐẶT PHÒNG (BOOKING CONFIRMATION)", CANVAS_W / 2, y);
    y += 40;

    // 4. Clean Borderless 2-Column Metadata Grid (Exact match to reference image)
    const leftLblX = colX[1];
    const leftValX = colX[2] + 4;
    const rightLblX = colX[5] + 4;
    const unitDisplay = safeStr(data.unitName || (data.channelKey === "walkin" ? "" : data.channelLabel), "");

    const metaRowH = 31;
    ctx.textAlign = "left";
    ctx.fillStyle = "#000000";

    // Row 1: Người nhận | Người gửi
    ctx.font = `400 23px ${FONT_SERIF}`;
    ctx.fillText("Người nhận:", leftLblX, y);
    ctx.font = `700 23px ${FONT_SERIF}`;
    ctx.fillText(safeStr(data.recipientName, "Ms"), leftValX, y);

    ctx.font = `400 23px ${FONT_SERIF}`;
    const senderPrefix = "Người gửi: ";
    ctx.fillText(senderPrefix, rightLblX, y);
    ctx.font = `700 23px ${FONT_SERIF}`;
    ctx.fillText(safeStr(data.senderName, "Mr. Trần Minh"), rightLblX + ctx.measureText(senderPrefix).width + 4, y);
    y += metaRowH;

    // Row 2: Đơn vị | Điện thoại KS
    ctx.font = `400 23px ${FONT_SERIF}`;
    ctx.fillText("Đơn vị:", leftLblX, y);
    ctx.fillText(unitDisplay, leftValX, y);
    ctx.fillText("Điện thoại: 0912122721 - 0912251169", rightLblX, y);
    y += metaRowH;

    // Row 3: Mã số đặt phòng/Code | Email KS
    ctx.font = `400 23px ${FONT_SERIF}`;
    ctx.fillText("Mã số đặt phòng/Code:", leftLblX, y);
    ctx.fillText(safeStr(data.bookingCode, ""), colX[3] + 2, y);
    ctx.fillText("Email: Dongvanvilleduhmong@gmail.com", rightLblX, y);
    y += metaRowH;

    // Optional Row 4: Guest Phone & Deposit Due Date (clean same-style borderless row if present)
    const guestPhone = safeStr(data.recipientPhone, "");
    const dueVN = safeStr(data.depositDueDateVN, "");
    if (guestPhone || dueVN) {
      ctx.font = `400 23px ${FONT_SERIF}`;
      if (guestPhone) {
        ctx.fillText("Số điện thoại khách:", leftLblX, y);
        ctx.font = `700 23px ${FONT_SERIF}`;
        ctx.fillText(guestPhone, colX[3] + 2, y);
      }
      if (dueVN) {
        ctx.font = `400 23px ${FONT_SERIF}`;
        const dueLbl = "Hạn đặt cọc: ";
        ctx.fillText(dueLbl, rightLblX, y);
        ctx.font = `700 23px ${FONT_SERIF}`;
        ctx.fillStyle = "#cc0000";
        ctx.fillText(dueVN, rightLblX + ctx.measureText(dueLbl).width, y);
        ctx.fillStyle = "#000000";
      }
      y += metaRowH;
    }

    y += 4;

    // 5. Warm Greetings & Salutation
    ctx.textAlign = "center";
    ctx.fillStyle = "#000000";
    ctx.font = `700 26px ${FONT_SERIF}`;
    ctx.fillText("LỜI CHÀO NỒNG NHIỆT NHẤT TỪ DONGVAN VILLE DU H'MONG HOTEL", CANVAS_W / 2, y);
    y += 32;

    ctx.font = `italic 23.5px ${FONT_SERIF}`;
    ctx.fillText("WARMEST GREETINGS FROM DONGVAN VILLE DU H'MONG HOTEL", CANVAS_W / 2, y);
    y += 34;

    ctx.textAlign = "left";
    ctx.font = `700 23.5px ${FONT_SERIF}`;
    ctx.fillText(`Kính gửi:  ${safeStr(data.recipientName, "Ms")}`, colX[2] + 38, y);
    y += 32;

    ctx.font = `400 23px ${FONT_SERIF}`;
    y = drawWrappedParagraph(
      ctx,
      "Xin chân thành cảm ơn sự quan tâm của Quý khách đến với DongVan Ville Du H'Mong Hotel. Chúng tôi xin xác nhận đặt phòng của Quý đơn vị như sau/We sincerely thank you for your interest in DongVan Ville Du H'Mong Hotel. We are to confirm your reservation as below:",
      MARGIN_X,
      y,
      CONTENT_W,
      29,
      64
    );

    ctx.textAlign = "right";
    ctx.font = `italic 22px ${FONT_SERIF}`;
    ctx.fillText("ĐVT: VNĐ", MARGIN_X + CONTENT_W - 60, y + 2);
    y += 30;

    // 6. 9-Column Pricing Table (EXACT match to reference screenshot!)
    const headers = [
      ["", "STT"],
      ["Arrival date", "Ngày đến"],
      ["Departure date", "Ngày đi"],
      ["Room category", "Loại phòng"],
      ["No of rooms", "Số lượng"],
      ["No of nights", "Số đêm"],
      ["No of pax", "Số khách"],
      ["Room rate", "Đơn giá"],
      ["Total amount", "Thành tiền"]
    ];

    const headH = 66;
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = 1.6;
    for (let c = 0; c < colW.length; c++) {
      ctx.fillStyle = "#ffc000";
      ctx.fillRect(colX[c], y, colW[c], headH);
      ctx.strokeRect(colX[c], y, colW[c], headH);

      ctx.fillStyle = "#000000";
      ctx.textAlign = "center";
      if (c === 0) {
        ctx.font = `700 22.5px ${FONT_SERIF}`;
        ctx.fillText("STT", colX[c] + colW[c] / 2, y + 36);
      } else {
        ctx.font = `400 22px ${FONT_SERIF}`;
        ctx.fillText(headers[c][0], colX[c] + colW[c] / 2, y + 9);
        ctx.font = `italic 22px ${FONT_SERIF}`;
        ctx.fillText(headers[c][1], colX[c] + colW[c] / 2, y + 36);
      }
    }
    y += headH;

    // Data Rows
    const rows = Array.isArray(data.rows) ? data.rows : [];
    const maxRows = 12;
    const displayRows = rows.slice(0, maxRows);
    const rowH = displayRows.length > 9 ? 36 : 40;
    const rowFont = displayRows.length > 9 ? 21 : 22.5;

    ctx.lineWidth = 1.3;
    for (let i = 0; i < displayRows.length; i++) {
      const r = displayRows[i];
      const vals = [
        String(r.stt || i + 1),
        safeStr(r.arrivalVN, ""),
        safeStr(r.departureVN, ""),
        safeStr(r.roomCategory, ""),
        r.noOfRooms === "" || r.noOfRooms == null ? "" : String(r.noOfRooms),
        r.noOfNights === "" || r.noOfNights == null ? "" : String(r.noOfNights),
        r.noOfPax === "" || r.noOfPax == null ? "" : String(r.noOfPax),
        fmtNumVN(r.roomRate),
        fmtNumVN(r.totalAmount)
      ];

      for (let c = 0; c < colW.length; c++) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(colX[c], y, colW[c], rowH);
        ctx.strokeStyle = "#000000";
        ctx.strokeRect(colX[c], y, colW[c], rowH);

        ctx.fillStyle = "#000000";
        ctx.font = `400 ${rowFont}px ${FONT_SERIF}`;
        const textY = y + Math.round((rowH - rowFont) / 2);
        if (c >= 7) {
          ctx.textAlign = "right";
          ctx.fillText(vals[c], colX[c] + colW[c] - 10, textY);
        } else {
          ctx.textAlign = "center";
          let txt = vals[c];
          if (c === 3 && ctx.measureText(txt).width > colW[c] - 12) {
            ctx.font = `400 ${rowFont - 2}px ${FONT_SERIF}`;
          }
          ctx.fillText(txt, colX[c] + colW[c] / 2, textY);
        }
      }
      y += rowH;
    }

    // Summary Rows: Col 0 (STT) empty cell + Cols 1..3 merged + Cols 4..8 individual cells (exact screenshot match!)
    const mergedLabelW = colW[1] + colW[2] + colW[3];
    const sumRowH = 38;

    function drawSummaryRow(label, col4Text, col6Text, col8Text, bgHex, opts = {}) {
      const bold = Boolean(opts.bold);
      const italic = Boolean(opts.italic);
      const valBold = opts.valBold !== undefined ? Boolean(opts.valBold) : bold;
      const valItalic = opts.valItalic !== undefined ? Boolean(opts.valItalic) : false;

      // Fill background across full table width
      ctx.fillStyle = bgHex;
      ctx.fillRect(colX[0], y, CONTENT_W, sumRowH);
      ctx.strokeStyle = "#000000";
      ctx.lineWidth = 1.3;

      // Col 0 (empty STT box)
      ctx.strokeRect(colX[0], y, colW[0], sumRowH);
      // Merged Cols 1..3 (label)
      ctx.strokeRect(colX[1], y, mergedLabelW, sumRowH);
      // Cols 4..8
      for (let c = 4; c < colW.length; c++) {
        ctx.strokeRect(colX[c], y, colW[c], sumRowH);
      }

      ctx.fillStyle = "#000000";
      const ty = y + 8;

      ctx.textAlign = "center";
      ctx.font = `${italic ? "italic " : ""}${bold ? "700" : "400"} 22.5px ${FONT_SERIF}`;
      ctx.fillText(label, colX[1] + mergedLabelW / 2, ty);

      if (col4Text !== "" && col4Text != null) {
        ctx.font = `${italic ? "italic " : ""}${bold ? "700" : "400"} 22px ${FONT_SERIF}`;
        ctx.fillText(String(col4Text), colX[4] + colW[4] / 2, ty);
      }
      if (col6Text !== "" && col6Text != null) {
        ctx.font = `${italic ? "italic " : ""}${bold ? "700" : "400"} 22px ${FONT_SERIF}`;
        ctx.fillText(String(col6Text), colX[6] + colW[6] / 2, ty);
      }

      ctx.textAlign = "right";
      ctx.font = `${valItalic ? "italic " : ""}${valBold ? "700" : "400"} 22.5px ${FONT_SERIF}`;
      ctx.fillText(String(col8Text), colX[8] + colW[8] - 10, ty);
      y += sumRowH;
    }

    drawSummaryRow("Total amount/ Tổng", data.totalRooms || "", data.totalPax || "", fmtNumVN(data.subtotalAmount), "#e2efda", { bold: true, italic: true, valBold: true, valItalic: true });
    drawSummaryRow("Discount/ Chiết khấu", `${Number(data.discountPercent) || 0}%`, "", fmtNumVN(data.discountAmount), "#e2efda", { italic: true, valBold: false });
    if (Number(data.vatAmount) > 0) {
      drawSummaryRow("Tax VAT/ VAT", `${Number(data.vatPercent) || 8}%`, "", fmtNumVN(data.vatAmount), "#e2efda", { italic: true, valBold: false });
    }
    drawSummaryRow("Total amount/ Tổng", "", "", fmtNumVN(data.grandTotal), "#e2efda", { bold: false, valBold: false });
    drawSummaryRow("Deposit/ Đặt cọc", `${Number(data.depositPercent) || 0}%`, "", fmtNumVN(data.depositAmount), "#e2efda", { italic: true, valBold: false });
    drawSummaryRow("Payment left/ Còn phải thanh toán", "", "", fmtNumVN(data.paymentLeft), "#ffc000", { bold: true, valBold: true });

    y += 12;

    // 7. Section 1: Đặt cọc, thanh toán/Deposit, Payment
    const secX = colX[1];
    ctx.textAlign = "left";
    ctx.fillStyle = "#000000";
    ctx.font = `700 23px ${FONT_SERIF}`;
    ctx.fillText("1. Đặt cọc, thanh toán/Deposit, Payment:", secX, y);
    y += 30;

    ctx.font = `400 22.5px ${FONT_SERIF}`;
    y = drawWrappedParagraph(
      ctx,
      `Quý khách hàng vui lòng thanh toán tiền đặt cọc phòng khi nhận được Xác nhận đặt phòng ngày ${safeStr(data.issueDateVN)}. Đề nghị thanh toán 100% giá trị phòng 5 ngày trước khi nhận phòng tại khách sạn/Please settle all amount of room rates before arrival date.`,
      secX,
      y,
      CONTENT_W - colW[0],
      28
    );
    y += 6;

    // Bank rows (clean borderless aligned rows matching exact reference image)
    const bankValX = colX[3] + 2;
    ctx.font = `400 22.5px ${FONT_SERIF}`;
    ctx.fillStyle = "#000000";
    ctx.fillText("- Ngân hàng (Bank):", secX + 6, y);
    ctx.fillText("Ngân hàng Thương mại Cổ phần Đầu tư và Phát triển Việt Nam (BIDV)", bankValX, y);
    y += 30;

    ctx.fillText("- Chủ tài khoản (Account holder):", secX + 6, y);
    ctx.font = `700 23px ${FONT_SERIF}`;
    ctx.fillStyle = "#e60000";
    ctx.fillText("Công ty cổ phần phát triển đầu tư ABT Việt Nam", bankValX, y);
    y += 30;

    ctx.font = `400 22.5px ${FONT_SERIF}`;
    ctx.fillStyle = "#000000";
    ctx.fillText("- Số tài khoản (Account number):", secX + 6, y);
    ctx.font = `700 23.5px ${FONT_SERIF}`;
    ctx.fillStyle = "#e60000";
    ctx.fillText("8695558888", colX[3] + 150, y);

    ctx.font = `400 22.5px ${FONT_SERIF}`;
    ctx.fillStyle = "#000000";
    const ckLbl = "- Nội dung CK:";
    const ckLblX = colX[4] + 105;
    ctx.fillText(ckLbl, ckLblX, y);
    const ckValX = Math.max(colX[6] + 14, ckLblX + ctx.measureText(ckLbl).width + 18);
    ctx.font = `700 23.5px ${FONT_SERIF}`;
    ctx.fillStyle = "#e60000";
    ctx.fillText(safeStr(data.transferNote, safeStr(data.bookingCode || data.recipientName, "")).slice(0, 32), ckValX, y);
    y += 32;

    // Red bold 03-day deposit notice
    ctx.fillStyle = "#e60000";
    ctx.font = `700 22.5px ${FONT_SERIF}`;
    y = drawWrappedParagraph(
      ctx,
      "* Sau 03 ngày kể từ ngày xác nhận đặt phòng Quý khách chưa hoàn tất thanh toán tiền đặt cọc, DVM Hotel xin phép không xếp phòng theo Xác nhận đặt phòng đã gửi!",
      secX,
      y,
      CONTENT_W - colW[0],
      28
    );
    y += 8;

    // 8. Section 2: Giá phòng bao gồm/Room rate includes
    ctx.fillStyle = "#000000";
    ctx.font = `700 23px ${FONT_SERIF}`;
    ctx.fillText("2. Giá phòng bao gồm/Room rate includes:", secX, y);
    y += 30;

    const vatLine = data.vatExcluded
      ? "- Giá phòng chưa bao gồm VAT, đã bao gồm phí phục vụ/ Rates excludes VAT, includes service charge."
      : "- Giá phòng đã bao gồm VAT, đã bao gồm phí phục vụ/ Rates includes VAT, include service charge.";

    const sec2Bullets = [
      vatLine,
      "- Miễn phí: (i) Nước chào mừng khi làm thủ tục nhận phòng/Welcome drink upon check-in. (ii) Hỗ trợ ăn sáng, 2 chai nước lọc, trà hoặc cà phê mỗi ngày/Daily complimentary breakfast, 2 bottles of mineral water, tea or coffee.",
      "- Miễn phí tiền phòng và ăn sáng cho trẻ em dưới 5 tuổi lưu trú cùng bố mẹ, tối đa 1 trẻ/phòng - không đặt thêm giường phụ/Free accomodation and breakfast for children under 5 years old sharing with parents, maximum 1 children/room.- No extra bed required.",
      "- Thu phí 250.000 VNĐ cho Trẻ em từ 5 tuổi đến 10 tuổi lưu trú cùng bố mẹ, tối đa 1 trẻ/phòng - không đặt thêm giường phụ/Fee of 250.000 VND for Children from 5 years old to 10 years old staying with parents, maximum 1 child/room - no extra bed required"
    ];

    ctx.font = `400 22.5px ${FONT_SERIF}`;
    for (const b of sec2Bullets) {
      y = drawWrappedParagraph(ctx, b, secX, y, CONTENT_W - colW[0], 27.5);
      y += 4;
    }
    y += 4;

    // 9. Section 3: Lưu ý/Remarks
    ctx.fillStyle = "#000000";
    ctx.font = `700 23px ${FONT_SERIF}`;
    ctx.fillText("3. Lưu ý/Remarks:", secX, y);
    y += 30;

    const sec3Bullets = [
      "- Lễ tân Khách sạn: 0972647172 - 0219.3856885",
      "- Thời gian nhận phòng là 14:00pm và thời gian trả phòng là 12:00pm/Kindly note that the check-in time is 14:00pm and check-out time is 12:00pm.",
      "- Thời gian ăn sáng tại Tầng 5 từ 6:30am đến 9:00am/Breakfast time is from 6:30am to 9:00am (on 5 Floor).",
      "- Hủy phòng: Báo hủy 40 ngày trước ngày check in: Miễn phí; Báo hủy từ 20 đến 40 ngày trước ngày check in: Phí hủy bằng 50% giá phòng hủy; Báo hủy trước 20 ngày checkin: Phí hủy bằng 100% giá phòng hủy."
    ];
    if (safeStr(data.notes)) {
      sec3Bullets.push(`- Ghi chú: ${safeStr(data.notes).slice(0, 200)}`);
    }

    ctx.font = `400 22.5px ${FONT_SERIF}`;
    for (const b of sec3Bullets) {
      y = drawWrappedParagraph(ctx, b, secX, y, CONTENT_W - colW[0], 27.5);
      y += 4;
    }

    // 10. Footer Signature (Right side centered over cols 6..8, exact match to screenshot)
    const footerY = Math.min(CANVAS_H - 110, y + 12);
    const sigCenterX = (colX[5] + colX[9]) / 2;
    ctx.textAlign = "center";
    ctx.fillStyle = "#e60000";
    ctx.font = `700 25px ${FONT_SERIF}`;
    ctx.fillText("DONGVAN VILLE DU H'MONG HOTEL", sigCenterX, footerY);
    ctx.fillStyle = "#000000";
    ctx.font = `700 24px ${FONT_SERIF}`;
    ctx.fillText("Rất hân hạnh được chào đón Quý khách!", sigCenterX, footerY + 34);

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
    const offsets = [0];

    const pushBytes = (bytes) => {
      parts.push(bytes);
      offset += bytes.length;
    };
    const pushStr = (str) => pushBytes(asciiBytes(str));

    pushStr("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

    offsets.push(offset);
    pushStr("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

    offsets.push(offset);
    pushStr("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");

    offsets.push(offset);
    pushStr(
      `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4_PT_W.toFixed(2)} ${A4_PT_H.toFixed(2)}] ` +
      `/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`
    );

    offsets.push(offset);
    pushStr(
      `4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`
    );
    pushBytes(jpegBytes);
    pushStr("\nendstream\nendobj\n");

    const contentStream = `q\n${A4_PT_W.toFixed(2)} 0 0 ${A4_PT_H.toFixed(2)} 0 0 cm\n/Im0 Do\nQ\n`;
    offsets.push(offset);
    pushStr(`5 0 obj\n<< /Length ${contentStream.length} >>\nstream\n${contentStream}endstream\nendobj\n`);

    const xrefOffset = offset;
    pushStr(`xref\n0 ${offsets.length}\n`);
    pushStr("0000000000 65535 f \n");
    for (let i = 1; i < offsets.length; i++) {
      pushStr(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
    }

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
    const jpegDataUrl = canvas.toDataURL("image/jpeg", 0.94);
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
      }
    }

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
