// M8 规则整理：只做生命周期迁移（休眠 / 归档）和增量排队，不调用模型。
//   快忘了 → 只是显示层（亮度 < 0.35，不落库）
//   休眠   → dormantAt，60 天没被用到且亮度 < 0.15
//   归档   → archivedAt，休眠或「当时」满 180 天
// 永久档（tier 0）、置顶、重要度 >= 0.8、L3 机密不进入语义整理队列。
// 定时器只跑这里的规则；模型语义整理由用户手动触发（src/organize.js）。
import { createHash } from 'node:crypto'
import { brightness } from './graph.js'
import { deriveFloor } from './floor.js'

const DAY = 86400000
const RUN_EVERY_MS = 6 * 3600 * 1000
const FIRST_RUN_DELAY = 25 * 1000

export const ORGANIZE_QUEUE_KEY = 'sweepOrganize.v1'

/** 规则整理会排队的对象：只碰已进书房的长期条目（审核通过 / 用户或工具显式写入）；不碰情景流水与储藏室。 */
export function isOrganizeEligible(it) {
  return Boolean(it)
    && !it.archivedAt && !it.dormantAt && !it.invalidAt && !it.supersededBy
    && !it.pinned
    && Number(it.tier) !== 0
    && Number(it.importance ?? 0.5) < 0.8
    && Number(it.secrecy || 0) < 3
    && deriveFloor(it) === 'knowledge'
}

/**
 * 增量签名：只覆盖会影响语义整理输入/结果的内容与状态。
 * 模型整理完成后会把「整理后的签名」记为已处理，避免下一次定时规则把同一版本又排进队。
 */
export function itemSignature(it) {
  const payload = {
    text: String(it?.text || ''),
    tags: Array.isArray(it?.tags) ? it.tags : [],
    topics: Array.isArray(it?.topics) ? it.topics : [],
    region: it?.region || '',
    importance: Number(it?.importance ?? 0.5),
    secrecy: Number(it?.secrecy || 0),
    pinned: Boolean(it?.pinned),
    tier: Number(it?.tier),
    scope: { kind: it?.scope?.kind || '', id: it?.scope?.id || '' },
    archived: Boolean(it?.archivedAt),
    dormant: Boolean(it?.dormantAt),
    invalid: Boolean(it?.invalidAt),
    superseded: Boolean(it?.supersededBy),
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24)
}

export function loadOrganizeQueue(store) {
  let raw = null
  try { raw = store?.getJson?.(ORGANIZE_QUEUE_KEY, null) } catch { raw = null }
  const q = raw && typeof raw === 'object' ? raw : {}
  const pending = []
  const ids = new Set()
  for (const entry of Array.isArray(q.pending) ? q.pending : []) {
    if (!entry || typeof entry.id !== 'string' || typeof entry.sig !== 'string' || ids.has(entry.id)) continue
    ids.add(entry.id)
    pending.push({
      id: entry.id,
      sig: entry.sig,
      queuedAt: Number(entry.queuedAt) || 0,
      updatedAt: Number(entry.updatedAt) || Number(entry.queuedAt) || 0,
      reason: entry.reason === 'changed' ? 'changed' : 'new',
    })
  }
  const seen = {}
  if (q.seen && typeof q.seen === 'object' && !Array.isArray(q.seen)) {
    for (const [id, sig] of Object.entries(q.seen)) if (typeof sig === 'string' && sig) seen[id] = sig
  }
  return {
    version: 1,
    revision: Number.isFinite(Number(q.revision)) ? Number(q.revision) : 0,
    pending,
    seen,
    skipped: Array.isArray(q.skipped) ? q.skipped.filter((entry) => entry && typeof entry.id === 'string') : [],
    cleanedAt: Number(q.cleanedAt) || 0,
    lastEnqueueAt: Number(q.lastEnqueueAt) || 0,
    lastRuleAt: Number(q.lastRuleAt) || 0,
    lastRuleResult: q.lastRuleResult && typeof q.lastRuleResult === 'object' ? q.lastRuleResult : null,
    lastOrganizeAt: Number(q.lastOrganizeAt) || 0,
    lastOrganizeResult: q.lastOrganizeResult && typeof q.lastOrganizeResult === 'object' ? q.lastOrganizeResult : null,
  }
}

