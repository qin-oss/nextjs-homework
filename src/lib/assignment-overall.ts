import { deriveErrorType } from '@/lib/grading';
import {
  DEFAULT_TOTAL_SCORE,
  matchPlanNo,
  planTotalScore,
  scoreAgainstPlan,
  type PlannedQuestion,
} from '@/lib/question-plan';
import type { GradedItem, GradingPayload } from '@/lib/types';

type GradingItemForStats = GradedItem;

export interface SubmissionRow {
  id: string;
  student_id: string;
  student_name: string | null;
  student_no: string | null;
  /** 学习通身份：打回时给这个 cxid 发站内信，列表接口必须带上 */
  student_cxid?: string | null;
  status: string;
  total_questions: number;
  correct_count: number;
  earned_score: string | null;
  full_score: string | null;
  grading: GradingPayload | null;
  /** 是否补交（截止之后才交上来），教师端用于打标签 */
  is_late: boolean;
  /** 学生上传的原图 fileId（列表里做缩略图，点开看完整原图） */
  image_file_ids: string[] | null;
  created_at: string;
}

export function num(value: string | null): number {
  const parsed = value === null ? NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * 薄弱知识点只收真正的小知识点：模型偶尔把「提交内容与本次作业不符」「图片无法识别」
 * 这类系统判断写进 weaknesses，它们不是知识点，不能出现在薄弱知识点里。
 */
const WEAKNESS_NOISE = ['不符', '无关', '无法识别', '看不清', '转人工', '未作答', '空白', '缺失'];

function isWeaknessLabel(label: string): boolean {
  if (!label || label.length > 24) return false;
  return !WEAKNESS_NOISE.some((word) => label.includes(word));
}

function topEntries(counter: Record<string, number>, limit: number) {
  return Object.entries(counter)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([label, count]) => ({ label, count }));
}

