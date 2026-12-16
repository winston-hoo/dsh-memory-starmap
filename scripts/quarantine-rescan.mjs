// 修复一次“手动补扫绕过闸门”造成的历史提取物回灌：
// 先做一致性备份，再把当前活动条目转入脱敏隔离区，不重复投递收件箱。
// 用法：node scripts/quarantine-rescan.mjs           （只读预演）
//       node scripts/quarantine-rescan.mjs --apply   （备份后执行）
import { backup } from 'node:sqlite'
import { existsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { openStore, workspaceSlug } from '../src/store.js'
import { redact, sensitiveKinds } from '../src/redact.js'

const APPLY = process.argv.includes('--apply')
const PROFILE = 'C:/Users/wen13/.dsh/profiles/desktop'
const DIR = join(homedir(), '.dsh', 'plugins-data', 'memory-starmap', workspaceSlug(PROFILE))
const DB = join(DIR, 'memory.sqlite')
const STAMP = new Date().toISOString().replace(/[:.]/g, '-')
const BACKUP = join(DIR, `rescan-backup-${STAMP}.sqlite`)
if (!existsSync(DB)) throw new Error('未找到真实记忆库：' + DB)

const store = openStore(PROFILE)
const rows = store.all()
const sources = {}
for (const it of rows) sources[it.source || 'unknown'] = (sources[it.source || 'unknown'] || 0) + 1
const sensitive = rows.filter((it) => redact(it.text) !== it.text).length
console.log(JSON.stringify({ apply: APPLY, db: DB, active: rows.length, sources, sensitive, pendingBefore: (store.getJson('inbox', []) || []).filter((c) => c.status === 'pending').length }, null, 2))
if (!APPLY) process.exit(0)
if (!rows.length) { console.log('活动库为空，无需处理'); process.exit(0) }

await backup(store.db, BACKUP)
if (!existsSync(BACKUP)) throw new Error('备份未生成，中止隔离')
writeFileSync(BACKUP.replace(/\.sqlite$/, '.items.json'), JSON.stringify(rows), 'utf8')

const now = Date.now()
const quarantine = rows.map((it) => ({
  id: it.id,
  at: it.at,
  source: it.source || '',
  region: it.region || '',
  tier: it.tier,
  sensitive: sensitiveKinds(it.text),
  text: redact(it.text),
  reason: '历史补扫绕过闸门回灌；已修复扫描通道并移出星图',
}))
store.setJson('quarantine:rescan', { at: now, backup: BACKUP, count: quarantine.length, items: quarantine })
const previous = store.getJson('quarantine:rescan:history', [])
store.setJson('quarantine:rescan:history', [...(Array.isArray(previous) ? previous : []), { at: now, backup: BACKUP, count: quarantine.length, items: quarantine }])
store.replaceAll([])
store.setJson('layout', null)
const pending = (store.getJson('inbox', []) || []).filter((c) => c.status === 'pending').length
store.audit('quarantine-rescan', { backup: BACKUP, removedFromActive: rows.length, redacted: sensitive, pendingUnchanged: pending })
console.log(JSON.stringify({ ok: true, backup: BACKUP, active: store.all().length, pending, audit: 'quarantine-rescan' }, null, 2))
process.exit(0)
