import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, Award, ChevronDown, ChevronRight, ClipboardCheck, Flag, Flame, RotateCcw, Route, Sparkles } from 'lucide-react';
import { BADGE_ASSETS } from '@/lib/assets';
import { StudyProgressTrack } from '../StudyProgressTrack';
import { NumberFlow, NumberFlowGroup } from '@/components/ui/NumberFlow';
import { readSubmittedExams } from '@/lib/v5Helpers';
import { playSound } from '@/lib/prismSound';
import { percent } from '@/lib/today';
import type { CourseInfo, DashboardResponse, Lang } from '@/lib/types';

type Props = {
  dashboard: DashboardResponse;
  courses: CourseInfo[];
  streak?: number;
  lang: Lang;
  onSelectConcept: (conceptId: number) => void;
  onResumeStudy?: (kind: 'review' | 'practice' | 'tutor', targetId: number) => void;
  onResumeExam: (id: number) => void;
  onOpenMock: () => void;
  onRunLens: (lensId: string, opts?: { conceptId?: number | null; topic?: string }) => void;
};

export function StudyProgress({ dashboard, courses, streak, lang, onSelectConcept, onResumeStudy, onResumeExam, onOpenMock, onRunLens }: Props) {
  const zh = lang === 'zh';
  const { t0_mastery: t0, course, recommended, resume, red_count } = dashboard;
  const submitted = useMemo(() => readSubmittedExams(course), [course, resume]);
  const [cleared, setCleared] = useState(false);
  const latest = submitted[0];
  const badges = [
    [BADGE_ASSETS.t0_100, zh ? 'T0 原题全部通过间隔复测' : 'All T0 originals passed spaced retests', t0.total > 0 && t0.mastered >= t0.total && !t0.red_card],
    [BADGE_ASSETS.redcard_zero, zh ? '通过 T0 复测且无红牌' : 'T0 retests passed without red cards', t0.mastered > 0 && !t0.red_card],
    [BADGE_ASSETS.streak_7, zh ? '连续复习 7 天' : '7-day streak', (streak ?? 0) >= 7],
    [BADGE_ASSETS.mock_ace, zh ? '模考达到 85%' : 'Mock score ≥ 85%', submitted.some(x => x.score != null && x.total_points > 0 && x.score / x.total_points >= .85)],
    [BADGE_ASSETS.cybersec_guard, zh ? '开启信息安全课' : 'Opened a security course', courses.some(c => c.template === 'cybersec_ops')],
  ] as const;
  useEffect(() => {
    const key = 'naiwa.t0-red.' + course;
    try {
      const previous = Number(sessionStorage.getItem(key));
      sessionStorage.setItem(key, String(t0.red_card));
      const justCleared = t0.total > 0 && t0.red_card === 0 && previous > 0 && t0.mastered > 0;
      setCleared(justCleared);
      if (justCleared) playSound('crystal');
    } catch { /* Progress remains usable without session storage. */ }
  }, [course, t0.total, t0.red_card, t0.mastered]);
  return <>
    <section className="nw-sheet nw-progress" data-testid="study-progress">
      <h2 className="nw-section-title">{zh ? '复习记录' : 'Review history'}</h2>
      {!!streak && (
        <p className="nw-streak" aria-label={zh ? `连续复习 ${streak} 天` : `${streak}-day review streak`}>
          <Flame />
          {zh ? <>连续复习 <NumberFlow value={streak} /> 天</> : <><NumberFlow value={streak} />-day review streak</>}
        </p>
      )}
      {!!t0.total && !!(t0.green || t0.red_card || t0.mastered) && <>
        <div className="nw-t0">
          <p>{t0.cram_24h_mode ? (zh ? 'T0 首次闭卷通过' : 'T0 passed once') : (zh ? 'T0 间隔复测通过' : 'T0 spaced retests passed')}
            <strong><NumberFlowGroup><NumberFlow value={t0.green} /> / <NumberFlow value={t0.total} /></NumberFlowGroup></strong></p>
          <StudyProgressTrack max={t0.total} value={t0.green} label={zh ? 'T0 完成比例' : 'T0 progress'} />
          <p>
            {t0.pass_rate != null && t0.pass_rate >= 0.005
              ? <NumberFlow value={Math.round(t0.pass_rate * 100)} suffix="%" />
              : percent(t0.pass_rate)}
            <span className={t0.red_card ? 'red' : ''}><Flag />{zh ? 'T0 红牌 ' : 'Red cards '}<NumberFlow value={t0.red_card} /></span>
          </p>
        </div>
        {cleared && <p className="nw-milestone nw-swap-in" role="status"><span className="nw-coach-avatar" data-pose="cheer" aria-hidden="true" />
          {zh ? '本课 T0 红牌清零' : 'T0 red cards cleared'}</p>}
        <details className="nw-details">
          <summary>{zh ? '真题复测' : 'Retests'}<ChevronDown /></summary>
          <div className="nw-density-text">
            <p>{zh ? '清除红牌需要连续两次独立闭卷答对，两次至少间隔 4 个实际小时。提示、开卷、窥答或不确定都会中断连续记录。'
              : 'Clear a red card with two unaided, correct closed-book attempts at least four hours apart. Hints, notes, peeking or uncertainty break the run.'}</p>
            {t0.recommendations.map(r => <p key={r.qid}>#{r.qid} · {zh ? '连续正确 ' : 'Clean '}{r.consecutive_clean} · {zh ? '间隔通过 ' : 'Spaced '}{r.spaced_passes}
              {r.retest_at && (zh ? ' · 可复测 ' : ' · Retest ') + new Date(r.retest_at).toLocaleString(zh ? 'zh-CN' : 'en', {
                timeZone: t0.timezone, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
              })}</p>)}
          </div>
        </details>
      </>}
      {red_count > 0 && <p className="nw-caption">{zh ? '到期卡片中有 ' + red_count + ' 张红牌。' : red_count + ' due cards are marked red.'}</p>}
      {recommended && <div className="nw-weak">
        <h3><Route />{zh ? '先补这个薄弱点' : 'Review this weak link'}</h3>
        <button onClick={() => onSelectConcept(recommended.concept_id)}>{recommended.title}<ArrowRight /></button>
        <p className="nw-caption">{zh ? '关联 ' + recommended.affected + ' 个考点' : recommended.affected + ' linked concepts'}
          {!!recommended.t0_red && (zh ? ' · T0 红牌 ' : ' · T0 red ') + recommended.t0_red}
          {!!recommended.fsrs_lapses && (zh ? ' · 遗忘 ' : ' · Lapses ') + recommended.fsrs_lapses}</p>
        <button className="nw-link" onClick={() => onRunLens('explain_twice', { conceptId: recommended.concept_id, topic: recommended.title })}>
          {zh ? '换个角度讲解' : 'Explain another way'}</button>
      </div>}
      {resume && onResumeStudy && (
        <button type="button" className="nw-review-link" onClick={() => onResumeStudy(resume.kind, resume.target_id)}>
          <RotateCcw />
          <span>{zh ? '回到上次学习位置' : 'Return to last study session'}</span>
          <ChevronRight />
        </button>
      )}
      {!dashboard.active_exam && <button className="nw-review-link" onClick={() => latest ? onResumeExam(latest.exam_id) : onOpenMock()}>
        <ClipboardCheck /><span>{latest ? (zh ? '最近一次模考' : 'Latest exam') : (zh ? '安排模拟考试' : 'Take a mock exam')}</span>
        {latest && <b>{latest.score ?? '—'} / {latest.total_points}</b>}<ChevronRight />
      </button>}
      <details className="nw-details">
        <summary><Sparkles />{zh ? '更多学习建议' : 'Study suggestions'}<ChevronDown /></summary>
        <div className="nw-density-text">
          <button className="nw-link" data-testid="dashboard-premortem-btn" onClick={() => onRunLens('premortem')}>{zh ? '预演可能的失分点' : 'Anticipate likely mistakes'}<ArrowRight /></button>
          <button className="nw-link" data-testid="dashboard-zpd-btn" onClick={() => onRunLens('zpd_daily')}>{zh ? '找一题稍有挑战的练习' : 'Find a stretch exercise'}<ArrowRight /></button>
          {dashboard.weak_points.slice(0, 3).map((w, i) => w.concept_id && w.title
            ? <button key={i} className="nw-link" onClick={() => onSelectConcept(w.concept_id!)}>{w.title} · {w.count}</button> : null)}
        </div>
      </details>
      <details className="nw-details">
        <summary><Award />{zh ? '里程碑' : 'Milestones'} · {badges.filter(b => b[2]).length} / {badges.length}<ChevronDown /></summary>
        <div className="nw-badges" data-testid="achievements-strip">
          {badges.map(([image, title, unlocked]) => <p key={image}>
            <img loading="lazy" src={image} alt="" data-achieved={unlocked} width="34" height="34" />
            {title}<span>{unlocked ? (zh ? '达成' : 'Met') : (zh ? '进行中' : 'In progress')}</span>
          </p>)}
        </div>
      </details>
    </section>
  </>;
}
