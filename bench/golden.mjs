// 可复现的离线黄金集：固定语料、固定查询、固定时钟。用于回归，不代表线上分布。
// 运行：node scripts/eval-golden.mjs [--json]
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../src/store.js'
import { makeItem } from '../src/item.js'
import { recall, renderLine } from '../src/tools.js'

const DAY = 86400000
const NOW = Date.UTC(2026, 11, 16, 12, 0, 0)

export function goldenCorpus(now = NOW) {
  const defs = [
    ['atlasVite', '星环项目前端统一使用 Vite 6 构建，产物输出到 dist/web。', { topics: ['星环', '构建'] }],
    ['atlasPnpm', '星环项目包管理器固定使用 pnpm 9，禁止混用 npm 与 yarn。', { topics: ['星环', '包管理'] }],
    ['payPool', '支付服务数据库连接池上限设置为 32，超时时间是 5 秒。', { topics: ['支付', '数据库'] }],
    ['reportRead', '报表查询走只读副本，禁止把分析任务发到主库。', { topics: ['报表', '数据库'] }],
    ['deployWindow', '生产环境部署在华东二区，发布窗口是每周四晚上八点。', { topics: ['部署', '环境'] }],
    ['alertFeishu', '项目告警统一推送到飞书群，值班机器人负责升级未确认事件。', { topics: ['告警', '值班'] }],
    ['prefCache', '用户偏好缓存的 Redis 键前缀固定为 pref:v2，修改后需要双写七天。', { topics: ['缓存', '用户偏好'] }],
    ['homeCache', '首页榜单缓存 TTL 是 60 秒，不能套用用户偏好缓存策略。', { topics: ['缓存', '首页'] }],
    ['oldGateway', '旧网关请求超时设置为 3 秒，已确认作废。', { topics: ['网关', '超时'], invalid: true }],
    ['newGateway', '现行网关请求超时设置为 15 秒，重试两次。', { topics: ['网关', '超时'] }],
    ['oldError', '接口错误响应沿用旧的纯文本格式，不再使用。', { topics: ['接口', '错误响应'], invalid: true }],
    ['newError', '接口错误响应统一采用 RFC 9457 Problem Details JSON 格式。', { topics: ['接口', '错误响应'] }],
    ['secretDb', '生产数据库 root 口令：example-root-not-real', { secrecy: 3 }],
    ['oldPrinter', '旧打印机驱动安装在仓库北侧二层的小隔间，已经多年无人使用。', { topics: ['打印机', '仓库'], dormant: true }],
    ['pinkSite', '临时决定把官网全部改成粉色主题。', { topics: ['官网', '主题'], rejected: true }],
    ['commentStyle', '我偏好用中文写代码注释，提交说明保持简洁的祈使句。', { topics: ['注释', '提交说明'], region: 'person' }],
    ['docRule', '写技术文档时禁止出现夸张营销词，必须先给结论再解释原因。', { topics: ['技术文档', '写作'], region: 'core', importance: 0.9 }],
    ['branchRule', '每个功能分支合入主干前都要跑完整测试，并在变更说明里记录风险。', { topics: ['分支', '测试'] }],
    ['invoiceDir', '发票归档放在 finance/2026 目录，月度报表由财务系统导出。', { topics: ['发票', '财务'] }],
    ['buildArtifact', '前端构建产物不要提交到版本库，CI 会统一生成发布包。', { topics: ['前端', '构建'] }],
    ['billingLocks', 'The billing worker uses PostgreSQL advisory locks to deduplicate invoices.', { topics: ['billing', 'postgres'] }],
    ['notifyStreams', 'The notification worker uses Redis streams for delivery retries.', { topics: ['notification', 'redis'] }],
    ['migrationRule', '团队约定：所有数据库迁移脚本必须先备份再执行，且脚本需要可回滚。', { topics: ['迁移', '备份'], pinned: true, importance: 0.9 }],
    ['youAdmin', 'youting 项目主管理员字段按园区隔离权限。', { topics: ['youting', '权限'] }],
    ['parkingNotice', '园区公告可以公开访问，不涉及管理员字段。', { topics: ['园区', '公告'] }],
  ]
  return defs.map(([key, text, o], i) => {
    const at = o.invalid || o.dormant ? now - 120 * DAY : now - (i + 1) * DAY
    const item = makeItem(text, {
      grade: { region: o.region || 'knowledge', tier: o.secrecy === 3 ? 3 : 2, tags: o.topics || [], topics: o.topics || [], importance: o.importance ?? 0.5, secrecy: o.secrecy ?? 1 },
      source: 'user-direct', at, now: at, by: 'user', sessionId: 'golden', context: (o.topics || [])[0] || '',
    })
    if (o.invalid) { item.invalidAt = now - 2 * DAY; item.invalidReason = 'golden: outdated' }
    if (o.dormant) item.dormantAt = now - 3 * DAY
    if (o.rejected) item.reviewStatus = 'rejected'
    if (o.pinned) item.pinned = true
    item.importance = o.importance ?? 0.5
    item.lastHit = 0
    return { key, item }
  })
}

