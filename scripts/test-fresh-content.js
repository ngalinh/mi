'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

function api(rowsFor) {
  const calls = [];
  const box = { module: { exports: {} }, __dirname, URL, URLSearchParams, console,
    require: name => {
      if (name === './config') return { basso: { baseUrl: 'https://basso.test', listCacheTtlMs: 60000 } };
      if (name === 'node-fetch') return async url => {
        const u = new URL(url);
        if (u.pathname.endsWith('/login')) return { ok: true, json: async () => ({ data: { access_token: 'test' } }) };
        calls.push(u);
        return { ok: true, json: async () => ({ data: await rowsFor(u) }) };
      };
      return require(name);
    } };
  vm.runInNewContext(read('server/bassoApi.js'), box);
  return { ...box.module.exports, calls };
}
const key = { customerId: 1, dateInventory: 1780000000, fresh: true };
test('content lookup finds exact customer/date beyond page one, without a phone', async () => {
  const h = api(u => Number(u.searchParams.get('page')) === 1
    ? { rows: Array.from({ length: 100 }, (_, i) => ({ customer_id: i + 2, date_inventory: key.dateInventory })), total: 101 }
    : { rows: [{ customer_id: 1, date_inventory: key.dateInventory, content: 'new debt' }], total: 101 });
  const r = await h.getOrderContent(key);
  assert.equal(r.noiDungBaoHang, 'new debt');
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0].searchParams.get('from'), h.calls[0].searchParams.get('to'));
  assert.ok(h.calls[0].searchParams.get('from'));
});
test('a single wrong row never becomes the selected customer content', async () => {
  const h = api(() => ({ rows: [{ customer_id: 999, date_inventory: key.dateInventory, content: 'wrong customer debt' }] }));
  assert.equal((await h.getOrderContent(key)).found, false);
});
test('fresh read replaces cached content including an empty value', async () => {
  let content = 'old';
  const h = api(() => ({ rows: [{ customer_id: 1, date_inventory: key.dateInventory, content }] }));
  assert.equal((await h.getOrderContent(key)).noiDungBaoHang, 'old');
  content = '';
  const r = await h.getOrderContent(key);
  assert.equal(r.found, true);
  assert.equal(r.noiDungBaoHang, '');
  assert.equal(h.calls.length, 2);
});
test('modal sends no override for unchanged Basso text, preserving explicit edits', async () => {
  const src = read('server/public/js/dashboard.js');
  const body = src.slice(src.indexOf('  async function sendFromModal()'), src.indexOf('  // ---------------- Gửi Zalo'));
  for (const edited of [false, true]) {
    const el = { modalAccount: { value: '' }, modalKenhSale: { value: '' }, modalMsg: { value: edited ? 'custom' : 'old debt', dataset: { bassoContent: 'old debt' } }, modalSend: {} };
    let override;
    const ctx = { modalId: '1', modalKind: 'hang', $: id => el[id], closeModal() {}, sendZalo: async (_id, text) => { override = text; } };
    vm.createContext(ctx); vm.runInContext(body, ctx);
    await ctx.sendFromModal();
    assert.equal(override, edited ? 'custom' : undefined);
  }
});
test('history retry fetches new content instead of overriding with stored debt', async () => {
  const src = read('server/index.js');
  const body = src.slice(src.indexOf("app.post('/api/reports/:id/retry'"), src.indexOf('// Fail-closed: production'));
  let handler, opts;
  const ctx = { app: { post: (_p, h) => { handler = h; } }, getReportById: () => ({ status: 'failed', customer_id: 1, date_inventory: key.dateInventory, message: 'old debt' }),
    getActor: () => 'test', notifyOrders: async (_orders, o) => { opts = o; return {}; } };
  vm.runInNewContext(body, ctx);
  await handler({ params: { id: 1 } }, { json() {}, status() { return this; } });
  assert.equal(opts.messageOverride, undefined);
});

