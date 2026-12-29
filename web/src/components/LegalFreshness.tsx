import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ExternalLink, FileText, Scale } from 'lucide-react';
import { apiPost, studyApi, type LegalGroups, type SourceReference } from '../lib/api';
import { useWorkspace } from '../lib/workspaceStore';
import type { Lang } from '../lib/types';
import '../styles/legal-freshness.css';

type Citation = {
  title: string;
  article: string;
  year: string;
  page_id: number;
  status: 'unchecked' | 'updated' | 'repealed' | 'current';
  reason?: '' | 'wording' | 'edition' | 'repealed';
  original_text?: string;
  latest_text?: string;
  full_title?: string;
  checked_at?: number;
  effective_date?: string;
  source_url?: string;
  stale?: boolean;
  source?: SourceReference | null;
  page_count?: number;
  editions?: Array<{
    year: string;
    status: 'updated' | 'current' | 'unchecked' | 'repealed';
    reason?: string;
    source: SourceReference | null;
    page_count: number;
  }>;
};

export type LegalReport = {
  items: Citation[];
  total: number;
  offset: number;
  old_syllabus: boolean;
  legal_update: Citation | null;
  unavailable?: boolean;
  grouped?: boolean;
  anomaly_count?: number;
  has_more?: boolean;
};

type Props = {
  course: string;
  conceptId?: number;
  lang: Lang;
  onChange?: () => void;
};

const recordKey = (item: Citation) => [item.title, item.article, item.year].join('|');
const sourceUrl = /^https:\/\/(?:flk\.npc\.gov\.cn\/detail|openstd\.samr\.gov\.cn\/bzgk\/std\/newGbInfo)\?/;

function editionStatusLabel(status: string, zh: boolean): string {
  switch (status) {
    case 'updated': return zh ? '已更新' : 'Updated';
    case 'repealed': return zh ? '已废止' : 'Repealed';
    case 'current': return zh ? '现行' : 'Current';
    default: return zh ? '待核查' : 'Unchecked';
  }
}

