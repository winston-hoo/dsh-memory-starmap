// 从会话记录里捞「值得记」的句子。纯规则，不联网。
// 原则：宁少勿滥。抓不到就等用户手动加星，不猜。
import { classify, hasTechWord } from './classify.js'
import { makeItem } from './item.js'
import { listLogs, readHeader, readLog } from './session-files.js'
import { anchorClause, cleanSentence } from './shape.js'

/** 会话事件里的正文：不同事件类型字段不一样，全部兼容。 */
export function eventText(event) {
  const data = event?.data || {}
  const pick = (v) => {
    if (typeof v === 'string') return v
    if (Array.isArray(v)) return v.map(pick).filter(Boolean).join(' ')
    if (v && typeof v === 'object') return pick(v.text ?? v.content ?? v.value ?? v.message ?? '')
    return ''
  }
  return String(
    pick(data.text) || pick(data.content) || pick(data.message) || pick(data.parts) || '',
  ).trim()
}

/** 是不是「用户本人」说的话（不是别人、不是系统上下文、不是群聊）。 */
export function isHumanMessage(event) {
  if (!event) return false
  if (event.type !== 'user/message') return false
  const source = event.data?.source
  const kind = source?.kind
  // aurabot 这类聊天插件用自家 kind 注入消息。
  // 群聊里即使 role=owner，内容也常是多人摘录和玩笑，抓出来的「事实」没有主语也没有长期价值，默认不扫。
  if (kind === 'aurabot') {
    if (source?.speaker?.chat === 'group') return false
    const role = source?.speaker?.role
    return role === 'owner' || role === 'self' || role === 'master'
  }
  return kind === 'user' || kind === undefined
}

