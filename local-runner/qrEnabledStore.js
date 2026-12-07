'use strict';
const fs = require('fs');
const path = require('path');
const config = require('./config');

/**
 * Bật/tắt tự tạo mã QR chuyển khoản sau khi báo hàng — CÓ THỂ chỉnh runtime qua UI (Cài đặt ->
 * Chế độ) thay vì sửa .env + restart, giống testModeStore.js.
 *
 * Nguồn giá trị:
 *   1) File override config/qr-enabled.json (do UI ghi qua PUT /api/qr-enabled) — ưu tiên.
 *   2) Chưa có file -> lấy mặc định từ .env (QR_PAYMENT_ENABLED).
 *
 * Đọc lại file mỗi lần get() nên chỉnh trên UI có hiệu lực NGAY cho lần gửi kế tiếp.
 */

function get() {
  try {
    if (fs.existsSync(config.qrPayment.enabledFile)) {
      const obj = JSON.parse(fs.readFileSync(config.qrPayment.enabledFile, 'utf8'));
      if (obj && typeof obj === 'object' && obj.enabled !== undefined) return { enabled: !!obj.enabled };
    }
  } catch {
    /* file hỏng -> quay về mặc định .env, tránh crash */
  }
  return { enabled: config.qrPayment.enabled };
}

function set(enabled) {
  const next = { enabled: !!enabled };
  const dir = path.dirname(config.qrPayment.enabledFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(config.qrPayment.enabledFile, JSON.stringify(next, null, 2));
  return next;
}

module.exports = { get, set };
