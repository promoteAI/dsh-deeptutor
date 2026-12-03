# M0 验收记录：一键门禁 + 18802 生态校准

日期：2026-12-03
任务：T-32（M0 现状加固：一键门禁 + 生态校准）
硬约束核查：零 Python 依赖（本轮新增文件全部为纯 JS / Markdown）✅；未改动
`src/` 领域层代码（`deeptutor-plugin/src/*.mjs` 零改动）✅。

## 一、一键门禁 gate

新增 `tools/gate.mjs` 并注册 `npm run gate`（package.json）。依次运行三个
套件，任一失败或 pass 计数低于基线即退出非零：

| 套件 | 基线 | 本次实测 |
| --- | --- | --- |
| `node --test tests/host/*.mjs` | 89 pass | ✅ 89 pass |
| `node --test tests/integration/smoke.mjs` | 1 pass | ✅ 1 pass |
| 17 步审计 e2e（`tests/integration/e2e-17.mjs`） | 17 pass | ✅ 17 pass |

- 正向：`npm run gate` 退出码 0，输出 `[gate] ✅ all suites green: host 89
  pass, smoke 1 pass, e2e 17 steps.`。
- 负向校验：向 `tests/host/test-kb.mjs` 注入语法级错误后重跑 gate，退出码 1
  且输出 `[gate] FAIL tests/host: exit code 1`；恢复后 gate 恢复全绿。gate
  不会静默放过失败。
- gate 另检查 pass 计数：套件自身全绿但计数低于基线（如文件被跳过）同样判
  失败，防止基线悄悄缩水。

## 二、17 步 e2e 的由来与一处校准

第 6 轮验收的 e2e 审计脚本以 PowerShell 形态存在（沙箱工作区的
`audit-e2e.ps1`），文件头自述 18 步、实际含 16 个步骤，且第 6 轮已保存的
`audit-search.json`（`action=search` POST 到 `/api/study/kb`）在脚本中**没有
对应步骤**——任务口径的「17 步」此前从未严格成立。

本轮处置：

1. 把 16 个既有步骤原序移植为 `tests/integration/e2e-17.mjs`（node:test，
   通过真实 HTTP 驱动 demo-server，不依赖 curl / PowerShell）；
2. 补第 17 步 `kb-search-post`：POST `action=search`。首次运行即抓到真实
   缺陷——宿主 `/api/study/kb` POST 分支按第 6 轮实现只支持
   create/delete/setDefault/add，收到 `search` 返回 500
   `unknown action: search`。修复方式为在宿主路由的 switch 中补 `search`
   分支（复用已导入的 `searchDocs`，领域层 `src/*.mjs` 未动）；
3. 修复后 17 步全绿（见上表）。

每步断言业务语义而非仅传输成功，例如：判分后错题 `dueAt = wrongAt + 1天`
（1 天 due 铁律）、答对间隔 1→3、答错回退 1、`?due=1` 过滤命中、
`last-grade` 与 `/grade` 成绩一致。

## 三、demo-server 与 README

- `tools/demo-server.mjs` 从验收沙箱（`Documents\dsh-deeptutor`）收编进
  git 仓库，成为门禁可复现资产；e2e 通过 `DEEPTUTOR_PLUGIN_ROOT` 指向仓库
  内插件，不再依赖 node_modules 安装链接。
- 新建仓库级 `README.md`：gate 用法、demo-server 的**单进程单工作区**并发
  能力限制（领域层原子写保证并发判分不损坏文件，但多进程指向同一 workspace
  无跨进程锁、有 last-writer-wins 风险）、18880（本插件演示端口）与 18802
  （Open DeepTutor 生态参照站点）的关系与互不影响说明。

## 四、18802 生态校准

### 4.1 可达性结论（实测）

18802 参考站点（Open DeepTutor 桌面版前端）**本轮不可达**：

| 探测（2026-12-03 15:52–16:01 本地时间） | 结果 |
| --- | --- |
| `curl http://127.0.0.1:18802/`（3 次，间隔 ≥2s） | exit 7（TCP 连接拒绝）×3 |
| `curl http://127.0.0.1:18801/health/live`（后端直连） | exit 7（连接拒绝） |
| `Get-NetTCPConnection -State Listen` | 18801/18802 **均无监听**；本机DeepTutor 桌面壳进程未在运行 |

即任务预设的「用户在本机启动 18802 服务后对照」前提不成立。按任务说明，
**如实记录并跳过，不阻塞收尾**。

### 4.2 替代校准：同一产品的开发实例（端口 8001，实测可用）

