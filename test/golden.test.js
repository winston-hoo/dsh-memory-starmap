// 固定合成语料的检索回归；与脚本共用同一基准，不触碰真实用户库。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runGolden, assertGolden, goldenCorpus, GOLDEN_QUERIES } from '../bench/golden.mjs'

test('golden 基准：检索质量、冲突提示、隔离与上下文预算', () => {
  const metrics = runGolden()
  assertGolden(metrics)
  assert.ok(goldenCorpus().length >= 20)
  assert.ok(GOLDEN_QUERIES.length >= 15)
  assert.ok(metrics.recallAt5 >= 0.9)
  assert.ok(metrics.mrr >= 0.75)
  assert.equal(metrics.exclusionsOk, true)
  assert.equal(metrics.outdatedWarningsOk, true)
  assert.ok(metrics.contextCharsMax <= metrics.budgetChars)
})
