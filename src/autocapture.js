// 实时语义抽取：一轮对话结束后，把这一轮的真实文本交给 LLM 归纳值得长期记住的事实。
// 异步执行，不阻塞对话；失败只计数与记日志。是否自动启用由 cfg.autoCapture 控制。
import { messageText, cleanConversationText, createLlmExtractor } from './llm.js'
import { chunkConversation, buildMemoryFromCandidate, conversationMessages } from './distill.js'
import { admitModelCandidate } from './gate.js'
import { contextOf, isHumanMessage, titleOf } from './extract.js'

const DEBOUNCE_MS = 1500
const MAX_BUFFER = 30

/**
 * @param {object} options
 * @param {object} options.ctx     插件 ctx（用 ctx.on('session/event') 订阅）
 * @param {() => object} options.getStore
 * @param {object} options.cfg     运行时配置（读 cfg.autoCapture）
 * @param {object} [options.extractor] 可注入抽取器（测试用）
 * @param {(result: object) => void} [options.onCaptured]
 * @param {(message: string) => void} [options.log]
 */
export function createAutoCapture({ ctx, getStore, cfg, extractor = null, onCaptured, log = () => {} }) {
  const buffers = new Map() // sessionId → [{role, text, at, cwd, context, turnSeq}]
  const timers = new Map()
  const titles = new Map()
  const counters = { captured: 0, pending: 0, merged: 0, skipped: 0, failed: 0, calls: 0, turns: 0, running: 0 }
  const llm = extractor || createLlmExtractor({ ctx, getConfig: () => cfg, log })
  let disposed = false

  const push = (sessionId, unit) => {
    const list = buffers.get(sessionId) || []
    if (list.length >= MAX_BUFFER) list.shift()
    list.push(unit)
    buffers.set(sessionId, list)
  }

  async function doFlush(sessionId, units, meta) {
    counters.running += 1
    try {
      if (!cfg.autoCapture || disposed) return { sessionId, added: 0, pending: 0, merged: 0, skipped: units.length, aborted: true }
      const remaining = [...units]
      const conv = {
        sessionId,
        cwd: meta.cwd || '',
        title: meta.title || '',
        context: contextOf(meta.cwd || '', meta.title || ''),
        createdAt: units[0]?.at || Date.now(),
        messages: units.map((u, i) => ({ ...u, seq: u.turnSeq ?? (i + 1), text: cleanConversationText(u.text) })).filter((u) => u.text),
      }
      const chunks = chunkConversation(conv, { maxChars: Number(cfg.llmChunkChars) || 16000, maxMessageChars: Number(cfg.llmMessageChars) || 5000 })
      const store = getStore()
      if (!store) return null
      let added = 0, merged = 0, pending = 0, skipped = 0, failed = 0
      for (const chunk of chunks) {
        try {
          const res = await llm.extract({ transcript: chunk.transcript, sessionId, signal: undefined })
          counters.calls += 1
          const resolved = res.resolved || {}
          for (const mem of res.memories || []) {
            const item = buildMemoryFromCandidate(mem, { ...chunk, sessionId }, { resolved, cfg, now: Date.now(), runId: 'auto' })
            if (!item) { skipped += 1; continue }
            item.source = 'auto'
            item.reviewNote = '实时语义抽取（轮次结束），可在星图中修订或标为失效。'
            const threshold = Number.isFinite(Number(cfg.llmAcceptThreshold)) ? Number(cfg.llmAcceptThreshold) : 0.4
            const outcome = admitModelCandidate(store, item, { threshold, now: Date.now(), reasons: ['实时'] })
            if (outcome.status === 'added') added += 1
            else if (outcome.status === 'merged' || outcome.status === 'existing') merged += 1
            else if (outcome.status === 'pending' || outcome.status === 'pending-duplicate') pending += 1
            else skipped += 1
          }
        } catch (error) {
          failed += 1
          counters.failed += 1
          log('实时语义抽取失败（已跳过该片段）：' + (error?.message || String(error)))
        }
      }
      counters.captured += added
      counters.pending += pending
      counters.merged += merged
      counters.skipped += skipped
      if (added || merged || pending || failed) {
        try { store.audit('autocapture-llm', { sessionId, added, pending, merged, skipped, failed, units: units.length, chunks: chunks.length }) } catch {}
        try { onCaptured?.({ sessionId, added, pending, merged, failed }) } catch {}
      }
      return { sessionId, added, pending, merged, skipped, failed }
    } catch (error) {
      counters.failed += 1
      log('自动语义抽取失败（已跳过）：' + (error?.message || String(error)))
      return null
    } finally {
      counters.running = Math.max(0, counters.running - 1)
    }
  }

  /** 立即异步抽取某会话缓冲区中的一轮；返回 Promise<统计|null>。 */
  const flush = (sessionId) => {
    const timer = timers.get(sessionId)
    if (timer) { clearTimeout(timer); timers.delete(sessionId) }
    const units = buffers.get(sessionId)
    buffers.delete(sessionId)
    if (!units || !units.length) return Promise.resolve(null)
    const first = units[0]
    return doFlush(sessionId, units, { cwd: first.cwd || '', title: titles.get(sessionId) || first.title || '' })
  }

  const schedule = (sessionId) => {
    const old = timers.get(sessionId)
    if (old) clearTimeout(old)
    const timer = setTimeout(() => { void flush(sessionId) }, DEBOUNCE_MS)
    timer.unref?.()
    timers.set(sessionId, timer)
  }

  const dispose = ctx.effect(() => {
    const off = ctx.on('session/event', (session, event) => {
      try {
        if (!cfg.autoCapture || disposed) return
        const sessionId = String(session?.id || '')
        if (!sessionId) return
        const cwd = String(session?.meta?.cwd || session?.cwd || '')
        if (/aurabot[\\/]qq-chats/i.test(cwd)) return
        const type = String(event?.type || '')
        if (type === 'session/title') {
          const next = String(event?.data?.title || '').trim()
          if (next) titles.set(sessionId, next)
          return
        }
        if (type === 'turn/end') {
          counters.turns += 1
          if (buffers.get(sessionId)?.length) schedule(sessionId)
          return
        }
        const title = titles.get(sessionId) || String(session?.meta?.title || session?.title || '')
        const context = contextOf(cwd, title)
        if (type === 'user/message') {
          if (!isHumanMessage(event)) return
          const text = messageText(event)
          if (!text) return
          push(sessionId, { role: 'user', text, at: event.time || Date.now(), cwd, context, title, turnSeq: event.seq ?? event.turnSeq ?? null })
          return
        }
        if (type === 'assistant/message') {
          if (!buffers.get(sessionId)?.length) return
          const text = messageText(event)
          if (!text) return
          push(sessionId, { role: 'assistant', text, at: event.time || Date.now(), cwd, context, title, turnSeq: event.seq ?? event.turnSeq ?? null })
        }
      } catch {
        counters.skipped += 1
      }
    })
    return () => {
      disposed = true
      try { off?.() } catch {}
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      buffers.clear()
    }
  }, 'memory-starmap: autocapture')

  return {
    stats: () => ({ ...counters, buffered: buffers.size, enabled: Boolean(cfg.autoCapture) }),
    flushAll: () => Promise.all([...buffers.keys()].map((id) => flush(id))).then((list) => list.filter(Boolean)),
    flush,
    dispose,
  }
}
