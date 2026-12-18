'use strict';
const { getHold, getOwner, begin, finish, hold, isUncertain } = require('./notificationHold');
const sendTrace = require('../shared/sendTrace');
const { canTryNextAccount, sendFacebookWithFallback } = require('./accountFallback');
const { once, pendingReport, withBrowserBatch, accountQueue } = require('./accountQueue');
const config = require('./config');
const { getOrders, updateOrderStatus, getArrivedItems, getOrderContent, refreshArrivedVnContent } = require('./bassoApi');
const { sendBaoHang, sendBaoHangFb } = require('./playwrightProxy');
const { buildBaoHangMessage, buildBaoShipMessage } = require('../shared/messageTemplate');
const { addReport, updateReport, getAutoRecord, recordAutoNotified, autoKey, autoKeyShip, getFbLink, getZaloName, getContactReportTarget } = require('./db');
const { withLock } = require('./lock');
const { resolveForOrder } = require('./accountResolver');

// Marker lỗi "chưa đăng nhập Zalo" do runner (salework.ensureLoggedIn) ném ra khi mở trình duyệt
// mà thấy trang login. Dùng để DỪNG NGAY báo loạt thay vì để mọi đơn còn lại failed như nhau.
const LOGIN_REQUIRED_RE = /CHUA_DANG_NHAP/i;
const isLoginRequiredError = (msg) => LOGIN_REQUIRED_RE.test(msg || '');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- Dừng báo loạt giữa chừng (do người dùng bấm nút "Dừng") ----
// Mỗi luồng báo hàng/báo ship có trạng thái chạy và dừng riêng.
// `bulkState().stop` = người dùng đã yêu cầu dừng loạt đang chạy; vòng lặp kiểm tra cờ này ở ranh giới
// giữa các đơn để DỪNG ngay — các đơn còn lại bỏ dở (KHÔNG đánh dấu đã báo, báo lại sau được).
const laneScope = require('../shared/notificationLane');
// stopToken tăng mỗi lần bấm Dừng THẬT SỰ (có loạt đang chạy) — dùng để phát hiện lượt đang XẾP
// HÀNG đợi khóa (vì loạt trước còn chạy) có bị yêu cầu dừng TRONG LÚC đợi không. Chỉ tự `stop`
// (reset mỗi lượt) không đủ: lượt đang đợi khóa chưa `running` nên không bị requestStopBulk() đụng
// tới, rồi khi loạt trước dừng/xong nhả khóa, lượt đang đợi cứ thế chạy tiếp như chưa hề có ai bấm
// Dừng — xem notifyOrders().
const bulkStates = { hang: { running: false, stop: false, stopToken: 0 }, ship: { running: false, stop: false, stopToken: 0 } };
const bulkState = () => bulkStates[laneScope.current()];

/** Có phiên báo loạt đang chạy không (để route/quyết định phản hồi). */
function isBulkRunning() { return Object.values(bulkStates).some(s => s.running); }

/**
 * Yêu cầu DỪNG loạt đang chạy. Chỉ có tác dụng khi đang chạy; đặt cờ để vòng lặp tự thoát ở đơn
 * kế tiếp (đơn đang gửi dở vẫn chạy xong), đồng thời tăng stopToken để lượt đang XẾP HÀNG đợi khóa
 * cũng biết mà dừng theo khi tới lượt (xem notifyOrders()). Trả true nếu có loạt để dừng, false nếu
 * không có gì đang chạy.
 */
function requestStopBulk() {
  if (!isBulkRunning()) return false;
  for (const state of Object.values(bulkStates)) if (state.running) { state.stop = true; state.stopToken += 1; }
  return true;
}

/**
 * Khoảng nghỉ NGẪU NHIÊN (ms) chèn GIỮA 2 khách liên tiếp khi báo loạt — tránh gửi dồn quá nhanh
 * (giảm rủi ro chống spam Zalo/FB). Đọc [minMs, maxMs] từ config.notify. Trả 0 (tắt) khi max<=0.
 * min>max thì hoán đổi để luôn hợp lệ.
 */
function betweenSendDelayMs() {
  let min = config.notify?.delayBetweenMinMs || 0;
  let max = config.notify?.delayBetweenMaxMs || 0;
  if (max <= 0) return 0;
  if (min > max) [min, max] = [max, min];
  return min + Math.floor(Math.random() * (max - min + 1));
}

/**
 * Nghỉ giữa 2 khách theo cấu hình (no-op nếu delay = 0). Chia nhỏ giấc ngủ để THOÁT SỚM khi người
 * dùng bấm Dừng — nếu không, dừng có thể phải chờ tới hết 1 nhịp nghỉ (mặc định 5–10s) mới ăn.
 * `bulkState().stop` chỉ bật khi có báo loạt tay đang chạy (requestStopBulk), nên nhánh này không ảnh
 * hưởng luồng auto (dùng chung hàm này nhưng không đặt cờ dừng).
 */
