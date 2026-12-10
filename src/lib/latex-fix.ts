/**
 * LaTeX 反斜杠修复。
 *
 * 大模型按 JSON 输出公式时，`\begin{vmatrix}` 里的 `\b` 常被当成转义序列吞掉，
 * 结果变成 `begin{vmatrix}`；学生端就会看到一串 LaTeX 源码而不是公式。
 * 这里把高置信度的丢失反斜杠补回来：只处理「明确是命令」的位置，避免误伤普通英文。
 */

/** 后面通常紧跟 `{`、`_`、`^` 的命令：补回反斜杠风险最低 */
const COMMAND_BEFORE_ARG =
  /(?<![\\a-zA-Z])(begin|end|frac|dfrac|tfrac|sqrt|text|mathrm|mathbf|mathbb|mathcal|overline|underline|vec|hat|bar|tilde|lim|sum|prod|int|iint|oint|left|right|quad|qquad|operatorname)(?=\s*[{_^(])/g;

/** 多字母的数学符号与希腊字母：只在独立出现时补 */
const MATH_WORD =
  /(?<![\\a-zA-Z])(alpha|beta|gamma|delta|varepsilon|epsilon|theta|lambda|sigma|omega|varphi|Delta|Gamma|Theta|Lambda|Sigma|Omega|times|cdot|div|approx|infty|partial|nabla|cdots|ldots|leqslant|geqslant)(?![a-zA-Z])/g;

/** `{vmatrix}` 之类环境名单独出现时也补回 */
const ENV_NAME = /(?<![\\a-zA-Z]){(vmatrix|pmatrix|bmatrix|Bmatrix|matrix|array|cases|aligned)(?=})/g;

/**
 * 修复 JSON 转义导致丢失的反斜杠。
 * 原文没有公式标记时原样返回，避免把普通文字改坏。
 */
export function fixLatexBackslashes(text: string): string {
  if (!text) return text;
  // 不含公式特征（花括号 / 上下标 / 换行命令 / 美元符号）就不动
  if (!/[${}^_\\]/.test(text)) return text;

  let result = text;
  result = result.replace(COMMAND_BEFORE_ARG, '\\$1');
  result = result.replace(MATH_WORD, '\\$1');
  result = result.replace(ENV_NAME, '\\{$1}');
  return result;
}
