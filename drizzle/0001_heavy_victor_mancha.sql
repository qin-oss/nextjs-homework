CREATE TABLE "app_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid DEFAULT auth.uid() NOT NULL,
	"cxid" text,
	"realname" text,
	"role" text DEFAULT 'student' NOT NULL,
	"role_source" text,
	"student_no" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_profiles_user_id_unique" UNIQUE("user_id")
);
ALTER TABLE "app_profiles" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"teacher_id" uuid DEFAULT auth.uid() NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"due_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE "assignments" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "students" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"teacher_id" uuid DEFAULT auth.uid() NOT NULL,
	"student_no" text NOT NULL,
	"student_name" text NOT NULL,
	"user_id" uuid,
	"source" text DEFAULT 'manual' NOT NULL,
	"class_name" text,
	"course_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "students_teacher_no_key" UNIQUE("teacher_id","student_no")
);
ALTER TABLE "students" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "submissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"assignment_id" uuid NOT NULL,
	"student_id" uuid DEFAULT auth.uid() NOT NULL,
	"student_no" text,
	"student_name" text,
	"image_file_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"status" text DEFAULT 'grading' NOT NULL,
	"total_questions" integer DEFAULT 0 NOT NULL,
	"correct_count" integer DEFAULT 0 NOT NULL,
	"earned_score" numeric(7, 2),
	"full_score" numeric(7, 2),
	"recognized" jsonb,
	"grading" jsonb,
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "submissions_assignment_student_key" UNIQUE("assignment_id","student_id")
);
ALTER TABLE "submissions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_assignment_id_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "assignments"("id") ON DELETE cascade ON UPDATE no action;
CREATE INDEX "assignments_teacher_idx" ON "assignments" USING btree ("teacher_id");
CREATE INDEX "assignments_created_at_idx" ON "assignments" USING btree ("created_at");
CREATE INDEX "students_teacher_idx" ON "students" USING btree ("teacher_id");
CREATE INDEX "students_user_idx" ON "students" USING btree ("user_id");
CREATE INDEX "students_no_idx" ON "students" USING btree ("student_no");
CREATE INDEX "submissions_assignment_idx" ON "submissions" USING btree ("assignment_id");
CREATE INDEX "submissions_student_idx" ON "submissions" USING btree ("student_id");
CREATE POLICY "app_profiles_self_select" ON "app_profiles" AS PERMISSIVE FOR SELECT TO "authenticated" USING ((SELECT auth.uid()) = "app_profiles"."user_id");
CREATE POLICY "app_profiles_self_insert" ON "app_profiles" AS PERMISSIVE FOR INSERT TO "authenticated" WITH CHECK ((SELECT auth.uid()) = "app_profiles"."user_id");
CREATE POLICY "app_profiles_self_update" ON "app_profiles" AS PERMISSIVE FOR UPDATE TO "authenticated" USING ((SELECT auth.uid()) = "app_profiles"."user_id") WITH CHECK ((SELECT auth.uid()) = "app_profiles"."user_id");
CREATE POLICY "assignments_teacher_all" ON "assignments" AS PERMISSIVE FOR ALL TO "authenticated" USING ((SELECT auth.uid()) = "assignments"."teacher_id") WITH CHECK ((SELECT auth.uid()) = "assignments"."teacher_id");
CREATE POLICY "assignments_student_select" ON "assignments" AS PERMISSIVE FOR SELECT TO "authenticated" USING (EXISTS (
        SELECT 1 FROM students s
        WHERE s.user_id = (SELECT auth.uid())
          AND s.teacher_id = "assignments"."teacher_id"
      ));
CREATE POLICY "students_teacher_all" ON "students" AS PERMISSIVE FOR ALL TO "authenticated" USING ((SELECT auth.uid()) = "students"."teacher_id") WITH CHECK ((SELECT auth.uid()) = "students"."teacher_id");
CREATE POLICY "students_bound_self_select" ON "students" AS PERMISSIVE FOR SELECT TO "authenticated" USING ((SELECT auth.uid()) = "students"."user_id");
CREATE POLICY "students_bind_update" ON "students" AS PERMISSIVE FOR UPDATE TO "authenticated" USING ("students"."user_id" IS NULL) WITH CHECK ((SELECT auth.uid()) = "students"."user_id");
CREATE POLICY "submissions_read" ON "submissions" AS PERMISSIVE FOR SELECT TO "authenticated" USING ((SELECT auth.uid()) = "submissions"."student_id"
        OR EXISTS (
          SELECT 1 FROM assignments a
          WHERE a.id = "submissions"."assignment_id"
            AND a.teacher_id = (SELECT auth.uid())
        ));
CREATE POLICY "submissions_student_insert" ON "submissions" AS PERMISSIVE FOR INSERT TO "authenticated" WITH CHECK ((SELECT auth.uid()) = "submissions"."student_id");

CREATE POLICY "submissions_update" ON "submissions" AS PERMISSIVE FOR UPDATE TO "authenticated" USING ((SELECT auth.uid()) = "submissions"."student_id"
        OR EXISTS (
          SELECT 1 FROM assignments a
          WHERE a.id = "submissions"."assignment_id"
            AND a.teacher_id = (SELECT auth.uid())
        )) WITH CHECK ((SELECT auth.uid()) = "submissions"."student_id"
        OR EXISTS (
          SELECT 1 FROM assignments a
          WHERE a.id = "submissions"."assignment_id"
            AND a.teacher_id = (SELECT auth.uid())
        ));

-- === managed grants ===
REVOKE ALL ON TABLE app_profiles FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE app_profiles TO authenticated;

REVOKE ALL ON TABLE students FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE students TO authenticated;

REVOKE ALL ON TABLE assignments FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE assignments TO authenticated;

REVOKE ALL ON TABLE submissions FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE submissions TO authenticated;