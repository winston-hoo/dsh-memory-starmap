// 交给模型的记忆工具。收敛成一个 `memory`，旧名（memory_write/recall/forget）继续可用。
//
// 检索：BM25（倒排索引）→ 时间衰减 → 结果预算。三条硬规矩：
//   1) 宁可少给，不给错的：弱匹配门槛没过就不进榜；宽松兜底默认关闭，只有调用方显式 allowLoose 才给
//   2) L3 机密默认不出库
//   3) 每条结果都带出处（哪个项目/哪次会话/什么时候），因为「谁在什么情况下说的」比话本身重要
import { classify } from './classify.js'
import { makeItem, restamp, hashOf } from './item.js'
import { initialStability } from './graph.js'
import { contextOf } from './extract.js'
import { queryTerms } from './query.js'
import { redact } from './redact.js'
import { packRecovery, packetView } from './recovery.js'
import { recordUsage } from './usage.js'
import { listCandidates, reviewCandidate } from './inbox.js'
import { deriveFloor, FLOOR_NAMES, promptEligible } from './floor.js'
import { hotIdSet, HOT_BOOST } from './hot.js'

const str = (description) => ({ type: 'string', description })
const int = (description) => ({ type: 'integer', description })
const num = (description) => ({ type: 'number', description })

export const REGIONS = ['person', 'event', 'knowledge', 'core']
const TIER_WORDS = { 永久: 0, 重要: 3, 一般: 2, 小事: 5, 琐碎: 1, 短暂: 4 }
const TIER_NAMES = ['永久', '琐碎', '一般', '重要', '短暂', '小事']

const DAY = 86400000
const DORMANT_FACTOR = 0.6
const OUTDATED_FACTOR = 0.9

// 结果预算：一次召回最多塞这么大，超了就按分数从低往高砍条目，不砍字段。
// 模型上下文就那么多，100 条记忆挤掉一整段对话代码是净亏。
export const RECALL_BUDGET = 4096

/**
 * 时间衰减：越久没被想起越轻，但只对「温度」打折，不改变排序的相对关系。
 * 半衰期按保留期走：永久 720 天，一般 180 天，小事 60 天。
 */
const HALF_LIFE = [720, 90, 180, 365, 120, 60]
function decay(it, now) {
  if (it.dormantAt) return DORMANT_FACTOR
  const tier = Number(it.tier)
  const half = (HALF_LIFE[Number.isFinite(tier) ? tier : 2] || 180) * DAY
  const ref = Number(it.lastHit) || Number(it.at) || now
  const age = Math.max(0, now - ref)
  return 0.5 + 0.5 * Math.pow(0.5, age / half) // 0.5–1.0，永不归零
}

/**
 * 关键词覆盖：查询词里有多大比例能在条目里找到。
 * 门槛守在这里，宽松兜底也靠它区分「沾了一个词」和「一个都没沾」。
 */
function coverage(matched, terms) {
  if (!terms.length || !matched || !matched.size) return 0
  // 中文整段词权重 1，bigram 只有 0.5：查询里的长词被整体命中才算「真读懂了」
  let got = 0
  let total = 0
  for (const t of terms) {
    const w = /[\u3400-\u4dbf\u4e00-\u9fff]/.test(t) && t.length <= 2 ? 0.5 : 1
    total += w
    if (matched.has(t)) got += w
  }
  return total > 0 ? got / total : 0
}

// 低于这个覆盖率不进榜：查「召回 弱匹配 门槛」，只沾一个「召回」的条目没有参考价值。
const MIN_COVERAGE = 0.5
// 倒排完全没命中时的兜底（极短查询、纯符号），走子串扫描
const FALLBACK_MIN = 0.34

function substringScore(text, query) {
  const t = String(text || '').toLowerCase()
  const q = String(query || '').toLowerCase().trim()
  if (!q || !t) return 0
  if (t.includes(q)) return 1
  const grams = new Set()
  const clean = q.replace(/[^\p{L}\p{N}]+/gu, '')
  for (let i = 0; i < clean.length - 1; i += 1) grams.add(clean.slice(i, i + 2))
  if (!grams.size) return 0
  let hit = 0
  for (const g of grams) if (t.includes(g)) hit += 1
  return hit / grams.size
}

