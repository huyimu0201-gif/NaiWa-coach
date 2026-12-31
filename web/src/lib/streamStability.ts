import type { Lang, MainView } from './types';

/**
 * Three-entry primary navigation for NaiWa Coach v6.2.
 * All secondary tools (graph, audio brief, scratchpad, occlusion, phone sync,
 * AI model settings) are contextual or tucked into Settings / Course details.
 */
export const PRIMARY_NAV_ITEMS = [
  { id: 'dashboard', zh: '今天', en: 'Today', shortcut: 'Alt+1' },
  { id: 'library', zh: '课程', en: 'Courses', shortcut: 'Alt+2' },
  { id: 'practice', zh: '复习', en: 'Review', shortcut: 'Alt+3' },
] as const satisfies ReadonlyArray<{ id: MainView; zh: string; en: string; shortcut: string }>;

/**
 * Three quiet spatial states for the main study workspace:
 * - focus:   State A (default) — collapsible left outline (220-248px), centered 680-760px textbook column, right hidden.
 * - compare: State B — citation-triggered side-by-side (55% board / 45% source) on wide screens, auto-overlay on narrow screens; outline auto-collapsed.
 * - check:   State C — quiet quiz/verification state; outline collapsed, explanation auto-collapsed, source closed by default.
 */
export type WorkspaceSpatialState = 'focus' | 'compare' | 'check';

export interface SpatialLayoutDecision {
  state: WorkspaceSpatialState;
  showOutline: boolean;
  sourcePresentation: 'none' | 'split' | 'overlay';
  collapseExplanation: boolean;
}

export const SPLIT_MIN_WIDTH = 1120;

export function computeWorkspaceState(opts: {
  checking: boolean;
  sourceOpen: boolean;
  outlinePreferred: boolean;
  zenMode: boolean;
  viewportWidth: number;
}): SpatialLayoutDecision {
  const { checking, sourceOpen, outlinePreferred, zenMode, viewportWidth } = opts;
  const canSplit = viewportWidth >= SPLIT_MIN_WIDTH && !zenMode;

  if (checking) {
    return {
      state: 'check',
      showOutline: false,
      sourcePresentation: sourceOpen ? (canSplit ? 'split' : 'overlay') : 'none',
      collapseExplanation: true,
    };
  }

  if (sourceOpen) {
    return {
      state: 'compare',
      showOutline: false,
      sourcePresentation: canSplit ? 'split' : 'overlay',
      collapseExplanation: false,
    };
  }

  return {
    state: 'focus',
    showOutline: !zenMode && outlinePreferred && viewportWidth >= 1024,
    sourcePresentation: 'none',
    collapseExplanation: false,
  };
}

/**
 * Streaming scroll-lock state machine.
 * Iron rule: AI must NEVER steal the user's scroll position.
 * As soon as the user scrolls upward or leaves the bottom threshold,
 * auto-follow stops immediately until they explicitly click "查看最新"
 * or scroll back down to the bottom.
 */
export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface StreamScrollState {
  autoFollow: boolean;
  showJumpLatest: boolean;
  lastScrollTop: number;
}

export function createStreamScrollState(): StreamScrollState {
  return { autoFollow: true, showJumpLatest: false, lastScrollTop: 0 };
}

export function isNearBottom(m: ScrollMetrics, threshold = 48): boolean {
  return m.scrollHeight - m.scrollTop - m.clientHeight <= threshold;
}

// Only newly painted lines below the visible reading area can move the page.
// A late scroll event must not overrule a reader who just scrolled upwards.
export function streamFollowDelta(state: StreamScrollState, previousEnd: number, m: ScrollMetrics): number {
  if (!state.autoFollow || m.scrollTop < state.lastScrollTop - 2 || m.scrollHeight <= previousEnd) return 0;
  return Math.max(0, Math.ceil(m.scrollHeight - m.scrollTop - m.clientHeight));
}

