// P2 记忆质量单测：清洗 markdown、补全从句主语、分区/保留期修正、改写去重。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanSentence, anchorClause } from '../src/shape.js'
import { classify, judgeRegion, judgeTier } from '../src/classify.js'
import { rewriteOf } from '../src/dedup.js'

test('markdown 残留清干净：列表符、加粗、表格行、行内代码', () => {
  assert.equal(cleanSentence('- **网关**换成 `NapCat` 之后正常了'), '网关换成 NapCat 之后正常了')
  assert.equal(cleanSentence('## 结论：先改索引'), '结论：先改索引')
  assert.equal(cleanSentence('| 项目 | 值 |'), '', '表格整行丢弃')
  assert.equal(cleanSentence('---'), '')
  assert.equal(cleanSentence('[文档](https://x.com) 里写了部署顺序'), '文档 里写了部署顺序')
})

test('从句补主语：能补的补上，补不全的整条丢弃', () => {
  const ok = anchorClause('所以免费网关会返回 429', ['出站节流器把请求扣住 470 秒'])
  assert.ok(ok, '应该能补出主语')
  assert.equal(ok.completed, true)
  assert.match(ok.text, /出站节流器/)
  assert.match(ok.text, /所以免费网关会返回 429/)

  // 没有前文 → 丢掉
  assert.equal(anchorClause('所以这对', []), null)
  // 前文全是虚词 → 丢掉
  assert.equal(anchorClause('但是这样不行', ['但是']), null)
  // 本身就是完整句 → 原样保留
  const plain = anchorClause('网关建议换成仍在维护的 NapCat', [])
  assert.equal(plain.completed, false)
})

test('分区：用户立的规矩进 core，闲聊偏好进 person，踩坑进 event', () => {
  assert.equal(judgeRegion('永远不要假装删除，删除只能在面板里手动做'), 'core')
  assert.equal(judgeRegion('我不喜欢在晚上改生产环境的配置'), 'person')
  assert.equal(judgeRegion('今天把索引换成了自建倒排，召回从 30ms 降到 0.4ms'), 'event')
  assert.equal(judgeRegion('SQLite 的 WAL 模式在 Windows 上要先关掉再删文件'), 'knowledge')
})

test('保留期：默认 30 天，不再「有标签就 90 天」', () => {
  assert.equal(judgeTier('网关建议换成仍在维护的 NapCat', 'knowledge', { tags: ['网关'] }), 2)
  assert.equal(judgeTier('网关建议换成仍在维护的 NapCat', 'knowledge', { hits: 3 }), 3)
  assert.equal(judgeTier('永远不要假装删除', 'core'), 0)
  // 纯因果连词不升 90 天：实测存量里 94.5% 的 tier3 都是这么命中，等于把「重要」变成长度函数
  assert.equal(judgeTier('所以免费网关会返回 429，因此要加节流器兜底', 'knowledge'), 2)
  // 显式结论 / 规范措辞才升
  assert.equal(judgeTier('结论：网关 429 是因为没有节流器兜底', 'knowledge'), 3)
  assert.equal(judgeTier('口径是：所有金额一律按出场日归集，给财务看的定版', 'knowledge'), 3)
})

test('改写去重：同一件事换个说法能识别，不同事不能误判', () => {
  assert.equal(
    rewriteOf('月租车涨到 380 元后三个月内流失了 27 辆', '月租车价格调整为 380 元以后，三个月流失了 27 辆车，续费率掉到 82%'),
    true,
  )
  assert.equal(rewriteOf('月租车涨到 380 元后流失 27 辆', 'SQLite 的 WAL 模式要先关掉再删文件'), false)
  // 长度相近但毫无共同词 → 绝不能并条（截断坐标轴的坑）
  assert.equal(rewriteOf('记住：停车场平台不要再迁移 React', '结论是这套方案的核心问题在于会话没有加载到插件'), false)
  // 同一件事只换了个动词
  assert.equal(rewriteOf('网关换成 NapCat 之后正常了', '把网关改成 NapCat 就恢复正常'), true)
})

test('classify 带 hits 时才会升级保留期', () => {
  const a = classify('网关建议换成仍在维护的 NapCat', { cwd: 'D:/x' })
  const b = classify('网关建议换成仍在维护的 NapCat', { cwd: 'D:/x', hits: 5 })
  assert.equal(a.tier, 2)
  assert.equal(b.tier, 3)
})