import { useCallback, useEffect, useState } from 'react';
import { CitationContext } from '@/lib/citationScope';
import { isUnusableVerification, useVerificationDraft, verificationFeedback } from '@/lib/verificationDraft';
import {
  AlertCircle, ArrowRight, CheckCircle2, Clock3, Loader2, RefreshCw, ShieldCheck, Shuffle, Tag, Undo2,
} from 'lucide-react';
import { ShareStudy } from './ShareStudy';
import { studyApi } from '@/lib/api';
import { ERROR_PROFILE_TAGS, errorProfileTagLabel } from '@/lib/i18n';
import { choiceRows, submitKey } from '@/lib/studyFlow';
import type {
  ConceptSummary, ErrorProfileResponse, ErrorProfileTag, Lang, RemediationItem,
  RemediationQueueResponse, VerificationCheck, VerificationSubmitResult,
} from '@/lib/types';
import { StreamMarkdown } from './ui/StreamMarkdown';
import { toast } from './ui/sonner';
import { NaiWaReviewEmpty } from './NaiWaReviewEmpty';
// Verification uses the same answer fields and flags before the first lesson opens.
import '@/styles/live-class.css';

const emptyAnswer = { answer: '', uncertain: false, guessed: false, closedBook: true };

function VerificationPrompt({ check, lang }: { check: VerificationCheck; lang: Lang }) {
  return <CitationContext.Provider value={null}><StreamMarkdown content={check.stem} lang={lang} /></CitationContext.Provider>;
}

function verificationOutcome(outcome: string, zh: boolean) {
  const labels: Record<string, [string, string]> = {
    passed: ['已通过', 'Passed'],
    miss: ['待巩固', 'Needs practice'],
    skipped: ['已跳过', 'Skipped'],
    assisted: ['参阅作答 · 待核', 'Assisted · pending verification'],
    uncertain: ['不确定', 'Uncertain'],
    start_unverified: ['起步待核对', 'Start unverified'],
    self_report: ['自行标记', 'Flagged by you'],
  };
  return (labels[outcome] ?? ['待复核', 'Pending verification'])[zh ? 0 : 1];
}