export function LegalNotice({ report, lang, busy, verify, switchSyllabus, paginate, onOpenSource }: {
  report: LegalReport;
  lang: Lang;
  busy: string;
  verify: (item: Citation) => void;
  switchSyllabus: (old: boolean) => void;
  paginate: (offset: number) => void;
  onOpenSource?: (ref: SourceReference) => void;
}) {
  const zh = lang === 'zh';
  const next = report.offset + report.items.length;
  return <div className="law-check-panel">
    <p className="law-check-help">{zh
      ? '点击核查后，仅向国家法律法规数据库发送法规名称，或向国家标准全文公开系统发送标准编号。条号和版本在本机比对，课件和笔记不会上传。'
      : 'Only the selected law title or standard number goes to the NPC or SAMR registry. Articles and editions are compared locally. No notes or course files are sent.'}</p>
    <label className="law-syllabus">
      <input type="checkbox" checked={report.old_syllabus} disabled={!!busy}
        onChange={event => switchSyllabus(event.currentTarget.checked)} />
      {zh ? '按课件旧版考纲' : 'Use the original syllabus'}
      <small>{report.old_syllabus
        ? (zh ? '本课程按课件讲解、出题' : 'Teach and test from the slides')
        : (zh ? '讲解和出题优先采用已核验的现行条文' : 'Use verified current text for lessons and quizzes')}</small>
    </label>
    {report.items.map(item => {
      const key = recordKey(item);
      const changed = item.status === 'updated' || item.status === 'repealed';
      const title = item.title.startsWith('GB') ? item.title : '《' + item.title + '》';
      const label = [title, item.article, item.year && '(' + item.year + ')'].filter(Boolean).join(' ');
      return <section className="law-entry nw-legal-group" key={key} aria-label={label}>
        <div className="law-check-row">
          <strong>{label}</strong>
          <div className="flex items-center gap-1.5">
            {item.source && onOpenSource && (
              <button type="button" className="study-quiet" onClick={() => onOpenSource(item.source!)}>
                <FileText size={13} aria-hidden />{zh ? '定位原文' : 'Open source'}
              </button>
            )}
            <button type="button" className="study-quiet" disabled={!!busy}
              onClick={() => verify(item)} aria-label={(zh ? '联网核查 ' : 'Check online ') + label}>
              {busy === key ? (zh ? '核查中…' : 'Checking…')
                : item.checked_at ? (zh ? '重新核查' : 'Check again') : (zh ? '联网核查' : 'Check online')}
            </button>
          </div>
        </div>
        {item.editions && item.editions.length > 0 && (
          <div className="flex flex-wrap gap-1.5 text-xs">
            {item.editions.map((ed, idx) => (
              <span key={`${ed.year}-${idx}`} className="nw-chip muted">
                {ed.year || (zh ? '未注年份' : 'No year')} · {editionStatusLabel(ed.status, zh)}
                {ed.page_count > 0 ? (zh ? ` · ${ed.page_count} 页` : ` · ${ed.page_count}p`) : ''}
              </span>
            ))}
          </div>
        )}
        {changed && <>
          <strong className="law-warning">{item.status === 'repealed'
            ? (zh ? '⚠️ 引用版本已废止' : '⚠️ Cited version repealed')
            : (zh ? '⚠️ 课件法条可能已更新' : '⚠️ The cited law may have changed')}</strong>
          <div className="law-compare">
            <div><b>{zh ? '课件原条文' : 'Course excerpt'}</b>
              <p>{item.original_text || item.source?.quote || label}</p>
            </div>
            <div><b>{zh ? '最新现行条文' : 'Current text'}</b>
              <p>{item.status === 'repealed' ? (zh ? '已废止，无现行正文。' : 'Repealed. No current text.')
                : item.latest_text || (zh ? '仅核验到版本，条文请查看官方来源。' : 'Only the edition was verified. See the source for wording.')}</p>
            </div>
          </div>
          {item.latest_text && <small>{zh
            ? '按相同条号对照。修订时条号可能重排，课件也可能使用了概述。'
            : 'Compared by article number. Articles may be renumbered and slides may paraphrase.'}</small>}
        </>}
        {item.status === 'current' && item.latest_text && <details className="law-current">
          <summary>{zh ? '查看已核验的现行条文' : 'Read verified current text'}</summary>
          <p>{item.latest_text}</p>
        </details>}
        {item.checked_at && <div className="law-check-meta">
          {item.status === 'current' && <span>{item.latest_text
            ? (zh ? '已核验现行条文' : 'Current article retrieved')
            : (zh ? '仅核验版本，未核对条文正文' : 'Edition checked, wording unverified')}</span>}
          <span>{item.full_title}</span>
          {item.effective_date && <span>{zh ? '生效 ' : 'Effective '}{item.effective_date}</span>}
          <span>{zh ? '核查于 ' : 'Checked '}{new Date(item.checked_at * 1000).toLocaleDateString(zh ? 'zh-CN' : 'en')}</span>
          {item.stale && <strong>{zh ? '核查已超过 24 小时，建议重新核查' : 'Checked over 24 hours ago. Recheck recommended.'}</strong>}
          {item.source_url && sourceUrl.test(item.source_url) &&
            <a href={item.source_url} target="_blank" rel="noopener noreferrer">
              {zh ? '官方来源' : 'Official source'} <ExternalLink size={13} aria-hidden />
            </a>}
        </div>}
      </section>;
    })}
    {(report.offset > 0 || next < report.total || report.has_more) && <div className="law-check-row">
      <button type="button" className="study-quiet" disabled={!!busy || report.offset === 0}
        onClick={() => paginate(Math.max(0, report.offset - 6))}>{zh ? '上一页' : 'Previous'}</button>
      <small>{report.items.length ? `${report.offset + 1}–${next}` : '0'} / {report.total}</small>
      <button type="button" className="study-quiet" disabled={!!busy || (!report.has_more && next >= report.total)}
        onClick={() => paginate(next)}>{zh ? '下一页' : 'Next'}</button>
    </div>}
  </div>;
}

