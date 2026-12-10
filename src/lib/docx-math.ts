import { Config, LLMClient } from 'coder-coding-dev-sdk';
import { unzipSync } from 'fflate';

import { normalizeKatex } from './latex-normalize';
import { describeFormula, formulaToLatex, parseEquationObject } from './mtef';

/**
 * Word 文档公式恢复。
 *
 * Word 里的数学公式有三种存法，解析文本时只有第一种能原样保留：
 * 1. Word 原生公式（OMML，`<m:oMath>`）：可以读出 XML，交给大模型改写成 LaTeX；
 * 2. 老式公式对象（Equation 3.0 / MathType OLE）：文本层会退化成「计算行列式 .」这种残句，
 *    但对象内 `Equation Native` 流是 MTEF 数据，可以直接还原出字符与矩阵维度；
 * 3. 直接贴的图片：可以走视觉模型转写。
 *
 * 本模块依次处理 1、2、3，无法还原的公式给出可见提示，保证题目不出现空白公式。
 */

/** 送进模型的文档结构最大字符数，超出只保留题目前半部分，避免无意义成本 */
const MAX_PROMPT_CHARS = 9000;
/** 单次转写允许的最大输出长度 */
const MAX_OUTPUT_TOKENS = 3000;
/** 老式公式对象占位符，编号对应 w:object 在文档中的出现顺序 */
const OLE_PLACEHOLDER_PREFIX = '⟦W公式';
const OMML_PLACEHOLDER_PREFIX = '⟦公式';
/** 题干内联的短标记：该处公式确实无法还原 */
const OLE_INLINE = '【公式未识别】';

interface DocxParts {
  /** 段落文本，公式位置以占位符标记 */
  paragraphs: string[];
  /** 每个 ⟦公式N⟧ 对应的 OMML XML */
  omml: string[];
  /** 老式公式对象：数组下标 + 1 即占位符编号，rId 指向 embeddings 里的 OLE 文件 */
  oleObjects: { rId: string }[];
  /** 文档内嵌的位图（png/jpg），可直接视觉转写 */
  images: { name: string; data: Uint8Array }[];
  /** rId → 包内路径（相对 word/），来自 word/_rels/document.xml.rels */
  rels: Map<string, string>;
  /** 包内路径 → 文件字节，仅收集 embeddings 下的 OLE 对象 */
  embeddings: Map<string, Uint8Array>;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, '&');
}

/** 去掉残留的 XML 标签与多余空白 */
function stripTags(xml: string): string {
  return decodeXmlEntities(xml.replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

/** 解析 word/document.xml，抽出段落文本、OMML 片段和老式公式对象 */
function parseDocumentXml(xml: string): DocxParts {
  const omml: string[] = [];
  const paragraphs: string[] = [];
  const oleObjects: { rId: string }[] = [];

  const paraPattern = /<w:p\b[\s\S]*?<\/w:p>/g;
  const paraMatches = xml.match(paraPattern) ?? [];

  for (const para of paraMatches) {
    // 老式公式对象先占位：内部的 v:imagedata 预览图不能当普通图片处理
    let working = para.replace(/<w:object\b[\s\S]*?<\/w:object>/g, (chunk) => {
      const rId = /<o:OLEObject\b[^>]*\br:id="([^"]+)"/.exec(chunk)?.[1] ?? '';
      oleObjects.push({ rId });
      return ` ${OLE_PLACEHOLDER_PREFIX}${oleObjects.length}⟧ `;
    });

    working = working.replace(/<m:oMath\b[\s\S]*?<\/m:oMath>/g, (formula) => {
      omml.push(formula);
      return ` ${OMML_PLACEHOLDER_PREFIX}${omml.length}⟧ `;
    });

    // 段落里直接插入的图片（非 OLE 公式）
    working = working.replace(/<w:drawing\b[\s\S]*?<\/w:drawing>/g, ' ⟦图片⟧ ');
    working = working.replace(/<v:imagedata\b[^>]*>/g, ' ⟦图片⟧ ');

    // 只保留文本节点内容，其余标签全部丢弃
    working = working.replace(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g, (_, text: string) => text);

    const text = stripTags(working);
    if (text) paragraphs.push(text);
  }

  return {
    paragraphs,
    omml,
    oleObjects,
    images: [],
    rels: new Map<string, string>(),
    embeddings: new Map<string, Uint8Array>(),
  };
}

