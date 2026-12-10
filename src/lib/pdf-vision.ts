import { createCanvas, type Canvas } from '@napi-rs/canvas';
import { Config, LLMClient } from 'coder-coding-dev-sdk';

/** 最多转写前 3 页：作业文档通常 1-2 页，再多只增加成本 */
const MAX_PAGES = 3;
/** 目标渲染宽度：足以看清公式上下标，又不至于让图片过大 */
const TARGET_WIDTH = 1500;
/** 视觉转写输出上限 */
const MAX_OUTPUT_TOKENS = 4000;

const VISION_SYSTEM = `你是大学数学题目的转写助手。用户给你作业文档的页面图片，
请把页面中的题目完整转写成文字：
- 数学表达式一律用 LaTeX：行内 $...$，独立公式 $$...$$，矩阵与行列式用 \\begin{pmatrix}...\\end{pmatrix}、\\begin{vmatrix}...\\end{vmatrix}；
- 保留题号、选项、括号、单位、下划线空格等原有结构；
- 不要新增题目，不要解释，不要翻译成英文，按原文语言输出；
- 只输出转写后的题目文本。`;

interface PdfViewport {
  width: number;
  height: number;
}

interface PdfRenderTask {
  promise: Promise<void>;
}

interface PdfPage {
  getViewport(params: { scale: number }): PdfViewport;
  render(params: Record<string, unknown>): PdfRenderTask;
}

interface PdfDocument {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPage>;
}

interface PdfJsModule {
  getDocument(options: Record<string, unknown>): { promise: Promise<PdfDocument> };
}

/** 把 PDF 每页渲染成 PNG，供视觉模型阅读（PDF 文本层常丢公式，图片不会） */
export async function renderPdfPages(pdf: ArrayBuffer): Promise<Buffer[]> {
  // pdfjs 只在 legacy 目录提供 ESM 入口，交由运行时加载（已在 serverExternalPackages 排除打包）
  const pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfJsModule;

  const doc = await pdfjs.getDocument({
    data: new Uint8Array(pdf),
    useSystemFonts: true,
    isEvalSupported: false,
  }).promise;

  const pages: Buffer[] = [];
  const total = Math.min(doc.numPages, MAX_PAGES);

  for (let index = 1; index <= total; index += 1) {
    const page = await doc.getPage(index);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(2, TARGET_WIDTH / Math.max(1, base.width));
    const viewport = page.getViewport({ scale });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const context = canvas.getContext('2d');

    await page.render({
      canvasContext: context,
      viewport,
      canvasFactory: {
        create: (width: number, height: number) => {
          const created = createCanvas(Math.ceil(width), Math.ceil(height));
          return { canvas: created, context: created.getContext('2d') };
        },
        reset: (target: { canvas: Canvas }, width: number, height: number) => {
          target.canvas.width = Math.ceil(width);
          target.canvas.height = Math.ceil(height);
        },
        destroy: (target: { canvas: Canvas }) => {
          target.canvas.width = 0;
          target.canvas.height = 0;
        },
      },
    }).promise;

    pages.push(canvas.toBuffer('image/png'));
  }

  return pages;
}

/** 用视觉模型把页面图片转写成带 LaTeX 的题目文本 */
export async function transcribeImages(images: Buffer[]): Promise<string> {
  if (images.length === 0) return '';

  const parts: Array<Record<string, unknown>> = [
    { type: 'text', text: `请转写这 ${images.length} 页作业题目。` },
  ];
  for (const image of images) {
    parts.push({
      type: 'image_url',
      image_url: {
        url: `data:image/png;base64,${image.toString('base64')}`,
        detail: 'high',
      },
    });
  }

  try {
    const client = new LLMClient(new Config());
    const response = await client.invoke(
      [
        { role: 'system', content: VISION_SYSTEM },
        { role: 'user', content: parts as never },
      ],
      { temperature: 0.1, maxTokens: MAX_OUTPUT_TOKENS },
    );
    return (response.content ?? '').trim();
  } catch {
    return '';
  }
}

/** PDF 转写：下载原文件 → 渲染页面 → 视觉模型转写 */
export async function transcribePdfByVision(url: string): Promise<string> {
  try {
    const response = await fetch(url);
    if (!response.ok) return '';
    const pages = await renderPdfPages(await response.arrayBuffer());
    return await transcribeImages(pages);
  } catch {
    return '';
  }
}

/**
 * 判断解析文本是否「丢了公式」：
 * 出现了行列式、矩阵、积分等关键词，却几乎没有数学符号，说明 PDF 文本层把公式丢掉了。
 */
export function looksFormulaLost(text: string): boolean {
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
