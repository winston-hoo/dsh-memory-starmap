// 存量修复：lastHit 语义纠偏（一次性，可重复执行是幂等的）。
//
// 背景：makeItem 曾经把 lastHit 初始化成入库时间 at，于是「从没被召回」和「刚入库」在
// 数据上完全一样。真正被召回的判据只有 hits/hitDays（tools.js 的 recall 分支会 +1），
// 或者 lastHit 明显晚于 at（召回发生在入库之后）。
//
// 这里只改一个字段：从没被召回过的条目，lastHit 归 0（表示从未召回）。
// 不动 tier/region/正文/stamp，不影响亮度——brightness() 在 lastHit 为 0 时回落到 at。
//
// 用法：
//   node scripts/fix-lasthit.mjs                # 报告
//   node scripts/fix-lasthit.mjs --apply        # 落盘（先备份）
//   node scripts/fix-lasthit.mjs --cwd=D:/path --apply
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { openStore } from '../src/store.js'
// 默认作用域：当前工作区。脚本不写死任何人的本机路径。
import { homedir } from 'node:os'
import { join } from 'node:path'
function defaultWorkspace() {
  return process.cwd() || join(homedir(), '.dsh', 'profiles', 'desktop')
}



const args = process.argv.slice(2)
const apply = args.includes('--apply')
const cwdArg = args.find((a) => a.startsWith('--cwd='))
const posArg = args.find((a) => !a.startsWith('--') && !a.startsWith('-'))
const cwd = cwdArg ? cwdArg.slice(6) : posArg || defaultWorkspace()

const store = openStore(cwd)
const all = store.all()

// 一秒的容差：makeItem 里 at 和 lastHit 是同一个 now
const GRACE = 1000
const recalled = (it) =>
  Number(it.hits || 0) > 0 ||
  Number(it.hitDays || 0) > 0 ||
  (Number(it.lastHit || 0) > 0 && Number(it.lastHit) - Number(it.at || 0) > GRACE)

const targets = []
for (const it of all) {
  const lastHit = Number(it.lastHit || 0)
  if (!lastHit) continue // 已经是 0，不用改
  if (recalled(it)) continue
  targets.push(it)
}

console.log(`工作区：${cwd}`)
console.log(`库：${store.dir}`)
console.log(`${apply ? '' : '[试运行] '}共 ${all.length} 条，lastHit 被入库时间污染 ${targets.length} 条`)
console.log(`  真被召回过、保持不动：${all.filter((it) => Number(it.lastHit || 0) > 0 && recalled(it)).length} 条`)

if (!apply) {
  console.log('\n这是报告。确认无误后加 --apply 落盘。')
} else if (!targets.length) {
  console.log('\n没有需要修的条目。')
} else {
  const backup = path.join(store.dir, `lasthit-backup-${Date.now()}.json`)
  writeFileSync(backup, JSON.stringify(targets, null, 2), 'utf8')
  console.log(`\n备份：${backup}`)
  for (const it of targets) store.save({ ...it, lastHit: 0 })
  store.audit('fix-lasthit', { fixed: targets.length, total: all.length })
  console.log(`已修正 ${targets.length} 条。`)
}