'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { extractRemainingAmount, shouldSendQr, normPhone, isTestPhone } = require('../shared/qrPayment');

const CON_LAI_DUOI_NGUONG = [
  'Dạ hà văn hải ơi, đơn hàng của mình đã về VN.',
  'Tổng tiền hàng: 1,146,290',
  '- Đã thanh toán: 815,287',
  '- Còn lại: 331,003',
].join('\n');

const CON_LAI_TREN_NGUONG = CON_LAI_DUOI_NGUONG.replace('331,003', '6,000,000');

const CONG_NO_DUOI_NGUONG = [
  'Anh/Chị Tống Khánh Ly ơi, đơn hàng của mình đã về VN.',
  'Tổng công nợ (đã bao gồm phí vận chuyển): 60,728,828',
  '- Công nợ hàng đã về VN: 2,651,135',
  '- Công nợ hàng chưa về VN: 58,077,693',
].join('\n');

const TONG_CONG_NO_DON_LE = [
  'Anh/Chị Anh Tuấn Dương ơi, đơn hàng của mình đã về VN.',
  'Tổng phí vận chuyển: 125,000',
  '',
  '💰 Tổng công nợ (bao gồm đơn chưa về): 122,500',
].join('\n');

const KHONG_CO_SO_TIEN = 'Dạ shop báo hàng đã về kho, chưa có công nợ gì ạ.';

test('extractRemainingAmount: bắt đúng "Còn lại"', () => {
  assert.equal(extractRemainingAmount(CON_LAI_DUOI_NGUONG), 331003);
});

test('extractRemainingAmount: bắt đúng "Công nợ hàng đã về VN", không nhầm dòng "chưa về VN"', () => {
  assert.equal(extractRemainingAmount(CONG_NO_DUOI_NGUONG), 2651135);
});

test('extractRemainingAmount: không có dòng nào khớp -> null', () => {
  assert.equal(extractRemainingAmount(KHONG_CO_SO_TIEN), null);
});

test('extractRemainingAmount: chỉ có 1 dòng "Tổng công nợ" (không tách đã/chưa về VN) -> vẫn bắt được', () => {
  assert.equal(extractRemainingAmount(TONG_CONG_NO_DON_LE), 122500);
});

test('extractRemainingAmount: có cả "Tổng công nợ" lẫn "Công nợ hàng đã về VN" -> ưu tiên dòng đã về VN', () => {
  assert.equal(extractRemainingAmount(CONG_NO_DUOI_NGUONG), 2651135);
});

test('shouldSendQr: dưới ngưỡng 5tr -> gửi', () => {
  assert.deepEqual(shouldSendQr(CON_LAI_DUOI_NGUONG), { send: true, amount: 331003, reason: 'OK' });
  assert.deepEqual(shouldSendQr(CONG_NO_DUOI_NGUONG), { send: true, amount: 2651135, reason: 'OK' });
});

test('shouldSendQr: từ 5tr trở lên -> không gửi', () => {
  const r = shouldSendQr(CON_LAI_TREN_NGUONG);
  assert.equal(r.send, false);
  assert.equal(r.reason, 'VUOT_NGUONG');
  assert.equal(r.amount, 6000000);
});

test('shouldSendQr: đúng mốc ngưỡng (bằng maxAmount) -> không gửi', () => {
  const r = shouldSendQr('Còn lại: 5,000,000', { maxAmount: 5000000 });
  assert.equal(r.send, false);
  assert.equal(r.reason, 'VUOT_NGUONG');
});

test('shouldSendQr: khoản quá nhỏ (<= minAmount, vd 2,500) -> không gửi', () => {
  const r = shouldSendQr('Còn lại: 2,500');
  assert.equal(r.send, false);
  assert.equal(r.reason, 'QUA_NHO');
  assert.equal(r.amount, 2500);
});

test('shouldSendQr: đúng mốc ngưỡng tối thiểu (bằng minAmount) -> không gửi', () => {
  const r = shouldSendQr('Còn lại: 10,000', { minAmount: 10000 });
  assert.equal(r.send, false);
  assert.equal(r.reason, 'QUA_NHO');
});

test('shouldSendQr: trên mốc ngưỡng tối thiểu (vd 125,000) -> gửi', () => {
  const r = shouldSendQr('Còn lại: 125,000');
  assert.deepEqual(r, { send: true, amount: 125000, reason: 'OK' });
});

test('shouldSendQr: chỉ có dòng "Tổng công nợ", dưới 5tr -> gửi', () => {
  const r = shouldSendQr(TONG_CONG_NO_DON_LE);
  assert.deepEqual(r, { send: true, amount: 122500, reason: 'OK' });
});

test('shouldSendQr: dòng "Tổng công nợ" từ 5tr trở lên -> không gửi', () => {
  const r = shouldSendQr(TONG_CONG_NO_DON_LE.replace('122,500', '6,000,000'));
  assert.equal(r.send, false);
  assert.equal(r.reason, 'VUOT_NGUONG');
});

test('shouldSendQr: không có số tiền -> không gửi', () => {
  const r = shouldSendQr(KHONG_CO_SO_TIEN);
  assert.equal(r.send, false);
  assert.equal(r.reason, 'KHONG_THAY_SO_TIEN');
});

test('shouldSendQr: số tiền = 0 (đã thanh toán đủ) -> không gửi', () => {
  const r = shouldSendQr('Còn lại: 0');
  assert.equal(r.send, false);
  assert.equal(r.reason, 'DA_THANH_TOAN_DU');
});

test('shouldSendQr: maxAmount tuỳ chỉnh qua opts', () => {
  const r = shouldSendQr('Còn lại: 2,000,000', { maxAmount: 1000000 });
  assert.equal(r.send, false);
  assert.equal(r.reason, 'VUOT_NGUONG');
});

test('normPhone: bỏ 84/0 ở đầu, bỏ ký tự không phải số', () => {
  assert.equal(normPhone('0764523837'), '764523837');
  assert.equal(normPhone('+84764523837'), '764523837');
  assert.equal(normPhone('84764523837'), '764523837');
  assert.equal(normPhone('0764.523.837'), '764523837');
});

test('isTestPhone: khớp số trong danh sách TEST_PHONES bất kể định dạng', () => {
  const testPhones = ['0764523837', '0912345678'];
  assert.equal(isTestPhone('0764523837', testPhones), true);
  assert.equal(isTestPhone('+84764523837', testPhones), true);
  assert.equal(isTestPhone('0999999999', testPhones), false);
  assert.equal(isTestPhone('', testPhones), false);
  assert.equal(isTestPhone('0764523837', []), false);
});
