import type { CourseInfo } from '@/lib/types';
import { COVER_ASSETS, EMPTY_ASSETS, HERO_ASSETS } from '@/lib/assets';
import { getCourseCover } from '@/lib/utils';

type CoverProps = {
  course?: Pick<CourseInfo, 'name' | 'template'>;
  scene?: string;
  sprint?: boolean;
};

// The wide scenes leave room for titles. A small crop should keep the tutor.
const tutorOnRight = new Set<string>([
  COVER_ASSETS.cybersec, COVER_ASSETS.mathPhys, COVER_ASSETS.medBio, COVER_ASSETS.lawEcon,
  HERO_ASSETS.dark, HERO_ASSETS.light,
]);
const alternateScenes = [EMPTY_ASSETS.search, EMPTY_ASSETS.redcardClear, EMPTY_ASSETS.desk, HERO_ASSETS.dark, HERO_ASSETS.light];

// Preserve the leading subject illustration and vary repeated scenes with
// neutral tutor artwork. Changing the selected course doesn't reshuffle covers.
export function libraryCoverSources(courses: ReadonlyArray<Pick<CourseInfo, 'name' | 'template'>>) {
  const seen = new Map<string, number>();
  let next = 0;
  return courses.map(course => {
    const src = getCourseCover(course);
    const count = seen.get(src) ?? 0;
    seen.set(src, count + 1);
    return count % (alternateScenes.length + 1) === 0 ? src : alternateScenes[next++ % alternateScenes.length];
  });
}

export function CourseCover({ course, sprint, scene }: CoverProps) {
  const src = sprint ? COVER_ASSETS.sprint : scene ?? getCourseCover(course);
  const subject = tutorOnRight.has(src) ? 'right' : scene && src.startsWith('/assets/empty-') ? 'center' : 'left';
  return <img className="nw-cover" src={src} data-subject={subject} alt=""
    width="112" height="70" loading="lazy" decoding="async" />;
}
