import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type {
  ContextManifest,
  DraftKey,
  Progression,
  SourceLocator,
  SourceReference,
  SourceSpan,
  TeacherSelection,
  TeacherState,
  ThreadMeta,
  TutorThread,
} from './api';
import type {
  InlineMediaItem,
  Lang,
  LensMeta,
  PageRecord,
  TraceEvent,
  TutorResponse,
  TutorTurn,
} from './types';

/* ── IME & Keyboard Safety (#51) ──────────────────────────────────────────── */

type KeyLikeEvent = {
  key: string;
  keyCode?: number;
  defaultPrevented?: boolean;
  repeat?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
};

export function isImeComposing(event: Pick<KeyLikeEvent, 'isComposing' | 'keyCode' | 'nativeEvent'>): boolean {
  return Boolean(
    event.nativeEvent?.isComposing ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.keyCode === 229,
  );
}

/** Enter sends on single/chat composer (Shift+Enter inserts newline), protected from IME composition (#51). */
export function isComposerEnterKey(event: KeyLikeEvent, requireModifier = false): boolean {
  return (
    event.key === 'Enter' &&
    !event.defaultPrevented &&
    !event.repeat &&
    !isImeComposing(event) &&
    !event.altKey &&
    !event.shiftKey &&
    (!requireModifier || Boolean(event.metaKey || event.ctrlKey))
  );
}

export function isSafeEscapeKey(event: KeyLikeEvent): boolean {
  return event.key === 'Escape' && !event.defaultPrevented && !isImeComposing(event);
}

export function isReactImeComposing(event: ReactKeyboardEvent): boolean {
  return isImeComposing(event);
}

/* ── Unicode Codepoint Offsets (Phase 2A §2, §6) ──────────────────────────── */

/** Convert a UTF-16 index (e.g. textarea.selectionStart or string.indexOf) to a Unicode codepoint offset. */
export function utf16ToCodepoints(text: string, utf16Offset: number): number {
  const clamped = Math.max(0, Math.min(text.length, utf16Offset));
  return Array.from(text.slice(0, clamped)).length;
}

/** Convert a Unicode codepoint offset back to a UTF-16 index for textarea.setSelectionRange(). */
export function codepointsToUtf16(text: string, codepointOffset: number): number {
  if (codepointOffset <= 0) return 0;
  let cp = 0;
  let utf16 = 0;
  for (const ch of text) {
    if (cp >= codepointOffset) break;
    cp++;
    utf16 += ch.length;
  }
  return utf16;
}

export function sliceCodepoints(text: string, start: number, end?: number): string {
  const cps = Array.from(text);
  return cps.slice(Math.max(0, start), end === undefined ? undefined : Math.max(0, end)).join('');
}

/** Locate a selected quote in fullText and return a half-open [start, end) Unicode codepoint span. */
export function locateCodepointSpan(
  fullText: string,
  quote: string,
  prefixBefore = '',
): SourceSpan | null {
  if (!fullText || !quote) return null;
  const trimmed = quote.trim();
  if (!trimmed) return null;

  let hit = -1;
  if (prefixBefore) {
    const tail = prefixBefore.slice(-64);
    const context = tail + trimmed;
    const contextIdx = fullText.indexOf(context);
    if (contextIdx >= 0) hit = contextIdx + tail.length;
  }
  if (hit < 0) hit = fullText.indexOf(trimmed);
  if (hit < 0) return null;

  const start = utf16ToCodepoints(fullText, hit);
  const end = start + Array.from(trimmed).length;
  return { start, end };
}

/* ── Human-Readable Sources, Placeholders & Citations (#42, #88) ──────────── */

const PLACEHOLDER_PATTERNS = [
  /^本页无可提取文字[。.\s]*$/i,
  /^原页无可提取文字[。.\s]*$/i,
  /^本页无文本内容[。.\s]*$/i,
  /^无文本内容[。.\s]*$/i,
  /^no\s+extracted\s+text[.\s]*$/i,
  /^empty\s+page[.\s]*$/i,
  /^暂未提炼到可靠要点[。.\s]*$/i,
];

export function isPlaceholderSourceText(text: string | null | undefined): boolean {
  const clean = (text ?? '').trim();
  if (!clean) return true;
  return PLACEHOLDER_PATTERNS.some((re) => re.test(clean));
}

