// 自动抽取（M1.2）单测：假 ctx 发事件，验证节流、去重、陪聊跳过、开关生效。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'
import { createAutoCapture } from '../src/autocapture.js'

const CWD = 'D:/__starmap_auto_test__'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeCtx() {
  const subs = []
  return {
    subs,
    emit(name, ...args) {
      for (const s of subs) if (s.name === name) s.cb(...args)
    },
    effect(fn) { return fn() },
    on(name, cb) { subs.push({ name, cb }); return () => {} },
  }
}

const userMsg = (text, time = Date.now()) => ({
  type: 'user/message',
  seq: 1,
  time,
  data: { content: [{ type: 'text', text }], source: { kind: 'user' } },
})
const assistantMsg = (text, time = Date.now()) => ({
  type: 'assistant/message',
  seq: 2,
  time,
  data: { content: [{ type: 'text', text }] },
})

test('turn/end 后自动入库，并节流合并同轮多条', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const ctx = makeCtx()
  const cfg = { autoCapture: true, defaultSecrecy: 1 }
  const ac = createAutoCapture({ ctx, getStore: () => store, cfg })
  const session = { id: 'sess-auto-1', meta: { cwd: 'D:/proj/demo' } }

  ctx.emit('session/event', session, userMsg('我在做 asset-warning-system，用 Spring Boot + Vue3'))
  ctx.emit('session/event', session, userMsg('记住：停车场平台不要再迁移 React'))
  ctx.emit('session/event', session, {
    type: 'assistant/message',
    time: Date.now(),
    data: { content: [{ type: 'text', text: '结论是这套方案的核心问题在于会话没有加载到插件，所以模型选择器里看不到。' }] },
  })
  ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })

  assert.equal(store.all().length, 0, '防抖期间不该入库')
  await wait(1750)

  const items = store.all()
  assert.ok(items.length >= 2, `应至少入库 2 条，实际 ${items.length}`)
  assert.ok(items.every((it) => it.source === 'auto'), '来源应为 auto')
  assert.ok(items.some((it) => it.text.includes('asset-warning-system')))
  assert.ok(items.some((it) => it.text.includes('停车')))

  const stats = ac.stats()
  assert.ok(stats.captured >= 2)
  assert.equal(stats.turns, 1)

  // 同一句话再来一次：只合并，不新增
  const before = store.all().length
  ctx.emit('session/event', session, userMsg('我在做 asset-warning-system，用 Spring Boot + Vue3'))
  ctx.emit('session/event', session, { type: 'turn/end' })
  await wait(1750)
  assert.equal(store.all().length, before, '重复句应合并而不是新增')
  assert.ok(ac.stats().merged >= 1)
})

test('开关关闭时不入库', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const ctx = makeCtx()
  const cfg = { autoCapture: false, defaultSecrecy: 1 }
  createAutoCapture({ ctx, getStore: () => store, cfg })
  const session = { id: 'sess-auto-2', meta: { cwd: 'D:/proj/demo' } }

  ctx.emit('session/event', session, userMsg('我在用 Vue3 做后台，组件库选的 Element Plus'))
  ctx.emit('session/event', session, { type: 'turn/end' })
  await wait(1750)
  assert.equal(store.all().length, 0)
})

test('陪聊会话（QQ 聊天）整段跳过', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const ctx = makeCtx()
  const cfg = { autoCapture: true, defaultSecrecy: 1 }
  createAutoCapture({ ctx, getStore: () => store, cfg })
  const session = { id: 'sess-auto-3', meta: { cwd: 'C:\\Users\\demo\\aurabot\\qq-chats' } }

  ctx.emit('session/event', session, userMsg('我在做 asset-warning-system，用 Spring Boot'))
  ctx.emit('session/event', session, { type: 'turn/end' })
  await wait(1750)
  assert.equal(store.all().length, 0, '陪聊会话不该自动记')
})

test('assistant/message 在没有用户消息时被忽略', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const ctx = makeCtx()
  const cfg = { autoCapture: true, defaultSecrecy: 1 }
  createAutoCapture({ ctx, getStore: () => store, cfg })
  const session = { id: 'sess-auto-4', meta: { cwd: 'D:/proj/demo2' } }

  ctx.emit('session/event', session, assistantMsg('结论是这台机器上没有本地 TTS 服务，所以启动不了。'))
  ctx.emit('session/event', session, { type: 'turn/end' })
  await wait(1750)
  assert.equal(store.all().length, 0)
})
