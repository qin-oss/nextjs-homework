import { NextResponse } from 'next/server';

import { dbError, getProfile, requireUser } from '@/lib/api-auth';
import { deriveErrorType, enforceCorrectScores } from '@/lib/grading';
import { normalizeKatex } from '@/lib/latex-normalize';
import { withApiLogging } from '@/lib/logger';
import { decodeSubmissionRow, sameBatch, type PackedRow } from '@/lib/submission-codec';
import { buildOverallAnalysis, num, type SubmissionRow } from '@/lib/assignment-overall';
import {
  DEFAULT_TOTAL_SCORE,
  matchPlanNo,
  planForAssignment,
  planTotalScore,
  reconcilePlanWithItems,
  scoreAgainstPlan,
  type PlannedQuestion,
} from '@/lib/question-plan';
import type { GradedItem, GradingPayload } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type GradingItemForStats = GradedItem;



function rateOf(item: { earned_score: string | null; full_score: string | null }): number | null {
  const full = num(item.full_score);
  if (full <= 0) return null;
  return Math.round((num(item.earned_score) / full) * 1000) / 10;
}

/** 参考答案公开条件：截止时间已过（未设截止视为不公开） */
function isAnswerPublished(dueAt: string | null): boolean {
  if (!dueAt) return false;
  const date = new Date(dueAt);
  return !Number.isNaN(date.getTime()) && date.getTime() <= Date.now();
}



