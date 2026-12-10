'use client';

import { useCallback, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2, PenLine, RotateCcw } from 'lucide-react';

import { apiStream, consumeSse } from '@/lib/api-client';
import { compressHomeworkImage } from '@/lib/image';
import { Button } from '@/components/ui/button';
import { ResultPanel } from '@/components/result-panel';
import {
  UploadPad,
  type UploadedDocument,
  type UploadedImage,
} from '@/components/upload-pad';
import type {
  GradeStreamEvent,
  GradingPayload,
  RecognitionPayload,
  SubmissionRecord,
} from '@/lib/types';

const MAX_IMAGES = 4;
const MAX_DOCUMENTS = 3;

const DOC_TYPES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];

interface SubmissionGraderProps {
  assignmentId: string;
  assignmentTitle: string;
  /** 教师发布的作业内容（题目，可含 $LaTeX$） */
  assignmentContent?: string | null;
  /** 已有的一次提交（用于初始展示） */
  initialSubmission?: {
    grading: GradingPayload | null;
    recognized: RecognitionPayload | null;
    imageFileIds: string[];
    earnedScore: number | null;
    fullScore: number | null;
    totalQuestions: number;
    correctCount: number;
    durationMs: number | null;
    /** graded / needs_review（待老师确认）/ returned（被打回） */
    status?: string | null;
  } | null;
  onGraded?: (submission: SubmissionRecord) => void;
  /** 整份作业的题目清单：总分按整份作业算，没作答的题显示「未提交」 */
  questionPlan?: Array<{ no: string; fullScore: number }>;
  /** 教师是否允许重新提交：关闭时提交即锁定，只有被打回才能重做 */
  allowResubmit?: boolean;
  /** 本次作业按题号拆好的题目：给了就按题逐题作答，一题一个输入框 */
  questionItems?: Array<{ no: string; text: string }>;
  /** 学生当前选中的题号：作答区只显示这一题 */
  activeQuestionNo?: string | null;
  /** 只接收图片作答：勾选后学生只能交图片，不能交文档或纯文字 */
  imageOnly?: boolean;
  /** 老师已结束这次作业：不再接收任何提交（含重新提交） */
  closed?: boolean;
}

