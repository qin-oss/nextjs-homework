import { NextResponse } from 'next/server';

import { dbError, getProfile, requireUser } from '@/lib/api-auth';
import { generateReferenceAnswer } from '@/lib/answer-gen';
import { parseDocumentTexts } from '@/lib/documents';
import { withApiLogging } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** 重新解析可能触发 PDF 渲染与视觉转写，放宽到 5 分钟 */
export const maxDuration = 300;

type RouteContext = { params: Promise<{ id: string }> };

interface ReparseRow {
  id: string;
  teacher_id: string;
  title: string;
  description: string | null;
  course_name: string | null;
  question_file_ids: string[] | null;
  answer_file_ids: string[] | null;
  answer_text: string | null;
}

/**
 * POST /api/assignments/:id/reparse
 * 教师重新解析已有作业的题目 / 答案文档。
 * 用途：早期发布的作业文本层把公式丢了，重解析会走 PDF 页面渲染 + 视觉转写补回公式。
 */
export const POST = withApiLogging<RouteContext>('assignments.reparse', async (request, context) => {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  const profile = await getProfile(supabase, userId);
  if (!profile || profile.role !== 'teacher') {
    return NextResponse.json({ error: '只有教师账号可以重新解析作业' }, { status: 403 });
  }

  const { id } = await context.params;
  const { data, error } = await supabase
    .from('assignments')
    .select(
      'id, teacher_id, title, description, course_name, question_file_ids, answer_file_ids, answer_text',
    )
    .eq('id', id)
    .maybeSingle();
  if (error) return dbError('读取作业', error);
  if (!data) {
    return NextResponse.json({ error: '作业不存在' }, { status: 404 });
  }

  const row = data as ReparseRow;
  if (row.teacher_id !== userId) {
    return NextResponse.json({ error: '只能重新解析自己发布的作业' }, { status: 403 });
  }

  const questionFileIds = row.question_file_ids ?? [];
  const answerFileIds = row.answer_file_ids ?? [];
  if (questionFileIds.length === 0 && answerFileIds.length === 0) {
    return NextResponse.json(
      { error: '这份作业没有上传文档，没有可重新解析的内容' },
      { status: 400 },
    );
  }

  const questionText =
    questionFileIds.length > 0
      ? await parseDocumentTexts(questionFileIds, { asQuestion: true })
      : '';
  const answerDocText = answerFileIds.length > 0 ? await parseDocumentTexts(answerFileIds) : '';

  const existingAnswer = (row.answer_text ?? '').trim();
  // 文档重新解析成功时直接替换，绝不和旧内容拼接：
  // 老版本解析出的错乱公式（例如 "0032 + 4×-11"）一旦拼进去就会一直残留，越点越脏。
  let answerText = answerDocText.trim() || existingAnswer;
  if (!answerText) {
    // 原本就没有标准答案：按最新解析出的题目让大模型补一份
    answerText = await generateReferenceAnswer({
      title: row.title,
      description: row.description ?? '',
      questionText,
      courseName: row.course_name ?? undefined,
    });
  }

  const { data: updated, error: updateError } = await supabase
    .from('assignments')
    .update({
      question_text: questionText || null,
      answer_text: answerText || null,
    })
    .eq('id', id)
    .select('id, question_text, answer_text')
    .maybeSingle();
  if (updateError) return dbError('更新作业', updateError);

  return NextResponse.json({
    assignment: updated,
    questionLength: questionText.length,
    answerLength: answerText.length,
  });
});
