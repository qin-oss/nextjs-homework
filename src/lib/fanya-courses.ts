import { callChaoxingBiz } from '@/lib/auth';

/** 学习通「我教的课程」接口（原样使用技能文档给出的 URL） */
export const TEACHING_COURSES_URL =
  'https://mooc1-api.chaoxing.com/mooc-ans/courseapi/myTeachingCourses';

/** 课程下拉选项的最小结构 */
export interface TeachingCourse {
  courseId: number | string;
  courseName?: string;
  isFiled?: number;
}

/**
 * 读取当前教师在学习通里的授课课程。
 * 过滤归档课程；失败时抛出可读错误，由调用方决定提示方式。
 */
export async function fetchTeachingCourses(): Promise<TeachingCourse[]> {
  const data = await callChaoxingBiz<{ status: boolean; msg?: string; data?: TeachingCourse[] }>(
    TEACHING_COURSES_URL,
  );
  if (data.status !== true || !Array.isArray(data.data)) {
    throw new Error(data.msg || '未读取到你在学习通的授课课程');
  }
  return data.data.filter((item) => item.isFiled !== 1);
}
