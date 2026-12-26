import { createContext, useMemo, type ReactNode } from 'react';

export type OpenSource = (pageId: number, cite?: string, quote?: string) => void;
type Scope = { course: string; onOpenPage: OpenSource };

export const CitationContext = createContext<Scope | null>(null);

// The nearest scope owns assistance tracking. Do not skip it for an inline
// citation inside a stepwise lesson or a still-unanswered practice question.
export function CitationScope({ course, onOpenPage, children }: Scope & { children: ReactNode }) {
  const value = useMemo(() => ({ course, onOpenPage }), [course, onOpenPage]);
  return <CitationContext.Provider value={value}>{children}</CitationContext.Provider>;
}
