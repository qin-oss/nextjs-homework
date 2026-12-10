# 项目上下文

### 版本技术栈

- **Framework**: Next.js 16 (App Router)
- **Core**: React 19
- **Language**: TypeScript 5
- **UI 组件**: shadcn/ui (基于 Radix UI)
- **Styling**: Tailwind CSS 4
- **数据**: PolarDB Supabase（PostgreSQL + Auth + RLS）

## 目录结构

```
├── public/                 # 静态资源
├── scripts/                # 构建与启动脚本
├── drizzle/                # 数据库迁移（DDL + RLS + GRANT，单文件一版）
├── src/
│   ├── app/                # 页面路由与布局
│   │   └── api/            # Route Handlers（全部业务接口）
│   ├── components/
│   │   ├── ui/             # shadcn/ui 组件库
│   │   └── workbench/      # 师生双端业务组件
│   ├── db/                 # Drizzle schema（表 + RLS 策略）
│   ├── hooks/              # 自定义 Hooks
│   ├── lib/                # 工具库（auth / api-auth / grading / sse / logger / 文档解析）
│   └── server.ts           # 自定义服务端入口
├── next.config.ts
├── package.json
└── tsconfig.json
```

- 项目文件（app 目录、components 等）默认放在 `src/` 下。

## 包管理规范

**仅允许使用 pnpm**，**严禁使用 npm 或 yarn**。

- 安装依赖：`pnpm add <package>` / `pnpm add -D <package>`
- 安装全部：`pnpm install` / 移除：`pnpm remove <package>`
- 质量校验：`pnpm lint`、`pnpm ts-check`；交付前统一用 `test` 工具执行

## 开发规范

### 编码规范

- 默认按 TypeScript `strict` 心智写代码；优先复用当前作用域已声明的变量、函数、类型和导入，禁止引用未声明标识符或拼错变量名。
- 禁止隐式 `any` 和 `as any`；函数参数、返回值、解构项、事件对象、`catch` 错误在使用前应有明确类型或先完成类型收窄，并清理未使用的变量和导入。
- 所有面向用户的文案使用大学数学语境（作业、课程、章节、题号），不得出现小学/初中/高中/学段等表述。

### next.config 配置规范

- 配置的路径不要写死绝对路径，必须使用 `path.resolve(__dirname, ...)`、`import.meta.dirname` 或 `process.cwd()` 动态拼接。

### 渲染策略规范（性能）

> 以下规范已落成 eslint 规则（`eslint.config.mjs` 的 `perfRules`），违反会被拦截。

- **优先级 SSG > ISR > SSR**；确需实时数据时在路由文件里声明 `export const dynamic = 'force-dynamic'`。
- **禁止无脑 `cache: 'no-store'`**；数据变更后优先用 `revalidatePath()` / `revalidateTag()` 精准失效。
- **禁止请求路径上的同步 I/O**（`fs.*Sync`）。

### 服务端性能约束（资源受限容器）

- 严禁把 `--max-old-space-size` 写死成大于容器配额的值；堆上限走 `scripts/lib/heap.sh` 动态探测（cgroup 优先，禁止读 `/proc/meminfo`）。
- 非法/超限值一律 clamp，不得 `exit 1`。

### Hydration 问题防范

1. 严禁在 JSX 渲染逻辑里直接用 `typeof window`、`Date.now()`、`Math.random()`；必须 `'use client'` + `useEffect` + `useState`。禁止非法 HTML 嵌套。
2. 禁止 `<head>` 标签，用 `metadata`；三方 CSS/字体走 `globals.css` 顶部 `@import` 或 `next/font`。

## UI 与组件规范

- 预装 shadcn/ui（`src/components/ui/`），默认必须使用 shadcn/ui 规范与 `globals.css` 里的设计 token。
- 视觉规范见 `DESIGN.md`：纸感作业本、批改红强调、衬线标题、KaTeX 公式。

---

## 业务说明：大学数学作业批改（学习通集成）

### 项目概览

学习通（超星）OAuth 一键登录后按角色自动分流：

- **教师端**：管理学生（手动录入学号 / 从学习通班级批量导入）→ 发布作业 → 查看班级整体分析（提交率、得分分布、逐题得分率、共性错因、薄弱知识点）→ 下钻单个学生的批改分析。
- **学生端**：登录后免输学号，应用用学习通姓名自动匹配教师导入的名单（同名时手动选择，可切换多位关联教师）→ 查看教师作业 → 拍照提交后自动 SSE 流式批改（识别题目 → 逐题重新演算 → 评分批注）→ 随时回看个人分析；作业截止后才展示教师参考答案。教师可切到「学生视角预览」（预览态不会写入真实提交）。

### 关键目录

