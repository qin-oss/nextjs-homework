/**
 * 作业短码：站内信里给学生一个很短的入口（?a=ab12cd），
 * 不用把 36 位 UUID 塞进消息正文。
 */

/** 去掉容易看错的 0/o/1/l/i，避免学生手抄或辨认出错 */
const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
const CODE_LENGTH = 6;

export function createShortCode(length = CODE_LENGTH): string {
  const size = Math.max(4, Math.min(12, Math.floor(length)));
  let code = '';
  for (let index = 0; index < size; index += 1) {
    code += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  }
  return code;
}

/** 短码是否是合法格式（前端解析深链时顺手挡掉脏参数） */
export function isShortCode(value: string | null | undefined): value is string {
  if (!value) return false;
  return new RegExp(`^[${ALPHABET}]{4,12}$`).test(value);
}
