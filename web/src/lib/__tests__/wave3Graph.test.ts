import { expect, test } from 'bun:test';
import { defaultStep, formulaMarkup, tracePrompt, traceQuestions, traceTopics } from '../graphTrace';
import type { TraceQuestion, TraceStep } from '../graphTrace';
import type { GraphNodeData } from '../types';

function question(kind: TraceQuestion['kind'], id: number, missed = false): TraceQuestion {
  return {
    kind, question_id: id, concept_id: 4, page_id: id, cite: '(demo p.3)', quote: 'Test',
    tag: null, score: null, points: null, number: null, missed,
  };
}

test('keep paper and mistake identities, never relabel a generated task as an original', () => {
  const practice = question('added', 1, true);
  const final = question('t0', 2);
  const paper = question('paper', 3, true);
  const { examples, missed } = traceQuestions([practice, final, paper]);
  expect(examples).toEqual([paper]);
  expect(missed).toEqual([practice, paper]);
  expect(examples[0]).toBe(missed[1]);
  expect(traceQuestions([practice, final]).examples).toEqual([final]);
  expect(traceQuestions([practice]).examples[0].kind).toBe('added');
  expect(traceQuestions([])).toEqual({ examples: [], missed: [] });
});

test('prefer the paired source, allow missing conditions without inventing them', () => {
  const formula = { page_id: 4, cite: '(a p.4)', quote: 'S = ab' };
  const condition = { ...formula, quote: 'For a rectangle' };
  const empty: TraceStep = { id: 1, formula: null, condition: null, core: null };
  const rule = { ...empty, id: 2, formula };
  const paired = { ...rule, id: 3, condition };
  expect(defaultStep([empty, rule, paired])).toBe(paired);
  expect(defaultStep([empty, rule])).toBe(rule);
  expect(defaultStep([empty])).toBe(empty);
});

test('chapter and topic filters preserve stable identities and honest weak states', () => {
  const topics = [
    { id: 1, title: 'Ratio', chapter: 'Math', status: 'weak' },
    { id: 2, title: '比例', chapter: 'Math', status: 'unstarted' },
  ] as GraphNodeData[];
  expect(traceTopics(topics, ' math ', false)).toEqual(topics);
  expect(traceTopics(topics, 'RATIO', false)).toEqual(topics.slice(0, 1));
  expect(traceTopics(topics, '比例', true)).toEqual([]);
});

test('format bare equations without treating source prose as TeX', () => {
  expect(formulaMarkup('S = a × b')).toBe('$S = a × b$');
  expect(formulaMarkup('$x^2=y$')).toBe('$x^2=y$');
  expect(formulaMarkup('若 F=ma')).toBe('若 F=ma');
  expect(formulaMarkup('v_0^2-v^2=2ax')).toBe('$v_0^2-v^2=2ax$');
});

test('prompts are local, multilingual and safe with old mistake tags', () => {
  expect(tracePrompt('calculation', 'zh')).toEqual(tracePrompt('calc_error', 'zh'));
  expect(tracePrompt('forgot_formula', 'en')).toContain('formula');
  expect(tracePrompt('misread', 'zh')).toContain('范围');
  expect(tracePrompt('__proto__', 'zh')).toBe(tracePrompt(null, 'zh'));
});
