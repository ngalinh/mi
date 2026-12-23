'use strict';
const sendTrace = require('../shared/sendTrace');
const { getHold, getOwner, begin, finish, hold, isUncertain } = require('./notificationHold');
const { canTryNextAccount, sendFacebookWithFallback } = require('./accountFallback');
const { once, pendingReport, withBrowserBatch, accountQueue } = require('./accountQueue');
/**
 * Pha 1 — Gửi tay báo ship từ trang "Quản lý giao hàng" (xem docs/shipping-notify-plan.md).
 *
 * Tái dùng hạ tầng gửi Zalo/Facebook sẵn có (playwrightProxy + accountResolver + reports) —
 * KHÔNG đụng tới notifyService.js vì service đó gắn chặt với shape đơn "Hàng về VN"
 * (customerId/dateInventory). Đơn "Quản lý giao hàng" không có 2 field này.
 */
const { sendBaoHang, sendBaoHangFb } = require('./playwrightProxy');
const { resolveForOrder, isRetryableAccountError } = require('./accountResolver');
const { buildDeliveryMessage, REASON_LABEL } = require('./shippingNotify');
const { syncShipStatusByCode, getTabUsers, findCustomerByOrderCode } = require('./bassoApi');
const {
  addReport, updateReport, getZaloName, getFbLink,
  getShippingNotified, markShippingNotified, getShippingTemplates,
  getContactReportTarget,
} = require('./db');
const { withLock: lock } = require('./lock');
const withLock = fn => lock(fn, 'ship');

// Reserve the batch before waiting for the ship lock so queued work can also be stopped.
let bulkRun = null;
function getBulkStatus() {
  return { running: !!bulkRun, stopping: !!bulkRun?.stop };
}
function requestStopBulk() {
  if (!bulkRun) return false;
  bulkRun.stop = true;
  return true;
}

/** NV duyệt đại diện của vận đơn — lấy từ dòng SP đầu tiên (thường cả đơn cùng 1 NV duyệt). */
function firstApproveUser(order) {
  const items = Array.isArray(order.items) ? order.items : [];
  const hit = items.find((it) => it && it.approveUser && String(it.approveUser).trim());
  return hit ? String(hit.approveUser).trim() : '';
}

/** Mã ĐH đại diện (để accountResolver khớp brand) — lấy từ dòng SP đầu tiên có mã. */
function firstOrderCode(order) {
  const items = Array.isArray(order.items) ? order.items : [];
  const hit = items.find((it) => it && it.orderCode && String(it.orderCode).trim());
  return hit ? String(hit.orderCode).trim() : '';
}

/**
 * Tra `user_id` Basso của NV duyệt theo TÊN (API "Quản lý giao hàng" chỉ trả tên `approve_user`,
 * không có id). accountResolver.js khớp tài khoản "dùng chung" (sharedStaffIds) theo user_id —
 * thiếu bước này thì NV được share tài khoản của người khác sẽ KHÔNG bao giờ khớp được (rơi về
 * account "chung toàn công ty"), dù đã cấu hình share đúng ở Cài đặt. Chỉ nhận khi khớp DUY NHẤT
 * 1 NV (giống pattern /api/me) — trùng tên nhiều NV thì bỏ qua, để accountResolver tự khớp tiếp
 * theo TÊN như trước (không id).
 */
async function staffUserIdByName(name) {
  if (!name) return undefined;
  try {
    const { tabUsers } = await getTabUsers();
    const norm = (s) => String(s || '').trim().toLowerCase();
    const hit = (tabUsers || []).filter((u) => norm(u.name) === norm(name));
    return hit.length === 1 ? String(hit[0].user_id) : undefined;
  } catch {
    return undefined; // Basso lỗi -> bỏ qua, để accountResolver khớp theo tên như cũ.
  }
}

/**
 * Gửi Zalo thử lần lượt account chính + fallbackAccounts (khách có thể nằm ở tài khoản khác của
 * cùng NV) — tách riêng để gọi lại được với keyword/tên khác khi fallback SĐT khách hàng (bên dưới).
 */
