// 去重合并：同主体 + 高相似（bigram Jaccard ≥ 0.82）走「提升保留期」而不是新增。
import { nearDuplicate } from './extract.js'
import { restamp } from './item.js'

export function mergeInto(store, item) {
  const all = store.all()
  for (const old of all) {
    if (old.archivedAt) continue
    if (old.text === item.text || nearDuplicate(old.text, item.text)) {
      const stronger = [old.tier, item.tier].includes(0) ? 0 : Math.max(old.tier, item.tier)
      const patched = {
        ...old,
        tier: stronger,
        lastHit: Date.now(),
        hitDays: (old.hitDays || 0) + 1,
        hits: (old.hits || 0) + 1,
      }
      restamp(patched, 'rule')
      store.save(patched)
      store.audit('merge', { id: old.id, from: item.id, tier: stronger })
      return { merged: true, item: patched }
    }
  }
  return { merged: false, item: null }
}
