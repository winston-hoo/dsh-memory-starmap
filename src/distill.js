// 会话 → 文本转录 → 分块 → LLM 语义抽取 → 正式记忆/低置信收件箱。
// 进度实时写 KV，重启后已成功分块不重复调用模型；失败分块显式计数并可重试。
import { createHash, randomUUID } from 'node:crypto'
import { isHumanMessage, titleOf, contextOf } from './extract.js'
import { listLogs as defaultListLogs, readLog as defaultReadLog } from './session-files.js'
import { cleanConversationText, messageText, createLlmExtractor, PROMPT_VERSION } from './llm.js'
import { classify, judgeSecrecy, canonicalTopic, TIERS, TIER_DAYS } from './classify.js'
import { makeItem } from './item.js'
import { admitModelCandidate } from './gate.js'
import { listCandidates, reviewCandidate } from './inbox.js'

const ROLE_LABEL = { user: '用户', assistant: '助手' }
const TIER_BY_LABEL = Object.fromEntries(TIERS.map((t) => [t.label, t.id]))
const REGIONS = new Set(['core', 'knowledge', 'person', 'event'])
const STATUS_KEY = 'distillStatus.v1'

function sha(text) {
  return createHash('sha1').update(String(text)).digest('hex').slice(0, 20)
}

function clipSurrogate(s, n) {
  if (s.length <= n) return s
  // 不在代理对中间截断
  const code = s.charCodeAt(n - 1)
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n)
}

/** 长消息按段落/句子/硬切分成不超过 max 的若干片，保持顺序。 */
export function splitLongText(text, max = 5000) {
  const s = String(text || '')
  if (s.length <= max) return s ? [s] : []
  const out = []
  let rest = s
  while (rest.length > max) {
    let cut = -1
    for (const sep of ['\n\n', '\n', '。', '！', '？', '. ', '; ', '；', '，', ', ', ' ']) {
      const at = rest.lastIndexOf(sep, max)
      if (at >= Math.floor(max * 0.55)) { cut = at + sep.length; break }
    }
    if (cut <= 0) cut = clipSurrogate(rest, max).length
    out.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trimStart()
  }
  if (rest.trim()) out.push(rest.trim())
  return out.filter(Boolean)
}

/** 从一份日志抽出适合送进模型的真实对话消息（只取文本块）。 */
export function conversationMessages(record) {
  const header = record?.header || {}
  const events = Array.isArray(record?.events) ? record.events : []
  const cwd = String(header.cwd || record?.cwd || '')
  const isChatLog = /aurabot[\\/]qq-chats/i.test(cwd)
  const createdAt = header.createdAt || events[0]?.time || Date.now()
  const title = titleOf(events)
  const messages = []
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    if (!event) continue
    let role = ''
    if (event.type === 'user/message' && isHumanMessage(event)) role = 'user'
    else if (event.type === 'assistant/message' && !isChatLog) role = 'assistant'
    else continue
    const text = messageText(event) || cleanConversationText(typeof event.data?.content === 'string' ? event.data.content : '')
    if (!text || !text.trim()) continue
    messages.push({
      role,
      seq: event.seq ?? i + 1,
      at: event.time || createdAt,
      text,
    })
  }
  return {
    sessionId: String(header.id || record?.sessionId || ''),
    cwd,
    title,
    context: contextOf(cwd, title),
    createdAt,
    mtime: Number(record?.mtime || 0),
    messages,
  }
}

/**
 * 把若干会话按字符预算贪心打包成块。chunk.id 只取决于会话 id、转录文本和提示词版本；
 * 同一个会话追加新消息不会改变前面已成功分块的 id，便于增量续跑。
 */
