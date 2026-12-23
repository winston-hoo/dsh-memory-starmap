// P2 反馈闭环与热层：采用账本幂等、七日热层、可逆冷却、召回优先热层、整理器只碰书房。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'
import { makeItem } from '../src/item.js'
import { recall } from '../src/tools.js'
import { recordUsage, usageOverview } from '../src/usage.js'
import { computeHot, saveHotIndex, getHotIndex, HOT_TTL_DAYS } from '../src/hot.js'
import { coolingReport, applyCooling, restoreCooling, isOptIn, usageTypeOf, COOL_DAYS } from '../src/cooling.js'
import { isOrganizeEligible } from '../src/sweep.js'

const DAY = 86400000
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0)
const CWD = 'D:/__starmap_hot_test__'

const fresh = () => { const s = openStore(CWD); s.replaceAll([]); s.setJson('inbox', []); return s }

function mk(text, opts = {}) {
  const { source = 'llm-scan', by = 'llm', floor = '', floorSetBy = '', tier = 2, tags = ['测试'], importance = 0.5, secrecy = 1, at = NOW, cwd = CWD } = opts
  return makeItem(text, {
    grade: { region: 'knowledge', tags, topics: tags, tier, secrecy, importance },
    source, by, cwd, sessionId: 's1', at, now: at, confidence: 0.9, quote: text, floor, floorSetBy,
  })
}
const kb = (text, opts = {}) => mk(text, { source: 'tool', by: 'model', floor: 'knowledge', floorSetBy: 'user', ...opts })

test('采用账本：同一 opId 幂等，不重复累加；无 opId 才再次累加；审计带 session/opId', () => {
  const store = fresh()
  const it = kb('显式采用幂等测试条目')
  store.save(it)
  const first = recordUsage(store, [it.id], { now: NOW, opId: 'op-1', sessionId: 'sess-9', query: 'q', source: 'tool' })
  assert.deepEqual(first, [it.id])
  const again = recordUsage(store, [it.id], { now: NOW + 500, opId: 'op-1', sessionId: 'sess-9', query: 'q', source: 'tool' })
  assert.deepEqual(again, [], '同一 opId 重试不重复计次')
  let row = store.get(it.id)
  assert.equal(row.adoptionCount, 1)
  assert.equal(row.lastAdoptedAt, NOW)
  recordUsage(store, [it.id], { now: NOW + 1000 })
  row = store.get(it.id)
  assert.equal(row.adoptionCount, 2, '没有 opId 的新一次采用正常累加')
  const ev = store.audits(20).find((e) => e.kind === 'usage' && e.detail.opId === 'op-1')
  assert.equal(ev.detail.opId, 'op-1')
  assert.equal(ev.detail.sessionId, 'sess-9')
})

test('七日热层：只含锚点 + 近 7 天显式采用的书房知识 + 当前项目情景；索引可持久化重建', () => {
  const store = fresh()
  const anchor = mk('用户身份是插件开发者', { floor: 'anchor', floorSetBy: 'user' })
  const recent = kb('近三天被采用的书房结论')
  const old = kb('八天前被采用的书房结论')
  const plain = kb('从未被采用的书房结论')
  const ctx = mk('当前项目情景条目', { source: 'auto', by: 'rule', floor: 'contextual', floorSetBy: 'proposed' })
  const base = mk('储藏室未复核条目')
  for (const it of [anchor, recent, old, plain, ctx, base]) store.save(it)
  recordUsage(store, [recent.id], { now: NOW - 2 * DAY })
  recordUsage(store, [old.id], { now: NOW - 8 * DAY })

  const hot = computeHot(store, { now: NOW, cwd: CWD, sessionId: 's1' })
  assert.equal(hot.ttlDays, HOT_TTL_DAYS)
  const byId = new Map(hot.entries.map((e) => [e.id, e]))
  assert.equal(byId.get(anchor.id)?.reason, 'anchor')
  assert.equal(byId.get(recent.id)?.reason, 'adopted')
  assert.equal(byId.get(ctx.id)?.reason, 'contextual')
  assert.equal(byId.has(old.id), false, '超过 7 天的采用不再算热')
  assert.equal(byId.has(plain.id), false, '未被采用的书房知识不进热层')
  assert.equal(byId.has(base.id), false, '底层永不进热层')

  const saved = saveHotIndex(store, { now: NOW, cwd: CWD, sessionId: 's1' })
  assert.equal(saved.count, hot.count)
  assert.equal(getHotIndex(store).ids.length, hot.count)
  const rebuilt = saveHotIndex(store, { now: NOW, cwd: CWD, sessionId: 's1' })
  assert.deepEqual(rebuilt.ids, saved.ids, '热层是派生索引，可重建')
  assert.equal(store.all().length, 6, '重建热层不增删正文')
})

