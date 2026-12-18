'use strict';

/**
 * Trích số tiền cần thanh toán từ nội dung báo hàng, để tự tạo mã QR chuyển khoản.
 *
 * Nội dung báo hàng dùng 1 trong 3 mẫu (không trộn lẫn trong cùng 1 đơn):
 *   - "Còn lại: 331,003"
 *   - "Công nợ hàng đã về VN: 2,651,135" (khác dòng "Công nợ hàng chưa về VN" — không khớp vì thiếu "đã")
 *   - "Tổng công nợ (...): 122,500" — CHỈ khi đơn không có 2 dòng trên (không tách đã/chưa về VN),
 *     đây là dòng DUY NHẤT có số tiền -> dùng tạm, xếp ƯU TIÊN THẤP NHẤT (thử sau cùng) để không
 *     che mất dòng "Công nợ hàng đã về VN" cụ thể hơn khi đơn có cả 2.
 */

const AMOUNT_PATTERNS = [
  /còn lại\s*:\s*([\d.,]+)/i,
  /công nợ hàng đã về vn\s*:\s*([\d.,]+)/i,
  /tổng công nợ\s*(?:\([^)]*\))?\s*:\s*([\d.,]+)/i,
];

/**
 * @param {string} message - nội dung báo hàng (ND báo hàng)
 * @returns {number|null} số tiền (VND) hoặc null nếu không tìm thấy dòng nào khớp
 */
function extractRemainingAmount(message) {
  const text = String(message || '');
  for (const pattern of AMOUNT_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      const digits = match[1].replace(/[^\d]/g, '');
      if (digits) return Number(digits);
    }
  }
  return null;
}

/**
 * Quyết định có tự tạo mã QR chuyển khoản hay không.
 * @param {string} message
 * @param {object} [opts]
 * @param {number} [opts.maxAmount=5000000] - chỉ gửi QR cho khoản DƯỚI mức này
 * @param {number} [opts.minAmount=10000] - khoản QUÁ NHỎ (<= mức này) không đáng tạo QR -> bỏ qua
 * @returns {{send: boolean, amount: number|null, reason: string}}
 */
function shouldSendQr(message, opts = {}) {
  const maxAmount = opts.maxAmount || 5000000;
  const minAmount = opts.minAmount != null ? opts.minAmount : 10000;
  const amount = extractRemainingAmount(message);
  if (amount === null) return { send: false, amount, reason: 'KHONG_THAY_SO_TIEN' };
  if (amount <= 0) return { send: false, amount, reason: 'DA_THANH_TOAN_DU' };
  if (amount <= minAmount) return { send: false, amount, reason: 'QUA_NHO' };
  if (amount >= maxAmount) return { send: false, amount, reason: 'VUOT_NGUONG' };
  return { send: true, amount, reason: 'OK' };
}

/** Chuẩn hoá SĐT để so khớp: bỏ ký tự không phải số, bỏ "84"/"0" ở đầu. */
function normPhone(phone) {
  return String(phone || '').replace(/\D/g, '').replace(/^84/, '').replace(/^0/, '');
}

/** SĐT có nằm trong danh sách testPhones không (dùng làm khoá an toàn cho forceQr). */
function isTestPhone(phone, testPhones) {
  const target = normPhone(phone);
  if (!target) return false;
  return (testPhones || []).some((tp) => normPhone(tp) === target);
}

module.exports = { extractRemainingAmount, shouldSendQr, normPhone, isTestPhone };
