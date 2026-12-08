// 交给模型的记忆工具。收敛成一个 `memory`，旧名（memory_write/recall/forget）继续可用。
//
// 检索：BM25（倒排索引）→ 时间衰减 → 结果预算。三条硬规矩：
//   1) 宁可少给，不给错的：弱匹配门槛没过就不进榜，一条强命中都没有才宽松兜底
//   2) L3 机密默认不出库
//   3) 每条结果都带出处（哪个项目/哪次会话/什么时候），因为「谁在什么情况下说的」比话本身重要
import { classify } from './classify.js'
import { makeItem, restamp, hashOf } from './item.js'
import { brightness, initialStability } from './graph.js'
import { contextOf } from './extract.js'
import { queryTerms } from './query.js'
import { redact } from './redact.js'
import { packRecovery, packetView } from './recovery.js'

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
  const S = Number(it.S) > 0 ? Number(it.S) : initialStability(it)
  const b = brightness({ S, lastHit: it.lastHit }, it, now)
  const imp = Number(it.importance) || 0.5
  row.b = b
  // 相关性占大头；重要度高的更该被想起（用户自己标了「重要」）。
  // 子串兜底没有 BM25 分，用 cov 顶 rel 但压一档，保证排在过门槛的后面。
  const rel = row.fallback ? Math.min(0.45, (row.cov || 0) * 0.5) : row.rel
  let score = rel * 0.62 + (row.cov || 0) * 0.16 + b * 0.09 + imp * 0.08 + (it.invalidAt ? 0 : 0.05)
  if (it.invalidAt) score *= OUTDATED_FACTOR
  score *= decay(it, now)
  return score
}

/** 检索 + 预算裁剪。返回 { rows, loose, truncated, terms }。
 *  出口统一脱敏：row.it 和 row.it.quote 都是展示用的副本，原文只在库里（脱敏层只管展示，不改存储）。 */
export function recall(store, { query, limit = 8, includeSecret = false, now = Date.now(), index = null, budget = RECALL_BUDGET }) {
  const pool = store.all().filter((it) => {
    if (it.archivedAt) return false
    if (!includeSecret && Number(it.secrecy) >= 3) return false
    return true
  })
  const cap = Math.max(1, Math.min(30, Number(limit) || 8))
  let { rows, terms } = rank(pool, query, now, { index })
  let loose = false
  if (!rows.length) {
    // 一条都没过门槛：走子串兜底（标注为宽松匹配，模型自己决定信不信）
    rows = rank(pool, String(query || ''), now, { index: null }).rows
    loose = rows.length > 0
  } else if (rows.length < cap) {
    // 过了门槛但不够数：只有「真的沾了词」的条目才补，纯 bigram 噪声不补。
    // 补进来的排在后面、打 [宽松] 标记，模型自己决定信不信。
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
  return { rows: kept.map((row) => ({ ...row, it: { ...row.it, text: redact(row.it.text), quote: row.it.quote ? redact(row.it.quote) : row.it.quote } })), loose: kept.some((r) => r.fallback), truncated, terms, used }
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
  return {
    id: it.id,
    text: redact(it.text),
    context: it.context || '',
    at: it.at,
    region: it.region,
    secrecy: it.secrecy,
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
  })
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
  // 只给了 mode=wip|handoff|origin（没有 id）：那是要恢复现场，不是要归档
  if (args?.mode && ['wip', 'handoff', 'origin'].includes(String(args.mode))) return 'recover'
  if (args?.query) return 'recall'
  if (args?.id && (args?.mode || args?.reason || args?.restore)) return 'forget'
  if (args?.id && !args?.text) return 'get'
  return 'write'
}

