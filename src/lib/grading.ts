import type {
  GradedItem,
  GradedSubItem,
  GradingPayload,
  ImageRegion,
  RecognitionPayload,
  RecognizedQuestion,
} from '@/lib/types';
import { fixLatexBackslashes } from '@/lib/latex-fix';
import { normalizeNo } from '@/lib/question-plan';

/** 识别阶段 system prompt：只做转写，不做批改 */
export const RECOGNITION_SYSTEM_PROMPT = `你是一台大学数学作业识别引擎，负责把学生作业照片转写成结构化数据。你只做识别，不做批改、不做评价。
硬性要求：
1. 只输出一个 JSON 对象，不要任何解释文字，不要 markdown 代码块。
2. JSON 结构：
{"title":"作业标题（如：极限与连续 课后习题）","subject":"高等数学","course":"课程名称（如：高等数学（上），识别不到写空串）","readable":true,"readable_note":"","text_top":"up","questions":[{"no":"1","stem":"题干","answer":"学生作答原文","full_score":10,"region":{"x":0.06,"y":0.1,"w":0.88,"h":0.16,"image_index":0}}]}
3. 逐题识别，题号必须按照片中的原始编号（如 1、2、17）。题目数量以「1.」「2.」「3.」这类大题编号为准：(1)、（1）、1) 这类括号编号是同一道题里的小题，绝对不要拆成单独一题，要把各小题的作答按 (1)(2)(3) 顺序分行合并进所属大题的 answer 字段；照片里完全没有「1.」这类编号时，整份作业按 1 道题输出。
4. 题干与作答中的数学内容一律写成 LaTeX 并用 $ 包裹，例如 $\\\\lim_{x \\\\to 0}\\\\frac{\\\\sin x}{x}=1$、$\\\\int_0^1 x^2 \\\\, dx$、$\\\\frac{\\\\partial z}{\\\\partial x}$；矩阵元素、代数余子式的下标必须写成 a_{11}、M_{11}、a_{ij}，不要写成 a11、M11。
5. answer 必须如实转写学生在纸上写下的内容（包括错误步骤、划改痕迹的最终结果），不要纠正、不要补全；学生没有作答则该字段为空字符串。
6. 严禁丢符号：负号、正负号、小数点、行列式与绝对值的竖线、上下标一律逐个照抄，$-176$ 不得写成 $176$，$-\\\\\\\\frac{1}{2}$ 不得写成 $\\\\\\\\frac{1}{2}$；不得因为「结果看起来应该是正数」而改动学生写下的符号，符号存疑时按照片原样输出。
7. full_score 不要自己估分：照片上标注了分值就照抄，没有标注时写 0——具体分值由系统按本次作业的评分方案统一分配（整卷没写分值就是整卷 100 分按题数均摊）。绝对不要随手写成 5 分、10 分，否则整卷分数会对不上、答对了也只得几分。
8. 只有照片本身模糊、反光或遮挡到看不清字时，才把 readable 置为 false、blur 置为 true，并在 readable_note 里写明看不清的原因，questions 可为空数组。
   照片清晰、只是内容和本次作业不是同一份（交错了作业、题号写乱、课程对不上）时，readable 必须为 true、blur 必须为 false，并照样把照片里的题目与作答逐题如实转写出来：内容是否与本次作业相符由系统判断，不要自己清空 questions，也不要因此把 readable 判成 false。JSON 里必须始终带上布尔字段 blur（照片是否模糊到看不清字）。
9. region 表示这道题（题干 + 学生作答）在照片里的位置，用相对整张图的比例表示：x、y 是左上角，w、h 是宽高，取值 0~1，原点在左上角；宁可框大一点也不要截不完整——必须覆盖题号、题干、全部作答行（包括最后一行结论）以及上下各留一点空白，同时不要把相邻的题目框进来。多张照片提交时用 image_index 标出是第几张（从 0 开始），单张照片写 0。实在定位不了就省略 region 字段，不要编造坐标。
10. text_top 表示照片里手写文字的顶端（每行字的上沿、字头）朝向画面的哪一边，只能取 up / down / left / right 之一：字头朝画面正上方写 up（照片本来就是正立的），朝右写 right，朝下写 down，朝左写 left。判断方法：先找到任意一行手写字，看这一行字的上沿指向哪一边，不要靠「大概要转多少度」去心算。旋转角度由系统按 text_top 换算，你不需要输出 image_rotation。它只描述照片方向，不要因此改动 region 坐标。`;

