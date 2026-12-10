import { NextRequest, NextResponse } from 'next/server';
import { StorageClient } from 'coder-coding-dev-sdk';

// 文件业务 ID 是 32 位十六进制，先做格式校验再转发，避免把任意路径带进 SDK。
const FILE_ID_PATTERN = /^[a-f0-9]{32}$/;
// 平台签名链接默认 24 小时有效；缓存 1 小时，留足余量避免下发即将过期的链接。
const CACHE_TTL_MS = 60 * 60 * 1000;

const signedUrlCache = new Map<string, { url: string; expiresAt: number }>();

/**
 * 将 fileId 解析为对象存储的带签名访问链接，并以 302 重定向交给网关直出字节。
 *
 * 不在这里代理字节流：图片、视频可能很大，经过 Node 进程既占内存又让响应受应用实例带宽限制。
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ fileId: string }> },
) {
  const { fileId } = await params;
  if (!FILE_ID_PATTERN.test(fileId)) {
    return NextResponse.json({ error: 'invalid fileId' }, { status: 400 });
  }

  const cached = signedUrlCache.get(fileId);
  if (cached && cached.expiresAt > Date.now()) {
    return NextResponse.redirect(cached.url, 302);
  }

  try {
    const client = new StorageClient();
    const file = await client.getFile({ fileId });
    if (!file?.url) {
      return NextResponse.json({ error: 'no url' }, { status: 502 });
    }
    signedUrlCache.set(fileId, { url: file.url, expiresAt: Date.now() + CACHE_TTL_MS });
    return NextResponse.redirect(file.url, 302);
  } catch {
    // SDK 对 403（不属于本项目）与 404（不存在）都会抛错，统一按未找到处理，不泄露归属信息。
    signedUrlCache.delete(fileId);
    return NextResponse.json({ error: 'not found' }, { status: 404 });
  }
}