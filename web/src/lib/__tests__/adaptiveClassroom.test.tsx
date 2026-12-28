import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { LiveClassroom } from '../../components/LiveClassroom';
import { liveTurnGroups } from '../liveClass';
import { choiceRows } from '../studyFlow';
import type { TutorResponse, TutorTurn } from '../types';
import { createStore } from '../workspaceStore';

const turn = (id: number, check: string, kind: TutorTurn['kind'], phase: string, step = 1) => ({
  id, step, kind, session_id: 1, role: kind === 'student_reply' ? 'user' : 'assistant',
  content: 'turn-' + id, created_at: '', meta: { check_id: check, phase },
} as TutorTurn);

it('isolates a replaced question on the same step, and hides obsolete solutions on a revisit', () => {
  const turns = [
    turn(1, 'old', 'teach', 'handout'), turn(2, 'old', 'hint', 'hint'), turn(3, 'old', 'reveal', 'solution'),
    turn(4, 'new', 'teach', 'teach'), turn(5, 'new', 'student_reply', 'answer'), turn(6, 'new', 'hint', 'hint'),
    turn(7, 'new', 'followup', 'example'),
  ];
  const grouped = liveTurnGroups(turns, 1, 'new');
  expect(grouped.teaching).toEqual([turns[3]]);
  expect(grouped.feedback).toEqual(turns[5]);
  expect(grouped.discussion).toEqual([turns[6]]);
  expect(grouped.previous).toEqual([turns[0]]);
  expect(liveTurnGroups([...turns, turn(8, 'other', 'teach', 'teach', 2)], 2, 'other').feedback).toBeUndefined();
  expect(liveTurnGroups([...turns, turn(9, 'new', 'followup', 'before_teach'), turn(10, 'new', 'teach', 'teach')], 1, 'new').feedback).toBeUndefined();
});

it('keeps multi-turn questions, examples and the lecture accessible after drawing another check', () => {
  const turns = [
    turn(1, 'old', 'teach', 'teach'), turn(2, 'old', 'student_reply', 'ask'),
    turn(3, 'old', 'followup', 'ask'), turn(4, 'old', 'followup', 'example'),
    turn(5, 'old', 'student_reply', 'ask'), turn(6, 'old', 'followup', 'ask'),
    turn(7, 'old', 'student_reply', 'answer'), turn(8, 'old', 'hint', 'hint'),
  ];
  turns[1].meta.followup = turns[4].meta.followup = true;
  expect(liveTurnGroups(turns, 1, 'old').discussion).toEqual(turns.slice(1, 6));
  const next = liveTurnGroups([...turns, turn(9, 'new', 'teach', 'handout')], 1, 'new');
  expect(next.previous).toEqual(turns.slice(0, 6));
  expect(next.feedback).toBeUndefined();
});

function render(overrides: Partial<NonNullable<TutorResponse['live']>> = {}, result: Partial<TutorResponse> = {}) {
  const tutor = {
    session: { id: 1, course: 'Lab', concept_id: 2, current_step: 1, hint_tier: 0, status: 'active' },
    turns: [turn(1, 'current', 'teach', 'handout')],
    live: {
      phase: 'check', sections: ['Intro'], sources: [], skipped: [], depth: 'standard',
      check: { check_id: 'current', stem: '', options: '', cite: '', page_id: 1, kind: 'reading' },
      ...overrides,
    },
    ...result,
  } as TutorResponse;
  return renderToStaticMarkup(<LiveClassroom tutor={tutor} mode="strict" settings={null} lang="en" pages={[]}
    draft={createStore('')} onResult={() => {}} onOpenPage={() => {}} onSettings={() => {}} />);
}

it('offers an honest reading action when the source cannot support a check', () => {
  const html = render();
  expect(html).toContain('Offline handout');
  expect(html).toContain('live-intake');
  expect(html).toContain('Mark section understood');
  expect(html).toContain('Connect an AI teacher');
  expect(html).not.toContain('live-open-check');
  expect(html).not.toContain('____');
});

it('shows a safe raw output beside the original lesson after a malformed check', () => {
  const html = render({ study_mode: 'cram' }, { error_code: 'schema_parse', raw_output: '<img src="x" />' });
  expect(html).toContain('connection-recovery');
  expect(html).toContain('live-raw');
  expect(html).toContain('&lt;img src=&quot;x&quot; /&gt;');
  expect(html).not.toContain('<img src="x"');
  expect(html).toContain('turn-1');
  expect(html).toContain('live-ask');
});

it('shows only a single rapid recall before the lecture, with a skip route', () => {
  const html = render({ recall: { id: 2, tag: 'condition', label: '', cue: 'hidden cue',
    stem: 'Which stage?', options: 'A. Detection\nB. Containment' } });
  expect(html).toContain('Quick Mistake Recall');
  expect(html).toContain('I remember, start teaching');
  expect(html).toContain('Detection');
  expect(html).toContain('Containment');
  expect(html).not.toContain('hidden cue');
  expect(html).not.toContain('turn-1');
  expect(html).not.toContain('live-transcript');
  expect(html).not.toContain('live-open-check');
  expect(html).not.toContain('live-understood');
});

it('maps stored MCQ and true/false options to clickable stable letters', () => {
  expect(choiceRows('A. 准备\nB. 检测\nC. 遏制\nD. 根除').map(r => r.letter)).toEqual(['A', 'B', 'C', 'D']);
  expect(choiceRows('A. True\nB. False').map(r => r.text)).toEqual(['True', 'False']);
});
