import { Suspense, lazy, useRef, type ReactNode } from 'react';
import { AnimatePresence, useIsPresent } from 'motion/react';
import { useStore, useWorkspace } from '@/lib/workspaceStore';
import { useOverlayGuard } from '@/lib/overlayStack';
import { DialogSurface } from './ui/VaulDrawerShell';
import { useQuickPaste, QuickCapture } from './QuickCapture';
import {
  ManualDrawer, MemoryDrawer, SettingsDrawer, OnboardingModal, LensRunnerModal, LensStudioDrawer,
  CheatsheetDrawer, CommandPalette, ImportDrawer, OfflineBridgeModal, NodeDigestDrawer, LanPairingDrawer,
} from '@/lib/overlayModules';
import { markOnboardingDone } from '@/lib/v5Helpers';
import type { CourseInfo, IngestStats, Lang, LensMeta, MainView, MediaItem, OutlineResponse } from '@/lib/types';
import type { TeacherSettingsLike } from '@/lib/teacherSetup';
import type { useJobController } from '@/lib/useJobController';
import type { LibraryChange } from '@/lib/libraryState';
import type { OutlineMap } from '@/lib/outlinePublication';
import { useTeacher } from '@/lib/teacher';
import type { UtilitiesProps } from './TopUtilities';
import type { StartStudy } from '@/lib/materialSelection';
import { downloadAnkiPackage, downloadObsidianPackage, downloadSnapshot } from '@/lib/api';
import { toast } from './ui/sonner';

const SourcePane = lazy(() => import('./SourcePane').then(m => ({ default: m.SourcePane })));

// Stop searches, probes and other work on close. Only the surface exits.
function ToolPanel({ children }: { children: (open: boolean) => ReactNode }) {
  const open = useIsPresent();
  return <Suspense fallback={null}>{children(open)}</Suspense>;
}

function QuickSourcePageModal({
  course,
  pageId,
  cite,
  cardId,
  quote,
  region,
  onClose,
  onRunAsyncJob,
  onOpenSettings,
  lang,
}: {
  course: string;
  pageId: number;
  cite: string;
  cardId?: number;
  quote?: string;
  region?: import('@/lib/types').StudyBox | null;
  onClose: () => void;
  onRunAsyncJob: <T>(
    task: string,
    params: Record<string, unknown>,
    label: string,
    onDone?: (result: T) => void,
  ) => Promise<T | null>;
  onOpenSettings: () => void;
  lang: Lang;
}) {
  return (
      <DialogSurface overlayId="quick-source-page" layer="source-page" onClose={onClose} scrim="bg-black/52"
        aria-label={lang === 'zh' ? '原页' : 'Source page'} className="relative z-10 w-full max-w-2xl">
        <SourcePane
          course={course}
          pageId={pageId}
          highlightCite={cite || null} cardId={cardId} quote={quote} region={region}
          onClose={onClose}
          onRunAsyncJob={onRunAsyncJob}
          onOpenSettings={onOpenSettings}
          lang={lang}
          mode="drawer"
        />
      </DialogSurface>
  );
}

type PanelProps = {
  course: string;
  courses: CourseInfo[];
  courseLocked: boolean;
  archived: boolean;
  studyVisible: boolean;
  lang: Lang;
  settings: TeacherSettingsLike | null;
  outline: OutlineResponse | null;
  lenses: LensMeta[];
  jobs: ReturnType<typeof useJobController>;
  loadingDemo: boolean;
  onStartDemo: (name: 'Atlas' | 'Sentinel') => Promise<void>;
  onClearDemo: (name: string) => Promise<void>;
  onRefreshLenses: () => Promise<void>;
  onSettingsUpdated: (s: TeacherSettingsLike) => void;
  onSelectCourse: (course: string) => Promise<void>;
  onView: (view: MainView) => void;
  onConcept: (id: number) => void;
  onLibraryChanged: (change: LibraryChange) => Promise<void>;
  onImported: (name: string, stats?: IngestStats, restored?: OutlineMap) => Promise<void>;
  appearance: Omit<UtilitiesProps, 'lang'>;
  onStartStudy: StartStudy;
  onRefresh: () => void;
  onVision: (media: MediaItem) => void;
  onOpenAudioBrief?: () => void;
};

