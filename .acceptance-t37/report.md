# T-37 发布 DeepTutor 到 dsh-market：PR #21103

> 任务 T-37（父任务 T-31）。2026-12-04。

## 交付物

向 [awesome-dsh-plugin/awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 提交 PR
[#21103](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/21103)，新增条目文件
`data/plugins/promoteAI__dsh-deeptutor.yml`。

## 前置条件核对（全部满足）

| 前置项 | 实测 | 结论 |
| --- | --- | --- |
| 源码已推送 | `promoteAI/dsh-deeptutor`，默认分支 master，最新提交 `9a8ba4a` | ✓ |
| 仓库满 1 天 | created_at 2026-11-25T10:50:34Z，任务时点 2026-12-04（满 9 天） | ✓ |
| topic `dsh-plugin` | GitHub topics API 返回 `["dsh-plugin"]` | ✓ |
| dsh.bundle 声明 | `package.json` → `dsh.bundle.patch: ./cordis.patch.yml`；cordis.patch.yml 位于仓库根，注册 id `deeptutor` + `study` 预设 | ✓ |
| YAML 条目 | `promoteAI__dsh-deeptutor.yml`，category `usage`，en+zh 双语描述单行且以句号结尾 | ✓ |
| 本地官方校验 | `check-submission.mjs` 单文件校验：`ok ... all checked entries pass`（exit 0） | ✓ |

## 描述与代码的逐条吻合

YAML 描述声明的每一条功能都在源码中定位到实现：

- **6 个模型侧工具**：`study_teach` / `study_quiz` / `study_kb` / `study_review` 在 `index.js` 的 216/331/398/500 行；
  `study_plan` / `study_mastery` 在 576/623 行。
- **7 条 HTTP 路由**：`/api/study/health`、`/api/study/grade`、`/api/study/kb`、`/api/study/wrong-answers`、
  `/api/study/plan`、`/api/study/mastery`、`/api/study/topic-map`。
- **2 个聊天围栏**：`deeptutor-dashboard`、`deeptutor-quiz`（`client.js` 各 4 处引用）。
- **3 个侧边栏页**：`错题本` / `知识库` / `温习`（`client.js` 的 sidebar.panellist 注册）。
- **JSON + SQLite 双写**：`src/store.mjs`、`src/dualwrite.mjs`。
- **可插拔检索器**：`src/retriever.mjs`、`src/kb.mjs` 的 `setRetriever`。
- **多会话 Study Server**：`tools/demo-server.mjs`（每会话独立工作区树 `sessions/<sid>/`）。
- **零 Python 依赖**：`dependencies` 仅有 `better-sqlite3`（纯 JS/WASM）。

## 状态

- [x] 本地校验全绿（`lh acceptance run validate` 亦确认证据目录结构合法）
- [x] 上游 CI `check` 通过（conclusion: success，job 145153155697）
- [ ] 维护者评审合并（held:author 反馈处理待命）

## 已知限制（本会话）

本会话的 `lh task` 与 `lh acceptance run create` 端点因 hetero operation token 被拒绝，无法写任务评论或创建
云端 acceptance round；已用本地 `.acceptance-t37/` 目录承载证据（`lh acceptance run validate` 离线确认合法），
待有可用 token 时再同步到 LobeHub。
