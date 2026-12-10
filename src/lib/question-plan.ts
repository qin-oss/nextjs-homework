/**
 * 作业题目清单。
 *
 * 题目数量的识别规则（与教师文档保持一致）：
 * - 只有行首的「1.」「2、」「3．」这类 阿拉伯数字 + 点/顿号 才算一道题目；
 * - 「(1)」「（1）」「1)」这类括号编号是题目里的小题，不单独计入题目数量；
 * - 题目里完全没有「1.」这类编号时，整份作业按 1 道题算。
 *
 * 分值规则（先看有没有写分数，再决定要不要用默认值）：
 * - 题目里写了分数就一律按写的分数算：「（10 分）」「满分 15 分」「本题 20 分」都认，
 *   分值写在题干末尾、跨了很多行也照样能抓到，不会因为题号后两行没看到就退回默认值；
 * - 只有整份作业一点分数都没写时，才用默认总分（卷面上写了「满分 60 分」就按 60，
 *   没写才用 100），按题目数量均摊。
 *
 * 用途：
 * - 学生只做了第 3 题时，总分仍然按整份作业算（12 / 36），没做的题显示「未提交」；
 * - 教师端逐题统计的提交率、得分率也用同一份清单做分母。
 */
import type { GradedItem, RecognizedQuestion } from '@/lib/types';

export interface PlannedQuestion {
  /** 题号，沿用教师文档里的原始编号 */
  no: string;
  /** 该题满分 */
  fullScore: number;
  /**
   * 分值来源，决定这个分值能不能被批改结果校正：
   * - explicit：老师题目里写了、或答案解析里写了分值，以它为准，不再改动；
   * - default：题目和答案都没写分数，按整卷总分均摊或默认 100 分推的，
   *   这种占位分值要和批改出来小题满分对齐，否则会出现「小题 25+25、本题却按 100 分算」；
   * - graded：已经用批改结果的小题满分校正过。
   */
  source?: 'explicit' | 'default' | 'graded';
}

/** 文档里没有标分值时，整份作业的默认总分（按题目数量均摊） */
export const DEFAULT_TOTAL_SCORE = 100;
/** 单题也没有分值信息时的兜底分值（理论上会被默认总分覆盖） */
export const DEFAULT_FULL_SCORE = 10;

const MAX_QUESTIONS = 40;

/**
 * 行首「大题」编号：`1.` `2、` `3．`，可带「第」前缀或写成 `第 3 题`。
 * 括号编号 `(1)` `（1）` `1)` 一律不算（那是小题），也不匹配「1 求…」这种无分隔符的正文。
 */
const QUESTION_NO = /^[\s\u3000]*(?:第\s*)?(\d{1,2})\s*(?:[.、．]|题)/;

/** 分值标注：`（10分）` `10 分` `满分 15 分` `本题 20 分` */
const SCORE = /(\d{1,3}(?:\.\d+)?)\s*分/g;

/** 小题行：`(1)` `（2）`，用来判断分值是不是逐小题给的 */
const SUB_NO = /^[\s\u3000]*[（(]\s*\d+\s*[)）]/;

/** 整卷总分标注：`满分 100 分` `总分 60 分` `本卷 100 分` `共计 100 分` */
const TOTAL_SCORE = /(?:满分|总分|全卷|本卷|卷面|共计|共)\s*[:：]?\s*(\d{1,3}(?:\.\d+)?)\s*分/;

/** 题号排序：先按数字，再按原文 */
function compareNo(left: string, right: string): number {
  const leftNum = Number.parseFloat(left);
  const rightNum = Number.parseFloat(right);
  const leftOk = Number.isFinite(leftNum);
  const rightOk = Number.isFinite(rightNum);
  if (leftOk && rightOk && leftNum !== rightNum) return leftNum - rightNum;
  if (leftOk !== rightOk) return leftOk ? -1 : 1;
  return left.localeCompare(right);
}

/**
 * 题号归一化：去掉括号、空格、句点与「第」「题」，
 * 让「（1）」「1)」「第 1 题」都能和文档里的「1」对上。
 */
export function normalizeNo(no: string): string {
  return (no ?? '')
    .replace(/[\s\u3000]/g, '')
    .replace(/^第/, '')
    .replace(/题$/, '')
    .replace(/[()（）[\].、．:：]/g, '')
    .trim();
}

