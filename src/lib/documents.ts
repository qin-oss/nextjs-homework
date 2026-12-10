import {
  Config,
  DocumentParseClient,
  LLMClient,
  StorageClient,
} from 'coder-coding-dev-sdk';

/**
 * 判断解析文本是否「丢了公式」：
 * 出现了行列式、矩阵、积分等关键词，却几乎没有数学符号，说明 PDF 文本层把公式丢掉了。
 * 这里放纯函数实现，避免所有文档路径都去加载 PDF 渲染的原生依赖。
 */
function looksFormulaLost(text: string): boolean {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length === 0) return true;

  const hasMathKeyword =
    /行列式|矩阵|特征值|特征向量|极限|积分|导数|微分|偏导|方程|不等式|向量|概率|期望|方差|收敛|级数|曲线|曲面|证明|求解|计算|化简/.test(
      compact,
    );
  if (!hasMathKeyword) return false;

  const symbolCount = (compact.match(/[=+\-*/^_∫∑√≤≥<>πθαβγλμσ∞]/g) ?? []).length;
  // 关键词密集但符号稀少（例如「计算行列式。」后面直接空白）判定为公式丢失
  return symbolCount <= 2;
}

/** PDF 视觉转写按需加载：只有真正需要渲染页面时才引入 pdfjs / canvas 原生依赖 */
async function transcribePdfLazily(url: string): Promise<string> {
  try {
    const { transcribePdfByVision } = await import('@/lib/pdf-vision');
    return await transcribePdfByVision(url);
  } catch {
    return '';
  }
}

/** Word 公式恢复按需加载：只有 docx 公式丢失时才解包文档 */
async function recoverDocxLazily(url: string): Promise<string> {
  try {
    const { recoverDocxMath } = await import('@/lib/docx-math');
    return await recoverDocxMath(url);
  } catch {
    return '';
  }
}

/** 单份文档正文截断长度：太长的作业文档对模型没有额外价值，只增加成本 */
const MAX_CHARS_PER_FILE = 12000;
/** 单次批改/发布允许的最大文档份数 */
export const MAX_DOCUMENTS = 3;
/** 规范化/转写时允许的最大输出长度 */
const MAX_OUTPUT_TOKENS = 4000;

/** 公式规范化：把解析出来的公式统一成 $LaTeX$，学生端才不会出现看不见的空白公式 */
const NORMALIZE_SYSTEM = `你是大学数学讲义的排版助手。用户给你一段从 PDF / Word 中提取出来的作业文本，
其中的数学公式可能被拆散、缺符号、变成乱码或彻底丢失。

请完成两件事：
1. 把所有数学表达式改写为标准 LaTeX：行内公式用 $...$，独立公式用 $$...$$，
   矩阵、行列式用 \\begin{pmatrix}...\\end{pmatrix}、\\begin{vmatrix}...\\end{vmatrix}；
2. 保留原有题号、题干、选项、括号与单位，不要新增题目、不要改变题意；
   小题编号（(1)、（2）、①、a)、i) 等）必须逐个原样保留，不能删除、不能合并、不能改写，
   每个小题的解答要留在它自己的编号下面——小题号丢了，答案就对不上题目了。

【符号保真，最高优先级】
- 原文里的数值和符号必须逐一照抄：负号、正负号、小数点、分数线、上下标、等号两侧的结果都不许省略或改动。
- 原文写 -176 就必须输出 -176，不能输出 176；原文写 (-1)^{i+j} 就必须保留括号前的负号，不能写成 (1)^{i+j}。
- 不要替原文重新计算、不要"纠正"看起来不对的结果，也不要把负号挪到别处。
- 如果某个符号在你的判断里显得多余，仍然照抄；宁可保留也不可丢弃。

【只排版，不答题】
- 你不是解题助手：绝对不要解答题目，不要补写答案、解析、点评或结论；
- 原文里本来就有「解：」「答案：」这类内容时，照抄原文即可，绝不新增；
- 不要写任何前言、结语或说明（例如「这是……问题，以下是整理后的标准解答：」「如需补充请告诉我」），
  第一行必须是原文的第一行。

只输出整理后的纯文本，不要任何解释或前后缀。`;