async function delayBetweenCustomers() {
  const ms = betweenSendDelayMs();
  if (ms <= 0) return;
  const STEP_MS = 250;
  for (let waited = 0; waited < ms; waited += STEP_MS) {
    if (bulkState().stop) return;
    // eslint-disable-next-line no-await-in-loop
    await sleep(Math.min(STEP_MS, ms - waited));
  }
}

/**
 * Khoảng "ân hạn" ngắn TRƯỚC khi thật sự gửi 1 đơn báo TAY — cho người dùng kịp bấm Dừng nếu lỡ
 * click. Chia nhỏ giấc ngủ (200ms) để cờ dừng ăn NGAY. Trả true nếu người dùng đã bấm Dừng trong
 * lúc chờ (=> hủy gửi), false nếu chờ xong bình thường. ms<=0 -> bỏ qua chờ, chỉ trả trạng thái cờ.
 */
async function graceBeforeSend(ms) {
  if (!ms || ms <= 0) return bulkState().stop;
  const STEP_MS = 200;
  for (let waited = 0; waited < ms; waited += STEP_MS) {
    if (bulkState().stop) return true;
    // eslint-disable-next-line no-await-in-loop
    await sleep(Math.min(STEP_MS, ms - waited));
  }
  return bulkState().stop;
}

/**
 * Báo hàng/ship cho 1 đơn: build tin nhắn -> gửi qua local-runner -> (tùy chọn) cập nhật
 * trạng thái về web -> ghi report.
 * @param {object} order - đơn đã chuẩn hóa
 * @param {object} [opts] { profile, account, messageOverride, kind, skipWebUpdate } kind = 'hang' | 'ship'
 */
/**
 * Mã đơn để HIỂN THỊ trên report = "Mã ĐH" (orderCode, vd BS26052646), KHÔNG phải id nội bộ (vd 546).
 * orderCode nằm trên từng sản phẩm nên: ưu tiên client gửi sẵn, không có thì tra qua getArrivedItems
 * (mọi luồng đều truyền đủ id/customerId/dateInventory nên luôn tra được), gộp các mã khác nhau
 * (1 dòng có thể nhiều SP). Không tra được (đơn không có SP, hoặc API rỗng/lỗi) -> trả null để UI
 * hiển thị "—". KHÔNG fallback về id nội bộ nữa để tránh nhầm id (546) với mã ĐH (BS...).
 * @param {object} order
 * @returns {Promise<string|null>}
 */
async function resolveOrderMeta(order) {
  let orderCode = order.orderCode && String(order.orderCode).trim() ? String(order.orderCode).trim() : null;
  let images = [];
  try {
    const { items } = await getArrivedItems({
      id: order.id,
      customerId: order.customerId,
      dateInventory: order.dateInventory,
    });
    const list = items || [];
    if (!orderCode) {
      const codes = [...new Set(list.map((it) => it.orderCode).filter(Boolean))];
      if (codes.length) orderCode = codes.join(', ');
      else console.warn(`[notify] đơn id=${order.id} không có mã ĐH (không có SP đã về) -> report để trống`);
    }
    // Ảnh SP để hiển thị thumbnail trên Lịch sử báo (giữ tối đa 20, UI cắt còn 4 + "+N").
    images = [...new Set(list.map((it) => it.image).filter(Boolean))].slice(0, 20);
  } catch (err) {
    console.warn(`[notify] không tra được SP cho đơn id=${order.id}: ${err.message}`);
  }
  return { orderCode, images };
}

