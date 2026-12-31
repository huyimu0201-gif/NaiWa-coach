import { isMotionReduced } from '@/lib/prismMotion';
import { useEffect, useRef, useState } from 'react';
import { BookOpen, Download, FileText, Play, RefreshCw, X } from 'lucide-react';
import { apiPost, triggerBlobDownload } from '@/lib/api';
import type { Lang } from '@/lib/types';
import { missingVoice, startBrief, type Brief, type Playback } from '@/lib/briefPlayer';
import '@/styles/brief.css';

type Source = 'topic' | 'course' | 'today';
type Props = {
  course: string;
  scope: string;
  conceptId?: number | null;
  conceptTitle?: string;
  lang: Lang;
  onClose?: () => void;
  onOpenPage?: (id: number, cite?: string, quote?: string) => void;
};

function save(brief: Brief, notes: boolean) {
  const body = notes ? brief.markdown : brief.text;
  const type = notes ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8';
  triggerBlobDownload(new Blob([body], { type }), notes ? 'audio_brief.md' : 'audio_brief.txt');
}

function stopLocalSpeech(player: ReturnType<typeof startBrief> | null) {
  try {
    player?.stop(true);
  } catch {
    // ignore
  }
  try {
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
  } catch {
    // ignore
  }
}

function Player({ brief }: { brief: Brief }) {
  const zh = brief.lang === 'zh';
  const [missing, setMissing] = useState<Lang | undefined>(brief.lang);
  const voice = !missing;
  const [status, setStatus] = useState<Playback>({ phase: 'idle', index: -1 });
  const player = useRef<ReturnType<typeof startBrief> | null>(null);
  useEffect(() => {
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined;
    const available = () => {
      const unavailable = typeof window !== 'undefined' && window.SpeechSynthesisUtterance
        ? missingVoice(synth, brief)
        : brief.lang;
      if (unavailable) stopLocalSpeech(player.current);
      setMissing(unavailable);
    };
    available();
    synth?.addEventListener?.('voiceschanged', available);
    return () => {
      synth?.removeEventListener?.('voiceschanged', available);
      stopLocalSpeech(player.current);
      player.current = null;
    };
  }, [brief]);
  const active = status.phase !== 'idle' && status.phase !== 'failed';
  const paused = status.phase === 'paused';
  const atItem = status.index >= 0 && status.index < brief.items.length;
  const progress = atItem ? (status.index + 1) + ' / ' + brief.items.length
    : status.index < 0 ? (zh ? '开场' : 'Intro') : (zh ? '收尾' : 'Outro');

  return <>
    {voice && <div className="nw-actions">
      <button type="button" className="nw-btn primary" data-testid="brief-play" onClick={() => {
        if (!active) player.current = startBrief(brief, setStatus);
        else if (paused) player.current?.resume();
        else player.current?.pause();
      }}>
        {(!active || paused) && <Play />}
        {paused ? (zh ? '继续' : 'Resume') : active ? (zh ? '暂停' : 'Pause') : (zh ? '本地朗读' : 'Play locally')}
      </button>
      {active && <button type="button" className="nw-btn" data-testid="brief-stop" onClick={() => {
        stopLocalSpeech(player.current);
        setStatus({ phase: 'idle', index: -1 });
      }}>
        {zh ? '结束' : 'Stop'}
      </button>}
    </div>}
    <p className="nw-help" role="status" data-testid="brief-status">
      {active ? <>
        {progress} · {paused ? (zh ? '已暂停' : 'Paused') : status.phase === 'thinking'
          ? (zh ? '留给你思考' : 'Think it through') : (zh ? '正在朗读' : 'Reading')}
      </> : status.phase === 'failed' ? (zh ? '朗读中断。请检查本机语音，或下载纯文本。' : 'Playback stopped. Check the local voice or save the text.')
        : voice ? (zh ? '仅使用系统标记为本地的语音，不提交评分。' : 'Only voices marked local. No reviews are logged.')
          : zh ? '未检测到本地' + (missing === 'zh' ? '中文' : '英文') + '语音。可下载纯文本，交给离线朗读器。'
            : 'No local ' + (missing === 'zh' ? 'Chinese' : 'English') + ' voice detected. Save the text for an offline reader.'}
    </p>
    <div className="nw-actions">
      <button type="button" className="nw-btn" data-testid="brief-md" onClick={() => save(brief, true)}>
        <Download />{zh ? '脚本与出处' : 'Script & sources'}
      </button>
      <button type="button" className="nw-btn" data-testid="brief-txt" onClick={() => save(brief, false)}>
        <FileText />{zh ? '纯文本' : 'Plain text'}
      </button>
    </div>
  </>;
}

function Script({ brief, onOpenPage }: { brief: Brief; onOpenPage: Props['onOpenPage'] }) {
  const zh = brief.lang === 'zh';
  return <div className="nw-brief-script" data-testid="brief-script">
    <p className="nw-help">{brief.intro}</p>
    <ol>
      {brief.items.map((item, index) => (
        <li key={index} data-testid="brief-item">
          <header>
            <b>{String(index + 1).padStart(2, '0')}</b>
            {item.repeat && <span className="nw-chip muted">{zh ? '再回想' : 'Recall again'}</span>}
            {item.page_id && onOpenPage ? (
              <button type="button" className="nw-btn quiet" data-testid="brief-source"
                onClick={() => onOpenPage(item.page_id!, item.source, item.quote)}>
                <BookOpen />{item.source}
              </button>
            ) : <span>{item.source}</span>}
          </header>
          <h3>{item.question}</h3>
          <div className="nw-brief-gap">{zh ? '留白 ' + item.pause_seconds + ' 秒' : 'Pause for ' + item.pause_seconds + ' seconds'}</div>
          <p>{item.answer}</p>
          <p className="nw-help">{item.reminder}</p>
        </li>
      ))}
    </ol>
    <p className="nw-help">{brief.outro}</p>
  </div>;
}

