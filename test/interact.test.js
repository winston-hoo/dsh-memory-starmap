// P4 记忆宫殿交互：提/降层、固定、写回确认、标记失效、撤销（恢复操作前状态、幂等拒绝）、下潜搜索（只搜储藏室、L3 遮挡）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { apply } from '../src/host.js'
import { openStore } from '../src/store.js'
import { makeItem } from '../src/item.js'

const CWD = 'D:/__starmap_interact_test__'
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0)

function mk(text, opts = {}) {
  const { source = 'llm-scan', by = 'llm', tier = 2, tags = ['测试'], importance = 0.5, secrecy = 1 } = opts
  return makeItem(text, {
    grade: { region: 'knowledge', tags, topics: tags, tier, secrecy, importance },
    source, by, cwd: CWD, sessionId: 's1', at: NOW, now: NOW, confidence: 0.9, quote: text,
  })
}

function responseReader(route, { method = 'GET', body, url = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = Readable.from(method === 'GET' || body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    req.method = method
    req.url = url || route.path
    req.headers = {}
    req.socket = { remoteAddress: '127.0.0.1' }
    let status = 0
    const res = {
      writeHead(code) { status = code; return this },
      end(text) {
        try { resolve({ status, json: JSON.parse(String(text)) }) } catch (error) { reject(error) }
      },
    }
    try { route.handler(req, res) } catch (error) { reject(error) }
  })
}

function harness() {
  const seed = openStore(CWD)
  seed.replaceAll([])
  seed.setJson('inbox', [])
  seed.setLayout(null)
  seed.close()

  const routes = new Map()
  const disposers = []
  const services = new Map([
    ['workspace', { cwd: CWD }],
    ['tools', { register() { return () => {} }, get() { return undefined } }],
    ['systemPrompt', { section() { return () => {} } }],
  ])
  const ctx = {
    get(key) { return services.get(key) },
    effect(run) { const off = run(); if (typeof off === 'function') disposers.push(off) },
    on() { return () => {} },
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
  }
  apply(ctx, { autoCapture: false, sweepEnabled: false, cloudExtract: false })
  const api = (path) => routes.get('/starmap/api' + path)
  return {
    store: () => openStore(CWD),
    get: (path, query = '') => responseReader(api(path), { url: '/starmap/api' + path + query }),
    post: (path, body) => responseReader(api(path), { method: 'POST', body }),
    dispose() { for (const off of disposers.reverse()) { try { off() } catch {} } },
  }
}

const starOf = async (h, id) => {
  const g = await h.get('/graph')
  assert.equal(g.json.ok, true)
  return g.json.stars.find((s) => s.id === id)
}

test('提层/固定到殿堂后图星跟着变；撤销恢复到操作前（回到储藏室、恢复 pinned）', async () => {
  const h = harness()
  try {
    const s = h.store()
    const it = mk('储藏室旧结论：部署流程与回归测试记录')
    s.save(it)
    s.close()

    const before = await starOf(h, it.id)
    assert.equal(before.floor, 'basement')
    assert.equal(before.pinned, false)

    const moved = await h.post('/library/update', { id: it.id, patch: { floor: 'anchor', pinned: true } })
    assert.equal(moved.json.ok, true)
    assert.ok(moved.json.auditId > 0, '写操作要返回可撤销的审计 id')
    const after = await starOf(h, it.id)
    assert.equal(after.floor, 'anchor')
    assert.equal(after.pinned, true)

    const undone = await h.post('/audit/undo', { auditId: moved.json.auditId })
    assert.equal(undone.json.ok, true)
    assert.match(undone.json.message, /撤销/)
    const restored = await starOf(h, it.id)
    assert.equal(restored.floor, 'basement', '撤销后应回到储藏室')
    assert.equal(restored.pinned, false, '撤销后 pinned 恢复正常')

    // 审计链：floor-change + library-update 都带 prev；audit-undo 记录了被撤销的审计 id
    const audits = (await h.get('/audit')).json.list
    assert.ok(audits.some((a) => a.kind === 'audit-undo' && a.detail.undoneKind === 'floor-change'))
    const fc = audits.find((a) => a.kind === 'floor-change')
    assert.equal(fc.detail.prev.floor, 'basement', '快照保存的是移动前的楼层')
    assert.equal(fc.detail.prev.floorSetBy, 'source', '快照保存的是移动前的楼层来源')
    assert.equal(fc.detail.from, 'basement')
    assert.equal(fc.detail.to, 'anchor')
  } finally { h.dispose() }
})

