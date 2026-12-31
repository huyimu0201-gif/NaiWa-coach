// Run from the repo with playwright-core available and a project Python.
// node tests/browser_motion.cjs [static-dir ...] alternates production builds.
// ROUNDS=0 CHECK_UI=1 runs interaction assertions only on the last build.
// FULL_SCROLL=1 also measures a continuous round trip through the entire transcript.
// SHOTS optionally names an output directory for screenshots of demo data.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const fixture = `
from tempfile import TemporaryDirectory
from pathlib import Path
import sys
from bench_v5 import demo_server
with TemporaryDirectory() as tmp, demo_server(sys.executable, Path(tmp), sys.argv[1]) as url:
    print(url, flush=True)
    sys.stdin.readline()
`;

async function openDemo(browser, dir, servers) {
  const proc = spawn(process.env.PYTHON || 'python', ['-c', fixture, path.resolve(root, dir)],
    { cwd: __dirname, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  servers.push(proc);
  const [url] = await once(createInterface({ input: proc.stdout }), 'line', { signal: AbortSignal.timeout(30000) });
  const errors = [];
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('response', res => { if (res.status() >= 400) errors.push([res.status(), res.url()]); });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', e => window.violations.push(e.violatedDirective));
    window.violations = [];
  });
  await page.route('**/api', async route => {
    if (route.request().postDataJSON()?.action !== 'tutor_live') return route.continue();
    const response = await route.fetch();
    const json = await response.json();
    if (json.turns?.length) {
      const first = json.turns[0];
      for (let i = 1; i <= 100; i++) {
        json.turns.push({ ...first, id: 100000 + i, kind: 'followup', meta: {},
          content: '例题 ' + i + '。先统一单位，再用面积公式求解。\n\n**验算** 将结果代回，核对单位和数量级。' });
      }
    }
    return route.fulfill({ response, json });
  });
  await page.goto(url + '/?no_onboarding=1');
  await page.getByTestId('dashboard-view').waitFor();
  await page.getByTestId('nav-tutor').click();
  await page.locator('[data-turn-id="100100"]').waitFor({ state: 'attached' });
  await page.waitForTimeout(600);
  await page.evaluate(() => scrollTo(0, 0));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const layoutCount = async () =>
    (await cdp.send('Performance.getMetrics')).metrics.find(metric => metric.name === 'LayoutCount').value;
  return { dir, page, url, errors, layoutCount };
}

async function measure({ dir, page, errors, layoutCount }, round) {
  await page.bringToFront();
  await page.waitForTimeout(220);
  const before = await layoutCount();
  const result = await page.evaluate(async () => {
    const tasks = [];
    const observer = new PerformanceObserver(list => tasks.push(...list.getEntries()));
    observer.observe({ type: 'longtask' });
    const next = () => new Promise(resolve => requestAnimationFrame(resolve));
    const samples = {};
    for (const name of ['scroll', 'toggle']) {
      const times = [await next()];
      let distance = 0, changes = 0;
      const trigger = document.querySelector('.nw-island-trigger');
      for (let i = 0; i < 60; i++) {
        if (name === 'scroll') {
          scrollTo(0, Math.min(i + 1, 59 - i) * 45);
          distance = Math.max(distance, scrollY);
        } else if (i % 15 === 0) {
          trigger.click();
          await Promise.resolve();
          if ((trigger.getAttribute('aria-expanded') === 'true') === (i % 30 === 0)) changes++;
        }
        times.push(await next());
      }
      await next();
      const gaps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
      samples[name] = {
        distance, changes, p95: +gaps[56].toFixed(1), max: +gaps[59].toFixed(1),
        over25ms: gaps.filter(g => g > 25).length,
        longTasks: tasks.filter(t => t.startTime >= times[0] && t.startTime <= times.at(-1)).length,
      };
    }
    observer.disconnect();
    return { ...samples, turns: document.querySelectorAll('[data-turn-id]').length, violations };
  });
  console.log(JSON.stringify({ dir, round, ...result, layouts: (await layoutCount()) - before, errors }));
  assert.deepEqual(errors, []);
  assert.deepEqual(result.violations, []);
  assert(result.turns >= 101 && result.scroll.distance === 1350 && result.toggle.changes === 4);
}

async function scrollTranscript({ dir, page, errors, layoutCount }) {
  await page.bringToFront();
  await page.waitForTimeout(300);
  const before = await layoutCount();
  const sample = await page.evaluate(async () => {
    const next = () => new Promise(resolve => requestAnimationFrame(resolve));
    const gaps = [];
    let last = await next();
    let peak = 0;
    const tasks = [];
    const observer = new PerformanceObserver(list => tasks.push(...list.getEntries()));
    observer.observe({ type: 'longtask' });
    for (let i = 1; i <= 1000; i++) {
      const progress = Math.min(i, 1000 - i) / 500;
      scrollTo({ top: progress * (document.scrollingElement.scrollHeight - innerHeight), behavior: 'instant' });
      if (i === 500) peak = scrollY;
      const now = await next();
      gaps.push(now - last);
      last = now;
    }
    observer.disconnect();
    gaps.sort((a, b) => a - b);
    return { peak, end: scrollY, samples: gaps.length, p95: +gaps[949].toFixed(1), p99: +gaps[989].toFixed(1),
      max: +gaps.at(-1).toFixed(1), over16_7ms: gaps.filter(g => g > 16.7).length, longTasks: tasks.length };
  });
  console.log(JSON.stringify({ dir, fullScroll: sample, layouts: await layoutCount() - before }));
  assert(sample.peak > 1350 && sample.end === 0, 'transcript did not scroll');
  assert.deepEqual(errors, []);
}

async function exercise(browser, { page, url, errors }) {
  const id = key => page.getByTestId(key);
  const shot = async (p, name) => {
    if (process.env.SHOTS) await p.screenshot({ path: path.join(process.env.SHOTS, name + '.png') });
  };
  const fit = async p => {
    const overflow = await p.evaluate(() => Math.max(...[document.documentElement, ...document.querySelectorAll('.pocket-scroll')]
      .map(el => el.scrollWidth - innerWidth)));
    assert(overflow <= 1, 'horizontal overflow: ' + overflow);
  };
  await page.bringToFront();
  await page.evaluate(() => scrollTo(0, 0));
  await id('nav-dashboard').click();
  await id('dashboard-view').waitFor();
  const trigger = page.locator('.nw-island-trigger');
  await trigger.hover();
  await page.waitForTimeout(1800);
  const idleFrames = await page.evaluate(async () => {
    const raf = window.requestAnimationFrame;
    let count = 0;
    window.requestAnimationFrame = callback => { count++; return raf.call(window, callback); };
    try {
      await new Promise(resolve => setTimeout(resolve, 3000));
      return count;
    } finally {
      window.requestAnimationFrame = raf;
    }
  });
  console.log('Idle rAF requests in 3s:', idleFrames);
  assert(idleFrames < 6, 'idle animation loop');
  await trigger.click();
  await id('island-live-panel').waitFor();
  await page.waitForTimeout(280);
  assert(await id('island-live-panel').evaluate(el => {
    const rect = el.getBoundingClientRect();
    const trigger = document.querySelector('.nw-island-trigger').getBoundingClientRect();
    return rect.top >= trigger.bottom && rect.right <= innerWidth && rect.left >= 0 && Number(getComputedStyle(el).opacity) > .95;
  }), 'activity panel clipped or covered its trigger');
  await shot(page, 'wide');
  const closed = await trigger.evaluate(async el => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const origin = el.getBoundingClientRect().x;
    for (let i = 0; i < 5; i++) {
      el.click();
      await frame();
      const panes = document.querySelectorAll('#nw-island-panel');
      const opening = i % 2 === 1;
      if (panes.length > 1 || (opening && !panes.length) || (panes.length && panes[0].inert === opening)) return false;
      if (Math.abs(el.getBoundingClientRect().x - origin) > 1) return false;
    }
    return el.getAttribute('aria-expanded') === 'false';
  });
  assert(closed, 'interrupted panel moved its anchor or intercepted a closed-state click');
  await id('island-live-panel').waitFor({ state: 'detached' });
  await id('util-theme').click();
  await id('island-motion-subtle').click();
  await page.locator('html[data-prism-motion=subtle]').waitFor();
  await id('island-motion-off').click();
  await page.locator('html[data-prism-motion=off]').waitFor();
  await id('island-motion-standard').click();
  await page.keyboard.press('Escape');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('html[data-prism-motion=off]').waitFor();
  await id('util-settings').click();
  await id('settings-drawer').waitFor();
  await page.waitForTimeout(80);
  const moving = await page.evaluate(() => document.getAnimations().filter(a => a.playState === 'running')
    .map(a => [a.animationName || a.transitionProperty || 'waapi', a.effect.target.className]));
  assert.deepEqual(moving, []);
  await page.keyboard.press('Escape');
  await id('settings-drawer').waitFor({ state: 'detached' });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.locator('html[data-prism-motion=standard]').waitFor();
  await require('./browser_panel_motion.cjs')(page);
  for (const [width, theme] of [[1440, 'alabaster'], [1055, 'crystal'], [854, 'obsidian'], [720, 'warm']]) {
    await page.setViewportSize({ width, height: 844 });
    await id('util-theme').click();
    await id('theme-option-' + theme).click();
    await page.keyboard.press('Escape');
    await id('theme-popover').waitFor({ state: 'detached' });
    await id('nav-practice').click();
    await id('practice-tab-fsrs').waitFor();
    await page.waitForTimeout(250);
    await fit(page);
    await shot(page, theme);
    await id('nav-library').click();
    await id('library-view').waitFor();
    await fit(page);
    await id('nav-dashboard').click();
    await id('dashboard-view').waitFor();
    await fit(page);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await id('nav-practice').click();
  await id('review-open-graph').click();
  await id('graph-show-full-views').click();
  await id('graph-tab-dag').click();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const checkZoom = async key => {
    const pane = id(key).locator('.react-flow__pane');
    await pane.waitFor();
    await pane.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    const zoom = await pane.evaluate(async el => {
      const viewport = el.querySelector('.react-flow__viewport');
      const scale = () => new DOMMatrix(getComputedStyle(viewport).transform).a;
      const initial = scale();
      const rect = el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: rect.left + 10, clientY: rect.top + 10 }));
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      await frame();
      await frame();
      const after = scale();
      await new Promise(resolve => setTimeout(resolve, 300));
      return [initial, after, scale()];
    });
    assert(zoom[0] < zoom[1] && zoom[1] === zoom[2], 'reduced zoom ' + key + ' ' + zoom);
  };
  await checkZoom('graph-dag-canvas');
  await id('graph-tab-mindmap').click();
  await page.getByRole('button', { name: /章节树|Outline/ }).first().click();
  await checkZoom('graph-mindmap-canvas');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  console.log('PASS reduced zoom on prerequisite and chapter maps');
  await id('nav-tutor').click();
  await id('live-transcript').waitFor();
  await id('versioned-cite-pill').first().click();
  await id('source-pane').waitFor();
  const source = await id('source-reader').elementHandle();
  await id('source-excerpt').click();
  await id('excerpt-front').fill('draft survives resizing');
  for (const width of [1023, 481, 390, 320, 1440]) {
    await page.setViewportSize({ width, height: 860 });
    await page.waitForTimeout(220);
    await fit(page);
    assert.equal(await id('excerpt-front').inputValue(), 'draft survives resizing');
    assert(await page.evaluate(() => {
      const rects = [...document.querySelectorAll('.nw-bar button')].filter(b => !b.closest('.nw-popover'))
        .map(b => b.getBoundingClientRect()).filter(r => r.width && r.height);
      return rects.every((a, i) => a.left >= 0 && a.right <= innerWidth && rects.slice(i + 1).every(b =>
        b.left >= a.right || b.right <= a.left || b.bottom <= a.top || b.top >= a.bottom));
    }), 'toolbar buttons overlap at ' + width);
    assert(await source.evaluate(el => {
      const box = el.getBoundingClientRect();
      return el.isConnected && box.width > 0 && box.top < innerHeight && box.bottom > 0;
    }), 'reader remounted or outside viewport at ' + width);
    await shot(page, 'source-' + width);
  }
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN',
    hasTouch: true, isMobile: true, serviceWorkers: 'block' });
  phone.setDefaultTimeout(8000);
  phone.on('pageerror', e => errors.push(e.message));
  await phone.addInitScript(() => localStorage.setItem('cc_course', 'Orbit'));
  await phone.goto(url + '/?no_onboarding=1');
  const pocket = key => phone.getByTestId('pocket-' + key);
  await pocket('card').waitFor();
  await pocket('course').selectOption('Orbit');
  await pocket('answer').fill('12');
  await pocket('reveal').tap();
  await pocket('result').waitFor();
  await phone.waitForTimeout(300);
  await fit(phone);
  await shot(phone, 'pocket');
  const box = await pocket('result').boundingBox();
  const cdp = await phone.context().newCDPSession(phone);
  const touchAt = dx => [{ x: box.x + box.width / 2 + dx, y: box.y + box.height / 2 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: touchAt(0) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: touchAt(65) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  await phone.waitForTimeout(280);
  assert(Math.abs((await pocket('result').boundingBox()).x - box.x) <= 1);
  for (let i = 0; i <= 5; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: i ? 'touchMove' : 'touchStart',
      touchPoints: touchAt(24 * i) });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await pocket('undo').tap();
  await pocket('result').waitFor();
  assert.match(await pocket('progress').innerText(), /^0\s*\//);
  await phone.emulateMedia({ reducedMotion: 'reduce' });
  await phone.setViewportSize({ width: 320, height: 660 });
  await phone.waitForTimeout(250);
  await fit(phone);
  assert.equal(await phone.evaluate(() => document.getAnimations().filter(a => a.playState === 'running').length), 0);
  await shot(phone, 'small');
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => violations), []);
  console.log('PASS desktop, live motion preferences, source resize, touch swipe and undo');
}

(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  const servers = [];
  try {
    const dirs = process.argv.slice(2);
    const demos = [];
    console.log(browser.version());
    for (const dir of dirs.length ? dirs : ['cram_coach/static']) demos.push(await openDemo(browser, dir, servers));
    for (let round = 1; round <= Number(process.env.ROUNDS || 5); round++) {
      for (const demo of demos) await measure(demo, round);
    }
    if (process.env.FULL_SCROLL) for (const demo of demos) await scrollTranscript(demo);
    if (process.env.CHECK_UI) await exercise(browser, demos.at(-1));
  } finally {
    await browser.close();
    servers.forEach(proc => proc.stdin.end());
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
