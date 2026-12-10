import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * 班级结课。
 *
 * 课程与班级都不是独立表，而是由学生名单聚合出来的
 * （students.course_id / course_name / class_name），这里负责两件事：
 * 1. 维护 teacher_courses 里「某个班级」的结课状态（手动结课 / 6 个月自动结课）；
 * 2. 结课时把该班级学生标记为 students.course_left = true，
 *    这些学生不再收到、也看不到该课程后续的作业信息；
 *    教师可单独把某个学生加回课程（course_left 置回 false）。
 *
 * 学生端只看 students.course_left，不读 teacher_courses（RLS 只给教师本人开权限），
 * 因此导入新学生时要按已结课的班级同步这个标记，见 `closedClassKeys`。
 */

/** 自动结课周期：班级首次导入学生起 6 个月 */
export const AUTO_CLOSE_MONTHS = 6;

/** 课程稳定标识：学习通 courseId 优先，手填课程用 name:<课程名> */
export function courseKeyOf(courseId?: string | null, courseName?: string | null): string {
  const id = (courseId ?? '').trim();
  if (id) return id;
  const name = (courseName ?? '').trim();
  return name ? `name:${name}` : '';
}

/** 自动结课时间：班级首次出现时间 + 6 个月 */
export function autoCloseAt(firstSeenAt: string | Date): Date {
  const start = firstSeenAt instanceof Date ? firstSeenAt : new Date(firstSeenAt);
  const at = new Date(start.getTime());
  at.setMonth(at.getMonth() + AUTO_CLOSE_MONTHS);
  return at;
}

/** 班级结课状态 */
export interface ClassState {
  courseKey: string;
  courseName: string;
  /** 班级名；空串表示这门课里「未分班」的学生 */
  className: string;
  /** 班级首次出现时间，自动结课从这里起算 */
  firstSeenAt: string;
  /** 结课时间：非空即已结课 */
  closedAt: string | null;
  /** 是否到期自动结课 */
  autoClosed: boolean;
  /** 6 个月自动结课时间 */
  autoCloseAt: string;
  studentCount: number;
  activeStudentCount: number;
}

/** 课程（含其下各班结课状态） */
export interface CourseState {
  courseKey: string;
  courseName: string;
  studentCount: number;
  activeStudentCount: number;
  /** 所有班级都已结课 */
  closed: boolean;
  closedClassCount: number;
  classCount: number;
  classes: ClassState[];
}

interface RosterRow {
  course_id: string | null;
  course_name: string | null;
  class_name: string | null;
  created_at: string;
  course_left: boolean | null;
}

interface ClassBucket {
  courseKey: string;
  courseName: string;
  className: string;
  firstSeenAt: string;
  studentCount: number;
  activeStudentCount: number;
}

/** 课程 + 班级的联合标识（用不可见字符分隔，避免与课程名里的字符冲突） */
export function classMatchKey(courseKey: string, className: string): string {
  return `${courseKey}\u0000${className}`;
}

/**
 * 读取课程 / 班级结课状态，并顺带完成「6 个月自动结课」。
 *
 * 自动结课是懒执行的：每次读课程列表时检查一遍，
 * 班级首次出现（首个学生导入）已满 6 个月、且还没结课的，直接标记为自动结课，
 * 同时把这个班的学生置为 course_left = true。不需要定时任务。
 */