async function notifyOne(order, opts = {}) {
  const kind = opts.kind === 'ship' ? 'ship' : 'hang';
  const newStatus = kind === 'ship' ? 'notified_ship' : 'notified_arrival';
  const holdKey = kind === 'ship' ? autoKeyShip(order) : autoKey(order);
  const holdOwner = once('holdOwner', () => require('node:crypto').randomUUID());
  const traceId = once('traceId', () => require('node:crypto').randomUUID());
  const held = getHold(holdKey);
  if (held && getOwner(holdKey) !== holdOwner) return { order, ok: false, needsCheck: true, error: held };

  // Tài khoản CHỌN TAY riêng cho đơn này (cột "Tài khoản gửi" trên dashboard, gắn kèm mỗi đơn khi
  // báo LOẠT — khác với opts.account/opts.profile vốn chỉ áp dụng khi gửi 1 đơn từ modal/nút icon
  // từng dòng). order-level được ưu tiên hơn opts-level nếu cả 2 cùng có.
  if (order.account || order.profile) {
    opts = { ...opts, account: order.account || opts.account, profile: order.profile || opts.profile };
  }

  // ÂN HẠN HỦY (chỉ gửi tay 1 đơn — route /api/notify truyền graceMs): chờ ngắn cho người dùng kịp
  // bấm Dừng nếu lỡ click. Bấm Dừng trong lúc này -> HỦY SẠCH: chưa gọi Basso, chưa ghi Lịch sử báo,
  // chưa đẩy job xuống runner nên tin CHẮC CHẮN chưa đi. `stopped` báo cho notifyOrders bỏ qua đơn này.
  if (await graceBeforeSend(opts.graceMs)) {
    return { order, ok: false, stopped: true, error: null };
  }

  // Keep the queue identity stable; resolve Basso content only at actual dispatch.
  const message = once('message', () => opts.messageOverride && opts.messageOverride.trim()
    ? opts.messageOverride.trim()
    : (kind === 'ship' ? buildBaoShipMessage(order) : buildBaoHangMessage(order)));

  // Tìm khách: dùng SĐT (whitelist + tìm) và tên (khớp hội thoại).
  // DANH BẠ ZALO: nếu SĐT khách có tên Zalo/FB đã lưu (import/nhập tay), dùng tên đó để KHỚP
  // hội thoại thay cho tên Basso (hay lệch tên hiển thị trên Zalo). SĐT vẫn là khoá chính;
  // tên Zalo chỉ là fallback (khách không SĐT / SĐT không ra hội thoại). Khách Facebook không
  // có SĐT thì lấy luôn tên Zalo làm từ khoá tìm.
  const zaloName = getZaloName(order.phone);
  const matchName = zaloName || order.customerName;
  const keyword = order.phone || zaloName || order.customerName;
  if (zaloName) {
    console.log(`[notify] danh bạ Zalo: ${order.phone || '-'} -> tên hội thoại "${zaloName}" (thay tên Basso "${order.customerName || '-'}")`);
  }

  // Tra mã ĐH + ảnh SP TRƯỚC khi gửi để dòng "đang báo" đã đủ thông tin hiển thị (chỉ tra 1 lần,
  // dùng lại cho cả lúc cập nhật kết quả cuối) — tra TRƯỚC resolveForOrder để nếu bước đó lỗi vẫn
  // có đủ dữ liệu ghi report bên dưới.
  const meta = await once('meta', () => resolveOrderMeta(order));

  // MÔ HÌNH B: mỗi tài khoản Zalo 1 profile riêng. Resolver quyết định profile + saleworkName
  // theo NV phụ trách đơn (accountsStore trên runner), fallback ZALO_ACCOUNT_MAP / mặc định.
  // KÊNH SALE: chỉ còn vai trò PHỤ — khi NV phụ trách có ≥2 tài khoản (Zalo lẫn Facebook) mà
  // brand không phân biệt được, resolver dùng kênh sale (chọn tay > thật của đơn > gắn trong Danh
  // bạ) để chọn đúng tài khoản trong số đó, KHÔNG tự chọn account độc lập với NV — xem
  // accountResolver.resolveForOrder.
  // Bọc try/catch: resolveForOrder có thể throw (vd ACCOUNT_NOT_FOUND khi NV chọn tay 1 tài khoản
  // không khớp đúng duy nhất) -> nếu để throw trần, hàm thoát TRƯỚC khi ghi report/trace, lỗi biến
  // mất không dấu vết (không có trong Lịch sử báo lẫn trace log). Bắt lại để vẫn ghi 1 dòng "failed".
  const preflightTrace = (event, details = {}) => sendTrace.log(event, {
    traceId, orderId: order.id, orderCode: meta.orderCode, customerId: order.customerId, dateInventory: order.dateInventory, kind, staff: order.staff,
    actor: opts.actor || null, account: opts.account || null, profile: opts.profile || null,
    channel: opts.channel || null, ...details,
  });
  let resolved;
  try {
    resolved = await once('resolved', () => resolveForOrder(order, opts));
  } catch (err) {
    const report = addReport({
      orderId: meta.orderCode,
      customerName: order.customerName,
      phone: order.phone,
      staff: order.staff,
      message,
      status: 'failed',
      error: err.message,
      images: meta.images,
      sentBy: opts.actor || null,
      customerId: order.customerId,
      dateInventory: order.dateInventory,
      userId: order.userId,
      kind,
      channel: null,
      zaloAccount: null,
    });
    preflightTrace('notify.preflight-failed', { stage: 'resolve-account', error: err.message, reportId: report.id, outcome: 'not-sent' });
    return { order, ok: false, error: err.message, report };
  }
  // Contact target overrides are applied per attempt, using the actual destination phone.
  // LOG CHẨN ĐOÁN: server đã chọn account nào + kiểu báo gì cho đơn này. notifyTarget=group cho NV
  // đáng lẽ cá nhân -> đơn KHÔNG khớp account store (source!='store'), hoặc server chạy code cũ.
  console.log(`[notify] ${order.customerName || order.phone || '?'} | staff=${order.staff || '-'} userId=${order.userId || '-'} -> channel=${resolved.channel || 'zalo'} account=${resolved.account || '-'} source=${resolved.source} notifyTarget=${getContactReportTarget(order.phone) || resolved.notifyTarget || 'group'}`);

  // Bỏ qua có lý do rõ ràng -> ghi 1 dòng "failed" vào Lịch sử báo để người soát xử lý.
  //   - brand             : NV chưa có Zalo cho brand của đơn (tránh gửi nhầm brand).
  //   - fb_no_account     : đơn thuộc diện báo qua Facebook nhưng NV chưa cấu hình tài khoản Facebook.
  //   - channel_no_account: đã chọn Kênh sale nhưng chưa cấu hình (kênh sale + NV) -> tài khoản Zalo.
  if (resolved.skip && (resolved.skipReason === 'brand' || resolved.skipReason === 'fb_no_account' || resolved.skipReason === 'channel_no_account')) {
    const err = resolved.skipReason === 'fb_no_account'
      ? `Đơn cần báo qua Facebook nhưng NV ${order.staff || '—'} chưa có tài khoản Facebook. Vào Cài đặt → Tài khoản để thêm.`
      : resolved.skipReason === 'channel_no_account'
        ? `Đã chọn kênh sale "${opts.kenhSale}" cho lượt báo này nhưng chưa có cấu hình (kênh sale + NV) -> tài khoản Zalo cho NV ${order.staff || '—'}.`
        : `Chưa có tài khoản Zalo cho brand "${resolved.orderBrand || '?'}" của NV ${order.staff || '—'}`;
    const report = addReport({
      orderId: meta.orderCode,
      customerName: order.customerName,
      phone: order.phone,
      staff: order.staff,
      message,
      status: 'failed',
      error: err,
      images: meta.images,
      sentBy: opts.actor || null,
      customerId: order.customerId,
      dateInventory: order.dateInventory,
      userId: order.userId,
      kind,
      channel: resolved.channel,
      zaloAccount: null,
    });
    preflightTrace('notify.preflight-failed', { stage: 'resolve-account', error: err, reason: resolved.skipReason, reportId: report.id, outcome: 'not-sent' });
    return { order, ok: false, error: err, report };
  }

  // CHỐT DỪNG LẦN CUỐI trước khi tin thật sự đi: người dùng bấm Dừng trong lúc server đang CHUẨN BỊ
  // (lấy ND tươi, tra mã ĐH — mất ~1–2s) -> hủy TRƯỚC khi đẩy job xuống runner, KHÔNG ghi Lịch sử báo.
  // Sau điểm này job đã xuống runner nên không cắt được nữa (runner sắp gõ & bấm gửi trong Zalo).
  if (bulkState().stop) {
    return { order, ok: false, stopped: true, error: null };
  }

  // Ghi 1 dòng "đang báo" (pending) NGAY trước khi gửi. Nhờ vậy cả báo tự động lẫn báo tay đều
  // thấy ngay đã nhận lệnh gửi cho khách nào, kể cả khi job kéo dài (sendBaoHang poll tới 10 phút)
  // hay đang xếp hàng trong báo loạt. Sau khi gửi xong sẽ UPDATE chính dòng này thành success/failed.
  const pending = pendingReport(() => addReport({
    orderId: meta.orderCode,
    customerName: order.customerName,
    phone: order.phone,
    staff: order.staff,
    message,
    status: 'pending',
    images: meta.images,
    sentBy: opts.actor || null,
    kind,
    // Khóa đơn + NV phụ trách -> để "Thử lại" tái tạo đơn & resolve đúng account.
    customerId: order.customerId,
    dateInventory: order.dateInventory,
    userId: order.userId,
    channel: resolved.channel,
    // Tài khoản Zalo dùng để gửi (để đối chiếu trên Lịch sử báo): ưu tiên tên dropdown,
    // không có thì tới profile/key, cuối cùng 'default'.
    zaloAccount: resolved.account || resolved.profile || null,
  }), report => {
    updateReport(report.id, { status: 'stopped', error: 'Lượt gửi đã dừng trước khi hoàn tất; chưa gửi lại.' });
    finish(holdKey, holdOwner, report.id);
  });
  begin(holdKey, holdOwner, pending.id);

  const trace = (event, details = {}) => sendTrace.log(event, { traceId, reportId: pending.id, customerId: order.customerId, dateInventory: order.dateInventory, kind, ...details });
  trace('notify.prepared', { channel: resolved.channel || 'zalo', profile: resolved.profile, account: resolved.account, ...sendTrace.messageMeta(message) });

  const prepareMessage = async () => {
    if (opts.messageOverride && opts.messageOverride.trim()) return message;
    if (order.customerId == null || order.dateInventory == null) {
      throw new Error('Không đủ khóa đơn để lấy nội dung mới từ Basso. Hãy tải lại Dashboard.');
    }
    // Báo hàng: luôn YÊU CẦU Basso sinh lại ND (phản ánh đúng công nợ/SP mới nhất) ngay trước khi
    // gửi, thay vì chỉ đọc bản đang lưu — tránh gửi nhầm công nợ cũ khi khách vừa lên thêm đơn.
    // FAIL-CLOSED: refreshArrivedVnContent lỗi (Basso không có dữ liệu / mạng lỗi) -> throw thẳng,
    // KHÔNG rơi về đọc bản cũ qua getOrderContent (theo yêu cầu: dừng gửi hẳn khi refresh lỗi).
    // Báo ship vẫn đọc content_ship như cũ — Basso không sinh lại field này qua action trên.
    const next = kind === 'hang'
      ? (await refreshArrivedVnContent({ customerId: order.customerId, dateInventory: order.dateInventory })).content
      : (await getOrderContent({ customerId: order.customerId,
          dateInventory: order.dateInventory, phone: order.phone, fresh: true })).noiDungBaoShip;
    if (!next || !String(next).trim()) {
      throw new Error(kind === 'hang'
        ? 'Basso chưa sinh được nội dung mới cho đúng đơn này; chưa gửi tin.'
        : 'Basso chưa có nội dung mới cho đúng đơn này; chưa gửi tin.');
    }
    const value = String(next).trim();
    trace('notify.fresh-content', sendTrace.messageMeta(value));
    updateReport(pending.id, { message: value });
    return value;
  };

  let result;
  try {
    if (resolved.channel === 'facebook') {
      // Kênh Facebook: mở THẲNG hội thoại theo LINK FB đã lưu cho khách (không search Messenger).
      const fbLink = getFbLink(order.phone);
      if (!fbLink) {
        result = { ok: false, error: `Chưa có link Facebook cho khách ${order.phone || '—'} — vào trang Danh bạ, mở khách này và thêm link (đang bật "Báo qua Facebook").` };
      } else {
        result = await sendFacebookWithFallback(sendBaoHangFb, resolved, {
          profile: resolved.profile || 'default',
          fbLink,
          traceId,
          keyword,
          name: matchName,
          message,
          prepareMessage,
          strictMatch: opts.strictMatch === true,
        });
      }
    } else {
      // NV được gắn NHIỀU tài khoản Zalo không phân biệt được bằng brand (resolved.fallbackAccounts,
      // xem accountResolver.js) -> thử lần lượt: account chính trước, "không thấy hội thoại" (khách
      // có thể đang nằm ở tài khoản kia), hoặc tài khoản chưa sẵn sàng TRƯỚC khi gửi thì thử
      // tài khoản dự phòng. Kết quả gửi chưa rõ luôn dừng, không gửi tiếp.
      const candidates = [resolved, ...(Array.isArray(resolved.fallbackAccounts) ? resolved.fallbackAccounts : [])];
      for (let i = 0; i < candidates.length; i += 1) {
        const cand = candidates[i];
        const target = getContactReportTarget(order.phone) || cand.notifyTarget || 'group'; // 'group' | 'personal' -> runner tìm hội thoại đúng kiểu
        try {
          // eslint-disable-next-line no-await-in-loop
          result = await sendBaoHang({
            traceId,
            profile: cand.profile || 'default',
            account: cand.account,
            keyword,
            name: matchName,
            message,
            prepareMessage,
            strictMatch: opts.strictMatch === true, // luồng bot: chỉ gửi khi khớp chắc chắn
            notifyTarget: target,
            nhomKhach: order.customerGroup, // Nhóm khách THẬT (Basso API) cho bước tự tạo QR chuyển khoản
          });
        } catch (err) {
          result = { ok: false, error: err.message };
        }
        if (result.deferred || result.stopped) return result;
        // Thử lại NGAY trên CHÍNH account này với kiểu còn lại (cá nhân/nhóm) trước khi bỏ qua sang
        // account dự phòng khác — áp dụng cho CẢ 2 lỗi:
        //  - SAI_LOAI_HOI_THOAI: account NÀY có hội thoại thật của khách, chỉ sai kiểu đang thử.
        //  - KHONG_THAY_HOI_THOAI: tab Nhóm/Cá nhân bị lọc SAI NGAY TỪ ĐẦU (xem local-runner/salework.js:
        //    searchAndClickConversation — bấm tab trước khi tìm) nên khách chỉ có 1 loại hội thoại,
        //    thuộc loại ngược lại, ra 0 kết quả thay vì báo sai-loại. Không thử lại ở đây thì bot
        //    nhảy thẳng sang account khác dù account hiện tại thực ra có hội thoại — đây mới là
        //    trường hợp PHỔ BIẾN, không phải trường hợp hiếm (ambiguous) mà SAI_LOAI_HOI_THOAI bắt được.
        if (!result.ok && /^(?:SAI_LOAI_HOI_THOAI|KHONG_THAY_HOI_THOAI)/.test(String(result.error || ''))) {
          const altTarget = target === 'personal' ? 'group' : 'personal';
          console.log(`[notify] account "${cand.account || cand.profile}" sai kiểu báo (${target}) -> thử lại kiểu "${altTarget}".`);
          try {
            // eslint-disable-next-line no-await-in-loop
            result = await sendBaoHang({
              traceId,
              profile: cand.profile || 'default',
              account: cand.account,
              keyword,
              name: matchName,
              message,
              prepareMessage,
              strictMatch: opts.strictMatch === true,
              notifyTarget: altTarget,
              nhomKhach: order.customerGroup,
            });
          } catch (err) {
            result = { ok: false, error: err.message };
          }
          if (result.deferred || result.stopped) return result;
        }
        if (result.ok || i === candidates.length - 1 || !canTryNextAccount(result.error)) {
          if (cand !== resolved && result.ok) {
            console.log(`[notify] account "${resolved.account || resolved.profile}" gửi thành công qua account dự phòng "${cand.account || cand.profile}"`);
            resolved.account = cand.account; // để log + báo cáo phản ánh đúng account đã gửi
            resolved.profile = cand.profile;
          }
          break;
        }
        console.log(`[notify] account "${cand.account || cand.profile}" chưa gửi được -> thử account dự phòng "${candidates[i + 1].account || candidates[i + 1].profile}"`);
      }
    }
  } catch (err) {
    result = { ok: false, error: err.message };
  }

  if (result.deferred || result.stopped) return result;

  trace('notify.runner-result', { ok: result.ok, jobId: result.jobId, error: result.error, runnerOk: result.result?.ok });

  // Gửi thành công -> cập nhật trạng thái 'Đã báo hàng' ngược về web (nếu bật).
  // skipWebUpdate=true (luồng bot tự động): CHỈ lưu trạng thái trong mi, KHÔNG đẩy về web Basso.
  let updateError = null;
  if (result.ok && !opts.skipWebUpdate && config.basso.autoUpdateStatus && order.customerId != null) {
    try {
      trace('notify.web-update.start', { status: newStatus });
      await updateOrderStatus({
        customerId: order.customerId,
        dateInventory: order.dateInventory,
        status: newStatus,
        note: order.note || undefined,
      });
      trace('notify.web-update.done', { status: newStatus });
    } catch (err) {
      updateError = err.message;
      trace('notify.web-update.error', { error: updateError });
    }
  }

  // Chốt kết quả vào CHÍNH dòng "đang báo" đã ghi ở trên (không tạo dòng mới).
  //  - Gửi lỗi                     -> 'failed'
  //  - Gửi OK + cập nhật web OK     -> 'success'
  //  - Gửi OK nhưng cập nhật web LỖI -> 'sent_check' = ĐÃ GỬI cho khách nhưng trạng thái web chưa
  //    đổi (vd Basso timeout) -> cần KIỂM TRA/sửa tay. KHÔNG để 'success' (giấu lỗi) cũng KHÔNG để
  //    'failed' (sai — khách đã nhận tin, gửi lại sẽ trùng).
  const report = updateReport(pending.id, {
    status: result.ok ? (updateError ? 'sent_check' : 'success') : (isUncertain(result.error) ? 'needs_check' : 'failed'),
    error: result.ok ? (updateError ? `Đã gửi nhưng update web lỗi: ${updateError}` : null) : result.error,
    jobId: result.jobId,
    // resolved.account/profile được cập nhật lại nếu gửi thành công qua account DỰ PHÒNG (fallback)
    // -> Lịch sử báo phản ánh đúng account đã thực sự gửi, không phải account chính lúc đầu.
    zaloAccount: resolved.account || resolved.profile || null,
  });

  if (!result.ok && isUncertain(result.error)) hold(holdKey, result.error, pending.id);
  else finish(holdKey, holdOwner, pending.id);
  trace('notify.report-final', { status: report?.status, ok: result.ok, jobId: result.jobId, webUpdateRequested: !opts.skipWebUpdate && config.basso.autoUpdateStatus && order.customerId != null, updateError });

  // loginRequired: Zalo hiện trang login (chưa đăng nhập). Caller (notifyOrders) dùng cờ này để
  // DỪNG cả loạt ngay — các đơn còn lại chắc chắn cũng fail vì cùng chưa đăng nhập.
  const loginRequired = !result.ok && isLoginRequiredError(result.error);
  return { order, ...result, needsCheck: !result.ok && isUncertain(result.error), updateError, report, loginRequired };
}

