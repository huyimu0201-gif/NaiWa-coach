import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkspaceProvider } from '../workspaceStore';
import { LibraryView } from '../../views/LibraryView';

function backupPage(checking: boolean, error: string | null = null) {
  const noop = async () => {};
  return renderToStaticMarkup(
    <WorkspaceProvider>
      <LibraryView course="" courses={[]} lang="zh" initialTab="backups"
        health={{
          checking, healthy: !checking && !error, error_code: error, retention_days: 7,
          last_attempt_at: null, latest_daily: '2026-07-11',
          snapshots: [{
            day: '2026-07-11', snapshot_id: '2026-07-11', kind: 'daily', bytes: 1000,
            created_at: '2026-07-11T08:00:00Z',
          }],
        }}
        onHealth={noop} undoId={null} onChange={noop} onStudy={noop} onTabChange={noop}
      />
    </WorkspaceProvider>,
  );
}

test('reports a check in flight without showing an error or a verified restore choice', () => {
  const pending = backupPage(true);
  expect(pending).toContain('正在校验今日备份');
  expect(pending).not.toContain('每日备份异常');
  expect(pending).not.toContain('每日备份正常');
  expect(pending.match(/<button[^>]*data-testid="snapshot-choose"[^>]*>/)?.[0]).toContain('disabled');
  const done = backupPage(false);
  expect(done).toContain('每日备份正常');
  expect(done.match(/<button[^>]*data-testid="snapshot-choose"[^>]*>/)?.[0]).not.toContain('disabled');
  const failed = backupPage(false, 'invalid_daily');
  expect(failed).toContain('每日备份异常');
  expect(failed).toContain('重试备份');
  expect(failed).toContain('invalid_daily');
});
