# BÁO CÁO TỔNG HỢP PHIÊN BẢN v1.1.0 & TÀI LIỆU PHỐI HỢP CÙNG CODEX

> **Dự án:** Hệ thống Quản lý Đặt phòng Thủ công — **Dongvan Ville du H'mong Hotel**
> **Phiên bản:** `1.1.0` (Offline-first PMS + Transactional Core + Regression Test Suite)
> **Git Commit hiện tại:** `ce428d2` (Baseline trước kiểm toán: `d616541`)
> **Thư mục mã nguồn chính:** `/home/antigravity/hotel-manager`
> **Mục đích tài liệu:** Cung cấp bức tranh kỹ thuật, nghiệp vụ, kiến trúc, API nội bộ, tiêu chuẩn kiểm thử và backlog ưu tiên để phối hợp song song hiệu quả với **Codex** mà không làm sai lệch nghiệp vụ hay phá vỡ cơ chế an toàn dữ liệu.

---

## 1. Bất Biến Nghiệp Vụ Khách Sạn (Domain Invariants)

Mọi tính năng mới hoặc tối ưu từ Codex **bắt buộc giữ nguyên** cấu hình vật lý và quy tắc nghiệp vụ đã được chủ khách sạn xác nhận:

- **Quy mô chuẩn:** **26 phòng khách** (4 tầng ngủ) + **1 phòng Dorm nội bộ (`DORM`, 4 giường tầng = 8 chỗ ngủ cho HDV & lái xe)** + **Tầng 5 Buffet sáng**.

| Tầng | Mã phòng | Hạng phòng | Hướng nhìn (View) | Đặc tính bắt buộc |
|---|---|---|---|---|
| **Tầng 1** | `101`, `107` | Double (1 giường đôi) | View thung lũng | `mergeBed` luôn `false` |
| **Tầng 1** | `102`, `104`, `106` | Twins (2 giường đơn) | View núi | Hỗ trợ **Ghép giường** (`G` đỏ `#dc2626`) |
| **Tầng 1** | `DORM` | Dorm nội bộ | Nội bộ | **8 slot giường độc lập (Slot 1–8)**, modal & bảng chọn slot riêng |
| **Tầng 2** | `201`, `205` | Family (1 đôi + 1 đơn) | View thung lũng | `mergeBed` luôn `false` |
| **Tầng 2** | `202`, `206` | Twins (2 giường đơn) | View núi | Hỗ trợ **Ghép giường** (`G` đỏ) |
| **Tầng 2** | `203` | Twins (2 giường đơn) | View thung lũng | Hỗ trợ **Ghép giường** (`G` đỏ) |
| **Tầng 2** | `204` | Triple (3 giường đơn) | View núi | `mergeBed` luôn `false` |
| **Tầng 2** | `207` | Double (1 giường đôi) | View thung lũng | `mergeBed` luôn `false` |
| **Tầng 3** | `301`, `305` | Family (1 đôi + 1 đơn) | View thung lũng | `mergeBed` luôn `false` |
| **Tầng 3** | `302`, `306` | Double (1 giường đôi) | View núi | `mergeBed` luôn `false` |
| **Tầng 3** | `303` | Twins (2 giường đơn) | View thung lũng | Hỗ trợ **Ghép giường** (`G` đỏ) |
| **Tầng 3** | `304` | Triple (3 giường đơn) | View núi | `mergeBed` luôn `false` |
| **Tầng 3** | `307` | Double (1 giường đôi) | View thung lũng | `mergeBed` luôn `false` |
| **Tầng 4** | `401`, `405`, `407` | Double (1 giường đôi) | View thung lũng | `mergeBed` luôn `false` |
| **Tầng 4** | `402`, `406` | Twins (2 giường đơn) | View núi | Hỗ trợ **Ghép giường** (`G` đỏ) |
| **Tầng 4** | `403` | Twins (2 giường đơn) | View thung lũng | Hỗ trợ **Ghép giường** (`G` đỏ) |
| **Tầng 4** | `404` | Family (1 đôi + 1 đơn) | View núi | `mergeBed` luôn `false` |

