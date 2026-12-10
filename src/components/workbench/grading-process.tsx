'use client';

import { FileSearch, PenLine, Sparkles } from 'lucide-react';

import { MathText } from '@/components/math-text';
import { PlainText } from '@/components/plain-text';
import { SourceImage } from '@/components/source-image';
import { cn } from '@/lib/utils';
import type { ReactNode } from 'react';
import type { GradedItem, GradingPayload, RecognitionPayload, RecognizedQuestion } from '@/lib/types';

const VERDICT_META: Record<GradedItem['verdict'], { label: string; tone: string; mark: string }> = {
  correct: { label: '正确', tone: 'text-correct', mark: '√' },
  partial: { label: '部分正确', tone: 'text-primary', mark: '△' },
  wrong: { label: '错误', tone: 'text-wrong', mark: '×' },
  blank: { label: '未作答', tone: 'text-muted-foreground', mark: '—' },
};

interface GradingProcessProps {
  /** 识别阶段结果：学生原题与作答原文 */
  recognized: RecognitionPayload | null;
  /** 批改阶段结果：逐题判定与依据 */
  grading: GradingPayload | null;
  /** 整份作业的题目清单：没作答的题也要出现在批改过程里 */
  questionPlan?: Array<{ no: string; fullScore: number }>;
  /** 学生提交的作业原图 fileId 列表：逐题展示原图缩略，便于对照识别结果 */
  imageFileIds?: string[];
  /** 照片需顺时针旋转的角度（0/90/180/270），让原图正立展示 */
  imageRotation?: number | null;
  /** 提交 id：传了之后手动旋转会自动保存，教师端与学生端方向一致 */
  submissionId?: string;
  /** 视角：教师看学生原文，学生看自己的作答 */
  viewer?: 'teacher' | 'student';
}

/** 一行：识别到的原文 + 批改判定 */
interface ProcessRow {
  no: string;
  fullScore: number;
  recognized: RecognizedQuestion | null;
  graded: GradedItem | null;
}

function Field({
  label,
  children,
  tone,
}: {
  label: string;
  children: ReactNode;
  tone?: 'wrong' | 'plain';
}) {
  return (
    <div>
      <p
        className={cn(
          'font-mono text-[10px] tracking-wide',
          tone === 'wrong' ? 'text-wrong' : 'text-muted-foreground',
        )}
      >
        {label}
      </p>
      <div
        className={cn(
          'mt-1 whitespace-pre-wrap break-words text-xs leading-6',
          tone === 'wrong' ? 'text-foreground' : 'text-foreground/85',
        )}
      >
        {children}
      </div>
    </div>
  );
}

/** 单题的最终结果：判定 + 得分 + 老师批注，直接并入批改过程里 */
function FinalResult({
  row,
  meta,
}: {
  row: ProcessRow;
  meta: { label: string; tone: string; mark: string } | null;
}) {
  const score = row.graded ? row.graded.score : 0;
  const fullScore = row.graded?.full_score ?? row.fullScore;
  return (
    <div className="rounded-xl border border-primary/30 bg-primary/[0.045] px-3 py-2.5">
      <p className="font-mono text-[10px] tracking-[0.14em] text-primary/80">本题最终结果</p>
      <p className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs leading-6">
        <span className="font-medium text-foreground">第 {row.no} 题</span>
        <span className={cn('font-medium', meta ? meta.tone : 'text-muted-foreground')}>
          {meta ? `${meta.mark} ${meta.label}` : '未批改'}
        </span>
        <span className="font-mono text-foreground/80">
          {score} / {fullScore} 分
        </span>
      </p>
      {row.graded?.comment ? (
        <p className="mt-1.5 text-xs leading-6 text-foreground/85">
          <PlainText text={row.graded.comment} />
        </p>
      ) : null}
    </div>
  );
}

/**
 * 批改过程：逐题展示识别原文、判定依据、出错步骤与分析，并在每题内部给出最终结果。
 * 教师端展示完整过程与结果；学生端只看批改结果，不进入这里。
 */
