import { afterEach, describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  computeWorkspaceState,
  createStreamScrollState,
  onStreamContentGrowth,
  onStreamUserScroll,
  PRIMARY_NAV_ITEMS,
  resumeStreamFollow,
  stabilizeStreamingMarkdown,
} from '../streamStability';
import { hasNativeFolderPicker, pickNativeFolder } from '../desktop';
import {
  clearStudyCache,
  downloadNaiwaPackage,
  importNaiwaPackage,
  MAX_NAIWA_PACKAGE_BYTES,
  studyApi,
} from '../api';
import { WorkspaceFrame } from '../../components/WorkspaceFrame';
import { DashboardView } from '../../views/DashboardView';
import { WorkspaceProvider } from '../workspaceStore';
import { OverlayStackProvider } from '../overlayStack';
import type { CourseInfo, DashboardResponse, OutlineResponse } from '../types';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearStudyCache();
  if (typeof window !== 'undefined') {
    delete (window as { naiwaDesktop?: unknown }).naiwaDesktop;
  }
});

describe('v6.2 Three-entry primary navigation', () => {
  it('exposes strictly Today, Courses, and Review as primary entries', () => {
    expect(PRIMARY_NAV_ITEMS.map(item => item.zh)).toEqual(['今天', '课程', '复习']);
    expect(PRIMARY_NAV_ITEMS.map(item => item.id)).toEqual(['dashboard', 'library', 'practice']);
  });

  it('renders only 3 primary nav entries and keeps secondary tools out of the rail', () => {
    const courses: CourseInfo[] = [{
      name: 'Linear Algebra', mode: 'closed', exam: '2026-06-20',
      template: 'stem_formula', weights: '', daily_hours: 1, coach_mode: 'strict',
    }];
    const html = renderToStaticMarkup(
      <OverlayStackProvider>
        <WorkspaceProvider>
          <WorkspaceFrame
            lang="zh"
            theme="alabaster"
            onTheme={() => {}}
            onToggleLang={() => {}}
            course="Linear Algebra"
            courses={courses}
            view="dashboard"
            dueCount={3}
            remediationCount={2}
            courseLocked={false}
            archived={false}
            zen={false}
            inWorkspace={true}
            health={null}
            onHome={() => {}}
            onSelectCourse={async () => {}}
            onChangeCoachMode={() => {}}
            onNavigate={() => {}}
            jobs={{
              activeJobs: {},
              runAsyncJob: async () => null,
              runIndexJob: async () => null,
              handleCancelJob: async () => {},
              reconnect: async () => {},
              resetJobs: () => {},
              completeSet: () => {},
            } as unknown as Parameters<typeof WorkspaceFrame>[0]['jobs']}
          >
            <div>body</div>
          </WorkspaceFrame>
        </WorkspaceProvider>
      </OverlayStackProvider>,
    );
    expect(html).toContain('data-testid="nav-dashboard"');
    expect(html).toContain('data-testid="nav-library"');
    expect(html).toContain('data-testid="nav-practice"');
    expect(html).toContain('data-testid="util-settings"');
    // Secondary items removed from permanent navigation rail
    expect(html).not.toContain('data-testid="nav-graph"');
    expect(html).not.toContain('data-testid="nav-vision"');
    expect(html).not.toContain('data-testid="nav-mock"');
    expect(html).not.toContain('data-testid="util-cheatsheet"');
    expect(html).not.toContain('data-testid="util-lenses"');
  });
});

