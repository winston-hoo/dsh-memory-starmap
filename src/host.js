// 插件入口（Node 端）：本地 API + 记忆库 + 星图组装。
// 浏览器端只读这里的数据，不做计算。
import { openStore } from './store.js'
import { classify } from './classify.js'
import { makeItem, restamp, revise, hashOf } from './item.js'
import { scanSessions, contextOf } from './extract.js'
import { buildEdges, layoutGraph3d, brightness, regionOf, initialStability, toStarTier } from './graph.js'
import { registerTools, SYSTEM_PROMPT } from './tools.js'
import { mergeInto } from './dedup.js'
import { loadRuntimeConfig, saveRuntimeConfig, CONFIG_FILE } from './config.js'
import { createAutoCapture } from './autocapture.js'
import { createSweeper } from './sweep.js'
import { packRecovery, packetView } from './recovery.js'

export const name = 'memory-starmap'
export const inject = ['webServer']

const PREFIX = '/starmap/api'
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LAYOUT_TTL = 5 * 60 * 1000

// ---------------- HTTP 小工具 ----------------

function reply(res, code, body) {
  const text = JSON.stringify(body)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

async function readBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return {}
  const chunks = []
  for await (const chunk of req) {
    chunks.push(chunk)
    if (chunks.reduce((n, c) => n + c.length, 0) > 4 * 1024 * 1024) throw new Error('请求体太大')
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text)
}

function queryOf(req) {
  try { return new URL(req.url, 'http://127.0.0.1').searchParams } catch { return new URLSearchParams() }
}

function guard(req, res, run) {
  const remote = String(req?.socket?.remoteAddress || '')
  if (remote && !LOOPBACK.has(remote)) return reply(res, 403, { ok: false, message: '只允许本机访问' })
  Promise.resolve()
    .then(() => run(req, res))
    .then((result) => {
      if (result !== undefined) reply(res, 200, result)
    })
    .catch((error) => {
      try { reply(res, 500, { ok: false, message: error?.message || String(error) }) } catch {}
    })
}

// ---------------- 工作区 ----------------

function resolveCwd(ctx) {
  const get = (key) => {
    try { return typeof ctx?.get === 'function' ? ctx.get(key) : undefined } catch { return undefined }
  }
  const probes = [
    () => get('workspace')?.cwd,
    () => get('workspace')?.root,
    () => get('workspaceRegistry')?.current?.cwd,
    () => get('workspaceRegistry')?.current?.root,
    () => get('sessions')?.current?.meta?.cwd,
  ]
  for (const probe of probes) {
    try {
      const value = probe()
      if (typeof value === 'string' && value) return value
    } catch {}
  }
  return process.cwd()
}

function queryService(ctx) {
  try { return typeof ctx?.get === 'function' ? ctx.get('sessionQuery') : null } catch { return null }
}

// ---------------- 星图组装 ----------------

const byNewest = (a, b) => (b.at || 0) - (a.at || 0)

/** L3 机密在列表与星图里默认打码，点「看」才揭示（并留审计）。 */
function maskText(text) {
  const s = String(text || '')
  if (s.length <= 8) return '••••••'
  return s.slice(0, 4) + '••••••' + s.slice(-2)
}

function visibleText(item) {
  return Number(item?.secrecy) >= 3 ? maskText(item.text) : item.text
}

function toGraphItem(item) {
  const S = Number(item.S) > 0 ? Number(item.S) : initialStability(item)
  return { ...item, S, tier: toStarTier(item.tier) }
}

