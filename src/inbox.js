// 写入闸门：自动捕获先成为带证据的候选，按分层契约只能落客厅/储藏室；
// 想进书房/殿堂的提议与低置信条目都进收件箱，由用户审核后落层。
import { randomUUID } from 'node:crypto'
import { restamp } from './item.js'
import { deriveFloor, isFloor } from './floor.js'

const PROCESS_START = /^(好的?|嗯+|明白|收到|了解|让我|我先|我来|接下来|现在(?:我|先|需要|开始)|首先|然后|最后|下面|综上|总结一下|可以看到|从(?:上面|代码|测试|运行结果)|根据(?:你|上面|刚才)|我会|我们将|正在|已(?:经)?(?:完成|修复|更新|添加)|测试(?:通过|显示)|结果如下|所以(?:我|先|我们)|返回结果|输出如下)/
const PROCESS_ANY = /(让我(?:先|来|查|读|看)|我先(?:读|查|看|运行)|接下来我|从源码(?:看|上)|从测试(?:结果|看)|上面(?:的|这段))(?!的(?:话|规则|约定))/
const GENERIC_CHAT = /^(你好|您好|谢谢|感谢|早安|晚安|好的|可以|是的|对|嗯|哦|行|没问题)[！!。.\s]*$/
const TEMPORARY = /(这个报错|这一行|这里|这次运行|本轮|当前命令|刚才那个|上面的输出)/
const USER_FACT_CUE = /(记住|别忘|以后都|以后别|我喜欢|我偏好|我习惯|我通常|我决定|我确定|我要求|我选择|我们用|我开始用|我的(?:工作|职业|项目|设备|环境|目标)|决定(?:采用|用|使用|把|改成)|确定(?:采用|用|使用|是)|约定|规则是|原则是|必须|禁止|不要|别再|改成|采用|用.{1,24}(?:做|实现|部署|开发|管理))/
const ASSISTANT_FACT_CUE = /^(结论|事实|已确认|确认了|定了|约定|规则是|最终(?:决定|方案|选择)|定论|口径是|规范是)/
const EMPHATIC = /(永远|永久|必须|禁止|绝不|一定|核心|底线|原则)/

