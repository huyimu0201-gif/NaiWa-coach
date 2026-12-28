import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CircleCheck, Loader2, RefreshCw, Zap } from 'lucide-react';
import { startDoctorJob, startModelJob } from '@/lib/api';
import { connectionTarget, responseLabel, responseStatus,
  type ConnectionDraft, type ConnectionResult, type TestStatus } from '@/lib/modelConnection';
import { detectedEmbeddings, detectedModels, providerInfo } from '@/lib/teacherSetup';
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
  onVerified?: (provider: string) => void;
  embeddingsOnly?: boolean;
};

export function ConnectionFeedback({ status, lang }: { status: TestStatus; lang: Lang }) {
  if (status.ok) return (
    <p className="nw-connection-success" role="status">
      <CircleCheck size={16} aria-hidden /><bdi>{responseLabel(status, lang)}</bdi>
    </p>
  );
  const issue = connectionIssue(status.error, lang);
  return (
    <div className="nw-form-note danger nw-connection-error">
      <p role="alert">{issue.title}</p>
      <details>
        <summary>{lang === 'zh' ? '诊断详情（已脱敏）' : 'Diagnostic details (redacted)'}</summary>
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

/** Jobs stay in this control. A draft test never writes settings or marks the saved route ready. */
export function ConnectionActions({
  draft, role, lang, testId, disabled, label, onRefresh, onVerified, embeddingsOnly, refreshLabel, testDisabled,
}: Props) {
  const zh = lang === 'zh';
  const target = connectionTarget(draft, role);
  const { provider } = target;
  const job = useRef<AbortController | null>(null);
  const [startedAt, setStartedAt] = useState(0);
  const [busy, setBusy] = useState<'refresh' | 'test' | null>(null);
  const [status, setStatus] = useState<TestStatus | null>(null);
  const [refreshNote, setRefreshNote] = useState('');
  // Compare only this target. Never attach a draft (which may contain a key) to
  // a DOM attribute, React key, persisted task, shared log or global notification.
  const identity = JSON.stringify(target.params);
  const discovery = JSON.stringify(target.discovery);
  useLayoutEffect(() => { setRefreshNote(''); }, [discovery, lang]);
  useLayoutEffect(() => {
    setBusy(null);
    setStatus(null);
    return () => {
      const old = job.current;
      job.current = null;
      old?.abort();
    };
  }, [identity, disabled]);

  function cancelTest() {
    const current = job.current;
    job.current = null;
    current?.abort();
    setBusy(null);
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
    setRefreshNote('');
    const finish = (result?: TestStatus) => {
      if (controller !== job.current || controller.signal.aborted) return false;
      job.current = null;
      setBusy(null);
      setStatus(result ?? null);
      if (result && action === 'test') onVerified?.(result.ok ? provider : '');
      return true;
    };
    const fail = (error: unknown) => finish(responseStatus({
      error: error instanceof Error ? error.message : String(error),
    }, provider, elapsed()));
    try {
      if (action === 'refresh') {
        await startDoctorJob({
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
          onError: fail,
          onCancelled: () => finish(),
        }, { signal: controller.signal }, target.discovery);
      } else {
        await startModelJob<ConnectionResult>(target.task, target.params, {
          onDone: result => finish(responseStatus(result, provider, elapsed())),
          onError: (err, result) => result ? finish(responseStatus(result, provider, elapsed())) : fail(err),
          onCancelled: () => finish(),
        }, { signal: controller.signal });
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
            {busy === 'test' ? <TestTimer started={startedAt} lang={lang} /> : label || (zh ? '测试连接' : 'Test connection')}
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
      {status && <ConnectionFeedback lang={lang} status={status} />}
      {refreshNote && <small role="status">{refreshNote}</small>}
    </div>
  );
}
