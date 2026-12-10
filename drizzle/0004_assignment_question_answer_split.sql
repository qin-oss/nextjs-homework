-- 作业题目与参考答案分离：题目支持文档上传 + 解析正文，答案单独存储（仅批改用，到期后对学生公开）
ALTER TABLE "assignments" ADD COLUMN IF NOT EXISTS "question_file_ids" text[] DEFAULT '{}'::text[] NOT NULL;
ALTER TABLE "assignments" ADD COLUMN IF NOT EXISTS "question_text" text;
ALTER TABLE "assignments" ADD COLUMN IF NOT EXISTS "answer_text" text;
ALTER TABLE "assignments" ADD COLUMN IF NOT EXISTS "answer_file_ids" text[] DEFAULT '{}'::text[] NOT NULL;

-- === managed grants ===
REVOKE ALL ON TABLE assignments FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE assignments TO authenticated;
