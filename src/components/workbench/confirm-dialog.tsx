'use client';

import { Loader2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

/** 确认弹窗的语气：普通确认 / 破坏性操作（结课、删除等） */
export type ConfirmTone = 'primary' | 'danger';

/** 一次确认请求的内容 */
export interface ConfirmRequest {
  title: string;
  /** 一句话说明这次操作的后果 */
  description?: string;
  /** 逐条列出的影响，逐行更好读，避免一大段文字糊在一起 */
  details?: string[];
  confirmText?: string;
  cancelText?: string;
  tone?: ConfirmTone;
  /** 顶部圆形图标 */
  icon?: React.ReactNode;
  /** 图标下方的补充说明，例如「此操作不可撤销」 */
  hint?: string;
}

const TONE_STYLE: Record<ConfirmTone, { chip: string; confirm: 'default' | 'destructive' }> = {
  primary: { chip: 'bg-primary/10 text-primary', confirm: 'default' },
  danger: { chip: 'bg-destructive/10 text-destructive', confirm: 'destructive' },
};

/**
 * 应用内确认弹窗：替代 `window.confirm`。
 *
 * 浏览器原生确认框会把当前域名（沙箱预览地址）一起弹在标题栏上，既难看又不专业；
 * 这里用统一的设计语言渲染：圆形图标 + 标题 + 影响清单 + 两个按钮，
 * 破坏性操作（结课、删除）走 destructive 语气，确认过程带 loading，避免重复点击。
 */
export function ConfirmDialog({
  request,
  busy = false,
  onCancel,
  onConfirm,
}: {
  request: ConfirmRequest | null;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const tone = request?.tone ?? 'primary';
  const style = TONE_STYLE[tone];

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="gap-0 overflow-hidden rounded-2xl border-border/70 p-0 sm:max-w-105"
        onInteractOutside={(event) => {
          if (busy) event.preventDefault();
        }}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <DialogHeader className="gap-0 border-b border-border/60 bg-muted/20 px-5 py-4">
          <div className="flex items-start gap-3">
            {request?.icon ? (
              <span
                aria-hidden
                className={`grid size-9 shrink-0 place-items-center rounded-full ${style.chip} [&_svg]:size-4`}
              >
                {request.icon}
              </span>
            ) : null}
            <div className="min-w-0 space-y-1">
              <DialogTitle className="text-[15px] leading-6 font-semibold text-foreground">
                {request?.title ?? ''}
              </DialogTitle>
              {request?.description ? (
                <DialogDescription className="text-[11px] leading-5 text-muted-foreground">
                  {request.description}
                </DialogDescription>
              ) : null}
            </div>
          </div>
        </DialogHeader>

        <div className="space-y-3 px-5 py-4">
          {request?.details && request.details.length > 0 ? (
            <ul className="space-y-1.5 rounded-xl border border-border/60 bg-card/60 px-3 py-2.5">
              {request.details.map((item) => (
                <li
                  key={item}
                  className="flex items-start gap-2 text-[11px] leading-5 text-muted-foreground"
                >
                  <span aria-hidden className="mt-2 size-1 shrink-0 rounded-full bg-border" />
                  <span className="min-w-0 flex-1">{item}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {request?.hint ? (
            <p className="text-[11px] leading-5 text-muted-foreground/90">{request.hint}</p>
          ) : null}
        </div>

        <DialogFooter className="gap-2 border-t border-border/60 bg-muted/20 px-5 py-3 sm:justify-end">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="rounded-full"
            disabled={busy}
            onClick={onCancel}
          >
            {request?.cancelText ?? '取消'}
          </Button>
          <Button
            type="button"
            variant={style.confirm}
            size="sm"
            className="rounded-full"
            disabled={busy}
            onClick={onConfirm}
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : null}
            {request?.confirmText ?? '确定'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
