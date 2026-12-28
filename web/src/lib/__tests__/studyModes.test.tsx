import { expect, it } from 'bun:test';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { StudyModeSwitch, StudyFeedback, CheckHelp, CheckNavigation, StudyIntakeEditor } from '../../components/StudyControls';
import { TutorOutline } from '../../components/TutorOutline';
import { apiPost } from '../api';
import { intakeChanges } from '../liveClass';
import type { TreeResponse } from '../types';

const noop = () => {};

it('shows the persisted course mode and four self-assessments separate from mastery', () => {
  for (const mode of ['cram', 'deep'] as const) {
    const buttons = render(<StudyModeSwitch lang="zh" mode={mode} onSave={async () => {}} />);
    expect(buttons).toContain('aria-pressed="true">' + (mode === 'cram' ? '期末冲刺' : '常态精学'));
    expect(buttons).toContain('aria-pressed="false">' + (mode === 'cram' ? '常态精学' : '期末冲刺'));
  }
  const feedback = render(<StudyFeedback course="Orbit" conceptId={1} lang="zh"
    saved={{ mastery_level: 2, mistake_tag: 'guessed' }} />);
  for (const label of ['不会或做错', '蒙对或不确定', '基本掌握', '能独立讲清', '自评不改变独立闭卷核验结果',
    '审题漏条件', '概念混淆', '公式/条文记错', '不会起手']) expect(feedback).toContain(label);
  expect(feedback.match(/aria-pressed/g)).toHaveLength(4);
  expect(feedback).toContain('aria-pressed="true">蒙对');
  expect(feedback).toContain('已保存');
});

it('maps old six-state records to the four states and shows feedback specific to the mistake', () => {
  const stuck = render(<StudyFeedback course="Orbit" conceptId={1} lang="en"
    saved={{ mastery_level: 1, mistake_tag: 'no_idea' }} />);
  expect(stuck).toContain('aria-pressed="true">Stuck or wrong');
  expect(stuck).toContain('Try only the first step');
  const unsure = render(<StudyFeedback course="Orbit" conceptId={1} lang="zh"
    saved={{ mastery_level: 3, mistake_tag: 'forgot_formula', remediation: '写出公式和适用条件' }} />);
  expect(unsure).toContain('aria-pressed="true">蒙对或不确定');
  expect(unsure).toContain('写出公式和适用条件');
});

it('pre-fills the course intake and keeps local save independent from explicit AI re-pacing', () => {
  const saved = { exam: '2030-05-06', remaining_hours: 1.5, baseline: 'just started', goal: 'pass', focus: 'unit 2' };
  const form = (canRepace: boolean) => render(<StudyIntakeEditor lang="en" busy={false} saved={saved}
    canRepace={canRepace} onSave={async () => {}} />);
  const local = form(false);
  for (const [field, value] of Object.entries(saved)) {
    expect(local).toContain(`name="${field}"`);
    expect(local).toContain(String(value));
  }
  expect(local).toContain('intake-save');
  expect(local).not.toContain('intake-repace');
  expect(form(true)).toContain('intake-repace');

  const inputs = new FormData();
  for (const [name, value] of Object.entries(saved)) inputs.set(name, String(value));
  expect(intakeChanges(inputs, saved)).toEqual({});
  inputs.set('remaining_hours', '0');
  inputs.set('focus', '  chapter 3  ');
  expect(intakeChanges(inputs, saved)).toEqual({ remaining_hours: 0, focus: 'chapter 3' });
  inputs.set('remaining_hours', '');
  inputs.set('exam', '');
  expect(intakeChanges(inputs, saved)).toEqual({ exam: null, remaining_hours: null, focus: 'chapter 3' });
  inputs.set('remaining_hours', '-1');
  expect(() => intakeChanges(inputs, saved)).toThrow();
});

it('keeps the exit usable while drawing, offers a bank draw and replaces hint 2 with the solution', () => {
  const header = render(<CheckNavigation lang="zh" busy exit={noop} bank={noop} next={noop} />);
  expect(header.split('</button>')[0]).not.toContain('disabled');
  for (const label of ['返回讲义 / 退出抽查', 'aria-keyshortcuts="Escape"', '换一道题', '抽题库原题']) {
    expect(header).toContain(label);
  }
  expect(render(<CheckNavigation lang="zh" busy={false} exit={noop} />)).not.toContain('换一道题');
  const help = (tier: number, revealed = false, free = false) =>
    render(<CheckHelp lang="zh" busy={false} tier={tier} canReveal={free || tier >= 2} revealed={revealed} run={noop} />);
  expect(help(0)).toContain('1/2');
  expect(help(0)).toContain('live-no-idea');
  expect(help(0)).toContain('live-forgot-formula');
  expect(help(0)).not.toContain('live-reveal');
  expect(help(0, false, true)).toContain('live-reveal');
  expect(help(0, true, true)).toBe('');
  expect(help(1)).toContain('2/2');
  expect(help(2)).not.toContain('给我提示');
  expect(help(2)).toContain('查看参考答案与解析');
  expect(help(2, true)).toBe('');
});

it('mounts at most one 50-topic window even with 1,000 topics across chapters', () => {
  const tree: TreeResponse = { chapters: Array.from({ length: 100 }, (_, index) => ({
    title: 'Chapter ' + index, sections: [{ title: 'Unit', concepts: Array.from({ length: 10 }, (_, j) => ({
      id: index * 10 + j + 1, title: 'Item ' + (index * 10 + j + 1), stars: 2, prereqs: [], pages: [],
    })) }],
  })) };
  const html = render(<TutorOutline course="Orbit" tree={tree} outline={null} conceptMap={new Map()}
    selected={null} lang="zh" onChoose={noop} onEdit={noop} onMerge={noop} onIndex={noop} />);
  expect(html.match(/data-testid="outline-concept-/g)?.length).toBe(50);
  expect(html).not.toContain('outline-concept-51"');
  expect(html).toContain('1–50 / 1000');
});

it('aborts a stale navigation request without poisoning another caller', async () => {
  const previous = globalThis.fetch;
  const controller = new AbortController();
  try {
    const fetcher = async (_: unknown, init?: RequestInit) => {
      if (init?.signal === controller.signal) {
        await new Promise<void>((_, reject) => controller.signal.addEventListener('abort',
          () => reject(controller.signal.reason), { once: true }));
      }
      return Response.json({ course: 'fresh' });
    };
    globalThis.fetch = Object.assign(fetcher, { preconnect: previous.preconnect });
    const stale = apiPost('dashboard', { course: 'stale' }, undefined, controller.signal);
    const fresh = apiPost('dashboard', { course: 'fresh' }, undefined, new AbortController().signal);
    controller.abort();
    await expect(stale).rejects.toHaveProperty('name', 'AbortError');
    expect(await fresh).toEqual({ course: 'fresh' });
  } finally {
    globalThis.fetch = previous;
  }
});
