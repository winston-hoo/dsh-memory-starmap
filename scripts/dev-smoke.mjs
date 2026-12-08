// 开发自检：不启动 dsh，直接验证存储 + 判级 + 布局 + 组图。
// 用法：node scripts/dev-smoke.mjs
import { openStore, workspaceSlug } from '../src/store.js'
import { classify } from '../src/classify.js'
import { makeItem } from '../src/item.js'
import { buildEdges, layoutGraph3d, brightness, toStarTier } from '../src/graph.js'

const cwd = 'D:/__starmap_smoke__'
const store = openStore(cwd)
store.replaceAll([])

const samples = [
  '我在做 asset-warning-system，用 Spring Boot + Vue3，准备 ISO 申报',
  '记住：停车场平台 park_platform 不要迁移 React，测试不足风险太大',
  '我的 API key 是 sk-abc123，别写进代码里',
  '中国西电现在的主线逻辑是特高压招标，明天看集合竞价',
  '关山灯写到第十一卷了，男主陈牧云的核心动机是守护铁门关',
  '这周先把星图的时间视图做出来',
]

const items = samples.map((text) => {
  const grade = classify(text, { cwd })
  return makeItem(text, { grade, cwd, source: 'smoke' })
})
store.saveMany(items)

const all = store.all()
console.log('写入：', all.length, '条')
for (const it of all) console.log(` - [${it.region}/L${it.secrecy}/tier${it.tier}/imp${it.importance}] ${it.text.slice(0, 30)} tags=${it.tags.join(',')}`)

const graphItems = all.map((it) => ({ ...it, tier: toStarTier(it.tier) }))
const edges = buildEdges(graphItems)
const layout = layoutGraph3d(graphItems, { now: Date.now() })
const stars = graphItems.map((it) => ({
  id: it.id,
  ...layout.positions[it.id],
  brightness: brightness({ S: undefined, lastHit: it.lastHit }, it),
  region: it.region,
  cluster: layout.clusters[it.id],
}))

console.log('\n布局：version', layout.version, 'radius', layout.radius, 'groups', layout.groups.length, 'edges', edges.length)
console.log('星：', stars.map((s) => `${s.id.slice(-6)}@(${s.x},${s.y},${s.z}) b=${s.brightness.toFixed(2)} c=${s.cluster}`).join('\n    '))
console.log('\n分页：', JSON.stringify(store.page({ size: 3 }).total))
console.log('统计：', JSON.stringify(store.stats()))
console.log('slug：', workspaceSlug(cwd))
console.log('\nOK')
