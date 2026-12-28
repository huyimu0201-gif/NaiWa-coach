import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { EffectiveRoutes } from '../../components/SettingsDrawer';
import { DynamicIsland } from '../../components/DynamicIsland';
import { WorkspaceProvider } from '../workspaceStore';

it('shows the four effective task routes without exposing backend status tokens', () => {
  const html = renderToStaticMarkup(<EffectiveRoutes zh summary={{
    ai_routing: {
      teaching: { provider: 'Codex', mode: '本机工具', status: 'untested' },
      vision: { provider: '本地离线引擎', mode: '完全离线', status: 'disabled' },
      organizing: { provider: 'OpenAI', mode: '在线服务', status: 'missing_api_key' },
      grading: { provider: '本地离线引擎', mode: '完全离线', status: 'offline' },
    },
    local_data_directory: { path: 'private-folder', purpose: '资料' },
  }} />);
  for (const label of ['实际生效', '教学', '识图', '整理', '评分', 'Codex · 本机工具 · 待测试', '已关闭', '请填写密钥', '无需联网']) {
    expect(html).toContain(label);
  }
  expect(html).not.toMatch(/missing_api_key|untested|private-folder/);
  expect(renderToStaticMarkup(<EffectiveRoutes zh summary={null} />)).toContain('暂时无法读取');
});

it('keeps signed-in AI distinct from available offline materials', () => {
  const noop = () => {};
  const html = renderToStaticMarkup(<WorkspaceProvider>
    <DynamicIsland lang="zh" locked={false} model="AI 老师 · 已登录，待测试" modelReady={false}
      hasCourse due={13} remediation={2} controller={{} as ReturnType<typeof import('../useJobController').useJobController>}
      onExam={noop} onReview={noop} onModel={noop} open toggle={noop} />
  </WorkspaceProvider>);
  expect(html).toContain('离线讲义可用');
  expect(html).toContain('AI 已登录，待测试');
  expect(html).not.toMatch(/AI 已就绪|本地离线模式/);
});
