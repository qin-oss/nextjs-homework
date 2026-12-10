import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

import { dbError, requireTeacher } from '@/lib/api-auth';
import { classMatchKey, courseKeyOf, loadCourseStates, markRosterLeft } from '@/lib/course-close';
import { withApiLogging } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/courses — 教师「已经导入过学生的课程」及其班级结课状态
 *
 * 课程与班级都由学生名单（students.course_id / course_name / class_name）聚合而来，
 * 供「发布作业」选课、「作业列表」按课程筛选、学生名单按班级结课复用。
 * 每次读取顺带执行「班级首次导入满 6 个月自动结课」。
 */
export const GET = withApiLogging('courses', async (request) => {
  const auth = await requireTeacher(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  let courses;
  try {
    ({ courses } = await loadCourseStates(supabase, userId));
  } catch (error) {
    return dbError('读取课程列表', error as { message: string });
  }

  const payload = courses
    .map((course) => ({
      courseId: course.courseKey,
      courseName: course.courseName,
      studentCount: course.studentCount,
      activeStudentCount: course.activeStudentCount,
      classCount: course.classCount,
      closedClassCount: course.closedClassCount,
      closed: course.closed,
      classes: course.classes.map((clazz) => ({
        className: clazz.className,
        studentCount: clazz.studentCount,
        activeStudentCount: clazz.activeStudentCount,
        closed: Boolean(clazz.closedAt),
        closedAt: clazz.closedAt,
        autoClosed: clazz.autoClosed,
        autoCloseAt: clazz.autoCloseAt,
        firstSeenAt: clazz.firstSeenAt,
      })),
    }))
    .sort((left, right) => {
      if (!left.courseId) return 1;
      if (!right.courseId) return -1;
      return left.courseName.localeCompare(right.courseName, 'zh');
    });

  return NextResponse.json({ courses: payload });
});

/** 找到某个课程 / 班级的在册学生 id（结课、加回课程都按学生 id 精确更新） */
async function rosterIds(
  supabase: SupabaseClient,
  teacherId: string,
  courseKey: string,
  className: string,
): Promise<string[]> {
  const { data, error } = await supabase
    .from('students')
    .select('id, course_id, course_name, class_name')
    .eq('teacher_id', teacherId);
  if (error) throw error;
  return (data ?? [])
    .filter((row) => {
      const key = courseKeyOf(row.course_id as string | null, row.course_name as string | null) || 'name:';
      return key === courseKey && ((row.class_name as string | null) ?? '').trim() === className;
    })
    .map((row) => row.id as string);
}

/**
 * POST /api/courses — 班级结课 / 重新开放
 *
 * body: { courseKey: string, className?: string, action: 'close' | 'reopen' }
 * - close：该班级标记为已结课（auto_closed=false），班内学生 course_left=true，
 *          这些学生不再收到、也看不到该课程后续发布的作业；
 * - reopen：撤销该班级结课，班内学生重新回到课程内。
 *
 * 结课粒度是「班级」：同一门课的其它班级不受影响。
 */
export const POST = withApiLogging('courses_close', async (request) => {
  const auth = await requireTeacher(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  let body: { courseKey?: unknown; className?: unknown; action?: unknown };
  try {
    body = (await request.json()) as { courseKey?: unknown; className?: unknown; action?: unknown };
  } catch {
    return NextResponse.json({ error: '请求体格式不正确' }, { status: 400 });
  }

  const courseKey = typeof body.courseKey === 'string' ? body.courseKey.trim() : '';
  const className = typeof body.className === 'string' ? body.className.trim() : '';
  const action = body.action === 'reopen' ? 'reopen' : body.action === 'close' ? 'close' : '';
  if (!courseKey) return NextResponse.json({ error: '缺少课程标识' }, { status: 400 });
  if (!action) return NextResponse.json({ error: '未知的结课操作' }, { status: 400 });
  if (action === 'close' && courseKey === 'name:') {
    return NextResponse.json({ error: '「未指定课程」分组不支持结课' }, { status: 400 });
  }

  const matchKey = classMatchKey(courseKey, className);
  const { data: stateRows, error: stateError } = await supabase
    .from('teacher_courses')
    .select('course_key, class_name, course_name, first_seen_at')
    .eq('teacher_id', userId);
  if (stateError) return dbError('读取结课状态', stateError);

  const stateRow = (stateRows ?? []).find(
    (row) =>
      classMatchKey(row.course_key as string, ((row.class_name as string | null) ?? '')) === matchKey,
  );

  let courseName = courseKey.startsWith('name:') ? courseKey.slice(5) : '';
  if (!courseName && stateRow?.course_name) courseName = stateRow.course_name as string;
  if (!courseName) {
    const { data: sample } = await supabase
      .from('students')
      .select('course_name')
      .eq('teacher_id', userId)
      .eq('course_id', courseKey)
      .limit(1)
      .maybeSingle();
    courseName = ((sample?.course_name as string | null) ?? '').trim();
  }

  const nowIso = new Date().toISOString();
  const { error: upsertError } = await supabase.from('teacher_courses').upsert(
    {
      teacher_id: userId,
      course_key: courseKey,
      course_name: courseName || null,
      class_name: className,
      // 重新开放时把首次出现时间重置为现在：6 个月自动结课重新计时。
      // 否则已经满 6 个月的班级会在下次读列表时被自动结课立刻关掉，重开等于没生效。
      first_seen_at: action === 'reopen' ? nowIso : ((stateRow?.first_seen_at as string | undefined) ?? nowIso),
      closed_at: action === 'close' ? nowIso : null,
      auto_closed: false,
    },
    { onConflict: 'teacher_id,course_key,class_name' },
  );
  if (upsertError) return dbError('更新班级结课状态', upsertError);

  const { error: rosterError, updated } = await markRosterLeft(
    supabase,
    userId,
    courseKey,
    className,
    action === 'close',
  );
  if (rosterError) return dbError('更新班级名单', rosterError);

  return NextResponse.json({
    success: true,
    courseKey,
    className,
    closed: action === 'close',
    students: updated,
  });
});

/**
 * PUT /api/courses — 把某个学生加回课程（也用于把学生从班级名单里单独加入）
 *
 * body: { studentId: string }
 * 用于「已结课班级里的某个学生仍需要交作业」的场景：只把该学生 course_left 置回 false，
 * 并刷新 joined_at —— 之前发布的作业不会对他可见，之后发布的才会下发。
 */
export const PUT = withApiLogging('courses_enroll_student', async (request) => {
  const auth = await requireTeacher(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  let body: { studentId?: unknown };
  try {
    body = (await request.json()) as { studentId?: unknown };
  } catch {
    return NextResponse.json({ error: '请求体格式不正确' }, { status: 400 });
  }
  const studentId = typeof body.studentId === 'string' ? body.studentId.trim() : '';
  if (!studentId) return NextResponse.json({ error: '缺少学生标识' }, { status: 400 });

  const nowIso = new Date().toISOString();
  const { data, error } = await supabase
    .from('students')
    .update({ course_left: false, joined_at: nowIso })
    .eq('teacher_id', userId)
    .eq('id', studentId)
    .select('id')
    .maybeSingle();
  if (error) return dbError('加回课程', error);
  if (!data) return NextResponse.json({ error: '学生不存在' }, { status: 404 });

  // 只改这个学生自己的状态：班级的结课状态不因为加回某个学生而变化
  return NextResponse.json({ success: true, studentId, joinedAt: nowIso });
});

/**
 * DELETE /api/courses?courseName=xxx — 删除一名教师某门课程下的全部学生名单
 *
 * 课程本身是由名单聚合出来的（没有独立课程表），所以「删除课程」= 清掉这门课的名单；
 * 已发布作业与该课程的历史提交保留，不受影响。courseName 为空表示「未指定课程」分组。
 */
export const DELETE = withApiLogging('courses_delete', async (request) => {
  const auth = await requireTeacher(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  const courseName = new URL(request.url).searchParams.get('courseName')?.trim() ?? '';
  let query = supabase.from('students').delete().eq('teacher_id', userId);
  query = courseName ? query.eq('course_name', courseName) : query.or('course_name.is.null,course_name.eq.');

  const { data, error } = await query.select('id');
  if (error) return dbError('删除课程名单', error);

  return NextResponse.json({ success: true, removed: data?.length ?? 0 });
});
