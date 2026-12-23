// 记忆的构造与盖章。写入前一次性算完，之后只读。
// id 单调递增（同毫秒多次写入靠序号区分），保证「注入顺序 = at 顺序 = rowid 顺序」。
import { createHash, randomUUID } from 'node:crypto'
import { CONTEXTUAL_TTL_DAYS, defaultFloorFor, defaultFloorReason, isFloor } from './floor.js'

const DAY = 86400000

let lastStamp = 0
let seq = 0
function nextId(now) {
  if (now > lastStamp) { lastStamp = now; seq = 0 } else seq += 1
  return 'mem_' + now.toString(36) + (seq ? String.fromCharCode(96 + Math.min(26, seq)) : '') + '_' + randomUUID().slice(0, 4)
}

export function hashOf(item) {
  const payload = [
    item.text,
    (item.tags || []).join('|'),
    String(item.secrecy),
    item.region,
  ].join('\u0000')
  return createHash('sha256').update(payload).digest('hex').slice(0, 32)
}

/**
 * 造一条记忆。
 * @param {string} text 记忆正文（一句话事实）
 * @param {object} opts
 */
export function makeItem(text, {
  grade,
  sessionId = '',
  turnSeq = null,
  cwd = '',
  context = '',
  source = 'manual',
  quote = '',
  at = Date.now(),
  by = 'rule',
  now = Date.now(),
  evidence = null,
  confidence = 1,
  floor = '',
  floorSetBy = '',
  floorReason = '',
} = {}) {
  const g = grade || {}
  const item = {
    id: nextId(now),
    text: String(text || '').trim(),
    region: g.region || 'knowledge',
    tags: Array.isArray(g.tags) ? g.tags : [],
    topics: Array.isArray(g.topics) ? g.topics : (Array.isArray(g.tags) ? g.tags : []),
    scope: g.scope || { kind: 'global', id: 'global', label: '全局', cwd: '' },
    tier: Number.isFinite(g.tier) ? g.tier : 2,
    secrecy: Number.isFinite(g.secrecy) ? g.secrecy : 1,
    importance: Number.isFinite(g.importance) ? g.importance : 0.5,
    at,
    // lastHit 表示「被真正用过」——召回才算。入库时置 0，别拿入库时间冒充召回时间：
    // 否则「从没被召回」和「刚入库」在数据上分不开（存量清洗曾经因此一条都判不出来）。
    lastHit: 0,
    hitDays: 0,
    S: 0, // 由初始稳定度公式补，写库时若为 0 视为「按公式算」
    source,
    sessionId,
    turnSeq,
    cwd,
    // 「项目 · 会话标题」：单条结论脱离上下文就没人看得懂，这段是它的锚点
    context: String(context || '').trim(),
    quote: quote || item_text_of(text),
    hits: 0,
    pinned: false,
    confidence: Number.isFinite(Number(confidence)) ? Number(confidence) : 1,
    evidence: evidence || [{ kind: source, at, sessionId, turnSeq, excerpt: quote || item_text_of(text) }],
    state: 'live', // live | outdated | superseded | dormant | archived
  }
  // 楼层：用户显式指定 > 按来源推导（LLM 自动产物不能直写书房/殿堂）
  const explicit = (floorSetBy === 'user' || floorSetBy === 'proposed') && isFloor(floor)
  item.floor = explicit ? floor : defaultFloorFor(item)
  item.floorSetBy = floorSetBy === 'user' && explicit ? 'user' : (floorSetBy === 'proposed' && explicit ? 'proposed' : 'source')
  item.floorReason = String(floorReason || defaultFloorReason(item.floor, source)).trim()
  const baseExpiry = g.expiresAt ?? (item.tier === 0 ? null : now + 30 * DAY)
  let expiresAt = baseExpiry
  if (item.floor === 'contextual') {
    // 客厅里的情境记忆必须有有效期：最多 7 天，且永不因 tier 0 变永久
    const cap = now + CONTEXTUAL_TTL_DAYS * DAY
    expiresAt = expiresAt == null ? cap : Math.min(Number(expiresAt) || cap, cap)
  }
  item.stamp = {
    v: 1,
    at: now,
    tier: item.tier,
    secrecy: item.secrecy,
    expiresAt,
    hash: hashOf(item),
    by,
  }
  return item
}

function item_text_of(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  return s.length > 120 ? s.slice(0, 119) + '…' : s
}

/** 改动内容时重新盖章（只改章，不动原始 stamp.at 的来源语义）。 */
export function restamp(item, by = 'user', now = Date.now(), { resetExpiry = false } = {}) {
  const existing = Number.isFinite(Number(item.stamp?.expiresAt)) && item.stamp?.expiresAt != null
    ? Number(item.stamp.expiresAt)
    : null
  let expiresAt = item.tier === 0 ? null : (resetExpiry ? now + 30 * DAY : (existing ?? now + 30 * DAY))
  if (item.floor === 'contextual') {
    const cap = now + CONTEXTUAL_TTL_DAYS * DAY
    expiresAt = existing == null ? cap : Math.min(existing, cap)
  }
  item.stamp = {
    ...(item.stamp || {}),
    v: 1,
    at: now,
    tier: item.tier,
    secrecy: item.secrecy,
    expiresAt,
    hash: hashOf(item),
    by,
  }
  return item
}

/** 追加一条修订流水，改内容不改历史。 */
export function revise(item, field, to, by = 'user', now = Date.now()) {
  const from = item[field]
  if (JSON.stringify(from) === JSON.stringify(to)) return item
  item.revisions = Array.isArray(item.revisions) ? item.revisions : []
  item.revisions.push({ at: now, by, field, from, to })
  item[field] = to
  return item
}

/**
 * 生命周期状态机。state 是**派生**字段：只要时间戳还在，状态就能重算出来，
 * 所以老库不用迁移——读的时候按时间戳推一遍即可。
 *
 *   live ──(被新结论推翻)──→ superseded ──(可唤醒)──→ live
 *   live ──(sweep 判定休眠)──→ dormant ──(命中/唤醒)──→ live
 *   live/dormant/superseded ──(归档)──→ archived
 */
const ORDER = { archived: 4, dormant: 3, superseded: 2, outdated: 1, live: 0 }

export function stateOf(it) {
  if (it.archivedAt) return 'archived'
  if (it.dormantAt) return 'dormant'
  if (it.supersededBy) return 'superseded'
  if (it.invalidAt) return 'outdated'
  return 'live'
}

/** 状态推进：只能往「更不活跃」走，除非显式唤醒。返回是否真的变了。 */
export function advance(item, state, now = Date.now()) {
  const from = stateOf(item)
  if (state === 'live') {
    let changed = false
    for (const key of ['archivedAt', 'dormantAt', 'invalidAt', 'supersededBy']) {
      if (item[key] !== undefined) { delete item[key]; changed = true }
    }
    if (changed) restamp(item, 'user', now)
    item.state = 'live'
    return changed
  }
  if ((ORDER[state] ?? 0) <= (ORDER[from] ?? 0)) return false
  if (state === 'archived') item.archivedAt = now
  if (state === 'dormant') item.dormantAt = now
  if (state === 'outdated') item.invalidAt = now
  restamp(item, 'user', now)
  item.state = state
  return true
}