export function chunkConversation(conv, { maxChars = 16000, maxMessageChars = 5000 } = {}) {
  const headerLines = [
    '[会话上下文]',
    `项目：${conv.context || '未命名'}`,
    `标题：${conv.title || '（无标题）'}`,
    `会话ID：${conv.sessionId}`,
    '',
  ]
  const headerText = headerLines.join('\n')
  const effectiveMax = Math.max(400, Number(maxChars) || 16000)
  let budget = Math.max(200, effectiveMax - headerText.length)
  const chunks = []
  let lines = [], len = 0, ev = []
  const flush = () => {
    if (!lines.length) return
    const transcript = headerText + lines.join('\n\n')
    const id = sha(`${conv.sessionId}\u0000${PROMPT_VERSION}\u0000${transcript}`)
    chunks.push({ id, sessionId: conv.sessionId, context: conv.context, cwd: conv.cwd, createdAt: conv.createdAt, transcript, messages: ev })
    lines = []; len = 0; ev = []
  }
  for (const msg of conv.messages) {
    const parts = splitLongText(msg.text, Math.min(Math.max(200, Number(maxMessageChars) || 5000), Math.max(200, budget - 80)))
    for (let p = 0; p < parts.length; p++) {
      const label = `[${ROLE_LABEL[msg.role] || msg.role} seq=${msg.seq} time=${new Date(msg.at).toISOString()}]`
      const suffix = parts.length > 1 ? `（长消息第 ${p + 1}/${parts.length} 片）` : ''
      const line = `${label}${suffix}\n${parts[p]}`
      if (len + line.length > budget && lines.length) flush()
      lines.push(line)
      len += line.length + 2
      ev.push({ ...msg, part: p + 1, parts: parts.length, partText: parts[p] })
    }
  }
  flush()
  return chunks
}

function overlapScore(needle, hay) {
  const a = String(needle || '').replace(/\s+/g, '').toLowerCase()
  const b = String(hay || '').replace(/\s+/g, '').toLowerCase()
  if (!a || !b) return 0
  const grams = new Set()
  for (let i = 0; i < a.length - 1; i++) grams.add(a.slice(i, i + 2))
  let score = 0
  for (const g of grams) if (b.includes(g)) score++
  return score
}

function pickEvidence(mem, chunk) {
  const seqs = new Map()
  for (const m of chunk.messages || []) if (!seqs.has(m.seq)) seqs.set(m.seq, m)
  let msg = Number.isInteger(Number(mem.sourceSeq)) ? seqs.get(Number(mem.sourceSeq)) : null
  if (!msg && mem.evidenceQuote) {
    const q = String(mem.evidenceQuote).trim()
    msg = (chunk.messages || []).find((m) => q.length >= 4 && (m.partText || m.text).includes(q))
  }
  if (!msg) {
    const probe = `${mem.text || ''}${mem.evidenceQuote || ''}`
    let best = -1
    for (const m of chunk.messages || []) {
      const s = overlapScore(probe, m.partText || m.text)
      if (s > best) { best = s; msg = m }
    }
  }
  // 尽量把证据定位到用户消息；没有匹配时保持块内实际消息，不伪造
  if (!msg) {
    msg = (chunk.messages || []).find((m) => m.role === 'user') || (chunk.messages || [])[0] || null
  }
  return msg
}

