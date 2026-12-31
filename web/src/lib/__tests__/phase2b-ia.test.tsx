import { afterEach, describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { WorkspaceFrame } from '@/components/WorkspaceFrame';
import { SettingsDrawer } from '@/components/SettingsDrawer';
import { LegalNotice, type LegalReport } from '@/components/LegalFreshness';
import { readableMaterialTier } from '@/components/CourseHealthAndPackage';
import AudioBrief from '@/components/AudioBrief';
import { TeacherSetup } from '@/components/preferences/TeacherSetup';
import { StudentStart } from '@/components/StudentStart';
import { OnboardingModal } from '@/components/OnboardingModal';
import { STUDY_GOAL_TEXT } from '@/components/StudyGoals';
import { DashboardView } from '@/views/DashboardView';
import { PracticeView } from '@/views/PracticeView';
import { LibraryView } from '@/views/LibraryView';
import { findMermaidDiagramSvg } from '@/views/GraphView';
import { WorkspaceProvider } from '@/lib/workspaceStore';
import { isImeComposing, OverlayStackProvider } from '@/lib/overlayStack';
import { escapeKey, isImeEvent, submitKey } from '@/lib/studyFlow';
import {
  backTargetLabel,
  popViewHistory,
  pushViewHistory,
  type ViewHistoryEntry,
} from '@/lib/viewHistory';
import {
  clearRouteTestCache,
  deriveTeacherConnection,
  describeConnectionStates,
  effectiveRouteFingerprint,
  getCachedRouteTest,
  mergeLocalToolsReport,
  setCachedRouteTest,
  teacherStatus,
  type TeacherSettingsLike,
} from '@/lib/teacherSetup';
import type { TeacherConnection } from '@/lib/api';
import type { CourseInfo, DashboardResponse, DoctorResult, OutlineResponse } from '@/lib/types';

const noop = () => {};
const fakeJobs = {
  activeJobs: {},
  runAsyncJob: async () => null,
  runIndexJob: async () => null,
  handleCancelJob: async () => {},
  reconnect: async () => {},
  resetJobs: () => {},
  completeSet: () => {},
} as unknown as Parameters<typeof WorkspaceFrame>[0]['jobs'];

const baseSettings: TeacherSettingsLike = {
  current_version: '7.0.1',
  codex_path: '',
  claude_path: '',
  agy_path: '',
  doubao_path: '',
  core: 'codex',
  light: 'offline',
  core_model: 'gpt-5-codex',
  light_model: '',
  index_provider: '',
  index_model: '',
  reasoning_provider: '',
  reasoning_model: '',
  vision_provider: '',
  vision_model: '',
  auxiliary_provider: '',
  auxiliary_model: '',
  base_url: 'https://api.openai.com/v1',
  local_url: 'http://127.0.0.1:11434/v1',
  timeout: 120,
  context_limit: 5000,
  vision: false,
  has_api_key: false,
};

afterEach(() => {
  clearRouteTestCache();
});

describe('Phase 2B · 4-Lane IA convergence (#84, #99)', () => {
  it('renders strictly 4 sequential primary lanes (今天 / 问老师 / 复习 / 课程) with no rail toolbox clutter', () => {
    const courses: CourseInfo[] = [{
      name: '概率论', mode: 'closed', exam: '2026-07-01',
      template: 'stem_formula', weights: '', daily_hours: 1, coach_mode: 'free', scope_id: 's1',
    }];
    const html = renderToStaticMarkup(
      <OverlayStackProvider>
        <WorkspaceProvider>
          <WorkspaceFrame
            lang="zh"
            theme="alabaster"
            onTheme={noop}
            onToggleLang={noop}
            course="概率论"
            courses={courses}
            view="dashboard"
            dueCount={4}
            remediationCount={1}
            courseLocked={false}
            archived={false}
            zen={false}
            inWorkspace={true}
            health={null}
            onHome={noop}
            onSelectCourse={async () => {}}
            onChangeCoachMode={noop}
            onNavigate={noop}
            jobs={fakeJobs}
          >
            <div>content</div>
          </WorkspaceFrame>
        </WorkspaceProvider>
      </OverlayStackProvider>,
    );

    expect(html).toContain('nw-lane-nav');
    expect(html).toContain('data-testid="nav-dashboard"');
    expect(html).toContain('data-testid="nav-tutor"');
    expect(html).toContain('data-testid="nav-practice"');
    expect(html).toContain('data-testid="nav-library"');
    expect(html).toContain('问老师');
    expect(html).toContain('aria-keyshortcuts="Alt+1"');
    expect(html).toContain('aria-keyshortcuts="Alt+2"');
    expect(html).toContain('aria-keyshortcuts="Alt+3"');
    expect(html).toContain('aria-keyshortcuts="Alt+4"');
    expect(html).not.toContain('data-testid="rail-more-tools"');
    expect(html).not.toContain('data-testid="nav-graph"');
    expect(html).not.toContain('data-testid="nav-vision"');
    expect(html).not.toContain('data-testid="nav-mock"');
  });

  it('houses Cheatsheet under Courses and embeds MockExam + Graph cleanly under Review', () => {
    const courses: CourseInfo[] = [{
      name: 'Atlas', mode: 'closed', exam: null, template: 'stem_formula',
      weights: '', daily_hours: 1, coach_mode: 'free', scope_id: 'scope-atlas',
    }];
    const libHtml = renderToStaticMarkup(
      <WorkspaceProvider>
        <LibraryView
          courses={courses}
          course="Atlas"
          lang="zh"
          health={null}
          undoId={null}
          onHealth={noop}
          onChange={async () => {}}
          onStudy={noop}
          onTabChange={noop}
        />
      </WorkspaceProvider>,
    );
    expect(libHtml).toContain('data-testid="library-cheatsheet-btn"');
    expect(libHtml).toContain('速查表');

    const mockHtml = renderToStaticMarkup(
      <OverlayStackProvider>
        <WorkspaceProvider>
          <PracticeView
            scopeId="scope-atlas"
            course="Atlas"
            lang="zh"
            initialSubTab="mock"
            onOpenMock={noop}
            onOpenGraph={noop}
            embeddedMock={<div>MOCK-EMBED</div>}
            embeddedGraph={<div>GRAPH-EMBED</div>}
            onJumpToConcept={noop}
            onDueCountChange={noop}
            onOpenSettings={noop}
            onRunAsyncJob={async () => null}
          />
        </WorkspaceProvider>
      </OverlayStackProvider>,
    );
    expect(mockHtml).toContain('data-testid="practice-embedded-mock"');
    expect(mockHtml).toContain('MOCK-EMBED');
    expect(mockHtml).toContain('data-testid="review-open-graph"');

    const graphHtml = renderToStaticMarkup(
      <OverlayStackProvider>
        <WorkspaceProvider>
          <PracticeView
            scopeId="scope-atlas"
            course="Atlas"
            lang="zh"
            initialSubTab="graph"
            onOpenMock={noop}
            onOpenGraph={noop}
            embeddedMock={<div>MOCK-EMBED</div>}
            embeddedGraph={<div>GRAPH-EMBED</div>}
            onJumpToConcept={noop}
            onDueCountChange={noop}
            onOpenSettings={noop}
            onRunAsyncJob={async () => null}
          />
        </WorkspaceProvider>
      </OverlayStackProvider>,
    );
    expect(graphHtml).toContain('data-testid="practice-embedded-graph"');
    expect(graphHtml).toContain('GRAPH-EMBED');
    const rail = graphHtml.slice(graphHtml.indexOf('data-testid="review-mode-rail"'), graphHtml.indexOf('</header>'));
    expect(rail).toMatch(/data-testid="review-open-graph"[^>]*aria-pressed="true"/);
    expect(graphHtml.match(/data-testid="review-open-graph"/g)).toHaveLength(1);
    expect(rail).toMatch(/id="practice-tab-fsrs"[^>]*tabindex="0"/);
  });
});

describe('Phase 2B · Back history restoration (#45, #57)', () => {
  it('records and restores exact Review sub-tabs, GraphView mode/node, and scrollY', () => {
    let stack: ViewHistoryEntry[] = [];
    stack = pushViewHistory(
      stack,
      { view: 'practice', course: 'Atlas', practiceTab: 'errors', scrollY: 240 },
      { view: 'tutor', conceptId: 7 },
    );
    stack = pushViewHistory(
      stack,
      { view: 'tutor', course: 'Atlas', conceptId: 7, scrollY: 510 },
      { view: 'practice', practiceTab: 'graph' },
    );
    stack = pushViewHistory(
      stack,
      { view: 'practice', course: 'Atlas', practiceTab: 'graph', graphMode: 'dag', graphNodeId: 12, scrollY: 88 },
      { view: 'practice', practiceTab: 'mock' },
    );

    expect(
      backTargetLabel(stack, 'practice', 'zh', { currentEntry: { view: 'practice', practiceTab: 'mock' } }),
    ).toBe('返回「复习 · 知识图谱」');

    const step1 = popViewHistory(stack, 'practice', { currentEntry: { view: 'practice', practiceTab: 'mock' } });
    expect(step1.target).toMatchObject({ view: 'practice', practiceTab: 'graph', graphMode: 'dag', graphNodeId: 12, scrollY: 88 });

    const step2 = popViewHistory(step1.rest, 'practice', { currentEntry: { view: 'practice', practiceTab: 'graph' } });
    expect(step2.target).toMatchObject({ view: 'tutor', conceptId: 7, scrollY: 510 });
    expect(backTargetLabel(step1.rest, 'practice', 'zh', { currentEntry: { view: 'practice', practiceTab: 'graph' } })).toBe('返回「问老师」');

    const step3 = popViewHistory(step2.rest, 'tutor', { currentEntry: { view: 'tutor', conceptId: 7 } });
    expect(step3.target).toMatchObject({ view: 'practice', practiceTab: 'errors', scrollY: 240 });
    expect(backTargetLabel(step2.rest, 'tutor', 'zh')).toBe('返回「复习 · 错因档案」');
  });
});

describe('Phase 2B · IME & Esc guards (#51)', () => {
  it('blocks Enter and Escape during IME composition (isComposing or keyCode 229)', () => {
    expect(isImeComposing({ isComposing: true, keyCode: 27 })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 27 })).toBe(false);

    const escNormal = { key: 'Escape', defaultPrevented: false, isComposing: false, keyCode: 27 } as KeyboardEvent;
    const escComposing = { key: 'Escape', defaultPrevented: false, isComposing: true, keyCode: 27 } as KeyboardEvent;
    const esc229 = { key: 'Escape', defaultPrevented: false, isComposing: false, keyCode: 229 } as KeyboardEvent;
    expect(escapeKey(escNormal)).toBe(true);
    expect(escapeKey(escComposing)).toBe(false);
    expect(escapeKey(esc229)).toBe(false);

    const enterComposing = {
      key: 'Enter', defaultPrevented: false, repeat: false, altKey: false, shiftKey: false,
      keyCode: 13, nativeEvent: { isComposing: true, keyCode: 13 },
    } as unknown as ReactKeyboardEvent;
    expect(isImeEvent(enterComposing)).toBe(true);
    expect(submitKey(enterComposing, false)).toBe(false);
  });
});

