import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ReactNode, type RefObject } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle, ArrowDown, ArrowRight, BookmarkPlus, CheckCircle2,
  ChevronDown, ChevronRight, Clock3, Headphones, ImagePlus, Loader2, MessageCircle,
  MessageSquareQuote, PenLine, Send, ShieldCheck, Slash, SlidersHorizontal, Smartphone, Sparkles, Square, Undo2, X,
} from 'lucide-react';
import {
  apiPost,
  attachJobStream,
  getMediaUrl,
  studyApi,
  uploadMedia,
  type DraftKey,
  type JobHandle,
  type JobStreamCallbacks,
  type Progression,
  type SourceLocator,
  type SourceReference,
  type TeacherResult,
  type TeacherSelection,
  type TeacherSettings,
  type TeacherState,
  type ThreadInput,
  type TutorThread,
} from '@/lib/api';
import { CitationContext, CitationScope } from '@/lib/citationScope';
import { isVerifiedMastery, KNOWLEDGE_TYPE_META, STUDY_STATE_META } from '@/lib/i18n';
import { livePacer, liveTurnGroups, unsavedStream, type LiveIntent } from '@/lib/liveClass';
import { operationId, teacherProgress, traceOperation } from '@/lib/jobLifecycle';
import {
  answerTurn, createStreamScrollState, firstAnswerVisible, isNearBottom, onStreamUserScroll, resumeStreamFollow, SPLIT_MIN_WIDTH, streamFollowDelta,
  type StreamScrollState,
} from '@/lib/streamStability';
import { choiceRows } from '@/lib/studyFlow';
import {
  filterSlashTemplates,
  formatDynamicTodayLabel,
  formatReadableSourceLabel,
  formatSelectionLabel,
  formatTurnTimestamp,
  getSlashTemplates,
  isComposerEnterKey,
  isSafeEscapeKey,
  locateCodepointSpan,
  mergeThreadTimeline,
  patchSolutionSaveState,
  selectionAnchorKey,
  summarizeCollapsibleTurn,
  type SlashTemplate,
  type SolutionSaveMap,
  type TimelineEntry,
} from '@/lib/tutorStudio';
import { useServerDraft, useServerDraftBinding, type SubmittedDraft } from '@/lib/useAttemptDraft';
import { isUnusableVerification, isVerifiedMasteryResult, verificationFeedback } from '@/lib/verificationDraft';
import type {
  CoachMode, ConceptSummary, Lang, LensMeta, MediaItem, PageRecord, SettingsConfig, StudyIntake,
  TutorResponse, VerificationSubmitResult,
} from '@/lib/types';
import { createStore, Slot, useLiveStatus, useStore } from '@/lib/workspaceStore';
import { useTeacher } from '@/lib/teacher';
import { classroomRoute, courseLocalOnly, saveCourseLocalOnly, useCourseLocalOnly } from '@/lib/coursePrivacy';
import { registerLittleSourceText } from '@/lib/littleSource';
import { CheckHelp, CheckNavigation, StudyFeedback, StudyIntakeEditor } from './StudyControls';
import { ComposerRoute, compactRoute, type RouteAction } from './ComposerRoute';
import { ContextManifestStrip } from './ContextManifestStrip';
import { CitationPillGroup, VersionedCitePill } from './VersionedCitePill';
import { ConnectionRecovery } from './preferences/ConnectionRecovery';
import { canReadScans, destination, hasModel } from './preferences/modelPrivacy';
import { PrismImageLightbox } from './ui/PrismPrimitives';
import { StreamMarkdown, StudentText } from './ui/StreamMarkdown';
import { UnverifiedReply } from './ui/UnverifiedReply';
import { isMotionReduced, motionTiming, useMotionTier, useStepMotion } from '@/lib/prismMotion';
import { toast } from './ui/sonner';
import '@/styles/live-class.css';

const Scratchpad = lazy(() => import('./canvas/Scratchpad'));
const pendingLessons = new Map<string, Promise<JobHandle>>();

type LiveSettings = (SettingsConfig & Partial<Pick<TeacherSettings, 'connection' | 'vision_route'>>) | null;

type Props = {
  tutor: TutorResponse | TeacherState;
  thread?: TutorThread | null;
  progression?: Progression | null;
  scopeId?: string;
  pages: PageRecord[];
  lenses?: LensMeta[];
  mode: CoachMode;
  settings: LiveSettings;
  lang: Lang;
  draft: ReturnType<typeof createStore<string>>;
  pendingSelection?: TeacherSelection | null;
  onClearPendingSelection?: () => void;
  initialMedia?: MediaItem | null;
  onInitialMediaConsumed?: () => void;
  initialImagePrompt?: boolean;
  onResult: (result: TutorResponse) => void;
  onOpenPage: (id: number, cite?: string, quote?: string, ref?: SourceReference) => void;
  onNextTopic?: () => void;
  onSettings: () => void;
  onCheckingChange?: (checking: boolean) => void;
  onLiveActivityChange?: (active: boolean) => void;
  onIntakeSaved?: (intake: StudyIntake) => void;
  studyStatus?: Pick<ConceptSummary, 'study_state' | 'in_remediation' | 'verified_mastery' | 'pending_verification'>;
  onOpenLanPairing?: () => void;
  onOpenAudioBrief?: () => void;
  onVerifiedOrSkipped?: () => void;
  /** Topic-level context that belongs in the collapsible lesson strip, e.g. prerequisites. */
  lessonContext?: ReactNode;
};

type QueuedFollowup = SubmittedDraft & {
  operationId: string;
  afterOperationId: string;
  selection?: TeacherSelection;
  parentTurnId?: number;
  handle?: JobHandle;
  controller: AbortController;
  activate: () => void;
};

type FloatingQuote = {
  selection: TeacherSelection;
  parentTurnId?: number;
  top: number;
  left: number;
};

function pageScrollMetrics(streamEnd: HTMLElement | null, dock: HTMLElement | null) {
  const pane = streamEnd?.closest<HTMLElement>('.nw-lesson-scroll');
  const root = pane ?? document.scrollingElement ?? document.documentElement;
  const top = pane?.getBoundingClientRect().top ?? 0;
  return {
    root,
    scrollTop: root.scrollTop,
    scrollHeight: streamEnd ? streamEnd.getBoundingClientRect().bottom - top + root.scrollTop : root.scrollHeight,
    clientHeight: dock ? Math.min(root.clientHeight, dock.getBoundingClientRect().top - top - 12) : root.clientHeight,
  };
}

function isTeacherStateResult(res: TeacherResult | TutorResponse | null | undefined): res is TeacherState {
  return Boolean(res && typeof res === 'object' && 'session' in res && 'live' in res && (res as TutorResponse).live);
}

const HistoryRow = memo(function HistoryRow({
  item, lang, course, effectiveScopeId, pages, hintTier, isCollapsed, saveState,
  onToggle, setLightbox, handleSaveImageCard, openSourceGuarded, openVerifiedCitation, openManifestLocator,
}: {
  item: TimelineEntry;
  lang: Lang;
  course: string;
  effectiveScopeId: string;
  pages: PageRecord[];
  hintTier: number;
  isCollapsed: boolean;
  saveState?: SolutionSaveMap[number];
  onToggle: (key: string) => void;
  setLightbox: (media: { src: string; alt: string }) => void;
  handleSaveImageCard: (id: number) => void;
  openSourceGuarded: Props['onOpenPage'];
  openVerifiedCitation: (source: SourceReference) => void;
  openManifestLocator: (source: SourceLocator) => void;
}) {
  const zh = lang === 'zh';
  const isTeacher = item.role !== 'user';
  const collapsible = isTeacher && (item.meta.collapsible === true || item.kind === 'teach');
  const timestamp = formatTurnTimestamp(item.created_at, lang);
  const solutionId = typeof item.meta.solution_id === 'number' ? item.meta.solution_id : null;
  const mediaId = typeof item.meta.media_id === 'number' ? item.meta.media_id : null;
  const selectionQuote = item.meta.selection;
  const isAssistedTurn = Boolean(item.meta.assisted || item.meta.revealed || (item.meta.hint_count ?? 0) > 0);
  const isIndependentTurn = item.meta.independent === true && !isAssistedTurn;

  const roleLabel = item.role === 'user'
    ? (zh ? '你' : 'You')
    : item.kind === 'hint'
      ? `${zh ? '提示' : 'Hint'}${hintTier ? ` ${hintTier}/2` : ''}`
      : item.kind === 'reveal'
        ? (zh ? '点评与解析' : 'Feedback')
        : item.meta.phase === 'image' || solutionId !== null
          ? (zh ? '识图解题' : 'Image Solution')
          : item.kind === 'teach'
            ? (item.meta.provider && item.meta.provider !== 'offline'
                ? (zh ? 'AI 讲解' : 'AI explanation')
                : (zh ? '本地离线讲义' : 'Offline handout'))
            : (item.meta.provider === 'offline' ? (zh ? '本地参考' : 'Local guidance') : (zh ? '老师解答' : 'Teacher'));

  return (
    <article
      className={`nw-turn${item.kind === 'hint' ? ' nw-coach-note' : ''}`}
      data-role={item.role === 'user' ? 'student' : 'teacher'}
      data-kind={item.kind}
      data-collapsed={isCollapsed ? 'true' : undefined}
      data-little-source="tutor"
      data-little-id={item.source === 'tutor_turns' ? item.source_id : undefined}
      data-turn-id={item.source === 'tutor_turns' ? item.source_id : undefined}
      data-testid={`studio-turn-${item.kind}`}
    >
      <header className="nw-turn-head">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <strong className="text-[var(--ink)] font-semibold">{roleLabel}</strong>
          {item.legacy && (
            <span className="nw-evidence-badge" data-kind="unverified">
              {zh ? '旧对话记录' : 'Legacy history'}
            </span>
          )}
          {item.meta.plan && (
            <span className="nw-evidence-badge" data-kind="practice">
              {zh ? '学习计划' : 'Study plan'}
            </span>
          )}
          {item.kind === 'student_reply' && item.meta.phase === 'answer' && (
            <span className="nw-evidence-badge" data-kind={isAssistedTurn ? 'assisted' : isIndependentTurn ? 'independent' : 'practice'}>
              {isAssistedTurn
                ? (zh ? '借助提示/解答' : 'Assisted')
                : isIndependentTurn
                  ? (zh ? '独立作答' : 'Independent')
                  : (zh ? '随堂练习' : 'Practice')}
            </span>
          )}
          {timestamp && <span className="nw-turn-timestamp">{timestamp}</span>}
        </div>
        {collapsible && (
          <button
            type="button"
            className="nw-turn-fold"
            data-testid={`turn-fold-${item.source_id}`}
            aria-expanded={!isCollapsed}
            onClick={() => onToggle(item.renderKey)}
          >
            <ChevronRight className="nw-disclosure" size={13} />
            <span>{isCollapsed ? (zh ? '展开全文' : 'Expand') : (zh ? '折叠为摘要' : 'Summary')}</span>
          </button>
        )}
      </header>

      {selectionQuote && (
        <blockquote className="rounded-lg border-l-2 border-[var(--accent)] bg-[var(--tint)]/45 px-2.5 py-1.5 text-xs text-[var(--mute)]">
          <span className="font-semibold text-[var(--accent)] mr-1.5">
            {formatSelectionLabel(selectionQuote, lang)}:
          </span>
          <span>“{selectionQuote.quote}”</span>
        </blockquote>
      )}

      {mediaId !== null && (
        <button
          type="button"
          className="w-fit overflow-hidden rounded-xl border border-[var(--line)] bg-black/[0.03] cursor-zoom-in"
          onClick={() => setLightbox({ src: getMediaUrl(course, mediaId), alt: zh ? '题目图片' : 'Attached image' })}
        >
          <img
            src={getMediaUrl(course, mediaId)}
            alt={zh ? '题目图片' : 'Attached image'}
            loading="lazy"
            decoding="async"
            className="max-h-56 w-auto object-contain"
          />
        </button>
      )}

      <div className="nw-turn-body study-prose">
        {isCollapsed ? (
          <p className="text-sm text-[var(--mute)] leading-relaxed m-0">
            {summarizeCollapsibleTurn(item.content)}
          </p>
        ) : item.role === 'user' ? (
          <StudentText content={item.content} />
        ) : (
          <StreamMarkdown content={item.content} pages={pages} onOpenPage={openSourceGuarded} lang={lang} />
        )}
      </div>

      {/* Deduplicated, file-grouped versioned citations (#42, #88) */}
      {isTeacher && !isCollapsed && item.citations.length > 0 && (
        <CitationPillGroup
          course={course}
          scopeId={effectiveScopeId}
          citations={item.citations}
          lang={lang}
          testId="turn-citations"
          onVerifiedOpen={openVerifiedCitation}
          onLegacyOpen={openSourceGuarded}
          className="pt-1"
        />
      )}

      {isTeacher && !isCollapsed && item.meta.coverage === 'unknown' && (
        <p className="text-xs text-[var(--mute)] m-0">
          {zh ? '本轮背景仅供参考，具体结论请对照讲义原页核验。' : 'Background context only — verify conclusions against source pages.'}
        </p>
      )}

      {/* Inline image-solving save-to-card action with per-solution_id isolated state (#14) */}
      {isTeacher && solutionId !== null && (
        <div className="flex flex-wrap items-center gap-2 pt-1" data-testid={`image-solution-save-${solutionId}`}>
          {saveState?.cardId ? (
            <span className="nw-evidence-badge" data-kind="independent">
              <CheckCircle2 size={13} />
              {zh ? '已存为带图复习卡' : 'Saved as review card'}
            </span>
          ) : (
            <button
              type="button"
              className="study-secondary"
              disabled={Boolean(saveState?.busy)}
              data-testid={`save-image-card-${solutionId}`}
              onClick={() => void handleSaveImageCard(solutionId)}
            >
              {saveState?.busy ? <Loader2 size={14} className="animate-spin" /> : <BookmarkPlus size={14} />}
              <span>{saveState?.busy ? (zh ? '正在制卡…' : 'Saving…') : (zh ? '存为带图复习卡' : 'Save image card')}</span>
            </button>
          )}
          {saveState?.error && (
            <span className="text-xs text-[var(--danger)]" role="alert">{saveState.error}</span>
          )}
        </div>
      )}

      {/* Expandable "本轮参考了什么" (`context_manifest`) strip beside every teacher turn (#88, Phase 2A §9) */}
      {isTeacher && !isCollapsed && (
        <ContextManifestStrip
          manifest={item.context_manifest}
          lang={lang}
          onInspectSource={openManifestLocator}
        />
      )}
    </article>
  );
});

const StreamPreview = memo(function StreamPreview({
  preview, lang, pages, onOpenPage, streamEndRef, onPaint, children,
}: {
  preview: ReturnType<typeof createStore<string>>;
  lang: Lang;
  pages: PageRecord[];
  onOpenPage: Props['onOpenPage'];
  streamEndRef: RefObject<HTMLDivElement | null>;
  onPaint: () => void;
  children?: ReactNode;
}) {
  const content = useStore(preview);
  useEffect(() => { if (content) onPaint(); }, [content, onPaint]);
  if (!children && !content.trim()) return null;
  return (
    <section className="tb-stream study-prose" data-testid="live-stream">
      {children}
      <StreamMarkdown streaming content={content} pages={pages} onOpenPage={onOpenPage} lang={lang} />
      <div ref={streamEndRef} className="h-px" aria-hidden />
    </section>
  );
});

