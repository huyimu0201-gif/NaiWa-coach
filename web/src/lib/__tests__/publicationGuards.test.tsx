import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { IndexScope } from '../../components/IndexScope';
import { MaterialResult } from '../../components/preferences/MaterialOptions';
import type { IngestStats, PaperSplitResult } from '../types';
import { classroomRoute, courseLocalOnly, saveCourseLocalOnly } from '../coursePrivacy';
import { trashLens } from '../lensRemoval';
import { indexPreviewKey, indexSubmission, publishedTopic, type IndexPreview } from '../outlinePublication';
import { monitorPocketLease, POCKET_LEASE_MS, validPocketLease } from '../pocketLease';

const preview: IndexPreview = {
  preview_token: 'snapshot-A', provider: 'openai', model: 'index-model', destination: 'https://index.example',
  fields: ['pages[].text', 'pages[].q', 'catalog'], page_count: 17, question_count: 1,
  scope: 'full', file_count: 4, skeleton_count: 0, skeleton: [],
  samples: ['<img src="/private-preview">'], protocol: 'course-v1', force_recompute: false,
};

it('#06 reports an unpublished outline and its retained state without claiming success', () => {
  const stats = { index: { published: false, paused: true, warning: '已保留原目录', reused_batches: 0 } } as IngestStats & PaperSplitResult;
  const html = renderToStaticMarkup(<MaterialResult course="A" stats={stats} lang="zh" />);
  expect(html).toContain('本次未发布新目录');
  expect(html).toContain('已保留原目录');
  expect(html).toContain('复用批次');
  expect(html).not.toContain('处理完成');
});

it('explains reading-only imports when pages arrived without practice questions', () => {
  function result(pages: number, questions: number) {
    const stats = { pages, questions } as IngestStats & PaperSplitResult;
    return renderToStaticMarkup(<MaterialResult course="A" stats={stats} lang="zh" />);
  }
  expect(result(3, 0)).toContain('Answer: 15');
  expect(result(0, 0)).not.toContain('material-reading-guide');
  expect(result(3, 1)).not.toContain('material-reading-guide');
});

it('#07 renders actual index route, question fields and inert samples before a bound request', () => {
  const params = indexSubmission('A', false, preview);
  const html = renderToStaticMarkup(<IndexScope zh scope={{
    params, preview, error: undefined, force: false, writing: false, setForce() {}, retry() {},
  }} />);
  for (const value of ['https://index.example', 'index-model', 'pages[].q', '17 页', '1 道题的题干和选项片段', '&lt;img']) {
    expect(html).toContain(value);
  }
  expect(html).not.toContain('<img');
  expect(params).toEqual({ course: 'A', index_mode: 'ai', recognize_scans: false,
    preview_token: 'snapshot-A', force_recompute: false });
  expect(indexSubmission('A', false)).toBeNull();
  for (const change of [{ fields: [] }, { destination: '' }, { preview_token: '' }, { question_count: -1 }]) {
    expect(indexSubmission('A', false, { ...preview, ...change })).toBeNull();
  }
});

it('#07 a lesson write blocks preview and invalidates the current receipt before approval', () => {
  const key = indexPreviewKey('A', true, 1, 0, true, false);
  expect(key).toBeTruthy();
  expect(indexPreviewKey('A', true, 1, 0, true, true)).toBe('');
  expect(indexPreviewKey('A', true, 1, 0, false, false)).toBe('');
  expect(indexPreviewKey('A', true, 2, 0, true, false)).not.toBe(key);
  expect(indexPreviewKey('A', false, 1, 0, true, false)).not.toBe(key);
});

it('#23 changing recompute requires a fresh preview token', () => {
  expect(indexSubmission('A', true, preview)).toBeNull();
  const next = { ...preview, preview_token: 'snapshot-B', force_recompute: true };
  expect(indexSubmission('A', true, next)?.preview_token).toBe('snapshot-B');
  expect(indexSubmission('A', false, next)).toBeNull();
});