/** 出现次数最多的分值 */
function mostCommon(values: number[]): number | null {
  if (values.length === 0) return null;
  const counter = new Map<number, number>();
  for (const value of values) counter.set(value, (counter.get(value) ?? 0) + 1);
  let best = values[0];
  let bestCount = 0;
  for (const [value, count] of counter) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

/** 把总分均摊到每题：保留两位小数，最后一题补掉舍入差 */
function spreadTotal(count: number, total = DEFAULT_TOTAL_SCORE): number[] {
  if (count <= 0) return [];
  const share = Math.round((total / count) * 100) / 100;
  const scores = Array.from({ length: count }, () => share);
  const diff = Math.round((total - share * count) * 100) / 100;
  scores[count - 1] = Math.round((share + diff) * 100) / 100;
  return scores;
}

/**
 * 一道题区段里的分值标注。
 * 分值通常写在题干末尾，题干可能有十几行，所以整段都要扫，
 * 不能只看题号后面两行——否则长题干就会漏分、退回整卷默认值。
 * 逐小题标分「(1)（5 分）(2)（5 分）」时，把小题分值相加当作本题满分。
 */
function scoreFromSegment(lines: string[]): number | null {
  const hits: Array<{ value: number; sub: boolean }> = [];
  for (const line of lines) {
    const isSub = SUB_NO.test(line);
    for (const match of line.matchAll(SCORE)) {
      const value = Number(match[1]);
      if (!Number.isFinite(value) || value <= 0 || value > 100) continue;
      hits.push({ value, sub: isSub });
    }
  }
  if (hits.length === 0) return null;
  const subHits = hits.filter((hit) => hit.sub);
  if (subHits.length >= 2) {
    const total = subHits.reduce((sum, hit) => sum + hit.value, 0);
    if (total > 0 && total <= 100) return Math.round(total * 100) / 100;
  }
  // 其余情况：分值写在整道题的最后，取最后一处
  return hits[hits.length - 1].value;
}

/**
 * 卷面写明的整卷总分（「满分 100 分」「总分 60 分」）。
 * 只看第一道题之前的说明区，避免把某道题写的分值当成整卷总分。
 */
export function findTotalScore(...texts: Array<string | null | undefined>): number | null {
  for (const text of texts) {
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    const firstQuestion = lines.findIndex((line) => QUESTION_NO.test(line));
    const head = firstQuestion >= 0 ? lines.slice(0, firstQuestion) : lines;
    for (const line of head) {
      const match = line.match(TOTAL_SCORE);
      if (!match) continue;
      const value = Number(match[1]);
      if (!Number.isFinite(value) || value <= 0 || value > 1000) continue;
      return value;
    }
  }
  return null;
}

/**
 * 从题目文本里解析题号与分值。
 * 先切出每道题的区段（本题题号行 → 下一题题号行之前），再在整段里找分值，
 * 这样分值写在题干末尾、或者逐小题标分，都能正确读到。
 */
export function parseQuestionPlan(
  ...texts: Array<string | null | undefined>
): PlannedQuestion[] {
  const plan: PlannedQuestion[] = [];
  const seen = new Set<string>();

  for (const text of texts) {
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    const heads: Array<{ no: string; index: number }> = [];
    lines.forEach((line, index) => {
      const match = line.match(QUESTION_NO);
      if (!match) return;
      heads.push({ no: match[1], index });
    });

    for (let cursor = 0; cursor < heads.length; cursor += 1) {
      const head = heads[cursor];
      if (seen.has(head.no)) continue;
      const end = cursor + 1 < heads.length ? heads[cursor + 1].index : lines.length;
      const fullScore = scoreFromSegment(lines.slice(head.index, end));
      seen.add(head.no);
      plan.push({
        no: head.no,
        fullScore: fullScore ?? 0,
        source: fullScore && fullScore > 0 ? 'explicit' : 'default',
      });
      if (plan.length >= MAX_QUESTIONS) break;
    }
    if (plan.length >= MAX_QUESTIONS) break;
  }

  return plan.sort((left, right) => compareNo(left.no, right.no));
}

/** 单题的原文区段：题干只能从本次作业的原文里取，不能拿学生照片里抄的题顶替 */
export interface QuestionSegment {
  no: string;
  /** 从本题题号行到下一题题号行之前的原文 */
  text: string;
  fullScore: number;
}

/**
 * 切出每道题在本次作业原文里的完整段落。
 *
 * 用途：批改时「题干」一律取自这里（教师发布的作业原文），
 * 不允许用学生照片里转写出来的题干——否则学生交错作业时，
 * 报告里会出现两套互相矛盾的题干，模型就会把题目和作答说反。
 */
export function parseQuestionSegments(
  ...texts: Array<string | null | undefined>
): QuestionSegment[] {
  const segments: QuestionSegment[] = [];
  const seen = new Set<string>();

  for (const text of texts) {
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    const heads: Array<{ no: string; index: number }> = [];
    lines.forEach((line, index) => {
      const match = line.match(QUESTION_NO);
      if (!match) return;
      heads.push({ no: match[1], index });
    });

    for (let cursor = 0; cursor < heads.length; cursor += 1) {
      const head = heads[cursor];
      if (seen.has(head.no)) continue;
      const end = cursor + 1 < heads.length ? heads[cursor + 1].index : lines.length;
      const body = lines.slice(head.index, end);
      const fullScore = scoreFromSegment(body);
      seen.add(head.no);
      segments.push({
        no: head.no,
        text: body.join('\n').trim(),
        fullScore: fullScore ?? 0,
      });
      if (segments.length >= MAX_QUESTIONS) break;
    }
    if (segments.length >= MAX_QUESTIONS) break;
  }

  return segments.sort((left, right) => compareNo(left.no, right.no));
}

/**
 * 答案文本里的严格分值标注：只认「（10 分）」这种带括号的写法，或「本题 / 满分 10 分」，
 * 不认答案正文里「可得 2 分」「给 1 分」这类过程描述——否则评分步骤会被误当成满分。
 */
const ANSWER_SCORE =
  /[（(]\s*(\d{1,3}(?:\.\d+)?)\s*分\s*[)）]|(?:本题|本小题|本大题|满分)\s*[:：]?\s*(\d{1,3}(?:\.\d+)?)\s*分/g;

/**
 * 答案里的整卷总分（「满分 30 分」「总分 20 分」「全卷 40 分」）。
 * 答案的整卷总分常写在最末尾，所以扫全文；但「本题满分 5 分」「每题 10 分」是单题分值，要排除。
 */
export function findAnswerTotal(...texts: Array<string | null | undefined>): number | null {
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(
      /(满分|总分|全卷|本卷|卷面|共计)\s*[:：]?\s*(\d{1,3}(?:\.\d+)?)\s*分/g,
    )) {
      const start = match.index ?? 0;
      const before = text.slice(Math.max(0, start - 6), start);
      if (/本题|每题|本小题|本大题|每小题|每道题/.test(before)) continue;
      const value = Number(match[2]);
      if (!Number.isFinite(value) || value <= 0 || value > 1000) continue;
      return value;
    }
  }
  return null;
}

