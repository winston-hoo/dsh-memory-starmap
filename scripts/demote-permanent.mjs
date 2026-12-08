// 一次性下调：把「有标签就永久」时期自动给的永久档降到「重要」（90 天）。
// 保留：核心分区、用户手动钉过的（stamp.by === 'user'）、正文含显式永久信号的。
// 用法：node scripts/demote-permanent.mjs [工作区路径] [--dry]
import { openStore } from '../src/store.js'
import { TIER_DAYS } from '../src/classify.js'
// 默认作用域：当前工作区。脚本不写死任何人的本机路径。
import { homedir } from 'node:os'
import { join } from 'node:path'
function defaultWorkspace() {
  return process.cwd() || join(homedir(), '.dsh', 'profiles', 'desktop')
}



const cwd = process.argv[2] || defaultWorkspace()
const dry = process.argv.includes('--dry')
const DAY = 86400000

const PERMANENT_WORD = /(永远|永久|一直记着|别忘|不能忘|原则|底线)/
const TARGET_TIER = 3

const store = openStore(cwd)
const all = store.all()
const kept = { core: 0, pinned: 0, explicit: 0 }
const demoted = []

for (const it of all) {
  if (Number(it.tier) !== 0) continue
  if (it.region === 'core') { kept.core += 1; continue }
  if (it.stamp?.by === 'user') { kept.pinned += 1; continue }
  if (PERMANENT_WORD.test(it.text || '')) { kept.explicit += 1; continue }

  const next = { ...it, tier: TARGET_TIER }
  next.stamp = {
    ...(it.stamp || {}),
    v: 1,
    at: Date.now(),
    tier: TARGET_TIER,
    secrecy: next.secrecy,
    expiresAt: (it.at || Date.now()) + TIER_DAYS[TARGET_TIER] * DAY,
    by: 'rule',
  }
  if (!dry) store.save(next)
  demoted.push(it)
}

console.log(`${dry ? '[试运行] ' : ''}共 ${all.length} 条：下调 ${demoted.length}，保留核心 ${kept.core} / 手动钉 ${kept.pinned} / 显式永久 ${kept.explicit}`)
if (demoted.length) {
  console.log('\n样本：')
  for (const it of demoted.slice(0, 6)) console.log(`  〔${it.context || '无锚点'}〕${it.text.slice(0, 50)}`)
}
if (!dry) {
  const after = store.stats()
  console.log(`\n永久档：${all.filter((x) => Number(x.tier) === 0).length} → ${after.permanent}`)
  store.audit('demote-permanent', { count: demoted.length, kept })
}
