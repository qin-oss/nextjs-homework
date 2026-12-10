import { NextResponse } from 'next/server';

import { dbError, requireTeacher } from '@/lib/api-auth';
import { withApiLogging } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface StudentInput {
  student_no?: unknown;
  student_name?: unknown;
  source?: unknown;
  class_name?: unknown;
  course_id?: unknown;
  course_name?: unknown;
}

function normalizeItems(raw: unknown): Array<{
  student_no: string;
  student_name: string;
  source: string;
  class_name: string | null;
  course_id: string;
  course_name: string | null;
}> | null {
  if (!Array.isArray(raw)) return null;
  const cleaned = raw
    .map((item) => {
      const row = (item ?? {}) as StudentInput;
      const studentNo = typeof row.student_no === 'string' ? row.student_no.trim() : '';
      const studentName = typeof row.student_name === 'string' ? row.student_name.trim() : '';
      if (!studentNo || !studentName) return null;
      const source = row.source === 'class' ? 'class' : 'manual';
      return {
        student_no: studentNo.slice(0, 32),
        student_name: studentName.slice(0, 32),
        source,
        class_name: typeof row.class_name === 'string' ? row.class_name.trim().slice(0, 64) : null,
        // 未指定课程时归一为空串：唯一键 (teacher_id, course_id, student_no) 需要非 NULL 值才能生效
        course_id: typeof row.course_id === 'string' ? row.course_id.trim().slice(0, 64) : '',
        course_name:
          typeof row.course_name === 'string' ? row.course_name.trim().slice(0, 80) : null,
      };
    })
    .filter((row): row is NonNullable<typeof row> => row !== null);
  return cleaned.length ? cleaned : null;
}

/** GET /api/students — 教师名下学生名单 */
export const GET = withApiLogging('students', async (request) => {
  const auth = await requireTeacher(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  const { data, error } = await supabase
    .from('students')
    .select(
      'id, student_no, student_name, user_id, source, class_name, course_id, course_name, created_at, joined_at, course_left',
    )
    .eq('teacher_id', userId)
    .order('student_no', { ascending: true });
  if (error) return dbError('读取学生名单', error);

  return NextResponse.json({ students: data ?? [] });
});

/** POST /api/students — 添加学生（手动录入或班级导入，按 teacher_id + course_id + student_no 去重） */
export const POST = withApiLogging('students', async (request) => {
  const auth = await requireTeacher(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  const body = (await request.json().catch(() => ({}))) as { items?: unknown };
  const items = normalizeItems(body.items);
  if (!items) {
    return NextResponse.json({ error: '请提供学号与姓名' }, { status: 400 });
  }
  if (items.length > 500) {
    return NextResponse.json({ error: '单次最多导入 500 名学生' }, { status: 400 });
  }

  // 教师姓名冗余进名单：学生端展示「我的任课老师」时无需跨表读教师档案（避免 RLS 策略互引递归）
  const teacherName = auth.profile.realname?.trim() || null;
  const rows = items.map((item) => ({ ...item, teacher_id: userId, teacher_name: teacherName }));

  const { data, error } = await supabase
    .from('students')
    .upsert(rows, {
      onConflict: 'teacher_id,course_id,student_no',
      ignoreDuplicates: false,
    })
    .select(
      'id, student_no, student_name, user_id, source, class_name, course_id, course_name, created_at, joined_at, course_left',
    );
  if (error) return dbError('保存学生名单', error);

  return NextResponse.json({ students: data ?? [], added: data?.length ?? 0 });
});

/**
 * PATCH /api/students — 把学生加回课程 / 调整所属课程
 *
 * body: { id: string, inCourse?: boolean, courseId?: string, courseName?: string, className?: string }
 * - inCourse=true：学生回到课程内（课程已结课的学生也可以被教师单独加回，之后正常接收作业）；
 * - inCourse=false：把学生移出课程（等同课程结课后的状态，不再接收该课程作业）；
 * - courseId / courseName / className：顺带调整学生所属课程（例如把已结课学生加进当前课程）。
 */
export const PATCH = withApiLogging('students_patch', async (request) => {
  const auth = await requireTeacher(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  const body = (await request.json().catch(() => ({}))) as {
    id?: unknown;
    inCourse?: unknown;
    courseId?: unknown;
    courseName?: unknown;
    className?: unknown;
  };
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  if (!id) return NextResponse.json({ error: '缺少学生 id' }, { status: 400 });

  const patch: Record<string, unknown> = {};
  if (typeof body.inCourse === 'boolean') {
    patch.course_left = !body.inCourse;
    // 加回课程视为「重新加入」：刷新加入时间，之前发布的作业不会对他可见
    if (body.inCourse) patch.joined_at = new Date().toISOString();
  }
  if (typeof body.courseId === 'string') patch.course_id = body.courseId.trim().slice(0, 64);
  if (typeof body.courseName === 'string') {
    const name = body.courseName.trim().slice(0, 80);
    patch.course_name = name || null;
  }
  if (typeof body.className === 'string') {
    const clazz = body.className.trim().slice(0, 64);
    patch.class_name = clazz || null;
  }
  if (!Object.keys(patch).length) {
    return NextResponse.json({ error: '没有需要更新的内容' }, { status: 400 });
  }

  const { data, error } = await supabase
    .from('students')
    .update(patch)
    .eq('id', id)
    .eq('teacher_id', userId)
    .select(
      'id, student_no, student_name, user_id, source, class_name, course_id, course_name, created_at, joined_at, course_left',
    )
    .maybeSingle();
  if (error) return dbError('更新学生课程归属', error);
  if (!data) return NextResponse.json({ error: '未找到该学生' }, { status: 404 });

  // 注意：这里只改这名学生自己的结课状态，班级的结课状态不受影响——
  // 班级结课就是班级结课，加回学生 / 单独结课学生都只作用于个人。
  return NextResponse.json({ success: true, student: data });
});

/** DELETE /api/students?id=... — 从名单移除（不影响历史提交） */
export const DELETE = withApiLogging('students', async (request) => {
  const auth = await requireTeacher(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  const id = new URL(request.url).searchParams.get('id')?.trim();
  if (!id) {
    return NextResponse.json({ error: '缺少学生 id' }, { status: 400 });
  }

  const { error } = await supabase.from('students').delete().eq('id', id).eq('teacher_id', userId);
  if (error) return dbError('移除学生', error);

  return NextResponse.json({ success: true });
});
