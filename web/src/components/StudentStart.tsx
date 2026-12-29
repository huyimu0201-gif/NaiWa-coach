import { ArrowRight, BookOpen, LockKeyhole, Origami, Sparkles } from 'lucide-react';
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

        <div className="nw-sheet nw-trial-hero" data-testid="zero-barrier-trial">
          <div className="nw-trial-copy">
            <p className="nw-eyebrow">
              <Sparkles size={14} aria-hidden />
              {zh ? '零账号 · 60 秒本机试学' : 'Zero-account · 60-second local trial'}
            </p>
            <ol className="nw-trial-steps">
              <li>{zh ? '直接打开数学示例课（Atlas）第一节' : 'Open the first Atlas math lesson instantly'}</li>
              <li>{zh ? '点开带出处的原页讲解' : 'Open any source citation to inspect the original page'}</li>
              <li>{zh ? '不用配置外部工具，本地随时可问' : 'Explore and ask locally with no setup wall'}</li>
            </ol>
          </div>
          <div className="nw-trial-actions nw-student-examples">
            {onContinue && (
              <button type="button" className="nw-btn primary" data-testid="welcome-continue" onClick={onContinue}>
                {zh ? '回到今天' : 'Back to Today'}<ArrowRight />
              </button>
            )}
            <button
              type="button"
              className={onContinue ? 'nw-btn quiet nw-student-demo' : 'nw-btn primary'}
              disabled={loadingDemo}
              onClick={onStartDemo}
              data-testid="welcome-demo-btn"
            >
              <BookOpen />
              {loadingDemo ? (zh ? '正在打开试学课…' : 'Opening trial…')
                : hasAtlasDemo ? (zh ? '继续数学示例课（Atlas）' : 'Resume the offline sample')
                  : (zh ? '60 秒体验数学示例课（Atlas）' : 'Try 60-second offline lesson (Atlas)')}
              <ArrowRight />
            </button>
            {onContinue && (
              <button type="button" className="nw-btn quiet" disabled={loadingDemo} onClick={onStartSentinel} data-testid="welcome-sentinel-btn">
                <Origami />{zh ? '信息安全示例课' : 'Security sample'}
              </button>
            )}
          </div>
        </div>
      </section>
      <footer className="nw-student-status">
        <LockKeyhole aria-hidden />{zh ? '资料保存在本机' : 'Materials stay on this computer'}
        <span aria-hidden>·</span><span>{status || (zh ? 'AI 老师 · 尚未连接' : 'AI teacher · Not connected')}</span>
      </footer>
    </div>
  );
}
