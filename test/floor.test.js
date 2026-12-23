// P1 分层信任流水线：分层推导、写闸、召回闸、客厅 TTL、收件箱审核、恢复包与采用账本。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'
import { makeItem } from '../src/item.js'
import { canWrite, deriveFloor, floorAccess, promptEligible } from '../src/floor.js'
import { recall, renderLine } from '../src/tools.js'
import { recordUsage } from '../src/usage.js'
import { admitModelCandidate } from '../src/gate.js'
import { listCandidates, reviewCandidate, inboxCount, enqueueCandidate } from '../src/inbox.js'
import { packRecovery } from '../src/recovery.js'

const DAY = 86400000
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0)
const CWD = 'D:/__starmap_floor_test__'
const OTHER = 'D:/__starmap_floor_other__'

const fresh = () => { const s = openStore(CWD); s.replaceAll([]); s.setJson('inbox', []); return s }

function mk(text, opts = {}) {
  const { source = 'llm-scan', by = 'llm', floor = '', floorSetBy = '', tier = 2, secrecy = 1, cwd = CWD, sessionId = 's1', tags = ['测试'], at = NOW, now = NOW, importance = 0.6, confidence = 0.9 } = opts
  return makeItem(text, {
    grade: { region: 'knowledge', tags, topics: tags, tier, secrecy, importance },
    source, by, cwd, sessionId, at, now, confidence, quote: text,
    floor, floorSetBy,
  })
}

test('deriveFloor：按来源与确认状态推导，用户显式指定的层优先', () => {
  const llm = mk('模型扫出来的未复核条目')
  assert.equal(deriveFloor(llm), 'basement', 'llm-scan 未复核默认沉底')
  const accepted = { ...llm, reviewStatus: 'accepted' }
  assert.equal(deriveFloor(accepted), 'knowledge', '审核通过进书房')

  const manual = mk('用户手写的结论', { source: 'manual', by: 'user' })
  assert.equal(deriveFloor(manual), 'knowledge')
  const tool = mk('工具显式写入的结论', { source: 'tool', by: 'model' })
  assert.equal(deriveFloor(tool), 'knowledge')
  const auto = mk('自动捕获的情境', { source: 'auto', by: 'rule' })
  assert.equal(deriveFloor(auto), 'contextual', '实时自动捕获进客厅')

  const pinned = mk('用户钉住的长期偏好', { source: 'auto', by: 'rule' })
  pinned.pinned = true
  assert.equal(deriveFloor(pinned), 'anchor', '固定锚点进殿堂')
  const identity = mk('用户身份', { source: 'auto', by: 'rule' })
  identity.memoryType = 'identity'
  assert.equal(deriveFloor(identity), 'anchor')

  const userSet = mk('用户手动放进书房的模型条目', { floor: 'knowledge', floorSetBy: 'user' })
  assert.equal(deriveFloor(userSet), 'knowledge', '用户显式指定优先于来源默认')
})

test('canWrite：LLM 不能直写书房/殿堂，工具不能写殿堂，用户不受限', () => {
  assert.equal(canWrite('anchor', 'llm'), false)
  assert.equal(canWrite('knowledge', 'llm'), false)
  assert.equal(canWrite('contextual', 'llm'), true)
  assert.equal(canWrite('basement', 'llm'), true)
  assert.equal(canWrite('anchor', 'tool'), false)
  assert.equal(canWrite('knowledge', 'tool'), true)
  assert.equal(canWrite('anchor', 'user'), true)
  assert.equal(canWrite('unknown', 'user'), false)
})

test('客厅情境有 7 天上限，只在当前会话/项目且未过期时可用', () => {
  const ctx = mk('当前项目正在做分层改造', { source: 'auto', by: 'rule', tier: 0 })
  const expiresAt = Number(ctx.stamp.expiresAt)
  assert.ok(expiresAt <= NOW + 7 * DAY, '即使 tier=0，客厅条目的有效期也不能超过 7 天')
  assert.equal(promptEligible(ctx, { now: NOW + 2 * DAY, cwd: CWD }), true, '同项目未过期可用')
  assert.equal(promptEligible(ctx, { now: NOW + 2 * DAY, sessionId: 's1' }), true, '同会话可用')
  assert.equal(promptEligible(ctx, { now: NOW + 2 * DAY, cwd: OTHER, sessionId: 's2' }), false, '别的项目/会话不可用')
  assert.equal(promptEligible(ctx, { now: NOW + 8 * DAY, cwd: CWD }), false, '过期不可用')
  assert.equal(promptEligible(mk('底层未复核'), { now: NOW, cwd: CWD }), false, '底层默认永不可用')
})

