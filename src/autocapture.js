// M1.2 自动抽取：轮次结束时把这一轮里值得记的句子判级入库。
// 节流 1.5s 合并同轮多条；陪聊会话跳过；任何异常都只计数，不抛给对话。
import { candidatesFromMessage, assistantCandidates, eventText, isHumanMessage, contextOf } from './extract.js'
import { mergeInto } from './dedup.js'

const DEBOUNCE_MS = 1500
const MAX_BUFFER = 24

/**
 * @param {object} options
 * @param {object} options.ctx     插件 ctx（用 ctx.on('session/event') 订阅）
 * @param {() => object} options.getStore
 * @param {object} options.cfg     运行时配置（读 cfg.autoCapture）
 * @param {(result: object) => void} [options.onCaptured]
 * @param {(message: string) => void} [options.log]
 */
export function createAutoCapture({ ctx, getStore, cfg, onCaptured, log = () => {} }) {
  const buffers = new Map() // sessionId → [{role, text, at, cwd, context}]
  const timers = new Map() // sessionId → timeout
  const titles = new Map() // sessionId → 会话标题（给记忆做锚点）
  const counters = { captured: 0, merged: 0, skipped: 0, turns: 0 }

  const push = (sessionId, unit) => {
    const list = buffers.get(sessionId) || []
    if (list.length >= MAX_BUFFER) list.shift()
    list.push(unit)
    buffers.set(sessionId, list)
  }

  const flush = (sessionId) => {
    const timer = timers.get(sessionId)
    if (timer) { clearTimeout(timer); timers.delete(sessionId) }
    const units = buffers.get(sessionId)
    buffers.delete(sessionId)
    if (!units || !units.length) return null

    let added = 0
    let merged = 0
    try {
      const store = getStore()
      if (!store) return null
      for (const unit of units) {
        const meta = {
          sessionId,
          cwd: unit.cwd || '',
          context: unit.context || '',
          at: unit.at || Date.now(),
          source: 'auto',
          sessionSecrecy: cfg.defaultSecrecy ?? 1,
        }
        const list = unit.role === 'assistant'
          ? assistantCandidates(unit.text, meta)
          : candidatesFromMessage(unit.text, meta)
        for (const item of list) {
          const result = mergeInto(store, item)
          if (result.merged) { merged += 1; continue }
          store.save(item)
          added += 1
        }
      }
      counters.captured += added
      counters.merged += merged
      if (added || merged) {
        store.audit('autocapture', { sessionId, added, merged, units: units.length })
        onCaptured?.({ sessionId, added, merged })
      }
      return { sessionId, added, merged }
    } catch (error) {
      counters.skipped += 1
      log('自动抽取失败（已跳过）：' + (error?.message || String(error)))
      return null
    }
  }

  const schedule = (sessionId) => {
    const old = timers.get(sessionId)
    if (old) clearTimeout(old)
    const timer = setTimeout(() => { flush(sessionId) }, DEBOUNCE_MS)
    timer.unref?.()
    timers.set(sessionId, timer)
  }

  const dispose = ctx.effect(() => {
    const off = ctx.on('session/event', (session, event) => {
      try {
        if (!cfg.autoCapture) return
        const sessionId = String(session?.id || '')
        if (!sessionId) return
        const cwd = String(session?.meta?.cwd || session?.cwd || '')
        // 陪聊会话每句话都是一个 turn，自动记会把记忆库塞满无关对话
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
        const context = contextOf(cwd, titles.get(sessionId) || String(session?.meta?.title || session?.title || ''))
        if (type === 'user/message') {
          if (!isHumanMessage(event)) return
          const text = eventText(event)
          if (!text) return
          push(sessionId, { role: 'user', text, at: event.time, cwd, context })
          schedule(sessionId)
          return
        }
        if (type === 'assistant/message') {
          // 只有本轮已经有用户消息时才收助手侧，避免把整段输出当候选
          if (!buffers.get(sessionId)?.length) return
          const text = eventText(event)
          if (!text) return
          push(sessionId, { role: 'assistant', text, at: event.time, cwd, context })
        }
      } catch (error) {
        counters.skipped += 1
      }
    })

    return () => {
      try { off?.() } catch {}
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      buffers.clear()
    }
  }, 'memory-starmap: autocapture')

  return {
    stats: () => ({ ...counters, buffered: buffers.size, enabled: Boolean(cfg.autoCapture) }),
    flushAll: () => [...buffers.keys()].map((id) => flush(id)).filter(Boolean),
    dispose,
  }
}