/** GET /api/assignments/[id] — 教师看整体分析与提交名单；学生看自己的提交 */
export const GET = withApiLogging(
  'assignment_detail',
  async (request: Request, context: { params: Promise<{ id: string }> }) => {
    const auth = await requireUser(request);
    if ('error' in auth) return auth.error;
    const { supabase, userId } = auth.ctx;
    const { id } = await context.params;

    const { data: assignment, error } = await supabase
      .from('assignments')
      .select(
        'id, teacher_id, title, description, question_file_ids, question_text, question_plan, answer_text, answer_file_ids, course_id, course_name, start_at, due_at, allow_resubmit, allow_late, image_only, ended_at, short_code, created_at',
      )
      .eq('id', id)
      .maybeSingle();
    if (error) return dbError('读取作业', error);
    if (!assignment) {
      return NextResponse.json({ error: '作业不存在或无权查看' }, { status: 404 });
    }

    const isTeacher = assignment.teacher_id === userId;
    const profile = await getProfile(supabase, userId);
    const role = isTeacher || profile?.role === 'teacher' ? 'teacher' : 'student';
    const answerPublished = isAnswerPublished(assignment.due_at);
    const answer = {
      available: answerPublished,
      // 出口统一归一化：老式公式重建出的 \xlongequal 等 KaTeX 不支持的宏在这里改写，
      // 历史数据无需重新解析也能正常渲染
      text: normalizeKatex(assignment.answer_text),
      fileIds: assignment.answer_file_ids,
    };

    const { data: submissions, error: submissionError } = await supabase
      .from('submissions')
      .select(
        'id, student_id, student_name, student_no, student_cxid, status, total_questions, correct_count, earned_score, full_score, grading, grading_packed, is_late, image_file_ids, created_at',
      )
      .eq('assignment_id', id)
      .order('created_at', { ascending: true });
    if (submissionError) return dbError('读取提交记录', submissionError);

    /*
     * 打回 = 这次算没交：历史数据里残留的 returned 记录不再展示，
     * 一律当成「未提交」处理（学生端也可以直接重做提交）。
     */
    const rows = ((submissions ?? []) as Array<SubmissionRow & PackedRow>)
      .map((row) => decodeSubmissionRow(row))
      .filter((row) => row.status !== 'returned')
      /* 批次校验：批改结果带的作业编号与本次不一致就丢掉，防止上一次作业的批改串到本作业 */
      .map((row) => {
        const grading = sameBatch(row.grading, id);
        /* 历史数据里「判定正确却扣了分」的，读取时按正确即满分收口，不用等重新批改 */
        return { ...row, grading: grading ? enforceCorrectScores(grading) : grading };
      });

    /** 开放过补交的作业：本作业收到的提交都算补交（这条通道本来就是给补交用的） */
    const lateChannel = assignment.allow_late === true;

    /*
     * 作业题目清单：按发布作业时确定的分值清单算（老作业没有清单才回落到文本解析）。
     * 题目和答案都没写分数时，清单是「整卷 100 分」的占位值，这里用批改结果里的小题满分校正过来：
     * 一道题拆成两个小题各 25 分，本题满分就是 50 分，不能再按 100 分当分母。
     */
    const plan = reconcilePlanWithItems(
      planForAssignment(assignment),
      rows.flatMap((row) => row.grading?.items ?? []),
    );
    const totalFullScore = planTotalScore(plan);

    if (isTeacher) {
      const { count } = await supabase
        .from('students')
        .select('id', { count: 'exact', head: true })
        .eq('teacher_id', userId);

      const { data: roster } = await supabase
        .from('students')
        .select('id, student_no, student_name, user_id')
        .eq('teacher_id', userId)
        .order('student_no', { ascending: true });

      return NextResponse.json({
        role: 'teacher',
        assignment,
        answer: { ...answer, available: true },
        overall: buildOverallAnalysis(rows, plan, count ?? 0),
        questionPlan: plan,
        totalFullScore,
        submissions: rows.map((row) => {
          // 每份提交的得分率也按整份作业算，学生只做了部分题目时不会被算成满分
          const earned = plan.length > 0 ? scoreAgainstPlan(plan, row.grading?.items ?? []).earned : null;
          const rate =
            earned !== null && totalFullScore > 0
              ? Math.round((earned / totalFullScore) * 1000) / 10
              : rateOf(row);
          return {
            id: row.id,
            student_id: row.student_id,
            student_name: row.student_name,
            student_no: row.student_no,
            /* 学习通身份：打回时给这个 cxid 发站内信，列表里就要带上，不能只在详情里给 */
            student_cxid: row.student_cxid ?? null,
            status: row.status,
            /** 开放过补交的作业，通道里收到的提交一律算补交（含历史记录） */
            is_late: row.is_late === true || lateChannel,
            /** 学生原图 fileId：教师端名单用缩略图展示，点开仍是完整原图 */
            image_file_ids: Array.isArray(row.image_file_ids) ? row.image_file_ids : [],
            total_questions: plan.length > 0 ? plan.length : row.total_questions,
            correct_count: row.correct_count,
            earned_score: earned !== null ? String(earned) : row.earned_score,
            full_score: earned !== null ? String(totalFullScore) : row.full_score,
            rate,
            created_at: row.created_at,
          };
        }),
        roster: roster ?? [],
        studentCount: count ?? 0,
      });
    }

    const mine = rows.find((row) => row.student_id === userId) ?? null;
    /** 我的得分按整份作业结算：没作答的题记 0 分，分母是作业满分 */
    const mineSettled = mine
      ? scoreAgainstPlan(plan, mine.grading?.items ?? [])
      : null;
    // 答案正文只在截止后下发，未到公开时间的行不返回答案字段
    const { answer_text, answer_file_ids, ...visibleAssignment } = assignment;
    void answer_text;
    void answer_file_ids;
    return NextResponse.json({
      role,
      assignment: visibleAssignment,
      questionPlan: plan,
      totalFullScore,
      answer: answerPublished
        ? answer
        : { available: false, text: null, fileIds: [] as string[] },
      mySubmission: mine
        ? {
            id: mine.id,
            status: mine.status,
            is_late: mine.is_late === true || lateChannel,
            earned_score:
              mineSettled && plan.length > 0 ? String(mineSettled.earned) : mine.earned_score,
            full_score:
              mineSettled && plan.length > 0 ? String(mineSettled.full) : mine.full_score,
            total_questions: plan.length > 0 ? plan.length : mine.total_questions,
            answered_questions: mineSettled?.answered ?? 0,
            correct_count: mine.correct_count,
            grading: mine.grading,
            created_at: mine.created_at,
          }
        : null,
    });
  },
);

/** DELETE /api/assignments/[id] — 教师撤销作业（连带提交） */
export const DELETE = withApiLogging(
  'assignment_delete',
  async (request: Request, context: { params: Promise<{ id: string }> }) => {
    const auth = await requireUser(request);
    if ('error' in auth) return auth.error;
    const { supabase, userId } = auth.ctx;
    const { id } = await context.params;

    // 先确认归属：别人的作业一律当作不存在
    const { data: existing, error: readError } = await supabase
      .from('assignments')
      .select('id, title')
      .eq('id', id)
      .eq('teacher_id', userId)
      .maybeSingle();
    if (readError) return dbError('读取作业', readError);
    if (!existing) {
      return NextResponse.json({ error: '作业不存在或不属于当前账号' }, { status: 404 });
    }

    /**
     * 删除作业不看到期状态：还在提交时间内的作业同样可以删。
     * 提交记录靠外键级联一起清掉，避免留下指向已删作业的孤儿数据。
     */
    const { data: removed, error } = await supabase
      .from('assignments')
      .delete()
      .eq('id', id)
      .eq('teacher_id', userId)
      .select('id');
    if (error) return dbError('删除作业', error);
    if (!removed || removed.length === 0) {
      return NextResponse.json({ error: '删除失败，请刷新页面后重试' }, { status: 409 });
    }

    return NextResponse.json({ success: true, deleted: removed[0].id });
  },
);