### Quy tắc UI & Nghiệp vụ lễ tân đã chốt với khách hàng
1. **Nhận diện lịch trống & có khách:**
   - Ô trống luôn hiển thị rõ lưới viền + nhãn `+ Trống` (hoặc `+ Trống X/8` với Dorm).
   - Ô có khách hiển thị đầy đủ nguồn đặt, tên khách, huy hiệu thanh toán (`Đã TT`, `Cọc X / Còn Y`, `Chưa TT`), badge `G` màu **đỏ nổi bật (`#dc2626`)** khi phòng Twins ghép giường, badge `+EB` khi có extra bed.
2. **Nguồn đặt phòng (7 kênh chuẩn):** `booking` (Booking.com), `agoda` (Agoda), `airbnb` (Airbnb), `walkin` (Khách lẻ), `tour` (Tour), `zalo` (Zalo), `other` (Nền tảng khác).
   - Khi chọn app mặc định (`booking`, `agoda`, `airbnb`, `walkin`, `zalo`): **ẩn** ô nhập tên nền tảng tùy chỉnh.
   - Chỉ khi chọn `other` (**Nền tảng khác**): mới hiện ô nhập ghi chú/tên nền tảng.
   - Khi chọn `tour`: hiển thị thêm trường **Tên Tour / Công ty lữ hành** (`tourName`) và **Mã đặt phòng** (`bookingCode`).
   - Tất cả các app OTA & khách lẻ đều có trường **Mã đặt phòng** (`bookingCode`) với placeholder phù hợp từng kênh.
3. **Thương hiệu & Trải nghiệm sử dụng:**
   - Logo chính thức của **Dongvan Ville du H'mong Hotel** (`logo.jpg`).
   - Nút ngày đầu trang hiển thị rõ **thứ + ngày/tháng/năm hôm nay** và tự động cuộn tới cột hôm nay.
   - Dòng thống kê cuối bảng (`tfoot`) có **nền trắng đặc + `z-index` cao**, không bị xuyên thấu nội dung phòng phía sau.

---

## 2. Bản Đồ Kiến Trúc & Cấu Trúc Mã Nguồn

Tổng cộng **4.870 dòng code/tài liệu**, **0 thư viện npm bên ngoài** (thuần HTML/CSS/Vanilla JS + Node.js 22 built-in test runner):

```mermaid
flowchart LR
    UI["index.html + styles.css"] --> CTRL["app.js (UI Controller & Event Delegation)"]
    CTRL --> CORE["pms-core.js (Domain Engine UMD)"]
    CORE --> LS[("localStorage: bookings, rollback, audit, meta")]
    CTRL --> SS[("sessionStorage: unsaved draft")]
    TEST["tests/pms-core.test.js (21 tests)"] --> CORE
    CHK["scripts/check.js (Static Analysis)"] --> UI
    CHK --> CTRL
    CHK --> CORE
```

| File | Số dòng | Vai trò & Trách nhiệm |
|---|---:|---|
| `pms-core.js` | 1.058 | **Single Source of Truth (UMD)**. Chứa toàn bộ logic lõi: danh mục phòng, kiểm tra ngày nghiêm ngặt, công thức thanh toán, chống overbooking phòng thường & slot Dorm, lọc bảo mật XSS/CSV/Prototype Pollution, store transactional có khóa lạc quan (`revision`), idempotency, rollback backup, audit log và health check. |
| `app.js` | 1.349 | **UI Controller**. Render bảng lịch tháng, modal đặt phòng thường, modal 8 slot Dorm riêng, báo cáo ngày + Health Check + Audit Log + Rollback, lọc/tìm kiếm có debounce (`110ms`), Event Delegation, đồng bộ cross-tab (`storage` event), bộ theo dõi chuyển ngày lúc 00:00, tự lưu nháp `sessionStorage`. |
| `index.html` | 436 | Cấu trúc DOM cho bản chạy desktop offline (`logo.jpg`, bảng lịch tháng, 4 modal: Booking, Dorm 8-slot, Báo cáo ngày, Xác nhận). |
| `styles.css` | 1.443 | Hệ thống giao diện lễ tân (light/clean theme, sticky header/column/footer, color badges theo kênh, responsive tablet/desktop). |
| `logo.jpg` | — | Logo chính thức của khách sạn (109 KB). |
| `scripts/check.js` | 73 | Static analysis: kiểm tra cú pháp JS, quét mẫu nguy hiểm (`eval`, `new Function`, `document.write`), kiểm tra 100% DOM ID giữa `app.js` và `index.html`, kiểm tra tài nguyên & kiểm toán seed data. |
| `tests/pms-core.test.js` | 418 | 21 automated regression tests (7 suites) chạy bằng `node --test`. |
| `package.json` | 15 | Scripts chuẩn: `npm run check`, `npm test`, `npm run verify`. |
| `.github/workflows/ci.yml` | 26 | GitHub Actions CI chạy `npm run verify` trên Node 22. |
| `.git/hooks/pre-commit` | 7 | Hook tự động chặn commit nếu `npm run verify` fail. |
| `AGENTS.md` | 93 | Quy chuẩn bất biến, quy tắc an toàn khi sửa code và quy trình rollback. |

