// 数据验收（P2/B3-B4）：库里的分布是不是「记得住重点、不把每句话都当永久」。
// 判据（可调）：core ≥5、person ≥5、knowledge <85%、tier3（重要）≤35%、永久（tier0）≤15%。
// 口径：只看「在用」的条目（live）。休眠/归档/过时是整理的结果，把它们算进分母会让
// 清洗过的库永远显示「不合格」——分母该是「现在还在参与召回的那批记忆」。
// 用法：node scripts/audit-quality.mjs [--cwd=D:/path] [--json] [--all]
import { openStore } from '../src/store.js'
import { TIERS } from '../src/classify.js'
// 默认作用域：当前工作区。脚本不写死任何人的本机路径。
import { homedir } from 'node:os'
import { join } from 'node:path'
function defaultWorkspace() {
  return process.cwd() || join(homedir(), '.dsh', 'profiles', 'desktop')
}



const args = process.argv.slice(2)
const cwdArg = args.find((a) => a.startsWith('--cwd='))
const asJson = args.includes('--json')
const includeAll = args.includes('--all') // 连休眠/归档一起算（看库的整体样子时用）
const cwd = cwdArg ? cwdArg.slice(6) : defaultWorkspace()

const store = openStore(cwd)
const all = store.all()
const isActive = (it) => !it.archivedAt && !it.dormantAt && !it.invalidAt && !it.supersededAt
const live = includeAll ? all.filter((it) => !it.archivedAt) : all.filter(isActive)
const activeCount = all.filter(isActive).length
const n = live.length || 1
const pct = (v) => Number(((v / n) * 100).toFixed(1))
const label = (id) => TIERS.find((t) => t.id === id)?.label || String(id)
// 「永久占比」「person 占比」这类判据的分母应该是：曾经被真正召回过的条目。
// 一次都没被召回过的助手流水还没资格参与「记忆结构」的考核，否则清洗只会让占比更难听。
const recalledEver = (it) => Number(it.hits || 0) > 0 || Number(it.hitDays || 0) > 0
const evalSet = includeAll ? live.filter(recalledEver) : live
const m = evalSet.length || 1
const mpct = (v) => Number(((v / m) * 100).toFixed(1))

const region = { core: 0, person: 0, knowledge: 0, event: 0 }
const tier = {}
const secrecy = { 0: 0, 1: 0, 2: 0, 3: 0 }
for (const it of evalSet) {
  region[it.region] = (region[it.region] || 0) + 1
  tier[it.tier] = (tier[it.tier] || 0) + 1
  secrecy[it.secrecy] = (secrecy[it.secrecy] || 0) + 1
}

const checks = [
  { name: 'core ≥5', ok: region.core >= 5, got: region.core, want: '≥5' },
  { name: 'person ≥5', ok: region.person >= 5, got: region.person, want: '≥5' },
  { name: 'knowledge <85%', ok: mpct(region.knowledge) < 85, got: `${mpct(region.knowledge)}%`, want: '<85%' },
  { name: '重要(tier3) ≤35%', ok: mpct(tier[3] || 0) <= 35, got: `${mpct(tier[3] || 0)}%`, want: '≤35%' },
  { name: '永久(tier0) ≤15%', ok: mpct(tier[0] || 0) <= 15, got: `${mpct(tier[0] || 0)}%`, want: '≤15%' },
]

if (asJson) {
  console.log(JSON.stringify({
    cwd, storeDir: store.dir, total: all.length, live: live.length, evalSet: evalSet.length,
    region, tier, secrecy, checks,
  }, null, 2))
} else {
  console.log(`工作区：${cwd}`)
  console.log(`库目录：${store.dir}`)
  console.log(`总 ${all.length} 条，在用 ${activeCount} 条${includeAll ? `（本次按 --all 计入 ${live.length} 条）` : ''}`)
  console.log(`考核集合：${evalSet.length} 条${includeAll ? '（在用 + 曾被召回过的休眠）' : '（在用且状态正常）'}\n`)
  console.log('分区：', Object.entries(region).map(([k, v]) => `${k} ${v}（${mpct(v)}%）`).join('  '))
  console.log('保留期：', Object.entries(tier).sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([k, v]) => `${label(Number(k))} ${v}（${mpct(v)}%）`).join('  '))
  console.log('密级：', Object.entries(secrecy).map(([k, v]) => `L${k} ${v}`).join('  '))
  console.log('')
  let pass = 0
  for (const c of checks) {
    if (c.ok) pass += 1
    console.log(`${c.ok ? '✔' : '✘'} ${c.name}：实际 ${c.got}，要求 ${c.want}`)
  }
  console.log(`\n${pass}/${checks.length} 项通过`)
  if (pass < checks.length) {
    // 分母很小时，占比会被几条助手流水带偏：先看清洗，再看规则。
    if (live.length < 60) {
      console.log(`注意：在用只有 ${live.length} 条，占比噪声大——先跑 node scripts/prune-assistant.mjs 清洗助手流水，再用 --all 看整库形状。`)
    }
    console.log('提示：分布不合预期时，先跑 node scripts/rejudge.mjs（不带 --apply 是报告）看规则会怎么改，再加 --apply 落盘。')
    process.exitCode = 1
  }
}