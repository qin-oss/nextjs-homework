import { apiGet } from '@/lib/api-client';
import { callChaoxingBiz } from '@/lib/auth';
import { buildAssignmentLink, sendChaoxingNotice } from '@/lib/notify';

/**
 * 发布作业后的学习通通知：把「新作业 + 作答入口」推到班级学生的站内信里。
 *
 * 数据来源与边界：
 * - 班级与学生一律走泛雅只读接口（经平台代理，超星 Cookie 只在服务端），禁止浏览器直连超星域名；
 * - 接收人先限定在本系统这门课的导入名单内、且未结课的学生，取 personId 定向通知；
 *   只是学习通班级里有、老师没导入本系统的学生一律不发。
 */

const CLASS_LIST_URL = 'https://mooc2-ans.chaoxing.com/mooc2-ans/ai-evaluate/v2/editor/load-clazz';
const CLASS_STUDENTS_URL = 'https://mooc2-ans.chaoxing.com/mooc2-ans/exam/test/studentofclass';

interface FanyaClassRow {
  clazzId?: number | string;
  clazzName?: string;
  studentCount?: number | string;
}

interface FanyaClassStudentRow {
  personId?: number | string;
  userId?: number | string;
  userName?: string;
  loginName?: string | number;
}

/** 本系统导入的课程学生名单：只有名单内且未结课的学生才收通知 */
interface RosterRow {
  student_no: string;
  student_name: string;
  course_id: string | null;
  course_name: string | null;
  course_left?: boolean;
}

export interface ClassNoticeResult {
  ok: boolean;
  /** 实际发到的人数 */
  sent: number;
  /** 名单里应发人数（未结课） */
  rosterSize?: number;
  /** 补充说明：发了多少人、几人没对上 */
  message?: string;
}

/**
 * 学号归一化：上游 loginName 有字符串也有数字，还可能带空格或全角数字。
 * 统一成「去空白 + 全角转半角 + 去前导零」，否则同一学号会被判成两个人。
 */
function normalizeNo(value: unknown): string {
  const raw = String(value ?? '')
    .replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\s\u3000]+/g, '');
  const trimmed = raw.replace(/^0+/, '');
  return trimmed || raw;
}

/** 姓名归一化：全角空格与首尾空白会让人名对不上 */
function normalizeName(value: unknown): string {
  return String(value ?? '').replace(/[\s\u3000]+/g, '').trim();
}

