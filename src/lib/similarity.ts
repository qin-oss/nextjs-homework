/**
 * 作业相似度：教师端「作业相似度」按钮的算法层。
 *
 * 思路（纯函数、无 IO，方便单测与复用）：
 *   1. 每份提交抽成「逐题作答文本」——用识别阶段拿到的 questions[].answer，
 *      没有照片识别结果时用学生手打的文字作答兜底；
 *   2. 文本先归一化（去掉 LaTeX 命令、公式定界符、标点与空白），
 *      只留下真正能体现「同一份解题过程」的字符序列；
 *   3. 两位学生逐题比 3-gram Dice 系数，再与整卷 Dice 取较大值；
 *   4. 原图 fileId 有交集（同一次上传 / 转存同一张图）直接判 100%。
 *
 * 阈值：>= 85% 高度相似（红），>= 70% 疑似相似（琥珀），低于 70% 不展示。
 */

import type { GradingPayload, RecognitionPayload } from './types';

/** 源码里不直接写反斜杠，统一由字符码构造（项目约定） */
const B = String.fromCharCode(92);
/** LaTeX 命令，如 \frac \sqrt \left */
const LATEX_COMMAND = new RegExp(`${B}${B}[a-zA-Z]+`, 'g');
/** 公式定界符与转义符 */
const FORMULA_MARKS = /[{}$&%#~]/g;
/** 中文标点 */
const CN_PUNCTUATION = /[，。；：！？、（）【】《》“”‘’「」…—]/g;
/** 只保留中英文、数字与常见运算符 */
const KEEP_ONLY = /[^0-9a-zA-Z\u4e00-\u9fa5+\-*/=<>^_|.]/g;

/** 高度相似（红）/ 疑似相似（琥珀）阈值 */
export const HIGH_SIMILARITY = 85;
export const MEDIUM_SIMILARITY = 70;

/** 归一化作答文本：同样一份解题过程，LaTeX 写法差异不该影响判断 */
export function normalizeAnswer(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replace(LATEX_COMMAND, ' ')
    .replace(FORMULA_MARKS, '')
    .replace(CN_PUNCTUATION, '')
    .replace(KEEP_ONLY, '')
    .toLowerCase();
}

/** 题号归一化：`2(1)`、`2.1`、`2-1` 都算同一题 */
export function questionKey(no: string | null | undefined): string {
  const raw = (no ?? '').trim();
  if (!raw) return '';
  const digits = raw.match(/\d+/g);
  return digits && digits.length > 0 ? digits.join('-') : raw;
}

/** 3-gram 集合 */
function gramSet(text: string, size = 3): Set<string> {
  const set = new Set<string>();
  if (!text) return set;
  if (text.length <= size) {
    set.add(text);
    return set;
  }
  for (let index = 0; index + size <= text.length; index += 1) {
    set.add(text.slice(index, index + size));
  }
  return set;
}

/** Dice 系数：0 完全不同，1 完全一致 */
export function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const setA = gramSet(a);
  const setB = gramSet(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const gram of setA) {
    if (setB.has(gram)) intersection += 1;
  }
  return (2 * intersection) / (setA.size + setB.size);
}

/** 一份提交抽出来的可比较内容 */
export interface AnswerSheet {
  id: string;
  studentId: string;
  name: string;
  no: string | null;
  earned: number | null;
  full: number | null;
  imageIds: string[];
  /** 逐题作答（已归一化）；题的文本太短（「略」「无」）不参与比较 */
  entries: Array<{ no: string; text: string }>;
  /** 整卷拼接文本 */
  fullText: string;
  /** 是否有可比对内容（没有作答的提交不参与两两比较） */
  hasContent: boolean;
}

function toNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 从一条 submissions 行（已解码 packed 列）抽成可比较的答卷 */
export function buildAnswerSheet(input: {
  id: string;
  studentId?: string | null;
  student_name?: string | null;
  student_no?: string | null;
  earned_score?: string | number | null;
  full_score?: string | number | null;
  image_file_ids?: string[] | null;
  recognized?: RecognitionPayload | null;
  grading?: GradingPayload | null;
  answer_text?: string | null;
}): AnswerSheet {
  const entries: Array<{ no: string; text: string }> = [];

  for (const question of input.recognized?.questions ?? []) {
    const text = normalizeAnswer(question.answer);
    // 少于 4 个有效字符的作答（「略」「无」「不会」）没有比对价值，避免假阳性
    if (text.length < 4) continue;
    entries.push({ no: questionKey(question.no), text });
  }

  // 纯文字作答 / 文档作答：没有照片识别结果时用整段文本比
  if (entries.length === 0) {
    const typed = normalizeAnswer(input.answer_text);
    if (typed.length >= 8) entries.push({ no: 'all', text: typed });
  }

  return {
    id: input.id,
    studentId: input.studentId ?? '',
    name: input.student_name?.trim() || '未绑定学生',
    no: input.student_no ?? null,
    earned: toNumber(input.earned_score),
    full: toNumber(input.full_score),
    imageIds: Array.isArray(input.image_file_ids) ? input.image_file_ids : [],
    entries,
    fullText: entries.map((entry) => entry.text).join(''),
    hasContent: entries.length > 0,
  };
}

/** 两位学生的比对结论 */
export interface SheetComparison {
  /** 0~100 的相似度 */
  similarity: number;
  level: 'high' | 'medium';
  /** 是否用了同一张原图（同一次上传） */
  sameImage: boolean;
  /** 高度一致的题号，如 ['1', '3'] */
  sharedQuestions: string[];
}

/** 逐题 + 整卷比对，返回相似度与雷同题号 */
export function compareSheets(a: AnswerSheet, b: AnswerSheet): SheetComparison {
  const sharedImages = a.imageIds.filter((id) => b.imageIds.includes(id));
  if (sharedImages.length > 0) {
    return { similarity: 100, level: 'high', sameImage: true, sharedQuestions: [] };
  }

  const mapB = new Map(b.entries.map((entry) => [entry.no, entry.text]));
  const sharedQuestions: string[] = [];
  const perQuestionScores: number[] = [];

  for (const entry of a.entries) {
    const other = mapB.get(entry.no);
    if (!other) continue;
    const score = diceSimilarity(entry.text, other);
    perQuestionScores.push(score);
    if (score >= 0.8) sharedQuestions.push(entry.no);
  }

  const perQuestion =
    perQuestionScores.length > 0
      ? perQuestionScores.reduce((sum, score) => sum + score, 0) / perQuestionScores.length
      : 0;
  const whole = diceSimilarity(a.fullText, b.fullText);
  const similarity = Math.round(Math.max(perQuestion, whole) * 100);

  return {
    similarity,
    level: similarity >= HIGH_SIMILARITY ? 'high' : 'medium',
    sameImage: false,
    sharedQuestions,
  };
}

/** 是否值得拿给学生看（低于阈值的比对结果直接丢掉） */
export function isNotable(comparison: SheetComparison): boolean {
  return comparison.similarity >= MEDIUM_SIMILARITY;
}

/** 按相似度高到低排序 */
export function sortByDanger<T extends { similarity: number }>(list: T[]): T[] {
  return [...list].sort((left, right) => right.similarity - left.similarity);
}
