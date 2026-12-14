/* ==========================================================================
   Dongvan Ville du H'mong Hotel — Deposit Waitlist Holds UI (deposit-holds-ui.js)
   Solves multi-group competing holds on vacant calendar dates:
   - Multiple groups can wait for the exact same vacant rooms/dates without
     occupying inventory, revenue, AR, cashbook, or housekeeping.
   - 1-click "Chọn chốt cọc → Thành phòng" atomically converts all rooms of
     the winning group into confirmed calendar bookings (paidAmount = 0).
   - Competing overlapping holds are KEPT with a prominent "⚠️ Trùng phòng đã chốt"
     badge + phone/contact info + 1-click "🔄 Đổi sang phòng trống khác" or cancel.
   Works identically on Desktop (PC) and Mobile (360px+) across SQLite, Supabase & Local.
   ========================================================================== */

(function (root) {
  "use strict";

  const Core = root.PMSCore;
  if (!Core) return;

  const {
    ROOMS,
    ROOM_SECTIONS,
    CHANNELS,
    getTodayISO,
    addDaysISO,
    diffNights,
    formatDateVN,
    parseVND,
    formatVND,
    formatShortVND,
    formatNumberInput,
    escapeHtml,
    datesOverlap,
    isBookingCancelled,
    evaluateDepositHoldStatus
  } = Core;

  const $ = (id) => document.getElementById(id);

  const ui = {
    isOpen: false,
    view: "board", // "board" | "form"
    tab: "waiting", // "cell" | "waiting" | "conflict" | "promoted"
    cellContext: null, // { roomId, dateISO } | null
    editingHoldId: null,
    reassignMode: false,
    selectedRoomIds: new Set(),
    busy: false
  };

  function getStore() {
    return root.pmsClient || null;
  }

  function canWriteHolds() {
    const store = getStore();
    if (!store) return false;
    return typeof store.can === "function" ? store.can("bookings:write") : true;
  }

  function isHousekeepingRole() {
    const store = getStore();
    if (!store || typeof store.getRole !== "function") return false;
    return store.getRole() === "housekeeping";
  }

  function getBookings() {
    const store = getStore();
    return store && typeof store.getBookings === "function" ? (store.getBookings() || []) : [];
  }

  function getHolds() {
    const store = getStore();
    return store && typeof store.getDepositHolds === "function" ? (store.getDepositHolds() || []) : [];
  }

  function notifyToast(msg, type = "info") {
    if (root.PMSAppBridge && typeof root.PMSAppBridge.showToast === "function") {
      root.PMSAppBridge.showToast(msg, type);
      return;
    }
    const alertEl = $("holds-modal-alert");
    if (alertEl) {
      alertEl.textContent = msg;
      alertEl.className = `holds-alert show is-${type}`;
    }
  }

  function showAlert(msg, type = "error") {
    const el = $("holds-modal-alert");
    if (!el) return;
    if (!msg) {
      el.textContent = "";
      el.className = "holds-alert";
      return;
    }
    el.textContent = msg;
    el.className = `holds-alert show is-${type}`;
  }

  function getActiveBookings() {
    return getBookings().filter((b) => b && !isBookingCancelled(b));
  }

  function getEvaluatedHolds() {
    const bookings = getBookings();
    return getHolds().map((h) => evaluateDepositHoldStatus(h, bookings));
  }

  function updateGlobalBadges() {
    const isHk = isHousekeepingRole();
    const holds = isHk ? [] : getHolds();
    const evals = isHk ? [] : getEvaluatedHolds();
    const waitingEvals = evals.filter((e) => e.hold.status === "waiting" && !e.isExpired);
    const waitingCount = waitingEvals.length;
    const conflictCount = waitingEvals.filter((e) => e.hasConflict).length;

    const pcBtn = $("btn-open-holds");
    const pcPill = $("holds-count-pill");
    if (pcBtn) {
      pcBtn.style.display = isHk ? "none" : "";
      pcBtn.classList.toggle("has-waiting", waitingCount > 0);
      pcBtn.classList.toggle("has-conflict", conflictCount > 0);
      pcBtn.title = conflictCount > 0
        ? `${waitingCount} đoàn chờ cọc (${conflictCount} đoàn trùng phòng cần liên hệ lại)`
        : (waitingCount > 0 ? `${waitingCount} đoàn đang chờ cọc trên các phòng trống` : "Quản lý danh sách đoàn chờ cọc");
    }
    if (pcPill) {
      pcPill.textContent = String(waitingCount);
      pcPill.style.display = waitingCount > 0 ? "inline-flex" : "none";
      pcPill.classList.toggle("is-conflict", conflictCount > 0);
    }

    const mBtn = $("m-btn-open-holds");
    const mPill = $("m-holds-badge");
    if (mBtn) {
      mBtn.style.display = isHk ? "none" : "";
      mBtn.classList.toggle("has-conflict", conflictCount > 0);
    }
    if (mPill) {
      mPill.textContent = String(waitingCount);
      mPill.style.display = waitingCount > 0 ? "inline-flex" : "none";
      mPill.classList.toggle("is-conflict", conflictCount > 0);
    }

    if (isHk && ui.isOpen) {
      closeModal();
    }
  }

  function openModalShell() {
    const modal = $("deposit-holds-modal");
    if (!modal) return;
    ui.isOpen = true;
    modal.classList.add("open");
    showAlert("");
  }

  function closeModal() {
    const modal = $("deposit-holds-modal");
    if (modal) modal.classList.remove("open");
    ui.isOpen = false;
    ui.editingHoldId = null;
    ui.reassignMode = false;
    showAlert("");
    const store = getStore();
    if (store && typeof store.notifyIdleCheck === "function") store.notifyIdleCheck();
  }

  function openAll(tab = "waiting") {
    if (isHousekeepingRole()) return;
    ui.cellContext = null;
    ui.view = "board";
    ui.tab = tab === "cell" ? "waiting" : tab;
    ui.editingHoldId = null;
    ui.reassignMode = false;
    openModalShell();
    renderModal();
  }

  function openForCell(roomId, dateISO) {
    if (isHousekeepingRole()) return;
    ui.cellContext = roomId && dateISO ? { roomId: String(roomId), dateISO: String(dateISO) } : null;
    ui.view = "board";
    ui.tab = ui.cellContext ? "cell" : "waiting";
    ui.editingHoldId = null;
    ui.reassignMode = false;
    openModalShell();
    renderModal();
  }

  function openCreateForm(prefill = {}) {
    if (isHousekeepingRole() || !canWriteHolds()) {
      notifyToast("Tài khoản của bạn không có quyền tạo đoàn chờ cọc.", "error");
      return;
    }
    const baseCi = prefill.checkin || (ui.cellContext && ui.cellContext.dateISO) || getTodayISO();
    const baseCo = (prefill.checkout && prefill.checkout > baseCi) ? prefill.checkout : addDaysISO(baseCi, 1);
    const initialRooms = Array.isArray(prefill.roomIds) && prefill.roomIds.length
      ? prefill.roomIds
      : (prefill.roomId && prefill.roomId !== "DORM"
        ? [String(prefill.roomId)]
        : (ui.cellContext && ui.cellContext.roomId && ui.cellContext.roomId !== "DORM" ? [ui.cellContext.roomId] : []));

    ui.editingHoldId = null;
    ui.reassignMode = false;
    ui.view = "form";
    ui.selectedRoomIds = new Set(initialRooms);
    openModalShell();
    populateForm({
      groupName: prefill.groupName || prefill.guestName || "",
      tourName: prefill.tourName || "",
      bookingCode: prefill.bookingCode || "",
      contactName: prefill.contactName || "",
      phone: prefill.phone || "",
      channelKey: prefill.channelKey || "zalo",
      checkin: baseCi,
      checkout: baseCo,
      guestsPerRoom: prefill.guestsPerRoom || prefill.guests || 2,
      totalAmount: parseVND(prefill.totalAmount),
      depositDeadline: prefill.depositDeadline || prefill.depositDueDate || "",
      note: prefill.note || prefill.notes || ""
    });
    renderModal();
    setTimeout(() => {
      const inp = $("hold-field-group-name");
      if (inp) inp.focus();
    }, 30);
  }

  function openEditForm(holdId, { reassign = false } = {}) {
    if (isHousekeepingRole() || !canWriteHolds()) return;
    const target = getHolds().find((h) => h.id === holdId);
    if (!target) {
      notifyToast("Không tìm thấy đoàn chờ cọc này.", "error");
      return;
    }
    const evalStatus = evaluateDepositHoldStatus(target, getBookings());
    ui.editingHoldId = target.id;
    ui.reassignMode = Boolean(reassign);
    ui.view = "form";
    // In reassign mode, automatically drop taken rooms so receptionist only needs to pick vacant replacements!
    const initRooms = reassign ? evalStatus.availableRoomIds.slice() : target.roomIds.slice();
    ui.selectedRoomIds = new Set(initRooms);
    openModalShell();
    populateForm(target);
    renderModal();
    if (reassign && evalStatus.conflictedRooms.length > 0) {
      const takenStr = evalStatus.conflictedRooms.map((c) => `P.${c.roomId} (${c.guestName || "đã có khách"})`).join(", ");
      showAlert(`Đã bỏ chọn các phòng bị trùng (${takenStr}). Vui lòng chọn thêm phòng trống thay thế bên dưới rồi bấm Lưu.`, "info");
    }
  }

  function populateForm(data) {
    if ($("hold-field-group-name")) $("hold-field-group-name").value = data.groupName || "";
    if ($("hold-field-phone")) $("hold-field-phone").value = data.phone || "";
    if ($("hold-field-tour")) $("hold-field-tour").value = data.tourName || "";
    if ($("hold-field-contact")) $("hold-field-contact").value = data.contactName || "";
    if ($("hold-field-channel")) $("hold-field-channel").value = data.channelKey || "zalo";
    if ($("hold-field-code")) $("hold-field-code").value = data.bookingCode || "";
    if ($("hold-field-checkin")) $("hold-field-checkin").value = data.checkin || getTodayISO();
    if ($("hold-field-checkout")) $("hold-field-checkout").value = data.checkout || addDaysISO(data.checkin || getTodayISO(), 1);
    if ($("hold-field-guests")) $("hold-field-guests").value = String(data.guestsPerRoom || 2);
    if ($("hold-field-total")) $("hold-field-total").value = parseVND(data.totalAmount) > 0 ? formatNumberInput(data.totalAmount) : "";
    if ($("hold-field-deadline")) $("hold-field-deadline").value = data.depositDeadline || "";
    if ($("hold-field-note")) $("hold-field-note").value = data.note || "";
  }

  function renderModal() {
    if (!ui.isOpen) return;
    const titleEl = $("holds-modal-title");
    const subEl = $("holds-modal-subtitle");
    const boardEl = $("holds-board-view");
    const formEl = $("holds-form-view");
    if (!boardEl || !formEl) return;

    if (ui.view === "form") {
      boardEl.style.display = "none";
      formEl.style.display = "block";
      if (titleEl) {
        titleEl.textContent = ui.editingHoldId
          ? (ui.reassignMode ? "Đổi sang phòng trống khác" : "Cập nhật đoàn chờ cọc")
          : "Thêm đoàn chờ cọc vào phòng trống";
      }
      if (subEl) {
        subEl.textContent = "Đoàn chờ cọc không chiếm phòng và không ảnh hưởng doanh thu/công nợ cho đến khi bấm Chốt cọc.";
      }
      renderRoomPicker();
      return;
    }

    boardEl.style.display = "block";
    formEl.style.display = "none";
    if (ui.cellContext && ui.tab === "cell") {
      if (titleEl) titleEl.textContent = `Đoàn chờ cọc — P.${ui.cellContext.roomId} • ${formatDateVN(ui.cellContext.dateISO)}`;
      if (subEl) subEl.textContent = "Tất cả các đoàn đang hỏi giữ phòng trống này. Khi có đoàn cọc, chỉ cần ấn 1 nút để chốt thành phòng chính thức.";
    } else {
      if (titleEl) titleEl.textContent = "Danh sách đoàn chờ cọc (Giữ chỗ mềm)";
      if (subEl) subEl.textContent = "Nhiều đoàn có thể cùng chờ 1 phòng trống. Ấn \"Chọn chốt cọc → Thành phòng\" khi đoàn xác nhận cọc.";
    }

    renderBoard();
  }

  function renderBoard() {
    const evals = getEvaluatedHolds();
    const cellCtx = ui.cellContext;

    const cellMatches = cellCtx
      ? evals.filter((e) =>
          e.hold.status === "waiting"
          && e.hold.roomIds.includes(cellCtx.roomId)
          && e.hold.checkin <= cellCtx.dateISO
          && cellCtx.dateISO < e.hold.checkout
        )
      : [];
    const waitingAll = evals.filter((e) => e.hold.status === "waiting");
    const conflictAll = waitingAll.filter((e) => e.hasConflict);
    const promotedAll = evals.filter((e) => e.hold.status === "promoted");

    // Tabs visibility & counts
    const tabCell = $("holds-tab-cell");
    const tabWaiting = $("holds-tab-waiting");
    const tabConflict = $("holds-tab-conflict");
    const tabPromoted = $("holds-tab-promoted");
    const bookDirectBtn = $("btn-holds-book-direct");

    if (tabCell) {
      tabCell.style.display = cellCtx ? "" : "none";
      tabCell.textContent = cellCtx ? `Ô P.${cellCtx.roomId} (${cellMatches.length})` : "Ô đang xem";
      tabCell.classList.toggle("active", ui.tab === "cell");
    }
    if (tabWaiting) {
      tabWaiting.textContent = `Tất cả chờ cọc (${waitingAll.length})`;
      tabWaiting.classList.toggle("active", ui.tab === "waiting");
    }
    if (tabConflict) {
      tabConflict.textContent = `⚠️ Trùng phòng (${conflictAll.length})`;
      tabConflict.classList.toggle("active", ui.tab === "conflict");
      tabConflict.classList.toggle("has-alert", conflictAll.length > 0);
    }
    if (tabPromoted) {
      tabPromoted.textContent = `Đã chốt (${promotedAll.length})`;
      tabPromoted.classList.toggle("active", ui.tab === "promoted");
    }
    if (bookDirectBtn) {
      bookDirectBtn.style.display = cellCtx && canWriteHolds() ? "" : "none";
    }
    const addBtn = $("btn-holds-add-new");
    if (addBtn) addBtn.style.display = canWriteHolds() ? "" : "none";

    let list = waitingAll;
    if (ui.tab === "cell" && cellCtx) list = cellMatches;
    else if (ui.tab === "conflict") list = conflictAll;
    else if (ui.tab === "promoted") list = promotedAll;

    const container = $("holds-list-container");
    if (!container) return;

    if (list.length === 0) {
      const emptyMsg = ui.tab === "conflict"
        ? "Không có đoàn chờ cọc nào bị trùng phòng."
        : ui.tab === "promoted"
          ? "Chưa có đoàn chờ cọc nào được chốt thành phòng."
          : (cellCtx && ui.tab === "cell"
            ? `Chưa có đoàn nào đang chờ cọc tại P.${cellCtx.roomId} ngày ${formatDateVN(cellCtx.dateISO)}.`
            : "Hiện chưa có đoàn nào đang chờ cọc. Bấm \"+ Thêm đoàn chờ cọc\" để lưu nhiều đoàn quan tâm cùng một phòng trống.");
      container.innerHTML = `<div class="holds-empty">
        <div class="holds-empty-icon">⏳</div>
        <div class="holds-empty-text">${escapeHtml(emptyMsg)}</div>
      </div>`;
      return;
    }

    const writable = canWriteHolds();
    container.innerHTML = list.map((ev) => {
      const h = ev.hold;
      const nights = Math.max(1, diffNights(h.checkin, h.checkout));
      const conflictByRoom = new Map(ev.conflictedRooms.map((c) => [c.roomId, c]));
      const chObj = CHANNELS.find((c) => c.key === h.channelKey);
      const chLabel = h.sourceName || (chObj ? chObj.label : "Zalo");
      const perRoomEstimate = h.roomIds.length > 0 && h.totalAmount > 0
        ? Math.round(h.totalAmount / h.roomIds.length)
        : 0;

      const isExpired15m = Boolean(ev.isExpired || h.status === "expired");
      const statusBadge = h.status === "promoted"
        ? `<span class="hold-status-pill is-promoted">✓ Đã chốt thành phòng</span>`
        : isExpired15m
          ? `<span class="hold-status-pill is-conflict">⏰ Hết 15p — Đã tự động hủy</span>`
          : ev.hasConflict
            ? `<span class="hold-status-pill is-conflict">⚠️ Trùng phòng đã chốt (${ev.conflictedRooms.length}/${h.roomIds.length})</span>`
            : `<span class="hold-status-pill is-ready">⏳ Sẵn sàng chốt (${h.roomIds.length} phòng trống)</span>`;

      const roomChips = h.roomIds.map((rid) => {
        const cf = conflictByRoom.get(rid);
        if (h.status === "promoted") {
          return `<span class="hold-room-chip is-promoted">P.${escapeHtml(rid)} ✓</span>`;
        }
        if (cf) {
          return `<span class="hold-room-chip is-conflict" title="Đã chốt bởi ${escapeHtml(cf.guestName || "khách khác")} (${formatDateVN(cf.checkin)} → ${formatDateVN(cf.checkout)})">⚠️ P.${escapeHtml(rid)} (${escapeHtml(cf.guestName || "đã chốt")})</span>`;
        }
        return `<span class="hold-room-chip is-free">✓ P.${escapeHtml(rid)}</span>`;
      }).join("");

      const conflictBanner = (h.status === "waiting" && !isExpired15m && ev.hasConflict)
        ? `<div class="hold-conflict-box">
            <strong>⚠️ Trùng phòng đã chốt:</strong> ${ev.conflictedRooms.map((c) => `<b>P.${escapeHtml(c.roomId)}</b> đã thuộc về <b>${escapeHtml(c.guestName || "đoàn khác")}</b>`).join(" • ")}.
            Thông tin liên hệ vẫn được giữ lại để lễ tân gọi báo khách hoặc đổi sang phòng trống khác.
          </div>`
        : "";

      const promotedBanner = h.status === "promoted"
        ? `<div class="hold-promoted-box">
            ✓ Đã chốt thành ${h.promotedBookingIds.length || h.roomIds.length} đặt phòng chính thức${h.promotedBy ? ` bởi <b>${escapeHtml(h.promotedBy)}</b>` : ""}${h.bookingCode ? ` • Mã đoàn <b>${escapeHtml(h.bookingCode)}</b>` : ""}.
          </div>`
        : "";

      let actionsHtml = "";
      if (h.status === "waiting" && !isExpired15m && writable) {
        if (ev.canPromote) {
          actionsHtml = `
            <button type="button" class="btn btn-success btn-sm hold-btn-promote" data-hold-promote="${escapeHtml(h.id)}" ${ui.busy ? "disabled" : ""}>✓ Chọn chốt cọc → Thành phòng</button>
            <button type="button" class="btn btn-sm" data-hold-edit="${escapeHtml(h.id)}">✏️ Sửa</button>
            <button type="button" class="btn btn-sm btn-danger-ghost" data-hold-delete="${escapeHtml(h.id)}">🗑️ Hủy chờ</button>
          `;
        } else {
          actionsHtml = `
            <button type="button" class="btn btn-primary btn-sm hold-btn-reassign" data-hold-reassign="${escapeHtml(h.id)}">🔄 Đổi sang phòng trống khác</button>
            <button type="button" class="btn btn-sm" data-hold-edit="${escapeHtml(h.id)}">✏️ Sửa</button>
            <button type="button" class="btn btn-sm btn-danger-ghost" data-hold-delete="${escapeHtml(h.id)}">🗑️ Hủy chờ</button>
          `;
        }
      } else if (isExpired15m && writable) {
        actionsHtml = `
          <button type="button" class="btn btn-sm btn-danger-ghost" data-hold-delete="${escapeHtml(h.id)}">🗑️ Xóa mục đã hết hạn</button>
        `;
      } else if (h.status === "promoted") {
        const firstBkId = h.promotedBookingIds && h.promotedBookingIds[0];
        actionsHtml = `
          ${firstBkId ? `<button type="button" class="btn btn-primary btn-sm" data-hold-open-booking="${escapeHtml(firstBkId)}">👁️ Mở đơn để thu cọc</button>` : ""}
          ${writable ? `<button type="button" class="btn btn-sm btn-danger-ghost" data-hold-delete="${escapeHtml(h.id)}">Xóa khỏi DS chờ</button>` : ""}
        `;
      }

      const phoneClean = String(h.phone || "").replace(/[^0-9+]/g, "");
      const phoneHtml = h.phone
        ? `<a class="hold-phone-link" href="tel:${escapeHtml(phoneClean)}">📞 ${escapeHtml(h.phone)}</a>`
        : `<span class="hold-meta-muted">Chưa có SĐT</span>`;
      const isWebsiteHold = String(h.id || "").startsWith("web_") || h.channelKey === "website" || /website/i.test(String(h.sourceName || h.createdBy || ""));
      const webBadge = isWebsiteHold
        ? `<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;background:#ccfbf1;color:#115e59;font-size:11px;font-weight:700;margin-right:6px;">🌐 Website</span>`
        : "";
      const countdownBadge = (!isExpired15m && h.status === "waiting" && h.expiresAt)
        ? `<span class="web-hold-countdown-pill" data-hold-expires="${escapeHtml(h.expiresAt)}" style="margin-right:6px;">⏱ 15:00</span>`
        : "";
      const emailHtml = h.email
        ? `<a class="hold-phone-link" href="mailto:${escapeHtml(h.email)}">✉️ ${escapeHtml(h.email)}</a>`
        : "";

      return `<article class="hold-card ${h.status === "promoted" ? "is-promoted" : (ev.hasConflict || isExpired15m ? "is-conflict" : "is-ready")}" data-hold-id="${escapeHtml(h.id)}">
        <div class="hold-card-head">
          <div class="hold-card-title-wrap">
            <div class="hold-card-title">${webBadge}${countdownBadge}${escapeHtml(h.groupName)}</div>
            <div class="hold-card-sub">
              <span class="hold-channel-tag ch-${escapeHtml(h.channelKey)}">${escapeHtml(chLabel)}</span>
              ${h.tourName ? `<span>🏢 ${escapeHtml(h.tourName)}</span>` : ""}
              ${h.contactName ? `<span>👤 ${escapeHtml(h.contactName)}</span>` : ""}
              ${phoneHtml}
              ${emailHtml}
              ${h.bookingCode ? `<span>Mã: <b>${escapeHtml(h.bookingCode)}</b></span>` : ""}
            </div>
          </div>
          ${statusBadge}
        </div>

        <div class="hold-card-metrics">
          <span>📅 <b>${formatDateVN(h.checkin)} → ${formatDateVN(h.checkout)}</b> (${nights} đêm)</span>
          <span>🛏️ <b>${h.roomIds.length} phòng</b> (${h.guestsPerRoom} khách/phòng)</span>
          <span>💰 Dự kiến: <b>${h.totalAmount > 0 ? formatVND(h.totalAmount) : "Chưa chốt giá"}</b>${h.roomIds.length > 1 && perRoomEstimate > 0 ? ` (~${formatShortVND(perRoomEstimate)}/phòng)` : ""}</span>
          ${h.depositDeadline ? `<span>⏰ Hạn cọc: <b>${formatDateVN(h.depositDeadline)}</b></span>` : ""}
        </div>

        <div class="hold-rooms-row">${roomChips}</div>
        ${h.note ? `<div class="hold-note">📝 ${escapeHtml(h.note)}</div>` : ""}
        ${conflictBanner}
        ${promotedBanner}

        <div class="hold-card-foot">
          <span class="hold-meta-muted">${h.createdBy ? `Ghi nhận: ${escapeHtml(h.createdBy)}` : ""}</span>
          <div class="hold-card-actions">${actionsHtml}</div>
        </div>
      </article>`;
    }).join("");
  }

  function renderRoomPicker() {
    const picker = $("holds-room-picker");
    const summaryEl = $("holds-form-selection-summary");
    if (!picker) return;

    const ci = ($("hold-field-checkin") && $("hold-field-checkin").value) || getTodayISO();
    const co = ($("hold-field-checkout") && $("hold-field-checkout").value) || addDaysISO(ci, 1);
    const validRange = ci && co && co > ci;

    const activeBks = getActiveBookings();
    const otherWaitingHolds = getHolds().filter((h) => h.status === "waiting" && h.id !== ui.editingHoldId);

    const occupiedMap = new Map();
    const competingCountMap = new Map();

    if (validRange) {
      for (const bk of activeBks) {
        if (bk.roomId === "DORM") continue;
        if (datesOverlap(bk.checkin, bk.checkout, ci, co)) {
          occupiedMap.set(bk.roomId, bk);
        }
      }
      for (const h of otherWaitingHolds) {
        if (!datesOverlap(h.checkin, h.checkout, ci, co)) continue;
        for (const rid of h.roomIds) {
          competingCountMap.set(rid, (competingCountMap.get(rid) || 0) + 1);
        }
      }
    }

    const floorSections = ROOM_SECTIONS.filter((s) => !s.isDorm);
    const parts = [];

    for (const sec of floorSections) {
      const floorRooms = ROOMS.filter((r) => !r.isDorm && r.floor === sec.floor);
      const chips = floorRooms.map((room) => {
        const occ = occupiedMap.get(room.id);
        const compCount = competingCountMap.get(room.id) || 0;
        const selected = ui.selectedRoomIds.has(room.id);
        const disabled = Boolean(occ && !selected);
        const cls = [
          "hold-pick-room",
          selected ? "is-selected" : "",
          occ ? "is-occupied" : (compCount > 0 ? "is-competing" : "is-free")
        ].filter(Boolean).join(" ");
        const sub = occ
          ? `Đã có khách`
          : (compCount > 0 ? `⏳ ${compCount} chờ` : "Trống");
        const title = occ
          ? `P.${room.name} đã có khách ${occ.guestName || ""} (${formatDateVN(occ.checkin)} → ${formatDateVN(occ.checkout)})`
          : `P.${room.name} (${room.type} • ${room.view})${compCount > 0 ? ` — Đang có ${compCount} đoàn khác chờ cọc` : " — Phòng trống"}`;
        return `<button type="button" class="${cls}" data-pick-room="${escapeHtml(room.id)}" ${disabled ? "disabled" : ""} title="${escapeHtml(title)}">
          <span class="hold-pick-num">${selected ? "✓ " : ""}P.${escapeHtml(room.name)}</span>
          <span class="hold-pick-type">${escapeHtml(room.type)}</span>
          <span class="hold-pick-status">${escapeHtml(sub)}</span>
        </button>`;
      }).join("");

      parts.push(`<div class="hold-pick-floor">
        <div class="hold-pick-floor-label">${escapeHtml(sec.shortLabel)}</div>
        <div class="hold-pick-grid">${chips}</div>
      </div>`);
    }

    picker.innerHTML = parts.join("");

    if (summaryEl) {
      const count = ui.selectedRoomIds.size;
      const nights = validRange ? Math.max(1, diffNights(ci, co)) : 0;
      const total = parseVND($("hold-field-total") ? $("hold-field-total").value : 0);
      const conflictSelected = [...ui.selectedRoomIds].filter((rid) => occupiedMap.has(rid));
      const roomListStr = [...ui.selectedRoomIds].sort().map((r) => `P.${r}`).join(", ");
      if (count === 0) {
        summaryEl.innerHTML = `<span class="hold-meta-muted">Chưa chọn phòng nào — nhấn vào các phòng trống bên trên để chọn cho đoàn.</span>`;
      } else {
        const perRoomTxt = total > 0 ? ` • TB ${formatVND(Math.round(total / count))}/phòng` : "";
        const warnTxt = conflictSelected.length > 0
          ? ` <strong style="color:#b91c1c;">(⚠️ Phòng ${conflictSelected.map((r) => `P.${r}`).join(", ")} đang bị trùng — hãy bỏ chọn!)</strong>`
          : "";
        summaryEl.innerHTML = `Đã chọn <b>${count} phòng</b> (${escapeHtml(roomListStr)}) • <b>${nights} đêm</b>${escapeHtml(perRoomTxt)}${warnTxt}`;
      }
    }
  }

  async function handleFormSubmit(e) {
    e.preventDefault();
    if (ui.busy) return;
    showAlert("");

    const store = getStore();
    if (!store || typeof store.saveDepositHold !== "function") {
      showAlert("Hệ thống chưa sẵn sàng lưu đoàn chờ cọc.");
      return;
    }

    const groupName = ($("hold-field-group-name") && $("hold-field-group-name").value.trim()) || "";
    const checkin = ($("hold-field-checkin") && $("hold-field-checkin").value) || "";
    const checkout = ($("hold-field-checkout") && $("hold-field-checkout").value) || "";
    const roomIds = [...ui.selectedRoomIds];

    if (!groupName) {
      showAlert("Vui lòng nhập tên đoàn hoặc tên khách chờ cọc.");
      if ($("hold-field-group-name")) $("hold-field-group-name").focus();
      return;
    }
    if (roomIds.length === 0) {
      showAlert("Vui lòng chọn ít nhất 1 phòng trống cho đoàn.");
      return;
    }
    if (!checkin || !checkout || checkout <= checkin) {
      showAlert("Ngày trả phòng phải sau ngày nhận phòng ít nhất 1 đêm.");
      return;
    }

    // Prevent saving onto already-occupied rooms when creating/reassigning
    const activeBks = getActiveBookings();
    const taken = roomIds.filter((rid) => activeBks.some((b) => b.roomId === rid && datesOverlap(b.checkin, b.checkout, checkin, checkout)));
    if (taken.length > 0) {
      showAlert(`Các phòng ${taken.map((r) => `P.${r}`).join(", ")} đã có khách đặt trong khoảng ngày này. Vui lòng bỏ chọn và chọn phòng trống khác.`);
      return;
    }

    const channelKey = ($("hold-field-channel") && $("hold-field-channel").value) || "zalo";
    const chObj = CHANNELS.find((c) => c.key === channelKey);

    const payload = {
      ...(ui.editingHoldId ? { id: ui.editingHoldId } : {}),
      groupName,
      phone: ($("hold-field-phone") && $("hold-field-phone").value.trim()) || "",
      tourName: ($("hold-field-tour") && $("hold-field-tour").value.trim()) || "",
      contactName: ($("hold-field-contact") && $("hold-field-contact").value.trim()) || "",
      channelKey,
      sourceName: chObj ? chObj.label : "Zalo",
      bookingCode: ($("hold-field-code") && $("hold-field-code").value.trim()) || "",
      roomIds,
      checkin,
      checkout,
      guestsPerRoom: Number($("hold-field-guests") && $("hold-field-guests").value) || 2,
      totalAmount: parseVND($("hold-field-total") ? $("hold-field-total").value : 0),
      depositDeadline: ($("hold-field-deadline") && $("hold-field-deadline").value) || "",
      note: ($("hold-field-note") && $("hold-field-note").value.trim()) || "",
      status: "waiting"
    };

    ui.busy = true;
    const submitBtn = $("btn-holds-save");
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "Đang lưu...";
    }
    try {
      const res = await store.saveDepositHold(payload);
      if (!res || !res.ok) {
        showAlert((res && res.error) || "Không thể lưu đoàn chờ cọc.");
        return;
      }
      const wasEdit = Boolean(ui.editingHoldId);
      ui.editingHoldId = null;
      ui.reassignMode = false;
      ui.view = "board";
      // If current cell context still matches saved hold, stay on cell tab; otherwise switch to all waiting
      if (ui.cellContext && (!roomIds.includes(ui.cellContext.roomId) || !(checkin <= ui.cellContext.dateISO && ui.cellContext.dateISO < checkout))) {
        ui.tab = "waiting";
      }
      if (!wasEdit && root.PMSNotifications && typeof root.PMSNotifications.notifyManagersNewBooking === "function") {
        root.PMSNotifications.notifyManagersNewBooking({
          eventType: "deposit_hold_created",
          refType: "hold",
          refId: (res.hold && res.hold.id) || "",
          customTitle: `⏳ Chờ đặt cọc mới: ${groupName}`,
          guestName: groupName,
          roomSummary: `${roomIds.map((r) => `P.${r}`).join(", ")} (${roomIds.length} phòng)`,
          channelKey: payload.channelKey || "zalo",
          channelLabel: payload.sourceName || "Chờ cọc",
          sourceName: payload.sourceName || "Chờ cọc",
          checkin,
          checkout,
          totalAmount: payload.totalAmount
        });
      }
      notifyToast(
        wasEdit
          ? `Đã cập nhật đoàn chờ cọc "${groupName}" (${roomIds.length} phòng).`
          : `Đã lưu đoàn chờ cọc "${groupName}" (${roomIds.length} phòng) vào ô phòng trống.`,
        "success"
      );
      updateGlobalBadges();
      renderModal();
    } finally {
      ui.busy = false;
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Lưu đoàn chờ cọc";
      }
    }
  }

  async function handlePromoteHold(holdId) {
    if (ui.busy) return;
    const store = getStore();
    if (!store || typeof store.promoteDepositHold !== "function") return;
    const target = getHolds().find((h) => h.id === holdId);
    if (!target) return;

    ui.busy = true;
    showAlert("");
    renderBoard();
    try {
      const res = await store.promoteDepositHold(holdId);
      if (!res || !res.ok) {
        showAlert((res && res.error) || "Không thể chốt cọc thành phòng.");
        renderBoard();
        return;
      }
      const created = Array.isArray(res.createdBookings) ? res.createdBookings : [];
      const roomLabel = target.roomIds.map((r) => `P.${r}`).join(", ");
      const remainingConflicts = getEvaluatedHolds().filter((e) => e.hold.status === "waiting" && e.hasConflict).length;

      updateGlobalBadges();
      const suffix = remainingConflicts > 0
        ? ` (${remainingConflicts} đoàn chờ khác bị trùng phòng đã được gắn cảnh báo)`
        : "";
      notifyToast(`✓ Đã chốt "${target.groupName}" thành phòng chính thức (${roomLabel})${suffix}.`, "success");

      // If there are competing holds that just became conflicted, switch to conflict tab OR close if none!
      if (remainingConflicts > 0) {
        ui.tab = "conflict";
        showAlert(`✓ Đã chốt "${target.groupName}" (${roomLabel}) lên lịch phòng! Các đoàn bên dưới đang bị trùng phòng — hãy gọi khách hoặc bấm "Đổi sang phòng trống khác".`, "success");
        renderModal();
      } else {
        closeModal();
        // If user wants to enter deposit immediately, bookings are visible right on calendar
        if (created.length > 0 && root.PMSAppBridge && typeof root.PMSAppBridge.renderAll === "function") {
          root.PMSAppBridge.renderAll();
        }
      }
    } finally {
      ui.busy = false;
      if (ui.isOpen && ui.view === "board") renderBoard();
    }
  }

  async function handleDeleteHold(holdId) {
    if (ui.busy) return;
    const store = getStore();
    if (!store || typeof store.deleteDepositHold !== "function") return;
    const target = getHolds().find((h) => h.id === holdId);
    if (!target) return;
    if (!root.confirm(`Hủy và xóa đoàn chờ cọc "${target.groupName}" (${target.roomIds.map((r) => `P.${r}`).join(", ")})?`)) {
      return;
    }
    ui.busy = true;
    showAlert("");
    try {
      const res = await store.deleteDepositHold(holdId);
      if (!res || !res.ok) {
        showAlert((res && res.error) || "Không thể hủy đoàn chờ cọc.");
        return;
      }
      notifyToast(`Đã hủy chờ cọc đoàn "${target.groupName}".`, "info");
      updateGlobalBadges();
      renderModal();
    } finally {
      ui.busy = false;
    }
  }

  function bindEvents() {
    const modal = $("deposit-holds-modal");
    if (!modal || modal.dataset.holdsBound === "1") return;
    modal.dataset.holdsBound = "1";

    const closeBtn = $("btn-close-holds");
    if (closeBtn) closeBtn.addEventListener("click", closeModal);
    modal.addEventListener("click", (e) => {
      if (e.target === modal) closeModal();
    });

    const tabMap = [
      ["holds-tab-cell", "cell"],
      ["holds-tab-waiting", "waiting"],
      ["holds-tab-conflict", "conflict"],
      ["holds-tab-promoted", "promoted"]
    ];
    for (const [id, tab] of tabMap) {
      const el = $(id);
      if (el) {
        el.addEventListener("click", () => {
          ui.tab = tab;
          showAlert("");
          renderModal();
        });
      }
    }

    const addNewBtn = $("btn-holds-add-new");
    if (addNewBtn) {
      addNewBtn.addEventListener("click", () => {
        openCreateForm(ui.cellContext ? { roomId: ui.cellContext.roomId, checkin: ui.cellContext.dateISO } : {});
      });
    }

    const bookDirectBtn = $("btn-holds-book-direct");
    if (bookDirectBtn) {
      bookDirectBtn.addEventListener("click", () => {
        const ctx = ui.cellContext;
        closeModal();
        if (ctx && root.PMSAppBridge && typeof root.PMSAppBridge.openBookingModal === "function") {
          root.PMSAppBridge.openBookingModal({ roomId: ctx.roomId, checkin: ctx.dateISO });
        }
      });
    }

    const backBtn = $("btn-holds-back");
    if (backBtn) {
      backBtn.addEventListener("click", () => {
        ui.view = "board";
        ui.editingHoldId = null;
        ui.reassignMode = false;
        showAlert("");
        renderModal();
      });
    }

    const form = $("holds-form");
    if (form) form.addEventListener("submit", handleFormSubmit);

    // Date & total changes refresh the visual 26-room picker live
    const ciEl = $("hold-field-checkin");
    const coEl = $("hold-field-checkout");
    const totalEl = $("hold-field-total");
    if (ciEl) {
      ciEl.addEventListener("change", () => {
        if (coEl && ciEl.value && (!coEl.value || coEl.value <= ciEl.value)) {
          coEl.value = addDaysISO(ciEl.value, 1);
        }
        renderRoomPicker();
      });
    }
    if (coEl) coEl.addEventListener("change", renderRoomPicker);
    if (totalEl) {
      totalEl.addEventListener("input", () => {
        const raw = parseVND(totalEl.value);
        totalEl.value = raw > 0 ? formatNumberInput(raw) : "";
        renderRoomPicker();
      });
    }

    // Room picker toggle delegation
    const picker = $("holds-room-picker");
    if (picker) {
      picker.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-pick-room]");
        if (!btn || btn.disabled) return;
        const rid = btn.dataset.pickRoom;
        if (ui.selectedRoomIds.has(rid)) ui.selectedRoomIds.delete(rid);
        else ui.selectedRoomIds.add(rid);
        renderRoomPicker();
      });
    }

    // Board card actions delegation
    const listEl = $("holds-list-container");
    if (listEl) {
      listEl.addEventListener("click", (e) => {
        const promoteBtn = e.target.closest("[data-hold-promote]");
        if (promoteBtn) {
          handlePromoteHold(promoteBtn.dataset.holdPromote);
          return;
        }
        const reassignBtn = e.target.closest("[data-hold-reassign]");
        if (reassignBtn) {
          openEditForm(reassignBtn.dataset.holdReassign, { reassign: true });
          return;
        }
        const editBtn = e.target.closest("[data-hold-edit]");
        if (editBtn) {
          openEditForm(editBtn.dataset.holdEdit, { reassign: false });
          return;
        }
        const delBtn = e.target.closest("[data-hold-delete]");
        if (delBtn) {
          handleDeleteHold(delBtn.dataset.holdDelete);
          return;
        }
        const openBkBtn = e.target.closest("[data-hold-open-booking]");
        if (openBkBtn) {
          const bkId = openBkBtn.dataset.holdOpenBooking;
          closeModal();
          if (root.PMSAppBridge && typeof root.PMSAppBridge.openBookingModal === "function") {
            root.PMSAppBridge.openBookingModal({ bookingId: bkId });
          }
        }
      });
    }

    // Topbar button (PC)
    const pcBtn = $("btn-open-holds");
    if (pcBtn) {
      pcBtn.addEventListener("click", () => {
        const hasConflicts = getEvaluatedHolds().some((e) => e.hold.status === "waiting" && e.hasConflict);
        openAll(hasConflicts ? "conflict" : "waiting");
      });
    }

    // Store reactivity: refresh live badges & open board whenever bookings or holds sync
    const store = getStore();
    if (store && typeof store.subscribe === "function") {
      store.subscribe(() => {
        updateGlobalBadges();
        if (ui.isOpen && ui.view === "board") {
          renderModal();
        } else if (ui.isOpen && ui.view === "form") {
          renderRoomPicker();
        }
      });
      if (typeof store.registerBusyCheck === "function") {
        store.registerBusyCheck(() => ui.isOpen && ui.view === "form");
      }
    }

    updateGlobalBadges();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindEvents);
  } else {
    bindEvents();
  }

  root.PMSDepositHoldsUI = {
    openAll,
    openForCell,
    openCreateForm,
    openEditForm,
    closeModal,
    updateGlobalBadges,
    isOpen: () => ui.isOpen
  };
})(typeof window !== "undefined" ? window : globalThis);
