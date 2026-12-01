// 本地存储：按工作区一本库，SQLite 单文件。不联网、不外传。
// 目录：~/.dsh/plugins-data/memory-starmap/<workspace-slug>/memory.sqlite
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { brightness } from './graph.js'

const ROOT = join(homedir(), '.dsh', 'plugins-data', 'memory-starmap')
const SCHEMA = 1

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
      PRAGMA user_version = ${SCHEMA};
      COMMIT;
    `)
  }

  close() {
    try { this.db.close() } catch {}
    stores.delete(this.slug)
  }

  // ---------- items ----------

  all() {
    return this.db.prepare('SELECT json FROM items ORDER BY rowid').all().map((r) => JSON.parse(r.json))
  }

  get(id) {
    const row = this.db.prepare('SELECT json FROM items WHERE id = ?').get(String(id))
    return row ? JSON.parse(row.json) : null
  }

  /** 全量原子写入（导入、批量修复用）。 */
  replaceAll(items) {
    const list = Array.isArray(items) ? items.filter((x) => x && typeof x.id === 'string') : []
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec('DELETE FROM items')
      const ins = this.db.prepare('INSERT INTO items (id, json) VALUES (?, ?)')
      for (const item of list) ins.run(item.id, JSON.stringify(item))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return list.length
  }

  save(item) {
    if (!item || typeof item.id !== 'string' || !item.id) throw new Error('记忆缺少 id')
    this.db.prepare('INSERT INTO items (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json')
      .run(item.id, JSON.stringify(item))
    return item
  }

  saveMany(items) {
    if (!Array.isArray(items) || !items.length) return 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const ins = this.db.prepare('INSERT INTO items (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json')
      for (const item of items) if (item?.id) ins.run(item.id, JSON.stringify(item))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return items.length
  }

  remove(id) {
    return this.db.prepare('DELETE FROM items WHERE id = ?').run(String(id)).changes > 0
  }

  // ---------- 查询 ----------

  page({ page = 0, size = 20, q = '', region = '', secrecy = '', state = '' } = {}) {
    const kw = String(q || '').trim().toLowerCase()
    const minSecrecy = secrecy === '' ? null : Number(secrecy)
    const all = this.all().filter((it) => {
      if (region && it.region !== region) return false
      if (minSecrecy !== null && Number(it.secrecy) !== minSecrecy) return false
      if (state === 'live' && (it.invalidAt || it.archivedAt || it.dormantAt)) return false
      if (state === 'outdated' && !it.invalidAt) return false
      if (state === 'archived' && !it.archivedAt) return false
      if (state === 'dormant' && (!it.dormantAt || it.archivedAt)) return false
      if (state === 'fading') {
        if (it.archivedAt || it.dormantAt || Number(it.tier) === 0) return false
        if (brightness({ S: it.S, lastHit: it.lastHit }, it) >= 0.35) return false
      }
      if (kw) {
        const hay = [it.text, ...(it.tags || []), it.quote || ''].join(' ').toLowerCase()
        if (!hay.includes(kw)) return false
      }
      return true
    })
    all.sort((a, b) => (b.at || 0) - (a.at || 0))
    const total = all.length
    const start = Math.max(0, Number(page) || 0) * Math.max(1, Number(size) || 20)
    return { total, page: Number(page) || 0, size: Number(size) || 20, list: all.slice(start, start + (Number(size) || 20)) }
  }

  stats(now = Date.now()) {
    const all = this.all()
    const count = (fn) => all.filter(fn).length
    const byRegion = {}
    const bySecrecy = {}
    for (const it of all) {
      byRegion[it.region || 'knowledge'] = (byRegion[it.region || 'knowledge'] || 0) + 1
      bySecrecy[it.secrecy ?? 1] = (bySecrecy[it.secrecy ?? 1] || 0) + 1
    }
    return {
      total: all.length,
      live: count((it) => !it.invalidAt && !it.archivedAt && !it.dormantAt),
      dormant: count((it) => Boolean(it.dormantAt) && !it.archivedAt),
      outdated: count((it) => Boolean(it.invalidAt) && !it.archivedAt),
      archived: count((it) => Boolean(it.archivedAt)),
      permanent: count((it) => it.tier === 0),
      sessions: new Set(all.map((it) => it.sessionId).filter(Boolean)).size,
      byRegion,
      bySecrecy,
      lastWriteAt: all.reduce((m, it) => Math.max(m, it.stamp?.at || it.at || 0), 0),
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
      ? { version: layout.version, radius: layout.radius, groups: layout.groups, clusters: layout.clusters, childOf: layout.childOf, at: Date.now() }
      : null
    return this.setJson('layout', slim)
  }

  // ---------- 审计 ----------

  audit(kind, detail) {
    this.db.prepare('INSERT INTO audit (at, kind, detail) VALUES (?, ?, ?)')
      .run(Date.now(), String(kind), typeof detail === 'string' ? detail : JSON.stringify(detail ?? {}))
  }

  audits(limit = 50) {
    return this.db.prepare('SELECT at, kind, detail FROM audit ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(500, Number(limit) || 50)))
      .map((r) => ({ at: r.at, kind: r.kind, detail: (() => { try { return JSON.parse(r.detail) } catch { return r.detail } })() }))
  }
}