async function trySendZalo(resolved, keyword, matchName, message, traceId) {
  let result;
  let missingConversation = false;
  const candidates = [resolved, ...(Array.isArray(resolved.fallbackAccounts) ? resolved.fallbackAccounts : [])];
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    const target = getContactReportTarget(keyword) || cand.notifyTarget || 'group';
    try {
      // eslint-disable-next-line no-await-in-loop
      result = await sendBaoHang({
        traceId,
        profile: cand.profile || 'default',
        account: cand.account,
        keyword,
        name: matchName,
        message,
        notifyTarget: target,
      });
    } catch (err) {
      result = { ok: false, error: err.message };
    }
    if (result.deferred || result.stopped) return result;
    missingConversation ||= isRetryableAccountError(result.error);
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
      console.log(`[shipping-notify] account "${cand.account || cand.profile}" sai kiểu báo (${target}) -> thử lại kiểu "${altTarget}".`);
      try {
        // eslint-disable-next-line no-await-in-loop
        result = await sendBaoHang({
          traceId,
          profile: cand.profile || 'default',
          account: cand.account,
          keyword,
          name: matchName,
          message,
          notifyTarget: altTarget,
        });
      } catch (err) {
        result = { ok: false, error: err.message };
      }
      if (result.deferred || result.stopped) return result;
    }
    missingConversation ||= isRetryableAccountError(result.error);
    if (result.ok || i === candidates.length - 1 || !canTryNextAccount(result.error)) {
      if (cand !== resolved && result.ok) {
        console.log(`[shipping-notify] account "${resolved.account || resolved.profile}" gửi thành công qua account dự phòng "${cand.account || cand.profile}"`);
        resolved.account = cand.account;
        resolved.profile = cand.profile;
      }
      break;
    }
    console.log(`[shipping-notify] account "${cand.account || cand.profile}" chưa gửi được -> thử account dự phòng "${candidates[i + 1].account || candidates[i + 1].profile}"`);
  }
  return { ...result, shouldLookupCustomer: !result.ok && missingConversation && canTryNextAccount(result.error) };
}

/**
 * SĐT người nhận trên vận đơn (Quản lý giao hàng) đôi khi KHÁC SĐT khách hàng thật đặt đơn (vd
 * người nhận hộ) -> tìm không ra hội thoại Zalo dù khách có Zalo thật. Tra ngược từng mã đơn
 * trong vận đơn sang "Hàng về VN" (bassoApi.findCustomerByOrderCode) để lấy SĐT khách hàng thật,
 * thử mã đầu tiên khớp được cho fallback Zalo. Nhánh Facebook tra trước khi gửi,
 * kiểm tra các mã để không chọn tùy ý khi vận đơn thuộc nhiều chủ đơn.
 * Chỉ tra trong lượt gửi, không tính sẵn cho toàn bộ danh sách hiển thị.
 * @returns {Promise<{customerName:string, phone:string}|null>}
 */
async function findFallbackCustomer(order, verifyOwner = false) {
  const items = Array.isArray(order.items) ? order.items : [];
  const codes = [...new Set(items.map((it) => it && it.orderCode && String(it.orderCode).trim()).filter(Boolean))];
  let owner = null;
  for (const code of codes) {
    // eslint-disable-next-line no-await-in-loop
    const hit = await findCustomerByOrderCode(code);
    if (hit && hit.phone) {
      if (!verifyOwner) return hit;
      if (owner && owner.phone !== hit.phone) throw new Error('Vận đơn có nhiều khách đặt hàng khác nhau — chưa thể chọn Facebook nhận báo ship.');
      owner = hit;
    }
  }
  // Không tìm thấy mã đơn: dùng liên hệ đã lưu theo đúng SĐT vận đơn.
  // Không bắt lỗi API hoặc lỗi nhiều chủ đơn ở đây.
  if (verifyOwner && !owner && order.phone && getFbLink(order.phone)) {
    return { phone: order.phone, customerName: getZaloName(order.phone) || order.recipient, source: 'contact_phone' };
  }
  if (verifyOwner && codes.length && !owner) throw new Error('Không tra được khách đặt hàng từ mã đơn — chưa gửi báo ship qua Facebook.');
  return owner;
}

/**
 * Gửi báo ship cho 1 vận đơn (order = shape chuẩn hoá từ shippingApi.normalizeShipping).
 * @param {object} order
 * @param {object} [opts] { actor, force } — force=true bỏ qua chống gửi trùng (gửi lại tay).
 * @returns {Promise<{ok:boolean, error?:string, alreadySent?:boolean, sentAt?:string, report?:object}>}
 */
