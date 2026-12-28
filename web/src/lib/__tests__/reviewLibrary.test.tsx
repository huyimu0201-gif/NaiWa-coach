import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { LibraryView } from '../../views/LibraryView';
import { PracticeView } from '../../views/PracticeView';
import { libraryCoverSources } from '../../components/CourseCover';
import { COVER_ASSETS } from '../assets';
import { OverlayStackProvider } from '../overlayStack';
import { reviewKind, reviewInterval } from '../reviewCopy';
import { WorkspaceProvider, useWorkspace } from '../workspaceStore';
import type { CourseInfo } from '../types';

const noop = () => {};

it('preserves first subject covers and varies duplicate scenes across the library', () => {
  const list = ['Atlas', 'Harbor', 'Lab', 'Orbit', 'Other', '核验演示', '资料体检'].map(name => ({
    name, template: 'stem_formula' as const,
  }));
  const covers = libraryCoverSources(list);
  expect(covers.slice(0, 3)).toEqual([COVER_ASSETS.mathPhys, COVER_ASSETS.lawEcon, COVER_ASSETS.stem]);
  expect(new Set(covers).size).toBe(list.length);
  expect(libraryCoverSources(list)).toEqual(covers);
});

it('keeps one keyboard-selected review mode and a separate illustrated exam action in each language', () => {
  for (const lang of ['en', 'zh'] as const) {
    const html = renderToStaticMarkup(
      <OverlayStackProvider>
        <WorkspaceProvider>
          <PracticeView scopeId="qa" course="Atlas" lang={lang} initialSubTab="blind" onOpenMock={noop}
            onJumpToConcept={noop} onDueCountChange={noop} onOpenSettings={noop} onRunAsyncJob={async () => null} />
        </WorkspaceProvider>
      </OverlayStackProvider>,
    );
    const header = html.slice(0, html.indexOf('</header>'));
    const buttons = header.match(/<button\b.*?<\/button>/g) ?? [];
    expect(buttons).toHaveLength(7);
    for (const button of buttons) expect(button).toContain('<svg');
    const tabs = buttons.filter(button => button.includes('role="tab"'));
    expect(tabs).toHaveLength(6);
    const selected = tabs.filter(button => button.includes('aria-selected="true"'));
    expect(selected).toHaveLength(1);
    expect(selected[0]).toContain('id="practice-tab-blind"');
    expect(selected[0]).toContain('tabindex="0"');
    expect(tabs.filter(button => button.includes('tabindex="-1"'))).toHaveLength(5);
    expect(html).toContain('aria-labelledby="practice-tab-blind"');
    expect(buttons[6]).toContain('data-testid="review-open-mock"');
    expect(buttons[6]).not.toContain('aria-selected');
    expect(buttons[6]).toContain(lang === 'zh' ? '模拟考场' : 'Mock exam');
  }
});

it('names the course tools even when only icons fit and marks a single current course', () => {
  const courses: CourseInfo[] = ['Atlas', 'History'].map((name, i) => ({
    name, status: i ? 'archived' : 'active', mode: 'closed', template: 'stem_formula',
    exam: null, daily_hours: 1, weights: '', coach_mode: 'strict',
  }));
  const html = renderToStaticMarkup(
    <WorkspaceProvider>
      <LibraryView courses={courses} course="Atlas" lang="en" health={null} undoId={null}
        onHealth={noop} onChange={async () => {}} onStudy={noop} onTabChange={noop} onOpenGraph={noop} />
    </WorkspaceProvider>,
  );
  const cards = html.match(/<article\b.*?<\/article>/g) ?? [];
  expect(cards).toHaveLength(2);
  expect(cards[0]).toContain('aria-current="true"');
  expect(cards[1]).not.toContain('aria-current="true"');
  expect(cards[0]).toContain('data-subject="right"');
  expect(cards[1]).toContain('data-subject="left"');
  for (const [i, card] of cards.entries()) {
    expect(card).toContain('nw-actions nw-course-actions');
    expect(card).not.toContain('nw-course-tools');
    for (const label of ['Knowledge map', 'Rename', i ? 'Unarchive' : 'Archive', 'Export course bundle', 'Delete course']) {
      expect(card).toContain(`aria-label="${label}"`);
    }
  }
});

it('shows inherited filters on every review tab', () => {
  function SeedFilters() {
    useWorkspace().study.filters.set({ only_mistakes: true, min_stars: 2 });
    return null;
  }
  for (const initialSubTab of ['fsrs', 'cloze', 'drill', 'blind', 'errors', 'remediation'] as const) {
    const html = renderToStaticMarkup(<OverlayStackProvider><WorkspaceProvider>
      <SeedFilters />
      <PracticeView scopeId="qa" course="Atlas" lang="zh" initialSubTab={initialSubTab}
        onJumpToConcept={noop} onDueCountChange={noop} onOpenSettings={noop} onRunAsyncJob={async () => null} />
    </WorkspaceProvider></OverlayStackProvider>);
    expect(html).toContain('只看错题 · 至少 2 星');
    expect(html).toContain('清除筛选');
  }
});

it('labels review formats without showing the key and describes the six scheduling estimates', () => {
  const question = { question_id: 1, card_type: 'question', front: '选择正确项' };
  expect(reviewKind({ ...question, recall_target: 'A、D' }, 'zh')).toBe('多选题');
  expect(reviewKind({ ...question, recall_target: 'B' }, 'zh')).toBe('单选题');
  expect(reviewKind(question, 'zh')).toBe('自评卡');
  for (const reps of [0, 4]) {
    const hints = ([0, 1, 2, 3, 4, 5] as const).map(level => reviewInterval(level, reps, 'zh'));
    expect(new Set(hints).size).toBe(6);
    expect(hints[0]).toBe('30 秒内');
    expect(hints[2]).toBe('5 分钟内');
  }
});