/**
 * 子串兜底时的「覆盖率」：命中几个查询词 / 一共几个查询词。
 * 不能拿 bigram 命中率当覆盖率——「这个项目挺好的」对「项目 技术选型 架构」
 * 的 bigram 命中率只有 0.14，但那一个词是真命中了，值得进宽松兜底。
 */
function termCoverage(text, terms) {
  if (!terms.length) return 0
  const hay = String(text || '').toLowerCase()
  let hit = 0
  for (const t of terms) if (hay.includes(String(t).toLowerCase())) hit += 1
  return hit / terms.length
}

/**
 * 排序主入口。index 可为 null（老库/测试未建索引时退回子串扫描）。
 * 返回全部候选（含分数与覆盖率），是否截断由调用方按预算决定。
 */
export function rank(pool, query, now = Date.now(), { index = null, minCoverage = MIN_COVERAGE } = {}) {
  const terms = queryTerms(query)
  const byId = new Map(pool.map((it) => [String(it.id), it]))
  const scored = []
  const maxBm25 = []

  if (index && terms.length) {
    const { scores, matched } = index.search(terms)
    for (const [id, bm25] of scores) {
      const it = byId.get(String(id))
      if (!it) continue
      const cov = coverage(matched.get(id), terms)
      if (cov < minCoverage) continue
      maxBm25.push(bm25)
      scored.push({ it, bm25, cov, terms: matched.get(id) })
    }
    // BM25 是开区间，先按本次命中的最大值归一再混合，避免绝对分随库大小漂
    const top = maxBm25.length ? Math.max(...maxBm25) : 1
    for (const row of scored) {
      row.rel = top > 0 ? row.bm25 / top : 0
      row.score = finalScore(row, it => it, now)
    }
  } else {
    for (const it of pool) {
      const hay = [it.text, ...(it.tags || []), it.context || ''].join(' ')
      const kw = substringScore(hay, query)
      const cov = termCoverage(hay, terms)
      // 兜底档：沾到一个整词（cov ≥ 1/词数）或者 bigram 命中率够高才算
      const floor = terms.length ? 1 / terms.length : FALLBACK_MIN
      // 兜底档只给「真的跨过了一个整词」的：没有倒排索引时这就是唯一判据
      if (cov < floor) continue
      scored.push({ it, rel: Math.max(kw, cov), cov, bm25: 0, fallback: cov < 1 - 1e-9 })
    }
    for (const row of scored) row.score = finalScore(row, it => it, now)
  }

  scored.sort((a, b) => b.score - a.score || (b.cov || 0) - (a.cov || 0))
  return { rows: scored, terms }
}

function finalScore(row, _pick, now) {
  const it = row.it
  const imp = Number(it.importance) || 0.5
  // 相关性占大头；重要度高的更该被想起（用户自己标了「重要」）。
  // 子串兜底没有 BM25 分，用 cov 顶 rel 但压一档，保证排在过门槛的后面。
  // 不再用 hits/亮度加权：命中数不代表有用，没被真实采用过的记忆不该因此排前面。
  const rel = row.fallback ? Math.min(0.45, (row.cov || 0) * 0.5) : row.rel
  let score = rel * 0.70 + (row.cov || 0) * 0.18 + imp * 0.07 + (it.invalidAt ? 0 : 0.05)
  if (it.invalidAt) score *= OUTDATED_FACTOR
  score *= decay(it, now)
  return score
}

/** 检索 + 预算裁剪。返回 { rows, loose, truncated, terms }。
 *  出口统一脱敏：row.it 和 row.it.quote 都是展示用的副本，原文只在库里（脱敏层只管展示，不改存储）。 */
