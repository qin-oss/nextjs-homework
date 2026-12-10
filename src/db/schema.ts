import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { authenticatedRole, anonRole } from 'drizzle-orm/supabase';
import type { GradingPayload, RecognitionPayload } from '@/lib/types';
import type { PlannedQuestion } from '@/lib/question-plan';

/**
 * 学科定位：大学数学作业批改。登录身份来自学习通（超星）统一认证，
 * 所有业务表只对 authenticated 开放，按教师/学生归属做行级隔离。
 */

/** 登录用户档案：角色（teacher / student）、超星身份与学号绑定 */
export const appProfiles = pgTable(
  'app_profiles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Supabase Auth 用户 id（uuid），默认取当前会话 */
    user_id: uuid('user_id')
      .notNull()
      .default(sql`auth.uid()`)
      .unique(),
    /** 超星用户 id（cxid） */
    cxid: text('cxid'),
    /** 超星真实姓名 */
    realname: text('realname'),
    /** teacher | student */
    role: text('role').notNull().default('student'),
    /** 角色判定来源：contains-role / manual / fallback */
    role_source: text('role_source'),
    /** 学生绑定的学号（与 students.student_no 对应） */
    student_no: text('student_no'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    pgPolicy('app_profiles_self_select', {
      for: 'select',
      to: authenticatedRole,
      using: sql`(SELECT auth.uid()) = ${table.user_id}`,
    }),
    pgPolicy('app_profiles_self_insert', {
      for: 'insert',
      to: authenticatedRole,
      withCheck: sql`(SELECT auth.uid()) = ${table.user_id}`,
    }),
    pgPolicy('app_profiles_self_update', {
      for: 'update',
      to: authenticatedRole,
      using: sql`(SELECT auth.uid()) = ${table.user_id}`,
      withCheck: sql`(SELECT auth.uid()) = ${table.user_id}`,
    }),
    // 注意：不要再写「学生可读关联教师档案」这类跨表策略。它会引用 students，
    // 而 students 的姓名/学号匹配策略又要引用 app_profiles，两者互相触发 RLS 求值，
    // PostgreSQL 会直接抛 "infinite recursion detected in policy"。
    // 学生展示老师姓名改为读 students.teacher_name（教师写入名单时冗余）。
  ],
);

/**
 * 教师维护的学生名单。
 * 教师可增删改自己名下的学生；学生可读取/绑定自己那条记录（user_id 由空 -> 自己的 uid）。
 */
