/**
 * 题目 / 答案按题号配对。
 *
 * 识别规则与 `lib/question-plan.ts` 完全一致：
 * - 只有行首的「1.」「2、」「3．」「第 3 题」才是主编号，一道题一段；
 * - 「(1)」「（1）」「1)」是题目里的小题，不作为分段依据；
 * - 整份文档一个主编号都没有时，整篇按第 1 题算。
 *
 * 用途：教师上传文档后立刻把题目切成一段一段，并把答案原文挂到对应题号后面，
 * 让「第一题题目」后面紧跟「第一题答案」，学生也按这个分段逐题作答。
 *
 * 两条硬规则（历史事故）：
 * 1. 题号只属于 `no` 字段，正文里一律剥掉——否则界面上「第 2 题」后面又跟着原文的「2. 2. 计算…」；
 * 2. 题目与答案必须用同一套切段规则（`splitByMajorNo`），
 *    否则题目按 A 规则切、答案按 B 规则切，题号就对不上、答案会挂到别的题后面。
 */
import { normalizeNo, parseQuestionSegments, type QuestionSegment } from '@/lib/question-plan';

/** 行首主编号：「1.」「2、」「第 3 题」；括号编号不算 */
const MAJOR_NO = /^[\s\u3000]*(?:第\s*)?(\d{1,2})\s*(?:[.、．]|题)/;

/**
 * 行首编号（含「2.2.」这种小节号）：用于把正文开头的编号剥掉。
 * 兼容「2.」「2、」「2．」「第2题」「2.2.」四种写法。
 */
const HEAD_NO = /^[\s\u3000]*(?:第\s*)?\d{1,2}(?:\s*[.．]\s*\d{1,2})?\s*(?:[.、．]|题)\s*/;

export interface SplitSegment {
  no: string;
  /** 从本题题号行到下一题题号行之前的原文（第一段会带上卷首说明） */
  text: string;
  /** 剥掉行首编号后的正文：界面已经单独显示题号，正文里再带一遍就是「题号重复写」 */
  body: string;
}

/**
 * 剥掉正文开头的题号。
 * 「2. 计算行列式」→「计算行列式」；「2.2. 计算行列式」→「计算行列式」；
 * 「第 3 题 求方阵…」→「求方阵…」。最多剥三层，避免把正文里的编号吃掉。
 */
export function stripHeadNo(text: string): string {
  const source = (text ?? '').trim();
  if (!source) return '';

  const lines = source.split(/\r?\n/);
  let index = 0;
  while (index < lines.length && !lines[index].trim()) index += 1;
  if (index >= lines.length) return source;

  let line = lines[index];
  for (let round = 0; round < 3; round += 1) {
    if (!HEAD_NO.test(line)) break;
    const rest = line.replace(HEAD_NO, '');
    if (!rest.trim()) {
      line = '';
      break;
    }
    line = rest.trim();
  }

  if (!line) {
    lines.splice(index, 1);
    return lines.join('\n').trim();
  }
  lines[index] = line;
  return lines.join('\n').trim();
}

/**
 * 按主编号把文本切成若干段；没有主编号时整篇算一段（题号记 1）。
 * 卷首说明（「本卷满分 100 分」这类写在第一题之前的行）保留给第一题，不丢原文。
 */
export function splitByMajorNo(text: string): SplitSegment[] {
  const source = (text ?? '').trim();
  if (!source) return [];

  const lines = source.split(/\r?\n/);
  const heads: Array<{ no: string; index: number }> = [];
  lines.forEach((line, index) => {
    const match = line.match(MAJOR_NO);
    if (!match) return;
    heads.push({ no: match[1], index });
  });

  if (heads.length === 0) {
    return [{ no: '1', text: source, body: stripHeadNo(source) }];
  }

  const segments: SplitSegment[] = [];
  const seen = new Set<string>();
  for (let cursor = 0; cursor < heads.length; cursor += 1) {
    const head = heads[cursor];
    const end = cursor + 1 < heads.length ? heads[cursor + 1].index : lines.length;
    const start = cursor === 0 ? 0 : head.index;
    if (seen.has(head.no)) continue;
    seen.add(head.no);
    const segmentText = lines.slice(start, end).join('\n').trim();
    segments.push({ no: head.no, text: segmentText, body: stripHeadNo(segmentText) });
  }
  return segments;
}

export interface RecognizedQuestion {
  /** 题号，沿用文档里的原始编号 */
  no: string;
  /** 题目正文（已剥掉行首题号，题号由界面单独显示） */
  text: string;
  /** 该题的标准答案原文；没识别到对应答案时为空串 */
  answer: string;
  /** 该题满分（来自题目或答案里写的分值） */
  fullScore: number;
}

