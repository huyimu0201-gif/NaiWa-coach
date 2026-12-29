import { useEffect, useState } from 'react';
import { apiPost } from '@/lib/api';
import { indexSubmission, type IndexPreview } from '@/lib/outlinePublication';

export function useIndexPreview(course: string, open: boolean, revision = 0) {
  const [force, setForce] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [receipt, setReceipt] = useState<{ key: string; preview?: IndexPreview; error?: string }>();
  const key = open ? JSON.stringify([course, force, revision, attempt]) : '';
  useEffect(() => {
    setReceipt(undefined);
    if (!key) { setForce(false); return; }
    const request = new AbortController();
    void apiPost<IndexPreview>('index_preview', { course, force_recompute: force }, undefined, request.signal)
      .then(preview => {
        if (!request.signal.aborted) setReceipt(indexSubmission(course, force, preview)
          ? { key, preview } : { key, error: 'invalid_index_preview' });
      }).catch(error => {
        if (!request.signal.aborted) setReceipt({ key, error: String(error) });
      });
    return () => request.abort();
  }, [key, course, force]);
  const current = receipt?.key === key ? receipt : undefined;
  const retry = () => setAttempt(value => value + 1);
  return { preview: current?.preview, error: current?.error, force, setForce, retry,
    params: indexSubmission(course, force, current?.preview) };
}

export function IndexScope({ scope, zh }: { scope: ReturnType<typeof useIndexPreview>; zh: boolean }) {
  const { preview, force, setForce, retry, error } = scope;
  return <div className="study-stack text-sm break-words" data-testid="index-scope">
    {preview ? <>
      <strong>{zh ? '分章服务' : 'Index service'} · {preview.provider} · <bdi>{preview.destination}</bdi> · {preview.model || (zh ? '服务默认模型' : 'Service default')}</strong>
      <p>{zh ? `可能发送 ${preview.page_count} 页资料中的内容` : `May send content from ${preview.page_count} pages`}
        {preview.question_count > 0 && (zh ? `，含 ${preview.question_count} 道题的题干和选项片段` : `, including excerpts of ${preview.question_count} questions and choices`)}
      </p>
      <p>{zh ? '发送字段' : 'Fields'} · {preview.fields.join(' · ')}</p>
      <p>{zh ? '请求格式' : 'Protocol'} · {preview.protocol}
        <button type="button" className="study-quiet" onClick={retry}>{zh ? '刷新预览' : 'Refresh preview'}</button></p>
      {preview.samples.length > 0 && <details>
        <summary>{zh ? '查看内容样例' : 'Preview samples'}</summary>
        {preview.samples.map((sample, i) => <p className="whitespace-pre-wrap" key={i}>{sample}</p>)}
      </details>}
    </> : error ? <p role="alert">{zh ? '无法确认发送范围' : 'Cannot verify scope'} · {error}
      <button type="button" className="study-secondary" onClick={retry}>{zh ? '重试' : 'Retry'}</button></p>
      : <p role="status">{zh ? '正在核对分章服务与资料范围…' : 'Checking service and materials…'}</p>}
    <label><input type="checkbox" checked={force} onChange={event => setForce(event.target.checked)} />{' '}
      {zh ? '全部重新计算，跳过可复用的批次' : 'Recompute all batches without reuse'}</label>
  </div>;
}
