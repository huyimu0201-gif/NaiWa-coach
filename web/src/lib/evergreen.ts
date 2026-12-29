import type { EvergreenResult, Lang } from './types';

export function evergreenSummary(result: EvergreenResult, lang: Lang) {
  const zh = lang === 'zh';
  const flag = result.evergreen ? (zh ? '已设为长期复习' : 'Marked evergreen')
    : (zh ? '已取消长期复习' : 'Unmarked evergreen');
  if (!result.scheduled || !result.due_at || !result.previous_due_at) {
    return flag + (zh ? ' · 尚无关联卡片' : ' · No linked cards yet');
  }
  const phase = !result.exam_date ? (zh ? '未设考期' : 'No exam date')
    : result.post_exam ? (zh ? '考后' : 'After exam') : (zh ? '备考期' : 'Exam period');
  const format = (value: string) => new Date(value).toLocaleString(zh ? 'zh-CN' : 'en', {
    dateStyle: 'short', timeStyle: 'short',
  });
  const label = zh ? result.scheduled + ' 张卡，最近到期' : 'Next due across ' + result.scheduled + ' card(s)';
  return [flag, phase, label, format(result.previous_due_at) + ' → ' + format(result.due_at)].join(' · ');
}
