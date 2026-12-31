import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  ContextManifest,
  Progression,
  SourceReference,
  TeacherSettings,
  TeacherState,
  TutorThread,
} from '../api';
import {
  applySublistReorderToFlatOrder,
  citationMatchBadge,
  codepointsToUtf16,
  filterSlashTemplates,
  formatReadableSourceLabel,
  formatTurnTimestamp,
  getSlashTemplates,
  isComposerEnterKey,
  isDraftConflictError,
  isPlaceholderSourceText,
  isSafeEscapeKey,
  locateCodepointSpan,
  mergeThreadTimeline,
  parseTurnTimestamp,
  patchSolutionSaveState,
  resolveNextConceptId,
  sanitizeInternalSourceLabel,
  serializeDraftKey,
  utf16ToCodepoints,
} from '../tutorStudio';
import { isVerifiedMasteryResult } from '../verificationDraft';
import { ContextManifestStrip } from '../../components/ContextManifestStrip';
import { VersionedCitePill } from '../../components/VersionedCitePill';
import { EvidenceHopsBar } from '../../components/ui/EvidenceThinkingBar';
import { TraceCapsule } from '../../components/ui/TraceCapsule';
import { LiveClassroom } from '../../components/LiveClassroom';
import SourceReader, { type SourcePage } from '../../components/SourceReader';
import { TeacherContext } from '../teacher';
import { createStore } from '../workspaceStore';
import type { SettingsConfig, TutorResponse, TutorTurn } from '../types';

const sampleRef: SourceReference = {
  file_id: 2,
  page_id: 45,
  source_revision: 'rev-45',
  span: { start: 10, end: 22 },
  verified: true,
  quote: '只有在合外力为零时，速度矢量保持不变。',
  filename: '大学物理.pdf',
  num: 45,
  cite: '(大学物理.pdf p.45)',
  match: 'exact',
};

const sampleManifest: ContextManifest = {
  sent: true,
  shared_preferences: true,
  requests: [
    {
      task: 'tutor_live',
      request: 'ask',
      provider: 'openai',
      model: 'gpt-4.1',
      destination: 'https://api.example/v1',
      material_sha256: 'a1b2c3d4e5f600001111222233334444',
      characters: 980,
      fields: ['message', 'selection', 'sources'],
      selection: true,
      sources: [{ ...sampleRef, characters: 420 }],
      images: 0,
      history_count: 3,
      mistake_count: 1,
      memory: { preferences: [7], weaknesses: [12] },
      intake_fields: ['goal'],
    },
  ],
};

const configuredTeacherSettings = {
  core: 'openai',
  core_model: 'gpt-4.1',
  reasoning_provider: 'openai',
  reasoning_model: 'gpt-4.1',
  reasoning_destination: 'https://reasoning.example',
  reasoning_effective_model: 'actual-reasoning-model',
  reasoning_route_token: 'route-tok-1',
  vision: true,
  vision_provider: 'openai',
  vision_model: 'gpt-4.1-vision',
  has_api_key: true,
  vision_route: {
    provider: 'openai',
    destination: 'https://vision.example',
    model: 'gpt-4.1-vision',
    profile: 'vision-profile-token',
    budget: 4000,
  },
} as unknown as TeacherSettings;

