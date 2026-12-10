/** 前端共享类型：与后端 API 返回结构一一对应 */

export interface MeProfile {
  user_id: string;
  cxid: string | null;
  realname: string | null;
  role: string;
  role_source: string | null;
  student_no: string | null;
}

export interface StudentBinding {
  id: string;
  teacher_id: string;
  teacher_name: string | null;
  student_no: string;
  student_name: string;
  class_name: string | null;
}

export interface TeacherBindingSummary {
  teacherId: string;
  name: string;
  studentNo: string;
  studentName: string;
  /** 首位班级，保留兼容；完整列表见 classNames */
  className: string | null;
  /** 该老师下当前学生关联的全部班级（同一学生多门课时可能命中多个班） */
  classNames: string[];
  /** 该老师下关联的课程（用于按课程维度展示） */
  courses: Array<{ courseId: string; courseName: string }>;
  studentNos: string[];
  rosterCount: number;
}

export interface MeResponse {
  profile: MeProfile | null;
  bindings: StudentBinding[];
  teachers: TeacherBindingSummary[];
}

/** /api/me/link 返回：学生免输学号的自动关联结果 */
export interface AutoLinkResponse {
  linked: number;
  autoLinked?: boolean;
  candidates: Array<{
    id: string;
    teacher_id: string;
    teacher_name: string | null;
    student_no: string;
    student_name: string;
    class_name: string | null;
  }>;
  realname: string | null;
  message: string;
}

export interface StudentRow {
  id: string;
  student_no: string;
  student_name: string;
  user_id: string | null;
  source: string;
  class_name: string | null;
  course_id: string | null;
  course_name: string | null;
  created_at: string;
  /** 已随课程结课退出：不再接收该课程作业，教师可单独加回 */
  course_left?: boolean;
}

export interface SubmissionSummary {
  id: string;
  student_id: string;
  student_name: string | null;
  student_no: string | null;
  /** 学生超星 id：打回后发学习通站内信用 */
  student_cxid?: string | null;
  status: string;
  total_questions: number;
  correct_count: number;
  earned_score: string | null;
  full_score: string | null;
  rate: number | null;
  created_at: string;
  /** 截止之后才交的补交记录 */
  is_late?: boolean;
  /** 学生上传的原图 fileId：名单里做缩略图，点开看完整原图 */
  image_file_ids?: string[];
}

export interface TeacherAssignment {
  id: string;
  title: string;
  description: string | null;
  question_file_ids: string[];
  question_text: string | null;
  answer_text: string | null;
  answer_file_ids: string[];
  course_id: string | null;
  course_name: string | null;
  start_at: string | null;
  due_at: string | null;
  /** 是否允许学生重新提交（覆盖上一次批改结果） */
  allow_resubmit: boolean;
  /** 是否开放补交：截止之后仍允许提交，提交会标记为补交 */
  allow_late: boolean;
  /** 只接收图片作答：勾选后学生只能交图片 */
  image_only: boolean;
  /** 教师手动结束作业的时间：没到截止也能提前结束，结束后不再收提交 */
  ended_at: string | null;
  /** 作业短码：站内信入口 ?a=<code> 用它定位作业 */
  short_code?: string | null;
  created_at: string;
  isMine: boolean;
  submittedCount: number;
  /** 照片没能自动识别、等老师人工确认的份数（有值就在卡片上提示） */
  pendingReviewCount?: number;
  studentCount: number;
  avgRate: number | null;
  hasAnswer: boolean;
  hasQuestionFile: boolean;
  answerAvailable: boolean;
}

export interface StudentAssignment {
  id: string;
  title: string;
  description: string | null;
  question_file_ids: string[];
  question_text: string | null;
  course_id: string | null;
  course_name: string | null;
  start_at: string | null;
  due_at: string | null;
  /** 教师是否允许重新提交 */
  allow_resubmit?: boolean;
  /** 教师是否开放补交（截止后仍可提交，提交记为补交） */
  allow_late?: boolean;
  /** 只接收图片作答：勾选后学生只能交图片 */
  image_only?: boolean;
  /** 教师手动结束作业的时间：非空表示老师已提前结束，不能再提交 */
  ended_at?: string | null;
  /** 作业短码：站内信入口 ?a=<code> 用它定位作业 */
  short_code?: string | null;
  created_at: string;
  hasAnswer: boolean;
  answerAvailable: boolean;
  /** 老师把这份作业打回时的提示（打回后学生可以重做提交） */
  returnedNote?: { note: string; at: string } | null;
  mySubmission: {
    id: string;
    status: string;
    earned_score: string | null;
    full_score: string | null;
    total_questions: number;
    /** 本次实际作答的题数：用于「共 N 题，已作答 M 题」 */
    answered_questions?: number;
    correct_count: number;
    created_at: string;
    /** 截止之后补交 */
    is_late?: boolean;
  } | null;
  /** 整份作业的题目清单（教师题目文档解析 + 本次批改到的题） */
  questionPlan?: Array<{ no: string; fullScore: number }>;
  /** 整份作业的满分 */
  totalFullScore?: number;
}

