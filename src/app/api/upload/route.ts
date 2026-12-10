import { NextResponse } from 'next/server';
import { StorageClient } from 'coder-coding-dev-sdk';

import { requireUser } from '@/lib/api-auth';
import { warmDocumentText } from '@/lib/documents';
import { withApiLogging } from '@/lib/logger';

export const runtime = 'nodejs';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_DOC_BYTES = 25 * 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'];
/** 大学作业常见文档格式：PDF 与 Word */
const DOC_TYPES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];

/**
 * POST /api/upload
 * 上传作业照片或作业文档到平台对象存储，返回 fileId 与 kind（image / document）。
 * 文档后续由服务端解析正文（含公式）再进入批改。
 */
export const POST = withApiLogging('upload', async (request) => {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    // 非 multipart 请求体（如空 body）解析会抛错，按参数错误处理而非服务异常
    return NextResponse.json({ error: '请以 multipart/form-data 上传文件' }, { status: 400 });
  }

  const file = form.get('file');

  if (!(file instanceof File)) {
    return NextResponse.json({ error: '缺少作业文件' }, { status: 400 });
  }
  if (file.size === 0) {
    return NextResponse.json({ error: '文件内容为空' }, { status: 400 });
  }

  const isDocument = DOC_TYPES.includes(file.type);
  const isImage = !file.type || IMAGE_TYPES.includes(file.type);

  if (!isDocument && !isImage) {
    return NextResponse.json(
      { error: '仅支持 JPG / PNG / WEBP 照片，或 PDF / Word 文档' },
      { status: 415 },
    );
  }

  const limit = isDocument ? MAX_DOC_BYTES : MAX_IMAGE_BYTES;
  if (file.size > limit) {
    return NextResponse.json(
      { error: isDocument ? '单个文档不能超过 25MB' : '单张照片不能超过 8MB' },
      { status: 413 },
    );
  }

  const storage = new StorageClient();
  const ext = isDocument ? (file.type === 'application/pdf' ? 'pdf' : 'docx') : 'jpg';
  const safeName = `homework-${Date.now()}.${ext}`;

  const uploaded = await storage.uploadFile({
    fileContent: Buffer.from(await file.arrayBuffer()),
    fileName: safeName,
    contentType: file.type || 'image/jpeg',
  });

  const info = await storage.getFile({ fileId: uploaded.fileId, expiresInSeconds: 3600 });

  // 文档上传后立刻在后台预热解析：教师填表单的时间足够跑完，发布时直接命中缓存
  if (isDocument) warmDocumentText(uploaded.fileId);

  return NextResponse.json({
    fileId: uploaded.fileId,
    fileName: uploaded.fileName,
    url: info.url,
    kind: isDocument ? 'document' : 'image',
  });
});