export function GradingProcess({
  recognized,
  grading,
  questionPlan = [],
  imageFileIds = [],
  imageRotation = 0,
  submissionId,
  viewer = 'teacher',
}: GradingProcessProps) {
  const isTeacher = viewer === 'teacher';
  const recognizedByNo = new Map((recognized?.questions ?? []).map((item) => [item.no, item]));
  const gradedByNo = new Map((grading?.items ?? []).map((item) => [item.no, item]));
  const planScore = new Map(questionPlan.map((question) => [question.no, question.fullScore]));

  const orderedNos: string[] = [];
  const seen = new Set<string>();
  const candidates = [
    questionPlan.map((question) => question.no),
    (recognized?.questions ?? []).map((question) => question.no),
    (grading?.items ?? []).map((item) => item.no),
  ];
  for (const list of candidates) {
    for (const no of list) {
      if (seen.has(no)) continue;
      seen.add(no);
      orderedNos.push(no);
    }
  }

  const rows: ProcessRow[] = orderedNos.map((no) => {
    const graded = gradedByNo.get(no) ?? null;
    const recognizedQuestion = recognizedByNo.get(no) ?? null;
    return {
      no,
      fullScore:
        planScore.get(no) ?? graded?.full_score ?? recognizedQuestion?.full_score ?? 0,
      recognized: recognizedQuestion,
      graded,
    };
  });

  const answeredCount = rows.filter((row) => row.recognized?.answer.trim()).length;

  return (
    <div className="flex flex-col gap-3">
      <section className="card-paper p-3.5">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <span className="icon-chip size-7">
            <FileSearch className="size-3.5" strokeWidth={1.9} />
          </span>
          批改过程
        </h3>
        <p className="mt-1.5 text-[11px] leading-5 text-muted-foreground">
          {isTeacher ? '按题号逐题列出：识别到的学生原文' : '按题号逐题列出：识别到的作答原文'}
          {' → 判定依据 → 出错步骤 → 批改分析 → 本题最终结果。'}共 {rows.length} 题
          {answeredCount < rows.length ? `，其中 ${rows.length - answeredCount} 题没有看到作答` : ''}。
        </p>
      </section>

      {rows.map((row) => {
        const meta = row.graded ? VERDICT_META[row.graded.verdict] : null;
        const blank = !row.recognized?.answer.trim();
        /** 这道题在原卷上的位置：只截取这一块展示，没作答时不展示原图 */
        const cropRegion = row.recognized?.region ?? null;
        /** 这道题对应的学生原图：优先按题目区域里的图片序号取，取不到用错处坐标或第一张 */
        const sourceFileId =
          imageFileIds[cropRegion?.image_index ?? row.graded?.error_region?.image_index ?? 0] ??
          imageFileIds[0] ??
          null;
        /** 选中这张图和题目区域同属一张照片时才按区域裁剪，避免多图串位 */
        const cropForImage =
          cropRegion &&
          imageFileIds[cropRegion.image_index ?? 0] &&
          imageFileIds[cropRegion.image_index ?? 0] === sourceFileId
            ? cropRegion
            : null;
        const region = row.graded?.error_region ?? null;
        return (
          <article key={row.no} className="card-soft overflow-hidden">
            <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-3.5 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-[11px] text-muted-foreground">第 {row.no} 题</span>
                {meta ? (
                  <span className={cn('text-xs font-medium', meta.tone)}>
                    {meta.mark} {meta.label}
                  </span>
                ) : (
                  <span className="text-xs font-medium text-muted-foreground">未批改</span>
                )}
                {row.graded?.error_type && (
                  <span className="rounded-full bg-wrong/10 px-1.5 py-0.5 text-[10px] leading-4 text-wrong">
                    <PlainText text={row.graded.error_type} />
                  </span>
                )}
              </div>
              <span className="font-mono text-[11px] text-foreground/80">
                {row.graded ? `${row.graded.score} / ${row.graded.full_score}` : `— / ${row.fullScore}`} 分
              </span>
            </header>

            <div className="space-y-2.5 px-3.5 py-3">
              {/* 没识别出来的作业在顶部统一看原图，这里不再重复贴图 */}
              {sourceFileId && !blank && (
                <div>
                  <p className="font-mono text-[10px] tracking-wide text-muted-foreground">
                    {cropForImage
                      ? isTeacher
                        ? '学生原图 · 本题作答区域'
                        : '我的作答 · 本题原图'
                      : isTeacher
                        ? '学生原图 · 未定位到本题区域，显示整张'
                        : '我的作答 · 未定位到本题区域，显示整张'}
                  </p>
                  <SourceImage
                    fileId={sourceFileId}
                    rotation={imageRotation}
                    region={region}
                    crop={cropForImage}
                    alt={`第 ${row.no} 题作答原图`}
                    submissionId={submissionId}
                    className="mt-1"
                  />
                </div>
              )}

              <Field label={isTeacher ? '学生原文 · 识别结果' : '我的作答 · 识别结果'}>
                {blank ? (
                  <span className="text-muted-foreground">这道题没有看到作答</span>
                ) : (
                  <MathText text={row.recognized?.answer ?? ''} />
                )}
              </Field>

              {row.graded?.basis ? (
                <Field label="判定依据">
                  <PlainText text={row.graded.basis} />
                </Field>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  {isTeacher
                    ? '没有拿到这道题的批改结果，建议让学生重新提交一次。'
                    : '这次提交没有拿到这道题的批改结果，建议重新提交一次。'}
                </p>
              )}

              {row.graded?.error_step ? (
                <Field label="出错步骤" tone="wrong">
                  <MathText text={row.graded.error_step} />
                </Field>
              ) : null}

              {row.graded?.analysis ? (
                <Field label="批改分析">
                  <PlainText text={row.graded.analysis} />
                </Field>
              ) : null}

              {(row.graded?.tags ?? []).length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {row.graded?.tags.map((tag) => (
                    <span
                      key={tag}
                      className="rounded-full bg-muted px-2 py-0.5 text-[10px] leading-4 text-muted-foreground"
                    >
                      <PlainText text={tag} />
                    </span>
                  ))}
                </div>
              )}

              <FinalResult row={row} meta={meta} />
            </div>
          </article>
        );
      })}

      {grading?.summary ? (
        <section className="card-paper p-3.5">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <span className="icon-chip size-7">
              <Sparkles className="size-3.5" strokeWidth={1.9} />
            </span>
            汇总判定
          </h3>
          <p className="mt-2 text-sm font-medium text-primary">
            <PlainText text={grading.summary.headline} />
          </p>
          <p className="mt-1 text-xs leading-6 text-foreground/85">
            <PlainText text={grading.summary.comment} />
          </p>
          {grading.summary.weaknesses.length > 0 && (
            <div className="mt-2">
              <p className="font-mono text-[10px] text-muted-foreground">主要问题</p>
              <ul className="mt-1 flex flex-wrap gap-1.5">
                {grading.summary.weaknesses.map((item) => (
                  <li
                    key={item}
                    className="rounded-full border border-wrong/30 bg-wrong/5 px-2 py-0.5 text-[11px] text-wrong"
                  >
                    <PlainText text={item} />
                  </li>
                ))}
              </ul>
            </div>
          )}
          {grading.summary.next_steps.length > 0 && (
            <div className="mt-2">
              <p className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
                <PenLine className="size-2.5" strokeWidth={2} /> 下一步建议
              </p>
              <ul className="mt-1 space-y-1">
                {grading.summary.next_steps.map((item) => (
                  <li
                    key={item}
                    className="flex gap-1.5 text-xs leading-6 text-muted-foreground"
                  >
                    <span className="mt-[7px] size-1 shrink-0 rounded-full bg-correct" />
                    <span>
                      <PlainText text={item} />
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
