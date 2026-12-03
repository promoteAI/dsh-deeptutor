# M3 验收记录：学习路径 + 主题掌握度 + 跨库协同路由

日期：2026-12-03
任务：T-35（M3 教学闭环深化：学习路径 + 掌握度模型）
硬约束核查：
- 零 Python 依赖：M3 未新增任何依赖（package.json dependencies 仍只有
  `better-sqlite3@^13`）。掌握度、路径规划、主题路由全部纯 JS ✅
- 掌握度与路径规划全部本地纯 JS、不依赖模型：`src/mastery.mjs` 的更新是
  `(mastery, correct) → mastery'` 的纯函数（单测逐值复算验证）；
  `src/planner.mjs` 只消费本地三个数据源（错题本 / mastery.json / KB
  注册表+BM25），计划阶段不访问任何模型。出题仍走模型（deeptutor-quiz
  围栏），与「判分本地化」同一原则外延 ✅
- 判分恒为本地规则引擎：grade 路由判分逻辑（`isCorrect = selected ===
  correctIndex`）零改动；M3 只在判分**之后**追加掌握度更新 ✅
- 判分后落错题本（1 天 due 铁律）：`addWrongAnswer` 路径未动，
  e2e-m3 step 3a 继续断言 `dueAt > wrongAt` 且 schema v2 字段集不变 ✅
- 不改动错题本 schema v2 既有字段：错题条目仍是 13 字段（e2e-m3 step 3b
  逐字段 deepEqual），新数据落独立文件 `.study/mastery.json`（version 1
  信封，themes/topics/history 三键，无 v2 字段混入）和
  `.study/kb/topic-map.json`（主题映射表）✅
- 领域层双宿主复用：mastery / planner / topicroute 全部在
  `deeptutor-plugin/src/` 实现；demo-server 桥接零领域逻辑（只在演示页
  加了 M3 按钮组的 HTML）✅
- 不回归第 6 轮基线：gate 六套件全绿（见下表），既有 186 用例一个未删 ✅

## 一、交付内容

### 1. 主题级掌握度模型（任务项 2）

- 新增 `deeptutor-plugin/src/mastery.mjs`：独立文件
  `<workspace>/.study/mastery.json`，`{version:1, topics:{<topic>:{mastery,
  updates, updatedAt}}, history:[{topic, at, before, after, correct,
  source}]}`。
- **公式（本地可复算，tests/host/test-mastery.mjs 逐值断言）**：
  起点 50，K=20，E=mastery/100；答对 `+= max(1, round(K*(1-E)))`，答错
  `-= max(1, round(K*E))`，截断 [0,100]。`max(1,…)` 最小步长是刻意设计：
  纯 round 存在不动点（如 mastery=2 时 round(20*0.02)=0，永远 stagnate），
  最小步长保证极端连败/连胜能真正触达 0/100。
- 更新策略与调用点（全部本地）：grade 路由每题一条（`source:'grade'`，
  整卷一次批量写 `recordOutcomes`，响应带 `masteryUpdated` 计数）；错题本
  redo `answer` 动作一条（`source:'redo'`）。mastered 手动按钮不触发更新
  （它计入错题本自身的二值状态，语义不同）。
- **本地复算闭环**：history 轨迹保留每一步 before/after，重放历史行即
  重现当前分数——test-mastery 有专测断言 "recorded history trail
  recomputes the current score exactly"。
- 读出口：`topicScores`（掌握度升序，weakest first）、`masteryTrend`（
  逐结果曲线点，支持 lastPerTopic）、`readMastery`。损坏的 mastery.json
  自动重置（防御式，与 wa/kb 的 readJsonSafe 语义一致）。

### 2. 学习路径自动规划（任务项 1，可解释）

