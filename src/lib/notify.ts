import { callChaoxingBiz } from '@/lib/auth';

/**
 * 学习通站内信发送接口。
 * 超星 Cookie 只在平台服务端，必须经 callChaoxingBiz 代理，禁止浏览器直连超星域名。
 */
const NOTICE_SEND_URL =
  'https://notice.chaoxing.com/apis/pp/notice_AiSendNotice?crossOrigin=true';

export interface NoticeResult {
  ok: boolean;
  message?: string;
}

/** 幂等标识：同一条通知重试时复用，这里每次发送动作生成一次 */
function createNoticeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `notice-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

/** 应用对外的访问地址：优先用平台注入的域名，保证手机端也能打开 */
export function resolveAppBaseUrl(): string {
  const configured =
    process.env.CODER_PROJECTS_DOMAIN?.trim() || process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  /*
   * 浏览器端调用时非 NEXT_PUBLIC_ 变量不会被注入前端，
   * 退回当前站点地址，保证发到学习通的链接是能点的绝对地址。
   */
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin.replace(/\/+$/, '');
  }
  return '';
}

/**
 * 拼「去作答」的地址：优先用 6 位短码（?a=ab12cd），
 * 站内信正文里只出现很短一行，不会铺满三行长链接。
 */
export function buildAssignmentLink(assignmentId: string, shortCode?: string | null): string {
  const base = resolveAppBaseUrl();
  const code = (shortCode ?? '').trim();
  /* 短码是不可信输入，只放行字母数字，其余退回作业 id */
  const safeCode = /^[a-z0-9]{4,12}$/i.test(code) ? code : '';
  const path = safeCode
    ? `/?a=${encodeURIComponent(safeCode)}`
    : `/?assignment=${encodeURIComponent(assignmentId)}`;
  return base ? `${base}${path}` : path;
}

async function postNotice(form: Record<string, string | number>): Promise<
  { ok: true } | { ok: false; message: string }
> {
  const data = await callChaoxingBiz<{ result?: number; errorMsg?: string }>(
    NOTICE_SEND_URL,
    form,
  );
  if (data?.result === 1) return { ok: true };
  return { ok: false, message: data?.errorMsg || '站内信发送失败' };
}

/**
 * 以当前登录教师身份给学生发一条普通站内信。
 * 不抛异常：提醒发不出去也不能影响打回、给分等主流程。
 *
 * 上游是非富文本接口：正文图片既不能挂超链接，又会被客户端按容器宽度放大成整屏大图。
 * 所以这里不再塞图片，只把入口收成正文最后一行短链接（?a=<短码>），
 * 一条消息一个入口，点一下就落到这份作业的重做页。
 */
export async function sendChaoxingNotice(options: {
  title: string;
  content: string;
  touids: Array<string | null | undefined>;
  linkUrl?: string;
}): Promise<NoticeResult> {
  const touids = options.touids
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter((id) => id.length > 0);
  if (touids.length === 0) {
    return { ok: false, message: '该学生没有学习通身份' };
  }

  /* 正文尽量短：一句说明 + 一行入口，不出现整串 UUID */
  const content = [options.content.trim(), options.linkUrl ? `去作答：${options.linkUrl}` : '']
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 2000);

  try {
    const result = await postNotice({
      title: options.title.slice(0, 120),
      content,
      touids: touids.join(','),
      push: 1,
      uuid: createNoticeUuid(),
    });
    return result.ok ? { ok: true } : { ok: false, message: result.message };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : '站内信发送失败',
    };
  }
}
