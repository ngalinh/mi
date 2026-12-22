'use strict';
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

module.exports = {
  port: parseInt(process.env.LOCAL_PORT || '8090', 10),
  apiKey: process.env.API_KEY || '',
  // Bắt buộc có API_KEY (fail-closed) khi production / REQUIRE_API_KEY=true. Dev vẫn chạy được khi trống.
  requireApiKey: String(process.env.REQUIRE_API_KEY || '').toLowerCase() === 'true'
    || process.env.NODE_ENV === 'production',
  // Trang quản lý Zalo. Trước đây dùng Salework (zalo.salework.net), nay chuyển sang
  // Zalo Basso (self-hosted, giao diện Vuetify giống Salework) — giống hệt Xeko. Vẫn cho
  // override qua SALEWORK_URL nếu muốn quay lại salework.net.
  saleworkUrl: process.env.SALEWORK_URL || 'https://zalo.basso.vn',
  // Trang chat ban đầu; tái dùng trang đang mở cho các khách tiếp theo.
  // Ưu tiên SALEWORK_CHAT_URL; nếu không có thì suy ra từ SALEWORK_URL (+ "/chat").
  saleworkChatUrl: process.env.SALEWORK_CHAT_URL
    || `${(process.env.SALEWORK_URL || 'https://zalo.basso.vn').replace(/\/+$/, '')}/chat`,
  // Tài khoản Zalo (trong Salework/Basso) chọn trước khi gửi, khi 1 login có nhiều Zalo.
  // Để trống = dùng account đang active. Điền đúng TÊN như hiện trong dropdown.
  defaultZaloAccount: process.env.DEFAULT_ZALO_ACCOUNT || '',
  // URL trang đăng nhập (có thể khác trang chat). Mặc định dùng luôn saleworkUrl.
  saleworkLoginUrl: process.env.SALEWORK_LOGIN_URL || process.env.SALEWORK_URL || 'https://zalo.basso.vn',
  // Thông tin ĐĂNG NHẬP TỰ ĐỘNG vào Zalo Basso, DÙNG CHUNG cho MỌI profile (tất cả profile Zalo
  // của nhân viên đăng nhập qua CÙNG 1 tài khoản ZaloCRM). Ưu tiên hơn tài khoản riêng trong store.
  // Phải cấu hình đủ cả cặp; chỉ dùng cặp riêng khi cả hai biến chung đều trống.
  // Zalo Basso chỉ giữ session ~1 tuần nên khi phát hiện form đăng nhập, runner tự điền tài khoản
  // + mật khẩu này rồi bấm "Đăng nhập". Không có cặp chung/riêng = đăng nhập thủ công.
  saleworkLoginUser: process.env.SALEWORK_LOGIN_USER || '',
  saleworkLoginPass: process.env.SALEWORK_LOGIN_PASS || '',
  // Session checks run on demand during sends or explicit account checks.
  // --- Facebook (báo hàng qua Messenger khi khách không dùng Zalo) ---
  // Trang mở khi ĐĂNG NHẬP Facebook (giống Xeko: mở facebook.com rồi NV đăng nhập tay, lưu session).
  facebookLoginUrl: process.env.FACEBOOK_LOGIN_URL || 'https://www.facebook.com/',
  // Trang mở khi GỬI tin / KIỂM TRA đăng nhập (Messenger inbox — có sẵn ô "Search Messenger").
  facebookChatUrl: process.env.FACEBOOK_CHAT_URL || 'https://www.facebook.com/messages/',
  headless: String(process.env.HEADLESS || 'false').toLowerCase() === 'true',
  // Làm chậm mỗi thao tác (ms) — chỉ để dễ nhìn khi debug. Đặt 0 khi chạy thật cho nhanh.
  slowMo: parseInt(process.env.SLOW_MO || '0', 10),
  // Giữ trình duyệt và tài khoản đã chọn cho khách tiếp theo. Đặt true để đóng sau gửi.
  closeAfterSend: String(process.env.CLOSE_AFTER_SEND || 'false').toLowerCase() === 'true',
  // CHẾ ĐỘ TEST: chỉ gửi thật tới các số trong TEST_PHONES; số khác bị chặn (không gửi)
  testMode: String(process.env.TEST_MODE || 'false').toLowerCase() === 'true',
  testPhones: (process.env.TEST_PHONES || '').split(',').map((s) => s.trim()).filter(Boolean),
  // Nơi lưu session đăng nhập Salework theo từng "profile" (account zalo)
  dataDir: path.join(__dirname, '..', 'playwright-data'),
  screenshotDir: path.join(__dirname, '..', 'screenshots'),
  // File lưu danh sách tài khoản Zalo (key, name, saleworkName, proxy) — quản lý qua /api/accounts.
  zaloAccountsFile: path.join(__dirname, '..', 'config', 'zalo-accounts.json'),
  // File override chế độ TEST an toàn (testMode + testPhones) — chỉnh qua UI /api/test-mode,
  // có hiệu lực NGAY không cần restart. Chưa có file -> dùng TEST_MODE/TEST_PHONES trong .env.
  testModeFile: path.join(__dirname, '..', 'config', 'test-mode.json'),
  // --- Tự tạo mã QR chuyển khoản sau khi báo hàng (xem shared/qrPayment.js) ---
  // Mặc định TẮT: bật `true` chỉ sau khi đã test tay trên máy runner thật (xem README).
  qrPayment: {
    enabled: String(process.env.QR_PAYMENT_ENABLED || 'false').toLowerCase() === 'true',
    // Chỉ tự gửi QR cho khoản DƯỚI mức này (VND).
    maxAmount: parseInt(process.env.QR_PAYMENT_MAX_AMOUNT || '5000000', 10),
    // Khoản QUÁ NHỎ (<= mức này) không đáng tạo QR -> bỏ qua (vd "Còn lại: 2,500").
    minAmount: parseInt(process.env.QR_PAYMENT_MIN_AMOUNT || '10000', 10),
    // JSON: { "<tên account Zalo trong dropdown>": { "<Nhóm khách>": "<Tài khoản nhận>" } }
    // vd: {"Zalo Linh":{"Sỉ vừa":"MB - NL - 311199011"}}
    bankAccountMap: (() => {
      try { return JSON.parse(process.env.QR_PAYMENT_BANK_MAP || '{}'); }
      catch { return {}; }
    })(),
    // File override (chỉnh qua UI Cài đặt -> Test QR, PUT /api/qr-bank-map) — ưu tiên hơn
    // QR_PAYMENT_BANK_MAP ở trên, có hiệu lực NGAY không cần restart. Xem bankMapStore.js.
    bankMapFile: path.join(__dirname, '..', 'config', 'qr-bank-map.json'),
    // File override bật/tắt (chỉnh qua UI Cài đặt -> Chế độ, PUT /api/qr-enabled) — ưu tiên
    // hơn QR_PAYMENT_ENABLED ở trên, có hiệu lực NGAY không cần restart. Xem qrEnabledStore.js.
    enabledFile: path.join(__dirname, '..', 'config', 'qr-enabled.json'),
    // SĐT LOẠI TRỪ: không tự tạo QR cho các số này dù QR chuyển khoản đang bật (tin báo hàng
    // vẫn gửi bình thường). File override (UI Cài đặt -> Chế độ, PUT /api/qr-exclude-phones) —
    // ưu tiên hơn QR_EXCLUDE_PHONES trong .env. Xem qrExcludePhonesStore.js.
    excludePhones: (process.env.QR_EXCLUDE_PHONES || '').split(',').map((s) => s.trim()).filter(Boolean),
    excludePhonesFile: path.join(__dirname, '..', 'config', 'qr-exclude-phones.json'),
  },
};
