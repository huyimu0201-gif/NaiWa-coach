import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Archive, ArrowRight, BellRing, BookOpen, CalendarDays, ChartNoAxesCombined, ChevronDown, ChevronRight, Clock3,
  FileEdit, Layers, ListChecks, Lock, Play, RefreshCw, RotateCcw, ShieldCheck, Sparkles, X,
} from 'lucide-react';
import { apiPost, studyApi, type StudyBatch } from '@/lib/api';
import { isVerifiedMastery, KNOWLEDGE_TYPE_META } from '@/lib/i18n';
import { lessonPath, maxBudget, minBudget, titleOf, validMinutes } from '@/lib/today';
import { toast } from '@/components/ui/sonner';
import { NumberFlow, NumberFlowGroup } from '@/components/ui/NumberFlow';
import { useWorkspace } from '@/lib/workspaceStore';
import { MaterialPicker } from '@/components/MaterialPicker';
import type {
  CourseInfo, DashboardResponse, ExamReadiness, Lang, OutlineResponse, PriorityItem,
  RemediationQueueResponse,
} from '@/lib/types';
import type { PracticeTab } from './PracticeView';
import { StudyProgressTrack } from '@/components/StudyProgressTrack';
import '@/styles/today.css';

const FocusPlan = lazy(() => import('@/components/today/FocusPlan').then(m => ({ default: m.FocusPlan })));
const LessonPath = lazy(() => import('@/components/today/LessonPath').then(m => ({ default: m.LessonPath })));
const StudyProgress = lazy(() => import('@/components/today/StudyProgress').then(m => ({ default: m.StudyProgress })));
const ForecastPanel = lazy(() => import('@/components/today/ForecastPanel').then(m => ({ default: m.ForecastPanel })));

const TIME_BUDGETS = [10, 30, 60, 120] as const;
type TimeBudget = typeof TIME_BUDGETS[number];

type DashboardProps = {
  course: string;
  courses: CourseInfo[];
  dashboard: DashboardResponse | null;
  remediation: RemediationQueueResponse | null;
  outline: OutlineResponse | null;
  loading: boolean;
  loadingDemo?: boolean;
  dataVersion: number;
  onRefresh: () => Promise<void>;
  onSelectCourse: (course: string) => Promise<void>;
  onSelectConcept: (id: number) => void;
  onResumeStudy: (kind: 'review' | 'practice' | 'tutor', targetId: number) => void;
  onResumeExam: (examId: number) => void;
  onRunLens: (lensId: string, opts?: { conceptId?: number | null; topic?: string }) => void;
  onJumpToFsrs: (tab?: PracticeTab) => void;
  onJumpToTutor: () => void;
  onOpenMock: () => void;
  onStartDemo?: () => void;
  onCoursesChanged: () => Promise<void>;
  onPlan: (items: PriorityItem[]) => Promise<void>;
  openingPlan: boolean;
  onManage: () => void;
  lang: Lang;
};

function StudySettings({ info, lang, onSave, onClose }: {
  info: CourseInfo; lang: Lang; onSave: () => Promise<void>; onClose: () => void;
}) {
  const zh = lang === 'zh';
  const [exam, setExam] = useState(info.exam ?? '');
  const [minutes, setMinutes] = useState(String(Math.max(1, Math.round(info.daily_hours * 60))));
  const [saving, setSaving] = useState(false);
  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving || !validMinutes(+minutes)) return;
    setSaving(true);
    try {
      const changed = exam !== (info.exam ?? '');
      await apiPost('setup', { course: info.name, daily_hours: +minutes / 60, ...(changed && { exam_date: exam || null }) });
      await onSave();
      onClose();
    } catch {
      toast.error(zh ? '无法保存，请检查日期和时长。' : 'Could not save. Check your date and study time.');
    } finally { setSaving(false); }
  }
  return (
    <form className="nw-sheet nw-study-settings nw-swap-in" onSubmit={save}
      onKeyDown={e => { if (e.key === 'Escape' && !saving) onClose(); }}>
      <label>{zh ? '考试日期' : 'Exam date'}<input className="nw-input" type="date" data-testid="exam-date-input" autoFocus
        min="1900-01-01" max="9999-12-31" value={exam} onChange={e => setExam(e.target.value)} /></label>
      <label>{zh ? '每天可学（分钟）' : 'Minutes per day'}<input className="nw-input" type="number" min={minBudget} max={maxBudget}
        required value={minutes} onChange={e => setMinutes(e.target.value)} /></label>
      <div className="nw-actions">
        <button className="nw-btn primary" data-testid="save-exam-date" disabled={saving}>{zh ? '保存' : 'Save'}</button>
        <button type="button" className="nw-btn" disabled={saving} onClick={onClose}>{zh ? '取消' : 'Cancel'}</button>
        {exam && <button type="button" className="nw-btn quiet" disabled={saving} onClick={() => setExam('')}>{zh ? '清空考期' : 'Clear date'}</button>}
      </div>
    </form>
  );
}

