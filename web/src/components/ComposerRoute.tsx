import { useEffect, useId, useRef, useState, type PointerEvent } from 'react';
import { ChevronUp, Cloud, Lock, TriangleAlert } from 'lucide-react';
import { useOverlayLayer } from '@/lib/overlayStack';
import { usePopoverPresence } from '@/lib/prismMotion';
import type { Lang } from '@/lib/types';

export type RouteAction = { key: string; label: string; run: () => void; primary?: boolean; disabled?: boolean };

/** `provider · https://host/path · model` reads as `model · host` in the pill. */
export function compactRoute(destination: string | undefined, model: string | undefined): string {
  let host = destination ?? '';
  try { host = new URL(host).host || host; } catch { /* local engines use a plain label */ }
  return [model, host].filter(Boolean).join(' · ');
}

const OPEN_DELAY = 220;
const CLOSE_DELAY = 180;

/**
 * One quiet line under the composer: where the next turn goes. Hover previews
 * the full disclosure, click pins it. The disclosure always stays in the DOM as
 * the pill's description, so it is never pointer-only.
 */
export function ComposerRoute({ lang, label, details, changed, offline, actions }: {
  lang: Lang; label: string; details: string[]; changed: boolean; offline: boolean; actions: RouteAction[];
}) {
  const zh = lang === 'zh';
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLButtonElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const [mode, setMode] = useState<'closed' | 'hover' | 'pinned'>('closed');
  const open = mode !== 'closed';
  const shown = usePopoverPresence(open);

  const later = (next: 'closed' | 'hover', delay: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMode(current => current === 'pinned' ? current : next), delay);
  };
  const close = () => {
    window.clearTimeout(timer.current);
    if (root.current?.contains(document.activeElement)) pill.current?.focus({ preventScroll: true });
    setMode('closed');
  };
  // Only a deliberate click owns Escape. A hover preview must not swallow it.
  useOverlayLayer('composer-route', 'popover', mode === 'pinned', close);

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setMode('closed');
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);

  const Icon = changed ? TriangleAlert : offline ? Lock : Cloud;
  const mouse = (run: () => void) => (event: PointerEvent) => { if (event.pointerType === 'mouse') run(); };

  return (
    <div className="nw-route" ref={root}
      onPointerEnter={mouse(() => later('hover', open ? 0 : OPEN_DELAY))}
      onPointerLeave={mouse(() => later('closed', CLOSE_DELAY))}>
      <button
        ref={pill}
        type="button"
        className="nw-route-pill"
        data-testid="composer-route-pill"
        data-changed={changed || undefined}
        data-offline={offline || undefined}
        aria-expanded={open}
        aria-controls={shown ? id + 'panel' : undefined}
        aria-describedby={id + 'text'}
        onClick={() => {
          window.clearTimeout(timer.current);
          setMode(current => current === 'pinned' ? 'closed' : 'pinned');
        }}
      >
        <Icon size={12} aria-hidden />
        <span>{label}</span>
        {changed && <strong>{zh ? '路线已变更' : 'Route changed'}</strong>}
        <ChevronUp size={12} aria-hidden className="nw-route-chevron" />
      </button>
      <span id={id + 'text'} hidden>{details.join(' ')}</span>
      {shown && (
        <div className="nw-popover nw-pop nw-route-pop" id={id + 'panel'} role="group" data-testid="composer-route-details"
          aria-label={zh ? '本课数据去向' : 'Where this course sends data'} inert={!open}>
          <strong>{zh ? '数据去向' : 'Where your data goes'}</strong>
          {details.map(line => <p key={line}>{line}</p>)}
          <div className="nw-route-actions">
            {actions.map(action => (
              <button key={action.key} type="button" disabled={action.disabled}
                className={action.primary ? 'study-primary' : 'study-quiet'}
                data-testid={`route-${action.key}`}
                onClick={() => { close(); action.run(); }}>
                {action.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
