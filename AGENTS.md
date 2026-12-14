# AGENTS.md — Quy chuẩn Kỹ thuật & Chống Tái Diễn Lỗi (Dongvan Ville du H'mong Hotel PMS)

Tài liệu này định nghĩa các bất biến nghiệp vụ (invariants), kiến trúc bắt buộc, cổng kiểm thử và quy trình phát hành cho hệ thống quản lý đặt phòng thủ công của **Dongvan Ville du H'mong Hotel**. Mọi thay đổi mã nguồn từ con người hoặc AI agent bắt buộc phải tuân thủ nghiêm ngặt các quy tắc dưới đây.

---

## 1. Bất Biến Nghiệp Vụ Khách Sạn (KHÔNG ĐƯỢC PHÁ VỠ)

- **Tổng quy mô cố định:** **26 phòng khách** trên 4 tầng ngủ + **1 phòng Dorm nội bộ (`DORM`)** có **4 giường tầng = 8 chỗ ngủ** (cho hướng dẫn viên & lái xe) + **Tầng 5 Buffet sáng**.
  - **Tầng 1:** `101, 107` (Double, View thung lũng), `102, 104, 106` (Twins, View núi), `DORM` (Dorm nội bộ, 8 slot).
  - **Tầng 2:** `201, 205` (Family, View thung lũng), `202, 206` (Twins, View núi), `203` (Twins, View thung lũng), `204` (Triple, View núi), `207` (Double, View thung lũng).
  - **Tầng 3:** `301, 305` (Family, View thung lũng), `302, 306` (Double, View núi), `303` (Twins, View thung lũng), `304` (Triple, View núi), `307` (Double, View thung lũng).
  - **Tầng 4:** `401, 405, 407` (Double, View thung lũng), `402, 406` (Twins, View núi), `403` (Twins, View thung lũng), `404` (Family, View núi).
- **Ghép giường (`mergeBed`):** Chỉ áp dụng cho phòng hạng `Twins`. Huy hiệu chữ `G` phải giữ màu đỏ nổi bật (`#dc2626`). Mọi bản ghi nhập tay hoặc import có `mergeBed = true` trên phòng không phải `Twins` phải tự động bị chuẩn hóa về `false`.
- **Phòng Dorm nội bộ (`DORM`):** Quản lý theo **8 slot giường độc lập** (Slot 1–8). Tuyệt đối không được ghi đè ngầm Slot 1 khi hết chỗ; mọi xung đột slot phải bị từ chối rõ ràng.

---

## 2. Kiến Trúc & Ranh Giới Module

| File | Trách nhiệm | Quy tắc bắt buộc |
|---|---|---|
| `pms-core.js` | Domain Engine (UMD: Browser + Node.js) | Single source of truth cho danh mục phòng, ngày hợp lệ, thanh toán, chống trùng phòng/slot, bảo mật XSS/CSV/Prototype Pollution, lưu trữ atomic, khóa lạc quan (`revision`), idempotency, rollback backup & audit log. |
| `app.js` | UI Controller & Event Delegation | Không được tự nhân bản logic tính toán ngày/tiền/xung đột; mọi ghi dữ liệu phải đi qua `PMSCore.createBookingStore()`. Dùng event delegation thay vì gắn hàng nghìn listener trên từng ô bảng. |
| `index.html` & `styles.css` | Giao diện offline desktop | Tải `pms-core.js` trước `app.js`. Mọi ID mà `app.js` tham chiếu phải tồn tại trong `index.html`. |
| `scripts/check.js` | Static Analysis | Kiểm tra cú pháp JS, quét mẫu nguy hiểm (`eval`, `new Function`, `document.write`), đối chiếu 100% DOM ID, kiểm tra `logo.jpg` và kiểm toán dữ liệu mẫu. |
| `tests/pms-core.test.js` | Automated Regression Tests | Chạy bằng `node --test` (zero external dependencies). Bắt buộc thêm regression test cho mọi bug mới phát hiện. |

---

## 3. Quy Tắc An Toàn Bắt Buộc Khi Sửa Code

1. **Chống Overbooking & Race Condition:**
   - Mọi thao tác tạo/sửa/xóa đều phải đọc lại trạng thái mới nhất từ storage trước khi ghi (`re-read-before-write`).
   - Khi sửa đơn hiện có, bắt buộc truyền `expectedRevision` để phát hiện xung đột sửa đồng thời giữa nhiều tab (`CONFLICT_STALE_EDIT`).
   - Khi tạo đơn mới, bắt buộc dùng `idempotencyKey` + khóa `isSubmitting` ở UI để chặn double-click tạo trùng đơn.
2. **Toàn Vẹn Thanh Toán & Doanh Thu:**
   - Luôn kiểm tra `validatePaymentAmounts()`: cấm `paidAmount > totalAmount`, cấm `totalAmount === 0 && paidAmount > 0`, cấm số âm hoặc `NaN`.
   - Doanh thu tháng hạch toán theo **tháng check-in** (`computeMonthlyFinancials`) để không tính trùng đơn vắt ngang 2 tháng.
