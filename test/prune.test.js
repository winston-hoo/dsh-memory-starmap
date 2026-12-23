// prune-v2 脚本守卫：候选只含未归档底层；缺裁决/超上限拒绝执行；--apply 只归档不删除。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openStore } from '../src/store.js'
import { makeItem } from '../src/item.js'

const SCRIPT = fileURLToPath(new URL('../scripts/prune-v2.mjs', import.meta.url))
const CWD = 'D:/__starmap_prune_cli_test__'
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0)

function mk(text, source = 'llm-scan') {
  return makeItem(text, {
    grade: { region: 'knowledge', tags: ['测试'], topics: ['测试'], tier: 2, secrecy: 1, importance: 0.5 },
    source, by: source === 'tool' ? 'model' : 'llm', cwd: CWD, sessionId: 's1', now: NOW, confidence: 0.8, quote: text,
  })
}

function setup() {
  const store = openStore(CWD)
  store.replaceAll([])
  store.setJson('inbox', [])
  store.setLayout(null)
  const b1 = mk('底层保留样本一：蓝色协议采用双写迁移')
  const b2 = mk('底层归档样本二：某次临时调试日志')
  const b3 = mk('底层归档样本三：已经被后续结论取代的猜测')
  const kb = mk('书房手动结论：发布前必须跑全量回归', 'tool')
  for (const it of [b1, b2, b3, kb]) store.save(it)
  return { store, b1, b2, b3, kb }
}

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
}

test('prune-v2：--dump 只导出未归档底层候选，不含书房条目', () => {
  const { store, b1, b2, b3, kb } = setup()
  const out = join(store.dir, 'dump.json')
  const r = run(['--cwd=' + CWD, '--dump', '--out=' + out])
  assert.equal(r.status, 0, r.stderr)
  const data = JSON.parse(readFileSync(out, 'utf8'))
  assert.deepEqual(data.items.map((x) => x.id).sort(), [b1.id, b2.id, b3.id].sort())
  assert.ok(data.items.every((x) => x.id !== kb.id), '书房条目不是候选')
  assert.equal(data.items[0].id.startsWith('mem_'), true)
})

test('prune-v2：缺裁决/未知 id/超保留上限都会拒绝，且不做任何改动', () => {
  const { store, b1, b2, b3 } = setup()
  const dir = store.dir

  const partial = join(dir, 'verdicts-partial.json')
  writeFileSync(partial, JSON.stringify({ verdicts: [{ id: b1.id, keep: true, reason: '留' }] }), 'utf8')
  const rPartial = run(['--cwd=' + CWD, '--verdicts=' + partial])
  assert.equal(rPartial.status, 1)
  assert.match(rPartial.stderr, /裁决不完整/)

  const unknown = join(dir, 'verdicts-unknown.json')
  writeFileSync(unknown, JSON.stringify({ verdicts: [
    { id: b1.id, keep: true }, { id: b2.id, keep: true }, { id: 'mem_not_exist', keep: true },
  ] }), 'utf8')
  const rUnknown = run(['--cwd=' + CWD, '--verdicts=' + unknown])
  assert.equal(rUnknown.status, 1)
  assert.match(rUnknown.stderr, /非候选条目/)

  const over = join(dir, 'verdicts-over.json')
  writeFileSync(over, JSON.stringify({ verdicts: [
    { id: b1.id, keep: true }, { id: b2.id, keep: true }, { id: b3.id, keep: true },
  ] }), 'utf8')
  const rOver = run(['--cwd=' + CWD, '--verdicts=' + over, '--max-keep=2', '--apply'])
  assert.equal(rOver.status, 1)
  assert.match(rOver.stderr, /超过上限/)
  const afterOver = openStore(CWD).all().filter((it) => !it.archivedAt)
  assert.equal(afterOver.length, 4, '超上限时不得归档任何条目')
})

test('prune-v2：预演不改动；--apply 备份后只归档被否决项、行数守恒、布局重建', () => {
  const { store, b1, b2, b3 } = setup()
  const dir = store.dir
  const verdicts = join(dir, 'verdicts.json')
  writeFileSync(verdicts, JSON.stringify({ verdicts: [
    { id: b1.id, keep: true, reason: '可复用结论' },
    { id: b2.id, keep: false, reason: '一次性调试日志' },
    { id: b3.id, keep: false, reason: '已被后续结论取代' },
  ] }), 'utf8')

  const dry = run(['--cwd=' + CWD, '--verdicts=' + verdicts])
  assert.equal(dry.status, 0, dry.stderr)
  const dryOut = JSON.parse(dry.stdout)
  assert.equal(dryOut.mode, 'dry-run')
  assert.equal(dryOut.kept, 1)
  assert.equal(dryOut.archived, 2)
  assert.equal(dryOut.unaffectedActive, 1)
  assert.equal(dryOut.report && existsSync(dryOut.report), true)
  assert.equal(openStore(CWD).all().filter((it) => it.archivedAt).length, 0, '预演不落盘')

  const applied = run(['--cwd=' + CWD, '--verdicts=' + verdicts, '--apply', '--max-keep=80'])
  assert.equal(applied.status, 0, applied.stderr)
  const out = JSON.parse(applied.stdout)
  assert.equal(out.ok, true)
  assert.equal(out.mode, 'apply')
  assert.equal(out.kept, 1)
  assert.equal(out.archived, 2)
  assert.equal(out.totalBefore, 4)
  assert.equal(out.totalAfter, 4, '只归档不删除，总行数守恒')
  assert.equal(out.activeAfter, 2, '保留 1 条底层 + 1 条书房')
  assert.equal(out.layoutRebuilt, true)
  assert.ok(out.backup && existsSync(out.backup), '执行前已生成 sqlite 备份')
  assert.ok(out.manifest && existsSync(out.manifest), '已写归档清单')
  assert.equal(out.audit, 'prune-v2')

  const after = openStore(CWD)
  const rows = after.all()
  assert.equal(rows.length, 4)
  assert.equal(rows.filter((it) => it.archivedAt).length, 2)
  const keptRow = rows.find((it) => it.id === b1.id)
  assert.equal(keptRow.archivedAt, undefined)
  const archRow = rows.find((it) => it.id === b2.id)
  assert.equal(archRow.archivedBy, 'prune-v2')
  assert.match(archRow.archiveReason, /一次性调试日志/)
  assert.ok(archRow.text.includes('临时调试日志'), '归档保留原文')
  assert.ok(after.getLayout()?.clusters, '布局已重建')
  assert.ok(after.audits(10).some((e) => e.kind === 'prune-v2'), '归档动作写入审计')
})