export function recall(store, { query, limit = 5, includeSecret = false, now = Date.now(), index = null, budget = RECALL_BUDGET, allowLoose = false, dive = false, cwd = '', sessionId = '' }) {
  const visible = (it) => {
    if (it.archivedAt || it.dormantAt) return false
    if (it.reviewStatus === 'rejected' || it.reviewStatus === 'quarantined') return false
    if (!includeSecret && Number(it.secrecy) >= 3) return false
    return true
  }
  const all = store.all()
  // 默认只查可信层（锚点 / 已确认的书房 / 当前会话或项目的未过期情境）；
  // dive:true 才下潜到储藏室（未复核、过期、低值、被推翻），结果只作线索。
  const pool = dive
    ? all.filter((it) => visible(it) && deriveFloor(it) === 'basement' && !it.supersededBy && !it.invalidAt)
    : all.filter((it) => visible(it) && promptEligible(it, { now, cwd, sessionId }))
  const cap = Math.max(1, Math.min(30, Number(limit) || 5))
  let { rows, terms } = rank(pool, query, now, { index })
  // 七日热层：锚点/近 7 天显式采用的书房知识/当前项目情景条目优先装入（轻微加成，不改可信度判定）。
  if (!dive && rows.length) {
    const hot = hotIdSet(store, { now, cwd, sessionId })
    if (hot.size) {
      for (const row of rows) {
        if (!hot.has(String(row.it.id))) continue
        row.hot = true
        row.score = Math.min(1.2, (Number(row.score) || 0) + HOT_BOOST)
      }
      rows.sort((a, b) => b.score - a.score || (b.cov || 0) - (a.cov || 0))
    }
  }
  // 宽松兜底默认关闭：没有足够匹配就返回空，不拿沾边噪声凑数。
  if (!allowLoose) rows = rows.filter((r) => !r.fallback)
  if (!rows.length && allowLoose) {
    // 调用方显式允许：一条都没过门槛时走子串兜底（逐条标 [宽松匹配]，模型自己决定信不信）
    rows = rank(pool, String(query || ''), now, { index: null }).rows
  } else if (allowLoose && rows.length < cap) {
    // 过了门槛但不够数：只有「真的沾了词」的条目才补，纯 bigram 噪声不补。
    // 补进来的排在后面、打 [宽松匹配] 标记，模型自己决定信不信。
    const seen = new Set(rows.map((r) => String(r.it.id)))
    const minCov = terms.length ? 1 / terms.length : FALLBACK_MIN
    const extra = rank(pool, String(query || ''), now, { index: null }).rows
      .filter((r) => !seen.has(String(r.it.id)) && (r.cov || 0) >= minCov - 1e-9)
    if (extra.length) rows = [...rows, ...extra]
  }
  rows = rows.slice(0, cap)

  // 预算：按渲染后的字符数砍，从最低分开始砍到放得下为止
  let used = 0
  const kept = []
  let truncated = false
  for (const row of rows) {
    const cost = renderLine(row.it, kept.length + 1, now).length + 1
    if (kept.length && used + cost > budget) { truncated = true; break }
    kept.push(row)
    used += cost
  }
  return { rows: kept.map((row) => ({ ...row, dive: Boolean(dive), it: { ...row.it, text: redact(row.it.text), quote: row.it.quote ? redact(row.it.quote) : row.it.quote } })), loose: kept.some((r) => r.fallback), truncated, terms, used, dive: Boolean(dive) }
}

/** 单条记忆的展示行。出处必须带，日期必须 UTC 日粒度，机型/敏感值脱敏。 */
export function renderLine(it, index, now = Date.now()) {
  const when = new Date(it.at || it.lastHit || now).toISOString().slice(0, 10)
  const flag = it.invalidAt ? '（当时的情形，可能已过时）' : ''
  const sec = Number(it.secrecy) >= 3 ? '[机密] ' : ''
  const state = it.supersededBy ? '[已被推翻] ' : ''
  const ctx = it.pin ? '[钉住] ' : it.context ? `〔${it.context}〕` : ''
  const tags = (it.tags || []).length ? ' · ' + it.tags.join('/') : ''
  const idx = index ? `${index}. ` : ''
  return `${idx}${ctx}${sec}${state}${redact(it.text)}${flag}　— ${when}${tags}`
}

/** 检索结果 → 结构化条目（给面板/客户端用，不含渲染文本）。 */
export function toItemView(row) {
  const it = row.it
  const floor = deriveFloor(it)
  return {
    id: it.id,
    text: redact(it.text),
    context: it.context || '',
    at: it.at,
    region: it.region,
    secrecy: it.secrecy,
    pinned: Boolean(it.pin || it.pinned),
    floor,
    floorName: FLOOR_NAMES[floor] || floor,
    dive: Boolean(row.dive),
    hot: Boolean(row.hot),
    confidence: Number.isFinite(Number(it.confidence)) ? Number(it.confidence) : 1,
    evidence: Array.isArray(it.evidence) ? it.evidence : [],
    topics: it.topics || [],
    scope: it.scope || null,
    state: it.archivedAt ? 'archived' : it.dormantAt ? 'dormant' : it.supersededBy ? 'superseded' : it.invalidAt ? 'outdated' : 'live',
    supersededBy: it.supersededBy || '',
    score: Number((row.score || 0).toFixed(3)),
    coverage: Number((row.cov || 0).toFixed(2)),
  }
}

