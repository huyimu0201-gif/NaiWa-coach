import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FileText,
  Loader2,
  MessageSquareQuote,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { apiPost } from '@/lib/api';
import { useTeacher } from '@/lib/teacher';
import { useLightboxOpenEffect, useOverlayLayer } from '@/lib/overlayStack';
import { isComposerEnterKey, isSafeEscapeKey } from '@/lib/tutorStudio';
import { detectSectionTone } from '@/lib/v5Helpers';
import type {
  ConceptSummary,
  Lang,
  LensMeta,
  LittleSource,
  LittleThread,
  SettingsConfig,
} from '@/lib/types';
import { cn } from '@/lib/utils';
import { playSound } from '@/lib/prismSound';
import { FloatingPopover } from '@/components/ui/FloatingPopover';
import { StreamMarkdown } from '@/components/ui/StreamMarkdown';
import { TraceCapsule } from '@/components/ui/TraceCapsule';
import { LensSelector } from '@/components/LensSelector';
import { toast } from '@/components/ui/sonner';
import { UnverifiedReply } from '@/components/ui/UnverifiedReply';

import { sourceTextRegistry } from '@/lib/littleSource';

interface PendingSelection {
  text: string;
  source: LittleSource;
  sourceId: number | null;
  virtualRef: { getBoundingClientRect: () => DOMRect };
}

const SOURCE_LABELS: Record<LittleSource, { zh: string; en: string }> = {
  page: { zh: '讲义原页', en: 'Source Page' },
  tutor: { zh: '私教回合', en: 'Tutor Turn' },
  mock: { zh: '模考解析', en: 'Exam Review' },
  text: { zh: '划词摘录', en: 'Excerpt' },
};

function draftBucketKey(
  course: string,
  thread: LittleThread | null,
  selection: { text: string; source: LittleSource; sourceId: number | null } | null,
): string {
  if (thread) return `${course}:thread:${thread.thread_id}`;
  if (selection) return `${course}:sel:${selection.source}:${selection.sourceId ?? 'none'}:${selection.text.slice(0, 48)}`;
  return `${course}:empty`;
}

/**
 * Compatibility export kept clean and safe (#47, #50, #51).
 * In Phase 2B, WorkspacePanels no longer mounts a competing floating box; selection-to-quote
 * routes directly into the main "问老师" composer. If mounted standalone, drafts are bucketed
 * per thread/anchor, never cleared prior to confirmed success, guarded against stale responses
 * (#50), and Enter/Esc respect IME composition (#51).
 */