/** 截止时间写成「11-30 18:00」这种短格式，正文保持一行读得完 */
function formatDue(dueAt?: string | null): string {
  if (!dueAt) return '';
  const date = new Date(dueAt);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 给这门课的学生发「新作业发布」站内信，正文最后一行是作答入口短链。
 * 不抛异常：发不出去不能影响作业已经发布成功这件事，由调用方提示老师。
 */
export async function notifyClassOfNewAssignment(options: {
  /** 学习通课程 id：只有它才能定位班级；手填课程拿不到 */
  courseId: string;
  courseName: string;
  assignmentId: string;
  shortCode?: string | null;
  title: string;
  dueAt?: string | null;
}): Promise<ClassNoticeResult> {
  const courseId = String(options.courseId ?? '').trim();
  if (!/^\d+$/.test(courseId)) {
    return { ok: false, sent: 0, message: '手填课程没有学习通班级，未发站内信' };
  }

  try {
    const classList = await callChaoxingBiz<{ status?: boolean; data?: FanyaClassRow[] }>(
      CLASS_LIST_URL,
      { courseid: courseId },
    );
    const classes = Array.isArray(classList?.data) ? classList.data : [];
    if (classes.length === 0) {
      console.info('[notify-class] 课程 %s 在学习通上没有班级', courseId);
      return { ok: false, sent: 0, message: '这门课在学习通上还没有班级' };
    }

    /**
     * 接收人必须先在本系统这门课的名单里，并且没有结课：
     * 只是学习通班级里有、但老师没导入本系统的学生，不打扰。
     */
    let roster: RosterRow[] = [];
    try {
      const data = await apiGet<{ students: RosterRow[] }>('/api/students');
      const targetName = normalizeName(options.courseName);
      roster = (data.students ?? []).filter((row) => {
        const rowCourseId = String(row.course_id ?? '').trim();
        if (rowCourseId) return rowCourseId === courseId;
        return targetName !== '' && normalizeName(row.course_name) === targetName;
      });
    } catch (error) {
      console.info(
        '[notify-class] 读名单失败：%s',
        error instanceof Error ? error.message : 'unknown',
      );
      return { ok: false, sent: 0, message: '读不到本课程的导入名单，未发站内信' };
    }

    /** 未结课学生的学号（归一化）与姓名 -> 学号索引，供两路匹配 */
    const activeNos = new Set<string>();
    const nameToNos = new Map<string, string[]>();
    for (const row of roster) {
      if (row.course_left === true) continue;
      const no = normalizeNo(row.student_no);
      if (!no) continue;
      activeNos.add(no);
      const name = normalizeName(row.student_name);
      if (!name) continue;
      const list = nameToNos.get(name) ?? [];
      list.push(no);
      nameToNos.set(name, list);
    }

    if (activeNos.size === 0) {
      console.info('[notify-class] 课程 %s 名单 %d 条，未结课学生 0 人', courseId, roster.length);
      return {
        ok: false,
        sent: 0,
        message:
          roster.length === 0
            ? '这门课还没导入学生，未发站内信'
            : '这门课的学生都已结课，未发站内信',
      };
    }

    const touids = new Set<string>();
    const matchedNos = new Set<string>();
    let classStudentTotal = 0;
    for (const clazz of classes) {
      const clazzId = String(clazz.clazzId ?? '').trim();
      if (!clazzId) continue;
      try {
        const students = await callChaoxingBiz<FanyaClassStudentRow[]>(CLASS_STUDENTS_URL, {
          courseid: courseId,
          clazzid: clazzId,
        });
        if (!Array.isArray(students)) continue;
        classStudentTotal += students.length;
        for (const student of students) {
          /** 先按学号认人，学号对不上再按姓名认；同名多人时不猜，避免发错人 */
          const no = normalizeNo(student.loginName);
          let hitNo = no && activeNos.has(no) ? no : '';
          if (!hitNo) {
            const name = normalizeName(student.userName);
            const candidates = name ? nameToNos.get(name) : undefined;
            if (candidates && candidates.length === 1) hitNo = candidates[0];
          }
          if (!hitNo) continue;
          /**
           * 站内信的 touids 要的是接收人 puid（用户 id），不是班级成员 personId：
           * 传 personId 会被上游当成别的单位用户，直接报「不在共同单位」。
           * 这里优先取 userId，只有它缺失时才退回 personId。
           */
          const puid = String(student.userId ?? '').trim();
          const personId = String(student.personId ?? '').trim();
          const receiverId = puid || personId;
          if (!receiverId) continue;
          touids.add(receiverId);
          matchedNos.add(hitNo);
        }
      } catch (error) {
        console.info(
          '[notify-class] 班级 %s 学生列表读取失败：%s',
          clazzId,
          error instanceof Error ? error.message : 'unknown',
        );
      }
    }

    const rosterSize = activeNos.size;
    if (touids.size === 0) {
      console.info(
        '[notify-class] 课程 %s：名单 %d 人、班级 %d 个、学习通学生 %d 人，一个都没对上',
        courseId,
        rosterSize,
        classes.length,
        classStudentTotal,
      );
      return {
        ok: false,
        sent: 0,
        rosterSize,
        message: `名单里 ${rosterSize} 人，学习通班级里没对上（学号或姓名），未发站内信`,
      };
    }

    const dueText = formatDue(options.dueAt);
    const title = `新作业《${options.title}》已发布，请按时提交`;
    const content = `老师发布了新作业《${options.title}》${
      options.courseName ? `（${options.courseName}）` : ''
    }${dueText ? `，截止 ${dueText}` : ''}，点下面的入口直接作答。`;
    const linkUrl = buildAssignmentLink(options.assignmentId, options.shortCode ?? null);
    const sendTo = (ids: string[]) =>
      sendChaoxingNotice({ title, content, touids: ids, linkUrl });

    let notice = await sendTo(Array.from(touids));
    let sentCount = notice.ok ? touids.size : 0;
    let partialNote: string | undefined;

    /*
     * 个别接收人跟发件人不在共同单位时，上游会让整批都失败。
     * 这种情况改成逐个发：能发的照常收到，只有那个人收不到。
     */
    if (!notice.ok && (notice.message ?? '').includes('共同单位') && touids.size > 1) {
      let okCount = 0;
      let failCount = 0;
      for (const id of touids) {
        const single = await sendTo([id]);
        if (single.ok) okCount += 1;
        else failCount += 1;
      }
      console.info(
        '[notify-class] 课程 %s 批量被拒（%s），逐个补发：成功 %d、失败 %d',
        courseId,
        notice.message ?? '',
        okCount,
        failCount,
      );
      if (okCount > 0) {
        notice = { ok: true };
        sentCount = okCount;
        partialNote =
          failCount > 0
            ? `另有 ${failCount} 名学生在学习通里与你不是同一单位，没能送达`
            : undefined;
      }
    }

    const missing = rosterSize - matchedNos.size;
    console.info(
      '[notify-class] 课程 %s：名单 %d 人、学习通学生 %d 人、匹配 %d 人、发送 %d 人、结果 %s、漏 %d 人',
      courseId,
      rosterSize,
      classStudentTotal,
      matchedNos.size,
      sentCount,
      notice.ok ? 'ok' : (notice.message ?? 'fail'),
      missing,
    );

    if (!notice.ok) {
      return { ok: false, sent: 0, rosterSize, message: notice.message ?? '站内信发送失败' };
    }

    const notes = [missing > 0 ? `${missing} 人没在学习通班级里对上（学号/姓名）` : '', partialNote]
      .filter(Boolean)
      .join('；');
    return { ok: true, sent: sentCount, rosterSize, message: notes || undefined };
  } catch (error) {
    console.info(
      '[notify-class] 课程 %s 通知失败：%s',
      courseId,
      error instanceof Error ? error.message : 'unknown',
    );
    return {
      ok: false,
      sent: 0,
      message: error instanceof Error ? error.message : '站内信发送失败',
    };
  }
}