```
src/
├── app/
│   ├── page.tsx                          # 工作台入口（按角色分流）
│   ├── login/page.tsx                    # 学习通一键登录
│   ├── layout.tsx                        # 全局布局、iframe SDK、AuthGuard
│   └── api/
│       ├── me/route.ts                   # GET 身份/关联教师 / POST 上报角色与姓名
│       ├── me/link/route.ts              # GET 姓名候选 / POST 学生自动关联教师名单
│       ├── me/bind/route.ts              # POST 学生学号关联教师名单（兜底）
│       ├── students/route.ts             # GET 名单 / POST 添加或导入 / DELETE 移除
│       ├── assignments/route.ts          # GET 作业列表 / POST 发布作业
│       ├── assignments/[id]/route.ts     # GET 作业详情+整体分析 / DELETE 撤销
│       ├── submissions/grade/route.ts    # POST SSE 提交并自动批改
│       ├── submissions/[id]/route.ts     # GET 单份提交详情（教师或本人）
│       ├── assignments/[id]/reparse/route.ts # POST 重新解析题目文档（补回公式）
│       ├── upload/route.ts               # POST 作业照片上传（需登录）
│       └── files/[fileId]/route.ts       # GET 文件服务端代理（?download=1 附件下载）
├── components/
│   ├── auth-guard.tsx                    # 客户端登录守卫
│   ├── oauth-callback-handler.tsx        # OAuth 回跳闭环
│   ├── workbench/
│   │   ├── workbench.tsx                 # 身份解析 + 顶栏 + 角色分流
│   │   ├── teacher-panel.tsx             # 教师：作业列表 / 发布 / 撤销
│   │   ├── assignment-analysis.tsx       # 教师：整体分析 + 名单 + 学生个人分析
│   │   ├── teacher-students.tsx          # 教师：学生管理（手动 + 班级导入）
│   │   ├── confirm-dialog.tsx            # 应用内确认弹窗（替代 window.confirm）
│   │   ├── student-panel.tsx            # 学生：作业列表 / 学号关联
│   │   ├── submission-grader.tsx         # 学生：上传 + SSE 批改
│   │   └── types.ts                     # 前端接口返回类型
│   ├── upload-pad.tsx                    # 上传台（照片 / PDF 文档 / 公式文字作答）
│   ├── workflow-timeline.tsx             # 批改流水线三阶段 + 实时输出
│   ├── result-panel.tsx                  # 逐题批注、得分印章、建议
│   └── math-text.tsx                     # KaTeX 公式渲染
└── lib/
    ├── auth.ts                           # 超星登录/角色判定/业务代理
    ├── api-auth.ts                       # 服务端鉴权（X-Sandbox-Authorization）
    ├── api-client.ts                     # 前端 fetch + SSE 消费封装
    ├── grading.ts                        # 识别与批改 prompt、归一化、评分
    ├── documents.ts                      # 题目/答案文档解析（文本层 → 公式丢失时走视觉/Word 恢复）
    ├── pdf-vision.ts                     # PDF 页面渲染 + 视觉模型转写 LaTeX（pdfjs/canvas 按需加载）
    ├── docx-math.ts                      # Word 公式恢复（OMML→LaTeX、内嵌图转写、老式公式对象占位）
    ├── sse.ts                            # SSE 响应封装（心跳/异常）
    ├── image.ts                          # 图片压缩
    ├── supabase.ts / supabase-server.ts  # 浏览器端 / 服务端客户端
    ├── logger.ts                         # 结构化日志 + HTTP 访问日志
    └── types.ts                          # 批改数据结构与 SSE 事件
```

### 数据模型（`src/db/schema.ts`）

