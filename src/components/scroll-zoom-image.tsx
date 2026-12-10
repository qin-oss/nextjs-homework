'use client';

import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, SyntheticEvent } from 'react';

import { apiPatch } from '@/lib/api-client';
import { cn } from '@/lib/utils';

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
/** 尺寸未知时的占位宽度 */
const FALLBACK_WIDTH = 520;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

interface ScrollZoomImageProps {
  fileId: string;
  /** 已保存的顺时针旋转角度（人工纠正过的），学生上传什么样默认就显示什么样 */
  rotation?: number | null;
  alt: string;
  /** 展示区高度（像素） */
  height?: number;
  /** 底部说明文案 */
  hint?: string;
  className?: string;
  /** 转正后保存到该提交，教师端、学生端共用同一个角度 */
  submissionId?: string | null;
  onRotated?: (angle: number) => void;
}

/**
 * 学生原图：一开始就按原图完整显示，不放上去自己动、也不用点开。
 * 想看清细节就把鼠标停在图片上滚轮放大 / 缩小（1×~4×），放大后按住可以拖动，
 * 双击回到 1×（适应展示区）。图片按原图像素渲染，放大后仍是原图清晰度。
 * 右上角提供左转 / 右转按钮：学生拍歪、拍倒时手动转正一次，角度会存下来两端共用。
 */