- 新增 `deeptutor-plugin/src/planner.mjs`：`buildTodayPlan(workspace)`
  生成「讲解 → 出题 → 复习」步骤序列。
  - 主题池 = 错题本主题 ∪ mastery 已记录主题；讲解槽位取掌握度 <70 的
    最弱主题（升序，默认 2 个）；出题主题取有错题记录的主题（默认 2 个）；
    复习步骤按今日到期（dueToday）逐主题生成——间隔复习铁律获胜，主题
    分数高也照排。
  - **可解释性（出口标准）**：每步携带 `reason`（人读句子，含掌握度数值
    与错题 id 列表）与 `basis`：`{mastery(真实数值), wrongCount,
    dueCount, wrongItemIds(真实 id), sources(teach:真实检索命中
    {kb,file,score,snippet}), kb/routedBy(teach:路由决策)}`。没有任何编造
    位——空数据主题不会得到错题依据（单测断言 `wrongItemIds == []`）。
  - 空工作区：`steps:[]` + 明确 note，不虚构计划。
- 入口：新工具 `study_plan(teachCount?, quizCount?)`、新路由
  `GET/POST /api/study/plan`（URL 参数 `?teachCount=&quizCount=`，0–5）。

### 3. 多知识库协同路由（任务项 3）

- 新增 `deeptutor-plugin/src/topicroute.mjs`：先判主题再定向检索。
  1. **主题映射表**：`<workspace>/.study/kb/topic-map.json`
     （`{topic: kbName}`），`setTopicMapping/readTopicMapping` 管理；
     命中即用，但目标库必须存在于注册表——死条目穿透到规则层，不会
     黑洞化检索。
  2. **关键词重叠**：BM25 分词（复用 `retriever.mjs` 的 `tokenizeQuery`，
     检索与路由同一切词），库描述/名称 ×3、描述 ×2、文档标题命中 ×1；
     并列按字母序，确定性。
  3. **回退**：默认库（isDefault）或首个注册库，`routedBy:'fallback'`；
     无库时抛 `NO_KB` 结构化错误。
  - 返回 `{kb, routedBy: 'map'|'keyword'|'fallback', reason}`——路由
    决策自身可解释。
- 接入面：`study_kb` 新 action `routeTopic` 与 `search` 的 `route:true`；
  `study_teach` 新参数 `route:true`（概念未指定库时本地路由决定证据库，
  结果带 `routed` 字段）；kb 路由 `GET ?route=<主题>` 与 POST search
  无 kb 时自动路由；新路由 `GET/POST /api/study/topic-map`（读写映射表
  或 `action:'route'` 查询）。**讲解/检索引用只来自路由命中的库**——
  e2e step 8 断言映射到 m3-math 后所有命中 `kb === 'm3-math'`。

### 4. dashboard 围栏扩展（任务项 4，只增不删）

- `plan[]` 步骤新增可选 `reason`（引用 `study_plan` 依据原文，前端以
  「依据：…」样式渲染）。
- 新增可选 `masteryTrend: [{date, value, topic}]`——来自
  `study_mastery(topics, includeTrend)` / `GET /api/study/mastery?trend=1`
  的真实数据；前端 `MasteryTrend` 组件渲染内联 SVG 折线（最近 20 点，
  单点不画）。旧 payload 无新字段时渲染与改动前逐像素一致（渲染分支
  全部以字段存在为条件）。
- CAPABILITY_SECTION 规则 5 同步更新：声明新字段为 additive，并明确
  「MUST NOT drop or rename existing fields」。
- 新工具 `study_mastery(topics?, includeTrend?)` + 新路由
  `GET /api/study/mastery`（`?trend=1`、`?topics=a,b`）。
- locale：`study.trend`（掌握度曲线 / Mastery trend）zh/en 内联字典与
  `locale/*.json` 同步。

### 5. 修 bug 顺手加固（在交付内）

- 共享 `clampInt` 此前把 URL 参数缺失（null）当作 0——`clampInt(null)`
  会把默认值 2 静默改成 0，导致 `/api/study/plan?teachCount…` 缺参时
  计划恒空。修复为 null/undefined/'' 显式回退默认值
  （e2e-m3 step 5 从空计划到全绿的根因）。