function loadOrderContentHandler({ stored = '', refreshed = 'new debt', refreshError = null } = {}) {
  const src = read('server/index.js');
  const start = src.indexOf("app.get('/api/order-content'");
  const end = src.indexOf('// ---- Báo hàng:');
  const body = src.slice(start, end);
  let handler;
  const calls = { get: 0, refresh: 0 };
  const ctx = {
    app: { get: (_p, h) => { handler = h; } },
    getOrderContent: async () => {
      calls.get += 1;
      return { found: !!String(stored).trim(), noiDungBaoHang: stored, noiDungBaoShip: 'ship text' };
    },
    refreshArrivedVnContent: async () => {
      calls.refresh += 1;
      if (refreshError) throw new Error(refreshError);
      return { content: refreshed, contentShip: 'ship text' };
    },
  };
  vm.runInNewContext(body, ctx);
  return { handler, calls };
}
function mockRes() {
  const out = { statusCode: 200, body: null };
  return {
    out,
    status(code) { out.statusCode = code; return this; },
    json(body) { out.body = body; return this; },
  };
}
test('order-content keeps stored hang text unless the modal asks to regenerate', async () => {
  const h = loadOrderContentHandler({ stored: 'old debt', refreshed: 'new debt' });
  const res = mockRes();
  await h.handler({ query: { customerId: '1', dateInventory: String(key.dateInventory) } }, res);
  assert.equal(h.calls.refresh, 0);
  assert.equal(res.out.body.noiDungBaoHang, 'old debt');
});
test('order-content refresh=1 regenerates hang text even when Basso already stored content', async () => {
  const h = loadOrderContentHandler({ stored: 'Đã thanh toán: 0', refreshed: 'Đã thanh toán: 300,000' });
  const res = mockRes();
  await h.handler({ query: { customerId: '1', dateInventory: String(key.dateInventory), refresh: '1' } }, res);
  assert.equal(h.calls.refresh, 1);
  assert.equal(res.out.body.noiDungBaoHang, 'Đã thanh toán: 300,000');
  assert.equal(res.out.body.noiDungBaoShip, 'ship text');
});
test('order-content still regenerates empty hang text for background fill', async () => {
  const h = loadOrderContentHandler({ stored: '', refreshed: 'generated' });
  const res = mockRes();
  await h.handler({ query: { customerId: '1', dateInventory: String(key.dateInventory) } }, res);
  assert.equal(h.calls.refresh, 1);
  assert.equal(res.out.body.noiDungBaoHang, 'generated');
});
test('order-content refresh failure keeps the last stored hang text', async () => {
  const h = loadOrderContentHandler({ stored: 'old debt', refreshError: 'Basso down' });
  const res = mockRes();
  await h.handler({ query: { customerId: '1', dateInventory: String(key.dateInventory), refresh: '1' } }, res);
  assert.equal(res.out.statusCode, 200);
  assert.equal(res.out.body.noiDungBaoHang, 'old debt');
});
async function runModalRefresh({ isShip, original, nextHang, nextShip }) {
  const src = read('server/public/js/dashboard.js');
  const body = src.slice(src.indexOf('  async function refreshContentIntoModal('), src.indexOf('  function closeModal()'));
  const calls = [];
  const ta = { value: original, dataset: { bassoContent: original }, disabled: false, placeholder: '', style: {} };
  const warn = { style: {}, className: '', textContent: '' };
  const order = { customerId: 1, dateInventory: key.dateInventory, phone: '09', noiDungBaoHang: original, noiDungBaoShip: original };
  const ctx = {
    URLSearchParams,
    modalId: '1',
    modalKind: isShip ? 'ship' : 'hang',
    $: id => id === 'modalMsg' ? ta : id === 'modalStale' ? warn : null,
    App: { api: async url => { calls.push(url); return { noiDungBaoHang: nextHang, noiDungBaoShip: nextShip }; }, toast() {} },
    autoGrowMsg() {},
    render() {},
  };
  vm.createContext(ctx);
  vm.runInContext(body, ctx);
  await ctx.refreshContentIntoModal(order, isShip, '1', original);
  return { calls, ta, order };
}
test('hang modal asks Basso to regenerate content even when preview already has text', async () => {
  const h = await runModalRefresh({
    isShip: false,
    original: 'Đã thanh toán: 0',
    nextHang: 'Đã thanh toán: 300,000',
    nextShip: '',
  });
  assert.equal(h.calls.length, 1);
  assert.match(h.calls[0], /refresh=1/);
  assert.equal(h.ta.value, 'Đã thanh toán: 300,000');
  assert.equal(h.order.noiDungBaoHang, 'Đã thanh toán: 300,000');
});
test('ship modal only rereads content_ship and does not force hang regeneration', async () => {
  const h = await runModalRefresh({
    isShip: true,
    original: 'ship old',
    nextHang: 'hang new',
    nextShip: 'ship new',
  });
  assert.equal(h.calls.length, 1);
  assert.doesNotMatch(h.calls[0], /refresh=1/);
  assert.equal(h.ta.value, 'ship new');
});