test('冷却 dry-run：只对显式 opt-in 的书房知识生效；恰好 7 天仍热；锚点/固定/非书房/坏时间都不误冷', () => {
  const store = fresh()
  const oldOptIn = kb('显式 opt-in 且八天未采用', { tags: ['测试'] })
  oldOptIn.usageType = 'project-rule'
  oldOptIn.lastAdoptedAt = NOW - 8 * DAY
  const edge = kb('显式 opt-in 恰好七天未采用')
  edge.usageType = 'project-rule'
  edge.lastAdoptedAt = NOW - 7 * DAY
  const tagOptIn = kb('标签声明 usage_type 且八天未采用')
  tagOptIn.tags = ['usage_type:preference']
  tagOptIn.topics = ['usage_type:preference']
  tagOptIn.lastAdoptedAt = NOW - 8 * DAY
  const notOptIn = kb('没 opt-in 即使八天未采用也不冷')
  notOptIn.lastAdoptedAt = NOW - 8 * DAY
  const anchorOptIn = mk('锚点即使 opt-in 也不冷', { floor: 'anchor', floorSetBy: 'user' })
  anchorOptIn.usageType = 'identity'
  anchorOptIn.lastAdoptedAt = NOW - 30 * DAY
  const ctxOptIn = mk('情景 opt-in 也不走冷却', { floor: 'contextual', floorSetBy: 'proposed', source: 'auto', by: 'rule' })
  ctxOptIn.usageType = 'session'
  ctxOptIn.lastAdoptedAt = NOW - 30 * DAY
  const badTime = kb('opt-in 但时间戳全坏')
  badTime.usageType = 'project-rule'
  badTime.at = 0; badTime.stamp.at = 0; badTime.lastAdoptedAt = 0
  const pinnedOptIn = kb('固定条目不冷')
  pinnedOptIn.usageType = 'project-rule'
  pinnedOptIn.pinned = true
  pinnedOptIn.lastAdoptedAt = NOW - 30 * DAY
  for (const it of [oldOptIn, edge, tagOptIn, notOptIn, anchorOptIn, ctxOptIn, badTime, pinnedOptIn]) store.save(it)

  assert.equal(isOptIn(oldOptIn), true)
  assert.equal(isOptIn(notOptIn), false)
  assert.equal(usageTypeOf(tagOptIn), 'preference')

  const report = coolingReport(store, { now: NOW })
  assert.equal(report.windowDays, COOL_DAYS)
  assert.deepEqual(report.candidates.map((c) => c.id).sort(), [oldOptIn.id, tagOptIn.id].sort())
  assert.equal(report.excluded.notOptIn, 1)
  assert.ok(report.excluded.anchor >= 2, '锚点与固定条目计入永不冷却')
  assert.equal(report.excluded.notKnowledge, 1)
  assert.equal(report.excluded.unknownTime, 1)
  assert.equal(report.cold.length, 0)
  const edgeRow = report.candidates.find((c) => c.id === edge.id)
  assert.equal(edgeRow, undefined, '恰好 7 天边界仍算热，不误冷')
})

