import { useEffect, useRef, useState } from 'react';
import { ArrowRight, BookOpen, CheckCircle2, FileText, MessageCircle, Send, Sparkles, Square } from 'lucide-react';
import { apiPost, attachJobStream, startModelJob, type JobHandle, type JobStreamCallbacks } from '@/lib/api';
import { classroomTurns, livePacer, type LiveIntent } from '@/lib/liveClass';
import { choiceRows, submitKey } from '@/lib/studyFlow';
import type { CoachMode, Lang, PageRecord, SettingsConfig, TutorResponse, TutorTurn } from '@/lib/types';
import { useStore, type createStore } from '@/lib/workspaceStore';
import { destination, hasModel } from './preferences/modelPrivacy';
import { StreamMarkdown } from './ui/StreamMarkdown';
import '@/styles/live-class.css';

type Props = {
  tutor: TutorResponse;
  pages: PageRecord[];
  mode: CoachMode;
  settings: SettingsConfig | null;
  lang: Lang;
  draft: ReturnType<typeof createStore<string>>;
  onResult: (result: TutorResponse) => void;
  onOpenPage: (id: number, cite?: string, quote?: string) => void;
  onNextTopic?: () => void;
  onSettings: () => void;
};

export function LiveClassroom({ tutor, pages, mode, settings, lang, draft, onResult, onOpenPage, onNextTopic, onSettings }: Props) {
  const live = tutor.live!;
  const { id: sid, course, current_step: step } = tutor.session;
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
  const route = settings && hasModel(settings, 'reasoning') ? destination(settings, 'reasoning', lang) : '';
  const online = Boolean(route && route === approved);
  const active = useRef<{ handle?: JobHandle; pacer: ReturnType<typeof livePacer>; controller: AbortController } | null>(null);
  const mounted = useRef(false);
  const anchor = useRef<HTMLDivElement>(null);
  const speaking = useRef<HTMLDivElement>(null);
  // Bring the start of a new answer into view once. Let the reader scroll
  // independently as more words arrive.
  useEffect(() => {
    if (busy) speaking.current?.scrollIntoView({ block: 'nearest' });
  }, [busy]);
  const resultRef = useRef(onResult);
  resultRef.current = onResult;
  const { previous, current } = classroomTurns(tutor.turns, step);
  const rows = choiceRows(check.options);

  function listen(intent?: LiveIntent) {
    const instant = window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
      document.documentElement.dataset.motion === 'off';
    const job: NonNullable<typeof active.current> = {
      controller: new AbortController(), pacer: livePacer(setPreview, instant),
    };
    active.current = job;
    setBusy(true);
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
        if (!settle()) return;
        if (intent === 'ask') { setQuestion(''); setAsking(false); }
        if (intent === 'answer' || result.session.current_step !== step) draft.set('');
        if (result.provider === 'offline' && result.warning) setApproved('');
        resultRef.current(result);
        if (result.session.current_step !== step) anchor.current?.scrollIntoView({ block: 'start' });
      }),
      onCancelled: () => { if (settle()) setNotice(zh ? '已停止，进度停在上一轮。' : 'Stopped at your last saved turn.'); },
      onError: err => {
        if (!settle()) return;
        setNotice(err.message);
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
      // Detach without cancelling. The server can commit while this tab is away.
      active.current?.handle?.close();
      active.current?.pacer.clear();
      active.current = null;
    };
  }, [course, sid]);

  async function run(intent: LiveIntent) {
    if (active.current) return;
    const message = (intent === 'ask' ? question : intent === 'answer' ? answer : '').trim();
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

  function turn(t: TutorTurn) {
    const student = t.role === 'user';
    const source = t.meta.provider;
    return <article className="live-turn study-prose" key={t.id} data-kind={t.kind}>
      {student && typeof t.meta.check_prompt === 'string' && t.meta.check_prompt &&
        <p className="study-caption whitespace-pre-wrap">{t.meta.check_prompt}</p>}
      <div className="study-turn-heading">
        {student ? zh ? '我' : 'Me' : t.kind === 'hint' ? zh ? '先想一步' : 'A hint'
          : t.kind === 'reveal' ? zh ? '老师点评' : 'Feedback'
            : source === 'offline' ? zh ? '本地讲义' : 'Local notes' : zh ? '老师' : 'Tutor'}
        {typeof source === 'string' && source !== 'offline' && <span className="study-caption"> · {source}</span>}
      </div>
      <StreamMarkdown content={t.content} pages={pages} onOpenPage={onOpenPage} lang={lang} />
    </article>;
  }

  const depth = { deep: ['细讲', 'In depth'], standard: ['精讲', 'Standard'], brief: ['速览', 'Concise'] }[live.depth][zh ? 0 : 1];
  return <div className="live-class" data-testid="live-class" ref={anchor}>
    <header className="study-between">
      <div className="study-row">
        <span className="live-part">{String(step).padStart(2, '0')} / {String(sections.length).padStart(2, '0')}</span>
        <h2>{zh ? sections[step - 1] : ['Intuition & definition', 'Worked example', 'Common pitfalls'][step - 1]}</h2>
        <span className="study-caption">{depth}</span>
      </div>
      {busy ? null : route ? <button className={online ? 'study-secondary' : 'study-primary'}
        data-testid="live-start" onClick={() => online ? setApproved('') : void run('teach')}>
        <Sparkles size={16} />{online ? zh ? '切回本地' : 'Use local notes' : zh ? '请 AI 老师开讲' : 'Start AI lesson'}
      </button> : <button className="study-quiet" onClick={onSettings}>{zh ? '连接 AI 老师' : 'Connect AI tutor'}</button>}
    </header>
    <div className="live-track" aria-hidden>{sections.map((name, i) => <span key={name}
      data-state={i === step - 1 ? 'now' : i < step && !live.skipped.includes(i + 1) ? 'done' : 'pending'} />)}</div>
    <p className="study-caption">{route
      ? (online ? (zh ? 'AI 课堂已开启 · ' : 'AI lesson on · ') :
        (zh ? '开讲后，本节摘录、关联题目、近期错答与课堂对话将发往 ' : 'Start to share excerpts, questions, recent mistakes and class turns with ')) + route
      : zh ? '当前使用本地资料，讲义与作答仅保存在本机。' : 'Using local notes. Your answers stay on this device.'}</p>
    <div className="live-sources" data-testid="live-sources">
      <div className="study-row">
        <strong><BookOpen size={15} />{zh ? '本节依据' : 'Sources'}</strong>
        {live.sources.map(s => <button key={s.page_id} className="study-quiet" onClick={() => onOpenPage(s.page_id, s.cite, s.quote.slice(0, 72))}>
          <FileText size={14} />{s.cite}
        </button>)}
      </div>
      <p>{live.sources[(step - 1) % live.sources.length].quote.slice(0, 180)}</p>
    </div>
    {previous.length > 0 && <details className="study-details">
      <summary>{zh ? '回看前面的讲解与作答' : 'Previous explanations and answers'} · {previous.length}</summary>
      {previous.map(turn)}
    </details>}
    <div data-testid="live-transcript">{current.map(turn)}</div>
    {busy && <div className="study-prose live-stream" data-testid="live-stream" ref={speaking}>
      <div className="study-between">
        <span className="study-turn-heading" role="status">{zh ? '老师正在讲…' : 'Tutor speaking…'}</span>
        <button className="study-secondary" data-testid="live-stop" onClick={() => void stop()}>
          <Square size={14} />{zh ? '停止讲解' : 'Stop'}
        </button>
      </div>
      <StreamMarkdown streaming content={preview} pages={pages} onOpenPage={onOpenPage} lang={lang} />
    </div>}
    {notice && <p className="study-caption" role="status">{notice}</p>}
    {tutor.warning && <p role="status" className="study-caption">{tutor.warning}</p>}
    <div className="study-row">
      <button className="study-secondary" data-testid="live-ask" aria-expanded={asking} onClick={() => setAsking(!asking)}>
        <MessageCircle size={15} />{zh ? '插话追问' : 'Ask a question'}
      </button>
      <button className="study-quiet" data-testid="live-simplify" disabled={busy} onClick={() => void run('simplify')}>
        {zh ? '还是不懂，换大白话' : 'Use simpler words'}
      </button>
      <button className="study-quiet" data-testid="live-example" disabled={busy} onClick={() => void run('example')}>
        {zh ? '换个例题' : 'Another example'}
      </button>
    </div>
    {asking && <form className="study-row" onSubmit={e => {
      e.preventDefault();
      if (question.trim()) void (busy ? stop().then(() => run('ask')) : run('ask'));
    }}>
      <input className="flex-1" type="text" autoFocus maxLength={2000} value={question}
        aria-label={zh ? '课堂追问' : 'Question'} data-testid="live-question-input"
        placeholder={zh ? '哪一步没听明白？' : 'Which step is unclear?'} onChange={e => setQuestion(e.target.value)} />
      <button className="study-secondary" disabled={!question.trim()} data-testid="live-question-send">
        <Send size={15} />{busy ? zh ? '暂停并提问' : 'Interrupt' : zh ? '提问' : 'Ask'}
      </button>
    </form>}
    {!busy && (phase === 'check' ? <section className="live-check study-prose" data-testid="live-check">
      <header className="study-between">
        <h3>{zh ? '随堂抽查' : 'Quick check'}</h3>
        <button className="study-quiet" onClick={() => onOpenPage(check.page_id, check.cite, check.stem)}>
          {check.kind === 'recall' ? zh ? '原文补空' : 'Recall' : check.kind === 'paper' ? zh ? '真题' : 'Exam' : zh ? '题库原题' : 'Question bank'} · {check.cite}
        </button>
      </header>
      <StreamMarkdown content={check.stem} pages={pages} onOpenPage={onOpenPage} lang={lang} />
      {rows.length ? <div className="live-options">{rows.map(r =>
        <button className="study-secondary" key={r.letter} aria-pressed={answer === r.letter} onClick={() => draft.set(r.letter)}>
          {r.label} {r.text}
        </button>)}</div> : check.options && <p className="whitespace-pre-wrap">{check.options}</p>}
      <textarea data-testid="tutor-reply-input" rows={2} value={answer} maxLength={12000}
        aria-label={zh ? '随堂作答' : 'Class answer'} disabled={busy}
        onChange={e => draft.set(e.target.value)}
        onKeyDown={e => { if (submitKey(e) && answer.trim()) { e.preventDefault(); void run('answer'); } }}
        placeholder={zh ? '写出你的判断或计算过程…' : 'Your answer or working…'} />
      <div className="study-between">
        <div className="study-row">
          {mode === 'free' && <button className="study-quiet" data-testid="live-skip" disabled={busy}
            onClick={() => void run('skip')}>{zh ? '跳过抽查，继续听' : 'Skip check'}</button>}
          {live.can_reveal && <button className="study-secondary" disabled={busy} data-testid="live-reveal" onClick={() => void run('reveal')}>
            {zh ? '看解析再试' : 'See solution and retry'}
          </button>}
          {mode === 'strict' && !live.can_reveal && <span className="study-caption">{zh ? '答对后进入下一段' : 'Answer correctly to continue'}</span>}
        </div>
        <button className="study-primary" data-testid="tutor-submit-btn" disabled={!answer.trim() || busy} onClick={() => void run('answer')}>
          {zh ? '请老师点评' : 'Check answer'}<ArrowRight size={15} />
        </button>
      </div>
    </section> : <div className="study-between live-finish" data-testid="live-result">
      <strong><CheckCircle2 size={17} />{phase === 'complete' ? zh ? '本节已通 · 已加入复习' : 'Passed · added to review'
        : phase === 'listened' ? zh ? '已听完 · 补答后加入复习' : 'Listened · finish checks to pass' : zh ? '本段通过' : 'Check passed'}</strong>
      {phase === 'listened' && <button className="study-secondary" disabled={busy} data-testid="live-retry" onClick={() => void run('retry')}>
        {zh ? '补答' : 'Retry'} · {live.skipped.length}
      </button>}
      {phase === 'passed' ? <button className="study-primary" data-testid="live-next" disabled={busy} onClick={() => void run('next')}>
        {zh ? '继续听下一段' : 'Next section'} <ArrowRight size={15} />
      </button> : onNextTopic && <button className="study-primary" disabled={busy} onClick={onNextTopic}>
        {zh ? '下一节课' : 'Next lesson'} <ArrowRight size={15} />
      </button>}
    </div>)}
  </div>;
}
