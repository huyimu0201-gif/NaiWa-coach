import { CitationScope } from '@/lib/citationScope';
import { pocketEvidence } from '@/lib/recallAnswer';
import { bindShortcuts } from '@/lib/shortcuts';
import { useOverlayGuard } from '@/lib/overlayStack';
import { evergreenSummary } from '@/lib/evergreen';
import { createStore, useStore, useWorkspace } from '@/lib/workspaceStore';
import { optimisticUpdate } from '@/lib/queryCache';
import { useAttemptDraft } from '@/lib/useAttemptDraft';
import { prepareRetest } from '@/lib/antiFakeMastery';
import { reviewKind, reviewInterval } from '@/lib/reviewCopy';
import { buildClozeDeck, reviewPresentation } from '@/lib/clozeEngine';
import { ConfidencePicker, useRecallClock } from '@/components/RecallControls';
import { ClozeRecall } from '@/components/ClozeRecall';
import { DraftSlot, useDraft } from '@/components/ui/DraftSlot';
import { VaulDrawerShell } from '@/components/ui/VaulDrawerShell';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowRight, ArrowRightLeft, BookOpenCheck, Brain, CheckCircle2, ChevronDown, ClipboardCheck,
  Clock3, Eye, FileText, Network, PenLine, Scan, Layers, Loader2, RefreshCw, ShieldAlert, Shuffle, Sparkles, Star, Tag, Zap,
} from 'lucide-react';
import { apiPost, getMediaUrl } from '@/lib/api';
import { MASTERY_LEVELS, PRACTICE_STEPS } from '@/lib/i18n';
import type {
  Lang,
  MasteryLevel,
  MediaItem,
  MistakeTag,
  OutlineResponse,
  PracticeState,
  SrsCard,
} from '@/lib/types';
import { BlindTestPanel, ErrorProfilePanel, RemediationPanel } from '@/components/ReviewV62Panels';
import { formatDueRelative, getLocalTimezone } from '@/lib/utils';
import { ShareStudy } from '@/components/ShareStudy';
import { planCheckpoint, submitKey, type PracticeFocusPlan } from '@/lib/studyFlow';
import { HandwritingInput, StudyComparison, StudySteps } from '@/components/StudyPrimitives';
import { PracticeChoices, ReviewNotes, Timing } from '@/components/PracticeControls';
import { PracticeGrade } from '@/components/PracticeGrade';
import { playSound } from '@/lib/prismSound';
import { useStepMotion } from '@/lib/prismMotion';
import { StreamMarkdown } from '@/components/ui/StreamMarkdown';
import { SourcePane } from '@/components/SourcePane';
import { useSourceLayout } from '@/lib/useSourceLayout';

import { NumberFlow } from '@/components/ui/NumberFlow';
import { NaiWaReviewEmpty } from '@/components/NaiWaReviewEmpty';

import { InlineMediaText } from '@/components/ui/InlineMediaText';
import { PrismImageLightbox } from '@/components/ui/PrismPrimitives';
import { toast } from '@/components/ui/sonner';
import '@/styles/study.css';

const tabs = [
  { id: 'fsrs', zh: '到期复习', en: 'Due cards', tier: 'primary', Icon: Layers },
  { id: 'remediation', zh: '错题攻坚', en: 'Remediation', compact: 'Catch up', tier: 'primary', Icon: ShieldAlert },
  { id: 'blind', zh: '跨章盲测', en: 'Blind test', tier: 'secondary', Icon: Shuffle },
  { id: 'errors', zh: '错因档案', en: 'Error profile', compact: 'Errors', tier: 'secondary', Icon: Tag },
  { id: 'drill', zh: '分步刷题', en: 'Practice', tier: 'secondary', Icon: BookOpenCheck },
  { id: 'cloze', zh: '挖空回忆', en: 'Cloze', tier: 'secondary', Icon: Brain },
] as const;
export type PracticeTab = typeof tabs[number]['id'] | 'mock' | 'graph';

const Scratchpad = lazy(() => import('@/components/canvas/Scratchpad'));
const OcclusionEditor = lazy(() => import('@/components/canvas/OcclusionEditor'));
const OcclusionReview = lazy(() => import('@/components/canvas/OcclusionReview'));

function WorkingPaper({ scopeId, item, version, lang, image }: {
  scopeId: string; item: string; version: string; lang: Lang; image?: string;
}) {
  const [open, setOpen] = useState(false);
  const zh = lang === 'zh';
  if (!scopeId || !item) return null;
  return <div className="study-working">
    <button type="button" data-testid="scratch-toggle" aria-expanded={open} className="study-quiet"
      onClick={() => setOpen(!open)}>
      <PenLine size={16} />{zh ? (open ? '收起演草纸' : '演草纸') : (open ? 'Close scratchpad' : 'Scratchpad')}
    </button>
    {open && <Suspense fallback={<small>{zh ? '正在打开演草纸…' : 'Opening scratchpad…'}</small>}>
      <Scratchpad key={scopeId + ':' + item + ':' + version} {...{ scopeId, item, version, lang, image }} />
    </Suspense>}
  </div>;
}

const PracticeRadar = lazy(() => import('@/components/PracticeRadar'));

export interface PracticeViewProps {
  scopeId: string;
  initialCardId?: number | null;
  course: string;
  outline?: OutlineResponse | null;
  initialSubTab?: PracticeTab;
  onSubTabChange?: (tab: PracticeTab) => void;
  onDueCountChange: (count: number) => void;
  onJumpToConcept: (conceptId: number) => void;
  onOpenMock?: () => void;
  onOpenGraph?: () => void;
  embeddedMock?: ReactNode;
  embeddedGraph?: ReactNode;
  onRunLens?: (lensId: string, opts?: {
    conceptId?: number | null; questionId?: number | null; topic?: string; autoRun?: boolean; onUse?: () => void;
  }) => void;
  onRunAsyncJob: <T>(
    task: string,
    params: Record<string, unknown>,
    label: string,
    onDone?: (result: T) => void,
  ) => Promise<T | null>;
  onOpenSettings: () => void;
  lang: Lang;
  focusPlan?: PracticeFocusPlan | null;
  cardPlan?: { id: number; firstStepOnly: boolean; minutes: number; remaining: number };
  onPlanNext?: () => void;
  planBusy?: boolean;
  closedBook?: boolean;
  onProgress?: () => void;
  onTrace?: (id: number, questionId: number) => void;
}

