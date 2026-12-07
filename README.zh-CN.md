# AI Memory Hub

**Language**: [中文](#中文说明) | [English](#english)

---

## 中文说明

### 🌟 项目简介

`ai-memory-hub` 是一个给多个 AI 工具共用的本地协作层。它让 Claude、Codex、Gemini、Antigravity、QClaw、OpenClaw、OpenCode、MiMo Code、Marvis 等工具使用同一个本地目录共享记忆、消息和任务，同时每个工具继续使用自己的模型 Token、服务商和计费账户。

**核心特点**：
- ✅ **不代理 LLM 请求** - 各工具直连自己的 API
- ✅ **不统一配置** - 每个工具保持独立配置
- ✅ **不读取 Token** - 完全不接触各工具的认证信息
- ✅ **纯本地协作** - 所有数据存储在本地

### ⚖️ 为什么值得信？（竞品对比、适用边界与可复跑评测）

#### 1. 跟谁对比：赢在哪，以及什么情况**不要**用 AMH

| 对标方案 | 核心路线 | AMH 赢在哪 | 对方赢在哪（坦诚取舍） |
| --- | --- | --- | --- |
| **单工具原生记忆**<br>*(Claude Code / Cursor / Codex 自带记忆)* | 单工具本地规则与会话记忆 | 跨 **5+ 异构 CLI 工具**共享记忆、Radio 线程消息、任务队列与工作流交接 | **只用一个 AI 编码工具、单仓库开发时别装 AMH**，工具自带记忆更省事 |
| **Mem0**<br>*(Apache-2.0 开源可自托管 / 云端；SDK + MCP)* | LLM 事实抽取 + 向量检索 | **$0 LLM/Embedding 费用**、无需向量库或 Ollama 运维、纯文本 JSONL 可审可恢复，且内置 **Radio / 共享任务 / 工作流 / 审批门禁** | 自动用 LLM 抽取事实与**零词面重叠的向量语义召回**更强；更适合嵌入面向终端用户的 AI 应用 |
| **Supermemory** | 托管云端记忆 + 连接器 + REST/SDK/MCP | **100% 本地优先**（`~/.ai-memory`）、无需账号/API Key、不触碰 LLM 流量，且支持多 Agent 任务与消息协同 | 多端云同步、Drive/Notion/网页书签生态连接与托管语义 RAG |
| **Basic Memory** | 本地 Markdown + SQLite + MCP/CLI | 内置**多 Agent 协作总线**（Radio、共享任务队列、工作流、审批门禁、CLI 派发）+ 对话自动采集 + `sqlite verify`/`resync` 对账 | 面向 Obsidian 人工写作的双向链接 Markdown 知识图谱体验更好 |
| **`claude-mem` / OpenViking** | 单工具深度会话压缩 / 分层向量 Context DB | 纯 CLI（**不依赖 MCP**）、$0 后台压缩/向量费，专注跨工具**写入与协同平面** | `claude-mem` 擅长单工具深度会话摘要；OpenViking 擅长大文档库 `L0→L1→L2` 向量 RAG（读平面可搭配 **Organon**） |

#### 2. 四条可代码自证的安全与零锁定底线

1. **只读巡检 0 字节写入**：`amh status`、`amh sqlite verify`、`amh compact`（默认 dry-run）保证不改任何源 JSONL / Markdown 文件（SHA-256 校验通过）。
2. **SQLite ↔ JSONL 对账与确定性恢复**：索引发生漂移时 `amh sqlite verify` 返回退出码 **`2`**；运行 `amh sqlite resync` 可从可读 JSONL 确定性重建，验证恢复退出码 **`0`（consistent）**。
3. **敏感密钥拦截**：`amh sync` 自动拦截疑似密钥写入 `memories/ledger.jsonl` 与 `MEMORY.md`，并在自动采集里直接丢弃含密钥对话、不进归档。
4. **纯 UTF-8 JSONL，零锁定**：即使卸载 AMH，`memories/ledger.jsonl` 与 `radio/messages.jsonl` 依然可直接用 `jq`/`rg` 读取和迁移。

#### 3. 本机一键复跑对照组评测（零联网、零 API Key）

```bash
node benchmarks/compare_baselines.mjs
```

在隔离临时目录模拟 **3 个 Agent（`codex` → `claude` → `gemini`）**、**80 条记忆记录**（8 条中英决策/纠错 + 72 条迭代记录）、1 条阻塞任务交接与 1 条跨 Agent Radio 消息：

| 策略 | 启动上下文 | 跨工具中英召回 | 3-Agent 任务 + Radio 交接 | 零词面重叠改写召回 | 额外 API / 向量成本 |
| --- | ---: | :---: | :---: | :---: | ---: |
| **A. 单工具原生记忆** *（各 IDE 孤岛）* | 单工具各自独立 | 0/8 (0%) | 0/3 (0%) | N/A | $0 |
| **B. 平铺共享 `MEMORY.md`** *（无 FTS5 / 无总线）* | ~1,411 tok | 全文件硬吞 O(N) | 0/3 (0%) | 全量硬读 | $0 |
| **C. 纯记忆层** *（Mem0 / Supermemory / Basic Memory）* | 按需检索 | 支持 | 0/3（无任务/消息总线） | **强** *（向量模型）* | API / Ollama* |
| **D. AI Memory Hub (`amh`)** | **~100 tok** (-92.9%) | **8/8 (100%)** | **3/3 (100%)** | **0/3** *（FTS5 诚实边界）* | **$0** |

- **CLI 检索中位耗时**（含完整 Node 进程冷启动 + SQLite FTS5 BM25）：**`132 ms`**。
- **自动化信任校验（同步纳入 `tests/benchmark-harness.test.mjs`）**：只读命令 0 字节变更 = **PASS** · 漂移检测退出码 `2` = **PASS** · `sqlite resync` 恢复退出码 `0` = **PASS** · 敏感密钥拦截 = **PASS** · 纯 UTF-8 JSONL 零锁定 = **PASS**。
- **明确公开的边界**：在**零词面重叠的纯语义改写**题上（如记录写 `Stripe webhook_event_id deduplicate`，查询问 *"stop customers from getting billed twice during flaky internet drops"*），纯 SQLite FTS5 为 **0/3**。如果模糊语义改写召回是首要诉求，请搭配或选用带向量检索的 Mem0 / OpenViking。

### 当前自动执行 Runner

- `codex`、`claude`、`opencode`、`mimocode` 等使用各自 CLI runner。
- `codebuddy` 使用 CodeBuddy Code CLI 的 `-p` 非交互模式，prompt 走 stdin，输出为纯文本；命令名支持 `codebuddy` / `codebuddy-code`。不固定模型，默认走用户自己的 `~/.codebuddy/settings.json`，可用 `dispatch --model` 覆盖。凭证绑定在 `$HOME/.codebuddy/local_storage`，dispatch 时必须保留真实 `HOME`，否则会退化成未登录并提示 `/login`。
- `antigravity` 使用官方 `agy` CLI 的 `--print` 非交互模式，不调用桌面 APP。
- Windows 默认查找 `C:\Users\<user>\AppData\Local\agy\bin\agy.exe`，也支持 PATH 中的 `agy.cmd` / `agy`。
- `antigravity-gemini` 仅表示共享记忆适配器，不是另一个执行 agent。

### 🚀 核心功能

#### 1. 共享记忆系统
- **持久化记忆** - 跨工具共享的长期记忆，自动维护核心/工作/归档分层
- **快速搜索** - 基于关键词、标签、线程、任务、工作流的记忆检索
- **上下文打包** - 为任务生成专用上下文包（含相关记忆、最近消息、任务/工作流状态）
- **记忆快照** - 可按项目/标签过滤的快照视图，不重写 MEMORY.md
- **Pull 重建** - 从 ledger 重建 MEMORY.md 和 INDEX.md

#### 2. 多工具协作
- **消息总线 (Radio)** - 工具间实时消息传递，支持 replyTo 双向追踪
- **任务管理** - 共享任务队列（open/claimed/in_progress/blocked/done/cancelled），支持认领、进展记录、完成、物理删除
- **工作流节点系统** - 节点级执行历史、自动创建节点、状态自动更新、工作流状态从节点派生
- **工作流系统** - 多角色协作（planner/executor/reviewer/observer），支持 result/review/signal 交互
- **Shared Skill Layer** - 为 Codex/Claude/Gemini/QClaw/OpenClaw/OpenCode/MiMo Code/Marvis 等工具安装统一协作流程
- **Extension Synchronization** - 统一管理 MCP registry，并将 MCP 配置同步到 Claude/Codex/Gemini/OpenCode；项目 Skill 通过 project manifest 投影到目标工具
- **Capability Registry** - 汇总工具能力、接入方式、自动执行状态和安全权限边界
- **Session 切换** - 跨工具上下文传递
- **Connect** - 跨工具连接管理，发送 request/review/handoff 消息

#### 2.5. 角色与团队系统
- **角色定义** - 6 个岗位角色（产品经理/程序员/UI设计师/测试QA/运营/数据），每个角色带权限标签
- **Agent 注册表** - 7 个 agent（codex/claude/gemini/antigravity/opencode/mimocode/workbuddy）注册身份，支持 persona（提示词）和 bio（简介）
- **团队** - 通过 `member-of` 关系将 agent 归入团队，支持动态加入/移出
- **关系图** - `relations/events.jsonl` 记录 belongs-to（memory→project 归属）、member-of（agent→team 归属）、related-to 等关系
- **Dashboard CRUD** - 角色和团队可在 dashboard `/roles` 页面直接新建/编辑/删除，agent 提示词可在线编辑

#### 2.6. SQLite 存储层（单写者真相源）
记忆事件流（inbox/events.jsonl 域）已翻转为**单写者架构**：
- **记忆事件 = SQLite 真相源** - 所有记忆写入经 `appendJsonl` 单一收口点落 SQLite（`memory_events` 表 + FTS5 `trigram` 中文全文索引）。JSONL 流（inbox 暂存队列 + ledger 精炼记忆）作为可读导出/兼容层保留，`sync` 流程照常工作。
- **单写者效应** - 多个 agent 不再各自直接 append JSONL，写路径唯一化消除了文件锁竞争与多层 JSON 解码补丁的需求。
- **镜像写（task/project/workflow）** - 变更同步写 SQLite，`AMH_SQLITE_DUALWRITE=0` 可关闭（默认开）。
- **默认开启 + 自动迁移** - 无需环境变量即启用；首次打开自动把现有 JSONL 导入。
- **对账** - `ai-memory-hub sqlite verify` 同时校验 task/project/workflow 镜像与 memory 事件流（SQLite 总量 vs inbox+ledger JSONL 总量），漂移退出码 2；`sqlite resync` 从 JSONL 全量重建（含 memory_events），`sqlite migrate` 增量导入记忆事件。
- **失败语义** - SQLite 写入失败只记 stderr，绝不打断 JSONL 主路径。
- **CLI** - `ai-memory-hub sqlite status|verify|migrate|resync`
- **读取层加固** - `relations.js` 对多层 JSON 编码自动解码，防止静默丢数据（单写者生效后此类补丁将逐步退役）。

#### 3. 权限策略与审批门禁
- **Permission Policy Layer** - 三阶段实现：数据层+解析器+CLI → Dashboard 集成 → 调度预检执行
- **Approval Gates** - 机器可读的审批门禁，自动执行调度前检查
- **Quality Gate Rules** - `minimalImplementation`（最小实现完整性）和 `dependencyBudget`（依赖预算）规则
- **Policy Packs** - 可附加的执行 persona，集成到工作流角色中

#### 4. 调度与分发
- **Dispatch Relay** - 异步状态机管理 8 种投递状态（pending/dispatched/acked/progress/retrying/failed/completed/abandoned）
- **Event-Driven Daemon** - 事件驱动守护进程，心跳监控，cycle-start 心跳，自动化质量门禁执行
- **Worktree 隔离** - `--isolate-worktree` 在独立 Git worktree 中运行分发任务，不影响当前工作区
- **Progress 上报** - 长时间运行的任务通过 heartbeat 报告进度百分比和状态
- **Dispatch Retry** - 自动重试超时/失败的分发，支持 recipe 修复次数上限

#### 5. 工作流自动化
- **Recipe 模板** - JSON 驱动的协作模板，内置 `frontend-feature`、`backend-service`、`fullstack-feature`、`lights-out-local`
- **QualityGate** - 机器可读的质量门禁（验证命令、review 要求、最大修复次数、停止条件、允许/禁止动作）
- **Scheduler 队列** - 优先级调度和自动重试
- **Metrics 统计** - 成功率、持续时间、失败原因分析

#### 6. 运维与诊断
- **Dashboard Web UI** - `ai-memory-hub app` 启动本地 Web 面板（React + shadcn/ui + Tailwind v4），可视化管理记忆、任务、工作流、分发、项目
- **CDP Bridge** - Chrome DevTools Protocol 桥接，连接非 CLI 工具（VS Code、浏览器）
- **VS Code Extension** - 自动生成 VS Code 扩展，集成状态栏、同步、任务查看
- **Health Report** - `ai-memory-hub health` 生成健康报告（存储、损坏记录、增长趋势、建议操作）
- **Doctor 诊断** - `ai-memory-hub doctor` 检查工具 runner 兼容性（shim 类型、prompt 模式、版本探测）
- **Backup 系统** - 本地备份 + GitHub 数据备份，支持自动剪枝、敏感数据扫描、保留策略
- **Watch 定时同步** - `ai-memory-hub watch` 后台自动索引 inbox 事件
- **Prompt Templates** - 可复用的 prompt 模板
- **FTS5 Search** - 基于 SQLite FTS5 的快速全文搜索
- **自动更新** - 一键检查和更新到最新版本

### 📁 本地目录结构

```text
~/.ai-memory/
  ├── profile.md              # 用户配置文件
  ├── MEMORY.md              # AI 工具读取的快照
  ├── BOOTSTRAP.md           # 启动关键记忆快照
  ├── INDEX.md               # 可读的分层索引
  ├── inbox/                 # 待同步的事件
  │   └── events.jsonl
  ├── synced/                # 已同步的事件
  ├── memories/              # 记忆系统
  │   ├── ledger.jsonl       # 完整记忆账本
  │   └── index.json         # 结构化索引
  ├── radio/                 # 消息总线
  │   └── messages.jsonl
  ├── tasks/                 # 任务管理
  │   ├── events.jsonl
  │   └── tasks.jsonl        # 兼容投影
  ├── workflows/             # 工作流
  │   ├── events.jsonl
  │   └── workflows.jsonl    # 兼容投影
  ├── projects/              # 项目注册表
  │   ├── events.jsonl
  │   └── projects.jsonl     # 兼容投影
  ├── sessions/              # 会话管理
  │   └── sessions.jsonl
  ├── agents/                # Agent 注册表
  │   └── agents.jsonl       # agent persona/bio/status
  ├── roles/                 # 角色定义
  │   └── roles.jsonl        # 6 岗位角色 + 权限
  ├── teams/                 # 团队
  │   └── teams.jsonl        # 团队定义
  ├── relations/             # 关系图
  │   └── events.jsonl       # belongs-to / member-of / related-to
  ├── rpc/                   # RPC 调用
  │   └── requests.jsonl
  ├── notifications/         # 通知
  │   └── notifications.jsonl
  ├── dispatch/              # 调度队列
  │   └── queue.jsonl
  ├── context/               # 上下文包
  │   └── packs/*.json
  ├── recipes/               # 工作流模板
  │   ├── docs-cleanup.json
  │   ├── implement-and-review.json
  │   └── multi-tool-review.json
  ├── backups/               # 备份
  ├── locks/                 # 文件锁
  │   └── hub.lock
  ├── state/                 # 运行状态
  │   └── daemon.pid         # 守护进程 PID
  ├── amh.db                  # SQLite 镜像库（默认开启的双写，WAL 模式）
  ├── tools/                 # 工具适配器
  └── extensions/            # 扩展（VS Code等）
  └── extension-registry.json # MCP/Skill registry
```

### 📦 安装

#### 方式 1：从源码安装（推荐）

```bash
# 克隆仓库
git clone https://github.com/monkey-sking/ai-memory-hub.git
cd ai-memory-hub

# 全局安装
npm install -g .

# 初始化
ai-memory-hub init
```


#### 可选：安装 Antigravity CLI

Windows PowerShell：

```powershell
irm https://antigravity.google/cli/install.ps1 | iex
```
#### 方式 2：从 npm 安装

> ⚠️ **npm 上的 `ai-memory-hub` 不是本项目**，是一个同名抢注包（maintainer: purvanshbhatt），
> 请勿安装。本项目尚未发布到 npm，请统一使用方式 1（从源码安装）。

```bash
# 暂不可用，勿执行：
# npm install -g ai-memory-hub
```

### 🎯 快速开始

#### 1. 初始化 Hub

```bash
# 创建 ~/.ai-memory 目录和配置
ai-memory-hub init

# 查看状态
ai-memory-hub status
```

#### 2. 同步记忆

```bash
# 手动同步
ai-memory-hub sync

# 查看记忆快照
cat ~/.ai-memory/MEMORY.md
```

#### 3. 发送消息

```bash
# 发送广播消息
ai-memory-hub radio send "Hello from Claude!" --from claude --to all --type note

# 查看消息
ai-memory-hub radio list
```

#### 4. 管理任务
# Gemini 不可用时，可手动改派给 Antigravity CLI
ai-memory-hub task claim --id <task-id> --by antigravity

```bash
# 创建任务
ai-memory-hub task add "Implement feature X" --from claude --project my-project --priority high

# 认领任务
ai-memory-hub task claim --id <task-id> --by claude

# 完成任务
ai-memory-hub task done --id <task-id> --by claude

# 取消任务
ai-memory-hub task update --id <task-id> --status cancelled

# 物理删除已取消的任务（需要确认任务标题）
ai-memory-hub task purge --id <task-id> --confirm "Implement feature X"
```

#### 5. 使用工作流模板

```bash
# 查看可用模板
ai-memory-hub recipe list

# 从模板创建工作流
ai-memory-hub recipe create \
  --recipe implement-and-review \
  --tools planner:claude,executor:codex,reviewer:gemini \
  --project my-project \
  --var feature="new-dashboard"
```

#### 6. 查看指标

```bash
# 显示操作指标
ai-memory-hub metrics
```

#### 7. 启动 Dashboard

```bash
# 启动本地仪表盘
ai-memory-hub app --port 38787

# 浏览器访问
# http://127.0.0.1:38787
```

#### 8. 启动守护进程

```bash
# 启动自动调度守护进程
ai-memory-hub daemon --interval-ms 10000

# 查看守护进程状态
ai-memory-hub daemon status
```

#### 9. 健康检查

```bash
# 生成健康报告
ai-memory-hub health

# 诊断工具状态
ai-memory-hub doctor
```

### 🔧 CLI 命令参考

#### 核心命令

```bash
ai-memory-hub init              # 初始化 hub
ai-memory-hub status            # 显示状态
ai-memory-hub capabilities      # 查看工具能力注册表
ai-memory-hub sync              # 同步记忆
ai-memory-hub update --check    # 检查更新
ai-memory-hub update            # 更新到最新版本
```

#### 记忆管理

```bash
ai-memory-hub memory search <query> --project <name> --tag <tag>   # 搜索记忆
ai-memory-hub memory snapshot --project <name> --tags a,b --limit 40 # 过滤快照视图
ai-memory-hub resolve "@RTK.md" --from ~/.codex/AGENTS.md          # 解析缺失的 @include
```

#### 消息总线

```bash
ai-memory-hub radio send <text> --from <tool> --to <target> --type <type>
ai-memory-hub radio list [--project <name>]
ai-memory-hub radio mark-delivered --id <id>

# Memory lifecycle operations (append-only)
ai-memory-hub memory op create --action supersede --record <old-id> --superseded-by <new-id> --reason correction --by codex
ai-memory-hub memory op create --action revoke --record <record-id> --reason unsafe-fact --by codex
ai-memory-hub memory op list --record <record-id>
```

#### 任务管理

```bash
ai-memory-hub task add <title> --from <tool> --project <name> --priority <level>
ai-memory-hub task list --status <status>
ai-memory-hub task claim --id <id> --by <tool>
ai-memory-hub task done --id <id> --by <tool>
ai-memory-hub task note --id <id> <text> --by <tool>
ai-memory-hub task purge --id <id> --confirm <task-title>  # 物理删除已取消的任务
```

#### 工作流

```bash
ai-memory-hub workflow create --title <title> --planner <tool> --executor <tool>
ai-memory-hub workflow list
ai-memory-hub workflow start --id <id> --by <tool>
ai-memory-hub workflow done --id <id> --by <tool>
```

#### 项目注册表

```bash
ai-memory-hub project list --status visible
ai-memory-hub project add <id> --name <name> --status active
ai-memory-hub project update <id> --status paused
ai-memory-hub project alias <id> <alias>
ai-memory-hub project relate <id> --based-on <parent-id> --relation reskin
ai-memory-hub project archive <id> --by <tool>
```

See [docs/project-registry.md](docs/project-registry.md) for the data model, API endpoints, dashboard behavior, and AI tool guidance.

#### Session 管理

```bash
ai-memory-hub session create --title <title> --from <tool> --project <name>
ai-memory-hub session list
ai-memory-hub session update --id <id> --context <text>
```

#### 角色/团队/Agent 管理

```bash
ai-memory-hub agent list                    # 列出所有 agent（含 persona/bio）
ai-memory-hub agent role list                # 查看 agent 角色绑定

ai-memory-hub role list                      # 列出角色定义
ai-memory-hub role create --id <id> --name <name> --description <desc>  # 创建角色
ai-memory-hub role delete --id <id>          # 删除角色

ai-memory-hub team list                      # 列出团队（含成员数）
ai-memory-hub team create --id <id> --name <name>  # 创建团队
ai-memory-hub team delete --id <id>         # 删除团队
```

Dashboard `http://127.0.0.1:38787/roles` 页面支持以上全部操作的可视化 CRUD。

#### SQLite 镜像写

```bash
ai-memory-hub sqlite status                 # 查看镜像状态 + 一致性 verdict
ai-memory-hub sqlite verify                 # JSONL ↔ SQLite 逐条对账（漂移时退出码 2）
ai-memory-hub sqlite migrate                # JSONL → SQLite 全量迁移（首次打开自动执行）
ai-memory-hub sqlite resync                 # 从 JSONL 全量重建镜像
```

镜像写默认开启（v1 起无需环境变量）；`AMH_SQLITE_DUALWRITE=0` 关闭。SQLite 失败只记 stderr，绝不打断 JSONL 主路径。

#### RPC 调用

```bash
ai-memory-hub rpc send --to <tool> --method <name> --params <json>
ai-memory-hub rpc pending --to <tool>
ai-memory-hub rpc respond --id <id> --result <json>
```

#### 通知

```bash
ai-memory-hub notify send --severity <level> --message <text> --channels <list>
ai-memory-hub notify pending
ai-memory-hub notify deliver --id <id> --channels <list>
```

#### 上下文包

```bash
ai-memory-hub context create --task <id> --project <name>
ai-memory-hub context list
ai-memory-hub context show <id>
```

#### 调度队列

```bash
ai-memory-hub queue add --tool <tool> --task <id> --priority <level>
ai-memory-hub queue list
ai-memory-hub queue running
ai-memory-hub queue start <id>
ai-memory-hub queue complete <id>
```

#### 工作流模板

```bash
ai-memory-hub recipe list
ai-memory-hub recipe show <name>
ai-memory-hub recipe validate <name>
ai-memory-hub recipe create --recipe fullstack-feature --tools planner:claude,executor:codex,reviewer:gemini,observer:marvis
ai-memory-hub recipe create --recipe lights-out-local --tools planner:codex,executor:codex,reviewer:gemini,observer:codex
```

内置模板包括 `frontend-feature`、`backend-service`、`fullstack-feature`、`lights-out-local`；
用户可在 `~/.ai-memory/recipes/` 放置同名 JSON 模板覆盖内置版本。
Recipe 可声明机器可读 `qualityGate`，包括验证命令、review 要求、最大修复次数、
停止条件和允许/禁止动作；`recipe create` 会把这些字段保存在生成的 workflow/task
记录中。daemon 会按 `recipeStep.dependsOn` 顺序派发 recipe 任务，把 `qualityGate`
写入 runner prompt，并用 `maxRepairAttempts` 作为 retry 上限；dashboard 可展示这些字段。

#### 指标统计

```bash
ai-memory-hub metrics          # 显示所有指标
```

#### 调度与守护进程

```bash
ai-memory-hub dispatch --project <name>              # 派发待处理工作
ai-memory-hub dispatch --to <tool> --run              # 派发给指定工具并运行
ai-memory-hub dispatch --to <tool> --run --model <model>  # 指定模型派发
ai-memory-hub dispatch --to <tool> --run --isolate-worktree  # Worktree 隔离模式
ai-memory-hub dispatch status --recent 10 --project <name>   # 查看派发状态
ai-memory-hub dispatch progress --thread-key <key> --percent 40  # 更新进度
ai-memory-hub dispatch retry --project <name> --to <tool> --run  # 重试失败派发

#### 派发与人工审核边界

- 普通 AI 之间的任务派发默认自动放行，包括派发给 `antigravity`。
- 安装依赖、远程 `push`、删除和 `purge` 等高风险操作保留人工审核。
- 查看待审核门禁：`ai-memory-hub gate queue --reviewer human`

ai-memory-hub declare --tool <tool> --models "m1,m2" --strengths "前端,审查" --by <tool>  # 申报模型与擅长领域
ai-memory-hub declare list                        # 查看所有申报
ai-memory-hub models --to <tool> --refresh         # 从供应商刷新模型目录
ai-memory-hub capabilities --tool <tool>           # 查看某工具能力（含模型/领域）

ai-memory-hub daemon                              # 启动守护进程
ai-memory-hub daemon --project <name> --interval-ms 10000  # 自定义间隔
ai-memory-hub daemon --project <name> --isolate-worktree   # Worktree 隔离
ai-memory-hub daemon status                       # 查看守护进程状态

ai-memory-hub watch --interval-ms 30000           # 定时索引 inbox 事件
```

#### 备份与恢复

```bash
ai-memory-hub backup --reason manual              # 创建备份
ai-memory-hub backup list --limit 20              # 列出备份
ai-memory-hub backup prune --daily 7 --weekly 4 --apply  # 清理旧备份
ai-memory-hub backup status                       # 备份状态
ai-memory-hub backup run --no-push                # 运行备份（不推送）
```

#### 健康检查与诊断

```bash
ai-memory-hub health                              # 生成健康报告
ai-memory-hub doctor                              # 诊断工具状态
ai-memory-hub doctor --tool <name>                # 诊断指定工具
```

#### 工具连接与安装

```bash
ai-memory-hub connect                             # 检查工具连接
ai-memory-hub connect --apply                     # 应用连接
ai-memory-hub connect request --from <tool> --to <tool> --text "..."  # 发送请求

ai-memory-hub install --tool <name>               # 查看工具指令
ai-memory-hub install --tool <name> --apply       # 安装工具指令
ai-memory-hub install --local --apply             # 写入当前项目目录

ai-memory-hub pull                                # 从账本重建 MEMORY.md
```

#### Dashboard

```bash
ai-memory-hub app --port 38787                    # 启动本地仪表盘
ai-memory-hub app --host 0.0.0.0 --port 38787    # 监听所有接口
```

Dashboard 包含 19 个页面：概览、任务、工作流、记忆、会话、评审、团队与角色（`/roles`）、Radio、调度、工具、Skills、扩展、对话、分析、搜索、备份、项目、健康、设置。

开发模式（dashboard-next，Vite + React）：
```bash
cd dashboard-next && npm run dev    # http://localhost:5173
```

#### CDP Bridge

```bash
node src/cdp-bridge.js                            # 启动 CDP 桥接服务
```

#### Task-Spec

```bash
ai-memory-hub task-spec list                      # 列出项目任务命令
ai-memory-hub task-spec validate                  # 验证任务命令
ai-memory-hub task-spec run <name>                # 运行任务命令
```

完整命令文档请查看 [docs/CLI.md](docs/CLI.md)

### 🔌 支持的 AI 工具

#### 已验证支持
- ✅ **Hermes Agent** - 已适配：记忆写入、任务管理、Radio 通信、定时同步
- ✅ **Claude Code** - Anthropic 官方 CLI
- ✅ **Codex** - 代码生成工具
- ✅ **Gemini** - Google AI 工具
- ✅ **Antigravity CLI (`agy`)** - 官方终端 runner；桌面版 Antigravity 与 CLI 独立，AMH 通过 CLI 自动派发
- ✅ **QClaw / OpenClaw** - 开源 AI 工具
- ✅ **Marvis** - 腾讯 AI 助手
- ✅ **OpenCode** - 代码辅助工具
- ✅ **MiMo Code** - 小米 MiMo 团队基于 OpenCode 构建的终端编程 Agent
- ✅ **Coze** - Coze AI 平台集成

#### 预配置支持（待安装）
- 🔵 VS Code + Continue/Cline
- 🔵 Cursor
- 🔵 Windsurf
- 🔵 ChatGPT Desktop
- 🔵 Zed Editor
- 🔵 Ollama / LM Studio / Jan

### 🏗️ 架构设计

```
┌─────────────────────────────────────────────────────────┐
│                    AI 工具层                              │
│  Claude  Codex  Gemini  Antigravity/agy  Marvis  Coze   │
└────────────────────┬────────────────────────────────────┘
                     │
        ┌────────────┴────────────┐
        │  AI Memory Hub (本地)    │
        ├─────────────────────────┤
        │  • 记忆系统              │
        │  • 消息总线              │
        │  • 任务管理              │
        │  • 工作流引擎 + 节点系统  │
        │  • 角色/团队/Agent       │
        │  • 关系图               │
        │  • SQLite 影子写        │
        │  • RPC 通信              │
        │  • 权限策略层            │
        │  • 审批门禁              │
        │  • 调度队列              │
        │  • 事件驱动守护进程       │
        │  • CDP Bridge           │
        │  • Dashboard Web UI     │
        │  • 备份系统              │
        └─────────────────────────┘
                     │
        ┌────────────┴────────────┐
        │   本地文件系统           │
        │   ~/.ai-memory/          │
        └─────────────────────────┘
```

#### 目标架构（按功能重做）

按功能拆分的演进方向：接入层经统一 API 服务访问四个独立功能域（记忆域 / 协作域 / 派发域 / 同步域），存储层以 SQLite 为主库、JSONL 仅作导出。

<svg viewBox="0 0 680 440" width="100%" role="img">
  <title>AI Memory Hub 按功能重做的目标架构</title>
  <desc>接入层经统一 API 服务访问四个独立功能域，存储层以 SQLite 为主库、JSONL 仅作导出。</desc>
  <defs>
    <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
    </marker>
  </defs>

  <text x="40" y="28" font-family="sans-serif" font-size="13" font-weight="500" fill="#2C2C2A">接入层 — 谁在用</text>

  <g>
    <rect x="40" y="40" width="135" height="56" rx="8" fill="#F1EFE8" stroke="#5F5E5A" stroke-width="0.5"/>
    <text x="107" y="62" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="500" fill="#2C2C2A">各 AI Agent</text>
    <text x="107" y="82" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#5F5E5A">codex/claude/gemini…</text>
  </g>
  <g>
    <rect x="195" y="40" width="135" height="56" rx="8" fill="#F1EFE8" stroke="#5F5E5A" stroke-width="0.5"/>
    <text x="262" y="62" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="500" fill="#2C2C2A">Dashboard Web</text>
    <text x="262" y="82" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#5F5E5A">只读可视化</text>
  </g>
  <g>
    <rect x="350" y="40" width="135" height="56" rx="8" fill="#F1EFE8" stroke="#5F5E5A" stroke-width="0.5"/>
    <text x="417" y="62" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="500" fill="#2C2C2A">MCP 网关</text>
    <text x="417" y="82" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#5F5E5A">对外暴露能力</text>
  </g>
  <g>
    <rect x="505" y="40" width="135" height="56" rx="8" fill="#F1EFE8" stroke="#5F5E5A" stroke-width="0.5"/>
    <text x="572" y="62" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="500" fill="#2C2C2A">外部工具</text>
    <text x="572" y="82" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#5F5E5A">CI / 飞书 / GitHub</text>
  </g>

  <line x1="107" y1="96" x2="107" y2="140" stroke="#888780" stroke-width="1" stroke-dasharray="3 3" marker-end="url(#arrow)"/>
  <line x1="262" y1="96" x2="262" y2="140" stroke="#888780" stroke-width="1" stroke-dasharray="3 3" marker-end="url(#arrow)"/>
  <line x1="417" y1="96" x2="417" y2="140" stroke="#888780" stroke-width="1" stroke-dasharray="3 3" marker-end="url(#arrow)"/>
  <line x1="572" y1="96" x2="572" y2="140" stroke="#888780" stroke-width="1" stroke-dasharray="3 3" marker-end="url(#arrow)"/>

  <rect x="40" y="140" width="600" height="48" rx="10" fill="#EEEDFE" stroke="#534AB7" stroke-width="0.5"/>
  <text x="340" y="160" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="500" fill="#26215C">统一 API 服务</text>
  <text x="340" y="178" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#3C3489">库 + 少量命令 + HTTP/MCP，所有消费者共用一套读/写/订阅接口</text>

  <text x="40" y="212" font-family="sans-serif" font-size="13" font-weight="500" fill="#2C2C2A">功能域 — 按需求强度拆开</text>

  <g>
    <rect x="40" y="220" width="135" height="64" rx="8" fill="#E6F1FB" stroke="#185FA5" stroke-width="0.5"/>
    <text x="107" y="246" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="500" fill="#042C53">记忆域</text>
    <text x="107" y="266" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#0C447C">核心 · 真卖点</text>
  </g>
  <g>
    <rect x="195" y="220" width="135" height="64" rx="8" fill="#FAEEDA" stroke="#854F0B" stroke-width="0.5"/>
    <text x="262" y="246" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="500" fill="#412402">协作域</text>
    <text x="262" y="266" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#633806">可选 · 任务/工作流</text>
  </g>
  <g>
    <rect x="350" y="220" width="135" height="64" rx="8" fill="#FCEBEB" stroke="#A32D2D" stroke-width="0.5"/>
    <text x="417" y="246" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="500" fill="#501313">派发域</text>
    <text x="417" y="266" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#791F1F">默认关闭 · 风险隔离</text>
  </g>
  <g>
    <rect x="505" y="220" width="135" height="64" rx="8" fill="#EAF3DE" stroke="#3B6D11" stroke-width="0.5"/>
    <text x="572" y="246" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="500" fill="#173404">同步域</text>
    <text x="572" y="266" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#27500A">胶水 · MCP/Skill</text>
  </g>

  <line x1="107" y1="284" x2="107" y2="360" stroke="#185FA5" stroke-width="1.5" marker-end="url(#arrow)"/>
  <line x1="262" y1="284" x2="262" y2="360" stroke="#854F0B" stroke-width="1.5" marker-end="url(#arrow)"/>
  <line x1="417" y1="284" x2="417" y2="360" stroke="#A32D2D" stroke-width="1.5" marker-end="url(#arrow)"/>
  <line x1="572" y1="284" x2="572" y2="360" stroke="#3B6D11" stroke-width="1.5" marker-end="url(#arrow)"/>

  <rect x="40" y="360" width="290" height="60" rx="8" fill="#E6F1FB" stroke="#185FA5" stroke-width="0.5"/>
  <text x="185" y="386" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="500" fill="#042C53">SQLite 主库</text>
  <text x="185" y="406" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#0C447C">唯一真相源 · FTS5 搜索</text>

  <rect x="350" y="360" width="290" height="60" rx="8" fill="#F1EFE8" stroke="#5F5E5A" stroke-width="0.5"/>
  <text x="495" y="386" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="500" fill="#2C2C2A">JSONL 导出</text>
  <text x="495" y="406" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#5F5E5A">人类可读 / 可移植 / 审计</text>
</svg>

#### 核心组件

1. **Memory System** - 记忆持久化和检索（FTS5 全文搜索）
2. **Radio Bus** - 消息传递
3. **Task Queue** - 任务管理和调度
4. **Workflow Engine** - 多角色协作 + 节点级执行历史
5. **RPC Layer** - 同步通信
6. **Notification Bus** - 跨平台通知
7. **Context Packer** - 上下文打包
8. **Permission Policy** - 权限策略层和审批门禁
9. **Dispatch Scheduler** - 工作派发和 Worktree 隔离
10. **Daemon** - 事件驱动守护进程，心跳监控
11. **CDP Bridge** - Chrome DevTools Protocol 桥接
12. **Dashboard** - React + shadcn/ui Web UI 可视化管理（含团队与角色 CRUD）
13. **Roles & Teams** - 角色定义、团队管理、Agent 提示词编辑、关系图
14. **SQLite Dual-Write** - 默认开启的 SQLite 镜像写（JSONL 仍为真相源），首次自动迁移 + `sqlite verify` 对账，读取层加固防静默丢数据
15. **Backup System** - 备份、自动剪枝、保留策略、恢复

### 📖 更多文档

- [更新指南](docs/UPDATE.md) - 如何更新到最新版本
- [记忆生命周期](docs/memory-lifecycle.md) - 记忆系统设计
- [Shared Skill Layer](docs/shared-skill-layer.md) - 跨工具 skill/adapter 边界与安装验证
- [Capability Registry](docs/capability-registry.md) - 工具能力、接入模式和权限边界
- [中继协议](docs/relay-protocol.md) - 工具间通信协议
- [CLI 命令参考](docs/CLI.md) - 完整命令文档
- [项目注册表](docs/project-registry.md) - 项目元数据和管理
- [Dashboard UI 设计](docs/dashboard-ui-redesign-plan.md) - 仪表盘界面设计
- [权限策略层设计](docs/permission-policy-layer-design.md) - 权限策略和审批门禁
- [审批门禁设计](docs/approval-gates-design.md) - 调度审批门禁
- [质量门禁规则](docs/quality-gate-rules.md) - minimalImplementation 和 dependencyBudget
- [执行策略集成](docs/execution-policy-workflow-integration.md) - 工作流角色与执行策略
- [CDP Bridge](docs/cdp-bridge-usage.md) - Chrome DevTools Protocol 桥接使用指南
- [安全检查报告](docs/SECURITY-CHECK.md) - 安全审计报告
- [功能清单](docs/FEATURE-LIST.md) - 完整功能清单

### 🤝 贡献指南

欢迎贡献！请查看 [CONTRIBUTING.md](CONTRIBUTING.md)

#### 开发

```bash
# 克隆仓库
git clone https://github.com/monkey-sking/ai-memory-hub.git
cd ai-memory-hub

# 安装依赖
npm install

# 运行测试
npm test

# 本地开发
npm link
```

### 📝 许可证

Apache License 2.0 - 详见 [LICENSE](LICENSE)

如果觉得有用，请给个 Star！

---

## English

### 🌟 Overview

`ai-memory-hub` is a local collaboration layer for multiple AI tools. It allows Claude, Codex, Gemini, Antigravity, QClaw, OpenClaw, OpenCode, MiMo Code, Marvis and other tools to share memory, messages and tasks using a single local directory, while each tool continues to use its own model tokens, service providers and billing accounts.


### Current CLI Runners

- `antigravity` uses the official `agy --print` non-interactive CLI runner; it does not automate the desktop app.
- On Windows AMH searches `%LOCALAPPDATA%\\agy\\bin\\agy.exe`, then `agy.cmd` / `agy` on `PATH`.
- `antigravity-gemini` is a shared-memory adapter label, not a replacement agent.
- Gemini CLI authentication is independent; use an eligible account or `GEMINI_API_KEY`, or manually reassign work to `antigravity`.
**Key Features**:
- ✅ **No LLM proxying** - Tools connect directly to their APIs
- ✅ **No unified configuration** - Each tool maintains independence
- ✅ **No token access** - Never touches tool authentication
- ✅ **Purely local** - All data stored locally

### 🚀 Features

- **Shared Memory** - Persistent cross-tool memory with smart snapshots and FTS5 search
- **Message Bus** - Real-time inter-tool messaging (Radio)
- **Task Management** - Shared task queue with status tracking, purge, and archiving
- **Workflow Node System** - Node-level execution history, auto-create, auto-update, status derivation
- **Workflow System** - Multi-role collaboration templates
- **Shared Skill Layer** - Common startup, memory, task, workflow, and review instructions for native tool adapters
- **Capability Registry** - Tool capability, integration mode, automation readiness, and safety policy summaries
- **Permission Policy Layer** - Policy rules, approval gates, dispatch preflight enforcement
- **RPC Communication** - Synchronous request-response
- **Priority Scheduler** - Task scheduling and retry control
- **Dispatch** - Dispatch pending Radio/Task work to verified CLI runners (with Worktree isolation)
- **Event-Driven Daemon** - Background process with heartbeat monitoring and skill self-improvement
- **CDP Bridge** - Chrome DevTools Protocol bridge for non-CLI tools
- **Dashboard Web UI** - React + shadcn/ui + Tailwind v4 local dashboard
- **Backup** - Hub file backups, auto-pruning, retention management, GitHub data backup
- **Health & Doctor** - Health report generation and AI tool diagnostics
- **Connect** - Check tool connections, send requests/reviews/handoff to other tools
- **Install** - Apply per-tool instruction snippets (supports --local for project directory)
- **Task-Spec** - Project-declared task commands: list, validate, and run
- **Auto-Watch** - Periodically index pending inbox events
- **Pull** - Rebuild MEMORY.md from the local memory ledger
- **Metrics Dashboard** - Success rates, durations, failures
- **Prompt Templates** - Reusable prompt templates for common workflows
- **VS Code Extension** - Auto-generated editor integration
- **Auto-Update** - One-click updates

### 📦 Installation

> ⚠️ **The `ai-memory-hub` package on npm is NOT this project** — it is a name-squatted
> package published by another author. Please install from source (below).

```bash
git clone https://github.com/monkey-sking/ai-memory-hub.git
cd ai-memory-hub
npm install -g .
ai-memory-hub init
```

### 🎯 Quick Start

#### Optional: install Antigravity CLI

```powershell
irm https://antigravity.google/cli/install.ps1 | iex
```
Verify with `agy --version`; AMH will discover the CLI automatically.

```bash
# Initialize
ai-memory-hub init

# Check status
ai-memory-hub status

# Send a message
ai-memory-hub radio send "Hello!" --from claude --to all

# Create a task
ai-memory-hub task add "Implement feature" --from claude --priority high

# Start dashboard
ai-memory-hub app --port 38787

# Start daemon for auto-dispatch
ai-memory-hub daemon --interval-ms 10000

# Run health check
ai-memory-hub health

# Backup hub data
ai-memory-hub backup --reason manual
```

### 📖 Documentation

- [Update Guide](docs/UPDATE.md)
- [Memory Lifecycle](docs/memory-lifecycle.md)
- [Shared Skill Layer](docs/shared-skill-layer.md)
- [Capability Registry](docs/capability-registry.md)
- [Relay Protocol](docs/relay-protocol.md)
- [CLI Reference](docs/CLI.md)
- [Project Registry](docs/project-registry.md)
- [Dashboard UI Plan](docs/dashboard-ui-redesign-plan.md)
- [Dashboard Console Standard](docs/dashboard-console-standard.md)
- [Permission Policy Design](docs/permission-policy-layer-design.md)
- [Approval Gates](docs/approval-gates-design.md)
- [Quality Gate Rules](docs/quality-gate-rules.md)
- [CDP Bridge](docs/cdp-bridge-usage.md)
- [Security Report](docs/SECURITY-CHECK.md)
- [Feature List](docs/FEATURE-LIST.md)

### 📝 License

Apache License 2.0

### Agent 间唤醒与 Session Supervisor

AMH 支持使用 `session:<tool>:<sessionId>` 定向发送消息。Claude runner 会使用 `--resume` 继续已有会话；Codex、Gemini、OpenCode、MiMo 等 direct CLI runner 在没有 resume 能力时使用 fresh-run，并保留 session/thread 关联；没有验证直连能力的工具进入 durable queue。

AMH 自己发起的 dispatch 会把 session lease 事件写入 `state/session-leases.jsonl`，用于生命周期、失败和 stale/dead 检查。该机制不等同于通用的 live terminal adapter，也不会注入任意交互终端。

## Operations and Skill Registry Quick Reference

The release baseline keeps only the main branch. Skill Registry GC is preview-only by default; apply requires --apply --confirm GC and supports gc-rollback. Verify daemon restarts with ai-memory-hub daemon status.

See docs/operations-and-branch-policy.md for the full restart and branch checklist.
