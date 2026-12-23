'use strict';
// Bắt log hệ thống vào ring buffer NGAY từ đầu (trước mọi require khác) để không bỏ sót log
// phát sinh lúc nạp module (vd config cảnh báo ENV). Xem shared/logBuffer.js.
const logBuffer = require('../shared/logBuffer');
logBuffer.install();
const path = require('path');
const crypto = require('crypto');
const fetch = require('node-fetch');
const express = require('express');
const cors = require('cors');
const config = require('./config');
const { getOrders, getAllOrders, getStatusCounts, getTabUsers, fetchAllOrders, getArrivedItems, getOrderContent, updateOrderStatus, debugRawRows, refreshArrivedVnContent } = require('./bassoApi');
const shippingApi = require('./shippingApi');
const shippingNotify = require('./shippingNotify');
const shippingSendService = require('./shippingSendService');
const shippingAutoNotify = require('./shippingAutoNotify');
const { listReportPage, reportFacets, stats, getReportById, getAutoRecord, getAutoMap, getSentTimesMap, getLastReportMap, getDelayedMap, setDelayed,
  getShipSeenMap, recordShipSeen, countShipSeen,
  getShippingNotified, getShippingTemplates, setShippingTemplate,
  isShippingExcluded, setShippingExcluded,
  getFbRouting, setFbRouting,
  listStaff, getStaffByEmail, upsertStaff, deleteStaff, staffCount, activeAdminCount, normEmail,
  listZaloContacts, zaloContactsCount, upsertZaloContact, importZaloContacts, deleteZaloContact, getZaloMap, normPhone,
  listChannelAccounts, upsertChannelAccount, deleteChannelAccount } = require('./db');
const { notifyMany, notifyOrders, requestStopBulk, isBulkRunning } = require('./notifyService');
const { getLocalHealth, effectiveBaseUrl, forwardAccounts, invalidateAccountsCache, getAccountsCached, sendBaoHang: sendBaoHangDirect } = require('./playwrightProxy');
const { shouldSendQr } = require('../shared/qrPayment');
const localRegistry = require('./localRegistry');
const autoNotify = require('./autoNotify');
const cacheWarmer = require('./cacheWarmer');

const app = express();
// GZIP mọi response JSON. Payload nặng nhất là /api/orders/all (toàn bộ đơn all-time, có thể
// vài MB) — nén giảm mạnh thời gian truyền qua gateway, lợi cả cold load lẫn mỗi lần auto-sync.
// Guard require: nếu môi trường chưa cài `compression` thì bỏ qua (không chặn server chạy).
try {
  // eslint-disable-next-line global-require
  const compression = require('compression');
  app.use(compression());
} catch (_) {
  console.warn('[perf] gzip TẮT (chưa cài `compression` — chạy `npm install` để bật)');
}
// CORS: mặc định mở (gateway ai.basso.vn là lối vào duy nhất). Đặt CORS_ORIGIN để siết.
app.use(config.corsOrigins.length ? cors({ origin: config.corsOrigins }) : cors());
app.use(express.json({ limit: '5mb' }));

// Đọc email từ cookie platform_token do ai.basso.vn set (base64 JSON: {u, exp, sig, r}).
function getEmailFromPlatformCookie(req) {
  const cookieHeader = req.get('cookie') || '';
  const match = cookieHeader.match(/(?:^|;\s*)platform_token=([^;]+)/);
  if (!match) return null;
  try {
    const obj = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
    if (obj.exp && obj.exp < Date.now()) return null; // hết hạn
    return (obj.u && String(obj.u).trim()) || null;
  } catch (_) { return null; }
}

// Đọc danh tính từ header do gateway forward (đồng bộ, không xác minh gì thêm).
// null nếu không header nào có giá trị.
function getHeaderActor(req) {
  for (const h of config.auth.userHeaders) {
    const v = req.get(h);
    if (v && String(v).trim()) return normEmail(v);
  }
  return null;
}

// Audit: lấy danh tính nhân viên — thử cookie platform_token trước, rồi mới header gateway.
// null = không rõ (vd gọi thẳng app, bỏ qua gateway).
// ⚠️ CHỈ dùng cho GHI LỊCH SỬ (ai gửi tin), nơi KHÔNG cần chống giả mạo -> đọc cookie nhanh là đủ.
// Quyết định quyền (Admin) phải dùng getAuthzActor (xác minh phiên với Basso).
function getActor(req) {
  const fromCookie = getEmailFromPlatformCookie(req);
  if (fromCookie) return fromCookie;
  return getHeaderActor(req);
}

// ---- Xác minh phiên với nền tảng Basso (port pattern Xeko) ----
// Cookie platform_token là TOKEN MỜ: KHÔNG tự giải mã (client sửa được -> giả mạo), mà gửi nguyên
// cookie sang Basso hỏi "phiên này là ai". Basso xác thực server-side rồi trả { success, user }.
// Danh tính này đáng tin cho phân quyền và KHÔNG cần gateway forward header x-user-email.
// Cache theo hash(cookie) trong 30s để khỏi gọi mạng mỗi request.
const BASSO_AUTH_URL = process.env.BASSO_AUTH_URL || 'https://ai.basso.vn/platform/api/auth/session';
const SESSION_TTL_MS = 30 * 1000;
const _sessionCache = new Map(); // sha256(cookie) -> { email, expiresAt }

