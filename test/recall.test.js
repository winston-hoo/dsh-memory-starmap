// P1 召回门槛单测：弱匹配不许挤进榜，强匹配不受影响，休眠的强命中会被唤醒。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'
import { registerTools } from '../src/tools.js'
import { makeItem } from '../src/item.js'
import { classify } from '../src/classify.js'

const CWD = 'D:/__starmap_recall_test__'

function makeTools() {
  const registry = new Map()
  return {
    registry,
    register(def) { registry.set(def.name, def); return () => registry.delete(def.name) },
    unregister() {},
  }
}

function seed(store, text, { importance = 0.5, ageDays = 0, dormantDays = 0, tags = [] } = {}) {
  const at = Date.now() - ageDays * 86400000
  const grade = classify(text, { sessionSecrecy: 1, cwd: CWD })
  const item = makeItem(text, { grade: { ...grade, tags: tags.length ? tags : grade.tags }, at, cwd: CWD })
  item.importance = importance
  item.lastHit = at
  if (dormantDays) item.dormantAt = Date.now() - dormantDays * 86400000
  store.save(item)
  return item
}

test('弱匹配（只沾一个 bigram）不进入召回榜', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const strong = seed(store, '项目技术选型用 Spring Boot 加 Vue3，前后端分离', { importance: 0.9 })
  // 只共享「项目」两个字的句子，之前靠亮度能挤进榜
  const noisy = seed(store, '这个项目挺好的，慢慢做', { importance: 1 })

  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => CWD, cfg: { defaultSecrecy: 1 } })
  const hit = await tools.registry.get('memory_recall').execute({ query: '项目 技术选型' })

  const ids = hit.items.map((x) => x.id)
  assert.ok(ids.includes(strong.id), '强匹配应该在榜上')
  assert.ok(!ids.includes(noisy.id), '弱匹配不该进榜')
  assert.doesNotMatch(hit.text, /宽松匹配/)
})

test('强匹配排序在弱匹配之前', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const a = seed(store, '召回排序按关键词命中率加权，弱匹配会被门槛拦掉')
  seed(store, '这周五要开会', { importance: 1 })

  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => CWD, cfg: { defaultSecrecy: 1 } })
  const hit = await tools.registry.get('memory_recall').execute({ query: '召回 关键词 命中率' })
  assert.equal(hit.items[0]?.id, a.id)
})

test('一条强匹配都没有时才宽松兜底，并标明', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  seed(store, '这个项目挺好的，慢慢做', { importance: 1 })

  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => CWD, cfg: { defaultSecrecy: 1 } })
  const hit = await tools.registry.get('memory_recall').execute({ query: '项目 技术选型' })
  assert.ok(hit.items.length >= 1, '兜底应该给出条目')
  assert.match(hit.text, /宽松匹配/, '要明确告诉模型这批不可靠')
})

test('休眠的条目强命中时被召回并唤醒', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const slept = seed(store, '出站节流器把请求扣住 470 秒，所以免费网关返回 429', { dormantDays: 20 })
  assert.ok(store.get(slept.id).dormantAt > 0, '前置：应该处于休眠')

  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => CWD, cfg: { defaultSecrecy: 1 } })
  const hit = await tools.registry.get('memory_recall').execute({ query: '出站节流器 429' })
  assert.ok(hit.items.some((x) => x.id === slept.id), '强命中的休眠条目应该被捞回来')
  assert.equal(store.get(slept.id).dormantAt, undefined, '召回即唤醒')
  assert.ok(store.get(slept.id).hits >= 1, '命中计数要加')
})

test('按锚点里的项目名能召回', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const item = seed(store, '主账号字段按园区隔离权限')
  store.save({ ...store.get(item.id), context: 'acme-admin · 主账号字段' })

  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => CWD, cfg: { defaultSecrecy: 1 } })
  const hit = await tools.registry.get('memory_recall').execute({ query: 'acme-admin' })
  assert.ok(hit.items.some((x) => x.id === item.id))
  assert.equal(hit.items[0].context, 'acme-admin · 主账号字段')
})
