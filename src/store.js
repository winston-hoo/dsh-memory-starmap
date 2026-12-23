// 本地存储：按工作区一本库，SQLite 单文件。不联网、不外传。
// 目录：~/.dsh/plugins-data/memory-starmap/<workspace-slug>/memory.sqlite
//
// 这一层的职责只有三件：把 json 存稳、把常用查询压到 SQL 里、保证「只整理不删除」。
// 检索排序不在这里——排序和倒排索引是同一条链（index-db.js + tools.js）。
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { brightness } from './graph.js'
import { stateOf } from './item.js'
import { deriveFloor } from './floor.js'
import { InvertedIndex } from './index-db.js'

const ROOT = join(homedir(), '.dsh', 'plugins-data', 'memory-starmap')
const SCHEMA = 3
const FIELDS_COLS = 'id, at, last_hit, tier, secrecy, region, context, state, hash, text, floor'
const FIELDS_UPDATE = `at=excluded.at, last_hit=excluded.last_hit, tier=excluded.tier, secrecy=excluded.secrecy,
  region=excluded.region, context=excluded.context, state=excluded.state, hash=excluded.hash, text=excluded.text, floor=excluded.floor`
const UPSERT_FIELDS = `INSERT INTO item_fields (${FIELDS_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET ${FIELDS_UPDATE}`

/** 工作区 → 目录名：先规范化再哈希，避免 `D:\x` 与 `D:/x` 被当成两个工作区。 */
export function workspaceSlug(cwd) {
  const key = String(cwd || 'default')
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase() || 'default'
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 8)
  const tail = key.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '').slice(-32) || 'default'
  return `${tail}-${hash}`
}

const stores = new Map()

export function openStore(cwd) {
  const slug = workspaceSlug(cwd)
  const hit = stores.get(slug)
  if (hit) return hit
  const dir = join(ROOT, slug)
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'memory.sqlite'))
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 2000;')
  const store = new MemoryStore(db, dir, slug, cwd)
  stores.set(slug, store)
  return store
}

export class MemoryStore {
  constructor(db, dir, slug, cwd) {
    this.db = db
    this.dir = dir
    this.slug = slug
    this.cwd = cwd
    this.#migrate()
    // 检索索引跟着库走：所有写入都收口在下面几个方法里，索引和 items 同生共死。
    // 之前索引由调用方（tools/autocapture/面板路由）各自维护，漏一处就静默失效。
    this.index = new InvertedIndex(db)
    this.index.migrate()
  }

