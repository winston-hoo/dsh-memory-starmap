// LLM 语义蒸馏：模型文本解析、真实消息块范围、分块、断点续跑、失败可见、预览不写库、取消。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { openStore } from '../src/store.js'
import {
  cleanConversationText, messageText, parseModelJson, normalizeMemories, normalizeOrganizeResults, createLlmExtractor,
} from '../src/llm.js'
import {
  splitLongText, conversationMessages, chunkConversation, buildMemoryFromCandidate,
  retireLegacyCandidates, createDistiller,
} from '../src/distill.js'
import { enqueueCandidate, listCandidates } from '../src/inbox.js'
import { makeItem } from '../src/item.js'
import { mergeInto, rewriteOf } from '../src/dedup.js'

const ROOT = mkdtempSync(join(tmpdir(), 'starmap-distill-test-'))
process.on('exit', () => { try { rmSync(ROOT, { recursive: true, force: true }) } catch {} })
const freshStore = (name) => { const s = openStore(join(ROOT, name)); s.replaceAll([]); s.setJson('inbox', []); s.setJson('distillProgress.v1', null); s.setJson('distillStatus.v1', null); return s }

test('解析模型 JSON：围栏、前后夹杂文字、非法输出显式报错', () => {
  assert.deepEqual(parseModelJson('```json\n{"memories":[{"text":"a"}]}\n```'), { memories: [{ text: 'a' }] })
  assert.deepEqual(parseModelJson('分析完成：\n{"memories":[]}\n以上。'), { memories: [] })
  assert.deepEqual(normalizeMemories({ memories: [{ text: 'x' }] }).length, 1)
  assert.deepEqual(normalizeMemories([{ text: 'x' }]).length, 1)
  assert.throws(() => normalizeMemories({ foo: 1 }), /memories/)
  assert.throws(() => parseModelJson('完全不是 JSON'), /合法 JSON/)
})

test('消息只取最终文本块：不含思维链、工具调用、系统提醒', () => {
  const user = { type: 'user/message', seq: 1, data: { role: 'user', content: [{ type: 'text', text: '真实问题<system-reminder>技能注入</system-reminder>' }], source: { kind: 'user' } } }
  const assistant = { type: 'assistant/message', seq: 2, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '隐藏思维链' }, { type: 'tool-call', toolName: 'x' }, { type: 'text', text: '最终答复' }] } } }
  assert.equal(cleanConversationText('前<system-reminder>秘密</system-reminder>后'), '前 后')
  assert.equal(messageText(user), '真实问题')
  assert.equal(messageText(assistant), '最终答复')
  assert.ok(!messageText(assistant).includes('隐藏思维链'))
  const conv = conversationMessages({ header: { id: 's', cwd: '/p/demo', createdAt: 1 }, events: [{ type: 'session/title', data: { title: '标题' } }, user, assistant] })
  assert.equal(conv.messages.length, 2)
  assert.deepEqual(conv.messages.map((m) => m.role), ['user', 'assistant'])
})

test('长消息分片与追加稳定性：新消息不会改变前面已封口分块的 id', () => {
  assert.deepEqual(splitLongText('第一段。\n第二段。', 100), ['第一段。\n第二段。'])
  const long = Array.from({ length: 30 }, (_, i) => `第${i}句说明一个具体事实。`).join('')
  assert.ok(splitLongText(long, 80).length > 2)
  const mk = (messages) => conversationMessages({ header: { id: 'stable', cwd: '/p/demo', createdAt: 1 }, events: messages })
  const base = Array.from({ length: 6 }, (_, i) => ({ type: 'user/message', seq: i + 1, time: i + 1, data: { content: [{ type: 'text', text: `事实${i}：` + '很长的一段说明内容'.repeat(12) }], source: { kind: 'user' } } }))
  const a = chunkConversation(mk(base), { maxChars: 500, maxMessageChars: 500 })
  const b = chunkConversation(mk([...base, { type: 'user/message', seq: 7, time: 7, data: { content: [{ type: 'text', text: '追加上去的新事实' }], source: { kind: 'user' } } }]), { maxChars: 500, maxMessageChars: 500 })
  assert.ok(a.length >= 2)
  assert.equal(b[0].id, a[0].id, '已封口的第一块保持稳定')
  assert.notEqual(b.at(-1).id, a.at(-1).id, '只有尾部未封口块会随追加变化')
})

