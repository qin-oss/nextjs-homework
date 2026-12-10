'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, ShieldQuestion } from 'lucide-react';

import { displayNameOf, loadChaoxingRoles, logout, resolveRole, type AppRole } from '@/lib/auth';
import { apiGet, apiPost } from '@/lib/api-client';
import { getSupabase } from '@/lib/supabase';
import { StudentPanel } from './student-panel';
import { TeacherPanel } from './teacher-panel';
import type { MeResponse } from './types';

export function Workbench() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState('学习者');
  const [role, setRole] = useState<AppRole | null>(null);
  const [needPick, setNeedPick] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  /** 只有学习通身份不是学生时，才允许手动选「我是教师」 */
  const [pickTeacherAllowed, setPickTeacherAllowed] = useState(true);

  const bootstrap = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const {
        data: { user },
      } = await getSupabase().auth.getUser();
      // 未登录：直接去登录页，避免停在学生端空壳界面
      if (!user) {
        router.replace('/login');
        return;
      }
      setName(displayNameOf(user));
      const meta = (user?.user_metadata ?? {}) as Record<string, unknown>;
      const cxid = typeof meta.cxid === 'string' ? meta.cxid : '';
      const realname = typeof meta.realname === 'string' ? meta.realname : '';

      const me = await apiGet<MeResponse>('/api/me');
      const roles = await loadChaoxingRoles().catch(() => null);
      const cxRole = roles ? resolveRole(roles) : null;
      const stored =
        me.profile?.role === 'teacher' || me.profile?.role === 'student' ? me.profile.role : null;
      /**
       * 学习通身份优先于本地档案：
       * 历史 bug —— 学生账号一旦把档案选成 teacher，就能一直进教师端。
       * 现在只要学习通角色判定为学生，就强制回学生端并把档案纠正回来。
       */
      const effective = cxRole ?? stored;
      if (effective) {
        setRole(effective);
        setPickTeacherAllowed(cxRole !== 'student' && stored !== 'student');
        if (cxRole && cxRole !== stored) {
          // 角色与档案不一致：以学习通为准回写，下次进来不再来回跳
          await apiPost('/api/me', {
            role: cxRole,
            roleSource: 'chaoxing',
            cxid,
            realname,
          }).catch(() => undefined);
        } else if (!me.profile?.realname && realname) {
          // 档案缺姓名时补写：学生端「免输学号自动关联」依赖学习通姓名匹配名单
          await apiPost('/api/me', {
            role: effective,
            roleSource: 'profile-sync',
            cxid,
            realname,
          }).catch(() => undefined);
        }
        setName(me.profile?.realname || realname || name);
        return;
      }

      // 学习通角色接口查不到、档案也没有角色：才让用户确认身份
      setPickTeacherAllowed(stored !== 'student');
      setNeedPick(true);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : '身份信息读取失败');
    } finally {
      setLoading(false);
    }
  }, [router]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  const handlePick = async (picked: AppRole) => {
    setSaving(true);
    setError('');
    try {
      await apiPost('/api/me', { role: picked, roleSource: 'manual' });
      setRole(picked);
      setNeedPick(false);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : '保存身份失败');
    } finally {
      setSaving(false);
    }
  };

  const handleLogout = async () => {
    await logout();
    window.location.href = '/login';
  };

  if (loading) {
    return (
      <main className="flex min-h-dvh items-center justify-center">
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> 正在确认你的学习通身份…
        </p>
      </main>
    );
  }

  if (needPick) {
    return (
      <main className="flex min-h-dvh items-center justify-center px-6 py-16">
        <div className="card-paper w-full max-w-lg p-8">
          <span className="icon-chip size-10">
            <ShieldQuestion className="size-5" strokeWidth={1.8} />
          </span>
          <h1 className="mt-4 text-xl font-semibold tracking-tight text-foreground">
            确认你的使用身份
          </h1>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">
            没有从学习通读取到角色信息，请选择你本次要使用的工作台。此选择会记录在你的账号档案中。
          </p>
          {error && <p className="mt-3 text-xs text-destructive">{error}</p>}
          <div className={`mt-6 grid gap-3 ${pickTeacherAllowed ? 'sm:grid-cols-2' : ''}`}>
            {pickTeacherAllowed && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handlePick('teacher')}
                className="card-soft p-4 text-left hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-[0_12px_26px_-22px_oklch(0.4_0.04_258/0.6)] disabled:opacity-60"
              >
                <p className="text-sm font-semibold text-foreground">我是教师</p>
                <p className="mt-1 text-xs leading-6 text-muted-foreground">
                  添加学生、发布作业，查看班级整体分析与学生个人分析
                </p>
              </button>
            )}
            <button
              type="button"
              disabled={saving}
              onClick={() => void handlePick('student')}
              className="card-soft p-4 text-left hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-[0_12px_26px_-22px_oklch(0.4_0.04_258/0.6)] disabled:opacity-60"
            >
              <p className="text-sm font-semibold text-foreground">我是学生</p>
              <p className="mt-1 text-xs leading-6 text-muted-foreground">
                查看教师布置的作业，拍照提交后查看自己的批改分析
              </p>
            </button>
          </div>
        </div>
      </main>
    );
  }

  return (
    <div className="workbench-shell flex min-h-dvh flex-col pb-12">
      <main className="workbench-main mx-auto w-full max-w-[1440px] px-4 py-6 max-lg:px-3 max-lg:py-4 max-lg:pb-[calc(1rem+env(safe-area-inset-bottom))]">
        {error && (
          <p className="mb-4 rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-xs leading-6 text-destructive">
            {error}
          </p>
        )}
        {/* 学生视角预览已移除：教师端与学生端各自独立 */}
        {role === 'teacher' ? (
          <TeacherPanel userName={name} onLogout={() => void handleLogout()} />
        ) : (
          <StudentPanel userName={name} onLogout={() => void handleLogout()} />
        )}
      </main>
    </div>
  );
}
