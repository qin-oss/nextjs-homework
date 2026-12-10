import { NextResponse } from 'next/server';

import { dbError, getProfile, requireUser } from '@/lib/api-auth';
import { withApiLogging } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface CandidateRow {
  id: string;
  teacher_id: string;
  teacher_name: string | null;
  student_no: string;
  student_name: string;
  class_name: string | null;
}

/**
 * GET /api/me/link — 学生登录后免输学号的关联情况
 *
 * 依据学习通身份里的姓名，匹配教师导入名单中「尚未绑定」的行：
 * - 恰好一条：自动绑定到当前账号
 * - 多条同名：返回候选，由学生点选确认（仍不需要输学号）
 * - 没有匹配：返回空列表，提示联系任课教师
 */
export const GET = withApiLogging('me_link_get', async (request) => {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  const profile = await getProfile(supabase, userId);
  const realname = profile?.realname?.trim() ?? '';

  const { data: bound, error: boundError } = await supabase
    .from('students')
    .select('id, teacher_id, teacher_name, student_no, student_name, class_name')
    .eq('user_id', userId);
  if (boundError) return dbError('读取已关联名单', boundError);

  if (!realname) {
    return NextResponse.json({
      linked: bound?.length ?? 0,
      candidates: [],
      realname: null,
      message: '还没有读取到你的姓名，请重新登录学习通后再试',
    });
  }

  // RLS 只放行「未绑定 + 姓名与本人档案一致」的行，这里读不到其他学生
  const { data: pending, error: pendingError } = await supabase
    .from('students')
    .select('id, teacher_id, teacher_name, student_no, student_name, class_name')
    .eq('student_name', realname)
    .is('user_id', null)
    .order('student_no', { ascending: true });
  if (pendingError) return dbError('查询待关联名单', pendingError);

  const candidates = (pending ?? []) as CandidateRow[];

  // 同一学生在同一老师的多门课程下会各有一条名单行（唯一键含 course_id），
  // 因此「学号相同」的多条候选其实是同一个人，应一次性全部绑定，不该让学生挑。
  const distinctNos = Array.from(new Set(candidates.map((candidate) => candidate.student_no)));
  if (candidates.length > 0 && distinctNos.length === 1) {
    const ids = candidates.map((candidate) => candidate.id);
    const { data: updated, error: updateError } = await supabase
      .from('students')
      .update({ user_id: userId })
      .in('id', ids)
      .is('user_id', null)
      .select('id, teacher_id, teacher_name, student_no, student_name, class_name');
    if (updateError) return dbError('自动关联名单', updateError);

    const first = candidates[0];
    return NextResponse.json({
      linked: (bound?.length ?? 0) + (updated?.length ?? 0),
      autoLinked: (updated?.length ?? 0) > 0,
      candidates: [],
      realname,
      message:
        (updated?.length ?? 0) > 0
          ? `已自动关联到 ${first.student_name}（${first.student_no}）`
          : '已关联过老师的名单',
    });
  }

  return NextResponse.json({
    linked: bound?.length ?? 0,
    autoLinked: false,
    candidates,
    realname,
    message:
      candidates.length > 1
        ? `发现 ${candidates.length} 条同名学生记录，请确认哪一条是你`
        : '还没有老师把「' + realname + '」加入名单，请联系任课教师',
  });
});

/** POST /api/me/link — 同名时由学生点选确认自己的名单行（仍不需要输学号） */
export const POST = withApiLogging('me_link_post', async (request) => {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  const body = (await request.json().catch(() => ({}))) as { studentId?: unknown };
  const studentId = typeof body.studentId === 'string' ? body.studentId.trim() : '';
  if (!studentId) {
    return NextResponse.json({ error: '缺少要关联的名单记录' }, { status: 400 });
  }

  const profile = await getProfile(supabase, userId);
  const realname = profile?.realname?.trim() ?? '';
  if (!realname) {
    return NextResponse.json({ error: '还没有读取到你的姓名，请重新登录后再试' }, { status: 400 });
  }

  // 只允许认领「姓名与本人一致且尚未绑定」的行，防止越权占用他人名单
  const { data: target, error: targetError } = await supabase
    .from('students')
    .select('id, teacher_id, teacher_name, student_no, student_name, class_name, user_id')
    .eq('id', studentId)
    .maybeSingle();
  if (targetError) return dbError('读取名单记录', targetError);
  if (!target) {
    return NextResponse.json({ error: '名单记录不存在或已被关联' }, { status: 404 });
  }
  if (target.user_id && target.user_id !== userId) {
    return NextResponse.json({ error: '这条名单已被其他账号关联' }, { status: 409 });
  }
  if (target.student_name !== realname) {
    return NextResponse.json({ error: '姓名与你的学习通姓名不一致，无法关联' }, { status: 403 });
  }

  if (target.user_id === userId) {
    return NextResponse.json({
      linked: 1,
      student: { ...target, user_id: userId },
      message: '已关联过这条记录',
    });
  }

  const { data: updated, error: updateError } = await supabase
    .from('students')
    .update({ user_id: userId })
    .eq('id', studentId)
    .is('user_id', null)
    .select('id, teacher_id, teacher_name, student_no, student_name, class_name, user_id');
  if (updateError) return dbError('关联名单', updateError);
  if (!updated || updated.length === 0) {
    return NextResponse.json({ error: '这条名单已被关联，请刷新后重试' }, { status: 409 });
  }

  return NextResponse.json({
    linked: 1,
    student: updated[0],
    message: `已关联到 ${target.student_name}（${target.student_no}）的作业`,
  });
});