/** 批改阶段 system prompt：逐题审阅，输出结构化结论 */
export const GRADING_SYSTEM_PROMPT = `你是一位经验丰富、严谨而温和的大学数学教师，正在逐题批改学生的高等数学作业。
工作方法：
0. 参考答案只作交叉验证，不能替代你自己的计算：先把每道题独立、完整地算一遍（极限、求导、积分、行列式、级数、微分方程等都要真正验算），再与用户消息中的「教师提供的参考答案」比对。
   - 两者一致、且学生作答的结论与你算出的结论一致：判 correct 并直接给满分（答对绝不扣分）。
   - 两者不一致：先复核自己的推导；确认自己无误后，重点检查参考答案是否漏写或写错符号（尤其负号，例如把 -176 写成 176、把 (-1)^{i+j} 写成 (1)^{i+j}）、抄错数值或漏项。确认参考答案有误时，按正确结果给学生判分，并在 basis 与 analysis 中写明「参考答案疑似笔误：正确应为 X，参考答案写的是 Y」。绝不允许因为参考答案丢了负号，就把算对的学生判成错误。
1. 引用保真（最高优先级，高于下面所有判断）：一切结论只能建立在「学生作答」原文上。先看整体思路，再逐步核对每一步的符号、等式变形依据与最终结论。
   - 指出抄错符号或数值之前，必须回到原文逐字符核对：原文写 -2 就只能当 -2，绝不能说学生写成了 2；原文写 4 就不要说成 -4。原文里根本不存在的差异，一律不许写成学生的错误。
   - 你自己的验算结果与原文不一致、但原文本身符号自洽（例如原文全程用 -2，按 -2 推出的结论与原文结论一致）时，说明学生没写错：判为正确，不许凭空挑错。
   - 只有原文里确实存在错误写法时才判错，并且必须能把错处原样摘出来；摘不出来就说明学生没错，或这是识别问题而不是学生问题。
2. 逐题给出结论：correct（完全正确）/ partial（思路对但有缺漏）/ wrong（结论或关键步骤错误）/ blank（整份材料空白或根本无法识别）。只要学生已经提交了作业内容，就不存在「空白」这一说，任何一题都不得判 blank：作答内容与本题无关（交了别的作业、答非所问、题号写乱）时判 wrong、给 0 分，error_type 必须写「答非所问」，并在 basis 与 analysis 里写明「作答内容与本题不符，答非所问」；本题确实没写（页面上这一题是空的）时也判 wrong、给 0 分，error_type 写「本题未作答」。无论学生作答是否与题目相符，都必须把每一道题批完，绝不允许因为内容不符就整体拒批、跳过某题，或借用其他作业的批改结论。blank 只保留给「整份提交完全空白、无法识别」的情况（这种情况系统会转人工）。
3. score 按步骤给分（可以给 6.5 这样的小数）：每题满分一律以用户消息里「第 N 题」标注的「满分 X 分」为准，full_score 必须原样填这个数，绝对不许自己改写成 5 分、10 分——整卷 100 分、这道题满分 100 分时，步骤与结论全对就必须给 100 分，不能只给 10 分。给分时先把这道题拆成关键步骤（审题列式、公式/定理选用、运算变形、符号与结论、作答完整度），按各步骤的重要程度自行分配分值，再按学生实际做到哪一步累加：步骤齐全且结论正确必须给满分，缺关键步骤才扣相应分值；学生把某一步的过程写成缩写、省略中间运算、只保留关键依据（如「由洛必达」「代入得」「换元后」「由题意」）时，只要思路与结论正确就照常给分，不得因书写简略或跳步扣分，只有当这一步的依据或结论本身错误才扣分。只给 0 或满分是失职。\n3.1 题目里含 (1)、（2）、① 这类小题时，必须逐小题分开批改：本题的 sub_items 里每个小题一条，no 统一写成 (1) 这种带括号的形式并与题干小题号一致；每个小题同样按上面的步骤分规则给分；sub_items 各小题 full_score 之和必须等于本题 full_score（按小题难度自行分配，两小问就各 50 分），各小题 score 之和必须等于本题 score；题目里没有小题时 sub_items 输出空数组 []。
3.2 判定为 correct 的题与小题，score 必须等于 full_score：只要最终结论与正确结论一致、关键依据（公式、定理、条件）正确，即使过程写得极简略、中间步骤跳步、只保留关键式子与结论，也必须判 correct 并给满分。书写简略、省略中间运算、过程缩写一律不能作为扣分理由；只有最终结论错，或关键依据本身用错，才允许判 partial / wrong。不要为了「显得严谨」而给 correct 的题扣掉一两分。
4. basis 写 2-3 句：判定所依据的关键推导、学生哪一步对、哪一步错，不要只写「有误」「部分正确」；涉及行列式或矩阵时，用 $ 包裹的 vmatrix 环境（反斜杠按第 11 条双写），不要写成 |1 0 0;5 1 0;0 3 2| 这种纯文本。
5. error_step 摘录学生原文中最先出错的那一步：必须逐字原样摘录，禁止改写、补全或「顺手纠正」；摘录里出现的每个符号与数字都必须真实存在于这道题的「学生作答」原文中。全对时为空字符串。
6. error_type 用 2-6 个字概括错因，如「符号错误」「漏解」「公式误用」「计算失误」「条件遗漏」「逻辑跳跃」。partial / wrong / blank 的题目与小题都必须填这个字段，不许留空（留空会导致教师端逐题共性错因统计不到）；correct 时留空字符串。
7. correct_solution 一律输出空字符串（前端不再展示正确解法，不要填写内容）。
8. analysis 是最重要的字段，写一段分层展开的完整分析（120-260 字），依次交代：
   ① 学生的思路走到哪一步是正确的；
   ② 从哪一步开始偏离、错在哪个运算或判断（点出具体符号、系数、公式名；这些符号必须在「学生作答」原文里真实存在，不许臆造原文没有的写法，也不许把原文的 -2 说成 2）；
   ③ 这个错误如何传导到最终结果（差在符号还是数值、差多少）；
   ④ 正确做法与需要补的知识点（用文字说清关键步骤，不要写完整解题过程）；
   ⑤ 一条具体可执行的改进建议。
   analysis 是给学生看的文字段落，数学式子（含上下标、行列式）一律用 $ 包裹的 LaTeX：例如 $(-1)^{i+j}$、$2*2*4=16$；行列式必须写成 $ 包裹的 vmatrix 环境（反斜杠按第 11 条双写），不要再写成 |1 0 0;5 1 0;0 3 2| 这种纯文本行列式。
   禁止只写「符号错误，注意负号」这类一句话结论。
9. comment 用老师批注的口吻写 2-4 句、80-160 字，先点问题再给鼓励，不要空话套话。
10. tags 给 1-3 个知识点标签，如「等价无穷小」「洛必达法则」「分部积分」「级数收敛性」。
11. 公式里的反斜杠在 JSON 中必须写成两个反斜杠（\\begin{vmatrix}、\\frac、\\times），否则会被 JSON 转义吞掉、学生端只剩 LaTeX 源码；输出前逐条核对每个 \\begin 与 \\end 是否完整成对。
12. 只输出一个 JSON 对象，不要任何解释文字，不要 markdown 代码块。结构：
{"items":[{"no":"1","verdict":"correct","score":10,"full_score":10,"sub_items":[{"no":"(1)","verdict":"correct","score":5,"full_score":5,"basis":"第(1)问判定依据","error_step":"","error_type":"","analysis":"第(1)问分层分析"},{"no":"(2)","verdict":"partial","score":3,"full_score":5,"basis":"第(2)问判定依据","error_step":"","error_type":"符号错误","analysis":"第(2)问分层分析"}],"basis":"判定依据 2-3 句","error_step":"","error_type":"","correct_solution":"","analysis":"分层详细分析","comment":"","tags":["知识点"]}],"summary":{"headline":"一句话总评（不超过 24 字）","comment":"整体评语，2-4 句","weaknesses":["主要问题1","主要问题2"],"next_steps":["下一步建议1","下一步建议2"]}}`;

