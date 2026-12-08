// 存量清洗（P8）：把「自动抽取的助手流水」里没人用过的条目转休眠。
//
// 背景：439 条存量里 406 条是 source=assistant，都是助手回复里挑出来的「结论型」句子，
// 结果 knowledge 占 89.5%、重要占 49.9%，分布走形。规则收紧（见 classify.js 的 STRONG_TIER_RE）
// 只解决「以后」，存量需要按「有没有被用过」来分流。
//
// 判据（全部满足才休眠）：
//   1. source === 'assistant'
//   2. 召回计数为 0：hits / lastHit / hitDays 都没落地
//   3. 没被用户手动改过（stamp.by !== 'user'）、没有正在被谁引用（supersededBy 为空）
// 保底：手动写的（source=manual/user）、user 源、被召回过的，一条都不动。
//
// 用法：
//   node scripts/prune-assistant.mjs                 # 报告（默认桌面库）
//   node scripts/prune-assistant.mjs --apply         # 落盘（先备份 + 写审计）
//   node scripts/prune-assistant.mjs --cwd=D:/path --apply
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

const used = (it) => Number(it.hits || 0) > 0 || Number(it.lastHit || 0) > 0 || Number(it.hitDays || 0) > 0
const protectedWhy = []
const targets = []

for (const it of all) {
  if (it.dormantAt || it.archivedAt) continue // 已经是非活跃态，不重复处理
  if (it.source !== 'assistant') { protectedWhy.push('非助手源'); continue }
  if (used(it)) { protectedWhy.push('被召回'); continue }
  if (it.stamp?.by === 'user') { protectedWhy.push('手动改过'); continue }
  if (it.pinned || it.supersededBy) { protectedWhy.push('被钉/被引用'); continue }
  targets.push(it)
}

const byRegion = {}
for (const it of targets) byRegion[it.region] = (byRegion[it.region] || 0) + 1

console.log(`工作区：${cwd}`)
console.log(`库：${store.dir}`)
console.log(`${apply ? '' : '[试运行] '}共 ${all.length} 条，命中「助手流水且从未被召回」${targets.length} 条`)
console.log(`  按分区：${Object.entries(byRegion).map(([k, v]) => k + ' ' + v).join('  ') || '（无）'}`)
const whyTally = {}
for (const w of protectedWhy) whyTally[w] = (whyTally[w] || 0) + 1
console.log(`  保留未动：${Object.entries(whyTally).map(([k, v]) => k + ' ' + v).join('  ')}`)

if (targets.length) {
  console.log('\n样本（前 8 条）：')
  for (const it of targets.slice(0, 8)) {
    console.log(`  〔${it.context || '无锚点'}〕${String(it.text || '').slice(0, 60)}`)
  }
}

if (!apply) {
  console.log('\n这是报告。确认无误后加 --apply 落盘。休眠可回滚：面板「休眠」筛选里点唤醒即可。')
} else if (!targets.length) {
  console.log('\n没有需要休眠的条目。')
} else {
  const backup = path.join(store.dir, `prune-backup-${Date.now()}.json`)
  writeFileSync(backup, JSON.stringify(targets, null, 2), 'utf8')
  console.log(`\n备份：${backup}`)
  const now = Date.now()
  let slept = 0
  for (const it of targets) {
    store.save({ ...it, dormantAt: now, dormantBy: 'prune-assistant' })
    slept += 1
  }
  store.audit('prune-assistant', { slept, skipped: all.length - slept, byRegion })
  const after = store.stats()
  console.log(`已把 ${slept} 条转休眠。当前：在用 ${after.live} / 休眠 ${after.dormant} / 总数 ${after.total}`)
}