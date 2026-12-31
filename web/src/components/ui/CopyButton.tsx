import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Copy, Loader2 } from 'lucide-react';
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
 * The spinner only replaces the copy icon if the clipboard operation takes time.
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
  const [pending, setPending] = useState(false);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  useEffect(() => {
    if (!busy) return;
    const delay = window.setTimeout(() => setPending(true), 120);
    return () => window.clearTimeout(delay);
  }, [busy]);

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
      setCopied(false);
      toast.error(errorMessage ?? (zh ? '复制失败，请手动选中复制' : 'Copy failed — select and copy manually'));
    } finally {
      setPending(false);
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      data-testid={testId}
      data-copied={copied ? 'true' : undefined}
      aria-busy={busy}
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
        <span className="nw-copy-icon" data-visible={!copied && !pending}>{icon ?? <Copy size={iconSize} />}</span>
        <span className="nw-copy-icon text-[var(--good)]" data-visible={copied && !pending}>
          <Check size={iconSize} strokeWidth={2.4} />
        </span>
        {pending && <Loader2 size={iconSize} className="animate-spin col-start-1 row-start-1" />}
      </span>
      {!iconOnly && (
        <span className="inline-grid place-items-center whitespace-nowrap">
          <span
            aria-hidden={copied}
            className={cn('col-start-1 row-start-1 transition-opacity duration-(--motion-quick)', copied ? 'opacity-0' : 'opacity-100')}
          >
            {idleText}
          </span>
          <span
            aria-hidden={!copied}
            className={cn(
              'col-start-1 row-start-1 text-[var(--good)] transition-opacity duration-(--motion-quick)',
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