/**
 * Gom đơn theo PROFILE (tài khoản Zalo) để báo loạt chạy LIÊN TIẾP cùng 1 profile thay vì xen kẽ
 * NV -> đỡ mở/đóng trình duyệt lặp lại (rõ nhất khi CLOSE_AFTER_SEND=false: profile được tái dùng
 * giữa các đơn liền kề). Thứ tự profile theo lần XUẤT HIỆN ĐẦU TIÊN; giữ nguyên thứ tự đơn trong
 * cùng profile (sort ổn định) -> không xáo trộn. Client đã chọn account cụ thể (opts.account) hoặc
 * ít hơn 2 đơn -> trả nguyên. Có resolve trước để lấy profile (getArrivedItems/getAccountsCached đều
 * có cache nên lần notifyOne resolve lại gần như không tốn thêm).
 */
async function groupOrdersByProfile(orders, opts = {}) {
  const list = Array.isArray(orders) ? orders : [];
  if (opts.account || list.length < 2) return list.map((order) => ({ order, profileKey: null }));
  const tagged = [];
  for (let i = 0; i < list.length; i += 1) {
    let key = 'default';
    try {
      // Đơn CÓ tài khoản chọn tay riêng (list[i].account/profile — báo loạt gắn kèm mỗi đơn) ->
      // gom đúng theo profile đó thay vì để resolver tự suy theo NV, tránh xen kẽ browser sai.
      const orderOpts = { defaultAccount: opts.defaultAccount, profile: list[i].profile || opts.profile, account: list[i].account, kenhSale: opts.kenhSale };
      // eslint-disable-next-line no-await-in-loop
      const r = await resolveForOrder(list[i], orderOpts);
      key = r.profile || 'default';
    } catch { /* lỗi resolve -> gom vào 'default' */ }
    tagged.push({ order: list[i], key, i });
  }
  const rank = new Map();
  for (const t of tagged) if (!rank.has(t.key)) rank.set(t.key, rank.size);
  return tagged
    .sort((a, b) => (rank.get(a.key) - rank.get(b.key)) || (a.i - b.i))
    .map((t) => ({ order: t.order, profileKey: t.key }));
}

