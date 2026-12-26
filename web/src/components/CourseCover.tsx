import type { CourseInfo } from '@/lib/types';
import { getCourseCover } from '@/lib/utils';

type CoverProps = {
  course?: Pick<CourseInfo, 'name' | 'template'>;
  sprint?: boolean;
};

export function CourseCover({ course, sprint }: CoverProps) {
  return <img className="nw-cover" src={getCourseCover(course, sprint)} alt=""
    width="112" height="70" loading="lazy" decoding="async" />;
}
