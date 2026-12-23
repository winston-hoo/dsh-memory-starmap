// 七日热层（P2）：纯派生的索引，可随时重建，不删改任何记忆正文。
// 进热层的是：锚点/身份层 + 近 7 天被「显式采用」的书房知识 + 当前会话/项目可用的情景条目。
// 检索、注入、打开面板都不进热层——只有显式 used（recordUsage）才算采用。
import { deriveFloor, promptEligible } from './floor.js'

const DAY = 86400000
export const HOT_TTL_DAYS = 7
export const HOT_KEY = 'hotIndex.v1'
/** 热层条目在召回打分里的轻微加成：只影响排序，不代表可信度。 */
export const HOT_BOOST = 0.06

export function computeHot(store, { now = Date.now(), cwd = '', sessionId = '' } = {}) {
  const ids = []
  const entries = []
  const seen = new Set()
  const push = (it, reason) => {
    if (seen.has(it.id)) return
    seen.add(it.id)
    ids.push(it.id)
    entries.push({
      id: it.id,
      reason,
      floor: deriveFloor(it),
      lastAdoptedAt: Number(it.lastAdoptedAt) || 0,
    })
  }
  const ttl = HOT_TTL_DAYS * DAY
  for (const it of store.all()) {
    if (!it) continue
    if (it.archivedAt || it.dormantAt || it.coldAt) continue
    if (it.reviewStatus === 'rejected' || it.reviewStatus === 'quarantined') continue
    const floor = deriveFloor(it)
    if (floor === 'basement') continue
    if (!promptEligible(it, { now, cwd, sessionId })) continue
    if (floor === 'anchor') { push(it, 'anchor'); continue }
    if (floor === 'contextual') { push(it, 'contextual'); continue }
    const adoptedAt = Number(it.lastAdoptedAt) || 0
    if (adoptedAt > 0 && now - adoptedAt >= 0 && now - adoptedAt <= ttl) push(it, 'adopted')
  }
  return { generatedAt: now, ttlDays: HOT_TTL_DAYS, cwd: String(cwd || ''), sessionId: String(sessionId || ''), count: ids.length, ids, entries }
}

/** 重建并持久化派生热层索引（kv: hotIndex.v1）。 */
export function saveHotIndex(store, opts = {}) {
  const data = computeHot(store, opts)
  const record = { ...data, savedAt: Date.now() }
  store.setJson(HOT_KEY, record)
  return record
}

export function getHotIndex(store) {
  const raw = store.getJson(HOT_KEY, null)
  return raw && typeof raw === 'object' && Array.isArray(raw.ids) ? raw : null
}

export function hotIdSet(store, opts = {}) {
  return new Set(computeHot(store, opts).ids)
}