/** 一道题里明确写出的本题分值（「本题 10 分」「本小题满分 5 分」），优先于步骤分求和 */
const EXPLICIT_QUESTION_SCORE =
  /(?:本题|本小题|本大题)\s*(?:满分|共)?\s*[:：]?\s*(\d{1,3}(?:\.\d+)?)\s*分/;

/**
 * 一道题在答案里的分值：答案里的「（3 分）」「（5 分）」「（6 分）」是累进步骤分，
 * 老师给分时**最后那一档就是这道题的满分**（3 分 → 5 分 → 6 分，本题满分 6 分），
 * 所以取这道题答案里最后一个分值，绝不做累加。
 * 若老师直接写了「本题 12 分」这类明确的本题总分，就用它。
 */
function answerSegmentScore(lines: string[]): number | null {
  const explicit = lines.join('\n').match(EXPLICIT_QUESTION_SCORE);
  if (explicit) {
    const value = Number(explicit[1]);
    if (Number.isFinite(value) && value > 0 && value <= 1000) {
      return Math.round(value * 100) / 100;
    }
  }
  let last: number | null = null;
  for (const line of lines) {
    // 不含题号的整卷说明行（「本卷满分 30 分」）是整卷总分，不算这一题的分值
    if (!QUESTION_NO.test(line) && TOTAL_SCORE.test(line)) continue;
    for (const match of line.matchAll(ANSWER_SCORE)) {
      const value = Number(match[1] ?? match[2]);
      if (!Number.isFinite(value) || value <= 0 || value > 1000) continue;
      last = Math.round(value * 100) / 100;
    }
  }
  return last;
}

