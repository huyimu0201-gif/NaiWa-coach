import { useRef } from 'react';
import { ArrowRight, BookOpen, FolderPlus, Settings2, Sparkles, X } from 'lucide-react';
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
  return <div className={'nw-shade ' + zClass} data-modal-scrim="1" onClick={e => { if (e.target === e.currentTarget) p.onSkip(); }}>
    <div ref={root} className="nw-sheet nw-guide nw-trial-hero" role="dialog" aria-modal="true" aria-label={zh ? '60 秒上手试学' : '60-second quick trial'}>
      <header><img src="/assets/app-icon-192.png" alt="" width="32" height="32" /><b>NaiWa Coach</b>
        <button type="button" className="nw-icon" onClick={p.onSkip} data-testid="onboarding-skip-btn" aria-label={zh ? '关闭指南' : 'Close tour'}><X /></button>
      </header>
      <article tabIndex={0}>
        <img className="nw-guide-art" src={ONBOARDING_ASSETS[0]} alt="" />
        <p className="nw-eyebrow">
          <Sparkles size={14} aria-hidden />
          {zh ? '零账号 · 无需提前配置模型' : 'Zero account · No model setup required'}
        </p>
        <h2>{zh ? '60 秒体验一节带出处的本地课' : 'Try a sourced lesson in 60 seconds'}</h2>
        <p>{zh ? '直接点下方按钮，即可在本机打开数学示例课（Atlas）第一节：阅读讲解、点击原文出处核对原页、随时追问；完全离线运行，不消耗额度。'
          : 'Launch the first Atlas math lesson locally in one click: read explanations, open clickable source pages, and ask follow-up questions with zero setup.'}</p>
        <ol className="nw-trial-steps">
          <li>{zh ? '看懂核心结论与可点击原文出处' : 'Read the core idea and verify clickable source excerpts'}</li>
          <li>{zh ? '在「问老师」同一条对话里继续追问或练一道题' : 'Ask follow-ups or try a check in one continuous Ask Teacher thread'}</li>
          <li>{zh ? '准备好自己的课件时，随时在「课程」导入' : 'Import your own slides or past papers anytime under Courses'}</li>
        </ol>
        <div className="nw-trial-actions nw-actions">
          <button type="button" className="nw-btn primary" onClick={p.onStartAtlasDemo} disabled={p.loadingDemo} data-testid="onboarding-atlas-btn">
            <BookOpen />{p.loadingDemo ? (zh ? '正在打开…' : 'Opening…') : (zh ? '立刻试学数学示例课（Atlas）' : 'Start 60s Atlas trial')}<ArrowRight />
          </button>
          {p.onStartSentinelDemo && <button type="button" className="nw-btn" disabled={p.loadingDemo} onClick={p.onStartSentinelDemo}>
            {zh ? '信息安全示例课' : 'Security lesson'}
          </button>}
          {p.hasAtlasDemo && <button type="button" className="nw-btn quiet" data-testid="onboarding-clear-atlas-btn" onClick={p.onClearAtlasDemo} disabled={p.loadingDemo}>
            {zh ? '移除数学示例课（Atlas）' : 'Remove math sample'}
          </button>}
        </div>
      </article>
      <footer>
        <button type="button" className="nw-btn quiet" onClick={p.onOpenSettings} data-testid="onboarding-open-settings-btn">
          <Settings2 />{zh ? '连接 AI 老师（可选）' : 'AI teacher (optional)'}
        </button>
        <span />
        <button type="button" className="nw-btn" onClick={() => p.onOpenImport()} data-testid="onboarding-open-import-btn">
          <FolderPlus />{zh ? '导入自己的资料' : 'Add my materials'}
        </button>
      </footer>
    </div>
  </div>;
}
