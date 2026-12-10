-- 班级结课（结课粒度从「课程」细化到「班级」）+ 学生加入时间
--
-- 1) students.joined_at：学生进入名单的时间，新加入的学生看不到此前已发布的作业；
--    教师单独把学生加回课程时会刷新这个时间。
-- 2) teacher_courses.class_name：结课记录带上班级；空串表示该课程下「未分班」的那批学生。
--    唯一键从 (teacher_id, course_key) 改为 (teacher_id, course_key, class_name)。
-- 3) 历史数据迁移：上一版是课程级结课，这里把已结课课程展开成该课程下每个实际班级各一条，
--    保证升级后这些班级仍然是结课状态。

ALTER TABLE "students" ADD COLUMN IF NOT EXISTS "joined_at" timestamp with time zone DEFAULT now() NOT NULL;

ALTER TABLE "teacher_courses" ADD COLUMN IF NOT EXISTS "class_name" text NOT NULL DEFAULT '';

ALTER TABLE "teacher_courses" DROP CONSTRAINT IF EXISTS "teacher_courses_teacher_key";

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'teacher_courses_teacher_class_key'
      AND conrelid = 'teacher_courses'::regclass
  ) THEN
    ALTER TABLE "teacher_courses"
      ADD CONSTRAINT "teacher_courses_teacher_class_key"
      UNIQUE ("teacher_id", "course_key", "class_name");
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "teacher_courses_teacher_idx" ON "teacher_courses" USING btree ("teacher_id");

INSERT INTO "teacher_courses"
  ("teacher_id", "course_key", "course_name", "class_name", "first_seen_at", "closed_at", "auto_closed")
SELECT
  tc."teacher_id",
  tc."course_key",
  tc."course_name",
  COALESCE(s."class_name", ''),
  tc."first_seen_at",
  tc."closed_at",
  tc."auto_closed"
FROM "teacher_courses" tc
JOIN "students" s
  ON s."teacher_id" = tc."teacher_id"
  AND (
    (tc."course_key" NOT LIKE 'name:%' AND s."course_id" = tc."course_key")
    OR (tc."course_key" LIKE 'name:%' AND COALESCE(s."course_name", '') = substring(tc."course_key" FROM 6))
  )
WHERE tc."class_name" = '' AND tc."closed_at" IS NOT NULL
GROUP BY
  tc."teacher_id",
  tc."course_key",
  tc."course_name",
  COALESCE(s."class_name", ''),
  tc."first_seen_at",
  tc."closed_at",
  tc."auto_closed"
ON CONFLICT ("teacher_id", "course_key", "class_name") DO NOTHING;


-- === managed grants ===
REVOKE ALL ON TABLE "teacher_courses" FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "teacher_courses" TO authenticated;
