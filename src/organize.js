// 记忆语义整理（只在用户手动触发时调用模型）。
// 输入是 sweep.js 规则预处理后留下的增量队列；模型只能做保守的字段更新或标记重复项被取代，不删除数据。
import { revise, restamp } from './item.js'
import { redact } from './redact.js'
import {
  isOrganizeEligible,
  itemSignature,
  loadOrganizeQueue,
  saveOrganizeQueue,
} from './sweep.js'

const REGIONS = new Set(['core', 'knowledge', 'person', 'event'])

function abortError() {
  const e = new Error('语义整理已停止')
  e.name = 'AbortError'
  return e
}

function normalizeTopics(raw) {
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(/[,，\n]+/) : [])
  const out = []
  for (const value of list) {
    if (typeof value !== 'string' && typeof value !== 'number') continue
    const topic = String(value).trim().replace(/^#+/, '').trim().slice(0, 24)
    if (!topic) continue
    out.push(topic)
  }
  return [...new Set(out)].slice(0, 8)
}

function sameScope(a, b) {
  const ak = a?.scope?.kind || ''
  const bk = b?.scope?.kind || ''
  if (ak !== bk) return false
  if (ak === 'global') return true
  return String(a?.scope?.id || '') === String(b?.scope?.id || '')
}

/** 把模型输出校验成可执行计划；格式/覆盖范围有误时整批拒绝，不能误改一半。 */
function planBatch(items, rawResults, threshold) {
  if (!Array.isArray(rawResults)) throw new Error('模型整理结果不是数组')
  const byId = new Map(items.map((it) => [it.id, it]))
  const rawById = new Map()
  for (const raw of rawResults) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !byId.has(raw.id)) throw new Error('模型整理结果包含未知条目')
    if (rawById.has(raw.id)) throw new Error('模型整理结果包含重复条目')
    rawById.set(raw.id, raw)
  }
  for (const id of byId.keys()) if (!rawById.has(id)) throw new Error('模型整理结果遗漏了待整理的条目')

  const plans = new Map()
  for (const item of items) {
    const raw = rawById.get(item.id)
    let action = String(raw.action || 'keep').toLowerCase()
    if (action === 'skip' || action === 'noop' || action === 'none') action = 'keep'
    if (!['keep', 'update', 'merge'].includes(action)) throw new Error(`模型整理返回了未知动作：${action}`)
    const confidence = Number(raw.confidence)
    const score = Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0
    if (action === 'keep') {
      plans.set(item.id, { action: 'keep', confidence: score, held: false, ignored: false, noChange: false })
      continue
    }
    if (score < threshold) {
      plans.set(item.id, { action: 'keep', confidence: score, held: true, ignored: false, noChange: false })
      continue
    }
    if (action === 'update') {
      const patch = {}
      if (raw.text !== undefined) {
        if (typeof raw.text !== 'string') throw new Error('模型返回的 text 不是字符串')
        const text = raw.text.trim()
        if (!text || text.length > 500) throw new Error('模型返回的 text 为空或超过 500 字')
        if (text !== item.text) patch.text = text
      }
      const rawTopics = raw.topics !== undefined ? raw.topics : raw.tags
      if (rawTopics !== undefined) {
        if (!Array.isArray(rawTopics) && typeof rawTopics !== 'string') throw new Error('模型返回的 topics 格式有误')
        const topics = normalizeTopics(rawTopics)
        if (topics.length) {
          const current = Array.isArray(item.topics) ? item.topics : (Array.isArray(item.tags) ? item.tags : [])
          if (JSON.stringify(topics) !== JSON.stringify(current)) patch.topics = topics
        }
      }
      if (raw.region !== undefined) {
        if (typeof raw.region !== 'string' || !REGIONS.has(raw.region)) throw new Error('模型返回了未知区域')
        if (raw.region !== item.region) patch.region = raw.region
      }
      if (raw.importance !== undefined) {
        const imp = Number(raw.importance)
        if (!Number.isFinite(imp) || imp < 0 || imp > 1) throw new Error('模型返回的 importance 超出 0–1')
        if (imp !== Number(item.importance ?? 0.5)) patch.importance = imp
      }
      if (!Object.keys(patch).length) {
        plans.set(item.id, { action: 'keep', confidence: score, held: false, ignored: false, noChange: true })
      } else {
        plans.set(item.id, { action: 'update', patch, confidence: score, held: false, ignored: false, noChange: false })
      }
      continue
    }

    // merge：只接受同一批内、同密级、同作用域的不同条目，防止跨项目/跨密级拼接。
    const targetId = typeof raw.mergeInto === 'string' ? raw.mergeInto : ''
    const target = byId.get(targetId)
    if (!targetId || targetId === item.id || !target) {
      plans.set(item.id, { action: 'keep', confidence: score, held: false, ignored: true, noChange: false })
    } else if (Number(item.secrecy || 0) !== Number(target.secrecy || 0) || !sameScope(item, target)) {
      plans.set(item.id, { action: 'keep', confidence: score, held: false, ignored: true, noChange: false })
    } else {
      plans.set(item.id, { action: 'merge', targetId, confidence: score, held: false, ignored: false, noChange: false })
    }
  }

  // 合并目标必须保留自身（keep/update）；禁止互相合并或链式合并。
  // 先固定原始合并边再判断：否则按遍历顺序改掉环上一条边后，另一条会被误当成合法的单边合并。
  const mergeSources = new Set()
  for (const [id, plan] of plans) if (plan.action === 'merge') mergeSources.add(id)
  for (const [id, plan] of plans) {
    if (plan.action !== 'merge') continue
    const targetPlan = plans.get(plan.targetId)
    if (!targetPlan || targetPlan.action === 'merge' || mergeSources.has(plan.targetId)) {
      plans.set(id, { action: 'keep', confidence: plan.confidence, held: false, ignored: true, noChange: false })
    }
  }
  return plans
}

