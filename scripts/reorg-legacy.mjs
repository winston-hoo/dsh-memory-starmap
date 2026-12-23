// reorg-legacy.mjs（一次性）：把旧版 llm-scan 提炼出来、在新分层下全部沉底（储藏室）的存量记忆做一次人工/模型分拣。
//
// 三阶段，全部只动「层」不动正文：
//   1) --chunks=<dir> [--parts=4]   导出当前候选（活跃、未休眠、来源 llm-scan、deriveFloor=basement）分片给判官
//   2) --verdicts=<a.json,b.json>   预演（dry-run）：校验并统计各去向，不写库
//   3) 同一命令加 --apply            先 sqlite 在线备份，再落盘：knowledge 写入复核（reviewStatus=accepted）、
//                                   contextual 限期 7 天、archive 归档、basement 保持不动；写 manifest 与审计
//
// 去向（bucket）：
//   knowledge  : 用户长期偏好/要求/规则/身份，或跨会话仍成立的项目约定/架构事实 → 书房（默认召回可见）
//   contextual : 只在近期/当前项目情境下有用的临时状态 → 客厅（限 7 天）
//   archive    : 一次性任务流水/已完成交付记录/琐碎资料/明显过时 → 归档（DB 中仍保留原文）
//   basement   : 其余默认去向：可能有参考价值但不确证 → 继续留储藏室（只能 dive 检索）
import { backup } from 'node:sqlite'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { openStore } from '../src/store.js'
import { deriveFloor, CONTEXTUAL_TTL_DAYS, FLOOR_NAMES } from '../src/floor.js'
import { layoutGraph3d } from '../src/graph.js'

const DAY = 86400000
const BUCKETS = ['knowledge', 'contextual', 'basement', 'archive']
const args = process.argv.slice(2)
const apply = args.includes('--apply')
const arg = (name, dflt = '') => {
  const hit = args.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : dflt
}
// 默认作用于本机 DSH 桌面版 profile（与运行中的插件读到的是同一个库）；可用 --cwd= 覆盖
const cwd = arg('cwd', join(homedir(), '.dsh', 'profiles', 'desktop'))
const chunksArg = arg('chunks')
const verdictsArg = arg('verdicts')
const partsArg = Math.floor(Number(arg('parts', '4')))
const parts = Number.isFinite(partsArg) && partsArg >= 1 && partsArg <= 12 ? partsArg : 4
const allowMissing = args.includes('--allow-missing')
const force = args.includes('--force')
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const now = Date.now()

function fail(message) {
  console.error(JSON.stringify({ ok: false, error: message }, null, 2))
  process.exit(1)
}
function writeJson(target, value) {
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify(value, null, 2), 'utf8')
  return target
}

const store = openStore(cwd)
const all = store.all()
const candidates = all.filter((it) => !it.archivedAt && !it.dormantAt && it.source === 'llm-scan' && deriveFloor(it) === 'basement' && !it.invalidAt && !it.supersededBy)

// ---------- 阶段 1：导出分片 ----------
if (chunksArg) {
  if (!candidates.length) fail('没有候选条目')
  const dir = chunksArg
  mkdirSync(dir, { recursive: true })
  const sorted = [...candidates].sort((a, b) => String(a.cwd || '').localeCompare(String(b.cwd || '')) || Number(a.at || 0) - Number(b.at || 0))
  const size = Math.ceil(sorted.length / parts)
  const files = []
  for (let p = 0; p < parts; p++) {
    const slice = sorted.slice(p * size, (p + 1) * size)
    if (!slice.length) continue
    const file = join(dir, `chunk-${p + 1}.json`)
    writeJson(file, {
      part: p + 1, parts, date: '2026-12-23', count: slice.length,
      items: slice.map((it) => ({
        id: it.id, text: it.text,
        topics: Array.isArray(it.topics) ? it.topics : (Array.isArray(it.tags) ? it.tags : []),
        cwd: it.cwd || '', at: it.at || null, region: it.region || '', tier: it.tier, secrecy: it.secrecy,
      })),
    })
    files.push({ file, count: slice.length })
  }
  console.log(JSON.stringify({ ok: true, mode: 'chunks', store: store.dir, total: all.length, candidates: candidates.length, parts, files }, null, 2))
  process.exit(0)
}

// ---------- 阶段 2/3：校验裁决、预演或落盘 ----------
if (!verdictsArg) fail('用法：--chunks=<dir> [--parts=4] 或 --verdicts=<a.json,b.json> [--apply]')
const candIds = new Set(candidates.map((it) => it.id))
const verdicts = new Map()
for (const file of verdictsArg.split(',').map((s) => s.trim()).filter(Boolean)) {
  if (!existsSync(file)) fail('裁决文件不存在：' + file)
  let raw
  try { raw = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { fail(`裁决文件不是合法 JSON：${file}：${e.message}`) }
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.verdicts) ? raw.verdicts : null)
  if (!list) fail('裁决文件格式不对（需要数组或 {verdicts:[...]}）：' + file)
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') fail(`裁决条目缺少字符串 id（${file}）`)
    if (!BUCKETS.includes(entry.bucket)) fail(`裁决 ${entry.id} 的 bucket 非法：${entry.bucket}`)
    if (verdicts.has(entry.id)) fail('裁决存在重复 id：' + entry.id)
    if (!candIds.has(entry.id)) fail(`裁决包含非候选条目（可能已休眠/归档/已落层）：${entry.id}`)
    verdicts.set(entry.id, { bucket: entry.bucket, reason: String(entry.reason || '').trim().slice(0, 200) })
  }
}
const missing = candidates.filter((it) => !verdicts.has(it.id))
if (missing.length && !allowMissing) fail(`裁决不完整：候选 ${candidates.length} 条，缺少 ${missing.length} 条（如 ${missing.slice(0, 5).map((it) => it.id).join(', ')}）；补全或加 --allow-missing 将缺项视为保留在储藏室`)

