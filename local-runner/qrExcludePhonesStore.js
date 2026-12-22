'use strict';
const fs = require('fs');
const path = require('path');
const config = require('./config');
const { normPhones } = require('./testModeStore');

/**
 * Danh sách SĐT LOẠI TRỪ — không tự tạo mã QR chuyển khoản cho các số này, dù QR chuyển khoản
 * đang bật. Tin báo hàng vẫn gửi bình thường, chỉ riêng bước tạo QR bị bỏ qua. Chỉnh runtime
 * qua UI (Cài đặt -> Chế độ) thay vì sửa .env + restart, giống qrEnabledStore.js.
 *
 * Nguồn giá trị:
 *   1) File override config/qr-exclude-phones.json (do UI ghi qua PUT /api/qr-exclude-phones) — ưu tiên.
 *   2) Chưa có file -> lấy mặc định từ .env (QR_EXCLUDE_PHONES).
 *
 * Đọc lại file mỗi lần get() nên chỉnh trên UI có hiệu lực NGAY cho lần gửi kế tiếp.
 */

function envDefaults() {
  return { excludePhones: normPhones(config.qrPayment.excludePhones) };
}

function get() {
  try {
    if (fs.existsSync(config.qrPayment.excludePhonesFile)) {
      const obj = JSON.parse(fs.readFileSync(config.qrPayment.excludePhonesFile, 'utf8'));
      if (obj && typeof obj === 'object' && obj.excludePhones !== undefined) {
        return { excludePhones: normPhones(obj.excludePhones) };
      }
    }
  } catch {
    /* file hỏng -> quay về mặc định .env, tránh crash */
  }
  return envDefaults();
}

/** @param {string|string[]} excludePhones */
function set(excludePhones) {
  const next = { excludePhones: normPhones(excludePhones) };
  const dir = path.dirname(config.qrPayment.excludePhonesFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(config.qrPayment.excludePhonesFile, JSON.stringify(next, null, 2));
  return next;
}

module.exports = { get, set };
