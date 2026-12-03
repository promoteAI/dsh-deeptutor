# M4 验收记录：M4 稳定化与部署（多会话 Study Server）

日期：2026-12-03
任务：T-36（M4 稳定化与部署：多会话 Study Server）
父任务：T-31（总控）

硬约束核查：
- 仍以 node:http 为基座：M4 零新增依赖。`tools/demo-server.mjs` 仍是
  node:createServer + WHATWG Request/Response 桥接，多会话/锁/探针/
  快照全是纯 JS ✅
- 零 Python 依赖：未新增任何依赖（package.json dependencies 不变）。
  会话注册、FIFO 锁、快照导出/恢复、路径守卫全部原生 node:fs/url ✅
- 判分恒本地规则引擎：grade 路由判分逻辑零改动，M4 只在外围加锁与隔离 ✅
- 判分后落错题本（1 天 due 铁律）：e2e-m4 step 5 逐条断言
  `dueAt > wrongAt`，step 10 断言五个会话 schema v2 字段集不变 ✅
- M3 新增数据（`.study/mastery.json`、`.study/kb/topic-map.json`）随
  workspace 隔离：M3 数据全部位于 `<session>/.study/` 之下，随会话目录
  天然隔离；e2e-m4 step 7 断言 mastery 每会话独立（mix-a 看不到
  mix-b 的主题）✅
- 不回归第 6 轮验收基线：gate 七套件全绿（见下表），既有用例一个未删，
  health 路由保留第 6 轮平铺字段（writeable/studyDir/retriever/ok），
  e2e-m4 step 1 显式断言平铺契约 ✅

## 一、交付内容

### 1. 会话与安全（任务项 1）

- **SessionRegistry**（`deeptutor-plugin/src/sessions.mjs`）：
  session tree `<root>/sessions/<sessionId>`；list/createSession/
  resolve/loadFromDisk（重启采纳既有目录，跳过敌意名）。
- **session id 校验**：`[A-Za-z0-9_-]+`、≤128、不 `.` 开头结尾
  （allowlist 式——黑名单模式无法枚举所有穿越变体，不可靠）。
- **路径穿越守卫**：`resolveWithin(root, child)` 用 path.relative 校验
  解析结果仍留在根内；`resolveWorkspaceDir(workspace, ...segments)` 在
  路由层守卫 join（只解析、永不建目录）。server 层对不安全 id 直接 400。
- **无回退隔离规则**：插件 `resolveRequestWorkspace` 显式未注册
  workspaceId → `null`（响应 503 workspace-unavailable），绝不回退到
  第一个 session。会话创建由 host 负责（demo-server 收到安全但未注册的
  id 时自动 createSession——这是宿主侧职责，插件契约不变）。
- 单测：`tests/host/test-sessions.mjs` 14 pass。

### 2. 写串行（任务项 1 后半：消除并发写竞争）

- **keyed async mutex**（`deeptutor-plugin/src/queue.mjs`
  `withWorkspaceLock`）：per-workspace FIFO 链，`await tail` 等待更早
  临界区，finally 释放并 GC 空桶。初版曾在 gate 上暴露自死锁
  （gate 只能由 release 解开而 release 却在 await 之后）——修复后
  `tests/host/test-queue.mjs` 7 pass，含「12 并发写零丢失更新」断言。
- 覆盖点：wrong-answers POST（mastered/practice/answer）、grade 写入段、
  kb POST 全部 action、topic-map mapping 替换。
- 实证：e2e-m4 step 5（单会话 12 并发 grade：12 个 item 全落盘、
  schema v2 完整、mastery history 精确 24 条 grade 记录）、step 6
  （双会话并行建库/入库/判分/plan 零污染）。

### 3. readiness 探针升级（任务项 2）

