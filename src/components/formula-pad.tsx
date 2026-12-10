'use client';

import { useMemo, useRef, useState } from 'react';
import katex from 'katex';
import { Sigma } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

/** 片段里的光标占位符：插入后老师直接接着敲参数，不用再找位置 */
export const FORMULA_CARET = '#';

/** 面板里的小预览：`#` 用方框占位，渲染失败就退回原始文本 */
export function previewFormula(latex: string): string {
  try {
    return katex.renderToString(latex.split(FORMULA_CARET).join('\\square'), {
      throwOnError: false,
      strict: false,
      output: 'html',
    });
  } catch {
    return latex;
  }
}

interface FormulaGroup {
  key: string;
  name: string;
  items: string[];
}

/** 常用公式片段，`#` 是插入后的光标位置 */
const GROUPS: FormulaGroup[] = [
  {
    key: 'structure',
    name: '结构',
    items: [
      String.raw`\frac{#}{}`,
      String.raw`\sqrt{#}`,
      String.raw`\sqrt[#]{}`,
      String.raw`x^{#}`,
      String.raw`x_{#}`,
      String.raw`\left( # \right)`,
      String.raw`\left[ # \right]`,
      String.raw`\left| # \right|`,
      String.raw`\left\{ # \right\}`,
      String.raw`\begin{pmatrix} # & \\ & \end{pmatrix}`,
      String.raw`\begin{vmatrix} # & \\ & \end{vmatrix}`,
      String.raw`\begin{cases} # \\ \end{cases}`,
      String.raw`\vec{#}`,
      String.raw`\overline{#}`,
      String.raw`\underbrace{#}_{}`,
      String.raw`\frac{d#}{dx}`,
    ],
  },
  {
    key: 'calculus',
    name: '微积分',
    items: [
      String.raw`\int_{#}^{}`,
      String.raw`\int_{#}^{} f(x)\,\mathrm{d}x`,
      String.raw`\iint_{#}^{}`,
      String.raw`\oint_{#}^{}`,
      String.raw`\sum_{#}^{}`,
      String.raw`\prod_{#}^{}`,
      String.raw`\lim_{# \to }`,
      String.raw`\lim_{# \to 0}`,
      String.raw`\frac{\partial #}{\partial x}`,
      String.raw`\frac{\partial^{2} #}{\partial x^{2}}`,
      String.raw`\nabla #`,
      String.raw`\Delta #`,
      String.raw`\left. # \right|_{}`,
      String.raw`# \to 0`,
      String.raw`# \to \infty`,
      String.raw`\mathrm{d}x`,
    ],
  },
  {
    key: 'linear',
    name: '线代',
    items: [
      String.raw`\det #`,
      String.raw`A^{#}`,
      String.raw`A^{-1}`,
      String.raw`A^{T}`,
      String.raw`I_{#}`,
      String.raw`\lambda #`,
      String.raw`\mathrm{rank}(#)`,
      String.raw`\mathrm{tr}(#)`,
      String.raw`|A|^{#}`,
      String.raw`\dim #`,
      String.raw`\begin{pmatrix} # \end{pmatrix}`,
      String.raw`\begin{pmatrix} # & \\ & \end{pmatrix}`,
      String.raw`\begin{vmatrix} # \end{vmatrix}`,
      String.raw`\vec{#}`,
    ],
  },
  {
    key: 'greek',
    name: '希腊字母',
    items: [
      String.raw`\alpha`,
      String.raw`\beta`,
      String.raw`\gamma`,
      String.raw`\delta`,
      String.raw`\epsilon`,
      String.raw`\varepsilon`,
      String.raw`\theta`,
      String.raw`\lambda`,
      String.raw`\mu`,
      String.raw`\pi`,
      String.raw`\rho`,
      String.raw`\sigma`,
      String.raw`\tau`,
      String.raw`\varphi`,
      String.raw`\omega`,
      String.raw`\Gamma`,
      String.raw`\Delta`,
      String.raw`\Theta`,
      String.raw`\Lambda`,
      String.raw`\Pi`,
      String.raw`\Sigma`,
      String.raw`\Phi`,
      String.raw`\Omega`,
    ],
  },
  {
    key: 'symbol',
    name: '符号',
    items: [
      String.raw`\pm`,
      String.raw`\times`,
      String.raw`\div`,
      String.raw`\cdot`,
      String.raw`\approx`,
      String.raw`\neq`,
      String.raw`\leq`,
      String.raw`\geq`,
      String.raw`\equiv`,
      String.raw`\sim`,
      String.raw`\infty`,
      String.raw`\partial`,
      String.raw`\angle`,
      String.raw`\triangle`,
      String.raw`#^{\circ}`,
      String.raw`\%`,
      String.raw`\perp`,
      String.raw`\parallel`,
      String.raw`\cdots`,
      String.raw`\ldots`,
      String.raw`\prime`,
      String.raw`\square`,
    ],
  },
  {
    key: 'logic',
    name: '关系',
    items: [
      String.raw`\in`,
      String.raw`\notin`,
      String.raw`\subset`,
      String.raw`\subseteq`,
      String.raw`\cup`,
      String.raw`\cap`,
      String.raw`\varnothing`,
      String.raw`\forall`,
      String.raw`\exists`,
      String.raw`\Rightarrow`,
      String.raw`\Leftrightarrow`,
      String.raw`\rightarrow`,
      String.raw`\mapsto`,
      String.raw`\because`,
      String.raw`\therefore`,
      String.raw`\leq # \leq`,
      String.raw`\{ # \}`,
      String.raw`\binom{#}{}`,
    ],
  },
];

