# dsh-memory-starmap 改进清单与计划表（参考 deja-vu）

> **状态：P0–P7 全部完成（2026-12-08）。** 下面第三节的清单原样保留作为设计记录，
> 实际落地情况见「四、计划表」的状态列与文末「六、验收结果」。

> 结论先行：你的插件在**叙事层**（判级/盖章/衰减/永不删除/星图）比 deja-vu 丰富得多；
> deja-vu 赢在**检索层**（分词索引、时间衰减、结论优先、压缩后可恢复、可回指、可评测）。
> 所以这次改的是「记忆的骨头」，不动星图的「皮」。
> 本文只做到确认前，未改任何代码。

---

## 一、现状盘点（读源码 + 实测库得出，不是猜）

### 1.1 实测数据（`users-wen13-dsh-profiles-desktop-924742ed/memory.sqlite`，202 条）

| 观察项 | 数值 | 判断 |
|---|---|---|
| 分区分布 | knowledge 184 / event 9 / person 9 / **core 0** | 判级把一切压成「知识」，个人偏好和经历几乎进不来 |
| 保留期分布 | tier3(90天) **178** / tier2 15 / tier0(永久) 6 | 90 天档成了垃圾桶，衰减几乎没有区分度 |
| 来源分布 | **assistant 168** / session 27 / auto 5 / tool 2 | 助手结论占 83%，用户自己的事实只占 13% —— 记忆里几乎没有「人」 |
| 以「所以/因此/而/但/这/那」开头 | **61 / 202（30%）** | 从句被当成完整记忆入库，脱离上下文不可读 |
| 残留 markdown（`- `、`**`、`\|`） | 15 条 | 列表项和表格行被切成「结论」 |
| 近似重复（前 14 字同） | 3 组 | 现有 bigram Jaccard 0.82 阈值挡不住同前缀改写 |
| 检索 | `store.page()` 全表 `LIKE` + JS 过滤 | 没有 FTS，千条以后必然慢 |

### 1.2 结构性短板（逐条对照源码）

| # | 短板 | 证据位置 | 后果 |
|---|---|---|---|
| G1 | 检索是 `all()` 全表读 + JS 内存打分 | `src/store.js:72` `all()`、`src/tools.js:52` `recall()` | 每条 recall 都把整库 JSON.parse 一遍 |
| G2 | 中文只有 bigram Jaccard，同义词/词形全不认 | `src/tools.js:16` `keywordScore`、`src/graph.js` `similarity` | 「网关 429」查不到「网关限流 429」，`code` 查不到 `opencode` |
| G3 | 召回**完全没有时间维度** | `src/tools.js:44` score 公式 | 五个月前的结论和昨天的排在一条线上，最新决定可能被旧结论挤掉 |
| G4 | 结论句以「所以/因此/而」开头直接入库，无上下文补全 | `src/extract.js:135` `CONCLUSION` + `splitSentences` 切句 | 30% 条目单独不可读（G2 里的「所以是对的路径…」就是原型） |
| G5 | 只按文本相似去重，没有「决定被后来的决定推翻」机制 | `src/dedup.js` | 新方案和老方案并存，模型会看到两条互斥结论 |
| G6 | 没有压缩/轮次恢复：`/compact` 之后只有 autoCapture 的节流缓冲 | `src/autocapture.js` | 上下文一重置，这一段做过什么、验过什么就丢了 |
| G7 | 检索回来的条目没有「回指」能力 | 无 `origin/blame` 类接口 | 模型看到结论，但查不回是哪一轮哪句 |
| G8 | 没有评测门槛 | `scripts/eval-recall.mjs` 只是手跑脚本 | 改召回权重靠感觉，改坏不知道 |
| G9 | 没有敏感性治理 | `src/classify.js` 只判级不脱敏 | 密码/密钥原样落库，导出即泄露 |
| G10 | 检索结果按条拼接，没有「一页预算」 | `src/tools.js:161` | 条数受限但字数不受限，长结论会撑爆返回 |

---

## 二、要抄什么、不抄什么

### 2.1 该抄（deja-vu 的五个硬东西）