describe('Phase 2B · Single-Thread Timeline & Keying (#65, #67)', () => {
  it('merges legacy concept_messages and tutor_turns keyed strictly by source + source_id', () => {
    const thread: TutorThread = {
      course: 'Physics',
      scope_id: 'scope-1',
      conversation_id: 'conv-1',
      rounds: 2,
      error_causes: {},
      revision: { legacy: 1, tutor: 2 },
      collapsed: false,
      citations: [sampleRef],
      progression: { order: [1, 3, 2], order_revision: 'r1', next_concept_id: 3, complete: false },
      messages: [
        {
          source: 'concept_messages',
          source_id: 1,
          concept_id: 1,
          session_id: null,
          created_at: null,
          role: 'user',
          content: '旧问题',
          step: null,
          kind: 'student_reply',
          meta: {},
          citations: [],
        },
        {
          source: 'tutor_turns',
          source_id: 1,
          concept_id: 1,
          session_id: 9,
          created_at: '2026-12-29T10:00:00Z',
          role: 'assistant',
          content: '新讲解全文',
          step: 1,
          kind: 'teach',
          meta: { collapsible: true, citations: [sampleRef], context_manifest: sampleManifest },
          citations: [sampleRef],
        },
      ],
    };

    const liveTurn = {
      id: 1,
      session_id: 9,
      step: 1,
      role: 'assistant',
      kind: 'teach',
      content: '新讲解全文',
      created_at: '2026-12-29T10:00:00Z',
      meta: { collapsible: true, citations: [sampleRef], context_manifest: sampleManifest },
    } as TutorTurn;

    const state: TutorResponse = {
      session: { id: 9, course: 'Physics', concept_id: 1, mode: 'interactive', current_step: 1, hint_tier: 0, feynman_score: null, status: 'active', created_at: '', updated_at: '' },
      turns: [liveTurn],
      step_name: 'check',
      pages: [45],
      truncated: false,
      practice_unlocked: true,
    };
    const merged = mergeThreadTimeline(thread, state);

    // Both source_id=1 entries coexist without numeric ID collision!
    expect(merged.map((m) => m.renderKey)).toEqual(['concept_messages:1', 'tutor_turns:1']);
    expect(merged[0].legacy).toBe(true);
    expect(merged[1].meta.collapsible).toBe(true);
    expect(merged[1].context_manifest?.sent).toBe(true);

    const resumed = mergeThreadTimeline({
      ...thread,
      messages: [thread.messages[0], { ...thread.messages[1], session_id: 12, source_id: 2 }],
    }, { ...state, turns: [liveTurn, { ...liveTurn, id: 3 }] });
    expect(resumed.map(m => m.renderKey)).toEqual([
      'concept_messages:1', 'tutor_turns:1', 'tutor_turns:2', 'tutor_turns:3',
    ]);
  });
});

describe('Phase 2B · Unicode Codepoints, IME Safety & Draft Buckets (#47, #49, #51)', () => {
  it('computes accurate Unicode codepoint offsets across surrogate pairs (emoji / math)', () => {
    const text = '🚀力公式 F=m×a 的推导';
    // '🚀' is 2 UTF-16 code units, 1 Unicode codepoint
    expect(utf16ToCodepoints(text, 2)).toBe(1);
    expect(codepointsToUtf16(text, 1)).toBe(2);
    const span = locateCodepointSpan(text, 'F=m×a');
    expect(span).toEqual({ start: 5, end: 10 });
  });

  it('blocks Enter and Escape during Chinese IME composition (isComposing or keyCode 229)', () => {
    expect(isComposerEnterKey({ key: 'Enter', isComposing: true })).toBe(false);
    expect(isComposerEnterKey({ key: 'Enter', nativeEvent: { isComposing: true } })).toBe(false);
    expect(isComposerEnterKey({ key: 'Enter', keyCode: 229 })).toBe(false);
    expect(isComposerEnterKey({ key: 'Enter', shiftKey: true })).toBe(false);
    expect(isComposerEnterKey({ key: 'Enter' })).toBe(true);

    expect(isSafeEscapeKey({ key: 'Escape', isComposing: true })).toBe(false);
    expect(isSafeEscapeKey({ key: 'Escape', keyCode: 229 })).toBe(false);
    expect(isSafeEscapeKey({ key: 'Escape' })).toBe(true);
  });

  it('buckets server drafts by scope, session, check, attempt, purpose, parent, and anchor', () => {
    const base = {
      course: 'Math',
      scope_id: 's1',
      session_id: 3,
      check_id: 'chk1',
      attempt: 0,
      purpose: 'ask' as const,
    };
    expect(serializeDraftKey(base)).not.toBe(serializeDraftKey({ ...base, attempt: 1 }));
    expect(serializeDraftKey(base)).not.toBe(serializeDraftKey({ ...base, purpose: 'retest' }));
    expect(serializeDraftKey(base)).not.toBe(serializeDraftKey({ ...base, parent_turn_id: 12 }));
    expect(isDraftConflictError({ status: 409, message: 'stale draft' })).toBe(true);
    expect(isDraftConflictError(new Error('network error'))).toBe(false);
  });
});