interface FormulaEditorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 点「确定插入」后把 LaTeX（不带 `$`）交给调用方插到光标处 */
  onConfirm: (latex: string) => void;
}

/**
 * 公式编辑器：按学习通的用法做成弹窗——分类页签 + 符号网格 + 编辑区实时预览，
 * 先在弹窗里把公式拼好、看准了，再点「确定插入」写回输入框。
 */
export function FormulaEditor({ open, onOpenChange, onConfirm }: FormulaEditorProps) {
  const [groupKey, setGroupKey] = useState(GROUPS[0].key);
  const [value, setValue] = useState('');
  const areaRef = useRef<HTMLTextAreaElement | null>(null);
  const caretRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });

  const group = GROUPS.find((item) => item.key === groupKey) ?? GROUPS[0];
  const previewHtml = useMemo(() => (value.trim() ? previewFormula(value.trim()) : ''), [value]);

  /** 关闭时清空，下次打开是干净的一张纸 */
  const close = (next: boolean) => {
    if (!next) setValue('');
    onOpenChange(next);
  };

  /** 符号插到编辑区光标处，`#` 处落光标 */
  const insertSnippet = (snippet: string) => {
    const current = value;
    const start = Math.min(caretRef.current.start, current.length);
    const end = Math.min(caretRef.current.end, current.length);
    const caretIndex = snippet.indexOf(FORMULA_CARET);
    const body = caretIndex >= 0 ? snippet.replace(FORMULA_CARET, '') : snippet;
    const inner = caretIndex >= 0 ? caretIndex : body.length;
    const next = `${current.slice(0, start)}${body}${current.slice(end)}`;
    const pos = start + inner;
    setValue(next);
    caretRef.current = { start: pos, end: pos };
    window.requestAnimationFrame(() => {
      const area = areaRef.current;
      if (!area) return;
      area.focus();
      area.setSelectionRange(pos, pos);
    });
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-sm:h-auto max-sm:max-h-[88dvh] sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Sigma className="size-4 text-primary" strokeWidth={2} />
            公式编辑器
          </DialogTitle>
          <DialogDescription className="text-[11.5px] leading-5">
            点分类切换符号，点符号插到编辑框；方框是待填参数位，确定后写入光标处
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <div className="flex items-center gap-1 overflow-x-auto rounded-lg bg-muted/60 p-1">
            {GROUPS.map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => setGroupKey(item.key)}
                className={cn(
                  'shrink-0 rounded-md px-2.5 py-1 text-[11.5px] leading-4 transition-colors',
                  groupKey === item.key
                    ? 'bg-primary font-medium text-primary-foreground shadow-xs'
                    : 'text-muted-foreground hover:bg-card hover:text-foreground',
                )}
              >
                {item.name}
              </button>
            ))}
          </div>

          <div className="grid max-h-[176px] grid-cols-5 gap-1 overflow-y-auto rounded-lg border border-border/70 bg-muted/20 p-1.5 sm:grid-cols-7">
            {group.items.map((latex) => (
              <button
                key={latex}
                type="button"
                title={latex}
                onClick={() => insertSnippet(latex)}
                className="flex h-9 items-center justify-center overflow-hidden rounded-md border border-border/60 bg-card px-1 text-[12.5px] text-foreground transition-colors hover:border-primary/60 hover:bg-primary/5 active:bg-primary/10"
              >
                <span
                  className="pointer-events-none"
                  // KaTeX 输出是它自己生成的转义后 HTML，不含用户标签
                  dangerouslySetInnerHTML={{ __html: previewFormula(latex) }}
                />
              </button>
            ))}
          </div>

          <div className="overflow-hidden rounded-lg border border-border/70">
            <Textarea
              ref={areaRef}
              value={value}
              onChange={(event) => {
                setValue(event.target.value);
                caretRef.current = {
                  start: event.target.selectionStart,
                  end: event.target.selectionEnd,
                };
              }}
              onSelect={(event) => {
                const area = event.currentTarget;
                caretRef.current = {
                  start: area.selectionStart,
                  end: area.selectionEnd,
                };
              }}
              placeholder="在这里输入或点上面符号，例如 \frac{1}{2} 与 x^{2}"
              rows={3}
              maxLength={2000}
              className="min-h-16 resize-none rounded-none border-0 font-mono text-[13px] leading-6 shadow-none focus-visible:ring-0"
            />
            <div className="flex min-h-14 items-center overflow-x-auto border-t border-border/70 bg-muted/25 px-3 py-2 text-[15px] text-foreground">
              {value.trim() ? (
                <span dangerouslySetInnerHTML={{ __html: previewHtml }} />
              ) : (
                <span className="text-[11px] leading-5 text-muted-foreground">
                  预览区：拼好的公式会在这里按排版显示
                </span>
              )}
            </div>
          </div>
        </div>

        <DialogFooter className="gap-2">
          <Button
            type="button"
            variant="ghost"
            className="mr-auto"
            disabled={!value}
            onClick={() => {
              setValue('');
              caretRef.current = { start: 0, end: 0 };
              areaRef.current?.focus();
            }}
          >
            清空
          </Button>
          <Button type="button" variant="outline" onClick={() => close(false)}>
            取消
          </Button>
          <Button
            type="button"
            disabled={!value.trim()}
            onClick={() => {
              onConfirm(value.trim());
              close(false);
            }}
          >
            确定插入
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
