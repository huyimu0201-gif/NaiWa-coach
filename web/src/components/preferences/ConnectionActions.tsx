import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CircleCheck, Loader2, RefreshCw, Zap } from 'lucide-react';
import { startModelJob, studyApi, type JobHandle, type TeacherConnection } from '@/lib/api';
import { startSettingsProbe, stopProbe } from './probeJobs';
import { connectionTarget, responseLabel, responseStatus,
  type ConnectionDraft, type ConnectionResult, type TestStatus } from '@/lib/modelConnection';
import {
  detectedEmbeddings,
  detectedModels,
  effectiveRouteFingerprint,
  getCachedRouteTest,
  providerInfo,
  setCachedRouteTest,
} from '@/lib/teacherSetup';
import type { DoctorEntry, Lang } from '@/lib/types';
import { connectionIssue } from './ConnectionRecovery';
import type { ModelRole } from './modelPrivacy';
import '@/styles/teacher-setup.css';

type Props = {
  draft: ConnectionDraft;
  role: ModelRole;
  lang: Lang;
  testId: string;
  disabled?: boolean;
  label?: string;
  onRefresh?: (info: DoctorEntry) => void;
  refreshLabel?: string;
  testDisabled?: boolean;
  onConnection?: (connection: TeacherConnection) => void;
  embeddingsOnly?: boolean;
};

export function ConnectionFeedback({
  status,
  lang,
  connection,
  reused,
}: {
  status: TestStatus;
  lang: Lang;
  connection?: TeacherConnection | null;
  reused?: boolean;
}) {
  const zh = lang === 'zh';
  if (status.ok) return (
    <div className="nw-connection-success-wrap">
      <p className="nw-connection-success" role="status">
        <CircleCheck size={16} aria-hidden /><bdi>{responseLabel(status, lang)}</bdi>
      </p>
      {reused && (
        <small className="nw-form-help">
          {zh ? '已复用同一生效路线的最近一次连接测试结果。' : 'Reused recent test result for this effective route.'}
        </small>
      )}
      {status.reachableOnly ? (
        <small className="nw-form-help">
          {zh ? '快速测试只确认了服务可达，尚未验证完整回复。' : 'The quick check reached the service. A complete reply is still unverified.'}
        </small>
      ) : connection && !connection.turn_ready && (
        <small className="nw-form-help">
          {zh ? '已确认连接可达与响应格式符合，实际授课能力将在首轮课堂对话后确认。'
            : 'Connection and format verified. Live classroom readiness is confirmed on your first lesson turn.'}
        </small>
      )}
    </div>
  );
  const issue = connectionIssue(status.error, lang);
  return (
    <div className="nw-form-note danger nw-connection-error">
      <p role="alert">{issue.title}</p>
      <details>
        <summary>{zh ? '诊断详情（已脱敏）' : 'Diagnostic details (redacted)'}</summary>
        <code>{status.detail && !issue.detail.includes(status.detail) ? status.detail + ' · ' : ''}{issue.detail} · {status.latencyMs} ms</code>
      </details>
    </div>
  );
}

function TestTimer({ started, lang }: { started: number; lang: Lang }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds((performance.now() - started) / 1000), 100);
    return () => window.clearInterval(timer);
  }, [started]);
  return <span>{lang === 'zh' ? '测试中…' : 'Testing…'} {seconds.toFixed(1)}s</span>;
}

