/**
 * 把批改分析、评语这类自然语言里的 LaTeX 写法转成可读纯文本。
 *
 * 背景：模型输出的分析里会夹带原始公式源码（矩阵环境、frac、times 等命令），
 * 一旦渲染失败就会整段暴露在页面上；分析文案只需要人能读懂，这里统一降级成纯文本。
 *
 * 说明：本文件用 B 常量表示反斜杠，避免源码里出现多层转义导致规则失效。
 */

const B = String.fromCharCode(92);

/** 需要整体剥掉的排版控制命令 */
const LAYOUT_COMMANDS = new RegExp(
  `${B}${B}(bigg|Bigg|big|Big|left|right|displaystyle|textstyle|limits|nolimits)(?![a-zA-Z])`,
  'g',
);

/** 需要整体替换成空格的空白命令 */
const SPACING_COMMANDS = new RegExp(`${B}${B}(qquad|quad|enspace|thinspace)(?![a-zA-Z])`, 'g');

/** 常见符号：数组顺序敏感，长命令必须排在短命令前面 */
const SYMBOLS: Array<[string, string]> = [
  ['times', '×'],
  ['cdot', '·'],
  ['div', '÷'],
  ['pm', '±'],
  ['mp', '∓'],
  ['leq', '≤'],
  ['le', '≤'],
  ['geq', '≥'],
  ['ge', '≥'],
  ['neq', '≠'],
  ['ne', '≠'],
  ['approx', '≈'],
  ['equiv', '≡'],
  ['infty', '∞'],
  ['rightarrow', '→'],
  ['to', '→'],
  ['Rightarrow', '⇒'],
  ['Leftrightarrow', '⇔'],
  ['sum', '∑'],
  ['prod', '∏'],
  ['int', '∫'],
  ['partial', '∂'],
  ['angle', '∠'],
  ['triangle', '△'],
  ['perp', '⊥'],
  ['parallel', '∥'],
  ['notin', '∉'],
  ['in', '∈'],
  ['subset', '⊂'],
  ['cup', '∪'],
  ['cap', '∩'],
  ['emptyset', '∅'],
  ['forall', '∀'],
  ['exists', '∃'],
  ['degree', '°'],
  ['circ', '∘'],
  ['alpha', 'α'],
  ['beta', 'β'],
  ['gamma', 'γ'],
  ['delta', 'δ'],
  ['varepsilon', 'ε'],
  ['epsilon', 'ε'],
  ['zeta', 'ζ'],
  ['eta', 'η'],
  ['theta', 'θ'],
  ['lambda', 'λ'],
  ['mu', 'μ'],
  ['nu', 'ν'],
  ['xi', 'ξ'],
  ['rho', 'ρ'],
  ['sigma', 'σ'],
  ['tau', 'τ'],
  ['varphi', 'φ'],
  ['phi', 'φ'],
  ['chi', 'χ'],
  ['psi', 'ψ'],
  ['omega', 'ω'],
  ['Delta', 'Δ'],
  ['Sigma', 'Σ'],
  ['Omega', 'Ω'],
];

/** 矩阵类环境：整体压成一行纯文本，避免整段环境源码暴露 */
const MATRIX_ENV = new RegExp(
  `${B}${B}begin${B}{(vmatrix|Vmatrix|pmatrix|bmatrix|Bmatrix|matrix|array|cases)${B}}` +
    `(?:${B}{[^{}]*})?([^]*?)${B}${B}end${B}{${B}1${B}}`,
  'g',
);

/** 分式：frac{a}{b} → (a)/(b) */
const FRAC = new RegExp(
  `${B}${B}[dt]?frac *${B}{([^{}]*)} *${B}{([^{}]*)}`,
  'g',
);

/** 根式：sqrt{x} → √(x) */
const SQRT = new RegExp(`${B}${B}sqrt *${B}{([^{}]*)}`, 'g');

