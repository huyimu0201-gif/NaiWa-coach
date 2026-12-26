import type { GraphNodeData, GraphResponse, Lang, PriorityItem } from './types';

export const labels = {
  unstarted: ['未开始', 'New'], learning: ['学习中', 'Learning'], weak: ['薄弱', 'Weak'], mastered: ['已掌握', 'Mastered'],
};
export type StudyGraph = GraphResponse & { scope_id: string };
export type TraceSource = { page_id: number; quote: string; cite: string };
export type TraceStep = {
  id: number;
  formula: TraceSource | null;
  condition: TraceSource | null;
  core: TraceSource | null;
};
export type TraceQuestion = TraceSource & {
  concept_id: number;
  question_id: number;
  kind: 'paper' | 't0' | 'original' | 'added';
  missed: boolean;
  tag: string | null;
  score: number | null;
  number: string | null;
  points: number | null;
};
export type Trace = {
  scope_id: string;
  concept_id: number;
  steps: TraceStep[];
  omitted: number;
  related: boolean;
  questions: TraceQuestion[];
};
export type TracePlan = {
  onPlan: (queue: PriorityItem[]) => Promise<void>;
  openingPlan: boolean;
  archived: boolean;
};

// Prefer a real paper and the mistake on that exact item. Other misses must
// display their own stem so the learner can tell which question they belong to.
export function traceQuestions(questions: TraceQuestion[]) {
  const missed = questions.filter(q => q.missed);
  const papers = questions.filter(q => q.kind === 'paper');
  const finals = questions.filter(q => q.kind === 't0');
  const examples = papers.length ? papers : finals.length ? finals : questions;
  return { examples, missed };
}

export function defaultStep(steps: TraceStep[]) {
  return steps.find(s => s.formula && s.condition) ?? steps.find(s => s.formula)
    ?? steps.find(s => s.core || s.condition) ?? steps[0];
}

export function traceTopics(nodes: GraphNodeData[], term: string, onlyWeak: boolean) {
  const query = term.trim().toLowerCase();
  return nodes.filter(item => (!onlyWeak || item.status === 'weak') &&
    (!query || (item.title + ' ' + item.chapter).toLowerCase().includes(query)));
}

export function formulaMarkup(quote: string) {
  // Never alter the stored quote supplied to the original-page highlighter.
  return !quote.includes('$') && /^[\wΑ-ω +\-=(),./^{}*\\×÷≈≤≥∑√∫₀-₉²³]+$/u.test(quote)
    ? '$' + quote + '$' : quote;
}

const prompts: Record<string, [string, string]> = {
  forgot_formula: ['遮住原式，复述变量含义和成立条件。', 'Recall the formula, its variables and assumptions.'],
  wrong_method: ['先说清适用范围，再决定能否套用。', 'Check the assumptions before choosing a method.'],
  calc_error: ['写出每步单位，回代检查数量级。', 'Track units and check the order of magnitude.'],
  misread: ['重读题干，圈出不变量、范围和例外。', 'Mark what stays fixed, the limits and the exceptions.'],
  no_idea: ['从所求量倒推，写下第一条依据。', 'Start from the goal and identify one useful rule.'],
  guessed: ['遮住选项，先给出选择依据。', 'Cover the choices and give your reason first.'],
  too_slow: ['写出最短解法，再限时独立重做。', 'Outline the shortest method, then retry on a timer.'],
};

export function tracePrompt(tag: string | null, lang: Lang) {
  const key = tag === 'calculation' ? 'calc_error' : tag === 'omission' ? 'misread' : tag ?? '';
  return Object.hasOwn(prompts, key) ? prompts[key][lang === 'zh' ? 0 : 1]
    : lang === 'zh' ? '逐项对照条件，标出第一处偏差。' : 'Check the assumptions and locate the first mismatch.';
}
