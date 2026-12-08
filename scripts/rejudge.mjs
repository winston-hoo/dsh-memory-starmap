// 存量库重新判级（P2/B5）：用当前的规则重算分区 / 保留期 / 重要度，并出改动报告。
// 默认只出报告（dry-run），加 --apply 才落盘；--apply 前会写一份 JSON 备份。
// 不动的：用户手动改过的（stamp.by === 'user'）、已归档的、正文为空的。
// 用法：
//   node scripts/rejudge.mjs [工作区路径]            # 报告
//   node scripts/rejudge.mjs [工作区路径] --apply    # 落盘（先备份）
//   node scripts/rejudge.mjs --cwd=D:/path --apply
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { openStore } from '../src/store.js'
import { classify, TIER_DAYS, TIERS } from '../src/classify.js'
// 默认作用域：当前工作区。脚本不写死任何人的本机路径。
import { homedir } from 'node:os'
import { join } from 'node:path'
function defaultWorkspace() {
  return process.cwd() || join(homedir(), '.dsh', 'profiles', 'desktop')
}



const args = process.argv.slice(2)
const apply = args.includes('--apply')
const cwdArg = args.find((a) => a.startsWith('--cwd='))
const posArg = args.find((a) => !a.startsWith('--'))
const cwd = cwdArg ? cwdArg.slice(6) : posArg || defaultWorkspace()
const DAY = 86400000
const tierLabel = (id) => TIERS.find((t) => t.id === id)?.label || String(id)

const store = openStore(cwd)
const all = store.all()
const moved = []
const skipped = { archived: 0, pinned: 0, empty: 0 }

for (const it of all) {
  if (it.archivedAt) { skipped.archived += 1; continue }
  if (it.stamp?.by === 'user') { skipped.pinned += 1; continue }
  const text = String(it.text || '').trim()
  if (text.length < 6) { skipped.empty += 1; continue }

  const g = classify(text, {
    sessionSecrecy: it.secrecy ?? 1,
    cwd: it.cwd || '',
    hits: it.hits || 0,
    hitDays: it.hitDays || 0,
    revisions: (it.revisions || []).length,
  })
  const nextTier = g.tier
  const nextRegion = it.region === 'core' && it.stamp?.by === 'user' ? it.region : g.region
  const nextImportance = g.importance
  const changedTier = Number(it.tier) !== Number(nextTier)
  const changedRegion = nextRegion !== it.region
  const changedImp = Math.abs(Number(it.importance ?? 0) - Number(nextImportance)) > 0.01
  if (!changedTier && !changedRegion && !changedImp) continue

  // 保留期的起点用原始入库时间，不是「现在」——否则下调会顺手续命
  const base = it.at || Date.now()
  const days = TIER_DAYS[nextTier] ?? null
  moved.push({
    before: { tier: it.tier, region: it.region, importance: it.importance },
    after: { tier: nextTier, region: nextRegion, importance: nextImportance },
    id: it.id,
    text: text.slice(0, 60),
    context: it.context || '',
    next: days === null ? null : base + days * DAY,
  })
}

const tally = {}
for (const m of moved) {
  const key = `${m.before.region}/${tierLabel(m.before.tier)} → ${m.after.region}/${tierLabel(m.after.tier)}`
  tally[key] = (tally[key] || 0) + 1
}

console.log(`工作区：${cwd}`)
console.log(`${apply ? '' : '[试运行] '}共 ${all.length} 条，需重判 ${moved.length} 条（跳过：归档 ${skipped.archived} / 手动钉 ${skipped.pinned} / 过短 ${skipped.empty}）`)
const rows = Object.entries(tally).sort((a, b) => b[1] - a[1])
for (const [k, v] of rows) console.log(`  ${k}  ×${v}`)
if (moved.length) {
  console.log('\n样本（前 8 条）：')
  for (const m of moved.slice(0, 8)) console.log(`  〔${m.context || '无锚点'}〕${m.text}`)
}

if (!apply) {
  console.log('\n这是报告。确认无误后加 --apply 落盘。')
} else {
  // 备份落在 store 自己的目录里（它才知道真正的位置，不是用户给的那个路径）
  const backup = path.join(store.dir, `rejudge-backup-${Date.now()}.json`)
  writeFileSync(backup, JSON.stringify(all, null, 2), 'utf8')
  console.log(`\n备份：${backup}`)
  for (const m of moved) {
    const it = store.get(m.id)
    if (!it) continue
    const next = { ...it, tier: m.after.tier, region: m.after.region, importance: m.after.importance }
    next.stamp = {
      ...(it.stamp || {}),
      v: 1,
      at: Date.now(),
      tier: m.after.tier,
      secrecy: next.secrecy,
      expiresAt: m.next,
      by: 'rule',
    }
    store.save(next)
  }
  store.audit('rejudge', { moved: moved.length, skipped, apply: true })
  const after = store.stats()
  console.log(`已重判 ${moved.length} 条。当前：永久 ${after.permanent} / 总数 ${all.length}`)
}