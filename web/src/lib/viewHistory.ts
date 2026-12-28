import type { Lang, MainView } from './types';

export type HistoryPracticeTab = 'fsrs' | 'remediation' | 'drill' | 'blind' | 'errors' | 'cloze';
export type HistoryLibraryTab = 'courses' | 'backups' | 'trash';

export interface ViewHistoryEntry {
  view: MainView;
  conceptId?: number | null;
  practiceTab?: HistoryPracticeTab;
  libraryTab?: HistoryLibraryTab;
}

const MAX_HISTORY = 24;

export function pushViewHistory(
  stack: ViewHistoryEntry[],
  current: ViewHistoryEntry,
  nextView: MainView,
): ViewHistoryEntry[] {
  if (current.view === nextView) return stack;
  const top = stack[stack.length - 1];
  if (
    top &&
    top.view === current.view &&
    top.practiceTab === current.practiceTab &&
    top.libraryTab === current.libraryTab &&
    top.conceptId === current.conceptId
  ) {
    return stack;
  }
  const next = [...stack, current];
  return next.length > MAX_HISTORY ? next.slice(next.length - MAX_HISTORY) : next;
}

export function popViewHistory(
  stack: ViewHistoryEntry[],
  currentView: MainView,
  opts: { archived?: boolean; courseLocked?: boolean } = {},
): { target: ViewHistoryEntry; rest: ViewHistoryEntry[] } {
  const { archived = false, courseLocked = false } = opts;
  const allowed = (v: MainView) => {
    if (courseLocked && v !== 'mock' && v !== 'dashboard') return false;
    if (archived && !['dashboard', 'library', 'graph'].includes(v)) return false;
    return true;
  };
  let idx = stack.length - 1;
  while (idx >= 0) {
    const candidate = stack[idx];
    if (candidate.view !== currentView && allowed(candidate.view)) {
      return { target: candidate, rest: stack.slice(0, idx) };
    }
    idx--;
  }
  const fallbackView: MainView = currentView === 'dashboard' ? 'library' : 'dashboard';
  return {
    target: { view: allowed(fallbackView) ? fallbackView : 'dashboard' },
    rest: [],
  };
}

export function backTargetLabel(
  stack: ViewHistoryEntry[],
  currentView: MainView,
  lang: Lang,
  opts: { archived?: boolean; courseLocked?: boolean } = {},
): string {
  const { target } = popViewHistory(stack, currentView, opts);
  const zh = lang === 'zh';
  switch (target.view) {
    case 'dashboard': return zh ? '返回「今天」' : 'Back to Today';
    case 'library': return zh ? '返回「课程」' : 'Back to Courses';
    case 'practice': return zh ? '返回「复习」' : 'Back to Review';
    case 'graph': return zh ? '返回「知识图谱」' : 'Back to Knowledge Map';
    case 'tutor': return zh ? '返回「分步课堂」' : 'Back to Classroom';
    case 'mock': return zh ? '返回「模拟考场」' : 'Back to Mock Exam';
    case 'vision': return zh ? '返回「识图解题」' : 'Back to Vision Solver';
    default: return zh ? '返回' : 'Back';
  }
}
