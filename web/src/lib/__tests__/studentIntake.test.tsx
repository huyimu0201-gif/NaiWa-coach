import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MaterialPicker } from '../../components/MaterialPicker';
import { MaterialIntake } from '../../components/preferences/MaterialIntake';
import { indexOptions } from '../../components/preferences/modelPrivacy';
import { StudentStart } from '../../components/StudentStart';
import { StudyGoals, localExamDate } from '../../components/StudyGoals';
import { selectMaterialFiles, stageMaterials, suggestedCourseName } from '../materialSelection';

const noop = () => {};
const sample = (name: string) => new File(['content'], name);

it('keeps cold start to local materials and one offline sample, with no setup questions', () => {
  for (const lang of ['zh', 'en'] as const) {
    const html = renderToStaticMarkup(<StudentStart theme="crystal" lang={lang} loadingDemo={false}
      hasAtlasDemo={false} onStartDemo={noop} onStartSentinel={noop} onOpenImport={noop}
      onReplayOnboarding={noop} onLibrary={noop} />);
    expect(html).toContain('data-testid="welcome-dropzone"');
    expect(html).toContain('<h1>NaiWa <span>Coach</span></h1>');
    const copy = html.replace(/<[^>]*>/g, '');
    expect(copy).toContain(lang === 'zh' ? '你的专属学习私教' : 'Your personal study tutor');
    expect(copy.indexOf('NaiWa Coach')).toBeLessThan(copy.indexOf(lang === 'zh' ? '选择文件' : 'Choose files'));
    expect(html).toContain('data-testid="welcome-demo-btn"');
    expect(html).toContain('data-testid="welcome-pick-folder"');
    expect(html).toContain(lang === 'zh' ? '资料保存在本机' : 'Materials stay on this computer');
    expect(html.replace(/<[^>]*>/g, '')).not.toMatch(/JSON|stdio|MCP|Ollama|CLI|127\.0\.0\.1|exam date|考试日期|模型配置/i);
    expect(html).not.toContain('style=');
  }
});

it('offers multi-select and folders in every drop target', () => {
  for (const variant of ['welcome', 'library', 'append', 'drawer'] as const) {
    const html = renderToStaticMarkup(<MaterialPicker variant={variant} onSelect={noop}
      lang="zh" appendTo={variant === 'append' ? '课程甲' : undefined} />);
    expect(html).toContain('multiple=""');
    expect(html).toContain('.pdf,.ppt,.pptx,.doc,.docx');
    expect(html).toContain('选择文件夹');
    expect(html).toContain('选择文件');
    if (variant === 'append') expect(html).toContain('追加到「课程甲」');
  }
});

it('suggests a fresh name, never appending to a coincidentally named course', () => {
  expect(suggestedCourseName({ files: [sample('线性代数.PDF')] }, ['线性代数', '线性代数 (2)'], 'zh')).toBe('线性代数 (3)');
  expect(suggestedCourseName({ folder: 'D:/课件/物理/' }, [], 'zh')).toBe('物理');
  expect(suggestedCourseName({ folder: 'C:\\Notes\\Math', appendTo: 'Bio' }, ['Bio'], 'en')).toBe('Bio');
  const name = 'A'.repeat(120);
  expect(suggestedCourseName({ files: [sample(name + '.docx')] }, [name], 'en')).toBe('A'.repeat(116) + ' (2)');
});

it('keeps supported, distinct selections and enforces the batch limits across picker calls', () => {
  const files = [sample('A.pdf'), sample('A.pdf'), sample('B.PPTX'), sample('C.docx')];
  const picked = selectMaterialFiles([...files, sample('a.exe'), sample('.private.txt'), sample('~$D.docx')], 'en');
  expect(picked.files).toEqual(files);
  expect(picked.skipped).toBe(3);
  expect(() => selectMaterialFiles(files, 'en', Array(253).fill(files[0]))).toThrow('256');
  expect(() => selectMaterialFiles([{ name: 'large.pdf', size: 50 * 1024 ** 2 + 1 } as File], 'zh')).toThrow('50 MB');
  expect(() => selectMaterialFiles([new File([], 'empty.md')], 'zh')).toThrow('为空');
  expect(() => selectMaterialFiles([sample('a.zip')], 'en')).toThrow('No readable materials');
});