> **Lưu ý về bản Preview độc lập:** Ngoài repo `/home/antigravity/hotel-manager`, còn có 1 file single-file HTML tự chứa (gộp CSS + base64 logo + `pms-core.js` + `app.js`) tại artifact `hotel_booking_app.html`. Khi hoàn thiện xong đợt chỉnh sửa lớn trên repo chính, cần đồng bộ lại bản standalone nếu người dùng muốn mở 1 file HTML duy nhất.

---

## 3. Data Schema, Storage Keys & API Contract (`PMSCore`)

### 3.1. Storage Keys
- `ks_manual_bookings_v1` (`PMSCore.STORAGE_KEY`): Mảng các bản ghi đặt phòng chính.
- `ks_manual_bookings_rollback_v1` (`PMSCore.BACKUP_KEY`): Bản chụp trạng thái ngay trước thao tác ghi/xóa/khôi phục gần nhất để hoàn tác 1 bước.
- `ks_manual_audit_v1` (`PMSCore.AUDIT_KEY`): Nhật ký kiểm toán (tối đa 300 sự kiện: create/update/delete/import/rollback).
- `ks_manual_meta_v1` (`PMSCore.META_KEY`): Metadata phiên bản schema và lịch sử đồng bộ.
- `ks_manual_draft_v1` (`sessionStorage` trong `app.js`): Bản nháp tự động lưu khi đang nhập đơn mới.

### 3.2. Schema chuẩn của 1 bản ghi Booking
```json
{
  "id": "bk_1763750000000_abcd",
  "roomId": "102",
  "checkin": "2026-11-21",
  "checkout": "2026-11-23",
  "channelKey": "tour",
  "sourceName": "Tour",
  "tourName": "Ha Giang Loop Express",
  "bookingCode": "HG-2026-881",
  "guestName": "Nguyễn Văn A",
  "phone": "0912345678",
  "guestCount": 2,
  "dormBeds": [],
  "totalAmount": 1600000,
  "paidAmount": 800000,
  "paymentStatus": "deposit",
  "mergeBed": true,
  "extraBed": 0,
  "notes": "Check-in muộn 20h",
  "revision": 1,
  "createdAt": "2026-11-21T12:00:00.000Z",
  "updatedAt": "2026-11-21T12:00:00.000Z"
}
```
- **Với phòng `DORM`:** `roomId = "DORM"`, `dormBeds` là mảng số nguyên không trùng trong `[1..8]` (ví dụ `[1, 2]`), `mergeBed` luôn `false`, `extraBed` luôn `0`.
- **`paymentStatus`:** Một trong 3 giá trị suy diễn nhất quán với số tiền: `"paid"` (`totalAmount > 0 && paidAmount === totalAmount`), `"deposit"` (`paidAmount > 0 && paidAmount < totalAmount`), `"unpaid"` (`paidAmount === 0`).

### 3.3. Public API của `PMSCore.createBookingStore(storageAdapter, options)`
Codex khi thêm tính năng mới **phải gọi qua store này**, không đọc/ghi trực tiếp `localStorage`:

