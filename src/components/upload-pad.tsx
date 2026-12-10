'use client';

import { useRef, useState } from 'react';
import type { ClipboardEvent } from 'react';
import {
  Camera,
  FileText,
  ImagePlus,
  Loader2,
  PenLine,
  Sigma,
  Trash2,
  Upload,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { MathText } from '@/components/math-text';
import { Textarea } from '@/components/ui/textarea';
import { FormulaEditor } from '@/components/formula-pad';
import { readPastedPayload } from '@/lib/paste-math';
import { cn } from '@/lib/utils';

export interface UploadedImage {
  fileId: string;
  previewUrl: string;
  name: string;
}

export interface UploadedDocument {
  fileId: string;
  name: string;
  size: number;
}

interface UploadPadProps {
  images: UploadedImage[];
  documents: UploadedDocument[];
  answerText: string;
  uploading: boolean;
  grading: boolean;
  maxImages?: number;
  /** 只接收图片作答：隐藏文档上传与文字作答入口，只能交图片 */
  imageOnly?: boolean;
  /** 按题号作答：给了题目清单就每题一个输入框，学生一题一题写 */
  questionItems?: Array<{ no: string; text: string }>;
  /** 当前正在作答的题号：只渲染这一题的输入框，避免一屏铺开几十个框 */
  activeQuestionNo?: string | null;
  /** 分题作答内容：题号 → 这一题写的答案 */
  answers?: Record<string, string>;
  /** 面板标题，默认「作业台」 */
  title?: string;
  hint?: string;
  /** 提交按钮文案 */
  startLabel?: string;
  onPickFiles: (files: File[]) => void;
  onPickDocuments: (files: File[]) => void;
  onRemove: (fileId: string) => void;
  onRemoveDocument: (fileId: string) => void;
  onAnswerTextChange: (value: string) => void;
  /** 改动某一题的作答 */
  onAnswerItemChange?: (no: string, value: string) => void;
  onStart: () => void;
}

const MAX_DOCUMENTS = 3;

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function UploadPad({
  images,
  documents,
  answerText,
  uploading,
  grading,
  maxImages = 4,
  imageOnly = false,
  questionItems = [],
  activeQuestionNo = null,
  answers = {},
  title = '作业台',
  hint = '照片、文档、或直接写公式作答，最多 4 张照片 + 3 份文档',
  startLabel = '提交并批改',
  onPickFiles,
  onPickDocuments,
  onRemove,
  onRemoveDocument,
  onAnswerTextChange,
  onAnswerItemChange,
  onStart,
}: UploadPadProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const documentInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  /** 公式编辑器弹窗：no 为 null 表示整体那个文字输入框 */
  const [formulaOpen, setFormulaOpen] = useState(false);
  const singleAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const itemAreaRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const formulaCaretRef = useRef<{ no: string | null; start: number; end: number } | null>(null);

  const busy = uploading || grading;
  const imageFull = images.length >= maxImages;
  const documentFull = documents.length >= MAX_DOCUMENTS;
  const perQuestion = !imageOnly && questionItems.length > 0;
  /** 只渲染当前题的作答框：没选题号时默认第一题 */
  const activeItem = perQuestion
    ? (questionItems.find((item) => item.no === activeQuestionNo) ?? questionItems[0])
    : null;
  const hasItemAnswers = Object.values(answers).some((value) => (value || '').trim().length > 0);
  const hasContent = imageOnly
    ? images.length > 0
    : images.length > 0 ||
      documents.length > 0 ||
      (perQuestion ? hasItemAnswers : answerText.trim().length > 0);

  /** 粘贴时清洗 Unicode 数学字体与同形符号，避免公式「粘贴后看不见」 */
  const handlePaste = (
    event: ClipboardEvent<HTMLTextAreaElement>,
    apply: (value: string) => void,
  ) => {
    const payload = readPastedPayload(event.clipboardData);
    if (!payload.text) return;
    event.preventDefault();
    const target = event.currentTarget;
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? start;
    apply(`${target.value.slice(0, start)}${payload.text}${target.value.slice(end)}`);
  };

  const areaOf = (no: string | null) =>
    no === null ? singleAreaRef.current : (itemAreaRefs.current[no] ?? null);
  const valueOf = (no: string | null) => (no === null ? answerText : (answers[no] ?? ''));

  /** 点「插入公式」：先记住光标位置，再弹出公式编辑器 */
  const openFormula = (no: string | null) => {
    const area = areaOf(no);
    const value = valueOf(no);
    const start = area?.selectionStart ?? value.length;
    const end = area?.selectionEnd ?? value.length;
    formulaCaretRef.current = { no, start, end };
    setFormulaOpen(true);
  };

  /** 插到光标处；光标已在 $...$ 内就不再包一层 */
  const insertFormula = (snippet: string) => {
    const target = formulaCaretRef.current;
    if (!target) return;
    const value = valueOf(target.no);
    const caretIndex = snippet.indexOf('#');
    const body = caretIndex >= 0 ? snippet.replace('#', '') : snippet;
    const inner = caretIndex >= 0 ? caretIndex : body.length;
    const before = value.slice(0, target.start);
    const after = value.slice(target.end);
    const inMath = (before.split('$').length - 1) % 2 === 1;
    const next = `${before}${inMath ? body : `$${body}$`}${after}`;
    if (target.no === null) onAnswerTextChange(next);
    else onAnswerItemChange?.(target.no, next);
    const pos = before.length + (inMath ? 0 : 1) + inner;
    formulaCaretRef.current = { ...target, start: pos, end: pos };
    window.requestAnimationFrame(() => {
      const area = areaOf(target.no);
      if (!area) return;
      area.focus();
      area.setSelectionRange(pos, pos);
    });
  };

  const handleFiles = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    const picked = Array.from(list);
    const docs = picked.filter(
      (file) =>
        file.type === 'application/pdf' ||
        file.type === 'application/msword' ||
        file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    const imgs = picked.filter((file) => file.type.startsWith('image/'));

    if (imgs.length > 0) onPickFiles(imgs.slice(0, maxImages));
    if (!imageOnly && docs.length > 0) onPickDocuments(docs.slice(0, MAX_DOCUMENTS));
  };

  return (
    <section className="card-paper flex flex-col gap-4 p-4">
      <header className="flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold tracking-wide text-foreground">{title}</h2>
          <p className="mt-1 text-xs leading-6 text-muted-foreground">{hint}</p>
        </div>
        <span className="font-mono text-xs text-muted-foreground">
          {images.length}/{maxImages}
        </span>
      </header>

      <div
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (busy) return;
          handleFiles(event.dataTransfer.files);
        }}
        className={cn(
          'flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-4 py-7 text-center transition-colors',
          dragging ? 'border-primary bg-primary/5' : 'border-border bg-muted/25',
          busy && 'opacity-60',
        )}
      >
        {images.length > 0 || documents.length > 0 ? (
          /* 已有内容：照片和文档都铺在这块区域里，交文档和交照片看到的位置、样式完全一致 */
          <div className="w-full space-y-2 text-left">
            {images.length > 0 && (
              <ul className="grid w-full grid-cols-2 gap-2 text-left sm:grid-cols-4">
                {images.map((image, index) => (
                  <li
                    key={image.fileId}
                    className="group relative overflow-hidden rounded-xl border border-border/70 bg-background"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={image.previewUrl}
                      alt={`作业照片 ${index + 1}`}
                      className="aspect-[3/4] w-full object-cover"
                    />
                    <span className="absolute left-1.5 top-1.5 rounded-full bg-foreground/70 px-1.5 py-0.5 font-mono text-[10px] leading-4 text-background">
                      {String(index + 1).padStart(2, '0')}
                    </span>
                    <button
                      type="button"
                      aria-label="移除这张照片"
                      className="absolute right-1.5 top-1.5 flex size-6 items-center justify-center rounded-full bg-foreground/70 text-background transition-colors hover:bg-destructive"
                      onClick={() => onRemove(image.fileId)}
                      disabled={busy}
                    >
                      <Trash2 className="size-3" strokeWidth={1.75} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {documents.length > 0 && (
              <ul className="grid w-full gap-2 sm:grid-cols-2">
                {documents.map((doc) => (
                  <li
                    key={doc.fileId}
                    className="flex items-center gap-2 rounded-xl border border-border/70 bg-background px-2.5 py-2"
                  >
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                      <FileText className="size-4" strokeWidth={1.9} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs text-foreground">{doc.name}</span>
                      <span className="block font-mono text-[10px] text-muted-foreground">
                        {formatSize(doc.size)}
                      </span>
                    </span>
                    <button
                      type="button"
                      aria-label="移除这份文档"
                      className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground transition-colors hover:bg-destructive hover:text-background"
                      onClick={() => onRemoveDocument(doc.fileId)}
                      disabled={busy}
                    >
                      <Trash2 className="size-3" strokeWidth={1.75} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <>
            <span className="flex size-10 items-center justify-center rounded-full bg-card text-muted-foreground shadow-[0_1px_2px_0_oklch(0.4_0.04_258/0.08)]">
              <ImagePlus className="size-4.5" strokeWidth={1.8} />
            </span>
            <p className="text-xs leading-6 text-muted-foreground">
              {imageOnly ? '把作业照片拖到这里' : '把作业照片或文档拖到这里'}
              <br />
              {imageOnly
                ? '本次作业只接收图片：拍照或选择照片即可'
                : '照片逐题识别，文档直接解析正文与公式'}
            </p>
          </>
        )}
        <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || imageFull}
            onClick={() => fileInputRef.current?.click()}
          >
            <ImagePlus className="size-4" strokeWidth={1.5} />
            选择照片
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || imageFull}
            onClick={() => cameraInputRef.current?.click()}
          >
            <Camera className="size-4" strokeWidth={1.5} />
            拍照
          </Button>
          {!imageOnly && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || documentFull}
              onClick={() => documentInputRef.current?.click()}
            >
              <Upload className="size-4" strokeWidth={1.5} />
              上传文档
            </Button>
          )}
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(event) => {
            handleFiles(event.target.files);
            event.target.value = '';
          }}
        />
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          hidden
          onChange={(event) => {
            handleFiles(event.target.files);
            event.target.value = '';
          }}
        />
        <input
          ref={documentInputRef}
          type="file"
          accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          multiple
          hidden
          onChange={(event) => {
            handleFiles(event.target.files);
            event.target.value = '';
          }}
        />
      </div>

      {uploading && (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" />
          正在上传文件…
        </p>
      )}

      {documents.length > 0 && (
        <p className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <FileText className="size-3.5 shrink-0" strokeWidth={1.8} />
          已加入 {documents.length} 份文档，提交后直接解析正文与公式
        </p>
      )}

      {perQuestion && (
        <div className="space-y-1.5">
          <span className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              <Sigma className="size-3.5" strokeWidth={1.7} />
              按题作答（选填，也可只交照片或文档）
            </span>
            <span className="font-mono text-[10px] text-muted-foreground">公式写成 $x^2+1$</span>
          </span>
          <div className="space-y-2">
            {(activeItem ? [activeItem] : []).map((item) => {
              const value = answers[item.no] ?? '';
              const brief = item.text.replace(/\s+/g, ' ').slice(0, 48);
              return (
                <div key={item.no} className="rounded-xl border border-border/70 bg-card/60 p-2.5">
                  <div className="mb-1 flex items-baseline gap-2">
                    <span className="shrink-0 font-mono text-[11px] font-semibold text-primary">
                      第 {item.no} 题
                    </span>
                    <span className="truncate text-[11px] text-muted-foreground" title={item.text}>
                      {brief}
                    </span>
                    <button
                      type="button"
                      onClick={() => openFormula(item.no)}
                      disabled={busy}
                      className="ml-auto inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-primary disabled:opacity-50"
                    >
                      <Sigma className="size-3" strokeWidth={1.9} />
                      插入公式
                    </button>
                  </div>
                  <Textarea
                    ref={(node) => {
                      itemAreaRefs.current[item.no] = node;
                    }}
                    value={value}
                    onChange={(event) => onAnswerItemChange?.(item.no, event.target.value)}
                    onPaste={(event) =>
                      handlePaste(event, (next) => onAnswerItemChange?.(item.no, next))
                    }
                    placeholder="这一题的解答，可留空"
                    rows={2}
                    maxLength={4000}
                    disabled={busy}
                    className="font-mono text-[13px] leading-6"
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}

      {!imageOnly && !perQuestion && (
      <div className="space-y-1.5">
        <span className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <Sigma className="size-3.5" strokeWidth={1.7} />
            文字作答（选填）
          </span>
          <span className="flex items-center gap-2">
            <span className="max-sm:hidden font-mono text-[10px] text-muted-foreground">
              公式写成 $x^2+1$
            </span>
            <button
              type="button"
              onClick={() => openFormula(null)}
              disabled={busy}
              className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-primary disabled:opacity-50"
            >
              <Sigma className="size-3" strokeWidth={1.9} />
              插入公式
            </button>
          </span>
        </span>
        <Textarea
          ref={singleAreaRef}
          value={answerText}
          onChange={(event) => onAnswerTextChange(event.target.value)}
          onPaste={(event) => handlePaste(event, onAnswerTextChange)}
          placeholder={'可以直接写解题过程\n如：1. $\\lim_{x \\to 0}\\frac{\\sin 3x}{x}=3$'}
          rows={3}
          maxLength={8000}
          disabled={busy}
          className="font-mono text-[13px] leading-6"
        />
        {answerText.includes('$') && (
          <div className="rounded-xl border border-dashed border-border bg-muted/25 px-3 py-2">
            <p className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground">
              公式预览
            </p>
            <MathText
              text={answerText}
              className="block text-sm leading-7 text-foreground [&_.katex]:text-[0.95em]"
            />
          </div>
        )}
      </div>
      )}

      <Button type="button" className="w-full" disabled={!hasContent || busy} onClick={onStart}>
        {grading ? (
          <>
            <Loader2 className="size-4 animate-spin" />
            批改中…
          </>
        ) : (
          <>
            <PenLine className="size-4" strokeWidth={1.75} />
            {startLabel}
          </>
        )}
      </Button>

      {/* 公式编辑器：仿学习通的弹窗，拼好公式再确定写回光标处 */}
      <FormulaEditor
        open={formulaOpen}
        onOpenChange={setFormulaOpen}
        onConfirm={insertFormula}
      />
    </section>
  );
}
