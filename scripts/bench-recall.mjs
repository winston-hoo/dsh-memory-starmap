// 检索基准：语料固定、查询固定、期望固定，跑出来的数字才可比。
// 用法：node scripts/bench-recall.mjs [--save] [--verbose] [--set queries|corpus]
// 门槛（跑不过就退出码 1）：hit@5 ≥ 92%，p50 ≤ 20ms，p95 ≤ 60ms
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

// 真库跑：内存 SQLite + 同一套 store/index，测出来的才算数
const dir = mkdtempSync(join(tmpdir(), 'starmap-bench-'))
const db = new DatabaseSync(join(dir, 'bench.sqlite'))
db.exec('PRAGMA journal_mode = MEMORY')

const { MemoryStore } = await import('../src/store.js')
const { InvertedIndex } = await import('../src/index-db.js')
const { recall, renderLine } = await import('../src/tools.js')
const { makeItem } = await import('../src/item.js')

const store = new MemoryStore(db, dir, 'bench', 'D:/bench')
const index = new InvertedIndex(db)
index.migrate()

const items = corpus.map((it) => makeItem(it.text, {
  grade: {
    region: it.region || 'knowledge',
    tags: it.tags || [],
    tier: it.tier ?? 2,
    secrecy: it.secrecy ?? 1,
    importance: it.importance ?? 0.5,
  },
  context: it.context || '',
  source: 'bench',
  at: NOW - (it.ageDays || 0) * DAY,
  now: NOW,
}))
// id 必须和语料对齐，否则期望对不上
for (const [i, item] of items.entries()) item.id = corpus[i].id
for (const item of items) {
  const keep = item.id
  store.save(item)
  index.upsert({ ...item, id: keep })
}
// upsert 里用的还是原 id，这里再兜一遍
for (const item of items) index.upsert({ ...item, id: corpus[items.indexOf(item)].id })

const ranks = []
const latencies = []
const failures = []
let looseCount = 0
let budgetHits = 0

for (const item of suite) {
  const t0 = process.hrtime.bigint()
  const { rows, loose, truncated } = recall(store, { query: item.query, limit: 8, index, now: NOW })
  const t1 = process.hrtime.bigint()
  latencies.push(Number(t1 - t0) / 1e6)
  if (loose) looseCount += 1
  if (truncated) budgetHits += 1
  const ids = rows.map((r) => r.it.id)
  const rank = item.expect.map((id) => ids.indexOf(id))
  const best = Math.min(...rank.filter((r) => r >= 0), Infinity)
  ranks.push(Number.isFinite(best) ? best + 1 : Infinity)
  if (!Number.isFinite(best) || best >= 5) failures.push({ ...item, got: ids, loose })
  if (verbose) {
    console.log(`\n${item.id} 「${item.query}」${loose ? ' [宽松]' : ''}`)
    for (const [i, row] of rows.entries()) {
      const mark = item.expect.includes(row.it.id) ? '✔' : (item.distract || []).includes(row.it.id) ? '✘' : ' '
      console.log(`  ${i + 1}. ${mark} ${row.score.toFixed(3)} cov=${(row.cov || 0).toFixed(2)} ${row.it.id} ${row.it.text.slice(0, 34)}`)
    }
  }
}

const pct = (n) => Number((n * 100).toFixed(1))
const hit1 = ranks.filter((r) => r === 1).length / ranks.length
const hit5 = ranks.filter((r) => r <= 5).length / ranks.length
const mrr = ranks.reduce((s, r) => s + (Number.isFinite(r) ? 1 / r : 0), 0) / ranks.length
const sorted = [...latencies].sort((a, b) => a - b)
const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]
const p50 = at(0.5)
const p95 = at(0.95)

// 预算检查：单条召回渲染文本不得超过 4KB
const biggest = Math.max(...suite.map((item) => {
  const { rows } = recall(store, { query: item.query, limit: 8, index, now: NOW })
  return rows.reduce((s, row, i) => s + renderLine(row.it, i + 1).length + 1, 0)
}))

const result = {
  at: new Date().toISOString(),
  queries: suite.length,
  corpus: corpus.length,
  hit1: pct(hit1),
  hit5: pct(hit5),
  mrr: Number(mrr.toFixed(3)),
  loose: looseCount,
  p50ms: Number(p50.toFixed(2)),
  p95ms: Number(p95.toFixed(2)),
  maxBytes: biggest,
  fails: failures.map((f) => ({ id: f.id, query: f.query, got: f.got.slice(0, 3) })),
}

console.log('\n=== 召回基准 ===')
console.log(`语料 ${corpus.length} 条，查询 ${suite.length} 条（宽松兜底 ${looseCount} 条，预算截断 ${budgetHits} 次）`)
console.log(`hit@1 ${result.hit1}%   hit@5 ${result.hit5}%   MRR ${result.mrr}`)
console.log(`延迟 p50 ${result.p50ms}ms   p95 ${result.p95ms}ms   最长单次 ${result.maxBytes}B`)
if (failures.length) {
  console.log('\n未进前 5：')
  for (const f of failures) console.log(`  ${f.id} 「${f.query}」→ ${f.got.slice(0, 3).join(', ')}`)
}

const GATE = { hit5: 92, p50: 20, p95: 60, bytes: 4096 }
const problems = []
if (result.hit5 < GATE.hit5) problems.push(`hit@5 ${result.hit5}% < ${GATE.hit5}%`)
if (result.p50ms > GATE.p50) problems.push(`p50 ${result.p50ms}ms > ${GATE.p50}ms`)
if (result.p95ms > GATE.p95) problems.push(`p95 ${result.p95ms}ms > ${GATE.p95}ms`)
if (result.maxBytes > GATE.bytes) problems.push(`单次召回 ${result.maxBytes}B > ${GATE.bytes}B`)

if (save) {
  mkdirSync(join(ROOT, 'bench'), { recursive: true })
  const file = join(ROOT, 'bench', 'last.json')
  let prev = null
  if (existsSync(file)) { try { prev = JSON.parse(readFileSync(file, 'utf8')) } catch {} }
  writeFileSync(file, JSON.stringify(result, null, 2), 'utf8')
  if (prev) {
    console.log('\n对比上次：')
    for (const key of ['hit1', 'hit5', 'mrr', 'p50ms', 'p95ms', 'loose']) {
      const d = Number((result[key] - prev[key]).toFixed(3))
      console.log(`  ${key.padEnd(6)} ${String(prev[key]).padStart(7)} → ${String(result[key]).padStart(7)}  ${d > 0 ? '+' : ''}${d}`)
    }
  }
}

try { db.close() } catch {}
try { rmSync(dir, { recursive: true, force: true }) } catch {}

if (problems.length) {
  console.log('\n✗ 未过门槛：' + problems.join('，'))
  process.exit(1)
}
console.log('\n✓ 过门槛')