| 表 | 用途 | 关键列 |
|----|------|--------|
| `app_profiles` | 账号档案与角色 | `user_id`(PK)、`role`(teacher/student)、`role_source`、`cxid`、`realname`、`student_no` |
| `students` | 教师的学生名单（师生绑定），**一个学生在一门课下占一行** | `teacher_id`、`student_no`、`student_name`、`user_id`(认领后写入)、`source`(manual/class)、`class_name`、`course_id`(非空，空串表示未指定课程)、`course_name`、`course_left`（已随班级结课退出，`true` 的学生不再收到该课程作业）、`joined_at`（加入课程时间，此前发布的作业对他不可见；加回课程时刷新）、唯一键 `(teacher_id, course_id, student_no)` |
| `teacher_courses` | **班级**结课状态（课程与班级都由 `students` 聚合，这张表只存状态） | `teacher_id`、`course_key`（学习通 `courseId`，手填课程为 `name:<课程名>` 或 `manual:<课程名>`）、`course_name`、`class_name`（空串表示该课程下「未分班」的那批学生）、`first_seen_at`（班级首次导入学生时间，6 个月自动结课的起算点）、`closed_at`（非空即已结课）、`auto_closed`（是否到期自动结课），唯一键 `(teacher_id, course_key, class_name)` |
| `assignments` | 教师发布的作业（题目与参考答案分离存储） | `teacher_id`、`title`、`description`、`question_text`（题目文本，支持 `$LaTeX$`）、`question_file_ids`（题目文档 ID）、`answer_text`（参考答案文本）、`answer_file_ids`（参考答案文档 ID）、`start_at`（默认发布时刻）、`due_at`（默认开始 +24h）、`allow_resubmit`（是否允许学生覆盖提交重做，默认 `false`）、`allow_late`（是否开放补交）、`image_only`（是否只接收图片作答，默认 `false`） |
| `submissions` | 学生的提交与批改结果 | `assignment_id`、`student_id`、`student_no/name`、`image_file_ids`、`document_file_ids`（PDF/Word）、`answer_text`（文字作答，可含公式）、`status`、`total_questions`、`correct_count`、`earned_score`、`full_score`、`recognized`、`grading`、`duration_ms`，唯一键 `(assignment_id, student_id)`；`recognized_packed`/`grading_packed`/`answer_text_packed` 存放同名字段的 gzip+base64 版本（见 `src/lib/submission-codec.ts`） |
| `submission_returns` | 打回记录：老师打回后那份（多半没识别出的）提交会被直接删除，等于这次没交，这里留一条痕迹让学生端看到「被打回、请重做」 | `assignment_id`、`student_id`、`teacher_id`、`note`（打回原因）、`cleared_at`（学生重新提交后清空，非空即提示已消化） |
| `grading_reports` | 历史表（已弃用，代码不再读写） | — |

- 所有业务表启用 RLS：学生只能读写自己的提交；教师只能看到自己发布作业下的提交与自己名下的名单。
- 学生关联链路（零输入优先）：应用只能从学习通拿到 `realname` + `cxid`，拿不到学号，因此 `POST /api/me/link` 按**姓名**匹配：
  - 命中记录的学号一致（同一学生在同一老师多门课程下的名单行）→ 一次性全部绑定（写 `user_id`），学生端即可看到所有班级；
  - 同名但学号不同（确实是不同学生）→ 返回候选列表，由学生选择后带 `studentId` 再次调用完成绑定；
  - `GET /api/me` 的 `teachers` 按教师聚合，返回该教师下全部 `classNames` 与 `courses`，前端展示多个班级时不得只取首条；
  - 兜底仍保留 `POST /api/me/bind`（学号关联），供姓名匹配不到时手动输入学号。
  - `app_profiles.student_no` 因此是可选项；`GET /api/me` 返回 `teachers`（已关联教师列表）供前端切换。
