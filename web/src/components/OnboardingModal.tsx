import { useRef } from 'react';
import { BookOpen, FolderPlus, Settings2, X } from 'lucide-react';
import type { Lang } from '@/lib/types';
import { ONBOARDING_ASSETS } from '@/lib/assets';
import { useDialogFocus } from '@/lib/dialogFocus';
import { useOverlayLayer } from '@/lib/overlayStack';
import '@/styles/guide.css';

export interface OnboardingModalProps {
  open: boolean;
  onSkip: () => void;
  onComplete: () => void;
  onOpenSettings: () => void;
  onStartSentinelDemo?: () => Promise<void>;
  onStartAtlasDemo: () => Promise<void>;
  onClearAtlasDemo: () => Promise<void>;
  onOpenImport: (prefill?: { name?: string }) => void;
  hasAtlasDemo: boolean;
  loadingDemo: boolean;
  lang: Lang;
}

export function OnboardingModal(p: OnboardingModalProps) {
  const zh = p.lang === 'zh';
  const root = useRef<HTMLDivElement>(null);
  const { zClass } = useOverlayLayer('guide', 'onboarding', p.open, p.onSkip);
  useDialogFocus(root, p.open);
  if (!p.open) return null;
  return <div className={'nw-shade ' + zClass} onClick={e => { if (e.target === e.currentTarget) p.onSkip(); }}>
    <div ref={root} className="nw-sheet nw-guide" role="dialog" aria-modal="true" aria-label={zh ? '使用指南' : 'Guide'}>
      <header><img src="/assets/app-icon-192.png" alt="" width="32" height="32" /><b>NaiWa Coach</b>
        <button type="button" className="nw-icon" onClick={p.onSkip} data-testid="onboarding-skip-btn" aria-label={zh ? '关闭指南' : 'Close tour'}><X /></button>
      </header>
      <article tabIndex={0}>
        <img className="nw-guide-art" src={ONBOARDING_ASSETS[0]} alt="" />
        <h2>{zh ? '从一小节开始' : 'Start with one lesson'}</h2>
        <p>{zh ? '选几份课件，奶蛙会按章节整理好。可以先读讲义，也可以从最想练的一道题开始。'
          : 'Choose some class materials to organize them into lessons. Read the notes or try a question.'}</p>
        <p>{zh ? '没有资料也没关系。先试试下面的离线示例课，示例会加入课程列表，阅读和答题都不用连接 AI。'
          : 'No materials? Try an offline lesson. Reading and practice work without AI.'}</p>
        <div className="nw-actions">
          <button className="nw-btn" onClick={p.onStartAtlasDemo} disabled={p.loadingDemo} data-testid="onboarding-atlas-btn">
            <BookOpen />{zh ? '数学示例课（Atlas）' : 'Math lesson'}
          </button>
          {p.onStartSentinelDemo && <button className="nw-btn" disabled={p.loadingDemo} onClick={p.onStartSentinelDemo}>
            {zh ? '信息安全示例课' : 'Security lesson'}
          </button>}
          {p.hasAtlasDemo && <button className="nw-btn quiet" data-testid="onboarding-clear-atlas-btn" onClick={p.onClearAtlasDemo} disabled={p.loadingDemo}>
            {zh ? '移除数学示例课（Atlas）' : 'Remove math sample'}
          </button>}
        </div>
      </article>
      <footer>
        <button className="nw-btn quiet" onClick={p.onOpenSettings} data-testid="onboarding-open-settings-btn">
          <Settings2 />{zh ? 'AI 老师' : 'AI teacher'}
        </button>
        <span />
        <button className="nw-btn primary" onClick={() => p.onOpenImport()} data-testid="onboarding-open-import-btn">
          <FolderPlus />{zh ? '导入资料' : 'Add materials'}
        </button>
      </footer>
    </div>
  </div>;
}
