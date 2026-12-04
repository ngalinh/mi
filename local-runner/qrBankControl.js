'use strict';

const normalizeBank = text => String(text || '').normalize('NFC')
  .replace(/[–—−·]/g, '-').replace(/\s+/g, ' ').replace(/\s*-\s*/g, '-').trim();

async function readQrControl(control) {
  if (await control.evaluate(el => el.tagName === 'SELECT')) {
    return (await control.locator('option:checked').innerText()).trim();
  }
  // Vuetify's input may be empty while the selected label is in a sibling span.
  const value = await control.inputValue().catch(() => '');
  if (value) return value.trim();
  const field = control.locator('xpath=ancestor-or-self::*[contains(concat(" ", normalize-space(@class), " "), " v-select ")][1]');
  const selection = field.locator('.v-select__selection-text, .v-select__selection');
  if (await selection.count()) return (await selection.first().innerText()).trim();
  return (await control.innerText().catch(() => '')).trim();
}

async function selectQrBank(page, dialog, control, bankAccount, waitUntil) {
  const matches = text => normalizeBank(text) === normalizeBank(bankAccount);
  if (matches(await readQrControl(control))) return;
  if (await control.evaluate(el => el.tagName === 'SELECT')) {
    let value;
    await waitUntil(page, `tuỳ chọn tài khoản nhận "${bankAccount}"`, async () => {
      const options = await control.locator('option').evaluateAll(els =>
        els.map(el => ({ label: el.textContent, value: el.value, disabled: el.disabled })));
      const found = options.filter(o => !o.disabled && matches(o.label));
      if (found.length !== 1) return false;
      value = found[0].value;
      return true;
    });
    await control.selectOption({ value });
  } else {
    await control.click({ timeout: 5000 });
    // Custom lists need not expose Vuetify classes or role=option. Search exact
    // displayed labels inside this dialog and visible popup containers only.
    // A nested title can match even when the row includes a subtitle/icon.
    const escaped = normalizeBank(bankAccount).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/ /g, '\\s+').replace(/-/g, '\\s*[-–—−·]\\s*');
    const label = new RegExp(`^\\s*${escaped}\\s*$`);
    const scopes = dialog.or(page.locator('.v-overlay__content:visible, [role="listbox"]:visible, [role="menu"]:visible'));
    const candidates = scopes.getByText(label).locator('visible=true');
    let option;
    try {
      await waitUntil(page, `tuỳ chọn tài khoản nhận "${bankAccount}"`, async () => {
        if (await candidates.count() !== 1) return false;
        option = candidates.first();
        return await option.isEnabled();
      });
    } catch (err) {
      // Return only visible account labels, never the whole dialog/chat DOM.
      // Keep the original readiness error if diagnostic reads also fail.
      const count = await candidates.count().catch(() => '?');
      const labels = await scopes.getByText(/\d{5,}/).locator('visible=true')
        .allTextContents().catch(() => []);
      const shown = [...new Set(labels.map(text => text.replace(/\s+/g, ' ').trim()))]
        .slice(0, 12).map(text => text.slice(0, 180));
      err.message += ` Số mục khớp: ${count}. Tài khoản hiển thị: ${JSON.stringify(shown)}.`;
      throw err;
    }
    await option.click({ timeout: 5000 });
  }
  await waitUntil(page, 'tài khoản nhận đã chọn đúng', async () => matches(await readQrControl(control)));
}

module.exports = { normalizeBank, readQrControl, selectQrBank };
