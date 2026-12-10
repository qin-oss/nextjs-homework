import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BarChart3,
  BookOpen,
  CalendarClock,
  CheckCircle2,
  FilePlus2,
  FileText,
  Layers,
  Loader2,
  LogOut,
  Pencil,
  Plus,
  Sigma,
  Trash2,
  Upload,
  Users,
} from 'lucide-react';

import { apiDelete, apiGet, apiPatch, apiPost } from '@/lib/api-client';
import { notifyClassOfNewAssignment } from '@/lib/notify-class';
import { readPastedPayload } from '@/lib/paste-math';
import { getSupabase } from '@/lib/supabase';
import { Button } from '@/components/ui/button';
import { FormulaEditor } from '@/components/formula-pad';
import { MathText } from '@/components/math-text';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { AssignmentAnalysis } from './assignment-analysis';
import { TeacherStudents } from './teacher-students';
import type { AssignmentListResponse, TeacherAssignment } from './types';

/** 教师上传的作业文档（题目 / 答案） */
interface LectureDoc {
  fileId: string;
  name: string;
  size: number;
}

/** 识别出来的一道题：题目原文 + 对应答案 */
interface RecognizedQuestionItem {
  no: string;
  text: string;
  answer: string;
  fullScore: number;
}

/** 发布表单里的单题录入：题号 + 题目 + 答案，题数由老师自己决定 */
interface QuestionDraft {
  no: string;
  text: string;
  answer: string;
  /** 老师手工改过题干：有修改的题目以修改内容为准 */
  editedText?: boolean;
  /** 老师手工改过答案：有修改的答案以修改内容为准 */
  editedAnswer?: boolean;
}

/** 文档识别结果：题目按题号分段，答案挂在对应题号后面 */
interface RecognizeResponse {
  questions: RecognizedQuestionItem[];
  questionText: string;
  answerText: string;
  answerUnmatched: boolean;
  plan: Array<{ no: string; fullScore: number }>;
}

/** 已导入学生的课程（来自 /api/courses） */
interface CourseOption {
  courseId: string;
  courseName: string;
  studentCount: number;
  classCount: number;
}

const MAX_DOCUMENTS = 3;

