import { useLayoutEffect, useMemo } from 'react';
import { AnimatePresence, motion, useIsPresent } from 'motion/react';
import {
  autoUpdate,
  flip,
  offset,
  shift,
  size,
  useFloating,
  type Placement,
} from '@floating-ui/react-dom';
import { cn } from '@/lib/utils';
import { motionTiming, useMotionTier } from '@/lib/prismMotion';

export interface FloatingPopoverProps {
  open: boolean;
  /** Either a DOM element reference or a virtual element (e.g. from Range.getBoundingClientRect()) */
  reference: Element | { getBoundingClientRect: () => DOMRect } | null;
  placement?: Placement;
  offsetPx?: number;
  paddingPx?: number;
  className?: string;
  matchInput?: boolean;
  id?: string;
  role?: 'listbox';
  'aria-label'?: string;
  onMouseDown?: React.MouseEventHandler<HTMLDivElement>;
  children: React.ReactNode;
}

/**
 * CSP-safe wrapper around `@floating-ui/react-dom`.
 * Applies computed coordinates strictly via CSSOM custom properties `--flt-x` / `--flt-y`.
 * Memoizes middleware and callback refs to avoid React #185 update loops.
 */
export function FloatingPopover({ open, ...props }: FloatingPopoverProps) {
  return <AnimatePresence>
    {open && props.reference && <PopoverSurface {...props} />}
  </AnimatePresence>;
}

function PopoverSurface({
  reference,
  placement = 'top',
  offsetPx = 8,
  paddingPx = 12,
  className,
  matchInput,
  ...props
}: Omit<FloatingPopoverProps, 'open'>) {
  const present = useIsPresent();
  const tier = useMotionTier();
  const middleware = useMemo(
    () => [
      offset(offsetPx), flip({ padding: paddingPx }), shift({ padding: paddingPx }),
      matchInput && size({
        padding: paddingPx,
        apply({ rects, elements, availableHeight }) {
          elements.floating.style.width = `${rects.reference.width}px`;
          elements.floating.style.setProperty('--list-space', `${Math.max(0, availableHeight)}px`);
        },
      }),
    ],
    [offsetPx, paddingPx, matchInput],
  );

  const { refs, x, y, isPositioned } = useFloating({
    elements: { reference },
    placement,
    strategy: matchInput ? 'absolute' : 'fixed',
    middleware,
    whileElementsMounted: autoUpdate,
  });

  useLayoutEffect(() => {
    const el = refs.floating.current;
    if (!el || !isPositioned) return;
    el.style.setProperty('--flt-x', `${Math.round(x)}px`);
    el.style.setProperty('--flt-y', `${Math.round(y)}px`);
  }, [refs, x, y, isPositioned]);

  return <motion.div {...props} ref={refs.setFloating}
    className={cn('cc-floating-popover', className)}
    inert={!present || !isPositioned}
    initial={false} animate={{ opacity: isPositioned ? 1 : 0 }}
    exit={{ opacity: 0, transition: motionTiming('exit', tier) }}
    transition={motionTiming('quick', tier)} />;
}