export function LittleTutorOverlay({
  course,
  lenses = [],
  concepts = [],
  courseLocked = false,
  settings,
  onRunAsyncJob,
  onOpenPage,
  onJumpToConcept,
  onOpenMemory,
  lang,
}: {
  course: string;
  lenses?: LensMeta[];
  concepts?: ConceptSummary[];
  courseLocked?: boolean;
  settings: SettingsConfig | null;
  onRunAsyncJob: <T>(
    task: string,
    params: Record<string, unknown>,
    label: string,
    onDone?: (result: T) => void,
  ) => Promise<T | null>;
  onOpenPage: (pageId: number, cite?: string, quote?: string) => void;
  onJumpToConcept?: (conceptId: number) => void;
  onOpenMemory?: () => void;
  lang: Lang;
}) {
  const [popover, setPopover] = useState<PendingSelection | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeSelection, setActiveSelection] = useState<{
    text: string;
    source: LittleSource;
    sourceId: number | null;
  } | null>(null);
  const [activeThread, setActiveThread] = useState<LittleThread | null>(null);
  const [recentThreads, setRecentThreads] = useState<Array<{ id: number; label: string }>>([]);
  const [draftsByKey, setDraftsByKey] = useState<Record<string, string>>({});
  const [selectedLensId, setSelectedLensId] = useState<string | null>(null);
  const [compareTarget, setCompareTarget] = useState('');
  const [useAi, setUseAi] = useState(false);
  const [busy, setBusy] = useState(false);

  // Monotonic guards for stale responses and course switches (#50)
  const reqSeqRef = useRef(0);
  const courseRef = useRef(course);
  courseRef.current = course;
  const activeKey = draftBucketKey(course, activeThread, activeSelection);
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;
  const message = draftsByKey[activeKey] ?? '';

  const setMessageForKey = useCallback((bucket: string, nextValue: string) => {
    setDraftsByKey((prev) => {
      if ((prev[bucket] ?? '') === nextValue) return prev;
      const updated = { ...prev };
      if (nextValue) updated[bucket] = nextValue;
      else delete updated[bucket];
      return updated;
    });
  }, []);

  const { zClass } = useOverlayLayer('little-tutor', 'little-tutor', drawerOpen, () =>
    setDrawerOpen(false),
  );

  const teacher = useTeacher();
  const reasoningEnabled = teacher.configured;

  useLightboxOpenEffect(() => {
    setPopover(null);
  });

  useEffect(() => {
    reqSeqRef.current++;
    setPopover(null);
    setActiveThread(null);
    setRecentThreads([]);
    setUseAi(false);
    setDrawerOpen(false);
    setSelectedLensId(null);
    setCompareTarget('');
    setBusy(false);
  }, [course, courseLocked]);

  useEffect(() => {
    if (!course || courseLocked) return;
    let timerId: number | null = null;

    const inspectSelection = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setPopover((prev) => (prev === null ? prev : null));
        return;
      }
      const rawSelected = sel.toString().trim();
      if (!rawSelected || rawSelected.length > 4000) {
        setPopover((prev) => (prev === null ? prev : null));
        return;
      }
      const range = sel.getRangeAt(0);
      const startEl =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? (range.startContainer as Element)
          : range.startContainer.parentElement;
      const host = startEl?.closest?.('[data-little-source]') as HTMLElement | null;
      if (!host) {
        setPopover((prev) => (prev === null ? prev : null));
        return;
      }
      const rawSource = host.dataset.littleSource;
      const rawId = host.dataset.littleId ? Number(host.dataset.littleId) : null;
      if (rawSource !== 'page' && rawSource !== 'tutor' && rawSource !== 'mock') {
        setPopover((prev) => (prev === null ? prev : null));
        return;
      }

      let boundSource: LittleSource = rawSource;
      let boundId: number | null = rawId && Number.isFinite(rawId) ? rawId : null;
      if (boundId !== null) {
        const registered = sourceTextRegistry.get(`${rawSource}:${boundId}`);
        if (!registered || !registered.includes(rawSelected)) {
          boundSource = 'text';
          boundId = null;
        }
      } else {
        boundSource = 'text';
      }

      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;
      const snapshotRect = new DOMRect(
        Math.round(rect.left),
        Math.round(rect.top),
        Math.round(rect.width),
        Math.round(rect.height),
      );

      setPopover((prev) => {
        if (
          prev &&
          prev.text === rawSelected &&
          prev.source === boundSource &&
          prev.sourceId === boundId
        ) {
          const pr = prev.virtualRef.getBoundingClientRect();
          if (
            Math.abs(pr.left - snapshotRect.left) < 2 &&
            Math.abs(pr.top - snapshotRect.top) < 2 &&
            Math.abs(pr.width - snapshotRect.width) < 2 &&
            Math.abs(pr.height - snapshotRect.height) < 2
          ) {
            return prev;
          }
        }
        return {
          text: rawSelected,
          source: boundSource,
          sourceId: boundId,
          virtualRef: { getBoundingClientRect: () => snapshotRect },
        };
      });
    };

    const scheduleInspect = () => {
      if (timerId !== null) window.clearTimeout(timerId);
      timerId = window.setTimeout(() => {
        timerId = null;
        inspectSelection();
      }, 24);
    };

    const onMouseUp = () => scheduleInspect();
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.shiftKey || e.key === 'Shift') {
        scheduleInspect();
      } else if (isSafeEscapeKey(e)) {
        setPopover((prev) => (prev === null ? prev : null));
      }
    };
    const onScroll = () => setPopover((prev) => (prev === null ? prev : null));

    scheduleInspect();
    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keyup', onKeyUp);
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    return () => {
      if (timerId !== null) window.clearTimeout(timerId);
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [course, courseLocked]);

  const handleOpenFromSelection = () => {
    if (!popover) return;
    playSound('glint');
    setActiveSelection({
      text: popover.text,
      source: popover.source,
      sourceId: popover.sourceId,
    });
    setActiveThread(null);
    setUseAi(false);
    setPopover(null);
    setDrawerOpen(true);
    window.getSelection()?.removeAllRanges();
  };

  const applyThread = useCallback((thread: LittleThread) => {
    setActiveThread(thread);
    setActiveSelection({
      text: thread.selection,
      source: thread.source,
      sourceId: thread.source_id,
    });
    setRecentThreads((prev) => {
      const exists = prev.some((t) => t.id === thread.thread_id);
      if (exists) return prev;
      return [{ id: thread.thread_id, label: thread.selection.slice(0, 18) }, ...prev.slice(0, 7)];
    });
  }, []);

  const handleSwitchThread = async (threadId: number) => {
    const seq = ++reqSeqRef.current;
    const reqCourse = course;
    setBusy(true);
    try {
      const res = await apiPost<LittleThread>('little_get', { course: reqCourse, thread_id: threadId });
      if (seq !== reqSeqRef.current || courseRef.current !== reqCourse) return;
      applyThread(res);
    } catch (err) {
      if (seq === reqSeqRef.current && courseRef.current === reqCourse) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === reqSeqRef.current) setBusy(false);
    }
  };

  const handleSend = async () => {
    const msg = message.trim();
    if (!msg || !course || courseLocked || busy) return;
    const isFollowup = Boolean(activeThread);
    if (!isFollowup && !activeSelection) return;

    const seq = ++reqSeqRef.current;
    const reqCourse = course;
    const reqBucket = activeKey;
    const payload: Record<string, unknown> = isFollowup
      ? { course: reqCourse, thread_id: activeThread!.thread_id, message: msg }
      : {
          course: reqCourse,
          source: activeSelection!.source,
          ...(activeSelection!.source !== 'text' && activeSelection!.sourceId !== null
            ? { source_id: activeSelection!.sourceId }
            : {}),
          selection: activeSelection!.text,
          message: msg,
        };

    if (selectedLensId) {
      payload.lens_id = selectedLensId;
      if (selectedLensId === 'steelman_compare' && compareTarget.trim()) {
        payload.compare_target = compareTarget.trim();
      }
    }

    // #50: NEVER clear draft before server confirms success!
    const clearDraftIfUnchanged = () => {
      setDraftsByKey((prev) => {
        if ((prev[reqBucket] ?? '').trim() !== msg) return prev;
        const next = { ...prev };
        delete next[reqBucket];
        return next;
      });
    };

    if (useAi && reasoningEnabled) {
      setBusy(true);
      try {
        const res = await onRunAsyncJob<LittleThread>(
          'little_ask',
          payload,
          lang === 'zh' ? '正在结合原页解答...' : 'Answering with source context...',
        );
        if (!res || seq !== reqSeqRef.current || courseRef.current !== reqCourse) return;
        if (res.error) {
          toast.error(res.error);
          return;
        }
        clearDraftIfUnchanged();
        playSound('pebble');
        applyThread(res);
      } finally {
        if (seq === reqSeqRef.current) setBusy(false);
      }
      return;
    }

    setBusy(true);
    try {
      const res = await apiPost<LittleThread>('little_ask', { ...payload, offline: true });
      if (seq !== reqSeqRef.current || courseRef.current !== reqCourse) return;
      if (res.error) {
        toast.error(res.error);
        return;
      }
      clearDraftIfUnchanged();
      playSound('pebble');
      applyThread(res);
    } catch (err) {
      if (seq === reqSeqRef.current && courseRef.current === reqCourse) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === reqSeqRef.current) setBusy(false);
    }
  };

  if (courseLocked) return null;

  return (
    <>
      <FloatingPopover
        open={Boolean(popover)}
        reference={popover?.virtualRef ?? null}
        placement="top"
        offsetPx={10}
        paddingPx={12}
        className="cc-z-little"
      >
        <motion.button
          type="button"
          data-testid="little-tutor-trigger"
          initial={{ opacity: 0, scale: 0.9, y: 4 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          transition={{ type: 'spring', stiffness: 460, damping: 28 }}
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onClick={handleOpenFromSelection}
          className="nw-selection-pill glass-island inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold text-[var(--accent)] hover:brightness-105 cursor-pointer"
        >
          <MessageSquareQuote className="size-3.5" />
          <span>{lang === 'zh' ? '问这句' : 'Ask about quote'}</span>
        </motion.button>
      </FloatingPopover>

      <AnimatePresence>
        {drawerOpen ? (
          <div className={cn('fixed inset-0 flex justify-end pointer-events-none nw-drawer-frame', zClass)}>
            <div
              data-modal-scrim="1"
              className="pointer-events-auto fixed inset-0 bg-black/25"
              onClick={() => setDrawerOpen(false)}
            />
            <motion.aside
              data-testid="little-tutor-drawer"
              initial={{ x: '100%' }}
              animate={{ x: 0 }}
              exit={{ x: '100%' }}
              transition={{ type: 'spring', stiffness: 360, damping: 34 }}
              className="glass-panel pointer-events-auto relative z-10 flex h-full w-full max-w-md flex-col"
            >
              <div className="flex items-center justify-between border-b border-[var(--line)] px-4 py-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-sm font-bold text-[var(--ink)]">
                    <Sparkles className="size-4 text-[var(--accent)]" />
                    <span>{lang === 'zh' ? '选区追问' : 'Selection Follow-up'}</span>
                  </div>
                  <div className="text-[10px] text-[var(--mute)]">
                    {lang === 'zh'
                      ? '就选中内容追问 · 不改变当前学习进度'
                      : 'Ask about this selection without altering main progress'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  aria-label={lang === 'zh' ? '关闭选区追问' : 'Close'}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2 py-2 text-sm text-[var(--ink)] hover:bg-[var(--side)] cursor-pointer"
                >
                  <X className="size-4" />{lang === 'zh' ? '关闭' : 'Close'}
                </button>
              </div>

              {recentThreads.length > 1 ? (
                <div className="flex items-center gap-1.5 overflow-x-auto border-b border-[var(--line)]/70 bg-[var(--side)]/35 px-4 py-2">
                  {recentThreads.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => handleSwitchThread(t.id)}
                      className={cn(
                        'shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] cursor-pointer transition-colors',
                        activeThread?.thread_id === t.id
                          ? 'border-[var(--accent)] bg-[var(--tint)] text-[var(--accent)] font-semibold'
                          : 'border-[var(--line)] bg-[var(--card)] text-[var(--mute)] hover:text-[var(--ink)]',
                      )}
                    >
                      #{t.id} {t.label}
                    </button>
                  ))}
                </div>
              ) : null}

              {activeSelection ? (
                <div className="border-b border-[var(--line)]/70 bg-[var(--paper)]/70 px-4 py-3 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--tint)] px-2 py-0.5 font-semibold text-[var(--accent)]">
                      {lang === 'zh'
                        ? SOURCE_LABELS[activeSelection.source].zh
                        : SOURCE_LABELS[activeSelection.source].en}
                    </span>
                    {activeThread ? (
                      <span className="font-mono text-[10px] text-[var(--mute)]">
                        #{activeThread.thread_id}
                      </span>
                    ) : null}
                  </div>
                  <blockquote className="max-h-24 overflow-y-auto border-l-2 border-[var(--accent)] pl-2.5 text-xs italic text-[var(--ink)] whitespace-pre-wrap">
                    {activeSelection.text}
                  </blockquote>
                </div>
              ) : null}

              <div className="flex-1 overflow-y-auto p-4 space-y-3">
                {!activeThread?.turns.length ? (
                  <div className="rounded-2xl border border-dashed border-[var(--line)] p-5 text-center text-xs text-[var(--mute)] space-y-1">
                    <p>{lang === 'zh' ? '就上面划选片段提问：' : 'Ask about the selected excerpt:'}</p>
                    <p className="text-[var(--ink)]">
                      {lang === 'zh'
                        ? '「这两个量分别指什么？」「换个反例说明」'
                        : '"What does each symbol mean?" "Give a counterexample"'}
                    </p>
                  </div>
                ) : (
                  activeThread.turns.map((turn) => {
                    const lensTitle = turn.lens_id
                      ? lenses.find((l) => l.id === turn.lens_id)?.title ?? turn.lens_id
                      : null;
                    return (
                      <div key={turn.id} className="space-y-2">
                        <div className="flex justify-end">
                          <div className="max-w-[88%] rounded-2xl rounded-br-md bg-[var(--solid)] px-3.5 py-2 text-xs text-[var(--solid-ink)] whitespace-pre-wrap">
                            {turn.message}
                          </div>
                        </div>
                        <div className="flex justify-start">
                          <div className="max-w-[96%] rounded-2xl rounded-bl-md border border-[var(--line)] bg-[var(--paper)]/85 px-3.5 py-2.5 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-[var(--mute)]">
                              <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--accent)]">
                                <span>{lang === 'zh' ? '老师解答' : 'Teacher'}</span>
                                {lensTitle ? (
                                  <span className="rounded-full bg-[var(--tint)] px-1.5 py-0.5 text-[9px] text-[var(--accent)]">
                                    {lensTitle}
                                  </span>
                                ) : null}
                              </span>
                              <span className="font-mono">{turn.provider}</span>
                            </div>

                            {turn.sections && turn.sections.length > 0 ? (
                              <div className="space-y-2">
                                {turn.sections.map((sec, si) => {
                                  const tone = detectSectionTone(`${sec.title}\n${sec.content}`);
                                  return (
                                    <div
                                      key={si}
                                      className={cn(
                                        'rounded-xl border border-l-[3px] p-2.5 space-y-1',
                                        tone === 'inferred'
                                          ? 'border-[var(--danger)]/35 border-l-[var(--danger)] bg-[var(--danger-tint)]/30'
                                          : tone === 'extra'
                                            ? 'border-[var(--warn)]/40 border-l-[var(--warn)] bg-[var(--warn-tint)]/35'
                                            : 'border-[var(--line)]/80 border-l-[var(--accent)] bg-[var(--card)]/70',
                                      )}
                                    >
                                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                                        <span className="text-[11px] font-bold text-[var(--ink)]">{sec.title}</span>
                                        {tone === 'inferred' ? (
                                          <span className="cc-badge-danger rounded-full px-1.5 py-0.5 text-[9px] font-semibold">
                                            {lang === 'zh' ? '推断/自编' : 'Inferred'}
                                          </span>
                                        ) : tone === 'extra' ? (
                                          <span className="cc-badge-warn rounded-full px-1.5 py-0.5 text-[9px] font-semibold">
                                            {lang === 'zh' ? '补充类比' : 'Analogy'}
                                          </span>
                                        ) : null}
                                      </div>
                                      <StreamMarkdown
                                        content={sec.content}
                                        onOpenPage={onOpenPage}
                                        lang={lang}
                                        className="text-xs leading-relaxed"
                                      />
                                    </div>
                                  );
                                })}
                              </div>
                            ) : (
                              <StreamMarkdown
                                content={turn.answer}
                                onOpenPage={onOpenPage}
                                lang={lang}
                                className="text-xs leading-relaxed"
                              />
                            )}

                            {turn === activeThread.turns.at(-1) && <UnverifiedReply text={activeThread.raw_output} lang={lang} />}
                            {turn.warning ? (
                              <div className="rounded-lg bg-[var(--warn-tint)] px-2 py-1 text-[10px] text-[var(--warn)]">
                                {turn.warning}
                              </div>
                            ) : null}

                            {turn.sources?.length > 0 ? (
                              <div className="flex flex-wrap gap-1 pt-1">
                                {turn.sources.map((src, idx) => (
                                  <button
                                    key={idx}
                                    type="button"
                                    onClick={() => onOpenPage(src.page_id, src.cite, src.quote)}
                                    title={src.quote}
                                    className="nw-cite-pill inline-flex items-center gap-1 rounded-full border border-[var(--line)] bg-[var(--tint)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent)] hover:border-[var(--accent)] cursor-pointer"
                                  >
                                    <FileText className="size-2.5" />
                                    <span>{src.cite}</span>
                                  </button>
                                ))}
                              </div>
                            ) : null}

                            <TraceCapsule
                              trace={turn.trace}
                              onOpenPage={onOpenPage}
                              onJumpToConcept={onJumpToConcept}
                              onOpenMemory={onOpenMemory}
                              lang={lang}
                            />
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="border-t border-[var(--line)] bg-[var(--card)]/90 p-3.5 space-y-2.5">
                <LensSelector
                  lenses={lenses}
                  context="little_ask"
                  selectedLensId={selectedLensId}
                  compareTarget={compareTarget}
                  concepts={concepts}
                  onSelect={setSelectedLensId}
                  onCompareTargetChange={setCompareTarget}
                  lang={lang}
                />

                {reasoningEnabled && settings ? (
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--mute)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={useAi}
                      onChange={(e) => setUseAi(e.target.checked)}
                    />
                    <span>
                      {lang === 'zh'
                        ? '把选文、问题与必要上下文发给 '
                        : 'Send the selection, question and relevant context to '}
                      {teacher.destination}
                    </span>
                  </label>
                ) : (
                  <button type="button" className="nw-btn quiet" onClick={teacher.open}>
                    {lang === 'zh' ? '开启 AI 老师' : 'Connect AI teacher'}
                  </button>
                )}

                <div className="flex items-end gap-2">
                  <textarea
                    data-testid="little-tutor-input"
                    rows={2}
                    value={message}
                    onChange={(e) => setMessageForKey(activeKey, e.target.value)}
                    onKeyDown={(e) => {
                      if (isComposerEnterKey(e, false)) {
                        e.preventDefault();
                        void handleSend();
                      }
                    }}
                    placeholder={lang === 'zh' ? '输入追问，回车发送（Shift+Enter 换行）...' : 'Ask a question (Enter to send)...'}
                    className="flex-1 resize-none rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-xs text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  <button
                    type="button"
                    data-testid="little-tutor-send"
                    disabled={busy || !message.trim()}
                    onClick={() => void handleSend()}
                    className="inline-flex h-9 items-center justify-center rounded-xl bg-[var(--solid)] px-3 text-xs font-semibold text-[var(--solid-ink)] cursor-pointer disabled:opacity-50"
                  >
                    {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
                  </button>
                </div>
              </div>
            </motion.aside>
          </div>
        ) : null}
      </AnimatePresence>
    </>
  );
}