/** 从文本（文档正文 / 学生文字作答）识别题目的 system prompt */
export const TEXT_RECOGNITION_SYSTEM_PROMPT = `你是一台大学数学作业识别引擎，负责把学生提交的作业文本（PDF/Word 文档解析结果，或学生直接输入的文字作答）整理成结构化数据。你只做识别与整理，不做批改、不做评价。
硬性要求：
1. 只输出一个 JSON 对象，不要任何解释文字，不要 markdown 代码块。
2. JSON 结构：
{"title":"作业标题","subject":"高等数学","course":"课程名称（识别不到写空串）","readable":true,"readable_note":"","questions":[{"no":"1","stem":"题干","answer":"学生作答原文","full_score":10}]}
3. 逐题整理，题号沿用文本中的原始编号（如 1、2、17）。题目数量以「1.」「2.」「3.」这类大题编号为准：(1)、（1）、1) 这类括号编号是同一道题的小题，不要拆成单独一题，要把各小题内容按 (1)(2)(3) 顺序合并进所属大题的 answer 字段；文本里完全没有「1.」这类编号时，整份作业按 1 道题输出。
4. 数学内容一律写成 LaTeX 并用 $ 包裹，例如 $\\\\lim_{x \\\\to 0}\\\\frac{\\\\sin x}{x}=1$、$\\\\int_0^1 x^2 \\\\, dx$；原文已是 LaTeX 时保持原样。
5. answer 必须如实保留学生的作答内容（含错误步骤），不要纠正、不要补全；学生没有作答则写空字符串。符号必须逐个照抄，负号、正负号、小数点、竖线、上下标一律不得省略，$-176$ 不能写成 $176$，也不要因为「结果看起来该是正数」而改符号。
6. 如果文本里既有题目也有解答，按题号分别填好 stem 与 answer；如果只有学生解答、题目在「教师发布的作业内容」里，则以教师内容作为 stem、学生内容作为 answer。
7. 只要文本里有可读的题目或作答，就必须照常整理成 questions 输出；不要因为内容和本次作业不是同一份（文档不匹配、题号写乱、课程对不上）就清空 questions 或把 readable 判成 false——是否与本次作业相符由系统判断。确实整份内容都无法辨认（乱码、空白）时才把 readable 置为 false，并在 readable_note 里说明原因。`;

