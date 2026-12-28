import type { Lang, MasteryLevel, SrsCard } from './types';

export function reviewKind(card: Pick<SrsCard, 'front' | 'recall_target' | 'question_id' | 'card_type'>, lang: Lang) {
  const zh = lang === 'zh';
  const key = card.recall_target?.replace(/[\s、，,]+/g, '').toUpperCase() ?? '';
  const question = card.card_type === 'question' || card.question_id != null;
  if (question && (/多选题|多项选择/.test(card.front) || /^[A-H]{2,8}$/.test(key))) {
    return zh ? '多选题' : 'Multiple answers';
  }
  if (question && (/单选题|单项选择/.test(card.front) || /^[A-H]$/.test(key))) {
    return zh ? '单选题' : 'Single answer';
  }
  return zh ? '自评卡' : 'Self-rated';
}

// The first and third grades are capped by srs._due. Later successful
// reviews depend on per-card scheduling and cannot be predicted exactly.
export function reviewInterval(level: MasteryLevel, reps: number, lang: Lang) {
  const zh = lang === 'zh';
  if (reps && level >= 3) {
    return (zh ? ['较早复习', '常规间隔', '更长间隔'] : ['Sooner', 'Normal', 'Later'])[level - 3];
  }
  return (zh ? ['30 秒内', '约 1 分钟', '5 分钟内', '约 6 分钟', '约 10 分钟', '约几天后']
    : ['≤30 s', '~1 min', '≤5 min', '~6 min', '~10 min', 'Days'])[level];
}
