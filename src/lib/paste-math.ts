/**
 * 粘贴文本清洗。
 *
 * 从 Word / PDF / 网页复制题目时，剪贴板里常见三种「看不见的坑」：
 * 1. 数学字母是 Unicode 数学斜体（𝑥、𝑛、𝐴，码位 U+1D400 起），粘贴进输入框后
 *    很多字体没有这些字形，页面上就成了一片空白 → 统一还原成普通字母；
 * 2. 公式在 Word 里是 OMML / 图片对象，纯文本里只剩一个空串 → 明确提示老师改写；
 * 3. 富文本里的不间断空格、零宽字符、全角符号 → 清掉，避免公式渲染失败。
 */

/** 数学字母区块：粗体 / 斜体 / 粗斜体（A-Z 与 a-z） */
const ALPHABET_BLOCKS: Array<{ base: number; length: number }> = [
  { base: 0x1d400, length: 52 }, // 粗体
  { base: 0x1d434, length: 52 }, // 斜体
  { base: 0x1d468, length: 52 }, // 粗斜体
  { base: 0x1d5a0, length: 52 }, // 无衬线
  { base: 0x1d5d4, length: 52 }, // 无衬线粗体
  { base: 0x1d608, length: 52 }, // 无衬线斜体
  { base: 0x1d63c, length: 52 }, // 无衬线粗斜体
  { base: 0x1d670, length: 52 }, // 等宽
];

/** 数学数字区块：粗体 / 双线 / 无衬线 / 无衬线粗体 / 等宽（0-9） */
const DIGIT_BLOCKS = [0x1d7ce, 0x1d7d8, 0x1d7e2, 0x1d7ec, 0x1d7f6];

/** 常见数学符号别名：粘贴进来的是同形异码字符，换成 KaTeX / 文本都能显示的字符 */
const SYMBOL_ALIASES: Record<string, string> = {
  '\u2212': '-', // 减号
  '\u00d7': '*', // 乘号
  '\u00f7': '/', // 除号
  '\u2044': '/', // 分数斜线
  '\u2016': '|', // 双竖线（范数）
  '\u2223': '|',
  '\u221a': '√',
  '\u00a0': ' ', // 不间断空格
  '\u3000': ' ', // 全角空格
  '\u200b': '',
  '\u200c': '',
  '\u200d': '',
  '\ufeff': '',
};

/** 单个码位 → 普通 ASCII 字符；不是数学字母/数字时返回 null */
function mapMathAlnum(code: number): string | null {
  for (const block of ALPHABET_BLOCKS) {
    const offset = code - block.base;
    if (offset >= 0 && offset < block.length) {
      const index = offset % 52;
      return index < 26
        ? String.fromCharCode(65 + index)
        : String.fromCharCode(97 + index - 26);
    }
  }
  for (const base of DIGIT_BLOCKS) {
    const offset = code - base;
    if (offset >= 0 && offset < 10) return String.fromCharCode(48 + offset);
  }
  return null;
}

/**
 * 粘贴文本规范化：
 * - Unicode 数学字母 / 数字 → 普通 ASCII；
 * - 同形符号（减号、全角空格、零宽字符）→ 常规字符；
 * - 连续空行压缩，避免题干里出现大片空白。
 */