test('模型语义判断优先：短句可入库、模型分区/档位/主题保留，证据定位到来源消息', () => {
  const conv = conversationMessages({
    header: { id: 's1', cwd: 'D:/proj/parking', createdAt: 100 },
    events: [
      { type: 'user/message', seq: 7, time: 200, data: { content: [{ type: 'text', text: '以后都别把停车场平台迁到 React，测试太少风险大。' }], source: { kind: 'user' } } },
      { type: 'session/title', data: { title: '技术选型讨论' } },
    ],
  })
  const [chunk] = chunkConversation(conv)
  const item = buildMemoryFromCandidate({
    text: '停车场平台不迁移到 React。', region: 'core', topics: ['技术选型', '停车平台'], scope: 'project', tier: '永久', secrecy: 0, importance: 0.95, confidence: 0.93, evidenceQuote: '别把停车场平台迁到 React', sourceSeq: 999,
  }, chunk, { resolved: { provider: 'p', model: 'm' }, cfg: { defaultSecrecy: 1 }, now: 1000, runId: 'r1' })
  assert.ok(item)
  assert.equal(item.region, 'core')
  assert.equal(item.tier, 0)
  assert.equal(item.secrecy, 1, '不因模型标 0 绕过密级兜底')
  assert.ok(item.topics.includes('技术选型'))
  assert.equal(item.turnSeq, 7, '非法 sourceSeq 时按引文匹配实际消息')
  assert.equal(item.evidence[0].sessionId, 's1')
  assert.equal(item.evidence[0].excerpt, '别把停车场平台迁到 React', '提供且真实存在于原文的摘录被保留')
  const forged = buildMemoryFromCandidate({ text: '用户不吃香菜。', evidenceQuote: '这句话原文里没有', sourceSeq: 7, confidence: 0.9 }, chunk, { resolved: { provider: 'p', model: 'm' }, cfg: {}, now: 1000 })
  assert.equal(forged.evidence[0].excerpt, '以后都别把停车场平台迁到 React，测试太少风险大。', '模型改写的引文不冒充原文，回退到真实消息摘录')
  assert.equal(item.lastHit, 0)
  assert.equal(item.stamp.by, 'llm')
  assert.equal(item.extractor.model, 'm')
  assert.equal(item.source, 'llm-scan')
  assert.equal(buildMemoryFromCandidate({ text: '  ' }, chunk), null)
})