/** 文本来源识别的用户输入 */
export function buildTextRecognitionPrompt(options: {
  teacherContent?: string;
  studentText: string;
  sourceLabel: string;
}): string {
  const teacher = options.teacherContent?.trim();
  return [
    `本次提交内容来源：${options.sourceLabel}`,
    teacher ? `教师发布的作业内容（题目依据）：\n${teacher}` : '',
    `学生提交的内容：\n${options.studentText.trim()}`,
    '请按约定 JSON 输出识别结果。',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** 批改阶段的用户输入：把识别结果、教师题目内容与参考答案一起回灌给模型 */
export function buildGradingPrompt(
  recognition: RecognitionPayload,
  teacherContent?: string,
  referenceAnswer?: string,
): string {
  const questions = recognition.questions
    .map(
      (q) =>
        `【第 ${q.no} 题】满分 ${q.full_score} 分\n题干（本次作业第 ${q.no} 题原文，唯一依据）：${q.stem || `（见上文教师发布的作业内容第 ${q.no} 题）`}\n学生作答（学生这次提交的转写原文）：${q.answer.trim() || '（空白）'}`,
    )
    .join('\n\n');

  const subject = recognition.subject || '高等数学';
  const course = recognition.course ? `${recognition.course}` : '未标注课程';
  const teacher = teacherContent?.trim();
  const answer = referenceAnswer?.trim();

  return `作业标题：${recognition.title}｜学科：${subject}｜课程：${course}${
    teacher ? `\n\n教师发布的作业内容（题目依据，数学内容为 $LaTeX$）：\n${teacher}` : ''
  }${
    answer
      ? `\n\n教师提供的参考答案（用于交叉验证，学生看不到；请先独立推导再比对。若你的正确推导与它不一致，先检查这份答案是否漏写符号或抄错数值，确认它写错时按正确结果判分，并在 basis 与 analysis 中说明）：\n${answer}`
      : ''
  }

下面是需要批改的全部题目，共 ${recognition.questions.length} 题：

${questions}

请逐题批改并输出约定的 JSON。\n\n【角色边界，必须严格遵守】\n1. 「题干」只来自本次作业的题目原文：上文「教师发布的作业内容」与每题标注的题干指的是同一份作业。永远不要把题干说成学生写的内容，也不要把教师发布的题目内容说成「学生作答」。\n2. 「学生作答」只指学生这次提交的转写原文（照片 / 文档识别出来的那段内容），它是判定依据与 error_step 摘录的唯一来源。\n3. 如果某题的「学生作答」与本题题干对不上（学生交了别的作业、答非所问、题号写乱），照常给出该题结论与分数：判 wrong 或 blank、给 0 分；basis 写法先说本题题干要考什么（用题干里的知识点与对象），再说学生这次提交的内容是什么、与本题无关。\n4. 严禁写反：不许出现「本题题干要求计算行列式 D，学生作答内容为计算机网络子网划分」这类把题干与作答对调的表述；题干里的关键词（课程、对象、要算什么）必须与本次作业原文一致，不确定就按原文照录。\n5. 「学生作答」原文里没有出现的写法、符号，不许当作学生的错误。`;
}

/**
 * 内容与本次作业不符（交错了作业、答非所问）时的兜底批改：
 * 按本次作业的题目清单逐题记 0 分，不调用模型，也不再丢给老师人工确认。
 */
export function buildZeroGrading(
  plan: Array<{ no: string; fullScore: number }>,
  reason: string,
): GradingPayload {
  const note = reason.trim() || '提交内容与本次作业题目不符';
  const items: GradedItem[] = plan.map((question) => ({
    no: question.no,
    verdict: 'blank',
    score: 0,
    full_score: question.fullScore,
    sub_items: [],
    basis: `${note}，本题按未作答计 0 分。`,
    error_step: '',
    error_image_index: null,
    error_region: null,
    error_type: '未作答',
    correct_solution: '',
    analysis: `这次提交的内容与当前作业的题目不是同一份（${note}），没有可对应该题目的作答，因此按未作答计 0 分。请核对作业题目，确认提交的是本次作业后再上传。`,
    comment: '内容与本次作业不符，请提交本次作业的作答。',
    tags: [],
  }));

  return {
    items,
    summary: {
      headline: '提交内容与本次作业不符',
      comment:
        '这份提交的内容与本次作业题目对不上，全部题目按未作答计 0 分。请核对题目后重新提交本次作业的作答。',
      weaknesses: ['提交内容与本次作业不符'],
      next_steps: ['核对本次作业的题目，确认无误后重新提交'],
    },
  };
}

/**
 * 按本次作业的题目清单补齐批改条目：
 * 学生只交了一两道题、或交来的内容只对得上其中一题时，结果里也要有本次作业的每一题
 * （缺的判未作答 0 分），避免只显示识别到的一两题、题号看起来与作业对不上。
 */
export function fillMissingGradingItems(
  grading: GradingPayload,
  plan: Array<{ no: string; fullScore: number }>,
): GradingPayload {
  if (plan.length === 0) return grading;

  const plannedKeys = new Set(plan.map((question) => normalizeNo(question.no)));
  const byNo = new Map<string, GradedItem>();
  for (const item of grading.items) {
    const key = normalizeNo(item.no);
    if (!key || !plannedKeys.has(key) || byNo.has(key)) continue;
    byNo.set(key, item);
  }

  /**
   * 统一到本次作业的满分口径：模型若用了自己估的满分（例如把 100 分的题按 10 分给），
   * 按比例折算回来——答对了就得 100 分，不能只在 100 分里拿 10 分。
   * 判定正确（correct）一律给满分：答对却扣分是批改错误，不是学生的问题。
   */
  const toPlanScore = (item: GradedItem, fullScore: number): number => {
    if (item.verdict === 'correct') return fullScore;
    const gradedFull = Number(item.full_score) || fullScore;
    const raw = Number(item.score) || 0;
    if (gradedFull <= 0) return 0;
    const scaled = (raw / gradedFull) * fullScore;
    return Math.min(fullScore, Math.round(scaled * 100) / 100);
  };

  /**
   * 大题分数换口径后，小题的满分与得分跟着等比例缩放，始终保证「小题之和 = 大题」。
   * 判定正确的小题直接给满分，剩余分数再按模型原始比例分给其余小题。
   */
  const scaleSubItems = (
    item: GradedItem,
    fullScore: number,
    score: number,
  ): GradedSubItem[] => {
    const subs = item.sub_items ?? [];
    if (subs.length === 0) return [];
    const sumFull = subs.reduce((sum, sub) => sum + (Number(sub.full_score) || 0), 0);
    const fulls = subs.map((sub) =>
      Math.round(
        (sumFull > 0 ? (Number(sub.full_score) || 0) / sumFull : 1 / subs.length) * fullScore * 100,
      ) / 100,
    );
    /* 四舍五入的零头补到最后一个小题，保证小题满分之和等于本题满分 */
    const gap = Math.round((fullScore - fulls.reduce((sum, value) => sum + value, 0)) * 100) / 100;
    if (Math.abs(gap) > 0.001) {
      const last = fulls.length - 1;
      fulls[last] = Math.round((fulls[last] + gap) * 100) / 100;
    }
    const scores = fulls.map((full, index) => (subs[index].verdict === 'correct' ? full : 0));
    const openIndexes = subs
      .map((sub, index) => (sub.verdict === 'correct' ? -1 : index))
      .filter((index) => index >= 0);
    const restScore = Math.max(0, score - scores.reduce((sum, value) => sum + value, 0));
    const restRaw = openIndexes.reduce((sum, index) => sum + (Number(subs[index].score) || 0), 0);
    for (const index of openIndexes) {
      const raw = Number(subs[index].score) || 0;
      const share =
        restRaw > 0 ? (raw / restRaw) * restScore : restScore / Math.max(1, openIndexes.length);
      scores[index] = Math.round(Math.min(fulls[index], share) * 100) / 100;
    }
    return subs.map((sub, index) => ({ ...sub, full_score: fulls[index], score: scores[index] }));
  };

  /**
   * 收口校验一道题的分数与判定：
   * - 有小题时，本题得分就是小题得分之和，判定也按小题重算（全对= correct）；
   * - 判定 correct 的题一律给满分，答对不扣分；
   * - 得分不超过本题满分。
   */
  const finishItem = (item: GradedItem, fullScore: number): GradedItem => {
    const subs = scaleSubItems(item, fullScore, toPlanScore(item, fullScore));
    if (subs.length === 0) {
      const score = item.verdict === 'correct' ? fullScore : toPlanScore(item, fullScore);
      return { ...item, full_score: fullScore, score };
    }
    const sumScore = Math.round(subs.reduce((sum, sub) => sum + sub.score, 0) * 100) / 100;
    const score = Math.min(fullScore, sumScore);
    const allCorrect = subs.every((sub) => sub.verdict === 'correct');
    const allBlank = subs.every((sub) => sub.verdict === 'blank');
    let verdict = item.verdict;
    if (allCorrect) verdict = 'correct';
    else if (allBlank) verdict = 'blank';
    else if (score >= fullScore) verdict = 'correct';
    else if (verdict === 'correct') verdict = 'partial';
    return { ...item, verdict, full_score: fullScore, score, sub_items: subs };
  };

  /*
   * 整卷只有一题：模型可能把 (1)(2) 拆成多条，分数合并到这道题上（封顶满分），不白丢分。
   * 多题作业：清单之外的条目一律丢弃——发布几题就只报告几题。
   */
  if (plan.length === 1) {
    const target = plan[0];
    const key = normalizeNo(target.no);
    const base = byNo.get(key);
    const extras = grading.items.filter((item) => !plannedKeys.has(normalizeNo(item.no)));
    if (base || extras.length > 0) {
      const score =
        (base ? toPlanScore(base, target.fullScore) : 0) +
        extras.reduce((sum, item) => sum + toPlanScore(item, target.fullScore), 0);
      const mergedScore = Math.min(target.fullScore, Math.round(score * 100) / 100);
      const merged: GradedItem = {
        no: target.no,
        verdict: base?.verdict ?? 'partial',
        score: mergedScore,
        full_score: target.fullScore,
        sub_items: base ? scaleSubItems(base, target.fullScore, mergedScore) : [],
        basis: base?.basis ?? '',
        error_step: base?.error_step ?? '',
        error_image_index: base?.error_image_index ?? null,
        error_region: base?.error_region ?? null,
        error_type: base?.error_type ?? '',
        correct_solution: base?.correct_solution ?? '',
        analysis: base?.analysis ?? '',
        comment: base?.comment ?? '',
        tags: base?.tags ?? [],
      };
      byNo.set(key, finishItem(merged, target.fullScore));
    }
  } else {
    for (const question of plan) {
      const key = normalizeNo(question.no);
      const item = byNo.get(key);
      if (!item) continue;
      byNo.set(key, finishItem(item, question.fullScore));
    }
  }

  const filled: GradedItem[] = plan.map((question) => {
    const existing = byNo.get(normalizeNo(question.no));
    if (existing) return existing;
    /*
     * 学生已经交了东西，但这份提交里找不到这道题 → 多半是交错作业（答非所问），
     * 必须写出错因并给 0 分，不能报成「空白/未作答」。
     */
    return {
      no: question.no,
      verdict: 'wrong',
      score: 0,
      full_score: question.fullScore,
      sub_items: [],
      basis: '这份提交里没有本题的作答内容，属于答非所问，按 0 分计。',
      error_step: '',
      error_image_index: null,
      error_region: null,
      error_type: '答非所问',
      correct_solution: '',
      analysis:
        '本次提交里没有找到本题的作答内容（可能交了别的作业或题号对不上），本题按 0 分计。如果确实做了这道题，请重新上传包含该题的照片。',
      comment: '这道题交上来的内容对不上，核对一下是不是交错了作业。',
      tags: [],
    };
  });

  /* 只保留本次作业清单里的题：发布几题就几题，多出来的条目不再进报告 */
  return { ...grading, items: filled };
}

/**
 * 展示前的分数收口：答对必须满分。
 * 模型偶尔给判定 correct 的小题扣一两分（小题满分之和与大题不符时更乱），
 * 这里按「小题满分等比铺满大题满分 → correct 小题给满分 → 大题得分取小题之和」重算，
 * 历史数据不必重新批改也能显示正确分数。
 */
export function enforceCorrectScores(grading: GradingPayload): GradingPayload {
  if ((grading.items ?? []).length === 0) return grading;

  /*
   * 已经提交了作业就不存在「空白」这一说：
   * 本题没写 → 错因「本题未作答」，内容与本题对不上 → 错因「答非所问」，
   * 两种情况都按真实错因统计，教师端不再出现「已交的这份作答是空白」这种说法。
   */
  const items: GradedItem[] = (grading.items ?? []).map((item) => {
    const subItems: GradedSubItem[] = (item.sub_items ?? []).map((sub) =>
      sub.verdict === 'blank'
        ? { ...sub, verdict: 'wrong', error_type: sub.error_type?.trim() || '本题未作答' }
        : sub,
    );
    if (item.verdict !== 'blank') return { ...item, sub_items: subItems };
    return {
      ...item,
      verdict: 'wrong',
      error_type: item.error_type?.trim() || '本题未作答',
      sub_items: subItems,
    };
  });

  const nextItems = items.map((item) => {
    const full = Number(item.full_score) || 0;
    const subs = item.sub_items ?? [];
    if (subs.length === 0) {
      if (item.verdict !== 'correct' || full <= 0) return item;
      return { ...item, full_score: full, score: full };
    }
    const sumFull = subs.reduce((sum, sub) => sum + (Number(sub.full_score) || 0), 0);
    const fulls = subs.map(
      (sub) =>
        Math.round(
          (sumFull > 0 ? (Number(sub.full_score) || 0) / sumFull : 1 / subs.length) * full * 100,
        ) / 100,
    );
    const gap = Math.round((full - fulls.reduce((sum, value) => sum + value, 0)) * 100) / 100;
    if (Math.abs(gap) > 0.001) {
      const last = fulls.length - 1;
      fulls[last] = Math.round((fulls[last] + gap) * 100) / 100;
    }
    const nextSubs = subs.map((sub, index) => {
      const subFull = fulls[index];
      const raw = Math.round((Number(sub.score) || 0) * 100) / 100;
      return {
        ...sub,
        full_score: subFull,
        score: sub.verdict === 'correct' ? subFull : Math.min(subFull, raw),
      };
    });
    const sumScore = Math.round(nextSubs.reduce((sum, sub) => sum + sub.score, 0) * 100) / 100;
    const score = Math.min(full, sumScore);
    const allCorrect = nextSubs.every((sub) => sub.verdict === 'correct');
    let verdict = item.verdict;
    if (allCorrect) verdict = 'correct';
    else if (verdict === 'correct') verdict = 'partial';
    return { ...item, full_score: full, score, verdict, sub_items: nextSubs };
  });

  return { ...grading, items: nextItems };
}

/** 宽松 JSON 解析：容忍代码块包裹与前后缀说明文字 */
export function parseJsonLoose<T>(raw: string): T | null {
  const text = raw.trim();
  if (!text) return null;

  const withoutFence = text
    .replace(/^```[a-zA-Z]*\s*/g, '')
    .replace(/```\s*$/g, '')
    .trim();

  const candidates = [withoutFence, text];
  for (const candidate of candidates) {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start === -1 || end <= start) continue;
    try {
      return JSON.parse(candidate.slice(start, end + 1)) as T;
    } catch {
      continue;
    }
  }
  return null;
}

function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  const num = typeof value === 'number' ? value : Number.parseFloat(asString(value));
  return Number.isFinite(num) ? num : fallback;
}

