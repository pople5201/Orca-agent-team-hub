<div align="center">
  <img src="docs/assets/hero-banner.png" alt="Team-Hub — Multi-Model AI Dev Team Orchestration Ledger" width="100%" />

  <h1>Team-Hub</h1>
  <p><strong>在 Orca 里带一支 AI 团队。你定方向，团队分工，结果回到原对话。</strong></p>
  <p>
    固定核心团队 · 专业岗位按需加入 · 重要决定由你拍板
  </p>

  <p>
    <a href="https://orca.dev/plugins/pople5201/orca-agent-team-hub"><img src="https://img.shields.io/badge/Orca-Listing%20status-4f46e5?style=flat-square" alt="Orca listing status" /></a>
    <a href="https://github.com/stablyai/orca"><img src="https://img.shields.io/badge/Built%20for-Orca%20%3E%3D1.4.276-6366f1?style=flat-square" alt="Built for Orca >=1.4.276" /></a>
    <a href="https://github.com/pople5201/Orca-agent-team-hub/releases"><img src="https://img.shields.io/github/v/release/pople5201/Orca-agent-team-hub?style=flat-square&color=4f46e5" alt="GitHub Release" /></a>
    <a href="https://github.com/pople5201/Orca-agent-team-hub/actions/workflows/ci.yml"><img src="https://github.com/pople5201/Orca-agent-team-hub/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-6366f1.svg?style=flat-square" alt="License: MIT" /></a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >=22.5" />
    <img src="https://img.shields.io/badge/Dependencies-Zero%20Native%20Deps-0ea5e9?style=flat-square" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/PRs%20%26%20Ideas-Welcome-f59e0b?style=flat-square" alt="PRs Welcome" />
  </p>

  <p>
    <strong>简体中文</strong> · <a href="README.en.md">English</a> · <a href="https://github.com/pople5201/Orca-agent-team-hub/releases">版本发布 (Releases)</a> · <a href="https://github.com/pople5201/Orca-agent-team-hub/discussions">架构讨论 (Discussions)</a>
  </p>
</div>

## 你只管说想法，团队负责把结果带回来

Team-Hub 把 Orca 里的多个 AI 对话组织成一支团队。你可以像带一家公司一样工作。**你定方向，总负责人跟你想清楚，总控负责把事办完。**

| 谁 | 一句话说清职责 |
| --- | --- |
| 你，团队的老板 | 说出想解决的问题，决定关键取舍，验收最后的成果。 |
| 总负责人 | 搞清楚你真正想要什么，指出容易漏掉的问题，带着建议来找你。 |
| 总控 | 把需求拆成有人负责、能单独验收的任务，检查结果并向发起人汇报。 |
| 专业岗位 | 设计师画原型，开发人员写代码，调研员查证据。需要谁，谁上场。 |
| 独立复盘 | 每完成五单，找出大家反复犯的错误，告诉总控下一轮怎么少返工。 |

**总负责人和总控为什么分开？** 你说“同行更便宜，我们也降价吧”。总负责人先问“他们卖的是同样的服务吗？首月优惠能代表长期价格吗？”总控安排人找原始报价、算续费成本、核对可比性。最后你拿到一张附来源的报价表和一份建议，是否改价由你决定。

### 平时留一支小队，需要时再请专业的人

新项目可以用「核心团队」模板，先开总负责人、总控和基础执行三个岗位。总控按任务点名专业岗。任务就绪（五类强审批须已获准，其余免面板）、依赖就绪且开启自动唤醒时，插件才为缺少的岗位建立独立工作区并尝试打开对话。下次再用同一个岗位，原先的对话和工作成果仍可复用。

| 你说的话 | 团队会怎样做 | 你会看到什么 |
| --- | --- | --- |
| “改一下这句提示语，其他地方别动。” | 在已有权限内处理这项可撤回的小改动 | 修改结果和验证依据 |
| “手机上看不清续费价，先给我看两版。” | 调入 UI 设计岗，检查窄屏和异常状态 | 两版原型及取舍，等你决定方向 |
| “比较同行价格，看看要不要降价。” | 调研、定价和核验分工，区分首购与续费 | 可追溯的报价和建议。正式调价另行拍板 |

**在哪个窗口交代的事，就回哪个窗口。** 在 A 发起任务，再切到 B 讨论另一件事，无需反复重新绑定。A 正忙时结果排队，A 关闭时才找同项目最近使用过的负责人。原提问窗口收到的人工拍板回复单独处理。

