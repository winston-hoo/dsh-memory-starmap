// 入库前的文本整形：清洗 markdown 残留、补全没有主语的从句、统一空白。
// 目标只有一个——**单独拿出来也读得懂**。读不懂的宁可丢掉，不留半句话。

/** 行首的列表符号、序号、引用符、标题符。 */
const LEAD_MARKUP = /^(?:[-*+•·]\s+|\d+[.、)]\s*|#{1,6}\s+|>\s*)+/
/** 成对的强调符与行内代码。 */
const INLINE_MARKUP = /\*\*|__|~~|`{1,3}/g
/** 表格行、分隔线、纯符号行：整条没有信息量。 */
const TABLE_LINE = /^\|.*\|$|^\|?[\s:-]+\|[\s:|-]*$/
const RULE_LINE = /^[-=_*~#\s]{3,}$/

/**
 * 清洗一句候选记忆。
 * 返回 '' 表示这句洗不干净、不该入库。
 */
export function cleanSentence(input) {
  let s = String(input || '')
  if (!s) return ''
  // 表格整行丢弃：竖线表行拆开就只剩碎片
  if (TABLE_LINE.test(s.trim())) return ''
  if (RULE_LINE.test(s.trim())) return ''
  s = s.replace(INLINE_MARKUP, '')
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // [文字](链接) → 文字
  // 逐行处理：行首符号去掉，空行丢掉
  s = s
    .split(/\r?\n/)
    .map((line) => line.replace(LEAD_MARKUP, '').trim())
    .filter(Boolean)
    .join(' ')
  // 控制字符与零宽字符
  s = s.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2060\ufeff]/g, ' ')
  s = s.replace(/\s+/g, ' ').trim()
  // 洗完之后残破的引号/括号撇掉
  s = s.replace(/^["'“”‘’「『(（]+/, '').replace(/["'“”‘’」』)）]+$/, '').trim()
  if (s.length < 6) return ''
  return s
}

/** 这些起手说明这句是从句，主语在上一句。 */
const LEAD_CONJ = /^(所以|因此|因而|于是|从而|而|但|但是|不过|然而|这|那|其|其中|于是乎|总之|也就是说|换言之|结果|反过来|同样|另外|此外|相反|否则|好在|于是|接着|然后)/
/** 从上一句里取「名词主干」：主谓之前的那个名词短语。 */
const SUBJECT_TAIL = /^(.{2,30}?)(?:是|在|用|把|被|让|使得|导致|造成|会|能|要|需要|应该|属于|来自|位于|跑在|部署在|指向|对应|的分|的逻辑)/
/** 只由虚词构成的片段不能当主语。 */
const FUNCTION_ONLY = /^(所以|因此|而|但|这|那|其|它|他|她|我|你|我们|他们|一个|这个|那个|就是|也是|还是)/

/**
 * 补全从句的主语。
 * @param {string} sentence 候选句
 * @param {string[]} context 同段的前文（由近到远）
 * @returns {{ text: string, completed: boolean } | null} null = 补不全，丢弃
 */
export function anchorClause(sentence, context = []) {
  const s = cleanSentence(sentence)
  if (!s) return null
  if (!LEAD_CONJ.test(s)) return { text: s, completed: false }
  for (const raw of context) {
    const prev = cleanSentence(raw)
    if (!prev || LEAD_CONJ.test(prev)) continue
    // 「A 是 B」→ 主语 A；「用 X 代替 Y」这种没有主语的也跳过
    const m = prev.match(SUBJECT_TAIL)
    const subject = (m ? m[1] : prev.split(/[，,。；;：:]/)[0]).trim()
    if (!subject || subject.length < 2) continue
    if (FUNCTION_ONLY.test(subject)) continue
    // 主语本身是个完整句子（超过 24 字）说明抽错了，宁可不补
    if (subject.length > 24) continue
    const merged = `${subject}：${s}`
    if (merged.length > 140) continue
    return { text: merged, completed: true }
  }
  return null
}

export const __internal = { LEAD_CONJ, SUBJECT_TAIL, TABLE_LINE }