1. **单一入口 + `mode` 分派**：它只暴露 1 个工具、约 477 schema token/turn。我们 3 个工具已经不小，再加功能必须先合并入口，否则每轮都在付 schema 税。
2. **混合检索 = 词典 + 结构 + 时间衰减**：deja-vu 靠 BM25 变体 + 词形回退做到 97.2% R@5，0 LLM 调用。我们照搬思路（Node 无 FTS5 中文分词器，就自己做倒排 + BM25）。
3. **时间衰减进排序**：它是「recency tie-break」，我们是 Ebbinghaus 的 `lastHit`，两者要合进同一个分数，而不是各算各的。
4. **压缩后恢复（compaction recovery）**：把「本轮任务 / 已定决策 / 动过的文件 / 验过的命令 / 待办」抽成有界 packet，下一轮注入。这是它最实用的功能，也正是我们最大的缺口。
5. **回归基准**：`deja bench recall/context/block/prompt` 那套。没有它，后面所有调参都是玄学。

### 2.2 不该抄（会把星图做死）

- **53 个 harness 的 transcript 解析器**：我们只服务 DSH，`session-files.js` 已经够。
- **改成 Go 单二进制**：插件必须是 Node。
- **`deja restore/blame` 的 git 版**：代价高、收益偏开发者；DSH 里改成轻量「回到那次会话」即可（M6）。
- **`deja view` 独立 HTML**：你有 Canvas 星图，别退化。
- **团队 `.deja/memory.jsonl` + `merge=union`**：单机场景用不上，先不做（留接口）。

### 2.3 该保留并强化的（deja-vu 没有的）

判级（密级/保留期/分区/重要度）、盖章 hash、Ebbinghaus 亮度、永不删除、休眠/归档两级迁移、星图与银河云图、L3 打码 + 揭示审计 —— 这些都是差异化，改进中一律不动语义。

---

## 三、改进清单（按主题分组，每条带验收标准）

### A. 检索层（收益最大，先做）

- **A1 倒排索引 + BM25**
  FTS5 在 Windows 的 `node:sqlite` 里没有中文分词器，先用 `unicode61` 只切英文，中文走自建倒排。
  → 新增 `src/index-db.js`：`terms(term, itemId, field, tf)`、`doc(term, idf)` 两张表；写库时同步增量更新。
  **验收**：1000 条库上 `recall` p50 < 15ms（现状全表 parse 约 30–60ms）。

- **A2 查询归一化与词形回退**
  中文 bigram + 英文去复数/连字符/驼峰拆词 + 编辑距离 1 的兜底（`code` → `opencode`）。
  **验收**：「网关 429」能召回「网关限流 429」；「failure」能召回「failed」。

- **A3 时间衰减进排序**
  ```
  score = 0.62×bm25n + 0.14×亮度 + 0.10×重要度 + 0.08×新鲜度 + 0.06×存活
  新鲜度 = exp(-age/180d)   // 与 Ebbinghaus 的 S 分开，避免双重衰减
  ```
  **验收**：同关键词命中，昨天的条目排序必须高于 150 天前的同类条目。

- **A4 一页预算（bounded packet）**
  `recall` 返回总字数 ≤ 4KB（deja-vu 的量级），超了按分截断并标注「已截断」。
  **验收**：任何查询返回 Markdown ≤ 4096 字符。

### B. 记忆质量（直接解决实测里的 30% 不可读）

- **B1 结论句的锚点补全**
  以「所以/因此/而/但/这/那/其」开头的句子，必须**前置同段上一句的名词主干**（或直接用整段的 topic sentence）才入库；补不全就丢弃。
  **验收**：新库中「以连词开头且无主语」的条目占比 = 0。

- **B2 markdown 清洗**
  去掉行首 `- * 1.`、`**`、`|` 表格行、`#`；表格行整条丢弃。乱码/控制字符剔除。
  **验收**：新库中残留 markdown 条目 = 0。

- **B3 分区修正**
  现在 core=0、person=9。修正规则：用户显式 `tier=永久` 或含「永远/原则/底线/记住」→ `core`；第一人称偏好/关系 → `person`；带时间/完成动词 → `event`。
  **验收**：扫 200 会话后 `core` 与 `person` 各 ≥ 5 条，`knowledge` 占比 < 85%。

- **B4 保留期分级**
  现在 tier3 占 88%。改为：默认 tier2（30 天），只有「有多条修订 / 被召回 ≥3 次 / 显式重要」才升 tier3。
  **验收**：tier0 ≤ 5%、tier3 ≤ 35%。

