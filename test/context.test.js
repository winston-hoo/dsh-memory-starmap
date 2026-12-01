// 上下文锚点（P0）单测：让每条记忆知道自己在说什么事。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { contextOf, titleOf } from '../src/extract.js'

test('项目名取 cwd 末段', () => {
  assert.equal(contextOf('D:/work/acme-admin', ''), 'acme-admin')
  assert.equal(contextOf('D:\\work\\TgAgent', ''), 'TgAgent')
})

test('通用目录名往上再找一层', () => {
  assert.equal(contextOf('D:/work/dsh-data-web/server/data/workspace', ''), 'dsh-data-web')
  assert.equal(contextOf('C:/Users/you/Aurabot/qq-chats', ''), 'Aurabot')
  assert.equal(contextOf('D:/work/app/src', ''), 'work')
})

test('问候语和系统提示不当锚点', () => {
  assert.equal(contextOf('D:/work/acme-admin', '你好'), 'acme-admin')
  assert.equal(contextOf('D:/work/acme-admin', '你是一位资深前端'), 'acme-admin')
  assert.equal(contextOf('D:/work/acme-admin', '仓库：D:/x/park ——'), 'acme-admin')
})

test('URL 标题只留最后一段', () => {
  assert.equal(contextOf('D:/work/DSH', 'https://github.com/foo/billion-context'), 'DSH · billion-context')
})

test('括号后的从句和残缺引号会被清掉', () => {
  assert.equal(contextOf('D:/work/DSH', '你在做代码勘察'), 'DSH')
  assert.equal(contextOf('D:/work/DSH', '修复登录态（未完成'), 'DSH · 修复登录态')
  assert.equal(contextOf('D:/work/DSH', '中文「小说创作工'), 'DSH')
})

test('标题取最后一个 session/title', () => {
  const events = [
    { type: 'session/title', data: { title: '旧的标题' } },
    { type: 'session/title', data: { title: '新标题 · 排查 429' } },
  ]
  assert.equal(titleOf(events), '新标题 · 排查 429')
  assert.equal(titleOf([]), '')
})

test('两者都空时返回空串，不产生脏锚点', () => {
  assert.equal(contextOf('', ''), '')
  assert.equal(contextOf('D:/work/DSH', ''), 'DSH')
})
