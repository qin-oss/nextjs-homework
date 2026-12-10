-- 学生名单唯一键：teacher_id + course_id + student_no
-- 背景：原先唯一键只有 (teacher_id, student_no)，同一学生在同一教师的两门课程下导入会互相覆盖，
-- 表现为「导入新班级后旧班级消失」「学生端只剩最新的一个班级」。改为带上 course_id 后，
-- 同一学生在不同课程下各占一行，课程与班级列表可并存。
-- course_id 归一为空串而不是 NULL：PostgreSQL 中 NULL 不参与唯一约束，空串才能保证唯一性生效。

UPDATE "students" SET "course_id" = '' WHERE "course_id" IS NULL;--> statement-breakpoint

ALTER TABLE "students" ALTER COLUMN "course_id" SET DEFAULT '';--> statement-breakpoint

ALTER TABLE "students" ALTER COLUMN "course_id" SET NOT NULL;--> statement-breakpoint

ALTER TABLE "students" DROP CONSTRAINT IF EXISTS "students_teacher_no_key";--> statement-breakpoint

ALTER TABLE "students" ADD CONSTRAINT "students_teacher_course_no_key" UNIQUE("teacher_id","course_id","student_no");
