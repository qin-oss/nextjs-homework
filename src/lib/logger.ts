import { NextResponse } from 'next/server';

type Level = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_WEIGHT: Record<Level, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function threshold(): number {
  const raw = (process.env.LOG_LEVEL ?? 'debug').toLowerCase();
  return LEVEL_WEIGHT[raw as Level] ?? LEVEL_WEIGHT.debug;
}

/** 结构化日志，输出到 stdout / stderr（部署后由平台"应用运行日志"采集） */
export function log(level: Level, event: string, data: Record<string, unknown> = {}) {
  if (LEVEL_WEIGHT[level] < threshold()) return;
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    event,
    ...data,
  });
  if (level === 'error') {
    console.error(line);
  } else {
    console.log(line);
  }
}

export function newRequestId(): string {
  return crypto.randomUUID();
}

export function requestIdOf(request: Request): string {
  return request.headers.get('x-request-id') ?? newRequestId();
}

type RouteHandler<C> = (request: Request, context: C) => Promise<Response>;

/**
 * 全局 HTTP 访问日志包装器：记录每个请求的方法、路径（不含 query）、状态码与耗时。
 * 异常时向 stderr 输出错误类型、消息与完整堆栈，并透出原始错误。
 */
export function withApiLogging<C>(routeName: string, handler: RouteHandler<C>): RouteHandler<C> {
  return async (request, context) => {
    const requestId = requestIdOf(request);
    const startedAt = Date.now();
    const pathname = new URL(request.url).pathname;

    try {
      const response = await handler(request, context);
      log('info', 'http_request', {
        requestId,
        route: routeName,
        method: request.method,
        pathname,
        status: response.status,
        durationMs: Date.now() - startedAt,
      });
      response.headers.set('x-request-id', requestId);
      return response;
    } catch (error) {
      const isError = error instanceof Error;
      log('error', 'http_request_failed', {
        requestId,
        route: routeName,
        method: request.method,
        pathname,
        status: 500,
        durationMs: Date.now() - startedAt,
        errorType: isError ? error.name : typeof error,
        errorMessage: isError ? error.message : String(error),
        stack: isError ? error.stack : undefined,
      });
      return NextResponse.json(
        { error: '服务暂时不可用，请稍后重试', requestId },
        { status: 500, headers: { 'x-request-id': requestId } },
      );
    }
  };
}
