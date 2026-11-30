// 把源码同步到已安装的 profile（file: 依赖是复制，不感知源码变化）。
// 用法：node scripts/sync.mjs [profile=web]
import { cpSync, existsSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const profile = process.argv[2] || 'web'
const target = join(homedir(), '.dsh', 'profiles', profile, 'node_modules', 'dsh-memory-starmap')

if (!existsSync(target)) {
  console.error(`未安装到 profile "${profile}"：${target}`)
  process.exit(1)
}

for (const dir of ['src', 'client']) {
  rmSync(join(target, dir), { recursive: true, force: true })
  cpSync(join(ROOT, dir), join(target, dir), { recursive: true })
}
for (const file of ['package.json', 'cordis.patch.yml']) {
  cpSync(join(ROOT, file), join(target, file))
}
console.log(`已同步到 ${target}`)
