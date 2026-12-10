'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  CalendarClock,
  CheckCircle2,
  ClipboardList,
  FileText,
  Loader2,
  LogOut,
  UserCheck,
} from 'lucide-react';

import { apiGet, apiPost } from '@/lib/api-client';
import { stripHeadNo } from '@/lib/question-marks';
import { parseQuestionSegments } from '@/lib/question-plan';
import { Button } from '@/components/ui/button';
import { MathText } from '@/components/math-text';
import { Input } from '@/components/ui/input';
import { SubmissionGrader } from './submission-grader';
import { cn } from '@/lib/utils';
import type {
  AssignmentDetailResponse,
  AssignmentListResponse,
  AutoLinkResponse,
  MeResponse,
  StudentAssignment,
  StudentBinding,
  TeacherBindingSummary,
} from './types';
import type { GradingPayload, RecognitionPayload, SubmissionRecord } from '@/lib/types';

/** 笔色轮换：老师卡与课程胶囊按序取色，同一对象始终同色 */
const TONE_CYCLE = [
  'tone-teal',
  'tone-violet',
  'tone-amber',
  'tone-sky',
  'tone-emerald',
  'tone-rose',
] as const;

function toneByIndex(index: number) {
  const size = TONE_CYCLE.length;
  return TONE_CYCLE[((index % size) + size) % size];
}

interface SubmissionDetailResponse {
  viewer: 'teacher' | 'student';
  submission: SubmissionRecord;
}

interface InitialSubmission {
  grading: GradingPayload | null;
  recognized: RecognitionPayload | null;
  imageFileIds: string[];
  earnedScore: number | null;
  fullScore: number | null;
  totalQuestions: number;
  correctCount: number;
  durationMs: number | null;
  /** graded / needs_review（待老师确认）/ returned（被打回） */
  status: string | null;
}

function formatDue(value: string | null): string {
  if (!value) return '不限截止';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '不限截止';
  const overdue = date.getTime() < Date.now();
  const label = date.toLocaleString('zh-CN', { hour12: false });
  return overdue ? `已过截止（${label}）` : `截止 ${label}`;
}

