import type { Lang } from '@/lib/types';

/** Display only the redacted response body. No Markdown, links or local storage. */
export function UnverifiedReply({ text, lang, expanded = false }: {
  text?: string;
  lang: Lang;
  expanded?: boolean;
}) {
  if (!text?.trim()) return null;
  return (
    <details open={expanded} className="min-w-0 max-w-full rounded-xl border border-[var(--line)] bg-[var(--paper)] p-3 text-sm">
      <summary className="cursor-pointer font-semibold text-[var(--ink)]">
        {lang === 'zh' ? '模型原文 · 未核验' : 'Original reply · unverified'}
      </summary>
      <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words font-sans leading-relaxed text-[var(--ink)]">{text}</pre>
    </details>
  );
}