function norm(text) {
  return String(text || '').replace(/[`*_#>]/g, '').replace(/\s+/g, ' ').trim()
}

/** 返回候选质量；reject 的条目绝不进入星图。 */
export function assessCandidate(text, role = 'user', meta = {}) {
  const s = norm(text)
  const reasons = []
  if (!s) return { eligible: false, confidence: 0, reasons: ['空内容'] }
  if (GENERIC_CHAT.test(s)) return { eligible: false, confidence: 0, reasons: ['寒暄'] }
  if (/[?？]\s*$/.test(s) || /^(为什么|怎么|如何|什么|是否|能否|可不可以|能不能|请问)/.test(s)) return { eligible: false, confidence: 0, reasons: ['疑问不是事实'] }
  if (/^```|```$|\n\s*[-*]\s/.test(String(text || ''))) return { eligible: false, confidence: 0, reasons: ['代码块/列表过程片段'] }
  const effectiveLen = s.replace(/\s/g, '').length
  if (effectiveLen < 20) return { eligible: false, confidence: 0, reasons: ['少于20字，脱离上下文难以独立理解'] }
  if (effectiveLen > 400) return { eligible: false, confidence: 0, reasons: ['超过单条记忆400字'] }
  if (GENERIC_CHAT.test(s) || /^(对|是的|好的|可以|行)[，,。.!！]/.test(s)) return { eligible: false, confidence: 0, reasons: ['附和/半句'] }
  if (role === 'assistant') {
    if (PROCESS_START.test(s) || PROCESS_ANY.test(s)) return { eligible: false, confidence: 0, reasons: ['助手的操作独白/过程汇报'] }
    if (/(我(?:建议|推荐|觉得)|你可以|建议你|不妨|要不要)/.test(s)) return { eligible: false, confidence: 0, reasons: ['助手建议而非用户事实'] }
    if (!ASSISTANT_FACT_CUE.test(s)) return { eligible: false, confidence: 0, reasons: ['缺少已确认结论标记'] }
    let c = 0.55
    if (EMPHATIC.test(s)) c += 0.08
    if (s.length >= 30) c += 0.05
    reasons.push('助手已确认结论')
    return { eligible: true, confidence: Math.min(0.75, c), reasons }
  }
  if (PROCESS_START.test(s) || PROCESS_ANY.test(s)) return { eligible: false, confidence: 0, reasons: ['过程独白/汇报'] }
  if (TEMPORARY.test(s) && !/永远|以后都|规则/.test(s)) return { eligible: false, confidence: 0, reasons: ['依赖当前界面/轮次'] }
  let confidence = 0.56
  const hasCue = USER_FACT_CUE.test(s)
  if (hasCue) { confidence = 0.86; reasons.push('用户明确的长期事实/偏好/约束') }
  else { reasons.push('可能是事实，但缺少明确长期信号') }
  if (/我/.test(s)) confidence += 0.04
  if (EMPHATIC.test(s)) confidence += 0.05
  if (/(?:今天|昨天|刚才|这周|临时|待会)/.test(s) && !/以后|每次|永远|通常/.test(s)) confidence -= 0.18
  if (/^(然后|所以|但是|而且|另外|不过)/.test(s)) confidence -= 0.2
  if (s.length >= 30 && hasCue) confidence += 0.04
  if (meta.role === 'assistant') confidence -= 0.2
  confidence = Math.max(0, Math.min(0.99, Number(confidence.toFixed(2))))
  return { eligible: true, confidence, reasons }
}

export function listCandidates(store, status = '') {
  const all = store.getJson('inbox', [])
  const list = Array.isArray(all) ? all : []
  return status ? list.filter((c) => c.status === status) : list
}

export function enqueueCandidate(store, item, { confidence, reasons = [], now = Date.now(), maxResolved = 300 } = {}) {
  const all = listCandidates(store)
  const key = item.stamp?.hash || norm(item.text)
  if (all.some((c) => c.hash === key && (c.status === 'pending' || c.status === 'accepted'))) return { duplicate: true, id: all.find((c) => c.hash === key && c.status === 'pending')?.id }
  const record = {
    id: 'cand_' + now.toString(36) + '_' + randomUUID().slice(0, 6),
    at: now, status: 'pending', hash: key, confidence: Number(confidence) || 0, reasons,
    item, sessionId: item.sessionId || '', turnSeq: item.turnSeq ?? null,
  }
  const pending = all.filter((c) => c.status === 'pending')
  const resolved = all.filter((c) => c.status !== 'pending').slice(-maxResolved)
  store.setJson('inbox', [...resolved, ...pending, record])
  return { duplicate: false, id: record.id }
}

export function reviewCandidate(store, id, action = 'accept', patch = {}) {
  const all = listCandidates(store)
  const rec = all.find((c) => c.id === String(id))
  if (!rec) return { ok: false, message: '候选不存在' }
  if (rec.status !== 'pending') return { ok: false, message: '这条候选已经处理过' }
  const now = Date.now()
  if (action === 'reject') {
    rec.status = 'rejected'; rec.reviewedAt = now; rec.reason = String(patch.reason || '用户驳回').slice(0, 120)
    // 已入库的自动/候选条目：标为驳回，默认召回与提示词都不再返回（不删除）
    const storedId = rec.itemId || rec.item?.id
    const stored = storedId ? store.get(storedId) : null
    if (stored) {
      stored.reviewStatus = 'rejected'
      stored.reviewedAt = now
      stored.reviewNote = '收件箱驳回：' + rec.reason
      store.save(stored)
    }
    store.setJson('inbox', all)
    store.audit('inbox-reject', { id: rec.id, reason: rec.reason })
    return { ok: true, status: rec.status, id: rec.id }
  }
  if (action !== 'accept') return { ok: false, message: '未知审核动作' }
  const extra = Object.fromEntries(Object.entries(patch.item || {}).filter(([, value]) => value !== undefined))
  const item = { ...rec.item, ...extra, confidence: 1 }
  if (extra.topics && !extra.tags) item.tags = extra.topics
  if (extra.tags && !extra.topics) item.topics = extra.tags
  item.evidence = Array.isArray(item.evidence) && item.evidence.length ? item.evidence : [{ kind: 'candidate', at: rec.at, sessionId: rec.sessionId, turnSeq: rec.turnSeq, excerpt: norm(item.text).slice(0, 160) }]
  item.reviewedAt = now
  item.reviewStatus = 'accepted'
  // 审核通过即用户确认：默认落书房；只有用户在 patch 里显式指定 layer 才可能落殿堂/客厅/储藏室。
  const proposed = item.floorSetBy === 'proposed' && (item.floor === 'knowledge' || item.floor === 'anchor') ? item.floor : ''
  const asked = extra.floor && isFloor(extra.floor) ? extra.floor : (proposed || 'knowledge')
  item.floor = asked
  item.floorSetBy = 'user'
  item.floorReason = '收件箱审核通过（用户确认' + (asked === 'anchor' ? '，固定为锚点' : '，落书房') + '）'
  delete item.archivedAt; delete item.dormantAt
  restamp(item, 'user', now, { resetExpiry: true })
  store.save(item)
  rec.status = 'accepted'; rec.reviewedAt = now; rec.itemId = item.id
  store.setJson('inbox', all)
  store.audit('inbox-accept', { id: rec.id, itemId: item.id, floor: deriveFloor(item) })
  return { ok: true, status: rec.status, item }
}

export function inboxCount(store) {
  return listCandidates(store, 'pending').length
}
