# HƯỚNG DẪN SỬ DỤNG PHẦN MỀM DONGVAN HOTEL PMS (DÀNH CHO NGƯỜI MỚI)

**Áp dụng cho:** Dongvan Ville du H'mong Hotel — **26 phòng ngủ (Tầng 1–4) + 1 phòng Dorm nội bộ (8 chỗ) + Tầng 5 Buffet**  
**Phiên bản:** v2.5.0 (gồm Menu 8 nhóm / 21 mục & Tính năng Chờ cọc nhiều đoàn trên ô ngày trống)

---

## MỤC LỤC NHANH

1. [Bắt đầu nhanh: Cài đặt, mở app & đăng nhập](#1-bắt-đầu-nhanh-cài-đặt-mở-app--đăng-nhập)
2. [Hiểu sơ đồ phòng & 4 vai trò phân quyền](#2-hiểu-sơ-đồ-phòng--4-vai-trò-phân-quyền)
3. [Làm quen giao diện Máy tính & Điện thoại](#3-làm-quen-giao-diện-máy-tính--điện-thoại)
4. [NHÓM 1 — LỄ TÂN (5 mục + Chờ cọc nhiều đoàn)](#4-nhóm-1--lễ-tân-5-mục--chờ-cọc-nhiều-đoàn)
   - [4.1. Lịch phòng (Đặt phòng, sửa, xóa, sao chép/dán, lọc, xuất PDF xác nhận)](#41-lịch-phòng)
   - [4.2. Chờ cọc nhiều đoàn trên ô ngày trống & Chốt cọc 1 chạm](#42-chờ-cọc-nhiều-đoàn-trên-ô-ngày-trống--chốt-cọc-1-chạm)
   - [4.3. Điều hành trong ngày (Nhận phòng, trả phòng, đổi phòng, dịch vụ, danh sách lưu trú)](#43-điều-hành-trong-ngày)
   - [4.4. Khách đoàn (Tổng hợp đoàn & thu gộp theo Mã đặt phòng)](#44-khách-đoàn)
   - [4.5. Dorm nội bộ (8 chỗ cho HDV & Lái xe)](#45-dorm-nội-bộ-8-chỗ)
   - [4.6. Giao ca lễ tân (Mở ca, theo dõi két tiền mặt, kết ca & bàn giao)](#46-giao-ca-lễ-tân)
5. [NHÓM 2 — BUỒNG PHÒNG (2 mục)](#5-nhóm-2--buồng-phòng-2-mục)
   - [5.1. Việc dọn phòng (Dành cho Lễ tân/Quản lý & riêng tài khoản Buồng phòng)](#51-việc-dọn-phòng)
   - [5.2. Kiểm phòng và sự cố (Báo hỏng hóc, khóa phòng sự cố, xử lý)](#52-kiểm-phòng-và-sự-cố)
6. [NHÓM 3 — ĐẠI LÝ TOUR (2 mục)](#6-nhóm-3--đại-lý-tour-2-mục)
   - [6.1. Hồ sơ và hợp đồng (Tạo đại lý, hợp đồng 2027, báo giá & giữ chỗ đoàn)](#61-hồ-sơ-và-hợp-đồng)
   - [6.2. Đối chiếu công nợ theo đại lý (Thu cọc, phân bổ, xuất bảng đối chiếu)](#62-đối-chiếu-công-nợ-theo-đại-lý)
7. [NHÓM 4 — THU TIỀN VÀ CÔNG NỢ (3 mục)](#7-nhóm-4--thu-tiền-và-công-nợ-3-mục)
   - [7.1. Thu khách và phải thu (Thu tiền, hoàn tiền, hủy giữ cọc, công nợ theo hạn)](#71-thu-khách-và-phải-thu)
   - [7.2. Bảng kê phòng và đoàn (Folio in cho khách/đoàn)](#72-bảng-kê-phòng-và-đoàn)
   - [7.3. Hóa đơn nhà cung cấp và phải trả](#73-hóa-đơn-nhà-cung-cấp-và-phải-trả)
8. [NHÓM 5 — QUỸ VÀ NGÂN HÀNG (3 mục)](#8-nhóm-5--quỹ-và-ngân-hàng-3-mục)
   - [8.1. Sổ quỹ (Tiền mặt lễ tân, Ngân hàng, chuyển quỹ, kiểm đếm đối soát)](#81-sổ-quỹ)
   - [8.2. Đối soát ngân hàng và bảng kê OTA hiện có](#82-đối-soát-ngân-hàng-và-bảng-kê-ota-hiện-có)
   - [8.3. Chốt sổ quỹ ngày](#83-chốt-sổ-quỹ-ngày)
9. [NHÓM 6 — KHO VÀ CHI PHÍ (2 mục)](#9-nhóm-6--kho-và-chi-phí-2-mục)
   - [9.1. Nhập – xuất – tồn kho](#91-nhập--xuất--tồn-kho)
   - [9.2. Chi phí vận hành và giá vốn](#92-chi-phí-vận-hành-và-giá-vốn)
10. [NHÓM 7 — BÁO CÁO (1 mục)](#10-nhóm-7--báo-cáo-1-mục)
    - [10.1. Báo cáo tài chính (Quản trị, KPI phòng/Dorm, Tuổi nợ, Sổ cái GL)](#101-báo-cáo-tài-chính)
11. [NHÓM 8 — HỆ THỐNG (3 mục)](#11-nhóm-8--hệ-thống-3-mục)
    - [11.1. Lịch sử thao tác](#111-lịch-sử-thao-tác)
    - [11.2. Sao lưu và khôi phục](#112-sao-lưu-và-khôi-phục)
    - [11.3. Quản trị tài khoản](#113-quản-trị-tài-khoản)
12. [Checklist 1 ca làm việc chuẩn cho nhân viên mới](#12-checklist-1-ca-làm-việc-chuẩn-cho-nhân-viên-mới)
13. [Xử lý nhanh các tình huống & sự cố thường gặp](#13-xử-lý-nhanh-các-tình-huống--sự-cố-thường-gặp)

---

## 1. Bắt đầu nhanh: Cài đặt, mở app & đăng nhập

### 1.1. Cách cài biểu tượng app ra màn hình (khuyên làm 1 lần đầu)
- **Trên máy tính Windows (Chrome / Edge):** Mở đường link phần mềm → bấm nút **`Cài ứng dụng`** ở góc dưới bên trái menu (hoặc biểu tượng cài đặt ở thanh địa chỉ trình duyệt) → chọn **Cài đặt**. Từ đó chỉ cần bấm biểu tượng **Dongvan Hotel** ngoài Desktop.
- **Trên điện thoại iPhone / iPad (Safari):** Mở link phần mềm bằng **Safari** → bấm nút **Chia sẻ** (biểu tượng mũi tên lên ở đáy màn hình) → chọn **Thêm vào Màn hình chính** → bật **Mở dưới dạng ứng dụng** (nếu có) → bấm **Thêm**.
- **Trên điện thoại Android (Chrome):** Mở link bằng **Chrome** → bấm dấu **⋮** góc trên phải → chọn **Cài đặt ứng dụng** / **Thêm vào màn hình chính**.

> **Mẹo cập nhật tự động:** Khi khách sạn có bản nâng cấp mới, app sẽ tự hiện thanh thông báo màu xanh ở trên cùng. Nếu bạn đang nhập dở phiếu, app **không bao giờ tự tải lại làm mất dữ liệu** — chỉ tự cập nhật sau khi bạn đóng form hoặc khi bạn bấm nút cập nhật.

### 1.2. Cách đăng nhập
1. Mở app → màn hình đăng nhập **Dongvan Hotel** hiện lên.
2. Chọn tên tài khoản của bạn ở ô chọn **Tài khoản** (hoặc gõ tên đăng nhập vào ô bên dưới).
3. Nhập **Mật khẩu** do Tổng quản lý cấp.
4. Bấm **`Đăng nhập`**.

### 1.3. Cách đổi giao diện Sáng/Tối và Đăng xuất khi hết ca
- **Trên máy tính:** Bấm vào tên tài khoản ở góc trên bên phải → chọn **`🌙 Chuyển giao diện Tối`** (hoặc Sáng) / chọn **`Đăng xuất`**.
- **Trên điện thoại:** Bấm nút **`☰`** ở góc trên bên trái → kéo xuống chân ngăn kéo menu → bấm nút đổi giao diện hoặc **`Đăng xuất`**.

---

## 2. Hiểu sơ đồ phòng & 4 vai trò phân quyền

### 2.1. Sơ đồ phòng khách sạn trong app
Phần mềm quản lý đúng thực tế khách sạn gồm **26 phòng ngủ + 1 phòng Dorm nội bộ + Tầng 5 Buffet**:

| Khu vực | Số lượng | Danh sách phòng & đặc điểm |
|---|---|---|
| **Dorm nội bộ** *(nền vàng kem trên lịch)* | **8 chỗ** (4 giường tầng) | Dành riêng cho **Hướng dẫn viên & Lái xe**. Không cộng vào công suất 26 phòng khách. |
| **Tầng 1** *(nền xanh nhạt)* | **5 phòng ngủ** | `101`, `107` (Double • View thung lũng); `102`, `104`, `106` (Twins • View núi — ghép giường được). |
| **Tầng 2** *(nền xanh nhạt)* | **7 phòng ngủ** | `201`, `205` (Family • Thung lũng); `202`, `206` (Twins • Núi); `203` (Twins • Thung lũng); `204` (Triple • Núi); `207` (Double • Thung lũng). |
| **Tầng 3** *(nền xanh nhạt)* | **7 phòng ngủ** | `301`, `305` (Family • Thung lũng); `302`, `306` (Double • Núi); `303` (Twins • Thung lũng); `304` (Triple • Núi); `307` (Double • Thung lũng). |
| **Tầng 4** *(nền xanh nhạt)* | **7 phòng ngủ** | `401`, `405`, `407` (Double • Thung lũng); `402`, `406` (Twins • Núi); `403` (Twins • Thung lũng); `404` (Family • Núi). |
| **Tầng 5** | **Khu Buffet sáng** | Hệ thống tự tổng hợp số khách ăn sáng theo từng ngày trên thanh KPI. |

### 2.2. Bảng phân quyền 4 vai trò (Ai thấy mục nào?)

App tự động ẩn các mục không thuộc nhiệm vụ của từng bộ phận để tránh bấm nhầm và bảo mật thông tin tài chính/khách hàng:

| Nhóm / Chức năng | Buồng phòng | Lễ tân | Quản lý | Tổng quản lý |
|---|:---:|:---:|:---:|:---:|
| **Lịch phòng, Chờ cọc nhiều đoàn, Điều hành trong ngày, Khách đoàn, Dorm nội bộ** | ❌ Ẩn hoàn toàn | ✅ Đầy đủ | ✅ Đầy đủ | ✅ Đầy đủ |
| **Giao ca lễ tân (két tiền mặt quầy)** | ❌ | ✅ Mở/kết/nhận ca | ✅ + Xử lý lệch ca | ✅ Toàn quyền |
| **Việc dọn phòng & Kiểm phòng và sự cố** | ✅ Màn hình riêng (0 giá tiền, 0 SĐT khách) | ✅ Tạo/theo dõi | ✅ Toàn quyền | ✅ Toàn quyền |
| **Thu khách và phải thu / Bảng kê phòng và đoàn** | ❌ | ✅ Thu tiền, xem nợ | ✅ + Hoàn tiền, hủy cọc | ✅ Toàn quyền |
| **Đại lý tour (Hồ sơ HĐ 2027, Đối chiếu công nợ đại lý)** | ❌ | ❌ | ✅ Đầy đủ | ✅ Đầy đủ |
| **Hóa đơn nhà cung cấp, Sổ quỹ, Đối soát NH/OTA, Chốt sổ quỹ ngày** | ❌ | ❌ | ✅ Đầy đủ | ✅ Đầy đủ |
| **Nhập – xuất – tồn kho, Chi phí vận hành, Báo cáo tài chính** | ❌ | ❌ | ✅ Đầy đủ | ✅ Đầy đủ |
| **Lịch sử thao tác** | ❌ | ✅ Xem | ✅ Xem | ✅ Xem |
| **Sao lưu và khôi phục** | ❌ | ❌ | ✅ Đầy đủ | ✅ Đầy đủ |
| **Quản trị tài khoản (tạo/khóa/xóa nhân viên)** | ❌ | ❌ | ❌ | ✅ Duy nhất |

---

## 3. Làm quen giao diện Máy tính & Điện thoại

### 3.1. Trên Máy tính (PC / Laptop)
- **Thanh menu bên trái:** Chia sẵn thành **8 nhóm công việc** rõ ràng (Lễ tân, Buồng phòng, Đại lý tour, Thu tiền và công nợ, Quỹ và ngân hàng, Kho và chi phí, Báo cáo, Hệ thống). Bạn có thể bấm nút mũi tên **`<`** cạnh tên khách sạn để thu gọn menu cho lịch phòng rộng hơn.
- **Thanh tiêu đề phía trên:**
  - Chuyển tháng **`<` `Tháng XX / 202X` `>`** và nút **`Hôm nay`** (nhảy ngay về cột ngày hiện tại).
  - Đèn trạng thái **`● Đồng bộ HH:MM:SS`** (màu xanh = đang kết nối trực tuyến; màu cam/đỏ = mất mạng, app tự khóa lưu để không ghi đè mất dữ liệu).
  - Nút **`Thao tác ▾`**: chứa **`Xuất Excel (CSV)`** và **`Báo cáo hôm nay`**.
  - Nút **`⏳ Chờ cọc`** (hiện số đoàn đang chờ cọc; chuyển màu đỏ khi có đoàn chờ bị trùng phòng cần gọi lại).
  - Nút xanh đậm **`+ Đặt phòng`**: mở nhanh form đặt phòng mới.
- **Dải thống kê nhanh (KPI) ngay dưới thanh tiêu đề:**
  - **HÔM NAY:** Số phòng đang có khách / 26 (số phòng trống), Dorm đã đặt / còn trống, số phòng cần ghép giường (`ghép`) & giường phụ (`EB`), tổng số khách Buffet sáng T5.
  - **THÁNG NÀY:** **`Tiền thực thu`** (bấm vào để xem chi tiết từng phiếu thu trong tháng) và **`Công nợ đến hôm nay`** (bấm vào để mở danh sách khách còn nợ).
- **Thanh tìm kiếm & bộ lọc:** Tìm theo tên khách, SĐT, mã đặt phòng, tên tour; lọc theo Tầng, Hạng phòng, View, Tình trạng thanh toán; bấm vào các **thẻ màu kênh** (`Booking`, `Agoda`, `Airbnb`, `Khách lẻ`, `Gmail`, `Zalo`, `Khác`) để lọc nhanh 1 kênh.

### 3.2. Trên Điện thoại (360px+)
- **Nút `☰` góc trên trái:** Mở ngăn kéo menu đủ 8 nhóm y hệt trên máy tính.
- **Thanh dưới đáy màn hình:** Chuyển nhanh 4 tab chính: **Lịch**, **Đơn đặt**, **Báo cáo**, **Thêm**.
- **Trên màn hình Lịch ngày:**
  - Nút **`+ Đặt phòng`** lớn dễ bấm + nút **`Thao tác`**.
  - Thanh **`⏳ Danh sách đoàn chờ cọc`** ngay phía dưới.
  - Thanh chọn ngày **`◀` `Hôm nay` `▶`** và mục **`🔎 Tìm phòng trống theo khoảng ngày`** (rất tiện khi khách hỏi phòng 2–3 đêm liên tiếp).
  - Danh sách phòng theo từng tầng (phòng trống có nút **`+ Đặt phòng`** và **`⏳ Chờ cọc`**; nếu đang có đoàn chờ sẽ hiện thanh vàng **`⏳ N đoàn chờ cọc — Xem & chốt`**).

---

## 4. NHÓM 1 — LỄ TÂN (5 mục + Chờ cọc nhiều đoàn)

### 4.1. Lịch phòng
Đây là màn hình làm việc chính mỗi ngày của lễ tân.

#### A. Đọc hiểu các ký hiệu trên Lịch phòng
- **Ô `+ Trống`:** Phòng còn trống đêm đó.
- **Ô `+ Trống` kèm nhãn vàng `⏳ 2 chờ cọc`:** Phòng vẫn còn trống, đang có 2 đoàn hỏi giữ chỗ nhưng chưa đoàn nào chốt cọc.
- **Thẻ màu đã đặt phòng:** Màu thể hiện kênh bán (`Xanh dương`: Booking.com, `Cam`: Agoda, `Đỏ hồng`: Airbnb, `Xanh lá`: Khách lẻ, `Vàng đậm`: Gmail/Tour, `Xanh da trời`: Zalo, `Tím`: Nền tảng khác).
- **Ký hiệu nhỏ trên thẻ phòng:**
  - **`👥3`**: Đơn nằm trong **Đoàn gồm 3 phòng** (cùng Mã đặt phòng).
  - **`G`** (nền đỏ): Phòng Twins yêu cầu **ghép giường thành giường đôi** (để buồng phòng chuẩn bị).
  - **`+1`**: Yêu cầu kê thêm **1 giường phụ (Extra bed)**.
  - **`✓ Đã TT`** (xanh) / **`Nợ 1,5tr`** (đỏ) / **`Cọc 500k`** (vàng): Trạng thái thu tiền thực tế.
- **Nhãn nhỏ dưới số phòng (cột trái):** `Chưa dọn` / `Đang dọn` / `✓ Sạch` / `⚠ Sự cố` — bấm trực tiếp vào nhãn đó để mở chi tiết việc dọn hoặc sự cố của phòng.
- **Bấm vào tiêu đề ngày (VD: `T5 26/11`):** Mở nhanh **Báo cáo chi tiết ngày đó** (khách đến, khách đi, khách đang ở, Dorm, Buffet sáng, ghép giường).
- **Bấm vào tiêu đề `▾ Tầng 1`…`▾ Tầng 4` hoặc `▾ Dorm (8 chỗ)`:** Thu gọn hoặc mở rộng tầng cho dễ nhìn.

#### B. Các bước tạo đặt phòng mới
1. **Bấm vào ô `+ Trống`** đúng phòng và ngày nhận phòng (hoặc bấm nút **`+ Đặt phòng`** ở góc trên phải).
2. Điền các thông tin trong biểu mẫu:
   - **Phòng**, **Ngày nhận phòng**, **Ngày trả phòng** (app tự tính số đêm).
   - **Kênh / Nguồn đặt phòng:** Bấm chọn 1 kênh (`Booking.com`, `Agoda`, `Airbnb`, `Khách lẻ`, `Gmail`, `Zalo`, `Nền tảng khác`). Nếu là khách đoàn/tour, nhập thêm **Tên công ty tour** và **Mã đặt phòng / Mã đoàn** (các phòng có **cùng Mã đặt phòng** sẽ tự động gộp thành 1 Đoàn!).
   - **Tên khách / Tên đoàn**, **Số điện thoại**, **Số khách**.
   - **Tiền phòng:** Nhập **Tổng tiền phòng** (nếu cần tách VAT 8%, tích ô **`Tính VAT 8%`** app tự tính tiền trước thuế & VAT).
   - **Thanh toán ban đầu:** Chọn trạng thái (`Chưa TT` / `Đã cọc` / `Đã TT đủ`). Nếu khách đã đóng tiền ngay lúc đặt, nhập số tiền đã thu và chọn đúng phương thức (**Tiền mặt** / **Chuyển khoản**).
   - **Hạn cọc / Hạn thanh toán** (nếu có) để hệ thống tự cảnh báo khi sắp đến hạn hoặc quá hạn.
   - **Yêu cầu phòng:** Tích **`Ghép giường`** (cho phòng Twins), chọn **Giường phụ (Extra bed)**, chọn **Người xác nhận đơn**, nhập **Ghi chú**.
3. Bấm **`Lưu thông tin`**.
   - Nếu phòng bị trùng ngày với khách khác, app sẽ **chặn lưu và báo đỏ tên khách đang ở** (không bao giờ xảy ra đặt trùng phòng).

#### C. Sửa đặt phòng, Check-out giao dọn, Xuất PDF xác nhận & Xóa đơn
1. **Bấm vào thẻ đặt phòng** trên lịch để mở chi tiết.
2. **Sửa thông tin:** Sửa trực tiếp các ô rồi bấm **`Lưu thông tin`**. Nếu sửa đơn thuộc một Đoàn nhiều phòng, tích chọn đồng bộ đoàn nếu muốn áp thay đổi chung.
3. **Thu tiền / Hoàn tiền / Thêm dịch vụ:** Thực hiện ngay trong khung **Tài chính & Thu tiền** ngay trong cửa sổ chi tiết đơn (xem mục 7.1).
4. **Trả phòng & tạo việc dọn phòng (Check-out):** Bấm nút **`Trả phòng (Check-out)`** trong chi tiết đơn → hệ thống tự đánh dấu trả phòng và **tạo đúng 1 việc dọn phòng** cho bộ phận Buồng phòng (bấm lại lần 2 cũng không tạo trùng việc).
5. **Xuất phiếu Xác nhận đặt phòng (PDF):** Bấm **`📄 Xuất PDF xác nhận đặt phòng`** → xem trước bản in đẹp có logo khách sạn, thông tin phòng, giờ nhận/trả, giá tiền → bấm in hoặc lưu PDF gửi Zalo/Email cho khách.
6. **Xóa đặt phòng:** Bấm **`Xóa đặt phòng`** ở góc dưới trái và xác nhận (lưu ý: nếu đơn đã thu tiền cọc, hãy dùng chức năng **Hủy đơn giữ/hoàn cọc** trong phần Tài chính thay vì xóa trắng để không lệch sổ quỹ!).

#### D. Sao chép & Dán nhanh đặt phòng (rất nhanh khi đặt nhiều phòng cho cùng 1 đoàn)
1. **Chuột phải vào thẻ đặt phòng** đã tạo (hoặc mở đơn → bấm **`📋 Sao chép`**).
2. Thanh thông báo chế độ Dán sẽ xuất hiện ở trên cùng; các ô trống đổi thành **`📋 Dán`**.
3. **Bấm vào ô trống** của phòng tiếp theo → cửa sổ đặt phòng tự điền sẵn toàn bộ tên đoàn, SĐT, mã đoàn, ngày nhận/trả, giá tiền → chỉ cần kiểm tra rồi bấm **`Lưu thông tin`**.
4. Bấm **`✕ Hủy dán`** (hoặc phím `Esc`) khi đã sao chép xong.

---

### 4.2. Chờ cọc nhiều đoàn trên ô ngày trống & Chốt cọc 1 chạm
Dùng khi **nhiều đoàn (2, 3, 4… đoàn) cùng hỏi một khoảng ngày trống nhưng chưa đoàn nào chuyển cọc**. Bạn lưu hết thông tin vào ô trống mà không cần ghi ra giấy hay Zalo rời rạc.

#### Bước 1: Lưu các đoàn đang hỏi phòng (Chờ cọc)
Có 3 cách mở form thêm đoàn chờ cọc:
- **Cách 1 (từ ô trống trên lịch):** Bấm vào ô `+ Trống` → nhập sơ thông tin (hoặc để trống) → bấm nút **`⏳ Lưu chờ cọc`** ở góc dưới bên trái form đặt phòng.
- **Cách 2 (từ nút trên cùng):** Bấm **`⏳ Chờ cọc`** trên thanh trên cùng (hoặc **`⏳ Danh sách đoàn chờ cọc`** trên điện thoại) → bấm **`+ Thêm đoàn chờ cọc`**.
- **Cách 3 (khi ô trống đã có đoàn chờ khác):** Bấm vào ô có nhãn **`⏳ 1 chờ cọc`** → bấm **`+ Thêm đoàn chờ cọc`**.

Trong form **Thêm đoàn chờ cọc**:
1. Nhập **Tên đoàn / Tên khách**, **SĐT liên hệ**, **Công ty tour**, **Người đại diện**, **Kênh**, **Ngày nhận – trả phòng**, **Tổng tiền dự kiến cả đoàn**, **Hạn hẹn chốt cọc**, **Ghi chú**.
2. Ở bảng **Chọn các phòng trống đoàn muốn giữ** bên dưới:
   - Ô màu **xanh lá** = phòng trống chưa ai chờ.
   - Ô màu **vàng cam (`⏳ N chờ`)** = phòng trống đang có đoàn khác chờ — **vẫn bấm chọn bình thường** để nhiều đoàn cùng xếp hàng chờ trên 1 phòng!
   - Ô màu **xám (bị khóa)** = phòng đã có khách đặt chính thức, không chọn được.
3. Bấm **`Lưu đoàn chờ cọc`**.
   - **Lưu ý:** Ô trên lịch vẫn hiển thị **`+ Trống`** kèm nhãn nhỏ **`⏳ 2 chờ cọc`**, **`⏳ 3 chờ cọc`**. Công suất phòng, doanh thu, công nợ hoàn toàn không bị thay đổi.

#### Bước 2: Khi có 1 đoàn chốt cọc → Chốt thành phòng bằng 1 cú bấm
1. Bấm vào ô trống có nhãn **`⏳ N chờ cọc`** trên lịch (hoặc bấm nút **`⏳ Chờ cọc`** ở trên cùng).
2. Xem danh sách các đoàn đang chờ tại ô đó (đủ tên đoàn, tour, SĐT, danh sách phòng, tổng tiền, hạn cọc, ghi chú).
3. Tìm đúng đoàn vừa chốt cọc → bấm 1 lần vào nút màu xanh **`✓ Chọn chốt cọc → Thành phòng`**.
4. **Kết quả xảy ra ngay lập tức (không hỏi popup rườm rà):**
   - Toàn bộ các phòng của đoàn đó (1 phòng hay nhiều phòng) lập tức chuyển thành **đặt phòng chính thức** trên lịch (`Đã thu = 0 đ`, tự gắn chung Mã đoàn và chia đều tổng tiền không lệch đồng nào).
   - Muốn ghi phiếu thu tiền cọc ngay, chỉ cần bấm mở thẻ phòng vừa tạo trên lịch (hoặc tab **`Đã chốt`** → **`👁️ Mở đơn để thu cọc`**).

#### Bước 3: Xử lý các đoàn còn lại bị trùng phòng
- Ngay sau khi Đoàn A được chốt, mọi đoàn chờ khác có chung phòng với Đoàn A **không bị xóa mất** mà tự động gắn nhãn đỏ **`⚠️ Trùng phòng đã chốt`** (ghi rõ phòng nào đã thuộc về Đoàn A) và giữ nguyên số điện thoại để lễ tân gọi báo lại.
- Trên mỗi thẻ đoàn bị trùng, bạn có 2 nút xử lý cực nhanh:
  1. **`🔄 Đổi sang phòng trống khác`:** Hệ thống tự bỏ chọn những phòng đã bị lấy và mở bảng 26 phòng đang còn trống đúng ngày đó để bạn chọn phòng thay thế → bấm **`Lưu đoàn chờ cọc`** → đoàn lại sẵn sàng chốt!
  2. **`🗑️ Hủy chờ`:** Xóa đoàn khỏi danh sách chờ nếu khách không còn nhu cầu.

---

### 4.3. Điều hành trong ngày
Mở từ menu trái: **Lễ tân → `Điều hành trong ngày`**.  
Đây là bàn điều phối tập trung theo từng **Ngày vận hành** (mặc định là hôm nay), gồm **6 tab** (tài khoản Lễ tân thấy các nghiệp vụ lễ tân; Quản lý thấy đầy đủ):

1. **Tab `Lễ tân`:** Xem danh sách toàn bộ khách đến, đang ở, trả phòng trong ngày cùng trạng thái phòng & công nợ còn phải thu. Chọn nghiệp vụ ở ô **Nghiệp vụ**:
   - **`Xác nhận nhận phòng`**: Check-in khi khách tới nhận phòng.
   - **`Trả phòng và giao dọn`**: Check-out và tự phát lệnh dọn phòng cho Buồng phòng.
   - **`Đổi ngày trả`**: Gia hạn ở thêm đêm hoặc trả sớm.
   - **`Chuyển phòng giữa kỳ`**: Đổi khách sang phòng trống khác giữa kỳ lưu trú (không mất lịch sử đêm cũ & không trùng phòng).
   - **`Khách không đến`**: Ghi nhận No-show.
2. **Tab `Kiểm phòng`** *(Quản lý)*: Xem tình trạng sẵn sàng của 26 phòng; thực hiện **`Kiểm đạt, cho giao phòng`** (sau khi buồng phòng dọn xong) hoặc **`Yêu cầu dọn lại`**.
3. **Tab `Giá và người trả`:** Lập bảng giá (`Quản lý`), **`Áp giá và lưu giá từng đêm`**, **`Chia một dòng cho hai bên`** (tách người trả giữa công ty tour và khách tự trả), **`Cấn phí OTA thu ròng`** / **`Đảo cấn phí OTA`** (`Quản lý`).
4. **Tab `Khách và dịch vụ`:**
   - **`Ghi buffet / minibar / dịch vụ`**: Ghi phụ thu ăn sáng, nước uống, giặt là… (lưu ý: Buffet đã gồm trong giá phòng sẽ không bị thu 2 lần).
   - **`Lưu danh sách khách`**: Nhập họ tên, quốc tịch, số CCCD/Hộ chiếu của từng khách trong phòng → bấm **`Xuất danh sách lưu trú CSV`** để nộp khai báo tạm trú.
   - **`Theo dõi hóa đơn điện tử`**: Ghi nhận mã & trạng thái hóa đơn.
5. **Tab `Kho theo điểm`** *(Quản lý)*: Theo dõi tồn vật tư theo từng điểm giữ (`MAIN`, Minibar, Tầng 5 Buffet…), khai quy đổi đơn vị, nhận hàng từng phần, chuyển vật tư giữa các điểm và xuất dùng tại điểm.
6. **Tab `Chốt ngày`** *(Quản lý)*: Chạy **`Kiểm tra cuối ngày`** rà soát các phòng chưa check-in/check-out, việc dọn chưa xong, số dư công nợ trước khi chốt ngày.

---

### 4.4. Khách đoàn
Mở từ menu trái: **Lễ tân → `Khách đoàn`**.
- Tự động gom tất cả các đặt phòng có **cùng Mã đặt phòng** (từ 2 phòng trở lên) thành từng **Đoàn**.
- Hiển thị cho từng đoàn: Mã đoàn, tên đoàn/công ty tour, danh sách các phòng, ngày nhận–trả, **Tổng tiền cả đoàn**, **Đã thu**, **Còn nợ**.
- **Thao tác nhanh:**
  - Bấm **`Thu tiền / Phân bổ cả đoàn`** để nhập 1 khoản tiền đoàn chuyển khoản (hoặc trả tiền mặt) — hệ thống tự phân bổ lần lượt vào các phòng trong đoàn, không cần vào từng phòng thu lẻ.
  - Bấm vào tên từng phòng trong đoàn để mở chi tiết phòng đó.
  - Bấm nút **`🤝 Đặt đoàn theo HĐ Đại lý (v2.5)`** để chuyển nhanh sang phân hệ đặt đoàn theo hợp đồng đại lý tour.

---

### 4.5. Dorm nội bộ (8 chỗ)
Mở từ menu trái: **Lễ tân → `Dorm nội bộ`** (hoặc bấm trực tiếp vào bất kỳ ô nào của dòng **Dorm nội bộ** trên Lịch phòng).
- Quản lý riêng **4 giường tầng = 8 chỗ (Slot 1 đến Slot 8)** cho Hướng dẫn viên & Lái xe.
- **Các bước đặt slot Dorm:**
  1. Chọn ngày cần xem trên thanh ngày (hoặc bấm `◀` / `▶` / `Hôm nay`).
  2. Hệ thống hiển thị trực quan **8 ô Slot (1–8)**: ô màu xanh là trống, ô có tên là đã có người nằm.
  3. Bấm vào các ô Slot trống muốn đặt (có thể chọn nhiều slot cùng lúc cho 1 đoàn có cả HDV + lái xe).
  4. Điền tên HDV/lái xe, SĐT, công ty tour, ngày nhận–trả, giá tiền (nếu có thu hoặc 0 đ nếu miễn phí theo đoàn) → bấm **`Lưu`**.
- Bấm vào slot đã có người để xem, sửa, thu tiền hoặc xóa slot đó.

---

### 4.6. Giao ca lễ tân
Mở từ menu trái: **Lễ tân → `Giao ca lễ tân`**.  
Giúp kiểm soát **két tiền mặt tại quầy lễ tân** minh bạch giữa các ca, tuyệt đối không tạo phiếu thu/chi ảo.

#### Quy trình 3 bước của 1 ca lễ tân:
1. **Đầu ca — Mở ca / Nhận bàn giao:**
   - Nếu là ca đầu tiên trong ngày chưa có ca mở: bấm **`Mở ca mới`**, kiểm tra **Số dư tiền mặt đầu ca** (hệ thống tự lấy từ ca đã xác nhận trước đó) → bấm xác nhận.
   - Nếu ca trước vừa kết ca và bàn giao cho bạn (trạng thái `Chờ xác nhận bàn giao`): kiểm đếm thực tế tiền mặt trong két → nhập **Số tiền thực nhận** → bấm **`Xác nhận nhận ca`**. Nếu đúng số tiền ca trước giao, ca mới mở ngay!
2. **Trong ca:** Mọi phiếu **Thu tiền mặt** / **Hoàn tiền mặt** tại quầy bạn lập trong phần Thu tiền sẽ tự động cộng/trừ vào bảng kê của ca đang mở. (Tiền khách chuyển khoản vào Ngân hàng chỉ hiện ở mục tham khảo, **không cộng vào két tiền mặt**).
3. **Cuối ca — Kết ca & Bàn giao:**
   - Bấm **`Kết ca & Bàn giao két`**.
   - Đếm tiền mặt thực tế đang có trong két → nhập vào ô **Tiền thực kiểm**.
   - Chọn **Nhân viên nhận ca tiếp theo** và nhập ghi chú (nếu có chênh lệch thừa/thiếu).
   - Bấm **`Xác nhận kết ca`** → có thể mở/in **`Biên bản bàn giao ca`**.
   - Nếu có chênh lệch két, tài khoản **Quản lý** vào mục này để xem nguyên nhân và bấm **`Xử lý chênh lệch ca`**.

---

## 5. NHÓM 2 — BUỒNG PHÒNG (2 mục)

### 5.1. Việc dọn phòng
- **Đối với tài khoản Buồng phòng (`housekeeping`):** Khi đăng nhập, app mở thẳng màn hình công việc Buồng phòng với 2 tab **`🧹 Công việc dọn phòng`** và **`⚠️ Sự cố phòng`** (chỉ hiện số phòng, loại dọn, yêu cầu ghép giường/extra bed — hoàn toàn không hiện giá tiền hay SĐT khách).
- **Đối với Lễ tân / Quản lý:** Mở từ menu trái **Buồng phòng → `Việc dọn phòng`**.

#### Các bước thực hiện 1 việc dọn phòng:
1. **Lễ tân tạo việc dọn (nếu cần tạo tay):** Khi bấm Check-out ở đơn đặt phòng, app **tự tạo** việc dọn phòng `Trả phòng (Check-out)`. Nếu muốn tạo việc dọn phòng đang ở (`Dọn lưu trú / Stayover`) hoặc dọn tổng vệ sinh, bấm **`+ Tạo việc dọn phòng`**, chọn phòng, loại việc, ghi chú → bấm **`Lưu`**.
2. **Nhân viên Buồng phòng nhận việc:** Mở tab **`🧹 Công việc dọn phòng`**, tìm phòng trạng thái **`Chưa dọn`** → bấm **`Bắt đầu dọn`** (trạng thái chuyển sang **`Đang dọn`**).
3. **Hoàn tất dọn phòng (có ảnh nghiệm thu):**
   - Dọn xong bấm **`Hoàn tất dọn phòng`**.
   - Chụp/tải lên **ảnh chụp phòng sạch** (ảnh giường, nhà vệ sinh…) và nhập ghi chú nếu cần → bấm **`Xác nhận đã dọn sạch`**.
   - Phòng chuyển sang trạng thái **`✓ Sạch`** và đồng bộ ngay lên Lịch phòng của Lễ tân. Lễ tân/Quản lý có thể bấm vào ảnh để phóng to kiểm tra.

---

### 5.2. Kiểm phòng và sự cố
Mở từ menu trái: **Buồng phòng → `Kiểm phòng và sự cố`** (hoặc tab **`⚠️ Sự cố phòng`** đối với tài khoản Buồng phòng).

#### Các bước báo & xử lý sự cố phòng:
1. Bấm **`+ Báo sự cố phòng`**.
2. Chọn **Phòng** gặp sự cố (VD: P.203 hỏng điều hòa, rò nước, vỡ kính…).
3. Chọn **Mức độ nghiêm trọng** (nhẹ / trung bình / nghiêm trọng). Tích chọn **`Khóa phòng không bán được`** nếu phòng không thể đón khách cho tới khi sửa xong.
4. Mô tả chi tiết sự cố và đính kèm **ảnh chụp hiện trạng** → bấm **`Gửi báo sự cố`**.
   - Ngay lập tức, thanh cảnh báo màu đỏ/cam sẽ hiện trên màn hình Lễ tân & Quản lý, đồng thời gắn nhãn **`⚠ Sự cố`** ngay cạnh số phòng trên Lịch.
5. **Cập nhật khi đã sửa xong:** Mở sự cố đó → đổi trạng thái sang **`Đang xử lý`** hoặc **`Đã khắc phục`**, nhập ghi chú sửa chữa → bấm **`Lưu`**. Phòng tự động mở khóa trở lại.

---

## 6. NHÓM 3 — ĐẠI LÝ TOUR (2 mục) *(Dành cho Quản lý)*

### 6.1. Hồ sơ và hợp đồng
Mở từ menu trái: **Đại lý tour → `Hồ sơ và hợp đồng`**.  
Màn hình có 5 tab quản trị đại lý lữ hành & hợp đồng 2027:

1. **Tab `Hợp đồng & Đại lý`:**
   - **Tạo Đại lý mới:** Nhập mã đại lý, tên pháp lý, tên giao dịch, mã số thuế, đầu mối đặt phòng & kế toán, hạn mức công nợ, hiệu lực công nợ, kiểm tra hồ sơ pháp lý (ĐKDN, giấy phép lữ hành, hợp đồng ký đóng dấu) → bấm **`Lưu đại lý`**.
   - **Tạo / Cập nhật Hợp đồng 2027:** Chọn đại lý → cấu hình mùa cao/thấp điểm, ngày lễ, bảng giá theo 7 hạng phòng chuẩn (gồm VAT 8% & buffet sáng), điều khoản cọc (50% trong 3 ngày sau xác nhận, thanh toán phần còn lại trước 3 ngày nhận phòng hoặc công nợ 15 ngày), điều khoản hoàn/giảm phòng → bấm **`Lưu hợp đồng`**.
   - **Phụ lục đổi giá:** Khi tạo phụ lục giá mới, hệ thống tự động **khóa nguyên giá đã chốt của các đoàn cũ**, không bao giờ làm sai số tiền đoàn đã xác nhận trước đó.
2. **Tab `Đoàn & Báo giá (HĐ 2027)`:**
   - Chọn Đại lý & Hợp đồng → nhập ngày nhận/trả, số lượng phòng từng hạng → bấm **`Tính giá tự động`** (app tự tách từng đêm thường / cuối tuần / lễ theo đúng hợp đồng).
   - Bấm **`Lưu báo giá / Giữ chỗ`** → khi đại lý xác nhận, bấm **`Xác nhận đoàn`** (hệ thống tự tính chính xác **Hạn cọc** và **Hạn thanh toán**).
   - **Giảm phòng / Hủy một phần:** Chọn đoàn → nhập số phòng giảm → xem trước phí phạt/số tiền hoàn hoặc bảo lưu theo đúng mốc 10 ngày / 20 ngày của hợp đồng → bấm xác nhận.
3. **Tab `Việc cần làm hôm nay`:** Danh sách các đoàn sắp đến hạn cọc, quá hạn cọc, sắp đến ngày nhận phòng cần nhắc đại lý ngay.

### 6.2. Đối chiếu công nợ theo đại lý
Mở từ menu trái: **Đại lý tour → `Đối chiếu công nợ theo đại lý`** (mở thẳng tới phần đối chiếu công nợ đại lý).
1. **Tab `Thu cọc & Phân bổ`:** Ghi nhận 1 khoản chuyển khoản lớn từ đại lý → phân bổ chi tiết vào 1 hoặc nhiều đoàn của đại lý đó (tổng tiền phân bổ luôn bảo toàn đúng 100% số tiền phiếu thu).
2. **Tab `Đối chiếu & Chuyển tiếp`:**
   - Chọn **Đại lý** và **Đến ngày** đối chiếu.
   - Xem tổng hợp toàn bộ các đoàn, tổng tiền phòng, tiền đã cọc, tiền đã phân bổ, tiền bảo lưu và **Số dư còn phải thu**.
   - Từ bất kỳ dòng số dư nào đều có thể bấm tra ngược về đúng đoàn, điều khoản hợp đồng và phiếu thu gốc.
   - Bấm xuất/lưu **Biên bản đối chiếu công nợ kỳ** gửi kế toán đại lý xác nhận.

---

## 7. NHÓM 4 — THU TIỀN VÀ CÔNG NỢ (3 mục)

### 7.1. Thu khách và phải thu
Mở từ menu trái: **Thu tiền và công nợ → `Thu khách và phải thu`** (hoặc bấm trực tiếp vào số **`Công nợ đến hôm nay`** trên thanh KPI).

#### A. Xem & lọc công nợ khách
- Lọc theo: **Loại đơn** (Tất cả / Đoàn / Đơn lẻ), **Trạng thái** (Còn nợ / Chưa thu / Đã thu đủ / Trả thừa / Đơn hủy còn cọc), **Tính đến ngày** (mặc định hôm nay — cho phép xem lại chính xác số nợ tại bất kỳ ngày quá khứ nào).
- Dải phân nhóm hạn ở trên cùng cho biết ngay bao nhiêu tiền **Quá hạn**, **Đến hạn hôm nay**, **Trong 3 ngày tới**, **Chưa đến hạn**.

#### B. Các bước thu tiền khách (lập Phiếu thu)
1. Bấm nút **`+ Thu tiền / Cọc`** trên dòng đơn/đoàn (hoặc mở thẻ phòng trên Lịch → bấm **`+ Thu tiền / Cọc`** trong khung Tài chính).
2. Nhập:
   - **Số tiền thu** (bấm nút điền nhanh nếu khách trả đủ số còn lại).
   - **Phương thức & Quỹ nhận tiền:** **`Tiền mặt`** (vào Quỹ tiền mặt lễ tân) hoặc **`Chuyển khoản`** (vào Tài khoản ngân hàng).
   - **Ngày thực nhận tiền** (mặc định hôm nay).
   - **Ghi chú** (VD: "Thu cọc 50% qua VCB", "Thanh toán nốt khi check-out").
3. Bấm **`Xác nhận thu tiền`**. Hệ thống tự cấp **Mã phiếu thu** duy nhất (VD: `PT-202611-0001`), cập nhật ngay công nợ đơn/đoàn và tự động ghi vào Sổ quỹ & Ca lễ tân.

#### C. Các nghiệp vụ khác trong khung Tài chính đơn phòng
- **Thêm dịch vụ / Điều chỉnh giá:** Mở đơn phòng → trong khung Tài chính chọn **`Dịch vụ & Phụ thu`** để thêm Minibar, ăn uống, giặt là hoặc giảm giá (mọi phiếu thu cũ vẫn được bảo toàn nguyên vẹn).
- **Hoàn tiền cho khách** *(Quản lý)*: Bấm **`Hoàn tiền`**, nhập số tiền hoàn, quỹ chi, lý do hoàn → hệ thống tạo phiếu chi hoàn tiền và cập nhật lại số thực thu ròng.
- **Hủy đơn có tiền cọc** *(Quản lý)*: Bấm **`Hủy đơn`** → chọn xử lý tiền cọc (Giữ lại theo chính sách hủy / Bảo lưu / Hoàn trả cho khách) để sổ quỹ luôn khớp tuyệt đối.
- **Tab `Dữ liệu chuyển tiếp – cần đối soát`:** Hiển thị các khoản thu nhập tay từ bản cũ chưa gắn quỹ/ngày nhận để quản lý gán quỹ đối soát sạch sẽ.

---

### 7.2. Bảng kê phòng và đoàn
Mở từ menu trái: **Thu tiền và công nợ → `Bảng kê phòng và đoàn`** (Folio).
1. Chọn **Đơn phòng hoặc Mã đoàn** ở ô chọn trên cùng và chọn mốc **Đến ngày**.
2. Kiểm tra đầy đủ từng dòng phát sinh trên bảng kê: tiền phòng từng đêm, dịch vụ/phụ thu, điều chỉnh/giảm giá, từng phiếu cọc/thanh toán đã thu, và **Số tiền còn phải thanh toán**.
3. Dùng nút in / tải bảng kê để đối chiếu trực tiếp với khách hoặc trưởng đoàn khi làm thủ tục thanh toán check-out.

---

### 7.3. Hóa đơn nhà cung cấp và phải trả *(Dành cho Quản lý)*
Mở từ menu trái: **Thu tiền và công nợ → `Hóa đơn nhà cung cấp và phải trả`**.

1. **Tạo hóa đơn nhà cung cấp mới:**
   - Bấm **`+ Thêm hóa đơn NCC`**.
   - Nhập tên Nhà cung cấp (VD: điện, nước, giặt là, thực phẩm buffet, đại lý vật tư…), số hóa đơn/chứng từ, ngày hóa đơn, hạn thanh toán, các dòng hàng hóa/chi phí (có thể đính kèm ảnh chụp hóa đơn).
   - Bấm **`Lưu hóa đơn`** → hệ thống ghi nhận công nợ phải trả NCC (1 lần duy nhất).
2. **Thanh toán hóa đơn (trả 1 lần hoặc chia nhiều đợt):**
   - Mở hóa đơn đang còn nợ → bấm **`Chi trả NCC`**.
   - Nhập số tiền trả đợt này, chọn quỹ chi (**Tiền mặt** hoặc **Ngân hàng**), ngày chi, ghi chú → bấm **`Xác nhận chi`**.
   - Hệ thống tự trừ số còn phải trả trên hóa đơn và ghi 1 phiếu chi vào Sổ quỹ. *(Trả làm 2 đợt chỉ trừ tiền 2 lần theo thực chi, tuyệt đối không tính trùng chi phí 2 lần).*
3. **Xuất CSV:** Bấm **`Xuất Excel (CSV)`** để tải toàn bộ danh sách công nợ phải trả NCC.

---

## 8. NHÓM 5 — QUỸ VÀ NGÂN HÀNG (3 mục) *(Dành cho Quản lý)*

### 8.1. Sổ quỹ
Mở từ menu trái: **Quỹ và ngân hàng → `Sổ quỹ`**.
- Theo dõi số dư thực tế theo thời gian thực của 2 quỹ chính: **Quỹ tiền mặt tại quầy** và **Tài khoản ngân hàng**, cùng **Tổng tiền toàn khách sạn**.
- **Các thao tác chính:**
  1. **Thiết lập số dư đầu kỳ:** Bấm **`Số dư đầu kỳ`**, chọn quỹ, ngày bắt đầu, nhập số tiền đã kiểm đếm thực tế → bấm **`Lưu`** (làm 1 lần khi mới vận hành).
  2. **Chuyển quỹ nội bộ (VD: Nộp tiền mặt quầy vào Ngân hàng hoặc rút tiền về két):** Bấm **`Chuyển quỹ`**, chọn **Từ quỹ** → **Đến quỹ**, nhập số tiền, ngày chuyển, ghi chú → bấm **`Xác nhận`**. Quỹ nguồn giảm, quỹ đích tăng, **Tổng tiền khách sạn giữ nguyên không đổi**.
  3. **Kiểm đếm đối soát quỹ:** Bấm **`Kiểm đếm quỹ`**, chọn quỹ, nhập số tiền thực tế đang có → app so với số dư sổ sách và báo ngay mức chênh lệch (nếu có) mà không tự bịa phiếu bù lệch.
  4. **Lọc & Xuất sổ quỹ:** Lọc theo Quỹ, Loại giao dịch, Trạng thái đối chiếu, khoảng ngày; bấm **`Xuất Excel (CSV)`**.
  5. **Tab `Chuyển tiếp chưa gán quỹ`** và **`Nhật ký đồng bộ & đối chiếu`**: Kiểm tra các khoản cũ cần gán quỹ và lịch sử đối soát.

---

### 8.2. Đối soát ngân hàng và bảng kê OTA hiện có
Mở từ menu trái: **Quỹ và ngân hàng → `Đối soát ngân hàng và bảng kê OTA hiện có`** *(mở thẳng tab `Ngân hàng và OTA`)*.

1. **Đối soát Sao kê Ngân hàng:**
   - Chọn nghiệp vụ **`Nhập sao kê`** → bấm **`Tải mẫu sao kê CSV`** (nếu cần), nhập/tải file sao kê (`day,ref,amount`), số dư đầu/cuối kỳ → xem trước → bấm **`Ghi sổ`**.
   - Chọn nghiệp vụ **`Ghép phiếu ngân hàng`** → chọn sao kê, chọn từng dòng sao kê ngân hàng và ghép với 1 hoặc nhiều phiếu thu/chi tương ứng trên Sổ quỹ → bấm **`Ghi sổ`**.
2. **Đối soát bảng kê OTA (Booking.com / Agoda / Airbnb / Expedia / Traveloka):**
   - Chọn nghiệp vụ **`Nhập bảng kê OTA`** → chọn kênh, nhập mã bảng kê và các dòng thanh toán OTA.
   - Chọn nghiệp vụ **`Đối chiếu OTA`** → ghép bảng kê OTA với các đặt phòng & khoản tiền về ngân hàng (tách rõ doanh thu gộp, phí hoa hồng OTA và tiền thực nhận).
3. **Đảo chứng từ & Tự đối chiếu:**
   - Nếu nhập sai, chọn nghiệp vụ **`Đảo chứng từ`** để hủy bút toán đối soát theo đúng nguyên tắc kế toán (không xóa dấu vết).
   - Chuyển sang tab **`Tự đối chiếu`** để hệ thống tự kiểm tra toàn bộ chênh lệch sao kê ngân hàng, OTA và kho.

---

### 8.3. Chốt sổ quỹ ngày
Mở từ menu trái: **Quỹ và ngân hàng → `Chốt sổ quỹ ngày`**.
1. Chọn **Ngày cần chốt** ở góc trên (mặc định hôm nay).
2. Kiểm tra bảng tổng hợp do máy chủ tính trực tiếp:
   - Số dư sổ cuối ngày, số thực kiểm và chênh lệch của **Tiền mặt** & **Ngân hàng**.
   - Số ca lễ tân chưa hoàn tất (`Ca chưa hoàn tất`) & số khoản chuyển tiếp chưa đối soát (`Khoản chuyển tiếp cần đối soát`).
   - Tổng Thu khách, Hoàn khách, Trả nhà cung cấp và danh sách toàn bộ chứng từ phát sinh trong ngày.
3. Bấm **`Đối chiếu công nợ và sổ cái`** để kiểm tra khớp số liệu công nợ & sổ cái.
4. Khi mọi mục vướng mắc (`blockers`) bằng `0`, bấm **`Chốt sổ quỹ ngày`** để khóa biên bản chốt ngày bất biến.

---

## 9. NHÓM 6 — KHO VÀ CHI PHÍ (2 mục) *(Dành cho Quản lý)*

### 9.1. Nhập – xuất – tồn kho
Mở từ menu trái: **Kho và chi phí → `Nhập – xuất – tồn kho`** *(mở thẳng tab `Kho và giá vốn`)*.
Chọn loại nghiệp vụ ở ô **Nghiệp vụ** (mỗi nghiệp vụ đều có bước xem trước trước khi ghi sổ):
1. **`Tồn đầu kỳ`**: Khai báo số lượng & giá trị tồn đầu kỳ của từng mặt hàng (nước suối, đồ minibar, đồ amenities, nguyên liệu buffet…).
2. **`Nhập kho`**: Ghi nhận hàng nhập vào kho (nhập số lượng, đơn giá/thành tiền, ngày nhập, mã chứng từ).
3. **`Xuất dùng`**: Ghi nhận xuất vật tư sử dụng hoặc xuất bán minibar/buffet — hệ thống tự tính **giá vốn bình quân/xuất kho**.
4. **`Kiểm kê`**: Nhập số đếm thực tế tại kho để hệ thống so với sổ sách.
5. **`Xử lý chênh kho`**: Ghi nhận điều chỉnh thừa/thiếu kho sau kiểm kê có lý do rõ ràng.
6. **`Đảo chứng từ`**: Hủy chứng từ kho nhập nhầm mà vẫn giữ vết kiểm toán.

---

### 9.2. Chi phí vận hành và giá vốn
Mở từ menu trái: **Kho và chi phí → `Chi phí vận hành và giá vốn`**.
Chọn **Tháng** cần quản lý ở góc trên, gồm 3 tab:
1. **Tab `📊 Bảng chi phí tháng`:** Xem tổng hợp hiệu quả tháng (Doanh thu phòng & Dorm phân bổ theo ngày, Tổng chi phí vận hành, Lợi nhuận ước tính) và từng dòng khoản mục chi phí. Khi cuối tháng đã nhập đủ chứng từ, bấm **`Chốt chi phí tháng`**.
2. **Tab `+ Nhập chi thực tế`:** Ghi nhanh các khoản chi vận hành phát sinh có chứng từ (điện, nước, internet, lương, quảng cáo, sửa chữa, nguyên liệu…) theo đúng khoản mục và ngày chi.
3. **Tab `⚙️ Khoản mục & định mức`:** Thêm/sửa/tắt các khoản mục chi phí cố định hoặc biến đổi (theo tháng, theo đêm phòng bán, theo lượt khách) và lịch sử thay đổi định mức theo thời gian.

---

## 10. NHÓM 7 — BÁO CÁO (1 mục) *(Dành cho Quản lý)*

### 10.1. Báo cáo tài chính
Mở từ menu trái: **Báo cáo → `Báo cáo tài chính`**.  
Chọn **Kỳ báo cáo** (Tháng / Quý / Năm) và mốc thời gian, theo dõi đầy đủ:
1. **Hiệu quả vận hành & Lưu trú (tách riêng 26 phòng khách và 8 giường Dorm):**
   - Doanh thu phòng, số đêm bán, **Công suất phòng (%)**, **ADR** (giá bán bình quân/đêm), **RevPAR** (doanh thu trên phòng sẵn bán).
   - Doanh thu Dorm, công suất Dorm, giá bình quân/giường-đêm.
   - Doanh thu dịch vụ ngoài phòng và tổng giảm trừ/chiết khấu.
2. **Cơ cấu kênh bán & Phân tích theo Đoàn / Công ty Tour:** Tỷ trọng doanh thu từng kênh OTA/Trực tiếp và danh sách công nợ từng đoàn.
3. **Tuổi nợ Phải thu khách (AR Aging) & Tuổi nợ Phải trả NCC (AP Aging):** Phân nhóm quá hạn theo số ngày.
4. **Ngân sách so với Thực tế & Dự báo dòng tiền 13 tuần.**
5. **Báo cáo Sổ cái doanh nghiệp (GL):** Kết quả kinh doanh (P&L), Tình hình tài chính (Cân đối kế toán), Lưu chuyển tiền tệ, đồng bộ dữ liệu PMS vào sổ cái, đối chiếu – duyệt – khóa kỳ kế toán và xuất file báo cáo.

---

## 11. NHÓM 8 — HỆ THỐNG (3 mục)

### 11.1. Lịch sử thao tác
Mở từ menu trái: **Hệ thống → `Lịch sử thao tác`**.
- Ghi lại tự động tối đa **300 thao tác gần nhất** (tạo/sửa/xóa đặt phòng, thêm/chốt/hủy đoàn chờ cọc, khôi phục dữ liệu…) kèm thời gian chính xác, người thực hiện và nội dung thay đổi chi tiết (cũ → mới).
- Có bộ lọc theo **Loại thao tác** và **Người xác nhận**, cùng nút xuất file CSV lịch sử.
- **30 mốc sao lưu tự động:** Mỗi khi có thay đổi, app tự lưu 1 mốc dự phòng (tối đa 30 mốc gần nhất). Nếu lỡ tay sửa/xóa nhầm, Quản lý có thể bấm **`Hoàn tác thao tác gần nhất`** hoặc chọn khôi phục đúng mốc trước thời điểm nhầm.

---

### 11.2. Sao lưu và khôi phục *(Dành cho Quản lý)*
Mở từ menu trái: **Hệ thống → `Sao lưu và khôi phục`**.
- **Sao lưu thủ công ra máy tính:** Bấm **`Xuất file sao lưu JSON`** → tải về 1 file `.json` duy nhất chứa trọn vẹn Đặt phòng, Đoàn chờ cọc, Sổ tài chính & Quỹ, Hóa đơn NCC, Giao ca, Chi phí vận hành, Buồng phòng, Sự cố, Sổ cái GL. Nên tải cất vào thư mục Google Drive hoặc ổ D mỗi cuối tuần/cuối tháng.
- **Khôi phục từ file sao lưu:**
  1. Bấm **`Chọn file JSON khôi phục`** và chọn bản sao lưu cần phục hồi.
  2. Màn hình **Xem trước & Kiểm tra đối chiếu** sẽ hiện đầy đủ số đơn, số phiếu thu, số dư quỹ tiền mặt/ngân hàng, số đoàn chờ cọc và cảnh báo (nếu file cũ thiếu phân hệ nào, app sẽ **giữ nguyên dữ liệu hiện có của phân hệ đó, không xóa trắng**).
  3. Kiểm tra đúng → bấm **`Xác nhận khôi phục`**. App tự lưu bản hoàn tác trước khi ghi đè và tự đối soát lại số dư ngay sau khi khôi phục.

---

### 11.3. Quản trị tài khoản *(Duy nhất Tổng quản lý)*
Mở từ menu trái: **Hệ thống → `Quản trị tài khoản`**.
1. **Tạo tài khoản nhân viên mới:** Nhập **Tên đăng nhập** (viết liền không dấu, VD: `letan_ngoc`, `buong_mai`), **Tên hiển thị**, chọn đúng **Vai trò** (`Lễ tân`, `Buồng phòng`, hoặc `Quản lý`), đặt **Mật khẩu** → bấm **`Tạo tài khoản`**.
2. **Đổi mật khẩu / Đổi vai trò:** Bấm nút sửa trên dòng nhân viên đó → cập nhật rồi lưu.
3. **Chặn truy cập (khi nhân viên nghỉ việc):** Bấm **`Chặn / Tạm khóa`** → mọi thiết bị đang đăng nhập bằng tài khoản đó sẽ bị **tự động đăng xuất ngay lập tức** (kể cả điện thoại cá nhân).
4. **Xóa tài khoản:** Bấm **`Xóa`** nếu không còn sử dụng (tài khoản Tổng quản lý mặc định luôn được bảo vệ không thể bị xóa nhầm).

---

## 12. Checklist 1 ca làm việc chuẩn cho nhân viên mới

### Dành cho Lễ tân
1. **Đầu ca (5 phút):**
   - Đăng nhập bằng đúng tài khoản của mình.
   - Vào **`Giao ca lễ tân`** → kiểm đếm tiền mặt trong két → bấm **`Xác nhận nhận ca`** (hoặc **`Mở ca mới`**).
   - Xem thanh KPI **HÔM NAY** trên **`Lịch phòng`** (khách đến, khách đi, Dorm, Buffet T5, ghép giường/EB) và kiểm tra thanh cảnh báo **`Sự cố phòng`** (nếu có).
   - Bấm **`⏳ Chờ cọc`** kiểm tra các đoàn sắp tới hạn cọc trong ngày để nhắn nhắc khách.
2. **Trong ca:**
   - Có nhiều đoàn cùng hỏi phòng chưa cọc → lưu hết bằng **`⏳ Lưu chờ cọc`** vào ô trống.
   - Có đoàn chốt cọc → bấm **`✓ Chọn chốt cọc → Thành phòng`**, sau đó mở đơn lập **Phiếu thu cọc** (chọn đúng Tiền mặt hoặc Chuyển khoản). Nếu có đoàn khác bị trùng phòng → gọi báo khách và dùng **`🔄 Đổi sang phòng trống khác`**.
   - Khách đến → xác nhận nhận phòng, nhập danh sách khách lưu trú (trong **`Điều hành trong ngày`**).
   - Khách trả phòng → kiểm tra phụ thu minibar/dịch vụ, thu nốt công nợ, in **`Bảng kê phòng và đoàn`** nếu khách cần, bấm **`Trả phòng (Check-out)`** để tự phát lệnh dọn cho Buồng phòng.
3. **Cuối ca (5 phút):**
   - Kiểm tra đèn **`● Đồng bộ`** đang màu xanh (mọi phiếu đã lên máy chủ).
   - Vào **`Giao ca lễ tân`** → đếm tiền mặt thực tế trong két → bấm **`Kết ca & Bàn giao két`** chọn nhân viên ca sau.
   - Bấm **`Đăng xuất`** trước khi rời quầy.

### Dành cho Buồng phòng
1. Đăng nhập tài khoản Buồng phòng → xem ngay tab **`🧹 Công việc dọn phòng`**.
2. Kiểm tra ghi chú **`Ghép giường`** / **`Extra bed`** trên từng phòng trước khi vào dọn.
3. Bấm **`Bắt đầu dọn`** khi vào phòng. Nếu phát hiện hỏng hóc → bấm tab **`⚠️ Sự cố phòng`** → **`+ Báo sự cố phòng`** kèm ảnh chụp ngay.
4. Dọn xong → bấm **`Hoàn tất dọn phòng`** → chụp ảnh nghiệm thu phòng sạch → bấm **`Xác nhận đã dọn sạch`**.

### Dành cho Quản lý (cuối ngày / cuối kỳ)
1. Cuối ngày: Vào **`Sổ quỹ`** kiểm đếm tiền mặt & đối chiếu ngân hàng → vào **`Chốt sổ quỹ ngày`** kiểm tra 0 vướng mắc rồi bấm chốt.
2. Định kỳ: Vào **`Đối soát ngân hàng và bảng kê OTA hiện có`** ghép sao kê; vào **`Nhập – xuất – tồn kho`** & **`Chi phí vận hành và giá vốn`** kiểm tra giá vốn; vào **`Đại lý tour`** đối chiếu công nợ đại lý; vào **`Sao lưu và khôi phục`** tải 1 bản JSON dự phòng mỗi tuần.

---

## 13. Xử lý nhanh các tình huống & sự cố thường gặp

| Tình huống gặp phải | Nguyên nhân & Cách xử lý nhanh |
|---|---|
| **Hiện thanh đỏ "Mất kết nối máy chủ — dữ liệu CHƯA được lưu"** | Mạng Wi-Fi/4G đang gián đoạn. **Không tắt trình duyệt / không đóng form** (nội dung đang gõ vẫn được giữ nguyên). Kết nối lại Wi-Fi/4G đến khi đèn **`● Đồng bộ`** chuyển xanh rồi bấm **Lưu** lại. |
| **Thu tiền nhưng bị rớt mạng đúng lúc bấm Lưu** | App sẽ hiện cảnh báo **`Đang xác minh giao dịch`**. **Tuyệt đối không bấm tạo phiếu mới tay!** Khi có mạng trở lại, bấm nút xác minh/thử lại — app tự kiểm tra theo mã giao dịch gốc để **không bao giờ ghi trùng 2 phiếu thu**. |
| **Bấm lưu đặt phòng báo "Phòng đã có khách" hoặc "Vừa được cập nhật ở thiết bị khác"** | Có nhân viên khác vừa đặt hoặc sửa phòng đó trước bạn vài giây. Xem tên khách đang chiếm phòng trên thông báo, chọn phòng trống khác rồi lưu lại. |
| **Bấm Chốt cọc 1 chạm báo "Trùng phòng"** | Một trong các phòng của đoàn chờ vừa có người đặt trước. Bấm **`🔄 Đổi sang phòng trống khác`** để đổi phòng bị trùng sang phòng trống rồi bấm chốt lại (app không bao giờ chốt nửa chừng gây thiếu phòng cho đoàn). |
| **Không thấy mục Sổ quỹ, Báo cáo, Sao lưu hoặc Quản trị tài khoản** | Đúng theo phân quyền vai trò! Tài khoản Lễ tân/Buồng phòng tự ẩn các mục tài chính quản trị. Liên hệ **Quản lý** hoặc **Tổng quản lý** nếu cần tra cứu. |
| **Bấm mở biểu tượng app ngoài màn hình nhưng chưa thấy tính năng mới** | Đảm bảo có mạng Internet, chờ thanh thông báo bản mới hiện ra rồi bấm cập nhật (hoặc tải lại trang `Ctrl + F5` trên máy tính / đóng hẳn app mở lại trên điện thoại). |
| **Lỡ sửa hoặc xóa nhầm 1 đặt phòng** | Báo ngay Quản lý vào **`Hệ thống → Lịch sử thao tác`** xem lại dữ liệu cũ hoặc dùng nút **`Hoàn tác gần nhất`** để khôi phục lại ngay. |