/** 把模型返回的一条候选变成可审计的记忆。纯函数，便于单测。 */
export function buildMemoryFromCandidate(mem, chunk, { resolved = {}, cfg = {}, now = Date.now(), runId = '' } = {}) {
  if (!mem || typeof mem !== 'object') return null
  const text = String(mem.text || '').replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '').replace(/\s+/g, ' ').trim()
  if (text.length < 4 || text.length > 400) return null
  const evidenceMsg = pickEvidence(mem, chunk)
  const at = Number.isFinite(Number(evidenceMsg?.at)) ? Number(evidenceMsg.at) : (Number(chunk.createdAt) || now)
  const region = REGIONS.has(mem.region) ? mem.region : 'knowledge'
  const scope = mem.scope === 'global' || !chunk.cwd
    ? { kind: 'global', id: 'global', label: '全局', cwd: '' }
    : classify(text, { cwd: chunk.cwd }).scope
  let topics = []
  for (const raw of Array.isArray(mem.topics) ? mem.topics : typeof mem.topics === 'string' ? [mem.topics] : []) {
    const t = canonicalTopic(String(raw || '').replace(/[，。,.；;：:]/g, ' ').trim())
    if (t && !topics.includes(t)) topics.push(t)
    if (topics.length >= 4) break
  }
  const assessed = classify(text, { cwd: chunk.cwd })
  if (!topics.length) topics = (assessed.topics || []).slice(0, 4)
  if (!topics.length) topics = [region === 'person' ? '用户偏好' : '其他']
  const tierLabel = String(mem.tier || '').trim()
  let tier = TIER_BY_LABEL[tierLabel]
  if (!Number.isFinite(tier)) tier = region === 'core' ? 0 : assessed.tier
  const secrecyFloor = judgeSecrecy(text, Number(cfg.defaultSecrecy) || 0).level
  const secrecy = Math.max(secrecyFloor, Math.max(0, Math.min(3, Number(mem.secrecy) || 0)))
  const importance = Math.max(0, Math.min(1, Number.isFinite(Number(mem.importance)) ? Number(mem.importance) : (region === 'core' ? 0.85 : 0.55)))
  const confidence = Math.max(0, Math.min(1, Number.isFinite(Number(mem.confidence)) ? Number(mem.confidence) : 0.6))
  const quality = classify(text, { cwd: chunk.cwd, force: { tier, region, importance } })
  // classify() 只接受部分 force 字段；直接用模型语义分区与档位，规则只兜底密级/主题。
  const days = TIER_DAYS[tier] ?? null
  const grade = {
    region, topics, tags: topics, scope, tier, secrecy, importance,
    expiresAt: days === null ? null : now + days * 86400000,
  }
  const quoteRaw = String(mem.evidenceQuote || '').replace(/\s+/g, ' ').trim()
  const actualText = String(evidenceMsg?.partText || evidenceMsg?.text || '').replace(/\s+/g, ' ').trim()
  // 摘录必须能在所定位的真实消息里找到；模型改写的“引文”不冒充原文。
  const quote = (quoteRaw && actualText.includes(quoteRaw) ? quoteRaw : actualText).slice(0, 180)
  const evidence = evidenceMsg ? [{
    kind: 'conversation',
    sessionId: chunk.sessionId,
    turnSeq: evidenceMsg.seq,
    role: evidenceMsg.role,
    at,
    excerpt: quote,
  }] : []
  // LLM 只能提议层：contextual 直接进客厅（7 天有效）；knowledge 是「晋升提议」，
  // 由 gate.proposeOnly 送进待审队列，用户确认前不落长期库；anchor 绝不接受。
  const layer = mem.floor === 'knowledge' ? 'knowledge' : 'contextual'
  const item = makeItem(text, {
    grade,
    sessionId: chunk.sessionId,
    turnSeq: evidenceMsg?.seq ?? null,
    cwd: chunk.cwd,
    context: chunk.context,
    source: 'llm-scan',
    quote,
    at,
    by: 'llm',
    now,
    evidence,
    confidence,
    floor: layer,
    floorSetBy: 'proposed',
    floorReason: layer === 'knowledge' ? 'LLM 提议写入书房，待用户确认' : 'LLM 抽取的当前会话/项目情境（未复核）',
  })
  item.extractor = {
    provider: resolved.provider || '',
    model: resolved.model || '',
    promptVersion: PROMPT_VERSION,
    runId: runId || '',
    area: quality.region, // 仅留作诊断对照；不覆盖模型语义判断
  }
  item.reviewNote = layer === 'knowledge'
    ? 'LLM 提议晋升书房，尚待确认；已在收件箱排队。'
    : 'LLM 语义抽取的情境条目：未复核，7 天内仅当前会话/项目可用，可随时驳回或修订。'
  return item
}

/** 旧版规则扫描留下的 pending 候选只退出待审队列，记录和正文原样保留。 */
export function retireLegacyCandidates(store) {
  let retired = 0
  for (const rec of listCandidates(store, 'pending')) {
    const reasons = (rec.reasons || []).join('|')
    const legacy = /旧版|无闸门|规则候选|未达到自动入库阈值/.test(reasons) || rec.item?.stamp?.by === 'rule'
    if (!legacy) continue
    const r = reviewCandidate(store, rec.id, 'reject', { reason: '旧版规则扫描产物，已由语义抽取取代；留档不删除' })
    if (r.ok) retired++
  }
  if (retired) store.audit('distill-retire-legacy', { retired })
  return retired
}