export const students = pgTable(
  'students',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** 归属教师（auth.uid） */
    teacher_id: uuid('teacher_id')
      .notNull()
      .default(sql`auth.uid()`),
    /** 学号 */
    student_no: text('student_no').notNull(),
    /** 姓名 */
    student_name: text('student_name').notNull(),
    /** 学生首次登录绑定后的 auth uid */
    user_id: uuid('user_id'),
    /** 来源：manual 手动录入 / class 学习通班级导入 */
    source: text('source').notNull().default('manual'),
    /** 导入时的班级名称 */
    class_name: text('class_name'),
    /** 教师姓名冗余：学生读自己那行名单即可展示「我的任课老师」，避免策略跨表读 app_profiles */
    teacher_name: text('teacher_name'),
    /**
     * 导入时的学习通课程 id。
     * 空串（而非 NULL）表示「未指定课程」，这样 (teacher_id, course_id, student_no) 唯一键才生效：
     * 同一学生在同一教师的不同课程下各占一行，导入新课程不会覆盖旧课程/班级。
     */
    course_id: text('course_id').notNull().default(''),
    /** 课程名称（学习通课程名或教师手填），学生端按课程过滤作业 */
    course_name: text('course_name'),
    /**
     * 是否已随班级结课退出：结课时把该班级学生全部置 true，
     * 这些学生不再收到/看到该课程后续的作业信息；
     * 教师可以在结课后把某个学生「加入课程」，把这一位置回 false 恢复。
     */
    course_left: boolean('course_left').notNull().default(false),
    /**
     * 加入名单的时间：新加入的学生看不到此前已发布的作业。
     * 导入/手动添加时写入，教师单独把学生加回课程时刷新。
     */
    joined_at: timestamp('joined_at', { withTimezone: true }).defaultNow().notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // 唯一键按「教师 + 课程 + 学号」：同一学生修两门课时各占一行，
    // 否则后导入的课程会覆盖前一门的课程与班级，导致旧班级/旧课程名单消失。
    unique('students_teacher_course_no_key').on(
      table.teacher_id,
      table.course_id,
      table.student_no,
    ),
    index('students_teacher_idx').on(table.teacher_id),
    index('students_user_idx').on(table.user_id),
    index('students_no_idx').on(table.student_no),
    pgPolicy('students_teacher_all', {
      for: 'all',
      to: authenticatedRole,
      using: sql`(SELECT auth.uid()) = ${table.teacher_id}`,
      withCheck: sql`(SELECT auth.uid()) = ${table.teacher_id}`,
    }),
    pgPolicy('students_bound_self_select', {
      for: 'select',
      to: authenticatedRole,
      using: sql`(SELECT auth.uid()) = ${table.user_id}`,
    }),
    pgPolicy('students_bind_update', {
      for: 'update',
      to: authenticatedRole,
      using: sql`${table.user_id} IS NULL`,
      withCheck: sql`(SELECT auth.uid()) = ${table.user_id}`,
    }),
    // 学生按本人档案声明的学号，只能看到「该学号 + 尚未绑定」的名单行，用于首次绑定
    pgPolicy('students_declared_no_select', {
      for: 'select',
      to: authenticatedRole,
      using: sql`${table.user_id} IS NULL
        AND ${table.student_no} = (
          SELECT p.student_no FROM app_profiles p
          WHERE p.user_id = (SELECT auth.uid())
        )`,
    }),
    // 学生免输学号自动关联：仅能看到「尚未绑定 + 姓名与本人学习通姓名一致」的名单行
    pgPolicy('students_name_match_select', {
      for: 'select',
      to: authenticatedRole,
      using: sql`${table.user_id} IS NULL
        AND ${table.student_name} = (
          SELECT p.realname FROM app_profiles p
          WHERE p.user_id = (SELECT auth.uid())
        )`,
    }),
  ],
);

/**
 * 教师班级结课状态。
 *
 * 课程/班级本身不是独立表，而是由学生名单聚合出来的
 * （students.course_id / course_name / class_name），这张表只记录「某个班级」的结课状态：
 * - closed_at 非空 = 该班级已结课，这个班的学生不再收到/看到老师发布的作业信息；
 * - first_seen_at 是班级首次出现（首次导入学生）的时间，6 个月自动结课从这里起算；
 * - class_name 为空串表示该课程下「未分班」的那批学生。
 */
export const teacherCourses = pgTable(
  'teacher_courses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teacher_id: uuid('teacher_id')
      .notNull()
      .default(sql`auth.uid()`),
    /** 课程稳定标识：学习通 courseId，或手填课程的 `name:<课程名>` */
    course_key: text('course_key').notNull(),
    course_name: text('course_name'),
    /** 班级名；空串表示这门课里「未分班」的学生 */
    class_name: text('class_name').notNull().default(''),
    /** 班级首次出现时间：6 个月自动结课的起算点 */
    first_seen_at: timestamp('first_seen_at', { withTimezone: true }).defaultNow().notNull(),
    /** 结课时间：非空即已结课 */
    closed_at: timestamp('closed_at', { withTimezone: true }),
    /** 是否到期自动结课（用于界面区分手动结课 / 自动结课） */
    auto_closed: boolean('auto_closed').notNull().default(false),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('teacher_courses_teacher_class_key').on(
      table.teacher_id,
      table.course_key,
      table.class_name,
    ),
    index('teacher_courses_teacher_idx').on(table.teacher_id),
    pgPolicy('teacher_courses_teacher_all', {
      for: 'all',
      to: authenticatedRole,
      using: sql`(SELECT auth.uid()) = ${table.teacher_id}`,
      withCheck: sql`(SELECT auth.uid()) = ${table.teacher_id}`,
    }),
  ],
);

