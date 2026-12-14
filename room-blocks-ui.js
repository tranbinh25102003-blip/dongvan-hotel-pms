/* ==========================================================================
   Dongvan Ville du H'mong Hotel PMS — Room Blocks / Stop-Sell Lock UI
   (room-blocks-ui.js)
   - Allows managers & reception to lock / hold unsold rooms for any date range
   - Locked rooms appear clearly on the Calendar (PC & Mobile) and are
     AUTOMATICALLY excluded from Public Website live availability & bookings!
   ========================================================================== */

(function initRoomBlocksUI(root) {
  "use strict";

  const Core = root.PMSCore;
  if (!Core) return;

  const $ = (id) => document.getElementById(id);
  const REGULAR_ROOMS = Core.ROOMS.filter((r) => !r.isDorm);

  const state = {
    open: false,
    selectedRooms: new Set(),
    editingId: null,
    filter: "active", // "active" | "all"
    saving: false
  };

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(msg, type = "info") {
    if (root.PMSAppBridge && typeof root.PMSAppBridge.showToast === "function") {
      root.PMSAppBridge.showToast(msg, type);
    }
  }

  function getStore() {
    return root.pmsClient || null;
  }

  function getBlocks() {
    const st = getStore();
    if (!st || typeof st.getRoomBlocks !== "function") return [];
    return st.getRoomBlocks() || [];
  }

  function getActiveBlocks() {
    const today = Core.getTodayISO();
    return getBlocks().filter((b) => b && b.status === "active" && b.endDate > today);
  }

  function updateBadge() {
    const active = getActiveBlocks();
    const pill = $("blocks-count-pill");
    const mPill = $("m-blocks-count-pill");
    if (pill) {
      pill.textContent = String(active.length);
      pill.style.display = active.length > 0 ? "inline-flex" : "none";
    }
    if (mPill) {
      mPill.textContent = String(active.length);
      mPill.style.display = active.length > 0 ? "inline-flex" : "none";
    }
  }

  function renderRoomPicker() {
    const container = $("rb-room-picker");
    if (!container) return;
    const floors = [1, 2, 3, 4];
    container.innerHTML = floors.map((fl) => {
      const flRooms = REGULAR_ROOMS.filter((r) => r.floor === fl);
      return `
        <div class="rb-floor-row">
          <div class="rb-floor-head">
            <span>Tầng ${fl}</span>
            <button type="button" class="rb-mini-btn" data-rb-floor="${fl}">Chọn tầng ${fl}</button>
          </div>
          <div class="rb-room-chips">
            ${flRooms.map((r) => {
              const sel = state.selectedRooms.has(r.id);
              return `<button type="button" class="rb-room-chip ${sel ? "is-selected" : ""}" data-rb-room="${escapeHtml(r.id)}" title="${escapeHtml(r.type)} • ${escapeHtml(r.view)}">P.${escapeHtml(r.id)}<small>${escapeHtml(r.type.slice(0, 3))}</small></button>`;
            }).join("")}
          </div>
        </div>
      `;
    }).join("");
    const countEl = $("rb-selected-count");
    if (countEl) countEl.textContent = `Đã chọn ${state.selectedRooms.size} / ${REGULAR_ROOMS.length} phòng`;
  }

  function renderBlocksList() {
    const listEl = $("rb-blocks-list");
    if (!listEl) return;
    const today = Core.getTodayISO();
    const all = getBlocks();
    const shown = all.filter((b) => {
      if (state.filter === "active") return b.status === "active" && b.endDate > today;
      return true;
    });

    document.querySelectorAll("[data-rb-filter]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-rb-filter") === state.filter);
    });

    if (!shown.length) {
      listEl.innerHTML = `<div class="rb-empty">Chưa có phòng nào đang khóa bán trong mục này. Mọi phòng trống chưa được đặt sẽ mở bán bình thường trên Website.</div>`;
      return;
    }

    const store = getStore();
    const canWrite = store && typeof store.can === "function" ? store.can("bookings:write") : true;

    listEl.innerHTML = shown.map((b) => {
      const isActive = b.status === "active" && b.endDate > today;
      const nights = Math.max(1, Core.diffNights(b.startDate, b.endDate));
      const roomsStr = (b.roomIds || []).map((r) => `P.${escapeHtml(r)}`).join(", ");
      return `
        <div class="rb-card ${isActive ? "is-active" : "is-ended"}">
          <div class="rb-card-top">
            <span class="rb-status-pill ${isActive ? "active" : "ended"}">${isActive ? "🔒 Đang khóa (Ẩn khỏi Website)" : "🔓 Đã mở bán / Hết hạn"}</span>
            <span class="rb-dates">${Core.formatDateVN(b.startDate)} → ${Core.formatDateVN(b.endDate)} (${nights} đêm)</span>
          </div>
          <div class="rb-card-rooms">${roomsStr} <span class="rb-room-cnt">(${b.roomIds.length} phòng)</span></div>
          <div class="rb-card-reason">Lý do: <strong>${escapeHtml(b.reason)}</strong>${b.createdBy ? ` • Bởi ${escapeHtml(b.createdBy)}` : ""}</div>
          ${canWrite ? `
            <div class="rb-card-actions">
              <button type="button" class="btn btn-sm" data-rb-edit="${escapeHtml(b.id)}">✏️ Sửa</button>
              <button type="button" class="btn btn-sm btn-success" data-rb-release="${escapeHtml(b.id)}">🔓 Mở bán lại</button>
            </div>
          ` : ""}
        </div>
      `;
    }).join("");
  }

  function openModal(opts = {}) {
    const modal = $("room-blocks-modal");
    if (!modal) return;
    state.open = true;
    state.editingId = opts.editId || null;
    state.selectedRooms.clear();

    const today = Core.getTodayISO();
    const tomorrow = Core.addDaysISO(today, 1);

    if (opts.editId) {
      const target = getBlocks().find((b) => b.id === opts.editId);
      if (target) {
        (target.roomIds || []).forEach((r) => state.selectedRooms.add(r));
        if ($("rb-start-date")) $("rb-start-date").value = target.startDate;
        if ($("rb-end-date")) $("rb-end-date").value = target.endDate;
        if ($("rb-reason")) $("rb-reason").value = target.reason || "";
      }
    } else {
      if (opts.roomId && REGULAR_ROOMS.some((r) => r.id === opts.roomId)) {
        state.selectedRooms.add(opts.roomId);
      }
      const startIso = opts.startDate && Core.isValidISODate(opts.startDate) ? opts.startDate : today;
      const endIso = opts.endDate && Core.isValidISODate(opts.endDate) && opts.endDate > startIso
        ? opts.endDate
        : Core.addDaysISO(startIso, 1);
      if ($("rb-start-date")) $("rb-start-date").value = startIso;
      if ($("rb-end-date")) $("rb-end-date").value = endIso;
      if ($("rb-reason")) $("rb-reason").value = opts.reason || "Chưa mở bán";
    }

    const submitBtn = $("btn-rb-save");
    if (submitBtn) {
      submitBtn.textContent = state.editingId ? "💾 Lưu thay đổi khóa phòng" : "🔒 Khóa phòng (Ẩn khỏi Website)";
    }

    renderRoomPicker();
    renderBlocksList();
    modal.classList.add("open");
  }

  function closeModal() {
    const modal = $("room-blocks-modal");
    if (modal) modal.classList.remove("open");
    state.open = false;
    state.editingId = null;
  }

  async function handleSave(e) {
    if (e) e.preventDefault();
    if (state.saving) return;
    const store = getStore();
    if (!store || typeof store.saveRoomBlock !== "function") {
      showToast("Hệ thống chưa sẵn sàng lưu khóa phòng.", "error");
      return;
    }
    const roomIds = [...state.selectedRooms];
    const startDate = ($("rb-start-date") && $("rb-start-date").value) || "";
    const endDate = ($("rb-end-date") && $("rb-end-date").value) || "";
    const reason = (($("rb-reason") && $("rb-reason").value) || "").trim() || "Chưa mở bán";

    if (!roomIds.length) {
      showToast("Vui lòng chọn ít nhất 1 phòng cần khóa.", "error");
      return;
    }
    if (!startDate || !endDate || endDate <= startDate) {
      showToast("Ngày mở bán lại phải sau ngày bắt đầu khóa ít nhất 1 đêm.", "error");
      return;
    }

    state.saving = true;
    const btn = $("btn-rb-save");
    if (btn) btn.disabled = true;
    try {
      const res = await store.saveRoomBlock({
        id: state.editingId || undefined,
        roomIds,
        startDate,
        endDate,
        reason,
        status: "active"
      });
      if (!res || !res.ok) {
        showToast((res && res.error) || "Không thể khóa phòng.", "error");
        return;
      }
      state.editingId = null;
      state.selectedRooms.clear();
      if (btn) btn.textContent = "🔒 Khóa phòng (Ẩn khỏi Website)";
      renderRoomPicker();
      renderBlocksList();
      updateBadge();
      if (root.PMSAppBridge && typeof root.PMSAppBridge.refreshCalendar === "function") {
        root.PMSAppBridge.refreshCalendar();
      }
      showToast(`🔒 Đã khóa ${roomIds.length} phòng (${Core.formatDateVN(startDate)} → ${Core.formatDateVN(endDate)}) — Website tự động ẩn khỏi phòng trống!`, "success");
    } finally {
      state.saving = false;
      if (btn) btn.disabled = false;
    }
  }

  async function handleRelease(blockId) {
    const store = getStore();
    if (!store || typeof store.deleteRoomBlock !== "function") return;
    const res = await store.deleteRoomBlock(blockId);
    if (!res || !res.ok) {
      showToast((res && res.error) || "Không thể mở bán lại phòng.", "error");
      return;
    }
    renderBlocksList();
    updateBadge();
    if (root.PMSAppBridge && typeof root.PMSAppBridge.refreshCalendar === "function") {
      root.PMSAppBridge.refreshCalendar();
    }
    showToast("🔓 Đã mở bán lại phòng — Website sẽ hiển thị lại phòng trống ngay!", "success");
  }

  function bindEvents() {
    document.addEventListener("click", (e) => {
      if (e.target.closest("#btn-open-room-blocks") || e.target.closest("#m-btn-open-room-blocks")) {
        openModal();
        return;
      }
      if (e.target.closest("#btn-close-room-blocks") || e.target === $("room-blocks-modal")) {
        closeModal();
        return;
      }
      const roomBtn = e.target.closest("[data-rb-room]");
      if (roomBtn) {
        const rid = roomBtn.getAttribute("data-rb-room");
        if (state.selectedRooms.has(rid)) state.selectedRooms.delete(rid);
        else state.selectedRooms.add(rid);
        renderRoomPicker();
        return;
      }
      const flBtn = e.target.closest("[data-rb-floor]");
      if (flBtn) {
        const fl = Number(flBtn.getAttribute("data-rb-floor"));
        const flIds = REGULAR_ROOMS.filter((r) => r.floor === fl).map((r) => r.id);
        const allSelected = flIds.every((id) => state.selectedRooms.has(id));
        flIds.forEach((id) => {
          if (allSelected) state.selectedRooms.delete(id);
          else state.selectedRooms.add(id);
        });
        renderRoomPicker();
        return;
      }
      if (e.target.closest("#btn-rb-select-all")) {
        REGULAR_ROOMS.forEach((r) => state.selectedRooms.add(r.id));
        renderRoomPicker();
        return;
      }
      if (e.target.closest("#btn-rb-clear-all")) {
        state.selectedRooms.clear();
        renderRoomPicker();
        return;
      }
      const reasonChip = e.target.closest("[data-rb-reason-preset]");
      if (reasonChip) {
        if ($("rb-reason")) $("rb-reason").value = reasonChip.getAttribute("data-rb-reason-preset") || "";
        return;
      }
      const filterBtn = e.target.closest("[data-rb-filter]");
      if (filterBtn) {
        state.filter = filterBtn.getAttribute("data-rb-filter") || "active";
        renderBlocksList();
        return;
      }
      const editBtn = e.target.closest("[data-rb-edit]");
      if (editBtn) {
        openModal({ editId: editBtn.getAttribute("data-rb-edit") });
        return;
      }
      const relBtn = e.target.closest("[data-rb-release]");
      if (relBtn) {
        handleRelease(relBtn.getAttribute("data-rb-release"));
        return;
      }
    });

    document.addEventListener("submit", (e) => {
      if (e.target && e.target.id === "rb-form") {
        handleSave(e);
      }
    });
  }

  function start() {
    bindEvents();
    const attach = () => {
      const store = getStore();
      if (!store) {
        setTimeout(attach, 250);
        return;
      }
      updateBadge();
      if (typeof store.subscribe === "function") {
        store.subscribe(() => {
          updateBadge();
          if (state.open) renderBlocksList();
        });
      }
    };
    attach();
  }

  root.PMSRoomBlocksUI = {
    openModal,
    closeModal,
    updateBadge,
    getActiveBlocks
  };

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
    else start();
  }
})(typeof window !== "undefined" ? window : globalThis);