export async function loadCourseStates(
  supabase: SupabaseClient,
  teacherId: string,
): Promise<{ courses: CourseState[]; roster: RosterRow[] }> {
  const { data: rosterData, error: rosterError } = await supabase
    .from('students')
    .select('course_id, course_name, class_name, created_at, course_left')
    .eq('teacher_id', teacherId);
  if (rosterError) throw rosterError;

  const roster = (rosterData ?? []) as RosterRow[];

  // 按「课程 + 班级」聚合人数与首次出现时间
  const buckets = new Map<string, ClassBucket>();
  for (const row of roster) {
    const courseKey = courseKeyOf(row.course_id, row.course_name) || 'name:';
    const className = (row.class_name ?? '').trim();
    const key = classMatchKey(courseKey, className);
    const current = buckets.get(key) ?? {
      courseKey,
      courseName: (row.course_name ?? '').trim() || '未指定课程',
      className,
      firstSeenAt: row.created_at,
      studentCount: 0,
      activeStudentCount: 0,
    };
    current.studentCount += 1;
    if (row.course_left !== true) current.activeStudentCount += 1;
    if (row.created_at && row.created_at < current.firstSeenAt) current.firstSeenAt = row.created_at;
    buckets.set(key, current);
  }

  const { data: stateRows, error: stateError } = await supabase
    .from('teacher_courses')
    .select('course_key, class_name, course_name, first_seen_at, closed_at, auto_closed')
    .eq('teacher_id', teacherId);
  if (stateError) throw stateError;

  const stateMap = new Map<
    string,
    {
      courseName: string | null;
      firstSeenAt: string;
      closedAt: string | null;
      autoClosed: boolean;
    }
  >();
  for (const row of stateRows ?? []) {
    stateMap.set(classMatchKey(row.course_key as string, (row.class_name as string) ?? ''), {
      courseName: (row.course_name as string | null) ?? null,
      firstSeenAt: row.first_seen_at as string,
      closedAt: (row.closed_at as string | null) ?? null,
      autoClosed: row.auto_closed === true,
    });
  }

  const now = Date.now();
  const classesByCourse = new Map<string, CourseState>();

  for (const bucket of buckets.values()) {
    const key = classMatchKey(bucket.courseKey, bucket.className);
    const record = stateMap.get(key);
    const firstSeenAt = record?.firstSeenAt ?? bucket.firstSeenAt;
    const dueAt = autoCloseAt(firstSeenAt);
    let closedAt = record?.closedAt ?? null;
    let autoClosed = record?.autoClosed ?? false;

    // 到期且还没结课：自动结课（写状态 + 把这个班的学生置为已退出）
    if (!closedAt && dueAt.getTime() <= now) {
      const closedIso = new Date(now).toISOString();
      const { error: closeError } = await supabase.from('teacher_courses').upsert(
        {
          teacher_id: teacherId,
          course_key: bucket.courseKey,
          course_name: bucket.courseName,
          class_name: bucket.className,
          first_seen_at: firstSeenAt,
          closed_at: closedIso,
          auto_closed: true,
        },
        { onConflict: 'teacher_id,course_key,class_name' },
      );
      if (!closeError) {
        closedAt = closedIso;
        autoClosed = true;
        await markRosterLeft(supabase, teacherId, bucket.courseKey, bucket.className, true);
      }
    } else if (!record) {
      // 还没有状态记录：先登记首次出现时间，后续据此计算自动结课
      await supabase.from('teacher_courses').upsert(
        {
          teacher_id: teacherId,
          course_key: bucket.courseKey,
          course_name: bucket.courseName,
          class_name: bucket.className,
          first_seen_at: firstSeenAt,
          closed_at: null,
          auto_closed: false,
        },
        { onConflict: 'teacher_id,course_key,class_name' },
      );
    }

    const classState: ClassState = {
      courseKey: bucket.courseKey,
      courseName: bucket.courseName,
      className: bucket.className,
      firstSeenAt,
      closedAt,
      autoClosed,
      autoCloseAt: dueAt.toISOString(),
      studentCount: bucket.studentCount,
      activeStudentCount: bucket.activeStudentCount,
    };

    const course = classesByCourse.get(bucket.courseKey) ?? {
      courseKey: bucket.courseKey,
      courseName: bucket.courseName,
      studentCount: 0,
      activeStudentCount: 0,
      closed: true,
      closedClassCount: 0,
      classCount: 0,
      classes: [],
    };
    course.studentCount += bucket.studentCount;
    course.activeStudentCount += bucket.activeStudentCount;
    course.classCount += 1;
    if (closedAt) course.closedClassCount += 1;
    else course.closed = false;
    course.classes.push(classState);
    classesByCourse.set(bucket.courseKey, course);
  }

  const courses = Array.from(classesByCourse.values()).map((course) => ({
    ...course,
    closed: course.classCount > 0 && course.closedClassCount === course.classCount,
    classes: [...course.classes].sort((left, right) =>
      (left.className || '未分班').localeCompare(right.className || '未分班', 'zh'),
    ),
  }));

  return { courses, roster };
}

/** 已结课班级的标识集合（`classMatchKey`），供导入学生时同步退出标记 */
export function closedClassKeys(courses: CourseState[]): Set<string> {
  const keys = new Set<string>();
  for (const course of courses) {
    for (const clazz of course.classes) {
      if (clazz.closedAt) keys.add(classMatchKey(clazz.courseKey, clazz.className));
    }
  }
  return keys;
}

/**
 * 把某个班级的名单批量置为「已随班级结课退出 / 已加回课程」。
 *
 * 先按教师取回名单，再用 id 批量更新：避免在 PostgREST 上拼 `class_name` 空值的
 * or 过滤（班级名常为空串，过滤条件容易失效）。
 */
export async function markRosterLeft(
  supabase: SupabaseClient,
  teacherId: string,
  courseKey: string,
  className: string,
  left: boolean,
): Promise<{ error: { message: string } | null; updated: number }> {
  const { data, error } = await supabase
    .from('students')
    .select('id, course_id, course_name, class_name')
    .eq('teacher_id', teacherId);
  if (error) return { error: { message: error.message }, updated: 0 };

  const ids = (data ?? [])
    .filter((row) => {
      const key = courseKeyOf(row.course_id as string | null, row.course_name as string | null) || 'name:';
      const rowClass = ((row.class_name as string | null) ?? '').trim();
      return key === courseKey && rowClass === className.trim();
    })
    .map((row) => row.id as string);

  if (ids.length === 0) return { error: null, updated: 0 };

  const { error: updateError } = await supabase
    .from('students')
    .update({ course_left: left })
    .in('id', ids);
  return {
    error: updateError ? { message: updateError.message } : null,
    updated: updateError ? 0 : ids.length,
  };
}
