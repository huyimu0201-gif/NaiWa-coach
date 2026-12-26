import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { WelcomeView } from '../../components/WelcomeView';
import { OnboardingModal } from '../../components/OnboardingModal';
import { LibraryView } from '../../views/LibraryView';
import { COVER_ASSETS, getHeroAssetForTheme, ONBOARDING_ASSETS } from '../assets';
import { useWorkspace, WorkspaceProvider } from '../workspaceStore';
import type { CourseInfo } from '../types';

const noop = () => {};
const done = async () => {};

it('keeps the themed welcome hero and shows local course and guide thumbnails', () => {
  for (const theme of ['alabaster', 'obsidian', 'crystal', 'warm'] as const) {
    const html = renderToStaticMarkup(<WelcomeView theme={theme} lang="en" hasAtlasDemo={false} loadingDemo={false}
      onStartDemo={noop} onStartSentinel={noop} onOpenImport={noop} onReplayOnboarding={noop} onLibrary={noop} />);
    for (const src of [getHeroAssetForTheme(theme), COVER_ASSETS.stem, COVER_ASSETS.mathPhys,
      COVER_ASSETS.cybersec, ONBOARDING_ASSETS[0]]) {
      expect(html).toContain('src="' + src + '"');
    }
  }
});

it('loads only the current guide illustration', () => {
  const html = renderToStaticMarkup(<OnboardingModal open lang="zh" hasAtlasDemo={false} loadingDemo={false}
    onSkip={noop} onComplete={noop} onOpenSettings={noop} onStartAtlasDemo={done}
    onClearAtlasDemo={done} onOpenImport={noop} />);
  expect(html).toContain('src="' + ONBOARDING_ASSETS[0] + '"');
  for (const src of ONBOARDING_ASSETS.slice(1)) expect(html).not.toContain(src);
});

it('uses all eight covers in Library and limits sprint artwork to the current course', () => {
  const courses: CourseInfo[] = ['Lab', 'CS101', 'History', 'Sentinel', 'Physics', 'Law', 'Biology', 'Atlas']
    .map(name => ({ name, template: 'stem_formula', mode: 'closed', exam: null, weights: '', daily_hours: 1, coach_mode: 'strict' }));
  function SprintLibrary() {
    useWorkspace().study.cram24h.set(true);
    return <LibraryView courses={courses} course="Atlas" lang="zh" health={null} undoId={null}
      onHealth={noop} onChange={done} onStudy={noop} onTabChange={noop} />;
  }
  const html = renderToStaticMarkup(<WorkspaceProvider><SprintLibrary /></WorkspaceProvider>);
  const covers = html.match(/<img [^>]*src="[^"]*cover-[^>]+>/g) ?? [];
  expect(covers).toHaveLength(courses.length);
  for (const src of Object.values(COVER_ASSETS)) expect(covers.some(tag => tag.includes(src))).toBe(true);
  expect(covers.at(-1)).toContain(COVER_ASSETS.sprint);
  for (const tag of covers) {
    expect(tag).toContain('loading="lazy"');
    expect(tag).toContain('decoding="async"');
  }
});
