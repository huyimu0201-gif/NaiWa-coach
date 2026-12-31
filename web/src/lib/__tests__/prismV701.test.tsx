import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SourceReference } from '../api';
import {
  BUILTIN_COGNITIVE_LENSES,
  filterSlashTemplates,
  formatReadableSourceParts,
  getSlashTemplates,
  groupAndDedupeCitations,
} from '../tutorStudio';
import { CitationPillGroup, VersionedCitePill } from '../../components/VersionedCitePill';
import { normalizeCheatsheetMarkdown, stripRawMarkdownMarkers } from '../../components/CheatsheetDrawer';
import { CopyButton } from '../../components/ui/CopyButton';
import { NumberFlow } from '../../components/ui/NumberFlow';
import { StreamMarkdown } from '../../components/ui/StreamMarkdown';
import type { LensMeta } from '../types';

const WEB_ROOT = resolve(import.meta.dir, '../../..');

describe('v7.0.1-prism · Composer frosted glass & placeholder focus CSS guardrails', () => {
  it('excludes .nw-composer-dock from nested backdrop-filter reset and sets heavy smoked blur', () => {
    const workspaceCss = readFileSync(resolve(WEB_ROOT, 'src/styles/workspace.css'), 'utf8');
    const themesCss = readFileSync(resolve(WEB_ROOT, 'src/styles/themes.css'), 'utf8');

    expect(workspaceCss).toContain('.nw-sheet:not(.nw-composer-dock)');
    expect(workspaceCss).toContain('.nw-sheet.nw-composer-dock');
    expect(workspaceCss).toContain('backdrop-filter: blur(28px) saturate(1.55)');
    expect(workspaceCss).toContain('.nw-composer-input:focus::placeholder');
    expect(workspaceCss).toContain('transition: opacity var(--motion-quick)');

    // All 4 Prism themes define dedicated smoked composer tint
    const composerVars = themesCss.match(/--composer-glass-bg:/g) ?? [];
    expect(composerVars.length).toBe(4);
  });
});

describe('v7.0.1-prism · Grouped & collapsible citations with always-visible page numbers', () => {
  function makeRefs(count: number): SourceReference[] {
    return Array.from({ length: count }, (_, i) => ({
      file_id: 9,
      page_id: 100 + (i % 12),
      source_revision: 'rev-1',
      span: { start: 0, end: 18 },
      verified: true,
      quote: `公安人口管理要点 ${i + 1}`,
      filename: '第6章___公安人口管理(无水印).pdf',
      num: (i % 12) + 1,
      cite: `(第6章___公安人口管理(无水印).pdf p.${(i % 12) + 1})`,
      match: 'exact',
    }));
  }

  it('deduplicates repeated citations and groups by file sorted by ascending page number', () => {
    const grouped = groupAndDedupeCitations(makeRefs(24), 'zh');
    expect(grouped.totalCount).toBe(12);
    expect(grouped.verifiedCount).toBe(12);
    expect(grouped.groups.length).toBe(1);
    expect(grouped.groups[0].docLabel).toBe('第6章___公安人口管理(无水印).pdf');
    expect(grouped.groups[0].items.map((x) => x.parts.pageNum)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('keeps page suffix shrink-0 so long filenames never truncate page numbers', () => {
    const ref = makeRefs(1)[0];
    const parts = formatReadableSourceParts(ref, 'zh');
    expect(parts.docLabel).toBe('第6章___公安人口管理(无水印).pdf');
    expect(parts.pageLabel).toBe('第 1 页');

    const pillHtml = renderToStaticMarkup(
      <VersionedCitePill course="Law" reference={ref} onVerifiedOpen={() => {}} lang="zh" />,
    );
    expect(pillHtml).toContain('shrink-0 tabular-nums font-semibold">第 1 页</span>');
  });

  it('collapses walls of 20+ citations into at most 2 preview pills + a summary toggle trigger', () => {
    const html = renderToStaticMarkup(
      <CitationPillGroup
        course="Law"
        citations={makeRefs(24)}
        label="本节原页出处"
        lang="zh"
        onVerifiedOpen={() => {}}
      />,
    );
    const pillMatches = html.match(/data-testid="versioned-cite-pill"/g) ?? [];
    expect(pillMatches.length).toBe(2);
    expect(html).toContain('data-testid="citation-group-toggle"');
    expect(html).toContain('原句出处 · 12 处已核');
  });
});

describe('v7.0.1-prism · All 10 built-in cognitive lenses in / slash command menu', () => {
  it('exposes all 10 built-in lenses alongside quick actions and custom lenses', () => {
    const customLens: LensMeta = {
      id: 'custom_unit_check',
      title: '量纲核对',
      category: '自定义',
      summary: '逐行检查物理量纲与单位换算',
      builtin: false,
      recommended_contexts: ['tutor_followup'],
      requires_compare_target: false,
    };
    const templates = getSlashTemplates('zh', [customLens]);
    const lensItems = templates.filter((t) => t.group === 'lens');
    const customItems = templates.filter((t) => t.group === 'custom');
    const quickItems = templates.filter((t) => t.group === 'quick');

    expect(BUILTIN_COGNITIVE_LENSES.length).toBe(10);
    expect(lensItems.length).toBe(10);
    expect(quickItems.length).toBeGreaterThanOrEqual(7);
    expect(customItems.map((c) => c.lensId)).toEqual(['custom_unit_check']);

    expect(filterSlashTemplates('/红蓝', templates).some((t) => t.lensId === 'devil_debate')).toBe(true);
    expect(filterSlashTemplates('/双轨', templates).some((t) => t.lensId === 'explain_twice')).toBe(true);
    expect(filterSlashTemplates('/考前尸检', templates).some((t) => t.lensId === 'premortem')).toBe(true);
    expect(filterSlashTemplates('/量纲', templates).some((t) => t.lensId === 'custom_unit_check')).toBe(true);
  });
});

describe('v7.0.1-prism · Clean cheatsheet Markdown & tactile primitives', () => {
  it('renders escaped bold markers cleanly with zero raw ** stars', () => {
    const raw = '## \\*\\*核心概念\\*\\*\n\n- \\*\\*户籍登记\\*\\* 须遵循合法合规原则';
    const normalized = normalizeCheatsheetMarkdown(raw);
    const html = renderToStaticMarkup(<StreamMarkdown content={normalized} lang="zh" />);
    expect(html).toContain('<strong>核心概念</strong>');
    expect(html).toContain('<strong>户籍登记</strong>');
    expect(html).not.toContain('**');
    expect(stripRawMarkdownMarkers('**重点考点**')).toBe('重点考点');
  });

  it('renders tabular NumberFlow and zero-jitter CopyButton cleanly', () => {
    const numHtml = renderToStaticMarkup(<NumberFlow value={87} suffix="%" />);
    expect(numHtml).toContain('tabular-nums');
    expect(numHtml).toContain('87%');

    const copyHtml = renderToStaticMarkup(<CopyButton text="E=mc^2" lang="zh" />);
    expect(copyHtml).toContain('nw-copy-btn');
    expect(copyHtml).toContain('col-start-1 row-start-1');
    expect(copyHtml).toContain('复制');
    expect(copyHtml).toContain('已复制');
  });
});
