'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { LineChart, PenLine, ShieldCheck } from 'lucide-react';

import { loginWithChaoxingOAuth, POST_LOGIN_HOME } from '@/lib/auth';
import { getSupabase } from '@/lib/supabase';

const HIGHLIGHTS = [
  {
    icon: PenLine,
    tone: 'tone-rose',
    title: '逐题批改，不只是给个分',
    note: '识别题目、重新演算、标出错在哪一步，分数与批注一起留下。',
  },
  {
    icon: LineChart,
    tone: 'tone-sky',
    title: '班级学情一目了然',
    note: '得分分布、共性错因、逐题得分率，一眼看出该讲哪道题。',
  },
  {
    icon: ShieldCheck,
    tone: 'tone-emerald',
    title: '学习通身份直接进入',
    note: '不用注册、不用记新密码，名单按学号自动关联。',
  },
];

export default function LoginPage() {
  const router = useRouter();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);

  // session 自愈：已有会话直接进业务首页
  useEffect(() => {
    getSupabase()
      .auth.getSession()
      .then(({ data }) => {
        if (data.session) router.replace(POST_LOGIN_HOME);
      });
  }, [router]);

  const handleLogin = async () => {
    setError('');
    setPending(true);
    const result = await loginWithChaoxingOAuth();
    if (!result.success) {
      setPending(false);
      setError(result.error || '跳转学习通授权页失败，请稍后重试');
    }
  };

  return (
    <main className="relative flex min-h-dvh items-center justify-center px-6 py-14">
      <div className="grid w-full max-w-5xl items-center gap-10 lg:grid-cols-[minmax(0,1fr)_400px] lg:gap-16">
        {/* 左：产品说明，桌面端撑住页面重心 */}
        <section className="hidden lg:block">
          <div className="flex items-center gap-3">
            <div className="brand-mark flex size-11 items-center justify-center rounded-xl text-lg font-semibold leading-none text-primary-foreground">
              ∫
            </div>
            <div>
              <p className="text-base font-semibold tracking-tight text-foreground">数批智流</p>
              <p className="mt-0.5 font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
                calculus grading
              </p>
            </div>
          </div>

          <div aria-hidden className="mt-9 flex h-1.5 w-44 gap-1.5">
            <span className="h-full flex-1 rounded-full bg-[oklch(0.47_0.125_258)]" />
            <span className="h-full flex-1 rounded-full bg-[oklch(0.52_0.09_195)]" />
            <span className="h-full flex-1 rounded-full bg-[oklch(0.66_0.14_74)]" />
            <span className="h-full flex-1 rounded-full bg-[oklch(0.56_0.17_18)]" />
            <span className="h-full flex-1 rounded-full bg-[oklch(0.54_0.14_305)]" />
          </div>

          <h1 className="mt-6 text-[42px] leading-[1.18] font-semibold tracking-tight text-foreground">
            大学数学作业
            <br />
            从提交到讲评的一条线
          </h1>
          <p className="mt-4 max-w-md text-sm leading-7 text-muted-foreground">
            学生拍照提交，模型逐题重新演算并批注；教师看到的不只是分数，还有全班卡在哪一步。
          </p>

          <ul className="mt-10 space-y-5 border-t border-border pt-8">
            {HIGHLIGHTS.map((item) => (
              <li key={item.title} className="flex items-start gap-3.5">
                <span className={`${item.tone} tone-surface icon-chip size-9 border`}>
                  <item.icon className="size-4" strokeWidth={1.8} />
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">{item.title}</p>
                  <p className="mt-1 text-xs leading-6 text-muted-foreground">{item.note}</p>
                </div>
              </li>
            ))}
          </ul>
        </section>

        {/* 右：登录卡 */}
        <section className="card-paper tone-indigo tone-rule relative w-full overflow-hidden p-8 sm:p-9">
          <div className="mb-7 flex items-center gap-3 lg:hidden">
            <div className="brand-mark flex size-11 items-center justify-center rounded-xl text-lg font-semibold leading-none text-primary-foreground">
              ∫
            </div>
            <div>
              <p className="text-base font-semibold tracking-tight text-foreground">数批智流</p>
              <p className="mt-0.5 font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
                calculus grading
              </p>
            </div>
          </div>

          <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted-foreground">
            sign in
          </p>
          <h2 className="mt-2 text-2xl leading-snug font-semibold tracking-tight text-foreground">
            用学习通身份
            <br />
            进入你的工作台
          </h2>
          <p className="mt-3 text-sm leading-6 text-muted-foreground">
            身份由学习通统一认证识别，无需另行注册；登录后按账号角色自动进入教师端或学生端。
          </p>

          <button
            type="button"
            onClick={handleLogin}
            disabled={pending}
            className="brand-mark mt-7 inline-flex w-full items-center justify-center gap-2 rounded-xl px-5 py-3 text-sm font-medium text-primary-foreground transition-all hover:opacity-95 active:translate-y-px disabled:opacity-60"
          >
            {pending ? '正在前往学习通授权…' : '学习通一键登录'}
          </button>

          {error ? (
            <p className="mt-4 rounded-lg border-l-2 border-destructive bg-destructive/8 px-3 py-2 text-xs leading-6 text-destructive">
              {error}
            </p>
          ) : null}

          <p className="mt-6 border-t border-border pt-4 font-mono text-[11px] leading-5 text-muted-foreground">
            教师可在工作台内切换到学生视角，预览真实提交体验。
          </p>
        </section>
      </div>
    </main>
  );
}