/** 教师发布的作业 */
export const assignments = pgTable(
  'assignments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teacher_id: uuid('teacher_id')
      .notNull()
      .default(sql`auth.uid()`),
    title: text('title').notNull(),
    /** 题目正文（教师手写题目与要求，支持 $LaTeX$ 行内公式），批改时作为题目依据 */
    description: text('description'),
    /** 教师上传的题目文档（PDF / Word）fileId */
    question_file_ids: text('question_file_ids').array().notNull().default(sql`'{}'::text[]`),
    /** 题目文档解析出的正文，与 description 一起作为批改的题目依据 */
    question_text: text('question_text'),
    /**
     * 发布作业时确定的题目分值清单：[{ no, fullScore }]。
     * 批改、逐题统计、得分分布都以它为准；为空表示发布时整卷没写分值，按整卷 100 分计。
     */
    question_plan: jsonb('question_plan').$type<PlannedQuestion[]>(),
    /** 参考答案（教师手写标准答案 / 解析），仅用于批改评分，到期后才对学生公开 */
    answer_text: text('answer_text'),
    /** 教师上传的答案文档（PDF / Word）fileId */
    answer_file_ids: text('answer_file_ids').array().notNull().default(sql`'{}'::text[]`),
    /** 作业开始时间，默认发布时刻 */
    start_at: timestamp('start_at', { withTimezone: true }).defaultNow().notNull(),
    /** 截止时间，可空表示不限；界面默认取开始时间 + 24 小时 */
    due_at: timestamp('due_at', { withTimezone: true }),
    /** 是否允许学生重新提交（覆盖上一次批改结果）；默认关闭，教师按作业开启 */
    allow_resubmit: boolean('allow_resubmit').notNull().default(false),
    /** 是否开放补交：截止时间之后仍允许学生提交，这类提交会标记为补交 */
    allow_late: boolean('allow_late').notNull().default(false),
    /** 只接收图片作答：勾选后学生只能拍照/上传图片提交，不能交文档或纯文字 */
    image_only: boolean('image_only').notNull().default(false),
    /** 教师手动结束作业的时间：没到截止时间也能提前结束，结束后不再接收提交 */
    ended_at: timestamp('ended_at', { withTimezone: true }),
    /** 作业短码：站内信里给学生一个很短的入口链接（?a=abc123），不再暴露整串 UUID */
    short_code: text('short_code'),
    /** 归属课程（学习通 courseId，手填课程用规范化 slug），为空表示未分类 */
    course_id: text('course_id'),
    /** 课程名称，用于教师端与学生端展示 */
    course_name: text('course_name'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('assignments_teacher_idx').on(table.teacher_id),
    /* 短码唯一：站内信入口靠它定位作业 */
    unique('assignments_short_code_key').on(table.short_code),
    index('assignments_created_at_idx').on(table.created_at),
    index('assignments_course_idx').on(table.course_id),
    pgPolicy('assignments_teacher_all', {
      for: 'all',
      to: authenticatedRole,
      using: sql`(SELECT auth.uid()) = ${table.teacher_id}`,
      withCheck: sql`(SELECT auth.uid()) = ${table.teacher_id}`,
    }),
    // 学生可见自己所属教师发布的作业
    pgPolicy('assignments_student_select', {
      for: 'select',
      to: authenticatedRole,
      using: sql`EXISTS (
        SELECT 1 FROM students s
        WHERE s.user_id = (SELECT auth.uid())
          AND s.teacher_id = ${table.teacher_id}
      )`,
    }),
  ],
);

