import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { LegalNotice, type LegalReport } from '../../components/LegalFreshness';

const item = {
  title: '示例法', article: '第47条', year: '2018', page_id: 1,
  status: 'updated', checked_at: 1750000000, effective_date: '2024-03-01',
  original_text: '纸本记录', latest_text: '电子记录',
  source_url: 'https://flk.npc.gov.cn/detail?id=abc',
} satisfies LegalReport['items'][number];

function view(row: LegalReport['items'][number], old = false) {
  const report: LegalReport = {
    items: [row], total: 1, offset: 0, old_syllabus: old, legal_update: null,
  };
  const noop = () => {};
  return renderToStaticMarkup(<LegalNotice report={report} lang="zh" busy=""
    paginate={noop} verify={noop} switchSyllabus={noop} />);
}

it('previews the selected metadata and privacy boundary before verification', () => {
  const html = view({ title: '示例法', article: '第1条', year: '2018', status: 'unchecked', page_id: 1 });
  expect(html).toContain('联网核查 《示例法》 第1条 (2018)');
  expect(html).toContain('课件和笔记不会上传');
  expect(html).not.toContain('课件法条可能已更新');
  expect(html).not.toContain('href=');
});

it('compares the cited and effective texts, links the registry and marks the selected syllabus', () => {
  const html = view(item, true);
  for (const text of ['课件法条可能已更新', '课件原条文', '最新现行条文', '纸本记录', '电子记录',
    '2024-03-01', '按课件旧版考纲', item.source_url, 'checked=""', 'noopener noreferrer']) {
    expect(html).toContain(text);
  }
});

it('does not invent a replacement after repeal or link to an untrusted source', () => {
  const html = view({ ...item, source_url: 'https://flk.npc.gov.cn.evil.invalid/detail?id=1', status: 'repealed' });
  expect(html).toContain('已废止，无现行正文');
  expect(html).not.toContain('电子记录');
  expect(html).not.toContain('href=');
});

it('distinguishes current edition metadata from a verified article and flags stale cache', () => {
  const html = view({ ...item, title: 'GB/T 22239', article: '', status: 'current',
    latest_text: '', stale: true, source_url: 'https://openstd.samr.gov.cn/bzgk/std/newGbInfo?hcno=ABC' });
  expect(html).toContain('仅核验版本，未核对条文正文');
  expect(html).toContain('核查已超过 24 小时');
  expect(html).not.toContain('最新现行条文');
  expect(html).toContain('https://openstd.samr.gov.cn/bzgk/std/newGbInfo?hcno=ABC');
});
