import { useState } from 'react';
import { Copy, Loader2 } from 'lucide-react';
import { apiPost } from '@/lib/api';
import type { Lang } from '@/lib/types';
import { toast } from './ui/sonner';

type Answer = { question: string; options?: string[]; answer: string; reference?: string; mistake?: string };

export function studyPrompt(value: Answer, lang: Lang) {
  const zh = lang === 'zh';
  const lines = [
    zh ? '请当我的助教，指出第一处思路偏差，给一个提示，再出一道同类题让我独立做。'
      : 'Act as my tutor. Identify the first mistake, give one hint and ask a similar question I can try myself.',
    [zh ? '题目' : 'Question', value.question],
    [zh ? '选项' : 'Choices', value.options?.join('\n')],
    [zh ? '我的作答' : 'My answer', value.answer?.trim() || (zh ? '没有书面作答' : 'No written response')],
    [zh ? '参考答案' : 'Reference', value.reference],
    [zh ? '我的卡点' : 'Difficulty', value.mistake],
  ];
  return lines.map(line => typeof line === 'string' ? line : line[1]?.trim() ? '【' + line[0] + '】\n' + line[1].trim() : '')
    .filter(Boolean).join('\n\n');
}

export function ShareStudy({ lang, value, record }: {
  lang: Lang;
  value: Answer;
  record?: { course: string; id: number };
}) {
  const zh = lang === 'zh';
  const [pending, setPending] = useState(false);
  const [manual, setManual] = useState('');
  const tip = zh ? '复制题目和作答，粘贴给你信任的助手。不会自动发送。'
    : 'Copy this question and response for a trusted assistant. Nothing is sent automatically.';
  async function copy() {
    if (pending) return;
    setPending(true);
    let text = '';
    try {
      const context = record ? await apiPost<Answer>('error_context', record) : value;
      text = studyPrompt({ ...value, ...context }, lang);
      await navigator.clipboard.writeText(text);
      setManual('');
      toast.success(zh ? '已复制题目和作答，请确认内容后再粘贴。' : 'Copied. Review before pasting.');
    } catch {
      if (text) setManual(text);
      else toast.info(zh ? '这条记录没有可分享的题目，剪贴板未改动。' : 'Question unavailable. Clipboard unchanged.');
    } finally { setPending(false); }
  }
  return <div className="nw-share-study">
    <button type="button" className="study-quiet" data-testid="share-study" title={tip} disabled={pending} onClick={copy}>
      {pending ? <Loader2 size={14} className="animate-spin" /> : <Copy size={14} aria-hidden />}
      {zh ? '分享给 AI' : 'Share with AI'}
    </button>
    {manual && <textarea className="nw-input w-full" aria-label={tip} readOnly onFocus={e => e.target.select()} value={manual} />}
  </div>;
}
