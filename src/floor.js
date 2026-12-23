// 记忆分层（记忆宫殿的「楼层」）。只决定「默认能不能被模型看见」与默认去向，不删除任何记忆。
//
//   anchor     殿堂：用户显式固定（pinned/identity）的锚点，常驻提示词（受预算限制）
//   knowledge  书房：用户确认过的长期知识（手写、工具显式写入、审核通过），按需召回
//   contextual 客厅：自动捕获的当前情境，只在当前会话/项目有效，带有效期
//   basement   储藏室：未复核/过期/低值/被推翻，永不默认进入提示词，只能下潜检索（dive）
export const FLOORS = ['anchor', 'knowledge', 'contextual', 'basement']
export const FLOOR_NAMES = { anchor: '殿堂', knowledge: '书房', contextual: '客厅', basement: '储藏室' }
export const FLOOR_DESC = {
  anchor: '用户显式固定（置顶/身份）的锚点，常驻提示词（受预算限制）',
  knowledge: '用户确认过的长期知识（手写、工具显式写入、审核通过），按需召回',
  contextual: '自动捕获的当前情境，只在当前会话/项目有效，带有效期',
  basement: '未复核/过期/低值/被推翻，永不默认进入提示词，只能下潜检索',
}
export const CONTEXTUAL_TTL_DAYS = 7
export const ANCHOR_LIMIT = 20

const DAY = 86400000

export function isFloor(v) {
  return FLOORS.includes(v)
}

/** 按来源推导默认楼层：LLM 自动产物永远只能到客厅或储藏室，不能直写书房/殿堂。 */
export function defaultFloorFor(it) {
  if (!it) return 'basement'
  if (it.pinned || it.pin || it.memoryType === 'identity') return 'anchor'
  if (it.reviewStatus === 'accepted' || it.reviewedAt) return 'knowledge'
  const src = String(it.source || '')
  if (src === 'manual' || src === 'tool' || src === 'user-direct' || src === 'event') return 'knowledge'
  if (src === 'auto') return 'contextual'
  return 'basement'
}

/** 生效楼层：用户显式指定的层优先；其余一律按来源推导，不信任模型自报的层。 */
export function deriveFloor(it) {
  if (!it) return 'basement'
  // user：用户显式选择；proposed：LLM 提议的客厅情境（晋升提议会被 gate 拦进收件箱，不会直接生效）
  if ((it.floorSetBy === 'user' || it.floorSetBy === 'proposed') && isFloor(it.floor)) return it.floor
  return defaultFloorFor(it)
}

export function defaultFloorReason(floor, source = '') {
  if (floor === 'knowledge') return (source === 'manual' || source === 'event') ? '用户手写，落书房' : '显式工具写入，落书房'
  if (floor === 'contextual') return '自动捕获的当前情境，限期有效，未复核'
  if (floor === 'anchor') return '用户显式固定的锚点'
  if (floor === 'basement') return 'LLM 扫描/未复核产物，沉底待审'
  return ''
}

/** 统一写入契约：谁可以把记忆直接写进哪一层。 */
export function canWrite(floor, origin = 'llm') {
  if (!isFloor(floor)) return false
  if (origin === 'user') return true
  if (origin === 'tool') return floor !== 'anchor'
  // LLM / 规则自动抽取：只能落客厅或储藏室，书房要经用户审核，殿堂只收显式固定
  return floor === 'contextual' || floor === 'basement'
}

function samePath(a, b) {
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const x = norm(a)
  return Boolean(x) && x === norm(b)
}

/**
 * 检查一条记忆当前能否默认进入提示词/召回池，返回原因。
 * @returns {{ok:boolean, floor:string, reason:string}}
 */
export function floorAccess(it, { now = Date.now(), cwd = '', sessionId = '' } = {}) {
  if (!it) return { ok: false, floor: 'basement', reason: 'missing' }
  const floor = deriveFloor(it)
  if (it.archivedAt || it.dormantAt) return { ok: false, floor, reason: 'inactive' }
  const rs = String(it.reviewStatus || '')
  if (rs === 'rejected' || rs === 'quarantined') return { ok: false, floor, reason: 'rejected' }
  if (floor === 'basement') return { ok: false, floor, reason: 'basement' }
  // 殿堂/书房里被推翻或过时的条目仍按原语义可召回（标注 [已被推翻]/可能已过期），由用户看到警示；
  // 客厅里的失效条目则不再作为当前情境注入。
  if (floor === 'anchor' || floor === 'knowledge') return { ok: true, floor, reason: (it.supersededBy || it.invalidAt) ? 'flagged' : 'ok' }
  if (it.supersededBy || it.invalidAt) return { ok: false, floor, reason: 'inactive' }
  // contextual：必须当前会话/项目匹配且未过期
  const expiresAt = Number(it.stamp?.expiresAt)
  if (!Number.isFinite(expiresAt)) return { ok: false, floor, reason: 'no-ttl' }
  if (expiresAt <= now) return { ok: false, floor, reason: 'expired' }
  const inScope = (sessionId && it.sessionId && it.sessionId === sessionId) || (cwd && it.cwd && samePath(it.cwd, cwd))
  if (!inScope) return { ok: false, floor, reason: 'out-of-scope' }
  return { ok: true, floor, reason: 'ok' }
}

export function promptEligible(it, opts = {}) {
  return floorAccess(it, opts).ok
}
