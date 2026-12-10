import * as CFB from 'cfb';

/**
 * 解析 Word 老式公式对象（Microsoft 公式 3.0 / MathType）里的 MTEF 数据。
 *
 * docx 中的这类公式以 OLE 对象保存：`word/embeddings/oleObjectN.bin` 是复合文档，
 * 内部的 `Equation Native` 流就是 MTEF 字节流。MTEF 里字符是确定的 Unicode/ASCII，
 * 矩阵、模板也有明确记录，因此可以稳定取出「字符 + 矩阵结构」。
 *
 * 注意：公式体之前还有一批定义记录（编码、字体、公式偏好、字号），
 * 这些记录内部是字符串和参数，逐字节扫描会把里面的字母、数字误判成字符甚至矩阵记录，
 * 于是出现「矩阵维度 115x32」「数字被串成一长串」这类错乱。因此必须先跳过定义区，
 * 再从公式体起点按记录顺序抽取。
 */

/** EQNOLEFILEHDR 固定 28 字节，之后才是 MTEF 数据 */
const OLE_STREAM_HEADER = 28;
/** MTEF 头：version + platform + product + productVersion + productSubVersion */
const MTEF_HEADER_LENGTH = 5;

const RECORD_END = 0x00;
const RECORD_LINE = 0x01;
const RECORD_CHAR = 0x02;
const RECORD_MATRIX = 0x05;
const RECORD_COLOR_DEF = 0x10;
const RECORD_FONT_DEF = 0x11;
const RECORD_FULL = 0x0a;
const RECORD_ENCODING_DEF = 0x13;

/**
 * 允许纳入字符流的非 ASCII 数学符号。
 * MTEF 把负号这类符号存成独立记录（负号是 U+2212），只接受已知符号，
 * 避免把字体号、模板参数误当成字符。
 */
const MATH_SYMBOLS = new Set([
  '−', '×', '÷', '±', '∓', '≤', '≥', '≠', '≈', '≡', '∞', '∑', '∏', '∫', '∂', '√',
  '∈', '∉', '⊂', '⊃', '∪', '∩', '→', '⇒', '⇔', '°', '′', '″',
  'α', 'β', 'γ', 'δ', 'ε', 'θ', 'λ', 'μ', 'ν', 'ξ', 'π', 'ρ', 'σ', 'τ', 'φ', 'χ', 'ψ', 'ω',
  'Δ', 'Γ', 'Θ', 'Λ', 'Ξ', 'Π', 'Σ', 'Φ', 'Ψ', 'Ω',
]);

/** 符号字符 → LaTeX 片段 */
const SYMBOL_LATEX: Record<string, string> = {
  '−': '-',
  '×': '\\times ',
  '÷': '\\div ',
  '±': '\\pm ',
  '≤': '\\le ',
  '≥': '\\ge ',
  '≠': '\\ne ',
  '≈': '\\approx ',
  '∞': '\\infty ',
  '∑': '\\sum ',
  '∏': '\\prod ',
  '∫': '\\int ',
  '∂': '\\partial ',
  'α': '\\alpha ',
  'β': '\\beta ',
  'γ': '\\gamma ',
  'δ': '\\delta ',
  'ε': '\\varepsilon ',
  'θ': '\\theta ',
  'λ': '\\lambda ',
  'μ': '\\mu ',
  'π': '\\pi ',
  'σ': '\\sigma ',
  'φ': '\\varphi ',
  'ω': '\\omega ',
  'Δ': '\\Delta ',
  'Σ': '\\Sigma ',
  'Ω': '\\Omega ',
};

const SYMBOL_PATTERN =
  /[−×÷±∓≤≥≠≈≡∞∑∏∫∂√∈∉⊂⊃∪∩→⇒⇔°′″αβγδεθλμνξπρστφχψωΔΓΘΛΞΠΣΦΨΩ]/g;

/** 把符号字符转成 LaTeX，未知字符原样保留 */
function latexifySymbols(text: string): string {
  return text.replace(SYMBOL_PATTERN, (char) => SYMBOL_LATEX[char] ?? char);
}

const isPrintable = (byte: number) => byte >= 0x20 && byte <= 0x7e;

/** 公式里的一块内容：连续文本，或者一个矩阵 */
export type FormulaPiece =
  | { kind: 'text'; value: string }
  | { kind: 'matrix'; rows: number; cols: number; cells: string[] };

