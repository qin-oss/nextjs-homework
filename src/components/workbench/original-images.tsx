'use client';

import { useState } from 'react';

import { ScrollZoomImage } from '@/components/scroll-zoom-image';
import { cn } from '@/lib/utils';

/**
 * 学生提交的原图：教师人工确认时对照打分或打回用。
 * 单图铺满整行、多图两列并排；图片一开始就按学生上传的样子完整显示，
 * 鼠标停在图片上用滚轮放大 / 缩小，放大后按住拖动，双击回到原始大小；
 * 右上角可以左转 / 右转，转正后角度保存下来，教师端和学生端共用。
 */
export function OriginalImages({
  fileIds,
  rotation = 0,
  submissionId,
  label = '学生提交的原图',
  hint,
  height = 230,
  className,
}: {
  fileIds: string[];
  rotation?: number | null;
  /** 旋转角度保存到该提交，保证教师端、学生端一致 */
  submissionId?: string | null;
  label?: string;
  hint?: string;
  /** 单张图的展示高度 */
  height?: number;
  className?: string;
}) {
  const [override, setOverride] = useState<number | null>(null);
  if (fileIds.length === 0) return null;

  /** 本页刚转过的角度优先，避免父级数据还没刷新时被旧值拽回去 */
  const shownRotation = override ?? rotation ?? 0;

  return (
    <div className={className}>
      <div className="flex items-center justify-between gap-2">
        <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
          {label}
        </p>
        <span className="font-mono text-[10px] text-muted-foreground">
          {fileIds.length} 张 · 双指 / 滚轮缩放 · 可旋转
        </span>
      </div>
      <div className={cn('mt-1 grid gap-2', fileIds.length > 1 ? 'sm:grid-cols-2' : 'grid-cols-1')}>
        {fileIds.map((fileId, index) => (
          <ScrollZoomImage
            key={fileId}
            fileId={fileId}
            rotation={shownRotation}
            submissionId={submissionId}
            onRotated={setOverride}
            alt={`学生提交的原图第 ${index + 1} 张`}
            hint={`第 ${index + 1} 张`}
            height={height}
          />
        ))}
      </div>
      {hint ? <p className="mt-1 text-[11px] leading-5 text-muted-foreground">{hint}</p> : null}
    </div>
  );
}
