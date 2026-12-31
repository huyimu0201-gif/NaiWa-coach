import { useRef, type ReactNode } from 'react';
import { useDialogFocus } from '@/lib/dialogFocus';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useIsPresent, type HTMLMotionProps } from 'motion/react';
import { useOverlayLayer, type OverlayKind } from '@/lib/overlayStack';
import { motionTiming, useMotionTier } from '@/lib/prismMotion';
import { cn } from '@/lib/utils';

export interface VaulDrawerShellProps {
  open: boolean;
  onClose: () => void;
  overlayId: string;
  aboveDialog?: boolean;
  layer?: 'little-tutor';
  testId?: string;
  side?: 'right' | 'left' | 'bottom';
  maxWidthClass?: string;
  containerClassName?: string;
  panelClassName?: string;
  dimmerClassName?: string;
  children: ReactNode;
}

type DialogSurfaceProps = HTMLMotionProps<'div'> & {
  overlayId: string;
  layer: OverlayKind;
  onClose: () => void;
  frameClassName?: string;
  frameTestId?: string;
  scrim?: string;
};

/** One focus lifetime per visible surface, independent of its visual exit. */
export function DialogSurface({
  overlayId, layer, onClose, frameClassName, frameTestId, scrim, ...panel
}: DialogSurfaceProps) {
  const ref = useRef<HTMLDivElement>(null);
  const present = useIsPresent();
  useDialogFocus(ref, present);
  const { zClass } = useOverlayLayer(overlayId, layer, present, onClose);
  const tier = useMotionTier();
  const fast = layer === 'command-palette';
  const enter = motionTiming(fast ? 'quick' : 'enter', tier);
  const leave = motionTiming('exit', tier);
  const shown = fast ? 'translateY(0px)' : 'translateY(0px) scale(1)';
  const offset = tier !== 'standard' ? shown : fast ? 'translateY(-4px)' : 'translateY(6px) scale(.988)';

  return (
    <motion.div
      className={cn(scrim ? 'fixed inset-0 flex items-center justify-center p-4' : 'nw-shade', frameClassName, zClass)}
      data-testid={frameTestId}
      data-modal-scrim={layer === 'onboarding' ? '1' : undefined}
      inert={!present}
      initial={tier === 'off' ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: leave }}
      transition={enter}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    >
      {scrim && <div className={cn('fixed inset-0', scrim)} data-modal-scrim="1" onClick={onClose} />}
      <motion.div
        ref={ref} role="dialog" aria-modal={present || undefined}
        initial={tier === 'standard' ? { transform: offset } : false}
        animate={{ transform: shown }}
        exit={{ transform: offset, transition: leave }}
        transition={enter}
        {...panel}
      />
    </motion.div>
  );
}

/**
 * Portaled L2 liquid-glass secondary drawer shell.
 * Always mounts directly into document.body (outside [data-drawer-canvas])
 * so the fixed sheet never inherits transforms from the current route.
 */
export function VaulDrawerShell({ open, ...props }: VaulDrawerShellProps) {
  if (typeof document === 'undefined') return null;
  return createPortal(
    <AnimatePresence propagate>
      {open && <DrawerSurface {...props} />}
    </AnimatePresence>,
    document.body,
  );
}

function DrawerSurface({
  onClose,
  overlayId,
  aboveDialog,
  layer,
  testId,
  side = 'right',
  maxWidthClass = 'max-w-2xl',
  containerClassName,
  panelClassName,
  dimmerClassName,
  children,
}: Omit<VaulDrawerShellProps, 'open'>) {
  const ref = useRef<HTMLElement>(null);
  const present = useIsPresent();
  useDialogFocus(ref, present);
  const { zClass } = useOverlayLayer(overlayId, layer ?? (aboveDialog ? 'onboarding' : 'drawer'), present, onClose);
  const tier = useMotionTier();
  const floating = side === 'right';
  const leave = motionTiming('exit', tier);

  const alignClass =
    side === 'left'
      ? 'justify-start'
      : side === 'bottom'
        ? 'items-end justify-center'
        : 'justify-end';

  // Whole transforms use the browser's native animation path.
  const shown = side === 'bottom' ? 'translateY(0px)' : 'translateX(0px)';
  const offset = tier !== 'standard' ? shown : floating ? 'translateX(24px)'
    : side === 'bottom' ? 'translateY(30px)' : 'translateX(-24px)';
  const hidden = { transform: offset, opacity: 0 };
  return (
    <div inert={!present} className={cn('fixed inset-0 flex overflow-clip', alignClass, zClass, floating && 'nw-drawer-frame', containerClassName)}>
      <motion.div
        initial={tier === 'off' ? false : { opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0, transition: leave }}
        transition={motionTiming('swap', tier)}
        className={cn('fixed inset-0', floating ? 'nw-drawer-scrim' : 'bg-black/56', dimmerClassName)}
        onClick={onClose}
      />
      <motion.aside
        ref={ref}
        role="dialog"
        aria-modal={present || undefined}
        data-testid={testId}
        initial={tier === 'off' ? false : hidden}
        animate={{ transform: shown, opacity: 1 }}
        exit={{ ...hidden, transition: leave }}
        transition={motionTiming('panel', tier)}
        className={cn(
          'glass-drawer relative z-10 flex flex-col',
          side === 'bottom' ? 'w-full max-h-[88dvh] rounded-t-3xl' : cn('h-full w-full', maxWidthClass),
          panelClassName,
        )}
      >
        {children}
      </motion.aside>
    </div>
  );
}
