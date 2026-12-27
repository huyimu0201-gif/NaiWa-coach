import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import {
  ArrowDown, ArrowRight, BookOpen, ChevronDown, Clock3, FileText,
  Headphones, MessageCircle, PenLine, Send, ShieldCheck, Smartphone, Sparkles, Square,
} from 'lucide-react';
import { apiPost, attachJobStream, startModelJob, studyApi, type JobHandle, type JobStreamCallbacks } from '@/lib/api';
import { CitationContext, CitationScope } from '@/lib/citationScope';
import { isVerifiedMastery, KNOWLEDGE_TYPE_META, STUDY_STATE_META } from '@/lib/i18n';
import { classroomTurns, livePacer, type LiveIntent } from '@/lib/liveClass';
import {
  createStreamScrollState, onStreamContentGrowth, onStreamUserScroll, resumeStreamFollow,
  type StreamScrollState,
} from '@/lib/streamStability';
import { choiceRows, submitKey } from '@/lib/studyFlow';
import { isUnusableVerification, useVerificationDraft, verificationFeedback } from '@/lib/verificationDraft';
import type {
  CoachMode, ConceptSummary, Lang, PageRecord, SettingsConfig, TutorResponse, TutorTurn,
  VerificationCheck, VerificationSubmitResult,
} from '@/lib/types';
import { useStore, type createStore } from '@/lib/workspaceStore';
import { useTeacher } from '@/lib/teacher';
import { ConnectionRecovery } from './preferences/ConnectionRecovery';
import { destination, hasModel } from './preferences/modelPrivacy';
import { StreamMarkdown } from './ui/StreamMarkdown';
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
  onOpenAudioBrief, onVerifiedOrSkipped, onLiveActivityChange, studyStatus,
}: Props) {
  const live = tutor.live!;
  const { id: sid, course, concept_id: conceptId, current_step: step } = tutor.session;
  const { check, phase, sections } = live;
  const zh = lang === 'zh';
  const last = tutor.turns.at(-1)!.id;
  const answer = useStore(draft);

  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState('');
  const [notice, setNotice] = useState('');
  const [approved, setApproved] = useState('');
  const [scratchOpen, setScratchOpen] = useState(false);
  const [quickCheckStep, setQuickCheckStep] = useState<number | null>(null);
  const quickCheckOpen = phase === 'check' && quickCheckStep === step;
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [verification, saveVerification] = useVerificationDraft<VerificationDraft>(['lesson', scopeId || course, conceptId]);
  const verifyCheck = verification?.check ?? null;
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
  const [connectionError, setConnectionError] = useState('');
  const route = teacher.configured && settings && hasModel(settings, 'reasoning')
    ? JSON.stringify([destination(settings, 'reasoning', lang), settings.reasoning_provider || settings.core,
      settings.reasoning_model || settings.core_model]) : '';
  const online = Boolean(route && route === approved);
  const active = useRef<{ handle?: JobHandle; pacer: ReturnType<typeof livePacer>; controller: AbortController } | null>(null);
  const mounted = useRef(false);
  const anchor = useRef<HTMLDivElement>(null);
  const resultRef = useRef(onResult);
  resultRef.current = onResult;

  const { previous, current } = classroomTurns(tutor.turns, step);
  const teacherTurns = current.filter(t => t.role === 'assistant' && t.kind !== 'followup');
  const quickCheckHint = teacherTurns.at(-1)?.kind === 'hint' ? teacherTurns.at(-1) : undefined;
  const discussionTurns = current.filter(t => t.role === 'user' || t.kind === 'followup');
  const rows = choiceRows(check.options);
  const verifyRows = verifyCheck ? choiceRows(verifyCheck.options) : [];

  const inQuizState = Boolean(verifyCheck) || quickCheckOpen;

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
    if (!busy) {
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
  }, [busy]);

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

  function listen(intent?: LiveIntent) {
    const instant = window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
      document.documentElement.dataset.prismMotion === 'off';
    const job: NonNullable<typeof active.current> = {
      controller: new AbortController(), pacer: livePacer(setPreview, instant),
    };
    active.current = job;
    setBusy(true);
    setConnectionError('');
    setPreview('');
    setNotice('');
    function settle() {
      job.pacer.clear();
      if (!mounted.current || active.current !== job) return false;
      active.current = null;
      setBusy(false);
      setPreview('');
      return true;
    }
    const callbacks: JobStreamCallbacks<TutorResponse> = {
      onDelta: chunk => { if (active.current === job) job.pacer.push(chunk); },
      onDone: result => job.pacer.finish(() => {
        const wasFollowing = scrollState.current.autoFollow;
        if (!settle()) return;
        if (intent === 'ask') { setQuestion(''); setAsking(false); }
        if (intent === 'answer' || result.session.current_step !== step) draft.set('');
        if (result.provider === 'offline' && result.warning && (online || intent === 'teach')) {
          setApproved('');
          setConnectionError(result.warning);
        }
        resultRef.current(result);
        if (result.session.current_step !== step && wasFollowing) anchor.current?.scrollIntoView({ block: 'start' });
      }),
      onCancelled: () => { if (settle()) setNotice(zh ? '已停止，保留在上一轮进度。' : 'Stopped at your last saved turn.'); },
      onError: err => {
        if (!settle()) return;
        if (online || intent === 'teach') {
          setApproved('');
          setConnectionError(err.message);
        } else setNotice(err.message);
        void refresh();
      },
    };
    return { job, callbacks };
  }

  async function refresh() {
    const result = await apiPost<TutorResponse>('tutor_state', { course, session_id: sid }).catch(() => null);
    if (mounted.current && !active.current && result?.live && result.turns.at(-1)?.id !== last) resultRef.current(result);
  }

  useEffect(() => {
    mounted.current = true;
    let retired = false;
    void apiPost<{ jobs: Array<{ job: string }> }>('active_jobs', { task: 'tutor_live', course, session_id: sid })
      .then(({ jobs }) => {
        if (retired || active.current) return;
        if (!jobs.length) return refresh();
        const { job, callbacks } = listen();
        job.handle = attachJobStream(jobs[0].job, callbacks, { course, signal: job.controller.signal });
      }).catch(() => {});
    return () => {
      retired = true;
      mounted.current = false;
      active.current?.controller.abort();
      active.current?.handle?.close();
      active.current?.pacer.clear();
      active.current = null;
    };
  }, [course, sid]);

  async function run(intent: LiveIntent) {
    if (active.current || verifyCheck || verifyBusy || skippingLesson) return;
    const message = (intent === 'ask' ? question : intent === 'answer' ? answer : '').trim();
    if (intent === 'teach' && !teacher.request()) return;
    const useModel = online || (intent === 'teach' && Boolean(route));
    if (intent === 'teach') setApproved(route);
    const payload = { course, session_id: sid, last_turn_id: last, intent, lang, ...(message && { message }) };
    const { job, callbacks } = listen(intent);
    try {
      if (!useModel || intent === 'reveal') {
        const result = await apiPost<TutorResponse>('tutor_live', payload);
        callbacks.onDone!(result);
      } else {
        const handle = await startModelJob<TutorResponse>('tutor_live', payload, callbacks, { signal: job.controller.signal });
        job.handle = handle;
        if (active.current !== job) handle.close();
      }
    } catch (error) {
      callbacks.onError!(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async function stop() {
    const job = active.current;
    if (!job) return;
    if (job.handle) await job.handle.cancel().catch(() => {});
    else job.controller.abort();
    job.pacer.clear();
    if (active.current === job) {
      active.current = null;
      setBusy(false);
      setPreview('');
    }
    await refresh();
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
        {t.kind === 'hint' && <p className="tb-note-label"><span className="nw-coach-avatar" data-pose="thinking" aria-hidden="true" />{zh ? '奶蛙提示' : 'NaiWa’s hint'}</p>}
        {t.kind === 'reveal' && <p className="tb-note-label">{zh ? '点评与解析' : 'Feedback'}</p>}
        <StreamMarkdown content={t.content} pages={pages} onOpenPage={openSourceGuarded} lang={lang} />
      </section>
    );
  }

  const strategy = live.strategy;
  const strategyMeta = strategy?.knowledge_type ? KNOWLEDGE_TYPE_META[strategy.knowledge_type] : null;
  const verifiedMastered = isVerifiedMastery(studyStatus?.verified_mastery ?? live.verified_mastery) || verifyResult?.verified_mastery === true;
  const studyState = verifiedMastered ? 'verified'
    : (deferred || verifyResult || studyStatus?.in_remediation || live.in_remediation) ? 'remedial'
    : studyStatus?.study_state ?? live.study_state;
  const sectionHeading = zh ? sections[step - 1] : ['Intuition & definition', 'Worked example', 'Common pitfalls'][step - 1];
  const depth = { deep: ['细讲', 'In depth'], standard: ['精讲', 'Standard'], brief: ['速览', 'Concise'] }[live.depth][zh ? 0 : 1];

  const textbookBody = (
    <div className="tb-board" data-testid="live-transcript">
      {teacherTurns.filter(turn => !quickCheckOpen || turn !== quickCheckHint).map(renderTextbookSection)}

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

      {/* Inline student Q&A: folded quietly beside the topic when not active */}
      {discussionTurns.length > 0 && (
        <details className="tb-inline-qa" open={asking || undefined}>
          <summary>
            <MessageCircle size={14} />
            {zh ? `本节轻讨论 · ${Math.ceil(discussionTurns.length / 2)} 问` : `Side notes · ${Math.ceil(discussionTurns.length / 2)}`}
          </summary>
          <div className="tb-qa-list">
            {discussionTurns.map(t => (
              <div key={t.id} className="tb-qa-item" data-role={t.role}>
                <span className="tb-qa-who">{t.role === 'user' ? (zh ? '追问' : 'Asked') : (zh ? '解答' : 'Note')}</span>
                <StreamMarkdown content={t.content} pages={pages} onOpenPage={openSourceGuarded} lang={lang} />
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );

  const streamPreview = busy && (
    <section className="tb-stream study-prose" data-testid="live-stream" ref={streamStartRef}>
      <div className="tb-stream-bar">
        <span className="study-caption" role="status"><span className="nw-coach-avatar" data-pose="focus" aria-hidden />
          {zh ? '正在板书…' : 'Writing notes…'}</span>
        <button type="button" className="study-quiet" data-testid="live-stop" onClick={() => void stop()}>
          <Square size={13} />{zh ? '停止' : 'Stop'}
        </button>
      </div>
      <StreamMarkdown streaming content={preview} pages={pages} onOpenPage={openSourceGuarded} lang={lang} />
      <div ref={streamEndRef} className="h-px" aria-hidden />
    </section>
  );

  return (
    <CitationScope course={course} onOpenPage={openSourceGuarded}>
    <div className="live-class tb-article" data-testid="live-class" data-state-c={inQuizState || undefined} ref={anchor}>
      {/* Minimal textbook chapter header */}
      <header className="tb-header">
        <div className="tb-header-top">
          <div className="tb-meta-line">
            <span className="live-part">{String(step).padStart(2, '0')} / {String(sections.length).padStart(2, '0')}</span>
            <span className="tb-dot" aria-hidden>·</span>
            <span>{depth}</span>
            {strategyMeta && (
              <>
                <span className="tb-dot" aria-hidden>·</span>
                <span className="tb-strategy" data-testid="knowledge-strategy" title={zh ? strategy?.teaching : undefined}>
                  {zh ? strategy?.label || strategyMeta.zh : strategyMeta.en}
                </span>
              </>
            )}
            {studyState && (
              <span className="tb-state-text" data-verified={verifiedMastered || undefined} data-testid="study-state-badge">
                {verifiedMastered && <ShieldCheck size={13} />}
                {STUDY_STATE_META[studyState][lang]}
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
                  if (online) setApproved('');
                  else {
                    setQuickCheckStep(null);
                    void run('teach');
                  }
                }}
              >
                <Sparkles size={14} />
                {online && !busy ? (zh ? '切回本地' : 'Local notes') : (zh ? 'AI 细讲本节' : 'AI explanation')}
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

      {route && !verifyCheck && !inQuizState && <p className="study-caption tb-notice">
        {zh ? '使用 AI 细讲时，提问和本节相关资料交给 ' : 'AI explanations share questions and lesson excerpts with '}
        {teacher.destination}{zh ? ' 处理。' : '.'}
      </p>}
      {connectionError ? <ConnectionRecovery lang={lang} error={connectionError} onRecover={onSettings} />
        : (notice || tutor.warning) && <p className="study-caption tb-notice" role="status">{notice || tutor.warning}</p>}
      {verifyUnavailableReason && (
        <p className="study-caption tb-notice" role="status" data-testid="test-me-unavailable">
          {verifyUnavailableReason}
        </p>
      )}

      {/* Previous sections tucked quietly */}
      {previous.length > 0 && !inQuizState && (
        <details className="study-details tb-prev">
          <summary><ChevronDown size={14} />{zh ? `前序板书 · ${previous.length} 段` : `Earlier sections · ${previous.length}`}</summary>
          <div className="tb-prev-list">{previous.map(renderTextbookSection)}</div>
        </details>
      )}

      {/* In State C (independent verification), textbook explanation auto-folds with honest closed-book warning */}
      {inQuizState ? (
        <details
          key={verifyCheck?.token ?? `quick-${step}`}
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
              : (zh ? '回看本段讲解' : 'Review this section')}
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

      {/* Quiet contextual inline Q&A triggers (hidden during active independent verification) */}
      {!inQuizState && (
        <div className="tb-inline-controls">
          <button
            type="button"
            className="study-quiet"
            data-testid="live-ask"
            aria-expanded={asking}
            onClick={() => setAsking(v => !v)}
          >
            <MessageCircle size={14} />{zh ? '追问这一段' : 'Ask about this'}
          </button>
          <button type="button" className="study-quiet" data-testid="live-simplify" disabled={busy} onClick={() => void run('simplify')}>
            {zh ? '换大白话' : 'Simpler wording'}
          </button>
          <button type="button" className="study-quiet" data-testid="live-example" disabled={busy} onClick={() => void run('example')}>
            {zh ? '换个例题' : 'Another example'}
          </button>
        </div>
      )}

      {asking && !inQuizState && (
        <form
          className="tb-ask-form"
          onSubmit={e => {
            e.preventDefault();
            if (question.trim()) void (busy ? stop().then(() => run('ask')) : run('ask'));
          }}
        >
          <input
            className="flex-1"
            type="text"
            autoFocus
            maxLength={2000}
            value={question}
            aria-label={zh ? '原地追问' : 'Inline question'}
            data-testid="live-question-input"
            placeholder={zh ? '哪一步没看懂？直接问，答完自动收起…' : 'Ask about any step…'}
            onChange={e => setQuestion(e.target.value)}
          />
          <button type="submit" className="study-secondary" disabled={!question.trim()} data-testid="live-question-send">
            <Send size={14} />{busy ? (zh ? '暂停并提问' : 'Ask now') : (zh ? '提问' : 'Ask')}
          </button>
        </form>
      )}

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
          {!!verifyResult.grade?.feedback.length && (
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
        <div className="study-row">
          <button type="button" className="study-primary" disabled={verifyBusy || skippingLesson} data-testid="live-open-check"
            onClick={() => { setAsking(false); setQuickCheckStep(step); }}>{zh ? '开始随堂抽查' : 'Start quick check'}<ArrowRight size={15} /></button>
        </div>
      )}
      {!verifyCheck && (quickCheckOpen ? (
        <section className="live-check tb-quiz-stage study-prose" data-testid="live-check" aria-busy={busy}>
          <header className="study-between">
            <h3>{zh ? '随堂抽查' : 'Quick check'}</h3>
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
                {check.kind === 'recall' ? (zh ? '原文补空' : 'Recall') : check.kind === 'paper' ? (zh ? '真题' : 'Exam') : (zh ? '题库原题' : 'Question bank')} · {check.cite}
              </button>
            </div>
          </header>
          <StreamMarkdown content={check.stem} pages={pages} onOpenPage={openSourceGuarded} lang={lang} />
          {quickCheckHint && renderTextbookSection(quickCheckHint)}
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
          <textarea
            data-testid="tutor-reply-input"
            autoFocus={!rows.length}
            rows={2}
            value={answer}
            maxLength={12000}
            aria-label={zh ? '随堂作答' : 'Class answer'}
            disabled={busy}
            onChange={e => draft.set(e.target.value)}
            onKeyDown={e => { if (submitKey(e) && answer.trim()) { e.preventDefault(); void run('answer'); } }}
            placeholder={zh ? '写出你的判断或计算过程…' : 'Your answer or working…'}
          />
          {scratchOpen && scopeId && (
            <div className="tb-scratch-wrap">
              <Suspense fallback={<small>{zh ? '正在打开演草纸…' : 'Opening scratchpad…'}</small>}>
                <Scratchpad
                  key={`${scopeId}:check:${sid}:${step}`}
                  scopeId={scopeId}
                  item={`live-${sid}-${step}`}
                  version={String(step)}
                  lang={lang}
                />
              </Suspense>
            </div>
          )}
          <div className="study-between">
            <div className="study-row">
              {mode === 'free' && (
                <button type="button" className="study-quiet" data-testid="live-skip" disabled={busy} onClick={() => void run('skip')}>
                  {zh ? '跳过抽查' : 'Skip check'}
                </button>
              )}
              {live.can_reveal && (
                <button type="button" className="study-secondary" disabled={busy} data-testid="live-reveal" onClick={() => void run('reveal')}>
                  {zh ? '看解析再试' : 'See solution & retry'}
                </button>
              )}
              {mode === 'strict' && !live.can_reveal && (
                <span className="study-caption">{zh ? '提交后给出简洁反馈' : 'Submit for concise feedback'}</span>
              )}
            </div>
            <button
              type="button"
              className="study-primary"
              data-testid="tutor-submit-btn"
              disabled={!answer.trim() || busy}
              onClick={() => void run('answer')}
            >
              {zh ? '提交作答' : 'Check answer'}<ArrowRight size={15} />
            </button>
          </div>
          {streamPreview}
        </section>
      ) : !busy && phase !== 'check' && (
        <div className="live-finish" data-testid="live-result">
          <div className="study-between">
            <strong>
              <span className="nw-coach-avatar" data-pose={phase === 'listened' ? 'thinking' : 'cheer'} aria-hidden />
              {phase === 'complete'
                ? (zh ? (verifiedMastered ? '本节已独立掌握' : '本节已学完 · 已加入复习') : (verifiedMastered ? 'Verified mastery' : 'Completed · added to review'))
                : phase === 'listened'
                  ? (zh ? '已读完 · 补答抽查即可通过' : 'Read · finish checks to pass')
                  : (zh ? '本段已通过' : 'Section passed')}
            </strong>
            <div className="study-row">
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
                <button type="button" className="study-primary" disabled={busy} onClick={onNextTopic}>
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
