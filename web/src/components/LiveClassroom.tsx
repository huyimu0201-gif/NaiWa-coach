import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import {
  ArrowDown, ArrowRight, BookOpen, ChevronDown, Clock3, FileText,
  Headphones, MessageCircle, PenLine, Send, ShieldCheck, Smartphone, Sparkles, Square,
} from 'lucide-react';
import { apiPost, attachJobStream, startModelJob, studyApi, type JobHandle, type JobStreamCallbacks } from '@/lib/api';
import { CitationContext, CitationScope } from '@/lib/citationScope';
import { isVerifiedMastery, KNOWLEDGE_TYPE_META, STUDY_STATE_META } from '@/lib/i18n';
import { liveTurnGroups, livePacer, unsavedStream, type LiveIntent } from '@/lib/liveClass';
import {
  createStreamScrollState, onStreamContentGrowth, onStreamUserScroll, resumeStreamFollow,
  type StreamScrollState,
} from '@/lib/streamStability';
import { choiceRows, submitKey } from '@/lib/studyFlow';
import { isUnusableVerification, useVerificationDraft, verificationFeedback } from '@/lib/verificationDraft';
import type {
  CoachMode, ConceptSummary, Lang, PageRecord, SettingsConfig, StudyIntake, TutorResponse, TutorTurn,
  VerificationCheck, VerificationSubmitResult,
} from '@/lib/types';
import { useStore, type createStore } from '@/lib/workspaceStore';
import { useTeacher } from '@/lib/teacher';
import { CheckHelp, CheckNavigation, StudyFeedback, StudyIntakeEditor } from './StudyControls';
import { ConnectionRecovery } from './preferences/ConnectionRecovery';
import { destination, hasModel } from './preferences/modelPrivacy';
import { StreamMarkdown } from './ui/StreamMarkdown';
import { UnverifiedReply } from './ui/UnverifiedReply';
import { toast } from './ui/sonner';
import '@/styles/live-class.css';

const Scratchpad = lazy(() => import('./canvas/Scratchpad'));

type Props = {
  tutor: TutorResponse;
  scopeId?: string;
  pages: PageRecord[];
  mode: CoachMode;
  settings: SettingsConfig | null;
  lang: Lang;
  draft: ReturnType<typeof createStore<string>>;
  onResult: (result: TutorResponse) => void;
  onOpenPage: (id: number, cite?: string, quote?: string) => void;
  onNextTopic?: () => void;
  onSettings: () => void;
  onCheckingChange?: (checking: boolean) => void;
  onLiveActivityChange?: (active: boolean) => void;
  onIntakeSaved?: (intake: StudyIntake) => void;
  studyStatus?: Pick<ConceptSummary, 'study_state' | 'in_remediation' | 'verified_mastery'>;
  onOpenLanPairing?: () => void;
  onOpenAudioBrief?: () => void;
  onVerifiedOrSkipped?: () => void;
};

type VerificationDraft = {
  check: VerificationCheck;
  answer: string;
  closedBook: boolean;
  usedHint: boolean;
  peeked: boolean;
  uncertain: boolean;
  guessed: boolean;
};

function pageScrollMetrics(streamEnd: HTMLElement | null) {
  const root = document.scrollingElement ?? document.documentElement;
  return {
    scrollTop: root.scrollTop,
    scrollHeight: streamEnd ? streamEnd.getBoundingClientRect().bottom + root.scrollTop : root.scrollHeight,
    clientHeight: root.clientHeight,
  };
}

