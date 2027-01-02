import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { apiPost, studyApi, clearStudyCache, setExamLockedHandler } from '@/lib/api';
import { CitationScope } from '@/lib/citationScope';
import { AnimatePresence, MotionConfig } from 'motion/react';
import { useMotionTier } from '@/lib/prismMotion';
import { initPrismPointerEngine } from '@/lib/prismPointer';
import { playSound } from '@/lib/prismSound';
import { useStore, useWorkspace } from '@/lib/workspaceStore';
import type { useJobController } from '@/lib/useJobController';
import { useOverlayGuard } from '@/lib/overlayStack';
import { DialogSurface } from '@/components/ui/VaulDrawerShell';
import { markOnboardingDone } from '@/lib/v5Helpers';
import { toast } from '@/components/ui/sonner';
import { publishedTopic, type OutlineMap } from '@/lib/outlinePublication';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { StudentStart } from '@/components/StudentStart';
import { TeacherContext, useTeacherAccess } from '@/lib/teacher';
import { TEACHER_CONNECTION_CHANGED, type TeacherSettingsLike } from '@/lib/teacherSetup';
import LegalFreshness from '@/components/LegalFreshness';
import { WorkspacePanels } from '@/components/WorkspacePanels';
import { WorkspaceFrame } from '@/components/WorkspaceFrame';
import { DashboardView as DashboardViewComponent } from '@/views/DashboardView';
import { TutorView, PracticeView, VisionSolverView, GraphView, MockExamView, LibraryView, warmView } from '@/lib/viewModules';
import { friendlyError } from '@/lib/friendlyErrors';
import { bindShortcuts } from '@/lib/shortcuts';
import { sourceTextRegistry } from '@/lib/littleSource';
import { backTargetLabel, popViewHistory, pushViewHistory, type HistoryGraphMode, type ViewHistoryEntry } from '@/lib/viewHistory';
import { affectedCourse, clearTutorSessions, onLibraryChange, reconcileLibrary, UNDO_SNAPSHOT_KEY, type LibraryChange } from '@/lib/libraryState';
import type {
  BackupHealth, CoachMode, CourseInfo, DashboardResponse, ExamLockInfo, Lang, LensMeta, MainView, MediaItem,
  MockExam, OutlineResponse, PriorityItem, RemediationQueueResponse, ThemeName,
} from '@/lib/types';
import '@/styles/workspace.css';
import type { PracticeTab } from '@/views/PracticeView';
import type { PendingExam } from '@/views/MockExamView';
import type { GradingTier } from '@/components/preferences/modelPrivacy';

const AudioBriefModalContent = lazy(() => import('@/components/AudioBrief'));
const DashboardView = memo(DashboardViewComponent);
type WorkspaceProps = { jobs: ReturnType<typeof useJobController>; lang: Lang; theme: ThemeName; onTheme: (theme: ThemeName) => void; onToggleLang: () => void };

// Pocket uses CSS feedback only. Keep the motion runtime out of its entry bundle.
export default function DesktopWorkspace(props: WorkspaceProps) {
  const tier = useMotionTier();
  useEffect(() => initPrismPointerEngine(), []);
  return <MotionConfig reducedMotion={tier === 'standard' ? 'never' : 'always'}>
    <DesktopContent {...props} />
  </MotionConfig>;
}