/** 时间窗展示：起始/截止都用「几月几日 时:分」 */
function formatTime(value: string | null): string {
  if (!value) return '不限';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '不限';
  const pad = (num: number) => String(num).padStart(2, '0');
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 课程 key 约定：优先 courseId，退化为 name:课程名，与教师端课程聚合保持一致 */
function courseKeyOf(courseId: string | null, courseName: string | null): string {
  const id = (courseId ?? '').trim();
  const name = (courseName ?? '').trim();
  return id || (name ? `name:${name}` : '');
}

/**
 * 课程过滤 + 排序：
 * 1. 正在作答期内、还没提交的作业排最上面（截止时间越近越靠前），先提醒学生做；
 * 2. 其余作业按截止时间由近到远。
 */
function orderAssignments(list: StudentAssignment[], courseKey: string): StudentAssignment[] {
  const base =
    !courseKey || courseKey === '__all__'
      ? list
      : list.filter((item) => courseKeyOf(item.course_id, item.course_name) === courseKey);
  const now = Date.now();
  const dueOf = (item: StudentAssignment) => {
    const time = item.due_at ? new Date(item.due_at).getTime() : Number.NaN;
    return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
  };
  /** 0 = 正在作答且尚未提交（最该先看到），1 = 其它 */
  const urgencyOf = (item: StudentAssignment) => {
    if (item.mySubmission) return 1;
    const start = item.start_at ? new Date(item.start_at).getTime() : Number.NaN;
    const started = Number.isNaN(start) ? true : now >= start;
    return started && now <= dueOf(item) ? 0 : 1;
  };
  return [...base].sort((left, right) => {
    const diff = urgencyOf(left) - urgencyOf(right);
    if (diff !== 0) return diff;
    return dueOf(left) - dueOf(right);
  });
}

export function StudentPanel({
  userName,
  onLogout,
}: {
  userName: string;
  onLogout: () => void;
}) {
  const [bindings, setBindings] = useState<StudentBinding[]>([]);
  const [teachers, setTeachers] = useState<TeacherBindingSummary[]>([]);
  const [activeTeacherId, setActiveTeacherId] = useState<string | null>(null);
  /** 学生端课程筛选：默认落在第一门课程上，没有课程时为空（显示全部） */
  const [activeCourseKey, setActiveCourseKey] = useState('');
  const [assignments, setAssignments] = useState<StudentAssignment[]>([]);
  const [linkInfo, setLinkInfo] = useState<AutoLinkResponse | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  /** 当前正在作答的题号：选了作业再选题，只显示这一题 */
  const [activeQuestionNo, setActiveQuestionNo] = useState<string | null>(null);
  const [initial, setInitial] = useState<InitialSubmission | null>(null);
  /** 这份分析属于哪份作业：切走后一律不再展示，杜绝串到别的作业上 */
  const [initialOwnerId, setInitialOwnerId] = useState<string | null>(null);
  const [initialLoading, setInitialLoading] = useState(false);
  const [detail, setDetail] = useState<AssignmentDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [claimingId, setClaimingId] = useState('');
  const [studentNo, setStudentNo] = useState('');
  const [binding, setBinding] = useState(false);
  /**
   * 站内信里的作答入口带 ?a=<短码>（也用 ?assignment=<id> 兼容旧消息）：
   * 首次加载时落到这份作业上，之后用户自己切作业不再被拉回。
   */
  const deepLinkRef = useRef<string | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const shortCode = params.get('a')?.trim();
    const target = shortCode || params.get('assignment')?.trim();
    if (target) deepLinkRef.current = target;
  }, []);
  const loadAssignments = useCallback(async (teacherId: string | null) => {
    const query = teacherId ? `?teacherId=${encodeURIComponent(teacherId)}` : '';
    const list = await apiGet<AssignmentListResponse<StudentAssignment>>(
      `/api/assignments${query}`,
    );
    setAssignments(list.assignments);
    const deepLink = deepLinkRef.current;
    deepLinkRef.current = null;
    setActiveId((prev) => {
      /* 短码入口：按 short_code 命中后转成作业 id */
      const byCode = deepLink
        ? (list.assignments.find((item) => item.short_code === deepLink)?.id ?? null)
        : null;
      const preferred = [byCode, deepLink, prev].filter((id): id is string => Boolean(id));
      const hit = preferred.find((id) => list.assignments.some((item) => item.id === id));
      return hit ?? list.assignments[0]?.id ?? null;
    });
  }, []);

  const bootstrap = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      // 1. 免输学号自动关联：按学习通姓名匹配教师导入的名单
      const linked = await apiGet<AutoLinkResponse>('/api/me/link').catch(() => null);
      if (linked) {
        setLinkInfo(linked);
        if (linked.autoLinked) setNotice(linked.message);
      }

      // 2. 我关联到的老师（可能多位，可切换）
      const me = await apiGet<MeResponse>('/api/me');
      setBindings(me.bindings);
      setTeachers(me.teachers);

      const firstTeacher = me.teachers[0]?.teacherId ?? null;
      setActiveTeacherId(firstTeacher);
      // 进入就落在第一门课程上，不再提供「全部课程」视图
      const firstCourse = me.teachers[0]?.courses?.[0];
      setActiveCourseKey(
        firstCourse ? courseKeyOf(firstCourse.courseId, firstCourse.courseName) : '',
      );
      await loadAssignments(firstTeacher);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : '作业列表读取失败');
    } finally {
      setLoading(false);
    }
  }, [loadAssignments]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  const activeAssignment = assignments.find((item) => item.id === activeId) ?? null;

  // 换作业就回到第一题，避免上一份作业的题号残留
  useEffect(() => {
    setActiveQuestionNo(null);
  }, [activeId]);

  // 排序/课程过滤后如果当前选中不在可见列表里，自动落到置顶的那份（未提交优先）
  useEffect(() => {
    const visible = orderAssignments(assignments, activeCourseKey);
    if (visible.length === 0) return;
    if (activeId && visible.some((item) => item.id === activeId)) return;
    setActiveId(visible[0].id);
  }, [assignments, activeCourseKey, activeId]);

  // 只按「当前这份作业自己的提交」取批改结果：
  // 切换作业时旧请求一律作废，并记住归属作业，避免上一份作业的分析串到没提交的作业上。
  const activeAssignmentId = activeAssignment?.id ?? null;
  const mySubmissionId = activeAssignment?.mySubmission?.id ?? null;
  useEffect(() => {
    if (!activeAssignmentId || !mySubmissionId) {
      setInitial(null);
      setInitialOwnerId(null);
      setInitialLoading(false);
      return;
    }
    let cancelled = false;
    setInitial(null);
    setInitialOwnerId(null);
    setInitialLoading(true);
    apiGet<SubmissionDetailResponse>(`/api/submissions/${mySubmissionId}`)
      .then((data) => {
        if (cancelled) return;
        const row = data.submission;
        setInitialOwnerId(activeAssignmentId);
        setInitial({
          grading: (row.grading as GradingPayload | null) ?? null,
          recognized: (row.recognized as RecognitionPayload | null) ?? null,
          imageFileIds: row.image_file_ids ?? [],
          earnedScore: row.earned_score === null ? null : Number(row.earned_score),
          fullScore: row.full_score === null ? null : Number(row.full_score),
          totalQuestions: row.total_questions,
          correctCount: row.correct_count,
          durationMs: row.duration_ms,
          status: typeof row.status === 'string' ? row.status : null,
        });
      })
      .catch((detailError: unknown) => {
        if (cancelled) return;
        setError(detailError instanceof Error ? detailError.message : '读取我的批改结果失败');
        setInitial(null);
      })
      .finally(() => {
        if (!cancelled) setInitialLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mySubmissionId]);

  // 拉作业详情：用于判断参考答案是否已公开（截止后）
  useEffect(() => {
    if (!activeId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    apiGet<AssignmentDetailResponse>(`/api/assignments/${activeId}`)
      .then((data) => {
        if (!cancelled) setDetail(data);
      })
      .catch(() => {
        if (!cancelled) setDetail(null);
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeId]);

  const handleSwitchTeacher = async (teacherId: string) => {
    if (teacherId === activeTeacherId) return;
    setActiveTeacherId(teacherId);
    const nextTeacher = teachers.find((item) => item.teacherId === teacherId);
    const nextCourse = nextTeacher?.courses?.[0];
    setActiveCourseKey(nextCourse ? courseKeyOf(nextCourse.courseId, nextCourse.courseName) : '');
    setAssignments([]);
    setActiveId(null);
    setError('');
    try {
      await loadAssignments(teacherId);
    } catch (switchError) {
      setError(switchError instanceof Error ? switchError.message : '切换老师失败');
    }
  };

  /** 同名候选：学生点一下自己的名字即可关联，仍不需要输学号 */
  const handleClaim = async (studentId: string) => {
    setClaimingId(studentId);
    setError('');
    setNotice('');
    try {
      const data = await apiPost<{ message: string }>('/api/me/link', { studentId });
      setNotice(data.message);
      await bootstrap();
    } catch (claimError) {
      setError(claimError instanceof Error ? claimError.message : '关联失败');
    } finally {
      setClaimingId('');
    }
  };

  /** 兜底：姓名对不上时，仍可用学号关联 */
  const handleBind = async () => {
    if (!studentNo.trim()) {
      setError('请填写你的学号');
      return;
    }
    setBinding(true);
    setError('');
    setNotice('');
    try {
      const data = await apiPost<{ message: string; bound: number }>('/api/me/bind', {
        studentNo: studentNo.trim(),
      });
      setNotice(data.message);
      await bootstrap();
    } catch (bindError) {
      setError(bindError instanceof Error ? bindError.message : '绑定失败');
    } finally {
      setBinding(false);
    }
  };

  if (loading) {
    return (
      <p className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" /> 正在按你的学习通身份匹配名单与作业…
      </p>
    );
  }

  const activeTeacher = teachers.find((item) => item.teacherId === activeTeacherId) ?? null;
  /** 当前老师下该学生关联的全部课程（名单聚合而来），用于按课程切换作业 */
  const courseNav = activeTeacher?.courses ?? [];
  /** 课程过滤后的作业：作答期内还没提交的排最前，其次按截止时间由近到远 */
  const visibleAssignments = orderAssignments(assignments, activeCourseKey);
  const answerPublished = Boolean(detail?.answer?.available);
  const answerText = answerPublished ? detail?.answer?.text ?? null : null;
  /** 题目解析文本：优先用详情接口返回的最新解析结果 */
  const questionText = (
    detail?.assignment?.question_text ??
    activeAssignment?.question_text ??
    ''
  ).trim();
  const questionFileIds =
    detail?.assignment?.question_file_ids ?? activeAssignment?.question_file_ids ?? [];
  /** 题目按题号切好：分题展示，学生一题一个输入框作答 */
  const questionItems = parseQuestionSegments(questionText).map((item) => ({
    ...item,
    // 题号由界面单独显示，正文里再带一遍就是「题号重复写」
    text: stripHeadNo(item.text),
  }));
  /** 当前正在看的题：没选时默认第一题 */
  const activeQuestion =
    questionItems.find((item) => item.no === activeQuestionNo) ?? questionItems[0] ?? null;
  // 有题目文档但解析文本极短：通常说明公式没被识别出来，需要提示去下载原文档
  const formulaMaybeLost = questionFileIds.length > 0 && questionText.length < 80;
  /** 截止状态：老师延长截止或重新开放提交后，学生端要能看出现在还能不能交 */
  const dueTime = activeAssignment?.due_at ? new Date(activeAssignment.due_at).getTime() : Number.NaN;
  const duePassed = Number.isFinite(dueTime) && dueTime <= Date.now();
  /** 老师提前结束了这次作业：没到截止时间也一样不能交 */
  const ended = Boolean(activeAssignment?.ended_at);
  /** 截止后老师开放补交：仍可提交，提交会标记为「补交」 */
  const lateOpen = duePassed && activeAssignment?.allow_late === true;
  /** 老师打回了这份作业：等于没交，即使已截止也允许重做提交（后端同样放行） */
  const askedRedo = Boolean(activeAssignment?.returnedNote);
  /**
   * 截止后是否还收提交：只看老师有没有开放「补交」。
   * 开启过「可重新提交」只是允许在截止时间之前反复改交，不能延长到截止之后。
   */
  const reopened = !ended && lateOpen;

  return (
    <div className="workbench-panel flex flex-col gap-4">
      {error && (
        <p className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-xs leading-6 text-destructive">
          <AlertCircle className="mt-1 size-3.5 shrink-0" strokeWidth={1.75} />
          {error}
        </p>
      )}
      {notice && !error && (
        <p className="rounded-xl border border-primary/25 bg-primary/5 px-3.5 py-2.5 text-xs leading-6 text-primary">
          {notice}
        </p>
      )}

      {/* 关联状态：老师人数 ≥ 1 时展示切换；同名候选让学生点选；都没有才提示联系老师 */}
        <section className="card-paper p-4 max-sm:p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <span className="icon-chip size-7">
                <UserCheck className="size-3.5" strokeWidth={1.9} />
              </span>
              我的任课老师
            </h2>
            <div className="ml-auto flex items-center gap-2">
              {bindings[0] && (
                <span className="hidden text-[10px] leading-5 text-muted-foreground sm:inline">
                  {activeTeacher?.studentNo || bindings[0].student_no} ·{' '}
                  {activeTeacher?.className || '未分班'} · 学生
                </span>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 rounded-full px-2 text-[11px]"
                onClick={onLogout}
              >
                <LogOut className="size-3.5" strokeWidth={1.8} />
                退出
              </Button>
            </div>
          </div>

          {teachers.length > 0 ? (
            <>
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5 max-sm:flex-nowrap max-sm:overflow-x-auto max-sm:pb-0.5">
              {teachers.map((teacher, teacherIndex) => {
                const active = teacher.teacherId === activeTeacherId;
                const tone = toneByIndex(teacherIndex);
                return (
                  <button
                    key={teacher.teacherId}
                    type="button"
                    onClick={() => void handleSwitchTeacher(teacher.teacherId)}
                    title={`${teacher.studentNo}${
                      teacher.classNames.length > 0 ? ` · ${teacher.classNames.join('、')}` : ''
                    }`}
                    className={`${tone} flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--tone-line)] px-2.5 py-1 text-[11px] transition-colors ${
                      active
                        ? 'bg-[var(--tone-soft)] font-medium text-[var(--tone-ink)]'
                        : 'bg-card text-muted-foreground hover:bg-[var(--tone-soft)] hover:text-[var(--tone-ink)]'
                    }`}
                  >
                    <span aria-hidden className="size-1.5 rounded-full bg-[var(--tone)]" />
                    {teacher.name}
                    {teacher.courses.length > 1 && (
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {teacher.courses.length} 门课
                      </span>
                    )}
                    {active && (
                      <CheckCircle2 className="size-3 text-[var(--tone)]" strokeWidth={2.2} />
                    )}
                  </button>
                );
              })}
            </div>
            {courseNav.length > 0 && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                {courseNav.map((course, courseIndex) => {
                  const key = course.courseId || `name:${course.courseName}`;
                  const count = assignments.filter(
                    (item) => courseKeyOf(item.course_id, item.course_name) === key,
                  ).length;
                  const active = activeCourseKey === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setActiveCourseKey(key)}
                      title={course.courseName}
                      className={`${toneByIndex(courseIndex)} max-w-56 truncate rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
                        active
                          ? 'border-transparent bg-[var(--tone)] font-medium text-primary-foreground'
                          : 'border-[var(--tone-line)] bg-card text-muted-foreground hover:bg-[var(--tone-soft)] hover:text-[var(--tone-ink)]'
                      }`}
                    >
                      {course.courseName} · {count}
                    </button>
                  );
                })}
              </div>
            )}
            </>
          ) : (
            <p className="mt-3 text-xs leading-6 text-muted-foreground">
              {linkInfo?.message || '还没有匹配到老师的名单，请联系任课教师把「' +
                (linkInfo?.realname || userName) +
                '」加入名单。'}
            </p>
          )}

          {linkInfo && linkInfo.candidates.length > 1 && (
            <div className="mt-3 rounded-xl border border-dashed border-border bg-muted/30 px-3 py-2.5">
              <p className="text-[11px] leading-6 text-muted-foreground">
                老师名单里有 {linkInfo.candidates.length} 位同名学生，请确认哪一条是你（点一下即可，不用输学号）：
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {linkInfo.candidates.map((candidate) => (
                  <button
                    key={candidate.id}
                    type="button"
                    disabled={claimingId === candidate.id}
                    onClick={() => void handleClaim(candidate.id)}
                    className="flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 text-xs text-foreground transition-colors hover:border-primary/50 hover:text-primary disabled:opacity-60"
                  >
                    {claimingId === candidate.id ? (
                      <Loader2 className="size-3 animate-spin" />
                    ) : null}
                    {candidate.teacher_name ? `${candidate.teacher_name} · ` : ''}
                    {candidate.student_no}
                    {candidate.class_name ? ` · ${candidate.class_name}` : ''}
                  </button>
                ))}
              </div>
            </div>
          )}

          {teachers.length === 0 && (
            <details className="mt-3">
              <summary className="cursor-pointer text-[11px] text-muted-foreground">
                姓名对不上？改用学号关联（备用）
              </summary>
              <div className="mt-2 flex flex-wrap items-end gap-2">
                <label className="min-w-40 flex-1 space-y-1">
                  <span className="text-[11px] text-muted-foreground">学号</span>
                  <Input
                    value={studentNo}
                    onChange={(event) => setStudentNo(event.target.value)}
                    placeholder="2023010101"
                    maxLength={32}
                  />
                </label>
                <Button type="button" size="sm" disabled={binding} onClick={() => void handleBind()}>
                  {binding ? <Loader2 className="size-4 animate-spin" /> : null}
                  关联学号
                </Button>
              </div>
            </details>
          )}
        </section>

      {/* 与教师端同一套高度策略：桌面大屏锁视口高度、左右两栏各自内部滚动；小屏/缩放回退整页滚动 */}
      <div className="workbench-grid grid min-h-0 gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
        <div className="flex min-h-0 flex-col gap-2">
          <p className="px-0.5 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
            作业 · {visibleAssignments.length} 份
            {activeCourseKey && activeCourseKey !== '__all__'
              ? ` · ${
                  courseNav.find(
                    (course) =>
                      (course.courseId || `name:${course.courseName}`) === activeCourseKey,
                  )?.courseName ?? ''
                }`
              : ''}
          </p>
          {/* 作业列表独立滚动：标题固定，只有作业卡片区滚动；手机上列表限高自己滚，不带动整页 */}
          <div className="workbench-list -mr-1 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain pr-1">
          {visibleAssignments.length === 0 ? (
            <div className="card-paper p-6 text-center">
              <span className="icon-chip mx-auto size-10 bg-muted text-muted-foreground">
                <ClipboardList className="size-4.5" strokeWidth={1.8} />
              </span>
              <p className="mt-3 text-sm text-muted-foreground">
                {teachers.length === 0
                  ? '还没有关联到作业'
                  : assignments.length > 0
                    ? '这门课程还没有作业'
                    : `${activeTeacher?.name ?? '老师'}还没有发布作业`}
              </p>
              <p className="mt-1 text-xs leading-6 text-muted-foreground">
                {teachers.length === 0
                  ? '关联名单后即可看到作业'
                  : assignments.length > 0
                    ? '切换上方课程看看'
                    : '发布后会立刻出现在这里'}
              </p>
            </div>
          ) : (
            visibleAssignments.map((assignment) => {
              const mine = assignment.mySubmission;
              const active = assignment.id === activeId;
              const assignmentTone = toneByIndex(
                courseNav.findIndex(
                  (course) =>
                    (course.courseId || `name:${course.courseName}`) ===
                    courseKeyOf(assignment.course_id, assignment.course_name),
                ),
              );
              return (
                <article
                  key={assignment.id}
                  className={`card-soft ${assignmentTone} tone-bar shrink-0 overflow-hidden ${
                    active
                      ? 'border-[var(--tone-line)] bg-[var(--tone-soft)] shadow-[0_10px_24px_-20px_var(--tone)]'
                      : 'hover:-translate-y-0.5 hover:border-[var(--tone-line)] hover:shadow-[0_12px_26px_-22px_var(--tone)]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setActiveId(assignment.id)}
                    className="w-full px-3.5 py-3 text-left"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
                        {assignment.title}
                      </p>
                      {active && (
                        <span className="tone-surface shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[10px] leading-4">
                          当前
                        </span>
                      )}
                    </div>
                    <p className="tone-text mt-1 flex items-center gap-1 font-mono text-[10px]">
                      <BookOpen className="size-2.5 shrink-0" strokeWidth={1.9} />
                      <span className="truncate">{assignment.course_name || '未指定课程'}</span>
                    </p>
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 font-mono text-[11px]">
                      <span className="flex items-center gap-1 text-muted-foreground">
                        <CalendarClock className="size-3" strokeWidth={1.8} />
                        {formatDue(assignment.due_at)}
                      </span>
                      {mine ? (
                        <span className="flex items-center gap-1">
                          <span className="rounded-full bg-correct/10 px-2 py-0.5 text-correct">
                            {mine.earned_score ?? '—'}/{mine.full_score ?? '—'} 分
                          </span>
                          {mine.is_late ? (
                            <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-700 dark:text-amber-400">
                              补交
                            </span>
                          ) : null}
                        </span>
                      ) : (
                        <span className="tone-pending tone-surface rounded-full border px-2 py-0.5">
                          未提交
                        </span>
                      )}
                    </div>
                    {assignment.hasAnswer && (
                      <p className="mt-1.5 font-mono text-[10px] text-muted-foreground">
                        {assignment.answerAvailable ? '答案已公开' : '含参考答案'}
                      </p>
                    )}
                  </button>
                </article>
              );
            })
          )}
          </div>
        </div>

        {/* 详情区独立滚动，切换作业时不影响左侧列表位置（与教师端一致） */}
        <div className="workbench-detail min-h-0 min-w-0 overflow-y-auto pr-1">
          {activeAssignment ? (
            detailLoading && !detail ? (
              <section className="card-paper flex min-h-64 items-center justify-center p-8">
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" /> 正在读取我的批改结果…
                </p>
              </section>
            ) : (
              <div className="flex flex-col gap-3">
                <section className="card-paper p-4">
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-sm font-semibold text-foreground">作业内容</h2>
                      <span className="tone-teal tone-surface inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px]">
                        <BookOpen className="size-3" strokeWidth={1.9} />
                        {activeAssignment.course_name || '未指定课程'}
                      </span>
                    </div>
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-muted-foreground">
                      <CalendarClock className="size-3" strokeWidth={1.8} />
                      开始 {formatTime(activeAssignment.start_at)}
                      <span className="text-border">|</span>
                      <span className={duePassed ? 'text-destructive' : undefined}>
                        截止 {formatTime(activeAssignment.due_at)}
                      </span>
                      {reopened && (
                        <span className="rounded-full bg-wrong/10 px-1.5 py-0.5 text-[10px] leading-4 text-wrong">
                          老师已开放补交
                        </span>
                      )}
                      {ended ? (
                        <span className="rounded-full bg-destructive/10 px-1.5 py-0.5 text-[10px] leading-4 text-destructive">
                          老师已结束这次作业，不再收提交
                        </span>
                      ) : null}
                      {lateOpen && (
                        <span className="text-[10px] leading-4 text-muted-foreground">
                          现在提交会记为补交
                        </span>
                      )}
                      {!ended && duePassed && !reopened && (
                        <span className="text-[10px] leading-4 text-muted-foreground">
                          已截止，需要补交请联系老师
                        </span>
                      )}
                    </p>
                  </div>
                  {questionText || formulaMaybeLost ? (
                    <div className="mt-3 rounded-xl border border-border/70 bg-muted/30 px-3 py-2.5">
                      <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                        {questionItems.length > 1 ? '选择题目 · 一次作答一题' : '本题'}
                      </p>
                      {questionText ? (
                        questionItems.length > 0 ? (
                          <div className="mt-2 space-y-2">
                            {questionItems.length > 1 && (
                              <div className="-mx-1 flex flex-wrap gap-1.5 px-1">
                                {questionItems.map((item) => {
                                  const active = activeQuestion?.no === item.no;
                                  return (
                                    <button
                                      key={item.no}
                                      type="button"
                                      onClick={() => setActiveQuestionNo(item.no)}
                                      className={cn(
                                        'rounded-lg border px-2.5 py-1 font-mono text-[11px] transition-colors',
                                        active
                                          ? 'border-primary/60 bg-primary/10 text-primary'
                                          : 'border-border/70 bg-card/70 text-muted-foreground hover:border-primary/40 hover:text-primary',
                                      )}
                                    >
                                      第 {item.no} 题
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                            {activeQuestion && (
                              <div className="rounded-lg border border-border/60 bg-card/70 px-2.5 py-2">
                                <div className="flex items-baseline justify-between gap-2">
                                  <span className="font-mono text-[11px] font-semibold text-primary">
                                    第 {activeQuestion.no} 题
                                  </span>
                                  {activeQuestion.fullScore > 0 && (
                                    <span className="font-mono text-[10px] text-muted-foreground">
                                      {activeQuestion.fullScore} 分
                                    </span>
                                  )}
                                </div>
                                <MathText
                                  text={activeQuestion.text}
                                  className="mt-1 block whitespace-pre-wrap text-sm leading-7 text-foreground [&_.katex]:text-[0.95em]"
                                />
                              </div>
                            )}
                          </div>
                        ) : (
                          <MathText
                            text={questionText}
                            className="mt-1 block whitespace-pre-wrap text-sm leading-7 text-foreground [&_.katex]:text-[0.95em]"
                          />
                        )
                      ) : null}
                      {formulaMaybeLost && (
                        <p className="mt-1 text-[11px] leading-5 text-destructive">
                          这份题目的公式没能完整识别，建议联系老师重新解析题目文档。
                        </p>
                      )}
                    </div>
                  ) : null}

                </section>

                {activeAssignment.hasAnswer && (
                  <section className="card-paper p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                        <span className="icon-chip size-7">
                          <FileText className="size-3.5" strokeWidth={1.9} />
                        </span>
                        参考答案
                      </h2>
                      <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {answerPublished ? '已公开' : '截止后公开'}
                      </span>
                    </div>
                    {answerPublished ? (
                      <>
                        {answerText ? (
                          <MathText
                            text={answerText}
                            className="mt-2 block whitespace-pre-wrap text-sm leading-7 text-foreground [&_.katex]:text-[0.95em]"
                          />
                        ) : (
                          <p className="mt-2 text-xs leading-6 text-muted-foreground">
                            老师没有填写参考答案文字。
                          </p>
                        )}
                      </>
                    ) : (
                      <p className="mt-2 text-xs leading-6 text-muted-foreground">
                        老师已准备参考答案，将在截止时间（{formatTime(activeAssignment.due_at)}）之后自动公开。
                      </p>
                    )}
                  </section>
                )}

                {initialLoading ? (
                  <div className="grid min-h-0 gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
                    <div className="card-paper h-28 animate-pulse bg-muted/40" />
                    <div className="card-paper h-56 animate-pulse bg-muted/40" />
                  </div>
                ) : (
                  <SubmissionGrader
                    key={activeAssignment.id}
                    assignmentId={activeAssignment.id}
                    assignmentTitle={activeAssignment.title}
                    assignmentContent={activeAssignment.description}
                    initialSubmission={initialOwnerId === activeAssignment.id ? initial : null}
                    questionPlan={activeAssignment.questionPlan ?? []}
                    questionItems={questionItems.map((item) => ({ no: item.no, text: item.text }))}
                    activeQuestionNo={activeQuestion?.no ?? null}
                    allowResubmit={activeAssignment.allow_resubmit === true}
                    imageOnly={activeAssignment.image_only === true}
                    closed={!askedRedo && (ended || (duePassed && !lateOpen))}
                    onGraded={() => void loadAssignments(activeTeacherId)}
                  />
                )}
              </div>
            )
          ) : (
            <section className="card-paper flex min-h-64 flex-col items-center justify-center gap-2 p-8 text-center">
              <span className="icon-chip size-10 bg-muted text-muted-foreground">
                <ClipboardList className="size-4.5" strokeWidth={1.8} />
              </span>
              <p className="mt-1 text-sm font-medium text-foreground">选择左侧的一份作业</p>
              <p className="max-w-64 text-xs leading-6 text-muted-foreground">
                未提交的作业可以拍照提交，提交后立即自动批改
              </p>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
