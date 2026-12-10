import { NextResponse } from 'next/server';
import { Config, LLMClient, StorageClient } from 'coder-coding-dev-sdk';
import type { ContentPart, Message } from 'coder-coding-dev-sdk';

import { dbError, getProfile, requireUser } from '@/lib/api-auth';
import {
  applyAssignmentStems,
  describeMismatch,
  judgeAssignmentMatch,
} from '@/lib/assignment-match';
import type { AssignmentMatch } from '@/lib/assignment-match';
import { MAX_DOCUMENTS, parseDocumentTexts } from '@/lib/documents';
import {
  ANSWER_MATCH_SYSTEM_PROMPT,
  GRADING_SYSTEM_PROMPT,
  RECOGNITION_SYSTEM_PROMPT,
  REFERENCE_REVIEW_SYSTEM_PROMPT,
  TEXT_RECOGNITION_SYSTEM_PROMPT,
  buildAnswerMatchPrompt,
  buildGradingPrompt,
  buildReferenceReviewPrompt,
  buildTextRecognitionPrompt,
  buildZeroGrading,
  enforceCorrectScores,
  fillMissingGradingItems,
  matchesByText,
  mergeGradingByMatched,
  normalizeGrading,
  normalizeRecognition,
  parseJsonLoose,
  parseMatchedNos,
  summarizeScores,
} from '@/lib/grading';
import { log, requestIdOf, withApiLogging } from '@/lib/logger';
import {
  alignItemsToPlan,
  alignQuestionsToPlan,
  planForAssignment,
  planTotalScore,
  reconcilePlanWithItems,
} from '@/lib/question-plan';
import { sseResponse } from '@/lib/sse';
import { packJson, packText, unpackText } from '@/lib/submission-codec';
import type {
  GradeStreamEvent,
  GradingPayload,
  RecognitionPayload,
  RecognizedQuestion,
  SubmissionRecord,
} from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const MAX_IMAGES = 4;
const MAX_ANSWER_CHARS = 8000;
const SUBJECT = '高等数学';

interface GradeBody {
  assignmentId?: unknown;
  fileIds?: unknown;
  documentFileIds?: unknown;
  answerText?: unknown;
  /** 教师重新批改：原提交记录 id，材料与身份都取自这条记录 */
  submissionId?: unknown;
}

/** 从请求体里取 fileId 列表：去空、去重、截断 */
function toIdList(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  const cleaned = value
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    .map((id) => id.trim());
  return Array.from(new Set(cleaned)).slice(0, limit);
}

/** 视觉识别：把作业照片转成结构化题目（大学数学语境，题号对齐本次作业） */
async function recognizeHomework(
  client: LLMClient,
  images: Array<{ dataUri: string }>,
  options: { teacherContent?: string; planNos?: string[] } = {},
): Promise<RecognitionPayload> {
  const planNos = (options.planNos ?? []).map((no) => no.trim()).filter(Boolean);
  const teacher = (options.teacherContent ?? '').trim().slice(0, 4000);
  const parts: ContentPart[] = [
    {
      type: 'text',
      text: [
        `这是同一份大学数学作业的 ${images.length} 张照片，请按顺序识别全部题目并输出约定的 JSON。`,
        planNos.length > 0
          ? `本次作业的题目编号依次是：${planNos.join('、')}。识别出的题号必须严格落在这个清单里；清单外的括号编号（如 (1)(2)）属于该题的小题，合并进所属题目的 answer，不得单独成题。`
          : '',
        teacher
          ? `本次作业的题目原文如下，只用于比对照片是不是这份作业，不要据此补题或多写学生作答：\n${teacher}`
          : '',
        '照片清晰时，不论内容是否与本次作业一致，都必须逐题如实转写：即使明显是别的作业（交错了作业、课程对不上、题数不同），也要照常把照片里的题目与作答输出到 questions，并把 blur 置为 false。只有照片本身模糊到看不清字，才把 readable 置为 false、blur 置为 true，并在 readable_note 写明看不清的原因。',
      ]
        .filter(Boolean)
        .join('\n\n'),
    },
    ...images.map((image) => ({
      type: 'image_url' as const,
      image_url: { url: image.dataUri, detail: 'high' as const },
    })),
  ];

  const messages: Message[] = [
    { role: 'system', content: RECOGNITION_SYSTEM_PROMPT },
    { role: 'user', content: parts },
  ];

  const response = await client.invoke(messages, { temperature: 0.1, maxTokens: 4000 });
  const parsed = parseJsonLoose<unknown>(response.content);

  if (!parsed) {
    throw new Error('作业识别失败：模型未返回可解析的结构化结果');
  }
  return normalizeRecognition(parsed);
}

