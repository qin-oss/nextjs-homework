import { Config, LLMClient } from 'coder-coding-dev-sdk';

/** 参考答案长度上限：与批改链路注入的参考文本保持一致 */
const MAX_ANSWER_CHARS = 8000;
const MAX_OUTPUT_TOKENS = 4000;

const SYSTEM = `你是大学数学课程的教学助理。教师只给了作业题目，没有提供标准答案，
请你为这份作业写出可直接用于批改的参考答案。

要求：
1. 按题号逐题作答，先给关键步骤，再给最终结果；
2. 题目里有 (1)、（2）、① 这类小题编号时，必须逐个小题单独作答，小题号原样写成 (1)（2），
   不能合并成一段、不能省略小题号、不能改写编号——答案的小题号和题目必须一一对应；
3. 数学表达式一律用 LaTeX，行内 $...$，独立公式 $$...$$；
4. 结论写在每题末尾并足够明确（例如 $x=2$ 或 $\\frac{\\pi}{2}$），便于逐题比对评分；
5. 题目信息不足以确定参数时，说明假设条件再作答，不要跳过题目；
6. 只输出参考答案正文，不要任何客套话或与学生的对话内容。`;

export interface AnswerSource {
  title: string;
  description: string;
  questionText: string;
  /** 当前课程名，决定讲解深度与例题风格 */
  courseName?: string;
}

/**
 * 用大模型根据题目生成参考答案。
 * 生成失败返回空串，由调用方决定是否阻断发布（当前策略：不阻断，只是没有参考答案）。
 */
export async function generateReferenceAnswer(source: AnswerSource): Promise<string> {
  const material = [source.description, source.questionText].filter(Boolean).join('\n\n').trim();
  if (!material) return '';

  const header = [
    `作业标题：${source.title}`,
    source.courseName ? `所属课程：${source.courseName}` : '',
    '作业题目如下：',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const client = new LLMClient(new Config());
    const response = await client.invoke(
      [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: `${header}\n\n${material}`.slice(0, 12000) },
      ],
      { temperature: 0.2, thinking: 'enabled', maxTokens: MAX_OUTPUT_TOKENS },
    );
    return (response.content ?? '').trim().slice(0, MAX_ANSWER_CHARS);
  } catch {
    return '';
  }
}