export function RemediationPanel({
  course, scopeId, lang, onJumpToConcept, onProgress,
}: {
  course: string;
  scopeId?: string;
  lang: Lang;
  onJumpToConcept: (id: number) => void;
  onProgress?: () => void;
}) {
  const zh = lang === 'zh';
  const [data, setData] = useState<RemediationQueueResponse | null>(null);
  const [dueOnly, setDueOnly] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Inline single-item direct verification from remediation queue
  type RemediationDraft = typeof emptyAnswer & { check: VerificationCheck; item: RemediationItem };
  const [draft, saveDraft, expire, expired] = useVerificationDraft<RemediationDraft>(['remediation', scopeId || course]);
  const activeCheck = draft?.check;
  const activeItem = draft?.item;
  const { answer, uncertain, guessed, closedBook } = draft ?? emptyAnswer;
  const amend = (fields: Partial<RemediationDraft>) => saveDraft(current => current && { ...current, ...fields });
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<VerificationSubmitResult | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setData(await studyApi.remediationQueue(course, dueOnly ? true : undefined));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [course, dueOnly]);

  useEffect(() => { void load(); }, [load]);

  async function startVerify(item: RemediationItem) {
    if (draft || submitting) return;
    setSubmitting(true);
    setResult(null);
    try {
      const res = await studyApi.verificationStart(course, item.concept_id);
      if (!res.available || !res.check) {
        toast.info(zh ? '此考点暂无未见核验题，请先回板书梳理。' : 'No unseen verification item available yet — revisit the lesson first.');
        return;
      }
      saveDraft({ check: res.check, item, ...emptyAnswer });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function submitVerify(skip = false) {
    if (!activeCheck || submitting) return;
    if (!skip && !answer.trim()) return;
    setSubmitting(true);
    try {
      const res = await studyApi.verificationSubmit(course, skip
        ? { token: activeCheck.token, skip: true }
        : {
          token: activeCheck.token,
          answer: answer.trim(),
          closed_book: closedBook,
          used_hint: false,
          peeked_answer: false,
          uncertain,
          guessed,
        });
      setResult(res);
      saveDraft(null);
      onProgress?.();
      void load();
    } catch (err) {
      if (isUnusableVerification(err)) {
        expire(activeCheck.stem, answer);
        toast.info(zh ? '此核验题已提交或已更新，可以重新取题。' : 'This check was already submitted or updated. You can draw another item.');
        void load();
      } else toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  const rows = activeCheck ? choiceRows(activeCheck.options) : [];

  return (
    <section className="study-sheet study-stack" data-testid="remediation-panel" id="practice-content"
      tabIndex={0} role="tabpanel" aria-labelledby="practice-tab-remediation">
      <div className="study-between study-review-heading">
        <div>
          <h2 className="text-lg font-semibold">{zh ? '卡壳补救' : 'Short-term remediation'}</h2>
          <p className="study-caption">
            {zh ? '答错约 5 分钟后再试，暂缓约 10 分钟后再试。独立核验通过后自动移出。'
              : 'Retry after about 5 minutes for a miss or 10 minutes for a deferral. Pass independently to clear the topic.'}
          </p>
        </div>
        <div className="study-row">
          <label className="tb-flag-check">
            <input type="checkbox" checked={dueOnly} onChange={e => setDueOnly(e.target.checked)} />
            <span>{zh ? '只看到期' : 'Due only'}</span>
          </label>
          <button type="button" className="study-icon" aria-label={zh ? '刷新' : 'Refresh'} onClick={() => void load()}>
            <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {result && (
        <div className="tb-verify-feedback" data-outcome={result.outcome} role="status">
          <div className="study-between">
            <strong>
              {result.outcome === 'passed'
                ? (zh ? `「${result.title}」已独立通过，已移出补救队列` : `${result.title} verified and cleared`)
                : `${result.title} · ${verificationOutcome(result.outcome, zh)}`}
            </strong>
            <span className="study-caption">{result.cite}</span>
          </div>
          {!!result.grade?.feedback.length && <StreamMarkdown content={verificationFeedback(result, lang)} lang={lang} />}
        </div>
      )}

      {!activeCheck && expired.length > 0 && <details className="study-details">
        <summary>{zh ? '已失效核验的本地草稿' : 'Local drafts for expired checks'}</summary>
        <p className="whitespace-pre-wrap">{expired.join('\n\n')}</p>
      </details>}
      {activeCheck && activeItem && (
        <div className="tb-quiz-stage study-prose" data-testid="remediation-verify-box">
          <div className="study-between">
            <div className="study-row">
              <h3>{activeItem.title}</h3>
              <span className="tb-kind-tag" data-kind={activeCheck.kind}>
                {activeCheck.kind === 'holdout' ? (zh ? '未见原题' : 'Unseen holdout') : (zh ? '核验变式' : 'Verified variant')}
              </span>
            </div>
            <span className="study-caption">{activeItem.chapter}</span>
          </div>
          <VerificationPrompt check={activeCheck} lang={lang} />
          {rows.length > 0 ? (
            <div className="live-options">
              {rows.map(r => (
                <button key={r.letter} type="button" className="study-secondary" disabled={submitting}
                  aria-pressed={answer === r.letter} onClick={() => amend({ answer: r.letter })}>
                  {r.label} {r.text}
                </button>
              ))}
            </div>
          ) : activeCheck.options && <p className="whitespace-pre-wrap">{activeCheck.options}</p>}
          <textarea
            rows={2}
            value={answer}
            disabled={submitting}
            aria-label={zh ? '补救核验作答' : 'Remediation check answer'}
            onChange={e => amend({ answer: e.target.value })}
            onKeyDown={e => { if (submitKey(e) && answer.trim()) { e.preventDefault(); void submitVerify(false); } }}
            placeholder={zh ? '闭卷写出你的解答…' : 'Write your closed-book answer…'}
          />
          <div className="study-between">
            <div className="study-row tb-honest-flags">
              <label className="tb-flag-check">
                <input type="checkbox" disabled={submitting} checked={uncertain} onChange={e => amend({ uncertain: e.target.checked })} />
                <span>{zh ? '不太确定' : 'Uncertain'}</span>
              </label>
              <label className="tb-flag-check">
                <input type="checkbox" disabled={submitting} checked={guessed} onChange={e => amend({ guessed: e.target.checked })} />
                <span>{zh ? '蒙的' : 'Guessed'}</span>
              </label>
              <label className="tb-flag-check">
                <input type="checkbox" disabled={submitting} checked={!closedBook} onChange={e => amend({ closedBook: !e.target.checked })} />
                <span>{zh ? '参阅过' : 'Used notes'}</span>
              </label>
              <button type="button" className="study-quiet" disabled={submitting} onClick={() => void submitVerify(true)}>
                {zh ? '跳过' : 'Skip'}
              </button>
            </div>
            <button type="button" className="study-primary" disabled={submitting || !answer.trim()} onClick={() => void submitVerify(false)}>
              {zh ? '提交核验' : 'Submit'}<ArrowRight size={15} />
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="study-loading"><Loader2 size={18} className="animate-spin" />{zh ? '读取补救队列…' : 'Loading…'}</div>
      ) : error ? (
        <p className="nw-error" role="alert">{error}</p>
      ) : !data?.items.length ? (
        <NaiWaReviewEmpty pose="clear"
          title={dueOnly ? (zh ? '暂无到期补救' : 'No remediation due') : (zh ? '现在没有卡壳考点' : 'No concepts waiting in remediation')}
          detail={zh ? '核验时答错或暂缓的考点会留在这里，下次可以直接复测。'
            : 'Missed or deferred checks will appear here when it’s time to try again.'} />
      ) : (
        <div className="divide-y divide-[var(--line)]">
          {data.items.map(item => (
            <div key={item.concept_id} className="py-3 flex flex-wrap items-center justify-between gap-3" data-testid="remediation-item">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="text-[15px] font-semibold">{item.title}</strong>
                  <span className="study-caption">{item.chapter}</span>
                  {item.due && <span className="nw-chip">{zh ? '已到期' : 'Due'}</span>}
                  {item.tag && <span className="nw-chip muted">{errorProfileTagLabel(item.tag, lang)}</span>}
                </div>
                <p className="study-caption">
                  {verificationOutcome(item.reason, zh)}
                  {item.failures > 0 ? ` · ${zh ? `近期卡壳 ${item.failures} 次` : item.failures === 1 ? '1 miss' : `${item.failures} misses`}` : ''}
                </p>
              </div>
              <div className="study-row">
                <button type="button" className="study-quiet" onClick={() => onJumpToConcept(item.concept_id)}>
                  {zh ? '回板书' : 'Revisit lesson'}
                </button>
                <button type="button" className="study-secondary" disabled={submitting || Boolean(draft)} onClick={() => void startVerify(item)}>
                  <ShieldCheck size={14} />{zh ? '直接核验' : 'Verify'}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function BlindTestPanel({
  course, scopeId, lang, onProgress,
}: {
  course: string;
  scopeId?: string;
  lang: Lang;
  onProgress?: () => void;
}) {
  const zh = lang === 'zh';
  const [count, setCount] = useState(5);
  const [reason, setReason] = useState('');
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  type BlindDraft = typeof emptyAnswer & {
    items: VerificationCheck[];
    idx: number;
    results: VerificationSubmitResult[];
    firstStep: string;
    firstStepConfirmed: boolean;
  };
  const emptyStep = { ...emptyAnswer, firstStep: '', firstStepConfirmed: false };
  const [draft, saveDraft, expire, expired] = useVerificationDraft<BlindDraft>(['blind', scopeId || course]);
  const { items, idx, results, firstStep, firstStepConfirmed, answer, uncertain, guessed, closedBook } =
    draft ?? { ...emptyStep, items: [], idx: 0, results: [] };
  const amend = (fields: Partial<BlindDraft>) => saveDraft(previous => previous && { ...previous, ...fields });

  async function startBlind() {
    if (loading || current) return;
    setLoading(true);
    setReason('');
    try {
      const res = await studyApi.blindTest(course, count);
      if (!res.available || !res.items.length) {
        saveDraft(null);
        setReason(
          res.reason === 'need_two_chapters'
            ? (zh ? '跨章节混合盲测需要至少两个章节的考点与可核验题。先继续学习更多章节后再来。' : 'Mixed blind testing requires at least two chapters with verifiable items.')
            : (res.reason || (zh ? '当前暂无可用于盲测的未见题。' : 'No unseen items available for a blind test yet.')),
        );
        return;
      }
      saveDraft({ items: res.items, idx: 0, results: [], ...emptyStep });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  const current = items[idx] ?? null;
  const rows = current ? choiceRows(current.options) : [];

  async function submitCurrent(skip = false) {
    if (!current || submitting) return;
    if (!skip && (!firstStepConfirmed || !answer.trim())) return;
    setSubmitting(true);
    try {
      const res = await studyApi.verificationSubmit(course, skip
        ? { token: current.token, skip: true }
        : {
          token: current.token,
          first_step: firstStep.trim(),
          answer: answer.trim(),
          closed_book: closedBook,
          used_hint: false,
          peeked_answer: false,
          uncertain,
          guessed,
        });
      amend({ ...emptyStep, results: [...results, res], idx: idx + 1 });
      onProgress?.();
    } catch (err) {
      if (isUnusableVerification(err)) {
        const remaining = items.filter((_, i) => i !== idx);
        expire(current.stem, answer, firstStep, { ...emptyStep, items: remaining, idx, results });
        toast.info(zh ? '此题已提交或来源已更新，已进入下一题。' : 'This item was submitted or its source changed. Moved to the next item.');
      } else toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  const finished = items.length > 0 && idx >= items.length;
  const passedCount = results.filter(r => r.outcome === 'passed').length;

  return (
    <section className="study-sheet study-stack" data-testid="blind-test-panel" id="practice-content"
      tabIndex={0} role="tabpanel" aria-labelledby="practice-tab-blind">
      <div className="study-between study-review-heading">
        <div>
          <h2 className="text-lg font-semibold">{zh ? '跨章盲测' : 'Cross-chapter blind test'}</h2>
          <p className="study-caption">
            {zh ? '隐藏章节线索，先写出判断依据或起步式，再独立作答。'
              : 'Chapters are hidden. Identify the first step, then solve the question closed-book.'}
          </p>
        </div>
        {!current && (
          <div className="study-row">
            <label className="study-row study-caption">
              <span>{zh ? '题量' : 'Items'}</span>
              <select value={count} onChange={e => setCount(Number(e.target.value))} aria-label={zh ? '盲测题量' : 'Question count'}>
                {[2, 3, 5, 8, 12].map(n => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            <button type="button" className="study-primary" data-testid="blind-start-btn" disabled={loading} onClick={() => void startBlind()}>
              {loading ? <Loader2 size={15} className="animate-spin" /> : <Shuffle size={15} />}
              {zh ? '开始盲测' : 'Start blind test'}
            </button>
          </div>
        )}
      </div>

      {reason && (
        <p className="nw-notice" role="status" data-testid="blind-unavailable">
          <AlertCircle size={16} /> {reason}
        </p>
      )}

      {!current && expired.length > 0 && <details className="study-details">
        <summary>{zh ? '已失效核验的本地草稿' : 'Local drafts for expired checks'}</summary>
        <p className="whitespace-pre-wrap">{expired.join('\n\n')}</p>
      </details>}
      {!current && !finished && !reason && !loading && (
        <NaiWaReviewEmpty pose="desk"
          title={zh ? '先找线索，再动笔' : 'Start with a clue'}
          detail={zh ? '读题时，先圈出让你想到某个解法的条件。做完这组题，再回看每题出自哪一章。'
            : 'Mark the condition that suggests a method. When you finish, see which chapter each question came from.'} />
      )}

      {current && (
        <div className="tb-quiz-stage study-prose" data-testid="blind-question-card">
          <div className="study-between">
            <span className="live-part">{String(idx + 1).padStart(2, '0')} / {String(items.length).padStart(2, '0')}</span>
            <span className="tb-kind-tag" data-kind={current.kind}>
              {current.kind === 'holdout' ? (zh ? '未见原题' : 'Unseen holdout') : (zh ? '核验变式' : 'Verified variant')}
            </span>
          </div>
          <VerificationPrompt check={current} lang={lang} />
          {current.options && !firstStepConfirmed && <p className="whitespace-pre-wrap">{current.options}</p>}
          <label className="grid gap-1.5">
            <span className="text-sm font-medium text-[var(--accent)]">
              {zh ? '第一步 · 识别依据 / 起步公式（必填）' : 'Step 1 · Recognition cue or starting formula (required)'}
            </span>
            <input
              type="text"
              data-testid="blind-first-step-input"
              value={firstStep}
              readOnly={firstStepConfirmed}
              disabled={submitting}
              onChange={e => amend({ firstStep: e.target.value })}
              placeholder={zh ? '写下你识别出的条件或起步式' : 'Write the condition or formula you would start with'}
            />
          </label>
          {firstStepConfirmed && <>
          {rows.length > 0 ? (
            <div className="live-options">
              {rows.map(r => (
                <button key={r.letter} type="button" className="study-secondary" disabled={submitting}
                  aria-pressed={answer === r.letter} onClick={() => amend({ answer: r.letter })}>
                  {r.label} {r.text}
                </button>
              ))}
            </div>
          ) : current.options && <p className="whitespace-pre-wrap">{current.options}</p>}
          <label className="grid gap-1.5">
            <span className="text-sm font-medium">{zh ? '第二步 · 最终作答' : 'Step 2 · Your answer'}</span>
            <textarea
              data-testid="blind-answer-input"
              rows={2}
              value={answer}
              disabled={submitting}
              onChange={e => amend({ answer: e.target.value })}
              onKeyDown={e => { if (submitKey(e) && answer.trim()) { e.preventDefault(); void submitCurrent(false); } }}
              placeholder={zh ? '写出最终结论或计算结果…' : 'Enter your answer…'}
            />
          </label>
          </>}
          <div className="study-between">
            <div className="study-row tb-honest-flags">
              <label className="tb-flag-check">
                <input type="checkbox" disabled={submitting} checked={uncertain} onChange={e => amend({ uncertain: e.target.checked })} />
                <span>{zh ? '不太确定' : 'Uncertain'}</span>
              </label>
              <label className="tb-flag-check">
                <input type="checkbox" disabled={submitting} checked={guessed} onChange={e => amend({ guessed: e.target.checked })} />
                <span>{zh ? '蒙的' : 'Guessed'}</span>
              </label>
              <label className="tb-flag-check">
                <input type="checkbox" disabled={submitting} checked={!closedBook} onChange={e => amend({ closedBook: !e.target.checked })} />
                <span>{zh ? '参阅过' : 'Used notes'}</span>
              </label>
              <button type="button" className="study-quiet" disabled={submitting} onClick={() => void submitCurrent(true)}>
                {zh ? '跳过' : 'Skip'}
              </button>
            </div>
            {firstStepConfirmed ? <button
              type="button"
              className="study-primary"
              data-testid="blind-submit-btn"
              disabled={submitting || !answer.trim()}
              onClick={() => void submitCurrent(false)}
            >
              {zh ? '提交并继续' : 'Submit & next'}<ArrowRight size={15} />
            </button> : <button type="button" className="study-primary" data-testid="blind-confirm-first-step"
              disabled={!firstStep.trim() || submitting} onClick={() => amend({ firstStepConfirmed: true })}>
              {zh ? '确认起步，继续作答' : 'Confirm and continue'}<ArrowRight size={15} />
            </button>}
          </div>
        </div>
      )}

      {finished && (
        <div className="study-stack" data-testid="blind-summary">
          <div className="tb-verify-feedback" data-outcome={passedCount === items.length ? 'passed' : 'miss'}>
            <strong>
              {zh ? `本轮盲测完成 · 独立通过 ${passedCount} / ${items.length} 题`
                : `Blind test complete · ${passedCount} / ${items.length} passed`}
            </strong>
          </div>
          <div className="divide-y divide-[var(--line)]">
            {results.map((r, i) => (
              <div key={i} className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-sm">
                <div>
                  <strong>{r.title}</strong>
                  <span className="study-caption ml-2">{r.chapter}</span>
                </div>
                <div className="study-row study-caption">
                  <span>{r.first_step_matched === false ? (zh ? '起步式未命中' : 'Start unverified') : r.first_step_matched ? (zh ? '起步准确' : 'Start matched') : ''}</span>
                  <span className={r.outcome === 'passed' ? 'text-[var(--good)] font-semibold' : 'text-[var(--warn)]'}>
                    {verificationOutcome(r.outcome, zh)}
                  </span>
                </div>
                {!!r.grade?.feedback.length && (
                  <div className="w-full study-caption">
                    <StreamMarkdown content={verificationFeedback(r, lang)} lang={lang} />
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

export function ErrorProfilePanel({
  course, concepts, lang,
}: {
  course: string;
  concepts: ConceptSummary[];
  lang: Lang;
}) {
  const zh = lang === 'zh';
  const [profile, setProfile] = useState<ErrorProfileResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [offset, setOffset] = useState(0);
  const pageSize = 30;
  const [busyId, setBusyId] = useState<number | null>(null);
  const [addConceptId, setAddConceptId] = useState<number | ''>('');
  const [addTag, setAddTag] = useState<ErrorProfileTag>('condition');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const next = await studyApi.errorProfile(course, { limit: pageSize, offset });
      setProfile(next);
      if (offset >= next.total && offset > 0) setOffset(Math.max(0, offset - pageSize));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [course, offset]);

  useEffect(() => { void load(); }, [load]);

  async function retag(id: number, tag: ErrorProfileTag | null) {
    if (busyId !== null) return;
    setBusyId(id);
    try {
      await studyApi.correctError(course, { id, tag });
      await load();
      toast.success(tag === null ? (zh ? '已撤销该条错因' : 'Error tag removed') : (zh ? '已纠正错因档案' : 'Error profile updated'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function addManual() {
    if (addConceptId === '' || busyId !== null) return;
    setBusyId(-1);
    try {
      await studyApi.correctError(course, { concept_id: addConceptId, tag: addTag });
      setAddConceptId('');
      await load();
      toast.success(zh ? '已补充错因记录，后续讲解将优先针对此弱点' : 'Added to your error profile');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="study-sheet study-stack" data-testid="error-profile-panel" id="practice-content"
      tabIndex={0} role="tabpanel" aria-labelledby="practice-tab-errors">
      <div className="study-between study-review-heading">
        <div>
          <h2 className="text-lg font-semibold">{zh ? '个人错因档案' : 'Personal error profile'}</h2>
          <p className="study-caption">
            {zh ? '奶蛙会按你纠正后的错因调整讲解重点，切换模型也能沿用。'
              : 'NaiWa uses your corrections to guide future lessons, even when you change models.'}
          </p>
        </div>
        <button type="button" className="study-icon" aria-label={zh ? '刷新' : 'Refresh'} onClick={() => void load()}>
          <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      {/* Quiet count summary across the 7 official error tags */}
      {profile && Object.values(profile.counts).some(Boolean) && (
        <div className="flex flex-wrap gap-2" data-testid="error-counts-summary">
          {ERROR_PROFILE_TAGS.map(({ tag }) => {
            const count = profile.counts[tag] ?? 0;
            if (!count) return null;
            return (
              <span key={tag} className="nw-chip muted">
                <Tag size={12} />{errorProfileTagLabel(tag, lang, profile.tags)} · {count}
              </span>
            );
          })}
        </div>
      )}

      {/* Quiet manual addition */}
      {concepts.length > 0 && (
        <div className="study-row study-error-entry">
          <select
            aria-label={zh ? '选择考点补充错因' : 'Concept'}
            value={addConceptId}
            onChange={e => setAddConceptId(e.target.value === '' ? '' : Number(e.target.value))}
          >
            <option value="">{zh ? '主动补充考点错因…' : 'Log an error for a topic…'}</option>
            {concepts.map(c => <option key={c.id} value={c.id}>{c.chapter} · {c.title}</option>)}
          </select>
          <select
            aria-label={zh ? '选择错因标签' : 'Error tag'}
            value={addTag}
            onChange={e => setAddTag(e.target.value as ErrorProfileTag)}
          >
            {ERROR_PROFILE_TAGS.map(({ tag }) => (
              <option key={tag} value={tag}>{errorProfileTagLabel(tag, lang, profile?.tags)}</option>
            ))}
          </select>
          <button
            type="button"
            className="study-secondary"
            data-testid="error-add-btn"
            disabled={addConceptId === '' || busyId !== null}
            onClick={() => void addManual()}
          >
            {zh ? '记录' : 'Add'}
          </button>
        </div>
      )}

      {loading ? (
        <div className="study-loading"><Loader2 size={18} className="animate-spin" />{zh ? '读取错因档案…' : 'Loading…'}</div>
      ) : error ? (
        <p className="nw-error" role="alert">{error}</p>
      ) : !profile?.items.length ? (
        <NaiWaReviewEmpty pose="thinking"
          title={zh ? '还没有错因记录' : 'No error records yet'}
          detail={zh ? '核验后可以在这里回看错因。你也可以直接记录一次卡壳，并随时纠正分类。'
            : 'Review error patterns after verification, or record a difficult topic here and revise its category anytime.'} />
      ) : (
        <div className="divide-y divide-[var(--line)]">
          {profile.items.map(item => (
            <div key={item.id} className="py-3 flex flex-wrap items-center justify-between gap-2" data-testid="error-profile-item">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="text-sm font-semibold">{item.title}</strong>
                  <span className="nw-chip">{errorProfileTagLabel(item.tag, lang, profile.tags)}</span>
                  {item.corrected && <span className="study-caption">{zh ? '已手动纠正' : 'Corrected'}</span>}
                </div>
                <p className="study-caption">
                  <Clock3 size={12} className="inline mr-1" />
                  {new Date(item.occurred_at).toLocaleString(zh ? 'zh-CN' : 'en')} · {item.origin === 'student'
                    ? (zh ? '自行记录' : 'Self-reported') : (zh ? '依据作答记录' : 'From an attempt')}
                </p>
              </div>
              <div className="study-row">
                <ShareStudy lang={lang}
                  value={{ question: item.title, answer: '', mistake: errorProfileTagLabel(item.tag, lang, profile.tags) }}
                  record={item.attempt_id || item.review_log_id ? { course, id: item.id } : undefined} />
                <select
                  aria-label={zh ? `更改 ${item.title} 的错因` : `Retag ${item.title}`}
                  value={item.tag}
                  disabled={busyId !== null}
                  onChange={e => void retag(item.id, e.target.value as ErrorProfileTag)}
                >
                  {ERROR_PROFILE_TAGS.map(({ tag }) => (
                    <option key={tag} value={tag}>{errorProfileTagLabel(tag, lang, profile.tags)}</option>
                  ))}
                </select>
                <button
                  type="button"
                  className="study-quiet"
                  disabled={busyId !== null}
                  onClick={() => void retag(item.id, null)}
                  title={zh ? '撤销此条错因' : 'Remove entry'}
                >
                  <Undo2 size={14} />{zh ? '撤销' : 'Undo'}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      {!loading && !error && profile && (offset > 0 || offset + pageSize < profile.total) && (
        <div className="study-between">
          <span className="study-caption">{offset + 1}–{offset + profile.items.length} / {profile.total}</span>
          <div className="study-row">
            <button type="button" className="study-quiet" disabled={busyId !== null || !offset}
              onClick={() => setOffset(n => Math.max(0, n - pageSize))}>{zh ? '上一页' : 'Previous'}</button>
            <button type="button" className="study-quiet" disabled={busyId !== null || offset + pageSize >= profile.total}
              onClick={() => setOffset(n => n + pageSize)}>{zh ? '下一页' : 'Next'}</button>
          </div>
        </div>
      )}
    </section>
  );
}
