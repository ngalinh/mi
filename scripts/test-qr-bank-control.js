'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readQrControl, selectQrBank } = require('../local-runner/qrBankControl');

const BANK = 'MB - NL - 311199011';
const waitUntil = async (_page, step, condition) => {
  if (!await condition()) throw new Error(`timeout: ${step}`);
};

function custom(rows, selected = '', commitSelection = true) {
  let clicks = 0;
  const selection = { count: async () => selected ? 1 : 0,
    first: () => ({ innerText: async () => selected }) };
  const control = {
    evaluate: async () => false, inputValue: async () => '', innerText: async () => '',
    locator: () => ({ locator: () => selection }), click: async () => {},
  };
  const scope = {
    or: () => scope,
    getByText: re => ({ locator: () => {
      const found = rows.filter(r => r.visible !== false && re.test(r.label));
      return { count: async () => found.length, allTextContents: async () => found.map(r => r.label), first: () => ({
        isEnabled: async () => true,
        click: async () => { clicks++; if (commitSelection) selected = found[0].label; },
      }) };
    } }),
  };
  return { page: { locator: () => scope }, dialog: scope, control, clicks: () => clicks };
}

test('custom dropdown: exact visible title, whitespace/dash variations, hidden stale item', async () => {
  const h = custom([{ label: 'MB – NL – 311199011', visible: false },
    { label: 'MB  – NL – 311199011' }, { label: 'MB - NL - 3111990119' }]);
  await selectQrBank(h.page, h.dialog, h.control, BANK, waitUntil);
  assert.equal(h.clicks(), 1);
  assert.equal(await readQrControl(h.control), 'MB  – NL – 311199011');
});

test('does not choose a partial account number or duplicate visible labels', async () => {
  for (const rows of [[{ label: BANK + '9' }], [{ label: BANK }, { label: BANK }]]) {
    const h = custom(rows);
    await assert.rejects(selectQrBank(h.page, h.dialog, h.control, BANK, waitUntil), /timeout: tuỳ chọn/);
    assert.equal(h.clicks(), 0);
  }
});

test('click alone is insufficient: stop if selected label does not change', async () => {
  const h = custom([{ label: BANK }], '', false);
  await assert.rejects(selectQrBank(h.page, h.dialog, h.control, BANK, waitUntil), /timeout: tài khoản nhận đã chọn đúng/);
});

test('Vuetify selected label avoids reopening dropdown when input is empty', async () => {
  const h = custom([], BANK);
  await selectQrBank(h.page, h.dialog, h.control, BANK, waitUntil);
  assert.equal(h.clicks(), 0);
});

test('native select chooses internal value using full displayed label', async () => {
  let selected = '';
  const control = { evaluate: async () => true,
    locator: selector => selector === 'option:checked' ? { innerText: async () => selected ? BANK : 'Chọn tài khoản' }
      : { evaluateAll: async () => [{ label: BANK, value: 'bank-42', disabled: false },
        { label: BANK + '9', value: 'wrong', disabled: false }] },
    selectOption: async ({ value }) => { assert.equal(value, 'bank-42'); selected = value; },
  };
  await selectQrBank({}, {}, control, BANK, waitUntil);
  assert.equal(selected, 'bank-42');
});


test('custom dropdown accepts different spacing around bank separators', async () => {
  for (const label of ['MB-NL-311199011', 'MB -NL– 311199011', 'MB\u00a0-\u00a0NL - 311199011']) {
    const h = custom([{ label }]);
    await selectQrBank(h.page, h.dialog, h.control, BANK, waitUntil);
    assert.equal(h.clicks(), 1);
  }
});

test('timeout reports visible account labels and matching count, excluding hidden rows', async () => {
  const h = custom([{ label: 'MB - OTHER - 123456789' }, { label: BANK, visible: false }]);
  await assert.rejects(selectQrBank(h.page, h.dialog, h.control, BANK, waitUntil), err => {
    assert.match(err.message, /Số mục khớp: 0/);
    assert.match(err.message, /Tài khoản hiển thị: \["MB - OTHER - 123456789"\]/);
    return true;
  });
  assert.equal(h.clicks(), 0);
});


test('Vuetify bank title with middle dot matches configured dash and verifies selection', async () => {
  const label = 'MB - NL · 311199011';
  const h = custom([{ label }, { label: 'MB - NL · 3111990119' }]);
  await selectQrBank(h.page, h.dialog, h.control, BANK, waitUntil);
  assert.equal(h.clicks(), 1);
  assert.equal(await readQrControl(h.control), label);
  await selectQrBank(h.page, h.dialog, h.control, BANK, waitUntil);
  assert.equal(h.clicks(), 1);
});

test('middle dot matching still rejects different banks and account numbers', async () => {
  const h = custom([{ label: 'MB - NL · 3111990119' }, { label: 'VCB - NL · 311199011' }]);
  await assert.rejects(selectQrBank(h.page, h.dialog, h.control, BANK, waitUntil), /timeout: tuỳ chọn/);
  assert.equal(h.clicks(), 0);
});