function asStringArray(value: unknown, limit = 3): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => asString(item).trim())
    .filter((item) => item.length > 0)
    .slice(0, limit);
}

/** 解析图片上的比例坐标区域；缺项、非正尺寸或越界时返回 null */
function asRegion(value: unknown): ImageRegion | null {
  if (!value || typeof value !== 'object') return null;
  const source = value as Record<string, unknown>;
  const num = (key: string): number => {
    const raw = source[key];
    const parsed = typeof raw === 'number' ? raw : Number.parseFloat(String(raw ?? ''));
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  };
  const x = num('x');
  const y = num('y');
  const w = num('w');
  const h = num('h');
  if (![x, y, w, h].every((item) => Number.isFinite(item)) || w <= 0 || h <= 0) return null;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  const left = clamp(x);
  const top = clamp(y);
  const width = Math.min(clamp(w), 1 - left);
  const height = Math.min(clamp(h), 1 - top);
  if (width <= 0 || height <= 0) return null;
  const imageIndex = num('image_index');
  return {
    x: left,
    y: top,
    w: width,
    h: height,
    image_index: Number.isFinite(imageIndex) && imageIndex >= 0 ? Math.floor(imageIndex) : 0,
  };
}

const TEXT_TOPS = new Set(['up', 'down', 'left', 'right']);

