// 实时语义抽取：假抽取器只验证管线（文本范围、置信分流、查重、开关、异常隔离），不依赖真实模型。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'
import { createAutoCapture } from '../src/autocapture.js'

const CWD = 'D:/__starmap_auto_llm_test__'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeCtx() {
  const subs = []
  return {
    subs,
    emit(name, ...args) { for (const s of subs) if (s.name === name) s.cb(...args) },
    effect(fn) { return fn() },
    on(name, cb) { subs.push({ name, cb }); return () => {} },
  }
}

const userMsg = (text, seq = 1, time = Date.now()) => ({
  type: 'user/message', seq, time,
  data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
})
const assistantMsg = (text, seq = 2, time = Date.now()) => ({
  type: 'assistant/message', seq, time,
  data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'SECRET_REASONING' }, { type: 'tool-call', toolName: 'secret_tool' }, { type: 'text', text }] } },
})

const CANDS = [
  { text: '用户正在开发 asset-warning-system 停车场平台，技术栈为 Spring Boot + Vue3。', region: 'knowledge', topics: ['asset-warning-system', '项目技术栈'], scope: 'project', tier: '重要', secrecy: 1, importance: 0.75, confidence: 0.86, evidenceQuote: 'asset-warning-system', sourceSeq: 1 },
  { text: '用户明确要求停车场平台不要迁移到 React，原因是测试不足、风险太大。', region: 'core', topics: ['asset-warning-system', '技术选型'], scope: 'project', tier: '永久', secrecy: 1, importance: 0.9, confidence: 0.92, evidenceQuote: '不要迁移 React', sourceSeq: 2 },
  { text: '用户可能偏好极简风格的界面。', region: 'person', topics: ['界面偏好'], scope: 'global', tier: '小事', secrecy: 1, importance: 0.35, confidence: 0.3 },
]

test('turn/end 后由语义抽取直收高置信、低置信进收件箱，重复只合并且不算召回', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  store.setJson('inbox', [])
  const ctx = makeCtx()
  const cfg = { autoCapture: true, defaultSecrecy: 1, llmAcceptThreshold: 0.4 }
  const calls = []
  const extractor = { async extract(req) { calls.push(req); return { memories: CANDS, resolved: { provider: 'fake-provider', model: 'fake-model' } } } }
  const ac = createAutoCapture({ ctx, getStore: () => store, cfg, extractor })
  const session = { id: 'sess-auto-llm-1', meta: { cwd: 'D:/proj/demo', title: '停车场告警平台' } }

  ctx.emit('session/event', session, userMsg('我在做 asset-warning-system，用 Spring Boot + Vue3。<system-reminder>技能注入不该发送</system-reminder>', 1))
  ctx.emit('session/event', session, assistantMsg('最终答复：建议保留现有技术栈。', 2))
  ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(store.all().length, 0, '未 flush 前不阻塞、不入库')
  const first = await ac.flushAll()
  assert.equal(first.length, 1)
  assert.equal(calls.length, 1, '一轮只调用一次语义抽取')
  assert.ok(calls[0].transcript.includes('我在做 asset-warning-system'))
  assert.ok(calls[0].transcript.includes('最终答复：建议保留现有技术栈'))
  assert.ok(!calls[0].transcript.includes('SECRET_REASONING'), '思维链不送给模型')
  assert.ok(!calls[0].transcript.includes('secret_tool'), '工具调用不送给模型')
  assert.ok(!calls[0].transcript.includes('技能注入不该发送'), 'system-reminder 被清洗')

  const items = store.all()
  assert.equal(items.length, 2, '两条高置信正式入库，一条低置信只进收件箱')
  assert.ok(items.every((it) => it.source === 'auto' && it.stamp.by === 'llm'))
  assert.ok(items.every((it) => it.lastHit === 0 && it.hits === 0), '抽取入库不算召回使用')
  assert.ok(items.some((it) => it.text.includes('alert') === false && it.text.includes('asset-warning-system')))
  assert.ok(items.every((it) => it.evidence?.[0]?.sessionId === 'sess-auto-llm-1'))
  assert.ok(items.every((it) => it.extractor.model === 'fake-model'))
  const inbox = store.getJson('inbox', [])
  assert.equal(inbox.filter((c) => c.status === 'pending').length, 1)
  assert.match(inbox[0].item.text, /极简风格/)

  const stats = ac.stats()
  assert.equal(stats.turns, 1)
  assert.equal(stats.captured, 2)
  assert.equal(stats.pending, 1)

  // 同一轮再来一次：新条目全部查重合并，不新增、不虚增命中
  const before = store.all().length
  ctx.emit('session/event', session, userMsg('重复的一轮', 3))
  ctx.emit('session/event', session, { type: 'turn/end' })
  await ac.flushAll()
  assert.equal(store.all().length, before, '重复内容只合并')
  assert.ok(ac.stats().merged >= 2)
  assert.ok(store.all().every((it) => it.lastHit === 0 && it.hits === 0))
})

