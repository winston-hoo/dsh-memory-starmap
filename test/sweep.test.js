// M8 自动整理单测：三级迁移只改状态，永不删除。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'
import { createSweeper } from '../src/sweep.js'
import { makeItem } from '../src/item.js'

const CWD = 'D:/__starmap_sweep_test__'
const DAY = 86400000
const NOW = Date.parse('2026-11-30T12:00:00Z')

function seed(store, { text, tier = 2, importance = 0.3, ageDays = 0, dormantDays = 0, invalidDays = 0 }) {
  const at = NOW - ageDays * DAY
  const item = makeItem(text, {
    grade: { region: 'knowledge', tags: ['test'], tier, secrecy: 1, importance },
    at,
    source: 'manual',
  })
  item.lastHit = at
  if (dormantDays) item.dormantAt = NOW - dormantDays * DAY
  if (invalidDays) item.invalidAt = NOW - invalidDays * DAY
  store.save(item)
  return item
}

test('休眠：60 天没用到且亮度低才休眠', () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const sweeper = createSweeper({ getStore: () => store, cfg: { dormantDays: 60, archiveDays: 180 } })

  const fresh = seed(store, { text: '昨天刚记的一条', ageDays: 1 })
  const stale = seed(store, { text: '很久没用、清晰度已经很低的旧事', ageDays: 300 })

  const result = sweeper.run(NOW)
  assert.equal(result.sleeping, undefined, '返回值里没有 sleeping 字段')
  assert.equal(result.slept, 1, `应休眠 1 条，实际 ${result.slept}`)

  assert.equal(store.get(fresh.id).dormantAt, undefined, '新条目不该休眠')
  assert.ok(store.get(stale.id).dormantAt > 0, '旧条目应休眠')
  assert.equal(store.all().length, 2, '休眠不删除')
  sweeper.dispose()
})

test('永久档不参与整理', () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const sweeper = createSweeper({ getStore: () => store, cfg: { dormantDays: 60, archiveDays: 180 } })

  const pinned = seed(store, { text: '钉死的长期约定', tier: 0, ageDays: 400 })
  const result = sweeper.run(NOW)
  assert.equal(result.slept, 0)
  assert.equal(store.get(pinned.id).dormantAt, undefined, '永久档不该休眠')
  assert.equal(store.get(pinned.id).archivedAt, undefined, '永久档不该归档')
  sweeper.dispose()
})

test('归档：休眠满 180 天进归档星云，数据仍在', () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const sweeper = createSweeper({ getStore: () => store, cfg: { dormantDays: 60, archiveDays: 180 } })

  const old = seed(store, { text: '很久以前休眠掉的事', ageDays: 400, dormantDays: 200 })
  const recentDormant = seed(store, { text: '刚休眠不久', ageDays: 70, dormantDays: 10 })

  const result = sweeper.run(NOW)
  assert.equal(result.archived, 1, `应归档 1 条，实际 ${result.archived}`)
  assert.ok(store.get(old.id).archivedAt > 0, '满 180 天应归档')
  assert.equal(store.get(recentDormant.id).archivedAt, undefined, '休眠不够久不归档')
  assert.equal(store.all().length, 2, '归档不删除')
  sweeper.dispose()
})

test('「当时」满 180 天也归档', () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const sweeper = createSweeper({ getStore: () => store, cfg: { dormantDays: 60, archiveDays: 180 } })

  const outdated = seed(store, { text: '当时的情形已经很远了', ageDays: 300, invalidDays: 200 })
  const result = sweeper.run(NOW)
  assert.equal(result.archived, 1)
  assert.ok(store.get(outdated.id).archivedAt > 0)
  sweeper.dispose()
})

test('全部整理完不删任何东西，条数守恒', () => {
  const store = openStore(CWD)
  store.replaceAll([])
  // 状态是 derive 的（与 NOW 有关），必须让界面按同一个 NOW 取值，否则跨测试比的不是一个时刻
  const sweeper = createSweeper({ getStore: () => store, cfg: { dormantDays: 60, archiveDays: 180 } })

  seed(store, { text: 'A 新记的', ageDays: 2 })
  seed(store, { text: 'B 半年前记的', ageDays: 200 })
  seed(store, { text: 'C 钉住的', tier: 0, ageDays: 500 })
  seed(store, { text: 'D 早就休眠了', ageDays: 500, dormantDays: 300 })

  const before = store.all().length
  sweeper.run(NOW)
  sweeper.run(NOW) // 再跑一次应该幂等
  assert.equal(store.all().length, before, '条数必须守恒')
  const byState = {
    live: store.page({ state: 'live', size: 100, now: NOW }).total,
    dormant: store.page({ state: 'dormant', size: 100, now: NOW }).total,
    archived: store.page({ state: 'archived', size: 100, now: NOW }).total,
  }
  assert.equal(byState.archived, 1, '只有 D 进归档')
  assert.equal(byState.live, 2, 'A 和 C 还在主视图')
  sweeper.dispose()
})
