// 用假的宿主环境跑一遍 client/client.js：验证 factory 顶层代码和 apply 不抛错。
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const code = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
const calls = []
let loaded = null

const React = {
  createElement: () => null,
  useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
  useEffect: () => {},
  useRef: (v) => ({ current: v }),
  useCallback: (f) => f,
  useMemo: (f) => (typeof f === 'function' ? f() : f),
  Fragment: 'Fragment',
}

const sandbox = {
  window: { __ModuleLoader__: { load: (mod) => { loaded = mod } } },
  console,
  document: { createElement: () => ({}) },
  fetch: () => Promise.resolve({ json: async () => ({ ok: true }) }),
  setTimeout,
  clearTimeout,
  URL,
  localStorage: { getItem: () => null, setItem: () => {} },
}
vm.createContext(sandbox)
vm.runInContext(code, sandbox, { filename: 'client.js' })

if (!loaded) throw new Error('client.js 没有调用 __ModuleLoader__.load')
console.log('id =', loaded.id)

const mod = loaded.factory((name) => {
  if (name === 'react') return React
  throw new Error('未知模块：' + name)
})
console.log('exports =', Object.keys(mod).join(','))

const ctx = {
  get: (key) => {
    if (key !== 'slots') return undefined
    return {
      inject: (slot, fn) => { calls.push(slot); fn() },
      register: (spec) => { calls.push(spec.name + ':' + (spec.key || spec.id)); return () => {} },
    }
  },
}
mod.apply(ctx)
console.log('slots registered =', calls.join(' | '))
console.log('OK')
