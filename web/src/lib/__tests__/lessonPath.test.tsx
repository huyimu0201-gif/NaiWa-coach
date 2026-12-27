import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { LessonPath } from '../../components/today/LessonPath';
import { depthLabel, lessonPath } from '../today';
import type { ConceptSummary, OutlineResponse } from '../types';

function outline(): OutlineResponse {
  return {
    concepts: [1, 2, 3].map(id => ({
      id, chapter: id === 3 ? '应用' : '基础', title: '小节 ' + id, core: id !== 1, lesson_passed: 0,
      mastery: 3, mastery_level: 5, assessment: 2, assessed: 1, sample: id !== 1, depth: 'deep',
    } as ConceptSummary)),
    coverage: [
      { chapter: '基础', lecture_pages: 1, bank_pages: 0, reference_pages: 2, questions: 0, missing_lecture: false, missing_bank: true },
      { chapter: '应用', lecture_pages: 0, bank_pages: 3, reference_pages: 0, questions: 5, missing_lecture: true, missing_bank: false },
    ],
    days: 12, daily_hours: 1.5, emergency: false, plan: [], plan_more: false,
  };
}

test('passing the lesson, not a placement or practice score, advances the course', () => {
  const model = outline();
  const path = lessonPath(model);
  expect(path.passed).toBe(0);
  expect(path.current.id).toBe(1);
  expect(path.samples.map(n => n.id)).toEqual([2, 3]);
  expect(path.chapters.map(c => c.lessons.length)).toEqual([2, 1]);
  model.concepts[0].lesson_passed = 1;
  expect(lessonPath(model).current.id).toBe(2);
  expect(lessonPath(model).chapter?.passed).toBe(1);
  for (const node of model.concepts) node.lesson_passed = 1;
  expect(lessonPath(model).done).toBe(true);
});

test('new lesson hero exposes coverage, self-assessment and time budget without a review backlog', () => {
  const model = outline();
  model.concepts[2].assessed = 0;
  const html = () => renderToStaticMarkup(<LessonPath course="Lab" lang="zh" outline={model}
    onLearn={() => {}} onMock={() => {}} onRefresh={async () => {}} />);
  for (const text of ['跟老师按章学', '小节 1', '30 秒摸底', '每天 90 分钟', '缺题库', '缺讲义', '原题 5 道']) {
    expect(html()).toContain(text);
  }
  for (const text of ['顺延', '紧急模式', '未掌握']) expect(html()).not.toContain(text);
  model.emergency = true;
  model.concepts[2].assessed = 1;
  expect(lessonPath(model).current.id).toBe(2);
  expect(lessonPath(model).sprint.map(item => item.id)).toEqual([2, 3]);
  for (const text of ['紧急模式', '冲刺模考', '重新摸底', '从头讲透']) expect(html()).toContain(text);
  model.concepts[1].lesson_passed = 1;
  expect(lessonPath(model).sprint.map(item => item.id)).toEqual([3]);
  expect(html()).toContain('核心考点顺序');
  expect(depthLabel('brief', false)).toBe('Key ideas');
  expect(depthLabel('standard', true)).toBe('循序讲解');
});

test('a large outline renders a bounded chapter preview even with thousands of topics', () => {
  const model = outline();
  model.concepts = Array.from({ length: 2200 }, (_, id) => ({ ...model.concepts[0], id, chapter: '第' + id + '章' }));
  const html = renderToStaticMarkup(<LessonPath course="Lab" lang="zh" outline={model}
    onLearn={() => {}} onMock={() => {}} onRefresh={async () => {}} />);
  expect(html.match(/<summary>/g)).toHaveLength(5);
  expect(html).toContain('更多章节');
});
