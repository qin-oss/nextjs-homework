'use client';

import { MathText, renderRichMath } from '@/components/math-text';

/**
 * 公式渲染实测页（临时验证用）：
 * 逐条列出常见写法，展示真实渲染结果，并标出该片段实际走了哪条渲染路径。
 * 浏览器打开 /math-test 即可直接看到视觉效果。
 */
const CASES: Array<{ label: string; text: string }> = [
  { label: '截图原句（半角减号）', text: '会用代数余子式符号(-1)^{(i + j)}，' },
  { label: '截图原句（Unicode 减号 −）', text: '会用代数余子式符号(−1)^{(i + j)}，' },
  { label: '截图原句（单字母下标）', text: '会用代数余子式符号(-1)^{(i+j)}，' },
  { label: '$ 包裹写法', text: '会用代数余子式符号$(-1)^{(i+j)}$，' },
  { label: '前后带空格', text: '符号 (-1)^{(i + j)} 展开正确' },
  { label: '裸下标 a11 / M11', text: 'a11=2 的余子式 M11 算错' },
  { label: '大写下标（M11、A21）与排除项（B12）', text: '余子式 M11、A21 展开正确，B12 保持原样' },
  { label: '对数底 log2', text: 'log2(8)=3' },
  { label: '包含命令 frac', text: '原式 \\frac{a}{b} 与 (-1)^{i+j}' },
  { label: '包含矩阵环境', text: '行列式 \\begin{vmatrix}1&0\\\\5&1\\end{vmatrix} 为 1' },
  { label: '误伤检查', text: 'H2O、MP3、2x2、iPhone15 不应变形' },
  {
    label: '超长片段（>160 字符，会降级）',
    text: Array.from({ length: 24 }, () => '(-1)^{i+j}').join('+'),
  },
];

/** 判断这段文本实际走的渲染路径 */
function classify(html: string): string {
  if (html.includes('class="katex"')) return 'KaTeX 正式排版';
  if (html.includes('<sup') || html.includes('<sub')) return 'sup/sub 兜底';
  return '纯文本';
}

export default function MathTestPage() {
  return (
    <main className="mx-auto max-w-3xl space-y-6 p-8">
      <header className="space-y-1">
        <h1 className="text-lg font-semibold">公式渲染实测</h1>
        <p className="text-sm text-muted-foreground">
          下面每条的正文是真实渲染结果，右侧标注该片段实际走的渲染路径。
        </p>
      </header>

      <ul className="space-y-4">
        {CASES.map((item) => {
          const html = renderRichMath(item.text);
          const route = classify(html);
          return (
            <li key={item.label} className="card-soft space-y-2 p-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium">{item.label}</span>
                <span className="tone-surface rounded-full border px-2 py-0.5 text-xs">{route}</span>
              </div>
              <div className="rounded-lg bg-muted/60 px-3 py-2 text-xs break-all">
                <code>{item.text}</code>
              </div>
              <div className="px-1 text-base leading-relaxed">
                <MathText text={item.text} />
              </div>
            </li>
          );
        })}
      </ul>
    </main>
  );
}
