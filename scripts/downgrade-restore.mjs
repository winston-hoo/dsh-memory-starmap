// 存量修复（一次性，幂等）：把「被规则误判成永久」的条目按新规则降级。
//
// 背景：44 条 knowledge 分区里躺着 tier=0（永久），它们变成永久的原因只有两条——
//   ① TIER_BY_WORD 里 /(永远|永久|一直记着|别忘|不能忘|原则|底线)/ 把正文里的「永久」二字
//      当成了「用户要求永久记住」（如「永久车牌」「被永久封禁」）；
//   ② 因果连词通道（已收紧）。
// 判据很硬：同一句话在今天的规则下重判一次，得出什么就是什么。
//   - 重判得 0 → 保持（真的是规矩）
//   - 重判得非 0 → 降级到重判值，并在 revisions 里留痕（可溯源、可回滚）
// 用户手动钉死的（stamp.by === 'user'）一条都不动。
//
// 用法：
//   node scripts/downgrade-restore.mjs                # 报告
//   node scripts/downgrade-restore.mjs --apply        # 落盘（先备份）
//   node scripts/downgrade-restore.mjs --cwd=D:/path --apply
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { openStore } from '../src/store.js'
import { classify, TIER_DAYS } from '../src/classify.js'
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
const DAY = 86400000

const store = openStore(cwd)
const all = store.all()
const targets = []
const kept = []

for (const it of all) {
  if (it.archivedAt || it.dormantAt) continue
  if (Number(it.tier) !== 0) continue
  if (it.stamp?.by === 'user') { kept.push({ ...it, why: '用户钉死' }); continue }

  const g = classify(it.text, {
    sessionSecrecy: it.secrecy ?? 1,
    cwd: it.cwd || '',
    hits: it.hits || 0,
    hitDays: it.hitDays || 0,
    revisions: (it.revisions || []).length,
  })
  if (g.tier === 0) { kept.push({ ...it, why: '重判仍为永久' }); continue }
  targets.push({ it, next: g })
}

console.log(`工作区：${cwd}`)
console.log(`${apply ? '' : '[试运行] '}在用永久 ${targets.length + kept.length} 条：保持 ${kept.length} 条，降级 ${targets.length} 条`)
for (const t of targets) {
  console.log(`  ${t.it.region}/永久 → ${t.next.region}/${t.next.tier}  〔${t.it.context || '无锚点'}〕${String(t.it.text).slice(0, 52)}`)
}

if (!apply) {
  console.log('\n这是报告。确认无误后加 --apply 落盘。')
} else if (!targets.length) {
  console.log('\n没有需要降级的条目。')
} else {
  const backup = path.join(store.dir, `downgrade-backup-${Date.now()}.json`)
  writeFileSync(backup, JSON.stringify(targets.map((t) => t.it), null, 2), 'utf8')
  console.log(`\n备份：${backup}`)
  const now = Date.now()
  for (const { it, next } of targets) {
    const base = it.at || now
    const days = TIER_DAYS[next.tier] ?? null
    const patched = {
      ...it,
      tier: next.tier,
      revisions: [...(it.revisions || []), { field: 'tier', from: it.tier, to: next.tier, at: now, by: 'rule', why: '永久判定收紧' }].slice(-10),
    }
    patched.stamp = {
      ...(it.stamp || {}),
      v: 1,
      at: now,
      tier: next.tier,
      secrecy: patched.secrecy,
      expiresAt: days === null ? null : base + days * DAY,
      by: 'rule',
    }
    store.save(patched)
  }
  store.audit('downgrade-restore', { downgraded: targets.length, kept: kept.length })
  const after = store.stats()
  console.log(`已降级 ${targets.length} 条。当前：在用永久 ${after.permanent} / 在用 ${after.live}`)
}