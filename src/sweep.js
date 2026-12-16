// M8 遗忘＝整理：三级迁移，永不删除。
//   快忘了 → 只是显示层（亮度 < 0.35，不落库）
//   休眠   → dormantAt，60 天没被用到且亮度 < 0.2
//   归档   → archivedAt，休眠或「当时」满 180 天
// 永久档（tier 0）一律不碰：钉住的记忆不会被整理任务动。
import { brightness } from './graph.js'

const DAY = 86400000
const RUN_EVERY_MS = 6 * 3600 * 1000
const FIRST_RUN_DELAY = 25 * 1000

export function createSweeper({ getStore, cfg, log = () => {} }) {
  const state = { runs: 0, lastRunAt: 0, lastResult: { scanned: 0, slept: 0, archived: 0 }, sleptTotal: 0, archivedTotal: 0 }

  const run = (now = Date.now()) => {
    const result = { scanned: 0, slept: 0, archived: 0 }
    try {
      const store = getStore()
      if (!store) return result
      const dormantDays = Number(cfg.dormantDays) > 0 ? Number(cfg.dormantDays) : 60
      const archiveDays = Number(cfg.archiveDays) > 0 ? Number(cfg.archiveDays) : 180
      const dormantMs = dormantDays * DAY
      const archiveMs = archiveDays * DAY
      let changed = false

      for (const it of store.all()) {
        if (it.archivedAt) continue
        result.scanned += 1
        // 置顶/永久档/高重要度都属于「在用」，整理任务不碰。
        if (it.pinned || Number(it.tier) === 0 || Number(it.importance) >= 0.8) continue

        // 归档：休眠或「当时」满 archiveDays
        if ((it.dormantAt && now - it.dormantAt > archiveMs) || (it.invalidAt && now - it.invalidAt > archiveMs)) {
          const next = { ...it, archivedAt: now }
          store.save(next)
          store.audit('sweep-archive', { id: it.id, from: it.dormantAt ? 'dormant' : 'outdated', tier: it.tier })
          result.archived += 1
          changed = true
          continue
        }

        // 休眠：没被用过够久，且亮度已经很低
        if (!it.dormantAt && !it.invalidAt && !it.supersededBy) {
          const idle = now - (it.lastUsedAt || it.lastHit || it.at || now)
          if (idle > dormantMs) {
            const b = brightness({ S: it.S, lastHit: it.lastHit }, it, now)
            if (b < 0.15) {
              const next = { ...it, dormantAt: now }
              store.save(next)
              store.audit('sweep-sleep', { id: it.id, idleDays: Math.round(idle / DAY), brightness: Number(b.toFixed(3)), why: '从未真实使用且亮度极低、重要度不高' })
              result.slept += 1
              changed = true
            }
          }
        }
      }

      state.runs += 1
      state.lastRunAt = now
      state.lastResult = result
      state.sleptTotal += result.slept
      state.archivedTotal += result.archived
      if (changed) store.audit('sweep', result)
    } catch (error) {
      log('整理失败（已跳过）：' + (error?.message || String(error)))
    }
    return result
  }

  const timer = setInterval(() => run(), RUN_EVERY_MS)
  timer.unref?.()
  const first = setTimeout(() => run(), FIRST_RUN_DELAY)
  first.unref?.()

  const dispose = () => {
    clearInterval(timer)
    clearTimeout(first)
  }

  return {
    run,
    stats: () => ({ ...state, enabled: cfg.sweepEnabled !== false }),
    dispose,
  }
}
