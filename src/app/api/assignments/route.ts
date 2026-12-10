import { NextResponse } from 'next/server';

import { dbError, getProfile, requireUser } from '@/lib/api-auth';
import { generateReferenceAnswer } from '@/lib/answer-gen';
import { autoCloseAt, classMatchKey, courseKeyOf } from '@/lib/course-close';
import { MAX_DOCUMENTS, parseDocumentTexts } from '@/lib/documents';
import { withApiLogging } from '@/lib/logger';
import { createShortCode } from '@/lib/short-code';
import { decodeSubmissionRow, sameBatch, type PackedRow } from '@/lib/submission-codec';
import {
  planForAssignment,
  resolveQuestionPlan,
  scoreAgainstPlan,
} from '@/lib/question-plan';
import type { GradingPayload } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** 发布作业可能触发题目/答案文档解析，放宽到 5 分钟 */
export const maxDuration = 300;

const MAX_REFERENCE_CHARS = 20000;

interface AssignmentRow {
  id: string;
  title: string;
  description: string | null;
  question_file_ids: string[];
  question_text: string | null;
  /** 发布作业时确定的题目分值清单（满分口径来源） */
  question_plan?: Array<{ no: string; fullScore: number }> | null;
  answer_text: string | null;
  answer_file_ids: string[];
  course_id: string | null;
  course_name: string | null;
  start_at: string | null;
  due_at: string | null;
  /** 教师手动结束作业的时间，为空表示没结过 */
  ended_at?: string | null;
  /** 是否开放补交：开放过补交的作业，通道内收到的提交都算补交 */
  allow_late?: boolean;
  /** 只接收图片作答：勾选后学生只能交图片，不能交文档或纯文字 */
  image_only?: boolean;
  /** 作业短码：站内信入口 ?a=<code> 用它定位作业 */
  short_code?: string | null;
  created_at: string;
}

interface SubmissionLite {
  id: string;
  assignment_id: string;
  student_id: string;
  student_name: string | null;
  student_no: string | null;
  /** 学生超星 id：打回后发学习通站内信用 */
  student_cxid?: string | null;
  status: string;
  total_questions: number;
  correct_count: number;
  earned_score: string | null;
  full_score: string | null;
  created_at: string;
  /** 截止之后补交的记录 */
  is_late?: boolean;
  /** 学生自己的批改结果：用于按整份作业重新结算得分 */
  grading?: GradingPayload | null;
  grading_packed?: string | null;
}

/** 默认作业时间窗：开始时间起 24 小时 */
const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** 宽松时间解析：空值/非法值返回 null，交由调用方取默认值 */
function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function rate(earned: string | null, full: string | null): number | null {
  const earnedNum = earned === null ? NaN : Number(earned);
  const fullNum = full === null ? NaN : Number(full);
  if (!Number.isFinite(earnedNum) || !Number.isFinite(fullNum) || fullNum <= 0) return null;
  return Math.round((earnedNum / fullNum) * 1000) / 10;
}

/** 参考答案公开条件：截止时间已过（未设截止视为不公开） */
function isAnswerPublished(dueAt: string | null): boolean {
  if (!dueAt) return false;
  const date = new Date(dueAt);
  return !Number.isNaN(date.getTime()) && date.getTime() <= Date.now();
}