| Method | Chức năng & Cơ chế bảo vệ |
|---|---|
| `load()` | Đọc và thẩm định dữ liệu; tự động phục hồi từ `BACKUP_KEY` nếu JSON chính bị hỏng. |
| `refreshLatest()` | Đồng bộ lại trạng thái mới nhất từ storage (dùng khi nhận `storage` event từ tab khác). |
| `getBookings()` | Trả về bản sao danh sách booking hiện tại. |
| `getAuditLogs()` | Trả về nhật ký thay đổi gần nhất. |
| `hasRollbackBackup()` | Kiểm tra có sẵn bản sao dự phòng hoàn tác hay không. |
| `saveBooking(payload, opts)` | Chấp nhận `{ expectedRevision, idempotencyKey }`. Thực hiện: đọc lại storage → kiểm tra ngày/tiền/phòng → kiểm tra idempotency → kiểm tra optimistic lock (`CONFLICT_STALE_EDIT`) → kiểm tra trùng phòng hoặc trùng slot Dorm → chụp rollback backup → ghi atomic → ghi audit log. |
| `deleteBooking(id, opts)` | Đọc lại storage → kiểm tra tồn tại & revision → chụp rollback backup → xóa & ghi audit log. |
| `restoreFromImport(rawPayload)` | Thẩm định toàn bộ file JSON bằng `validateAndSanitizeImport` (chặn prototype pollution, ngày sai, phòng sai, xung đột overbooking); nếu hợp lệ mới chụp backup và thay thế. |
| `rollbackLastChange()` | Khôi phục trạng thái ngay trước thay đổi gần nhất từ `BACKUP_KEY`. |
| `resetToSample()` | Đưa về dữ liệu mẫu chuẩn sau khi chụp backup. |
| `runHealthCheck()` | Chạy `auditBookingConsistency()` toàn hệ thống, trả về báo cáo số lỗi/cảnh báo trực tiếp lên UI. |

---

## 4. Tóm Tắt Các Nâng Cấp & 13 Lỗi Đã Sửa Trong Phiên Bản v1.1.0

- **4 lỗi P0 (Critical):** Khắc phục nuốt lỗi `localStorage` & lost update đa tab (`createBookingStore` + optimistic locking + cross-tab sync); thẩm định chặt JSON import chống hỏng dữ liệu/prototype pollution; chặn overpayment (`paid > total`) + idempotency chống double-submit + audit trail; sửa lỗi tràn chỗ Dorm ghi đè ngầm Slot 1.
- **5 lỗi P1 (High):** Chống CSV Formula Injection (`=`, `+`, `-`, `@`); theo dõi chuyển ngày tự động lúc 00:00; kiểm tra ngày lịch chặt chẽ (`2026-02-30`, năm nhuận, giới hạn 365 đêm); sửa tính trùng doanh thu đơn vắt ngang 2 tháng (hạch toán theo tháng check-in); ràng buộc `mergeBed` chỉ cho Twins & chặn biên `guestCount`/`extraBed`.
- **3 lỗi P2 (Medium):** Tự lưu/khôi phục bản nháp đơn mới qua `sessionStorage`; thay ~3.300 listener bằng Event Delegation + debounce tìm kiếm; bổ sung global error logger + Health Check + nút Hoàn tác trong Báo cáo ngày.
- **1 lỗi P3 (Low):** Tách domain engine, xây dựng bộ test hồi quy, static analyzer, Git pre-commit hook, GitHub Actions CI và `AGENTS.md`.

---

## 5. Trạng Thái Kiểm Thử Thực Tế (Đã Xác Minh)

Chạy bằng lệnh duy nhất tại `/home/antigravity/hotel-manager`:
```bash
npm run verify
```

| Hạng mục kiểm tra | Công cụ | Kết quả thực tế |
|---|---|---|
| Kiểm tra cú pháp JS & mẫu bảo mật cấm | `scripts/check.js` | **PASS** (0 lỗi cú pháp, 0 mẫu nguy hiểm) |
| Đối chiếu DOM ID (`app.js` ↔ `index.html`) | `scripts/check.js` | **PASS** (110/110 DOM ID khớp 100%) |
| Kiểm toán dữ liệu mẫu 26 phòng + 1 Dorm | `scripts/check.js` | **PASS** (0 xung đột, 0 lỗi) |
| Regression & Concurrency Test Suite | `node --test tests/pms-core.test.js` | **21/21 PASS** (7 suites, 231ms) |
| Benchmark hiệu năng 1.000 đơn đặt phòng | Suite 07 (`pms-core.test.js`) | **PASS** (36.1ms < ngưỡng 250ms) |
| Git Pre-commit Hook | `.git/hooks/pre-commit` | **PASS** (đã xác minh thực tế khi commit `ce428d2`) |

