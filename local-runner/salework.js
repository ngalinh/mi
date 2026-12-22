'use strict';
const sendTrace = require('../shared/sendTrace');
const confirmation = require('./sendConfirmation');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const { prepareWithRetry } = require('./sendRecovery');
const { waitUntil, waitControl, notBusy } = require('./bassoReady');
const { shouldSendQr, normPhone, isTestPhone } = require('../shared/qrPayment');
const bankMapStore = require('./bankMapStore');
const { readQrControl, selectQrBank } = require('./qrBankControl');
const SEARCH_SELECTOR = 'input[placeholder*="Tìm kiếm"], input[placeholder*="tìm kiếm"], input[placeholder*="Search"], input[type="search"]';
const COMPOSER_SELECTOR = 'textarea.msg-textarea, textarea[placeholder*="Nhập tin nhắn"], textarea:visible';

async function waitChatReady(page) {
  await waitControl(page, '.acc-btn-text', 'thanh chọn tài khoản');
  await waitControl(page, SEARCH_SELECTOR, 'ô tìm kiếm hội thoại', { editable: true });
}

async function waitEntryReady(page) {
  await waitUntil(page, 'trang chat hoặc form đăng nhập', async () => {
    const password = page.locator(PASSWORD_SELECTOR).first();
    if (await password.isVisible() && await password.isEditable()) return true;
    return await notBusy(page) && await page.locator('.acc-btn-text').first().isVisible()
      && await page.locator(SEARCH_SELECTOR).first().isEditable();
  });
}
const testModeStore = require('./testModeStore');
const qrEnabledStore = require('./qrEnabledStore');
const qrExcludePhonesStore = require('./qrExcludePhonesStore');
const accountsStore = require('./accountsStore');
const { getPage, closeContext, withProfileLock } = require('./browser');

/**
 * Tự động gửi tin nhắn báo hàng về qua giao diện quản lý Zalo.
 *
 * Trước đây dùng Salework (zalo.salework.net, giao diện Element-UI). Nay PORT Y HỆT flow
 * Zalo của Xeko: chuyển sang Zalo Basso (https://zalo.basso.vn) — self-hosted, giao diện
 * Vuetify. Vì giao diện đổi nên logic CHỌN TÀI KHOẢN và GỬI TIN được viết lại theo selector
 * Vuetify của basso.vn (.v-list / .acc-tick / textarea.msg-textarea / .send-btn ...).
 *
 * KHÁC Xeko ở mục tiêu gửi: Xeko đăng vào NHÓM, còn mi báo hàng cho TỪNG KHÁCH nên GIỮ NGUYÊN
 * phần tìm hội thoại theo SĐT/tên (searchAndClickConversation) + chế độ strictMatch của mi.
 *
 * Khi UI thay đổi, sửa tập trung trong file này.
 */

const norm = (s) => (s == null ? '' : String(s).normalize('NFC').trim());

// Chuẩn hoá tên tài khoản để so khớp: NFC, gộp khoảng trắng (tên "Basso  Order Hàng Mỹ" có
// 2 dấu cách trong DOM), bỏ đầu/cuối, lowercase. (Giống ACC_NORM của Xeko.)
const ACC_NORM = (s) => (s || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

// Chuẩn hóa SĐT để so khớp whitelist (bỏ ký tự không phải số, bỏ 84/0 đầu)
function phoneAllowed(phone) {
  const { testMode, testPhones } = testModeStore.get();
  if (!testMode) return true;
  const t = normPhone(phone);
  return testPhones.some((tp) => normPhone(tp) === t && t !== '');
}

const sleep = (page, ms) => page.waitForTimeout(ms);
const randomDelay = (page, min, max) => page.waitForTimeout(min + Math.floor(Math.random() * (max - min)));

// Nếu ảnh đã gửi nhưng text lỗi, lưu checkpoint bền để lần retry cùng payload chỉ gửi text.
// Không lưu nội dung/đường dẫn thô: file chỉ chứa SHA-256 và thời điểm gửi ảnh.
const IMAGE_CHECKPOINT_FILE = path.join(__dirname, '..', 'config', 'image-send-checkpoints.json');
const IMAGE_CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000;

function imageCheckpointKey({ profile, account, keyword, name, message, imagePaths }) {
  return crypto.createHash('sha256').update(JSON.stringify({
    profile: profile || 'default',
    account: account || '',
    keyword: normPhone(keyword),
    name: norm(name),
    message: String(message || '').normalize('NFC'),
    images: (imagePaths || []).map((p) => path.resolve(p)),
  })).digest('hex');
}

function loadImageCheckpoints() {
  try {
    const parsed = JSON.parse(fs.readFileSync(IMAGE_CHECKPOINT_FILE, 'utf8'));
    const now = Date.now();
    let changed = false;
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || now - Number(value.imageSentAt || 0) > IMAGE_CHECKPOINT_TTL_MS) {
        delete parsed[key];
        changed = true;
      }
    }
    if (changed) saveImageCheckpoints(parsed);
    return parsed;
  } catch {
    return {};
  }
}

