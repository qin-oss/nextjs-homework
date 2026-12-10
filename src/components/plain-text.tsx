import { MathText } from '@/components/math-text';

interface PlainTextProps {
  text: string | null | undefined;
  className?: string;
}

/**
 * 分析类文案展示（判定依据、批改分析、批注、汇总判定等）。
 *
 * 规则：文本里的行列式、矩阵等 LaTeX 环境会被完整渲染成多行竖线/括号矩阵；
 * 其余内容按纯文本展示，渲染不出来时降级成可读文本，页面上永远不会出现公式源码。
 */
export function PlainText({ text, className }: PlainTextProps) {
  return <MathText text={text ?? ''} className={className} />;
}