export function SubmissionGrader({
  assignmentId,
  assignmentTitle,
  initialSubmission = null,
  onGraded,
  questionPlan = [],
  allowResubmit = false,
  imageOnly = false,
  questionItems = [],
  activeQuestionNo = null,
  closed = false,
}: SubmissionGraderProps) {
  const [images, setImages] = useState<UploadedImage[]>([]);
  const [documents, setDocuments] = useState<UploadedDocument[]>([]);
  const [answerText, setAnswerText] = useState('');
  /** 分题作答：题号 → 这一题写的答案（有题目清单时使用） */
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [uploading, setUploading] = useState(false);
  const [running, setRunning] = useState(false);
  const [recognition, setRecognition] = useState<RecognitionPayload | null>(
    initialSubmission?.recognized ?? null,
  );
  const [grading, setGrading] = useState<GradingPayload | null>(initialSubmission?.grading ?? null);
  const [submission, setSubmission] = useState<SubmissionRecord | null>(null);
  const [error, setError] = useState('');
  const [replacing, setReplacing] = useState(false);
  /** 本次提交状态：needs_review（待老师确认）/ returned（被打回）/ graded（已批改） */
  const [status, setStatus] = useState<string | null>(initialSubmission?.status ?? null);

  const needsReview = status === 'needs_review';
  const returned = status === 'returned';
  /** 待确认时照片已经收下，不再显示上传器；被打回则直接回到可提交状态 */
  const showUploader = replacing || returned || (!grading && !needsReview);

  /** 上传单个文件到对象存储，返回 fileId 与 kind */
  const uploadOne = async (file: File) => {
    const form = new FormData();
    form.append('file', file);

    const {
      data: { session },
    } = await (await import('@/lib/supabase')).getSupabase().auth.getSession();
    const response = await fetch('/api/upload', {
      method: 'POST',
      headers: session?.access_token
        ? { Authorization: `Bearer ${session.access_token}` }
        : undefined,
      body: form,
    });
    const data = (await response.json()) as {
      fileId?: string;
      fileName?: string;
      kind?: 'image' | 'document';
      error?: string;
    };
    if (!response.ok || !data.fileId) throw new Error(data.error ?? '文件上传失败');
    return { fileId: data.fileId, fileName: data.fileName ?? file.name, kind: data.kind };
  };

  const handlePickFiles = async (files: File[]) => {
    setError('');
    setUploading(true);
    try {
      for (const file of files) {
        if (images.length >= MAX_IMAGES) break;
        const compressed = await compressHomeworkImage(file);
        const uploaded = await uploadOne(compressed);
        const previewUrl = URL.createObjectURL(compressed);
        setImages((prev) =>
          prev.length >= MAX_IMAGES
            ? prev
            : [...prev, { fileId: uploaded.fileId, previewUrl, name: uploaded.fileName }],
        );
      }
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : '照片上传失败');
    } finally {
      setUploading(false);
    }
  };

  const handlePickDocuments = async (files: File[]) => {
    setError('');
    setUploading(true);
    try {
      for (const file of files) {
        if (documents.length >= MAX_DOCUMENTS) break;
        if (file.type && !DOC_TYPES.includes(file.type)) {
          throw new Error('文档仅支持 PDF 或 Word');
        }
        const uploaded = await uploadOne(file);
        setDocuments((prev) =>
          prev.length >= MAX_DOCUMENTS
            ? prev
            : [...prev, { fileId: uploaded.fileId, name: uploaded.fileName, size: file.size }],
        );
      }
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : '文档上传失败');
    } finally {
      setUploading(false);
    }
  };

  const handleRemove = (fileId: string) => {
    setImages((prev) => {
      const target = prev.find((image) => image.fileId === fileId);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((image) => image.fileId !== fileId);
    });
  };

  const handleRemoveDocument = (fileId: string) => {
    setDocuments((prev) => prev.filter((doc) => doc.fileId !== fileId));
  };

  const applyEvent = useCallback(
    (event: GradeStreamEvent) => {
      switch (event.type) {
        case 'recognized':
          setRecognition(event.payload);
          break;
        case 'grading':
          setGrading(event.payload);
          break;
        case 'report':
          setSubmission(event.report);
          setGrading(event.report.grading);
          setRecognition(event.report.recognized);
          setStatus(event.report.status);
          onGraded?.(event.report);
          break;
        case 'needs_review':
          // 照片模糊：先按已提交收下，等老师人工确认
          setRecognition(event.payload);
          setStatus('needs_review');
          setError('');
          break;
        case 'save_failed':
          setError(event.message);
          break;
        case 'error':
          setError(event.message);
          break;
        default:
          break;
      }
    },
    [onGraded],
  );

  /** 分题作答拼成带题号的文本，批改时按题号对上 */
  const composedAnswer = (() => {
    if (imageOnly) return '';
    if (questionItems.length === 0) return answerText.trim();
    return questionItems
      .map((item) => ({ no: item.no, value: (answers[item.no] ?? '').trim() }))
      .filter((item) => item.value.length > 0)
      .map((item) => `${item.no}. ${item.value}`)
      .join('\n\n');
  })();

  const start = async () => {
    const hasContent = imageOnly
      ? images.length > 0
      : images.length > 0 || documents.length > 0 || composedAnswer.length > 0;
    if (!hasContent || running) return;
    setRunning(true);
    setError('');
    setGrading(null);
    setRecognition(null);
    setSubmission(null);
    setReplacing(false);

    try {
      const response = await apiStream('/api/submissions/grade', {
        assignmentId,
        fileIds: images.map((image) => image.fileId),
        // 只接收图片的作业：文档与文字作答都不上传
        documentFileIds: imageOnly ? [] : documents.map((doc) => doc.fileId),
        answerText: composedAnswer,
      });
      await consumeSse<GradeStreamEvent>(response, applyEvent);
    } catch (gradeError) {
      setError(gradeError instanceof Error ? gradeError.message : '批改失败，请重试');
    } finally {
      setRunning(false);
    }
  };

  const resetSources = () => {
    setImages((prev) => {
      prev.forEach((image) => URL.revokeObjectURL(image.previewUrl));
      return [];
    });
    setDocuments([]);
    setAnswerText('');
    setAnswers({});
  };

  /**
   * 分数兜底：优先用批改结果逐题汇总，
   * 这样即使成绩入档失败（记录没写进库），学生端仍能看到真实得分。
   */
  const gradeTotals = (() => {
    const source = grading ?? submission?.grading ?? null;
    if (!source || !Array.isArray(source.items) || source.items.length === 0) return null;
    const earned = source.items.reduce((sum, item) => sum + Number(item.score ?? 0), 0);
    const full = source.items.reduce((sum, item) => sum + Number(item.full_score ?? 0), 0);
    return {
      earned: Math.round(earned * 100) / 100,
      full: Math.round(full * 100) / 100,
      totalQuestions: source.items.length,
      correctCount: source.items.filter((item) => item.verdict === 'correct').length,
    };
  })();

  const dbEarned = submission ? Number(submission.earned_score ?? NaN) : NaN;
  const dbFull = submission ? Number(submission.full_score ?? NaN) : NaN;
  /** 整份作业满分：优先按题目清单算，没有清单时退回本次提交的满分 */
  const planFull = questionPlan.reduce((sum, question) => sum + question.fullScore, 0);
  const earnedScore = Number.isFinite(dbEarned)
    ? dbEarned
    : (gradeTotals?.earned ?? initialSubmission?.earnedScore ?? null);
  const fullScore =
    planFull > 0
      ? planFull
      : Number.isFinite(dbFull) && dbFull > 0
        ? dbFull
        : (gradeTotals?.full ?? initialSubmission?.fullScore ?? null);
  const imageFileIds = submission?.image_file_ids ?? initialSubmission?.imageFileIds ?? [];
  const totalQuestions =
    questionPlan.length > 0
      ? questionPlan.length
      : (gradeTotals?.totalQuestions ??
        submission?.total_questions ??
        initialSubmission?.totalQuestions ??
        0);
  const correctCount =
    gradeTotals?.correctCount ?? submission?.correct_count ?? initialSubmission?.correctCount ?? 0;
  const subtitleParts = [`${totalQuestions} 题`, `全对 ${correctCount} 题`];
  const durationMs = submission?.duration_ms ?? initialSubmission?.durationMs ?? null;
  if (durationMs) subtitleParts.push(`${Math.round(durationMs / 1000)}s`);
  /** 被打回时老师说过的原因（存在批改总评里） */

  return (
    <div className="grid min-h-0 gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
      <div className="flex flex-col gap-3">
        {showUploader ? (
          <>
            {/* 打回不再在系统里做文字提示：提醒统一走学习通站内信，学生在这里直接看到可重新提交的上传区 */}
            <UploadPad
              images={images}
              documents={documents}
              answerText={answerText}
              uploading={uploading}
              grading={running}
              imageOnly={imageOnly}
              questionItems={questionItems}
              activeQuestionNo={activeQuestionNo}
              answers={answers}
              onAnswerItemChange={(no, value) =>
                setAnswers((prev) => ({ ...prev, [no]: value }))
              }
              title={`提交《${assignmentTitle}》`}
              hint={
                closed
                  ? '老师已结束这次作业，不再接收新的提交'
                  : imageOnly
                    ? '本次作业只接收图片：拍照或选择照片提交'
                    : '照片、PDF/Word 文档或直接写公式作答'
              }
              startLabel={closed ? '老师已结束本次作业' : '提交并批改'}
              onPickFiles={handlePickFiles}
              onPickDocuments={handlePickDocuments}
              onRemove={handleRemove}
              onRemoveDocument={handleRemoveDocument}
              onAnswerTextChange={setAnswerText}
              onStart={() => {
                if (closed) {
                  setError('老师已结束这次作业，不能再提交；需要补交请联系老师重新开放');
                  return;
                }
                void start();
              }}
            />
            {replacing && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setReplacing(false);
                  resetSources();
                }}
              >
                <RotateCcw className="size-4" strokeWidth={1.7} />
                取消重新提交
              </Button>
            )}
          </>
        ) : (
          <section className="card-paper tone-done tone-rule relative flex flex-col gap-3 overflow-hidden p-4">
            <div>
              <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <span className="icon-chip tone-surface size-7 border">
                  <CheckCircle2 className="size-3.5" strokeWidth={2} />
                </span>
                已提交{needsReview ? ' · 待老师确认' : ''}
              </h2>
              <p className="mt-1.5 text-xs leading-6 text-muted-foreground">
                {needsReview
                  ? '照片没能自动识别清楚，原图已经交给老师人工查看：老师可以直接补分，也可以打回让你重做。'
                  : '这份作业已自动批改完成，右侧是逐题批注。'}
              </p>
            </div>
            {allowResubmit && !closed ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="self-start rounded-full"
                onClick={() => {
                  setReplacing(true);
                  resetSources();
                }}
              >
                <PenLine className="size-4" strokeWidth={1.8} />
                重新提交
              </Button>
            ) : (
              <p className="text-[11px] leading-5 text-muted-foreground">
                {closed
                  ? '老师已结束这次作业，不能再提交；需要补交请联系老师重新开放。'
                  : '这份作业只能提交一次，提交后即锁定；需要重做请联系老师打回。'}
              </p>
            )}
          </section>
        )}

        {error && (
          <p className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-xs leading-6 text-destructive">
            <AlertCircle className="mt-1 size-3.5 shrink-0" strokeWidth={1.75} />
            {error}
          </p>
        )}

        {running && (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />
            先识别题目，再逐题重新演算，请稍等片刻
          </p>
        )}
      </div>

      <div className="flex min-h-0 flex-col gap-3">
        <ResultPanel
          grading={grading}
          running={running}
          title={`《${assignmentTitle}》批改结果`}
          subtitle={grading ? subtitleParts.join(' · ') : undefined}
          student={{
            name: submission?.student_name ?? null,
            no: submission?.student_no ?? null,
          }}
          imageFileIds={imageFileIds}
          imageRotation={recognition?.image_rotation ?? 0}
          submissionId={submission?.id}
          earnedScore={earnedScore}
          fullScore={fullScore}
          questionPlan={questionPlan}
          recognized={recognition}
          emptyTitle="还没有提交作业"
          emptyNote="上传照片或文档、也可以直接写公式作答，提交后自动逐题批改"
        />
      </div>
    </div>
  );
}
