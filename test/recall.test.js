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

test('一个词都不沾的噪声挤不进召回榜', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const strong = seed(store, '项目技术选型用 Spring Boot 加 Vue3，前后端分离', { importance: 0.9 })
  // 只共享「技术/术选」之类 bigram，一个整词都不沾
  const noisy = seed(store, '这家公司的技术栈很杂，选来选去没定', { importance: 1 })

  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => CWD, cfg: { defaultSecrecy: 1 } })
  const hit = await tools.registry.get('memory_recall').execute({ query: '项目 技术选型' })

  const ids = hit.items.map((x) => x.id)
  assert.ok(ids.includes(strong.id), '强匹配应该在榜上')
  assert.ok(!ids.includes(noisy.id), '零整词命中的不许进榜')
  assert.doesNotMatch(hit.text, /宽松匹配/, '本轮没有补宽松条目')
})

test('沾了一个真词但没到门槛的，排在强命中后面并标 [宽松]', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  // 「技术选型」整词命中 → 直接进榜
  seed(store, '项目技术选型用 Spring Boot 加 Vue3')
  // 只沾「项目」这一个词：不够强，但确实沾边，补在最后并标记
  const half = seed(store, '这个项目挺好的，慢慢做', { importance: 1 })
  // 一个词都不沾的噪声：绝不补
  const noise = seed(store, '今天天气不错，出去走走', { importance: 1 })

  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => CWD, cfg: { defaultSecrecy: 1 } })
  const hit = await tools.registry.get('memory_recall').execute({ query: '项目 技术选型' })
  const ids = hit.items.map((x) => x.id)
  assert.ok(ids.includes(half.id), '沾一个词的应该作为宽松匹配补进来')
  assert.ok(!ids.includes(noise.id), '零命中的不许补')
  assert.match(hit.text, /宽松匹配/, '补了宽松条目就要说明')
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

test('一条强匹配都没有时宽松兜底，但只兜真正沾边的', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  // 三个查询词里沾一个（「项目」），没到强匹配门槛
  seed(store, '这个项目挺好的，慢慢做', { importance: 1 })
  // 完全不沾边
  seed(store, '今天天气不错，出去走走', { importance: 1 })

  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => CWD, cfg: { defaultSecrecy: 1 } })
  const hit = await tools.registry.get('memory_recall').execute({ query: '项目 技术选型 架构' })
  assert.ok(hit.items.length >= 1, '兜底应该给出那条沾边的')
  assert.equal(hit.items.length, 1, '完全不沾边的不许进兜底')
  assert.match(hit.text, /宽松匹配/, '要明确告诉模型这批不可靠')
  assert.ok(hit.items.every((x) => x.coverage <= 0.34 + 1e-9), '兜底条目的覆盖率不会到强匹配档')

  // 一个词都不沾：宁可空，也不要塞一堆无关的
  const empty = await tools.registry.get('memory_recall').execute({ query: '量子力学 薛定谔方程' })
  assert.equal(empty.items.length, 0, '零相关时应该返回空')
  assert.match(empty.text, /没有/)
})

test('休眠的低价值条目不自动召回，人工唤醒后恢复可召回', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const slept = seed(store, '出站节流器把请求扣住 470 秒，所以免费网关返回 429', { dormantDays: 20 })
  assert.ok(store.get(slept.id).dormantAt > 0, '前置：应该处于休眠')

  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => CWD, cfg: { defaultSecrecy: 1 } })
  const recall = tools.registry.get('memory_recall')
  const hit = await recall.execute({ query: '出站节流器 429' })
  assert.ok(!hit.items.some((x) => x.id === slept.id), '已休眠的低价值条目不再自动占召回预算')
  assert.ok(store.get(slept.id).dormantAt > 0, '只读召回不会唤醒')
  assert.equal(store.get(slept.id).hits || 0, 0, '召回不计使用')
  await tools.registry.get('memory_forget').execute({ id: slept.id, restore: true })
  const again = await recall.execute({ query: '出站节流器 429' })
  assert.ok(again.items.some((x) => x.id === slept.id), '唤醒后恢复可召回')
  assert.equal(store.get(slept.id).hits || 0, 0, '唤醒本身也不虚增使用')
})

test('按锚点里的项目名能召回', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const item = seed(store, '主管理员字段按园区隔离权限')
  store.save({ ...store.get(item.id), context: 'youting · 主管理员字段' })

  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => CWD, cfg: { defaultSecrecy: 1 } })
  const hit = await tools.registry.get('memory_recall').execute({ query: 'youting' })
  assert.ok(hit.items.some((x) => x.id === item.id))
  assert.equal(hit.items[0].context, 'youting · 主管理员字段')
})
