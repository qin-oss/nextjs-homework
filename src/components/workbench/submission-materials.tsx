'use client';


import { FileText } from 'lucide-react';


import { MathText } from '@/components/math-text';
import { OriginalImages } from './original-images';


/**
 * 学生提交的材料（教师分析页顶部）：
 * 学生交什么就显示什么——交图片看图片（缩放/旋转），交文字看文字原文，
 * 交文档看文档识别正文，并且能点开学生上传的原文档。
 * 之前这里只认图片，学生交文字/文档时顶部是空的，老师没法对照。
 */
export function SubmissionMaterials({
  imageFileIds,
  documentFileIds,
  answerText,
  documentText,
  rotation,
  submissionId,
  label = '学生提交的原图',
  hint,
}: {
  imageFileIds?: string[] | null;
  documentFileIds?: string[] | null;
  /** 学生直接输入的文字作答 */
  answerText?: string | null;
  /** 学生上传文档的解析正文（含公式） */
  documentText?: string | null;
  rotation?: number | null;
  submissionId?: string | null;
  label?: string;
  hint?: string;
}) {
  const images = imageFileIds ?? [];
  const documents = documentFileIds ?? [];
  const text = (answerText ?? '').trim();
  const docText = (documentText ?? '').trim();


  if (images.length === 0 && documents.length === 0 && !text) return null;


  return (
    <div className="flex flex-col gap-3">
      {images.length > 0 ? (
        <OriginalImages
          fileIds={images}
          rotation={rotation}
          submissionId={submissionId}
          label={label}
          hint={hint}
        />
      ) : null}


      {documents.length > 0 ? (
        <div>
          <div className="flex items-center justify-between gap-2">
            <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
              学生提交的文档
            </p>
            <span className="font-mono text-[10px] text-muted-foreground">
              {documents.length} 份 · 点开看原文档
            </span>
          </div>
          <ul className="mt-1 flex flex-col gap-1.5">
            {documents.map((fileId, index) => (
              <li key={fileId}>
                <a
                  href={`/api/files/${fileId}`}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center gap-2 rounded-lg border border-border bg-muted/20 px-2.5 py-2 text-xs leading-5 text-foreground transition-colors hover:border-primary/40 hover:text-primary"
                >
                  <FileText className="size-3.5 shrink-0" />
                  <span className="truncate">学生提交的文档 {index + 1}</span>
                  <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">
                    打开原文档
                  </span>
                </a>
              </li>
            ))}
          </ul>
          {docText ? (
            <div className="mt-2 rounded-lg border border-border bg-muted/20 px-3 py-2">
              <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                文档识别内容
              </p>
              <div className="mt-1 max-h-56 overflow-y-auto pr-1 text-xs leading-6 text-foreground">
                <MathText text={docText} />
              </div>
            </div>
          ) : null}
        </div>
      ) : null}


      {text ? (
        <div>
          <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
            学生提交的文字作答
          </p>
          <div className="mt-1 max-h-56 overflow-y-auto rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs leading-6 text-foreground">
            <MathText text={text} />
          </div>
        </div>
      ) : null}
    </div>
  );
}
