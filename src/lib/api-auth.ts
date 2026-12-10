import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

import { createSupabaseServer } from './supabase-server';
import { log } from './logger';

export interface AuthContext {
  supabase: SupabaseClient;
  userId: string;
  email: string | null;
  accessToken: string;
}

/**
 * 解析并校验登录态。
 * 前端发 `Authorization`，平台 Nginx 在边界重命名为 `x-sandbox-authorization`，
 * 因此服务端只读后者的头（authorization 到达服务端时恒为空）。
 */
export async function requireUser(
  request: Request,
): Promise<{ ctx: AuthContext } | { error: NextResponse }> {
  const accessToken = request.headers
    .get('x-sandbox-authorization')
    ?.replace(/^Bearer\s+/i, '')
    .trim();

  if (!accessToken) {
    return { error: NextResponse.json({ error: '请先登录学习通账号' }, { status: 401 }) };
  }

  const supabase = createSupabaseServer(accessToken);
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user) {
    return { error: NextResponse.json({ error: '登录态已失效，请重新登录' }, { status: 401 }) };
  }

  return {
    ctx: { supabase, userId: user.id, email: user.email ?? null, accessToken },
  };
}

/**
 * 数据层错误 -> 面向用户的中文提示。
 * 原始英文报错（如 "infinite recursion detected in policy"）只写日志，不上页面。
 */
const FRIENDLY_DB_ERRORS: Array<{ test: RegExp; message: string }> = [
  { test: /infinite recursion/i, message: '数据权限配置异常，请稍后重试' },
  { test: /permission denied|row-level security/i, message: '当前账号没有这条数据的访问权限' },
  { test: /duplicate key|unique constraint/i, message: '数据已存在，请勿重复提交' },
  { test: /violates foreign key/i, message: '关联数据不存在或已被删除' },
  { test: /jwt|token is expired|invalid claim/i, message: '登录状态已失效，请重新登录学习通' },
  { test: /does not exist/i, message: '数据结构异常，请联系管理员' },
];

/** 返回可读的 500 错误；技术细节记录到 app.log 便于排查 */
export function dbError(scope: string, error: { message: string; code?: string; hint?: string }) {
  const friendly = FRIENDLY_DB_ERRORS.find((item) => item.test.test(error.message))?.message;
  log('error', 'db_error', {
    scope,
    code: error.code,
    message: error.message,
    hint: error.hint,
  });
  return NextResponse.json(
    {
      error: `${scope}失败：${friendly ?? '数据服务暂时不可用，请稍后重试'}`,
      code: error.code,
    },
    { status: 500 },
  );
}

export interface ProfileRow {
  user_id: string;
  role: string;
  student_no: string | null;
  realname: string | null;
  /** 超星用户 id（puid）：发送学习通站内信时的接收人标识 */
  cxid: string | null;
}

/** 读取当前用户档案，可能为空（尚未上报角色） */
export async function getProfile(
  supabase: SupabaseClient,
  userId: string,
): Promise<ProfileRow | null> {
  const { data } = await supabase
    .from('app_profiles')
    .select('user_id, role, student_no, realname, cxid')
    .eq('user_id', userId)
    .maybeSingle();
  return (data as ProfileRow | null) ?? null;
}

/** 教师专属操作：登录态 + 档案角色校验 */
export async function requireTeacher(
  request: Request,
): Promise<{ ctx: AuthContext; profile: ProfileRow } | { error: NextResponse }> {
  const auth = await requireUser(request);
  if ('error' in auth) return auth;
  const profile = await getProfile(auth.ctx.supabase, auth.ctx.userId);
  if (!profile || profile.role !== 'teacher') {
    return { error: NextResponse.json({ error: '只有教师账号可以执行该操作' }, { status: 403 }) };
  }
  return { ctx: auth.ctx, profile };
}
