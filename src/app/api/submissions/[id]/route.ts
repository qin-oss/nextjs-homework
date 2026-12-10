import { NextResponse } from 'next/server';

import { dbError, getProfile, requireUser } from '@/lib/api-auth';
import { enforceCorrectScores } from '@/lib/grading';
import { log, withApiLogging } from '@/lib/logger';
import { planForAssignment, planTotalScore, reconcilePlanWithItems } from '@/lib/question-plan';
import { decodeSubmissionRow, packJson, sameBatch, type PackedRow } from '@/lib/submission-codec';
import type { GradeSummary, GradingPayload, SubmissionRecord } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type SubmissionRow = SubmissionRecord & { teacher_id?: string };

const SUBMISSION_FIELDS =
  'id, assignment_id, student_id, student_no, student_name, image_file_ids, document_file_ids, answer_text, answer_text_packed, status, total_questions, correct_count, earned_score, full_score, recognized, recognized_packed, grading, grading_packed, duration_ms, image_rotation_fixed, created_at, updated_at';

/** 汇总信息的兜底骨架 */
function emptySummary(headline: string, comment: string): GradeSummary {
  return { headline, comment, weaknesses: [], next_steps: [] };
}

/**
 * 老师人工补分：保留原有逐题批注，只在总评里写明「这是老师人工给的分数」。
 * 照片模糊时 AI 没能给分，老师看清后可以直接在这里补总分。
 */
function buildScoredGrading(
  current: GradingPayload | null,
  input: { earned: number; full: number; note: string },
): GradingPayload {
  const manual = `老师人工确认：${input.earned} / ${input.full} 分${input.note ? `。${input.note}` : ''}`;
  const summary = current?.summary ?? emptySummary('老师人工复核完成', '');
  return {
    items: current?.items ?? [],
    summary: {
      ...summary,
      headline: summary.headline || '老师人工复核完成',
      comment: summary.comment ? `${manual}\n\n${summary.comment}` : manual,
    },
  };
}

/**
 * GET /api/submissions/[id]
 * 教师可查看本班学生的任意提交；学生只能查看自己的提交。
 */
export const GET = withApiLogging(
  'submission_detail',
  async (request: Request, context: { params: Promise<{ id: string }> }) => {
    const auth = await requireUser(request);
    if ('error' in auth) return auth.error;
    const { supabase, userId } = auth.ctx;
    const { id } = await context.params;

    const { data: submission, error } = await supabase
      .from('submissions')
      .select(
        'id, assignment_id, student_id, student_no, student_name, student_cxid, image_file_ids, document_file_ids, answer_text, answer_text_packed, status, total_questions, correct_count, earned_score, full_score, recognized, recognized_packed, grading, grading_packed, duration_ms, image_rotation_fixed, created_at, updated_at',
      )
      .eq('id', id)
      .maybeSingle();
    if (error) return dbError('读取提交记录', error);
    if (!submission) {
      return NextResponse.json({ error: '提交记录不存在或无权查看' }, { status: 404 });
    }

    const decoded = decodeSubmissionRow(submission as SubmissionRow & PackedRow);
    /* 批次校验：识别/批改结果必须属于这条提交所在的作业，否则当作没有结果 */
    const verifiedGrading = sameBatch(decoded.grading, decoded.assignment_id);
    const row = {
      ...decoded,
      recognized: sameBatch(decoded.recognized, decoded.assignment_id),
      /* 判定正确却扣了分的历史结果，读取时按「正确即满分」收口 */
      grading: verifiedGrading ? enforceCorrectScores(verifiedGrading) : verifiedGrading,
    } as SubmissionRow;
    const { data: assignment, error: assignmentError } = await supabase
      .from('assignments')
      .select('id, teacher_id, title, description, due_at, created_at')
      .eq('id', row.assignment_id)
      .maybeSingle();
    if (assignmentError) return dbError('读取作业', assignmentError);

    const isOwner = row.student_id === userId;
    const isTeacher = assignment?.teacher_id === userId;

    if (!isOwner && !isTeacher) {
      const profile = await getProfile(supabase, userId);
      /* 非本人且非发布教师：仅当同班教师时才放行，其余一律拒绝 */
      if (profile?.role !== 'teacher') {
        return NextResponse.json({ error: '无权查看该提交记录' }, { status: 403 });
      }
    }

    return NextResponse.json({
      viewer: isTeacher ? 'teacher' : 'student',
      assignment: assignment ?? null,
      submission: row,
    });
  },
);

/**
 * PATCH /api/submissions/[id]
 * 老师在自动批改之外做人工干预：
 * - action=score：人工给分（照片模糊、AI 看不清时，老师看清后直接补分）
 * - action=return：整份打回，让学生重做后重新提交
 * 只有该作业的发布教师（或教师身份）可以操作。
 */
