import { getSupabase } from './supabase';

/**
 * 学习通（超星）统一认证基座 + 业务代理调用。
 * - 登录方式：仅 OAuth2.0 一键登录（无注册、无密码表单）
 * - PROJECT_ID / AUTH_BASE / POST_LOGIN_HOME 全项目唯一事实源
 */

const PROJECT_ID = process.env.NEXT_PUBLIC_CODER_PROJECTS_ID as string;
// 本地开发由平台注入隧道地址（浏览器直连，绕开预览网关）；生产为空串 → 相对路径由 Nginx 转发
const AUTH_BASE = process.env.NEXT_PUBLIC_CODER_AUTH_PROXY_URL || '';

/** 登录后进入的业务首页 */
export const POST_LOGIN_HOME = '/';

const AUTH_HEADERS = {
  'Content-Type': 'application/json',
  // 本地模式绕过 ngrok 免费版浏览器警告页；生产无副作用，必须保留
  'ngrok-skip-browser-warning': 'true',
};

export interface LoginResult {
  success: boolean;
  error?: string;
}

/** 获取当前登录用户（Supabase Auth） */
export async function getCurrentUser() {
  const {
    data: { user },
  } = await getSupabase().auth.getUser();
  return user;
}

/** 退出登录 */
export async function logout() {
  await getSupabase().auth.signOut();
}

/** 展示名：优先超星真实姓名，缺失时回退超星用户号 */
export function displayNameOf(user: {
  user_metadata?: Record<string, unknown> | null;
  email?: string | null;
}): string {
  const meta = (user?.user_metadata ?? {}) as Record<string, unknown>;
  const realname = typeof meta.realname === 'string' ? meta.realname : '';
  if (realname) return realname;
  const cxid = typeof meta.cxid === 'string' ? meta.cxid : '';
  return cxid ? `超星用户 ${cxid}` : (user?.email ?? '未命名用户');
}

/**
 * 超星 OAuth2.0 一键登录：取授权地址后顶层导航。
 * 授权完成后超星 302 回当前页并追加 code/state，由 handleOAuthLoginFlow 闭环。
 */
export async function loginWithChaoxingOAuth(): Promise<LoginResult> {
  const redirectUri = window.location.href.split('#')[0];
  const res = await fetch(
    `${AUTH_BASE}/v1/api/coder/proxy/auth/chaoxing-oauth/authorize-url?redirect_uri=${encodeURIComponent(redirectUri)}&project_id=${encodeURIComponent(PROJECT_ID)}`,
    { headers: AUTH_HEADERS },
  );
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    return { success: false, error: body.message || `获取授权地址失败 (${res.status})` };
  }
  const { authorizeUrl } = await res.json();
  // 必须顶层导航：fetch 跟随跨域 302 会被 CORS 拦截
  window.location.assign(authorizeUrl);
  return { success: true };
}

let inflight: Promise<LoginResult> | null = null;

