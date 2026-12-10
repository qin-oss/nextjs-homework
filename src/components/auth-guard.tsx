'use client';

import { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';

import { POST_LOGIN_HOME } from '@/lib/auth';
import { getSupabase } from '@/lib/supabase';

/**
 * 回跳进行中信号（字面量键名与 auth.ts 中 CX_CODE_KEY / CX_RELAY_KEY 一致）：
 * 授权回跳与 checklogin 中转期间不得跳登录页，否则每次落地都闪一下登录页。
 */
function isOAuthCallbackInProgress(): boolean {
  if (typeof window === 'undefined') return false;
  const params = new URLSearchParams(window.location.search);
  return (
    params.has('code') ||
    params.has('userinfo') ||
    sessionStorage.getItem('cx_oauth_code') !== null ||
    sessionStorage.getItem('cx_checklogin_relay') !== null
  );
}

/** 回跳挂起超时：标记存在但闭环未结算时降级，防白屏卡死 */
const CALLBACK_HOLD_TIMEOUT_MS = 10_000;

/**
 * 免登录路径：
 * - /login 是登录页本身；
 * - /math-test 是不含任何业务数据的公式渲染验证页，用于排查数学符号排版。
 */
const PUBLIC_PATHS = ['/login', '/math-test'];

/**
 * 全站集中认证守卫（客户端）：session 存在 localStorage，服务端中间件读不到，
 * 因此守卫只能在客户端执行。未登录访问受保护路由 → /login；已登录访问 /login → 业务首页。
 */
export default function AuthGuard({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    const evaluate = async () => {
      const {
        data: { session },
      } = await getSupabase().auth.getSession();
      if (!session && !PUBLIC_PATHS.includes(pathname)) {
        router.replace('/login');
        return;
      }
      if (session && pathname === '/login') {
        router.replace(POST_LOGIN_HOME);
        return;
      }
      setReady(true);
    };

    if (isOAuthCallbackInProgress()) {
      const timer = setTimeout(() => {
        sessionStorage.removeItem('cx_oauth_code');
        sessionStorage.removeItem('cx_checklogin_relay');
        void evaluate();
      }, CALLBACK_HOLD_TIMEOUT_MS);
      return () => clearTimeout(timer);
    }
    void evaluate();
  }, [pathname, router]);

  if (!ready) return null;
  return <>{children}</>;
}
