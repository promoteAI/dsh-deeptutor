# M1 验收记录：讲解引用 + 出题校验 + 复习增强

日期：2026-12-03
任务：T-33（M1 核心体验增强：讲解引用 + 出题校验 + 复习增强）
硬约束核查：
- 零 Python 依赖：本轮新增文件全部为纯 JS（`src/quiz-schema.mjs`、`tests/host/test-quiz-schema.mjs`、`tests/integration/e2e-m1.mjs`）✅
- 判分恒为本地规则引擎：校验模块只做结构校验，判分逻辑未动（`/api/study/grade` 的 isCorrect 计算仍是本地比较）✅
- 判分后落错题本（1 天 due 铁律）：grade 路由写错题本路径未动，e2e-17 step 9 继续断言 `dueAt = wrongAt + 1d` ✅
- 领域层双宿主复用：quiz 校验在 `deeptutor-plugin/src/quiz-schema.mjs` 实现；`index.js` 与 demo-server 桥接层只调用不改写 ✅
- 不回归第 6 轮基线：见下表 ✅

## 一、交付内容

### 1. 讲解带引用（study_teach）

- `study_teach` 走 `src/kb.mjs` 的 BM25 检索（`searchDocs` → `src/idx.mjs`），
  evidence 每项 tagged 为 `{kb, file, snippet, score}`，`content` 以
  `来源 N：kb/file（score=…）`列出 snippet，数据源与 dashboard「来源」栏一致
  （dashboard sources 即这些 file/kb 名）。
- 纯检索摘要在无模型可用时即讲解降级内容本身：`content` 不依赖模型，KB 命中
  时是「来源 + snippet」的结构化摘要；未命中或未指定 kb 时明确告之
  「未找到来源证据，请基于通用知识讲解」。
- **顺带修复 `src/idx.mjs` 一个真实检索缺陷**：IDF 计算把词条在某文档中的
  词频（tf）当作文档频率（df）使用，查询词在单文档出现 ≥2 次时 IDF 变负、
  BM25 总分为负（例：单文档 KB 搜 "Fourier" 得 score=-0.319）。修复为用
  `Object.keys(postings).length` 求 df，score 回正（0.411）。修复是领域层
  修正而非桥接层遮蔽，host 单测全量回归通过。
- system prompt 能力段同步更新：要求模型按 `[kb/file]` 标注每个论断并在
  dashboard sources 沿用同一批文件名。

### 2. 出题 schema 强校验（study_quiz / grade 链路）

- 新增 `deeptutor-plugin/src/quiz-schema.mjs`（领域层，双宿主可复用）：
  - `validateQuestion`：id/stem 非空、options 恰 4 项且每项非空、
    correctIndex 为整数且 ∈ [0,3]、explanation 非空；
  - `validateQuiz`：questions 数组非空；逐题校验；返回 `{ok, issues,
    repairableIssues, normalized}`（normalized 保留逐题 topic 供错题本
    topic 标注）。
- **不合格自动重试一次**：grade 路由最多验 2 次。重试只对「机械可修复且不改
  变语义」的问题生效（当前唯一一类：缺失 id 可合成 `q-<idx>`）；选项数错、
  correctIndex 越界、必填字段为空等语义类问题不经 normalize「暗修」，直接
  返回 `400 + {error:'quiz-schema-validation-failed', issues[], message}`
  结构化错误，不写错题本、不落 last-grade。
- system prompt 能力段同步警示；demo 页新增「畸形 quiz → 期待 400」演示按钮。

### 3. 复习体验

- 错题到期队列支持 topic 筛选：领域层 `dueToday(workspace, {topic})`
  （子串匹配），路由层 `GET /api/study/wrong-answers?due=1&topic=<kw>`，
  也可只给 `?topic=` 过滤全量列表。中英文 topic 均可命中。