/** 文本识别：把文档正文 / 学生文字作答整理成结构化题目 */
async function recognizeFromText(
  client: LLMClient,
  options: { teacherContent?: string; studentText: string; sourceLabel: string },
): Promise<RecognitionPayload> {
  const messages: Message[] = [
    { role: 'system', content: TEXT_RECOGNITION_SYSTEM_PROMPT },
    { role: 'user', content: buildTextRecognitionPrompt(options) },
  ];

  const response = await client.invoke(messages, { temperature: 0.1, maxTokens: 4000 });
  const parsed = parseJsonLoose<unknown>(response.content);

  if (!parsed) {
    throw new Error('作业文本识别失败：模型未返回可解析的结构化结果');
  }
  return normalizeRecognition(parsed);
}

/**
 * 合并「照片识别」与「文档/文字识别」两份结果：以照片识别的题号为骨架，
 * 把文本来源的作答补充进来，文本里多出来的题目追加到末尾。
 */
function mergeRecognition(
  base: RecognitionPayload,
  extra: RecognitionPayload,
): RecognitionPayload {
  if (base.questions.length === 0) {
    return { ...extra, title: base.title || extra.title };
  }

  const merged = base.questions.map((question) => {
    const match = extra.questions.find((item) => item.no === question.no);
    if (!match) return question;
    const answer = [question.answer, match.answer]
      .map((value) => (value ?? '').trim())
      .filter(Boolean)
      .join('\n\n');
    return {
      ...question,
      stem: question.stem || match.stem,
      answer: answer || question.answer,
      full_score: question.full_score || match.full_score,
    };
  });

  const extraOnly = extra.questions.filter(
    (item) => !base.questions.some((question) => question.no === item.no),
  );

  return {
    ...base,
    readable: base.readable,
    readable_note: base.readable_note || extra.readable_note,
    questions: [...merged, ...extraOnly],
  };
}

/**
 * 校对参考答案：独立重算，纠正文档解析时漏写的负号等符号。
 * 失败时返回空结果，主流程沿用原始参考答案，不阻断批改。
 */
async function reviewReferenceAnswer(
  teacherContent: string,
  referenceAnswer: string,
): Promise<{ corrected: string; issues: string[] }> {
  try {
    // 与识别阶段并发，用独立客户端避免相互干扰
    const reviewClient = new LLMClient(new Config());
    const reviewed = await reviewClient.invoke(
      [
        { role: 'system', content: REFERENCE_REVIEW_SYSTEM_PROMPT },
        {
          role: 'user',
          content: buildReferenceReviewPrompt(teacherContent, referenceAnswer),
        },
      ],
      { temperature: 0, maxTokens: 2400 },
    );
    const reviewedJson = parseJsonLoose<{ corrected?: unknown; issues?: unknown }>(
      reviewed.content ?? '',
    );
    const corrected =
      typeof reviewedJson?.corrected === 'string' ? reviewedJson.corrected.trim() : '';
    const issues = Array.isArray(reviewedJson?.issues)
      ? reviewedJson.issues.filter(
          (item): item is string => typeof item === 'string' && item.trim().length > 0,
        )
      : [];
    return { corrected, issues };
  } catch {
    return { corrected: '', issues: [] };
  }
}

/**
 * 批改前先核对参考答案：本地完全一致的直接挑出，其余交给模型做等价判定。
 * 返回可以直接判满分的题号；核对失败时返回已确定的题号，主流程继续走完整批改。
 */
async function matchReferenceAnswers(
  client: LLMClient,
  recognition: RecognitionPayload,
  referenceAnswer: string,
): Promise<string[]> {
  const matched = new Set<string>();

  for (const question of recognition.questions) {
    if (question.answer.trim() && matchesByText(question.answer, referenceAnswer)) {
      matched.add(question.no);
    }
  }

  const pending = recognition.questions.filter(
    (question) => !matched.has(question.no) && question.answer.trim().length > 0,
  );
  if (pending.length === 0) return Array.from(matched);

  try {
    const response = await client.invoke(
      [
        { role: 'system', content: ANSWER_MATCH_SYSTEM_PROMPT },
        {
          role: 'user',
          content: buildAnswerMatchPrompt({ ...recognition, questions: pending }, referenceAnswer),
        },
      ],
      { temperature: 0, maxTokens: 800 },
    );
    const parsed = parseJsonLoose<unknown>(response.content);
    const validNos = new Set(recognition.questions.map((question) => question.no));
    for (const no of parseMatchedNos(parsed)) {
      if (validNos.has(no)) matched.add(no);
    }
  } catch {
    // 核对环节失败不影响批改：退回让模型完整审阅
  }

  return Array.from(matched);
}

/**
 * POST /api/submissions/grade
 * 学生提交某次作业：照片 / 文档 / 文字作答 → 识别题目 → 逐题审阅（流式） → 评分批注 → 落库。
 * 教师发布的作业内容会作为题目依据一起送进批改提示词。
 */
