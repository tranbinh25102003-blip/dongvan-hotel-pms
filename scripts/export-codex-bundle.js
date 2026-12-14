#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const rootDir = path.resolve(__dirname, "..");
const outPath = path.join(rootDir, "CODEX_FULL_AUDIT_BUNDLE.md");

const FILES_TO_BUNDLE = [
  { rel: "package.json", lang: "json", desc: "Scripts kiểm thử & cấu hình project (zero external dependencies)" },
  { rel: "AGENTS.md", lang: "markdown", desc: "Quy chuẩn bất biến nghiệp vụ khách sạn, quy tắc an toàn & rollback" },
  { rel: "pms-core.js", lang: "javascript", desc: "LÕI PHẦN MỀM (UMD Domain Engine): phòng, ngày, thanh toán, chống trùng, khóa lạc quan, idempotency, bảo mật, backup/rollback, audit log" },
  { rel: "app.js", lang: "javascript", desc: "UI Controller: lịch tháng, modal phòng thường, modal 8-slot Dorm, báo cáo ngày, Health Check, Event Delegation, cross-tab sync, 00:00 watcher" },
  { rel: "index.html", lang: "html", desc: "Giao diện DOM offline desktop (110+ ID được kiểm tra khớp 100% với app.js)" },
  { rel: "styles.css", lang: "css", desc: "Toàn bộ CSS giao diện, bảng lưới, sticky header/column/footer, color badges, responsive" },
  { rel: "scripts/check.js", lang: "javascript", desc: "Bộ phân tích tĩnh: cú pháp, mẫu bảo mật cấm, đối chiếu DOM ID, seed audit" },
  { rel: "tests/pms-core.test.js", lang: "javascript", desc: "21 automated regression tests (7 suites) bằng Node 22 built-in node:test" },
  { rel: ".github/workflows/ci.yml", lang: "yaml", desc: "GitHub Actions CI pipeline" }
];

function getGitMeta() {
  try {
    const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: rootDir, encoding: "utf8" }).trim();
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: rootDir, encoding: "utf8" }).trim();
    const log = execFileSync("git", ["log", "--oneline", "-n", "5"], { cwd: rootDir, encoding: "utf8" }).trim();
    return { commit, branch, log };
  } catch {
    return { commit: "unknown", branch: "unknown", log: "N/A" };
  }
}

function withLineNumbers(content) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const pad = String(lines.length).length;
  return lines.map((line, idx) => `${String(idx + 1).padStart(pad, " ")} | ${line}`).join("\n");
}

