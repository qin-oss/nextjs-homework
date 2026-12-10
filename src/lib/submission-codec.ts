// src/lib/submission-codec.ts
// 批改结果等长文本入库前统一打包：
//   1) gzip 压缩，显著减小请求体（LaTeX 与中文批语压缩率通常 4~8 倍）
//   2) base64 编码，请求体只含 ASCII 安全字符，避免 LaTeX 中的 ${...}、\frac 等
//      序列被公网网关（阿里云 WAF）误判为命令注入 / SQL 注入而返回 403
import { gunzipSync, gzipSync } from 'node:zlib';

/** JSON -> gzip -> base64 */
export function packJson(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  try {
    const json = JSON.stringify(value);
    if (json.length === 0) return null;
    return gzipSync(Buffer.from(json, 'utf8'), { level: 9 }).toString('base64');
  } catch {
    return null;
  }
}

/** 纯文本 -> gzip -> base64（空串返回 null） */
export function packText(value: string | null | undefined): string | null {
  const text = (value ?? '').trim();
  if (!text) return null;
  try {
    return gzipSync(Buffer.from(text, 'utf8'), { level: 9 }).toString('base64');
  } catch {
    return null;
  }
}

/** base64 -> gunzip -> JSON */
export function unpackJson<T>(packed: unknown): T | null {
  if (typeof packed !== 'string' || packed.trim().length === 0) return null;
  try {
    const json = gunzipSync(Buffer.from(packed.trim(), 'base64')).toString('utf8');
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

/** base64 -> gunzip -> 文本 */
export function unpackText(packed: unknown): string | null {
  if (typeof packed !== 'string' || packed.trim().length === 0) return null;
  try {
    return gunzipSync(Buffer.from(packed.trim(), 'base64')).toString('utf8');
  } catch {
    return null;
  }
}

/** 读 packed 列，缺失时回退到历史明文列 */
export function readPacked<T>(packed: unknown, legacy: unknown): T | null {
  const fromPacked = unpackJson<T>(packed);
  if (fromPacked !== null) return fromPacked;
  return (legacy as T | null) ?? null;
}

/** 读 packed 文本列，缺失时回退到历史明文列 */
export function readPackedText(packed: unknown, legacy: unknown): string | null {
  const fromPacked = unpackText(packed);
  if (fromPacked !== null) return fromPacked;
  return typeof legacy === 'string' ? legacy : null;
}

/** submissions 行里可能出现的打包列 */
export interface PackedRow {
  answer_text?: string | null;
  recognized?: unknown;
  grading?: unknown;
  answer_text_packed?: string | null;
  recognized_packed?: string | null;
  grading_packed?: string | null;
  /** 人工纠正的旋转角度：有值时覆盖识别结果，老师和学生看到的方向就一致了 */
  image_rotation_fixed?: number | null;
}

/**
 * 方向策略：学生上传什么样就显示什么样。
 * 识别阶段让模型猜的旋转角度一律不用（实测它会把正立照片转倒），
 * 只有老师或学生手动点过旋转按钮之后，才按保存下来的角度（image_rotation_fixed）展示，
 * 这样教师端、学生端看到的方向始终一致。
 */
function applyRotation(recognized: unknown, fixed: unknown): unknown {
  if (!recognized || typeof recognized !== 'object') return recognized;
  const angle =
    typeof fixed === 'number' && Number.isFinite(fixed)
      ? (((Math.round(fixed / 90) * 90) % 360) + 360) % 360
      : 0;
  return { ...(recognized as Record<string, unknown>), image_rotation: angle };
}

/**
 * 把查询到的 submissions 行还原成业务对象：
 * 优先解包 *_packed 列，历史明文列作为兜底，并剔除 packed 字段不再外传。
 */
export function decodeSubmissionRow<T extends PackedRow>(row: T): T {
  const { answer_text_packed, recognized_packed, grading_packed, ...rest } = row;
  return {
    ...rest,
    answer_text: readPackedText(answer_text_packed, row.answer_text),
    recognized: applyRotation(readPacked(recognized_packed, row.recognized), row.image_rotation_fixed),
    grading: readPacked(grading_packed, row.grading),
  } as T;
}

/**
 * 作业批次校验：识别/批改结果里带了作业编号时，必须与当前作业一致。
 * 不一致说明这条结果属于别的作业（历史串批次数据），一律丢弃，
 * 让前端显示「未批改」而不是把上一份作业的分析展示出来。
 * 历史记录没有指纹（字段为空）时按同批次处理，不影响老数据。
 */
export function sameBatch<T extends { assignmentId?: string }>(
  payload: T | null | undefined,
  assignmentId: string,
): T | null {
  if (!payload) return null;
  if (payload.assignmentId && payload.assignmentId !== assignmentId) return null;
  return payload;
}
