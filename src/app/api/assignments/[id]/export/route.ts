import { NextResponse } from 'next/server';
import * as XLSX from 'xlsx';

import { dbError, getProfile, requireUser } from '@/lib/api-auth';
import { buildOverallAnalysis, type SubmissionRow } from '@/lib/assignment-overall';
import { log, withApiLogging } from '@/lib/logger';
import {
  planForAssignment,
  planTotalScore,
  reconcilePlanWithItems,
  scoreAgainstPlan,
} from '@/lib/question-plan';
import { decodeSubmissionRow, sameBatch, type PackedRow } from '@/lib/submission-codec';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const STATUS_TEXT: Record<string, string> = {
  graded: '已批改',
  needs_review: '待教师确认',
  grading: '批改中',
  failed: '批改失败',
  returned: '已打回',
};

/** 东八区时间字符串：导出表格里的时间要和教师端看到的一致 */
function timeText(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function round(value: number | null | undefined): number | string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '';
  return Math.round(value * 10) / 10;
}

/** GET /api/assignments/[id]/export — 导出本次作业分析（Excel 工作簿） */
export const GET = withApiLogging(
  'assignment_export',
  async (request: Request, context: { params: Promise<{ id: string }> }) => {
    const auth = await requireUser(request);
    if ('error' in auth) return auth.error;
    const { supabase, userId } = auth.ctx;
    const { id } = await context.params;

    const { data: assignment, error } = await supabase
      .from('assignments')
      .select(
        'id, teacher_id, title, course_name, start_at, due_at, question_plan, question_text, answer_text, allow_late',
      )
      .eq('id', id)
      .maybeSingle();
    if (error) return dbError('读取作业', error);
    if (!assignment) return NextResponse.json({ error: '作业不存在' }, { status: 404 });

    const profile = await getProfile(supabase, userId);
    if (assignment.teacher_id !== userId && profile?.role !== 'teacher') {
      return NextResponse.json({ error: '只有老师可以导出作业分析' }, { status: 403 });
    }

    const { data: submissions, error: submissionError } = await supabase
      .from('submissions')
      .select(
        'id, student_id, student_name, student_no, status, total_questions, correct_count, earned_score, full_score, grading, grading_packed, is_late, image_file_ids, created_at',
      )
      .eq('assignment_id', id)
      .order('created_at', { ascending: true });
    if (submissionError) return dbError('读取提交记录', submissionError);

    const rows = ((submissions ?? []) as Array<SubmissionRow & PackedRow>)
      .map((row) => decodeSubmissionRow(row))
      .filter((row) => row.status !== 'returned')
      .map((row) => ({ ...row, grading: sameBatch(row.grading, id) }));

    const lateChannel = assignment.allow_late === true;
    const plan = reconcilePlanWithItems(
      planForAssignment(assignment),
      rows.flatMap((row) => row.grading?.items ?? []),
    );
    const totalFullScore = planTotalScore(plan);

    const { count } = await supabase
      .from('students')
      .select('id', { count: 'exact', head: true })
      .eq('teacher_id', userId);
    const { data: roster } = await supabase
      .from('students')
      .select('id, student_no, student_name')
      .eq('teacher_id', userId)
      .order('student_no', { ascending: true });

    const overall = buildOverallAnalysis(rows, plan, count ?? 0);

    /* 概览：一行一个指标，教师拿去汇报直接用 */
    const overviewSheet = XLSX.utils.aoa_to_sheet([
      ['作业分析报告', assignment.title ?? ''],
      ['课程', assignment.course_name ?? ''],
      ['开始时间', timeText(assignment.start_at)],
      ['截止时间', timeText(assignment.due_at)],
      ['满分', totalFullScore],
      ['应交人数', count ?? 0],
      ['已提交人数', overall.submittedCount],
      ['已批改份数', overall.gradedCount],
      ['平均分', round(overall.avgRate === null ? null : (overall.avgRate / 100) * totalFullScore)],
      ['最高分', round(overall.highestScore)],
      ['最低分', round(overall.lowestScore)],
      ['导出时间', timeText(new Date().toISOString())],
    ]);
    overviewSheet['!cols'] = [{ wch: 16 }, { wch: 42 }];

    /* 学生成绩：谁交了、交了多少分、是否补交 */
    const scoreHeader = ['姓名', '学号', '提交状态', '补交', '得分', '满分', '得分率(%)', '提交时间'];
    const scoreRows: Array<Array<string | number>> = [
      scoreHeader,
      ...rows.map((row) => {
        const earned = plan.length > 0 ? scoreAgainstPlan(plan, row.grading?.items ?? []).earned : null;
        const rate =
          earned !== null && totalFullScore > 0
            ? Math.round((earned / totalFullScore) * 1000) / 10
            : null;
        return [
          row.student_name ?? '未命名学生',
          row.student_no ?? '',
          STATUS_TEXT[row.status] ?? row.status,
          row.is_late === true || lateChannel ? '补交' : '',
          round(earned ?? Number(row.earned_score ?? 0)),
          totalFullScore,
          round(rate),
          timeText(row.created_at),
        ];
      }),
    ];
    const submitted = new Set(rows.map((row) => row.student_no ?? row.student_name ?? ''));
    for (const student of roster ?? []) {
      const key = student.student_no ?? student.student_name ?? '';
      if (submitted.has(key)) continue;
      scoreRows.push([student.student_name ?? '', student.student_no ?? '', '未提交', '', '', totalFullScore, '', '']);
    }
    const scoreSheet = XLSX.utils.aoa_to_sheet(scoreRows);
    scoreSheet['!cols'] = [
      { wch: 12 },
      { wch: 16 },
      { wch: 12 },
      { wch: 8 },
      { wch: 8 },
      { wch: 8 },
      { wch: 12 },
      { wch: 20 },
    ];

    /* 逐题分析：得分率、未作答、未提交、主要错因 */
    const questionRows: Array<Array<string | number>> = [
      ['题号', '满分', '已交人数', '提交率(%)', '平均得分', '平均得分率(%)', '未作答', '未提交', '错误率(%)', '主要错因'],
    ];
    for (const question of overall.questions) {
      questionRows.push([
        question.no,
        round(question.fullScore),
        question.submittedCount,
        round(question.submittedRate),
        round(question.attempts > 0 ? question.totalScore / question.attempts : null),
        round(question.averageRate),
        question.blankCount,
        question.unsubmittedCount,
        round(question.wrongRate),
        question.topErrors.map((item) => `${item.label}（${item.count}人）`).join('；'),
      ]);
    }
    const questionSheet = XLSX.utils.aoa_to_sheet(questionRows);
    questionSheet['!cols'] = [
      { wch: 8 },
      { wch: 8 },
      { wch: 10 },
      { wch: 12 },
      { wch: 10 },
      { wch: 14 },
      { wch: 8 },
      { wch: 8 },
      { wch: 10 },
      { wch: 46 },
    ];

    /* 逐题错因明细：错因占比，便于定位共性弱点 */
    const errorRows: Array<Array<string | number>> = [['题号', '错因', '人数', '占本题错因(%)']];
    for (const question of overall.questions) {
      const total = question.topErrors.reduce((sum, item) => sum + item.count, 0);
      for (const item of question.topErrors) {
        errorRows.push([
          question.no,
          item.label,
          item.count,
          total > 0 ? round((item.count / total) * 100) : '',
        ]);
      }
    }
    const errorSheet = XLSX.utils.aoa_to_sheet(errorRows);
    errorSheet['!cols'] = [{ wch: 8 }, { wch: 40 }, { wch: 8 }, { wch: 16 }];

    /* 学生逐题得分：一行一个学生，一列一道题 */
    const matrixHeader = ['姓名', '学号', ...plan.map((question) => `第${question.no}题`), '总分', '满分'];
    const matrix: Array<Array<string | number>> = [matrixHeader];
    for (const row of rows) {
      const byNo = new Map<string, number>();
      for (const item of row.grading?.items ?? []) {
        const key = String(item.no).replace(/[()（）\s]/g, '');
        byNo.set(key, Math.round((Number(item.score) || 0) * 100) / 100);
      }
      const settled = scoreAgainstPlan(plan, row.grading?.items ?? []);
      matrix.push([
        row.student_name ?? '未命名学生',
        row.student_no ?? '',
        ...plan.map((question) => {
          const key = String(question.no).replace(/[()（）\s]/g, '');
          return byNo.get(key) ?? 0;
        }),
        Math.round(settled.earned * 100) / 100,
        totalFullScore,
      ]);
    }
    const matrixSheet = XLSX.utils.aoa_to_sheet(matrix);
    matrixSheet['!cols'] = [
      { wch: 12 },
      { wch: 16 },
      ...plan.map(() => ({ wch: 10 })),
      { wch: 8 },
      { wch: 8 },
    ];

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, overviewSheet, '作业概览');
    XLSX.utils.book_append_sheet(workbook, scoreSheet, '学生成绩');
    XLSX.utils.book_append_sheet(workbook, questionSheet, '逐题分析');
    XLSX.utils.book_append_sheet(workbook, errorSheet, '逐题错因');
    XLSX.utils.book_append_sheet(workbook, matrixSheet, '学生逐题得分');

    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const filename = `${assignment.title ?? '作业'}分析.xlsx`.replace(/[/\\?*[\]:]/g, '_');
    log('info', 'assignment_export', { assignmentId: id, rows: rows.length, questions: plan.length });

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="analysis.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'Cache-Control': 'no-store',
      },
    });
  },
);