/** 写一条记忆：判级 → 锚点 → 去重 → 入库。工具和自动捕获共用。 */
export function writeItem(store, { text, args = {}, cfg = {}, cwd, source = 'tool', by = 'model', now = Date.now() }) {
  const body = String(text || '').trim()
  if (!body) throw new Error('text 不能为空')
  if (body.length > 400) throw new Error('一条记忆最多 400 字，请拆成几条')
  const force = {}
  if (args.region && REGIONS.includes(args.region)) force.region = args.region
  if (Number.isFinite(Number(args.importance))) force.importance = Math.max(0, Math.min(1, Number(args.importance)))
  if (Number.isFinite(Number(args.secrecy))) force.secrecy = Math.max(0, Math.min(3, Number(args.secrecy)))
  if (args.tier && TIER_WORDS[args.tier] !== undefined) force.tier = TIER_WORDS[args.tier]

  const grade = classify(body, { sessionSecrecy: cfg.defaultSecrecy ?? 1, cwd, force })
  if (Array.isArray(args.tags) && args.tags.length) grade.tags = [...new Set([...args.tags, ...grade.tags])].slice(0, 8)
  const item = makeItem(body, {
    grade,
    cwd,
    source,
    by,
    context: String(args.context || '').trim() || contextOf(cwd, ''),
    now,
    confidence: source === 'tool' ? 1 : Number.isFinite(Number(args.confidence)) ? Number(args.confidence) : 1,
    evidence: Array.isArray(args.evidence) ? args.evidence : [{ kind: source === 'tool' ? 'user-direct' : 'write', at: now, sessionId: args.sessionId || '', turnSeq: args.turnSeq ?? null, excerpt: redact(body).slice(0, 160) }],
  })
  if (Array.isArray(args.topics) && args.topics.length) {
    item.topics = [...new Set([...args.topics.map(String), ...(item.topics || [])])].slice(0, 8)
    item.tags = item.topics
  }
  if (String(args.scope || '') === 'global') item.scope = { kind: 'global', id: 'global', label: '通用' }
  else if (args.scope && typeof args.scope === 'object' && args.scope.id) item.scope = args.scope
  // 去重：同 id / 同 hash 视为同一条，不重复入库（丢手差不该给用户两条一样的记忆）
  const hash = hashOf(item)
  const dup = store.findByHash ? store.findByHash(hash) : null
  if (dup) return { item: dup, duplicate: true }
  store.save(item)
  if (store.audit) store.audit(source === 'tool' ? 'tool-write' : 'auto-write', { id: item.id, secrecy: item.secrecy, tier: item.tier })
  return { item, duplicate: false }
}

/** 判断一条新记忆是否在推翻某条旧记忆（同锚点 + 高度重叠 + 结论相反或明确修订）。 */
export function findSuperseded(store, item, { index = null } = {}) {
  if (!store.all) return []
  const terms = queryTerms(item.text)
  if (terms.length < 2) return []
  const out = []
  for (const it of store.all()) {
    if (String(it.id) === String(item.id)) continue
    if (it.invalidAt || it.archivedAt || it.supersededBy) continue
    if (item.context && it.context && item.context !== it.context) continue
    const overlap = (it.tags || []).filter((t) => (item.tags || []).includes(t)).length
    const shared = terms.filter((t) => String(it.text).toLowerCase().includes(t)).length
    const ratio = shared / terms.length
    // 「专用名词」渠道：两边都有同一个英文/大小写混合标识符（OpenClaw、NapCat），
    // 说明讲的是同一个东西，即使整句措辞完全不同
    const properA = new Set((String(item.text).match(/[A-Za-z][A-Za-z0-9_.-]{2,}/g) || []).map((w) => w.toLowerCase()))
    const properShared = (String(it.text).match(/[A-Za-z][A-Za-z0-9_.-]{2,}/g) || [])
      .map((w) => w.toLowerCase())
      .filter((w) => properA.has(w) && w.length >= 4)
    if (ratio >= 0.6 || (overlap >= 2 && ratio >= 0.4) || properShared.length >= 1) out.push(it)
  }
  return out.slice(0, 3)
}