export function saveOrganizeQueue(store, queue) {
  const next = {
    version: 1,
    revision: Number(queue.revision) || 0,
    pending: Array.isArray(queue.pending) ? queue.pending : [],
    seen: queue.seen && typeof queue.seen === 'object' ? queue.seen : {},
    skipped: Array.isArray(queue.skipped) ? queue.skipped : [],
    cleanedAt: Number(queue.cleanedAt) || 0,
    lastEnqueueAt: Number(queue.lastEnqueueAt) || 0,
    lastRuleAt: Number(queue.lastRuleAt) || 0,
    lastRuleResult: queue.lastRuleResult || null,
    lastOrganizeAt: Number(queue.lastOrganizeAt) || 0,
    lastOrganizeResult: queue.lastOrganizeResult || null,
  }
  store.setJson(ORGANIZE_QUEUE_KEY, next)
  return next
}

export function createSweeper({ getStore, cfg, log = () => {} }) {
  const state = { runs: 0, lastRunAt: 0, lastResult: { scanned: 0, slept: 0, archived: 0 }, sleptTotal: 0, archivedTotal: 0 }

  const run = (now = Date.now()) => {
    const result = { scanned: 0, slept: 0, archived: 0, queued: 0, updated: 0, dropped: 0, pending: 0, skippedSecret: 0, protected: 0 }
    try {
      const store = getStore()
      if (!store) return result
      const dormantDays = Number(cfg.dormantDays) > 0 ? Number(cfg.dormantDays) : 60
      const archiveDays = Number(cfg.archiveDays) > 0 ? Number(cfg.archiveDays) : 180
      const dormantMs = dormantDays * DAY
      const archiveMs = archiveDays * DAY
      const all = store.all()
      const allIds = new Set(all.map((it) => it.id))
      const queue = loadOrganizeQueue(store)
      const pending = new Map(queue.pending.map((entry) => [entry.id, entry]))
      let lifecycleChanged = false
      let queueChanged = false

      const dropPending = (id) => {
        if (!pending.delete(id)) return
        result.dropped += 1
        queueChanged = true
      }

      for (const it of all) {
        if (it.archivedAt) {
          dropPending(it.id)
          continue
        }
        result.scanned += 1

        // 置顶/永久档/高重要度都属于「在用」，任何整理任务都不碰。
        if (it.pinned || Number(it.tier) === 0 || Number(it.importance) >= 0.8) {
          result.protected += 1
          dropPending(it.id)
          continue
        }

        let current = it
        // 归档：休眠或「当时」满 archiveDays。
        if ((it.dormantAt && now - it.dormantAt > archiveMs) || (it.invalidAt && now - it.invalidAt > archiveMs)) {
          current = { ...it, archivedAt: now }
          store.save(current)
          store.audit('sweep-archive', { id: it.id, from: it.dormantAt ? 'dormant' : 'outdated', tier: it.tier })
          result.archived += 1
          lifecycleChanged = true
        } else if (!it.dormantAt && !it.invalidAt && !it.supersededBy) {
          // 休眠：没被用过够久，且亮度已经很低。
          const idle = now - (it.lastUsedAt || it.lastHit || it.at || now)
          if (idle > dormantMs) {
            const b = brightness({ S: it.S, lastHit: it.lastHit }, it, now)
            if (b < 0.15) {
              current = { ...it, dormantAt: now }
              store.save(current)
              store.audit('sweep-sleep', { id: it.id, idleDays: Math.round(idle / DAY), brightness: Number(b.toFixed(3)), why: '从未真实使用且亮度极低、重要度不高' })
              result.slept += 1
              lifecycleChanged = true
            }
          }
        }

        if (!current || current.archivedAt || current.dormantAt || current.invalidAt || current.supersededBy) {
          dropPending(it.id)
          continue
        }
        if (Number(current.secrecy || 0) >= 3) {
          result.skippedSecret += 1
          dropPending(it.id)
          continue
        }

        const sig = itemSignature(current)
        const previous = pending.get(it.id)
        if (previous && previous.sig === sig) continue
        if (!previous && queue.seen[it.id] === sig) continue
        pending.set(it.id, {
          id: it.id,
          sig,
          queuedAt: previous?.queuedAt || now,
          updatedAt: now,
          reason: previous ? 'changed' : 'new',
        })
        if (previous) result.updated += 1
        else result.queued += 1
        result.pending = pending.size
        queueChanged = true
      }

      // 已删除或已受限的条目不再留在待办里；seen 只保留仍存在的条目，避免无限增长。
      for (const id of [...pending.keys()]) {
        if (!allIds.has(id)) {
          pending.delete(id)
          result.dropped += 1
          queueChanged = true
        }
      }
      for (const id of Object.keys(queue.seen)) if (!allIds.has(id)) delete queue.seen[id]

      result.pending = pending.size
      queue.pending = [...pending.values()]
      if (queueChanged) {
        queue.revision += 1
        queue.lastEnqueueAt = now
      }
      queue.lastRuleAt = now
      queue.lastRuleResult = { ...result }
      saveOrganizeQueue(store, queue)

      if (queueChanged) store.audit('sweep-rule', { queued: result.queued, updated: result.updated, dropped: result.dropped, pending: result.pending })
      if (lifecycleChanged) store.audit('sweep', result)

      state.runs += 1
      state.lastRunAt = now
      state.lastResult = result
      state.sleptTotal += result.slept
      state.archivedTotal += result.archived
    } catch (error) {
      log('整理失败（已跳过）：' + (error?.message || String(error)))
    }
    return result
  }

  // P0：默认关闭自动整理。只有 sweepEnabled 显式为 true 时才挂定时器；配置变化后由 sync() 重新挂/摘。
  let timer = null
  let first = null
  const tick = () => { if (cfg.sweepEnabled === true) run(Date.now()) }
  const disarm = () => {
    if (timer) { clearInterval(timer); timer = null }
    if (first) { clearTimeout(first); first = null }
  }
  const arm = () => {
    if (cfg.sweepEnabled !== true || timer) return
    timer = setInterval(tick, RUN_EVERY_MS)
    timer.unref?.()
    first = setTimeout(tick, FIRST_RUN_DELAY)
    first.unref?.()
  }
  const sync = () => { if (cfg.sweepEnabled === true) arm(); else disarm() }
  sync()

  const stats = () => {
    let persisted = null
    try {
      const store = getStore()
      if (store) persisted = loadOrganizeQueue(store)
    } catch {}
    const lastRunAt = state.lastRunAt || persisted?.lastRuleAt || 0
    return {
      ...state,
      lastRunAt,
      lastResult: state.lastRunAt ? state.lastResult : (persisted?.lastRuleResult || state.lastResult),
      enabled: cfg.sweepEnabled === true,
      queue: {
        pending: persisted?.pending?.length || 0,
        seen: persisted ? Object.keys(persisted.seen).length : 0,
        skipped: persisted?.skipped?.length || 0,
        cleanedAt: persisted?.cleanedAt || 0,
        revision: persisted?.revision || 0,
        lastEnqueueAt: persisted?.lastEnqueueAt || 0,
        lastOrganizeAt: persisted?.lastOrganizeAt || 0,
        lastOrganizeResult: persisted?.lastOrganizeResult || null,
      },
    }
  }

  const dispose = () => disarm()

  return { run, stats, sync, dispose }
}
