// 查询归一化 + 词形回退。检索的地基，纯函数、零依赖、可单测。
// 三条约束：
//   1) 中文没有空格，词表靠 bigram；单字不单独成词（噪音太大）
//   2) 英文要能吃住大小写、驼峰、连字符、复数、拼写错一个字母（deja-vu 的 code → opencode）
//   3) 归一化对「文档」和「查询」必须用同一套，否则词表永远对不上

const STOP = new Set([
  'the', 'a', 'an', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'is', 'are', 'was', 'be', 'it', 'this', 'that',
  'what', 'why', 'how', 'when', 'which', 'with', 'from', 'by', 'as', 'at', 'we', 'you', 'i',
  '的', '了', '是', '在', '和', '与', '就', '都', '也', '还', '把', '被', '给', '对', '从', '到',
  '吗', '呢', '啊', '吧', '着', '过', '个', '这', '那', '我', '你', '他', '它', '们',
])

const isCJK = (ch) => /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(ch)
const isAlnum = (ch) => /[a-z0-9]/i.test(ch)

/** 英文词形归一：小写、去复数、去常见后缀。`failed`/`failure` 不同源，靠编辑距离兜。 */
export function stem(word) {
  let w = String(word || '').toLowerCase()
  if (w.length <= 3) return w
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y'
  if (w.endsWith('sses')) return w.slice(0, -2)
  if (/(?:ches|shes|xes|zes)$/.test(w)) return w.slice(0, -2)
  if (w.endsWith('s') && !/(?:ss|us|is)$/.test(w)) return w.slice(0, -1)
  if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3)
  if (w.endsWith('ed') && w.length > 4) return w.slice(0, -2)
  return w
}

/** 编辑距离 ≤1 的快速判定（只判、不算完整矩阵）。 */
export function withinOneEdit(a, b) {
  if (a === b) return true
  const la = a.length
  const lb = b.length
  if (Math.abs(la - lb) > 1) return false
  let i = 0
  let j = 0
  let edits = 0
  while (i < la && j < lb) {
    if (a[i] === b[j]) { i += 1; j += 1; continue }
    edits += 1
    if (edits > 1) return false
    if (la > lb) i += 1
    else if (lb > la) j += 1
    else { i += 1; j += 1 }
  }
  return edits + (la - i) + (lb - j) <= 1
}

/**
 * 归一化并切词。返回去重后的词表（含原始大小写无关的形态）。
 * 英文部分额外给出 stem 形态，中文给出 bigram。
 */
export function tokenize(text) {
  const raw = String(text || '').normalize('NFKC').toLowerCase()
  const out = new Set()
  if (!raw) return []

  // 先把中文连续段单独切出来，其余按非字母数字劈开
  let buf = ''
  let latin = ''
  const flushLatin = () => {
    if (!latin) return
    // 驼峰与连字符已经在小写化之前处理过，这里只做词干
    for (const piece of latin.split(/[^a-z0-9]+/)) addLatin(piece, out)
    latin = ''
  }
  const flushCJK = () => {
    if (!buf) return
    // 空格/标点切出来的段，先整段收下（2 字也要收）——「项目」「星图」「缓存」
    // 这类短词是真实意图，丢掉就等于把查询词吞了。
    const segment = buf
    buf = ''
    if (!STOP.has(segment)) out.add(segment)
    // ≥3 字再补全部 bigram 当召回通道（「停车场」→「停车」「车场」）
    if (segment.length >= 3) {
      for (let i = 0; i < segment.length - 1; i += 1) {
        const g = segment.slice(i, i + 2)
        if (!STOP.has(g)) out.add(g)
      }
    }
  }

  // 驼峰拆分要在小写化之前做，否则 installFile 会被当成一个词
  const source = String(text || '').normalize('NFKC').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
  for (const ch of source) {
    if (isCJK(ch)) { flushLatin(); buf += ch; continue }
    if (isAlnum(ch) || ch === '_' || ch === '-') { flushCJK(); latin += ch; continue }
    flushCJK(); flushLatin()
  }
  flushCJK(); flushLatin()
  return [...out]
}