it('waits for each local copy and reuses the returned directory, with no partial ingest on error', async () => {
  const before = globalThis.fetch;
  const files = [sample('试卷 A + B.pdf'), sample('试卷 A + B.pdf')];
  const requests: { path: string; params: URLSearchParams; body: unknown; type: string | null }[] = [];
  const progress: number[] = [];
  try {
    globalThis.fetch = (async (input: string, init: RequestInit) => {
      const url = new URL(input, 'https://test.invalid');
      requests.push({ path: url.pathname, params: url.searchParams, body: init.body, type: new Headers(init.headers).get('content-type') });
      return Response.json({ path: 'naiwa-files:abc', batch: 'abc', name: 'test' });
    }) as typeof fetch;
    expect(await stageMaterials(files, 'zh', n => progress.push(n))).toBe('naiwa-files:abc');
    expect(requests.map(r => r.path)).toEqual(['/api/materials', '/api/materials']);
    expect(requests.map(r => r.params.get('batch'))).toEqual([null, 'abc']);
    expect(requests[0].params.get('name')).toBe(files[0].name);
    expect(requests[0].type).toBe('application/octet-stream');
    expect(requests[1].body).toBe(files[1]);
    expect(progress).toEqual([1, 2]);
    globalThis.fetch = (async () => new Response('', { status: 500 })) as typeof fetch;
    await expect(stageMaterials(files, 'en', noop)).rejects.toThrow('Could not save');
  } finally {
    globalThis.fetch = before;
  }
});

it('defaults to local organization, shows no upfront plan, and locks an explicit append to its own course', () => {
  const props = { lang: 'zh' as const, active: true, course: 'A', courseNames: ['A', 'B'], busy: false, onClose: noop,
    onRun: async () => null, onImported: async () => {}, runTask: async () => {}, onReady: noop, notify: noop };
  for (const appendTo of [undefined, 'B']) {
    const html = renderToStaticMarkup(<MaterialIntake {...props} selection={{ appendTo, files: [sample('A.PDF')] }} />);
    expect(html).toContain('data-testid="picked-materials"');
    expect(html).toContain('在本机整理');
    expect(html).not.toContain('import-exam-date');
    expect(html).not.toContain('import-daily-hours');
    expect(html.indexOf('导入目标')).toBeGreaterThan(-1);
    expect(html.indexOf('导入目标')).toBeLessThan(html.indexOf('data-testid="drawer-dropzone"'));
    expect(html).toContain(appendTo ? '追加资料' : '新建课程并导入');
    if (appendTo) {
      expect(html).toContain('追加到「B」');
      expect(html).not.toContain('data-testid="import-name"');
      expect(html).not.toContain('data-testid="ingest-index-ai"');
      expect(html).toContain('仅在本机整理新增资料');
    } else {
      expect(html).toContain('data-testid="ingest-index-ai"');
      expect(html).toContain('value="A (2)"');
    }
  }
  const mixed = renderToStaticMarkup(<MaterialIntake {...props} selection={{ folder: 'C:/notes', files: [sample('A.pdf')] }} />);
  expect(mixed).toContain('data-testid="picked-materials"');
  expect(mixed).toContain('data-testid="import-folder-0"');
  expect(mixed).not.toContain('仅导入题库目录');
  expect(mixed).not.toContain('data-testid="semester-preview"');
  for (const task of ['ingest', 'sync', 'index', 'paper_split'] as const) {
    expect(indexOptions(task, 'auto', false)).toEqual({ index_mode: 'auto', recognize_scans: false, offline: true });
  }
});

it('keeps the post-import exam date and all goal choices skippable and based on the local calendar', () => {
  expect(localExamDate(1, new Date(2026, 11, 31, 23, 58))).toBe('2027-01-01');
  expect(localExamDate(3, new Date(2028, 1, 26, 0, 2))).toBe('2028-02-29');
  const html = renderToStaticMarkup(<StudyGoals course="课一" lang="zh" onStart={noop} />);
  for (const label of ['明天', '3 天内', '一周内', '自定义', '抓重点及格', '系统高分', '直接刷题', '跳过，直接开看']) {
    expect(html).toContain(label);
  }
  expect(html).not.toContain('aria-pressed="true"');
  expect(html).not.toContain('required');
});
