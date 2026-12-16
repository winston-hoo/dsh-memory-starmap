// 索引同步回归：索引必须跟着记忆库走，不依赖某个调用方记得手动更新。
// 1) 从插件入口 apply() 装配，确认工具召回真的走 BM25（而不是悄悄退回子串兜底）；
// 2) store 的 save / saveMany / remove / replaceAll 每条路径都与 idx_terms 一致；
// 3) 已加载内存态下的增量替换与全量重载打分一致。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// 隔离到临时 home，避免碰真实用户的记忆库与配置
const HOME = mkdtempSync(join(tmpdir(), 'starmap-index-sync-'))
process.env.USERPROFILE = HOME
process.env.HOME = HOME

const { openStore } = await import('../src/store.js')
const { apply } = await import('../src/host.js')
const { makeItem } = await import('../src/item.js')
const { classify } = await import('../src/classify.js')
const { InvertedIndex } = await import('../src/index-db.js')

const CWD = 'D:/__starmap_index_sync_test__'

function harness(cwd) {
  const registry = new Map()
  const disposers = []
  const ctx = {
    get(key) {
      if (key === 'workspace') return { cwd }
      if (key === 'tools') {
        return {
          register(def) { registry.set(def.name, def); return () => registry.delete(def.name) },
          get: (name) => registry.get(name),
        }
      }
      return undefined
    },
    on() { return () => {} },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    webServer: { register() { return () => {} } },
  }
  apply(ctx, { autoCapture: false, sweepEnabled: false, defaultSecrecy: 1 })
  return {
    registry,
    dispose() { for (const d of disposers.splice(0).reverse()) { try { d() } catch {} } },
  }
}

function seed(store, text, extra = {}) {
  const grade = classify(text, { sessionSecrecy: 1, cwd: CWD })
  const item = makeItem(text, { grade: { ...grade, ...(extra.grade || {}) }, cwd: CWD })
  Object.assign(item, extra.fields || {})
  if (extra.via === 'saveMany') store.saveMany([item])
  else store.save(item)
  return item
}

// 文档长度是词频 tf 之和（不是倒排行数），与 InvertedIndex.lengths 的口径一致
const indexedTerms = (store, id) => store.db.prepare('SELECT COALESCE(SUM(tf), 0) n FROM idx_terms WHERE item_id = ?').get(id).n
const scoreOf = (store, term, id) => store.index.search([term], { fuzzy: false }).scores.get(String(id)) ?? 0

after(() => {
  try { openStore(CWD).close() } catch {}
  try { rmSync(HOME, { recursive: true, force: true }) } catch {}
})

test('从 apply() 装配后，工具召回真正走 BM25 索引', async () => {
  const store = openStore(CWD)
  store.replaceAll([])
  const h = harness(CWD)
  try {
    let searchCalls = 0
    const origSearch = store.index.search.bind(store.index)
    store.index.search = (...args) => { searchCalls += 1; return origSearch(...args) }

    const memory = h.registry.get('memory')
    assert.ok(memory, '统一 memory 工具应已注册')

    const w = await memory.execute({
      action: 'write',
      text: '停车场夜间计费规则按照小时累计，单日封顶二十元',
      context: '星图索引回归',
      tags: ['停车场', '计费'],
    })
    assert.equal(w.ok, true)
    assert.ok(indexedTerms(store, w.id) > 0, '工具写入后索引里立刻有这条记忆')
    assert.equal(store.index.size, 1)

    const r = await memory.execute({ action: 'recall', query: '停车场 计费规则' })
    assert.equal(r.ok, true)
    assert.ok(searchCalls >= 1, '召回必须调用索引 BM25，而不是子串扫描兜底')
    assert.ok(r.items.some((x) => x.id === w.id), '应召回刚写入的记忆')
    assert.doesNotMatch(r.text, /宽松/, '有索引命中时不应打宽松兜底标记')

    // 召回会回写 lastHit/hits 并再次走 store.save -> index.upsert（同一条更新）
    const second = await memory.execute({ action: 'recall', query: '停车场 计费规则' })
    assert.ok(second.items.some((x) => x.id === w.id), '回写命中后再次召回仍然命中')
    assert.equal(store.index.size, 1, '同一条记忆更新不应让索引里出现重复文档')
  } finally {
    h.dispose()
  }
})

