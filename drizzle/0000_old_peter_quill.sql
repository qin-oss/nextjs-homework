CREATE TABLE "grading_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"subject" text DEFAULT '数学' NOT NULL,
	"grade_level" text,
	"image_file_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"total_questions" integer DEFAULT 0 NOT NULL,
	"correct_count" integer DEFAULT 0 NOT NULL,
	"earned_score" numeric(7, 2),
	"full_score" numeric(7, 2),
	"recognized" jsonb,
	"grading" jsonb,
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "grading_reports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "grading_reports_created_at_idx" ON "grading_reports" USING btree ("created_at");--> statement-breakpoint
CREATE POLICY "grading_reports_read" ON "grading_reports" AS PERMISSIVE FOR SELECT TO "anon", "authenticated" USING (true);--> statement-breakpoint
CREATE POLICY "grading_reports_insert" ON "grading_reports" AS PERMISSIVE FOR INSERT TO "anon", "authenticated" WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "grading_reports_update" ON "grading_reports" AS PERMISSIVE FOR UPDATE TO "anon", "authenticated" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "grading_reports_delete" ON "grading_reports" AS PERMISSIVE FOR DELETE TO "anon", "authenticated" USING (true);
--> statement-breakpoint
-- === managed grants ===
REVOKE ALL ON TABLE "grading_reports" FROM anon, authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "grading_reports" TO anon, authenticated;
