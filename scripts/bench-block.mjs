// 四件套契约基准：召回准确率 + 恢复包 + 脱敏 + 预算。
// 跟 bench-recall.mjs 的区别：这个量的是「整条链路给人看到的成本」，不只看检索。
// 用法：node scripts/bench-block.mjs [--save] [--verbose]
// 门槛（跑不过就退出码 1，别让坏数字混进主线）：
//   hit@5 ≥ 92%　recover 命中率 = 100%　脱敏漏网 = 0　单次回归块 ≤ 4KB　p50 ≤ 20ms
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'))

const corpus = read('bench/corpus.json').items
const suite = read('bench/queries.json').queries
const argv = process.argv.slice(2)
const verbose = argv.includes('--verbose')
const save = argv.includes('--save')

const DAY = 86400000
const NOW = Date.parse('2026-12-01T00:00:00Z')

const dir = mkdtempSync(join(tmpdir(), 'starmap-block-'))
const db = new DatabaseSync(join(dir, 'block.sqlite'))
db.exec('PRAGMA journal_mode = MEMORY')

const { MemoryStore } = await import('../src/store.js')
const { InvertedIndex } = await import('../src/index-db.js')
const { recall, renderLine } = await import('../src/tools.js')
const { makeItem } = await import('../src/item.js')
const { packRecovery } = await import('../src/recovery.js')
const { redact } = await import('../src/redact.js')

const store = new MemoryStore(db, dir, 'block', 'D:/bench')
const index = new InvertedIndex(db)
index.migrate()

for (const [i, it] of corpus.entries()) {
  const item = makeItem(it.text, {
    grade: { region: it.region || 'knowledge', tags: it.tags || [], tier: it.tier ?? 2, secrecy: it.secrecy ?? 1, importance: it.importance ?? 0.5 },
    context: it.context || '',
    source: 'bench',
    at: NOW - (it.ageDays || 0) * DAY,
    now: NOW,
  }, )
  item.id = corpus[i].id
  store.save(item)
  index.upsert(item)
}

// ---- 1. 召回 ----
const ranks = []
const latencies = []
let looseCount = 0
let bytesSum = 0
let worst = 0
for (const q of suite) {
  const t0 = process.hrtime.bigint()
  const { rows, loose, truncated } = recall(store, { query: q.query, limit: 8, index, now: NOW })
  latencies.push(Number(process.hrtime.bigint() - t0) / 1e6)
  if (loose) looseCount += 1
  const ids = rows.map((r) => r.it.id)
  const hit = q.expect.map((id) => ids.indexOf(id)).filter((k) => k >= 0)
  ranks.push(hit.length ? Math.min(...hit) + 1 : Infinity)
  const bytes = rows.reduce((s, row, i) => s + renderLine(row.it, i + 1).length + 1, 0)
  bytesSum += bytes
  worst = Math.max(worst, bytes)
  if (verbose && (!hit.length || Math.min(...hit) >= 5)) console.log(`  未进前5：${q.id} 「${q.query}」 → ${ids.slice(0, 3).join(', ')}`)
}
const hit1 = ranks.filter((r) => r === 1).length / ranks.length
const hit5 = ranks.filter((r) => r <= 5).length / ranks.length
const mrr = ranks.reduce((s, r) => s + (Number.isFinite(r) ? 1 / r : 0), 0) / ranks.length
const sorted = [...latencies].sort((a, b) => a - b)
const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]

// ---- 2. 恢复包：每种模式都必须真的把对的那类条目捞出来 ----
const probes = [
  { mode: 'wip', must: /正在|下一步|还没|待|做/ },
  { mode: 'handoff', must: /不要|别|必须|禁止|一律|永远|约定/ },
  { mode: 'origin', must: /根因|结论|导致|所以|决定|方案/ },
]
let recoverHits = 0
let recoverChars = 0
for (const p of probes) {
  const packet = packRecovery(store, { mode: p.mode, now: NOW, limit: 12 })
  const text = packet.text
  recoverChars += packet.chars
  if (packet.rows.length && p.must.test(text)) recoverHits += 1
  if (verbose) console.log(`  ${p.mode}: ${packet.rows.length} 条 / ${packet.chars} 字`)
}

