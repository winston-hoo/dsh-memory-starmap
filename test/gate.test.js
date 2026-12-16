// 历史补扫与实时捕获必须共用写入闸门：高置信直收、模糊待审、独白丢弃。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'
import { makeItem } from '../src/item.js'
import { assessCandidate } from '../src/inbox.js'
import { admitCandidate } from '../src/gate.js'

const CWD = 'D:/__starmap_gate_test__'
const cand = (text, source = 'session') => makeItem(text, { source, by: 'rule' })

test('统一闸门：明确长期事实直收，模糊自述与助手结论只进收件箱，寒暄/过程独白丢弃', () => {
  const store = openStore(CWD)
  store.replaceAll([])
  store.setJson('inbox', [])

  const strong = cand('记住：停车场平台不要迁移 React，测试不足的风险太大', 'session')
  const a1 = admitCandidate(store, strong, { role: 'user' })
  assert.equal(a1.status, 'added')
  assert.ok(strong.confidence >= 0.85)
  assert.equal(store.all().length, 1)

  const weak = cand('我在做 asset-warning-system，用 Spring Boot + Vue3', 'session')
  const a2 = admitCandidate(store, weak, { role: 'user' })
  assert.equal(a2.status, 'pending', `模糊自述不应直收（置信度 ${a2.assessment.confidence}）`)
  assert.ok(a2.assessment.confidence < 0.85)

  const assistant = cand('结论是这套方案的核心问题在于会话没有加载到插件，所以模型选择器里看不到。', 'assistant')
  const a3 = admitCandidate(store, assistant, { role: 'assistant' })
  assert.equal(a3.status, 'pending', '助手结论最多中置信，必须人工确认')
  assert.ok(a3.assessment.confidence < 0.85)

  const chatter = cand('好的，收到，这就去处理。', 'assistant')
  assert.equal(admitCandidate(store, chatter, { role: 'assistant' }).status, 'skipped')
  const process = cand('让我先检查一下当前的运行日志再继续排查问题', 'assistant')
  assert.equal(admitCandidate(store, process, { role: 'assistant' }).status, 'skipped')

  assert.equal(store.all().length, 1, '只有明确长期事实进入星图')
  const pending = store.getJson('inbox', []).filter((c) => c.status === 'pending')
  assert.equal(pending.length, 2, '两条合格但未确认的候选留在收件箱')
  assert.ok(assessCandidate(weak.text, 'user').eligible)
})

test('统一闸门：历史补扫用 threshold=2 时，再明确的旧文本也只进收件箱', () => {
  const store = openStore(CWD)
  store.replaceAll([])
  store.setJson('inbox', [])
  const oldRule = cand('记住：停车场平台不要迁移 React，测试不足的风险太大', 'session')
  const outcome = admitCandidate(store, oldRule, { role: 'user', threshold: 2 })
  assert.equal(outcome.status, 'pending', '历史任务提示可能是一次性的，不能直接长期化')
  assert.equal(store.all().length, 0)
  assert.equal(store.getJson('inbox', []).filter((c) => c.status === 'pending').length, 1)
})

test('统一闸门：重复句不重复入库，重复候选中转不重复投递', () => {
  const store = openStore(CWD)
  store.replaceAll([])
  store.setJson('inbox', [])
  const text = '记住：以后所有星图查询都默认排除机密条目并且保留来源证据'
  const first = cand(text)
  assert.equal(admitCandidate(store, first, { role: 'user' }).status, 'added')
  assert.equal(admitCandidate(store, cand(text), { role: 'user' }).status, 'existing')

  const weakText = '我昨天在测试环境看到一次奇怪的性能波动，大概发生在晚上'
  assert.equal(admitCandidate(store, cand(weakText), { role: 'user' }).status, 'pending')
  assert.equal(admitCandidate(store, cand(weakText), { role: 'user' }).status, 'pending-duplicate')
  assert.equal(store.all().length, 1)
  assert.equal(store.getJson('inbox', []).filter((c) => c.status === 'pending').length, 1)
})