describe('Phase 2B · Honest 5-state TeacherConnection & deduplication (#63, #64, #100)', () => {
  it('keeps all 5 states distinct, never collapses connection pass into turn_ready, and preserves auth failure across binary rescan', () => {
    const authFailedConn: TeacherConnection = {
      provider: 'codex',
      model: 'gpt-5-codex',
      binary_detected: true,
      config_saved: true,
      connection_reachable: false,
      protocol_ok: false,
      turn_ready: false,
      last_error: 'not_signed_in',
      checked_at: '2026-12-29T00:00:00Z',
      last_turn_at: null,
    };

    // Binary rescan returning unknown auth_status MUST NOT erase prior unauthenticated failure (#63)
    const prevReport: DoctorResult = {
      codex: { available: true, flags: [], security: '', auth_status: 'unauthenticated', verified: false },
    };
    const rescanned = mergeLocalToolsReport(prevReport, {
      codex: { binary_detected: true, auth_status: 'unknown' },
    });
    expect(rescanned.codex.auth_status).toBe('unauthenticated');
    expect(rescanned.codex.verified).toBe(false);

    // Reachable + protocol_ok MUST NOT claim turn_ready (#64, #100)
    const reachableOnly: TeacherConnection = {
      ...authFailedConn,
      connection_reachable: true,
      protocol_ok: true,
      turn_ready: false,
      last_error: null,
    };
    const status = teacherStatus({ ...baseSettings, connection: reachableOnly }, null, 'zh');
    expect(status.configured).toBe(true);
    expect(status.ready).toBe(false);
    expect(status.status).toContain('连接正常');

    const dims = describeConnectionStates(reachableOnly, 'zh');
    expect(dims.map(d => [d.key, d.state])).toEqual([
      ['binary_detected', 'ok'],
      ['config_saved', 'ok'],
      ['connection_reachable', 'ok'],
      ['protocol_ok', 'ok'],
      ['turn_ready', 'unknown'],
    ]);

    // Null states stay unknown
    const freshConn = deriveTeacherConnection(baseSettings, null, 'reasoning');
    expect(freshConn?.binary_detected).toBeNull();
    expect(freshConn?.connection_reachable).toBeNull();
    expect(freshConn?.protocol_ok).toBeNull();
    expect(freshConn?.turn_ready).toBe(false);

    // Renders 5-state matrix in TeacherSetup with zero developer jargon
    const html = renderToStaticMarkup(
      <TeacherSetup
        settings={{ ...baseSettings, connection: reachableOnly }}
        report={rescanned}
        lang="zh"
        disabled={false}
        onConfigured={noop}
        onAdvanced={noop}
        onLocalGuide={noop}
      />,
    );
    expect(html).toContain('data-testid="teacher-connection-matrix"');
    for (const key of ['binary_detected', 'config_saved', 'connection_reachable', 'protocol_ok', 'turn_ready']) {
      expect(html).toContain(`data-testid="conn-state-${key}"`);
    }
    expect(html.replace(/<[^>]*>/g, '')).not.toMatch(/回环|JSON|stdio|\bCLI\b|Ollama|嵌入模型|Token 预算|MCP|127\.0\.0\.1|localhost/i);
  });

  it('deduplicates effective route tests between core and inherited reasoning without leaking secrets', () => {
    const draft = { ...baseSettings, core: 'openai', base_url: 'https://api.deepseek.com', core_model: 'deepseek-chat', api_key: 'sk-top-secret' };
    const fpCore = effectiveRouteFingerprint(draft, 'core');
    const fpReasoning = effectiveRouteFingerprint(draft, 'reasoning');
    expect(fpCore).toBe(fpReasoning);
    expect(fpCore).not.toContain('sk-top-secret');

    setCachedRouteTest({ fingerprint: fpCore, testedAt: Date.now(), ok: true, latencyMs: 180, model: 'deepseek-chat' });
    expect(getCachedRouteTest(fpReasoning)?.latencyMs).toBe(180);
  });

  it('exports SettingsDrawer cleanly and renders grouped LegalNotice editions + AudioBrief with concept context', () => {
    expect(typeof SettingsDrawer).toBe('function');

    const groupedReport: LegalReport = {
      total: 1,
      offset: 0,
      old_syllabus: false,
      legal_update: null,
      grouped: true,
      anomaly_count: 1,
      items: [{
        title: 'GB/T 9876',
        article: '',
        year: '2013',
        page_id: 2,
        status: 'updated',
        reason: 'edition',
        editions: [
          { year: '2013', status: 'updated', source: null, page_count: 2 },
          { year: '2024', status: 'current', source: null, page_count: 1 },
        ],
      }],
    };
    const legalHtml = renderToStaticMarkup(
      <LegalNotice
        report={groupedReport}
        lang="zh"
        busy=""
        verify={noop}
        switchSyllabus={noop}
        paginate={noop}
      />,
    );
    expect(legalHtml).toContain('nw-legal-group');
    expect(legalHtml).toContain('2013 · 已更新 · 2 页');
    expect(legalHtml).toContain('2024 · 现行 · 1 页');

    const briefHtml = renderToStaticMarkup(
      <AudioBrief course="Atlas" scope="s1" conceptId={1} conceptTitle="微积分基本定理" lang="zh" onClose={noop} />,
    );
    expect(briefHtml).toContain('data-testid="brief-panel"');
    expect(briefHtml).toContain('微积分基本定理');
    expect(briefHtml).toContain('data-testid="brief-close"');
  });
});

