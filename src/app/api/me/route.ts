import { NextResponse } from 'next/server';

import { dbError, requireUser } from '@/lib/api-auth';
import { withApiLogging } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface ProfileBody {
  role?: unknown;
  roleSource?: unknown;
  cxid?: unknown;
  realname?: unknown;
}

const ROLES = new Set(['teacher', 'student']);

/** GET /api/me — 当前用户档案与学生绑定情况 */
export const GET = withApiLogging('me', async (request) => {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  const { data: profile, error } = await supabase
    .from('app_profiles')
    .select('user_id, cxid, realname, role, role_source, student_no')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) return dbError('读取档案', error);

  // 学生已绑定的师生关系（RLS 允许读取 user_id = 自己 的行）；教师姓名随名单冗余返回
  const { data: bindings, error: bindError } = await supabase
    .from('students')
    .select(
      'id, teacher_id, teacher_name, student_no, student_name, class_name, course_id, course_name',
    )
    .eq('user_id', userId);
  if (bindError) return dbError('读取绑定关系', bindError);

  // 同一学生可能被同一老师按多门课程 / 多个班级各导入一行（唯一键含 course_id）：
  // 这里按老师聚合，保留该老师下的全部班级与课程，学生端才看得到所有关联班级。
  const rows = bindings ?? [];
  const teacherIds = Array.from(new Set(rows.map((row) => row.teacher_id)));

  const teachers = teacherIds.map((teacherId) => {
    const related = rows.filter((row) => row.teacher_id === teacherId);
    const primary = related[0];
    const classNames: string[] = [];
    const courses: Array<{ courseId: string; courseName: string }> = [];
    const studentNos = new Set<string>();

    for (const row of related) {
      const className = (row.class_name ?? '').trim();
      if (className && !classNames.includes(className)) classNames.push(className);

      const courseId = (row.course_id ?? '').trim();
      const courseName = (row.course_name ?? '').trim();
      const duplicated = courses.some(
        (course) =>
          course.courseId === courseId &&
          (course.courseName || '未命名课程') === (courseName || '未命名课程'),
      );
      if ((courseId || courseName) && !duplicated) {
        courses.push({ courseId, courseName: courseName || '未命名课程' });
      }

      const studentNo = (row.student_no ?? '').trim();
      if (studentNo) studentNos.add(studentNo);
    }

    return {
      teacherId,
      name: primary?.teacher_name || '任课教师',
      studentNo: primary?.student_no ?? '',
      studentName: primary?.student_name ?? '',
      className: classNames[0] ?? null,
      classNames,
      courses,
      studentNos: Array.from(studentNos),
      rosterCount: related.length,
    };
  });

  return NextResponse.json({
    profile: profile ?? null,
    bindings: rows,
    teachers,
  });
});

/**
 * POST /api/me — 写入/更新档案（角色、超星身份）。
 * 角色由前端依据学习通角色接口判定后上报，roleSource 记录判定来源便于追溯。
 */
export const POST = withApiLogging('me', async (request) => {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  const body = (await request.json().catch(() => ({}))) as ProfileBody;
  const role = typeof body.role === 'string' ? body.role.trim() : '';
  if (!ROLES.has(role)) {
    return NextResponse.json({ error: '角色参数不合法' }, { status: 400 });
  }

  const payload = {
    user_id: userId,
    role,
    role_source: typeof body.roleSource === 'string' ? body.roleSource.trim().slice(0, 40) : null,
    cxid: typeof body.cxid === 'string' ? body.cxid.trim().slice(0, 64) : null,
    realname: typeof body.realname === 'string' ? body.realname.trim().slice(0, 64) : null,
    updated_at: new Date().toISOString(),
  };

  /*
   * 防越权：已经判定为学生的账号，不允许把档案改成教师（曾出现学生账号进教师端）。
   * 只有学习通角色判定结果（roleSource = chaoxing）可以改写身份。
   */
  if (role === 'teacher' && payload.role_source !== 'chaoxing') {
    const { data: existing } = await supabase
      .from('app_profiles')
      .select('role')
      .eq('user_id', userId)
      .maybeSingle();
    if ((existing as { role?: string } | null)?.role === 'student') {
      return NextResponse.json(
        { error: '你的学习通身份是学生，不能切换到教师端' },
        { status: 403 },
      );
    }
  }

  const { data, error } = await supabase
    .from('app_profiles')
    .upsert(payload, { onConflict: 'user_id' })
    .select('user_id, cxid, realname, role, role_source, student_no')
    .maybeSingle();
  if (error) return dbError('保存档案', error);

  return NextResponse.json({ profile: data });
});