  #migrate() {
    const version = this.db.prepare('PRAGMA user_version').get().user_version || 0
    if (version > SCHEMA) throw new Error(`记忆库版本 ${version} 比插件新，拒绝写入`)
    if (version === SCHEMA) return
    this.db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS audit_kind ON audit(kind, at DESC);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, json TEXT NOT NULL);
      COMMIT;
    `)
    // 投影列：让「按状态筛、按时间排、按项目捞」走索引，不用全表 parse JSON
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS item_fields (
          id TEXT PRIMARY KEY,
          at INTEGER NOT NULL DEFAULT 0,
          last_hit INTEGER NOT NULL DEFAULT 0,
          tier INTEGER NOT NULL DEFAULT 2,
          secrecy INTEGER NOT NULL DEFAULT 1,
          region TEXT NOT NULL DEFAULT 'knowledge',
          context TEXT NOT NULL DEFAULT '',
          state TEXT NOT NULL DEFAULT 'live',
          hash TEXT NOT NULL DEFAULT '',
          text TEXT NOT NULL DEFAULT '',
          floor TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS item_fields_at ON item_fields(at DESC);
        CREATE INDEX IF NOT EXISTS item_fields_state ON item_fields(state, at DESC);
        CREATE INDEX IF NOT EXISTS item_fields_ctx ON item_fields(context);
        CREATE INDEX IF NOT EXISTS item_fields_hash ON item_fields(hash);
      `)
      // v2 → v3：补楼层列并按当前分层规则全量重建投影（旧库没有 floor 列，也没存派生层）
      const cols = new Set(this.db.prepare('PRAGMA table_info(item_fields)').all().map((c) => c.name))
      if (!cols.has('floor')) this.db.exec(`ALTER TABLE item_fields ADD COLUMN floor TEXT NOT NULL DEFAULT ''`)
      this.db.exec('CREATE INDEX IF NOT EXISTS item_fields_floor ON item_fields(floor, at DESC)')
      const rows = this.db.prepare('SELECT json FROM items').all()
      this.db.exec('DELETE FROM item_fields')
      const ins = this.db.prepare(UPSERT_FIELDS)
      for (const row of rows) {
        try { ins.run(...fieldsOf(JSON.parse(row.json))) } catch {}
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA}`)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  close() {
    try { this.db.close() } catch {}
    stores.delete(this.slug)
  }

  // ---------- items ----------

  all() {
    return this.db.prepare('SELECT json FROM items ORDER BY rowid').all().map((r) => JSON.parse(r.json))
  }

  /** 只要 id + 正文等热字段，用于批量展示/星图，比 all() 省一半内存。 */
  idTexts(limit = 0) {
    const sql = 'SELECT id, text, at, region, state, secrecy, hash FROM item_fields ORDER BY at DESC' + (limit > 0 ? ' LIMIT ' + Math.floor(limit) : '')
    return this.db.prepare(sql).all()
  }

  /** 存量修复用：一次拿到判级要用的全部热字段 + 召回计数，避免为了几十条把全库 parse。 */
  classifyRows() {
    return this.db.prepare(`SELECT id, text, at, last_hit, tier, secrecy, region, context, state, hash, floor
      FROM item_fields ORDER BY at DESC`).all()
  }

  /** 只改热字段里的几列（存量修复用，不动 json 正文）。 */
  patchFields(id, patch = {}) {
    const sets = []
    const args = []
    for (const [col, val] of Object.entries(patch)) {
      if (!['tier', 'region', 'state', 'secrecy', 'floor'].includes(col)) continue
      sets.push(col + ' = ?')
      args.push(val)
    }
    if (!sets.length) return 0
    return this.db.prepare(`UPDATE item_fields SET ${sets.join(', ')} WHERE id = ?`).run(...args, String(id)).changes
  }

  get(id) {
    const row = this.db.prepare('SELECT json FROM items WHERE id = ?').get(String(id))
    return row ? JSON.parse(row.json) : null
  }

  findByHash(hash) {
    if (!hash) return null
    const hit = this.db.prepare('SELECT json FROM items WHERE id = (SELECT id FROM item_fields WHERE hash = ? LIMIT 1)').get(String(hash))
    return hit ? JSON.parse(hit.json) : null
  }

  /** 全量原子写入（导入、批量修复用）。 */
  replaceAll(items) {
    const list = Array.isArray(items) ? items.filter((x) => x && typeof x.id === 'string') : []
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec('DELETE FROM items')
      this.db.exec('DELETE FROM item_fields')
      const ins = this.db.prepare('INSERT INTO items (id, json) VALUES (?, ?)')
      for (const item of list) ins.run(item.id, JSON.stringify(item))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.reindexFields(list)
    this.index.rebuild(list)
    return list.length
  }

  save(item) {
    if (!item || typeof item.id !== 'string' || !item.id) throw new Error('记忆缺少 id')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('INSERT INTO items (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json')
        .run(item.id, JSON.stringify(item))
      this.db.prepare(UPSERT_FIELDS)
        .run(...fieldsOf(item))
      this.index.upsert(item)
      this.db.exec('COMMIT')
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch {}
      this.index.invalidate()
      throw error
    }
    return item
  }

  saveMany(items) {
    if (!Array.isArray(items) || !items.length) return 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const ins = this.db.prepare('INSERT INTO items (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json')
      for (const item of items) if (item?.id) ins.run(item.id, JSON.stringify(item))
      const list = items.filter((item) => item?.id)
      this.reindexFields(list)
      for (const item of list) this.index.upsert(item)
      this.db.exec('COMMIT')
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch {}
      this.index.invalidate()
      throw error
    }
    return items.length
  }

  remove(id) {
    const key = String(id)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('DELETE FROM item_fields WHERE id = ?').run(key)
      const changes = this.db.prepare('DELETE FROM items WHERE id = ?').run(key).changes
      this.index.remove(key)
      this.db.exec('COMMIT')
      return changes > 0
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch {}
      this.index.invalidate()
      throw error
    }
  }

  reindexFields(items) {
    const list = Array.isArray(items) ? items : []
    if (!list.length) return 0
    const ins = this.db.prepare(UPSERT_FIELDS)
    for (const item of list) if (item?.id) ins.run(...fieldsOf(item))
    return list.length
  }

  // ---------- 查询 ----------

  /**
   * 面板用的分页查询。走 item_fields 筛，只把选中的那 20 条 parse 成完整 json。
   * state 支持 live/dormant/outdated/superseded/archived/fading（fading = 亮但快灭）。
   */
  page({ page = 0, size = 20, q = '', region = '', secrecy = '', state = '', floor = '', now = Date.now() } = {}) {
    const take = Math.max(1, Math.min(500, Number(size) || 20))
    const skip = Math.max(0, Number(page) || 0) * take
    const where = []
    const params = []
    if (region) { where.push('region = ?'); params.push(String(region)) }
    if (floor) { where.push('f.floor = ?'); params.push(String(floor)) }
    if (secrecy !== '' && secrecy !== null && secrecy !== undefined) { where.push('secrecy = ?'); params.push(Number(secrecy)) }
    const st = String(state || '')
    // 状态是派生量：和 sweep 用同一个 now，跨天/跨测试才不会一个说活一个说睡
    const hasInvalid = `COALESCE(json_extract(i.json, '$.invalidAt'), NULL) IS NOT NULL`
    const hasArchived = `COALESCE(json_extract(i.json, '$.archivedAt'), NULL) IS NOT NULL`
    const hasDormant = `COALESCE(json_extract(i.json, '$.dormantAt'), NULL) IS NOT NULL`
    const hasSuperseded = `COALESCE(json_extract(i.json, '$.supersededBy'), NULL) IS NOT NULL`
    if (st === 'live') where.push(`NOT ${hasArchived} AND NOT ${hasDormant} AND NOT ${hasInvalid} AND NOT ${hasSuperseded}`)
    else if (st === 'dormant') where.push(`${hasDormant} AND NOT ${hasArchived}`)
    else if (st === 'outdated') where.push(`${hasInvalid} AND NOT ${hasArchived}`)
    else if (st === 'superseded') where.push(`${hasSuperseded} AND NOT ${hasArchived}`)
    else if (st === 'archived') where.push(hasArchived)
    else if (st && st !== 'all' && st !== 'fading') where.push('state = ?', params.push(st))

    const clause = where.length ? ' WHERE ' + where.join(' AND ') : ''
    const kw = String(q || '').trim().toLowerCase()
    const base = `FROM item_fields f JOIN items i ON i.id = f.id`
    let ids
    if (kw) {
      // 搜索走 LIKE 只是为了「面板里翻条」；模型召回走倒排索引，两者不混用
      const hits = this.db.prepare(`SELECT f.id FROM item_fields f JOIN items i ON i.id = f.id${clause}${clause ? ' AND' : ' WHERE'} lower(f.text) LIKE ? ORDER BY f.at DESC`).all(...params, `%${kw}%`)
      ids = hits.map((r) => r.id)
    } else {
      ids = this.db.prepare(`SELECT f.id ${base}${clause} ORDER BY f.at DESC`).all(...params).map((r) => r.id)
    }

    let total = ids.length
    let slice = ids.slice(skip, skip + take)
    if (st === 'fading') {
      slice = slice.filter((id) => {
        const it = this.get(id)
        if (!it) return false
        if (it.archivedAt || it.dormantAt || Number(it.tier) === 0) return false
        return brightness({ S: it.S, lastHit: it.lastHit }, it, now) < 0.35
      })
      total = slice.length + skip
    }
    const list = slice.map((id) => this.get(id)).filter(Boolean)
    return { total, page: Math.max(0, Number(page) || 0), size: take, list }
  }

  /** 计数走 SQL，不再为了一个数字把全库 parse 一遍。 */
  stats(now = Date.now()) {
    const q = (sql) => this.db.prepare(sql).get()?.n || 0
    const byRegion = {}
    const bySecrecy = {}
    const byFloor = {}
    for (const row of this.db.prepare('SELECT region, COUNT(*) n FROM item_fields GROUP BY region').all()) byRegion[row.region] = row.n
    for (const row of this.db.prepare('SELECT secrecy, COUNT(*) n FROM item_fields GROUP BY secrecy').all()) bySecrecy[row.secrecy] = row.n
    for (const row of this.db.prepare("SELECT floor, COUNT(*) n FROM item_fields GROUP BY floor").all()) if (row.floor) byFloor[row.floor] = row.n
    const total = q('SELECT COUNT(*) n FROM item_fields') || q('SELECT COUNT(*) n FROM items')
    return {
      total,
      live: q("SELECT COUNT(*) n FROM item_fields WHERE state = 'live'"),
      dormant: q("SELECT COUNT(*) n FROM item_fields WHERE state = 'dormant'"),
      outdated: q("SELECT COUNT(*) n FROM item_fields WHERE state IN ('outdated','superseded')"),
      superseded: q("SELECT COUNT(*) n FROM item_fields WHERE state = 'superseded'"),
      archived: q("SELECT COUNT(*) n FROM item_fields WHERE state = 'archived'"),
      permanent: q('SELECT COUNT(*) n FROM item_fields WHERE tier = 0'),
      sessions: q("SELECT COUNT(DISTINCT json_extract(json, '$.sessionId')) n FROM items WHERE json_extract(json, '$.sessionId') IS NOT NULL"),
      byRegion,
      bySecrecy,
      byFloor,
      lastWriteAt: (() => {
        try { return this.db.prepare('SELECT MAX(json_extract(json, \'$.stamp.at\')) n FROM items').get()?.n || 0 } catch { return now }
      })(),
    }
  }

  // ---------- kv / layout 缓存 ----------

  getJson(key, fallback = null) {
    const row = this.db.prepare('SELECT json FROM kv WHERE key = ?').get(String(key))
    if (!row) return fallback
    try { return JSON.parse(row.json) } catch { return fallback }
  }

  setJson(key, value) {
    this.db.prepare('INSERT INTO kv (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json')
      .run(String(key), JSON.stringify(value))
    return value
  }

  /** 布局缓存只存坐标/分组，不存正文，删库不影响记忆本身。 */
  getLayout() {
    return this.getJson('layout', null)
  }

  setLayout(layout) {
    const slim = layout && typeof layout === 'object'
      ? { version: layout.version, radius: layout.radius, groups: layout.groups, clusters: layout.clusters, childOf: layout.childOf, memberships: layout.memberships || {}, at: Date.now() }
      : null
    return this.setJson('layout', slim)
  }

  // ---------- 审计 ----------

  audit(kind, detail) {
    const info = this.db.prepare('INSERT INTO audit (at, kind, detail) VALUES (?, ?, ?)')
      .run(Date.now(), String(kind), typeof detail === 'string' ? detail : JSON.stringify(detail ?? {}))
    return Number(info.lastInsertRowid || 0)
  }

  audits(limit = 50) {
    return this.db.prepare('SELECT id, at, kind, detail FROM audit ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(500, Number(limit) || 50)))
      .map((r) => ({ id: r.id, at: r.at, kind: r.kind, detail: (() => { try { return JSON.parse(r.detail) } catch { return r.detail } })() }))
  }

  /** 单条审计（带快照），供撤销操作按 id 回滚。 */
  auditById(id) {
    const r = this.db.prepare('SELECT id, at, kind, detail FROM audit WHERE id = ?').get(Number(id) || 0)
    if (!r) return null
    return { id: r.id, at: r.at, kind: r.kind, detail: (() => { try { return JSON.parse(r.detail) } catch { return r.detail } })() }
  }

  /** 某条审计是否已被撤销过：撤销记录本身是 audit-undo 行，undoneId 指向原审计。 */
  isAuditUndone(id) {
    return Boolean(this.db.prepare("SELECT 1 AS x FROM audit WHERE kind = 'audit-undo' AND detail LIKE ? LIMIT 1").get('%"undoneId":' + Number(id) + '%'))
  }

  /** 审计汇总：面板的「治理」页要看各动作次数和最近一次。 */
  auditSummary(days = 30) {
    const since = Date.now() - Math.max(1, days) * 86400000
    const rows = this.db.prepare('SELECT kind, COUNT(*) n, MAX(at) last FROM audit WHERE at >= ? GROUP BY kind ORDER BY n DESC').all(since)
    return rows.map((r) => ({ kind: r.kind, count: r.n, lastAt: r.last }))
  }
}

function fieldsOf(item) {
  return [
    String(item.id),
    Number(item.at) || 0,
    Number(item.lastHit) || 0,
    Number.isFinite(item.tier) ? item.tier : 2,
    Number.isFinite(item.secrecy) ? item.secrecy : 1,
    item.region || 'knowledge',
    item.context || '',
    stateOf(item),
    item.stamp?.hash || '',
    String(item.text || ''),
    deriveFloor(item),
  ]
}
