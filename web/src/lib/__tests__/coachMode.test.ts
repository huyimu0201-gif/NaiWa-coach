import { expect, it } from 'bun:test';
import { apiPost, clearStudyCache } from '../api';
import { createCoachModes } from '../workspaceStore';
import type { CourseInfo } from '../types';

it('updates modes immediately, serializes per course and rebases failed saves', async () => {
  const original = globalThis.fetch;
  const pending: ((response: Response) => void)[] = [];
  const sent: string[] = [];
  globalThis.fetch = (async (_, init) => {
    const body = JSON.parse(String(init?.body));
    sent.push(body.course + '/' + body.coach_mode);
    return new Promise<Response>(resolve => pending.push(resolve));
  }) as typeof fetch;
  try {
    const modes = createCoachModes();
    const a = modes.forCourse('A');
    expect(a.get()).toBe('free');
    const first = modes.change('A', 'strict');
    expect(a.get()).toBe('strict');
    const stale = modes.snapshot();
    const second = modes.change('A', 'free');
    expect(a.get()).toBe('free');
    const other = modes.change('B', 'strict');
    expect(sent).toEqual(['A/strict', 'B/strict']);
    pending[1](Response.json({ coach_mode: 'strict' }));
    pending[0](Response.json({ coach_mode: 'strict' }));
    await Promise.all([first, other]);
    expect(sent[2]).toBe('A/free');
    pending[2](Response.json({ error: 'failed' }, { status: 500 }));
    await expect(second).rejects.toThrow('failed');
    stale([{ name: 'A', coach_mode: 'free' } as CourseInfo]);
    expect(a.get()).toBe('strict');
    expect(modes.forCourse('B').get()).toBe('strict');
    await modes.change('A', 'strict');
    expect(sent).toHaveLength(3);
  } finally {
    globalThis.fetch = original;
  }
});

it('does not invalidate in-flight outline reads on coach_mode writes', async () => {
  const original = globalThis.fetch;
  const actions: string[] = [];
  let finish!: (response: Response) => void;
  globalThis.fetch = (async (_, init) => {
    const { action } = JSON.parse(String(init?.body));
    actions.push(action);
    if (actions.length === 1) return new Promise<Response>(resolve => { finish = resolve; });
    return Response.json({ coach_mode: 'strict' });
  }) as typeof fetch;
  clearStudyCache();
  try {
    const outline = apiPost('outline', { course: 'A' });
    await Promise.resolve();
    await createCoachModes().change('A', 'strict');
    finish(Response.json({ concepts: [] }));
    await outline;
    expect(actions).toEqual(['outline', 'coach_mode']);
  } finally {
    globalThis.fetch = original;
    clearStudyCache();
  }
});
