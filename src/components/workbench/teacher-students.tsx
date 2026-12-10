import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  Loader2,
  Lock,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  Unlock,
  UserCheck,
  UserPlus,
  Users,
  X,
} from 'lucide-react';

import { apiDelete, apiGet, apiPatch, apiPost } from '@/lib/api-client';
import { callChaoxingBiz } from '@/lib/auth';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ConfirmDialog, type ConfirmRequest } from './confirm-dialog';
import type { FanyaClass, FanyaClassStudent, FanyaCourse, StudentRow } from './types';

const TEACHING_COURSES_URL = 'https://mooc1-api.chaoxing.com/mooc-ans/courseapi/myTeachingCourses';
const CLASS_LIST_URL = 'https://mooc2-ans.chaoxing.com/mooc2-ans/ai-evaluate/v2/editor/load-clazz';
const CLASS_STUDENTS_URL = 'https://mooc2-ans.chaoxing.com/mooc2-ans/exam/test/studentofclass';

/** 班级分组的笔色轮换：同一班始终同色，便于在长名单里快速定位 */
const TONE_CYCLE = ['tone-teal', 'tone-violet', 'tone-amber', 'tone-sky', 'tone-emerald', 'tone-rose'] as const;

function toneByIndex(index: number) {
  const size = TONE_CYCLE.length;
  return TONE_CYCLE[((index % size) + size) % size];
}

/** 展开的录入面板：手填 / 学习通导入 */
type Panel = 'none' | 'manual' | 'import';

/** 班级结课状态（GET /api/courses 返回，结课粒度是「课程下的某个班级」） */
interface ClassStateRow {
  /** 班级名；空串表示这门课里「未分班」的那批学生 */
  className: string;
  studentCount: number;
  activeStudentCount: number;
  closed: boolean;
  closedAt: string | null;
  autoClosed: boolean;
  autoCloseAt: string;
  firstSeenAt: string;
}

interface CourseStateRow {
  courseId: string;
  courseName: string;
  studentCount: number;
  activeStudentCount: number;
  classCount: number;
  /** 已结课的班级数 */
  closedClassCount: number;
  /** 这门课的所有班级都已结课 */
  closed: boolean;
  classes: ClassStateRow[];
}

