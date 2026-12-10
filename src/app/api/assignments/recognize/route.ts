import { NextResponse } from 'next/server';

import { requireUser } from '@/lib/api-auth';
import { MAX_DOCUMENTS, parseDocumentTexts } from '@/lib/documents';
import { withApiLogging } from '@/lib/logger';
import { resolveQuestionPlan } from '@/lib/question-plan';
import { pairQuestions } from '@/lib/question-marks';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** 文档解析（PDF 视觉转写 / Word 公式恢复）可能较慢，放宽到 5 分钟 */
export const maxDuration = 300;

/** 文档 id 列表：只接受字符串、去重、限量，忽略非法项 */
function toIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || ids.includes(trimmed)) continue;
    ids.push(trimmed);
    if (ids.length >= MAX_DOCUMENTS) break;
  }
  return ids;
}

/**
 * POST /api/assignments/recognize
 *
 * 教师上传题目 / 答案文档后立即调用：把文档解析成原文，按题号切成若干题，
 * 并把答案原文挂到对应题号后面（第一题题目 + 第一题答案）。
 * 只做识别，不落库；发布作业时再由 POST /api/assignments 保存。
 */
export const POST = withApiLogging('assignments-recognize', async (request) => {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: '请求体需要是 JSON' }, { status: 400 });
  }

  const payload = (body ?? {}) as { questionFileIds?: unknown; answerFileIds?: unknown };
  const questionFileIds = toIdList(payload.questionFileIds);
  const answerFileIds = toIdList(payload.answerFileIds);

  /* 题目与答案都允许单独上传：只传答案时题目留空，老师在弹窗里手输题干 */
  if (questionFileIds.length === 0 && answerFileIds.length === 0) {
    return NextResponse.json({ error: '请先上传题目或答案文档' }, { status: 400 });
  }

  const [questionParse, answerParse] = await Promise.allSettled([
    questionFileIds.length > 0
      ? parseDocumentTexts(questionFileIds, { asQuestion: true })
      : Promise.resolve(''),
    answerFileIds.length > 0 ? parseDocumentTexts(answerFileIds) : Promise.resolve(''),
  ]);

  if (questionParse.status === 'rejected') {
    const reason = questionParse.reason;
    return NextResponse.json(
      {
        error: `题目文档解析失败：${reason instanceof Error ? reason.message : '请换一份文档重试'}`,
      },
      { status: 502 },
    );
  }
  const questionText = questionParse.value ?? '';
  if (questionFileIds.length > 0 && !questionText.trim()) {
    return NextResponse.json(
      { error: '题目文档里没有解析出可用文字，请确认文档内容或改用手写题目' },
      { status: 422 },
    );
  }

  // 答案解析失败不阻断识别：题目先照常展示，答案栏留空由老师补写
  const answerText = answerParse.status === 'fulfilled' ? (answerParse.value ?? '') : '';

  /* 只上传答案：题目留空，按答案里的题号切出题目位，老师在弹窗里补题干 */
  if (questionFileIds.length === 0) {
    if (!answerText.trim()) {
      return NextResponse.json(
        { error: '答案文档里没有解析出可用文字，请换一份文档或手输答案' },
        { status: 422 },
      );
    }
    /* 借答案解析出的题号切题：题干清空，答案原样保留 */
    const pseudo = pairQuestions(answerText, answerText, []);
    const questions =
      pseudo.questions.length > 0
        ? pseudo.questions.map((item) => ({
            no: item.no,
            text: '',
            answer: item.answer || item.text,
            fullScore: item.fullScore,
          }))
        : [{ no: '1', text: '', answer: answerText.trim(), fullScore: 0 }];
    return NextResponse.json({
      questions,
      questionText: '',
      answerText: answerText.trim(),
      answerUnmatched: false,
      plan: questions.map((item) => ({ no: item.no, fullScore: item.fullScore })),
    });
  }

  const plan = resolveQuestionPlan([questionText], [], [answerText]);
  const result = pairQuestions(questionText, answerText, plan);

  return NextResponse.json({
    questions: result.questions,
    questionText: result.questionText,
    answerText: result.answerText,
    answerUnmatched: result.answerUnmatched,
    plan,
  });
});
