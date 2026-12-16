// P0：给旧库做一致性备份，并把旧版无闸门自动捕获的历史条目移出星图。
// 原库封存在备份里；库内按「只整理不删除」保留脱敏隔离区，可人工审阅的条目投递收件箱。
// 用法：node scripts/p0-clean.mjs            （只读预演）
//       node scripts/p0-clean.mjs --apply    （备份后执行）
import { backup } from 'node:sqlite'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { openStore, workspaceSlug } from '../src/store.js'
import { redact, sensitiveKinds } from '../src/redact.js'

const APPLY = process.argv.includes('--apply')
const PROFILE = 'C:/Users/wen13/.dsh/profiles/desktop'
const ROOT = join(homedir(), '.dsh', 'plugins-data', 'memory-starmap')
const DIR = join(ROOT, workspaceSlug(PROFILE))
const DB = join(DIR, 'memory.sqlite')
const STAMP = new Date().toISOString().replace(/[:.]/g, '-')
const BACKUP = join(DIR, `p0-backup-${STAMP}.sqlite`)

if (!existsSync(DB)) throw new Error('未找到真实记忆库：' + DB)
const store = openStore(PROFILE)
const rows = store.all()
const bySource = {}
for (const it of rows) bySource[it.source || 'unknown'] = (bySource[it.source || 'unknown'] || 0) + 1
const reviewable = rows.filter((it) => ['session', 'tool'].includes(it.source))
const redactedCount = rows.filter((it) => redact(it.text) !== it.text).length
console.log(JSON.stringify({ apply: APPLY, db: DB, total: rows.length, bySource, toInbox: reviewable.length, redactedCount }, null, 2))
if (!APPLY) process.exit(0)

mkdirSync(dirname(BACKUP), { recursive: true })
await backup(store.db, BACKUP)
if (!existsSync(BACKUP)) throw new Error('备份未生成，中止清理')
// 备份另附一份条目级 JSON，方便不启 SQLite 也能恢复/审计。
writeFileSync(BACKUP.replace(/\.sqlite$/, '.items.json'), JSON.stringify(rows), 'utf8')

const now = Date.now()
const existingInbox = Array.isArray(store.getJson('inbox', [])) ? store.getJson('inbox', []) : []
const existingHash = new Set(existingInbox.map((c) => c.hash))
const inbox = [...existingInbox]
for (const it of reviewable) {
  const hash = it.stamp?.hash || it.hash || it.id
  if (existingHash.has(hash)) continue
  const safe = { ...it, text: redact(it.text), quote: redact(it.quote || it.text) }
  if (Array.isArray(it.evidence)) safe.evidence = it.evidence.map((e) => ({ ...e, excerpt: redact(e.excerpt || '') }))
  safe.confidence = 0.4
  safe.reviewNote = 'P0 隔离：旧版无闸门自动捕获，需人工确认后才进入星图'
  inbox.push({
    id: 'cand_p0_' + it.id, at: now, status: 'pending', hash: hash + ':p0', confidence: 0.4,
    reasons: ['旧版自动捕获未核实', '来源=' + (it.source || 'unknown')], item: safe,
    sessionId: it.sessionId || '', turnSeq: it.turnSeq ?? null,
  })
}
store.setJson('inbox', inbox)
const quarantine = rows.map((it) => ({
  id: it.id, at: it.at, source: it.source || '', region: it.region || '',
  tier: it.tier, sensitive: sensitiveKinds(it.text), text: redact(it.text),
  reason: it.source === 'assistant' ? 'assistant 独白/任务过程，不是用户长期事实' : '旧版无置信闸门自动捕获，待人工确认',
}))
store.setJson('quarantine:p0', { at: now, backup: BACKUP, count: quarantine.length, items: quarantine })
store.replaceAll([])
store.setJson('layout', null)
store.audit('p0-cleanup', { backup: BACKUP, removedFromActive: rows.length, movedToInbox: reviewable.length, redacted: redactedCount, bySource })
console.log(JSON.stringify({ ok: true, backup: BACKUP, active: store.all().length, inboxPending: inbox.filter((c) => c.status === 'pending').length, audit: 'p0-cleanup' }, null, 2))
process.exit(0)