export function onStreamUserScroll(
  prev: StreamScrollState,
  metrics: ScrollMetrics,
  streaming: boolean,
  threshold = 48,
): StreamScrollState {
  const scrolledUp = metrics.scrollTop < prev.lastScrollTop - 2;
  const atBottom = isNearBottom(metrics, threshold);
  if (scrolledUp || !atBottom) {
    return {
      autoFollow: false,
      showJumpLatest: streaming || !atBottom,
      lastScrollTop: metrics.scrollTop,
    };
  }
  return {
    autoFollow: true,
    showJumpLatest: false,
    lastScrollTop: metrics.scrollTop,
  };
}

export function onStreamContentGrowth(
  prev: StreamScrollState,
  metrics: ScrollMetrics,
  streaming: boolean,
  threshold = 48,
): { state: StreamScrollState; shouldScrollToBottom: boolean } {
  if (prev.autoFollow) {
    return {
      state: { ...prev, showJumpLatest: false },
      shouldScrollToBottom: true,
    };
  }
  return {
    state: { ...prev, showJumpLatest: streaming || !isNearBottom(metrics, threshold) },
    shouldScrollToBottom: false,
  };
}

export function resumeStreamFollow(metrics: ScrollMetrics): StreamScrollState {
  return {
    autoFollow: true,
    showJumpLatest: false,
    lastScrollTop: metrics.scrollTop,
  };
}

export function answerTurn(turns: readonly { id: number; role: string; content: string }[], prior?: number) {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (turn.id <= (prior ?? 0)) break;
    if (turn.role === 'assistant' && turn.content.trim()) return turn.id;
  }
}

export function readableLine(rect: Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'>,
  top: number, bottom: number, width: number) {
  return rect.bottom > rect.top && rect.right > rect.left &&
    rect.top >= top && rect.bottom <= bottom && rect.left >= 0 && rect.right <= width;
}

// Only rendered answer text counts. A formatting hint may be the only node
// while Markdown waits for a complete formula, table, or fenced block.
export function firstAnswerVisible(body: HTMLElement, dock: HTMLElement | null) {
  if (document.hidden || !body.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? '';
    const index = text.search(/\S/);
    if (index < 0 || node.parentElement?.closest('[role="status"], .katex-mathml')) continue;
    const range = document.createRange();
    range.setStart(node, index);
    range.setEnd(node, index + (text.codePointAt(index)! > 0xffff ? 2 : 1));
    const rect = range.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    const header = document.querySelector('.nw-bar')?.getBoundingClientRect().bottom ?? 0;
    const bottom = dock?.getBoundingClientRect().top ?? innerHeight;
    if (!readableLine(rect, Math.max(0, header), Math.min(innerHeight, bottom), innerWidth)) return false;
    return body.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  }
  return false;
}

/**
 * Stabilizes streaming Markdown so incomplete display math (`$$`), tables,
 * fenced code blocks, and images wait until structurally closed before rendering.
 * Prevents LaTeX source flashing, table reflow, selection loss, and layout jumps.
 */
export interface StabilizedStream {
  stable: string;
  pendingKind: null | 'math' | 'table' | 'code' | 'image';
}

