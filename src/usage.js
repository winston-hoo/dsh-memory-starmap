// 真实使用追踪：只有显式标记为已采用的条目才增长 hits / hitDays / lastHit。
// 恢复包的批量注入、兜底返回、面板浏览都不会经过这里。
import { initialStability } from './graph.js'

const dayKey = (now) => new Date(now).toISOString().slice(0, 10)

export function recordUsage(store, ids, { now = Date.now(), kind = 'used', query = '', source = 'tool' } = {}) {
  const unique = [...new Set((Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean))]
  const updated = []
  for (const id of unique) {
    const item = store.get(id)
    if (!item || item.archivedAt) continue
    const dates = Array.isArray(item.hitDates) ? item.hitDates.slice(-60) : []
    const key = dayKey(now)
    if (!dates.includes(key)) dates.push(key)
    item.hitDates = dates
    item.hits = (Number(item.hits) || 0) + 1
    item.hitDays = dates.length
    item.lastHit = now
    item.lastUsedAt = now
    item.S = Math.max(Number(item.S) || 0, initialStability(item))
    if (item.dormantAt) { delete item.dormantAt; item.wokeAt = now }
    item.state = item.supersededBy ? 'superseded' : item.invalidAt ? 'outdated' : 'live'
    store.save(item)
    updated.push(item.id)
  }
  if (updated.length) store.audit('usage', { kind, source, ids: updated, query: String(query || '').slice(0, 80) })
  return updated
}