/** OAuth 回跳直兑（模块私有，只被编排入口调用）：不带 checklogin 中转 */
async function doExchange(code: string, userinfo?: string): Promise<LoginResult> {
  const res = await fetch(`${AUTH_BASE}/v1/api/coder/proxy/auth/chaoxing-oauth/exchange`, {
    method: 'POST',
    headers: AUTH_HEADERS,
    body: JSON.stringify({ code, projectId: PROJECT_ID, ...(userinfo ? { userinfo } : {}) }),
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    cleanOAuthParamsFromUrl();
    return { success: false, error: body.message || '登录链接已失效，请重新登录' };
  }

  const session = await res.json();
  const { error } = await getSupabase().auth.setSession({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
  });
  if (error) {
    cleanOAuthParamsFromUrl();
    return { success: false, error: error.message };
  }

  cleanOAuthParamsFromUrl();
  return { success: true };
}

function cleanOAuthParamsFromUrl() {
  const url = new URL(window.location.href);
  url.searchParams.delete('code');
  url.searchParams.delete('state');
  url.searchParams.delete('userinfo');
  window.history.replaceState({}, '', url.toString());
}

const CX_CODE_KEY = 'cx_oauth_code';
const CX_RELAY_KEY = 'cx_checklogin_relay';
const RELAY_WINDOW_MS = 5000;

/**
 * 登录闭环编排（唯一公开挂载入口）：首次拿到 code → 暂存并中转 checklogin；
 * 中转回跳后带 userinfo → 单次 exchange 兑换 session。
 * 模块级 in-flight 去重，避免并发再入抢跑消费一次性 code。
 */
export function handleOAuthLoginFlow(): Promise<LoginResult> {
  if (inflight) {
    return inflight;
  }
  inflight = doHandleOAuthLoginFlow().finally(() => {
    inflight = null;
  });
  return inflight;
}

async function doHandleOAuthLoginFlow(): Promise<LoginResult> {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  const userinfo = params.get('userinfo');
  const relayTs = Number(sessionStorage.getItem(CX_RELAY_KEY) || '0');
  const inRelayWindow = relayTs > 0 && Date.now() - relayTs < RELAY_WINDOW_MS;

  if (code && !inRelayWindow) {
    sessionStorage.setItem(CX_CODE_KEY, code);
    sessionStorage.setItem(CX_RELAY_KEY, String(Date.now()));
    cleanOAuthParamsFromUrl();
    try {
      const backurl = window.location.href.split('#')[0];
      const res = await fetch(
        `${AUTH_BASE}/v1/api/coder/proxy/auth/chaoxing-checklogin/url?backurl=${encodeURIComponent(backurl)}`,
        { headers: AUTH_HEADERS },
      );
      if (res.ok) {
        const { checkloginUrl } = await res.json();
        window.location.assign(checkloginUrl);
        return { success: false };
      }
      console.warn('[auth] checklogin 中转地址获取失败，跳过中转直接登录:', res.status);
      sessionStorage.removeItem(CX_RELAY_KEY);
    } catch (e) {
      console.warn('[auth] checklogin 中转异常，跳过中转直接登录:', e);
      sessionStorage.removeItem(CX_RELAY_KEY);
    }
  }

  // 中转窗口内既无 code 也无 userinfo：中转导航在途，绝不兑换、不清标记
  if (inRelayWindow && !code && !userinfo) {
    return { success: false };
  }

  const relayedUserinfo = userinfo ? userinfo.replace(/ /g, '+') : undefined;
  const pendingCode = sessionStorage.getItem(CX_CODE_KEY) || code;
  if (pendingCode) {
    try {
      return await doExchange(pendingCode, relayedUserinfo);
    } finally {
      sessionStorage.removeItem(CX_RELAY_KEY);
      sessionStorage.removeItem(CX_CODE_KEY);
      cleanOAuthParamsFromUrl();
    }
  }
  sessionStorage.removeItem(CX_RELAY_KEY);
  cleanOAuthParamsFromUrl();
  return { success: false };
}

/**
 * 调用学习通/泛雅业务接口（经平台代理，服务端自动注入超星凭证）。
 * @param url 上游接口地址，从域技能「接口速查表」原样复制
 * @param params 业务参数；需要当前用户超星 UID 的值写占位符 "${UID}"
 */
export async function callChaoxingBiz<T = unknown>(
  url: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  const {
    data: { session },
  } = await getSupabase().auth.getSession();
  if (!session?.access_token) {
    throw new Error('NOT_LOGINED');
  }
  const res = await fetch(
    `${AUTH_BASE}/v1/api/coder/proxy/chaoxing-biz?projectId=${encodeURIComponent(PROJECT_ID)}`,
    {
      method: 'POST',
      headers: { ...AUTH_HEADERS, Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ url, params }),
    },
  );
  if (res.status === 403) {
    const body = await res.json().catch(() => ({}));
    if (body.code === 40301) {
      throw new Error('CHAOXING_RELOGIN_REQUIRED');
    }
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.message || `业务接口调用失败 (${res.status})`);
  }
  return res.json() as Promise<T>;
}

// ── 角色识别 ─────────────────────────────────────────────────

export interface ChaoxingRole {
  fid: string;
  roleid: number;
  roleName: string;
}

export type AppRole = 'teacher' | 'student';

/** 按超星 roleName 判定应用角色（不硬编码 roleid 映射） */
export function resolveRole(roles: ChaoxingRole[]): AppRole | null {
  const names = roles.map((r) => r.roleName ?? '');
  if (names.some((n) => n.includes('教师') || n.includes('老师'))) return 'teacher';
  if (names.some((n) => n.includes('学生'))) return 'student';
  return null;
}

/**
 * 查询当前用户在学习通各单位的角色。
 * 返回 null 表示查询失败/无角色（调用方需给出身份选择入口，不得静默当作学生）。
 */
export async function loadChaoxingRoles(): Promise<ChaoxingRole[] | null> {
  const data = await callChaoxingBiz<{ status: boolean; roles?: ChaoxingRole[] }>(
    'https://uc1-ans.chaoxing.com/apis/ai/getcurrentuserrole',
  );
  if (data.status !== true || !Array.isArray(data.roles)) {
    return null;
  }
  return data.roles;
}
