-- 发布作业时确定的题目分值清单：[{ no, fullScore }]
-- 批改、逐题统计、得分分布都以它为准；为空表示发布时整卷没写分值，按整卷 100 分计
ALTER TABLE "assignments" ADD COLUMN IF NOT EXISTS "question_plan" jsonb;
