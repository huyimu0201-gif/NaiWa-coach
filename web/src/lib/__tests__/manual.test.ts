import { expect, test } from 'bun:test';
import { fallbackManual, readManual, searchManual } from '../manual';
import { shortcutFor } from '../shortcuts';

const section = {
  id: 'shortcuts-and-help', title: '快捷键', summary: '命令面板',
  keywords: ['检索'], route_target: 'dashboard',
  items: [{ title: '搜索', body: '按 Ctrl+K 打开' }],
};

test('manual indexes server text and keywords, with direct links for grouped tools', () => {
  const manual = readManual({ sections: [section] });
  expect(searchManual(manual, '检索 ctrl+k')[0].id).toBe(section.id);
  expect(searchManual(manual, 'F1')[0].id).toBe(section.id);
  expect(searchManual(manual, '手机配对')[0].route_target).toBe('lanPairing');
  expect(searchManual(manual, '语音 朗读')[0].route_target).toBe('brief');
  expect(searchManual(manual, '不存在的功能')).toEqual([]);
  expect(searchManual(manual, '  ')).toEqual(manual);
});

test('manual rejects malformed content and unknown navigation targets', () => {
  for (const sections of [[], [null], [section, section], [{ ...section, items: [null] }],
    [{ ...section, route_target: 'external' }]]) {
    expect(readManual({ sections })).toBe(fallbackManual);
  }
  expect(searchManual(readManual(null), '设置').some(s => s.route_target === 'settings')).toBe(true);
});

test('plain F1 works inside an input without stealing modified shortcuts', () => {
  const event = { key: 'F1', target: { closest: () => true } } as unknown as KeyboardEvent;
  expect(shortcutFor(event)).toBe('F1');
  expect(shortcutFor({ ...event, ctrlKey: true })).toBeUndefined();
  expect(shortcutFor({ ...event, isComposing: true })).toBeUndefined();
});
