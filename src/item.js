// 一条记忆的构造与盖章。写入前一次性算完，之后只读。
import { createHash, randomUUID } from 'node:crypto'

export function hashOf(item) {
  const payload = [
    item.text,
    (item.tags || []).join('|'),
    String(item.secrecy),
    String(item.at),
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
} = {}) {
  const g = grade || {}
  const item = {
    id: 'mem_' + Date.now().toString(36) + '_' + randomUUID().slice(0, 6),
    text: String(text || '').trim(),
    region: g.region || 'knowledge',
    tags: Array.isArray(g.tags) ? g.tags : [],
    tier: Number.isFinite(g.tier) ? g.tier : 2,
    secrecy: Number.isFinite(g.secrecy) ? g.secrecy : 1,
    importance: Number.isFinite(g.importance) ? g.importance : 0.5,
    at,
    lastHit: at,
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
  }
  item.stamp = {
    v: 1,
    at: Date.now(),
    tier: item.tier,
    secrecy: item.secrecy,
    expiresAt: g.expiresAt ?? (item.tier === 0 ? null : Date.now() + 30 * 86400000),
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
export function restamp(item, by = 'user') {
  item.stamp = {
    ...(item.stamp || {}),
    v: 1,
    at: Date.now(),
    tier: item.tier,
    secrecy: item.secrecy,
    expiresAt: item.tier === 0 ? null : (item.stamp?.expiresAt ?? Date.now() + 30 * 86400000),
    hash: hashOf(item),
    by,
  }
  return item
}

/** 追加一条修订流水，改内容不改历史。 */
export function revise(item, field, to, by = 'user') {
  const from = item[field]
  if (JSON.stringify(from) === JSON.stringify(to)) return item
  item.revisions = Array.isArray(item.revisions) ? item.revisions : []
  item.revisions.push({ at: Date.now(), by, field, from, to })
  item[field] = to
  return item
}