describe('Phase 2B · Zero-barrier trial, goals, resume card & Mermaid SVG filter (#39, #60–#62)', () => {
  it('unifies StudentStart and OnboardingModal around zero-barrier Atlas trial and persists goal keywords', () => {
    const startHtml = renderToStaticMarkup(
      <StudentStart
        theme="alabaster"
        lang="zh"
        loadingDemo={false}
        hasAtlasDemo={false}
        onStartDemo={noop}
        onStartSentinel={noop}
        onOpenImport={noop}
        onReplayOnboarding={noop}
        onLibrary={noop}
      />,
    );
    expect(startHtml).toContain('nw-trial-hero');
    expect(startHtml).toContain('data-testid="welcome-demo-btn"');
    // Primary trial button must NOT mix nw-student-demo tint override with primary solid-ink text
    expect(startHtml).not.toContain('nw-btn primary nw-student-demo');
    expect(readableMaterialTier('T2', 'zh')).toBe('辅助参考');
    expect(readableMaterialTier('T2', 'en')).toBe('Reference');
    expect(readableMaterialTier('T1', 'zh')).toBe('重点讲义');
    expect(readableMaterialTier('T0', 'zh')).toBe('核心真题');

    const guideHtml = renderToStaticMarkup(
      <OverlayStackProvider>
        <OnboardingModal
          open={true}
          onSkip={noop}
          onComplete={noop}
          onOpenSettings={noop}
          onStartAtlasDemo={async () => {}}
          onClearAtlasDemo={async () => {}}
          onOpenImport={noop}
          hasAtlasDemo={false}
          loadingDemo={false}
          lang="zh"
        />
      </OverlayStackProvider>,
    );
    expect(guideHtml).toContain('nw-trial-hero');
    expect(guideHtml).toContain('data-modal-scrim="1"');

    // Persisted goal strings match backend study_batch dispatch keywords
    expect(STUDY_GOAL_TEXT.pass).toContain('及格');
    expect(STUDY_GOAL_TEXT.master).toContain('系统');
    expect(STUDY_GOAL_TEXT.practice).toContain('刷题');
  });

  it('shows Continue Where You Left Off card on Today when resume data exists (#60)', () => {
    const courses: CourseInfo[] = [{
      name: '概率论', mode: 'closed', exam: '2026-07-01',
      template: 'stem_formula', weights: '', daily_hours: 1, coach_mode: 'free',
    }];
    const dashboard: DashboardResponse = {
      course: '概率论', exam: '2026-07-01', days: 7, due_count: 1, red_count: 0,
      locked: false, active_exam: null, due_cards: [], weak_points: [],
      resume: { kind: 'tutor', target_id: 2, label: '全概率公式' },
      t0_mastery: { course: '概率论', total: 0, mastered: 0, green: 0, red_card: 0, remaining: 0, pass_rate: 0, cram_24h_mode: false, recommendations: [] },
    };
    const outline: OutlineResponse = {
      concepts: [
        {
          id: 2, course: '概率论', chapter: '第一章', title: '全概率公式', stars: 3, prereqs: [],
          assessment: 1, mastery: 3, active: 1, origin: 'auto', mastery_level: 3,
          question_count: 2, has_card: 1, core: true, lesson_passed: 0,
          verified_mastery: false, study_state: 'unseen', knowledge_type: 'procedure',
        },
      ],
      daily_hours: 1, days: 7, emergency: false, plan: [], plan_more: false,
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
          onSelectConcept={noop}
          onResumeStudy={noop}
          onResumeExam={noop}
          onRunLens={noop}
          onJumpToFsrs={noop}
          onJumpToTutor={noop}
          onOpenMock={noop}
          onCoursesChanged={async () => {}}
          onPlan={async () => {}}
          openingPlan={false}
          onManage={noop}
          lang="zh"
        />
      </WorkspaceProvider>,
    );
    expect(html).toContain('data-testid="today-resume-card"');
    expect(html).toContain('data-testid="today-resume-cta"');
    expect(html).toContain('全概率公式');
  });

  it('ignores button icon SVGs when locating Mermaid diagram SVG for PNG export (#39)', () => {
    const iconInButton = {
      closest: (sel: string) => (sel === 'button' ? {} : null),
      classList: { contains: () => false },
      viewBox: { baseVal: { width: 24, height: 24 } },
      getBoundingClientRect: () => ({ width: 24, height: 24 }),
      getAttribute: () => '24',
      querySelector: () => null,
    };
    const diagramSvg = {
      closest: () => null,
      classList: { contains: () => false },
      viewBox: { baseVal: { width: 420, height: 260 } },
      getBoundingClientRect: () => ({ width: 420, height: 260 }),
      getAttribute: () => '420',
      querySelector: (sel: string) => (sel.includes('.cc-mermaid-node') ? {} : null),
    };
    const fakeContainer = {
      querySelectorAll: () => [iconInButton, diagramSvg],
    } as unknown as HTMLElement;
    expect(findMermaidDiagramSvg(fakeContainer)).toBe(diagramSvg as unknown as SVGSVGElement);

    const onlyButtons = {
      querySelectorAll: () => [iconInButton],
    } as unknown as HTMLElement;
    expect(findMermaidDiagramSvg(onlyButtons)).toBeNull();
  });
});