export interface EquationFormula {
  /** MTEF 版本：3 = 公式 3.0，5 = MathType 5+ */
  version: number;
  /** 按出现顺序提取的可见字符，例如 `D=20043100...` */
  characters: string;
  /** 第一个矩阵/行列式维度，非矩阵结构为 null */
  matrix: { rows: number; cols: number } | null;
  /** 全部矩阵维度（一个公式里可能有多组行列式） */
  matrices: { rows: number; cols: number }[];
  /** 按记录顺序拆好的文本与矩阵片段 */
  pieces: FormulaPiece[];
  /** 结构判不准时的提示，如「疑似矩阵 2x4」 */
  hints: string[];
}

/** 从 OLE 复合文档中取出 Equation Native 流 */
function readEquationStream(bytes: Uint8Array): Buffer | null {
  try {
    const container = CFB.read(Buffer.from(bytes), { type: 'buffer' });
    const entry = container.FileIndex.find((item) => item.name === 'Equation Native');
    if (!entry || !entry.content) return null;
    return Buffer.from(entry.content as Uint8Array);
  } catch {
    return null;
  }
}

/** 计算 MTEF 记录流起点：v5 在头部之后还有以 0 结尾的应用标识（如 DSMT5） */
function bodyOffset(stream: Buffer): { start: number; version: number } {
  const version = stream[OLE_STREAM_HEADER] ?? 0;
  let start = OLE_STREAM_HEADER + MTEF_HEADER_LENGTH;
  if (version === 5) {
    while (start < stream.length && stream[start] !== 0) start += 1;
    start += 1;
  }
  return { start, version };
}

/**
 * 跳到公式体起点。
 * 编码定义（0x13）、字体定义（0x11）后面跟着以 0 结尾的字符串，颜色定义（0x10）是定长；
 * 公式偏好（0x12）与字号表长度不固定，因此只认「结构完整的 FULL / LINE 记录」作为公式体起点。
 */
function findBodyOffset(stream: Buffer, start: number): number {
  let i = start;
  let guard = 0;
  while (i + 2 < stream.length && guard < 256) {
    guard += 1;
    const type = stream[i];

    if (type === RECORD_ENCODING_DEF || type === RECORD_FONT_DEF) {
      let j = i + 2;
      while (j < stream.length && stream[j] !== 0) j += 1;
      i = j + 1;
      continue;
    }
    if (type === RECORD_COLOR_DEF) {
      i += 9;
      continue;
    }
    if (type === RECORD_FULL || type === RECORD_LINE) {
      const next = stream[i + 2];
      const plausible =
        next === RECORD_END ||
        next === RECORD_LINE ||
        next === RECORD_CHAR ||
        next === 0x03 ||
        next === 0x04 ||
        next === RECORD_MATRIX ||
        next === RECORD_FULL;
      if (plausible) return i;
    }
    i += 1;
  }
  return start;
}

/**
 * 读一条字符记录。
 * 常见排布：
 * - `02 options char16`：符号字符（负号 U+2212、希腊字母等），4 字节；
 * - `02 options typeface char16`：5 字节；
 * - `02 options char8 00` / v3 的 `02 options char8`：ASCII 数字、字母。
 */
function readCharRecord(
  stream: Buffer,
  i: number,
  version: number,
): { char: string; next: number } | null {
  if (stream[i] !== RECORD_CHAR) return null;

  if (i + 3 < stream.length) {
    const symbol = String.fromCharCode(stream[i + 2] | (stream[i + 3] << 8));
    if (MATH_SYMBOLS.has(symbol)) return { char: symbol, next: i + 4 };
  }
  if (i + 4 < stream.length) {
    const symbol = String.fromCharCode(stream[i + 3] | (stream[i + 4] << 8));
    if (MATH_SYMBOLS.has(symbol)) return { char: symbol, next: i + 5 };
  }
  if (i + 4 < stream.length && stream[i + 4] === 0x00 && isPrintable(stream[i + 3])) {
    return { char: String.fromCharCode(stream[i + 3]), next: i + 5 };
  }
  if (i + 3 < stream.length && stream[i + 3] === 0x00 && isPrintable(stream[i + 2])) {
    return { char: String.fromCharCode(stream[i + 2]), next: i + 4 };
  }
  // 公式 3.0：单字节字符，没有结尾的 0
  if (version === 3 && i + 2 < stream.length && isPrintable(stream[i + 2])) {
    return { char: String.fromCharCode(stream[i + 2]), next: i + 3 };
  }
  return null;
}

/** 读矩阵记录：`05 options valign hjust vjust rows cols`（v3 少一字节对齐） */
function readMatrixRecord(
  stream: Buffer,
  i: number,
  version: number,
): { rows: number; cols: number; next: number } | null {
  if (stream[i] !== RECORD_MATRIX || i + 6 >= stream.length) return null;
  const rows = version === 3 ? stream[i + 4] : stream[i + 5];
  const cols = version === 3 ? stream[i + 5] : stream[i + 6];
  if (rows < 1 || rows > 12 || cols < 1 || cols > 12) return null;
  return { rows, cols, next: i + 7 };
}

