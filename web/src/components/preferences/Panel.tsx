import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import {
  Archive, BookOpen, Cable, FileStack, FolderOpen, FolderPlus, Layers, Package, PanelsTopLeft,
  GraduationCap, Smartphone, Settings2, ShieldCheck, SlidersHorizontal, X, type LucideIcon,
} from 'lucide-react';
import type { Lang } from '@/lib/types';
import { motionDuration, settleEasing, useMotionTier, useStepMotion } from '@/lib/prismMotion';
import '@/styles/settings.css';

type Tab<T extends string> = { id: T; label: string; compact?: string };
const tabIcons: Record<string, LucideIcon> = {
  teacher: GraduationCap, devices: Smartphone, advanced: SlidersHorizontal, privacy: ShieldCheck, roles: Layers, connections: Cable, general: PanelsTopLeft,
  import: FolderPlus, folders: FolderOpen, papers: FileStack, snapshot: Archive, naiwa: Package,
};
type PanelProps<T extends string> = {
  name: 'settings' | 'import';
  title: string;
  lang: Lang;
  tabs: readonly Tab<T>[];
  active: T;
  subpage?: string;
  onTab: (id: T) => void;
  onClose: () => void;
  locked?: boolean;
  tabsDisabled?: boolean;
  footer?: ReactNode;
  persistent?: { id: T; content: ReactNode };
  children: ReactNode;
};

export function Panel<T extends string>({
  name, title, lang, tabs, active, subpage, onTab, onClose, locked, tabsDisabled, footer, persistent, children,
}: PanelProps<T>) {
  const nav = useRef<HTMLDivElement>(null);
  const HeaderIcon = name === 'settings' ? Settings2 : BookOpen;
  const page = useStepMotion<HTMLDivElement>(active + '/' + (subpage ?? ''));
  const previous = useRef<HTMLSpanElement | null>(null);
  const moving = useRef<Animation | null>(null);
  const tier = useMotionTier();
  useLayoutEffect(() => {
    const tab = nav.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    const next = tab?.querySelector<HTMLSpanElement>('.nw-form-marker');
    const old = previous.current;
    previous.current = next ?? null;
    if (tier !== 'standard') moving.current?.cancel();
    if (!tab || !next || !old || old === next) return;
    if (tier === 'standard' && old.isConnected && next.animate) {
      // Read the moving highlight before cancellation, including rapid arrow keys.
      const from = old.getBoundingClientRect();
      const to = next.getBoundingClientRect();
      moving.current?.cancel();
      if (from.width && to.width) {
        moving.current = next.animate([
          { transform: `translateX(${from.left - to.left}px) scaleX(${from.width / to.width})` },
          { transform: 'none' },
        ], { duration: motionDuration('swap', tier), easing: settleEasing });
      }
    }
    tab.focus();
  }, [active, tier]);
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const n = tabs.length;
    const next = {
      ArrowLeft: (index + n - 1) % n, ArrowRight: (index + 1) % n,
      Home: 0, End: n - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    onTab(tabs[next].id);
  };
  return (
    <>
      <header className="nw-form-head">
        <h2><HeaderIcon size={21} aria-hidden />{title}</h2>
        <button type="button" className="nw-form-button plain shrink-0" data-testid={`${name}-close-btn`}
          disabled={locked} aria-label={lang === 'zh' ? `关闭${title}` : `Close ${title}`} onClick={onClose}>
          <X aria-hidden size={16} />{lang === 'zh' ? '关闭' : 'Close'}
        </button>
      </header>
      <div className="nw-form-tabs" role="tablist" aria-label={title} ref={nav}>
        {tabs.map(({ id, label, compact }, i) => {
          const Icon = tabIcons[id] ?? SlidersHorizontal;
          return (
            <button type="button" role="tab" key={id} data-no-press data-testid={`${name}-tab-${id}`}
              id={`${name}-tab-${id}`} aria-controls={`${name}-page-${id}`} aria-label={label}
              disabled={locked || tabsDisabled} aria-selected={active === id} tabIndex={active === id ? 0 : -1}
              onKeyDown={e => move(e, i)} onClick={() => onTab(id)}>
              <span className="nw-form-marker" aria-hidden />
              <Icon size={16} aria-hidden />
              {lang === 'en' && compact ? <>
                <span className="nw-form-long">{label}</span>
                <span className="nw-form-short">{compact}</span>
              </> : label}
            </button>
          );
        })}
      </div>
      {tabs.map(({ id }) => (
        <div key={id} ref={active === id ? page : null} className="nw-form-page" role="tabpanel" hidden={active !== id} tabIndex={0}
          id={`${name}-page-${id}`} aria-labelledby={`${name}-tab-${id}`}>
          {id === persistent?.id ? persistent.content : active === id && children}
        </div>
      ))}
      {footer && <footer className="nw-form-foot">{footer}</footer>}
    </>
  );
}

export function SectionTitle({ icon: Icon, children, action }: {
  icon?: LucideIcon;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="nw-form-row">
      <h3>{Icon && <Icon aria-hidden size={17} />}{children}</h3>
      {action}
    </div>
  );
}

export function Toggle({ checked, onChange, title, children, testId, disabled }: {
  checked: boolean;
  onChange: (next: boolean) => void;
  title: string;
  children?: ReactNode;
  testId?: string;
  disabled?: boolean;
}) {
  return (
    <div className="nw-form-toggle">
      <div>
        <strong>{title}</strong>
        {children && <p className="nw-form-help">{children}</p>}
      </div>
      <button type="button" role="switch" data-no-press aria-checked={checked} aria-label={title} data-testid={testId}
        disabled={disabled} onClick={() => onChange(!checked)}>
        <span />
      </button>
    </div>
  );
}