/** 由全部提交汇总班级整体分析：分数分布、题目得分率、错因与共性问题 */
export function buildOverallAnalysis(
  rows: SubmissionRow[],
  plan: PlannedQuestion[],
  studentCount: number,
) {
  const graded = rows.filter((row) => row.status === 'graded');
  const planFull = planTotalScore(plan);
  /**
   * 满分口径：发布作业写了分值就以发布分值为准；
   * 历史作业没把分值落库、清单只能回落到默认 100 分时，改用提交记录里的实际满分
   * （满分 20 分 / 30 分的作业不能画成 80-100 的区间）。
   */
  const recordedFullCounter = new Map<number, number>();
  for (const row of graded) {
    const value = Number(row.full_score);
    if (!Number.isFinite(value) || value <= 0) continue;
    recordedFullCounter.set(value, (recordedFullCounter.get(value) ?? 0) + 1);
  }
  let recordedFull = 0;
  let recordedFullCount = 0;
  for (const [value, count] of recordedFullCounter) {
    if (count > recordedFullCount) {
      recordedFull = value;
      recordedFullCount = count;
    }
  }
  const totalFull =
    planFull > 0 && planFull !== DEFAULT_TOTAL_SCORE
      ? planFull
      : recordedFull > 0
        ? recordedFull
        : planFull;
  /** 分发口径不一致时把清单分值按比例缩放到实际满分，保证逐题满分、得分、得分率同源 */
  const effectivePlan =
    planFull > 0 && Math.abs(totalFull - planFull) > 0.01
      ? plan.map((question) => ({
          ...question,
          fullScore: Math.round(question.fullScore * (totalFull / planFull) * 100) / 100,
        }))
      : plan;
  /** 每份提交按整份作业结算：没作答的题不算分，分母始终是作业满分 */
  const settled = graded.map((row) => {
    const items = (row.grading?.items ?? []) as GradingItemForStats[];
    const { earned } = scoreAgainstPlan(effectivePlan, items);
    return {
      row,
      items,
      earned,
      rate: totalFull > 0 ? Math.round((earned / totalFull) * 1000) / 10 : null,
    };
  });
  const rates = settled
    .map((item) => item.rate)
    .filter((value): value is number => value !== null);

  const avgRate = rates.length
    ? Math.round((rates.reduce((sum, value) => sum + value, 0) / rates.length) * 10) / 10
    : null;
  const highest = rates.length ? Math.max(...rates) : null;
  const lowest = rates.length ? Math.min(...rates) : null;
  /** 最高分 / 最低分：按整数分结算后的实际得分，不是百分比 */
  const scores = settled.map((item) => Math.round(item.earned * 10) / 10);
  const highestScore = scores.length ? Math.max(...scores) : null;
  const lowestScore = scores.length ? Math.min(...scores) : null;

  /**
   * 得分分布区间按本次作业的真实满分切 5 段：
   * 满分 20 分就是 16-20 / 12-16 / 8-12 / 4-8 / 0-4，满分 100 分才是 80-100 / 60-80 …。
   * 满分 10 分以上边界取整，避免出现 4.4-8.8 这种读不懂的刻度。
   */
  const bucketStep = totalFull > 0 ? totalFull / 5 : 20;
  const boundary = (value: number) =>
    totalFull >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  const buckets = [4, 3, 2, 1, 0].map((index) => {
    const from = boundary(bucketStep * index);
    const to = index === 4 ? Math.round(totalFull * 100) / 100 : boundary(bucketStep * (index + 1));
    return { label: `${from}-${to}`, min: from, count: 0 };
  });
  for (const value of scores) {
    const bucket = buckets.find((item) => value >= item.min);
    if (bucket) bucket.count += 1;
  }

  const byQuestion = new Map<
    string,
    {
      no: string;
      attempts: number;
      fullScore: number;
      totalScore: number;
      wrongCount: number;
      errorTypes: Record<string, number>;
      tags: Record<string, number>;
      /** 该题做错或未作答的学生，用于教师定位到人 */
      wrongStudents: Array<{ name: string; no: string | null; errorType: string }>;
      /** 该题的全部作答学生（含得分与判定），用于已交/未交名单 */
      students: Array<{
        id: string;
        name: string;
        no: string | null;
        score: number;
        fullScore: number;
        verdict: string;
        errorType: string;
      }>;
      /** 这道题里各个小题（(1)(2)…）的独立统计：小题和题目一样分开统计 */
      subQuestions: Array<{
        no: string;
        attempts: number;
        fullScore: number;
        totalScore: number;
        wrongCount: number;
        errorTypes: Record<string, number>;
        students: Array<{
          id: string;
          name: string;
          no: string | null;
          score: number;
          fullScore: number;
          verdict: string;
          errorType: string;
        }>;
      }>;
    }
  >();

  const errorTypeCounter: Record<string, number> = {};
  const weaknessCounter: Record<string, number> = {};

  // 先按题目清单铺满：整份作业里的题都要出现，没人作答的题提交率为 0
  for (const question of effectivePlan) {
    byQuestion.set(question.no, {
      no: question.no,
      attempts: 0,
      fullScore: question.fullScore,
      totalScore: 0,
      wrongCount: 0,
      errorTypes: {},
      tags: {},
      wrongStudents: [],
      students: [],
      subQuestions: [],
    });
  }

  for (const { row, items } of settled) {
    for (const item of items) {
      // 题号对到清单：小题「(1)」归到对应大题；整卷只有 1 题时全部小题合并成这一题
      const targetNo = matchPlanNo(effectivePlan, item.no) ?? item.no;
      const entry = byQuestion.get(targetNo) ?? {
        no: targetNo,
        attempts: 0,
        fullScore: item.full_score,
        totalScore: 0,
        wrongCount: 0,
        errorTypes: {},
        tags: {},
        wrongStudents: [],
        students: [],
        subQuestions: [],
      };
      entry.totalScore += item.score;
      /* 空白（没作答）不算答错：单独统计为「未作答」，也不进错因汇总 */
      const blank = item.verdict === 'blank';
      const wrong = item.verdict === 'wrong' || item.verdict === 'partial';
      const studentName = row.student_name?.trim() || '未命名学生';
      /* 模型经常只写批注不写 error_type：这里统一做兜底归类，历史数据也能算出逐题错因 */
      const itemErrorType = wrong
        ? deriveErrorType({
            verdict: item.verdict,
            error_type: item.error_type,
            error_step: item.error_step,
            basis: item.basis,
            analysis: item.analysis,
            tags: item.tags,
          })
        : '';
      // 同一学生的多个小题合并成这一题的一条作答记录，名单里不会出现重复的人
      const existing = entry.students.find((student) => student.id === row.student_id);
      if (existing) {
        existing.score = Math.round((existing.score + item.score) * 100) / 100;
        if (wrong && existing.verdict === 'correct') {
          existing.verdict = item.verdict;
          existing.errorType = itemErrorType;
        }
      } else {
        entry.students.push({
          id: row.student_id,
          name: studentName,
          no: row.student_no,
          score: item.score,
          fullScore: entry.fullScore,
          verdict: item.verdict,
          errorType: itemErrorType,
        });
      }
      entry.attempts = entry.students.length;

      /* 小题统计：小题和题目一样分开统计（已交人数、平均得分、错因占比） */
      for (const sub of item.sub_items ?? []) {
        /* 小题同样：空白（没作答）不算错因，只有真正答错/部分正确才计错 */
        const subWrong = sub.verdict === 'wrong' || sub.verdict === 'partial';
        const subErrorType = subWrong
          ? deriveErrorType({
              verdict: sub.verdict,
              error_type: sub.error_type,
              error_step: sub.error_step,
              basis: sub.basis,
              analysis: sub.analysis,
            })
          : '';
        let subEntry = entry.subQuestions.find((entryItem) => entryItem.no === sub.no);
        if (!subEntry) {
          subEntry = {
            no: sub.no,
            attempts: 0,
            fullScore: sub.full_score,
            totalScore: 0,
            wrongCount: 0,
            errorTypes: {},
            students: [],
          };
          entry.subQuestions.push(subEntry);
        }
        subEntry.totalScore += sub.score;
        subEntry.fullScore = Math.max(subEntry.fullScore, sub.full_score);
        const existingSub = subEntry.students.find((student) => student.id === row.student_id);
        if (existingSub) {
          existingSub.score = Math.round((existingSub.score + sub.score) * 100) / 100;
          if (subWrong && existingSub.verdict === 'correct') {
            existingSub.verdict = sub.verdict;
            existingSub.errorType = subErrorType;
          }
        } else {
          subEntry.students.push({
            id: row.student_id,
            name: studentName,
            no: row.student_no,
            score: sub.score,
            fullScore: sub.full_score,
            verdict: sub.verdict,
            errorType: subErrorType,
          });
        }
        subEntry.attempts = subEntry.students.length;
        if (subWrong) {
          subEntry.wrongCount += 1;
          if (subErrorType) {
            subEntry.errorTypes[subErrorType] = (subEntry.errorTypes[subErrorType] ?? 0) + 1;
          }
        }
      }

      if (wrong || blank) {
        if (wrong) entry.wrongCount += 1;
        const dup = entry.wrongStudents.some(
          (student) => student.name === studentName && student.no === row.student_no,
        );
        if (!dup) {
          entry.wrongStudents.push({
            name: studentName,
            no: row.student_no,
            /* 空白学生只登记名单（errorType 留空），前端按「未作答」展示，不算错因 */
            errorType: itemErrorType,
          });
        }
      }
      if (itemErrorType) {
        entry.errorTypes[itemErrorType] = (entry.errorTypes[itemErrorType] ?? 0) + 1;
        errorTypeCounter[itemErrorType] = (errorTypeCounter[itemErrorType] ?? 0) + 1;
      }
      for (const tag of item.tags ?? []) {
        entry.tags[tag] = (entry.tags[tag] ?? 0) + 1;
      }
      byQuestion.set(targetNo, entry);
    }
    for (const weakness of row.grading?.summary?.weaknesses ?? []) {
      const key = weakness.trim();
      if (isWeaknessLabel(key)) weaknessCounter[key] = (weaknessCounter[key] ?? 0) + 1;
    }
  }

  const questions = Array.from(byQuestion.values())
    .map((entry) => {
      const fullScore = Math.round(entry.fullScore * 10) / 10;
      const totalScore = Math.round(entry.totalScore * 10) / 10;
      const capacity = fullScore * entry.attempts;
      /* 小题统计：和题目同一套口径（已交人数、提交率、平均得分率、错因），小题也分开统计 */
      const subQuestions = entry.subQuestions
        .slice()
        .sort((left, right) => left.no.localeCompare(right.no))
        .map((sub) => {
          const subFullScore = Math.round(sub.fullScore * 10) / 10;
          const subTotalScore = Math.round(sub.totalScore * 10) / 10;
          const subCapacity = subFullScore * sub.attempts;
          return {
            no: sub.no,
            attempts: sub.attempts,
            fullScore: subFullScore,
            totalScore: subTotalScore,
            averageRate:
              subCapacity > 0 ? Math.round((subTotalScore / subCapacity) * 1000) / 10 : null,
            wrongCount: sub.wrongCount,
            wrongRate:
              sub.attempts > 0 ? Math.round((sub.wrongCount / sub.attempts) * 1000) / 10 : null,
            /* 未作答不是错因：单独计数，错因面板只统计真实错误 */
            blankCount: sub.students.filter((student) => student.verdict === 'blank').length,
            submittedCount: sub.attempts,
            submittedRate:
              studentCount > 0
                ? Math.min(100, Math.round((sub.attempts / studentCount) * 1000) / 10)
                : null,
            unsubmittedCount: Math.max(0, studentCount - sub.attempts),
            topErrors: topEntries(sub.errorTypes, 2),
            students: sub.students,
          };
        });
      return {
        no: entry.no,
        attempts: entry.attempts,
        fullScore,
        totalScore,
        averageRate:
          capacity > 0 ? Math.round((totalScore / capacity) * 1000) / 10 : null,
        wrongCount: entry.wrongCount,
        wrongRate:
          entry.attempts > 0 ? Math.round((entry.wrongCount / entry.attempts) * 1000) / 10 : null,
        /* 未作答不是错因：单独计数，错因面板只统计真实错误 */
        blankCount: entry.students.filter((student) => student.verdict === 'blank').length,
        /** 本题已交人数与提交率：分母是班级应做这份作业的人数 */
        submittedCount: entry.attempts,
        submittedRate:
          studentCount > 0
            ? Math.min(100, Math.round((entry.attempts / studentCount) * 1000) / 10)
            : null,
        unsubmittedCount: Math.max(0, studentCount - entry.attempts),
        topErrors: topEntries(entry.errorTypes, 2),
        topTags: topEntries(entry.tags, 3),
        wrongStudents: entry.wrongStudents.slice(0, 12),
        students: entry.students,
        subQuestions,
      };
    })
    .sort((a, b) => {
      const left = Number.parseFloat(a.no) || 0;
      const right = Number.parseFloat(b.no) || 0;
      if (left !== right) return left - right;
      return a.no.localeCompare(b.no);
    });

  return {
    submittedCount: rows.length,
    gradedCount: graded.length,
    /** 本次作业满分：得分分布区间与得分率的分母，按发布作业的分值算 */
    fullScore: Math.round(totalFull * 100) / 100,
    avgRate,
    highest,
    lowest,
    highestScore,
    lowestScore,
    buckets,
    questions,
    errorTypes: topEntries(errorTypeCounter, 6),
    weaknesses: topEntries(weaknessCounter, 5),
  };
}