async function sendShippingOne(order, opts = {}) {
  if (!order || order.id == null) return { ok: false, error: 'Thiếu đơn' };
  const holdKey = `shipping:${order.id}`;
  const holdOwner = once('holdOwner', () => require('node:crypto').randomUUID());
  const traceId = once('traceId', () => require('node:crypto').randomUUID());
  const held = getHold(holdKey);
  if (held && getOwner(holdKey) !== holdOwner) return { ok: false, needsCheck: true, error: held };

  if (!opts.force) {
    const seen = getShippingNotified(order.id);
    if (seen) return { ok: false, alreadySent: true, sentAt: seen.sentAt, error: `Đã gửi báo ship lúc ${seen.sentAt}` };
  }

  const built = once('message', () => buildDeliveryMessage(order, getShippingTemplates()));
  if (!built.sendable) {
    return { ok: false, error: REASON_LABEL[built.reason] || 'Chưa gửi được.', reason: built.reason };
  }

  const staff = firstApproveUser(order);
  const orderCode = firstOrderCode(order);
  // user_id Basso của NV duyệt (nếu tra được) — để accountResolver khớp được tài khoản "dùng
  // chung" (sharedStaffIds) như flow "Hàng về VN", thay vì chỉ khớp theo tên.
  const staffUserId = await once('staff-user', () => staffUserIdByName(staff));
  // KÊNH SALE: chỉ còn vai trò PHỤ — khi NV duyệt có ≥2 tài khoản mà brand không phân biệt được,
  // resolver dùng kênh sale (thật của vận đơn rồi tới gắn trong Danh bạ) để chọn đúng tài khoản
  // trong số đó, KHÔNG tự chọn account độc lập với NV — xem accountResolver.resolveForOrder. Phải
  // truyền kèm saleChannelLabel/saleChannel vì object đơn dựng riêng ở đây (khác shape "Hàng về
  // VN") không tự mang theo 2 field đó.
  // Tách hàm dựng "order" cho accountResolver -> gọi lại được với SĐT KHÁC (khách hàng thật, sau
  // khi tra ngược mã đơn) mà vẫn giữ nguyên NV/mã đơn/kênh sale của vận đơn gốc — dùng ở các bước
  // fallback Facebook bên dưới.
  const resolverOrder = (phone) => ({
    staff, userId: staffUserId, orderCode, phone,
    saleChannel: order.saleChannel, saleChannelLabel: order.saleChannelLabel,
  });
  // AhaMove: kiểm tra Danh bạ của chủ đơn trước khi chọn tài khoản,
  // kể cả khi SĐT người nhận chưa có Zalo hoặc không có account Zalo phù hợp.
  // Lựa chọn tài khoản/kênh tường minh của NV vẫn được ưu tiên.
  const preflightTrace = (event, details = {}) => sendTrace.log(event, {
    traceId, orderId: order.id, trackingCode: order.trackingCode, kind: 'ship', staff,
    actor: opts.actor || null, account: opts.account || null, profile: opts.profile || null,
    channel: opts.channel || null, ...details,
  });
  let ahaFacebookOwner = null;
  if (Number(order.shippingId) === 3 && !opts.account && opts.channel !== 'zalo') {
    // Tra lỗi (không khớp được khách/nhiều chủ đơn) -> bỏ qua gợi ý Facebook, KHÔNG huỷ cả lượt
    // gửi (trước đây throw làm mất luôn đường gửi Zalo bình thường theo order.phone).
    ahaFacebookOwner = await once('facebook-owner-preflight', () => findFallbackCustomer(order, true).catch(err => {
      preflightTrace('shipping.owner-lookup-warning', {
        stage: 'facebook-owner', error: err.message, outcome: 'continue-account-resolution',
      });
      return null;
    }));
  }
  const contactPhone = ahaFacebookOwner?.phone || order.phone;
  const useAhaFacebook = Number(order.shippingId) === 3
    && !opts.account && opts.channel !== 'zalo' && !!getFbLink(contactPhone);
  // Bọc try/catch: resolveForOrder có thể throw (vd ACCOUNT_NOT_FOUND khi NV chọn tay 1 tài khoản
  // không khớp đúng duy nhất) -> nếu để throw trần, hàm thoát TRƯỚC khi ghi report/trace, lỗi biến
  // mất không dấu vết (không có trong Lịch sử báo lẫn trace log). Bắt lại để vẫn ghi 1 dòng "failed".
  let resolved;
  try {
    resolved = await once('resolved', () => resolveForOrder(
      resolverOrder(useAhaFacebook ? contactPhone : order.phone),
      useAhaFacebook ? { ...opts, channel: 'facebook' } : opts,
    ));
  } catch (err) {
    const report = addReport({
      orderId: order.trackingCode || String(order.id),
      customerName: order.recipient,
      phone: order.phone,
      staff,
      message: built.message,
      status: 'failed',
      error: err.message,
      sentBy: opts.actor || null,
      kind: 'ship',
      channel: null,
      zaloAccount: null,
    });
    preflightTrace('shipping.preflight-failed', { stage: 'resolve-account', error: err.message, reportId: report.id, outcome: 'not-sent' });
    return { ok: false, error: err.message, report };
  }
  // Contact target overrides are applied per attempt, using the actual destination phone.
  // LOG CHẨN ĐOÁN: account + kiểu báo đã chọn cho đơn này (đối chiếu khi khách báo gửi nhầm nhóm/cá nhân).
  console.log(`[shipping-notify] ${order.recipient || order.phone || '?'} | staff=${staff || '-'} userId=${staffUserId || '-'} -> channel=${resolved.channel || 'zalo'} account=${resolved.account || '-'} source=${resolved.source} notifyTarget=${getContactReportTarget(order.phone) || resolved.notifyTarget || 'group'}`);
  if (resolved.skip) {
    const err = resolved.skipReason === 'fb_no_account'
      ? `Đơn cần báo qua Facebook nhưng NV ${staff || '—'} chưa có tài khoản Facebook.`
      : resolved.skipReason === 'channel_no_account'
        ? `Đã chọn kênh sale "${opts.kenhSale}" cho lượt báo này nhưng chưa có cấu hình (kênh sale + NV) -> tài khoản Zalo cho NV ${staff || '—'}.`
        : `Chưa có tài khoản Zalo cho brand "${resolved.orderBrand || '?'}" của NV ${staff || '—'}`;
    const report = addReport({
      orderId: order.trackingCode || String(order.id), customerName: order.recipient,
      phone: order.phone, staff, message: built.message, status: 'failed', error: err,
      sentBy: opts.actor || null, kind: 'ship', channel: resolved.channel, zaloAccount: null,
    });
    preflightTrace('shipping.preflight-failed', { stage: 'resolve-account', error: err, reason: resolved.skipReason, reportId: report.id, outcome: 'not-sent' });
    return { ok: false, error: err, report };
  }

  const zaloName = getZaloName(order.phone);
  const matchName = zaloName || order.recipient;
  const keyword = order.phone || zaloName || order.recipient;

  const pending = pendingReport(() => addReport({
    orderId: order.trackingCode || String(order.id),
    customerName: order.recipient,
    phone: order.phone,
    staff,
    message: built.message,
    status: 'pending',
    sentBy: opts.actor || null,
    kind: 'ship',
    channel: resolved.channel,
    zaloAccount: resolved.account || resolved.profile || null,
  }), report => {
    updateReport(report.id, { status: 'stopped', error: 'Lượt gửi đã dừng trước khi hoàn tất; chưa gửi lại.' });
    finish(holdKey, holdOwner, report.id);
  });
  begin(holdKey, holdOwner, pending.id);

  const trace = (event, details = {}) => sendTrace.log(event, { traceId, reportId: pending.id, orderId: order.id, trackingCode: order.trackingCode, kind: 'ship', ...details });
  trace('shipping.prepared', { channel: resolved.channel || 'zalo', profile: resolved.profile, account: resolved.account, ...sendTrace.messageMeta(built.message) });

  let result;
  // SĐT khách hàng THẬT khi phải tra ngược mã đơn (khác SĐT người nhận trên vận đơn) — set ở các
  // nhánh fallback bên dưới, dùng để cập nhật report + đồng bộ "Đã báo ship" theo đúng SĐT khách.
  let fallback = null;
  try {
    if (resolved.channel === 'facebook') {
      // Người nhận có thể là khách của khách, kể cả khi chính họ đã có link FB.
      // Tra chủ đơn trước khi gửi; không nuốt lỗi tra cứu rồi gửi nhầm người nhận.
      const owner = ahaFacebookOwner || await once('facebook-owner', () => findFallbackCustomer(order, true));
      trace('shipping.facebook-recipient', {
        source: owner?.source || (owner ? 'order_code' : 'contact_phone'),
        phone: owner?.phone || order.phone,
        orderCodes: [...new Set((order.items || []).map(item => item.orderCode).filter(Boolean))],
      });
      const fbPhone = owner?.phone || order.phone;
      const fbName = owner ? (owner.customerName || getZaloName(fbPhone) || fbPhone) : matchName;
      const fbLink = getFbLink(fbPhone);
      if (owner && owner.phone !== order.phone) {
        fallback = owner;
        // Giữ lựa chọn account tường minh, nhưng tra lại kênh sale trong danh bạ của chủ đơn.
        resolved = await once('owner-facebook-account', () => resolveForOrder(resolverOrder(fbPhone), { ...opts, channel: 'facebook' }));
      }
      if (resolved.skip) {
        result = { ok: false, error: 'Chưa có tài khoản Facebook được gán cho nhân viên để báo khách hàng thật.' };
      } else if (!fbLink) {
        result = { ok: false, error: `Chưa có link Facebook cho khách đặt hàng ${fbPhone || '—'} — vào trang Danh bạ để thêm.` };
      } else {
        result = await sendFacebookWithFallback(sendBaoHangFb, resolved, {
          traceId, profile: resolved.profile || 'default', fbLink, keyword: fbPhone, name: fbName, message: built.message,
        });
      }
    } else {
      // NV được gắn NHIỀU tài khoản Zalo không phân biệt được bằng brand (resolved.fallbackAccounts,
      // xem accountResolver.js) -> thử lần lượt: account chính trước, "không thấy hội thoại" (khách
      // có thể đang nằm ở tài khoản kia) thì thử account dự phòng kế tiếp.
      result = await trySendZalo(resolved, keyword, matchName, built.message, traceId);
    }
  } catch (err) {
    result = { ok: false, error: err.message };
  }

  if (result.deferred || result.stopped) return result;

  // Tra chủ đơn nếu một tài khoản không thấy hội thoại và lỗi cuối vẫn cho phép thử tiếp.
  // Lỗi đăng nhập ở tài khoản sau không được che mất kết quả tìm kiếm trước đó.
  // Lỗi không rõ kết quả gửi/mạng vẫn dừng, không tự chuyển người nhận. SĐT người nhận trên vận đơn có thể khác SĐT khách đặt đơn (người
  // nhận hộ) -> tra ngược mã đơn sang "Hàng về VN" rồi thử gửi lại 1 lần (docs/shipping-notify-plan.md).
  // Không chạy nếu tài khoản/kênh đã được CHỌN TAY tường minh (resolved.source==='explicit' hoặc
  // opts.channel==='zalo') — tôn trọng lựa chọn của người gửi, không tự ý đổi kênh.
  const allowChannelSwitch = resolved.source !== 'explicit' && opts.channel !== 'zalo';
  if (!result.ok && resolved.channel !== 'facebook' && !fallback && result.shouldLookupCustomer) {
    // Ghi kèm mã ĐH thực tế trên vận đơn (codes) để chẩn đoán lúc outcome='not-found': rỗng
    // nghĩa là vận đơn không có mã ĐH nào trên items (không có gì để tra), còn có mã mà vẫn
    // not-found nghĩa là findCustomerByOrderCode quét không trúng (ngoài cửa sổ orderCodeLookupDays/
    // MaxRows) — 2 nguyên nhân khác nhau, không log thì không phân biệt được khi xem lại send-trace.
    const orderItems = Array.isArray(order.items) ? order.items : [];
    const codes = [...new Set(orderItems.map((it) => it && it.orderCode && String(it.orderCode).trim()).filter(Boolean))];
    trace('shipping.owner-lookup-start', { phone: order.phone, error: result.error, codes });
    const fb = await once('fallback-customer', () => findFallbackCustomer(order).catch(err => {
      trace('shipping.owner-lookup-failed', { error: err.message });
      return { lookupError: err.message };
    }));
    if (fb?.lookupError) result = { ...result, error: `${result.error}; Tra khách từ mã đơn thất bại: ${fb.lookupError}` };
    trace('shipping.owner-lookup-result', {
      phone: fb?.phone || null,
      outcome: fb?.lookupError ? 'failed' : !fb?.phone ? 'not-found' : fb.phone === order.phone ? 'same-phone' : 'found',
      codes,
    });
    if (fb && fb.phone && fb.phone !== order.phone) {
      const fbLink = allowChannelSwitch ? getFbLink(fb.phone) : '';
      if (fbLink) {
        // SĐT khách hàng thật lại có link Facebook trong Danh bạ (khách thực ra báo qua FB, không
        // phải Zalo — chính là trường hợp gốc gây fail) -> ưu tiên gửi Facebook trước.
        console.log(`[shipping-notify] SĐT người nhận ${order.phone} không có hội thoại Zalo -> tra mã đơn ra khách hàng "${fb.customerName || '?'}" (${fb.phone}) có link Facebook -> gửi qua Facebook thay vì Zalo.`);
        const fbResolved = await once('fallback-facebook', () => resolveForOrder(resolverOrder(fb.phone), { ...opts, channel: 'facebook' }));
        const fbMatchName = getZaloName(fb.phone) || fb.customerName || matchName;
        if (fbResolved.skip) {
          result = { ok: false, error: 'Chưa có tài khoản Facebook được gán cho nhân viên để báo khách hàng thật.' };
        } else {
          const retryResult = await sendFacebookWithFallback(sendBaoHangFb, fbResolved, {
            traceId, profile: fbResolved.profile || 'default', fbLink, keyword: fb.phone, name: fbMatchName, message: built.message,
          });
          if (retryResult.deferred || retryResult.stopped) return retryResult;
          if (retryResult.ok) {
            resolved.channel = 'facebook';
            resolved.account = fbResolved.account;
            resolved.profile = fbResolved.profile;
            result = retryResult;
            fallback = fb;
          } else {
            // Facebook lỗi (link hỏng/khách chặn/Messenger đổi giao diện...) -> KHÔNG bỏ cuộc ngay:
            // khách có thể vẫn có hội thoại Zalo thật dù Danh bạ có lưu link FB -> thử thêm 1 lần
            // qua Zalo với đúng SĐT khách hàng thật trước khi chịu thua, cho đủ "mọi trường hợp".
            console.log(`[shipping-notify] Facebook lỗi (${retryResult.error}) cho "${fb.customerName || '?'}" (${fb.phone}) -> thử thêm qua Zalo.`);
            const zaloRetry = await trySendZalo(resolved, fb.phone, fbMatchName, built.message, traceId);
            if (zaloRetry.deferred || zaloRetry.stopped) return zaloRetry;
            if (zaloRetry.ok) {
              result = zaloRetry;
              fallback = fb;
            } else {
              result = { ...retryResult, error: `${retryResult.error}; Thử lại Zalo cho "${fb.customerName || '?'}" (${fb.phone}) cũng lỗi: ${zaloRetry.error}` };
            }
          }
        }
      } else {
        const fbZaloName = getZaloName(fb.phone);
        const fbMatchName = fbZaloName || fb.customerName || matchName;
        console.log(`[shipping-notify] SĐT người nhận ${order.phone} không có hội thoại Zalo -> tra mã đơn ra khách hàng "${fb.customerName || '?'}" (${fb.phone}) -> thử gửi lại.`);
        const retryResult = await trySendZalo(resolved, fb.phone, fbMatchName, built.message, traceId);
        if (retryResult.deferred || retryResult.stopped) return retryResult;
        if (retryResult.ok) {
          result = retryResult;
          fallback = fb;
        } else {
          console.log(`[shipping-notify] SĐT khách hàng ${fb.phone} cũng không có hội thoại Zalo -> giữ nguyên lỗi.`);
          result = retryResult;
        }
      }
    }
  }

  let report = updateReport(pending.id, {
    status: result.ok ? 'success' : (isUncertain(result.error) ? 'needs_check' : 'failed'),
    error: result.ok ? null : result.error,
    jobId: result.jobId,
    channel: resolved.channel,
    zaloAccount: resolved.account || resolved.profile || null,
    ...(fallback ? {
      phone: fallback.phone,
      customerName: fallback.customerName || undefined,
      phoneSource: 'fallback_customer',
      phoneOriginal: order.phone,
    } : {}),
  });

  trace('shipping.report-final', { ok: result.ok, error: result.ok ? null : result.error, channel: resolved.channel, fallbackPhone: fallback ? fallback.phone : undefined });

  if (!result.ok && isUncertain(result.error)) hold(holdKey, result.error, pending.id);
  else finish(holdKey, holdOwner, pending.id);

  if (result.ok) {
    // Đồng bộ theo SĐT khách hàng THẬT khi đã fallback — "Hàng về VN" lưu customer_phone, tìm
    // theo order.phone (người nhận) trong trường hợp này sẽ không khớp được dòng nào.
    const syncPhone = fallback ? fallback.phone : order.phone;
    markShippingNotified(order.id, syncPhone);
    // Đồng bộ "Đã báo ship" về Hàng về VN — best-effort, KHÔNG chặn kết quả gửi (tin đã đi rồi).
    try {
      const sync = await syncShipStatusByCode({ phone: syncPhone, code: order.trackingCode });
      // Gắn customerId/dateInventory của dòng vừa khớp vào report -> Hàng về VN hiện được
      // "Người gửi/Tài khoản" ngay trên dòng đơn (getLastReportMap/getSentTimesMap khớp theo
      // 2 khoá này). Nhiều dòng khớp (hiếm) -> lấy dòng ĐẦU làm đại diện, đủ cho mục đích hiển thị.
      const first = sync.matches && sync.matches[0];
      if (first) report = updateReport(pending.id, { customerId: first.customerId, dateInventory: first.dateInventory });
      // Trước đây KHÔNG trace -> matched=0 (không tick được notified_ship) im lặng hoàn toàn,
      // không cách nào phân biệt "không chạy" với "chạy nhưng không khớp dòng nào" khi soát
      // send-trace. Ghi matched cả khi =0 để chẩn đoán (lệch định dạng SĐT, thiếu trackingCode...).
      trace('shipping.sync-ship-status', { phone: syncPhone, code: order.trackingCode, matched: sync.matched });
    } catch (err) {
      trace('shipping.sync-ship-status', { phone: syncPhone, code: order.trackingCode, error: err.message });
      console.warn(`[shipping-notify] không đồng bộ được notified_ship cho ${order.phone}/${order.trackingCode}: ${err.message}`);
    }
  }

  return { ok: result.ok, needsCheck: !result.ok && isUncertain(result.error), error: result.ok ? null : result.error, report };
}