/**
 * 校验并应用一批模型结果（导出供单测）。
 * 模型只可改 text/topics/region/importance 或把同批重复项标为 superseded；不改 hits、lastHit、at、scope、tier、pinned。
 */
export function applyOrganizeResults(store, items, rawResults, { threshold = 0.7, now = Date.now(), meta = {} } = {}) {
  const plans = planBatch(items, rawResults, Math.max(0, Math.min(1, Number(threshold) || 0)))
  const working = new Map()
  for (const snapshot of items) {
    const current = store.get(snapshot.id)
    if (!current || itemSignature(current) !== itemSignature(snapshot)) {
      const e = new Error('待整理条目在模型调用期间已变化，本批留待下次处理')
      e.code = 'ORGANIZE_STALE'
      throw e
    }
    const clone = { ...current }
    if (Array.isArray(current.revisions)) clone.revisions = current.revisions.map((r) => ({ ...r }))
    if (Array.isArray(current.evidence)) clone.evidence = current.evidence.map((e) => ({ ...e }))
    working.set(snapshot.id, clone)
  }

  let updated = 0, merged = 0, unchanged = 0, held = 0, ignored = 0
  const modelMeta = {
    provider: String(meta?.provider || '').slice(0, 100),
    model: String(meta?.model || '').slice(0, 160),
  }

  // 先做所有字段更新，再执行合并，保证合并目标拿到本批整理后的最终文本/标签。
  for (const item of items) {
    const plan = plans.get(item.id)
    if (plan.action !== 'update') continue
    const next = working.get(item.id)
    let changed = false
    for (const [field, value] of Object.entries(plan.patch)) {
      if (field === 'text') {
        if (next.text !== value) { revise(next, 'text', value, 'llm-organize', now); changed = true }
      } else if (field === 'topics') {
        if (JSON.stringify(next.tags || []) !== JSON.stringify(value)) { revise(next, 'tags', [...value], 'llm-organize', now); changed = true }
        if (JSON.stringify(next.topics || []) !== JSON.stringify(value)) { revise(next, 'topics', [...value], 'llm-organize', now); changed = true }
      } else if (field === 'region') {
        if (next.region !== value) { revise(next, 'region', value, 'llm-organize', now); changed = true }
      } else if (field === 'importance') {
        if (Number(next.importance ?? 0.5) !== value) { revise(next, 'importance', value, 'llm-organize', now); changed = true }
      }
    }
    if (!changed) { unchanged += 1; continue }
    restamp(next, 'llm-organize', now)
    store.save(next)
    store.audit('organize-update', {
      id: next.id, fields: Object.keys(plan.patch), confidence: plan.confidence, ...modelMeta,
    })
    working.set(next.id, next)
    updated += 1
  }

  for (const item of items) {
    const plan = plans.get(item.id)
    if (plan.action === 'keep') {
      if (plan.held) held += 1
      else if (plan.ignored) ignored += 1
      else unchanged += 1
      continue
    }
    if (plan.action !== 'merge') continue
    const source = working.get(item.id)
    const target = working.get(plan.targetId)
    const old = { ...source, supersededBy: target.id, mergedInto: target.id, state: 'superseded', mergedAt: now }
    store.save(old)
    working.set(old.id, old)
    const nextTarget = {
      ...target,
      evidence: [
        ...(target.evidence || []),
        { kind: 'organize-merge', at: now, from: source.id, excerpt: redact(source.text || '').slice(0, 160) },
      ].slice(-30),
    }
    store.save(nextTarget)
    working.set(nextTarget.id, nextTarget)
    store.audit('organize-merge', { sourceId: source.id, targetId: target.id, confidence: plan.confidence, ...modelMeta })
    merged += 1
  }

  const finalSigs = new Map()
  for (const [id, item] of working) finalSigs.set(id, itemSignature(item))
  return { updated, merged, unchanged, held, ignored, finalSigs, plans }
}

