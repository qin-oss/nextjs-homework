'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

import { handleOAuthLoginFlow, POST_LOGIN_HOME } from '@/lib/auth';

/**
 * OAuth 登录闭环组件：挂在 root layout 的 <body> 直属层级，与 AuthGuard 同级，
 * 保证任意路由的回跳落点都能执行闭环（被守卫包住会造成结构性死锁）。
 */
export function OAuthCallbackHandler() {
  const router = useRouter();

  useEffect(() => {
    let cancelled = false;
    handleOAuthLoginFlow().then((result) => {
      if (cancelled) return;
      if (result.success) {
        router.replace(POST_LOGIN_HOME);
      } else if (result.error) {
        console.warn('[auth] OAuth 回跳处理失败:', result.error);
        router.replace('/login');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [router]);

  return null;
}
