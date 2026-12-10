'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  BarChart3,
  BookOpen,
  ChevronRight,
  FileSpreadsheet,
  Loader2,
  ShieldAlert,
  TriangleAlert,
  UserRound,
} from 'lucide-react';

import { apiDownload, apiGet, apiPatch, apiPost, apiStream, consumeSse } from '@/lib/api-client';
import { buildAssignmentLink, sendChaoxingNotice } from '@/lib/notify';
import { MathText } from '@/components/math-text';
import { stripHeadNo } from '@/lib/question-marks';
import { parseQuestionSegments } from '@/lib/question-plan';
import { ResultPanel } from '@/components/result-panel';
import { ScrollZoomImage } from '@/components/scroll-zoom-image';
import { GradingProcess } from './grading-process';
import { SubmissionMaterials } from './submission-materials';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import type { AssignmentDetailResponse, OverallQuestionStat, SubmissionSummary } from './types';
import type {
  GradeStreamEvent,
  GradingPayload,
  RecognitionPayload,
  SubmissionRecord,
} from '@/lib/types';

interface SubmissionDetailResponse {
  viewer: 'teacher' | 'student';
  submission: SubmissionRecord;
}

/** /api/assignments/[id]/similarity 返回结构：两两比对的雷同结果 */
interface SimilarityParty {
  id: string;
  studentId: string;
  name: string;
  no: string | null;
  earned: number | null;
  full: number | null;
  sharedQuestions: string[];
}

interface SimilarityPair {
  similarity: number;
  level: 'high' | 'medium';
  sameImage: boolean;
  a: SimilarityParty;
  b: SimilarityParty;
}

interface SimilarityBestMatch {
  peerId: string;
  peerName: string;
  similarity: number;
  level: 'high' | 'medium';
  sameImage: boolean;
  sharedQuestions: string[];
}

interface SimilarityResponse {
  assignmentId: string;
  title: string;
  submitted: number;
  analyzed: number;
  pairs: SimilarityPair[];
  bestMatch: Record<string, SimilarityBestMatch>;
  highCount: number;
}

/** 提交状态的中文文案：名单弹窗与列表共用一套说法 */
const STATUS_LABEL: Record<string, string> = {
  graded: '已批改',
  needs_review: '待人工确认',
  grading: '批改中',
  returned: '已打回',
  failed: '批改失败',
};


function Stat({
  label,
  value,
  hint,
  tone = 'tone-indigo',
  onClick,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: string;
  /** 传入后整张卡片变成可点击按钮（例如「提交情况」点开名单） */
  onClick?: () => void;
}) {
  const body = (
    <>
      <span className="absolute inset-y-2 left-0 w-[2px] rounded-full bg-[var(--tone)] opacity-70" />
      <p className="pl-2 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
        {label}
      </p>
      <p className="tone-text mt-1 pl-2 font-mono text-lg leading-none font-medium tabular-nums">
        {value}
      </p>
      {hint && <p className="mt-1 pl-2 text-[11px] leading-4 text-muted-foreground">{hint}</p>}
    </>
  );
  const base = `${tone} relative w-full overflow-hidden rounded-xl border border-border/70 bg-background/60 px-3 py-2.5 text-left`;
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={`${base} cursor-pointer transition-colors hover:border-[var(--tone-line)] hover:bg-[var(--tone-soft)]`}
      >
        {body}
      </button>
    );
  }
  return <div className={base}>{body}</div>;
}

function RateBar({ rate, tone = 'primary' }: { rate: number | null; tone?: 'primary' | 'wrong' }) {
  const width = rate === null ? 0 : Math.max(2, Math.min(100, rate));
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <div
        className={cn(
          'h-full rounded-full transition-[width] duration-300 ease-out',
          tone === 'primary' ? 'bg-primary/70' : 'bg-wrong/70',
        )}
        style={{ width: `${width}%` }}
      />
    </div>
  );
}

