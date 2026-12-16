// 宿主集成回归：不启动桌面应用，直接走 apply() 注册的工具与 HTTP 路由。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { apply } from '../src/host.js'
import { openStore } from '../src/store.js'
import { classify } from '../src/classify.js'
import { makeItem } from '../src/item.js'
import { enqueueCandidate } from '../src/inbox.js'

const CWD = 'D:/__starmap_host_integration__'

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

test('宿主工具与面板 API 全链路：写入、只读召回、人工采用、收件箱审核、星图', async () => {
  const seed = openStore(CWD)
  seed.replaceAll([])
  seed.setJson('inbox', [])
  seed.setLayout(null)
  seed.close()

  const defs = new Map()
  const routes = new Map()
  const disposers = []
  const tools = {
    register(def) { defs.set(def.name, def); return () => defs.delete(def.name) },
    get(name) { return defs.get(name) },
  }
  const prompts = []
  const services = new Map([
    ['workspace', { cwd: CWD }],
    ['tools', tools],
    ['systemPrompt', { section(entry) { prompts.push(entry); return () => {} } }],
  ])
  const ctx = {
    get(key) { return services.get(key) },
    effect(run) { const off = run(); if (typeof off === 'function') disposers.push(off) },
    on() { return () => {} },
    webServer: {
      register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
    },
  }

  apply(ctx, { autoCapture: false, sweepEnabled: false, cloudExtract: false })
  try {
    for (const toolName of ['memory', 'memory_write', 'memory_recall', 'memory_forget']) {
      assert.ok(defs.has(toolName), `应注册工具 ${toolName}`)
    }
    assert.equal(prompts.length, 1)
    const api = (path) => routes.get('/starmap/api' + path)
    const get = (path, query = '') => responseReader(api(path), { url: '/starmap/api' + path + query })
    const post = (path, body) => responseReader(api(path), { method: 'POST', body })

    const state = await get('/state')
    assert.equal(state.status, 200)
    assert.equal(state.json.ok, true)
    assert.equal(state.json.tools, true)
    assert.deepEqual(state.json.toolNames, ['memory', 'memory_write', 'memory_recall', 'memory_forget'])
    assert.equal(state.json.store.total, 0)
    assert.equal(state.json.inbox, 0)

    const memory = defs.get('memory')
    const written = await memory.execute({
      action: 'write',
      text: '记住：星图发布前必须完成全量回归测试，并保留失败与修复记录。',
      topics: ['发布流程', '测试'],
      importance: 0.86,
    }, {})
    assert.equal(written.ok, true)
    assert.equal(written.duplicate, false)
    const firstId = written.id

    const first = await get('/memory/get', `?id=${encodeURIComponent(firstId)}`)
    assert.equal(first.json.item.text.includes('全量回归测试'), true)
    assert.equal(first.json.item.scope.kind, 'project', '缺省应归当前项目作用域')
    assert.equal(first.json.item.scope.cwd, CWD)
    assert.equal(first.json.item.hits || 0, 0)
    assert.ok(first.json.item.topics.includes('发布流程'))

    // 召回只读，浏览详情也不应累加使用次数。
    const recalled = await memory.execute({ action: 'recall', query: '发布前全量回归测试' }, {})
    assert.equal(recalled.ok, true)
    assert.ok(recalled.items.some((it) => it.id === firstId))
    const afterRecall = await get('/memory/get', `?id=${encodeURIComponent(firstId)}`)
    assert.equal(afterRecall.json.item.hits || 0, 0)
    assert.equal(afterRecall.json.item.lastHit || 0, 0)

    const used = await memory.execute({ action: 'used', ids: [firstId], query: '发布前全量回归测试' }, {})
    assert.deepEqual(used.updated, [firstId])
    const afterUsed = await get('/memory/get', `?id=${encodeURIComponent(firstId)}`)
    assert.equal(afterUsed.json.item.hits, 1)
    assert.ok(afterUsed.json.item.lastHit > 0)

    // 另开连接写入两条自动捕获候选；其中一条通过模型 inbox accept，另一条走面板 reject。
    const ext = openStore(CWD)
    const makeCandidate = (text) => makeItem(text, {
      grade: classify(text, { cwd: CWD }),
      cwd: CWD,
      source: 'session',
      by: 'user',
      confidence: 0.62,
      evidence: [{ kind: 'turn', at: Date.now(), excerpt: text.slice(0, 40) }],
    })
    const acceptItem = makeCandidate('用户约定：每次交付插件更新前都要附上可以复现的验证步骤和结果。')
    const rejectItem = makeCandidate('用户提到：明天下午三点要去楼下取快递，顺便买瓶水。')
    const acceptRec = enqueueCandidate(ext, acceptItem, { confidence: 0.62, reasons: ['用户明确的长期约定'] })
    const rejectRec = enqueueCandidate(ext, rejectItem, { confidence: 0.55, reasons: ['可能只是一次性安排'] })
    // openStore 对同一目录返回同一实例，这里是宿主正在用的连接，交给 disposer 关闭。

    const inbox = await get('/inbox', '?status=pending')
    assert.equal(inbox.json.ok, true, JSON.stringify(inbox.json))
    assert.equal(inbox.json.count, 2)
    assert.ok(inbox.json.list.some((c) => c.id === acceptRec.id))

    const accepted = await memory.execute({ action: 'inbox', mode: 'accept', id: acceptRec.id }, {})
    assert.equal(accepted.ok, true, JSON.stringify(accepted))
    assert.equal(accepted.item.text, acceptItem.text, 'accept 时未提供的字段不得被 undefined 覆盖')
    assert.equal(accepted.item.scope.cwd, CWD)
    const acceptedDetail = await get('/memory/get', `?id=${encodeURIComponent(acceptItem.id)}`)
    assert.equal(acceptedDetail.json.ok, true)
    assert.equal(acceptedDetail.json.item.text, acceptItem.text)
    assert.equal(acceptedDetail.json.item.confidence, 1)

    const rejected = await post('/inbox/review', { id: rejectRec.id, action: 'reject', reason: '一次性安排，不留长期记忆' })
    assert.equal(rejected.json.ok, true)
    assert.equal(rejected.json.status, 'rejected')
    const rejectedDetail = await get('/memory/get', `?id=${encodeURIComponent(rejectItem.id)}`)
    assert.equal(rejectedDetail.json.ok, false)

    const graph = await get('/graph')
    assert.equal(graph.status, 200)
    assert.equal(graph.json.ok, true)
    assert.equal(graph.json.stars.length, 2)
    assert.ok(graph.json.stars.every((star) => star.id && star.text))
    assert.equal(graph.json.library.total, 2)
    assert.equal(graph.json.inboxCount, 0)
    assert.ok(graph.json.layout && typeof graph.json.layout === 'object')

    const exported = await get('/export')
    assert.equal(exported.json.ok, true)
    assert.equal(exported.json.items.length, 2)
    assert.ok(exported.json.items.every((it) => it.stamp?.hash))

    const audit = await get('/audit', '?limit=100')
    const kinds = audit.json.list.map((row) => row.kind)
    for (const kind of ['tool-write', 'recall', 'usage', 'inbox-accept']) assert.ok(kinds.includes(kind), `审计应记录 ${kind}`)

    // 非本机来源必须被拒，API 不应把数据暴露给远端。
    const forbidden = await new Promise((resolve, reject) => {
      const req = Readable.from([])
      req.method = 'GET'; req.url = '/starmap/api/state'; req.headers = {}; req.socket = { remoteAddress: '192.0.2.10' }
      api('/state').handler(req, { writeHead(code) { this.code = code }, end(text) { try { resolve({ status: this.code, json: JSON.parse(text) }) } catch (e) { reject(e) } } })
    })
    assert.equal(forbidden.status, 403)
    assert.equal(forbidden.json.ok, false)
  } finally {
    for (const off of disposers.reverse()) { try { off() } catch {} }
  }
})