export default function AudioBrief({ course, scope, conceptId, conceptTitle, lang, onClose, onOpenPage }: Props) {
  const zh = lang === 'zh';
  const [source, setSource] = useState<Source>(conceptId ? 'topic' : 'course');
  const [brief, setBrief] = useState<Brief>();
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState(false);
  const rootRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setBrief(undefined);
    setError(false);
    apiPost<Brief>(
      'audio_brief',
      { course, scope_id: scope, lang, ...(source === 'topic' ? { source: 'course', concept_id: conceptId } : { source }) },
      undefined,
      controller.signal,
    )
      .then(result => { if (!controller.signal.aborted) setBrief(result); })
      .catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => {
      controller.abort();
      stopLocalSpeech(null);
    };
  }, [course, scope, conceptId, lang, source, retry]);

  useEffect(() => {
    rootRef.current?.scrollIntoView({ block: 'nearest', behavior: isMotionReduced() ? 'instant' : 'smooth' });
  }, [course, conceptId]);

  function request(next: Source) {
    stopLocalSpeech(null);
    setBrief(undefined);
    setError(false);
    setSource(next);
    if (source === next) setRetry(n => n + 1);
  }
  const seconds = brief?.estimated_seconds || 0;
  const duration = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');

  return <section ref={rootRef} data-keep-desktop className="nw-sheet nw-brief" data-testid="brief-panel" aria-labelledby="brief-title">
    <div className="nw-brief-controls">
      <div className="nw-brief-heading">
        <svg width="40" height="28" viewBox="0 0 40 28" aria-hidden="true">
          <path d="M2 11v6M8 7v14M14 3v22M20 9v10M26 1.5v25M32 7v14M38 11v6" stroke="currentColor" strokeLinecap="round" strokeWidth="2.5" />
        </svg>
        <h2 id="brief-title">{zh ? '通勤速听' : 'Audio brief'}</h2>
        <button type="button" className="nw-icon" aria-label={zh ? '重新生成' : 'Regenerate'} onClick={() => request(source)} disabled={!error && !brief}>
          <RefreshCw />
        </button>
        {onClose && (
          <button type="button" className="nw-icon" data-testid="brief-close" aria-label={zh ? '关闭速听' : 'Close audio brief'} onClick={() => {
            stopLocalSpeech(null);
            onClose();
          }}>
            <X />
          </button>
        )}
      </div>
      <p className="nw-brief-course">
        {course}{source === 'topic' && conceptTitle ? ` · ${conceptTitle}` : ''}
      </p>
      <div className="nw-segment" role="group" aria-label={zh ? '脚本范围' : 'Script selection'}>
        {conceptId && <button type="button" data-testid="brief-topic" aria-pressed={source === 'topic'}
          onClick={() => { if (source !== 'topic') request('topic'); }}>{zh ? '本节' : 'Topic'}</button>}
        {(['course', 'today'] as const).map(id => <button type="button" key={id} data-testid={'brief-' + id}
          aria-pressed={source === id} onClick={() => { if (source !== id) request(id); }}>
          {id === 'course' ? (zh ? '当前课程' : 'Course') : (zh ? '今日到期' : 'Due now')}
        </button>)}
      </div>
      {brief && brief.items.length > 0 && <>
        <p className="nw-brief-time" data-testid="brief-time">
          <strong>{duration}</strong>
          {zh ? '预计时长 · ' + brief.count + ' 个要点' : 'Estimated · ' + brief.count + ' topics'}
        </p>
        {seconds < 180 && <p className="nw-help">{zh ? '可朗读素材较少，已生成短版。' : 'Short edition based on the available material.'}</p>}
        <Player key={course + ':' + scope + ':' + source + ':' + (conceptId ?? '')} brief={brief} />
      </>}
    </div>
    {error ? <p className="nw-error" role="alert">
      {zh ? '无法读取当前学习库。请检查连接后重新生成。' : 'Unable to read the course. Check your connection and regenerate.'}
    </p> : !brief ? <p className="nw-help" role="status">{zh ? '正在本地整理要点…' : 'Composing on this device…'}</p>
      : brief.items.length ? <Script brief={brief} onOpenPage={onOpenPage} />
        : <p className="nw-help" role="status" data-testid="brief-empty">
          {source === 'today'
            ? (zh ? '暂时没有可朗读的到期卡。试试当前课程。' : 'No due cards with spoken answers. Try the whole course.')
            : source === 'topic'
              ? (zh ? '本节暂无可朗读要点，可切换到当前课程。' : 'No speakable items in this topic. Try the whole course.')
              : (zh ? '暂无可朗读要点。请先添加有文字答案的卡片或讲义。' : 'Add cards with written answers or import some notes first.')}
        </p>}
  </section>;
}
