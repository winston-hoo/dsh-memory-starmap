// 工具逻辑单测：不启动 dsh，直接调 execute。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'
import { registerTools } from '../src/tools.js'

function makeTools() {
  const registry = new Map()
  return {
    registry,
    register(def) {
      registry.set(def.name, def)
      return () => registry.delete(def.name)
    },
  }
}

test('memory_write 入库并判级', async () => {
  const cwd = 'D:/__starmap_tool_test__'
  const store = openStore(cwd)
  store.replaceAll([])
  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => cwd, cfg: { defaultSecrecy: 1 } })

  const write = tools.registry.get('memory_write')
  assert.ok(write, 'memory_write 已注册')

  const r1 = await write.execute({ text: '我在做 asset-warning-system，用 Spring Boot + Vue3' })
  assert.equal(r1.ok, true)
  assert.match(r1.message, /已写入记忆/)
  const all = store.all()
  assert.equal(all.length, 1)
  assert.equal(all[0].source, 'tool')
  assert.equal(all[0].grade, undefined)
  assert.ok(all[0].stamp.hash)

  const r2 = await write.execute({ text: '我的 API key 是 sk-abcdefgh12345', importance: 0.9 })
  assert.equal(store.all().length, 2)
  const secret = store.all().find((x) => x.text.includes('API key'))
  assert.equal(secret.secrecy, 3, '凭据应判 L3')
  assert.equal(secret.importance, 0.9, '显式重要度生效')

  await assert.rejects(() => write.execute({ text: '   ' }), /不能为空/)
})

test('memory_recall 是只读的，默认排除 L3；只有显式 used 才累计使用', async () => {
  const cwd = 'D:/__starmap_tool_test__'
  const store = openStore(cwd)
  store.replaceAll([])
  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => cwd, cfg: { defaultSecrecy: 1 } })

  const write = tools.registry.get('memory_write')
  await write.execute({ text: '停车场平台不要迁移 React，测试不足风险太大', region: 'knowledge', tags: ['park_platform'] })
  await write.execute({ text: '关山灯写到第十一卷了，男主陈牧云守护铁门关', region: 'core' })
  await write.execute({ text: '我的密码是 hunter2，别外传' })

  const recall = tools.registry.get('memory_recall')
  const hit = await recall.execute({ query: '停车场 React 迁移' })
  assert.equal(hit.ok, true)
  assert.ok(hit.items.length >= 1, '应召回停车场相关')
  assert.ok(hit.items.every((x) => x.secrecy < 3), '默认不返回 L3')
  assert.match(hit.text, /相关记忆 \d+ 条/)

  const withSecret = await recall.execute({ query: '密码', includeSecret: true })
  assert.ok(withSecret.items.some((x) => x.secrecy === 3), 'includeSecret 时返回 L3')

  const before = store.all().find((x) => x.text.includes('停车场'))
  assert.equal(before.lastHit || 0, 0, '召回只读，不改 lastHit')
  assert.equal(before.hits || 0, 0, '召回不等于采用，不改 hits')
  const again = store.all().find((x) => x.id === before.id)
  assert.equal(again.hits || 0, 0)
  const used = await tools.registry.get('memory').execute({ action: 'used', ids: [before.id] })
  assert.ok(used.updated.includes(before.id))
  const after = store.get(before.id)
  assert.ok(after.lastHit > 0)
  assert.equal(after.adoptionCount, 1, '显式采用后采用计数增加')
  assert.ok(after.lastAdoptedAt > 0, '显式采用后记录采用时间')
  assert.equal(after.hits || 0, 0, '旧版 hits 与采用分离，不再累加')
})

test('memory_forget 只休眠/归档，不删除', async () => {  const cwd = 'D:/__starmap_tool_test__'
  const store = openStore(cwd)
  store.replaceAll([])
  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => cwd, cfg: { defaultSecrecy: 1 } })

  const write = tools.registry.get('memory_write')
  const item = await write.execute({ text: '这周先把星图的时间视图做出来' })
  const forget = tools.registry.get('memory_forget')

  const slept = await forget.execute({ id: item.id, mode: 'sleep', reason: '做完了' })
  assert.equal(slept.ok, true)
  const afterSleep = store.get(item.id)
  assert.ok(afterSleep, '休眠后条目仍在')
  assert.ok(afterSleep.dormantAt > 0)

  await forget.execute({ id: item.id, mode: 'archive' })
  const afterArchive = store.get(item.id)
  assert.ok(afterArchive.archivedAt > 0)
  assert.equal(store.all().length, 1, '从未真正删除')
})

test.after(() => {
  try { openStore('D:/__starmap_tool_test__').close() } catch {}
})

test('写记忆时带锚点，召回结果里能看见出处', async () => {
  const cwd = 'D:/__starmap_context_test__/youting'
  const store = openStore(cwd)
  store.replaceAll([])
  const tools = makeTools()
  registerTools(tools, { getStore: () => store, getCwd: () => cwd, cfg: { defaultSecrecy: 1 } })

  const write = tools.registry.get('memory_write')
  const r = await write.execute({
    text: '物业管理员页面要新增主管理员字段，权限按园区隔离',
    context: 'youting · 主管理员字段',
  })
  assert.equal(r.ok, true)
  const saved = store.get(r.id)
  assert.equal(saved.context, 'youting · 主管理员字段')

  // 不传 context 时按 cwd 末段推断
  const r2 = await write.execute({ text: '这个后台用的是 Vue3 加 Element Plus' })
  assert.equal(store.get(r2.id).context, 'youting')

  const recall = tools.registry.get('memory_recall')
  const hit = await recall.execute({ query: '主管理员字段 权限' })
  assert.ok(hit.items.length >= 1)
  assert.equal(hit.items[0].context, 'youting · 主管理员字段')
  assert.match(hit.text, /〔youting · 主管理员字段〕/, '召回文本里要带出处')

  // 锚点也参与关键词匹配：按项目名能搜到
  const byProject = await recall.execute({ query: 'youting' })
  assert.ok(byProject.items.length >= 1, '按项目名应该能召回')
})
