import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkspaceProvider } from '../workspaceStore';
import { DashboardView } from '../../views/DashboardView';

function today({ locked = false, missingOutline = false, conceptId = 12 } = {}) {
  const course = 'Geometry';
  const noop = async () => {};
  return renderToStaticMarkup(
    <WorkspaceProvider>
      <DashboardView
        course={course}
        courses={[{ name: course, scope_id: 'library-one', daily_hours: 1 }]}
        dashboard={{
          course, locked, due_count: 0, weak_points: [],
          resume: { kind: 'tutor', target_id: 24, concept_id: conceptId },
        }}
        outline={missingOutline ? null : {
          concepts: [
            { id: 24, chapter: 'A', title: 'Unrelated lesson' },
            { id: 12, chapter: 'B', title: 'Area of a circle' },
          ],
        }}
        loading={false} dataVersion={0} openingPlan={false} lang="en"
        onRefresh={noop} onSelectCourse={noop} onSelectConcept={noop}
        onResumeStudy={noop} onResumeExam={noop} onRunLens={noop}
        onJumpToFsrs={noop} onJumpToTutor={noop} onOpenMock={noop}
        onCoursesChanged={noop} onPlan={noop} onManage={noop}
      />
    </WorkspaceProvider>,
  );
}

it('allows resuming the correct lesson while the new batch is pending', () => {
  const html = today();
  const card = html.match(/data-testid="today-resume-card".*?<\/section>/s)?.[0];
  expect(card).toContain('Area of a circle');
  expect(card).not.toContain('Unrelated lesson');
  expect(card).toContain('today-resume-cta');
  expect(html.match(/<button[^>]*data-testid="dashboard-primary-cta"[^>]*>/)?.[0]).toContain('disabled');
});

it('does not guess a topic from a session number or show protected actions in a locked course', () => {
  const card = today({ conceptId: 99 }).match(/data-testid="today-resume-card".*?<\/section>/s)?.[0];
  expect(card).not.toContain('Unrelated lesson');
  const locked = today({ locked: true });
  expect(locked).not.toContain('today-resume-cta');
  expect(locked).not.toContain('dashboard-primary-cta');
});

it('offers a separate retry when the chapter list could not be loaded', () => {
  const html = today({ missingOutline: true });
  expect(html).toContain('today-outline-retry');
  expect(html).toContain('today-resume-cta');
});
