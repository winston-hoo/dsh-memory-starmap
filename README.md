# dsh-memory-starmap

把 DeepSeek Harness 的会话与零散知识，在本机沉淀成一条条「盖过章的记忆」，再用星图看得见、点得开、改得动。

一个 DSH 插件：Node 半边管存储与接口，浏览器半边管星图与面板。**不联网、不上传、不删除**。

## 它解决什么

对话里的结论、偏好、约束，聊完就散了。下次开新会话，模型还是从零开始。

这个插件做四件事：

1. **记下来**——每轮结束自动抽取事实，或手动加一颗星
2. **判清楚**——入库时一次算定密级、保留期、分区、重要度、标签
3. **看得见**——关系星图看结构，银河云图看时间
4. **忘得掉**——按艾宾浩斯衰减，过期只标「当时」，休眠归档但永不删除

## 两种视图

| 关系星图 | 银河云图 |
|---|---|
| 3D 球面布局，同标签/同人物/内容相似会连边 | 极坐标螺旋：半径=时间（外圈更新），角度=分区，亮度=记得多牢 |
| 拖动旋转、滚轮缩放、点星看详情 | 月份同心圆刻度、时间窗缩放 1–12 倍、拖动平移 |

## 安装

```bash
dsh plugin --profile <你的 profile> add file:/path/to/dsh-memory-starmap
```

改完代码后要重新同步（`file:` 依赖是复制，不感知源码变化）：

```bash
node scripts/sync.mjs <profile>
```

重启 Harness，侧栏「自动化任务」下面会出现「记忆星图」。

## 使用

**面板三个标签**

- 关系星图 / 银河云图——看
- 记忆库——搜、改、休眠、归档、删（唯一能删的地方）
- 设置——自动记开关、扫描历史会话、整理阈值、导出

**给模型的三个工具**

| 工具 | 何时被调用 | 行为 |
|---|---|---|
| `memory_write` | 用户说「记住/以后都」、交代长期约束 | 判级 → 盖章 → 入库，一次一条 |
| `memory_recall` | 新任务开始、需要偏好/背景、用户提「之前说过」 | 关键词+亮度+重要度加权排序，默认排除 L3，命中即强化 |
| `memory_forget` | 用户说「别记了」或事实被推翻 | 只转休眠/归档，**不删除** |

配套注入一段系统提示，告诉模型什么时候该记、什么时候该查、召回结果只是参考。

## 它怎么判断「值得记」

两个来源，各自一套门槛：

**用户消息**
- 第一人称事实：`我在做 X，用 Y`、`我喜欢 Z`
- 明确决定：`记住 / 以后别 / 确定用 / 统一用 / 约定是`
- 带领域词的第三人称事实：`项目 X 基于 Y`
- 必须有「锚点」：项目名/技术词/书名号/英文专名/数字；空泛叙述（「我说不清楚」）丢

**助手结论**（事实密度更高）
- 命中结论词：`结论 / 根因 / 原因 / 建议 / 方案是 / 所以 / 因此 / 取决于`
- 22–120 字，无 markdown、无列表、无「请停止/请说明」这类指令
- 没有领域词时必须有因果结构

**一律不收**：群聊摘录、系统上下文、AI 日记式叙述、`昵称：内容` 转发、问句、任务指令、代码路径。

宁可漏，不可滥。扫出 0 条是正常的——大多数会话本来就没有可长期留存的事实。

## 数据在哪

```
~/.dsh/plugins-data/memory-starmap/<workspace-slug>/memory.sqlite
```

按工作区一本库，slug 带 8 位哈希，`D:\x` 和 `D:/x` 归一化到同一个库。删掉整个目录 = 清空该工作区记忆，宿主的会话记录不受影响。

## 接口

面板走本地 HTTP，`127.0.0.1` + token。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/starmap/api/state` | 库位置、统计、工具/提示/自动记/整理状态 |
| GET | `/starmap/api/graph` | 星图数据（stars + layout + edges） |
| POST | `/starmap/api/scan` | 扫最近 N 个会话 `{limit, preview, scope}` |
| GET | `/starmap/api/library` | 分页 `?page&size&q&region&secrecy&state` |
| POST | `/starmap/api/memory/graph/add` | 加一条 `{text}` |
| POST | `/starmap/api/memory/graph/update` | 改 `{id, patch}` |
| POST | `/starmap/api/memory/graph/remove` | 彻底删除 `{id}` |
| POST | `/starmap/api/library/state` | 休眠/唤醒/归档 `{id, action}` |
| POST | `/starmap/api/reveal` | 揭示 L3 原文（留审计） |
| POST | `/starmap/api/sweep` | 立即整理一次 |
| POST | `/starmap/api/config` | 改运行时开关 |
| GET/POST | `/starmap/api/export` `/import` | 导出 / 导入（hash 校验） |

## 开发

```bash
node scripts/dev-smoke.mjs      # 存储 + 判级 + 布局，不启动 DSH
node scripts/build-client.mjs   # 把 client/parts/* 拼成单文件 client/client.js
node scripts/check-client.mjs   # 用假宿主跑一遍 factory + apply
node scripts/probe-extract.mjs  # 离线统计各工作区能抽出多少候选
npm test                        # 12 条单测
```

浏览器端的硬约束：**必须单文件**。不能动态 `import()`，不能引 Node 内置模块。`ModuleLoader.load({id})` 的 id 必须是包名，写成短 id 会被静默丢弃——表现是文件加载了但 `apply` 从不执行。

## 设计取舍

**为什么「遗忘 ≠ 删除」**：记忆的价值随时间衰减，但「过时」本身是信息。所以过期只打 `invalidAt`，星变灰、详情标「当时」，原文一直在。三级迁移（fading → 休眠 → 归档）只改状态字段，条数守恒。

**为什么不依赖模型判密级**：密级来自规则命中 + 用户显式标注 + 会话默认值。模型可以建议，但不能决定——这决定了它能不能被安全地用于跨会话召回。

**为什么默认读日志文件而不是检索服务**：行为和离线诊断完全一致，不受服务实现差异影响。实测同一个工作区，服务路径抽出 0 句、文件路径抽出 55 句。

**为什么永久档不参与整理**：钉住的记忆不该被自动任务动。反过来说，永久档给得太宽，整理就形同虚设——这是个需要克制的档位。

## 已知限制

- 中文相似度用 bigram Jaccard，长句容易误连边（已限每星 5 条）
- 搜索是 LIKE 全表，没上 FTS5（几千条内够用）
- 星图布局在 Node 进程同步计算，超过约 1500 条会卡
- 云端抽取（用模型做高质量抽取）没做，也未必该做——它破坏「零外联」
- 时间轴是极坐标螺旋，不是直角坐标的「横轴时间 + 纵轴分区」

## 许可与致谢

MIT。

星图绘制模块（`client/parts/starmap.src.js`）移植自 [dsh-aurabot-qq](https://github.com/aureth-labs/dsh-aurabot-qq) v1.3.0 的 `client/client.js`（MIT License, Copyright (c) 2026 Aurabot contributors），仅把插件专属的 `h/get/post/toast` 改成可注入依赖。布局与亮度算法沿用其原版实现。