/**
 * Báo hàng cho danh sách ĐƠN (object đầy đủ field do client gửi lên — đã có sẵn trên
 * dashboard). Không phải tra lại theo id nên không lệ thuộc phân trang/bộ lọc.
 * Bọc trong withLock để KHÔNG chạy chồng với luồng tự động (R6) -> tránh gửi trùng.
 * @param {object[]} orders - mỗi phần tử cần tối thiểu: customerId, dateInventory, customerName, phone
 * @param {object} [opts]
 */
async function notifyOrders(orders, opts = {}) {
  // Chụp lại stopToken TRƯỚC KHI đợi khóa — nếu loạt trước đang chạy (mình phải xếp hàng đợi
  // withLock) mà người dùng bấm Dừng NGAY LÚC ĐÓ, stopToken sẽ tăng trong lúc mình còn đang đợi.
  const stopTokenBefore = bulkState().stopToken;
  return withLock(async () => {
    // Bị bấm Dừng trong lúc xếp hàng đợi khóa -> tôn trọng luôn, không gửi gì cho lượt này (người
    // dùng đã yêu cầu dừng báo hàng, không phải chỉ dừng đúng lượt đang chạy lúc đó).
    if (bulkState().stopToken !== stopTokenBefore) {
      return {
        total: 0, sent: 0, failed: 0, results: [], aborted: false, stopped: true,
        abortReason: 'STOPPED_BY_USER', abortError: null, skipped: orders.length,
      };
    }
    // Đánh dấu "đang chạy" để nút Dừng có tác dụng; reset cờ dừng của phiên trước cho chắc.
    bulkState().running = true;
    bulkState().stop = false;
    try {
      // Gom theo profile trước -> gửi tuần tự HẾT đơn của 1 tài khoản rồi mới sang tài khoản kế.
      const ordered = await groupOrdersByProfile(orders, opts);
      const results = [];
      let aborted = false;
      let stopped = false;
      let abortError = null;
      // Chặn gửi trùng khi 2 lượt "Báo hàng loạt" chạy chồng nhau: route gọi hàm này tính
      // targets (lọc đơn đã báo) TRƯỚC KHI giành khóa withLock bên dưới, nên lượt B có thể đợi
      // khóa với 1 targets đã CŨ trong lúc lượt A đang gửi. Khi lượt B tới lượt mình (khóa vừa nhả),
      // kiểm tra lại NGAY TRƯỚC khi gửi từng đơn — đơn nào lượt A vừa báo xong trong lúc mình đợi
      // thì bỏ qua, không gửi trùng cho khách.
      const send = ({ order }) => {
        const dkey = opts.kind === 'ship' ? autoKeyShip(order) : autoKey(order);
        const ex = getAutoRecord(dkey);
        if (ex && (ex.status === 'success' || ex.status === 'manual')) {
          console.warn(`[notify] bỏ qua ${order.customerName || order.phone || order.id} — lượt khác vừa báo xong trong lúc đợi khóa (chặn gửi trùng).`);
          return Promise.resolve({ ok: false, duplicate: true });
        }
        return notifyOne(order, opts);
      };
      await withBrowserBatch(async () => {
        for await (const { item: { order }, result: r } of accountQueue(ordered, send, { shouldStop: () => bulkState().stop })) {
          if (r.duplicate) continue;
          // notifyOne tự hủy trong ân hạn / lúc chuẩn bị (người dùng bấm Dừng trước khi tin đi) ->
          // KHÔNG tính vào results (không phải gửi lỗi), coi như đơn bỏ dở như khi dừng ở ranh giới.
          if (r.stopped) { stopped = true; break; }
          // Báo tay thành công -> ghi dấu 'manual' để BOT không gửi lại (kể cả khi không cập nhật
          // web). Không đè lên 'success' của bot để giữ đúng badge. Khóa theo LOẠI tin (báo ship dùng
          // autoKeyShip) để báo ship tay chỉ chặn bot báo ship, không đụng báo hàng.
          if (r.ok) {
            const dkey = opts.kind === 'ship' ? autoKeyShip(order) : autoKey(order);
            const ex = getAutoRecord(dkey);
            if (!ex || ex.status !== 'success') recordAutoNotified(dkey, 'manual', ex ? ex.attempts : 0);
          }
          results.push({
            orderId: order.id,
            customerName: order.customerName,
            ok: r.ok,
            error: r.error || r.updateError || null,
            jobId: r.jobId || null,
          });

        }
      });
      stopped = stopped || bulkState().stop;
      const sent = results.filter((r) => r.ok).length;
      // Số đơn CÒN LẠI chưa gửi khi dừng giữa chừng (login hoặc người dùng bấm Dừng) — để UI báo rõ
      // đã bỏ dở bao nhiêu.
      const skipped = (aborted || stopped) ? ordered.length - results.length : 0;
      return {
        total: results.length,
        sent,
        failed: results.length - sent,
        results,
        aborted,
        stopped,
        abortReason: aborted ? 'CHUA_DANG_NHAP' : (stopped ? 'STOPPED_BY_USER' : null),
        abortError,
        skipped,
      };
    } finally {
      bulkState().running = false;
      bulkState().stop = false;
    }
  }, opts.kind);
}

