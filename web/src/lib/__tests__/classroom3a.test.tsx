import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { LiveClassroom } from '../../components/LiveClassroom';
import { TutorOutline } from '../../components/TutorOutline';
import SourceReader, { type SourcePage } from '../../components/SourceReader';
import { WorkspaceFrame } from '../../components/WorkspaceFrame';
import { TeacherContext } from '../teacher';
import { saveCourseLocalOnly } from '../coursePrivacy';
import { WorkspaceProvider, createStore } from '../workspaceStore';
import { OverlayStackProvider } from '../overlayStack';
import { backTargetLabel, popViewHistory, pushViewHistory, type ViewHistoryEntry } from '../viewHistory';
import type { CourseInfo, SettingsConfig, TreeResponse, TutorResponse, TutorTurn } from '../types';

const makeTurn = (id: number, content: string, overrides: Partial<TutorTurn> = {}): TutorTurn => ({
  id,
  session_id: 1,
  step: 1,
  role: 'assistant',
  kind: 'teach',
  content,
  created_at: '',
  meta: { check_id: 'c1', phase: 'handout', provider: 'offline' },
  ...overrides,
});

const configuredSettings = {
  core: 'openai',
  core_model: 'gpt-4.1',
  reasoning_provider: 'openai',
  reasoning_model: 'gpt-4.1',
  reasoning_destination: 'https://reasoning.example',
  reasoning_effective_model: 'actual-reasoning-model',
  reasoning_route_token: 'private-route-token',
  has_api_key: true,
} as SettingsConfig;

function renderClassroom(
  liveOverrides: Partial<NonNullable<TutorResponse['live']>> = {},
  options: {
    turns?: TutorTurn[];
    hintTier?: number;
    configured?: boolean;
    onNextTopic?: () => void;
    studyStatus?: { study_state?: 'unseen' | 'remedial' | 'learned' | 'verified'; in_remediation?: boolean; verified_mastery?: boolean };
  } = {},
) {
  const tutor = {
    session: {
      id: 1,
      course: 'Sec101',
      concept_id: 10,
      mode: 'interactive',
      current_step: 1,
      hint_tier: options.hintTier ?? 0,
      feynman_score: null,
      status: liveOverrides.phase === 'complete' ? 'completed' : 'active',
      created_at: '',
      updated_at: '',
    },
    turns: options.turns ?? [makeTurn(1, '本节核心要点说明。')],
    live: {
      phase: 'check',
      sections: ['第一段'],
      sources: [{ page_id: 2, cite: '(notes.pdf p.2)', quote: '原文摘录', tier: 'T0' }],
      skipped: [],
      depth: 'standard',
      bank_size: 1,
      can_draw_bank: false,
      can_generate: true,
      can_reveal: true,
      check: {
        check_id: 'c1',
        stem: '3 × 5 = ?',
        options: '',
        cite: '(notes.pdf p.2)',
        page_id: 2,
        question_id: 7,
        kind: 'bank',
      },
      ...liveOverrides,
    },
    step_name: 'check',
    pages: [2],
    truncated: false,
    practice_unlocked: true,
  } as TutorResponse;

  const teacherValue = {
    configured: Boolean(options.configured),
    ready: Boolean(options.configured),
    destination: 'OpenAI',
    status: options.configured ? '已连接' : '离线',
    request: () => true,
    open: () => {},
  };

  return renderToStaticMarkup(
    <TeacherContext.Provider value={teacherValue}>
      <LiveClassroom
        tutor={tutor}
        mode="free"
        settings={options.configured ? configuredSettings : null}
        lang="zh"
        pages={[]}
        draft={createStore('')}
        onResult={() => {}}
        onOpenPage={() => {}}
        onNextTopic={options.onNextTopic}
        onSettings={() => {}}
        studyStatus={options.studyStatus}
      />
    </TeacherContext.Provider>,
  );
}