/** 文本类命令：text{内容} → 内容 */
const TEXT_COMMAND = new RegExp(
  `${B}${B}(text|mathrm|mathbf|mathit|mathsf|operatorname) *${B}{([^{}]*)}`,
  'g',
);

/** 残留命令：反斜杠 + 字母 → 只保留名字 */
const RESIDUAL_COMMAND = new RegExp(`${B}${B}([a-zA-Z]+)`, 'g');

/** 不同环境的包围符号：行列式用竖线，矩阵用方括号或圆括号 */
const ENV_WRAP: Record<string, { open: string; close: string }> = {
  vmatrix: { open: '|', close: '|' },
  Vmatrix: { open: '‖', close: '‖' },
  pmatrix: { open: '(', close: ')' },
  bmatrix: { open: '[', close: ']' },
  Bmatrix: { open: '{', close: '}' },
  matrix: { open: '[', close: ']' },
  array: { open: '[', close: ']' },
  cases: { open: '{', close: '' },
};

function matrixToText(body: string, env: string): string {
  const wrap = ENV_WRAP[env] ?? { open: '[', close: ']' };
  const rows = body
    .split(B + B)
    .map((row) => row.trim())
    .filter((row) => row.length > 0)
    .map((row) =>
      row
        .split('&')
        .map((cell) => cell.trim())
        .filter((cell) => cell.length > 0)
        .join('  '),
    );
  if (rows.length === 0) return '';
  return `${wrap.open} ${rows.join(' ; ')} ${wrap.close}`;
}

/** x^{2} → x^2、a_{n} → a_n */
function unwrapScripts(text: string, marker: string): string {
  let out = '';
  let index = 0;
  while (index < text.length) {
    if (text[index] === marker && text[index + 1] === '{') {
      const end = text.indexOf('}', index + 2);
      if (end > index) {
        const inner = text.slice(index + 2, end).trim();
        // 上下标里带运算符或空格时补一层括号，保持可读：(-1)^{1+3} → (-1)^(1+3)
        const bare = inner.replace(/^\(([^()]*)\)$/, '$1');
        const needParen = /[+\-×·/= ]/.test(bare);
        out += marker + (needParen && !inner.startsWith('(') ? `(${inner})` : inner);
        index = end + 1;
        continue;
      }
    }
    out += text[index];
    index += 1;
  }
  return out;
}

/**
 * LaTeX 片段 → 纯文本。
 * 只做降级展示，不追求数学排版；保证页面上不出现反斜杠命令与公式定界符。
 */
export function toPlainMath(input: string): string {
  let text = String(input ?? '');
  if (!text) return '';

  // 矩阵环境可能嵌套，最多降级 3 层
  for (let i = 0; i < 3; i += 1) {
    const next = text.replace(MATRIX_ENV, (_match: string, env: string, body: string) =>
      matrixToText(body, env),
    );
    if (next === text) break;
    text = next;
  }

  text = text
    .replace(FRAC, '($1)/($2)')
    .replace(SQRT, '√($1)')
    .replace(TEXT_COMMAND, '$2')
    .replace(LAYOUT_COMMANDS, '')
    .replace(SPACING_COMMANDS, ' ')
    .replace(`${B}${B}[ab]`, ' ')
    .replace(`${B}%`, '%');

  text = unwrapScripts(text, '^');
  text = unwrapScripts(text, '_');

  for (const [command, symbol] of SYMBOLS) {
    text = text.split(`${B}${command}`).join(symbol);
  }

  text = text
    .replace(RESIDUAL_COMMAND, '$1')
    .split('$')
    .join('')
    .replace(`${B},`, ' ')
    .replace(`${B};`, ' ')
    .replace(`${B}:`, ' ')
    .replace(`${B}!`, '')
    .split(B)
    .join('');

  return text
    .replace(/[{}]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .trim();
}

/** 逐条清洗文本数组（问题点、建议等） */
export function toPlainMathList(input: string[] | null | undefined): string[] {
  return (input ?? []).map((item) => toPlainMath(item)).filter((item) => item.length > 0);
}
