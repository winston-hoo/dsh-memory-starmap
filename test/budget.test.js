// P6 工具收敛体检：schema + 系统提示必须够瘦，超了就报红。
// 依据：每一轮对话都要重新付这两份文本的钱，肥一点就是长期税。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerTools, SYSTEM_PROMPT } from '../src/tools.js'
import { openStore } from '../src/store.js'

const CWD = 'D:/__starmap_budget_test__'

/** 粗估 token：中文 1 字≈1 token，英文 4 字符≈1 token。宁可高估。 */
function approxTokens(text) {
  let t = 0
  for (const ch of String(text)) t += /[\u4e00-\u9fff]/.test(ch) ? 1 : 0.28
  return Math.round(t)
}

function defs() {
  const store = openStore(CWD); store.replaceAll([])
  const out = {}
  const tools = { register: (d) => { out[d.name] = d } }
  registerTools(tools, { getStore: () => store, getCwd: () => CWD, cfg: {} })
  return out
}

test('memory 主工具 schema 控制在 900 token 以内', () => {
  const d = defs().memory
  const body = JSON.stringify({ description: d.description, parameters: d.parameters })
  const n = approxTokens(body)
  assert.ok(n <= 900, `schema 肥了：${n} token`)
})

test('系统提示控制在 450 token 以内', () => {
  const n = approxTokens(SYSTEM_PROMPT)
  assert.ok(n <= 450, `系统提示肥了：${n} token`)
})

test('只注册四件套：memory + 三个兼容壳', () => {
  const names = Object.keys(defs()).sort()
  assert.deepEqual(names, ['memory', 'memory_forget', 'memory_recall', 'memory_write'])
})

test('action 枚举覆盖全部能力，不多不少', () => {
  const en = defs().memory.parameters.properties.action.enum
  assert.deepEqual(en.sort(), ['forget', 'get', 'inbox', 'recall', 'recover', 'resolve', 'stats', 'used', 'write'].sort())
})
