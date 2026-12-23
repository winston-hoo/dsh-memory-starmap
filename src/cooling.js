// 可逆冷却（P2）：只针对显式 opt-in 的书房知识；不删正文，随时可恢复或被新采用复活。
// opt-in 方式：条目字段 usageType（非空）或标签/主题里的 usage_type:<type>。
// 锚点/身份层/固定条目/永久档永不禁用；情景条目自然过期，进不了冷却；底层由 prune-v2 人工整理。
// 边界：最近一次采用（或 opt-in 登记时间）起恰好 7 天仍算热；超过 7×24h 才进 dry-run 候选。
import { deriveFloor } from './floor.js'

const DAY = 86400000
export const COOL_DAYS = 7
export const COOL_MS = COOL_DAYS * DAY

export function usageTypeOf(it) {
  const direct = String(it?.usageType || '').trim()
  if (direct) return direct.slice(0, 40)
  const pool = [...(Array.isArray(it?.tags) ? it.tags : []), ...(Array.isArray(it?.topics) ? it.topics : [])]
  for (const tag of pool) {
    const m = /^usage_type:(.+)$/i.exec(String(tag || '').trim())
    if (m && m[1].trim()) return m[1].trim().slice(0, 40)
  }
  return ''
}

export function isOptIn(it) {
  return Boolean(usageTypeOf(it))
}

/** 永不冷却：锚点/身份/固定/永久档/非书房层。 */
export function neverCool(it) {
  if (!it) return true
  if (it.pinned || it.pin || it.memoryType === 'identity' || Number(it.tier) === 0) return true
  return deriveFloor(it) !== 'knowledge'
}

/** 求条目的冷却依据时间：最近采用 → opt-in 登记时间 → 入库时间。拿不到有效时间则保持热（fail closed）。 */
export function coolBaseTime(it) {
  for (const v of [it?.lastAdoptedAt, it?.coolOptInAt, it?.at, it?.stamp?.at]) {
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) return n
  }
  return 0
}

export function coolingReport(store, { now = Date.now() } = {}) {
  const excluded = { notOptIn: 0, anchor: 0, notKnowledge: 0, inactive: 0, unknownTime: 0, cold: 0 }
  const candidates = []
  const cold = []
  let optedIn = 0
  let optedInLive = 0
  for (const it of store.all()) {
    const optIn = isOptIn(it)
    if (it.coldAt) {
      if (optIn) { excluded.cold += 1; cold.push({ id: it.id, text: String(it.text || '').slice(0, 60), coldAt: Number(it.coldAt), usageType: usageTypeOf(it) }) }
      continue
    }
    if (it.archivedAt || it.supersededBy) { if (optIn) excluded.inactive += 1; continue }
    const floor = deriveFloor(it)
    if (floor !== 'knowledge') {
      if (optIn) { if (floor === 'anchor') excluded.anchor += 1; else excluded.notKnowledge += 1 }
      continue
    }
    if (neverCool(it)) { if (optIn) excluded.anchor += 1; continue }
    if (!optIn) { excluded.notOptIn += 1; continue }
    optedIn += 1
    const base = coolBaseTime(it)
    if (!base) { excluded.unknownTime += 1; continue }
    optedInLive += 1
    if (now - base > COOL_MS) {
      candidates.push({
        id: it.id,
        text: String(it.text || '').slice(0, 80),
        usageType: usageTypeOf(it),
        lastAdoptedAt: Number(it.lastAdoptedAt) || 0,
        baseAt: base,
        coolAt: base + COOL_MS,
        overdueMs: now - base - COOL_MS,
        reason: `${COOL_DAYS} 天未显式采用`,
      })
    }
  }
  candidates.sort((a, b) => b.overdueMs - a.overdueMs)
  return {
    at: now,
    windowDays: COOL_DAYS,
    policy: '只冷却显式 opt-in（usageType 或标签 usage_type:<type>）的书房知识；锚点/身份/固定/永久档永不自动冷却；恰好 7 天仍热，超过 7×24h 才进候选；不删除正文，可随时恢复或被采用复活。',
    optedIn,
    optedInLive,
    candidates,
    cold,
    excluded,
  }
}

/** 可逆冷却：只接受当前候选集里的 id；其余跳过并说明原因。 */
export function applyCooling(store, ids, { now = Date.now() } = {}) {
  const list = [...new Set((Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean))]
  const report = coolingReport(store, { now })
  const allowed = new Map(report.candidates.map((c) => [c.id, c]))
  const cooled = []
  const skipped = []
  for (const id of list) {
    const cand = allowed.get(id)
    const it = store.get(id)
    if (!cand || !it) {
      skipped.push({ id, reason: '不在冷却候选内（未 opt-in / 锚点或固定 / 仍在 7 天热期 / 已归档）' })
      continue
    }
    it.coldAt = now
    it.coldReason = `${COOL_DAYS} 天未显式采用（usageType=${cand.usageType}）`
    store.save(it)
    cooled.push({ id, usageType: cand.usageType })
  }
  if (cooled.length) store.audit('cooling-apply', { ids: cooled.map((x) => x.id), now, windowDays: COOL_DAYS })
  return { cooled, skipped }
}

/** 恢复：清掉冷标记并从新采用账本时间起重新计热期。 */
export function restoreCooling(store, ids, { now = Date.now() } = {}) {
  const list = [...new Set((Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean))]
  const restored = []
  const skipped = []
  for (const id of list) {
    const it = store.get(id)
    if (!it) { skipped.push({ id, reason: '不存在' }); continue }
    if (!it.coldAt) { skipped.push({ id, reason: '未被冷却' }); continue }
    delete it.coldAt
    delete it.coldReason
    it.reheatedAt = now
    it.coolOptInAt = now
    store.save(it)
    restored.push(id)
  }
  if (restored.length) store.audit('cooling-restore', { ids: restored, now })
  return { restored, skipped }
}