export interface AssignmentListResponse<T> {
  role: 'teacher' | 'student';
  assignments: T[];
}

export interface OverallQuestionStat {
  no: string;
  attempts: number;
  fullScore: number;
  totalScore: number;
  averageRate: number | null;
  wrongCount: number;
  wrongRate: number | null;
  /** 整题空白（未作答）的人数：未作答不算错因，单独作为状态展示 */
  blankCount: number;
  /** 本题已交人数（有作答记录的学生数） */
  submittedCount: number;
  /** 本题提交率：已交人数 / 应做人数 */
  submittedRate: number | null;
  /** 本题未交人数 */
  unsubmittedCount: number;
  topErrors: Array<{ label: string; count: number }>;
  topTags: Array<{ label: string; count: number }>;
  /** 该题做错或未作答的学生（含错因），便于教师定位到人 */
  wrongStudents: Array<{ name: string; no: string | null; errorType: string }>;
  /** 该题的全部作答学生（含得分与判定），用于已交/未交名单 */
  students: Array<{
    id: string;
    name: string;
    no: string | null;
    score: number;
    fullScore: number;
    verdict: string;
    errorType: string;
  }>;
  /** 这道题里各个小题（(1)(2)…）的独立统计：小题和题目一样分开统计 */
  subQuestions?: SubQuestionStat[];
}

/** 大题里的一个小题的统计（口径与题目一致） */
export interface SubQuestionStat {
  no: string;
  attempts: number;
  fullScore: number;
  totalScore: number;
  averageRate: number | null;
  wrongCount: number;
  wrongRate: number | null;
  /** 整题空白（未作答）的人数：未作答不算错因，单独作为状态展示 */
  blankCount: number;
  submittedCount: number;
  submittedRate: number | null;
  unsubmittedCount: number;
  topErrors: Array<{ label: string; count: number }>;
  students: Array<{
    id: string;
    name: string;
    no: string | null;
    score: number;
    fullScore: number;
    verdict: string;
    errorType: string;
  }>;
}

export interface OverallAnalysis {
  submittedCount: number;
  gradedCount: number;
  /** 本次作业满分：得分分布区间与得分率的分母 */
  fullScore?: number | null;
  avgRate: number | null;
  highest: number | null;
  lowest: number | null;
  /** 最高分 / 最低分：实际得分（不是百分比） */
  highestScore: number | null;
  lowestScore: number | null;
  buckets: Array<{ label: string; min: number; count: number }>;
  questions: OverallQuestionStat[];
  errorTypes: Array<{ label: string; count: number }>;
  weaknesses: Array<{ label: string; count: number }>;
}

export interface AssignmentDetailResponse {
  role: 'teacher' | 'student';
  assignment: {
    id: string;
    teacher_id: string;
    title: string;
    description: string | null;
    question_file_ids: string[];
    question_text: string | null;
    course_id: string | null;
    course_name: string | null;
    start_at: string | null;
    due_at: string | null;
    /** 作业短码：站内信入口 ?a=<code> 用它定位作业 */
    short_code?: string | null;
    created_at: string;
  };
  /** 参考答案：available 为 true 时（截止后）才带 text/fileIds */
  answer?: {
    available: boolean;
    text: string | null;
    fileIds: string[];
  };
  overall: OverallAnalysis;
  submissions: SubmissionSummary[];
  roster: Array<{ id: string; student_no: string; student_name: string; user_id: string | null }>;
  studentCount: number;
  /** 整份作业的题目清单：逐题统计与「未提交」占位都用它 */
  questionPlan?: Array<{ no: string; fullScore: number }>;
  /** 整份作业的满分 */
  totalFullScore?: number;
}

export interface FanyaCourse {
  courseId: number | string;
  courseName?: string;
  schoolName?: string;
  courseState?: number;
  isFiled?: number;
}

export interface FanyaClass {
  clazzId: number | string;
  clazzName?: string;
  studentCount?: number | string;
}

export interface FanyaClassStudent {
  personId?: number | string;
  userId?: number | string;
  userName?: string;
  loginName?: string;
}