export function TeacherStudents({
  open,
  onOpenChange,
  onChanged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChanged: () => void;
}) {
  const [students, setStudents] = useState<StudentRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  /** 一次性反馈：导入/添加成功后短暂显示，不做常驻提示 */
  const [flash, setFlash] = useState('');
  const [panel, setPanel] = useState<Panel>('none');
  const [keyword, setKeyword] = useState('');
  /** 当前查看的课程：__all__ 表示全部，其余为 course_name（名单里的课程名） */
  const [activeCourse, setActiveCourse] = useState('__all__');

  const [studentNo, setStudentNo] = useState('');
  const [studentName, setStudentName] = useState('');
  const [className, setClassName] = useState('');
  /** 手动添加时直接输入的课程名（与学习通课程同名时自动复用其 courseId） */
  const [courseInput, setCourseInput] = useState('');
  const [saving, setSaving] = useState(false);

  const [courses, setCourses] = useState<FanyaCourse[]>([]);
  const [courseId, setCourseId] = useState('');
  const [classes, setClasses] = useState<FanyaClass[]>([]);
  const [clazzId, setClazzId] = useState('');
  const [classStudents, setClassStudents] = useState<FanyaClassStudent[]>([]);
  const [importing, setImporting] = useState(false);
  /** 正在删除的课程名（空串表示未指定课程分组） */
  const [deletingCourse, setDeletingCourse] = useState<string | null>(null);
  /** 课程结课状态：按课程名匹配左栏课程清单 */
  const [courseStates, setCourseStates] = useState<CourseStateRow[]>([]);
  /** 正在结课/重新开放的班级（课程名 + 班级名） */
  const [closingCourse, setClosingCourse] = useState<string | null>(null);
  /** 待确认的操作（结课、删除课程等）：用应用内弹窗替代 window.confirm */
  const [ask, setAsk] = useState<(ConfirmRequest & { run: () => void | Promise<void> }) | null>(null);
  const [askBusy, setAskBusy] = useState(false);
  /** 正在把学生加进课程的名单 id */
  const [joiningId, setJoiningId] = useState<string | null>(null);
  /** 选择学生加入本课程的挑选弹窗 */
  const [pickOpen, setPickOpen] = useState(false);
  const [pickKeyword, setPickKeyword] = useState('');
  const [fanyaLoading, setFanyaLoading] = useState(false);

  const loadStudents = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await apiGet<{ students: StudentRow[] }>('/api/students');
      setStudents(data.students);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : '学生名单读取失败');
    } finally {
      setLoading(false);
    }
  }, []);

  /** 读取课程结课状态：服务端在读取时顺带执行「首次导入满 6 个月自动结课」 */
  const loadCourseStates = useCallback(async () => {
    try {
      const data = await apiGet<{ courses: CourseStateRow[] }>('/api/courses');
      setCourseStates(data.courses);
    } catch {
      // 结课状态读取失败不影响名单编辑，静默回退
      setCourseStates([]);
    }
  }, []);

  useEffect(() => {
    if (open) {
      setPanel('none');
      setKeyword('');
      setError('');
      void loadStudents();
      void loadCourseStates();
      // 打开弹窗就静默预载「我教的课程」，让左栏能列出尚未导入学生的课程
      void loadCourses({ silent: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, loadStudents]);

  // 一次性提示 4 秒后自动消失
  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(''), 4000);
    return () => window.clearTimeout(timer);
  }, [flash]);

  /** 名单里已有的课程名，供手动添加时直接复用（避免同一门课写出多个名字） */
  const knownCourses = useMemo(
    () =>
      Array.from(
        new Set(
          students
            .map((student) => student.course_name?.trim())
            .filter((value): value is string => Boolean(value)),
        ),
      ).sort((left, right) => left.localeCompare(right, 'zh')),
    [students],
  );

  /** 课程维度：左侧课程清单（含人数） */
  const courseBuckets = useMemo(() => {
    const map = new Map<string, number>();
    for (const student of students) {
      const name = student.course_name?.trim() ?? '';
      map.set(name, (map.get(name) ?? 0) + 1);
    }
    return Array.from(map.entries()).map(([name, count]) => ({ name, count }));
  }, [students]);

  /**
   * 左栏课程导航：只列「已经有学生的课程」。
   * 名单来源包括学习通班级导入与教师手动添加（course_name 落库即计为一门课），
   * 学习通里存在但还没导入学生的课程不在左栏刷屏，只在导入面板的课程下拉里可选。
   */
  const courseNav = useMemo(() => {
    return [...courseBuckets].sort((left, right) => {
      if (!left.name) return 1;
      if (!right.name) return -1;
      return left.name.localeCompare(right.name, 'zh');
    });
  }, [courseBuckets]);

  /**
   * 进入弹窗时默认停在第一门「有学生名单」的课程上。
   * 「全部课程」只是跨课程的总览视图，不再默认铺开整份名单。
   */
  const didInitCourse = useRef(false);
  useEffect(() => {
    if (!open) {
      didInitCourse.current = false;
      return;
    }
    if (didInitCourse.current || courseNav.length === 0) return;
    didInitCourse.current = true;
    setActiveCourse(courseNav[0]?.name ?? '__all__');
  }, [open, courseNav]);

  /** 当前课程被删空或改名后，回落到总览视图，避免停在空课程上 */
  useEffect(() => {
    if (activeCourse === '__all__') return;
    if (!courseNav.some((item) => item.name === activeCourse)) {
      setActiveCourse('__all__');
    }
  }, [activeCourse, courseNav]);

  /** 当前课程 + 搜索词下的学生 */
  const filteredStudents = useMemo(() => {
    const base =
      activeCourse === '__all__'
        ? students
        : students.filter((student) => (student.course_name?.trim() ?? '') === activeCourse);
    const kw = keyword.trim().toLowerCase();
    if (!kw) return base;
    return base.filter(
      (student) =>
        student.student_name.toLowerCase().includes(kw) ||
        student.student_no.toLowerCase().includes(kw) ||
        (student.class_name ?? '').toLowerCase().includes(kw),
    );
  }, [students, activeCourse, keyword]);

  /** 学生按班级分组 */
  const groupedStudents = useMemo(() => {
    const map = new Map<string, StudentRow[]>();
    for (const student of filteredStudents) {
      const key = student.class_name?.trim() || '未分班';
      const bucket = map.get(key);
      if (bucket) bucket.push(student);
      else map.set(key, [student]);
    }
    return Array.from(map.entries()).sort((left, right) => left[0].localeCompare(right[0], 'zh'));
  }, [filteredStudents]);

  /** 课程被清空后回退到全部 */
  useEffect(() => {
    if (activeCourse === '__all__') return;
    if (!courseNav.some((item) => item.name === activeCourse)) setActiveCourse('__all__');
  }, [activeCourse, courseNav]);

  /**
   * 把手动输入的课程名解析成 course_id / course_name。
   * 与学习通某门课程同名时复用它的 courseId（保证和导入的学生算同一门课），否则落 `manual:<名称>`。
   */
  const resolveCourseByName = (raw: string): {
    course_id: string | null;
    course_name: string | null;
  } => {
    const name = raw.trim();
    if (!name) return { course_id: null, course_name: null };
    const matched = courses.find((item) => (item.courseName ?? '').trim() === name);
    return matched
      ? { course_id: String(matched.courseId), course_name: name }
      : { course_id: `manual:${name}`, course_name: name };
  };

  const handleAdd = async () => {
    if (!studentNo.trim() || !studentName.trim()) {
      setError('请填写学号与姓名');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const course = resolveCourseByName(courseInput);
      await apiPost('/api/students', {
        items: [
          {
            student_no: studentNo.trim(),
            student_name: studentName.trim(),
            source: 'manual',
            class_name: className.trim() || null,
            course_id: course.course_id,
            course_name: course.course_name,
          },
        ],
      });
      setStudentNo('');
      setStudentName('');
      setFlash('已加入学生名单');
      await loadStudents();
      onChanged();
    } catch (addError) {
      setError(addError instanceof Error ? addError.message : '添加失败');
    } finally {
      setSaving(false);
    }
  };

  const performRemove = async (id: string) => {
    setError('');
    try {
      await apiDelete(`/api/students?id=${encodeURIComponent(id)}`);
      setStudents((prev) => prev.filter((item) => item.id !== id));
      onChanged();
    } catch (removeError) {
      setError(removeError instanceof Error ? removeError.message : '移除失败');
    }
  };

  /** 从名单移除学生：破坏性操作，走确认弹窗，避免误点把学生删掉 */
  const handleRemove = (student: StudentRow) => {
    setAsk({
      title: `把 ${student.student_name} 移出名单？`,
      description: `学号 ${student.student_no} 将不再出现在这份课程名单里。`,
      details: ['该学生的历史提交与成绩保留，不受影响'],
      confirmText: '移除学生',
      tone: 'danger',
      icon: <Trash2 strokeWidth={1.8} />,
      run: () => performRemove(student.id),
    });
  };

  /** 删除整门课程的名单（课程由名单聚合而来，删课程即清空这门课的学生） */
  const performDeleteCourse = async (courseName: string) => {
    const label = courseName || '未指定课程';
    setDeletingCourse(courseName);
    setError('');
    try {
      const data = await apiDelete<{ removed: number }>(
        `/api/courses?courseName=${encodeURIComponent(courseName)}`,
      );
      setFlash(`已删除课程「${label}」，移除 ${data.removed} 名学生`);
      if (activeCourse === courseName) setActiveCourse('__all__');
      await loadStudents();
      onChanged();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : '删除课程失败');
    } finally {
      setDeletingCourse(null);
    }
  };

  const handleDeleteCourse = (courseName: string) => {
    const label = courseName || '未指定课程';
    const count = students.filter(
      (student) => (student.course_name?.trim() ?? '') === courseName,
    ).length;
    setAsk({
      title: `删除课程「${label}」？`,
      description: `这门课的 ${count} 名学生将从名单里移除。`,
      details: ['已发布的作业与历史提交保留，不受影响', '学生之后不再看到这门课的作业列表'],
      confirmText: '删除课程',
      tone: 'danger',
      icon: <Trash2 strokeWidth={1.8} />,
      hint: '如果只是想让班里学生不再收到新作业，用「结课」更合适；结课可以随时重新开放。',
      run: () => performDeleteCourse(courseName),
    });
  };

  /** 课程名 → 结课接口的 courseKey：优先用 /api/courses 的 courseId，其次名单里的 course_id */
  const courseKeyOfName = (courseName: string): string => {
    const matched = courseStates.find((item) => item.courseName === courseName);
    if (matched) return matched.courseId;
    const sample = students.find((student) => (student.course_name?.trim() ?? '') === courseName);
    const sampleId = (sample?.course_id ?? '').trim();
    if (sampleId) return sampleId;
    return courseName ? `name:${courseName}` : 'name:';
  };

  const courseStateByName = (courseName: string) =>
    courseStates.find((item) => item.courseName === courseName) ?? null;

  /** 课程名 + 分组名（「未分班」对应空班级名）→ 该班级的结课状态 */
  const classStateOf = (courseName: string, groupName: string) => {
    const state = courseStateByName(courseName);
    if (!state) return null;
    const className = groupName === '未分班' ? '' : groupName.trim();
    return state.classes.find((item) => (item.className ?? '').trim() === className) ?? null;
  };

  /**
   * 手动结课 / 重新开放「某门课的某个班级」。
   * 结课粒度是班级：同门课的其它班级不受影响。
   */
  const performToggleClose = async (
    courseName: string,
    groupName: string,
    action: 'close' | 'reopen',
  ) => {
    const className = groupName === '未分班' ? '' : groupName.trim();
    const label = `${courseName || '未指定课程'} · ${groupName}`;
    const busyKey = `${courseName}\u0000${groupName}`;
    setClosingCourse(busyKey);
    setError('');
    try {
      await apiPost('/api/courses', {
        courseKey: courseKeyOfName(courseName),
        className,
        action,
      });
      setFlash(action === 'close' ? `已结课「${label}」` : `已重新开放「${label}」`);
      await Promise.all([loadStudents(), loadCourseStates()]);
      onChanged();
    } catch (closeError) {
      setError(closeError instanceof Error ? closeError.message : '结课操作失败');
    } finally {
      setClosingCourse(null);
    }
  };

  /**
   * 手动结课 / 重新开放「某门课的某个班级」。
   * 结课粒度是班级：同门课的其它班级不受影响。影响面在确认弹窗里逐条列出。
   */
  const handleToggleClose = (
    courseName: string,
    groupName: string,
    action: 'close' | 'reopen',
  ) => {
    const label = `${courseName || '未指定课程'} · ${groupName}`;
    const count = students.filter(
      (student) =>
        (student.course_name?.trim() ?? '') === courseName &&
        ((student.class_name?.trim() ?? '') || '未分班') === groupName,
    ).length;

    if (action === 'reopen') {
      setAsk({
        title: `重新开放「${label}」？`,
        description: `这个班级的 ${count} 名学生会重新收到这门课的作业。`,
        details: ['重新开放时发出的作业，班内学生可以正常提交'],
        confirmText: '重新开放',
        tone: 'primary',
        icon: <Unlock strokeWidth={1.8} />,
        run: () => performToggleClose(courseName, groupName, 'reopen'),
      });
      return;
    }

    setAsk({
      title: `结课班级「${label}」？`,
      description: `结课后这个班 ${count} 名学生不再收到该课程之后发布的作业。`,
      details: [
        '已交过的作业与成绩保留，学生仍可查看',
        '之前发布但没交过的作业，对他们不再显示',
        '需要用到某个学生时，可在「加入学生」里单独把他加回班级',
      ],
      confirmText: '结课',
      tone: 'danger',
      icon: <Lock strokeWidth={1.8} />,
      hint: '结课可随时重新开放，不影响其它班级。',
      run: () => performToggleClose(courseName, groupName, 'close'),
    });
  };

  /** 把学生单独加回课程：只改这名学生自己的结课状态，班级的结课状态不动 */
  const handleJoinCourse = async (student: StudentRow) => {
    if (activeCourse === '__all__') return;
    const key = courseKeyOfName(activeCourse);
    const courseId = key.startsWith('name:') ? '' : key;
    setJoiningId(student.id);
    setError('');
    try {
      await apiPatch('/api/students', {
        id: student.id,
        inCourse: true,
        courseId,
        courseName: activeCourse,
        className: student.class_name ?? '',
      });
      setFlash(`已把 ${student.student_name} 加回「${activeCourse}」，之后发布的作业他会收到`);
      await Promise.all([loadStudents(), loadCourseStates()]);
      onChanged();
    } catch (joinError) {
      setError(joinError instanceof Error ? joinError.message : '加入课程失败');
    } finally {
      setJoiningId(null);
    }
  };

  /** 单独给一名学生结课：只影响他自己，班级结课状态与其它学生都不变 */
  const performStudentClose = async (student: StudentRow) => {
    setJoiningId(student.id);
    setError('');
    try {
      await apiPatch('/api/students', { id: student.id, inCourse: false });
      setFlash(`已把 ${student.student_name} 单独结课，他不会再收到这门课的作业`);
      await Promise.all([loadStudents(), loadCourseStates()]);
      onChanged();
    } catch (closeError) {
      setError(closeError instanceof Error ? closeError.message : '单独结课失败');
    } finally {
      setJoiningId(null);
    }
  };

  /** 单独结课的确认弹窗：说明只影响这一名学生，随时可以加回 */
  const handleStudentClose = (student: StudentRow) => {
    setAsk({
      title: `给 ${student.student_name} 单独结课？`,
      description: '这节课只对这名学生结课，班级和其它同学的结课状态都不变。',
      details: [
        '之后发布的作业他不再收到，作业列表里也看不到',
        '已交过的作业与成绩保留，随时可以再加回课程',
      ],
      confirmText: '单独结课',
      tone: 'danger',
      icon: <Lock strokeWidth={1.8} />,
      run: () => performStudentClose(student),
    });
  };

  /** 挑选学生加入当前课程：候选为全部名单里还没有在这门课上的学生（含已结课学生） */
  const pickCandidates = useMemo(() => {
    if (activeCourse === '__all__') return [];
    const kw = pickKeyword.trim().toLowerCase();
    return students.filter((student) => {
      const onCourse =
        (student.course_name?.trim() ?? '') === activeCourse && student.course_left !== true;
      if (onCourse) return false;
      if (!kw) return true;
      return (
        student.student_name.toLowerCase().includes(kw) ||
        student.student_no.toLowerCase().includes(kw) ||
        (student.course_name ?? '').toLowerCase().includes(kw)
      );
    });
  }, [students, activeCourse, pickKeyword]);

  const loadCourses = async (options?: { silent?: boolean }) => {
    const silent = options?.silent ?? false;
    setFanyaLoading(true);
    if (!silent) setError('');
    try {
      const data = await callChaoxingBiz<{ status: boolean; msg?: string; data?: FanyaCourse[] }>(
        TEACHING_COURSES_URL,
      );
      if (data.status !== true || !Array.isArray(data.data)) {
        throw new Error(data.msg || '未读取到你在学习通的授课课程');
      }
      const list = data.data.filter((item) => item.isFiled !== 1);
      setCourses(list);
      if (!silent) {
        setFlash(list.length === 0 ? '学习通里没有在教课程' : `读取到 ${list.length} 门授课课程`);
      }
    } catch (courseError) {
      // 静默模式（打开弹窗自动预载）失败不打扰用户，课程列表回退为名单里的课程
      if (!silent) {
        setError(courseError instanceof Error ? courseError.message : '读取授课课程失败');
      }
    } finally {
      setFanyaLoading(false);
    }
  };

  const loadClasses = async (nextCourseId: string) => {
    setCourseId(nextCourseId);
    setClasses([]);
    setClazzId('');
    setClassStudents([]);
    if (!nextCourseId) return;
    setFanyaLoading(true);
    setError('');
    try {
      const data = await callChaoxingBiz<{ status: boolean; msg?: string; data?: FanyaClass[] }>(
        CLASS_LIST_URL,
        { courseid: nextCourseId },
      );
      if (data.status !== true || !Array.isArray(data.data)) {
        throw new Error(data.msg || '未读取到班级列表');
      }
      setClasses(data.data);
    } catch (classError) {
      setError(classError instanceof Error ? classError.message : '读取班级失败');
    } finally {
      setFanyaLoading(false);
    }
  };

  const loadClassStudents = async (nextClazzId: string) => {
    setClazzId(nextClazzId);
    setClassStudents([]);
    if (!nextClazzId || !courseId) return;
    setFanyaLoading(true);
    setError('');
    try {
      const data = await callChaoxingBiz<FanyaClassStudent[]>(CLASS_STUDENTS_URL, {
        courseid: courseId,
        clazzid: nextClazzId,
      });
      if (!Array.isArray(data)) {
        throw new Error('班级学生名单返回异常');
      }
      setClassStudents(data);
      if (data.length === 0) setError('该班级没有学生，或课程与班级不匹配');
    } catch (listError) {
      setError(listError instanceof Error ? listError.message : '读取班级学生失败');
    } finally {
      setFanyaLoading(false);
    }
  };

  const handleImport = async () => {
    if (classStudents.length === 0) return;
    const className2 = classes.find((item) => String(item.clazzId) === clazzId)?.clazzName ?? null;
    const importCourseName =
      courses.find((item) => String(item.courseId) === courseId)?.courseName?.trim() ?? null;
    const items = classStudents
      .map((item) => ({
        student_no: String(item.loginName ?? '').trim(),
        student_name: String(item.userName ?? '').trim(),
        source: 'class' as const,
        class_name: className2,
        course_id: courseId,
        course_name: importCourseName,
      }))
      .filter((item) => item.student_no && item.student_name);

    if (items.length === 0) {
      setError('班级学生缺少学号或姓名，无法导入');
      return;
    }

    setImporting(true);
    setError('');
    try {
      const data = await apiPost<{ added: number }>('/api/students', { items });
      setFlash(`已导入 ${data.added} 名学生`);
      setPanel('none');
      setClassStudents([]);
      setClazzId('');
      if (importCourseName) setActiveCourse(importCourseName);
      await loadStudents();
      onChanged();
    } catch (importError) {
      setError(importError instanceof Error ? importError.message : '导入失败');
    } finally {
      setImporting(false);
    }
  };

  const totalStudents = students.length;

  return (
    <>
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[88dvh] max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 max-sm:h-dvh max-sm:max-h-dvh max-sm:w-screen max-sm:max-w-none max-sm:rounded-none sm:max-w-4xl">
        <DialogHeader className="border-b border-border/70 px-6 py-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2 pr-8">
            <DialogTitle className="text-lg">学生管理</DialogTitle>
            <span className="font-mono text-[11px] text-muted-foreground">
              {courseBuckets.length} 门课程 · {totalStudents} 人
            </span>
          </div>
          <DialogDescription className="text-xs leading-6">
            先选课程，再看这门课的学生。学生用学习通账号登录后按学号自动关联，无需再输学号。
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 flex-1 md:grid-cols-[228px_minmax(0,1fr)]">
          {/* 左：课程清单 */}
          <aside className="flex min-h-0 flex-col border-b border-border/70 bg-muted/20 p-3 md:border-r md:border-b-0">
            <p className="px-1 font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
              我的课程
            </p>
            <ul className="mt-2 min-h-0 flex-1 space-y-1 overflow-y-auto pr-1">
              <li>
                <button
                  type="button"
                  onClick={() => setActiveCourse('__all__')}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                    activeCourse === '__all__'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:bg-card hover:text-foreground'
                  }`}
                >
                  <span className="truncate font-medium">全部课程</span>
                  <span className="font-mono text-[10px] opacity-80">{totalStudents}</span>
                </button>
              </li>
              {courseNav.map((bucket) => {
                const state = courseStateByName(bucket.name);
                // 课程级只做「整体已结课」的提示，结课/重开的具体操作放在右侧各班级分组头
                const allClosed = state?.closed === true;
                const partialClosed = (state?.closedClassCount ?? 0) > 0 && !allClosed;
                return (
                  <li
                    key={bucket.name || '__none__'}
                    className="group/course flex items-center gap-1"
                  >
                    <button
                      type="button"
                      onClick={() => setActiveCourse(bucket.name)}
                      className={`flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                        activeCourse === bucket.name
                          ? 'bg-primary text-primary-foreground'
                          : 'text-muted-foreground hover:bg-card hover:text-foreground'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1">
                        <span className="truncate font-medium">{bucket.name || '未指定课程'}</span>
                        {allClosed && (
                          <span className="shrink-0 rounded-full border border-current/30 px-1 py-px font-mono text-[9px] opacity-80">
                            已结课
                          </span>
                        )}
                        {partialClosed && (
                          <span className="shrink-0 rounded-full border border-current/30 px-1 py-px font-mono text-[9px] opacity-70">
                            {state?.closedClassCount}/{state?.classCount} 班结课
                          </span>
                        )}
                      </span>
                      <span className="font-mono text-[10px] opacity-80">{bucket.count}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`删除课程 ${bucket.name || '未指定课程'}`}
                      title="删除这门课程（清空该课程的学生名单）"
                      disabled={deletingCourse === bucket.name}
                      onClick={() => void handleDeleteCourse(bucket.name)}
                      className="shrink-0 rounded-md p-1 text-muted-foreground opacity-0 transition-opacity group-hover/course:opacity-100 focus-visible:opacity-100 hover:bg-destructive/10 hover:text-destructive disabled:opacity-60"
                    >
                      {deletingCourse === bucket.name ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="size-3.5" strokeWidth={1.7} />
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
            {courseNav.length === 0 && (
              <p className="mt-3 px-1 text-[11px] leading-5 text-muted-foreground">
                还没有课程。从学习通导入班级后，课程会自动出现在这里。
              </p>
            )}
          </aside>

          {/* 右：学生列表 + 录入面板 */}
          <section className="flex min-h-0 flex-col">
            <div className="flex flex-wrap items-center gap-2 border-b border-border/70 px-4 py-2.5">
              <div className="relative min-w-40 flex-1">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                  strokeWidth={1.8}
                />
                <Input
                  value={keyword}
                  onChange={(event) => setKeyword(event.target.value)}
                  placeholder="按姓名、学号或班级搜索"
                  className="h-8 pl-8 text-xs"
                />
              </div>
              <Button
                type="button"
                variant={panel === 'manual' ? 'default' : 'outline'}
                size="sm"
                className="rounded-full"
                onClick={() => setPanel((prev) => (prev === 'manual' ? 'none' : 'manual'))}
              >
                <UserPlus className="size-3.5" strokeWidth={1.8} />
                手动添加
              </Button>
              <Button
                type="button"
                variant={panel === 'import' ? 'default' : 'outline'}
                size="sm"
                className="rounded-full"
                onClick={() => setPanel((prev) => (prev === 'import' ? 'none' : 'import'))}
              >
                <Download className="size-3.5" strokeWidth={1.8} />
                从学习通导入
              </Button>
              {activeCourse !== '__all__' && (
                <Button
                  type="button"
                  variant={pickOpen ? 'default' : 'outline'}
                  size="sm"
                  className="rounded-full"
                  onClick={() => {
                    setPickOpen((prev) => !prev);
                    setPickKeyword('');
                  }}
                >
                  <UserCheck className="size-3.5" strokeWidth={1.8} />
                  加入学生
                </Button>
              )}
            </div>

            {/* 工具条、提示、录入面板固定不滚动，只有下方学生名单滚动 */}
            <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 py-3">
              {error && (
                <p className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[11px] leading-5 text-destructive">
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.75} />
                  {error}
                </p>
              )}
              {flash && !error && (
                <p className="flex items-center gap-2 rounded-lg border border-correct/30 bg-correct/5 px-3 py-2 text-[11px] leading-5 text-correct">
                  <CheckCircle2 className="size-3.5 shrink-0" strokeWidth={1.9} />
                  {flash}
                </p>
              )}

              {pickOpen && activeCourse !== '__all__' && (
                <div className="rounded-xl border border-border/70 bg-card p-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-foreground">
                      把学生加入「{activeCourse}」
                    </p>
                    <button
                      type="button"
                      aria-label="收起"
                      onClick={() => setPickOpen(false)}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-3.5" strokeWidth={1.9} />
                    </button>
                  </div>
                  <p className="mt-1 text-[11px] leading-5 text-muted-foreground">
                    结课课程的学生也能在这里挑出来加回，加回后正常接收这门课的作业。
                  </p>
                  <Input
                    value={pickKeyword}
                    onChange={(event) => setPickKeyword(event.target.value)}
                    placeholder="按姓名、学号或原课程搜索"
                    className="mt-2 h-8 text-xs"
                  />
                  {pickCandidates.length === 0 ? (
                    <p className="mt-2 px-1 text-[11px] text-muted-foreground">
                      没有可加入的学生（名单里的人都已在这门课上）
                    </p>
                  ) : (
                    <ul className="mt-2 max-h-44 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/70">
                      {pickCandidates.map((student) => (
                        <li
                          key={student.id}
                          className="flex items-center gap-2 px-2.5 py-1.5 text-[11px]"
                        >
                          <span className="min-w-0 flex-1 truncate text-foreground">
                            {student.student_name}
                            <span className="ml-1.5 font-mono text-[10px] text-muted-foreground">
                              {student.student_no}
                            </span>
                          </span>
                          <span className="shrink-0 truncate text-[10px] text-muted-foreground">
                            {student.course_name?.trim() || '未指定课程'}
                          </span>
                          {student.course_left === true && (
                            <span className="shrink-0 rounded-full border border-border/70 px-1 py-px font-mono text-[9px] text-muted-foreground">
                              已结课
                            </span>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-6 shrink-0 rounded-full px-2 text-[10px]"
                            disabled={joiningId === student.id}
                            onClick={() => void handleJoinCourse(student)}
                          >
                            {joiningId === student.id ? (
                              <Loader2 className="size-3 animate-spin" />
                            ) : (
                              '加入'
                            )}
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {panel === 'manual' && (
                <div className="rounded-xl border border-border/70 bg-card p-3">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-semibold text-foreground">手动添加一名学生</p>
                    <button
                      type="button"
                      aria-label="收起"
                      onClick={() => setPanel('none')}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-3.5" strokeWidth={1.9} />
                    </button>
                  </div>
                  <div className="mt-2.5 grid gap-2 sm:grid-cols-2">
                    <label className="space-y-1">
                      <span className="text-[11px] text-muted-foreground">学号</span>
                      <Input
                        value={studentNo}
                        onChange={(event) => setStudentNo(event.target.value)}
                        placeholder="2023010101"
                        className="h-8 text-xs"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] text-muted-foreground">姓名</span>
                      <Input
                        value={studentName}
                        onChange={(event) => setStudentName(event.target.value)}
                        placeholder="李四"
                        className="h-8 text-xs"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] text-muted-foreground">班级（可直接输入）</span>
                      <Input
                        value={className}
                        onChange={(event) => setClassName(event.target.value)}
                        placeholder="如：24计科2班"
                        maxLength={64}
                        className="h-8 text-xs"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] text-muted-foreground">课程（可直接输入）</span>
                      <Input
                        value={courseInput}
                        onChange={(event) => setCourseInput(event.target.value)}
                        placeholder="如：计算机网络"
                        maxLength={80}
                        list="known-course-options"
                        className="h-8 text-xs"
                      />
                      <datalist id="known-course-options">
                        {Array.from(
                          new Set([
                            ...knownCourses,
                            ...courses.map((course) => (course.courseName ?? '').trim()),
                          ]),
                        )
                          .filter((name) => Boolean(name))
                          .map((name) => (
                            <option key={name} value={name} />
                          ))}
                      </datalist>
                    </label>
                  </div>
                  <div className="mt-2.5 flex justify-end">
                    <Button
                      type="button"
                      size="sm"
                      disabled={saving}
                      onClick={() => void handleAdd()}
                      className="rounded-full"
                    >
                      {saving ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Plus className="size-3.5" />
                      )}
                      加入名单
                    </Button>
                  </div>
                </div>
              )}

              {panel === 'import' && (
                <div className="rounded-xl border border-border/70 bg-card p-3">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-semibold text-foreground">从学习通班级导入</p>
                    <button
                      type="button"
                      aria-label="收起"
                      onClick={() => setPanel('none')}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-3.5" strokeWidth={1.9} />
                    </button>
                  </div>
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="rounded-full"
                      disabled={fanyaLoading}
                      onClick={() => void loadCourses()}
                    >
                      {fanyaLoading ? <Loader2 className="size-3.5 animate-spin" /> : null}
                      读取我的授课课程
                    </Button>
                    <span className="text-[11px] text-muted-foreground">
                      {courses.length > 0 ? `已读取 ${courses.length} 门` : '点左侧按钮读取课程'}
                    </span>
                  </div>
                  <div className="mt-2 grid gap-2 sm:grid-cols-2">
                    <label className="space-y-1">
                      <span className="text-[11px] text-muted-foreground">课程</span>
                      <select
                        value={courseId}
                        onChange={(event) => void loadClasses(event.target.value)}
                        className="h-8 w-full rounded-lg border border-input bg-background px-2 text-xs text-foreground"
                      >
                        <option value="">请选择课程</option>
                        {courses.map((course) => (
                          <option key={String(course.courseId)} value={String(course.courseId)}>
                            {(course.courseName ?? '未命名课程').trim()}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] text-muted-foreground">班级</span>
                      <select
                        value={clazzId}
                        onChange={(event) => void loadClassStudents(event.target.value)}
                        className="h-8 w-full rounded-lg border border-input bg-background px-2 text-xs text-foreground"
                        disabled={classes.length === 0}
                      >
                        <option value="">请选择班级</option>
                        {classes.map((clazz) => (
                          <option key={String(clazz.clazzId)} value={String(clazz.clazzId)}>
                            {(clazz.clazzName ?? '未命名班级').trim()}
                            {clazz.studentCount ? `（${clazz.studentCount} 人）` : ''}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {classStudents.length > 0 && (
                    <div className="mt-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[11px] text-muted-foreground">
                          待导入 {classStudents.length} 人，重复学号会自动更新
                        </p>
                        <Button
                          type="button"
                          size="sm"
                          className="rounded-full"
                          disabled={importing}
                          onClick={() => void handleImport()}
                        >
                          {importing ? <Loader2 className="size-3.5 animate-spin" /> : null}
                          导入名单
                        </Button>
                      </div>
                      <ul className="mt-1.5 max-h-36 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/70">
                        {classStudents.map((student, index) => (
                          <li
                            key={`${String(student.personId ?? student.userId ?? index)}`}
                            className="flex items-center justify-between px-2.5 py-1.5 text-[11px]"
                          >
                            <span className="text-foreground">{student.userName || '未命名'}</span>
                            <span className="font-mono text-[10px] text-muted-foreground">
                              {student.loginName || '—'}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {/* 学生名单：仅此区域滚动，上方面板与搜索固定 */}
              <div className="-mr-1 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
              {loading ? (
                <p className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
                  <Loader2 className="size-3.5 animate-spin" /> 正在读取名单…
                </p>
              ) : filteredStudents.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border bg-muted/20 px-4 py-10 text-center">
                  <span className="icon-chip mx-auto size-9 bg-card text-muted-foreground">
                    <Users className="size-4" strokeWidth={1.8} />
                  </span>
                  <p className="mt-2.5 text-sm font-medium text-foreground">
                    {students.length === 0 ? '名单还是空的' : '这门课程下还没有学生'}
                  </p>
                  <p className="mt-1 text-[11px] leading-5 text-muted-foreground">
                    可以手动添加，或从学习通班级一键导入
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                    {activeCourse === '__all__' ? '全部学生' : activeCourse} · {filteredStudents.length} 人
                  </p>
                  {groupedStudents.map(([groupName, members], groupIndex) => (
                    <div
                      key={groupName}
                      className={`${toneByIndex(groupIndex)} rounded-xl border border-[var(--tone-line)]`}
                    >
                      <div className="flex items-center justify-between gap-2 rounded-t-xl border-b border-border/60 bg-[var(--tone-soft)] px-3 py-1.5">
                        <p className="flex min-w-0 items-center gap-1.5 text-[11px] font-semibold text-foreground">
                          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[var(--tone)]" />
                          <span className="truncate">{groupName}</span>
                        </p>
                        <span className="flex shrink-0 items-center gap-1.5">
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {members.length} 人
                          </span>
                          {activeCourse !== '__all__' &&
                            (() => {
                              const state = classStateOf(activeCourse, groupName);
                              const closed = state?.closed === true;
                              const leftCount = members.filter(
                                (member) => member.course_left === true,
                              ).length;
                              const busy =
                                closingCourse === `${activeCourse}\u0000${groupName}`;
                              return (
                                <>
                                  {closed && (
                                    <span className="rounded-full border border-border/70 bg-card/70 px-1.5 py-0.5 font-mono text-[9px] text-muted-foreground">
                                      {state?.autoClosed ? '到期自动结课' : '已结课'}
                                    </span>
                                  )}
                                  {!closed && leftCount > 0 && (
                                    <span
                                      title="这些人已结课（随班级结课或单独结课），收不到这门课后续发布的作业；点他们那一行的加回按钮即可恢复"
                                      className="rounded-full border border-border/70 bg-card/70 px-1.5 py-0.5 font-mono text-[9px] text-muted-foreground"
                                    >
                                      {leftCount} 人已结课
                                    </span>
                                  )}
                                  <button
                                    type="button"
                                    aria-label={`${closed ? '重新开放' : '结课'}班级 ${groupName}`}
                                    title={
                                      closed
                                        ? '重新开放这个班级：学生重新收到这门课的作业'
                                        : `结课这个班级${
                                            state?.autoCloseAt
                                              ? '（不结课也会在首次导入 6 个月后自动结课）'
                                              : ''
                                          }：班内学生不再收到后续作业（已交作业与成绩保留），教师仍可单独把学生加回`
                                    }
                                    disabled={busy}
                                    onClick={() =>
                                      void handleToggleClose(
                                        activeCourse,
                                        groupName,
                                        closed ? 'reopen' : 'close',
                                      )
                                    }
                                    className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-card hover:text-foreground disabled:opacity-60"
                                  >
                                    {busy ? (
                                      <Loader2 className="size-3.5 animate-spin" />
                                    ) : closed ? (
                                      <Unlock className="size-3.5" strokeWidth={1.7} />
                                    ) : (
                                      <Lock className="size-3.5" strokeWidth={1.7} />
                                    )}
                                  </button>
                                </>
                              );
                            })()}
                        </span>
                      </div>
                      <ul className="divide-y divide-border/60">
                        {members.map((student) => (
                          <li
                            key={student.id}
                            className="flex items-center gap-2.5 px-3 py-2 transition-colors hover:bg-muted/30"
                          >
                            <span className="w-24 shrink-0 font-mono text-[11px] text-muted-foreground">
                              {student.student_no}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                              {student.student_name}
                            </span>
                            <span
                              className={`${
                                student.user_id ? 'tone-done' : 'tone-pending'
                              } tone-surface shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[10px]`}
                            >
                              {student.user_id ? '已关联' : '待认领'}
                            </span>
                            {student.course_left === true && (
                              <span className="shrink-0 rounded-full border border-border/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                                已结课
                              </span>
                            )}
                            {student.course_left === true && activeCourse !== '__all__' && (
                              <button
                                type="button"
                                aria-label={`把 ${student.student_name} 加回课程`}
                                title="把这名学生加回本课程，之后正常接收作业"
                                disabled={joiningId === student.id}
                                onClick={() => void handleJoinCourse(student)}
                                className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-60"
                              >
                                {joiningId === student.id ? (
                                  <Loader2 className="size-3.5 animate-spin" />
                                ) : (
                                  <RotateCcw className="size-3.5" strokeWidth={1.7} />
                                )}
                              </button>
                            )}
                            {student.course_left !== true && activeCourse !== '__all__' && (
                              <button
                                type="button"
                                aria-label={`给 ${student.student_name} 单独结课`}
                                title="只给这名学生单独结课：他不再收到这门课之后的作业，班级和其它同学不受影响"
                                disabled={joiningId === student.id}
                                onClick={() => handleStudentClose(student)}
                                className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-60"
                              >
                                {joiningId === student.id ? (
                                  <Loader2 className="size-3.5 animate-spin" />
                                ) : (
                                  <Lock className="size-3.5" strokeWidth={1.7} />
                                )}
                              </button>
                            )}
                            <button
                              type="button"
                              aria-label={`移除 ${student.student_name}`}
                              onClick={() => handleRemove(student)}
                              className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                            >
                              <Trash2 className="size-3.5" strokeWidth={1.7} />
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              )}
              </div>
            </div>
          </section>
        </div>
      </DialogContent>
    </Dialog>

    <ConfirmDialog
      request={ask}
      busy={askBusy}
      onCancel={() => {
        if (askBusy) return;
        setAsk(null);
      }}
      onConfirm={async () => {
        if (!ask) return;
        setAskBusy(true);
        try {
          await ask.run();
        } finally {
          setAskBusy(false);
          setAsk(null);
        }
      }}
    />
    </>
  );
}
