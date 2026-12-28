import '@/styles/study.css';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, Archive, ArrowLeft, ArrowRight, CheckCircle2, ChevronDown, ChevronRight, Copy, Edit3, Eye,
  FileText, Layers, Lightbulb, ListTree, Loader2, Lock, Maximize2, MessageSquarePlus, Minimize2,
  MoreHorizontal, PanelLeftClose, Pencil, RefreshCw, Send, Sparkles, Star, X, Zap,
} from 'lucide-react';
import { apiPost, ApiError, getMediaUrl } from '@/lib/api';
import { useTeacher } from '@/lib/teacher';
import { canReadScans } from '@/components/preferences/modelPrivacy';
import { EMPTY_ASSETS } from '@/lib/assets';
import { isVerifiedMastery, MISTAKE_TAGS, TUTOR_STEPS } from '@/lib/i18n';
import { computeWorkspaceState } from '@/lib/streamStability';
import { registerLittleSourceText } from '@/lib/littleSource';
import { ConceptEditModal, warmOverlay } from '@/lib/overlayModules';
import { useOverlayGuard } from '@/lib/overlayStack';
import { playSound } from '@/lib/prismSound';
import { gateControls, gatePlaceholder, problemStages } from '@/lib/stepwise';
import { submitKey, wasAssisted } from '@/lib/studyFlow';
import { cn, getLocalTimezone } from '@/lib/utils';
import { isConceptValidForCourse, resolveTutorCompletionOutcome, shouldPreserveTutorDraft } from '@/lib/v5Helpers';
import { useStore, useWorkspace } from '@/lib/workspaceStore';
import type {
  CoachMode, ConceptCard, ConceptDetail, ConceptSummary, IngestStats, Lang, LensMeta, MasteryLevel,
  MediaItem, MistakeTag, OutlineResponse, PageRecord, SettingsConfig, StudyIntake, TreeResponse, TutorResponse, TutorTurn,
} from '@/lib/types';
import { LensSelector } from '@/components/LensSelector';
import { useRecallClock } from '@/components/RecallControls';
import { CitationScope } from '@/lib/citationScope';
import { SourcePane } from '@/components/SourcePane';
import { useSourceLayout } from '@/lib/useSourceLayout';
import { HandwritingInput, StudySteps } from '@/components/StudyPrimitives';
import { TeachingBlockView, TutorVisualBar } from '@/components/TutorBlocks';
import { TutorOutline } from '@/components/TutorOutline';
import { CatalogWindow } from '@/components/CatalogWindow';
import LegalFreshness from '@/components/LegalFreshness';
import { LiveClassroom } from '@/components/LiveClassroom';
import { selfRatings } from '@/components/StudyControls';
import { TutorTranscript } from '@/components/TutorTranscript';
import { useAttemptDraft } from '@/lib/useAttemptDraft';
import { DraftSlot, useDraft } from '@/components/ui/DraftSlot';
import { EvidenceHopsBar, EvidenceThinkingBar } from '@/components/ui/EvidenceThinkingBar';
import { EmptyIllustration } from '@/components/ui/OpticalBadge';
import { PrismImageLightbox } from '@/components/ui/PrismPrimitives';
import { StreamMarkdown } from '@/components/ui/StreamMarkdown';
import { TraceCapsule } from '@/components/ui/TraceCapsule';
import { VaulDrawerShell } from '@/components/ui/VaulDrawerShell';
import { toast } from '@/components/ui/sonner';

export interface TutorViewProps {
  topicPlan?: { firstStepOnly: boolean; minutes: number; remaining: number; busy: boolean; next: () => void };
  course: string;
  scopeId?: string;
  outline: OutlineResponse | null;
  lenses?: LensMeta[];
  dataVersion?: number;
  onChangeCoachMode: (mode: CoachMode) => void;
  selectedConceptId: number | null;
  pendingSessionId?: number | null;
  onPendingSessionConsumed?: () => void;
  onSelectConcept: (id: number) => void;
  onRefreshOutline: () => Promise<void>;
  onDataChanged?: () => void;
  onIntakeSaved?: (intake: StudyIntake) => void;
  onLiveActivityChange?: (active: boolean) => void;
  onStartPracticeForConcept: (conceptId: number) => void;
  onJumpToFsrs: () => void;
  onOpenGraph?: () => void;
  onOpenLanPairing?: () => void;
  onOpenAudioBrief?: () => void;
  onOpenMemory?: () => void;
  onRunLens?: (lensId: string, opts?: { conceptId?: number | null; questionId?: number | null; topic?: string }) => void;
  onDueCountChange: (count: number) => void;
  onRunAsyncJob: <T>(
    task: string,
    params: Record<string, unknown>,
    label: string,
    onDone?: (result: T) => void,
    onOfflineBridge?: () => void,
  ) => Promise<T | null>;
  onRunIndexJob: (
    task: 'ingest' | 'sync' | 'index',
    params: Record<string, unknown>,
    label: string,
    onDone?: (result: IngestStats) => void,
  ) => Promise<IngestStats | null>;
  onOpenBridge: (prompt: string, title: string) => void;
  onOpenSettings: () => void;
  settings: SettingsConfig | null;
  lang: Lang;
}

function dedupeTurns(turns: TutorTurn[]): TutorTurn[] {
  const seen = new Set<number>();
  const out: TutorTurn[] = [];
  for (const t of turns) {
    if (!seen.has(t.id)) {
      seen.add(t.id);
      out.push(t);
    }
  }
  return out;
}

