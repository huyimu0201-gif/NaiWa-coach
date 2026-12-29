import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { englishManual, readManual, searchManual } from '../manual';

test('English offline manual keeps all tool destinations and symbol search', () => {
  expect(readManual({ language: 'zh-CN', sections: [] }, 'en')).toBe(englishManual);
  expect(new Set(englishManual.map(s => s.route_target)).size).toBe(15);
  for (const key of ['Ctrl+/', 'Alt+4', '[', ']', 'F1']) expect(searchManual(englishManual, key)[0].id).toBe('keys');
  expect(JSON.stringify(englishManual)).not.toMatch(/[\u4e00-\u9fff]/);
});

function simulatedHost() {
  const source = readFileSync(new URL('../../../../packaging/Window.cs', import.meta.url), 'utf8');
  const script = /const string Bridge = @"([\s\S]*?)";/.exec(source)![1].replaceAll('""', '"');
  const listeners = new Map<string, Function>(), messages: string[] = [];
  const timers = new Set<Function>();
  const addEventListener = (type: string, cb: Function) => listeners.set(type, cb);
  const channel = { addEventListener, postMessage: (data: string) => messages.push(data) };
  const w: any = { chrome: { webview: channel }, addEventListener };
  w.top = w;
  runInNewContext(script, {
    window: w, location: { origin: '__ORIGIN__' }, crypto, devicePixelRatio: 1,
    document: { addEventListener, documentElement: { lang: 'en', toggleAttribute() {}, style: { setProperty() {} } } },
    PerformanceObserver: { supportedEntryTypes: [] },
    setTimeout(cb: Function) { timers.add(cb); return cb; },
    clearTimeout(cb: Function) { timers.delete(cb); },
  });
  return {
    pick: () => w.naiwaDesktop.pickFolder(),
    id: () => messages.at(-1)!.split(':').at(-1)!,
    reply: (id: string, result: string) => listeners.get('message')!({ data: 'naiwa.folder:' + id + ':' + result }),
    timers,
  };
}

test('native picker renews only the matching lease and ignores late replies after bridge loss', async () => {
  const host = simulatedHost();
  const first = host.pick(), id = host.id();
  const initial = Array.from(host.timers)[0];
  host.reply(id, 'open');
  expect(host.timers.has(initial)).toBe(false);
  expect(host.timers.size).toBe(1);
  await expect(host.pick()).rejects.toThrow('already open');
  Array.from(host.timers)[0]();
  await expect(first).rejects.toThrow('unavailable');
  const next = host.pick();
  expect(host.id()).not.toBe(id);
  host.reply(id, 'ok:C:\\stale');
  host.reply(host.id(), 'ok:D:\\中文课程');
  expect(await next).toBe('D:\\中文课程');
  const cancel = host.pick();
  host.reply(host.id(), 'cancel');
  expect(await cancel).toBeNull();
  expect(host.timers.size).toBe(0);
});