function buildBundle() {
  const git = getGitMeta();
  const generatedAt = new Date().toISOString();

  const fileStats = FILES_TO_BUNDLE.map((f) => {
    const abs = path.join(rootDir, f.rel);
    const content = fs.readFileSync(abs, "utf8");
    const lines = content.replace(/\r\n/g, "\n").split("\n").length;
    const bytes = Buffer.byteLength(content, "utf8");
    return { ...f, content, lines, bytes };
  });

  const totalLines = fileStats.reduce((sum, f) => sum + f.lines, 0);
  const totalBytes = fileStats.reduce((sum, f) => sum + f.bytes, 0);

  const sections = [];

  sections.push(`# GÓI TỔNG HỢP MÃ NGUỒN & KIỂM TOÁN LÕI — GỬI CODEX (ROUND-TRIP AUDIT PACKAGE)

> **Dự án:** Hệ thống Đặt phòng Thủ công — **Dongvan Ville du H'mong Hotel**
> **Phiên bản:** \`v1.1.0\` | **Git Branch:** \`${git.branch}\` | **Git Commit:** \`${git.commit}\`
> **Thời điểm xuất gói:** \`${generatedAt}\`
> **Tổng mã nguồn đính kèm:** ${fileStats.length} files · ${totalLines.toLocaleString("en-US")} dòng · ${(totalBytes / 1024).toFixed(1)} KB (đầy đủ 100% kèm số dòng chính xác; riêng \`logo.jpg\` là file ảnh nhị phân 109 KB của khách sạn).

---

## 1. CHỈ THỊ VAI TRÒ & MỤC TIÊU CHO CODEX

Bạn (**Codex**) đang thực hiện một vòng **Code Audit chuyên sâu & Thiết kế Nâng cấp Lõi Phần Mềm (Core Engine Deep Review & Upgrade Spec)** cho ứng dụng quản lý phòng khách sạn này.

**Quy trình phối hợp khép kín (Round-Trip Workflow):**
1. Bạn đọc toàn bộ mã nguồn đầy đủ ở **Phần 6** bên dưới (có số dòng chính xác từng file).
2. Bạn rà soát **mọi lỗi còn sót, lỗ hổng biên (edge cases), rủi ro hỏng dữ liệu, lỗi nghiệp vụ PMS, lỗi hiệu năng/UI/CSS/a11y** và đề xuất **nâng cấp kiến trúc lõi (\`pms-core.js\`) + trải nghiệm lễ tân (\`app.js\` / \`index.html\` / \`styles.css\`)**.
3. Bạn **xuất ra MỘT file báo cáo phản hồi chuẩn tên \`CODEX_AUDIT_RETURN.md\`** theo đúng khuôn mẫu ở **Phần 5** để người dùng gửi ngược lại cho **Antigravity** triển khai trực tiếp vào repo, chạy kiểm thử hồi quy (\`npm run verify\`), và đồng bộ lại toàn bộ bản chạy thực tế.

> **QUAN TRỌNG:** Chỉ báo cáo lỗi/rủi ro **xác minh được từ mã nguồn bên dưới** kèm đúng tên file và số dòng. Không bịa đặt lỗi không tồn tại và không đề xuất viết lại toàn bộ dự án sang framework nặng nếu không cần thiết (ứng dụng ưu tiên **zero-dependency offline-first**, mở là chạy ngay trên máy lễ tân).

---

## 2. BẤT BIẾN NGHIỆP VỤ KHÁCH SẠN (BẮT BUỘC GIỮ NGUYÊN 100%)

1. **Tổng quy mô cố định:** **26 phòng khách** trên 4 tầng ngủ + **1 phòng Dorm nội bộ (\`DORM\`, 4 giường tầng = 8 chỗ ngủ cho HDV & lái xe)** + **Tầng 5 Buffet sáng**:
   - **Tầng 1:** \`101, 107\` (Double, View thung lũng); \`102, 104, 106\` (Twins, View núi); \`DORM\` (Dorm nội bộ, 8 slot độc lập Slot 1–8).
   - **Tầng 2:** \`201, 205\` (Family, View thung lũng); \`202, 206\` (Twins, View núi); \`203\` (Twins, View thung lũng); \`204\` (Triple, View núi); \`207\` (Double, View thung lũng).
   - **Tầng 3:** \`301, 305\` (Family, View thung lũng); \`302, 306\` (Double, View núi); \`303\` (Twins, View thung lũng); \`304\` (Triple, View núi); \`307\` (Double, View thung lũng).
   - **Tầng 4:** \`401, 405, 407\` (Double, View thung lũng); \`402, 406\` (Twins, View núi); \`403\` (Twins, View thung lũng); \`404\` (Family, View núi).
2. **Ghép giường (\`mergeBed\`):** Chỉ phòng \`Twins\` mới được ghép giường; huy hiệu chữ \`G\` phải giữ **màu đỏ nổi bật (\`#dc2626\`)**.
3. **Kênh đặt phòng (7 kênh):** \`booking\`, \`agoda\`, \`airbnb\`, \`walkin\`, \`tour\`, \`zalo\`, \`other\`.
   - Khi chọn app mặc định: **không hiện** ô nhập tên nền tảng ở dưới; chỉ khi chọn \`other\` mới hiện.
   - Khi chọn \`tour\`: hiện thêm **Tên tour** (\`tourName\`) và **Mã đặt phòng** (\`bookingCode\`).
   - Tất cả app & khách lẻ đều có **Mã đặt phòng** (\`bookingCode\`).
4. **Hiển thị lịch & giao diện đã chốt với chủ khách sạn:**
   - Ô trống luôn có lưới viền rõ + dấu \`+\` + chữ \`Trống\` (Dorm hiện \`+ Trống X/8\`).
   - Ô đã đặt hiển thị rõ nguồn đặt, tên khách và **thông tin thanh toán ngay trong ô vuông**.
   - Dorm có **bảng chọn 8 slot độc lập riêng** trong modal Dorm.
   - Logo khách sạn \`logo.jpg\` trên header, hiển thị rõ **thứ + ngày/tháng/năm hôm nay**, và dòng thống kê cuối bảng (\`tfoot\`) **nền trắng đặc** không bị xuyên chữ.

---

## 3. TRẠNG THÁI HIỆN TẠI & LỊCH SỬ GIT

- **Lệnh kiểm thử hiện có:** \`npm run verify\` (= \`node scripts/check.js && node --test tests/*.test.js\`).
- **Kết quả kiểm thử gần nhất:** **100% PASS** — Static Analysis OK (0 mẫu cấm, 110 DOM IDs khớp), **21/21 regression tests PASS** trong ~223–231ms, benchmark 1.000 đơn hoàn tất trong ~36ms.
- **Git log gần nhất:**
\`\`\`text
${git.log}
\`\`\`

### Bảng tổng hợp các file trong gói này
| # | File | Số dòng | Kích thước | Vai trò |
|---:|---|---:|---:|---|
${fileStats.map((f, i) => `| ${i + 1} | \`${f.rel}\` | ${f.lines} | ${(f.bytes / 1024).toFixed(1)} KB | ${f.desc} |`).join("\n")}

