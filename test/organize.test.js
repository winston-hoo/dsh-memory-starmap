// 增量规则整理 + 手动语义整理：只改可改字段，不删数据，失败可重试。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'
import { makeItem, stateOf } from '../src/item.js'
import { createSweeper, loadOrganizeQueue, saveOrganizeQueue, itemSignature } from '../src/sweep.js'
import { createOrganizer, applyOrganizeResults } from '../src/organize.js'

const CWD = 'D:/__starmap_organize_test__'
const NOW = Date.parse('2026-12-01T12:00:00Z')

function fresh(cfg = {}) {
  const store = openStore(CWD)
  store.replaceAll([])
  saveOrganizeQueue(store, { version: 1, revision: 0, pending: [], seen: {} })
  const sweeper = createSweeper({ getStore: () => store, cfg: { dormantDays: 60, archiveDays: 180, ...cfg } })
  return { store, sweeper }
}

function add(store, text, { tier = 2, secrecy = 1, importance = 0.3, pinned = false, scope, at = NOW } = {}) {
  const item = makeItem(text, {
    grade: { region: 'knowledge', tags: ['原标签'], tier, secrecy, importance, ...(scope ? { scope } : {}) },
    at, now: at, source: 'manual',
  })
  item.pinned = pinned
  store.save(item)
  return store.get(item.id)
}

test('规则预处理按增量排队：同版本不重复，文本变化才更新，受限项不进队', () => {
  const { store, sweeper } = fresh()
  try {
    const eligible = add(store, '普通可整理条目')
    const pinned = add(store, '置顶保护条目', { pinned: true })
    const permanent = add(store, '永久档条目', { tier: 0 })
    const important = add(store, '高重要度条目', { importance: 0.85 })
    const secret = add(store, 'L3 机密条目', { secrecy: 3 })

    const first = sweeper.run(NOW)
    assert.equal(first.queued, 1)
    assert.equal(first.pending, 1)
    assert.deepEqual(loadOrganizeQueue(store).pending.map((e) => e.id), [eligible.id])
    const rev = loadOrganizeQueue(store).revision

    const second = sweeper.run(NOW + 1000)
    assert.equal(second.queued, 0)
    assert.equal(second.updated, 0)
    assert.equal(loadOrganizeQueue(store).revision, rev, '同一版本再次全扫不产生新队列版本')

    store.save({ ...eligible, text: '普通可整理条目（修订过）' })
    const third = sweeper.run(NOW + 2000)
    assert.equal(third.updated, 1)
    assert.equal(third.queued, 0)
    const q = loadOrganizeQueue(store)
    assert.equal(q.pending.length, 1)
    assert.equal(q.pending[0].sig, itemSignature(store.get(eligible.id)), '队列签名应是最新版本')
    assert.equal(q.pending[0].reason, 'changed')

    // 受保护/机密条目从未进入待办；人工写入高重要度后原待办会被撤下。
    for (const id of [pinned.id, permanent.id, important.id, secret.id]) {
      assert.equal(q.pending.some((e) => e.id === id), false)
    }
    store.save({ ...store.get(eligible.id), importance: 0.9 })
    const fourth = sweeper.run(NOW + 3000)
    assert.equal(fourth.dropped, 1)
    assert.equal(loadOrganizeQueue(store).pending.length, 0)
  } finally { sweeper.dispose() }
})

test('语义 update：只改白名单字段，保留来源/使用统计/修订，记 seen 防回环', async () => {
  const { store, sweeper } = fresh()
  try {
    const seeded = add(store, '旧文本：数据库连接超时，要把超时从三秒改到十秒')
    store.save({ ...store.get(seeded.id), hits: 4, lastHit: NOW - 1000, S: 2.5, at: NOW - 5000 })
    const before = store.get(seeded.id)
    sweeper.run(NOW)
    let calls = 0
    const organizer = createOrganizer({
      getStore: () => store,
      getConfig: () => ({ organizeBatchSize: 20, organizeMinConfidence: 0.7 }),
      extractor: {
        async organize({ items }) {
          calls += 1
          assert.equal(items.length, 1)
          assert.deepEqual(Object.keys(items[0]).sort(), ['id', 'importance', 'region', 'text', 'topics'])
          return {
            resolved: { provider: 'fake', model: 'fake-model' },
            results: items.map((it) => ({
              id: it.id, action: 'update', confidence: 0.93,
              text: '数据库连接超时从 3 秒调到 10 秒', topics: ['数据库', '超时配置'],
              region: 'event', importance: 0.62,
            })),
          }
        },
      },
    })

    const job = await organizer.run({ now: NOW + 1000 })
    assert.equal(calls, 1)
    assert.equal(job.phase, 'done')
    assert.equal(job.updated, 1)
    assert.equal(job.pending, 0)
    assert.equal(job.calls, 1)
    assert.deepEqual(job.model, { provider: 'fake', model: 'fake-model' })

    const after = store.get(seeded.id)
    assert.equal(after.text, '数据库连接超时从 3 秒调到 10 秒')
    assert.deepEqual(after.tags, ['数据库', '超时配置'])
    assert.deepEqual(after.topics, ['数据库', '超时配置'])
    assert.equal(after.region, 'event')
    assert.equal(after.importance, 0.62)
    assert.equal(after.at, before.at)
    assert.equal(after.hits, 4)
    assert.equal(after.lastHit, before.lastHit)
    assert.equal(after.S, before.S)
    assert.equal(after.source, before.source)
    assert.equal(after.stamp.by, 'llm-organize')
    assert.ok(after.revisions.length >= 3)
    assert.ok(after.revisions.every((rev) => rev.by === 'llm-organize'))

    const q = loadOrganizeQueue(store)
    assert.equal(q.pending.length, 0)
    assert.equal(q.seen[seeded.id], itemSignature(after))
    assert.equal(q.lastOrganizeResult.updated, 1)
    assert.equal(q.lastOrganizeResult.model.model, 'fake-model')

    const again = sweeper.run(NOW + 2000)
    assert.equal(again.queued, 0)
    assert.equal(again.updated, 0)
    assert.equal(loadOrganizeQueue(store).pending.length, 0, '自己的改写不会再次入队')
  } finally { sweeper.dispose() }
})