/** 矩阵单元格允许的内容：数字、字母、希腊字母、小数点，可带前导负号 */
const CELL_VALUE = /^[-+]?[\dA-Za-z.α-ωΑ-Ω]+$/;

/**
 * 判断待填结构是不是真的矩阵。
 * 记录结构偶尔会被误判（把 `2×2-4×45` 当成 2x4 矩阵），
 * 因此要求元素数量正好等于行列数，且每个元素都是数字/字母而不是运算符。
 */
function isRealMatrix(rows: number, cols: number, cells: string[]): boolean {
  if (cells.length !== rows * cols) return false;
  return cells.every((cell) => CELL_VALUE.test(cell));
}

/**
 * 按记录顺序抽取内容。
 *
 * 矩阵记录后面紧跟的元素字符记录就是它的单元格，因此用「矩阵待填」状态收集：
 * 负号记录先存起来，等数字记录到了拼成 `-3`。
 * 元素数量或类型对不上就退回普通文本，并在 hints 里留下维度线索，
 * 交给下游模型结合题干重建，绝不硬凑一个假矩阵。
 */
function scanPieces(
  stream: Buffer,
  start: number,
  version: number,
): { pieces: FormulaPiece[]; hints: string[] } {
  const pieces: FormulaPiece[] = [];
  const hints: string[] = [];
  let text = '';
  let pending: { rows: number; cols: number; cells: string[] } | null = null;
  let sign = '';
  let i = start;

  const flushText = () => {
    if (text) {
      pieces.push({ kind: 'text', value: text });
      text = '';
    }
  };

  const pushMatrix = (rows: number, cols: number, cells: string[]) => {
    flushText();
    pieces.push({ kind: 'matrix', rows, cols, cells });
  };

  const settlePending = () => {
    if (!pending) return;
    const { rows, cols, cells } = pending;
    if (isRealMatrix(rows, cols, cells)) {
      pushMatrix(rows, cols, cells);
    } else {
      text += `${sign}${cells.join('')}`;
      if (rows > 1 || cols > 1) hints.push(`疑似 ${rows}x${cols} 矩阵结构`);
    }
    sign = '';
    pending = null;
  };

  while (i < stream.length) {
    const byte = stream[i];

    const char = readCharRecord(stream, i, version);
    if (char) {
      if (pending) {
        if (char.char === '-' || char.char === '+') {
          sign = char.char === '-' ? '-' : '';
          i = char.next;
          continue;
        }
        pending.cells.push(`${sign}${char.char}`);
        sign = '';
        if (pending.cells.length >= pending.rows * pending.cols) {
          const { rows, cols, cells } = pending;
          if (isRealMatrix(rows, cols, cells)) {
            pushMatrix(rows, cols, cells);
            pending = null;
          } else {
            // 结构不符：继续收集，交给 settlePending 统一处理
            pending.cells = cells;
          }
        }
      } else {
        text += char.char;
      }
      i = char.next;
      continue;
    }

    if (byte === RECORD_MATRIX) {
      const dims = readMatrixRecord(stream, i, version);
      if (dims) {
        settlePending();
        pending = { rows: dims.rows, cols: dims.cols, cells: [] };
        i = dims.next;
        continue;
      }
    }

    if (byte === RECORD_END) {
      // 结束记录夹在矩阵元素之间很常见，不能据此结算矩阵，
      // 一结算就把没收集完的元素压回普通文本，行列结构就丢了
      sign = '';
      i += 1;
      continue;
    }

    i += 1;
  }

  settlePending();
  flushText();
  return { pieces, hints };
}

/**
 * 极短公式的兜底：像「方阵 A」里的单个字母，MTEF 记录可能只写了一条很短的字符记录，
 * 结构化扫描认不出来。这里直接取公式体区域里可见的字符，至少不丢字母。
 */
function rawCharacters(stream: Buffer, start: number): string {
  let out = '';
  for (let i = start; i < stream.length; i += 1) {
    const byte = stream[i];
    if (isPrintable(byte)) {
      out += String.fromCharCode(byte);
      continue;
    }
    const double = i + 1 < stream.length ? String.fromCharCode(byte | (stream[i + 1] << 8)) : '';
    if (double && MATH_SYMBOLS.has(double)) {
      out += double;
      i += 1;
    }
  }
  return out.replace(/[A-Za-z0-9]{12,}/g, '').trim();
}

