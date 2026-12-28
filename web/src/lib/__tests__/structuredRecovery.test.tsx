import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { UnverifiedReply } from '../../components/ui/UnverifiedReply';
import { VisionSolverView } from '../../views/VisionSolverView';

test('unverified model output is readable as inert text and absent without a reply', () => {
  const untrusted = '原文 <script>foo()</script> ![x](https://invalid.example)';
  const markup = renderToStaticMarkup(<UnverifiedReply text={untrusted} lang="zh" expanded />);
  expect(markup).toContain('模型原文 · 未核验');
  expect(markup).toContain('&lt;script&gt;');
  expect(markup).toContain('<details open');
  expect(markup).not.toContain('<script>');
  expect(markup).not.toContain('<img');
  expect(renderToStaticMarkup(<UnverifiedReply lang="en" />)).toBe('');
});

test('the screenshot solver offers opt-in diagnosis while respecting offline settings', () => {
  const markup = renderToStaticMarkup(
    <VisionSolverView course="Lab" lang="zh" outline={null} settings={null}
      onRunAsyncJob={async () => null} onOpenPage={() => {}} onOpenSettings={() => {}} onJumpToFsrs={() => {}} />
  );
  expect(markup).toContain('检查我的手写步骤');
  expect(markup).toContain('data-testid="vision-diagnose"');
  expect(markup).toMatch(/data-testid="vision-solve-btn"[^>]*disabled/);
});