test('低置信变更降为保留；非法输出整批不落库并留在待办', async () => {
  const { store, sweeper } = fresh()
  try {
    const low = add(store, '低置信不应改写的原文')
    sweeper.run(NOW)
    let mode = 'low'
    const organizer = createOrganizer({
      getStore: () => store,
      getConfig: () => ({ organizeMinConfidence: 0.7 }),
      extractor: {
        async organize({ items }) {
          if (mode === 'low') return { resolved: null, results: items.map((it) => ({ id: it.id, action: 'update', confidence: 0.49, text: '不该出现的新文本' })) }
          if (mode === 'bad') return { resolved: null, results: [] }
          return { resolved: null, results: items.map((it) => ({ id: it.id, action: 'update', confidence: 0.92, text: '合法重试后的文本' })) }
        },
      },
    })
    const held = await organizer.run({ now: NOW + 1000 })
    assert.equal(held.held, 1)
    assert.equal(held.updated, 0)
    assert.equal(store.get(low.id).text, '低置信不应改写的原文')
    assert.equal(held.pending, 0, '低置信已算处理过，避免每次手动整理都烧模型调用')

    store.save({ ...store.get(low.id), text: '用户改为另一版原文' })
    mode = 'bad'
    sweeper.run(NOW + 2000)
    const failed = await organizer.run({ now: NOW + 3000 })
    assert.equal(failed.failed, 1)
    assert.equal(failed.updated, 0)
    assert.equal(failed.phase, 'failed')
    assert.equal(store.get(low.id).text, '用户改为另一版原文')
    assert.equal(loadOrganizeQueue(store).pending.length, 1, '失败条目必须留在队列')
    assert.match(failed.errors[0], /遗漏/)

    mode = 'ok'
    const retried = await organizer.run({ now: NOW + 4000 })
    assert.equal(retried.updated, 1)
    assert.equal(retried.phase, 'done')
    assert.equal(store.get(low.id).text, '合法重试后的文本')
    assert.equal(loadOrganizeQueue(store).pending.length, 0)
  } finally { sweeper.dispose() }
})

test('合并约束：同批同密级同作用域才可标为被取代，目标保留，不跨权限、不成环、不删除', () => {
  const { store, sweeper } = fresh()
  try {
    const projectA = { kind: 'project', id: 'a', label: 'A', cwd: 'D:/a' }
    const projectB = { kind: 'project', id: 'b', label: 'B', cwd: 'D:/b' }
    const source = add(store, '部署脚本用 pm2 启动', { scope: projectA })
    const target = add(store, '部署脚本要用 pm2 启动两个进程', { scope: projectA })
    const otherProject = add(store, '部署脚本也提到 pm2', { scope: projectB })
    const higherSecret = add(store, '另一密级里的相似句', { scope: projectA, secrecy: 2 })
    const cycleA = add(store, '循环重复甲', { scope: projectA })
    const cycleB = add(store, '循环重复乙', { scope: projectA })
    const items = [source, target, otherProject, higherSecret, cycleA, cycleB]
    const results = [
      { id: source.id, action: 'merge', mergeInto: target.id, confidence: 0.94 },
      { id: target.id, action: 'update', confidence: 0.9, text: '部署脚本用 pm2 启动两个进程（确认）' },
      { id: otherProject.id, action: 'merge', mergeInto: target.id, confidence: 0.96 },
      { id: higherSecret.id, action: 'merge', mergeInto: target.id, confidence: 0.96 },
      { id: cycleA.id, action: 'merge', mergeInto: cycleB.id, confidence: 0.96 },
      { id: cycleB.id, action: 'merge', mergeInto: cycleA.id, confidence: 0.96 },
    ]
    const out = applyOrganizeResults(store, items, results, { threshold: 0.7, now: NOW + 1000, meta: { provider: 'p', model: 'm' } })
    assert.equal(out.updated, 1)
    assert.equal(out.merged, 1)
    assert.equal(out.ignored, 4)

    const src = store.get(source.id)
    const tgt = store.get(target.id)
    assert.equal(stateOf(src), 'superseded')
    assert.equal(src.supersededBy, target.id)
    assert.equal(src.mergedInto, target.id)
    assert.ok(src.text.length > 0, '被取代的原条目仍保留')
    assert.equal(stateOf(tgt), 'live')
    assert.equal(tgt.text, '部署脚本用 pm2 启动两个进程（确认）')
    assert.ok(tgt.evidence.some((e) => e.kind === 'organize-merge' && e.from === source.id))
    assert.ok(tgt.revisions.some((r) => r.by === 'llm-organize' && r.field === 'text'))
    assert.equal(store.all().length, items.length)

    for (const other of [otherProject, higherSecret, cycleA, cycleB]) {
      const cur = store.get(other.id)
      assert.equal(stateOf(cur), 'live')
      assert.equal(cur.supersededBy, undefined)
    }
    assert.equal(store.get(otherProject.id).evidence.some((e) => e.kind === 'organize-merge'), false)
    assert.equal(store.get(higherSecret.id).evidence.some((e) => e.kind === 'organize-merge'), false)
  } finally { sweeper.dispose() }
})