/**
 * 老式公式对象开头孤立的 '-' 往往是矩阵画线或分隔标记，不是负号（例如 AX=0 变成 -AX=0）。
 * 只在碎片很短、且 '-' 后面不是数字时剔除，保证 -176 这类真负号不被改掉。
 */
function stripLeadingDash(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= 6 && /^-(?!\s*[\d.])/.test(trimmed)) return trimmed.slice(1).trimStart();
  return trimmed;
}

/** 解析公式对象二进制，失败返回 null（上层按无法识别处理） */
export function parseEquationObject(bytes: Uint8Array): EquationFormula | null {
  const stream = readEquationStream(bytes);
  if (!stream || stream.length <= OLE_STREAM_HEADER) return null;

  const { start, version } = bodyOffset(stream);
  if (start >= stream.length) return null;

  const bodyStart = findBodyOffset(stream, start);
  const { pieces, hints } = scanPieces(stream, bodyStart, version);

  if (pieces.length === 0) {
    const fallback = rawCharacters(stream, bodyStart) || rawCharacters(stream, start);
    if (!fallback) return null;
    const cleaned = stripLeadingDash(fallback.replace(/−/g, '-'));
    return {
      version,
      characters: cleaned,
      matrix: null,
      matrices: [],
      pieces: [{ kind: 'text', value: cleaned }],
      hints,
    };
  }

  // U+2212 与 ASCII 减号统一成 '-'，下游按负号处理
  const normalized = pieces.map((piece) =>
    piece.kind === 'text'
      ? { ...piece, value: stripLeadingDash(piece.value.replace(/−/g, '-')) }
      : piece,
  );
  const characters = normalized
    .map((piece) => (piece.kind === 'text' ? piece.value : piece.cells.join('')))
    .join('');
  const matrices = normalized
    .filter((piece): piece is Extract<FormulaPiece, { kind: 'matrix' }> => piece.kind === 'matrix')
    .map((piece) => ({ rows: piece.rows, cols: piece.cols }));

  if (!characters && matrices.length === 0) return null;

  return {
    version,
    characters,
    matrix: matrices[0] ?? null,
    matrices,
    pieces: normalized,
    hints,
  };
}

/** 单个矩阵单元格转成 LaTeX 片段 */
function cellToLatex(cell: string): string {
  const trimmed = cell.trim();
  if (!trimmed) return '\\square';
  return latexifySymbols(trimmed);
}

/**
 * 把解析结果拼成 LaTeX。
 * 文本与矩阵按记录顺序还原：矩阵变成 vmatrix / pmatrix，前后的 D=、=-176 等原样保留，
 * 元素自带的负号也不会丢。
 */
export function formulaToLatex(
  formula: EquationFormula,
  bracket: 'vmatrix' | 'pmatrix',
): string {
  const pieces = formula.pieces ?? [];
  if (pieces.length === 0) {
    const plain = latexifySymbols((formula.characters ?? '').trim());
    return plain ? `$${plain}$` : '';
  }

  const parts: string[] = [];
  for (const piece of pieces) {
    if (piece.kind === 'text') {
      const value = latexifySymbols(piece.value).trim();
      if (value) parts.push(value);
      continue;
    }
    const rows: string[] = [];
    for (let r = 0; r < piece.rows; r += 1) {
      const cells = piece.cells.slice(r * piece.cols, (r + 1) * piece.cols).map(cellToLatex);
      rows.push(cells.join(' & '));
    }
    parts.push(`\\begin{${bracket}} ${rows.join(' \\\\ ')} \\end{${bracket}}`);
  }

  const body = parts.join(' ').trim();
  return body ? `$${body}$` : '';
}

/**
 * 把解析结果描述成一段人可读的碎片，交给模型结合题干重建公式。
 * 矩阵写成「矩阵 3x3: 1 0 0; 5 1 0; 0 3 2」，模型据此恢复方阵位置与行数。
 */
export function describeFormula(formula: EquationFormula): string {
  const parts: string[] = [];
  for (const piece of formula.pieces ?? []) {
    if (piece.kind === 'text') {
      if (piece.value.trim()) parts.push(piece.value);
      continue;
    }
    const rows: string[] = [];
    for (let r = 0; r < piece.rows; r += 1) {
      rows.push(piece.cells.slice(r * piece.cols, (r + 1) * piece.cols).join(' '));
    }
    parts.push(`[矩阵 ${piece.rows}x${piece.cols}: ${rows.join('; ')}]`);
  }
  const text = parts.join('').trim();
  const hint = (formula.hints ?? []).length > 0 ? `（${formula.hints.join('、')}）` : '';
  return `${text}${hint}`.trim();
}
