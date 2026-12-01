// 给模型用的三个工具：写记忆、查记忆、把记忆转休眠/归档。
// 工具定义走 dsh 的裸结构（name/description/parameters/output/execute），不依赖 @deepseek-ai/dsh-tools。
import { classify } from './classify.js'
import { makeItem, restamp } from './item.js'
import { brightness, initialStability } from './graph.js'
import { contextOf } from './extract.js'

const str = (description) => ({ type: 'string', description })
const int = (description) => ({ type: 'integer', description })
const num = (description) => ({ type: 'number', description })

const REGIONS = ['person', 'event', 'knowledge', 'core']
const TIER_WORDS = { 永久: 0, 重要: 3, 一般: 2, 小事: 5, 琐碎: 1, 短暂: 4 }

/** 关键词命中：子串 + 中文 bigram 重叠，够用且不依赖分词。 */
function keywordScore(text, query) {
  const t = String(text || '').toLowerCase()
  const q = String(query || '').toLowerCase().trim()
  if (!q) return 0
  if (t.includes(q)) return 1
  const grams = new Set()
  const clean = q.replace(/[^\p{L}\p{N}]+/gu, '')
  for (let i = 0; i < clean.length - 1; i += 1) grams.add(clean.slice(i, i + 2))
  if (!grams.size) return 0
  let hit = 0
  for (const g of grams) if (t.includes(g)) hit += 1
  return hit / grams.size
}

// 关键词命中率低于这个数，进来也只是噪音：亮度高的无关条目会靠 b 挤掉真正相关的。
// 0.34 约等于「query 拆成 3 个词只命中 1 个」——那种程度的匹配没有参考价值。
const MIN_KW = 0.34
// 休眠条目降权，但强命中仍能被召回（召回即唤醒）
const DORMANT_FACTOR = 0.6

