import { useMemo } from 'react';
import ReactNumberFlow, { NumberFlowElement, NumberFlowGroup, type Format } from '@number-flow/react';
import { useReducedMotion } from 'motion/react';
import { cn } from '@/lib/utils';
import { isWindowBlurred, usePrismPrefs } from '@/lib/prismMotion';
import { formatNumberParts } from '@/lib/v5Helpers';
import shadowStylesheetUrl from '@/styles/number-flow-shadow.css?url';

export { NumberFlowGroup };

// Strict `style-src 'self'` CSP compatibility for @number-flow/react:
// Intercept NumberFlowElement's shadowRoot.appendChild so its inline <style> tag is
// swapped for a same-origin static <link rel="stylesheet"> before hitting the DOM.
if (typeof window !== 'undefined' && typeof HTMLElement !== 'undefined' && NumberFlowElement?.prototype) {
  const proto = NumberFlowElement.prototype as unknown as {
    attachShadow: typeof HTMLElement.prototype.attachShadow;
    __nwCspPatched?: boolean;
  };
  if (!proto.__nwCspPatched) {
    proto.__nwCspPatched = true;
    const origAttachShadow = HTMLElement.prototype.attachShadow;
    proto.attachShadow = function (init: ShadowRootInit): ShadowRoot {
      const root = origAttachShadow.call(this, init);
      const origAppend = root.appendChild.bind(root);
      root.appendChild = ((node: Node) => {
        if (typeof HTMLStyleElement !== 'undefined' && node instanceof HTMLStyleElement) {
          const link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href = shadowStylesheetUrl;
          return origAppend(link);
        }
        return origAppend(node);
      }) as typeof root.appendChild;
      return root;
    };
  }
}

export interface NumberFlowProps {
  value: number;
  locales?: string | string[];
  format?: Format;
  prefix?: string;
  suffix?: string;
  className?: string;
  ariaLabel?: string;
  isolate?: boolean;
}

const ROLL_TIMING: EffectTiming = {
  duration: 420,
  easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
};

const FADE_TIMING: EffectTiming = {
  duration: 220,
  easing: 'ease-out',
};

/**
 * Reusable rolling number wrapper backed by `@number-flow/react`.
 * - Strict `style-src 'self'` CSP safe via same-origin shadow stylesheet link.
 * - Enforces `tabular-nums` for zero horizontal jitter.
 * - Honors both OS `prefers-reduced-motion` and app-level `data-prism-motion="off"`.
 * - Renders clean plain text under SSR (`renderToStaticMarkup`) for deterministic tests.
 */
export function NumberFlow({
  value,
  locales,
  format,
  prefix,
  suffix,
  className,
  ariaLabel,
  isolate = false,
}: NumberFlowProps) {
  const osReduced = Boolean(useReducedMotion());
  const [prefs] = usePrismPrefs();
  const safeValue = Number.isFinite(value) ? value : 0;

  const formattedText = useMemo(() => {
    const parts = formatNumberParts(safeValue, { locales, format });
    return `${prefix ?? ''}${parts.map((p) => p.value).join('')}${suffix ?? ''}`;
  }, [safeValue, locales, format, prefix, suffix]);

  const label = ariaLabel ?? formattedText;

  if (typeof window === 'undefined' || typeof customElements === 'undefined') {
    return (
      <span
        className={cn('cc-number-flow inline-flex items-baseline tabular-nums', className)}
        aria-label={label}
        data-value={safeValue}
      >
        {formattedText}
      </span>
    );
  }

  const animated = !osReduced && prefs.motion !== 'off' && !isWindowBlurred();

  return (
    <ReactNumberFlow
      value={safeValue}
      locales={locales}
      format={format}
      prefix={prefix}
      suffix={suffix}
      animated={animated}
      respectMotionPreference
      isolate={isolate}
      transformTiming={ROLL_TIMING}
      spinTiming={ROLL_TIMING}
      opacityTiming={FADE_TIMING}
      aria-label={label}
      data-value={safeValue}
      className={cn('cc-number-flow tabular-nums', className)}
    />
  );
}