describe('v6.2 Three quiet spatial workspace states', () => {
  it('defaults to State A (focus) with collapsible outline and hidden source', () => {
    const decision = computeWorkspaceState({
      checking: false,
      sourceOpen: false,
      outlinePreferred: true,
      zenMode: false,
      viewportWidth: 1440,
    });
    expect(decision).toEqual({
      state: 'focus',
      showOutline: true,
      sourcePresentation: 'none',
      collapseExplanation: false,
    });
  });

  it('switches to State B (compare) on citation click, auto-collapsing outline and falling back to overlay on narrow screens', () => {
    const wide = computeWorkspaceState({
      checking: false,
      sourceOpen: true,
      outlinePreferred: true,
      zenMode: false,
      viewportWidth: 1360,
    });
    expect(wide).toEqual({
      state: 'compare',
      showOutline: false,
      sourcePresentation: 'split',
      collapseExplanation: false,
    });

    const narrow = computeWorkspaceState({
      checking: false,
      sourceOpen: true,
      outlinePreferred: true,
      zenMode: false,
      viewportWidth: 1024,
    });
    expect(narrow).toEqual({
      state: 'compare',
      showOutline: false,
      sourcePresentation: 'overlay',
      collapseExplanation: false,
    });
  });

  it('enters quiet State C (check) collapsing outline and explanation and closing source by default', () => {
    const checkDefault = computeWorkspaceState({
      checking: true,
      sourceOpen: false,
      outlinePreferred: true,
      zenMode: false,
      viewportWidth: 1440,
    });
    expect(checkDefault).toEqual({
      state: 'check',
      showOutline: false,
      sourcePresentation: 'none',
      collapseExplanation: true,
    });
  });
});

describe('v6.2 Streaming scroll lock & structure-stable markdown', () => {
  it('immediately stops auto-follow when user scrolls upward and resumes only on explicit jump', () => {
    let state = createStreamScrollState();
    state.lastScrollTop = 500;
    // User scrolls up from 500 -> 420
    state = onStreamUserScroll(state, { scrollTop: 420, scrollHeight: 1000, clientHeight: 400 }, true);
    expect(state.autoFollow).toBe(false);
    expect(state.showJumpLatest).toBe(true);

    // New streaming text arrives: MUST NOT steal scroll
    const grown = onStreamContentGrowth(state, { scrollTop: 420, scrollHeight: 1200, clientHeight: 400 }, true);
    expect(grown.shouldScrollToBottom).toBe(false);
    expect(grown.state.autoFollow).toBe(false);
    expect(grown.state.showJumpLatest).toBe(true);

    // A layout contraction or a newly mounted short preview is not a user scroll.
    const shortPreview = onStreamContentGrowth(state, { scrollTop: 420, scrollHeight: 820, clientHeight: 400 }, true);
    expect(shortPreview.state.autoFollow).toBe(false);
    expect(shortPreview.shouldScrollToBottom).toBe(false);

    // User clicks "查看最新"
    const resumed = resumeStreamFollow({ scrollTop: 420, scrollHeight: 1200, clientHeight: 400 });
    expect(resumed.autoFollow).toBe(true);
    expect(resumed.showJumpLatest).toBe(false);
  });

  it('holds back incomplete display math, tables, code fences, and images while streaming', () => {
    const math = stabilizeStreamingMarkdown('第一段结论。\n$$\n\\int_0^1 x^2', true);
    expect(math.stable).toBe('第一段结论。');
    expect(math.pendingKind).toBe('math');

    const mathClosed = stabilizeStreamingMarkdown('第一段结论。\n$$\n\\int_0^1 x^2 dx\n$$', true);
    expect(mathClosed.pendingKind).toBeNull();
    expect(mathClosed.stable).toContain('\\int_0^1');

    const table = stabilizeStreamingMarkdown('对比：\n| 概念 | 含义 |\n| --- |', true);
    expect(table.stable).toBe('对比：');
    expect(table.pendingKind).toBe('table');

    const code = stabilizeStreamingMarkdown('代码：\n```python\ndef f(x):', true);
    expect(code.stable).toBe('代码：');
    expect(code.pendingKind).toBe('code');

    const img = stabilizeStreamingMarkdown('看图：![示意图](/media/1', true);
    expect(img.stable).toBe('看图：');
    expect(img.pendingKind).toBe('image');

    // Non-streaming passes content through intact
    const done = stabilizeStreamingMarkdown('$$\n\\int_0^1 x^2', false);
    expect(done.pendingKind).toBeNull();
  });
});