function buildGraph(store, now = Date.now()) {
  const raw = store.all()
  const items = raw.map(toGraphItem)
  const edges = buildEdges(items)
  const cached = store.getLayout()
  const sameSize = cached && Object.keys(cached.clusters || {}).length === items.length
  const fresh = cached && sameSize && now - (cached.at || 0) < LAYOUT_TTL

  let out
  if (fresh) {
    out = { ...cached }
    // 复用时补齐新增条目的坐标，避免出现 (0,0,0) 堆在原点
    const missing = items.filter((it) => !(out.positions || {})[it.id])
    if (missing.length) {
      const recomputed = layoutGraph3d(items, { now, prev: cached })
      out = recomputed
      store.setLayout(out)
    }
  } else {
    out = layoutGraph3d(items, { now, prev: cached })
    store.setLayout(out)
  }

  const positions = out.positions || {}
  const clusters = out.clusters || {}
  const childOf = out.childOf || {}
  const stars = items.map((it) => {
    const p = positions[it.id] || { x: 0, y: 0, z: 0 }
    return {
      id: it.id,
      text: visibleText(it),
      masked: Number(it.secrecy) >= 3,
      about: it.about || '',
      aboutName: it.aboutName || '',
      tags: it.tags || [],
      tier: it.tier,
      importance: Number(it.importance) || 0.5,
      at: it.at,
      lastHit: it.lastHit,
      S: it.S,
      source: it.source,
      region: it.archivedAt ? 'archived' : it.invalidAt ? 'outdated' : regionOf(it),
      hits: Number(it.hits) || 0,
      child: childOf[it.id] || '',
      archivedAt: it.archivedAt || 0,
      invalidAt: it.invalidAt || 0,
      dormantAt: it.dormantAt || 0,
      secrecy: Number(it.secrecy) || 0,
      cwd: it.cwd || '',
      sessionId: it.sessionId || '',
      brightness: brightness({ S: it.S, lastHit: it.lastHit }, it, now),
      x: p.x, y: p.y, z: p.z,
      cluster: clusters[it.id] || '',
    }
  })

  const stats = {
    total: stars.length,
    live: stars.filter((s) => !s.archivedAt && !s.invalidAt).length,
    archived: stars.filter((s) => s.archivedAt).length,
    bright: stars.filter((s) => (s.brightness || 0) >= 0.7).length,
    dim: stars.filter((s) => (s.brightness || 0) < 0.35).length,
    groups: (out.groups || []).length,
    edges: edges.length,
    lastWriteAt: raw.reduce((m, it) => Math.max(m, it.stamp?.at || it.at || 0), 0),
  }

  return {
    ok: true,
    at: now,
    stars,
    edges,
    layout: { version: out.version, radius: out.radius, groups: out.groups || [], clusters },
    stats,
    library: store.stats(now),
  }
}

// ---------------- 写库 ----------------

function addItem(store, text, extra = {}, cfg = {}) {
  const clean = String(text || '').trim()
  if (!clean) throw new Error('内容不能为空')
  if (clean.length > 500) throw new Error('一条记忆最多 500 字，请拆开记')
  const grade = classify(clean, { sessionSecrecy: cfg.defaultSecrecy ?? 1, cwd: extra.cwd || '', force: extra })
  const item = makeItem(clean, {
    grade,
    cwd: extra.cwd || '',
    sessionId: extra.sessionId || '',
    turnSeq: extra.turnSeq ?? null,
    context: extra.context || contextOf(extra.cwd || '', ''),
    source: extra.source || 'manual',
    quote: extra.quote || '',
    at: Number(extra.at) || Date.now(),
    by: extra.by || 'user',
  })
  store.save(item)
  store.audit('add', { id: item.id, secrecy: item.secrecy, tier: item.tier, region: item.region })
  return item
}

/** 入库前先查重：同义句只提升保留期，不新增第二条。（实现见 src/dedup.js） */

// ---------------- 插件入口 ----------------