function rank(pool, query, now, minKw) {
  const scored = []
  for (const it of pool) {
    const kw = keywordScore([it.text, ...(it.tags || []), it.context || ''].join(' '), query)
    if (kw < minKw) continue
    const S = Number(it.S) > 0 ? Number(it.S) : initialStability(it)
    const b = brightness({ S, lastHit: it.lastHit }, it, now)
    const imp = Number(it.importance) || 0.5
    let score = kw * 0.74 + b * 0.11 + imp * 0.08 + (it.invalidAt ? 0 : 0.07)
    if (it.dormantAt) score *= DORMANT_FACTOR
    scored.push({ it, score, b, kw })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored
}

export function recall(store, { query, limit = 8, includeSecret = false, now = Date.now() }) {
  const pool = store.all().filter((it) => {
    if (it.archivedAt) return false
    // 密级兜底：L3 默认不参与自动召回
    if (!includeSecret && Number(it.secrecy) >= 3) return false
    return true
  })
  let rows = rank(pool, query, now, MIN_KW)
  let loose = false
  if (!rows.length) {
    // 强匹配一条都没有时才放宽，并明确告诉调用方「这批是宽松匹配」
    rows = rank(pool, query, now, 0)
    loose = rows.length > 0
  }
  return { rows: rows.slice(0, Math.max(1, Math.min(30, Number(limit) || 8))), loose }
}

export function registerTools(tools, { getStore, getCwd, cfg }) {
  const offs = []

  offs.push(tools.register({
    name: 'memory_write',
    description:
      '把一条值得跨会话记住的事实写进本机记忆库（纯本地，不上传）。什么时候用：用户明确让你记（「记住…」「以后都…」），或说出了长期有效的偏好、项目约束、技术选型、人物关系、结论。一次只记一条，一句话说清；不要记临时任务、命令输出、代码片段、一次性问答。',
    parameters: {
      type: 'object',
      properties: {
        text: str('要记住的事实，一句话（≤200 字）'),
        region: { type: 'string', enum: REGIONS, description: '分区：person 人物 / event 经历 / knowledge 知识 / core 核心' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签（项目名、技术栈、主题），可留空由规则自动打' },
        importance: num('重要度 0–1，默认 0.5；用户强调「重要/关键」时给 0.8 以上'),
        secrecy: int('密级 0 公开 / 1 个人 / 2 敏感 / 3 机密；不确定就留空，规则会判'),
        tier: { type: 'string', enum: ['永久', '重要', '一般', '小事', '琐碎', '短暂'], description: '保留期，留空按规则判' },
        context: str('这条事实属于哪件事，例如「DSH · 插件 profile 排查」。留空会按当前目录推断，但推断通常不如你写一句准'),
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { text: { type: 'string' }, id: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: value.message || '已记住' }],
    },
    async execute(args) {
      const text = String(args?.text || '').trim()
      if (!text) throw new Error('text 不能为空')
      if (text.length > 400) throw new Error('一条记忆最多 400 字，请拆成几条')
      const store = getStore()
      const cwd = getCwd()
      const force = {}
      if (args.region) force.region = args.region
      if (Number.isFinite(Number(args.importance))) force.importance = Math.max(0, Math.min(1, Number(args.importance)))
      if (Number.isFinite(Number(args.secrecy))) force.secrecy = Math.max(0, Math.min(3, Number(args.secrecy)))
      if (args.tier && TIER_WORDS[args.tier] !== undefined) force.tier = TIER_WORDS[args.tier]
      const grade = classify(text, { sessionSecrecy: cfg.defaultSecrecy ?? 1, cwd, force })
      if (Array.isArray(args.tags) && args.tags.length) grade.tags = [...new Set([...args.tags, ...grade.tags])].slice(0, 8)
      const item = makeItem(text, {
        grade,
        cwd,
        source: 'tool',
        by: 'model',
        context: String(args.context || '').trim() || contextOf(cwd, ''),
      })
      store.save(item)
      store.audit('tool-write', { id: item.id, secrecy: item.secrecy, tier: item.tier })
      return {
        ok: true,
        id: item.id,
        message: `已写入记忆（${item.region} / L${item.secrecy} / ${item.tier === 0 ? '永久' : '有期限'}）`,
        text: `已记住：${item.text}`,
      }
    },
  }))

  offs.push(tools.register({
    name: 'memory_recall',
    description:
      '从本机记忆库查与当前话题相关的长期记忆。什么时候用：开始一个新任务、需要知道用户偏好/项目背景/过往决定、或用户提到「之前说过」「上次那个」。返回按相关度排序的片段，可能不全，只作参考，不要当成绝对事实。',
    parameters: {
      type: 'object',
      properties: {
        query: str('查什么，用关键词或一句话，例如「库存系统 技术选型」'),
        limit: int('最多返回几条，默认 8，上限 20'),
        includeSecret: { type: 'boolean', description: '是否包含 L3 机密（默认排除）' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { text: { type: 'string' }, items: { type: 'array', items: {} } } },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      const store = getStore()
      const { rows, loose } = recall(store, {
        query: args?.query,
        limit: Number(args?.limit) || 8,
        includeSecret: args?.includeSecret === true,
      })
      if (!rows.length) return { ok: true, items: [], text: `记忆库里没有和「${args?.query || ''}」相关的条目。` }
      // 命中即强化：刷新 lastHit、hitDays 去重累加；休眠的被召到就顺手唤醒
      const today = new Date().setHours(0, 0, 0, 0)
      for (const row of rows) {
        const it = row.it
        const lastDay = it.lastHit ? new Date(it.lastHit).setHours(0, 0, 0, 0) : 0
        const next = { ...it, lastHit: Date.now(), hits: (it.hits || 0) + 1 }
        if (lastDay !== today) next.hitDays = (it.hitDays || 0) + 1
        if (next.dormantAt) delete next.dormantAt
        store.save(next)
      }
      const lines = rows.map((row, i) => {
        const it = row.it
        const when = new Date(it.at || it.lastHit || Date.now()).toISOString().slice(0, 10)
        const flag = it.invalidAt ? '（当时的情形，可能已过时）' : ''
        const sec = Number(it.secrecy) >= 3 ? '[机密] ' : ''
        const ctx = it.context ? `〔${it.context}〕` : ''
        return `${i + 1}. ${ctx}${sec}${it.text}${flag}　— ${when}${(it.tags || []).length ? ' · ' + it.tags.join('/') : ''}`
      })
      return {
        ok: true,
        items: rows.map((row) => ({
          id: row.it.id,
          text: row.it.text,
          context: row.it.context || '',
          at: row.it.at,
          region: row.it.region,
          secrecy: row.it.secrecy,
          score: Number(row.score.toFixed(3)),
        })),
        text: `${loose ? '（没有足够匹配的条目，以下是宽松匹配，参考价值有限）\n' : ''}相关记忆 ${rows.length} 条：\n${lines.join('\n')}`,
      }
    },
  }))

  offs.push(tools.register({
    name: 'memory_forget',
    description:
      '把一条记忆转入休眠或归档。不会删除任何数据——过期的只标「当时」，彻底删除只能在星图面板里手动做。什么时候用：用户说「这个别记了」「已经过时了」，或你发现记的内容被后来的事实推翻。',
    parameters: {
      type: 'object',
      properties: {
        id: str('记忆 id（memory_recall 返回里有）'),
        mode: { type: 'string', enum: ['sleep', 'archive'], description: 'sleep 休眠（还能唤醒）/ archive 归档（进归档星云）' },
        reason: str('为什么不用了，会写进审计'),
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { text: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args) {
      const store = getStore()
      const current = store.get(args?.id)
      if (!current) throw new Error('这条记忆不存在：' + (args?.id || ''))
      const mode = args?.mode === 'archive' ? 'archive' : 'sleep'
      const next = { ...current }
      if (mode === 'archive') next.archivedAt = Date.now()
      else next.dormantAt = Date.now()
      restamp(next, 'model')
      store.save(next)
      store.audit('tool-forget', { id: next.id, mode, reason: args?.reason || '' })
      return { ok: true, message: mode === 'archive' ? '已归档（数据仍在，可在面板唤醒）' : '已休眠（数据仍在，可在面板唤醒）' }
    },
  }))

  return () => {
    for (const off of offs) {
      try { off() } catch {}
    }
  }
}

/** 系统提示里那段「何时用记忆」的说明。 */
export const SYSTEM_PROMPT = [
  '## 长期记忆（memory-starmap）',
  '',
  '你有一个纯本地的长期记忆库，跨会话保存用户的事实、偏好与结论。',
  '',
  '- 用户说「记住 / 以后都 / 别再」或交代长期有效的约束时，用 `memory_write` 记一条（一句话，别灌整段对话）。',
  '- 开始新任务、需要用户偏好或项目背景、用户提到「之前说过」时，先用 `memory_recall` 查一次，再决定怎么答。',
  '- 召回结果只是参考，可能过期：标了「当时」的条目代表情形已变，不要当成现在的状态。',
  '- 判断某条记忆过时了，用 `memory_forget` 转休眠/归档；**永远不要假装删除**——删除只能在面板里手动做。',
  '- 临时任务、命令输出、代码片段、一次性问答不进记忆库。',
].join('\n')