test('store 四类写路径都与倒排索引保持一致', () => {
  const store = openStore(CWD)
  store.replaceAll([])
  try {
    // save 新增
    const alpha = seed(store, '部署脚本里包含 legacyalpha 旧口令说明')
    assert.ok(scoreOf(store, 'legacyalpha', alpha.id) > 0)
    store.index.search(['legacyalpha'])
    assert.equal(store.index.size, 1)

    // save 更新：旧词必须消失，新词必须出现（且内存态已加载，走增量替换）
    // quote 是原文归档，会参与索引；这里清掉才能断言“旧词消失”
    const revised = { ...alpha, text: '部署脚本里包含 modernbeta 新口令说明', quote: '' }
    store.save(revised)
    assert.equal(scoreOf(store, 'legacyalpha', alpha.id), 0, '更新正文后旧词不应再命中')
    assert.ok(scoreOf(store, 'modernbeta', alpha.id) > 0, '更新正文后新词应立刻命中')
    assert.equal(store.index.n, 1)
    assert.equal(store.index.df.get('legacyalpha') || 0, 0, '旧词的文档频次应减掉')
    assert.ok((store.index.df.get('modernbeta') || 0) > 0, '新词的文档频次应加上')
    assert.equal(store.index.lengths.get(alpha.id), indexedTerms(store, alpha.id), '文档长度应与 idx_terms 行权一致')

    // saveMany 新增
    const manyA = seed(store, '数据库迁移使用增量备份策略', { via: 'saveMany' })
    const manyB = seed(store, '数据库迁移失败时回滚到上一个快照', { via: 'saveMany' })
    assert.ok(indexedTerms(store, manyA.id) > 0 && indexedTerms(store, manyB.id) > 0)
    assert.equal(store.index.size, 3)
    assert.ok(scoreOf(store, '数据库', manyA.id) > 0)
    assert.ok(scoreOf(store, '数据库', manyB.id) > 0)

    // remove
    assert.equal(store.remove(manyA.id), true)
    assert.equal(indexedTerms(store, manyA.id), 0, '删除后倒排项应一并清掉')
    assert.equal(scoreOf(store, '数据库', manyA.id), 0)
    assert.ok(scoreOf(store, '数据库', manyB.id) > 0, '删一条不应误伤其他文档')
    assert.equal(store.index.size, 2)

    // replaceAll（面板/导入/清理都会走）
    const fresh = seed(store, '不会入库的占位', { via: 'saveMany' })
    const replacement = (() => {
      const text = '全新主题只有 zebraunique 这一个标记'
      const grade = classify(text, { sessionSecrecy: 1, cwd: CWD })
      return makeItem(text, { grade, cwd: CWD })
    })()
    store.replaceAll([replacement])
    assert.equal(store.index.size, 1)
    assert.equal(store.db.prepare('SELECT COUNT(DISTINCT item_id) n FROM idx_terms').get().n, 1, '旧条目的倒排项应全部清掉')
    assert.equal(scoreOf(store, '数据库', manyB.id), 0)
    assert.equal(scoreOf(store, 'zebraunique', fresh.id), 0)
    assert.ok(scoreOf(store, 'zebraunique', replacement.id) > 0)

    // 清空
    store.replaceAll([])
    assert.equal(store.index.size, 0)
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM idx_terms').get().n, 0)
  } finally {
    store.replaceAll([])
  }
})

test('内存增量维护与全量重载打分一致', () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, json TEXT NOT NULL)')
  const index = new InvertedIndex(db)
  index.migrate()

  const docs = new Map()
  const put = (doc) => {
    docs.set(doc.id, doc)
    db.prepare('INSERT INTO items (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json').run(doc.id, JSON.stringify(doc))
    index.upsert(doc)
  }
  const drop = (id) => {
    docs.delete(id)
    db.prepare('DELETE FROM items WHERE id = ?').run(id)
    index.remove(id)
  }
  const doc = (id, text, tags = [], context = '') => ({ id, text, tags, context, quote: '' })

  put(doc('d1', '停车场夜间计费规则与停车优惠说明', ['计费']))
  put(doc('d2', '部署脚本包含 legacyalpha 旧口令', ['脚本']))
  put(doc('d3', '数据库迁移使用增量备份策略', ['数据库']))
  put(doc('d4', '数据库迁移失败时回滚到上一个快照', ['数据库']))
  index.load() // 之后所有写入都走增量内存态

  put(doc('d2', '部署脚本包含 modernbeta 新口令', ['脚本', '口令']))
  put(doc('d5', '停车场出口支持扫码缴费与计费折扣', ['停车']))
  drop('d3')
  put(doc('d1', '停车计费规则调整为按小时累计', []))

  const terms = ['停车场', '计费', '数据库', '迁移', 'legacyalpha', 'modernbeta', '停车', '口令']
  const memoryScores = new Map(index.search(terms, { fuzzy: false }).scores)
  const memoryStats = { n: index.n, avgdl: index.avgdl, df: new Map(index.df), lengths: new Map(index.lengths) }

  index.invalidate()
  index.load()
  const reloaded = index.search(terms, { fuzzy: false }).scores

  assert.equal(index.n, memoryStats.n)
  assert.ok(Math.abs(index.avgdl - memoryStats.avgdl) < 1e-12, `avgdl 漂移：${memoryStats.avgdl} vs ${index.avgdl}`)
  assert.deepEqual([...index.df.entries()].sort(), [...memoryStats.df.entries()].sort())
  assert.deepEqual([...index.lengths.entries()].sort(), [...memoryStats.lengths.entries()].sort())
  assert.deepEqual([...reloaded.keys()].sort(), [...memoryScores.keys()].sort())
  for (const [id, score] of memoryScores) {
    const fresh = reloaded.get(id)
    assert.ok(Math.abs(score - fresh) < 1e-9, `${id} 打分漂移：${score} vs ${fresh}`)
  }
  assert.equal(index.n, docs.size)
  assert.equal(memoryScores.has('d2'), true)
  db.close()
})
