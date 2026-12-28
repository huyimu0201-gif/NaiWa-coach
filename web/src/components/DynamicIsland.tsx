import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowRight, BookOpenCheck, Camera, Check, ChevronDown, Clock3, Layers,
  LibraryBig, Lock, Pause, Play, Settings2, ShieldAlert, Square, Unplug,
} from 'lucide-react';
import { useStore, useWorkspace } from '@/lib/workspaceStore';
import { PrismProgressBar } from '@/components/ui/PrismPrimitives';
import type { Lang } from '@/lib/types';
import type { useJobController } from '@/lib/useJobController';
import { formatClock } from '@/lib/utils';
import { stageLabel } from '@/lib/i18n';

type Props = {
  lang: Lang;
  locked: boolean;
  live?: boolean;
  model?: string;
  modelReady?: boolean;
  hasCourse?: boolean;
  courseName?: string;
  due: number;
  remediation: number;
  controller: ReturnType<typeof useJobController>;
  onExam: () => void;
  onReview: (tab: 'fsrs' | 'remediation') => void;
  onVision?: () => void;
  onMaterials?: () => void;
  onModel: () => void;
  open: boolean;
  toggle: () => void;
};

type ApertureState = 'idle' | 'active' | 'done' | 'warn' | 'exam';

function OpticalAperture({
  state,
  size = 'md',
  testId,
}: {
  state: ApertureState;
  size?: 'xs' | 'sm' | 'md';
  testId?: string;
}) {
  return (
    <span
      className={`nw-aperture nw-aperture--${size}`}
      data-state={state}
      data-testid={testId}
      aria-hidden="true"
    >
      <span className="nw-aperture-halo" />
      <span className="nw-aperture-ring" />
      <span className="nw-aperture-core" />
      <span className="nw-aperture-iris" />
    </span>
  );
}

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

function conciseModelLabel(model?: string, ready?: boolean, zh = true): string {
  if (!model) return ready ? (zh ? '模型就绪' : 'Ready') : (zh ? '本地讲义就绪' : 'Local notes ready');
  const trimmed = model.trim();
  const tail = trimmed.split(' · ').at(-1)?.trim() || trimmed;
  if (!ready && /未连接|离线|仅使用本地|not connected|offline/i.test(trimmed)) {
    return zh ? '本地讲义就绪' : 'Local notes';
  }
  return tail;
}

