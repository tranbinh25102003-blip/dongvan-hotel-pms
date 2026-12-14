/* ==========================================================================
   Dongvan Ville du H'mong Hotel — Dedicated Booking Confirmation Hub
   (booking-confirmation-ui.js, v2.9.0)
   - Dedicated standalone module to create/edit full Booking Confirmations
     (multi-category rooms, guest name, phone, platform, rates, payment state,
     deposit due date, cancel-dispute flag)
   - Exports REAL binary PDF (works on Mobile PWA Share Sheet + PC download)
     and Excel (.xls)
   - Automatically syncs every room in the confirmation onto the Calendar with
     the 5-color status system (Yellow / Light Blue / Light Green / Red / Purple).
   ========================================================================== */

(function (root) {
  "use strict";

  const Core = root.PMSCore;
  if (!Core) return;

  const {
    ROOMS,
    CHANNELS,
    CONFIRMERS,
    CALENDAR_STATUS_LEGEND,
    getBookingCalendarStatus,
    getTodayISO,
    getVietnamTodayISO,
    addDaysISO,
    diffNights,
    formatDateVN,
    parseVND,
    formatVND,
    formatNumberInput,
    escapeHtml,
    getRoomById,
    datesOverlap,
    isBookingCancelled,
    normalizeGroupCode,
    computeBookingGroupSummary,
    buildBookingConfirmationData,
    renderBookingConfirmationHtml,
    renderBookingConfirmationExcelHtml,
    getActiveBlockedRoomIdsForRange,
    computeNextDvmBookingCode,
    parseDvmBookingCodeSeq
  } = Core;

  const ROOM_CATEGORIES = [
    { key: "Double|View thung lũng", type: "Double", view: "View thung lũng", confirmName: "Double with balcony", label: "Double with balcony — View thung lũng (1 giường đôi)", shortLabel: "Double with balcony", defaultRate: 1200000, defaultPax: 2 },
    { key: "Double|View núi", type: "Double", view: "View núi", confirmName: "Double with garden view", label: "Double with garden view — View núi (1 giường đôi)", shortLabel: "Double with garden view", defaultRate: 1150000, defaultPax: 2 },
    { key: "Twins|View thung lũng", type: "Twins", view: "View thung lũng", confirmName: "Twin with balcony", label: "Twin with balcony — View thung lũng (2 giường đơn)", shortLabel: "Twin with balcony", defaultRate: 1200000, defaultPax: 2 },
    { key: "Twins|View núi", type: "Twins", view: "View núi", confirmName: "Twin with garden view", label: "Twin with garden view — View núi (2 giường đơn)", shortLabel: "Twin with garden view", defaultRate: 1150000, defaultPax: 2 },
    { key: "Family|View thung lũng", type: "Family", view: "View thung lũng", confirmName: "Family with balcony", label: "Family with balcony — View thung lũng (1 đôi + 1 đơn)", shortLabel: "Family with balcony", defaultRate: 1250000, defaultPax: 3 },
    { key: "Family|View núi", type: "Family", view: "View núi", confirmName: "Family with garden view", label: "Family with garden view — View núi (1 đôi + 1 đơn)", shortLabel: "Family with garden view", defaultRate: 1090000, defaultPax: 3 },
    { key: "Triple|View núi", type: "Triple", view: "View núi", confirmName: "Trip room garden view", label: "Trip room garden view — View núi (3 giường đơn)", shortLabel: "Trip room garden view", defaultRate: 1450000, defaultPax: 3 }
  ];

  const CAT_BY_KEY = Object.fromEntries(ROOM_CATEGORIES.map((c) => [c.key, c]));

  const $ = (id) => document.getElementById(id);

  let uiState = {
    activeTab: "create", // "create" | "list"
    listFilter: "all",   // "all" | statusKey
    listSearch: "",
    channelKey: "website",
    payMode: "waiting_deposit", // "waiting_deposit" | "deposited" | "paid_full"
    rows: [],
    isSubmitting: false,
    editingGroupCode: "",
    showPreview: false,
    codeManuallyEdited: false,
    pendingApprovalDraft: null,
    approvalZoomed: false
  };

  function getClient() {
    return root.pmsClient || null;
  }

  function showToast(msg) {
    if (typeof root.pmsShowToast === "function") {
      root.pmsShowToast(msg);
      return;
    }
    const t = $("toast");
    if (t) {
      t.textContent = msg;
      t.classList.add("show");
      clearTimeout(t._bcTimer);
      t._bcTimer = setTimeout(() => t.classList.remove("show"), 3200);
    }
  }

  function triggerGlobalRefresh() {
    if (typeof root.pmsRefreshAllViews === "function") {
      root.pmsRefreshAllViews();
    } else if (typeof root.dispatchEvent === "function") {
      root.dispatchEvent(new CustomEvent("pms:bookings-updated"));
    }
  }

  function previewNextDvmCode(checkin, checkout) {
    const client = getClient();
    const bookings = client && typeof client.getBookings === "function" ? (client.getBookings() || []) : [];
    const counters = client && typeof client.getBookingCodeCounters === "function" ? (client.getBookingCodeCounters() || {}) : {};
    const ci = checkin || ($("bch-checkin") && $("bch-checkin").value) || getVietnamTodayISO();
    const co = checkout || ($("bch-checkout") && $("bch-checkout").value) || addDaysISO(ci, 1);
    return computeNextDvmBookingCode(ci, co, bookings, counters).code;
  }

  function syncPreviewDvmCodeIfAuto() {
    const input = $("bch-booking-code");
    if (!input) return;
    if (uiState.codeManuallyEdited) return;
    const ci = ($("bch-checkin") && $("bch-checkin").value) || getVietnamTodayISO();
    const co = ($("bch-checkout") && $("bch-checkout").value) || addDaysISO(ci, 1);
    input.value = previewNextDvmCode(ci, co);
  }

  function getAvailableRoomsForCategory(catKey, checkin, checkout, excludeIds = new Set()) {
    const cat = CAT_BY_KEY[catKey];
    if (!cat || !checkin || !checkout || checkout <= checkin) return [];
    const client = getClient();
    const bookings = client && typeof client.getBookings === "function" ? (client.getBookings() || []) : [];
    const blocks = client && typeof client.getRoomBlocks === "function" ? (client.getRoomBlocks() || []) : [];
    const blockedIds = typeof getActiveBlockedRoomIdsForRange === "function"
      ? getActiveBlockedRoomIdsForRange(blocks, checkin, checkout)
      : new Set();

    return ROOMS.filter((r) => {
      if (r.isDorm || r.type !== cat.type || r.view !== cat.view) return false;
      if (blockedIds.has(r.id)) return false;
      const conflict = bookings.some((b) =>
        b &&
        b.roomId === r.id &&
        !isBookingCancelled(b) &&
        !excludeIds.has(b.id) &&
        datesOverlap(b.checkin, b.checkout, checkin, checkout)
      );
      return !conflict;
    });
  }

  function makeDefaultRow(catKey = "Double|View thung lũng") {
    const cat = CAT_BY_KEY[catKey] || ROOM_CATEGORIES[0];
    return {
      uid: `r_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      catKey: cat.key,
      qty: 1,
      pax: cat.defaultPax,
      rate: cat.defaultRate,
      manualRoomIds: [] // optional manual override
    };
  }

  function resetCreateForm(prefill = null) {
    const today = getVietnamTodayISO();
    const tomorrow = addDaysISO(today, 1);
    const ci = (prefill && prefill.checkin) || today;
    const co = (prefill && prefill.checkout) || (ci >= tomorrow ? addDaysISO(ci, 1) : tomorrow);
    uiState.editingGroupCode = "";
    uiState.channelKey = (prefill && prefill.channelKey) || "website";
    uiState.payMode = (prefill && prefill.payMode) || "waiting_deposit";
    uiState.showPreview = false;
    uiState.codeManuallyEdited = Boolean(prefill && prefill.bookingCode);
    uiState.rows = [makeDefaultRow("Double|View thung lũng")];

    if ($("bch-checkin")) $("bch-checkin").value = ci;
    if ($("bch-checkout")) $("bch-checkout").value = co;
    if ($("bch-guest-name")) $("bch-guest-name").value = (prefill && prefill.guestName) || "";
    if ($("bch-phone")) $("bch-phone").value = (prefill && prefill.phone) || "";
    if ($("bch-tour-name")) $("bch-tour-name").value = (prefill && prefill.tourName) || "";
    if ($("bch-source-custom")) $("bch-source-custom").value = (prefill && prefill.sourceCustom) || "";
    if ($("bch-booking-code")) $("bch-booking-code").value = (prefill && prefill.bookingCode) || previewNextDvmCode(ci, co);
    if ($("bch-confirmed-by")) $("bch-confirmed-by").value = (prefill && prefill.confirmedBy) || "";
    if ($("bch-discount")) $("bch-discount").value = "0";
    if ($("bch-vat")) $("bch-vat").value = "included";
    if ($("bch-extrabed-qty")) $("bch-extrabed-qty").value = "0";
    if ($("bch-extrabed-rate")) $("bch-extrabed-rate").value = "350.000";
    if ($("bch-paid-amount")) $("bch-paid-amount").value = "";
    if ($("bch-deposit-due")) $("bch-deposit-due").value = addDaysISO(today, 3);
    if ($("bch-cancel-dispute")) $("bch-cancel-dispute").checked = false;
    if ($("bch-cancel-note")) $("bch-cancel-note").value = "";
    if ($("bch-notes")) $("bch-notes").value = "";
    showFormError("");

    renderChannelChips();
    renderPayModeUI();
    renderCategoryRows();
    recalcSummary();
  }

  function showFormError(msg) {
    const el = $("bch-error");
    if (!el) return;
    if (msg) {
      el.textContent = msg;
      el.classList.add("show");
    } else {
      el.textContent = "";
      el.classList.remove("show");
    }
  }

  function renderChannelChips() {
    const wrap = $("bch-channel-chips");
    if (!wrap) return;
    wrap.innerHTML = CHANNELS.map((ch) => {
      const active = uiState.channelKey === ch.key;
      return `<button type="button" class="chip-btn ${active ? "active" : ""}" data-bch-ch="${ch.key}" data-ch="${ch.key}">${escapeHtml(ch.label)}</button>`;
    }).join("");
    if ($("bch-wrap-source-custom")) {
      $("bch-wrap-source-custom").style.display = uiState.channelKey === "other" ? "" : "none";
    }
    if ($("bch-wrap-tour-name")) {
      $("bch-wrap-tour-name").style.display = (uiState.channelKey === "tour" || uiState.channelKey === "other") ? "" : "none";
    }
  }

  function renderPayModeUI() {
    document.querySelectorAll("[data-bch-paymode]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.bchPaymode === uiState.payMode);
    });
    const paidWrap = $("bch-paid-wrap");
    const dueWrap = $("bch-due-wrap");
    if (paidWrap) paidWrap.style.display = uiState.payMode === "deposited" ? "" : "none";
    if (dueWrap) dueWrap.style.display = uiState.payMode === "waiting_deposit" ? "" : "none";

    const cancelChecked = Boolean($("bch-cancel-dispute") && $("bch-cancel-dispute").checked);
    if ($("bch-cancel-note-wrap")) {
      $("bch-cancel-note-wrap").style.display = cancelChecked ? "" : "none";
    }

    const saveBtn = $("btn-bch-save-sync");
    if (saveBtn) {
      if (cancelChecked) {
        saveBtn.textContent = "🟣 Lưu trạng thái Hủy vướng QĐ & Cập nhật lịch";
      } else if (uiState.payMode === "paid_full") {
        saveBtn.textContent = "🟢 Lưu Đã thanh toán đủ & Cập nhật lịch";
      } else if (uiState.payMode === "deposited") {
        saveBtn.textContent = "🔵 Lưu Đã đặt cọc & Cập nhật lịch";
      } else {
        saveBtn.textContent = "🟡 Lưu chờ đặt cọc & Cập nhật lịch";
      }
    }
  }

  function computeRoomAssignments() {
    const checkin = ($("bch-checkin") && $("bch-checkin").value) || getVietnamTodayISO();
    const checkout = ($("bch-checkout") && $("bch-checkout").value) || addDaysISO(checkin, 1);
    const usedIds = new Set();
    const assignments = [];

    for (const row of uiState.rows) {
      const freeAll = getAvailableRoomsForCategory(row.catKey, checkin, checkout).filter((r) => !usedIds.has(r.id));
      const freeIds = freeAll.map((r) => r.id);
      const qty = Math.max(1, parseInt(row.qty, 10) || 1);

      let chosen = [];
      if (Array.isArray(row.manualRoomIds) && row.manualRoomIds.length > 0) {
        chosen = row.manualRoomIds.filter((id) => freeIds.includes(id)).slice(0, qty);
      }
      for (const id of freeIds) {
        if (chosen.length >= qty) break;
        if (!chosen.includes(id)) chosen.push(id);
      }
      chosen.forEach((id) => usedIds.add(id));
      assignments.push({
        uid: row.uid,
        freeCount: freeAll.length,
        freeRooms: freeAll,
        assignedIds: chosen,
        shortage: Math.max(0, qty - chosen.length)
      });
    }
    return { checkin, checkout, assignments };
  }

  function renderCategoryRows() {
    const wrap = $("bch-rows-list");
    if (!wrap) return;
    const { checkin, checkout, assignments } = computeRoomAssignments();
    const nights = Math.max(1, diffNights(checkin, checkout) || 1);
    if ($("bch-nights-badge")) {
      $("bch-nights-badge").textContent = `${nights} đêm (${formatDateVN(checkin)} → ${formatDateVN(checkout)})`;
    }

    wrap.innerHTML = uiState.rows.map((row, idx) => {
      const asgn = assignments[idx] || { freeCount: 0, assignedIds: [], shortage: 0 };
      const lineTotal = (Math.max(1, parseInt(row.qty, 10) || 1)) * nights * parseVND(row.rate);
      const statusBadge = asgn.shortage > 0
        ? `<span class="bch-avail-badge is-warn">⚠️ Chỉ còn ${asgn.freeCount} phòng trống (thiếu ${asgn.shortage})</span>`
        : `<span class="bch-avail-badge is-ok">✓ Trống ${asgn.freeCount} phòng → Gán: P.${asgn.assignedIds.join(", P.")}</span>`;

      const catOpts = ROOM_CATEGORIES.map((c) => {
        const availNow = getAvailableRoomsForCategory(c.key, checkin, checkout).length;
        return `<option value="${escapeHtml(c.key)}" ${c.key === row.catKey ? "selected" : ""}>${escapeHtml(c.label)} [Trống ${availNow}]</option>`;
      }).join("");

      return `<div class="bch-room-row" data-bch-row="${escapeHtml(row.uid)}">
        <div class="bch-room-row-top">
          <strong style="font-size:12.5px;">Hạng phòng #${idx + 1}</strong>
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            ${statusBadge}
            ${uiState.rows.length > 1 ? `<button type="button" class="btn btn-sm btn-danger" data-bch-del-row="${escapeHtml(row.uid)}">Xóa</button>` : ""}
          </div>
        </div>
        <div class="bch-room-row-grid">
          <div class="field">
            <label>Loại phòng &amp; View</label>
            <select class="select" data-bch-field="catKey" data-bch-uid="${escapeHtml(row.uid)}">${catOpts}</select>
          </div>
          <div class="field">
            <label>Số lượng phòng</label>
            <input class="input" type="number" min="1" max="15" value="${row.qty}" data-bch-field="qty" data-bch-uid="${escapeHtml(row.uid)}" />
          </div>
          <div class="field">
            <label>Số khách (Pax)</label>
            <input class="input" type="number" min="1" max="40" value="${row.pax}" data-bch-field="pax" data-bch-uid="${escapeHtml(row.uid)}" />
          </div>
          <div class="field">
            <label>Đơn giá / phòng / đêm (VNĐ)</label>
            <input class="input" type="text" inputmode="numeric" value="${escapeHtml(formatNumberInput(row.rate))}" data-bch-field="rate" data-bch-uid="${escapeHtml(row.uid)}" />
          </div>
        </div>
        <div class="bch-room-row-foot">
          <span>Thành tiền dòng: <strong>${formatVND(lineTotal)}</strong> (${row.qty} phòng × ${nights} đêm)</span>
        </div>
      </div>`;
    }).join("");
  }

  function buildLiveConfirmationDraft() {
    const today = getVietnamTodayISO();
    const checkin = ($("bch-checkin") && $("bch-checkin").value) || today;
    const checkout = ($("bch-checkout") && $("bch-checkout").value) || addDaysISO(checkin, 1);
    const nights = Math.max(1, diffNights(checkin, checkout) || 1);
    const guestName = (($("bch-guest-name") && $("bch-guest-name").value) || "").trim();
    const phone = (($("bch-phone") && $("bch-phone").value) || "").trim();
    const tourName = (($("bch-tour-name") && $("bch-tour-name").value) || "").trim();
    const sourceCustom = (($("bch-source-custom") && $("bch-source-custom").value) || "").trim();
    const bookingCode = (($("bch-booking-code") && $("bch-booking-code").value) || "").trim();
    const confirmedBy = (($("bch-confirmed-by") && $("bch-confirmed-by").value) || "").trim();
    const notes = (($("bch-notes") && $("bch-notes").value) || "").trim();
    const discountPercent = Math.min(100, Math.max(0, Number($("bch-discount") && $("bch-discount").value) || 0));
    const vatRaw = ($("bch-vat") && $("bch-vat").value) || "included";
    const vatPercent = vatRaw === "8" ? 8 : 0;
    const vatExcluded = vatRaw === "excluded";
    const extraBedQty = Math.max(0, parseInt($("bch-extrabed-qty") && $("bch-extrabed-qty").value, 10) || 0);
    const extraBedRate = parseVND($("bch-extrabed-rate") && $("bch-extrabed-rate").value);
    const depositDueDate = uiState.payMode === "waiting_deposit"
      ? (($("bch-deposit-due") && $("bch-deposit-due").value) || "")
      : "";
    const cancelDispute = Boolean($("bch-cancel-dispute") && $("bch-cancel-dispute").checked);
    const cancelDisputeNote = (($("bch-cancel-note") && $("bch-cancel-note").value) || "").trim();

    const chObj = CHANNELS.find((c) => c.key === uiState.channelKey) || CHANNELS[0];
    const sourceName = uiState.channelKey === "other"
      ? (sourceCustom || "Nền tảng khác")
      : (uiState.channelKey === "tour" && tourName ? `Gmail ${tourName}` : chObj.label);

    const rows = [];
    let rawRoomSubtotal = 0;
    let totalRooms = 0;
    let totalPax = 0;

    uiState.rows.forEach((r, idx) => {
      const cat = CAT_BY_KEY[r.catKey] || ROOM_CATEGORIES[0];
      const qty = Math.max(1, parseInt(r.qty, 10) || 1);
      const pax = Math.max(1, parseInt(r.pax, 10) || (cat.defaultPax * qty));
      const rate = parseVND(r.rate);
      const rowTotal = qty * nights * rate;
      rawRoomSubtotal += rowTotal;
      totalRooms += qty;
      totalPax += pax;
      rows.push({
        stt: idx + 1,
        checkin,
        checkout,
        arrivalVN: formatDateVN(checkin),
        departureVN: formatDateVN(checkout),
        roomCategory: cat.confirmName || `${cat.type} (${cat.view})`,
        noOfRooms: qty,
        noOfNights: nights,
        noOfPax: pax,
        roomRate: rate,
        totalAmount: rowTotal
      });
    });

    const extraBedSubtotal = extraBedQty > 0 && extraBedRate > 0 ? extraBedQty * nights * extraBedRate : 0;
    if (extraBedSubtotal > 0) {
      rows.push({
        stt: rows.length + 1,
        checkin,
        checkout,
        arrivalVN: formatDateVN(checkin),
        departureVN: formatDateVN(checkout),
        roomCategory: "Extra Bed",
        noOfRooms: "",
        noOfNights: nights,
        noOfPax: extraBedQty,
        roomRate: extraBedRate,
        totalAmount: extraBedSubtotal
      });
    }

    const subtotalAmount = rawRoomSubtotal + extraBedSubtotal;
    const discountAmount = discountPercent > 0 ? Math.round((subtotalAmount * discountPercent) / 100) : 0;
    const afterDiscount = Math.max(0, subtotalAmount - discountAmount);
    const vatAmount = vatPercent > 0 ? Math.round((afterDiscount * vatPercent) / 100) : 0;
    const grandTotal = afterDiscount + vatAmount;

    let depositAmount = 0;
    if (uiState.payMode === "paid_full") {
      depositAmount = grandTotal;
    } else if (uiState.payMode === "deposited") {
      depositAmount = Math.min(grandTotal, parseVND($("bch-paid-amount") && $("bch-paid-amount").value));
    } else {
      depositAmount = 0;
    }

    const depositPercent = grandTotal > 0 ? Math.round((depositAmount / grandTotal) * 100) : 0;
    const paymentLeft = Math.max(0, grandTotal - depositAmount);

    const calStatus = getBookingCalendarStatus(
      {
        totalAmount: grandTotal,
        paidAmount: depositAmount,
        paymentStatus: uiState.payMode === "paid_full" ? "paid" : (depositAmount > 0 ? "deposit" : "unpaid"),
        depositDueDate,
        cancelDispute,
        cancelDisputeNote
      },
      null,
      today
    );

    const unitName = tourName || (uiState.channelKey === "walkin" ? "" : sourceName);
    const femaleConfirmers = ["Ngọc", "Tường Vi", "Lan Anh"];
    const maleConfirmers = ["Trần Minh", "Trần Bình"];
    const senderName = !confirmedBy
      ? "Mr. Trần Minh"
      : femaleConfirmers.includes(confirmedBy)
        ? `Ms. ${confirmedBy}`
        : maleConfirmers.includes(confirmedBy)
          ? `Mr. ${confirmedBy}`
          : confirmedBy;

    return {
      issueDateISO: today,
      issueDateVN: formatDateVN(today),
      checkin,
      checkout,
      nights,
      recipientName: guestName || "Ms",
      guestName,
      recipientPhone: phone,
      phone,
      unitName,
      tourName,
      channelKey: uiState.channelKey,
      channelLabel: chObj.label,
      sourceName,
      bookingCode: bookingCode || previewNextDvmCode(checkin, checkout),
      transferNote: bookingCode || previewNextDvmCode(checkin, checkout) || guestName || "DAT PHONG",
      senderName,
      confirmedBy,
      depositDueDate,
      depositDueDateVN: depositDueDate ? formatDateVN(depositDueDate) : "",
      paymentState: calStatus.key,
      paymentStateLabel: calStatus.label,
      calStatus,
      cancelDispute,
      cancelDisputeNote,
      notes,
      extraBedQty,
      extraBedRate,
      rows,
      totalRooms,
      totalPax,
      subtotalAmount,
      discountPercent,
      discountAmount,
      vatPercent,
      vatExcluded,
      vatAmount,
      grandTotal,
      depositPercent,
      depositAmount,
      paymentLeft
    };
  }

  function recalcSummary() {
    const draft = buildLiveConfirmationDraft();
    if ($("bch-sum-subtotal")) $("bch-sum-subtotal").textContent = formatVND(draft.subtotalAmount);
    if ($("bch-sum-discount")) $("bch-sum-discount").textContent = draft.discountAmount > 0 ? `-${formatVND(draft.discountAmount)}` : "0 đ";
    if ($("bch-sum-vat")) $("bch-sum-vat").textContent = formatVND(draft.vatAmount);
    if ($("bch-sum-grand")) $("bch-sum-grand").textContent = formatVND(draft.grandTotal);
    if ($("bch-sum-paid")) $("bch-sum-paid").textContent = formatVND(draft.depositAmount);
    if ($("bch-sum-left")) $("bch-sum-left").textContent = formatVND(draft.paymentLeft);

    const pill = $("bch-calendar-status-preview");
    if (pill && draft.calStatus) {
      const s = draft.calStatus;
      pill.className = `bch-status-preview ${s.cssClass}`;
      pill.innerHTML = `<span class="status-legend-dot" style="background:${s.dotHex};"></span>
        <span>Màu trên lịch: <strong>${escapeHtml(s.label)}</strong>${draft.depositDueDateVN ? ` • Hạn cọc ${escapeHtml(draft.depositDueDateVN)}` : ""}</span>`;
    }

    if (uiState.showPreview && $("bch-preview-stage")) {
      $("bch-preview-stage").innerHTML = renderBookingConfirmationHtml(draft, { standalone: false });
    }
  }

  async function handleSaveAndSyncToCalendar() {
    if (uiState.isSubmitting) return;
    showFormError("");
    const client = getClient();
    if (!client || typeof client.saveBooking !== "function") {
      showFormError("Không tìm thấy bộ lưu dữ liệu PMS.");
      return;
    }

    const draft = buildLiveConfirmationDraft();
    if (!draft.guestName) {
      showFormError("Vui lòng nhập tên khách hàng.");
      if ($("bch-guest-name")) $("bch-guest-name").focus();
      return;
    }
    if (!draft.checkin || !draft.checkout || draft.checkout <= draft.checkin) {
      showFormError("Ngày trả phòng phải sau ngày nhận phòng ít nhất 1 đêm.");
      return;
    }
    if (uiState.payMode === "deposited" && draft.depositAmount <= 0) {
      showFormError("Vui lòng nhập số tiền khách đã đặt cọc (lớn hơn 0), hoặc chọn Chờ đặt cọc.");
      if ($("bch-paid-amount")) $("bch-paid-amount").focus();
      return;
    }

    const { assignments } = computeRoomAssignments();
    const totalNeeded = uiState.rows.reduce((s, r) => s + Math.max(1, parseInt(r.qty, 10) || 1), 0);
    const shortageRow = assignments.find((a) => a.shortage > 0);
    if (shortageRow) {
      showFormError("Số phòng trống không đủ cho một hoặc nhiều hạng phòng đã chọn (đã trừ các phòng đang đặt & phòng khóa bán). Vui lòng điều chỉnh ngày hoặc số lượng.");
      return;
    }

    // Build flat list of room payloads to save
    const roomItems = [];
    const nights = Math.max(1, draft.nights);
    let ebRemaining = draft.extraBedQty;

    uiState.rows.forEach((row, rIdx) => {
      const asgn = assignments[rIdx];
      const qty = Math.max(1, parseInt(row.qty, 10) || 1);
      const paxTotal = Math.max(qty, parseInt(row.pax, 10) || qty * 2);
      const basePax = Math.floor(paxTotal / qty);
      let remPax = paxTotal - basePax * qty;

      asgn.assignedIds.forEach((roomId) => {
        const roomPax = basePax + (remPax > 0 ? 1 : 0);
        if (remPax > 0) remPax -= 1;
        const roomEb = ebRemaining > 0 ? 1 : 0;
        if (ebRemaining > 0) ebRemaining -= 1;
        const rawRoomAmt = parseVND(row.rate) * nights + (roomEb > 0 ? roomEb * nights * draft.extraBedRate : 0);
        roomItems.push({
          roomId,
          guestCount: roomPax,
          extraBed: roomEb,
          rawAmt: rawRoomAmt
        });
      });
    });

    if (roomItems.length !== totalNeeded) {
      showFormError("Không thể phân bổ đủ số phòng trống. Vui lòng thử lại.");
      return;
    }

    uiState.isSubmitting = true;
    const saveBtn = $("btn-bch-save-sync");
    if (saveBtn) saveBtn.disabled = true;

    try {
      // Atomically allocate or lock monotonic DVM booking code BEFORE saving
      const rawInputCode = (($("bch-booking-code") && $("bch-booking-code").value) || "").trim();
      let finalBookingCode = rawInputCode || draft.bookingCode;
      if ((!uiState.codeManuallyEdited || !rawInputCode) && typeof client.allocateBookingCode === "function") {
        const alloc = await client.allocateBookingCode(draft.checkin, draft.checkout);
        if (alloc && alloc.code) {
          finalBookingCode = alloc.code;
        }
      } else if (finalBookingCode && parseDvmBookingCodeSeq(finalBookingCode) > 0 && typeof client.recordBookingCodeUsed === "function") {
        await client.recordBookingCodeUsed(draft.checkin, finalBookingCode);
      }
      draft.bookingCode = finalBookingCode;
      draft.transferNote = finalBookingCode || draft.guestName || "DAT PHONG";

      // Distribute Grand Total (after discount & VAT) and Paid Amount accurately across rooms so sum matches 100%
      const rawSum = roomItems.reduce((s, it) => s + it.rawAmt, 0);
      let totalAllocLeft = draft.grandTotal;
      let paidAllocLeft = draft.depositAmount;

      const payloads = roomItems.map((it, idx) => {
        const isLast = idx === roomItems.length - 1;
        const roomTotal = isLast
          ? Math.max(0, totalAllocLeft)
          : (rawSum > 0 ? Math.round((draft.grandTotal * it.rawAmt) / rawSum) : Math.round(draft.grandTotal / roomItems.length));
        totalAllocLeft -= roomTotal;

        let roomPaid = 0;
        if (uiState.payMode === "paid_full") {
          roomPaid = roomTotal;
        } else if (uiState.payMode === "deposited") {
          roomPaid = Math.min(roomTotal, Math.max(0, paidAllocLeft));
          paidAllocLeft -= roomPaid;
        } else {
          roomPaid = 0;
        }

        const preVat = draft.vatPercent === 8 ? Math.round(roomTotal / 1.08) : roomTotal;
        const vatAmt = draft.vatPercent === 8 ? Math.max(0, roomTotal - preVat) : 0;

        return {
          roomId: it.roomId,
          bookingDate: draft.issueDateISO,
          checkin: draft.checkin,
          checkout: draft.checkout,
          depositDueDate: draft.depositDueDate,
          channelKey: draft.channelKey,
          sourceName: draft.sourceName,
          tourName: draft.tourName,
          bookingCode: finalBookingCode,
          guestName: draft.guestName,
          phone: draft.phone,
          guestCount: it.guestCount,
          totalAmount: roomTotal,
          includeVat: draft.vatPercent === 8,
          vatRate: draft.vatPercent === 8 ? 0.08 : 0,
          preVatAmount: preVat,
          vatAmount: vatAmt,
          paidAmount: roomPaid,
          paymentStatus: uiState.payMode === "paid_full" ? "paid" : (roomPaid > 0 ? "deposit" : "unpaid"),
          cancelDispute: draft.cancelDispute,
          cancelDisputeNote: draft.cancelDisputeNote,
          extraBed: it.extraBed,
          mergeBed: false,
          confirmedBy: draft.confirmedBy,
          notes: draft.notes
        };
      });

      const savedRooms = [];
      let firstSavedId = "";
      for (let i = 0; i < payloads.length; i++) {
        const res = await client.saveBooking(payloads[i], {
          idempotencyKey: `bch_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`
        });
        if (!res || !res.ok) {
          showFormError(`Lỗi khi lưu P.${payloads[i].roomId}: ${(res && res.error) || "Xung đột lịch phòng"}`);
          renderCategoryRows();
          return;
        }
        if (!firstSavedId && res.booking && res.booking.id) firstSavedId = res.booking.id;
        savedRooms.push(payloads[i].roomId);
      }

      // Ensure booking code input reflects saved fixed code for immediate PDF approval/export
      if ($("bch-booking-code")) $("bch-booking-code").value = finalBookingCode;
      uiState.codeManuallyEdited = true;
      triggerGlobalRefresh();
      renderCategoryRows();
      renderSavedList();

      // Fire real Lock-Screen Web Push + Instant Broadcast to Manager/Admin phones
      if (root.PMSNotifications && typeof root.PMSNotifications.notifyManagersNewBooking === "function") {
        root.PMSNotifications.notifyManagersNewBooking({
          actorName: draft.confirmedBy || "",
          guestName: draft.guestName,
          roomSummary: `P.${savedRooms.join(", P.")} (${savedRooms.length} phòng)`,
          bookingCode: finalBookingCode,
          channelKey: draft.channelKey,
          channelLabel: draft.channelLabel,
          sourceName: draft.sourceName,
          checkin: draft.checkin,
          checkout: draft.checkout,
          totalAmount: draft.grandTotal,
          refId: firstSavedId
        });
      }

      showToast(`✅ Đã đồng bộ ${savedRooms.length} phòng (P.${savedRooms.join(", P.")}) • Mã ${finalBookingCode} • ${draft.paymentStateLabel}`);
    } finally {
      uiState.isSubmitting = false;
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  /* -------------------- Mandatory In-App PDF Approval Preview -------------------- */

  function setApprovalZoom(zoomed) {
    uiState.approvalZoomed = Boolean(zoomed);
    const img = $("pdf-approval-img");
    const btn = $("btn-pdf-approval-zoom");
    if (img) img.classList.toggle("is-zoomed", uiState.approvalZoomed);
    if (btn) btn.textContent = uiState.approvalZoomed ? "🔎 Thu gọn vừa màn hình" : "🔍 Phóng to xem chi tiết";
  }

  function closePdfApprovalModal() {
    const modal = $("pdf-approval-modal");
    if (modal) modal.classList.remove("open");
    uiState.pendingApprovalDraft = null;
  }

  async function openPdfApprovalModal(draft) {
    if (!draft) return;
    if (!root.PMSPdfExport || typeof root.PMSPdfExport.renderBookingConfirmationCanvas !== "function") {
      showFormError("Bộ dựng mẫu PDF chưa sẵn sàng.");
      return;
    }
    uiState.pendingApprovalDraft = draft;
    setApprovalZoom(false);

    if ($("pdf-approval-code-pill")) $("pdf-approval-code-pill").textContent = `Mã: ${draft.bookingCode || "---"}`;
    if ($("pdf-approval-guest-pill")) $("pdf-approval-guest-pill").textContent = `Khách: ${draft.recipientName || draft.guestName || "---"}`;
    if ($("pdf-approval-total-pill")) $("pdf-approval-total-pill").textContent = `Tổng: ${formatVND(draft.grandTotal || 0)}`;

    const loadingEl = $("pdf-approval-loading");
    const imgEl = $("pdf-approval-img");
    const confirmBtn = $("btn-pdf-approval-confirm-export");
    if (loadingEl) {
      loadingEl.style.display = "";
      loadingEl.textContent = "⏳ Đang dựng bản xem trước PDF độ phân giải cao (200 DPI)...";
    }
    if (imgEl) {
      imgEl.style.display = "none";
      imgEl.removeAttribute("src");
    }
    if (confirmBtn) confirmBtn.disabled = true;

    const modal = $("pdf-approval-modal");
    if (modal) modal.classList.add("open");

    try {
      const canvas = await root.PMSPdfExport.renderBookingConfirmationCanvas(draft);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.94);
      if (imgEl) {
        imgEl.src = dataUrl;
        imgEl.style.display = "block";
      }
      if (loadingEl) loadingEl.style.display = "none";
      if (confirmBtn) confirmBtn.disabled = false;
    } catch (err) {
      if (loadingEl) {
        loadingEl.textContent = `Không thể dựng bản xem trước PDF: ${(err && err.message) || err}`;
      }
    }
  }

  async function confirmExportPdfFromApproval() {
    const draft = uiState.pendingApprovalDraft;
    if (!draft) return;
    if (!root.PMSPdfExport || typeof root.PMSPdfExport.exportBookingConfirmationPdf !== "function") {
      showToast("Bộ xuất PDF chưa sẵn sàng.");
      return;
    }
    const btn = $("btn-pdf-approval-confirm-export");
    const origTxt = btn ? btn.textContent : "";
    if (btn) {
      btn.disabled = true;
      btn.textContent = "⏳ Đang xuất file PDF...";
    }
    try {
      const res = await root.PMSPdfExport.exportBookingConfirmationPdf(draft);
      if (res && res.method === "share") {
        showToast(`📄 Đã mở chia sẻ file ${res.filename} (Zalo / Email / Tệp)`);
      } else if (res && res.method === "download") {
        showToast(`📄 Đã tải file PDF: ${res.filename}`);
      }
      closePdfApprovalModal();
    } catch (err) {
      showToast(`Không thể tạo file PDF: ${(err && err.message) || err}`);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = origTxt || "✅ Duyệt & Xuất file PDF gửi khách";
      }
    }
  }

  function exportExcelForDraft(draft) {
    if (!draft) return;
    const html = renderBookingConfirmationExcelHtml(draft);
    const blob = new Blob([html], { type: "application/vnd.ms-excel;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeCode = String(draft.bookingCode || draft.recipientName || draft.guestName || "Dongvan").replace(/[^a-zA-Z0-9_-]+/g, "-");
    a.href = url;
    a.download = `Xac-nhan-dat-phong-${safeCode}.xls`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    showToast(`📊 Đã xuất file Excel: ${a.download}`);
  }

  async function handleExportPdfFromForm() {
    showFormError("");
    const draft = buildLiveConfirmationDraft();
    if (!draft.guestName) {
      showFormError("Vui lòng nhập tên khách hàng trước khi xem duyệt & xuất file PDF.");
      if ($("bch-guest-name")) $("bch-guest-name").focus();
      return;
    }
    await openPdfApprovalModal(draft);
  }

  function handleExportExcelFromForm() {
    showFormError("");
    const draft = buildLiveConfirmationDraft();
    if (!draft.guestName) {
      showFormError("Vui lòng nhập tên khách hàng trước khi xuất Excel.");
      return;
    }
    exportExcelForDraft(draft);
  }

  /* -------------------- Tab 2: Saved Confirmations List -------------------- */

  function collectGroupedConfirmations() {
    const client = getClient();
    const allBookings = (client && typeof client.getBookings === "function" ? client.getBookings() : [])
      .filter((b) => b && !isBookingCancelled(b));

    const byKey = new Map();
    for (const bk of allBookings) {
      const normCode = normalizeGroupCode(bk.bookingCode);
      const mapKey = normCode ? `code:${normCode}` : `single:${bk.id}`;
      let entry = byKey.get(mapKey);
      if (!entry) {
        entry = { key: mapKey, normCode, lead: bk, bookings: [] };
        byKey.set(mapKey, entry);
      }
      entry.bookings.push(bk);
    }

    const today = getVietnamTodayISO();
    const list = [];
    for (const entry of byKey.values()) {
      const lead = entry.bookings.find((b) => b.roomId !== "DORM") || entry.bookings[0];
      const grp = entry.bookings.length >= 2 && lead.bookingCode
        ? computeBookingGroupSummary(allBookings, lead.bookingCode)
        : null;
      const calStatus = getBookingCalendarStatus(lead, grp, today);
      const totalAmount = grp ? parseVND(grp.totalAmount) : parseVND(lead.totalAmount);
      const paidAmount = grp ? parseVND(grp.paidAmount) : parseVND(lead.paidAmount);
      const remaining = Math.max(0, totalAmount - paidAmount);
      const minCi = entry.bookings.map((b) => b.checkin).sort()[0];
      const maxCo = entry.bookings.map((b) => b.checkout).sort().slice(-1)[0];
      const roomsStr = entry.bookings
        .map((b) => {
          const r = getRoomById(b.roomId);
          return r ? (r.isDorm ? "Dorm" : `${r.name} (${r.type})`) : b.roomId;
        })
        .join(", ");

      list.push({
        key: entry.key,
        lead,
        bookings: entry.bookings,
        grp,
        calStatus,
        totalAmount,
        paidAmount,
        remaining,
        checkin: minCi,
        checkout: maxCo,
        roomsStr
      });
    }

    return list.sort((a, b) => String(b.lead.updatedAt || b.checkin).localeCompare(String(a.lead.updatedAt || a.checkin)));
  }

  function renderSavedList() {
    const body = $("bch-saved-list");
    const filterWrap = $("bch-list-status-filters");
    if (!body) return;

    const all = collectGroupedConfirmations();

    if (filterWrap) {
      const counts = { all: all.length };
      CALENDAR_STATUS_LEGEND.forEach((s) => { counts[s.key] = 0; });
      all.forEach((it) => { counts[it.calStatus.key] = (counts[it.calStatus.key] || 0) + 1; });

      filterWrap.innerHTML = [
        `<button type="button" class="status-legend-pill ${uiState.listFilter === "all" ? "active" : ""}" data-bch-list-filter="all">Tất cả (${counts.all})</button>`,
        ...CALENDAR_STATUS_LEGEND.map((s) =>
          `<button type="button" class="status-legend-pill ${s.cssClass} ${uiState.listFilter === s.key ? "active" : ""}" data-bch-list-filter="${s.key}">
            <span class="status-legend-dot" style="background:${s.dotHex};"></span>
            <span>${escapeHtml(s.shortLabel)} (${counts[s.key] || 0})</span>
          </button>`
        )
      ].join("");
    }

    const q = uiState.listSearch.trim().toLowerCase();
    const filtered = all.filter((it) => {
      if (uiState.listFilter !== "all" && it.calStatus.key !== uiState.listFilter) return false;
      if (q) {
        const hay = `${it.lead.guestName} ${it.lead.phone} ${it.lead.bookingCode} ${it.lead.sourceName} ${it.roomsStr}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      body.innerHTML = `<div style="padding:28px; text-align:center; color:var(--text-muted); font-size:13px;">Chưa có phiếu xác nhận nào khớp bộ lọc.</div>`;
      return;
    }

    body.innerHTML = filtered.slice(0, 60).map((it) => {
      const s = it.calStatus;
      const b = it.lead;
      const dueTxt = s.depositDueDate ? ` • Hạn cọc: ${formatDateVN(s.depositDueDate)}` : "";
      return `<div class="bch-saved-card ${s.cssClass}">
        <div class="bch-saved-head">
          <div>
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
              <strong style="font-size:14px;">${escapeHtml(b.guestName)}</strong>
              ${b.phone ? `<span style="font-size:12px; color:var(--text-secondary);">📞 ${escapeHtml(b.phone)}</span>` : ""}
              ${b.bookingCode ? `<span class="bch-code-tag">#${escapeHtml(b.bookingCode)}</span>` : ""}
            </div>
            <div style="font-size:12px; color:var(--text-secondary); margin-top:2px;">
              ${escapeHtml(b.sourceName || "Khách lẻ")} • ${formatDateVN(it.checkin)} → ${formatDateVN(it.checkout)} • ${it.bookings.length} phòng: <strong>${escapeHtml(it.roomsStr)}</strong>
            </div>
          </div>
          <span class="bch-status-chip ${s.cssClass}">
            <span class="status-legend-dot" style="background:${s.dotHex};"></span>
            ${escapeHtml(s.label)}${escapeHtml(dueTxt)}
          </span>
        </div>

        <div class="bch-saved-money">
          <span>Tổng: <strong>${formatVND(it.totalAmount)}</strong></span>
          <span>Đã cọc/TT: <strong style="color:var(--status-paid);">${formatVND(it.paidAmount)}</strong></span>
          <span>Còn lại: <strong style="color:${it.remaining > 0 ? "var(--status-unpaid)" : "var(--status-paid)"};">${formatVND(it.remaining)}</strong></span>
        </div>

        <div class="bch-saved-actions">
          <button type="button" class="btn btn-sm btn-primary" data-bch-item-pdf="${escapeHtml(b.id)}">👁 Duyệt &amp; PDF</button>
          <button type="button" class="btn btn-sm" data-bch-item-excel="${escapeHtml(b.id)}">📊 Excel</button>
          ${it.remaining > 0 ? `<button type="button" class="btn btn-sm btn-success" data-bch-item-paid="${escapeHtml(it.key)}">🟢 Đánh dấu Đã TT đủ</button>` : ""}
          <button type="button" class="btn btn-sm" data-bch-item-dispute="${escapeHtml(it.key)}">${b.cancelDispute ? "↩ Gỡ Hủy vướng QĐ" : "🟣 Hủy vướng QĐ"}</button>
        </div>
      </div>`;
    }).join("");
  }

  async function quickExportItemPdf(leadId) {
    const client = getClient();
    if (!client) return;
    const all = client.getBookings() || [];
    const lead = all.find((b) => b.id === leadId);
    if (!lead) return;
    const data = buildBookingConfirmationData(lead, all, { includeGroup: true });
    if (!data) return;
    await openPdfApprovalModal(data);
  }

  function quickExportItemExcel(leadId) {
    const client = getClient();
    if (!client) return;
    const all = client.getBookings() || [];
    const lead = all.find((b) => b.id === leadId);
    if (!lead) return;
    const data = buildBookingConfirmationData(lead, all, { includeGroup: true });
    if (!data) return;
    exportExcelForDraft(data);
  }

  async function quickMarkGroupPaidFull(itemKey) {
    const client = getClient();
    if (!client) return;
    const entry = collectGroupedConfirmations().find((it) => it.key === itemKey);
    if (!entry) return;
    for (const bk of entry.bookings) {
      const total = parseVND(bk.totalAmount);
      await client.saveBooking(
        { ...bk, paidAmount: total, paymentStatus: "paid", cancelDispute: false },
        { expectedRevision: bk.revision, idempotencyKey: `bch_paid_${bk.id}_${Date.now()}` }
      );
    }
    triggerGlobalRefresh();
    renderSavedList();
    showToast(`🟢 Đã cập nhật Đã thanh toán đủ 100% cho ${entry.lead.guestName} (${entry.bookings.length} phòng)`);
  }

  async function quickToggleCancelDispute(itemKey) {
    const client = getClient();
    if (!client) return;
    const entry = collectGroupedConfirmations().find((it) => it.key === itemKey);
    if (!entry) return;
    const nextVal = !Boolean(entry.lead.cancelDispute);
    for (const bk of entry.bookings) {
      await client.saveBooking(
        {
          ...bk,
          cancelDispute: nextVal,
          cancelDisputeNote: nextVal ? "Khách yêu cầu hủy phòng nhưng vướng quy định khách sạn" : ""
        },
        { expectedRevision: bk.revision, idempotencyKey: `bch_disp_${bk.id}_${Date.now()}` }
      );
    }
    triggerGlobalRefresh();
    renderSavedList();
    showToast(nextVal
      ? `🟣 Đã chuyển ${entry.lead.guestName} sang màu Tím (Hủy vướng quy định KS)`
      : `↩ Đã gỡ trạng thái Hủy vướng quy định cho ${entry.lead.guestName}`);
  }

  /* -------------------- Modal Open / Close / Tab Switch -------------------- */

  function setTab(tab) {
    uiState.activeTab = tab === "list" ? "list" : "create";
    if ($("bch-pane-create")) $("bch-pane-create").style.display = uiState.activeTab === "create" ? "" : "none";
    if ($("bch-pane-list")) $("bch-pane-list").style.display = uiState.activeTab === "list" ? "" : "none";
    document.querySelectorAll("[data-bch-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.bchTab === uiState.activeTab);
    });
    if (uiState.activeTab === "list") {
      renderSavedList();
    } else {
      renderCategoryRows();
      recalcSummary();
    }
  }

  function openModal(opts = {}) {
    const modal = $("booking-confirm-hub-modal");
    if (!modal) return;
    if (opts.tab === "list") {
      setTab("list");
    } else {
      resetCreateForm(opts.prefill || null);
      setTab("create");
    }
    modal.classList.add("open");
  }

  function closeModal() {
    const modal = $("booking-confirm-hub-modal");
    if (modal) modal.classList.remove("open");
  }

  /* -------------------- Event Wiring -------------------- */

  function bindEvents() {
    const modal = $("booking-confirm-hub-modal");
    if (!modal || modal._bchBound) return;
    modal._bchBound = true;

    const openTriggers = ["btn-nav-confirm-hub", "btn-topbar-confirm-hub", "m-btn-open-confirm-hub"];
    openTriggers.forEach((id) => {
      const el = $(id);
      if (el) el.addEventListener("click", () => openModal({ tab: "create" }));
    });

    if ($("btn-close-bch")) $("btn-close-bch").addEventListener("click", closeModal);
    if ($("btn-close-bch-2")) $("btn-close-bch-2").addEventListener("click", closeModal);
    modal.addEventListener("click", (e) => {
      if (e.target === modal) closeModal();
    });

    // Mandatory In-App PDF Approval Preview Modal controls
    const approvalModal = $("pdf-approval-modal");
    if (approvalModal && !approvalModal._approvalBound) {
      approvalModal._approvalBound = true;
      if ($("btn-close-pdf-approval")) $("btn-close-pdf-approval").addEventListener("click", closePdfApprovalModal);
      if ($("btn-pdf-approval-back")) $("btn-pdf-approval-back").addEventListener("click", closePdfApprovalModal);
      approvalModal.addEventListener("click", (e) => {
        if (e.target === approvalModal) closePdfApprovalModal();
      });
      if ($("btn-pdf-approval-zoom")) {
        $("btn-pdf-approval-zoom").addEventListener("click", () => setApprovalZoom(!uiState.approvalZoomed));
      }
      if ($("pdf-approval-img")) {
        $("pdf-approval-img").addEventListener("click", () => setApprovalZoom(!uiState.approvalZoomed));
      }
      if ($("btn-pdf-approval-confirm-export")) {
        $("btn-pdf-approval-confirm-export").addEventListener("click", confirmExportPdfFromApproval);
      }
      if ($("btn-pdf-approval-excel")) {
        $("btn-pdf-approval-excel").addEventListener("click", () => {
          if (uiState.pendingApprovalDraft) exportExcelForDraft(uiState.pendingApprovalDraft);
        });
      }
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && approvalModal.classList.contains("open")) {
          closePdfApprovalModal();
        }
      });
    }

    // Tabs
    modal.querySelectorAll("[data-bch-tab]").forEach((btn) => {
      btn.addEventListener("click", () => setTab(btn.dataset.bchTab));
    });

    // Channel chips
    if ($("bch-channel-chips")) {
      $("bch-channel-chips").addEventListener("click", (e) => {
        const btn = e.target.closest("[data-bch-ch]");
        if (!btn) return;
        uiState.channelKey = btn.dataset.bchCh;
        renderChannelChips();
        recalcSummary();
      });
    }

    // Payment mode tabs
    modal.querySelectorAll("[data-bch-paymode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        uiState.payMode = btn.dataset.bchPaymode;
        renderPayModeUI();
        recalcSummary();
      });
    });

    // Quick deposit due date chips
    modal.querySelectorAll("[data-bch-due-offset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const offset = parseInt(btn.dataset.bchDueOffset, 10) || 0;
        if ($("bch-deposit-due")) {
          $("bch-deposit-due").value = addDaysISO(getVietnamTodayISO(), offset);
          recalcSummary();
        }
      });
    });

    // Cancel dispute checkbox
    if ($("bch-cancel-dispute")) {
      $("bch-cancel-dispute").addEventListener("change", () => {
        renderPayModeUI();
        recalcSummary();
      });
    }

    // Add category row
    if ($("btn-bch-add-row")) {
      $("btn-bch-add-row").addEventListener("click", () => {
        const usedCats = new Set(uiState.rows.map((r) => r.catKey));
        const nextCat = ROOM_CATEGORIES.find((c) => !usedCats.has(c.key)) || ROOM_CATEGORIES[0];
        uiState.rows.push(makeDefaultRow(nextCat.key));
        renderCategoryRows();
        recalcSummary();
      });
    }

    // Regenerate / Re-sync DVM booking code
    if ($("btn-bch-regen-code")) {
      $("btn-bch-regen-code").addEventListener("click", () => {
        uiState.codeManuallyEdited = false;
        syncPreviewDvmCodeIfAuto();
        recalcSummary();
      });
    }

    // Dynamic row edits & delete
    if ($("bch-rows-list")) {
      $("bch-rows-list").addEventListener("click", (e) => {
        const del = e.target.closest("[data-bch-del-row]");
        if (!del) return;
        const uid = del.dataset.bchDelRow;
        if (uiState.rows.length > 1) {
          uiState.rows = uiState.rows.filter((r) => r.uid !== uid);
          renderCategoryRows();
          recalcSummary();
        }
      });
      const onRowField = (e) => {
        const el = e.target.closest("[data-bch-field]");
        if (!el) return;
        const uid = el.dataset.bchUid;
        const field = el.dataset.bchField;
        const row = uiState.rows.find((r) => r.uid === uid);
        if (!row) return;
        if (field === "catKey") {
          row.catKey = el.value;
          const cat = CAT_BY_KEY[row.catKey];
          if (cat) {
            row.rate = cat.defaultRate;
            row.pax = cat.defaultPax * Math.max(1, parseInt(row.qty, 10) || 1);
          }
          renderCategoryRows();
        } else if (field === "qty") {
          row.qty = Math.max(1, Math.min(15, parseInt(el.value, 10) || 1));
          const cat = CAT_BY_KEY[row.catKey];
          if (cat) row.pax = cat.defaultPax * row.qty;
          renderCategoryRows();
        } else if (field === "pax") {
          row.pax = Math.max(1, parseInt(el.value, 10) || 1);
        } else if (field === "rate") {
          const cleaned = formatNumberInput(el.value);
          if (el.value !== cleaned) el.value = cleaned;
          row.rate = parseVND(cleaned);
          const foot = el.closest(".bch-room-row")?.querySelector(".bch-room-row-foot strong");
          const nights = Math.max(1, diffNights($("bch-checkin").value, $("bch-checkout").value) || 1);
          if (foot) foot.textContent = formatVND(row.qty * nights * row.rate);
        }
        recalcSummary();
      };
      $("bch-rows-list").addEventListener("change", onRowField);
      $("bch-rows-list").addEventListener("input", onRowField);
    }

    // Dates change -> refresh room availability & synchronized DVM booking code
    ["bch-checkin", "bch-checkout"].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener("change", () => {
        if (id === "bch-checkin" && $("bch-checkout") && $("bch-checkout").value <= el.value) {
          $("bch-checkout").value = addDaysISO(el.value, 1);
        }
        syncPreviewDvmCodeIfAuto();
        renderCategoryRows();
        recalcSummary();
      });
    });

    // Numeric & text inputs -> recalc
    ["bch-discount", "bch-vat", "bch-extrabed-qty", "bch-extrabed-rate", "bch-paid-amount", "bch-deposit-due", "bch-guest-name", "bch-phone", "bch-tour-name", "bch-source-custom", "bch-booking-code", "bch-confirmed-by", "bch-notes", "bch-cancel-note"].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener("input", () => {
        if (id === "bch-booking-code") {
          uiState.codeManuallyEdited = Boolean(el.value.trim());
        }
        if (id === "bch-paid-amount" || id === "bch-extrabed-rate") {
          const cleaned = formatNumberInput(el.value);
          if (el.value !== cleaned) el.value = cleaned;
        }
        recalcSummary();
      });
      el.addEventListener("change", recalcSummary);
    });

    // Toggle inline A4 HTML Preview
    if ($("btn-bch-toggle-preview")) {
      $("btn-bch-toggle-preview").addEventListener("click", () => {
        uiState.showPreview = !uiState.showPreview;
        const wrap = $("bch-preview-wrap");
        if (wrap) wrap.style.display = uiState.showPreview ? "" : "none";
        $("btn-bch-toggle-preview").textContent = uiState.showPreview ? "🙈 Ẩn xem trước phiếu" : "👁 Xem trước phiếu A4";
        recalcSummary();
      });
    }

    // Primary Actions
    if ($("btn-bch-save-sync")) $("btn-bch-save-sync").addEventListener("click", handleSaveAndSyncToCalendar);
    if ($("btn-bch-export-pdf")) $("btn-bch-export-pdf").addEventListener("click", handleExportPdfFromForm);
    if ($("btn-bch-export-excel")) $("btn-bch-export-excel").addEventListener("click", handleExportExcelFromForm);
    if ($("btn-bch-reset")) $("btn-bch-reset").addEventListener("click", () => resetCreateForm());

    // Tab 2 filters & actions
    if ($("bch-list-search")) {
      $("bch-list-search").addEventListener("input", (e) => {
        uiState.listSearch = e.target.value;
        renderSavedList();
      });
    }
    if ($("bch-list-status-filters")) {
      $("bch-list-status-filters").addEventListener("click", (e) => {
        const btn = e.target.closest("[data-bch-list-filter]");
        if (!btn) return;
        uiState.listFilter = btn.dataset.bchListFilter;
        renderSavedList();
      });
    }
    if ($("bch-saved-list")) {
      $("bch-saved-list").addEventListener("click", (e) => {
        const pdfBtn = e.target.closest("[data-bch-item-pdf]");
        if (pdfBtn) return quickExportItemPdf(pdfBtn.dataset.bchItemPdf);
        const xlsBtn = e.target.closest("[data-bch-item-excel]");
        if (xlsBtn) return quickExportItemExcel(xlsBtn.dataset.bchItemExcel);
        const paidBtn = e.target.closest("[data-bch-item-paid]");
        if (paidBtn) return quickMarkGroupPaidFull(paidBtn.dataset.bchItemPaid);
        const dispBtn = e.target.closest("[data-bch-item-dispute]");
        if (dispBtn) return quickToggleCancelDispute(dispBtn.dataset.bchItemDispute);
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindEvents);
  } else {
    bindEvents();
  }

  root.PMSBookingConfirmUI = {
    openModal,
    closeModal,
    openPdfApprovalModal,
    closePdfApprovalModal,
    buildLiveConfirmationDraft,
    previewNextDvmCode,
    renderSavedList,
    bindEvents
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