describe('Task 3A · LiveClassroom composer, freedom, AI fallback & unified feedback', () => {
  it('#52 renders the effective reasoning service beside course-local mode after remount', () => {
    saveCourseLocalOnly('Sec101', true);
    try {
      for (const html of [renderClassroom({}, { configured: true }), renderClassroom({}, { configured: true })]) {
        expect(html).toContain('本课仅查本地讲义');
        expect(html).toContain('https://reasoning.example');
        expect(html).toContain('actual-reasoning-model');
        expect(html).toContain('相关对话、作答和课件片段');
        expect(html).not.toContain('private-route-token');
      }
    } finally { saveCourseLocalOnly('Sec101', false); }
  });

  it('renders the Prism smoked-glass composer always visible with quick chips without toggling ask', () => {
    const html = renderClassroom();
    expect(html).toContain('data-testid="live-prism-composer"');
    expect(html).toContain('data-testid="live-question-input"');
    expect(html).toContain('data-testid="live-question-send"');
    expect(html).toContain('换个说法');
    expect(html).toContain('举个例子');
    expect(html).toContain('展开细讲');
  });

  it('always exposes an accessible next-lesson button during check phase without mandatory AI quiz', () => {
    const htmlCheck = renderClassroom({}, { onNextTopic: () => {} });
    expect(htmlCheck).toContain('data-testid="live-next-topic"');
    expect(htmlCheck).toContain('下一节');

    const htmlReading = renderClassroom(
      { check: { check_id: 'c1', stem: '', options: '', cite: '', page_id: 2, kind: 'reading' } },
      { onNextTopic: () => {} },
    );
    expect(htmlReading).toContain('data-testid="live-next-topic"');
    expect(htmlReading).toContain('下一节');
  });

  it('shows one-click AI source explanation CTA when offline handout is low-confidence and AI is configured', () => {
    const lowConfTurn = makeTurn(1, '暂未提炼到可靠要点\n\n(notes.pdf p.2)');
    const htmlConfigured = renderClassroom({}, { turns: [lowConfTurn], configured: true });
    expect(htmlConfigured).toContain('data-testid="live-low-confidence-fallback"');
    expect(htmlConfigured).toContain('data-testid="live-ai-fallback"');
    expect(htmlConfigured).toContain('让 AI 结合原页开讲');

    const htmlOffline = renderClassroom({}, { turns: [lowConfTurn], configured: false });
    expect(htmlOffline).toContain('data-testid="live-low-confidence-fallback"');
    expect(htmlOffline).toContain('开启 AI 老师');
  });

  it('unifies post-answer feedback explaining assisted-correct vs independent mastery (P2-15)', () => {
    const html = renderClassroom(
      { phase: 'complete', in_remediation: true, verified_mastery: false },
      { hintTier: 1, onNextTopic: () => {} },
    );
    expect(html).toContain('借助提示答对 · 已完成本节');
    expect(html).toContain('data-testid="live-unified-mastery-note"');
    expect(html).toContain('不看提示');
    expect(html).toContain('data-testid="live-verify-independent"');
  });
});