describe('Phase 2B · Flat Outline Progression & Reorder (#26)', () => {
  it('advances manual order A/C/B as A -> C -> B -> complete without jumping backward', () => {
    const progA: Progression = { order: [1, 3, 2], order_revision: 'r1', next_concept_id: 3, complete: false };
    expect(resolveNextConceptId(progA, 1)).toEqual({ nextId: 3, complete: false });

    const progB: Progression = { order: [1, 3, 2], order_revision: 'r1', next_concept_id: null, complete: true };
    expect(resolveNextConceptId(progB, 2, [1, 2, 3])).toEqual({ nextId: null, complete: true });

    expect(applySublistReorderToFlatOrder([1, 2, 3, 4], [3, 1])).toEqual([3, 2, 1, 4]);
  });
});

describe('Phase 2B · Human-Readable Citations, Manifest, Placeholders & Vision Isolation (#14, #42, #88)', () => {
  it('replaces internal retrieval codes H1/T0/T2/p#6109 with human-readable labels', () => {
    expect(sanitizeInternalSourceLabel('H1 T2 p#6109 (讲义.pdf p.12)')).toBe('讲义.pdf p.12');
    expect(formatReadableSourceLabel(sampleRef, 'zh')).toBe('大学物理.pdf · 第 45 页');
    expect(citationMatchBadge(sampleRef, 'zh')).toEqual({ match: 'exact', label: '原句已核' });
    expect(citationMatchBadge({ ...sampleRef, verified: false }, 'zh')).toEqual({ match: 'unverified', label: '未核实' });

    const hopsHtml = renderToStaticMarkup(
      <EvidenceHopsBar
        hops={[{ hop: 1, page_id: 6109, concept_id: 1, tier: 'T2' }]}
        lang="zh"
      />,
    );
    expect(hopsHtml).not.toContain('H1');
    expect(hopsHtml).not.toContain('T2');
    expect(hopsHtml).not.toContain('p#6109');

    const traceHtml = renderToStaticMarkup(
      <TraceCapsule
        defaultExpanded
        trace={[
          { kind: 'page', page_id: 6109, num: 12 },
          { kind: 'memory', layer: 'L2', count: 3 },
        ]}
        lang="zh"
      />,
    );
    expect(traceHtml).toContain('第 12 页');
    expect(traceHtml).toContain('本课错因');
    expect(traceHtml).not.toContain('page #6109');
    expect(traceHtml).not.toContain('L2 ×3');
  });

  it('renders truthful ContextManifestStrip including offline and missing-record fallbacks', () => {
    const missingHtml = renderToStaticMarkup(<ContextManifestStrip manifest={null} lang="zh" />);
    expect(missingHtml).toContain('本轮参考：未记录');

    const offlineHtml = renderToStaticMarkup(
      <ContextManifestStrip manifest={{ sent: false, shared_preferences: false, requests: [] }} lang="zh" />,
    );
    expect(offlineHtml).toContain('data-sent="false"');
    expect(offlineHtml).toContain('本机生成 · 未外发');

    const onlineHtml = renderToStaticMarkup(<ContextManifestStrip manifest={sampleManifest} lang="zh" />);
    expect(onlineHtml).toContain('本轮参考了什么');
    expect(onlineHtml).toContain('gpt-4.1');
    expect(onlineHtml).toContain('含跨课偏好');

    const pillHtml = renderToStaticMarkup(
      <VersionedCitePill course="Physics" reference={sampleRef} onVerifiedOpen={() => {}} lang="zh" />,
    );
    expect(pillHtml).toContain('data-match="exact"');
    expect(pillHtml).toContain('大学物理.pdf · 第 45 页');
    expect(pillHtml).toContain('原句已核');
  });

  it('blocks placeholder page text from being prefilled as review excerpts (#42)', () => {
    expect(isPlaceholderSourceText('本页无可提取文字')).toBe(true);
    expect(isPlaceholderSourceText('No extracted text')).toBe(true);
    expect(isPlaceholderSourceText('牛顿第二定律 F = ma')).toBe(false);

    const prevWindow = globalThis.window;
    if (typeof globalThis.window === 'undefined') {
      (globalThis as unknown as { window: unknown }).window = { matchMedia: () => ({ matches: false }) };
    }
    try {
      const emptyPage: SourcePage = {
        id: 51,
        filename: 'scan.pdf',
        num: 44,
        title: '',
        anchor: '',
        body: '本页无可提取文字',
        can_edit: true,
        scope_id: 'sc1',
        page_version: 'v1',
        glyphs: [],
        previous: null,
        following: null,
      };
      const html = renderToStaticMarkup(
        <SourceReader
          course="Physics"
          page={emptyPage}
          image={null}
          lang="zh"
          origin={51}
          onInspect={() => {}}
          onNavigate={() => {}}
        />,
      );
      expect(html).toContain('data-testid="source-empty-text"');
      // Excerpt button disabled on placeholder page!
      expect(html).toMatch(/disabled=""[^>]*data-testid="source-excerpt"|data-testid="source-excerpt"[^>]*disabled=""/);
    } finally {
      if (prevWindow === undefined) delete (globalThis as unknown as { window?: unknown }).window;
    }
  });

  it('isolates per-solution_id vision card saves cleanly (#14)', () => {
    let map = patchSolutionSaveState({}, 10, { busy: true });
    map = patchSolutionSaveState(map, 11, { error: 'network error' });
    expect(map[10]).toEqual({ busy: true, error: null, cardId: null });
    expect(map[11]).toEqual({ busy: false, error: 'network error', cardId: null });
    map = patchSolutionSaveState(map, 10, { busy: false, cardId: 99 });
    expect(map[10].cardId).toBe(99);
    expect(map[11].error).toBe('network error');
  });
});

