import { getSupabase } from './supabase';

/** 前端统一请求封装：自动带上登录态 access token，统一错误信息提取 */

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function authHeaders(): Promise<Headers> {
  const headers = new Headers();
  headers.set('Content-Type', 'application/json');
  const {
    data: { session },
  } = await getSupabase().auth.getSession();
  if (session?.access_token) {
    headers.set('Authorization', `Bearer ${session.access_token}`);
  }
  return headers;
}

async function readError(response: Response): Promise<string> {
  const data = (await response.json().catch(() => ({}))) as { error?: string; message?: string };
  return data.error || data.message || `请求失败 (${response.status})`;
}

export async function apiGet<T>(path: string): Promise<T> {
  const response = await fetch(path, {
    headers: await authHeaders(),
    cache: 'no-store',
  });
  if (!response.ok) throw new ApiError(await readError(response), response.status);
  return (await response.json()) as T;
}

/** 下载文件（Excel 等二进制）：带登录态取回 blob 再触发浏览器保存 */
export async function apiDownload(path: string, filename: string): Promise<void> {
  const headers = await authHeaders();
  headers.delete('Content-Type');
  const response = await fetch(path, { headers, cache: 'no-store' });
  if (!response.ok) throw new ApiError(await readError(response), response.status);
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export async function apiPost<T>(path: string, body: unknown = {}): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new ApiError(await readError(response), response.status);
  return (await response.json()) as T;
}

export async function apiPatch<T>(path: string, body: unknown = {}): Promise<T> {
  const response = await fetch(path, {
    method: 'PATCH',
    headers: await authHeaders(),
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new ApiError(await readError(response), response.status);
  return (await response.json()) as T;
}

export async function apiDelete<T>(path: string): Promise<T> {
  const response = await fetch(path, {
    method: 'DELETE',
    headers: await authHeaders(),
  });
  if (!response.ok) throw new ApiError(await readError(response), response.status);
  return (await response.json()) as T;
}

/** 流式接口（SSE）请求：返回已校验的 Response，调用方自行读取 body */
export async function apiStream(path: string, body: unknown): Promise<Response> {
  const response = await fetch(path, {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify(body),
  });
  if (!response.ok || !response.body) {
    throw new ApiError(await readError(response), response.status);
  }
  return response;
}

/** 逐条解析 SSE `data:` 事件 */
export async function consumeSse<TEvent>(
  response: Response,
  onEvent: (event: TEvent) => void,
): Promise<void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const chunks = buffer.split('\n\n');
    buffer = chunks.pop() ?? '';
    for (const chunk of chunks) {
      const dataLine = chunk.split('\n').find((line) => line.startsWith('data:'));
      if (!dataLine) continue;
      try {
        onEvent(JSON.parse(dataLine.slice(5).trim()) as TEvent);
      } catch {
        /* 心跳与不完整片段忽略 */
      }
    }
  }
}