export interface RecognitionResult {
  questions: RecognizedQuestion[];
  /** 题目原文整篇 */
  questionText: string;
  /** 答案原文整篇 */
  answerText: string;
  /** 答案没能按题号对上（只有整段答案，或题号与题目不一致） */
  answerUnmatched: boolean;
}

/** 比较用的归一化：去掉空白与标点，避免「求方阵 A 的特征值。」和「求方阵A的特征值」判成不同 */
function comparableText(text: string): string {
  return (text ?? '')
    .replace(/[\s\u3000]/g, '')
    .replace(/[，。、；：:;,.!?！？（）()[\]【】]/g, '');
}

/**
 * 答案段落清洗：
 * 1. 剥掉行首题号；
 * 2. 答案里常把题干又抄了一遍（「3. 求方阵 … 的特征值和特征向量 解：…」），
 *    首行与题干首行一致时删掉，答案框里不再重复一遍题目描述。
 */
function cleanAnswerText(answerText: string, questionBody: string): string {
  const lines = stripHeadNo(answerText).split('\n');
  const questionHead = (questionBody ?? '')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  if (questionHead) {
    const index = lines.findIndex((line) => line.trim().length > 0);
    if (index >= 0) {
      const line = lines[index].trim();
      const key = comparableText(line);
      if (key.length >= 6 && key === comparableText(questionHead)) lines.splice(index, 1);
    }
  }
  return lines.join('\n').trim();
}

/**
 * 把题目原文与答案原文配对成「题号 → 题干 + 答案」。
 *
 * - 两边题号一致：按题号一一对上；
 * - 两边题数相同但题号写法不同（答案用 一、二、或自己重编）：按顺序一一对上，不再整片标未配对；
 * - 题目只有一段、答案是整体一段：整段答案就是这一题的答案；
 * - 题数与答案段数都对不上：标记 answerUnmatched 让前端提示老师补答案。
 */
export function pairQuestions(
  questionText: string,
  answerText: string,
  plan: QuestionSegment[] | Array<{ no: string; fullScore: number }> = [],
): RecognitionResult {
  const questionSegments = parseQuestionSegments(questionText);
  const splitQuestions = splitByMajorNo(questionText);
  const answerSegments = splitByMajorNo(answerText);

  // 题目切段统一走 splitByMajorNo，与答案同一套规则；解析不到时退回分值解析的结果
  const baseQuestions: SplitSegment[] =
    splitQuestions.length > 0
      ? splitQuestions
      : questionSegments.map((item) => ({
          no: item.no,
          text: item.text,
          body: stripHeadNo(item.text),
        }));

  const scoreOf = new Map<string, number>();
  for (const item of plan) {
    const key = normalizeNo(item.no);
    if (!key) continue;
    const score = Number(item.fullScore);
    if (Number.isFinite(score) && score > 0) scoreOf.set(key, score);
  }
  for (const item of questionSegments) {
    const key = normalizeNo(item.no);
    if (!key) continue;
    if (item.fullScore > 0 && !scoreOf.has(key)) scoreOf.set(key, item.fullScore);
  }

  const answerByNo = new Map<string, string>();
  for (const item of answerSegments) {
    const key = normalizeNo(item.no);
    if (!key || !item.body) continue;
    if (!answerByNo.has(key)) answerByNo.set(key, item.body);
  }

  const questionHasNo = baseQuestions.length > 1;
  const answerHasNo = answerSegments.length > 1;
  /**
   * 答案题号与题目题号不是同一套（答案自己重编号、或从「一、二、」来的）时，
   * 只要两份段数相同就按顺序配对——比整片「未配对」实用得多。
   */
  const byOrder =
    answerSegments.length === baseQuestions.length &&
    answerSegments.length > 1 &&
    baseQuestions.some((item, index) => normalizeNo(item.no) !== normalizeNo(answerSegments[index].no));

  let answerUnmatched = false;

  const questions: RecognizedQuestion[] = baseQuestions.map((item, index) => {
    const key = normalizeNo(item.no);
    const picked = byOrder
      ? (answerSegments[index]?.body ?? '')
      : (answerByNo.get(key) ?? '');
    let answer = picked ? cleanAnswerText(picked, item.body) : '';

    if (!answer) {
      // 题目只有一题、答案是整段：整段答案就是这一题的答案
      if (!questionHasNo && answerSegments.length === 1) {
        answer = cleanAnswerText(answerSegments[0].body, item.body);
      } else if (questionHasNo && answerHasNo) {
        // 题号与题数都对不上：标记未配对，由老师补
        answerUnmatched = true;
      } else if (questionHasNo && answerText.trim()) {
        // 题目有多题、答案整篇没有题号：无法拆分
        answerUnmatched = true;
      }
    }

    return {
      no: item.no,
      text: item.body,
      answer,
      fullScore: scoreOf.get(key) ?? 0,
    };
  });

  return {
    questions,
    questionText: questionText.trim(),
    answerText: answerText.trim(),
    answerUnmatched,
  };
}
