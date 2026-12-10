/** 批改相关的共享数据结构（前后端共用，纯类型） */

/** 图片上的一个区域：相对整张图的比例坐标（左上角原点，0~1） */
export interface ImageRegion {
  x: number;
  y: number;
  w: number;
  h: number;
  /** 多图提交时的图片序号，从 0 开始；缺省视为第 1 张 */
  image_index?: number;
}

/** 识别阶段得到的单道题目 */
export interface RecognizedQuestion {
  /** 题号，如 "1"、"2(1)" */
  no: string;
  /** 题干（可含 $...$ 行内公式） */
  stem: string;
  /** 学生作答 / 解题过程原文（可含 $...$ 行内公式），空串表示未作答 */
  answer: string;
  /** 分值（识别不到时给合理默认） */
  full_score: number;
  /** 这道题在原图中的作答区域，用于在批改报告里用红框标出位置 */
  region?: ImageRegion | null;
}

/** 识别阶段输出 */
export interface RecognitionPayload {
  /** 作业标题 */
  title: string;
  /** 学科，默认大学数学 */
  subject: string;
  /** 课程/章节名称，如「高等数学（上）」、可空 */
  course: string;
  /** 图片是否清晰可读 */
  readable: boolean;
  /** 若不可读，说明原因 */
  readable_note: string;
  /**
   * 照片本身是否模糊到无法辨认文字。
   * 只用来区分两件事：模糊 → 转老师人工确认；照片清晰只是内容与本次作业不符 → 照常批改。
   */
  blur?: boolean;
  /** 照片需顺时针旋转多少度才能正立阅读：0 / 90 / 180 / 270，缺省 0 */
  image_rotation?: number;
  /**
   * 文字顶端朝向画面的哪一边：up / down / left / right。
   * 模型判断「朝哪边」比推理「顺时针转多少度」稳定得多，旋转角度由代码据此换算。
   */
  text_top?: 'up' | 'down' | 'left' | 'right';
  questions: RecognizedQuestion[];
  /**
   * 学生提交的原始材料正文（文档解析正文 / 文字作答原文）。
   * 只用于教师端展示「学生交了什么」，不参与批改判定。
   */
  source_text?: string;
  /**
   * 批次指纹：这条识别结果属于哪份作业。
   * 读取时与当前作业比对，不一致就丢掉，避免上一份作业的识别结果串到本次作业上。
   */
  assignmentId?: string;
}

/** 大题里的一个小题（(1)(2)…）的批改结论 */
export interface GradedSubItem {
  /** 小题编号，统一写成 (1)、（2）这种带括号的形式 */
  no: string;
  /** correct 正确 / partial 部分正确 / wrong 错误 / blank 未作答 */
  verdict: 'correct' | 'partial' | 'wrong' | 'blank';
  /** 小题得分（按步骤给分） */
  score: number;
  /** 小题满分：各小题满分之和等于所属大题满分 */
  full_score: number;
  /** 判定依据：一句话说明 */
  basis: string;
  /** 考生原文里最先出错的那一步（原样摘录） */
  error_step: string;
  /** 小题错因归类 */
  error_type: string;
  /** 小题详细分析 */
  analysis: string;
}

/** 单题批改结论 */
export interface GradedItem {
  no: string;
  /** correct 正确 / partial 部分正确 / wrong 错误 / blank 未作答 */
  verdict: 'correct' | 'partial' | 'wrong' | 'blank';
  /** 得分 */
  score: number;
  /** 满分 */
  full_score: number;
  /**
   * 小题明细：题目里有 (1)(2)(3) 这类小题时逐小题批改，
   * 小题得分之和就是本题得分，小题满分之和就是本题满分；没有小题时为空数组。
   */
  sub_items?: GradedSubItem[];
  /** 判定依据：一句话说明 */
  basis: string;
  /** 出错的具体步骤（原文摘录），无错误为空串 */
  error_step: string;
  /** 错处坐标（可缺省）：批改模型能定位时给出，用于在原图上画红框 */
  error_region?: ImageRegion | null;
  /** 错处所在图片序号，从 0 开始；缺省用该题区域或第 1 张 */
  error_image_index?: number | null;
  /** 错因归类，如 "符号错误"、"漏解" */
  error_type: string;
  /** 正确解法（可含 $...$ 公式） */
  correct_solution: string;
  /** 详细分析：思路对在哪里、错在哪一步、错误如何传导到结果、怎么改（可含 $...$） */
  analysis: string;
  /** 老师口吻的批注 */
  comment: string;
  /** 知识点标签 */
  tags: string[];
}

/** 总评 */
export interface GradeSummary {
  /** 一句话总评 */
  headline: string;
  /** 详细评语 */
  comment: string;
  /** 主要问题 1-3 条 */
  weaknesses: string[];
  /** 下一步建议 1-3 条 */
  next_steps: string[];
}

/** 批改阶段完整输出 */
export interface GradingPayload {
  items: GradedItem[];
  summary: GradeSummary;
  /** 批次指纹：这份批改结果属于哪份作业，读取时与当前作业比对 */
  assignmentId?: string;
}

/** 一条学生提交记录（落库后返回给前端） */
export interface SubmissionRecord {
  id: string;
  assignment_id: string;
  student_id: string;
  student_no: string | null;
  student_name: string | null;
  /** 学生超星 id：打回/提醒时给学生发学习通站内信用 */
  student_cxid?: string | null;
  image_file_ids: string[];
  /** 学生上传的作业文档 fileId（PDF / Word） */
  document_file_ids: string[];
  /** 学生直接输入的文字作答（含 $LaTeX$ 公式） */
  answer_text: string | null;
  /** grading 批改中 / graded 已完成 / needs_review 待教师人工确认 / returned 已打回重做 / failed 批改失败 */
  status: 'grading' | 'graded' | 'needs_review' | 'returned' | 'failed';
  total_questions: number;
  correct_count: number;
  earned_score: string | null;
  full_score: string | null;
  recognized: RecognitionPayload | null;
  grading: GradingPayload | null;
  duration_ms: number | null;
  created_at: string;
  updated_at: string;
}

/** 工作流阶段 */
export type WorkflowStage = 'recognize' | 'review' | 'summarize';

/** SSE 事件 */
export type GradeStreamEvent =
  | { type: 'stage'; stage: WorkflowStage; status: 'running' | 'done' | 'failed'; note?: string }
  | { type: 'recognized'; payload: RecognitionPayload }
  /** 照片模糊/识别不出：先按已提交收下，转教师人工确认 */
  | { type: 'needs_review'; note: string; payload: RecognitionPayload }
  | { type: 'delta'; text: string }
  | { type: 'grading'; payload: GradingPayload }
  | { type: 'report'; report: SubmissionRecord }
  | { type: 'save_failed'; message: string }
  | { type: 'error'; message: string }
  | { type: 'done' };