/** Remove internal retrieval codes (H1, H2, T0/T1/T2 prefixes, raw p#1234) from display labels (#88). */
export function sanitizeInternalSourceLabel(raw: string): string {
  return raw
    .replace(/\bH[12]\s*(?:主证|先修补查|Prereq)?\s*/gi, '')
    .replace(/\bT[012]\s*(?:权威|核心)?\s*/gi, '')
    .replace(/\bp#\d+\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/^\((.+)\)$/, '$1')
    .trim();
}

export interface ReadableSourceParts {
  docLabel: string;
  pageLabel: string;
  pageNum: number | null;
  fullLabel: string;
}

export function formatReadableSourceParts(
  ref: Partial<SourceReference> & { title?: string; anchor?: string; cite?: string; num?: number; filename?: string },
  lang: Lang = 'zh',
): ReadableSourceParts {
  const zh = lang === 'zh';
  let filename = (ref.filename ?? '').trim();
  let num = typeof ref.num === 'number' && ref.num > 0 ? ref.num : null;
  const title = (ref.title ?? '').trim();
  const cleanedTitle = title && title !== filename ? title : '';

  const cite = sanitizeInternalSourceLabel(ref.cite ?? '');
  if ((!filename || num === null) && cite) {
    const m = cite.match(/^(.*?)\s*[·,，]?\s*(?:[pP]\.\s*(\d+)|第\s*(\d+)\s*页)\s*$/);
    if (m) {
      if (!filename && m[1]?.trim()) filename = m[1].trim();
      if (num === null) {
        const parsed = Number(m[2] ?? m[3]);
        if (Number.isFinite(parsed) && parsed > 0) num = parsed;
      }
    }
  }

  const pageLabel = num !== null ? (zh ? `第 ${num} 页` : `p.${num}`) : '';
  const docLabel = filename
    ? (cleanedTitle ? `${cleanedTitle} · ${filename}` : filename)
    : cite || (zh ? '课程原页' : 'Course source');

  const fullLabel = filename && pageLabel
    ? `${docLabel} · ${pageLabel}`
    : filename
      ? docLabel
      : pageLabel && !cite
        ? pageLabel
        : cite || docLabel;

  return { docLabel, pageLabel, pageNum: num, fullLabel };
}

export function formatReadableSourceLabel(
  ref: Partial<SourceReference> & { title?: string; anchor?: string; cite?: string; num?: number; filename?: string },
  lang: Lang = 'zh',
): string {
  return formatReadableSourceParts(ref, lang).fullLabel;
}

const MATCH_RANK: Record<CitationMatchKind, number> = {
  exact: 4,
  related: 3,
  page: 2,
  unverified: 1,
};

export interface GroupedCitationFile<T> {
  key: string;
  docLabel: string;
  items: Array<{ ref: T; parts: ReadableSourceParts; match: CitationMatchKind }>;
}

/**
 * Deduplicate citations by `(file, page_id / pageNum)` keeping the strongest verification rank,
 * and group them cleanly by document with ascending page numbers so long lists never spam 20-30 identical pills.
 */
export function groupAndDedupeCitations<
  T extends Partial<SourceReference> & { page_id: number; cite?: string; quote?: string; filename?: string; num?: number },
>(refs: readonly T[], lang: Lang = 'zh'): {
  flat: Array<{ ref: T; parts: ReadableSourceParts; match: CitationMatchKind }>;
  groups: GroupedCitationFile<T>[];
  verifiedCount: number;
  totalCount: number;
} {
  const deduped = new Map<string, { ref: T; parts: ReadableSourceParts; match: CitationMatchKind; order: number }>();
  refs.forEach((ref, idx) => {
    const parts = formatReadableSourceParts(ref, lang);
    const match = ref.source_revision ? effectiveCitationMatch(ref) : 'page';
    const fileKey = ref.file_id != null ? `f:${ref.file_id}` : `n:${parts.docLabel}`;
    const pageKey = ref.page_id > 0 ? `p:${ref.page_id}` : `pn:${parts.pageNum ?? idx}`;
    const key = `${fileKey}|${pageKey}`;
    const existing = deduped.get(key);
    if (!existing || MATCH_RANK[match] > MATCH_RANK[existing.match]) {
      deduped.set(key, { ref, parts, match, order: existing?.order ?? idx });
    }
  });

  const flat = Array.from(deduped.values())
    .sort((a, b) => a.order - b.order)
    .map(({ ref, parts, match }) => ({ ref, parts, match }));

  const byFile = new Map<string, GroupedCitationFile<T>>();
  for (const entry of flat) {
    const key = entry.ref.file_id != null ? `f:${entry.ref.file_id}` : `n:${entry.parts.docLabel}`;
    let group = byFile.get(key);
    if (!group) {
      group = { key, docLabel: entry.parts.docLabel, items: [] };
      byFile.set(key, group);
    }
    group.items.push(entry);
  }

  const groups = Array.from(byFile.values()).map((g) => ({
    ...g,
    items: [...g.items].sort((a, b) => (a.parts.pageNum ?? Number.MAX_SAFE_INTEGER) - (b.parts.pageNum ?? Number.MAX_SAFE_INTEGER)),
  }));

  const verifiedCount = flat.filter((item) => item.match === 'exact' || item.match === 'related' || item.match === 'page').length;
  return { flat, groups, verifiedCount, totalCount: flat.length };
}

export type CitationMatchKind = 'exact' | 'related' | 'page' | 'unverified';

export function effectiveCitationMatch(ref: Partial<SourceReference>): CitationMatchKind {
  if (ref.verified !== true) return 'unverified';
  if (ref.match === 'exact' || ref.match === 'related' || ref.match === 'page') {
    return ref.match;
  }
  return 'unverified';
}

export function citationMatchBadge(
  ref: Partial<SourceReference>,
  lang: Lang = 'zh',
): { match: CitationMatchKind; label: string } {
  const zh = lang === 'zh';
  const match = effectiveCitationMatch(ref);
  switch (match) {
    case 'exact':
      return { match, label: zh ? '原句已核' : 'Exact' };
    case 'related':
      return { match, label: zh ? '相关段落' : 'Related' };
    case 'page':
      return { match, label: zh ? '本页定位' : 'Page' };
    default:
      return { match: 'unverified', label: zh ? '未核实' : 'Unverified' };
  }
}

export function isSourceReferenceSelection(sel: TeacherSelection): sel is SourceReference {
  return 'page_id' in sel && 'source_revision' in sel;
}

export function selectionAnchorKey(sel: TeacherSelection | null): string | undefined {
  if (!sel) return undefined;
  if (isSourceReferenceSelection(sel)) {
    const start = sel.span?.start ?? 0;
    const end = sel.span?.end ?? 0;
    return `src:${sel.file_id ?? 0}:${sel.page_id}:${start}-${end}`;
  }
  return `turn:${sel.turn_id}:${sel.span.start}-${sel.span.end}`;
}

export function formatSelectionLabel(sel: TeacherSelection, lang: Lang = 'zh'): string {
  const zh = lang === 'zh';
  if (isSourceReferenceSelection(sel)) {
    return formatReadableSourceLabel(sel, lang);
  }
  return zh ? '引用老师讲解' : 'Quoted teacher turn';
}

export function toSourceLocator(ref: SourceReference | SourceLocator): SourceLocator {
  return {
    file_id: ref.file_id ?? null,
    page_id: ref.page_id,
    source_revision: ref.source_revision ?? '',
    span: ref.span ?? null,
    ...(ref.cite ? { cite: ref.cite } : {}),
    ...(ref.quote ? { quote: ref.quote } : {}),
    ...(ref.filename ? { filename: ref.filename } : {}),
    ...(typeof ref.num === 'number' ? { num: ref.num } : {}),
  };
}

/* ── Single-Thread Timeline Merging & Keying (`source + source_id`) (#65) ─── */

export interface TimelineEntry {
  renderKey: string;
  source: 'concept_messages' | 'tutor_turns';
  source_id: number;
  role: 'user' | 'assistant' | 'system';
  kind: string;
  content: string;
  step: number | null;
  created_at: string | null;
  meta: ThreadMeta;
  citations: SourceReference[];
  context_manifest: ContextManifest | null;
  inline_media?: InlineMediaItem[];
  trace?: TraceEvent[];
  legacy: boolean;
}

function normalizeRole(role: string): 'user' | 'assistant' | 'system' {
  if (role === 'user' || role === 'student') return 'user';
  if (role === 'system') return 'system';
  return 'assistant';
}

export function readTurnManifest(
  meta?: ThreadMeta | null,
  direct?: ContextManifest | null,
): ContextManifest | null {
  if (meta && 'context_manifest' in meta && meta.context_manifest) {
    return meta.context_manifest;
  }
  return direct ?? null;
}

/**
 * Unifies `studyApi.thread()` historical messages (`concept_messages` + `tutor_turns`)
 * and active `TeacherState.turns` into ONE continuous timeline keyed by `source + source_id`.
 * Never uses bare numeric IDs as keys; deduplicates cleanly when live turns overlap thread history.
 */
export function mergeThreadTimeline(
  thread: TutorThread | null,
  state: TeacherState | TutorResponse | null,
  options?: { excludeRetired?: boolean },
): TimelineEntry[] {
  const excludeRetired = options?.excludeRetired ?? true;
  const byKey = new Map<string, TimelineEntry>();

  const upsert = (entry: TimelineEntry) => {
    if (excludeRetired && entry.meta?.phase === 'retired') return;
    const existing = byKey.get(entry.renderKey);
    if (!existing) {
      byKey.set(entry.renderKey, entry);
      return;
    }
    // Prefer richer live fields while preserving verified thread citations if live lacks them.
    byKey.set(entry.renderKey, {
      ...existing,
      ...entry,
      created_at: entry.created_at ?? existing.created_at,
      meta: { ...existing.meta, ...entry.meta },
      citations: entry.citations.length > 0 ? entry.citations : existing.citations,
      context_manifest: entry.context_manifest ?? existing.context_manifest,
      inline_media: entry.inline_media?.length ? entry.inline_media : existing.inline_media,
      trace: entry.trace?.length ? entry.trace : existing.trace,
    });
  };

  for (const msg of thread?.messages ?? []) {
    const key = `${msg.source}:${msg.source_id}`;
    const meta = (msg.meta ?? {}) as ThreadMeta;
    const citations = Array.isArray(msg.citations) && msg.citations.length
      ? msg.citations
      : Array.isArray(meta.citations)
        ? meta.citations
        : [];
    upsert({
      renderKey: key,
      source: msg.source,
      source_id: msg.source_id,
      role: normalizeRole(msg.role),
      kind: msg.kind || (msg.role === 'user' ? 'student_reply' : 'teach'),
      content: msg.content ?? '',
      step: msg.step ?? null,
      created_at: msg.created_at ?? null,
      meta,
      citations,
      context_manifest: readTurnManifest(meta, (msg as { context_manifest?: ContextManifest | null }).context_manifest),
      legacy: msg.source === 'concept_messages',
    });
  }

  const turns = (state?.turns ?? []) as Array<TutorTurn & { meta: ThreadMeta; context_manifest?: ContextManifest | null }>;
  for (const turn of turns) {
    const key = `tutor_turns:${turn.id}`;
    const meta = (turn.meta ?? {}) as ThreadMeta;
    const citations = Array.isArray(meta.citations) ? meta.citations : [];
    upsert({
      renderKey: key,
      source: 'tutor_turns',
      source_id: turn.id,
      role: normalizeRole(turn.role),
      kind: turn.kind,
      content: turn.content ?? '',
      step: turn.step ?? null,
      created_at: turn.created_at || null,
      meta,
      citations,
      context_manifest: readTurnManifest(meta, turn.context_manifest),
      inline_media: turn.inline_media,
      trace: turn.trace,
      legacy: false,
    });
  }

  // A resumed session can straddle turns from other visits. The two tables
  // have independent clocks, with legacy rows preceding all tutor turns.
  return [...byKey.values()].sort((a, b) =>
    a.source === b.source ? a.source_id - b.source_id : a.legacy ? -1 : 1,
  );
}

/** Extract concise summary line(s) when collapsing a teacher explanation inline (#65). */
export function summarizeCollapsibleTurn(content: string, maxChars = 140): string {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.replace(/^#{1,6}\s+/, '').replace(/^[-*•]\s+/, '').trim())
    .filter(Boolean);
  const joined = lines.slice(0, 2).join(' · ');
  const cps = Array.from(joined);
  if (cps.length <= maxChars) return joined;
  return cps.slice(0, maxChars).join('') + '…';
}

/** Normalize naive SQLite UTC timestamps (`YYYY-MM-DD HH:MM:SS`) to explicit ISO UTC before parsing. */
export function parseTurnTimestamp(raw: string | null | undefined): Date | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Format dynamic date/turn timestamp — NEVER injects exam countdowns into transcripts (#67). */
export function formatTurnTimestamp(iso: string | null | undefined, lang: Lang = 'zh', now = new Date()): string {
  if (!iso) return lang === 'zh' ? '历史记录' : 'Earlier';
  const date = parseTurnTimestamp(iso);
  if (!date) return '';
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  const m = date.getMonth() + 1;
  const d = date.getDate();
  return lang === 'zh' ? `${m}月${d}日 ${hh}:${mm}` : `${m}/${d} ${hh}:${mm}`;
}

export function formatDynamicTodayLabel(lang: Lang = 'zh', now = new Date()): string {
  const m = now.getMonth() + 1;
  const d = now.getDate();
  const weekdaysZh = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const weekdaysEn = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return lang === 'zh'
    ? `${m}月${d}日 ${weekdaysZh[now.getDay()]}`
    : `${weekdaysEn[now.getDay()]}, ${m}/${d}`;
}

/* ── Slash Command Templates (#66) ────────────────────────────────────────── */

export type SlashTemplateGroup = 'quick' | 'lens' | 'custom';

export interface SlashTemplate {
  id: string;
  command: string;
  label: string;
  description: string;
  group: SlashTemplateGroup;
  category?: string;
  lensId?: string;
  action: 'prompt' | 'lens' | 'draw_exercise' | 'start_retest' | 'intent';
  prompt?: string;
  intent?: 'simplify' | 'example' | 'expand';
}

export const BUILTIN_COGNITIVE_LENSES: ReadonlyArray<{
  id: string;
  commandZh: string;
  commandEn: string;
  titleZh: string;
  titleEn: string;
  categoryZh: string;
  categoryEn: string;
  summaryZh: string;
  summaryEn: string;
}> = [
  {
    id: 'explain_twice',
    commandZh: '/双轨讲解',
    commandEn: '/explain-twice',
    titleZh: '小白 / 专业双轨讲解',
    titleEn: 'Layman / Pro Dual Explain',
    categoryZh: '理解',
    categoryEn: 'Understand',
    summaryZh: '先用生活例子看懂，再用课内术语说清机制、条件和误区。',
    summaryEn: 'Explain with an everyday example first, then map into exact course terms.',
  },
  {
    id: 'socratic_probe',
    commandZh: '/苏格拉底追问',
    commandEn: '/socratic',
    titleZh: '苏格拉底式逐层追问',
    titleEn: 'Socratic Probe',
    categoryZh: '诊断',
    categoryEn: 'Diagnose',
    summaryZh: '每轮一个问题，最多六轮，从卡住的一步提炼出判断准则。',
    summaryEn: 'One focused question per turn to pinpoint the broken step.',
  },
  {
    id: 'devil_debate',
    commandZh: '/红蓝对抗',
    commandEn: '/devil-debate',
    titleZh: '红蓝对抗 / 魔鬼代言人',
    titleEn: "Devil's Advocate",
    categoryZh: '论证',
    categoryEn: 'Argue',
    summaryZh: '用最小反例挑战论证，找出补强它需要的那条证据。',
    summaryEn: 'Stress-test the argument with minimal counterexamples.',
  },
  {
    id: 'first_principles',
    commandZh: '/第一性拆解',
    commandEn: '/principles-lens',
    titleZh: '第一性原理拆解',
    titleEn: 'First-Principles Breakdown',
    categoryZh: '推导',
    categoryEn: 'Derive',
    summaryZh: '分开原理、假设、目标、约束，逐步重建推导。',
    summaryEn: 'Separate axioms, assumptions, goals, and constraints, then rebuild.',
  },
  {
    id: 'steelman_compare',
    commandZh: '/钢人对比',
    commandEn: '/steelman',
    titleZh: '最强钢人对比',
    titleEn: 'Steelman Compare',
    categoryZh: '辨析',
    categoryEn: 'Compare',
    summaryZh: '为两个选项各自做最有力的辩护，找到令选择翻转的条件。',
    summaryEn: 'Build the strongest case for two confusable options and find the flip condition.',
  },
  {
    id: 'expert_panel',
    commandZh: '/三专家会诊',
    commandEn: '/expert-panel',
    titleZh: '三专家圆桌会诊',
    titleEn: 'Three-Expert Panel',
    categoryZh: '论证',
    categoryEn: 'Argue',
    summaryZh: '让命题人、直觉老师和阅卷人独立解读难点，再互相检验。',
    summaryEn: 'Examiner, intuition coach, and grader cross-examine the same hard point.',
  },
  {
    id: 'reverse_engineer',
    commandZh: '/满分逆向拆解',
    commandEn: '/reverse-engineer',
    titleZh: '满分答案逆向拆解',
    titleEn: 'Reverse-Engineer Solution',
    categoryZh: '解题',
    categoryEn: 'Solve',
    summaryZh: '从公开解答倒推每一步的作用、删步风险与变式写法。',
    summaryEn: 'Work backwards from a full solution to expose step roles and drop risks.',
  },
  {
    id: 'premortem',
    commandZh: '/考前尸检',
    commandEn: '/premortem',
    titleZh: '考前尸检 / 事前验尸',
    titleEn: 'Exam Pre-Mortem',
    categoryZh: '冲刺',
    categoryEn: 'Sprint',
    summaryZh: '从本课错题记录倒推考场预警信号，列出止损动作。',
    summaryEn: 'Predict likely exam mistakes from error history and build a stop-loss checklist.',
  },
  {
    id: 'borrow_solutions',
    commandZh: '/跨界类比迁移',
    commandEn: '/analogy-transfer',
    titleZh: '跨界借解法 / 强类比迁移',
    titleEn: 'Cross-Domain Analogy',
    categoryZh: '迁移',
    categoryEn: 'Transfer',
    summaryZh: '从熟悉场景借一个解法，再映射回本课公式并检验边界。',
    summaryEn: 'Borrow a familiar mental model, map it back to course formulas, and test boundaries.',
  },
  {
    id: 'zpd_daily',
    commandZh: '/盲区微课',
    commandEn: '/zpd-micro',
    titleZh: '每日最近发展区盲区微课',
    titleEn: 'ZPD Blind-Spot Micro-Lesson',
    categoryZh: '冲刺',
    categoryEn: 'Sprint',
    summaryZh: '围绕一个刚好够得着的盲区，用一个案例和一道自测完成练习。',
    summaryEn: 'One targeted blind-spot case plus a single self-check right at your edge.',
  },
];

export function getSlashTemplates(lang: Lang, allLenses: LensMeta[] = []): SlashTemplate[] {
  const zh = lang === 'zh';
  const quick: SlashTemplate[] = [
    {
      id: 'refute',
      command: zh ? '/反驳我' : '/refute',
      label: zh ? '反驳我' : 'Challenge me',
      description: zh ? '挑出我理解中最薄弱的前提或漏洞' : 'Find the weakest assumption in my understanding',
      group: 'quick',
      action: 'prompt',
      prompt: zh
        ? '请从反面质疑我对这个概念的理解，指出最容易出错的前提或推理漏洞。'
        : 'Challenge my understanding of this concept and point out the most fragile assumption.',
    },
    {
      id: 'first-principles',
      command: zh ? '/第一性原理' : '/first-principles',
      label: zh ? '第一性原理' : 'First principles',
      description: zh ? '从最基本公理或定义一步步推出来' : 'Derive step by step from fundamental definitions',
      group: 'quick',
      action: 'prompt',
      prompt: zh
        ? '请用第一性原理拆解本节核心：从最基本的定义或事实出发一步步推导，不要直接抛结论。'
        : 'Explain this from first principles, deriving step by step from basic definitions without jumping to conclusions.',
    },
    {
      id: 'counterexamples',
      command: zh ? '/只举反例' : '/counterexamples',
      label: zh ? '只举反例' : 'Counterexamples only',
      description: zh ? '只给 2–3 个条件变化后失效的反例' : 'Show 2-3 edge cases where the rule breaks',
      group: 'quick',
      action: 'prompt',
      prompt: zh
        ? '别重讲定义，只给我 2–3 个典型反例或边界失效情况，说明哪个条件一变结论就不成立。'
        : 'Skip repeating the definition. Give 2-3 counterexamples showing which condition breaks the conclusion.',
    },
    {
      id: 'summarize',
      command: zh ? '/总结本节' : '/summarize',
      label: zh ? '总结本节' : 'Summarize section',
      description: zh ? '压成精炼结论、适用条件和易错点' : 'Distill key conclusions, conditions, and pitfalls',
      group: 'quick',
      action: 'prompt',
      prompt: zh
        ? '请用精炼要点总结本节的核心结论、适用条件和最容易踩的坑。'
        : 'Summarize the core conclusions, conditions, and main pitfalls of this section concisely.',
    },
    {
      id: 'draw-exercise',
      command: zh ? '/出一道' : '/quiz',
      label: zh ? '出一道题' : 'Draw a question',
      description: zh ? '在当前对话内插入一道随堂练习题' : 'Insert an inline practice question in this thread',
      group: 'quick',
      action: 'draw_exercise',
    },
    {
      id: 'retest',
      command: zh ? '/独立核验' : '/retest',
      label: zh ? '闭卷独立核验' : 'Closed-book retest',
      description: zh ? '开始一道独立复测题，通过才计真正掌握' : 'Start a formal closed-book check to verify mastery',
      group: 'quick',
      action: 'start_retest',
    },
    {
      id: 'study-plan',
      command: zh ? '/复习计划' : '/plan',
      label: zh ? '问复习计划' : 'Ask study plan',
      description: zh ? '按当前考试时间与节奏安排本节重点' : 'Prioritize this topic based on your exam schedule',
      group: 'quick',
      action: 'prompt',
      prompt: zh
        ? '结合我当前的考试时间和学习目标，给我一个本节的简短复习计划与重点取舍。'
        : 'Given my exam date and study goal, give me a concise review plan for this topic.',
    },
  ];

  // Expose ALL 10 built-in cognitive lenses directly inside Ask Teacher's `/` menu!
  const serverBuiltins = allLenses.filter((l) => l.builtin);
  const builtinById = new Map(serverBuiltins.map((l) => [l.id, l]));
  const seenBuiltinIds = new Set<string>();

  const builtinTemplates: SlashTemplate[] = BUILTIN_COGNITIVE_LENSES.map((spec) => {
    seenBuiltinIds.add(spec.id);
    const live = builtinById.get(spec.id);
    const title = live?.title || (zh ? spec.titleZh : spec.titleEn);
    const summary = live?.summary || (zh ? spec.summaryZh : spec.summaryEn);
    const category = live?.category || (zh ? spec.categoryZh : spec.categoryEn);
    return {
      id: `lens:${spec.id}`,
      lensId: spec.id,
      command: zh ? spec.commandZh : spec.commandEn,
      label: title,
      description: summary,
      group: 'lens',
      category,
      action: 'lens',
      prompt: zh
        ? `请用「${title}」认知透镜讲解本节：${summary}`
        : `Apply the "${title}" cognitive lens to this section: ${summary}`,
    };
  });

  // Include any additional server built-in lenses not in the static fallback list
  for (const extraBuiltin of serverBuiltins) {
    if (seenBuiltinIds.has(extraBuiltin.id)) continue;
    builtinTemplates.push({
      id: `lens:${extraBuiltin.id}`,
      lensId: extraBuiltin.id,
      command: `/${extraBuiltin.title}`,
      label: extraBuiltin.title,
      description: extraBuiltin.summary || (zh ? '内置认知透镜' : 'Built-in cognitive lens'),
      group: 'lens',
      category: extraBuiltin.category,
      action: 'lens',
      prompt: zh
        ? `请用「${extraBuiltin.title}」认知透镜讲解本节：${extraBuiltin.summary}`
        : `Apply the "${extraBuiltin.title}" cognitive lens to this section: ${extraBuiltin.summary}`,
    });
  }

  const customTemplates: SlashTemplate[] = allLenses
    .filter((l) => !l.builtin)
    .map((l) => ({
      id: `lens:${l.id}`,
      lensId: l.id,
      command: `/${l.title}`,
      label: l.title,
      description: l.summary || (zh ? '个人自定义认知透镜' : 'Saved custom lens'),
      group: 'custom',
      category: l.category,
      action: 'lens',
      prompt: zh
        ? `请用「${l.title}」的方式讲解本节：${l.summary}`
        : `Apply "${l.title}": ${l.summary}`,
    }));

  return [...quick, ...builtinTemplates, ...customTemplates];
}

export function filterSlashTemplates(query: string, templates: SlashTemplate[]): SlashTemplate[] {
  const clean = query.trim().toLocaleLowerCase();
  if (!clean.startsWith('/')) return [];
  const needle = clean.slice(1);
  if (!needle) return templates;
  return templates.filter(
    (t) =>
      t.command.toLocaleLowerCase().includes(needle) ||
      t.label.toLocaleLowerCase().includes(needle) ||
      t.description.toLocaleLowerCase().includes(needle) ||
      (t.category?.toLocaleLowerCase().includes(needle) ?? false) ||
      (t.lensId?.toLocaleLowerCase().includes(needle) ?? false),
  );
}

/* ── Flat Outline Progression (#26) ───────────────────────────────────────── */

/**
 * Strictly honors flat `Progression` (`A/C/B` advances `A -> C`, and `complete=true, next_concept_id=null`
 * stops cleanly without ever jumping backward to an earlier or recommended topic).
 */
export function resolveNextConceptId(
  progression: Progression | null | undefined,
  currentConceptId: number | null,
  fallbackOrderedIds: number[] = [],
): { nextId: number | null; complete: boolean } {
  if (progression) {
    if (progression.complete || progression.next_concept_id === null) {
      if (progression.complete) return { nextId: null, complete: true };
    }
    if (typeof progression.next_concept_id === 'number') {
      return { nextId: progression.next_concept_id, complete: false };
    }
    if (currentConceptId !== null && Array.isArray(progression.order) && progression.order.length > 0) {
      const idx = progression.order.indexOf(currentConceptId);
      if (idx >= 0) {
        const next = progression.order[idx + 1] ?? null;
        return { nextId: next, complete: next === null };
      }
    }
    return { nextId: null, complete: Boolean(progression.complete) };
  }
  if (currentConceptId !== null && fallbackOrderedIds.length > 0) {
    const idx = fallbackOrderedIds.indexOf(currentConceptId);
    if (idx >= 0) {
      const next = fallbackOrderedIds[idx + 1] ?? null;
      return { nextId: next, complete: next === null };
    }
  }
  return { nextId: null, complete: false };
}

/**
 * Reorder a subset of IDs inside a complete flat course order, preserving all other IDs' relative positions.
 */
export function applySublistReorderToFlatOrder(
  flatOrder: number[],
  reorderedSectionIds: number[],
): number[] {
  const memberSet = new Set(reorderedSectionIds);
  const queue = [...reorderedSectionIds];
  const result: number[] = [];
  for (const id of flatOrder) {
    if (memberSet.has(id)) {
      const next = queue.shift();
      if (next !== undefined) result.push(next);
    } else {
      result.push(id);
    }
  }
  // Append any IDs not previously in flatOrder
  for (const remaining of queue) {
    if (!result.includes(remaining)) result.push(remaining);
  }
  return result;
}

/* ── Server Draft Key & Conflict Detection (#49) ──────────────────────────── */

export function serializeDraftKey(key: DraftKey): string {
  return JSON.stringify([
    key.course,
    key.scope_id,
    key.session_id,
    key.check_id,
    key.attempt,
    key.purpose,
    key.parent_turn_id ?? null,
    key.anchor ?? null,
  ]);
}

export function isDraftConflictError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  const status = typeof err === 'object' && err !== null && 'status' in err ? (err as { status?: number }).status : undefined;
  return status === 409 || /stale\s*draft|conflict|revision/i.test(msg);
}

/* ── Per-solution_id Vision Card Save Isolation (#14) ─────────────────────── */

export interface SolutionSaveEntry {
  busy: boolean;
  error: string | null;
  cardId: number | null;
}

export type SolutionSaveMap = Record<number, SolutionSaveEntry>;

export function patchSolutionSaveState(
  map: SolutionSaveMap,
  solutionId: number,
  patch: Partial<SolutionSaveEntry>,
): SolutionSaveMap {
  const prev = map[solutionId] ?? { busy: false, error: null, cardId: null };
  return {
    ...map,
    [solutionId]: { ...prev, ...patch },
  };
}

/* ── Helper: build SourceReference from a loaded PageRecord ───────────────── */

export function buildPageSelectionReference(
  page: Pick<PageRecord, 'id' | 'file_id' | 'filename' | 'num' | 'body' | 'anchor'> & { page_version?: string; source_revision?: string },
  selectedText: string,
  prefixBefore = '',
): SourceReference | null {
  const quote = selectedText.trim();
  if (!quote || isPlaceholderSourceText(quote)) return null;
  const body = page.body || '';
  const span = locateCodepointSpan(body, quote, prefixBefore);
  const anchorSpan = !span && page.anchor ? locateCodepointSpan(page.anchor, quote) : null;
  const finalSpan: SourceSpan | null = span ?? (anchorSpan ? { ...anchorSpan, field: 'anchor' } : null);
  return {
    file_id: page.file_id ?? null,
    page_id: page.id,
    source_revision: page.source_revision ?? page.page_version ?? '',
    span: finalSpan,
    verified: Boolean(finalSpan),
    quote,
    filename: page.filename,
    num: page.num,
    cite: `(${page.filename} p.${page.num})`,
    match: finalSpan ? 'exact' : 'page',
  };
}