- 迁移文件：`drizzle/0001_*.sql`（建表 + RLS + GRANT）、`drizzle/0002_*.sql`（学生绑定策略增量）、`drizzle/0003_*.sql`（作业时间窗 `start_at` 与学生文档/文字作答列）、`drizzle/0004_*.sql`（题目/参考答案分离列）、`drizzle/0005_*.sql`（学生读关联教师档案策略）、`drizzle/0006_*.sql`（学生按姓名读未认领名单策略）、`drizzle/0007_*.sql`（修复档案策略递归）、`drizzle/0008_*.sql`（作业挂课程列）、`drizzle/0009_*.sql`（名单唯一键改为 `teacher_id + course_id + student_no`，`course_id` 归一为空串）、`drizzle/0010_assignment_allow_resubmit.sql`（作业「允许重新提交」开关）、`drizzle/0011_assignment_image_only.sql`（作业「只接收图片作答」开关）；之后的时间窗/补交/打回等增量均以手写 SQL 通过 `db_execute` 落地（含 `assignments.allow_late`、`assignments.ended_at`、`submissions.is_late`、`submissions.image_rotation_fixed`、`submission_returns` 表与「教师可删本作业提交」策略）。
- **提交状态机**：`grading`（批改中）→ `graded`（已完成）；照片模糊/识别不出时不再报错，而是落 `needs_review`（已收下、原图转老师人工确认，教师可在列表里直接看到学生原图并 `PATCH` 补分或打回），这类学生在教师端「已提交学生」列表里排最上面，作业卡片上也会提示「N 份照片没识别出」；教师打回时**直接删除该条提交记录**（等于学生这次没交），同时写一条 `submission_returns` 留痕，学生端作业卡片据此显示「老师打回了这份作业，请重做后重新提交」，重新提交成功后 `cleared_at` 被清空。
- **补交标记（`is_late`）**：写入时 `pastDue || assignments.allow_late == true`；读取时（`GET /api/assignments`、`GET /api/assignments/[id]`）再按 `row.is_late || assignment.allow_late` 重算，保证「开放过补交的作业」里收到的提交在两端都显示「补交」（含这段逻辑之前的历史记录）。老师打回要求重做的（存在未清除的 `submission_returns`）不算补交，且不受截止闸门限制。
- **打回即未交**：`status = 'returned'` 的历史记录在两个列表接口里一律过滤掉，不计入提交数、不占名单，教师端按「未提交」处理，学生端可重新提交。
- **批次隔离（防批改串题）**：`submissions.recognized` / `grading` 内写 `assignmentId` 指纹，读取时用 `sameBatch()`（`src/lib/submission-codec.ts`）校验，与本作业不一致直接丢弃，历史数据无指纹按同批次处理；`GET /api/assignments`、`GET /api/assignments/[id]`、`GET /api/submissions/[id]` 三处均已接入。教师端 `assignment-analysis.tsx` 切换作业时清空 detail / opened / 逐题 / 错因 / 筛选 / 相似度 / 对比状态，`load` 带 `cancelled` 信号，`openSubmission` 校验提交归属作业。
- **识别题号对齐本次作业**：照片识别把本次作业题号清单（`resolveQuestionPlan`）随 prompt 发给模型，题号必须落在清单内；识别结果再按 `matchPlanNo` 归一；整份题号与清单零交集时按「识别不出」转教师人工确认，绝不拿本次参考答案硬批别的作业。
- **题干只取本次作业原文（防「题目与作答说反」）**：识别阶段仍会转写学生照片里的题干，但批改前一律用 `applyAssignmentStems`（`src/lib/assignment-match.ts`）把每题 `stem` 换成本次作业原文里对应题号的段落（`parseQuestionSegments` 按题号切段）；教师原文里没有该题号时题干留空，绝不用学生抄的题冒充本次作业。`buildGradingPrompt` 同步把两处标注固定成「题干（本次作业第 N 题原文，唯一依据）」与「学生作答（学生这次提交的转写原文）」，并在提示词里明令禁止写出「本题题干要求计算行列式 D，学生作答内容为计算机网络子网划分」这类把题干与作答对调的表述。
- **提交内容与本次作业不符 → 直接逐题 0 分（不进批改模型）**：识别完成后 `judgeAssignmentMatch`（一次低温小模型调用，与后续流程并行）判定这份提交是否属于本次作业。只有明确属于另一门课程或另一个知识领域才判不相关；书写差异、跳步、题号写乱、只做了部分题、答案写错一律判相关，核验异常也按相关处理（绝不因核验失败把学生判 0 分）。判不相关时不调用批改模型，直接 `buildZeroGrading` 按本次作业题目清单逐题 0 分，并写明「学生提交的是『线性代数 行列式计算』，与本次作业『计算机网络 子网划分』不是同一份」。
- **教师重新批改（修复历史错乱）**：`POST /api/submissions/grade` 支持 `submissionId` 走「教师代批」：先校验 `assignments.teacher_id === 当前登录用户`，再用原提交的 `student_id` 作为身份、原提交的 `image_file_ids` / `document_file_ids` / `answer_text`（`answer_text_packed` 解包）作为材料重跑全套识别与批改并覆盖记录；跳过「每人只能交一次」与结束/截止闸门，`is_late` 沿用原记录（不会因为现在已过截止就把正常提交改成补交）。前端入口在「学生个人分析」弹窗的给分/打回按钮旁（`handleRegrade`，SSE 流式，完成后刷新详情与列表）。