export const PATCH = withApiLogging(
  'submission_review',
  async (request: Request, context: { params: Promise<{ id: string }> }) => {
    const auth = await requireUser(request);
    if ('error' in auth) return auth.error;
    const { supabase, userId } = auth.ctx;
    const { id } = await context.params;

    const body = (await request.json().catch(() => null)) as {
      action?: 'score' | 'return' | 'rotate';
      earned_score?: number | string;
      full_score?: number | string;
      note?: string;
      /** action=rotate 时人工纠正的顺时针角度 */
      rotation?: number | string;
    } | null;
    if (!body || (body.action !== 'score' && body.action !== 'return' && body.action !== 'rotate')) {
      return NextResponse.json(
        {
          error:
            '请指明操作：score（人工给分）、return（打回重做）或 rotate（纠正照片方向）',
        },
        { status: 400 },
      );
    }

    const { data: raw, error } = await supabase
      .from('submissions')
      .select(SUBMISSION_FIELDS)
      .eq('id', id)
      .maybeSingle();
    if (error) return dbError('读取提交记录', error);
    if (!raw) return NextResponse.json({ error: '提交记录不存在' }, { status: 404 });
    const row = decodeSubmissionRow(raw as SubmissionRow & PackedRow);

    /* 纠正照片方向：学生可转自己那份，老师可转本班任何一份；保存后两端都按这个角度展示 */
    if (body.action === 'rotate') {
      const rawAngle = Number(body.rotation);
      if (!Number.isFinite(rawAngle)) {
        return NextResponse.json({ error: '请给出旋转角度' }, { status: 400 });
      }
      const angle = (((Math.round(rawAngle / 90) * 90) % 360) + 360) % 360;
      const isOwner = row.student_id === userId;
      if (!isOwner) {
        const profile = await getProfile(supabase, userId);
        if (profile?.role !== 'teacher') {
          return NextResponse.json({ error: '只能纠正自己的作业' }, { status: 403 });
        }
      }
      const { error: rotateError } = await supabase
        .from('submissions')
        .update({ image_rotation_fixed: angle, updated_at: new Date().toISOString() })
        .eq('id', id);
      if (rotateError) return dbError('保存照片方向', rotateError);
      return NextResponse.json({ ok: true, rotation: angle });
    }

    const { data: assignment, error: assignmentError } = await supabase
      .from('assignments')
      .select('id, teacher_id, description, question_text, question_plan')
      .eq('id', row.assignment_id)
      .maybeSingle();
    if (assignmentError) return dbError('读取作业', assignmentError);
    if (!assignment) return NextResponse.json({ error: '作业不存在' }, { status: 404 });

    /**
     * 本次作业满分：以发布作业时确定的分值为准；
     * 清单只是默认占位（题目和答案都没写分数）时，用这份提交里的小题满分校正，
     * 一道题拆成两个小题各 25 分，本题满分就是 50 分，不能再按 100 分算。
     */
    const assignmentFull = planTotalScore(
      reconcilePlanWithItems(planForAssignment(assignment), row.grading?.items ?? []),
    );

    let canReview = assignment.teacher_id === userId;
    if (!canReview) {
      const profile = await getProfile(supabase, userId);
      canReview = profile?.role === 'teacher';
    }
    if (!canReview) {
      return NextResponse.json({ error: '只有老师可以处理这份作业' }, { status: 403 });
    }

    const now = new Date().toISOString();
    const note = (body.note ?? '').trim().slice(0, 500);

    if (body.action === 'return') {
      const reason = note || '老师把这份作业打回了，请按批注重做后重新提交';
      /*
       * 打回 = 这次当作没交：直接删掉这份（通常是照片没识别出的）提交记录，
       * 学生端会看到「被打回」的提示并可以重新提交，教师端也不再挂着这条模糊记录。
       */
      const { error: deleteError } = await supabase.from('submissions').delete().eq('id', id);
      if (deleteError) return dbError('删除被打回的提交记录', deleteError);

      const { error: markError } = await supabase.from('submission_returns').insert({
        assignment_id: row.assignment_id,
        student_id: row.student_id,
        teacher_id: userId,
        note: reason,
      });
      if (markError) log('warn', 'return_mark_failed', { id, message: markError.message });

      return NextResponse.json({ ok: true, status: 'returned', removed: true, note: reason });
    }

    const earned = Number(body.earned_score);
    /* 满分按发布作业的分值算；只有作业确实没写分值时才沿用提交记录里的满分 */
    const full = assignmentFull > 0 ? assignmentFull : Number(body.full_score ?? row.full_score ?? 0);
    if (!Number.isFinite(earned) || earned < 0) {
      return NextResponse.json({ error: '请填写有效的得分（不小于 0）' }, { status: 400 });
    }
    if (!Number.isFinite(full) || full <= 0) {
      return NextResponse.json({ error: '请填写有效的满分' }, { status: 400 });
    }
    if (earned > full) {
      return NextResponse.json({ error: '得分不能超过满分' }, { status: 400 });
    }

    const grading = buildScoredGrading(row.grading, { earned, full, note });
    const { error: updateError } = await supabase
      .from('submissions')
      .update({
        status: 'graded',
        earned_score: earned,
        full_score: full,
        grading: null,
        grading_packed: packJson(grading),
        updated_at: now,
      })
      .eq('id', id);
    if (updateError) return dbError('保存人工给分', updateError);

    return NextResponse.json({
      ok: true,
      status: 'graded',
      earned_score: earned,
      full_score: full,
    });
  },
);