test('模型调用流：取 text-delta；max-tokens 截断后增大预算重试，忽略 reasoning', async () => {
  const seen = []
  let callNo = 0
  const llm = {
    async prepareCall(config, signal) {
      callNo++
      return {
        config: { ...config, temperature: 0 },
        async *stream(opts) {
          seen.push({ config: opts, callNo })
          if (callNo === 1) {
            yield { type: 'reasoning-delta', text: '{"bad":true}' }
            yield { type: 'finish', reason: { kind: 'max-tokens' } }
            return
          }
          yield { type: 'reasoning-delta', text: '内部思考不应进入输出' }
          yield { type: 'text-delta', text: '```json\n{"memories":[{"text":"这条来自模型","confidence":0.9}]}\n```' }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 20 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const ctx = { get: (k) => k === 'llm' ? llm : k === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'deepseek', model: 'voyager' }) } : undefined }
  const ex = createLlmExtractor({ ctx, getConfig: () => ({ llmMaxTokens: 1000, llmMaxRetries: 2, llmConcurrency: 1 }), log: () => {} })
  assert.equal(ex.describe().ready, true)
  assert.equal(ex.describe().source, 'default')
  const res = await ex.extract({ transcript: '用户：测试', sessionId: 's1' })
  assert.equal(res.attempts, 2)
  assert.equal(res.memories.length, 1)
  assert.equal(res.memories[0].text, '这条来自模型')
  assert.equal(seen[0].config.maxTokens, 1000)
  assert.equal(seen[1].config.maxTokens, 1500)
  assert.equal(seen[1].config.messages[0].role, 'user')
  assert.equal(seen[1].config.messages[0].source.kind, 'memory-starmap')
  assert.match(seen[1].config.system, /带出处的结构化摘要/)
  assert.match(seen[1].config.system, /evidenceQuote/)
  assert.match(seen[1].config.system, /contextual/)
  assert.equal(seen[1].config.purpose, 'memory-starmap-distill')
})

test('手动语义整理走独立提示词与用途，只接收结果数组，不混用对话抽取格式', async () => {
  let seen = null
  const llm = {
    async prepareCall(config, signal) {
      return {
        config: { ...config, temperature: 0 },
        async *stream(opts) {
          seen = opts
          yield { type: 'text-delta', text: '{"results":[{"id":"mem_1","action":"update","confidence":0.88,"text":"整理后的保守改写","topics":["整理"]}]}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const ctx = { get: (k) => k === 'llm' ? llm : k === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'p', model: 'm' }) } : undefined }
  const ex = createLlmExtractor({ ctx, getConfig: () => ({ llmMaxRetries: 0, llmConcurrency: 1 }), log: () => {} })
  const res = await ex.organize({ items: [{ id: 'mem_1', text: '待整理原文', topics: ['旧'], region: 'knowledge', importance: 0.3 }] })
  assert.equal(res.results.length, 1)
  assert.equal(res.results[0].action, 'update')
  assert.equal(res.resolved.model, 'm')
  assert.equal(seen.purpose, 'memory-starmap-organize')
  assert.match(seen.system, /长期记忆整理器/)
  const userText = seen.messages[0].content[0].text
  assert.match(userText, /"mem_1"/)
  assert.match(userText, /待整理原文/)
  assert.deepEqual(normalizeOrganizeResults({ results: [] }), [])
  assert.throws(() => normalizeOrganizeResults({ memories: [] }), /缺少 results 数组/)
})

test('没有默认模型或流以 error 结束时显式失败', async () => {
  const noModel = createLlmExtractor({ ctx: { get: (k) => k === 'llm' ? {} : undefined }, getConfig: () => ({}), log: () => {} })
  assert.equal(noModel.describe().ready, false)
  const llm = {
    async prepareCall(config) {
      return { config, async *stream() { yield { type: 'text-delta', text: '{"memories":[]}' }; yield { type: 'finish', reason: { kind: 'error', failure: { message: '上游拒绝' } } } } }
    },
  }
  const ctx = { get: (k) => k === 'llm' ? llm : { currentSelection: () => ({ provider: 'p', model: 'm' }) } }
  const ex = createLlmExtractor({ ctx, getConfig: () => ({ llmMaxRetries: 0 }), log: () => {} })
  await assert.rejects(() => ex.extract({ transcript: 'x', sessionId: 's' }), /上游拒绝/)
})

test('模型调用超时会中断挂起的流并显式报超时，不永久占住并发槽', async () => {
  let aborted = false
  const llm = {
    async prepareCall(config) {
      return {
        config,
        async *stream(opts) {
          await new Promise((resolve) => {
            if (opts.signal.aborted) return resolve()
            opts.signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true })
          })
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const ctx = { get: (k) => k === 'llm' ? llm : { currentSelection: () => ({ provider: 'p', model: 'm' }) } }
  const ex = createLlmExtractor({ ctx, getConfig: () => ({ llmTimeoutMs: 60, llmMaxRetries: 0 }), log: () => {} })
  await assert.rejects(() => ex.extract({ transcript: 'x', sessionId: 's' }), /超时/)
  assert.equal(aborted, true)
})

function makeHarness({ storeName, failBad = true, extractorOverride = null, cfg = {} }) {
  const store = freshStore(storeName)
  const logs = new Map()
  const meta = [
    { path: 'a://1', sessionId: 'good-a', mtime: 300 },
    { path: 'b://1', sessionId: 'good-b', mtime: 200 },
    { path: 'c://1', sessionId: 'bad-c', mtime: 100 },
  ]
  const msg = (text, seq) => ({ type: 'user/message', seq, time: 1000 + seq, data: { content: [{ type: 'text', text }], source: { kind: 'user' } } })
  const long = (marker) => `${marker}：` + '这是一个需要长期记住的详细事实。'.repeat(18)
  logs.set('a://1', { header: { id: 'good-a', cwd: 'D:/proj/alpha', createdAt: 10 }, events: [msg(long('FACT-A1'), 1), msg(long('FACT-A2'), 2), msg(long('FACT-A3'), 3)] })
  logs.set('b://1', { header: { id: 'good-b', cwd: 'D:/proj/beta', createdAt: 20 }, events: [msg(long('FACT-B1'), 1)] })
  logs.set('c://1', { header: { id: 'bad-c', cwd: 'D:/proj/bad', createdAt: 30 }, events: [msg('BAD-CHUNK 修复后会成功的会话事实', 1)] })
  const calls = []
  const extractor = extractorOverride || {
    describe: () => ({ ready: true, provider: 'fake-provider', model: 'fake-model' }),
    async extract({ transcript, sessionId, signal }) {
      calls.push({ sessionId, transcript })
      if (sessionId === 'bad-c' && failBad) throw new Error('模拟上游 500')
      if (sessionId === 'bad-c') return { memories: [{ text: '修复后会话 bad-c 的长期事实已经成功抽取。', region: 'knowledge', topics: ['测试'], confidence: 0.9 }], resolved: { provider: 'fake-provider', model: 'fake-model' } }
      const digest = createHash('sha1').update(transcript).digest('hex').slice(0, 10)
      const marker = (transcript.match(/FACT-[AB]\d/) || ['FACT-X0'])[0]
      const memories = [{ text: `会话 ${sessionId} 的长期事实 ${marker}-${digest} 需要被记住。`, region: 'knowledge', topics: ['测试主题', '蒸馏管线'], scope: 'project', tier: '重要', secrecy: 1, importance: 0.7, confidence: 0.9, evidenceQuote: marker }]
      if (sessionId === 'good-a' && marker === 'FACT-A1') memories.push({ text: `低置信候选 ${marker} 等待人工确认。`, region: 'person', topics: ['测试主题'], confidence: 0.2 })
      return { memories, resolved: { provider: 'fake-provider', model: 'fake-model' } }
    },
  }
  const baseCfg = { llmChunkChars: 700, llmMessageChars: 5000, llmConcurrency: 2, llmMaxRetries: 0, llmAcceptThreshold: 0.4, ...cfg }
  const distiller = createDistiller({
    ctx: {}, getStore: () => store, getConfig: () => baseCfg, extractor,
    listLogs: () => meta, readLog: (p) => logs.get(p), log: () => {},
  })
  return { store, distiller, calls, meta, logs }
}

test('全量蒸馏：分块抽取、进度持久、失败分块显式记录；断点续跑只重试失败块；预览/强制重扫', async () => {
  const h = makeHarness({ storeName: 'run' })
  const r = await h.distiller.start({ limit: 0 })
  assert.equal(r.ok, true)
  assert.equal(r.job.running, true)
  await h.distiller.wait()
  const st = h.distiller.status()
  assert.equal(st.phase, 'completed_with_errors')
  assert.ok(st.totalChunks >= 4, '长会话被拆成多个块')
  assert.ok(st.doneChunks >= 3)
  assert.equal(st.failedChunks, 1)
  assert.equal(st.doneChunks + st.failedChunks, st.totalChunks)
  assert.equal(st.failedSessions, 1, 'bad-c 唯一块失败 → 整个会话失败')
  assert.equal(st.added, st.doneChunks, '每个成功块一条高置信正式记忆')
  assert.equal(st.queued, 1, '低置信只进收件箱')
  assert.equal(st.model.provider, 'fake-provider')
  assert.match(st.errors[0].error, /模拟上游 500/)
  const items = h.store.all()
  assert.equal(items.length, st.added)
  assert.ok(items.every((it) => it.source === 'llm-scan' && it.stamp.by === 'llm' && it.lastHit === 0 && it.hits === 0))
  assert.ok(items.every((it) => it.sessionId !== 'bad-c'))
  assert.ok(items.some((it) => it.sessionId === 'good-a' && it.cwd === 'D:/proj/alpha' && it.context))
  assert.equal(listCandidates(h.store, 'pending').length, 1)
  const progress = h.store.getJson('distillProgress.v1', null)
  assert.equal(Object.keys(progress.chunks).length, st.doneChunks)
  assert.equal(h.store.getJson('distillStatus.v1', null).phase, 'completed_with_errors')
  assert.ok(h.store.audits(50).some((a) => (a.kind || a.action) === 'distill-chunk'))

  // 续跑：成功分块不再调用模型，只重抽 bad-c
  const store2 = freshStore('resume-real')
  const meta2 = h.meta
  const logs2 = h.logs
  let fail = true
  const calls2 = []
  const ex2 = {
    describe: () => ({ ready: true, provider: 'fake-provider', model: 'fake-model' }),
    async extract({ transcript, sessionId }) {
      calls2.push({ sessionId, transcript })
      if (sessionId === 'bad-c' && fail) throw new Error('模拟上游 500')
      if (sessionId === 'bad-c') return { memories: [{ text: '修复后会话 bad-c 的长期事实已经成功抽取。', topics: ['测试'], confidence: 0.9 }], resolved: { provider: 'fake-provider', model: 'fake-model' } }
      const marker = (transcript.match(/FACT-[AB]\d/) || ['FACT-X0'])[0]
      const digest = createHash('sha1').update(transcript).digest('hex').slice(0, 10)
      return { memories: [{ text: `会话 ${sessionId} 的长期事实 ${marker}-${digest} 需要被记住。`, topics: ['测试主题'], confidence: 0.9 }] }
    },
  }
  const d2 = createDistiller({ ctx: {}, getStore: () => store2, getConfig: () => ({ llmChunkChars: 700, llmConcurrency: 2, llmMaxRetries: 0 }), extractor: ex2, listLogs: () => meta2, readLog: (p) => logs2.get(p) })
  await d2.start({}); await d2.wait()
  const failedRun = d2.status()
  const goodChunks = failedRun.doneChunks
  assert.equal(failedRun.failedChunks, 1)
  const callsAfterFirst = calls2.length
  // 预览：只调用一个未完成块（正是失败块），但不写库、不标记完成
  const itemsBeforePreview = store2.all().length
  fail = false
  const pv = await d2.start({ dryRun: true, previewChunks: 5 })
  assert.equal(pv.ok, true)
  assert.equal(pv.sample.length, 1)
  assert.match(pv.sample[0].text, /bad-c/)
  assert.equal(store2.all().length, itemsBeforePreview, '预览不写正式记忆')
  assert.equal(Object.keys(store2.getJson('distillProgress.v1', {}).chunks).length, goodChunks, '预览不标记完成')
  // 仍失败时续跑只重试失败块
  fail = true
  await d2.start({}); await d2.wait()
  assert.equal(calls2.length - callsAfterFirst - 1, 1, '预览调用1次 + 正常续跑只调用失败块1次')
  assert.ok(calls2.slice(-1)[0].sessionId === 'bad-c')
  // 修复后第三次只抽 bad-c；其余跳过
  fail = false
  const beforeFix = calls2.length
  const r3 = await d2.start({}); assert.equal(r3.ok, true); await d2.wait()
  const final = d2.status()
  assert.equal(final.phase, 'done')
  assert.equal(final.failedChunks, 0)
  assert.equal(final.doneChunks, 1)
  assert.equal(final.skippedChunks, goodChunks)
  assert.equal(calls2.length - beforeFix, 1)
  assert.equal(calls2.at(-1).sessionId, 'bad-c')
  assert.equal(store2.all().length, itemsBeforePreview + 1)
  // 强制重扫：全部块重新调用，但只合并，不新增
  const beforeForce = calls2.length
  const countBefore = store2.all().length
  await d2.start({ force: true }); await d2.wait()
  assert.equal(calls2.length - beforeForce, final.skippedChunks + 1)
  assert.equal(store2.all().length, countBefore, '重扫结果只合并，不重复入库')
})

test('旧版规则候选只退出待审队列不删除；新语义低置信候选保留', () => {
  const store = freshStore('legacy')
  const mk = (text, by) => ({ text, stamp: { hash: 'h' + by + text.length, by }, tags: [], topics: [] })
  enqueueCandidate(store, mk('旧版无闸门自动捕获候选', 'rule'), { confidence: 0.4, reasons: ['无闸门自动捕获'] })
  enqueueCandidate(store, mk('新版模型低置信候选', 'llm'), { confidence: 0.2, reasons: ['LLM 语义抽取'] })
  const retired = retireLegacyCandidates(store)
  assert.equal(retired, 1)
  const all = listCandidates(store)
  assert.equal(all.length, 2, '记录全部保留')
  assert.equal(all.find((c) => c.item.stamp.by === 'rule').status, 'rejected')
  assert.equal(all.find((c) => c.item.stamp.by === 'llm').status, 'pending')
})

test('取消正在运行的扫描：停止后续分块并保留已成功进度', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const store = freshStore('cancel')
  let started = 0
  const extractor = {
    describe: () => ({ ready: true, provider: 'p', model: 'm' }),
    async extract({ signal }) {
      started++
      release?.()
      return await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e) }, { once: true })
      })
    },
  }
  const logs = [{ path: 'x', sessionId: 'slow', mtime: 1 }]
  const record = { header: { id: 'slow', cwd: 'D:/p/demo' }, events: [{ type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '需要等待很久的对话' }], source: { kind: 'user' } } }] }
  const d = createDistiller({ ctx: {}, getStore: () => store, getConfig: () => ({ llmConcurrency: 1, llmChunkChars: 500 }), extractor, listLogs: () => logs, readLog: () => record })
  const r = await d.start({})
  assert.equal(r.ok, true)
  await gate
  const c = d.cancel()
  assert.equal(c.ok, true)
  await d.wait()
  assert.equal(d.status().phase, 'cancelled')
  assert.equal(d.status().doneChunks, 0)
  assert.equal(store.all().length, 0)
  assert.ok(started >= 1)
})