async function verifyBassoSession(cookieHeader) {
  if (!cookieHeader) return null;
  const key = crypto.createHash('sha256').update(cookieHeader).digest('hex');
  const cached = _sessionCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.email;
  let email = null;
  try {
    const resp = await fetch(BASSO_AUTH_URL, {
      method: 'GET',
      headers: { Cookie: cookieHeader, Accept: 'application/json' },
      timeout: 5000,
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok && data && data.success === true && data.user && data.user.username) {
      email = normEmail(data.user.username);
    }
    // Cache cả kết quả null (phiên không hợp lệ) để không dội request khi bị spam cookie rác.
    _sessionCache.set(key, { email, expiresAt: Date.now() + SESSION_TTL_MS });
    return email;
  } catch (_) {
    // Lỗi mạng/timeout -> coi như CHƯA xác thực (fail-closed). Không cache để thử lại lần sau.
    return null;
  }
}

// Danh tính dùng cho PHÂN QUYỀN (bất đồng bộ):
//  1) Ưu tiên header do gateway đã xác thực forward (nếu có) — nhanh, không cần gọi mạng.
//  2) Không có header -> XÁC MINH cookie phiên với Basso (không tự giải cookie).
// Nhờ (2), admin thao tác được ngay cả khi gateway KHÔNG forward header, mà vẫn không giả mạo được
// (cookie giả sẽ trượt xác thực ở Basso). Đường gọi THẲNG app vẫn nên chặn thêm bằng GATEWAY_SECRET.
async function getAuthzActor(req) {
  const fromHeader = getHeaderActor(req);
  if (fromHeader) return fromHeader;
  return verifyBassoSession(req.get('cookie') || '');
}

// So sánh chuỗi bí mật theo thời gian hằng định (chống dò theo timing). Khác độ dài -> false.
function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
// Tắt cache asset tĩnh (dev): tránh trình duyệt giữ JS/CSS cũ sau khi sửa code.
// Riêng file .html (nhất là trang "/" = index.html): dùng BỘ header chống cache đầy đủ
// (no-store + no-cache + must-revalidate + Pragma + Expires) vì một số proxy/CDN (vd gateway
// ai.basso.vn đứng trước server) chỉ tôn trọng no-store cho tài liệu HTML khi có đủ bộ này —
// nếu không, chúng cache trang gốc và giữ header bảng cũ trong khi js/ vẫn được tải mới, làm
// các cột mới không có tiêu đề.
app.use(express.static(path.join(__dirname, 'public'), {
  // Bật ETag + Last-Modified để trình duyệt REVALIDATE rẻ (304 rỗng) thay vì tải lại full asset.
  etag: true,
  lastModified: true,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      // HTML luôn lấy mới (nó trỏ tới URL các asset) -> không cache.
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    } else {
      // JS/CSS/ảnh: 'no-cache' = ĐƯỢC dùng bản đã tải nhưng PHẢI hỏi lại server mỗi lần. Kèm ETag,
      // file chưa đổi -> server trả 304 (không body) -> tiết kiệm ~195KB tải lại/lần mở. Đổi file
      // (deploy) -> ETag đổi -> tải bản mới, KHÔNG bao giờ kẹt bản cũ. Không dội Basso.
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));

// ---- Secret gateway↔app (tuỳ chọn) ----
// Nếu đặt GATEWAY_SECRET: chỉ chấp nhận request /api/* có header X-Gateway-Secret khớp
// (gateway ai.basso.vn gắn vào khi forward) -> chặn gọi thẳng app, giả mạo danh tính.
// MIỄN TRỪ: /api/health (probe), /api/register-local (runner gọi, dùng x-api-key riêng),
// /api/webhook/arrived (Basso gọi, dùng x-webhook-secret riêng).
const GATEWAY_EXEMPT = new Set(['/api/health', '/api/register-local', '/api/webhook/arrived', '/api/webhook/ship']);
app.use((req, res, next) => {
  if (!config.gatewaySecret) return next();
  if (!req.path.startsWith('/api/') || GATEWAY_EXEMPT.has(req.path)) return next();
  if (!safeEqual(req.get('x-gateway-secret'), config.gatewaySecret)) {
    return res.status(401).json({ ok: false, error: 'Thiếu/sai X-Gateway-Secret' });
  }
  return next();
});

// ---- Health & cấu hình hiển thị ----
app.get('/api/health', async (req, res) => {
  const h = await getLocalHealth();
  res.json({
    ok: true,
    mock: config.basso.useMock,
    localRunner: {
      url: effectiveBaseUrl(),
      online: h.online,
      testMode: h.testMode || false,
      testPhones: h.testPhones || [],
      qrEnabled: h.qrEnabled || false,
      // Thông tin runner tự đăng ký (Xeko pattern). registered.url='' nghĩa là đang dùng
      // PLAYWRIGHT_LOCAL_URL tĩnh trong .env.
      registered: localRegistry.getInfo(),
    },
    autoNotify: autoNotify.getStatus(),
    shippingAutoNotify: shippingAutoNotify.getStatus(),
    preload: cacheWarmer.getStatus(),
    // Có phiên báo loạt (tay) đang chạy trên server không. Dashboard dùng cờ này để KHÔI PHỤC nút
    // "Dừng báo loạt" sau khi reload trang (state client bị mất nhưng server vẫn đang gửi).
    bulkRunning: isBulkRunning(),
    // Số nhân viên đã ánh xạ sang tài khoản Zalo (ZALO_ACCOUNT_MAP) — để kiểm tra cấu hình.
    zaloAccountMapped: Object.keys(config.zaloAccountMap).length,
    // URL base trang chi tiết đơn/khách trong admin Basso (BASSO_ORDER_DETAIL_URL/
    // BASSO_CUSTOMER_DETAIL_URL). Rỗng = dashboard không tạo link (tránh 404 khi Basso đổi URL).
    bassoOrderDetailUrl: config.basso.orderDetailUrl,
    bassoCustomerDetailUrl: config.basso.customerDetailUrl,
  });
});

// ---- Local-runner tự đăng ký URL (Xeko pattern) ----
// Runner (start.js) gọi định kỳ để báo "tôi đang ở URL này". Server lưu trong RAM rồi
// forward lệnh automation tới đó, khỏi cần hardcode PLAYWRIGHT_LOCAL_URL trong .env server.
app.post('/api/register-local', (req, res) => {
  const { url, apiKey } = req.body || {};
  // Bảo vệ bằng API_KEY dùng chung (nếu server có đặt). Trống = bỏ qua kiểm tra (dev).
  if (config.apiKey && !safeEqual(apiKey, config.apiKey)) {
    return res.status(401).json({ ok: false, error: 'Sai hoặc thiếu apiKey' });
  }
  if (!localRegistry.register(url)) {
    return res.status(400).json({ ok: false, error: 'Thiếu url hợp lệ' });
  }
  res.json({ ok: true, url: localRegistry.getInfo().url });
});

// ---- Quản lý tài khoản Zalo (dashboard → forward xuống local-runner) ----
// Server cloud KHÔNG giữ account; runner (máy có Chrome) là nơi lưu + mở Chromium đăng nhập.
// Mỗi route chỉ chuyển tiếp request và trả nguyên kết quả của runner.
async function proxyAccounts(req, res, method, pathName, useBody) {
  try {
    const { status, data } = await forwardAccounts(method, pathName, {
      body: useBody ? req.body : undefined,
      query: req.query,
    });
    if (method !== 'GET') invalidateAccountsCache(); // thay đổi -> resolve lần sau lấy bản mới
    res.status(status).json(data);
  } catch (e) {
    res.status(504).json({ ok: false, error: `Không kết nối được local-runner: ${e.message}` });
  }
}

// Thêm/sửa/xoá tài khoản + mở đăng nhập -> CHỈ Admin (thao tác nhạy cảm: điều khiển browser,
// đổi cấu hình gửi). Xem danh sách / lịch sử / kiểm tra kết nối vẫn cho mọi NV (chỉ đọc).
app.get('/api/accounts', (req, res) => proxyAccounts(req, res, 'GET', '/api/accounts', false));
app.post('/api/accounts', async (req, res) => {
  if (await guardAdmin(req, res)) return;
  proxyAccounts(req, res, 'POST', '/api/accounts', true);
});
app.put('/api/accounts/:key', async (req, res) => {
  if (await guardAdmin(req, res)) return;
  proxyAccounts(req, res, 'PUT', `/api/accounts/${encodeURIComponent(req.params.key)}`, true);
});
app.post('/api/accounts/:key/login', async (req, res) => {
  if (await guardAdmin(req, res)) return;
  proxyAccounts(req, res, 'POST', `/api/accounts/${encodeURIComponent(req.params.key)}/login`, false);
});
app.post('/api/accounts/:key/check', (req, res) =>
  proxyAccounts(req, res, 'POST', `/api/accounts/${encodeURIComponent(req.params.key)}/check`, false));
app.get('/api/accounts/:key/history', (req, res) =>
  proxyAccounts(req, res, 'GET', `/api/accounts/${encodeURIComponent(req.params.key)}/history`, false));
app.delete('/api/accounts/:type/:key', async (req, res) => {
  if (await guardAdmin(req, res)) return;
  proxyAccounts(req, res, 'DELETE', `/api/accounts/${encodeURIComponent(req.params.type)}/${encodeURIComponent(req.params.key)}`, false);
});

// ---- Chế độ TEST an toàn (whitelist SĐT) — forward xuống runner (nơi thực thi chặn) ----
// Server cloud không giữ cấu hình này; runner là nơi enforce nên cũng là nơi lưu.
async function proxyTestMode(req, res, method, useBody) {
  try {
    const { status, data } = await forwardAccounts(method, '/api/test-mode', {
      body: useBody ? req.body : undefined,
    });
    res.status(status).json(data);
  } catch (e) {
    res.status(504).json({ ok: false, error: `Không kết nối được local-runner: ${e.message}` });
  }
}
app.get('/api/test-mode', (req, res) => proxyTestMode(req, res, 'GET', false));
// TẮT/đổi whitelist an toàn = thao tác rủi ro cao (có thể mở cửa gửi tới KHÁCH THẬT) -> chỉ Admin.
app.put('/api/test-mode', async (req, res) => {
  if (await guardAdmin(req, res)) return;
  proxyTestMode(req, res, 'PUT', true);
});

// ---- Bật/tắt tự tạo mã QR chuyển khoản sau khi báo hàng — forward xuống runner (nơi thực
// thi) để hiệu lực NGAY không cần sửa .env + restart. ----
async function proxyQrEnabled(req, res, method, useBody) {
  try {
    const { status, data } = await forwardAccounts(method, '/api/qr-enabled', {
      body: useBody ? req.body : undefined,
    });
    res.status(status).json(data);
  } catch (e) {
    res.status(504).json({ ok: false, error: `Không kết nối được local-runner: ${e.message}` });
  }
}
app.get('/api/qr-enabled', (req, res) => proxyQrEnabled(req, res, 'GET', false));
// BẬT = bắt đầu tự gửi QR chuyển khoản cho khách thật (thao tác rủi ro cao) -> chỉ Admin.
app.put('/api/qr-enabled', async (req, res) => {
  if (await guardAdmin(req, res)) return;
  proxyQrEnabled(req, res, 'PUT', true);
});

// ---- SĐT loại trừ không tự tạo mã QR chuyển khoản — forward xuống runner (nơi thực thi). ----
async function proxyQrExcludePhones(req, res, method, useBody) {
  try {
    const { status, data } = await forwardAccounts(method, '/api/qr-exclude-phones', {
      body: useBody ? req.body : undefined,
    });
    res.status(status).json(data);
  } catch (e) {
    res.status(504).json({ ok: false, error: `Không kết nối được local-runner: ${e.message}` });
  }
}
app.get('/api/qr-exclude-phones', (req, res) => proxyQrExcludePhones(req, res, 'GET', false));
app.put('/api/qr-exclude-phones', async (req, res) => {
  if (await guardAdmin(req, res)) return;
  proxyQrExcludePhones(req, res, 'PUT', true);
});

// ---- Bảng tra "tài khoản Zalo + Nhóm khách -> Tài khoản nhận" (QR chuyển khoản) ----
// Server cloud không giữ cấu hình này; runner là nơi dùng lúc gửi nên cũng là nơi lưu.
async function proxyQrBankMap(req, res, method, useBody) {
  try {
    const { status, data } = await forwardAccounts(method, '/api/qr-bank-map', {
      body: useBody ? req.body : undefined,
    });
    res.status(status).json(data);
  } catch (e) {
    res.status(504).json({ ok: false, error: `Không kết nối được local-runner: ${e.message}` });
  }
}
app.get('/api/qr-bank-map', (req, res) => proxyQrBankMap(req, res, 'GET', false));
app.put('/api/qr-bank-map', async (req, res) => {
  if (await guardAdmin(req, res)) return;
  proxyQrBankMap(req, res, 'PUT', true);
});

// ---- Log hệ thống (exception/crash/lỗi runtime) — KHÁC "Log thao tác & gửi" (/api/reports) ----
// Gộp 2 nguồn: log của CHÍNH server (ring buffer trong RAM) + log của RUNNER (kéo về qua proxy,
// vì runner thường chạy máy khác — nơi Chrome/Playwright hay crash). Query: source (server|runner|all),
// level (error|warn), q (tìm chuỗi), limit (số dòng). Không lưu vĩnh viễn — chỉ giữ N dòng gần nhất.
app.get('/api/system-logs', async (req, res) => {
  const { source = 'all', level, q, limit } = req.query;
  const out = { ok: true };

  if (source === 'server' || source === 'all') {
    out.server = { entries: logBuffer.getEntries({ level, q, limit }) };
  }
  if (source === 'runner' || source === 'all') {
    try {
      const { status, data } = await forwardAccounts('GET', '/api/system-logs', {
        query: { level, q, limit },
      });
      out.runner = (status >= 200 && status < 300 && data && Array.isArray(data.entries))
        ? { online: true, entries: data.entries }
        : { online: false, error: (data && data.error) || `HTTP ${status}` };
    } catch (e) {
      out.runner = { online: false, error: e.message };
    }
  }
  res.json(out);
});

// ---- Nhân viên (tài khoản dashboard Mi) ----
// Lưu Ở SERVER (SQLite, volume bền) — KHÔNG lưu mật khẩu: login do gateway ai.basso.vn lo,
// bảng này chỉ map email đăng nhập -> vai trò + trạng thái. Khác với tài khoản Zalo (ở runner).

// Ai đang đăng nhập (email do gateway forward) + bản ghi NV tương ứng (nếu có).
// defaultUserId = user_id Basso để dashboard tự lọc theo người này:
//   1) ưu tiên user_id đã gán trong Cài đặt;
//   2) nếu chưa gán -> tự KHỚP THEO TÊN với danh sách NV Basso (khớp duy nhất mới lấy).
// Nhờ (2), thường không cần cấu hình gì mà vẫn mở lên đúng đơn của mình.
app.get('/api/me', async (req, res) => {
  const email = getActor(req);
  const staff = email ? getStaffByEmail(email) : null;
  // Admin quản trị toàn bộ -> mở lên mặc định "Tất cả nhân viên" (không tự lọc theo 1 người),
  // kể cả khi có gán user_id hoặc trùng tên với NV Basso.
  if (staff && staff.role === 'Admin') {
    return res.json({ ok: true, email, staff, defaultUserId: null });
  }
  let defaultUserId = staff && staff.user_id != null && String(staff.user_id) !== '' ? String(staff.user_id) : null;
  if (!defaultUserId && staff && staff.name) {
    try {
      const { tabUsers } = await getTabUsers();
      const norm = (s) => String(s || '').trim().toLowerCase();
      const hit = (tabUsers || []).filter((u) => norm(u.name) === norm(staff.name));
      if (hit.length === 1) defaultUserId = String(hit[0].user_id);
    } catch (_) { /* Basso lỗi -> bỏ qua, để Tất cả */ }
  }
  res.json({ ok: true, email, staff, defaultUserId });
});



// Chặn thao tác QUẢN TRỊ nếu người gọi không phải Admin (đang Hoạt động).
// Danh tính lấy từ getAuthzActor: header gateway (nếu có) HOẶC cookie phiên đã XÁC MINH với Basso
// -> nhân viên không thể tự đặt header/sửa cookie để leo quyền (cookie giả trượt xác thực ở Basso).
// Miễn trừ DUY NHẤT: chưa có NV nào (staffCount===0) -> cho qua để bootstrap admin đầu tiên /
// chạy local chưa cấu hình. ⚠️ KHÔNG có nhánh "không có actor -> cho qua": một khi đã có NV,
// request THIẾU danh tính admin hợp lệ sẽ bị TỪ CHỐI (fail-closed) thay vì lọt. Đường gọi thẳng app
// tự bịa header vẫn nên chặn thêm bằng GATEWAY_SECRET.
// Trả null nếu được phép; ngược lại trả { status, error } để route dừng.

// Mô tả NGẮN GỌN danh tính mà backend NHÌN THẤY khi phân quyền — chèn vào lỗi 403 để dễ chẩn
// đoán vì sao bị chặn (không xác định được ai? email lệch dòng NV? sai vai trò/trạng thái?).
// Chỉ echo lại email của CHÍNH người gọi (đã xác thực) + vai trò/trạng thái — không lộ dữ liệu người khác.
async function adminDenyDetail(req) {
  const actor = await getAuthzActor(req);
  if (!actor) return 'server không xác định được danh tính (không có header gateway và cookie phiên không xác thực được với Basso — thử đăng nhập lại)';
  const me = getStaffByEmail(actor);
  if (!me) return `server nhận được email "${actor}" nhưng email này chưa có trong Danh sách nhân viên`;
  return `server nhận được email "${actor}" với vai trò "${me.role}", trạng thái "${me.status}"`;
}

async function requireAdmin(req) {
  if (staffCount() === 0) return null;            // bootstrap / chưa cấu hình NV
  const actor = await getAuthzActor(req);
  const me = actor ? getStaffByEmail(actor) : null;
  if (me && me.role === 'Admin' && me.status === 'Hoạt động') return null;
  return { status: 403, error: `Chỉ Admin (đang hoạt động) mới được thực hiện thao tác này — ${await adminDenyDetail(req)}` };
}

// Chỉ Admin (đang Hoạt động) được sửa danh sách NV — thông điệp riêng cho ngữ cảnh nhân viên.
async function denyStaffEdit(req) {
  if (!(await requireAdmin(req))) return null;
  return { status: 403, error: `Chỉ Admin (đang hoạt động) mới được sửa danh sách nhân viên — ${await adminDenyDetail(req)}` };
}

// Helper cho route: nếu KHÔNG phải Admin thì trả lỗi và báo caller dừng (return true). Ngược lại false.
async function guardAdmin(req, res) {
  const deny = await requireAdmin(req);
  if (deny) { res.status(deny.status).json({ ok: false, error: deny.error }); return true; }
  return false;
}

app.get('/api/staff', (req, res) => res.json({ ok: true, staff: listStaff() }));

// ---- Định tuyến báo qua Facebook (khách/NV cần báo FB thay vì Zalo) ----
app.get('/api/fb-routing', (req, res) => res.json({ ok: true, ...getFbRouting() }));

/** PUT /api/fb-routing — body { customers?: {phone,link}[], staffIds?: string[] } (thiếu field nào giữ nguyên). */
app.put('/api/fb-routing', async (req, res) => {
  const deny = await denyStaffEdit(req); // dùng chung quyền quản trị với danh sách nhân viên
  if (deny) return res.status(deny.status).json({ ok: false, error: deny.error });
  const body = req.body || {};
  if (body.customers !== undefined && !Array.isArray(body.customers)) return res.status(400).json({ ok: false, error: 'customers phải là mảng' });
  if (body.staffIds !== undefined && !Array.isArray(body.staffIds)) return res.status(400).json({ ok: false, error: 'staffIds phải là mảng' });
  try {
    const saved = setFbRouting({ customers: body.customers, staffIds: body.staffIds });
    res.json({ ok: true, ...saved });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

async function saveStaff(req, res) {
  const deny = await denyStaffEdit(req);
  if (deny) return res.status(deny.status).json({ ok: false, error: deny.error });
  try {
    const body = req.body || {};
    const email = req.params.email != null ? req.params.email : body.email;
    const staff = upsertStaff({ email, name: body.name, role: body.role, status: body.status, user_id: body.user_id });
    res.json({ ok: true, staff });
  } catch (e) {
    if (e.code === 'BAD_INPUT') return res.status(400).json({ ok: false, error: e.message });
    res.status(500).json({ ok: false, error: e.message });
  }
}
app.post('/api/staff', saveStaff);
app.put('/api/staff/:email', saveStaff);

app.delete('/api/staff/:email', async (req, res) => {
  const deny = await denyStaffEdit(req);
  if (deny) return res.status(deny.status).json({ ok: false, error: deny.error });
  const target = getStaffByEmail(req.params.email);
  // Chặn xoá Admin hoạt động cuối cùng -> tránh mất quyền quản trị (lockout).
  if (target && target.role === 'Admin' && target.status === 'Hoạt động' && activeAdminCount() <= 1) {
    return res.status(409).json({ ok: false, error: 'Không thể xoá Admin hoạt động cuối cùng' });
  }
  const removed = deleteStaff(req.params.email);
  res.json({ ok: removed, removed });
});

// ---- Cấu hình Kênh Sale: kênh sale + nhân viên -> tài khoản Zalo (xem accountResolver.js) ----
// Partner API nay đã trả field kênh sale (sale_channel/sale_channel_label) để HIỂN THỊ, nhưng
// không cho biết nên gửi bằng TÀI KHOẢN ZALO nào — người gửi vẫn CHỌN kênh sale cho lượt báo
// (opts.kenhSale ở /api/notify), mi tra bảng này để chọn đúng account.
app.get('/api/channel-accounts', (req, res) => res.json({ ok: true, channelAccounts: listChannelAccounts() }));

async function saveChannelAccount(req, res) {
  if (await guardAdmin(req, res)) return;
  try {
    const body = req.body || {};
    const id = req.params.id != null ? req.params.id : body.id;
    const channelAccount = upsertChannelAccount({
      id, kenhSale: body.kenhSale, staffId: body.staffId, staffName: body.staffName, zaloAccountKey: body.zaloAccountKey,
    });
    res.json({ ok: true, channelAccount });
  } catch (e) {
    if (e.code === 'BAD_INPUT') return res.status(400).json({ ok: false, error: e.message });
    res.status(500).json({ ok: false, error: e.message });
  }
}
app.post('/api/channel-accounts', saveChannelAccount);
app.put('/api/channel-accounts/:id', saveChannelAccount);

app.delete('/api/channel-accounts/:id', async (req, res) => {
  if (await guardAdmin(req, res)) return;
  const removed = deleteChannelAccount(req.params.id);
  res.json({ ok: removed, removed });
});

// ---- Danh bạ Zalo (SĐT -> tên hội thoại Zalo/FB) ----
// Nguồn cho bước tìm hội thoại: khớp SĐT vẫn ưu tiên, tên Zalo dùng làm fallback khi SĐT
// không ra hội thoại / khách Facebook. Là dữ liệu VẬN HÀNH (rủi ro thấp) nên mọi NV đã đăng
// nhập đều sửa được — vẫn nằm sau gateway secret như mọi API; thao tác xoá/thay có xác nhận ở UI.
app.get('/api/zalo-contacts', (req, res) => {
  res.json({ ok: true, contacts: listZaloContacts(), count: zaloContactsCount() });
});

app.post('/api/zalo-contacts', (req, res) => {
  try {
    const b = req.body || {};
    const contact = upsertZaloContact({
      phone: b.phone, zalo_name: b.zalo_name, note: b.note, source: 'manual',
      fb_link: b.fb_link, staff_id: b.staff_id,
      report_target: b.report_target, kenh_sale: b.kenh_sale,
    });
    res.json({ ok: true, contact });
  } catch (e) {
    if (e.code === 'BAD_INPUT') return res.status(400).json({ ok: false, error: e.message });
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Import hàng loạt: client parse file .xlsx (SheetJS) -> gửi mảng { phone, zalo_name, note? }.
app.post('/api/zalo-contacts/import', (req, res) => {
  const b = req.body || {};
  const rows = Array.isArray(b.rows) ? b.rows : null;
  if (!rows) return res.status(400).json({ ok: false, error: 'Thiếu danh sách rows để nhập' });
  if (rows.length > 100000) return res.status(400).json({ ok: false, error: 'File quá lớn (>100.000 dòng)' });
  const mode = b.mode === 'replace' ? 'replace' : 'merge';
  try {
    const stat = importZaloContacts(rows, mode);
    res.json({ ok: true, ...stat, mode, count: zaloContactsCount() });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.delete('/api/zalo-contacts/:phone', (req, res) => {
  const removed = deleteZaloContact(req.params.phone);
  res.json({ ok: removed, removed });
});

// ---- Test kết nối Basso (chỉ đọc): dùng cho nút "Test Basso" trên dashboard ----
// Luôn trả HTTP 200 + cờ `connected` để frontend hiển thị được cả khi lỗi.
app.get('/api/basso/ping', async (req, res) => {
  if (config.basso.useMock) {
    return res.json({ ok: true, connected: false, mock: true, error: 'Đang ở chế độ MOCK — chưa nối Basso thật.' });
  }
  const t0 = Date.now();
  try {
    const r = await getOrders({ pageSize: 1 });
    const o = (r.orders || [])[0] || null;
    res.json({
      ok: true,
      connected: true,
      mock: false,
      baseUrl: config.basso.baseUrl,
      source: r.source,
      total: r.total,
      ms: Date.now() - t0,
      sample: o ? { id: o.id, customerName: o.customerName, warehouseDate: o.warehouseDate, status: o.status } : null,
    });
  } catch (err) {
    res.json({ ok: true, connected: false, mock: false, baseUrl: config.basso.baseUrl, ms: Date.now() - t0, error: err.message });
  }
});

// ---- DEBUG (read-only): soi raw response THẬT của getArrivedVnList, bỏ qua cache ----
// Dùng chẩn đoán "ND báo hàng có ở web Basso nhưng mi không hiện": mở
//   /api/basso/debug-list?q=<tên hoặc SĐT khách>
// rồi xem `content` trong từng dòng có nội dung không (hoặc nội dung nằm ở field tên khác
// trong `_allKeys`). Không đổi dữ liệu, chỉ đọc.
app.get('/api/basso/debug-list', async (req, res) => {
  try {
    const { q, from, to, status, limit } = req.query;
    const data = await debugRawRows({
      q, from, to, status,
      limit: limit ? Math.min(parseInt(limit, 10) || 5, 50) : 5,
    });
    res.json({ ok: true, ...data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- DEBUG (read-only): soi raw response THẬT của getShippingOrderList (Quản lý giao hàng) ----
// Dùng chẩn đoán "field kênh sale có ở API vận đơn không, tên gì": mở
//   /api/basso/debug-shipping?q=<mã đơn/khách/sđt>
// rồi xem `sampleKeys` có field kiểu sale_channel/sale_channel_label không. Không đổi dữ liệu.
app.get('/api/basso/debug-shipping', async (req, res) => {
  try {
    const { q, filter_date, limit } = req.query;
    const data = await shippingApi.debugRawShippingRows({
      key: q, filterDate: filter_date,
      limit: limit ? Math.min(parseInt(limit, 10) || 5, 50) : 5,
    });
    res.json({ ok: true, ...data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Gắn dấu local (mi) lên danh sách đơn: "bot đã tự gửi"/"đã báo tay" (autoNotified) + cờ
// Delay/Loại trừ — để dashboard phân biệt kể cả khi không cập nhật trạng thái về web Basso.
function enrichOrders(orders) {
  if (!Array.isArray(orders)) return orders;
  // Nạp cả 2 bảng dấu-cục-bộ trong 2 truy vấn (thay vì 1 query/đơn) — với tập all-time hàng
  // nghìn đơn thì đây là khác biệt rõ giữa vài nghìn query và 2 query.
  const delayedMap = getDelayedMap();
  const autoMap = getAutoMap();
  // Thời điểm đã gửi báo hàng/ship (từ Lịch sử báo) để dashboard hiện mốc thời gian từng loại.
  const sentTimesMap = getSentTimesMap();
  // Lượt báo đại diện của mỗi đơn (Người gửi + Tài khoản) — gộp Lịch sử báo lên thẳng danh sách.
  const lastReportMap = getLastReportMap();
  // Danh bạ Zalo (SĐT-chuẩn-hoá -> tên group) để hiện cột "Tên Zalo/FB" + cho biết đơn nào
  // sẽ gửi theo tên group. Nạp 1 lần cho cả tập.
  const zaloMap = getZaloMap();
  // Mốc "lần đầu Mi thấy ND ship" -> cho bộ lọc "ND ship mới hôm nay". Đơn CÓ ND ship mà chưa có
  // mốc thì ghi mốc = BÂY GIỜ (Mi vừa thấy lần đầu) rồi gom lại ghi 1 lượt cuối vòng lặp.
  const shipSeenMap = getShipSeenMap();
  const nowIso = new Date().toISOString();
  const newShipKeys = [];
  const enriched = orders.map((o) => {
    const key = autoNotify.autoKey(o);
    const a = autoMap.get(String(key));
    const withAuto = a ? { ...o, autoNotified: { status: a.status, attempts: a.attempts, at: a.updated_at } } : o;
    const sent = sentTimesMap.get(String(key));
    const withSent = sent ? { ...withAuto, sentAt: sent } : withAuto;
    const last = lastReportMap.get(String(key));
    const withLast = last ? { ...withSent, lastReport: last } : withSent;
    const withDelay = delayedMap.has(key)
      ? { ...withLast, delayed: true, delayReason: delayedMap.get(key) }
      : withLast;
    const zaloName = o.phone ? zaloMap.get(normPhone(o.phone)) : '';
    const withZalo = zaloName ? { ...withDelay, zaloName } : withDelay;
    // Mốc "mới hôm nay": chỉ áp cho đơn ĐANG có ND ship. Chưa có mốc -> lần đầu thấy = now.
    const hasShip = o.noiDungBaoShip && String(o.noiDungBaoShip).trim();
    if (!hasShip) return withZalo;
    let firstSeen = shipSeenMap.get(String(key));
    if (!firstSeen) { firstSeen = nowIso; newShipKeys.push(String(key)); }
    return { ...withZalo, shipFirstSeen: firstSeen };
  });
  if (newShipKeys.length) { try { recordShipSeen(newShipKeys, nowIso); } catch (_) { /* ghi mốc lỗi -> bỏ qua, lần sau ghi lại */ } }
  return enriched;
}

/**
 * BACKFILL 1 LẦN mốc ship_seen lúc BẬT tính năng: các đơn ĐANG có sẵn ND ship khi mới deploy được
 * đánh dấu first_seen = "hôm qua" (đầu hôm nay - 1s) để KHÔNG bị tính nhầm là "mới hôm nay" ngày
 * đầu. Từ đó về sau chỉ ND ship XUẤT HIỆN sau mới rơi vào "hôm nay". Chỉ chạy khi bảng còn RỖNG
 * (chưa từng ghi mốc). Chạy ở nền, nuốt lỗi để không cản khởi động.
 */
async function backfillShipSeenOnce() {
  try {
    if (countShipSeen() > 0) return;                 // đã có mốc -> đã backfill/đã chạy, khỏi làm lại
    const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
    const backdate = new Date(startOfToday.getTime() - 1000).toISOString(); // 23:59:59 hôm qua
    const orders = await fetchAllOrders({});          // tất cả đơn all-time (mọi trạng thái)
    const keys = [];
    for (const o of orders) {
      if (o && o.noiDungBaoShip && String(o.noiDungBaoShip).trim()) keys.push(autoNotify.autoKey(o));
    }
    const n = recordShipSeen(keys, backdate);
    console.log(`[ship-seen] backfill lần đầu: đánh dấu ${n} đơn có sẵn ND ship là "tồn cũ" (không tính là mới hôm nay).`);
  } catch (e) {
    console.warn('[ship-seen] backfill lỗi (sẽ tự ghi mốc dần khi enrich danh sách):', e.message);
  }
}

// ---- Dashboard: danh sách hàng về (phân trang server-side) ----
app.get('/api/orders', async (req, res) => {
  try {
    const { from, to, status, staff, q, page, pageSize, days, fresh } = req.query;
    const data = await getOrders({
      from, to, status, staff, q, days, fresh: fresh === '1',
      page: page ? parseInt(page, 10) || 1 : 1,
      pageSize: pageSize ? parseInt(pageSize, 10) || undefined : undefined,
    });
    data.orders = enrichOrders(data.orders);
    res.json({ ok: true, ...data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Dashboard: TOÀN BỘ đơn 1 khoảng ngày (để client lọc NV/trạng thái/trang tức thì) ----
// Trả truncated=true khi tập quá lớn -> client tự fallback về /api/orders phân trang server.
app.get('/api/orders/all', async (req, res) => {
  try {
    const { from, to, days, fresh } = req.query;
    const data = await getAllOrders({ from, to, days, fresh: fresh === '1' });
    data.orders = enrichOrders(data.orders);
    res.json({ ok: true, ...data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Danh sách nhân viên (không lọc status) — để tab staff luôn đầy đủ ----
app.get('/api/tab-users', async (req, res) => {
  try {
    const data = await getTabUsers();
    res.json({ ok: true, ...data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Đếm số đơn theo 4 nhóm trạng thái (tổng thật, phục vụ thẻ trạng thái) ----
app.get('/api/order-counts', async (req, res) => {
  try {
    const { from, to, staff, q, days } = req.query;
    const data = await getStatusCounts({ from, to, staff, q, days });
    res.json({ ok: true, ...data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Báo hàng loạt: kéo HẾT đơn "Chưa báo" qua mọi trang rồi gửi ----
// (không bị giới hạn ở trang đang xem). Tự bỏ qua đơn đã Delay và đơn bot/đã báo tay.
// body: { orders?, from?, to?, staff?, q?, kind?, kenhSale?, saleChannel? }
app.post('/api/notify-preview', async (req, res) => {
  const orders = req.body && req.body.orders;
  if (!Array.isArray(orders) || orders.length > 100 || orders.some(o => !o || typeof o !== 'object' || o.id == null)) {
    return res.status(400).json({ ok: false, error: 'Danh sách xem trước không hợp lệ (tối đa 100 đơn).' });
  }
  try {
    res.json({ ok: true, results: await require('./notificationPreview').previewOrders(orders) });
  } catch (error) { res.status(500).json({ ok: false, error: error.message }); }
});

app.post('/api/notify-all', async (req, res) => {
  try {
    const { orders, from, to, staff, q, kind, kenhSale, saleChannel } = req.body || {};
    const actor = getActor(req);
    // Ưu tiên danh sách client gửi lên (dashboard client-mode đã có sẵn cả tập) -> KHÔNG kéo
    // lại từ Basso, tránh timeout khi Basso chậm. Không có thì fallback kéo toàn bộ như cũ.
    // orders: [] là tập rỗng có chủ đích, không được fallback thành toàn bộ khách.
    const all = Array.isArray(orders)
      ? orders
      : await fetchAllOrders({ status: 'not_sent', from, to, staff, q });
    const delayed = getDelayedMap();
    const targets = all.filter((o) => {
      // Lọc kênh sale thật cho cả client-mode lẫn server-mode (sau khi kéo mọi trang).
      // saleChannel chỉ giới hạn khách nhận; kenhSale vẫn là cấu hình tài khoản gửi.
      if (saleChannel && String(o.saleChannelLabel || o.saleChannel || '').trim() !== saleChannel) return false;
      const key = autoNotify.autoKey(o);
      if (delayed.has(key)) return false;             // đã Delay -> loại
      const a = getAutoRecord(key);
      if (a && (a.status === 'success' || a.status === 'manual')) return false; // đã báo -> loại
      return true;
    });
    if (!targets.length) {
      return res.json({ ok: true, total: 0, sent: 0, failed: 0, results: [] });
    }
    const result = await notifyOrders(targets, { kind, kenhSale, actor });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Dừng báo hàng loạt đang chạy giữa chừng ----
// Đặt cờ dừng để vòng lặp notifyOrders tự thoát ở đơn kế tiếp (đơn đang gửi dở vẫn chạy xong; các
// đơn còn lại bỏ dở, KHÔNG đánh dấu đã báo). `stopping=false` nghĩa là hiện không có loạt nào chạy.
app.post('/api/notify-all/stop', (req, res) => {
  const stopping = requestStopBulk();
  res.json({ ok: true, stopping });
});

// ---- Chi tiết sản phẩm đã về của 1 dòng (load lazy khi mở rộng) ----
app.get('/api/arrived-items', async (req, res) => {
  try {
    const { id, customerId, dateInventory } = req.query;
    if (id == null && (customerId == null || dateInventory == null)) {
      return res.status(400).json({ ok: false, error: 'Cần id hoặc (customerId + dateInventory)' });
    }
    const data = await getArrivedItems({ id, customerId, dateInventory });
    res.json({ ok: true, ...data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Lấy RIÊNG nội dung báo hàng/ship của 1 đơn (fresh) — cho nút "Xem/Tải nội dung" ----
// Khi danh sách (đã cache) chưa có ND của đơn, gọi trực tiếp Basso lấy đúng đơn.
app.get('/api/order-content', async (req, res) => {
  try {
    const { customerId, dateInventory, phone, refresh } = req.query;
    if (customerId == null || dateInventory == null) {
      return res.status(400).json({ ok: false, error: 'Cần customerId + dateInventory' });
    }
    // fresh=true: nút "Xem nội dung" phải thấy bản Basso mới nhất NGAY (vd đơn vừa về thêm sản
    // phẩm: 14 -> 18 món), không để SWR cache (TTL) che mất bằng bản cũ.
    const data = await getOrderContent({ customerId, dateInventory, phone, fresh: true });
    const hangEmpty = !data.noiDungBaoHang || !String(data.noiDungBaoHang).trim();
    // refresh=1: modal báo hàng yêu cầu Basso TÍNH LẠI ND mỗi lần mở, kể cả khi đã có sẵn — công
    // nợ/SP có thể đã đổi mà content cũ vẫn còn, nên ô xem trước phải khớp số sẽ gửi. Không truyền
    // refresh (autoFill nền): chỉ sinh lại khi THỰC SỰ trống, tránh ghi Basso cho mọi dòng đã có ND.
    // content_ship vẫn chỉ đọc như cũ (Basso không sinh lại field đó qua action này).
    const forceRefresh = refresh === '1' || refresh === 'true';
    if (forceRefresh || hangEmpty) {
      try {
        const refreshed = await refreshArrivedVnContent({ customerId, dateInventory });
        if (refreshed.content && String(refreshed.content).trim()) {
          data.noiDungBaoHang = refreshed.content;
          data.found = true;
        }
      } catch (_) {
        // Sinh lại thất bại (vd Basso chưa có dữ liệu hàng về) -> giữ nguyên kết quả đọc cũ, để
        // NV vẫn thấy bản đang có / "Basso chưa có nội dung" thay vì báo lỗi 500 chỉ vì bước này.
        // Lúc GỬI thật vẫn fail-closed trong prepareMessage, không gửi bản cũ.
      }
    }
    res.json({ ok: true, ...data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Báo hàng: gửi tin cho 1 hoặc nhiều đơn ----
// body: { orders: object[] (ưu tiên, client gửi đơn đầy đủ) | orderIds: string[] (legacy),
//         profile?, account?, messageOverride?, kind?,
//         kenhSale? (Kênh sale đã chọn cho lượt báo — tra Cài đặt → Kênh Sale để chọn account) }
app.post('/api/notify', async (req, res) => {
  try {
    const { orders, orderIds, profile, account, messageOverride, kind, kenhSale } = req.body || {};
    // graceMs: ân hạn TRƯỚC khi tin thật sự đi (chỉ gửi TAY qua route này) — bấm Dừng trong lúc này
    // sẽ hủy sạch. Báo loạt (/api/notify-all) & tự động KHÔNG truyền nên chạy ngay như cũ.
    const opts = { profile, account, messageOverride, kind, kenhSale, actor: getActor(req), graceMs: config.notify.manualGraceMs };
    if (Array.isArray(orders) && orders.length) {
      const result = await notifyOrders(orders, opts);
      return res.json({ ok: true, ...result });
    }
    if (Array.isArray(orderIds) && orderIds.length) {
      const result = await notifyMany(orderIds, opts);
      return res.json({ ok: true, ...result });
    }
    return res.status(400).json({ ok: false, error: 'Cần orders hoặc orderIds (mảng không rỗng)' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Test QR chuyển khoản (Cài đặt -> Test QR) — KHÔNG đụng luồng báo hàng/report thật ----
// Phần 1: chỉ tính toán, không gửi gì. body: { message, maxAmount? }
app.post('/api/qr-payment/preview', (req, res) => {
  const { message, maxAmount } = req.body || {};
  if (!message) return res.status(400).json({ ok: false, error: 'Thiếu message' });
  const r = shouldSendQr(message, maxAmount ? { maxAmount: Number(maxAmount) } : undefined);
  res.json({ ok: true, ...r });
});

// Phần 2: gửi THẬT tin báo hàng + ép chạy bước QR (forceQr), bỏ qua notifyOne/report/Basso update
// để không ảnh hưởng luồng báo hàng thật. local-runner tự chặn SĐT ngoài TEST_PHONES khi forceQr.
// body: { phone, name?, message, account?, profile?, notifyTarget?, nhomKhach? } ('group'|'personal', mặc định 'group')
// nhomKhach: ép "Nhóm khách" để test mapping ngân hàng trước khi có API Basso trả nhóm khách thật.
app.post('/api/qr-payment/test-send', async (req, res) => {
  try {
    const { phone, name, message, account, profile, notifyTarget, nhomKhach } = req.body || {};
    if (!phone || !message) return res.status(400).json({ ok: false, error: 'Thiếu phone hoặc message' });
    const result = await sendBaoHangDirect({ profile, account, keyword: phone, name, message, forceQr: true, strictMatch: false, notifyTarget, forceNhomKhach: nhomKhach });
    // result.result = payload gốc TỪ RUNNER ({ok, confirmation, qrPayment}) — qrPayment nằm LỒNG
    // trong đó (xem server/playwrightProxy.js: sendViaRunner trả {ok, jobId, result: job.result}),
    // không nằm ở result.qrPayment. Đưa lên top-level để trang Test QR đọc được.
    res.json({ ok: true, ...result, qrPayment: result.result?.qrPayment });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Cập nhật trạng thái / ghi chú 1 dòng (inline edit, sync về web) ----
// body: { customerId, dateInventory, status?, note? }
app.post('/api/update-row', async (req, res) => {
  try {
    const { customerId, dateInventory, status, note } = req.body || {};
    if (customerId == null) return res.status(400).json({ ok: false, error: 'Thiếu customerId' });
    const result = await updateOrderStatus({ customerId, dateInventory, status, note });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Quản lý giao hàng (Partner API — mục 8.10 tài liệu) ----
// Meta dựng dropdown (ĐVVC / trạng thái / chi nhánh / NV).
app.get('/api/shipping/meta', async (req, res) => {
  try {
    res.json({ ok: true, ...(await shippingApi.getShippingMeta()) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Gắn dấu local (mi) lên danh sách vận đơn: mốc "đã gửi báo ship" (Pha 1/2) + cờ loại trừ tự động.
// Kênh sale hiển thị trên bảng lấy THẲNG từ field saleChannel/saleChannelLabel (Partner API, xem
// shippingApi.normalizeShipping) — không còn suy đoán theo NV như trước.
function enrichShippingOrders(orders) {
  if (!Array.isArray(orders)) return orders;
  for (const o of orders) {
    const seen = o.id != null ? getShippingNotified(o.id) : null;
    o.shipSentAt = seen ? seen.sentAt : null;
    o.autoExcluded = o.id != null ? isShippingExcluded(o.id) : false;
  }
  return orders;
}

// Danh sách vận đơn (phân trang server). Query: page, shipping_id, status, user_approve, key, filter_date, filter_date_end, branch.
app.get('/api/shipping', async (req, res) => {
  try {
    const { page, shipping_id, status, user_approve, key, filter_date, filter_date_end, branch } = req.query;
    const data = await shippingApi.getShippingOrders({
      page: page ? parseInt(page, 10) || 1 : 1,
      shippingId: shipping_id,
      status,
      userApprove: user_approve,
      key,
      filterDate: filter_date,
      filterDateEnd: filter_date_end,
      branch,
    });
    enrichShippingOrders(data.orders);
    res.json({ ok: true, ...data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- TOÀN BỘ vận đơn khớp bộ lọc (bỏ phân trang) — cho bộ lọc "Kênh" (client-side lọc theo
// kenhSale, xem enrichShippingOrders). Query: shipping_id, status, user_approve, key, filter_date,
// filter_date_end, branch (KHÔNG có page/pageSize — trả hết).
app.get('/api/shipping/all', async (req, res) => {
  try {
    const { shipping_id, status, user_approve, key, filter_date, filter_date_end, branch } = req.query;
    const data = await shippingApi.fetchAllShippingOrders({
      shippingId: shipping_id,
      status,
      userApprove: user_approve,
      key,
      filterDate: filter_date,
      filterDateEnd: filter_date_end,
      branch,
    });
    enrichShippingOrders(data.orders);
    res.json({ ok: true, ...data, total: data.orders.length });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Dữ liệu phiếu giao hàng (JSON). Query: ids=1,2,3
app.get('/api/shipping/invoice', async (req, res) => {
  try {
    const ids = String(req.query.ids || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!ids.length) return res.status(400).json({ ok: false, error: 'Thiếu ids' });
    res.json({ ok: true, ...(await shippingApi.getShippingInvoice(ids)) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Sửa vận đơn. body: { id, shipping_id, code?, fee?, cod_amount? }
app.post('/api/shipping/update', async (req, res) => {
  try {
    const { id, shipping_id, code, fee, cod_amount } = req.body || {};
    if (id == null || shipping_id == null) return res.status(400).json({ ok: false, error: 'Thiếu id/shipping_id' });
    res.json({ ok: true, ...(await shippingApi.updateShippingOrder({ id, shipping_id, code, fee, cod_amount })) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Đổi trạng thái 1 đơn. body: { id, kind } với kind ∈ prepared|ship|complete|revert
app.post('/api/shipping/action', async (req, res) => {
  try {
    const { id, kind, shipperLink } = req.body || {};
    if (id == null) return res.status(400).json({ ok: false, error: 'Thiếu id' });
    let result;
    if (kind === 'prepared') result = await shippingApi.markPrepared(id);
    else if (kind === 'ship') result = await shippingApi.giveToShipper(id, shipperLink);
    else if (kind === 'complete') result = await shippingApi.markCompleted(id);
    else if (kind === 'revert') result = await shippingApi.revertPrepared(id);
    else return res.status(400).json({ ok: false, error: 'kind không hợp lệ' });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Sinh nội dung báo ship cho 1 đơn — CHỈ trả nội dung + trạng thái đã gửi hay chưa, KHÔNG tự gửi.
// body: { order: { recipient, shipping, shippingId, trackingCode, codAmount, shipperLink } }
app.post('/api/shipping/message', (req, res) => {
  try {
    const order = req.body && req.body.order;
    if (!order) return res.status(400).json({ ok: false, error: 'Thiếu order' });
    const r = shippingNotify.buildDeliveryMessage(order, getShippingTemplates());
    const seen = order.id != null ? getShippingNotified(order.id) : null;
    res.json({
      ok: true, ...r, reasonLabel: r.reason ? shippingNotify.REASON_LABEL[r.reason] || r.reason : '',
      alreadySent: !!seen, sentAt: seen ? seen.sentAt : null,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ĐVVC hợp lệ để sửa mẫu = có trong registry (không phải 'none') HOẶC 'fallback' (mẫu chung
// dự phòng cho ĐVVC chưa khai riêng — xem shippingNotify.buildFallbackMessage).
function isEditableTemplateId(id) {
  if (String(id) === 'fallback') return true;
  const reg = shippingNotify.CARRIERS[Number(id)];
  return !!reg && reg.type !== 'none';
}

// (Pha 3) Danh sách mẫu báo ship theo ĐVVC — mặc định + override đã lưu + xem trước (dữ liệu mẫu).
// Registry ĐVVC (loại link/tracking, có gửi hay không) CỐ ĐỊNH trong code; chỉ TEXT sửa được.
// Kèm 1 dòng "fallback" — mẫu chung dùng cho ĐVVC chưa khai riêng.
app.get('/api/shipping/templates', (req, res) => {
  try {
    const overrides = getShippingTemplates();
    const buildRow = (id, name, type) => {
      const def = shippingNotify.DEFAULT_TEMPLATES[id] || '';
      const current = overrides[id] || def;
      return {
        shippingId: id, name, type, default: def, current, isCustom: !!overrides[id],
        preview: shippingNotify.renderTemplate(current, shippingNotify.SAMPLE_VARS[id] || {}),
      };
    };
    const carriers = Object.entries(shippingNotify.CARRIERS)
      .filter(([, reg]) => reg.type !== 'none')
      .map(([id, reg]) => buildRow(id, reg.name, reg.type));
    carriers.push(buildRow('fallback', 'Mẫu chung (ĐVVC chưa khai riêng)', 'fallback'));
    res.json({ ok: true, carriers });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Lưu mẫu tuỳ chỉnh cho 1 ĐVVC (hoặc 'fallback'). body: { shippingId, message }.
// message rỗng -> khôi phục mặc định.
app.post('/api/shipping/templates', (req, res) => {
  try {
    const { shippingId, message } = req.body || {};
    if (shippingId == null) return res.status(400).json({ ok: false, error: 'Thiếu shippingId' });
    if (!isEditableTemplateId(shippingId)) return res.status(400).json({ ok: false, error: 'ĐVVC không hợp lệ hoặc không gửi tin' });
    setShippingTemplate(shippingId, message);
    const def = shippingNotify.DEFAULT_TEMPLATES[String(shippingId)] || '';
    const current = (message && String(message).trim()) || def;
    res.json({
      ok: true,
      current,
      isCustom: !!(message && String(message).trim()),
      preview: shippingNotify.renderTemplate(current, shippingNotify.SAMPLE_VARS[String(shippingId)] || {}),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Xem trước mẫu ĐANG SOẠN (chưa lưu) với dữ liệu mẫu — dùng khi gõ trong ô textarea.
// body: { shippingId, message }
app.post('/api/shipping/templates/preview', (req, res) => {
  try {
    const { shippingId, message } = req.body || {};
    const id = String(shippingId);
    if (!isEditableTemplateId(id)) return res.status(400).json({ ok: false, error: 'ĐVVC không hợp lệ hoặc không gửi tin' });
    const preview = shippingNotify.renderTemplate(message, shippingNotify.SAMPLE_VARS[id] || {});
    res.json({ ok: true, preview });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// (Pha 1) Gửi THẬT báo ship qua Zalo/Facebook cho 1 đơn.
// body: { order, force?, profile?, account? } — profile/account = tài khoản Zalo/FB chọn TAY
// trên cột "Tài khoản gửi" (Quản lý giao hàng); để trống thì accountResolver tự chọn theo NV.
app.post('/api/shipping/send', async (req, res) => {
  try {
    const { order, force, profile, account } = req.body || {};
    if (!order || order.id == null) return res.status(400).json({ ok: false, error: 'Thiếu order' });
    const r = await shippingSendService.sendShippingOne(order, { actor: getActor(req), force: !!force, profile, account });
    res.json({ ok: r.ok, error: r.error || null, alreadySent: !!r.alreadySent, sentAt: r.sentAt || null });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// (Pha 1) Gửi báo ship hàng loạt (tick nhiều đơn). body: { orders:[...] }
app.get('/api/shipping/send-bulk/status', (req, res) => {
  res.json({ ok: true, ...shippingSendService.getBulkStatus() });
});

app.post('/api/shipping/send-bulk/stop', (req, res) => {
  const stopping = shippingSendService.requestStopBulk();
  res.json({ ok: true, stopping });
});

app.post('/api/shipping/send-bulk', async (req, res) => {
  try {
    const orders = req.body && req.body.orders;
    if (!Array.isArray(orders) || !orders.length) return res.status(400).json({ ok: false, error: 'Thiếu orders' });
    const r = await shippingSendService.sendShippingBulk(orders, { actor: getActor(req) });
    res.json({ ok: true, ...r });
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: err.message });
  }
});

// (Pha 2) Tự động báo ship (Quản lý giao hàng) — trạng thái + bật/tắt + chạy thủ công.
// ĐỘC LẬP với /api/auto-notify/ship-toggle (luồng CŨ dựa vào content_ship của Hàng về VN).
app.get('/api/shipping-auto', (req, res) => {
  res.json({ ok: true, ...shippingAutoNotify.getStatus() });
});

// Bật/tắt poller tự động báo ship (Quản lý giao hàng). body: { enabled: boolean }
app.post('/api/shipping-auto/toggle', (req, res) => {
  const { enabled } = req.body || {};
  const status = shippingAutoNotify.setEnabled(!!enabled);
  res.json({ ok: true, ...status });
});

// Chạy 1 lượt quét + gửi ngay (không phụ thuộc interval). Dùng cho nút "Quét & gửi ngay".
app.post('/api/shipping-auto/run', async (req, res) => {
  try {
    const result = await shippingAutoNotify.runShippingAuto({ trigger: 'manual' });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Chạy thủ công lưới an toàn (đơn "Đã soạn hàng" quên bấm "Giao shipper"). Dùng cho nút test.
app.post('/api/shipping-auto/run-safety', async (req, res) => {
  try {
    const result = await shippingAutoNotify.runSafetyNet();
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Tick/bỏ tick "Loại trừ" 1 vận đơn khỏi tự động báo ship (Pha 2) — giống Delay bên Hàng về VN,
// KHÔNG ảnh hưởng gửi tay. body: { id, excluded: boolean }
app.post('/api/shipping-auto/exclude', (req, res) => {
  try {
    const { id, excluded } = req.body || {};
    if (id == null) return res.status(400).json({ ok: false, error: 'Cần id' });
    setShippingExcluded(id, !!excluded);
    res.json({ ok: true, id: String(id), excluded: !!excluded });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Thao tác hàng loạt. body: { ids:[...], kind } với kind ∈ ship|complete
app.post('/api/shipping/bulk', async (req, res) => {
  try {
    const { ids, kind } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ ok: false, error: 'Thiếu ids' });
    let result;
    if (kind === 'ship') result = await shippingApi.markExportedBulk(ids);
    else if (kind === 'complete') result = await shippingApi.markShippedBulk(ids);
    else return res.status(400).json({ ok: false, error: 'kind không hợp lệ' });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Cờ Delay / Loại trừ (lưu cục bộ ở mi, không sync về Basso) ----
// body: { customerId, dateInventory, id?, delayed: boolean, reason?: string }
app.post('/api/delay', (req, res) => {
  try {
    const { customerId, dateInventory, id, delayed, reason } = req.body || {};
    if (customerId == null && id == null) {
      return res.status(400).json({ ok: false, error: 'Cần id hoặc customerId' });
    }
    const key = autoNotify.autoKey({ customerId, dateInventory, id });
    const result = setDelayed(key, !!delayed, reason);
    res.json({ ok: true, delayed: result, reason: reason || '' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Tự động báo hàng: trạng thái + bật/tắt + chạy thủ công ----
app.get('/api/auto-notify', (req, res) => {
  res.json({ ok: true, ...autoNotify.getStatus() });
});

// Bật/tắt poller tự động BÁO HÀNG lúc runtime. body: { enabled: boolean }
app.post('/api/auto-notify/toggle', (req, res) => {
  const { enabled } = req.body || {};
  const status = autoNotify.setEnabled(!!enabled);
  res.json({ ok: true, ...status });
});

// Bật/tắt tự động BÁO SHIP lúc runtime (công tắc RIÊNG, độc lập báo hàng). body: { enabled: boolean }
app.post('/api/auto-notify/ship-toggle', (req, res) => {
  const { enabled } = req.body || {};
  const status = autoNotify.setShipEnabled(!!enabled);
  res.json({ ok: true, ...status });
});

// Chạy 1 lượt quét + gửi ngay (không phụ thuộc interval). Dùng cho nút "Quét & gửi ngay".
app.post('/api/auto-notify/run', async (req, res) => {
  try {
    const result = await autoNotify.runAutoNotify({ trigger: 'manual' });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Chạy 1 lượt quét + gửi BÁO SHIP ngay (đơn đã có "ND báo ship"). Dùng cho nút "Quét & gửi ship ngay".
app.post('/api/auto-notify/run-ship', async (req, res) => {
  try {
    const result = await autoNotify.runAutoNotifyShip({ trigger: 'manual' });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// CHẨN ĐOÁN báo ship (read-only): liệt kê từng đơn "Đã báo hàng" + lý do gửi/bỏ qua báo ship.
// Dùng để soi "vì sao khách X không được tự gửi ship". Không gửi gì.
app.get('/api/auto-notify/ship-debug', async (req, res) => {
  try {
    const result = await autoNotify.debugShip();
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Đặt GIỜ GỬI CỐ ĐỊNH + nhắc soạn ND. body: { time?: 'HH:MM' | '', precheckMinutes?: number }.
// time trống = gửi ngay theo interval; precheckMinutes=0 = tắt nhắc. Chỉ đổi field được gửi lên.
app.post('/api/auto-notify/schedule', (req, res) => {
  try {
    const { time, precheckMinutes } = req.body || {};
    if (time !== undefined) autoNotify.setScheduleTime(time);
    if (precheckMinutes !== undefined) autoNotify.setPrecheckMinutes(precheckMinutes);
    res.json({ ok: true, ...autoNotify.getStatus() });
  } catch (err) {
    if (err.code === 'BAD_TIME' || err.code === 'BAD_PRECHECK') return res.status(400).json({ ok: false, error: err.message });
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Xem trước (không gửi): đếm đơn "Chưa báo" đã đủ ND vs chưa có ND -> nút "Kiểm tra" trên Cài đặt.
app.get('/api/auto-notify/preview', async (req, res) => {
  try {
    const result = await autoNotify.previewAutoNotify();
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Cấu hình NHẮC RA ZALO (nội bộ). body: { enabled?, account?, phone?, name? } — chỉ đổi field gửi lên.
app.post('/api/auto-notify/alert', (req, res) => {
  try {
    const { enabled, account, phone, name } = req.body || {};
    const status = autoNotify.setAlertConfig({ enabled, account, phone, name });
    res.json({ ok: true, ...status });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GỬI THỬ 1 tin nhắc ra Zalo ngay (nút "Gửi thử"). body: { account?, phone?, name? } (tuỳ chọn).
app.post('/api/auto-notify/alert-test', async (req, res) => {
  try {
    const { account, phone, name } = req.body || {};
    const r = await autoNotify.sendAlertTest({ account, phone, name });
    res.json({ ok: !!r.ok, ...r });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Webhook: website Basso gọi sang khi CÓ HÀNG VỀ -> gửi ngay (real-time) ----
// Bảo vệ tùy chọn bằng header `x-webhook-secret` khớp AUTO_NOTIFY_WEBHOOK_SECRET.
app.post('/api/webhook/arrived', async (req, res) => {
  const secret = config.autoNotify.webhookSecret;
  // Fail-closed ở production: webhook được MIỄN TRỪ gateway-secret (Basso gọi thẳng, không qua
  // gateway) nên nếu KHÔNG có secret riêng thì bất kỳ ai gọi được cũng kích hoạt 1 lượt gửi.
  // Khi REQUIRE_API_KEY/production mà chưa đặt AUTO_NOTIFY_WEBHOOK_SECRET -> KHÓA endpoint thay
  // vì để hở (dev vẫn mở như cũ). Poller định kỳ không bị ảnh hưởng — chỉ chặn kích hoạt qua HTTP.
  if (config.requireApiKey && !secret) {
    return res.status(503).json({ ok: false, error: 'Webhook chưa cấu hình AUTO_NOTIFY_WEBHOOK_SECRET (bắt buộc ở production)' });
  }
  if (secret && !safeEqual(req.get('x-webhook-secret'), secret)) {
    return res.status(401).json({ ok: false, error: 'Sai webhook secret' });
  }
  // Log mỗi lần Basso gọi webhook -> tra log biết webhook có hoạt động không (để quyết định
  // giãn poller nền). Có webhook = poller chỉ là lưới an toàn -> giãn interval mạnh được.
  console.log(`[webhook] arrived nhận lúc ${new Date().toISOString()}`);
  try {
    const result = await autoNotify.runAutoNotify({ trigger: 'webhook' });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Webhook: website Basso gọi sang khi CÓ NỘI DUNG BÁO SHIP -> gửi tin ship ngay (real-time) ----
// Cùng cơ chế bảo vệ với /api/webhook/arrived (header `x-webhook-secret` khớp AUTO_NOTIFY_WEBHOOK_SECRET).
// Khác báo hàng: báo ship KHÔNG hoãn theo giờ hẹn — có ND ship là gửi ngay cho khách.
app.post('/api/webhook/ship', async (req, res) => {
  const secret = config.autoNotify.webhookSecret;
  if (config.requireApiKey && !secret) {
    return res.status(503).json({ ok: false, error: 'Webhook chưa cấu hình AUTO_NOTIFY_WEBHOOK_SECRET (bắt buộc ở production)' });
  }
  if (secret && !safeEqual(req.get('x-webhook-secret'), secret)) {
    return res.status(401).json({ ok: false, error: 'Sai webhook secret' });
  }
  // Log mỗi lần Basso gọi webhook ship -> tra log biết webhook có hoạt động không. Nếu THẤY dòng
  // này đều đặn khi có ship mới => webhook chạy tốt => giãn AUTO_NOTIFY_SHIP_INTERVAL_MS lên 300000+.
  console.log(`[webhook] ship nhận lúc ${new Date().toISOString()}`);
  try {
    const result = await autoNotify.runAutoNotifyShip({ trigger: 'webhook' });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Lịch sử report ----
app.get('/api/reports', async (req, res) => {
  try {
    const { limit, status, q, from, to, staff, sender, account, kind, beforeId } = req.query;
    const filters = { status, q, from, to, staff, sender, account, kind };
    const page = listReportPage({ limit, beforeId, ...filters });
    const items = page.items;
    // Kênh hiển thị: ƯU TIÊN cột channel đã lưu (đúng với lượt gửi THẬT — mọi report mới đều có).
    // Chỉ suy theo NỀN TẢNG tài khoản khi report cũ thiếu channel (trước khi có cột này). Lưu ý:
    // không được ưu tiên suy đoán theo tên tài khoản trước — 1 NV có thể có CẢ tài khoản Zalo lẫn
    // Facebook trùng tên/key, suy nhầm sẽ gắn 'facebook' cho report Zalo thật (đã xảy ra).
    let fbIds = null;
    try {
      const accts = await getAccountsCached();
      const s = new Set();
      for (const a of (accts || [])) {
        if (a && a.platform === 'facebook') {
          [a.fbName, a.key, a.name].forEach((v) => { if (v) s.add(String(v).trim()); });
        }
      }
      fbIds = s;
    } catch { fbIds = null; }
    const items2 = fbIds
      ? items.map((r) => ({
        ...r,
        channel: r.channel || ((r.zalo_account && fbIds.has(String(r.zalo_account).trim())) ? 'facebook' : 'zalo'),
      }))
      : items;
    res.json({ ok: true, stats: stats(filters), items: items2, total: page.total, nextCursor: page.nextCursor, facets: reportFacets() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Manual review is the only way to release an uncertain send.
app.post('/api/reports/:id/resolve', async (req, res) => {
  try {
    const rep = getReportById(req.params.id);
    if (!rep) return res.status(404).json({ ok: false, error: 'Không tìm thấy lượt báo' });
    const result = await require('./lock').withLock(() => require('./notificationHold').resolveHold(rep.id, req.body?.decision, getActor(req)), rep.kind);
    res.json(result);
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// ---- Thử gửi LẠI 1 lượt báo THẤT BẠI hoặc đã DỪNG giữa chừng (từ Lịch sử báo) ----
// Tái tạo đơn từ khóa đã lưu (customerId+dateInventory+userId) rồi đi qua notifyOrders như báo
// tay: có khóa chung với bot, resolve đúng account và lấy nội dung Basso mới. Chỉ retry 'failed'/'stopped'.
app.post('/api/reports/:id/retry', async (req, res) => {
  try {
    const rep = getReportById(req.params.id);
    if (!rep) return res.status(404).json({ ok: false, error: 'Không tìm thấy lượt báo' });
    if (rep.status !== 'failed' && rep.status !== 'stopped') {
      return res.status(400).json({ ok: false, error: 'Chỉ thử lại được lượt THẤT BẠI hoặc đã DỪNG' });
    }
    // Report cũ (trước khi có 3 cột khóa đơn) không đủ dữ liệu tái tạo -> hướng người dùng báo tay.
    if (rep.customer_id == null || rep.date_inventory == null) {
      return res.status(400).json({
        ok: false,
        error: 'Lượt báo cũ thiếu dữ liệu đơn — hãy báo lại từ Dashboard.',
      });
    }
    const order = {
      customerId: rep.customer_id,
      dateInventory: rep.date_inventory,
      customerName: rep.customer_name,
      phone: rep.phone,
      staff: rep.staff,
      userId: rep.user_id,
      orderCode: rep.order_id,
    };
    // Retry reads current Basso content when this order reaches dispatch.
    const result = await notifyOrders([order], {
      kind: rep.kind === 'ship' ? 'ship' : 'hang', // giữ đúng loại tin của lượt cũ
      actor: getActor(req),
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Fail-closed: production (hoặc REQUIRE_API_KEY=true) bắt buộc phải có API_KEY — nếu không,
// register-local/forward sẽ không được bảo vệ. Dừng hẳn thay vì chạy hớ.
if (config.requireApiKey && !config.apiKey) {
  console.error('[server] FATAL: REQUIRE_API_KEY/production nhưng chưa đặt API_KEY. Đặt API_KEY rồi chạy lại.');
  process.exit(1);
}

app.listen(config.port, () => {
  console.log(`[server] http://localhost:${config.port}`);
  console.log(`[server] mock=${config.basso.useMock} | local-runner=${config.playwrightLocalUrl}`);
  console.log(`[server] DB: ${config.dbPath}`);
  if (config.gatewaySecret) console.log('[server] Gateway secret: BẬT (yêu cầu X-Gateway-Secret cho /api/*)');
  else if (config.requireApiKey) console.warn('[server] ⚠️  GATEWAY_SECRET chưa đặt (production): đường gọi THẲNG app có thể tự bịa header danh tính để giả mạo NV/Admin. Bật GATEWAY_SECRET + cấu hình gateway gắn X-Gateway-Secret.');
  if (config.registerAllowedHosts.length) console.log(`[server] register-local allowlist: ${config.registerAllowedHosts.join(', ')}`);
  else if (config.requireApiKey) console.warn('[server] ⚠️  REGISTER_ALLOWED_HOSTS RỖNG (production): mọi host biết API_KEY đều đăng ký được URL runner — server sẽ forward x-api-key + dữ liệu khách tới đó (rủi ro SSRF/rò rỉ). Đặt allowlist host tunnel thật.');
  if (config.requireApiKey && !config.corsOrigins.length) console.warn('[server] ⚠️  CORS đang MỞ cho mọi origin (production). Đặt CORS_ORIGIN để siết nếu app có thể truy cập ngoài gateway.');
  if (config.requireApiKey && !config.autoNotify.webhookSecret) {
    console.warn('[server] ⚠️  Webhook /api/webhook/arrived BỊ KHÓA (production nhưng chưa đặt AUTO_NOTIFY_WEBHOOK_SECRET). Đặt secret để bật, hoặc chỉ dùng poller AUTO_NOTIFY.');
  }
  autoNotify.startAutoNotify();
  shippingAutoNotify.startShippingAutoNotify();
  // Backfill mốc "lần đầu thấy ND ship" TRƯỚC khi warm cache: cacheWarmer nạp tab "Chưa báo" có thể
  // enrich & ghi mốc "now" cho đơn tồn cũ, nên phải backdate xong mới cho warm chạy (chỉ chạy 1 lần
  // khi bảng còn rỗng; finally để cacheWarmer vẫn bật kể cả backfill lỗi/không có gì để làm).
  backfillShipSeenOnce().finally(() => cacheWarmer.start());
});
