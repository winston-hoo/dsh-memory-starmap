// 直接读 ~/.dsh/sessions 下的会话日志（当 sessionQuery 服务没挂时用）。
// dsh 的 jsonl 后端是「每行一个 zstd frame」追加写，逐帧解压才能拿到全部事件。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { zstdDecompressSync } from 'node:zlib'

const SESSIONS_ROOT = join(homedir(), '.dsh', 'sessions')
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 逐帧解压一个 dsh 会话日志，返回 utf8 文本。 */
export function decodeLog(buffer) {
  const starts = []
  let at = 0
  while ((at = buffer.indexOf(MAGIC, at)) !== -1) {
    starts.push(at)
    at += 4
  }
  if (!starts.length) return ''
  const chunks = []
  for (let i = 0; i < starts.length; i += 1) {
    const slice = buffer.subarray(starts[i], starts[i + 1] ?? buffer.length)
    try {
      chunks.push(zstdDecompressSync(slice).toString('utf8'))
    } catch {
      break // 尾部半帧（正在写入）就停在这里
    }
  }
  return chunks.join('')
}

/** 枚举所有会话日志文件，最新的在前。 */
export function listLogs() {
  const out = []
  let groups = []
  try { groups = readdirSync(SESSIONS_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { return out }
  for (const group of groups) {
    const groupDir = join(SESSIONS_ROOT, group.name)
    let sessions = []
    try { sessions = readdirSync(groupDir, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { continue }
    for (const session of sessions) {
      const dir = join(groupDir, session.name)
      let files = []
      try { files = readdirSync(dir).filter((f) => f.endsWith('.jsonl.zstd')) } catch { continue }
      if (!files.length) continue
      // 取版本号最大的那个文件（v4 > v3 …）
      const file = files.sort().pop()
      const path = join(dir, file)
      let stat
      try { stat = statSync(path) } catch { continue }
      out.push({ path, dir, group: group.name, sessionId: session.name.replace(/^session-/, ''), size: stat.size, mtime: stat.mtimeMs })
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

/** 解析一份日志：首行是会话头，其余是事件。 */
export function parseLog(text) {
  const lines = text.split('\n').filter(Boolean)
  let header = null
  const events = []
  for (const line of lines) {
    let obj
    try { obj = JSON.parse(line) } catch { continue }
    if (!header && obj.type === 'session') { header = obj; continue }
    if (obj && typeof obj.type === 'string') events.push(obj)
  }
  return { header, events }
}

export function readLog(file) {
  const text = decodeLog(readFileSync(file))
  return parseLog(text)
}

/** 只读头部（解第一帧就够），用于按 cwd 快速筛选。 */
export function readHeader(file) {
  try {
    const buf = readFileSync(file)
    const first = buf.subarray(0, buf.indexOf(MAGIC, 4) > 0 ? buf.indexOf(MAGIC, 4) : buf.length)
    const text = zstdDecompressSync(first).toString('utf8')
    return parseLog(text).header
  } catch {
    return null
  }
}

export const sessionsRoot = () => SESSIONS_ROOT
