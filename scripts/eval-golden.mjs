// 用法：node scripts/eval-golden.mjs [--json]
import { runGolden, assertGolden } from '../bench/golden.mjs'

const m = runGolden()
assertGolden(m)
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(m, null, 2))
} else {
  console.log(`黄金集 ${m.corpus} 条记忆 / ${m.queries} 查询（${m.specific} 个定位查询）`)
  console.log(`Recall@1 ${(m.recallAt1 * 100).toFixed(1)}%  Recall@5 ${(m.recallAt5 * 100).toFixed(1)}%  MRR ${m.mrr.toFixed(3)}`)
  console.log(`隔离校验：${m.exclusionChecks}/${m.exclusionChecks} 通过；过期提示：${m.outdatedChecked}/${m.outdatedChecked} 通过`)
  console.log(`上下文预算：渲染 ${m.contextCharsAvg.toFixed(0)} 字符/次，最大 ${m.contextCharsMax}；粗估 ${m.approxTokensAvg} token/次，最大 ${m.approxTokensMax}（÷4 估算，非精确分词）`)
  for (const r of m.results) console.log(`${r.expected ? (r.hit1 ? '1' : r.hit5 ? String(r.rank) : 'MISS') : r.excludedOk ? 'OK' : 'LEAK'}  ${r.query}  => ${r.got.slice(0, 3).join(', ')}`)
}