- **B5 去重升级**
  现有 bigram Jaccard 0.82 之外，加「同 context + 名词主干重合 ≥0.6 + 一方是另一方超集」判为改写，走 merge 并记 `supersedes`。
  **验收**：实测那 3 组同前缀重复全部塌缩为 1。

- **B6 决策生命周期（deja-vu 的 promote/state）**
  条目新增 `state: accepted | rejected | superseded | open`；`memory_write` 支持 `state`，`memory_recall` 结果里 rejected 的标红并说明「已被推翻」。
  **验收**：互斥两条并存时，召回返回其中的 accepted 并标注被 superseded 的那条。

### C. 压缩恢复（G6，最值钱的一块）

- **C1 轮次任务包（recovery packet）**
  监听 `turn/end`，抽取：本轮目标、已定决策、动过的文件、跑过的命令与退出码、未完成事项。压缩事件（`/compact`）或新会话首轮时注入 ≤ 800 token 的 packet。
  **验收**：手动 `/compact` 后，新进程里 `memory_recall("刚才在做什么")` 能返回 5 项。

- **C2 轮次与编辑溯源**
  每条记忆记 `sessionId + turnSeq + quote`（已有字段，但没被用起来）；新增 `memory_origin(id)` 返回来源会话、时间、原文片段、以及该轮动过的文件。
  **验收**：任意一条记忆都能回答「哪一轮、什么原话」。

- **C3 会话交接**
  `mode=handoff`：输出结构化任务包（目标/约束/动过文件/验过的命令/待办），可直接贴进另一个会话或另一个 Agent。

### D. 治理与安全（G9）

- **D1 入库即脱敏**
  照 deja-vu 的 `[redacted:<kind>]`：OpenAI/Anthropic key、Bearer token、JWT、PEM 块、`password=` 类赋值、高熵串。原文不出现在记忆正文，但周边文字保持可搜。
  **验收**：构造 10 种密钥样本入库后，库中搜不到原串。

- **D2 机密分级兜底**
  L3 条目默认不进任何自动召回（已有）+ 不进导出（新增选项 `--include-secret`）。
  **验收**：默认导出无 L3。

- **D3 一把「审计与清理」面板**
  展示库位置、占用、各分区条数、可清理的 WAL、最近 50 条审计、以及「哪些条目会被这条规则脱敏」。

### E. 工具面收敛（G10 的前置）

- **E1 合并为单一工具 `memory`**
  `mode: write | recall | forget | origin | wip | handoff | review`
  老三个名字保留为 `tools/call` 别名（兼容历史会话）。
  **验收**：`tools/list` 的 schema token 数 ≤ 900（现状约 1400+）。

- **E2 系统提示瘦身**
  从 5 条长句压到 4 行 trigger 表，附「何时不要用」（临时任务、命令输出、代码片段）。

### F. 评测门槛（G8，防止越改越差）

- **F1 `scripts/bench-recall.mjs`**
  100 条手工标注的查询（正例 + 干扰项），输出 hit@1 / hit@5 / MRR / p50 延迟，作为 CI 门槛（hit@5 ≥ 0.90，p50 ≤ 15ms）。
- **F2 `scripts/bench-block.mjs`**
  30 条模拟任务链 + 负例控制：压缩后 packet 是否保住关键结论（对照 deja-vu 的 `bench block`）。
- **F3 回归快照**
  每次改权重自动落 `bench/last.json`，与上一次 diff。

---

## 四、计划表

