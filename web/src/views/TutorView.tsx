import '@/styles/study.css';
import { evergreenSummary } from '@/lib/evergreen';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, Archive, ArrowLeft, ArrowRight, CheckCircle2, ChevronDown, ChevronRight, Edit3, Eye,
  FileText, Headphones, Layers, Lightbulb, ListTree, Loader2, Lock, Maximize2, MessageSquarePlus, Minimize2,
  MoreHorizontal, PanelLeftClose, Pencil, RefreshCw, Send, Star, X, Zap,
} from 'lucide-react';
import {
  apiPost,
  ApiError,
  getMediaUrl,
  studyApi,
  type Progression,
  type SourceReference,
  type TeacherSelection,
  type TeacherSettings,
  type TeacherState,
  type TutorThread,
} from '@/lib/api';
import { useTeacher } from '@/lib/teacher';
import { IndexScope, useIndexPreview } from '@/components/IndexScope';
import type { OutlineMap } from '@/lib/outlinePublication';
import { canReadScans } from '@/components/preferences/modelPrivacy';
import { EMPTY_ASSETS } from '@/lib/assets';
import { isVerifiedMastery, MISTAKE_TAGS, TUTOR_STEPS } from '@/lib/i18n';
import { computeWorkspaceState } from '@/lib/streamStability';
import { registerLittleSourceText } from '@/lib/littleSource';
import { ConceptEditModal, warmOverlay } from '@/lib/overlayModules';
import { useOverlayGuard } from '@/lib/overlayStack';
import { playSound } from '@/lib/prismSound';
import { gateControls, gatePlaceholder, problemStages } from '@/lib/stepwise';
import { wasAssisted } from '@/lib/studyFlow';
import {
  isComposerEnterKey,
  isSafeEscapeKey,
  resolveNextConceptId,
} from '@/lib/tutorStudio';
import { cn, getLocalTimezone } from '@/lib/utils';
import { isConceptValidForCourse, resolveTutorCompletionOutcome, shouldPreserveTutorDraft } from '@/lib/v5Helpers';
import { useStore, useWorkspace } from '@/lib/workspaceStore';
import type {
  CoachMode, ConceptDetail, ConceptSummary, IngestStats, Lang, LensMeta, MasteryLevel,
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
  initialMedia?: MediaItem | null;
  onInitialMediaConsumed?: () => void;
  initialImagePrompt?: boolean;
  onSelectConcept: (id: number) => void;
  onRefreshOutline: (idMap?: OutlineMap) => Promise<void>;
  onDataChanged?: () => void;
  onIntakeSaved?: (intake: StudyIntake) => void;
  onLiveActivityChange?: (active: boolean) => void;
  onStartPracticeForConcept: (conceptId: number) => void;
  onJumpToFsrs: () => void;
  onOpenGraph?: () => void;
  onOpenLanPairing?: () => void;
  onOpenAudioBrief?: (opts?: { conceptId?: number | null }) => void;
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
  settings: TeacherSettings | SettingsConfig | null;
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
  selectedConceptId,
  pendingSessionId = null,
  onPendingSessionConsumed,
  initialMedia = null,
  onInitialMediaConsumed,
  initialImagePrompt = false,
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
  const [localForceRecompute, setLocalForceRecompute] = useState(false);
  const [publication, setPublication] = useState<{ course: string; undo?: number | null; retry?: OutlineMap }>();
  const [restoring, setRestoring] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  );
  const [lineageOpen, setLineageOpen] = useState(false);

  const [evergreenBusy, setEvergreenBusy] = useState(false);
  const [tree, setTree] = useState<TreeResponse | null>(null);
  const [detail, setDetail] = useState<ConceptDetail | null>(null);
  const [tutor, setTutor] = useState<TutorResponse | TeacherState | null>(null);
  const [thread, setThread] = useState<TutorThread | null>(null);
  const [progression, setProgression] = useState<Progression | null>(null);
  const [resumeIssue, setResumeIssue] = useState<{ conceptId: number | null } | null>(null);
  const [resolvedScopeId, setResolvedScopeId] = useState(scopeId);
  const [pendingSelection, setPendingSelection] = useState<TeacherSelection | null>(null);

  const [loadingTutor, setLoadingTutor] = useState(() =>
    Boolean(course && selectedConceptId !== null && (pendingSessionId || isConceptValidForCourse(course, selectedConceptId, outline))),
  );
  const [submitting, setSubmitting] = useState(false);
  const [replyTextDraft, setReplyText] = useDraft('');
  const zh = lang === 'zh';
  const epoch = useRef(0);
  const writing = useRef(false);
  const replyRef = useRef<HTMLTextAreaElement>(null);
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

  // Source split / overlay layout + verified versioned reference (#42)
  const [outlineMobileOpen, setOutlineMobileOpen] = useState(false);
  const { sourceMode, sourceHost, showSource, closeSource } = useSourceLayout();
  const [activePageId, setActivePageId] = useState<number | null>(null);
  const [sourceQuote, setSourceQuote] = useState('');
  const [highlightCite, setHighlightCite] = useState<string | null>(null);
  const [activeReference, setActiveReference] = useState<SourceReference | null>(null);

  // Concept edit modal & sub-drawers
  const [editMounted, setEditMounted] = useState(false);
  const [editingConcept, setEditingConcept] = useState<ConceptSummary | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteStore, setNoteDraft] = useDraft('');
  const [savingNote, setSavingNote] = useState(false);
  const lessonBusy = useStore(ui.liveActivity);
  const scope = useIndexPreview(course, reoutlineConfirm === 'ai', dataVersion,
    loadingTutor || submitting || lessonBusy || restoring || savingNote || evergreenBusy);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archivedConcepts, setArchivedConcepts] = useState<ConceptSummary[]>([]);

  const teacher = useTeacher();
  const reasoningEnabled = teacher.configured;
  const visionEnabled = canReadScans(settings);
  const effectiveScopeId = resolvedScopeId || scopeId || '';

  useEffect(() => {
    if (scopeId) setResolvedScopeId(scopeId);
  }, [scopeId]);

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
      const receive = (nextTree: TreeResponse) => {
        if (version === treeVersion.current) setTree(nextTree);
      };
      receive(await apiPost<TreeResponse>('tree', { course }, receive, signal));
    } catch {
      if (version === treeVersion.current) setTree(null);
    }
  }, [course]);

  useEffect(() => {
    void loadTree();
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
      if (isSafeEscapeKey(event) && !hasOverlay()) {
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
    if (tutor?.session.status !== 'completed') {
      replyRef.current?.focus({ preventScroll: true });
    }
  }, [tutor, submitting, loadingTutor, hasOverlay]);

  const applyTutorResponse = useCallback(
    (res: TutorResponse | TeacherState) => {
      if (res.error) {
        toast.error(res.error);
        return;
      }
      if (res.warning && !res.live) {
        toast.warning(res.warning);
      }
      const turns = dedupeTurns(res.turns ?? []);
      for (const t of turns) {
        if (t.content) registerLittleSourceText('tutor', t.id, t.content);
      }
      if (typeof res.due_count === 'number') {
        onDueCountChange(res.due_count);
      }
      const teacherRes = res as Partial<TeacherState>;
      if (teacherRes.scope_id) setResolvedScopeId(teacherRes.scope_id);
      if (teacherRes.progression) setProgression(teacherRes.progression);
      setTutor({ ...res, turns });
      const session = res.session;
      if (session?.id) {
        try {
          sessionStorage.setItem(`cc_tutor_sid_${course}_${session.concept_id}`, String(session.id));
        } catch { /* ignore */ }
      }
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
      setViewportWidth(window.innerWidth);
      if (mq.matches) setOutlineMobileOpen(false);
    };
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  const valid = isConceptValidForCourse(course, selectedConceptId, outline);
  useEffect(() => {
    const token = ++epoch.current;
    const stale = () => epoch.current !== token;
    const key = (id: number | null) => JSON.stringify([scopeId, course, id]);
    if (!pendingSessionId && loadedConceptKeyRef.current === key(selectedConceptId) && (valid || !outline)) return;
    loadedConceptKeyRef.current = null;
    setResumeIssue(null);
    setProgression(null);
    setPendingSelection(null);
    setNoteOpen(false);
    if (!course || (!pendingSessionId && !valid)) {
      setLoadingTutor(false);
      setDetail(null);
      setTutor(null);
      setThread(null);
      setVariantSubmitError(null);
      return;
    }
    writing.current = false;
    refocus.current = false;
    setSubmitting(false);
    setUploadingPhoto(false);
    setTutor(null);
    setThread(null);
    setDetail(null);
    closeSource();
    setActivePageId(null);
    setActiveReference(null);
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
    const controller = new AbortController();
    const { signal } = controller;

    (async () => {
      try {
        const stateData = pendingSessionId
          ? await apiPost<TutorResponse | { stale_lesson: true; concept_id: number }>(
              'tutor_state', { course, session_id: pendingSessionId, scope_id: scopeId || undefined, allow_stale: true },
              undefined, signal,
            )
          : await studyApi.teacherState(course, selectedConceptId!, signal, scopeId);
        if (stale()) return;
        if ('stale_lesson' in stateData) {
          loadedConceptKeyRef.current = key(stateData.concept_id);
          setResumeIssue({ conceptId: stateData.concept_id });
          onSelectConcept(stateData.concept_id);
          return;
        }
        if ('read_only' in stateData) {
          const detail = await apiPost<ConceptDetail>('concept', {
            course, id: selectedConceptId, metadata_only: true,
          }, undefined, signal);
          if (stale()) return;
          setDetail(detail);
          setNoteDraft(detail.note ?? '');
          setActivePageId(detail.pages[0]?.id ?? null);
          return;
        }
        const id = stateData.session.concept_id;
        loadedConceptKeyRef.current = key(id);
        applyTutorResponse(stateData);
        if (id !== selectedConceptId) onSelectConcept(id);
      } catch (error) {
        if (stale()) return;
        if (pendingSessionId) {
          loadedConceptKeyRef.current = key(selectedConceptId);
          setResumeIssue({ conceptId: null });
        }
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        if (!stale()) {
          setLoadingTutor(false);
          if (pendingSessionId) onPendingSessionConsumed?.();
        }
      }
    })();
    return () => { epoch.current++; controller.abort(); };
  }, [course, scopeId, selectedConceptId, pendingSessionId, valid, reload, closeSource]);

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
    type: 'tutor',
    course,
    scopeId: effectiveScopeId,
    clock: solveClock,
    store: replyTextDraft,
    attempt: !tutor
      ? undefined
      : tutor.session.status === 'active'
        ? tutor.live
          ? [tutor.session.id, tutor.session.current_step, tutor.live.check.check_id, tutor.live.phase,
              tutor.turns.reduce((id, turn) => turn.meta.phase === 'answer' ? turn.id : id, 0)].join('/')
          : [tutor.session.id, tutor.session.current_step, problemPhase,
              tutor.turns.reduce((id, turn) => turn.role === 'user' ? turn.id : id, 0)].join('/')
        : null,
  });

  const variantOpen = isProblemFirst && problemPhase === 'variant';
  const assistanceRequired = gate.waiting || variantOpen;
  const readingOnly = !tutor && !!detail && detail.concept.id === selectedConceptId;
  const lessonId = tutor?.session.id;
  // The current lesson already has its own turns and authoritative progression.
  // Older discussions and source metadata can arrive after it is interactive.
  useEffect(() => {
    if (pendingSessionId || selectedConceptId === null || (!lessonId && !readingOnly) ||
        (lessonId && tutor?.session.concept_id !== selectedConceptId)) return;
    const controller = new AbortController();
    const { signal } = controller;
    const id = selectedConceptId;
    if (lessonId) {
      void apiPost<ConceptDetail>('concept', { course, id, metadata_only: true }, undefined, signal)
        .then(result => {
          if (signal.aborted) return;
          setDetail(result);
          setNoteDraft(result.note ?? '');
          setActivePageId(page => page ?? result.pages[0]?.id ?? null);
        }).catch(error => { if (!signal.aborted) toast.error(String(error)); });
    }
    void studyApi.thread(course, id, signal, lessonId).then(result => {
      if (signal.aborted || (scopeId && result.scope_id !== scopeId)) return;
      setThread(result);
      if (result.scope_id) setResolvedScopeId(result.scope_id);
      setProgression(current => current ?? result.progression);
    }).catch(() => {
      if (!signal.aborted && !tutor?.live) {
        void studyApi.outlineOrder(course, id).then(result => {
          if (!signal.aborted) setProgression(result);
        }).catch(() => {});
      }
    });
    return () => controller.abort();
  }, [course, scopeId, pendingSessionId, selectedConceptId, lessonId, readingOnly, setNoteDraft]);
  const sourceAvailable = !loadingTutor && (readingOnly || (!!tutor && (!assistanceRequired || sourceSessionId === tutor.session.id)));
  const spatial = computeWorkspaceState({
    checking: checkingState,
    sourceOpen: sourceAvailable && sourceMode !== null,
    outlinePreferred: treePaneOpen,
    zenMode,
    viewportWidth,
  });
  // Keep the live reader and its drafts mounted across zoom, resize and rotation.
  const sourceVisible = sourceAvailable && sourceMode === 'sidebar';
  const showOutlineRail = spatial.showOutline || (checkingState && outlineInCheck && !zenMode && viewportWidth >= 1024);

  useEffect(() => {
    if (checkingState) {
      closeSource();
      setOutlineInCheck(false);
    }
  }, [checkingState, closeSource]);

  // Esc exits focus mode only when no modal/overlay/IME is active (#51)
  useEffect(() => {
    if (!zenMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isSafeEscapeKey(event)) return;
      if (hasOverlay() || menuOpen || reoutlineConfirm) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      ui.zenMode.set(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [zenMode, hasOverlay, menuOpen, reoutlineConfirm, ui]);

  const handleOpenCitation = async (pageId: number, cite?: string, quote = '', ref?: SourceReference) => {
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
    setActiveReference(ref ?? null);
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
      setVariantSubmitError(null);
      const prevDetours = tutor.detours?.length ?? 0;
      const nextDetours = result.detours?.length ?? 0;
      if (nextDetours > prevDetours) playSound('snap');
      else if (nextDetours < prevDetours) playSound('crystal');
      else if (result.grading && typeof result.grading.score === 'number') {
        playSound(result.grading.score >= 100 ? 'checkPass' : 'checkMiss');
      } else {
        const lastTurn = result.turns?.[result.turns.length - 1];
        if (lastTurn?.kind === 'feynman_eval') playSound(lastTurn.meta?.passed ? 'checkPass' : 'checkMiss');
        else playSound('pebble');
      }
      applyTutorResponse(result);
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
    const hasPhoto = Boolean(!forceTextOnly && isProblemFirst && problemPhase === 'variant' && variantPhoto);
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
    if (selectedPrereqId !== '' && !inDetour) extra.prerequisite_id = selectedPrereqId;
    if (hasPhoto && variantPhoto) extra.media_id = variantPhoto.id;
    if ((tutor.session.current_step === 2 || (gate.waiting && problemPhase === 'solve')) && !inDetour) {
      extra.duration_ms = solveClock.milliseconds();
      if (sourceSessionId === tutor.session.id) extra.used_hint = true;
      if (confidence !== '') extra.confidence = confidence;
      if (step2Mastery !== null) extra.mastery_level = step2Mastery;
      if (step2Tag) extra.mistake_tag = step2Tag;
    }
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

  const handleHint = () => runTutorWrite('tutor_hint', {});
  const handleReveal = () => runTutorWrite('tutor_reveal', {});
  const handleNextStep = () => runTutorWrite('tutor_next', {}, { useAsyncIfOnline: true });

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
    const ok = await runTutorWrite('tutor_followup', extra, { useAsyncIfOnline: true });
    if (ok) setFollowupText('');
  };

  const reloadPublication = async (map: OutlineMap, undo?: number | null) => {
    try {
      await onRefreshOutline(map);
      setPublication({ course, undo });
      loadedConceptKeyRef.current = null;
      setReload(n => n + 1);
      return true;
    } catch {
      setPublication({ course, undo, retry: map });
      toast.warning(zh ? '分章已发布，但读取失败。已保留原目录，请重试刷新。' : 'Published, but refresh failed. The previous outline is still shown.');
      return false;
    }
  };

  const undoPublication = async (id: number) => {
    setRestoring(true);
    try {
      const restored = await apiPost<{ id_map?: OutlineMap }>('outline_undo', { course, undo_id: id });
      if (await reloadPublication(restored.id_map ?? {})) toast.success(zh ? '已还原分章前的目录' : 'Previous outline restored');
    } catch (error) { toast.error(String(error)); }
    finally { setRestoring(false); }
  };

  // Use the same receipt for the displayed scope and the submitted job.
  const handleMergeOutline = async () => {
    if (!scope.params || !teacher.request('indexing')) return;
    await onRunIndexJob(
      'index',
      scope.params,
      scope.preview?.scope === 'incremental'
        ? (zh ? '正在将新增资料合并到已有目录…' : 'Merging new materials into the outline…')
        : (zh ? '正在整理全课章节…' : 'Organizing the entire course…'),
      async (res) => {
        if (res.error) {
          toast.error(res.error);
          return;
        }
        if (!res.index || res.index.published === false) {
          toast.warning(res.warning || res.index?.warning || (zh ? '本次未发布新目录' : 'No new outline was published'));
          return;
        }
        if (!await reloadPublication(res.index?.id_map ?? {}, res.index?.undo_id)) return;
        if (res.warning || res.index?.warning) toast.warning(res.warning || res.index?.warning);
        const reused = res.index?.reused_batches ?? 0;
        const pending = res.index?.pending_ids?.length ?? 0;
        toast.success(zh ? `分章完成 · 复用 ${reused} 批 · ${pending} 个考点待核验` : `Published · ${reused} batches reused · ${pending} topics need review`);
      },
    );
  };

  // #25: Local re-index cleanly separates incremental "补齐新页" vs explicit full recompute (`force_recompute: true`)
  const handleReindexLocal = async (forceRecompute: boolean) => {
    await onRunIndexJob(
      'index',
      { course, offline: true, recognize_scans: false, index_mode: 'auto', force_recompute: forceRecompute },
      forceRecompute
        ? (zh ? `完整重算全课章节 · ${course}` : `Full local recompute · ${course}`)
        : (zh ? `补齐新页分章 · ${course}` : `Index new pages · ${course}`),
      async (res) => {
        if (res?.error) {
          toast.error(res.error);
          return;
        }
        if (!res.index || res.index.published === false) {
          toast.warning(res.warning || res.index?.warning || (zh ? '本次未发布新目录' : 'No new outline was published'));
          return;
        }
        if (!await reloadPublication(res.index.id_map ?? {}, res.index.undo_id)) return;
        playSound('crystal');
        toast.success(
          zh
            ? `${forceRecompute ? '完整重算' : '补齐新页'}完成 · ${res.index?.concepts ?? 0} 个考点（手调节点已锁定保留）`
            : `${forceRecompute ? 'Recomputed' : 'Updated'} ${res.index?.concepts ?? 0} concepts`,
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
      toast.success(zh ? '笔记已保存至本地' : 'Note saved locally');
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
  const isCompleted = tutor?.session.status === 'completed';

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
  const fallbackOrderedIds = useMemo(() => ordered.map(c => c.id), [ordered]);

  // #26: Strictly honor flat `studyApi.outlineOrder` progression — A/C/B advances A->C, stops cleanly on complete=true!
  const { nextId: flatNextId, complete: sequenceComplete } = useMemo(
    () => resolveNextConceptId(progression, selectedConceptId, fallbackOrderedIds),
    [progression, selectedConceptId, fallbackOrderedIds],
  );
  const nextTopic = flatNextId !== null ? conceptMap.get(flatNextId) : undefined;

  const selectedConceptSummary = selectedConceptId !== null ? conceptMap.get(selectedConceptId) : undefined;
  const localQuestionCount = detail && detail.concept.id === selectedConceptId
    ? (selectedConceptSummary?.question_count ?? detail.questions?.length ?? 0)
    : (selectedConceptSummary?.question_count ?? 0);
  const selectedIdx = ordered.findIndex(c => c.id === selectedConceptId);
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
      const result = await ui.study.setEvergreen(course, { concept_id: selectedConceptId }, !evergreen);
      if (token !== epoch.current) return;
      toast.success(evergreenSummary(result, lang));
      setDetail(d => d ? { ...d, concept: { ...d.concept, evergreen: !evergreen } } : d);
      playSound('snap');
      onDataChanged?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setEvergreenBusy(false);
    }
  };

  const openAudioBriefForTopic = useCallback(() => {
    onOpenAudioBrief?.({ conceptId: selectedConceptId });
  }, [onOpenAudioBrief, selectedConceptId]);

  const chooseOutlineTopic = useCallback((id: number) => {
    if (pendingSessionId) onPendingSessionConsumed?.();
    if (resumeIssue && id === selectedConceptId) {
      loadedConceptKeyRef.current = null;
      setReload(n => n + 1);
    }
    onSelectConcept(id);
    setOutlineMobileOpen(false);
  }, [onSelectConcept, pendingSessionId, onPendingSessionConsumed, resumeIssue, selectedConceptId]);

  const editOutlineTopic = useCallback((summary: ConceptSummary) => {
    // Keep the narrow outline mounted under the editor for keyboard return.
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
      progression={progression}
      scopeId={effectiveScopeId}
      onOrderChanged={(next) => {
        setProgression(next);
        void onRefreshOutline();
      }}
      selected={selectedConceptId}
      onChoose={chooseOutlineTopic}
      onEdit={editOutlineTopic}
      onClose={onClose}
      onIndex={() => { setOutlineMobileOpen(false); setLocalForceRecompute(false); setReoutlineConfirm('local'); }}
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

  // Return from legacy non-live session back to unified single-thread studio
  const returnToUnifiedThread = () => {
    loadedConceptKeyRef.current = null;
    setReload(n => n + 1);
  };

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
              {tutor && !tutor.live && (
                <button
                  type="button"
                  className="study-secondary study-back-board-btn"
                  data-testid="tutor-back-to-board"
                  disabled={loadingTutor || submitting}
                  onClick={returnToUnifiedThread}
                >
                  <ArrowLeft size={15} />
                  <span>{zh ? '回到「问老师」主线' : 'Back to studio thread'}</span>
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
                  aria-label={zh ? '更多操作' : 'More actions'}
                  disabled={loadingTutor || submitting || uploadingPhoto}
                  className="study-icon"
                  onClick={() => setMenuOpen(v => !v)}
                >
                  <MoreHorizontal size={19} />
                </button>
                {/* #65/#66: Clean utility menu — NO competing mode toggles (板书/做题台/严师/速览全卡)! */}
                {menuOpen && (
                  <div className="study-menu">
                    {onOpenAudioBrief && (
                      <button
                        type="button"
                        data-testid="tutor-menu-audio-brief"
                        onClick={() => { setMenuOpen(false); openAudioBriefForTopic(); }}
                      >
                        <Headphones size={16} />{zh ? '听本课音频简报' : 'Listen to audio brief'}
                      </button>
                    )}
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
                        <button type="button" disabled={!detail} onClick={() => { setMenuOpen(false); setNoteOpen(true); }}>
                          <Edit3 size={16} />{zh ? '本地笔记' : 'Local note'}
                        </button>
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

          {/* Ultra-light contextual knowledge line: 先修 · 当前考点 · 后续 */}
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
                {!currentConceptPrereqs.length && !currentConceptDependents.length ? (
                  <span>{zh ? '查看知识图谱' : 'Knowledge map'}</span>
                ) : (
                  <>
                    <span>{zh ? `先修考点 · ${currentConceptPrereqs.length}` : `Prereqs · ${currentConceptPrereqs.length}`}</span>
                    <span aria-hidden>·</span>
                    <strong>{detail?.concept.title || conceptMap.get(selectedConceptId)?.title}</strong>
                    <span aria-hidden>·</span>
                    <span>{zh ? `后续考点 · ${currentConceptDependents.length}` : `Next · ${currentConceptDependents.length}`}</span>
                  </>
                )}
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

          {publication?.course === course && (publication.undo || publication.retry) && (
            <div className="study-row">
              {publication.retry && (
                <button type="button" className="study-secondary" onClick={() => void reloadPublication(publication.retry!, publication.undo)}>
                  {zh ? '重新读取已发布目录' : 'Reload published outline'}
                </button>
              )}
              {!!publication.undo && (
                <button type="button" className="study-quiet" disabled={restoring} onClick={() => void undoPublication(publication.undo!)}>
                  {zh ? '撤销本次分章' : 'Undo re-index'}
                </button>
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

          <div className="nw-sheet study-sheet">
            {!loadingTutor && !checkingState && selectedConceptId && detail && (
              <LegalFreshness
                key={`law:${selectedConceptId}`}
                course={course}
                lang={lang}
                conceptId={selectedConceptId}
                onChange={() => { loadedConceptKeyRef.current = null; setReload(n => n + 1); }}
              />
            )}
            {!loadingTutor && !checkingState && selectedConceptId && detail?.has_more && (
              <CatalogWindow
                key={`catalog:${selectedConceptId}`}
                course={course}
                conceptId={selectedConceptId}
                lang={lang}
                onOpen={handleOpenCitation}
              />
            )}

            {loadingTutor ? (
              <div className="study-loading" role="status">
                <Loader2 size={18} className="animate-spin" />{zh ? '正在读取学习进度…' : 'Loading lesson…'}
              </div>
            ) : resumeIssue ? (
              <div className="study-stack" role="status" data-testid="stale-lesson">
                {resumeIssue.conceptId === null
                  ? (zh ? '无法恢复上次课堂，请从目录选择考点。' : 'Could not resume this lesson. Choose a topic from the outline.')
                  : <>
                    <p>{zh ? '学习设置或资料已更新。上次课堂记录已保留。' : 'Lesson settings or materials changed. Your previous discussion is preserved.'}</p>
                    <button type="button" className="study-primary" onClick={returnToUnifiedThread} data-testid="reopen-lesson">
                      {zh ? '按当前资料重新打开本节' : 'Reopen this topic with current materials'}
                    </button>
                  </>}
              </div>
            ) : readingOnly ? (
              <article className="study-stack" data-testid="lesson-reading">
                <header>
                  <h2 className="study-prompt">{zh ? '先读原始资料' : 'Read the original material'}</h2>
                  <p className="study-caption">{zh
                    ? '这部分还没有足够的正文来讲解。你可以查看原页或在课程中核对扫描页。'
                    : 'There is too little text for a lesson. Open a source page or review scans in Course.'}</p>
                </header>
                {pagesForMd.map(page => (
                  <section className="study-reading-page" key={page.id}>
                    {page.body.trim() && <p>{page.body}</p>}
                    <button
                      type="button"
                      className="study-secondary"
                      onClick={() => handleOpenCitation(page.id, `(${page.filename} p.${page.num})`)}
                    >
                      <FileText size={15} />{zh ? '查看原页' : 'View source'} · {page.filename} {zh ? `第 ${page.num} 页` : `p.${page.num}`}
                    </button>
                  </section>
                ))}
                {nextTopic && !sequenceComplete && (
                  <div className="study-row">
                    <button type="button" className="study-quiet" onClick={() => onSelectConcept(nextTopic.id)}>
                      {zh ? '下一节' : 'Next topic'} · {nextTopic.title}<ArrowRight size={15} />
                    </button>
                  </div>
                )}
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
                thread={thread}
                progression={progression}
                scopeId={effectiveScopeId}
                pages={pagesForMd}
                lenses={lenses}
                mode={activeCoachMode}
                settings={settings}
                lang={lang}
                draft={replyTextDraft}
                pendingSelection={pendingSelection}
                onClearPendingSelection={() => setPendingSelection(null)}
                initialMedia={initialMedia}
                onInitialMediaConsumed={onInitialMediaConsumed}
                initialImagePrompt={initialImagePrompt}
                onSettings={onOpenSettings}
                onOpenPage={handleOpenCitation}
                onNextTopic={nextTopic && !sequenceComplete ? () => onSelectConcept(nextTopic.id) : undefined}
                onCheckingChange={setCheckingState}
                onLiveActivityChange={onLiveActivityChange}
                onIntakeSaved={onIntakeSaved}
                studyStatus={conceptMap.get(selectedConceptId ?? -1) ?? detail?.concept}
                onOpenLanPairing={onOpenLanPairing}
                onOpenAudioBrief={onOpenAudioBrief ? openAudioBriefForTopic : undefined}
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
            ) : (
              /* Legacy session fallback (when pendingSessionId resumes an old non-live session) */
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
                  scopeId={effectiveScopeId}
                  lang={lang}
                  lenses={lenses}
                  pagesForMd={pagesForMd}
                  handleOpenCitation={handleOpenCitation}
                  onSelectConcept={onSelectConcept}
                  onOpenMemory={onOpenMemory}
                  onQuoteSelection={setPendingSelection}
                  setLightbox={setLightbox}
                />
                {inDetour && topDetour && (
                  <div data-testid="tutor-detour-stack" className="study-detour">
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
                          <span className={cn('rounded-full px-2 py-0.5 font-semibold', i === detours.length - 1 ? 'cc-badge-warn' : 'bg-[var(--card)]/70 text-[var(--ink)]')}>
                            {i + 1}. {d.title}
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
                          className="nw-cite-pill"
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
                      <div className="font-semibold text-[var(--accent)] pt-0.5">{topDetour.question}</div>
                    </div>
                  </div>
                )}
                {!isCompleted || inDetour ? (
                  <div className="study-composer">
                    {!inDetour && currentStep === 4 ? (
                      <div className="study-between">
                        <p className="study-caption">{zh ? '核对完易错点后，试着把这个考点教给别人。' : 'Review the pitfalls, then teach the idea back.'}</p>
                        <button type="button" data-testid="tutor-step4-next" className="study-primary" disabled={submitting} onClick={handleNextStep}>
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
                            {variantSubmitError ? (
                              <div data-testid="tutor-draft-error" className="rounded-xl border border-[var(--danger)]/45 bg-[var(--danger-tint)]/55 p-3 text-xs space-y-2">
                                <div className="flex items-start gap-2 text-[var(--danger)]">
                                  <AlertTriangle className="size-4 shrink-0 mt-0.5" />
                                  <p className="leading-relaxed text-[var(--ink)]">{variantSubmitError.message}</p>
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                  <button type="button" data-testid="tutor-retry-submit-btn" disabled={submitting} onClick={() => void handleSubmitReply()} className="inline-flex items-center gap-1 rounded-lg bg-[var(--solid)] px-2.5 py-1 text-xs font-semibold text-[var(--solid-ink)] cursor-pointer disabled:opacity-50">
                                    <RefreshCw className="size-3" /><span>{zh ? '重试提交' : 'Retry'}</span>
                                  </button>
                                  {variantSubmitError.hasPhoto && replyText.trim() ? (
                                    <button type="button" data-testid="tutor-submit-text-only-btn" disabled={submitting} onClick={() => void handleSubmitReply({ textOnly: true })} className="rounded-lg border border-[var(--accent)]/45 bg-[var(--tint)] px-2.5 py-1 text-xs font-semibold text-[var(--accent)] cursor-pointer disabled:opacity-50">
                                      {zh ? '移除图片，仅交文字' : 'Submit Text Only'}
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
                                  if (isComposerEnterKey(event, true)) {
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
                                      <button type="button" data-testid="tutor-hint-btn" disabled={submitting || uploadingPhoto || (!inDetour && !gate.canHint)} onClick={handleHint} className="study-quiet">
                                        <Lightbulb size={16} />
                                        {inDetour ? zh ? '先修提示' : 'Hint'
                                          : !gate.canHint ? zh ? '已用完提示' : 'Hints used'
                                            : zh ? `提示 ${tutor.session.hint_tier + 1}/2` : `Hint ${tutor.session.hint_tier + 1}/2`}
                                      </button>
                                      {!inDetour && gate.canReveal && (!isProblemFirst || tutor.can_reveal_step) && (
                                        <button type="button" data-testid="tutor-reveal-btn" disabled={submitting} onClick={handleReveal} className="study-quiet">
                                          <Eye size={16} />{gate.waiting && problemPhase !== 'solve' ? zh ? '跳过这一步' : 'Skip step' : zh ? '看解答' : 'Reveal'}
                                        </button>
                                      )}
                                    </>
                                  )}
                                  <button type="button" data-testid="tutor-followup-toggle" aria-expanded={followupOpen} onClick={() => setFollowupOpen(open => !open)} className="study-quiet">
                                    <MessageSquarePlus size={16} />{zh ? '追问' : 'Follow up'}
                                  </button>
                                  {variantOpen && (visionEnabled || variantPhoto) && (
                                    <HandwritingInput course={course} photo={variantPhoto} onPhoto={setVariantPhoto} busy={uploadingPhoto} onBusy={setUploadingPhoto} disabled={submitting} lang={lang} />
                                  )}
                                </div>
                                <button type="button" data-testid="tutor-submit-btn" className="study-primary" disabled={submitting || uploadingPhoto || (!replyText.trim() && !(variantOpen && variantPhoto))} onClick={() => void handleSubmitReply()}>
                                  {submitting ? <Loader2 className="animate-spin" size={16} /> : <Send size={15} />}
                                  {submitting ? zh ? '核对中' : 'Checking' : variantOpen ? zh ? '提交核分' : 'Grade' : zh ? '提交' : 'Submit'}
                                </button>
                              </div>
                            </div>
                          </>
                        )}</DraftSlot>
                        <div className="study-row study-optional">
                          {!inDetour && gate.canSpeedrun && (
                            <button type="button" data-testid="tutor-speedrun-btn" className="study-quiet" disabled={submitting} onClick={() => void runTutorWrite('tutor_next', { tutor_mode: 'speedrun' })}>
                              <Zap size={15} />{zh ? '考前速通（记为看过）' : 'Speedrun (assisted)'}
                            </button>
                          )}
                          {!inDetour && (currentStep === 2 || (gate.waiting && problemPhase === 'solve')) && (
                            <>
                              <select aria-label={zh ? '答对的把握' : 'Confidence'} value={confidence} disabled={submitting} onChange={e => setConfidence(e.target.value === '' ? '' : Number(e.target.value))}>
                                <option value="">{zh ? '答对的把握（可选）' : 'Confidence (optional)'}</option>
                                {[0, 25, 50, 75, 100].map(n => <option key={n} value={n / 100}>{n}%</option>)}
                              </select>
                              {!gate.waiting && (
                                <select aria-label={zh ? '自评掌握度' : 'Mastery'} value={step2Mastery ?? ''} disabled={submitting} onChange={e => setStep2Mastery(e.target.value === '' ? null : Number(e.target.value) as MasteryLevel)}>
                                  <option value="">{zh ? '掌握度（自动）' : 'Mastery (auto)'}</option>
                                  {selfRatings.map(m => <option key={m.level} value={m.level}>{m[lang]}</option>)}
                                </select>
                              )}
                              <select aria-label={zh ? '错因标签' : 'Mistake tag'} value={step2Tag} disabled={submitting} onChange={e => setStep2Tag(e.target.value as MistakeTag | '')}>
                                <option value="">{zh ? '错因（可选）' : 'Mistake (optional)'}</option>
                                {MISTAKE_TAGS.map(t => <option key={t.tag} value={t.tag}>{t[lang]}</option>)}
                              </select>
                            </>
                          )}
                        </div>
                      </>
                    )}
                    {followupOpen && (
                      <div className="study-stack study-followup">
                        <DraftSlot store={followupCompareTargetDraft}>{(followupCompareTarget) => (
                          <LensSelector lenses={lenses} context="tutor_followup" selectedLensId={followupLensId} compareTarget={followupCompareTarget} concepts={outline?.concepts ?? []} onSelect={setFollowupLensId} onCompareTargetChange={setFollowupCompareTarget} lang={lang} />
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
                                if (isComposerEnterKey(e, false)) {
                                  e.preventDefault();
                                  void handleFollowup();
                                }
                              }}
                              placeholder={zh ? '哪一步还不清楚？' : 'What do you need help with?'}
                            />
                            <button type="button" data-testid="tutor-followup-send" disabled={submitting || !followupText.trim()} onClick={() => void handleFollowup()} className="study-secondary">
                              {zh ? '追问' : 'Ask'}
                            </button>
                            <button type="button" className="study-icon" aria-label={zh ? '取消追问' : 'Close follow-up'} onClick={() => setFollowupOpen(false)}>
                              <X size={16} />
                            </button>
                          </div>
                        )}</DraftSlot>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="study-complete study-between" data-testid="tutor-completed-banner" data-passed={passed} role="status">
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
                      <button type="button" className="study-secondary" onClick={returnToUnifiedThread}>
                        {zh ? '回到「问老师」主线' : 'Open unified thread'}
                      </button>
                      {canPractice && selectedConceptId && (localQuestionCount > 0 ? (
                        <button type="button" data-testid="tutor-unlock-practice-btn" className="study-primary" onClick={() => onStartPracticeForConcept(selectedConceptId)}>
                          <span data-testid="tutor-primary-practice">{zh ? `练本节配套题（${localQuestionCount} 道）` : `Practice this topic (${localQuestionCount})`}</span>
                          <ArrowRight size={16} />
                        </button>
                      ) : (
                        <button type="button" className="study-secondary" onClick={nearbyPracticeConcept ? () => onStartPracticeForConcept(nearbyPracticeConcept.id) : onJumpToFsrs}>
                          <span>{nearbyPracticeConcept ? (zh ? `本节 0 题 · 练邻近考点（${nearbyPracticeConcept.question_count} 道）` : `0 local · try nearby (${nearbyPracticeConcept.question_count})`) : (zh ? '本节 0 题 · 去课程复习' : '0 local · go to Review')}</span>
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
                      <div className="study-row">
                        {pagesForMd.map(page => (
                          <button type="button" key={page.id} className="study-secondary" onClick={() => handleOpenCitation(page.id, `(${page.filename} p.${page.num})`)}>
                            <FileText size={15} />{page.filename} {zh ? `第 ${page.num} 页` : `p.${page.num}`}
                          </button>
                        ))}
                      </div>
                      {tutor.evidence_hops?.length ? (
                        <EvidenceHopsBar hops={tutor.evidence_hops} onOpenPage={handleOpenCitation} lang={lang} />
                      ) : null}
                      <TraceCapsule trace={tutor.trace} onOpenPage={handleOpenCitation} onJumpToConcept={onSelectConcept} onOpenMemory={onOpenMemory} onOpenMedia={(mid) => setLightbox({ src: getMediaUrl(course, mid), alt: 'Media' })} lang={lang} />
                    </div>
                  </details>
                  {(!!tutor.blocks?.length || (!inDetour && currentStep >= 2 && selectedConceptId != null)) && (
                    <details className="study-details" key={`resources-${tutor.session.id}`}>
                      <summary><ChevronDown size={15} />{zh ? '图解与拓展' : 'Diagrams and extras'}</summary>
                      <div className="study-stack">
                        {(tutor.blocks ?? []).map((blk, bi) => (
                          <TeachingBlockView key={`${blk.type}-${bi}`} block={blk} pages={pagesForMd} onOpenPage={handleOpenCitation} onSelectConcept={onSelectConcept} lang={lang} />
                        ))}
                        {!inDetour && currentStep >= 2 && selectedConceptId !== null && (
                          <div className="rounded-2xl border border-[var(--line)]/80 bg-[var(--paper)]/55 p-3">
                            <TutorVisualBar course={course} sessionId={tutor.session.id} currentConceptId={selectedConceptId} allConcepts={outline?.concepts ?? []} pages={pagesForMd} onOpenPage={handleOpenCitation} onSelectConcept={onSelectConcept} lang={lang} />
                          </div>
                        )}
                      </div>
                    </details>
                  )}
                </footer>
              </div>
            )}
          </div>

          {selectedConceptId && !loadingTutor && (
            <div className="study-lesson-links-wrap">
              {canPractice && !inDetour && !isCompleted && (
                localQuestionCount > 0 ? (
                  <div className="study-row study-lesson-links">
                    <button type="button" className="study-quiet" data-testid="tutor-primary-practice" onClick={() => onStartPracticeForConcept(selectedConceptId)}>
                      {zh ? `练本节配套题（${localQuestionCount} 道）` : `Practice this topic (${localQuestionCount})`}<ArrowRight size={15} />
                    </button>
                  </div>
                ) : (
                  <div className="study-empty-coverage" data-testid="practice-empty-coverage" role="region" aria-label={zh ? '配套练习覆盖提示' : 'Practice coverage'}>
                    <span className="study-caption">{zh ? '本节本地题库暂无配套题（0 道）' : 'No local practice questions for this topic (0)'}</span>
                    <div className="study-row">
                      {nearbyPracticeConcept && (
                        <button type="button" className="study-secondary" data-testid="practice-nearby-btn" onClick={() => onStartPracticeForConcept(nearbyPracticeConcept.id)}>
                          {zh ? `练邻近考点「${nearbyPracticeConcept.title}」（${nearbyPracticeConcept.question_count} 道）` : `Practice nearby: ${nearbyPracticeConcept.title} (${nearbyPracticeConcept.question_count})`}
                        </button>
                      )}
                      <button type="button" className="study-quiet" data-testid="practice-go-review-btn" onClick={onJumpToFsrs}>
                        {zh ? '前往课程复习队列' : 'Go to Review queue'}<ArrowRight size={14} />
                      </button>
                    </div>
                  </div>
                )
              )}
            </div>
          )}
        </section>

        {/* Split Source Pane with versioned citation & direct selection-to-composer (#42, #47) */}
        {sourceVisible && (
          <div className="study-source" ref={sourceHost} data-testid="source-split-pane">
            <SourcePane
              course={course}
              pageId={activePageId}
              highlightCite={highlightCite}
              quote={sourceQuote}
              reference={activeReference}
              scopeId={effectiveScopeId}
              onQuoteSelection={setPendingSelection}
              onClose={closeSource}
              onRunAsyncJob={onRunAsyncJob}
              onOpenSettings={onOpenSettings}
              lang={lang}
              className="h-full"
            />
          </div>
        )}

        {editMounted && (
          <Suspense fallback={null}>
            <ConceptEditModal
              open={Boolean(editingConcept)}
              course={course}
              concept={editingConcept}
              allConcepts={outline?.concepts ?? []}
              onClose={() => setEditingConcept(null)}
              onSaved={async () => {
                await onRefreshOutline();
                await loadTree();
                if (selectedConceptId !== null) {
                  try {
                    const updated = await apiPost<ConceptDetail>('concept', { course, id: selectedConceptId, metadata_only: true });
                    setDetail(updated);
                  } catch { /* ignore */ }
                }
                onDataChanged?.();
              }}
              lang={lang}
            />
          </Suspense>
        )}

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

        <VaulDrawerShell
          open={sourceMode === 'drawer' && sourceAvailable}
          onClose={closeSource}
          overlayId="tutor-mobile-source"
          side="bottom"
          panelClassName="p-2"
        >
          <SourcePane
            course={course}
            pageId={activePageId}
            highlightCite={highlightCite}
            quote={sourceQuote}
            reference={activeReference}
            scopeId={effectiveScopeId}
            onQuoteSelection={setPendingSelection}
            onClose={closeSource}
            onRunAsyncJob={onRunAsyncJob}
            onOpenSettings={onOpenSettings}
            lang={lang}
            mode="drawer"
          />
        </VaulDrawerShell>

        {/* Re-Outline Confirmation separating incremental "补齐新页" vs full recompute `force_recompute: true` (#25) */}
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
                  ? (zh ? 'AI 整理课程目录' : 'Organize outline with AI')
                  : (localForceRecompute
                      ? (zh ? '完整重算全课章节（本机）' : 'Full local outline recompute')
                      : (zh ? '补齐新页章节（本机增量）' : 'Index new pages locally'))}
              </h2>
              <button
                type="button"
                aria-label={zh ? '关闭确认窗口' : 'Close confirmation'}
                onClick={() => setReoutlineConfirm(null)}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2 py-2 text-sm text-[var(--ink)] hover:bg-[var(--side)] cursor-pointer"
              >
                <X className="size-4" />{zh ? '关闭' : 'Close'}
              </button>
            </div>

            <div className="study-stack study-reoutline-body">
              {reoutlineConfirm === 'ai' ? (
                <IndexScope scope={scope} zh={zh} />
              ) : (
                <>
                  <div className="nw-subtabs" role="tablist" aria-label={zh ? '本机分章模式' : 'Local re-index scope'}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={!localForceRecompute}
                      data-testid="local-reindex-incremental"
                      onClick={() => setLocalForceRecompute(false)}
                    >
                      {zh ? '补齐新页（增量）' : 'Index new pages'}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={localForceRecompute}
                      data-testid="local-reindex-recompute"
                      onClick={() => setLocalForceRecompute(true)}
                    >
                      {zh ? '完整重算全部页' : 'Full recompute'}
                    </button>
                  </div>
                  <p className="text-sm text-[var(--ink)] leading-relaxed">
                    {localForceRecompute
                      ? (zh
                          ? '将在本机重新扫描并按标题与页码规则重算全部章节（不调用联网 AI，手调锁定的节点保留）。'
                          : 'Recomputes all chapters locally from headings and page structure without AI.')
                      : (zh
                          ? '仅在本机为新增或未分章页面补齐目录，已有稳定章节保持不变，不调用联网 AI。'
                          : 'Indexes only newly added pages locally without touching existing chapters.')}
                  </p>
                </>
              )}

              <div className="study-reoutline-impact">
                <div>
                  <strong>{zh ? '对现有进度的影响' : 'Impact on existing progress'}</strong>
                  <ul className="study-reoutline-list">
                    <li>{zh ? `当前目录：${chapterPreview.length} 个章节、${outline?.concepts.length ?? 0} 个考点` : `Current outline: ${chapterPreview.length} chapters, ${outline?.concepts.length ?? 0} topics`}</li>
                    <li>{zh ? `手动锁定的考点（${lockedConceptCount} 个）会原样保留，不会被覆盖` : `${lockedConceptCount} manually locked topic(s) remain untouched`}</li>
                    <li>{zh ? '发布后如不满意，可点击顶部「撤销本次分章」恢复原目录。' : 'You can undo the publication afterwards to restore your prior outline.'}</li>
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
                <button type="button" className="study-secondary" data-testid="reoutline-cancel-btn" onClick={() => setReoutlineConfirm(null)}>
                  {zh ? '取消' : 'Cancel'}
                </button>
                <button
                  type="button"
                  className="study-primary"
                  data-testid="reoutline-confirm-btn"
                  disabled={reoutlineConfirm === 'ai' && !scope.params}
                  onClick={() => {
                    const kind = reoutlineConfirm;
                    const forceLocal = localForceRecompute;
                    setReoutlineConfirm(null);
                    if (kind === 'ai') void handleMergeOutline();
                    else if (kind === 'local') void handleReindexLocal(forceLocal);
                  }}
                >
                  {reoutlineConfirm === 'ai'
                    ? (scope.preview?.scope === 'full' ? (zh ? '确认整理全课' : 'Confirm entire course') : (zh ? '确认增量合并' : 'Confirm merge'))
                    : (localForceRecompute ? (zh ? '确认本机完整重算' : 'Confirm full local recompute') : (zh ? '确认补齐新页' : 'Confirm local update'))}
                </button>
              </div>
            </div>
          </div>
        </VaulDrawerShell>

        <VaulDrawerShell
          open={noteOpen}
          onClose={() => setNoteOpen(false)}
          overlayId="tutor-note-drawer"
          maxWidthClass="max-w-md"
          panelClassName="p-5"
        >
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-base font-semibold text-[var(--ink)]">
              {zh ? '个人笔记（仅存本地）' : 'Personal Note (Local Only)'}
            </h2>
            <button type="button" aria-label={zh ? '关闭笔记' : 'Close note'} onClick={() => setNoteOpen(false)} className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2 py-2 text-sm text-[var(--ink)] hover:bg-[var(--side)] cursor-pointer">
              <X className="size-4" />{zh ? '关闭' : 'Close'}
            </button>
          </div>
          <DraftSlot store={noteStore}>{(noteDraft) => (
            <textarea
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              rows={12}
              placeholder={zh ? '记录易混点、口诀或复习备注...' : 'Write local study notes...'}
              className="flex-1 rounded-xl border border-[var(--line)] bg-[var(--paper)] p-3 text-sm text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
            />
          )}</DraftSlot>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" onClick={() => setNoteOpen(false)} className="rounded-xl border border-[var(--line)] px-4 py-2 text-xs font-medium text-[var(--mute)] cursor-pointer">
              {zh ? '取消' : 'Cancel'}
            </button>
            <button type="button" disabled={savingNote} onClick={() => void handleSaveNote()} className="rounded-xl bg-[var(--solid)] px-4 py-2 text-xs font-semibold text-[var(--solid-ink)] cursor-pointer disabled:opacity-60">
              {savingNote ? (zh ? '保存中...' : 'Saving...') : zh ? '保存笔记' : 'Save'}
            </button>
          </div>
        </VaulDrawerShell>

        <VaulDrawerShell
          open={archiveOpen}
          onClose={() => setArchiveOpen(false)}
          overlayId="tutor-archive-drawer"
          maxWidthClass="max-w-md"
          panelClassName="p-5"
        >
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-[var(--ink)]">
              {zh ? '归档考点' : 'Archived Concepts'}
            </h2>
            <button type="button" aria-label={zh ? '关闭归档' : 'Close archive'} onClick={() => setArchiveOpen(false)} className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2 py-2 text-sm text-[var(--ink)] hover:bg-[var(--side)] cursor-pointer">
              <X className="size-4" />{zh ? '关闭' : 'Close'}
            </button>
          </div>
          {archivedConcepts.length === 0 ? (
            <p className="py-6 text-center text-xs text-[var(--mute)]">
              {zh ? '暂无已归档的历史考点' : 'No archived concepts yet'}
            </p>
          ) : (
            <div className="flex-1 overflow-y-auto space-y-2">
              {archivedConcepts.map((c) => (
                <div key={c.id} className="rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-xs">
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
