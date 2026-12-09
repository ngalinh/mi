'use strict';
const fs = require('fs');
const path = require('path');
const config = require('./config');

/**
 * Bảng tra "tài khoản Zalo + Nhóm khách -> Tài khoản nhận" cho tính năng tự tạo mã QR chuyển
 * khoản (xem salework.js: sendQrPayment). Chỉnh runtime qua UI (Cài đặt -> Test QR) thay vì sửa
 * .env + restart — giống testModeStore.js.
 *
 * Nguồn giá trị:
 *   1) File override config/qr-bank-map.json (do UI ghi qua PUT /api/qr-bank-map) — ưu tiên.
 *   2) Chưa có file -> lấy mặc định từ .env (QR_PAYMENT_BANK_MAP, JSON).
 *
 * Lưu dạng MẢNG rows [{account, nhomKhach, bankAccount}] để UI dễ thêm/sửa/xoá từng dòng;
 * asMap() gộp lại thành map lồng {account:{nhomKhach:bankAccount}} để tra cứu lúc gửi.
 */

function envDefaultRows() {
  const map = config.qrPayment.bankAccountMap || {};
  const rows = [];
  for (const account of Object.keys(map)) {
    for (const nhomKhach of Object.keys(map[account] || {})) {
      rows.push({ account, nhomKhach, bankAccount: map[account][nhomKhach] });
    }
  }
  return rows;
}

function normalizeRows(input) {
  if (!Array.isArray(input)) return [];
  return input
    .map((r) => ({
      account: String((r && r.account) || '').trim(),
      nhomKhach: String((r && r.nhomKhach) || '').trim(),
      bankAccount: String((r && r.bankAccount) || '').trim(),
    }))
    .filter((r) => r.account && r.nhomKhach && r.bankAccount);
}

function get() {
  try {
    if (fs.existsSync(config.qrPayment.bankMapFile)) {
      const rows = JSON.parse(fs.readFileSync(config.qrPayment.bankMapFile, 'utf8'));
      if (Array.isArray(rows)) return normalizeRows(rows);
    }
  } catch {
    /* file hỏng -> quay về mặc định .env, tránh crash */
  }
  return envDefaultRows();
}

/** Ghi đè TOÀN BỘ bảng (UI gửi nguyên mảng rows đã sửa). @returns {Array} rows sau khi lưu. */
function set(rows) {
  const next = normalizeRows(rows);
  const dir = path.dirname(config.qrPayment.bankMapFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(config.qrPayment.bankMapFile, JSON.stringify(next, null, 2));
  return next;
}

/** Map lồng {account:{nhomKhach:bankAccount}} để tra cứu lúc gửi (xem salework.js). Mỗi dòng có
 * thể gán CHO NHIỀU nhóm khách (UI lưu nhomKhach dạng "CTV, Sỉ nhỏ") -> tách ra, mỗi nhóm thành
 * 1 key riêng trong map, cùng trỏ về bankAccount của dòng đó. */
function asMap() {
  const map = {};
  for (const r of get()) {
    if (!map[r.account]) map[r.account] = {};
    for (const nhomKhach of r.nhomKhach.split(',').map((s) => s.trim()).filter(Boolean)) {
      map[r.account][nhomKhach] = r.bankAccount;
    }
  }
  return map;
}

module.exports = { get, set, asMap, normalizeRows };