- 新路由处理程序只读一次请求体（WHATWG Request 二次 readBody 返回
  {}，曾致 topic-map POST 500）。

## 二、门禁与测试证据

`npm run gate` 全绿，基线更新如下：

| 套件 | 旧基线 | 新基线 | 本次实测 |
| --- | --- | --- | --- |
| tests/host | 147 pass | 182 pass | ✅ 182 pass |
| tests/integration/smoke | 1 pass | 1 pass | ✅ 1 pass（.study 布局断言加入 mastery.json） |
| 17 步审计 e2e | 17 pass | 17 pass | ✅ 17 pass |
| M1 e2e | 11 pass | 11 pass | ✅ 11 pass |
| M2 e2e | 10 pass | 10 pass | ✅ 10 pass |
| M3 e2e（新增） | — | 13 pass | ✅ 13 pass |

- 新增 host 单测 **+35 用例**（147 → 182）：
  - `tests/host/test-mastery.mjs`（16 例）：新文件信封、虚拟 START 主题
    不落记录、ELO-lite 逐值（60/48/58）、before/after 轨迹、source 标签、
    边界触达（0/100）、**历史重放复算当前分数**、批量有序、升序读出、
    趋势点与 lastPerTopic、独立文件无 v2 形状、损坏重置。
  - `tests/host/test-planner.mjs`（11 例）：空工作区不虚构、讲解→出题→
    复习次序、每步可解释依据（真实 id 与数值）、mastery-only 主题、
    讲解引用来自路由库、复习仅含到期 id、映射表优先、最弱优先配给、
    priority/date 信封。
  - `tests/host/test-topicroute.mjs`（8 例）：映射表读写、显式映射赢过
    关键词、死条目穿透、关键词命中库名/文档标题、无信号回退默认库、
    无库 NO_KB、路由结果必为注册库名、损坏映射表防御。
- 新增 `tests/integration/e2e-m3.mjs`（13 步，真实 HTTP 走 demo-server）：
  grade→wrong-answers（1 天铁律 + v2 字段不变）→ mastery.json 独立落盘
  （逐字段不变断言）→ mastery 路由真实分数/trend → plan 路由可解释步骤
  （真实 id/数值/检索来源/路由库）→ practice + redo（source:'redo'）→
  跨库关键词路由 → 主题映射表覆盖 → teachCount/quizCount 生效 →
  围栏数据契约 additive → 未匹配路由 404。
- smoke 的 `.study` 布局断言加入 `mastery.json`（判分行为变更的预期
  增量，其余布局不变）。

## 三、出口标准对照

| 出口标准 | 状态 |
| --- | --- |
| 今日计划每步可解释（引用真实错题/薄弱主题数据） | ✅ planner basis 契约 + e2e step 5（真实 id m3-q*/掌握度数值/检索 kb+file） |
| 掌握度更新有本地可复算公式说明与单测 | ✅ README 公式块 + test-mastery 逐值/轨迹重放专测 |
| 围栏字段向后兼容 | ✅ 只增不删（plan.reason、masteryTrend）；smoke 既有断言改的只有文件布局计数；e2e step 10 断言旧键保留 |
| gate 全绿 | ✅ 六套件 182/1/17/11/10/13 |

## 四、遗留与说明

- 掌握度 `mastered` 手动按钮目前不写 mastery 历史（二值状态与分数模型
  语义不同）；若后续想让「已掌握」也推进分数，加 `source:'manual'`
  一条即可，模型已预留 source 字段。
- 主题映射表是入口级白名单（检索路由 + 计划讲解都走它）；当日规模
  （个位数到百位数条目）整表读写足够，SQLite/columnStore 迁移（M4）时
  可与 kb_registry 一起搬。
- `dueToday` 的到期判断沿用 `dueAt <= now` 字符串比较（ISO 序既字典序
  又时序），与 wa.mjs 既有语义一致，无时区换算需求。