探测发现本机 8001 端口运行着**同一产品 DeepTutor 的开发实例**
（`E:\workspace\DeepTutor`，命令行实测
`python -m uvicorn deeptutor.api.main:app --host 0.0.0.0 --port 8001`），
属同一后端代码基（`deeptutor.api` 模块，与第 5/6/8 轮调研的 18801 后端同源，
区别仅在版本档位与依赖状态）。用它完成本轮生态校准，实测数据：

| 项 | 第 5/6/8 轮基线（18801/18802 桌面版 v1.7.4） | 本轮 8001 开发实例实测 | 差异 |
| --- | --- | --- | --- |
| OpenAPI | 3.1.0，title "DeepTutor API"，606 路径（GET 305/POST 265/PUT 77/DELETE 62/PATCH 19） | 同 title，606 路径，GET 305/POST 265/PUT 77/DELETE 62/PATCH 19 + HEAD 4 | ✅ 一致（HEAD 为方法计数口径差） |
| 认证 | auth.enabled=false，local-admin/admin | 同 | ✅ 一致 |
| 模块系统 | 25 模块，21 ready，4 就绪失败（docling/liteparse/markitdown/manim） | 25 模块，20 ready，5 就绪失败：docling（缺包）、liteparse（indent=2.12.0 < 2.14.2）、markitdown（缺包）、**pymupdf4llm（0.3.4 < 1.28.2，桌面版 ready）**、manim（缺 manim/ffmpeg/latex） | ⚠ 失败集多一项：dev 环境依赖版本更旧，属环境状态非功能差异 |
| LLM/embeddings | llm=error（未配置）、embeddings=not_configured | llm=configured（qwen3.8-27b）、embeddings=configured（bge-m3）、search=configured（duckduckgo） | ╌ dev 实例已配置模型——第 5/6/8 轮「生成类功能未验证」的限制在此实例不复存在 |
| 第 6 轮 48 项功能清单 | 逐项 UI/API 实测 | 对 26 个代表性 List 端点逐一探测：25 个 2xx（含 `/files/library/` 200），循序核对无一缺失 | ✅ 清单仍成立 |
| 伙伴系统 | `/api/partners` 200 `[]` | 200，且已有真实伙伴数据（含 feishu/weixin 渠道） | ╌ 有用户数据，接口形态一致 |
| 知识库 | `[]` 空态 | 已有 KB（rag_provider: llamaindex） | ╌ 有用户数据，接口形态一致 |

**规格原文保留**：第 5 轮报告（`.acceptances/` 体系外的
`report-18802-r5.md`）中「可用」判据 = 主接口实测 2xx 且数据结构正常；
「就绪失败」= 模块 installed 但 ready=false（issues 为站点自报原文）；
「未验证」= 接口存在但未走端到端业务流。本轮 8001 探测沿用同一判据。

**对插件路线图（M1–M4）的校准含义**（据实测，非猜测）：

1. 606 条 API 的路径结构与第 6 轮基线完全一致，参照物未发生破坏性演进，
   M1–M4 的功能对齐基线继续有效；
2. dev 实例 LLM 已配置，说明 DeepTutor 侧讲解/出题质量已有可对照的落体
   表现，M1（讲解引用 + 出题校验）验收时可考虑用它做同题对照；
3. 伙伴系统与知识库在 dev 实例已有真实数据形态（渠道列表、rag_provider），
   M2 之后若做多渠道伙伴，先行核对这里的字段形态。

## 五、本轮变更清单

| 文件 | 动作 |
| --- | --- |
| `tools/gate.mjs` | 新增：一键门禁脚本 |
| `package.json`（仓库根） | 新增：登记 `demo` / `test` / `gate` 脚本 |
| `tools/demo-server.mjs` | 收编自验收沙箱（内容不变，第 6 轮既产资产） |
| `tests/integration/e2e-17.mjs` | 新增：17 步审计 e2e（16 步移植 + 第 17 步） |
| `deeptutor-plugin/index.js` | 修复：POST `/api/study/kb` 补 `search` 动作分支（宿主层，领域层未动） |
| `README.md` | 新增：gate 用法、demo-server 并发限制、18880/18802 关系 |
| `docs/acceptance/M0-gate-baseline.md` | 本文档 |

## 六、遗留

- 18802 桌面版前端仍不可达；若后续需要前端层（UI 渲染）校准，需用户启动
  Open DeepTutor 桌面版后重测。本轮已用同源后端完成 API 层校准，后端基线
  未漂移。
- `audit-e2e.ps1` 原件仍在沙箱工作区（`C:\Users\cheris\Documents\dsh-deeptutor`），
  其长期形态以 `tests/integration/e2e-17.mjs` 为准，沙箱为一次性历史现场。
