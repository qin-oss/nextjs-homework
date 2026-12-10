/**
 * 作业批次一致性：题干只取本次作业原文，并判定「学生提交的内容到底是不是这份作业」。
 *
 * 为什么必须有这一层：
 * 批改时如果把「教师发布的题目」和「学生照片里转写的题干」同时并列给模型，
 * 学生交错作业时（发布的是计算机网络、交上来的是线性代数行列式）报告里就有两套互相矛盾的题干，
 * 模型会把两者说反——写出「本题题干要求计算行列式 D，学生作答内容为计算机网络子网划分」这种张冠李戴的判定依据。
 *
 * 因此这里做两件事：
 * 1. applyAssignmentStems：题干一律替换成本次作业原文，学生抄的题不进「题干」位；
 * 2. judgeAssignmentMatch：先判定提交内容与本次作业是否同一份，不是同一份就按题目清单逐题 0 分，压根不进批改模型。
 */
import { LLMClient } from 'coder-coding-dev-sdk';

import { parseJsonLoose } from '@/lib/grading';
import { normalizeNo, parseQuestionSegments } from '@/lib/question-plan';
import type { RecognitionPayload, RecognizedQuestion } from '@/lib/types';

/** 题干最多取多少字，避免把整份作业塞进提示词 */
const MAX_STEM_CHARS = 1200;
/** 判定用的学生内容摘要字数 */
const MAX_DIGEST_CHARS = 240;
/** 判定用的教师题目摘要字数 */
const MAX_TEACHER_CHARS = 1200;

export interface AssignmentMatch {
  /** 学生提交内容是否属于本次作业 */
  related: boolean;
  /** 学生提交内容的主题，如「线性代数 行列式计算」 */
  studentTopic: string;
  /** 本次作业的主题，如「计算机网络 子网划分」 */
  assignmentTopic: string;
  /** 判定依据，一句话 */
  reason: string;
}

export const ASSIGNMENT_MATCH_SYSTEM_PROMPT = `你是一台作业归档核验器，只判断「学生提交的内容」是不是「本次作业」这一份，不做批改、不打分、不评价对错。
判定标准：
1. 只有一种情况判不相关（related=false）：学生提交的内容明确属于另一门课程或另一个知识领域，与本次作业的题目在学科与主题上都对不上（例如本次作业是「计算机网络 子网划分」，学生交的是一份「线性代数 行列式展开」）。
2. 以下情况一律判相关（related=true），不得判成不相关：书写风格不同、步骤简略或跳步、题号写乱、只做了其中一部分题、答案写错、字迹潦草、只抄了题干没写过程、同一学科但版本不同。
3. 拿不准时判相关（related=true），交给后续批改环节处理。
4. 两个主题各用不超过 14 个字概括，写清学科 + 具体内容，不要只写「数学」「其他」。
5. 只输出一个 JSON 对象，不要解释文字，不要 markdown 代码块。结构：
{"related":true,"student_topic":"学生提交内容的主题","assignment_topic":"本次作业的主题","reason":"一句话依据（不超过 30 字）"}`;

/** 把识别出的题目压成判定用的摘要（题干与作答各取前若干字） */
function digest(recognition: RecognitionPayload): string {
  const items = recognition.questions
    .slice(0, 6)
    .map((question) => {
      const stem = question.stem.replace(/\s+/g, ' ').trim().slice(0, MAX_DIGEST_CHARS);
      const answer = question.answer.replace(/\s+/g, ' ').trim().slice(0, MAX_DIGEST_CHARS);
      return `【第 ${question.no} 题】学生写的内容：${stem || '（没抄题干）'}${
        answer ? `\n学生作答：${answer}` : '\n学生作答：（空白）'
      }`;
    })
    .join('\n\n');
  return items || '（没有识别到任何内容）';
}

export function buildAssignmentMatchPrompt(
  teacherContent: string,
  recognition: RecognitionPayload,
): string {
  const teacher = teacherContent.trim().slice(0, MAX_TEACHER_CHARS);
  return `本次作业的题目原文（教师发布）：\n${teacher || '（教师没有填写题目原文）'}\n\n学生这次提交的内容（照片/文档转写，只用于判断是不是同一份作业）：\n${digest(
    recognition,
  )}\n\n请判断学生这次提交的内容是否属于本次作业，按要求输出 JSON。`;
}

function asText(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : fallback;
}

export function normalizeAssignmentMatch(raw: unknown): AssignmentMatch | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as Record<string, unknown>;
  if (typeof source.related !== 'boolean') return null;
  return {
    related: source.related,
    studentTopic: asText(source.student_topic).slice(0, 30),
    assignmentTopic: asText(source.assignment_topic).slice(0, 30),
    reason: asText(source.reason).slice(0, 60),
  };
}

/**
 * 判定提交内容与本次作业是否同一份。
 * 任何异常都返回「相关」，宁可继续正常批改，也不因为核验失败把学生判成 0 分。
 */
export async function judgeAssignmentMatch(
  client: LLMClient,
  teacherContent: string,
  recognition: RecognitionPayload,
): Promise<AssignmentMatch> {
  const fallback: AssignmentMatch = {
    related: true,
    studentTopic: '',
    assignmentTopic: '',
    reason: '',
  };
  try {
    const response = await client.invoke(
      [
        { role: 'system', content: ASSIGNMENT_MATCH_SYSTEM_PROMPT },
        { role: 'user', content: buildAssignmentMatchPrompt(teacherContent, recognition) },
      ],
      { temperature: 0, maxTokens: 400 },
    );
    const parsed = normalizeAssignmentMatch(parseJsonLoose<unknown>(response.content ?? ''));
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * 题干锁定：把每道题的 stem 换成本次作业原文里对应题号的段落。
 *
 * - 教师原文能切出题号段落 → 用该段落（含题干，可能带分值标注）；
 * - 原文里完全没有题号（整卷一道题）→ 用整份原文；
 * - 原文有题号但没有这一题 → 题干留空，绝不拿学生抄的题冒充本次作业；
 * - 学生作答（answer）原样保留，它是判定依据的唯一来源。
 */
export function applyAssignmentStems(
  questions: RecognizedQuestion[],
  teacherContent: string,
): RecognizedQuestion[] {
  const teacher = (teacherContent ?? '').trim();
  if (!teacher || questions.length === 0) return questions;

  const segments = parseQuestionSegments(teacher);
  const byNo = new Map(segments.map((segment) => [normalizeNo(segment.no), segment.text]));

  return questions.map((question) => {
    const key = normalizeNo(question.no);
    const matched = key ? byNo.get(key) : undefined;
    const stem = (matched ?? (segments.length === 0 ? teacher : '')).trim().slice(0, MAX_STEM_CHARS);
    return { ...question, stem };
  });
}

/** 内容与本次作业不符时，写进逐题批改说明里的那句话 */
export function describeMismatch(match: AssignmentMatch): string {
  const student = match.studentTopic || '另一份内容';
  const assignment = match.assignmentTopic || '本次作业';
  return `学生提交的是「${student}」，与本次作业「${assignment}」不是同一份`;
}
