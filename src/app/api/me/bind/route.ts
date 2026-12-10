import { NextResponse } from 'next/server';

import { dbError, requireUser } from '@/lib/api-auth';
import { withApiLogging } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/me/bind — 学生用学号关联教师名单
 *
 * 步骤：先在本人档案声明学号（app_profiles.student_no），
 * 再按学号匹配教师侧「尚未绑定」的名单行并写入 user_id。
 * 该匹配受 RLS 限制：只能看到与自己声明学号一致的未绑定行，看不到其他学生。
 */
export const POST = withApiLogging('me_bind', async (request) => {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  const body = (await request.json().catch(() => ({}))) as { studentNo?: unknown };
  const studentNo = typeof body.studentNo === 'string' ? body.studentNo.trim() : '';
  if (!studentNo) {
    return NextResponse.json({ error: '请填写学号' }, { status: 400 });
  }
  if (studentNo.length > 32) {
    return NextResponse.json({ error: '学号过长' }, { status: 400 });
  }

  // 1. 在本人档案上声明学号（策略允许读写自己那一行）
  const { error: profileError } = await supabase.from('app_profiles').upsert(
    {
      user_id: userId,
      student_no: studentNo,
      role: 'student',
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id' },
  );
  if (profileError) return dbError('记录学号', profileError);

  // 2. 找到该学号下尚未绑定的名单行
  const { data: pending, error: findError } = await supabase
    .from('students')
    .select('id, teacher_id, student_name')
    .eq('student_no', studentNo)
    .is('user_id', null);
  if (findError) return dbError('查询待绑定名单', findError);

  if (!pending || pending.length === 0) {
    // 可能此前已经绑定过
    const { data: bound } = await supabase
      .from('students')
      .select('id, teacher_id, student_name')
      .eq('user_id', userId)
      .eq('student_no', studentNo);

    return NextResponse.json({
      bound: bound?.length ?? 0,
      studentName: bound?.[0]?.student_name ?? null,
      alreadyBound: (bound?.length ?? 0) > 0,
      message:
        (bound?.length ?? 0) > 0
          ? '已关联过该学号的作业'
          : '还没有教师把这个学号加入名单，请确认学号或联系任课教师',
    });
  }

  // 3. 绑定到当前账号
  const { data: updated, error: updateError } = await supabase
    .from('students')
    .update({ user_id: userId })
    .in(
      'id',
      pending.map((row) => row.id),
    )
    .select('id, teacher_id, student_name');
  if (updateError) return dbError('绑定学号', updateError);

  return NextResponse.json({
    bound: updated?.length ?? 0,
    studentName: updated?.[0]?.student_name ?? null,
    alreadyBound: false,
    message: `已关联 ${updated?.length ?? 0} 位教师发布的作业`,
  });
});
