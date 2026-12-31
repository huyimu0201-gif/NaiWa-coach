import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { swipeOffset, swipeRating } from '../../components/PocketCards';
import { StudyProgressTrack } from '../../components/StudyProgressTrack';
import { PracticeChoices } from '../../components/PracticeControls';

test('Pocket follows the pointer up to the swipe threshold, then resists evenly in both directions', () => {
  for (const sign of [-1, 1]) {
    for (const distance of [0, 6, 32, 71, 72]) {
      expect(swipeOffset(sign * distance)).toBe(sign * distance);
    }
    expect(swipeRating(sign * 71, 0, 300)).toBeUndefined();
    expect(swipeRating(sign * 72, 0, 300)).toBe(sign === 1 ? 4 : 1);
    const extra = Math.abs(swipeOffset(sign * 100));
    expect(extra).toBeGreaterThan(72);
    expect(extra).toBeLessThan(100);
    expect(Math.abs(swipeOffset(sign * 10_000))).toBeLessThan(100);
    expect(swipeRating(sign * 100, 90, 300)).toBeUndefined();
  }
});

test('progress exposes exact counts even for large decks and stays bounded on a queue refresh', () => {
  const render = (value: number, max: number) =>
    renderToStaticMarkup(<StudyProgressTrack label="Completed" value={value} max={max} />);
  const track = render(1, 2200);
  expect(track).toContain('role="progressbar"');
  expect(track).toContain('aria-label="Completed"');
  expect(track).toContain('aria-valuenow="1"');
  expect(track).toContain('aria-valuemax="2200"');
  expect(render(5, 3)).toContain('aria-valuenow="3"');
  expect(render(0, 0)).toContain('aria-valuemax="1"');
});

test('a pending grade keeps the selected answer visible and prevents another edit', () => {
  const html = renderToStaticMarkup(<PracticeChoices options={'A. 12\nB. 16'} answer="B"
    interactive disabled lang="zh" onChange={() => {}} />);
  expect(html.match(/<button[^>]*disabled/g)).toHaveLength(2);
  expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
  expect(html).toContain('16');
});