it('#07 discloses only new material and the exact chapter/topic skeleton, with an explicit full option', () => {
  const incremental: IndexPreview = {
    ...preview, scope: 'incremental', protocol: 'merge-v1', file_count: 1, page_count: 2, fields: ['pages[].text', 'skeleton'],
    skeleton_count: 2, skeleton: [['几何', '平面'], ['几何', '<svg>']], samples: ['新增片段'],
  };
  const render = (p: IndexPreview) => renderToStaticMarkup(<IndexScope zh scope={{
    preview: p, params: indexSubmission('A', p.force_recompute, p), error: undefined,
    force: p.force_recompute, writing: false, setForce() {}, retry() {},
  }} />);
  const html = render(incremental);
  for (const text of ['1 份新增资料', '2 页', '已有目录骨架', '几何', '平面', '&lt;svg&gt;', '新增片段', '全量重新整理']) {
    expect(html).toContain(text);
  }
  expect(html).not.toContain('<svg>');
  expect(render({ ...preview, force_recompute: true })).toContain('全课 4 份资料');
  expect(indexSubmission('A', false, incremental)?.force_recompute).toBe(false);
  expect(indexSubmission('A', true, { ...incremental, force_recompute: true })).toBeNull();
  expect(indexSubmission('A', false, { ...incremental, skeleton_count: 3 })).toBeNull();
  expect(indexSubmission('A', false, { ...incremental, file_count: -1 })).toBeNull();
  const empty: IndexPreview = { ...preview, scope: 'empty', page_count: 0, file_count: 0, question_count: 0, fields: [], samples: [] };
  expect(render(empty)).toContain('没有待整理的新增资料');
  expect(indexSubmission('A', false, empty)).toBeNull();
});

it('#24 publication follows a valid successor or falls back without retaining a deleted id', () => {
  const topics = [{ id: 6 }, { id: 7 }];
  expect(publishedTopic(2, topics, { 2: [9, 7] })).toBe(7);
  expect(publishedTopic(2, topics, { 2: [] })).toBe(6);
  expect(publishedTopic(2, topics)).toBe(6);
  expect(publishedTopic(7, topics)).toBe(7);
  expect(publishedTopic(2, [], { 2: [7] })).toBeNull();
});

it('#52 local course choice survives a topic remount and AI exceptions never authorize a later ask', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (k: string) => storage.get(k), setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  } });
  try {
    expect(saveCourseLocalOnly('scope-A', true)).toBe(true);
    expect(storage.size).toBe(1);
    expect(courseLocalOnly('scope-B')).toBe(false);
    for (const action of ['teach', 'generate']) {
      expect(classroomRoute(courseLocalOnly('scope-A'), action, true, true)).toBe('confirm-once');
      for (const intent of ['ask', 'example', 'answer', 'hint']) {
        expect(classroomRoute(courseLocalOnly('scope-A'), intent, true, true)).toBe('local');
      }
    }
    saveCourseLocalOnly('scope-A', false);
    expect(classroomRoute(courseLocalOnly('scope-A'), 'ask', true, false)).toBe('activate');
    expect(storage.size).toBe(0);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

it('#54 a lens cannot be trashed by first click, stale confirmation or built-in selection', async () => {
  const calls: unknown[] = [];
  const send = async (...args: unknown[]) => calls.push(args);
  const lens = { id: 'custom-A', builtin: false, title: 'A' };
  for (const confirmation of [null, { ...lens, id: 'custom-B' }, { ...lens, title: 'new' }]) {
    expect(await trashLens(lens, confirmation, send)).toBe(false);
  }
  expect(await trashLens({ ...lens, builtin: true }, lens, send)).toBe(false);
  expect(calls).toHaveLength(0);
  expect(await trashLens(lens, lens, send)).toBe(true);
  expect(calls).toEqual([['lens_delete', { id: 'custom-A' }]]);
});

it('#80 foreground exam checks run without an outbox, skip overlap and revoke at expiry', async () => {
  let tick!: () => void;
  let locks = 0;
  let reads = 0;
  let visible = true;
  const stop = monitorPocketLease(async () => {
    reads++;
    return [{ name: 'A', locked: reads > 1 }];
  }, directory => { if (directory[0].locked) locks++; }, error => { throw error; },
  (run, delay) => { tick = run; expect(delay).toBeLessThan(POCKET_LEASE_MS); return () => {}; }, () => visible);
  await Promise.all([tick(), tick()]);
  expect(reads).toBe(1);
  visible = false;
  await tick();
  expect(reads).toBe(1);
  visible = true;
  await tick();
  expect(locks).toBe(1);
  stop();
  await tick();
  expect(reads).toBe(2);
  expect(validPocketLease(100, true, 101)).toBe(true);
  expect(validPocketLease(100, false, 101)).toBe(false);
  expect(validPocketLease(100, true, 100 + POCKET_LEASE_MS)).toBe(false);
  expect(validPocketLease(undefined, true, 100)).toBe(false);
});
