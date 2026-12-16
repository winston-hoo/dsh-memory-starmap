// 倒排索引 + BM25。跟着 items 表增量维护，一条记忆一份词表。
// 为什么不用 SQLite FTS5：Windows 的 node:sqlite 没带中文分词器，unicode61 会把
// 一整句中文切成一个 token，等于没索引。自建倒排反而更可控，也方便做词形回退。
import { termFreq, bigramsOf } from './query.js'

const K1 = 1.2
const B = 0.75
const SCHEMA = 2

/** 一条记忆参与索引的全部文本：正文 + 标签 + 锚点 + 原话。 */
export function indexText(item) {
  return [
    item?.text || '',
    (item?.tags || []).join(' '),
    item?.context || '',
    item?.quote && item.quote !== item.text ? item.quote : '',
  ].join('\n')
}

/**
 * 索引词表 = 去噪后的原子词 + 原文全部 bigram。
 * 后者是「停车场」能靠「停车」「车场」被找到的唯一途径——中文没有分词器时，
 * 这是最可靠的一条路。bigram 量大但都是 2 字，存储和内存都可接受。
 */
export function indexTerms(item) {
  const text = indexText(item)
  const terms = termFreq(text)
  for (const g of bigramsOf(text)) terms.set(g, (terms.get(g) || 0) + 1)
  return terms
}

export class InvertedIndex {
  constructor(db) {
    this.db = db
    this.postings = null // term → Map(itemId → tf)
    this.df = new Map() // term → 文档数
    this.lengths = new Map() // itemId → 词数
    this.avgdl = 1
    this.n = 0
  }

