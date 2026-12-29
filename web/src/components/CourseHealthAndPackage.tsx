import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle, Check, CheckCircle2, Download, FileEdit, FileText, FolderOpen, Loader2, Package, RefreshCw,
  RotateCcw, ScanText, ShieldCheck, Trash2, Upload, X,
} from 'lucide-react';
import {
  downloadNaiwaPackage,
  fetchPagePreview,
  importNaiwaPackage,
  MAX_NAIWA_PACKAGE_BYTES,
  studyApi,
  type HealthReport,
  type ScanResult,
} from '@/lib/api';
import { validateNewName } from '@/lib/libraryState';
import type {
  Lang, MaterialHealthIssue, NaiwaRestoreResult,
} from '@/lib/types';
import { toast } from './ui/sonner';
import '@/styles/settings.css';

type ExtendedHealthIssue = MaterialHealthIssue | 'empty' | 'low_density' | 'stale_draft' | 'erratum';
type PageState = HealthReport['pages'][number]['page_state'];

const PAGE_STATE_LABELS: Record<PageState, [string, string]> = {
  text: ['正常正文', 'Readable text'],
  low_density: ['低密度页', 'Low density'],
  empty: ['空白/无文字', 'Empty'],
  scan: ['扫描图', 'Scanned'],
  restricted: ['权限受限', 'Restricted'],
  pending_review: ['待校对草稿', 'Pending review'],
};

export function readableMaterialTier(tier: string | null | undefined, lang: Lang): string {
  if (!tier) return '';
  const zh = lang === 'zh';
  switch (tier.toUpperCase()) {
    case 'T0': return zh ? '核心真题' : 'Core exam';
    case 'T1': return zh ? '重点讲义' : 'Key lecture';
    case 'T2': return zh ? '辅助参考' : 'Reference';
    case 'T3': return zh ? '补充材料' : 'Extra';
    default: return tier;
  }
}

const ISSUE_FILTERS: ReadonlyArray<{ id: '' | ExtendedHealthIssue; zh: string; en: string }> = [
  { id: '', zh: '全部', en: 'All' },
  { id: 'scan', zh: '扫描页', en: 'Scanned' },
  { id: 'pending_review', zh: '待核对', en: 'Pending review' },
  { id: 'stale_draft', zh: '旧稿过期', en: 'Stale draft' },
  { id: 'empty', zh: '空白页', en: 'Empty' },
  { id: 'low_density', zh: '低密度', en: 'Low density' },
  { id: 'conflict', zh: '来源冲突', en: 'Conflicts' },
  { id: 'duplicate', zh: '重复', en: 'Duplicates' },
  { id: 'version', zh: '相近版本', en: 'Related versions' },
  { id: 'unverified', zh: '未核验', en: 'Unverified' },
];
const PAGE_SIZE = 20;
const quantity = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const suggestedName = (file: File) => Array.from(file.name.replace(/\.naiwa$/i, '')).slice(0, 120).join('');

type ScanDraftState = {
  id: number;
  status: 'pending_review' | 'confirmed' | 'rejected';
  draft_revision: string;
  verified: boolean;
  text: string;
  editedText: string;
  provider: string;
  stale?: boolean;
  previewUrl?: string | null;
};

function isScanSuccess(res: ScanResult): res is Extract<ScanResult, { id: number }> {
  return 'id' in res && typeof res.id === 'number';
}