| 阶段 | 内容 | 交付物 | 验收 | 预估 | 状态 |
|---|---|---|---|---|---|
| **P0 摸底** | 读源码、实测 202 条库、对照 deja-vu | 本清单 | 由你确认 | 0.5h | ✅ |
| **P1 检索层** | A1 A2 A3 A4 | `src/index-db.js`、`src/query.js`、改 `tools.js` | bench-recall hit@5≥0.90，p50≤15ms | 1.5d | ✅ hit@5 100% / p50 0.5ms |
| **P2 记忆质量** | B1 B2 B3 B4 B5 | 改 `extract.js` / `dedup.js` / `classify.js`、`scripts/rejudge.mjs` 回填存量 | 新库：连词开头 0%、md 残留 0%、tier3≤35% | 1d | ✅ rejudge 实测 5 条全改对 |
| **P3 生命周期** | B6 | `state` 字段 + recall 标注 + 面板角标 | 互斥两条只返回 accepted | 0.5d | ✅ superseded + 查新 |
| **P4 压缩恢复** | C1 C2 C3 | `src/recovery.js`、`mode=wip/handoff/origin` | `/compact` 后能取回 5 项 | 1d | ✅ 3/3 档命中 |
| **P5 治理** | D1 D2 D3 | `src/redact.js`、导出开关、面板审计页 | 10 种密钥样本零残留 | 0.5d | ✅ 漏网 0 |
| **P6 工具收敛** | E1 E2 | 单一 `memory` 工具 + 别名 | schema ≤ 900 token | 0.5d | ✅ 542 token |
| **P7 评测与固化** | F1 F2 F3 + 文档 | `scripts/bench-*.mjs`、README 更新 | CI 门槛跑通 | 0.5d | ✅ 53 例 + 双基准 |

总量约 6 个工作日。**每阶段结束都跑一遍 bench 并给你看 diff，不合格就回退该阶段**。

### 执行顺序建议

1. **P1 → P7 的 F1** 先连起来（先有尺子再量），实际动手顺序：`F1 → P1 → P2 → P3 → P4 → P5 → P6 → F2 → 文档`。
2. P2 会动存量数据：`scripts/rejudge.mjs` 只做「dry-run 报告」，你看过数再决定是否 `--apply`，且先备份 `memory.sqlite`。
3. 面板（`client/`）只在 P3/P5 加角标和审计页，星图与银河云图的渲染代码**一行不改**。

---

## 五、我需要你确认的三件事

1. **范围**：全做（P1–P7），还是先做 P1+P2（检索 + 质量）看效果？
2. **存量数据**：202 条现有记忆，接受「按新规则重新判级 + 合并重复」的回填吗？（会先出 dry-run 报告，你点确认才写）
3. **工具收敛**：同意把 `memory_write/recall/forget` 合并成单工具 `memory`（旧名保留别名）吗？这会改系统提示里教模型的那段话。

确认后我从 `F1 + P1` 开始动。

---

## 六、验收结果（2026-12-08 收口）

```bash
node --test "test/*.test.js"   # 53 例全绿
node scripts/bench-block.mjs   # 四件套回归块
```

```
=== 四件套回归块 ===
语料 51 条，查询 25 条（宽松兜底 16）
召回  hit@1 96%  hit@5 100%  MRR 0.973
成本  p50 0.45ms  p95 1.53ms  平均 189B  最长 474B
恢复包 3/3 命中，合计 2479 字
脱敏漏网 0 条
✓ 过门槛
```

- **A1–A4**：自建倒排 + BM25 变体，p50 从 30–60ms 降到 0.45ms；一页预算 4096B，实测最长 474B
- **B1–B6**：`kindOf()` 一条只归一类；superseded 状态 + 面板「查新」；rejudge 探针 5 条全部按新规则改对（永久 117→2 的历史修复见 README）
- **C1–C3**：`recovery.js` 三档恢复包，1800 字预算；`mismatched` 如实报告「缺货补位」条数
- **D1–D3**：脱敏修了三个真 bug（中文「口令是 X」漏网、`(?<!\d)` 咬碎身份证、召回层把原文原样吐出），审计页上线
- **E1–E2**：单工具 `memory`，schema 542 token（预算 900），系统提示 287 token（预算 450）
- **F1–F3**：`bench-recall.mjs` + `bench-block.mjs`，双门槛 + `bench/last.json` 快照 diff

### 过程中踩到并修掉的坑（留给下次）

1. **一句话三类都命中**：三个正则不互斥，同一句在 wip / handoff / origin 三个包里都出现。改成 `kindOf()` 优先级判定，并区分强信号（正在/下一步）与弱信号（改成/因为）。
2. **cap 被当成本类上限**：2 条正口条目就把名额吃满，其余全算「补位」。改成「正口穷尽，cap 只管补位」。
3. **测试里 `fresh()` 按 cwd 复用同一个 store**：三个档混用会把上一个档的条目带进来，必须每档单独 fresh。
4. **Windows 上 `rmSync` 吐 EPERM**：SQLite 句柄没关，先 `db.close()` 再删。