  /** 建表。老库第一次打开时从 items 全量重建。 */
  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS idx_terms (term TEXT NOT NULL, item_id TEXT NOT NULL, tf INTEGER NOT NULL, PRIMARY KEY (term, item_id));
      CREATE INDEX IF NOT EXISTS idx_terms_item ON idx_terms(item_id);
      CREATE TABLE IF NOT EXISTS idx_meta (key TEXT PRIMARY KEY, json TEXT NOT NULL);
    `)
    const rebuilt = this.db.prepare('SELECT json FROM idx_meta WHERE key = ?').get('built')
    if (rebuilt) {
      // 老库可能只有一半索引（或上次写到一半崩了）：条数对不上就全量重建。
      try {
        const meta = JSON.parse(rebuilt.json)
        const itemCount = this.db.prepare('SELECT COUNT(*) n FROM items').get().n
        const indexed = this.db.prepare('SELECT COUNT(DISTINCT item_id) n FROM idx_terms').get().n
        if (Number(meta.count) === itemCount && indexed === itemCount) return false
      } catch { /* 元数据损坏，按未建处理 */ }
    }
    this.rebuild()
    return true
  }

  /** 全量重建：只在迁移或手动 reindex 时跑。 */
  rebuild(items = null) {
    const rows = items || this.db.prepare('SELECT json FROM items').all().map((r) => JSON.parse(r.json))
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec('DELETE FROM idx_terms')
      const ins = this.db.prepare('INSERT INTO idx_terms (term, item_id, tf) VALUES (?, ?, ?) ON CONFLICT(term, item_id) DO UPDATE SET tf = excluded.tf')
      for (const item of rows) {
        for (const [term, tf] of indexTerms(item)) ins.run(term, item.id, tf)
      }
      this.db.prepare('INSERT INTO idx_meta (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json')
        .run('built', JSON.stringify({ at: Date.now(), count: rows.length }))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.postings = null
    this.load()
    return rows.length
  }

  /** 有增删改时调用；条目 id 变了也走这里。 */
  upsert(item) {
    const id = String(item.id)
    const terms = indexTerms(item)
    this.db.prepare('DELETE FROM idx_terms WHERE item_id = ?').run(id)
    const ins = this.db.prepare('INSERT INTO idx_terms (term, item_id, tf) VALUES (?, ?, ?) ON CONFLICT(term, item_id) DO UPDATE SET tf = excluded.tf')
    for (const [term, tf] of terms) ins.run(term, id, tf)
    // 内存态已加载时做等价的增量替换，避免每次写入都整表重载；
    // 未加载就保持 null，下次查询时从已提交的 idx_terms 重建。
    if (this.postings) {
      this.#forget(id)
      this.#remember(id, terms)
    }
  }

  remove(id) {
    const key = String(id)
    this.db.prepare('DELETE FROM idx_terms WHERE item_id = ?').run(key)
    if (this.postings) this.#forget(key)
  }

  /** 事务回滚或外部改动后，丢弃内存态，下次查询重新从库里加载。 */
  invalidate() {
    this.postings = null
  }

  /** 索引里的脏数据（指向已删除条目）顺手清掉。 */
  prune(validIds) {
    const valid = validIds instanceof Set ? validIds : new Set(validIds || [])
    const ids = this.db.prepare('SELECT DISTINCT item_id FROM idx_terms').all().map((r) => r.item_id)
    let removed = 0
    for (const id of ids) {
      if (valid.has(id)) continue
      this.db.prepare('DELETE FROM idx_terms WHERE item_id = ?').run(id)
      removed += 1
    }
    if (removed) this.postings = null
    return removed
  }

  #forget(id) {
    if (!this.postings) return
    const len = this.lengths.get(id) || 0
    const oldN = this.n
    if (this.lengths.delete(id)) this.n = Math.max(0, oldN - 1)
    for (const [term, list] of this.postings) {
      if (list.delete(id)) {
        const df = (this.df.get(term) || 1) - 1
        if (df <= 0) { this.postings.delete(term); this.df.delete(term) } else this.df.set(term, df)
      }
    }
    // 旧均值对应 oldN 篇文档；先减掉这篇的总长度，再除以剩余篇数。
    this.avgdl = this.n > 0 ? Math.max(1, (this.avgdl * oldN - len) / this.n) : 1
  }

  /** 与 #forget 对称：把一篇刚写入的文档并入已加载的内存索引。 */
  #remember(id, terms) {
    if (!this.postings) return
    let added = 0
    for (const [term, tf] of terms) {
      let list = this.postings.get(term)
      if (!list) { list = new Map(); this.postings.set(term, list) }
      if (!list.has(id)) this.df.set(term, (this.df.get(term) || 0) + 1)
      list.set(id, tf)
      this.lengths.set(id, (this.lengths.get(id) || 0) + tf)
      added += tf
    }
    const oldN = this.n
    this.avgdl = (this.avgdl * oldN + added) / (oldN + 1)
    this.n = oldN + 1
  }

  /** 惰性加载到内存：200 条库约 3ms，3000 条也能压到 30ms 内。 */
  load() {
    if (this.postings) return this
    const postings = new Map()
    const df = new Map()
    const lengths = new Map()
    let total = 0
    for (const row of this.db.prepare('SELECT term, item_id, tf FROM idx_terms').all()) {
      let list = postings.get(row.term)
      if (!list) { list = new Map(); postings.set(row.term, list) }
      const prev = list.get(row.item_id) || 0
      list.set(row.item_id, prev + row.tf)
      df.set(row.term, (df.get(row.term) || 0) + (prev ? 0 : 1))
      lengths.set(row.item_id, (lengths.get(row.item_id) || 0) + row.tf)
      total += row.tf
    }
    this.postings = postings
    this.df = df
    this.lengths = lengths
    this.n = lengths.size
    this.avgdl = this.n > 0 ? Math.max(1, total / this.n) : 1
    return this
  }

  get size() {
    this.load()
    return this.n
  }

  /** 某个词在库里的文档频次，用于「太常见的词」降权。 */
  freqOf(term) {
    this.load()
    return this.df.get(term) || 0
  }

  /**
   * BM25 打分。返回 Map(itemId → { score, terms:Set })。
   *
   * 三级命中：
   *   1) 原词直接命中（整词 or 去噪词，或索引里的 bigram）
   *   2) 词→bigram 展开：查询词「停车场」在索引里没有，就用它的 bigram「停车」「车场」去命中 —— 打 0.55 折
   *   3) 拼写近邻：英文词错一个字母（flase→false、failure→failed）—— 打 0.72 折
   */
  search(terms, { fuzzy = true, maxFuzzyTerms = 400 } = {}) {
    this.load()
    const scores = new Map()
    const matched = new Map()
    const N = Math.max(1, this.n)

    const apply = (term, weight = 1, as = term) => {
      const list = this.postings.get(term)
      if (!list) return false
      const df = Math.max(1, this.df.get(term) || list.size)
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
      for (const [id, tf] of list) {
        const dl = this.lengths.get(id) || 1
        const denom = tf + K1 * (1 - B + (B * dl) / this.avgdl)
        const gain = weight * idf * (tf * (K1 + 1)) / denom
        scores.set(id, (scores.get(id) || 0) + gain)
        let set = matched.get(id)
        if (!set) { set = new Set(); matched.set(id, set) }
        set.add(as)
      }
      return true
    }

    /**
     * 中文整段词没有原样命中时，用它的 bigram 去索引里找（文档侧存了全文 bigram）。
     * 「停车场」靠「停车」「车场」命中，「弱匹配」靠「匹配」命中——这是中文没有分词器时
     * 唯一可靠的模糊通道，并且覆盖率仍按「原始查询词」算，不会因为展开而虚高。
     */
    const applyBigram = (term, weight = 1) => {
      if (!/[\u3400-\u4dbf\u4e00-\u9fff]/.test(term)) return false
      const grams = [...bigramsOf(term)].filter((g) => this.postings.has(g))
      if (!grams.length) return false
      const per = weight * 0.55 / Math.max(1, Math.sqrt(grams.length))
      for (const g of grams) apply(g, per, term)
      return true
    }

    for (const term of terms) {
      // 原词命中不一定代表「整词被理解」：中文索引里同时存了整段词和 bigram，
      // 「打不开」会先命中 bigram「打不」。所以整词命中后再补一层 bigram，权重降档。
      apply(term)
      applyBigram(term, 1)
      // 英文/数字词错一个字母也能找到（flase→false、failure→failed）
      if (fuzzy && !/[\u3400-\u4dbf\u4e00-\u9fff]/.test(term) && !this.postings.has(term)) {
        const near = this.#nearTerm(term, maxFuzzyTerms)
        if (near) apply(near, 0.72, term)
      }
    }
    return { scores, matched, N }
  }

  #nearTerm(term, maxScan) {
    if (!term || term.length < 3) return ''
    // 中文整段词不做逐字模糊：成本高、收益低（bigram 展开已经覆盖）
    if (/[\u3400-\u4dbf\u4e00-\u9fff]/.test(term)) return ''
    const head = term.slice(0, 2)
    const tail = term.slice(-2)
    let scanned = 0
    for (const candidate of this.postings.keys()) {
      if (candidate === term) continue
      scanned += 1
      if (scanned > maxScan) break
      if (Math.abs(candidate.length - term.length) > 1) continue
      if (!candidate.startsWith(head) && !candidate.endsWith(tail)) continue
      if (within1(term, candidate)) return candidate
    }
    return ''
  }
}

function within1(a, b) {
  if (a === b) return true
  const la = a.length
  const lb = b.length
  if (Math.abs(la - lb) > 1) return false
  let i = 0
  let j = 0
  let edits = 0
  while (i < la && j < lb) {
    if (a[i] === b[j]) { i += 1; j += 1; continue }
    edits += 1
    if (edits > 1) return false
    if (la > lb) i += 1
    else if (lb > la) j += 1
    else { i += 1; j += 1 }
  }
  return edits + (la - i) + (lb - j) <= 1
}
