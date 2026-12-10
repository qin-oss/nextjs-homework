import { NextResponse } from 'next/server';
import { StorageClient } from 'coder-coding-dev-sdk';
import { log, requestIdOf, withApiLogging } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ fileId: string }> };

/** 常见类型到扩展名：嗅探失败时兜底 */
const EXT_BY_TYPE: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/gif': 'gif',
  'application/zip': 'zip',
};

function hexHead(buffer: ArrayBuffer, bytes: number): string {
  const view = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, bytes));
  let out = '';
  for (const byte of view) out += byte.toString(16).padStart(2, '0');
  return out;
}

/**
 * 由文件头推断真实类型。
 * 对象存储统一返回 application/octet-stream，浏览器拿不到扩展名——
 * 学生下载「题目文档.pdf」打不开、作业照片在 <img> 里显示不出来，都是这个原因。
 */
function sniffKind(buffer: ArrayBuffer): { mime: string; ext: string } | null {
  const head = hexHead(buffer, 4);
  if (head.startsWith('25504446')) return { mime: 'application/pdf', ext: 'pdf' };
  if (head.startsWith('ffd8ff')) return { mime: 'image/jpeg', ext: 'jpg' };
  if (head.startsWith('89504e47')) return { mime: 'image/png', ext: 'png' };
  if (head.startsWith('47494638')) return { mime: 'image/gif', ext: 'gif' };

  // zip 容器：docx / xlsx 都是 zip，用前 32KB 明文字节判断
  if (head.startsWith('504b0304')) {
    const scope = Math.min(buffer.byteLength, 32768);
    const plain = new TextDecoder('latin1').decode(new Uint8Array(buffer, 0, scope));
    if (plain.includes('word/')) {
      return {
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        ext: 'docx',
      };
    }
    if (plain.includes('xl/')) {
      return {
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        ext: 'xlsx',
      };
    }
    return { mime: 'application/zip', ext: 'zip' };
  }

  if (head.startsWith('52494646') && buffer.byteLength > 12) {
    const riff = new TextDecoder('latin1').decode(new Uint8Array(buffer, 8, 4));
    if (riff === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  }

  return null;
}

/**
 * GET /api/files/:fileId
 * 由服务端把对象存储内容代理转发给浏览器：
 * - 默认内联返回（供 <img src> 直接展示作业照片）
 * - `?download=1&name=xxx` 返回附件（前端 fetch + blob 下载，跨域签名链接无法直接读）
 * 响应头额外给出 `X-File-Ext` / `X-File-Mime`，前端据此拼出带正确扩展名的文件名。
 * 图片标签无法携带 Authorization 头，因此该路由不做登录校验，
 * 依赖 fileId 为随机 UUID 不被枚举；无效 fileId 返回 404 而不是 500。
 */
export const GET = withApiLogging<RouteContext>('files.proxy', async (request, context) => {
  const { fileId } = await context.params;
  const requestId = requestIdOf(request);
  const search = new URL(request.url).searchParams;
  const asAttachment = search.get('download') === '1';

  try {
    const storage = new StorageClient();
    const info = await storage.getFile({ fileId, expiresInSeconds: 600 });
    const upstream = await fetch(info.url);
    if (!upstream.ok) {
      throw new Error(`对象存储返回 ${upstream.status}`);
    }

    const buffer = await upstream.arrayBuffer();
    const upstreamType = (upstream.headers.get('content-type') ?? '').split(';')[0].trim();
    const sniffed = sniffKind(buffer);
    const contentType =
      sniffed?.mime ??
      (upstreamType && upstreamType !== 'application/octet-stream'
        ? upstreamType
        : 'application/octet-stream');
    const ext = sniffed?.ext ?? EXT_BY_TYPE[contentType] ?? 'bin';

    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Cache-Control': 'private, max-age=300',
      'Content-Length': String(buffer.byteLength),
      'X-File-Ext': ext,
      'X-File-Mime': contentType,
    };

    if (asAttachment) {
      const fallbackName = `${fileId}.${ext}`;
      // 去掉会破坏 header 的字符；中文名走 RFC 5987 的 filename*
      const requested = (search.get('name') || fallbackName).replace(/["\\\r\n]/g, '').slice(0, 100);
      // 前端传来的名字可能带着错的扩展名（历史代码写死 .pdf），这里统一纠正
      const base = requested.replace(/\.[a-z0-9]{1,8}$/i, '') || fileId;
      const fileName = `${base}.${ext}`;
      const encoded = encodeURIComponent(fileName);
      headers['Content-Disposition'] = `attachment; filename="${encoded}"; filename*=UTF-8''${encoded}`;
    }

    return new NextResponse(buffer, { status: 200, headers });
  } catch (error) {
    log('warn', 'file_proxy_miss', {
      requestId,
      fileId,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: '文件不存在或已过期' }, { status: 404 });
  }
});