function saveImageCheckpoints(data) {
  const dir = path.dirname(IMAGE_CHECKPOINT_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${IMAGE_CHECKPOINT_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, IMAGE_CHECKPOINT_FILE);
}

function hasImageCheckpoint(key) {
  return !!loadImageCheckpoints()[key];
}

function markImageCheckpoint(key) {
  const data = loadImageCheckpoints();
  data[key] = { imageSentAt: Date.now() };
  saveImageCheckpoints(data);
}

function clearImageCheckpoint(key) {
  const data = loadImageCheckpoints();
  if (!data[key]) return;
  delete data[key];
  saveImageCheckpoints(data);
}

function shot(page, name) {
  try {
    if (!fs.existsSync(config.screenshotDir)) fs.mkdirSync(config.screenshotDir, { recursive: true });
    return page.screenshot({ path: path.join(config.screenshotDir, `${Date.now()}-${name}.png`) }).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

async function gotoSalework(page) {
  // Tái dùng trang chat còn hoạt động để giữ bộ lọc tài khoản giữa các khách.
  const target = new URL(config.saleworkChatUrl);
  const current = new URL(page.url());
  if (current.origin === target.origin
      // Hội thoại có thể đổi path/hash. Các control chat đang hiện mới là dấu hiệu
      // trang có thể dùng tiếp; điều hướng lại sẽ làm mất tài khoản đã chọn.
      && !/login|signin/i.test(current.pathname)
      && await page.locator('.acc-btn-text').first().isVisible().catch(() => false)
      && await page.locator('input[placeholder*="Tìm kiếm"], input[placeholder*="tìm kiếm"], input[placeholder*="Search"], input[type="search"]').first().isVisible().catch(() => false)) {
    return;
  }
  // Mở thẳng trang chat (nơi có dropdown chọn tài khoản + danh sách hội thoại).
  await page.goto(config.saleworkChatUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await waitEntryReady(page);
  await shot(page, '01-loaded');
}

// ============================================================================
// ĐĂNG NHẬP TỰ ĐỘNG vào Zalo Basso (Vuetify).
// ----------------------------------------------------------------------------
// Zalo Basso chỉ giữ session đăng nhập ~1 tuần cho mỗi profile trình duyệt. Khi hết hạn,
// trang bung form đăng nhập (ô tài khoản + ô mật khẩu + nút "Đăng nhập"). Nếu account có lưu
// tài khoản/mật khẩu (store hoặc .env), runner tự điền + bấm đăng nhập để khỏi phải làm tay
// mỗi tuần. Nếu không có credential (hoặc gặp OTP/captcha) thì báo lỗi rõ để đăng nhập thủ công.
// ============================================================================

// Form login ZaloCRM (zalo.basso.vn/login): ô Email (type=email, placeholder "Email") + ô
// Mật khẩu (type=password, placeholder "Mật khẩu") + nút gradient "Đăng nhập".
// Ô mật khẩu là mỏ neo chắc chắn nhất để nhận biết form đăng nhập.
const PASSWORD_SELECTOR = 'input[type="password"], input[placeholder*="mật khẩu" i]';
// Ô TÀI KHOẢN (email): ưu tiên type=email / placeholder "Email"; fallback ô nhập đầu KHÔNG phải
// mật khẩu (phòng khi giao diện đổi placeholder/ngôn ngữ).
const USERNAME_SELECTORS = [
  'input[type="email"]',
  'input[placeholder*="email" i]',
  'input[name="email"]',
  'input[autocomplete="username"]',
  'input[type="text"]',
  'input:not([type="password"]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"])',
];
// Nút submit "Đăng nhập" (thử nhiều biến thể phòng khi là <button>/<a>/div gradient).
const LOGIN_BUTTON_SELECTORS = [
  'button:has-text("Đăng nhập")',
  'button[type="submit"]',
  '[type="submit"]',
  'a:has-text("Đăng nhập")',
  '[role="button"]:has-text("Đăng nhập")',
  '.v-btn:has-text("Đăng nhập")',
];

/** Trang hiện có form đăng nhập không (còn ô mật khẩu / nút Đăng nhập, hoặc URL /login). */
async function hasLoginForm(page) {
  const url = page.url();
  if (/login|signin/i.test(url)) return true;
  return page
    .locator(`${PASSWORD_SELECTOR}, button:has-text("Đăng nhập")`)
    .first()
    .isVisible()
    .catch(() => false);
}

/**
 * Mọi profile Zalo ưu tiên cặp đăng nhập chung trong môi trường.
 * Chỉ dùng cặp riêng khi cả hai biến chung đều trống; không ghép hai nguồn.
 */
function loginCredsFor(profile) {
  const username = (config.saleworkLoginUser || '').trim();
  const password = config.saleworkLoginPass || '';
  if (username || password) {
    if (!username || !password) {
      throw new Error('CHUA_DANG_NHAP: cần cấu hình đủ SALEWORK_LOGIN_USER và SALEWORK_LOGIN_PASS trên local-runner.');
    }
    return { username, password };
  }
  try {
    const a = accountsStore.get(profile);
    if (a && a.platform !== 'facebook' && a.email && a.password) {
      return { username: a.email, password: a.password };
    }
  } catch { /* Không có cặp đăng nhập dùng được. */ }
  return null;
}

/**
 * Điền tài khoản/mật khẩu vào form đăng nhập Zalo Basso rồi bấm "Đăng nhập".
 * @returns {Promise<boolean>} true nếu sau khi submit form đăng nhập đã biến mất (đăng nhập OK).
 */
async function performLogin(page, { username, password }) {
  // Nếu chưa thấy form (vd đang ở trang chat vừa redirect) thì mở trang đăng nhập.
  let pass = page.locator(PASSWORD_SELECTOR).first();
  if (!(await pass.isVisible().catch(() => false))) {
    await page.goto(config.saleworkLoginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await waitControl(page, PASSWORD_SELECTOR, 'form đăng nhập', { editable: true });
    pass = page.locator(PASSWORD_SELECTOR).first();
  }
  if (!(await pass.isVisible().catch(() => false))) {
    await shot(page, '00b-login-no-password');
    return false;
  }

  // Ô TÀI KHOẢN (email): thử lần lượt các selector ưu tiên, lấy cái đầu tiên đang hiển thị.
  let userInput = null;
  for (const sel of USERNAME_SELECTORS) {
    const loc = page.locator(sel).first();
    // eslint-disable-next-line no-await-in-loop
    if (await loc.isVisible().catch(() => false)) { userInput = loc; break; }
  }
  if (!userInput) throw new Error('UI_NOT_READY: thiếu ô tài khoản đăng nhập.');
  await waitUntil(page, 'các ô đăng nhập', async () =>
    await userInput.isEditable() && await pass.isEditable());
  await userInput.fill(username);
  await pass.fill(password);
  await shot(page, '00c-login-filled');

  // Bấm nút "Đăng nhập"; nếu không thấy nút thì thử Enter trong ô mật khẩu.
  let clicked = false;
  for (const sel of LOGIN_BUTTON_SELECTORS) {
    const btn = page.locator(sel).first();
    // eslint-disable-next-line no-await-in-loop
    if (!(await btn.isVisible().catch(() => false))) continue;
    // eslint-disable-next-line no-await-in-loop
    await waitUntil(page, 'nút đăng nhập', () => btn.isEnabled());
    await btn.click({ timeout: 10000 }); clicked = true; break;
  }
  if (!clicked) await pass.press('Enter');

  // Chờ form biến mất; ensureLoggedIn sẽ mở chat và chờ các control sau đó.
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await sleep(page, 800);
    // eslint-disable-next-line no-await-in-loop
    if (!(await hasLoginForm(page))) {
      await shot(page, '00d-login-ok');
      return true;
    }
  }
  await shot(page, '00e-login-fail');
  return false;
}

/**
 * Đảm bảo đã đăng nhập Zalo Basso. Nếu còn form đăng nhập:
 *   - Có credential (store/.env) và autoLogin bật -> TỰ điền + đăng nhập, rồi quay lại trang chat.
 *   - Không được -> ném CHUA_DANG_NHAP để nhân viên đăng nhập thủ công (`npm run login`).
 * @param {import('playwright').Page} page
 * @param {{profile?:string, autoLogin?:boolean}} [opts]
 * @returns {Promise<{loggedIn:true, autoLoggedIn?:boolean}>}
 */
async function ensureLoggedIn(page, opts = {}) {
  const { profile, autoLogin = true } = opts;
  await waitEntryReady(page);
  if (!(await hasLoginForm(page))) { await waitChatReady(page); return { loggedIn: true }; }

  if (autoLogin) {
    const creds = loginCredsFor(profile);
    if (creds) {
      const ok = await performLogin(page, creds);
      if (ok) {
        await gotoSalework(page);                 // quay lại trang chat để tiếp tục luồng gửi
        if (!(await hasLoginForm(page))) { await waitChatReady(page); return { loggedIn: true, autoLoggedIn: true }; }
      }
      throw new Error('CHUA_DANG_NHAP: đã thử TỰ ĐỘNG đăng nhập Zalo Basso nhưng chưa vào được (sai tài khoản/mật khẩu, hoặc gặp OTP/captcha). Chạy `npm run login` để đăng nhập thủ công 1 lần.');
    }
  }
  throw new Error('CHUA_DANG_NHAP: Zalo Basso chưa đăng nhập và chưa có tài khoản/mật khẩu để tự đăng nhập. Điền tài khoản/mật khẩu cho account (Cài đặt → Tài khoản) hoặc SALEWORK_LOGIN_USER/PASS trong .env, hoặc chạy `npm run login` đăng nhập thủ công 1 lần.');
}

// ============================================================================
// CHỌN TÀI KHOẢN ZALO trên zalo.basso.vn (giao diện Vuetify) — PORT Y HỆT Xeko.
// ----------------------------------------------------------------------------
// Nút "Tất cả Zalo" (span.acc-btn-text) mở ra dropdown .v-list; mỗi tài khoản là 1
// .v-list-item:
//     .v-list-item
//        .v-list-item-title                     → tên tài khoản
//        .v-list-item__append > span.acc-tick   → ô tick; THÊM class "on" khi ĐANG chọn
// Dòng đầu "Tất cả Zalo" KHÔNG có .acc-tick.
//
// Đây là multi-select (lọc hội thoại theo tài khoản). Để gửi đúng 1 tài khoản:
//   1. Mở dropdown.
//   2. Bỏ tick mọi tài khoản đang "on" KHÁC tài khoản cần gửi.
//   3. Tick đúng tài khoản cần gửi.
//   4. READ-BACK: CHỈ tài khoản đó "on" → sai thì HUỶ để KHÔNG gửi nhầm tài khoản.
// ============================================================================

// Dropdown danh sách tài khoản đang hiển thị chưa? (chỉ v-list của dropdown này mới có
// .acc-tick — danh sách hội thoại không có → không bị nhầm).
async function accountListVisible(page) {
  return page.locator('.v-list:has(.acc-tick)').first().isVisible().catch(() => false);
}

// Đọc nhãn hiện tại trên nút mở dropdown (span.acc-btn-text) MÀ KHÔNG mở dropdown ra. Khi
// đúng 1 tài khoản đang được lọc, nhãn này hiển thị chính tên tài khoản đó (thay vì "Tất cả
// Zalo") — dùng để bỏ qua việc mở/tick/đóng dropdown khi gửi liên tiếp nhiều khách cùng 1
// tài khoản (keepContext=true) mà tài khoản không đổi giữa các lần gửi.
async function currentAccountButtonLabel(page) {
  const loc = page.locator('.acc-btn-text').first();
  if (!(await loc.count().catch(() => 0))) return null;
  const text = await loc.textContent().catch(() => null);
  return text ? text.normalize('NFC').replace(/\s+/g, ' ').trim() : null;
}

// Mở dropdown chọn tài khoản. Nút mở hiển thị nhãn span.acc-btn-text ("Tất cả Zalo" hoặc
// tên tài khoản đã chọn lần trước). Thử vài selector phòng khi DOM đổi.
async function openAccountDropdown(page) {
  await waitControl(page, '.acc-btn-text', 'nút chọn tài khoản');
  if (await accountListVisible(page)) return true;
  const tries = ['.acc-btn-text', '.acc-btn', '[class*="acc-btn"]', '[aria-haspopup="menu"]', '[aria-haspopup]'];
  for (const sel of tries) {
    const loc = page.locator(sel).first();
    if (!(await loc.count().catch(() => 0))) continue;
    await loc.click({ timeout: 10000 });
    await waitUntil(page, 'danh sách tài khoản', () => accountListVisible(page));
    return true;
  }
  return accountListVisible(page);
}

// Đọc trạng thái các dòng tài khoản trong dropdown, đồng thời ĐÁNH SỐ mỗi dòng (data-mi-idx)
// để click lại bằng locator. Bỏ qua dòng "Tất cả Zalo" (không có .acc-tick). PHẢI đọc lại
// trước mỗi lần click vì Vue re-render xoá data-mi-idx.
async function readAccountRows(page) {
  return page.evaluate(() => {
    const normJs = (s) => (s || '').normalize('NFC').replace(/\s+/g, ' ').trim();
    const rows = [];
    Array.from(document.querySelectorAll('.v-list .v-list-item')).forEach((el, i) => {
      el.setAttribute('data-mi-idx', String(i));
      const tick = el.querySelector('.acc-tick');
      if (!tick) return;                       // dòng "Tất cả Zalo" — bỏ qua
      const titleEl = el.querySelector('.v-list-item-title');
      rows.push({
        idx: i,
        title: titleEl ? normJs(titleEl.textContent) : '',
        on: tick.classList.contains('on'),
      });
    });
    return rows;
  });
}

async function clickAccountRowByIdx(page, idx) {
  const loc = page.locator(`.v-list-item[data-mi-idx="${idx}"]`).first();
  try { await loc.scrollIntoViewIfNeeded({ timeout: 2000 }); } catch {}
  const title = await loc.locator('.v-list-item-title').textContent();
  const wasOn = await loc.locator('.acc-tick').evaluate(el => el.classList.contains('on'));
  await loc.click({ timeout: 10000 });
  await waitUntil(page, 'trạng thái chọn tài khoản', async () => {
    const row = (await readAccountRows(page)).find(r => ACC_NORM(r.title) === ACC_NORM(title));
    return row && row.on !== wasOn;
  });
}

/**
 * Chọn đúng 1 tài khoản Zalo trong dropdown Vuetify của basso.vn. Trả về true nếu xác minh
 * (read-back) đúng 1 tài khoản cần gửi đang "on", ngược lại false (caller nên HUỶ gửi).
 */
async function selectZaloAccount(page, accountLabel) {
  if (!accountLabel) return false;
  const want = ACC_NORM(accountLabel);

  // Đã đúng tài khoản từ lần gửi trước (VD gửi liên tiếp nhiều khách cùng 1 tài khoản,
  // keepContext=true giữ nguyên page) -> khỏi mở dropdown/tick lại, đỡ thao tác thừa.
  const currentLabel = await currentAccountButtonLabel(page);
  if (currentLabel && ACC_NORM(currentLabel) === want) {
    return true;
  }

  if (!(await openAccountDropdown(page))) {
    await shot(page, '02b-account-dropdown-fail');
    return false;
  }
  await waitUntil(page, 'tài khoản cần chọn tải xong', async () =>
    (await readAccountRows(page)).some(r => ACC_NORM(r.title) === want));

  // Hội tụ về trạng thái mong muốn: mỗi vòng sửa ĐÚNG 1 việc rồi đọc lại (vì click làm Vue
  // re-render → phải re-mark data-mi-idx). Tối đa 8 vòng cho an toàn.
  for (let pass = 0; pass < 8; pass += 1) {
    // eslint-disable-next-line no-await-in-loop
    const rows = await readAccountRows(page);
    const target = rows.find((r) => ACC_NORM(r.title) === want);
    if (!target) {
      // List có thể chưa render xong ở vòng đầu — chờ rồi thử lại vài lần.
      if (pass < 2) { await sleep(page, 700); continue; }
      await shot(page, '02b-account-notfound');
      throw new Error(`KHONG_THAY_TAI_KHOAN_ZALO: không thấy tài khoản "${accountLabel}". Có: ${JSON.stringify(rows.map((r) => r.title))}`);
    }
    const wrongOn = rows.find((r) => r.on && r.idx !== target.idx);
    if (wrongOn) {                               // còn tài khoản KHÁC đang chọn → bỏ tick
      await clickAccountRowByIdx(page, wrongOn.idx);
      continue;
    }
    if (!target.on) {                            // tài khoản cần gửi chưa tick → tick
      await clickAccountRowByIdx(page, target.idx);
      continue;
    }
    break;                                       // target "on" + không thừa → xong
  }

  // READ-BACK xác minh: CHỈ đúng 1 tài khoản "on" và đó là tài khoản cần gửi.
  const onRows = (await readAccountRows(page)).filter((r) => r.on).map((r) => r.title);
  const ok = onRows.length === 1 && ACC_NORM(onRows[0]) === want;

  // Đóng dropdown để bước tìm hội thoại đọc đúng danh sách đã lọc + không bị overlay che click.
  await page.keyboard.press('Escape').catch(() => {});
  if (await accountListVisible(page)) await page.locator('.acc-btn-text').first().click({ timeout: 10000 });
  await waitUntil(page, 'đóng danh sách tài khoản', async () => !(await accountListVisible(page)));
  await waitChatReady(page);

  await shot(page, '02-account-selected');
  if (!ok) {
    await shot(page, '02c-account-verify-fail');
  }
  return ok;
}

/**
 * Liệt kê TẤT CẢ tài khoản Zalo mà profile đang thấy trong dropdown chọn account.
 * Dùng cho `npm run accounts` để kiểm tra profile đăng nhập những Zalo nào + lấy đúng tên
 * điền ZALO_ACCOUNT_MAP. Trả về string[] (đã loại "Tất cả Zalo"), [] nếu không đọc được.
 */
async function listZaloAccounts(page) {
  if (!(await openAccountDropdown(page))) {
    await shot(page, '02b-account-dropdown-fail');
    return [];
  }
  await sleep(page, 600);
  await shot(page, '02a-account-search');
  const rows = await readAccountRows(page);
  // Đóng dropdown lại cho gọn.
  await page.keyboard.press('Escape').catch(() => {});
  const seen = new Set();
  return rows
    .map((r) => norm(r.title))
    .filter((t) => t && !seen.has(t) && (seen.add(t), true));
}

/**
 * Bấm 1 tab trên thanh lọc .filter-bar của zalo.basso.vn theo VỊ TRÍ (đáng tin nhất). DOM thật:
 * các nút .filter-btn KHÔNG có class/id cố định — aria-describedby là id tooltip ĐỘNG, icon là
 * <svg> chung không có class. Thứ tự ổn định: [0] Thư, [1] Chưa đọc, [2] Cá nhân, [3] Nhóm...
 * Nút đang chọn có class .filter-active -> dùng để XÁC MINH và BỎ QUA nếu đã đúng tab (bấm lại nút
 * đang active có thể làm BỎ chọn). Dự phòng: hover đọc tooltip theo nhãn, rồi selector đoán.
 * @param {number} index vị trí nút (0-based) cần bấm (Cá nhân=2, Nhóm=3)
 */
async function clickFilterTab(page, wantLabel, index, guessSelectors = []) {
  const want = String(wantLabel).toLowerCase();
  const shotName = `02d-tab-${want.replace(/\s+/g, '-')}`;
  const isActive = (btn) => btn.evaluate((el) => el.classList.contains('filter-active')).catch(() => false);
  const btns = page.locator('.filter-bar .filter-btn');
  await waitControl(page, '.filter-bar .filter-btn', 'bộ lọc hội thoại');
  const n = await btns.count().catch(() => 0);

  // (1) CHÍNH — theo VỊ TRÍ + xác minh .filter-active. Đã active sẵn -> THÔI (không bấm lại kẻo bỏ chọn).
  if (index != null && n > index) {
    const btn = btns.nth(index);
    try {
      if (await isActive(btn)) { await shot(page, shotName); return true; }
      await btn.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
      await btn.click({ timeout: 3000 });
      await waitUntil(page, 'bộ lọc hội thoại được chọn', () => isActive(btn));
      if (await isActive(btn)) { await shot(page, shotName); return true; }
    } catch (err) { if (/UI_NOT_READY|Timeout/i.test(err.message)) throw err; }
  }

  // (2) DỰ PHÒNG — hover từng nút đọc tooltip qua aria-describedby, bấm nút khớp nhãn + xác minh.
  for (let i = 0; i < n; i += 1) {
    const btn = btns.nth(i);
    try {
      // eslint-disable-next-line no-await-in-loop
      await btn.hover({ timeout: 1500 });
      // eslint-disable-next-line no-await-in-loop
      await sleep(page, 250);
      // eslint-disable-next-line no-await-in-loop
      const label = await btn.evaluate((el) => {
        const id = el.getAttribute('aria-describedby');
        const tip = id ? document.getElementById(id) : null;
        return (tip ? tip.textContent : '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
      }).catch(() => '');
      if (label && label.includes(want)) {
        // eslint-disable-next-line no-await-in-loop
        if (await isActive(btn)) { await shot(page, shotName); return true; }
        // eslint-disable-next-line no-await-in-loop
        await btn.click({ timeout: 3000 });
        // eslint-disable-next-line no-await-in-loop
        await waitUntil(page, 'bộ lọc hội thoại được chọn', () => isActive(btn));
        // eslint-disable-next-line no-await-in-loop
        if (await isActive(btn)) { await shot(page, shotName); return true; }
      }
    } catch (err) { if (/UI_NOT_READY|Timeout/i.test(err.message)) throw err; }
  }

  // (3) Fallback selector đoán — phòng khi DOM đổi hoàn toàn.
  for (const sel of guessSelectors) {
    const loc = page.locator(sel).first();
    try {
      if (!(await loc.count().catch(() => 0))) continue;
      await loc.click({ timeout: 3000 });
      await waitUntil(page, 'bộ lọc hội thoại được chọn', () => isActive(loc));
      await shot(page, shotName);
      return true;
    } catch (err) { if (/UI_NOT_READY|Timeout/i.test(err.message)) throw err; }
  }
  return false;
}

// Bấm tab "Nhóm" (icon 2 người) — .filter-btn thứ 4 (index 3) trên .filter-bar của zalo.basso.vn.
const clickGroupTab = (page) => clickFilterTab(page, 'nhóm', 3,
  ['[aria-label*="nhóm" i]', '[title*="nhóm" i]', 'button:has(.mdi-account-group)', 'button:has(.mdi-account-multiple)']);
// Bấm tab "Cá nhân" (icon 1 người) — .filter-btn thứ 3 (index 2); dùng cho kiểu báo cá nhân.
const clickPersonalTab = (page) => clickFilterTab(page, 'cá nhân', 2,
  ['[aria-label*="cá nhân" i]', '[title*="cá nhân" i]']);

/**
 * Tìm và mở hội thoại khách theo KIỂU BÁO của NV (notifyTarget):
 * Khi gõ SĐT, panel có 3 mục: "Người dùng Zalo" (user cá nhân — click vào mở chat 1-1 MỚI, SAI chỗ),
 * "Trò chuyện" (hội thoại/nhóm đã đặt tên sẵn của khách), "Tin nhắn" (chat 1-1). CẢ 2 KIỂU BÁO đều
 * CHỈ chọn hàng trong mục "Trò chuyện"; chỉ khác ở tab lọc bấm trước:
 *  - 'group' (mặc định): BẤM TAB "NHÓM" trước.
 *  - 'personal': BẤM TAB "CÁ NHÂN" trước.
 * Nếu mục "Trò chuyện" có CẢ chat 1-1 lẫn nhóm cho cùng khách (Zalo hay liệt kê cá nhân TRƯỚC nhóm),
 * chọn đúng hàng theo kiểu báo: nhóm -> hàng có avatar GHÉP nhiều thành viên (collage); cá nhân ->
 * hàng 1 avatar. Chỉ phân giải khi có >1 hàng khớp (1 hàng thì lấy luôn) — nhưng dù chỉ 1 hàng, hàng
 * đó vẫn phải ĐÚNG loại đang cần (xem kiểm tra `rect.isGroup` ngay dưới).
 * KHÔNG khớp được trong "Trò chuyện" -> DỪNG (ném lỗi): KHÔNG lấy đại hàng trên cùng, KHÔNG fallback
 * sang "Người dùng Zalo"/"Tin nhắn" -> tránh mở chat mới / gửi nhầm người. Khớp được nhưng SAI LOẠI
 * (vd cần Nhóm mà hàng khớp duy nhất lại là chat 1-1) -> CŨNG DỪNG (ném lỗi `SAI_LOAI_HOI_THOAI`) —
 * tránh âm thầm gửi nhầm loại hội thoại so với "Kiểu báo riêng" đã cấu hình cho khách.
 *
 * Gõ THẲNG SĐT vào ô tìm (SĐT duy nhất, khớp chính xác hơn tên). Có SĐT mà KHÔNG khớp được
 * hội thoại -> DỪNG LUÔN, KHÔNG fallback sang tìm theo TÊN (tránh khớp nhầm hội thoại của
 * khách KHÁC trùng tên, không nằm trong whitelist). Chỉ tìm theo TÊN khi không có SĐT.
 * Click bằng element thật (Playwright cuộn tới + chờ actionable); mất hàng thì dừng.
 * @param {object} p { name, phone, strictMatch, notifyTarget }
 */
async function searchAndClickConversation(page, { name, phone, strictMatch = false, notifyTarget = 'group' }) {
  const isPersonal = notifyTarget === 'personal';
  // LOG CHẨN ĐOÁN: nếu dòng này KHÔNG hiện -> runner đang chạy code CŨ (chưa pull/restart).
  // Nếu hiện notifyTarget=group cho NV báo cá nhân -> server chưa restart hoặc đơn không khớp account.
  console.log(`[mi] tìm hội thoại: notifyTarget=${notifyTarget} -> bấm tab ${isPersonal ? 'CÁ NHÂN' : 'NHÓM'} | phone=${phone || '-'} name=${name || '-'}`);
  // TEST_MODE: whitelist chỉ chặn theo SĐT (phoneAllowed). Nếu cho khớp theo TÊN, có thể mở
  // nhầm hội thoại của 1 khách KHÁC trùng tên (không nằm trong whitelist). -> Khi TEST_MODE,
  // CHỈ khớp theo SĐT đã whitelist, bỏ qua tìm theo tên cho an toàn.
  if (testModeStore.get().testMode && phone) name = undefined;
  // Chờ và xác nhận bộ lọc trước khi tìm kiếm.
  const filterReady = isPersonal ? await clickPersonalTab(page) : await clickGroupTab(page);
  if (!filterReady) throw new Error('UI_NOT_READY: không xác nhận được bộ lọc hội thoại; đã dừng.');
  const searchBox = await waitControl(page, SEARCH_SELECTOR, 'ô tìm kiếm hội thoại', { editable: true });

  // typeTerm: từ khoá GÕ vào ô tìm (ưu tiên SĐT). matchTerms: danh sách chuỗi để khớp hàng
  // hội thoại (SĐT và/hoặc tên) — null/[] -> lấy hàng trên cùng.
  // section: nhãn mục kết quả được phép chọn ('Trò chuyện' | 'Tin nhắn' | 'Người dùng Zalo'),
  // null = không giới hạn. Khi search SĐT panel có 3 mục: "Người dùng Zalo" (user cá nhân),
  // "Trò chuyện" (hội thoại/nhóm đặt tên), "Tin nhắn" (chat 1-1). Báo nhóm -> "Trò chuyện";
  // báo cá nhân -> "Tin nhắn" (chat 1-1 thật), fallback "Người dùng Zalo".
  async function attempt(typeTerm, matchTerms, section = 'Trò chuyện', nameHint = '') {
    if (!typeTerm) return null;
    await searchBox.fill('');
    await searchBox.fill(String(typeTerm));
    await waitUntil(page, 'từ khóa tìm kiếm', async () =>
      await searchBox.inputValue() === String(typeTerm) && await notBusy(page));

    const scan = () => page.evaluate(({ matchTerms, section, preferGroup, nameHint }) => {
      const deacc = (s) => (s || '').normalize('NFC').normalize('NFD')
        .replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
      // Lõi SĐT: bỏ ký tự không phải số + tiền tố 84/0 để khớp dù định dạng khác.
      const phoneCore = (s) => (s || '').replace(/\D/g, '').replace(/^84/, '').replace(/^0/, '');

      // Thu thập MỌI heading mục kết quả + toạ độ (1 nhãn có thể xuất hiện nhiều nơi, vd "Tin nhắn"
      // vừa là tiêu đề trang vừa là tên mục -> lấy TẤT CẢ). Khớp CHÍNH XÁC text (nhãn lá).
      const headingTops = (label) => {
        const want = label.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
        const out = [];
        for (const el of document.querySelectorAll('div,span,p,h1,h2,h3,h4,h5,h6,label,small')) {
          const txt = (el.textContent || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
          if (txt !== want) continue;
          const r = el.getBoundingClientRect();
          if (r.height > 0 && r.width > 0) out.push(r.top);
        }
        return out;
      };
      const heads = [];
      for (const label of ['Người dùng Zalo', 'Trò chuyện', 'Tin nhắn']) {
        for (const top of headingTops(label)) heads.push({ label: label.toLowerCase(), top });
      }
      heads.sort((a, b) => a.top - b.top);
      // Mục của 1 hàng = heading GẦN NHẤT nằm TRÊN nó (bền khi "Tin nhắn" trùng tiêu đề trang:
      // heading gần hơn ghi đè). '' nếu không có heading nào ở trên.
      const sectionOf = (r) => {
        const cy = r.top + r.height / 2;
        let cur = '';
        for (const h of heads) { if (h.top <= cy) cur = h.label; else break; }
        return cur;
      };
      const want = section ? section.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase() : '';
      const inSection = (r) => {
        if (!want) return true;          // null -> không giới hạn
        if (!heads.length) return true;  // không thấy heading -> best-effort, không lọc
        return sectionOf(r) === want;
      };

      const terms = (matchTerms || [])
        .map((m) => ({
          text: deacc(m),
          phone: /^[\d\s+().-]+$/.test(String(m || '')) ? phoneCore(m) : '',
        }))
        .filter((m) => m.text || m.phone);
      const els = document.querySelectorAll(
        '[class*="conversation"], [class*="contact"], [class*="chat"], '
        + '[class*="list-item"], [class*="message-item"], li, a[href]'
      );
      // Xoá cờ target cũ trước mỗi lần quét để chỉ còn 1 phần tử được đánh dấu.
      document.querySelectorAll('[data-mi-target]').forEach((e) => e.removeAttribute('data-mi-target'));
      let topmost = null; // hàng trên cùng khi không có từ khoá khớp
      const matches = []; // hàng khớp text — để phân biệt nhóm/cá nhân khi mục có nhiều hàng
      const sectionRows = []; // MỌI hàng trong đúng mục (kể cả không khớp text) — dùng khi mục chỉ
      // có đúng 1 hàng: lúc đó Zalo đã tự lọc theo SĐT gõ vào ô tìm rồi (nhóm đặt tên riêng có thể
      // không hiện SĐT trong tên/preview), nên 1 hàng duy nhất trong mục vẫn tin tưởng lấy được.
      for (const el of els) {
        const r = el.getBoundingClientRect();
        if (!(r.width > 150 && r.height > 30 && r.height < 220 && r.top >= 0)) continue;
        if (!inSection(r)) continue;     // chỉ nhận hàng thuộc đúng mục (section) cần tìm
        const raw = el.textContent || '';
        const t = deacc(raw);
        const tPhone = phoneCore(raw);
        if (terms.length) {
          const hit = terms.some((m) =>
            (m.text && t.includes(m.text)) || (m.phone && tPhone.includes(m.phone)));
          // Nhận diện NHÓM: avatar là ẢNH GHÉP nhiều thành viên (collage >=2 ảnh) hoặc có icon nhóm.
          // Chat 1-1 (cá nhân) chỉ có 1 avatar. Dùng để chọn ĐÚNG hàng khi mục có cả 2 loại
          // (vd: mục "Trò chuyện" liệt kê chat 1-1 TRƯỚC, nhóm SAU cho cùng 1 khách).
          const imgCount = el.querySelectorAll('img').length;
          const hasGroupIcon = !!el.querySelector('.mdi-account-group, .mdi-account-multiple');
          const isGroup = imgCount >= 2 || hasGroupIcon;
          const entry = { el, area: r.width * r.height, rect: r, isGroup, textDeacc: t };
          sectionRows.push(entry);
          if (hit) matches.push(entry);
        } else if (!topmost || r.top < topmost.top) {
          topmost = { el, top: r.top, rect: r };
        }
      }
      let pick = null;
      let ambiguous = false; // >1 hàng khớp khác nhau -> đủ dữ liệu để đòi hỏi đúng loại (isGroup)
      if (terms.length) {
        // sectionRows có thể dính PHẦN TỬ LỒNG NHAU cho CÙNG 1 hàng hiển thị (vd hàng có thêm
        // badge/tag riêng — "KHÁCH SALE", "Cách giao hàng tùy lúc" — mà badge đó lại khớp 1 trong
        // các pattern selector ở trên) -> đếm sectionRows.length thô có thể lệch khỏi số hàng THẬT
        // nhìn thấy trên màn hình, làm trustOnlyRow/nameMatches bên dưới (yêu cầu đếm CHÍNH XÁC 1
        // hoặc >1) trượt oan dù chỉ có đúng 1 hàng. Lọc wrapper NGAY Ở ĐÂY (hàng nào chứa hàng khác
        // trong cùng mục -> loại, giữ hàng lá) trước khi đếm, thay vì chỉ lọc sau khi đã chọn pool0.
        const sectionLeaves = sectionRows.filter((a) => !sectionRows.some((b) => b.el !== a.el && a.el.contains(b.el)));
        // Không hàng nào khớp text nhưng mục chỉ có ĐÚNG 1 hàng và đang tìm bằng SĐT -> hàng đó
        // CÓ THỂ là kết quả Zalo đã tự lọc theo SĐT (chỉ là không hiện số trong tên/preview, vd nhóm
        // đặt tên riêng) — NHƯNG Zalo search theo SĐT cũng có thể trả về 1 NHÓM CỘNG ĐỒNG không liên
        // quan (có thành viên đăng ký đúng SĐT này). Rủi ro gửi nhầm chỉ có ở NHÓM (cộng đồng lạ) ->
        // CHỈ đối chiếu tên khách khi hàng là NHÓM; hàng không chứa tên khách -> KHÔNG tin (coi như
        // không tìm thấy), tránh gửi nhầm đơn hàng/thông tin riêng ra nhóm công khai không liên quan.
        // Hàng là CHAT CÁ NHÂN (1-1) thì tin như cũ dù tên hiển thị đã bị CSKH đổi khác tên khách
        // trong đơn hàng — search SĐT ra đúng 1 chat 1-1 không thể là "nhóm lạ" nên không cần đối
        // chiếu tên, tránh bỏ lỡ hội thoại đúng chỉ vì tên hiển thị không khớp.
        // Không có nameHint để đối chiếu (hiếm) thì vẫn tin như cũ, không còn cách nào khác.
        // KHÔNG áp dụng khi tìm bằng TÊN (dễ khớp nhầm khách khác trùng tên) hoặc khi mục có nhiều
        // hơn 1 hàng (không còn cách phân biệt hàng nào đúng nếu bỏ đối chiếu text).
        const nameNeedle = nameHint ? deacc(nameHint) : '';
        const trustOnlyRow = !matches.length && sectionLeaves.length === 1 && terms.some((m) => m.phone)
          && (!sectionLeaves[0].isGroup || !nameNeedle || sectionLeaves[0].textDeacc.includes(nameNeedle));
        // Nhiều hàng khớp SĐT (Zalo đã tự lọc khi gõ SĐT) nhưng KHÔNG hàng nào hiện SĐT trong
        // tên/preview (nhóm đặt tên riêng) -> đối chiếu thêm bằng tên Zalo đã LƯU SẴN cho đúng SĐT
        // này (Danh bạ, không phải tên khách tự nhập nên không lo trùng người khác). Chỉ nhận khi
        // khớp CHÍNH XÁC đúng 1 hàng; khớp 0 hay >1 hàng thì vẫn chưa đủ chắc, để pool0 rỗng như cũ.
        const nameMatches = (!matches.length && sectionLeaves.length > 1 && nameNeedle)
          ? sectionLeaves.filter((r) => r.textDeacc.includes(nameNeedle))
          : [];
        const pool0 = trustOnlyRow ? sectionLeaves : (nameMatches.length === 1 ? nameMatches : matches);
        // Bỏ WRAPPER: hàng nào CHỨA hàng khớp khác -> loại (giữ hàng lá thật, tránh trúng vùng bọc mục).
        const leaves = pool0.filter((a) => !pool0.some((b) => b.el !== a.el && a.el.contains(b.el)));
        let pool = leaves.length ? leaves : pool0;
        ambiguous = pool.length > 1;
        // CHỈ dùng nhóm/cá nhân để PHÂN GIẢI khi có >1 hàng khớp (giữ nguyên case chỉ 1 hàng, tránh
        // phá luồng phổ biến nếu nhận diện avatar sai). preferGroup: báo nhóm -> chọn hàng nhóm.
        if (pool.length > 1) {
          const want = pool.filter((c) => c.isGroup === preferGroup);
          if (want.length) pool = want;   // có hàng đúng kiểu báo -> chỉ xét chúng
        }
        // Trong nhóm ứng viên còn lại: chọn hàng NHỎ NHẤT (hàng thật, không phải wrapper còn sót).
        for (const c of pool) if (!pick || c.area < pick.area) pick = c;
      } else {
        pick = topmost;
      }
      if (!pick) return null;
      // Đánh dấu để click bằng element thật (auto-scroll + actionable) thay vì chỉ toạ độ.
      pick.el.setAttribute('data-mi-target', '1');
      const rr = pick.rect;
      return {
        x: rr.left + rr.width / 2, y: rr.top + rr.height / 2, isGroup: !!pick.isGroup, ambiguous,
        identity: (pick.el.textContent || '').normalize('NFC').replace(/\s+/g, ' ').trim(),
      };
    }, { matchTerms, section, preferGroup: !isPersonal, nameHint });

    // Give slow search up to 30s; require the same matching row for one second.
    let rect = null;
    let previous = '';
    let stableSince = null;
    const deadline = Date.now() + 30000;
    do {
      await page.waitForTimeout(250);
      rect = await notBusy(page) ? await scan() : null;
      const signature = rect ? JSON.stringify(rect) : '';
      if (signature && signature === previous) {
        if (Date.now() - stableSince >= 1000) break;
      } else { previous = signature; stableSince = Date.now(); }
      rect = null;
    } while (Date.now() < deadline);
    await shot(page, '03-searched');
    if (rect) console.log(`[mi] khớp hội thoại mục "${section}": isGroup=${rect.isGroup} ambiguous=${rect.ambiguous} (cần ${isPersonal ? 'cá nhân' : 'nhóm'})`);
    return rect;
  }

  let rect = null;
  // CẢ 2 kiểu báo (cá nhân/nhóm) đều CHỈ chọn trong mục "Trò chuyện" — hội thoại có sẵn của khách.
  // Loại "Người dùng Zalo" (click vào mở chat 1-1 MỚI -> sai chỗ) và "Tin nhắn"; không có -> DỪNG.
  const primary = 'Trò chuyện';
  // Có SĐT -> CHỈ tìm theo SĐT (duy nhất, khớp chính xác hơn tên); KHÔNG lẫn TÊN vào matchTerms
  // gõ tìm (tên có thể trùng/là tiền tố của khách khác không nằm trong whitelist, vd "Nguyễn Anh"
  // khớp nhầm "Nguyễn Anh Kiệt") -> gửi nhầm người. Tên đã lưu cho đúng SĐT này chỉ dùng để PHÂN
  // GIẢI khi "Trò chuyện" ra NHIỀU hàng mà không hàng nào khớp SĐT (xem nameHint trong attempt),
  // không bao giờ dùng làm từ khoá gõ tìm khi đã có SĐT.
  if (phone) rect = await attempt(phone, [phone], primary, name);
  else if (name) rect = await attempt(name, [name], primary);

  // Không khớp chắc trong "Trò chuyện" -> DỪNG LUÔN (cả tay & bot): KHÔNG lấy đại hàng trên cùng,
  // KHÔNG fallback sang "Người dùng Zalo"/"Tin nhắn" -> tránh mở chat mới / gửi nhầm người.
  if (!rect) {
    await shot(page, '03b-conversation-notfound');
    const tag = strictMatch ? 'KHONG_THAY_HOI_THOAI (strict)' : 'KHONG_THAY_HOI_THOAI';
    throw new Error(`${tag}: không tìm thấy hội thoại cho "${phone || name}" trong mục "Trò chuyện". Kiểm tra khách đã có hội thoại (đặt tên sẵn) trong "Trò chuyện" trên tài khoản này chưa.`);
  }
  // Tìm được hội thoại nhưng SAI LOẠI (cần Nhóm mà chỉ ra Cá nhân, hoặc ngược lại). CHỈ ném lỗi khi
  // "Trò chuyện" có >1 hội thoại khớp (rect.ambiguous) — tức có thật ứng viên khác để so sánh/chọn.
  // Khi CHỈ CÓ ĐÚNG 1 hội thoại khớp, không còn gì để đối chiếu nên KHÔNG ép theo isGroup: heuristic
  // nhận diện nhóm (đếm ảnh avatar ghép / icon nhóm) có thể sai với nhóm dùng avatar tuỳ chỉnh (logo
  // riêng thay vì ảnh ghép mặc định) -> từng gây SAI_LOAI_HOI_THOAI oan dù hội thoại đúng là nhóm cần
  // gửi (vd nhóm "[VLES-Basso] ..." dùng logo 1 ảnh). Hàng duy nhất khớp SĐT trong "Trò chuyện" luôn
  // là hội thoại có sẵn của khách đó trên tài khoản này -> tin tưởng lấy luôn.
  if (rect.ambiguous && rect.isGroup !== !isPersonal) {
    await shot(page, '03c-conversation-wrong-type');
    const wantLabel = isPersonal ? 'CÁ NHÂN' : 'NHÓM';
    const gotLabel = rect.isGroup ? 'NHÓM' : 'CÁ NHÂN';
    throw new Error(`SAI_LOAI_HOI_THOAI: cần hội thoại ${wantLabel} cho "${phone || name}" nhưng tài khoản này chỉ có hội thoại ${gotLabel} trong mục "Trò chuyện". Kiểm tra/tạo đúng loại hội thoại cho khách trên tài khoản này, hoặc xem lại "Kiểu báo riêng" trong Danh bạ.`);
  }
  // A stale row must fail safely; never click old screen coordinates.
  const target = page.locator('[data-mi-target]').first();
  await target.click({ timeout: 10000 });
  await waitControl(page, COMPOSER_SELECTOR, 'ô soạn tin của hội thoại', { editable: true });
  await shot(page, '04-conversation-opened');
}

// Bấm nút Gửi (.send-btn) — Playwright tự chờ tới khi hết disabled (nút bật khi ô soạn có
// nội dung/ảnh). Fallback nút theo chữ "Gửi"/"Send"; hết thời gian chờ thì dừng.
async function clickSend(page, onAttempt = null) {
  let button;
  await waitUntil(page, 'nút Gửi sẵn sàng', async () => {
    if (!(await notBusy(page))) return false;
    for (const selector of ['button.send-btn', 'button:has-text("Gửi")', 'button:has-text("Send")']) {
      const candidate = page.locator(selector).first();
      if (await candidate.isVisible() && await candidate.isEnabled()) { button = candidate; return true; }
    }
    return false;
  });
  if (typeof onAttempt === 'function') onAttempt();
  try { await button.click({ timeout: 10000 }); }
  catch (err) { throw new Error('NEEDS_CHECK: thao tác bấm Gửi bị gián đoạn; không bấm lại. ' + err.message); }
  await randomDelay(page, 1500, 2400);
  return true;
}

// Đính ảnh vào ô soạn tin. CÁCH CHÍNH: DÁN (paste) ảnh từ clipboard — dựng File rồi dispatch
// 'paste' kèm DataTransfer (gán clipboardData qua defineProperty vì constructor ClipboardEvent
// bỏ qua nó). DỰ PHÒNG: input[type=file] sẵn có / nút .ic-violet → menu "Hình ảnh" → filechooser.
// Trả true nếu đính được. (PORT Y HỆT Xeko.)
async function attachImages(page, imagePaths) {
  let uploaded = false;

  // (a) DÁN ảnh vào textarea.
  try {
    const files = imagePaths.map((p) => {
      const ext = path.extname(p).toLowerCase();
      const type = ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif'
        : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      return { name: path.basename(p), type, b64: fs.readFileSync(p).toString('base64') };
    });
    await page.locator('textarea.msg-textarea, textarea:visible').first().click({ timeout: 5000 }).catch(() => {});
    uploaded = await page.evaluate((files) => {
      const ta = document.querySelector('textarea.msg-textarea') || document.querySelector('textarea') || document.activeElement;
      if (!ta) return false;
      const dt = new DataTransfer();
      for (const f of files) {
        const bin = atob(f.b64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
        dt.items.add(new File([arr], f.name, { type: f.type }));
      }
      const evt = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(evt, 'clipboardData', { value: dt });
      ta.focus();
      ta.dispatchEvent(evt);
      return true;
    }, files);
    await sleep(page, 2000);
  } catch {
    uploaded = false;
  }

  // (b) DỰ PHÒNG: input[type=file] sẵn có; rồi .ic-violet → menu "Hình ảnh" → filechooser.
  if (!uploaded) {
    const setOnAnyInput = async () => {
      for (const input of await page.$$('input[type="file"]')) {
        try { await input.setInputFiles(imagePaths); return true; } catch {}
      }
      return false;
    };
    uploaded = await setOnAnyInput();
    if (!uploaded) {
      try {
        const attach = page.locator('button.ic-violet').first();
        const menuId = await attach.getAttribute('aria-controls').catch(() => null);
        let [chooser] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null),
          attach.click({ timeout: 5000 }).catch(() => {}),
        ]);
        if (!chooser) {
          await sleep(page, 600);
          const scope = menuId ? page.locator(`#${menuId}`) : page.locator('.v-overlay__content').last();
          const imgItem = scope.locator('.v-list-item, [role="menuitem"]')
            .filter({ hasText: /hình ảnh|ảnh|hình|image|photo/i }).first();
          if (await imgItem.count().catch(() => 0)) {
            [chooser] = await Promise.all([
              page.waitForEvent('filechooser', { timeout: 6000 }).catch(() => null),
              imgItem.click({ timeout: 4000 }).catch(() => {}),
            ]);
          }
        }
        if (chooser) { await chooser.setFiles(imagePaths); uploaded = true; }
        else { await sleep(page, 800); uploaded = await setOnAnyInput(); }
      } catch {}
    }
  }

  await sleep(page, 1500);
  await shot(page, '05-after-upload');
  return uploaded;
}

/**
 * Nhập và gửi tin nhắn (+ ảnh tuỳ chọn). PORT Y HỆT Xeko: GỬI ẢNH TRƯỚC thành 1 tin riêng,
 * RỒI GỬI TEXT thành tin riêng. textarea bind Vue v-model → fill() + bắn 'input' để BẬT nút Gửi;
 * KHÔNG gõ Enter (Enter chỉ xuống dòng).
 */
async function typeAndSend(page, message, imagePaths = [], onImageSent = null, onAttempt = null) {
  let sentAny = false;
  let evidence = null;

  // ----- 1. ẢNH: đính rồi gửi (1 tin riêng) -----
  if (imagePaths && imagePaths.length > 0) {
    const uploaded = await attachImages(page, imagePaths);
    if (!uploaded) throw new Error('KHONG_GUI_DUOC: không đính được đầy đủ ảnh; chưa gửi tin.');
    const composer = await waitControl(page, COMPOSER_SELECTOR, 'ô soạn tin', { editable: true });
    const verifier = await confirmation.armBasso(page, composer, '', { fileNames: imagePaths.map(p => path.basename(p)) });
    try {
      verifier.start();
      await clickSend(page, onAttempt);
      evidence = await verifier.wait();
      sentAny = true;
      if (typeof onImageSent === 'function') onImageSent();
    } finally { verifier.dispose(); }
    await sleep(page, 1500);
  }

  // ----- 2. TEXT: nhập vào textarea.msg-textarea rồi gửi -----
  // Require a reply from the exact send API with a Zalo message ID. The UI clears
  // its composer before the API finishes and catches errors, so DOM text is not proof.
  //
  // Chờ nội dung và nút Gửi sẵn sàng, bấm đúng một lần rồi chờ xác nhận.
  // Không bấm lại khi chưa rõ kết quả: tin có thể đã gửi nhưng đang hiển thị chậm.
  if (message) {
    const ta = await waitControl(page, COMPOSER_SELECTOR, 'ô soạn tin', { editable: true });


    await ta.fill(message);
    await ta.evaluate((el, val) => {
      el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, message);
    await waitUntil(page, 'nội dung tin nhắn', async () => await ta.inputValue() === message);
    await shot(page, '05-message-typed');
    const verifier = await confirmation.armBasso(page, ta, message);
    try {
      verifier.start();
      sendTrace.log('zalo.send.click-start');
      await clickSend(page, onAttempt);
      sendTrace.log('zalo.send.clicked');
      evidence = await verifier.wait();
    } catch (err) {
      await shot(page, '05-message-unconfirmed');
      throw err;
    } finally { verifier.dispose(); }
    sentAny = true;
  }

  await page.waitForTimeout(1500);
  await shot(page, '06-sent');
  if (sentAny && !evidence) throw new Error('NEEDS_CHECK: đã bấm gửi ảnh nhưng chưa có xác nhận gửi đầy đủ; kiểm tra hội thoại trước khi gửi lại.');
  if (!sentAny) {
    throw new Error('KHONG_GUI_DUOC: không gửi được tin nào (ảnh & text đều thất bại).');
  }
  return evidence;
}

/**
 * Tự tạo mã QR chuyển khoản sau khi báo hàng (modal "Tạo mã QR chuyển khoản" của zalo.basso.vn).
 *
 * ⚠️ CHƯA XÁC NHẬN TRÊN GIAO DIỆN THẬT (giống ghi chú selector Facebook trong README) — nút mở
 * modal và cách đọc/chọn 2 dropdown ("Nhóm khách", "Tài khoản nhận") viết theo cấu trúc Vuetify
 * suy đoán từ ảnh chụp, CẦN chạy `npm run local:debug` kiểm tra lại từng bước (ảnh ở screenshots/)
 * trước khi bật `QR_PAYMENT_ENABLED=true` cho luồng thật. Tắt mặc định để không gửi QR sai.
 *
 * Không throw ra ngoài: lỗi/không khớp mapping chỉ bỏ qua bước QR (tin báo hàng coi như đã gửi
 * xong), tránh biến 1 lỗi UI nhỏ thành NEEDS_CHECK cho cả lượt báo hàng đã thành công.
 *
 * @param {import('playwright').Page} page
 * @param {object} p
 * @param {string} p.account - tên account Zalo đang gửi (để tra bankAccountMap)
 * @param {number} p.amount  - số tiền cần điền vào ô "Số tiền"
 * @param {string} [p.nhomKhach] - "Nhóm khách" THẬT của đơn (Basso API, xem
 *        bassoApi.normalizeOrder → customerGroup) — có thì dùng luôn, không đọc DOM.
 * @param {string} [p.forceNhomKhach] - ép "Nhóm khách" (bỏ qua cả p.nhomKhach lẫn đọc DOM) để
 *        test mapping tay; chỉ dùng cho nút "Gửi thử".
 * @param {string} [p.phone] - SĐT khách (CHÍNH SĐT vừa dùng để tra cứu/mở hội thoại, xem
 *        searchAndClickConversation) — dự phòng điền ô "Nội dung chuyển khoản" dạng "DT<sdt>"
 *        khi Basso KHÔNG tự điền đúng dạng này (xem bước điền ngay dưới "Số tiền").
 * @returns {Promise<{sent:boolean, reason:string, amount:number, bankAccount?:string, nhomKhach?:string}>}
 */
async function sendQrPayment(page, { account, amount, nhomKhach: knownNhomKhach, forceNhomKhach, phone }) {
  const QR_DIALOG_TEXT = 'Tạo mã QR chuyển khoản';
  try {
    // button.ic-cyan xác nhận từ DevTools thật (giống pattern "button.ic-violet" = nút đính ảnh
    // trong attachImages) — nút này không có title/aria-label tĩnh, tooltip chỉ hiện khi hover
    // (aria-describedby trỏ tới overlay riêng) nên không dò được bằng [title]/[aria-label].
    const trigger = [
      page.locator('button.ic-cyan'),
      page.getByRole('button', { name: /tạo mã qr/i }),
      page.locator('[title*="Tạo mã QR" i]'),
      page.locator('[aria-label*="Tạo mã QR" i]'),
    ];
    // Toolbar icon có thể chưa kịp render ngay sau khi vừa gửi tin xong -> chờ (không check 1 lần
    // rồi bỏ cuộc), giống convention chờ UI ở các bước khác trong file này.
    let triggerBtn = null;
    await waitUntil(page, 'nút "Tạo mã QR chuyển khoản"', async () => {
      for (const candidate of trigger) {
        const el = candidate.first();
        if (await el.isVisible().catch(() => false)) { triggerBtn = el; return true; }
      }
      return false;
    }, { timeoutMs: 15000 }).catch(() => {});
    if (!triggerBtn) return { sent: false, reason: 'QR_KHONG_THAY_NUT_MO', amount };
    await triggerBtn.click({ timeout: 5000 }).catch(() => {});

    const dialog = page.locator('.v-dialog:visible, [role="dialog"]:visible').filter({ hasText: QR_DIALOG_TEXT }).first();
    await waitUntil(page, 'modal "Tạo mã QR chuyển khoản"', async () => await dialog.isVisible().catch(() => false));
    await shot(page, 'qr-01-modal-opened');

    const fieldControl = (labelText) => dialog.locator(`:text-is("${labelText}")`)
      .locator('xpath=following::*[self::input or self::select or contains(@class,"v-select") or contains(@class,"v-field")][1]')
      .first();
    const readControlText = readQrControl;

    // --- "Nhóm khách": ưu tiên forceNhomKhach (ép tay để test), rồi tới nhomKhach THẬT lấy
    // từ Basso API (đáng tin hơn đọc DOM — xem bassoApi.normalizeOrder → customerGroup).
    // Không có cả 2 mới đọc DOM hiện tại (chat tool tự gán theo khách, bot chỉ ĐỌC không tự chọn).
    // Modal vừa mở: giá trị DOM có thể còn rỗng/cũ trước khi Vue gán xong theo khách (giống lỗi
    // đã gặp ở "Tài khoản nhận"/"Số tiền") -> chờ đọc ổn định (2 lần liên tiếp khớp nhau).
    let nhomKhach = forceNhomKhach ? String(forceNhomKhach).trim()
      : (knownNhomKhach ? String(knownNhomKhach).trim() : '');
    if (!nhomKhach) {
      const nhomKhachControl = fieldControl('Nhóm khách');
      await waitUntil(page, 'giá trị "Nhóm khách" ổn định', async () => {
        const current = await readControlText(nhomKhachControl);
        const stable = Boolean(current) && current === nhomKhach;
        nhomKhach = current;
        return stable;
      }).catch(() => {});
    }
    // Không khớp đúng nhóm khách của đơn -> tra tiếp dòng đặc biệt "Tất cả các khách" của
    // account đó (UI Cài đặt -> Chế độ cho chọn dòng này để áp dụng chung cho mọi loại khách).
    const accountMap = bankMapStore.asMap()?.[account];
    const bankAccount = accountMap?.[nhomKhach] || accountMap?.['Tất cả các khách'];
    if (!bankAccount) {
      await shot(page, 'qr-02-khong-co-mapping');
      await dialog.locator('button:has-text("Hủy"), button:has-text("Huỷ"), button[aria-label="close"], .v-dialog :text-is("×")').first().click({ timeout: 3000 }).catch(() => {});
      return { sent: false, reason: 'KHONG_CO_MAPPING_NGAN_HANG', amount, nhomKhach };
    }

    // --- Chọn đúng "Tài khoản nhận" rồi ĐỌC LẠI để xác nhận (không tin mù kết quả click) ---
    const taiKhoanControl = fieldControl('Tài khoản nhận');
    await selectQrBank(page, dialog, taiKhoanControl, bankAccount, waitUntil);
    await shot(page, 'qr-04-da-chon-tai-khoan');

    // --- Điền "Số tiền" rồi ĐỌC LẠI để xác nhận ---
    // fieldControl can resolve to Vuetify's wrapping div. Fill/read only
    // its actual input (or the control itself for a plain HTML input).
    const soTienControl = fieldControl('Số tiền')
      .locator('xpath=descendant-or-self::input[not(@type="hidden")]');
    await waitUntil(page, 'ô "Số tiền" sẵn sàng nhập', async () =>
      await soTienControl.count() === 1 && await soTienControl.isVisible() && await soTienControl.isEditable());
    await soTienControl.fill(String(amount));
    await waitUntil(page, 'ô "Số tiền" đã điền đúng', async () =>
      (await readControlText(soTienControl)).replace(/[^\d]/g, '') === String(amount));
    await shot(page, 'qr-05-da-dien-so-tien');

    // --- "Nội dung chuyển khoản": Basso thường tự điền dạng "DT<sdt>" (vd "DT0764523837") theo
    // khách đang mở hội thoại. Nếu KHÔNG tự điền đúng dạng này (trống hoặc khác) -> tự điền lại
    // bằng chính SĐT vừa dùng để tra cứu/mở hội thoại (p.phone), không đọc DOM/đoán khách khác.
    const phoneDigits = String(phone || '').replace(/\D/g, '');
    if (phoneDigits) {
      try {
        const noiDungControl = fieldControl('Nội dung chuyển khoản')
          .locator('xpath=descendant-or-self::input[not(@type="hidden")]');
        await waitUntil(page, 'ô "Nội dung chuyển khoản" sẵn sàng đọc', async () =>
          await noiDungControl.count() === 1 && await noiDungControl.isVisible());
        const current = (await readControlText(noiDungControl)).trim();
        if (!/^DT\d+$/i.test(current)) {
          const expected = `DT${phoneDigits}`;
          await noiDungControl.fill(expected);
          await waitUntil(page, 'ô "Nội dung chuyển khoản" đã điền đúng', async () =>
            (await readControlText(noiDungControl)).trim() === expected);
          await shot(page, 'qr-05b-da-dien-noi-dung');
        }
      } catch {
        // Không thấy/không điền được ô này -> bỏ qua, vẫn gửi QR với nội dung Basso đang có
        // (giống mọi lỗi khác ở bước QR: không làm fail tin báo hàng đã gửi thành công).
      }
    }

    // --- Bấm "Gửi QR" ---
    const sendBtn = dialog.locator('button:has-text("Gửi QR")').first();
    await sendBtn.click({ timeout: 5000 });
    await waitUntil(page, 'modal QR đóng sau khi gửi', async () => !(await dialog.isVisible().catch(() => false)));
    await shot(page, 'qr-06-da-gui');

    return { sent: true, reason: 'OK', amount, nhomKhach, bankAccount };
  } catch (err) {
    await shot(page, 'qr-99-loi');
    return { sent: false, reason: `LOI: ${err.message}`, amount };
  }
}

/**
 * Hàm chính: gửi 1 tin nhắn báo hàng về.
 * @param {object} p
 * @param {string} p.profile         - tên profile (account zalo) để load session
 * @param {string} [p.account]       - label account để chọn trong dropdown (nếu có)
 * @param {string} p.keyword         - SĐT khách (dùng để tìm + kiểm tra whitelist)
 * @param {string} [p.name]          - tên khách (dùng để tìm/khớp hội thoại)
 * @param {string} p.message         - nội dung tin nhắn
 * @param {string[]} [p.imagePaths]  - ảnh đính kèm (gửi trước, rồi mới gửi text). Mặc định text-only.
 * @param {'group'|'personal'} [p.notifyTarget] - kiểu báo của NV: chỉ khác tab lọc bấm trước
 *        ('group' -> tab Nhóm, 'personal' -> tab Cá nhân); cả 2 đều CHỈ chọn trong mục "Trò chuyện",
 *        không khớp -> dừng. Mặc định 'group'.
 * @param {boolean} [p.forceQr] - ép chạy bước tự tạo mã QR dù QR_PAYMENT_ENABLED đang tắt
 *        (chỉ dùng cho nút "Gửi thử" trên dashboard; /api/zalo/send chặn SĐT ngoài TEST_PHONES).
 * @param {string} [p.nhomKhach] - "Nhóm khách" THẬT của đơn (Basso API) — truyền xuống sendQrPayment
 *        để khỏi phải đọc DOM; luôn có hiệu lực (không cần forceQr).
 * @param {string} [p.forceNhomKhach] - ép "Nhóm khách" khi test QR (chỉ có hiệu lực cùng forceQr).
 * @returns {Promise<{ok:boolean}>}
 */
async function sendBaoHang({ profile = 'default', account, keyword, name, message, strictMatch = false, imagePaths = [], notifyTarget = 'group', keepContext = false, closeAfterSend = config.closeAfterSend, forceQr = false, nhomKhach, forceNhomKhach }) {
  // Bỏ khoảng trắng thừa khi copy SĐT trước khi kiểm tra và điền ô tìm Zalo.
  keyword = keyword == null ? '' : String(keyword).trim();
  if (!keyword && !name) throw new Error('Thiếu keyword (SĐT) hoặc name (tên khách).');
  if (!message && !(imagePaths && imagePaths.length)) throw new Error('Thiếu nội dung tin nhắn.');

  // CHẶN AN TOÀN: ở chế độ TEST chỉ gửi tới số nằm trong TEST_PHONES
  if (!phoneAllowed(keyword)) {
    throw new Error(`TEST_MODE: bỏ qua "${keyword}" — không nằm trong TEST_PHONES (an toàn, không gửi).`);
  }

  // Tuần tự hoá theo profile: không mở trùng userDataDir với lệnh đăng nhập/kiểm tra cùng profile.
  return withProfileLock(profile, async () => {
    let sending = false;
    let evidence;
    let resolvedAccount;
    let qrPayment;
    try {
      const { page } = await prepareWithRetry(profile, async page => {
        await gotoSalework(page);
        await ensureLoggedIn(page, { profile });

        // Chọn tài khoản Zalo: ưu tiên account truyền vào, sau đó tới DEFAULT_ZALO_ACCOUNT trong .env.
        // HUỶ gửi nếu không xác minh được đúng tài khoản — thà báo lỗi rõ ràng còn hơn âm thầm gửi
        // bằng tài khoản mặc định ("Tất cả Zalo") → gửi nhầm khách của tài khoản khác.
        const acct = account || config.defaultZaloAccount;
        resolvedAccount = acct;
        if (acct) {
          const ok = await selectZaloAccount(page, acct);
          if (!ok) {
            throw new Error(`KHONG_CHON_DUNG_TAI_KHOAN: không chọn/xác minh được tài khoản Zalo "${acct}". Đã huỷ gửi để tránh gửi nhầm tài khoản — mở lại Zalo Basso kiểm tra danh sách tài khoản đã kết nối.`);
          }
        } else if (strictMatch) {
          // Luồng TỰ ĐỘNG (strictMatch) mà KHÔNG biết gửi bằng account nào -> KHÔNG gửi. Nếu để
          // trống, ô lọc đang ở "Tất cả Zalo" sẽ quét hội thoại của MỌI account -> dễ gửi nhầm
          // khách của account khác. Cấu hình account cho NV (UI Tài khoản Zalo) hoặc AUTO_NOTIFY_ACCOUNT.
          throw new Error('KHONG_RO_TAI_KHOAN: luồng tự động không xác định được tài khoản Zalo để gửi (chưa map NV → account, cũng chưa đặt AUTO_NOTIFY_ACCOUNT). Đã huỷ để tránh gửi nhầm tài khoản.');
        }

        await searchAndClickConversation(page, { name, phone: keyword, strictMatch, notifyTarget });
        sendTrace.log('zalo.conversation.ready', { notifyTarget, strictMatch });
      });

      const uniqueImagePaths = [...new Set((imagePaths || []).map((p) => path.resolve(p)))];
      const checkpointKey = uniqueImagePaths.length
        ? imageCheckpointKey({ profile, account, keyword, name, message, imagePaths: uniqueImagePaths })
        : null;
      const imageAlreadySent = checkpointKey ? hasImageCheckpoint(checkpointKey) : false;
      if (imageAlreadySent) {
        console.warn('[zalo] Lần trước đã gửi ảnh nhưng text lỗi — retry chỉ gửi text để tránh ảnh trùng.');
      }

      evidence = await typeAndSend(
        page,
        message,
        imageAlreadySent ? [] : uniqueImagePaths,
        checkpointKey ? () => markImageCheckpoint(checkpointKey) : null,
        () => { sending = true; },
      );

      // Ảnh + text đã hoàn tất; xoá checkpoint để một yêu cầu gửi mới độc lập vẫn hoạt động.
      if (checkpointKey) clearImageCheckpoint(checkpointKey);

      // Tự tạo mã QR chuyển khoản — CHỈ khi đã bật qua QR_PAYMENT_ENABLED (mặc định tắt, xem
      // README) và nội dung có số tiền cần thanh toán dưới ngưỡng. Lỗi ở bước này KHÔNG được
      // làm fail tin báo hàng đã gửi thành công (xem ghi chú trong sendQrPayment).
      // Đọc lại mỗi lần gửi (không chỉ 1 lần lúc khởi động) -> bật/tắt qua UI Cài đặt -> Chế
      // độ có hiệu lực NGAY, không cần restart runner (xem qrEnabledStore.js).
      const qrShouldRun = (qrEnabledStore.get().enabled || forceQr) && message;
      // SĐT LOẠI TRỪ (Cài đặt -> Chế độ): bỏ qua tạo QR cho số này dù QR chuyển khoản đang bật —
      // tin báo hàng vẫn gửi bình thường, chỉ riêng bước QR bị chặn. Xem qrExcludePhonesStore.js.
      if (qrShouldRun && isTestPhone(keyword, qrExcludePhonesStore.get().excludePhones)) {
        qrPayment = { sent: false, reason: 'SDT_LOAI_TRU', amount: null };
      } else if (qrShouldRun) {
        // Hạn mức số tiền theo loại khách: "Khách Lẻ" gửi QR KHÔNG giới hạn số tiền; các loại
        // khách sỉ/CTV còn lại (Sỉ nhỏ/Sỉ vừa/Sỉ to/CTV...) vẫn áp mức cũ (QR_PAYMENT_MAX_AMOUNT,
        // mặc định 5 triệu). Dùng forceNhomKhach khi forceQr (nút "Gửi thử"), giống cách truyền
        // xuống sendQrPayment ngay dưới — chưa biết nhóm khách (phải đọc DOM trong sendQrPayment)
        // thì an toàn coi như KHÔNG phải Khách Lẻ, vẫn áp hạn mức.
        const qrNhomKhach = (forceQr && forceNhomKhach) ? forceNhomKhach : nhomKhach;
        const maxAmount = qrNhomKhach === 'Khách Lẻ' ? Infinity : config.qrPayment.maxAmount;
        const qr = shouldSendQr(message, { maxAmount, minAmount: config.qrPayment.minAmount });
        if (qr.send) {
          // forceNhomKhach CHỈ áp dụng khi forceQr (nút "Gửi thử") — không ảnh hưởng luồng báo hàng thật.
          // nhomKhach (API thật) thì luôn truyền xuống, kể cả luồng báo hàng thật.
          qrPayment = await sendQrPayment(page, { account: resolvedAccount, amount: qr.amount, nhomKhach, forceNhomKhach: forceQr ? forceNhomKhach : undefined, phone: keyword });
          if (!qrPayment.sent) console.warn(`[zalo] QR chuyển khoản bỏ qua: ${qrPayment.reason}`);
        } else {
          qrPayment = { sent: false, reason: qr.reason, amount: qr.amount };
        }
      }
    } catch (err) {
      if (sending && !/^(NEEDS_CHECK|KHONG_XAC_NHAN_DA_GUI):/.test(err.message)) throw new Error(`NEEDS_CHECK: chưa xác định kết quả gửi; kiểm tra hội thoại trước khi gửi lại. ${err.message}`);
      throw err;
    } finally {
      // A batch closes its profile at the account boundary; standalone sends close here.
      if (closeAfterSend && !keepContext) {
        try { await closeContext(profile); }
        catch (err) { throw new Error((sending ? 'NEEDS_CHECK: gửi đã chạy nhưng đóng browser lỗi. ' : 'ACCOUNT_UNAVAILABLE: ') + err.message); }
      }
    }
    return { ok: true, confirmation: evidence, qrPayment };
  });
}

/**
 * Kiểm tra 1 profile còn đăng nhập Zalo Basso không (mở trang chat rồi thử ensureLoggedIn).
 * Dùng cho cột "Kết nối" trên UI — gọi theo yêu cầu (không tự chạy mỗi lần load vì tốn browser).
 * @returns {Promise<{loggedIn:boolean, error?:string}>}
 */
async function checkLoggedIn(profile = 'default') {
  return withProfileLock(profile, async () => {
    const page = await getPage(profile);
    try {
      await gotoSalework(page);
      const r = await ensureLoggedIn(page, { profile });
      return { loggedIn: true, autoLoggedIn: !!(r && r.autoLoggedIn) };
    } catch (e) {
      return { loggedIn: false, error: e.message };
    } finally {
      if (config.closeAfterSend) await closeContext(profile);
    }
  });
}

module.exports = { sendBaoHang, gotoSalework, ensureLoggedIn, listZaloAccounts, checkLoggedIn, loginCredsFor, sendQrPayment };
