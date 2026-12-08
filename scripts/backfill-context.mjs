// 一次性回填：给已有记忆补上「项目 · 会话标题」。
// 用法：node scripts/backfill-context.mjs [工作区路径]
import { listLogs, readLog } from '../src/session-files.js'
import { titleOf, contextOf } from '../src/extract.js'
import { openStore } from '../src/store.js'
// 默认作用域：当前工作区。脚本不写死任何人的本机路径。
import { homedir } from 'node:os'
import { join } from 'node:path'
function defaultWorkspace() {
  return process.cwd() || join(homedir(), '.dsh', 'profiles', 'desktop')
}



const cwd = process.argv[2] || defaultWorkspace()
const force = process.argv.includes('--force')

const titles = new Map()
let scanned = 0
for (const log of listLogs()) {
  try {
    const parsed = readLog(log.path)
    const id = String(parsed?.header?.id || '')
    if (!id) continue
    const title = titleOf(parsed.events)
    if (title) titles.set(id, title)
    scanned += 1
  } catch { /* 坏文件跳过 */ }
}
console.log(`扫了 ${scanned} 个会话，拿到 ${titles.size} 个标题`)

const store = openStore(cwd)
const all = store.all()
let filled = 0
let already = 0
let noTitle = 0
for (const it of all) {
  if (it.context && !force) { already += 1; continue }
  const title = titles.get(it.sessionId) || ''
  const ctx = contextOf(it.cwd || '', title)
  if (!ctx) { noTitle += 1; continue }
  if (it.context === ctx) { already += 1; continue }
  store.save({ ...it, context: ctx })
  filled += 1
}

console.log(`共 ${all.length} 条：补上 ${filled}，本来就有 ${already}，无标题可用 ${noTitle}`)
const sample = store.all().filter((x) => x.context).slice(0, 8)
console.log('\n样本：')
for (const it of sample) console.log(`  〔${it.context}〕${it.text.slice(0, 50)}`)