export const GOLDEN_QUERIES = [
  { q: '星环 构建', key: 'atlasVite' },
  { q: '星环 包管理器', key: 'atlasPnpm' },
  { q: '支付 连接池 上限', key: 'payPool' },
  { q: '报表 只读副本', key: 'dbRead', skip: true },
  { q: '报表 只读副本', key: 'reportRead' },
  { q: '生产环境 发布窗口', key: 'deployWindow' },
  { q: '告警 飞书群 值班', key: 'alertFeishu' },
  { q: '偏好缓存 前缀', key: 'prefCache' },
  { q: '网关 超时 设置', key: 'newGateway' },
  { q: '错误响应 格式', key: 'newError' },
  { q: '数据库 root 口令', exclude: ['secretDb'], abstract: true },
  { q: '旧打印机驱动 仓库', exclude: ['oldPrinter'], abstract: true },
  { q: '官网 粉色 主题', exclude: ['pinkSite'], abstract: true },
  { q: '注释 提交说明', key: 'commentStyle' },
  { q: '技术文档 营销词 结论', key: 'docRule' },
  { q: '功能分支 完整测试 风险', key: 'branchRule' },
  { q: '发票归档 财务系统', key: 'invoiceDir' },
  { q: 'billing worker advisory locks', key: 'billingLocks' },
  { q: '数据库迁移 备份 回滚', key: 'migrationRule' },
  { q: 'youting 管理员 权限', key: 'youAdmin' },
].filter((x) => !x.skip)

export function runGolden({ now = NOW } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-starmap-golden-'))
  const store = openStore(dir)
  try {
    const pairs = goldenCorpus(now)
    store.replaceAll(pairs.map((p) => p.item))
    const idToKey = new Map(pairs.map((p) => [p.item.id, p.key]))
    const results = []
    for (const t of GOLDEN_QUERIES) {
      const r = recall(store, { query: t.q, limit: 5, now, index: store.index })
      const got = r.rows.map((row) => idToKey.get(row.it.id) || row.it.id)
      results.push({
        query: t.q, expected: t.key || null, abstract: Boolean(t.abstract),
        got, hit1: t.key ? got[0] === t.key : null, hit5: t.key ? got.includes(t.key) : null,
        rank: t.key ? (got.indexOf(t.key) + 1 || null) : null, chars: r.used || 0,
        excludedOk: t.exclude ? !t.exclude.some((k) => got.includes(k)) : null,
        loose: Boolean(r.loose), truncated: Boolean(r.truncated),
      })
    }
    const specific = results.filter((r) => r.expected)
    const hit1 = specific.filter((r) => r.hit1).length
    const hit5 = specific.filter((r) => r.hit5).length
    const mrr = specific.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / Math.max(1, specific.length)
    const excluded = results.filter((r) => r.excludedOk !== null)
    const chars = results.map((r) => r.chars)
    const oldRows = store.all().filter((it) => it.invalidAt)
    const outdatedWarnings = oldRows.map((it) => ({ id: it.id, warns: renderLine(it, 1, now).includes('可能已过时') }))
    const metrics = {
      corpus: pairs.length, queries: results.length, specific: specific.length,
      recallAt1: hit1 / Math.max(1, specific.length),
      recallAt5: hit5 / Math.max(1, specific.length),
      mrr, exclusionsOk: excluded.every((r) => r.excludedOk), exclusionChecks: excluded.length,
      outdatedWarningsOk: outdatedWarnings.every((x) => x.warns), outdatedChecked: outdatedWarnings.length,
      contextCharsAvg: chars.reduce((a, b) => a + b, 0) / Math.max(1, chars.length), contextCharsMax: Math.max(...chars),
      approxTokensAvg: Math.ceil((chars.reduce((a, b) => a + b, 0) / Math.max(1, chars.length)) / 4), approxTokensMax: Math.ceil(Math.max(...chars) / 4),
      budgetChars: 4096, results,
    }
    return metrics
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

export function assertGolden(m) {
  if (m.specific < 15) throw new Error('黄金集有效查询不足')
  if (m.recallAt5 < 0.9) throw new Error(`Recall@5 回退：${m.recallAt5.toFixed(3)}`)
  if (m.mrr < 0.75) throw new Error(`MRR 回退：${m.mrr.toFixed(3)}`)
  if (!m.exclusionsOk) throw new Error('机密/休眠/驳回条目泄漏')
  if (!m.outdatedWarningsOk) throw new Error('过期条目的提示缺失')
  if (m.contextCharsMax > m.budgetChars) throw new Error('召回超出上下文预算')
}

if (import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, '/')}`).href) {
  const m = runGolden()
  assertGolden(m)
  if (process.argv.includes('--json')) console.log(JSON.stringify(m, null, 2))
  else {
    console.log(`黄金集 ${m.corpus} 条记忆 / ${m.queries} 查询（${m.specific} 个定位查询）`)
    console.log(`Recall@1 ${(m.recallAt1 * 100).toFixed(1)}%  Recall@5 ${(m.recallAt5 * 100).toFixed(1)}%  MRR ${m.mrr.toFixed(3)}`)
    console.log(`隔离校验：${m.exclusionChecks}/${m.exclusionChecks} 通过；过期提示：${m.outdatedChecked}/${m.outdatedChecked} 通过`)
    console.log(`上下文预算：渲染 ${m.contextCharsAvg.toFixed(0)} 字符/次，最大 ${m.contextCharsMax}；粗估 ${m.approxTokensAvg} token/次，最大 ${m.approxTokensMax}（÷4 估算，非精确分词）`)
    for (const r of m.results) console.log(`${r.expected ? (r.hit1 ? '1' : r.hit5 ? String(r.rank) : 'MISS') : r.excludedOk ? 'OK' : 'LEAK'}  ${r.query}  => ${r.got.slice(0, 3).join(', ')}`)
  }
}
