-- 作业新增「只接收图片作答」开关
-- 勾选后学生只能拍照/上传图片提交，不能交 PDF/Word 文档，也不能只写文字
ALTER TABLE assignments
  ADD COLUMN IF NOT EXISTS image_only boolean NOT NULL DEFAULT false;