/** 图片兜底转写：扫描件 / 截图题目解析不出文字时用视觉模型 */
const VISION_SYSTEM = `你是大学数学题目转写助手。请把图片里的作业题目完整转写成文字：
- 数学表达式一律用 LaTeX，行内 $...$，独立公式 $$...$$；
- 矩阵、行列式用 \\begin{pmatrix}...\\end{pmatrix}、\\begin{vmatrix}...\\end{vmatrix}；
- 保留题号、选项、括号、单位与下划线空格；小题编号（(1)、（2）、①、a)）必须逐个保留，不能合并或删除；
- 负号、正负号、小数点、上下标必须逐字保留：-176 不能写成 176，(-1)^{i+j} 不能写成 (1)^{i+j}；看不清时按原样写出，不要自行计算或“修正”结果；
- 只输出转写结果，不要解释。`;

/** 从对象存储取短期签名链接，失败返回空串 */
async function signedUrl(fileId: string): Promise<string> {
  try {
    const storage = new StorageClient();
    const info = await storage.getFile({ fileId, expiresInSeconds: 600 });
    return info.url ?? '';
  } catch {
    return '';
  }
}

/** 平台文档解析（PDF / Word 文本层），失败返回空串由上层兜底 */
async function parseByDocumentApi(fileId: string): Promise<string> {
  try {
    const parser = new DocumentParseClient(new Config());
    const submitted = await parser.submit({ fileId });
    const completed = await parser.waitForResult(submitted.taskId, {
      // 1 秒一探：任务通常 10~30 秒完成，3 秒间隔会白等好几轮
      pollIntervalMs: 1000,
      timeoutMs: 180000,
    });
    const result = await parser.readResult(completed.taskId);
    return (result.content ?? '').trim();
  } catch {
    return '';
  }
}

/** 图片类文档解析为空时，用视觉模型转写题目（截图题、扫描件最常见） */
async function transcribeImageByVision(url: string): Promise<string> {
  if (!url || !/\.(jpe?g|png|webp|heic)(\?|$)/i.test(url)) return '';
  try {
    const client = new LLMClient(new Config());
    const response = await client.invoke(
      [
        { role: 'system', content: VISION_SYSTEM },
        {
          role: 'user',
          content: [
            { type: 'text', text: '请转写这张图片里的作业题目。' },
            { type: 'image_url', image_url: { url, detail: 'high' } },
          ] as never,
        },
      ],
      { temperature: 0.1, maxTokens: MAX_OUTPUT_TOKENS },
    );
    return (response.content ?? '').trim();
  } catch {
    return '';
  }
}

/**
 * 小题编号出现次数：(1) （2） ① ① 等。
 * 用来校验排版改写有没有把小题号当噪声吃掉（答案没小题号就对不上题目）。
 */
function subQuestionMarkers(text: string): number {
  return (text.match(/[(（]\s*\d{1,2}\s*[)）]|[\u2460-\u2473]/g) ?? []).length;
}

/** 模型爱加的开场白/结束语：这些是模型的嘴，不是文档内容 */
const PREAMBLE_HEAD = /^(这是|以下是|下面是|下面给出|如下是|这里给出|根据你提供|根据您提供|已为你|已为您)/;
const CLOSING_TAIL = /^(如需|如果需要|以上|希望|如有|还有其他|若需)/;

/**
 * 去掉模型的「前言 / 结语」。
 * 典型害处：题目解析第一行变成「这是计算机网络的子网划分问题，以下是整理后的标准解答：」，
 * 教师看到的就不再是文档原文了。
 */