3. **Toàn Vẹn Ngày Tháng & Vận Hành 24/7:**
   - Mọi chuỗi ngày phải qua `isValidISODate()` (chặn ngày sai lịch như `2026-02-30`), yêu cầu `checkOut > checkIn`, giới hạn `MAX_NIGHTS = 365`.
   - Không lưu cố định `today` một lần lúc tải trang; luôn duy trì bộ theo dõi chuyển ngày lúc 00:00.
4. **An Toàn Dữ Liệu & Bảo Mật:**
   - Không bao giờ nuốt lỗi `localStorage.setItem` trong `catch {}` rỗng.
   - Trước mọi thao tác ghi/khôi phục JSON, phải lưu bản sao dự phòng rollback (`ks_manual_bookings_rollback_v1`).
   - Mọi dữ liệu hiển thị qua `innerHTML` phải đi qua `escapeHtml()`.
   - Mọi ô xuất CSV phải đi qua `sanitizeCsvCell()` để chống CSV Formula Injection (`=`, `+`, `-`, `@`).
   - Mọi JSON import phải đi qua `validateAndSanitizeImport()` (lọc `__proto__`/`constructor`/`prototype`, chặn xung đột và từ chối file hỏng mà không làm mất dữ liệu hiện tại).

---

## 4. Cổng Kiểm Thử Bắt Buộc (Verification Gate)

Trước **mọi commit, PR hoặc bản phát hành**, bắt buộc chạy và đạt 100% PASS:

```bash
npm run verify
```

Lệnh này thực thi lần lượt:
1. `npm run check` (`node scripts/check.js`): kiểm tra cú pháp, quét bảo mật tĩnh, đối chiếu DOM ID, kiểm tra tài nguyên và kiểm toán dữ liệu mẫu.
2. `npm test` (`node --test tests/*.test.js`): chạy toàn bộ bộ test hồi quy (overbooking, đồng thời nhiều tab, idempotency, thanh toán, ngày sai lịch, bảo mật, phục hồi storage hỏng, hiệu năng 1.000 đơn).

Git pre-commit hook (`.git/hooks/pre-commit`) và GitHub Actions (`.github/workflows/ci.yml`) đã được cấu hình để tự động chặn commit/PR nếu `npm run verify` thất bại.

---

## 5. Checklist Phát Hành & Quy Trình Khôi Phục (Rollback)

### Trước khi phát hành bản cập nhật cho lễ tân
- [ ] `npm run verify` đạt 100% PASS (0 lỗi, 0 cảnh báo bất thường).
- [ ] Lễ tân đã bấm **Sao lưu JSON** lưu bản backup dữ liệu thực tế ra máy trước khi nạp bản mới.
- [ ] Kiểm tra mục **Kiểm tra sức khỏe dữ liệu (Health Check)** trong báo cáo ngày đạt trạng thái **An toàn (0 lỗi)**.

### Khi có sự cố sau thao tác nhầm hoặc cập nhật lỗi
1. **Hoàn tác thao tác gần nhất trên giao diện:** Mở **Báo cáo ngày** → bấm **Hoàn tác thay đổi gần nhất** (khôi phục từ `ks_manual_bookings_rollback_v1`).
2. **Khôi phục từ file JSON:** Bấm **Khôi phục JSON** và chọn file backup gần nhất (hệ thống tự động thẩm định toàn vẹn trước khi ghi đè).
3. **Hoàn tác mã nguồn về baseline Git:**
   ```bash
   git log --oneline -n 5
   git revert <commit-hash>
   ```

---

## 6. Lộ Trình Nâng Cấp Khi Mở Rộng Nhiều Máy Lễ Tân

Hiện tại ứng dụng chạy **offline-first trên 1 trình duyệt (`localStorage`)**. Nếu khách sạn mở rộng sang **nhiều máy lễ tân / điện thoại dùng đồng thời** hoặc kết nối **OTA tự động (Booking.com / Agoda / Airbnb)**, cần bổ sung:
1. Backend API + Cơ sở dữ liệu quan hệ (PostgreSQL) với `EXCLUDE USING gist` / unique constraint trên `(room_id, daterange(check_in, check_out))` để chống overbooking cấp database.
2. Xác thực & phân quyền (Auth + RBAC: Lễ tân / Kế toán / Quản lý) kèm giới hạn tốc độ đăng nhập (rate limiting).
3. Bảng `payment_transactions` độc lập với khóa `idempotency_key` và xác thực chữ ký webhook.
4. Dịch vụ đồng bộ OTA (iCal/Channel Manager) kèm hàng đợi retry idempotent và đối soát định kỳ.
5. Tự động sao lưu cơ sở dữ liệu hàng ngày lên cloud kèm kiểm thử khôi phục định kỳ.