/**
 * PATCH /api/assignments/[id] — 教师调整时间窗 / 重新开放提交 / 开放补交
 *
 * 只放行几个字段，避免误改题目与答案：
 * - dueAt：新的截止时间，传 null 表示取消截止（长期开放）
 * - allowResubmit：已提交的学生能否再交一次（覆盖上一次批改）
 * - allowLate：截止之后是否还收补交（截止前的「延长截止」与截止后的「开放补交」都落在这几个字段上）
 * - action：'end' 提前结束本次作业（不等截止时间，立刻停止收提交）；'reopen' 重新开放提交
 */
export const PATCH = withApiLogging(
  'assignment_update',
  async (request: Request, context: { params: Promise<{ id: string }> }) => {
    const auth = await requireUser(request);
    if ('error' in auth) return auth.error;
    const { supabase, userId } = auth.ctx;
    const { id } = await context.params;

    const body = (await request.json().catch(() => ({}))) as {
      dueAt?: unknown;
      allowResubmit?: unknown;
      allowLate?: unknown;
      action?: unknown;
    };

    const patch: Record<string, unknown> = {};
    if (body.action === 'end') {
      // 提前结束：没到截止时间也立刻停收；顺手关掉补交与重复提交，避免结束后还能交
      patch.ended_at = new Date().toISOString();
      patch.allow_late = false;
      patch.allow_resubmit = false;
    } else if (body.action === 'reopen') {
      // 重新开放：清掉结束标记并按补交处理，截止时间已过也能继续收
      patch.ended_at = null;
      patch.allow_late = true;
    } else if (body.action !== undefined) {
      return NextResponse.json({ error: '不支持的操作' }, { status: 400 });
    }
    if ('dueAt' in body) {
      if (body.dueAt === null || body.dueAt === '') {
        // 取消截止时间：学生随时可以提交，参考答案也随之保持不公开
        patch.due_at = null;
      } else if (typeof body.dueAt === 'string') {
        const parsed = new Date(body.dueAt);
        if (Number.isNaN(parsed.getTime())) {
          return NextResponse.json({ error: '截止时间格式不正确' }, { status: 400 });
        }
        patch.due_at = parsed.toISOString();
      } else {
        return NextResponse.json({ error: '截止时间格式不正确' }, { status: 400 });
      }
    }
    if (typeof body.allowResubmit === 'boolean') {
      patch.allow_resubmit = body.allowResubmit;
    }
    if (typeof body.allowLate === 'boolean') {
      patch.allow_late = body.allowLate;
    }
    if (Object.keys(patch).length === 0) {
      return NextResponse.json({ error: '没有需要更新的内容' }, { status: 400 });
    }

    // 先确认作业归属：别人的作业一律当作不存在，避免越权改动
    const { data: existing, error: readError } = await supabase
      .from('assignments')
      .select('id, start_at')
      .eq('id', id)
      .eq('teacher_id', userId)
      .maybeSingle();
    if (readError) return dbError('读取作业', readError);
    if (!existing) {
      return NextResponse.json({ error: '作业不存在或不属于当前账号' }, { status: 404 });
    }

    if (typeof patch.due_at === 'string' && existing.start_at) {
      const start = new Date(String(existing.start_at)).getTime();
      if (Number.isFinite(start) && new Date(patch.due_at).getTime() <= start) {
        return NextResponse.json({ error: '截止时间需要晚于开始时间' }, { status: 400 });
      }
    }

    const { data, error } = await supabase
      .from('assignments')
      .update(patch)
      .eq('id', id)
      .eq('teacher_id', userId)
      .select('id, title, start_at, due_at, allow_resubmit, allow_late, ended_at')
      .maybeSingle();
    if (error) return dbError('更新作业', error);

    return NextResponse.json({ assignment: data });
  },
);
