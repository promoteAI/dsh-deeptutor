# dsh-deeptutor

DeepSeek Harness（DSH）的纯 JS 学习模式插件工作区：讲解、出题判分、错题本
间隔复习、知识库管理，零 Python 依赖。设计与移植说明见
`docs/superpowers/specs/2026-11-26-study-mode-pure-js-design.md` 与
`deeptutor-plugin/docs/DETAIL.zh.md`。

## 一键门禁 `npm run gate`

把第 6 轮验收基线（M0 固化）、M1 扩展（讲解引用 + 出题 schema 强校验 +
复习 topic 筛选）、M2 扩展（Retriever 可插拔 + SQLite 迁移/双写/回滚）与
M3 扩展（学习路径规划 + 主题掌握度 + 跨库路由）固化为长期资产。依次运行
六个套件，任一失败或计数低于基线即退出非零（exit 1）：

| 套件 | 命令 | 基线 |
| --- | --- | --- |
| 宿主单测 | `node --test tests/host/*.mjs` | 182 pass |
| 集成冒烟 | `node --test tests/integration/smoke.mjs` | 1 pass |
| 17 步审计 e2e | `node --test tests/integration/e2e-17.mjs` | 17 pass |
| M1 e2e | `node --test tests/integration/e2e-m1.mjs` | 11 pass |
| M2 e2e | `node --test tests/integration/e2e-m2.mjs` | 10 pass |
| M3 e2e | `node --test tests/integration/e2e-m3.mjs` | 13 pass |

```bash
npm run gate        # 全绿输出 [gate] ✅，退出码 0
```

逐套运行（调试用）：

```bash
node --test tests/host/test-idx.mjs        # BM25 索引器
node --test tests/host/test-kb.mjs         # 知识库存储
node --test tests/host/test-wa.mjs         # 错题本间隔复习
node --test tests/host/test-quiz-schema.mjs # 出题 schema 强校验
node --test tests/host/test-retriever.mjs  # 可插拔检索（M2）
node --test tests/host/test-store-migrate.mjs # SQLite 存储 + 迁移/回滚（M2）
node --test tests/host/test-mastery.mjs    # 主题掌握度（M3）
node --test tests/host/test-planner.mjs    # 今日计划（M3）
node --test tests/host/test-topicroute.mjs # 跨库主题路由（M3）
node --test tests/host/study-tools.test.mjs
node --test tests/integration/smoke.mjs    # 端到端冒烟（无 HTTP）
node --test tests/integration/e2e-17.mjs   # 17 步审计 e2e（真实 HTTP）
node --test tests/integration/e2e-m1.mjs   # M1 引用/校验/筛选 e2e（真实 HTTP）
node --test tests/integration/e2e-m2.mjs   # M2 检索切换/双写/迁移回滚 e2e（真实 HTTP）
node --test tests/integration/e2e-m3.mjs   # M3 计划/掌握度/跨库路由 e2e（真实 HTTP）
node tests/perf/retrieval-baseline.mjs     # 检索性能基线（500 文档 p95 < 200ms）
```

## 学习路径与掌握度（M3）

**今日计划（可解释）**：`src/planner.mjs` 从三个本地事实源生成「讲解 →
出题 → 复习」序列——错题本（schema v2 原样）、主题掌握度
（`.study/mastery.json`）、知识库检索。每一步都携带 `basis`：真实的错题
id、掌握度数值、到期数与检索命中（kb/file/score/snippet）。主题排序恒为
掌握度升序（最弱优先）；掌握度 $<70$ 才进讲解槽位。全部本地纯 JS，
不依赖模型（出题仍按 deeptutor-quiz 围栏由模型生成）。
入口：`study_plan` 工具、`GET/POST /api/study/plan`。

**主题掌握度（ELO-lite）**：`src/mastery.mjs` 在 `.study/mastery.json`
（独立文件，不改动错题本 schema v2 的任何字段）维护 topic 级分数。公式
本地可复算（有单测逐值验证）：

```text
E = mastery/100        # 期望正确率
K = 20                 # 学习率
起点 = 50；答对 mastery += max(1, round(K*(1-E)))；答错 mastery -= max(1, round(K*E))
截断到 [0,100]。最小步长 max(1,…) 保证长时间连对/连错能真正触及边界
（纯 round 有不动点，弱项会永远卡住）。
```

更新来源：判分路由每题一条（`source: 'grade'`，整卷一次批量写盘）、
错题本 redo（`source: 'redo'`）。`grade_history` 式的历史行保留
before/after 轨迹，是最小二乘意义上的「本地复算闭环」——重放历史即得
当前分数（单测断言）。入口：`study_mastery` 工具、`GET /api/study/mastery`
（`?trend=1` 附曲线点，`?topics=a,b` 过滤）。

**跨库协同路由**：`src/topicroute.mjs` 先判主题再定向检索，两级本地规则：
①显式主题映射表 `.study/kb/topic-map.json`（命中即用，目标库不存在则
穿透）；②关键词重叠打分（BM25 分词，库名 ×3 / 描述 ×2 / 文档标题 ×1，
并列按字母序保持确定性）；③无信号回退默认库。返回值带 `routedBy`
（map | keyword | fallback）与 `reason`，路由决策本身也可解释。
入口：`study_kb action:'routeTopic'`、`search + route:true`、
`study_teach(concept, {route:true})`、`GET /api/study/kb?route=<主题>`、
`GET/POST /api/study/topic-map`。