export function registerTools(tools, { getStore, getCwd, cfg, getIndex = () => null }) {
  const offs = []

  const SCHEMA = {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['write', 'recall', 'get', 'forget', 'recover', 'stats'], description: 'write 记一条 / recall 查 / get 取 / forget 休眠归档 / recover 压缩后取回现场 / stats 统计' },
      text: str('要记住的事实，一句话（≤200 字）'),
      context: str('属于哪件事；留空按当前目录推断'),
      tags: { type: 'array', items: { type: 'string' }, description: '标签' },
      region: { type: 'string', enum: REGIONS, description: 'person 人物 / event 经历 / knowledge 知识 / core 核心' },
      importance: num('重要度 0–1，默认 0.5'),
      secrecy: int('密级 0 公开 / 1 个人 / 2 敏感 / 3 机密'),
      tier: { type: 'string', enum: ['永久', '重要', '一般', '小事', '琐碎', '短暂'], description: '保留期' },
      query: str('查什么：关键词或一句话'),
      id: str('记忆 id'),
      limit: int('最多几条，默认 8'),
      includeSecret: { type: 'boolean', description: '含 L3 机密（默认排除）' },
      mode: { type: 'string', enum: ['sleep', 'archive', 'wip', 'handoff', 'origin'], description: 'forget: sleep/archive；recover: wip 在做的 / handoff 约束 / origin 定论' },
      reason: str('为什么不用了，会写进审计'),
      restore: { type: 'boolean', description: 'true = 从休眠/归档唤醒' },
    },
    required: [],
    additionalProperties: true,
  }

  const mainDef = {
    name: 'memory',
    description:
      '本机长期记忆库（纯本地）。action=write 记一条事实；recall 按话题查历史偏好/决定/项目背景；get 按 id 取一条；forget 转休眠/归档（永不删除）；recover 压缩后取回现场（mode=wip|handoff|origin）；stats 看库的规模。',
    parameters: SCHEMA,
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { text: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: value.text || '完成' }],
    },
    async execute(args, execCtx) {
      const action = normalizeAction(args, '')
      const store = getStore()
      const cwd = getCwd()

      if (action === 'recall') {
        const index = getIndex()
        const { rows, loose, truncated } = recall(store, {
          query: args?.query,
          limit: Number(args?.limit) || 8,
          includeSecret: args?.includeSecret === true,
          index,
        })
        if (!rows.length) return { ok: true, items: [], text: `记忆库里没有和「${args?.query || ''}」相关的条目。` }
        const today = new Date().setHours(0, 0, 0, 0)
        for (const row of rows) {
          const it = row.it
          const lastDay = it.lastHit ? new Date(it.lastHit).setHours(0, 0, 0, 0) : 0
          const next = { ...it, lastHit: Date.now(), hits: (it.hits || 0) + 1 }
          if (lastDay !== today) next.hitDays = (it.hitDays || 0) + 1
          if (next.dormantAt) delete next.dormantAt
          store.save(next)
          if (index && index.upsert) index.upsert(next)
        }
        const lines = rows.map((row, i) => renderLine(row.it, i + 1).replace(/^(\d+\. )/, `$1${row.fallback ? '[宽松] ' : ''}`))
        const head = loose ? '（没有足够匹配的条目，以下是宽松匹配，参考价值有限）\n' : ''
        const tail = truncated ? '\n（还有更多命中，已按 4KB 预算截断；要更全就用更具体的关键词）' : ''
        return {
          ok: true,
          items: rows.map(toItemView),
          text: `${head}相关记忆 ${rows.length} 条：\n${lines.join('\n')}${tail}`,
        }
      }

      if (action === 'get') {
        const it = store.get(args?.id)
        if (!it) throw new Error('这条记忆不存在：' + (args?.id || ''))
        return {
          ok: true,
          items: [toItemView({ it, score: 1, cov: 1 })],
          text: renderLine(it, 0) + `\nid: ${it.id}\n分区: ${it.region}　密级: L${it.secrecy}　保留期: ${TIER_NAMES[it.tier] || '一般'}　重要度: ${it.importance}` +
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
          getIndex()?.upsert?.(next)
          store.audit('tool-restore', { id: next.id, reason: args?.reason || '' })
          return { ok: true, text: '已唤醒（数据本来就没动过）' }
        }
        const mode = args?.mode === 'archive' ? 'archive' : 'sleep'
        if (mode === 'archive') next.archivedAt = Date.now()
        else next.dormantAt = Date.now()
        restamp(next, 'model')
        store.save(next)
        getIndex()?.upsert?.(next)
        store.audit('tool-forget', { id: next.id, mode, reason: args?.reason || '' })
        return { ok: true, text: mode === 'archive' ? '已归档（数据仍在，可在面板唤醒）' : '已休眠（数据仍在，可在面板唤醒）' }
      }

      if (action === 'stats') {
        const s = store.stats(Date.now())
        return {
          ok: true,
          text: `记忆库 ${s.total} 条：活跃 ${s.live}，休眠 ${s.dormant}，过时 ${s.outdated}，归档 ${s.archived}；永久 ${s.permanent}；覆盖 ${s.sessions} 次会话。`,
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
        getIndex()?.upsert?.(item)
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
  '你有一个纯本地的长期记忆库，跨会话保存用户的事实、偏好与结论。',
  '',
  '- 用户说「记住 / 以后都 / 别再」或交代长期有效的约束时，用 `memory` 的 action=write 记一条（一句话，别灌整段对话）。',
  '- 开始新任务、需要用户偏好或项目背景、用户提到「之前说过」时，先 action=recall 查一次，再决定怎么答。',
  '- 召回结果只是参考，可能过期：标了「当时」的条目代表情形已变，标了「已被推翻」的以新条目为准。',
  '- 判断某条记忆过时了，用 action=forget 转休眠/归档；**永远不要假装删除**——删除只能在面板里手动做。',
  '- 上下文刚被压缩、或接手别人做到一半的活时，用 action=recover（mode=wip 在做的 / handoff 约束 / origin 定论）把现场捞回来，别凭摘要猜。',
  '- 临时任务、命令输出、代码片段、一次性问答不进记忆库。',
].join('\n')