/** 明显的噪音：插件拼的上下文包、群聊摘录、markdown 片段、系统通知。 */export function isNoiseText(text) {
  const s = String(text || '')
  if (!s) return true
  if (/（你记得这些事|（以下是|【你刚上线|【补看/.test(s)) return true
  if (/\[\d{0,2}\s*(今天|昨天|前天|\d+\s*天前|[\d-]{4,10})\s*群\d+\]/.test(s)) return true
  if (/(\(|（)引用 .{1,20} 的消息|@了你/.test(s)) return true
  if (/\*\*|^#{1,6}\s|^>\s|^```/.test(s)) return true
  if (s.includes('群友·') || s.includes('[emoji]') || s.includes('[动画表情]')) return true
  // 「昵称(QQ号)：内容」是群聊摘录格式，不管夹在哪条消息里都不算本人的话
  if (/[^\s：:]{1,16}\(\d{5,12}\)\s*[：:]/.test(s)) return true
  if (/^\d{1,2}:\d{2}\s/.test(s)) return true
  if (s.split('\n').length > 4) return true
  return false
}

export function splitSentences(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ') // 代码块整段丢弃
    .split(/(?<=[。！？!?；;\n])/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
}

// 任务指令 vs 长期事实：前者是「这一轮要干的事」，不该进记忆库。
const TASK_HEAD = /^(请|帮我|麻烦|需要|你要|你去|你先|你先去|不要|别|必须你|应该|试一下|读一下|看一下|打开|运行|执行|改一下|写一个|加一个|删掉|查一下|跑一下|贴出|列出|整理一下|继续)/
const TASK_WORDS = /(文件|目录|页面|接口|行号|报告|输出|任务|步骤|命令|脚本|参数|字段|表结构|沙箱|权限|profile|依赖|版本号)/
const CODE_HINT = /(`{2,}|\/[\w.-]+\/|\.(js|ts|mjs|cjs|json|vue|java|py|css|html)\b)/
const FIRST_PERSON = /^(我|我们|我的|我们的|咱)/
const DECISION = /(以后别|以后都|下次别|不要再|不要再犯|记住[：:]?|记一下|别再|确定用|决定用|采用|统一用|规范是|约定是|原则是|底线是|不许|禁止|就按这个|按这个来)/
// 因果 / 操作结构：陈述句里有这些，才说明它讲了一件事的来龙去脉，而不是随口一句
const CAUSAL = /(所以|因此|导致|结果|前提|取决于|否则|因为|换成|改成|关掉|先.{0,8}再|之后|以后|降到|升到|涨到|掉到)/

function isTaskInstruction(s) {
  if (TASK_HEAD.test(s)) return true
  if (CODE_HINT.test(s) && !FIRST_PERSON.test(s)) return true
  // 「文件/目录/命令」这类词出现在技术陈述里太常见（「删文件前先关 WAL」），
  // 只有同时是祈使语气、又没有领域锚点时才当任务指令
  if (TASK_WORDS.test(s) && /(需要|必须|应该|要|请)/.test(s) && !FIRST_PERSON.test(s)) {
    if (!CAUSAL.test(s) && !/《[^》]+》|\b[A-Z][A-Za-z]{2,}\b|\d/.test(s)) return true
  }
  return false
}

function looksLikeFact(s, strict = false) {
  if (s.length < 8 || s.length > 160) return false
  if (/[?？]\s*$/.test(s)) return false // 问句一律不收
  if (/^[?？]/.test(s)) return false
  if (/^[#>*-]\s/.test(s) && s.length < 16) return false
  if (/^[A-Za-z]:\\|^\/|^\.\//.test(s)) return false
  if (/^[\d\s.%+-]+$/.test(s)) return false
  if (isNoiseText(s)) return false
  if (isTaskInstruction(s)) return false
  // 聊天插件写回来的「AI 日记」：第三方叙述口吻，没有领域词就不算用户的事实。
  // 「仍在/尚未」这类词在技术陈述里也太常见（「换成仍在维护的版本」），必须配合叙述口吻才算
  if (!hasTechWord(s) && /(对方|互动|示意|回应说|答应先)/.test(s)) return false
  if (/^(对方|他|她|群里|大家)(说|问|回|表示)/.test(s) && !/\b[A-Z][A-Za-z]{2,}\b/.test(s)) return false

  const decision = DECISION.test(s)
  // 「某人：……」是转发格式，不是本人在陈述（「记住：…」这类由 decision 放行）
  if (!decision && /^[^\s：:]{1,12}[：:]/.test(s)) return false

  // 没有任何具体锚点（项目名/技术词/书名/英文专名）的第一人称空话，只要不是明确偏好就丢
  const anchored = hasTechWord(s) || /《[^》]+》|\b[A-Z][A-Za-z]{2,}\b/.test(s) || /\d/.test(s)
  if (!decision && !anchored) {
    if (!/(我喜欢|我不喜欢|我习惯|我讨厌|我决定|我在做|我在用|我用的是)/.test(s)) return false
  }

  // 群聊里的主人发言大多是玩笑，只收明确的决定或带领域词的事实
  if (strict) return decision || (hasTechWord(s) && /(是|用|基于|采用)/.test(s))
  if (FIRST_PERSON.test(s) || decision) return true
  if (hasTechWord(s) && /(是|用|基于|采用|部署在|跑在|定位|指的是)/.test(s)) return true
  // 第三人称的技术陈述也是知识：「SQLite 的 WAL 模式要先关掉再删文件」「把索引换成自建倒排后召回降到 0.4ms」
  // 只放行带明确因果/操作结构 + 领域锚点的，避免把用户转述的闲话也收进来
  // 没有具体锚点（数字/专名/领域词）又带技术词，但只是泛泛一句「建议换成 X」——不算事实
  // 判据：领域词 + 操作/因果结构都命中才算。想调试某句话为什么被丢，用 __debugFact 看落点。
  if (anchored && CAUSAL.test(s)) return true
  return false
}

const gramSet = (s) => {
  const t = String(s || '').replace(/[^\p{L}\p{N}]+/gu, '')
  const out = new Set()
  for (let i = 0; i < t.length - 1; i += 1) out.add(t.slice(i, i + 2))
  if (!out.size && t) out.add(t)
  return out
}

export function nearDuplicate(a, b) {
  const A = gramSet(a)
  const B = gramSet(b)
  if (!A.size || !B.size) return false
  let shared = 0
  for (const g of A) if (B.has(g)) shared += 1
  return shared / (A.size + B.size - shared) >= 0.82
}

/** 一段用户消息 → 候选记忆条目（未去重）。从句会被补主语，补不全就整条丢弃。 */
export function candidatesFromMessage(text, meta) {
  const out = []
  const strict = meta.strict === true
  const sentences = splitSentences(text)
  const history = []
  for (const s of sentences) {
    if (!looksLikeFact(s, strict)) {
      history.push(s)
      continue
    }
    // 以「所以/但是/这/那」开头的句子，主语在上一句；补不出来就是半句话
    const anchored = anchorClause(s, history.slice().reverse())
    history.push(s)
    if (!anchored) continue
    const clean = anchored.text
    if (!clean) continue
    // 补完再验一遍：补出来的句子必须仍然像事实
    if (anchored.completed && !looksLikeFact(clean, strict)) continue
    const grade = classify(clean, { sessionSecrecy: meta.sessionSecrecy ?? 1, cwd: meta.cwd })
    out.push(makeItem(clean, { ...meta, grade, quote: s.trim() }))
  }
  return out
}

// ---- 助手结论：事实密度比用户消息高得多 ----
const CONCLUSION = /(结论|根因|问题在于|关键在于|原因|本质是|区别在于|建议|方案是|做法是|思路是|步骤是|需要注意的是|前提是|取决于|优势是|缺点是|所以|因此)/

function stripMarkdown(s) {
  return cleanSentence(s)
}

/** 从助手回复里挑「结论型」句子，每条会话最多 maxPerSession 条。 */
export function assistantCandidates(text, meta, maxPerSession = 5) {
  const out = []
  const source = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ') // 代码块不是结论
  const sentences = splitSentences(source)
  const history = []
  for (const raw of sentences) {
    if (out.length >= maxPerSession) break
    const s = raw.trim()
    const pushHistory = (v) => { history.push(v); if (history.length > 6) history.shift() }
    if (s.length < 22 || s.length > 160) { pushHistory(s); continue }
    if (/[?？]$/.test(s)) { pushHistory(s); continue }
    if (/^(Answer|Structure|Step|Output)\b/i.test(s)) { pushHistory(s); continue }
    if (/^\d+[.、)]/.test(s)) { pushHistory(s); continue }
    if (s.includes('##') || s.includes('|')) { pushHistory(s); continue }
    if (/(请停止|请说明|请确认|请先|请勿|请按照)/.test(s)) { pushHistory(s); continue } // 给模型的指令，不是知识
    // 结论词命中才可能是知识；从句先补主语，补不出来就丢
    const needConcl = CONCLUSION.test(s) || /(因为|所以|因此|否则|导致|前提|取决于|根因|本质)/.test(s)
    const anchored = needConcl ? anchorClause(s, history.slice().reverse()) : null
    pushHistory(s)
    if (!anchored) continue
    const body = anchored.text
    if (body.length < 22 || body.length > 160) continue
    if (!CONCLUSION.test(body) && !/(因为|所以|因此|否则|导致|前提|取决于|根因|本质)/.test(body)) continue
    if (isTaskInstruction(body)) continue
    if (isNoiseText(body)) continue
    // 没有领域词的「结论」多半是闲聊总结，必须带因果结构才算知识
    if (!hasTechWord(body) && !/(因为|所以|因此|否则|导致|前提|取决于|根因|本质)/.test(body)) continue
    const grade = classify(body, { sessionSecrecy: meta.sessionSecrecy ?? 1, cwd: meta.cwd })
    out.push(makeItem(body, { ...meta, grade, quote: s, source: meta.source || 'assistant' }))
  }
  return out
}

/** 从事件流里取会话标题（标题会随对话变化，取最后一个）。 */
export function titleOf(events) {
  let title = ''
  for (const event of events || []) {
    if (event?.type === 'session/title' && event.data?.title) title = String(event.data.title)
  }
  return title.replace(/\s+/g, ' ').trim()
}

// 这些目录名做项目名没有任何辨识度，遇到就往上再找一层
const GENERIC_DIRS = new Set([
  'workspace', 'workspaces', 'data', 'server', 'client', 'src', 'app', 'apps', 'lib', 'dist', 'build',
  'public', 'static', 'web', 'ui', 'main', 'desktop', 'profile', 'profiles', 'project', 'projects',
  'qq-chats', 'chats', 'temp', 'tmp', 'home',
])

function projectOf(cwd) {
  const parts = String(cwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean)
  let name = parts.pop() || ''
  let hops = 0
  while (GENERIC_DIRS.has(name.toLowerCase()) && parts.length && hops < 4) {
    name = parts.pop() || ''
    hops += 1
  }
  return name
}

function cleanTitle(title) {
  let t = String(title || '').replace(/\s+/g, ' ').trim()
  if (!t) return ''
  // 标题是 URL 时只留最后一段，整条链接放在锚点里没意义
  if (/^https?:\/\//i.test(t)) {
    try {
      const u = new URL(t)
      const last = u.pathname.split('/').filter(Boolean).pop()
      return (last || u.hostname).replace(/\.git$/, '').slice(0, 40)
    } catch {
      return t.slice(0, 40)
    }
  }
  // 问候语和系统提示被自动设成标题时，对定位没有帮助
  if (/^(你好|您好|hi|hello|在吗|测试|test|ok)$/i.test(t)) return ''
  if (/^(你现在的身份|你是一位|你在做|你的身份|你要|仓库：|项目：|任务：|目标：|请|现在开始)/.test(t)) return ''
  // 自动标题常带「，…」「（…」的后半截，只留主句
  t = t.split(/[，（(]/)[0].trim()
  // 没闭合的引号/书名号说明标题是从中间截的，在引号处断开
  const quoteAt = t.search(/[「『【〔《]/)
  if (quoteAt > 0) t = t.slice(0, quoteAt).trim()
  // 截断后残留的半个引号/括号会让锚点看着很脏
  t = t.replace(/[「『"'`〔【(<]+$/, '').trim()
  if (t.length < 3) return ''
  return t.slice(0, 40)
}

/** 「项目 · 会话标题」，给单条记忆做锚点。 */
export function contextOf(cwd, title) {
  const project = projectOf(cwd)
  const t = cleanTitle(title)
  if (project && t) return `${project} · ${t}`
  return project || t
}

/** 归一化 cwd，用于跨平台比较。 */
function normCwd(v) {
  return String(v || '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * 按工作区轮流取会话，而不是单纯取最新 N 个。
 * 否则会话多的项目（比如 DSH）会把名额吃光，其他工作区一条都进不来。
 */
export function interleaveByCwd(records, max) {
  const groups = new Map()
  for (const record of records) {
    const key = normCwd(record?.header?.cwd || '') || '(unknown)'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(record)
  }
  // 陪聊会话（QQ 聊天）产出极低，最多占 3 个名额，把位置让给工作会话
  for (const [key, list] of groups) {
    if (/aurabot[\\/]qq-chats/i.test(key) && list.length > 3) groups.set(key, list.slice(0, 3))
  }
  const out = []
  let round = 0
  let progressed = true
  while (out.length < max && progressed) {
    progressed = false
    for (const list of groups.values()) {
      if (out.length >= max) break
      if (round < list.length) {
        out.push(list[round])
        progressed = true
      }
    }
    round += 1
  }
  return out
}

/**
 * 扫描会话：默认只看当前工作区，按时间倒序，最多 limit 个会话。
 * 优先用 ctx.sessionQuery（有后端时最快）；没挂后端就直接读 ~/.dsh/sessions 的日志文件。
 * @returns {{ sessions: number, candidates: number, items: object[], source: string }}
 */
export async function scanSessions(ctx, { cwd = '', limit = 30, sessionId = '', scope = 'all', includeAssistant = true, preferService = false } = {}) {
  // 未 inject 的服务直接点属性会抛错，统一走 ctx.get() 探测。
  const q = typeof ctx?.get === 'function' ? ctx.get('sessionQuery') : null
  const max = Math.max(1, Math.min(200, Number(limit) || 30))
  // 桌面版的进程 cwd 是 profile 目录，按它过滤会把所有会话滤成 0；
  // 所以默认扫「最近活跃的会话」，cwd 只作为每条记忆的标签。
  const byCwd = scope === 'current' && Boolean(cwd)
  // 默认读本地日志文件：行为和离线诊断完全一致，不受检索服务实现差异影响。
  const useService = preferService && q && typeof q.listSessions === 'function'
  let sessions = []
  let source = useService ? 'sessionQuery' : 'files'

  if (useService) {
    source = 'sessionQuery'
    let records = await q.listSessions()
    if (sessionId) records = records.filter((r) => String(r?.header?.id) === String(sessionId))
    else if (byCwd) records = records.filter((r) => !r?.header?.cwd || normCwd(r.header.cwd) === normCwd(cwd))
    records = records
      .slice()
      .sort((a, b) => (b?.header?.createdAt || 0) - (a?.header?.createdAt || 0))
    records = interleaveByCwd(records, max)
    for (const record of records) {
      const id = String(record?.header?.id || '')
      if (!id) continue
      try {
        const snapshot = await q.readSession(id)
        sessions.push({ header: record.header, events: Array.isArray(snapshot?.events) ? snapshot.events : [] })
      } catch { /* 单会话失败不影响整体 */ }
    }
  } else {
    const candidates = []
    for (const log of listLogs()) {
      if (sessionId && log.sessionId !== sessionId) continue
      const header = readHeader(log.path)
      if (!header) continue
      if (byCwd && header.cwd && normCwd(header.cwd) !== normCwd(cwd)) continue
      candidates.push({ ...log, header })
    }
    for (const log of interleaveByCwd(candidates, max)) {
      try {
        const parsed = readLog(log.path)
        sessions.push({ header: parsed.header || log.header, events: parsed.events })
      } catch { /* 坏文件跳过 */ }
    }
  }

  const items = []
  const byCwdStat = {}
  let scanned = 0
  for (const session of sessions) {
    const header = session.header || {}
    const events = session.events || []
    if (!events.length) continue
    scanned += 1
    const id = String(header.id || '')
    const cwdKey = String(header.cwd || '(unknown)')
    const stat = byCwdStat[cwdKey] || (byCwdStat[cwdKey] = { sessions: 0, candidates: 0 })
    stat.sessions += 1
    const createdAt = header.createdAt || events[0]?.time || Date.now()
    // 陪聊会话（Aurabot 的 QQ 聊天）里的助手回复是"怎么回这句话"，不是知识，跳过
    const isChatLog = /aurabot[\\/]qq-chats/i.test(String(header.cwd || ''))
    const context = contextOf(header.cwd || cwd, titleOf(events))
    for (const event of events) {
      if (event.type === 'assistant/message' && includeAssistant && !isChatLog) {
        const said = eventText(event)
        if (!said) continue
        for (const item of assistantCandidates(said, {
          sessionId: id,
          turnSeq: event.seq ?? null,
          cwd: header.cwd || cwd,
          context,
          sessionSecrecy: 1,
          at: event.time || createdAt,
        })) {
          item.at = event.time || createdAt
          items.push(item)
          stat.candidates += 1
        }
        continue
      }
      if (!isHumanMessage(event)) continue
      const text = eventText(event)
      if (!text) continue
      for (const item of candidatesFromMessage(text, {
        sessionId: id,
        turnSeq: event.seq ?? null,
        cwd: header.cwd || cwd,
        context,
        sessionSecrecy: 1,
        at: event.time || createdAt,
        source: 'session',
        strict: event.data?.source?.kind === 'aurabot' && event.data?.source?.speaker?.chat === 'group',
      })) {
        item.at = event.time || createdAt
        items.push(item)
        stat.candidates += 1
      }
    }
  }
  return { sessions: scanned, candidates: items.length, items, source, byCwd: byCwdStat }
}