**dashboard 围栏（只增不删）**：`plan` 步骤新增 `reason`（引用
`study_plan` 的依据原文）；新增可选字段 `masteryTrend`
（`{date, value, topic}[]`，来自 `study_mastery(includeTrend)`，前端渲染
SVG 折线）。旧围栏 payload 不含新字段时渲染行为与之前完全一致。

## 检索与存储（M2）

**Retriever 可插拔**：统一契约 `retriever.search(kbDocs, kb, query, opts)`，
三实现：`bm25`（默认，包装 `src/idx.mjs`）、`vector`（暴力余弦，需注入
`opts.embed`）、`hybrid`（BM25 ∪ 向量 + RRF 融合，向量通道失败自动 BM25
兜底）。调用方只依赖 `src/kb.mjs` 的 `searchDocs` / `src/retriever.mjs` 的
`createRetriever`，不直接 import `idx.mjs`。切换方式：
`DEEPTUTOR_RETRIEVER=hybrid`（环境配置）或 `setRetriever('hybrid')`（运行时）；
嵌入生成走模型层 API（调用方注入 `embed(text)`），向量不落盘。
`/api/study/*` 路由与 `study_*` 工具协议在切换前后完全不变。

**SQLite 存储**：`src/store.mjs`（better-sqlite3，schema v3）承接错题本、
成绩流水与知识库元数据。验证期 JSON 双写：JSON 文件（schema v2）保持
读写事实源，grade/kb 写操作经 `src/dualwrite.mjs` 镜像进 `study.db`。
迁移与回滚：

```bash
node tools/migrate.mjs up      # JSON v2 → SQLite（幂等，先备份 JSON）
node tools/migrate.mjs back    # SQLite → JSON v2（幂等，删除 study.db）
node tools/migrate.mjs status  # 查询迁移状态
```

若目标环境 better-sqlite3 原生编译不可用，运行时自动退回 JSON-only 模式
（`store.mjs` 导入失败仅记录原因，业务路由不受影响）——这是 T-34 硬约束
规定的降级路径，原因写入验收记录。

17 步 e2e 是第 6 轮审计脚本 `audit-e2e.ps1`（16 个步骤）的 node 化长期形态，
并补上第 17 步：第 6 轮已保存 `audit-search.json`（`action=search`）但脚本
没有对应步骤——本仓库在宿主 `/api/study/kb` 路由补上 POST `search` 动作后，
该步骤在此达标（详见 `docs/acceptance/M0-gate-baseline.md`）。

## demo-server 演示桥

`tools/demo-server.mjs` 不是桩：它加载真实插件入口（`apply()`），模拟 DSH
宿主上下文（tools.register / systemPrompt.section / connection.fetch.register /
workspaceRegistry），把插件自注册的 `/api/study/*` 路由挂上真实 node:http 服务器。

```bash
npm run demo                                  # http://127.0.0.1:18880
DEMO_PORT=18881 DSH_WORKSPACE=/tmp/ws node tools/demo-server.mjs
```

### 并发能力限制（单进程宿主模拟）

demo-server 是**单进程单工作区**的宿主模拟，与 DSH 桌面宿主的多会话形态有
本质差别，使用时注意：

- **一个进程 = 一个 workspace**（`DSH_WORKSPACE` 或默认 `.demo-workspace/`）。
  用 `?workspaceId=` 切换其他工作区的能力由路由支持，但 demo 的注册表里只
  注册了一个。
- **并发写安全由领域层保证，不是由 demo-server 保证**：`wrong-answers.json`
  与索引写入走 tmp+rename 原子写，多请求并发判分不会损坏文件；但多个
  demo-server 进程指向**同一个** workspace 目录时，进程间没有锁，仍有
  last-writer-wins 丢更新的可能——不要这么用。
- 单核事件循环，无多 worker；压测或并行会话场景不属于 demo-server 的目标，
  多会话宿主是后续 M4（Study Server）的范畴。

## 18880 与 18802 的关系

| 端口 | 归属 | 用途 |
| --- | --- | --- |
| **18880** | 本仓库 demo-server（默认 `DEMO_PORT`） | 纯 JS 插件自家 API 的本地演示与 e2e 靶场，只服务 `/api/study/*` 与演示页 |
| **18802** |Open DeepTutor 桌面版（HKU Data Intelligence Lab，v1.7.4）前端 | 本项目的**生态参照物**：调研其功能清单（606 条 API、25 模块）用于校准本插件的演进方向，实现上与它零依赖 |

两个端口互不相通：18802 不可达不影响 18880 的任何功能；demo-server 刻意
避开 18802 以免冲突。18802 校准的实测记录见 `docs/acceptance/M0-gate-baseline.md`。

## 硬约束

- 零 Python 依赖；任何新依赖必须为纯 JS 或 WASM。
- 判分恒为本地规则引擎（`/api/study/grade` + `answer` 动作），绕开模型。
- 判分后错题必落 `.study/wrong-answers.json`（1 天 due 铁律）。
- `tools/demo-server.mjs` 只薄封装 `deeptutor-plugin/`（领域层 `src/*.mjs`），
  不复制领域逻辑。
