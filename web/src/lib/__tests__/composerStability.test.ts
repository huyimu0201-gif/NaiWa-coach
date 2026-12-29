import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createStreamScrollState, onStreamUserScroll, resumeStreamFollow, streamFollowDelta } from '../streamStability';

describe('classroom scroll ownership', () => {
  const initial = { ...createStreamScrollState(), lastScrollTop: 400 };
  const visible = { scrollTop: 400, scrollHeight: 800, clientHeight: 400 };

  test('only scrolls for newly painted lines hidden by the dock', () => {
    expect(streamFollowDelta(initial, 780, visible)).toBe(0);
    const grown = { ...visible, scrollHeight: 819.5 };
    expect(streamFollowDelta(initial, 800, grown)).toBe(20);
    expect(streamFollowDelta(initial, 819.5, grown)).toBe(0);
    expect(streamFollowDelta(initial, 930, grown)).toBe(0);
  });

  test('preserves a reader’s position before and after the scroll event', () => {
    const history = { ...visible, scrollTop: 212, scrollHeight: 980 };
    expect(streamFollowDelta(initial, 800, history)).toBe(0);
    const paused = onStreamUserScroll(initial, history, true);
    expect(streamFollowDelta(paused, 800, history)).toBe(0);
    const resumed = resumeStreamFollow(visible);
    expect(streamFollowDelta(resumed, 800, { ...visible, scrollHeight: 901 })).toBe(101);
  });

  test('teardown, refocus and citation drawers cannot animate document layout', () => {
    const source = (path: string) => readFileSync(resolve(import.meta.dir, '../..', path), 'utf8');
    for (const file of ['components/LiveClassroom.tsx', 'views/TutorView.tsx']) {
      expect(source(file)).not.toContain('scrollIntoView');
    }
    expect(source('components/VersionedCitePill.tsx')).not.toContain('SmoothCollapse');
    const css = source('styles/workspace.css');
    expect(css).toMatch(/\.nw-studio-thread\s*\{[^}]*overflow-anchor:\s*none/);
    expect(css).toMatch(/\.nw-composer-footer\s*\{[^}]*min-height:[^}]*tabular-nums/);
  });
});
