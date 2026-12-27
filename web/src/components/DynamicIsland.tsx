import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowRight, Check, ChevronDown, Clock3, Layers, Loader2, Lock, Pause, Play, Settings2, ShieldAlert, Square, Unplug } from 'lucide-react';
import { useStore, useWorkspace } from '@/lib/workspaceStore';
import type { Lang } from '@/lib/types';
import type { useJobController } from '@/lib/useJobController';
import { formatClock } from '@/lib/utils';
import { stageLabel } from '@/lib/i18n';

type Props = {
  lang: Lang;
  locked: boolean;
  live?: boolean;
  model?: string;
  due: number;
  remediation: number;
  controller: ReturnType<typeof useJobController>;
  onExam: () => void;
  onReview: (tab: 'fsrs' | 'remediation') => void;
  onModel: () => void;
  open: boolean;
  toggle: () => void;
};

// Stream and evidence updates only affect the lesson itself.
function useJobHeaders() {
  const { jobs } = useWorkspace();
  const snapshot = useMemo(() => {
    let last = Object.values(jobs.get());
    return () => {
      const rows = Object.values(jobs.get());
      if (rows.length !== last.length || rows.some((row, i) => {
        const prev = last[i];
        return row.jobId !== prev.jobId || row.phase !== prev.phase || row.progress !== prev.progress || row.stage !== prev.stage;
      })) last = rows;
      return last;
    };
  }, [jobs]);
  return useSyncExternalStore(jobs.subscribe, snapshot, snapshot);
}