/**
 * 答案（评分标准）里的分数划分 —— 满分口径的最高优先级：
 * 1. 答案里每道题的「（3 分）」「（5 分）」「（6 分）」是累进步骤分，最后那一档才是这道题的满分
 *    （3 分 → 5 分 → 6 分，本题满分 6 分），各题满分相加 = 整卷总分；
 * 2. 答案里写明整卷总分（「满分 30 分」「共 20 分」）时以写明的为准；
 * 3. 答案里一点分数都没有才返回 null，交回题目分值 / 默认 100 分。
 */
function resolveAnswerScores(
  answerTexts: Array<string | null | undefined>,
  count: number,
): number[] | null {
  const size = Math.max(1, count);
  for (const text of answerTexts) {
    if (!text || !text.trim()) continue;
    const lines = text.split(/\r?\n/);
    /** 按题号行切段，每段就是一道题的答案（含它的小题和步骤分） */
    const heads: number[] = [];
    lines.forEach((line, index) => {
      if (QUESTION_NO.test(line)) heads.push(index);
    });
    const perQuestion: number[] = [];
    heads.forEach((start, position) => {
      const end = position + 1 < heads.length ? heads[position + 1] : lines.length;
      const score = answerSegmentScore(lines.slice(start, end));
      if (score !== null) perQuestion.push(score);
    });
    /** 答案的整卷总分常写在末尾，用全文扫描的版本，且排除「本题 / 每题」的单题分值 */
    const declared = findAnswerTotal(text);
    if (perQuestion.length === 0) {
      if (declared !== null) return spreadTotal(size, declared);
      continue;
    }
    const stepSum = perQuestion.reduce((sum, value) => sum + value, 0);
    /** 逐题步骤分求和与题数一致：一一对应落库，总分就是各题之和 */
    if (perQuestion.length === size) {
      if (declared !== null && Math.abs(declared - stepSum) > 0.01) {
        return spreadTotal(size, declared);
      }
      return perQuestion;
    }
    return spreadTotal(size, declared ?? stepSum);
  }
  return null;
}

/**
 * 出题清单（核心规则，先看有没有写分数）：
 * - 答案（评分标准）里写了分数划分：满分一律按答案的总分来定；
 * - 题目里写了分数：一律按写的分数算，绝不用整卷默认值覆盖；
 * - 整份作业一点分数都没写：卷面写了「满分 60 分」就按 60 均摊，没写才用默认 100 分；
 * - 只有部分题写了分数：已写原样保留，没写的题优先用「整卷总分 − 已写之和」均摊，
 *   卷面没写总分时用已写分值的众数补齐；
 * - 文档里一个「1.」类编号都没有：整份作业按 1 道题算。
 */
