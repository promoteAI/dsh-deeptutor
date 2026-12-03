# M2 验收记录：Retriever 可插拔 + SQLite 存储演进

日期：2026-12-03
任务：T-34（M2 检索与存储演进：Retriever 可插拔 + SQLite）
硬约束核查：
- 零 Python 依赖：新增依赖仅 `better-sqlite3@^13.2.0`（纯原生 C++ Node 模块，非 python/pip）。
  `package.json` dependencies 逐项核查：`better-sqlite3` 一项，无任何 python 工具链。检索三实现全部纯 JS ✅
- 判分恒为本地规则引擎：grade 路由判分逻辑（`isCorrect = selected === correctIndex`）未改 ✅
- 判分后落错题本（1 天 due 铁律）：`addWrongAnswer` JSON 路径保持事实源，e2e-m2 step 7 继续断言 `dueAt > wrongAt` ✅
- 领域层双宿主复用：retriever / store / migrate / dualwrite 全部在 `deeptutor-plugin/src/` 实现；
  demo-server 桥接零改动（挂载的仍是插件自注册路由），调用方只走接口 ✅
- 不回归第 6 轮基线：见下表，17 步 e2e 与 smoke 全量重跑通过 ✅
- better-sqlite3 原生编译可用性：已在目标环境（Windows 11 / Node v24.19.0 / prebuilt binary）实测加载成功；
  同时实现了任务规定的降级路径——`store.mjs` 导入失败时记录 `SQLITE_UNAVAILABLE_REASON`，
  双写自动跳过、业务路由不受影响（`dualwrite.mjs` 返回 `{skipped:'sqlite-unavailable'}`）✅

## 一、交付内容

### 1. Retriever 可插拔接口（任务项 1）

- 新增 `deeptutor-plugin/src/retriever.mjs`：统一签名
  `retriever.search(kbDocs, kb, query, opts)` → `[{file, score, snippet, offset, kb}]`。
  - `BM25Retriever`（默认）：包装 `src/idx.mjs`（buildIndex/search/attachRawDocs），
    idx.mjs 算法零改动；
  - `VectorRetriever`：暴力余弦（纯 JS，Float64Array），500 文档量级一次线性扫描；
  - `HybridRetriever`：BM25 ∪ 向量 + RRF 融合（k=60），并列分数按 BM25 排序兜底，
    保证确定性。
- `createRetriever(name)` 工厂：`bm25 | vector | hybrid`，未知名称回落 bm25
  （坏配置不能打断检索）。`tokenizeQuery` 同步导出。
- 调用方改造：`src/kb.mjs` 新增 `setRetriever()` / `getRetriever()`，
  `searchDocs` 改走 activeRetriever（`await` 统一异步契约），
  **不再直接 import idx.mjs 的 search**。`study_teach`、`study_kb(search)`、
  `/api/study/kb?search=` 四处调用点全部经 `searchDocs`，无一处直连实现。
- 切换方式：`DEEPTUTOR_RETRIEVER=hybrid` 环境配置（kb.mjs 初始化读取）或
  运行时 `setRetriever()`。health 路由回显 `retriever` 字段便于运维确认。
