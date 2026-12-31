import { afterEach, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConnectionFeedback } from '@/components/preferences/ConnectionActions';
import { startSettingsProbe, stopProbe } from '@/components/preferences/probeJobs';
import { studyApi, type JobHandle, type TeacherConnection } from '../api';
import { responseStatus } from '../modelConnection';
import {
  deriveTeacherConnection, effectiveRouteFingerprint, teacherStatus, teacherTestPassed,
  type TeacherSettingsLike,
} from '../teacherSetup';

const reachable: TeacherConnection = {
  provider: 'agy', model: 'school-high', binary_detected: true, config_saved: true,
  connection_reachable: true, protocol_ok: null, turn_ready: false,
  last_error: null, checked_at: null, last_turn_at: null,
};
const settings = {
  core: 'agy', core_model: 'school-high', core_effort: 'high', agy_path: '',
  timeout: 60, connection: reachable,
} as TeacherSettingsLike;

it('labels an unfinalized AGY quick check as reachable only despite the legacy transport receipt', () => {
  const reply = { provider: 'agy', text: 'OK', connection: reachable };
  expect(teacherTestPassed(reply, 'agy')).toBeFalse();
  const status = responseStatus(reply, 'agy', 28);
  const feedback = renderToStaticMarkup(<ConnectionFeedback lang="en" status={status} connection={reachable} />);
  expect(feedback).toContain('Reachable');
  expect(feedback).not.toContain('format verified');
  expect(teacherStatus(settings, null, 'en')).toMatchObject({
    ready: false, status: 'Reachable, full reply not verified',
  });
  const verified = { ...reachable, protocol_ok: true };
  expect(teacherTestPassed({ ...reply, connection: verified }, 'agy')).toBeTrue();
  expect(teacherStatus({ ...settings, connection: verified }, null, 'en').ready).toBeFalse();
});

it('rejects stale model evidence and partitions draft results by effective route', () => {
  const stale = { ...reachable, model: 'other', protocol_ok: true, turn_ready: true };
  const report = { agy: { available: true, verified: true, flags: [], security: '' } };
  const active = { ...settings, connection: stale };
  expect(teacherStatus(active, report, 'en').ready).toBeFalse();
  expect(deriveTeacherConnection(active, report)?.connection_reachable).toBeNull();
  const saved = effectiveRouteFingerprint(settings, 'reasoning');
  for (const draft of [
    { core_model: 'next' }, { reasoning_provider: 'codex' }, { reasoning_effort: 'low' },
    { timeout: 30 }, { agy_path: 'other' },
  ]) {
    expect(effectiveRouteFingerprint({ ...settings, ...draft }, 'reasoning')).not.toBe(saved);
  }
  expect(effectiveRouteFingerprint(settings, 'core')).toBe(saved);
});

it('shows allowlisted diagnostics without arbitrary CLI output', () => {
  const status = responseStatus({
    provider: 'offline', error_code: 'timeout',
    diagnostic: 'secret · timeout=60s · stage=first_answer · stderr=sk-private · exit=1 · stage=unknown-path',
  }, 'agy', 60_000);
  const feedback = renderToStaticMarkup(<ConnectionFeedback lang="en" status={status} />);
  expect(feedback).toContain('stage=first_answer');
  expect(feedback).toContain('timeout=60s');
  expect(feedback).toContain('exit=1');
  expect(feedback).not.toMatch(/private|secret|unknown-path/);
});

const nativeFetch = globalThis.fetch;
const nativeSource = globalThis.EventSource;
afterEach(() => {
  globalThis.fetch = nativeFetch;
  globalThis.EventSource = nativeSource;
});

function mockProbe() {
  const calls: Record<string, string>[] = [];
  globalThis.EventSource = class extends EventTarget {
    close() { calls.push({ action: 'close' }); }
  } as unknown as typeof EventSource;
  globalThis.fetch = (async (_, init) => {
    const params = JSON.parse(String(init?.body));
    calls.push(params);
    return Response.json(params.action === 'cancel' ? { state: 'cancel_requested' } : { job: 'check' });
  }) as typeof fetch;
  return calls;
}

for (const early of [true, false]) {
  it(`cancels doctor jobs when the panel closes ${early ? 'before' : 'after'} acceptance`, async () => {
    const calls = mockProbe();
    const controller = new AbortController();
    const receipt = startSettingsProbe({}, controller.signal, { provider: 'agy' });
    if (early) controller.abort();
    await receipt;
    controller.abort();
    expect(calls).toEqual([
      { action: 'doctor', provider: 'agy' }, { action: 'cancel', job: 'check' }, { action: 'close' },
    ]);
  });

  it(`stops a teacher probe ${early ? 'before' : 'after'} acceptance without detaching first`, async () => {
    const calls = mockProbe();
    const controller = new AbortController();
    let handle!: JobHandle;
    const receipt = studyApi.testTeacher(settings, {}, {
      signal: controller.signal, onPending: pending => { handle = pending; },
    });
    if (!early) await receipt;
    stopProbe(handle);
    controller.abort();
    await receipt;
    expect(calls[1]).toEqual(early
      ? { action: 'cancel', operation_id: handle.operationId }
      : { action: 'cancel', job: 'check' });
    expect(calls.filter(item => item.action === 'cancel')).toHaveLength(1);
    if (!early) expect(calls[2]).toEqual({ action: 'close' });
  });
}
