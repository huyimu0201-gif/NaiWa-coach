import { describe, expect, test } from 'bun:test';
import { progressLabel, teacherProgress } from '../jobLifecycle';
import { readableLine, answerTurn } from '../streamStability';

describe('teacher waiting and first readable text', () => {
  const progress = (stage: string) => ({ stage, current: 0, total: 0, file: '' });

  test('separates preparation and CLI discovery from receiving actual text', () => {
    expect(progressLabel(progress('preparing'), 'zh')).toBe('正在准备资料');
    expect(progressLabel(progress('discovery'), 'zh')).toBe('正在检查本机工具');
    expect(progressLabel(progress('starting_cli'), 'zh')).toBe('正在启动本机老师');
    expect(progressLabel(progress('cli_input_seen'), 'zh')).toContain('收到问题');
    expect(progressLabel(progress('waiting_response'), 'zh')).toBe('等待老师回复');
    expect(teacherProgress({ state: 'running', progress: progress('receiving') }, false, 'en')).not.toContain('Streaming');
    expect(teacherProgress({ state: 'running', progress: progress('waiting_response') }, true, 'zh')).toBe('正在输出讲解');
    expect(teacherProgress({ state: 'cancel_requested' }, true, 'zh')).toContain('停止');
    expect(teacherProgress({ state: 'committing' }, true, 'zh')).toContain('保存');
  });

  test('queue deadline is a timeout budget, never an ETA', () => {
    const queue = { ...progress('queue'), current: 2, remaining_seconds: 41.5 };
    expect(progressLabel(queue, 'zh')).toBe('排队第 2 位 · 42 秒后超时');
    expect(progressLabel(queue, 'en')).toBe('Queue position 2 · timeout in 42s');
  });

  test('the header, dock, clipped text, and empty lines cannot count as read', () => {
    const line = { top: 80, bottom: 98, left: 100, right: 114 };
    expect(readableLine(line, 70, 400, 600)).toBe(true);
    expect(readableLine(line, 83, 400, 600)).toBe(false);
    expect(readableLine(line, 70, 95, 600)).toBe(false);
    expect(readableLine(line, 70, 400, 108)).toBe(false);
    expect(readableLine({ ...line, bottom: 80 }, 70, 400, 600)).toBe(false);
  });

  test('an unseen answer can transfer to the saved turn but never to old history or a student reply', () => {
    const turns = [
      { id: 9, role: 'assistant', content: 'prior' },
      { id: 10, role: 'user', content: 'my question' },
    ];
    expect(answerTurn(turns, 9)).toBeUndefined();
    expect(answerTurn([...turns, { id: 11, role: 'assistant', content: '   ' }], 9)).toBeUndefined();
    expect(answerTurn([...turns, { id: 11, role: 'assistant', content: 'reply' }], 9)).toBe(11);
  });
});
