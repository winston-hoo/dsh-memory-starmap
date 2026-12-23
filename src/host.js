// 插件入口（Node 端）：本地 API + 记忆库 + 星图组装。
// 浏览器端只读这里的数据，不做计算。
import { openStore } from './store.js'
import { classify, scopeOf } from './classify.js'
import { makeItem, restamp, revise, hashOf } from './item.js'
import { contextOf } from './extract.js'
import { buildEdges, layoutGraph3d, brightness, regionOf, initialStability, toStarTier } from './graph.js'
import { registerTools, SYSTEM_PROMPT } from './tools.js'
import { mergeInto } from './dedup.js'
import { loadRuntimeConfig, saveRuntimeConfig, CONFIG_FILE } from './config.js'
import { createAutoCapture } from './autocapture.js'
import { createSweeper } from './sweep.js'
import { createOrganizer } from './organize.js'
import { packRecovery, packetView } from './recovery.js'
import { listCandidates, reviewCandidate, inboxCount } from './inbox.js'
import { recordUsage, usageOverview } from './usage.js'
import { saveHotIndex, hotIdSet } from './hot.js'
import { coolingReport, applyCooling, restoreCooling, isOptIn } from './cooling.js'
import { redact } from './redact.js'
import { createLlmExtractor } from './llm.js'
import { createDistiller } from './distill.js'
import { deriveFloor, FLOORS, FLOOR_NAMES, floorAccess, isFloor } from './floor.js'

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
  const hotSet = hotIdSet(store, { now })
  const stars = items.map((it) => {
    const p = positions[it.id] || { x: 0, y: 0, z: 0 }
    const floor = deriveFloor(it)
    return {
      id: it.id,
      text: visibleText(it),
      masked: Number(it.secrecy) >= 3,
      about: it.about || '',
      aboutName: it.aboutName || '',
      tags: it.tags || [],
      topics: it.topics || [],
      scope: it.scope || null,
      pinned: Boolean(it.pin || it.pinned),
      floor,
      floorName: FLOOR_NAMES[floor] || floor,
      promptEligible: floorAccess(it, { now, cwd: it.cwd, sessionId: it.sessionId }).ok,
      hot: hotSet.has(it.id),
      cold: Boolean(it.coldAt),
      coldReason: it.coldReason || '',
      optIn: isOptIn(it),
      adoptionCount: Number(it.adoptionCount) || 0,
      lastAdoptedAt: Number(it.lastAdoptedAt) || 0,
      confidence: Number.isFinite(Number(it.confidence)) ? Number(it.confidence) : 1,
      evidence: Array.isArray(it.evidence) ? it.evidence.map((e) => ({ kind: e.kind, at: e.at || 0, sessionId: e.sessionId || '', turnSeq: e.turnSeq ?? null, excerpt: redact(e.excerpt || '') })) : [],
      tier: it.tier,
      reviewStatus: it.reviewStatus || '',
      importance: Number(it.importance) || 0.5,
      at: it.at,
      lastHit: it.lastHit,
      S: it.S,
      source: it.source,
      region: it.archivedAt ? 'archived' : it.invalidAt ? 'outdated' : it.supersededBy ? 'outdated' : regionOf(it),
      hits: Number(it.hits) || 0,
      child: childOf[it.id] || '',
      archivedAt: it.archivedAt || 0,
      invalidAt: it.invalidAt || 0,
      dormantAt: it.dormantAt || 0,
      supersededBy: it.supersededBy || '',
      secrecy: Number(it.secrecy) || 0,
      cwd: it.cwd || '',
      sessionId: it.sessionId || '',
      brightness: brightness({ S: it.S, lastHit: it.lastHit }, it, now),
      x: p.x, y: p.y, z: p.z,
      cluster: clusters[it.id] || '',
      memberships: (out.memberships || {})[it.id] || [],
    }
  })

  const stats = {
    total: stars.length,
    live: stars.filter((s) => !s.archivedAt && !s.invalidAt && !s.supersededBy && !s.dormantAt).length,
    archived: stars.filter((s) => s.archivedAt).length,
    bright: stars.filter((s) => (s.brightness || 0) >= 0.7).length,
    dim: stars.filter((s) => (s.brightness || 0) < 0.35).length,
    groups: (out.groups || []).length,
    edges: edges.length,
    byFloor: stars.reduce((m, s) => { m[s.floor] = (m[s.floor] || 0) + 1; return m }, {}),
    lastWriteAt: raw.reduce((m, it) => Math.max(m, it.stamp?.at || it.at || 0), 0),
  }

  return {
    ok: true,
    at: now,
    stars,
    edges,
    layout: { version: out.version, radius: out.radius, groups: out.groups || [], clusters, memberships: out.memberships || {} },
    stats,
    inboxCount: inboxCount(store),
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

// ---------------- 可撤销操作的快照（P4） ----------------

/** 只有这些「层级 / 状态 / 确认」字段参与撤销；正文、标签等编辑不在此列。 */
const UNDO_KEYS = ['floor', 'floorSetBy', 'floorReason', 'floorChangedAt', 'pinned', 'reviewStatus', 'reviewedAt', 'dormantAt', 'archivedAt', 'invalidAt', 'invalidReason', 'supersededBy', 'coldAt']

function undoSnapshot(item) {
  const snap = {}
  for (const k of UNDO_KEYS) if (item[k] !== undefined) snap[k] = item[k]
  return snap
}

function applyUndoSnapshot(item, prev) {
  const snap = prev && typeof prev === 'object' ? prev : {}
  for (const k of UNDO_KEYS) {
    if (Object.prototype.hasOwnProperty.call(snap, k)) item[k] = snap[k]
    else delete item[k]
  }
  return item
}

// ---------------- 插件入口 ----------------

export function apply(ctx, config = {}) {
  const cfg = {
    autoCapture: false,
    backfillLimit: 0,
    defaultSecrecy: 1,
    cloudExtract: false,
    sweepEnabled: false,
    dormantDays: 60,
    archiveDays: 180,
    // LLM 语义抽取：默认跟随 DSH 当前会话模型，以下均为可调项。
    llmProvider: '',
    llmModel: '',
    llmAcceptThreshold: 0.4,
    llmConcurrency: 2,
    llmChunkChars: 16000,
    llmMessageChars: 5000,
    llmMaxTokens: 8000,
    llmTimeoutMs: 120000,
    llmMaxRetries: 2,
    llmPreviewChunks: 1,
    organizeBatchSize: 20,
    organizeMinConfidence: 0.7,
    ...(config || {}),
    ...loadRuntimeConfig(),
  }
  let store = null
  const getStore = () => {
    if (!store) store = openStore(resolveCwd(ctx))
    return store
  }

  const log = (message, detail) => { try { console.warn('[memory-starmap]', message, detail ?? '') } catch {} }
  // 语义抽取器只做一件事：把对话交给当前配置的 LLM，返回结构化候选。
  const extractor = createLlmExtractor({ ctx, getConfig: () => cfg, log })
  const distiller = createDistiller({ ctx, getStore, getConfig: () => cfg, extractor, log })

  // M1.2 实时语义抽取：轮次结束后异步归纳这一轮值得长期记住的事实
  const autoCapture = createAutoCapture({
    ctx, getStore, cfg, extractor, log,
    onCaptured: () => { try { getStore().setJson('layout', null) } catch {} },
  })

  // M8 规则整理：定时器只做休眠/归档与增量排队，不调用模型；开关在每次 tick 时动态读取 cfg。
  const sweeper = createSweeper({
    getStore,
    cfg,
    log: (message) => log(message),
  })
  // 语义整理只在面板手动「现在整理」时启动，处理 sweeper 留下的增量队列。
  const organizer = createOrganizer({ getStore, getConfig: () => cfg, extractor, log })
  ctx.effect(() => () => {
    try { distiller.cancel() } catch {}
    try { organizer.dispose() } catch {}
    try { sweeper.dispose() } catch {}
  }, 'memory-starmap: timers')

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
      // 索引由 store 全权维护；这里只把它交给检索入口，保证运行时真的走 BM25。
      getIndex: () => getStore().index,
      getSessionId: () => {
        try {
          const q = queryService(ctx)
          return q?.current?.id || q?.current?.sessionId || q?.currentSessionId || ''
        } catch { return '' }
      },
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
      llm: extractor.describe(),
      scan: distiller.status(),
      organize: organizer.status(),
      inbox: inboxCount(s),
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
    if (Number.isFinite(Number(body.autoAcceptThreshold))) patch.autoAcceptThreshold = Math.max(0.5, Math.min(1, Number(body.autoAcceptThreshold)))
    // 旧阈值仅保留兼容读取；语义抽取用 llmAcceptThreshold。
    if (typeof body.llmProvider === 'string') patch.llmProvider = body.llmProvider.trim().slice(0, 100)
    if (typeof body.llmModel === 'string') patch.llmModel = body.llmModel.trim().slice(0, 160)
    if (Number.isFinite(Number(body.llmAcceptThreshold))) patch.llmAcceptThreshold = Math.max(0, Math.min(1, Number(body.llmAcceptThreshold)))
    if (Number.isFinite(Number(body.llmConcurrency))) patch.llmConcurrency = Math.max(1, Math.min(6, Math.floor(Number(body.llmConcurrency))))
    if (Number.isFinite(Number(body.llmChunkChars))) patch.llmChunkChars = Math.max(2000, Math.min(40000, Math.floor(Number(body.llmChunkChars))))
    if (Number.isFinite(Number(body.llmMessageChars))) patch.llmMessageChars = Math.max(500, Math.min(10000, Math.floor(Number(body.llmMessageChars))))
    if (Number.isFinite(Number(body.llmMaxTokens))) patch.llmMaxTokens = Math.max(512, Math.min(32000, Math.floor(Number(body.llmMaxTokens))))
    if (Number.isFinite(Number(body.llmTimeoutMs))) patch.llmTimeoutMs = Math.max(5000, Math.min(600000, Math.floor(Number(body.llmTimeoutMs))))
    if (Number.isFinite(Number(body.llmMaxRetries))) patch.llmMaxRetries = Math.max(0, Math.min(5, Math.floor(Number(body.llmMaxRetries))))
    if (Number.isFinite(Number(body.llmPreviewChunks))) patch.llmPreviewChunks = Math.max(1, Math.min(20, Math.floor(Number(body.llmPreviewChunks))))
    if (Number.isFinite(Number(body.organizeBatchSize))) patch.organizeBatchSize = Math.max(1, Math.min(50, Math.floor(Number(body.organizeBatchSize))))
    if (Number.isFinite(Number(body.organizeMinConfidence))) patch.organizeMinConfidence = Math.max(0, Math.min(1, Number(body.organizeMinConfidence)))
    if (!Object.keys(patch).length) return { ok: false, message: '没有要改的配置' }
    const next = saveRuntimeConfig(patch)
    Object.assign(cfg, next)
    try { sweeper.sync?.() } catch {}
    try { getStore().audit('config', patch) } catch {}
    const changed = []
    if (patch.autoCapture !== undefined) changed.push(patch.autoCapture ? '已打开自动记' : '已关闭自动记')
    if (patch.sweepEnabled !== undefined) changed.push(patch.sweepEnabled ? '已打开自动整理' : '已关闭自动整理')
    return {
      ok: true,
      message: changed.length ? changed.join('；') : '配置已保存',
      config: {
        autoCapture: cfg.autoCapture,
        backfillLimit: cfg.backfillLimit,
        defaultSecrecy: cfg.defaultSecrecy,
        sweepEnabled: cfg.sweepEnabled,
        dormantDays: cfg.dormantDays,
        archiveDays: cfg.archiveDays,
        autoAcceptThreshold: cfg.autoAcceptThreshold,
        llmProvider: cfg.llmProvider,
        llmModel: cfg.llmModel,
        llmAcceptThreshold: cfg.llmAcceptThreshold,
        llmConcurrency: cfg.llmConcurrency,
        llmChunkChars: cfg.llmChunkChars,
        llmMessageChars: cfg.llmMessageChars,
        llmMaxTokens: cfg.llmMaxTokens,
        llmTimeoutMs: cfg.llmTimeoutMs,
        llmMaxRetries: cfg.llmMaxRetries,
        llmPreviewChunks: cfg.llmPreviewChunks,
        organizeBatchSize: cfg.organizeBatchSize,
        organizeMinConfidence: cfg.organizeMinConfidence,
      },
      file: CONFIG_FILE,
    }
  })

  // 手动「现在整理」：先跑规则得到最新增量，再交给模型只处理这批增量（后台逐批执行）。
  route('/sweep', async (req) => {
    const body = await readBody(req)
    const now = Date.now()
    const result = sweeper.run(now)
    const s = getStore()
    if (body.rulesOnly === true) {
      return {
        ok: true, started: false, running: false, message: `规则预处理完成：休眠 ${result.slept}，归档 ${result.archived}，新增待整理 ${result.queued}，更新待整理 ${result.updated}，队列共 ${result.pending}`,
        ...result, stats: s.stats(), sweep: sweeper.stats(), organize: organizer.status(),
      }
    }
    const started = organizer.begin({ now })
    const ruleText = `规则预处理：休眠 ${result.slept}，归档 ${result.archived}，新增待整理 ${result.queued}，更新 ${result.updated}，队列 ${result.pending} 条`
    return {
      ok: started.ok !== false,
      started: started.started,
      running: started.running,
      message: body.verbose ? `${ruleText}；${started.message}` : started.message,
      ...result,
      stats: s.stats(),
      sweep: sweeper.stats(),
      job: organizer.status(),
      organize: organizer.status(),
    }
  })

  route('/sweep/status', async () => ({ ok: true, job: organizer.status(), sweep: sweeper.stats() }))
  route('/sweep/cancel', async () => organizer.cancel())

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
      floor: q.get('floor') || '',
    })
    return {
      ok: true,
      ...page,
      list: page.list.map((it) => { const floor = deriveFloor(it); return { ...it, floor, floorName: FLOOR_NAMES[floor] || floor, text: visibleText(it), masked: Number(it.secrecy) >= 3 } }),
    }
  })

  // 揭示 L3 原文：显式动作，每次都留审计。
  // 被推翻的旧条目点「查新」时，取取代它的那一条
  route('/memory/get', async (req) => {
    const id = queryOf(req).get('id') || ''
    const it = id ? getStore().get(id) : null
    if (!it) return { ok: false, message: '这条记忆不在了' }
    return { ok: true, item: { ...it, floor: deriveFloor(it), floorName: FLOOR_NAMES[deriveFloor(it)] || '', text: visibleText(it), masked: Number(it.secrecy) >= 3 } }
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
    const before = undoSnapshot(current)
    const next = { ...current }
    for (const key of ['text', 'region', 'tier', 'secrecy', 'importance']) {
      if (patch[key] !== undefined) revise(next, key, key === 'text' ? String(patch[key]).trim() : Number(patch[key]), 'user')
    }
    if (patch.tags !== undefined || patch.topics !== undefined) {
      const raw = patch.topics !== undefined ? patch.topics : patch.tags
      const tags = (Array.isArray(raw) ? raw : String(raw).split(/[,，\s]+/)).map((t) => String(t).trim()).filter(Boolean).slice(0, 8)
      revise(next, 'tags', tags, 'user')
      next.topics = tags
    }
    if (patch.pinned !== undefined || patch.pin !== undefined) next.pinned = Boolean(patch.pinned ?? patch.pin)
    let floorChanged = null
    if (patch.floor !== undefined) {
      const to = String(patch.floor || '')
      if (!isFloor(to)) return { ok: false, message: '未知楼层：' + to }
      const from = deriveFloor(current)
      if (to !== from) {
        revise(next, 'floor', to, 'user')
        next.floor = to
        next.floorSetBy = 'user'
        const up = FLOORS.indexOf(to) < FLOORS.indexOf(from)
        next.floorReason = `用户手动${up ? '提' : '降'}层（${FLOOR_NAMES[from] || from} → ${FLOOR_NAMES[to] || to}）`
        next.floorChangedAt = Date.now()
        floorChanged = { from, to }
      }
    }
    if (patch.scope !== undefined) {
      const raw = String(patch.scope || '')
      if (raw === 'global') next.scope = { kind: 'global', id: 'global', label: '通用' }
      else if (raw === 'project' || raw === 'current' || raw === '') next.scope = scopeOf(current.cwd || resolveCwd(ctx))
      else next.scope = { ...(current.scope || {}), kind: 'project', id: raw, label: raw === current.scope?.id ? current.scope.label : raw, cwd: current.scope?.cwd || current.cwd || '' }
    }
    if (patch.importance !== undefined) next.pinned = Boolean(next.pinned)
    restamp(next, 'user')
    s.save(next)
    const stateTouch = patch.floor !== undefined || patch.pinned !== undefined || patch.pin !== undefined
    const updateAuditId = s.audit('library-update', { id: next.id, fields: Object.keys(patch), ...(stateTouch ? { prev: before } : {}) })
    const floorAuditId = floorChanged ? s.audit('floor-change', { id: next.id, from: floorChanged.from, to: floorChanged.to, reason: next.floorReason, prev: before }) : 0
    return { ok: true, message: '已保存', item: next, auditId: floorAuditId || updateAuditId }
  })

  route('/library/state', async (req) => {
    const body = await readBody(req)
    const s = getStore()
    const current = s.get(body.id)
    if (!current) return { ok: false, message: '这条记忆不在了' }
    const before = undoSnapshot(current)
    const next = { ...current }
    if (body.action === 'wake') { delete next.dormantAt; delete next.archivedAt }
    else if (body.action === 'sleep') next.dormantAt = Date.now()
    else if (body.action === 'archive') next.archivedAt = Date.now()
    else if (body.action === 'pin') next.pinned = true
    else if (body.action === 'unpin') next.pinned = false
    else if (body.action === 'outdated') { next.invalidAt = Date.now(); next.invalidReason = String(body.reason || '用户标记为已过时').slice(0, 200) }
    else if (body.action === 'rollback') { delete next.invalidAt; delete next.invalidReason; delete next.supersededBy; delete next.archivedAt; delete next.dormantAt }
    else if (body.action === 'superseded') { next.supersededBy = String(body.by || 'user'); delete next.invalidAt }
    else if (body.action === 'confirm') {
      const cur = deriveFloor(current)
      next.reviewStatus = 'accepted'
      next.reviewedAt = Date.now()
      delete next.dormantAt
      if (cur !== 'knowledge' && cur !== 'anchor') {
        next.floor = 'knowledge'
        next.floorSetBy = 'user'
        next.floorReason = '用户确认写回书房'
        next.floorChangedAt = Date.now()
      }
    }
    else return { ok: false, message: '未知操作' }
    s.save(next)
    const auditId = s.audit('state', { id: next.id, action: body.action, prev: before })
    return { ok: true, message: '已更新状态', item: next, auditId }
  })

  // 收件箱：自动捕获只进候选，人工确认后才是星图正式条目。
  route('/inbox', async (req) => {
    const q = queryOf(req)
    const s = getStore()
    const status = q.get('status') || 'pending'
    const list = listCandidates(s, status).slice().reverse().map((c) => ({ ...c, item: { ...c.item, text: visibleText(c.item), excerpt: redact(c.item?.text || '').slice(0, 160) } }))
    return { ok: true, status, count: list.length, list }
  })

  route('/inbox/review', async (req) => {
    const body = await readBody(req)
    const s = getStore()
    const patch = {}
    if (body.text !== undefined) patch.item = { ...(patch.item || {}), text: String(body.text).trim() }
    if (body.region !== undefined) patch.item = { ...(patch.item || {}), region: body.region }
    if (body.topics !== undefined) patch.item = { ...(patch.item || {}), topics: Array.isArray(body.topics) ? body.topics : String(body.topics).split(/[,，\s]+/).filter(Boolean) }
    if (body.tags !== undefined) patch.item = { ...(patch.item || {}), topics: Array.isArray(body.tags) ? body.tags : String(body.tags).split(/[,，\s]+/).filter(Boolean) }
    if (body.importance !== undefined) patch.item = { ...(patch.item || {}), importance: Number(body.importance) }
    const result = reviewCandidate(s, body.id, body.action || 'accept', { reason: body.reason || '', ...patch })
    return { ...result, message: result.ok ? (body.action === 'reject' ? '已驳回，不会进入星图' : '已接收进星图') : result.message }
  })

  // 采用计数只能由显式采用触发；读取/浏览/恢复包不算采用，也不再累加旧版 hits。
  route('/usage', async (req) => {
    const body = await readBody(req)
    const s = getStore()
    const ids = Array.isArray(body.ids) ? body.ids : body.id ? [body.id] : []
    const updated = recordUsage(s, ids, { kind: body.kind || 'used', query: body.query || '', source: body.source || 'panel', sessionId: body.sessionId || '', opId: body.opId || '' })
    saveHotIndex(s, { now: Date.now() })
    return { ok: true, updated, message: updated.length ? `已标记采用 ${updated.length} 条` : '没有新标记的条目（不存在、已归档，或重复操作）' }
  })

  // 反馈闭环只读视图：今日采用 + 七日热层 + 冷却候选（dry-run，不落库）。
  route('/usage/overview', async () => {
    const s = getStore()
    const now = Date.now()
    const sessionId = (() => { try { const q = queryService(ctx); return q?.current?.id || q?.current?.sessionId || q?.currentSessionId || '' } catch { return '' } })()
    const hot = saveHotIndex(s, { now, cwd: resolveCwd(ctx), sessionId })
    return {
      ok: true,
      usage: usageOverview(s, { now }),
      hot: { count: hot.count, ttlDays: hot.ttlDays, ids: hot.ids, generatedAt: hot.generatedAt },
      cooling: coolingReport(s, { now }),
    }
  })

  // 重建派生热层索引（不删正文）。
  route('/hot', async () => {
    const s = getStore()
    const hot = saveHotIndex(s, { now: Date.now(), cwd: resolveCwd(ctx) })
    return { ok: true, hot: { count: hot.count, ttlDays: hot.ttlDays, ids: hot.ids, generatedAt: hot.generatedAt } }
  })

  // 可逆冷却：默认只返回 dry-run 报告；body.action=apply 才把候选标记冷（可 restore 或被采用复活）。
  route('/cooling', async (req) => {
    const body = await readBody(req)
    const s = getStore()
    const now = Date.now()
    if (body.action === 'apply') {
      const result = applyCooling(s, body.ids, { now })
      saveHotIndex(s, { now, cwd: resolveCwd(ctx) })
      return { ok: true, ...result, cooling: coolingReport(s, { now }) }
    }
    if (body.action === 'restore') {
      const result = restoreCooling(s, body.ids, { now })
      saveHotIndex(s, { now, cwd: resolveCwd(ctx) })
      return { ok: true, ...result, cooling: coolingReport(s, { now }) }
    }
    return { ok: true, cooling: coolingReport(s, { now }) }
  })

  // 合并重复：保留两条原文和修订历史，被合并条目标为 superseded，指向主条目；不物理删除。
  route('/library/merge', async (req) => {
    const body = await readBody(req)
    const s = getStore()
    const source = s.get(body.sourceId)
    const target = s.get(body.targetId)
    if (!source || !target || source.id === target.id) return { ok: false, message: '请选择两条不同的有效记忆' }
    if (target.supersededBy || target.archivedAt || source.archivedAt) return { ok: false, message: '目标需为当前有效条目' }
    const next = { ...target }
    const extra = String(source.text || '').trim()
    if (extra && !String(next.text || '').includes(extra)) revise(next, 'text', `${next.text}；补充：${extra}`.slice(0, 400), 'user')
    next.tags = [...new Set([...(next.tags || []), ...(source.topics || source.tags || [])])].slice(0, 8)
    next.topics = next.tags
    next.evidence = [...(next.evidence || []), ...(source.evidence || []), { kind: 'merge', at: Date.now(), from: source.id, excerpt: redact(source.text).slice(0, 160) }].slice(-30)
    restamp(next, 'user')
    s.save(next)
    const old = { ...source, supersededBy: next.id, mergedInto: next.id, state: 'superseded' }
    s.save(old)
    s.audit('merge', { sourceId: source.id, targetId: next.id })
    return { ok: true, message: '已合并（原条目留档，可回滚）', source: old, target: next }
  })

  route('/scan', async (req) => {
    const body = await readBody(req)
    const rawLimit = body.limit ?? cfg.backfillLimit
    const limit = Math.max(0, Math.min(1000, Number(rawLimit) || 0))
    const preview = body.preview === true
    if (preview) {
      const r = await distiller.start({
        dryRun: true, limit, force: body.force === true,
        previewChunks: Number(body.previewChunks) || Number(cfg.llmPreviewChunks) || 1,
      })
      const details = r.sample || []
      return {
        ok: r.ok === true, message: r.message,
        sessions: r.job?.doneSessions || 0, candidates: details.length,
        jobs: r.job?.totalChunks || 0, sample: details.map((it) => redact(it.text)), details,
        job: r.job || null,
      }
    }
    const r = await distiller.start({ limit, force: body.force === true })
    return r
  })

  route('/scan/status', async () => ({ ok: true, job: distiller.status(), llm: extractor.describe() }))
  route('/scan/cancel', async () => distiller.cancel())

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

  // 可逆操作：按审计 id 撤销一次「层级 / 状态 / 确认」变更，恢复操作前的快照。
  route('/audit/undo', async (req) => {
    const body = await readBody(req)
    const s = getStore()
    const aid = Number(body.auditId)
    const rec = s.auditById ? s.auditById(aid) : null
    if (!rec) return { ok: false, message: '找不到这条审计记录' }
    if (rec.kind === 'audit-undo') return { ok: false, message: '撤销记录本身不能再撤销' }
    const detail = rec.detail && typeof rec.detail === 'object' ? rec.detail : {}
    if (!detail.prev || !detail.id) return { ok: false, message: '这条操作没有可撤销的状态快照（仅层级/状态/确认操作可撤销）' }
    if (s.isAuditUndone && s.isAuditUndone(aid)) return { ok: false, message: '这条操作已经撤销过了' }
    const cur = s.get(detail.id)
    if (!cur) return { ok: false, message: '条目已不存在，无法撤销' }
    const next = applyUndoSnapshot({ ...cur }, detail.prev)
    s.save(next)
    const undoId = s.audit('audit-undo', { undoneId: aid, undoneKind: rec.kind, undoneAction: detail.action || '', id: detail.id })
    return { ok: true, message: '已撤销，恢复到操作前的状态', id: detail.id, auditId: undoId, item: next }
  })
}