- **打回通知可视化**：打回时发学习通站内信（`src/lib/notify.ts`），正文带 `files_url` 图标（`public/notice-return.png`，由 `appNoticeIconUrl()` 用 `CODER_PROJECTS_DOMAIN` 拼绝对地址）+ 末尾附 `/?assignment=<id>` 直达链接；图片挂不上自动降级纯文本重发。学生端首次加载按 `?assignment=` 选中该作业。
- **学生端上传区**：已有照片时由 `upload-pad.tsx` 直接在上传区域内铺九宫格缩略图（覆盖原「把作业照片拖到这里」提示文字），按钮保留在下方继续添加。
- 作业时间窗约定：`start_at` 默认发布时刻；`due_at` 未指定时取 `start_at + 24h`（前端弹窗默认值、后端兜底一致）。
- **题目数量识别规则**（`src/lib/question-plan.ts` 的 `resolveQuestionPlan`，识别 prompt 同步约束）：只有行首的「1.」「2、」「3．」这类阿拉伯数字 + 点/顿号才算一道题；「(1)」「（1）」「1)」这类括号编号是题目里的小题，不单独计入题目数量，识别阶段必须把它们合并进所属大题的作答里；题目里完全没有这类编号时，整份作业按 1 道题算。分值规则（`parseQuestionPlan` / `resolveQuestionPlan` / `findTotalScore`）：题目里写了分数就一律按写的分数算，每道题按「本题题号行 → 下一题题号行之前」整段扫分值，写在题干末尾、跨多行也能读到；逐小题标分「(1)（5 分）(2)（5 分）」会相加作为该题满分；只有整份作业一点分数都没写时，才用默认总分（卷面说明里写了「满分 60 分」就按 60，没写才是 100 分）按题数均摊；部分题写了分值、部分没写时，已写分值原样保留，没写的优先按「整卷总分 − 已写之和」均摊，卷面没写总分时用已写分值的众数补齐，绝不用默认值覆盖已写分值。逐题统计（`GET /api/assignments/[id]` 的 `questions`）用 `matchPlanNo` 把识别出的题号归到大题，同一学生的多个小题合并成一条作答记录。
- **小题分层批改与统计**（`GradedItem.sub_items`，`src/lib/grading.ts` 的 `normalizeSubItems` / `scaleSubItems`）：一道大题里有「(1)（2）①」这类小题时，`sub_items` 每个小题一条（`no` 统一写成 `(1)` 形式），每个小题同样按步骤给分；小题 `full_score` 之和必须等于大题 `full_score`，小题 `score` 之和必须等于大题 `score`；题目里没有小题时 `sub_items` 为空数组。`GET /api/assignments/[id]` 的 `questions[].subQuestions` 是小题维度的独立统计（已交人数、提交率、平均得分率、错因占比、作答学生名单），口径与大题一致；前端逐题卡片展示各小题得分率，提交名单弹窗可在「整题 / 各小题」之间切换，`ResultPanel` 在题卡展开区列出小题得分明细。
- **只接收图片作答**（`assignments.image_only`）：发布弹窗「只接收图片作答」开关写入；学生端 `SubmissionGrader` 收 `imageOnly` 后只保留拍照/选图入口，隐藏文档与文字作答；`POST /api/submissions/grade` 在作业开启该开关时对 `documentFileIds` / `answerText` 直接返回 400，前端不能绕过。
- 题目/答案分离约定：`question_text` + `question_file_ids` 是题目本体；`answer_text` + `answer_file_ids` 是教师参考答案。发布时上传的文档由服务端 `src/lib/documents.ts` 解析出文本后落库，二者在批改时一并作为依据送给模型。
- **参考答案可见性**：`GET /api/assignments`、`GET /api/assignments/[id]` 对学生侧做截止时间闸门——`now < due_at` 时响应中剔除 `answer_text` / `answer_file_ids`，截止后才返回；教师侧始终可见。前端不得自行缓存答案内容。
- **班级结课**（`src/lib/course-close.ts`）：课程与班级都没有独立业务表，结课状态放 `teacher_courses`，粒度是「课程 + 班级」——`courseKey` 与 `students.course_id` 对齐（手填课程为 `manual:<课程名>`，无 id 时退化 `name:<课程名>`），`class_name` 对应 `students.class_name`（空串表示该课「未分班」那批学生）。自动结课是**懒执行**：没有定时任务，`loadCourseStates()` 在每次读课程列表时检查「`first_seen_at` + 6 个月是否已到期」，到期就写 `closed_at` 并 `auto_closed=true`，同时把该班级学生置 `students.course_left=true`。学生端 `GET /api/assignments` 用同一口径（`autoCloseAt(first_seen_at)` + `course_left`）判断：结课班级不再下发新作业，但已交过的作业保留可查成绩、被打回也能重做。教师可手动结课 / 重新开放某个班级（`POST /api/courses`，带 `className`；reopen 会把 `first_seen_at` 重置为当前时间，避免已满 6 个月的班级被自动结课立刻关掉），也能对**单个学生**单独结课 / 加回（`PATCH /api/students` 的 `inCourse=false/true`，或 `PUT /api/courses`；加回会刷新 `joined_at`）。**班级结课与个人结课互不影响**：加回某名学生不会重开班级，班级仍是已结课；`course_left` 三态口径是「`true`=已结课、`false`=教师明确加回（照常收作业）、`null`=老数据回落班级结课 / 到期自动结课」，学生端 `GET /api/assignments` 按这个口径判可见性。前端「学生管理」里，未结课学生行右侧有锁形「单独结课」按钮（确认弹窗），已结课学生行有「加回课程」按钮；分组头在班级开放但仍有学生已结课时显示「N 人已结课」。「未指定课程」分组（`name:`）不支持班级结课。
- **新学生可见性**：`students.joined_at` 记录加入课程时间；`GET /api/assignments` 对学生隐藏「`created_at` 早于自己 `joined_at`」且未提交过的作业，教师端应提交人数同样把这类学生和 `course_left=true` 的学生排除在分母外。存量学生 `joined_at` 已回填为 `created_at`，升级前发布的作业照常可见。