function emptyJob() {
  return {
    running: false, phase: 'idle', startedAt: 0, finishedAt: 0, total: 0, done: 0, batches: 0,
    updated: 0, merged: 0, unchanged: 0, held: 0, ignored: 0,
    failed: 0, failedBatches: 0, stale: 0, calls: 0, model: null, errors: [], message: '',
  }
}

/** 把模型整理成功的条目从待办移入 seen；若调用期间该条已被编辑（队列签名换了），不动新待办。 */
function completeEntries(store, entries, finalSigs) {
  const queue = loadOrganizeQueue(store)
  let changed = false
  for (const entry of entries) {
    const index = queue.pending.findIndex((it) => it.id === entry.id)
    if (index < 0 || queue.pending[index].sig !== entry.sig) continue
    queue.pending.splice(index, 1)
    queue.seen[entry.id] = finalSigs.get(entry.id) || entry.sig
    changed = true
  }
  if (changed) {
    queue.revision += 1
    saveOrganizeQueue(store, queue)
  }
}

export function createOrganizer({ getStore, getConfig = () => ({}), extractor, log = () => {} }) {
  let job = emptyJob()
  let controller = null
  let drainPromise = null
  let disposed = false

  const status = () => {
    let queue = null
    try { queue = loadOrganizeQueue(getStore()) } catch {}
    return {
      ...job,
      errors: job.errors.map((e) => String(e)).slice(-6),
      pending: queue?.pending?.length || 0,
      lastOrganizeAt: queue?.lastOrganizeAt || 0,
      lastOrganizeResult: queue?.lastOrganizeResult || null,
    }
  }

  async function drainQueue(startedAt, signal) {
    const cfg = getConfig() || {}
    const store = getStore()
    const initial = loadOrganizeQueue(store)
    const snapshot = new Map(initial.pending.map((entry) => [entry.id, entry]))
    const ids = [...snapshot.keys()]
    const batchSize = Math.max(1, Math.min(50, Math.floor(Number(cfg.organizeBatchSize) || 20)))
    const threshold = Number.isFinite(Number(cfg.organizeMinConfidence))
      ? Math.max(0, Math.min(1, Number(cfg.organizeMinConfidence)))
      : 0.7

    for (let offset = 0; offset < ids.length; offset += batchSize) {
      if (signal.aborted) throw abortError()
      const batchIds = ids.slice(offset, offset + batchSize)
      const queueNow = loadOrganizeQueue(store)
      const pendingNow = new Map(queueNow.pending.map((entry) => [entry.id, entry]))
      const entries = []
      const items = []
      for (const id of batchIds) {
        const expected = snapshot.get(id)
        const queued = pendingNow.get(id)
        if (!expected || !queued || queued.sig !== expected.sig) continue
        const item = store.get(id)
        if (!item || itemSignature(item) !== expected.sig || !isOrganizeEligible(item)) continue
        entries.push(expected)
        items.push(item)
      }

      if (items.length) {
        try {
          // 模型只需要这些字段；不带路径、会话 id、证据原文等额外上下文。
          const input = items.map((it) => ({
            id: it.id, text: it.text, topics: Array.isArray(it.topics) ? it.topics : (it.tags || []),
            region: it.region, importance: Number(it.importance ?? 0.5),
          }))
          const res = await extractor.organize({ items: input, signal })
          if (signal.aborted) throw abortError()
          job.calls += 1
          const model = res?.resolved || null
          if (model) job.model = { provider: model.provider || '', model: model.model || '' }
          const outcome = applyOrganizeResults(store, items, res?.results, {
            threshold, now: Date.now(), meta: model || {},
          })
          completeEntries(store, entries, outcome.finalSigs)
          job.updated += outcome.updated
          job.merged += outcome.merged
          job.unchanged += outcome.unchanged
          job.held += outcome.held
          job.ignored += outcome.ignored
        } catch (error) {
          if (signal.aborted || error?.name === 'AbortError') throw abortError()
          const message = String(error?.message || error).slice(0, 300)
          if (error?.code === 'ORGANIZE_STALE') {
            job.stale += items.length
            log('语义整理跳过已变化的条目：' + message)
          } else {
            job.failed += items.length
            job.failedBatches += 1
            log('语义整理失败（增量保留待办）：' + message)
          }
          job.errors.push(`第 ${Math.floor(offset / batchSize) + 1} 批：${message}`)
          if (job.errors.length > 6) job.errors.shift()
        }
      }
      job.batches += 1
      job.done += batchIds.length
    }
  }

  const recordFinish = (at) => {
    try {
      const store = getStore()
      if (!store) return
      const queue = loadOrganizeQueue(store)
      queue.lastOrganizeAt = at
      queue.lastOrganizeResult = {
        at, updated: job.updated, merged: job.merged, unchanged: job.unchanged, held: job.held,
        ignored: job.ignored, failed: job.failed, stale: job.stale, calls: job.calls,
        model: job.model, phase: job.phase,
      }
      saveOrganizeQueue(store, queue)
    } catch {}
  }

  const begin = ({ now = Date.now() } = {}) => {
    if (disposed) return { ok: false, started: false, running: false, message: '语义整理已停止', job: status() }
    if (drainPromise) return { ok: true, started: false, running: true, message: '语义整理正在进行，增量仍在处理中', job: status() }
    let queue = null
    try { queue = loadOrganizeQueue(getStore()) } catch {}
    if (!queue?.pending?.length) {
      return { ok: true, started: false, running: false, message: '没有待语义整理的增量', job: status() }
    }

    const ctl = new AbortController()
    controller = ctl
    job = { ...emptyJob(), running: true, phase: 'running', startedAt: now, total: queue.pending.length }
    drainPromise = drainQueue(now, ctl.signal)
      .then(() => {
        const clean = job.failed === 0 && job.stale === 0
        job.phase = clean ? 'done' : (job.updated + job.merged + job.unchanged + job.held + job.ignored > 0 ? 'done' : 'failed')
        const tail = job.failed || job.stale
          ? `；${job.failed ? `失败 ${job.failed} 条保留待办` : ''}${job.failed && job.stale ? '，' : ''}${job.stale ? `${job.stale} 条期间有修改留待下轮` : ''}`
          : ''
        job.message = `语义整理完成：修改 ${job.updated}，合并 ${job.merged}，无需修改 ${job.unchanged}${job.held ? `，低置信保留 ${job.held}` : ''}${job.ignored ? `，规则拒绝 ${job.ignored}` : ''}${tail}`
      })
      .catch((error) => {
        if (ctl.signal.aborted || error?.name === 'AbortError') {
          job.phase = 'canceled'
          job.message = '语义整理已停止，未处理的增量仍在队列'
        } else {
          job.phase = 'failed'
          job.message = '语义整理失败：' + String(error?.message || error).slice(0, 200)
          job.errors.push(job.message)
        }
      })
      .finally(() => {
        job.running = false
        job.finishedAt = Date.now()
        if (controller === ctl) controller = null
        drainPromise = null
        recordFinish(job.finishedAt)
      })
    return { ok: true, started: true, running: true, message: `已开始语义整理，待处理 ${queue.pending.length} 条`, job: status() }
  }

  /** 手动触发的完整执行：返回的 Promise 在增量全部批次处理完后 resolve（测试/内部用）。 */
  const run = async (opts = {}) => {
    const started = begin(opts)
    if (drainPromise) await drainPromise
    return { ...status(), started: started.started, existing: started.running && !started.started }
  }

  const cancel = () => {
    try { controller?.abort() } catch {}
    return { ok: true, message: controller ? '正在停止语义整理…' : '当前没有运行中的语义整理' }
  }

  const dispose = () => {
    disposed = true
    try { controller?.abort() } catch {}
  }

  return { begin, run, cancel, dispose, status }
}
