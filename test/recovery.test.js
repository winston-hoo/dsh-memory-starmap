// P4 压缩恢复：/compact 之后还能把现场捞回来。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'
import { writeItem } from '../src/tools.js'
import { packRecovery, packetView, PACKET_BUDGET } from '../src/recovery.js'

const CWD = 'D:/__starmap_recovery_test__'
const fresh = () => { const s = openStore(CWD); s.replaceAll([]); return s }

function seed(store) {
  const add = (text, args = {}) => writeItem(store, { text, cwd: CWD, args: { context: '恢复测试', ...args } }).item
  add('停车场平台不要迁移到 React，一律用原生')
  add('永远不要假装删除：归档只是标记，原文必须还在')
  add('正在做：把告警口径改成按出口时间归集，还没做完')
  add('根因是 Redis 连接池上限 20 太小，所以晚高峰排队超时')
  add('下一步要核对月租车在册数和缴费明细的差')
  add('今天下午喝了一杯拿铁', { region: 'event', importance: 0.1 })
  add('L3 密钥是 sk-abcdefghijklmnop', { secrecy: 3 })
}

test('wip 模式：正在做的条目排前面', () => {
  const store = fresh(); seed(store)
  const p = packRecovery(store, { mode: 'wip', cwd: CWD })
  assert.ok(p.rows.length >= 3)
  const head = p.rows.slice(0, 3).map((it) => it.text).join('\n')
  assert.match(head, /正在做|下一步/)
  assert.match(p.text, /# 压缩前现场/)
})

test('handoff 模式：约束与禁令权重最高', () => {
  const store = fresh(); seed(store)
  const p = packRecovery(store, { mode: 'handoff', cwd: CWD })
  const joined = p.rows.map((it) => it.text).join('\n')
  assert.match(joined, /不要迁移到 React|永远不要假装删除/)
  assert.match(p.text, /# 交接包/)
})

test('origin 模式：只留定论与根因', () => {
  const store = fresh(); seed(store)
  const p = packRecovery(store, { mode: 'origin', cwd: CWD })
  const joined = p.rows.map((it) => it.text).join('\n')
  assert.match(joined, /根因/)
  assert.match(p.text, /# 原点/)
})

test('L3 机密默认不进包，显式要求才进', () => {
  const store = fresh(); seed(store)
  const p1 = packRecovery(store, { mode: 'wip', cwd: CWD, limit: 30 })
  assert.ok(!p1.rows.some((it) => Number(it.secrecy) >= 3))
  const p2 = packRecovery(store, { mode: 'wip', cwd: CWD, limit: 30, includeSecret: true })
  assert.ok(p2.rows.some((it) => Number(it.secrecy) >= 3))
  // 就算进了包，正文也必须脱敏（中文口令说法整段吃掉，比 api-key 规则更严）
  assert.ok(!p2.text.includes('sk-abcdefghijklmnop'))
  assert.match(p2.text, /密钥：••••••/)
})

test('packet 有预算上限，超了标记 dropped', () => {
  const store = fresh()
  for (let i = 0; i < 40; i++) {
    writeItem(store, { text: `正在做第 ${i} 件小事：把口径按出口时间归集，还剩一部分没核对（编号 ${i}）`, cwd: CWD, args: { context: '恢复测试' } })
  }
  const p = packRecovery(store, { mode: 'wip', cwd: CWD, limit: 30 })
  assert.ok(p.chars <= PACKET_BUDGET + 200, `超预算了：${p.chars}`)
  assert.ok(p.dropped > 0)
})

test('空库返回可读提示，不抛错', () => {
  const store = fresh()
  const p = packRecovery(store, { mode: 'wip', cwd: CWD })
  assert.equal(p.rows.length, 0)
  assert.match(p.text, /还没有可打包的现场/)
})

test('packetView 给面板的视图不含机密原文', () => {
  const store = fresh(); seed(store)
  const v = packetView(packRecovery(store, { mode: 'wip', cwd: CWD }))
  assert.equal(typeof v.count, 'number')
  assert.ok(v.items.every((it) => !/sk-abcdefghijklmnop/.test(it.text)))
})

// 回归：早先只按「命中措辞」挑，导致一句话三类都进——
// 「停车平台不要迁移到 React，一律用原生」在 origin / wip 包里也出现过，
// 因为 CONSTRAINT / ORIGIN / WIP 三个正则都不互斥。现在一句只归一类。
test('一句话只归一类：约束不会被塞进 origin / wip 包', () => {
  const store = fresh(); seed(store)
  const kinds = (mode) => packRecovery(store, { mode, cwd: CWD, limit: 30 }).rows.map((it) => it.text)
  const constraint = '停车场平台不要迁移到 React，一律用原生'
  assert.ok(kinds('handoff').some((t) => t.includes(constraint)))
  // 约束在 wip / origin 包里只可能是补位，且必须排在正口条目之后
  for (const mode of ['origin', 'wip']) {
    const p = packRecovery(store, { mode, cwd: CWD, limit: 30 })
    const rows = p.rows.map((it) => it.text)
    const at = rows.findIndex((t) => t.includes(constraint))
    if (at < 0) continue
    assert.ok(p.mismatched > 0, `${mode} 把约束当正口条目了`)
    const firstMismatch = rows.length - p.mismatched
    assert.ok(at >= firstMismatch, `${mode} 包里约束排在补位区之前（第 ${at + 1} 条，正口 ${firstMismatch} 条）`)
  }
})

test('语义不符的补位条目要如实报 mismatched', () => {
  const store = fresh()
  // 只有一条「喝拿铁」，跟 origin 完全不搭；缺货时允许补位，但必须报出来
  writeItem(store, { text: '今天下午喝了一杯拿铁', cwd: CWD, args: { context: '恢复测试', region: 'event' } })
  const p = packRecovery(store, { mode: 'origin', cwd: CWD })
  assert.equal(p.rows.length, 1, '缺货时可以补位，不该给空包')
  assert.equal(p.mismatched, 1, '补位要如实标记')
  assert.equal(packetView(p).mismatched, 1)
})

test('语义相符的包 mismatched 为 0', () => {
  // 每档单独一库：fresh() 按 cwd 复用同一个 store，混用会把上一档的条目带进来
  const cases = [
    ['wip', ['正在做：把告警口径改成按出口时间归集，还没做完', '下一步要核对月租车在册数和缴费明细的差']],
    ['origin', ['根因是 Redis 连接池上限 20 太小，所以晚高峰排队超时', '结论是零收入不等于免费放行，要按付费车次核']],
    ['handoff', ['停车场平台不要迁移到 React，一律用原生', '永远不要假装删除：归档只是标记，原文必须还在']],
  ]
  for (const [mode, texts] of cases) {
    const store = fresh()
    for (const text of texts) writeItem(store, { text, cwd: CWD, args: { context: '恢复测试' } })
    const p = packRecovery(store, { mode, cwd: CWD })
    assert.equal(p.rows.length, texts.length, `${mode} 应只取本档条目`)
    assert.equal(p.mismatched, 0, `${mode} 包混进了不相干的条目`)
  }
})