describe('Phase 2B · Single-Thread LiveClassroom Studio Rendering (#14, #26, #47, #48, #65, #66, #100)', () => {
  function renderStudio(overrides: {
    state?: Partial<TeacherState>;
    live?: Partial<TeacherState['live']>;
    progression?: Progression;
    settings?: SettingsConfig | TeacherSettings | null;
  } = {}) {
    const state: TeacherState = {
      scope_id: 'scope-phys',
      conversation_id: 'conv-phys',
      context_manifest: sampleManifest,
      progression: overrides.progression ?? { order: [1, 3, 2], order_revision: 'r1', next_concept_id: 3, complete: false },
      source_changes: { baseline_known: true, added_file_ids: [2], removed_file_ids: [] },
      session: {
        id: 7,
        course: 'Physics',
        concept_id: 1,
        mode: 'interactive',
        current_step: 1,
        hint_tier: 0,
        feynman_score: null,
        status: 'active',
        created_at: '2026-12-29T10:00:00Z',
        updated_at: '2026-12-29T10:00:00Z',
      },
      turns: [
        {
          id: 101,
          session_id: 7,
          step: 1,
          role: 'assistant',
          kind: 'teach',
          content: '速度是矢量，方向变化也意味着速度变化。',
          created_at: '2026-12-29T10:00:00Z',
          meta: {
            collapsible: true,
            citations: [sampleRef],
            context_manifest: sampleManifest,
            solution_id: 55,
          },
        },
      ],
      live: {
        attempt: 0,
        practice_only: false,
        phase: 'check',
        depth: 'standard',
        sections: ['直觉理解'],
        skipped: [],
        sources: [sampleRef],
        check: {
          check_id: 'chk-1',
          stem: '匀速圆周运动合外力是否为零？',
          options: 'A. 是\nB. 否',
          cite: '(大学物理.pdf p.45)',
          page_id: 45,
          kind: 'bank',
          source: sampleRef,
        },
        retest: null,
        can_generate: true,
        can_reveal: true,
        bank_size: 2,
        ...overrides.live,
      },
      step_name: 'check',
      pages: [45],
      truncated: false,
      practice_unlocked: true,
      ...overrides.state,
    };

    return renderToStaticMarkup(
      <TeacherContext.Provider
        value={{
          configured: Boolean(overrides.settings),
          ready: Boolean(overrides.settings),
          destination: 'https://reasoning.example',
          status: '已配置',
          prompt: null,
          request: () => true,
          open: () => {},
          dismiss: () => {},
        }}
      >
        <LiveClassroom
          tutor={state}
          progression={state.progression}
          scopeId={state.scope_id}
          pages={[]}
          mode="free"
          settings={overrides.settings ?? configuredTeacherSettings}
          lang="zh"
          draft={createStore('')}
          onResult={() => {}}
          onOpenPage={() => {}}
          onNextTopic={() => {}}
          onSettings={() => {}}
        />
      </TeacherContext.Provider>,
    );
  }

  it('renders collapsible turn, versioned citations, manifest strip, image save button, selection hooks, and route pill', () => {
    const html = renderStudio();
    expect(html).toContain('nw-studio-thread');
    expect(html).toContain('data-testid="turn-fold-101"');
    expect(html).toContain('折叠为摘要');
    expect(html).toContain('data-little-source="tutor"');
    expect(html).toContain('data-turn-id="101"');
    expect(html).toContain('data-testid="versioned-cite-pill"');
    expect(html).toContain('data-testid="context-manifest-strip"');
    expect(html).toContain('data-testid="save-image-card-55"');
    expect(html).toContain('data-testid="composer-route-pill"');
    expect(html).toContain('data-testid="composer-image-attach"');
    expect(html).toContain('data-testid="source-changes-notice"');
    expect(html).toContain('data-testid="dynamic-today-date"');
    expect(html).not.toContain('教材板书');
    expect(html).not.toContain('分步做题台');
    expect(html).not.toContain('速览全卡');
  });

  it('renders only math in student text and keeps markup, escaped dollars and code literal', () => {
    const content = '**文字** <img src=x> $x^2$ $$y^3$$ \\(a+b\\) \\[c+d\\] \\$5 `$code$`';
    const html = renderStudio({ state: { turns: [{
      id: 102, session_id: 7, step: 1, role: 'user', kind: 'student_reply', content,
      created_at: '2026-12-29T10:00:00Z', meta: { followup: true },
    }] } });
    const student = html.split('data-role="student"')[1].split('</article>')[0];
    expect(student).toContain('**文字** &lt;img src=x&gt;');
    expect(student).toContain('\\$5 `$code$`');
    expect(student).not.toContain('<img');
    for (const tex of ['x^2', 'y^3', 'a+b', 'c+d']) {
      expect(student).toContain(`aria-label="${tex}"`);
    }
  });

  it('renders inline closed-book retest card and trusts strictly verified_mastery', () => {
    expect(isVerifiedMasteryResult({
      concept_id: 1, title: 'T', chapter: 'C', kind: 'holdout', cite: '', grade: { score: 100, passed: true, feedback: [], lines: [] },
      first_step_matched: true, outcome: 'assisted', verified_mastery: false,
    })).toBe(false);
    expect(isVerifiedMasteryResult({
      concept_id: 1, title: 'T', chapter: 'C', kind: 'holdout', cite: '', grade: { score: 100, passed: true, feedback: [], lines: [] },
      first_step_matched: true, outcome: 'passed', verified_mastery: true,
    })).toBe(true);

    const html = renderStudio({
      live: {
        retest: {
          token: 'ret-1',
          stem: '弯曲轨道上质点的合力方向如何？',
          options: '',
          kind: 'holdout',
          assisted: true,
          attempt: 1,
        },
      },
    });
    expect(html).toContain('data-testid="verification-stage"');
    expect(html).toContain('已用辅助 · 不计独立掌握');
  });

  it('shows completion state instead of next-lesson button when progression is complete (#26)', () => {
    const html = renderStudio({
      live: { phase: 'complete' },
      progression: { order: [1, 3, 2], order_revision: 'r1', next_concept_id: null, complete: true },
    });
    expect(html).toContain('data-testid="outline-sequence-complete"');
    expect(html).not.toContain('data-testid="live-next-topic"');
  });

  it('exposes built-in slash command templates and filters cleanly (#66)', () => {
    const templates = getSlashTemplates('zh');
    expect(templates.map((t) => t.command)).toContain('/反驳我');
    expect(templates.map((t) => t.command)).toContain('/第一性原理');
    expect(templates.map((t) => t.command)).toContain('/只举反例');
    expect(templates.map((t) => t.command)).toContain('/总结本节');
    expect(filterSlashTemplates('/反驳', templates).map((t) => t.command)).toEqual(['/反驳我']);
  });

  it('normalizes naive SQLite UTC timestamps to UTC before formatting in local time', () => {
    const naive = parseTurnTimestamp('2026-12-29 05:24:00');
    const explicit = parseTurnTimestamp('2026-12-29T05:24:00Z');
    expect(naive?.getTime()).toBe(explicit?.getTime());
    expect(formatTurnTimestamp('2026-12-29 05:24:00', 'zh', explicit!)).toBe(
      formatTurnTimestamp('2026-12-29T05:24:00Z', 'zh', explicit!),
    );
  });

  it('displays actual vision route when initialMedia is attached and audio brief button on completion (#14, #46, #100)', () => {
    const html = renderToStaticMarkup(
      <TeacherContext.Provider
        value={{
          configured: true,
          ready: true,
          destination: 'https://reasoning.example',
          status: '已配置',
          prompt: null,
          request: () => true,
          open: () => {},
          dismiss: () => {},
        }}
      >
        <LiveClassroom
          tutor={{
            scope_id: 'scope-phys',
            conversation_id: 'conv-phys',
            context_manifest: sampleManifest,
            progression: { order: [1, 3, 2], order_revision: 'r1', next_concept_id: 3, complete: false },
            source_changes: { baseline_known: false, added_file_ids: [], removed_file_ids: [] },
            session: {
              id: 7,
              course: 'Physics',
              concept_id: 1,
              mode: 'interactive',
              current_step: 1,
              hint_tier: 0,
              feynman_score: null,
              status: 'completed',
              created_at: '',
              updated_at: '',
            },
            turns: [],
            live: {
              attempt: 0,
              practice_only: false,
              phase: 'complete',
              depth: 'standard',
              sections: ['直觉理解'],
              skipped: [],
              sources: [sampleRef],
              check: { check_id: 'chk-1', stem: '', options: '', cite: '', page_id: 45, kind: 'bank' },
              retest: null,
              can_generate: true,
              can_reveal: true,
              bank_size: 1,
            },
            step_name: 'complete',
            pages: [45],
            truncated: false,
            practice_unlocked: true,
          }}
          scopeId="scope-phys"
          pages={[]}
          mode="free"
          settings={configuredTeacherSettings}
          lang="zh"
          draft={createStore('')}
          onResult={() => {}}
          onOpenPage={() => {}}
          onOpenAudioBrief={() => {}}
          onSettings={() => {}}
        />
      </TeacherContext.Provider>,
    );
    expect(html).toContain('data-testid="live-audio-brief"');
    expect(html).toContain('听本课音频简报');
    // When baseline_known=false, never infer source additions/removals
    expect(html).not.toContain('data-testid="source-changes-notice"');
    expect(html).toContain('actual-reasoning-model');
    expect(html).toContain('https://reasoning.example');
  });
});