function addLatin(piece, out) {
  const w = String(piece || '').trim()
  if (!w || w.length < 2) return
  if (STOP.has(w)) return
  if (/^\d+$/.test(w)) {
    if (w.length >= 2) out.add(w)
    return
  }
  out.add(w)
  const s = stem(w)
  if (s !== w && s.length >= 2) out.add(s)
}

/** 词表 → 词频。 */
export function termFreq(text) {
  const tf = new Map()
  for (const t of tokenize(text)) tf.set(t, (tf.get(t) || 0) + 1)
  return tf
}

/**
 * 中文段的全部 bigram（不过滤、不整段）。
 * 用于「query 词命中 → 拿到它附近的原始 bigram 去文档里找」，做去噪后的模糊召回。
 */
export function bigramsOf(text) {
  const out = new Set()
  for (const segment of String(text || '').match(/[\u3400-\u4dbf\u4e00-\u9fff]{2,}/g) || []) {
    for (let i = 0; i < segment.length - 1; i += 1) out.add(segment.slice(i, i + 2))
  }
  return out
}

/**
 * 查询词表 = 用户真正问到的词。
 *
 * 判定顺序：
 *   1) 英文词 / 数字 / 3 字以上中文整段 —— 直接收（这些是「词」）
 *   2) 2 字中文段 —— 只有它**切自一个独立的词**（被空格或标点隔开）才收。
 *      从长段里顺带切出来的 bigram（「匹配」之于「弱匹配」）不收：
 *      那是 index 侧的召回通道，不是意图。
 *
 * 为什么必须这样分：把 bigram 也当意图词，「召回 弱匹配 门槛」就变成 5 个词，
 * 少命中一个覆盖率就掉到门槛以下，该进榜的反而不进榜。
 */
export function queryTerms(query) {
  const tokens = tokenize(query)
  // 「独立成段」= 被空格/标点切开的整段中文（含 2 字段）
  const standalone = standaloneCJK(splitPhrase(query))
  // 某个长 slug 的 bigram 集合：这些 bigram 不是独立词，只是召回通道
  const slugGrams = new Set()
  for (const t of tokens) {
    if (!isSlug(t)) continue
    for (const g of bigramsOf(t)) slugGrams.add(g)
  }

  const out = []
  for (const t of tokens) {
    if (t.length < 2) continue
    if (!isCJK(t[0])) { out.push(t); continue }
    if (isSlug(t)) { out.push(t); continue }
    if (standalone.has(t)) { out.push(t); continue } // 独立的短词/大词
    if (slugGrams.has(t)) continue // 长词顺带切出的 bigram，交给索引侧
    if (!STOP.has(t)) out.push(t)
  }
  if (out.length) return [...new Set(out)]
  return [...new Set(tokens.filter((t) => t.length >= 2))]
}

/**
 * 先按空格/标点切成「短语」，再把每个短语里的 <3 字中文小段单独拿出来当词。
 * `"项目 技术选型"` → {项目}； `"弱匹配 门槛 不进榜"` → {门槛}。
 * 注意不能整段塞进去：「召回关键词命中率」没有空格，但它是两个词。
 */
function splitPhrase(query) {
  const out = []
  for (const phrase of String(query || '').split(/[\s,，。、；;：:!?！？()（）\[\]【】<>《》"'`|/\\+—_=~*&^%$#@]+/)) {
    if (!phrase) continue
    for (const m of phrase.match(/[\u3400-\u4dbf\u4e00-\u9fff]+/g) || []) {
      // 只有 <3 字的独立小段才算「词」；长段整段已经是 slug，不再拆
      if (m.length < 3) out.push(m)
    }
  }
  return [...new Set(out)]
}

function standaloneCJK(segments) {
  const out = new Set()
  for (const seg of segments) {
    if (seg.length >= 2 && seg.length <= 2 && /^[\u3400-\u4dbf\u4e00-\u9fff]+$/.test(seg)) out.add(seg)
  }
  return out
}

/** 「停车场」这类 3 字以上的中文段：整段是词，bigram 只是召回通道。 */
function isSlug(term) {
  return term.length >= 3 && isCJK(term[0])
}
