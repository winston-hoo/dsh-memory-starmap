// 运行时配置：cordis.patch.yml 是静态的，面板里改开关要落到这里。
// 全局一份（不分工作区），因为「自动记」是整个插件的行为开关。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(homedir(), '.dsh', 'plugins-data', 'memory-starmap')
const FILE = join(ROOT, 'config.json')

export const CONFIG_FILE = FILE

export function loadRuntimeConfig() {
  try {
    const raw = JSON.parse(readFileSync(FILE, 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

export function saveRuntimeConfig(patch) {
  const next = { ...loadRuntimeConfig(), ...(patch || {}) }
  try {
    mkdirSync(ROOT, { recursive: true })
    writeFileSync(FILE, JSON.stringify(next, null, 2), 'utf8')
  } catch { /* 写不进去就只在内存里生效 */ }
  return next
}
