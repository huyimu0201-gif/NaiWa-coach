import type { ConceptSummary, OutlineResponse, PriorityItem } from './types';

export type Energy = 'normal' | 'minimum' | 'rescue';

export function percent(n: number | null | undefined, digits = 0) {
  if (n == null || !Number.isFinite(n)) return '—';
  // A positive, very small memory estimate must not look like a literal zero.
  const v = n * 100;
  if (v > 0 && v < 0.5 * 10 ** -digits) return '<' + 10 ** -digits + '%';
  return v.toFixed(digits) + '%';
}

export function gapText(value: number | null | undefined, zh: boolean) {
  if (value == null || !Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 1000) / 10;
  return (rounded > 0 ? '+' : '') + rounded + (zh ? ' 个百分点' : ' pp');
}

export function duration(ms: number | null, zh: boolean) {
  if (!ms || ms < 0 || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return '<1 ' + (zh ? '秒' : 's');
  const sec = Math.round(ms / 1000);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return (m ? m + (zh ? ' 分' : ' min') : '') +
    (s ? (m ? ' ' : '') + s + (zh ? ' 秒' : ' s') : '');
}

export function itemKey(item: PriorityItem) {
  return item.question_id !== null ? 'q' + item.question_id : 'c' + item.concept_id + '-' + item.page_id;
}

export function sourceLabel(item: PriorityItem, zh: boolean) {
  switch (item.source) {
    case 'concept': return zh ? '考点' : 'Concept';
    case 'paper': return zh ? '真题' : 'Past paper';
    case 'original': return zh ? '原题' : 'Original';
    default: return zh ? '练习题' : 'Exercise';
  }
}

export function titleOf(item: PriorityItem, titles: Map<number, string>, zh: boolean) {
  return (item.concept_id && titles.get(item.concept_id)) ||
    sourceLabel(item, zh) + ' #' + (item.question_id ?? item.concept_id ?? item.page_id);
}

// A manual order applies only to this exact rolling pack. Keep protected
// originals first and the incomplete last step last, even on keyboard moves.
export function moveWithinBand(items: PriorityItem[], from: number, to: number) {
  if (from === to || !items[from] || !items[to] || items[from].protected !== items[to].protected ||
    items[from].first_step_only || items[to].first_step_only) return items;
  const result = [...items];
  result.splice(to, 0, ...result.splice(from, 1));
  return result;
}

export const minBudget = 1;
export const maxBudget = 1440;

export function validMinutes(n: number) {
  return Number.isInteger(n) && n >= minBudget && n <= maxBudget;
}

export function lessonPath(outline: OutlineResponse) {
  const chapters = new Map<string, { title: string; lessons: ConceptSummary[]; passed: number }>();
  const samples: ConceptSummary[] = [];
  const sprint: ConceptSummary[] = [];
  let passed = 0;
  for (const lesson of outline.concepts) {
    if (!chapters.has(lesson.chapter)) {
      chapters.set(lesson.chapter, { title: lesson.chapter, lessons: [], passed: 0 });
    }
    const chapter = chapters.get(lesson.chapter)!;
    chapter.lessons.push(lesson);
    if (lesson.sample) samples.push(lesson);
    if (lesson.lesson_passed) {
      chapter.passed++;
      passed++;
    } else if (outline.emergency && lesson.core && sprint.length < 3) {
      sprint.push(lesson);
    }
  }
  // Keep the server's prerequisite order, including the core chain in a sprint.
  // A self-rating, opened page or high practice score cannot pass a lesson.
  const next = sprint[0] ?? outline.concepts.find(lesson => !lesson.lesson_passed);
  const current = next ?? outline.concepts[0];
  return {
    chapters: [...chapters.values()],
    current, passed, samples, sprint,
    done: !next && passed > 0,
    chapter: current && chapters.get(current.chapter),
    coverage: new Map(outline.coverage?.map(row => [row.chapter, row])),
  };
}

export function depthLabel(depth: ConceptSummary['depth'], zh: boolean) {
  if (depth === 'deep') return zh ? '从头讲透' : 'In depth';
  if (depth === 'brief') return zh ? '重点串讲' : 'Key ideas';
  return zh ? '循序讲解' : 'Step by step';
}
