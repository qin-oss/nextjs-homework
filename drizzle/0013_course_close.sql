-- 课程结课
-- teacher_courses：记录教师课程的结课状态（课程本身仍由 students.course_id / course_name 聚合）
-- students.course_left：结课时把该课程学生标记为「已随课程结课退出」，教师可再单独把某个学生加回课程

CREATE TABLE IF NOT EXISTS "teacher_courses" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "teacher_id" uuid DEFAULT auth.uid() NOT NULL,
  "course_key" text NOT NULL,
  "course_name" text,
  "first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
  "closed_at" timestamp with time zone,
  "auto_closed" boolean DEFAULT false NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "teacher_courses_teacher_key" UNIQUE("teacher_id","course_key")
);

ALTER TABLE "students" ADD COLUMN IF NOT EXISTS "course_left" boolean DEFAULT false NOT NULL;

CREATE INDEX IF NOT EXISTS "teacher_courses_teacher_idx" ON "teacher_courses" USING btree ("teacher_id");

ALTER TABLE "teacher_courses" ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = current_schema()
      AND tablename = 'teacher_courses'
      AND policyname = 'teacher_courses_teacher_all'
  ) THEN
    EXECUTE 'CREATE POLICY "teacher_courses_teacher_all" ON "teacher_courses" FOR ALL TO authenticated USING ((SELECT auth.uid()) = teacher_id) WITH CHECK ((SELECT auth.uid()) = teacher_id)';
  END IF;
END $$;

-- === managed grants ===
REVOKE ALL ON TABLE "teacher_courses" FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "teacher_courses" TO authenticated;