function emptyStatus() {
  return {
    running: false, jobId: null, phase: 'idle', startedAt: null, finishedAt: null,
    totalSessions: 0, doneSessions: 0, totalChunks: 0, doneChunks: 0, skippedChunks: 0, failedChunks: 0,
    calls: 0, added: 0, merged: 0, queued: 0, ignored: 0, failedSessions: 0,
    model: null, currentSession: '', message: '', errors: [], lastActivityAt: null,
  }
}

export function createDistiller({
  ctx, getStore, getConfig = () => ({}), log = () => {},
  extractor = null, listLogs = defaultListLogs, readLog = defaultReadLog,
}) {
  const ownedExtractor = extractor || createLlmExtractor({ ctx, getConfig, log })
  let state = emptyStatus()
  let abort = null
  let activePromise = null
  // chunkId → { at, sessionId, memories, model, ms }。只存成功摘要，不存提示词/原文。
  let progress = null

  function progressFor(store) {
    if (!progress) {
      const raw = store.getJson('distillProgress.v1', null)
      progress = raw && raw.version === 1 && raw.chunks && typeof raw.chunks === 'object' ? raw : { version: 1, chunks: {} }
    }
    return progress
  }

  function publicState() {
    const copy = { ...state, errors: [...(state.errors || [])] }
    return copy
  }

  function persist() {
    state.lastActivityAt = Date.now()
    try {
      const store = getStore()
      store.setJson(STATUS_KEY, publicState())
    } catch { /* 状态写入失败不打断内存进度 */ }
  }

  function status() {
    if (state.running || state.phase !== 'idle') return publicState()
    try {
      const saved = getStore().getJson(STATUS_KEY, null)
      if (saved && typeof saved === 'object') {
        const active = ['preparing', 'reading', 'extracting', 'previewing', 'cancelling']
        const stale = saved.running || active.includes(saved.phase)
        return {
          ...emptyStatus(), ...saved, running: false,
          ...(stale ? {
            phase: 'interrupted',
            message: '上次语义扫描在进程退出时中断；已完成分块已保存，重新开始会从断点续跑',
          } : {}),
        }
      }
    } catch { /* 尚未打开存储时返回空状态 */ }
    return publicState()
  }

  /** 读取全部日志并构造成对话对象；limit=0 表示所有可读会话。 */
  function collectConversations({ limit = 0 } = {}) {
    const metas = listLogs() || []
    const selected = Number(limit) > 0 ? metas.slice(0, Math.min(metas.length, Math.floor(Number(limit)))) : metas
    const convs = []
    let unreadable = 0
    for (const meta of selected) {
      let record
      try { record = readLog(meta.path) } catch { unreadable++; continue }
      if (!record || !record.header) { unreadable++; continue }
      const conv = conversationMessages({ ...record, sessionId: meta.sessionId, cwd: record.header.cwd || meta.cwd, mtime: meta.mtime })
      if (!conv.sessionId) conv.sessionId = meta.sessionId || meta.path
      if (!conv.messages.length) continue
      convs.push(conv)
    }
    return { convs, totalSessions: selected.length, unreadable }
  }

  function plan(convs, cfg) {
    const maxChars = Number(cfg.llmChunkChars) || 16000
    const maxMessageChars = Number(cfg.llmMessageChars) || 5000
    return convs.map((conv) => ({ conv, chunks: chunkConversation(conv, { maxChars, maxMessageChars }) }))
  }

  function explain(err) { return String(err?.message || err || '未知错误').slice(0, 300) }

  async function run(job, store, extractorImpl) {
    const { cfg, limit, force, dryRun, previewChunks } = job
    const runId = state.jobId
    const chunkStatus = progressFor(store).chunks
    try {
      state.phase = 'reading'
      persist()
      const { convs, totalSessions, unreadable } = collectConversations({ limit })
      state.totalSessions = totalSessions
      state.unreadableSessions = unreadable
      if (!convs.length) {
        state.phase = 'done'
        state.message = '没有找到可抽取的真实对话文本'
        state.finishedAt = Date.now(); state.running = false
        persist()
        return publicState()
      }
      const planned = plan(convs, cfg)
      const allChunks = planned.flatMap((p) => p.chunks)
      const pending = allChunks.filter((c) => force || !chunkStatus[c.id])
      const selectedChunks = dryRun ? pending.slice(0, Math.max(1, previewChunks || 1)) : pending
      state.totalChunks = dryRun ? selectedChunks.length : pending.length
      state.skippedChunks = force ? 0 : allChunks.length - pending.length
      state.phase = dryRun ? 'previewing' : 'extracting'
      persist()

      const concurrency = Math.max(1, Math.min(6, Number.isFinite(Number(cfg.llmConcurrency)) ? Math.floor(Number(cfg.llmConcurrency)) : 2))
      const failureBySession = new Map()
      const doneBySession = new Map()
      const markSession = (sid) => {
        const n = (doneBySession.get(sid) || 0) + 1
        doneBySession.set(sid, n)
        if (n >= (sessionTotals.get(sid) || 1)) state.doneSessions++
      }
      const sessionTotals = new Map(planned.map((p) => [p.conv.sessionId, dryRun ? p.chunks.filter((c) => selectedChunks.includes(c)).length : p.chunks.filter((c) => force || !chunkStatus[c.id]).length]))

      const processChunk = async (chunk) => {
        if (job.signal?.aborted) return
        state.currentSession = chunk.context || chunk.sessionId
        persist()
        const started = Date.now()
        const res = await extractorImpl.extract({ transcript: chunk.transcript, sessionId: chunk.sessionId, signal: job.signal })
        state.calls++
        const resolved = res.resolved || extractorImpl.describe?.() || {}
        state.model = { provider: resolved.provider || '', model: resolved.model || '' }
        if (dryRun) {
          for (const mem of res.memories || []) {
            const item = buildMemoryFromCandidate(mem, chunk, { resolved, cfg, now: Date.now(), runId })
            if (item) job.preview.push({ text: item.text, region: item.region, topics: item.topics, secrecy: item.secrecy, tier: item.tier, confidence: item.confidence, floor: item.floor, floorSetBy: item.floorSetBy, evidence: item.evidence?.[0] || null, sessionId: item.sessionId })
            else state.ignored++
          }
          state.doneChunks++
          markSession(chunk.sessionId)
          persist()
          return
        }
        const counts = { added: 0, merged: 0, queued: 0, ignored: 0 }
        const storedIds = []
        for (const mem of res.memories || []) {
          const item = buildMemoryFromCandidate(mem, chunk, { resolved, cfg, now: Date.now(), runId })
          if (!item) { counts.ignored++; continue }
          const threshold = Number.isFinite(Number(cfg.llmAcceptThreshold)) ? Number(cfg.llmAcceptThreshold) : 0.4
          const r = admitModelCandidate(store, item, { threshold, now: Date.now() })
          if (r.status === 'added') counts.added++
          else if (r.status === 'merged') counts.merged++
          else if (r.status === 'existing') counts.merged++
          else if (r.status === 'pending' || r.status === 'pending-duplicate') counts.queued++
          else counts.ignored++
          if (r.id && r.status !== 'pending-duplicate') storedIds.push(r.id)
        }
        // 先落记忆再标记分块完成；中途崩溃最多重抽该块，不会漏记忆。
        chunkStatus[chunk.id] = { at: Date.now(), sessionId: chunk.sessionId, memories: (res.memories || []).length, model: state.model, ms: Date.now() - started }
        store.setJson('distillProgress.v1', progress)
        state.added += counts.added; state.merged += counts.merged; state.queued += counts.queued; state.ignored += counts.ignored
        state.doneChunks++
        markSession(chunk.sessionId)
        store.audit('distill-chunk', { runId, sessionId: chunk.sessionId, chunkId: chunk.id, model: state.model, ...counts, memories: (res.memories || []).length, ids: storedIds.slice(0, 20), ms: Date.now() - started })
        persist()
      }

      let cursor = 0
      async function worker() {
        while (!job.signal?.aborted) {
          const idx = cursor++
          if (idx >= selectedChunks.length) return
          const chunk = selectedChunks[idx]
          try {
            await processChunk(chunk)
          } catch (e) {
            if (job.signal?.aborted || e?.name === 'AbortError') return
            state.failedChunks++
            const sid = chunk.sessionId
            failureBySession.set(sid, (failureBySession.get(sid) || 0) + 1)
            if (state.errors.length < 12) state.errors.push({ sessionId: sid, context: chunk.context, at: Date.now(), error: explain(e) })
            log('distill chunk failed', { sessionId: sid, error: explain(e) })
            persist()
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, selectedChunks.length)) }, () => worker()))
      for (const [sid, n] of failureBySession) {
        if (n > 0) state.failedSessions++
      }
      if (job.signal?.aborted) {
        state.phase = 'cancelled'
        state.message = `已取消：已完成 ${state.doneChunks}/${state.totalChunks} 个分块，成功结果已保存`
      } else if (state.failedChunks > 0) {
        state.phase = 'completed_with_errors'
        state.message = `完成但有失败：${state.failedChunks} 个分块未抽取（已保存成功部分，可重试）`
      } else if (dryRun) {
        state.phase = 'done'
        state.message = `预览完成：${job.preview.length} 条候选，未写入星图`
      } else {
        state.phase = 'done'
        state.message = `完成：新增 ${state.added}，合并 ${state.merged}，低置信 ${state.queued}`
      }
    } catch (e) {
      state.phase = job.signal?.aborted ? 'cancelled' : 'failed'
      state.message = explain(e)
      if (!(e?.name === 'AbortError')) state.errors.push({ at: Date.now(), error: explain(e) })
      log('distill failed', { error: explain(e) })
    } finally {
      state.running = false
      state.currentSession = ''
      state.finishedAt = Date.now()
      persist()
    }
    return publicState()
  }

  async function start(opts = {}) {
    if (state.running) return { ok: false, running: true, message: '已有语义扫描在运行', job: publicState() }
    state = emptyStatus()
    state.running = true
    state.phase = 'preparing'
    state.jobId = 'distill_' + randomUUID().slice(0, 8)
    state.startedAt = Date.now()
    abort = new AbortController()
    const cfg = { ...(getConfig() || {}) }
    const store = getStore()
    state.retiredLegacy = retireLegacyCandidates(store)
    persist()
    const job = { cfg, signal: abort.signal, force: !!opts.force, dryRun: !!opts.dryRun, limit: Number(opts.limit) || 0, previewChunks: Number(opts.previewChunks) || 1, preview: [] }
    // 先解析模型，配置缺失立即失败，不进入长时间扫描。
    try {
      const desc = extractor.describe ? extractor.describe() : { ready: true, provider: '', model: '' }
      if (!desc.ready) throw new Error(desc.error || '没有可用模型')
      state.model = { provider: desc.provider || '', model: desc.model || '' }
    } catch (e) {
      state.running = false; state.phase = 'failed'; state.message = explain(e); state.finishedAt = Date.now()
      state.errors.push({ at: Date.now(), error: explain(e) })
      persist()
      return { ok: false, message: state.message, job: publicState() }
    }
    activePromise = run(job, store, extractor)
    if (job.dryRun) {
      await activePromise
      return { ok: state.phase === 'done', message: state.message, job: publicState(), sample: job.preview }
    }
    return { ok: true, message: '语义扫描已开始', job: publicState() }
  }

  function cancel() {
    if (!state.running) return { ok: false, message: '当前没有正在运行的扫描' }
    try { abort?.abort() } catch { /* ignore */ }
    state.phase = 'cancelling'
    state.message = '正在停止…'
    persist()
    return { ok: true, job: publicState() }
  }

  return { start, cancel, status, collectConversations, wait: () => activePromise, progressFor }
}