/** 「说法变了」：同一件事里，一方说不要/换掉/改成，另一方是它推翻了的样子。 */
const OPPOSE = /(不要再|别再用|不要用|换成|改成|改为|取代|放弃|废弃|停用|不采用|不再|否掉)/
const NEGATE = /(不要|别|不能|禁止|废弃|停用|放弃|不再)/

/**
 * 新写了一条记忆后，把被它推翻的旧结论标成 superseded。
 * 判据比 findSuperseded 严：必须有明确的「改口」措辞，且同锚点（context 或标签）。
 * 只打标记，不删除、不改时间戳 —— 召回时旧条目会带「已被推翻」前缀，可以随时唤醒。
 */
export function markSuperseded(store, item, now = Date.now()) {
  const cands = findSuperseded(store, item, {})
  if (!cands.length) return []
  const said = String(item.text || '')
  const changed = []
  for (const old of cands) {
    const prev = String(old.text || '')
    if (!OPPOSE.test(said) && !OPPOSE.test(prev)) continue
    // 两句话的否定极性不同才算「改口」，否则只是又强调了一遍
    const flip = NEGATE.test(said) !== NEGATE.test(prev)
    if (!flip && !OPPOSE.test(said)) continue
    const next = { ...old, supersededBy: item.id, supersededAt: now }
    next.state = 'superseded'
    restamp(next, 'rule', now)
    store.save(next)
    store.audit?.('supersede', { id: old.id, by: item.id, why: 'flip' })
    changed.push(old)
  }
  return changed
}

function push(offs, tools, def) {
  const off = tools.register(def)
  offs.push(off)
  return off
}

/** 把 action 归一化：兼容老的三个工具名。 */
function normalizeAction(args, toolName) {
  if (toolName === 'memory_write') return 'write'
  if (toolName === 'memory_recall') return 'recall'
  if (toolName === 'memory_forget') return 'forget'
  const a = String(args?.action || '').trim().toLowerCase()
  if (a) return a
  if (Array.isArray(args?.ids) && args.ids.length) return 'used'
  // 只给了 mode=wip|handoff|origin（没有 id）：那是要恢复现场，不是要归档
  if (args?.mode && ['wip', 'handoff', 'origin'].includes(String(args.mode))) return 'recover'
  if (args?.query) return 'recall'
  if (args?.id && (args?.mode || args?.reason || args?.restore)) return 'forget'
  if (args?.id && !args?.text) return 'get'
  return 'write'
}

