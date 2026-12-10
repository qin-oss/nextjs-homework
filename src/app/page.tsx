import type { Metadata } from 'next';

import { Workbench } from '@/components/workbench/workbench';

export const metadata: Metadata = {
  title: '工作台 · 大学数学作业批改',
  description:
    '教师发布作业并查看班级整体分析与学生个人分析；学生拍照提交作业，自动逐题批改并给出得分与批注。',
};

export default function Home() {
  return <Workbench />;
}
