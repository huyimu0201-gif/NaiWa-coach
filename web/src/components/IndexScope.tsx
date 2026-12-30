import { useEffect, useState } from 'react';
import { apiPost } from '@/lib/api';
import { indexPreviewKey, indexSubmission, type IndexPreview } from '@/lib/outlinePublication';
import { PAGE_SIZE, WindowNav } from './CatalogWindow';

export function useIndexPreview(course: string, open: boolean, revision = 0, writing = false) {
  const [fullCourse, setFullCourse] = useState<string | null>(null);
  const force = fullCourse === course;
  const setForce = (enabled: boolean) => setFullCourse(enabled ? course : null);
  const [attempt, setAttempt] = useState(0);
  const [receipt, setReceipt] = useState<{
    key: string; preview?: IndexPreview; params?: ReturnType<typeof indexSubmission>; error?: string;
  }>();
  const key = indexPreviewKey(course, force, revision, attempt, open, writing);
  useEffect(() => {
    setReceipt(undefined);
    if (!open) setFullCourse(null);
    if (!key) return;
    const request = new AbortController();
    void apiPost<IndexPreview>('index_preview', { course, force_recompute: force }, undefined, request.signal)
      .then(preview => {
        if (request.signal.aborted) return;
        const params = indexSubmission(course, force, preview);
        const empty = preview.scope === 'empty' && preview.force_recompute === force &&
          preview.page_count === 0 && preview.file_count === 0 && preview.skeleton_count === 0 && preview.question_count === 0;
        setReceipt(params || empty ? { key, preview, params } : { key, error: 'invalid_index_preview' });
      }).catch(error => {
        if (!request.signal.aborted) setReceipt({ key, error: String(error) });
      });
    return () => request.abort();
  }, [key, course, force, open]);
  const current = receipt?.key === key ? receipt : undefined;
  const retry = () => setAttempt(value => value + 1);
  return { preview: current?.preview, error: current?.error, force, setForce, retry, writing,
    params: current?.params ?? null };
}

function SkeletonPreview({ rows, zh }: { rows: IndexPreview['skeleton']; zh: boolean }) {
  const [offset, setOffset] = useState(0);
  return <details>
    <summary>{zh ? '已有目录骨架' : 'Existing outline skeleton'} · {rows.length}</summary>
    <WindowNav offset={offset} total={rows.length} lang={zh ? 'zh' : 'en'} move={setOffset} />
    {rows.slice(offset, offset + PAGE_SIZE).map(([chapter, topic], i) =>
      <p key={offset + i} className="whitespace-pre-wrap">{chapter} · {topic}</p>)}
  </details>;
}

export function IndexScope({ scope, zh }: { scope: ReturnType<typeof useIndexPreview>; zh: boolean }) {
  const { preview, force, setForce, retry, error } = scope;
  return <div className="study-stack text-sm break-words" data-testid="index-scope" data-scope={preview?.scope}>
    <div className="nw-subtabs" role="tablist" aria-label={zh ? '分章范围模式' : 'Re-index scope'}>
      <button type="button" role="tab" aria-selected={!force} data-testid="reindex-mode-incremental" onClick={() => setForce(false)}>
        {!force && preview?.scope === 'full' ? (zh ? '首次整理' : 'First outline') : (zh ? '增量合并' : 'Merge new files')}
      </button>
      <button type="button" role="tab" aria-selected={force} data-testid="reindex-mode-recompute" onClick={() => setForce(true)}>
        {zh ? '全量重新整理' : 'Reorganize entire course'}
      </button>
    </div>
    {preview?.scope === 'empty' ? <p role="status">
      {force ? (zh ? '没有可整理的资料。' : 'No eligible materials.')
        : (zh ? '没有待整理的新增资料，本次不会发送任何内容。' : 'No new materials. Nothing will be sent.')}
      <button type="button" className="study-quiet" onClick={retry}>{zh ? '刷新预览' : 'Refresh preview'}</button>
    </p> : preview ? <>
      <strong>{zh ? '分章服务' : 'Index service'} · {preview.provider} · <bdi>{preview.destination}</bdi> · {preview.model || (zh ? '服务默认模型' : 'Service default')}</strong>
      <p>{preview.scope === 'incremental'
        ? (zh ? `仅发送 ${preview.file_count} 份新增资料中 ${preview.page_count} 页的片段`
          : `Only excerpts from ${preview.page_count} pages in ${preview.file_count} new files`)
        : (zh ? `发送全课 ${preview.file_count} 份资料中 ${preview.page_count} 页的片段`
          : `Course-wide excerpts from ${preview.page_count} pages in ${preview.file_count} files`)}
        {preview.question_count > 0 && (zh ? `，含 ${preview.question_count} 道题的题干和选项片段` : `, including excerpts of ${preview.question_count} questions and choices`)}
        {preview.skeleton_count > 0 && (zh ? '，另附已有目录骨架（章节名与考点名）。' : ', plus chapter and topic names from the existing outline.')}
      </p>
      {preview.skeleton_count > 0 && <SkeletonPreview key={preview.preview_token} rows={preview.skeleton} zh={zh} />}
      <p>{zh ? '发送字段' : 'Fields'} · {preview.fields.join(' · ')}</p>
      <p>{zh ? '请求格式' : 'Protocol'} · {preview.protocol}
        <button type="button" className="study-quiet" onClick={retry}>{zh ? '刷新预览' : 'Refresh preview'}</button></p>
      {preview.samples.length > 0 && <details>
        <summary>{zh ? '查看内容样例' : 'Preview samples'}</summary>
        {preview.samples.map((sample, i) => <p className="whitespace-pre-wrap" key={i}>{sample}</p>)}
      </details>}
    </> : error ? <p role="alert">{zh ? '无法确认发送范围' : 'Cannot verify scope'} · {error}
      <button type="button" className="study-secondary" onClick={retry}>{zh ? '重试' : 'Retry'}</button></p>
      : <p role="status">{scope.writing
        ? (zh ? '课堂进度更新后将显示发送范围…' : 'Waiting for lesson updates before previewing…')
        : (zh ? '正在核对分章服务与资料范围…' : 'Checking service and materials…')}</p>}
  </div>;
}