**每单都验收，每五单再看一次团队。** 一次漏写续费价，总控退回补齐。连续三批都有同类证据，系统提出一条检查建议。总控可以把它加入本项目的检查清单，也可以撤销。涉及权限、模型、架构或全局规则的建议留给你决定。

[团队使用指南](docs/team-model.md) · [团队工作规则](docs/team-decisions.md) · [提交反馈](https://github.com/pople5201/Orca-agent-team-hub/issues)

**[下载 v1.1.0 正式版](https://github.com/pople5201/Orca-agent-team-hub/releases/tag/v1.1.0)** · [在 Orca 中安装](#安装与环境要求) · [本地数据与权限](#本地数据与权限)

---

## 🖼️ 实机效果一览（Orca 三栏工作台 + 全屏 Web 看板）

### 1. Orca 侧边栏插件 · 三栏多模型协同实战界面

**左栏**自动按「总负责人 + 总控 ↳ 多职能子工作区」分组呈现独立 Git Worktree；**中栏**为当前角色调用 `team-hub` MCP 验收/合并工单的实时对话流；**右栏**为开箱即用的 **Team-Hub 编排面板**（实时 KPI、Epic 进度、自动唤醒开关、按发起人回报与网页负责人热切换）：

<div align="center">
  <img src="docs/assets/orca-workspace-demo.png" alt="Team-Hub in Orca 3-Pane Workspace Preview" width="100%" />
</div>

### 2. 全屏本地 Web 看板（Obsidian Glass 深色主题）

点击侧边栏的「打开全屏 Web 看板」即可查看。默认按需启动，仅在本机监听。

<div align="center">
  <img src="docs/assets/web-board-demo.png" alt="Team-Hub Web Dashboard Preview" width="100%" />
</div>

- **顶部角色矩阵**：实时显示每个职能角色绑定的 Agent CLI、具体模型 ID、在线/工作状态、当前工单与持久记忆卡；支持随时切换模型、增删自定义角色。
- **在原对话里换 Agent**：Orca 保留主会话 ID 时，切换 Agent、模型或思考强度后无需重新绑定。角色卡显示当前配置，悬停可看新建对话的预设。显示「待切换」时，请在原对话内完成或取消选择。切换期间或等待人工确认时，派单留在队列中。
- **Epic 进度中枢**：集成分支名、合并进度条、自动投递队列数，全部工单合入后自动开放终审。
- **五列工单看板**：`待认领/退回` → `执行中(带租约倒计时)` → `待验收(PM/跨审)` → `已通过/已合并` → `熔断待裁决(NEEDS_LEAD)`，附带「架构规范与历史否决（VETO）」及「审计时间线」。

---

## 一张图看懂团队分工

```mermaid
flowchart TD
  You["你 · 说目标，定取舍"] <-->|讨论方案，确认结果| Lead["总负责人 · 把需求说清楚"]
  Lead <-->|交代需求，按来源回报| PM["总控 · 分工和验收"]
  PM --> Core["基础执行 · 日常工作"]
  PM --> Product["按需加入 · 设计与开发"]
  PM --> Research["按需加入 · 调研与核验"]
  Core & Product & Research --> Check["总控逐单验收"]
  Check -->|结果回原对话| Lead
  Check -->|每五单| Retro["独立复盘 · 找反复出现的问题"]
  Retro -->|普通改进建议| PM
  Retro -->|全局规则、权限、模型或架构提案| You
```

Orca 管理窗口、模型和工作区。Team-Hub 负责记录需求、分工、证据和收件人。不同执行者使用独立的 Git 工作树，避免同时改写同一份文件。总控可以安排交叉审查，工单原作者不能给自己做独立验收。

### 工单从创建到结案

```mermaid
stateDiagram-v2
  [*] --> PENDING: PM task_create (含 depends_on 环路检测)
  PENDING --> IN_PROGRESS: 获准且依赖完成后认领
  IN_PROGRESS --> PENDING: 租约超时自动回收 / 强制解锁
  IN_PROGRESS --> IN_REVIEW: 提交代码或可核验成果
  IN_REVIEW --> IN_REVIEW: 独立执行者 cross_review (禁止自审)
  IN_REVIEW --> APPROVED: PM pm_gate approve (校验截图门禁)
  IN_REVIEW --> CHANGES_REQUESTED: PM pm_gate reject (未达 max_retries)
  CHANGES_REQUESTED --> IN_PROGRESS: 原/改派执行者重新认领修复
  IN_REVIEW --> NEEDS_LEAD: 拒绝次数 >= max_retries 自动熔断
  NEEDS_LEAD --> PENDING: Lead task_arbitrate (解封/改派/降级)
  NEEDS_LEAD --> CANCELLED: Lead/PM 废止工单
  APPROVED --> MERGED: 登记合并提交或成果核验结论
  MERGED --> [*]: 全部合入后 Epic 自动转为 READY_FOR_LEAD
```

---

## 安装与环境要求

### 环境要求与运行模式说明

- **宿主环境（推荐/主调试环境）**：[**Orca**](https://github.com/stablyai/orca) `>= 1.4.276`（macOS / Linux）
- **运行时**：**Node.js `>= 22.5.0`**（直接使用内置 `node:sqlite`，**零 `npm install`、零原生编译**）+ **Git**

| 能力模块 | Orca 插件模式（主推 · 完整体验） | 脱离 Orca 独立模式（精简 · 仅底层账本） |
| :--- | :---: | :---: |
| SQLite WAL 状态机账本 + 11 个 Stdio MCP 工具 | ✅ | ✅ |
| 本地全屏 Web 看板（`127.0.0.1:3888`） | ✅ 点击打开 | ✅ 设置访问令牌后运行 `npm run daemon` |
| Orca 侧边栏团队编排面板 + Worktree 自动层级分组 | ✅ | ❌ |
| 工单流转 ~2s 自动唤醒下游角色 + 总控与执行岗长期复用主会话 | ✅ | ❌（需手动在各终端切换触发） |
| 实时探测已安装 Agent / 模型 + 统一会话管理 | ✅ | ❌ |

### 在 Orca 安装 v1.1.0

1. 在 Orca 的 **设置 → 插件 → 添加插件 → 从 Git URL** 中粘贴下面的地址。

   ```text
   https://github.com/pople5201/Orca-agent-team-hub#v1.1.0
   ```

2. 核对发布者 `pople5201`、版本和权限后启用。打开左侧 **Team-Hub**，确认标题旁显示 `v1.1.0`。
3. 新项目可选「核心团队」。已有项目保留原岗位。全屏看板和外部技能从面板按需打开。

升级前备份团队账本并停用重复副本。新版本将账本升级到 schema 7。旧对话可能需要重新连接 MCP。Git URL 可独立安装，[Orca 商店收录状态](https://orca.dev/plugins/pople5201/orca-agent-team-hub)由官方更新。

### 从固定版本源码安装

```bash
git clone --branch v1.1.0 --depth 1 https://github.com/pople5201/Orca-agent-team-hub.git
cd Orca-agent-team-hub
./scripts/install.sh
```

脚本会运行完整测试，设置 CLI 和 MCP 入口，再请求 Orca 安装插件。外部技能默认不安装。

> 首次安装本地 `trusted-worker` 插件时，若 Orca 安全门禁输出确认指纹，按提示补执行 `./scripts/install.sh --approve <fingerprint>` 即可。

### 仅使用账本和 Web 看板

如果你暂时没有安装 Orca，也可以仅用底层的 SQLite WAL 账本、Stdio MCP（接入 Claude Code / Codex / Cursor）与手动启动的 Web 看板（**注意：不包含侧边栏插件、自动唤醒与会话编排能力**）：

```bash
git clone --branch v1.1.0 --depth 1 https://github.com/pople5201/Orca-agent-team-hub.git
cd Orca-agent-team-hub
./scripts/install.sh --skip-orca
```

1. 在你的 Agent 客户端 MCP 配置中加入一份全局 Stdio MCP：
   ```json
   {
     "mcpServers": {
       "team-hub": {
         "command": "node",
         "args": ["--no-warnings", "/Users/you/.team-hub/mcp-entry.mjs"]
       }
     }
   }
   ```
2. 初始化角色 Worktree（或直接使用模板脚本）：
   ```bash
   ./scripts/init-worktrees.sh /path/to/your-git-repo
   ```
3. 若需独立看板，先在当前终端设置私密的 `TEAM_HUB_TOKEN`，再运行 `npm run daemon`。建议用密码管理器生成 32 字节随机值。打开 `http://127.0.0.1:3888`，在页面内输入同一令牌。不要把令牌放进网址。

## 本地数据与权限

- **看板**默认关闭。点击侧边栏按钮后只监听本机回环地址。每次启动生成新凭据，最近一次打开链接在 60 秒内仅能使用一次。网页通过请求头鉴权，凭据只保留在页面内存中。刷新或重启后请重新从面板打开。独立 API 客户端使用 `Authorization: Bearer <token>`。跨来源请求不放行。网页端不能列出或删除本地会话，也不能重启 MCP 进程。
- **技能**由你在「外部技能」逐个选择。目标是 `~/.agents/skills`、`~/.claude/skills`、`~/.codex/skills`、`~/.gemini/antigravity-cli/skills` 或 `~/.gemini/config/skills` 下的 `team-hub/SKILL.md`。安装后该工具在其他项目也能读取。插件不会静默覆盖现有文件。卸载前可在同一位置移除未修改的原件，自定义文件和符号链接会保留。
- **MCP** 启动文件 `~/.team-hub/mcp-entry.mjs` 指向当前插件自带的 `src/mcp/server.js`。启用插件需要信任它以你的本机权限运行 Node 代码。
- **对话与清理**。为识别工作区、模型、打开状态及历史记录，Team-Hub 以只读方式访问 Orca 的 `agent-session-domain.db`。官方 Host API 提供这些字段后会优先迁移。会话管理还会匹配本机记录。你在 Orca 面板确认单条或批量清理后，对应的已关闭会话文件会被永久删除，可能涉及 `~/.gemini/antigravity-cli`（含关联产物）、`~/.claude/projects`、`~/.codex/sessions` 或自定义账号目录。清理前请核对范围并备份。

---

## 🧩 内置模板与 11 个 MCP 工具

在支持原对话切换的 Orca 版本中，`team_status` 的精简成员列表按主会话返回当前的 `agent`、`model` 和 `effort`。完整状态和 `decision_record(action="list_members")` 用 `session_runtime` 表示当前配置，`preferred_*` 保留新建对话的预设。尚未生效的选择单独显示为 `staged_target`。如果无法读取 Orca 本地会话记录，Team-Hub 回退到绑定时的记录或预设。总负责人可用多条对话分别发起任务。总控与执行岗若要更换主会话，请选「设为当前主会话」。

### 7 套开箱模板（角色 & 模型完全解耦，支持随时自定义增删）

| 模板 ID | 适用场景 | 预置职能角色 |
| :--- | :--- | :--- |
| `core_team` | 核心团队（3 岗起步，专业岗按需加入） | 总负责人、总控、基础执行 |
| `web_site`（默认） | 完整网站 / 全栈 SaaS（9 岗） | `lead`, `pm`, `ui_design`, `frontend`, `backend`, `seo_opt`, `docs_prep`, `ops_release`, `general_dev` |
| `lite_tool` | **轻量小工具 / 自动对账 / 脚本 / CLI / Bot（3 岗精简 · 总控兼负责人）** | `pm`（兼负责人）, `builder`, `qa_review` |
| `software_dev` | 客户端 / 中大型软件 / App（7 岗） | `lead`, `pm`, `core_be`, `client_fe`, `ui_design`, `qa_audit`, `ops_release` |
| `research_intel` | 深度调研 / 竞品情报（5 岗） | `lead`, `pm`, `collector`, `fact_check`, `analyst_writer` |
| `content_studio` | 内容矩阵 / 专栏创作（6 岗） | `lead`, `pm`, `topic_research`, `writer`, `visual_design`, `editor_publish` |
| `market_ops` | 市场调研、定价与增长（6 岗） | `lead`, `pm`, `market_research`, `pricing`, `fact_check`, `growth_ops` |

独立复盘岗 `retro` 在首批五单完成后按需建立并复用，不计入模板初始岗位数。

### 11 个 MCP 工具

| 工具名 | 权限层级 | 核心职责 |
| :--- | :--- | :--- |
| `team_status` | 全员 | 拉取精简全局态势、自动回收超时租约、查看待办队列与活跃决策 |
| `epic_manage` | `lead` | 立项 (`create`)、维护集成分支 (`set_integration_branch`)、终审收口 (`finalize_review`) |
| `decision_record` | `lead` / 全员读 | 记录架构约束 (`ARCH`)、历史否决红线 (`VETO`)、角色持久记忆与列表查询 |
| `task_create` | `pm` | 拆解原子工单，内置 `depends_on` DAG 环路检测、`file_scope` 与截图门禁 |
| `task_claim` | Workers | 认领工单、签发租约 `lease_token`，自动注入 `arch_spec`、`VETO` 与共享依赖清单 |
| `task_heartbeat` | Workers | 续约心跳并汇报阶段进展，防止长任务误判超时 |
| `task_submit` | Workers | 代码单提交分支与提交号，成果单提交 artifact_refs，均附摘要和验收证据 |
| `task_review` | Workers / `pm` | 独立执行者只读盲审 (`cross_review`，严禁自审) & PM 正式验收门禁 (`pm_gate`) |
| `task_merge` | `pm` | 代码单登记真实合并 SHA，成果单记录核验结论，自动解锁下游及终审 |
| `task_arbitrate` | `lead` / `pm` | 死锁裁决、强制解锁、改派角色、废止工单、人工升级 |
| `notify_role` | `lead` / `pm` / Workers | 按发起对话分组投递交接、结果和复盘报告 |

---

## 🌐 可选扩展：多对话总负责人（Orca 原生与网页 AI）

部分重度用户习惯用**浏览器网页版长上下文模型（如 Gemini Web / Claude Web）**担任 Tier-1 总负责人（Lead）把控架构和方向，同时让本地 Orca 里的 PM 和各路 CLI 模型写代码跑测试。

网页对话可与多个原生窗口并用。

- 在当前项目登记专属对话链接。回报按工单或需求的来源投递，备用设置用于失联或旧任务。切换窗口无需重绑。
- 仓库附带 [`extras/web-lead-proxy/`](extras/web-lead-proxy/README.md)，包含零依赖严格只读代码检查 MCP（`lead-readonly-mcp.mjs`，自动屏蔽 `.env*`、私钥与 `.local/`）及本地 SSE 代理启动脚本。

---

## 🧠 开放探讨：多 Agent 团队的未解难题（欢迎一起讨论！）

正如开头所说，这套系统目前还在高频演进中。以下 4 个问题我自己也仍在反复权衡，非常欢迎你在 [Discussions](../../discussions) 或 [架构讨论 Issue](../../issues/new?template=architecture_discussion.md) 里分享你的看法：

1. **三层架构（Lead → PM → Workers）vs 扁平 Swarm**：引入 PM 层带来极强的合并秩序和架构一致性，但也多了一跳交接延迟和 Token 成本。你的项目规模多大时觉得值得分层？
2. **「总控与执行岗长期复用主会话」vs「每张工单开全新短会话」**：Team-Hub 默认优先复用每岗主会话（靠 `pending_deliveries` 排队投递）以保留项目默契，但上下文增长到 120K+ 后模型注意力的衰减该如何优雅轮换？
3. **跨模型盲审（Cross-Review）的性价比**：目前让另一角色做只读 diff 审查 + 强制 UI 截图验收确实拦下了大量低级幻觉，还有哪些低成本、高信噪比的自动化门禁值得引入？
4. **本地多仓库共享依赖缓存 vs 完全独立环境**：我们在 Worktree 创建时做了依赖缓存软链复用加速，但在 Monorepo / Python venv / Go workspace 场景下还有哪些边界情况？

---

## 📁 项目结构

```text
team-hub/
├── orca-plugin.json          # Orca v2 插件清单（零硬编码本机路径，支持便携引导）
├── src/
│   ├── core/                 # 纯 Node + node:sqlite 状态机、鉴权、模板、工作区编排、监控
│   ├── mcp/server.js         # 零 stdout 污染的 Stdio MCP Server（11 工具）
│   ├── daemon/web-server.js  # 本地多项目全屏 Web 看板（默认 127.0.0.1:3888）
│   └── plugin/               # Orca trusted-worker 后台守护 & 侧边栏 HTML 面板
├── skills/team-hub/SKILL.md  # 多模型协作规约（默认关闭、按需激活）
├── scripts/
│   ├── install.sh            # 一键测试 + 便携 MCP 引导 + 注册 Orca 插件
│   ├── init-worktrees.sh     # 脱离 Orca 时手动初始化 Worktree 的 CLI 脚本
│   ├── team-hub-cli.sh       # 轻量 CLI 封装
│   └── sync-github.sh        # 带隐私/密钥漏出守卫的一键同步推送脚本
├── extras/web-lead-proxy/    # 可选扩展：浏览器 Lead 只读代码 MCP + 本地 SSE 代理
├── docs/                     # 24h 自动化巡检 Prompt 模板与视觉素材
└── tests/engine.test.js      # 完整端到端状态机、鉴权、并发与引导测试套件
```

---

## 🧪 开发、测试与持续同步

```bash
# 运行完整自动化测试套件（Node >= 22.5）
npm test

# 校验 Orca v2 插件清单
npm run validate:orca

# 带隐私路径/密钥扫描 + 测试校验的一键 GitHub 同步
npm run sync:github -- "feat: your commit message"
```

提交 PR 或架构改进前，建议先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 中的核心工程约束（如 `src/core/*` 与 `src/mcp/*` 严禁 `console.log`、统一 UTC ISO 时间戳、SQLite `BEGIN IMMEDIATE` 事务等）。

---

## 📄 开源协议

本项目基于 [MIT License](LICENSE) 开源。如果它帮你的多 Agent 协作少踩了一点坑，欢迎点个 ⭐ Star，更欢迎把你的改进想法写进 Issues / Discussions！