/**
 * (Legacy) Báo hàng theo danh sách orderId — tự tra đơn từ Basso. QUÉT QUA CÁC TRANG cho tới khi
 * tìm đủ id cần (hoặc hết trang), không còn kẹt ở trang đầu. Vẫn ưu tiên notifyOrders (client gửi
 * sẵn đơn đầy đủ) vì rẻ hơn; nhánh này chỉ dùng cho payload orderIds cũ.
 * @param {string[]} orderIds
 * @param {object} [opts]
 */
async function notifyMany(orderIds, opts = {}) {
  const want = new Set(orderIds.map((id) => String(id)));
  const byId = new Map();
  // Lật trang tới khi gom đủ id cần hoặc hết dữ liệu (trần 100 trang × 100 đơn cho an toàn).
  for (let page = 1; page <= 100 && byId.size < want.size; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const { orders, total } = await getOrders({ page, pageSize: 100 });
    for (const o of orders) {
      const key = String(o.id);
      if (want.has(key) && !byId.has(key)) byId.set(key, o);
    }
    if (orders.length < 100) break;                    // hết trang
    if (total != null && page * 100 >= total) break;   // đã quét đủ tổng
  }
  const found = [];
  const missing = [];
  for (const id of orderIds) {
    const o = byId.get(String(id));
    if (o) found.push(o); else missing.push(id);
  }
  const res = await notifyOrders(found, opts);
  for (const id of missing) {
    res.results.push({ orderId: id, ok: false, error: 'Không tìm thấy đơn' });
    res.total += 1; res.failed += 1;
  }
  return res;
}

module.exports = {
  notifyOne: (...args) => withLock(() => notifyOne(...args), args[1]?.kind), notifyMany, notifyOrders, delayBetweenCustomers, requestStopBulk, isBulkRunning,
};
