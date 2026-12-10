'use client';

import { useEffect, useRef, useState } from 'react';
import { RotateCcw, RotateCw } from 'lucide-react';

import { cn } from '@/lib/utils';
import { apiPatch } from '@/lib/api-client';
import type { ImageRegion } from '@/lib/types';

/** 图片展示的最大高度：保证原图占的空间不大 */
const MAX_HEIGHT = 200;
/** 容器宽度还没测量出来时的兜底宽度 */
const FALLBACK_WIDTH = 520;
/**
 * 裁剪时四周多留一大圈边：模型给的是作答文字的紧边界，
 * 只留 3% 会把题号、上下行和手写批注一起切掉，这里放宽到 8%。
 */
const CROP_PAD = 0.08;
/** 裁剪结果至少占整图的这个尺寸，避免只切出一条细缝、看不全整道题 */
const MIN_CROP_W = 0.5;
const MIN_CROP_H = 0.22;

interface SourceImageProps {
  /** 学生原图的 fileId，取图走 /api/files/{fileId} */
  fileId: string;
  /** 模型判断的顺时针旋转角度（0 / 90 / 180 / 270），让照片正立 */
  rotation?: number | null;
  /** 错处坐标：相对未旋转的原图，红框随图片一起旋转、随裁剪一起平移 */
  region?: ImageRegion | null;
  /** 只截取这个区域展示（通常是一道题的位置）；为空则展示整张图 */
  crop?: ImageRegion | null;
  alt: string;
  /** 底部说明文案 */
  hint?: string;
  /** 展示的最大高度：列表里用小图，点开看大图时传更大的值 */
  maxHeight?: number;
  /** 点击图片本身触发（打开大图）；不传则图片不可点 */
  onClick?: () => void;
  /** 不渲染底部图注：大图查看时旋转按钮由外层工具栏提供 */
  hideCaption?: boolean;
  /** 手动旋转后回调（传入纠正后的绝对顺时针角度），用于保存到服务端、两端共享 */
  onRotate?: (angle: number) => void;
  /** 传了提交 id 时，手动旋转会自动保存到服务端，老师和学生以后都按这个方向看 */
  submissionId?: string;
  className?: string;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** 裁剪区域以题目中心为基准外扩一圈，并保证至少有一块像样的面积 */
function padCrop(region: ImageRegion): ImageRegion {
  const cx = clamp01(region.x) + clamp01(region.w) / 2;
  const cy = clamp01(region.y) + clamp01(region.h) / 2;
  const w = Math.min(1, Math.max(clamp01(region.w) + CROP_PAD * 2, MIN_CROP_W));
  const h = Math.min(1, Math.max(clamp01(region.h) + CROP_PAD * 2, MIN_CROP_H));
  const x = Math.min(Math.max(0, cx - w / 2), 1 - w);
  const y = Math.min(Math.max(0, cy - h / 2), 1 - h);
  return { x, y, w, h };
}

/** 两个区域几乎重合：说明这道题就是这一块，不必再单独画红框 */
function isSameArea(a: ImageRegion, b: ImageRegion): boolean {
  return (
    Math.abs(a.x - b.x) < 0.02 &&
    Math.abs(a.y - b.y) < 0.02 &&
    Math.abs(a.w - b.w) < 0.04 &&
    Math.abs(a.h - b.h) < 0.04
  );
}

/**
 * 学生原图：可只截取其中一道题的区域（crop）展示，按比例自适应缩放并自动正立。
 * 旋转角度来自识别结果；老师/学生都可点底部的左转、右转按钮手动纠正。
 * 红框画在未旋转的图层里，跟随图片一起旋转、随裁剪一起平移，坐标始终准确。
 */
export function SourceImage({
  fileId,
  rotation = 0,
  region = null,
  crop = null,
  alt,
  hint,
  maxHeight = MAX_HEIGHT,
  onClick,
  hideCaption = false,
  onRotate,
  submissionId,
  className,
}: SourceImageProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [boxWidth, setBoxWidth] = useState(0);
  const [manual, setManual] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    setBoxWidth(el.clientWidth);
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? el.clientWidth;
      if (width > 0) setBoxWidth(width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const cropRect =
    crop && crop.w > 0 && crop.h > 0 && crop.x >= 0 && crop.y >= 0 ? padCrop(crop) : null;

  /**
   * 识别结果里的 image_rotation 是「要转到正立还需要顺时针转多少度」，实测学生横拍/倒拍的照片
   * 就是靠它一次摆正的（例如竖着存的 720×1600 照片，内容是横躺的，需要顺时针 90°）。
   * 因此这里直接采用，不再按图片宽高猜；判错时老师、学生都能点底部按钮再手动微调。
   */
  const angle = (((((rotation ?? 0) + manual) % 360) + 360) % 360);

  /** 手动纠正方向：转完立刻保存，教师端和学生端以后都按这个角度展示 */
  const rotateBy = (delta: number) => {
    const next = (((angle + delta) % 360) + 360) % 360;
    setManual(next - (rotation ?? 0));
    onRotate?.(next);
    if (submissionId) {
      void apiPatch(`/api/submissions/${submissionId}`, {
        action: 'rotate',
        rotation: next,
      }).catch(() => undefined);
    }
  };
  /** 旋转 90/270 度后显示用的宽高要互换 */
  const swapped = angle % 180 !== 0;

  /** 未旋转图层的像素尺寸：裁剪时只有这块可见 */
  const layerW = natural ? natural.w * (cropRect?.w ?? 1) : 0;
  const layerH = natural ? natural.h * (cropRect?.h ?? 1) : 0;
  const outW = swapped ? layerH : layerW;
  const outH = swapped ? layerW : layerH;
  const limitW = boxWidth > 0 ? boxWidth : FALLBACK_WIDTH;
  /** 自适应到容器与限高之内，保持比例不变形 */
  const scale = outW > 0 && outH > 0 ? Math.min(1, maxHeight / outH, limitW / outW) : 1;

  /** 红框：相对裁剪图层的坐标；与裁剪区重合时不再重复画框 */
  const showRegion = Boolean(region) && !(region && crop && isSameArea(region, crop));
  const regionBox =
    showRegion && region && natural
      ? {
          left: (clamp01(region.x) - (cropRect?.x ?? 0)) * natural.w * scale,
          top: (clamp01(region.y) - (cropRect?.y ?? 0)) * natural.h * scale,
          width: Math.min(clamp01(region.w), cropRect?.w ?? 1) * natural.w * scale,
          height: Math.min(clamp01(region.h), cropRect?.h ?? 1) * natural.h * scale,
        }
      : null;

  const caption =
    hint ??
    (cropRect
      ? showRegion
        ? '只截取了这道题的区域，红框是出错的位置'
        : '只截取了这道题的区域'
      : showRegion
        ? '红框是批改指出的出错位置'
        : '原图按比例缩放');

  return (
    <figure
      className={cn(
        'overflow-hidden rounded-lg border border-border/70 bg-muted/20',
        className,
      )}
    >
      <div
        ref={wrapRef}
        className="flex w-full items-center justify-center"
      >
        {failed ? (
          <span className="py-8 text-[11px] text-muted-foreground">原图加载失败，请刷新后重试</span>
        ) : natural ? (
          <div className="relative" style={{ width: outW * scale, height: outH * scale }}>
            <div
              className="absolute top-1/2 left-1/2 origin-center overflow-hidden rounded-[3px]"
              style={{
                width: layerW * scale,
                height: layerH * scale,
                transform: `translate(-50%, -50%) rotate(${angle}deg)`,
              }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`/api/files/${fileId}`}
                alt={alt}
                draggable={false}
                onClick={onClick}
                className={cn(
                  'absolute block max-w-none [image-orientation:from-image]',
                  onClick && 'cursor-zoom-in',
                )}
                style={{
                  width: natural.w * scale,
                  height: natural.h * scale,
                  left: -(cropRect?.x ?? 0) * natural.w * scale,
                  top: -(cropRect?.y ?? 0) * natural.h * scale,
                }}
              />
              {regionBox && (
                <span
                  className="pointer-events-none absolute rounded-[3px] border-2 border-wrong"
                  style={regionBox}
                />
              )}
            </div>
          </div>
        ) : (
          // 尺寸探测阶段：图片先按原样缩到限高内，onLoad 后立刻换成裁剪 + 正立布局
          <div className="relative py-1">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={`/api/files/${fileId}`}
              alt={alt}
              draggable={false}
              className="block max-h-[120px] w-auto max-w-full object-contain [image-orientation:from-image]"
              onLoad={(event) => {
                const img = event.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setNatural({ w: img.naturalWidth, h: img.naturalHeight });
                }
              }}
              onError={() => setFailed(true)}
            />
          </div>
        )}
      </div>

      {hideCaption ? null : (
        <figcaption className="flex items-center justify-between gap-2 border-t border-border/60 px-2 py-1 font-mono text-[10px] text-muted-foreground">
        <span className="truncate">{caption}</span>
        <span className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => rotateBy(-90)}
            title="向左转 90 度"
            className="rounded border border-border/70 px-1 py-0.5 transition-colors hover:bg-muted hover:text-foreground"
          >
            <RotateCcw className="size-3" strokeWidth={2} />
          </button>
          <button
            type="button"
            onClick={() => rotateBy(90)}
            title="向右转 90 度（转正后会自动记住）"
            className="rounded border border-border/70 px-1 py-0.5 transition-colors hover:bg-muted hover:text-foreground"
          >
            <RotateCw className="size-3" strokeWidth={2} />
          </button>
          <span className="min-w-8 text-right">{angle}°</span>
        </span>
        </figcaption>
      )}
    </figure>
  );
}