export function stabilizeStreamingMarkdown(raw: string, streaming: boolean): StabilizedStream {
  const normalized = String(raw ?? '').replace(/\r\n?/g, '\n');
  if (!streaming || !normalized) return { stable: normalized, pendingKind: null };

  const lines = normalized.split('\n');

  // 1. Hold back an unclosed fenced code block at the tail.
  let openFenceLine = -1;
  let fenceChar = '';
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i]);
    if (!m) continue;
    const token = m[1];
    if (openFenceLine === -1) {
      openFenceLine = i;
      fenceChar = token[0];
      fenceLen = token.length;
    } else if (token[0] === fenceChar && token.length >= fenceLen && lines[i].trim().length === token.length) {
      openFenceLine = -1;
    }
  }
  if (openFenceLine !== -1) {
    return {
      stable: lines.slice(0, openFenceLine).join('\n').trimEnd(),
      pendingKind: 'code',
    };
  }

  // 2. Hold back an unclosed display math block (`$$ ...`).
  let mathOpenCount = 0;
  let lastMathOpenLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const matches = lines[i].match(/(?<!\\)\$\$/g);
    if (!matches) continue;
    for (let k = 0; k < matches.length; k++) {
      mathOpenCount++;
      if (mathOpenCount % 2 === 1) lastMathOpenLine = i;
    }
  }
  if (mathOpenCount % 2 === 1 && lastMathOpenLine !== -1) {
    return {
      stable: lines.slice(0, lastMathOpenLine).join('\n').trimEnd(),
      pendingKind: 'math',
    };
  }

  // 3. Hold back an incomplete trailing table (e.g. header row arrived without separator,
  // or a trailing pipe row that hasn't finished its line).
  const lastLine = lines[lines.length - 1] ?? '';
  const prevLine = lines.length >= 2 ? lines[lines.length - 2] : '';
  const looksLikePipeRow = (s: string) => s.trim().startsWith('|');
  const isSeparatorRow = (s: string) =>
    /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(s.trim());

  if (looksLikePipeRow(lastLine) && !normalized.endsWith('\n')) {
    // Check if the previous line is the start of an incomplete table header without separator
    if (lines.length >= 2 && looksLikePipeRow(prevLine) && !isSeparatorRow(prevLine) && !isSeparatorRow(lastLine)) {
      const hasEarlierSep = lines.slice(0, -1).some(isSeparatorRow);
      if (!hasEarlierSep) {
        return {
          stable: lines.slice(0, -2).join('\n').trimEnd(),
          pendingKind: 'table',
        };
      }
    }
    // Single trailing header row or unfinished table row: hold back the unfinished line
    const cutAt = isSeparatorRow(lastLine) ? lines.length - 2 : lines.length - 1;
    return {
      stable: lines.slice(0, Math.max(0, cutAt)).join('\n').trimEnd(),
      pendingKind: 'table',
    };
  }
  if (looksLikePipeRow(prevLine) && lastLine === '' && !isSeparatorRow(prevLine)) {
    const beforePrev = lines.length >= 3 ? lines[lines.length - 3] : '';
    if (!looksLikePipeRow(beforePrev)) {
      return {
        stable: lines.slice(0, -2).join('\n').trimEnd(),
        pendingKind: 'table',
      };
    }
  }

  // 4. Hold back an incomplete trailing inline image `![alt](...` or unclosed inline `$...`
  const tailLine = lines[lines.length - 1] ?? '';
  const imgIdx = tailLine.lastIndexOf('![');
  if (imgIdx !== -1 && !tailLine.slice(imgIdx).includes(')')) {
    const safePrefix = [...lines.slice(0, -1), tailLine.slice(0, imgIdx)].join('\n').trimEnd();
    return { stable: safePrefix, pendingKind: 'image' };
  }

  const unescapedSingleDollars = tailLine.replace(/(?<!\\)\$\$/g, '').match(/(?<!\\)\$/g);
  if (unescapedSingleDollars && unescapedSingleDollars.length % 2 === 1) {
    const lastDollar = tailLine.lastIndexOf('$');
    const safePrefix = [...lines.slice(0, -1), tailLine.slice(0, lastDollar)].join('\n').trimEnd();
    return { stable: safePrefix, pendingKind: 'math' };
  }

  return { stable: normalized, pendingKind: null };
}

export function pendingStreamLabel(kind: StabilizedStream['pendingKind'], lang: Lang): string {
  const zh = lang === 'zh';
  switch (kind) {
    case 'math': return zh ? '公式排版中…' : 'Formatting equation…';
    case 'table': return zh ? '表格整理中…' : 'Organizing table…';
    case 'code': return zh ? '代码块整理中…' : 'Formatting code…';
    case 'image': return zh ? '图示载入中…' : 'Preparing figure…';
    default: return '';
  }
}