### 接口清单

| Method | Path | 说明 |
|--------|------|------|
| GET | `/api/me` | 当前账号档案（角色、学号）+ 已关联教师列表 `teachers` |
| POST | `/api/me` | 上报/更新角色与姓名（`roleSource=chaoxing\|manual\|profile-sync`） |
| POST | `/api/me/link` | 学生按姓名自动关联教师名单（GET 取候选，POST 可带 `studentId` 确认） |
| POST | `/api/me/bind` | 学生用学号关联教师名单（姓名匹配不到时的兜底） |
| GET | `/api/students` | 教师名下学生名单（含 `course_left` 结课退出标记、`joined_at` 加入时间） |
| GET | `/api/courses` | 教师已导入学生覆盖的课程清单（课程名 / 人数 / 班级数），每门课带 `classes[]` 班级级结课状态（`closed` / `autoClosed` / `autoCloseAt`）；每次读取顺带执行「班级首次导入满 6 个月自动结课」 |
| POST | `/api/courses` | 班级结课 / 重新开放：`{ courseKey, className?, action: 'close' \| 'reopen' }`，结课时把该班级学生置 `course_left=true`，同课程其它班级不受影响 |
| PUT | `/api/courses` | 把某个学生加回课程：`{ studentId }`，`course_left=false` 并刷新 `joined_at`（此前发布的作业仍不可见） |
| POST | `/api/students` | 添加/导入学生（按 `teacher_id + course_id + student_no` 去重覆盖，未指定课程时 `course_id` 落空串） |
| PATCH | `/api/students` | 把学生加回课程 / 调整课程归属：`{ id, inCourse?, courseId?, courseName?, className? }`，已结课学生也能被单独加回 |
| DELETE | `/api/students?id=` | 从名单移除（不影响历史提交） |
| GET | `/api/assignments` | 教师：自己发布的作业+提交统计；学生：可见作业+我的提交 |
| POST | `/api/assignments` | 发布作业（教师） |
| POST | `/api/assignments/recognize` | **上传即识别**（教师）：`{ questionFileIds, answerFileIds }` → `{ questions, questionText, answerText, answerUnmatched, plan }`，只识别不落库；两者至少要有一个，只传答案时按答案题号切题、题干返回空串（老师在弹窗里手输题干）。前端在 `UploadPad` 选完题目/答案文档后立即调用，改选或删档会 abort 旧请求重新识别（`runRecognize` + `recognizeAbortRef`），发布成功后清空识别结果 |
| GET | `/api/assignments/[id]` | 教师：整体分析+提交名单+名单人数；学生：我的提交 |
| DELETE | `/api/assignments/[id]` | 撤销作业（连带提交） |
| POST | `/api/submissions/grade` | SSE：识别（照片 / 文档 / 文字作答）→ 逐题审阅 → 评分入库（同作业重复提交覆盖） |
| GET | `/api/submissions/[id]` | 单份提交详情（教师或本人） |
| PATCH | `/api/submissions/[id]` | 老师人工干预：`action=score`（人工给分，照片模糊时用）/ `action=return`（打回：删除该条提交记录 + 写 `submission_returns` 留痕，学生端提示重做）/ `action=rotate`（纠正照片方向） |
| POST | `/api/upload` | 上传作业照片（≤8MB）或文档 PDF/Word（≤25MB），返回 `fileId` 与 `kind` |
| POST | `/api/assignments/[id]/reparse` | 重新解析题目/答案文档（含公式识别），更新 `question_text` |
| GET | `/api/assignments/[id]/similarity` | 作业相似度（仅任课教师）：把本次提交两两比对，返回相似度 ≥70% 的组合、雷同题号与每人「最像谁」，算法在 `src/lib/similarity.ts`。前端入口是「已提交学生」筛选按钮组里的「相似作业」标签（与 全部/待确认/补交/满分 同级，点击时按需计算），点开后内联列出「与某某同学作业相似」，点一行打开两人原卷并排对比（`ScrollZoomImage`） |
| GET | `/api/files/[fileId]` | 文件服务端代理（`?download=1` 走附件下载，跨域 fetch 可用；无效 id 返回 404） |

### 开发要点