export function DashboardView(props: DashboardProps) {
  const { panel } = useWorkspace();
  const {
    course, courses, dashboard, outline, remediation, loading, loadingDemo = false, dataVersion,
    onRefresh, onJumpToTutor, onJumpToFsrs, onCoursesChanged, onPlan, openingPlan,
    onResumeStudy, onResumeExam, onManage, onStartDemo, onSelectConcept, onOpenMock, onRunLens, lang,
  } = props;
  const zh = lang === 'zh';
  const info = courses.find(c => c.name === course);
  const archived = info?.status === 'archived';
  const ready = !!dashboard && dashboard.course === course && !dashboard.locked && !archived;

  const [budget, setBudget] = useState<TimeBudget>(() => {
    try {
      const saved = typeof localStorage !== 'undefined' ? Number(localStorage.getItem('naiwa.today.budget')) : NaN;
      return (TIME_BUDGETS as readonly number[]).includes(saved) ? (saved as TimeBudget) : 30;
    } catch {
      return 30;
    }
  });
  const [edit, setEdit] = useState(false);
  const [examReminderDismissed, setExamReminderDismissed] = useState<boolean>(() => {
    try {
      const today = new Date().toISOString().slice(0, 10);
      return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(`naiwa.exam-reminder-dismissed.${course}.${today}`) === '1';
    } catch {
      return false;
    }
  });
  const [showChapters, setShowChapters] = useState(false);
  const [showPractice, setShowPractice] = useState(false);
  const [showInsights, setShowInsights] = useState(false);
  const [forecast, setForecast] = useState<ExamReadiness>();
  const [forecastError, setForecastError] = useState(false);
  const [forecastVersion, setForecastVersion] = useState(0);
  const editButton = useRef<HTMLButtonElement>(null);

  const titles = useMemo(() => new Map((outline?.concepts ?? []).map(c => [c.id, c.title])), [outline]);
  const refresh = useCallback(() => { void onRefresh(); }, [onRefresh]);

  useEffect(() => {
    try {
      const today = new Date().toISOString().slice(0, 10);
      setExamReminderDismissed(
        typeof sessionStorage !== 'undefined' && sessionStorage.getItem(`naiwa.exam-reminder-dismissed.${course}.${today}`) === '1',
      );
    } catch {
      setExamReminderDismissed(false);
    }
  }, [course]);

  const [retry, setRetry] = useState(0);
  const request = useMemo(() => ready ? {
    course, scope: info?.scope_id, budget, reminder: !examReminderDismissed, dataVersion, retry,
  } : null, [ready, course, info?.scope_id, budget, examReminderDismissed, dataVersion, retry]);
  const [response, setResponse] = useState<{ request: typeof request; batch: StudyBatch | null }>();
  // Invalidate the visible plan on render, before the next effect can start.
  const batch = response?.request === request ? response.batch : undefined;
  useEffect(() => {
    if (!request) return;
    let alive = true;
    studyApi.studyBatch(request.course, request.budget, request.reminder)
      .then(res => {
        if (!alive) return;
        const matches = res.course === request.course && res.minutes === request.budget &&
          (!request.scope || res.scope_id === request.scope);
        setResponse({ request, batch: matches ? res : null });
      })
      .catch(() => { if (alive) setResponse({ request, batch: null }); });
    return () => { alive = false; };
  }, [request]);

  const dismissExamReminder = () => {
    setExamReminderDismissed(true);
    try {
      const today = new Date().toISOString().slice(0, 10);
      sessionStorage.setItem(`naiwa.exam-reminder-dismissed.${course}.${today}`, '1');
    } catch { /* ignore */ }
  };

  useEffect(() => {
    if (!ready || !showInsights) return;
    let alive = true;
    setForecastError(false);
    studyApi.examReadiness(course)
      .then(value => { if (alive) setForecast(value); })
      .catch(() => { if (alive) setForecastError(true); });
    return () => { alive = false; };
  }, [course, ready, showInsights, dataVersion, forecastVersion]);

  const chooseBudget = (minutes: TimeBudget) => {
    setBudget(minutes);
    try { localStorage.setItem('naiwa.today.budget', String(minutes)); } catch { /* ignore */ }
  };

  // Follow server's new_concept_ids order when provided
  const orderedConcepts = useMemo(() => {
    const list = outline?.concepts ?? [];
    if (!outline?.new_concept_ids?.length) return list;
    const rank = new Map(outline.new_concept_ids.map((id, i) => [id, i]));
    return [...list].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
  }, [outline]);

  const verifiedConcepts = useMemo(
    () => orderedConcepts.filter(c => isVerifiedMastery(c.verified_mastery)),
    [orderedConcepts],
  );
  const nextPath = useMemo(() => (outline ? lessonPath({ ...outline, concepts: orderedConcepts }) : null), [outline, orderedConcepts]);

  // Decide the ONE focused action for the chosen time budget (10 / 30 / 60 / 120 min)
  const primaryAction = useMemo(() => {
    const dueCards = dashboard?.due_count ?? 0;
    const dueRemedial = remediation?.due_count ?? 0;
    const firstRemedial = remediation?.items.find(i => i.due) ?? remediation?.items[0] ?? null;
    // An empty server list means every topic is learned, verified or in the
    // separate remediation queue. Older responses only expose lessonPath.
    const nextLesson = outline?.new_concept_ids
      ? orderedConcepts.find(concept => concept.id === outline.new_concept_ids?.[0])
      : nextPath?.current;

    if (budget <= 10) {
      if (dueRemedial > 0 && firstRemedial) {
        return {
          eyebrow: zh ? '10 分钟轻补救' : '10-min quick repair',
          title: firstRemedial.title,
          detail: zh
            ? `上次在这里卡壳（${firstRemedial.chapter}），花 10 分钟快速过关并独立核验。`
            : `Repair this tricky topic (${firstRemedial.chapter}) in under 10 minutes.`,
          cta: zh ? '去补救这一节' : 'Repair this topic',
          run: () => onJumpToFsrs('remediation'),
        };
      }
      if (dueCards > 0) {
        return {
          eyebrow: zh ? '10 分钟稳固记忆' : '10-min memory check',
          title: zh ? `复习 ${Math.min(dueCards, 8)} 张到期卡片` : `Review ${Math.min(dueCards, 8)} due cards`,
          detail: zh ? `共 ${dueCards} 张到期。先试着回忆，再和答案对照。` : 'Try to recall each answer before checking it.',
          cta: zh ? '开始 10 分钟复习' : 'Start 10-min review',
          run: () => onJumpToFsrs('fsrs'),
        };
      }
    }

    if (nextLesson && !nextPath?.done) {
      const kMeta = nextLesson.knowledge_type ? KNOWLEDGE_TYPE_META[nextLesson.knowledge_type] : null;
      return {
        // Match priority.py's default estimate for a new concept without timing history.
        eyebrow: zh ? `本节预计约 6 分钟 · ${nextLesson.chapter}` : `About 6 min for this lesson · ${nextLesson.chapter}`,
        title: nextLesson.title,
        detail: kMeta
          ? (zh ? `${kMeta.zh}考点 · ${kMeta.strategyZh}` : `${kMeta.en} · ${kMeta.strategyEn}`)
          : (zh ? '跟着奶蛙读完板书，再试着独立做一道题。' : 'Read the notes with NaiWa, then try a question on your own.'),
        cta: zh ? '学习本节' : 'Open lesson',
        run: () => onSelectConcept(nextLesson.id),
      };
    }

    if (dueRemedial > 0) {
      return {
        eyebrow: zh ? '短期补救优先' : 'Remediation ready',
        title: zh ? `补救 ${dueRemedial} 个卡壳考点` : dueRemedial === 1 ? 'Revisit 1 tricky topic' : `Revisit ${dueRemedial} tricky topics`,
        detail: zh ? '通过一次闭卷核验后自动移出补救队列。' : 'Clears automatically once verified closed-book.',
        cta: zh ? '进入卡壳补救' : 'Open remediation',
        run: () => onJumpToFsrs('remediation'),
      };
    }

    if (dueCards > 0) {
      return {
        eyebrow: zh ? '巩固已学内容' : 'Reinforce what you learned',
        title: zh ? `复习 ${dueCards} 张到期卡片` : `Review ${dueCards} due cards`,
        detail: zh ? '间隔复习，让考前记忆保持清晰。' : 'Spaced recall to keep memory sharp.',
        cta: zh ? '开始复习' : 'Start review',
        run: () => onJumpToFsrs('fsrs'),
      };
    }

    return {
      eyebrow: zh ? '跨章巩固' : 'Cross-chapter check',
      title: zh ? '换个章节，还能认出题型吗？' : 'Try a mixed blind test',
      detail: zh ? '打乱章节顺序，先写识别依据再作答。' : 'Hidden chapters — write your starting cue first.',
      cta: zh ? '开始跨章盲测' : 'Start blind test',
      run: () => onJumpToFsrs('blind'),
    };
  }, [budget, dashboard, remediation, nextPath, orderedConcepts, outline?.new_concept_ids, zh, onJumpToFsrs, onSelectConcept]);

  const activeResume = batch?.resume ?? dashboard?.resume ?? null;
  const activeDrafts = batch?.drafts ?? [];
  const resumeMeta = useMemo(() => {
    if (!activeResume && activeDrafts.length === 0) return null;
    if (activeResume) {
      const kind: 'tutor' | 'practice' | 'review' =
        activeResume.kind === 'tutor' ? 'tutor'
          : activeResume.kind === 'practice' ? 'practice' : 'review';
      const label = kind === 'tutor' ? (zh ? '问老师' : 'Ask Teacher')
        : kind === 'practice' ? (zh ? '分步刷题' : 'Practice') : (zh ? '到期复习' : 'Review');
      const concept = kind === 'tutor' ? outline?.concepts.find(c => c.id === activeResume.concept_id) : undefined;
      return {
        kind,
        targetId: activeResume.target_id,
        label,
        title: concept ? `${concept.chapter ? `${concept.chapter} · ` : ''}${concept.title}` : label,
        updatedAt: 'updated_at' in activeResume ? activeResume.updated_at : undefined,
      };
    }
    const latestDraft = activeDrafts[0];
    return {
      kind: 'tutor' as const,
      targetId: latestDraft.session_id,
      label: zh ? '未提交草稿' : 'Unsent draft',
      title: zh ? `问老师 · ${activeDrafts.length} 条未发送草稿` : `Ask Teacher · ${activeDrafts.length} draft(s)`,
      updatedAt: latestDraft.updated_at,
    };
  }, [activeResume, activeDrafts, outline, zh]);

  const boundedQueue = useMemo(() => {
    if (!batch?.queue?.length) return [];
    const cap = batch.stop_after > 0 ? batch.stop_after : batch.queue.length;
    return batch.queue.slice(0, cap);
  }, [batch]);

  const batchLeadTitle = boundedQueue[0] ? titleOf(boundedQueue[0], titles, zh) : null;

  const resumeInHero = activeResume?.kind === 'tutor' && activeResume.concept_id != null
    && activeResume.concept_id === boundedQueue[0]?.concept_id;
  const draftNotice = activeDrafts.length > 0 && (
    <div className="nw-resume-drafts" data-testid="today-resume-drafts">
      <FileEdit size={13} aria-hidden />
      <span>
        {zh
          ? `保留了 ${activeDrafts.length} 条未提交作答/提问草稿，回到原线程即可接着写。`
          : `${activeDrafts.length} unsent draft(s) saved — pick up right where you stopped.`}
      </span>
    </div>
  );

  const startBoundedBatch = () => {
    if (!batch || openingPlan) return;
    if (boundedQueue.length > 0) {
      void onPlan(boundedQueue);
      return;
    }
    primaryAction.run();
  };

  const days = dashboard?.days;
  const exam = dashboard?.active_exam;
  const dateLabel = new Date().toLocaleDateString(zh ? 'zh-CN' : 'en', { weekday: 'long', month: 'long', day: 'numeric' });
  const examLabelText = days == null ? (zh ? '设置考期' : 'Set exam date')
    : days === 0 ? (zh ? '今天考试' : 'Exam today')
      : days < 0 ? (zh ? '考后复习' : 'After exam')
        : zh ? `距考试 ${days} 天` : `${days}d to exam`;
  const examLabelNode = days != null && days > 0 ? (
    zh
      ? <>距考试 <NumberFlow value={days} /> 天</>
      : <><NumberFlow value={days} suffix="d" /> to exam</>
  ) : examLabelText;

  return (
    <div className="nw-page nw-today nw-today-calm" data-testid="dashboard-view">
      <header className="nw-heading nw-today-heading">
        <div>
          <h1>{zh ? '今天' : 'Today'}</h1>
          <time>{dateLabel}</time>
        </div>
        {ready && (
          <div className="nw-actions">
            <button ref={editButton} title={info?.exam || undefined} aria-label={examLabelText} data-testid="set-exam-date" className="nw-btn quiet" onClick={() => setEdit(v => !v)} aria-expanded={edit}>
              <CalendarDays />{examLabelNode}<ChevronDown />
            </button>
            <button data-testid="dashboard-refresh" className="nw-icon" onClick={refresh} disabled={loading} aria-label={zh ? '刷新' : 'Refresh'}>
              <RefreshCw className={loading ? 'animate-spin' : ''} />
            </button>
          </div>
        )}
      </header>

      {ready && edit && info && (
        <StudySettings
          key={course}
          info={info}
          lang={lang}
          onSave={async () => { await Promise.all([onCoursesChanged(), onRefresh()]); }}
          onClose={() => { setEdit(false); editButton.current?.focus({ preventScroll: true }); }}
        />
      )}

      {exam && (
        <div className="nw-notice nw-resume" data-testid={dashboard.locked ? 'dashboard-locked-banner' : 'dashboard-exam-resume'}>
          {dashboard.locked ? <Lock /> : <Play />}
          <span>{dashboard.locked ? (zh ? '闭卷考试进行中，其他页面暂时隐藏。' : 'Closed exam in progress.') : (zh ? '有一场模拟考试正在进行。' : 'Mock exam in progress.')}</span>
          <button className="nw-btn" onClick={() => onResumeExam(exam.exam_id)}>{zh ? '返回考场' : 'Resume exam'} <ArrowRight /></button>
        </div>
      )}

      {archived ? (
        <div className="nw-notice nw-resume">
          <Archive />
          <span>{zh ? '这门课已归档，可在「课程」中随时恢复。' : 'This course is archived.'}</span>
          <button className="nw-btn" onClick={onManage}>{zh ? '管理课程' : 'Courses'}</button>
        </div>
      ) : !dashboard ? (
        <div className="nw-loading" role="status">
          {loading ? (zh ? '正在准备今日聚焦…' : 'Preparing today’s focus…') : (
            <>
              <p>{zh ? '还没有打开课程，可以直接体验内置示例课。' : 'No course open yet — try the built-in sample course.'}</p>
              <div className="nw-actions">
                {onStartDemo && (
                  <button className="nw-btn primary" disabled={loadingDemo} onClick={onStartDemo} data-testid="today-demo-btn">
                    <Sparkles />{zh ? '体验数学示例课（Atlas）' : 'Try sample course (Atlas)'}
                  </button>
                )}
                <button className="nw-btn" onClick={refresh}>{zh ? '重试' : 'Retry'}</button>
              </div>
            </>
          )}
        </div>
      ) : ready && (
        <div className="nw-today-focus-column">
          {/* Time budget selector: 10 / 30 / 60 / 120 min */}
          <div className="nw-budget-bar" role="group" aria-label={zh ? '当下可用时间' : 'Available time right now'} data-testid="time-budget-picker">
            <span className="nw-budget-label"><Clock3 size={15} />{zh ? '今天可用时间' : 'I have'}</span>
            <div className="nw-segment">
              {TIME_BUDGETS.map(m => (
                <button
                  key={m}
                  type="button"
                  data-testid={`budget-${m}`}
                  disabled={openingPlan}
                  aria-pressed={budget === m}
                  onClick={() => chooseBudget(m)}
                >
                  {m} {zh ? '分钟' : 'min'}
                </button>
              ))}
            </div>
          </div>

          {resumeMeta && !resumeInHero && (
            <section className="nw-sheet nw-resume-card" data-testid="today-resume-card">
              <div className="nw-batch-header">
                <div>
                  <p className="nw-eyebrow">
                    <RotateCcw size={13} aria-hidden />
                    {zh ? '继续上次' : 'Continue where you left off'} · {resumeMeta.label}
                  </p>
                  <h2 className="nw-focus-title">{resumeMeta.title}</h2>
                </div>
                <button
                  type="button"
                  className="nw-btn primary"
                  data-testid="today-resume-cta"
                  onClick={() => onResumeStudy(resumeMeta.kind, resumeMeta.targetId)}
                >
                  <Play fill="currentColor" size={14} />
                  {zh ? '继续上次' : 'Resume'}
                </button>
              </div>
              {draftNotice}
            </section>
          )}

          {/* Dismissible exam-day short retest reminder (#77): never overwrites FSRS due dates */}
          {!examReminderDismissed && batch && batch.exam_retest_card_ids.length > 0 && (
            <section className="nw-sheet nw-exam-reminder" data-testid="today-exam-reminder" role="region" aria-label={zh ? '考前短测提醒' : 'Exam-day review reminder'}>
              <div className="nw-batch-header">
                <div className="flex items-start gap-2">
                  <BellRing size={16} className="shrink-0 mt-0.5 text-[var(--warn)]" aria-hidden />
                  <div>
                    <strong>
                      {zh
                        ? `考前热身提醒：${batch.exam_retest_card_ids.length} 张远期卡片可顺手复测`
                        : `Exam-day warm-up: ${batch.exam_retest_card_ids.length} scheduled card(s)`}
                    </strong>
                    <p className="nw-caption">
                      {zh
                        ? '这是独立的考前短测建议，不会改写你的长期记忆排程日期。'
                        : 'Optional exam-day warm-up. Dismissing or running it never overwrites long-term FSRS dates.'}
                    </p>
                  </div>
                </div>
                <div className="nw-actions">
                  <button
                    type="button"
                    className="nw-btn"
                    data-testid="exam-reminder-start"
                    onClick={() => onJumpToFsrs('fsrs')}
                  >
                    {zh ? '顺手热身' : 'Quick warm-up'}
                  </button>
                  <button
                    type="button"
                    className="nw-icon"
                    data-testid="exam-reminder-dismiss"
                    aria-label={zh ? '关闭考前提醒' : 'Dismiss exam reminder'}
                    onClick={dismissExamReminder}
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>
            </section>
          )}

          {!outline && (
            <div className="nw-notice" role="status">
              {loading ? (zh ? '正在读取章节目录…' : 'Loading chapters…') : (
                <button type="button" className="nw-btn" data-testid="today-outline-retry" onClick={refresh}>
                  {zh ? '目录未能加载，重新读取' : 'Could not load chapters. Retry'}
                </button>
              )}
            </div>
          )}

          {outline && !orderedConcepts.length && !dashboard.due_count && !remediation?.total && !boundedQueue.length ? (
            <section className="nw-sheet nw-empty-course" data-testid="today-empty-course">
              <h2>{zh ? '添加资料，开始第一节课' : 'Add materials for your first lesson'}</h2>
              <MaterialPicker lang={lang} variant="append" appendTo={course}
                onSelect={selection => panel.set({ kind: 'importer', tab: 'import', selection })} />
            </section>
          ) : <section className="nw-sheet nw-focus-hero nw-batch-card" data-testid="today-primary-card">
            <div className="nw-focus-copy">
              <div className="nw-batch-header">
                <p className="nw-eyebrow">
                  <span className="nw-aperture nw-aperture--xs" data-state="idle" aria-hidden="true">
                    <span className="nw-aperture-halo" />
                    <span className="nw-aperture-ring" />
                    <span className="nw-aperture-core" />
                    <span className="nw-aperture-iris" />
                  </span>
                  {!batch ? (zh ? `今天可用 ${budget} 分钟` : `${budget} min available`) : boundedQueue.length > 0
                    ? (zh ? `${budget} 分钟有界小批次 · 预计 ${batch.planned_minutes} 分钟` : `${budget}-min bounded batch · ~${batch.planned_minutes} min`)
                    : primaryAction.eyebrow}
                </p>
                {batch?.goal && (
                  <span className="nw-chip" data-testid="today-batch-goal">
                    {zh ? `目标：${batch.goal}` : `Goal: ${batch.goal}`}
                  </span>
                )}
              </div>
              <h2 className="nw-focus-title" data-testid="next-lesson">
                {batchLeadTitle || (outline ? primaryAction.title : (zh ? '今日计划' : 'Today’s plan'))}
              </h2>
              <p className="nw-focus-desc" data-testid="today-batch-reason">
                {batch === null ? (zh ? '暂时无法获取今日计划。' : 'Could not load today’s plan.')
                  : !batch ? (zh ? '正在安排本轮任务…' : 'Planning this session…')
                  : batch.reason || primaryAction.detail}
              </p>
              {batch && boundedQueue.length > 0 && (
                <div className="nw-batch-meta">
                  <span className="nw-batch-stop-banner" data-testid="today-batch-stop">
                    {zh
                      ? `本轮共 ${batch.stop_after} 项（预计 ${batch.planned_minutes} / ${batch.minutes} 分钟），做完即停，可随时继续`
                      : `${batch.stop_after} task(s) (~${batch.planned_minutes} / ${batch.minutes} min) — stops cleanly when finished`}
                  </span>
                  {!batch.practice_available && (
                    <span className="nw-caption">
                      {zh ? '本批次以阅读与自测为主，暂不含可独立核验原题。' : 'Reading & self-check batch (no verified local questions in this set).'}
                    </span>
                  )}
                </div>
              )}
              <div className="nw-actions">
                {batch === null ? (
                  <button type="button" className="nw-btn primary" data-testid="today-batch-retry"
                    onClick={() => setRetry(n => n + 1)}>
                    {zh ? '重新获取计划' : 'Retry plan'}
                  </button>
                ) : <button
                  type="button"
                  className="nw-btn primary nw-focus-cta"
                  data-testid="dashboard-primary-cta"
                  disabled={!batch || openingPlan || (!boundedQueue.length && !outline)}
                  onClick={startBoundedBatch}
                >
                  <Play fill="currentColor" size={15} />
                  {!batch || openingPlan
                    ? (zh ? '正在准备批次…' : 'Preparing batch…')
                    : boundedQueue.length > 0
                      ? (zh ? `开始本轮（${batch?.stop_after ?? boundedQueue.length} 项）` : `Start ${batch?.stop_after ?? boundedQueue.length}-task batch`)
                      : primaryAction.cta}
                </button>}
                {resumeInHero && (
                  <button type="button" className="nw-btn nw-focus-cta" data-testid="today-resume-cta"
                    onClick={() => onResumeStudy('tutor', activeResume.target_id)}>
                    <RotateCcw size={15} aria-hidden />
                    {zh ? '继续问老师' : 'Resume tutoring'}
                  </button>
                )}
              </div>
              {resumeInHero && draftNotice}
            </div>
          </section>}

          {/* Gentle remediation reminder if any */}
          {remediation && remediation.total > 0 && (
            <button
              type="button"
              className="nw-sheet nw-calm-strip"
              data-testid="today-remediation-strip"
              onClick={() => onJumpToFsrs('remediation')}
            >
              <span className="nw-coach-avatar" aria-hidden="true" />
              <span>
                {zh
                  ? `学过但卡壳 · ${remediation.due_count > 0 ? `${remediation.due_count} 项已到期` : `共 ${remediation.total} 项待补救`}`
                  : `Short-term remediation · ${remediation.due_count || remediation.total} item(s)`}
              </span>
              <ChevronRight size={16} />
            </button>
          )}

          <p className="nw-caption" data-testid="today-review-breakdown" aria-live="polite">
            {loading || !remediation
              ? (zh ? '待复习总数暂未更新' : 'Review total pending')
              : (
                <NumberFlowGroup>
                  {zh ? (
                    <>
                      <NumberFlow value={dashboard.due_count + remediation.due_count} /> 项 ={' '}
                      <NumberFlow value={dashboard.due_count} /> 张到期闪卡 +{' '}
                      <NumberFlow value={remediation.due_count} /> 个待补救考点
                    </>
                  ) : (
                    <>
                      <NumberFlow value={dashboard.due_count + remediation.due_count} /> reviews ={' '}
                      <NumberFlow value={dashboard.due_count} /> due cards +{' '}
                      <NumberFlow value={remediation.due_count} /> topics to revisit
                    </>
                  )}
                </NumberFlowGroup>
              )}
          </p>
          <div className="nw-today-tracks">
          <section className="nw-sheet nw-capabilities nw-due-track" data-testid="today-due-track">
            <div className="nw-cap-head">
              <div className="nw-cap-title">
                <Layers size={17} />
                <strong>{zh ? '间隔复习' : 'Spaced review'}</strong>
              </div>
              <span className="nw-cap-count" aria-label={zh ? `${dashboard.due_count} 张到期` : `${dashboard.due_count} due`}>
                <NumberFlow value={dashboard.due_count} suffix={zh ? ' 张到期' : ' due'} />
              </span>
            </div>
            <p className="nw-caption">{dashboard.due_count > 0
              ? (zh ? '复习练过的题和学过的考点，按回忆情况安排下一次复习。' : 'Your recall today sets the next review date.')
              : (zh ? '今日没有到期卡片，可以安心往下一节走。' : 'No cards due today. You can move on to the next lesson.')}</p>
            <button type="button" className="nw-link" data-testid="dashboard-review" onClick={() => onJumpToFsrs('fsrs')}>
              {zh ? '查看复习队列' : 'See review queue'}<ArrowRight size={15} />
            </button>
          </section>

          <section className="nw-sheet nw-capabilities" data-testid="verified-capabilities">
            <div className="nw-cap-head">
              <div className="nw-cap-title">
                <ShieldCheck size={17} className="text-[var(--good)]" />
                <strong>{zh ? '掌握进度' : 'Verified topics'}</strong>
              </div>
              <span
                className="nw-cap-count"
                aria-label={zh ? `已独立掌握 ${verifiedConcepts.length} / ${orderedConcepts.length} 个考点`
                  : `${verifiedConcepts.length} / ${orderedConcepts.length} verified`}
              >
                <NumberFlowGroup>
                  {zh ? (
                    <>已独立掌握 <NumberFlow value={verifiedConcepts.length} /> / <NumberFlow value={orderedConcepts.length} /> 个考点</>
                  ) : (
                    <><NumberFlow value={verifiedConcepts.length} /> / <NumberFlow value={orderedConcepts.length} /> verified</>
                  )}
                </NumberFlowGroup>
              </span>
            </div>
            {verifiedConcepts.length > 0 ? (
              <ul className="nw-cap-list">
                {verifiedConcepts.slice(0, 4).map(c => (
                  <li key={c.id}>
                    <button type="button" className="nw-link" onClick={() => onSelectConcept(c.id)}>
                      {c.title}
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="nw-caption">
                {zh ? '学完一节 → 不看提示独立答对一道检测题 → 计入掌握。'
                  : 'Topics appear here after you pass an independent check or a blind test.'}
              </p>
            )}
            {orderedConcepts.length > 0 && <StudyProgressTrack label={zh ? '独立掌握进度' : 'Verified progress'}
              value={verifiedConcepts.length} max={orderedConcepts.length} />}
          </section>
          </div>

          {/* Secondary collapsible tools — never competing with the single hero action */}
          <div className="nw-today-secondary">
            {outline && outline.concepts.length > 0 && (
              <details className="nw-sheet nw-practice-plan" open={showChapters} onToggle={e => setShowChapters(e.currentTarget.open)}>
                <summary><BookOpen aria-hidden />{zh ? '章节目录与 30 秒摸底' : 'Chapters & 30-second check-in'}<ChevronDown /></summary>
                {showChapters && (
                  <Suspense fallback={<p className="p-4 text-sm text-[var(--mute)]">{zh ? '加载章节…' : 'Loading…'}</p>}>
                    <LessonPath
                      course={course}
                      key={course}
                      outline={outline}
                      lang={lang}
                      onLearn={onSelectConcept}
                      onMock={props.onOpenMock}
                      onRefresh={onRefresh}
                    />
                  </Suspense>
                )}
              </details>
            )}

            {outline && (
              <details className="nw-sheet nw-practice-plan" data-testid="priority-queue" open={showPractice} onToggle={e => setShowPractice(e.currentTarget.open)}>
                <summary data-testid="open-exercises"><ListChecks aria-hidden />{zh ? '考前日程与自主练习清单' : 'Exam calendar & exercise queue'}<ChevronDown /></summary>
                {showPractice && (
                  <Suspense fallback={<p className="p-4 text-sm text-[var(--mute)]">{zh ? '加载练习…' : 'Loading…'}</p>}>
                    <FocusPlan
                      course={course}
                      lang={lang}
                      budget={budget}
                      dataVersion={dataVersion}
                      onPlan={onPlan}
                      openingPlan={openingPlan}
                      titles={titles}
                      onRefresh={refresh}
                      onLearn={onJumpToTutor}
                      onReview={() => onJumpToFsrs('fsrs')}
                      due={dashboard.due_count}
                      hasConcepts={titles.size > 0}
                    />
                  </Suspense>
                )}
              </details>
            )}

            <details className="nw-sheet nw-practice-plan" open={showInsights} onToggle={e => setShowInsights(e.currentTarget.open)}>
              <summary><ChartNoAxesCombined aria-hidden />{zh ? '复习记录、考前预测与里程碑' : 'Review history, forecast & milestones'}<ChevronDown /></summary>
              {showInsights && (
                <Suspense fallback={<p className="p-4 text-sm text-[var(--mute)]">{zh ? '加载复习记录…' : 'Loading review history…'}</p>}>
                  <div className="nw-today-insights">
                    <StudyProgress dashboard={dashboard} courses={courses}
                      streak={forecast?.course === course ? forecast.review_streak : undefined}
                      {...{lang, onSelectConcept, onResumeStudy, onResumeExam, onOpenMock, onRunLens}} />
                    <ForecastPanel stats={forecast?.course === course ? forecast : undefined} error={forecastError} {...{lang, course}}
                      onRefresh={() => { setForecastVersion(v => v + 1); refresh(); }}
                      onSetExam={() => { setEdit(true); editButton.current?.scrollIntoView({ block: 'nearest' }); }} />
                  </div>
                </Suspense>
              )}
            </details>

            {onStartDemo && !courses.some(c => c.is_demo) && (
              <div className="nw-today-demo-row">
                <button type="button" className="nw-btn quiet" disabled={loadingDemo} onClick={onStartDemo} data-testid="today-demo-btn">
                  <Sparkles size={15} />{zh ? '体验数学示例课（Atlas）' : 'Try built-in demo course (Atlas)'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
