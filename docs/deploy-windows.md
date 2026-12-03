# M4 部署手册 — Windows 常驻服务（主）与 Docker（例）

M4 Study Server 是**单进程 node:http** 服务：老电脑（低配 Windows 笔记本）
为第一目标环境，故 Windows 原生方案为主、Docker 仅为对照示例。两条路径都
跑同一个入口 `tools/demo-server.mjs`（M4 起为多会话 Study Server，一个
目录树承载任意多个会话工作区）。

```text
<DSH_WORKSPACE>/
  sessions/<sessionId>/.study/   # 每会话数据（错题本/掌握度/知识库/索引）
  backups/snap-<ts>/             # 定时快照导出
  backups/pre-restore-<ts>/      # 恢复演练自动留底
```

---

## 方案一（主）：Windows 任务计划程序 + pm2/bun 常驻

不引入新依赖也可以常驻——用**任务计划程序（schtasks）**开机自启 + node
前台进程即可；需要崩溃自动拉起时推荐 pm2-windows（纯 JS，`npm i -g pm2
pm2-windows-startup`）。下面给出两条命令路径，按需选一。

### 1. 准备

```powershell
# 目录规划（示例）：D:\dsh\data 为会话数据根（务必放在有备份盘符的卷上）
mkdir D:\dsh\data
# 确认 node ≥ 20 且 better-sqlite3 可用（不可用时服务自动 JSON-only，见 README）
node --version
```

### 2A. 任务计划程序（零额外依赖）

```powershell
# 开机自启（SYSTEM 账户，不登录也运行）。/z 会话选择：允许计划任务常驻。
schtasks /Create /TN "dsh-study-server" /TR `
  "cmd /c cd /d E:\workspace\dsh-deeptutor && set DSH_WORKSPACE=D:\dsh\data&& set DEMO_PORT=18880&& node tools\demo-server.mjs >> D:\dsh\logs\server.log 2>&1" `
  /SC ONSTART /RU SYSTEM /RL HIGHEST /F
```

要点：

- 日志目录先建好：`mkdir D:\dsh\logs`。
- `set VAR=x&&` 之间**不能有空格**（`set VAR = x` 会把空格算进值）。
- 手动启停 / 改配置：`schtasks /End /TN dsh-study-server`、`/Delete`，
  改完 `/Create ... /F` 覆盖。
- 验证就绪：`curl http://127.0.0.1:18880/api/study/ready`（见第 3 节）。

任务计划程序方案**不自动重启崩溃的进程**；对老电脑学习场景通常够用
（进程崩溃极罕见），要自动拉起用方案 2B。

### 2B. pm2 常驻（崩溃自动拉起 + 开机自启）

```powershell
npm i -g pm2 pm2-windows-startup
pm2-startup install
cd E:\workspace\dsh-deeptutor
pm2 start tools/demo-server.mjs --name dsh-study `
  --env DSH_WORKSPACE=D:\dsh\data --env DEMO_PORT=18880
pm2 save          # 固化进程清单，重启后由 pm2-windows-startup 拉起
pm2 logs dsh-study   # 看日志
```

### 3. 就绪验证（readiness 探针）

M4 起 `/api/study/health` 区分 liveness 与 readiness，部署脚本/监控用它
判断"真的可以接流量了"：

```powershell
# liveness：进程活着（永远 200）
curl http://127.0.0.1:18880/api/study/live
# readiness：storage 可写 + sqlite/索引就绪（未就绪 → 503，含原因）
curl http://127.0.0.1:18880/api/study/ready
# 明细（组件级：storage / sqlite / index.kbs / indexed）
curl http://127.0.0.1:18880/api/study/health
```

任务计划/pm2 可以把 `/api/study/ready` 返回 503 视为启动未完成继续等待；
监控轮询建议 5–10s 间隔，连续 3 次 503 再告警。

### 4. 定时快照（错题本 + 知识库 + 掌握度）

内置快照工具按会话导出全部 `.study` 数据（含 SQLite 模式下的 study.db），
写入 `<DSH_WORKSPACE>/backups/snap-<时间戳>/` 并生成 manifest.json。
恢复支持演练（restore 校验 manifest，且把恢复前现场自动留底到
`backups/pre-restore-<时间戳>/`，永不覆盖删除）。

```powershell
# 每天凌晨 03:00 导出快照（schtasks）
schtasks /TN "dsh-study-snapshot" /TR `
  "node E:\workspace\dsh-deeptutor\tools\snapshot.mjs export D:\dsh\data" `
  /SC DAILY /ST 03:00 /RU SYSTEM /F
```

跨机备份：快照目录是纯文件，直接加进现有的 robocopy / 网盘同步任务
即可，例如 `robocopy D:\dsh\data\backups \\nas\dsh-backup /MIR /XO`。

恢复（先停服务或至少停写流量；工具会在恢复前自动留底）：

```powershell
node E:\workspace\dsh-deeptutor\tools\snapshot.mjs list   D:\dsh\data
node E:\workspace\dsh-deeptutor\tools\snapshot.mjs restore D:\dsh\data\backups\snap-2026-12-03T03-00-00 D:\dsh\data
# 重启服务（或等热加载）；验证 /api/study/health 与会话列表
curl http://127.0.0.1:18880/api/study/sessions
```

注意：`restore` 只替换快照里出现的 `<sessionId>` 会话目录；当前树里有、
快照里没有的会话不会被删除（那份现场整体留在 pre-restore 备份中）。

### 5. 大响应与静态缓存

demo-server 已内建：>256KiB 的响应逐块流式转发（不再整体缓冲），演示页
静态资源带 no-store 之外的一般缓存头场景由 fetch 层处理，无需额外配置。

---

## 方案二（例）：Docker Compose

仅作对照示例（老电脑无 Docker 才是常态；但便于放到已有 NAS/服务器）。
本仓库**未提供 Dockerfile**，按下面裸 node 镜像起步：

```yaml
# docker-compose.yml（示例）
services:
  study-server:
    image: node:20-alpine
    working_dir: /app
    command: node tools/demo-server.mjs
    environment:
      DEMO_PORT: "18880"
      DSH_WORKSPACE: /data
      DEEPTUTOR_PLUGIN_ROOT: /app/deeptutor-plugin
    ports:
      - "18880:18880"
    volumes:
      - ./data:/data          # 会话树 + backups 全在这一个目录
      - .:/app:ro             # 代码只读挂载（或打镜像时装进去）
    restart: unless-stopped
    # 老机器给自己留余量：必要时加 mem_limit 的自行调整。
```

```bash
docker compose up -d
curl http://127.0.0.1:18880/api/study/ready   # 就绪验证同上
# 定时快照用 host cron（数据卷在 host ./data）：
#   0 3 * * * node <repo>/tools/snapshot.mjs export <repo>/data
#   （或 docker compose exec study-server node tools/snapshot.mjs export /data）
```

注意：better-sqlite3 在 alpine 需 golang 工具链编译，首次启动会慢或退化
JSON-only（行为有界且可用，见 README 降级说明）。要求 SQLite 时改用
`node:20-bookworm-slim` 镜像。