test('recall 默认只查可信层：底层原文精确匹配也搜不到，dive:true 才返回并标注', () => {
  const store = fresh()
  const kb = mk('书房结论：蓝色海豚协议采用双写迁移', { source: 'tool', by: 'model' })
  const secretBasement = mk('储藏室机密：蓝色海豚协议口令 hunter2', { secrecy: 3 })
  const basement = mk('储藏室旧料：蓝色海豚协议最初叫海豹协议')
  store.save(kb); store.save(basement); store.save(secretBasement)

  const normal = recall(store, { query: '蓝色海豚协议', now: NOW, cwd: CWD })
  assert.deepEqual(normal.rows.map((r) => r.it.id), [kb.id], '默认召回只返回书房条目，不含底层')

  const exact = recall(store, { query: '蓝色海豚协议最初叫海豹协议', now: NOW, cwd: CWD })
  assert.equal(exact.rows.length, 0, '拿底层原文当查询也搜不出底层')

  const dive = recall(store, { query: '蓝色海豚协议', now: NOW, cwd: CWD, dive: true, includeSecret: true })
  assert.deepEqual(dive.rows.map((r) => r.it.id).sort(), [basement.id, secretBasement.id].sort(), 'dive 只返回底层条目')
  for (const row of dive.rows) {
    assert.equal(row.dive, true)
    assert.match(renderLine(row.it, 1, NOW), /蓝色海豚协议/)
  }
  const noSecret = recall(store, { query: '蓝色海豚协议', now: NOW, cwd: CWD, dive: true })
  assert.ok(noSecret.rows.every((r) => r.it.id !== secretBasement.id), 'L3 在 dives 下仍按默认排除')
})

test('recall 只返回当前项目未过期的情境条目，别家客厅不串门', () => {
  const store = fresh()
  const mine = mk('当前项目正在做分层改造与宫殿界面', { source: 'auto', by: 'rule' })
  const theirs = mk('别的项目正在做分层改造与宫殿界面', { source: 'auto', by: 'rule', cwd: OTHER, sessionId: 's2' })
  store.save(mine); store.save(theirs)
  const r = recall(store, { query: '分层改造 宫殿界面', now: NOW + DAY, cwd: CWD })
  assert.deepEqual(r.rows.map((x) => x.it.id), [mine.id])
  const expired = recall(store, { query: '分层改造 宫殿界面', now: NOW + 8 * DAY, cwd: CWD })
  assert.equal(expired.rows.length, 0, '过期的客厅条目不再默认召回')
})

test('LLM 提议书房/殿堂只进收件箱；合格情境条目直接落客厅', () => {
  const store = fresh()
  const proposeKb = mk('测试项目约定所有提交前必须跑全量回归', { floor: 'knowledge', floorSetBy: 'proposed' })
  const kbRes = admitModelCandidate(store, proposeKb, { now: NOW })
  assert.equal(kbRes.status, 'pending')
  assert.equal(kbRes.proposedFloor, 'knowledge')
  assert.equal(store.get(proposeKb.id), null, '提议不会写进记忆正文库')
  assert.equal(inboxCount(store), 1)

  const proposeAnchor = mk('模型自报要进殿堂的核心身份', { floor: 'anchor', floorSetBy: 'proposed' })
  const anchorRes = admitModelCandidate(store, proposeAnchor, { now: NOW })
  assert.equal(anchorRes.status, 'pending')
  assert.equal(anchorRes.proposedFloor, 'knowledge', '模型自报 anchor 也降级为书房提议')
  const rec = listCandidates(store, 'pending').find((c) => c.id === anchorRes.id)
  assert.equal(rec.item.floor, 'knowledge')
  assert.equal(rec.item.floorSetBy, 'proposed')

  const ctx = mk('当前会话正在验证情境条目直接落客厅', { floor: 'contextual', floorSetBy: 'proposed' })
  const ctxRes = admitModelCandidate(store, ctx, { now: NOW })
  assert.equal(ctxRes.status, 'added')
  const saved = store.get(ctx.id)
  assert.ok(saved)
  assert.equal(deriveFloor(saved), 'contextual')
  assert.equal(promptEligible(saved, { now: NOW + DAY, cwd: CWD }), true)
})

