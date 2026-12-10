import { NextResponse, type NextRequest } from 'next/server';

/**
 * 全局请求入口（Next.js 16 proxy 约定）：
 * 为每个请求生成/透传 requestId，并记录页面级访问日志。
 * 接口请求的完整状态码与耗时由 app/api/** 中的 withApiLogging 记录。
 */
export default function proxy(request: NextRequest) {
  const requestId = request.headers.get('x-request-id') ?? crypto.randomUUID();
  const headers = new Headers(request.headers);
  headers.set('x-request-id', requestId);

  const response = NextResponse.next({ request: { headers } });
  response.headers.set('x-request-id', requestId);

  const pathname = request.nextUrl.pathname;
  if (!pathname.startsWith('/api/')) {
    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'info',
        event: 'http_request',
        requestId,
        method: request.method,
        pathname,
        status: 200,
        durationMs: 0,
        phase: 'proxy',
      }),
    );
  }

  return response;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\.(?:png|jpg|jpeg|svg|webp|ico)).*)'],
};