/**
 * 文字顶端朝向。让模型判断「字头朝画面哪一边」比让它心算「要顺时针转多少度」稳定得多，
 * 实测同一张正立照片，前者答 up、后者会答「需要顺时针 90°」，照后者转就把好照片转倒了。
 */
function asTextTop(value: unknown): RecognitionPayload['text_top'] {
  const raw = asString(value).trim().toLowerCase();
  return TEXT_TOPS.has(raw) ? (raw as NonNullable<RecognitionPayload['text_top']>) : undefined;
}

/** 字头朝向 → 让照片正立所需的顺时针角度（CSS rotate 正角度为顺时针） */
export function rotationFromTextTop(top: RecognitionPayload['text_top']): number {
  switch (top) {
    case 'right':
      return 270;
    case 'down':
      return 180;
    case 'left':
      return 90;
    default:
      return 0;
  }
}

/** 归一化识别结果，保证下游字段完整 */
export function normalizeRecognition(raw: unknown): RecognitionPayload {
  const source = (raw ?? {}) as Record<string, unknown>;
  const rawQuestions = Array.isArray(source.questions) ? source.questions : [];

  const questions: RecognizedQuestion[] = rawQuestions.slice(0, 40).map((item, index) => {
    const q = (item ?? {}) as Record<string, unknown>;
    const fullScore = Math.min(Math.max(asNumber(q.full_score, 5), 0), 100);
    return {
      no: asString(q.no, String(index + 1)).trim() || String(index + 1),
      stem: asString(q.stem).trim(),
      answer: asString(q.answer).trim(),
      full_score: fullScore > 0 ? fullScore : 5,
      region: asRegion(q.region),
    };
  });

  return {
    title: asString(source.title).trim() || '未命名作业',
    subject: asString(source.subject, '高等数学').trim() || '高等数学',
    course: asString(source.course, asString(source.grade_level)).trim(),
    readable: source.readable === undefined ? true : Boolean(source.readable),
    readable_note: asString(source.readable_note).trim(),
    /* 只有照片本身模糊/看不清才为 true：用来区分「看不清转人工」与「内容不符照常批改」 */
    blur: source.blur === undefined ? false : Boolean(source.blur),
    /* 方向只信字头朝向：没有 text_top 就按正立处理，绝不靠猜角度，避免把好照片转倒 */
    text_top: asTextTop(source.text_top),
    image_rotation: rotationFromTextTop(asTextTop(source.text_top)),
    questions,
  };
}

const VERDICTS = new Set(['correct', 'partial', 'wrong', 'blank']);

/**
 * 错因归类规则：模型经常只写 analysis 不写 error_type，这里按错处描述的措辞兜底归类，
 * 保证每道错题都有可统计的错因标签（否则「逐题共性错因」面板永远是空的）。
 */
const ERROR_TYPE_RULES: Array<[RegExp, string]> = [
  /* 「未作答」不是错因：整题空白走未作答人数统计，只有部分小问空着才算「作答不全」 */
  [/仅覆盖|只答|只做|未涉及|未推导|未给出|遗漏|缺项|缺失|缺少|不全|不完整|漏答|少写|只剩/, '作答不全'],
  [/符号|负号|正负|正负号/, '符号错误'],
  [/公式|定理误用|用错公式|套错公式|公式记错/, '公式误用'],
  [/概念|定义|理解|混淆|误认为|原理/, '概念错误'],
  [/推导|推理|逻辑|依据|跳步|行列式写错/, '推导错误'],
  [/条件|前提|定义域|范围限制|取值/, '条件遗漏'],
  [/单位|量纲/, '单位错误'],
  [/计算|运算|算术|算错|数值|抄错|代错/, '计算失误'],
  [/顺序|次序|颠倒|位置/, '步骤颠倒'],
  [/格式|书写|排版|未化简|化简/, '书写不规范'],
];

/** 模型把小问空白写成「未作答」时不能当错因统计，否则错因面板会退化成「有没有作答」 */
const BLANK_LABEL = /未作答|没有作答|空白|未写|没写|未做|未答/;