- `/api/study/health` 新增分组：
  - `liveness: {ok, uptimeSec}` — 进程活着。
  - `readiness: {ok, components:{liveness, storage, sqlite, index}}`：
    - storage：目录可写探测；
    - sqlite：`storeReadiness()` — Database 不可用/未迁移 →
      `{mode:'json-only', ready:true}`（降级是支持模式不是故障）；
      已迁移则 openStore + 校验 `schema_version`；
    - index：逐 KB `readIndex()`（新只读 API），`numDocs !== docCount`
      → 该 KB degraded（索引陈旧）。
  - 不 ready → HTTP 503（含原因），ready → 200。
  - 平铺字段（writeable/studyDir/ok/retriever）原样保留：第 6 轮契约
    客户端零改动。
- 独立端点：`/api/study/live`（只反映 liveness）与 `/api/study/ready`
  （components ensure sqlite.mode ∈ {sqlite, json-only}）。

### 4. 静态资源与性能（任务项 3）

- demo-server `sendResponse`：>256KiB 响应逐块流式转发（不再整体缓冲），
  阈值以下缓冲返回（低配机兼顾）。

### 5. 部署手册 + 定时快照（任务项 4）

- `docs/deploy-windows.md`：**Windows 常驻为主**（schtasks 零依赖路径 +
  pm2-windows 自动拉起路径）、Docker Compose 为示例。含 readiness 轮询
  约定、`schtasks` 定时快照、robocopy 跨机备份、restore 流程与
  「快照里没有的会话不会被删除」语义。
- `tools/snapshot.mjs`：export（每会话全量 `.study`，含
  wrong-answers/mastery/last-grade/kb 树/study.db+wal+shm）/ restore
  （manifest kind 校验、敌意名跳过、**恢复前自动留底**
  `pre-restore-<ts>`、Windows EPERM rename 降级为 copy+rm）/ list。
- **恢复演练实操**（出口标准）：`.drill-ws` 两会话树上 export → 人为
  写坏 alpha 错题本 + 删 beta 整树 → restore → 字节级复原 + manifest
  list 正常 + 损坏现场保留在 pre-restore 备份。全程记录：
  `docs/acceptance/assets/m4-restore-drill.txt`。
- 单测：`tests/host/test-snapshot.mjs` 5 pass（已入 gate host 套件，
  基线 203→208）。

## 二、门禁证据

| 套件 | 结果 |
| --- | --- |
| 宿主单测（含新 test-sessions 14 / test-queue 7 / test-snapshot 5） | 208 pass ✅ |
| 集成冒烟 | 1 pass ✅ |
| e2e-17（第 6 轮审计基线） | 17 pass ✅ |
| e2e-m1 / e2e-m2 / e2e-m3 | 11 / 10 / 13 pass ✅ |
| e2e-m4（新：多会话隔离/锁/readiness/并发） | 10 pass ✅ |

`node tools/gate.mjs` exit 0，七套件全绿。

## 三、出口标准对照

| 出口标准 | 达成证据 |
| --- | --- |
| ≥2 会话并发操作无人竞争、无串数据 | e2e-m4 step 3（两会话错题本互不可见，文件层断言）/ step 6（并行建库入库判分复习，注册表与错题本零污染）；单会话内 12 并发写零丢失更新（step 5） |
| readiness 探针区分存储可写与索引就绪 | health 分组 components.storage / components.index（含索引陈旧 degraded）、/ready 未就绪 → 503；step 1/2 断言 |
| 部署手册完成 | `docs/deploy-windows.md`（schtasks/pm2 主、docker 例、readiness 验证、定时快照） |
| 快照可恢复演练通过 | 演练实操记录 `docs/acceptance/assets/m4-restore-drill.txt`（export→破坏→restore→字节级复原→留底校验） |
| gate 全绿 | 上表；host 208（基线防静默退化已 bump） |

## 四、遗留

- 跨进程写锁不做：同一数据根多进程仍 last-writer-wins，部署手册已按
  「一个数据根一个进程」约束写明（进程内 FIFO 锁已达本任务范围）。
- Docker 路径为示例未实测（老电脑无 Docker 是常态；better-sqlite3 在
  alpine 会退 JSON-only，行为有界，手册注明）。
- PM2/schtasks 常驻本机未全天候跑（演练用前台启动 + 单测/e2e 覆盖进程
  行为）；正式部署时按手册走一遍即可。