test('收件箱：accept 默认提为书房；显式指定才可进殿堂；reject 标记已入库条目不再默认召回', () => {
  const store = fresh()
  const pending = mk('候选结论：该项目的发布窗口固定为周四晚', { floor: 'knowledge', floorSetBy: 'proposed' })
  const r1 = admitModelCandidate(store, pending, { now: NOW })
  const acc = reviewCandidate(store, r1.id, 'accept', {})
  assert.equal(acc.ok, true)
  assert.equal(acc.item.floor, 'knowledge')
  assert.equal(acc.item.floorSetBy, 'user')
  assert.equal(acc.item.reviewStatus, 'accepted')
  assert.ok(store.get(acc.item.id), '确认后落入正文库')
  assert.equal(promptEligible(store.get(acc.item.id), { now: NOW + DAY, cwd: CWD }), true)

  const pending2 = mk('候选结论：用户要求把发布窗口固定在周日晚上', { floor: 'knowledge', floorSetBy: 'proposed' })
  const r2 = admitModelCandidate(store, pending2, { now: NOW })
  const acc2 = reviewCandidate(store, r2.id, 'accept', { item: { floor: 'anchor' } })
  assert.equal(acc2.item.floor, 'anchor', '用户显式指定锚点才进殿堂')
  assert.equal(deriveFloor(store.get(acc2.item.id)), 'anchor')

  const ctx = mk('客厅里的临时进展：正在评审发放窗口', { floor: 'contextual', floorSetBy: 'proposed' })
  const r3 = admitModelCandidate(store, ctx, { now: NOW })
  assert.equal(r3.status, 'added')
  const enq = enqueueCandidate(store, ctx, { confidence: 0.5, reasons: ['模拟复审'], now: NOW })
  const rej = reviewCandidate(store, enq.id, 'reject', { reason: '不需要' })
  assert.equal(rej.ok, true)
  const marked = store.get(ctx.id)
  assert.equal(marked.reviewStatus, 'rejected')
  assert.ok(marked.reviewedAt > 0, '驳回只打标，不删除正文')
  assert.equal(promptEligible(marked, { now: NOW + DAY, cwd: CWD }), false)
  const recalled = recall(store, { query: '客厅里的临时进展 评审发放窗口', now: NOW + DAY, cwd: CWD })
  assert.ok(recalled.rows.every((r) => r.it.id !== ctx.id), '被驳回的条目默认召回不到')
})

test('恢复包同样只取上层：底层碎片不会进 wip/handoff/origin', () => {
  const store = fresh()
  const base = mk('底层碎片：必须以后都别再用 npm 安装依赖', { floor: 'basement', floorSetBy: 'user' })
  const kb = mk('团队约定：所有发布都必须先跑全量回归测试', { source: 'tool', by: 'model' })
  store.save(base); store.save(kb)
  const packet = packRecovery(store, { mode: 'handoff', cwd: CWD, now: NOW })
  assert.ok(packet.rows.some((r) => r.id === kb.id))
  assert.ok(packet.rows.every((r) => r.id !== base.id), '储藏室条目不会被打包进恢复现场')
})

test('采用账本：只有显式 recordUsage 累加 adoptionCount / lastAdoptedAt，hits 保持独立', () => {
  const store = fresh()
  const kb = mk('重要结论：召回是只读的', { source: 'tool', by: 'model' })
  store.save(kb)
  recall(store, { query: '召回 只读', now: NOW, cwd: CWD })
  const before = store.get(kb.id)
  assert.equal(before.adoptionCount || 0, 0)
  assert.equal(before.lastAdoptedAt || 0, 0)
  recordUsage(store, [kb.id], { now: NOW + 1000, kind: 'used', query: '测试', source: 'tool' })
  const after = store.get(kb.id)
  assert.equal(after.adoptionCount, 1)
  assert.equal(after.lastAdoptedAt, NOW + 1000)
  assert.equal(after.hits || 0, 0, '旧版 hits 不再随采用累加')
  const usage = store.audits(50).filter((e) => e.kind === 'usage')
  assert.ok(usage.some((e) => Array.isArray(e.detail?.ids) && e.detail.ids.includes(kb.id)), '采用写入审计')
})
