import { ArrowRight, BookOpen, LockKeyhole, Origami } from 'lucide-react';
import type { Lang, ThemeName } from '@/lib/types';
import type { MaterialSelection } from '@/lib/materialSelection';
import { useTeacher } from '@/lib/teacher';
import { MaterialPicker } from './MaterialPicker';

type StartProps = {
  theme: ThemeName;
  lang: Lang;
  loadingDemo: boolean;
  hasAtlasDemo: boolean;
  onStartDemo: () => void;
  onStartSentinel: () => void;
  onOpenImport: (selection?: MaterialSelection) => void;
  onReplayOnboarding: () => void;
  onLibrary: () => void;
  onContinue?: () => void;
};

export function StudentStart({ lang, loadingDemo, hasAtlasDemo, onOpenImport, onStartDemo, onStartSentinel, onContinue }: StartProps) {
  const zh = lang === 'zh';
  const { status } = useTeacher();
  return (
    <div className="nw-page nw-student-start" data-testid="student-start">
      <section className="nw-student-desk">
        <MaterialPicker lang={lang} variant="welcome" onSelect={onOpenImport} disabled={loadingDemo} />
        <div className="nw-student-examples">
          {onContinue && <button type="button" className="nw-btn primary" data-testid="welcome-continue" onClick={onContinue}>
            {zh ? '回到今天' : 'Back to Today'}<ArrowRight />
          </button>}
          <button type="button" className="nw-btn quiet nw-student-demo" disabled={loadingDemo} onClick={onStartDemo} data-testid="welcome-demo-btn">
            <BookOpen />
            {loadingDemo ? (zh ? '正在打开示例课…' : 'Opening sample…')
              : hasAtlasDemo ? (zh ? '继续数学示例课（Atlas）' : 'Resume the offline sample')
                : (zh ? '体验数学示例课（Atlas）' : 'No materials yet? Try an offline lesson')}
            <ArrowRight />
          </button>
          {onContinue && <button type="button" className="nw-btn quiet" disabled={loadingDemo} onClick={onStartSentinel} data-testid="welcome-sentinel-btn">
            <Origami />{zh ? '信息安全示例课' : 'Security sample'}
          </button>}
        </div>
      </section>
      <footer className="nw-student-status">
        <LockKeyhole aria-hidden />{zh ? '资料保存在本机' : 'Materials stay on this computer'}
        <span aria-hidden>·</span><span>{status || (zh ? 'AI 老师 · 尚未连接' : 'AI teacher · Not connected')}</span>
      </footer>
    </div>
  );
}