export function apply(ctx, config = {}) {
  const cfg = {
    autoCapture: false,
    backfillLimit: 200,
    defaultSecrecy: 1,
    cloudExtract: false,
    sweepEnabled: true,
    dormantDays: 60,
    archiveDays: 180,
    ...(config || {}),
    ...loadRuntimeConfig(),
  }
  let store = null
  const getStore = () => {
    if (!store) store = openStore(resolveCwd(ctx))
    return store
  }

  // M1.2 自动抽取：轮次结束把这一轮的候选句判级入库
  const autoCapture = createAutoCapture({
    ctx,
    getStore,
    cfg,
    log: (message) => { try { console.warn('[memory-starmap]', message) } catch {} },
  })

  // M8 自动整理：每 6 小时跑一次三级迁移（休眠 / 归档），永不删除
  const sweeper = cfg.sweepEnabled === false
    ? { run: () => ({ scanned: 0, slept: 0, archived: 0 }), stats: () => ({ enabled: false, runs: 0 }), dispose: () => {} }
    : createSweeper({
      getStore,
      cfg,
      log: (message) => { try { console.warn('[memory-starmap]', message) } catch {} },
    })
  ctx.effect(() => () => { try { sweeper.dispose() } catch {} }, 'memory-starmap: sweep timer')

  ctx.effect(() => () => {
    try { store?.close() } catch {}
    store = null
  }, 'memory-starmap: close store')

  // ---- 模型工具：有 tools 服务才注册，没有也不影响面板 ----
  const service = (key) => {
    try { return typeof ctx?.get === 'function' ? ctx.get(key) : undefined } catch { return undefined }
  }
  const toolsSvc = service('tools')
  if (toolsSvc && typeof toolsSvc.register === 'function') {
    ctx.effect(() => registerTools(toolsSvc, {
      getStore,
      getCwd: () => resolveCwd(ctx),
      cfg,
    }), 'memory-starmap: tools')
  }

  // ---- 系统提示：教模型什么时候记、什么时候查 ----
  const promptSvc = service('systemPrompt')
  if (promptSvc) {
    const addSection = promptSvc.section || promptSvc.context
    if (typeof addSection === 'function') {
      ctx.effect(() => addSection.call(promptSvc, { name: 'memory-starmap', order: 910, text: SYSTEM_PROMPT }), 'memory-starmap: prompt')
    }
  }

  const route = (path, run) => ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PREFIX + path,
    handler: (req, res) => guard(req, res, run),
  }), `memory-starmap: ${path}`)

  // 状态：面板首屏先问这个，知道库在哪、有多少条
  route('/state', async () => {
    const s = getStore()
    return {
      ok: true,
      workspace: resolveCwd(ctx),
      slug: s.slug,
      dir: s.dir,
      store: s.stats(),
      config: cfg,
      sessionQuery: Boolean(queryService(ctx)),
      tools: Boolean(toolsSvc && typeof toolsSvc.register === 'function'),
      toolNames: (() => {
        try {
          // memory 是统一入口，与三个兼容薄壳一起报——少报它，Agent 就不知道能 action=recover
          return ['memory', 'memory_write', 'memory_recall', 'memory_forget'].filter((n) => Boolean(toolsSvc?.get?.(n)))
        } catch { return [] }
      })(),
      prompt: Boolean(promptSvc),
      auto: autoCapture.stats(),
      sweep: sweeper.stats(),
      configFile: CONFIG_FILE,
      version: 1,
    }
  })

  route('/graph', async () => buildGraph(getStore()))

  // 运行时配置：面板里改开关（autoCapture 等），落到 config.json
  route('/config', async (req) => {
    const body = await readBody(req)
    const patch = {}
    if (typeof body.autoCapture === 'boolean') patch.autoCapture = body.autoCapture
    if (Number.isFinite(Number(body.backfillLimit))) patch.backfillLimit = Math.max(5, Math.min(500, Number(body.backfillLimit)))
    if (Number.isFinite(Number(body.defaultSecrecy))) patch.defaultSecrecy = Math.max(0, Math.min(3, Number(body.defaultSecrecy)))
    if (typeof body.sweepEnabled === 'boolean') patch.sweepEnabled = body.sweepEnabled
    if (Number.isFinite(Number(body.dormantDays))) patch.dormantDays = Math.max(3, Math.min(365, Number(body.dormantDays)))
    if (Number.isFinite(Number(body.archiveDays))) patch.archiveDays = Math.max(7, Math.min(730, Number(body.archiveDays)))
    if (!Object.keys(patch).length) return { ok: false, message: '没有要改的配置' }
    const next = saveRuntimeConfig(patch)
    Object.assign(cfg, next)
    try { getStore().audit('config', patch) } catch {}
    return {
      ok: true,
      message: patch.autoCapture === undefined ? '配置已保存' : (patch.autoCapture ? '已打开自动记' : '已关闭自动记'),
      config: {
        autoCapture: cfg.autoCapture,
        backfillLimit: cfg.backfillLimit,
        defaultSecrecy: cfg.defaultSecrecy,
        sweepEnabled: cfg.sweepEnabled,
        dormantDays: cfg.dormantDays,
        archiveDays: cfg.archiveDays,
      },
      file: CONFIG_FILE,
    }
  })

  // M8 立即整理一次（面板「现在整理」按钮）
  route('/sweep', async (req) => {
    const body = await readBody(req)
    const result = sweeper.run(Date.now())
    const s = getStore()
    return {
      ok: true,
      message: body.verbose
        ? `看完 ${result.scanned} 条：休眠 ${result.slept}，归档 ${result.archived}`
        : (result.slept || result.archived
          ? `休眠 ${result.slept} 条，归档 ${result.archived} 条`
          : `看完 ${result.scanned} 条，没有需要整理的`),
      ...result,
      stats: s.stats(),
      sweep: sweeper.stats(),
    }
  })

  route('/library', async (req) => {
    const q = queryOf(req)
    const s = getStore()
    const page = s.page({
      page: Number(q.get('page')) || 0,
      size: Math.min(100, Number(q.get('size')) || 20),
      q: q.get('q') || '',
      region: q.get('region') || '',
      secrecy: q.get('secrecy') ?? '',
      state: q.get('state') || '',
    })
    return {
      ok: true,
      ...page,
      list: page.list.map((it) => ({ ...it, text: visibleText(it), masked: Number(it.secrecy) >= 3 })),
    }
  })

  // 揭示 L3 原文：显式动作，每次都留审计。
  // 被推翻的旧条目点「查新」时，取取代它的那一条
  route('/memory/get', async (req) => {
    const id = queryOf(req).get('id') || ''
    const it = id ? getStore().get(id) : null
    if (!it) return { ok: false, message: '这条记忆不在了' }
    return { ok: true, item: { ...it, text: visibleText(it), masked: Number(it.secrecy) >= 3 } }
  })

  route('/reveal', async (req) => {
    const body = await readBody(req)
    const s = getStore()
    const item = s.get(body.id)
    if (!item) return { ok: false, message: '这条记忆不在了' }
    s.audit('reveal', { id: item.id, secrecy: item.secrecy })
    return { ok: true, text: item.text, quote: item.quote || '' }
  })

  route('/memory/graph/add', async (req) => {
    const body = await readBody(req)
    const item = addItem(getStore(), body.text, { ...body, cwd: resolveCwd(ctx) }, cfg)
    return { ok: true, message: `已记住（${item.region} / L${item.secrecy} / ${item.tier === 0 ? '永久' : item.tier + '档'}）`, item }
  })

  route('/memory/graph/update', async (req) => {
    const body = await readBody(req)
    const s = getStore()
    const current = s.get(body.id)
    if (!current) return { ok: false, message: '这条记忆不在了' }
    const patch = body.patch && typeof body.patch === 'object' ? body.patch : {}
    const next = { ...current }
    const allowed = ['text', 'tags', 'region', 'tier', 'secrecy', 'importance']
    for (const key of allowed) {
      if (patch[key] === undefined) continue
      let value = patch[key]
      if (key === 'tier' || key === 'secrecy' || key === 'importance') value = Number(value)
      if (key === 'tags' && !Array.isArray(value)) value = String(value).split(/[,，\s]+/).filter(Boolean)
      revise(next, key, value, 'user')
    }
    if (patch.text !== undefined) next.text = String(patch.text).trim()
    restamp(next, 'user')
    s.save(next)
    s.audit('update', { id: next.id, fields: Object.keys(patch) })
    return { ok: true, message: '已修改', item: next }
  })

  route('/memory/graph/remove', async (req) => {
    const body = await readBody(req)
    const s = getStore()
    const ok = s.remove(body.id)
    s.audit('remove', { id: body.id })
    return { ok, message: ok ? '已彻底删除（不可恢复）' : '这条记忆不在了' }
  })

  route('/memory/graph/optimize', async () => {
    const s = getStore()
    s.setJson('layout', null)
    return { ok: true, message: '已清空布局缓存，下次打开重排' }
  })

  route('/library/update', async (req) => {
    const body = await readBody(req)
    const s = getStore()
    const current = s.get(body.id)
    if (!current) return { ok: false, message: '这条记忆不在了' }
    const patch = body.patch || {}
    const next = { ...current }
    for (const key of ['text', 'region', 'tier', 'secrecy', 'importance']) {
      if (patch[key] !== undefined) revise(next, key, key === 'text' ? String(patch[key]).trim() : Number(patch[key]), 'user')
    }
    if (patch.tags !== undefined) revise(next, 'tags', Array.isArray(patch.tags) ? patch.tags : String(patch.tags).split(/[,，\s]+/).filter(Boolean), 'user')
    restamp(next, 'user')
    s.save(next)
    s.audit('library-update', { id: next.id, fields: Object.keys(patch) })
    return { ok: true, message: '已保存', item: next }
  })

  route('/library/state', async (req) => {
    const body = await readBody(req)
    const s = getStore()
    const current = s.get(body.id)
    if (!current) return { ok: false, message: '这条记忆不在了' }
    const next = { ...current }
    if (body.action === 'wake') { delete next.dormantAt; delete next.archivedAt }
    else if (body.action === 'sleep') next.dormantAt = Date.now()
    else if (body.action === 'archive') next.archivedAt = Date.now()
    else return { ok: false, message: '未知操作' }
    s.save(next)
    s.audit('state', { id: next.id, action: body.action })
    return { ok: true, message: '已更新状态', item: next }
  })

  route('/scan', async (req) => {
    const body = await readBody(req)
    const s = getStore()
    const cwd = resolveCwd(ctx)
    const limit = Math.max(1, Math.min(200, Number(body.limit) || cfg.backfillLimit))
    const scope = body.scope === 'current' ? 'current' : 'all'
    const preview = body.preview === true
    const result = await scanSessions(ctx, {
      cwd,
      limit,
      sessionId: body.sessionId || '',
      scope,
      includeAssistant: body.includeAssistant !== false,
      preferService: body.source === 'service',
    })
    const byCwd = Object.entries(result.byCwd || {})
      .map(([dir, v]) => ({ dir, sessions: v.sessions, candidates: v.candidates }))
      .sort((a, b) => b.sessions - a.sessions)
    if (preview) {
      return {
        ok: true,
        message: `预览：${result.sessions} 个会话里挑出 ${result.candidates} 句`,
        sessions: result.sessions,
        candidates: result.candidates,
        scope,
        source: result.source,
        byCwd,
        sample: result.items.slice(0, 12).map((it) => it.text),
      }
    }
    let added = 0
    let merged = 0
    for (const item of result.items) {
      const dedup = mergeInto(s, item)
      if (dedup.merged) { merged += 1; continue }
      s.save(item)
      added += 1
    }
    s.audit('scan', { sessions: result.sessions, candidates: result.candidates, added, merged, limit, source: result.source, scope })
    return {
      ok: true,
      message: `扫了 ${result.sessions} 个会话，收下 ${added} 条，合并 ${merged} 条`,
      sessions: result.sessions,
      candidates: result.candidates,
      added,
      merged,
      scope,
      source: result.source,
      byCwd,
      sample: result.items.slice(0, 8).map((it) => it.text),
    }
  })

  route('/export', async (req) => {
    const q = queryOf(req)
    const s = getStore()
    // 默认不带 L3 机密：导出文件会被拷来拷去，机密一旦出去就收不回来。
    // 要连机密一起导，得显式 secret=1 —— 这个动作会落审计。
    const withSecret = q.get('secret') === '1'
    const items = s.all().filter((it) => withSecret || Number(it.secrecy) < 3)
    const skipped = s.all().length - items.length
    if (withSecret) s.audit('export-secret', { count: items.length })
    return {
      ok: true,
      exportedAt: Date.now(),
      workspace: resolveCwd(ctx),
      schema: 1,
      withSecret,
      skippedSecret: skipped,
      items: items.map((it) => ({ ...it, stamp: { ...(it.stamp || {}), hash: it.stamp?.hash || hashOf(it) } })),
    }
  })

  route('/import', async (req) => {
    const body = await readBody(req)
    const s = getStore()
    const incoming = Array.isArray(body.items) ? body.items : []
    if (!incoming.length) return { ok: false, message: '没有可导入的条目' }
    const existing = new Map(s.all().map((it) => [it.id, it]))
    let added = 0
    let skipped = 0
    for (const item of incoming) {
      if (!item || typeof item.id !== 'string' || !item.text) { skipped += 1; continue }
      if (existing.has(item.id)) { skipped += 1; continue }
      const expected = item.stamp?.hash
      if (expected && expected !== hashOf(item)) { skipped += 1; continue }
      s.save(item)
      added += 1
    }
    s.audit('import', { added, skipped })
    return { ok: true, message: `导入 ${added} 条，跳过 ${skipped} 条`, added, skipped }
  })

  // 压缩恢复：面板「恢复包」页用，和 memory action=recover 同一套逻辑
  route('/recover', async (req) => {
    const q = queryOf(req)
    const packet = packRecovery(getStore(), {
      mode: q.get('mode') || 'wip',
      cwd: resolveCwd(ctx),
      query: q.get('q') || '',
      limit: Number(q.get('limit')) || 12,
      includeSecret: q.get('secret') === '1',
    })
    return { ok: true, ...packetView(packet) }
  })

  route('/audit', async (req) => {
    const q = queryOf(req)
    const limit = Math.max(1, Math.min(500, Number(q.get('limit')) || 50))
    const list = getStore().audits(limit)
    // 兼容两种字段名：老记录可能只有 action
    return { ok: true, count: list.length, list: list.map((row) => ({ ...row, kind: row.kind || row.action || '?' })) }
  })
}
