import { lazy, Suspense, useDeferredValue, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { Toaster } from '@/components/ui/sonner';
import { WorkspaceProvider, useStore, useWorkspace } from '@/lib/workspaceStore';
import { OverlayStackProvider } from '@/lib/overlayStack';
import { MobilePocketShell } from '@/lib/viewModules';
import { initPrismMotion } from '@/lib/prismMotion';
import { initPrismSound } from '@/lib/prismSound';
import { isDarkTheme } from '@/lib/utils';
import { affectedCourse, onLibraryChange, reconcileLibrary } from '@/lib/libraryState';
import { useJobController } from '@/lib/useJobController';
import { isNativeDesktop, syncNativeAppearance } from '@/lib/desktop';
import type { Lang, ThemeName } from '@/lib/types';

const DesktopWorkspace = lazy(() => import('./DesktopWorkspace'));
const loading = <div className="nw-loading" role="status">NaiWa Coach</div>;
const lan = !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);

// LAN always uses Pocket. A narrow desktop window alone is not a phone.
const pocketViewport = lan ? null : globalThis.matchMedia?.('(max-width: 767.98px) and (pointer: coarse)');

function readInitialTheme(): ThemeName {
  const saved = localStorage.getItem('cc_theme') || localStorage.getItem('theme');
  if (saved === 'parchment') return 'warm';
  if (saved === 'light') return 'alabaster';
  return saved === 'alabaster' || saved === 'crystal' || saved === 'warm' ? saved : 'obsidian';
}

function usePocket(ui: ReturnType<typeof useWorkspace>): boolean {
  const [small, setSmall] = useState(() => pocketViewport?.matches ?? false);
  const desktop = useStore(ui.mobileDesktopOverride);
  useEffect(() => {
    const mq = pocketViewport;
    if (!mq) return;
    const onChange = (e: MediaQueryListEvent) => {
      // A resize must not silently leave a timed paper or discard an open form.
      const keepDesk = e.matches && (ui.clock.remaining.get() !== null || !!ui.panel.get() ||
        !!ui.source.get() || !!document.querySelector('[data-keep-desktop]'));
      ui.mobileDesktopOverride.set(keepDesk);
      setSmall(e.matches);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [ui]);
  return lan || (small && !desktop && !isNativeDesktop());
}

function readInitialLang(): Lang {
  const saved = localStorage.getItem('cc_lang') || localStorage.getItem('lang');
  if (saved === 'en' || saved === 'zh') return saved;
  return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

// The pocket shell has no dependency on desktop bootstrap, settings, RPCs
// or an existing course selection. A paired LAN device always stays here.
function Pocket({ lang, theme, onTheme, onToggleLang, resetJobs }: { resetJobs: () => void; lang: Lang; theme: ThemeName; onTheme: (theme: ThemeName) => void; onToggleLang: () => void }) {
  const ui = useWorkspace();
  const [name, setName] = useState(() => localStorage.getItem('cc_course') ?? '');
  const [generation, setGeneration] = useState(0);
  useEffect(() => onLibraryChange(change => {
    void reconcileLibrary(change, true);
    const target = affectedCourse(change);
    if (target === null) {
      resetJobs();
      ui.study.resetLibrary();
      ui.coachModes.reset();
    } else if (target !== name) return;
    ui.panel.set(null);
    ui.source.set(null);
    ui.zenMode.set(false);
    ui.clock.sync(null);
    setName(change.kind === 'rename' ? change.course : localStorage.getItem('cc_course') ?? '');
    setGeneration(n => n + 1);
  }), [ui, name, resetJobs]);
  return <MobilePocketShell key={generation} course={name} courses={EMPTY_COURSES} lang={lang} theme={theme} onTheme={onTheme} onToggleLang={onToggleLang}
    onSelectCourse={next => {
      setName(next);
      if (next) localStorage.setItem('cc_course', next);
      else localStorage.removeItem('cc_course');
    }}
    onExitPocketMode={() => { if (!lan) ui.mobileDesktopOverride.set(true); }} />;
}

const EMPTY_COURSES: never[] = [];

function Notices({ pocket, theme }: { pocket: boolean; theme: ThemeName }) {
  const panel = useStore(useWorkspace().panel);
  return <Toaster position={pocket ? 'top-center' : panel ? 'bottom-left' : 'bottom-right'}
    theme={isDarkTheme(theme) ? 'dark' : 'light'} richColors closeButton />;
}

function WorkspaceRoot() {
  const ui = useWorkspace();
  const [theme, setTheme] = useState<ThemeName>(readInitialTheme);
  const [lang, setLang] = useState<Lang>(readInitialLang);
  const jobs = useJobController(lang);
  const pocket = usePocket(ui);
  useLayoutEffect(() => {
    const motion = initPrismMotion();
    const sound = initPrismSound();
    return () => { sound(); motion(); };
  }, []);
  const appliedTheme = useRef<ThemeName | null>(null);
  useLayoutEffect(() => {
    const root = document.documentElement;
    const dark = isDarkTheme(theme);
    const switching = appliedTheme.current !== null && appliedTheme.current !== theme;
    appliedTheme.current = theme;
    if (switching) root.dataset.themeSwitching = '1';
    root.dataset.theme = theme;
    root.classList.toggle('dark', dark);
    root.style.colorScheme = dark ? 'dark' : 'light';
    syncNativeAppearance(root, dark);
    localStorage.setItem('cc_theme', theme);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', {
      alabaster: '#ecefe6', crystal: '#e6eefb', warm: '#1b1713', obsidian: '#0e1417',
    }[theme]);
    if (switching) {
      void root.offsetHeight;
      delete root.dataset.themeSwitching;
    }
  }, [theme]);
  useEffect(() => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    document.title = 'NaiWa Coach · ' + (pocket ? (lang === 'zh' ? '口袋复习' : 'Pocket') : lang === 'zh' ? '学习工作台' : 'Study workspace');
    localStorage.setItem('cc_lang', lang);
  }, [lang, pocket]);

  // Keep the loading status visible until the lazy desktop can commit.
  const showDesktop = useDeferredValue(!pocket, false);
  const appearance = { lang, theme, onTheme: setTheme, onToggleLang: () => setLang(l => l === 'zh' ? 'en' : 'zh') };
  return (
    <>
      <Suspense fallback={loading}>
        {pocket ? <Pocket resetJobs={jobs.resetJobs} {...appearance} />
          : showDesktop ? <DesktopWorkspace jobs={jobs} {...appearance} /> : loading}
      </Suspense>
      <Notices pocket={pocket} theme={theme} />
    </>
  );
}

export default function App() {
  return (
    <ErrorBoundary fallbackTitle="NaiWa Coach · 应用遇到意外错误">
      <OverlayStackProvider>
        <WorkspaceProvider>
          <WorkspaceRoot />
        </WorkspaceProvider>
      </OverlayStackProvider>
    </ErrorBoundary>
  );
}
