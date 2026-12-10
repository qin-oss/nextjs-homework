/**
 * 把解析出来的 LaTeX 归一化成 KaTeX 一定吃得下的写法。
 *
 * 背景：Word 老式公式对象重建时会写出 \xlongequal{...}（等号上方标注行列变换），
 * KaTeX 没有这个宏，一旦渲染失败整条式子会退回纯文本，页面上就会出现
 * "times45"、"xlongequal{c_4+c_3}" 这类源码残留。
 * 这里在数据出口统一改写成 \stackrel{...}{=}，与前端版本无关，历史数据也能立刻正常。
 *
 * 本文件用 B 常量表示反斜杠，避免源码里多层转义导致规则失效。
 */

const B = String.fromCharCode(92);

/**
 * 把多余的转义反斜杠折叠回单个。
 *
 * 有些来源（早期手工写入、二次序列化的历史数据）会把 `\times` 存成 `\\times`。
 * 在 KaTeX 里 `\\` 是换行，命令名会变成普通字母，页面就会出现
 * "= 2 / times2-4 / times45" 这种塌成多行文字的样子。
 *
 * 只处理「2 个以上反斜杠 + 至少 2 个字母」的情况，矩阵换行 `\\` 后面跟的是
 * 数字、`&`、空格或行尾，不会命中，行结构保持不变。
 */
function collapseRedundantBackslashes(text: string): string {
  // 正常 LaTeX 里不会出现「两个反斜杠紧跟命令名」，一旦出现就说明整体多转义了一层，
  // 此时把成对反斜杠整体塌成单个：\\times → \times、\\\\5（矩阵换行）→ \\5。
  const doubledCommand = new RegExp(`${B}${B}${B}${B}(?=[a-zA-Z]{2,})`);
  if (!doubledCommand.test(text)) return text;
  return text.split(`${B}${B}`).join(B);
}

/** \xlongequal[下标可选]{上方标注} → \stackrel{上方标注}{=}；空标注退化成普通等号 */
function fixXlongequal(text: string): string {
  // 注意：B 是单个反斜杠字符，正则里要表示「字面反斜杠」必须拼成 BB
  const BB = `${B}${B}`;
  const pattern = new RegExp(
    `${BB}xlongequal\\s*(?:${B}\\[[^\\]]*\\])?\\s*${B}{([^{}]*)}`,
    'g',
  );
  return text
    .replace(pattern, (_match: string, top: string) =>
      top.trim() ? `${B}stackrel{${top}}{=}` : '=',
    )
    .split(`${B}xlongequal`)
    .join('=');
}

/**
 * 行列变换常被写成箭头：D \xrightarrow[c_1+(-2)c_3]{c_4+c_3} |A|。
 * 数学上这里表达的是「等号 + 变换说明」，箭头看起来像向量/极限，读起来不对。
 * 统一改成等号上方（必要时下方）标注：
 *   \xrightarrow[下]{上} → \stackrel{\substack{上\\下}}{=}
 *   \xrightarrow{上}     → \stackrel{上}{=}
 */
function fixArrowEquals(text: string): string {
  const BB = `${B}${B}`;
  const withBoth = new RegExp(
    `${BB}xrightarrow\\s*${B}[([^\\]]*)${B}]\\s*${B}{([^{}]*)}`,
    'g',
  );
  const withTop = new RegExp(`${BB}xrightarrow\\s*${B}{([^{}]*)}`, 'g');
  return text
    .replace(withBoth, (_match: string, bottom: string, top: string) => {
      const upper = top.trim();
      const lower = bottom.trim();
      if (!lower) return upper ? `${B}stackrel{${upper}}{=}` : '=';
      const body = upper ? `${B}substack{${upper}${B}${B}${lower}}` : `${B}substack{${lower}}`;
      return `${B}stackrel{${body}}{=}`;
    })
    .replace(withTop, (_match: string, top: string) =>
      top.trim() ? `${B}stackrel{${top.trim()}}{=}` : '=',
    );
}

/** 公式体内的真实换行压成空格：矩阵换行写的是 \\，不受影响 */
function flattenFormulaLines(text: string): string {
  return text.replace(/(\${1,2})([^$]*?)\1/g, (match: string, mark: string, body: string) => {
    if (!body.includes('\n')) return match;
    return `${mark}${body.replace(/\s*\n\s*/g, ' ').trim()}${mark}`;
  });
}

/**
 * 归一化 LaTeX 文本：只做「KaTeX 一定支持」的等价改写，不改动数学含义。
 */
export function normalizeKatex(input: string | null | undefined): string {
  const text = String(input ?? '');
  if (!text) return '';
  const collapsed = collapseRedundantBackslashes(text);
  return flattenFormulaLines(fixArrowEquals(fixXlongequal(collapsed)));
}
