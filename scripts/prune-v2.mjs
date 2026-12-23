// prune-v2（P1）：给存量底层条目做「模型裁决 + 人工过目」的保守整理。
// 流程：--dump 导出候选 → 模型（或人）逐条给出 keep/reason → --verdicts 预演报告
//       → 人工过目 → 加 --apply 备份后执行「只归档不删除」。
// 绝不删除任何正文行；手动写/已确认的书房、殿堂条目不在候选里，不受影响。
// 用法：
//   node scripts/prune-v2.mjs --dump [--cwd=<工作区>] [--out=<items.json>]
//   node scripts/prune-v2.mjs --verdicts=<verdicts.json> [--cwd=<工作区>] [--max-keep=80] [--allow-missing]
//   node scripts/prune-v2.mjs --verdicts=<verdicts.json> --apply ...
import { backup } from 'node:sqlite'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { openStore } from '../src/store.js'
import { deriveFloor } from '../src/floor.js'
import { layoutGraph3d } from '../src/graph.js'

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const dump = args.includes('--dump')
const allowMissing = args.includes('--allow-missing')
const cwdArg = args.find((a) => a.startsWith('--cwd='))
const posArg = args.find((a) => !a.startsWith('--'))
const cwd = cwdArg ? cwdArg.slice(6) : posArg || process.cwd()
const outArg = (args.find((a) => a.startsWith('--out=')) || '').slice(6)
const verdictsArg = (args.find((a) => a.startsWith('--verdicts=')) || '').slice(11)
const maxKeepArg = Number((args.find((a) => a.startsWith('--max-keep=')) || '--max-keep=80').split('=')[1])
const maxKeep = Number.isFinite(maxKeepArg) && maxKeepArg >= 0 ? Math.floor(maxKeepArg) : 80
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const now = Date.now()

const store = openStore(cwd)
const all = store.all()
const active = all.filter((it) => !it.archivedAt)
const candidates = active.filter((it) => deriveFloor(it) === 'basement')
const candidateIds = new Set(candidates.map((it) => it.id))

function fail(message) {
  console.error(JSON.stringify({ ok: false, error: message }, null, 2))
  process.exit(1)
}

function writeJson(target, value) {
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify(value, null, 2), 'utf8')
  return target
}

if (dump) {
  const target = outArg || join(store.dir, `prune-v2-items-${stamp}.json`)
  const payload = {
    generatedAt: now,
    store: store.dir,
    count: candidates.length,
    instructions: '对每条给出 {"id","keep":true|false,"reason":"简短理由"}。keep=true 表示值得留作未来参考；false 表示可归档。只作建议，不会直接改动记忆。',
    items: candidates.map((it) => ({
      id: it.id,
      text: it.text,
      topics: Array.isArray(it.topics) ? it.topics : (Array.isArray(it.tags) ? it.tags : []),
      source: it.source || '',
      at: it.at || null,
    })),
  }
  writeJson(target, payload)
  console.log(JSON.stringify({
    ok: true, mode: 'dump', items: candidates.length, out: target,
    active: active.length, total: all.length,
  }, null, 2))
  process.exit(0)
}

if (!verdictsArg) fail('缺少 --verdicts=<file>（或先用 --dump 导出候选）')
if (!existsSync(verdictsArg)) fail('裁决文件不存在：' + verdictsArg)
if (apply && !existsSync(store.dir)) fail('未找到记忆库目录：' + store.dir)

let raw
try {
  raw = JSON.parse(readFileSync(verdictsArg, 'utf8'))
} catch (e) {
  fail('裁决文件不是合法 JSON：' + e.message)
}

function normalize(raw) {
  if (Array.isArray(raw)) return raw
  if (raw && Array.isArray(raw.verdicts)) return raw.verdicts
  if (raw && Array.isArray(raw.results)) return raw.results
  if (raw && typeof raw === 'object') {
    const out = []
    for (const [id, v] of Object.entries(raw)) {
      if (typeof v === 'boolean') out.push({ id, keep: v, reason: '' })
      else if (v && typeof v === 'object') out.push({ id, keep: Boolean(v.keep), reason: String(v.reason || '') })
    }
    return out
  }
  return null
}

const rawList = normalize(raw)
if (!rawList) fail('裁决文件格式不对：需要 {"verdicts":[...]} 或数组')