/** Jobs stay in this control. A draft test never writes settings or marks the saved route turn_ready. */
export function ConnectionActions({
  draft, role, lang, testId, disabled, label, onRefresh, onConnection, embeddingsOnly, refreshLabel, testDisabled,
}: Props) {
  const zh = lang === 'zh';
  const target = connectionTarget(draft, role);
  const { provider } = target;
  const fingerprint = effectiveRouteFingerprint(draft, role);
  const cacheable = target.params.draft.api_key === undefined;
  const job = useRef<AbortController | null>(null);
  const testHandle = useRef<JobHandle | null>(null);
  const [startedAt, setStartedAt] = useState(0);
  const [busy, setBusy] = useState<'refresh' | 'test' | null>(null);
  const [status, setStatus] = useState<TestStatus | null>(null);
  const [lastConn, setLastConn] = useState<TeacherConnection | null>(null);
  const [reused, setReused] = useState(false);
  const [refreshNote, setRefreshNote] = useState('');
  // Compare only this target. Never attach a draft (which may contain a key) to
  // a DOM attribute, React key, persisted task, shared log or global notification.
  const identity = JSON.stringify(target.params);
  const discovery = JSON.stringify(target.discovery);
  useLayoutEffect(() => { setRefreshNote(''); }, [discovery, lang]);
  useLayoutEffect(() => {
    setBusy(null);
    const cached = cacheable && getCachedRouteTest(fingerprint);
    if (cached && Date.now() - cached.testedAt < 5 * 60 * 1000) {
      setStatus(cached.ok
        ? { ok: true, model: cached.model ?? '', source: cached.source, latencyMs: cached.latencyMs,
          reachableOnly: cached.connection?.protocol_ok === null }
        : { ok: false, latencyMs: cached.latencyMs, error: cached.error ?? 'unavailable', detail: cached.detail });
      setLastConn(cached.connection ?? null);
      setReused(true);
    } else {
      setStatus(null);
      setLastConn(null);
      setReused(false);
    }
    return () => {
      const old = job.current;
      job.current = null;
      if (testHandle.current) stopProbe(testHandle.current);
      testHandle.current = null;
      old?.abort();
    };
  }, [identity, fingerprint, cacheable, disabled]);

  async function cancelTest() {
    const current = testHandle.current;
    if (!current) return;
    try {
      await current.cancel();
    } catch {
      if (testHandle.current === current) setRefreshNote(zh ? '停止请求未确认，可重试。' : 'Stop not confirmed. Retry.');
    }
  }

  async function run(action: 'refresh' | 'test') {
    if (disabled || job.current || provider === 'offline') return;
    const controller = new AbortController();
    const started = performance.now();
    const elapsed = () => performance.now() - started;
    job.current = controller;
    setStartedAt(started);
    setBusy(action);
    setStatus(null);
    setReused(false);
    setRefreshNote('');
    const finish = (result?: TestStatus, conn?: TeacherConnection) => {
      if (controller !== job.current || controller.signal.aborted) return false;
      testHandle.current = null;
      job.current = null;
      setBusy(null);
      setStatus(result ?? null);
      if (conn) {
        setLastConn(conn);
        onConnection?.(conn);
      }
      if (cacheable && result && action === 'test') {
        setCachedRouteTest({
          fingerprint,
          testedAt: Date.now(),
          connection: conn,
          ok: result.ok,
          latencyMs: result.latencyMs,
          model: result.ok ? result.model : undefined,
          source: result.ok ? result.source : undefined,
          error: result.ok ? undefined : result.error,
          detail: result.ok ? undefined : result.detail,
        });
      }
      return true;
    };
    const fail = (error: unknown, conn?: TeacherConnection) => finish(responseStatus({
      error: error instanceof Error ? error.message : String(error),
    }, provider, elapsed()), conn);
    try {
      if (action === 'refresh') {
        await startSettingsProbe({
          onDone: report => {
            const info = providerInfo(report, provider);
            if (!info || !onRefresh) return void fail('unavailable');
            if (!finish()) return;
            const count = (embeddingsOnly ? detectedEmbeddings(info) : detectedModels(info)).length;
            setRefreshNote(count
              ? (zh ? `已刷新 · ${count} 个模型` : `Refreshed · ${count} model${count === 1 ? '' : 's'}`)
              : info.auth_status === 'unauthenticated' ? (zh ? '请登录后重试。' : 'Sign in and try again.')
              : info.models_timeout ? (zh ? '获取模型超时。' : 'Model list timed out.')
              : (zh ? '未检测到可用模型。' : 'No available models found.'));
            onRefresh(info);
          },
          onError: err => fail(err),
          onCancelled: () => finish(),
        }, controller.signal, target.discovery);
      } else if (role === 'reasoning') {
        await studyApi.testTeacher(target.params.draft, {
          onDone: result => {
            const conn = result?.connection;
            finish(responseStatus(result, provider, elapsed()), conn);
          },
          onError: (err, result) => {
            const conn = result?.connection;
            if (result) finish(responseStatus(result, provider, elapsed()), conn);
            else fail(err, conn);
          },
          onCancelled: () => finish(),
        }, { signal: controller.signal, onPending: handle => { testHandle.current = handle; } });
      } else {
        await startModelJob<ConnectionResult>(target.task, target.params, {
          onDone: result => finish(responseStatus(result, provider, elapsed()), result?.connection),
          onError: (err, result) => result
            ? finish(responseStatus(result, provider, elapsed()), result?.connection)
            : fail(err),
          onCancelled: () => finish(),
        }, { signal: controller.signal, onPending: handle => { testHandle.current = handle; } });
      }
    } catch (error) { fail(error); }
  }

  if (provider === 'offline') return null;
  return (
    <div className="nw-connection-actions">
      <div className="nw-form-actions">
        {!embeddingsOnly && (
          <button type="button" className="nw-form-button nw-test-connection" data-testid={testId}
            disabled={disabled || !!busy || testDisabled} onClick={() => void run('test')}>
            {busy === 'test' ? <Loader2 size={15} className="animate-spin" aria-hidden /> : <Zap size={15} aria-hidden />}
            {busy === 'test' ? <TestTimer started={startedAt} lang={lang} /> : reused ? (zh ? '重新测试连接' : 'Retest connection') : label || (zh ? '测试连接' : 'Test connection')}
          </button>
        )}
        {busy === 'test' && (
          <button type="button" className="nw-form-button plain" data-testid={testId + '-cancel'} onClick={cancelTest}>
            {zh ? '取消' : 'Cancel'}
          </button>
        )}
        {onRefresh && provider !== 'cli' && (
          <button type="button" className="nw-form-button plain" data-testid={testId + '-refresh'}
            disabled={disabled || !!busy} onClick={() => void run('refresh')}>
            <RefreshCw size={14} className={busy === 'refresh' ? 'animate-spin' : ''} aria-hidden />
            {busy === 'refresh' ? (zh ? '刷新中…' : 'Refreshing…') : refreshLabel || (zh ? '刷新模型' : 'Refresh models')}
          </button>
        )}
      </div>
      {status && <ConnectionFeedback lang={lang} status={status} connection={lastConn} reused={reused} />}
      {refreshNote && <small role="status">{refreshNote}</small>}
    </div>
  );
}