describe('v6.2 Backend contract APIs & native desktop picker', () => {
  it('routes verification, blind test, remediation, error profile, material health, erratum, and provider presets faithfully', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : {};
      calls.push({ url: String(input), body });
      return new Response(JSON.stringify({ ok: true, available: true, items: [], presets: [], tags: {}, counts: {}, total: 0 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await studyApi.tutorTestMe('Math', 11);
    await studyApi.verificationStart('Math', 11);
    await studyApi.blindTest('Math', 6);
    await studyApi.verificationSubmit('Math', {
      token: 'tok-1',
      first_step: 'use Bayes theorem',
      answer: '0.75',
      closed_book: true,
      used_hint: false,
      peeked_answer: false,
      uncertain: false,
      guessed: false,
    });
    await studyApi.lessonSkip('Math', 11);
    await studyApi.remediationQueue('Math', true);
    await studyApi.errorProfile('Math', { concept_id: 11, limit: 20 });
    await studyApi.correctError('Math', { id: 9, tag: null });
    await studyApi.correctError('Math', { concept_id: 11, tag: 'condition' });
    await studyApi.materialHealth('Math', { issue: 'scan', limit: 10 });
    await studyApi.courseErratum('Math', {
      question_id: 5, page_id: 8, answer: 'B', analysis: 'typo fix', version_notes: 'v2',
    });
    await studyApi.providerPresets({ api_key: 'sk-test-123' });
    await studyApi.configureProvider({ api_key: 'sk-test-123', preset: 'openai', model: 'gpt-4.1' });

    const actions = calls.map(c => c.body.action);
    expect(actions).toEqual([
      'tutor_live',
      'verification_start',
      'blind_test',
      'verification_submit',
      'lesson_skip',
      'remediation_queue',
      'error_profile',
      'correct_error',
      'correct_error',
      'material_health',
      'course_erratum',
      'provider_presets',
      'configure_provider',
    ]);
    expect(calls[0].body).toMatchObject({ course: 'Math', id: 11, intent: 'test_me' });
    expect(calls[3].body).toMatchObject({
      course: 'Math', token: 'tok-1', first_step: 'use Bayes theorem', closed_book: true,
    });
    expect(calls[7].body).toMatchObject({ course: 'Math', id: 9, tag: null });
    expect(calls[8].body).toMatchObject({ course: 'Math', concept_id: 11, tag: 'condition' });
    expect(calls[9].body).toMatchObject({ course: 'Math', issue: 'scan' });
    expect(calls[12].body).toMatchObject({ api_key: 'sk-test-123', preset: 'openai', model: 'gpt-4.1' });
  });

  it('uses /export/naiwa and /restore/naiwa with pure default, optional private=1, and 64 MiB limit', async () => {
    const requests: Array<{ url: string; method?: string; contentType?: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      requests.push({ url: String(input), method: init?.method ?? 'GET', contentType: headers.get('Content-Type') ?? undefined });
      return new Response(JSON.stringify({
        ok: true, course: '概率论', package_id: 'pkg-1', revision: 2, version_notes: '',
        created: false, private_imported: false, private_ignored: true, concepts: 4, questions: 8, sources: 2,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'application/vnd.naiwa.course+zip' });
    const res = await importNaiwaPackage('概率论', blob, { private: true });
    expect(res.private_ignored).toBe(true);
    expect(requests[0].url).toBe('/restore/naiwa/%E6%A6%82%E7%8E%87%E8%AE%BA?private=1');
    expect(requests[0].contentType).toBe('application/vnd.naiwa.course+zip');

    // Oversize guard (> 64 MiB)
    const oversized = { size: MAX_NAIWA_PACKAGE_BYTES + 1 } as Blob;
    await expect(importNaiwaPackage('概率论', oversized)).rejects.toThrow(/64 MiB/);

    // Verify URL builder on export (stub document click in non-DOM env gracefully by asserting fetch call before DOM)
    await downloadNaiwaPackage('概率论', { version_notes: '春季版' }).catch(() => {});
    expect(requests[1].url).toBe('/export/naiwa/%E6%A6%82%E7%8E%87%E8%AE%BA?version_notes=%E6%98%A5%E5%AD%A3%E7%89%88');
  });

  it('detects and invokes window.naiwaDesktop.pickFolder safely', async () => {
    const g = globalThis as unknown as { window?: { naiwaDesktop?: { pickFolder?: () => Promise<string | null> } } };
    const hadWindow = 'window' in g;
    const prevWindow = g.window;
    try {
      g.window = {};
      expect(hasNativeFolderPicker()).toBe(false);
      expect(await pickNativeFolder()).toBeNull();

      g.window.naiwaDesktop = { pickFolder: async () => 'D:\\Courses\\LinearAlgebra' };
      expect(hasNativeFolderPicker()).toBe(true);
      expect(await pickNativeFolder()).toBe('D:\\Courses\\LinearAlgebra');

      g.window.naiwaDesktop = { pickFolder: async () => null };
      expect(await pickNativeFolder()).toBeNull();
    } finally {
      if (hadWindow) g.window = prevWindow;
      else delete g.window;
    }
  });
});

describe('v6.2 Today home honesty & time-budget focus', () => {
  it('shows 10/30/60/120 budget options, single primary card, and verified_mastery capabilities only', () => {
    const courses: CourseInfo[] = [{
      name: '概率论', mode: 'closed', exam: '2026-07-01',
      template: 'stem_formula', weights: '', daily_hours: 1, coach_mode: 'strict',
    }];
    const dashboard: DashboardResponse = {
      course: '概率论', exam: '2026-07-01', days: 14, due_count: 2, red_count: 0,
      locked: false, active_exam: null, due_cards: [], weak_points: [], resume: null,
      t0_mastery: { course: '概率论', total: 0, mastered: 0, green: 0, red_card: 0, remaining: 0, pass_rate: 0, cram_24h_mode: false, recommendations: [] },
    };
    const outline: OutlineResponse = {
      concepts: [
        {
          id: 1, course: '概率论', chapter: '第一章', title: '条件概率', stars: 3, prereqs: [],
          assessment: 2, mastery: 5, active: 1, origin: 'auto', mastery_level: 5,
          question_count: 4, has_card: 1, core: true, lesson_passed: 1,
          verified_mastery: true, study_state: 'verified', knowledge_type: 'concept',
        },
        {
          id: 2, course: '概率论', chapter: '第一章', title: '全概率公式', stars: 3, prereqs: [1],
          assessment: 1, mastery: 5, active: 1, origin: 'auto', mastery_level: 5,
          question_count: 4, has_card: 1, core: true, lesson_passed: 0,
          verified_mastery: false, study_state: 'unseen', knowledge_type: 'procedure',
        },
      ],
      daily_hours: 1, days: 14, emergency: false, plan: [], plan_more: false,
    };

    const html = renderToStaticMarkup(
      <WorkspaceProvider>
        <DashboardView
          course="概率论"
          courses={courses}
          dashboard={dashboard}
          overview={null}
          outline={outline}
          loading={false}
          dataVersion={1}
          onRefresh={async () => {}}
          onSelectCourse={async () => {}}
          onSelectConcept={() => {}}
          onResumeStudy={() => {}}
          onResumeExam={() => {}}
          onRunLens={() => {}}
          onJumpToFsrs={() => {}}
          onJumpToTutor={() => {}}
          onOpenMock={() => {}}
          onCoursesChanged={async () => {}}
          onPlan={async () => {}}
          openingPlan={false}
          onManage={() => {}}
          lang="zh"
        />
      </WorkspaceProvider>,
    );

    expect(html).toContain('data-testid="budget-10"');
    expect(html).toContain('data-testid="budget-30"');
    expect(html).toContain('data-testid="budget-60"');
    expect(html).toContain('data-testid="budget-120"');
    expect(html).toContain('data-testid="today-primary-card"');
    expect(html).toContain('全概率公式');
    // Only concept #1 has verified_mastery=true (even though #2 has mastery_level=5!)
    expect(html).toContain('已独立掌握 1 / 2 个考点');
  });
});
