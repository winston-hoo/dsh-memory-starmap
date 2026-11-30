// 离线诊断：直接读 ~/.dsh/sessions，看规则能挑出多少候选句。
// 用法：node scripts/probe-extract.mjs [会话数=20]
import { listLogs, readLog } from '../src/session-files.js'
import { candidatesFromMessage, isHumanMessage, eventText, assistantCandidates } from '../src/extract.js'

const limit = Number(process.argv[2]) || 20
const logs = listLogs().slice(0, limit)
let sessions = 0
let msgs = 0
let cands = 0
const samples = []

for (const log of logs) {
  let parsed
  try { parsed = readLog(log.path) } catch { continue }
  const header = parsed.header || {}
  let localCand = 0
  for (const event of parsed.events) {
    if (event.type === 'assistant/message') {
      const said = eventText(event)
      if (!said) continue
      const items = assistantCandidates(said, {
        sessionId: header.id || log.sessionId,
        cwd: header.cwd || '',
        at: event.time || header.createdAt,
      })
      localCand += items.length
      for (const it of items) if (samples.length < 40) samples.push('[助手] ' + it.text)
      continue
    }
    if (!isHumanMessage(event)) continue
    const text = eventText(event)
    if (!text) continue
    msgs += 1
    const items = candidatesFromMessage(text, {
      sessionId: header.id || log.sessionId,
      cwd: header.cwd || '',
      at: event.time || header.createdAt,
      source: 'session',
    })
    localCand += items.length
    for (const it of items) if (samples.length < 40) samples.push(it.text)
  }
  sessions += 1
  cands += localCand
  console.log(`${(header.cwd || log.group).slice(-42).padEnd(44)} msgs=${String(parsed.events.filter(isHumanMessage).length).padStart(3)} cand=${String(localCand).padStart(3)}`)
}

console.log(`\n会话 ${sessions} 个｜用户消息 ${msgs} 条｜候选 ${cands} 句`)
if (samples.length) {
  console.log('\n样本：')
  for (const s of samples) console.log(' -', s)
}