const seen = new Set()
const verdicts = new Map()
const unknown = []
const duplicate = []
for (const entry of rawList) {
  if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') fail('裁决条目缺少字符串 id')
  if (seen.has(entry.id)) { duplicate.push(entry.id); continue }
  seen.add(entry.id)
  if (!candidateIds.has(entry.id)) { unknown.push(entry.id); continue }
  const keep = typeof entry.keep === 'boolean' ? entry.keep : undefined
  if (keep === undefined) fail(`裁决 ${entry.id} 缺少布尔字段 keep`)
  verdicts.set(entry.id, { keep, reason: String(entry.reason || '').trim().slice(0, 200) })
}
if (duplicate.length) fail(`裁决存在重复 id（${duplicate.length} 个）：` + duplicate.slice(0, 5).join(', '))
if (unknown.length) fail(`裁决包含非候选条目（${unknown.length} 个，候选为未归档的底层条目）：` + unknown.slice(0, 5).join(', '))

const missing = candidates.filter((it) => !verdicts.has(it.id))
if (missing.length && !allowMissing) {
  fail(`裁决不完整：候选 ${candidates.length} 条中缺少 ${missing.length} 条（如 ${missing.slice(0, 5).map((it) => it.id).join(', ')}）；补全或加 --allow-missing 将缺失项视为保留`)
}

const kept = []
const discarded = []
for (const it of candidates) {
  const v = verdicts.get(it.id)
  if (!v || v.keep) kept.push({ id: it.id, text: String(it.text || '').slice(0, 120), reason: v ? v.reason : '裁决缺失，保守保留' })
  else discarded.push({ id: it.id, text: String(it.text || '').slice(0, 120), reason: v.reason || '模型判定可归档' })
}

const capOk = kept.length <= maxKeep
const report = {
  at: now, store: store.dir, dryRun: !apply,
  candidates: candidates.length,
  kept: kept.length, archived: discarded.length,
  cap: maxKeep, capOk,
  skippedMissing: missing.length,
  unaffectedActive: active.length - candidates.length,
  totalRows: all.length,
  keptItems: kept,
  archivedItems: discarded,
}
const reportPath = writeJson(join(store.dir, `prune-v2-report-${stamp}.json`), report)

if (!capOk) {
  fail(`保留数 ${kept.length} 超过上限 ${maxKeep}；请复核裁决，或显式调整 --max-keep。报告：${reportPath}`)
}

if (!apply) {
  console.log(JSON.stringify({
    ok: true, mode: 'dry-run', candidates: candidates.length,
    kept: kept.length, archived: discarded.length, cap: maxKeep,
    unaffectedActive: report.unaffectedActive, totalRows: all.length,
    keptItems: kept.slice(0, 12),
    archivedSample: discarded.slice(0, 12),
    report: reportPath,
    hint: '这是预演，没有任何改动。人工过目无误后在同一命令加 --apply 落盘。',
  }, null, 2))
  process.exit(0)
}

// ---- apply ----
const backupPath = join(store.dir, `prune-v2-backup-${stamp}.sqlite`)
mkdirSync(dirname(backupPath), { recursive: true })
await backup(store.db, backupPath)
if (!existsSync(backupPath)) fail('备份未生成，中止')

const archivedIds = []
for (const entry of discarded) {
  const it = store.get(entry.id)
  if (!it || it.archivedAt) continue
  it.archivedAt = now
  it.archivedBy = 'prune-v2'
  it.archiveReason = entry.reason
  it.state = 'archived'
  store.save(it)
  archivedIds.push(entry.id)
}

const retainedActive = store.all().filter((it) => !it.archivedAt)
const layout = layoutGraph3d(retainedActive, { now })
store.setLayout(layout)

const afterAll = store.all()
const afterActive = afterAll.filter((it) => !it.archivedAt)
const manifestPath = writeJson(join(store.dir, `prune-v2-manifest-${stamp}.json`), {
  at: now, store: store.dir, backup: backupPath,
  archivedIds, archivedDetail: discarded, keptDetail: kept,
})
store.audit('prune-v2', {
  backup: backupPath, manifest: manifestPath,
  candidates: candidates.length, kept: kept.length, archived: archivedIds.length,
  totalBefore: all.length, totalAfter: afterAll.length, activeAfter: afterActive.length,
})

const integrityOk = afterAll.length === all.length && afterActive.length === retainedActive.length
if (!integrityOk) fail(`完整性校验失败：执行前 ${all.length} 行，执行后 ${afterAll.length} 行；请用备份 ${backupPath} 复核`)

console.log(JSON.stringify({
  ok: true, mode: 'apply',
  candidates: candidates.length, kept: kept.length, archived: archivedIds.length,
  totalBefore: all.length, totalAfter: afterAll.length,
  activeAfter: afterActive.length, cap: maxKeep,
  backup: backupPath, manifest: manifestPath, report: reportPath,
  layoutRebuilt: true, audit: 'prune-v2',
}, null, 2))
process.exit(0)