function formatDate(value: string | null): string {
  if (!value) return '未设置截止';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '未设置截止';
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** 截止状态：列表标识与弹窗文案共用，避免每处各写一套时间判断 */
function dueState(value: string | null): 'none' | 'open' | 'closed' {
  if (!value) return 'none';
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return 'none';
  return time <= Date.now() ? 'closed' : 'open';
}

/** 默认作业窗口：开始时间起 24 小时 */
const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Date → datetime-local 需要的本地时间字符串（同时用于默认值回填） */
function toLocalInput(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function TeacherPanel({
  userName,
  onLogout,
}: {
  userName: string;
  onLogout: () => void;
}) {
  const [assignments, setAssignments] = useState<TeacherAssignment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [activeId, setActiveId] = useState<string | null>(null);
  /** 课程筛选：具体 course_id；空串表示尚未选到课程（兜底显示全部） */
  /** 当前课程：进入默认落在第一门课程上，不再有「全部课程」视图 */
  const [activeCourse, setActiveCourse] = useState('');
  const [courses, setCourses] = useState<CourseOption[]>([]);
  const [publishOpen, setPublishOpen] = useState(false);
  const [studentsOpen, setStudentsOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [title, setTitle] = useState('');
  const [coursePick, setCoursePick] = useState('');
  const [customCourse, setCustomCourse] = useState('');
  /**
   * 题目与答案：老师一题一题录（题数由自己定），
   * 上传文档识别成功后会自动按题号填进来，之后仍可手改。
   */
  const [questionDrafts, setQuestionDrafts] = useState<QuestionDraft[]>([]);
  const [questionDocs, setQuestionDocs] = useState<LectureDoc[]>([]);
  const [answerDocs, setAnswerDocs] = useState<LectureDoc[]>([]);
  const [uploadingDoc, setUploadingDoc] = useState<'question' | 'answer' | null>(null);
  /** 文档识别：上传完立刻识别，识别中可以中断换文档 */
  const [recognizing, setRecognizing] = useState(false);
  const [recognizeError, setRecognizeError] = useState('');
  const [recognized, setRecognized] = useState<RecognizeResponse | null>(null);
  /** 识别结果里当前查看的题号：列表只放小按钮，点哪个看哪一题 */
  const [activeQuestionNo, setActiveQuestionNo] = useState<string | null>(null);
  /** 文档识别结果正在改哪一块：题目 / 答案逐块切换编辑，避免满屏输入框 */
  const [draftEditField, setDraftEditField] = useState<'text' | 'answer' | null>(null);
  /** 公式编辑器弹窗：打开前记住光标位置，确定后插回去 */
  const [formulaOpen, setFormulaOpen] = useState(false);
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const answerAreaRef = useRef<HTMLTextAreaElement | null>(null);
  /** 点面板按钮时输入框会失焦，光标位置先记下来 */
  const formulaCaretRef = useRef<{
    no: string;
    field: 'text' | 'answer';
    start: number;
    end: number;
  } | null>(null);
  /** 总题数输入：手输模式先定题数，直接生成对应数量的小按钮 */
  const [totalCount, setTotalCount] = useState('1');
  const recognizeAbortRef = useRef<AbortController | null>(null);
  const [startAt, setStartAt] = useState('');
  const [dueAt, setDueAt] = useState('');
  /** 是否允许学生重新提交：默认关闭，避免反复覆盖已批改的结果 */
  const [allowResubmit, setAllowResubmit] = useState(false);
  /** 只接收图片作答：勾选后学生只能拍照/上传图片，不能交文档或纯文字 */
  const [allowImageOnly, setAllowImageOnly] = useState(false);
  /** 用户手动改过截止时间后，不再跟随开始时间自动顺延 */
  const dueTouchedRef = useRef(false);
  /** 截止设置弹窗：未到截止时可以延长截止，已截止后可以开放补交 */
  const [deadlineOpen, setDeadlineOpen] = useState(false);
  const [deadlineTarget, setDeadlineTarget] = useState<TeacherAssignment | null>(null);
  /** extend = 还没截止，延长截止时间；late = 已经截止，开放补交 */
  const [deadlineMode, setDeadlineMode] = useState<'extend' | 'late'>('extend');
  const [deadlineDue, setDeadlineDue] = useState('');
  const [deadlineResubmit, setDeadlineResubmit] = useState(false);
  const [deadlineSaving, setDeadlineSaving] = useState(false);
  /** 删除作业的确认弹窗：还在提交时间内的作业也能删，删前确认一次避免误点 */
  const [deleteTarget, setDeleteTarget] = useState<TeacherAssignment | null>(null);
  const [deleteSaving, setDeleteSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await apiGet<AssignmentListResponse<TeacherAssignment>>('/api/assignments');
      setAssignments(data.assignments);
      setActiveId((prev) => prev ?? data.assignments[0]?.id ?? null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : '作业列表读取失败');
    } finally {
      setLoading(false);
    }
  }, []);

  /** 课程清单只来自「已经导入过学生」的课程，供筛选用 */
  const loadCourses = useCallback(async () => {
    try {
      const data = await apiGet<{ courses: CourseOption[] }>('/api/courses');
      setCourses(data.courses);
    } catch {
      setCourses([]);
    }
  }, []);

  useEffect(() => {
    void load();
    void loadCourses();
  }, [load, loadCourses]);

  /** 课程导航 = 名单课程 + 作业里出现但名单没有的课程，避免作业“消失” */
  const courseNav = useMemo(() => {
    const map = new Map<string, CourseOption>();
    for (const course of courses) map.set(course.courseId, course);
    for (const assignment of assignments) {
      const key = (assignment.course_id ?? '').trim();
      if (!map.has(key)) {
        map.set(key, {
          courseId: key,
          courseName: assignment.course_name?.trim() || '未指定课程',
          studentCount: 0,
          classCount: 0,
        });
      }
    }
    return Array.from(map.values()).sort((left, right) => {
      if (!left.courseId) return 1;
      if (!right.courseId) return -1;
      return left.courseName.localeCompare(right.courseName, 'zh');
    });
  }, [courses, assignments]);

  const visibleAssignments = useMemo(() => {
    if (!activeCourse || activeCourse === '__all__') return assignments;
    return assignments.filter((item) => (item.course_id ?? '').trim() === activeCourse);
  }, [assignments, activeCourse]);

  /** 课程加载后默认选中第一门：老师进来就能看到具体课程的作业，而不是跨课程总览 */
  useEffect(() => {
    if (activeCourse) return;
    const first = courseNav[0];
    if (first) setActiveCourse(first.courseId);
  }, [activeCourse, courseNav]);

  useEffect(() => {
    if (visibleAssignments.length === 0) {
      setActiveId(null);
      return;
    }
    setActiveId((prev) =>
      prev && visibleAssignments.some((item) => item.id === prev) ? prev : visibleAssignments[0].id,
    );
  }, [visibleAssignments]);

  const totalSubmitted = useMemo(
    () => assignments.reduce((sum, item) => sum + item.submittedCount, 0),
    [assignments],
  );

  /** 打开弹窗：重置时间窗与表单，课程默认选中当前筛选的课程 */
  const openPublish = () => {
    const now = new Date();
    setStartAt(toLocalInput(now));
    setDueAt(toLocalInput(new Date(now.getTime() + DEFAULT_WINDOW_MS)));
    dueTouchedRef.current = false;
    setQuestionDocs([]);
    setAnswerDocs([]);
    // 一进来就是一条空题：老师可以直接录第一题的题目与答案
    setQuestionDrafts([{ no: '1', text: '', answer: '' }]);
    setTotalCount('1');
    // 识别状态随表单一起清空：关掉弹窗再打开要是一张干净的表
    recognizeAbortRef.current?.abort();
    recognizeAbortRef.current = null;
    setRecognizing(false);
    setRecognizeError('');
    setRecognized(null);
    setActiveQuestionNo('1');
    setDraftEditField(null);
    setAllowResubmit(false);
    setCustomCourse('');
    setError('');
    setPublishOpen(true);
    void loadCourses();
    const preferred =
      activeCourse && courseNav.some((item) => item.courseId === activeCourse)
        ? activeCourse
        : (courseNav[0]?.courseId ?? '');
    setCoursePick(preferred || '__custom__');
  };

  /** 课程解析：只认已导入课程，名单为空时才允许手填 */
  const resolveCourse = (): { courseId: string; courseName: string } => {
    if (coursePick === '__custom__') {
      return { courseId: '', courseName: customCourse.trim() };
    }
    const found = courseNav.find((item) => item.courseId === coursePick);
    return found
      ? { courseId: found.courseId, courseName: found.courseName }
      : { courseId: '', courseName: '' };
  };

  /**
   * 文档识别：上传完立刻调识别接口，把题目按题号切开、答案挂到对应题号后面。
   * 同一时间只跑一次，换了文档就中断上一次，以最后一次上传为准。
   */
  const runRecognize = async (questionIds: string[], answerIds: string[]) => {
    recognizeAbortRef.current?.abort();
    if (questionIds.length === 0 && answerIds.length === 0) {
      recognizeAbortRef.current = null;
      setRecognizing(false);
      setRecognizeError('');
      setRecognized(null);
      return;
    }

    const controller = new AbortController();
    recognizeAbortRef.current = controller;
    setRecognizing(true);
    setRecognizeError('');
    setRecognized(null);
    setError('');
    try {
      const {
        data: { session },
      } = await getSupabase().auth.getSession();
      const response = await fetch('/api/assignments/recognize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
        },
        body: JSON.stringify({ questionFileIds: questionIds, answerFileIds: answerIds }),
        signal: controller.signal,
      });
      const data = (await response.json()) as RecognizeResponse & { error?: string };
      if (!response.ok) throw new Error(data.error ?? '文档识别失败');
      if (recognizeAbortRef.current !== controller) return;
      setRecognized(data);
      /* 识别结果直接填进「题目与答案」录入区，老师可以在里面改；识别不出题时留一条空题 */
      const drafts: QuestionDraft[] = data.questions.map((item) => ({
        no: item.no,
        text: item.text,
        answer: item.answer,
      }));
      setQuestionDrafts(drafts.length > 0 ? drafts : [{ no: '1', text: '', answer: '' }]);
      // 题数与识别结果对齐：文档里几题就显示几个题号按钮
      setTotalCount(String(drafts.length > 0 ? drafts.length : 1));
      // 默认停在第一题：下方只展示这一题，其余题目用小按钮切换
      setActiveQuestionNo(drafts[0]?.no ?? '1');
      setDraftEditField(null);
    } catch (recognizeFailure) {
      if (recognizeFailure instanceof DOMException && recognizeFailure.name === 'AbortError') return;
      if (recognizeAbortRef.current !== controller) return;
      setActiveQuestionNo(null);
      setRecognizeError(
        recognizeFailure instanceof Error ? recognizeFailure.message : '文档识别失败，请重试',
      );
    } finally {
      if (recognizeAbortRef.current === controller) {
        recognizeAbortRef.current = null;
        setRecognizing(false);
      }
    }
  };

  /** 中断识别并清掉这次上传的文档：老师可以马上换一份文档重新识别 */
  const cancelRecognize = () => {
    recognizeAbortRef.current?.abort();
    recognizeAbortRef.current = null;
    setRecognizing(false);
    setRecognizeError('');
    setRecognized(null);
    setActiveQuestionNo(null);
    setQuestionDocs([]);
    setAnswerDocs([]);
    setNotice('已中断识别，可以重新上传文档');
  };

  /** 上传题目 / 答案文档到对象存储，返回 fileId 供发布接口解析正文 */
  const handleUploadDocs = async (kind: 'question' | 'answer', files: FileList | null) => {
    if (!files || files.length === 0) return;
    const current = kind === 'question' ? questionDocs : answerDocs;
    const room = MAX_DOCUMENTS - current.length;
    if (room <= 0) {
      setError(`最多上传 ${MAX_DOCUMENTS} 份文档`);
      return;
    }

    setUploadingDoc(kind);
    setError('');
    try {
      const picked = Array.from(files).slice(0, room);
      const uploaded: LectureDoc[] = [];
      const {
        data: { session },
      } = await getSupabase().auth.getSession();
      for (const file of picked) {
        const form = new FormData();
        form.append('file', file);
        const response = await fetch('/api/upload', {
          method: 'POST',
          headers: session?.access_token
            ? { Authorization: `Bearer ${session.access_token}` }
            : undefined,
          body: form,
        });
        const data = (await response.json()) as {
          fileId?: string;
          fileName?: string;
          error?: string;
        };
        if (!response.ok || !data.fileId) throw new Error(data.error ?? '文档上传失败');
        uploaded.push({ fileId: data.fileId, name: data.fileName || file.name, size: file.size });
      }
      const nextQuestions = kind === 'question' ? [...questionDocs, ...uploaded] : questionDocs;
      const nextAnswers = kind === 'answer' ? [...answerDocs, ...uploaded] : answerDocs;
      setQuestionDocs(nextQuestions);
      setAnswerDocs(nextAnswers);
      // 上传完立刻识别：老师不用等点发布，题目一进来就能看到切好的题号与答案
      void runRecognize(
        nextQuestions.map((doc) => doc.fileId),
        nextAnswers.map((doc) => doc.fileId),
      );
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : '文档上传失败');
    } finally {
      setUploadingDoc(null);
    }
  };

  /** 开始时间变化时，未手动改过截止时间就自动顺延 24 小时 */
  const handleStartChange = (value: string) => {
    setStartAt(value);
    if (dueTouchedRef.current) return;
    const start = new Date(value);
    if (Number.isNaN(start.getTime())) return;
    setDueAt(toLocalInput(new Date(start.getTime() + DEFAULT_WINDOW_MS)));
  };

  /** 当前正在录入的题：题号对不上时退回第一题，避免删题后指向空白 */
  const currentDraft = useMemo(
    () => questionDrafts.find((item) => item.no === activeQuestionNo) ?? questionDrafts[0] ?? null,
    [activeQuestionNo, questionDrafts],
  );

  /** 有没有文档来源：有文档时按识别结果展示，没有才手输，两者互斥 */
  const hasDocSource = questionDocs.length > 0 || answerDocs.length > 0;

  /** 加一题：题号接着最大值往后排，并自动跳过去输入 */
  const addQuestionDraft = () => {
    const nextNo = String(
      questionDrafts.reduce((max, item) => Math.max(max, Number(item.no) || 0), 0) + 1,
    );
    setQuestionDrafts((prev) => [...prev, { no: nextNo, text: '', answer: '' }]);
    setActiveQuestionNo(nextNo);
    setTotalCount(String(questionDrafts.length + 1));
  };

  /** 删一题：把后面的题号往前补，保证题号连续，只能删到剩一题 */
  const removeQuestionDraft = (no: string) => {
    if (questionDrafts.length <= 1) return;
    setTotalCount(String(questionDrafts.length - 1));
    setQuestionDrafts((prev) => {
      if (prev.length <= 1) return prev;
      const next = prev
        .filter((item) => item.no !== no)
        .map((item, index) => ({ ...item, no: String(index + 1) }));
      setActiveQuestionNo((current) => {
        if (current && current !== no) {
          const kept = next.some((item) => item.no === current);
          return kept ? current : (next[0]?.no ?? null);
        }
        return next[0]?.no ?? null;
      });
      return next;
    });
  };

  /**
   * 总题数：老师直接输一个数字就生成对应数量的题号小按钮。
   * 已有题按题号保留内容，多退少补；题数上限 50，下限 1。
   */
  const applyTotalCount = (raw: string) => {
    setTotalCount(raw);
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return;
    const size = Math.min(Math.max(parsed, 1), 50);
    setQuestionDrafts((prev) => {
      if (size === prev.length) return prev;
      if (size < prev.length) {
        return prev.slice(0, size).map((item, index) => ({ ...item, no: String(index + 1) }));
      }
      return [
        ...prev.map((item, index) => ({ ...item, no: String(index + 1) })),
        ...Array.from({ length: size - prev.length }, (_, index) => ({
          no: String(prev.length + index + 1),
          text: '',
          answer: '',
        })),
      ];
    });
    setActiveQuestionNo((current) => {
      const index = Number(current);
      return Number.isFinite(index) && index >= 1 && index <= size ? String(index) : '1';
    });
  };

  /** 改某一题的题目 / 答案：改过的字段打上 edited 标记，发布时以修改后的内容为准 */
  const updateDraft = (no: string, patch: Partial<Pick<QuestionDraft, 'text' | 'answer'>>) => {
    setQuestionDrafts((prev) =>
      prev.map((item) => {
        if (item.no !== no) return item;
        const flags: Partial<QuestionDraft> = {};
        if ('text' in patch) flags.editedText = true;
        if ('answer' in patch) flags.editedAnswer = true;
        return { ...item, ...patch, ...flags };
      }),
    );
  };

  /** 从文档/网页复制公式时保住公式本身，取不到就提示改写 */
  const handleDraftPaste = (
    event: React.ClipboardEvent<HTMLTextAreaElement>,
    no: string,
    field: 'text' | 'answer',
  ) => {
    const payload = readPastedPayload(event.clipboardData);
    if (!payload.text.trim() && payload.formulaAsImage) {
      event.preventDefault();
      setError(
        '剪贴板里只剩样式代码或公式图片，取不到可编辑的文字：可以改用上方「上传题目 / 上传答案」传文档由系统识别公式，或把公式手打成 $...$ 文本',
      );
      return;
    }
    if (!payload.text) return;
    event.preventDefault();
    updateDraft(no, { [field]: payload.text } as Partial<Pick<QuestionDraft, 'text' | 'answer'>>);
  };

  /** 点「插入公式」：记下光标位置，弹出公式编辑器 */
  const openFormula = (no: string, field: 'text' | 'answer') => {
    const area = field === 'text' ? textAreaRef.current : answerAreaRef.current;
    const draft = questionDrafts.find((item) => item.no === no);
    const value = draft ? draft[field] : '';
    const start = area?.selectionStart ?? value.length;
    const end = area?.selectionEnd ?? value.length;
    formulaCaretRef.current = { no, field, start, end };
    setFormulaOpen(true);
  };

  /** 把公式片段插到光标处：光标已经在 $...$ 里就不再重复包一层 */
  const insertFormula = (snippet: string) => {
    const target = formulaCaretRef.current;
    if (!target) return;
    const draft = questionDrafts.find((item) => item.no === target.no);
    if (!draft) return;
    const value = draft[target.field];
    const caretIndex = snippet.indexOf('#');
    const body = caretIndex >= 0 ? snippet.replace('#', '') : snippet;
    const inner = caretIndex >= 0 ? caretIndex : body.length;
    const before = value.slice(0, target.start);
    const after = value.slice(target.end);
    const dollarCount = before.split('$').length - 1;
    const inMath = dollarCount % 2 === 1;
    const inserted = inMath ? body : `$${body}$`;
    const next = `${before}${inserted}${after}`;
    updateDraft(target.no, target.field === 'text' ? { text: next } : { answer: next });
    const pos = before.length + (inMath ? 0 : 1) + inner;
    formulaCaretRef.current = { ...target, start: pos, end: pos };
    window.requestAnimationFrame(() => {
      const area = target.field === 'text' ? textAreaRef.current : answerAreaRef.current;
      if (!area) return;
      area.focus();
      area.setSelectionRange(pos, pos);
    });
  };

  /** 录入的题目/答案拼成发布用的原文：只带有内容的题，题号原样保留 */
  const composedQuestionText = questionDrafts
    .map((item) => ({ no: item.no, text: item.text.trim() }))
    .filter((item) => item.text.length > 0)
    .map((item) => `${item.no}. ${item.text}`)
    .join('\n\n');
  const composedAnswerText = questionDrafts
    .map((item) => ({ no: item.no, answer: item.answer.trim() }))
    .filter((item) => item.answer.length > 0)
    .map((item) => `${item.no}. ${item.answer}`)
    .join('\n\n');

  const handlePublish = async () => {
    if (!title.trim()) {
      setError('请填写作业标题');
      return;
    }
    if (!composedQuestionText && questionDocs.length === 0) {
      setError('请录入题目内容，或上传题目文档，学生需要知道做什么题');
      return;
    }
    if (recognizing) {
      setError('文档还在识别中：等识别完成，或点「中断识别」后重新上传');
      return;
    }
    const course = resolveCourse();
    if (!course.courseName) {
      setError('请选择课程');
      return;
    }
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const created = await apiPost<{
        assignment: { id: string; short_code?: string | null };
        answerGenerated?: boolean;
      }>('/api/assignments', {
        title: title.trim(),
        description: composedQuestionText,
        questionFileIds: questionDocs.map((doc) => doc.fileId),
        /* 录入/识别出来的题目原文原样入库，不再被重新解析改写一遍 */
        questionText: composedQuestionText,
        answerText: composedAnswerText,
        /*
         * 逐题答案已经覆盖每一道有题干的题（含老师改过的）：参考答案只用逐题答案，
         * 不再拼整篇识别原文，避免批改时两版答案混用。
         */
        answerDocText: questionDrafts.every((item) => item.answer.trim() || !item.text.trim())
          ? ''
          : (recognized?.answerText ?? ''),
        answerFileIds: answerDocs.map((doc) => doc.fileId),
        courseId: course.courseId,
        courseName: course.courseName,
        startAt: startAt ? new Date(startAt).toISOString() : '',
        dueAt: dueAt ? new Date(dueAt).toISOString() : '',
        allowResubmit,
        allowImageOnly,
      });
      /* 表单状态马上要被清空，通知内容必须先从快照里取好 */
      const published = {
        id: created.assignment.id,
        shortCode: created.assignment.short_code ?? null,
        title: title.trim(),
        dueAt: dueAt ? new Date(dueAt).toISOString() : '',
        courseId: course.courseId,
        courseName: course.courseName,
      };
      const baseNotice = created.answerGenerated
        ? '已发布：未提供标准答案，已由 AI 按题目生成参考答案用于批改（截止后对学生公开）'
        : '已发布作业';
      setPublishOpen(false);
      setTitle('');
      setQuestionDrafts([{ no: '1', text: '', answer: '' }]);
      setTotalCount('1');
      setQuestionDocs([]);
      setAnswerDocs([]);
      // 识别结果随表单一起清掉，下次发布重新识别
      recognizeAbortRef.current?.abort();
      recognizeAbortRef.current = null;
      setRecognizing(false);
      setRecognizeError('');
      setRecognized(null);
      setActiveQuestionNo('1');
      setDraftEditField(null);
      setStartAt('');
      setDueAt('');
      setAllowResubmit(false);
      setAllowImageOnly(false);
      dueTouchedRef.current = false;
      setNotice(baseNotice);
      setActiveCourse(course.courseId || '');
      await load();
      setActiveId(created.assignment.id);
      /*
       * 学习通站内信：正文带这份作业的作答入口短链，学生点一下直接进作答页。
       * 后台发送，不挡老师继续操作；发不出去只提示，不回滚已发布的作业。
       */
      void notifyClassOfNewAssignment({
        courseId: published.courseId,
        courseName: published.courseName,
        assignmentId: published.id,
        shortCode: published.shortCode,
        title: published.title,
        dueAt: published.dueAt,
      }).then((notified) => {
        setNotice(
          notified.ok
            ? `${baseNotice}；已给名单内 ${notified.sent} 名未结课学生发出学习通站内信${
                notified.message ? `（${notified.message}）` : '（正文带作答入口）'
              }`
            : `${baseNotice}；学习通站内信未发出：${notified.message ?? '未知原因'}`,
        );
      });
    } catch (publishError) {
      setError(publishError instanceof Error ? publishError.message : '发布失败');
    } finally {
      setSaving(false);
    }
  };

  /**
   * 删除作业：不限截止状态，还在提交时间内的作业也能删。
   * 删除会一并带走这份作业已收到的提交记录，所以先让老师在弹窗里确认一次。
   */
  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleteSaving(true);
    setError('');
    try {
      await apiDelete(`/api/assignments/${deleteTarget.id}`);
      setAssignments((prev) => prev.filter((item) => item.id !== deleteTarget.id));
      setActiveId((prev) => (prev === deleteTarget.id ? null : prev));
      setNotice(`《${deleteTarget.title}》已删除，学生端不再显示这份作业`);
      setDeleteTarget(null);
      await load();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : '删除作业失败');
    } finally {
      setDeleteSaving(false);
    }
  };

  /**
   * 打开截止设置：按这份作业当前是否已截止决定操作类型。
   * 未截止 → 「延长截止时间」；已截止 → 「开放补交」（截止后仍收提交，并标记补交）。
   * 两种模式的默认时间都是「现在 + 1 天」，点开就能直接保存一个合理的窗口。
   */
  const openDeadline = (assignment: TeacherAssignment) => {
    const state = dueState(assignment.due_at);
    setDeadlineTarget(assignment);
    setDeadlineMode(state === 'closed' ? 'late' : 'extend');
    setDeadlineDue(toLocalInput(new Date(Date.now() + DEFAULT_WINDOW_MS)));
    // 只沿用作业自己的设置：延长截止、开放补交都只放宽时间，不默认放开重复提交
    setDeadlineResubmit(assignment.allow_resubmit === true);
    setError('');
    setNotice('');
    setDeadlineOpen(true);
  };

  /** 快捷按钮：一律从「现在」往后推 N 天，避免重复点击把时间越叠越远；不动重复提交开关 */
  const shiftDeadline = (days: number) => {
    setDeadlineDue(toLocalInput(new Date(Date.now() + days * 24 * 60 * 60 * 1000)));
  };

  const handleSaveDeadline = async () => {
    if (!deadlineTarget) return;
    setDeadlineSaving(true);
    setError('');
    try {
      const dueIso = deadlineDue ? new Date(deadlineDue).toISOString() : null;
      await apiPatch(`/api/assignments/${deadlineTarget.id}`, {
        dueAt: dueIso,
        allowResubmit: deadlineResubmit,
        /**
         * 延长截止与开放补交是两件事：
         * - 延长截止 = 把截止时间推到将来，等同于正常提交，不标补交，所以同时关闭补交；
         * - 开放补交 = 截止时间保持已过期，只放行提交并把它们标记为补交。
         */
        allowLate: deadlineMode === 'late',
      });
      setNotice(
        deadlineMode === 'late'
          ? '已开放补交：截止后学生仍可提交，补交会单独标记出来'
          : dueIso
            ? `已延长截止时间${deadlineResubmit ? '，并允许已交学生重新提交' : ''}`
            : '已取消截止时间，学生随时可以提交',
      );
      setDeadlineOpen(false);
      await load();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : '保存截止设置失败');
    } finally {
      setDeadlineSaving(false);
    }
  };

  /** 关闭补交：截止后不再收新的提交，已收的补交记录保留 */
  const handleCloseLate = async () => {
    if (!deadlineTarget) return;
    setDeadlineSaving(true);
    setError('');
    try {
      await apiPatch(`/api/assignments/${deadlineTarget.id}`, { allowLate: false });
      setNotice('已关闭补交，截止后不再接收提交');
      setDeadlineOpen(false);
      await load();
    } catch (closeError) {
      setError(closeError instanceof Error ? closeError.message : '关闭补交失败');
    } finally {
      setDeadlineSaving(false);
    }
  };

  /** 弹窗里展示这份作业的当前状态，避免教师改完不确定原来是什么样 */
  const deadlineStatusText = (() => {
    if (!deadlineTarget) return '';
    const state = dueState(deadlineTarget.due_at);
    const late = deadlineTarget.allow_late === true;
    if (state === 'closed') {
      return late
        ? `已截止（${formatDate(deadlineTarget.due_at)}）· 补交已开放`
        : `已截止（${formatDate(deadlineTarget.due_at)}）`;
    }
    if (state === 'open') return `进行中，${formatDate(deadlineTarget.due_at)} 截止`;
    return '未设置截止，学生随时可以提交';
  })();

  const stats = [
    { label: '课程', value: courseNav.length, unit: '门' },
    { label: '作业', value: assignments.length, unit: '份' },
    { label: '收到提交', value: totalSubmitted, unit: '份' },
  ];

  return (
    <div className="workbench-panel flex flex-col gap-4">
      {/* 工作台头部 */}
      <section className="card-paper overflow-hidden">
        <div className="flex flex-wrap items-end justify-between gap-4 px-5 py-4 max-sm:gap-2 max-sm:px-4 max-sm:py-2.5">
          <div className="min-w-0">
            <p className="font-mono text-[10px] uppercase tracking-[0.2em] text-muted-foreground max-sm:hidden">
              teaching console
            </p>
            <h1 className="mt-1 flex flex-wrap items-baseline gap-1.5 text-[22px] leading-tight font-semibold tracking-tight text-foreground max-sm:mt-0 max-sm:text-[17px]">
              <span className="min-w-0 truncate">{userName} 老师的批改台</span>
              {/* 姓名与角色合并到标题里：顶栏不再单独挂身份标签 */}
              <span className="shrink-0 font-mono text-[11px] font-normal tracking-normal text-primary">
                · 教师
              </span>
            </h1>
            <p className="mt-1 text-[11px] leading-5 text-muted-foreground">
              选课程 → 发布作业 → 学生拍照提交 → 逐题演算批注，班级学情自动汇总
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <dl className="flex items-stretch overflow-hidden rounded-xl border border-border/70 bg-background/60">
              {stats.map((item, index) => (
                <div
                  key={item.label}
                  className={`${
                    ['tone-teal', 'tone-amber', 'tone-rose'][index % 3]
                  } ${index > 0 ? 'border-l border-border/70' : ''} flex flex-col justify-center px-3 py-1.5`}
                >
                  <dt className="text-[10px] leading-4 text-muted-foreground">{item.label}</dt>
                  <dd className="tone-text font-mono text-base leading-5 font-semibold">
                    {item.value}
                    <span className="ml-0.5 text-[10px] font-normal text-muted-foreground">
                      {item.unit}
                    </span>
                  </dd>
                </div>
              ))}
            </dl>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="rounded-full"
                onClick={() => setStudentsOpen(true)}
              >
                <Users className="size-4" strokeWidth={1.8} />
                学生管理
              </Button>
              <Button
                type="button"
                size="sm"
                className="rounded-full shadow-[0_10px_22px_-14px_oklch(0.47_0.125_258/0.55)]"
                onClick={openPublish}
              >
                <FilePlus2 className="size-4" strokeWidth={1.8} />
                发布作业
              </Button>
              {/* 学生视角预览已移除，只保留退出 */}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="rounded-full"
                onClick={onLogout}
              >
                <LogOut className="size-4" strokeWidth={1.8} />
                退出
              </Button>
            </div>
          </div>
        </div>
      </section>

      {/* 发布弹窗打开时，错误与提示在弹窗内展示，页面级不再重复 */}
      {error && !publishOpen && (
        <p className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-xs leading-6 text-destructive">
          <AlertCircle className="mt-1 size-3.5 shrink-0" strokeWidth={1.75} />
          {error}
        </p>
      )}

      {notice && !error && !publishOpen && (
        <p className="flex items-start gap-2 rounded-xl border border-correct/30 bg-correct/5 px-3.5 py-2.5 text-xs leading-6 text-correct">
          <CheckCircle2 className="mt-1 size-3.5 shrink-0" strokeWidth={1.75} />
          {notice}
        </p>
      )}

      {/* 工作区：左栏「课程筛选 + 作业列表」与右栏「学情」各自独立滚动，互不带动 */}
      <div className="workbench-grid grid min-h-0 gap-4 lg:grid-cols-[340px_minmax(0,1fr)]">
        {/* 作业列（含课程筛选） */}
        <div className="flex min-h-0 min-w-0 flex-col gap-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-0.5 flex items-center gap-1 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
              <Layers className="size-3" strokeWidth={1.9} />
              课程
            </span>
            {courseNav.map((course, courseIndex) => {
              const count = assignments.filter(
                (item) => (item.course_id ?? '').trim() === course.courseId,
              ).length;
              return (
                <CourseChip
                  key={course.courseId || '__none__'}
                  label={course.courseName}
                  meta={`${count}`}
                  tone={courseTone(courseIndex)}
                  active={activeCourse === course.courseId}
                  onClick={() => setActiveCourse(course.courseId)}
                />
              );
            })}
          </div>
          <div className="flex items-center justify-between px-0.5">
            <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
              作业 · {visibleAssignments.length} 份
            </p>
          </div>

          {/* 作业列表独立滚动：课程胶囊与计数固定，只有卡片区滚动；手机上列表限高自己滚，不带动整页 */}
          <div className="workbench-list -mr-1 flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto overscroll-contain pr-1">
          {loading ? (
            <p className="card-paper flex items-center gap-2 p-4 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" /> 正在读取作业…
            </p>
          ) : visibleAssignments.length === 0 ? (
            <div className="card-paper p-6 text-center">
              <span className="icon-chip mx-auto bg-muted text-muted-foreground">
                <FilePlus2 className="size-4" strokeWidth={1.8} />
              </span>
              <p className="mt-3 text-sm font-medium text-foreground">
                {assignments.length === 0 ? '还没有发布过作业' : '这门课程还没有作业'}
              </p>
              <p className="mt-1 text-[11px] leading-5 text-muted-foreground">
                {assignments.length === 0
                  ? '发布第一份作业，学生就能在手机端拍照提交'
                  : '切换其它课程，或为这门课发布一份新作业'}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="mt-3 rounded-full"
                onClick={openPublish}
              >
                <FilePlus2 className="size-3.5" strokeWidth={1.8} />
                发布作业
              </Button>
            </div>
          ) : (
            visibleAssignments.map((assignment) => {
              const active = assignment.id === activeId;
              const assignmentCourseIndex = courseNav.findIndex(
                (course) => course.courseId === (assignment.course_id ?? '').trim(),
              );
              const assignmentTone = courseTone(assignmentCourseIndex);
              const ratio =
                assignment.studentCount > 0
                  ? Math.min(
                      100,
                      Math.round((assignment.submittedCount / assignment.studentCount) * 100),
                    )
                  : 0;
              const noRoster = assignment.studentCount === 0;
              const due = dueState(assignment.due_at);
              return (
                <article
                  key={assignment.id}
                  className={`card-soft group flex shrink-0 flex-col overflow-hidden ${assignmentTone} tone-bar ${
                    active
                      ? 'border-[var(--tone-line)] bg-[var(--tone-soft)] shadow-[0_12px_26px_-22px_var(--tone)]'
                      : 'hover:-translate-y-0.5 hover:border-[var(--tone-line)] hover:shadow-[0_12px_26px_-22px_var(--tone)]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setActiveId(assignment.id)}
                    className="w-full px-3.5 pt-3 pb-2.5 text-left"
                  >
                    <p className="truncate text-[13px] leading-5 font-semibold text-foreground">
                      {assignment.title}
                    </p>
                    {(assignment.pendingReviewCount ?? 0) > 0 && (
                      <p className="mt-1 inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] leading-4 font-medium text-amber-700 dark:text-amber-400">
                        <AlertCircle className="size-2.5 shrink-0" strokeWidth={2.2} />
                        {assignment.pendingReviewCount} 份照片没识别出，等你确认
                      </p>
                    )}
                    <p className="tone-text mt-0.5 flex items-center gap-1 text-[10px]">
                      <BookOpen className="size-2.5 shrink-0" strokeWidth={2} />
                      <span className="truncate">{assignment.course_name || '未指定课程'}</span>
                      {assignment.image_only ? (
                        <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-0.5 text-[9.5px] leading-3 font-medium text-primary">
                          只收图片
                        </span>
                      ) : null}
                    </p>
                    <p
                      className={`mt-1.5 flex items-center gap-1 font-mono text-[10px] ${
                        due === 'closed' ? 'text-destructive' : 'text-muted-foreground'
                      }`}
                    >
                      <CalendarClock className="size-3" strokeWidth={1.8} />
                      {due === 'closed'
                        ? `已截止 ${formatDate(assignment.due_at)}`
                        : due === 'none'
                          ? '不设截止，随时可交'
                          : `截止 ${formatDate(assignment.due_at)}`}
                    </p>
                    <div className="mt-2">
                      <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground">
                        <span>
                          已交 {assignment.submittedCount}
                          {noRoster ? '' : `/${assignment.studentCount}`}
                        </span>
                        <span>
                          均分率 {assignment.avgRate === null ? '—' : `${assignment.avgRate}%`}
                        </span>
                      </div>
                      <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className={`h-full rounded-full transition-[width] duration-300 ${
                            noRoster ? 'bg-muted-foreground/30' : 'bg-[var(--tone)]'
                          }`}
                          style={{ width: `${noRoster ? 100 : ratio}%` }}
                        />
                      </div>
                    </div>
                  </button>
                  <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-t border-border/60 px-3 py-2">
                    <span className="truncate font-mono text-[10px] text-muted-foreground">
                      {noRoster ? '该课程尚未导入学生' : `${assignment.studentCount} 人应交`}
                    </span>
                    <span className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => openDeadline(assignment)}
                        className={`flex items-center gap-1 rounded-full border bg-background/70 px-2 py-1 text-[11px] leading-none font-medium transition-colors hover:bg-muted ${
                          due === 'closed'
                            ? 'border-destructive/40 text-destructive hover:border-destructive/60'
                            : 'border-border/80 text-foreground/80 hover:border-border hover:text-foreground'
                        }`}
                      >
                        <CalendarClock className="size-3" strokeWidth={2} />
                        {due === 'closed'
                          ? assignment.allow_late
                            ? '补交中'
                            : '开放补交'
                          : due === 'open'
                            ? '延长截止'
                            : '设置截止'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeleteTarget(assignment)}
                        className="flex shrink-0 items-center gap-1 rounded-full border border-destructive/40 bg-background/70 px-2 py-1 text-[11px] leading-none font-medium text-destructive transition-colors hover:bg-destructive/10"
                      >
                        <Trash2 className="size-3" strokeWidth={2} />
                        删除
                      </button>
                    </span>
                  </div>
                </article>
              );
            })
          )}
          </div>
        </div>

        {/* 学情区 */}
        <div className="workbench-detail min-h-0 min-w-0 overflow-y-auto pr-1">
          {activeId ? (
            <AssignmentAnalysis assignmentId={activeId} onStudentCountChange={() => void load()} />
          ) : (
            <section className="card-paper flex min-h-64 flex-col items-center justify-center gap-2 p-8 text-center">
              <span className="icon-chip bg-muted text-muted-foreground">
                <BarChart3 className="size-4" strokeWidth={1.8} />
              </span>
              <p className="mt-1 text-sm font-medium text-foreground">选择左侧的一份作业</p>
              <p className="max-w-64 text-[11px] leading-5 text-muted-foreground">
                这里会显示班级整体分析：提交情况、得分分布、逐题得分率与共性错因
              </p>
            </section>
          )}
        </div>
      </div>

      <Dialog open={publishOpen} onOpenChange={setPublishOpen}>
        {/* 三段式：头部与底部固定在弹窗内，只有中间表单区滚动，避免底部按钮栏盖住最后的「参考答案」 */}
        <DialogContent className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 max-sm:h-dvh max-sm:max-h-dvh max-sm:w-screen max-sm:max-w-none max-sm:rounded-none sm:max-w-3xl">
          <DialogHeader className="shrink-0 space-y-0.5 border-b border-border/70 px-5 pt-3.5 pb-2.5">
            <DialogTitle className="text-base">发布新作业</DialogTitle>
            <DialogDescription className="text-[10.5px] leading-4">
              发布后学生端立即可见，提交后自动逐题批改。
            </DialogDescription>
          </DialogHeader>

          <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-5 py-3">
            {/* 基本信息：两列并排压高度，桌面端四行内收完全部设置 */}
            <section className="space-y-2">
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="text-[11px] text-muted-foreground">
                    课程 <span className="text-destructive">*</span>
                  </span>
                  <select
                    value={coursePick}
                    onChange={(event) => setCoursePick(event.target.value)}
                    className="h-8 w-full rounded-lg border border-input bg-background px-2.5 text-[13px] text-foreground"
                  >
                    {courseNav.length === 0 && <option value="__custom__">手动填写课程名…</option>}
                    {courseNav.map((course) => (
                      <option key={course.courseId || '__none__'} value={course.courseId}>
                        {course.courseName}（{course.studentCount} 人）
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px] text-muted-foreground">作业标题</span>
                  <Input
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                    placeholder="如：第三章 微分中值定理 习题 3.1"
                    maxLength={80}
                    className="h-8 text-[13px]"
                  />
                </label>
              </div>

              {courseNav.length === 0 && (
                <span className="block text-[10.5px] leading-4 text-muted-foreground">
                  还没有导入课程的学生。先把班级名单导入进来，课程会自动出现在这里。
                </span>
              )}

              {coursePick === '__custom__' && (
                <label className="block space-y-1">
                  <span className="text-[11px] text-muted-foreground">课程名称</span>
                  <Input
                    value={customCourse}
                    onChange={(event) => setCustomCourse(event.target.value)}
                    placeholder="如：高等数学（上）"
                    maxLength={80}
                    className="h-8 text-[13px]"
                  />
                </label>
              )}

              {/* 时间与提交开关同一行：开始 / 截止 / 允许重新提交 / 只接收图片 */}
              <div className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                <label className="block space-y-1">
                  <span className="flex items-baseline justify-between gap-2">
                    <span className="text-[11px] text-muted-foreground">开始时间</span>
                    <span className="text-[10px] text-muted-foreground/80">改后自动顺延截止</span>
                  </span>
                  <Input
                    type="datetime-local"
                    value={startAt}
                    onChange={(event) => handleStartChange(event.target.value)}
                    className="h-8 text-[13px]"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px] text-muted-foreground">截止时间</span>
                  <Input
                    type="datetime-local"
                    value={dueAt}
                    onChange={(event) => {
                      dueTouchedRef.current = true;
                      setDueAt(event.target.value);
                    }}
                    className="h-8 text-[13px]"
                  />
                </label>
                <div className="flex shrink-0 items-center gap-1.5 pb-0.5 max-sm:flex-wrap">
                  <label
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-muted/50 px-1.5 py-1"
                    title="默认关闭：每份只交一次；开启后截止前可反复改交"
                  >
                    <Switch
                      checked={allowResubmit}
                      onCheckedChange={setAllowResubmit}
                      aria-label="允许重新提交"
                      className="shrink-0 scale-75"
                    />
                    <span className="text-[11px] leading-4 whitespace-nowrap text-foreground">
                      允许重新提交
                    </span>
                  </label>
                  <label
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-muted/50 px-1.5 py-1"
                    title="勾选后学生只能拍照 / 上传图片，不能交 PDF、Word 或纯文字"
                  >
                    <Switch
                      checked={allowImageOnly}
                      onCheckedChange={setAllowImageOnly}
                      aria-label="只接收图片作答"
                      className="shrink-0 scale-75"
                    />
                    <span className="text-[11px] leading-4 whitespace-nowrap text-foreground">
                      只接收图片作答
                    </span>
                  </label>
                </div>
              </div>

              {/* 上传题目 / 上传答案：上传完立刻识别，结果填进下面的题号区 */}
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <DocPicker
                  kind="question"
                  docs={questionDocs}
                  uploading={uploadingDoc === 'question'}
                  disabled={saving}
                  onUpload={(files) => void handleUploadDocs('question', files)}
                  onRemove={(fileId) => {
                    const next = questionDocs.filter((doc) => doc.fileId !== fileId);
                    setQuestionDocs(next);
                    // 删掉文档等于换了题目：马上按剩下的文档重新识别
                    void runRecognize(
                      next.map((doc) => doc.fileId),
                      answerDocs.map((doc) => doc.fileId),
                    );
                  }}
                />
                <DocPicker
                  kind="answer"
                  docs={answerDocs}
                  uploading={uploadingDoc === 'answer'}
                  disabled={saving}
                  onUpload={(files) => void handleUploadDocs('answer', files)}
                  onRemove={(fileId) => {
                    const next = answerDocs.filter((doc) => doc.fileId !== fileId);
                    setAnswerDocs(next);
                    // 换了答案文档：按新文档重新识别，答案会重新挂到对应题号上
                    void runRecognize(
                      questionDocs.map((doc) => doc.fileId),
                      next.map((doc) => doc.fileId),
                    );
                  }}
                />
                <span className="ml-auto text-[10.5px] leading-4 text-muted-foreground">
                  {questionDocs.length > 0 && answerDocs.length > 0
                    ? '题目与答案都已上传：识别结果在下方按题号展示，可逐块修改'
                    : questionDocs.length > 0
                      ? '题目取自文档；答案可手输，也可以再上传答案文档'
                      : answerDocs.length > 0
                        ? '答案取自文档；题目请在下方手输'
                        : '题目与答案都可以单独上传，也可以只上传其中一个'}
                </span>
              </div>

              {/* 识别进度：识别中可以中断，换一份文档马上重新识别 */}
              {(uploadingDoc !== null || recognizing) && (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-primary/25 bg-primary/5 px-2.5 py-1.5">
                  <p className="flex items-center gap-2 text-[11.5px] leading-5 text-foreground">
                    <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
                    {uploadingDoc === 'question'
                      ? '正在上传题目文档…'
                      : uploadingDoc === 'answer'
                        ? '正在上传答案文档…'
                        : '正在识别文档：按题号切题、匹配答案，稍等'}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 shrink-0 rounded-full px-2.5 text-[11px]"
                    onClick={cancelRecognize}
                  >
                    中断识别
                  </Button>
                </div>
              )}

              {recognizeError && (
                <p className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-[11.5px] leading-5 text-destructive">
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.75} />
                  {recognizeError}
                </p>
              )}
            </section>

            {/* 题目与答案：上传文档与手输二选一，题号小按钮点哪题看哪题 */}
            <section className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[12.5px] font-semibold text-foreground">题目与答案</p>
                <div className="flex items-center gap-1.5">
                  {hasDocSource ? (
                    <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[10px] leading-4 text-muted-foreground">
                      共 {questionDrafts.length} 题 · 识别自文档
                    </span>
                  ) : (
                    <>
                      <label className="inline-flex items-center gap-1.5">
                        <span className="text-[11px] text-muted-foreground">总题数</span>
                        <Input
                          type="number"
                          min={1}
                          max={50}
                          value={totalCount}
                          onChange={(event) => applyTotalCount(event.target.value)}
                          disabled={saving}
                          aria-label="总题数"
                          className="h-7 w-14 rounded-lg px-1.5 text-center font-mono text-[12px]"
                        />
                      </label>
                      <button
                        type="button"
                        onClick={addQuestionDraft}
                        disabled={saving || questionDrafts.length >= 50}
                        className="inline-flex items-center gap-1 rounded-full border border-dashed border-primary/40 px-2 py-0.5 text-[11px] text-primary transition-colors hover:bg-primary/5 disabled:opacity-50"
                      >
                        <Plus className="size-3" strokeWidth={2} />
                        添加一题
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* 题号小按钮：几题就几个，点哪个只显示那一题 */}
              <div className="flex gap-1.5 overflow-x-auto pb-1">
                {questionDrafts.map((draft) => {
                  const active = draft.no === activeQuestionNo;
                  return (
                    <button
                      key={draft.no}
                      type="button"
                      onClick={() => {
                        setActiveQuestionNo(draft.no);
                        setDraftEditField(null);
                      }}
                      aria-pressed={active}
                      className={
                        active
                          ? 'shrink-0 rounded-full border border-primary bg-primary px-2.5 py-1 font-mono text-[11px] leading-4 text-primary-foreground transition-colors'
                          : 'shrink-0 rounded-full border border-border bg-card px-2.5 py-1 font-mono text-[11px] leading-4 text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground'
                      }
                    >
                      第 {draft.no} 题
                    </button>
                  );
                })}
              </div>

              {currentDraft ? (
                /* 题目、答案各自判断来源：文档来的就渲染+可修改，没文档就直接给输入框 */
                <div className="space-y-2 rounded-xl border border-border/70 bg-card px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] font-semibold text-primary">
                      第 {currentDraft.no} 题
                    </span>
                    <div className="flex items-center gap-2">
                      <span className="max-sm:hidden text-[10.5px] text-muted-foreground">
                        {questionDocs.length > 0 && answerDocs.length > 0
                          ? '题目与答案取自上传文档，可逐块修改'
                          : questionDocs.length > 0
                            ? '题目取自上传文档，答案可手输'
                            : answerDocs.length > 0
                              ? '答案取自上传文档，题目请手输'
                              : '手输题目与答案'}
                      </span>
                      <button
                        type="button"
                        onClick={() => removeQuestionDraft(currentDraft.no)}
                        disabled={saving || questionDrafts.length <= 1}
                        className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-destructive disabled:opacity-40"
                      >
                        <Trash2 className="size-3" strokeWidth={1.8} />
                        删除本题
                      </button>
                    </div>
                  </div>

                  {/* 题目：没有题目文档 / 这一题没识别出题干时，直接是输入框 */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                        题目
                        {currentDraft.editedText && (
                          <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] leading-none text-primary">
                            已修改
                          </span>
                        )}
                      </span>
                      <div className="flex items-center gap-2">
                        {draftEditField === 'text' ||
                        questionDocs.length === 0 ||
                        !currentDraft.text.trim() ? (
                          <button
                            type="button"
                            onClick={() => openFormula(currentDraft.no, 'text')}
                            disabled={saving}
                            className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-primary disabled:opacity-50"
                          >
                            <Sigma className="size-3" strokeWidth={1.9} />
                            插入公式
                          </button>
                        ) : null}
                        {questionDocs.length > 0 && currentDraft.text.trim() ? (
                          <button
                            type="button"
                            onClick={() =>
                              setDraftEditField(draftEditField === 'text' ? null : 'text')
                            }
                            disabled={saving}
                            className="inline-flex shrink-0 items-center gap-1 text-[11px] text-primary transition-colors hover:underline disabled:opacity-50"
                          >
                            <Pencil className="size-3" strokeWidth={1.9} />
                            {draftEditField === 'text' ? '完成修改' : '修改'}
                          </button>
                        ) : (
                          <span className="max-sm:hidden font-mono text-[10px] text-muted-foreground">
                            公式写成 $f&apos;(x)=0$
                          </span>
                        )}
                      </div>
                    </div>
                    {draftEditField === 'text' ||
                    questionDocs.length === 0 ||
                    !currentDraft.text.trim() ? (
                      <>
                        <Textarea
                          ref={textAreaRef}
                          value={currentDraft.text}
                          onChange={(event) =>
                            updateDraft(currentDraft.no, { text: event.target.value })
                          }
                          onPaste={(event) => handleDraftPaste(event, currentDraft.no, 'text')}
                          placeholder="这一题的题干，公式写成 $f'(x)=0$"
                          rows={7}
                          maxLength={4000}
                          disabled={saving}
                          className="max-h-64 min-h-40 overflow-y-auto font-mono text-[13px] leading-6"
                        />
                        {currentDraft.text.includes('$') ? (
                          <div className="mt-1.5 max-h-24 overflow-y-auto rounded-lg border border-dashed border-border/70 bg-muted/20 px-2.5 py-1.5 text-[12.5px] leading-6">
                            <span className="mr-1.5 font-mono text-[10px] text-muted-foreground">
                              预览
                            </span>
                            <MathText text={currentDraft.text} />
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <div className="max-h-56 min-h-24 overflow-y-auto rounded-lg bg-muted/40 px-2.5 py-2 text-[13px] leading-6 text-foreground">
                        <MathText text={currentDraft.text} />
                      </div>
                    )}
                  </div>

                  {/* 答案：没有答案文档 / 这一题没识别出答案时，直接是输入框 */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                        参考答案（学生不可见）
                        {currentDraft.editedAnswer && (
                          <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] leading-none text-primary">
                            已修改
                          </span>
                        )}
                      </span>
                      <div className="flex items-center gap-2">
                        {draftEditField === 'answer' ||
                        answerDocs.length === 0 ||
                        !currentDraft.answer.trim() ? (
                          <button
                            type="button"
                            onClick={() => openFormula(currentDraft.no, 'answer')}
                            disabled={saving}
                            className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-primary disabled:opacity-50"
                          >
                            <Sigma className="size-3" strokeWidth={1.9} />
                            插入公式
                          </button>
                        ) : null}
                        {answerDocs.length > 0 && currentDraft.answer.trim() ? (
                          <button
                            type="button"
                            onClick={() =>
                              setDraftEditField(draftEditField === 'answer' ? null : 'answer')
                            }
                            disabled={saving}
                            className="inline-flex shrink-0 items-center gap-1 text-[11px] text-primary transition-colors hover:underline disabled:opacity-50"
                          >
                            <Pencil className="size-3" strokeWidth={1.9} />
                            {draftEditField === 'answer' ? '完成修改' : '修改'}
                          </button>
                        ) : (
                          <span className="max-sm:hidden text-[10px] text-muted-foreground">
                            留空则由 AI 按题目生成
                          </span>
                        )}
                      </div>
                    </div>
                    {draftEditField === 'answer' ||
                    answerDocs.length === 0 ||
                    !currentDraft.answer.trim() ? (
                      <>
                        <Textarea
                          ref={answerAreaRef}
                          value={currentDraft.answer}
                          onChange={(event) =>
                            updateDraft(currentDraft.no, { answer: event.target.value })
                          }
                          onPaste={(event) => handleDraftPaste(event, currentDraft.no, 'answer')}
                          placeholder="这一题的答案或评分要点，逐步骤写清"
                          rows={6}
                          maxLength={4000}
                          disabled={saving}
                          className="max-h-56 min-h-32 overflow-y-auto font-mono text-[13px] leading-6"
                        />
                        {currentDraft.answer.includes('$') ? (
                          <div className="mt-1.5 max-h-24 overflow-y-auto rounded-lg border border-dashed border-border/70 bg-muted/20 px-2.5 py-1.5 text-[12.5px] leading-6">
                            <span className="mr-1.5 font-mono text-[10px] text-muted-foreground">
                              预览
                            </span>
                            <MathText text={currentDraft.answer} />
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <div className="max-h-48 min-h-16 overflow-y-auto rounded-lg bg-muted/40 px-2.5 py-2 text-[13px] leading-6 text-foreground">
                        <MathText text={currentDraft.answer} />
                      </div>
                    )}
                  </div>
                </div>
              ) : null}
            </section>

            {/* 校验与发布结果贴在最下面：滚动到底就能看到，不需要回头找 */}
            {error ? (
              <p className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-3 py-2 text-[11.5px] leading-5 text-destructive">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.75} />
                {error}
              </p>
            ) : null}
          </div>

          <DialogFooter className="shrink-0 border-t border-border/70 bg-card/95 px-5 py-2.5">
            <Button type="button" variant="outline" onClick={() => setPublishOpen(false)}>
              取消
            </Button>
            <Button
              type="button"
              disabled={saving || recognizing}
              onClick={() => void handlePublish()}
            >
              {saving ? <Loader2 className="size-4 animate-spin" /> : null}
              {saving ? '发布中…' : '发布作业'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 公式编辑器：仿学习通的弹窗，拼好公式再确定写回光标处 */}
      <FormulaEditor
        open={formulaOpen}
        onOpenChange={setFormulaOpen}
        onConfirm={insertFormula}
      />

      {/* 截止设置：还没截止时延长截止时间，已经截止后开放补交（补交会单独标记） */}
      <Dialog open={deadlineOpen} onOpenChange={setDeadlineOpen}>
        <DialogContent className="max-sm:max-h-[85dvh] max-sm:overflow-y-auto sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{deadlineMode === 'late' ? '开放补交' : '延长截止时间'}</DialogTitle>
            <DialogDescription className="text-xs leading-6">
              {deadlineTarget?.title ?? ''}
              {deadlineTarget?.course_name ? ` · ${deadlineTarget.course_name}` : ''}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            <div className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2">
              <p className="font-mono text-[10px] uppercase tracking-wide text-muted-foreground">
                当前状态
              </p>
              <p className="mt-0.5 text-[13px] font-medium text-foreground">
                {deadlineStatusText}
              </p>
            </div>

            <p className="text-[11px] leading-5 text-muted-foreground">
              {deadlineMode === 'late'
                ? '这份作业已经截止。开放补交后学生仍可提交，这类提交会打上「补交」标签，方便你在学情里直接挑出来。'
                : '这份作业还在提交期内。延长后学生可以提交到新的截止时间，已交的学生按下面开关决定能否重交。'}
            </p>

            <label className="block space-y-1.5">
              <span className="text-[11px] text-muted-foreground">
                {deadlineMode === 'late' ? '补交开放到' : '新的截止时间'}
              </span>
              <Input
                type="datetime-local"
                value={deadlineDue}
                onChange={(event) => setDeadlineDue(event.target.value)}
                className="h-9"
              />
            </label>

            <div className="flex flex-wrap gap-1.5">
              {[1, 3, 7].map((days) => (
                <button
                  key={days}
                  type="button"
                  onClick={() => shiftDeadline(days)}
                  className="rounded-full border border-border px-2.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  {deadlineMode === 'late' ? `开放 ${days} 天` : `延长 ${days} 天`}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setDeadlineDue('')}
                className="rounded-full border border-border px-2.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                不设截止
              </button>
            </div>

            <label className="flex items-start justify-between gap-3 rounded-lg border border-border/70 bg-card px-3 py-2.5">
              <span className="min-w-0">
                <span className="block text-[13px] font-medium text-foreground">
                  允许重新提交
                </span>
                <span className="mt-0.5 block text-[11px] leading-5 text-muted-foreground">
                  默认关闭：每份作业只能提交一次，延长截止和补交也一样。开启后才允许多次提交，覆盖上一次结果。
                </span>
              </span>
              <Switch
                checked={deadlineResubmit}
                onCheckedChange={setDeadlineResubmit}
                aria-label="允许重新提交"
                className="mt-0.5 shrink-0"
              />
            </label>

            <p className="text-[11px] leading-5 text-muted-foreground">
              截止时间改到未来后，参考答案会重新隐藏，等新的截止时间过去再公开；快捷按钮一律从现在往后推，不会叠加。
            </p>
          </div>

          <DialogFooter>
            {deadlineMode === 'late' && deadlineTarget?.allow_late ? (
              <Button
                type="button"
                variant="ghost"
                className="mr-auto text-muted-foreground"
                disabled={deadlineSaving}
                onClick={() => void handleCloseLate()}
              >
                关闭补交
              </Button>
            ) : null}
            <Button type="button" variant="outline" onClick={() => setDeadlineOpen(false)}>
              取消
            </Button>
            <Button type="button" disabled={deadlineSaving} onClick={() => void handleSaveDeadline()}>
              {deadlineSaving ? <Loader2 className="size-4 animate-spin" /> : null}
              {deadlineMode === 'late' ? '开放补交' : '保存'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除确认：不限截止状态，还在提交时间内的作业也能删；删前确认一次 */}
      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <DialogContent className="max-sm:max-h-[85dvh] max-sm:overflow-y-auto sm:max-w-md">
          <DialogHeader>
            <DialogTitle>删除《{deleteTarget?.title ?? ''}》？</DialogTitle>
            <DialogDescription className="text-xs leading-6">
              删除后这份作业会从教师端和学生端一起消失，已收到的{' '}
              {deleteTarget?.submittedCount ?? 0} 份提交记录也会一并删除，无法恢复。
              如果只是想停止收作业，可以改用「延长截止 / 开放补交」调整时间。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deleteSaving}
              onClick={() => void handleConfirmDelete()}
            >
              {deleteSaving ? <Loader2 className="size-4 animate-spin" /> : null}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <TeacherStudents
        open={studentsOpen}
        onOpenChange={setStudentsOpen}
        onChanged={() => {
          void load();
          void loadCourses();
        }}
      />
    </div>
  );
}

/** 课程笔色轮换：同一门课在胶囊、作业卡竖条、学情里保持同色 */
const COURSE_TONES = [
  'tone-teal',
  'tone-violet',
  'tone-amber',
  'tone-sky',
  'tone-emerald',
  'tone-rose',
  'tone-lime',
] as const;

function courseTone(index: number) {
  const size = COURSE_TONES.length;
  return COURSE_TONES[((index % size) + size) % size];
}

/** 课程筛选胶囊：横向排列，选中为实色，未选为同色浅底 */
function CourseChip({
  label,
  meta,
  active,
  onClick,
  tone = 'tone-indigo',
}: {
  label: string;
  meta: string;
  active: boolean;
  onClick: () => void;
  tone?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`${tone} flex max-w-full shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
        active
          ? 'border-transparent bg-[var(--tone)] text-primary-foreground'
          : 'border-[var(--tone-line)] bg-card text-muted-foreground hover:bg-[var(--tone-soft)] hover:text-[var(--tone-ink)]'
      }`}
    >
      <span
        aria-hidden
        className={`size-1.5 shrink-0 rounded-full ${
          active ? 'bg-primary-foreground/80' : 'bg-[var(--tone)]'
        }`}
      />
      <span className="max-w-32 truncate font-medium">{label}</span>
      <span className="font-mono text-[10px] opacity-75">{meta}</span>
    </button>
  );
}

/** 题目 / 答案文档上传槽：只负责选择与展示，解析在发布时由服务端完成 */
function DocPicker({
  kind,
  docs,
  uploading,
  disabled,
  onUpload,
  onRemove,
}: {
  kind: 'question' | 'answer';
  docs: LectureDoc[];
  uploading: boolean;
  disabled: boolean;
  onUpload: (files: FileList | null) => void;
  onRemove: (fileId: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const label = kind === 'question' ? '题目' : '答案';
  const full = docs.length >= MAX_DOCUMENTS;

  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {/* 上传入口在最前面，已选文件紧跟其后，两个按钮在弹窗顶部并排 */}
      <button
        type="button"
        disabled={disabled || uploading || full}
        onClick={() => inputRef.current?.click()}
        title={`上传${label}文档（PDF / Word，选填）：上传后立刻识别并按题号切题`}
        className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-[11px] leading-4 text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
      >
        {uploading ? (
          <Loader2 className="size-3 animate-spin" strokeWidth={1.8} />
        ) : (
          <Upload className="size-3" strokeWidth={1.8} />
        )}
        {uploading ? '解析中…' : full ? `已满 ${MAX_DOCUMENTS} 份` : `上传${label}`}
      </button>
      {docs.map((doc) => (
        <span
          key={doc.fileId}
          className="inline-flex min-w-0 max-w-[180px] items-center gap-1 rounded-full border border-border bg-card px-2 py-1 text-[11px] leading-4 text-foreground"
        >
          <FileText className="size-3 shrink-0 text-primary" strokeWidth={1.8} />
          <span className="min-w-0 truncate font-mono">{doc.name}</span>
          <button
            type="button"
            aria-label={`移除${label}文档`}
            disabled={disabled || uploading}
            onClick={() => onRemove(doc.fileId)}
            className="shrink-0 text-muted-foreground transition-colors hover:text-destructive disabled:opacity-50"
          >
            <Trash2 className="size-3" strokeWidth={1.8} />
          </button>
        </span>
      ))}
      <input
        ref={inputRef}
        type="file"
        accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        multiple
        hidden
        onChange={(event) => {
          onUpload(event.target.files);
          event.target.value = '';
        }}
      />
    </div>
  );
}
