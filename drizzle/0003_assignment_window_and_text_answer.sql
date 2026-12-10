-- 作业时间窗（开始/截止）与学生作答方式扩展（文档 + 文字作答）
ALTER TABLE "assignments" ADD COLUMN IF NOT EXISTS "start_at" timestamp with time zone DEFAULT now() NOT NULL;
ALTER TABLE "submissions" ADD COLUMN IF NOT EXISTS "document_file_ids" text[] DEFAULT '{}'::text[] NOT NULL;
ALTER TABLE "submissions" ADD COLUMN IF NOT EXISTS "answer_text" text;

-- === managed grants ===
REVOKE ALL ON TABLE assignments FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE assignments TO authenticated;
REVOKE ALL ON TABLE submissions FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE submissions TO authenticated;