export function resolveQuestionPlan(
  texts: Array<string | null | undefined>,
  observed: Array<{ no: string; fullScore: number }> = [],
  /** 答案（评分标准）原文：里面写了分数划分时，满分以它为准 */
  answerTexts: Array<string | null | undefined> = [],
): PlannedQuestion[] {
  const planned = parseQuestionPlan(...texts);
  /** 卷面写明的整卷总分（没写为 null） */
  const declaredTotal = findTotalScore(...texts);

  /**
   * 答案里写了分数划分就按答案的总分算——答案本身就是评分标准，比题目里的分值更权威；
   * 答案没写分数才回到题目文本解析，最后还是没写才用默认 100 分。
   */
  const answerScores = resolveAnswerScores(answerTexts, planned.length || 1);
  if (answerScores) {
    if (planned.length === 0) return [{ no: '1', fullScore: answerScores[0], source: 'explicit' }];
    return planned.map((item, index) => ({
      no: item.no,
      fullScore: answerScores[index],
      source: 'explicit',
    }));
  }

  // 没有任何「1.」类编号：整份作业就是一道题
  if (planned.length === 0) {
    // 这一题自己写了分数就按写的算，只有完全没写时才用卷面总分 / 默认 100 分
    const singleScore = scoreFromSegment(
      texts
        .filter((text): text is string => Boolean(text))
        .flatMap((text) => text.split(/\r?\n/)),
    );
    const single = singleScore ?? declaredTotal ?? DEFAULT_TOTAL_SCORE;
    return [
      { no: '1', fullScore: single, source: singleScore || declaredTotal ? 'explicit' : 'default' },
    ];
  }

  const observedScores = new Map<string, number>();
  for (const item of observed) {
    const key = normalizeNo(item.no);
    if (!key) continue;
    const score = Number(item.fullScore);
    if (!Number.isFinite(score) || score <= 0) continue;
    observedScores.set(key, Math.max(observedScores.get(key) ?? 0, score));
  }

  const anyScored = planned.some((item) => item.fullScore > 0);
  if (!anyScored) {
    // 整份作业一点分数都没写：卷面写了总分就按那个总分均摊，没写才用默认 100 分
    const shares = spreadTotal(planned.length, declaredTotal ?? DEFAULT_TOTAL_SCORE);
    return planned.map((item, index) => ({
      no: item.no,
      fullScore: shares[index],
      source: declaredTotal !== null ? 'explicit' : 'default',
    }));
  }

  const writtenScores = planned.filter((item) => item.fullScore > 0).map((item) => item.fullScore);
  const missingCount = planned.length - writtenScores.length;
  const writtenSum =
    Math.round(writtenScores.reduce((sum, score) => sum + score, 0) * 100) / 100;
  /** 卷面写了整卷总分、还有没标分值的题：把剩下的分数均摊给它们 */
  const restShare =
    declaredTotal !== null && missingCount > 0 && declaredTotal > writtenSum
      ? Math.round(((declaredTotal - writtenSum) / missingCount) * 100) / 100
      : null;
  const fallback = mostCommon(writtenScores) ?? DEFAULT_FULL_SCORE;

  return planned.map((item) => {
    // 写了分数就按写的算
    if (item.fullScore > 0) return item;
    if (restShare !== null && restShare > 0)
      return { no: item.no, fullScore: restShare, source: 'explicit' as const };
    const observedScore = observedScores.get(normalizeNo(item.no)) ?? 0;
    return {
      no: item.no,
      fullScore: observedScore > 0 ? observedScore : fallback,
      source: observedScore > 0 ? ('graded' as const) : ('default' as const),
    };
  });
}

/** 从批改结果里取「每题满分」（同一题多名学生时取最大，避免个别识别偏低） */
export function observedFromItems(items: GradedItem[]): Array<{ no: string; fullScore: number }> {
  const byNo = new Map<string, number>();
  for (const item of items) {
    const no = (item.no ?? '').trim();
    if (!no) continue;
    const score = Number(item.full_score);
    if (!Number.isFinite(score) || score <= 0) continue;
    byNo.set(no, Math.max(byNo.get(no) ?? 0, score));
  }
  return [...byNo.entries()].map(([no, fullScore]) => ({ no, fullScore }));
}

/**
 * 用批改结果里的小题满分校正计划分值。
 *
 * 典型场景：题目和答案都没写分数时，计划按「整卷 100 分」占位；
 * 批改却把这道题拆成两个小题各 25 分，那本题满分就是 50 分，
 * 不能再用 100 分当分母，否则「40/50」会显示成「40/100」。
 * 老师/答案里显式写了分值的题保持不动。
 */
export function reconcilePlanWithItems(
  plan: PlannedQuestion[],
  items: GradedItem[],
): PlannedQuestion[] {
  if (plan.length === 0 || items.length === 0) return plan;
  const subTotals = new Map<string, number>();
  for (const item of items) {
    const subs = item.sub_items ?? [];
    if (subs.length === 0) continue;
    const sum = subs.reduce((acc, sub) => acc + (Number(sub.full_score) || 0), 0);
    if (!(sum > 0)) continue;
    const key = normalizeNo(item.no);
    if (!key) continue;
    const rounded = Math.round(sum * 100) / 100;
    subTotals.set(key, Math.max(subTotals.get(key) ?? 0, rounded));
  }
  if (subTotals.size === 0) return plan;
  return plan.map((question) => {
    if (question.source === 'explicit') return question;
    const sub = subTotals.get(normalizeNo(question.no));
    if (!sub || Math.abs(sub - question.fullScore) < 0.01) return question;
    return { ...question, fullScore: sub, source: 'graded' as const };
  });
}