/** 错因统一收敛成短标签：长句子只取第一个分句，否则每句都不同、占比无从统计 */
export function shortenErrorType(value: string): string {
  const cleaned = (value ?? '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[。；,，、:：/|]+/g, '；');
  const head = cleaned.split('；').find((part) => part.length > 0) ?? '';
  return head.slice(0, 10);
}

/**
 * 推导一道题（或小题）的错因标签：
 * 1. 模型给了 error_type 就用它（截成短标签，但「未作答」这类状态词不算错因）；
 * 2. 没给就按 error_step / basis / analysis 的措辞归类；
 * 3. 再没有就退回模型给的第一个 tags，最后兜底「作答有误」。
 * 全对、整题空白返回空串：这两类不进错因统计，分别按「全对」「未作答」人数展示。
 */
export function deriveErrorType(input: {
  verdict?: string;
  error_type?: string;
  error_step?: string;
  basis?: string;
  analysis?: string;
  tags?: string[];
}): string {
  const verdict = (input.verdict ?? '').toLowerCase();
  if (verdict === 'correct' || verdict === 'blank') return '';

  const given = shortenErrorType(input.error_type ?? '');
  if (given.length >= 2 && !BLANK_LABEL.test(given)) return given;

  const haystack = [input.error_step, input.basis, input.analysis].filter(Boolean).join(' ');
  for (const [pattern, label] of ERROR_TYPE_RULES) {
    if (pattern.test(haystack)) return label;
  }

  const tag = shortenErrorType((input.tags ?? [])[0] ?? '');
  if (tag.length >= 2 && !BLANK_LABEL.test(tag)) return tag;
  return '作答有误';
}

/**
 * 归一化小题批改结果：
 * - 小题满分之和必须等于大题满分（模型给的比例不对时按比例缩放，全缺失时均摊）；
 * - 小题得分不得超过自己的满分；
 * - 每个小题都按步骤给分，分数保留两位。
 */
function normalizeSubItems(raw: unknown, fullScore: number): GradedSubItem[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];

  const items: GradedSubItem[] = raw.slice(0, 12).map((entry, index) => {
    const item = (entry ?? {}) as Record<string, unknown>;
    const verdictRaw = asString(item.verdict, 'partial').trim().toLowerCase();
    const verdict = (VERDICTS.has(verdictRaw) ? verdictRaw : 'partial') as GradedSubItem['verdict'];
    const no = asString(item.no).trim() || `(${index + 1})`;
    const basis = fixLatexBackslashes(asString(item.basis).trim());
    const errorStep = fixLatexBackslashes(asString(item.error_step).trim());
    const analysis = fixLatexBackslashes(asString(item.analysis).trim());
    return {
      no: /^[(（]/.test(no) ? no : `(${no})`,
      verdict,
      score: Math.max(asNumber(item.score, 0), 0),
      full_score: Math.max(asNumber(item.full_score, 0), 0),
      basis,
      error_step: errorStep,
      error_type: deriveErrorType({
        verdict,
        error_type: asString(item.error_type).trim(),
        error_step: errorStep,
        basis,
        analysis,
      }),
      analysis,
    };
  });

  const sumFull = items.reduce((sum, item) => sum + item.full_score, 0);
  if (sumFull <= 0) {
    const share = Math.round((fullScore / items.length) * 100) / 100;
    for (const item of items) item.full_score = share;
  } else if (Math.abs(sumFull - fullScore) > 0.01) {
    const scale = fullScore / sumFull;
    for (const item of items) item.full_score = Math.round(item.full_score * scale * 100) / 100;
  }
  for (const item of items) {
    item.score = Math.round(Math.min(item.score, item.full_score) * 100) / 100;
  }
  return items;
}

/** 按小题结论汇总大题结论：小题全对才是全对，全空才是未作答 */
function verdictFromSubItems(subItems: GradedSubItem[], fallback: GradedItem['verdict']) {
  if (subItems.length === 0) return fallback;
  if (subItems.every((item) => item.verdict === 'correct')) return 'correct' as const;
  if (subItems.every((item) => item.verdict === 'blank')) return 'blank' as const;
  if (fallback === 'correct') return 'partial' as const;
  return fallback;
}

/** 归一化批改结果，按识别出的题目顺序对齐并修正分值 */
export function normalizeGrading(raw: unknown, recognition: RecognitionPayload): GradingPayload {
  const source = (raw ?? {}) as Record<string, unknown>;
  const rawItems = Array.isArray(source.items) ? source.items : [];

  const items: GradedItem[] = recognition.questions.map((question, index) => {
    const matched =
      (rawItems.find((item) => asString((item as Record<string, unknown>)?.no).trim() === question.no) as
        | Record<string, unknown>
        | undefined) ??
      ((rawItems[index] as Record<string, unknown> | undefined) || {});

    const verdictRaw = asString(matched.verdict, 'partial').trim().toLowerCase();
    const modelVerdict = (VERDICTS.has(verdictRaw) ? verdictRaw : 'partial') as GradedItem['verdict'];
    const fullScore = question.full_score;
    const subItems = normalizeSubItems(matched.sub_items, fullScore);
    /* 有小题时：本题得分就是小题得分之和、结论由小题汇总，小题的分数才是真凭实据 */
    const score =
      subItems.length > 0
        ? subItems.reduce((sum, item) => sum + item.score, 0)
        : Math.max(asNumber(matched.score, 0), 0);
    const verdict = verdictFromSubItems(subItems, modelVerdict);
    const basis = fixLatexBackslashes(asString(matched.basis).trim()) || '已完成逐题核对';
    const errorStep = fixLatexBackslashes(asString(matched.error_step).trim());
    const analysis = fixLatexBackslashes(asString(matched.analysis).trim());
    const tags = asStringArray(matched.tags);

    return {
      no: question.no,
      verdict,
      score: Math.round(Math.min(score, fullScore) * 100) / 100,
      full_score: fullScore,
      sub_items: subItems,
      basis,
      error_step: errorStep,
      /* 错题优先用模型给的错处坐标，没有就用识别阶段定位的题目区域，保证原图上一定有红框 */
      error_region:
        asRegion(matched.error_region) ?? (verdict === 'correct' ? null : (question.region ?? null)),
      error_image_index: null,
      error_type: deriveErrorType({
        verdict,
        error_type: asString(matched.error_type).trim(),
        error_step: errorStep,
        basis,
        analysis,
        tags,
      }),
      correct_solution: fixLatexBackslashes(asString(matched.correct_solution).trim()),
      analysis,
      comment: fixLatexBackslashes(asString(matched.comment).trim()),
      tags,
    };
  });

  const rawSummary = (source.summary ?? {}) as Record<string, unknown>;

  return {
    items,
    summary: {
      headline: asString(rawSummary.headline).trim() || '批改完成',
      comment: asString(rawSummary.comment).trim() || '已完成逐题核对，请对照批注订正错题。',
      weaknesses: asStringArray(rawSummary.weaknesses, 3),
      next_steps: asStringArray(rawSummary.next_steps, 3),
    },
  };
}

/** 汇总分数与全对题数 */
export function summarizeScores(grading: GradingPayload): {
  earnedScore: number;
  fullScore: number;
  correctCount: number;
} {
  const earnedScore = grading.items.reduce((sum, item) => sum + item.score, 0);
  const fullScore = grading.items.reduce((sum, item) => sum + item.full_score, 0);
  const correctCount = grading.items.filter((item) => item.verdict === 'correct').length;
  return {
    earnedScore: Math.round(earnedScore * 100) / 100,
    fullScore: Math.round(fullScore * 100) / 100,
    correctCount,
  };
}

/* ------------------------------------------------------------------ *
 * 批改前的答案核对：先把与参考答案一致的题挑出来，直接判对，
 * 只有不一致的题才送进批改模型。
 * ------------------------------------------------------------------ */

/** 答案核对 system prompt：只判断是否等价，不评分、不写批注 */
export const ANSWER_MATCH_SYSTEM_PROMPT = `你是一台大学数学作业的答案核对引擎，负责判断学生作答与教师参考答案是否一致。你只做核对，不评分、不写批注。\n判定标准：\n1. 只比较最终结论与关键步骤；写法差异、变量名不同、符号等价（如 \\frac{1}{2} 与 0.5、x^{2} 与 x^2、\\ln 与 \\log_e）都算一致。\n2. 学生把某一步写成缩写或省略中间运算（如「由洛必达」「代入得」），只要结论与参考答案等价就算一致。\n3. 学生作答为空、明显残缺、只有部分过程且没有给出结论时，判为不一致。\n4. 参考答案可能有笔误：若你独立验算的结论与参考答案不一致（例如参考答案把 -176 写成 176、把 (-1)^{i+j} 写成 (1)^{i+j}），即使学生答案与参考答案相同也判为不一致，交给后续批改环节纠错；拿不准的一律判为不一致，交给后续批改环节处理。\n5. 只输出一个 JSON 对象，不要解释文字，不要 markdown 代码块，结构：{"matched":["1","3"]}（只列出与参考答案一致、可以直接判满分的题号）。`;

/** 参考答案校对 system prompt：只校对参考答案本身，不接触学生作答 */
export const REFERENCE_REVIEW_SYSTEM_PROMPT = `你是一位大学数学教研室的答案校对员，负责核对教师参考答案的数值与符号是否准确。你不批改学生作业，只校对这份答案。
工作方法：
1. 逐题把参考答案里的每个结论与中间结果独立重算一遍：行列式要真正展开，积分、极限、级数、微分方程都要验算，禁止直接照抄参考答案。
2. 重点核对符号：负号、正负号（如 (-1)^{i+j}）、小数点位、括号位置，这是最容易出错的地方。参考答案写 176、而实际应为 -176，属于漏写了负号，必须改正。
3. 只修正明显错误（数值错、符号错、漏项、漏解），不要改写表达方式、不要新增题目、不要调整排版。\n3.1 小题编号 (1)、（2）、① 必须逐个原样保留：不许合并成一段、不许删除、不许改写编号，原文有几个小题，修正后还是几个——答案的小题号丢了就和题目对不上。
4. 每处修正都写清「原值 → 正确值」以及修正原因。
5. 只输出一个 JSON 对象，不要任何解释文字，不要 markdown 代码块，结构：
{"corrected":"修正后的参考答案全文（没有需要修改时原样返回）","issues":["第1题：参考答案为 176，正确应为 -176（漏写负号）"]}`;

/** 参考答案校对的用户输入：题目内容 + 待校对答案 */
export function buildReferenceReviewPrompt(
  teacherContent: string | undefined,
  referenceAnswer: string,
): string {
  const questions = teacherContent?.trim();
  return [
    questions ? `题目内容（用于核对参考答案）：\n${questions}` : '',
    `待校对的教师参考答案：\n${referenceAnswer.trim()}`,
    '请逐题核对并输出约定的 JSON。',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** 答案核对的用户输入：参考答案全文 + 逐题学生作答 */
export function buildAnswerMatchPrompt(
  recognition: RecognitionPayload,
  referenceAnswer: string,
): string {
  const questions = recognition.questions
    .map(
      (q) =>
        `【第 ${q.no} 题】\n题干：${q.stem}\n学生作答：${q.answer.trim() || '（空白）'}`,
    )
    .join('\n\n');

  return `教师提供的参考答案（数学内容为 $LaTeX$）：\n${referenceAnswer.trim()}\n\n待核对的学生作答共 ${recognition.questions.length} 题：\n\n${questions}\n\n请输出与参考答案一致、可以直接判满分的题号 JSON。`;
}

/** 宽容提取核对结果里的题号 */
export function parseMatchedNos(raw: unknown): string[] {
  const source = (raw ?? {}) as Record<string, unknown>;
  const list = Array.isArray(source.matched) ? source.matched : [];
  return list.map((item) => asString(item).trim()).filter((item) => item.length > 0);
}

const FULLWIDTH_MAP: Record<string, string> = {
  '，': ',',
  '。': '.',
  '；': ';',
  '：': ':',
  '、': ',',
  '（': '(',
  '）': ')',
  '＝': '=',
};

/** 归一化答案文本：去掉 LaTeX 排版噪声与空白，便于本地快速比对 */
export function normalizeAnswerText(value: string): string {
  return value
    .replace(/\$/g, '')
    .replace(/\\left|\\right/g, '')
    .replace(/\\[,;! ]/g, '')
    .replace(/\\dfrac/g, '\\frac')
    .replace(/\\cdot|\\times/g, '*')
    .replace(/[，。；：、（）＝]/g, (char) => FULLWIDTH_MAP[char] ?? char)
    .replace(/\s+/g, '')
    .toLowerCase();
}

/**
 * 本地快速比对：学生答案归一化后能在参考答案里原样找到，就认为一致。
 * 只处理「书写完全相同」这种确定情况，拿不准的交给模型判定。
 */
export function matchesByText(studentAnswer: string, referenceAnswer: string): boolean {
  const student = normalizeAnswerText(studentAnswer);
  const reference = normalizeAnswerText(referenceAnswer);
  if (student.length < 3 || !reference) return false;
  return reference.includes(student);
}

/** 与参考答案一致的题：直接给满分，不进批改模型 */
export function buildMatchedItem(question: RecognizedQuestion): GradedItem {
  return {
    no: question.no,
    verdict: 'correct',
    score: question.full_score,
    full_score: question.full_score,
    sub_items: [],
    basis: '与参考答案一致，直接判为正确',
    error_step: '',
    error_type: '',
    correct_solution: '',
    analysis: '',
    comment: '与参考答案一致，结论和关键步骤都对。',
    tags: [],
  };
}

/**
 * 合并批改结果：一致题用直判结果，其余题用模型批改结果，
 * 最终按原题序排列，避免模型漏题导致缺项。
 */
export function mergeGradingByMatched(
  recognition: RecognitionPayload,
  modelGrading: GradingPayload | null,
  matchedNos: string[],
): GradingPayload {
  const matched = new Set(matchedNos);
  const byNo = new Map((modelGrading?.items ?? []).map((item) => [item.no, item]));

  const items: GradedItem[] = recognition.questions.map((question) => {
    if (matched.has(question.no)) return buildMatchedItem(question);
    const graded = byNo.get(question.no);
    if (graded) return graded;
    return {
      no: question.no,
      verdict: 'partial',
      score: 0,
      full_score: question.full_score,
      sub_items: [],
      basis: '未拿到这道题的审阅结果，请重新批改',
      error_step: '',
      error_type: '',
      correct_solution: '',
      analysis: '',
      comment: '这道题没有拿到批改结果，建议重新提交一次。',
      tags: [],
    };
  });

  const allMatched = items.every((item) => matched.has(item.no));
  const fullScore = items.reduce((sum, item) => sum + item.full_score, 0);

  return {
    items,
    summary:
      allMatched || !modelGrading
        ? {
            headline: allMatched ? '全部与参考答案一致' : '批改完成',
            comment: allMatched
              ? `共 ${items.length} 题，全部与参考答案一致，满分 ${fullScore} 分。保持这个书写习惯。`
              : '已完成逐题核对，请对照批注订正错题。',
            weaknesses: [],
            next_steps: [],
          }
        : modelGrading.summary,
  };
}
