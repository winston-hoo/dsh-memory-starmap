// P0：备份真实记忆库，并清空旧版规则整理积压队列。
// 只改队列元数据（pending → skipped，并在 seen 里记下签名），不删除任何记忆正文。
// 用法：node scripts/p0-reset-queue.mjs            （只读预演）
//       node scripts/p0-reset-queue.mjs --apply    （备份后执行）
import { backup } from 'node:sqlite'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { openStore, workspaceSlug } from '../src/store.js'
import { loadOrganizeQueue, saveOrganizeQueue } from '../src/sweep.js'

const APPLY = process.argv.includes('--apply')
const PROFILE = 'C:/Users/wen13/.dsh/profiles/desktop'
const ROOT = join(homedir(), '.dsh', 'plugins-data', 'memory-starmap')
const DIR = join(ROOT, workspaceSlug(PROFILE))
const DB = join(DIR, 'memory.sqlite')
const STAMP = new Date().toISOString().replace(/[:.]/g, '-')
const BACKUP = join(DIR, `p0-queue-backup-${STAMP}.sqlite`)
const SKIPPED_JSON = BACKUP.replace(/\.sqlite$/, '.skipped.json')
const REASON = 'P0：停用自动整理，清空旧版规则积压队列；不删除任何记忆正文'

if (!existsSync(DB)) throw new Error('未找到真实记忆库：' + DB)
const store = openStore(PROFILE)
const before = store.all().length
const queue = loadOrganizeQueue(store)
const pending = queue.pending.length
console.log(JSON.stringify({
  apply: APPLY, db: DB, items: before, pending,
  seen: Object.keys(queue.seen).length, alreadySkipped: queue.skipped.length,
  backup: APPLY ? BACKUP : null,
}, null, 2))
if (!APPLY) process.exit(0)

mkdirSync(dirname(BACKUP), { recursive: true })
await backup(store.db, BACKUP)
if (!existsSync(BACKUP)) throw new Error('备份未生成，中止清理')

const now = Date.now()
const cleanedEntries = queue.pending.map((entry) => ({ ...entry, status: 'cleaned', cleanedAt: now, cleanedReason: REASON }))
const merged = new Map(queue.skipped.map((entry) => [entry.id, entry]))
for (const entry of cleanedEntries) merged.set(entry.id, entry)
const seen = { ...queue.seen }
for (const entry of queue.pending) seen[entry.id] = entry.sig
const next = saveOrganizeQueue(store, {
  ...queue,
  pending: [],
  seen,
  skipped: [...merged.values()],
  cleanedAt: now,
  revision: queue.revision + 1,
})
store.audit('sweep-queue-clean', { backup: BACKUP, cleared: pending, items: before, reason: REASON })
writeFileSync(SKIPPED_JSON, JSON.stringify({ at: now, db: DB, backup: BACKUP, cleared: pending, skipped: next.skipped }, null, 2), 'utf8')
console.log(JSON.stringify({
  ok: true, backup: BACKUP, skippedJson: SKIPPED_JSON,
  cleared: pending,
  pendingAfter: loadOrganizeQueue(store).pending.length,
  skippedTotal: next.skipped.length,
  seenAfter: Object.keys(next.seen).length,
  itemsBefore: before, itemsAfter: store.all().length,
  audit: 'sweep-queue-clean',
}, null, 2))
process.exit(0)
