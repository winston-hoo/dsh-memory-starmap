// 真实采用追踪：只有显式标记为已采用的条目才增长 adoptionCount / lastAdoptedAt。
// 检索不是采用：recall、恢复包注入、兜底返回、面板浏览都不会经过这里。
// hits / hitDays 是旧版检索计数，保留做历史字段，不再累加、不参与排序/休眠/亮度。
import { initialStability } from './graph.js'

/**
 * 显式采用账本。只有调用方显式标记「用到了」才写：lastAdoptedAt / adoptionCount / 审计。
 * opId 为幂等键：同一 opId 下已经记过的条目不会重复累加（网络重试/双击安全）。
 * 采用会唤醒休眠条目；如果条目被冷却（coldAt），采用即复活（reheatedAt）。
 */
export function recordUsage(store, ids, { now = Date.now(), kind = 'used', query = '', source = 'tool', sessionId = '', opId = '' } = {}) {
  const unique = [...new Set((Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean))]
  const key = String(opId || '').trim().slice(0, 160)
  const done = new Set()
  if (key) {
    for (const ev of store.audits(500)) {
      if (ev.kind !== 'usage') continue
      const detail = ev.detail && typeof ev.detail === 'object' ? ev.detail : {}
      if (detail.opId !== key || !Array.isArray(detail.ids)) continue
      for (const id of detail.ids) done.add(String(id))
    }
  }
  const updated = []
  const skipped = []
  for (const id of unique) {
    if (done.has(id)) { skipped.push(id); continue }
    const item = store.get(id)
    if (!item || item.archivedAt) { skipped.push(id); continue }
    item.adoptionCount = (Number(item.adoptionCount) || 0) + 1
    item.lastAdoptedAt = now
    // 兼容字段：lastHit/lastUsedAt 仍表示最近一次「显式采用」时间，供衰减/唤醒使用
    item.lastHit = now
    item.lastUsedAt = now
    item.S = Math.max(Number(item.S) || 0, initialStability(item))
    if (item.dormantAt) { delete item.dormantAt; item.wokeAt = now }
    if (item.coldAt) { delete item.coldAt; delete item.coldReason; item.reheatedAt = now }
    item.state = item.supersededBy ? 'superseded' : item.invalidAt ? 'outdated' : 'live'
    store.save(item)
    updated.push(item.id)
  }
  if (updated.length) {
    store.audit('usage', {
      kind, source, ids: updated, at: now,
      query: String(query || '').slice(0, 80),
      sessionId: String(sessionId || '').slice(0, 80),
      opId: key,
    })
  }
  return updated
}

/** 今日采用 / 冷却进度只读视图用的轻量查询（不含正文）。 */
export function usageOverview(store, { now = Date.now() } = {}) {
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0)
  const all = store.all().filter((it) => !it.archivedAt)
  const adoptedToday = all.filter((it) => Number(it.lastAdoptedAt) >= dayStart.getTime())
  const today = store.audits(500).filter((ev) => ev.kind === 'usage' && Number(ev.at) >= dayStart.getTime())
  let todayAdoptions = 0
  for (const ev of today) todayAdoptions += Array.isArray(ev.detail?.ids) ? ev.detail.ids.length : 0
  return {
    at: now,
    dayStart: dayStart.getTime(),
    todayAdoptions,
    adoptedToday: adoptedToday
      .sort((a, b) => Number(b.lastAdoptedAt) - Number(a.lastAdoptedAt))
      .map((it) => ({
        id: it.id,
        text: String(it.text || '').slice(0, 60),
        adoptionCount: Number(it.adoptionCount) || 0,
        lastAdoptedAt: Number(it.lastAdoptedAt),
        cold: Boolean(it.coldAt),
      })),
    recentAudit: store.audits(20).filter((ev) => ev.kind === 'usage'),
  }
}
