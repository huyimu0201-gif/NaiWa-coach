import { useState } from 'react';
import { ArrowLeft, ChevronDown, RefreshCw, Sparkles } from 'lucide-react';
import { apiPost } from '@/lib/api';
import { intakeChanges } from '@/lib/liveClass';
import type { CourseStudyMode, Lang, MasteryLevel, MistakeTag, StudyIntake, TutorResponse } from '@/lib/types';
import { toast } from './ui/sonner';

export function StudyModeSwitch({ lang, mode, onSave, disabled }: {
  lang: Lang; mode: CourseStudyMode; disabled?: boolean; onSave: (value: CourseStudyMode) => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const labels = lang === 'zh' ? { cram: '期末冲刺', deep: '常态精学' } : { cram: 'Finals cram', deep: 'Deep study' };
  async function change(next: CourseStudyMode) {
    if (saving || mode === next) return;
    setSaving(true);
    try { await onSave(next); }
    catch (err) { toast.error(err instanceof Error ? err.message : String(err)); }
    finally { setSaving(false); }
  }
  const other = mode === 'cram' ? 'deep' : 'cram';
  return <div className="nw-study-mode" data-testid="study-mode" role="group"
    aria-label={lang === 'zh' ? '学习模式' : 'Study mode'} aria-busy={saving}>
    {(['cram', 'deep'] as const).map(value =>
      <button type="button" key={value} disabled={disabled || saving} aria-pressed={mode === value}
        onClick={() => void change(value)}>{labels[value]}</button>)}
    <button type="button" className="nw-study-mode-compact" disabled={disabled || saving}
      title={labels[other]} aria-label={(lang === 'zh' ? '切换到' : 'Switch to ') + labels[other]}
      onClick={() => void change(other)}>{lang === 'zh' ? labels[mode].slice(2) : mode === 'cram' ? 'Cram' : 'Deep'}</button>
  </div>;
}

export function StudyIntakeEditor({ lang, saved, busy, canRepace, onSave }: {
  lang: Lang; saved?: StudyIntake; busy: boolean; canRepace: boolean;
  onSave: (patch: Partial<StudyIntake>, repace: boolean) => Promise<void>;
}) {
  const zh = lang === 'zh';
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(false);
  const summary = [
    saved?.exam,
    saved?.remaining_hours != null && (zh ? `还可学 ${saved.remaining_hours} 小时` : `${saved.remaining_hours} h left`),
    saved?.goal,
  ].filter(Boolean).join(' · ');
  return <details className="study-details tb-intake" data-testid="live-intake" data-keep-desktop={expanded || undefined}
    onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary><ChevronDown size={15} />
      <strong>{zh ? '调整学习计划' : 'Adjust study plan'}</strong>
      <span>{summary || (zh ? '考试日期、可用时间、基础和目标' : 'Exam, time, starting point and goal')}</span>
    </summary>
    <form autoComplete="off" onSubmit={async event => {
      event.preventDefault();
      if (busy) return;
      const form = event.currentTarget;
      const repace = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'repace';
      setError('');
      try {
        await onSave(intakeChanges(new FormData(form), saved), repace);
        form.closest('details')?.removeAttribute('open');
      } catch {
        setError(zh ? '未能保存。请检查日期和剩余时间后重试。' : 'Could not save. Check the date and time, then retry.');
      }
    }}>
      <fieldset disabled={busy}>
        <label>{zh ? '考试日期' : 'Exam date'}
          <input type="date" name="exam" defaultValue={saved?.exam ?? ''} />
        </label>
        <label>{zh ? '剩余可用小时' : 'Study hours left'}
          <input type="number" name="remaining_hours" min="0" step="any" inputMode="decimal"
            placeholder={zh ? '例如 1.5' : 'e.g. 1.5'} defaultValue={saved?.remaining_hours ?? ''} />
        </label>
        <label>{zh ? '当前基础' : 'Starting point'}
          <input type="text" name="baseline" defaultValue={saved?.baseline}
            placeholder={zh ? '例如 听过课，还不会做题' : 'e.g. I know the terms but struggle to apply them'} />
        </label>
        <label>{zh ? '目标' : 'Goal'}
          <input type="text" name="goal" defaultValue={saved?.goal}
            placeholder={zh ? '例如 及格、冲 90 分或理解原理' : 'e.g. pass, score 90 or explain the theory'} />
        </label>
        <label>{zh ? '想优先解决什么（可选）' : 'What needs attention first? (optional)'}
          <textarea name="focus" rows={2} defaultValue={saved?.focus}
            placeholder={zh ? '例如 先帮我判断大题该用哪条公式' : 'e.g. Help me pick the right formula first'} />
        </label>
      </fieldset>
      <small>{zh ? '只对这门课生效。保存到本机后，下次使用 AI 时会带上这份计划。'
        : 'Saved locally for this course. Your next AI lesson will include these preferences.'}</small>
      {error && <small role="alert">{error}</small>}
      <div className="study-row">
        <button type="submit" className="study-secondary" disabled={busy} data-testid="intake-save">
          {zh ? '保存计划' : 'Save plan'}</button>
        {canRepace && <button type="submit" value="repace" className="study-primary" disabled={busy} data-testid="intake-repace">
          <Sparkles size={14} />{zh ? '保存并让 AI 调整讲解' : 'Save and adapt with AI'}</button>}
      </div>
    </form>
  </details>;
}

// Keep the original scale on the wire so old self-ratings remain readable.
export const selfRatings = [
  { level: 0, zh: '不会或做错', en: 'Stuck or wrong' },
  { level: 2, zh: '蒙对或不确定', en: 'Guessed or unsure' },
  { level: 4, zh: '基本掌握', en: 'Mostly confident' },
  { level: 5, zh: '能独立讲清', en: 'Can explain it' },
] as const;
const tags = [
  ['misread', '审题漏条件', 'Missed condition'], ['wrong_method', '概念混淆', 'Mixed concepts'],
  ['forgot_formula', '公式/条文记错', 'Forgot rule'], ['no_idea', '不会起手', 'Could not start'],
] as const;
const practiceNext: Partial<Record<MistakeTag, string>> = {
  misread: 'Underline each condition and check it against your next step.',
  wrong_method: 'Compare the two rules and name the condition that separates them.',
  forgot_formula: 'Recall the rule and when it applies, then check it against the source.',
  no_idea: 'Write the goal and one known fact. Try only the first step.',
  guessed: 'Explain why the other options fail before the next check.',
};

type Feedback = NonNullable<NonNullable<TutorResponse['live']>['feedback']>;

export function StudyFeedback({ course, conceptId, lang, saved, onChange }: {
  course: string; conceptId: number; lang: Lang;
  saved?: Feedback | null; onChange?: (feedback: Feedback) => void;
}) {
  const zh = lang === 'zh';
  const [tag, setTag] = useState<MistakeTag | ''>('');
  const [feedback, setFeedback] = useState(saved);
  const level = feedback?.mastery_level;
  const selected = level === 1 ? 0 : level === 3 ? 2 : level;
  const next = zh ? feedback?.remediation : feedback?.mistake_tag && practiceNext[feedback.mistake_tag];
  const [busy, setBusy] = useState(false);
  async function rate(mastery_level: MasteryLevel) {
    if (busy) return;
    setBusy(true);
    try {
      const result = await apiPost<Feedback>('study_feedback', { course, concept_id: conceptId, mastery_level,
        mistake_tag: tag || null });
      setFeedback(result);
      setTag('');
      onChange?.(result);
    } catch (err) { toast.error(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  return <section className="tb-self-rate" data-testid="study-feedback">
    <div className="study-between">
      <strong>{zh ? '本节自评' : 'Self-assessment'}</strong>
      <select aria-label={zh ? '错因' : 'Error type'} value={tag} disabled={busy}
        onChange={e => setTag(e.target.value as MistakeTag | '')}>
        <option value="">{zh ? '可先选错因' : 'Optional error type'}</option>
        {tags.map(([key, cn, en]) => <option key={key} value={key}>{zh ? cn : en}</option>)}
      </select>
    </div>
    <div className="tb-ratings" role="group" aria-label={zh ? '本节自评' : 'Self-assessment'}>
      {selfRatings.map(row => <button type="button" className="study-secondary" key={row.level}
        disabled={busy} aria-pressed={row.level === selected} onClick={() => void rate(row.level)}>
        {row[lang]}</button>)}
    </div>
    <small role="status">{level != null && (zh ? '已保存。' : 'Saved. ')}
      {zh ? '自评不改变独立闭卷核验结果。' : 'Self-assessment never changes verified mastery.'}
    </small>
    {next && <p className="study-caption" data-testid="study-remediation">{next}</p>}
  </section>;
}

export function CheckNavigation({ lang, busy, exit, next, bank }: {
  lang: Lang; busy: boolean; exit: () => void; next?: () => void; bank?: () => void;
}) {
  const zh = lang === 'zh';
  return <div className="study-row tb-check-nav">
    <button type="button" className="study-secondary" data-testid="live-exit" aria-keyshortcuts="Escape" onClick={exit}>
      <ArrowLeft size={15} />{zh ? '返回讲义 / 退出抽查' : 'Back to lesson'}</button>
    {next && <button type="button" className="study-quiet" data-testid="live-regenerate" disabled={busy} onClick={next}>
      <RefreshCw size={14} />{zh ? '换一道题' : 'New question'}</button>}
    {bank && <button type="button" className="study-quiet" data-testid="live-bank" disabled={busy}
      onClick={bank}>{zh ? '抽题库原题' : 'From question bank'}</button>}
  </div>;
}

export function CheckHelp({ lang, busy, tier, revealed, canReveal, run }: {
  lang: Lang; busy: boolean; tier: number; revealed: boolean; canReveal: boolean;
  run: (action: 'hint' | 'reveal', tag?: 'no_idea' | 'forgot_formula') => void;
}) {
  if (revealed) return null;
  const zh = lang === 'zh';
  return <>
    {tier < 2 && <>
      <button type="button" className="study-secondary" disabled={busy} data-testid="live-hint" onClick={() => run('hint')}>
        {zh ? '给我提示' : 'Give me a hint'} · {tier + 1}/2</button>
      <button type="button" className="study-quiet" disabled={busy} data-testid="live-no-idea" onClick={() => run('hint', 'no_idea')}>
        {zh ? '不知从哪开始' : 'Help me start'}</button>
      <button type="button" className="study-quiet" disabled={busy} data-testid="live-forgot-formula" onClick={() => run('hint', 'forgot_formula')}>
        {zh ? '忘了公式或规则' : 'Remind me of the rule'}</button>
    </>}
    {canReveal && <button type="button" className="study-secondary" disabled={busy} data-testid="live-reveal" onClick={() => run('reveal')}>
      {zh ? '查看参考答案与解析' : 'View answer & explanation'}</button>}
  </>;
}
