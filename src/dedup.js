// 去重合并：同主体 + 高相似就走「提升保留期」，不新增一条。
// 两道判据：
//   1) 整句相似 bigram Jaccard ≥ 0.82（原逻辑，抓几乎逐字重复）
//   2) 同 context + 名词主干重合 ≥ 0.6 + 一方是另一方超集（抓「改写」，
//      例如「月租车涨到 380」和「月租车价格调整为 380 元，三个月流失 27 辆」）
// 合并时给旧条目记 supersedes，让「后来者覆盖前者」这件事留下痕迹。
import { nearDuplicate } from './extract.js'
import { restamp } from './item.js'

const GRAM = (s) => {
  const t = String(s || '').replace(/[^\p{L}\p{N}]+/gu, '')
  const out = new Set()
  for (let i = 0; i < t.length - 1; i += 1) out.add(t.slice(i, i + 2))
  if (!out.size && t) out.add(t)
  return out
}

/** 名词主干：把虚词、数字、动词尾巴切掉，只留「说的是谁」。 */
function stemOf(text, { keepNumbers = false } = {}) {
  let s = String(text || '').replace(/[，。；：、！？,.!?;:%]/g, ' ')
  if (!keepNumbers) s = s.replace(/\d+(\.\d+)?/g, ' ')
  return s
    // 去掉虚词和常见叙述动词：它们换句话就会被改写，留着只会拉低重合度
    .replace(/(涨到|涨了|调整为|调整到|变成|改为|掉到|降到|升到|以后|之前|之后|的|了|着|过|是|在|用|把|被|让|和|与|及|或|就|都|也|还|会|能|要|需要|应该|可以|已经|一直)/g, ' ')
    .replace(/\s+/g, '')
}

export function rewriteOf(a, b) {
  // 数字留着：同一件事换了说法，「27 辆」「380 元」这些硬事实必须对得上，
  // 否则「月租涨到 380」和「月租涨到 480」会被并成一条。
  const A = stemOf(a, { keepNumbers: true })
  const B = stemOf(b, { keepNumbers: true })
  if (!A || !B) return false
  // 数字按整段比：命中的数字本身算一个「词」，否则数字噪声会把覆盖率拉低
  const numsA = (String(a).match(/\d+(\.\d+)?/g) || [])
  const numsB = new Set(String(b).match(/\d+(\.\d+)?/g) || [])
  const numShared = numsA.filter((n) => numsB.has(n)).length
  const numCover = numsA.length ? numShared / numsA.length : 1

  const ga = GRAM(A)
  const gb = GRAM(B)
  if (!ga.size || !gb.size) return false
  let shared = 0
  for (const g of ga) if (gb.has(g)) shared += 1
  // 「覆盖度」而不是 Jaccard：改写常常只是多加了修饰，一方被另一方吃掉
  const cover = shared / Math.min(ga.size, gb.size)
  const ratio = Math.min(A.length, B.length) / Math.max(A.length, B.length)
  // 换成截断坐标轴：两句毫无共同词时 cover=0、ratio=1 也不该算改写
  if (cover < 0.5) return false
  if (ratio < 0.45) return false
  // 数字对得上（27 辆、380 元）就基本是同一件事，长度差可以更宽
  if (numCover >= 0.8 && numsA.length >= 1 && cover >= 0.5) return true
  return cover >= 0.68 && ratio >= 0.55
}

/**
 * 把新条目并进已存在的条目。
 * @returns {{ merged: boolean, item: object|null, reason?: string }}
 */
export function mergeInto(store, item, { now = Date.now() } = {}) {
  const all = store.all()
  for (const old of all) {
    if (old.archivedAt) continue
    if (String(old.id) === String(item.id)) continue
    const sameCtx = !old.context || !item.context || old.context === item.context
    const exact = old.text === item.text || nearDuplicate(old.text, item.text)
    const rewritten = sameCtx && rewriteOf(old.text, item.text)
    if (!exact && !rewritten) continue

    const stronger = [old.tier, item.tier].includes(0) ? 0 : Math.max(old.tier, item.tier)
    const patched = {
      ...old,
      tier: stronger,
      lastHit: now,
      hitDays: (old.hitDays || 0) + 1,
      hits: (old.hits || 0) + 1,
    }
    // 后一句更长更完整 → 正文换成新的，旧正文留在 revisions 里可溯源
    const newer = rewritten && String(item.text).length > String(old.text).length + 6
    if (newer) {
      patched.revisions = [...(old.revisions || []), { field: 'text', from: old.text, to: item.text, at: now, by: 'rule' }].slice(-10)
      patched.text = item.text
      patched.supersedes = [...new Set([...(old.supersedes || []), old.text])].slice(-5)
    }
    restamp(patched, 'rule', now)
    store.save(patched)
    store.audit('merge', { id: old.id, from: item.id, tier: stronger, why: rewritten ? 'rewrite' : 'near-dup' })
    return { merged: true, item: patched, reason: rewritten ? 'rewrite' : 'near-dup' }
  }
  return { merged: false, item: null }
}

export const __internal = { stemOf, rewriteOf }