export function registerTools(tools, { getStore, getCwd, cfg, getIndex = () => null, getSessionId = () => '' }) {
  const offs = []

  const SCHEMA = {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['write', 'recall', 'get', 'forget', 'recover', 'stats', 'used', 'resolve', 'inbox'], description: 'write 记 / recall 查 / used 标采用 / get 取 / forget 休眠归档 / recover 取现场 / inbox 审候选 / resolve 标失效 / stats 统计' },
      text: str('要记住的事实，一句话（≤200 字）'),
      context: str('属于哪件事；留空按当前目录推断'),
      tags: { type: 'array', items: { type: 'string' }, description: '标签' },
      topics: { type: 'array', items: { type: 'string' }, description: '语义主题，不要填项目目录名' },
      scope: { type: 'string', description: 'global=跨项目通用；缺省按当前项目' },
      region: { type: 'string', enum: REGIONS, description: 'person 人物 / event 经历 / knowledge 知识 / core 核心' },
      importance: num('重要度 0–1，默认 0.5'),
      secrecy: int('密级 0 公开 / 1 个人 / 2 敏感 / 3 机密'),
      tier: { type: 'string', enum: ['永久', '重要', '一般', '小事', '琐碎', '短暂'], description: '保留期' },
      query: str('查什么：关键词或一句话'),
      id: str('记忆 id'),
      limit: int('最多几条，默认 5'),
      allowLoose: { type: 'boolean', description: 'recall: 宽松兜底（默认 false，仅作低可信线索）' },
      dive: { type: 'boolean', description: 'recall: 下潜储藏室搜底层旧料（仅供参考），默认 false' },
      ids: { type: 'array', items: { type: 'string' }, description: 'used: 本轮实际采用了哪些记忆（按 id）；只标真正用到的' },
      opId: str('used: 幂等键，同一 opId 只计一次'),
      status: { type: 'string', enum: ['', 'pending', 'accepted', 'rejected'], description: 'inbox: 筛选状态，缺省 pending' },
      includeSecret: { type: 'boolean', description: '含 L3 机密（默认排除）' },
      mode: { type: 'string', enum: ['sleep', 'archive', 'wip', 'handoff', 'origin', 'outdated', 'superseded', 'rollback', 'accept', 'reject'], description: 'forget: sleep/archive；recover: wip/handoff/origin；inbox: accept/reject；resolve: outdated/superseded/rollback' },
      reason: str('为什么不用了，会写进审计'),
      restore: { type: 'boolean', description: 'true = 从休眠/归档唤醒' },
    },
    required: [],
    additionalProperties: true,
  }

  const mainDef = {
    name: 'memory',
    description:
      '本机长期记忆库（纯本地，默认不自动记）。action=write 只记用户明确给出/确认的事实（含 topics/scope）；recall 按需只读检索（默认最多 5 条，只查可信层：锚点/已确认的书房/当前会话或项目的情境；底层需 dive:true 且仅供参考；宽松兜底需 allowLoose）；used 标记本轮真正采用/纠错的条目；get 取一条；inbox 查看待审候选；resolve 标记过时/被推翻/回滚；forget 休眠归档；recover 压缩后取回现场；stats 统计。',
    parameters: SCHEMA,
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { text: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: value.text || '完成' }],
    },
    async execute(args, execCtx) {
      const action = normalizeAction(args, '')
      const store = getStore()
      const cwd = getCwd()
      const sessionId = (() => { try { return String(getSessionId() || '') } catch { return '' } })()

      if (action === 'recall') {
        const index = getIndex()
        const { rows, loose, truncated, dive } = recall(store, {
          query: args?.query,
          limit: Number(args?.limit) || 5,
          includeSecret: args?.includeSecret === true,
          index,
          allowLoose: args?.allowLoose === true,
          dive: args?.dive === true,
          cwd,
          sessionId,
        })
        if (!rows.length) {
          return {
            ok: true, items: [],
            text: dive
              ? `储藏室（底层）里没有和「${args?.query || ''}」足够匹配的条目（可换关键词，或不用 dive 查可信层）。`
              : `记忆库里没有和「${args?.query || ''}」足够匹配的可信条目（可换更具体的关键词；底层线索需显式 dive:true，宽松线索需显式 allowLoose）。`,
          }
        }
        // 召回只读：返回结果不等于被采用，绝不能在这里改写 hits/lastHit。
        store.audit?.('recall', { query: String(args?.query || '').slice(0, 80), ids: rows.map((r) => r.it.id), loose, dive })
        const lines = rows.map((row, i) => renderLine(row.it, i + 1).replace(/^(\d+\. )/, `$1${row.dive ? '[底层·仅供参考] ' : ''}${row.fallback ? '[宽松匹配] ' : ''}`))
        const head = dive
          ? '（以下为储藏室底层条目，未复核/过期/低值的旧料，仅作线索，可信度低，不要当结论用）\n'
          : loose ? '（含 [宽松匹配] 条目：匹配不足，仅作线索，可信度低，不要当结论用）\n' : ''
        const tail = truncated ? '\n（还有更多命中，已按 4KB 预算截断；要更全就用更具体的关键词）' : ''
        return {
          ok: true,
          items: rows.map(toItemView),
          text: `${head}相关记忆 ${rows.length} 条（只是参考，未计入真实使用）：\n${lines.join('\n')}${tail}`,
        }
      }

      if (action === 'used') {
        const ids = Array.isArray(args?.ids) ? args.ids : args?.id ? [args.id] : []
        const updated = recordUsage(store, ids, { kind: args?.mode === 'correction' ? 'correction' : 'used', query: args?.query || '', source: 'tool', sessionId, opId: args?.opId || '' })
        return { ok: true, updated, text: updated.length ? `已记录真实采用：${updated.join('、')}（更新 lastAdoptedAt / adoptionCount，并唤醒休眠/冷却条目）` : '没有新记录的条目（不存在、已归档，或同一 opId 已记录过）。' }
      }

      if (action === 'inbox') {
        const mode = String(args?.mode || '').toLowerCase()
        if (['accept', 'reject'].includes(mode)) {
          const result = reviewCandidate(store, args?.id, mode, { reason: args?.reason || '', item: { text: args?.text || undefined, tags: args?.tags, topics: args?.topics, scope: args?.scope, region: args?.region, importance: args?.importance } })
          return { ok: result.ok, id: args?.id, status: result.status, item: result.item, text: result.ok ? (mode === 'accept' ? `已接收候选，落层「${FLOOR_NAMES[deriveFloor(result.item)] || ''}」：${result.item?.id || ''}` : '已驳回候选，默认召回与提示词都不再返回（原文仍在会话里）。') : result.message }
        }
        const status = args?.status ?? 'pending'
        const list = listCandidates(store, status).slice(-20).reverse()
        return {
          ok: true, count: list.length, candidates: list.map((c) => ({ id: c.id, confidence: c.confidence, reasons: c.reasons, at: c.at, text: redact(c.item?.text || ''), sessionId: c.sessionId })),
          text: list.length ? `待审核候选 ${list.length} 条（最近优先）：\n` + list.map((c, i) => `${i + 1}. [${c.id}] 置信度 ${c.confidence}｜${redact(c.item?.text || '')}${c.reasons?.length ? `\n   原因：${c.reasons.join('；')}` : ''}`).join('\n') + '\n用 memory action=inbox mode=accept/reject id=<候选id>；接收时可同时 text/topics/region 修正。' : '收件箱是空的。',
        }
      }

      if (action === 'resolve') {
        const current = store.get(args?.id)
        if (!current) throw new Error('这条记忆不存在：' + (args?.id || ''))
        const mode = String(args?.mode || 'outdated')
        const next = { ...current }
        if (mode === 'rollback') { delete next.invalidAt; delete next.invalidReason; delete next.supersededBy; next.state = 'live' }
        else if (mode === 'superseded') { next.supersededBy = String(args?.reason || args?.correctId || args?.by || 'user'); next.state = 'superseded'; next.resolvedAt = Date.now() }
        else { next.invalidAt = Date.now(); next.invalidReason = String(args?.reason || '用户确认不再适用').slice(0, 200); next.state = 'outdated' }
        store.save(next)
        store.audit('resolve', { id: next.id, mode, reason: args?.reason || '' })
        if (Array.isArray(args?.ids)) recordUsage(store, args.ids, { kind: 'correction', query: args?.query || '', source: 'tool' })
        return { ok: true, id: next.id, text: mode === 'rollback' ? '已恢复为有效。' : mode === 'superseded' ? '已标记为被推翻（留档，不删除）。' : '已标记为过时（留档，不删除）。' }
      }

      if (action === 'get') {
        const it = store.get(args?.id)
        if (!it) throw new Error('这条记忆不存在：' + (args?.id || ''))
        return {
          ok: true,
          items: [toItemView({ it, score: 1, cov: 1 })],
          text: renderLine(it, 0) + `\nid: ${it.id}\n分区: ${it.region}　密级: L${it.secrecy}　保留期: ${TIER_NAMES[it.tier] || '一般'}　重要度: ${it.importance}　楼层: ${FLOOR_NAMES[deriveFloor(it)] || deriveFloor(it)}` +
            (it.revisions?.length ? `\n修订 ${it.revisions.length} 次，最近一次: ${it.revisions.at(-1).field} → ${it.revisions.at(-1).to}` : ''),
        }
      }

      if (action === 'forget') {
        const current = store.get(args?.id)
        if (!current) throw new Error('这条记忆不存在：' + (args?.id || ''))
        const next = { ...current }
        if (args?.restore === true) {
          delete next.dormantAt
          delete next.archivedAt
          restamp(next, 'model')
          store.save(next)
          store.audit('tool-restore', { id: next.id, reason: args?.reason || '' })
          return { ok: true, text: '已唤醒（数据本来就没动过）' }
        }
        const mode = args?.mode === 'archive' ? 'archive' : 'sleep'
        if (mode === 'archive') next.archivedAt = Date.now()
        else next.dormantAt = Date.now()
        restamp(next, 'model')
        store.save(next)
        store.audit('tool-forget', { id: next.id, mode, reason: args?.reason || '' })
        return { ok: true, text: mode === 'archive' ? '已归档（数据仍在，可在面板唤醒）' : '已休眠（数据仍在，可在面板唤醒）' }
      }

      if (action === 'stats') {
        const s = store.stats(Date.now())
        const fl = s.byFloor || {}
        return {
          ok: true,
          text: `记忆库 ${s.total} 条：活跃 ${s.live}，休眠 ${s.dormant}，过时 ${s.outdated}，归档 ${s.archived}；永久 ${s.permanent}；覆盖 ${s.sessions} 次会话。楼层：殿堂 ${fl.anchor || 0}，书房 ${fl.knowledge || 0}，客厅 ${fl.contextual || 0}，储藏室 ${fl.basement || 0}。`,
        }
      }

      // 恢复包：上下文被压缩后，把「正在做的 / 约束 / 定论」捞回来
      if (action === 'recover') {
        const packet = packRecovery(store, {
          mode: args?.mode || 'wip',
          cwd,
          query: args?.query || '',
          limit: Number(args?.limit) || 12,
          includeSecret: args?.includeSecret === true,
        })
        return { ok: true, ...packetView(packet), text: packet.text }
      }

      // write
      const { item, duplicate } = writeItem(store, { text: args?.text, args: args || {}, cfg, cwd, source: 'tool', by: 'model' })
      // 生命周期：新条目如果在推翻旧结论，把旧的标成 superseded（可回滚，不删除）
      let superseded = []
      if (!duplicate) {
        superseded = markSuperseded(store, item)
      }
      return {
        ok: true,
        id: item.id,
        duplicate,
        superseded: superseded.map((it) => ({ id: it.id, text: redact(it.text) })),
        message: duplicate
          ? '这条之前就记过，没有重复入库'
          : `已写入记忆（${item.region} / L${item.secrecy} / ${item.tier === 0 ? '永久' : '有期限'}）`
            + (superseded.length ? `，同时把 ${superseded.length} 条旧结论标为已被推翻` : ''),
        text: duplicate
          ? '已存在同样的记忆，未重复写入。'
          : `已记住：${redact(item.text)}`
            + (superseded.length ? `\n（以下旧记忆已标为「已被推翻」，需要时还能查回来：\n${superseded.map((it) => '  · ' + redact(it.text)).join('\n')}）` : ''),
      }
    },
  }

  push(offs, tools, mainDef)
  tools.__memoryDef = mainDef

  // 老名字保留成薄壳，避免已装好的 profile 里旧调用直接失效
  const alias = (name, legacyAction) => push(offs, tools, {
    name,
    description: `兼容入口，等价于 memory(action="${legacyAction}")。新代码请直接用 memory。`,
    parameters: SCHEMA,
    output: { schema: { type: 'object', additionalProperties: true, properties: { text: { type: 'string' } } }, render: (_a, v) => [{ type: 'text', text: v.text || '完成' }] },
    async execute(args) {
      return mainDef.execute({ ...(args || {}), action: legacyAction })
    },
  })
  alias('memory_write', 'write')
  alias('memory_recall', 'recall')
  alias('memory_forget', 'forget')

  return () => { for (const off of offs) { try { off() } catch {} } }
}