const plan = candidates.map((it) => ({ id: it.id, bucket: verdicts.get(it.id)?.bucket || 'basement', reason: verdicts.get(it.id)?.reason || '裁决缺失，保守留在储藏室', text: String(it.text || '').slice(0, 80) }))
const count = (b) => plan.filter((p) => p.bucket === b).length
const counts = Object.fromEntries(BUCKETS.map((b) => [b, count(b)]))
const knowShare = Number((counts.knowledge / Math.max(1, candidates.length) * 100).toFixed(1))

const report = {
  at: now, store: store.dir, dryRun: !apply,
  candidates: candidates.length, nonCandidates: all.length - candidates.length,
  counts, knowledgeSharePct: knowShare,
  missing: missing.length,
  samples: Object.fromEntries(BUCKETS.map((b) => [b, plan.filter((p) => p.bucket === b).slice(0, 6)])),
}
const reportPath = writeJson(join(store.dir, `reorg-legacy-report-${stamp}.json`), { ...report, plan })

if (!apply) {
  console.log(JSON.stringify({ ok: true, mode: 'dry-run', ...report, report: reportPath, hint: '预演，没有任何改动。人工过目确认后在同一命令加 --apply 落盘。' }, null, 2))
  process.exit(0)
}

// ---------- 阶段 3：备份 → 落盘 ----------
// 保险丝：书房是默认召回层，一次晋升过多会把「可信层」灌水；超过 35% 需要显式 --force
if (counts.knowledge > 0 && knowShare > 35 && !force) fail(`knowledge 占比 ${knowShare}% 超过 35% 上限；请复核裁决或显式 --force`)

const backupPath = join(store.dir, `reorg-legacy-backup-${stamp}.sqlite`)
await backup(store.db, backupPath)
if (!existsSync(backupPath)) fail('备份未生成，中止')

const changes = { knowledge: [], contextual: [], archive: [], basement: [] }
const beforeText = new Map(all.map((it) => [it.id, String(it.text || '')]))
for (const p of plan) {
  const it = store.get(p.id)
  if (!it) fail('条目消失：' + p.id)
  if (p.bucket === 'basement') { changes.basement.push(p.id); continue }
  if (p.bucket === 'knowledge') {
    it.reviewStatus = 'accepted'
    it.reviewedAt = now
    it.reviewedBy = 'reorg-legacy-2026-12'
    it.reorgReason = p.reason
    store.save(it)
    changes.knowledge.push(p.id)
  } else if (p.bucket === 'contextual') {
    it.floor = 'contextual'
    it.floorSetBy = 'proposed'
    it.stamp = { ...(it.stamp && typeof it.stamp === 'object' ? it.stamp : {}), expiresAt: now + CONTEXTUAL_TTL_DAYS * DAY }
    it.reorgReason = p.reason
    store.save(it)
    changes.contextual.push(p.id)
  } else if (p.bucket === 'archive') {
    it.archivedAt = now
    it.archivedBy = 'reorg-legacy-2026-12'
    it.archiveReason = p.reason
    it.state = 'archived'
    store.save(it)
    changes.archive.push(p.id)
  }
}

const retainedActive = store.all().filter((it) => !it.archivedAt)
const layout = layoutGraph3d(retainedActive, { now })
store.setLayout(layout)

const afterAll = store.all()
const textIntact = afterAll.length === all.length && afterAll.every((it) => beforeText.get(it.id) === String(it.text || ''))
const floorNow = {}
for (const it of afterAll.filter((x) => !x.archivedAt && !x.dormantAt)) {
  const f = FLOOR_NAMES[deriveFloor(it)] || deriveFloor(it)
  floorNow[f] = (floorNow[f] || 0) + 1
}
const manifestPath = writeJson(join(store.dir, `reorg-legacy-manifest-${stamp}.json`), {
  at: now, store: store.dir, backup: backupPath,
  counts, knowledgeSharePct: knowShare,
  changes, plan,
})
store.audit('reorg-legacy', {
  backup: backupPath, manifest: manifestPath,
  candidates: candidates.length, counts, knowledgeSharePct: knowShare,
  totalBefore: all.length, totalAfter: afterAll.length,
})
if (!textIntact) fail(`完整性校验失败：条数或正文发生变化，请用备份复核 ${backupPath}`)
console.log(JSON.stringify({
  ok: true, mode: 'apply', candidates: candidates.length, counts, knowledgeSharePct: knowShare,
  totalBefore: all.length, totalAfter: afterAll.length, textIntact, floorNow,
  backup: backupPath, manifest: manifestPath, report: reportPath, audit: 'reorg-legacy',
}, null, 2))