---

## 6. Giao Thức Phối Hợp Song Song Với Codex (Collaboration Protocol)

Để bạn, Antigravity và Codex làm việc song song hiệu quả mà không dẫm chân lên nhau hoặc gây hồi quy:

1. **Nguyên tắc phân tách file theo nhiệm vụ:**
   - Logic nghiệp vụ, tính toán, validation, xuất dữ liệu mới → viết trong **`pms-core.js`** + viết kèm test trong **`tests/pms-core.test.js`**.
   - Giao diện, modal mới, in ấn, responsive CSS → chỉ sửa **`index.html`**, **`styles.css`**, **`app.js`**.
   - Nếu thêm Backend (Track B) → tạo thư mục riêng **`server/`** để không phá vỡ chế độ chạy offline-first hiện có.
2. **Quy tắc bắt buộc trước mọi commit của Codex:**
   - Chạy `npm run verify` phải đạt **100% PASS**.
   - Mọi DOM ID mới gọi trong `app.js` bắt buộc phải tồn tại trong `index.html` (static checker sẽ chặn nếu thiếu).
   - Mọi dữ liệu người dùng render vào `innerHTML` bắt buộc đi qua `PMSCore.escapeHtml()`.
   - Mọi ô xuất CSV bắt buộc đi qua `PMSCore.sanitizeCsvCell()`.
   - Không phá vỡ bất kỳ bất biến nào trong `AGENTS.md` (26 phòng + 1 Dorm 8 chỗ, badge `G` đỏ `#dc2626`, quy tắc ẩn/hiện nền tảng khác).
3. **Cách chia nhánh Git an toàn khi chạy song song:**
   - Tạo nhánh tính năng riêng cho từng track (ví dụ `feat/frontdesk-ux`, `feat/print-invoice`, `feat/backend-sync`) từ commit `ce428d2` để dễ review & merge sạch.

---

## 7. Backlog Đề Xuất Cho Codex Để Hoàn Thiện App Đạt Mức Hoàn Hảo

Các hạng mục được chia thành **3 Track độc lập**, có thể giao cho Codex triển khai lần lượt hoặc song song theo ưu tiên thực tế của khách sạn:

### Track A — Hoàn thiện nghiệp vụ lễ tân & UX thực chiến (Ưu tiên cao nhất, chạy ngay offline)
1. **Báo cáo Buffet sáng Tầng 5 tự động theo ngày:**
   - Tính tổng số khách lưu trú qua đêm tại 26 phòng + số HDV/lái xe ở phòng Dorm (tách riêng 2 nhóm khách & nội bộ) + ghi chú ăn chay/trẻ em/extra bed để gửi bếp tầng 5 mỗi sáng.
2. **In phiếu xác nhận đặt phòng & phiếu thu / hóa đơn (A5 & máy in bill nhiệt 80mm):**
   - Nút `In phiếu` ngay trong modal chi tiết đơn, tự hiển thị logo khách sạn, mã đặt phòng, thông tin phòng, tổng tiền, đã cọc, còn lại và mã QR chuyển khoản VietQR (cấu hình số tài khoản khách sạn trong phần Cài đặt).
3. **Thao tác nhanh trên lịch tháng (Quick Actions):**
   - Chuyển phòng nhanh (*Move Room*) hoặc kéo dài / rút ngắn ngày ở ngay từ modal với tự động kiểm tra phòng trống thay thế.
   - Bộ lọc nhanh trên thanh công cụ: **"Còn công nợ"**, **"Check-in hôm nay"**, **"Check-out hôm nay"**, **"Phòng ghép giường (G)"**.
4. **Cài đặt giá niêm yết theo hạng phòng & tự động gợi ý tổng tiền:**
   - Cho phép quản lý nhập bảng giá mặc định theo hạng phòng (Double / Twins / Triple / Family / Extra Bed) để khi lễ tân chọn phòng + số đêm sẽ tự tính gợi ý tổng tiền (vẫn cho phép sửa tay theo giá OTA/Tour).
