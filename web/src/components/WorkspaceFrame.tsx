import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ArrowLeft, BookOpen, Brain, CalendarCheck2, Camera, ChevronDown, CircleHelp,
  ClipboardCheck, FileSpreadsheet, FolderPlus, GraduationCap, LibraryBig, Menu,
  BookOpenText, MoreHorizontal, Network, Palette, PanelLeftOpen, Search, Settings2, Smartphone,
  Sparkles, Wrench,
} from 'lucide-react';
import { DemoReturn } from './DemoReturn';
import { DynamicIsland } from './DynamicIsland';
import { StudyModeSwitch } from './StudyControls';
import { FocusControl, TopUtilities } from './TopUtilities';
import { useWorkspace } from '@/lib/workspaceStore';
import { useOverlayLayer } from '@/lib/overlayStack';
import { warmOverlay } from '@/lib/overlayModules';
import { prefetchRouteData } from '@/lib/queryCache';
import { PRIMARY_NAV_ITEMS } from '@/lib/streamStability';
import { isNativeDesktop } from '@/lib/desktop';
import type { BackupHealth, CoachMode, CourseInfo, Lang, MainView, ThemeName } from '@/lib/types';
import type { useJobController } from '@/lib/useJobController';

const PRIMARY_NAV_COUNT = PRIMARY_NAV_ITEMS.length;
void PRIMARY_NAV_COUNT;

type MenuName = 'nav' | 'more' | 'appearance' | 'focus' | 'jobs' | 'course';
type Props = {
  lang: Lang; theme: ThemeName; onTheme: (theme: ThemeName) => void; onToggleLang: () => void;
  course: string; courses: CourseInfo[]; view: MainView; dueCount: number; remediationCount?: number;
  courseLocked: boolean; archived: boolean; zen: boolean; inWorkspace: boolean; health: BackupHealth | null;
  sectionTitle?: string;
  liveActivity?: boolean;
  modelStatus?: string;
  modelReady?: boolean;
  onOpenReview?: (tab: 'fsrs' | 'remediation') => void;
  onHome: () => void; onSelectCourse: (name: string) => Promise<void>;
  onChangeCoachMode: (mode: CoachMode) => void;
  onChangeStudyMode?: (mode: NonNullable<CourseInfo['study_mode']>) => Promise<void>;
  onNavigate: (v: MainView, tab?: 'courses' | 'backups' | 'trash') => void;
  onBack?: () => void;
  backLabel?: string;
  onPocket?: () => void;
  jobs: ReturnType<typeof useJobController>;
  children: ReactNode;
};

function activePrimaryNav(view: MainView): 'dashboard' | 'tutor' | 'library' | 'practice' {
  if (view === 'tutor') return 'tutor';
  if (view === 'library' || view === 'graph') return 'library';
  if (view === 'practice' || view === 'mock' || view === 'vision') return 'practice';
  return 'dashboard';
}

const RAIL_LANES = [
  { id: 'dashboard', zh: '今天', en: 'Today', hintZh: '今日冲刺', hintEn: 'Today sprint', shortcut: 'Alt+1', Icon: CalendarCheck2 },
  { id: 'tutor', zh: '分步课堂', en: 'Classroom', hintZh: '交互板书', hintEn: 'Stepwise lesson', shortcut: undefined, Icon: GraduationCap },
  { id: 'practice', zh: '复习', en: 'Review', hintZh: '复习与刷题', hintEn: 'Review & drill', shortcut: 'Alt+3', Icon: BookOpen },
  { id: 'library', zh: '课程', en: 'Courses', hintZh: '课件与模考', hintEn: 'Courses & exams', shortcut: 'Alt+2', Icon: LibraryBig },
] as const;