/** GET /api/assignments — 教师看自己发布的作业（含提交统计），学生看可见作业（含我的提交） */
export const GET = withApiLogging('assignments', async (request) => {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  const profile = await getProfile(supabase, userId);
  const role = profile?.role === 'teacher' ? 'teacher' : 'student';

  // 学生切换老师时按 teacher_id 过滤，教师端始终看自己的全部作业
  const teacherFilter = new URL(request.url).searchParams.get('teacherId')?.trim() ?? '';

  let assignmentQuery = supabase
    .from('assignments')
    .select(
      'id, title, description, question_file_ids, question_text, question_plan, answer_text, answer_file_ids, course_id, course_name, start_at, due_at, allow_resubmit, allow_late, image_only, ended_at, short_code, created_at, teacher_id',
    )
    .order('created_at', { ascending: false })
    .limit(100);

  if (role === 'student' && teacherFilter) {
    assignmentQuery = assignmentQuery.eq('teacher_id', teacherFilter);
  }

  const { data: assignments, error } = await assignmentQuery;
  if (error) return dbError('读取作业列表', error);

  const all = (assignments ?? []) as (AssignmentRow & { teacher_id: string })[];

  /*
   * 学生可见性：只看自己所属课程的作业；名单未填课程或作业未分类时不过滤（兼容历史数据）。
   * 同时收集「已结课课程」：结课班级的学生不再收到该课程的新作业，
   * 但结课前已交过的作业仍保留（方便查成绩）。
   */
  let list = all;
  /** 我在每门课（教师 + 课程）里的可见性上下文：加入时间与该班是否已结课 */
  const visibility = new Map<string, { joinedAt: number; closed: boolean }>();
  const rosterTeachersWithCourse = new Set<string>();
  if (role === 'student') {
    const { data: myRoster } = await supabase
      .from('students')
      .select('teacher_id, course_id, course_name, class_name, course_left, created_at, joined_at')
      .eq('user_id', userId);

    const roster = (myRoster ?? []) as Array<{
      teacher_id: string;
      course_id: string | null;
      course_name: string | null;
      class_name: string | null;
      course_left: boolean | null;
      created_at: string;
      joined_at: string | null;
    }>;

    const teacherIds = Array.from(new Set(roster.map((row) => row.teacher_id)));
    const { data: courseRows } = teacherIds.length
      ? await supabase
          .from('teacher_courses')
          .select('teacher_id, course_key, class_name, first_seen_at, closed_at')
          .in('teacher_id', teacherIds)
      : {
          data: [] as Array<{
            teacher_id: string;
            course_key: string;
            class_name: string | null;
            first_seen_at: string;
            closed_at: string | null;
          }>,
        };

    // 已结课的班级（老师手动结课，或班级首次导入满 6 个月自动结课，与学生端同一口径）
    const now = Date.now();
    const closedClasses = new Set<string>();
    for (const row of (courseRows ?? []) as Array<{
      teacher_id: string;
      course_key: string;
      class_name: string | null;
      first_seen_at: string;
      closed_at: string | null;
    }>) {
      const closed = Boolean(row.closed_at) || autoCloseAt(row.first_seen_at).getTime() <= now;
      if (!closed) continue;
      closedClasses.add(
        `${row.teacher_id}\u0000${classMatchKey(row.course_key, (row.class_name ?? '').trim())}`,
      );
    }

    for (const row of roster) {
      const courseKey = courseKeyOf(row.course_id, row.course_name);
      if (!courseKey) continue;
      rosterTeachersWithCourse.add(row.teacher_id);
      const className = (row.class_name ?? '').trim();
      const joinedAt = new Date(row.joined_at ?? row.created_at).getTime();
      /*
       * 结课口径以「个人」为准：
       * - course_left = true：这名学生已结课（班级结课时批量置位，或教师单独结课）；
       * - course_left = false：教师明确把他加回课程，即使所在班级还挂着结课状态也照常收作业；
       * - course_left = null：老数据从来没写过标记，回落到班级结课 / 到期自动结课。
       */
      const closed =
        row.course_left === true ||
        (row.course_left !== false &&
          closedClasses.has(`${row.teacher_id}\u0000${classMatchKey(courseKey, className)}`));
      const key = `${row.teacher_id}\u0000${courseKey}`;
      const prev = visibility.get(key);
      visibility.set(key, {
        joinedAt: prev ? Math.min(prev.joinedAt, joinedAt) : joinedAt,
        closed: (prev?.closed ?? false) || closed,
      });
    }

    list = all.filter((assignment) => {
      // 名单里没有课程信息时不做课程限制（兼容历史数据）
      if (!rosterTeachersWithCourse.has(assignment.teacher_id)) return true;
      const courseKey = courseKeyOf(assignment.course_id, assignment.course_name);
      if (!courseKey) return true;
      return visibility.has(`${assignment.teacher_id}\u0000${courseKey}`);
    });
  }

  const ids = list.map((item) => item.id);

  if (ids.length === 0) {
    return NextResponse.json({ role, assignments: [] });
  }

  const { data: submissions, error: submissionError } = await supabase
    .from('submissions')
    .select(
      'id, assignment_id, student_id, student_name, student_no, student_cxid, status, total_questions, correct_count, earned_score, full_score, grading, grading_packed, is_late, created_at',
    )
    .in('assignment_id', ids);
  if (submissionError) return dbError('读取提交记录', submissionError);

  /*
   * 打回 = 这次算没交：历史数据里残留的 returned 记录不再计入提交，
   * 统计与名单里都当「未提交」处理。
   */
  const rows = ((submissions ?? []) as SubmissionLite[]).filter(
    (row) => row.status !== 'returned',
  );

  if (role === 'teacher') {
    // 应提交人数按「作业所属课程」的名单人数统计：
    // 名单里没有该课程的学生时，不能把其它课程的人数算成本作业的分母。
    // 已随班级结课退出的学生、以及作业发布之后才加入课程的学生都不需要交这份作业。
    const { data: roster, error: rosterError } = await supabase
      .from('students')
      .select('course_id, course_name, course_left, created_at, joined_at')
      .eq('teacher_id', userId);
    if (rosterError) return dbError('读取班级名单', rosterError);

    const rosterRows = (roster ?? []) as Array<{
      course_id: string | null;
      course_name: string | null;
      course_left: boolean | null;
      created_at: string;
      joined_at: string | null;
    }>;

    let rosterTotal = 0;
    for (const row of rosterRows) {
      if (row.course_left === true) continue;
      rosterTotal += 1;
    }

    const result = list.map((assignment) => {
      const related = rows.filter((row) => row.assignment_id === assignment.id);
      const graded = related.filter((row) => row.status === 'graded');
      const rates = graded
        .map((row) => rate(row.earned_score, row.full_score))
        .filter((value): value is number => value !== null);
      const avgRate = rates.length
        ? Math.round((rates.reduce((sum, value) => sum + value, 0) / rates.length) * 10) / 10
        : null;
      const courseKey = courseKeyOf(assignment.course_id, assignment.course_name);
      const publishedAt = new Date(assignment.created_at).getTime();
      const studentCount = rosterRows.filter((row) => {
        if (row.course_left === true) return false;
        if (courseKey) {
          const rowKey = courseKeyOf(row.course_id, row.course_name);
          if (rowKey && rowKey !== courseKey) return false;
        }
        // 作业发布之后才加入的学生不在应提交名单里
        const joinedAt = new Date(row.joined_at ?? row.created_at).getTime();
        return !(Number.isFinite(publishedAt) && Number.isFinite(joinedAt) && joinedAt > publishedAt);
      }).length;
      return {
        ...assignment,
        isMine: assignment.teacher_id === userId,
        submittedCount: related.length,
        /** 照片没能自动识别、等老师人工确认的份数：作业卡片上要提示 */
        pendingReviewCount: related.filter((row) => row.status === 'needs_review').length,
        studentCount,
        avgRate,
        hasAnswer: Boolean(assignment.answer_text) || assignment.answer_file_ids.length > 0,
        hasQuestionFile: assignment.question_file_ids.length > 0,
        answerAvailable: isAnswerPublished(assignment.due_at),
      };
    });

    return NextResponse.json({ role, assignments: result });
  }

  // 学生：只暴露自己的提交摘要；答案正文到期前不下发
  const mine = rows.filter((row) => row.student_id === userId);

  /*
   * 被打回的作业：老师打回时会把那份（多半没识别出的）提交删掉，相当于这次没交，
   * 这里把打回原因带上，学生端才能看到「作业被打回、请重做」的提示。
   */
  const { data: returnRows } = await supabase
    .from('submission_returns')
    .select('assignment_id, note, created_at')
    .eq('student_id', userId)
    .is('cleared_at', null)
    .order('created_at', { ascending: false });
  const returnMap = new Map<string, { note: string; at: string }>();
  for (const row of (returnRows ?? []) as Array<{
    assignment_id: string;
    note: string | null;
    created_at: string;
  }>) {
    if (!returnMap.has(row.assignment_id)) {
      returnMap.set(row.assignment_id, { note: row.note ?? '', at: row.created_at });
    }
  }
  /*
   * 学生：班级结课后不再下发新作业（已交过的保留，成绩可查、打回也能重做）；
   * 新加入课程的学生看不到加入之前发布的作业。
   */
  const visibleList = list.filter((assignment) => {
    const key = courseKeyOf(assignment.course_id, assignment.course_name);
    if (!key) return true;
    const info = visibility.get(`${assignment.teacher_id}\u0000${key}`);
    if (!info) return true;
    const submitted = rows.some(
      (row) => row.assignment_id === assignment.id && row.student_id === userId,
    );
    if (submitted) return true;
    if (info.closed) return false;
    const publishedAt = new Date(assignment.created_at).getTime();
    if (Number.isFinite(publishedAt) && Number.isFinite(info.joinedAt) && publishedAt < info.joinedAt) {
      return false;
    }
    return true;
  });

  const result = visibleList.map((assignment) => {
    const my = mine.find((row) => row.assignment_id === assignment.id) ?? null;
    const { answer_text, answer_file_ids, question_text, ...visible } = assignment;
    void answer_text;
    void answer_file_ids;
    const answerAvailable = isAnswerPublished(assignment.due_at);
    // 题目清单按整份作业算：按「1.」「2、」大题编号切题（括号小题不算），没编号时整卷按 1 题算
    const myDecoded = my ? decodeSubmissionRow(my as SubmissionLite & PackedRow) : null;
    /* 批次校验：批改结果属于别的作业时当作没有结果，避免串到本作业的分数/逐题数据上 */
    const myRow = myDecoded
      ? { ...myDecoded, grading: sameBatch(myDecoded.grading, assignment.id) }
      : null;
    const plan = myRow ? planForAssignment(assignment) : [];
    const settled =
      myRow && plan.length > 0 ? scoreAgainstPlan(plan, myRow.grading?.items ?? []) : null;
    return {
      ...visible,
      question_text,
      questionPlan: plan,
      totalFullScore: plan.reduce((sum, item) => sum + item.fullScore, 0),
      hasAnswer: Boolean(answer_text) || answer_file_ids.length > 0,
      answerAvailable,
      /** 老师把这份作业打回时的提示（没有打回为 null） */
      returnedNote: returnMap.get(assignment.id) ?? null,
      mySubmission: my
        ? {
            id: my.id,
            status: my.status,
            earned_score: settled ? String(settled.earned) : my.earned_score,
            full_score: settled ? String(settled.full) : my.full_score,
            total_questions: plan.length > 0 ? plan.length : my.total_questions,
            answered_questions: settled?.answered ?? 0,
            correct_count: my.correct_count,
            created_at: my.created_at,
            is_late: my.is_late === true || assignment.allow_late === true,
          }
        : null,
    };
  });

  return NextResponse.json({ role, assignments: result });
});