export function WorkspacePanels(props: PanelProps) {
  const { course, courses, courseLocked, archived, studyVisible, lang, settings, outline, lenses,
    onSelectCourse, onView, onConcept, onLibraryChanged, onRefresh, jobs, onOpenAudioBrief } = props;
  const ui = useWorkspace();
  const { panel, source } = ui;
  const tool = useStore(panel);
  const manualOpen = useStore(ui.manualOpen);
  const openManual = () => ui.manualOpen.set(true);
  const openBrief = () => {
    if (onOpenAudioBrief) {
      panel.set(null);
      onOpenAudioBrief();
      return;
    }
    ui.briefRequested.set(course);
    onView('library');
  };
  const openFocus = () => ui.focusRequested.set(true);
  const page = useStore(source);
  const doctor = useStore(ui.study.doctor);
  const teacher = useTeacher();
  const hasOverlay = useOverlayGuard();
  const { runAsyncJob, runIndexJob, handleCancelJob } = jobs;
  const zh = lang === 'zh';
  const close = () => { if (tool === panel.get()) panel.set(null); };
  const finishGuide = () => { markOnboardingDone(); close(); };
  const showSource = (pageId: number, cite = '', quote?: string) => source.set({ pageId, cite, quote });
  const openMemory = () => panel.set({ kind: 'memory' });
  const openLensStudio = () => panel.set({ kind: 'studio' });
  const openSettings = () => panel.set({ kind: 'settings' });
  const openLan = () => panel.set({ kind: 'lanPairing' });
  const openImport = () => panel.set({ kind: 'importer', tab: 'import' });
  const openConcept = (id: number) => { panel.set(null); source.set(null); onConcept(id); };
  const canStudy = studyVisible && !!course && !courseLocked && !archived;
  useQuickPaste(canStudy && !tool && !page, item => {
    if (!hasOverlay() && !panel.get() && !source.get()) panel.set({ kind: 'capture', course, ...item });
  });

  async function download(kind: 'anki' | 'obsidian' | 'backup') {
    try {
      if (kind === 'anki') {
        if (await downloadAnkiPackage(course) === 'no_cards') {
          toast.info(zh ? '还没有卡片，可在速查表中生成。' : 'Generate cards in the study sheet first.');
          panel.set({ kind: 'cheatsheet' });
        }
      } else if (kind === 'obsidian') await downloadObsidianPackage(course);
      else await downloadSnapshot(course);
    } catch (error) { toast.error(error instanceof Error ? error.message : String(error)); }
  }

  const settingsGuard = useRef<((leave: () => void) => void) | null>(null);
  const settingsPanel = (guided: boolean, open: boolean) => (
    <SettingsDrawer open={open} guardRef={settingsGuard} onManual={openManual} lang={lang} settings={settings} doctor={doctor} appearance={props.appearance}
      prompt={guided ? teacher.prompt : null} onClose={guided ? teacher.dismiss : close}
      onDoctorUpdate={ui.study.doctor.set} onSettingsUpdated={props.onSettingsUpdated}
      onReplayOnboarding={guided ? undefined : () => panel.set({ kind: 'onboarding' })}
      onOpenLanPairing={guided ? undefined : openLan}
      onOpenLibrary={guided ? undefined : () => { close(); onView('library'); }}
      onOpenMemory={guided || !course ? undefined : openMemory}
      onOpenLensStudio={guided ? undefined : openLensStudio} />
  );

  function activeTool(open: boolean): ReactNode {
    if (!tool) return null;
    const shared = { open, onClose: close, lang };
    switch (tool.kind) {
      case 'command': return <CommandPalette {...shared} onManual={openManual} onFocus={openFocus} onBrief={openBrief} courses={courses} course={course} courseLocked={courseLocked}
        outline={outline} lenses={lenses} onSelectCourse={onSelectCourse} onSelectView={onView}
        externalEmbedding={settings?.embedding_provider === 'openai' ? settings.base_url : ''} onCapture={() => panel.set({ kind: 'capture', course })}
        onSelectConcept={openConcept} onRunLens={lensId => panel.set({ kind: 'lens', target: { lensId } })}
        onJumpToPage={showSource} onOpenCheatsheet={() => panel.set({ kind: 'cheatsheet' })}
        onOpenMemory={openMemory} onOpenImport={openImport} onOpenLensStudio={openLensStudio}
        onOpenSettings={openSettings} onExportAnki={() => void download('anki')}
        onExportObsidian={() => void download('obsidian')} onExportSnapshot={() => void download('backup')}
        onOpenLanPairing={openLan} onToggleZen={() => ui.zenMode.set(v => !v)} />;
      case 'settings': return settingsPanel(false, open);
      case 'onboarding': return <OnboardingModal {...shared} onSkip={finishGuide} onComplete={finishGuide}
        onOpenSettings={openSettings} onStartAtlasDemo={() => props.onStartDemo('Atlas')}
        onStartSentinelDemo={() => props.onStartDemo('Sentinel')}
        onClearAtlasDemo={() => props.onClearDemo('Atlas')} onOpenImport={openImport}
        hasAtlasDemo={courses.some(c => c.name === 'Atlas' && c.is_demo)} loadingDemo={props.loadingDemo} />;
      case 'importer': return <ImportDrawer {...shared} course={course} settings={settings} courses={courses}
        selection={tool.selection} onStartStudy={props.onStartStudy}
        hasCourses={courses.length > 0} courseNames={courses.map(c => c.name)} initialTab={tool.tab}
        onImported={props.onImported} onTiersChanged={onRefresh} onRunIndexJob={runIndexJob}
        onLibraryRestored={(target, undoId) => onLibraryChanged({ kind: 'restore', course: target, undoId })} />;
      case 'lanPairing': return <LanPairingDrawer {...shared} />;
      case 'capture': return canStudy && tool.course === course ? <QuickCapture {...shared} course={course}
        file={tool.file} text={tool.text} onVision={media => { close(); props.onVision(media); }}
        onSaved={saved => {
          if (saved.course !== course || tool !== panel.get()) return;
          close();
          onRefresh();
          showSource(saved.page_id);
        }} /> : null;
      case 'memory': return <MemoryDrawer {...shared} course={course} outline={outline} />;
      case 'studio': return <LensStudioDrawer {...shared} lenses={lenses} onRefreshLenses={props.onRefreshLenses}
        onRunLens={lensId => panel.set({ kind: 'lens', target: { lensId } })} courseLocked={courseLocked || archived} />;
      case 'lens': return <LensRunnerModal {...shared} course={course} lenses={lenses} concepts={outline?.concepts ?? []}
        target={tool.target} settings={settings} onRunAsyncJob={runAsyncJob} onCancelJob={handleCancelJob}
        onOpenPage={showSource} onJumpToConcept={openConcept} onOpenMemory={openMemory} />;
      case 'cheatsheet': return <CheatsheetDrawer {...shared} course={course} onOpenPage={showSource}
        onRunAsyncJob={runAsyncJob} onOpenSettings={openSettings} />;
      case 'bridge': return <OfflineBridgeModal {...shared} title={tool.title} prompt={tool.prompt} />;
      case 'nodeDigest': return <NodeDigestDrawer {...shared} course={tool.course} conceptId={tool.conceptId}
        onJumpToTutor={openConcept} initialEvergreen={tool.evergreen} archived={archived} onChanged={onRefresh} />;
    }
  }

  // Floating LittleTutorOverlay intentionally retired (#47, #50, #99):
  // unified text selection now attaches quote chips directly inside the Ask Teacher studio.
  return <AnimatePresence>
    {tool && <ToolPanel key={tool.kind}>{activeTool}</ToolPanel>}
    {teacher.prompt && <ToolPanel key="teacher-prompt">{open => settingsPanel(true, open)}</ToolPanel>}
    {manualOpen && <Suspense key="manual" fallback={null}>
      <ManualDrawer lang={lang} onClose={() => ui.manualOpen.set(false)}
        canOpen={target => !courseLocked && (['library', 'settings', 'importer', 'lanPairing'].includes(target)
          || (!!course && (!archived || ['graph', 'dashboard'].includes(target))
            && (target !== 'brief' || courses.some(c => c.name === course && c.scope_id))))}
        onNavigate={target => {
          ui.manualOpen.set(false);
          if (target === 'settings' && (teacher.prompt || tool?.kind === 'settings')) return;
          const leave = () => {
            if (teacher.prompt) teacher.dismiss();
            source.set(null);
            close();
            switch (target) {
              case 'settings': return openSettings();
              case 'importer': return openImport();
              case 'lanPairing': return openLan();
              case 'focus': return openFocus();
              case 'brief': return openBrief();
              case 'studio': case 'memory': case 'cheatsheet': return panel.set({ kind: target });
              default: onView(target);
            }
          };
          if (settingsGuard.current) settingsGuard.current(leave);
          else leave();
        }} />
    </Suspense>}
    {page && !courseLocked && <Suspense key="source" fallback={null}>
      <QuickSourcePageModal course={course} pageId={page.pageId} cite={page.cite} cardId={page.cardId} quote={page.quote} region={page.region}
        onClose={() => source.set(null)} onRunAsyncJob={runAsyncJob}
        onOpenSettings={() => { source.set(null); openSettings(); }} lang={lang} />
    </Suspense>}
  </AnimatePresence>;
}