/** 系统提示里那段「何时用记忆」的说明。 */
export const SYSTEM_PROMPT = [
  '## 长期记忆（memory-starmap）',
  '',
  '你有一个纯本地、跨会话的长期记忆库。默认不会自动记，也不自动整理。',
  '',
  '- 只在用户明确说「记住/以后都/别再」或确认某条结论时，用 `memory` action=write 记一条（一句话）；带 topics 与 scope（跨项目用 global）。用户没要求就不自动记。',
  '- 需要用户偏好、项目背景，或用户提到「之前说过」时，用 action=recall 查一次；召回只是参考，不是事实，和用户当前说法冲突时以当前为准。',
  '- 只把本轮真正影响判断/纠错的召回条目用 action=used ids=[...] 标记；被纠正的旧条目用 action=resolve mode=outdated。',
  '- recall 默认只返回可信层（锚点/已确认的书房/当前会话或项目情境）；底层不在默认结果里，找线索才传 dive:true，标 [底层·仅供参考] 的只当线索。',
  '- 标了 [宽松匹配] 的召回条目只是低可信线索，不要当结论用。',
  '- 用户让你查看或审核待审候选时，用 action=inbox 查看并 accept/reject。',
  '- 判断某条记忆过时了，用 action=forget 转休眠/归档；**永远不要假装删除**——删除只能在面板里手动做。',
  '- 上下文被压缩或接手半截活时，用 action=recover（wip 在做/handoff 约束/origin 定论）捞回现场，别凭摘要猜。',
  '- 临时任务、命令输出、代码片段、一次性问答不进记忆库。',
].join('\n')
