import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ExternalLink, Scale } from 'lucide-react';
import { apiPost } from '../lib/api';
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
};

export type LegalReport = {
  items: Citation[];
  total: number;
  offset: number;
  old_syllabus: boolean;
  legal_update: Citation | null;
  unavailable?: boolean;
};

type Props = {
  course: string;
  conceptId?: number;
  lang: Lang;
  onChange?: () => void;
};

const recordKey = (item: Citation) => [item.title, item.article, item.year].join('|');
const sourceUrl = /^https:\/\/(?:flk\.npc\.gov\.cn\/detail|openstd\.samr\.gov\.cn\/bzgk\/std\/newGbInfo)\?/;

export function LegalNotice({ report, lang, busy, verify, switchSyllabus, paginate }: {
  report: LegalReport;
  lang: Lang;
  busy: string;
  verify: (item: Citation) => void;
  switchSyllabus: (old: boolean) => void;
  paginate: (offset: number) => void;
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
      return <section className="law-entry" key={key} aria-label={label}>
        <div className="law-check-row">
          <strong>{label}</strong>
          <button type="button" className="study-quiet" disabled={!!busy}
            onClick={() => verify(item)} aria-label={(zh ? '联网核查 ' : 'Check online ') + label}>
            {busy === key ? (zh ? '核查中…' : 'Checking…')
              : item.checked_at ? (zh ? '重新核查' : 'Check again') : (zh ? '联网核查' : 'Check online')}
          </button>
        </div>
        {changed && <>
          <strong className="law-warning">{item.status === 'repealed'
            ? (zh ? '⚠️ 引用版本已废止' : '⚠️ Cited version repealed')
            : (zh ? '⚠️ 课件法条可能已更新' : '⚠️ The cited law may have changed')}</strong>
          <div className="law-compare">
            <div><b>{zh ? '课件原条文' : 'Course excerpt'}</b>
              <p>{item.original_text || label}</p>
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
    {(report.offset > 0 || next < report.total) && <div className="law-check-row">
      <button type="button" className="study-quiet" disabled={!!busy || report.offset === 0}
        onClick={() => paginate(Math.max(0, report.offset - 6))}>{zh ? '上一页' : 'Previous'}</button>
      <small>{report.offset + 1}–{next} / {report.total}</small>
      <button type="button" className="study-quiet" disabled={!!busy || next >= report.total}
        onClick={() => paginate(next)}>{zh ? '下一页' : 'Next'}</button>
    </div>}
  </div>;
}

function CitationList({ course, conceptId, lang, onChange }: Props) {
  const zh = lang === 'zh';
  const [report, setReport] = useState<LegalReport>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState(false);
  const [open, setOpen] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const scope = { course, concept_id: conceptId };

  useEffect(() => {
    const controller = new AbortController();
    pending.current = controller;
    void apiPost<LegalReport>('legal_status', { course, concept_id: conceptId }, undefined, controller.signal)
      .then(result => {
        if (!controller.signal.aborted) {
          setReport(result);
          setOpen(!!conceptId && (!!result.legal_update || result.items.some(item => item.checked_at)));
        }
      }).catch(() => { /* Do not show a prompt unless local detection succeeded. */ });
    return () => pending.current?.abort();
  }, [course, conceptId]);

  async function run(action: 'legal_status' | 'legal_verify' | 'study_settings', extra: object, key: string) {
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
        const next = await apiPost<LegalReport>(action, { ...scope, ...extra }, undefined, controller.signal);
        if (controller.signal.aborted) return;
        setReport(next);
        if (next.unavailable) { setError(true); return; }
        // Keep the user's result visible when checking a registry did not change the lesson.
        if (action === 'legal_verify' && conceptId &&
          (next.legal_update || report.legal_update || next.items.some(item => item.latest_text))) onChange?.();
      }
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      if (!controller.signal.aborted) setBusy('');
    }
  }

  if (!report?.total) return null;
  return <aside className="law-check" data-warning={!!report.legal_update} data-testid="legal-freshness">
    <button type="button" className="law-check-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
      <Scale size={16} aria-hidden />
      {zh ? '法条/规范时效核查' : 'Law & standard freshness'}
      <span>{zh ? '发现 ' + report.total + ' 处引用' : 'Citations found · ' + report.total}</span>
      {report.legal_update && <strong className="law-warning">
        {zh ? '⚠️ 课件法条可能已更新' : '⚠️ The cited law may have changed'}
      </strong>}
      <ChevronDown size={15} aria-hidden />
    </button>
    {open && <>
      {error && <p role="alert">{zh ? '未能确认结果，请检查网络或到官方来源核对。已有核查记录将保留。'
        : 'Could not confirm the result. Check the connection or official source. Existing results were kept.'}</p>}
      <LegalNotice report={report} lang={lang} busy={busy}
        verify={item => void run('legal_verify', {
          title: item.title, article: item.article, consent: true, refresh: !!item.checked_at,
        }, recordKey(item))}
        switchSyllabus={old_syllabus => void run('study_settings', { old_syllabus }, 'syllabus')}
        paginate={offset => void run('legal_status', { offset }, 'page')} />
    </>}
  </aside>;
}

export default function LegalFreshness(props: Props) {
  return props.course ? <CitationList key={JSON.stringify([props.course, props.conceptId])} {...props} /> : null;
}
