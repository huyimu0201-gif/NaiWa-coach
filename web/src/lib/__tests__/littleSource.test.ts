import { afterEach, expect, test } from 'bun:test';
import { registerLittleSourceText as register, sourceTextRegistry as sources } from '../littleSource';

afterEach(() => sources.clear());

test('a recently used source survives eviction across long sessions', () => {
  for (let i = 0; i < 256; i++) register('tutor', i, String(i));
  expect(sources.get('tutor:1')).toBe('1');
  register('mock', 1, 'answer');
  register('page', 1, 'page');
  expect(sources.get('tutor:0')).toBeUndefined();
  expect(sources.get('tutor:2')).toBeUndefined();
  expect(sources.get('tutor:1')).toBe('1');
  expect(sources.get('mock:1')).toBe('answer');
});

test('replacements, oversized pages and library resets never retain stale bindings', () => {
  const large = '甲'.repeat(1_000_000);
  register('page', 1, large);
  register('page', 2, large);
  register('page', 1, 'new');
  register('tutor', 1, 'question');
  expect(sources.get('page:2')?.length).toBe(large.length);
  register('mock', 1, large);
  expect(sources.get('page:1')).toBeUndefined();
  expect(sources.get('tutor:1')).toBeUndefined();
  expect(sources.get('page:2')?.length).toBe(large.length);
  register('mock', 1, large + large + '!');
  expect(sources.get('mock:1')).toBeUndefined();
  sources.clear();
  expect(sources.get('page:2')?.length).toBeUndefined();
  register('page', 1, large + large);
  expect(sources.get('page:1')?.length).toBe(2 * large.length);
});