- **鉴权**：服务端统一读 `x-sandbox-authorization`（平台 Nginx 会重命名前端 `Authorization`），`authorization` 头到达服务端恒为空。业务接口一律走后端 Route Handler，不与浏览器直连业务表冲突。
- **SSE 事件**：`stage`（阶段状态）/ `recognized`（识别结果）/ `delta`（增量文本）/ `grading`（批改结构）/ `report`（落库记录）/ `save_failed`（批改完成但入档失败，前端用已下发的 grading 兜底计分）/ `error` / `done`；格式固定 `data: {json}\n\n`，前端用 `consumeSse` 解析。
- **长文本入库必须走 packed 列**：`recognized`/`grading`/`answer_text` 一律用 `packJson`/`packText` 压缩成 base64 再写库，读取统一用 `decodeSubmissionRow`（优先解包，历史明文兜底）。原因：公网网关（tengine）会把 LaTeX 中的 `${`、`\\frac` 等序列误判为注入并返回 403 HTML，明文写入会稳定失败。
- **批改链路的模型调用只在服务端**（`LLMClient`），浏览器不接触密钥；模型提示词统一在 `src/lib/grading.ts`，大学数学语境。
- **粘贴公式不能丢**：Word / PDF / 网页复制来的题目里，数学字母常是 Unicode 数学斜体（𝑥、𝑛、𝐴，U+1D400 起），直接粘贴后字体缺字形，页面上等于空白。两端 `Textarea` 都必须挂 `onPaste` 走 `readPastedPayload`（`src/lib/paste-math.ts`）：纯文本优先，`normalizePastedMath` 把数学字母/数字还原成 ASCII、同形符号（−、×、÷、不间断空格、零宽字符）换成常规字符、压缩空行；纯文本为空时从 `text/html` 抽文字（先删 `style`/`script`/`xml`/`head` 再取文本），并置 `formulaAsImage` 提示公式是图片对象、需老师改写。粘贴内容统一先过 `stripStyleNoise`：Word/网页带来的 `<style>`、`<script>`、`<xml>`、`<!--[if mso]>` 条件注释、`p.MsoNormal{...}` 整块 CSS 与 `mso-*`/`margin:` 等纯声明行全部剥掉，含中文的正文行一律不动；`text/plain` 若本身就是 HTML 片段也走同一套抽取。清洗后为空即视为「只剩样式代码或公式图片」，只提示老师改写，绝不把 CSS 粘进输入框。
- **上传即识别 + 文档/手输二选一**：发布作业不再等点击发布才解析文档——`handleUploadDocs` 选完文档即调 `/api/assignments/recognize`，识别结果按题号填进 `questionDrafts`（`{ no, text, answer }`）。弹窗布局（桌面端尽量压成几行）：`DialogHeader` → 课程 / 作业标题两列 → 时间行（开始时间 | 截止时间 | 「允许重新提交」「只接收图片作答」两个开关同排）→「上传题目 / 上传答案」（`DocPicker` 并排，右侧一行提示，识别进度与「中断识别」紧随其后）→「题目与答案」。**题目与答案可单独上传**：只传答案时 `runRecognize` 仍会调识别接口，后端按答案里的题号切出题目位、题干留空；先传答案再补题目（或反过来）会自动重新识别合并。**按字段决定展示**：`questionDocs.length > 0` 且该题有题干时用 `MathText` 渲染 + 「修改 / 完成修改」切成 `Textarea`（`draftEditField` 只允许一块处于编辑态），否则（没传题目文档、或这题没识别出题干）直接就是输入框；答案同理按 `answerDocs.length` 与 `answer.trim()` 判断。改过的块打 `editedText` / `editedAnswer` 标记并显示「已修改」。**总题数**：手输模式顶部有「总题数」数字输入（1~50）与「添加一题」，改题数按 `applyTotalCount` 多退少补、题号连续；文档模式下题数由识别结果决定并只读展示「共 N 题 · 识别自文档」，`runRecognize` 成功后同步 `setTotalCount`。识别不到题时留一条空题由老师手写。答案按题号挂到对应题目（`pairQuestions`，`src/lib/question-marks.ts`），未匹配到题号的答案单独提示。改选/删档会 abort 上一轮请求（可中断、可重传）。发布时用录入/识别内容合成 `questionText`（`N. 题干`）与 `answerText`（`N. 答案`）提交，题目原文一律保留，不再让模型重写题干；逐题答案已覆盖每一道有题干的题时 `answerDocText` 传空，参考答案只用逐题答案，避免识别原文与修改内容混用。
- **学生端不铺题目**：作业页顶部不再平铺整份题目原文（`description` 里的题单已删除），只保留「选择题目 · 一次作答一题」的题号条与当前题题干，作答区由 `UploadPad` 的 `perQuestion` 渲染当前题。
- **学生逐题作答**：`GET /api/assignments` 的 `question_text` 用 `parseQuestionSegments` 切成题目清单后，学生端把 `questionItems` 传给 `SubmissionGrader` → `UploadPad`，一题一个输入框（题号 + 题干摘要）；提交时按 `1. xxx` 格式拼回带题号的 `answerText`，批改侧照常按题号对齐。只有一道题或切不出题号时退回单个文字输入框。
- **教师端按题分析**：`assignment-analysis.tsx` 顶部有「总览 / 第 N 题」视图切换——总览是整份作业（分数分布、逐题平均得分率、共性错因、提交名单），点某个题号只显示这一题（题干正文用 `parseQuestionSegments` 的原文并 `stripHeadNo` 剥掉行首编号，避免和界面上的「第 N 题」重复；同屏给本题满分、已交/应交、提交率、平均得分率、小题统计、本题共性错因（带百分比条）、已交名单（点学生按 `student_id` 找到对应提交打开批改详情）与未交名单。错因比例的分母是本题答错人数，不是全班人数）。总览只放整份作业的统计（提交情况、逐题平均得分率、得分分布、逐题共性错因、已提交学生与筛选按钮），**不再平铺题目原文和参考答案**；题目与答案只在单题视图出现（题干下接「本题参考答案」，由 `answer.text` 按题号切开）。单题视图的「本题总分」必须取 `detail.questionPlan` 里这道题自己的分值，不能用 `overall.questions[].fullScore`——后者是按整卷满分折算过的统计值（会把 20 分的题显示成 18.7 分）；本题得分分布、最高/最低/平均分都按本题总分算。点总览里的逐题卡片会直接切到该题视图（`setQuestionView`），单选「总览」按钮回到整份作业。
- **题号不重复写**：识别与组装两处都必须先剥题号再拼题号——`question-marks.ts` 的 `splitByMajorNo`/`pairQuestions` 负责按行首主编号（`1.`/`2、`/`第N题`）切题目与答案并剥掉编号，`question-plan.ts` 的 `parseQuestionSegments` 对外只用剥好的正文。任何地方拼 `N. 题干` 前都要确认正文不带行首编号，否则会输出「2. 2. xxx」。
- **数学公式**统一用 `math-text.tsx`（KaTeX）渲染，禁止把原始 LaTeX 直接塞进 JSX 文本。老师/学生手写公式不必背语法：`components/formula-pad.tsx` 的 `FormulaEditor` 是仿学习通的弹窗编辑器（顶部页签切换分类：基础 / 符号 / 希腊字母 / 微积分 / 线代 / 结构，下面是符号网格，底部是 LaTeX 编辑区 + 实时 KaTeX 预览 + 「取消 / 确定」）。点输入框上方的「插入公式」按钮打开，调用前必须先把光标位置记进 `formulaCaretRef`（`{ no, field }` 或 `{ no }`），确定时把编辑区内容包成 `$...$` 写回该光标处；片段里的 `#` 是插入后的光标位，插入时去掉 `#` 并把光标落在那里；光标已在 `$...$` 内就不再重复包一层 `$`。接入点：教师端题目/答案 `Textarea`（`textAreaRef` / `answerAreaRef` + `openFormula(no, field)`）、学生端 `UploadPad` 的按题作答与单个文字框（`itemAreaRefs` + `singleAreaRef` + `openFormula(no)`）。输入框下方在被写进 `$` 时给一条实时 `MathText` 预览（标「预览」），所见即所得。
- **红框标注**：识别阶段（`RECOGNITION_SYSTEM_PROMPT`）要求模型给出每题 `region`（相对整图的 0~1 比例坐标，多图用 `image_index`）；批改后 `normalizeGrading` 把 `question.region` 兜底写入错题的 `error_region`，`result-panel.tsx` 的 `RegionPreview` 在原图上按百分比叠红框。坐标拿不到就不画框，禁止编造。
- **文档公式解析**：PDF 文本层丢公式（行列式/矩阵变成空句号）时由 `pdf-vision.ts` 渲染页面走视觉转写；Word 原生公式（OMML）由 `docx-math.ts` 转 LaTeX，内嵌图片走视觉转写。老式 Equation 3.0 / MathType 对象（`word/embeddings/oleObjectN.bin`）由 `mtef.ts` 解析 MTEF 记录流取出文本与矩阵片段，再统一交给模型结合题干重建成规范 LaTeX（`vmatrix`/`pmatrix`、上下标、负号）；模型失败时退回 `formulaToLatex` 机械拼接，仍缺内容的以【公式未识别】+ 文末说明占位，禁止静默留空白。注意 MTEF 前 28 字节是 OLE 流头，必须跳过，否则会被误读成矩阵。解析结果统一规范化为 `$LaTeX$`。
- **日志**：`logger.ts` 输出结构化 JSON 到 stdout（级别取自 `LOG_LEVEL`，默认 `debug`），`withApiLogging` 统一记录 method/pathname/status/durationMs 并透出堆栈。前端问题优先 `console.log`，服务端问题优先 `app.log`。
