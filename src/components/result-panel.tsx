'use client';

import { useState } from 'react';
import { ChevronDown, FileText, Loader2 } from 'lucide-react';
import { MathText } from '@/components/math-text';
import { PlainText } from '@/components/plain-text';
import { SourceImage } from '@/components/source-image';
import { cn } from '@/lib/utils';
import type {
  GradedItem,
  GradingPayload,
  ImageRegion,
  RecognitionPayload,
} from '@/lib/types';

const VERDICT_META: Record<GradedItem['verdict'], { mark: string; label: string; tone: string }> = {
  correct: { mark: '√', label: '正确', tone: 'text-correct' },
  partial: { mark: '△', label: '部分正确', tone: 'text-primary' },
  wrong: { mark: '×', label: '错误', tone: 'text-wrong' },
  blank: { mark: '—', label: '未作答', tone: 'text-muted-foreground' },
};

/** 提交学生信息：教师查看某份提交时标注在标题与每题上 */
interface StudentMeta {
  name?: string | null;
  no?: string | null;
}

interface ResultPanelProps {
  grading: GradingPayload | null;
  running: boolean;
  /** 主标题，通常是学生姓名或"我的批改结果" */
  title: string;
  /** 提交学生：传入后标题与每题都会标注这份作业是谁提交的 */
  student?: StudentMeta;
  /** 副标题，如「高等数学（上）· 12 题 · 38s」 */
  subtitle?: string;
  imageFileIds?: string[];
  /** 照片需顺时针旋转的角度（0/90/180/270），让原图正立展示 */
  imageRotation?: number | null;
  /** 提交 id：传了之后在原图上手动旋转会自动保存，教师端与学生端方向一致 */
  submissionId?: string;
  earnedScore?: number | null;
  fullScore?: number | null;
  /** 无结果时的空态文案 */
  emptyTitle?: string;
  emptyNote?: string;
  /** 整份作业的题目清单：把没作答的题标成「未提交」，总分按整份作业算 */
  questionPlan?: Array<{ no: string; fullScore: number }>;
  /** 已完成识别的题目：批改还没回来时先展示出来，不用整屏干等 */
  recognized?: RecognitionPayload | null;
}

function ScoreStamp({ earned, total }: { earned: number; total: number }) {
  const ratio = total > 0 ? earned / total : 0;
  return (
    <div className="flex items-center gap-4">
      <div className="relative flex size-20 shrink-0 flex-col items-center justify-center rounded-xl border border-primary/50 bg-primary/[0.045]">
        <span className="pointer-events-none absolute inset-1 rounded-lg border border-primary/20" />
        <span className="font-mono text-2xl leading-none font-semibold tabular-nums text-primary">
          {Number.isInteger(earned) ? earned : earned.toFixed(1)}
        </span>
        <span className="mt-1 font-mono text-[10px] text-primary/70">/ {total}</span>
        <span className="absolute -top-2 left-1/2 -translate-x-1/2 bg-card px-1 font-mono text-[9px] tracking-[0.2em] text-primary/70">
          得分
        </span>
      </div>
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <p className="font-mono text-[11px] text-muted-foreground">
            得分率 {(ratio * 100).toFixed(0)}%
          </p>
          <span className="h-1 w-16 overflow-hidden rounded-full bg-muted">
            <span
              className="block h-full rounded-full bg-primary/70"
              style={{ width: `${Math.max(2, Math.min(100, Math.round(ratio * 100)))}%` }}
            />
          </span>
        </div>
        <p className="mt-1.5 text-sm leading-6 text-foreground">
          {total > 0
            ? ratio === 1
              ? '全部答对，这份作业可以收进档案了'
              : '先订正错题，再回来看批注'
            : '暂无可计分的题目数据'}
        </p>
      </div>
    </div>
  );
}

/** 把错处四周放大一圈作为裁剪窗口，让红框落在中间、不贴着边 */
function expandRegion(region: ImageRegion): ImageRegion {
  const w = Math.min(1, Math.max(region.w * 2.6, 0.3));
  const h = Math.min(1, Math.max(region.h * 2.6, 0.22));
  const cx = region.x + region.w / 2;
  const cy = region.y + region.h / 2;
  return {
    x: Math.min(Math.max(0, cx - w / 2), Math.max(0, 1 - w)),
    y: Math.min(Math.max(0, cy - h / 2), Math.max(0, 1 - h)),
    w,
    h,
  };
}