export function stripModelChrome(text: string): string {
  const lines = text.split('\n');
  while (lines.length > 0) {
    const first = lines[0].trim();
    if (!first) {
      lines.shift();
      continue;
    }
    const isNumbered = /^(\d{1,2}\s*[.、．)）]|第\s*\d{1,2}\s*题|[(（]\s*\d)/.test(first);
    if (!isNumbered && PREAMBLE_HEAD.test(first)) {
      lines.shift();
      continue;
    }
    break;
  }
  while (lines.length > 0) {
    const last = lines[lines.length - 1].trim();
    if (!last) {
      lines.pop();
      continue;
    }
    if (CLOSING_TAIL.test(last) && /(告诉|随时|补充|调整|修改|帮助|需要|提供)/.test(last)) {
      lines.pop();
      continue;
    }
    break;
  }
  return lines.join('\n').trim();
}

/** 解答段落的引导行：「解：」「答案：」「参考答案：」「解析：」「详解：」等 */
const SOLUTION_HEAD =
  /^\s*(?:[#>*\-\s|]*)(?:【\s*)?(?:标准解答|参考答案|标准答案|正确答案|答案|解答|详解|解析|解)\s*(?:】)?\s*[:：]/;
/** 大题编号行：「1.」「2、」「第 3 题」——遇到它说明下一题开始了，不再跳过 */
const MAJOR_QUESTION_HEAD = /^\s*(?:\d{1,2}\s*[.、．)）]|第\s*\d{1,2}\s*题)/;

/**
 * 题目正文只留题目：把「解：/答案：」这类解答段落从题目文本里去掉。
 * 教师把带答案的讲义当题目文档上传时，题目解析区不该把解答也一起铺出来。
 */
/** 通篇解答的提示行：整行就是「以下是整理后的标准解答：」「参考答案如下：」这类标语 */
const SOLUTION_BANNER =
  /^\s*(?:[#>*\-\s]*)(?:这是|以下是|下面是|如下是)?[^\n]{0,40}?(?:标准解答|标准答案|参考答案|参考解答|解答如下|答案如下)[^\n]{0,12}?[:：]?\s*$/;

export function stripSolutionSections(text: string): string {
  const kept: string[] = [];
  let skipping = false;
  for (const line of text.split('\n')) {
    if (SOLUTION_HEAD.test(line) || SOLUTION_BANNER.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && MAJOR_QUESTION_HEAD.test(line)) skipping = false;
    if (!skipping) kept.push(line);
  }
  const cleaned = kept
    .join('\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  // 通篇都是解答（教师把答案文档传到了题目栏）：剥完为空就原样返回，别给教师一片空白
  return cleaned || text.trim();
}

/** 题目文本清洗：去前言结语 + 去解答段落 */
export function sanitizeQuestionText(text: string): string {
  return stripSolutionSections(stripModelChrome(text.trim()));
}

/**
 * 公式规范化：把提取出的公式整理成 $LaTeX$。
 * 模型异常时原样返回，绝不让题目变成空白。
 */
export async function normalizeMathText(raw: string): Promise<string> {
  const text = raw.trim();
  if (!text) return '';
  try {
    const client = new LLMClient(new Config());
    const response = await client.invoke(
      [
        { role: 'system', content: NORMALIZE_SYSTEM },
        { role: 'user', content: text.slice(0, MAX_CHARS_PER_FILE) },
      ],
      { temperature: 0.1, maxTokens: MAX_OUTPUT_TOKENS },
    );
    const output = stripModelChrome((response.content ?? '').trim());
    if (!output) return text;
    /*
     * 小题号丢失校验：原文有 6 个 (1)(2)…、改写后只剩 4 个，说明模型把它们当排版噪声吃掉了。
     * 答案少一个小题号就对不上题目，这时宁可用原文（公式可能不完美）也不接受残缺结果。
     */
    const before = subQuestionMarkers(text);
    if (before > 0 && subQuestionMarkers(output) < before) return text;
    return output;
  } catch {
    return text;
  }
}

/**
 * 单份文档的正文获取策略：
 * 1. 先走平台文档解析拿文本层；
 * 2. PDF 文本层丢了公式（行列式/矩阵变成空白）时，渲染页面用视觉模型重写成 LaTeX；
 * 3. 文本层为空且是图片时，直接视觉转写；
 * 4. 其余情况把解析文本做一次公式规范化。
 */
async function parseOne(fileId: string): Promise<string> {
  const url = await signedUrl(fileId);
  const raw = await parseByDocumentApi(fileId);
  const isPdf = /\.pdf(\?|$)/i.test(url);
  const isWord = /\.docx?(\?|$)/i.test(url);

  if (isPdf && looksFormulaLost(raw)) {
    const visionText = await transcribePdfLazily(url);
    // 视觉转写本身已是 LaTeX，不再做二次改写，避免破坏公式
    if (visionText) return visionText;
  }

  // Word 文档的公式可能是 OMML 或老式公式对象，文本层常常只剩「计算行列式 .」这类残句
  if (!isPdf && (isWord || looksFormulaLost(raw) || !raw)) {
    const docxText = await recoverDocxLazily(url);
    if (docxText) return docxText;
  }

  if (raw) return raw;

  return await transcribeImageByVision(url);
}

/**
 * 解析结果缓存：同一份文档在「上传预热」与「正式发布」之间只解析一次。
 * 上传后立刻预热，教师填完表单点发布时基本能直接命中，不用再等一轮解析。
 */
const parseCache = new Map<string, { at: number; promise: Promise<string> }>();
const CACHE_TTL_MS = 60 * 60 * 1000;

/** 单份文档解析（带缓存与并发去重）：同一 fileId 的并发请求共用同一个 Promise */
function parseOneCached(fileId: string): Promise<string> {
  const hit = parseCache.get(fileId);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.promise;
  const promise = parseOne(fileId).catch(() => '');
  parseCache.set(fileId, { at: Date.now(), promise });
  return promise;
}

/** 上传成功后就地预热解析：不阻塞上传响应，发布时直接读缓存 */
export function warmDocumentText(fileId: string): void {
  void parseOneCached(fileId);
}

/**
 * 多份文档拼接前先去重：老师把同一份文档传两遍、或题目与答案传了同一份时，
 * 不处理就会出现整段题目/答案重复两遍。只去掉「几乎相同」的段落，正常的不同题不动。
 */
function dedupeTexts(texts: string[]): string[] {
  const slim = (value: string) => value.replace(/\s+/g, '');
  const kept: Array<{ raw: string; slim: string }> = [];
  for (const raw of texts) {
    const norm = slim(raw);
    if (!norm) continue;
    const index = kept.findIndex((item) => {
      if (item.slim === norm) return true;
      // 一段包含另一段、且占比足够高 → 视为重复内容，不是两道不同的题
      if (norm.length >= 40 && item.slim.includes(norm) && norm.length / item.slim.length >= 0.6) {
        return true;
      }
      if (item.slim.length >= 40 && norm.includes(item.slim) && item.slim.length / norm.length >= 0.6) {
        return true;
      }
      return false;
    });
    if (index < 0) {
      kept.push({ raw, slim: norm });
      continue;
    }
    // 新的一份更完整就替换旧的，避免把「只有半页」的版本留下
    if (norm.length > kept[index].slim.length) kept[index] = { raw, slim: norm };
  }
  return kept.map((item) => item.raw);
}

/**
 * 解析作业文档（PDF / Word / 图片）正文，并保证数学公式以可见的 LaTeX 文本呈现。
 * 教师发布作业（题目 / 答案文档）与学生提交作业共用同一链路。
 * 多份文档并行解析，避免串行等待把发布按钮挂住好几分钟。
 */
export async function parseDocumentTexts(
  fileIds: string[],
  options: { asQuestion?: boolean } = {},
): Promise<string> {
  if (fileIds.length === 0) return '';

  const texts = await Promise.all(
    fileIds.map(async (fileId) => {
      const text = await parseOneCached(fileId);
      if (!text) return '';
      // 题目文本只留题目：模型前言与「解：/答案：」段落一律去掉，题目解析区不再出现解答
      const cleaned = options.asQuestion ? sanitizeQuestionText(text) : text;
      return cleaned.slice(0, MAX_CHARS_PER_FILE);
    }),
  );

  return dedupeTexts(texts.filter(Boolean)).join('\n\n---\n\n');
}
