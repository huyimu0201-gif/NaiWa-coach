import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Archive, ArrowRight, BookOpen, CalendarDays, ChartNoAxesCombined, ChevronDown, ChevronRight, Clock3, Layers, ListChecks, Lock, Play,
  RefreshCw, ShieldCheck, Sparkles,
} from 'lucide-react';
import { apiPost, studyApi } from '@/lib/api';
import { isVerifiedMastery, KNOWLEDGE_TYPE_META } from '@/lib/i18n';
import { lessonPath, maxBudget, minBudget, validMinutes } from '@/lib/today';
import { toast } from '@/components/ui/sonner';
import { useWorkspace } from '@/lib/workspaceStore';
import { MaterialPicker } from '@/components/MaterialPicker';
import type {
  CourseInfo, DashboardResponse, ExamReadiness, Lang, OutlineResponse, OverviewResponse, PriorityItem,
  RemediationQueueResponse,
} from '@/lib/types';
import type { PracticeTab } from './PracticeView';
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
  overview: OverviewResponse | null;
  outline: OutlineResponse | null;
  loading: boolean;
  loadingDemo?: boolean;
  dataVersion: number;
  onRefresh: (minutes?: number) => Promise<void>;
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
    <form className="nw-sheet nw-study-settings" onSubmit={save}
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
    course, courses, dashboard, outline, loading, loadingDemo = false, dataVersion,
    onRefresh, onJumpToTutor, onJumpToFsrs, onCoursesChanged, onPlan, openingPlan,
    onResumeExam, onManage, onStartDemo, onSelectConcept, onOpenMock, onRunLens, lang,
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
  const [remediation, setRemediation] = useState<RemediationQueueResponse | null>(null);
  const [showChapters, setShowChapters] = useState(false);
  const [showPractice, setShowPractice] = useState(false);
  const [showInsights, setShowInsights] = useState(false);
  const [forecast, setForecast] = useState<ExamReadiness>();
  const [forecastError, setForecastError] = useState(false);
  const [forecastVersion, setForecastVersion] = useState(0);
  const editButton = useRef<HTMLButtonElement>(null);

  const titles = useMemo(() => new Map((outline?.concepts ?? []).map(c => [c.id, c.title])), [outline]);
  const refresh = useCallback(() => { void onRefresh(budget); }, [onRefresh, budget]);

  useEffect(() => {
    if (!ready) { setRemediation(null); return; }
    let alive = true;
    setRemediation(null);
    studyApi.remediationQueue(course)
      .then(res => { if (alive) setRemediation(res); })
      .catch(() => { if (alive) setRemediation(null); });
    return () => { alive = false; };
  }, [course, ready, dataVersion]);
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
    void onRefresh(minutes);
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

  const days = dashboard?.days;
  const exam = dashboard?.active_exam;
  const dateLabel = new Date().toLocaleDateString(zh ? 'zh-CN' : 'en', { weekday: 'long', month: 'long', day: 'numeric' });
  const examLabel = days == null ? (zh ? '设置考期' : 'Set exam date')
    : days === 0 ? (zh ? '今天考试' : 'Exam today')
      : days < 0 ? (zh ? '考后复习' : 'After exam')
        : zh ? `距考试 ${days} 天` : `${days}d to exam`;

  return (
    <div className="nw-page nw-today nw-today-calm" data-testid="dashboard-view">
      <header className="nw-heading nw-today-heading">
        <div>
          <h1>{zh ? '今天' : 'Today'}</h1>
          <time>{dateLabel}</time>
        </div>
        {ready && (
          <div className="nw-actions">
            <button ref={editButton} title={info?.exam || undefined} data-testid="set-exam-date" className="nw-btn quiet" onClick={() => setEdit(v => !v)} aria-expanded={edit}>
              <CalendarDays />{examLabel}<ChevronDown />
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
          onSave={async () => { await Promise.all([onCoursesChanged(), onRefresh(budget)]); }}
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
                  aria-pressed={budget === m}
                  onClick={() => chooseBudget(m)}
                >
                  {m} {zh ? '分钟' : 'min'}
                </button>
              ))}
            </div>
          </div>

          {outline && !orderedConcepts.length && !dashboard.due_count && !remediation?.total ? (
            <section className="nw-sheet nw-empty-course" data-testid="today-empty-course">
              <h2>{zh ? '添加资料，开始第一节课' : 'Add materials for your first lesson'}</h2>
              <MaterialPicker lang={lang} variant="append" appendTo={course}
                onSelect={selection => panel.set({ kind: 'importer', tab: 'import', selection })} />
            </section>
          ) : <section className="nw-sheet nw-focus-hero" data-testid="today-primary-card">
            <div className="nw-focus-copy">
              <p className="nw-eyebrow">
                <span className="nw-aperture nw-aperture--xs" data-state="idle" aria-hidden="true">
                  <span className="nw-aperture-halo" />
                  <span className="nw-aperture-ring" />
                  <span className="nw-aperture-core" />
                  <span className="nw-aperture-iris" />
                </span>
                {primaryAction.eyebrow}
              </p>
              <h2 className="nw-focus-title" data-testid="next-lesson">{primaryAction.title}</h2>
              <p className="nw-focus-desc">{primaryAction.detail}</p>
              <div className="nw-actions">
                <button
                  type="button"
                  className="nw-btn primary nw-focus-cta"
                  data-testid="dashboard-primary-cta"
                  onClick={primaryAction.run}
                >
                  <Play fill="currentColor" size={15} />
                  {primaryAction.cta}
                </button>
              </div>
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
              : zh ? `${dashboard.due_count + remediation.due_count} 项 = ${dashboard.due_count} 张到期闪卡 + ${remediation.due_count} 个待补救考点`
                : `${dashboard.due_count + remediation.due_count} reviews = ${dashboard.due_count} due cards + ${remediation.due_count} topics to revisit`}
          </p>
          <div className="nw-today-tracks">
          <section className="nw-sheet nw-capabilities nw-due-track" data-testid="today-due-track">
            <div className="nw-cap-head">
              <div className="nw-cap-title">
                <Layers size={17} />
                <strong>{zh ? '间隔复习' : 'Spaced review'}</strong>
              </div>
              <span className="nw-cap-count">{zh ? `${dashboard.due_count} 张到期` : `${dashboard.due_count} due`}</span>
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
              <span className="nw-cap-count">
                {zh ? `已独立掌握 ${verifiedConcepts.length} / ${orderedConcepts.length} 个考点`
                  : `${verifiedConcepts.length} / ${orderedConcepts.length} verified`}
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
            {orderedConcepts.length > 0 && <progress aria-label={zh ? '独立掌握进度' : 'Verified progress'}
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
                      onRefresh={() => onRefresh(budget)}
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
                      {...{lang, onSelectConcept, onResumeExam, onOpenMock, onRunLens}} />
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