function useActivityFlash(due: number, model?: string) {
  const previous = useRef({ due: 0, model });
  const timer = useRef<number | undefined>(undefined);
  const [flash, setFlash] = useState<'due' | 'model' | null>(null);
  useEffect(() => {
    const initial = previous.current;
    previous.current = { due, model };
    const changed = initial.model && model && initial.model !== model ? 'model'
      : due > initial.due ? 'due' : null;
    if (!changed) return;
    window.clearTimeout(timer.current);
    setFlash(changed);
    timer.current = window.setTimeout(() => setFlash(null), 3800);
  }, [due, model]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return flash;
}

export function DynamicIsland({ lang, locked, live, model, due, remediation, controller, onExam, onReview, onModel, open, toggle }: Props) {
  const ui = useWorkspace();
  const zh = lang === 'zh';
  const remaining = useStore(ui.clock.remaining);
  const jobs = useJobHeaders();
  const done = useStore(ui.completion);
  const flash = useActivityFlash(due + remediation, model);
  const { handlePauseJob, handleResumeJob, handleCancelJob, handleOfflineBridgeFromIsland } = controller;
  const running = jobs.some(job => job.phase !== 'paused');
  const visibleFlash = flash === 'due' && due + remediation === 0 ? null : flash;
  const mood = locked ? 'exam' : visibleFlash === 'model' ? 'model' : running || live ? 'active' : jobs.length ? 'paused'
    : done ? 'done' : visibleFlash ?? 'idle';
  const idleLabel = zh ? '奶蛙' : 'NaiWa';
  const status = locked ? (zh ? '闭卷进行中' : 'Exam in progress')
    : mood === 'model' ? (zh ? 'AI 老师状态已更新' : 'AI teacher updated')
    : live ? (zh ? '正在讲解' : 'Teaching')
    : jobs.length > 1 ? (zh ? jobs.length + ' 项后台任务' : jobs.length + ' background jobs')
    : jobs[0] ? jobs[0].label
    : done ? (done.kind === 'set' ? (zh ? '本组完成' : 'Set complete') : (zh ? '已完成' : 'Completed'))
    : visibleFlash === 'due' ? (zh ? due + remediation + ' 项待复习' : due + remediation === 1 ? '1 review due' : due + remediation + ' reviews due')
    : idleLabel;

  const headline = open && mood === 'idle' ? (zh ? '学习动态' : 'Study activity') : status;
  return (
    <div className="nw-activity" data-testid="dynamic-island" data-menu="jobs" data-mood={mood}
      data-expanded={open || mood !== 'idle'} data-open={open}>
      <button type="button" className="nw-island-trigger" onClick={toggle} aria-expanded={open}
        aria-controls={open ? 'nw-island-panel' : undefined}
        aria-label={jobs.length ? (zh ? '后台任务' : 'Background jobs') : (zh ? '奶蛙活动与状态' : 'NaiWa activity and status')}>
        <span className="nw-coach-avatar" data-pose={mood === 'done' ? 'cheer' : mood === 'active' ? 'focus' : 'thinking'} aria-hidden="true" />
        <span className="nw-island-label" role="status" aria-live="polite" aria-atomic="true"
          data-testid={mood === 'done' ? 'island-done-pill' : undefined}>
          <span key={headline}>{headline}</span>
          {mood === 'model' && model && <small title={model}>{model.split(' · ').at(-1)}</small>}
        </span>
        {mood === 'done' || mood === 'model' ? <Check aria-hidden />
          : mood === 'active' ? <span className="nw-island-wave" aria-hidden><i /><i /><i /></span>
          : <span className="nw-island-signal" aria-hidden="true" />}
        <ChevronDown className="nw-island-chevron" aria-hidden />
      </button>
      {remaining !== null && (
        <button type="button" data-testid="island-mock-timer" onClick={onExam}
          className={'nw-pill ' + (remaining < 300 ? 'urgent' : '')} title={zh ? '返回考场' : 'Return to exam'}>
          {locked ? <Lock /> : <Clock3 />}<span className="nw-time" data-testid="mock-countdown">{formatClock(remaining)}</span>
        </button>
      )}
      {open && (
        <section id="nw-island-panel" className="nw-popover nw-jobs" data-testid="island-live-panel"
          aria-label={zh ? '奶蛙 · 学习状态' : 'NaiWa · Study activity'}>
          {locked && <button type="button" className="nw-btn quiet" onClick={onExam}>
            <Lock />{zh ? '返回考场' : 'Return to exam'}<ArrowRight />
          </button>}
          {live && <p className="nw-island-live"><Loader2 aria-hidden className="animate-spin" />
            {zh ? '正在写这节课的板书' : 'Working on your lesson'}</p>}
          {jobs.map(job => {
            const id = job.jobId;
            const paused = job.phase === 'paused';
            const stage = job.progress?.stage || job.stage;
            return <div key={id} className="nw-island-job">
              <strong>{job.label}</strong>
              <p>{paused ? (zh ? '已暂停' : 'Paused') : stage && stageLabel(stage, lang)}
                {job.progress && job.progress.total > 0 ? ' · ' + job.progress.current + ' / ' + job.progress.total : null}</p>
              <div className="nw-actions">
                {job.isIndexJob && <button type="button" className="nw-btn" data-testid={paused ? 'island-resume-btn' : 'island-pause-btn'}
                  onClick={() => void (paused ? handleResumeJob(id) : handlePauseJob(id))}>
                  {paused ? <Play /> : <Pause />}{paused ? (zh ? '继续' : 'Resume') : (zh ? '暂停' : 'Pause')}</button>}
                {job.hasBridge && <button type="button" className="nw-btn" data-testid="island-bridge-btn" onClick={() => void handleOfflineBridgeFromIsland(id)}>
                  <Unplug />{zh ? '转离线' : 'Offline'}</button>}
                <button type="button" className="nw-btn" data-testid="island-cancel-btn" onClick={() => void handleCancelJob(id)}>
                  <Square />{zh ? '取消' : 'Cancel'}</button>
              </div>
            </div>;
          })}
          {!locked && (
            <div className="nw-island-links">
              {due > 0 && <button type="button" onClick={() => onReview('fsrs')}>
                <Layers /><span>{zh ? '到期复习' : 'Due cards'}</span><b>{due}</b><ArrowRight />
              </button>}
              {remediation > 0 && <button type="button" onClick={() => onReview('remediation')}>
                <ShieldAlert /><span>{zh ? '卡壳补救' : 'Remediation'}</span><b>{remediation}</b><ArrowRight />
              </button>}
              <button type="button" onClick={onModel} title={model}>
                <Settings2 /><span className="nw-island-model">{model || (zh ? 'AI 老师' : 'AI teacher')}</span><ArrowRight />
              </button>
            </div>
          )}
          {!locked && !live && !jobs.length && !due && !remediation && (
            <p>{zh ? '有新板书、后台任务或到期复习时，我会在这里提醒你。' : 'I’ll let you know when lesson notes, jobs, or reviews need your attention.'}</p>
          )}
        </section>
      )}
    </div>
  );
}
