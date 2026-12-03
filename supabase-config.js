/* ==========================================================================
   Dongvan Ville du H'mong Hotel PMS — Supabase Cloud Configuration
   Kết nối trực tiếp tới dự án Supabase của Dongvan Ville du H'mong Hotel.
   Dữ liệu khách hàng được bảo vệ bởi Supabase Auth + Row Level Security (RLS);
   khách chưa đăng nhập KHÔNG thể đọc/ghi dữ liệu dù có publishable key.
   ========================================================================== */

window.PMS_SUPABASE_CONFIG = {
  url: "https://ywhyelqkoursxrhtkgmr.supabase.co",
  anonKey: "sb_publishable_aaY4_HdPqDpHR9EsJ9g3IA_Zi-WtBzm",
  hotelEmail: "dongvanvilleduhmong@gmail.com",
  emailFunctionUrl: "https://ywhyelqkoursxrhtkgmr.supabase.co/functions/v1/send-booking-email"
};
