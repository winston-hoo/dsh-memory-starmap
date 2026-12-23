// 统一写入闸门：实时自动捕获与历史会话补扫共用同一条规则，避免绕过收件箱。
import { assessCandidate, enqueueCandidate } from './inbox.js'
import { mergeInto } from './dedup.js'
import { canWrite, deriveFloor, FLOOR_NAMES, isFloor } from './floor.js'

/**
 * LLM/规则自动抽取的统一落层：客厅(ctx)/储藏室可以直写；书房/殿堂只能「提议」进收件箱。
 * @returns {null | {status:'pending'|'pending-duplicate', assessment:object, id?:string, proposedFloor:string}}
 */
function proposeOnly(store, item, assessment, options) {
  // 模型/来源想把条目放进书房或殿堂：不允许直写，只能作为「晋升提议」进收件箱
  const raw = isFloor(item.floor) ? item.floor : ''
  const base = deriveFloor(item)
  // 自动通道（LLM/规则）永远只能提议进「书房」；即使模型自报 anchor，也降级为书房提议，殿堂只收用户显式固定。
  const wantsLongTerm = raw === 'knowledge' || raw === 'anchor' || base === 'knowledge' || base === 'anchor'
  if (!wantsLongTerm) return null
  const asked = 'knowledge'
  item.floor = asked
  item.floorSetBy = 'proposed'
  item.floorReason = `LLM 提议写入${FLOOR_NAMES[asked] || asked}，待用户确认`
  assessment.reasons = [...assessment.reasons, `提议晋升：${FLOOR_NAMES[asked] || asked}（待审核）`]
  const queued = enqueueCandidate(store, item, {
    confidence: assessment.confidence,
    reasons: assessment.reasons,
    now: options.now ?? Date.now(),
  })
  return {
    status: queued.duplicate ? 'pending-duplicate' : 'pending',
    assessment,
    id: queued.id,
    proposedFloor: asked,
  }
}

/**
 * 评估并接纳一条自动抽取的候选。
 * 只有高置信条目才进入星图（客厅/储藏室）；想写书房/殿堂或低置信的进入收件箱；不合格条目直接丢弃。
 * @returns {{status:'added'|'merged'|'existing'|'pending'|'pending-duplicate'|'skipped', assessment:object, id?:string}}
 */
export function admitCandidate(store, item, options = {}) {
  const role = options.role || (item?.source === 'assistant' ? 'assistant' : 'user')
  const meta = options.meta || {}
  const assessment = options.assessment || assessCandidate(item?.text, role, meta)
  if (!assessment.eligible) return { status: 'skipped', assessment }

  item.confidence = assessment.confidence
  if (Array.isArray(options.evidence) && options.evidence.length) item.evidence = options.evidence
  const existing = store.findByHash(item.stamp?.hash || item.hash)
  if (existing) return { status: 'existing', assessment, id: existing.id }

  const proposed = proposeOnly(store, item, assessment, options)
  if (proposed) return proposed

  const threshold = Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : 0.85
  if (assessment.confidence < threshold) {
    const queued = enqueueCandidate(store, item, {
      confidence: assessment.confidence,
      reasons: assessment.reasons,
      now: options.now ?? meta.at ?? Date.now(),
    })
    return { status: queued.duplicate ? 'pending-duplicate' : 'pending', assessment, id: queued.id }
  }
  const result = mergeInto(store, item)
  if (result.merged) return { status: 'merged', assessment, id: result.item?.id }
  store.save(item)
  return { status: 'added', assessment, id: item.id }
}

/**
 * 模型语义抽取的写入通道：是否值得记已经由模型在完整对话语境里判断，
 * 这里只做结构校验、低置信隔离、查重和落库，不再用关键词/字数规则二次淘汰。
 * 合格结果只能直接落客厅/储藏室（不是「正式长期知识」）；想进书房/殿堂的提议与低置信条目进收件箱。
 * @returns {{status:'added'|'merged'|'existing'|'pending'|'pending-duplicate'|'skipped', id?:string, assessment:object, floor?:string, proposedFloor?:string}}
 */
export function admitModelCandidate(store, item, options = {}) {
  if (!item || typeof item !== 'object' || !String(item.text || '').trim()) {
    return { status: 'skipped', assessment: { eligible: false, confidence: 0, reasons: ['空内容'] } }
  }
  const confidence = Number.isFinite(Number(item.confidence)) ? Math.max(0, Math.min(1, Number(item.confidence))) : 0.6
  const assessment = {
    eligible: true,
    confidence,
    reasons: ['LLM 语义抽取', ...(Array.isArray(options.reasons) ? options.reasons : [])],
    source: 'llm',
  }
  item.confidence = confidence
  const existing = store.findByHash(item.stamp?.hash || item.hash)
  if (existing) {
    if (item.evidence?.length) mergeInto(store, item, { touch: false, by: 'llm', allowRewrite: false })
    return { status: 'existing', assessment, id: existing.id }
  }
  const proposed = proposeOnly(store, item, assessment, options)
  if (proposed) return proposed
  const threshold = Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : 0.4
  if (confidence < threshold) {
    const queued = enqueueCandidate(store, item, {
      confidence,
      reasons: assessment.reasons,
      now: options.now ?? Date.now(),
    })
    return { status: queued.duplicate ? 'pending-duplicate' : 'pending', assessment, id: queued.id, floor: deriveFloor(item) }
  }
  // 双保险：无论上游怎么构造，LLM 通道都不允许把书房/殿堂直接写进库
  if (!canWrite(deriveFloor(item), 'llm')) {
    return { status: 'skipped', assessment: { ...assessment, eligible: false, reasons: [...assessment.reasons, '落层不合法，拒绝直写'] } }
  }
  const result = mergeInto(store, item, { now: options.now ?? Date.now(), touch: false, by: 'llm', allowRewrite: false })
  if (result.merged) return { status: 'merged', assessment, id: result.item?.id, floor: deriveFloor(item) }
  store.save(item)
  return { status: 'added', assessment, id: item.id, floor: deriveFloor(item) }
}