/** 从 document.xml.rels 建立 rId → 包内路径（相对 word/）的映射 */
function parseRels(xml: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const tag of xml.match(/<Relationship\b[^>]*>/g) ?? []) {
    const id = /\bId="([^"]+)"/.exec(tag)?.[1];
    const target = /\bTarget="([^"]+)"/.exec(tag)?.[1];
    if (!id || !target) continue;
    map.set(id, target.replace(/^\/?word\//, ''));
  }
  return map;
}

/** 解包 docx：取主文档、关系表、内嵌图片与老式公式对象 */
function readDocx(buffer: Uint8Array): DocxParts | null {
  // docx 是 zip，魔数 PK\x03\x04；不是 zip 直接放弃
  if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) return null;

  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(buffer, {
      filter: (file) =>
        file.name === 'word/document.xml' ||
        file.name === 'word/_rels/document.xml.rels' ||
        /^word\/media\/[^/]+\.(png|jpe?g)$/i.test(file.name) ||
        /^word\/embeddings\/[^/]+\.bin$/i.test(file.name),
    });
  } catch {
    return null;
  }

  const documentXml = files['word/document.xml'];
  if (!documentXml) return null;

  const parts = parseDocumentXml(new TextDecoder('utf-8').decode(documentXml));
  parts.images = Object.entries(files)
    .filter(([name]) => name.startsWith('word/media/'))
    .map(([name, data]) => ({ name, data }));

  const relsXml = files['word/_rels/document.xml.rels'];
  parts.rels = relsXml ? parseRels(new TextDecoder('utf-8').decode(relsXml)) : new Map();

  parts.embeddings = new Map(
    Object.entries(files)
      .filter(([name]) => name.startsWith('word/embeddings/'))
      .map(([name, data]) => [name.replace(/^word\//, ''), data]),
  );

  return parts;
}

/** 题号标记，如「1.」「2、」「3．」 */
const QUESTION_INDEX = /\d+\s*[.、．]/;

/**
 * 取占位符所在题目的题干上下文：
 * 本段自身带题号时只用本段（公式与题干常在同一段），
 * 否则向上收集到上一个题号为止，避免把上一题的「行列式」带进当前题。
 */
function paragraphContext(paragraphs: string[], index: number): string {
  if (index < 0) return '';
  const current = paragraphs[index] ?? '';
  if (QUESTION_INDEX.test(current)) return current;

  const collected: string[] = [current];
  for (let i = index - 1; i >= 0 && collected.length < 6; i -= 1) {
    collected.unshift(paragraphs[i]);
    if (QUESTION_INDEX.test(paragraphs[i])) break;
  }
  return collected.join(' ');
}

/**
 * 还原老式公式对象：OLE 对象里的 Equation Native 流是 MTEF，
 * 直接取出字符与矩阵维度拼成 LaTeX，失败的位置留【公式未识别】。
 * 括号类型按公式所在题目的题干判断：含「行列式」用竖线，其余（矩阵、方阵）用圆括号。
 */
function recoverOleFormulas(parts: DocxParts): {
  latex: string[];
  fragments: string[];
  unresolved: number;
} {
  const latex: string[] = [];
  const fragments: string[] = [];
  let unresolved = 0;

  parts.oleObjects.forEach((object, index) => {
    const marker = `${OLE_PLACEHOLDER_PREFIX}${index + 1}⟧`;
    const paraIndex = parts.paragraphs.findIndex((item) => item.includes(marker));
    const context = paragraphContext(parts.paragraphs, paraIndex);
    const bracket: 'vmatrix' | 'pmatrix' = /行列式|determinant/i.test(context)
      ? 'vmatrix'
      : 'pmatrix';

    const target = parts.rels.get(object.rId);
    const bytes = target ? parts.embeddings.get(target) : undefined;
    const formula = bytes ? parseEquationObject(bytes) : null;
    const result = formula ? formulaToLatex(formula, bracket) : '';
    fragments.push(formula ? describeFormula(formula) : '');
    if (result) {
      latex.push(result);
    } else {
      latex.push('');
      unresolved += 1;
    }
  });

  return { latex, fragments, unresolved };
}

/** 把 OMML 公式交给大模型改写成 LaTeX，失败返回空串 */
async function ommlToLatex(paragraphs: string[], omml: string[]): Promise<string> {
  const body = paragraphs.join('\n');
  const parts: string[] = [];
  let budget = MAX_PROMPT_CHARS - body.length;

  const formulas = omml.slice(0, 20).map((formula, index) => {
    const snippet = formula.length > 2000 ? formula.slice(0, 2000) : formula;
    if (budget - snippet.length <= 0) return '';
    budget -= snippet.length;
    return `⟦公式${index + 1}⟧\n${snippet}`;
  });

  parts.push('【段落文本】', body.slice(0, MAX_PROMPT_CHARS));
  parts.push('【公式定义】', formulas.filter(Boolean).join('\n'));

  try {
    const client = new LLMClient(new Config());
    const response = await client.invoke(
      [
        {
          role: 'system',
          content: `你会收到一份大学数学作业文档的段落文本，其中 ⟦公式N⟧ 是 Word 原生公式（OMML XML）的占位符。
请把每个占位符替换成它对应的 LaTeX 表达，并把整段题目输出为可读文本：
- 行内公式用 $...$，独立公式用 $$...$$；
- 行列式用 \\begin{vmatrix}...\\end{vmatrix}，矩阵用 \\begin{pmatrix}...\\end{pmatrix}；
- 保留题号、题干、选项与括号，不新增题目、不改变题意；
- 负号、正负号、小数点、上下标逐字照抄：-176 不能写成 176，(-1)^{i+j} 不能写成 (1)^{i+j}；不要重新计算或“修正”结果；
- 实在无法解析的占位符写成「【公式待确认】」。
只输出整理后的题目文本，不要解释。`,
        },
        { role: 'user', content: parts.join('\n\n') },
      ],
      { temperature: 0.1, maxTokens: MAX_OUTPUT_TOKENS },
    );
    return (response.content ?? '').trim();
  } catch {
    return '';
  }
}

/** 内嵌图片（png/jpg）视觉转写，失败返回空串 */
async function transcribeEmbeddedImages(images: { name: string; data: Uint8Array }[]): Promise<string> {
  const texts: string[] = [];
  for (const image of images.slice(0, 3)) {
    const mime = /\.png$/i.test(image.name) ? 'image/png' : 'image/jpeg';
    const dataUrl = `data:${mime};base64,${Buffer.from(image.data).toString('base64')}`;
    try {
      const client = new LLMClient(new Config());
      const response = await client.invoke(
        [
          {
            role: 'system',
            content: `你是大学数学题目转写助手。请把图片里的作业题目完整转写成文字：
- 数学表达式一律用 LaTeX，行内 $...$，独立公式 $$...$$；
- 矩阵、行列式用 \\begin{pmatrix}...\\end{pmatrix}、\\begin{vmatrix}...\\end{vmatrix}；
- 保留题号、选项、括号与单位；
- 负号、正负号、小数点、上下标逐字照抄：-176 不能写成 176，(-1)^{i+j} 不能写成 (1)^{i+j}；
- 只输出转写结果，不要解释。`,
          },
          {
            role: 'user',
            content: [
              { type: 'text', text: '请转写这张图片里的作业题目。' },
              { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } },
            ] as never,
          },
        ],
        { temperature: 0.1, maxTokens: MAX_OUTPUT_TOKENS },
      );
      const content = (response.content ?? '').trim();
      if (content) texts.push(content);
    } catch {
      continue;
    }
  }
  return texts.join('\n\n');
}

/**
 * 老式公式对象交给大模型重建。
 *
 * MTEF 能取到的字符基本齐全，但上下标、行列分隔、括号这类结构信息会缺失，
 * 机械拼接只能得到 `λ1=0λ2=1λ3=2` 这样的碎片。
 * 这里把「段落文本 + 每个公式的字符碎片与矩阵维度」一起给模型，
 * 由它按题干含义补回下标、行列式竖线与负号，输出规范 LaTeX。
 */
async function oleToLatex(paragraphs: string[], fragments: string[]): Promise<string> {
  if (fragments.length === 0) return '';
  const body = paragraphs.join('\n');

  const list = fragments
    .slice(0, 60)
    .map((fragment, index) => `⟦W公式${index + 1}⟧：${fragment || '（空）'}`)
    .join('\n');

  const parts = [
    '【段落文本】',
    body.slice(0, MAX_PROMPT_CHARS),
    '【公式碎片】',
    list.slice(0, MAX_PROMPT_CHARS),
  ];

  try {
    const client = new LLMClient(new Config());
    const response = await client.invoke(
      [
        {
          role: 'system',
          content: `你会收到一份大学数学作业文档的段落文本，其中 ⟦W公式N⟧ 是老式公式对象（公式 3.0 / MathType）的占位符。
【公式碎片】给出每个占位符从公式对象内部恢复出来的字符与矩阵维度：字符顺序基本正确，但上下标、括号、行列分隔可能缺失，也可能多出重复字符。

请把每个占位符替换成符合数学含义的 LaTeX，并输出整理后的完整题目文本：
- 行内公式用 $...$，独立公式用 $$...$$；
- 行列式用 \\begin{vmatrix}...\\end{vmatrix}，矩阵与列向量用 \\begin{pmatrix}...\\end{pmatrix}；
- 碎片里的「[矩阵 3x3: 1 0 0; 5 1 0; 0 3 2]」表示 3 行 3 列，分号分行，请还原成矩阵；
- 按题干含义补回下标：λ1=0 应为 $\\lambda_1=0$，r2+r1 应为 $r_2+r_1$，c4、c3、A 等同理；
- 数字与负号逐字照抄：不要重新计算、不要“修正”结果，碎片里没有的系数不要凭空添加；
- 碎片开头孤立的 "-" 多半是公式对象的画线或分隔标记，例如方程组 AX=0 不应写成 -AX=0，数学上说不通就去掉；
- 保留题号、分值、中文说明；遇到 ⟦公式N⟧ 这类 Word 原生公式占位符时原样保留；
- 公式要写完整：特征多项式写成 $|\lambda E-A|=\begin{vmatrix}...\end{vmatrix}$，不要只留下行列式而丢掉等号左侧；
- 行列变换一律写成等号上方标注：$D\\stackrel{c_4+c_3}{=}\\begin{vmatrix}...\\end{vmatrix}$，不要用箭头（\\xrightarrow、\\to、\\xlongequal 都不要用）；
- 实在无法还原的碎片写成「【公式待确认】」。
只输出整理后的文本，不要解释。`,
        },
        { role: 'user', content: parts.join('\n\n') },
      ],
      { temperature: 0.1, maxTokens: MAX_OUTPUT_TOKENS },
    );
    const content = (response.content ?? '').trim();
    if (!content) return '';
    // 重建成功时占位符已被替换成 LaTeX，因此不能要求输出里仍含占位符；
    // 只要输出带有数学标记就认为生效，残留占位符由上层 fillOle 兜底。
    if (!/\$|\\begin\{/.test(content)) return '';
    // 入库前统一归一化：\xlongequal 等 KaTeX 不支持的宏改写成 \stackrel{...}{=}
    return normalizeKatex(content);
  } catch {
    return '';
  }
}

/**
 * 恢复 Word 文档里的公式：
 * - 有 OMML 公式时交给大模型改写为 LaTeX；
 * - 有老式公式对象时用可见提示占位，并追加说明；
 * - 文本过少且内嵌图片时，用视觉模型补全题目。
 * 任何环节失败都返回空串，由上层按原解析结果兜底。
 */
export async function recoverDocxMath(url: string): Promise<string> {
  if (!url) return '';

  let buffer: Uint8Array;
  try {
    const response = await fetch(url);
    if (!response.ok) return '';
    buffer = new Uint8Array(await response.arrayBuffer());
  } catch {
    return '';
  }

  const parts = readDocx(buffer);
  if (!parts) return '';

  const rawText = parts.paragraphs.join('\n').trim();
  const hasOmml = parts.omml.length > 0;
  const hasOle = parts.oleObjects.length > 0;

  // 公式对象完全没有可读内容，只能靠内嵌图片补题
  if (!hasOmml && !hasOle && rawText.length === 0) {
    return await transcribeEmbeddedImages(parts.images);
  }

  // 老式公式对象：MTEF 数据还原为 LaTeX，括号类型按公式所在段落判断
  const ole = hasOle
    ? recoverOleFormulas(parts)
    : { latex: [], fragments: [], unresolved: 0 };
  const fillOle = (source: string): string =>
    source.replace(/⟦W公式(\d+)⟧/g, (_, index: string) => ole.latex[Number(index) - 1] || OLE_INLINE);

  let text = '';
  if (hasOle) {
    // 优先让模型按题干把碎片重建成规范 LaTeX（补下标、行列式竖线、负号）
    text = await oleToLatex(parts.paragraphs, ole.fragments);
  }
  if (hasOmml) {
    const rebuilt = await ommlToLatex([text || rawText], parts.omml);
    text = rebuilt || text || rawText;
  }
  if (!text) text = rawText;
  text = fillOle(text);

  // 文字太少说明公式很可能全在图片里，追加视觉转写结果
  if (text.replace(/\s/g, '').length < 40) {
    const imageText = await transcribeEmbeddedImages(parts.images);
    if (imageText) text = `${text}\n\n${imageText}`.trim();
  }

  return text;
}
