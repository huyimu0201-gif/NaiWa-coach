import type { Lang, MainView } from './types';

export type HistoryPracticeTab = 'fsrs' | 'remediation' | 'drill' | 'blind' | 'errors' | 'cloze' | 'mock' | 'graph';
export type HistoryLibraryTab = 'courses' | 'backups' | 'trash';
export type HistoryGraphMode = 'repair' | 'trace' | 'dag' | 'paths' | 'mindmap' | 'mermaid';

export interface ViewHistoryEntry {
  view: MainView;
  course?: string;
  conceptId?: number | null;
  practiceTab?: HistoryPracticeTab;
  libraryTab?: HistoryLibraryTab;
  graphMode?: HistoryGraphMode;
  graphNodeId?: number | null;
  scrollY?: number;
  focusSelector?: string;
}

const MAX_HISTORY = 32;

function sameEntry(a: ViewHistoryEntry, b: ViewHistoryEntry): boolean {
  return (
    a.view === b.view &&
    a.course === b.course &&
    a.practiceTab === b.practiceTab &&
    a.libraryTab === b.libraryTab &&
    a.conceptId === b.conceptId &&
    a.graphMode === b.graphMode &&
    a.graphNodeId === b.graphNodeId
  );
}

export function pushViewHistory(
  stack: ViewHistoryEntry[],
  current: ViewHistoryEntry,
  nextTarget: MainView | Partial<ViewHistoryEntry>,
): ViewHistoryEntry[] {
  const next: ViewHistoryEntry = typeof nextTarget === 'string'
    ? { view: nextTarget }
    : { view: nextTarget.view ?? current.view, ...nextTarget };
  if (
    current.view === next.view &&
    (next.practiceTab === undefined || next.practiceTab === current.practiceTab) &&
    (next.libraryTab === undefined || next.libraryTab === current.libraryTab) &&
    (next.graphMode === undefined || next.graphMode === current.graphMode) &&
    (next.graphNodeId === undefined || next.graphNodeId === current.graphNodeId) &&
    (next.conceptId === undefined || next.conceptId === current.conceptId)
  ) {
    return stack;
  }
  const top = stack[stack.length - 1];
  if (top && sameEntry(top, current)) {
    return stack;
  }
  const updated = [...stack, current];
  return updated.length > MAX_HISTORY ? updated.slice(updated.length - MAX_HISTORY) : updated;
}

export function popViewHistory(
  stack: ViewHistoryEntry[],
  currentView: MainView,
  opts: {
    archived?: boolean;
    courseLocked?: boolean;
    currentEntry?: Partial<ViewHistoryEntry>;
  } = {},
): { target: ViewHistoryEntry; rest: ViewHistoryEntry[] } {
  const { archived = false, courseLocked = false, currentEntry } = opts;
  const allowed = (entry: ViewHistoryEntry) => {
    const v = entry.view;
    if (courseLocked && v !== 'mock' && v !== 'dashboard') return false;
    if (archived && !['dashboard', 'library', 'graph'].includes(v) && !(v === 'practice' && entry.practiceTab === 'graph')) {
      return false;
    }
    return true;
  };
  const isDistinct = (candidate: ViewHistoryEntry) => {
    if (candidate.view !== currentView) return true;
    if (!currentEntry) return false;
    return (
      candidate.practiceTab !== currentEntry.practiceTab ||
      candidate.libraryTab !== currentEntry.libraryTab ||
      candidate.graphMode !== currentEntry.graphMode ||
      candidate.graphNodeId !== currentEntry.graphNodeId ||
      candidate.conceptId !== currentEntry.conceptId
    );
  };
  let idx = stack.length - 1;
  while (idx >= 0) {
    const candidate = stack[idx];
    if (isDistinct(candidate) && allowed(candidate)) {
      return { target: candidate, rest: stack.slice(0, idx) };
    }
    idx--;
  }
  const fallbackView: MainView = currentView === 'dashboard' ? 'library' : 'dashboard';
  const fallback: ViewHistoryEntry = { view: fallbackView };
  return {
    target: allowed(fallback) ? fallback : { view: 'dashboard' },
    rest: [],
  };
}

const PRACTICE_TAB_LABELS: Record<HistoryPracticeTab, [string, string]> = {
  fsrs: ['到期复习', 'Due cards'],
  remediation: ['错题攻坚', 'Remediation'],
  drill: ['分步刷题', 'Practice'],
  blind: ['跨章盲测', 'Blind test'],
  errors: ['错因档案', 'Error profile'],
  cloze: ['挖空回忆', 'Cloze'],
  mock: ['模拟考场', 'Mock exam'],
  graph: ['知识图谱', 'Knowledge map'],
};

export function backTargetLabel(
  stack: ViewHistoryEntry[],
  currentView: MainView,
  lang: Lang,
  opts: {
    archived?: boolean;
    courseLocked?: boolean;
    currentEntry?: Partial<ViewHistoryEntry>;
  } = {},
): string {
  const { target } = popViewHistory(stack, currentView, opts);
  const zh = lang === 'zh';
  switch (target.view) {
    case 'dashboard': return zh ? '返回「今天」' : 'Back to Today';
    case 'library': return zh ? '返回「课程」' : 'Back to Courses';
    case 'practice': {
      const sub = target.practiceTab ? PRACTICE_TAB_LABELS[target.practiceTab]?.[zh ? 0 : 1] : '';
      return sub ? (zh ? `返回「复习 · ${sub}」` : `Back to Review · ${sub}`) : (zh ? '返回「复习」' : 'Back to Review');
    }
    case 'graph': return zh ? '返回「知识图谱」' : 'Back to Knowledge Map';
    case 'tutor': return zh ? '返回「问老师」' : 'Back to Ask Teacher';
    case 'mock': return zh ? '返回「复习 · 模拟考场」' : 'Back to Review · Mock Exam';
    case 'vision': return zh ? '返回「问老师」' : 'Back to Ask Teacher';
    default: return zh ? '返回' : 'Back';
  }
}
