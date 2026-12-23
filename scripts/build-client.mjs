// 把 parts/ 里的源码拼成单文件 client/client.js（浏览器端必须单文件）。
// 用法：node scripts/build-client.mjs
import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')

/** ESM 片段 → 可在同一 factory 作用域内共存的普通代码。 */
function stripModuleSyntax(source, { dropH = false } = {}) {
  let s = source
  s = s.replace(/^import[^\n]*\n/gm, '')
  if (dropH) s = s.replace(/^const h = React\.createElement\s*$/gm, '')
  const cut = s.indexOf('export default function MemoryStarMap')
  if (cut >= 0) s = s.slice(0, cut)
  s = s.replace(/^export \{[^}]*\}\s*$/gm, '')
  s = s.replace(/^export (function|const|class|let|var)/gm, '$1')
  return s.trim()
}

const escapeForTemplate = (css) => css.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')

const starmap = stripModuleSyntax(read('client/parts/starmap.src.js'), { dropH: true })
const galaxy = stripModuleSyntax(read('client/parts/galaxy.js'))
const palace = stripModuleSyntax(read('client/parts/palace.js'))
const panel = stripModuleSyntax(read('client/parts/panel.js'))
const css = escapeForTemplate(read('client/parts/starmap.css') + '\n' + read('client/parts/panel.css') + '\n' + read('client/parts/palace.css'))

// 诊断模式：把加载/注册结果写进 document.title，方便在浏览器里一眼看出卡在哪一步。
const probe = process.argv.includes('--probe')
const probeCode = probe
  ? `
    try { document.title = 'MS:加载'; } catch (e) {}
`
  : ''
const probeApply = probe
  ? `
      try {
        const badge = document.createElement('div')
        badge.id = 'ms-probe'
        badge.textContent = 'MS:' + (slots === undefined ? 'noslots' : 'slots-ok')
        badge.style.cssText = 'position:fixed;bottom:6px;left:6px;z-index:99999;font:11px monospace;background:#000;color:#0f0;padding:3px 6px;border-radius:4px'
        document.body.appendChild(badge)
      } catch (e) {}
`
  : ''

const out = `// dsh-memory-starmap · 浏览器端（单文件，构建产物，勿手改）
// 由 scripts/build-client.mjs 从 client/parts/ 生成。
window.__ModuleLoader__.load({
  id: 'dsh-memory-starmap',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const { useState, useEffect, useRef, useCallback, useMemo, Fragment } = React
    const h = React.createElement
    const inject = ['slots']
    const PANEL_ID = 'memory-starmap'
    const StarMapCss = \`${css}\`
    ${probeCode}

// ───────────────────────── 星图组件（移植自 starmap-extract） ─────────────────────────
${starmap}

// ───────────────────────── 银河云图 ─────────────────────────
${galaxy}

// ───────────────────────── 记忆宫殿（P3） ─────────────────────────
${palace}

// ───────────────────────── 面板 ─────────────────────────
${panel}

    function apply(ctx) {
      const slots = ctx.get('slots')
      ${probeApply}
      if (slots === undefined) return
      slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, Page))
      slots.inject('sidebar.panellist', () => slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 21, label: () => '记忆星图' }, SideIcon))
    }

    exports.apply = apply
    exports.inject = inject
    exports.Page = Page
    return module.exports
  },
})
`

const target = join(ROOT, 'client/client.js')
writeFileSync(target, out, 'utf8')

// 硬约束自检
const checks = [
  ['单文件', true],
  ['无动态 import()', !/\bimport\s*\(/.test(out)],
  ['无 node 内置模块', !/require\(['"](node:|fs|path|os|crypto)['"]/.test(out)],
  ['无 ESM import 语句', !/^\s*import\s/m.test(out)],
  ['工厂返回 exports', /return module\.exports/.test(out)],
]
let failed = 0
for (const [name, ok] of checks) {
  if (!ok) failed += 1
  console.log(`${ok ? '✓' : '✗'} ${name}`)
}
console.log(`产物：client/client.js  ${(statSync(target).size / 1024).toFixed(1)} KB`)
if (failed) process.exit(1)
