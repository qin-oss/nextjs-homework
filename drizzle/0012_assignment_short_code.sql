-- 作业短码：站内信里给学生一个短链接入口（?a=abc123），避免消息里出现整串 UUID
ALTER TABLE assignments ADD COLUMN IF NOT EXISTS short_code text;

CREATE UNIQUE INDEX IF NOT EXISTS assignments_short_code_key
  ON assignments (short_code)
  WHERE short_code IS NOT NULL;

-- 历史作业回填：取 id 的 md5 前 6 位，碰撞概率极低；少量碰撞由后端重试兜底
UPDATE assignments
   SET short_code = substr(md5(id::text), 1, 6)
 WHERE short_code IS NULL;
