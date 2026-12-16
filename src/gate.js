// 统一写入闸门：实时自动捕获与历史会话补扫共用同一条规则，避免绕过收件箱。
import { assessCandidate, enqueueCandidate } from './inbox.js'
import { mergeInto } from './dedup.js'

/**
 * 评估并接纳一条自动抽取的候选。
 * 只有高置信条目才进入星图；其余合格候选进入收件箱；不合格条目直接丢弃。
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
 * 合格结果直接成为星图里的正式记忆；仅明显没把握的条目进入收件箱。
 * @returns {{status:'added'|'merged'|'existing'|'pending'|'pending-duplicate'|'skipped', id?:string, assessment:object}}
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
  const threshold = Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : 0.4
  if (confidence < threshold) {
    const queued = enqueueCandidate(store, item, {
      confidence,
      reasons: assessment.reasons,
      now: options.now ?? Date.now(),
    })
    return { status: queued.duplicate ? 'pending-duplicate' : 'pending', assessment, id: queued.id }
  }
  const result = mergeInto(store, item, { now: options.now ?? Date.now(), touch: false, by: 'llm', allowRewrite: false })
  if (result.merged) return { status: 'merged', assessment, id: result.item?.id }
  store.save(item)
  return { status: 'added', assessment, id: item.id }
}