describe('Task 3A · Top-bar back navigation stack (P1-01)', () => {
  it('returns to originating view (Today, Knowledge Graph, Review) and falls back to Today without dead-clicking', () => {
    let stack: ViewHistoryEntry[] = [];
    // Today -> Classroom
    stack = pushViewHistory(stack, { view: 'dashboard' }, 'tutor');
    expect(backTargetLabel(stack, 'tutor', 'zh')).toBe('返回「今天」');
    const backToToday = popViewHistory(stack, 'tutor');
    expect(backToToday.target.view).toBe('dashboard');

    // Knowledge Graph ("从这里补起") -> Classroom
    stack = pushViewHistory([{ view: 'dashboard' }], { view: 'graph' }, 'tutor');
    expect(backTargetLabel(stack, 'tutor', 'zh')).toBe('返回「知识图谱」');
    const backToGraph = popViewHistory(stack, 'tutor');
    expect(backToGraph.target.view).toBe('graph');
    expect(backToGraph.rest).toEqual([{ view: 'dashboard' }]);

    // Empty history in Classroom -> never dead-clicks into tutor, returns to dashboard
    const emptyFallback = popViewHistory([], 'tutor');
    expect(emptyFallback.target.view).toBe('dashboard');
  });

  it('renders topbar-back in WorkspaceFrame with explicit accessible back label', () => {
    const courses: CourseInfo[] = [{
      name: 'Sec101', mode: 'closed', exam: '2026-06-20',
      template: 'cybersec_ops', weights: '', daily_hours: 1, coach_mode: 'free',
    }];
    const html = renderToStaticMarkup(
      <OverlayStackProvider>
        <WorkspaceProvider>
          <WorkspaceFrame
            lang="zh"
            theme="obsidian"
            onTheme={() => {}}
            onToggleLang={() => {}}
            course="Sec101"
            courses={courses}
            view="tutor"
            dueCount={0}
            courseLocked={false}
            archived={false}
            zen={false}
            inWorkspace={true}
            health={null}
            backLabel="返回「知识图谱」"
            onBack={() => {}}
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
            <div>lesson</div>
          </WorkspaceFrame>
        </WorkspaceProvider>
      </OverlayStackProvider>,
    );
    expect(html).toContain('data-testid="topbar-back"');
    expect(html).toContain('返回「知识图谱」');
  });
});

describe('Task 3A · TutorOutline re-outline labels & SourceReader clarity (P2-07, P3-03)', () => {
  it('distinguishes local vs AI re-outline actions clearly in TutorOutline', () => {
    const tree: TreeResponse = {
      chapters: [{
        title: '第一章 网络安全基础',
        sections: [{
          title: '概览',
          concepts: [{ id: 1, title: '总体国家安全观', stars: 3, prereqs: [], pages: [1] }],
        }],
      }],
    };
    const html = renderToStaticMarkup(
      <TutorOutline
        course="Sec101"
        tree={tree}
        outline={null}
        conceptMap={new Map()}
        selected={1}
        lang="zh"
        onChoose={() => {}}
        onEdit={() => {}}
        onIndex={() => {}}
        onMerge={() => {}}
      />,
    );
    expect(html).toContain('data-testid="outline-reindex-local"');
    expect(html).toContain('在本机重新分章');
    expect(html).toContain('data-testid="outline-reindex-ai"');
    expect(html).toContain('用 AI 建议章节');
  });

  it('displays readable document title alongside filename and clear Prev/Next page controls in SourceReader', () => {
    const page: SourcePage = {
      id: 22,
      filename: '20260418_0019283746.pdf',
      num: 2,
      title: '网络安全等级保护制度与合规要求',
      anchor: '等级保护 2.0 核心条款',
      body: '第二章规定了关键信息基础设施的保护义务。',
      can_edit: false,
      glyphs: [],
      previous: { id: 21, num: 1 },
      following: { id: 23, num: 3 },
    };
    // SourceReader checks window.matchMedia in useState initializer on SSR if window exists; stub safely if absent.
    const prevWindow = globalThis.window;
    if (typeof globalThis.window === 'undefined') {
      (globalThis as unknown as { window: unknown }).window = {
        matchMedia: () => ({ matches: false }),
      };
    }
    try {
      const html = renderToStaticMarkup(
        <SourceReader
          course="Sec101"
          page={page}
          image={null}
          lang="zh"
          origin={22}
          onInspect={() => {}}
          onNavigate={() => {}}
        />,
      );
      expect(html).toContain('data-testid="source-doc-header"');
      expect(html).toContain('网络安全等级保护制度与合规要求');
      expect(html).toContain('20260418_0019283746.pdf');
      expect(html).toContain('第 2 页');
      expect(html).toContain('data-testid="source-prev"');
      expect(html).toContain('上一页');
      expect(html).toContain('data-testid="source-next"');
      expect(html).toContain('下一页');
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as unknown as { window?: unknown }).window;
      }
    }
  });
});