/**
 * 把批改结果里每题的满分对齐到清单分值。
 *
 * 模型常把「整卷占位满分」抄进每题（题目拆了小题、满分却写 100），
 * 逐题展示就会变成「40/100」；这里统一以清单分值为准，得分不动。
 */
export function alignItemsToPlan(plan: PlannedQuestion[], items: GradedItem[]): GradedItem[] {
  if (plan.length === 0) return items;
  const byNo = new Map<string, number>();
  for (const question of plan) {
    const key = normalizeNo(question.no);
    if (key) byNo.set(key, question.fullScore);
  }
  return items.map((item) => {
    const full = byNo.get(normalizeNo(item.no));
    if (!full || Math.abs(full - item.full_score) < 0.01) return item;
    return { ...item, full_score: full };
  });
}

/**
 * 把批改结果里的题号对到清单里：
 * - 精确匹配优先，其次按归一化题号匹配（「（1）」「1)」都能对上「1」）；
 * - 整卷只有一题（教师题目里没有「1.」类编号）时，全部小题都归到这一题；
 * - 对不上返回 null，由调用方决定怎么兜底。
 */
export function matchPlanNo(plan: PlannedQuestion[], no: string): string | null {
  const raw = (no ?? '').trim();
  if (!raw || plan.length === 0) return null;
  const exact = plan.find((question) => question.no === raw);
  if (exact) return exact.no;
  const key = normalizeNo(raw);
  const normalized = plan.find((question) => normalizeNo(question.no) === key);
  if (normalized) return normalized.no;
  if (plan.length === 1) return plan[0].no;
  return null;
}

/**
 * 把识别出的题目严格对齐到本次作业的题目清单（发布多少题就批改多少题）：
 * - 发布的作业有几道题，结果就只有几道题，学生多交的题目一律丢弃，不进入批改；
 * - 第一轮：题号能对上的，按清单位置就位（只做归一化匹配，「(1)」不会顶掉「1」）；
 * - 第二轮：对不上的题按学生作答顺序依次补空位，题号改写成清单题号，
 *   那一段的区域坐标跟着一起搬过来——它本来就是这份作答的位置，截图不会错位；
 * - 第三轮：仍然空着的位置就是没作答的题，补空占位（0 分 / 未作答）。
 */
export function alignQuestionsToPlan(
  plan: PlannedQuestion[],
  questions: RecognizedQuestion[],
): RecognizedQuestion[] {
  if (plan.length === 0 || questions.length === 0) return questions;

  const slots: Array<RecognizedQuestion | null> = plan.map(() => null);
  const used = questions.map(() => false);

  questions.forEach((question, index) => {
    const key = normalizeNo(question.no);
    if (!key) return;
    const slot = plan.findIndex(
      (item, itemIndex) => !slots[itemIndex] && normalizeNo(item.no) === key,
    );
    if (slot < 0) return;
    slots[slot] = { ...question, no: plan[slot].no, full_score: plan[slot].fullScore };
    used[index] = true;
  });

  let cursor = 0;
  for (let slot = 0; slot < plan.length; slot += 1) {
    if (slots[slot]) continue;
    while (cursor < questions.length && used[cursor]) cursor += 1;
    if (cursor >= questions.length) break;
    slots[slot] = { ...questions[cursor], no: plan[slot].no, full_score: plan[slot].fullScore };
    used[cursor] = true;
  }

  return slots.map(
    (question, index) =>
      question ?? {
        no: plan[index].no,
        stem: '',
        answer: '',
        full_score: plan[index].fullScore,
        region: null,
      },
  );
}

/** 清单总分 */
export function planTotalScore(plan: PlannedQuestion[]): number {
  const total = plan.reduce((sum, item) => sum + item.fullScore, 0);
  return Math.round(total * 100) / 100;
}

/** 作业行里与满分口径相关的字段 */
export interface AssignmentPlanSource {
  /** 发布作业时确定的题目分值清单 */
  question_plan?: PlannedQuestion[] | null;
  description?: string | null;
  question_text?: string | null;
  /** 答案（评分标准）：里面写了分数划分时，满分以答案的总分为准 */
  answer_text?: string | null;
}