test('模型调用期间条目被编辑：本批不覆盖，留待下一轮', async () => {
  const { store, sweeper } = fresh()
  try {
    const item = add(store, '模型正在看时的旧内容')
    sweeper.run(NOW)
    let calls = 0
    const organizer = createOrganizer({
      getStore: () => store,
      getConfig: () => ({ organizeMinConfidence: 0.7 }),
      extractor: {
        async organize({ items }) {
          calls += 1
          if (calls === 1) {
            const cur = store.get(item.id)
            store.save({ ...cur, text: '模型调用期间用户手改的新内容' })
            return { resolved: null, results: items.map((it) => ({ id: it.id, action: 'update', confidence: 0.98, text: '模型基于旧内容生成的文本' })) }
          }
          return { resolved: null, results: items.map((it) => ({ id: it.id, action: 'keep', confidence: 1 })) }
        },
      },
    })
    const first = await organizer.run({ now: NOW + 1000 })
    assert.equal(first.stale, 1)
    assert.equal(first.updated, 0)
    assert.equal(first.pending, 1)
    assert.equal(store.get(item.id).text, '模型调用期间用户手改的新内容')
    assert.equal(itemSignature(store.get(item.id)) !== loadOrganizeQueue(store).pending[0].sig, true)

    sweeper.run(NOW + 2000)
    const second = await organizer.run({ now: NOW + 3000 })
    assert.equal(second.unchanged, 1)
    assert.equal(second.stale, 0)
    assert.equal(second.pending, 0)
    assert.equal(calls, 2)
  } finally { sweeper.dispose() }
})

test('批次大小生效；取消只停止后续批次，未处理的增量仍在队列', async () => {
  const { store, sweeper } = fresh()
  try {
    for (let i = 0; i < 3; i++) add(store, `批量条目 ${i}`)
    sweeper.run(NOW)
    const sizes = []
    const batchy = createOrganizer({
      getStore: () => store,
      getConfig: () => ({ organizeBatchSize: 2 }),
      extractor: { async organize({ items }) { sizes.push(items.length); return { results: items.map((it) => ({ id: it.id, action: 'keep', confidence: 1 })) } } },
    })
    const done = await batchy.run({ now: NOW + 1000 })
    assert.deepEqual(sizes, [2, 1])
    assert.equal(done.batches, 2)
    assert.equal(done.ignored, 0)
    assert.equal(done.unchanged, 3)
    assert.equal(done.pending, 0)

    for (let i = 0; i < 2; i++) add(store, `取消用新条目 ${i}`)
    sweeper.run(NOW + 2000)
    let started = false
    const cancellable = createOrganizer({
      getStore: () => store,
      getConfig: () => ({ organizeBatchSize: 1 }),
      extractor: {
        organize({ items, signal }) {
          started = true
          return new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => {
              const e = new Error('aborted')
              e.name = 'AbortError'
              reject(e)
            }, { once: true })
          })
        },
      },
    })
    const running = cancellable.run({ now: NOW + 3000 })
    assert.equal(cancellable.begin().running, true, '运行中再次触发应复用同一任务')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(started, true)
    cancellable.cancel()
    const canceled = await running
    assert.equal(canceled.phase, 'canceled')
    cancelNoMore()
    const left = loadOrganizeQueue(store).pending
    assert.ok(left.length >= 1, '取消后未完成条目仍在队列')
    assert.equal(canceled.pending, left.length)
    function cancelNoMore() { assert.equal(canceled.running, false) }
  } finally { sweeper.dispose() }
})
