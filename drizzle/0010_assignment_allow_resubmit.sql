-- 作业允许学生重新提交（教师按作业开启）
ALTER TABLE "assignments" ADD COLUMN "allow_resubmit" boolean DEFAULT false NOT NULL;

-- === managed grants ===
REVOKE ALL ON TABLE assignments FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE assignments TO authenticated;
