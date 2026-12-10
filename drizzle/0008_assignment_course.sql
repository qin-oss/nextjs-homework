-- 课程维度：作业归属某门课程，学生名单记录所属课程；学生端据此过滤可见作业
ALTER TABLE "assignments" ADD COLUMN IF NOT EXISTS "course_id" text;
ALTER TABLE "assignments" ADD COLUMN IF NOT EXISTS "course_name" text;
ALTER TABLE "students" ADD COLUMN IF NOT EXISTS "course_name" text;

CREATE INDEX IF NOT EXISTS "assignments_course_idx" ON "assignments" ("course_id");

-- === managed grants ===
REVOKE ALL ON TABLE assignments FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE assignments TO authenticated;
REVOKE ALL ON TABLE students FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE students TO authenticated;