- 错题解析文案统一：`study_review` 输出新增 `review` 字段，固定句式
  「正确答案：<X>；解析：<explanation>」，缺失字段显示「（缺失）」，
  模型转述时保持同一格式。

### 4. demo-server 桥接（保持薄封装）

- demo-server 直接挂载插件真实路由，新能力（quiz 400、`?due=1&topic=`）
  无需新桥接即可达；仅新增两个演示按钮（畸形 grade、到期+topic 筛选），
  并给 grade 演示题补了 topic 标注。桥接层继续零业务逻辑。

## 二、门禁与测试证据

`npm run gate`（`node tools/gate.mjs`）全绿，基线更新如下：

| 套件 | 旧基线 | 新基线 | 本次实测 |
| --- | --- | --- | --- |
| tests/host | 89 pass | 118 pass | ✅ 118 pass |
| tests/integration/smoke | 1 pass | 1 pass | ✅ 1 pass |
| 17 步审计 e2e | 17 pass | 17 pass | ✅ 17 pass |
| M1 e2e（新增） | — | 11 pass | ✅ 11 pass |

- 新增单测 **+29 用例**（89 → 118；任务预期 +15，超出）：
  - `tests/host/test-quiz-schema.mjs`：26 例（校验矩阵、边界 0/3、normalize
    修复语义、null 容错）；
  - `tests/host/test-wa.mjs`：+2 例（topic 筛选中英文命中/未命中、
    已掌握与未到期不被 topic 过滤复活）；
  - `tests/host/study-tools.test.mjs`：+1 例（quiz-schema 模块导出面）。
- 新增 `tests/integration/e2e-m1.mjs`（11 步，HTTP 层走真实 demo-server）：
  - A 组（讲解引用）：BM25 检索返回 kb 标签、正分、file/snippet 匹配；
  - B 组（出题校验）：合法通过→200；空 stem / 3 选项 / correctIndex 越界 /
    缺 explanation → 400 + 结构化 issues；重试路径（先 400 后修复提交→
    200）；拒绝了不写错题本（M1-B8）；
  - C 组（复习筛选）：`?topic=` 过滤中文 topic、`?due=1&topic=` 组合、
    未命中→计数 0。
- IDF 修复有真实回归覆盖：host 套件既有 BM25 权重断言（test-idx.mjs 的
  IDF/rare-common 用例）全量重跑通过，且 M1-A1 的正分断言单护该缺陷。

## 三、出口标准对照

| 出口标准 | 状态 |
| --- | --- |
| 讲解输出含引用来源可追溯 | ✅ evidence 带 kb/file/snippet/score，content 列「来源 N」块 |
| 所有 quiz 输出过 schema 校验 | ✅ grade 路由强制 validateQuiz，不合格 400 结构化报错 |
| 不合格自动重试一次 | ✅ 机械可修复类（缺 id）自动修复重验；语义类不暗修直接报错 |
| 到期队列 ?due=1 支持 topic 筛选 | ✅ 领域层+路由层+e2e 三层落地 |
| 错题解析文案格式统一 | ✅ study_review.review 固定句式 |
| gate 全绿且 e2e 因新校验扩展 | ✅ gate 四套件全绿；e2e-m1 新增 11 步含申诉/重试路径 |
| 新增独立单测 ≥15 例 | ✅ +29 例（118 vs 89） |

## 四、遗留与说明

- 自动重试的「重试」指结构校验层的单次机械修复重验（不含重新生成长文本）。
  由于判分恒本地、不依赖模型，模型侧重生成由 agent 按返回的 issues 列表
  自行修复后重新提交（e2e-m1 M1-B7 演示该路径）。
- `topic` 字段按任务口径（必填=stem/options/correctIndex/explanation）定为
  可选；提供时用于错题本标注与筛选。
- IDF 修复改变了既有索引命中的分数分布（相关度数值普遍回正），排序方向
  不变；17 步 e2e 与 smoke 未受影响。