function DesktopContent({ jobs, lang, theme, onTheme, onToggleLang }: WorkspaceProps) {
  const ui = useWorkspace();
  const hasOverlay = useOverlayGuard();
  const { resetJobs } = jobs;
  const [health, setHealth] = useState<BackupHealth | null>(null);
  const [undoId, setUndoId] = useState(() => sessionStorage.getItem(UNDO_SNAPSHOT_KEY));
  const [libraryTab, setLibraryTab] = useState<'courses' | 'backups' | 'trash'>('courses');
  const [plan, setPlan] = useState<PriorityItem[]>([]);
  const [sourceCard, setSourceCard] = useState<{ id: number; visit: number } | null>(null);
  const [trace, setTrace] = useState<{ id: number; questionId: number }>();
  const [openingPlan, setOpeningPlan] = useState(false);
  const [initialMedia, setInitialMedia] = useState<MediaItem | null>(null);
  const [initialImagePrompt, setInitialImagePrompt] = useState(false);
  const [briefModal, setBriefModal] = useState<{
    course: string; scope: string; conceptId?: number | null; conceptTitle?: string;
  } | null>(null);
  const [bootError, setBootError] = useState(false);
  const [libraryEpoch, setLibraryEpoch] = useState(0);
  const bootstrapEpoch = useRef(0);
  const planBusy = useRef(false);
  const zen = useStore(ui.zenMode);
  const isDesktopOnPhone = useStore(ui.mobileDesktopOverride);
  const zh = lang === 'zh';
  const [courses, setCourses] = useState<CourseInfo[]>([]);
  const [course, setCourse] = useState<string>(() => localStorage.getItem('cc_course') || '');
  const [showWelcome, setShowWelcome] = useState<boolean>(
    () => new URLSearchParams(window.location.search).get('welcome') === '1',
  );
  const [booting, setBooting] = useState(true);
  const [loadingDemo, setLoadingDemo] = useState(false);

  const [settings, setSettings] = useState<TeacherSettingsLike | null>(null);
  const settingsRequest = useRef(0);
  const lensesRequest = useRef(0);
  const [dashboard, setDashboard] = useState<DashboardResponse | null>(null);
  const [loadingDash, setLoadingDash] = useState(false);
  const [lenses, setLenses] = useState<LensMeta[]>([]);
  const [outline, setOutline] = useState<OutlineResponse | null>(null);
  const [view, setView] = useState<MainView>('dashboard');
  const [viewHistory, setViewHistory] = useState<ViewHistoryEntry[]>([]);
  const [selectedConceptId, setSelectedConceptId] = useState<number | null>(null);
  const currentTopic = useRef(selectedConceptId);
  currentTopic.current = selectedConceptId;
  const outlineRequest = useRef(0);
  const restoredTab = useRef(false);
  const [pendingSessionId, setPendingSessionId] = useState<number | null>(null);
  const [pendingExam, setPendingExam] = useState<PendingExam | null>(null);
  const [practiceSubTab, setPracticeSubTab] = useState<PracticeTab>('fsrs');
  const [graphState, setGraphState] = useState<{ mode: HistoryGraphMode; nodeId: number | null }>({ mode: 'repair', nodeId: null });
  const graphStateRef = useRef(graphState);
  graphStateRef.current = graphState;
  const pendingScrollY = useRef<number | null>(null);
  const routeToastIdsRef = useRef<Set<string | number>>(new Set());
  const prevRouteRef = useRef<string>('');

  const dismissRouteToasts = useCallback(() => {
    for (const id of routeToastIdsRef.current) toast.dismiss(id);
    routeToastIdsRef.current.clear();
  }, []);

  const showRouteToast = useCallback((kind: 'error' | 'info' | 'warning', message: string, id: string) => {
    routeToastIdsRef.current.add(id);
    toast[kind](message, { id });
  }, []);

  useEffect(() => {
    const key = `${course}:${view}`;
    if (prevRouteRef.current && prevRouteRef.current !== key) {
      dismissRouteToasts();
    }
    prevRouteRef.current = key;
  }, [course, view, dismissRouteToasts]);

  const recordHistory = useCallback((nextTarget: MainView | Partial<ViewHistoryEntry>) => {
    if (showWelcome) return;
    setViewHistory(stack => pushViewHistory(stack, {
      view,
      course,
      conceptId: selectedConceptId,
      practiceTab: practiceSubTab,
      libraryTab,
      graphMode: graphStateRef.current.mode,
      graphNodeId: graphStateRef.current.nodeId,
      scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
    }, nextTarget));
  }, [showWelcome, view, course, selectedConceptId, practiceSubTab, libraryTab]);

  // Monotonic data version triggers open GraphView / Tree auto-refresh (P1-04)
  const [dataVersion, setDataVersion] = useState(0);
  // Monotonic course request guard prevents stale cross-course responses (P1-03)
  const courseReqRef = useRef(0);
  const courseRequest = useRef<AbortController | null>(null);

  // Live hub counters & closed-exam locks
  const [dueCount, setDueCount] = useState(0);
  const [remediation, setRemediation] = useState<RemediationQueueResponse | null>(null);
  const remediationRequest = useRef(0);
  const [lockedExamMap, setLockedExamMap] = useState<Record<string, ExamLockInfo>>({});


  const activeCourse = useRef(course);


  const activeLockedExam = lockedExamMap[course] ?? null;
  const courseLocked = Boolean(activeLockedExam) || Boolean(dashboard?.locked);

  const selected = courses.find(c => c.name === course);
  const archived = selected?.status === 'archived';
  useEffect(() => {
    if (view !== 'dashboard' || !outline || courseLocked || archived || !window.requestIdleCallback) return;
    // Warm only the view code. Reading a lesson can record question exposure.
    const idle = window.requestIdleCallback(() => warmView('tutor'));
    return () => window.cancelIdleCallback(idle);
  }, [view, outline, courseLocked, archived]);

  useEffect(() => {
    if (booting || !selected?.scope_id || !outline || !selectedConceptId) return;
    try {
      if (!restoredTab.current) {
        restoredTab.current = true;
        const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
        const saved = JSON.parse(sessionStorage.getItem('naiwa.classroom') || 'null');
        if (navigation?.type === 'reload' && !showWelcome && !courseLocked && !archived &&
            saved?.scope === selected.scope_id && outline.concepts.some(c => c.id === saved.id)) {
          setSelectedConceptId(saved.id);
          setView('tutor');
          return;
        }
      }
      if (view === 'tutor' && !showWelcome && !courseLocked && !archived) {
        sessionStorage.setItem('naiwa.classroom', JSON.stringify({ scope: selected.scope_id, id: selectedConceptId }));
      } else sessionStorage.removeItem('naiwa.classroom');
    } catch { /* The persisted lesson is still available from the outline. */ }
  }, [booting, selected?.scope_id, selectedConceptId, outline, showWelcome, archived, courseLocked, view]);
  const inWorkspace = !showWelcome && (courses.length > 0 || view === 'library');
  const healthRequest = useRef(0);
  const showHealth = useCallback((value: BackupHealth) => {
    healthRequest.current++;
    setHealth(value);
  }, []);
  const loadHealth = useCallback(async () => {
    const request = ++healthRequest.current;
    try {
      const result = await studyApi.backupHealth();
      if (request === healthRequest.current) setHealth(result);
    } catch {
      if (request === healthRequest.current) setHealth(null);
    }
  }, []);
  useEffect(() => {
    if (!health?.checking) return;
    const timer = window.setTimeout(loadHealth, 1000);
    return () => window.clearTimeout(timer);
  }, [health, loadHealth]);
  useEffect(() => {
    if (health?.error_code) toast.warning(zh
      ? '每日备份未通过校验，请到「课程 → 时间机器」检查并重试。'
      : 'Daily backup could not be verified. Check and retry in Courses → Time machine.');
  }, [health?.error_code, zh]);
  useEffect(() => {
    void loadHealth();
    const visible = () => { if (!document.hidden) void loadHealth(); };
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  }, [loadHealth]);
  // Global 423 exam_locked handler: immediately lock course, close hint drawers & jump to exam
  const concealCourse = useCallback((targetCourse: string, exam: ExamLockInfo) => {
    setLockedExamMap(prev => ({ ...prev, [targetCourse]: exam }));
    if (activeCourse.current !== targetCourse) return;
    courseReqRef.current++;
    setLoadingDash(false);
    ui.study.clearCourse();
    sourceTextRegistry.clear();
    setDashboard(prev => prev && prev.course === targetCourse ? {
      ...prev, locked: true, due_cards: [], weak_points: [], weak_chains: [],
      recommended: null, resume: null, active_exam: exam,
    } : null);
    setOutline(null);
    ui.panel.set(null);
    ui.source.set(null);
    setPlan([]);
    setTrace(undefined);
    setInitialMedia(null);
    setInitialImagePrompt(false);
    setBriefModal(null);
    setDueCount(0);
    setRemediation(null);
    try {
      clearTutorSessions(targetCourse, sessionStorage);
    } catch {
      // Storage can be unavailable in a private window.
    }
  }, [ui]);

  const applyExamLock = useCallback(
    (targetCourse: string, exam: ExamLockInfo) => {
      concealCourse(targetCourse, exam);
      if (activeCourse.current !== targetCourse) return;
      ui.clock.sync(exam);
      setPendingExam(exam.exam_id);
      setView('mock');
      playSound('lock', true);
      toast.warning(
        lang === 'zh'
          ? `「${targetCourse}」处于闭卷考试锁定中，已跳转考场 #${exam.exam_id}`
          : `${targetCourse} is locked in closed exam #${exam.exam_id}`,
      );
    },
    [lang, concealCourse, ui],
  );

  useEffect(() => {
    setExamLockedHandler(applyExamLock);
    return () => setExamLockedHandler(null);
  }, [applyExamLock]);

  const loadLenses = useCallback(async () => {
    const request = ++lensesRequest.current;
    try {
      const res = await apiPost<{ lenses: LensMeta[] }>('lens_list');
      if (request === lensesRequest.current) setLenses(res.lenses ?? []);
    } catch {
      // non-fatal
    }
  }, []);

  const loadRemediation = useCallback(async (target: string) => {
    const request = ++remediationRequest.current;
    const context = courseReqRef.current;
    const result = await studyApi.remediationQueue(target).catch(() => null);
    if (request === remediationRequest.current && context === courseReqRef.current && target === activeCourse.current) {
      setRemediation(result);
    }
  }, []);

  const loadCourseContext = useCallback(async (target: string) => {
    if (!target) return;
    const ticket = ++courseReqRef.current;
    courseRequest.current?.abort();
    const { signal } = courseRequest.current = new AbortController();
    setLoadingDash(true);
    setRemediation(null);
    try {
      const dash = await studyApi.dashboard(target, { cram_24h_mode: ui.study.cram24h.get() }, signal);
      if (ticket !== courseReqRef.current || target !== activeCourse.current) return;
      setDashboard(dash);
      setBooting(false);
      ui.clock.sync(dash.active_exam);
      setDueCount(dash.due_count);
      if (dash.locked && dash.active_exam) {
        applyExamLock(target, dash.active_exam);
        return;
      }
      setLockedExamMap(prev => {
        if (!(target in prev)) return prev;
        const next = { ...prev };
        delete next[target];
        return next;
      });
      const request = ++outlineRequest.current;
      void loadRemediation(target);
      const result = await apiPost<OutlineResponse>('outline', { course: target }, undefined, signal);
      if (request !== outlineRequest.current || ticket !== courseReqRef.current || target !== activeCourse.current) return;
      setOutline(result);
      setSelectedConceptId(prev => publishedTopic(prev, result.concepts));
    } catch (err) {
      if (!signal.aborted && ticket === courseReqRef.current) toast.error(zh ? friendlyError(err).message : 'Could not load this course.');
    } finally {
      if (ticket === courseReqRef.current) setLoadingDash(false);
    }
  }, [applyExamLock, loadRemediation, ui, zh]);

  useEffect(() => ui.study.cram24h.subscribe(() => {
    if (course && activeCourse.current === course && !showWelcome) void loadCourseContext(course);
  }), [ui, course, showWelcome, loadCourseContext]);

  useEffect(() => {
    let pending: AbortController | undefined;
    function refreshConnection() {
      pending?.abort();
      pending = new AbortController();
      const request = ++settingsRequest.current;
      void studyApi.teacherSettings(pending.signal).then(value => {
        if (request === settingsRequest.current) setSettings(value);
      }).catch(() => { /* Keep the last confirmed settings on a transient failure. */ });
    }
    window.addEventListener(TEACHER_CONNECTION_CHANGED, refreshConnection);
    return () => {
      pending?.abort();
      window.removeEventListener(TEACHER_CONNECTION_CHANGED, refreshConnection);
    };
  }, []);

  const bootstrap = useCallback(async (preferred?: string) => {
    const ticket = ++bootstrapEpoch.current;
    setBootError(false);
    try {
      const syncModes = ui.coachModes.snapshot();
      const request = ++settingsRequest.current;
      void studyApi.teacherSettings().then(value => {
        if (request === settingsRequest.current) setSettings(value);
      }).catch(() => {
        if (request === settingsRequest.current) setSettings(null);
      });
      void loadLenses();
      const courseRes = await apiPost<{ courses: CourseInfo[] }>('courses');
      if (bootstrapEpoch.current !== ticket) return;
      const list = courseRes.courses ?? [];
      syncModes(list);
      setCourses(list);
      const candidate = preferred ?? activeCourse.current;
      const picked = list.find(c => c.name === candidate)?.name
        ?? list.find(c => c.status !== 'archived')?.name ?? list[0]?.name ?? '';
      activeCourse.current = picked;
      setCourse(picked);
      if (!picked) {
        localStorage.removeItem('cc_course');
        setOutline(null);
        setDashboard(null);
        setDueCount(0);
        return;
      }
      localStorage.setItem('cc_course', picked);
      await loadCourseContext(picked);
    } catch {
      if (bootstrapEpoch.current === ticket) setBootError(true);
    } finally {
      if (bootstrapEpoch.current === ticket) setBooting(false);
    }
  }, [ui, loadLenses, loadCourseContext]);

  useEffect(() => {
    void bootstrap();
    const controller = new AbortController();
    void jobs.reconnect((name, result) => {
      if (controller.signal.aborted) return;
      if (result.warning || result.error) toast.warning(result.warning || result.error);
      void bootstrap(activeCourse.current || name);
      setDataVersion(v => v + 1);
    }, controller.signal).catch(() => { /* A subsequent reload can reconnect. */ });
    return () => {
      controller.abort();
      bootstrapEpoch.current++;
      courseRequest.current?.abort();
      courseReqRef.current++;
      ui.panel.set(null);
      ui.source.set(null);
      ui.clock.sync(null);
      sourceTextRegistry.clear();
    };
  }, []);

  const resetCourseScopedState = useCallback((keepImporter = false) => {
    courseReqRef.current++;
    courseRequest.current?.abort();
    dismissRouteToasts();
    setViewHistory([]);
    ui.study.clearCourse();
    sourceTextRegistry.clear();
    setSelectedConceptId(null);
    setPendingSessionId(null);
    setPendingExam(null);
    setSourceCard(null);
    setPlan([]);
    setTrace(undefined);
    setInitialMedia(null);
    setInitialImagePrompt(false);
    setBriefModal(null);
    setPracticeSubTab('fsrs');
    setGraphState({ mode: 'repair', nodeId: null });
    if (!keepImporter || ui.panel.get()?.kind !== 'importer') ui.panel.set(null);
    ui.source.set(null);
    setOutline(null);
    setDashboard(null);
    setDueCount(0);
    setRemediation(null);
    setLoadingDash(false);
    ui.clock.sync(null);
  }, [ui]);

  const handleSelectCourse = useCallback(async (nextCourse: string, destination: 'dashboard' | 'library' = 'dashboard') => {
    if (!courses.some(c => c.name === nextCourse)) return;
    bootstrapEpoch.current++;
    resetCourseScopedState();
    activeCourse.current = nextCourse;
    setCourse(nextCourse);
    localStorage.setItem('cc_course', nextCourse);
    setView(destination);
    setShowWelcome(false);
    await loadCourseContext(nextCourse);
  }, [resetCourseScopedState, loadCourseContext, courses]);

  const navigate = useCallback((next: MainView, tab: 'courses' | 'backups' | 'trash' = 'courses') => {
    if (courseLocked && next !== 'mock' && next !== 'dashboard') return;
    if (!course && next !== 'library') return;

    // Transitional legacy route redirects into the 4 canonical lanes (#99):
    // - mock -> Review sub-tab ('mock') unless closed-exam locked
    // - graph -> Review sub-tab ('graph')
    // - vision -> Ask Teacher ('tutor') with image-attach prompt
    if (next === 'mock' && !courseLocked) {
      if (archived) return;
      recordHistory({ view: 'practice', practiceTab: 'mock' });
      setTrace(undefined);
      setInitialMedia(null);
      setInitialImagePrompt(false);
      setPlan([]);
      setPracticeSubTab('mock');
      setShowWelcome(false);
      setView('practice');
      return;
    }
    if (next === 'graph') {
      recordHistory({ view: 'practice', practiceTab: 'graph' });
      setInitialMedia(null);
      setInitialImagePrompt(false);
      setPlan([]);
      setPracticeSubTab('graph');
      setShowWelcome(false);
      setView('practice');
      return;
    }
    if (next === 'vision') {
      if (archived) return;
      recordHistory('tutor');
      setTrace(undefined);
      setInitialImagePrompt(true);
      setShowWelcome(false);
      setView('tutor');
      return;
    }
    if (archived && !['dashboard', 'library'].includes(next)) {
      if (next === 'practice') {
        recordHistory({ view: 'practice', practiceTab: 'graph' });
        setPracticeSubTab('graph');
        setShowWelcome(false);
        setView('practice');
      }
      return;
    }

    const nextPracticeTab = next === 'practice' ? (archived ? 'graph' : (view === 'practice' ? practiceSubTab : 'fsrs')) : undefined;
    recordHistory(nextPracticeTab ? { view: next, practiceTab: nextPracticeTab } : next);
    setTrace(undefined);
    if (next === 'library') setLibraryTab(tab);
    if (next !== 'tutor') { setInitialMedia(null); setInitialImagePrompt(false); }
    if (next !== 'practice') { setSourceCard(null); setPlan([]); }
    else {
      if (view !== 'practice') setPlan([]);
      if (archived) setPracticeSubTab('graph');
      else if (practiceSubTab === 'mock' || practiceSubTab === 'graph') setPracticeSubTab('fsrs');
    }
    if (next === 'dashboard' && course) {
      setDashboard(null);
      void loadCourseContext(course);
    }
    setShowWelcome(false);
    setView(next);
  }, [course, courseLocked, archived, loadCourseContext, view, practiceSubTab, recordHistory]);

  const handlePracticeSubTabChange = useCallback((nextTab: PracticeTab) => {
    if (nextTab === practiceSubTab) return;
    recordHistory({ view: 'practice', practiceTab: nextTab });
    setPracticeSubTab(nextTab);
    if (nextTab !== 'graph') setTrace(undefined);
  }, [practiceSubTab, recordHistory]);

  const handleBack = useCallback(() => {
    if (courseLocked) return;
    const { target, rest } = popViewHistory(viewHistory, view, {
      archived,
      courseLocked,
      currentEntry: {
        view,
        practiceTab: practiceSubTab,
        libraryTab,
        graphMode: graphStateRef.current.mode,
        graphNodeId: graphStateRef.current.nodeId,
        conceptId: selectedConceptId,
      },
    });
    setViewHistory(rest);
    setTrace(undefined);
    setInitialMedia(null);
    setInitialImagePrompt(false);
    if (target.view === 'library' && target.libraryTab) setLibraryTab(target.libraryTab);
    if (target.view === 'practice') {
      setPlan([]);
      setPracticeSubTab(target.practiceTab ?? (archived ? 'graph' : 'fsrs'));
      if (target.graphMode) {
        setGraphState({ mode: target.graphMode, nodeId: target.graphNodeId ?? null });
      }
    } else if (target.view === 'graph') {
      setPracticeSubTab('graph');
      if (target.graphMode) {
        setGraphState({ mode: target.graphMode, nodeId: target.graphNodeId ?? null });
      }
    } else {
      setSourceCard(null);
      setPlan([]);
    }
    if (target.view === 'tutor' && target.conceptId != null) {
      setSelectedConceptId(target.conceptId);
    }
    if (target.view === 'dashboard' && course) {
      setDashboard(null);
      void loadCourseContext(course);
    }
    if (typeof target.scrollY === 'number') {
      pendingScrollY.current = target.scrollY;
    }
    setShowWelcome(false);
    setView(target.view === 'graph' ? 'practice' : target.view === 'mock' && !courseLocked ? 'practice' : target.view);
  }, [viewHistory, view, archived, courseLocked, course, practiceSubTab, libraryTab, selectedConceptId, loadCourseContext]);

  useEffect(() => {
    const go = (next: MainView) => hasOverlay() ? false : navigate(next);
    const search = () => {
      if (!course || !inWorkspace || hasOverlay() || courseLocked) return false;
      ui.panel.set({ kind: 'command' });
    };
    return bindShortcuts({
      F1: () => { if (!courseLocked) ui.manualOpen.set(true); },
      'Mod+K': search, 'Mod+/': search,
      Esc: () => {
        if (hasOverlay() || !ui.zenMode.get()) return false;
        ui.zenMode.set(false);
      },
      // Sequential 4-lane shortcuts (#84, #99): Alt+1 Today, Alt+2 Ask Teacher, Alt+3 Review, Alt+4 Courses
      'Alt+1': () => go('dashboard'),
      'Alt+2': () => go('tutor'),
      'Alt+3': () => go('practice'),
      'Alt+4': () => go('library'),
    });
  }, [course, inWorkspace, courseLocked, ui, hasOverlay, navigate]);

  useLayoutEffect(() => {
    const targetY = pendingScrollY.current;
    pendingScrollY.current = null;
    if (targetY != null) {
      const frame = window.requestAnimationFrame(() => window.scrollTo({ top: targetY, behavior: 'instant' }));
      return () => window.cancelAnimationFrame(frame);
    } else {
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
  }, [course, view, practiceSubTab, showWelcome]);

  const handleGoHome = () => {
    if (courseLocked) return;
    ui.zenMode.set(false);
    setShowWelcome(true);
  };

  const handleChangeCoachMode = useCallback((next: CoachMode) => {
    void ui.coachModes.change(course, next).catch((err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    });
  }, [course, ui]);

  const startDemo = useCallback(async (name: 'Atlas' | 'Sentinel') => {
    warmView('tutor');
    setLoadingDemo(true);
    try {
      if (name === 'Atlas') {
        // Zero-account instant local trial (<60s) via studyApi.sampleTrial() (#62)
        const trial = await studyApi.sampleTrial();
        resetCourseScopedState();
        ui.panel.set(null);
        markOnboardingDone();
        setShowWelcome(false);
        await bootstrap('Atlas');
        if (activeCourse.current !== 'Atlas') return;
        if (trial?.session?.concept_id) setSelectedConceptId(trial.session.concept_id);
        if (trial?.session?.id) setPendingSessionId(trial.session.id);
        setView('tutor');
        playSound('crystal');
        toast.success(lang === 'zh' ? '数学示例课（Atlas）已在本机打开，可直接点开原文出处并追问' : 'Atlas offline trial ready — click any source or ask a question');
        return;
      }
      const result = await apiPost<Record<string, {
        existing?: boolean;
        sample?: { concept_id: number; page_id: number; question_id: number };
      }>>('demo', { course: name });
      resetCourseScopedState();
      ui.panel.set(null);
      markOnboardingDone();
      setShowWelcome(false);
      await bootstrap(name);
      if (activeCourse.current !== name) return;
      const sample = result[name]?.sample;
      if (sample) setSelectedConceptId(sample.concept_id);
      setView('tutor');
      playSound('crystal');
      toast.success(result[name]?.existing
        ? lang === 'zh' ? `${name} 已存在，保留原课程` : `Opened existing course ${name}`
        : lang === 'zh' ? `${name} 示例课已就绪` : `${name} demo ready`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(
        /personal course|already uses/i.test(msg)
          ? (lang === 'zh' ? '你已有同名个人课「Atlas」，为避免覆盖未替换。' : 'A personal course named Atlas already exists and was kept untouched.')
          : msg,
      );
    } finally {
      setLoadingDemo(false);
    }
  }, [resetCourseScopedState, ui, bootstrap, lang]);

  const handleStartAtlasDemo = useCallback(() => startDemo('Atlas'), [startDemo]);
  const handleStartSentinelDemo = useCallback(() => startDemo('Sentinel'), [startDemo]);

  const listRequest = useRef(0);
  const loadCoursesOnly = useCallback(async () => {
    const ticket = ++listRequest.current;
    const epoch = bootstrapEpoch.current;
    try {
      const syncModes = ui.coachModes.snapshot();
      const courseRes = await apiPost<{ courses: CourseInfo[] }>('courses');
      if (epoch !== bootstrapEpoch.current || ticket !== listRequest.current) return;
      syncModes(courseRes.courses ?? []);
      setCourses(courseRes.courses ?? []);
    } catch (err) {
      toast.error(friendlyError(err).message);
    }
  }, [ui]);

  const changeLibrary = useCallback(async (change: LibraryChange, remote = false) => {
    const before = activeCourse.current;
    const full = change.kind === 'restore' && change.course === null;
    if (remote && !full && before && affectedCourse(change) !== before) {
      // A different tab edited a different course. Keep this tab's live answer,
      // selection, panel, exam clock and scroll position intact.
      await reconcileLibrary(change, true);
      await Promise.all([loadCoursesOnly(), loadHealth()]);
      return;
    }
    const requested = change.kind === 'rename' && before === change.previous ? change.course
      : change.kind === 'delete' && before === change.course ? '' : full ? '' : before;
    bootstrapEpoch.current++;
    resetCourseScopedState();
    clearStudyCache();
    setLockedExamMap({});
    ui.completion.set(null);
    if (full) {
      activeCourse.current = '';
      ui.study.resetLibrary();
      ui.coachModes.reset();
      resetJobs();
      setUndoId(change.undoId ?? null);
      setLibraryTab('backups');
    } else if (change.kind === 'restore') setLibraryTab('courses');
    ui.zenMode.set(false);
    setLibraryEpoch(n => n + 1);
    setDataVersion(n => n + 1);
    setCourses([]);
    setShowWelcome(false);
    setView('library');
    setCourse(requested);
    activeCourse.current = requested;
    const priorScope = courses.find(c => c.name === affectedCourse(change))?.scope_id;
    const storage = !remote && (full || (priorScope && ['delete', 'restore'].includes(change.kind)))
      ? import('@/lib/drawingStore').then(m => m.forgetDrawings(full ? undefined : priorScope)).catch(() => false)
      : undefined;
    const { incomplete } = await reconcileLibrary(change, remote);
    if (incomplete || await storage === false) toast.warning(zh ? '学习库已更新，但本浏览器未能完全更新本地存储。请检查离线数据。'
      : 'Library updated. Browser storage was not fully updated. Check offline data.');
    await Promise.all([bootstrap(requested), loadHealth()]);
  }, [ui, zh, bootstrap, courses, loadHealth, loadCoursesOnly, resetCourseScopedState, resetJobs]);

  useEffect(() => onLibraryChange(change => { void changeLibrary(change, true); }), [changeLibrary]);

  const clearDemo = useCallback(async (name: string) => {
    if (!courses.some(c => c.name === name && c.is_demo)) return;
    if (!window.confirm(zh ? '将示例课「' + name + '」移到回收站？7 天内可以恢复。'
      : 'Move demo “' + name + '” to trash? You can recover it for 7 days.')) return;
    try {
      await studyApi.deleteCourse(name, name);
      await changeLibrary({ kind: 'delete', course: name });
      setLibraryTab('trash');
    } catch (err) { toast.error(friendlyError(err).message); }
  }, [changeLibrary, courses, zh]);

  const handleStartPracticeForConcept = useCallback(async (conceptId: number) => {
    try {
      await studyApi.practice(course, conceptId, { lang, ...ui.study.drillOptions() });
      if (activeCourse.current !== course) return;
      recordHistory('practice');
      setPlan([]);
      setPracticeSubTab('drill');
      setView('practice');
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const isNoCoverage = /未覆盖|No coverage|No material/i.test(raw);
      showRouteToast(
        isNoCoverage ? 'info' : 'error',
        isNoCoverage
          ? (zh ? '本节本地题库暂无配套题，可先看讲义、让 AI 出随堂题，或去「复习」练习其他题目。' : 'No local practice questions for this topic yet. Try AI quick check or the Review queue.')
          : raw,
        'route-practice-coverage',
      );
    }
  }, [course, lang, ui, zh, recordHistory, showRouteToast]);

  const handleJumpToConcept = useCallback((conceptId: number) => {
    recordHistory('tutor');
    setSelectedConceptId(conceptId);
    setPendingSessionId(null);
    setView('tutor');
    setShowWelcome(false);
  }, [recordHistory]);

  const handleResumeStudy = useCallback((kind: 'practice' | 'tutor' | 'review', targetId: number) => {
    if (kind === 'tutor') {
      recordHistory('tutor');
      setPendingSessionId(targetId);
      setView('tutor');
    } else if (kind === 'practice') {
      recordHistory('practice');
      setPracticeSubTab('drill');
      setView('practice');
    } else {
      recordHistory('practice');
      setPracticeSubTab('fsrs');
      setView('practice');
    }
    setShowWelcome(false);
  }, [recordHistory]);

  // An exam opened in another tab must also cover a visible canvas or reader.
  // Re-read the server decision rather than trusting a broadcast as authority.
  useEffect(() => {
    if (!course || !selected) return;
    let live = true;
    const check = async () => {
      if (document.hidden && !bus) return;
      try {
        const result = await apiPost<{ exam: ExamLockInfo | null; scope_id: string }>('exam_lock', { course });
        if (!live || activeCourse.current !== course) return;
        if (result.scope_id !== selected.scope_id) {
          await changeLibrary({ kind: 'restore', course }, true);
        } else if (result.exam && !courseLocked) {
          clearStudyCache(course);
          applyExamLock(course, result.exam);
        } else if (!result.exam && courseLocked) void loadCourseContext(course);
      } catch { /* The next request also enforces the server gate. */ }
    };
    const bus = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('naiwa-exam') : null;
    if (bus) bus.onmessage = event => { if (event.data === course) void check(); };
    window.addEventListener('focus', check);
    return () => {
      live = false;
      bus?.close();
      window.removeEventListener('focus', check);
    };
  }, [course, selected, courseLocked, applyExamLock, loadCourseContext, changeLibrary]);

  const handleExamStateChanged = useCallback(
    (exam: MockExam | null, tier: GradingTier = 'local') => {
      if (!exam || exam.course !== activeCourse.current) return;
      ui.clock.sync(exam.status === 'active' ? exam : null);
      if (exam.mode === 'closed' && typeof BroadcastChannel !== 'undefined') {
        const bus = new BroadcastChannel('naiwa-exam');
        bus.postMessage(exam.course);
        bus.close();
      }
      if (exam.status === 'active' && exam.mode === 'closed') {
        // Locking hides the entire Review lane, including its embedded exam.
        if (view === 'practice') {
          setPendingExam({ paper: exam, tier });
          setView('mock');
        }
        concealCourse(exam.course, {
          exam_id: exam.exam_id,
          mode: 'closed',
          deadline: exam.deadline,
          remaining_seconds: exam.remaining_seconds,
        });
      } else if (exam.status === 'submitted') {
        setLockedExamMap((prev) => {
          if (!(exam.course in prev)) return prev;
          const next = { ...prev };
          delete next[exam.course];
          return next;
        });
        loadCourseContext(exam.course);
      }
    },
    [loadCourseContext, concealCourse, ui, view],
  );

  const refreshDashboard = useCallback(async () => {
    setDataVersion(v => v + 1);
    await loadCourseContext(course);
  }, [course, loadCourseContext]);
  const resumeExam = useCallback((id: number) => {
    if (courseLocked) {
      setPendingExam(id);
      setView('mock');
      return;
    }
    recordHistory({ view: 'practice', practiceTab: 'mock' });
    setPendingExam(id);
    setPracticeSubTab('mock');
    setView('practice');
  }, [courseLocked, recordHistory]);
  const openLens = useCallback((lensId: string, opts?: {
    conceptId?: number | null; questionId?: number | null; topic?: string;
    autoRun?: boolean; onUse?: () => void;
  }) => ui.panel.set({ kind: 'lens', target: {
    lensId, conceptId: opts?.conceptId ?? null, questionId: opts?.questionId ?? null, topic: opts?.topic,
    autoRun: opts?.autoRun, onUse: opts?.onUse,
  } }), [ui]);
  const openReview = useCallback((tab: PracticeTab = 'fsrs') => {
    if (courseLocked || archived) return;
    recordHistory('practice');
    setPlan([]);
    setPracticeSubTab(tab);
    setView('practice');
    setShowWelcome(false);
  }, [courseLocked, archived, recordHistory]);
  useEffect(() => {
    function reviewSource(event: Event) {
      const detail = (event as CustomEvent<{ course: string; cardId: number; scopeId: string }>).detail;
      if (courseLocked || archived || detail.course !== course || detail.scopeId !== selected?.scope_id || !Number.isSafeInteger(detail.cardId)) return;
      ui.source.set(null);
      ui.panel.set(null);
      setSourceCard(prev => ({ id: detail.cardId, visit: (prev?.visit ?? 0) + 1 }));
      openReview();
    }
    document.addEventListener('naiwa:review-card', reviewSource);
    return () => document.removeEventListener('naiwa:review-card', reviewSource);
  }, [course, selected, archived, courseLocked, ui, openReview]);
  const openTutor = useCallback(() => {
    recordHistory('tutor');
    setView('tutor');
  }, [recordHistory]);
  const openMock = useCallback(() => {
    if (courseLocked) {
      setView('mock');
      return;
    }
    recordHistory({ view: 'practice', practiceTab: 'mock' });
    setPracticeSubTab('mock');
    setView('practice');
  }, [courseLocked, recordHistory]);
  const handleOpenAudioBrief = useCallback((opts?: { conceptId?: number | null }) => {
    if (!course || courseLocked) return;
    const scope = courses.find(c => c.name === course)?.scope_id ?? '';
    if (!scope) {
      toast.info(zh ? '当前课程尚未生成速听索引。' : 'Audio brief is not ready for this course yet.');
      return;
    }
    const cid = opts?.conceptId ?? null;
    const title = cid != null ? outline?.concepts.find(c => c.id === cid)?.title : undefined;
    setBriefModal({ course, scope, conceptId: cid, conceptTitle: title });
  }, [course, courseLocked, courses, outline, zh]);
  const consumeSession = useCallback(() => setPendingSessionId(null), []);
  // Lightweight outline & badge refresh that never disrupts active classroom view or resets to Today.
  const refreshOutline = useCallback(async (idMap?: OutlineMap) => {
    if (!course || activeCourse.current !== course) return;
    const target = course;
    const request = ++outlineRequest.current;
    const context = courseReqRef.current;
    try {
      const nextOutline = await apiPost<OutlineResponse>('outline', { course: target }, undefined, new AbortController().signal);
      if (activeCourse.current !== target || context !== courseReqRef.current || request !== outlineRequest.current) return;
      const previous = currentTopic.current;
      const next = publishedTopic(previous, nextOutline.concepts, idMap);
      setOutline(nextOutline);
      setSelectedConceptId(prev => publishedTopic(prev, nextOutline.concepts, idMap));
      if (idMap && previous != null && (next !== previous || idMap[previous]?.length > 1)) {
        const title = nextOutline.concepts.find(c => c.id === next)?.title;
        toast.info(title ? (zh ? `原考点已调整，请核对当前考点「${title}」` : `Topic changed. Review “${title}”.`)
          : (zh ? '新目录暂无考点。' : 'No topics in the new outline.'));
      }
      void loadRemediation(target);
    } catch (error) {
      if (idMap) throw error;
      // Keep the current classroom view intact on background refresh errors.
    }
  }, [course, loadRemediation, zh]);
  const dataChanged = useCallback(() => setDataVersion(v => v + 1), []);
  const openMemory = useCallback(() => ui.panel.set({ kind: 'memory' }), [ui]);
  const openBridge = useCallback((prompt: string, title: string) => ui.panel.set({ kind: 'bridge', prompt, title }), [ui]);
  const openSettings = useCallback(() => ui.panel.set({ kind: 'settings' }), [ui]);
  const showPage = useCallback((pageId: number, cite = '', quote?: string) => ui.source.set({ pageId, cite, quote }), [ui]);
  const showLibraryPage = useCallback(async (target: string, pageId: number, cite?: string, quote?: string) => {
    if (!courses.some(item => item.name === target) || courseLocked) return;
    if (activeCourse.current !== target) {
      const switching = handleSelectCourse(target, 'library');
      const ticket = courseReqRef.current;
      await switching;
      if (ticket !== courseReqRef.current || target !== activeCourse.current) return;
    }
    showPage(pageId, cite, quote);
  }, [courses, courseLocked, handleSelectCourse, showPage]);
  const { runAsyncJob, runIndexJob, completeSet } = jobs;

  const openPlan = useCallback(async (queue: PriorityItem[]) => {
    if (planBusy.current || archived || courseLocked) return;
    const current = queue[0];
    if (!current) {
      setPlan([]);
      navigate('dashboard');
      completeSet();
      return;
    }
    if (current.question_id === null) {
      setPlan(queue);
      if (current.card_id) {
        setPracticeSubTab('fsrs');
        setView('practice');
      } else if (current.concept_id) handleJumpToConcept(current.concept_id);
      else showPage(current.page_id);
      window.scrollTo({ top: 0, behavior: 'instant' });
      return;
    }
    const epoch = courseReqRef.current;
    setOpeningPlan(true);
    planBusy.current = true;
    try {
      const res = await studyApi.drill(course, current.question_id, current.concept_id, {
        lang, cram_24h_mode: ui.study.cram24h.get(),
      });
      if (epoch !== courseReqRef.current || activeCourse.current !== course) return;
      if (res.id !== current.question_id) throw new Error('Unexpected question');
      setPlan(queue);
      setPracticeSubTab('drill');
      setView('practice');
      window.scrollTo({ top: 0, behavior: 'instant' });
    } catch (err) {
      if (epoch !== courseReqRef.current) return;
      if (current.concept_id && err instanceof Error && /explanation check/.test(err.message)) {
        handleJumpToConcept(current.concept_id);
        toast.info(zh ? '请先完成这道题的分步讲解。' : 'Complete the guided check first.');
      } else toast.error(zh ? '此题暂不可用，请刷新计划后重试。' : 'Refresh the plan before trying this question again.');
    } finally {
      planBusy.current = false;
      setOpeningPlan(false);
    }
  }, [archived, courseLocked, course, lang, zh, ui, navigate, handleJumpToConcept, showPage, completeSet]);

  const openLanPairing = useCallback(() => ui.panel.set({ kind: 'lanPairing' }), [ui]);
  const openGraphForCourse = useCallback(async (targetCourse?: string, mode: 'repair' | 'mindmap' = 'repair') => {
    if (targetCourse && targetCourse !== course) {
      const switching = handleSelectCourse(targetCourse);
      const ticket = courseReqRef.current;
      await switching;
      // Guard against rapid course switch while awaiting (#56)
      if (ticket !== courseReqRef.current || activeCourse.current !== targetCourse) return;
    } else {
      recordHistory({ view: 'practice', practiceTab: 'graph', graphMode: mode });
    }
    setTrace(undefined);
    setGraphState({ mode, nodeId: null });
    setPracticeSubTab('graph');
    setView('practice');
    setShowWelcome(false);
  }, [course, handleSelectCourse, recordHistory]);
  const currentConceptTitle = view === 'tutor'
    ? outline?.concepts.find(c => c.id === selectedConceptId)?.title
    : undefined;
  const focus = plan[0];
  const dashboardLocked = courseLocked && view !== 'dashboard' && view !== 'mock';
  const visible = inWorkspace && !bootError;
  const teacher = useTeacherAccess(settings, lang);
  return (
    <TeacherContext.Provider value={teacher}>
    <CitationScope course={courseLocked ? '' : course} onOpenPage={showPage}>
    <WorkspaceFrame courses={courses} course={course} lang={lang} theme={theme} onTheme={onTheme}
      onRefreshCourses={loadCoursesOnly}
      onToggleLang={onToggleLang} zen={zen} health={health} onSelectCourse={handleSelectCourse} onNavigate={navigate}
      onBack={handleBack} canBack={viewHistory.length > 0}
      backLabel={backTargetLabel(viewHistory, view, lang, {
        archived,
        courseLocked,
        currentEntry: { view, practiceTab: practiceSubTab, libraryTab, graphMode: graphState.mode, graphNodeId: graphState.nodeId, conceptId: selectedConceptId },
      })}
      onHome={handleGoHome} view={view} onChangeCoachMode={handleChangeCoachMode}
      onChangeStudyMode={async study_mode => {
        await apiPost('study_settings', { course, study_mode });
        setCourses(list => list.map(c => c.name === course ? { ...c, study_mode } : c));
        if (activeCourse.current !== course) return;
        setPendingSessionId(null);
        setPlan([]);
        await loadCourseContext(course);
      }}
      dueCount={dueCount} remediationCount={remediation?.due_count ?? 0} sectionTitle={currentConceptTitle}
      onOpenReview={openReview}
      modelStatus={teacher.ready ? teacher.destination : teacher.status}
      modelReady={teacher.ready}
      connection={teacher.connection}
      courseLocked={courseLocked} archived={archived}
      onPocket={isDesktopOnPhone ? () => ui.mobileDesktopOverride.set(false) : undefined}
      inWorkspace={visible} jobs={jobs}>
      <div data-drawer-canvas>
        <main id="study-content" tabIndex={-1}>
          <ErrorBoundary fallbackTitle={zh ? '页面加载失败' : 'This view could not load'} onReset={() => {
            resetCourseScopedState();
            setView('dashboard');
            void bootstrap();
          }}>
            <div
              key={booting ? 'boot' : !visible ? 'welcome' : view === 'library' ? 'library' : course + ':' + view + ':' + libraryEpoch}
              className="nw-view"
              data-view={visible ? view : 'welcome'}
            >
              <Suspense fallback={<div className="nw-loading" role="status">{zh ? '正在加载…' : 'Loading…'}</div>}>
                {booting || dashboardLocked ? <div className="nw-loading" role="status">NaiWa Coach</div>
                : bootError ? <div className="nw-loading" role="alert">
                  {zh ? '未能连接本地学习库。' : 'Could not reach the local library.'}
                  <button className="nw-btn" onClick={() => void bootstrap()}>{zh ? '重新连接' : 'Reconnect'}</button>
                </div> : !visible ? (
                  <StudentStart theme={theme} lang={lang} loadingDemo={loadingDemo}
                    hasAtlasDemo={courses.some(c => c.is_demo && c.name === 'Atlas')}
                    onStartDemo={handleStartAtlasDemo} onStartSentinel={handleStartSentinelDemo}
                    onOpenImport={selection => ui.panel.set({ kind: 'importer', tab: 'import', selection })}
                    onReplayOnboarding={() => ui.panel.set({ kind: 'onboarding' })}
                    onLibrary={() => navigate('library')} onContinue={course ? () => navigate('dashboard') : undefined} />
                ) : view === 'library' ? (
                  <LibraryView onOpenPage={showLibraryPage} courses={courses} course={course} health={health} onHealth={showHealth}
                    onRefreshCourses={loadCoursesOnly}
                    undoId={undoId} onStudy={handleSelectCourse} onOpenGraph={openGraphForCourse}
                    onOpenLanPairing={openLanPairing} onRunAsyncJob={runAsyncJob}
                    onChange={changeLibrary} initialTab={libraryTab} onTabChange={setLibraryTab} lang={lang} />
                ) : view === 'dashboard' ? (
                  <>
                  {course && !courseLocked && !archived && <LegalFreshness key={course + ':' + dataVersion}
                    course={course} lang={lang} onChange={() => void refreshOutline()} />}
                  <DashboardView course={course} courses={courses} remediation={remediation} dashboard={dashboard}
                    loading={loadingDash} loadingDemo={loadingDemo} outline={outline} dataVersion={dataVersion} onRefresh={refreshDashboard}
                    onSelectCourse={handleSelectCourse} onSelectConcept={handleJumpToConcept}
                    onResumeStudy={handleResumeStudy} onResumeExam={resumeExam} onRunLens={openLens}
                    onJumpToFsrs={openReview} onJumpToTutor={openTutor} onOpenMock={openMock}
                    onStartDemo={handleStartAtlasDemo}
                    onCoursesChanged={loadCoursesOnly} onPlan={openPlan} openingPlan={openingPlan}
                    onManage={() => navigate('library')} lang={lang} />
                  </>
                ) : view === 'tutor' ? (
                  <TutorView
                    onIntakeSaved={intake => setCourses(list => list.map(c => c.name === course ? { ...c, exam: intake.exam, intake } : c))}
                    key={selected?.study_mode ?? 'cram'}
                    onLiveActivityChange={ui.liveActivity.set}
                    course={course}
                    scopeId={selected?.scope_id ?? ''}
                    outline={outline}
                    lenses={lenses}
                    dataVersion={dataVersion}
                    onChangeCoachMode={handleChangeCoachMode}
                    selectedConceptId={selectedConceptId}
                    topicPlan={focus && !focus.question_id && !focus.card_id && focus.concept_id === selectedConceptId
                      ? { firstStepOnly: focus.first_step_only, minutes: focus.minutes, remaining: plan.length - 1,
                        busy: openingPlan, next: () => void openPlan(plan.slice(1)) } : undefined}
                    pendingSessionId={pendingSessionId}
                    onPendingSessionConsumed={consumeSession}
                    onSelectConcept={setSelectedConceptId}
                    onRefreshOutline={refreshOutline}
                    onDataChanged={dataChanged}
                    onStartPracticeForConcept={handleStartPracticeForConcept}
                    onJumpToFsrs={() => openReview('fsrs')}
                    onOpenGraph={() => void openGraphForCourse()}
                    onOpenLanPairing={openLanPairing}
                    onOpenAudioBrief={handleOpenAudioBrief}
                    initialMedia={initialMedia}
                    onInitialMediaConsumed={() => setInitialMedia(null)}
                    initialImagePrompt={initialImagePrompt}
                    onOpenMemory={openMemory}
                    onRunLens={openLens}
                    onDueCountChange={setDueCount}
                    onRunAsyncJob={runAsyncJob}
                    onRunIndexJob={runIndexJob}
                    onOpenBridge={openBridge}
                    onOpenSettings={openSettings}
                    settings={settings}
                    lang={lang}
                  />
                ) : view === 'practice' ? (
                  <PracticeView
                    key={course + ':' + (focus?.question_id ?? ('card-' + (focus?.card_id ?? sourceCard?.id ?? 0) + ':' + (sourceCard?.visit ?? 0)))}
                    scopeId={selected?.scope_id ?? ''}
                    outline={outline}
                    initialCardId={sourceCard?.id}
                    onTrace={(id, questionId) => {
                      recordHistory({ view: 'practice', practiceTab: 'graph' });
                      setTrace({ id, questionId });
                      setGraphState({ mode: 'trace', nodeId: id });
                      setSourceCard(null);
                      setPlan([]);
                      setPracticeSubTab('graph');
                      window.scrollTo({ top: 0, behavior: 'instant' });
                    }}
                    cardPlan={focus && !focus.question_id && focus.card_id ? {
                      id: focus.card_id, firstStepOnly: focus.first_step_only, minutes: focus.minutes, remaining: plan.length - 1,
                    } : undefined}
                    planBusy={openingPlan}
                    closedBook={selected?.mode === 'closed'}
                    onProgress={dataChanged}
                    focusPlan={focus?.question_id ? { questionId: focus.question_id, firstStepOnly: focus.first_step_only, minutes: focus.minutes, remaining: plan.length - 1 } : null}
                    onPlanNext={() => void openPlan(plan.slice(1))}
                    course={course}
                    initialSubTab={practiceSubTab}
                    onSubTabChange={handlePracticeSubTabChange}
                    onDueCountChange={setDueCount}
                    onJumpToConcept={handleJumpToConcept}
                    onOpenMock={archived ? undefined : () => handlePracticeSubTabChange('mock')}
                    onOpenGraph={() => handlePracticeSubTabChange('graph')}
                    embeddedMock={archived ? undefined : (
                      <MockExamView
                        course={course}
                        pendingExam={pendingExam}
                        onPendingExamConsumed={() => setPendingExam(current => current === pendingExam ? null : current)}
                        settings={settings}
                        onRunAsyncJob={runAsyncJob}
                        onExamStateChanged={handleExamStateChanged}
                        onOpenPage={showPage}
                        onJumpToConcept={handleJumpToConcept}
                        onJumpToFsrs={openReview}
                        onRunLens={openLens}
                        lang={lang}
                      />
                    )}
                    embeddedGraph={(
                      <GraphView
                        initialTraceId={trace?.id}
                        initialTraceQuestionId={trace?.questionId}
                        initialMode={graphState.mode}
                        initialFocusId={graphState.nodeId}
                        onStateChange={setGraphState}
                        settings={settings}
                        jobs={jobs}
                        archived={archived}
                        onPlan={openPlan}
                        openingPlan={openingPlan}
                        course={course}
                        dataVersion={dataVersion}
                        onSelectConceptForTutor={handleJumpToConcept}
                        lang={lang}
                      />
                    )}
                    onRunLens={openLens}
                    onRunAsyncJob={runAsyncJob}
                    onOpenSettings={openSettings}
                    lang={lang}
                  />
                ) : view === 'vision' ? (
                  <VisionSolverView
                    initialMedia={initialMedia}
                    course={course}
                    outline={outline}
                    settings={settings}
                    onRunAsyncJob={runAsyncJob}
                    onOpenPage={showPage}
                    onOpenSettings={openSettings}
                    onJumpToFsrs={openReview}
                    lang={lang}
                  />
                ) : view === 'graph' ? (
                  <GraphView initialTraceId={trace?.id} initialTraceQuestionId={trace?.questionId}
                    initialMode={graphState.mode} initialFocusId={graphState.nodeId} onStateChange={setGraphState}
                    settings={settings} jobs={jobs}
                    archived={archived} onPlan={openPlan} openingPlan={openingPlan}
                    course={course}
                    dataVersion={dataVersion}
                    onSelectConceptForTutor={handleJumpToConcept}
                    lang={lang}
                  />
                ) : (
                  <MockExamView
                    course={course}
                    pendingExam={pendingExam}
                    onPendingExamConsumed={() => setPendingExam(current => current === pendingExam ? null : current)}
                    settings={settings}
                    onRunAsyncJob={runAsyncJob}
                    onExamStateChanged={handleExamStateChanged}
                    onOpenPage={showPage}
                    onJumpToConcept={handleJumpToConcept}
                    onJumpToFsrs={openReview}
                    onRunLens={openLens}
                    lang={lang}
                  />
                )}
              </Suspense>
            </div>
          </ErrorBoundary>
        </main>
      </div>
      <AnimatePresence>
        {briefModal && !courseLocked && (
          <DialogSurface overlayId="audio-brief-modal" layer="modal" frameTestId="audio-brief-modal"
            onClose={() => setBriefModal(null)} scrim="bg-black/52"
            aria-label={zh ? '通勤速听音频简报' : 'Audio brief'} className="relative z-10 w-full max-w-3xl max-h-[86vh] overflow-y-auto">
            <Suspense fallback={<div className="nw-sheet nw-loading" role="status">{zh ? '正在打开音频简报…' : 'Opening audio brief…'}</div>}>
              <AudioBriefModalContent
                key={briefModal.course + ':' + briefModal.scope + ':' + (briefModal.conceptId ?? '') + ':' + lang}
                course={briefModal.course}
                scope={briefModal.scope}
                conceptId={briefModal.conceptId}
                conceptTitle={briefModal.conceptTitle}
                lang={lang}
                onClose={() => setBriefModal(null)}
                onOpenPage={(pageId, cite, quote) => {
                  setBriefModal(null);
                  showPage(pageId, cite, quote);
                }}
              />
            </Suspense>
          </DialogSurface>
        )}
      </AnimatePresence>
      <WorkspacePanels key={libraryEpoch} appearance={{ theme, onTheme, onToggleLang }} course={course} courses={courses} archived={archived}
        studyVisible={visible} courseLocked={courseLocked} lang={lang}
        settings={settings} outline={outline} lenses={lenses} jobs={jobs} loadingDemo={loadingDemo}
        onStartDemo={startDemo} onClearDemo={clearDemo} onRefreshLenses={loadLenses}
        onSettingsUpdated={s => { settingsRequest.current++; setSettings(s); }}
        onSelectCourse={handleSelectCourse} onView={navigate} onConcept={handleJumpToConcept}
        onLibraryChanged={changeLibrary}
        onOpenAudioBrief={() => handleOpenAudioBrief()}
        onStartStudy={(name, goal) => {
          if (activeCourse.current !== name) return;
          ui.panel.set(null);
          // Let persisted StudyGoals actually drive the recommended first step (#61)
          const ticket = courseReqRef.current;
          void studyApi.studyBatch(name, 30)
            .then(batch => {
              if (ticket !== courseReqRef.current || activeCourse.current !== name) return;
              if (goal === 'practice') {
                if (batch.practice_available) {
                  setPracticeSubTab('drill');
                  setView('practice');
                } else {
                  toast.info(zh ? '本课暂无可用本地题库，先进入「问老师」阅读讲义并随时追问。' : 'No local practice questions yet. Starting in Ask Teacher.');
                  const first = outline?.concepts[0];
                  if (first) handleJumpToConcept(first.id);
                  else setView('tutor');
                }
                return;
              }
              if (batch.queue.length > 0 && (goal === 'pass' || goal === 'master')) {
                void openPlan(batch.queue.slice(0, batch.stop_after || batch.queue.length));
                return;
              }
              const concepts = outline?.concepts ?? [];
              const first = goal === 'pass' ? [...concepts].sort((a, b) => b.stars - a.stars)[0] : concepts[0];
              if (first) handleJumpToConcept(first.id);
              else setView('dashboard');
            })
            .catch(() => {
              if (ticket !== courseReqRef.current || activeCourse.current !== name) return;
              const concepts = outline?.concepts ?? [];
              const first = goal === 'pass' ? [...concepts].sort((a, b) => b.stars - a.stars)[0] : concepts[0];
              if (first) handleJumpToConcept(first.id);
              else setView('dashboard');
            });
        }}
        onImported={async (name, stats, restored) => {
          const map = restored ?? stats?.index?.id_map;
          if (name === activeCourse.current && map) {
            await refreshOutline(map);
            dataChanged();
            await loadCoursesOnly();
            return;
          }
          // Late background import completion MUST NOT hijack active navigation (#56)
          const drawerStillOpen = ui.panel.get()?.kind === 'importer';
          if (!drawerStillOpen && activeCourse.current && activeCourse.current !== name) {
            dataChanged();
            await loadCoursesOnly();
            toast.success(
              zh ? `「${name}」已导入完成` : `“${name}” finished importing`,
              {
                action: {
                  label: zh ? '前往' : 'Open',
                  onClick: () => { void handleSelectCourse(name); },
                },
              },
            );
            return;
          }
          resetCourseScopedState(true);
          dataChanged();
          setView('dashboard');
          setShowWelcome(false);
          await bootstrap(name);
        }}
        onRefresh={() => { void refreshDashboard(); void loadCoursesOnly(); }}
        onVision={media => {
          setInitialMedia(media);
          setInitialImagePrompt(true);
          navigate('tutor');
        }} />
    </WorkspaceFrame>
    </CitationScope>
    </TeacherContext.Provider>
  );
}