export function normalizePastedMath(input: string): string {
  if (!input) return '';
  let output = '';
  for (const char of input) {
    const alias = SYMBOL_ALIASES[char];
    if (alias !== undefined) {
      output += alias;
      continue;
    }
    const code = char.codePointAt(0) ?? 0;
    if (code > 0x1d3ff) {
      const mapped = mapMathAlnum(code);
      if (mapped !== null) {
        output += mapped;
        continue;
      }
    }
    output += char;
  }
  return output
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

/**
 * 剥掉剪贴板里的样式噪音。
 *
 * Word 复制内容时 `text/plain` 常常只剩一串 CSS（`p.MsoNormal{ mso-style-name:正文; ... }`），
 * `text/html` 里的 `<style>` 也会被 `textContent` 当成正文抽出来。这些都不是题目内容，
 * 粘进输入框只会变成一屏乱码，所以这里统一清掉，并保留真正的中文 / 公式文本。
 */
export function stripStyleNoise(input: string): string {
  if (!input) return '';
  let output = input;

  // MSO 条件注释、普通注释
  output = output.replace(/<!--\[if[\s\S]*?<!\[endif\]-->/gi, '');
  output = output.replace(/<!--[\s\S]*?-->/g, '');
  // 内嵌样式 / 脚本 / xml 数据块
  output = output.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
  output = output.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
  output = output.replace(/<xml[^>]*>[\s\S]*?<\/xml>/gi, '');

  // 整块 CSS 规则：@page{...}、p.MsoNormal{...}、div.WordSection1{...}
  output = output.replace(/@page[^{}]*\{[^{}]*\}/gi, '');
  output = output.replace(
    /(?:^|\n)[ \t]*(?:[.#@:a-zA-Z][^\n{}]{0,80})\{(?:[^{}\n]*[;{][^{}\n]*)*\}/g,
    '\n',
  );

  // 逐行清除：CSS 规则块整段丢弃、纯声明行丢弃；含中文的正文行一律保留
  const cjk = /[\u3400-\u9fff\uf900-\ufaff]/;
  const declOnly = /^[\w-]+\s*:\s*[^;{}]*;?$/;
  const styleWords =
    /mso-|margin|padding|font-|text-|line-height|tab-stops|layout-grid|punctuation-wrap|width:|height:/i;
  const cssStart = /^[.#@]?[a-zA-Z][\w.\-#:()\s,]{0,80}\{\s*$/;

  const kept: string[] = [];
  let inCssBlock = false;
  for (const raw of output.split('\n')) {
    const text = raw.trim();
    if (inCssBlock) {
      // Word 的样式块以单独一行的 `}` 收尾
      if (/^\}/.test(text)) inCssBlock = false;
      continue;
    }
    if (!text) {
      kept.push('');
      continue;
    }
    // `p.MsoNormal{` / `@page{` / `div.WordSection1{` 这类块起始行
    const looksMath = /[$\\=]/.test(text);
    if (!looksMath && !cjk.test(text) && cssStart.test(text)) {
      inCssBlock = true;
      continue;
    }
    if (cjk.test(text)) {
      kept.push(raw);
      continue;
    }
    if (/^\}\s*;?$/.test(text)) continue;
    if (styleWords.test(text) && (/^[\w-]+\s*:/.test(text) || declOnly.test(text))) continue;
    kept.push(raw);
  }

  return kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 从 HTML 片段里抽正文：先删掉 style / script / xml / head，再取文本 */
function htmlToText(html: string): { text: string; hasFormulaObject: boolean } {
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('style, script, xml, head, link, meta, title').forEach((node) => {
      node.remove();
    });
    const hasFormulaObject = Boolean(doc.querySelector('img, math, m\\:oMath, object'));
    return { text: doc.body?.textContent ?? '', hasFormulaObject };
  } catch {
    return { text: '', hasFormulaObject: false };
  }
}

export interface PastedPayload {
  /** 可直接插入输入框的文本 */
  text: string;
  /** 剪贴板里只有公式图片 / 公式对象，取不到文字 */
  formulaAsImage: boolean;
}

/**
 * 读取剪贴板内容：
 * 先认纯文本；纯文本为空时从 HTML 里抽文字，并判断公式是不是以图片形式存在
 * （Word 旧式公式、网页截图公式都这样，纯文本里只剩空白）。
 */
export function readPastedPayload(data: DataTransfer | null): PastedPayload {
  if (!data) return { text: '', formulaAsImage: false };

  const rawPlain = data.getData('text/plain') ?? '';
  const html = data.getData('text/html') ?? '';

  // Word 复制公式时 text/plain 可能只剩一串 CSS，或干脆是一段 HTML 源码
  const plainLooksLikeHtml = /<\/?(?:p|span|div|style|xml|html)\b/i.test(rawPlain);
  const plainSource = plainLooksLikeHtml ? htmlToText(rawPlain).text : rawPlain;
  const normalizedPlain = normalizePastedMath(stripStyleNoise(plainSource));
  if (normalizedPlain.trim()) {
    return { text: normalizedPlain, formulaAsImage: false };
  }

  if (!html) return { text: '', formulaAsImage: false };

  const { text: htmlText, hasFormulaObject } = htmlToText(html);
  const normalizedHtml = normalizePastedMath(stripStyleNoise(htmlText));
  return {
    text: normalizedHtml.trim(),
    formulaAsImage: hasFormulaObject || !normalizedHtml.trim(),
  };
}
