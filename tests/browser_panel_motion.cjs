// Exercise the disposable demo in browser_motion.cjs. Paste events stay inside the test page.
const assert = require('node:assert/strict');

module.exports = async function panelMotion(page) {
  const id = key => page.getByTestId(key);
  const gone = key => id(key).waitFor({ state: 'detached' });
  const escape = () => page.keyboard.press('Escape');

  await id('util-settings').click();
  await id('settings-tab-teacher').press('ArrowRight');
  await id('settings-tab-privacy').press('End');
  await id('settings-tab-advanced').press('Home');
  assert.equal(await id('settings-tab-teacher').getAttribute('aria-selected'), 'true');
  await id('settings-manual-btn').click();
  await id('manual-drawer').waitFor();
  await escape();
  await gone('manual-drawer');
  assert(await id('settings-manual-btn').evaluate(el => el === document.activeElement));

  const chooseProvider = async () => {
    await id('teacher-online').click();
    await id('provider-preset-openai').click();
  };
  await chooseProvider();
  const model = id('quick-provider-model');
  await model.click();
  const list = page.locator('.nw-model-list:not([inert])');
  await list.waitFor();
  const anchor = await model.boundingBox();
  const box = await list.boundingBox();
  assert(Math.abs(box.x - anchor.x) <= 2 && Math.abs(box.width - anchor.width) <= 2, 'list lost its input');
  await model.fill('motion-test-draft');
  await escape();
  assert.equal(await model.getAttribute('aria-expanded'), 'false');
  await escape();
  await id('settings-discard-confirm').waitFor();
  await escape();
  await gone('settings-discard-confirm');
  assert.equal(await model.inputValue(), 'motion-test-draft');
  await escape();
  await id('settings-confirm-discard').click({ trial: true });

  // Cross both edges while animations are running, without Playwright waiting for a stable box.
  await page.evaluate(async () => {
    const id = key => document.querySelector('[data-testid="' + key + '"]');
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    for (const trigger of ['settings-confirm-discard', 'util-settings', 'settings-close-btn', 'util-settings']) {
      id(trigger).click();
      await frame();
      const drawers = document.querySelectorAll('[data-testid="settings-drawer"]');
      const opening = trigger === 'util-settings';
      const active = drawers[0] && !drawers[0].closest('[inert]');
      if (drawers.length > 1 || !!active !== opening) throw Error('Wrong drawer state after ' + trigger);
      if (document.querySelector('[inert] [aria-modal="true"]')) throw Error('Closed dialog still handles shortcuts');
    }
  });
  await gone('settings-discard-confirm');
  await chooseProvider();
  assert.notEqual(await model.inputValue(), 'motion-test-draft', 'reopened a discarded form');
  await escape();
  await gone('settings-drawer');
  assert(await id('util-settings').evaluate(el => el === document.activeElement));

  await page.evaluate(async () => {
    const paste = text => {
      const data = new DataTransfer();
      data.setData('text/plain', text);
      document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    };
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    paste('First');
    await frame();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    await frame();
    paste('Second');
  });
  assert.equal(await id('capture-text').inputValue(), 'Second');
  await escape();
  await gone('quick-capture');

  await id('topbar-more').click();
  await id('util-import').click();
  await id('import-name').fill('temporary name');
  await page.evaluate(async () => {
    for (const key of ['import-close-btn', 'topbar-more', 'util-import']) {
      document.querySelector('[data-testid="' + key + '"]').click();
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
  });
  assert.equal(await id('import-name').inputValue(), '', 'reopened a previous import');
  await id('import-tab-snapshot').click();
  await escape();
  await gone('import-drawer');
  assert.equal(await page.evaluate(() => document.body.style.overflow), '');
  console.log('PASS interrupted dialogs, nested focus, dropdown placement and fresh drafts');
};