function adaptGroups(groups: LegalGroups): LegalReport {
  const items: Citation[] = groups.items.map(g => ({
    title: g.title,
    article: g.article,
    year: g.year,
    page_id: g.page_id,
    status: g.status,
    reason: g.reason as Citation['reason'],
    source: g.source,
    page_count: g.page_count,
    editions: g.editions,
    original_text: g.source?.quote,
  }));
  const firstAnomaly = items.find(i => i.status === 'updated' || i.status === 'repealed') ?? null;
  return {
    items,
    total: groups.total,
    offset: groups.offset,
    old_syllabus: groups.old_syllabus,
    legal_update: firstAnomaly,
    grouped: true,
    anomaly_count: groups.anomaly_count,
    has_more: groups.has_more,
  };
}

function CitationList({ course, conceptId, lang, onChange }: Props) {
  const zh = lang === 'zh';
  const ui = useWorkspace();
  const [report, setReport] = useState<LegalReport>();
  const [anomaliesOnly, setAnomaliesOnly] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState(false);
  const [open, setOpen] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const reqSeq = useRef(0);
  const scope = { course, concept_id: conceptId };

  // On Today home, load grouped anomalies only so hundreds of citations never push
  // the primary study CTA off the first screen (#75).
  useEffect(() => {
    const seq = ++reqSeq.current;
    const controller = new AbortController();
    pending.current = controller;
    void studyApi.legalGroups(course, {
      anomalies_only: true,
      limit: 6,
      ...(conceptId ? { concept_id: conceptId } : {}),
    })
      .then(result => {
        if (controller.signal.aborted || seq !== reqSeq.current) return;
        const adapted = adaptGroups(result);
        setReport(adapted);
        setAnomaliesOnly(true);
        // Never auto-open on Today home; only expand inside a specific concept when an anomaly exists.
        setOpen(Boolean(conceptId && result.anomaly_count > 0));
      })
      .catch(() => { /* Do not show a prompt unless local detection succeeded. */ });
    return () => {
      controller.abort();
      reqSeq.current++;
    };
  }, [course, conceptId]);

  async function loadGrouped(nextAnomaliesOnly: boolean, offset = 0) {
    if (busy) return;
    const seq = ++reqSeq.current;
    setBusy('page');
    setError(false);
    try {
      const result = await studyApi.legalGroups(course, {
        anomalies_only: nextAnomaliesOnly,
        offset,
        limit: 6,
        ...(conceptId ? { concept_id: conceptId } : {}),
      });
      if (seq !== reqSeq.current) return;
      setAnomaliesOnly(nextAnomaliesOnly);
      setReport(adaptGroups(result));
    } catch {
      if (seq === reqSeq.current) setError(true);
    } finally {
      if (seq === reqSeq.current) setBusy('');
    }
  }

  async function run(action: 'legal_verify' | 'study_settings', extra: object, key: string) {
    if (busy || !report) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(key);
    setError(false);
    try {
      if (action === 'study_settings') {
        const settings = await apiPost<{ old_syllabus: boolean }>(action, { course, ...extra }, undefined, controller.signal);
        if (controller.signal.aborted) return;
        setReport({ ...report, old_syllabus: settings.old_syllabus });
        onChange?.();
      } else {
        const next = await apiPost<LegalReport & { grouped?: true; anomaly_count?: number; has_more?: boolean }>(
          action,
          { ...scope, grouped: true, limit: 6, ...(anomaliesOnly ? { anomalies_only: true } : {}), ...extra },
          undefined,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setReport(next.grouped ? adaptGroups(next as unknown as LegalGroups) : next);
        if (next.unavailable) { setError(true); return; }
        if (conceptId && (next.legal_update || report.legal_update || next.items.some(item => item.latest_text))) {
          onChange?.();
        }
      }
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      if (!controller.signal.aborted) setBusy('');
    }
  }

  async function openSource(ref: SourceReference) {
    try {
      const resolved = await studyApi.resolveSource(course, ref);
      ui.source.set({
        pageId: resolved.page_id,
        cite: resolved.cite || (resolved.filename ? `(${resolved.filename} p.${resolved.num ?? ''})` : ''),
        quote: resolved.quote,
      });
    } catch {
      if (ref.page_id) {
        ui.source.set({ pageId: ref.page_id, cite: ref.cite || '', quote: ref.quote });
      }
    }
  }

  const anomalyCount = report?.anomaly_count ?? 0;
  // Hide completely when no anomalies exist on Today (keep course-level home uncluttered #75)
  // unless the user already toggled to view all groups or we're inside a concept with citations.
  if (!report) return null;
  if (!conceptId && anomalyCount === 0 && anomaliesOnly && report.total === 0) return null;
  if (conceptId && report.total === 0 && anomalyCount === 0) return null;

  return <aside className="law-check nw-legal-group" data-warning={anomalyCount > 0} data-testid="legal-freshness">
    <button type="button" className="law-check-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
      <Scale size={16} aria-hidden />
      {zh ? '法条/规范核查' : 'Law & standard check'}
      <span>
        {anomalyCount > 0
          ? (zh ? `${anomalyCount} 组可能有更新（已归并同类版本）` : `${anomalyCount} grouped update(s)`)
          : (zh ? `已归并 ${report.total} 组引用 · 暂无异常` : `${report.total} grouped · no anomalies`)}
      </span>
      {anomalyCount > 0 && <strong className="law-warning">
        {zh ? '⚠️ 课件法条可能已更新' : '⚠️ Cited law may have changed'}
      </strong>}
      <ChevronDown size={15} aria-hidden />
    </button>
    {open && <>
      {error && <p role="alert">{zh ? '未能确认结果，请检查网络或到官方来源核对。已有核查记录将保留。'
        : 'Could not confirm the result. Check the connection or official source. Existing results were kept.'}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-2 text-xs">
        <span className="text-[var(--mute)]">
          {anomaliesOnly
            ? (zh ? '仅展示已检测到更新或废止的归并项' : 'Showing grouped anomalies only')
            : (zh ? `全部归并标准（共 ${report.total} 组）` : `All grouped standards (${report.total})`)}
        </span>
        <button
          type="button"
          className="study-quiet"
          data-testid="legal-toggle-scope"
          disabled={!!busy}
          onClick={() => void loadGrouped(!anomaliesOnly, 0)}
        >
          {anomaliesOnly
            ? (zh ? '查看全部归并标准' : 'Show all grouped standards')
            : (zh ? '仅看异常更新' : 'Anomalies only')}
        </button>
      </div>
      {report.items.length === 0 && anomaliesOnly ? (
        <p className="law-check-help px-3 py-2">
          {zh ? '目前尚未检出影响结论的法条更新。可点右上角按需核查全部归并标准。'
            : 'No anomalies detected yet. Switch to all grouped standards to inspect or verify specific citations.'}
        </p>
      ) : (
        <LegalNotice report={report} lang={lang} busy={busy}
          onOpenSource={ref => void openSource(ref)}
          verify={item => void run('legal_verify', {
            title: item.title, article: item.article, consent: true, refresh: !!item.checked_at,
          }, recordKey(item))}
          switchSyllabus={old_syllabus => void run('study_settings', { old_syllabus }, 'syllabus')}
          paginate={offset => void loadGrouped(anomaliesOnly, offset)} />
      )}
    </>}
  </aside>;
}

export default function LegalFreshness(props: Props) {
  return props.course ? <CitationList key={JSON.stringify([props.course, props.conceptId])} {...props} /> : null;
}
