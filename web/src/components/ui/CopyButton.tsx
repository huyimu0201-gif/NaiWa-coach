import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Copy, Loader2 } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { usePrismPrefs } from '@/lib/prismMotion';
import type { Lang } from '@/lib/types';
import { cn } from '@/lib/utils';
import { toast } from '@/components/ui/sonner';

export interface CopyButtonProps {
  text?: string;
  getText?: () => string | null | Promise<string | null>;
  label?: string;
  copiedLabel?: string;
  icon?: ReactNode;
  iconOnly?: boolean;
  iconSize?: number;
  lang?: Lang;
  successMessage?: string | false;
  errorMessage?: string;
  emptyMessage?: string;
  resetMs?: number;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  title?: string;
  testId?: string;
  onCopied?: () => void;
}

/**
 * Tactile Copy button with spring-pop Copy -> Check icon morph and zero horizontal width jump.
 * Both idle and copied labels occupy the same CSS grid cell so surrounding controls never shift.
 */
export function CopyButton({
  text,
  getText,
  label,
  copiedLabel,
  icon,
  iconOnly = false,
  iconSize = 14,
  lang = 'zh',
  successMessage,
  errorMessage,
  emptyMessage,
  resetMs = 1600,
  disabled = false,
  className,
  ariaLabel,
  title,
  testId,
  onCopied,
}: CopyButtonProps) {
  const zh = lang === 'zh';
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const timerRef = useRef<number | null>(null);
  const osReduced = Boolean(useReducedMotion());
  const [prefs] = usePrismPrefs();
  const instant = osReduced || prefs.motion === 'off';

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const idleText = label ?? (zh ? '复制' : 'Copy');
  const doneText = copiedLabel ?? (zh ? '已复制' : 'Copied');

  async function handleCopy() {
    if (disabled || busy) return;
    setBusy(true);
    try {
      const value = getText ? await getText() : text ?? '';
      if (!value) {
        if (emptyMessage) toast.info(emptyMessage);
        return;
      }
      await navigator.clipboard.writeText(value);
      setCopied(true);
      onCopied?.();
      if (successMessage !== false) {
        toast.success(successMessage ?? (zh ? '已复制到剪贴板' : 'Copied to clipboard'));
      }
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, resetMs);
    } catch {
      toast.error(errorMessage ?? (zh ? '复制失败，请手动选中复制' : 'Copy failed — select and copy manually'));
    } finally {
      setBusy(false);
    }
  }

  const iconTransition = instant
    ? { duration: 0 }
    : { type: 'spring' as const, stiffness: 520, damping: 26, mass: 0.55 };

  return (
    <button
      type="button"
      data-testid={testId}
      data-copied={copied ? 'true' : undefined}
      disabled={disabled || busy}
      title={title ?? (copied ? doneText : idleText)}
      aria-label={ariaLabel ?? (iconOnly ? (copied ? doneText : idleText) : undefined)}
      onClick={() => void handleCopy()}
      className={cn(
        'nw-copy-btn inline-flex items-center justify-center gap-1.5 cursor-pointer select-none',
        className,
      )}
    >
      <span
        className={cn(
          'relative inline-grid place-items-center shrink-0',
          iconSize <= 12 ? 'size-3' : iconSize <= 14 ? 'size-3.5' : 'size-4',
        )}
        aria-hidden="true"
      >
        {busy ? (
          <Loader2 size={iconSize} className="animate-spin" />
        ) : (
          <AnimatePresence initial={false}>
            {copied ? (
              <motion.span
                key="check"
                initial={instant ? { opacity: 1 } : { opacity: 0, scale: 0.45, rotate: -18 }}
                animate={{ opacity: 1, scale: 1, rotate: 0 }}
                exit={instant ? { opacity: 0 } : { opacity: 0, scale: 0.55 }}
                transition={iconTransition}
                className="col-start-1 row-start-1 inline-flex items-center justify-center text-[var(--good)]"
              >
                <Check size={iconSize} strokeWidth={2.4} />
              </motion.span>
            ) : (
              <motion.span
                key="copy"
                initial={instant ? { opacity: 1 } : { opacity: 0, scale: 0.65 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={instant ? { opacity: 0 } : { opacity: 0, scale: 0.55 }}
                transition={iconTransition}
                className="col-start-1 row-start-1 inline-flex items-center justify-center"
              >
                {icon ?? <Copy size={iconSize} />}
              </motion.span>
            )}
          </AnimatePresence>
        )}
      </span>
      {!iconOnly && (
        <span className="inline-grid place-items-center whitespace-nowrap">
          <span
            aria-hidden={copied}
            className={cn('col-start-1 row-start-1 transition-opacity duration-150', copied ? 'opacity-0' : 'opacity-100')}
          >
            {idleText}
          </span>
          <span
            aria-hidden={!copied}
            className={cn(
              'col-start-1 row-start-1 text-[var(--good)] transition-opacity duration-150',
              copied ? 'opacity-100' : 'opacity-0 pointer-events-none',
            )}
          >
            {doneText}
          </span>
        </span>
      )}
    </button>
  );
}
