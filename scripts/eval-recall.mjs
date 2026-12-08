import { DatabaseSync } from 'node:sqlite'

import { homedir } from 'node:os'
import { join } from 'node:path'

// 用法：node scripts/eval-recall.mjs [query...]
// 只读评估：对某个工作区的库跑召回打分 + 抽样，不改动任何数据。
const argCwd = process.argv.find((a) => a.startsWith('--cwd='))?.slice(6)
const { workspaceSlug } = await import('../src/store.js')
const DB = join(homedir(), '.dsh', 'plugins-data', 'memory-starmap', workspaceSlug(argCwd || defaultWorkspace()), 'memory.sqlite')
const db = new DatabaseSync(DB, { readOnly: true })
const rows = db.prepare('SELECT json FROM items').all().map((r) => JSON.parse(r.json))
db.close()

import { recall } from '../src/tools.js'
// 默认作用域：当前工作区。脚本不写死任何人的本机路径。
import { homedir } from 'node:os'
import { join } from 'node:path'
function defaultWorkspace() {
  return process.cwd() || join(homedir(), '.dsh', 'profiles', 'desktop')
}



const fakeStore = { all: () => rows }

const queries = process.argv.slice(2).filter((a) => !a.startsWith('--cwd='))
if (queries.length) {
  for (const q of queries) {
    console.log(`\n=== 查「${q}」===`)
    const { rows: hits, loose } = recall(fakeStore, { query: q, limit: 5 })
    if (!hits.length) { console.log('  （没有命中）'); continue }
    if (loose) console.log('  ← 宽松兜底，无强匹配')
    for (const h of hits) {
      console.log(`  ${h.score.toFixed(3)} kw=${h.kw.toFixed(2)} [${h.it.context || "无锚点"}] ${h.it.text.slice(0, 60)}`)
    }
  }
} else {
  const sample = rows.slice().sort(() => Math.random() - 0.5).slice(0, 15)
  console.log('=== 随机 15 条 ===')
  for (const it of sample) {
    console.log(`[${it.source}/t${it.tier}] 〔${it.context || "无锚点"}〕 ${it.text.slice(0, 70)}`)
  }
}