test('写回确认：储藏室条目 → reviewStatus=accepted、落书房、可被默认召回；撤销回到储藏室', async () => {
  const h = harness()
  try {
    const s = h.store()
    const it = mk('待确认的候选结论：采用账本按 opId 幂等')
    s.save(it)
    s.close()
    assert.equal((await starOf(h, it.id)).promptEligible, false)

    const confirmed = await h.post('/library/state', { id: it.id, action: 'confirm' })
    assert.equal(confirmed.json.ok, true)
    assert.equal(confirmed.json.item.reviewStatus, 'accepted')
    assert.equal(confirmed.json.item.floor, 'knowledge')
    const star = await starOf(h, it.id)
    assert.equal(star.floor, 'knowledge')
    assert.equal(star.promptEligible, true)
    assert.equal(star.reviewStatus, 'accepted')

    const undone = await h.post('/audit/undo', { auditId: confirmed.json.auditId })
    assert.equal(undone.json.ok, true)
    const back = await starOf(h, it.id)
    assert.equal(back.floor, 'basement')
    assert.equal(back.promptEligible, false)
    const detail = await h.get('/memory/get', '?id=' + encodeURIComponent(it.id))
    assert.equal(detail.json.item.reviewStatus, undefined, '撤销确认后 reviewStatus 恢复为未设置')
    assert.equal(detail.json.item.floor, 'basement')
    assert.equal(detail.json.item.floorSetBy, 'source', '撤销后楼层来源恢复为按来源推导')
  } finally { h.dispose() }
})

test('标记失效：加 invalidAt 并显示「当时」；撤销恢复', async () => {
  const h = harness()
  try {
    const s = h.store()
    const it = mk('书房里的旧规则：将被标记失效', { source: 'tool', by: 'user' })
    s.save(it)
    s.close()
    assert.equal((await starOf(h, it.id)).floor, 'knowledge')

    const out = await h.post('/library/state', { id: it.id, action: 'outdated' })
    assert.equal(out.json.ok, true)
    assert.ok(out.json.item.invalidAt > 0)
    assert.equal(out.json.item.invalidReason, '用户标记为已过时')
    assert.equal((await starOf(h, it.id)).region, 'outdated')

    const undone = await h.post('/audit/undo', { auditId: out.json.auditId })
    assert.equal(undone.json.ok, true)
    const star = await starOf(h, it.id)
    assert.equal(star.invalidAt, 0)
    assert.notEqual(star.region, 'outdated')
  } finally { h.dispose() }
})

test('撤销的边界：同一操作不能撤销两次；非状态类/不存在的审计拒绝；撤销记录本身不能再撤', async () => {
  const h = harness()
  try {
    const s = h.store()
    const it = mk('撤销边界测试条目')
    s.save(it)
    const addAuditId = s.audit('add', { id: it.id })
    s.close()

    const out = await h.post('/library/state', { id: it.id, action: 'outdated' })
    const auditId = out.json.auditId
    const first = await h.post('/audit/undo', { auditId })
    assert.equal(first.json.ok, true)
    const second = await h.post('/audit/undo', { auditId })
    assert.equal(second.json.ok, false, '同一操作不能重复撤销')

    const nonUndo = await h.post('/audit/undo', { auditId: addAuditId })
    assert.equal(nonUndo.json.ok, false, 'add 之类无 prev 的审计不可撤销')

    const missing = await h.post('/audit/undo', { auditId: 999999 })
    assert.equal(missing.json.ok, false)

    const again = await h.post('/audit/undo', { auditId: first.json.auditId })
    assert.equal(again.json.ok, false, '撤销记录不能再被撤销')
  } finally { h.dispose() }
})

test('下潜搜索：只在储藏室里搜、带出层名、L3 原文被遮挡', async () => {
  const h = harness()
  try {
    const s = h.store()
    const low = mk('量子隧穿与低温超导的冷门笔记')
    const high = mk('量子隧穿复习提纲', { source: 'tool', by: 'user' })
    const secret = mk('储藏室里的机密关键词绝密原文内容', { secrecy: 3 })
    for (const it of [low, high, secret]) s.save(it)
    s.close()

    const res = await h.get('/library', '?size=20&floor=basement&q=' + encodeURIComponent('量子隧穿'))
    assert.equal(res.json.ok, true)
    assert.ok(res.json.list.length >= 1)
    assert.ok(res.json.list.every((it) => it.floor === 'basement'), '知识库条目不能混进下潜搜索')
    assert.equal(res.json.list.some((it) => it.id === high.id), false)
    const row = res.json.list.find((it) => it.id === low.id)
    assert.equal(row.floorName, '储藏室')

    const sec = await h.get('/library', '?size=20&floor=basement&q=' + encodeURIComponent('机密关键词'))
    const secRow = sec.json.list.find((it) => it.id === secret.id)
    assert.ok(secRow, 'L3 条目能被搜到标题/占位，但不能泄露原文')
    assert.equal(secRow.masked, true)
    assert.equal(String(secRow.text).includes('绝密原文内容'), false)
  } finally { h.dispose() }
})

test('面板源：宫殿提供下潜搜索、写回确认、失效、撤销，并有明确的底层低可信提示', () => {
  const src = readFileSync(new URL('../client/parts/palace.js', import.meta.url), 'utf8')
  for (const s of ['下潜搜索', '底层·仅供参考，不保证相关', '写回确认', '标记失效', '撤销', '提升一层', '降低一层', '固定顶层', '沉到底层']) {
    assert.ok(src.includes(s), `宫殿应包含「${s}」`)
  }
  assert.ok(src.includes("api.mutate('/audit/undo'"), '撤销走 /audit/undo')
  assert.ok(src.includes("floor=basement&q='"), '下潜搜索只查储藏室')
  assert.equal(src.includes('window.confirm'), false, '撤销不用阻塞式 confirm')
})