export function CourseMaterialHealth({
  course, lang, onRunAsyncJob, onOpenPage,
}: {
  course: string;
  lang: Lang;
  onRunAsyncJob?: <T>(
    task: string,
    params: Record<string, unknown>,
    label: string,
    onDone?: (result: T) => void,
  ) => Promise<T | null>;
  onOpenPage?: (pageId: number, cite?: string) => void;
}) {
  const zh = lang === 'zh';
  const [issue, setIssue] = useState<'' | ExtendedHealthIssue>('');
  const results = useRef<HTMLDivElement>(null);
  const [reservedHeight, setReservedHeight] = useState(0);
  const [health, setHealth] = useState<HealthReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [scanBusyId, setScanBusyId] = useState<number | null>(null);
  const [drafts, setDrafts] = useState<Record<number, ScanDraftState>>({});
  const previewUrlsRef = useRef<string[]>([]);

  const erratumForm = useRef<HTMLFormElement>(null);
  const [erratum, setErratum] = useState<{
    page_id: number; question_id: number; label: string; stem: string;
  } | null>(null);
  const [errAnswer, setErrAnswer] = useState('');
  const [errAnalysis, setErrAnalysis] = useState('');
  const [errNotes, setErrNotes] = useState('');
  const [savingErratum, setSavingErratum] = useState(false);
  useEffect(() => {
    if (erratum) erratumForm.current?.querySelector('input')?.focus();
  }, [erratum]);
  function selectErratum(next: typeof erratum) {
    if (savingErratum) return;
    if (next && erratum?.question_id === next.question_id) {
      erratumForm.current?.querySelector('input')?.focus();
      return;
    }
    if ((errAnswer || errAnalysis || errNotes) && !window.confirm(zh
      ? '放弃尚未保存的勘误？' : 'Discard the unsaved correction?')) return;
    setErratum(next);
    setErrAnswer('');
    setErrAnalysis('');
    setErrNotes('');
  }

  useEffect(() => () => {
    for (const url of previewUrlsRef.current) URL.revokeObjectURL(url);
    previewUrlsRef.current = [];
  }, []);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError('');
    void studyApi.materialHealth(course, {
        ...(issue ? { issue } : {}),
        offset,
        limit: PAGE_SIZE,
      })
      .then(result => { if (current) setHealth(result); })
      .catch(err => {
        if (!current) return;
        setError(err instanceof Error ? err.message : String(err));
        setHealth(null);
      })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [course, issue, offset, refresh]);

  const reload = () => setRefresh(n => n + 1);

  function filterPages(next: typeof issue) {
    const box = results.current?.getBoundingClientRect();
    if (box) {
      const roomBelow = document.documentElement.scrollHeight - window.scrollY - window.innerHeight;
      setReservedHeight(Math.min(320, Math.max(0, box.height - roomBelow)));
    }
    setOffset(0);
    setIssue(next);
  }

  async function loadPageImage(pageId: number): Promise<string | null> {
    try {
      const res = await fetchPagePreview(course, pageId);
      if (res.kind === 'image') {
        previewUrlsRef.current.push(res.blobUrl);
        return res.blobUrl;
      }
      return null;
    } catch {
      return null;
    }
  }

  function runScanReview(
    input: Parameters<typeof studyApi.scanReview>[0],
    pageId: number,
    stale = false,
  ): Promise<ScanResult | null> {
    return new Promise<ScanResult | null>((resolve, reject) => {
      void studyApi.scanReview(input, {
        onDone: res => resolve(res),
        onError: (err, res) => {
          if (res) resolve(res);
          else reject(err);
        },
        onCancelled: () => resolve(null),
      }, { course }).catch(reject);
    }).then(async (res): Promise<ScanResult | null> => {
      if (!res) return null;
      if (!isScanSuccess(res)) {
        toast.warning(res.warning || res.error_code || res.code || (zh ? '扫描页操作未完成' : 'Scan review incomplete'));
        return res;
      }
      if (res.status === 'confirmed') {
        setDrafts(prev => {
          const next = { ...prev };
          delete next[pageId];
          return next;
        });
        toast.success(zh ? '校对已确认并写入有效正文' : 'Transcript confirmed and verified');
        reload();
      } else if (res.status === 'rejected') {
        setDrafts(prev => {
          const next = { ...prev };
          delete next[pageId];
          return next;
        });
        toast.info(zh ? '已驳回此扫描草稿' : 'Scan draft rejected');
        reload();
      } else {
        const previewUrl = drafts[pageId]?.previewUrl ?? await loadPageImage(pageId);
        setDrafts(prev => ({
          ...prev,
          [pageId]: {
            id: res.id,
            status: res.status,
            draft_revision: res.draft_revision,
            verified: res.verified,
            text: res.text,
            editedText: res.text,
            provider: res.provider,
            stale,
            previewUrl,
          },
        }));
      }
      return res;
    });
  }

  async function handleReadDraftOffline(pageId: number, stale: boolean) {
    if (scanBusyId !== null) return;
    setScanBusyId(pageId);
    try {
      await runScanReview({ course, id: pageId, review: 'read', offline: true }, pageId, stale);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setScanBusyId(null);
    }
  }

  async function handleRetryScan(pageId: number, num: number) {
    if (scanBusyId !== null) return;
    setScanBusyId(pageId);
    try {
      const res = await runScanReview({ course, id: pageId, review: 'retry', offline: false }, pageId, false);
      if (res && isScanSuccess(res) && res.status === 'pending_review') {
        toast.info(zh ? `第 ${num} 页已重新识别，请对照原图校对后确认` : `Page ${num} re-transcribed. Review against original before confirming.`);
        reload();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setScanBusyId(null);
    }
  }

  async function handleConfirmDraft(pageId: number) {
    const draft = drafts[pageId];
    if (!draft || scanBusyId !== null) return;
    setScanBusyId(pageId);
    try {
      await runScanReview({
        course,
        id: pageId,
        review: 'confirm',
        draft_revision: draft.draft_revision,
        text: draft.editedText,
        offline: true,
      }, pageId, false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/changed|stale|revision/i.test(msg)) {
        toast.warning(zh ? '草稿版本已变化，已为你离线重新读取最新草稿。' : 'Draft revision changed. Reloading latest draft offline.');
        await runScanReview({ course, id: pageId, review: 'read', offline: true }, pageId, true).catch(() => {});
      } else {
        toast.error(msg);
      }
    } finally {
      setScanBusyId(null);
    }
  }

  async function handleRejectDraft(pageId: number) {
    const draft = drafts[pageId];
    if (!draft || scanBusyId !== null) return;
    setScanBusyId(pageId);
    try {
      await runScanReview({
        course,
        id: pageId,
        review: 'reject',
        draft_revision: draft.draft_revision,
        offline: true,
      }, pageId, false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setScanBusyId(null);
    }
  }

  async function submitErratum(e: FormEvent) {
    e.preventDefault();
    if (!erratum || savingErratum || !errAnswer.trim() || !errNotes.trim()) return;
    const { question_id, page_id } = erratum;
    setSavingErratum(true);
    try {
      await studyApi.courseErratum(course, {
        question_id,
        page_id,
        answer: errAnswer.trim(),
        analysis: errAnalysis.trim(),
        version_notes: errNotes.trim(),
      });
      toast.success(zh ? '勘误已记录（不会重算历史成绩）' : 'Erratum saved (historical grades unchanged)');
      setErratum(null);
      setErrAnswer('');
      setErrAnalysis('');
      setErrNotes('');
      reload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingErratum(false);
    }
  }

  const s = health?.summary;
  const counts: Partial<Record<ExtendedHealthIssue, number>> | undefined = s ? {
    scan: s.scan_pages,
    pending_review: s.pending_review,
    stale_draft: s.stale_drafts ?? 0,
    empty: s.empty_pages ?? 0,
    low_density: s.low_density_pages ?? 0,
    conflict: s.conflicts,
    duplicate: s.duplicate_copies,
    version: s.version_files,
    unverified: s.unverified_pages,
  } : undefined;
  void onRunAsyncJob;

  return (
    <section className="nw-course-tools" data-testid="course-material-health">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3><ShieldCheck size={17} aria-hidden />{zh ? '资料健康与扫描校对' : 'Material health & scan review'}</h3>
          {s && (
            <span className="nw-form-help" data-testid="health-summary-counts">
              {zh
                ? `共 ${s.files} 份文件 · ${s.pages} 页（有效 ${s.readable_pages ?? s.pages} · 空白 ${s.empty_pages ?? 0} · 低密度 ${s.low_density_pages ?? 0} · 扫描 ${s.scan_pages}）`
                : `${quantity(s.files, 'file')} · ${quantity(s.pages, 'page')} (${s.readable_pages ?? s.pages} readable · ${s.empty_pages ?? 0} empty · ${s.scan_pages} scanned)`}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <button type="button" className="nw-btn quiet" aria-pressed={issue === 'erratum'} onClick={() => filterPages(issue === 'erratum' ? '' : 'erratum')} data-testid="open-erratum-btn">
            <FileEdit size={14} />{zh ? '原题勘误' : 'Submit erratum'}
          </button>
          <button type="button" className="nw-icon" aria-label={zh ? '刷新资料状态' : 'Refresh'} onClick={reload}>
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      <div className="nw-health-filters" role="group" aria-label={zh ? '按问题筛选' : 'Filter by issue'}>
        {ISSUE_FILTERS.map(f => (
          <button
            key={f.id || 'all'}
            type="button"
            className="nw-btn"
            aria-pressed={issue === f.id}
            onClick={() => filterPages(f.id)}
          >
            {zh ? f.zh : f.en}
            {f.id && counts && (counts[f.id] ?? 0) > 0 && <span>{counts[f.id]}</span>}
          </button>
        ))}
      </div>

      {issue === 'erratum' && !erratum && <p role="status" className="nw-form-help">{zh
        ? '请选择已看过的原题。若列表为空，请先在资料中打开原题，回到本页后刷新。'
        : 'Choose a previously viewed question. If none appear, open an original question and refresh.'}</p>}
      {erratum && (
        <form ref={erratumForm} onSubmit={submitErratum} className="rounded-xl border border-[var(--line)] bg-[var(--paper)] p-3 space-y-2.5 text-sm" data-testid="erratum-form">
          <p className="text-xs text-[var(--mute)]">
            {erratum.label} · {zh ? '提交后不会重算历史成绩。' : 'Historical grades stay unchanged.'}
          </p>
          <p className="break-words">{erratum.stem}</p>
          <details><summary>{zh ? '来源编号' : 'Source IDs'}</summary>
            {zh ? '原题编号' : 'Question ID'} {erratum.question_id} · {zh ? '所属页编号' : 'Page ID'} {erratum.page_id}
          </details>
          <fieldset disabled={savingErratum} className="space-y-2">
          <label className="nw-form-field">
            <span>{zh ? '更正后的参考答案' : 'Corrected answer'}</span>
            <input className="nw-input w-full" type="text" required maxLength={12000} value={errAnswer} onChange={e => setErrAnswer(e.target.value)} />
          </label>
          <label className="nw-form-field">
            <span>{zh ? '补充解析说明（可选）' : 'Analysis note (optional)'}</span>
            <textarea className="nw-input w-full" rows={2} maxLength={12000} value={errAnalysis} onChange={e => setErrAnalysis(e.target.value)} />
          </label>
          <label className="nw-form-field">
            <span>{zh ? '版本备注（必填）' : 'Version note (required)'}</span>
            <input className="nw-input w-full" type="text" required maxLength={2000} placeholder={zh ? '如：第 3 版印刷勘误' : 'e.g., 3rd printing typo'} value={errNotes} onChange={e => setErrNotes(e.target.value)} />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" className="nw-btn" onClick={() => selectErratum(null)}>{zh ? '取消' : 'Cancel'}</button>
            <button type="submit" className="nw-btn primary" disabled={savingErratum || !errAnswer.trim() || !errNotes.trim()} data-testid="erratum-submit-btn">
              {zh ? '保存勘误' : 'Save erratum'}
            </button>
          </div>
          </fieldset>
        </form>
      )}

      <div ref={results} aria-busy={loading} style={{ minHeight: reservedHeight }}>
        {loading ? (
          <p className="text-xs text-[var(--mute)]"><Loader2 size={14} className="inline animate-spin mr-1" />{zh ? '检查资料状态…' : 'Checking materials…'}</p>
        ) : error ? (
          <p className="nw-error" role="alert">{zh ? '资料体检读取失败。' : 'Could not load material health.'} {error}</p>
        ) : !health?.pages.length ? (
          <p className="text-xs text-[var(--mute)] flex items-center gap-1.5">
            <CheckCircle2 size={14} className="text-[var(--good)]" />
            {zh ? '该筛选下没有需要特别处理的页面。' : 'No flagged pages under this filter.'}
          </p>
        ) : (
          <div className="space-y-2">
            {(issue === 'scan' || issue === 'pending_review' || issue === 'stale_draft') && (
              <aside className="nw-scan-note">
                <strong>{zh ? '离线核对草稿，确认后再入库' : 'Review scan drafts offline before confirming'}</strong>
                <p>{zh ? '读取已有草稿全程离线，不会调用视觉模型。重新识别前请确认模型去向；未核对的扫描草稿不会作为有效题目或首要证据。'
                  : 'Reading existing drafts stays offline. Retrying invokes your configured vision route; unverified drafts are never used as verified answers.'}</p>
              </aside>
            )}
            {health.pages.map(page => {
              const peers = [...new Set(Object.values(page.conflicts ?? {}).flat())];
              const source = health.files.find(file => file.file_id === page.file_id);
              const pageState: PageState = page.page_state ?? (page.flags.includes('pending_review') ? 'pending_review' : page.flags.includes('scan') ? 'scan' : 'text');
              const isStaleDraft = (page.flags as string[]).includes('stale_draft');
              const draft = drafts[page.page_id];
              const isPageBusy = scanBusyId === page.page_id;

              return (
              <div key={page.page_id} className="nw-health-page space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <FileText size={13} className="text-[var(--accent)]" />
                    <strong className="text-[var(--ink)]">{page.filename} · p.{page.num}</strong>
                    <span
                      className="nw-health-badge"
                      data-state={isStaleDraft ? 'stale_draft' : pageState}
                      data-testid={`health-state-${page.page_id}`}
                    >
                      {isStaleDraft
                        ? (zh ? '旧稿已过期' : 'Stale draft')
                        : PAGE_STATE_LABELS[pageState]?.[zh ? 0 : 1] ?? pageState}
                    </span>
                    {page.tier && <span className="nw-chip muted">{readableMaterialTier(page.tier, lang)}</span>}
                    {page.flags.filter(f => f !== pageState && f !== 'stale_draft').map(flag => (
                      <span key={flag} data-issue={flag} className="nw-chip muted">
                        {ISSUE_FILTERS.find(f => f.id === flag)?.[lang] ?? flag}
                      </span>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {onOpenPage && (
                      <button type="button" className="nw-btn quiet" onClick={() => onOpenPage(page.page_id, `(${page.filename} p.${page.num})`)}>
                        {zh ? '预览原页' : 'Preview page'}
                      </button>
                    )}
                    {page.errata?.map(question => <button
                      type="button" key={question.question_id} data-testid="erratum-question"
                      className="nw-btn quiet min-w-0 max-w-full"
                      disabled={savingErratum}
                      title={question.stem}
                      onClick={() => selectErratum({
                        ...question, page_id: page.page_id, label: `${page.filename} · p.${page.num}`,
                      })}
                    >
                      <FileEdit size={12} />{zh ? '勘误' : 'Correct'}
                      <span className="truncate max-w-[30ch]">{question.stem}</span>
                    </button>)}
                    {(page.can_transcribe || pageState === 'pending_review' || pageState === 'scan' || isStaleDraft) && (
                      <>
                        {(pageState === 'pending_review' || isStaleDraft) && (
                          <button
                            type="button"
                            className="nw-btn"
                            data-testid={`scan-read-${page.page_id}`}
                            disabled={scanBusyId !== null}
                            onClick={() => void handleReadDraftOffline(page.page_id, isStaleDraft)}
                          >
                            {isPageBusy ? <Loader2 size={13} className="animate-spin" /> : <ScanText size={13} />}
                            {isStaleDraft ? (zh ? '离线核对旧稿' : 'Read stale draft') : (zh ? '离线校对草稿' : 'Review draft (offline)')}
                          </button>
                        )}
                        <button
                          type="button"
                          className={pageState === 'pending_review' ? 'nw-btn quiet' : 'nw-btn'}
                          data-testid={`scan-transcribe-${page.page_id}`}
                          disabled={scanBusyId !== null}
                          onClick={() => void handleRetryScan(page.page_id, page.num)}
                        >
                          {isPageBusy ? <Loader2 size={13} className="animate-spin" /> : <RotateCcw size={13} />}
                          {pageState === 'pending_review' ? (zh ? '重新识别' : 'Retry OCR') : (zh ? '视觉识别扫描页' : 'Transcribe scan')}
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {page.flags.includes('conflict') && (
                  <div className="text-[var(--warn)] flex flex-wrap items-center gap-1">
                    <AlertTriangle size={12} />
                    {zh ? '存在来源冲突，请核对原页。' : 'Conflicting evidence. Compare the source pages.'}
                    {onOpenPage && peers.map(id => <button type="button" key={id} className="nw-btn quiet"
                      onClick={() => onOpenPage(id)}>{zh ? `对照页 #${id}` : `Compare page #${id}`}</button>)}
                  </div>
                )}
                {!!source?.duplicate_names.length && (
                  <p className="text-[var(--mute)]">{zh ? '重复来源' : 'Duplicate sources'} · {source.duplicate_names.join(' · ')}</p>
                )}
                {draft && (
                  <div className="nw-sheet nw-scan-review rounded-xl border border-[var(--warn)]/40 bg-[var(--warn-tint)]/35 p-3 space-y-2.5" data-testid="health-scan-draft">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <strong className="text-xs text-[var(--warn)]">
                        {draft.stale
                          ? (zh ? '旧草稿已过期，请对照原图修订或重新识别' : 'Stale draft — inspect original image before confirming or retrying')
                          : (zh ? `待校对草稿 · 识别引擎：${draft.provider}（未核验）` : `Pending review · ${draft.provider} (unverified)`)}
                      </strong>
                      <button
                        type="button"
                        className="nw-icon"
                        aria-label={zh ? '收起校对面板' : 'Close review'}
                        onClick={() => setDrafts(prev => {
                          const next = { ...prev };
                          delete next[page.page_id];
                          return next;
                        })}
                      >
                        <X size={14} />
                      </button>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-start">
                      {draft.previewUrl ? (
                        <figure className="rounded-lg overflow-hidden border border-[var(--line)] bg-[var(--paper)]">
                          <img src={draft.previewUrl} alt={`${page.filename} p.${page.num}`} className="w-full max-h-72 object-contain" />
                        </figure>
                      ) : (
                        <div className="rounded-lg border border-dashed border-[var(--line)] p-4 text-xs text-[var(--mute)]">
                          {zh ? '当前页暂无缩略图，可点上方「预览原页」核对。' : 'No preview image available. Use Preview page above.'}
                        </div>
                      )}
                      <div className="space-y-2">
                        <label className="nw-form-field">
                          <span className="text-xs font-medium">{zh ? '校对并修订正文（确认后离线写入）' : 'Edit transcript before confirming (saved offline)'}</span>
                          <textarea
                            rows={7}
                            className="nw-input w-full text-xs"
                            data-testid={`scan-draft-editor-${page.page_id}`}
                            disabled={scanBusyId !== null}
                            value={draft.editedText}
                            onChange={e => setDrafts(prev => ({
                              ...prev,
                              [page.page_id]: { ...prev[page.page_id], editedText: e.target.value },
                            }))}
                          />
                        </label>
                        <div className="flex flex-wrap items-center justify-end gap-1.5">
                          <button
                            type="button"
                            className="nw-btn quiet"
                            data-testid={`scan-reject-${page.page_id}`}
                            disabled={scanBusyId !== null}
                            onClick={() => void handleRejectDraft(page.page_id)}
                          >
                            <Trash2 size={13} />{zh ? '驳回草稿' : 'Reject'}
                          </button>
                          <button
                            type="button"
                            className="nw-btn"
                            disabled={scanBusyId !== null}
                            onClick={() => void handleRetryScan(page.page_id, page.num)}
                          >
                            <RotateCcw size={13} />{zh ? '重新识别' : 'Retry'}
                          </button>
                          <button
                            type="button"
                            className="nw-btn primary"
                            data-testid={`scan-confirm-${page.page_id}`}
                            disabled={scanBusyId !== null || !draft.editedText.trim()}
                            onClick={() => void handleConfirmDraft(page.page_id)}
                          >
                            <Check size={13} />{zh ? '确认并入库' : 'Confirm & verify'}
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>
              );
            })}
          </div>
        )}
      </div>
      {!loading && health && (offset > 0 || health.has_more) && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="text-[var(--mute)]">{health.offset + 1}–{health.offset + health.pages.length} / {health.total}</span>
          <div className="flex gap-2">
            <button type="button" className="nw-btn quiet" disabled={offset === 0}
              onClick={() => setOffset(n => Math.max(0, n - PAGE_SIZE))}>{zh ? '上一组' : 'Previous'}</button>
            <button type="button" className="nw-btn quiet" disabled={!health.has_more}
              onClick={() => setOffset(n => n + PAGE_SIZE)}>{zh ? '下一组' : 'Next'}</button>
          </div>
        </div>
      )}
    </section>
  );
}

export function NaiwaPackageBar({
  course, lang, onImported,
}: {
  course: string;
  lang: Lang;
  onImported: (courseName: string) => Promise<void>;
}) {
  const zh = lang === 'zh';
  const [includePrivate, setIncludePrivate] = useState(false);
  const [versionNotes, setVersionNotes] = useState('');
  const [exporting, setExporting] = useState(false);

  async function handleExport() {
    setExporting(true);
    try {
      await downloadNaiwaPackage(course, { private: includePrivate, version_notes: versionNotes });
      toast.success(includePrivate
        ? (zh ? '已导出含个人进度的 .naiwa 课程包' : 'Exported private .naiwa package')
        : (zh ? '已导出纯净分享版 .naiwa 课程包（不含个人进度）' : 'Exported pure .naiwa course package'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  }

  return (
    <section className="nw-course-tools" data-testid="naiwa-package-bar">
      <div>
        <h3>
          <Package size={17} aria-hidden />
          {zh ? '.naiwa 课程包' : '.naiwa course package'}
        </h3>
        <p className={includePrivate ? 'nw-form-help nw-private' : 'nw-form-help'} role="status">
          {includePrivate
            ? (zh ? '此包将包含个人作答、复习记录与掌握进度，请妥善保管。' : 'Includes personal answers, review history and mastery. Keep this copy private.')
            : (zh ? '分享版包含课程结构、题库、来源和勘误，不含个人进度。' : 'Share the course outline, questions, references and corrections without personal progress.')}
        </p>
      </div>
      <div className="nw-package-actions">
        <input
          type="text"
          className="nw-input"
          aria-label={zh ? '版本备注' : 'Version notes'}
          placeholder={zh ? '版本备注（可选）' : 'Version notes (optional)'}
          disabled={exporting}
          value={versionNotes}
          onChange={e => setVersionNotes(e.target.value)}
        />
        <label className="nw-package-progress">
          <input type="checkbox" checked={includePrivate} disabled={exporting} onChange={e => setIncludePrivate(e.target.checked)} />
          <span>{zh ? '附带个人进度' : 'Include personal progress'}</span>
        </label>
        <button type="button" className="nw-btn primary" disabled={exporting} data-testid="export-naiwa-btn" onClick={() => void handleExport()}>
          {exporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
          {zh ? '导出 .naiwa' : 'Export .naiwa'}
        </button>
      </div>
      <NaiwaPackageImport course={course} lang={lang} onImported={onImported} />
    </section>
  );
}

export function NaiwaPackageImport({
  course, courseNames = [], lang, onImported, onBusy,
}: {
  course?: string;
  courseNames?: string[];
  lang: Lang;
  onImported: (name: string) => Promise<void>;
  onBusy?: (busy: boolean) => void;
}) {
  const zh = lang === 'zh';
  const [name, setName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [importPrivate, setImportPrivate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [importResult, setImportResult] = useState<NaiwaRestoreResult | null>(null);
  const target = course ?? name.trim();
  const invalid = !course && validateNewName(target, '', courseNames);
  const resultVerb = importResult?.created ? (zh ? '已导入' : 'Imported') : (zh ? '已更新' : 'Updated');
  const progressNote = importResult?.private_imported
    ? (zh ? '已恢复个人进度' : 'Personal progress restored')
    : !importResult?.created ? (zh ? '已保留本地进度' : 'Local progress retained') : '';

  async function handleImport(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!file || invalid || busy) return;
    const form = e.currentTarget;
    setBusy(true);
    onBusy?.(true);
    setError('');
    setImportResult(null);
    try {
      const res = await importNaiwaPackage(target, file, { private: !course && importPrivate });
      setImportResult(res);
      setFile(null);
      setName('');
      setImportPrivate(false);
      form.reset();
      toast.success(res.created
        ? (zh ? `已导入新课程「${res.course}」${res.private_imported ? '，已恢复个人进度' : ''}` : `Imported ${res.course}${res.private_imported ? ' with personal progress' : ''}`)
        : (zh ? `已更新「${res.course}」，本地学习进度已保留` : `Updated ${res.course} while preserving your progress`));
      await onImported(res.course);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      onBusy?.(false);
    }
  }

  const submit = (
    <button type="submit" className={course ? 'nw-btn' : 'nw-form-button primary'}
      disabled={busy || !file || Boolean(invalid)} data-testid="naiwa-import-submit">
      {busy ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
      {course ? (zh ? '更新课程' : 'Update course') : (zh ? '导入为新课程' : 'Import as new course')}
    </button>
  );

  return (
    <form className={course ? 'nw-package-update' : 'nw-package-new'} onSubmit={handleImport} data-testid="naiwa-import-form">
      <div>
        {course
          ? <strong>{zh ? `更新「${course}」` : `Update ${course}`}</strong>
          : <h3><Package size={17} aria-hidden />{zh ? '从课程包导入' : 'Import a course package'}</h3>}
        <p className="nw-form-help">{course
          ? (zh ? '更新课程内容，保留本机学习进度和复习计划。' : 'Replace course content and keep local progress and review schedules.')
          : (zh ? '选择 .naiwa 文件后，可修改课程名称。已有课程请从详情中更新。' : 'Choose a .naiwa file and set its course name. Use course details to update an existing course.')}</p>
      </div>
      {importResult && (
        <p className="nw-package-result" role="status" data-testid="naiwa-import-result" title={importResult.revision}>
          {`${resultVerb} ${importResult.course} (${importResult.revision.slice(0, 8)}) · `}
          {zh
            ? `${importResult.concepts} 个考点 · ${importResult.questions} 道题 · ${importResult.sources} 处来源`
            : `${quantity(importResult.concepts, 'topic')} · ${quantity(importResult.questions, 'question')} · ${quantity(importResult.sources, 'source')}`}
          {progressNote && ` · ${progressNote}`}
        </p>
      )}
      <div className="nw-package-actions">
        <label className="nw-package-file">
          {file ? <CheckCircle2 size={19} aria-hidden /> : <FolderOpen size={19} aria-hidden />}
          <span>
            <strong>{file ? file.name : (zh ? '选择 .naiwa 课程包' : 'Choose a .naiwa package')}</strong>
            {!course && <small>{file ? `${(file.size / 1024).toFixed(1)} KiB` : (zh ? '最大 64 MiB' : 'Up to 64 MiB')}</small>}
          </span>
          <input type="file" accept=".naiwa" disabled={busy} required data-testid="naiwa-package-file"
            aria-label={zh ? '选择 .naiwa 课程包' : 'Choose a .naiwa package'}
            onChange={e => {
              const next = e.target.files?.[0] ?? null;
              setImportResult(null);
              if (next && (!next.size || next.size > MAX_NAIWA_PACKAGE_BYTES)) {
                e.target.value = '';
                setFile(null);
                setError(zh ? '课程包不能为空，且最大为 64 MiB。' : 'Choose a non-empty course package up to 64 MiB.');
                return;
              }
              setFile(next);
              setError('');
              if (!course && next && (!name || (file && name === suggestedName(file)))) {
                setName(suggestedName(next));
              }
            }} />
        </label>
        {course && submit}
      </div>
      {!course && (
        <label className="nw-form-field">
          <span>{zh ? '新课程名称' : 'New course name'}</span>
          <input className="nw-form-input" value={name} required={Boolean(file)} disabled={busy} maxLength={120}
            placeholder={zh ? '默认使用文件名' : 'Defaults to the filename'}
            data-testid="naiwa-import-name" onChange={e => { setName(e.target.value); setError(''); setImportResult(null); }} />
          {invalid === 'duplicate' && <span className="nw-form-help">{zh
            ? '更新已有课程请使用该课程详情中的更新入口。' : 'To update an existing course, use the update action in its details.'}</span>}
        </label>
      )}
      {!course && <div className="nw-form-row">
        <label className="nw-package-progress">
          <input type="checkbox" checked={importPrivate} disabled={busy} onChange={e => setImportPrivate(e.target.checked)} />
          <span>{zh ? '恢复包内个人学习进度' : 'Restore personal progress from this package'}</span>
        </label>
        {submit}
      </div>}
      {error && <p className="nw-error" role="alert">{error}</p>}
    </form>
  );
}
