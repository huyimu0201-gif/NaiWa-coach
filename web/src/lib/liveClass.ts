import type { StudyIntake, TutorResponse, TutorTurn } from './types';

export type LiveIntent = 'teach' | 'ask' | 'answer' | 'simplify' | 'example' | 'skip' | 'next' | 'retry' | 'reveal'
  | 'hint' | 'understood' | 'recall_answer' | 'recall_skip' | 'defer_open' | 'generate' | 'bank' | 'expand' | 'replay';

// Patch only the fields the learner changed. In particular, don't overwrite a
// date changed in course settings while this lesson was open in another tab.
export function intakeChanges(form: FormData, saved?: StudyIntake) {
  const field = (name: keyof StudyIntake) => String(form.get(name) ?? '').trim();
  const changes: Partial<StudyIntake> = {};
  const hours = field('remaining_hours') ? Number(field('remaining_hours')) : null;
  if (hours !== null && (!Number.isFinite(hours) || hours < 0)) throw new RangeError('Invalid study time');
  if (hours !== (saved?.remaining_hours ?? null)) changes.remaining_hours = hours;
  const exam = field('exam') || null;
  if (exam !== (saved?.exam ?? null)) changes.exam = exam;
  for (const key of ['baseline', 'goal', 'focus'] as const) {
    if (field(key) !== (saved?.[key] ?? '')) changes[key] = field(key);
  }
  return changes;
}

function isDiscussion(t: TutorTurn) {
  return t.meta.followup || (t.kind === 'followup' && !['skip', 'recall', 'understood'].includes(t.meta.phase ?? ''));
}

export function classroomTurns(turns: TutorTurn[], step: number, checkId?: string) {
  // Show the most recent visit when a learner returns to a skipped check.
  let start = turns.length;
  while (start > 0 && turns[start - 1].step === step &&
      (!checkId || turns[start - 1].meta.check_id === checkId)) {
    start--;
    if (turns[start].meta.phase === 'before_teach') break;
  }
  const visible = (t: TutorTurn) => !checkId || (t.content && t.meta.phase !== 'retired');
  const current = turns.slice(start).filter(visible);
  const previous = turns.slice(0, start).filter(t => visible(t) && (!checkId || t.kind === 'teach' || isDiscussion(t)));
  if (current[0]?.meta.phase === 'handout' && current.some(t => t.meta.phase === 'teach')) {
    previous.push(current.shift()!);
  }
  return { previous, current };
}

export function liveTurnGroups(turns: TutorTurn[], step: number, checkId: string) {
  const { previous, current } = classroomTurns(turns, step, checkId);
  // Solution/hint panels must stay adjacent to the matching problem, even
  // after a follow-up. An answer isn't an inline discussion question.
  const teaching = current.filter(t => t.kind === 'teach');
  const feedback = current.filter(t => t.kind === 'hint' || t.kind === 'reveal').at(-1);
  const revealed = current.some(t => t.meta.phase === 'solution');
  const discussion = current.filter(isDiscussion);
  return { previous, teaching, feedback, discussion, revealed };
}

/** Preserve uncommitted text if an error, a cancel or a replacement envelope
 * arrived after streaming. Don't duplicate text already kept in the lesson. */
export function unsavedStream(text: string, result?: TutorResponse) {
  if (!text.trim() || result?.raw_output?.includes(text.trim())) return '';
  return result?.turns?.some(turn => turn.role === 'assistant' && turn.content.includes(text.trim())) ? '' : text;
}

// Coalesce deltas for one frame at most. An EOF or transport error can arrive
// before the next paint (even in a hidden tab), so retain the entire stream.
export function livePacer(paint: (s: string) => void, instant: boolean,
  frame = requestAnimationFrame, stop = cancelAnimationFrame) {
  let value = '';
  let handle: number | null = null;
  function flush() {
    handle = null;
    paint(value);
  }
  function clear() {
    if (handle !== null) stop(handle);
    handle = null;
    value = '';
  }
  return {
    push(chunk: string, replace = false, immediate = false) {
      if (!chunk && !replace) return;
      value = replace ? chunk : value + chunk;
      if (instant || immediate) {
        if (handle !== null) stop(handle);
        flush();
      } else if (handle === null) handle = frame(flush);
    },
    text: () => value,
    finish(done: () => void) {
      if (handle !== null) { stop(handle); flush(); }
      done();
    },
    clear,
  };
}