export function TutorView({
  course, scopeId = '', topicPlan,
  outline,
  lenses = [],
  dataVersion = 0,
  onChangeCoachMode,
  selectedConceptId,
  pendingSessionId = null,
  onPendingSessionConsumed,
  onSelectConcept,
  onRefreshOutline,
  onDataChanged,
  onIntakeSaved,
  onLiveActivityChange,
  onStartPracticeForConcept,
  onJumpToFsrs,
  onOpenGraph,
  onOpenLanPairing,
  onOpenAudioBrief,
  onOpenMemory,
  onRunLens,
  onDueCountChange,
  onRunAsyncJob,
  onRunIndexJob,
  onOpenBridge,
  onOpenSettings,
  settings,
  lang,
}: TutorViewProps) {
  const ui = useWorkspace();
  const zenMode = useStore(ui.zenMode);
  const [treePaneOpen, setTreePaneOpen] = useState(true);
  const [checkingState, setCheckingState] = useState(false);
  const [outlineInCheck, setOutlineInCheck] = useState(false);
  const [reoutlineConfirm, setReoutlineConfirm] = useState<'local' | 'ai' | null>(null);
  const quickCardOriginRef = useRef<{
    course: string;
    conceptId: number;
    wasLive: boolean;
    wasProblemLab: boolean;
    priorTutor: TutorResponse | null;
    scrollY: number;
  } | null>(null);
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  );
  const [lineageOpen, setLineageOpen] = useState(false);
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const [evergreenBusy, setEvergreenBusy] = useState(false);
  const [tree, setTree] = useState<TreeResponse | null>(null);
  const [detail, setDetail] = useState<ConceptDetail | null>(null);
  const [tutor, setTutor] = useState<TutorResponse | null>(null);
  const [problemLab, setProblemLab] = useState(false);
  // Avoid decoding the empty-state illustration while the initial lesson is loading.
  const [loadingTutor, setLoadingTutor] = useState(() =>
    Boolean(course && selectedConceptId !== null && (pendingSessionId || isConceptValidForCourse(course, selectedConceptId, outline))),
  );
  const [submitting, setSubmitting] = useState(false);
  const [replyTextDraft, setReplyText] = useDraft('');
  const zh = lang === 'zh';
  const epoch = useRef(0);
  const writing = useRef(false);
  const replyRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  const solveClock = useRecallClock(!loadingTutor && !submitting && tutor?.session.status === 'active');
  const hasOverlay = useOverlayGuard();
  const [followupOpen, setFollowupOpen] = useState(false);
  const [followupTextDraft, setFollowupText] = useDraft('');
  const [followupLensId, setFollowupLensId] = useState<string | null>(null);
  const [followupCompareTargetDraft, setFollowupCompareTarget] = useDraft('');
  const [variantPhoto, setVariantPhoto] = useState<MediaItem | null>(null);
  const [variantSubmitError, setVariantSubmitError] = useState<{
    code?: string;
    message: string;
    hasPhoto: boolean;
  } | null>(null);
  const loadedConceptKeyRef = useRef<string | null>(null);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string; meta?: string } | null>(null);
  const [step2Mastery, setStep2Mastery] = useState<MasteryLevel | null>(null);
  const [step2Tag, setStep2Tag] = useState<MistakeTag | ''>('');
  const [selectedPrereqId, setSelectedPrereqId] = useState<number | ''>('');
  const stepTimerKey = useRef('');
  const [confidence, setConfidence] = useState<number | ''>('');
  const [sourceSessionId, setSourceSessionId] = useState<number | null>(null);

  // Layout panels
  const [outlineMobileOpen, setOutlineMobileOpen] = useState(false);
  const { sourceMode, sourceHost, showSource, closeSource } = useSourceLayout();
  const [activePageId, setActivePageId] = useState<number | null>(null);
  const [sourceQuote, setSourceQuote] = useState('');
  const [highlightCite, setHighlightCite] = useState<string | null>(null);

  // Concept edit modal
  const [editMounted, setEditMounted] = useState(false);
  const [editingConcept, setEditingConcept] = useState<ConceptSummary | null>(null);
  // Overflow menu & sub-drawers
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteStore, setNoteDraft] = useDraft('');
  const [savingNote, setSavingNote] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archivedConcepts, setArchivedConcepts] = useState<ConceptSummary[]>([]);
  const [quickChecksState, setQuickChecksState] = useState<Record<number, { hint: boolean; answer: boolean }>>({});

  const teacher = useTeacher();
  const reasoningEnabled = teacher.configured;
  const visionEnabled = canReadScans(settings);

  const conceptMap = useMemo(() => {
    const map = new Map<number, ConceptSummary>();
    for (const c of outline?.concepts ?? []) {
      map.set(c.id, c);
    }
    return map;
  }, [outline]);

  const treeVersion = useRef(0);
  const treeRequest = useRef<AbortController | null>(null);
  const loadTree = useCallback(async () => {
    const version = ++treeVersion.current;
    treeRequest.current?.abort();
    const { signal } = treeRequest.current = new AbortController();
    if (!course) return;
    try {
      const receive = (tree: TreeResponse) => {
        if (version === treeVersion.current) setTree(tree);
      };
      receive(await apiPost<TreeResponse>('tree', { course }, receive, signal));
    } catch {
      if (version === treeVersion.current) setTree(null);
    }
  }, [course]);

  useEffect(() => {
    loadTree();
    return () => { treeVersion.current++; treeRequest.current?.abort(); };
  }, [loadTree, outline, dataVersion]);

  const [reload, setReload] = useState(0);
  const menuToggleRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const outside = (event: Event) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !hasOverlay()) {
        event.preventDefault();
        setMenuOpen(false);
        menuToggleRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', close);
    };
  }, [menuOpen, hasOverlay]);

  useEffect(() => {
    if (!refocus.current || submitting || loadingTutor || hasOverlay()) return;
    refocus.current = false;
    if (tutor?.session.status === 'completed') {
      bodyRef.current?.scrollIntoView({ block: 'nearest' });
    } else {
      replyRef.current?.focus({ preventScroll: true });
      replyRef.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [tutor, submitting, loadingTutor, hasOverlay]);

  const applyTutorResponse = useCallback(
    (res: TutorResponse) => {
      if (res.error) {
        toast.error(res.error);
        return;
      }
      if (res.warning && !res.live) {
        toast.warning(res.warning);
      }
      const turns = dedupeTurns(res.turns ?? []);
      // Register assistant turn raw text for Little Tutor verbatim matching
      for (const t of turns) {
        if (t.role === 'assistant') {
          registerLittleSourceText('tutor', t.id, t.content);
        }
      }
      if (typeof res.due_count === 'number') {
        onDueCountChange(res.due_count);
      }
      setTutor({ ...res, turns });
      const session = res.session;
      if (session?.id) {
        try {
          sessionStorage.setItem(`cc_tutor_sid_${course}_${session.concept_id}`, String(session.id));
        } catch { /* tutor_state can also recover by concept. */ }
      }
      // The first three gates form a single timed attempt. A transfer
      // problem starts its own clock and must not inherit the previous draft.
      const key = `${course}:${session.id}:${session.current_step}:${res.live?.check.check_id ?? ''}`;
      if (stepTimerKey.current !== key) {
        stepTimerKey.current = key;
        solveClock.reset();
        setConfidence('');
        setSourceSessionId(null);
        closeSource();
        setFollowupOpen(false);
        setReplyText('');
        setVariantPhoto(null);
        setUploadingPhoto(false);
      }
    },
    [course, onDueCountChange, solveClock, setReplyText, closeSource],
  );

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const sync = () => {
      if (mq.matches) setOutlineMobileOpen(false);
    };
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  // Observe membership rather than the outline object. A progress refresh must
  // not cancel a first load, discard a draft or start a replacement session.
  const valid = isConceptValidForCourse(course, selectedConceptId, outline);
  useEffect(() => {
    const token = ++epoch.current;
    const stale = () => epoch.current !== token;
    if (!course || (!pendingSessionId && !valid)) {
      loadedConceptKeyRef.current = null;
      setLoadingTutor(false);
      setDetail(null);
      setTutor(null);
      setVariantSubmitError(null);
      return;
    }
    if (!pendingSessionId && loadedConceptKeyRef.current === `${course}:${selectedConceptId}`) return;
    loadedConceptKeyRef.current = null;
    writing.current = false;
    refocus.current = false;
    setSubmitting(false);
    setUploadingPhoto(false);
    setTutor(null);
    setDetail(null);
    closeSource();
    setActivePageId(null);
    setMenuOpen(false);
    setFollowupLensId(null);
    setFollowupCompareTarget('');
    setLoadingTutor(true);
    setSourceSessionId(null);
    setConfidence('');
    setReplyText('');
    setVariantPhoto(null);
    setVariantSubmitError(null);
    setFollowupText('');
    setFollowupOpen(false);
    setStep2Mastery(null);
    setStep2Tag('');
    setSelectedPrereqId('');
    setHighlightCite(null);
    setQuickChecksState({});
    const controller = new AbortController();
    const { signal } = controller;

    async function resume(id: number): Promise<TutorResponse | { read_only: true }> {
      if (!problemLab) return apiPost<TutorResponse | { read_only: true }>('tutor_live', {
        course, id, allow_read_only: true,
      }, undefined, signal);
      return apiPost<TutorResponse>('lesson_start', { course, id, tutor_mode: 'gated', resume_lab: true }, undefined, signal);
    }

    (async () => {
      try {
        const pending = pendingSessionId
          ? await apiPost<TutorResponse>('tutor_state', { course, session_id: pendingSessionId }, undefined, signal)
          : null;
        if (stale()) return;
        const id = pending?.session.concept_id ?? selectedConceptId;
        if (id === null) return;
        const detail = await apiPost<ConceptDetail>('concept', { course, id, metadata_only: true }, undefined, signal);
        if (stale()) return;
        const response = pending ?? await resume(id);
        if (stale() || !response) return;
        if (pending) setProblemLab(!pending.live);
        setDetail(detail);
        setNoteDraft(detail.note ?? '');
        setActivePageId(detail.pages[0]?.id ?? null);
        if ('read_only' in response) return;
        loadedConceptKeyRef.current = `${course}:${id}`;
        applyTutorResponse(response);
        if (id !== selectedConceptId) onSelectConcept(id);
      } catch (error) {
        if (!stale()) toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        if (!stale()) {
          setLoadingTutor(false);
          if (pendingSessionId) onPendingSessionConsumed?.();
        }
      }
    })();
    return () => { epoch.current++; controller.abort(); };
  }, [course, selectedConceptId, pendingSessionId, valid, reload, closeSource, problemLab]);

  const lastTurnId = tutor?.turns.length ? tutor.turns[tutor.turns.length - 1].id : undefined;
  const detours = tutor?.detours ?? [];
  const inDetour = detours.length > 0;
  const topDetour = inDetour ? detours[detours.length - 1] : null;
  const activeCoachMode = useStore(ui.coachModes.forCourse(course));
  const isProblemFirst = tutor?.flow === 'problem_first';
  const problemPhase = tutor?.phase ?? tutor?.step_name;
  const problemStageIndex = Math.max(0, problemStages.findIndex((stage) => stage.id === problemPhase));
  const gate = gateControls(tutor);
  useAttemptDraft({
    type: 'tutor', course, clock: solveClock, store: replyTextDraft,
    attempt: !tutor ? undefined : tutor.session.status === 'active'
      ? tutor.live ? [tutor.session.id, tutor.session.current_step, tutor.live.check.check_id, tutor.live.phase,
          tutor.turns.reduce((id, turn) => turn.meta.phase === 'answer' ? turn.id : id, 0)].join('/')
      : [tutor.session.id, tutor.session.current_step, problemPhase, tutor.turns.reduce((id, turn) => turn.role === 'user' ? turn.id : id, 0)].join('/')
      : null,
  });
  const variantOpen = isProblemFirst && problemPhase === 'variant';
  const assistanceRequired = gate.waiting || variantOpen;
  const readingOnly = !tutor && !!detail && detail.concept.id === selectedConceptId;
  const sourceAvailable = !loadingTutor && (readingOnly || (!!tutor && (!assistanceRequired || sourceSessionId === tutor.session.id)));
  const spatial = computeWorkspaceState({
    checking: checkingState,
    sourceOpen: sourceAvailable && sourceMode !== null,
    outlinePreferred: treePaneOpen,
    zenMode,
    viewportWidth,
  });
  const sourceVisible = spatial.sourcePresentation === 'split';
  const showOutlineRail = spatial.showOutline || (checkingState && outlineInCheck && !zenMode && viewportWidth >= 1024);

  // When entering State C (quiet check), close any open source pane and collapse outline by default,
  // while still letting the user explicitly reopen it via the toggle without deadlocking.
  useEffect(() => {
    if (checkingState) {
      closeSource();
      setOutlineInCheck(false);
    }
  }, [checkingState, closeSource]);

  // Allow Esc to exit focus mode reliably when no modal/popover/check is handling it.
  useEffect(() => {
    if (!zenMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.key !== 'Escape') return;
      if (hasOverlay() || menuOpen || reoutlineConfirm) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      ui.zenMode.set(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [zenMode, hasOverlay, menuOpen, reoutlineConfirm, ui]);

  const handleOpenCitation = async (pageId: number, cite?: string, quote = '') => {
    if (submitting || loadingTutor || (!tutor && !readingOnly)) return;
    if (tutor && assistanceRequired && !sourceAvailable) {
      if (gate.waiting || (!wasAssisted(tutor) && gate.canHint)) {
        if (!await runTutorWrite('tutor_hint', { peeked_answer: true })) return;
      }
      setSourceSessionId(tutor.session.id);
    }
    setActivePageId(pageId);
    setHighlightCite(cite ?? null);
    setSourceQuote(quote);
    showSource(zenMode);
  };

  const runTutorWrite = async (
    action: string,
    extra: Record<string, unknown>,
    opts: { useAsyncIfOnline?: boolean; forceAsync?: boolean } = {},
  ): Promise<boolean> => {
    if (!tutor || writing.current || loadingTutor || uploadingPhoto) return false;
    const token = epoch.current;
    const stale = () => epoch.current !== token;
    writing.current = true;
    setSubmitting(true);
    const payload = {
      course,
      timezone: getLocalTimezone(),
      session_id: tutor.session.id,
      ...(lastTurnId !== undefined ? { last_turn_id: lastTurnId } : {}),
      ...extra,
    };
    const hasPhoto = extra.media_id !== undefined && extra.media_id !== null;
    try {
      let result: TutorResponse | null;
      if (opts.forceAsync || (opts.useAsyncIfOnline && reasoningEnabled)) {
        result = await onRunAsyncJob<TutorResponse>(
          action, payload,
          hasPhoto
            ? zh ? '识别手写步骤并核分…' : 'Checking handwriting…'
            : zh ? '核对本步…' : 'Checking this step…',
          undefined,
          hasPhoto ? undefined : async () => {
            if (stale()) return;
            const offline = await apiPost<TutorResponse>(action, { ...payload, offline: true });
            if (stale()) return;
            if (offline.prompt) onOpenBridge(offline.prompt, zh ? '精讲离线提示词' : 'Offline prompt');
            if (!shouldPreserveTutorDraft(offline)) applyTutorResponse(offline);
          },
        );
      } else {
        result = await apiPost<TutorResponse>(action, payload);
      }
      if (stale()) return false;
      if (!result || shouldPreserveTutorDraft(result)) {
        const message = result?.message || result?.warning || result?.error ||
          (zh ? '提交未完成，已保留本步草稿。' : 'Submission incomplete. Your draft is preserved.');
        if (action === 'tutor_reply') setVariantSubmitError({ code: result?.code, message, hasPhoto });
        else toast.warning(message);
        return false;
      }
      const res = result;
      setVariantSubmitError(null);
      const prevDetours = tutor.detours?.length ?? 0;
      const nextDetours = res.detours?.length ?? 0;
      if (nextDetours > prevDetours) {
        playSound('snap');
      } else if (nextDetours < prevDetours) {
        playSound('crystal');
      } else if (res.grading && typeof res.grading.score === 'number') {
        playSound(res.grading.score >= 100 ? 'checkPass' : 'checkMiss');
      } else {
        const lastTurn = res.turns?.[res.turns.length - 1];
        if (lastTurn?.kind === 'feynman_eval') {
          playSound(lastTurn.meta?.passed ? 'checkPass' : 'checkMiss');
        } else {
          playSound('pebble');
        }
      }
      applyTutorResponse(res);
      if (action === 'tutor_reply') refocus.current = true;
      const crossedGate = action === 'tutor_reply' && !inDetour && (
        tutor.session.current_step === 5 || tutor.session.current_step === 2 || problemPhase === 'solve'
      );
      if (crossedGate || action === 'tutor_reveal' || extra.tutor_mode === 'speedrun' || extra.peeked_answer) {
        onDataChanged?.();
        void onRefreshOutline().catch(() => {});
      }
      return true;
    } catch (err) {
      if (stale()) return false;
      let msg = err instanceof Error ? err.message : String(err);
      let errCode: string | undefined;
      if (err instanceof ApiError && err.payload && typeof err.payload === 'object') {
        const p = err.payload as { message?: unknown; code?: unknown; warning?: unknown };
        if (typeof p.message === 'string' && p.message.trim()) msg = p.message;
        else if (typeof p.warning === 'string' && p.warning.trim()) msg = p.warning;
        if (typeof p.code === 'string') errCode = p.code;
      }
      if (action === 'tutor_reply') setVariantSubmitError({ code: errCode, message: msg, hasPhoto });
      else toast.error(msg);
      return false;
    } finally {
      if (!stale()) {
        writing.current = false;
        setSubmitting(false);
      }
    }
  };

  const handleSubmitReply = async (opts?: { textOnly?: boolean }) => {
    const msg = replyTextDraft.get().trim();
    const forceTextOnly = Boolean(opts?.textOnly);
    const hasPhoto = Boolean(
      !forceTextOnly && isProblemFirst && problemPhase === 'variant' && variantPhoto,
    );
    if ((!msg && !hasPhoto) || !tutor) return;
    if (hasPhoto && !visionEnabled) {
      setVariantSubmitError({
        code: 'vision_unavailable', hasPhoto: true,
        message: zh ? '还没开启 AI 看图。照片仍在本机，可在学习与资料隐私里开启，也可以只提交文字。'
          : 'Vision is off. The photo is still local. Enable vision or submit text only.',
      });
      return;
    }
    const extra: Record<string, unknown> = { message: msg };
    if (selectedPrereqId !== '' && !inDetour) {
      extra.prerequisite_id = selectedPrereqId;
    }
    if (hasPhoto && variantPhoto) {
      extra.media_id = variantPhoto.id;
    }
    if ((tutor.session.current_step === 2 || (gate.waiting && problemPhase === 'solve')) && !inDetour) {
      extra.duration_ms = solveClock.milliseconds();
      if (sourceSessionId === tutor.session.id) extra.used_hint = true;
      if (confidence !== '') extra.confidence = confidence;
      if (step2Mastery !== null) extra.mastery_level = step2Mastery;
      if (step2Tag) extra.mistake_tag = step2Tag;
    }

    // V5-01: Do NOT clear draft text or attached photo until server confirms success.
    // Handwritten variant replies ALWAYS route through async start(task="tutor_reply").
    const ok = await runTutorWrite('tutor_reply', extra, {
      useAsyncIfOnline: !gate.waiting || problemPhase === 'solve',
      forceAsync: hasPhoto,
    });
    if (!ok) return;

    setReplyText('');
    setConfidence('');
    setStep2Mastery(null);
    setStep2Tag('');
    setSelectedPrereqId('');
    if (hasPhoto || forceTextOnly) setVariantPhoto(null);
  };

  const handleRetryConceptLesson = async () => {
    if (selectedConceptId === null || loadingTutor || submitting) return;
    const token = epoch.current;
    setLoadingTutor(true);
    setVariantSubmitError(null);
    try {
      const restarted = await apiPost<TutorResponse>('lesson_start', {
        course, id: selectedConceptId, tutor_mode: 'gated',
      });
      if (token === epoch.current) applyTutorResponse(restarted);
    } catch (err) {
      if (token === epoch.current) toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (token === epoch.current) setLoadingTutor(false);
    }
  };

  const handleHint = () => runTutorWrite('tutor_hint', {});
  const handleReveal = () => runTutorWrite('tutor_reveal', {});
  const handleNextStep = () =>
    runTutorWrite('tutor_next', {}, { useAsyncIfOnline: true });

  const handleFollowup = async () => {
    const msg = followupTextDraft.get().trim();
    if (!msg) return;
    const extra: Record<string, unknown> = { message: msg };
    if (followupLensId) {
      extra.lens_id = followupLensId;
      if (followupLensId === 'steelman_compare' && followupCompareTargetDraft.get().trim()) {
        extra.compare_target = followupCompareTargetDraft.get().trim();
      }
    }
    const ok = await runTutorWrite('tutor_followup', extra, {
      useAsyncIfOnline: true,
    });
    if (ok) setFollowupText('');
  };

  const handleSwitchMode = async (mode: 'interactive' | 'quick_card') => {
    if (!tutor || selectedConceptId === null || loadingTutor || submitting) return;
    const token = epoch.current;
    setMenuOpen(false);
    if (mode === 'quick_card') {
      quickCardOriginRef.current = {
        course,
        conceptId: selectedConceptId,
        wasLive: Boolean(tutor.live),
        wasProblemLab: problemLab,
        priorTutor: tutor,
        scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
      };
    }
    setLoadingTutor(true);
    try {
      // A full card can contain the solution. Record the consultation before
      // leaving a gated lesson, then return to its latest interactive session.
      if (mode === 'quick_card' && assistanceRequired && !wasAssisted(tutor)) {
        const marked = await runTutorWrite('tutor_hint', { peeked_answer: true });
        if (!marked || token !== epoch.current) return;
      }
      if (mode === 'interactive') {
        const origin = quickCardOriginRef.current;
        quickCardOriginRef.current = null;
        const restoreScroll = (y?: number) => {
          if (typeof y === 'number' && typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => window.scrollTo({ top: y, behavior: 'instant' }));
          }
        };
        if (origin && origin.course === course && origin.conceptId === selectedConceptId && origin.wasLive) {
          setProblemLab(false);
          const liveRes = await apiPost<TutorResponse | { read_only: true }>('tutor_live', {
            course, id: selectedConceptId, allow_read_only: true,
          }).catch(() => origin.priorTutor);
          if (token === epoch.current) {
            if (liveRes && !('read_only' in liveRes)) applyTutorResponse(liveRes);
            else if (origin.priorTutor) applyTutorResponse(origin.priorTutor);
            restoreScroll(origin.scrollY);
          }
          return;
        }
        const res = await apiPost<TutorResponse>('tutor_state', { course, id: selectedConceptId, mode })
          .catch((error: unknown) => {
            if (token === epoch.current && error instanceof ApiError && error.status === 404) {
              return apiPost<TutorResponse>('lesson_start', { course, id: selectedConceptId });
            }
            throw error;
          });
        if (token === epoch.current) {
          applyTutorResponse(res);
          if (origin && origin.course === course && origin.conceptId === selectedConceptId) {
            restoreScroll(origin.scrollY);
          }
        }
        return;
      }
      const res = await apiPost<TutorResponse>('tutor_start', { course, id: selectedConceptId, mode });
      if (token === epoch.current) applyTutorResponse(res);
    } catch (err) {
      if (token === epoch.current) toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (token === epoch.current) setLoadingTutor(false);
    }
  };

  const handleRegenerateWithAI = async () => {
    const token = epoch.current;
    if (selectedConceptId === null) return;
    setMenuOpen(false);
    if (!teacher.request()) return;
    await onRunAsyncJob<TutorResponse>(
      'tutor_start',
      { course, id: selectedConceptId, mode: 'interactive' },
      lang === 'zh' ? 'AI 老师正在重新讲解…' : 'Regenerating interactive lesson...',
      (res) => {
        if (token !== epoch.current) return;
        applyTutorResponse(res);
        toast.success(lang === 'zh' ? '已刷新互动讲解' : 'Interactive lesson updated');
      },
      async () => {
        const offlineRes = await apiPost<TutorResponse>('tutor_start', {
          course,
          id: selectedConceptId,
          mode: 'interactive',
          offline: true,
        });
        if (offlineRes.prompt) {
          onOpenBridge(offlineRes.prompt, lang === 'zh' ? '精讲离线提示词' : 'Tutor Offline Prompt');
        }
      },
    );
  };

  const handleCopyOfflinePrompt = async () => {
    if (selectedConceptId === null) return;
    setMenuOpen(false);
    // P1-17: Reuse existing tutor prompt if present; never reset active session!
    if (tutor?.prompt) {
      onOpenBridge(tutor.prompt, lang === 'zh' ? '互动私教离线提示词' : 'Offline Tutor Prompt');
      return;
    }
    try {
      const res = await apiPost<TutorResponse>('tutor_start', {
        course,
        id: selectedConceptId,
        mode: 'interactive',
        offline: true,
      });
      if (res.prompt) {
        onOpenBridge(res.prompt, lang === 'zh' ? '互动私教离线提示词' : 'Offline Tutor Prompt');
      } else {
        toast.info(lang === 'zh' ? '当前为本地模板，无外发提示词' : 'Local template prompt unavailable');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleMergeOutline = async () => {
    if (!teacher.request('indexing')) return;
    await onRunIndexJob(
      'index',
      { course, index_mode: 'ai', recognize_scans: false },
      lang === 'zh' ? 'AI 正在按先修关系归并考点大纲...' : 'Merging course concepts...',
      async (res) => {
        if (res.error) {
          toast.error(res.error);
          return;
        }
        await onRefreshOutline();
        await loadTree();
        if (res.warning) toast.warning(res.warning);
        else toast.success(lang === 'zh' ? '考点大纲已归并更新' : 'Outline merged');
      },
    );
  };

  const handleReindexLocal = async () => {
    await onRunIndexJob(
      'index',
      { course, offline: true, recognize_scans: false, index_mode: 'auto' },
      lang === 'zh' ? `重新自动分章 · ${course}` : `Re-indexing · ${course}`,
      async (res) => {
        if (res?.error) {
          toast.error(res.error);
          return;
        }
        playSound('crystal');
        await onRefreshOutline();
        await loadTree();
        toast.success(
          lang === 'zh'
            ? `分章完成 · ${res.index?.concepts ?? 0} 个考点（手调节点已锁定保留）`
            : `Re-indexed ${res.index?.concepts ?? 0} concepts`,
        );
      },
    );
  };

  const handleSaveNote = async () => {
    if (selectedConceptId === null) return;
    setSavingNote(true);
    try {
      const updated = await apiPost<ConceptDetail>('note', {
        course,
        id: selectedConceptId,
        note: noteStore.get(),
      });
      setDetail(updated);
      setNoteOpen(false);
      toast.success(lang === 'zh' ? '笔记已保存至本地' : 'Note saved locally');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingNote(false);
    }
  };

  const handleOpenArchive = async () => {
    setMenuOpen(false);
    setArchiveOpen(true);
    try {
      const res = await apiPost<{ concepts: ConceptSummary[] }>('archive', { course });
      setArchivedConcepts(res.concepts ?? []);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const currentStep = tutor?.session.current_step ?? 1;
  const isQuickCard = tutor?.session.mode === 'quick_card';
  const isCompleted = tutor?.session.status === 'completed';
  const quickCard: ConceptCard | null = useMemo(() => {
    if (!tutor) return null;
    for (const turn of tutor.turns) {
      if (turn.kind === 'teach' && turn.meta?.card) {
        return turn.meta.card;
      }
    }
    return detail?.card ?? null;
  }, [tutor, detail]);

  const pagesForMd: PageRecord[] = useMemo(() => (detail?.pages ?? []).map(page =>
    ({ ...page, body: page.body ?? page.snippet ?? '' })), [detail?.pages]);
  const currentConceptPrereqs = useMemo(() => {
    const ids = detail?.concept.prereqs ?? [];
    return ids.map((id) => conceptMap.get(id)).filter((x): x is ConceptSummary => Boolean(x));
  }, [detail, conceptMap]);
  const currentConceptDependents = useMemo(() => {
    if (selectedConceptId === null) return [];
    return (outline?.concepts ?? []).filter((c) => c.prereqs?.includes(selectedConceptId));
  }, [outline, selectedConceptId]);

  const canPractice = Boolean(tutor?.practice_unlocked || activeCoachMode === 'free');
  const ordered = outline?.concepts ?? [];
  const selectedIdx = ordered.findIndex(c => c.id === selectedConceptId);
  const nextTopic = ordered[selectedIdx + 1];
  const nextMainId = outline?.new_concept_ids?.find(id => id !== selectedConceptId);
  const nextMainTopic = outline?.new_concept_ids ? conceptMap.get(nextMainId ?? -1) : nextTopic;
  const selectedConceptSummary = selectedConceptId !== null ? conceptMap.get(selectedConceptId) : undefined;
  const localQuestionCount = detail && detail.concept.id === selectedConceptId
    ? (selectedConceptSummary?.question_count ?? detail.questions?.length ?? 0)
    : (selectedConceptSummary?.question_count ?? 0);
  const nearbyPracticeConcept = useMemo(() => {
    if (localQuestionCount > 0 || !ordered.length) return null;
    const start = selectedIdx >= 0 ? selectedIdx : 0;
    for (let dist = 1; dist < ordered.length; dist++) {
      const after = ordered[start + dist];
      if (after && after.id !== selectedConceptId && after.question_count > 0) return after;
      const before = ordered[start - dist];
      if (before && before.id !== selectedConceptId && before.question_count > 0) return before;
    }
    return null;
  }, [localQuestionCount, ordered, selectedIdx, selectedConceptId]);
  const currentViewMode: 'board' | 'lab' | 'quick_card' = isQuickCard
    ? 'quick_card'
    : (problemLab || (tutor && !tutor.live))
      ? 'lab'
      : 'board';
  const chapterPreview = useMemo(() => {
    if (tree?.chapters.length) {
      return tree.chapters.map(ch => ({
        title: ch.title,
        count: ch.sections.reduce((acc, s) => acc + s.concepts.length, 0),
      }));
    }
    const counts = new Map<string, number>();
    for (const c of outline?.concepts ?? []) counts.set(c.chapter, (counts.get(c.chapter) ?? 0) + 1);
    return Array.from(counts, ([title, count]) => ({ title, count }));
  }, [tree, outline]);
  const lockedConceptCount = useMemo(
    () => (outline?.concepts ?? []).filter(c => Boolean(c.locked)).length,
    [outline],
  );
  const returnToBoard = () => {
    if (replyTextDraft.get().trim()) {
      toast.info(zh ? '你在分步做题台输入的草稿已保留在本地。' : 'Your draft in the problem lab is saved locally.');
    }
    loadedConceptKeyRef.current = null;
    setProblemLab(false);
  };
  const assisted = tutor && wasAssisted(tutor);
  const lastTurn = tutor?.turns.at(-1);
  const sourceNotice = gate.waiting && lastTurn?.kind === 'hint' && lastTurn.meta.tier == null;
  const outcome = tutor && resolveTutorCompletionOutcome(tutor);
  const passed = outcome?.status === 'passed';
  const evergreen = Boolean(detail?.concept.evergreen ?? conceptMap.get(selectedConceptId ?? -1)?.evergreen);
  const toggleEvergreen = async () => {
    if (selectedConceptId === null || evergreenBusy) return;
    const token = epoch.current;
    setEvergreenBusy(true);
    try {
      await ui.study.setEvergreen(course, { concept_id: selectedConceptId }, !evergreen);
      if (token !== epoch.current) return;
      setDetail(d => d ? { ...d, concept: { ...d.concept, evergreen: !evergreen } } : d);
      playSound('snap');
      onDataChanged?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setEvergreenBusy(false);
    }
  };

  const chooseOutlineTopic = useCallback((id: number) => {
    onSelectConcept(id);
    setOutlineMobileOpen(false);
  }, [onSelectConcept]);
  const editOutlineTopic = useCallback((summary: ConceptSummary) => {
    setOutlineMobileOpen(false);
    setEditMounted(true);
    setEditingConcept(summary);
  }, []);
  const renderOutlineContent = (onClose?: () => void) => (
    <TutorOutline
      course={course}
      lang={lang}
      tree={tree}
      outline={outline}
      conceptMap={conceptMap}
      selected={selectedConceptId}
      onChoose={chooseOutlineTopic}
      onEdit={editOutlineTopic}
      onClose={onClose}
      onIndex={() => { setOutlineMobileOpen(false); setReoutlineConfirm('local'); }}
      onMerge={() => { setOutlineMobileOpen(false); setReoutlineConfirm('ai'); }}
    />
  );

  const openTree = () => {
    if (window.innerWidth < 1024) {
      setOutlineMobileOpen(v => !v);
    } else if (zenMode) {
      ui.zenMode.set(false);
      setTreePaneOpen(true);
      if (checkingState) setOutlineInCheck(true);
    } else if (checkingState) {
      setOutlineInCheck(open => !open);
    } else if (sourceVisible) {
      closeSource();
      setTreePaneOpen(true);
    } else {
      setTreePaneOpen(open => !open);
    }
  };

  const replyPlaceholder = inDetour
    ? zh ? '回答先修问题，答对后回到主线…' : 'Answer the prerequisite to return…'
    : gate.waiting
      ? gatePlaceholder(problemPhase, zh)
      : variantOpen
        ? zh ? '逐行写出变式解法，也可以附手写图…' : 'Show your steps or attach your work…'
        : currentStep === 1
          ? zh ? '先写下你的直觉…' : 'Share your first intuition…'
          : currentStep === 2
            ? zh ? '输入你的答案…' : 'Enter your answer…'
            : currentStep === 3
              ? zh ? '用一句话说明思路…' : 'Describe your approach in one sentence…'
              : zh ? '写出命题、依据、适用边界和一个迁移例子…' : 'Give the claim, reasoning, boundary and a new example…';

  return (
    <CitationScope course={course} onOpenPage={handleOpenCitation}>
    <div
      className="study-space study-tutor"
      data-zen={zenMode}
      data-split={sourceVisible}
      data-spatial-state={spatial.state}
      data-testid="tutor-workspace"
    >
      {showOutlineRail && (
        <aside className="study-outline" aria-label={zh ? '课程目录' : 'Outline'}>
          {renderOutlineContent()}
        </aside>
      )}
      <section className="study-lesson">
        <header className="study-between study-lesson-header">
          <div className="study-row study-lesson-title-wrap">
            <button
              type="button"
              className="study-quiet study-tree-toggle"
              data-testid="tutor-outline-toggle"
              aria-expanded={showOutlineRail || outlineMobileOpen}
              aria-label={showOutlineRail ? (zh ? '收起目录' : 'Collapse outline') : (zh ? '展开目录' : 'Expand outline')}
              title={showOutlineRail ? (zh ? '收起课程目录' : 'Collapse outline') : (zh ? '展开课程目录' : 'Expand outline')}
              onClick={openTree}
            >
              {showOutlineRail ? <PanelLeftClose size={16} /> : <ListTree size={16} />}
              <span>{showOutlineRail ? (zh ? '收起目录' : 'Hide') : (zh ? '展开目录' : 'Outline')}</span>
            </button>
            <h1>{detail?.concept.title || conceptMap.get(selectedConceptId ?? -1)?.title || (zh ? '选择考点' : 'Select a topic')}</h1>
            {detail?.concept.locked ? <Lock size={15} aria-label={zh ? '已锁定' : 'Locked'} /> : null}
          </div>
          <div className="study-row study-utilities">
            {currentViewMode === 'lab' && (
              <button
                type="button"
                className="study-secondary study-back-board-btn"
                data-testid="tutor-back-to-board"
                disabled={loadingTutor || submitting}
                onClick={returnToBoard}
              >
                <ArrowLeft size={15} />
                <span>{zh ? '回到讲义' : 'Back to notes'}</span>
              </button>
            )}
            {currentViewMode === 'quick_card' && (
              <button
                type="button"
                className="study-secondary study-back-board-btn"
                data-testid="tutor-exit-quick-card"
                disabled={loadingTutor || submitting}
                onClick={() => void handleSwitchMode('interactive')}
              >
                <ArrowLeft size={15} />
                <span>{zh ? '退出速览' : 'Exit quick card'}</span>
              </button>
            )}
            <button
              type="button"
              data-testid="tutor-zen-toggle"
              aria-label={zenMode ? (zh ? '退出专注' : 'Exit focus mode') : (zh ? '专注模式' : 'Focus mode')}
              aria-pressed={zenMode}
              aria-keyshortcuts={zenMode ? 'Escape' : undefined}
              title={zenMode ? (zh ? '退出专注（Esc）' : 'Exit focus mode (Esc)') : (zh ? '进入专注模式' : 'Focus mode')}
              onClick={() => ui.zenMode.set(v => !v)}
              className="study-quiet study-zen-btn"
            >
              {zenMode ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
              <span>{zenMode ? (zh ? '退出专注' : 'Exit focus') : (zh ? '专注模式' : 'Focus')}</span>
            </button>
            <div ref={menuRef} className="relative">
              <button
                ref={menuToggleRef}
                type="button"
                data-testid="tutor-overflow-btn"
                aria-expanded={menuOpen}
                aria-label={zh ? '更多教学操作' : 'More lesson actions'}
                disabled={loadingTutor || submitting || uploadingPhoto}
                className="study-icon"
                onClick={() => setMenuOpen(v => !v)}
              >
                <MoreHorizontal size={19} />
              </button>
              {menuOpen && (
                <div className="study-menu">
                  <button
                    type="button"
                    data-testid="tutor-lab-toggle"
                    onClick={() => {
                      setMenuOpen(false);
                      loadedConceptKeyRef.current = null;
                      setProblemLab(v => !v);
                    }}
                  >
                    <Layers size={16} />
                    {problemLab ? (zh ? '回到教材板书' : 'Back to textbook board') : (zh ? '切换分步做题台' : 'Switch to problem lab')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      onChangeCoachMode(activeCoachMode === 'strict' ? 'free' : 'strict');
                    }}
                  >
                    <Zap size={16} />
                    {activeCoachMode === 'strict' ? (zh ? '切为自由探索模式' : 'Switch to free mode') : (zh ? '切为严师闯关模式' : 'Switch to strict mode')}
                  </button>
                  {selectedConceptId && (
                    <button
                      type="button"
                      disabled={evergreenBusy || loadingTutor}
                      onClick={() => { setMenuOpen(false); void toggleEvergreen(); }}
                    >
                      <Star size={16} fill={evergreen ? 'currentColor' : 'none'} />
                      {evergreen ? (zh ? '取消长期常青复习' : 'Remove evergreen') : (zh ? '标为长期常青复习' : 'Mark evergreen')}
                    </button>
                  )}
                  {tutor && (
                    <button
                      type="button"
                      data-testid="tutor-toggle-mode"
                      onClick={() => handleSwitchMode(isQuickCard ? 'interactive' : 'quick_card')}
                    >
                      <Eye size={16} />
                      {isQuickCard ? zh ? '返回互动精讲' : 'Resume lesson'
                        : assistanceRequired ? zh ? '速览全卡（记为参阅）' : 'Quick card (assisted)'
                          : zh ? '速览全卡' : 'Quick card'}
                    </button>
                  )}
                  {selectedConceptId && conceptMap.has(selectedConceptId) && (
                    <>
                      <button
                        type="button"
                        onMouseEnter={() => warmOverlay('concept')}
                        onClick={() => {
                          setMenuOpen(false);
                          setEditMounted(true);
                          setEditingConcept(conceptMap.get(selectedConceptId)!);
                        }}
                      >
                        <Pencil size={16} />{zh ? '编辑考点与先修关系' : 'Edit topic and prerequisites'}
                      </button>
                      <button type="button" onClick={() => { setMenuOpen(false); setNoteOpen(true); }}>
                        <Edit3 size={16} />{zh ? '本地笔记' : 'Local note'}
                      </button>
                      {onRunLens && !assistanceRequired && (
                        <button
                          type="button"
                          onClick={() => {
                            setMenuOpen(false);
                            onRunLens('explain_twice', { conceptId: selectedConceptId, questionId: tutor?.problem?.question_id });
                          }}
                        >
                          <Sparkles size={16} />{zh ? '换个角度解释' : 'Explain another way'}
                        </button>
                      )}
                      {!tutor?.live && <>
                      <button type="button" onClick={handleRegenerateWithAI}>
                        <RefreshCw size={16} />{zh ? 'AI 重新讲解' : 'Regenerate with AI'}
                      </button>
                      <button type="button" onClick={handleCopyOfflinePrompt}>
                        <Copy size={16} />{zh ? '复制离线提示词' : 'Copy offline prompt'}
                      </button>
                      </>}
                    </>
                  )}
                  <button type="button" onClick={handleOpenArchive}>
                    <Archive size={16} />{zh ? '已归档考点' : 'Archived topics'}
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>
        {/* Persistent classroom mode badges: view mode + coach mode */}
        {selectedConceptId !== null && (
          <div className="study-mode-strip" data-testid="classroom-mode-badges">
            <span
              className="study-mode-pill"
              data-mode={currentViewMode}
              data-testid="classroom-view-mode-badge"
            >
              {currentViewMode === 'board'
                ? (zh ? '教材板书' : 'Textbook board')
                : currentViewMode === 'lab'
                  ? (zh ? '分步做题台' : 'Stepwise lab')
                  : (zh ? '速览' : 'Quick card')}
            </span>
            <button
              type="button"
              className="study-mode-pill study-mode-pill--interactive"
              data-coach={activeCoachMode}
              data-testid="classroom-coach-mode-badge"
              title={activeCoachMode === 'strict'
                ? (zh ? '当前为严师闯关，点击切为自由探索' : 'Strict mode — click for free exploration')
                : (zh ? '当前为自由探索，点击切为严师闯关' : 'Free mode — click for strict mode')}
              onClick={() => onChangeCoachMode(activeCoachMode === 'strict' ? 'free' : 'strict')}
            >
              <Zap size={12} aria-hidden />
              <span>{activeCoachMode === 'strict' ? (zh ? '严师闯关' : 'Strict') : (zh ? '自由探索' : 'Free')}</span>
            </button>
            <span className="study-mode-pill study-mode-pill--muted" data-testid="classroom-local-qcount">
              {zh ? `本节配套题 · ${localQuestionCount} 道` : `Local questions · ${localQuestionCount}`}
            </span>
          </div>
        )}
        {/* Ultra-light contextual knowledge line: 前置 ×N · 当前考点 · 后续 ×N */}
        {selectedConceptId !== null && (detail || conceptMap.has(selectedConceptId)) && (
          <div className="study-lineage-bar" data-testid="contextual-lineage-bar">
            <button
              type="button"
              className="study-lineage-trigger"
              aria-expanded={lineageOpen}
              onClick={() => {
                if (onOpenGraph && !currentConceptPrereqs.length && !currentConceptDependents.length) onOpenGraph();
                else setLineageOpen(v => !v);
              }}
            >
              {!currentConceptPrereqs.length && !currentConceptDependents.length ?
                <span>{zh ? '查看知识图谱' : 'Knowledge map'}</span> : <>
                <span>{zh ? `先修考点 · ${currentConceptPrereqs.length}` : `Prereqs · ${currentConceptPrereqs.length}`}</span>
                <span aria-hidden>·</span>
                <strong>{detail?.concept.title || conceptMap.get(selectedConceptId)?.title}</strong>
                <span aria-hidden>·</span>
                <span>{zh ? `后续考点 · ${currentConceptDependents.length}` : `Next · ${currentConceptDependents.length}`}</span>
              </>}
              {isVerifiedMastery(conceptMap.get(selectedConceptId)?.verified_mastery ?? detail?.concept.verified_mastery) && (
                <>
                  <span aria-hidden>·</span>
                  <span className="study-lineage-verified">{zh ? '已独立掌握' : 'Verified'}</span>
                </>
              )}
              <ChevronDown size={13} className={lineageOpen ? 'rotate-180' : ''} />
            </button>
            {lineageOpen && (
              <div className="study-lineage-pop">
                {currentConceptPrereqs.length > 0 && (
                  <div className="study-lineage-group">
                    <span className="study-caption">{zh ? '前置考点' : 'Prerequisites'}</span>
                    <div className="study-row">
                      {currentConceptPrereqs.map(p => (
                        <button key={p.id} type="button" className="study-quiet" onClick={() => { setLineageOpen(false); onSelectConcept(p.id); }}>
                          {p.title}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {currentConceptDependents.length > 0 && (
                  <div className="study-lineage-group">
                    <span className="study-caption">{zh ? '后续延伸' : 'Leads to'}</span>
                    <div className="study-row">
                      {currentConceptDependents.slice(0, 6).map(d => (
                        <button key={d.id} type="button" className="study-quiet" onClick={() => { setLineageOpen(false); onSelectConcept(d.id); }}>
                          {d.title}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {onOpenGraph && (
                  <button type="button" className="study-quiet" onClick={() => { setLineageOpen(false); onOpenGraph(); }}>
                    {zh ? '查看课程完整知识图谱 →' : 'Open full course knowledge map →'}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        {topicPlan && (
          <div className="study-plan study-between" data-testid="topic-plan">
            <span><b>{topicPlan.minutes} {zh ? '分钟' : 'min'}</b> · {topicPlan.firstStepOnly
              ? zh ? '只需回想起步原理' : 'Recall the starting principle'
              : zh ? '按自己的节奏完成本考点' : 'Work through this topic at your pace'}</span>
            <button type="button" className="study-secondary" data-testid="topic-plan-next" disabled={loadingTutor || submitting || uploadingPhoto || topicPlan.busy}
              title={zh ? '仅移动计划位置，不会自动评分' : 'Move through the plan without assigning a grade'} onClick={topicPlan.next}>
              {topicPlan.remaining ? zh ? '下一项' : 'Next task' : zh ? '结束本组' : 'Finish set'}<ArrowRight size={16} />
            </button>
          </div>
        )}
        {tutor?.reminder && !topicPlan && (
          <button type="button" className="study-notice" data-testid="tutor-due-reminder" onClick={onJumpToFsrs}>
            {zh ? tutor.reminder : `${tutor.due_count ?? 0} cards due`}
            <span>{zh ? '去复习' : 'Review'} <ArrowRight size={15} /></span>
          </button>
        )}
        <div className="study-sheet" ref={bodyRef}>
          {!loadingTutor && !checkingState && selectedConceptId && detail &&
            <LegalFreshness key={`law:${selectedConceptId}`} course={course} lang={lang} conceptId={selectedConceptId}
              onChange={() => { loadedConceptKeyRef.current = null; setReload(n => n + 1); }} />}
          {!loadingTutor && !checkingState && selectedConceptId && detail?.has_more &&
            <CatalogWindow key={`catalog:${selectedConceptId}`} course={course} conceptId={selectedConceptId} lang={lang}
              onOpen={handleOpenCitation} />}
          {loadingTutor ? (
            <div className="study-loading" role="status">
              <Loader2 size={18} className="animate-spin" />{zh ? '正在读取学习进度…' : 'Loading lesson…'}
            </div>
          ) : readingOnly ? (
            <article className="study-stack" data-testid="lesson-reading">
              <header>
                <h2 className="study-prompt">{zh ? '先读原始资料' : 'Read the original material'}</h2>
                <p className="study-caption">{zh
                  ? '这部分还没有足够的文字来讲解。你可以查看原页，或在课程里补充讲义。'
                  : 'There is too little text for a lesson. Open a source page or add notes to this course.'}</p>
              </header>
              {pagesForMd.map(page => (
                <section className="study-reading-page" key={page.id}>
                  {page.body.trim() && <p>{page.body}</p>}
                  <button type="button" className="study-secondary"
                    onClick={() => handleOpenCitation(page.id, `(${page.filename} p.${page.num})`)}>
                    <FileText size={15} />{zh ? '查看原页' : 'View source'} · {page.filename} p.{page.num}
                  </button>
                </section>
              ))}
              {nextTopic && <div className="study-row">
                <button type="button" className="study-quiet" onClick={() => onSelectConcept(nextTopic.id)}>
                  {zh ? '下一个考点' : 'Next topic'} · {nextTopic.title}<ArrowRight size={15} />
                </button>
              </div>}
            </article>
          ) : !tutor ? (
            <div className="study-empty">
              <EmptyIllustration src={EMPTY_ASSETS.desk} />
              <h2>{zh ? '从课程目录选择一个考点' : 'Choose a topic from your outline'}</h2>
              {selectedConceptId && (
                <button type="button" onClick={() => setReload(n => n + 1)} className="study-secondary">
                  <RefreshCw size={15} />{zh ? '重新加载' : 'Reload'}
                </button>
              )}
            </div>
          ) : tutor.live ? (
            <LiveClassroom
              key={tutor.session.id}
              tutor={tutor}
              scopeId={scopeId}
              pages={pagesForMd}
              mode={activeCoachMode}
              settings={settings}
              lang={lang}
              draft={replyTextDraft}
              onSettings={onOpenSettings}
              onOpenPage={handleOpenCitation}
              onNextTopic={nextMainTopic ? () => onSelectConcept(nextMainTopic.id) : undefined}
              onCheckingChange={setCheckingState}
              onLiveActivityChange={onLiveActivityChange}
              onIntakeSaved={onIntakeSaved}
              studyStatus={conceptMap.get(selectedConceptId ?? -1) ?? detail?.concept}
              onOpenLanPairing={onOpenLanPairing}
              onOpenAudioBrief={onOpenAudioBrief}
              onVerifiedOrSkipped={() => {
                void onRefreshOutline();
                onDataChanged?.();
              }}
              onResult={result => {
                applyTutorResponse(result);
                if (result.session.status === 'completed' && tutor.session.status !== 'completed') {
                  playSound('crystal');
                  void onRefreshOutline();
                  onDataChanged?.();
                }
              }}
            />
          ) : isQuickCard && quickCard ? (
            <div data-testid="quick-card-view" className="study-stack">
              {[
                { title: lang === 'zh' ? '直觉引入' : 'Intuition', text: quickCard.intuition },
                { title: lang === 'zh' ? '定义与原页依据' : 'Definition & Source', text: quickCard.definition },
                { title: lang === 'zh' ? '核心推导' : 'Reasoning', text: quickCard.reasoning },
                { title: lang === 'zh' ? '典型例题' : 'Worked Example', text: quickCard.example },
                { title: lang === 'zh' ? '高频坑点' : 'Common Pitfalls', text: quickCard.mistakes },
              ].map((sec) => (
                <div
                  key={sec.title}
                  className="study-chapter-note"
                >
                  <div className="mb-1.5 text-xs font-semibold text-[var(--accent)]">
                    {sec.title}
                  </div>
                  <StreamMarkdown
                    content={sec.text}
                    pages={pagesForMd}
                    onOpenPage={handleOpenCitation}
                    lang={lang}
                  />
                </div>
              ))}
              {quickCard.checks?.length ? (
                <div className="space-y-2.5">
                  <div className="text-xs font-semibold text-[var(--ink)]">
                    {lang === 'zh' ? '快速自检' : 'Quick Recall Checks'}
                  </div>
                  {quickCard.checks.map((chk, i) => {
                    const st = quickChecksState[i] ?? { hint: false, answer: false };
                    return (
                      <div
                        key={i}
                        className="rounded-2xl border border-[var(--line)] bg-[var(--card)] p-4 space-y-2"
                      >
                        <StreamMarkdown
                          content={chk.question}
                          pages={pagesForMd}
                          onOpenPage={handleOpenCitation}
                          lang={lang}
                        />
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              setQuickChecksState((prev) => ({
                                ...prev,
                                [i]: { ...st, hint: !st.hint },
                              }))
                            }
                            className="rounded-lg border border-[var(--line)] px-2.5 py-1 text-xs text-[var(--mute)] hover:text-[var(--ink)] cursor-pointer"
                          >
                            {lang === 'zh' ? '提示' : 'Hint'}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setQuickChecksState((prev) => ({
                                ...prev,
                                [i]: { ...st, answer: !st.answer },
                              }))
                            }
                            className="rounded-lg border border-[var(--accent)]/40 bg-[var(--tint)] px-2.5 py-1 text-xs font-medium text-[var(--accent)] cursor-pointer"
                          >
                            {lang === 'zh' ? '查看参考答案' : 'Reveal Answer'}
                          </button>
                        </div>
                        {st.hint ? (
                          <div className="rounded-xl bg-[var(--warn-tint)] p-2.5 text-xs text-[var(--warn)]">
                            {chk.hint}
                          </div>
                        ) : null}
                        {st.answer ? (
                          <div className="rounded-xl bg-[var(--good-tint)] p-2.5 text-xs text-[var(--good)]">
                            <StreamMarkdown
                              content={chk.answer}
                              pages={pagesForMd}
                              onOpenPage={handleOpenCitation}
                              lang={lang}
                            />
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : (
            <div data-testid="tutor-stream" className="study-stack">
              <StudySteps
                labels={isProblemFirst ? problemStages : TUTOR_STEPS}
                current={isProblemFirst ? problemStageIndex + 1 : currentStep}
                complete={isCompleted && passed}
                testId="tutor-step-strip"
                lang={lang}
              />
              <EvidenceThinkingBar
                course={course}
                tasks={['tutor_start', 'tutor_reply', 'tutor_next', 'tutor_followup']}
                onOpenPage={handleOpenCitation}
                lang={lang}
              />
              <TutorTranscript
                key={tutor.session.id}
                tutor={tutor}
                course={course}
                lang={lang}
                lenses={lenses}
                pagesForMd={pagesForMd}
                handleOpenCitation={handleOpenCitation}
                onSelectConcept={onSelectConcept}
                onOpenMemory={onOpenMemory}
                setLightbox={setLightbox}
              />
              {inDetour && topDetour && (
                <div
                  data-testid="tutor-detour-stack"
                  className="study-detour"
                >
                  <div className="study-between">
                    <span className="study-row">
                      <Layers size={16} />
                      {zh ? `复习先修知识 · ${detours.length}/8` : `Prerequisite · ${detours.length}/8`}
                    </span>
                    <span className="study-caption">{zh ? '答对后回到当前步骤' : 'Answer to return to this step'}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1 text-sm">
                    {detours.map((d, i) => (
                      <span key={`${d.concept_id}-${i}`} className="inline-flex items-center gap-1">
                        <span
                          className={cn(
                            'rounded-full px-2 py-0.5 font-semibold',
                            i === detours.length - 1
                              ? 'cc-badge-warn'
                              : 'bg-[var(--card)]/70 text-[var(--ink)]',
                          )}
                        >
                          L{i + 1} {d.title}
                        </span>
                        {i < detours.length - 1 ? <ChevronRight className="size-3 text-[var(--warn)]" /> : null}
                      </span>
                    ))}
                  </div>
                  <div className="rounded-xl border border-[var(--line)] bg-[var(--card)]/90 p-3 space-y-1.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-[var(--ink)]">{topDetour.title}</span>
                      <button
                        type="button"
                        onClick={() => handleOpenCitation(topDetour.page_id, topDetour.cite, topDetour.quote)}
                        className="inline-flex items-center gap-1 rounded-full bg-[var(--tint)] px-2 py-0.5 font-mono text-xs text-[var(--accent)] cursor-pointer"
                      >
                        <FileText className="size-2.5" />
                        <span>{topDetour.cite}</span>
                      </button>
                    </div>
                    {topDetour.quote ? (
                      <blockquote className="border-l-2 border-[var(--warn)] pl-2 text-sm italic text-[var(--mute)]">
                        {topDetour.quote}
                      </blockquote>
                    ) : null}
                    <div className="font-semibold text-[var(--accent)] pt-0.5">
                      {topDetour.question}
                    </div>
                  </div>
                </div>
              )}
              {!isCompleted || inDetour ? (
                <div className="study-composer">
                  {!inDetour && currentStep === 4 ? (
                    <div className="study-between">
                      <p className="study-caption">{zh ? '核对完易错点后，试着把这个考点教给别人。' : 'Review the pitfalls, then teach the idea back.'}</p>
                      <button
                        type="button"
                        data-testid="tutor-step4-next"
                        className="study-primary"
                        disabled={submitting}
                        onClick={handleNextStep}
                      >
                        <span data-testid="tutor-primary-next">{zh ? '进入费曼复述' : 'Teach it back'}</span>
                        <ArrowRight size={16} />
                      </button>
                    </div>
                  ) : (
                    <>
                      {assisted && !sourceNotice && (
                        <p className="study-assistance" role="status">
                          <Lightbulb size={15} />
                          {variantOpen
                            ? zh ? '变式已用辅助，本次不计独立通过。' : 'Assisted transfer attempt.'
                            : zh ? '已用辅助，本次原题不计独立通过。' : 'Assisted original attempt.'}
                        </p>
                      )}
                      <DraftSlot store={replyTextDraft}>{replyText => (
                        <>
                          {/* V5-01: Inline failure banner preserving user draft & photo */}
                          {variantSubmitError ? (
                            <div
                              data-testid="tutor-draft-error"
                              className="rounded-xl border border-[var(--danger)]/45 bg-[var(--danger-tint)]/55 p-3 text-xs space-y-2"
                            >
                              <div className="flex items-start gap-2 text-[var(--danger)]">
                                <AlertTriangle className="size-4 shrink-0 mt-0.5" />
                                <p className="leading-relaxed text-[var(--ink)]">
                                  {variantSubmitError.message}
                                </p>
                              </div>
                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  data-testid="tutor-retry-submit-btn"
                                  disabled={submitting}
                                  onClick={() => handleSubmitReply()}
                                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--solid)] px-2.5 py-1 text-xs font-semibold text-[var(--solid-ink)] cursor-pointer disabled:opacity-50"
                                >
                                  <RefreshCw className="size-3" />
                                  <span>{lang === 'zh' ? '重试提交' : 'Retry'}</span>
                                </button>
                                {variantSubmitError.hasPhoto && replyText.trim() ? (
                                  <button
                                    type="button"
                                    data-testid="tutor-submit-text-only-btn"
                                    disabled={submitting}
                                    onClick={() => handleSubmitReply({ textOnly: true })}
                                    className="rounded-lg border border-[var(--accent)]/45 bg-[var(--tint)] px-2.5 py-1 text-xs font-semibold text-[var(--accent)] cursor-pointer disabled:opacity-50"
                                  >
                                    {lang === 'zh' ? '移除图片，仅交文字' : 'Submit Text Only'}
                                  </button>
                                ) : null}
                                {variantSubmitError.code === 'vision_unavailable' ? (
                                  <button
                                    type="button"
                                    onClick={onOpenSettings}
                                    className="font-semibold text-[var(--accent)] hover:underline cursor-pointer text-xs"
                                  >
                                    {lang === 'zh' ? '去设置开启视觉识图 →' : 'Open Vision Settings →'}
                                  </button>
                                ) : null}
                              </div>
                            </div>
                          ) : null}
                          <div className="study-answer-box" data-busy={submitting}>
                            <textarea
                              ref={replyRef}
                              aria-label={zh ? '本步作答' : 'Answer this step'}
                              aria-keyshortcuts="Control+Enter Meta+Enter"
                              data-testid="tutor-reply-input"
                              rows={variantOpen || currentStep === 5 ? 3 : 2}
                              value={replyText}
                              readOnly={submitting}
                              onChange={event => setReplyText(event.target.value)}
                              onKeyDown={event => {
                                if (submitKey(event)) {
                                  event.preventDefault();
                                  void handleSubmitReply();
                                }
                              }}
                              placeholder={replyPlaceholder}
                            />
                            <div className="study-between study-answer-footer">
                              <div className="study-row">
                                {(inDetour || currentStep === 2 || gate.waiting) && (
                                  <>
                                    <button
                                      type="button"
                                      data-testid="tutor-hint-btn"
                                      disabled={submitting || uploadingPhoto || (!inDetour && !gate.canHint)}
                                      onClick={handleHint}
                                      className="study-quiet"
                                      title={zh ? '使用提示会记录辅助作答' : 'Hints count as assistance'}
                                    >
                                      <Lightbulb size={16} />
                                      {inDetour ? zh ? '先修提示' : 'Hint'
                                        : !gate.canHint ? zh ? '已用完提示' : 'Hints used'
                                          : zh ? `提示 ${tutor.session.hint_tier + 1}/2` : `Hint ${tutor.session.hint_tier + 1}/2`}
                                    </button>
                                    {!inDetour && gate.canReveal && (!isProblemFirst || tutor.can_reveal_step) && (
                                      <button
                                        type="button"
                                        data-testid="tutor-reveal-btn"
                                        disabled={submitting}
                                        onClick={handleReveal}
                                        className="study-quiet"
                                      >
                                        <Eye size={16} />
                                        {gate.waiting && problemPhase !== 'solve'
                                          ? zh ? '跳过这一步' : 'Skip step'
                                          : zh ? '看解答' : 'Reveal'}
                                      </button>
                                    )}
                                  </>
                                )}
                                <button
                                  type="button"
                                  data-testid="tutor-followup-toggle"
                                  aria-expanded={followupOpen}
                                  onClick={() => setFollowupOpen(open => !open)}
                                  className="study-quiet"
                                >
                                  <MessageSquarePlus size={16} />{zh ? '追问' : 'Follow up'}
                                </button>
                                {variantOpen && (visionEnabled || variantPhoto) && (
                                  <HandwritingInput
                                    course={course}
                                    photo={variantPhoto}
                                    onPhoto={setVariantPhoto}
                                    busy={uploadingPhoto}
                                    onBusy={setUploadingPhoto}
                                    disabled={submitting}
                                    lang={lang}
                                  />
                                )}
                                {variantOpen && !visionEnabled && !variantPhoto && (
                                  <button type="button" onClick={onOpenSettings} className="study-quiet">
                                    {zh ? '设置手写识别' : 'Set up handwriting'}
                                  </button>
                                )}
                              </div>
                              <button
                                type="button"
                                data-testid="tutor-submit-btn"
                                aria-keyshortcuts="Control+Enter Meta+Enter"
                                className="study-primary"
                                disabled={submitting || uploadingPhoto || (!replyText.trim() && !(variantOpen && variantPhoto))}
                                onClick={() => handleSubmitReply()}
                              >
                                {submitting ? <Loader2 className="animate-spin" size={16} /> : <Send size={15} />}
                                {submitting ? zh ? '核对中' : 'Checking'
                                  : variantOpen ? zh ? '提交核分' : 'Grade' : zh ? '提交' : 'Submit'}
                                <kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'} ↵</kbd>
                              </button>
                            </div>
                          </div>
                          {settings && reasoningEnabled && (!gate.waiting || problemPhase === 'solve' || variantPhoto) && (
                            <small className="study-caption">
                              {zh ? '核对时可将作答和必要的课程内容发送到 ' : 'Checking may send your answer and relevant course content to '}
                              {teacher.destination}
                            </small>
                          )}
                        </>
                      )}</DraftSlot>
                      <div className="study-row study-optional">
                        {!inDetour && gate.canSpeedrun && (
                          <button
                            type="button"
                            data-testid="tutor-speedrun-btn"
                            className="study-quiet"
                            disabled={submitting}
                            onClick={() => runTutorWrite('tutor_next', { tutor_mode: 'speedrun' })}
                          >
                            <Zap size={15} />{zh ? '考前速通（记为看过）' : 'Speedrun (assisted)'}
                          </button>
                        )}
                        {!inDetour && (currentStep === 2 || (gate.waiting && problemPhase === 'solve')) && (
                          <>
                            <select
                              aria-label={zh ? '答对的把握' : 'Confidence'}
                              value={confidence}
                              disabled={submitting}
                              onChange={e => setConfidence(e.target.value === '' ? '' : Number(e.target.value))}
                            >
                              <option value="">{zh ? '答对的把握（可选）' : 'Confidence (optional)'}</option>
                              {[0, 25, 50, 75, 100].map(n => <option key={n} value={n / 100}>{n}%</option>)}
                            </select>
                            {!gate.waiting && (
                              <select
                                aria-label={zh ? '自评掌握度' : 'Mastery'}
                                value={step2Mastery ?? ''}
                                disabled={submitting}
                                onChange={e => setStep2Mastery(
                                  e.target.value === '' ? null : Number(e.target.value) as MasteryLevel,
                                )}
                              >
                                <option value="">{zh ? '掌握度（自动）' : 'Mastery (auto)'}</option>
                                {selfRatings.map(m => <option key={m.level} value={m.level}>{m[lang]}</option>)}
                              </select>
                            )}
                            <select
                              aria-label={zh ? '错因标签' : 'Mistake tag'}
                              value={step2Tag}
                              disabled={submitting}
                              onChange={e => setStep2Tag(e.target.value as MistakeTag | '')}
                            >
                              <option value="">{zh ? '错因（可选）' : 'Mistake (optional)'}</option>
                              {MISTAKE_TAGS.map(t => <option key={t.tag} value={t.tag}>{t[lang]}</option>)}
                            </select>
                          </>
                        )}
                        {!inDetour && activeCoachMode === 'strict' && currentConceptPrereqs.length > 0 && [2, 3, 5].includes(currentStep) && (
                          <select
                            value={selectedPrereqId}
                            disabled={submitting}
                            aria-label={zh ? '复习先修知识' : 'Review a prerequisite'}
                            onChange={e => setSelectedPrereqId(e.target.value === '' ? '' : Number(e.target.value))}
                          >
                            <option value="">{zh ? '先修知识（可选）' : 'Prerequisite (optional)'}</option>
                            {currentConceptPrereqs.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
                          </select>
                        )}
                      </div>
                    </>
                  )}
                  {currentStep === 4 && !inDetour && (
                    <button
                      type="button"
                      className="study-quiet"
                      data-testid="tutor-followup-toggle"
                      aria-expanded={followupOpen}
                      onClick={() => setFollowupOpen(open => !open)}
                    >
                      <MessageSquarePlus size={16} />{zh ? '追问' : 'Follow up'}
                    </button>
                  )}
                  {followupOpen && (
                    <div className="study-stack study-followup">
                      <p className="study-caption">
                        {isProblemFirst
                          ? zh ? '追问停留在当前步骤，会记录辅助作答。' : 'Follow-ups stay on this step and count as help.'
                          : zh ? '追问不会推进当前步骤。' : 'Follow-ups stay on this step.'}
                        {settings && reasoningEnabled && (
                          <span>{zh ? '问题和相关上下文将发送到 ' : ' Your question and relevant context will go to '}
                            {teacher.destination}</span>
                        )}
                      </p>
                      <DraftSlot store={followupCompareTargetDraft}>{(followupCompareTarget) => (
                        <LensSelector
                          lenses={lenses}
                          context="tutor_followup"
                          selectedLensId={followupLensId}
                          compareTarget={followupCompareTarget}
                          concepts={outline?.concepts ?? []}
                          onSelect={setFollowupLensId}
                          onCompareTargetChange={setFollowupCompareTarget}
                          lang={lang}
                        />
                      )}</DraftSlot>
                      <DraftSlot store={followupTextDraft}>{followupText => (
                        <div className="study-row">
                          <input
                            autoFocus
                            type="text"
                            data-testid="tutor-followup-input"
                            aria-label={zh ? '本步追问' : 'Follow-up question'}
                            value={followupText}
                            readOnly={submitting}
                            onChange={e => setFollowupText(e.target.value)}
                            onKeyDown={e => {
                              if (submitKey(e, false)) {
                                e.preventDefault();
                                void handleFollowup();
                              }
                            }}
                            placeholder={zh ? '哪一步还不清楚？' : 'What do you need help with?'}
                          />
                          <button
                            type="button"
                            data-testid="tutor-followup-send"
                            disabled={submitting || !followupText.trim()}
                            onClick={handleFollowup}
                            className="study-secondary"
                          >
                            {zh ? '追问' : 'Ask'}
                          </button>
                          <button
                            type="button"
                            className="study-icon"
                            aria-label={zh ? '取消追问' : 'Close follow-up'}
                            onClick={() => setFollowupOpen(false)}
                          >
                            <X size={16} />
                          </button>
                        </div>
                      )}</DraftSlot>
                    </div>
                  )}
                </div>
              ) : (
                <div
                  className="study-complete study-between"
                  data-testid="tutor-completed-banner"
                  data-passed={passed}
                  role="status"
                >
                  <div className="study-row">
                    {passed ? <CheckCircle2 size={19} /> : <AlertTriangle size={19} />}
                    <strong>
                      {passed
                        ? isProblemFirst ? zh ? '变式核分通过' : 'Transfer passed' : zh ? '费曼复述通过' : 'Teach-back passed'
                        : outcome?.score === null ? zh ? '请对照原页自行核验' : 'Check against the source'
                          : zh ? '对照错因，再练一次' : 'Review the feedback and retry'}
                    </strong>
                  </div>
                  <div className="study-row">
                    {!passed && (
                      <button type="button" data-testid="tutor-retry-lesson-btn" className="study-secondary" onClick={handleRetryConceptLesson}>
                        <RefreshCw size={15} />{zh ? '复盘重练' : 'Retry'}
                      </button>
                    )}
                    {canPractice && selectedConceptId && (localQuestionCount > 0 ? (
                      <button
                        type="button"
                        data-testid="tutor-unlock-practice-btn"
                        className="study-primary"
                        onClick={() => onStartPracticeForConcept(selectedConceptId)}
                      >
                        <span data-testid="tutor-primary-practice">
                          {zh ? `练本节配套题（${localQuestionCount} 道）` : `Practice this topic (${localQuestionCount})`}
                        </span>
                        <ArrowRight size={16} />
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="study-secondary"
                        onClick={nearbyPracticeConcept ? () => onStartPracticeForConcept(nearbyPracticeConcept.id) : onJumpToFsrs}
                      >
                        <span>
                          {nearbyPracticeConcept
                            ? (zh ? `本节 0 题 · 练邻近考点（${nearbyPracticeConcept.question_count} 道）` : `0 local · try nearby (${nearbyPracticeConcept.question_count})`)
                            : (zh ? '本节 0 题 · 去课程复习' : '0 local · go to Review')}
                        </span>
                        <ArrowRight size={15} />
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <footer className="study-lesson-footer">
                <details className="study-details" key={`sources-${tutor.session.id}`}>
                  <summary>
                    <ChevronDown size={15} />
                    {zh ? '原页与检索依据' : 'Sources and evidence'}
                    {tutor.truncated && <span className="study-assistance">{zh ? '仅显示部分内容' : 'Truncated'}</span>}
                  </summary>
                  <div className="study-stack">
                    {assistanceRequired && !assisted && (
                      <p className="study-caption">{zh ? '打开原页会记录辅助作答。' : 'Opening a source counts as assistance.'}</p>
                    )}
                    <div className="study-row">
                      {pagesForMd.map(page => (
                        <button
                          type="button"
                          key={page.id}
                          className="study-secondary"
                          onClick={() => handleOpenCitation(page.id, `(${page.filename} p.${page.num})`)}
                        >
                          <FileText size={15} />{page.filename} p.{page.num}
                        </button>
                      ))}
                    </div>
                    {tutor.evidence_hops?.length ? (
                      <EvidenceHopsBar
                        hops={tutor.evidence_hops}
                        onOpenPage={handleOpenCitation}
                        lang={lang}
                      />
                    ) : null}
                    <TraceCapsule
                      trace={tutor.trace}
                      onOpenPage={handleOpenCitation}
                      onJumpToConcept={onSelectConcept}
                      onOpenMemory={onOpenMemory}
                      onOpenMedia={(mid) =>
                        setLightbox({ src: getMediaUrl(course, mid), alt: `Media #${mid}` })
                      }
                      lang={lang}
                    />
                  </div>
                </details>
                {(!!tutor.blocks?.length || (!inDetour && currentStep >= 2 && selectedConceptId != null)) && (
                  <details className="study-details" key={`resources-${tutor.session.id}`}>
                    <summary><ChevronDown size={15} />{zh ? '图解与拓展' : 'Diagrams and extras'}</summary>
                    <div className="study-stack">
                      {(tutor.blocks ?? []).length > 0 ? (
                        <div className="space-y-3 pt-1">
                          {tutor.blocks!.map((blk, bi) => (
                            <TeachingBlockView
                              key={`${blk.type}-${bi}`}
                              block={blk}
                              pages={pagesForMd}
                              onOpenPage={handleOpenCitation}
                              onSelectConcept={onSelectConcept}
                              lang={lang}
                            />
                          ))}
                        </div>
                      ) : null}

                      {/* On-Demand Visual Blocks Bar (step >= 2 and not in detour) */}
                      {!inDetour && currentStep >= 2 && selectedConceptId !== null ? (
                        <div className="rounded-2xl border border-[var(--line)]/80 bg-[var(--paper)]/55 p-3">
                          <TutorVisualBar
                            course={course}
                            sessionId={tutor.session.id}
                            currentConceptId={selectedConceptId}
                            allConcepts={outline?.concepts ?? []}
                            pages={pagesForMd}
                            onOpenPage={handleOpenCitation}
                            onSelectConcept={onSelectConcept}
                            lang={lang}
                          />
                        </div>
                      ) : null}
                    </div>
                  </details>
                )}
              </footer>
            </div>
          )}
        </div>
        {selectedConceptId && !loadingTutor && (
          <div className="study-lesson-links-wrap">
            {canPractice && !inDetour && (!isCompleted || isQuickCard) && (
              localQuestionCount > 0 ? (
                <div className="study-row study-lesson-links">
                  <button
                    type="button"
                    className="study-quiet"
                    data-testid="tutor-primary-practice"
                    onClick={() => onStartPracticeForConcept(selectedConceptId)}
                  >
                    {zh ? `练本节配套题（${localQuestionCount} 道）` : `Practice this topic (${localQuestionCount})`}<ArrowRight size={15} />
                  </button>
                </div>
              ) : (
                <div className="study-empty-coverage" data-testid="practice-empty-coverage" role="region" aria-label={zh ? '配套练习覆盖提示' : 'Practice coverage'}>
                  <span className="study-caption">
                    {zh ? '本节本地题库暂无配套题（0 道）' : 'No local practice questions for this topic (0)'}
                  </span>
                  <div className="study-row">
                    {nearbyPracticeConcept && (
                      <button
                        type="button"
                        className="study-secondary"
                        data-testid="practice-nearby-btn"
                        onClick={() => onStartPracticeForConcept(nearbyPracticeConcept.id)}
                      >
                        {zh ? `练邻近考点「${nearbyPracticeConcept.title}」（${nearbyPracticeConcept.question_count} 道）`
                          : `Practice nearby: ${nearbyPracticeConcept.title} (${nearbyPracticeConcept.question_count})`}
                      </button>
                    )}
                    <button type="button" className="study-quiet" data-testid="practice-go-review-btn" onClick={onJumpToFsrs}>
                      {zh ? '前往课程复习队列' : 'Go to Review queue'}<ArrowRight size={14} />
                    </button>
                  </div>
                </div>
              )
            )}
            <div className="study-row study-lesson-links">
              {isQuickCard && (
                <button type="button" className="study-quiet" onClick={() => void handleSwitchMode('interactive')}>
                  {zh ? '退出速览，回到原视图' : 'Return to previous view'}<ArrowRight size={15} />
                </button>
              )}
              {!isCompleted && !isQuickCard && currentStep !== 4 && tutor && !tutor.live && (
                <button type="button" className="study-quiet study-focus-link" data-testid="tutor-primary-focus" onClick={() => replyRef.current?.focus()}>
                  {zh ? '回到作答区' : 'Focus answer'}<kbd>↵</kbd>
                </button>
              )}
            </div>
          </div>
        )}
      </section>

      {/* State B: Right-hand PDF / Source Page Pane (~45%) paired with Central Board (~55%) */}
      {sourceVisible && (
        <div className="study-source" ref={sourceHost} data-testid="source-split-pane">
          <SourcePane
            course={course}
            pageId={activePageId}
            highlightCite={highlightCite}
            quote={sourceQuote}
            onClose={closeSource}
            onRunAsyncJob={onRunAsyncJob}
            onOpenSettings={onOpenSettings}
            lang={lang}
            className="h-full"
          />
        </div>
      )}

      {/* Concept Edit Modal */}
      {editMounted && (
        <Suspense fallback={null}>
          <ConceptEditModal
            open={Boolean(editingConcept)}
            course={course}
            concept={editingConcept}
            allConcepts={outline?.concepts ?? []}
            onClose={() => setEditingConcept(null)}
            onSaved={async () => {
              // P1-19: Refresh current concept detail, tree, outline & dataVersion without resetting active tutor session
              await onRefreshOutline();
              await loadTree();
              if (selectedConceptId !== null) {
                try {
                  const updated = await apiPost<ConceptDetail>('concept', {
                    course,
                    id: selectedConceptId,
                    metadata_only: true,
                  });
                  setDetail(updated);
                } catch {
                  // ignore if concept was archived
                }
              }
              onDataChanged?.();
            }}
            lang={lang}
          />
        </Suspense>
      )}

      {/* Mobile Outline Drawer (portaled outside [data-drawer-canvas]) */}
      <VaulDrawerShell
        open={outlineMobileOpen}
        onClose={() => setOutlineMobileOpen(false)}
        overlayId="tutor-mobile-outline"
        side="left"
        maxWidthClass="max-w-[82vw] w-72"
        containerClassName="lg:hidden"
        panelClassName="study-outline-drawer"
      >
        {renderOutlineContent(() => setOutlineMobileOpen(false))}
      </VaulDrawerShell>

      {/* Narrow-screen / High-DPI Source Overlay Drawer (never squeezes 3 cramped columns) */}
      <VaulDrawerShell
        open={spatial.sourcePresentation === 'overlay' && sourceAvailable}
        onClose={closeSource}
        overlayId="tutor-mobile-source"
        side="bottom"
        panelClassName="p-2"
      >
        <SourcePane
          course={course}
          pageId={activePageId}
          highlightCite={highlightCite} quote={sourceQuote}
          onClose={closeSource}
          onRunAsyncJob={onRunAsyncJob}
          onOpenSettings={onOpenSettings}
          lang={lang}
          mode="drawer"
        />
      </VaulDrawerShell>

      {/* Safe Re-Outline Confirmation & Preview Drawer (P2-07) */}
      <VaulDrawerShell
        open={reoutlineConfirm !== null}
        onClose={() => setReoutlineConfirm(null)}
        overlayId="tutor-reoutline-confirm"
        maxWidthClass="max-w-md"
        panelClassName="p-5"
      >
        <div className="study-reoutline-dialog" data-testid="reoutline-confirm-dialog">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-[var(--ink)]">
              {reoutlineConfirm === 'ai'
                ? (zh ? '用 AI 建议章节 · 确认范围' : 'Organize chapters with AI')
                : (zh ? '在本机重新分章 · 确认范围' : 'Re-index chapters locally')}
            </h2>
            <button
              type="button"
              aria-label={zh ? '关闭确认窗口' : 'Close confirmation'}
              onClick={() => setReoutlineConfirm(null)}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2 py-2 text-sm text-[var(--ink)] hover:bg-[var(--side)] cursor-pointer"
            >
              <X className="size-4" />{lang === 'zh' ? '关闭' : 'Close'}
            </button>
          </div>
          <div className="study-stack study-reoutline-body">
            <p className="text-sm text-[var(--ink)] leading-relaxed">
              {reoutlineConfirm === 'ai'
                ? (zh
                  ? `将本课目录摘要发送给已配置的 AI 服务（${teacher.destination || '当前模型'}），按先修知识依赖重新归并章节和考点。`
                  : `Sends the course outline summary to ${teacher.destination || 'your configured AI'} to regroup topics by prerequisite relationships.`)
                : (zh
                  ? '仅在本机根据课件标题与页码规则重新自动分组，不调用联网 AI，不会外发资料。'
                  : 'Re-groups topics locally from file headings and page structure without calling any AI service.')}
            </p>
            <div className="study-reoutline-impact">
              <div>
                <strong>{zh ? '对现有进度的影响' : 'Impact on existing progress'}</strong>
                <ul className="study-reoutline-list">
                  <li>{zh ? `当前目录：${chapterPreview.length} 个章节、${outline?.concepts.length ?? 0} 个考点` : `Current outline: ${chapterPreview.length} chapters, ${outline?.concepts.length ?? 0} topics`}</li>
                  <li>{zh ? `手动锁定的考点（${lockedConceptCount} 个）会原样保留，不会被覆盖` : `${lockedConceptCount} manually locked topic(s) remain untouched`}</li>
                  <li>{zh ? '已有学习记录、复习卡片与独立掌握状态不会被清空' : 'Existing study history, review cards, and mastery records are preserved'}</li>
                </ul>
              </div>
              {chapterPreview.length > 0 && (
                <div className="study-reoutline-preview">
                  <span className="study-caption">{zh ? '当前目录预览' : 'Current chapters preview'}</span>
                  <div className="study-reoutline-chips">
                    {chapterPreview.slice(0, 6).map(ch => (
                      <span key={ch.title} className="study-mode-pill study-mode-pill--muted">
                        {ch.title} · {ch.count}
                      </span>
                    ))}
                    {chapterPreview.length > 6 && (
                      <span className="study-caption">{zh ? `等共 ${chapterPreview.length} 章` : `+${chapterPreview.length - 6} more`}</span>
                    )}
                  </div>
                </div>
              )}
            </div>
            <div className="study-row justify-end pt-2">
              <button
                type="button"
                className="study-secondary"
                data-testid="reoutline-cancel-btn"
                onClick={() => setReoutlineConfirm(null)}
              >
                {zh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                className="study-primary"
                data-testid="reoutline-confirm-btn"
                onClick={() => {
                  const kind = reoutlineConfirm;
                  setReoutlineConfirm(null);
                  if (kind === 'ai') void handleMergeOutline();
                  else if (kind === 'local') void handleReindexLocal();
                }}
              >
                {reoutlineConfirm === 'ai'
                  ? (zh ? '确认让 AI 整理章节' : 'Confirm AI organization')
                  : (zh ? '确认在本机重新分章' : 'Confirm local re-index')}
              </button>
            </div>
          </div>
        </div>
      </VaulDrawerShell>

      {/* Local Note Drawer (portaled outside [data-drawer-canvas]) */}
      <VaulDrawerShell
        open={noteOpen}
        onClose={() => setNoteOpen(false)}
        overlayId="tutor-note-drawer"
        maxWidthClass="max-w-md"
        panelClassName="p-5"
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-base font-semibold text-[var(--ink)]">
            {lang === 'zh' ? '个人笔记（仅存本地）' : 'Personal Note (Local Only)'}
          </h2>
          <button
            type="button"
            aria-label={zh ? '关闭笔记' : 'Close note'}
            onClick={() => setNoteOpen(false)}
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2 py-2 text-sm text-[var(--ink)] hover:bg-[var(--side)] cursor-pointer"
          >
            <X className="size-4" />{lang === 'zh' ? '关闭' : 'Close'}
          </button>
        </div>
        <DraftSlot store={noteStore}>{(noteDraft) => (
          <textarea
            value={noteDraft}
            onChange={(e) => setNoteDraft(e.target.value)}
            rows={12}
            placeholder={lang === 'zh' ? '记录易混点、口诀或复习备注...' : 'Write local study notes...'}
            className="flex-1 rounded-xl border border-[var(--line)] bg-[var(--paper)] p-3 text-sm text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
          />
        )}</DraftSlot>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => setNoteOpen(false)}
            className="rounded-xl border border-[var(--line)] px-4 py-2 text-xs font-medium text-[var(--mute)] cursor-pointer"
          >
            {lang === 'zh' ? '取消' : 'Cancel'}
          </button>
          <button
            type="button"
            disabled={savingNote}
            onClick={handleSaveNote}
            className="rounded-xl bg-[var(--solid)] px-4 py-2 text-xs font-semibold text-[var(--solid-ink)] cursor-pointer disabled:opacity-60"
          >
            {savingNote ? (lang === 'zh' ? '保存中...' : 'Saving...') : lang === 'zh' ? '保存笔记' : 'Save'}
          </button>
        </div>
      </VaulDrawerShell>

      {/* Archive Drawer (portaled outside [data-drawer-canvas]) */}
      <VaulDrawerShell
        open={archiveOpen}
        onClose={() => setArchiveOpen(false)}
        overlayId="tutor-archive-drawer"
        maxWidthClass="max-w-md"
        panelClassName="p-5"
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-[var(--ink)]">
            {lang === 'zh' ? '归档考点' : 'Archived Concepts'}
          </h2>
          <button
            type="button"
            aria-label={zh ? '关闭归档' : 'Close archive'}
            onClick={() => setArchiveOpen(false)}
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2 py-2 text-sm text-[var(--ink)] hover:bg-[var(--side)] cursor-pointer"
          >
            <X className="size-4" />{lang === 'zh' ? '关闭' : 'Close'}
          </button>
        </div>
        {archivedConcepts.length === 0 ? (
          <p className="py-6 text-center text-xs text-[var(--mute)]">
            {lang === 'zh' ? '暂无已归档的历史考点' : 'No archived concepts yet'}
          </p>
        ) : (
          <div className="flex-1 overflow-y-auto space-y-2">
            {archivedConcepts.map((c) => (
              <div
                key={c.id}
                className="rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-xs"
              >
                <div className="font-semibold text-[var(--ink)]">{c.title}</div>
                <div className="text-[var(--mute)]">{c.chapter}</div>
              </div>
            ))}
          </div>
        )}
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