export const POST = withApiLogging('submission_grade', async (request) => {
  const requestId = requestIdOf(request);
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;
  const { supabase, userId } = auth.ctx;

  const body = (await request.json().catch(() => ({}))) as GradeBody;
  const assignmentId = typeof body.assignmentId === 'string' ? body.assignmentId.trim() : '';
  /** 教师重新批改时按原提交的学生身份落库；正常提交时就是当前登录的学生 */
  let studentId = userId;
  let fileIds = toIdList(body.fileIds, MAX_IMAGES);
  let documentFileIds = toIdList(body.documentFileIds, MAX_DOCUMENTS);
  let answerText =
    typeof body.answerText === 'string'
      ? body.answerText.trim().slice(0, MAX_ANSWER_CHARS)
      : '';
  /** 教师重新批改：传原提交记录 id，材料与身份都取自这条记录 */
  const regradeId = typeof body.submissionId === 'string' ? body.submissionId.trim() : '';
  let regradeLate = false;

  if (!assignmentId) {
    return NextResponse.json({ error: '缺少作业标识' }, { status: 400 });
  }
  if (!regradeId && fileIds.length === 0 && documentFileIds.length === 0 && !answerText) {
    return NextResponse.json(
      { error: '请上传作业照片、作业文档，或直接输入作答内容' },
      { status: 400 },
    );
  }

  const { data: assignment, error: assignmentError } = await supabase
    .from('assignments')
    .select(
      'id, title, description, question_text, question_plan, answer_text, due_at, allow_resubmit, allow_late, image_only, ended_at, teacher_id',
    )
    .eq('id', assignmentId)
    .maybeSingle();
  if (assignmentError) return dbError('读取作业', assignmentError);
  if (!assignment) {
    return NextResponse.json({ error: '作业不存在或无权提交' }, { status: 404 });
  }

  /**
   * 教师重新批改：老师发现某份提交的批改结果与本次作业对不上（题目与作答张冠李戴、题号错位）时，
   * 用原提交的照片 / 文档 / 文字重新跑一遍识别与批改，覆盖旧结果。
   * 身份仍是原学生，材料以原提交为准，不受「只能提交一次」与截止时间闸门限制。
   */
  if (regradeId) {
    if (assignment.teacher_id !== userId) {
      return NextResponse.json({ error: '只有发布这份作业的老师可以重新批改' }, { status: 403 });
    }
    const { data: origin, error: originError } = await supabase
      .from('submissions')
      .select(
        'id, assignment_id, student_id, image_file_ids, document_file_ids, answer_text_packed, is_late',
      )
      .eq('id', regradeId)
      .maybeSingle();
    if (originError) return dbError('读取提交记录', originError);
    if (!origin) {
      return NextResponse.json({ error: '提交记录不存在' }, { status: 404 });
    }
    if (origin.assignment_id !== assignmentId) {
      return NextResponse.json({ error: '这条提交不属于本次作业' }, { status: 400 });
    }
    studentId = String(origin.student_id);
    fileIds = (origin.image_file_ids as string[] | null) ?? [];
    documentFileIds = (origin.document_file_ids as string[] | null) ?? [];
    answerText = unpackText(origin.answer_text_packed) ?? '';
    regradeLate = origin.is_late === true;
    if (fileIds.length === 0 && documentFileIds.length === 0 && !answerText.trim()) {
      return NextResponse.json({ error: '这份提交没有可重新批改的材料' }, { status: 400 });
    }
  }

  /**
   * 只接收图片作答的作业：教师勾选后，文档与纯文字作答一律拒绝，
   * 避免学生绕过前端限制改用文档/文字提交。
   */
  if (!regradeId && assignment.image_only === true && (documentFileIds.length > 0 || answerText)) {
    return NextResponse.json(
      { error: '这份作业只接收图片作答，请拍照或上传作业照片' },
      { status: 400 },
    );
  }

  /**
   * 重新提交闸门：教师没开「允许重新提交」时，已提交的作业不能覆盖；
   * 唯一例外是被教师打回（status = returned），此时学生必须能重做。
   */
  /**
   * 提交次数闸门：每人每份作业只留一条记录。
   * 正常只允许提交一次；只有两种情况能再交——教师打开「允许重新提交」，或被教师打回重做。
   * 「延长截止」「开放补交」只放宽时间，不放宽次数，补交同样只能交一次。
   */
  const { data: existingRows, error: existingError } = await supabase
    .from('submissions')
    .select('id, status')
    .eq('assignment_id', assignmentId)
    .eq('student_id', studentId)
    .order('created_at', { ascending: true })
    .limit(1);
  if (existingError) return dbError('读取已有提交', existingError);
  const existing = (existingRows ?? [])[0] ?? null;
  if (!regradeId && existing && assignment.allow_resubmit !== true && existing.status !== 'returned') {
    return NextResponse.json(
      { error: '这份作业只能提交一次，老师没有开启重新提交；需要重做请联系老师打回' },
      { status: 409 },
    );
  }

  /*
   * 打回重做：老师打回时那份提交已经被删掉（等于没交），并留了一条打回记录。
   * 有未消掉的打回记录时，视为老师要求学生重做：截止了也放行一次，且不算补交。
   */
  const { data: returnRows } = await supabase
    .from('submission_returns')
    .select('id')
    .eq('assignment_id', assignmentId)
    .eq('student_id', studentId)
    .is('cleared_at', null)
    .limit(1);
  const askedRedo = (returnRows ?? []).length > 0;

  /**
   * 结束闸门：老师可以不等截止时间就提前结束本次作业（ended_at），
   * 结束后一律不再接收提交，除非老师重新开放。
   */
  if (!regradeId && assignment.ended_at) {
    return NextResponse.json(
      { error: '这份作业已由老师结束，不能再提交；需要补交请联系老师重新开放' },
      { status: 409 },
    );
  }

  /**
   * 截止闸门：过了截止时间默认不再收提交，只有教师开放「补交」才放行；
   * 这段时间进来的提交会记为补交，教师端能直接看出哪些是补交的。
   * 老师打回要求重做的（askedRedo）不受截止限制，也不算补交。
   */
  const dueTime = assignment.due_at ? new Date(assignment.due_at).getTime() : Number.NaN;
  const pastDue = Number.isFinite(dueTime) && dueTime < Date.now();
  if (!regradeId && pastDue && assignment.allow_late !== true && !askedRedo) {
    return NextResponse.json(
      { error: '这份作业已截止，老师还没有开放补交；需要补交请联系老师' },
      { status: 409 },
    );
  }
  /**
   * 补交标记：截止之后交的算补交；教师开放过补交通道后的提交同样算补交
   * （开放补交时会把「补交开放到」时间写进截止时间，只看当前时间会漏标）。
   * 教师重新批改沿用原提交的补交标记，不能因为「现在已过截止」把正常提交改成补交。
   */
  const isLate = regradeId ? regradeLate : !askedRedo && (pastDue || assignment.allow_late === true);

  // 题目依据 = 教师手写题目 + 题目文档解析正文；参考答案只进批改提示词，不回传前端
  const teacherContent = [assignment.description, assignment.question_text]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join('\n\n---\n\n');
  const referenceAnswer =
    typeof assignment.answer_text === 'string' ? assignment.answer_text : '';

  /**
   * 本次作业的题目清单：识别与批改都以它为准。
   * 批次隔离的关键——识别出的题号必须落在这份清单上，不能拿上一次作业的题号顺序硬套。
   * 满分口径同样以发布作业时确定的分值为准，只有发布时没写分值才按整卷 100 分算。
   */
  const plan = planForAssignment(assignment);
  const planNos = plan.map((question) => question.no);
  const profile = await getProfile(supabase, studentId);

  return sseResponse<GradeStreamEvent>(request, async (send) => {
    const startedAt = Date.now();

    /* ---------- 阶段一：识别（照片 / 文档 / 文字） ---------- */
    send({ type: 'stage', stage: 'recognize', status: 'running' });

    const client = new LLMClient(new Config());
    const sourceNotes: string[] = [];
    let recognition: RecognitionPayload | null = null;

    /**
     * 参考答案校对只依赖教师内容与参考答案，跟照片识别互不依赖：
     * 一开始就并行启动，识别结束后直接取结果，省掉一整次模型调用的等待。
     */
    const reviewAnswerPromise = referenceAnswer.trim()
      ? reviewReferenceAnswer(teacherContent, referenceAnswer)
      : Promise.resolve({ corrected: '', issues: [] as string[] });

    // 文档解析与照片识别互不依赖：先并行启动，稍后再取结果，省掉一段串行等待
    if (documentFileIds.length > 0) {
      send({
        type: 'stage',
        stage: 'recognize',
        status: 'running',
        note: `正在解析 ${documentFileIds.length} 份文档（含公式）…`,
      });
    }
    const documentPromise =
      documentFileIds.length > 0 ? parseDocumentTexts(documentFileIds) : Promise.resolve('');

    if (fileIds.length > 0) {
      const storage = new StorageClient(new Config());
      const images = await Promise.all(
        fileIds.map(async (fileId) => {
          const [buffer, meta] = await Promise.all([
            storage.readFile({ fileId }),
            storage.getFile({ fileId, expiresInSeconds: 600 }),
          ]);
          const mime = meta.contentType || 'image/jpeg';
          return { dataUri: `data:${mime};base64,${buffer.toString('base64')}` };
        }),
      );

      if (images.some((image) => image.dataUri.length > 12 * 1024 * 1024)) {
        throw new Error('照片体积过大，请压缩后重试');
      }

      recognition = await recognizeHomework(client, images, { teacherContent, planNos });
      sourceNotes.push(`${images.length} 张照片`);
    }

    const textParts: string[] = [];
    /** 文档解析正文：除了拿去识别，也存下来给教师端展示「学生到底交了什么」 */
    let documentText = '';

    if (documentFileIds.length > 0) {
      documentText = await documentPromise;
      if (!documentText) {
        throw new Error('文档里没有解析出可用内容，请确认上传的是作业文档');
      }
      textParts.push(`【文档解析正文】\n${documentText}`);
      sourceNotes.push(`${documentFileIds.length} 份文档`);
    }

    if (answerText) {
      textParts.push(`【学生文字作答】\n${answerText}`);
      sourceNotes.push('文字作答');
    }

    if (textParts.length > 0) {
      const textRecognition = await recognizeFromText(client, {
        teacherContent,
        studentText: textParts.join('\n\n'),
        sourceLabel: sourceNotes.join(' / '),
      });
      recognition = recognition ? mergeRecognition(recognition, textRecognition) : textRecognition;
    }

    if (!recognition) {
      throw new Error('没有可批改的内容，请上传作业照片、文档或输入作答');
    }

    recognition.subject = SUBJECT;
    /*
     * 存下学生提交的原始材料（文档解析正文 / 文字作答原文）：
     * 教师端顶部要看到「学生交的到底是什么」，图片看图片，文字看文字，文档看解析正文 + 原文档。
     */
    /*
     * 存下文档解析正文：教师端顶部要看到「学生交的到底是什么」——
     * 图片看图片、文字看文字原文、文档看解析正文 + 原文档。
     */
    if (documentText.trim()) recognition.source_text = documentText.trim();

    /**
     * 作业批次与题目数量对齐（关键）：
     * 发布几道题就批改几道题——学生多交的题直接丢弃，不参与批改、不进报告；
     * 题号对得上的按清单位置就位，对不上的按学生作答顺序补位，作答区域跟着一起搬过去，
     * 所以「学生交来的第一题」会连同它自己的截图落在报告的第 1 题里，不会错配。
     */
    if (plan.length > 0 && recognition.questions.length > 0) {
      const recognizedCount = recognition.questions.length;
      recognition.questions = alignQuestionsToPlan(plan, recognition.questions);
      if (recognizedCount > plan.length) {
        sourceNotes.push(
          `学生交了 ${recognizedCount} 题、本次作业 ${plan.length} 题，只批改前 ${plan.length} 题`,
        );
      } else if (recognizedCount < plan.length) {
        sourceNotes.push(`学生交了 ${recognizedCount} 题，已按本次作业 ${plan.length} 题逐题列出`);
      }
    }

    /*
     * 题干锁定（关键）：题干一律取本次作业原文里对应题号的段落，学生照片里抄的题不进「题干」位。
     * 否则学生交错作业时，提示词里会同时出现两套互相矛盾的题干，
     * 模型就会把「本次作业的题目」说成「学生作答内容」，批改结论张冠李戴。
     */
    if (teacherContent.trim()) {
      recognition.questions = applyAssignmentStems(recognition.questions, teacherContent);
    }

    /*
     * 「看不清」与「内容不符」分开处理：
     * - 照片模糊到看不清（blur，或说明里写了模糊/反光/遮挡）：仍按「待老师确认」收下，原图留给老师判断；
     * - 照片清晰、只是内容与本次作业不是同一份（交了别的作业、课程对不上）：按本次作业的题目清单
     *   逐题记 0 分，直接批改入档，不再丢给老师人工确认。
     */
    const blurred =
      recognition.blur === true ||
      (!recognition.readable && /模糊|不清|看不清|反光|遮挡|曝光/.test(recognition.readable_note));

    let zeroGrading: GradingPayload | null = null;

    if (!blurred && (!recognition.readable || recognition.questions.length === 0)) {
      const fallbackPlan = plan.length > 0 ? plan : [{ no: '1', fullScore: 100 }];
      recognition.questions = fallbackPlan.map((item) => ({
        no: item.no,
        stem: '',
        answer: '',
        full_score: item.fullScore,
      }));
      zeroGrading = buildZeroGrading(fallbackPlan, recognition.readable_note);
      recognition.readable = true;
      recognition.readable_note = '';
      sourceNotes.push('内容与本次作业不符，按本次作业题目逐题记 0 分');
    }

    if (blurred && (!recognition.readable || recognition.questions.length === 0)) {
      /*
       * 模糊 / 识别不出：不让学生反复重拍。
       * 先按「已提交」收下（status = needs_review），原图留给教师人工确认：
       * 教师看得清就直接补分，看不清就整份打回重做。
       */
      const note = recognition.readable
        ? '没有识别到题目，已转老师人工确认'
        : recognition.readable_note || '照片模糊，无法自动识别，已转老师人工确认';

      const { data, error } = await supabase
        .from('submissions')
        .upsert(
          {
            assignment_id: assignmentId,
            student_id: studentId,
            student_no: profile?.student_no ?? null,
            student_name: profile?.realname ?? null,
            student_cxid: profile?.cxid ?? null,
            image_file_ids: fileIds,
            document_file_ids: documentFileIds,
            answer_text: null,
            answer_text_packed: packText(answerText),
            is_late: isLate,
            status: 'needs_review',
            total_questions: 0,
            correct_count: 0,
            earned_score: null,
            full_score: null,
            recognized: null,
            grading: null,
            // 带上作业编号做批次指纹：读取时与本作业不一致就丢弃，杜绝旧作业结果串到本次
          recognized_packed: packJson({ ...recognition, assignmentId }),
            grading_packed: null,
            duration_ms: Date.now() - startedAt,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'assignment_id,student_id' },
        )
        .select(
          'id, assignment_id, student_id, student_no, student_name, student_cxid, image_file_ids, document_file_ids, answer_text, status, total_questions, correct_count, earned_score, full_score, duration_ms, is_late, created_at, updated_at',
        )
        .maybeSingle();

      if (error) {
        log('error', 'submission_review_save_failed', {
          requestId,
          assignmentId,
          code: error.code,
          message: (error.message ?? '').slice(0, 160),
        });
        send({
          type: 'save_failed',
          message: '照片已收到，但提交记录没保存成功，请稍后重新提交一次',
        });
        send({ type: 'done' });
        return;
      }

      /* 重新提交成功：把「被打回」的提示消掉，学生端不再反复提醒 */
      await supabase
        .from('submission_returns')
        .update({ cleared_at: new Date().toISOString() })
        .eq('assignment_id', assignmentId)
        .eq('student_id', studentId)
        .is('cleared_at', null);

      const reviewRecord = {
        ...(data as Omit<SubmissionRecord, 'recognized' | 'grading'>),
        recognized: recognition,
        grading: null,
      } as SubmissionRecord;

      send({ type: 'needs_review', note, payload: recognition });
      send({ type: 'report', report: reviewRecord });
      send({ type: 'done' });

      log('info', 'submission_needs_review', {
        requestId,
        assignmentId,
        submissionId: reviewRecord.id,
        imageCount: fileIds.length,
      });
      return;
    }

    /**
     * 与后续流程并行：判定这份提交到底是不是本次作业（结果在批改前取用）。
     * 不是同一份就按本次作业题目清单逐题 0 分，压根不进批改模型——
     * 避免模型拿着「另一份作业的作答」去比「本次作业的题目」，把两者说反。
     * 判定失败当作「相关」，绝不因为核验异常把学生判 0 分。
     */
    const matchPromise: Promise<AssignmentMatch | null> =
      !blurred &&
      !zeroGrading &&
      teacherContent.trim().length > 0 &&
      recognition.questions.some((question) => question.answer.trim().length > 0)
        ? judgeAssignmentMatch(client, teacherContent, recognition)
        : Promise.resolve(null);

    /*
     * 题目清单已在识别后严格对齐（发布几题就几题），这里再加一道保险：
     * 识别结果若被裁剪或多出，一律按本次作业的题目数量重新对齐，绝不追加多余题目。
     */
    if (plan.length > 0 && recognition.questions.length !== plan.length) {
      recognition.questions = alignQuestionsToPlan(plan, recognition.questions);
    }

    send({ type: 'recognized', payload: recognition });
    send({
      type: 'stage',
      stage: 'recognize',
      status: 'done',
      note: `识别到 ${recognition.questions.length} 道题（${sourceNotes.join(' + ')}）`,
    });

    /* ---------- 阶段二：先校对参考答案，再对答案、逐题审阅 ---------- */
    send({
      type: 'stage',
      stage: 'review',
      status: 'running',
      note: referenceAnswer.trim() ? '正在校对参考答案' : undefined,
    });

    // 参考答案来自文档解析，可能漏写负号等符号：识别阶段已在后台校对，这里直接取结果
    let verifiedAnswer = referenceAnswer;
    if (referenceAnswer.trim()) {
      const reviewed = await reviewAnswerPromise;
      if (reviewed.corrected.length > 0) verifiedAnswer = reviewed.corrected;
      if (reviewed.issues.length > 0) {
        log('info', 'review_answer_corrected', {
          requestId,
          issueCount: reviewed.issues.length,
          firstIssue: reviewed.issues[0].slice(0, 60),
        });
        send({
          type: 'stage',
          stage: 'review',
          status: 'running',
          note: `参考答案已校对 ${reviewed.issues.length} 处：${reviewed.issues[0].slice(0, 40)}`,
        });
      }
    }

    /* 核验结果在这里取用：与本次作业不是同一份，直接按题目清单逐题 0 分，不调批改模型 */
    if (!zeroGrading) {
      const assignmentMatch = await matchPromise;
      if (assignmentMatch && !assignmentMatch.related) {
        const mismatchPlan = plan.length > 0 ? plan : [{ no: '1', fullScore: 100 }];
        zeroGrading = buildZeroGrading(mismatchPlan, describeMismatch(assignmentMatch));
        sourceNotes.push('提交内容与本次作业不是同一份，按本次作业题目逐题记 0 分');
        log('info', 'submission_assignment_mismatch', {
          requestId,
          assignmentId,
          studentTopic: assignmentMatch.studentTopic.slice(0, 40),
          assignmentTopic: assignmentMatch.assignmentTopic.slice(0, 40),
        });
      }
    }

    /**
     * 题目很少时跳过「答案比对」直接整份批改：
     * 这一步只为省批改 token，题数少时多等一轮模型调用反而更慢。
     */
    const matchedNos =
      !zeroGrading && verifiedAnswer.trim() && recognition.questions.length >= 3
      ? await matchReferenceAnswers(client, recognition, verifiedAnswer)
      : [];
    const pendingQuestions = recognition.questions.filter(
      (question) => !matchedNos.includes(question.no),
    );

    let grading: GradingPayload;

    if (zeroGrading) {
      /* 内容与本次作业不符：按本次作业题目清单逐题记 0 分，不再调用模型，也不转人工 */
      grading = zeroGrading;
      send({ type: 'grading', payload: grading });
      send({
        type: 'stage',
        stage: 'review',
        status: 'done',
        note: `内容与本次作业不符，按本次作业 ${grading.items.length} 道题逐题记 0 分`,
      });
    } else if (pendingQuestions.length === 0) {
      // 全部与参考答案一致：不调用批改模型，直接判满分
      grading = mergeGradingByMatched(recognition, null, matchedNos);
      send({ type: 'grading', payload: grading });
      send({
        type: 'stage',
        stage: 'review',
        status: 'done',
        note: `${matchedNos.length} 题与参考答案一致，直接判分`,
      });
    } else {
      /* 题目拆成多批并发批改：批改耗时主要取决于模型输出长度，并发可把墙钟时间压近一半 */
      const batchSize =
        pendingQuestions.length >= 4 ? Math.ceil(pendingQuestions.length / 2) : pendingQuestions.length;
      const batches: RecognizedQuestion[][] = [];
      for (let index = 0; index < pendingQuestions.length; index += batchSize) {
        batches.push(pendingQuestions.slice(index, index + batchSize));
      }

      const batchResults = await Promise.all(
        batches.map(async (questions) => {
          const batchRecognition: RecognitionPayload = { ...recognition, questions };
          const messages: Message[] = [
            { role: 'system', content: GRADING_SYSTEM_PROMPT },
            {
              role: 'user',
              content: buildGradingPrompt(batchRecognition, teacherContent, verifiedAnswer),
            },
          ];
          // 每批用独立客户端，避免并发流相互干扰
          const batchClient = new LLMClient(new Config());
          let rawOutput = '';
          for await (const chunk of batchClient.stream(messages, {
            temperature: 0.2,
            maxTokens: 8000,
            thinking: 'enabled',
          })) {
            if (chunk.content) rawOutput += chunk.content;
            if (chunk.done) break;
          }

          const parsed = parseJsonLoose<unknown>(rawOutput);
          if (!parsed) {
            log('warn', 'grading_batch_unparsed', {
              requestId,
              questions: questions.map((question) => question.no).join(','),
            });
            return null;
          }
          return normalizeGrading(parsed, batchRecognition);
        }),
      );

      const usable = batchResults.filter((item): item is GradingPayload => item !== null);
      if (usable.length === 0) {
        throw new Error('批改结果解析失败，请重试一次');
      }

      const mergedGrading: GradingPayload = {
        items: usable.flatMap((item) => item.items),
        summary: {
          headline: usable[0].summary.headline,
          comment: usable[0].summary.comment,
          weaknesses: Array.from(new Set(usable.flatMap((item) => item.summary.weaknesses))).slice(
            0,
            4,
          ),
          next_steps: Array.from(new Set(usable.flatMap((item) => item.summary.next_steps))).slice(
            0,
            4,
          ),
        },
      };

      grading = mergeGradingByMatched(recognition, mergedGrading, matchedNos);
      send({ type: 'grading', payload: grading });
      send({
        type: 'stage',
        stage: 'review',
        status: 'done',
        note:
          matchedNos.length > 0
            ? `${matchedNos.length} 题与参考答案一致，其余 ${mergedGrading.items.length} 题已逐题审阅`
            : `审阅 ${mergedGrading.items.length} 道题`,
      });
    }

    /* 按本次作业题目清单补齐：没识别到的题也列出来（未作答 0 分），避免结果里只剩识别到的一两题 */
    grading = fillMissingGradingItems(grading, plan);

    /*
     * 满分口径校正（关键）：题目和答案都没写分数时，清单按「整卷 100 分」占位，
     * 而批改会把一道题拆成两个小题各 25 分——这时本题满分是 50 分，
     * 不能再用 100 分当分母，否则「40/50」会显示成「40/100」。
     * 校正后回写作业清单，评分、逐题统计、得分分布才会用同一份分母。
     */
    const effectivePlan = reconcilePlanWithItems(plan, grading.items);
    const effectiveFull = planTotalScore(effectivePlan);
    if (effectiveFull > 0 && Math.abs(effectiveFull - planTotalScore(plan)) > 0.01) {
      const { error: planError } = await supabase
        .from('assignments')
        .update({ question_plan: effectivePlan })
        .eq('id', assignmentId);
      if (planError) {
        log('warn', 'question_plan_reconcile_failed', { requestId, message: planError.message });
      } else {
        log('info', 'question_plan_reconciled', {
          requestId,
          assignmentId,
          from: planTotalScore(plan),
          to: effectiveFull,
        });
      }
    }
    grading = fillMissingGradingItems(
      { ...grading, items: alignItemsToPlan(effectivePlan, grading.items) },
      effectivePlan,
    );

    /*
     * 入档前兜底收口：学生已经交了作业，就不能再有「空白」判定——没写的题记「本题未作答」，
     * 内容对不上的记「答非所问」，都按真实错因统计；判定正确的题一律满分。
     */
    grading = enforceCorrectScores(grading);

    /* ---------- 阶段三：评分与入档 ---------- */
    send({ type: 'stage', stage: 'summarize', status: 'running' });

    const totals = summarizeScores(grading);
    const durationMs = Date.now() - startedAt;

    const { data, error } = await supabase
      .from('submissions')
      .upsert(
        {
          assignment_id: assignmentId,
          student_id: studentId,
          student_no: profile?.student_no ?? null,
          student_name: profile?.realname ?? null,
          student_cxid: profile?.cxid ?? null,
          image_file_ids: fileIds,
          document_file_ids: documentFileIds,
          // 长文本（作答原文 / 识别结果 / 批改结果）统一压缩 + base64 后入库，
          // 避免 LaTeX 里的 ${...}、\frac 等序列被公网网关误判导致 403
          answer_text: null,
          answer_text_packed: packText(answerText),
          is_late: isLate,
          status: 'graded',
          total_questions: grading.items.length,
          correct_count: totals.correctCount,
          earned_score: totals.earnedScore,
          full_score: totals.fullScore,
          recognized: null,
          grading: null,
          // 带上作业编号做批次指纹：读取时与本作业不一致就丢弃，杜绝旧作业结果串到本次
          recognized_packed: packJson({ ...recognition, assignmentId }),
          grading_packed: packJson({ ...grading, assignmentId }),
          duration_ms: durationMs,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'assignment_id,student_id' },
      )
      .select(
        'id, assignment_id, student_id, student_no, student_name, student_cxid, image_file_ids, document_file_ids, answer_text, status, total_questions, correct_count, earned_score, full_score, duration_ms, is_late, created_at, updated_at',
      )
      .maybeSingle();

    if (error) {
      // 入档失败不中断：批改结果已通过 SSE 下发给前端，学生仍可看到分数与讲评
      const raw = error.message ?? '';
      const blocked = /<html|403 Forbidden|tengine/i.test(raw);
      log('error', 'submission_save_failed', {
        requestId,
        assignmentId,
        blocked,
        code: error.code,
        message: raw.replace(/\s+/g, ' ').slice(0, 160),
      });
      send({
        type: 'save_failed',
        message: blocked
          ? '批改已完成，但成绩入档被网关拦截，本次分数未保存，请稍后重新提交一次'
          : '批改已完成，但成绩入档失败，本次分数未保存，请稍后重新提交一次',
      });
      send({ type: 'stage', stage: 'summarize', status: 'failed', note: '成绩入档失败' });
      send({ type: 'done' });
      return;
    }

    /* 重新提交成功：把「被打回」的提示消掉，学生端不再反复提醒 */
    await supabase
      .from('submission_returns')
      .update({ cleared_at: new Date().toISOString() })
      .eq('assignment_id', assignmentId)
      .eq('student_id', studentId)
      .is('cleared_at', null);

    const submission = {
      ...(data as Omit<SubmissionRecord, 'recognized' | 'grading'>),
      recognized: recognition,
      grading,
    } as SubmissionRecord;

    send({ type: 'report', report: submission });
    send({
      type: 'stage',
      stage: 'summarize',
      status: 'done',
      note: `${totals.earnedScore} / ${totals.fullScore} 分`,
    });
    send({ type: 'done' });

    log('info', 'submission_graded', {
      requestId,
      assignmentId,
      submissionId: submission.id,
      questionCount: grading.items.length,
      imageCount: fileIds.length,
      documentCount: documentFileIds.length,
      hasAnswerText: Boolean(answerText),
      earnedScore: totals.earnedScore,
      fullScore: totals.fullScore,
      durationMs,
    });
  });
});
