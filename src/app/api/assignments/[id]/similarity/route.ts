import { NextResponse } from 'next/server';

import { dbError, requireUser } from '@/lib/api-auth';
import { log, withApiLogging } from '@/lib/logger';
import { decodeSubmissionRow, type PackedRow } from '@/lib/submission-codec';
import {
  buildAnswerSheet,
  compareSheets,
  isNotable,
  MEDIUM_SIMILARITY,
  sortByDanger,
} from '@/lib/similarity';
import type { GradingPayload, RecognitionPayload } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 两两比较的结果上限：一个班几十人，避免返回体过大 */
const MAX_PAIRS = 60;

interface SubmissionRow extends PackedRow {
  id: string;
  student_id: string;
  student_name: string | null;
  student_no: string | null;
  status: string;
  earned_score: string | null;
  full_score: string | null;
  image_file_ids: string[] | null;
  recognized?: RecognitionPayload | null;
  grading?: GradingPayload | null;
}

interface SimilarityParty {
  id: string;
  studentId: string;
  name: string;
  no: string | null;
  earned: number | null;
  full: number | null;
  /** 这份作业里与该同学高度一致的题号 */
  sharedQuestions: string[];
}

interface SimilarityPair {
  similarity: number;
  level: 'high' | 'medium';
  sameImage: boolean;
  a: SimilarityParty;
  b: SimilarityParty;
}

export interface SimilarityBestMatch {
  /** 最相似的那位同学 */
  peerId: string;
  peerName: string;
  similarity: number;
  level: 'high' | 'medium';
  sameImage: boolean;
  sharedQuestions: string[];
}

/**
 * GET /api/assignments/[id]/similarity
 * 教师端「作业相似度」：把本次作业的所有提交两两比对，返回疑似雷同的学生组合。
 * 判断依据是识别出的逐题作答文本（LaTeX 归一化后 3-gram Dice）与原图 fileId。
 */
export const GET = withApiLogging(
  'assignment_similarity',
  async (request: Request, context: { params: Promise<{ id: string }> }) => {
    const auth = await requireUser(request);
    if ('error' in auth) return auth.error;
    const { supabase, userId } = auth.ctx;
    const { id } = await context.params;

    const { data: assignment, error: assignmentError } = await supabase
      .from('assignments')
      .select('id, teacher_id, title')
      .eq('id', id)
      .maybeSingle();
    if (assignmentError) return dbError('读取作业', assignmentError);
    if (!assignment) {
      return NextResponse.json({ error: '作业不存在或无权查看' }, { status: 404 });
    }
    if (assignment.teacher_id !== userId) {
      return NextResponse.json({ error: '只有任课老师可以查看作业相似度' }, { status: 403 });
    }

    const { data: rows, error: submissionError } = await supabase
      .from('submissions')
      .select(
        'id, student_id, student_name, student_no, status, earned_score, full_score, image_file_ids, answer_text, answer_text_packed, recognized, recognized_packed, grading, grading_packed',
      )
      .eq('assignment_id', id);
    if (submissionError) return dbError('读取提交记录', submissionError);

    // 打回 = 这次算没交，历史残留的 returned 行不参与比对
    const decoded = ((rows ?? []) as SubmissionRow[])
      .map((row) => decodeSubmissionRow(row))
      .filter((row) => row.status !== 'returned');

    const sheets = decoded
      .map((row) =>
        buildAnswerSheet({
          id: row.id,
          studentId: row.student_id,
          student_name: row.student_name,
          student_no: row.student_no,
          earned_score: row.earned_score,
          full_score: row.full_score,
          image_file_ids: row.image_file_ids,
          recognized: row.recognized ?? null,
          grading: row.grading ?? null,
          answer_text: row.answer_text ?? null,
        }),
      )
      .filter((sheet) => sheet.hasContent);

    const pairs: SimilarityPair[] = [];
    for (let index = 0; index < sheets.length; index += 1) {
      for (let next = index + 1; next < sheets.length; next += 1) {
        const left = sheets[index];
        const right = sheets[next];
        const comparison = compareSheets(left, right);
        if (!isNotable(comparison)) continue;
        pairs.push({
          similarity: comparison.similarity,
          level: comparison.level,
          sameImage: comparison.sameImage,
          a: {
            id: left.id,
            studentId: left.studentId,
            name: left.name,
            no: left.no,
            earned: left.earned,
            full: left.full,
            sharedQuestions: comparison.sharedQuestions,
          },
          b: {
            id: right.id,
            studentId: right.studentId,
            name: right.name,
            no: right.no,
            earned: right.earned,
            full: right.full,
            sharedQuestions: comparison.sharedQuestions,
          },
        });
      }
    }

    const sorted = sortByDanger(pairs).slice(0, MAX_PAIRS);

    // 每位学生「最像谁」：列表上直接打标签，不用点开弹窗
    const bestMatch: Record<string, SimilarityBestMatch> = {};
    for (const pair of sortByDanger(pairs)) {
      const candidates: Array<[SimilarityParty, SimilarityParty]> = [
        [pair.a, pair.b],
        [pair.b, pair.a],
      ];
      for (const [self, peer] of candidates) {
        const current = bestMatch[self.id];
        if (current && current.similarity >= pair.similarity) continue;
        bestMatch[self.id] = {
          peerId: peer.id,
          peerName: peer.name,
          similarity: pair.similarity,
          level: pair.level,
          sameImage: pair.sameImage,
          sharedQuestions: self.sharedQuestions,
        };
      }
    }

    const highCount = sorted.filter((pair) => pair.level === 'high').length;
    log('info', 'assignment_similarity_done', {
      assignmentId: id,
      submissions: decoded.length,
      analyzed: sheets.length,
      pairs: sorted.length,
      highPairs: highCount,
      threshold: MEDIUM_SIMILARITY,
    });

    return NextResponse.json({
      assignmentId: id,
      title: assignment.title,
      submitted: decoded.length,
      analyzed: sheets.length,
      pairs: sorted,
      bestMatch,
      highCount,
    });
  },
);