test('开关关闭时不调用模型、不入库', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const ctx = makeCtx()
  let calls = 0
  const extractor = { async extract() { calls++; return { memories: CANDS } } }
  createAutoCapture({ ctx, getStore: () => store, cfg: { autoCapture: false, defaultSecrecy: 1 }, extractor })
  const session = { id: 'sess-auto-llm-2', meta: { cwd: 'D:/proj/demo' } }
  ctx.emit('session/event', session, userMsg('我在用 Vue3 做后台'))
  ctx.emit('session/event', session, { type: 'turn/end' })
  await wait(30)
  assert.equal(calls, 0)
  assert.equal(store.all().length, 0)
})

test('陪聊会话（QQ 聊天）整段跳过', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const ctx = makeCtx()
  let calls = 0
  const extractor = { async extract() { calls++; return { memories: CANDS } } }
  createAutoCapture({ ctx, getStore: () => store, cfg: { autoCapture: true, defaultSecrecy: 1 }, extractor })
  const session = { id: 'sess-auto-llm-3', meta: { cwd: 'C:\\Users\\wen13\\Aurabot\\qq-chats' } }
  ctx.emit('session/event', session, userMsg('我在做 asset-warning-system，用 Spring Boot'))
  ctx.emit('session/event', session, { type: 'turn/end' })
  await wait(30)
  assert.equal(calls, 0)
  assert.equal(store.all().length, 0)
})

test('assistant/message 在没有用户消息时被忽略', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const ctx = makeCtx()
  let calls = 0
  const extractor = { async extract() { calls++; return { memories: CANDS } } }
  createAutoCapture({ ctx, getStore: () => store, cfg: { autoCapture: true, defaultSecrecy: 1 }, extractor })
  const session = { id: 'sess-auto-llm-4', meta: { cwd: 'D:/proj/demo2' } }
  ctx.emit('session/event', session, assistantMsg('结论是这台机器上没有本地 TTS 服务，所以启动不了。'))
  ctx.emit('session/event', session, { type: 'turn/end' })
  await wait(30)
  assert.equal(calls, 0)
  assert.equal(store.all().length, 0)
})

test('模型调用失败只计数不抛出，后续轮次仍能继续', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const ctx = makeCtx()
  let calls = 0
  const extractor = { async extract() { calls++; if (calls === 1) throw new Error('模拟模型超时'); return { memories: [CANDS[0]] } } }
  const logs = []
  const ac = createAutoCapture({ ctx, getStore: () => store, cfg: { autoCapture: true, defaultSecrecy: 1 }, extractor, log: (m) => logs.push(m) })
  const session = { id: 'sess-auto-llm-5', meta: { cwd: 'D:/proj/demo' } }
  ctx.emit('session/event', session, userMsg('第一轮'))
  ctx.emit('session/event', session, { type: 'turn/end' })
  await ac.flushAll()
  assert.equal(store.all().length, 0)
  assert.equal(ac.stats().failed, 1)
  assert.ok(logs.some((m) => m.includes('模拟模型超时')))
  ctx.emit('session/event', session, userMsg('第二轮', 3))
  ctx.emit('session/event', session, { type: 'turn/end' })
  await ac.flushAll()
  assert.equal(store.all().length, 1)
})