/** 学生对某次作业的提交与批改结果（一次作业一名学生一条，重复提交覆盖） */
export const submissions = pgTable(
  'submissions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    assignment_id: uuid('assignment_id')
      .notNull()
      .references(() => assignments.id, { onDelete: 'cascade' }),
    /** 提交学生（auth.uid） */
    student_id: uuid('student_id')
      .notNull()
      .default(sql`auth.uid()`),
    student_no: text('student_no'),
    student_name: text('student_name'),
    /** 提交学生的超星用户 id（puid）：打回时据此给学生发学习通站内信提醒 */
    student_cxid: text('student_cxid'),
    image_file_ids: text('image_file_ids').array().notNull().default(sql`'{}'::text[]`),
    /** 学生上传的作业文档（PDF / Word）fileId，服务端解析正文参与批改 */
    document_file_ids: text('document_file_ids').array().notNull().default(sql`'{}'::text[]`),
    /** 学生直接输入的文字作答（支持 $LaTeX$ 公式） */
    answer_text: text('answer_text'),
    /** grading 批改中 / graded 已完成 / failed 批改失败 */
    status: text('status').notNull().default('grading'),
    total_questions: integer('total_questions').notNull().default(0),
    correct_count: integer('correct_count').notNull().default(0),
    earned_score: numeric('earned_score', { precision: 7, scale: 2 }),
    full_score: numeric('full_score', { precision: 7, scale: 2 }),
    recognized: jsonb('recognized').$type<RecognitionPayload>(),
    grading: jsonb('grading').$type<GradingPayload>(),
    /** 识别结果的 gzip+base64 版本：绕开网关对 LaTeX 的内容拦截，同时压缩体积 */
    recognized_packed: text('recognized_packed'),
    /** 批改结果的 gzip+base64 版本 */
    grading_packed: text('grading_packed'),
    /** 学生文字作答的 gzip+base64 版本 */
    answer_text_packed: text('answer_text_packed'),
    duration_ms: integer('duration_ms'),
    /** 本次提交是否发生在截止时间之后（补交），教师端据此打「补交」标签 */
    is_late: boolean('is_late').notNull().default(false),
    /** 人工纠正后的顺时针旋转角度（0/90/180/270）：老师或学生转正一次即保存，全局生效 */
    image_rotation_fixed: integer('image_rotation_fixed'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('submissions_assignment_student_key').on(table.assignment_id, table.student_id),
    index('submissions_assignment_idx').on(table.assignment_id),
    index('submissions_student_idx').on(table.student_id),
    pgPolicy('submissions_read', {
      for: 'select',
      to: authenticatedRole,
      using: sql`(SELECT auth.uid()) = ${table.student_id}
        OR EXISTS (
          SELECT 1 FROM assignments a
          WHERE a.id = ${table.assignment_id}
            AND a.teacher_id = (SELECT auth.uid())
        )`,
    }),
    pgPolicy('submissions_student_insert', {
      for: 'insert',
      to: authenticatedRole,
      withCheck: sql`(SELECT auth.uid()) = ${table.student_id}`,
    }),
    pgPolicy('submissions_teacher_delete', {
      for: 'delete',
      to: authenticatedRole,
      using: sql`EXISTS (
        SELECT 1 FROM assignments a
        WHERE a.id = ${table.assignment_id}
          AND a.teacher_id = (SELECT auth.uid())
      )`,
    }),
    pgPolicy('submissions_update', {
      for: 'update',
      to: authenticatedRole,
      using: sql`(SELECT auth.uid()) = ${table.student_id}
        OR EXISTS (
          SELECT 1 FROM assignments a
          WHERE a.id = ${table.assignment_id}
            AND a.teacher_id = (SELECT auth.uid())
        )`,
      withCheck: sql`(SELECT auth.uid()) = ${table.student_id}
        OR EXISTS (
          SELECT 1 FROM assignments a
          WHERE a.id = ${table.assignment_id}
            AND a.teacher_id = (SELECT auth.uid())
        )`,
    }),
  ],
);