// ---- 3. 脱敏漏网：库里任一条渲染出来都不许带原文密钥 ----
const SECRETS = [/sk-[a-z]{6,}/i, /hunter2/, /\b\d{17}[\dXx]\b/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/]
let leaks = 0
for (const it of store.all()) {
  const shown = renderLine(it, 1, NOW)
  for (const re of SECRETS) if (re.test(shown)) { leaks += 1; if (verbose) console.log(`  漏网：${it.id} ${re}`); break }
}

const result = {
  at: new Date().toISOString(),
  queries: suite.length,
  corpus: corpus.length,
  hit1: Number((hit1 * 100).toFixed(1)),
  hit5: Number((hit5 * 100).toFixed(1)),
  mrr: Number(mrr.toFixed(3)),
  loose: looseCount,
  p50ms: Number(at(0.5).toFixed(2)),
  p95ms: Number(at(0.95).toFixed(2)),
  avgBytes: Math.round(bytesSum / suite.length),
  worstBytes: worst,
  recoverHits,
  recoverModes: probes.length,
  recoverChars,
  leaks,
}

console.log('\n=== 四件套回归块 ===')
console.log(`语料 ${result.corpus} 条，查询 ${result.queries} 条（宽松兜底 ${result.loose}）`)
console.log(`召回  hit@1 ${result.hit1}%  hit@5 ${result.hit5}%  MRR ${result.mrr}`)
console.log(`成本  p50 ${result.p50ms}ms  p95 ${result.p95ms}ms  平均 ${result.avgBytes}B  最长 ${result.worstBytes}B`)
console.log(`恢复包 ${result.recoverHits}/${result.recoverModes} 命中，合计 ${result.recoverChars} 字`)
console.log(`脱敏漏网 ${result.leaks} 条`)

const GATE = { hit5: 92, p50: 20, bytes: 4096, recover: 3, leaks: 0 }
const problems = []
if (result.hit5 < GATE.hit5) problems.push(`hit@5 ${result.hit5}% < ${GATE.hit5}%`)
if (result.p50ms > GATE.p50) problems.push(`p50 ${result.p50ms}ms > ${GATE.p50}ms`)
if (result.worstBytes > GATE.bytes) problems.push(`最长单次 ${result.worstBytes}B > ${GATE.bytes}B`)
if (result.recoverHits < GATE.recover) problems.push(`恢复包只命中 ${result.recoverHits}/${GATE.recover}`)
if (result.leaks > GATE.leaks) problems.push(`脱敏漏网 ${result.leaks} 条`)

if (save) {
  const out = join(ROOT, 'bench/last.json')
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n', 'utf8')
  console.log(`\n已写入 ${out}`)
}
if (existsSync(join(ROOT, 'bench/last.json')) && !save) {
  const prev = read('bench/last.json')
  const diff = ['hit5', 'mrr', 'p50ms', 'avgBytes', 'worstBytes'].filter((k) => prev[k] !== result[k])
  if (diff.length) console.log('与上次快照的差异：' + diff.map((k) => `${k} ${prev[k]} → ${result[k]}`).join('，'))
  else console.log('与上次快照完全一致')
}

// SQLite 句柄没关，Windows 上 rmSync 会 EPERM；先放手再清目录，清不掉也不影响结论
function cleanup() {
  try { db.close() } catch {}
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) } catch {}
}

if (problems.length) {
  console.log('\n✗ 没过门槛：\n  ' + problems.join('\n  '))
  cleanup()
  process.exitCode = 1
} else {
  console.log('\n✓ 过门槛')
  cleanup()
}