5. **Tối ưu Mobile/Tablet & Bổ sung E2E Test (Playwright):**
   - Kiểm thử tự động trên trình duyệt thật các luồng: đặt phòng thường, ghép giường Twins, đặt nhiều slot Dorm, lọc công nợ, xuất CSV, backup/restore JSON và hoàn tác.

### Track B — Nâng cấp vận hành nhiều máy lễ tân đồng thời (Production Multi-Device)
1. **Backend API nhẹ (Node.js/Express hoặc Fastify) + PostgreSQL (hoặc SQLite WAL cho mạng LAN nội bộ khách sạn):**
   - Ràng buộc chống overbooking cấp database (`EXCLUDE USING gist` trên PostgreSQL hoặc transaction `BEGIN IMMEDIATE` trên SQLite).
   - Đồng bộ realtime qua WebSocket/SSE giữa máy quầy lễ tân, máy quản lý và điện thoại chủ khách sạn.
2. **Xác thực & Phân quyền (Auth + RBAC):**
   - 3 vai trò: `Lễ tân` (tạo/sửa đơn, không xóa vĩnh viễn lịch sử cũ, ẩn tổng doanh thu tháng nếu cần), `Kế toán` (xem báo cáo doanh thu/công nợ, xuất Excel), `Quản lý` (toàn quyền + xem Audit Log chi tiết theo tên tài khoản).
3. **Tự động sao lưu định kỳ (Auto Backup):**
   - Sao lưu snapshot hàng ngày ra ổ đĩa/Google Drive/S3 kèm kiểm tra toàn vẹn tự động.

### Track C — Kế toán nâng cao & Tích hợp OTA (Giai đoạn mở rộng)
1. **Xuất báo cáo Excel đa sheet (`.xlsx`)** theo tháng: Sheet 1 Tổng hợp doanh thu theo kênh (Booking/Agoda/Airbnb/Tour/Khách lẻ), Sheet 2 Chi tiết công nợ chưa thu, Sheet 3 Thống kê công suất phòng & Dorm.
2. **Đồng bộ lịch iCal 2 chiều** với Booking.com / Agoda / Airbnb kèm cơ chế phát hiện xung đột kênh & đối soát hàng ngày.

---

## 8. Prompt Mẫu Gửi Trực Tiếp Cho Codex

Bạn có thể copy nguyên khối dưới đây gửi cho Codex để bắt đầu phối hợp ngay lập tức:

```text
Hãy làm việc trên repository `/home/antigravity/hotel-manager` (Dongvan Ville du H'mong Hotel PMS v1.1.0).
Trước khi viết code, hãy đọc kỹ 2 tài liệu:
1. `AGENTS.md` (toàn bộ bất biến nghiệp vụ và quy tắc an toàn bắt buộc)
2. `HANDOFF_CODEX_REPORT.md` (kiến trúc, schema, API `PMSCore` và backlog ưu tiên)

Quy tắc bắt buộc khi triển khai:
- Giữ nguyên tuyệt đối 26 phòng (4 tầng) + 1 phòng Dorm nội bộ (8 slot độc lập) + Tầng 5 Buffet sáng, badge ghép giường `G` màu đỏ `#dc2626`, và toàn bộ quy tắc lọc/hiển thị hiện tại.
- Mọi logic nghiệp vụ và lưu trữ phải đi qua `pms-core.js` (`PMSCore.createBookingStore`), không ghi trực tiếp `localStorage`.
- Viết thêm unit/regression test tương ứng trong `tests/pms-core.test.js` cho mọi tính năng mới.
- Bắt buộc chạy `npm run verify` đạt 100% PASS trước khi kết thúc.

Nhiệm vụ đợt này hãy thực hiện theo thứ tự ưu tiên trong Track A của `HANDOFF_CODEX_REPORT.md`:
[Điền các mục bạn muốn Codex làm trước, ví dụ: Mục 1 (Báo cáo Buffet sáng tầng 5) + Mục 2 (In phiếu xác nhận & VietQR) + Mục 3 (Bộ lọc công nợ & Chuyển phòng nhanh)].
```
