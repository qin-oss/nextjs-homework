-- 修复 RLS 无限递归：app_profiles 的「学生可读关联教师档案」策略需要 EXISTS(SELECT FROM students)，
-- 而 students 的「姓名匹配 / 学号匹配」策略又需要 SELECT FROM app_profiles，
-- PostgreSQL 在策略求值时互相触发对方的 RLS，直接抛 "infinite recursion detected in policy"。
--
-- 处理方式（从一侧彻底打断环）：
-- 1) 教师姓名冗余到 students.teacher_name，学生读自己那行名单即可拿到老师姓名，无需读教师档案；
-- 2) 删除 app_profiles 跨表引用 students 的策略，app_profiles 只剩「本人读写」的纯标量策略；
-- 3) students 的姓名/学号匹配策略保留（其子查询命中的是本人档案，走 app_profiles_self_select，不再成环）。

ALTER TABLE "students" ADD COLUMN IF NOT EXISTS "teacher_name" text;

-- 回填历史行的教师姓名（迁移以高权限执行，不受 RLS 限制）
UPDATE "students" s
SET "teacher_name" = p."realname"
FROM "app_profiles" p
WHERE s."teacher_id" = p."user_id"
  AND (s."teacher_name" IS NULL OR s."teacher_name" = '');

DROP POLICY IF EXISTS "app_profiles_teacher_of_student_select" ON "app_profiles";

-- === managed grants ===
REVOKE ALL ON TABLE app_profiles FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE app_profiles TO authenticated;
REVOKE ALL ON TABLE students FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE students TO authenticated;
