import { log } from './logger';

/**
 * SSE 响应封装：统一事件格式 `data: {json}\n\n`，带心跳与中断处理。
 * 供批改工作流等长任务流式返回使用。
 */
export function sseResponse<TEvent>(
  request: Request,
  runner: (send: (event: TEvent) => void) => Promise<void>,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (event: TEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          closed = true;
        }
      };

      const heartbeat = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(': keep-alive\n\n'));
        } catch {
          closed = true;
        }
      }, 15000);

      const onAbort = () => {
        closed = true;
      };
      request.signal.addEventListener('abort', onAbort);

      try {
        await runner(send);
      } catch (error) {
        const isError = error instanceof Error;
        log('error', 'sse_workflow_failed', {
          errorType: isError ? error.name : typeof error,
          errorMessage: isError ? error.message : String(error),
          stack: isError ? error.stack : undefined,
        });
        send({ type: 'error', message: isError ? error.message : '处理失败，请重试' } as TEvent);
      } finally {
        clearInterval(heartbeat);
        request.signal.removeEventListener('abort', onAbort);
        closed = true;
        try {
          controller.close();
        } catch {
          /* 流已关闭 */
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