export function LiveClassroom({
  tutor, scopeId = '', pages, mode, settings, lang, draft, onResult,
  onOpenPage, onNextTopic, onSettings, onCheckingChange, onOpenLanPairing,
  onOpenAudioBrief, onVerifiedOrSkipped, onLiveActivityChange, onIntakeSaved, studyStatus,
}: Props) {
  const live = tutor.live!;
  const { id: sid, course, concept_id: conceptId, current_step: step } = tutor.session;
  const { check, phase, sections } = live;
  const zh = lang === 'zh';
  const last = tutor.turns.at(-1)?.id;
  const checkKey = check.check_id;
  const [recallAnswer, setRecallAnswer] = useState('');
  const [recallMiss, setRecallMiss] = useState(false);
  const answer = useStore(draft);

  const [question, setQuestion] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [savingPlan, setSavingPlan] = useState(false);
  const busy = streaming || savingPlan;
  const [preview, setPreview] = useState('');
  const [interrupted, setInterrupted] = useState('');
  const [notice, setNotice] = useState('');
  const [approved, setApproved] = useState('');
  const [localOnly, setLocalOnly] = useState(false);
  const [localExhausted, setLocalExhausted] = useState<{ poolCount: number; warning?: string } | null>(null);
  const [scratchOpen, setScratchOpen] = useState(false);
  const [openedCheck, setOpenedCheck] = useState<string | null>(null);
  const [failedDraw, setFailedDraw] = useState<string | null>(null);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const questionInputRef = useRef<HTMLTextAreaElement>(null);
  const activeSeqRef = useRef(0);
  const [verification, saveVerification] = useVerificationDraft<VerificationDraft>(['lesson', scopeId || course, conceptId]);
  const verifyCheck = verification?.check ?? null;
  const [leaving, setLeaving] = useState(false);
  const recall = !verifyCheck && (live.recall || (leaving && live.exit_recall));
  const quickCheckOpen = !verifyCheck && !recall && phase === 'check' && openedCheck === checkKey;
  const openAfterDraw = useRef(false);
  function exitCheck() {
    openAfterDraw.current = false;
    setOpenedCheck(null);
    setScratchOpen(false);
    anchor.current?.scrollIntoView({ block: 'start' });
  }
  useEffect(() => {
    if (!quickCheckOpen) return;
    function escape(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.key !== 'Escape') return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      exitCheck();
    }
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [quickCheckOpen]);
  const openAnswer = check.format === 'short_answer';
  const verifyAnswer = verification?.answer ?? '';
  function amendVerification(changes: Partial<VerificationDraft>) {
    saveVerification(current => current && { ...current, ...changes });
  }
  const [verifyUnavailableReason, setVerifyUnavailableReason] = useState('');
  const [verifyResult, setVerifyResult] = useState<VerificationSubmitResult | null>(null);
  const [skippingLesson, setSkippingLesson] = useState(false);
  const [deferred, setDeferred] = useState(false);

  // Streaming scroll lock state (never steal user scroll position)
  const scrollState = useRef<StreamScrollState>(createStreamScrollState());
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const streamEndRef = useRef<HTMLDivElement>(null);
  const streamStartRef = useRef<HTMLElement>(null);

  const teacher = useTeacher();
  const [connectionError, setConnectionError] = useState<{ error: unknown; code?: string } | null>(null);
  const route = teacher.configured && settings && hasModel(settings, 'reasoning')
    ? JSON.stringify([destination(settings, 'reasoning', lang), settings.reasoning_provider || settings.core,
      settings.reasoning_model || settings.core_model]) : '';
  const online = Boolean(route && route === approved);
  const active = useRef<{ handle?: JobHandle; pacer: ReturnType<typeof livePacer>; controller: AbortController } | null>(null);
  const mounted = useRef(false);
  const anchor = useRef<HTMLDivElement>(null);
  const resultRef = useRef(onResult);
  resultRef.current = onResult;

  const { previous, teaching, feedback, discussion, revealed } = liveTurnGroups(tutor.turns, step, checkKey);
  const [selfAssessment, setSelfAssessment] = useState(live.feedback);
  const rows = choiceRows(check.options || '');
  const verifyRows = verifyCheck ? choiceRows(verifyCheck.options || '') : [];
  const recallRows = recall ? choiceRows(recall.options || '') : [];
  const inQuizState = Boolean(verifyCheck || recall || quickCheckOpen);
  const latestTurn = useRef(last);
  latestTurn.current = last;

  useEffect(() => {
    setOpenedCheck(open => open === checkKey ? open : null);
    setQuestion('');
    setLocalExhausted(null);
    setScratchOpen(false);
    setVerifyResult(null);
    setVerifyUnavailableReason('');
    setDeferred(false);
    setNotice('');
  }, [sid, step, checkKey]);

  useEffect(() => {
    if (!streaming) {
      setElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [streaming]);

  useEffect(() => {
    setRecallAnswer('');
    setRecallMiss(false);
  }, [recall ? recall.id : undefined]);

  // Notify TutorView about State C (quiet check / independent verification)
  useEffect(() => {
    onCheckingChange?.(inQuizState);
  }, [inQuizState, onCheckingChange]);

  useEffect(() => {
    onLiveActivityChange?.(busy);
  }, [busy, onLiveActivityChange]);

  useEffect(() => () => {
    onCheckingChange?.(false);
    onLiveActivityChange?.(false);
  }, [onCheckingChange, onLiveActivityChange]);

  // Scroll-lock listener: user upward scroll immediately stops auto-follow
  useEffect(() => {
    if (!streaming) {
      scrollState.current = createStreamScrollState();
      setShowJumpLatest(false);
      return;
    }
    const metrics = pageScrollMetrics(streamEndRef.current);
    const streamTop = streamStartRef.current?.getBoundingClientRect().top ?? 0;
    scrollState.current = {
      ...createStreamScrollState(),
      autoFollow: streamTop < metrics.clientHeight,
      showJumpLatest: streamTop >= metrics.clientHeight,
      lastScrollTop: metrics.scrollTop,
    };
    setShowJumpLatest(scrollState.current.showJumpLatest);
    const handleScroll = () => {
      const next = onStreamUserScroll(scrollState.current, pageScrollMetrics(streamEndRef.current), true);
      scrollState.current = next;
      setShowJumpLatest(next.showJumpLatest);
    };
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, [streaming]);

  // Follow streaming content ONLY while autoFollow is true
  useEffect(() => {
    if (!busy || !preview) return;
    const metrics = pageScrollMetrics(streamEndRef.current);
    const { state: next, shouldScrollToBottom } = onStreamContentGrowth(scrollState.current, metrics, true);
    scrollState.current = next;
    setShowJumpLatest(next.showJumpLatest);
    if (shouldScrollToBottom) {
      streamEndRef.current?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      scrollState.current.lastScrollTop = pageScrollMetrics(streamEndRef.current).scrollTop;
    }
  }, [busy, preview]);

  function jumpToLatest() {
    streamEndRef.current?.scrollIntoView({ block: 'end', behavior: 'instant' });
    scrollState.current = resumeStreamFollow(pageScrollMetrics(streamEndRef.current));
    setShowJumpLatest(false);
  }

  function listen(intent?: LiveIntent, submitted?: string, useModel = true) {
    const instant = window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
      document.documentElement.dataset.prismMotion === 'off';
    const seq = ++activeSeqRef.current;
    const job: NonNullable<typeof active.current> = {
      controller: new AbortController(), pacer: livePacer(setPreview, instant),
    };
    active.current = job;
    setStreaming(true);
    setElapsedSec(0);
    setConnectionError(null);
    setPreview('');
    setInterrupted('');
    setNotice('');
    const isCurrent = () => mounted.current && active.current === job && activeSeqRef.current === seq && !job.controller.signal.aborted;
    function settle(result?: TutorResponse) {
      const text = job.pacer.text();
      job.pacer.clear();
      if (!isCurrent()) return false;
      active.current = null;
      setStreaming(false);
      setPreview('');
      setInterrupted(unsavedStream(text, result));
      return true;
    }
    function keepCurrentCheck() {
      setFailedDraw(checkKey);
      if (openAfterDraw.current && check.kind !== 'reading') setOpenedCheck(checkKey);
    }
    const callbacks: JobStreamCallbacks<TutorResponse> = {
      onDelta: chunk => { if (isCurrent()) job.pacer.push(chunk); },
      onDone: result => job.pacer.finish(() => {
        const wasFollowing = scrollState.current.autoFollow;
        if (!settle(result)) return;
        if (!result?.session || !result.live || result.session.id !== sid || result.session.course !== course) {
          setNotice(zh ? '本节状态已变更，正在重新读取。' : 'Refreshing the lesson.');
          void refresh();
          return;
        }
        // Keep the composer open and don't erase a second question typed during generation.
        if (intent === 'ask' && !result.keep_draft && !result.partial && !result.error_code) {
          setQuestion(current => current.trim() === submitted ? '' : current);
        }
        const changed = result.session.current_step !== step || result.live.check.check_id !== checkKey;
        if (result.recall_miss) { setRecallMiss(true); setRecallAnswer(''); }
        if ((intent === 'answer' && !result.keep_draft) || changed || intent === 'replay') draft.set('');
        if (intent === 'answer' || intent === 'replay' || intent === 'hint') setVerifyResult(null);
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
          }
          else if (result.live.phase !== 'check') setOpenedCheck(null);
        }
        if (!result.local_exhausted && (result.error_code || (useModel && result.provider === 'offline' && result.warning))) {
          if (result.provider === 'offline' && result.error_code !== 'schema_parse') setApproved('');
          setConnectionError({ error: result.warning, code: result.error_code });
        }
        resultRef.current(result);
        if (leaving && intent?.startsWith('recall_') && !result.recall_miss) {
          setLeaving(false);
          onNextTopic?.();
          return;
        }
        if (changed || result.live.recall || (intent?.startsWith('recall_') && wasFollowing)) {
          anchor.current?.scrollIntoView({ block: 'start' });
        }
      }),
      onCancelled: () => { if (settle()) setNotice(zh ? '已停止，保留在上一轮进度。' : 'Stopped at your last saved turn.'); },
      onError: (err, result) => {
        if (!settle()) return;
        if (intent === 'generate') keepCurrentCheck();
        const raw = result?.raw_output;
        if (raw) setInterrupted(streamed => !streamed || raw.includes(streamed) ? raw
          : streamed.includes(raw) ? streamed : [streamed, raw].join('\n\n'));
        if (result?.error_code || useModel) {
          setConnectionError({ error: err, code: result?.error_code });
        } else setNotice(zh ? '本次请求未完成，已保留草稿。' : 'Request incomplete. Your draft is safe.');
        void refresh();
      },
    };
    return { job, callbacks };
  }

  async function refresh() {
    const result = await apiPost<TutorResponse>('tutor_state', { course, session_id: sid }).catch(() => null);
    if (mounted.current && !active.current && result?.live && result.session.id === sid &&
        (result.turns.at(-1)?.id ?? 0) > (latestTurn.current ?? 0)) resultRef.current(result);
  }

  useEffect(() => {
    mounted.current = true;
    let retired = false;
    const controller = new AbortController();
    void apiPost<{ jobs: Array<{ job: string }> }>('active_jobs', { task: 'tutor_live', course, session_id: sid }, undefined, controller.signal)
      .then(({ jobs }) => {
        if (retired || active.current || latestTurn.current !== last) return;
        if (!jobs.length) return refresh();
        const { job, callbacks } = listen();
        job.handle = attachJobStream(jobs[0].job, callbacks, { course, signal: job.controller.signal });
      }).catch(() => {});
    return () => {
      retired = true;
      controller.abort();
      mounted.current = false;
      active.current?.controller.abort();
      active.current?.handle?.close();
      active.current?.pacer.clear();
      active.current = null;
    };
  }, [course, sid]);

  async function run(intent: LiveIntent, choice?: string) {
    if (active.current || verifyCheck || verifyBusy || skippingLesson || !last || latestTurn.current !== last) return;
    const message = (intent === 'ask' ? choice ?? question : intent === 'answer' ? answer :
      intent === 'recall_answer' ? choice ?? recallAnswer : '').trim();
    openAfterDraw.current = intent === 'generate' || intent === 'bank';
    const activating = intent === 'teach' || intent === 'generate' ||
      (!!route && !localOnly && ['example', 'simplify', 'expand', 'ask'].includes(intent));
    if (activating && !teacher.request()) return;
    const useModel = (online || (activating && Boolean(route))) &&
      !['understood', 'defer_open', 'reveal', 'bank'].includes(intent) &&
      !(check.kind === 'ai' && (intent === 'hint' || (intent === 'answer' && !openAnswer))) &&
      (!intent.startsWith('recall_') || live.pending_teach);
    if (activating) { setApproved(route); setLocalOnly(false); }
    const payload = { course, session_id: sid, last_turn_id: last, check_id: checkKey, intent, lang, defer_check: true,
      ...(recall && { recall_id: recall.id }), ...(message && { message }),
      ...(quickCheckOpen && intent === 'ask' && { on_check: true }),
      ...(intent === 'hint' && choice && { mistake_tag: choice }) };
    const { job, callbacks } = listen(intent, message, Boolean(useModel));
    const { signal } = job.controller;
    try {
      if (!useModel) {
        const result = await apiPost<TutorResponse>('tutor_live', payload, undefined, signal);
        if (!signal.aborted) callbacks.onDone!(result);
      } else {
        const handle = await startModelJob<TutorResponse>('tutor_live', payload, callbacks, { signal });
        job.handle = handle;
        if (active.current !== job || signal.aborted) {
          handle.close();
          void handle.cancel().catch(() => {});
        }
      }
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) return;
      callbacks.onError!(error instanceof Error ? error : new Error(String(error)));
    }
  }

  function stop() {
    const job = active.current;
    if (!job) return;
    // Immediately unlock UI and invalidate sequence so any late stream/response is discarded.
    activeSeqRef.current++;
    active.current = null;
    const partialText = job.pacer.text();
    job.pacer.clear();
    job.controller.abort();
    job.handle?.close();
    setStreaming(false);
    setElapsedSec(0);
    setPreview('');
    if (partialText.trim()) setInterrupted(partialText);
    setNotice(zh ? '已停止生成，保留在上一轮进度。' : 'Stopped at your last saved turn.');
    if (job.handle) void job.handle.cancel().catch(() => {});
  }

  async function savePlan(changes: Partial<StudyIntake>, repace: boolean) {
    if (busy || active.current || verifyCheck || verifyBusy || skippingLesson) return;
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
    // Saving is local. Only a separate, explicit action sends an AI request.
    if (repace && route && !localOnly && !recall) {
      await run('ask', zh ? '请按我刚调整的可用时间、基础和目标重新安排重点，接着讲最需要补的部分。'
        : 'Use my revised time, baseline and goal to reprioritize this lesson. Continue with the most important gap.');
    }
  }

  // v6.2: "我应该会，直接考我" — synchronous tutor_live intent=test_me (never prefetched!)
  async function startTestMe() {
    if (verifyCheck || verifyBusy || busy || skippingLesson) return;
    setVerifyBusy(true);
    setVerifyUnavailableReason('');
    setVerifyResult(null);
    try {
      const res = await studyApi.tutorTestMe(course, conceptId);
      if (!res.available || !res.check) {
        setVerifyUnavailableReason(
          res.reason === 'no_unseen_verifiable_question'
            ? (zh ? '本节暂无未见核验题，可直接跟随板书讲解或完成随堂抽查。' : 'No unseen verifiable question available for this topic yet.')
            : (res.reason || (zh ? '当前暂不可直接考核。' : 'Direct check unavailable.')),
        );
        return;
      }
      saveVerification({ check: res.check, answer: '', closedBook: true, usedHint: false, peeked: false, uncertain: false, guessed: false });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setVerifyBusy(false);
    }
  }

  async function submitVerification(skip = false) {
    if (!verification || verifyBusy) return;
    if (!skip && !verifyAnswer.trim()) return;
    setVerifyBusy(true);
    try {
      const res = await studyApi.verificationSubmit(course, skip
        ? { token: verification.check.token, skip: true }
        : {
          token: verification.check.token,
          answer: verifyAnswer.trim(),
          closed_book: verification.closedBook,
          used_hint: verification.usedHint,
          peeked_answer: verification.peeked,
          uncertain: verification.uncertain,
          guessed: verification.guessed,
        });
      setVerifyResult(res);
      saveVerification(null);
      onVerifiedOrSkipped?.();
    } catch (err) {
      if (isUnusableVerification(err)) {
        saveVerification(null);
        setVerifyUnavailableReason(zh ? '此核验题已提交或来源已更新，可以重新取题。' : 'This check was submitted or its source changed. You can draw another item.');
      } else toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setVerifyBusy(false);
    }
  }

  async function handleSkipLesson() {
    if (skippingLesson || deferred || busy || verifyBusy || verifyCheck) return;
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

  // Opening a source citation during active independent verification consumes closed-book / unseen eligibility
  function openSourceGuarded(pageId: number, cite?: string, quote?: string) {
    if (verifyCheck) {
      amendVerification({ closedBook: false, usedHint: true });
      toast.warning(zh ? '核验已记为参阅作答。' : 'This verification is now marked as assisted.');
    }
    onOpenPage(pageId, cite, quote);
  }

  function renderTextbookSection(t: TutorTurn) {
    return (
      <section className={`tb-section study-prose${t.kind === 'hint' ? ' nw-coach-note' : ''}`} key={t.id} data-kind={t.kind}>
        {t.kind === 'teach' && <p className="tb-note-label">
          {t.meta.provider && t.meta.provider !== 'offline' ? (zh ? 'AI 讲解' : 'AI explanation')
            : (zh ? '本地离线讲义' : 'Offline handout')}
        </p>}
        {t.meta.followup === true && t.role === 'user' && <p className="tb-note-label">{zh ? '你的追问' : 'Your question'}</p>}
        {t.kind === 'followup' && t.role === 'assistant' && <p className="tb-note-label">
          {t.meta.provider === 'offline' ? (zh ? '本地参考' : 'Local guidance') : (zh ? 'AI 解答' : 'AI answer')}
        </p>}
        {t.kind === 'hint' && <p className="tb-note-label"><span className="nw-coach-avatar" data-pose="thinking" aria-hidden="true" />{zh ? '提示' : 'Hint'} {tutor.session.hint_tier}/2</p>}
        {t.kind === 'reveal' && <p className="tb-note-label">{zh ? '点评与解析' : 'Feedback'}</p>}
        <StreamMarkdown content={t.content} pages={pages} onOpenPage={openSourceGuarded} lang={lang} />
      </section>
    );
  }

  const strategy = live.strategy;
  const strategyMeta = strategy?.knowledge_type ? KNOWLEDGE_TYPE_META[strategy.knowledge_type] : null;
  const strategyLabel = strategyMeta
    ? (zh ? (strategy?.label && /[\u4e00-\u9fff]/.test(strategy.label) ? strategy.label : strategyMeta.zh) : strategyMeta.en)
    : null;
  const verifiedMastered = isVerifiedMastery(verifyResult?.verified_mastery ?? live.verified_mastery ?? studyStatus?.verified_mastery);
  const studyState = verifiedMastered ? 'verified'
    : (deferred || verifyResult || (live.in_remediation ?? studyStatus?.in_remediation)) ? 'remedial'
    : studyStatus?.study_state ?? live.study_state;
  const studyStateLabel = studyState && STUDY_STATE_META[studyState] ? STUDY_STATE_META[studyState][lang] : null;
  const cram = live.study_mode === 'cram';
  const sectionHeading = zh ? sections[step - 1] : cram ? 'Exam priorities' : ['Intuition & definition', 'Worked example', 'Common pitfalls'][step - 1];
  const depth = { deep: ['细讲', 'In depth'], standard: ['精讲', 'Standard'], brief: ['速览', 'Concise'] }[live.depth][zh ? 0 : 1];

  const generateButton = route && !localOnly && live.can_generate && check.kind !== 'ai' && (
    <button type="button" className="study-secondary" disabled={verifyBusy || skippingLesson || busy}
      data-testid="live-generate" onClick={() => void run('generate')}>
      <Sparkles size={15} />{zh ? '根据原文出一道 AI 随堂题' : 'Generate an adaptive check'}
    </button>
  );
  const hasAnotherBankItem = live.can_draw_bank ?? (live.bank_size > (check.question_id ? 1 : 0));
  const bankAction = hasAnotherBankItem ? () => void run('bank') : undefined;
  const openCurrent = () => { setOpenedCheck(checkKey); };
  const useAiFirst = Boolean(route && !localOnly && live.can_generate && failedDraw !== checkKey && check.kind !== 'ai' && !tutor.session.hint_tier &&
    !tutor.turns.some(t => t.meta.check_id === checkKey && t.meta.phase === 'answer'));
  const lowConfidenceHandout = teaching.some(
    t => (!t.meta.provider || t.meta.provider === 'offline') &&
      (t.content.includes('暂未提炼到可靠要点') || t.content.includes('No reliable points extracted') || t.content.includes('原页无可提取文字')),
  );
  const usedAssistance = Boolean(
    tutor.session.hint_tier > 0 ||
    revealed ||
    tutor.turns.some(
      t => t.step === step && (t.kind === 'hint' || t.meta.phase === 'solution' || t.meta.assisted === true),
    ),
  );
  const needsRemediation = Boolean(!verifiedMastered && (live.in_remediation ?? studyStatus?.in_remediation));
  const nextCheckAction = check.kind === 'ai'
    ? (route && !localOnly && live.can_generate ? () => void run('generate') : undefined)
    : hasAnotherBankItem
      ? () => void run('bank')
      : (live.bank_size > 0 || (route && !localOnly && live.can_generate))
        ? () => setLocalExhausted({ poolCount: live.bank_size })
        : undefined;

  const intake = <StudyIntakeEditor lang={lang} saved={live.intake} busy={busy || verifyBusy || skippingLesson}
    canRepace={Boolean(route && !localOnly && !recall)} onSave={savePlan} />;
  const discussionBody = discussion.length > 0 && (
    <details key={discussion.at(-1)?.id} className="tb-inline-qa" open>
      <summary><MessageCircle size={14} />{zh ? '本段讨论' : 'Discussion'}</summary>
      <div className="tb-qa-list">
        {discussion.map(t => (
          <div key={t.id} className="tb-qa-item" data-role={t.role}>
            <span className="tb-qa-who">{t.role === 'user' ? (zh ? '你的追问' : 'You')
              : t.meta.provider === 'offline' ? (zh ? '本地参考' : 'Local guidance') : (zh ? 'AI 解答' : 'AI answer')}</span>
            <StreamMarkdown content={t.content} pages={pages} onOpenPage={openSourceGuarded} lang={lang} />
          </div>
        ))}
      </div>
    </details>
  );
  const thinkingLabel = preview
    ? (zh ? '正在板书讲解…' : 'Writing notes…')
    : (zh ? '正在思考中…' : 'Thinking…');
  const elapsedLabel = elapsedSec >= 2
    ? (zh ? `已等待 ${elapsedSec} 秒` : `${elapsedSec}s elapsed`)
    : '';
  const followUp = (
    <section className="tb-prism-composer" data-testid="live-prism-composer" data-streaming={streaming || undefined}>
      <div className="tb-composer-head">
        <button
          type="button"
          className="study-quiet tb-composer-focus"
          data-testid="live-ask"
          onClick={() => {
            questionInputRef.current?.focus();
            questionInputRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
          }}
        >
          <MessageCircle size={14} />
          {quickCheckOpen
            ? route && !localOnly ? (zh ? '让 AI 帮我分析这道题' : 'Ask AI about this question') : (zh ? '追问这道题' : 'Ask about this question')
            : (zh ? '向老师随时追问' : 'Ask the teacher')}
        </button>
        {!quickCheckOpen && (
          <div className="tb-prism-chips" role="group" aria-label={zh ? '快捷追问' : 'Quick follow-ups'}>
            <button type="button" className="tb-prism-chip" data-testid="live-simplify" disabled={busy} onClick={() => void run('simplify')}>
              {zh ? '换个说法' : 'Explain another way'}
            </button>
            <button type="button" className="tb-prism-chip" data-testid="live-example" disabled={busy} onClick={() => void run('example')}>
              {zh ? '举个例子' : 'Show an example'}
            </button>
            <button type="button" className="tb-prism-chip" data-testid="live-expand" disabled={busy} onClick={() => void run('expand')}>
              {zh ? '展开细讲' : 'Explain in depth'}
            </button>
          </div>
        )}
      </div>
      <form className="tb-ask-form" onSubmit={e => {
        e.preventDefault();
        if (!busy && question.trim()) void run('ask');
      }}>
        <textarea
          ref={questionInputRef}
          rows={2}
          value={question}
          aria-label={zh ? '原地追问' : 'Inline question'}
          data-testid="live-question-input"
          placeholder={quickCheckOpen ? (zh ? '哪一步卡住了？Enter 发送，Shift+Enter 换行…' : 'Where did you get stuck? Enter to send…')
            : (zh ? '随时追问不懂的地方，或调整重点和节奏…（Enter 发送，Shift+Enter 换行）' : 'Ask a question or adjust the pace… (Enter to send, Shift+Enter for newline)')}
          onKeyDown={e => { if (submitKey(e, false)) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }}
          onChange={e => setQuestion(e.target.value)}
        />
        <div className="tb-ask-actions">
          {streaming ? (
            <button type="button" className="tb-stop-btn" data-testid="live-composer-stop" onClick={stop}>
              <Square size={13} />{zh ? '停止' : 'Stop'}
            </button>
          ) : (
            <button type="submit" className="study-primary tb-send-btn" disabled={busy || !question.trim()} data-testid="live-question-send">
              <Send size={14} />{zh ? '提问' : 'Ask'}
            </button>
          )}
        </div>
      </form>
      <div className="tb-composer-foot">
        {streaming ? (
          <span className="tb-thinking-status" role="status" data-testid="live-thinking-status">
            <span className="nw-aperture nw-aperture--sm" data-state="active" aria-hidden="true">
              <span className="nw-aperture-halo" />
              <span className="nw-aperture-ring" />
              <span className="nw-aperture-core" />
              <span className="nw-aperture-iris" />
            </span>
            <span>{thinkingLabel}{elapsedLabel ? ` · ${elapsedLabel}` : ''}</span>
            {elapsedSec >= 20 && (
              <span className="tb-thinking-slow">
                {zh ? ' · 响应较慢，可随时点「停止」取消' : ' · Taking longer than usual, click Stop anytime'}
              </span>
            )}
          </span>
        ) : (!route || localOnly) ? (
          <small className="study-caption">
            {zh ? '当前只查本地讲义。' : 'Using the offline handout. '}
            <button type="button" className="study-quiet" disabled={busy}
              onClick={() => { if (route && teacher.request()) { setApproved(route); setLocalOnly(false); } else teacher.open(); }}>
              {zh ? '开启 AI 追问' : 'Enable AI follow-ups'}
            </button>
          </small>
        ) : (
          <small className="study-caption">
            {zh ? 'Enter 发送 · Shift+Enter 换行' : 'Enter to send · Shift+Enter for newline'}
          </small>
        )}
      </div>
    </section>
  );
  const assessment = <StudyFeedback key={checkKey} course={course} conceptId={conceptId}
    lang={lang} saved={selfAssessment} onChange={value => { setSelfAssessment(value); onVerifiedOrSkipped?.(); }} />;
  const recovery = <>
    {connectionError || tutor.error_code
      ? <ConnectionRecovery lang={lang} error={connectionError?.error ?? tutor.warning}
        errorCode={connectionError?.code ?? tutor.error_code} onRecover={onSettings} />
      : (notice || tutor.warning) && <p className="study-caption tb-notice" role="status">{notice || tutor.warning}</p>}
    {tutor.raw_output && <div data-testid="live-raw">
      <UnverifiedReply text={tutor.raw_output} lang={lang} expanded={tutor.partial} />
    </div>}
    {interrupted && <details className="study-details tb-raw" data-testid="live-interrupted" open>
      <summary><ChevronDown size={14} />{zh ? '已收到的内容 · 未写入课堂记录' : 'Received text · not saved to the lesson'}</summary>
      <pre>{interrupted}</pre>
    </details>}
  </>;
  const textbookBody = (
    <div className="tb-board" data-testid="live-transcript">
      {teaching.map(renderTextbookSection)}
      {phase !== 'check' && feedback && (
        <div className="tb-check-feedback" data-testid="live-feedback">
          <strong>{check.stem}</strong>
          {check.options && <p className="whitespace-pre-wrap">{check.options}</p>}
          {renderTextbookSection(feedback)}
        </div>
      )}

      {/* Subtle end-of-section source citations */}
      {live.sources.length > 0 && (
        <footer className="tb-citations" data-testid="live-sources">
          <span className="tb-cite-label"><BookOpen size={13} />{zh ? '原页出处' : 'Sources'}</span>
          {live.sources.map(s => (
            <button
              type="button"
              key={s.page_id}
              className="tb-cite-btn"
              onClick={() => openSourceGuarded(s.page_id, s.cite, s.quote.slice(0, 72))}
            >
              <FileText size={12} />{s.cite}
            </button>
          ))}
        </footer>
      )}

      {!quickCheckOpen && discussionBody}
    </div>
  );

  const streamPreview = streaming && (
    <section className="tb-stream study-prose" data-testid="live-stream" ref={streamStartRef}>
      <div className="tb-stream-bar">
        <span className="study-caption" role="status">
          <span className="nw-aperture nw-aperture--sm" data-state="active" aria-hidden="true">
            <span className="nw-aperture-halo" />
            <span className="nw-aperture-ring" />
            <span className="nw-aperture-core" />
            <span className="nw-aperture-iris" />
          </span>
          {thinkingLabel}{elapsedLabel ? ` · ${elapsedLabel}` : ''}
        </span>
        <button type="button" className="study-quiet tb-stop-btn" data-testid="live-stop" onClick={stop}>
          <Square size={13} />{zh ? '停止' : 'Stop'}
        </button>
      </div>
      <StreamMarkdown streaming content={preview} pages={pages} onOpenPage={openSourceGuarded} lang={lang} />
      <div ref={streamEndRef} className="h-px" aria-hidden />
    </section>
  );

  if (recall) {
    return (
      <div className="live-class tb-article" data-testid="live-class" data-state-c data-keep-desktop ref={anchor}>
        {intake}
        {recovery}
        <section className="tb-recall study-prose" data-testid="mistake-recall" aria-busy={busy}>
          <div className="study-between">
            <h3>{zh ? '课前错点回想' : 'Quick Mistake Recall'}</h3>
            <span className="study-caption">10–20 {zh ? '秒' : 's'} · {zh ? recall.label : recall.tag.replaceAll('_', ' ')}</span>
          </div>
          <StreamMarkdown content={recall.stem} lang={lang} />
          {recallRows.length ? (
            <div className="live-options">
              {recallRows.map(r => <button type="button" key={r.letter} className="study-secondary"
                disabled={busy} onClick={() => void run('recall_answer', r.letter)}>{r.label} {r.text}</button>)}
            </div>
          ) : (
            <form className="tb-ask-form" onSubmit={e => {
              e.preventDefault();
              if (recallAnswer.trim()) void run('recall_answer');
            }}>
              <input type="text" className="flex-1" aria-label={zh ? '回想作答' : 'Recall answer'} maxLength={500}
                value={recallAnswer} disabled={busy} onChange={e => setRecallAnswer(e.target.value)} />
              <button type="submit" className="study-primary" disabled={busy || !recallAnswer.trim()}>
                {zh ? '确认' : 'Check'}
              </button>
            </form>
          )}
          {recallMiss && <p className="study-caption" role="status">
            {zh ? '再想想。' : 'Try again. '}{recall.cue}
          </p>}
          <button type="button" className="study-quiet" data-testid="recall-skip" disabled={busy}
            onClick={() => void run('recall_skip')}>
            {zh ? '我记得了，开始讲解' : 'I remember, start teaching'}<ArrowRight size={14} />
          </button>
        </section>
        {streamPreview}
      </div>
    );
  }

  return (
    <CitationScope course={course} onOpenPage={openSourceGuarded}>
    <div className="live-class tb-article" data-testid="live-class" data-state-c={inQuizState || undefined} ref={anchor}
      data-keep-desktop={inQuizState || Boolean(question.trim()) || busy || Boolean(interrupted) || undefined}>
      {/* Minimal textbook chapter header */}
      <header className="tb-header">
        <div className="tb-header-top">
          <div className="tb-meta-line">
            <span className="live-part">{String(step).padStart(2, '0')} / {String(sections.length).padStart(2, '0')}</span>
            <span className="tb-dot" aria-hidden>·</span>
            <span>{cram ? (zh ? '冲刺' : 'Cram') : depth}</span>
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
            {!verifyCheck && (
              <button
                type="button"
                className="study-quiet"
                data-testid="live-test-me"
                disabled={busy || verifyBusy || skippingLesson}
                onClick={() => void startTestMe()}
              >
                <ShieldCheck size={15} />
                {zh ? '我应该会，直接考我' : 'Test me directly'}
              </button>
            )}
            {!verifyCheck && phase !== 'complete' && (
              <button
                type="button"
                className="study-quiet"
                data-testid="live-skip-lesson"
                disabled={busy || skippingLesson || deferred || verifyBusy}
                onClick={() => void handleSkipLesson()}
              >
                <Clock3 size={15} />
                {zh ? '先放一放' : 'Defer'}
              </button>
            )}
            {!verifyCheck && route && (
              <button
                type="button"
                className={online && !busy ? 'study-quiet' : 'study-secondary'}
                data-testid="live-start"
                disabled={busy || verifyBusy || skippingLesson}
                onClick={() => {
                  if (online) { setApproved(''); setLocalOnly(true); }
                  else if (quickCheckOpen) {
                    setApproved(route);
                    setLocalOnly(false);
                    questionInputRef.current?.focus();
                  }
                  else void run('teach');
                }}
              >
                <Sparkles size={14} />
                {online ? (zh ? '切回本地' : 'Local notes') : quickCheckOpen ? (zh ? '开启 AI 辅导' : 'Enable AI help')
                  : cram ? (zh ? 'AI 梳理考前重点' : 'AI exam priorities') : (zh ? 'AI 细讲本节' : 'AI explanation')}
              </button>
            )}
            {!verifyCheck && !route && (
              <button type="button" className="study-quiet" disabled={busy} onClick={teacher.open} data-testid="live-connect">
                <Sparkles size={14} />{zh ? '开启 AI 老师' : 'Connect AI teacher'}
              </button>
            )}
          </div>
        </div>
        <h2 className="tb-section-title">{sectionHeading}</h2>
        <div className="live-track" aria-hidden>
          {sections.map((name, i) => (
            <span
              key={name}
              data-state={i === step - 1 ? 'now' : i < step && !live.skipped.includes(i + 1) ? 'done' : 'pending'}
            />
          ))}
        </div>
      </header>

      {!verifyCheck && intake}
      {route && !verifyCheck && <p className="study-caption tb-notice">
        {zh ? '使用 AI 时，学习计划、相关对话、作答和课件片段会发给 ' : 'AI features share your plan, relevant discussion, answers and excerpts with '}
        {teacher.destination}{zh ? ' 处理。' : '.'}
      </p>}
      {!verifyCheck && recovery}
      {verifyUnavailableReason && (
        <p className="study-caption tb-notice" role="status" data-testid="test-me-unavailable">
          {verifyUnavailableReason}
        </p>
      )}

      {/* Previous sections tucked quietly */}
      {previous.length > 0 && !verifyCheck && (
        <details className="study-details tb-prev">
          <summary><ChevronDown size={14} />{zh ? `前序板书 · ${previous.length} 段` : `Earlier sections · ${previous.length}`}</summary>
          <div className="tb-prev-list">{previous.map(renderTextbookSection)}</div>
        </details>
      )}

      {/* In State C (independent verification), textbook explanation auto-folds with honest closed-book warning */}
      {inQuizState ? (
        <details
          key={verifyCheck ? `verification-notes:${verifyCheck.token}` : `notes:${checkKey}`}
          className="study-details tb-folded-explanation"
          data-testid="verify-folded-explanation"
          onToggle={e => {
            if (e.currentTarget.open && verification?.closedBook) {
              amendVerification({ closedBook: false, peeked: true });
              toast.warning(zh ? '核验期间展开讲解将记为参阅，不计独立闭卷通过。' : 'Viewing the explanation marks this verification as assisted.');
            }
          }}
        >
          <summary>
            <ChevronDown size={14} />
            {verifyCheck ? (zh ? '展开讲解会记为参阅作答' : 'Opening notes marks the check as assisted')
              : (zh ? '边做边看讲义和出处' : 'Keep the lecture and sources open while answering')}
          </summary>
          {textbookBody}
        </details>
      ) : textbookBody}

      {/* Live streaming textbook output — no bubble, no avatar, never steals user scroll */}
      {!quickCheckOpen && streamPreview}
      {busy && showJumpLatest && (
        <button type="button" className="tb-jump-latest" data-testid="stream-jump-latest" onClick={jumpToLatest}>
          <ArrowDown size={14} />{zh ? '查看最新' : 'Jump to latest'}
        </button>
      )}

      {/* Low-confidence offline handout fallback CTA */}
      {lowConfidenceHandout && !inQuizState && !busy && (
        <div className="tb-ai-fallback-card" data-testid="live-low-confidence-fallback" role="region" aria-label={zh ? 'AI 原页讲解建议' : 'AI source explanation'}>
          <div className="tb-ai-fallback-copy">
            <strong>{zh ? '离线讲义提炼要点有限' : 'Limited offline summary'}</strong>
            <p className="study-caption">
              {route
                ? (zh ? '可一键让 AI 结合本节原页内容为你重新梳理结构与重点。' : 'Let AI read the source pages and teach this section directly.')
                : (zh ? '连接 AI 老师后可结合原页直接开讲，也可以点上方原页出处阅读原文。' : 'Connect an AI teacher to explain from the source pages, or inspect the sources above.')}
            </p>
          </div>
          {route ? (
            <button
              type="button"
              className="study-primary"
              data-testid="live-ai-fallback"
              disabled={verifyBusy || skippingLesson || busy}
              onClick={() => {
                setApproved(route);
                setLocalOnly(false);
                void run('teach');
              }}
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

      {!inQuizState && followUp}

      {/* State C: Independent Verification ("我应该会，直接考我") */}
      {verifyCheck && (
        <section className="tb-quiz-stage study-prose" data-testid="verification-stage">
          <header className="study-between">
            <div className="study-row">
              <h3>{zh ? '独立核验' : 'Independent verification'}</h3>
              <span className="tb-kind-tag" data-kind={verifyCheck.kind} data-testid="verification-kind-badge">
                {verifyCheck.kind === 'holdout' ? (zh ? '未见原题' : 'Unseen holdout') : (zh ? '核验变式' : 'Verified variant')}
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

          {verification && !verification.closedBook && (
            <p className="study-assistance" role="status">
              {zh ? '已查看辅助材料：本次将如实记录为非闭卷作答。' : 'Assistance recorded: this attempt will be logged as open-book.'}
            </p>
          )}

          <CitationContext.Provider value={null}>
            <StreamMarkdown content={verifyCheck.stem} lang={lang} />
          </CitationContext.Provider>

          {verifyRows.length > 0 ? (
            <div className="live-options">
              {verifyRows.map(r => (
                <button
                  type="button"
                  className="study-secondary"
                  key={r.letter}
                  aria-pressed={verifyAnswer === r.letter}
                  onClick={() => amendVerification({ answer: r.letter })}
                >
                  {r.label} {r.text}
                </button>
              ))}
            </div>
          ) : verifyCheck.options ? (
            <p className="whitespace-pre-wrap">{verifyCheck.options}</p>
          ) : null}

          <textarea
            data-testid="verification-answer-input"
            rows={3}
            value={verifyAnswer}
            maxLength={12000}
            aria-label={zh ? '核验作答' : 'Verification answer'}
            disabled={verifyBusy}
            onChange={e => amendVerification({ answer: e.target.value })}
            onKeyDown={e => { if (submitKey(e) && verifyAnswer.trim()) { e.preventDefault(); void submitVerification(false); } }}
            placeholder={zh ? '闭卷写出你的解答或结论…' : 'Write your closed-book answer…'}
          />

          {scratchOpen && scopeId && (
            <div className="tb-scratch-wrap">
              <Suspense fallback={<small>{zh ? '正在打开演草纸…' : 'Opening scratchpad…'}</small>}>
                <Scratchpad
                  key={`${scopeId}:verify:${verifyCheck.token}`}
                  scopeId={scopeId}
                  item={`verify-${conceptId}`}
                  version={verifyCheck.token.slice(0, 8)}
                  lang={lang}
                />
              </Suspense>
            </div>
          )}

          <div className="study-between tb-verify-footer">
            <div className="study-row tb-honest-flags">
              <label className="tb-flag-check">
                <input type="checkbox" disabled={verifyBusy} checked={verification?.uncertain} onChange={e => amendVerification({ uncertain: e.target.checked })} />
                <span>{zh ? '不太确定' : 'Uncertain'}</span>
              </label>
              <label className="tb-flag-check">
                <input type="checkbox" disabled={verifyBusy} checked={verification?.guessed} onChange={e => amendVerification({ guessed: e.target.checked })} />
                <span>{zh ? '蒙的' : 'Guessed'}</span>
              </label>
              <label className="tb-flag-check">
                <input type="checkbox" disabled={verifyBusy || verification?.usedHint || verification?.peeked}
                  checked={!verification?.closedBook} onChange={e => amendVerification({ closedBook: !e.target.checked })} />
                <span>{zh ? '参阅过' : 'Used notes'}</span>
              </label>
              <button type="button" className="study-quiet" disabled={verifyBusy} onClick={() => void submitVerification(true)}>
                {zh ? '跳过此题' : 'Skip'}
              </button>
            </div>
            <button
              type="button"
              className="study-primary"
              data-testid="verification-submit-btn"
              disabled={verifyBusy || !verifyAnswer.trim()}
              onClick={() => void submitVerification(false)}
            >
              {zh ? '提交核验' : 'Submit check'}<ArrowRight size={15} />
            </button>
          </div>
        </section>
      )}

      {/* Concise inline verification feedback (no giant modal!) */}
      {verifyResult && !verifyCheck && (
        <section className="tb-verify-feedback" data-outcome={verifyResult.outcome} data-testid="verification-feedback" role="status">
          <div className="study-between">
            <strong className="tb-check-outcome">
              <span className="nw-coach-avatar" data-pose={verifyResult.outcome === 'passed' ? 'cheer' : 'thinking'} aria-hidden />
              {verifyResult.outcome === 'passed'
                ? (zh ? '核验通过 · 已确认真正掌握' : 'Passed · verified mastery')
                : verifyResult.outcome === 'assisted'
                  ? (zh ? '已记录为参阅作答（未计独立掌握）' : 'Logged as assisted (not verified)')
                  : verifyResult.outcome === 'uncertain'
                    ? (zh ? '已记录为不确定，建议回看关键步骤' : 'Logged as uncertain — review key steps')
                    : verifyResult.outcome === 'skipped'
                      ? (zh ? '已跳过核验，继续按节奏学习即可' : 'Skipped — continue learning at your pace')
                      : (zh ? '尚未完全掌握，已为你保留板书讲解' : 'Not passed yet — keep going with the lesson')}
            </strong>
            <span className="study-caption">
              {verifyResult.kind === 'holdout' ? (zh ? '未见原题' : 'Holdout') : (zh ? '核验变式' : 'Variant')}
              {verifyResult.cite ? ` · ${verifyResult.cite}` : ''}
            </span>
          </div>
          {!!verifyResult.grade?.feedback?.length && (
            <StreamMarkdown content={verificationFeedback(verifyResult, lang)} lang={lang} />
          )}
          {verifyResult.outcome === 'passed' && onNextTopic && (
            <div className="study-row">
              <button type="button" className="study-primary" onClick={onNextTopic}>
                {zh ? '进入下一节' : 'Next lesson'}<ArrowRight size={15} />
              </button>
            </div>
          )}
        </section>
      )}

      {/* State C: Regular inline quick check when not in direct verification */}
      {!busy && !inQuizState && phase === 'check' && !deferred && (
        check.kind === 'reading' ? (
          <div className="study-stack tb-reading" data-testid="live-reading">
            <p className="study-caption">
              {zh ? '本段没有可靠的本地题目。开启 AI 细讲，可根据本段原文生成抽查题。'
                : 'No reliable local question for this section. Connect an AI teacher for an adaptive check based on these excerpts.'}
            </p>
            <div className="study-row">
              {generateButton}
              {bankAction && <button type="button" className="study-quiet" onClick={bankAction}>
                {zh ? '抽题库原题' : 'From question bank'}</button>}
              <button type="button" className="study-primary" disabled={verifyBusy || skippingLesson}
                data-testid="live-understood" onClick={() => void run('understood')}>
                {zh ? '本段已理解，继续' : 'Mark section understood & continue'}<ArrowRight size={15} />
              </button>
              {onNextTopic && (
                <button type="button" className="study-secondary" disabled={verifyBusy || skippingLesson}
                  data-testid="live-next-topic" onClick={onNextTopic}>
                  {zh ? '下一节' : 'Next lesson'} <ArrowRight size={15} />
                </button>
              )}
            </div>
          </div>
        ) : <div className="study-row tb-freedom-actions">
          <button type="button" className="study-primary" disabled={verifyBusy || skippingLesson} data-testid="live-open-check"
            onClick={useAiFirst ? () => void run('generate') : openCurrent}>
            {useAiFirst ? (zh ? '开始 AI 随堂抽查' : 'Start AI quick check') : (zh ? '开始随堂抽查' : 'Start quick check')}<ArrowRight size={15} /></button>
          {useAiFirst && !check.question_id && <button type="button" className="study-quiet" data-testid="live-open-local"
            disabled={verifyBusy || skippingLesson} onClick={openCurrent}>{zh ? '用本地题' : 'Use local check'}</button>}
          {failedDraw === checkKey && generateButton}
          {(bankAction || (useAiFirst && check.question_id)) && (
            <button type="button" className="study-quiet" data-testid="live-bank" disabled={verifyBusy || skippingLesson}
              onClick={useAiFirst && check.question_id ? openCurrent : bankAction}>{zh ? '抽题库原题' : 'From question bank'}</button>
          )}
          {onNextTopic && (
            <button type="button" className="study-secondary" data-testid="live-next-topic" disabled={verifyBusy || skippingLesson}
              onClick={onNextTopic}>
              {zh ? '下一节' : 'Next lesson'} <ArrowRight size={15} />
            </button>
          )}
        </div>
      )}
      {!verifyCheck && (quickCheckOpen ? (
        <section className="live-check tb-quiz-stage study-prose" key={`question:${checkKey}`} data-check-id={checkKey} data-testid="live-check" aria-busy={busy}>
          <header className="study-between">
            <h3>{zh ? '随堂抽查' : 'Quick check'}</h3>
            <CheckNavigation lang={lang} busy={busy} exit={exitCheck}
              next={nextCheckAction} bank={bankAction} />
            <div className="study-row">
              {scopeId && (
                <button
                  type="button"
                  className="study-quiet"
                  onClick={() => setScratchOpen(v => !v)}
                  aria-expanded={scratchOpen}
                >
                  <PenLine size={14} />{zh ? (scratchOpen ? '收起演草纸' : '演草纸') : (scratchOpen ? 'Hide scratchpad' : 'Scratchpad')}
                </button>
              )}
              <button type="button" className="study-quiet" onClick={() => openSourceGuarded(check.page_id, check.cite, check.stem)}>
                {check.kind === 'ai' ? (zh ? 'AI 随堂题' : 'Adaptive check') : check.kind === 'recall' ? (zh ? '原文补空' : 'Recall') : check.kind === 'paper' ? (zh ? '真题' : 'Exam') : (zh ? '题库原题' : 'Question bank')} · {check.cite}
              </button>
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
                <button type="button" className="study-secondary" data-testid="live-exhausted-keep"
                  onClick={() => setLocalExhausted(null)}>
                  {zh ? '保留原题' : 'Keep current'}
                </button>
                <button type="button" className="study-secondary" data-testid="live-exhausted-redo"
                  onClick={() => { draft.set(''); setLocalExhausted(null); }}>
                  {zh ? '重做本题' : 'Redo question'}
                </button>
                <button type="button" className="study-primary" data-testid="live-exhausted-ai" disabled={busy}
                  onClick={() => {
                    setLocalExhausted(null);
                    if (route) {
                      setApproved(route);
                      setLocalOnly(false);
                      void run('generate');
                    } else {
                      teacher.open();
                    }
                  }}>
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
                  onClick={() => draft.set(r.letter)}
                >
                  {r.label} {r.text}
                </button>
              ))}
            </div>
          ) : check.options && <p className="whitespace-pre-wrap">{check.options}</p>}
          {feedback && renderTextbookSection(feedback)}
          {discussionBody}
          {streamPreview}
          {followUp}
          {openAnswer && !online && (
            <div className="tb-notice">
              <p>{zh ? '简答题按原文要点由 AI 批改。可以先阅读，稍后联网补答。'
                : 'AI checks this response against the source. Read on and return to submit when connected.'}</p>
              <button type="button" className="study-secondary" disabled={busy}
                onClick={() => { if (route) { setApproved(route); setLocalOnly(false); } else teacher.open(); }}>
                {route ? (zh ? '启用 AI 批改' : 'Enable AI grading') : (zh ? '连接 AI 老师' : 'Connect AI teacher')}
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
            onChange={e => draft.set(e.target.value)}
            onKeyDown={e => { if (submitKey(e) && answer.trim() && (!openAnswer || online)) { e.preventDefault(); void run('answer'); } }}
            placeholder={zh ? '写出你的判断或计算过程…' : 'Your answer or working…'}
          />
          {scratchOpen && scopeId && (
            <div className="tb-scratch-wrap">
              <Suspense fallback={<small>{zh ? '正在打开演草纸…' : 'Opening scratchpad…'}</small>}>
                <Scratchpad
                  key={`${scopeId}:check:${sid}:${checkKey}`}
                  scopeId={scopeId}
                  item={`live-${sid}-${checkKey}`}
                  version={checkKey}
                  lang={lang}
                />
              </Suspense>
            </div>
          )}
          <div className="study-between tb-answer-actions">
            <div className="study-row">
              <CheckHelp lang={lang} busy={busy} tier={tutor.session.hint_tier}
                canReveal={mode === 'free' || (tutor.session.hint_tier >= 2 && live.can_reveal)}
                revealed={revealed}
                run={(intent, tag) => void run(intent, tag)} />
              {mode === 'free' && (
                <button type="button" className="study-quiet" data-testid="live-skip" disabled={busy} onClick={() => void run('skip')}>
                  {zh ? '跳过抽查' : 'Skip check'}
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
        <div className="live-finish" data-testid="live-result" data-assisted={usedAssistance || needsRemediation || undefined}>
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
                    ? (zh ? '已读完 · 补答抽查即可通过' : 'Read · finish checks to pass')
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
                      : (zh ? '随堂练习已通过并加入复习计划；如需立刻计为「独立掌握」，可点击「我应该会，直接考我」完成闭卷核验。'
                        : 'Lesson check passed and scheduled for review. Use “Test me directly” anytime to verify closed-book mastery.')}
                </p>
              )}
            </div>
            <div className="study-row">
              {phase !== 'listened' && !verifiedMastered && (usedAssistance || needsRemediation) && (
                <button type="button" className="study-secondary" disabled={busy || verifyBusy} data-testid="live-verify-independent"
                  onClick={() => void startTestMe()}>
                  <ShieldCheck size={14} />{zh ? '不看提示再做一道' : 'Verify without hints'}
                </button>
              )}
              {phase === 'complete' && (
                <button type="button" className="study-secondary" disabled={busy} data-testid="live-replay"
                  onClick={() => void run('replay')}>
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
              ) : onNextTopic && (
                <button type="button" className="study-primary" data-testid="live-next-topic" disabled={busy}
                  onClick={() => live.exit_recall ? setLeaving(true) : onNextTopic()}>
                  {zh ? '下一节' : 'Next lesson'} <ArrowRight size={15} />
                </button>
              )}
            </div>
          </div>
          {/* Contextual completion prompts: audio brief & offline phone handoff */}
          {phase === 'complete' && (onOpenAudioBrief || onOpenLanPairing) && (
            <div className="tb-contextual-after">
              <span className="study-caption">{zh ? '离开电脑前，也可以：' : 'Continue away from your desk:'}</span>
              {onOpenAudioBrief && (
                <button type="button" className="study-quiet" onClick={onOpenAudioBrief}>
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
    </CitationScope>
  );
}