export function ScrollZoomImage({
  fileId,
  rotation = 0,
  alt,
  height = 240,
  hint,
  className,
  submissionId,
  onRotated,
}: ScrollZoomImageProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startY: number; ox: number; oy: number } | null>(null);
  /** 当前按在图片上的手指/指针：双指用两点距离换算缩放，单指用于放大后拖动 */
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  /** 捏合开始时的距离与当时的缩放倍数，避免每帧累积误差 */
  const pinchRef = useRef<{ distance: number; zoom: number } | null>(null);
  const zoomRef = useRef(MIN_ZOOM);
  const [box, setBox] = useState({ width: 0, height: 0 });
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [zoom, setZoom] = useState(MIN_ZOOM);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [failed, setFailed] = useState(false);
  /** 本地手动旋转增量：点一次按钮立刻生效，并把最终角度存到后端 */
  const [manual, setManual] = useState(0);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => setBox({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    zoomRef.current = MIN_ZOOM;
    setNatural(null);
    setFailed(false);
    setZoom(MIN_ZOOM);
    setOffset({ x: 0, y: 0 });
  }, [fileId]);

  const applyZoom = (next: number) => {
    const value = clamp(next, MIN_ZOOM, MAX_ZOOM);
    zoomRef.current = value;
    setZoom(value);
    if (value <= MIN_ZOOM) setOffset({ x: 0, y: 0 });
  };

  /** 鼠标停在图片上直接滚轮放大 / 缩小 */
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      applyZoom(zoomRef.current * Math.exp(-event.deltaY * 0.0016));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  /** 已保存的角度 + 本次手动微调；没有人工纠正过就 0°，学生上传什么样就显示什么样 */
  const angle = (((((rotation ?? 0) + manual) % 360) + 360) % 360);

  /** 手动转正：转完立刻保存，教师端和学生端以后都按这个角度展示 */
  const rotateBy = (delta: number) => {
    const next = (((angle + delta) % 360) + 360) % 360;
    setManual(next - (rotation ?? 0));
    applyZoom(MIN_ZOOM);
    setOffset({ x: 0, y: 0 });
    onRotated?.(next);
    if (submissionId) {
      void apiPatch(`/api/submissions/${submissionId}`, {
        action: 'rotate',
        rotation: next,
      }).catch(() => undefined);
    }
  };

  const swapped = angle % 180 !== 0;
  /** 正立后的原图像素尺寸 */
  const shownW = natural ? (swapped ? natural.height : natural.width) : 0;
  const shownH = natural ? (swapped ? natural.width : natural.height) : 0;
  const limitW = box.width > 0 ? box.width : FALLBACK_WIDTH;
  const limitH = box.height > 0 ? box.height : height;
  /** 适应展示区的初始比例（1×） */
  const fit = shownW > 0 && shownH > 0 ? Math.min(1, limitW / shownW, limitH / shownH) : 1;
  const renderScale = fit * zoom;
  const zoomed = zoom > MIN_ZOOM;
  /** 放大后可拖动的最大范围：图始终铺满展示区，不会拖出空白 */
  const maxOffsetX = Math.max(0, (shownW * renderScale - limitW) / 2);
  const maxOffsetY = Math.max(0, (shownH * renderScale - limitH) / 2);
  const clampOffset = (value: { x: number; y: number }) => ({
    x: clamp(value.x, -maxOffsetX, maxOffsetX),
    y: clamp(value.y, -maxOffsetY, maxOffsetY),
  });
  const shownOffset = clampOffset(offset);

  const handleLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    const img = event.currentTarget;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNatural({ width: img.naturalWidth, height: img.naturalHeight });
    }
  };

  /** 两指之间的距离：手机靠捏合手势缩放，不用滚动条 */
  const pinchDistance = () => {
    const points = [...pointersRef.current.values()];
    if (points.length < 2) return 0;
    return Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    /* 两根手指：开始双指缩放，同时放弃拖动 */
    if (pointersRef.current.size === 2) {
      dragRef.current = null;
      setDragging(false);
      pinchRef.current = { distance: pinchDistance(), zoom: zoomRef.current };
      return;
    }
    if (pointersRef.current.size > 2) return;

    /* 单指且还没放大时不拦截：手机上要能正常上下滑动页面 */
    if (zoomRef.current <= MIN_ZOOM) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      ox: shownOffset.x,
      oy: shownOffset.y,
    };
    setDragging(true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pointersRef.current.has(event.pointerId)) {
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }

    const pinch = pinchRef.current;
    if (pinch) {
      const distance = pinchDistance();
      if (distance > 0 && pinch.distance > 0) {
        applyZoom(pinch.zoom * (distance / pinch.distance));
      }
      return;
    }

    const drag = dragRef.current;
    if (!drag) return;
    setOffset(
      clampOffset({
        x: drag.ox + (event.clientX - drag.startX),
        y: drag.oy + (event.clientY - drag.startY),
      }),
    );
  };

  const endPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(event.pointerId);
    if (pointersRef.current.size < 2) pinchRef.current = null;
    dragRef.current = null;
    setDragging(false);
  };

  return (
    <div className={cn('flex flex-col gap-1', className)}>
      <div
        ref={boxRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onPointerLeave={endPointer}
        onDoubleClick={() => {
          applyZoom(MIN_ZOOM);
          setOffset({ x: 0, y: 0 });
        }}
        className={cn(
          'relative flex items-center justify-center overflow-hidden rounded-lg border border-border/70 bg-muted/20',
          zoomed ? (dragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-zoom-in',
        )}
        /* 未放大时保留纵向滚动：手机上单指上下滑依然滑动页面，不会卡在图片上；放大后交给拖动与捏合 */
        style={{ height, touchAction: zoomed ? 'none' : 'pan-y' }}
      >
        {failed ? (
          <span className="font-mono text-[11px] text-muted-foreground">原图加载失败</span>
        ) : natural ? (
          // 按原图像素渲染，缩放交给 transform，放大后不糊
          <div
            className="transition-transform duration-100 ease-out"
            style={{
              transform: `translate(${shownOffset.x}px, ${shownOffset.y}px) scale(${renderScale})`,
              transformOrigin: 'center center',
            }}
          >
            <div className="relative" style={{ width: shownW, height: shownH }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`/api/files/${fileId}`}
                alt={alt}
                draggable={false}
                onLoad={handleLoad}
                onError={() => setFailed(true)}
                className="absolute block max-w-none select-none"
                style={{
                  width: natural.width,
                  height: natural.height,
                  left: (shownW - natural.width) / 2,
                  top: (shownH - natural.height) / 2,
                  transform: `rotate(${angle}deg)`,
                  transformOrigin: 'center center',
                }}
              />
            </div>
          </div>
        ) : (
          // 尺寸探测阶段先按展示区缩略显示
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={`/api/files/${fileId}`}
            alt={alt}
            draggable={false}
            onLoad={handleLoad}
            onError={() => setFailed(true)}
            className="block max-h-full w-auto max-w-full object-contain"
          />
        )}

        <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
          <span className="pointer-events-none rounded bg-background/85 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            {zoomed ? `${zoom.toFixed(1)}× · 按住拖动` : '双指 / 滚轮放大'}
          </span>
          {/* 学生拍歪、拍倒时不用重传，直接在这里转正，角度会被记住 */}
          <div className="flex items-center overflow-hidden rounded border border-border/70 bg-background/90">
            <button
              type="button"
              title="向左旋转 90°"
              aria-label="向左旋转 90°"
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                rotateBy(-90);
              }}
              className="px-1.5 py-0.5 text-[12px] leading-none text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              ↺
            </button>
            <span className="h-3 w-px bg-border/80" aria-hidden="true" />
            <button
              type="button"
              title="向右旋转 90°"
              aria-label="向右旋转 90°"
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                rotateBy(90);
              }}
              className="px-1.5 py-0.5 text-[12px] leading-none text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              ↻
            </button>
          </div>
        </div>
      </div>
      {hint ? <p className="font-mono text-[10px] text-muted-foreground">{hint}</p> : null}
    </div>
  );
}
