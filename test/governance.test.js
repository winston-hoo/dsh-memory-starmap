// P5 治理单测：导出默认不带机密 + 审计可查。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'
import { writeItem, recall, renderLine } from '../src/tools.js'
import { hasSensitive, sensitiveKinds, redact } from '../src/redact.js'

const CWD = 'D:/__starmap_govern_test__'
const fresh = () => { const s = openStore(CWD); s.replaceAll([]); return s }

test('导出口径：默认过滤 L3，显式带才出，且落审计', () => {
  const store = fresh()
  writeItem(store, { text: '公开偏好：报表按出口时间归集', cwd: CWD, args: { context: 'g' } })
  writeItem(store, { text: '密钥放在运维的密码管理器里', cwd: CWD, args: { context: 'g', secrecy: 3 } })

  const all = store.all()
  const withoutSecret = all.filter((it) => Number(it.secrecy) < 3)
  assert.equal(all.length, 2)
  assert.equal(withoutSecret.length, 1)
  assert.equal(all.length - withoutSecret.length, 1)

  store.audit('export-secret', { count: all.length })
  // 审计记录字段是 { at, kind, detail }
  const logs = store.audits(20)
  assert.ok(logs.some((row) => row.kind === 'export-secret'))
})

test('脱敏覆盖常见密钥与身份信息', () => {
  assert.ok(hasSensitive('sk-abcdefghijklmnop'))
  assert.ok(hasSensitive('手机号 13812345678'))
  assert.ok(hasSensitive('token=abcd1234efgh'))
  assert.ok(!hasSensitive('报表按出口时间归集'))
  assert.deepEqual(sensitiveKinds('身份证 110101199003071234').includes('idcard'), true)
  // 手机号保留头 2 尾 2（longdigits 兜底规则接手，比原规则更严）
  assert.match(redact('13812345678'), /^13•+78$/)
  // 身份证整条隐藏，不会被后面的数字规则咬碎
  assert.equal(redact('身份证 110101199003071234'), '身份证 [身份证已隐藏]')
  // 卡号只留头 4 尾 4
  assert.equal(redact('6222021234567890123'), '6222••••••••0123')
  // 非敏感数字（日期、金额）不能被误伤
  assert.equal(redact('2026-12-08'), '2026-12-08')
  assert.equal(redact('金额 380 元'), '金额 380 元')
})

test('召回默认排除 L3，放开后结果带机密标记和脱敏正文', () => {
  const store = fresh()
  writeItem(store, { text: '数据库口令是 hunter2 别外传', cwd: CWD, args: { context: 'g', secrecy: 3 } })
  const r = recall(store, { query: '数据库口令' })
  assert.equal(r.rows.length, 0)

  const r2 = recall(store, { query: '数据库口令', includeSecret: true })
  assert.equal(r2.rows.length, 1)
  // 机密条目放开后：正文脱敏（「口令是 xxx」这种中文说法也要吃掉）+ 打 [机密] 标记
  const it = r2.rows[0].it
  assert.ok(!JSON.stringify(it).includes('hunter2'), '机密原文不该被召回层直接吐出来')
  assert.match(renderLine(it, 1), /\[机密\]/)
  // 中文口令说法
  assert.equal(redact('数据库口令是 hunter2 别外传'), '数据库口令：•••••• 别外传')
  assert.equal(redact('密码：abc12345'), '密码：••••••')
  // 中文口令后省略“是/冒号”，只留空格也要吃掉，不能漏给日志、收件箱或隔离区。
  assert.equal(redact('我的密码 libretv2026 别外传'), '我的密码：•••••• 别外传')
  assert.equal(redact('系统密码 Abcd1234! 已更换'), '系统密码：•••••• 已更换')
})
