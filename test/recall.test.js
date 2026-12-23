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

test('宽松兜底默认关闭；显式 allowLoose 才补在强命中后面并标 [宽松匹配]', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  // 「技术选型」整词命中 → 直接进榜
  const strong = seed(store, '项目技术选型用 Spring Boot 加 Vue3')
  // 只沾「项目」这一个词：不够强，但确实沾边
  const half = seed(store, '这个项目挺好的，慢慢做', { importance: 1 })
  // 一个词都不沾的噪声：绝不补
  const noise = seed(store, '今天天气不错，出去走走', { importance: 1 })

  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => CWD, cfg: { defaultSecrecy: 1 } })
  const strict = await tools.registry.get('memory_recall').execute({ query: '项目 技术选型' })
  const strictIds = strict.items.map((x) => x.id)
  assert.ok(strictIds.includes(strong.id), '强匹配应该在榜上')
  assert.ok(!strictIds.includes(half.id), '默认不补宽松条目')
  assert.ok(!strictIds.includes(noise.id), '零命中的不许补')
  assert.doesNotMatch(strict.text, /宽松匹配/, '默认不出现宽松匹配说明')

  const loose = await tools.registry.get('memory_recall').execute({ query: '项目 技术选型', allowLoose: true })
  const looseIds = loose.items.map((x) => x.id)
  assert.ok(looseIds.includes(half.id), '显式允许后，沾一个词的作为宽松匹配补进来')
  assert.ok(!looseIds.includes(noise.id), '零命中的不许补')
  assert.ok(looseIds.indexOf(strong.id) < looseIds.indexOf(half.id), '宽松条目排在强命中后面')
  assert.match(loose.text, /\[宽松匹配\]/, '补了宽松条目就要逐条标记')
  assert.match(loose.text, /可信度低/, '要明确告诉模型这批不可靠')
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

test('一条强匹配都没有时默认返回空；allowLoose 才兜真正沾边的', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  // 三个查询词里沾一个（「项目」），没到强匹配门槛
  seed(store, '这个项目挺好的，慢慢做', { importance: 1 })
  // 完全不沾边
  seed(store, '今天天气不错，出去走走', { importance: 1 })

  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => CWD, cfg: { defaultSecrecy: 1 } })
  const strict = await tools.registry.get('memory_recall').execute({ query: '项目 技术选型 架构' })
  assert.equal(strict.items.length, 0, '默认没有强匹配就返回空，不拿沾边噪声凑数')
  assert.match(strict.text, /没有/, '空结果要给可读提示')

  const hit = await tools.registry.get('memory_recall').execute({ query: '项目 技术选型 架构', allowLoose: true })
  assert.equal(hit.items.length, 1, '显式允许后只兜真正沾边的，完全不沾边的不许进')
  assert.match(hit.text, /\[宽松匹配\]/, '要逐条标记为宽松匹配')
  assert.match(hit.text, /可信度低/, '要明确告诉模型这批不可靠')
  assert.ok(hit.items.every((x) => x.coverage <= 0.34 + 1e-9), '兜底条目的覆盖率不会到强匹配档')

  // 一个词都不沾：即使允许兜底也宁可空，也不要塞一堆无关的
  const empty = await tools.registry.get('memory_recall').execute({ query: '量子力学 薛定谔方程', allowLoose: true })
  assert.equal(empty.items.length, 0, '零相关时应该返回空')
  assert.match(empty.text, /没有/)
})

test('召回默认最多返回 5 条', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  for (let i = 0; i < 8; i += 1) seed(store, `向量检索 第 ${i + 1} 条记录`)

  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => CWD, cfg: { defaultSecrecy: 1 } })
  const hit = await tools.registry.get('memory_recall').execute({ query: '向量检索' })
  assert.equal(hit.items.length, 5, '默认 limit 应为 5')
  assert.doesNotMatch(hit.text, /宽松匹配/, '全部是强命中，不应出现宽松标记')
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
