import { useState, type FormEvent } from 'react';
import { ArrowRight, BookOpen, CalendarDays, Check, ListChecks, Target } from 'lucide-react';
import { apiPost } from '@/lib/api';
import { NumberFlow } from '@/components/ui/NumberFlow';
import type { StartStudy, StudyGoal } from '@/lib/materialSelection';
import type { Lang } from '@/lib/types';
import '@/styles/student-start.css';

const deadlines = [
  [1, '明天', 'Tomorrow'], [3, '3 天内', 'In 3 days'], [7, '一周内', 'In a week'], [0, '自定义', 'Pick a date'],
] as const;
const goals = [
  ['pass', Target, '抓重点及格', 'Focus on essentials', '优先补高频错题与核心必考考点', 'Prioritizes missed items and highest-weight essentials'],
  ['master', BookOpen, '系统高分', 'Study in depth', '先清紧急复习，再按目录顺序逐节稳步推进', 'Clears urgent reviews, then follows your chapter sequence'],
  ['practice', ListChecks, '直接刷题', 'Start practicing', '先核对本课可用题库，立即切入练题（无题时先读讲义）', 'Checks available questions first and jumps straight into drills'],
] as const;

/** Persisted goal text consumed by backend `study_batch` ordering (#61). */
export const STUDY_GOAL_TEXT: Record<StudyGoal, string> = {
  pass: '抓重点及格',
  master: '系统高分',
  practice: '直接刷题',
};

// Use the student's local calendar day, including around midnight and DST.
export function localExamDate(after: number, now = new Date()) {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + after);
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}

export function StudyGoals({ course, lang, onStart, onRefresh }: {
  course: string;
  lang: Lang;
  onStart: StartStudy;
  onRefresh?: () => void;
}) {
  const zh = lang === 'zh';
  const [deadline, setDeadline] = useState<number | null>(null);
  const [exam, setExam] = useState('');
  const [goal, setGoal] = useState<StudyGoal | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  const selectedGoal = goals.find(([key]) => key === goal);
  const daysRemaining = (() => {
    if (!exam) return null;
    const [y, m, d] = exam.split('-').map(Number);
    if (!y || !m || !d) return null;
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const target = new Date(y, m - 1, d);
    return Math.round((target.getTime() - today.getTime()) / 86400000);
  })();

  async function start(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    if (exam || goal) {
      setFailed(false);
      setSaving(true);
      try {
        await apiPost('setup', {
          course,
          ...(exam ? { exam_date: exam } : {}),
          ...(goal ? { goal: STUDY_GOAL_TEXT[goal] } : {}),
        });
      } catch {
        setFailed(true);
        setSaving(false);
        return;
      }
      onRefresh?.();
    }
    onStart(course, goal);
  }
  return (
    <form className="nw-form-card nw-study-goals" data-testid="study-goals" onSubmit={start}>
      <h3><Check aria-hidden size={18} /><bdi>{course}</bdi>{zh ? '已导入' : 'is ready'}</h3>
      <fieldset disabled={saving}>
        <legend>{zh ? '什么时候考试？' : 'When is your exam?'}</legend>
        <div className="nw-goal-dates">
          {deadlines.map(([days, cn, en]) => (
            <button key={days} type="button" className="nw-btn" aria-pressed={deadline === days}
              data-testid={'study-exam-' + (days || 'custom')} onClick={() => {
                const next = deadline === days ? null : days;
                setDeadline(next);
                setExam(next ? localExamDate(next) : '');
                setFailed(false);
              }}>{zh ? cn : en}</button>
          ))}
        </div>
        {deadline === 0 && <input required type="date" aria-label={zh ? '考试日期' : 'Exam date'}
          className="nw-form-input" value={exam} min={localExamDate(0)} max="9999-12-31" autoFocus
          onChange={e => { setExam(e.target.value); setFailed(false); }} />}
        {exam && <p className="nw-form-help" role="status"><CalendarDays size={15} aria-hidden />
          {zh ? (
            <>
              按 {exam} 安排复习
              {daysRemaining !== null && daysRemaining >= 0 && (
                <> · 距考试 <NumberFlow value={daysRemaining} /> 天</>
              )}
            </>
          ) : (
            <>
              Plan reviews for {exam}
              {daysRemaining !== null && daysRemaining >= 0 && (
                <> · <NumberFlow value={daysRemaining} suffix="d" /> left</>
              )}
            </>
          )}
        </p>}
      </fieldset>
      <fieldset disabled={saving}>
        <legend>{zh ? '复习目标' : 'Study goal'}</legend>
        <div className="nw-goal-choice">
          {goals.map(([key, Icon, cn, en]) => (
            <button key={key} type="button" className="nw-btn" data-testid={'study-goal-' + key}
              aria-pressed={goal === key} onClick={() => setGoal(goal === key ? null : key)}>
              <Icon aria-hidden />{zh ? cn : en}
            </button>
          ))}
        </div>
        {selectedGoal && (
          <p className="nw-form-help" role="status" data-testid="study-goal-preview">
            {zh ? selectedGoal[4] : selectedGoal[5]}
          </p>
        )}
      </fieldset>
      {failed && <p role="alert" className="nw-form-note danger">
        {zh ? '没有保存考期或目标。可以重试，或先看课，稍后在「今天」里设置。' : 'Could not save date or goal. Retry or open the lesson and set it in Today later.'}
      </p>}
      <div className="nw-goal-actions">
        <button type="button" className="nw-btn quiet" data-testid="study-skip" disabled={saving}
          onClick={() => onStart(course, null)}>{zh ? '跳过，直接开看' : 'Skip and read now'}</button>
        <button type="submit" className="nw-btn primary" data-testid="study-start" disabled={saving}>
          {goal === 'practice' ? (zh ? '开始刷题' : 'Start practice') : (zh ? '开始学习' : 'Start studying')}<ArrowRight />
        </button>
      </div>
    </form>
  );
}