export function PracticeView({
  course, scopeId, initialCardId, outline,
  initialSubTab = 'fsrs',
  onSubTabChange,
  onDueCountChange,
  onJumpToConcept,
  onOpenMock,
  onOpenGraph,
  embeddedMock,
  embeddedGraph,
  onRunLens,
  onRunAsyncJob,
  onOpenSettings,
  lang,
  focusPlan,
  cardPlan,
  onPlanNext,
  planBusy = false,
  closedBook = true,
  onProgress, onTrace,
}: PracticeViewProps) {
  const zh = lang === 'zh';
  const { study, source } = useWorkspace();
  const drillFilters = useStore(study.filters);
  const filters = [
    drillFilters.only_mistakes && (zh ? '只看错题' : 'Missed only'),
    drillFilters.min_stars && (zh ? `至少 ${drillFilters.min_stars} 星` : `${drillFilters.min_stars}+ stars`),
  ].filter(Boolean).join(' · ');
  const [unfilteredCount, setUnfilteredCount] = useState<number | null>(null);
  const [subTab, setSubTab] = useState<PracticeTab>(initialSubTab);
  const selectSubTab = useCallback((next: PracticeTab) => {
    setSubTab(next);
    onSubTabChange?.(next);
  }, [onSubTabChange]);
  const inputRef = useRef<HTMLInputElement>(null);
  const answerRef = useRef<HTMLTextAreaElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const gradeRef = useRef<HTMLElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const [clozeIdx, setClozeIdx] = useState(0);
  const [evergreenBusy, setEvergreenBusy] = useState(false);

  // Sync sub-tab when parent navigates directly to FSRS
  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

  // Six-step practice state
  const [state, setState] = useState<PracticeState | null>(null);
  const questionMotion = useStepMotion<HTMLElement>(state?.id ?? '', 1);
  const [loadingPractice, setLoadingPractice] = useState(false);
  const [busyPractice, setBusyPractice] = useState(false);
  const [intuitionTextDraft, setIntuitionText] = useDraft('');
  const [answerTextDraft, setAnswerText] = useDraft('');
  const [selectedTag, setSelectedTag] = useState<MistakeTag | ''>('');
  const [gradeNoteDraft, setGradeNote] = useDraft('');
  const [gradePhoto, setGradePhoto] = useState<MediaItem | null>(null);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [confidence, setConfidence] = useState<number | null>(null);
  const [usedSource, setUsedSource] = useState(false);
  const { sourceMode, sourceHost, showSource, closeSource } = useSourceLayout();
  const step = state?.step ?? 0;
  const origin = state?.trace?.find(item => item.kind === 'concept');
  const traceId = origin?.kind === 'concept' && typeof origin.concept_id === 'number' ? origin.concept_id : state?.practice_concept;
  const solving = step >= 1 && step <= 4;
  const drillClock = useRecallClock(subTab === 'drill' && solving && !busyPractice && !loadingPractice);
  const checkpoint = planCheckpoint(focusPlan, state);
  const busy = busyPractice || uploadingPhoto || loadingPractice || planBusy;
  const sourceKey = `cc_practice_hint_${course}`;
  function markAssistance() {
    if (!solving || subTab !== 'drill') return;
    setUsedSource(true);
    try { sessionStorage.setItem(sourceKey, String(state?.id)); } catch { /* In-memory evidence remains. */ }
  }
  const openCitation = (pageId: number, cite = '', quote?: string) => {
    if (busy) return;
    markAssistance();
    if (subTab !== 'drill' || pageId !== state?.page_id || quote) {
      source.set({ pageId, cite, quote });
      return;
    }
    showSource();
  };

  const openSource = () => { if (state?.page_id) openCitation(state.page_id, state.cite); };

  // FSRS queue. The mistake report loads separately, only on demand.
  const cardStore = useMemo(() => createStore<SrsCard[]>([]), [course]);
  const cards = useStore(cardStore);
  const planId = subTab === 'fsrs' ? cardPlan?.id : undefined;
  const [reviewedPlanCard, setReviewedPlanCard] = useState(false);
  const [editing, setEditing] = useState(false);
  const editorTrigger = useRef<HTMLButtonElement>(null);
  const returnToEditorTrigger = useRef(false);
  useEffect(() => {
    if (!editing && returnToEditorTrigger.current && !editorTrigger.current?.disabled) {
      editorTrigger.current?.focus();
      returnToEditorTrigger.current = false;
    }
  });
  const [leading, setLeading] = useState<number[]>(initialCardId ? [initialCardId] : []);
  const lead = !planId && subTab === 'fsrs' ? leading[0] : undefined;
  const [imageReady, setImageReady] = useState('');
  const [checked, setChecked] = useState<number | undefined>();
  const [queueFailed, setQueueFailed] = useState(false);
  const queueVersion = useRef(0);
  const courseVersion = useRef(0);
  useEffect(() => () => {
    queueVersion.current++;
    courseVersion.current++;
  }, [course]);
  const [showRadar, setShowRadar] = useState(false);
  const [radarRevision, setRadarRevision] = useState(0);
  const [loadingFsrs, setLoadingFsrs] = useState(true);
  const [generatingCards, setGeneratingCards] = useState(false);
  const [flipped, setFlipped] = useState(false);
  const [reviewTag, setReviewTag] = useState<MistakeTag | ''>('');
  const [reviewNoteDraft, setReviewNote] = useDraft('');
  const [reviewConfidence, setReviewConfidence] = useState<number | null>(null);
  const [reviewAnswer, setReviewAnswer] = useDraft('');
  const [peeked, setPeeked] = useState(false);
  const [lastReviewedInfo, setLastReviewedInfo] = useState<{
    due_at: string; metrics?: { duration_ms?: number; confidence?: number | null; calibration_gap?: number | null };
  } | null>(null);
  const [submittingReview, setSubmittingReview] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string; meta?: string } | null>(null);
  const queueLoading = loadingFsrs && (subTab === 'fsrs' || subTab === 'cloze');
  const cardBusy = queueLoading || generatingCards || submittingReview || evergreenBusy || planBusy;
  const cardClock = useRecallClock(subTab === 'fsrs' && !!cards.length && !flipped && !cardBusy);
  const statusVersion = useRef(0);
  const clearDraft = useCallback(() => {
    setIntuitionText('');
    setAnswerText('');
    setSelectedTag('');
    setGradeNote('');
    setGradePhoto(null);
    setConfidence(null);
    setUploadingPhoto(false);
  }, [setIntuitionText, setAnswerText, setGradeNote]);

  // Use the current question's server projection. No second request or
  // dependence on the first page of recommendations, even for large courses.
  const [retest, setRetest] = useState(() => prepareRetest(''));
  useAttemptDraft({
    type: 'practice', course, clock: drillClock, mapping: retest,
    store: step === 3 ? intuitionTextDraft : answerTextDraft,
    attempt: !state ? undefined : state.id && (step === 3 || step === 4)
      ? [state.id, state.page_id, step].join('/') : null,
  });
  const currentQuestion = useRef<{ course: string; id: number | null; options: string } | null>(null);
  const enterQuestion = useCallback((res: PracticeState, resume = false) => {
    const previous = currentQuestion.current;
    if (resume && previous?.course === course && previous.id === res.id && previous.options === res.options) {
      // A status refresh (e.g. after changing language) is still the same
      // attempt. Keep its option order, source-use flag and solving clock.
      setState(res);
      return;
    }
    currentQuestion.current = { course, id: res.id, options: res.options };
    setRetest(prepareRetest(res.options || '', res.retest?.qid === res.id ? res.retest : null));
    clearDraft();
    let assisted = false;
    try {
      assisted = resume && res.step > 0 && res.step < 5 && sessionStorage.getItem(sourceKey) === String(res.id);
      if (!assisted) sessionStorage.removeItem(sourceKey);
    } catch { /* Storage is optional. */ }
    setUsedSource(assisted);
    closeSource();
    drillClock.reset();
    setState(res);
  }, [drillClock, course, sourceKey, clearDraft, closeSource]);

  const statusRequest = useRef<AbortController | null>(null);
  const queueRequest = useRef<AbortController | null>(null);
  const loadPracticeStatus = useCallback(async () => {
    statusRequest.current?.abort();
    const { signal } = statusRequest.current = new AbortController();
    const version = ++statusVersion.current;
    setLoadingPractice(true);
    try {
      const res = await apiPost<PracticeState>('status', { course, lang }, undefined, signal);
      if (version === statusVersion.current) enterQuestion(res, true);
    } catch (err) {
      if (version === statusVersion.current) toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (version === statusVersion.current) setLoadingPractice(false);
    }
  }, [course, lang, enterQuestion]);

  const resetReview = useCallback(() => {
    cardClock.reset();
    setFlipped(false);
    setImageReady('');
    setChecked(undefined);
    setPeeked(false);
    setReviewConfidence(null);
    setReviewTag('');
    setReviewNote('');
    setReviewAnswer('');
  }, [cardClock, setReviewNote, setReviewAnswer]);

  const loadFsrs = useCallback(async () => {
    queueRequest.current?.abort();
    const { signal } = queueRequest.current = new AbortController();
    const version = ++queueVersion.current;
    const current = () => version === queueVersion.current;
    setQueueFailed(false);
    if (planId && reviewedPlanCard) {
      cardStore.set([]);
      setLoadingFsrs(false);
      return;
    }
    const focus = planId || lead;
    const receiveCards = ({ cards: list = [], scope_id }: { cards: SrsCard[]; scope_id?: string }) => {
      if (!current()) return;
      if (scope_id && scope_id !== scopeId) throw new Error('Course changed');
      if (focus && (list.length !== 1 || list[0]?.id !== focus)) throw new Error('Missing study-plan card');
      const prev = cardStore.get()[0];
      if (prev?.id !== list[0]?.id || prev?.anchor?.version !== list[0]?.anchor?.version) resetReview();
      cardStore.set(list.map(card => reviewPresentation(card)));
      const filters = study.filters.get();
      if (!focus && !filters.only_mistakes && !filters.min_stars && list.length < 100) onDueCountChange(list.length);
    };
    setLoadingFsrs(true);
    try {
      receiveCards(await apiPost<{ cards: SrsCard[] }>(
        'review_queue', focus ? { course, focus_card_id: focus } : { course, limit: 100, ...study.drillOptions() }, receiveCards, signal,
      ));
    } catch {
      if (current()) {
        cardStore.set([]);
        setQueueFailed(true);
      }
    } finally {
      if (current()) setLoadingFsrs(false);
    }
  }, [course, cardStore, onDueCountChange, study, resetReview, planId, lead, scopeId, reviewedPlanCard]);

  useEffect(() => {
    void loadPracticeStatus();
    return () => { statusVersion.current++; statusRequest.current?.abort(); };
  }, [loadPracticeStatus]);

  useEffect(() => {
    if (subTab === 'fsrs' || subTab === 'cloze') void loadFsrs();
    else setShowRadar(false);
    return () => { queueVersion.current++; queueRequest.current?.abort(); };
  }, [subTab, loadFsrs]);


  useEffect(() => {
    if (subTab !== 'drill' || !state?.id || document.activeElement?.getAttribute('role') === 'tab') return;
    if (step === 3) inputRef.current?.focus({ preventScroll: true });
    if (step === 4) answerRef.current?.focus({ preventScroll: true });
    const anchor = step === 5 ? gradeRef.current : step === 3 ? inputRef.current
      : step === 4 ? answerRef.current : sheetRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    if (rect.top < 64 || rect.top > window.innerHeight - 125) {
      anchor.scrollIntoView({ block: step === 3 || step === 4 ? 'center' : 'start' });
    }
  }, [step, state?.id, subTab]);

  const writing = useRef(false);
  const notifyProgress = () => {
    setRadarRevision(n => n + 1);
    onProgress?.();
  };
  const callPractice = async (action: string, params: Record<string, unknown> = {}) => {
    if (writing.current || busy) return;
    writing.current = true;
    const version = courseVersion.current;
    setBusyPractice(true);
    try {
      const filters = action === 'next' ? study.drillOptions() : {};
      const payload = { course, lang, timezone: getLocalTimezone(), ...filters, ...params };
      const res = action === 'grade' && gradePhoto
        ? await onRunAsyncJob<PracticeState & { error?: string; code?: string }>(
          'grade',
          { ...payload, media_id: gradePhoto.id },
          zh ? '正在转写手写作答并批改…' : 'Reading handwriting and grading…',
        )
        : await apiPost<PracticeState>(action, payload);
      if (version !== courseVersion.current || !res) return;
      if (typeof res.step !== 'number') {
        const error = 'error' in res && typeof res.error === 'string' ? res.error : '';
        toast.error(error || (zh ? '未完成批改，作答已保留。' : 'Could not grade. Your draft is still here.'));
        return;
      }
      if (action === 'submit-intuition' && res.step === 4) setIntuitionText('');
      if ((action === 'next' && res.step === 1) || action === 'variant' ||
          state?.id !== res.id || state?.options !== res.options) {
        enterQuestion(res);
      } else {
        setState(res);
      }
      if (action === 'grade' || action === 'practice_reveal') {
        clearDraft();
        setUsedSource(false);
        try { sessionStorage.removeItem(sourceKey); } catch { /* Storage is optional. */ }
      }
      if (['grade', 'practice_reveal', 'confidence', 'tag'].includes(action)) notifyProgress();
      if (action === 'grade' && res.graded_score != null) {
        playSound(res.graded_score === 100 ? 'checkPass' : 'checkMiss');
      } else {
        playSound('pebble');
      }
    } catch (err) {
      if (version === courseVersion.current) toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      writing.current = false;
      if (version === courseVersion.current) setBusyPractice(false);
    }
  };

  const handleSubmitIntuition = () => {
    const intuition = intuitionTextDraft.get().trim();
    if (intuition) void callPractice('submit-intuition', { intuition: retest.toOriginal(intuition) });
  };

  const isShuffledRetest = retest.displayToOriginal.some((v, i) => v !== i);
  const handleGrade = () => {
    const answer = answerTextDraft.get().trim();
    if (!answer && (!gradePhoto || isShuffledRetest)) return;
    const payload: Record<string, unknown> = {
      answer: retest.toOriginal(answer),
      duration_ms: drillClock.milliseconds(),
      used_hint: usedSource,
      closed_book: closedBook,
    };
    if (confidence !== null) payload.confidence = confidence;
    if (selectedTag) payload.mistake_tag = selectedTag;
    if (gradeNoteDraft.get().trim()) payload.note = gradeNoteDraft.get().trim();
    void callPractice('grade', payload);
  };

  const handleGenerateFlashcards = async () => {
    if (cardBusy) return;
    const version = courseVersion.current;
    setGeneratingCards(true);
    try {
      const res = await apiPost<{ cards: SrsCard[] }>('flashcards', { course, learned_only: true });
      if (version !== courseVersion.current) return;
      if (!res.cards.length) {
        toast.info(lang === 'zh' ? '学通第一节后，就可以为它补充推理和迁移闪卡。'
          : 'Pass a lesson to add reasoning and transfer cards for it.');
        return;
      }
      notifyProgress();
      playSound('crystal');
      toast.success(
        lang === 'zh'
          ? `已生成 ${res.cards.length} 张推理/迁移闪卡`
          : `Generated ${res.cards.length} flashcards`,
      );
      await loadFsrs();
    } catch (err) {
      if (version === courseVersion.current) toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setGeneratingCards(false);
    }
  };

  const currentCard = cards[0] ?? null;
  const cardMedia = currentCard?.media ?? [];
  const isVisionCard = currentCard?.card_type === 'vision';
  const occlusion = currentCard?.card_type === 'occlusion' ? currentCard.anchor : undefined;
  const waitingForImage = !!occlusion && imageReady !== occlusion.version;
  const restricted = peeked || !closedBook || checked === 0;
  const manualEvergreen = Boolean(currentCard?.manual_evergreen ?? currentCard?.evergreen);

  function flipCard(reveal = false) {
    if (cardBusy || flipped || waitingForImage) return;
    if (occlusion && currentCard?.recall_target) {
      const evidence = pocketEvidence(currentCard.recall_target, reveal ? '' : reviewAnswer.get());
      setChecked(evidence.score);
      reveal ||= evidence.peeked;
    }
    setPeeked(reveal);
    setFlipped(true);
    playSound('flip');
  }

  const handleReviewCard = async (level: MasteryLevel) => {
    if (!currentCard || !flipped || cardBusy || writing.current || (restricted && level > 1)) return;
    const version = ++queueVersion.current;
    writing.current = true;
    setSubmittingReview(true);
    setFlipped(false);
    try {
      const payload: Record<string, unknown> = {
        course,
        card_id: currentCard.id,
        ...(currentCard.anchor && { scope_id: scopeId, card_version: currentCard.anchor.version }),
        ...(checked !== undefined && { recall_score: checked }),
        mastery_level: level,
        closed_book: closedBook && !peeked,
        uncertain: level === 3,
        peeked_answer: peeked,
        timezone: getLocalTimezone(),
        duration_ms: cardClock.milliseconds(),
      };
      if (reviewConfidence !== null && !peeked) payload.confidence = reviewConfidence;
      if (reviewTag) payload.mistake_tag = reviewTag;
      if (reviewNoteDraft.get().trim()) payload.note = reviewNoteDraft.get().trim();
      type ReviewResult = { card: SrsCard; metrics?: { duration_ms?: number; confidence?: number | null; calibration_gap?: number | null } };
      const res = await optimisticUpdate<SrsCard[], ReviewResult>(
        'fsrs', cardStore, list => list.filter(card => card.id !== currentCard.id),
        () => apiPost<ReviewResult>('review', payload),
      );
      if (version !== queueVersion.current) return;
      notifyProgress();
      resetReview();
      setLastReviewedInfo({ due_at: res.card.due_at, metrics: res.metrics });
      playSound(level >= 4 && reviewTag !== 'guessed' ? 'checkPass' : 'checkMiss');
      if (planId) setReviewedPlanCard(true);
      else if (lead) setLeading(ids => ids.slice(1));
      else await loadFsrs();
    } catch (err) {
      if (version !== queueVersion.current) return;
      setFlipped(true);
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      writing.current = false;
      setSubmittingReview(false);
    }
  };

  const hasOverlay = useOverlayGuard();
  useEffect(() => {
    if (lightbox || busy || cardBusy || editing) return;
    if (subTab === 'drill') {
      if (step === 3 || step === 4 || !state || (!step && state.total_count <= 0)) return;
      return bindShortcuts({
        Space: () => {
          if (hasOverlay()) return false;
          if (checkpoint?.ready && onPlanNext) onPlanNext();
          else void callPractice('next');
        },
      });
    }
    if (planId && reviewedPlanCard && onPlanNext) {
      return bindShortcuts({ Space: () => hasOverlay() ? false : onPlanNext() });
    }
    if (subTab !== 'fsrs' || !currentCard) return;
    const rate = (level: MasteryLevel) => {
      if (hasOverlay() || !flipped) return false;
      void handleReviewCard(level);
    };
    return bindShortcuts({
      Space: () => {
        if (hasOverlay() || flipped) return false;
        flipCard();
      },
      '0': () => rate(0), '1': () => rate(1), '2': () => rate(2), '3': () => rate(3), '4': () => rate(4), '5': () => rate(5),
    });
  }, [subTab, currentCard, busy, cardBusy, editing, lightbox, flipped, hasOverlay, handleReviewCard, step, state, checkpoint, onPlanNext, callPractice, planId, reviewedPlanCard]);


  const clozeDeck = useMemo(() => subTab === 'cloze' ? buildClozeDeck(cards, '', 40) : [], [cards, subTab]);
  const filteredEmpty = !!filters && !planId && !lead && !queueLoading && !queueFailed &&
    ((subTab === 'fsrs' && !cards.length) || (subTab === 'cloze' && !clozeDeck.length));
  useEffect(() => {
    setUnfilteredCount(null);
    if (!filteredEmpty) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { cram_24h_mode } = study.drillOptions();
    void apiPost<{ cards: SrsCard[]; scope_id?: string }>('review_queue',
      { course, limit: 100, cram_24h_mode }, undefined, signal).then(result => {
        if (signal.aborted || (result.scope_id && result.scope_id !== scopeId)) return;
        setUnfilteredCount(subTab === 'cloze' ? buildClozeDeck(result.cards, '', 40).length : result.cards.length);
      }).catch(() => { /* Clearing filters still works without a preview count. */ });
    return () => controller.abort();
  }, [filteredEmpty, subTab, course, scopeId, study]);
  const clearFilters = () => {
    study.filters.set({});
    setClozeIdx(0);
    if (subTab === 'fsrs' || subTab === 'cloze') void loadFsrs();
  };
  const currentCloze = clozeDeck[clozeIdx % Math.max(1, clozeDeck.length)] ?? null;

  const handleToggleCardEvergreen = async (card: SrsCard) => {
    if (cardBusy) return;
    setEvergreenBusy(true);
    try {
      const next = !manualEvergreen;
      const result = await study.setEvergreen(course, { card_id: card.id }, next);
      toast.success(evergreenSummary(result, lang));
      cardStore.set(cardStore.get().map(c => c.id === card.id
        ? { ...c, manual_evergreen: next, evergreen: c.post_exam || next } : c));
      playSound('snap');
      await loadFsrs();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setEvergreenBusy(false);
    }
  };

  const split = subTab === 'drill' && sourceMode === 'sidebar' && Boolean(state?.page_id);
  const questionMedia = state?.inline_media?.filter(m => m.kind === 'question') ?? [];

  const canNext = step === 1 || step === 2 || step === 5 || step === 6;

  const cardTitle = currentCard?.card_type === 'reasoning' ? zh ? '推理' : 'Reasoning'
    : currentCard?.card_type === 'transfer' ? zh ? '迁移' : 'Transfer'
    : currentCard?.card_type === 'question' ? zh ? '习题' : 'Question'
    : currentCard?.card_type === 'check' ? zh ? '自检' : 'Check'
    : currentCard?.card_type === 'excerpt' ? zh ? '原文摘录' : 'Excerpt'
    : occlusion ? zh ? '图像遮挡' : 'Occlusion'
    : isVisionCard ? zh ? '识图' : 'Image' : zh ? '闪卡' : 'Flashcard';

  const planButton = checkpoint?.ready && onPlanNext ? (
    <button type="button" className="study-primary" data-testid="practice-plan-next" aria-keyshortcuts="Space" onClick={onPlanNext} disabled={busy}>
      {planBusy ? <Loader2 size={16} className="animate-spin" aria-hidden /> : null}
      {checkpoint.remaining > 0 ? zh ? '继续包内下一题' : 'Next in plan'
        : zh ? '完成计划，回首页' : 'Finish and return home'}
      <ArrowRight size={16} />
    </button>
  ) : null;

  function renderDrill() {
    if (!state && loadingPractice) {
      return <div className="study-loading" role="status">{zh ? '正在读取进度…' : 'Loading progress…'}</div>;
    }
    if (!state) {
      return (
        <div className="study-empty">
          <h2>{zh ? '暂时无法读取进度' : 'Could not load your progress'}</h2>
          <button type="button" className="study-secondary" onClick={() => void loadPracticeStatus()}>
            <RefreshCw size={15} />{zh ? '重试' : 'Try again'}
          </button>
        </div>
      );
    }
    if (step === 0) {
      const hasQuestions = state.total_count > 0;
      return (
        <article className="study-stack study-start nw-swap-in">
          <div className="study-start-intro">
            <div className="study-row study-eyebrow">
              <BookOpenCheck size={18} />
              {zh ? `${state.total_count} 道原题` : `${state.total_count} ${state.total_count === 1 ? 'question' : 'questions'}`}
            </div>
            <h2>{hasQuestions ? zh ? '先读题，再一步步写出答案。' : 'Read, reason, then check your answer.'
              : zh ? '这门课还没有练习题' : 'No practice questions yet'}</h2>
            <p>
              {hasQuestions ? zh ? '按复习优先级选题。先写思路，再对照标答逐行检查。'
                : 'Start with a priority question. Write your approach before comparing your work line by line.'
                : zh ? '导入题目后可在这里练习，也可以先试试到期闪卡。'
                  : 'Import questions to practice here, or review your cards.'}
            </p>
          </div>
          {hasQuestions ? (
            <>
              <StudySteps labels={PRACTICE_STEPS} current={0} lang={lang} />
              <div className="study-between">
                <button type="button" data-testid="practice-start-btn" aria-keyshortcuts="Space" className="study-primary" disabled={busy} onClick={() => void callPractice('next')}>
                  {zh ? '开始第一题' : 'Start practice'}<ArrowRight size={17} />
                </button>
                <span className="study-caption study-desktop-tip">{zh ? '按空格开始或继续' : 'Space to start or continue'}</span>
              </div>
            </>
          ) : (
            <div className="study-row">
              <button type="button" className="study-secondary" onClick={() => selectSubTab('fsrs')}>
                <Layers size={16} />{zh ? '复习闪卡' : 'Review cards'}
              </button>
            </div>
          )}
        </article>
      );
    }
    return (
      <div className="study-stack">
        <StudySteps labels={PRACTICE_STEPS} current={step} lang={lang} />
        <article className="study-problem" data-testid="practice-stem" ref={questionMotion}>
          <div className="study-between">
            <div className="study-row">
              <span className="study-eyebrow">{state.chapter}</span>
              {state.label && <span className="study-caption">{state.label}</span>}
              {isShuffledRetest && (
                <span data-testid="retest-shuffled-badge" className="study-verified">
                  <ArrowRightLeft size={14} />{zh ? '复测已重排选项' : 'Retest shuffled'}
                </span>
              )}
            </div>
            {state.cite && state.page_id && (
              <button type="button" data-testid="practice-open-source" onClick={openSource} className="study-quiet" disabled={busy} title={state.cite}>
                <FileText size={15} aria-hidden /><span className="study-citation">{state.cite.replace(/^\(|\)$/g, '')}</span>
                {solving && !usedSource && closedBook && (zh ? '查看会记为参阅' : 'Assisted if opened')}
              </button>
            )}
          </div>
          <div className="study-question-layout" data-media={Boolean(questionMedia.length)}>
            <StreamMarkdown content={state.stem} className="study-question" lang={lang} />
            {!!questionMedia.length && (
              <div className="study-illustration">
                <InlineMediaText
                  content="" course={course} lang={lang} inlineMedia={questionMedia}
                  onOpenImage={(src, alt, meta) => setLightbox({ src, alt, meta })}
                />
              </div>
            )}
          </div>
          {state.options && (
            <DraftSlot store={answerTextDraft}>
              {value => (
                <PracticeChoices
                  options={retest.options} interactive={step === 4} disabled={busy}
                  answer={value} onChange={setAnswerText} lang={lang}
                  gradedKey={step >= 5 ? retest.toDisplay(state.answer) : undefined}
                />
              )}
            </DraftSlot>
          )}
          {step >= 2 && step <= 3 && state.keywords.length > 0 && (
            <div className="study-keywords nw-swap-in">
              {state.keywords.map((kw, index) => <span key={index}>{kw}</span>)}
            </div>
          )}
        </article>
        {state.id && <WorkingPaper key={state.id} scopeId={scopeId} item={'q:' + state.id} lang={lang}
          version={JSON.stringify([state.page_id, state.stem, state.options, questionMedia.map(m => [m.media_id, m.digest])])}
          image={questionMedia[0]?.digest ? getMediaUrl(course, questionMedia[0].media_id) +
            '?' + new URLSearchParams({ scope: scopeId, version: questionMedia[0].digest }) : undefined} />}
        {solving && (!closedBook || usedSource) && (
          <span className="study-assistance" role="status">
            <Eye size={15} />
            {usedSource ? zh ? '已使用辅助，本题记为参阅' : 'Assistance recorded for this question'
              : zh ? '开卷练习，不计独立通过' : 'Open book · assisted'}
          </span>
        )}
        {step === 3 && (
          <div className="study-composer nw-swap-in">
            <label className="study-prompt" htmlFor="study-intuition">{zh ? '你会从哪里入手？' : 'Where would you start?'}</label>
            <DraftSlot store={intuitionTextDraft}>
              {value => (
                <div className="study-row study-intuition">
                  <input
                    ref={inputRef}
                    id="study-intuition"
                    data-testid="practice-intuition-input"
                    type="text"
                    autoComplete="off"
                    readOnly={busy}
                    value={value}
                    onChange={e => setIntuitionText(e.target.value)}
                    onKeyDown={e => {
                      if (submitKey(e, false)) {
                        e.preventDefault();
                        handleSubmitIntuition();
                      }
                    }}
                    placeholder={zh ? '写思路，如「先算 3 × 5」，或写起始公式' : 'Describe your plan, e.g. multiply 3 × 5, or enter a formula'}
                  />
                  <button type="button" className="study-primary" data-testid="practice-intuition-submit" disabled={busy || !value.trim()} onClick={handleSubmitIntuition}>
                    {zh ? '进入推导' : 'Solve'} <kbd>↵</kbd>
                  </button>
                </div>
              )}
            </DraftSlot>
          </div>
        )}
        {step === 4 && (
          <div className="study-composer nw-swap-in">
            <label className="study-prompt" htmlFor="study-answer">
              {state.derivation[0]?.replace(state.cite, '').trim() || (zh ? '写下推导与结论' : 'Show your work')}
            </label>
            <DraftSlot store={answerTextDraft}>
              {value => (
                <div className="study-answer-box">
                  <textarea
                    ref={answerRef}
                    id="study-answer"
                    data-testid="practice-answer-input"
                    rows={3}
                    spellCheck={false}
                    value={value}
                    readOnly={busyPractice || planBusy}
                    onChange={e => setAnswerText(e.target.value)}
                    placeholder={state.options
                      ? zh ? '点选上方选项，或逐行写下依据，末行填答案字母' : 'Choose above or write your reasoning. Put the letters on the last line.'
                      : zh ? '每行一步，把最终答案放在最后一行' : 'One step per line, with your answer at the end'}
                    onKeyDown={e => {
                      if (submitKey(e)) {
                        e.preventDefault();
                        handleGrade();
                      }
                    }}
                  />
                  <div className="study-between study-answer-footer">
                    <HandwritingInput
                      course={course} photo={gradePhoto} onPhoto={setGradePhoto}
                      busy={uploadingPhoto} onBusy={setUploadingPhoto} disabled={busyPractice || planBusy}
                      shuffled={isShuffledRetest} lang={lang}
                    />
                    <button
                      type="button"
                      className="study-primary"
                      data-testid="practice-grade-btn"
                      aria-keyshortcuts="Control+Enter Meta+Enter"
                      disabled={busy || (!value.trim() && (!gradePhoto || isShuffledRetest))}
                      onClick={handleGrade}
                    >
                      {busyPractice && <Loader2 className="animate-spin" size={16} />}
                      {zh ? '提交批改' : 'Check answer'}
                      <kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'} ↵</kbd>
                    </button>
                  </div>
                </div>
              )}
            </DraftSlot>
            <div className="study-between study-options-row">
              <ConfidencePicker lang={lang} value={confidence} onChange={setConfidence} disabled={busy} />
              <ReviewNotes lang={lang} tag={selectedTag} note={gradeNoteDraft} setTag={setSelectedTag} setNote={setGradeNote} />
            </div>
          </div>
        )}
        {step >= 5 && (
          <section data-testid="practice-grade-result" className="study-stack study-grade nw-swap-in" ref={gradeRef}>
            <PracticeGrade
              key={state.id}
              state={state}
              course={course}
              lang={lang}
              retest={retest}
              busy={busyPractice || planBusy}
              onVerify={openSource}
              onGradeChange={callPractice}
              onJumpToConcept={onJumpToConcept}
              onImage={(src, alt, meta) => setLightbox({ src, alt, meta })}
            />
            {traceId && state.id && onTrace && state.graded_score != null && state.graded_score < 100 && (
              <div className="study-row">
                <button type="button" className="study-secondary" disabled={busyPractice || planBusy}
                  data-testid="practice-trace" onClick={() => state.id && onTrace(traceId, state.id)}>
                  {zh ? '追查错因 · 查看前置条件' : 'Trace the mistake · prerequisites'}
                </button>
              </div>
            )}
          </section>
        )}
        <div className="study-between study-flow-actions">
          <div className="study-row">
            {step === 1 && (
              <p className="study-caption">{zh ? '先找出已知条件与问题。' : 'Identify the givens and the goal.'}</p>
            )}
            {step === 2 && !checkpoint?.ready && (
              <p className="study-caption">{zh ? '这些信息对应哪些知识点？' : 'What do the keywords suggest?'}</p>
            )}
            {onRunLens && state.id && <button type="button" className="study-quiet" disabled={busy}
              data-testid="practice-question-help"
              onClick={() => {
                const version = courseVersion.current;
                const attempt = currentQuestion.current;
                onRunLens(selectedTag === 'no_idea' ? 'socratic_probe' : 'first_principles', {
                  questionId: state.id,
                  autoRun: false,
                  onUse: () => {
                    if (courseVersion.current === version && currentQuestion.current === attempt) markAssistance();
                  },
                  ...(isShuffledRetest && { topic: zh ? '请按选项内容解释，不用字母指代。' : 'Use option text instead of letters.' }),
                });
              }}>
              <Sparkles size={15} />
              {zh ? '拆解本题 · 可用 AI' : 'Work through this question · AI optional'}
              {solving && closedBook && !usedSource && (zh ? '（查看后记为参阅）' : ' (viewing counts as help)')}
            </button>}
            {(state.can_reveal ?? state.speedrun_available) && solving && (
              <button
                type="button"
                className="study-quiet"
                data-testid="practice-reveal-btn"
                disabled={busy}
                onClick={() => void callPractice('practice_reveal', { id: state.id, duration_ms: drillClock.milliseconds() })}
              >
                <Zap size={15} />{zh ? '查看解答，记为参阅' : 'Reveal solution (assisted)'}
              </button>
            )}
            {step >= 5 && !state.label.includes('AI-adapted') && (
              <button type="button" className="study-quiet" disabled={busy} onClick={() => void callPractice('variant')}>
                <ArrowRightLeft size={15} />{zh ? '练一道变式' : 'Try a variation'}
              </button>
            )}
          </div>
          <div className="study-row">
            {canNext && (
              <button
                type="button"
                data-testid="practice-next-btn"
                aria-keyshortcuts={!planButton ? 'Space' : undefined}
                className={planButton ? 'study-secondary' : 'study-primary'}
                onClick={() => void callPractice('next')}
                disabled={busy}
              >
                {step === 1 && checkpoint?.firstStepOnly ? zh ? '确认已知条件 (2/6)' : 'Confirm givens (2/6)'
                  : step === 6 && state.total_count === 1 ? zh ? '再练本题' : 'Retry question'
                  : step === 6 ? zh ? '下一题' : 'Next question'
                  : zh ? `${PRACTICE_STEPS[step].zh} (${step + 1}/6)` : `${PRACTICE_STEPS[step].en} (${step + 1}/6)`}
                <ArrowRight size={16} />
              </button>
            )}
            {planButton}
          </div>
        </div>
      </div>
    );
  }

  function renderMedia(media: MediaItem[], front: boolean) {
    if (!media.length) return null;
    const alt = front ? zh ? '闪卡题图' : 'Card image' : zh ? '参考图片' : 'Reference image';
    return (
      <div className="study-card-media">
        {media.map(item => (
          <button
            type="button"
            key={item.id}
            onClick={() => setLightbox({
              src: getMediaUrl(course, item.id), alt, meta: `${item.width} × ${item.height} · ${item.mime}`,
            })}
          >
            <img loading="lazy" decoding="async" src={getMediaUrl(course, item.id)} alt={alt} />
          </button>
        ))}
      </div>
    );
  }

  function renderCards() {
    if (editing && subTab === 'fsrs') return (
      <Suspense fallback={<div role="status">{zh ? '正在打开编辑器…' : 'Opening editor…'}</div>}>
        <OcclusionEditor course={course} scopeId={scopeId} lang={lang} onClose={() => {
          returnToEditorTrigger.current = true;
          setEditing(false);
        }}
          onSaved={ids => {
            setEditing(false);
            resetReview();
            cardStore.set([]);
            setLeading(ids);
            if (ids[0] === lead) void loadFsrs();
            notifyProgress();
            toast.success(zh ? ids.length + ' 张遮挡卡已加入复习' : ids.length + ' occlusion cards ready');
          }} />
      </Suspense>
    );
    const count = subTab === 'cloze' ? clozeDeck.length : cards.length;
    return (
      <section className="study-stack" data-testid={subTab === 'cloze' ? 'cloze-view' : undefined}>
        <header className="study-between study-cards-header">
          <div className="study-row">
            <span className="study-eyebrow study-recall-count">
              {lead ? (zh ? '指定复习 · ' : 'Focused · ') + leading.length : planId ? zh ? '计划闪卡' : 'Scheduled task'
                : !count && (queueLoading || queueFailed) ? (zh ? '到期队列' : 'Due queue')
                : <><NumberFlow value={count} /> {zh ? '张待复习' : 'due'}</>}
            </span>
            {lastReviewedInfo && (
              <div data-testid="fsrs-last-due" role="status" className="study-caption study-row">
                <CheckCircle2 size={14} className="text-[var(--good)]" />
                {zh ? '上一张' : 'Previous card'} · {formatDueRelative(lastReviewedInfo.due_at, lang)}
                <Timing data={lastReviewedInfo.metrics} lang={lang} />
              </div>
            )}
          </div>
          {!planId && <div className="study-row">
            {lead && <button type="button" className="study-quiet" disabled={cardBusy} onClick={() => setLeading([])}>
              {zh ? '返回到期队列' : 'Back to due cards'}
            </button>}
            {subTab === 'fsrs' && scopeId && <button type="button" ref={editorTrigger} data-testid="occlusion-create"
              className="study-secondary" disabled={cardBusy} onClick={() => setEditing(true)}>
              <Scan size={16} />{zh ? '图像遮挡制卡' : 'Image occlusion'}
            </button>}
            <button
              type="button"
              className="study-quiet"
              disabled={cardBusy}
              aria-pressed={Boolean(drillFilters.only_mistakes)}
              onClick={() => {
                study.filters.set(prev => ({ ...prev, only_mistakes: !prev.only_mistakes }));
                void loadFsrs();
              }}
            >
              <Tag size={15} />{zh ? '只看错题' : 'Missed only'}
            </button>
            <button
              type="button"
              data-testid="fsrs-generate-btn"
              className="study-secondary"
              disabled={cardBusy}
              onClick={handleGenerateFlashcards}
            >
              {generatingCards ? <Loader2 className="animate-spin" size={15} /> : <Sparkles size={15} />}
              {zh ? '补充已学闪卡' : 'Add learned cards'}
            </button>
          </div>}
        </header>
        {planId && reviewedPlanCard ? (
          <div className="study-empty nw-swap-in" role="status">
            <CheckCircle2 size={34} className="text-[var(--good)]" />
            <h2>{zh ? '已记录本次回忆' : 'Review saved'}</h2>
            <button type="button" className="study-primary" data-testid="card-plan-next" disabled={cardBusy} onClick={onPlanNext}>
              {cardPlan?.remaining ? zh ? '继续下一项' : 'Next task' : zh ? '结束本组' : 'Finish set'}<ArrowRight size={16} />
            </button>
          </div>
        ) : queueFailed ? (
          <div className="study-empty nw-swap-in" role="alert">
            <h2>{zh ? '无法读取复习卡片' : 'Could not load cards'}</h2>
            <button className="study-secondary" type="button" onClick={() => void loadFsrs()}>{zh ? '重试' : 'Retry'}</button>
          </div>
        ) : cardBusy && !count ? (
          <div className="study-loading" role="status">
            <Loader2 size={16} className="animate-spin" />{zh ? '正在更新队列…' : 'Updating queue…'}
          </div>
        ) : !currentCard || (subTab === 'cloze' && !currentCloze) ? (
          <NaiWaReviewEmpty
            pose={subTab === 'cloze' ? 'thinking' : 'clear'}
            title={filteredEmpty ? (zh ? '当前筛选下没有可复习的卡片' : 'No cards match these filters')
              : subTab === 'cloze' ? zh ? '暂无适合挖空的到期卡片' : 'No due cards available for cloze'
              : zh ? '到期卡片已清空' : 'All caught up'}
            detail={filteredEmpty ? (zh ? '清除筛选后可查看本页的全部待复习卡片。' : 'Clear filters to see all due cards for this mode.')
              : subTab === 'cloze'
              ? (zh ? '带有答案关键词的到期卡片会出现在这里，也可以先做分步练习。'
                : 'Due cards with recall keywords appear here. You can practice questions in the meantime.')
              : (zh ? '学通小节后，核心知识、易错点和关联原题会自动加入复习。'
                : 'Passed lessons add key ideas, pitfalls and linked questions automatically.')}
          >
            {filteredEmpty && <button type="button" className="study-primary" onClick={clearFilters} disabled={cardBusy}>
              {unfilteredCount === null ? (zh ? '清除筛选' : 'Clear filters')
                : zh ? `清除筛选（查看 ${unfilteredCount} 张）` : `Clear filters (show ${unfilteredCount})`}
            </button>}
            <button type="button" className="study-secondary" onClick={() => selectSubTab('drill')}>
              {zh ? '分步刷题' : 'Practice questions'} <ArrowRight size={16} />
            </button>
          </NaiWaReviewEmpty>
        ) : subTab === 'cloze' && currentCloze ? (
          <ClozeRecall
            key={course + '/' + currentCloze.cardId + '/' + clozeIdx}
            item={currentCloze}
            lang={lang}
            busy={cardBusy}
            closedBook={closedBook}
            onSkip={() => setClozeIdx(i => i + 1)}
            onReview={async input => {
              if (cardBusy || writing.current) return;
              const version = courseVersion.current;
              setSubmittingReview(true);
              writing.current = true;
              try {
                const res = await apiPost<{ card: SrsCard }>('review', { course, ...input });
                if (version !== courseVersion.current) return;
                cardStore.set(cardStore.get().filter(card => card.id !== input.card_id));
                resetReview();
                setLastReviewedInfo({ due_at: res.card.due_at });
                setClozeIdx(0);
                notifyProgress();
                playSound(input.mastery_level >= 4 ? 'checkPass' : 'checkMiss');
                await loadFsrs();
              } catch (err) {
                if (version === courseVersion.current) toast.error(err instanceof Error ? err.message : String(err));
              } finally {
                writing.current = false;
                setSubmittingReview(false);
              }
            }}
          />
        ) : (
          <article data-testid="fsrs-card" className="study-stack nw-step-in" key={currentCard.id}>
            <div className="study-between">
              <div className="study-row study-caption">
                <strong>{reviewKind(currentCard, lang)}</strong>
                <span>{cardTitle}</span>
                {currentCard.tier && <span>{zh ? ({ T0: '核心', T1: '重点', T2: '拓展' })[currentCard.tier] : currentCard.tier}</span>}
                <span>· {zh ? `已复习 ${currentCard.reps} 次` : `${currentCard.reps} reviews`}</span>
                {currentCard.post_exam && <span>{zh ? '考后常青' : 'After exam'}</span>}
                {typeof currentCard.desired_retention === 'number' && (
                  <span>· {zh ? '复习安排目标记忆率' : 'Target'} {Math.round(currentCard.desired_retention * 100)}%</span>
                )}
                {currentCard.dispute_priority && <span className="study-assistance">{zh ? '争议优先' : 'Dispute priority'}</span>}
              </div>
              <button
                type="button"
                aria-pressed={manualEvergreen}
                disabled={cardBusy}
                className="study-quiet"
                onClick={() => void handleToggleCardEvergreen(currentCard)}
              >
                <Star size={15} fill={manualEvergreen ? 'currentColor' : 'none'} />
                {zh ? '常青星标' : 'Evergreen'}
              </button>
            </div>
            {isVisionCard && renderMedia(cardMedia.slice(0, 1), true)}
            <div data-testid="fsrs-card-front">
              <StreamMarkdown content={currentCard.front} lang={lang} className="study-question" />
            </div>
            {occlusion && <Suspense fallback={<small>{zh ? '打开图卡…' : 'Opening image…'}</small>}>
              <OcclusionReview key={scopeId + ':' + occlusion.version} course={course} scopeId={scopeId} anchor={occlusion} revealed={flipped}
                onReady={setImageReady} lang={lang} />
            </Suspense>}
            <WorkingPaper scopeId={scopeId} item={'card:' + currentCard.id} lang={lang}
              version={currentCard.anchor?.version ?? JSON.stringify([currentCard.question_id, currentCard.front, cardMedia.map(m => [m.id, m.digest])])} />
            {!flipped ? (
              <div className="study-composer">
                <div className="study-answer-box">
                  <DraftSlot store={reviewAnswer}>
                    {value => (
                      <textarea
                        rows={2}
                        value={submittingReview ? '' : value}
                        placeholder={occlusion && currentCard.recall_target
                          ? (zh ? '输入问号处的答案，留空会记为未答出。' : 'Enter the hidden label. Blank counts as missed.')
                          : zh ? '先回忆。可写下答案作对照，评分后清空。' : 'Recall first. Type an optional answer to compare. It clears after rating.'}
                        aria-label={zh ? '我的作答（可选）' : 'My answer (optional)'}
                        readOnly={cardBusy}
                        spellCheck={false}
                        onChange={event => setReviewAnswer(event.target.value)}
                        onKeyDown={event => {
                          if (submitKey(event)) {
                            event.preventDefault();
                            flipCard();
                          }
                        }}
                      />
                    )}
                  </DraftSlot>
                  <div className="study-between study-answer-footer">
                    <button type="button" className="study-quiet" disabled={cardBusy || waitingForImage} onClick={() => flipCard(true)}>
                      <Eye size={15} />{zh ? '忘记了，直接看答案' : 'Forgot · reveal'}
                    </button>
                    <button
                      type="button"
                      data-testid="fsrs-flip-btn"
                      aria-keyshortcuts="Space"
                      className="study-primary"
                      disabled={cardBusy || waitingForImage}
                      onClick={() => flipCard()}
                    >
                      {zh ? '已作答，核对' : 'Check my answer'}<kbd>{zh ? '空格' : 'Space'}</kbd>
                    </button>
                  </div>
                </div>
                <ConfidencePicker lang={lang} value={submittingReview ? null : reviewConfidence} onChange={setReviewConfidence} disabled={cardBusy} />
                {!closedBook && <p className="study-assistance">{zh ? '开卷复习按辅助回忆记录。' : 'Open-book review counts as assisted.'}</p>}
              </div>
            ) : (
              <div className="study-stack nw-swap-in" data-testid="fsrs-card-back">
                {checked !== undefined && <strong data-testid="occlusion-verdict" className={checked ? 'study-verified' : 'study-assistance'}>
                  {checked ? (zh ? '核对一致' : 'Match') : (zh ? '未答出或与标签不符' : 'Missed or different label')}
                </strong>}
                <DraftSlot store={reviewAnswer}>
                  {value => value.trim() ? (
                    <StudyComparison response={value} reference={currentCard.back} lang={lang} />
                  ) : (
                    <div className="study-prose study-wording">
                      <h2 className="study-eyebrow">{zh ? '参考答案' : 'Reference answer'}</h2>
                      <StreamMarkdown content={currentCard.back} lang={lang} />
                    </div>
                  )}
                </DraftSlot>
                <ShareStudy key={currentCard.id} lang={lang} value={{
                  question: currentCard.front, answer: reviewAnswer.get(), reference: currentCard.back,
                }} />
                {!occlusion && renderMedia(isVisionCard ? cardMedia.slice(1) : cardMedia, false)}
                <div className="study-between study-options-row">
                  {currentCard.anchor?.page_id ? (
                    <button type="button" className="study-quiet" data-testid="card-source" onClick={() => source.set({
                      pageId: currentCard.anchor!.page_id!, cardId: currentCard.id, cite: currentCard.source_ref,
                      region: currentCard.anchor?.region, quote: currentCard.card_type === 'excerpt' ? currentCard.back : undefined,
                    })}>
                      <FileText size={15} />{zh ? '核对原文页' : 'Verify source'} {currentCard.source_ref}
                    </button>
                  ) : currentCard.source_ref && <div className="study-row study-caption">
                    <FileText size={15} /><StreamMarkdown content={currentCard.source_ref} lang={lang} />
                  </div>}
                  <ReviewNotes lang={lang} tag={reviewTag} note={reviewNoteDraft} setTag={setReviewTag} setNote={setReviewNote} />
                </div>
                {restricted && (
                  <span className="study-assistance" role="status">
                    {checked === 0 ? (zh ? '核对未通过，只能记为未答出。' : 'A failed check counts as missed.')
                      : zh ? '本次按参阅记录，选择「不会」或「做错」。' : 'Assisted recall. Choose None or Wrong.'}
                  </span>
                )}
                <p className="study-caption">{zh ? '下次复习时间为估计值，会根据历史表现和考试日期调整。' : 'Estimates vary with your history and exam date.'}</p>
                <div className="study-ratings" role="group" aria-label={zh ? '自评掌握度' : 'Rate your recall'}>
                  {MASTERY_LEVELS.map(row => (
                    <button
                      type="button"
                      key={row.level}
                      data-testid={`fsrs-rate-${row.level}`}
                      data-tone={row.tone}
                      aria-keyshortcuts={String(row.level)}
                      onClick={() => void handleReviewCard(row.level)}
                      disabled={cardBusy || (restricted && row.level > 1)}
                    >
                      <kbd>{row.level}</kbd>
                      <span>{zh ? row.shortZh : row.shortEn}</span>
                      <small className="basis-full">{reviewInterval(row.level, currentCard.reps, lang)}</small>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </article>
        )}
      </section>
    );
  }

  const hasGraph = Boolean(embeddedGraph || onOpenGraph);
  const modeLocked = editing || busyPractice || planBusy || submittingReview || uploadingPhoto;
  const keyboardTab = subTab === 'graph' || subTab === 'mock' ? 'fsrs' : subTab;
  return (
    <CitationScope course={subTab === 'drill' || (subTab === 'fsrs' && flipped) ? course : ''} onOpenPage={openCitation}>
    <div className="study-space study-practice" data-split={split} data-mode={subTab}>
      {split && (
        <div className="study-source" ref={sourceHost}>
          <SourcePane
            course={course} quote={state?.stem} pageId={state?.page_id ?? null} highlightCite={state?.cite || null}
            onClose={closeSource} onRunAsyncJob={onRunAsyncJob} onOpenSettings={onOpenSettings}
            lang={lang} className="h-full"
          />
        </div>
      )}
      <section className="study-practice-main">
        <header className="study-practice-header">
          <div className="study-review-strip" data-testid="review-mode-rail">
            <div role="tablist" aria-label={zh ? '练习方式' : 'Practice mode'} className="study-tabs">
              {tabs.map(({ id, Icon, tier, ...tab }, index) => (
                <button
                  type="button"
                  key={id}
                  id={`practice-tab-${id}`}
                  ref={element => { tabRefs.current[index] = element; }}
                  data-testid={`practice-tab-${id}`}
                  data-tier={tier}
                  role="tab"
                  aria-selected={subTab === id}
                  aria-controls="practice-content"
                  disabled={modeLocked}
                  tabIndex={keyboardTab === id ? 0 : -1}
                  onClick={() => selectSubTab(id)}
                  onKeyDown={event => {
                    if (event.isDefaultPrevented() || event.altKey || event.ctrlKey || event.metaKey) return;
                    const next = event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
                      : event.key === 'ArrowRight' ? (index + 1) % tabs.length
                      : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
                    if (next < 0) return;
                    event.preventDefault();
                    tabRefs.current[next]?.focus();
                    selectSubTab(tabs[next].id);
                  }}
                >
                  <Icon size={tier === 'primary' ? 16 : 14} aria-hidden />
                  {!zh && 'compact' in tab ? (
                    <>
                      <span className="study-tab-long">{tab.en}</span>
                      <span className="study-tab-short" title={tab.en}>{tab.compact}</span>
                    </>
                  ) : <span>{id === 'fsrs' && cardPlan ? zh ? '计划闪卡' : 'Plan card' : tab[lang]}</span>}
                </button>
              ))}
            </div>
            {onOpenMock && (
              <button
                type="button"
                data-tier="primary"
                aria-pressed={subTab === 'mock'}
                data-testid="review-open-mock"
                disabled={modeLocked}
                onClick={() => {
                  if (embeddedMock) selectSubTab('mock');
                  else onOpenMock();
                }}
              >
                <ClipboardCheck size={16} aria-hidden /><span>{zh ? '模拟考场' : 'Mock exam'}</span>
              </button>
            )}
            {hasGraph && (
              <button
                type="button"
                data-tier="primary"
                data-testid="review-open-graph"
                aria-label={zh ? '知识图谱与先修补救' : 'Knowledge graph & repair'}
                aria-pressed={subTab === 'graph'}
                disabled={modeLocked}
                onClick={() => {
                  if (embeddedGraph) selectSubTab('graph');
                  else onOpenGraph?.();
                }}
              >
                <Network size={16} aria-hidden /><span>{zh ? '知识图谱' : 'Graph'}</span>
              </button>
            )}
          </div>
          {subTab === 'drill' && step > 0 && (
            <p className="study-caption study-practice-mode">
              {state?.practice_remaining ? zh ? `队列余 ${state.practice_remaining} 题 · ` : `${state.practice_remaining} left · ` : ''}
              {closedBook ? zh ? '闭卷练习' : 'Closed book' : zh ? '开卷练习' : 'Open book'}
            </p>
          )}
        </header>
        {filters && subTab !== 'graph' && subTab !== 'mock' && <aside className="study-plan study-between" data-testid="review-filters">
          <strong>{zh ? '复习筛选 · ' : 'Review filters · '}{filters}</strong>
          {!filteredEmpty && <button type="button" className="study-secondary" disabled={cardBusy} onClick={clearFilters}>
            {zh ? '清除筛选' : 'Clear filters'}
          </button>}
        </aside>}
        {planId && cardPlan && !reviewedPlanCard && (
          <aside className="study-plan study-between" data-testid="card-plan">
            <div className="study-row"><Clock3 size={16} /><strong>{cardPlan.minutes} {zh ? '分钟' : 'min'}</strong>
              {cardPlan.firstStepOnly ? zh ? '先看卡面，回想要点' : 'Read the front and recall key points'
                : zh ? '按计划复习，可能早于到期日' : 'Planned review, possibly ahead of schedule'}
            </div>
            {cardPlan.firstStepOnly && !flipped
              ? <button className="study-secondary" type="button" disabled={cardBusy} onClick={onPlanNext}>
                  {zh ? '结束本组，不评分' : 'Finish without rating'}
                </button>
              : <span>{zh ? '剩余 ' + cardPlan.remaining + ' 项' : cardPlan.remaining + ' more'}</span>}
          </aside>
        )}
        {subTab === 'drill' && checkpoint && (
          <aside className="study-plan study-between" data-testid="practice-plan" aria-live="polite">
            <div className="study-row">
              {checkpoint.ready ? <CheckCircle2 size={16} /> : <Clock3 size={16} />}
              <strong>
                {zh ? `预计 ${checkpoint.minutes} 分钟` : `~${checkpoint.minutes} min`}
              </strong>
              {checkpoint.firstStepOnly ? zh ? '只需读题，确认已知条件' : 'Read and identify the givens'
                : zh ? '完成批改后继续' : 'Grade this question to continue'}
            </div>
            {checkpoint.remaining ? zh ? `本题后还剩 ${checkpoint.remaining} 题` : `${checkpoint.remaining} more`
              : zh ? '最后一题' : 'Last question'}
          </aside>
        )}
        {subTab === 'mock' && embeddedMock ? (
          <div id="practice-content" className="nw-review-embedded" data-testid="practice-embedded-mock">
            {embeddedMock}
          </div>
        ) : subTab === 'graph' && embeddedGraph ? (
          <div id="practice-content" className="nw-review-embedded" data-testid="practice-embedded-graph">
            {embeddedGraph}
          </div>
        ) : subTab === 'remediation' ? (
          <RemediationPanel key={scopeId} course={course} scopeId={scopeId} lang={lang} onJumpToConcept={onJumpToConcept} onProgress={notifyProgress} />
        ) : subTab === 'blind' ? (
          <BlindTestPanel key={scopeId} course={course} scopeId={scopeId} lang={lang} onProgress={notifyProgress} />
        ) : subTab === 'errors' ? (
          <ErrorProfilePanel course={course} concepts={outline?.concepts ?? []} lang={lang} />
        ) : (
          <div
            id="practice-content"
            role="tabpanel"
            ref={sheetRef}
            tabIndex={0}
            aria-labelledby={`practice-tab-${subTab}`}
            className="study-sheet"
            aria-busy={subTab === 'drill' ? busy : cardBusy}
          >
            {subTab === 'drill' ? renderDrill() : renderCards()}
          </div>
        )}
        {(subTab === 'fsrs' || subTab === 'cloze') && !editing && (
          <details
            className="study-details study-radar"
            data-testid="mistake-radar"
            onToggle={event => setShowRadar(event.currentTarget.open)}
          >
            <summary><ChevronDown size={16} />{zh ? '错因、薄弱点与近期笔记' : 'Mistakes, weak topics and recent notes'}</summary>
            {showRadar && (
              <Suspense fallback={<span className="study-caption">{zh ? '正在读取…' : 'Loading…'}</span>}>
                <PracticeRadar
                  course={course} lang={lang} revision={radarRevision}
                  onJumpToConcept={onJumpToConcept} onRunLens={onRunLens}
                />
              </Suspense>
            )}
          </details>
        )}
      </section>

      <VaulDrawerShell
        open={sourceMode === 'drawer'}
        onClose={closeSource}
        overlayId="practice-mobile-source"
        side="bottom"
        panelClassName="p-2"
      >
        <SourcePane
          course={course}
          pageId={state?.page_id ?? null}
          quote={state?.stem}
          highlightCite={state?.cite || null}
          onClose={closeSource}
          onRunAsyncJob={onRunAsyncJob}
          onOpenSettings={onOpenSettings}
          lang={lang}
          mode="drawer"
        />
      </VaulDrawerShell>

      <PrismImageLightbox
        src={lightbox?.src ?? null}
        alt={lightbox?.alt}
        meta={lightbox?.meta}
        onClose={() => setLightbox(null)}
        lang={lang}
      />
    </div>
    </CitationScope>
  );
}