/**
 * 打回记录：老师把一份作业打回后，学生那份（通常是照片没识别出的）提交会被直接删除，
 * 相当于这次没交；这里留一条痕迹，让学生端能看到「作业被打回、请重做」的提示。
 */
export const submissionReturns = pgTable(
  'submission_returns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    assignment_id: uuid('assignment_id')
      .notNull()
      .references(() => assignments.id, { onDelete: 'cascade' }),
    /** 被打回的学生（auth.uid） */
    student_id: uuid('student_id').notNull(),
    /** 打回的老师（auth.uid） */
    teacher_id: uuid('teacher_id').notNull(),
    /** 打回原因（老师填的批注），学生端原样提示 */
    note: text('note'),
    /** 学生重新提交后清空：非空表示这条打回提示已经被消化掉 */
    cleared_at: timestamp('cleared_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('submission_returns_assignment_idx').on(table.assignment_id),
    index('submission_returns_student_idx').on(table.student_id),
    pgPolicy('submission_returns_read', {
      for: 'select',
      to: authenticatedRole,
      using: sql`(SELECT auth.uid()) = ${table.student_id}
        OR (SELECT auth.uid()) = ${table.teacher_id}`,
    }),
    pgPolicy('submission_returns_insert', {
      for: 'insert',
      to: authenticatedRole,
      withCheck: sql`(SELECT auth.uid()) = ${table.teacher_id}`,
    }),
    pgPolicy('submission_returns_update', {
      for: 'update',
      to: authenticatedRole,
      using: sql`(SELECT auth.uid()) = ${table.student_id}
        OR (SELECT auth.uid()) = ${table.teacher_id}`,
      withCheck: sql`(SELECT auth.uid()) = ${table.student_id}
        OR (SELECT auth.uid()) = ${table.teacher_id}`,
    }),
  ],
);

/**
 * @deprecated 历史表：无登录体系时期的自由批改记录，业务已迁移到 assignments + submissions。
 * 保留表结构以兼容既有数据，代码中不再读写。
 */
export const gradingReports = pgTable(
  'grading_reports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    title: text('title').notNull(),
    subject: text('subject').notNull().default('数学'),
    grade_level: text('grade_level'),
    image_file_ids: text('image_file_ids').array().notNull().default(sql`'{}'::text[]`),
    total_questions: integer('total_questions').notNull().default(0),
    correct_count: integer('correct_count').notNull().default(0),
    earned_score: numeric('earned_score', { precision: 7, scale: 2 }),
    full_score: numeric('full_score', { precision: 7, scale: 2 }),
    recognized: jsonb('recognized'),
    grading: jsonb('grading'),
    duration_ms: integer('duration_ms'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('grading_reports_created_at_idx').on(table.created_at),
    // 历史策略原样保留，避免迁移中出现策略拆除与 RLS 关闭
    pgPolicy('grading_reports_read', {
      for: 'select',
      to: [anonRole, authenticatedRole],
      using: sql`true`,
    }),
    pgPolicy('grading_reports_insert', {
      for: 'insert',
      to: [anonRole, authenticatedRole],
      withCheck: sql`true`,
    }),
    pgPolicy('grading_reports_update', {
      for: 'update',
      to: [anonRole, authenticatedRole],
      using: sql`true`,
      withCheck: sql`true`,
    }),
    pgPolicy('grading_reports_delete', {
      for: 'delete',
      to: [anonRole, authenticatedRole],
      using: sql`true`,
    }),
  ],
);

export type AppProfileRow = typeof appProfiles.$inferSelect;
export type StudentRow = typeof students.$inferSelect;
export type AssignmentRow = typeof assignments.$inferSelect;
export type SubmissionRow = typeof submissions.$inferSelect;
