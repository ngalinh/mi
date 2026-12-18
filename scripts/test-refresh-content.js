'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

function api(responseFor) {
  const calls = [];
  const box = { module: { exports: {} }, __dirname, URL, URLSearchParams, console,
    require: name => {
      if (name === './config') return { basso: { baseUrl: 'https://basso.test' } };
      if (name === 'node-fetch') return async (url) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/login')) return { ok: true, json: async () => ({ data: { access_token: 'test' } }) };
        calls.push(u);
        return responseFor(u);
      };
      return require(name);
    } };
  vm.runInNewContext(read('server/bassoApi.js'), box);
  return { ...box.module.exports, calls };
}

test('refreshArrivedVnContent gọi đúng customer_id + date_inventory, trả content mới', async () => {
  const h = api(() => ({ ok: true, json: async () => ({ success: true, data: { content: 'new debt', content_ship: '' } }) }));
  const r = await h.refreshArrivedVnContent({ customerId: 14713, dateInventory: 1735689600 });
  assert.equal(r.content, 'new debt');
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].pathname, '/partner/refreshArrivedVnContent');
  assert.equal(h.calls[0].searchParams.get('customer_id'), '14713');
  assert.equal(h.calls[0].searchParams.get('date_inventory'), '1735689600');
});

test('refreshArrivedVnContent ném lỗi rõ ràng khi Basso trả success:false (fail-closed, không rơi về bản cũ)', async () => {
  const h = api(() => ({ ok: true, json: async () => ({ success: false, message: 'Không có dữ liệu hàng về VN' }) }));
  await assert.rejects(() => h.refreshArrivedVnContent({ customerId: 1, dateInventory: 1 }), /Không có dữ liệu/);
});

test('refreshArrivedVnContent ném lỗi khi mạng lỗi/timeout (không nuốt lỗi)', async () => {
  const h = api(() => { throw new Error('ECONNRESET test'); });
  await assert.rejects(() => h.refreshArrivedVnContent({ customerId: 1, dateInventory: 1 }), /ECONNRESET/);
});
