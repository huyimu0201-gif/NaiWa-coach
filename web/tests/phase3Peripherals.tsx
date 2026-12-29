// Mounted only by the isolated browser fixture in tests/phase3_peripherals.py.
import { createRoot } from 'react-dom/client';
import { OverlayStackProvider } from '@/lib/overlayStack';
import { WorkspaceProvider } from '@/lib/workspaceStore';
import { PracticeView } from '@/views/PracticeView';
import { LanPairingDrawer } from '@/components/LanPairingDrawer';
import { SourcePane } from '@/components/SourcePane';
import { CourseMaterialHealth } from '@/components/CourseHealthAndPackage';
import AudioBrief from '@/components/AudioBrief';

const noop = () => {};
const fixture = new URLSearchParams(location.search).get('test');
const scan = <T,>() => new Promise<T>(resolve => {
  window.addEventListener('scan-ready', event => resolve((event as CustomEvent).detail), { once: true });
});
const shared = { course: 'Lecture', lang: 'zh' as const };
const pane = fixture === 'practice'
  ? <PracticeView {...shared} scopeId="lesson" initialSubTab="fsrs" onDueCountChange={noop}
      onJumpToConcept={noop} onRunAsyncJob={scan} onOpenSettings={noop} />
  : fixture === 'pair' ? <LanPairingDrawer open onClose={noop} lang="zh" />
  : fixture === 'health' ? <CourseMaterialHealth {...shared} />
  : fixture === 'audio' ? <AudioBrief {...shared} scope="lesson" conceptId={11} conceptTitle="Topic A" />
  : <SourcePane {...shared} pageId={1} onRunAsyncJob={scan} quote={fixture === 'cite' ? 'F = ma' : undefined} />;

createRoot(document.getElementById('test')!).render(
  <OverlayStackProvider><WorkspaceProvider>{pane}</WorkspaceProvider></OverlayStackProvider>,
);