---

## 4. TRỌNG TÂM CẦN CODEX RÀ SOÁT SÂU & ĐỀ XUẤT NÂNG CẤP LÕI

Đề nghị Codex tập trung "mổ xẻ" 6 nhóm kỹ thuật sau trên mã nguồn đính kèm:

1. **Độ kín kẽ của Lõi \`pms-core.js\`:**
   - Edge cases ngày tháng, chuyển múi giờ / DST, \`diffNights\`, lọc khoảng ngày vắt ngang năm (\`2026-12-30\` → \`2027-01-03\`), đơn có check-in ngày 31 khi chuyển tháng.
   - Logic \`createBookingStore\`: race condition giữa \`refreshLatest\`, \`saveBooking\`, \`deleteBooking\`, \`rollbackLastChange\`, giới hạn kích thước \`localStorage\` (5MB), hành vi khi \`BACKUP_KEY\` cũ hơn hoặc trùng dữ liệu hỏng, xử lý \`idempotencyKey\` khi sửa/tạo lại liên tiếp.
   - Logic Dorm 8 slot: trường hợp sửa một đơn Dorm nhiều đêm (mở rộng/thu hẹp ngày hoặc đổi tập \`dormBeds\`), dữ liệu cũ/nhập tay có \`dormBeds\` bất thường, tính công suất & doanh thu Dorm so với 26 phòng chính.
   - Kế toán & thanh toán: làm tròn số tiền VND, đơn giá 0đ (phòng tặng/nội bộ Dorm), xử lý đổi trạng thái tab thanh toán (\`paid\` / \`deposit\` / \`unpaid\`) trên UI vs core, hoàn cọc/hủy đơn (cancellation workflow).
2. **Lỗi tiềm ẩn trong \`app.js\` (UI Controller & State Sync):**
   - Đồng bộ \`state\` sau khi tab khác ghi dữ liệu khi người dùng đang mở modal sửa đơn.
   - Hành vi lưu/khôi phục bản nháp \`sessionStorage\` (\`DRAFT_KEY\`): có bị dính nháp cũ sang phòng/ngày khác hoặc khi mở modal xem/sửa đơn cũ không?
   - Event delegation trên bảng lịch, Dorm modal, filter chips, keyboard navigation (Escape/Enter), focus trap, double-binding hoặc memory leak.
   - Xuất CSV / Sao lưu JSON / Khôi phục JSON: mã hóa UTF-8 BOM cho Excel trên Windows, tên file theo ngày, thông báo lỗi rõ cho lễ tân.
3. **HTML & CSS (\`index.html\`, \`styles.css\`):**
   - Lỗi sticky header / sticky first column / sticky \`tfoot\` trên Chrome/Safari/Edge, z-index chồng lấn giữa modal, tooltip, toast, dropdown.
   - Khả năng dùng thực tế trên màn hình 1366×768 (máy lễ tân phổ biến), tablet ngang và mobile.
4. **Bảo mật & Toàn vẹn dữ liệu:**
   - Kiểm tra lại toàn bộ vị trí gán \`innerHTML\` / \`dataset\` / \`onclick\` xem còn đường lọt XSS hoặc DOM injection nào không.
   - Kiểm tra độ chặt của \`stripDangerousKeys\`, \`validateAndSanitizeImport\`, \`sanitizeCsvCell\` (kể cả ký tự tab/CR/LF hoặc khoảng trắng đầu ô trước \`=\`, \`+\`, \`-\`, \`@\`).
5. **Nâng cấp Lõi phần mềm (Core Architecture Upgrades):**
   - Đề xuất nâng cấp \`pms-core.js\` để sẵn sàng cho:
     - **Báo cáo Buffet sáng Tầng 5** tự động theo ngày (tách khách 26 phòng vs HDV/lái xe Dorm).
     - **Chuyển phòng nhanh (Move Room) & Đổi ngày an toàn** có hàm gợi ý phòng trống cùng/khác hạng.
     - **Hủy phòng giữ lịch sử (Soft Cancel / Status: confirmed | checked_in | checked_out | cancelled)** thay vì xóa mất dấu vết tiền cọc (hoặc tách rõ Hủy đơn vs Xóa nhầm).
     - **Bảng giá niêm yết theo hạng phòng & Extra Bed** + tự động gợi ý tổng tiền.
     - **Storage Adapter Interface chuẩn hóa (Async-ready Repository Pattern)** để sau này chỉ cần cắm Backend API / SQLite / PostgreSQL mà không phải sửa \`app.js\`.
6. **Lỗ hổng bộ kiểm thử (\`tests/pms-core.test.js\` & \`scripts/check.js\`):**
   - Những kịch bản biên nào chưa được test? Đề xuất danh sách test case mới cụ thể (có input & expected output).

---

## 5. ĐỊNH DẠNG FILE TRẢ VỀ BẮT BUỘC (\`CODEX_AUDIT_RETURN.md\`)

Để **Antigravity** có thể đọc, thẩm định và triển khai chính xác 100% các phát hiện & nâng cấp của bạn, hãy xuất toàn bộ kết quả của bạn dưới dạng **1 file Markdown duy nhất tên \`CODEX_AUDIT_RETURN.md\`** theo đúng cấu trúc sau:

\`\`\`markdown
# CODEX_AUDIT_RETURN — KẾT QUẢ RÀ SOÁT LỖI & ĐẶC TẢ NÂNG CẤP LÕI (v1.1.0 -> v1.2.0)

## 1. TÓM TẮT ĐÁNH GIÁ TỔNG QUAN
- Điểm mạnh đã xác minh: ...
- Rủi ro lớn nhất còn tồn tại: ...
- Khuyến nghị thứ tự triển khai (Phase 1 / Phase 2): ...

## 2. DANH SÁCH LỖI PHÁT HIỆN (PHÂN LOẠI P0 / P1 / P2 / P3)
Với MỖI lỗi, bắt buộc ghi đủ 6 trường:
### [BUG-01] [P0|P1|P2|P3] Tiêu đề ngắn gọn
- **File & Dòng:** \`pms-core.js:L123-L145\`
- **Mô tả & Nguyên nhân gốc:** ...
- **Cách tái hiện (Repro):** ...
- **Tác động nghiệp vụ khách sạn:** ...
- **Đề xuất sửa chính xác (kèm code/pseudocode hoặc unified diff):** ...
- **Regression test cần bổ sung:** ...

## 3. ĐỀ XUẤT NÂNG CẤP LÕI PHẦN MỀM (CORE UPGRADES)
Với MỖI nâng cấp (ví dụ UPGRADE-01, UPGRADE-02...):
### [UPGRADE-01] Tên hạng mục nâng cấp
- **Mục tiêu & Giá trị thực tế cho lễ tân:** ...
- **Thay đổi Schema / Storage (đảm bảo tương thích ngược với dữ liệu v1.1.0):** ...
- **API mới trong \`pms-core.js\` (tên hàm, tham số, giá trị trả về, mã lỗi):** ...
- **Thay đổi UI trong \`index.html\` / \`styles.css\` / \`app.js\`:** ...
- **Tiêu chí nghiệm thu (Acceptance Criteria):** ...

## 4. CODE PATCH / DIFF ĐỀ XUẤT CHI TIẾT (TÙY CHỌN NHƯNG KHUYẾN KHÍCH)
(Cung cấp các đoạn code mẫu hoặc unified diff rõ ràng cho từng file cần sửa để Antigravity đối chiếu và tích hợp nhanh.)

## 5. DANH SÁCH TEST CASES MỚI CẦN BỔ SUNG
(Liệt kê chi tiết từng test case cho \`tests/pms-core.test.js\` và rule kiểm tra mới cho \`scripts/check.js\`.)

## 6. CHECKLIST XÁC MINH CHO ANTIGRAVITY SAU KHI SỬA
- [ ] ...
\`\`\`

---

## 6. TOÀN BỘ MÃ NGUỒN ĐẦY ĐỦ (KÈM SỐ DÒNG CHÍNH XÁC)
`);

  for (const f of fileStats) {
    sections.push(`
### FILE: \`${f.rel}\` (${f.lines} dòng · ${(f.bytes / 1024).toFixed(1)} KB)
> ${f.desc}

\`\`\`${f.lang}
${withLineNumbers(f.content)}
\`\`\`
`);
  }

  const finalOutput = sections.join("\n");
  fs.writeFileSync(outPath, finalOutput, "utf8");
  const outBytes = Buffer.byteLength(finalOutput, "utf8");
  const outLines = finalOutput.split("\n").length;
  console.log(`Generated ${outPath}`);
  console.log(`Total size: ${(outBytes / 1024).toFixed(1)} KB (${outLines} lines) across ${fileStats.length} source files.`);
}

buildBundle();