test('进程在扫描中退出后：持久状态显示为已中断，重启可续跑而不是永远“进行中”', async () => {
  const store = freshStore('stale')
  store.setJson('distillStatus.v1', { running: true, phase: 'extracting', totalChunks: 9, doneChunks: 3, jobId: 'old' })
  const extractor = { describe: () => ({ ready: true, provider: 'p', model: 'm' }), extract: async () => ({ memories: [] }) }
  const d = createDistiller({ ctx: {}, getStore: () => store, getConfig: () => ({}), extractor, listLogs: () => [], readLog: () => null })
  const st = d.status()
  assert.equal(st.running, false)
  assert.equal(st.phase, 'interrupted')
  assert.match(st.message, /中断/)
  assert.equal(st.doneChunks, 3)
})

test('语义查重不改写否定事实、不降档、不把用户手写来源改成模型产出，也不计召回', () => {
  assert.equal(rewriteOf('用户不吃香菜', '用户吃香菜'), false, '相反极性不能合并')
  assert.equal(rewriteOf('项目数据库用 MySQL 8.0', '项目数据库用 MySQL 5.7'), false, '数字不同不能合并')
  const store = freshStore('merge-safety')
  const mk = (text, tier) => makeItem(text, {
    grade: { region: 'person', topics: ['饮食偏好'], tags: ['饮食偏好'], scope: { kind: 'global', id: 'global', label: '全局', cwd: '' }, tier, secrecy: 1, importance: 0.6, expiresAt: null },
    source: 'manual', by: 'user', now: Date.now(),
  })
  const original = mk('用户不吃香菜', 2)
  store.save(original)
  const opposite = mk('用户吃香菜', 3)
  assert.equal(mergeInto(store, opposite, { touch: false, by: 'llm', allowRewrite: false }).merged, false)
  store.save(opposite)
  assert.equal(store.all().length, 2)
  const stronger = mk('用户不吃香菜', 3)
  const merged = mergeInto(store, stronger, { touch: false, by: 'llm', allowRewrite: false })
  assert.equal(merged.merged, true)
  assert.equal(merged.item.tier, 3, '重要档覆盖一般档')
  assert.equal(merged.item.stamp.by, 'user', '手写来源保留')
  assert.equal(merged.item.hits, 0)
  assert.equal(merged.item.lastHit, 0)
})