function QuestionInput({
  lang, lenses, binding, queuedFollowup, sentQuestion, questionInputRef,
  quickCheckOpen, busy, streaming, attachedMedia, uploadingImage, jump, queue, chips,
  run, applyTemplate, submitQuestion, handleUploadImage, stopAndAskNow, stop,
}: {
  lang: Lang;
  lenses: LensMeta[];
  binding: ReturnType<typeof useServerDraftBinding>;
  queuedFollowup: QueuedFollowup | null;
  sentQuestion: SubmittedDraft | null;
  questionInputRef: RefObject<HTMLTextAreaElement | null>;
  quickCheckOpen: boolean;
  busy: boolean;
  streaming: boolean;
  attachedMedia: boolean;
  uploadingImage: boolean;
  jump: ReactNode;
  queue: ReactNode;
  chips: ReactNode;
  run: (intent: 'simplify' | 'example' | 'expand') => void;
  applyTemplate: (template: SlashTemplate) => void;
  submitQuestion: (text: string) => void;
  handleUploadImage: (file: File) => void;
  stopAndAskNow: (text: string) => void;
  stop: () => void;
}) {
  const zh = lang === 'zh';
  const askDraft = useSyncExternalStore(binding.subscribe, binding.snapshot, binding.snapshot);
  // Keep the persisted draft for cancellation, but free the composer for the next question.
  const sent = queuedFollowup ?? sentQuestion;
  const composerText = sent?.matches(askDraft) ? '' : askDraft.text;

  const fileInputRef = useRef<HTMLInputElement>(null);

  const slashPopoverRef = useRef<HTMLDivElement>(null);
  const tier = useMotionTier();
  const menuOffset = tier === 'standard' ? 'translateY(5px)' : 'none';
  // Slash command template menu (#66)
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashForceOpen, setSlashForceOpen] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);

  // Slash templates filtered by current input (including all 10 built-in cognitive lenses + custom lenses)
  const allSlashTemplates = useMemo(() => getSlashTemplates(lang, lenses), [lang, lenses]);
  const slashMatches = useMemo(() => {
    if (slashForceOpen && !composerText.trim().startsWith('/')) return allSlashTemplates;
    return filterSlashTemplates(composerText, allSlashTemplates);
  }, [composerText, allSlashTemplates, slashForceOpen]);
  const slashGroups = useMemo(() => {
    const groups: Array<{
      key: 'quick' | 'lens' | 'custom';
      title: string;
      items: Array<{ tpl: SlashTemplate; flatIndex: number }>;
    }> = [];
    const order: Array<{ key: 'quick' | 'lens' | 'custom'; title: string }> = [
      { key: 'quick', title: zh ? '常用快捷' : 'Quick actions' },
      { key: 'lens', title: zh ? '深度透镜' : 'Cognitive lenses' },
      { key: 'custom', title: zh ? '自定义透镜' : 'Custom lenses' },
    ];
    for (const def of order) {
      const items: Array<{ tpl: SlashTemplate; flatIndex: number }> = [];
      slashMatches.forEach((tpl, flatIndex) => {
        if (tpl.group === def.key) items.push({ tpl, flatIndex });
      });
      if (items.length > 0) groups.push({ ...def, items });
    }
    return groups;
  }, [slashMatches, zh]);
  const slashOpen = !slashDismissed && slashMatches.length > 0 && (slashForceOpen || composerText.trimStart().startsWith('/'));

  useEffect(() => {
    if (slashIndex >= slashMatches.length) setSlashIndex(0);
  }, [slashMatches.length, slashIndex]);

  useEffect(() => {
    if (!slashOpen) return;
    const menu = slashPopoverRef.current;
    const activeOption = menu?.querySelector<HTMLElement>('[data-active="true"]');
    if (!menu || !activeOption) return;
    const box = menu.getBoundingClientRect();
    const option = activeOption.getBoundingClientRect();
    if (option.top < box.top) menu.scrollTop -= box.top - option.top;
    else if (option.bottom > box.bottom) menu.scrollTop += option.bottom - box.bottom;
  }, [slashOpen, slashIndex]);

  // Esc closes slash popover cleanly from anywhere (respecting IME composition #51)
  useEffect(() => {
    if (!slashOpen) return;
    function onDocKeyDown(event: KeyboardEvent) {
      if (!isSafeEscapeKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      setSlashForceOpen(false);
      setSlashDismissed(true);
    }
    document.addEventListener('keydown', onDocKeyDown, true);
    return () => document.removeEventListener('keydown', onDocKeyDown, true);
  }, [slashOpen]);

  function applySlashTemplate(tpl: SlashTemplate) {
    setSlashForceOpen(false);
    setSlashDismissed(false);
    applyTemplate(tpl);
  }

  function handleComposerSubmit() {
    if (slashOpen && slashMatches[slashIndex]) applySlashTemplate(slashMatches[slashIndex]);
    else submitQuestion(composerText.trim());
  }

  return (
    <>
      {!slashOpen && jump}
      {queue}
      {/* Grouped Slash Command Popover (`.nw-popover.nw-slash-popover`) exposing Quick Actions + all 10 Built-In Lenses + Custom Lenses (#66) */}
      <div className="contents" inert={!slashOpen}>
        <AnimatePresence>
          {slashOpen && (
            <motion.div
              ref={slashPopoverRef}
              key="slash-popover"
              initial={tier === 'off' ? false : { opacity: 0, transform: menuOffset }}
              animate={{ opacity: 1, transform: 'none', pointerEvents: 'auto' }}
              exit={{ opacity: 0, transform: menuOffset, pointerEvents: 'none', transition: motionTiming('exit', tier) }}
              transition={motionTiming('quick', tier)}
              className="nw-popover nw-slash-popover"
              role="listbox"
              data-testid="slash-command-popover"
              aria-label={zh ? '提问指令与认知透镜' : 'Prompt commands & cognitive lenses'}
            >
              {slashGroups.map((group) => (
                <div key={group.key} role="group" aria-label={group.title} data-testid={`slash-group-${group.key}`}>
                  <div className="nw-slash-group-label">
                    <span>{group.title}</span>
                    <span className="tabular-nums opacity-75">{group.items.length}</span>
                  </div>
                  {group.items.map(({ tpl, flatIndex }) => (
                    <button
                      key={tpl.id}
                      type="button"
                      role="option"
                      aria-selected={flatIndex === slashIndex}
                      data-active={flatIndex === slashIndex ? 'true' : undefined}
                      data-testid={tpl.lensId ? `slash-lens-${tpl.lensId}` : `slash-cmd-${tpl.id}`}
                      className="nw-slash-item"
                      onMouseEnter={() => setSlashIndex(flatIndex)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applySlashTemplate(tpl);
                      }}
                    >
                      <span className="nw-slash-item-main">
                        <strong>{tpl.command}</strong>
                        {tpl.command.replace(/^\//, '').trim() !== tpl.label.trim() && <span>{tpl.label}</span>}
                        {tpl.category && <span className="nw-slash-item-cat">{tpl.category}</span>}
                      </span>
                      <small title={tpl.description}>{tpl.description}</small>
                    </button>
                  ))}
                </div>
              ))}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Composer header: focus trigger + clean inline actions (NO mode switches!) (#66) */}
      <div className="tb-composer-head">
        <button
          type="button"
          className="study-quiet tb-composer-focus"
          data-testid="live-ask"
          onClick={() => questionInputRef.current?.focus({ preventScroll: true })}
        >
          <MessageCircle size={14} />
          {quickCheckOpen
            ? (zh ? '追问这道题' : 'Ask about this question')
            : (zh ? '向老师随时提问' : 'Ask the teacher')}
        </button>
        {!quickCheckOpen && (
          <div className="tb-prism-chips" role="group" aria-label={zh ? '快捷操作' : 'Quick actions'}>
            <button type="button" className="tb-prism-chip" data-testid="live-simplify" disabled={busy} onClick={() => void run('simplify')}>
              {zh ? '换个说法' : 'Explain another way'}
            </button>
            <button type="button" className="tb-prism-chip" data-testid="live-example" disabled={busy} onClick={() => void run('example')}>
              {zh ? '举个例子' : 'Show an example'}
            </button>
            <button type="button" className="tb-prism-chip" data-testid="live-expand" disabled={busy} onClick={() => void run('expand')}>
              {zh ? '展开细讲' : 'Explain in depth'}
            </button>
            <button
              type="button"
              className="tb-prism-chip"
              data-testid="composer-slash-btn"
              onClick={() => {
                setSlashDismissed(false);
                setSlashForceOpen((v) => !v);
                questionInputRef.current?.focus();
              }}
            >
              <Slash size={12} />{zh ? '指令' : 'Commands'}
            </button>
          </div>
        )}
      </div>

      {chips}
      {/* Main Composer Form with IME protection (#51) & Streaming Queue (#48) */}
      <form
        className="tb-ask-form"
        onSubmit={(e) => {
          e.preventDefault();
          void handleComposerSubmit();
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void handleUploadImage(file);
            e.currentTarget.value = '';
          }}
        />
        <button
          type="button"
          className="study-icon shrink-0"
          data-testid="composer-image-attach"
          disabled={uploadingImage}
          title={zh ? '上传或粘贴题目截图（PNG/JPEG）' : 'Attach screenshot (PNG/JPEG)'}
          aria-label={zh ? '附加图片识图解题' : 'Attach image'}
          onClick={() => fileInputRef.current?.click()}
        >
          {uploadingImage ? <Loader2 size={16} className="animate-spin" /> : <ImagePlus size={17} />}
        </button>

        <textarea
          ref={questionInputRef}
          rows={2}
          className="nw-composer-input"
          value={composerText}
          aria-label={zh ? '向老师提问' : 'Ask the teacher'}
          title={zh ? '可粘贴截图，Enter 发送，Shift+Enter 换行' : 'Paste an image, Enter to send, Shift+Enter for a new line'}
          data-testid="live-question-input"
          placeholder={
            attachedMedia
              ? (zh ? '可补充解题要求…' : 'Add a note for this image…')
              : streaming
                ? (zh ? '按 Enter 排队追问…' : 'Enter to queue a question…')
                : (zh ? '直接提问，或输入 / 使用指令…' : 'Ask a question or type / for commands…')
          }
          onPaste={(e) => {
            const item = Array.from(e.clipboardData?.items ?? []).find(
              (it) => it.type === 'image/png' || it.type === 'image/jpeg',
            );
            const file = item?.getAsFile();
            if (file) {
              e.preventDefault();
              void handleUploadImage(file);
            }
          }}
          onKeyDown={(e) => {
            if (slashOpen) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSlashIndex((i) => (i + 1) % slashMatches.length);
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSlashIndex((i) => (i - 1 + slashMatches.length) % slashMatches.length);
                return;
              }
              if (isSafeEscapeKey(e)) {
                e.preventDefault();
                e.stopPropagation();
                setSlashForceOpen(false);
                setSlashDismissed(true);
                return;
              }
              if (isComposerEnterKey(e, false)) {
                e.preventDefault();
                applySlashTemplate(slashMatches[slashIndex]);
                return;
              }
            }
            if (isComposerEnterKey(e, false)) {
              e.preventDefault();
              void handleComposerSubmit();
            }
          }}
          onChange={(e) => {
            setSlashDismissed(false);
            binding.actions.setText(e.target.value, e.target.selectionStart ?? e.target.value.length);
            if (!e.target.value.trimStart().startsWith('/')) setSlashForceOpen(false);
          }}
        />

        <div className="tb-ask-actions flex items-center gap-1.5">
          {streaming ? (
            <>
              {composerText.trim() && !attachedMedia && !queuedFollowup && (
                <button
                  type="submit"
                  className="study-secondary"
                  data-testid="live-queue-send"
                >
                  <Send size={13} />{zh ? '排队' : 'Queue'}
                </button>
              )}
              {composerText.trim() && !attachedMedia && (
                <button
                  type="button"
                  className="study-secondary"
                  data-testid="live-stop-and-ask"
                  onClick={() => void stopAndAskNow(composerText)}
                >
                  {zh ? '停止并改问' : 'Stop & ask'}
                </button>
              )}
              <button type="button" className="tb-stop-btn" data-testid="live-stop" onClick={() => void stop()}>
                <Square size={13} />{zh ? '停止' : 'Stop'}
              </button>
            </>
          ) : (
            <button
              type="submit"
              className="study-primary tb-send-btn"
              disabled={busy || (!composerText.trim() && !attachedMedia)}
              data-testid="live-question-send"
            >
              <Send size={14} />{attachedMedia ? (zh ? '识图解题' : 'Solve image') : (zh ? '提问' : 'Ask')}
            </button>
          )}
        </div>
      </form>
    </>
  );
}

export function LiveClassroom({
  tutor, thread = null, progression = null, scopeId = '', pages, lenses = [], mode, settings, lang,
  draft, pendingSelection = null, onClearPendingSelection, initialMedia = null, onInitialMediaConsumed,
  initialImagePrompt = false, onResult, onOpenPage, onNextTopic, onSettings, onCheckingChange,
  onOpenLanPairing, onOpenAudioBrief, onVerifiedOrSkipped, onLiveActivityChange, onIntakeSaved, studyStatus,
  lessonContext,
}: Props) {
  const state = tutor as TeacherState;
  const live = state.live!;
  const effectiveScopeId = scopeId || state.scope_id || '';
  const { id: sid, course, concept_id: conceptId, current_step: step } = tutor.session;
  const sessionKey = JSON.stringify([effectiveScopeId || course, sid]);
  const { check, phase, sections } = live;
  const zh = lang === 'zh';
  const last = tutor.turns.at(-1)?.id;
  const checkKey = check.check_id;
  const liveAttempt = typeof live.attempt === 'number' ? live.attempt : 0;

  // Selection-to-quote chip + optional branch parent (#47)
  const [composerSelection, setComposerSelection] = useState<TeacherSelection | null>(null);
  const [parentTurnId, setParentTurnId] = useState<number | undefined>(undefined);
  const [floatingQuote, setFloatingQuote] = useState<FloatingQuote | null>(null);

  // Inline image attachment state (#14)
  const [attachedMedia, setAttachedMedia] = useState<MediaItem | null>(null);
  const [diagnoseImage, setDiagnoseImage] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [saveStates, setSaveStates] = useState<SolutionSaveMap>({});
  const [lightbox, setLightbox] = useState<{ src: string; alt: string; meta?: string } | null>(null);
  // Collapsible teacher explanations in-place (#65 — NO separate completed session!)
  const [collapsedTurns, setCollapsedTurns] = useState<Record<string, boolean>>({});

  // Server-backed drafts (#49): ask, answer, recall, retest
  const askDraftKey = useMemo<DraftKey | null>(() => (
    course && sid > 0 && checkKey
      ? {
          course,
          scope_id: effectiveScopeId,
          session_id: sid,
          check_id: checkKey,
          attempt: liveAttempt,
          purpose: 'ask',
          ...(parentTurnId !== undefined ? { parent_turn_id: parentTurnId } : {}),
          ...(composerSelection ? { anchor: selectionAnchorKey(composerSelection) } : {}),
        }
      : null
  ), [course, effectiveScopeId, sid, checkKey, liveAttempt, parentTurnId, composerSelection]);
  const askBinding = useServerDraftBinding(askDraftKey);
  const askDraft = askBinding.actions;
  const hasText = () => Boolean(askBinding.snapshot().text.trim());
  const hasQuestion = useSyncExternalStore(askBinding.subscribe, hasText, hasText);
  const isConflict = () => askBinding.snapshot().conflict;
  const questionConflict = useSyncExternalStore(askBinding.subscribe, isConflict, isConflict);

  const answerDraftKey = useMemo<DraftKey | null>(() => (
    course && sid > 0 && checkKey
      ? {
          course,
          scope_id: effectiveScopeId,
          session_id: sid,
          check_id: checkKey,
          attempt: liveAttempt,
          purpose: 'answer',
        }
      : null
  ), [course, effectiveScopeId, sid, checkKey, liveAttempt]);
  const answerDraft = useServerDraft(answerDraftKey);
  const storeAnswer = useStore(draft);
  // An acknowledged empty revision supersedes the older attempt-local copy.
  const answer = answerDraft.revision > 0 ? answerDraft.text : answerDraft.text || storeAnswer;
  const setAnswerText = useCallback((next: string, cursor?: number) => {
    draft.set(next);
    answerDraft.setText(next, cursor);
  }, [draft, answerDraft]);

  const recallDraftKey = useMemo<DraftKey | null>(() => (
    course && sid > 0 && checkKey && live.recall
      ? {
          course,
          scope_id: effectiveScopeId,
          session_id: sid,
          check_id: checkKey,
          attempt: liveAttempt,
          purpose: 'recall',
        }
      : null
  ), [course, effectiveScopeId, sid, checkKey, liveAttempt, live.recall]);
  const recallDraft = useServerDraft(recallDraftKey);
  const [recallMiss, setRecallMiss] = useState(false);

  // Inline closed-book retest state (strictly via intent='retest' / 'retest_submit'!)
  const activeRetest = live.retest ?? null;
  const retestDraftKey = useMemo<DraftKey | null>(() => (
    course && sid > 0 && checkKey && activeRetest
      ? {
          course,
          scope_id: effectiveScopeId,
          session_id: sid,
          check_id: checkKey,
          attempt: activeRetest.attempt ?? 1,
          purpose: 'retest',
        }
      : null
  ), [course, effectiveScopeId, sid, checkKey, activeRetest]);
  const retestDraft = useServerDraft(retestDraftKey);
  const [retestFlags, setRetestFlags] = useState({
    closedBook: true,
    usedHint: false,
    peeked: false,
    uncertain: false,
    guessed: false,
  });
  const [retestBusy, setRetestBusy] = useState(false);
  const [retestUnavailableReason, setRetestUnavailableReason] = useState('');
  const [verifyResult, setVerifyResult] = useState<VerificationSubmitResult | null>(state.verification ?? null);

  // Streaming & queued follow-up state (#48)
  const [streamingId, setStreamingId] = useState<string>();
  const streaming = streamingId !== undefined;
  const [elapsed] = useState(() => createStore(0));
  const [savingPlan, setSavingPlan] = useState(false);
  const busy = streaming || savingPlan;
  const [preview] = useState(() => createStore(''));
  const [interrupted, setInterrupted] = useState('');
  const [notice, setNotice] = useState('');
  const [jobNotice, setJobNotice] = useState('');
  const liveStatus = useLiveStatus();
  const [sentQuestion, setSentQuestion] = useState<SubmittedDraft | null>(null);
  const [queuedFollowup, setQueuedFollowup] = useState<QueuedFollowup | null>(null);
  const queuedRef = useRef<QueuedFollowup | null>(null);
  const [approvedRoute, setApprovedRoute] = useState('');
  const [approvedVisionRoute, setApprovedVisionRoute] = useState('');
  const privacyScope = effectiveScopeId || course;
  const localOnly = useCourseLocalOnly(privacyScope);
  function setLocalOnly(value: boolean) {
    if (!saveCourseLocalOnly(privacyScope, value)) {
      toast.warning(zh ? '无法写入本机存储，课程选择仅在当前窗口有效。' : 'Storage unavailable. This choice applies in this window only.');
    }
  }

  const [localExhausted, setLocalExhausted] = useState<{ poolCount: number; warning?: string } | null>(null);
  const [scratchOpen, setScratchOpen] = useState(false);
  const [openedCheck, setOpenedCheck] = useState<string | null>(null);
  const [failedDraw, setFailedDraw] = useState<string | null>(null);
  const [skippingLesson, setSkippingLesson] = useState(false);
  const [deferred, setDeferred] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [lessonDetailsOpen, setLessonDetailsOpen] = useState(false);
  const [selfAssessment, setSelfAssessment] = useState(live.feedback);
  const [connectionError, setConnectionError] = useState<{ error: unknown; code?: string } | null>(null);

  const questionInputRef = useRef<HTMLTextAreaElement>(null);
  const threadContainerRef = useRef<HTMLDivElement>(null);
  const activeSeqRef = useRef(0);
  const openAfterDraw = useRef(false);
  const scrollState = useRef<StreamScrollState>(createStreamScrollState());
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [unread, setUnread] = useState<{ operationId: string; turnId?: number } | null>(null);
  const streamEndRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLElement>(null);
  const previousEnd = useRef(0);
  const mounted = useRef(false);
  const resultRef = useRef(onResult);
  resultRef.current = onResult;
  const latestTurn = useRef(last);
  latestTurn.current = last;

  const active = useRef<{
    handle?: JobHandle;
    operationId: string;
    pacer: ReturnType<typeof livePacer>;
    controller: AbortController;
    stopping?: boolean;
    committing?: boolean;
    afterCancel?: () => void;
    received?: boolean;
    visible?: boolean;
  } | null>(null);

  const teacher = useTeacher();

  // Compute exact next-turn route (text reasoning OR vision route when image attached) (#52, #100)
  const reasoningService = settings && hasModel(settings, 'reasoning')
    ? [
        settings.reasoning_provider || settings.core,
        settings.reasoning_destination || destination(settings, 'reasoning', lang),
        (settings.reasoning_effective_model ?? (settings.reasoning_model || settings.core_model)) ||
          (zh ? '默认模型' : 'Default model'),
      ].join(' · ')
    : '';
  const textRouteSig = teacher.configured && reasoningService
    ? JSON.stringify([privacyScope, reasoningService, settings?.reasoning_route_token])
    : '';
  const visionRoute = settings?.vision_route ?? null;
  const visionReady = Boolean(canReadScans(settings) && visionRoute?.profile);
  const visionService = visionRoute
    ? [visionRoute.provider, visionRoute.destination, visionRoute.model || (zh ? '默认视觉模型' : 'Default vision model')].join(' · ')
    : '';
  const visionRouteSig = visionReady && visionRoute
    ? JSON.stringify([privacyScope, visionRoute.profile, visionRoute.destination, visionRoute.model])
    : '';

  const textRouteChanged = Boolean(approvedRoute && textRouteSig && approvedRoute !== textRouteSig);
  const visionRouteChanged = Boolean(approvedVisionRoute && visionRouteSig && approvedVisionRoute !== visionRouteSig);
  const online = Boolean(!localOnly && textRouteSig && textRouteSig === approvedRoute);
  const disclosure = zh
    ? `学习计划、相关对话、作答和课件片段会发送给 ${reasoningService}。`
    : `Your study plan, relevant discussion, answers and excerpts go to ${reasoningService}.`;

  // Sync external pendingSelection from SourcePane/SourceReader into main composer (#47)
  useEffect(() => {
    if (!pendingSelection) return;
    setComposerSelection(pendingSelection);
    setParentTurnId(undefined);
    onClearPendingSelection?.();
    questionInputRef.current?.focus();
  }, [pendingSelection, onClearPendingSelection]);

  // Sync initialMedia / initialImagePrompt handoff from legacy vision route or QuickCapture (#99)
  useEffect(() => {
    if (initialMedia) {
      setAttachedMedia(initialMedia);
      onInitialMediaConsumed?.();
      questionInputRef.current?.focus();
    } else if (initialImagePrompt) {
      onInitialMediaConsumed?.();
      questionInputRef.current?.focus();
    }
  }, [initialMedia, initialImagePrompt, onInitialMediaConsumed]);

  // Update verification result when server returns one inside TeacherState
  useEffect(() => {
    if (state.verification) setVerifyResult(state.verification);
  }, [state.verification]);

  // Reset retest flags when a new retest token arrives
  useEffect(() => {
    setRetestFlags({
      closedBook: !(activeRetest?.assisted),
      usedHint: Boolean(activeRetest?.assisted),
      peeked: false,
      uncertain: false,
      guessed: false,
    });
  }, [activeRetest?.token, activeRetest?.assisted]);

  // Register every turn in sourceTextRegistry for selection consistency
  useEffect(() => {
    for (const turn of tutor.turns) {
      if (turn.content) registerLittleSourceText('tutor', turn.id, turn.content);
    }
  }, [tutor.turns]);

  // Merge unified single-thread timeline keyed strictly by `source + source_id` (#65)
  const timeline = useMemo<TimelineEntry[]>(
    () => mergeThreadTimeline(thread, state, { excludeRetired: true }),
    [thread, state],
  );

  // Unified text selection inside transcript turns -> floating `.nw-selection-pill` (#47)
  useEffect(() => {
    let timerId: number | null = null;
    const inspect = () => {
      const container = threadContainerRef.current;
      const sel = window.getSelection();
      if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
        setFloatingQuote((prev) => (prev ? null : prev));
        return;
      }
      const raw = sel.toString().trim();
      if (!raw || raw.length > 4000) {
        setFloatingQuote((prev) => (prev ? null : prev));
        return;
      }
      const range = sel.getRangeAt(0);
      if (!container.contains(range.commonAncestorContainer)) {
        setFloatingQuote((prev) => (prev ? null : prev));
        return;
      }
      const startEl = range.startContainer.nodeType === Node.ELEMENT_NODE
        ? (range.startContainer as Element)
        : range.startContainer.parentElement;
      const host = startEl?.closest?.('[data-turn-id]') as HTMLElement | null;
      if (!host) {
        setFloatingQuote((prev) => (prev ? null : prev));
        return;
      }
      const turnId = Number(host.dataset.turnId);
      if (!Number.isFinite(turnId)) return;
      const entry = timeline.find((item) => item.source === 'tutor_turns' && item.source_id === turnId);
      const fullText = entry?.content || host.textContent || '';
      const span = locateCodepointSpan(fullText, raw) ?? { start: 0, end: Array.from(raw).length };
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;

      const top = Math.max(12, Math.round(rect.top - 42));
      const left = Math.max(12, Math.min(window.innerWidth - 180, Math.round(rect.left + rect.width / 2 - 64)));
      setFloatingQuote({
        selection: { turn_id: turnId, span, quote: raw },
        parentTurnId: turnId,
        top,
        left,
      });
    };

    const schedule = () => {
      if (timerId !== null) window.clearTimeout(timerId);
      timerId = window.setTimeout(() => {
        timerId = null;
        inspect();
      }, 24);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.shiftKey || e.key === 'Shift') schedule();
      else if (isSafeEscapeKey(e)) setFloatingQuote(null);
    };
    const onScroll = () => setFloatingQuote(null);

    document.addEventListener('mouseup', schedule);
    document.addEventListener('keyup', onKeyUp);
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    return () => {
      if (timerId !== null) window.clearTimeout(timerId);
      document.removeEventListener('mouseup', schedule);
      document.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [timeline]);

  const recall = !activeRetest && (live.recall || (leaving && live.exit_recall));
  const quickCheckOpen = !activeRetest && !recall && phase === 'check' && openedCheck === checkKey;
  const openAnswer = check.format === 'short_answer';
  const rows = choiceRows(check.options || '');
  const retestRows = activeRetest ? choiceRows(activeRetest.options || '') : [];
  const recallRows = recall ? choiceRows(recall.options || '') : [];
  const inQuizState = Boolean(activeRetest || recall || quickCheckOpen);

  function exitCheck() {
    openAfterDraw.current = false;
    setOpenedCheck(null);
    setScratchOpen(false);
  }

  // Esc inside quickCheckOpen respects IME composition (#51)
  useEffect(() => {
    if (!quickCheckOpen) return;
    function escape(event: KeyboardEvent) {
      if (!isSafeEscapeKey(event)) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      exitCheck();
    }
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [quickCheckOpen]);

  useEffect(() => {
    setOpenedCheck(open => (open === checkKey ? open : null));
    setLocalExhausted(null);
    setScratchOpen(false);
    setRetestUnavailableReason('');
    setDeferred(false);
    setNotice('');
  }, [sid, step, checkKey]);

  useEffect(() => {
    if (!streamingId) {
      elapsed.set(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      elapsed.set(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [streamingId, elapsed]);

  useEffect(() => {
    setRecallMiss(false);
  }, [recall ? recall.id : undefined]);

  useEffect(() => {
    onCheckingChange?.(inQuizState);
  }, [inQuizState, onCheckingChange]);

  const thinkingLabel = savingPlan ? (zh ? '正在保存学习计划' : 'Saving study plan') : jobNotice;
  const elapsedLabel = useCallback((seconds: number) => seconds > 0
    ? (zh ? `已用 ${seconds} 秒` : `${seconds}s elapsed`) : '', [zh]);
  useEffect(() => {
    const publish = () => liveStatus?.set(busy ? { label: thinkingLabel, elapsed: elapsedLabel(elapsed.get()) } : null);
    publish();
    if (busy && liveStatus) return elapsed.subscribe(publish);
  }, [busy, liveStatus, thinkingLabel, elapsed, elapsedLabel]);
  useEffect(() => () => liveStatus?.set(null), [liveStatus]);
  useEffect(() => {
    onLiveActivityChange?.(busy);
  }, [busy, onLiveActivityChange]);

  useEffect(() => () => {
    onCheckingChange?.(false);
    onLiveActivityChange?.(false);
  }, [onCheckingChange, onLiveActivityChange]);

  // Streaming scroll-lock listener (never steal user scroll)
  useEffect(() => {
    if (!streaming) {
      scrollState.current = createStreamScrollState();
      setShowJumpLatest(false);
      return;
    }
    // Before the first token there is no preview. Use the actual end of the
    // transcript, so starting a reply while reading history never grabs focus.
    const currentMetrics = () => pageScrollMetrics(
      streamEndRef.current ?? threadContainerRef.current, dockRef.current,
    );
    const initial = currentMetrics();
    previousEnd.current = initial.scrollHeight;
    const following = isNearBottom(initial);
    scrollState.current = {
      ...createStreamScrollState(),
      autoFollow: following,
      showJumpLatest: !following,
      lastScrollTop: initial.scrollTop,
    };
    setShowJumpLatest(scrollState.current.showJumpLatest);
    const handleScroll = () => {
      const metrics = currentMetrics();
      const previous = scrollState.current;
      const next = onStreamUserScroll(previous, metrics, true);
      if (next.autoFollow && !previous.autoFollow) previousEnd.current = metrics.scrollHeight;
      scrollState.current = next;
      if (next.showJumpLatest !== previous.showJumpLatest) setShowJumpLatest(next.showJumpLatest);
    };
    initial.root.addEventListener('scroll', handleScroll, { passive: true });
    return () => initial.root.removeEventListener('scroll', handleScroll);
  }, [streaming]);

  const onPreviewPaint = useCallback(() => {
    if (!streamEndRef.current) return;
    if (active.current && !active.current.visible && !document.hidden) {
      active.current.visible = true;
      traceOperation(active.current.handle?.operationId ?? active.current.operationId, 'visible');
    }
    if (!scrollState.current.autoFollow) return;
    const metrics = pageScrollMetrics(streamEndRef.current, dockRef.current);
    const delta = streamFollowDelta(scrollState.current, previousEnd.current, metrics);
    previousEnd.current = metrics.scrollHeight;
    if (delta > 0) metrics.root.scrollBy({ top: delta, behavior: 'instant' });
  }, []);

  const unreadBody = useCallback(() => unread?.turnId
    ? threadContainerRef.current?.querySelector<HTMLElement>(`[data-turn-id="${unread.turnId}"] .nw-turn-body .cc-md`)
    : streamEndRef.current?.parentElement?.querySelector<HTMLElement>('.cc-md'), [unread]);
  const previewVisible = () => Boolean(preview.get().trim());
  const hasPreview = useSyncExternalStore(preview.subscribe, previewVisible, previewVisible);
  useEffect(() => {
    if (!unread) return;
    const body = unreadBody();
    if (!body) return;
    let frame = 0;
    const inspect = () => {
      frame = 0;
      if (!firstAnswerVisible(body, dockRef.current)) return;
      traceOperation(unread.operationId, 'readable');
      setUnread(null);
      cleanup();
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(inspect); };
    const resize = new ResizeObserver(schedule);
    resize.observe(body);
    if (dockRef.current) resize.observe(dockRef.current);
    window.addEventListener('scroll', schedule, { passive: true, capture: true });
    window.addEventListener('resize', schedule);
    document.addEventListener('visibilitychange', schedule);
    schedule();
    function cleanup() {
      cancelAnimationFrame(frame);
      resize.disconnect();
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      document.removeEventListener('visibilitychange', schedule);
    }
    return cleanup;
  }, [unread, unreadBody, hasPreview, inQuizState]);

  function jumpToLatest() {
    if (unread) {
      const body = unreadBody();
      if (!body) return;
      const header = document.querySelector('.nw-bar')?.getBoundingClientRect().bottom ?? 0;
      const reader = innerWidth < SPLIT_MIN_WIDTH
        ? body.closest('.study-tutor')?.querySelector('.study-source')?.getBoundingClientRect().bottom ?? 0
        : 0;
      const pane = body.closest<HTMLElement>('.nw-lesson-scroll');
      const top = Math.max(0, header, reader, pane?.getBoundingClientRect().top ?? 0);
      (pane ?? window).scrollBy({ top: body.getBoundingClientRect().top - top - 16, behavior: 'instant' });
      return;
    }
    const end = streamEndRef.current;
    if (!end) return;
    const metrics = pageScrollMetrics(end, dockRef.current);
    metrics.root.scrollTo({ top: metrics.scrollHeight - metrics.clientHeight, behavior: 'instant' });
    previousEnd.current = metrics.scrollHeight;
    scrollState.current = resumeStreamFollow(pageScrollMetrics(end, dockRef.current));
    setShowJumpLatest(false);
  }

  function enableCourseAI() {
    if (!textRouteSig || !teacher.request()) {
      teacher.open();
      return;
    }
    if (courseLocalOnly(privacyScope) && !window.confirm((zh ? `为「${course}」恢复 AI 追问？` : `Enable AI for “${course}”? `) + disclosure)) {
      return;
    }
    setApprovedRoute(textRouteSig);
    setLocalOnly(false);
  }

  function confirmRouteIfNeeded(isImage: boolean): boolean {
    if (isImage) {
      if (!visionReady || !visionRoute) {
        toast.warning(zh ? '请先在设置中开启并配置视觉识图模型。' : 'Enable and configure a vision model in Settings first.');
        onSettings();
        return false;
      }
      if (visionRouteChanged) {
        const ok = window.confirm(
          zh
            ? `识图模型或去向已变更为「${visionService}」，确认发送图片和随附文字？`
            : `Vision route changed to "${visionService}". Send the image and any accompanying text?`,
        );
        if (!ok) return false;
      }
      setApprovedVisionRoute(visionRouteSig);
      return true;
    }
    if (textRouteChanged) {
      const ok = window.confirm(
        zh
          ? `模型或去向已变更为「${reasoningService}」，确认使用新服务继续？`
          : `Model route changed to "${reasoningService}". Confirm continuing?`,
      );
      if (!ok) return false;
      setApprovedRoute(textRouteSig);
    }
    return true;
  }

  function restoreQuestion(entry: QueuedFollowup) {
    if (!questionInputRef.current?.value.trim() && entry.matches()) {
      setComposerSelection(current => current ?? entry.selection ?? null);
      setParentTurnId(current => current ?? entry.parentTurnId);
    }
  }

  function releaseQueue(entry: QueuedFollowup) {
    if (queuedRef.current !== entry) return;
    queuedRef.current = null;
    entry.controller.abort();
    setQueuedFollowup(null);
    restoreQuestion(entry);
  }

  function listen(
    intent?: LiveIntent | 'image' | 'retest' | 'retest_submit',
    meta?: {
      question?: SubmittedDraft;
      queued?: QueuedFollowup;
      submittedText?: string;
      submittedDraftRev?: number;
      useModel?: boolean;
      opId?: string;
    },
  ) {
    const seq = ++activeSeqRef.current;
    const opId = meta?.opId ?? operationId();
    const job: NonNullable<typeof active.current> = {
      controller: meta?.queued?.controller ?? new AbortController(),
      handle: meta?.queued?.handle,
      operationId: opId,
      pacer: livePacer(preview.set, isMotionReduced()),
    };
    active.current = job;
    setSentQuestion(meta?.question ?? null);
    setStreamingId(opId);
    setUnread(null);
    elapsed.set(0);
    setConnectionError(null);
    preview.set('');
    if (!meta?.queued) {
      setInterrupted('');
      setNotice('');
    }
    setJobNotice(meta?.useModel === false
      ? (zh ? '正在处理本地讲义' : 'Updating local notes')
      : (zh ? '正在提交请求' : 'Sending request'));

    const isCurrent = () =>
      mounted.current && active.current === job && activeSeqRef.current === seq && !job.controller.signal.aborted;

    function settle(result?: TeacherResult, cancelled = false) {
      const text = job.pacer.text();
      job.pacer.clear();
      if (!isCurrent()) return false;
      active.current = null;
      setStreamingId(undefined);
      const next = queuedRef.current;
      const saved = isTeacherStateResult(result) && result.session.id === sid && result.session.course === course &&
        !result.keep_draft && !result.partial && !result.error_code;
      if (next?.afterOperationId === job.operationId) {
        // A cancelled predecessor cannot be followed. A lost receipt, however,
        // does not disprove a commit, so still observe the server's queued job.
        if (cancelled || (result && (!saved || result.live.check.check_id !== checkKey))) releaseQueue(next);
        else queueMicrotask(next.activate);
      }
      const question = meta?.question;
      if (question) {
        const release = () => setSentQuestion(current => current === question ? null : current);
        if (saved) void question.clearAfterSuccess().finally(release);
        else {
          if (meta?.queued) restoreQuestion(meta.queued);
          release();
        }
      }
      setJobNotice('');
      preview.set('');
      const turnId = isTeacherStateResult(result) ? answerTurn(result.turns, last) : undefined;
      setUnread(previous => previous && turnId ? { ...previous, turnId } : null);
      const partial = unsavedStream(text, isTeacherStateResult(result) ? result : undefined);
      if (partial) setInterrupted(previous => previous ? previous + '\n\n' + partial : partial);
      return true;
    }

    function keepCurrentCheck() {
      setFailedDraw(checkKey);
      if (openAfterDraw.current && check.kind !== 'reading') setOpenedCheck(checkKey);
    }

    const useModel = meta?.useModel ?? true;

    const callbacks: JobStreamCallbacks<TeacherResult> = {
      onStatus: status => {
        if (!isCurrent()) return;
        if (status.state === 'committing') job.committing = true;
        if (status.state === 'cancel_requested') job.stopping = true;
        setJobNotice(teacherProgress(job.committing ? { state: 'committing' }
          : job.stopping ? { state: 'cancel_requested' } : status, !!job.received, lang));
      },
      onDelta: (chunk, replace) => {
        if (!isCurrent()) return;
        const firstText = !job.received && !!chunk.trim();
        if (firstText) {
          job.received = true;
          const operationId = job.handle?.operationId ?? job.operationId;
          traceOperation(operationId, 'received');
          setUnread({ operationId });
          if (!job.stopping && !job.committing) setJobNotice(teacherProgress({ state: 'running' }, true, lang));
        }
        job.pacer.push(chunk, replace, firstText);
      },
      onDone: result => job.pacer.finish(() => {
        if (!settle(result)) return;

        // Handle non-classroom VisionSolution error/keep_draft result safely
        if (result && 'keep_draft' in result && result.keep_draft && !isTeacherStateResult(result)) {
          const msg = result.warning || result.error || (zh ? '识图未完成，已保留草稿与图片。' : 'Image turn incomplete; draft preserved.');
          setNotice(msg);
          return;
        }
        if (!isTeacherStateResult(result) || result.session.id !== sid || result.session.course !== course) {
          setNotice(zh ? '本节状态已变更，正在重新读取。' : 'Refreshing the lesson.');
          void refresh();
          return;
        }

        // Only clear draft on terminal success when revision matches and not keep_draft/partial/error (#49)!
        const terminalClean = !result.keep_draft && !result.partial && !result.error_code;
        if (intent === 'ask' && terminalClean && !meta?.queued && meta?.question?.matches()) {
          setComposerSelection(current => current === composerSelection ? null : current);
          setParentTurnId(current => current === parentTurnId ? undefined : current);
        }
        if (intent === 'image' && terminalClean) {
          setAttachedMedia(null);
          setDiagnoseImage(false);
        }
        const changed = result.session.current_step !== step || result.live.check.check_id !== checkKey;
        if (result.recall_miss) {
          setRecallMiss(true);
        } else if (intent === 'recall_answer' && terminalClean && meta?.submittedDraftRev !== undefined) {
          void recallDraft.clearAfterSuccess(meta.submittedDraftRev, meta.submittedText);
        }
        if ((intent === 'answer' && terminalClean) || changed || intent === 'replay') {
          draft.set('');
          if (intent === 'answer' && terminalClean && meta?.submittedDraftRev !== undefined) {
            void answerDraft.clearAfterSuccess(meta.submittedDraftRev, meta.submittedText);
          }
        }
        if (intent === 'answer' || intent === 'replay' || intent === 'hint') setVerifyResult(null);

        if (intent === 'retest') {
          if (result.available === false) {
            setRetestUnavailableReason(
              result.reason === 'no_unseen_verifiable_question'
                ? (zh ? '本节暂无未见核验题，可直接跟随讲解或完成随堂练习。' : 'No unseen verifiable question available for this topic yet.')
                : (result.reason || (zh ? '当前暂不可直接考核。' : 'Direct check unavailable.')),
            );
          } else {
            setRetestUnavailableReason('');
            setVerifyResult(null);
          }
        }
        if (intent === 'retest_submit') {
          if (result.verification) {
            setVerifyResult(result.verification);
            onVerifiedOrSkipped?.();
          }
          if (terminalClean && meta?.submittedDraftRev !== undefined) {
            void retestDraft.clearAfterSuccess(meta.submittedDraftRev, meta.submittedText);
          }
        }

        if (intent === 'bank' && result.local_exhausted) {
          setLocalExhausted({
            poolCount: result.pool_count ?? result.live.bank_size,
            warning: result.warning,
          });
          if (openAfterDraw.current && check.kind !== 'reading') setOpenedCheck(checkKey);
        } else {
          if (intent === 'bank' || intent === 'generate') setLocalExhausted(null);
          if (intent === 'generate' && !changed) keepCurrentCheck();
          else if ((intent === 'generate' || intent === 'bank') && openAfterDraw.current &&
              result.live.check.kind !== 'reading' && (changed || result.live.check.kind === 'ai')) {
            setFailedDraw(null);
            setOpenedCheck(result.live.check.check_id);
          } else if (result.live.phase !== 'check') setOpenedCheck(null);
        }

        if (!result.local_exhausted && (result.error_code || (useModel && result.provider === 'offline' && result.warning))) {
          if (result.provider === 'offline' && result.error_code !== 'schema_parse') setApprovedRoute('');
          setConnectionError({ error: result.warning, code: result.error_code });
        }

        resultRef.current(result);
        if (leaving && intent?.startsWith('recall_') && !result.recall_miss) {
          setLeaving(false);
          onNextTopic?.();
          return;
        }
      }),
      onCancelled: () => {
        if (!settle(undefined, true)) return;
        setNotice(zh ? '已停止，保留上一轮记录与输入草稿。' : 'Stopped at your last saved turn. Draft preserved.');
        job.afterCancel?.();
      },
      onError: (err, result) => {
        if (!settle()) return;
        if (intent === 'generate') keepCurrentCheck();
        const raw = result && 'raw_output' in result ? result.raw_output : undefined;
        if (raw) {
          setInterrupted(streamed => !streamed || raw.includes(streamed) ? raw
            : streamed.includes(raw) ? streamed : [streamed, raw].join('\n\n'));
        }
        const code = (result && 'error_code' in result ? result.error_code : undefined)
          || (result && 'code' in result ? (result as { code?: string }).code : undefined);
        if (isUnusableVerification(err) || code === 'stale_check') {
          setNotice(zh ? '题目或进度已变更，已保留你的草稿，请刷新后核对。' : 'The question changed. Refresh and check your draft.');
        } else if (code === 'database_busy' || code === 'timeout' || code === 'queue_timeout') {
          setNotice(
            code === 'database_busy'
              ? (zh ? '本地资料库正忙，草稿已保留，请稍后重试。' : 'Library busy. Draft kept, retry later.')
              : code === 'queue_timeout'
                ? (zh ? '排队超时，模型还未启动，已保留草稿。' : 'Queue timeout before model launch. Draft kept.')
                : (zh ? '等待服务超时，草稿已保留，可重试。' : 'Provider timed out. Draft kept, retry.'),
          );
        } else if ((result && 'error_code' in result && result.error_code) || useModel) {
          setConnectionError({ error: err, code });
        } else {
          setNotice(zh ? '本次请求未完成，已保留草稿。' : 'Request incomplete. Your draft is safe.');
        }
        void refresh();
      },
    };
    return { job, callbacks };
  }

  async function refresh() {
    const result = await apiPost<TutorResponse>('tutor_state', { course, session_id: sid }).catch(() => null);
    const received = result?.turns.at(-1)?.id ?? 0;
    const current = latestTurn.current ?? 0;
    if (mounted.current && !active.current && result?.live && result.session.id === sid &&
        (!effectiveScopeId || result.scope_id === effectiveScopeId) &&
        (received > current || (received === current && last === current && result.live.check.check_id !== checkKey))) {
      resultRef.current(result);
    }
  }

  useEffect(() => {
    mounted.current = true;
    let retired = false;
    const controller = new AbortController();
    void Promise.resolve(pendingLessons.get(sessionKey)).catch(() => null).then(() =>
      apiPost<{ unchanged?: boolean; jobs: Array<{ job: string; operation_id?: string; after_operation_id?: string }> }>(
        'active_jobs',
        { task: 'tutor_live', course, session_id: sid,
          ...(effectiveScopeId && last ? { scope_id: effectiveScopeId, last_turn_id: last, check_id: checkKey } : {}) },
        undefined,
        controller.signal,
      ),
    ).then(({ jobs, unchanged }) => {
      if (retired || active.current || latestTurn.current !== last) return;
      if (!jobs.length) return unchanged ? undefined : refresh();
      const first = jobs.find((j) => !j.after_operation_id) ?? jobs[0];
      const { job, callbacks } = listen(undefined, { opId: first.operation_id });
      traceOperation(first.operation_id, 'accepted');
      job.handle = attachJobStream<TeacherResult>(first.job, callbacks, {
        course, operationId: first.operation_id, signal: job.controller.signal,
      });
    }).catch(() => {});
    return () => {
      retired = true;
      controller.abort();
      mounted.current = false;
      active.current?.controller.abort();
      active.current?.handle?.close();
      active.current?.pacer.clear();
      active.current = null;
      queuedRef.current?.controller.abort();
      queuedRef.current?.handle?.close();
    };
  }, [course, sid]);

  // Queue a follow-up while streaming (`after_operation_id` + fresh `operation_id`) (#48)
  async function enqueueFollowup(message: string) {
    const currentActive = active.current;
    if (!currentActive || !last || !effectiveScopeId) {
      toast.info(zh ? '请等待当前轮次受理后再排队。' : 'Wait a moment for the active turn to be accepted.');
      return;
    }
    if (queuedRef.current) {
      toast.info(zh ? '已有一条追问在排队中，可先撤回或点击「停止并改问」。' : 'One follow-up is already queued. Undo or Stop & Ask instead.');
      return;
    }
    if (!confirmRouteIfNeeded(false)) return;

    const access = classroomRoute(courseLocalOnly(privacyScope), 'ask', Boolean(textRouteSig), online);
    const useModel = access !== 'local';
    if (access === 'activate') setApprovedRoute(textRouteSig);

    const qOpId = operationId();
    const qController = new AbortController();
    const capturedSelection = composerSelection ?? undefined;
    const capturedParent = parentTurnId;
    // Only the current reply needs an SSE slot. The server retains the follow-up
    // from cursor zero, even if it starts before the previous receipt reaches us.
    const callbacks: JobStreamCallbacks<TeacherResult> = {};
    let release: () => void;
    const waitForStream = new Promise<void>(resolve => { release = resolve; });
    qController.signal.addEventListener('abort', () => release(), { once: true });
    const entry: QueuedFollowup = {
      ...askDraft.submit(message),
      operationId: qOpId,
      afterOperationId: currentActive.operationId,
      selection: capturedSelection,
      parentTurnId: capturedParent,
      controller: qController,
      activate() {
        if (!mounted.current || queuedRef.current !== entry || qController.signal.aborted) return;
        queuedRef.current = null;
        setQueuedFollowup(null);
        const next = listen('ask', { question: entry, queued: entry, useModel, opId: qOpId });
        Object.assign(callbacks, next.callbacks);
        release();
      },
    };
    queuedRef.current = entry;
    setQueuedFollowup(entry);
    setComposerSelection(null);
    setParentTurnId(undefined);

    const payload: ThreadInput = {
      course,
      scope_id: effectiveScopeId,
      session_id: sid,
      last_turn_id: last,
      check_id: checkKey,
      intent: 'ask',
      message,
      lang,
      defer_check: true,
      operation_id: qOpId,
      after_operation_id: currentActive.operationId,
      ...(useModel ? { route_token: settings?.reasoning_route_token } : { offline: true }),
      ...(capturedSelection ? { selection: capturedSelection } : {}),
      ...(capturedParent !== undefined ? { parent_turn_id: capturedParent } : {}),
      ...(quickCheckOpen ? { on_check: true } : {}),
    };

    try {
      const handle = await studyApi.teacherTurn(payload, callbacks, {
        signal: qController.signal, operationId: qOpId, course, waitForStream,
        onPending: h => { entry.handle = h; },
      });
      if (active.current?.operationId === qOpId) active.current.handle = handle;
      else handle.close();
    } catch (error) {
      if (!mounted.current || qController.signal.aborted) return;
      if (callbacks.onError) {
        callbacks.onError(error instanceof Error ? error : new Error(String(error)));
      } else if (queuedRef.current === entry) {
        releaseQueue(entry);
        setNotice(zh ? '追问未能排队，已保留草稿。' : 'Could not queue follow-up. Draft preserved.');
      }
    }
  }

  async function undoQueuedFollowup() {
    const q = queuedRef.current;
    if (!q) return;
    try {
      await q.handle?.cancel();
    } catch {
      setNotice(zh ? '撤回未确认，请重试。' : 'Undo not confirmed. Retry.');
      return;
    }
    if (queuedRef.current !== q) return;
    releaseQueue(q);
    questionInputRef.current?.focus();
  }

  async function stopAndAskNow(messageOverride?: string) {
    const textToSend = (messageOverride ?? queuedRef.current?.message ?? '').trim();
    if (!textToSend) return;
    const queued = queuedRef.current;
    if (queued) {
      await undoQueuedFollowup();
      if (queuedRef.current || !mounted.current || active.current?.operationId === queued.operationId) return;
    }
    const current = active.current;
    if (!current?.handle || current.committing || current.stopping) return;
    // A cancellation request can race with a commit. Dispatch only on the
    // cancelled terminal event, never on a mere acknowledgement.
    current.afterCancel = () => void run('ask', textToSend, { followup: messageOverride ? undefined : queued ?? undefined });
    await stop();
  }

  async function run(
    intent: LiveIntent | 'image' | 'retest' | 'retest_submit',
    choice?: string,
    options?: { skip?: boolean; followup?: QueuedFollowup },
  ) {
    if (active.current || retestBusy || skippingLesson || !last || latestTurn.current !== last) return;

    if (intent === 'image') {
      if (!attachedMedia) return;
      if (!confirmRouteIfNeeded(true) || !visionRoute?.profile) return;
      const msg = (choice ?? '').trim();
      const question = askDraft.submit(msg);
      const opId = operationId();
      const input: ThreadInput = {
        course,
        scope_id: effectiveScopeId,
        session_id: sid,
        last_turn_id: last,
        check_id: checkKey,
        intent: 'image',
        media_id: attachedMedia.id,
        ...(msg ? { message: msg } : {}),
        diagnose: diagnoseImage,
        route_token: visionRoute.profile,
        lang,
        defer_check: true,
        operation_id: opId,
      };
      const { job, callbacks } = listen('image', {
        question,
        useModel: true,
        opId,
      });
      const { signal } = job.controller;
      try {
        const start = studyApi.teacherTurn(input, callbacks, {
          signal,
          operationId: opId,
          course,
          onPending: (h) => { job.handle = h; },
        });
        pendingLessons.set(sessionKey, start);
        try {
          job.handle = await start;
          if (active.current !== job || signal.aborted) job.handle.close();
        } finally {
          if (pendingLessons.get(sessionKey) === start) pendingLessons.delete(sessionKey);
        }
      } catch (error) {
        if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) return;
        callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }

    if (intent === 'retest') {
      setRetestBusy(true);
      setRetestUnavailableReason('');
      setVerifyResult(null);
      const opId = operationId();
      const input: ThreadInput = {
        course,
        scope_id: effectiveScopeId,
        session_id: sid,
        last_turn_id: last,
        check_id: checkKey,
        intent: 'retest',
        offline: true,
        lang,
        defer_check: true,
        operation_id: opId,
      };
      try {
        const res = await apiPost<TeacherState>('tutor_live', input as unknown as Record<string, unknown>);
        if (!mounted.current) return;
        if (res.available === false) {
          setRetestUnavailableReason(
            res.reason === 'no_unseen_verifiable_question'
              ? (zh ? '本节暂无未见核验题，可直接跟随讲解或完成随堂练习。' : 'No unseen verifiable question available for this topic yet.')
              : (res.reason || (zh ? '当前暂不可直接考核。' : 'Direct check unavailable.')),
          );
        } else if (isTeacherStateResult(res)) {
          resultRef.current(res);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        if (mounted.current) setRetestBusy(false);
      }
      return;
    }

    if (intent === 'retest_submit') {
      if (!activeRetest) return;
      const skip = Boolean(options?.skip);
      const text = retestDraft.text.trim();
      if (!skip && !text) return;
      const draftRev = await retestDraft.flush();
      setRetestBusy(true);
      const input: ThreadInput = {
        course,
        scope_id: effectiveScopeId,
        session_id: sid,
        last_turn_id: last,
        check_id: checkKey,
        intent: 'retest_submit',
        offline: true,
        lang,
        defer_check: true,
        token: activeRetest.token,
        closed_book: retestFlags.closedBook && !activeRetest.assisted,
        ...(skip
          ? { skip: true }
          : {
              answer: text,
              used_hint: retestFlags.usedHint || Boolean(activeRetest.assisted),
              peeked_answer: retestFlags.peeked,
              uncertain: retestFlags.uncertain,
              guessed: retestFlags.guessed,
            }),
      };
      try {
        const res = await apiPost<TeacherState>('tutor_live', input as unknown as Record<string, unknown>);
        if (!mounted.current) return;
        if (isTeacherStateResult(res)) {
          if (res.verification) {
            setVerifyResult(res.verification);
            onVerifiedOrSkipped?.();
          }
          if (!res.keep_draft && !res.partial && !res.error_code) {
            await retestDraft.clearAfterSuccess(draftRev, text);
          }
          resultRef.current(res);
        }
      } catch (err) {
        if (isUnusableVerification(err)) {
          setRetestUnavailableReason(
            zh ? '此核验题已提交或题源已更新，你的作答已保留在草稿中，可重新抽取。' : 'This retest expired or changed; your draft is preserved.',
          );
        } else {
          toast.error(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mounted.current) setRetestBusy(false);
      }
      return;
    }

    // Standard single-thread intents
    const message = (
      intent === 'ask'
        ? (choice ?? '')
        : intent === 'answer'
          ? answer
          : intent === 'recall_answer'
            ? (choice ?? recallDraft.text)
            : ''
    ).trim();

    if (activeRetest && intent !== 'ask') return;

    const access = classroomRoute(courseLocalOnly(privacyScope), intent, Boolean(textRouteSig), online);
    if ((access === 'activate' || access === 'confirm-once') && (!teacher.request() || !textRouteSig)) return;
    if (access === 'confirm-once' && !window.confirm(
      (zh ? '仅本次使用 AI？本课仍保持本地模式。' : 'Use AI once? This course will remain local. ') + disclosure,
    )) return;

    openAfterDraw.current = intent === 'generate' || intent === 'bank';
    const useModel = access !== 'local' &&
      !['understood', 'defer_open', 'reveal', 'bank'].includes(intent) &&
      !(check.kind === 'ai' && (intent === 'hint' || (intent === 'answer' && !openAnswer))) &&
      (!intent.startsWith('recall_') || live.pending_teach);

    if (useModel && !confirmRouteIfNeeded(false)) return;
    if (access === 'activate') setApprovedRoute(textRouteSig);

    const question = intent === 'ask' ? (options?.followup ?? askDraft.submit(message)) : undefined;
    const selection = options?.followup ? options.followup.selection : composerSelection;
    const parent = options?.followup ? options.followup.parentTurnId : parentTurnId;
    const submittedDraftRev = intent === 'answer'
      ? await answerDraft.flush()
      : intent === 'recall_answer'
        ? await recallDraft.flush()
        : undefined;

    const opId = operationId();
    const basePayload: Record<string, unknown> = {
      course,
      ...(effectiveScopeId ? { scope_id: effectiveScopeId } : {}),
      session_id: sid,
      last_turn_id: last,
      check_id: checkKey,
      intent,
      lang,
      defer_check: true,
      operation_id: opId,
      ...(useModel ? { route_token: settings?.reasoning_route_token } : { offline: true }),
      ...(recall ? { recall_id: recall.id } : {}),
      ...(message ? { message } : {}),
      ...(intent === 'ask' && selection ? { selection } : {}),
      ...(intent === 'ask' && parent !== undefined ? { parent_turn_id: parent } : {}),
      ...(quickCheckOpen && intent === 'ask' ? { on_check: true } : {}),
      ...(intent === 'hint' && choice ? { mistake_tag: choice } : {}),
    };

    const { job, callbacks } = listen(intent, {
      question,
      submittedText: message,
      submittedDraftRev,
      useModel: Boolean(useModel),
      opId,
    });
    const { signal } = job.controller;
    try {
      if (!useModel) {
        const result = await apiPost<TeacherResult>('tutor_live', basePayload, undefined, signal);
        if (!signal.aborted) callbacks.onDone?.(result);
      } else {
        const start = studyApi.teacherTurn(basePayload as unknown as ThreadInput, callbacks, {
          signal,
          operationId: opId,
          course,
          onPending: handle => { job.handle = handle; },
        });
        pendingLessons.set(sessionKey, start);
        try {
          job.handle = await start;
          if (active.current !== job || signal.aborted) job.handle.close();
        } finally {
          if (pendingLessons.get(sessionKey) === start) pendingLessons.delete(sessionKey);
        }
      }
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) return;
      callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async function stop() {
    const job = active.current;
    if (!job || job.stopping || job.committing) return;
    if (!job.handle) {
      setJobNotice(zh ? '正在等待本地保存结果' : 'Awaiting local save');
      return;
    }
    job.stopping = true;
    setJobNotice(zh ? '正在请求停止…' : 'Requesting stop…');
    try {
      await job.handle.cancel();
    } catch {
      if (active.current !== job) return;
      job.stopping = false;
      job.afterCancel = undefined;
      setJobNotice(zh ? '停止请求未确认，可重试' : 'Stop not confirmed. Retry.');
    }
  }

  async function savePlan(changes: Partial<StudyIntake>, repace: boolean) {
    if (busy || active.current || activeRetest || retestBusy || skippingLesson) return;
    if (Object.keys(changes).length) {
      setSavingPlan(true);
      try {
        const { intake } = await apiPost<{ intake: StudyIntake }>('study_settings', { course, intake: changes });
        if (!mounted.current) return;
        if (latestTurn.current === last) resultRef.current({ ...tutor, live: { ...live, intake } });
        onIntakeSaved?.(intake);
        onVerifiedOrSkipped?.();
        toast.success(zh ? '本课学习计划已更新。' : 'Course study plan updated.');
      } finally {
        setSavingPlan(false);
      }
    }
    if (repace && textRouteSig && !localOnly && !recall) {
      await run('ask', zh
        ? '请按我刚调整的可用时间、基础和目标重新安排重点，给出简洁复习计划。'
        : 'Use my revised time, baseline and goal to give a concise review plan for this topic.');
    }
  }

  async function handleSkipLesson() {
    if (skippingLesson || deferred || busy || retestBusy || activeRetest) return;
    setSkippingLesson(true);
    try {
      const res = await studyApi.lessonSkip(course, conceptId);
      if (res.ok) {
        setDeferred(res.in_remediation);
        toast.info(zh ? '本节已暂缓并加入短期补救队列，稍后可在「复习」中继续。' : 'Paused and added to your short-term remediation queue.');
        onVerifiedOrSkipped?.();
        onNextTopic?.();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSkippingLesson(false);
    }
  }

  async function handleUploadImage(file: Blob) {
    if (!course || uploadingImage) return;
    setUploadingImage(true);
    try {
      const uploaded = await uploadMedia(course, file);
      if (!mounted.current) return;
      setAttachedMedia(uploaded);
      toast.success(zh ? `已附加图片 (${uploaded.width}×${uploaded.height})` : `Attached image (${uploaded.width}×${uploaded.height})`);
      questionInputRef.current?.focus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setUploadingImage(false);
    }
  }

  // Strictly isolated per-solution_id saveImageCard (#14) — never collides with active turns or other solutions!
  const handleSaveImageCard = useCallback(async (solutionId: number) => {
    if (!solutionId || saveStates[solutionId]?.busy) return;
    setSaveStates((prev) => patchSolutionSaveState(prev, solutionId, { busy: true, error: null }));
    try {
      const saved = await studyApi.saveImageCard(course, solutionId);
      if (!mounted.current) return;
      setSaveStates((prev) =>
        patchSolutionSaveState(prev, solutionId, {
          busy: false,
          error: null,
          cardId: saved.card_id ?? null,
        }),
      );
      toast.success(zh ? '已存为带图复习卡，可在「复习」中查看。' : 'Saved as an image review card.');
      onVerifiedOrSkipped?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (mounted.current) {
        setSaveStates((prev) => patchSolutionSaveState(prev, solutionId, { busy: false, error: msg }));
        toast.error(msg);
      }
    } finally {
      if (mounted.current) {
        setSaveStates((prev) =>
          prev[solutionId]?.busy ? patchSolutionSaveState(prev, solutionId, { busy: false }) : prev,
        );
      }
    }
  }, [course, saveStates, zh, onVerifiedOrSkipped]);

  function applyTemplate(tpl: SlashTemplate) {
    if (tpl.action === 'draw_exercise') {
      askDraft.setText('');
      if (check.kind !== 'reading') {
        setOpenedCheck(checkKey);
      } else if (hasAnotherBankItem) {
        void run('bank');
      } else if (textRouteSig && !localOnly && live.can_generate) {
        void run('generate');
      } else {
        setNotice(zh ? '本节暂无本地题库，连接 AI 后可按原页出练手题。' : 'No local bank items; connect AI to generate practice.');
      }
      return;
    }
    if (tpl.action === 'start_retest') {
      askDraft.setText('');
      void run('retest');
      return;
    }
    if (tpl.action === 'intent' && tpl.intent) {
      askDraft.setText('');
      void run(tpl.intent);
      return;
    }
    if (tpl.action === 'lens' && tpl.prompt) {
      askDraft.setText(tpl.prompt);
      if (streaming) {
        void enqueueFollowup(tpl.prompt);
      } else {
        void run('ask', tpl.prompt);
      }
      return;
    }
    if (tpl.prompt) {
      askDraft.setText(tpl.prompt);
      questionInputRef.current?.focus();
    }
  }

  async function submitQuestion(trimmed: string) {
    if (attachedMedia) {
      if (streaming) {
        toast.info(zh ? '请等待当前回答完成或点击「停止」后再发送识图解题。' : 'Wait for the current turn or click Stop before sending an image.');
        return;
      }
      await run('image', trimmed);
      return;
    }
    if (!trimmed) return;
    if (streaming) {
      await enqueueFollowup(trimmed);
    } else {
      await run('ask', trimmed);
    }
  }

  // Opening a source citation during active independent retest marks assisted honestly
  const sourceActions = useRef({ activeRetest, onOpenPage });
  sourceActions.current = { activeRetest, onOpenPage };
  const openSourceGuarded = useCallback((pageId: number, cite?: string, quote?: string, ref?: SourceReference) => {
    if (sourceActions.current.activeRetest) {
      setRetestFlags((prev) => ({ ...prev, closedBook: false, usedHint: true }));
      toast.warning(zh ? '核验期间查看原页已记为参阅作答。' : 'Opening a source marks this retest as assisted.');
    }
    sourceActions.current.onOpenPage(pageId, cite, quote, ref);
  }, [zh]);

  const openVerifiedCitation = useCallback((fresh: SourceReference) => {
    openSourceGuarded(fresh.page_id, fresh.cite, fresh.quote, fresh);
  }, [openSourceGuarded]);

  const openManifestLocator = useCallback(async (loc: SourceLocator) => {
    if (!loc.source_revision) {
      toast.warning(zh ? '该条来源缺少版本信息，无法核验原句。' : 'Source lacks a version token.');
      return;
    }
    try {
      const fresh = await studyApi.resolveSource(course, loc, effectiveScopeId || undefined);
      if (fresh.verified === true) openVerifiedCitation(fresh);
      else toast.warning(zh ? '原页已变动，未自动替换旧引用。' : 'Source changed; stale version not substituted.');
    } catch {
      toast.warning(zh ? '该引用对应的页面已更新或不可访问。' : 'Cited page changed or unavailable.');
    }
  }, [course, effectiveScopeId, openVerifiedCitation, zh]);

  const strategy = live.strategy;
  const strategyMeta = strategy?.knowledge_type ? KNOWLEDGE_TYPE_META[strategy.knowledge_type] : null;
  const strategyLabel = strategyMeta
    ? (zh ? (strategy?.label && /[\u4e00-\u9fff]/.test(strategy.label) ? strategy.label : strategyMeta.zh) : strategyMeta.en)
    : null;
  // Strictly trust verification.verified_mastery === true (#4, Phase 2A §4)
  const verifiedMastered = Boolean(
    isVerifiedMasteryResult(verifyResult) ||
      isVerifiedMastery(live.verified_mastery ?? studyStatus?.verified_mastery),
  );
  const studyState = verifiedMastered
    ? 'verified'
    : (deferred || verifyResult || (live.in_remediation ?? studyStatus?.in_remediation))
      ? 'remedial'
      : studyStatus?.study_state ?? live.study_state;
  const pendingVerification = verifyResult?.pending_verification ?? live.pending_verification ?? studyStatus?.pending_verification;
  const studyStateLabel = pendingVerification && !verifiedMastered
    ? (zh ? '独立掌握待核' : 'Pending verification')
    : studyState && STUDY_STATE_META[studyState] ? STUDY_STATE_META[studyState][lang] : null;
  const cram = live.study_mode === 'cram';
  const sectionHeading = zh ? sections[step - 1] : cram ? 'Exam priorities' : ['Intuition & definition', 'Worked example', 'Common pitfalls'][step - 1];
  const sectionTitle = useStepMotion<HTMLHeadingElement>(step, 'auto');
  const depth = { deep: ['细讲', 'In depth'], standard: ['精讲', 'Standard'], brief: ['速览', 'Concise'] }[live.depth][zh ? 0 : 1];

  const generateButton = textRouteSig && !localOnly && live.can_generate && check.kind !== 'ai' && (
    <button type="button" className="study-secondary" disabled={retestBusy || skippingLesson || busy}
      data-testid="live-generate" onClick={() => void run('generate')}>
      <Sparkles size={15} />{zh ? '根据原文出一道练习题' : 'Generate an adaptive check'}
    </button>
  );
  const hasAnotherBankItem = live.can_draw_bank ?? (live.bank_size > (check.question_id ? 1 : 0));
  const bankAction = hasAnotherBankItem ? () => void run('bank') : undefined;
  const openCurrent = () => { setOpenedCheck(checkKey); };
  const useAiFirst = Boolean(textRouteSig && !localOnly && live.can_generate && failedDraw !== checkKey && check.kind !== 'ai' && !tutor.session.hint_tier &&
    !tutor.turns.some(t => t.meta.check_id === checkKey && t.meta.phase === 'answer'));
  const lowConfidenceHandout = timeline.some(
    t => t.kind === 'teach' && (!t.meta.provider || t.meta.provider === 'offline') &&
      (t.content.includes('暂未提炼到可靠要点') || t.content.includes('No reliable points extracted') || t.content.includes('原页无可提取文字')),
  );
  const { feedback, revealed, discussion } = useMemo(
    () => liveTurnGroups(tutor.turns, step, checkKey),
    [tutor.turns, step, checkKey],
  );
  const reply = discussion.at(-1);
  const usedAssistance = Boolean(
    tutor.session.hint_tier > 0 ||
    revealed ||
    tutor.turns.some(
      t => t.step === step && (t.kind === 'hint' || t.meta.phase === 'solution' || t.meta.assisted === true),
    ),
  );
  const needsRemediation = Boolean(!verifiedMastered && (live.in_remediation ?? studyStatus?.in_remediation));
  const nextCheckAction = check.kind === 'ai'
    ? (textRouteSig && !localOnly && live.can_generate ? () => void run('generate') : undefined)
    : hasAnotherBankItem
      ? () => void run('bank')
      : (live.bank_size > 0 || (textRouteSig && !localOnly && live.can_generate))
        ? () => setLocalExhausted({ poolCount: live.bank_size })
        : undefined;

  const isCourseSequenceComplete = Boolean(progression?.complete && progression.next_concept_id === null);
  const sourceChanges = state.source_changes;
  const hasVisibleSourceChanges = Boolean(
    sourceChanges?.baseline_known &&
      ((sourceChanges.added_file_ids?.length ?? 0) > 0 || (sourceChanges.removed_file_ids?.length ?? 0) > 0),
  );

  const intake = (
    <StudyIntakeEditor
      lang={lang}
      saved={live.intake}
      busy={busy || retestBusy || skippingLesson}
      canRepace={Boolean(textRouteSig && !localOnly && !recall)}
      onSave={savePlan}
    />
  );

  // Status, plan, prerequisites and verification share one collapsible strip, so
  // the prose starts right under the title. The strip stays mounted to keep a
  // half-filled study plan when it closes.
  const lessonDetailsToggle = (
    <button
      type="button"
      className="study-quiet tb-details-toggle"
      data-testid="lesson-details-toggle"
      aria-expanded={lessonDetailsOpen}
      aria-controls="lesson-details"
      onClick={() => setLessonDetailsOpen(open => !open)}
    >
      <SlidersHorizontal size={14} aria-hidden />
      {zh ? '学习选项' : 'Lesson options'}
    </button>
  );
  const lessonDetails = (
    <div className="tb-details nw-swap-in" id="lesson-details" data-testid="lesson-details" hidden={!lessonDetailsOpen}>
      {!activeRetest && !recall && (
        <div className="tb-details-actions">
          <button
            type="button"
            className="study-quiet"
            data-testid="live-test-me"
            disabled={busy || retestBusy || skippingLesson}
            onClick={() => { setLessonDetailsOpen(false); void run('retest'); }}
          >
            <ShieldCheck size={15} />
            {zh ? '闭卷独立核验' : 'Closed-book retest'}
          </button>
          {phase !== 'complete' && (
            <button
              type="button"
              className="study-quiet"
              data-testid="live-skip-lesson"
              disabled={busy || skippingLesson || deferred || retestBusy}
              onClick={() => void handleSkipLesson()}
            >
              <Clock3 size={15} />
              {zh ? '先放一放' : 'Defer'}
            </button>
          )}
        </div>
      )}
      {lessonContext}
      {!activeRetest && intake}
    </div>
  );

  const recovery = (
    <>
      {connectionError || tutor.error_code
        ? <ConnectionRecovery lang={lang} error={connectionError?.error ?? tutor.warning}
            errorCode={connectionError?.code ?? tutor.error_code} onRecover={onSettings} />
        : (notice || tutor.warning) && <p className="study-caption tb-notice" role="status">{notice || tutor.warning}</p>}
      {tutor.raw_output && (
        <div data-testid="live-raw">
          <UnverifiedReply text={tutor.raw_output} lang={lang} expanded={tutor.partial} />
        </div>
      )}
      {interrupted && (
        <details className="study-details tb-raw" data-testid="live-interrupted" open>
          <summary><ChevronDown size={14} />{zh ? '已收到的内容 · 未写入课堂记录' : 'Received text · not saved to the lesson'}</summary>
          <pre>{interrupted}</pre>
        </details>
      )}
    </>
  );

  const assessment = (
    <StudyFeedback
      key={checkKey}
      course={course}
      conceptId={conceptId}
      lang={lang}
      saved={selfAssessment}
      onChange={value => { setSelfAssessment(value); onVerifiedOrSkipped?.(); }}
    />
  );

  // Tactile frosted composer dock (`.nw-sheet.nw-composer-dock`)
  const routeChanged = attachedMedia ? visionRouteChanged : (!localOnly && textRouteChanged);
  const textOffline = !textRouteSig || localOnly;
  const routeIsOffline = !attachedMedia && textOffline;
  const routePillText = attachedMedia
    ? (visionReady
        ? `${zh ? '图片发往' : 'Image to'} ${compactRoute(visionRoute?.destination, visionRoute?.model || (zh ? '默认视觉模型' : 'Default vision model'))}`
        : (zh ? '请先开启视觉识图服务' : 'Configure vision model'))
    : textOffline
      ? (zh ? '本课本地模式 · 不外发' : 'Course local mode · offline')
      : `${zh ? '发往' : 'Next turn'} ${compactRoute(
          settings?.reasoning_destination || (settings ? destination(settings, 'reasoning', lang) : ''),
          (settings?.reasoning_effective_model ?? (settings?.reasoning_model || settings?.core_model)) ||
            (zh ? '默认模型' : 'Default model'),
        )}`;
  const routeDetails = [
    attachedMedia && (visionReady
      ? (zh ? `图片和随附文字会发送给 ${visionService}。` : `The image and any accompanying text go to ${visionService}.`)
      : (zh ? '识图需要先在设置中开启视觉模型。' : 'Reading images needs a vision model. Enable one in Settings.')),
    textOffline && (zh ? '纯文字追问时，本课仅查本地讲义，不会外发。' : 'Text-only follow-ups stay local and use your course notes.'),
    textRouteSig && (textOffline
      ? (zh ? `单次授权 AI 时，${disclosure}` : `For one-time AI requests: ${disclosure}`)
      : disclosure),
  ].filter((line): line is string => Boolean(line));
  const routeActions: RouteAction[] = [
    attachedMedia && !visionReady && { key: 'vision', label: zh ? '开启视觉识图' : 'Enable vision', run: onSettings, primary: true },
    routeChanged && { key: 'confirm', label: zh ? '确认新路线' : 'Confirm new route', primary: true,
      run: () => { confirmRouteIfNeeded(Boolean(attachedMedia)); } },
    textOffline && { key: 'enable', primary: !attachedMedia, disabled: busy, run: enableCourseAI,
      label: textRouteSig ? (zh ? '为本课开启 AI 追问' : 'Enable AI for this course') : (zh ? '开启 AI 老师' : 'Connect AI teacher') },
    !textOffline && { key: 'local', label: zh ? '本课切回本地' : 'Use local notes for this course', disabled: busy,
      run: () => { setApprovedRoute(''); setLocalOnly(true); } },
    { key: 'settings', label: zh ? '模型设置' : 'Model settings', run: onSettings },
  ].filter((action): action is RouteAction => Boolean(action));

  const followUpComposer = (
    <section
      ref={dockRef}
      className="nw-sheet nw-composer-dock"
      data-testid="live-prism-composer"
      data-streaming={streaming || undefined}
    >
      <QuestionInput
        lang={lang} lenses={lenses} binding={askBinding} queuedFollowup={queuedFollowup} sentQuestion={sentQuestion}
        questionInputRef={questionInputRef} quickCheckOpen={quickCheckOpen} busy={busy} streaming={streaming}
        attachedMedia={Boolean(attachedMedia)} uploadingImage={uploadingImage}
        run={run} applyTemplate={applyTemplate} submitQuestion={submitQuestion} handleUploadImage={handleUploadImage}
        stopAndAskNow={stopAndAskNow} stop={stop}
        jump={((streaming && hasPreview && showJumpLatest) || (unread?.turnId && !inQuizState)) && (
          <button type="button" className="tb-jump-latest nw-swap-in" data-testid="stream-jump-latest" onClick={jumpToLatest}>
            <ArrowDown size={14} />{unread ? (zh ? '查看新讲解' : 'Read new reply') : (zh ? '查看最新' : 'Jump to latest')}
          </button>
        )}
        queue={queuedFollowup && (
          <div className="nw-queued-pill nw-swap-in" data-testid="live-queued-pill" role="status">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <Loader2 size={14} className="animate-spin text-[var(--accent)] shrink-0" />
              <span className="truncate">
                <strong>{zh ? '已排队下一问：' : 'Queued next: '}</strong>
                {queuedFollowup.message}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                className="study-quiet"
                data-testid="queued-undo-btn"
                onClick={() => void undoQueuedFollowup()}
              >
                <Undo2 size={13} />{zh ? '撤回' : 'Undo'}
              </button>
              <button
                type="button"
                className="study-secondary"
                data-testid="queued-stop-and-ask-btn"
                onClick={() => void stopAndAskNow()}
              >
                <Square size={12} />{zh ? '停止并改问' : 'Stop & ask now'}
              </button>
            </div>
          </div>
        )}
        chips={(
          <div className="nw-composer-chips">
            {composerSelection && (
              <div className="nw-quote-chip nw-swap-in" data-testid="composer-quote-chip">
                <MessageSquareQuote size={14} className="text-[var(--accent)] shrink-0" />
                <span title={composerSelection.quote}>
                  <strong>{formatSelectionLabel(composerSelection, lang)}</strong> · “{composerSelection.quote}”
                </span>
                <button
                  type="button"
                  aria-label={zh ? '移除引用' : 'Remove quote'}
                  className="shrink-0 text-[var(--mute)] hover:text-[var(--ink)] cursor-pointer"
                  onClick={() => { setComposerSelection(null); setParentTurnId(undefined); }}
                >
                  <X size={13} />
                </button>
              </div>
            )}

            {attachedMedia && (
              <div className="nw-image-chip nw-swap-in" data-testid="composer-image-chip">
                <img src={getMediaUrl(course, attachedMedia.id)} alt={zh ? '待解题图片' : 'Attached image'} />
                <span>{zh ? `识图解题 (${attachedMedia.width}×${attachedMedia.height})` : `Image (${attachedMedia.width}×${attachedMedia.height})`}</span>
                <label className="inline-flex items-center gap-1 text-[11px] text-[var(--mute)] cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={diagnoseImage}
                    onChange={(e) => setDiagnoseImage(e.target.checked)}
                  />
                  <span>{zh ? '查手写' : 'Check steps'}</span>
                </label>
                <button
                  type="button"
                  aria-label={zh ? '移除图片' : 'Remove image'}
                  className="shrink-0 text-[var(--mute)] hover:text-[var(--ink)] cursor-pointer"
                  onClick={() => { setAttachedMedia(null); setDiagnoseImage(false); }}
                >
                  <X size={13} />
                </button>
              </div>
            )}
          </div>
        )}
      />

      {/* Composer footer: actual next-turn model/destination pill (#52, #100) + streaming status */}
      <div className="nw-composer-footer">
        <div className="nw-composer-route">
          <ComposerRoute lang={lang} label={routePillText} details={routeDetails}
            changed={routeChanged} offline={routeIsOffline} actions={routeActions} />

          {questionConflict && (
            <span className="text-xs text-[var(--warn)]" role="status">
              {zh ? '检测到更新草稿版本，已保留你的当前输入。' : 'Synced newer draft revision without losing your edit.'}
            </span>
          )}
        </div>

        <div className="nw-composer-status">
          {streaming && (
            <span className="tb-thinking-status" role="status" data-testid="live-thinking-status">
              <span className="nw-aperture nw-aperture--sm" data-state="active" aria-hidden="true">
                <span className="nw-aperture-halo" />
                <span className="nw-aperture-ring" />
                <span className="nw-aperture-core" />
                <span className="nw-aperture-iris" />
              </span>
              <span className="truncate" title={thinkingLabel}>{thinkingLabel}</span>
              <Slot store={elapsed}>{seconds => <>
                {seconds > 0 && <span className="shrink-0 tabular-nums">{elapsedLabel(seconds)}</span>}
                {seconds >= 20 && !hasPreview && !active.current?.stopping && !active.current?.committing && (
                  <span className="tb-thinking-slow">
                    {zh ? ' · 响应较慢，可随时点「停止」取消' : ' · Taking longer than usual, click Stop anytime'}
                  </span>
                )}
              </>}</Slot>
            </span>
          )}
        </div>
      </div>
    </section>
  );

  const streamPreview = streaming && (
    <>
      {sentQuestion?.message && (
        <article className="nw-turn" data-role="student" data-testid="live-pending-question">
          <header className="nw-turn-head"><strong>{zh ? '你' : 'You'}</strong></header>
          <div className="nw-turn-body whitespace-pre-wrap break-words">{sentQuestion.message}</div>
        </article>
      )}
      <StreamPreview preview={preview} pages={pages} onOpenPage={openSourceGuarded} lang={lang}
        streamEndRef={streamEndRef} onPaint={onPreviewPaint}>
          {Boolean(recall) && (
            <div className="tb-stream-bar">
              <span className="study-caption" role="status" data-testid="live-thinking-status">
                <span className="nw-aperture nw-aperture--sm" data-state="active" aria-hidden="true">
                  <span className="nw-aperture-halo" />
                  <span className="nw-aperture-ring" />
                  <span className="nw-aperture-core" />
                  <span className="nw-aperture-iris" />
                </span>
                {thinkingLabel}<Slot store={elapsed}>{seconds => seconds > 0 ? ` · ${elapsedLabel(seconds)}` : ''}</Slot>
              </span>
              <button type="button" className="study-quiet tb-stop-btn" data-testid="live-stop" onClick={() => void stop()}>
                <Square size={13} />{zh ? '停止' : 'Stop'}
              </button>
            </div>
          )}
      </StreamPreview>
    </>
  );

  const toggleTurn = useCallback((key: string) => {
    setCollapsedTurns(prev => ({ ...prev, [key]: !prev[key] }));
  }, []);
  const threadBody = useMemo(() => (
    <div className="nw-studio-thread tb-board" data-testid="live-transcript" ref={threadContainerRef}>
      {hasVisibleSourceChanges && (
        <div className="nw-turn" data-role="system" data-testid="source-changes-notice">
          {zh
            ? `本课资料已更新（新增 ${sourceChanges.added_file_ids.length} 份、移除 ${sourceChanges.removed_file_ids.length} 份）。后续追问自动检索最新课件，旧引用保留原版锚点。`
            : `Course materials updated (+${sourceChanges.added_file_ids.length} / -${sourceChanges.removed_file_ids.length}). New questions search current files; earlier citations stay versioned.`}
        </div>
      )}

      {timeline.map(item => (
        <HistoryRow key={item.renderKey} item={item} lang={lang} course={course} effectiveScopeId={effectiveScopeId}
          pages={pages} hintTier={tutor.session.hint_tier}
          isCollapsed={Boolean(collapsedTurns[item.renderKey])} onToggle={toggleTurn}
          saveState={item.meta.solution_id ? saveStates[item.meta.solution_id] : undefined}
          setLightbox={setLightbox} handleSaveImageCard={handleSaveImageCard} openSourceGuarded={openSourceGuarded}
          openVerifiedCitation={openVerifiedCitation} openManifestLocator={openManifestLocator} />
      ))}

      {/* Deduplicated, collapsible & file-grouped section sources footer */}
      {live.sources.length > 0 && (
        <footer className="tb-citations" data-testid="live-sources">
          <CitationPillGroup
            course={course}
            scopeId={effectiveScopeId}
            citations={live.sources}
            label={zh ? '本节原页出处' : 'Section sources'}
            lang={lang}
            testId="live-sources-group"
            onVerifiedOpen={openVerifiedCitation}
            onLegacyOpen={openSourceGuarded}
          />
        </footer>
      )}
    </div>
  ), [timeline, lang, zh, course, effectiveScopeId, pages, tutor.session.hint_tier, collapsedTurns,
    toggleTurn, saveStates, handleSaveImageCard, openSourceGuarded, openVerifiedCitation,
    openManifestLocator, live.sources, hasVisibleSourceChanges, sourceChanges]);

  // Quick Mistake Recall stage before teaching
  if (recall) {
    return (
      <div className="live-class tb-article" data-testid="live-class" data-state-c data-keep-desktop>
        <header className="tb-header">
          <div className="tb-header-top">
            <div className="tb-meta-line"><span data-testid="dynamic-today-date">{formatDynamicTodayLabel(lang)}</span></div>
            <div className="tb-header-actions">{lessonDetailsToggle}</div>
          </div>
          {lessonDetails}
        </header>
        {recovery}
        <section className="nw-card nw-exercise-card tb-recall study-prose" data-testid="mistake-recall" aria-busy={busy}>
          <div className="nw-exercise-head study-between">
            <h3>{zh ? '课前错点回想' : 'Quick Mistake Recall'}</h3>
            <span className="nw-evidence-badge" data-kind="practice">
              10–20 {zh ? '秒' : 's'} · {zh ? recall.label : recall.tag.replaceAll('_', ' ')}
            </span>
          </div>
          <StreamMarkdown content={recall.stem} lang={lang} />
          {recallRows.length ? (
            <div className="live-options">
              {recallRows.map(r => (
                <button
                  type="button"
                  key={r.letter}
                  className="study-secondary"
                  disabled={busy}
                  onClick={() => void run('recall_answer', r.letter)}
                >
                  {r.label} {r.text}
                </button>
              ))}
            </div>
          ) : (
            <form
              className="tb-ask-form"
              onSubmit={e => {
                e.preventDefault();
                if (recallDraft.text.trim()) void run('recall_answer');
              }}
            >
              <input
                type="text"
                className="flex-1"
                aria-label={zh ? '回想作答' : 'Recall answer'}
                maxLength={500}
                value={recallDraft.text}
                disabled={busy}
                onChange={e => recallDraft.setText(e.target.value, e.target.selectionStart ?? e.target.value.length)}
              />
              <button type="submit" className="study-primary" disabled={busy || !recallDraft.text.trim()}>
                {zh ? '确认' : 'Check'}
              </button>
            </form>
          )}
          {recallMiss && (
            <p className="study-caption" role="status">
              {zh ? '再想想。' : 'Try again. '}{recall.cue}
            </p>
          )}
          <div className="nw-exercise-actions">
            <button
              type="button"
              className="study-quiet"
              data-testid="recall-skip"
              disabled={busy}
              onClick={() => void run('recall_skip')}
            >
              {zh ? '我记得了，开始讲解' : 'I remember, start teaching'}<ArrowRight size={14} />
            </button>
          </div>
        </section>
        {streamPreview}
      </div>
    );
  }

  return (
    <CitationScope course={course} onOpenPage={openSourceGuarded}>
      <div
        className="live-class tb-article"
        data-testid="live-class"
        data-state-c={inQuizState || undefined}
        data-keep-desktop={inQuizState || hasQuestion || busy || Boolean(interrupted) || Boolean(queuedFollowup) || undefined}
      >
        {/* Floating selection-to-quote pill inside thread (#47) */}
        {floatingQuote && (
          <button
            type="button"
            className="nw-selection-pill nw-swap-in"
            data-testid="thread-selection-quote-pill"
            style={{ top: `${floatingQuote.top}px`, left: `${floatingQuote.left}px` }}
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            onClick={() => {
              setComposerSelection(floatingQuote.selection);
              setParentTurnId(floatingQuote.parentTurnId);
              setFloatingQuote(null);
              window.getSelection()?.removeAllRanges();
              questionInputRef.current?.focus();
            }}
          >
            <MessageSquareQuote size={14} />
            <span>{zh ? '问这句' : 'Quote & ask'}</span>
          </button>
        )}

        <div className="nw-lesson-scroll" role="region" aria-label={zh ? '课堂内容' : 'Lesson content'}>
        {/* Calm studio header with dynamic date (#67) & clean actions (no competing modes) */}
        <header className="tb-header">
          <div className="tb-header-top">
            <div className="tb-meta-line">
              <h2 ref={sectionTitle} className="tb-section-title">{sectionHeading}</h2>
              <span className="live-part">{String(step).padStart(2, '0')} / {String(sections.length).padStart(2, '0')}</span>
              <span className="tb-dot" aria-hidden>·</span>
              <span>{cram ? (zh ? '冲刺' : 'Cram') : depth}</span>
              <span className="tb-dot" aria-hidden>·</span>
              <span data-testid="dynamic-today-date">{formatDynamicTodayLabel(lang)}</span>
              {strategyLabel && (
                <>
                  <span className="tb-dot" aria-hidden>·</span>
                  <span className="tb-strategy" data-testid="knowledge-strategy" title={zh ? strategy?.teaching : undefined}>
                    {strategyLabel}
                  </span>
                </>
              )}
              {studyStateLabel && (
                <span className="tb-state-text" data-verified={verifiedMastered || undefined} data-testid="study-state-badge">
                  {verifiedMastered && <ShieldCheck size={13} />}
                  {studyStateLabel}
                </span>
              )}
            </div>
            <div className="tb-header-actions">
              {!activeRetest && textRouteSig && (
                <button
                  type="button"
                  className={online && !busy ? 'study-quiet' : 'study-secondary'}
                  data-testid="live-start"
                  disabled={busy || retestBusy || skippingLesson}
                  onClick={() => {
                    if (online) { setApprovedRoute(''); setLocalOnly(true); }
                    else if (quickCheckOpen) {
                      enableCourseAI();
                      questionInputRef.current?.focus();
                    } else void run('teach');
                  }}
                >
                  <Sparkles size={14} />
                  {online
                    ? (zh ? '切回本地' : 'Local notes')
                    : quickCheckOpen
                      ? (zh ? '开启 AI 辅导' : 'Enable AI help')
                      : cram
                        ? (zh ? 'AI 梳理考前重点' : 'AI exam priorities')
                        : (zh ? 'AI 细讲本节' : 'AI explanation')}
                </button>
              )}
              {!activeRetest && !textRouteSig && (
                <button type="button" className="study-quiet" disabled={busy} onClick={teacher.open} data-testid="live-connect">
                  <Sparkles size={14} />{zh ? '开启 AI 老师' : 'Connect AI teacher'}
                </button>
              )}
              {lessonDetailsToggle}
            </div>
          </div>
          <div className="live-track" aria-hidden>
            {sections.map((name, i) => (
              <span
                key={name}
                data-state={i === step - 1 ? 'now' : i < step && !live.skipped.includes(i + 1) ? 'done' : 'pending'}
              />
            ))}
          </div>
          {lessonDetails}
        </header>

        {!activeRetest && inQuizState && recovery}
        {retestUnavailableReason && (
          <p className="study-caption tb-notice" role="status" data-testid="test-me-unavailable">
            {retestUnavailableReason}
          </p>
        )}

        {/* Thread body (folds with honest warning during explicit closed-book retest) */}
        {inQuizState ? (
          <details
            key={activeRetest ? `retest-notes:${activeRetest.token}` : `notes:${checkKey}`}
            className="study-details tb-folded-explanation"
            data-testid="verify-folded-explanation"
            onToggle={e => {
              if (e.currentTarget.open && activeRetest && retestFlags.closedBook) {
                setRetestFlags((prev) => ({ ...prev, closedBook: false, peeked: true }));
                toast.warning(zh ? '核验期间展开讲解将记为参阅，不计独立闭卷通过。' : 'Viewing notes marks this retest as assisted.');
              }
            }}
          >
            <summary>
              <ChevronDown size={14} />
              {activeRetest
                ? (zh ? '展开讲解会记为参阅作答' : 'Opening notes marks the check as assisted')
                : (zh ? '边做边看讲义和出处' : 'Keep the lecture and sources open while answering')}
            </summary>
            {threadBody}
          </details>
        ) : threadBody}

        {/* Streaming output */}
        {!quickCheckOpen && streamPreview}
        {!activeRetest && !inQuizState && recovery}

        {/* Low-confidence offline handout fallback CTA */}
        {lowConfidenceHandout && !inQuizState && (
          <div className="tb-ai-fallback-card" data-testid="live-low-confidence-fallback" role="region" aria-label={zh ? 'AI 原页讲解建议' : 'AI source explanation'}>
            <div className="tb-ai-fallback-copy">
              <strong>{zh ? '离线讲义提炼要点有限' : 'Limited offline summary'}</strong>
              <p className="study-caption">
                {textRouteSig
                  ? (zh ? '可一键让 AI 结合本节原页内容为你重新梳理结构与重点。' : 'Let AI read the source pages and teach this section directly.')
                  : (zh ? '连接 AI 老师后可结合原页直接开讲，也可以点上方原页出处阅读原文。' : 'Connect an AI teacher to explain from the source pages, or inspect the sources above.')}
              </p>
            </div>
            {textRouteSig ? (
              <button
                type="button"
                className="study-primary"
                data-testid="live-ai-fallback"
                disabled={retestBusy || skippingLesson || busy}
                onClick={() => void run('teach')}
              >
                <Sparkles size={15} />{zh ? '让 AI 结合原页开讲' : 'Explain with AI from source'}
              </button>
            ) : (
              <button type="button" className="study-secondary" onClick={teacher.open}>
                <Sparkles size={15} />{zh ? '开启 AI 老师' : 'Connect AI teacher'}
              </button>
            )}
          </div>
        )}

        {/* Inline Closed-Book Retest Card (`.nw-card.nw-exercise-card`) — strictly via `retest_submit` */}
        {activeRetest && (
          <section className="nw-card nw-exercise-card tb-quiz-stage study-prose nw-swap-in" data-testid="verification-stage">
            <header className="nw-exercise-head">
              <div className="flex flex-wrap items-center gap-2">
                <h3>{zh ? '闭卷独立核验' : 'Closed-book verification'}</h3>
                <span className="nw-evidence-badge" data-kind={activeRetest.assisted || !retestFlags.closedBook ? 'assisted' : 'independent'} data-testid="verification-kind-badge">
                  {activeRetest.assisted || !retestFlags.closedBook
                    ? (zh ? '已用辅助 · 不计独立掌握' : 'Assisted · not independent')
                    : activeRetest.kind === 'holdout'
                      ? (zh ? '闭卷 · 未见原题' : 'Closed-book · holdout')
                      : (zh ? '闭卷 · 核验变式' : 'Closed-book · variant')}
                </span>
              </div>
              <button
                type="button"
                className="study-quiet"
                onClick={() => setScratchOpen(v => !v)}
                aria-expanded={scratchOpen}
                data-testid="contextual-scratchpad-btn"
              >
                <PenLine size={14} />{zh ? (scratchOpen ? '收起演草纸' : '演草纸') : (scratchOpen ? 'Hide scratchpad' : 'Scratchpad')}
              </button>
            </header>

            {(activeRetest.assisted || !retestFlags.closedBook) && (
              <p className="study-assistance" role="status">
                {zh ? '本次核验期间已使用辅助或查看提示，提交后将如实记录为辅助完成，不授予独立掌握。' : 'Assistance recorded during this retest; submission will not grant independent mastery.'}
              </p>
            )}

            <CitationContext.Provider value={null}>
              <StreamMarkdown content={activeRetest.stem} lang={lang} />
            </CitationContext.Provider>

            {retestRows.length > 0 ? (
              <div className="live-options">
                {retestRows.map(r => (
                  <button
                    type="button"
                    className="study-secondary"
                    key={r.letter}
                    aria-pressed={retestDraft.text === r.letter}
                    onClick={() => retestDraft.setText(r.letter)}
                  >
                    {r.label} {r.text}
                  </button>
                ))}
              </div>
            ) : activeRetest.options ? (
              <p className="whitespace-pre-wrap">{activeRetest.options}</p>
            ) : null}

            <textarea
              data-testid="verification-answer-input"
              rows={3}
              value={retestDraft.text}
              maxLength={12000}
              aria-label={zh ? '核验作答' : 'Verification answer'}
              disabled={retestBusy}
              onChange={e => retestDraft.setText(e.target.value, e.target.selectionStart ?? e.target.value.length)}
              onKeyDown={e => {
                if (isComposerEnterKey(e, true) && retestDraft.text.trim()) {
                  e.preventDefault();
                  void run('retest_submit');
                }
              }}
              placeholder={zh ? '闭卷写出你的解答或结论…（Ctrl+Enter 提交）' : 'Write your closed-book answer… (Ctrl+Enter to submit)'}
            />

            {scratchOpen && effectiveScopeId && (
              <div className="tb-scratch-wrap">
                <Suspense fallback={<small>{zh ? '正在打开演草纸…' : 'Opening scratchpad…'}</small>}>
                  <Scratchpad
                    key={`${effectiveScopeId}:retest:${activeRetest.token}`}
                    scopeId={effectiveScopeId}
                    item={`retest-${conceptId}`}
                    version={activeRetest.token.slice(0, 8)}
                    lang={lang}
                  />
                </Suspense>
              </div>
            )}

            <div className="nw-exercise-actions study-between tb-verify-footer">
              <div className="study-row tb-honest-flags">
                <label className="tb-flag-check">
                  <input
                    type="checkbox"
                    disabled={retestBusy}
                    checked={retestFlags.uncertain}
                    onChange={e => setRetestFlags(p => ({ ...p, uncertain: e.target.checked }))}
                  />
                  <span>{zh ? '不太确定' : 'Uncertain'}</span>
                </label>
                <label className="tb-flag-check">
                  <input
                    type="checkbox"
                    disabled={retestBusy}
                    checked={retestFlags.guessed}
                    onChange={e => setRetestFlags(p => ({ ...p, guessed: e.target.checked }))}
                  />
                  <span>{zh ? '蒙的' : 'Guessed'}</span>
                </label>
                <label className="tb-flag-check">
                  <input
                    type="checkbox"
                    disabled={retestBusy || activeRetest.assisted || retestFlags.usedHint || retestFlags.peeked}
                    checked={!retestFlags.closedBook || Boolean(activeRetest.assisted)}
                    onChange={e => setRetestFlags(p => ({ ...p, closedBook: !e.target.checked }))}
                  />
                  <span>{zh ? '参阅过' : 'Used notes'}</span>
                </label>
                <button
                  type="button"
                  className="study-quiet"
                  disabled={retestBusy}
                  onClick={() => void run('retest_submit', undefined, { skip: true })}
                >
                  {zh ? '跳过此题' : 'Skip'}
                </button>
              </div>
              <button
                type="button"
                className="study-primary"
                data-testid="verification-submit-btn"
                disabled={retestBusy || !retestDraft.text.trim()}
                onClick={() => void run('retest_submit')}
              >
                {zh ? '提交核验' : 'Submit check'}<ArrowRight size={15} />
              </button>
            </div>
          </section>
        )}

        {/* Inline Verification Feedback (trusts ONLY verification.verified_mastery) */}
        {verifyResult && !activeRetest && (
          <section className="nw-card tb-verify-feedback nw-swap-in" data-outcome={verifyResult.outcome} data-testid="verification-feedback" role="status">
            <div className="study-between">
              <strong className="tb-check-outcome">
                <span className="nw-coach-avatar" data-pose={isVerifiedMasteryResult(verifyResult) ? 'cheer' : 'thinking'} aria-hidden />
                {isVerifiedMasteryResult(verifyResult)
                  ? (zh ? '核验通过 · 已确认独立掌握' : 'Passed · verified independent mastery')
                  : verifyResult.outcome === 'assisted'
                    ? (zh ? '参阅作答 · 暂不计独立掌握' : 'Assisted · not verified mastery')
                    : verifyResult.pending_verification
                      ? (zh ? '独立掌握待核，请用完整新题再次核验' : 'Pending verification · retry a complete unseen item')
                      : verifyResult.outcome === 'uncertain'
                        ? (zh ? '已记录为不确定，建议回看关键步骤' : 'Logged as uncertain — review key steps')
                        : verifyResult.outcome === 'skipped'
                          ? (zh ? '已跳过核验，继续按节奏学习即可' : 'Skipped — continue learning at your pace')
                          : (zh ? '尚未完全掌握，已为你保留当前讲解' : 'Not passed yet — keep going with the lesson')}
              </strong>
              <span className="nw-evidence-badge" data-kind={isVerifiedMasteryResult(verifyResult) ? 'independent' : verifyResult.outcome === 'assisted' ? 'assisted' : 'unverified'}>
                {verifyResult.kind === 'holdout' ? (zh ? '未见原题' : 'Holdout') : (zh ? '核验变式' : 'Variant')}
              </span>
            </div>
            {!!verifyResult.grade?.feedback?.length && (
              <StreamMarkdown content={verificationFeedback(verifyResult, lang)} lang={lang} />
            )}
            {isVerifiedMasteryResult(verifyResult) && onNextTopic && (
              <div className="study-row">
                <button type="button" className="study-primary" onClick={onNextTopic}>
                  {zh ? '进入下一节' : 'Next lesson'}<ArrowRight size={15} />
                </button>
              </div>
            )}
          </section>
        )}

        {/* Inline Exercise Trigger Bar (no separate mode — draws inline card right in thread!) */}
        {!busy && !inQuizState && phase === 'check' && !deferred && (
          check.kind === 'reading' || live.practice_only ? (
            <div className="study-stack tb-reading" data-testid="live-reading">
              <p className="study-caption">
                {zh
                  ? '本段没有可靠的本地题目，可自由追问、自述或试做生成题（暂不计正式独立掌握）。开启 AI 后可根据原文生成练手题。'
                  : 'No reliable local question for this section. Connect an AI teacher for an adaptive check based on these excerpts.'}
              </p>
              <div className="study-row">
                {generateButton}
                {bankAction && (
                  <button type="button" className="study-quiet" onClick={bankAction}>
                    {zh ? '抽题库原题' : 'From question bank'}
                  </button>
                )}
                <button
                  type="button"
                  className="study-primary"
                  disabled={retestBusy || skippingLesson}
                  data-testid="live-understood"
                  onClick={() => void run('understood')}
                >
                  {zh ? '本段已理解，继续' : 'Mark section understood & continue'}<ArrowRight size={15} />
                </button>
                {onNextTopic && (
                  <button
                    type="button"
                    className="study-secondary"
                    disabled={retestBusy || skippingLesson}
                    data-testid="live-next-topic"
                    onClick={onNextTopic}
                  >
                    {zh ? '下一节' : 'Next lesson'} <ArrowRight size={15} />
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="study-row tb-freedom-actions">
              <button
                type="button"
                className="study-primary"
                disabled={retestBusy || skippingLesson}
                data-testid="live-open-check"
                onClick={useAiFirst ? () => void run('generate') : openCurrent}
              >
                {useAiFirst ? (zh ? '出一道 AI 练习题' : 'Draw AI practice question') : (zh ? '出一道随堂练习' : 'Open inline exercise')}
                <ArrowRight size={15} />
              </button>
              {useAiFirst && !check.question_id && (
                <button
                  type="button"
                  className="study-quiet"
                  data-testid="live-open-local"
                  disabled={retestBusy || skippingLesson}
                  onClick={openCurrent}
                >
                  {zh ? '用本地题' : 'Use local check'}
                </button>
              )}
              {failedDraw === checkKey && generateButton}
              {(bankAction || (useAiFirst && check.question_id)) && (
                <button
                  type="button"
                  className="study-quiet"
                  data-testid="live-bank"
                  disabled={retestBusy || skippingLesson}
                  onClick={useAiFirst && check.question_id ? openCurrent : bankAction}
                >
                  {zh ? '抽题库原题' : 'From question bank'}
                </button>
              )}
              {onNextTopic && (
                <button
                  type="button"
                  className="study-secondary"
                  data-testid="live-next-topic"
                  disabled={retestBusy || skippingLesson}
                  onClick={onNextTopic}
                >
                  {zh ? '下一节' : 'Next lesson'} <ArrowRight size={15} />
                </button>
              )}
            </div>
          )
        )}

        {/* Inline Exercise Card inside thread (`.nw-card.nw-exercise-card`) */}
        {!activeRetest && (quickCheckOpen ? (
          <section
            className="nw-card nw-exercise-card live-check tb-quiz-stage study-prose nw-swap-in"
            key={`question:${checkKey}`}
            data-check-id={checkKey}
            data-testid="live-check"
            aria-busy={busy}
          >
            <header className="nw-exercise-head">
              <div className="flex flex-wrap items-center gap-2">
                <h3>{zh ? '随堂练习' : 'Inline exercise'}</h3>
                <span className="nw-evidence-badge" data-kind={usedAssistance ? 'assisted' : 'practice'}>
                  {usedAssistance ? (zh ? '已用辅助' : 'Assisted') : (zh ? '练习 · 不计独立掌握' : 'Practice only')}
                </span>
              </div>
              <CheckNavigation lang={lang} busy={busy} exit={exitCheck} next={nextCheckAction} bank={bankAction} />
              <div className="study-row">
                {effectiveScopeId && (
                  <button
                    type="button"
                    className="study-quiet"
                    onClick={() => setScratchOpen(v => !v)}
                    aria-expanded={scratchOpen}
                  >
                    <PenLine size={14} />{zh ? (scratchOpen ? '收起演草纸' : '演草纸') : (scratchOpen ? 'Hide scratchpad' : 'Scratchpad')}
                  </button>
                )}
                {check.source ? (
                  <VersionedCitePill
                    course={course}
                    scopeId={effectiveScopeId}
                    reference={check.source}
                    lang={lang}
                    onVerifiedOpen={openVerifiedCitation}
                  />
                ) : (
                  <button
                    type="button"
                    className="study-quiet"
                    onClick={() => openSourceGuarded(check.page_id, check.cite, check.stem)}
                  >
                    {check.kind === 'ai' ? (zh ? 'AI 变式题' : 'Adaptive check') : check.kind === 'recall' ? (zh ? '原文补空' : 'Recall') : check.kind === 'paper' ? (zh ? '真题' : 'Exam') : (zh ? '题库原题' : 'Question bank')}
                    {check.cite ? ` · ${formatReadableSourceLabel({ cite: check.cite }, lang)}` : ''}
                  </button>
                )}
              </div>
            </header>

            {localExhausted && (
              <div className="tb-local-exhausted" data-testid="live-local-exhausted" role="status">
                <p className="tb-exhausted-msg">
                  {zh
                    ? `本地题库共 ${localExhausted.poolCount} 道，已全部抽完。${localExhausted.warning ? `（${localExhausted.warning}）` : ''}你可以保留当前题、重做，或主动让 AI 根据原页出新题。`
                    : `All ${localExhausted.poolCount} local bank question(s) have been shown. Keep this question, redo it, or ask AI for a new one.`}
                </p>
                <div className="study-row">
                  <button type="button" className="study-secondary" data-testid="live-exhausted-keep" onClick={() => setLocalExhausted(null)}>
                    {zh ? '保留原题' : 'Keep current'}
                  </button>
                  <button
                    type="button"
                    className="study-secondary"
                    data-testid="live-exhausted-redo"
                    onClick={() => { setAnswerText(''); setLocalExhausted(null); }}
                  >
                    {zh ? '重做本题' : 'Redo question'}
                  </button>
                  <button
                    type="button"
                    className="study-primary"
                    data-testid="live-exhausted-ai"
                    disabled={busy}
                    onClick={() => {
                      setLocalExhausted(null);
                      if (textRouteSig) void run('generate');
                      else teacher.open();
                    }}
                  >
                    <Sparkles size={14} />{zh ? '主动用 AI 出新题' : 'Generate new with AI'}
                  </button>
                </div>
              </div>
            )}

            <StreamMarkdown content={check.stem} pages={pages} onOpenPage={openSourceGuarded} lang={lang} />
            {rows.length ? (
              <div className="live-options">
                {rows.map(r => (
                  <button
                    type="button"
                    className="study-secondary"
                    key={r.letter}
                    disabled={busy}
                    aria-pressed={answer === r.letter}
                    onClick={() => setAnswerText(r.letter)}
                  >
                    {r.label} {r.text}
                  </button>
                ))}
              </div>
            ) : check.options && <p className="whitespace-pre-wrap">{check.options}</p>}

            {/* The transcript is folded while answering. Keep only this check's feedback in view. */}
            {feedback && (
              <div className="nw-coach-note" role="status">
                <StreamMarkdown content={feedback.content} pages={pages} onOpenPage={openSourceGuarded} lang={lang} />
              </div>
            )}
            {reply?.kind === 'followup' && reply.id === last && reply.meta.check_id === checkKey && (
              <StreamMarkdown content={reply.content} pages={pages} onOpenPage={openSourceGuarded} lang={lang} />
            )}
            {streamPreview}

            {openAnswer && !online && (
              <div className="tb-notice">
                <p>{zh ? '简答题按原文要点由 AI 批改。可以先阅读，稍后联网补答。'
                  : 'AI checks this response against the source. Read on and return to submit when connected.'}</p>
                <button type="button" className="study-secondary" disabled={busy} onClick={enableCourseAI}>
                  {textRouteSig ? (zh ? '为本课启用 AI 追问与批改' : 'Enable course AI and grading') : (zh ? '连接 AI 老师' : 'Connect AI teacher')}
                </button>
                <button type="button" className="study-quiet" disabled={busy} onClick={() => void run('defer_open')}>
                  {zh ? '先读下去，稍后补答' : 'Read on, answer later'}
                </button>
              </div>
            )}

            <textarea
              data-testid="tutor-reply-input"
              autoFocus={!rows.length}
              rows={2}
              value={answer}
              maxLength={12000}
              aria-label={zh ? '随堂作答' : 'Class answer'}
              disabled={busy}
              onChange={e => setAnswerText(e.target.value, e.target.selectionStart ?? e.target.value.length)}
              onKeyDown={e => {
                if (isComposerEnterKey(e, true) && answer.trim() && (!openAnswer || online)) {
                  e.preventDefault();
                  void run('answer');
                }
              }}
              placeholder={zh ? '写出你的判断或计算过程…（Ctrl+Enter 提交）' : 'Your answer or working… (Ctrl+Enter to submit)'}
            />

            {scratchOpen && effectiveScopeId && (
              <div className="tb-scratch-wrap">
                <Suspense fallback={<small>{zh ? '正在打开演草纸…' : 'Opening scratchpad…'}</small>}>
                  <Scratchpad
                    key={`${effectiveScopeId}:check:${sid}:${checkKey}`}
                    scopeId={effectiveScopeId}
                    item={`live-${sid}-${checkKey}`}
                    version={checkKey}
                    lang={lang}
                  />
                </Suspense>
              </div>
            )}

            <div className="nw-exercise-actions study-between tb-answer-actions">
              <div className="study-row">
                <CheckHelp
                  lang={lang}
                  busy={busy}
                  tier={tutor.session.hint_tier}
                  canReveal={mode === 'free' || (tutor.session.hint_tier >= 2 && live.can_reveal)}
                  revealed={revealed}
                  run={(intent, tag) => void run(intent, tag)}
                />
                {mode === 'free' && (
                  <button type="button" className="study-quiet" data-testid="live-skip" disabled={busy} onClick={() => void run('skip')}>
                    {zh ? '跳过练习' : 'Skip check'}
                  </button>
                )}
              </div>
              <button
                type="button"
                className="study-primary"
                data-testid="tutor-submit-btn"
                disabled={!answer.trim() || busy || (openAnswer && !online)}
                onClick={() => void run('answer')}
              >
                {zh ? '提交作答' : 'Check answer'}<ArrowRight size={15} />
              </button>
            </div>
            {!busy && assessment}
          </section>
        ) : !busy && phase !== 'check' && (
          <div className="nw-card live-finish nw-swap-in" data-testid="live-result" data-assisted={usedAssistance || needsRemediation || undefined}>
            {phase !== 'listened' && assessment}
            <div className="study-between">
              <div className="tb-finish-summary">
                <strong>
                  <span className="nw-coach-avatar" data-pose={phase === 'listened' ? 'thinking' : 'cheer'} aria-hidden />
                  {phase === 'complete'
                    ? verifiedMastered
                      ? (zh ? '本节已独立掌握' : 'Verified mastery')
                      : (usedAssistance || needsRemediation)
                        ? (zh ? '借助提示答对 · 已完成本节' : 'Completed with hints')
                        : (zh ? '本节已学完 · 已加入复习' : 'Completed · added to review')
                    : phase === 'listened'
                      ? (zh ? '已读完 · 补答练习即可通过' : 'Read · finish checks to pass')
                      : (usedAssistance || needsRemediation)
                        ? (zh ? '借助提示答对 · 本段已通过' : 'Section passed with hints')
                        : (zh ? '本段已通过' : 'Section passed')}
                </strong>
                {phase !== 'listened' && (
                  <p className="study-caption tb-unified-mastery-note" data-testid="live-unified-mastery-note">
                    {verifiedMastered
                      ? (zh ? '已通过闭卷独立核验，本节状态为「已掌握」。' : 'Independent closed-book check passed.')
                      : (usedAssistance || needsRemediation)
                        ? (zh ? '本次借助了提示或中途纠错，已完成当前学习但暂不计为「独立掌握」（目录标为待补救）。要计为独立掌握，请稍后不看提示独立再做一道核验题（约 1 分钟）。'
                          : 'Answered with hints or a prior miss, so it is queued for remediation rather than verified mastery. Complete one closed-book check without hints (~1 min) to verify.')
                        : (zh ? '随堂练习已通过并加入复习计划；如需立刻计为「独立掌握」，可点击「闭卷独立核验」完成核验。'
                          : 'Lesson check passed and scheduled for review. Use “Closed-book retest” anytime to verify mastery.')}
                  </p>
                )}
                {phase === 'complete' && isCourseSequenceComplete && (
                  <p className="study-caption" data-testid="outline-sequence-complete">
                    <CheckCircle2 size={14} className="inline mr-1 text-[var(--good)]" />
                    {zh ? '已到达当前目录顺序末节，本轮课程目录已全部学完。' : 'Reached the final topic in your outline order — course complete.'}
                  </p>
                )}
              </div>
              <div className="study-row">
                {phase !== 'listened' && !verifiedMastered && (usedAssistance || needsRemediation) && (
                  <button
                    type="button"
                    className="study-secondary"
                    disabled={busy || retestBusy}
                    data-testid="live-verify-independent"
                    onClick={() => void run('retest')}
                  >
                    <ShieldCheck size={14} />{zh ? '不看提示再做一道' : 'Verify without hints'}
                  </button>
                )}
                {phase === 'complete' && (
                  <button type="button" className="study-secondary" disabled={busy} data-testid="live-replay" onClick={() => void run('replay')}>
                    {zh ? '再学一遍' : 'Revisit lesson'}
                  </button>
                )}
                {phase === 'listened' && (
                  <button type="button" className="study-secondary" disabled={busy} data-testid="live-retry" onClick={() => void run('retry')}>
                    {zh ? '补答' : 'Retry'} · {live.skipped.length}
                  </button>
                )}
                {phase === 'passed' ? (
                  <button type="button" className="study-primary" data-testid="live-next" disabled={busy} onClick={() => void run('next')}>
                    {zh ? '继续下一段' : 'Next section'} <ArrowRight size={15} />
                  </button>
                ) : onNextTopic && !isCourseSequenceComplete && (
                  <button
                    type="button"
                    className="study-primary"
                    data-testid="live-next-topic"
                    disabled={busy}
                    onClick={() => (live.exit_recall ? setLeaving(true) : onNextTopic())}
                  >
                    {zh ? '下一节' : 'Next lesson'} <ArrowRight size={15} />
                  </button>
                )}
              </div>
            </div>

            {phase === 'complete' && (onOpenAudioBrief || onOpenLanPairing) && (
              <div className="tb-contextual-after">
                <span className="study-caption">{zh ? '离开电脑前，也可以：' : 'Continue away from your desk:'}</span>
                {onOpenAudioBrief && (
                  <button type="button" className="study-quiet" data-testid="live-audio-brief" onClick={onOpenAudioBrief}>
                    <Headphones size={14} />{zh ? '听本课音频简报' : 'Listen to audio brief'}
                  </button>
                )}
                {onOpenLanPairing && (
                  <button type="button" className="study-quiet" onClick={onOpenLanPairing}>
                    <Smartphone size={14} />{zh ? '手机离线带走' : 'Take offline on phone'}
                  </button>
                )}
              </div>
            )}
          </div>
        ))}

        </div>
        {followUpComposer}
      </div>

      <PrismImageLightbox
        src={lightbox?.src ?? null}
        alt={lightbox?.alt}
        meta={lightbox?.meta}
        onClose={() => setLightbox(null)}
        lang={lang}
      />
    </CitationScope>
  );
}