export function DynamicIsland({
  lang, locked, live, model, modelReady, hasCourse, courseName, due, remediation,
  controller, onExam, onReview, onVision, onMaterials, onModel, open, toggle,
}: Props) {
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
  const apertureState: ApertureState =
    mood === 'active' ? 'active'
      : mood === 'exam' ? 'exam'
        : mood === 'paused' || mood === 'due' ? 'warn'
          : mood === 'done' || mood === 'model' ? 'done'
            : 'idle';
  const beamState = mood === 'active' ? 'running' : mood === 'paused' ? 'paused' : 'idle';
  const isModelOnline = modelReady ?? Boolean(model && !/未连接|离线|仅使用本地|not connected|offline/i.test(model));
  const shortModel = conciseModelLabel(model, isModelOnline, zh);

  const idleLabel = zh ? '奶蛙引擎' : 'NaiWa Engine';
  const status = locked ? (zh ? '闭卷进行中' : 'Exam in progress')
    : mood === 'model' ? (zh ? 'AI 老师已切换' : 'AI teacher updated')
    : live ? (zh ? '正在板书讲解' : 'Teaching live')
    : jobs.length > 1 ? (zh ? jobs.length + ' 项后台任务' : jobs.length + ' background jobs')
    : jobs[0] ? jobs[0].label
    : done ? (done.kind === 'set' ? (zh ? '本组完成' : 'Set complete') : (zh ? '已完成' : 'Completed'))
    : visibleFlash === 'due' ? (zh ? due + remediation + ' 项待复习' : due + remediation === 1 ? '1 review due' : due + remediation + ' reviews due')
    : idleLabel;

  const headline = open && mood === 'idle' ? (zh ? '引擎控制台' : 'Engine cockpit') : status;
  const subline = mood === 'model' && model ? shortModel
    : mood === 'active' && live ? (isModelOnline ? shortModel : (zh ? '实时板书' : 'Live notes'))
    : mood === 'active' && jobs[0] ? (
      jobs[0].progress && jobs[0].progress.total > 0
        ? `${jobs[0].progress.current} / ${jobs[0].progress.total}`
        : (jobs[0].progress?.stage || jobs[0].stage)
          ? stageLabel((jobs[0].progress?.stage || jobs[0].stage) as string, lang)
          : (zh ? '处理中' : 'Running')
    )
    : mood === 'idle' ? (
      isModelOnline
        ? shortModel
        : hasCourse ? (zh ? '本地讲义就绪' : 'Local notes ready') : shortModel
    )
    : undefined;

  const statusTag = locked ? (zh ? '闭卷锁屏中' : 'Closed exam')
    : mood === 'active' ? (zh ? 'AI 运行中' : 'Active')
    : mood === 'paused' ? (zh ? '任务已暂停' : 'Paused')
    : isModelOnline ? (zh ? 'AI 已就绪' : 'AI ready')
    : (zh ? '本地离线模式' : 'Offline mode');

  const courseCue = hasCourse
    ? (zh ? '本地讲义就绪' : 'Courseware ready')
    : (zh ? '待导入课程' : 'No course open');

  return (
    <div
      className="nw-activity"
      data-testid="dynamic-island"
      data-menu="jobs"
      data-mood={mood}
      data-state={beamState}
      data-expanded={open || mood !== 'idle'}
      data-open={open}
    >
      <span className="prism-border-beam" aria-hidden="true" />
      <button
        type="button"
        className="nw-island-trigger"
        onClick={toggle}
        aria-expanded={open}
        aria-controls={open ? 'nw-island-panel' : undefined}
        aria-label={jobs.length ? (zh ? '后台任务' : 'Background jobs') : (zh ? '奶蛙活动与模型状态' : 'NaiWa activity and model status')}
      >
        <OpticalAperture state={apertureState} size="md" testId="island-aperture" />
        <span
          className="nw-island-label"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid={mood === 'done' ? 'island-done-pill' : undefined}
        >
          <span key={headline}>{headline}</span>
          {subline && <small title={model || subline}>{subline}</small>}
        </span>
        {mood === 'done' || mood === 'model' ? <Check aria-hidden />
          : mood === 'active' ? <span className="nw-island-wave" aria-hidden><i /><i /><i /></span>
          : <span className="nw-island-signal" data-online={isModelOnline} aria-hidden="true" />}
        <ChevronDown className="nw-island-chevron" aria-hidden />
      </button>
      {remaining !== null && (
        <button
          type="button"
          data-testid="island-mock-timer"
          onClick={onExam}
          className={'nw-pill ' + (remaining < 300 ? 'urgent' : '')}
          title={zh ? '返回考场' : 'Return to exam'}
        >
          {locked ? <Lock /> : <Clock3 />}<span className="nw-time" data-testid="mock-countdown">{formatClock(remaining)}</span>
        </button>
      )}
      {open && (
        <section
          id="nw-island-panel"
          className="nw-popover nw-jobs"
          data-testid="island-live-panel"
          aria-label={zh ? '奶蛙 · 引擎控制台' : 'NaiWa · Engine cockpit'}
        >
          <div className="nw-island-status-bar">
            <span className="nw-island-status-pill">
              <span className="nw-island-status-dot" data-ready={isModelOnline || mood === 'active'} aria-hidden="true" />
              {statusTag}
            </span>
            <span className="nw-island-course-cue" title={courseName || courseCue}>
              <BookOpenCheck size={13} aria-hidden />
              {jobs.length > 0
                ? (zh ? `${jobs.length} 项任务运行中` : `${jobs.length} active job(s)`)
                : courseCue}
            </span>
          </div>

          {locked && <button type="button" className="nw-btn quiet" onClick={onExam}>
            <Lock />{zh ? '返回考场' : 'Return to exam'}<ArrowRight />
          </button>}
          {live && (
            <div className="nw-island-live">
              <OpticalAperture state="active" size="xs" />
              <div className="nw-island-live-copy">
                <strong>{zh ? '正在实时生成本节板书' : 'Working on your lesson'}</strong>
                <PrismProgressBar value={65} max={100} tone="prism" thin indeterminate />
              </div>
            </div>
          )}
          {jobs.map(job => {
            const id = job.jobId;
            const paused = job.phase === 'paused';
            const stage = job.progress?.stage || job.stage;
            const hasTotal = Boolean(job.progress && job.progress.total > 0);
            const pct = hasTotal ? Math.round((job.progress!.current / job.progress!.total) * 100) : null;
            return <div key={id} className="nw-island-job">
              <div className="nw-island-job-head">
                <strong>{job.label}</strong>
                {pct !== null && <span className="nw-island-job-pct">{pct}%</span>}
              </div>
              <p>{paused ? (zh ? '已暂停' : 'Paused') : stage && stageLabel(stage, lang)}
                {hasTotal ? ' · ' + job.progress!.current + ' / ' + job.progress!.total : null}</p>
              <PrismProgressBar
                value={hasTotal ? job.progress!.current : 40}
                max={hasTotal ? job.progress!.total : 100}
                tone={paused ? 'warn' : 'prism'}
                indeterminate={!hasTotal && !paused}
                thin
              />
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
              <button type="button" className="nw-island-model-btn" data-testid="island-model-switch" onClick={onModel} title={model}>
                <Settings2 />
                <span className="nw-island-model-meta">
                  <small>{zh ? '当前 AI 老师与模型' : 'Active AI teacher & model'}</small>
                  <span className="nw-island-model">{model || (zh ? '配置 AI 老师' : 'Configure AI teacher')}</span>
                </span>
                <span className="nw-island-switch-tag">{zh ? '切换模型' : 'Switch'}</span>
                <ArrowRight />
              </button>
              {(onVision || onMaterials) && (
                <div className="nw-cockpit-grid">
                  {onVision && (
                    <button type="button" className="nw-cockpit-tile" data-testid="island-jump-vision" onClick={onVision}>
                      <Camera />
                      <span>{zh ? '识图解题' : 'Vision solver'}</span>
                    </button>
                  )}
                  {onMaterials && (
                    <button type="button" className="nw-cockpit-tile" data-testid="island-jump-materials" onClick={onMaterials}>
                      <LibraryBig />
                      <span>{zh ? '课程资料' : 'Materials'}</span>
                    </button>
                  )}
                </div>
              )}
              {due > 0 && <button type="button" onClick={() => onReview('fsrs')}>
                <Layers /><span>{zh ? '到期复习' : 'Due cards'}</span><b>{due}</b><ArrowRight />
              </button>}
              {remediation > 0 && <button type="button" onClick={() => onReview('remediation')}>
                <ShieldAlert /><span>{zh ? '错题攻坚' : 'Remediation'}</span><b>{remediation}</b><ArrowRight />
              </button>}
            </div>
          )}
          {!locked && !live && !jobs.length && !due && !remediation && (
            <p className="nw-island-footnote">{zh ? '板书流式讲解、识图解析与资料索引均在此实时汇总。' : 'Live teaching, vision solving, and indexing jobs appear here.'}</p>
          )}
        </section>
      )}
    </div>
  );
}
