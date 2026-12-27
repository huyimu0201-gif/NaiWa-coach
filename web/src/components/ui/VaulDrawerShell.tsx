import { useRef, type ReactNode } from 'react';
import { useDialogFocus } from '@/lib/dialogFocus';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useOverlayLayer } from '@/lib/overlayStack';
import { usePrismPrefs } from '@/lib/prismMotion';
import { cn } from '@/lib/utils';

export interface VaulDrawerShellProps {
  open: boolean;
  onClose: () => void;
  overlayId: string;
  aboveDialog?: boolean;
  testId?: string;
  side?: 'right' | 'left' | 'bottom';
  maxWidthClass?: string;
  containerClassName?: string;
  panelClassName?: string;
  dimmerClassName?: string;
  children: ReactNode;
}

const SHEET_EASE = [0.32, 0.72, 0, 1] as const;

/**
 * Portaled L2 liquid-glass secondary drawer shell.
 * Always mounts directly into document.body (outside [data-drawer-canvas])
 * so the fixed sheet never inherits transforms from the current route.
 */
export function VaulDrawerShell({
  open,
  onClose,
  overlayId,
  aboveDialog,
  testId,
  side = 'right',
  maxWidthClass = 'max-w-2xl',
  containerClassName,
  panelClassName,
  dimmerClassName,
  children,
}: VaulDrawerShellProps) {
  const ref = useRef<HTMLElement>(null);
  useDialogFocus(ref, open);
  const { zClass } = useOverlayLayer(overlayId, aboveDialog ? 'onboarding' : 'drawer', open, onClose);
  const reduced = Boolean(useReducedMotion());
  const [prefs] = usePrismPrefs();
  const instant = reduced || prefs.motion === 'off';
  const floating = side === 'right' && (overlayId === 'settings-drawer' ||
    overlayId === 'import-drawer' || overlayId === 'offline-bridge-modal');
  const quiet = prefs.motion !== 'standard';

  const alignClass =
    side === 'left'
      ? 'justify-start'
      : side === 'bottom'
        ? 'items-end justify-center'
        : 'justify-end';

  // Whole transforms use the browser's native animation path.
  const hidden = instant ? 'none' : floating ? (quiet ? 'translateX(6px)' : 'translateX(32px) scale(.985)')
    : side === 'bottom' ? 'translateY(100%)'
    : side === 'left' ? 'translateX(-100%)' : 'translateX(100%)';
  const shown = side === 'bottom' ? 'translateY(0%)' : 'translateX(0%)';

  const node = (
    <AnimatePresence>
      {open ? (
        <div className={cn('fixed inset-0 flex', alignClass, zClass, floating && 'nw-drawer-frame', containerClassName)}>
          <motion.div
            initial={instant ? { opacity: 1 } : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: instant ? 0 : 0.2, ease: 'easeOut' }}
            className={cn('fixed inset-0', floating ? 'nw-drawer-scrim' : 'bg-black/56', dimmerClassName)}
            onClick={onClose}
          />
          <motion.aside
            ref={ref}
            role="dialog"
            aria-modal="true"
            data-testid={testId}
            initial={{ transform: hidden, opacity: floating && !instant ? 0 : 1 }}
            animate={{ transform: shown, opacity: 1 }}
            exit={{ transform: hidden, opacity: floating ? 0 : 1 }}
            transition={{
              duration: instant ? 0 : quiet ? 0.14 : floating ? 0.28 : 0.2,
              ease: SHEET_EASE,
            }}
            className={cn(
              'glass-drawer relative z-10 flex flex-col',
              side === 'bottom'
                ? 'w-full max-h-[88vh] rounded-t-3xl'
                : cn('h-full w-full', maxWidthClass),
              panelClassName,
            )}
          >
            {children}
          </motion.aside>
        </div>
      ) : null}
    </AnimatePresence>
  );

  if (typeof document === 'undefined') return null;
  return createPortal(node, document.body);
}