- **路由与工具协议不变**：e2e-m2 第二段用 `DEEPTUTOR_RETRIEVER=hybrid`
  起真实 demo-server，health 报 `retriever:'hybrid'`，同一路由同一契约
  （file/score/snippet/offset/kb 全字段在位）通过——出口标准「切换实现不改
  /api/study/* 路由与工具协议」由真实 HTTP e2e 证明。

### 2. 向量实现与模型层嵌入（任务项 2）

- 嵌入生成走模型层 API：调用方向 vector/hybrid 注入 `opts.embed(text)`，
  retriever 自身不接触模型、不持久化向量（仅内存按 KB 文档集缓存）。
  模型层落点由宿主决定（demo 环境无嵌入模型，按 BM25 兜底运行——这正是
  「不落盘大模型 + 可选向量」约束的行为）。
- **降级语义**：embed 未注入或抛错（模型离线）→ hybrid 自动回 BM25
  结果，检索永不因向量通道失败而失败（有单测与 e2e 双重覆盖）。
- RRF 融合正确性有专测：仅向量命中的文档可通过融合浮出、双通道共同命中
  排名第一、无 embed/ embed 抛错两条兜底路径。

### 3. SQLite 迁移（任务项 3，better-sqlite3 已验证可用）

- 新增 `deeptutor-plugin/src/store.mjs`（schema v3）：
  `wrong_answers`（13 列 = schema v2 字段全集，options 以 JSON 串存）、
  `grade_history`（成绩流水，payload 全量 JSON）、`kb_registry` / `kb_docs`
  （知识库元数据；**文档正文仍在 raw/*.md**，SQLite 只存目录）、`meta`。
- 新增 `deeptutor-plugin/src/migrate.mjs`：
  - `migrateToSQLite`：先备份 JSON（`.study/backup-json-v2/<时间戳>/`，
    从不覆盖旧备份）→ 全量同步行 → 行数校验（不等即抛错）→ 写
    `migrated_at` + `json_dual_write=1`；
  - `rollbackToJSON`：从 SQLite 读回，原子重写 `wrong-answers.json`
    （保持 `{version:2, items}` 包络）与 `kb_registry.json`，再删 `study.db`
    （含 WAL/SHM 侧车）；
  - 双向幂等：重复 up 收敛为 `{migrated:false}`；无库时 back 为 no-op；
    migrate → rollback → migrate 循环有专测。
- 新增 `deeptutor-plugin/src/dualwrite.mjs`：验证期 JSON 双写。JSON 保持
  读写事实源；grade 路由每次判分后把错题项 + 成绩流水镜像进 SQLite，
  KB create/delete/add 同步注册表与文档目录。SQLite 写失败仅记入有界
  诊断环（`dualWriteStatus()`），绝不打断业务流。每次写操作开-关连接，
  保证回滚脚本在任意进程可删 db（Windows 句柄约束实测修正过）。
- 迁移 CLI `tools/migrate.mjs`：`up | back | status`，可在任何 workspace
  上执行；better-sqlite3 不可用时打印降级原因并以非零码退出。
- 依赖变更：`package.json` 仅新增 `better-sqlite3@^13.2.0`（评审逐项检查项：
  全部 dependencies 为纯 Node 原生模块，无 python/pip）。

### 4. 检索性能基线（任务项 4）

`node tests/perf/retrieval-baseline.mjs`：500 篇合成文档、10 查询 ×10 轮
（100 样本），BM25 走 **retriever 接口路径（每轮冷扫文档，即调用方真实
路径）**，预建索引与 hybrid 为参考。记录落 `docs/acceptance/m2-retrieval-baseline.json`
与 `M2-retrieval-baseline.md`：

| 实现 | p95 (ms) | 判据 |
| --- | --- | --- |
| BM25（retriever 接口，冷扫） | **7.915** | < 200ms ✅ |
| BM25（预建索引，legacy 直连路径） | 8.817 | 参考 |
| hybrid（RRF + stub embed） | 7.259 | 参考（不计入判据） |

（最终一次实测值；完整样本见 m2-retrieval-baseline.json。多次运行 p95 在
7–14ms 区间波动，均远低于判据。）

## 二、门禁与测试证据

`npm run gate` 全绿，基线更新如下：

| 套件 | 旧基线 | 新基线 | 本次实测 |
| --- | --- | --- | --- |
| tests/host | 118 pass | 147 pass | ✅ 147 pass |
| tests/integration/smoke | 1 pass | 1 pass | ✅ 1 pass |
| 17 步审计 e2e | 17 pass | 17 pass | ✅ 17 pass |
| M1 e2e | 11 pass | 11 pass | ✅ 11 pass |
| M2 e2e（新增） | — | 10 pass | ✅ 10 pass |

- 新增 host 单测 **+29 用例**（118 → 147）：
  - `tests/host/test-retriever.mjs`：17 例（三实现契约形状、BM25 排序与
    空结果不虚构证据、向量余弦排序、RRF 融合三条路径、工厂回落、
    切换签名统一）；
  - `tests/host/test-store-migrate.mjs`：12 例（schema v2 13 字段往返无损、
    upsert 幂等、sync 收敛、grade 历史往返、迁移→校验→回滚→再迁移循环）。
- 既有测试迁移：`searchDocs` 统一 async 契约后，test-kb / study-tools 中
  5 处调用补 `await`（行为断言不变）。
- 新增 `tests/integration/e2e-m2.mjs`（10 步，真实 HTTP 走 demo-server）：
  - A 组（检索可插拔）：BM25 默认检索契约字段全在位；第二段
    `DEEPTUTOR_RETRIEVER=hybrid` 独立进程验证同路由同协议（health 回显
    retriever=hybrid）；
  - B 组（SQLite）：判分落 JSON（1 天 due 铁律）→ 迁移行数校验 → 双写
    （判分后 JSON 与 SQLite 同增，grade_history 落行）→ SQLite 读回与
    JSON 逐字段 deepEqual → 回滚（study.db 删除、JSON 逐字段还原）→
    回滚后路由仍 JSON-only 正常服务。

## 三、出口标准对照

| 出口标准 | 状态 |
| --- | --- |
| 切换实现不改 /api/study/* 路由与工具协议 | ✅ e2e-m2 A 组：hybrid 进程同路由同契约；调用方只依赖接口 |
| 迁移脚本可回滚 | ✅ tools/migrate.mjs back + rollbackToJSON；回滚后 v2 字段全还原（e2e step 11） |
| JSON 双写验证期生效 | ✅ dualwrite.mjs 挂入 grade/kb 路由；e2e step 9 双库同增实证 |
| 检索 p95<200ms 基线记录在案 | ✅ 7.915ms @500 docs，docs/acceptance/m2-retrieval-baseline.{json,md} |
| gate 全绿 + 新增迁移/检索幂等测试 | ✅ 五套件全绿；迁移 up/back 幂等与 sync 收敛均有专测 |
| 错题本 schema v2 字段全集不删减 | ✅ 13 字段往返无损（单测 deepEqual + e2e step 10） |

## 四、遗留与说明

- 向量通道在 demo 环境无真实嵌入模型，按设计以 BM25 兜底运行；接入真实
  模型层时由调用方注入 `embed`，retriever 层无需改动（契约已定）。
- `kb_docs` 表只存目录元数据，正文仍在 `raw/*.md`——SQLite 化的目的是
  元数据与流水的规模扩展，文档正文检索仍走 BM25/向量管线，避免双存正文。
- 双写桥每次操作开-关 SQLite 连接：验证期写入频率低（判分/KB 编辑），
  换取回滚脚本在多进程宿主下的可靠删除（Windows 上句柄不释放会导致
  db 文件不可删，e2e 曾实测暴露并修正）。
- 性能基线为单进程本地文件系统结果；500 文档冷扫 p95 7.9ms 相对 200ms
  判据有 25 倍余量，文档量增长到数千级仍有空间。