/** 从请求体取 fileId 列表：去空、去重、截断 */
function toIdList(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  const cleaned = value
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    .map((id) => id.trim());
  return Array.from(new Set(cleaned)).slice(0, limit);
}

/**
 * POST /api/assignments — 教师发布作业
 *
 * 题目与参考答案分开存储：
 * - 题目：description（手写题目，支持 $LaTeX$）+ question_file_ids（题目文档）+ question_text（文档解析正文）
 * - 答案：answer_text（手写标准答案 + 答案文档解析正文）+ answer_file_ids
 * 答案仅用于批改评分，截止时间过后才对学生公开。
 */
export const POST = withApiLogging('assignments', async (request) => {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  const profile = await getProfile(supabase, userId);
  if (!profile || profile.role !== 'teacher') {
    return NextResponse.json({ error: '只有教师账号可以发布作业' }, { status: 403 });
  }

  const body = (await request.json().catch(() => ({}))) as {
    title?: unknown;
    description?: unknown;
    questionFileIds?: unknown;
    answerText?: unknown;
    answerFileIds?: unknown;
    courseId?: unknown;
    courseName?: unknown;
    startAt?: unknown;
    dueAt?: unknown;
    allowImageOnly?: unknown;
    allowResubmit?: unknown;
    /** 上传文档后前端已经识别出的题目原文：发布时直接沿用，不再重解析一遍 */
    questionText?: unknown;
    /** 上传文档后前端已经识别出的答案原文 */
    answerDocText?: unknown;
  };
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title) {
    return NextResponse.json({ error: '请填写作业标题' }, { status: 400 });
  }

  // 课程：学习通课程用 courseId 作为稳定标识；手填课程用名称生成稳定的 slug，避免同名课程重复
  // 课程为必填项：学生端按课程过滤作业，缺课程会导致学生看不到作业
  const courseName = typeof body.courseName === 'string' ? body.courseName.trim().slice(0, 80) : '';
  const rawCourseId = typeof body.courseId === 'string' ? body.courseId.trim().slice(0, 64) : '';
  if (!courseName) {
    return NextResponse.json(
      { error: '请选择课程：从「我教的课程」中选一门，或手动填写课程名' },
      { status: 400 },
    );
  }
  const courseId = rawCourseId || `manual:${courseName}`;

  // 作业内容是题目本体，允许写 $LaTeX$ 公式，放宽到 2000 字
  const description =
    typeof body.description === 'string' ? body.description.trim().slice(0, 2000) : '';
  const questionFileIds = toIdList(body.questionFileIds, MAX_DOCUMENTS);
  const answerFileIds = toIdList(body.answerFileIds, MAX_DOCUMENTS);
  const answerText =
    typeof body.answerText === 'string' ? body.answerText.trim().slice(0, 8000) : '';

  /*
   * 上传文档后前端已经识别过一遍（识别结果按题号展示给老师看），
   * 发布时把这份原文一起带回来：既省掉再解析一轮的等待，也保证老师看到的题目和入库的完全一致。
   */
  const providedQuestionText =
    typeof body.questionText === 'string' ? body.questionText.trim().slice(0, MAX_REFERENCE_CHARS) : '';
  const providedAnswerDocText =
    typeof body.answerDocText === 'string'
      ? body.answerDocText.trim().slice(0, MAX_REFERENCE_CHARS)
      : '';

  if (!description && questionFileIds.length === 0) {
    return NextResponse.json(
      { error: '请填写题目内容或上传题目文档，学生需要知道做什么题' },
      { status: 400 },
    );
  }

  const startAt = parseDate(body.startAt) ?? new Date();
  // 未指定截止时间时默认「开始时间 + 24 小时」，与界面默认值保持一致
  const dueAt = parseDate(body.dueAt) ?? new Date(startAt.getTime() + DEFAULT_WINDOW_MS);
  if (dueAt.getTime() <= startAt.getTime()) {
    return NextResponse.json({ error: '截止时间需要晚于开始时间' }, { status: 400 });
  }

  // 题目文档与答案文档并行解析，互不混用：串行等待会让发布按钮多转一整轮
  const [questionParse, answerParse] = await Promise.allSettled([
    !providedQuestionText && questionFileIds.length > 0
      ? parseDocumentTexts(questionFileIds, { asQuestion: true })
      : Promise.resolve(''),
    !providedAnswerDocText && answerFileIds.length > 0
      ? parseDocumentTexts(answerFileIds)
      : Promise.resolve(''),
  ]);

  let questionText = providedQuestionText;
  if (!questionText && questionFileIds.length > 0) {
    if (questionParse.status === 'rejected') {
      const reason = questionParse.reason;
      return NextResponse.json(
        {
          error: `题目文档解析失败：${
            reason instanceof Error ? reason.message : '请换一份文档重试'
          }`,
        },
        { status: 502 },
      );
    }
    questionText = questionParse.value;
    if (!questionText) {
      return NextResponse.json(
        { error: '题目文档里没有解析出可用文字，请确认文档内容或改用手写题目' },
        { status: 422 },
      );
    }
  }

  let answerDocText = providedAnswerDocText;
  if (!answerDocText && answerFileIds.length > 0) {
    if (answerParse.status === 'rejected') {
      const reason = answerParse.reason;
      return NextResponse.json(
        {
          error: `答案文档解析失败：${
            reason instanceof Error ? reason.message : '请换一份文档重试'
          }`,
        },
        { status: 502 },
      );
    }
    answerDocText = answerParse.value;
    if (!answerDocText) {
      return NextResponse.json(
        { error: '答案文档里没有解析出可用文字，请确认文档内容或改用手写答案' },
        { status: 422 },
      );
    }
  }

  let referenceAnswer = [answerText, answerDocText]
    .filter(Boolean)
    .join('\n\n---\n\n')
    .slice(0, MAX_REFERENCE_CHARS);

  // 教师既没写答案也没上传答案文档：用大模型按题目生成参考答案，保证批改有评分依据
  let answerGenerated = false;
  if (!referenceAnswer) {
    const generated = await generateReferenceAnswer({
      title,
      description,
      questionText,
      courseName,
    });
    if (generated) {
      referenceAnswer = generated.slice(0, MAX_REFERENCE_CHARS);
      answerGenerated = true;
    }
  }

  /* 站内信入口短码：6 位随机码，撞上了就换一个 */
  let shortCode = createShortCode();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { data: taken } = await supabase
      .from('assignments')
      .select('id')
      .eq('short_code', shortCode)
      .limit(1);
    if (!taken || taken.length === 0) break;
    shortCode = createShortCode();
  }

  /* 发布时就把题目分值清单定点落库：批改、逐题统计、得分分布都以它为准。
     答案（评分标准）里写了分数划分时就按答案的总分来定，没写才按题目分值 / 默认 100 分 */
  const questionPlan = resolveQuestionPlan([description, questionText], [], [referenceAnswer]);

  const { data, error } = await supabase
    .from('assignments')
    .insert({
      teacher_id: userId,
      title: title.slice(0, 80),
      description: description || null,
      question_file_ids: questionFileIds,
      question_text: questionText || null,
      question_plan: questionPlan,
      answer_text: referenceAnswer || null,
      answer_file_ids: answerFileIds,
      course_id: courseId || null,
      course_name: courseName || null,
      start_at: startAt.toISOString(),
      due_at: dueAt.toISOString(),
      // 只有教师明确勾选「允许重新提交」才放开；默认关闭，避免学生反复覆盖已批改的结果
      allow_resubmit: body.allowResubmit === true,
      // 只接收图片作答：勾选后学生端只能交图片
      image_only: body.allowImageOnly === true,
      short_code: shortCode,
    })
    .select(
      'id, title, description, question_file_ids, question_text, answer_text, answer_file_ids, course_id, course_name, start_at, due_at, allow_resubmit, image_only, short_code, created_at',
    )
    .maybeSingle();
  if (error) return dbError('发布作业', error);

  return NextResponse.json({ assignment: data, answerGenerated }, { status: 201 });
});