/**
 * 本次作业的题目分值清单（满分口径的唯一来源）：
 * 1. 答案（评分标准）里写明了整卷总分（「满分 30 分」「共 20 分」）：按答案的总分算；
 * 2. 否则用发布作业时落库的分值（教师写了多少分就按多少分）；
 * 3. 老作业没存分值时才按答案逐题分值 / 题目文本解析；
 * 4. 都没写分值，整卷按 100 分计（均摊到各题）。
 */
export function planForAssignment(source: AssignmentPlanSource): PlannedQuestion[] {
  const stored = source.question_plan;
  let basePlan: PlannedQuestion[] = [];
  if (Array.isArray(stored) && stored.length > 0) {
    basePlan = stored
      .map((item) => ({
        no: String(item?.no ?? '').trim(),
        fullScore: Math.round((Number(item?.fullScore) || 0) * 100) / 100,
      }))
      .filter((item) => item.no.length > 0 && item.fullScore > 0);
  }
  if (basePlan.length === 0) {
    basePlan = resolveQuestionPlan([source.description, source.question_text], [], [source.answer_text]);
  }

  /**
   * 答案里写明整卷总分时以答案为准——答案就是评分标准，老师按答案里的分数划分给分。
   * 只认「满分 / 总分 / 共 X 分」这类整卷标注，避免把答案正文里的步骤分误当成满分。
   */
  const answerTotal = findAnswerTotal(source.answer_text);
  if (answerTotal !== null && answerTotal > 0) {
    if (basePlan.length === 0) return [{ no: '1', fullScore: answerTotal }];
    const shares = spreadTotal(basePlan.length, answerTotal);
    return basePlan.map((item, index) => ({ no: item.no, fullScore: shares[index] }));
  }

  /**
   * 答案里没有整卷总分，但有逐题步骤分（「（2 分）」「（3 分）」）：同一道题的步骤分相加
   * 就是这道题的满分。落库的口径与答案矛盾时以答案为准，避免老数据沿用错值。
   */
  const count = basePlan.length;
  const answerScores = resolveAnswerScores([source.answer_text], Math.max(1, count));
  if (answerScores && answerScores.length > 0) {
    if (count === 0) return [{ no: '1', fullScore: answerScores[0] }];
    const answerSum = answerScores.reduce((sum, value) => sum + value, 0);
    const planSum = basePlan.reduce((sum, item) => sum + item.fullScore, 0);
    if (answerSum > 0 && Math.abs(answerSum - planSum) > 0.01) {
      /** 答案逐题分值数与题目数一致时一一对应，不能均摊（各题分值本来就不同） */
      const shares =
        answerScores.length === count ? answerScores : spreadTotal(count, answerSum);
      return basePlan.map((item, index) => ({ no: item.no, fullScore: shares[index] }));
    }
  }

  return basePlan;
}


/**
 * 按清单结算一份提交：
 * 清单里的题有作答记录就取实得分，没有就算 0 分（未提交），
 * 分母始终是整份作业的满分。
 * 「整卷一道题」的情况下，模型可能把小题拆成多条，这里把它们合并算这一题的得分。
 */
export function scoreAgainstPlan(
  plan: PlannedQuestion[],
  items: GradedItem[],
): { earned: number; full: number; answered: number } {
  const exact = new Map<string, GradedItem>();
  const byNormalized = new Map<string, GradedItem>();
  for (const item of items) {
    const raw = (item.no ?? '').trim();
    if (raw) exact.set(raw, item);
    const key = normalizeNo(raw);
    if (key && !byNormalized.has(key)) byNormalized.set(key, item);
  }

  let earned = 0;
  let answered = 0;
  for (const question of plan) {
    const item =
      exact.get(question.no) ??
      byNormalized.get(normalizeNo(question.no)) ??
      null;
    if (!item) continue;
    answered += 1;
    earned += Number(item.score) || 0;
  }

  // 整卷只有一题：把识别出来的全部小题分数合并成这一题的得分
  if (plan.length === 1 && answered === 0 && items.length > 0) {
    answered = 1;
    earned = items.reduce((sum, item) => sum + (Number(item.score) || 0), 0);
  }

  return {
    earned: Math.round(earned * 100) / 100,
    full: planTotalScore(plan),
    answered,
  };
}