/** 原图 + 红框：只截取这道题附近的区域，把批改指出的错处框出来，并按识别到的方向正立展示 */
function RegionPreview({
  fileId,
  region,
  rotation,
  label,
  submissionId,
}: {
  fileId: string;
  region: ImageRegion;
  rotation?: number | null;
  label: string;
  submissionId?: string;
}) {
  return (
    <SourceImage
      fileId={fileId}
      region={region}
      crop={expandRegion(region)}
      rotation={rotation}
      alt={label}
      hint="只截取了这道题附近，红框是批改指出的出错位置"
      submissionId={submissionId}
    />
  );
}

function ItemCard({
  item,
  student,
  imageFileIds,
  imageRotation = 0,
  submissionId,
}: {
  item: GradedItem;
  student?: StudentMeta;
  imageFileIds?: string[];
  imageRotation?: number | null;
  submissionId?: string;
}) {
  const [open, setOpen] = useState(item.verdict !== 'correct');
  const meta = VERDICT_META[item.verdict];
  const hasDetail = Boolean(item.error_step || item.analysis || item.comment);
  /** 错处红框所用的原图：按坐标里的图片序号取，取不到就用第一张 */
  const errorFileId =
    item.verdict === 'correct'
      ? null
      : ((imageFileIds ?? [])[item.error_region?.image_index ?? 0] ?? (imageFileIds ?? [])[0] ?? null);

  return (
    <article className={cn('card-soft overflow-hidden', open ? '' : 'bg-muted/25')}>
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-start gap-3 px-3.5 py-3 text-left transition-colors hover:bg-primary/[0.03]"
        aria-expanded={open}
      >
        <span
          className={cn(
            'mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-current/10 font-mono text-sm leading-none',
            meta.tone,
          )}
        >
          {meta.mark}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="font-mono text-[11px] text-muted-foreground">第 {item.no} 题</span>
            <span className={cn('text-xs font-medium', meta.tone)}>{meta.label}</span>
            {student?.name && (
              <span className="font-mono text-[10px] text-muted-foreground">
                提交学生 {student.name}
                {student.no ? ` · ${student.no}` : ''}
              </span>
            )}
            {item.error_type && (
              <span className="rounded-full bg-wrong/10 px-1.5 py-0.5 text-[10px] leading-4 text-wrong">
                {item.error_type}
              </span>
            )}
          </span>
          <span className="mt-1 block font-mono text-xs text-foreground/80">
            {item.score} / {item.full_score} 分
          </span>
        </span>
        {hasDetail && (
          <ChevronDown
            className={cn(
              'mt-1 size-4 shrink-0 text-muted-foreground transition-transform',
              open && 'rotate-180',
            )}
            strokeWidth={1.5}
          />
        )}
      </button>

      {open && (
        <div className="space-y-2.5 border-t border-border/60 bg-background/40 px-3.5 py-3 text-sm leading-7">
          <p className="text-xs leading-6 text-muted-foreground">
            <PlainText text={item.basis} />
          </p>

          {(item.sub_items?.length ?? 0) > 0 && (
            <div>
              <p className="font-mono text-[10px] tracking-wide text-muted-foreground">
                小题得分（按步骤给分）
              </p>
              <ul className="mt-1 flex flex-col gap-1.5">
                {(item.sub_items ?? []).map((sub) => {
                  const subMeta = VERDICT_META[sub.verdict] ?? VERDICT_META.wrong;
                  return (
                    <li
                      key={sub.no}
                      className="rounded-lg border border-border/70 bg-card/70 px-2.5 py-1.5"
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                        <span className="flex items-baseline gap-1.5">
                          <span className={cn('font-mono text-[11px]', subMeta.tone)}>
                            {subMeta.mark}
                          </span>
                          <span className="font-mono text-[11px] text-foreground">
                            小题 {sub.no}
                          </span>
                          <span className={cn('text-[11px]', subMeta.tone)}>{subMeta.label}</span>
                          {sub.error_type ? (
                            <span className="rounded-full bg-wrong/10 px-1.5 py-0.5 text-[10px] leading-4 text-wrong">
                              {sub.error_type}
                            </span>
                          ) : null}
                        </span>
                        <span className="font-mono text-[11px] tabular-nums text-foreground/80">
                          {sub.score} / {sub.full_score} 分
                        </span>
                      </div>
                      {sub.error_step ? (
                        <p className="mark-wrong mt-1 text-xs leading-6 text-pen">
                          <MathText text={sub.error_step} />
                        </p>
                      ) : null}
                      {sub.analysis ? (
                        <p className="mt-1 text-xs leading-6 text-muted-foreground">
                          <PlainText text={sub.analysis} />
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {item.error_step && (
            <div>
              <p className="font-mono text-[10px] tracking-wide text-wrong">出错步骤</p>
              <p className="mark-wrong mt-1 whitespace-pre-wrap break-words text-pen">
                <MathText text={item.error_step} />
              </p>
            </div>
          )}

          {item.error_region && errorFileId && (
            <div>
              <p className="font-mono text-[10px] tracking-wide text-wrong">原图 · 错处在红框里</p>
              <div className="mt-1">
                <RegionPreview
                  fileId={errorFileId}
                  region={item.error_region}
                  rotation={imageRotation}
                  label={`第 ${item.no} 题在原卷上的位置`}
                  submissionId={submissionId}
                />
              </div>
            </div>
          )}

          {item.analysis && (
            <div>
              <p className="font-mono text-[10px] tracking-wide text-muted-foreground">详细分析</p>
              <div className="mt-1 whitespace-pre-wrap break-words text-pen">
                <PlainText text={item.analysis} />
              </div>
            </div>
          )}

          {item.comment && (
            <div className="border-l-2 border-primary/40 pl-2.5">
              <p className="text-foreground/90">
                <PlainText text={item.comment} />
              </p>
            </div>
          )}

          {item.tags.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {item.tags.map((tag) => (
                <span
                  key={tag}
                  className="rounded-full bg-muted px-2 py-0.5 text-[10px] leading-4 text-muted-foreground"
                >
                  {tag}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </article>
  );
}

/** 整份作业里没有作答的题：只占一行，明确标成未提交 */
function SkippedCard({ no, fullScore }: { no: string; fullScore: number }) {
  return (
    <article className="card-soft border-dashed bg-muted/20 px-3.5 py-3">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-muted font-mono text-sm leading-none text-muted-foreground">
          —
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="font-mono text-[11px] text-muted-foreground">第 {no} 题</span>
            <span className="text-xs font-medium text-muted-foreground">未提交</span>
          </span>
          <span className="mt-1 block font-mono text-xs text-muted-foreground">
            0 / {fullScore} 分 · 这道题没有看到作答
          </span>
        </span>
      </div>
    </article>
  );
}

export function ResultPanel({
  grading,
  running,
  title,
  subtitle,
  student,
  imageFileIds = [],
  imageRotation = 0,
  submissionId,
  earnedScore,
  fullScore,
  emptyTitle = '暂无批改结果',
  emptyNote = '学生提交作业后，这里会显示逐题批注与得分',
  questionPlan = [],
  recognized = null,
}: ResultPanelProps) {
  /*
   * 识别已经完成、批改还没回来：先把识别到的题目铺出来，
   * 学生不用对着整屏转圈干等一两分钟。
   */
  if (!grading && running && recognized && recognized.questions.length > 0) {
    return (
      <section className="flex min-h-0 flex-col gap-3">
        <div className="card-paper p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold text-foreground">{title}</h2>
              <p className="mt-1 font-mono text-[11px] text-muted-foreground">
                已识别 {recognized.questions.length} 题 · 正在逐题演算核对
              </p>
              {student?.name && (
                <p className="mt-1 font-mono text-[11px] text-muted-foreground">
                  提交学生 {student.name}
                  {student.no ? ` · ${student.no}` : ''}
                </p>
              )}
            </div>
            <span className="flex shrink-0 items-center gap-1.5 rounded-full border border-primary/30 bg-primary/[0.06] px-2 py-0.5 font-mono text-[10px] text-primary">
              <Loader2 className="size-3 animate-spin" strokeWidth={2} />
              审阅中
            </span>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <ul className="flex flex-col gap-2">
            {recognized.questions.map((question) => (
              <li key={question.no} className="card-soft px-3.5 py-3">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <span className="font-mono text-[11px] text-muted-foreground">
                    第 {question.no} 题
                  </span>
                  <span className="font-mono text-[10px] text-muted-foreground">
                    满分 {question.full_score}
                  </span>
                </div>
                {question.stem ? (
                  <MathText
                    text={question.stem}
                    className="mt-1 block text-[13px] leading-6 text-foreground"
                  />
                ) : null}
                {question.answer ? (
                  <div className="mt-1.5 flex flex-wrap items-baseline gap-1.5">
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground/80">
                      识别作答
                    </span>
                    <MathText
                      text={question.answer}
                      className="min-w-0 text-[11.5px] leading-6 text-foreground"
                    />
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      </section>
    );
  }

  if (!grading && running) {
    return (
      <section className="card-paper flex h-full min-h-64 flex-col items-center justify-center gap-3 p-6 text-center">
        <span className="icon-chip size-10">
          <Loader2 className="size-4.5 animate-spin" strokeWidth={1.9} />
        </span>
        <p className="text-sm text-muted-foreground">批改结果正在生成，逐题核对需要一点时间</p>
      </section>
    );
  }

  if (!grading) {
    return (
      <section className="card-paper flex h-full min-h-64 flex-col items-center justify-center gap-3 p-8 text-center">
        <span className="icon-chip size-10 bg-muted text-muted-foreground">
          <FileText className="size-4.5" strokeWidth={1.8} />
        </span>
        <p className="text-sm font-medium text-foreground">{emptyTitle}</p>
        <p className="max-w-60 text-xs leading-6 text-muted-foreground">{emptyNote}</p>
      </section>
    );
  }

  const earned = Number(earnedScore ?? 0);
  /** 总分按整份作业算：清单里的题全算上，没作答的题也是分母的一部分 */
  const planTotal = questionPlan.reduce((sum, question) => sum + question.fullScore, 0);
  const total = planTotal > 0 ? planTotal : Number(fullScore ?? 0);

  const itemByNo = new Map(grading.items.map((item) => [item.no, item]));
  const rows =
    questionPlan.length > 0
      ? questionPlan.map((question) => ({
          no: question.no,
          fullScore: question.fullScore,
          item: itemByNo.get(question.no) ?? null,
        }))
      : grading.items.map((item) => ({
          no: item.no,
          fullScore: item.full_score,
          item,
        }));
  const answeredCount = rows.filter((row) => row.item !== null).length;

  return (
    <section className="flex min-h-0 flex-col gap-3">
      <div className="card-paper p-4">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-foreground">{title}</h2>
            {subtitle && (
              <p className="mt-1 font-mono text-[11px] text-muted-foreground">{subtitle}</p>
            )}
            {student?.name && (
              <p className="mt-1 font-mono text-[11px] text-muted-foreground">
                提交学生 {student.name}
                {student.no ? ` · ${student.no}` : ''}
              </p>
            )}
          </div>
          {imageFileIds.length > 0 && (
            <div className="flex shrink-0 gap-1.5">
              {imageFileIds.slice(0, 3).map((fileId, index) => (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  key={fileId}
                  src={`/api/files/${fileId}`}
                  alt={`作业原图 ${index + 1}`}
                  className="size-11 rounded-lg border border-border/70 object-cover"
                />
              ))}
            </div>
          )}
        </div>

        <div className="mt-4">
          <ScoreStamp earned={earned} total={total} />
          {questionPlan.length > 0 && answeredCount < rows.length && (
            <p className="mt-2 font-mono text-[11px] text-muted-foreground">
              这份作业共 {rows.length} 题，本次作答 {answeredCount} 题，总分按整份作业 {total} 分计
            </p>
          )}
        </div>

        <div className="mt-4 space-y-2 border-t border-border/60 pt-3">
          <p className="text-sm font-semibold text-primary">
            <PlainText text={grading.summary.headline} />
          </p>
          <p className="text-sm leading-7 text-foreground/90">
            <PlainText text={grading.summary.comment} />
          </p>
          {grading.summary.weaknesses.length > 0 && (
            <ul className="space-y-1 pt-1">
              {grading.summary.weaknesses.map((item) => (
                <li key={item} className="flex gap-1.5 text-xs leading-6 text-muted-foreground">
                  <span className="mt-[7px] size-1 shrink-0 rounded-full bg-wrong" />
                  <span>
                    <PlainText text={item} />
                  </span>
                </li>
              ))}
            </ul>
          )}
          {grading.summary.next_steps.length > 0 && (
            <ul className="space-y-1">
              {grading.summary.next_steps.map((item) => (
                <li key={item} className="flex gap-1.5 text-xs leading-6 text-muted-foreground">
                  <span className="mt-[7px] size-1 shrink-0 rounded-full bg-correct" />
                  <span>
                    <PlainText text={item} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-2">
        {rows.map((row) =>
          row.item ? (
            <ItemCard
              key={row.no}
              item={row.item}
              student={student}
              imageFileIds={imageFileIds}
              imageRotation={imageRotation}
              submissionId={submissionId}
            />
          ) : (
            <SkippedCard key={row.no} no={row.no} fullScore={row.fullScore} />
          ),
        )}
      </div>
    </section>
  );
}
