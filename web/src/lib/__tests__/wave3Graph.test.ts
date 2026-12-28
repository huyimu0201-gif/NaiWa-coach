import { expect, test } from 'bun:test';
import { defaultStep, formulaMarkup, tracePrompt, traceQuestions, traceTopics } from '../graphTrace';
import type { TraceQuestion, TraceStep } from '../graphTrace';
import type { GraphNodeData, GraphResponse } from '../types';
import {
  buildFocusedSubgraph,
  buildMindMapTree,
  defaultExpandedChapters,
  pickDefaultFocusId,
} from '../../components/PrerequisiteMap';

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

function makeGraph(count: number): GraphResponse {
  const nodes: GraphNodeData[] = Array.from({ length: count }, (_, idx) => {
    const id = idx + 1;
    const ch = `第 ${Math.floor(idx / 7) + 1} 章`;
    return {
      id,
      chapter: ch,
      title: `考点 ${id}`,
      stars: (id % 3) + 1,
      mastery_level: id % 5,
      tutor_step: 0,
      tutor_completed: id % 4 === 0,
      fsrs_due_count: id === 10 ? 2 : 0,
      status: id === 10 ? 'weak' : id % 4 === 0 ? 'mastered' : id % 3 === 0 ? 'learning' : 'unstarted',
    };
  });
  const edges = [
    { source: 1, target: 10 },
    { source: 2, target: 10 },
    { source: 10, target: 11 },
    { source: 10, target: 12 },
    { source: 11, target: 20 },
  ];
  return { nodes, edges, mermaid: 'flowchart TD\nn1["考点 1"]', markmap_md: '# 课程' };
}

test('focused prerequisite graph defaults to active weak node and 1-hop neighborhood on 53-node courses', () => {
  const graph = makeGraph(53);
  const defaultFocus = pickDefaultFocusId(graph);
  expect(defaultFocus).toBe(10);
  expect(pickDefaultFocusId(graph, 20)).toBe(20);

  const sub = buildFocusedSubgraph(graph, defaultFocus);
  expect(sub.focus?.id).toBe(10);
  expect(sub.prereqs.map((n) => n.id)).toEqual([1, 2]);
  expect(sub.dependents.map((n) => n.id)).toEqual([11, 12]);
  expect(sub.nodes.map((n) => n.id)).toEqual([1, 2, 10, 11, 12]);
  expect(sub.edges).toHaveLength(4);
  expect(sub.edges.some((e) => e.source === 11 && e.target === 20)).toBe(false);
});

test('horizontal mind map builds left-to-right tree with collapsible chapters and mastery leaves', () => {
  const graph = makeGraph(53);
  const initialExpanded = defaultExpandedChapters(graph);
  expect(initialExpanded.length).toBeGreaterThanOrEqual(2);
  expect(initialExpanded.length).toBeLessThanOrEqual(3);
  expect(initialExpanded).toContain('第 2 章');

  const tree = buildMindMapTree(graph, '网络安全监管', new Set(initialExpanded), true);
  const root = tree.nodes.find((n) => n.type === 'mindRoot')!;
  const chapters = tree.nodes.filter((n) => n.type === 'mindChapter');
  const leaves = tree.nodes.filter((n) => n.type === 'mindLeaf');

  expect(root.position.x).toBe(0);
  expect(chapters.length).toBe(8);
  expect(chapters.every((c) => c.position.x > root.position.x)).toBe(true);
  expect(leaves.length).toBeGreaterThan(0);
  expect(leaves.every((l) => l.position.x > chapters[0].position.x)).toBe(true);
  expect(tree.edges.every((e) => e.type === 'default')).toBe(true);

  const collapsed = buildMindMapTree(graph, '网络安全监管', new Set(), true);
  expect(collapsed.nodes.filter((n) => n.type === 'mindLeaf')).toHaveLength(0);
  expect(collapsed.expandedCount).toBe(0);
});
