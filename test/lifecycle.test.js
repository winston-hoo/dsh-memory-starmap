// P3 生命周期单测：新结论推翻旧结论 → 旧的标 superseded，召回里带「已被推翻」但仍可查回。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'
import { writeItem, markSuperseded, findSuperseded, recall, renderLine, toItemView } from '../src/tools.js'

const CWD = 'D:/__starmap_lifecycle_test__'
const fresh = () => { const s = openStore(CWD); s.replaceAll([]); return s }

test('改口：同锚点 + 同一专有名词 + 否定极性翻转 → 旧条目 superseded', () => {
  const store = fresh()
  const a = writeItem(store, { text: '网关用 OpenClaw 就行，别再折腾', cwd: CWD, args: { context: '网关方案' } })
  const b = writeItem(store, { text: '网关不要再用 OpenClaw，换成 NapCat 更稳', cwd: CWD, args: { context: '网关方案' } })

  const marked = markSuperseded(store, b.item)
  assert.equal(marked.length, 1)
  const old = store.get(a.item.id)
  assert.equal(old.supersededBy, b.item.id)
  assert.equal(old.state, 'superseded')

  // 召回：新的在前，旧的带「已被推翻」但依然可见（永不删除）
  const r = recall(store, { query: '网关 OpenClaw' })
  assert.equal(r.rows.length, 2)
  assert.match(renderLine(r.rows[0].it, 1), /换成 NapCat/)
  const oldLine = renderLine(r.rows[1].it, 2)
  assert.match(oldLine, /\[已被推翻\]/)
  assert.equal(toItemView(r.rows[1]).state, 'superseded')
})

test('不误判：只是同一件事的补充说明，不算推翻', () => {
  const store = fresh()
  const a = writeItem(store, { text: '网关用 OpenClaw 顶着', cwd: CWD, args: { context: '网关方案' } })
  const b = writeItem(store, { text: '网关的日志级别调成 debug 了', cwd: CWD, args: { context: '网关方案' } })
  assert.equal(markSuperseded(store, b.item).length, 0)
  assert.equal(store.get(a.item.id).supersededBy, undefined)
})

test('不同锚点不互相推翻', () => {
  const store = fresh()
  const a = writeItem(store, { text: '索引不要再用 btree 了', cwd: CWD, args: { context: '索引方案' } })
  const b = writeItem(store, { text: '索引换成 btree，代价能接受', cwd: CWD, args: { context: '另一个项目' } })
  assert.equal(markSuperseded(store, b.item).length, 0)
  assert.equal(store.get(a.item.id).supersededBy, undefined)
})

test('findSuperseded 认得同一个专有名词（OpenClaw / NapCat）', () => {
  const store = fresh()
  const a = writeItem(store, { text: 'outbound 走 OpenClaw 就好', cwd: CWD, args: { context: 'c' } })
  const b = writeItem(store, { text: 'outbound 别用 OpenClaw，换 NapCat', cwd: CWD, args: { context: 'c' } })
  const hits = findSuperseded(store, b.item)
  assert.ok(hits.some((it) => it.id === a.item.id))
})