export function AssignmentAnalysis({
  assignmentId,
  onStudentCountChange,
}: {
  assignmentId: string;
  onStudentCountChange: () => void;
}) {
  const [detail, setDetail] = useState<AssignmentDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [opened, setOpened] = useState<SubmissionRecord | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [reparsing, setReparsing] = useState(false);
  /** 导出本次作业分析（Excel）：导出期间禁用按钮，避免重复下载 */
  const [exporting, setExporting] = useState(false);
  const [notice, setNotice] = useState('');
  /** 人工干预弹窗：给分 / 打回 */
  const [review, setReview] = useState<{ row: SubmissionSummary; mode: 'score' | 'return' } | null>(
    null,
  );
  const [reviewScore, setReviewScore] = useState('');
  const [reviewFull, setReviewFull] = useState('');
  const [reviewNote, setReviewNote] = useState('');
  const [reviewing, setReviewing] = useState(false);
  /** 重新批改：老师发现批改结果与本次作业对不上时，用原提交材料重跑一遍 */
  const [regrading, setRegrading] = useState(false);
  const [regradeStep, setRegradeStep] = useState('');
  /** 人工确认要看的学生原图：列表接口不带图，打开弹窗时按提交 id 单独取 */
  /** 人工确认要看到的材料：图片 / 文档 / 文字都放进来，学生交什么就显示什么 */
  const [reviewMaterial, setReviewMaterial] = useState<{
    images: string[];
    documents: string[];
    answerText: string;
    documentText: string;
    rotation: number;
  }>({ images: [], documents: [], answerText: '', documentText: '', rotation: 0 });
  const [reviewLoading, setReviewLoading] = useState(false);
  /** 逐题名单弹窗：当前查看的题目 */
  const [activeQuestion, setActiveQuestion] = useState<OverallQuestionStat | null>(null);
  /** 逐题名单弹窗当前查看的是已提交还是未提交 */
  const [listTab, setListTab] = useState<'submitted' | 'unsubmitted'>('submitted');
  /** 逐题名单弹窗里当前下钻的小题编号（null 表示看整道大题） */
  const [activeSubNo, setActiveSubNo] = useState<string | null>(null);
  /** 分析视图：overview 看整份作业，题号则只看这一题（把整体拆成单题） */
  const [questionView, setQuestionView] = useState<string>('overview');
  /** 整份作业的提交名单弹窗（提交情况卡片点开） */
  const [rosterOpen, setRosterOpen] = useState(false);
  const [rosterTab, setRosterTab] = useState<'submitted' | 'unsubmitted'>('submitted');
  /** 逐题共性错因：当前选中的题目编号 */
  const [errorQuestionNo, setErrorQuestionNo] = useState<string | null>(null);
  /** 已提交学生列表的筛选标签：补交 / 满分等，默认看全部 */
  const [listFilter, setListFilter] = useState<
    'all' | 'pending' | 'late' | 'perfect' | 'similar'
  >('all');
  /** 作业相似度：点「相似作业」标签时按需计算，避免每次打开分析页都跑两两比对 */
  const [similarityLoading, setSimilarityLoading] = useState(false);
  const [similarity, setSimilarity] = useState<SimilarityResponse | null>(null);
  const [similarityError, setSimilarityError] = useState('');
  /** 对比查看：把两位学生的原卷并排放在同一屏，方便直接核对是不是抄的 */
  const [comparePair, setComparePair] = useState<SimilarityPair | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareError, setCompareError] = useState('');
  const [compareSheets, setCompareSheets] = useState<{
    a: { images: string[]; rotation: number };
    b: { images: string[]; rotation: number };
  }>({ a: { images: [], rotation: 0 }, b: { images: [], rotation: 0 } });

  const load = useCallback(
    async (signal: { cancelled: boolean }) => {
      setLoading(true);
      setError('');
      try {
        const data = await apiGet<AssignmentDetailResponse>(`/api/assignments/${assignmentId}`);
        /* 切作业后旧请求后到不能覆盖新作业：这里按 signal 丢弃 */
        if (signal.cancelled) return;
        setDetail(data.assignment.id === assignmentId ? data : null);
      } catch (loadError) {
        if (signal.cancelled) return;
        setError(loadError instanceof Error ? loadError.message : '分析数据读取失败');
      } finally {
        if (!signal.cancelled) setLoading(false);
      }
    },
    [assignmentId],
  );

  useEffect(() => {
    /**
     * 作业批次隔离：换作业时先清空上一份作业的全部分析状态
     * （批改详情、打开的提交、逐题/错因/筛选/相似度/对比），避免旧批次数据串到新作业上。
     */
    const signal = { cancelled: false };
    setDetail(null);
    setOpened(null);
    setOpeningId(null);
    setActiveQuestion(null);
    setActiveSubNo(null);
    setErrorQuestionNo(null);
    setRosterOpen(false);
    setListFilter('all');
    setSimilarity(null);
    setSimilarityError('');
    setComparePair(null);
    setReview(null);
    setNotice('');
    void load(signal);
    return () => {
      signal.cancelled = true;
    };
  }, [load]);

  const openSubmission = async (row: SubmissionSummary) => {
    setOpeningId(row.id);
    setError('');
    try {
      const data = await apiGet<SubmissionDetailResponse>(`/api/submissions/${row.id}`);
      /* 只接受本作业的提交：防止并发的上一次请求把别的作业批改详情展示到本作业上 */
      if (data.submission.assignment_id !== assignmentId) {
        setError('这条提交不属于当前作业，请刷新后重试');
        return;
      }
      setOpened(data.submission);
    } catch (openError) {
      setError(openError instanceof Error ? openError.message : '读取学生批改详情失败');
    } finally {
      setOpeningId(null);
    }
  };

  /** 重新解析题目/答案文档：早期发布的作业文本层可能把公式丢成空白 */
  const handleReparse = async () => {
    if (!detail) return;
    setReparsing(true);
    setError('');
    setNotice('');
    try {
      const result = await apiPost<{ questionLength: number; answerLength: number }>(
        `/api/assignments/${detail.assignment.id}/reparse`,
        {},
      );
      setNotice(
        `已重新解析：题目 ${result.questionLength} 字、参考答案 ${result.answerLength} 字`,
      );
      await load({ cancelled: false });
    } catch (reparseError) {
      setError(reparseError instanceof Error ? reparseError.message : '重新解析失败');
    } finally {
      setReparsing(false);
    }
  };

  /** 导出本次作业分析：服务端生成 Excel 工作簿（概览/成绩/逐题/错因/逐题得分） */
  const handleExport = async () => {
    if (!detail || exporting) return;
    setExporting(true);
    setError('');
    setNotice('');
    try {
      const title = detail.assignment.title?.trim() || '作业';
      await apiDownload(`/api/assignments/${detail.assignment.id}/export`, `${title}分析.xlsx`);
      setNotice('已导出本次作业分析（Excel）');
    } catch (exportError) {
      setError(exportError instanceof Error ? exportError.message : '导出失败');
    } finally {
      setExporting(false);
    }
  };

  /**
   * 作业相似度：点「相似作业」标签时按需计算，结果给列表用。
   * force=true 表示强制重算（列表里提供「重新计算」）。
   */
  const loadSimilarity = async (force = false) => {
    if (!force && (similarity || similarityLoading)) return;
    setSimilarityLoading(true);
    setSimilarityError('');
    try {
      const data = await apiGet<SimilarityResponse>(
        `/api/assignments/${assignmentId}/similarity`,
      );
      setSimilarity(data);
    } catch (similarityLoadError) {
      setSimilarity(null);
      setSimilarityError(
        similarityLoadError instanceof Error ? similarityLoadError.message : '相似度计算失败',
      );
    } finally {
      setSimilarityLoading(false);
    }
  };

  /** 相似作业列表里点学生名，直接打开他的卷子核对 */
  const openSubmissionById = (submissionId: string) => {
    const row = detail?.submissions.find((item) => item.id === submissionId);
    if (!row) return;
    void openSubmission(row);
  };

  /**
   * 对比查看：把两位学生的原卷并排放在同一屏核对。
   * 列表接口不带原图，这里并发拉两份详情，拿到的图片与旋转角度直接喂给 ScrollZoomImage。
   */
  const openCompare = async (pair: SimilarityPair) => {
    setComparePair(pair);
    setCompareLoading(true);
    setCompareError('');
    setCompareSheets({ a: { images: [], rotation: 0 }, b: { images: [], rotation: 0 } });
    try {
      const [left, right] = await Promise.all([
        apiGet<SubmissionDetailResponse>(`/api/submissions/${pair.a.id}`),
        apiGet<SubmissionDetailResponse>(`/api/submissions/${pair.b.id}`),
      ]);
      setCompareSheets({
        a: {
          images: left.submission.image_file_ids ?? [],
          rotation:
            (left.submission.recognized as RecognitionPayload | null)?.image_rotation ?? 0,
        },
        b: {
          images: right.submission.image_file_ids ?? [],
          rotation:
            (right.submission.recognized as RecognitionPayload | null)?.image_rotation ?? 0,
        },
      });
    } catch (compareLoadError) {
      setCompareError(
        compareLoadError instanceof Error ? compareLoadError.message : '读取学生原卷失败',
      );
    } finally {
      setCompareLoading(false);
    }
  };

  /** 打开人工干预弹窗：score 给分 / return 打回；已在详情里拿到原图时直接复用，不再重复请求 */
  const openReview = (
    row: SubmissionSummary,
    mode: 'score' | 'return',
    cached?: {
      images: string[];
      rotation: number;
      documents?: string[];
      answerText?: string;
      documentText?: string;
    },
  ) => {
    setReview({ row, mode });
    setReviewScore(row.earned_score ?? '');
    /*
     * 满分口径跟发布作业一致：先取这份提交的满分（批改时按发布分值算出来的），
     * 再取整份作业的分值合计，只有作业根本没写分值时才回落到 100 分。
     */
    const rowFull = Number(row.full_score) || 0;
    const assignmentFull = Number(detail?.totalFullScore) || 0;
    setReviewFull(String(rowFull || assignmentFull || 100));
    setReviewNote('');
    setError('');
    setNotice('');
    if (cached) {
      setReviewMaterial({
        images: cached.images,
        documents: cached.documents ?? [],
        answerText: cached.answerText ?? '',
        documentText: cached.documentText ?? '',
        rotation: cached.rotation,
      });
      setReviewLoading(false);
      return;
    }
    // 人工确认必须看得见学生提交的材料：列表接口不带材料，这里按提交 id 再取一次
    setReviewMaterial({ images: [], documents: [], answerText: '', documentText: '', rotation: 0 });
    setReviewLoading(true);
    apiGet<SubmissionDetailResponse>(`/api/submissions/${row.id}`)
      .then((data) => {
        const recognition = data.submission.recognized as RecognitionPayload | null;
        setReviewMaterial({
          images: data.submission.image_file_ids ?? [],
          documents: data.submission.document_file_ids ?? [],
          answerText: data.submission.answer_text ?? '',
          documentText: recognition?.source_text ?? '',
          rotation: recognition?.image_rotation ?? 0,
        });
      })
      .catch((imageError: unknown) => {
        setError(imageError instanceof Error ? imageError.message : '读取学生提交的材料失败');
      })
      .finally(() => setReviewLoading(false));
  };

  /** 个人分析弹窗里也要能直接给分/打回：优先用列表行（字段齐全），取不到就用详情兜底 */
  const reviewRowFor = (record: SubmissionRecord): SubmissionSummary => {
    const row = detail?.submissions.find((item) => item.id === record.id);
    if (row) return row;
    return {
      id: record.id,
      student_id: record.student_id,
      student_name: record.student_name,
      student_no: record.student_no,
      status: record.status,
      total_questions: record.total_questions,
      correct_count: record.correct_count,
      earned_score: record.earned_score,
      full_score: record.full_score,
      rate: null,
      created_at: record.created_at,
    };
  };

  const submitReview = async () => {
    if (!review) return;
    setReviewing(true);
    setError('');
    try {
      if (review.mode === 'score') {
        const earned = Number(reviewScore);
        const full = Number(reviewFull);
        if (!Number.isFinite(earned) || earned < 0) throw new Error('请填写有效的得分');
        if (!Number.isFinite(full) || full <= 0) throw new Error('请填写有效的满分');
        if (earned > full) throw new Error('得分不能超过满分');
        await apiPatch(`/api/submissions/${review.row.id}`, {
          action: 'score',
          earned_score: earned,
          full_score: full,
          note: reviewNote,
        });
        setNotice(
          `${review.row.student_name || '该学生'}的作业已由老师人工给分：${earned} / ${full}`,
        );
      } else {
        await apiPatch(`/api/submissions/${review.row.id}`, {
          action: 'return',
          note: reviewNote,
        });
        /* 打回后发学习通站内信：学生不一定开着应用，站内信才提醒得到人 */
        const assignmentTitle = detail?.assignment.title ?? '作业';
        const notify = await sendChaoxingNotice({
          title: `作业《${assignmentTitle}》被老师打回，请重做后提交`,
          content: [
            `${review.row.student_name || '同学'}，作业《${assignmentTitle}》被老师打回了，请重做后重新提交。`,
            reviewNote ? `老师说明：${reviewNote}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
          touids: [review.row.student_cxid ?? opened?.student_cxid ?? null],
          /* 一条消息一个入口：正文最后一行短链接（?a=短码），不再塞图片、也不出现整串 UUID */
          linkUrl: buildAssignmentLink(assignmentId, detail?.assignment.short_code ?? null),
        });
        setNotice(
          notify.ok
            ? `${review.row.student_name || '该学生'}的作业已打回，这份记录已删除（等于没交），并已发学习通站内信提醒重做`
            : `${review.row.student_name || '该学生'}的作业已打回，这份记录已删除（等于没交）；站内信没发出去（${notify.message ?? '未知原因'}），请另外通知学生`,
        );
      }
      const targetId = review.row.id;
      setReview(null);
      /* 打回后提交记录已被删除，个人分析弹窗不能再停在旧记录上 */
      if (opened && opened.id === targetId) setOpened(null);
      await load({ cancelled: false });
      onStudentCountChange();
    } catch (reviewError) {
      setError(reviewError instanceof Error ? reviewError.message : '操作失败，请稍后重试');
    } finally {
      setReviewing(false);
    }
  };

  /**
   * 重新批改：老师发现这份提交的批改结果与本次作业对不上（题目与作答串了、题号错位、识别漏题）时，
   * 用原提交的照片 / 文档 / 文字，按本次作业的题目重跑一遍识别与批改，覆盖旧结果。
   */
  const handleRegrade = async () => {
    if (!opened || regrading) return;
    setRegrading(true);
    setRegradeStep('正在读取原提交材料…');
    setError('');
    try {
      const response = await apiStream('/api/submissions/grade', {
        assignmentId,
        submissionId: opened.id,
      });
      let failed = '';
      await consumeSse<GradeStreamEvent>(response, (event) => {
        if (event.type === 'stage') setRegradeStep(event.note ?? '正在重新识别与批改…');
        else if (event.type === 'error') failed = event.message;
      });
      if (failed) throw new Error(failed);
      const data = await apiGet<SubmissionDetailResponse>(`/api/submissions/${opened.id}`);
      setOpened(data.submission);
      await load({ cancelled: false });
      setNotice(`${opened.student_name || '该学生'}的作业已按本次作业题目重新批改`);
    } catch (regradeError) {
      setError(regradeError instanceof Error ? regradeError.message : '重新批改失败，请稍后重试');
    } finally {
      setRegrading(false);
      setRegradeStep('');
    }
  };

  if (loading) {
    return (
      <section className="card-paper flex min-h-64 items-center justify-center p-8">
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> 正在汇总班级数据…
        </p>
      </section>
    );
  }

  if (!detail) {
    return (
      <section className="card-paper flex min-h-64 flex-col items-center justify-center gap-2 p-8 text-center">
        <span className="icon-chip size-10 bg-destructive/10 text-destructive">
          <AlertCircle className="size-4.5" strokeWidth={1.9} />
        </span>
        <p className="mt-1 text-sm text-muted-foreground">{error || '作业不存在或无权查看'}</p>
      </section>
    );
  }

  const { assignment, overall, submissions, studentCount, answer, roster } = detail;
  /**
   * 该题未提交的学生：名单里有、但这道题没有作答记录。
   * 提交记录的 student_id 存的是账号 uid，不能直接和 students 表主键比，
   * 必须用 roster.user_id 对齐，学号作为兜底（账号未绑定时仍能对上）。
   */
  /** 弹窗当前粒度：选了小题就只看小题，否则看整道大题 */
  const activeSub = activeSubNo
    ? ((activeQuestion?.subQuestions ?? []).find((sub) => sub.no === activeSubNo) ?? null)
    : null;
  const viewStudents = activeSub ? activeSub.students : (activeQuestion?.students ?? []);
  const viewSubmittedRate = activeSub
    ? activeSub.submittedRate
    : (activeQuestion?.submittedRate ?? null);
  const viewSubmittedCount = activeSub
    ? activeSub.submittedCount
    : (activeQuestion?.submittedCount ?? 0);
  const viewUnsubmittedCount = activeSub
    ? activeSub.unsubmittedCount
    : (activeQuestion?.unsubmittedCount ?? 0);
  const viewAverageRate = activeSub
    ? activeSub.averageRate
    : (activeQuestion?.averageRate ?? null);
  const submittedUids = new Set(viewStudents.map((item) => item.id).filter(Boolean));
  const submittedNos = new Set(
    viewStudents.map((item) => (item.no ?? '').trim()).filter((no) => no.length > 0),
  );
  const notSubmitted = activeQuestion
    ? roster.filter((student) => {
        const uid = (student.user_id ?? '').trim();
        if (uid && submittedUids.has(uid)) return false;
        const no = (student.student_no ?? '').trim();
        if (no && submittedNos.has(no)) return false;
        return true;
      })
    : [];
  /**
   * 整份作业的未交名单：班级名单里有、但还没有提交记录的人。
   * 用 roster.user_id 对齐提交记录的 student_id，学号作为兜底。
   */
  const rosterSubmittedUids = new Set(
    submissions.map((row) => (row.student_id ?? '').trim()).filter(Boolean),
  );
  const rosterSubmittedNos = new Set(
    submissions.map((row) => (row.student_no ?? '').trim()).filter(Boolean),
  );
  const rosterPending = roster.filter((student) => {
    const uid = (student.user_id ?? '').trim();
    if (uid && rosterSubmittedUids.has(uid)) return false;
    const no = (student.student_no ?? '').trim();
    if (no && rosterSubmittedNos.has(no)) return false;
    return true;
  });
  const graded = submissions.filter((row) => row.status === 'graded');
  /**
   * 列表显示顺序：要老师动手的排最上面。
   * 待人工确认 → 批改中 → 已批改 → 已打回 → 失败；同一状态里先提交的先显示。
   */
  const statusWeight: Record<string, number> = {
    needs_review: 0,
    grading: 1,
    graded: 2,
    returned: 3,
    failed: 4,
  };
  const sortedSubmissions = [...submissions].sort((a, b) => {
    const diff = (statusWeight[a.status] ?? 5) - (statusWeight[b.status] ?? 5);
    if (diff !== 0) return diff;
    return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
  });
  const pendingCount = submissions.filter(
    (row) => row.status === 'needs_review' || row.status === 'grading',
  ).length;
  /**
   * 已提交学生列表的筛选标签：可只看补交、满分、待确认等；数量为 0 的标签不渲染，
   * 避免出现一排点了也没结果的死按钮。
   */
  /** 相似作业涉及的学生人数（去重）：筛选按钮上的数字 */
  const similarStudentCount = new Set(
    (similarity?.pairs ?? []).flatMap((pair) => [pair.a.id, pair.b.id]),
  ).size;
  /**
   * 相似作业列表：一位学生一行，行上写明「与某某同学作业相似」；
   * 点一行直接打开两人的原卷对比。同一学生可能出现在多行（与不同同学相似）。
   */
  const similarEntries = (similarity?.pairs ?? [])
    .flatMap((pair) => [
      {
        key: `${pair.a.id}-${pair.b.id}`,
        pair,
        self: pair.a,
        peer: pair.b,
        similarity: pair.similarity,
        level: pair.level,
        sameImage: pair.sameImage,
        sharedQuestions: pair.a.sharedQuestions,
      },
      {
        key: `${pair.b.id}-${pair.a.id}`,
        pair,
        self: pair.b,
        peer: pair.a,
        similarity: pair.similarity,
        level: pair.level,
        sameImage: pair.sameImage,
        sharedQuestions: pair.b.sharedQuestions,
      },
    ])
    .sort((left, right) => right.similarity - left.similarity);
  const listFilters: Array<{ key: typeof listFilter; label: string; count: number }> = [
    { key: 'all', label: '全部', count: submissions.length },
    {
      key: 'pending',
      label: '待确认',
      count: submissions.filter((row) => row.status === 'needs_review').length,
    },
    { key: 'late', label: '补交', count: submissions.filter((row) => row.is_late).length },
    { key: 'perfect', label: '满分', count: submissions.filter((row) => row.rate === 100).length },
    { key: 'similar', label: '相似作业', count: similarStudentCount },
  ];
  const visibleSubmissions = sortedSubmissions.filter((row) => {
    if (listFilter === 'all') return true;
    if (listFilter === 'pending') return row.status === 'needs_review';
    if (listFilter === 'late') return row.is_late === true;
    // 相似作业走单独的列表（一位学生一行，写明与谁相似），不复用这里
    if (listFilter === 'similar') return false;
    return row.rate === 100;
  });
  /**
   * 列表行的雷同标签：只写「最像的那位同学」，点「作业相似度」能看全部组合。
   * 相似度 ≥85% 标红（高度雷同），70~84% 标琥珀（疑似）。
   */
  const similarityTagOf = (row: SubmissionSummary) => {
    const match = similarity?.bestMatch[row.id];
    if (!match) return null;
    const high = match.level === 'high';
    const details = match.sameImage
      ? '提交的原图完全相同'
      : match.sharedQuestions.length > 0
        ? `第 ${match.sharedQuestions.join('、')} 题作答高度一致`
        : '整卷作答高度一致';
    return (
      <span
        className={cn(
          'inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] leading-4 whitespace-nowrap',
          high
            ? 'bg-destructive/10 text-destructive'
            : 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
        )}
        title={`与 ${match.peerName} 的作业相似度 ${match.similarity}% · ${details}`}
      >
        <ShieldAlert className="size-2.5" strokeWidth={2.2} />
        雷同 {match.similarity}% · {match.peerName}
      </span>
    );
  };
  const maxBucket = Math.max(1, ...overall.buckets.map((bucket) => bucket.count));
  /** 逐题共性错因当前选中的题目（未手动选过时默认第一题） */
  const activeErrorQuestion: OverallQuestionStat | null =
    overall.questions.find((question) => question.no === errorQuestionNo) ??
    overall.questions[0] ??
    null;
  const activeErrorTotal = (activeErrorQuestion?.topErrors ?? []).reduce(
    (sum, item) => sum + item.count,
    0,
  );
  /** 答错人数：已提交的作业不存在「空白」，没作答的题也按错因（本题未作答）计入 */
  const activeErrorWrongOnly = Math.max(0, activeErrorQuestion?.wrongCount ?? 0);
  /** 历史数据里可能残留整题空白标记，单独留一个计数用于兜底文案 */
  const activeErrorBlank = activeErrorQuestion?.blankCount ?? 0;
  /** 错误率分母是本题已交份数 */
  const activeErrorAnswerBase = Math.max(0, activeErrorQuestion?.attempts ?? 0);
  const activeErrorWrongRate =
    activeErrorAnswerBase > 0
      ? Math.round((activeErrorWrongOnly / activeErrorAnswerBase) * 1000) / 10
      : null;
  const activeErrorStatus = !activeErrorQuestion
    ? ''
    : activeErrorQuestion.submittedCount === 0
      ? '还没有人提交'
      : (() => {
          const parts: string[] = [];
          if (activeErrorWrongOnly > 0) {
            parts.push(
              `答错 ${activeErrorWrongOnly} 人${
                activeErrorWrongRate === null ? '' : ` · 错误率 ${activeErrorWrongRate}%`
              }`,
            );
          }
          if (activeErrorQuestion.unsubmittedCount > 0) {
            parts.push(`未提交 ${activeErrorQuestion.unsubmittedCount} 人`);
          }
          if (parts.length === 0) return '全班都答对了';
          if (activeErrorWrongOnly === 0) {
            return `已交的作答全部正确 · ${parts.join(' · ')}`;
          }
          return parts.join(' · ');
        })();
  const activeErrorEmptyHint = !activeErrorQuestion
    ? ''
    : activeErrorQuestion.submittedCount === 0
      ? '这道题还没有人提交，暂无错因'
      : activeErrorWrongOnly > 0
        ? '这批批改结果里没有登记具体错因，点学生可查看错处（重新批改会补上归类）'
        : activeErrorBlank > 0
          ? '这道题的作答内容没识别出来，已按错因计入（不会算成空白）'
          : '已交的同学都答对了，暂无错因';
  /** 答错学生（有错因）与名单里缺错因的学生分开展示 */
  const activeWrongStudents = (activeErrorQuestion?.wrongStudents ?? []).filter(
    (student) => student.errorType.length > 0,
  );
  const activeBlankStudents = (activeErrorQuestion?.wrongStudents ?? []).filter(
    (student) => student.errorType.length === 0,
  );

  /** 题号视图用的题目原文：题号由界面显示，正文剥掉行首编号，避免「第 2 题」后面又跟着「2.」 */
  const questionTextMap = new Map(
    parseQuestionSegments(assignment.question_text ?? '').map(
      (item) => [item.no, stripHeadNo(item.text)] as const,
    ),
  );
  const viewQuestion =
    questionView === 'overview'
      ? null
      : (overall.questions.find((item) => item.no === questionView) ?? null);
  const viewQuestionText = viewQuestion ? (questionTextMap.get(viewQuestion.no) ?? '') : '';
  /** 本题未交名单：班级名单里扣掉本题有作答记录的人 */
  const viewQuestionPending = viewQuestion
    ? roster.filter((student) => {
        const uid = (student.user_id ?? '').trim();
        const no = (student.student_no ?? '').trim();
        const hit = viewQuestion.students.some(
          (item) =>
            (uid && (item.id ?? '').trim() === uid) || (no && (item.no ?? '').trim() === no),
        );
        return !hit;
      })
    : [];
  /** 点学生看这份提交的批改详情 */
  const openStudentSubmission = (studentId: string) => {
    const row = submissions.find((item) => (item.student_id ?? '') === studentId);
    if (row) void openSubmission(row);
  };
  /** 本题参考答案：答案文本按题号切开，和题目一一对应 */
  const answerTextMap = new Map(
    parseQuestionSegments(answer?.text ?? '').map(
      (item) => [item.no, stripHeadNo(item.text)] as const,
    ),
  );
  const viewQuestionAnswer = viewQuestion ? (answerTextMap.get(viewQuestion.no) ?? '') : '';
  /**
   * 本题总分：优先用发布时的题目清单分值（这道题自己写了多少分就是多少），
   * 不能用整卷缩放后的统计分——那是按整卷满分折算出来的，和题目分值对不上。
   */
  const planFullScoreMap = new Map(
    (detail.questionPlan ?? []).map((item) => [item.no, item.fullScore] as const),
  );
  const viewFullScore = viewQuestion
    ? Math.round((planFullScoreMap.get(viewQuestion.no) ?? viewQuestion.fullScore) * 10) / 10
    : 0;
  /** 本题实际得分：只算真正作答的人，空白不算 0 分样本 */
  const viewScores = viewQuestion
    ? viewQuestion.students.filter((student) => student.verdict !== 'blank').map((s) => s.score)
    : [];
  const viewBestScore = viewScores.length > 0 ? Math.max(...viewScores) : null;
  const viewWorstScore = viewScores.length > 0 ? Math.min(...viewScores) : null;
  const viewAverageScore =
    viewScores.length > 0
      ? Math.round((viewScores.reduce((sum, value) => sum + value, 0) / viewScores.length) * 10) / 10
      : null;
  /** 本题得分分布：按本题总分切 5 档 */
  const viewBuckets = (() => {
    if (!viewQuestion || viewFullScore <= 0) return [] as Array<{ label: string; count: number }>;
    const labels = ['0-20%', '20-40%', '40-60%', '60-80%', '80-100%'];
    const counts = [0, 0, 0, 0, 0];
    for (const score of viewScores) {
      const pct = (score / viewFullScore) * 100;
      counts[Math.min(4, Math.max(0, Math.floor(pct / 20)))] += 1;
    }
    return labels.map((label, index) => ({ label, count: counts[index] }));
  })();
  const viewBucketMax = Math.max(1, ...viewBuckets.map((item) => item.count));

  return (
    <div className="flex flex-col gap-3">
      {error && (
        <p className="border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs leading-6 text-destructive">
          {error}
        </p>
      )}

      {notice && !error && (
        <p className="rounded-xl border border-primary/25 bg-primary/5 px-3.5 py-2.5 text-xs leading-6 text-primary">
          {notice}
        </p>
      )}

      {/* 视图切换：总览看整份作业，点题号只看这一题 */}
      {overall.questions.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setQuestionView('overview')}
            className={cn(
              'rounded-lg border px-2.5 py-1 font-mono text-[11px] transition-colors',
              questionView === 'overview'
                ? 'border-primary/60 bg-primary/10 text-primary'
                : 'border-border bg-card/70 text-muted-foreground hover:border-primary/40 hover:text-primary',
            )}
          >
            总览
          </button>
          {overall.questions.map((question) => (
            <button
              key={question.no}
              type="button"
              onClick={() => setQuestionView(question.no)}
              className={cn(
                'rounded-lg border px-2.5 py-1 font-mono text-[11px] transition-colors',
                questionView === question.no
                  ? 'border-primary/60 bg-primary/10 text-primary'
                  : 'border-border bg-card/70 text-muted-foreground hover:border-primary/40 hover:text-primary',
              )}
            >
              第 {question.no} 题
            </button>
          ))}
        </div>
      )}

      {/* 单题视图：这一题的题目、提交情况、名单与错因，不再和整份作业混在一屏 */}
      {viewQuestion && (
        <section className="card-paper p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="font-mono text-sm font-semibold text-primary">
              第 {viewQuestion.no} 题
            </h3>
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-muted-foreground">
              <span>本题总分 {viewFullScore} 分</span>
              {viewBestScore === null ? null : (
                <>
                  <span className="text-border">|</span>
                  <span>
                    最高 {viewBestScore} / 最低 {viewWorstScore} / 平均 {viewAverageScore}
                  </span>
                </>
              )}
              <span className="text-border">|</span>
              <span>
                已交 {viewQuestion.submittedCount}/
                {viewQuestion.submittedCount + viewQuestion.unsubmittedCount} 人
              </span>
              {viewQuestion.submittedRate === null ? null : (
                <>
                  <span className="text-border">|</span>
                  <span>提交率 {viewQuestion.submittedRate}%</span>
                </>
              )}
              {viewQuestion.averageRate === null ? null : (
                <>
                  <span className="text-border">|</span>
                  <span>平均得分率 {viewQuestion.averageRate}%</span>
                </>
              )}
            </p>
          </div>

          {viewQuestionText ? (
            <div className="mt-2 rounded-lg border border-border/60 bg-muted/25 px-2.5 py-2">
              <MathText
                text={viewQuestionText}
                className="block whitespace-pre-wrap text-sm leading-7 text-foreground [&_.katex]:text-[0.95em]"
              />
            </div>
          ) : (
            <p className="mt-2 text-[11px] leading-5 text-muted-foreground">
              这道题的原文没有记录，可点总览右上角「重新解析文档」补齐。
            </p>
          )}

          <div className="mt-2 rounded-lg border border-dashed border-border bg-muted/20 px-2.5 py-2">
            <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
              本题参考答案
            </p>
            {viewQuestionAnswer ? (
              <MathText
                text={viewQuestionAnswer}
                className="mt-1 block max-h-48 overflow-y-auto whitespace-pre-wrap text-sm leading-7 text-foreground [&_.katex]:text-[0.95em]"
              />
            ) : (
              <p className="mt-1 text-[11px] leading-5 text-muted-foreground">
                这道题没有录入参考答案。
              </p>
            )}
          </div>

          {viewBuckets.length > 0 && (
            <div className="mt-3">
              <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                本题得分分布 · 按本题总分 {viewFullScore} 分切 5 档
              </p>
              <ul className="mt-1.5 grid gap-1 sm:grid-cols-5">
                {viewBuckets.map((bucket) => (
                  <li key={bucket.label} className="rounded-lg border border-border/70 bg-card/60 px-2 py-1.5">
                    <p className="font-mono text-[10px] text-muted-foreground">{bucket.label}</p>
                    <p className="mt-0.5 flex items-baseline gap-1">
                      <span className="font-mono text-sm text-foreground">{bucket.count}</span>
                      <span className="text-[10px] text-muted-foreground">人</span>
                    </p>
                    <span className="mt-1 block">
                      <RateBar rate={(bucket.count / viewBucketMax) * 100} />
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {(viewQuestion.subQuestions ?? []).length > 0 && (
            <div className="mt-3">
              <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                小题统计
              </p>
              <div className="mt-1.5 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                {(viewQuestion.subQuestions ?? []).map((sub) => (
                  <div
                    key={sub.no}
                    className="rounded-lg border border-border/70 bg-card/60 px-2.5 py-1.5"
                  >
                    <p className="font-mono text-[11px] text-primary">
                      （{sub.no}）小题
                    </p>
                    <p className="mt-0.5 text-[11px] leading-5 text-muted-foreground">
                      已交 {sub.submittedCount}/{sub.submittedCount + sub.unsubmittedCount} 人
                      {sub.averageRate === null ? '' : ` · 平均得分率 ${sub.averageRate}%`}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="mt-3">
            <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
              本题共性错因
            </p>
            {viewQuestion.submittedCount === 0 ? (
              <p className="mt-1.5 text-[11px] leading-5 text-muted-foreground">
                这道题还没有人提交，暂无错因
              </p>
            ) : viewQuestion.topErrors.length === 0 ? (
              <p className="mt-1.5 text-[11px] leading-5 text-muted-foreground">
                {viewQuestion.wrongCount === 0
                  ? '已交的同学都答对了，暂无错因'
                  : '这批批改结果里没有登记具体错因，点学生可查看错处'}
              </p>
            ) : (
              <ul className="mt-1.5 space-y-1">
                {viewQuestion.topErrors.map((item) => {
                  const base = Math.max(1, viewQuestion.wrongCount);
                  const rate = Math.round((item.count / base) * 1000) / 10;
                  return (
                    <li key={item.label} className="flex items-center gap-2">
                      <span
                        className="min-w-0 flex-1 truncate text-[11px] text-foreground"
                        title={item.label}
                      >
                        {item.label}
                      </span>
                      <span className="w-20 shrink-0">
                        <RateBar rate={rate} tone="wrong" />
                      </span>
                      <span className="w-11 shrink-0 text-right font-mono text-[11px] text-muted-foreground">
                        {rate}%
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="mt-3 grid gap-2 border-t border-dashed border-border pt-2.5 sm:grid-cols-2">
            <div>
              <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                已交 {viewQuestion.submittedCount} 人
              </p>
              <ul className="mt-1.5 flex max-h-40 flex-wrap gap-1 overflow-y-auto pr-1">
                {viewQuestion.students.map((student) => (
                  <li key={student.id}>
                    <button
                      type="button"
                      onClick={() => openStudentSubmission(student.id)}
                      className="rounded border border-border/70 bg-card/60 px-1.5 py-0.5 text-[11px] text-foreground transition-colors hover:border-primary/40 hover:text-primary"
                    >
                      {student.name || student.no || '学生'}
                      <span className="ml-1 font-mono text-[10px] text-muted-foreground">
                        {student.score}/{viewFullScore}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                未交 {viewQuestionPending.length} 人
              </p>
              <ul className="mt-1.5 flex max-h-40 flex-wrap gap-1 overflow-y-auto pr-1">
                {viewQuestionPending.map((student) => (
                  <li
                    key={student.id}
                    className="rounded border border-dashed border-border/70 px-1.5 py-0.5 text-[11px] text-muted-foreground"
                  >
                    {student.student_name || student.student_no || '学生'}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </section>
      )}

      {/* 总览内容：选了某一题就整体收起，避免和单题视图重复 */}
      <div className={cn('flex flex-col gap-3', questionView !== 'overview' && 'hidden')}>

      <section className="card-paper p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted-foreground">
              assignment · class analysis
            </p>
            <h2 className="mt-1 truncate text-lg leading-tight font-semibold tracking-tight text-foreground">
              {assignment.title}
            </h2>
            {assignment.course_name ? (
              <p className="mt-1.5 inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/5 px-2 py-0.5 font-mono text-[10px] text-primary">
                <BookOpen className="size-3" strokeWidth={1.9} />
                {assignment.course_name}
              </p>
            ) : (
              <p className="mt-1.5 inline-flex items-center gap-1 rounded-full border border-dashed border-border px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
                <BookOpen className="size-3" strokeWidth={1.9} /> 未指定课程
              </p>
            )}
          </div>
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-muted-foreground">
            <span>
              开始{' '}
              {assignment.start_at
                ? new Date(assignment.start_at).toLocaleString('zh-CN', { hour12: false })
                : '未设置'}
            </span>
            <span className="text-border">|</span>
            <span>
              截止{' '}
              {assignment.due_at
                ? new Date(assignment.due_at).toLocaleString('zh-CN', { hour12: false })
                : '未设置'}
            </span>
          </p>
        </div>


        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
            作业分析 · 可导出给教研组
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            {assignment.question_file_ids.length > 0 && (
              <button
                type="button"
                disabled={reparsing}
                onClick={() => void handleReparse()}
                className="inline-flex items-center gap-1.5 rounded-full border border-border px-2.5 py-1 font-mono text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-primary disabled:opacity-60"
              >
                {reparsing ? <Loader2 className="size-3 animate-spin" /> : null}
                {reparsing ? '正在重新解析…' : '重新解析文档'}
              </button>
            )}
          <button
            type="button"
            onClick={() => void handleExport()}
            disabled={exporting}
            className="inline-flex items-center gap-1.5 rounded-full border border-primary/40 bg-primary/5 px-2.5 py-1 font-mono text-[11px] text-primary transition-colors hover:bg-primary/10 disabled:opacity-60"
          >
            {exporting ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <FileSpreadsheet className="size-3" strokeWidth={1.9} />
            )}
            {exporting ? '正在导出…' : '导出分析(Excel)'}
          </button>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat
            label="提交情况"
            value={studentCount === 0 ? '—' : `${overall.submittedCount}/${studentCount}`}
            hint={
              studentCount === 0
                ? '名单为空，先导入学生'
                : `未交 ${Math.max(0, studentCount - overall.submittedCount)} 人 · 点开看名单`
            }
            tone={studentCount === 0 ? 'tone-pending' : 'tone-sky'}
            onClick={() => {
              setRosterTab('submitted');
              setRosterOpen(true);
            }}
          />
          <Stat
            label="平均得分率"
            tone="tone-violet"
            value={overall.avgRate === null ? '—' : `${overall.avgRate}%`}
            hint="按已批改作业统计"
          />
          <Stat
            label="最高分"
            tone="tone-emerald"
            value={overall.highestScore === null ? '—' : `${overall.highestScore} 分`}
          />
          <Stat
            label="最低分"
            tone="tone-rose"
            value={overall.lowestScore === null ? '—' : `${overall.lowestScore} 分`}
          />
        </div>

        {overall.questions.length > 0 && (
          <div className="mt-4 border-t border-dashed border-border pt-3">
            <div className="flex flex-wrap items-baseline justify-between gap-1">
              <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                逐题平均得分率
              </p>
              <p className="text-[11px] text-muted-foreground">
                得分率低的题目是本次课的重点讲评对象，点卡片可看已交与未交名单
              </p>
            </div>
            <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
              {overall.questions.map((question) => {
                const rate = question.averageRate;
                /* 得分率越低越显眼：低于 60% 用红色提示这是重点讲评对象 */
                const tone =
                  rate === null
                    ? 'tone-pending'
                    : rate >= 80
                      ? 'tone-emerald'
                      : rate >= 60
                        ? 'tone-sky'
                        : 'tone-rose';
                const total = question.submittedCount + question.unsubmittedCount;
                return (
                  <button
                    key={question.no}
                    type="button"
                    onClick={() => {
                      /* 点总览的题目卡片进这一题：题干、答案、本题总分与名单全在这一页 */
                      setQuestionView(question.no);
                      setListTab('submitted');
                      setActiveQuestion(question);
                    }}
                    title="查看这道题的题目、答案、得分与名单"
                    className={`${tone} relative overflow-hidden rounded-xl border border-border/70 bg-background/60 px-3 py-2.5 text-left transition-colors hover:border-primary/40`}
                  >
                    <span className="absolute inset-y-2 left-0 w-[2px] rounded-full bg-[var(--tone)] opacity-70" />
                    <p className="pl-2 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                      第 {question.no} 题
                    </p>
                    <p className="tone-text mt-1 pl-2 font-mono text-lg leading-none font-medium tabular-nums">
                      {rate === null ? '—' : `${rate}%`}
                    </p>
                    <p className="mt-1 pl-2 text-[11px] leading-4 text-muted-foreground">
                      已交 {question.submittedCount}/{total} 人
                      {question.submittedRate === null
                        ? ''
                        : ` · 提交率 ${question.submittedRate}%`}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </section>

      <div className="grid gap-3 lg:grid-cols-[minmax(0,0.72fr)_minmax(0,1.28fr)]">
        <section className="card-paper p-4">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <span className="icon-chip size-7">
              <BarChart3 className="size-3.5" strokeWidth={1.9} />
            </span>
            得分分布
          </h3>
          <p className="mt-1.5 text-[11px] text-muted-foreground">
            {overall.fullScore
              ? `按本次作业满分 ${overall.fullScore} 分切 5 档，统计各分数段人数`
              : '按本次作业满分切 5 档，统计各分数段人数'}
          </p>
          <ul className="mt-3 space-y-2">
            {overall.buckets.map((bucket) => (
              <li key={bucket.label} className="flex items-center gap-2">
                <span className="w-16 shrink-0 font-mono text-[11px] text-muted-foreground">
                  {bucket.label}
                </span>
                <div className="flex-1">
                  <RateBar rate={(bucket.count / maxBucket) * 100} />
                </div>
                <span className="w-6 shrink-0 text-right font-mono text-[11px] text-foreground">
                  {bucket.count}
                </span>
              </li>
            ))}
          </ul>
        </section>

        <section className="card-paper p-4">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <span className="icon-chip size-7">
              <TriangleAlert className="size-3.5" strokeWidth={1.9} />
            </span>
            逐题共性错因
          </h3>
          <p className="mt-1.5 text-[11px] text-muted-foreground">
            左边选题，右边看这道题全班的错因占比
          </p>
          {!activeErrorQuestion ? (
            <p className="mt-4 text-xs text-muted-foreground">暂无错因数据</p>
          ) : (
            <div className="mt-3 grid gap-3 sm:grid-cols-[minmax(0,104px)_minmax(0,1fr)]">
              <ul className="flex max-h-[44dvh] flex-wrap gap-1 overflow-y-auto pr-1 sm:flex-col sm:flex-nowrap sm:border-r sm:border-dashed sm:border-border sm:pr-2">
                {overall.questions.map((question) => {
                  const isActive = question.no === activeErrorQuestion.no;
                  const brief =
                    question.wrongCount > 0
                      ? `错 ${question.wrongCount}`
                      : question.submittedCount === 0
                        ? '未交'
                        : question.unsubmittedCount > 0
                          ? `缺 ${question.unsubmittedCount}`
                          : '全对';
                  return (
                    <li key={question.no} className="min-w-0">
                      <button
                        type="button"
                        onClick={() => setErrorQuestionNo(question.no)}
                        className={cn(
                          'flex w-full items-baseline justify-between gap-1 rounded px-1.5 py-1 text-left transition-colors',
                          isActive
                            ? 'bg-primary/10 text-primary'
                            : 'text-foreground hover:bg-muted/40',
                        )}
                      >
                        <span className="font-mono text-[11px]">第 {question.no} 题</span>
                        <span
                          className={cn(
                            'shrink-0 font-mono text-[10px]',
                            isActive ? 'text-primary/70' : 'text-muted-foreground',
                          )}
                        >
                          {brief}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
              <div className="min-h-[176px] max-h-[44dvh] overflow-y-auto pr-1">
                <div className="flex items-baseline justify-between gap-2 border-b border-dashed border-border pb-2">
                  <span className="font-mono text-[11px] text-foreground">
                    第 {activeErrorQuestion.no} 题
                  </span>
                  <span className="font-mono text-[10px] text-muted-foreground">
                    {activeErrorStatus}
                  </span>
                </div>
                {activeErrorQuestion.topErrors.length === 0 ? (
                  <p className="mt-2.5 text-[11px] leading-relaxed text-muted-foreground">
                    {activeErrorEmptyHint}
                  </p>
                ) : (
                  <ul className="mt-2.5 space-y-3">
                    {activeErrorQuestion.topErrors.map((item) => {
                      const pct =
                        activeErrorTotal > 0 ? Math.round((item.count / activeErrorTotal) * 100) : 0;
                      return (
                        <li key={item.label} className="space-y-1.5">
                          <div className="flex items-baseline justify-between gap-2">
                            <span className="min-w-0 flex-1 text-xs leading-relaxed text-foreground">
                              {item.label}
                            </span>
                            <span className="shrink-0 font-mono text-xs text-wrong">
                              {pct}%
                              <span className="ml-1 text-[11px] text-muted-foreground">
                                {item.count} 人
                              </span>
                            </span>
                          </div>
                          <RateBar rate={pct} tone="wrong" />
                        </li>
                      );
                    })}
                  </ul>
                )}
                {(activeWrongStudents.length > 0 || activeBlankStudents.length > 0) && (
                  <div className="mt-2 space-y-0.5 border-t border-dashed border-border pt-1.5 text-[10px] leading-relaxed text-muted-foreground">
                    {activeWrongStudents.length > 0 && (
                      <p>
                        作答错误：
                        {activeWrongStudents
                          .slice(0, 6)
                          .map((student) => `${student.name}（${student.errorType}）`)
                          .join('、')}
                        {activeWrongStudents.length > 6
                          ? ` 等 ${activeWrongStudents.length} 人`
                          : ''}
                      </p>
                    )}
                    {activeBlankStudents.length > 0 && (
                      <p>
                        未登记具体错因：{activeBlankStudents
                          .slice(0, 6)
                          .map((student) => student.name)
                          .join('、')}
                        {activeBlankStudents.length > 6
                          ? ` 等 ${activeBlankStudents.length} 人`
                          : ''}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
          {overall.weaknesses.length > 0 && (
            <div className="mt-3 border-t border-dashed border-border pt-2">
              <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                薄弱知识点
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {overall.weaknesses.map((item) => (
                  <span
                    key={item.label}
                    className="border border-wrong/30 bg-wrong/5 px-1.5 py-0.5 text-[11px] text-wrong"
                  >
                    {item.label} ×{item.count}
                  </span>
                ))}
              </div>
            </div>
          )}
        </section>
      </div>

      <section className="card-paper p-4">
        {/* 筛选标签固定在标题左上角：与补交同级，点「相似作业」现算并列出雷同学生 */}
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
            {listFilters.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => {
                      setListFilter(item.key);
                      // 相似作业需要两两比对：第一次点这个标签时现算，算过直接复用
                      if (item.key === 'similar' && !similarity && !similarityLoading) {
                        void loadSimilarity();
                      }
                    }}
                    aria-pressed={listFilter === item.key}
                    className={`rounded-full border px-2 py-0.5 font-mono text-[10px] leading-4 transition-colors ${
                      listFilter === item.key
                        ? 'border-primary/50 bg-primary/10 text-primary'
                        : 'border-border/80 bg-background/70 text-muted-foreground hover:border-primary/40 hover:text-primary'
                    }`}
                  >
                    {item.label} {item.count}
                  </button>
            ))}
        </div>
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <span className="icon-chip size-7">
              <UserRound className="size-3.5" strokeWidth={1.9} />
            </span>
            已提交学生
          </h3>
          <div className="flex items-center gap-1.5">
            {pendingCount > 0 ? (
              <span className="rounded-full bg-primary/10 px-2 py-0.5 font-mono text-[11px] text-primary">
                待批改 {pendingCount} 份
              </span>
            ) : null}
            <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
              已批改 {graded.length} 份
            </span>
          </div>
        </div>

        {submissions.length === 0 ? (
          <p className="mt-4 text-xs text-muted-foreground">
            还没有学生提交。学生进入作业后拍照上传即可自动批改。
          </p>
        ) : listFilter === 'similar' ? (
          /* 相似作业：一位学生一行，行上写明与哪位同学相似，点一行直接看两人原卷对比 */
          <div className="mt-3">
            {similarityLoading ? (
              <p className="flex items-center justify-center gap-2 rounded-lg border border-dashed border-border px-3 py-6 text-xs text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                正在两两比对提交…
              </p>
            ) : similarityError ? (
              <p className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-xs text-destructive">
                {similarityError}
              </p>
            ) : similarEntries.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-xs text-muted-foreground">
                没有发现相似度 ≥70% 的作业。等更多人提交后再来看。
              </p>
            ) : (
              <>
                <p className="mb-1 flex flex-wrap items-center gap-1 font-mono text-[10px] leading-4 text-muted-foreground">
                  共 {similarity?.pairs.length ?? 0} 对相似 · 高度雷同{' '}
                  {similarity?.highCount ?? 0} 对 · 点一行看两人原卷对比
                </p>
                <ul className="divide-y divide-border">
                  {similarEntries.map((entry) => {
                    const high = entry.level === 'high';
                    const detail = entry.sameImage
                      ? '提交的原图完全相同'
                      : entry.sharedQuestions.length > 0
                        ? `第 ${entry.sharedQuestions.join('、')} 题作答高度一致`
                        : '整卷作答高度一致';
                    return (
                      <li key={entry.key}>
                        <button
                          type="button"
                          onClick={() => void openCompare(entry.pair)}
                          title="点开看两人原卷并排对比"
                          className="-mx-2 flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-left transition-colors hover:bg-muted/40"
                        >
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                            <UserRound className="size-4" strokeWidth={1.9} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm text-foreground">
                              {entry.self.name || '未绑定学生'}
                              <span className="ml-2 font-mono text-[11px] text-muted-foreground">
                                {entry.self.no || '—'}
                              </span>
                            </span>
                            <span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground">
                              与 {entry.peer.name || '未绑定学生'} 的作业相似 · {detail}
                            </span>
                          </span>
                          <span className="shrink-0 text-right">
                            <span
                              className={cn(
                                'block font-mono text-sm tabular-nums',
                                high ? 'text-destructive' : 'text-amber-700 dark:text-amber-400',
                              )}
                            >
                              {entry.similarity}%
                            </span>
                            <span
                              className={cn(
                                'mt-0.5 inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] leading-4 whitespace-nowrap',
                                high
                                  ? 'bg-destructive/10 text-destructive'
                                  : 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
                              )}
                            >
                              <ShieldAlert className="size-2.5" strokeWidth={2.2} />
                              {high ? '高度雷同' : '疑似相似'}
                            </span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </div>
        ) : visibleSubmissions.length === 0 ? (
          <p className="mt-4 text-xs text-muted-foreground">
            没有符合这个标签的学生，换个标签看看。
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-border">
            {visibleSubmissions.map((row) => (
              <li key={row.id}>
                <div className="-mx-2 flex items-center gap-3 rounded-lg px-2 py-2.5 transition-colors hover:bg-muted/40">
                  <button
                    type="button"
                    onClick={() => void openSubmission(row)}
                    className="flex min-w-0 flex-1 items-center gap-3 text-left"
                  >
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                      <UserRound className="size-4" strokeWidth={1.9} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-foreground">
                        {row.student_name || '未绑定学生'}
                        <span className="ml-2 font-mono text-[11px] text-muted-foreground">
                          {row.student_no || '—'}
                        </span>
                      </span>
                      <span className="mt-0.5 block font-mono text-[11px] text-muted-foreground">
                        {row.status === 'needs_review'
                          ? '照片没能自动识别 · 等老师人工确认'
                          : `${row.total_questions} 题 · 全对 ${row.correct_count} 题 · ${new Date(
                              row.created_at,
                            ).toLocaleString('zh-CN', { hour12: false })}`}
                      </span>
                    </span>
                    <span className="shrink-0 text-right">
                      <span className="block font-mono text-sm text-foreground">
                        {row.earned_score ?? '—'}
                        <span className="text-[11px] text-muted-foreground">
                          {' '}
                          / {row.full_score ?? '—'}
                        </span>
                      </span>
                      <span className="font-mono text-[11px] text-primary">
                        {row.rate === null ? '—' : `${row.rate}%`}
                      </span>
                    </span>
                  </button>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {row.status === 'needs_review' && (
                      <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] leading-4 text-primary">
                        待人工确认
                      </span>
                    )}
                    {row.status === 'returned' && (
                      <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-4 text-muted-foreground">
                        已打回
                      </span>
                    )}
                    {row.is_late ? (
                      <span
                        className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] leading-4 text-amber-700 dark:text-amber-400"
                        title={`截止后提交 · ${new Date(row.created_at).toLocaleString('zh-CN', { hour12: false })}`}
                      >
                        补交
                      </span>
                    ) : null}
                    {similarityTagOf(row)}
                    <button
                      type="button"
                      onClick={() => openReview(row, 'score')}
                      className="rounded-md border border-border px-1.5 py-1 text-[10px] leading-4 text-muted-foreground transition-colors hover:border-primary/40 hover:text-primary"
                    >
                      给分
                    </button>
                    <button
                      type="button"
                      onClick={() => openReview(row, 'return')}
                      className="rounded-md border border-border px-1.5 py-1 text-[10px] leading-4 text-muted-foreground transition-colors hover:border-destructive/40 hover:text-destructive"
                    >
                      打回
                    </button>
                    {openingId === row.id ? (
                      <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />
                    ) : (
                      <ChevronRight
                        className="size-4 shrink-0 text-muted-foreground"
                        strokeWidth={1.7}
                      />
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
        <button
          type="button"
          onClick={onStudentCountChange}
          className="mt-3 text-[11px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          刷新数据
        </button>
      </section>


      {/* 对比查看：左右并排两份原卷，缩放 / 拖动 / 转正都在各自框内操作，互不遮挡 */}
      <Dialog
        open={comparePair !== null}
        onOpenChange={(open) => {
          if (!open) setComparePair(null);
        }}
      >
        <DialogContent className="max-h-[92dvh] overflow-y-auto max-sm:h-dvh max-sm:max-h-dvh max-sm:w-screen max-sm:max-w-none max-sm:rounded-none sm:max-w-6xl">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              作业对比
              {comparePair ? (
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 font-mono text-[11px] leading-4',
                    comparePair.level === 'high'
                      ? 'bg-destructive/10 text-destructive'
                      : 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
                  )}
                >
                  相似度 {comparePair.similarity}%
                </span>
              ) : null}
            </DialogTitle>
            <DialogDescription>
              左右并排核对两份原卷：滚轮 / 双指缩放，放大后按住拖动，双击回到整图。
            </DialogDescription>
          </DialogHeader>

          {compareLoading ? (
            <p className="flex items-center justify-center gap-2 rounded-lg border border-dashed border-border px-3 py-10 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              正在加载两位学生的原卷…
            </p>
          ) : compareError ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-xs text-destructive">
              {compareError}
            </p>
          ) : comparePair ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {[
                { key: 'a' as const, party: comparePair.a, sheet: compareSheets.a },
                { key: 'b' as const, party: comparePair.b, sheet: compareSheets.b },
              ].map(({ key, party, sheet }) => (
                <div key={key} className="rounded-xl border border-border/70 bg-background/60 p-2">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-[13px] leading-5 font-medium text-foreground">
                      {party.name}
                      {party.no ? (
                        <span className="ml-1.5 font-mono text-[11px] font-normal text-muted-foreground">
                          {party.no}
                        </span>
                      ) : null}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-primary">
                      {party.earned ?? '—'}/{party.full ?? '—'}
                    </span>
                  </div>
                  {sheet.images.length === 0 ? (
                    <p className="rounded-lg border border-dashed border-border px-3 py-8 text-center text-[11px] text-muted-foreground">
                      这份作业没有上传照片（可能是文字或文档作答）
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {sheet.images.map((fileId, index) => (
                        <ScrollZoomImage
                          key={fileId}
                          fileId={fileId}
                          rotation={sheet.rotation}
                          alt={`${party.name} 第 ${index + 1} 张原卷`}
                          height={330}
                          submissionId={party.id}
                          hint={
                            sheet.images.length > 1
                              ? `第 ${index + 1} / ${sheet.images.length} 张`
                              : undefined
                          }
                        />
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* 提交名单：点「提交情况」卡片打开，分已交 / 未交两栏 */}
      <Dialog open={rosterOpen} onOpenChange={setRosterOpen}>
        <DialogContent className="max-h-[88dvh] overflow-y-auto max-sm:h-dvh max-sm:max-h-dvh max-sm:w-screen max-sm:max-w-none max-sm:rounded-none sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>提交名单</DialogTitle>
            <DialogDescription>
              {assignment.title} · 应交 {studentCount || roster.length} 人 · 已交{' '}
              {submissions.length} 人 · 未交 {rosterPending.length} 人
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setRosterTab('submitted')}
              className={`rounded-full border px-2.5 py-1 text-[11px] leading-none transition-colors ${
                rosterTab === 'submitted'
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-border text-muted-foreground hover:text-foreground'
              }`}
            >
              已交 {submissions.length} 人
            </button>
            <button
              type="button"
              onClick={() => setRosterTab('unsubmitted')}
              className={`rounded-full border px-2.5 py-1 text-[11px] leading-none transition-colors ${
                rosterTab === 'unsubmitted'
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-border text-muted-foreground hover:text-foreground'
              }`}
            >
              未交 {rosterPending.length} 人
            </button>
          </div>

          {rosterTab === 'submitted' ? (
            submissions.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-xs text-muted-foreground">
                还没有人提交这份作业
              </p>
            ) : (
              <ul className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {sortedSubmissions.map((row) => (
                  <li key={row.id}>
                    <button
                      type="button"
                      onClick={() => void openSubmission(row)}
                      title={`${row.student_name ?? '学生'} · 点开看原图`}
                      className="flex w-full items-center justify-between gap-2 rounded-lg border border-border/70 bg-card px-2.5 py-2 text-left transition-colors hover:border-primary/50"
                    >
                      <span className="min-w-0">
                        <span className="flex flex-wrap items-center gap-1">
                          <span className="truncate text-[12px] leading-4 font-medium text-foreground">
                            {row.student_name ?? '未知学生'}
                          </span>
                          {row.is_late ? (
                            <span className="shrink-0 rounded-full bg-amber-500 px-1.5 py-0.5 text-[10px] leading-4 text-white">
                              补交
                            </span>
                          ) : null}
                          <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-4 text-muted-foreground">
                            {STATUS_LABEL[row.status] ?? row.status}
                          </span>
                        </span>
                        <span className="mt-0.5 block truncate font-mono text-[10px] leading-4 text-muted-foreground">
                          {row.student_no ? `${row.student_no} · ` : ''}
                          {new Date(row.created_at).toLocaleString('zh-CN', {
                            hour12: false,
                            month: '2-digit',
                            day: '2-digit',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                      </span>
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        {row.rate === null ? '—' : `${row.rate}%`}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )
          ) : rosterPending.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-xs text-muted-foreground">
              班级名单里的学生都已经提交
            </p>
          ) : (
            <ul className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {rosterPending.map((student) => (
                <li
                  key={student.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-border/70 bg-card px-2.5 py-2"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-[12px] leading-4 font-medium text-foreground">
                      {student.student_name || '未命名'}
                    </span>
                    <span className="mt-0.5 block truncate font-mono text-[10px] leading-4 text-muted-foreground">
                      {student.student_no || '未填学号'}
                    </span>
                  </span>
                  <span className="shrink-0 rounded-full bg-destructive/10 px-1.5 py-0.5 text-[10px] leading-4 text-destructive">
                    未交
                  </span>
                </li>
              ))}
            </ul>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(activeQuestion)}
        onOpenChange={(open) => {
          if (!open) {
            setActiveQuestion(null);
            setActiveSubNo(null);
          }
        }}
      >
        <DialogContent className="max-h-[88dvh] overflow-y-auto max-sm:h-dvh max-sm:max-h-dvh max-sm:w-screen max-sm:max-w-none max-sm:rounded-none sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              第 {activeQuestion?.no} 题
              {activeSub ? ` · 小题 ${activeSub.no}` : ''} · 提交名单
            </DialogTitle>
            <DialogDescription>
              提交率 {viewSubmittedRate === null ? '—' : `${viewSubmittedRate}%`}· 已交{' '}
              {viewSubmittedCount} 人 · 未交 {viewUnsubmittedCount} 人 · 平均得分{' '}
              {viewAverageRate === null ? '—' : `${viewAverageRate}%`}
            </DialogDescription>
          </DialogHeader>

          {activeQuestion && (
            <div className="flex flex-col gap-3">
              {(activeQuestion.subQuestions?.length ?? 0) > 0 ? (
                <div className="flex flex-wrap gap-1.5 rounded-xl border border-dashed border-border/70 p-2">
                  <span className="px-1 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                    小题
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveSubNo(null);
                      setListTab('submitted');
                    }}
                    className={cn(
                      'rounded-full border px-2 py-0.5 text-[11px] transition-colors',
                      activeSubNo === null
                        ? 'border-primary bg-primary/10 text-primary'
                        : 'border-border text-muted-foreground hover:border-primary/40 hover:text-foreground',
                    )}
                  >
                    整题
                  </button>
                  {(activeQuestion.subQuestions ?? []).map((sub) => (
                    <button
                      key={sub.no}
                      type="button"
                      onClick={() => {
                        setActiveSubNo(sub.no);
                        setListTab('submitted');
                      }}
                      className={cn(
                        'rounded-full border px-2 py-0.5 font-mono text-[11px] transition-colors',
                        activeSubNo === sub.no
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'border-border text-muted-foreground hover:border-primary/40 hover:text-foreground',
                      )}
                      title={`小题 ${sub.no}：已交 ${sub.submittedCount} 人，平均得分率 ${sub.averageRate ?? '—'}%`}
                    >
                      {sub.no}
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setListTab('submitted')}
                  className={cn(
                    'rounded-full border px-2.5 py-1 font-mono text-[11px] transition-colors',
                    listTab === 'submitted'
                      ? 'border-primary bg-primary/10 text-primary'
                      : 'border-border text-muted-foreground hover:border-primary/40 hover:text-foreground',
                  )}
                >
                  已提交 {viewStudents.length} 人
                </button>
                <button
                  type="button"
                  onClick={() => setListTab('unsubmitted')}
                  className={cn(
                    'rounded-full border px-2.5 py-1 font-mono text-[11px] transition-colors',
                    listTab === 'unsubmitted'
                      ? 'border-primary bg-primary/10 text-primary'
                      : 'border-border text-muted-foreground hover:border-primary/40 hover:text-foreground',
                  )}
                >
                  未提交 {notSubmitted.length} 人
                </button>
              </div>

              {listTab === 'submitted' && (
                <section className="overflow-hidden rounded-xl border border-border/70">
                  <p className="border-b border-border/60 bg-muted/40 px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                    本题已提交学生的逐题结果
                  </p>
                  {viewStudents.length === 0 ? (
                    <p className="px-3 py-2 text-xs text-muted-foreground">
                      {activeSub ? '这个小题还没有人作答' : '这道题还没有人作答'}
                    </p>
                  ) : (
                    <div className="max-h-[54dvh] overflow-y-auto p-2">
                      <ul className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                        {viewStudents.map((student) => (
                          <li
                            key={student.id}
                            className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-card px-2 py-1.5"
                          >
                            <span className="min-w-0">
                              <span className="block truncate text-[12px] leading-4 font-medium text-foreground">
                                {student.name}
                              </span>
                              {student.no ? (
                                <span className="block truncate font-mono text-[10px] leading-4 text-muted-foreground">
                                  {student.no}
                                </span>
                              ) : null}
                              {student.errorType ? (
                                <span className="block truncate text-[10px] leading-4 text-wrong">
                                  {student.errorType}
                                </span>
                              ) : null}
                            </span>
                            <span
                              className={cn(
                                'shrink-0 font-mono text-[11px]',
                                student.verdict === 'correct' ? 'text-correct' : 'text-wrong',
                              )}
                            >
                              {student.score}/{student.fullScore}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </section>
              )}

              {listTab === 'unsubmitted' && (
                <section className="overflow-hidden rounded-xl border border-dashed border-border">
                  <p className="border-b border-dashed border-border bg-muted/20 px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                    本题尚未提交的学生
                  </p>
                  {notSubmitted.length === 0 ? (
                    <p className="px-3 py-2 text-xs text-muted-foreground">这道题全班都已作答</p>
                  ) : (
                    <div className="max-h-[54dvh] overflow-y-auto p-2">
                      <ul className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                        {notSubmitted.map((student) => (
                          <li
                            key={student.id}
                            className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-card px-2 py-1.5"
                          >
                            <span className="min-w-0">
                              <span className="block truncate text-[12px] leading-4 font-medium text-foreground">
                                {student.student_name}
                              </span>
                              <span className="block truncate font-mono text-[10px] leading-4 text-muted-foreground">
                                {student.student_no ?? ''}
                              </span>
                            </span>
                            <span className="shrink-0 rounded-full bg-destructive/10 px-1.5 py-0.5 text-[10px] leading-4 text-destructive">
                              未交
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </section>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(opened)} onOpenChange={(open) => !open && setOpened(null)}>
        <DialogContent className="max-h-[88dvh] overflow-y-auto max-sm:h-dvh max-sm:max-h-dvh max-sm:w-screen max-sm:max-w-none max-sm:rounded-none sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>学生个人分析</DialogTitle>
            <DialogDescription>
              {opened?.student_name || '学生'}
              {opened?.student_no ? ` · ${opened.student_no}` : ''}
            </DialogDescription>
          </DialogHeader>
          <SubmissionMaterials
            imageFileIds={opened?.image_file_ids ?? []}
            documentFileIds={opened?.document_file_ids ?? []}
            answerText={opened?.answer_text ?? ''}
            documentText={(opened?.recognized as RecognitionPayload | null)?.source_text ?? ''}
            rotation={(opened?.recognized as RecognitionPayload | null)?.image_rotation ?? 0}
            submissionId={opened?.id ?? null}
            label="学生提交的原图"
            hint={
              (opened?.recognized as RecognitionPayload | null)?.readable === false
                ? '这份提交没能自动识别，请对照原件人工判断给分还是打回。'
                : undefined
            }
          />
          {/* 看完原图当场处理：给分 / 打回，不用回列表再点一次 */}
          <div className="flex flex-wrap items-center gap-2">
            {opened?.status === 'needs_review' && (
              <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] leading-4 text-primary">
                待人工确认
              </span>
            )}
            {opened?.status === 'graded' && (
              <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[10px] leading-4 text-muted-foreground">
                已批改 {opened.earned_score ?? '—'} / {opened.full_score ?? '—'}
              </span>
            )}
            {opened?.status === 'returned' && (
              <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] leading-4 text-muted-foreground">
                已打回
              </span>
            )}
            <button
              type="button"
              disabled={!opened}
              onClick={() => {
                if (!opened) return;
                openReview(reviewRowFor(opened), 'score', {
                  images: opened.image_file_ids ?? [],
                  rotation: (opened.recognized as RecognitionPayload | null)?.image_rotation ?? 0,
                  documents: opened.document_file_ids ?? [],
                  answerText: opened.answer_text ?? '',
                  documentText:
                    (opened.recognized as RecognitionPayload | null)?.source_text ?? '',
                });
              }}
              className="rounded-md border border-border px-2 py-1 text-[11px] leading-4 text-muted-foreground transition-colors hover:border-primary/40 hover:text-primary disabled:opacity-40"
            >
              给分
            </button>
            <button
              type="button"
              disabled={!opened}
              onClick={() => {
                if (!opened) return;
                openReview(reviewRowFor(opened), 'return', {
                  images: opened.image_file_ids ?? [],
                  rotation: (opened.recognized as RecognitionPayload | null)?.image_rotation ?? 0,
                  documents: opened.document_file_ids ?? [],
                  answerText: opened.answer_text ?? '',
                  documentText:
                    (opened.recognized as RecognitionPayload | null)?.source_text ?? '',
                });
              }}
              className="rounded-md border border-border px-2 py-1 text-[11px] leading-4 text-muted-foreground transition-colors hover:border-destructive/40 hover:text-destructive disabled:opacity-40"
            >
              打回重做
            </button>
            <button
              type="button"
              disabled={!opened || regrading}
              onClick={() => void handleRegrade()}
              title="按本次作业的题目重新识别与批改，覆盖当前结果"
              className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] leading-4 text-muted-foreground transition-colors hover:border-primary/40 hover:text-primary disabled:opacity-40"
            >
              {regrading && <Loader2 className="size-3 animate-spin" />}
              重新批改
            </button>
            <span className="text-[11px] text-muted-foreground">
              {regradeStep || '看完原图直接在这里处理'}
            </span>
          </div>
          <GradingProcess
            viewer="teacher"
            recognized={(opened?.recognized as RecognitionPayload | null) ?? null}
            grading={(opened?.grading as GradingPayload | null) ?? null}
            questionPlan={detail.questionPlan ?? []}
            imageFileIds={opened?.image_file_ids ?? []}
            imageRotation={(opened?.recognized as RecognitionPayload | null)?.image_rotation ?? 0}
            submissionId={opened?.id}
          />

          <p className="mt-1 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
            批改结果
          </p>
          <ResultPanel
            grading={(opened?.grading as GradingPayload | null) ?? null}
            running={false}
            submissionId={opened?.id}
            title={opened ? `${opened.student_name ?? '学生'} 的批改结果` : ''}
            student={{
              name: opened?.student_name ?? null,
              no: opened?.student_no ?? null,
            }}
            subtitle={
              opened
                ? `${opened.total_questions} 题 · 全对 ${opened.correct_count} 题${
                    opened.duration_ms ? ` · ${Math.round(opened.duration_ms / 1000)}s` : ''
                  }`
                : undefined
            }
            imageFileIds={opened?.image_file_ids ?? []}
            imageRotation={(opened?.recognized as RecognitionPayload | null)?.image_rotation ?? 0}
            earnedScore={opened ? Number(opened.earned_score ?? 0) : 0}
            fullScore={opened ? Number(opened.full_score ?? 0) : 0}
            questionPlan={detail.questionPlan ?? []}
          />
          {opened && (opened.recognized as RecognitionPayload | null)?.readable_note ? (
            <p className="text-[11px] text-muted-foreground">
              识别备注：{(opened.recognized as RecognitionPayload).readable_note}
            </p>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* 人工干预：照片模糊、AI 看不清时，老师自己给分或打回重做 */}
      <Dialog open={Boolean(review)} onOpenChange={(open) => !open && !reviewing && setReview(null)}>
        <DialogContent className="max-h-[92dvh] overflow-y-auto max-sm:h-dvh max-sm:max-h-dvh max-sm:w-screen max-sm:max-w-none max-sm:rounded-none sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{review?.mode === 'return' ? '打回重做' : '老师人工给分'}</DialogTitle>
            <DialogDescription>
              {review?.row.student_name || '该学生'}
              {review?.row.student_no ? ` · ${review.row.student_no}` : ''}
              {review?.row.status === 'needs_review'
                ? ' · 这份作业的照片没能自动识别，请对照原图确认'
                : ''}
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-3">
            {reviewLoading ? (
              <p className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" /> 正在读取学生原图…
              </p>
            ) : (
              <SubmissionMaterials
                imageFileIds={reviewMaterial.images}
                documentFileIds={reviewMaterial.documents}
                answerText={reviewMaterial.answerText}
                documentText={reviewMaterial.documentText}
                rotation={reviewMaterial.rotation}
                submissionId={review?.row.id ?? null}
                label="学生提交的原图 · 请对照打分或打回"
                hint="照片实在看不清时，直接点「打回重做」让学生重拍一次。"
              />
            )}
            {review?.mode === 'score' ? (
              <div className="grid grid-cols-2 gap-2">
                <label className="flex flex-col gap-1">
                  <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                    得分
                  </span>
                  <input
                    value={reviewScore}
                    onChange={(event) => setReviewScore(event.target.value)}
                    inputMode="decimal"
                    className="h-9 rounded-lg border border-border bg-background px-2.5 font-mono text-sm text-foreground outline-none focus-visible:border-primary/60"
                    placeholder="请输入得分"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                    满分（按发布分值）
                  </span>
                  <div className="flex h-9 items-center rounded-lg border border-dashed border-border bg-muted/30 px-2.5 font-mono text-sm text-muted-foreground">
                    {reviewFull || '—'}
                  </div>
                </label>
              </div>
            ) : (
              <p className="rounded-lg border border-dashed border-border bg-muted/20 px-3 py-2 text-xs leading-6 text-muted-foreground">
                打回后这份作业回到「未提交」，学生重做后可以重新提交，重新批改。
              </p>
            )}

            <label className="flex flex-col gap-1">
              <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                {review?.mode === 'return' ? '打回原因（学生可见）' : '备注（可留空）'}
              </span>
              <textarea
                value={reviewNote}
                onChange={(event) => setReviewNote(event.target.value)}
                rows={3}
                className="rounded-lg border border-border bg-background px-2.5 py-2 text-xs leading-6 text-foreground outline-none focus-visible:border-primary/60"
                placeholder={
                  review?.mode === 'return'
                    ? '如：字迹太淡看不清第 2 步，请重写后拍照上传'
                    : '如：照片模糊，按原图人工给分'
                }
              />
            </label>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setReview(null)}
                disabled={reviewing}
                className="rounded-lg border border-border px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void submitReview()}
                disabled={reviewing}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {reviewing && <Loader2 className="size-3.5 animate-spin" />}
                {review?.mode === 'return' ? '确认打回' : '保存分数'}
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      </div>
    </div>
  );
}
