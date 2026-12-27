import type { TutorTurn } from './types';

export type LiveIntent = 'teach' | 'ask' | 'answer' | 'simplify' | 'example' | 'skip' | 'next' | 'retry' | 'reveal';

export function classroomTurns(turns: TutorTurn[], step: number) {
  // Show the most recent visit when a learner returns to a skipped check.
  let start = turns.length;
  while (start > 0 && turns[start - 1].step === step) start--;
  const current = turns.slice(start);
  const previous = turns.slice(0, start);
  if (current[0]?.meta.phase === 'handout' && current.some(t => t.meta.phase === 'teach')) {
    previous.push(current.shift()!);
  }
  return { previous, current };
}

// Paint only while text is queued. Bound the catch-up time even for providers
// that flush entire paragraphs, and never split a Unicode surrogate pair.
export function livePacer(paint: (s: string) => void, instant: boolean,
  frame = requestAnimationFrame, stop = cancelAnimationFrame) {
  let value = '';
  let queue: string[] = [];
  let handle: number | null = null;
  let last = 0;
  let finished: (() => void) | null = null;
  function advance(now: number) {
    handle = null;
    if (!instant && last && now - last < 28) {
      handle = frame(advance);
      return;
    }
    last = now;
    value += queue.splice(0, Math.max(2, Math.ceil(queue.length / 13))).join('');
    paint(value);
    if (queue.length) handle = frame(advance);
    else finished?.();
  }
  function clear() {
    if (handle !== null) stop(handle);
    handle = null;
    finished = null;
    queue = [];
  }
  return {
    push(chunk: string) {
      if (!chunk) return;
      if (instant) { value += chunk; paint(value); return; }
      queue.push(...Array.from(chunk));
      if (handle === null) handle = frame(advance);
    },
    finish(done: () => void) {
      if (handle === null) done();
      else finished = done;
    },
    clear,
  };
}