export function WorkspaceFrame(props: Props) {
  const {
    lang, course, courses, zen, inWorkspace, theme, onToggleLang, onTheme, archived,
    onHome, onNavigate, onBack, backLabel, view, courseLocked, dueCount, remediationCount = 0,
    onSelectCourse, jobs, liveActivity, modelStatus, modelReady, onOpenReview,
  } = props;
  const ui = useWorkspace();
  const zh = lang === 'zh';
  const [menu, setMenu] = useState<MenuName | null>(null);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [narrow, setNarrow] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 639px)').matches : false,
  );
  useEffect(() => {
    const width = window.matchMedia('(max-width: 639px)');
    const update = () => { setNarrow(width.matches); setMenu(null); };
    width.addEventListener('change', update);
    return () => width.removeEventListener('change', update);
  }, []);
  const button = useRef<HTMLElement | null>(null);
  const toggle = (name: MenuName) => {
    button.current = document.activeElement as HTMLElement;
    setMenu(v => v === name ? null : name);
  };
  useOverlayLayer('workspace-controls', 'popover', !!menu, () => {
    setMenu(null);
    button.current?.focus({ preventScroll: true });
  });
  useEffect(() => {
    if (!menu) return;
    const outside = (event: Event) => {
      if (!(event.target instanceof Element) || !event.target.closest('[data-menu="' + menu + '"]')) {
        setMenu(null);
      }
    };
    const unsubscribe = ui.panel.subscribe(() => setMenu(null));
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      unsubscribe();
    };
  }, [menu, ui]);
  useEffect(() => { setMenu(null); }, [view, course, inWorkspace]);

  useEffect(() => ui.focusRequested.subscribe(() => {
    if (ui.focusRequested.get()) {
      ui.focusRequested.set(false);
      setMenu('focus');
    }
  }), [ui]);
  const courseLabel = zh && course === 'Atlas' && courses.some(c => c.name === course && c.is_demo)
    ? '数学示例课（Atlas）' : course;
  const enabled = !!course && !courseLocked;
  const search = () => ui.panel.set({ kind: 'command' });
  const newImport = () => ui.panel.set({ kind: 'importer', tab: 'import' });
  const nav = (id: MainView, tab?: 'courses' | 'backups' | 'trash') => {
    setMenu(null);
    onNavigate(id, tab);
  };
  const primaryActive = activePrimaryNav(view);
  const isSubView = view === 'tutor' || view === 'graph' || view === 'mock' || view === 'vision';
  const reviewBadge = dueCount + remediationCount;

  const brand = (
    <button
      className="nw-brand"
      type="button"
      data-testid="util-home"
      onClick={onHome}
      disabled={courseLocked}
      aria-label={zh ? 'NaiWa Coach 首页' : 'NaiWa Coach home'}
    >
      <img src="/assets/app-icon-192.png" width={28} height={28} alt="" />
      <span>NaiWa <b>Coach</b></span>
    </button>
  );

  // 4 clear primary study lanes + collapsible power toolbox + Settings at bottom-left.
  // Keeping PRIMARY_NAV_ITEMS intact and mounting secondary tool buttons only when expanded
  // preserves SSR calm and zero permanent-rail clutter.
  const navigation = (
    <>
      <nav aria-label={zh ? '主导航' : 'Primary navigation'} className="nw-nav nw-nav-lanes" data-testid="primary-nav">
        {RAIL_LANES.map((lane) => {
          const Icon = lane.Icon;
          const primaryMeta = PRIMARY_NAV_ITEMS.find((p) => p.id === lane.id);
          const label = primaryMeta ? (zh ? primaryMeta.zh : primaryMeta.en) : (zh ? lane.zh : lane.en);
          const disabled =
            (lane.id !== 'library' && !course) ||
            (courseLocked && lane.id !== 'dashboard') ||
            (archived && (lane.id === 'practice' || lane.id === 'tutor'));
          const current = primaryActive === lane.id;
          return (
            <button
              type="button"
              key={lane.id}
              aria-current={current ? 'page' : undefined}
              title={lane.id === 'practice' && zh && !archived
                ? `${reviewBadge} 项 = ${dueCount} 张到期闪卡 + ${remediationCount} 个待补救考点 · Alt+3`
                : lane.shortcut ? `${zh ? lane.hintZh : lane.hintEn} · ${lane.shortcut}` : (zh ? lane.hintZh : lane.hintEn)}
              aria-keyshortcuts={lane.shortcut}
              data-testid={`nav-${lane.id}`}
              aria-label={label}
              disabled={disabled}
              onClick={() => nav(lane.id)}
              onPointerEnter={e => {
                if (e.pointerType === 'mouse' && !disabled && course && lane.id !== 'tutor') {
                  prefetchRouteData(lane.id, course);
                }
              }}
              onFocus={() => {
                if (!disabled && course && lane.id !== 'tutor') prefetchRouteData(lane.id, course);
              }}
            >
              <Icon />
              <span>{label}</span>
              {lane.id === 'practice' && reviewBadge > 0 && !archived && <small>{reviewBadge}</small>}
            </button>
          );
        })}
      </nav>
      <div className="nw-nav nw-rail-bottom">
        <div className="nw-rail-toolbox" data-open={toolsOpen}>
          <button
            type="button"
            className="nw-rail-tools-toggle"
            data-testid="rail-more-tools"
            aria-expanded={toolsOpen}
            disabled={courseLocked}
            title={zh ? '更多工具 (速查表、图谱、识图、记忆、透镜、手机配对、使用手册)' : 'More tools'}
            onClick={() => setToolsOpen((v) => !v)}
          >
            <Wrench />
            <span>{zh ? '更多工具' : 'More tools'}</span>
            <ChevronDown className="nw-rail-tools-chevron" aria-hidden />
          </button>
          {toolsOpen && (
            <div className="nw-rail-tools-list" role="group" aria-label={zh ? '常用工具' : 'Study tools'}>
              {enabled && (
                <>
                  <button type="button" className="nw-rail-tool-btn" onClick={() => nav('graph')} aria-current={view === 'graph' ? 'page' : undefined}>
                    <Network /><span>{zh ? '知识图谱' : 'Knowledge map'}</span>
                  </button>
                  {!archived && (
                    <>
                      <button type="button" className="nw-rail-tool-btn" onClick={() => nav('vision')} aria-current={view === 'vision' ? 'page' : undefined}>
                        <Camera /><span>{zh ? '识图解题' : 'Vision solver'}</span>
                      </button>
                      <button type="button" className="nw-rail-tool-btn" onClick={() => nav('mock')} aria-current={view === 'mock' ? 'page' : undefined}>
                        <ClipboardCheck /><span>{zh ? '模拟考场' : 'Mock exam'}</span>
                      </button>
                    </>
                  )}
                  <button type="button" className="nw-rail-tool-btn" onMouseEnter={() => warmOverlay('cheatsheet')} onClick={() => ui.panel.set({ kind: 'cheatsheet' })}>
                    <FileSpreadsheet /><span>{zh ? '速查表' : 'Cheatsheet'}</span>
                  </button>
                  <button type="button" className="nw-rail-tool-btn" onMouseEnter={() => warmOverlay('memory')} onClick={() => ui.panel.set({ kind: 'memory' })}>
                    <Brain /><span>{zh ? '学情记忆' : 'Study memory'}</span>
                  </button>
                  <button type="button" className="nw-rail-tool-btn" onMouseEnter={() => warmOverlay('studio')} onClick={() => ui.panel.set({ kind: 'studio' })}>
                    <Sparkles /><span>{zh ? '认知透镜' : 'Lenses'}</span>
                  </button>
                </>
              )}
              <button type="button" className="nw-rail-tool-btn" onMouseEnter={() => warmOverlay('lanPairing')} onClick={() => ui.panel.set({ kind: 'lanPairing' })}>
                <Smartphone /><span>{zh ? '手机配对' : 'Phone sync'}</span>
              </button>
              <button type="button" className="nw-rail-tool-btn" aria-keyshortcuts="F1" title={zh ? '使用手册 · F1' : 'Manual · F1'}
                onMouseEnter={() => warmOverlay('manual')} onClick={() => { setMenu(null); ui.manualOpen.set(true); }}>
                <BookOpenText /><span>{zh ? '使用手册' : 'Manual'}</span>
              </button>
            </div>
          )}
        </div>
        <button
          type="button"
          data-testid="util-settings"
          title={zh ? '设置' : 'Settings'}
          aria-label={zh ? '设置' : 'Settings'}
          disabled={courseLocked}
          onMouseEnter={() => warmOverlay('settings')}
          onClick={() => ui.panel.set({ kind: 'settings' })}
        >
          <Settings2 />
          <span>{zh ? '设置' : 'Settings'}</span>
        </button>
      </div>
    </>
  );

  return (
    <div className="nw-shell" data-workspace={inWorkspace} data-zen={zen} data-view-mode={view} data-native={isNativeDesktop()}>
      <a href="#study-content" className="nw-skip">{zh ? '跳到学习内容' : 'Skip to study content'}</a>
      {inWorkspace && !zen && !narrow && (
        <aside className="nw-rail no-print" aria-label={zh ? '侧边栏' : 'Sidebar'}>
          {brand}
          {navigation}
        </aside>
      )}
      <header className="nw-bar no-print" aria-label={zh ? '工作区工具' : 'Workspace controls'}>
        <div className="nw-bar-leading">
        {inWorkspace ? (
          <>
            <div data-menu="nav" className="nw-pop-anchor nw-small-nav">
              <button
                type="button"
                className="nw-icon"
                onClick={() => toggle('nav')}
                aria-expanded={menu === 'nav'}
                aria-label={zh ? '导航' : 'Navigation'}
              >
                <Menu />
              </button>
              {menu === 'nav' && (
                <aside
                  className="nw-popover nw-nav-pop"
                  onClick={e => { if ((e.target as HTMLElement).closest('button')) setMenu(null); }}
                >
                  <div className="nw-nav">{brand}</div>
                  {navigation}
                </aside>
              )}
            </div>
            {zen && (
              <button
                type="button"
                className="nw-icon"
                onClick={() => ui.zenMode.set(false)}
                aria-label={zh ? '显示侧栏' : 'Show navigation'}
              >
                <PanelLeftOpen />
              </button>
            )}
            {isSubView && !courseLocked && (
              <button
                type="button"
                className="nw-btn quiet nw-back-btn"
                data-testid="topbar-back"
                title={backLabel || (zh ? '返回上一页' : 'Back')}
                aria-label={backLabel || (zh ? '返回' : 'Back')}
                onClick={() => onBack ? onBack() : nav(primaryActive === view ? 'dashboard' : primaryActive)}
              >
                <ArrowLeft />
                <span>{zh ? '返回' : 'Back'}</span>
              </button>
            )}
            {course && (
              <div data-menu="course" className="nw-pop-anchor nw-course">
                <button
                  type="button"
                  aria-expanded={menu === 'course'}
                  data-testid="course-switcher" title={courseLabel} aria-label={courseLabel}
                  className="nw-course-trigger"
                  onClick={() => toggle('course')}
                  disabled={courseLocked}
                >
                  <GraduationCap />
                  <span>{courseLabel}</span>
                  <ChevronDown />
                </button>
                {menu === 'course' && (
                  <section className="nw-popover nw-course-pop">
                    <h2>{zh ? '切换课程' : 'Switch course'}</h2>
                    <div>
                      {courses.map(c => (
                        <button
                          type="button"
                          key={c.name}
                          className="nw-course-option"
                          aria-pressed={c.name === course}
                          onClick={() => { setMenu(null); void onSelectCourse(c.name); }}
                        >
                          <span title={c.name}>{zh && c.is_demo && c.name === 'Atlas' ? '数学示例课（Atlas）' : c.name}</span>
                          <small>{c.status === 'archived' ? (zh ? '已归档' : 'Archived') : c.exam}</small>
                        </button>
                      ))}
                    </div>
                    <button type="button" className="nw-btn quiet" onClick={() => nav('library')}>
                      <LibraryBig />{zh ? '全部课程与资料' : 'All courses & materials'}
                    </button>
                    <button type="button" className="nw-btn quiet" onClick={() => { setMenu(null); newImport(); }}>
                      <FolderPlus />{zh ? '导入新课程或资料' : 'Import course or folder'}
                    </button>
                  </section>
                )}
              </div>
            )}
            {!courseLocked && <DemoReturn course={course} courses={courses} lang={lang} onSelectCourse={onSelectCourse} />}
            {course && !archived && !courseLocked && props.onChangeStudyMode &&
              <StudyModeSwitch key={course} lang={lang} disabled={liveActivity}
                mode={courses.find(c => c.name === course)?.study_mode ?? 'cram'}
                onSave={props.onChangeStudyMode} />}
            {archived && <span className="nw-chip muted nw-wide">{zh ? '已归档' : 'Archived'}</span>}
          </>
        ) : brand}

        </div>

        <DynamicIsland
          lang={lang}
          controller={jobs}
          locked={courseLocked}
          live={liveActivity}
          model={modelStatus}
          modelReady={modelReady}
          hasCourse={enabled && !archived}
          courseName={courseLabel || undefined}
          due={enabled && !archived ? dueCount : 0}
          remediation={enabled && !archived ? remediationCount : 0}
          onExam={() => nav('mock')}
          onReview={tab => { setMenu(null); if (onOpenReview) onOpenReview(tab); else nav('practice'); }}
          onVision={enabled && !archived ? () => nav('vision') : undefined}
          onMaterials={() => nav('library')}
          onModel={() => { setMenu(null); ui.panel.set({ kind: 'settings' }); }}
          open={menu === 'jobs'}
          toggle={() => toggle('jobs')}
        />

        <div className="nw-bar-trailing">
        {props.onPocket && !courseLocked && (
          <button type="button" className="nw-icon" onClick={props.onPocket} aria-label={zh ? '回到口袋复习' : 'Pocket mode'}>
            <Smartphone />
          </button>
        )}

        {inWorkspace && enabled && (
          <button
            type="button"
            className="nw-topbar-search"
            data-testid="util-search"
            onClick={search}
            onMouseEnter={() => warmOverlay('command')}
            aria-keyshortcuts="Control+K Meta+K"
            aria-label={zh ? '搜索' : 'Search'}
            title={zh ? '搜索考点、讲义与命令 (Ctrl+K)' : 'Search topics & materials (Ctrl+K)'}
          >
            <Search />
            <span className="nw-wide">{zh ? '搜索' : 'Search'}</span>
            <kbd className="nw-wide">Ctrl K</kbd>
          </button>
        )}

        {inWorkspace && !courseLocked && (
          <div data-menu="more" className="nw-pop-anchor">
            <button
              type="button"
              className="nw-icon"
              data-testid="topbar-more"
              aria-expanded={menu === 'more'}
              aria-label={zh ? '更多' : 'More'}
              title={zh ? '外观、专注与工具' : 'Appearance, focus & tools'}
              onClick={() => toggle('more')}
            >
              <MoreHorizontal />
            </button>
            {menu === 'more' && (
              <section className="nw-popover nw-more-pop">
                <div className="nw-more-actions">
                  {enabled && (
                    <button type="button" className="nw-btn quiet" data-testid="util-import" onClick={() => { setMenu(null); newImport(); }}>
                      <FolderPlus />{zh ? '导入课程资料' : 'Import materials'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="nw-btn quiet"
                    data-testid="util-lanPairing"
                    onMouseEnter={() => warmOverlay('lanPairing')}
                    onClick={() => { setMenu(null); ui.panel.set({ kind: 'lanPairing' }); }}
                  >
                    <Smartphone />{zh ? '手机离线带走' : 'Take offline on phone'}
                  </button>
                  {enabled && !archived && (
                    <div className="nw-more-focus">
                      <FocusControl lang={lang} open={false} toggle={() => toggle('focus')} />
                    </div>
                  )}
                </div>
              </section>
            )}
          </div>
        )}

        {!courseLocked && (
          <div data-menu="appearance" className="nw-pop-anchor">
            <button
              type="button"
              data-testid="util-theme"
              className="nw-icon"
              aria-label={zh ? '主题与阅读外观' : 'Theme & reading'}
              title={zh ? '主题与阅读外观' : 'Theme & reading'}
              aria-expanded={menu === 'appearance'}
              onClick={() => toggle('appearance')}
            >
              <Palette />
            </button>
            {menu === 'appearance' && <TopUtilities theme={theme} lang={lang} onTheme={onTheme} onToggleLang={onToggleLang} />}
          </div>
        )}
        {menu === 'focus' && enabled && !archived && (
          <div data-menu="focus" className="nw-pop-anchor">
            <FocusControl lang={lang} open={true} toggle={() => setMenu(null)} />
          </div>
        )}

        {!inWorkspace && (
          <>
            <button type="button" className="nw-icon" data-testid="welcome-library-btn"
              aria-label={zh ? '课程库' : 'Library'} title={zh ? '课程库' : 'Library'} onClick={() => onNavigate('library')}>
              <LibraryBig />
            </button>
            <button
              type="button"
              data-testid="util-settings"
              className="nw-icon"
              aria-label={zh ? '设置' : 'Settings'}
              onClick={() => ui.panel.set({ kind: 'settings' })}
            >
              <Settings2 />
            </button>
            <button
              type="button"
              className="nw-icon"
              aria-label={zh ? '使用指南' : 'Guide'}
              onClick={() => ui.panel.set({ kind: 'onboarding' })}
            >
              <CircleHelp />
            </button>
          </>
        )}
        </div>
      </header>
      {props.children}
    </div>
  );
}
