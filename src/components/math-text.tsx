'use client';

import katex from 'katex';
import { useMemo } from 'react';

import { toPlainMath } from '@/lib/plain-math';

const B = String.fromCharCode(92); // 反斜杠，避免源码里多层转义

const ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(input: string): string {
  return input.replace(/[&<>"']/g, (char) => ESCAPE_MAP[char] ?? char);
}

/** KaTeX 数学模式不认的全角/特殊字符：成对替换成半角，圈号与零宽字符直接丢掉 */
const KATEX_SANITIZE: Array<[RegExp, string]> = [
  [/[（]/g, '('],
  [/[）]/g, ')'],
  [/[［]/g, '['],
  [/[］]/g, ']'],
  [/[｛]/g, '{'],
  [/[｝]/g, '}'],
  [/[，、]/g, ','],
  [/[：]/g, ':'],
  [/[；]/g, ';'],
  [/[。]/g, '.'],
  [/[！]/g, '!'],
  [/[？]/g, '?'],
  [/[－]/g, '-'],
  [/[＋]/g, '+'],
  [/[＝]/g, '='],
  [/[＜]/g, '<'],
  [/[＞]/g, '>'],
  [/[＊]/g, '*'],
  [/[／]/g, '/'],
  [/[\u2460-\u24ff]/g, ''],
  [/[\u200b-\u200f\u2028-\u202f\ufeff]/g, ''],
];

function sanitizeForKatex(expr: string): string {
  let out = expr;
  for (const [pattern, replacement] of KATEX_SANITIZE) {
    out = out.replace(pattern, replacement);
  }
  return out.replace(/[ \t]{2,}/g, ' ').trim();
}

/**
 * KaTeX 不支持的宏换成等价写法。
 * 模型描述「行列式变形」时常写 \xlongequal{...}（等号上方标注），KaTeX 没有这个宏，
 * 会让整个式子渲染失败退回纯文本；\stackrel 语义相同且 KaTeX 支持。
 */
function fixUnsupportedCommands(expr: string): string {
  return expr
    .replace(/\\xlongequal\s*\[[^\]]*\]\s*\{([^{}]*)\}/g, (_m, top: string) =>
      top.trim() ? `\\stackrel{${top}}{=}` : '=',
    )
    .replace(/\\xlongequal\s*\{([^{}]*)\}/g, (_m, top: string) =>
      top.trim() ? `\\stackrel{${top}}{=}` : '=',
    )
    .replace(/\\xlongequal/g, '=');
}

/** 单次渲染：成功返回 HTML，KaTeX 报错或抛异常返回 null */
function tryRenderFormula(expr: string, displayMode: boolean): string | null {
  try {
    const html = katex.renderToString(expr, {
      displayMode,
      throwOnError: false,
      strict: false,
      output: 'html',
    });
    if (!html || html.includes('katex-error')) return null;
    return html;
  } catch {
    return null;
  }
}

/** 片段里是否有可以转成上标下标的裸写法（^{..}、_{..}、^2、_1，以及降级后的 ^(...)、_(...)） */
const BARE_SCRIPT_HINT = /\^\{|_\{|\^\(|_\(|\^[A-Za-z0-9]|_[A-Za-z0-9]/;

/** 兜底上下标样式全部内联：不受任何外部 CSS、preflight 覆盖影响，位置一定在右上/右下 */
const SUP_STYLE = 'font-size:0.72em;line-height:0;vertical-align:0.6em;position:relative;top:0';
const SUB_STYLE = 'font-size:0.72em;line-height:0;vertical-align:-0.3em;position:relative;top:0';

/**
 * 把裸写的上下标转成 HTML 的 <sup> / <sub>。
 * KaTeX 渲染不了时（字符不兼容、片段过长等），上标仍然停在右上角，
 * 不会退回成 a^(i+j) 这种与正文平排、看着像没渲染的样子。
 */
function scriptsToHtml(text: string): string {
  if (!BARE_SCRIPT_HINT.test(text)) return escapeHtml(text);
  return escapeHtml(text)
    .replace(
      /\^\{([^{}]*)\}/g,
      (_match: string, body: string) => `<sup style="${SUP_STYLE}">${body}</sup>`,
    )
    .replace(
      /\^\(([^()]*)\)/g,
      (_match: string, body: string) => `<sup style="${SUP_STYLE}">(${body})</sup>`,
    )
    .replace(
      /_\{([^{}]*)\}/g,
      (_match: string, body: string) => `<sub style="${SUB_STYLE}">${body}</sub>`,
    )
    .replace(
      /_\(([^()]*)\)/g,
      (_match: string, body: string) => `<sub style="${SUB_STYLE}">(${body})</sub>`,
    )
    .replace(
      /\^([A-Za-z0-9])/g,
      (_match: string, ch: string) => `<sup style="${SUP_STYLE}">${ch}</sup>`,
    )
    .replace(
      /_([A-Za-z0-9])/g,
      (_match: string, ch: string) => `<sub style="${SUB_STYLE}">${ch}</sub>`,
    );
}

/**
 * 公式渲染失败时的兜底输出。
 * 一律走 <sup>/<sub> 保真上下标，而不是把 a^(i+j) 这种平排写法丢给用户。
 */
function fallbackHtml(expr: string, plainFallback: string): string {
  return scriptsToHtml(expr.includes(B) ? plainFallback : expr);
}

/**
 * 渲染单个公式片段。
 * 先按原样渲染，失败时清洗全角标点、圈号这类 KaTeX 不认的字符再试一次；
 * 两次都失败就回退成带 <sup>/<sub> 的可读写法 —— 页面上绝不出现空白或公式源码。
 */
function renderFormula(expr: string, displayMode: boolean, fallback: string): string {
  const trimmed = fixUnsupportedCommands(expr.trim());
  if (!trimmed) return escapeHtml(fallback);

  const direct = tryRenderFormula(trimmed, displayMode);
  if (direct) return direct;

  const sanitized = sanitizeForKatex(trimmed);
  if (sanitized && sanitized !== trimmed) {
    const retry = tryRenderFormula(sanitized, displayMode);
    if (retry) return retry;
  }

  return fallbackHtml(trimmed, fallback);
}

/** 裸 LaTeX 环境：模型常不写 $ 包裹，直接把 \begin{...}...\end{...} 摘出来渲染 */
const RAW_ENV = /\\begin\{([a-zA-Z*]+)\}[^]*?\\end\{\1\}/g;

/** 纯文本行列式：|1 0 0;5 1 0;0 3 2| */
const PIPE_MATRIX = /[|｜]([^|｜\n]{2,200}?)[|｜]/g;

/** 纯文本矩阵：[1 0 0;5 1 0;0 3 2] */
const BRACKET_MATRIX = /\[([^[\]\n]{2,200}?)\]/g;

/** 裸 LaTeX 片段降级：残留反斜杠命令或上下标写法时（如 \times、(-1)^{1+1}）转成可读写法 */
const LATEX_HINT = /\\|\^\{|_\{/;

function toReadable(segment: string): string {
  return LATEX_HINT.test(segment) ? toPlainMath(segment) : segment;
}

/**
 * 中文、全角标点、圈号（①②）、通用标点（…、—、″）作为边界。
 * 这些字符 KaTeX 一律不认，留在公式片段里会把整段式子拖进降级分支。
 */
const CJK_SPLIT =
  /([\u4e00-\u9fff\u3000-\u303f\uff00-\uffef\u2460-\u24ff\u2000-\u206f]+)/g;

/** 看起来是公式的信号：反斜杠命令、上下标、数学符号 */
const MATH_HINT = /[\\^_]|[×÷±≤≥≠√∑∫∞→≈⇔]/;

/** 数学运算符：和裸下标同时出现时，基本可以判定这是一个式子而不是普通文本 */
const OPERATOR = /[=+\-−×÷*/<>≠≤≥±√]/;

/**
 * 裸写的下标：a11、a12、A21、log2。
 * 模型经常漏写 _，页面上就成了 a11 这种读不通的写法。
 * 前后紧挨字母或数字时（H2O、MP3、2x2、iPhone15）不匹配，避免误伤普通文本。
 */
const BARE_SUBSCRIPT = /(?<![A-Za-z0-9])([A-Za-z])(\d{1,4})(?![A-Za-z0-9])/g;

/**
 * 片段整体就是下标写法：a11、a12、A21、M11（可多个，逗号分隔）。
 * 大写字母在余子式、矩阵元素里同样常见（M11、A21），因此允许大写；
 * A4、B5、B12 这类纸张/维生素编号单独列进排除集，避免把日常文本转成下标。
 */
const PURE_SUBSCRIPT = /^[A-Za-z]\d{2,4}(\s*[,，、]\s*[A-Za-z]\d{2,4})*$/;

/** 形状像下标、但在日常语境里是普通编号的 token */
const NON_MATH_UPPER = new Set(['A4', 'A3', 'A5', 'A6', 'B1', 'B2', 'B5', 'B6', 'B12', 'C1', 'D1', 'E1']);

/** 片段里是否含有裸下标 token */
const HAS_SUBSCRIPT = /(?<![A-Za-z0-9])[A-Za-z]\d{1,4}(?![A-Za-z0-9])/;

/** 对数底写法：log2、log10、lg2 —— 数学里读作 log₂，同样要补下标 */
const LOG_SUBSCRIPT = /(?<![A-Za-z0-9])(log|lg|ln)(\d{1,2})(?![A-Za-z0-9])/gi;
const LOG_SUBSCRIPT_HINT = /(?<![A-Za-z0-9])(log|lg|ln)\d{1,2}(?![A-Za-z0-9])/i;

/** 把裸下标补成 LaTeX 写法：a11 → a_{11}、log2 → log_{2} */
function normalizeBareSubscripts(expr: string): string {
  return expr
    .replace(LOG_SUBSCRIPT, (_match, name: string, digits: string) => `${name}_{${digits}}`)
    .replace(BARE_SUBSCRIPT, (_match, letter: string, digits: string) => `${letter}_{${digits}}`);
}

/** 片段是否值得按公式渲染：已有公式信号、整体是下标写法，或「下标 + 运算符」的式子 */
function looksLikeMath(core: string): boolean {
  if (MATH_HINT.test(core)) return true;
  if (PURE_SUBSCRIPT.test(core)) {
    const tokens = core.split(/[\s,，、]+/).filter((token) => token.length > 0);
    return tokens.every((token) => !NON_MATH_UPPER.has(token.toUpperCase()));
  }
  if (LOG_SUBSCRIPT_HINT.test(core)) return true;
  return HAS_SUBSCRIPT.test(core) && OPERATOR.test(core);
}

/** 单元格允许出现的字符，避免把普通句子误当成矩阵 */
const CELL_PATTERN = /^[0-9A-Za-z.+\-−=*/(),]+$/;

/**
 * 把纯文本矩阵（模型有时把行列式写成 |1 0 0;5 1 0;0 3 2|）还原成 LaTeX 矩阵。
 * 只有「至少两行、每行至少两列、行列对齐、元素是简单数字/符号」时才认，避免误伤普通文本。
 */
function textMatrixToLatex(inner: string, env: 'vmatrix' | 'bmatrix'): string | null {
  const rows = inner
    .split(/[;；]/)
    .map((row) => row.trim())
    .filter((row) => row.length > 0);
  if (rows.length < 2) return null;
  const cells = rows.map((row) => row.split(/\s+/).filter((cell) => cell.length > 0));
  const width = cells[0].length;
  if (width < 2) return null;
  if (cells.some((row) => row.length !== width)) return null;
  if (cells.some((row) => row.some((cell) => !CELL_PATTERN.test(cell)))) return null;

  const body = cells
    .map((row) => row.map((cell) => normalizeBareSubscripts(cell)).join(' & '))
    .join(` ${B}${B} `);
  return `${B}begin{${env}} ${body} ${B}end{${env}}`;
}

/**
 * 普通文本片段：
 * 中文原样输出；夹在中间、没写 $ 的数学片段（如 (-1)^{i+j}、2×2×4×45=-176）单独渲染成公式，
 * 渲染失败才降级成可读文本。历史批改记录无需重跑也能完整显示。
 */
function renderInlineSegment(text: string): string {
  if (!text) return '';
  return text
    .split(CJK_SPLIT)
    .map((piece) => {
      if (!piece) return '';
      if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(piece)) {
        // 漏出来的 $ 是公式定界符，数学正文里没有实义，直接去掉不留痕迹
        return escapeHtml(piece.replace(/\$/g, '')).replace(/\n/g, '<br />');
      }
      const core = piece.trim();
      if (!core) return piece.replace(/\n/g, '<br />');
      if (!looksLikeMath(core) || core.length > 160) {
        // 不做公式渲染的片段：裸写的上下标仍然用 <sup>/<sub> 摆正位置。
        // toReadable 只会把带反斜杠命令的内容降级成可读文本，其余原样返回。
        return scriptsToHtml(toReadable(piece.replace(/\$/g, ''))).replace(/\n/g, '<br />');
      }
      const leading = piece
        .slice(0, piece.length - piece.trimStart().length)
        .replace(/\n/g, '<br />');
      const trailing = piece.slice(piece.trimEnd().length).replace(/\n/g, '<br />');
      const expr = normalizeBareSubscripts(core);
      return `${leading}${renderFormula(expr, false, toPlainMath(expr))}${trailing}`;
    })
    .join('');
}

/** 依次尝试的匹配器：LaTeX 环境 → 纯文本行列式 → 纯文本矩阵 */
const MATCHERS: Array<{ re: RegExp; render: (match: RegExpExecArray) => string | null }> = [
  {
    re: RAW_ENV,
    render: (match) => renderFormula(match[0], false, toPlainMath(match[0])),
  },
  {
    re: PIPE_MATRIX,
    render: (match) => {
      const latex = textMatrixToLatex(match[1], 'vmatrix');
      return latex ? renderFormula(latex, false, toPlainMath(latex)) : null;
    },
  },
  {
    re: BRACKET_MATRIX,
    render: (match) => {
      const latex = textMatrixToLatex(match[1], 'bmatrix');
      return latex ? renderFormula(latex, false, toPlainMath(latex)) : null;
    },
  },
];

/** 普通文本：把公式环境与纯文本矩阵单独渲染，其余部分按行内公式/纯文本处理 */
function renderPlainSegment(segment: string): string {
  let out = '';
  let rest = segment;

  for (;;) {
    let best: { index: number; length: number; html: string } | null = null;
    for (const matcher of MATCHERS) {
      matcher.re.lastIndex = 0;
      const match = matcher.re.exec(rest);
      if (!match) continue;
      const html = matcher.render(match);
      if (html === null) continue;
      if (!best || match.index < best.index) {
        best = { index: match.index, length: match[0].length, html };
      }
    }
    if (!best) break;
    out += renderInlineSegment(rest.slice(0, best.index));
    out += best.html;
    rest = rest.slice(best.index + best.length);
  }

  return out + renderInlineSegment(rest);
}

/**
 * 落单的 $（模型只写了一个）会让 split 错位，把大段中文吞进公式里：
 * KaTeX 渲染失败后整段降级成纯文本，上标就变成了 a^(i+j) 这种样子。
 * 先数一遍，成对才按公式切；奇数就把 $ 全部剥掉，交给裸片段识别兜住里面的式子。
 */
function stripLoneDollars(text: string): string {
  if (!text.includes('$')) return text;
  const count = text.split('$').length - 1;
  return count % 2 === 0 ? text : text.split('$').join('');
}

/** 公式内容里出现中文，说明这个 $ 是错位的，按普通文本渲染更安全 */
const HAS_CJK = /[\u4e00-\u9fff]/;

/**
 * 把文本中的 $...$ / $$...$$ 渲染成公式；裸写的矩阵、行列式环境、纯文本矩阵、行内数学片段也一并渲染。
 * 渲染不下时降级成可读纯文本，绝不把公式源码直接抛给用户。
 */
export function renderRichMath(input: string): string {
  const source = stripLoneDollars(input ?? '');
  // 公式体里可能带真实换行（Word 转出来的 $\begin{pmatrix}\n2 & 6 ...），
  // 因此不能用 [^$\n]，否则整段 $...$ 匹配不上，矩阵被单独渲染、两端的 $ 会漏成文本。
  const segments = source.split(/(\$\$[\s\S]+?\$\$|\$[^$]+?\$)/g);

  return segments
    .map((segment) => {
      if (segment.startsWith('$$') && segment.endsWith('$$') && segment.length > 4) {
        const rawBody = segment.slice(2, -2);
        if (HAS_CJK.test(rawBody)) return renderPlainSegment(rawBody);
        const body = normalizeBareSubscripts(rawBody);
        return renderFormula(body, true, toPlainMath(body));
      }
      if (segment.startsWith('$') && segment.endsWith('$') && segment.length > 2) {
        const rawBody = segment.slice(1, -1);
        if (HAS_CJK.test(rawBody)) return renderPlainSegment(rawBody);
        const body = normalizeBareSubscripts(rawBody);
        return renderFormula(body, false, toPlainMath(body));
      }
      return renderPlainSegment(segment);
    })
    .join('');
}

interface MathTextProps {
  text: string;
  className?: string;
}

export function MathText({ text, className }: MathTextProps) {
  const html = useMemo(() => renderRichMath(text), [text]);
  return (
    <span
      className={className ? `math-script ${className}` : 'math-script'}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