/**
 * Gửi hàng loạt (tick nhiều đơn trên Quản lý giao hàng). Tuần tự + nghỉ giữa các đơn
 * (tái dùng cấu hình delay của notifyService) để tránh gửi dồn quá nhanh.
 * @param {object[]} orders
 * @param {object} [opts] { actor }
 */
async function sendShippingBulk(orders, opts = {}) {
  if (bulkRun) {
    const error = new Error('Đang có một lượt báo ship hàng loạt. Hãy đợi hoặc dừng lượt hiện tại.');
    error.status = 409;
    throw error;
  }
  const run = { stop: false };
  bulkRun = run;
  try {
    return await withLock(() => runShippingBulk(orders, opts, run));
  } finally {
    bulkRun = null;
  }
}

async function runShippingBulk(orders, opts, run) {
  const list = Array.isArray(orders) ? orders : [];
  const results = [];
  await withBrowserBatch(async () => {
    const send = order => sendShippingOne(order, (order.account || order.profile)
      ? { ...opts, account: order.account || opts.account, profile: order.profile || opts.profile } : opts);
    for await (const { item: order, result: r } of accountQueue(list, send, { shouldStop: () => run.stop })) {
      if (r.stopped) break;
      results.push({ id: order.id, ok: r.ok, error: r.error || null, alreadySent: !!r.alreadySent });

    }
  });
  const sent = results.filter((r) => r.ok).length;
  return { total: list.length, sent, failed: results.length - sent,
    stopped: run.stop, skipped: list.length - results.length, results };
}

module.exports = { sendShippingOne: (...args) => withLock(() => sendShippingOne(...args)),
  sendShippingBulk, getBulkStatus, requestStopBulk, firstApproveUser };
