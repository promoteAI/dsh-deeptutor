# M3 交付验收报告：学习路径 + 掌握度模型

任务：T-35（M3 教学闭环深化）· 交付提交：`1c7072d`（dsh-deeptutor master）
验证环境：交付分支源码直接驱动——`tools/demo-server.mjs` 加载真实插件入口
`deeptutor-plugin/index.js` 的 `apply()`（模拟 DSH 宿主上下文：tools.register /
systemPrompt.section / connection.fetch.register / workspaceRegistry），把插件
自注册的 `/api/study/*` 路由挂上真实 node:http 服务器；全部断言走真实 HTTP。
这是 T-35 交付的真实产品表面（demo-server 桥接只薄封装领域层 `src/*.mjs`，
不复制逻辑——M0 起的既定双宿主复用约束）。

## 执行过程（每个 case 一个真实会话）

会话固定装置：新临时 workspace；`POST /api/study/kb` 建 math-kb / signal-kb 两个库，
各写入一篇真实文档（勾股定理 / 傅里叶变换）；`POST /api/study/grade` 判分一份
混合测验（acc-q1 对、acc-q2 错、acc-q3 错 → score 1/3，wrongCount 2，
masteryUpdated 3）；`POST /api/study/wrong-answers {action:'practice', id:'acc-q2'}`
把一道错题拉入今日到期池。

### C1 计划可解释 ✅

`GET /api/study/plan` 返回 5 步：

| 步骤 | 主题 | reason 摘录 | 依据（basis） |
| --- | --- | --- | --- |
| teach | 傅里叶变换 | 掌握度 40/100，1 道错题 (acc-q3)；讲解引用来自 signal-kb（关键词命中） | ids=[acc-q3]，kb=signal-kb，src=signal-kb/傅里叶变换.md |
| teach | 勾股定理 | 掌握度 48/100，1 道错题 (acc-q2)，1 道今日到期；引用 math-kb | ids=[acc-q2]，kb=math-kb，src=math-kb/勾股定理.md |
| quiz | 傅里叶变换 | 围绕出题：掌握度 40/100，1 道历史错题 (acc-q3) | ids=[acc-q3] |
| quiz | 勾股定理 | 围绕出题：掌握度 48/100，1 道历史错题 (acc-q2) | ids=[acc-q2] |
| review | 勾股定理 | 间隔复习到期：1 道题今日到期 (acc-q2)，答错重置 1 天间隔 | ids=[acc-q2] |

每一步的 id、数值、库/文件名都是同一会话内刚才真实发生的操作产物；
teach 步的「讲解引用来自 X（关键词命中）」把跨库路由决策本身一并解释。
`assets/c1-plan.json` 是完整 API 返回体（含全部 basis 字段）。

### C2 掌握度本地可复算 ✅

`GET /api/study/mastery?trend=1`：傅里叶变换=40（50 −10 一次错），勾股定理=48
（50 →60 答对 →48 答错）；trend 三点按历史顺序（勾股:60 → 勾股:48 → 傅里叶:40）。
与公式手工复算一致：E=0.5 时答对 +round(20×0.5)=10；60→ E=0.6 答错 −round(12)=12
（60−12=48）；50−10=40。

`assets/c2-mastery-file.json` 是 `.study/mastery.json` 原文：`{version:1, topics,
history}` 独立信封，history 每行 `{topic, at, before, after, correct, source}`——
重放轨迹即得当前分数（test-mastery 有专测断言这一点）。单测 16 例覆盖：逐值
（60/48/58）、min-step 防不动点（连败触达 0、连胜触达 100）、batch 有序、
redo source 标签、损坏文件重置。

### C3 围栏向后兼容 ✅

判分后的 `wrong-answers.json`（`assets/c3-wrong-answers.json`）保持 version 2
与 13 字段条目——逐字段与 schema v2 定义一致，M3 零增删。新数据全部落独立文件
（mastery.json / topic-map.json）。客户端 `Dashboard` 组件对新字段（plan.reason、
masteryTrend）的渲染分支全部以字段存在为条件：旧 payload 渲染路径与改动前相同。
e2e-m3 step 10 断言 scores 行旧键保留、step 3b 逐字段 deepEqual。

### C4 gate 全绿 ✅

`npm run gate` 退出码 0（`assets/c4-gate.txt`）：

```
[gate] ok tests/host: 182 pass            ← M2 时 147 + M3 新增 35
[gate] ok tests/integration/smoke: 1 pass
[gate] ok tests/integration/e2e-17 (audit 17-step): 17 pass
[gate] ok tests/integration/e2e-m1: 11 pass
[gate] ok tests/integration/e2e-m2: 10 pass
[gate] ok tests/integration/e2e-m3: 13 pass   ← 新增
[gate] ✅ all suites green
```

既有五个套件计数与 M2 基线完全一致 → 第 6 轮验收基线无回归。e2e-m3 的
13 步覆盖：判分落本（1 天 due 铁律 + v2 字段不变）→ mastery 独立落盘 →
真实分数/曲线 → 计划可解释步骤 → practice+redo（source:'redo'）→ 跨库
关键词路由 → 主题映射表覆盖 → 计数参数 → 围栏契约 additive → 404。

## 局限说明

- 验证表面为 demo-server（DSH 桌面宿主的本地模拟，M0 起的既定验收靶场）；
  围栏 UI（dashboard 的 SVG 曲线与计划 reason 行）在 DSH 客户端渲染，
  本次以渲染分支的条件性 + 数据契约断言覆盖，未在 DSH 桌面端截图。
- `lh task comment` CLI 在本会话被端点拒绝（hetero-operation token 限制），
  完成评论改以本报告承载。
