import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle, CheckCircle2, Download, FileEdit, FileText, FolderOpen, Loader2, Package, RefreshCw,
  ScanText, ShieldCheck, Upload,
} from 'lucide-react';
import { downloadNaiwaPackage, importNaiwaPackage, MAX_NAIWA_PACKAGE_BYTES, studyApi } from '@/lib/api';
import { validateNewName } from '@/lib/libraryState';
import type {
  Lang, MaterialHealthIssue, MaterialHealthResponse, NaiwaRestoreResult, ScanTranscribeResult,
} from '@/lib/types';
import { toast } from './ui/sonner';
import '@/styles/settings.css';

const ISSUE_FILTERS: ReadonlyArray<{ id: '' | MaterialHealthIssue; zh: string; en: string }> = [
  { id: '', zh: '全部', en: 'All' },
  { id: 'scan', zh: '扫描页', en: 'Scanned' },
  { id: 'pending_review', zh: '待核对', en: 'Pending review' },
  { id: 'conflict', zh: '来源冲突', en: 'Conflicts' },
  { id: 'duplicate', zh: '重复', en: 'Duplicates' },
  { id: 'version', zh: '相近版本', en: 'Related versions' },
  { id: 'unverified', zh: '未核验', en: 'Unverified' },
];
const PAGE_SIZE = 20;
const quantity = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const suggestedName = (file: File) => Array.from(file.name.replace(/\.naiwa$/i, '')).slice(0, 120).join('');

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
  const [issue, setIssue] = useState<'' | MaterialHealthIssue>('');
  const results = useRef<HTMLDivElement>(null);
  const [reservedHeight, setReservedHeight] = useState(0);
  const [health, setHealth] = useState<MaterialHealthResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [transcribingId, setTranscribingId] = useState<number | null>(null);
  const [drafts, setDrafts] = useState<Record<number, ScanTranscribeResult>>({});

  // Quiet public original question erratum form
  const [erratumOpen, setErratumOpen] = useState(false);
  const [qId, setQId] = useState('');
  const [pId, setPId] = useState('');
  const [errAnswer, setErrAnswer] = useState('');
  const [errAnalysis, setErrAnalysis] = useState('');
  const [errNotes, setErrNotes] = useState('');
  const [savingErratum, setSavingErratum] = useState(false);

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
    // Changing filters on the last card can otherwise pull the clicked
    // control down by several rows when the document shrinks.
    const box = results.current?.getBoundingClientRect();
    if (box) {
      const roomBelow = document.documentElement.scrollHeight - window.scrollY - window.innerHeight;
      setReservedHeight(Math.min(320, Math.max(0, box.height - roomBelow)));
    }
    setOffset(0);
    setIssue(next);
  }

  async function transcribePage(pageId: number, num: number) {
    if (!onRunAsyncJob || transcribingId !== null) return;
    setTranscribingId(pageId);
    try {
      const res = await onRunAsyncJob<ScanTranscribeResult>(
        'scan_transcribe',
        { course, id: pageId },
        zh ? `转写扫描页 · p.${num}` : `Transcribing scan p.${num}`,
      );
      if (!res) return;
      if (res.error || res.code) {
        toast.warning(res.warning || res.error || res.code || '');
        return;
      }
      setDrafts(prev => ({ ...prev, [pageId]: res }));
      toast.info(zh ? '转写草稿已生成，标为待核对（未自动记入已核验板书）' : 'Scan draft saved as pending review (unverified)');
      reload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setTranscribingId(null);
    }
  }

  async function submitErratum(e: FormEvent) {
    e.preventDefault();
    const question_id = Number(qId);
    const page_id = Number(pId);
    if (!Number.isSafeInteger(question_id) || question_id < 1 || !Number.isSafeInteger(page_id) || page_id < 1) {
      toast.error(zh ? '请输入有效的题目 ID 与页码 ID' : 'Enter valid question and page IDs');
      return;
    }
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
      setErratumOpen(false);
      setQId('');
      setPId('');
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
  const counts = s && {
    scan: s.scan_pages, pending_review: s.pending_review, conflict: s.conflicts,
    duplicate: s.duplicate_copies, version: s.version_files, unverified: s.unverified_pages,
  };

  return (
    <section className="nw-course-tools" data-testid="course-material-health">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3><ShieldCheck size={17} aria-hidden />{zh ? '资料可信度与扫描页' : 'Material health & scans'}</h3>
          {s && (
            <span className="nw-form-help">
              {zh ? `已检查 ${s.files} 份文件 · ${s.pages} 页` : `${quantity(s.files, 'file')} · ${quantity(s.pages, 'page')} checked`}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <button type="button" className="nw-btn quiet" aria-expanded={erratumOpen} onClick={() => setErratumOpen(v => !v)} data-testid="open-erratum-btn">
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
            {f.id && counts && counts[f.id] > 0 && <span>{counts[f.id]}</span>}
          </button>
        ))}
      </div>

      {erratumOpen && (
        <form onSubmit={submitErratum} className="rounded-xl border border-[var(--line)] bg-[var(--paper)] p-3 space-y-2 text-sm" data-testid="erratum-form">
          <p className="text-xs text-[var(--mute)]">
            {zh ? '仅对已看过的公开原题提交答案或解析勘误，提交后不会重算历史成绩。' : 'Submit corrections for viewed public original questions. Historical grades are not recalculated.'}
          </p>
          <div className="grid grid-cols-2 gap-2">
            <input className="nw-input" type="number" required placeholder={zh ? '原题 ID (question_id)' : 'Question ID'} value={qId} onChange={e => setQId(e.target.value)} />
            <input className="nw-input" type="number" required placeholder={zh ? '页码 ID (page_id)' : 'Page ID'} value={pId} onChange={e => setPId(e.target.value)} />
          </div>
          <input className="nw-input w-full" type="text" required placeholder={zh ? '更正后的答案' : 'Corrected answer'} value={errAnswer} onChange={e => setErrAnswer(e.target.value)} />
          <textarea className="nw-input w-full" rows={2} placeholder={zh ? '补充解析说明' : 'Analysis note'} value={errAnalysis} onChange={e => setErrAnalysis(e.target.value)} />
          <input className="nw-input w-full" type="text" placeholder={zh ? '版本备注（如：第 3 版印刷勘误）' : 'Version note'} value={errNotes} onChange={e => setErrNotes(e.target.value)} />
          <div className="flex justify-end gap-2">
            <button type="button" className="nw-btn" onClick={() => setErratumOpen(false)}>{zh ? '取消' : 'Cancel'}</button>
            <button type="submit" className="nw-btn primary" disabled={savingErratum} data-testid="erratum-submit-btn">
              {zh ? '保存勘误' : 'Save erratum'}
            </button>
          </div>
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
            {issue === 'scan' && (
              <aside className="nw-scan-note">
                <strong>{zh ? '先看原页，再决定是否转写' : 'Preview the scan first'}</strong>
                <p>{zh ? '转写后，请对照原页检查公式、数字和单位。草稿在核对前会保留未核验标记。'
                  : 'Check formulas, numbers and units against the original. Drafts stay unverified until reviewed.'}</p>
              </aside>
            )}
            {health.pages.map(page => {
              const peers = [...new Set(Object.values(page.conflicts ?? {}).flat())];
              const source = health.files.find(file => file.file_id === page.file_id);
              return (
              <div key={page.page_id} className="nw-health-page space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <FileText size={13} className="text-[var(--accent)]" />
                    <strong className="text-[var(--ink)]">{page.filename} · p.{page.num}</strong>
                    {page.tier && <span className="nw-chip muted">{page.tier}</span>}
                    {page.flags.map(flag => <span key={flag} data-issue={flag} className="nw-chip muted">{ISSUE_FILTERS.find(f => f.id === flag)?.[lang] ?? flag}</span>)}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {onOpenPage && (
                      <button type="button" className="nw-btn quiet" onClick={() => onOpenPage(page.page_id, `(${page.filename} p.${page.num})`)}>
                        {zh ? '预览来源' : 'Preview source'}
                      </button>
                    )}
                    {page.can_transcribe && onRunAsyncJob && (
                      <button
                        type="button"
                        className="nw-btn"
                        data-testid={`scan-transcribe-${page.page_id}`}
                        disabled={transcribingId !== null}
                        onClick={() => void transcribePage(page.page_id, page.num)}
                      >
                        {transcribingId === page.page_id ? <Loader2 size={13} className="animate-spin" /> : <ScanText size={13} />}
                        {page.flags.includes('pending_review')
                          ? (zh ? '读取待核对转写' : 'View pending transcript')
                          : (zh ? '按需转写扫描页' : 'Transcribe scan')}
                      </button>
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
                {drafts[page.page_id]?.text && (
                  <div className="rounded-lg border border-[var(--warn)]/40 bg-[var(--warn-tint)]/55 p-2 space-y-1" data-testid="health-scan-draft">
                    <strong className="text-[var(--warn)]">
                      {zh ? '转写草稿 · 待核对（未核验）' : 'Draft transcript · pending review (unverified)'}
                    </strong>
                    <p className="whitespace-pre-wrap text-[var(--ink)]">{drafts[page.page_id].text}</p>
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