test('冷却可逆：apply 只冷候选、冷条目仍在书房可召回但不热；restore 与再次采用都能复活', () => {
  const store = fresh()
  const a = kb('蓝色海豚协议冷却候选一：部署使用双写迁移', { tags: ['测试', 'usage_type:project-rule'] })
  a.lastAdoptedAt = NOW - 9 * DAY
  const b = kb('蓝色海豚协议冷却候选二：回滚使用快照恢复', { tags: ['usage_type:project-rule'] })
  b.lastAdoptedAt = NOW - 9 * DAY
  const normal = kb('蓝色海豚协议普通书房条目：从未 opt-in')
  for (const it of [a, b, normal]) store.save(it)

  const applied = applyCooling(store, [a.id, normal.id], { now: NOW })
  assert.deepEqual(applied.cooled.map((x) => x.id), [a.id])
  assert.deepEqual(applied.skipped.map((x) => x.id), [normal.id], '非候选 id 被跳过')
  assert.ok(store.get(a.id).coldAt)
  assert.ok(store.audits(10).some((e) => e.kind === 'cooling-apply'))

  const hot = computeHot(store, { now: NOW, cwd: CWD, sessionId: 's1' })
  assert.equal(hot.ids.includes(a.id), false)

  // 冷却只是退出热层，书房知识仍可正常召回（标记 hot:false）
  const r = recall(store, { query: '蓝色海豚协议 双写迁移', now: NOW, cwd: CWD })
  const hit = r.rows.find((row) => row.it.id === a.id)
  assert.ok(hit, '冷却不影响正常召回')
  assert.equal(Boolean(hit.hot), false)

  const restored = restoreCooling(store, [a.id, b.id], { now: NOW })
  assert.deepEqual(restored.restored, [a.id])
  assert.deepEqual(restored.skipped.map((x) => x.id), [b.id])
  assert.equal(store.get(a.id).coldAt, undefined)
  assert.equal(store.get(b.id).coldAt, undefined, 'restore 会跳过未被冷的条目')
  assert.ok(store.audits(10).some((e) => e.kind === 'cooling-restore'))

  // b 虽然没被 apply，再单独冷一次后靠新采用复活
  applyCooling(store, [b.id], { now: NOW })
  assert.ok(store.get(b.id).coldAt)
  recordUsage(store, [b.id], { now: NOW + 1000 })
  const row = store.get(b.id)
  assert.equal(row.coldAt, undefined, '新采用清除冷标记')
  assert.equal(row.reheatedAt, NOW + 1000)
  assert.equal(row.adoptionCount, 1)
  const hotAfter = computeHot(store, { now: NOW + 2000, cwd: CWD, sessionId: 's1' })
  assert.ok(hotAfter.ids.includes(b.id), '复活后重新进热层')
})

test('recall 默认优先热层条目（轻微加成、hot 标记），不改变可信层过滤', () => {
  const store = fresh()
  const hot = kb('蓝色海豚协议在部署时使用双写迁移方案甲')
  const cold = kb('蓝色海豚协议在部署时使用双写迁移方案乙')
  store.save(hot); store.save(cold)
  recordUsage(store, [hot.id], { now: NOW - DAY })
  const r = recall(store, { query: '蓝色海豚协议 双写迁移', now: NOW, cwd: CWD })
  assert.equal(r.rows.length, 2)
  assert.equal(r.rows[0].it.id, hot.id, '热层条目排在前面')
  assert.equal(Boolean(r.rows[0].hot), true)
  assert.equal(Boolean(r.rows.find((x) => x.it.id === cold.id).hot), false)
})

test('采用总览：今日采用可读回；整理器只碰书房条目，不碰情景流水与储藏室', () => {
  const store = fresh()
  const a = kb('今天被采用的书房知识')
  const ctx = mk('情景流水不应进整理队列', { floor: 'contextual', floorSetBy: 'proposed', source: 'auto', by: 'rule' })
  const base = mk('底层旧料不应进整理队列')
  const acc = mk('审核通过的书房条目', { floor: 'knowledge', floorSetBy: 'user', source: 'llm-scan', by: 'llm' })
  acc.reviewStatus = 'accepted'
  for (const it of [a, ctx, base, acc]) store.save(it)
  recordUsage(store, [a.id], { now: NOW, opId: 'today-1' })
  const overview = usageOverview(store, { now: NOW })
  assert.equal(overview.adoptedToday.length, 1)
  assert.equal(overview.adoptedToday[0].id, a.id)
  assert.ok(overview.recentAudit.some((e) => e.kind === 'usage'))

  assert.equal(isOrganizeEligible(a), true)
  assert.equal(isOrganizeEligible(acc), true)
  assert.equal(isOrganizeEligible(ctx), false, '情景条目不进整理队列')
  assert.equal(isOrganizeEligible(base), false, '底层条目不进整理队列')
})
