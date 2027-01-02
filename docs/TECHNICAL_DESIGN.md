# 本机 Codex 移动控制台技术设计

## 1. 文档目的

本文档定义一个供个人使用的、自托管的 Codex 移动控制台。Codex 和控制台服务都运行在同一台开发机或服务器上，手机通过浏览器/PWA 访问服务，查看类似 Codex App 的会话界面并继续操作任务。

本文档是后续实现的基线，优先保证：

1. Codex 进程和项目文件始终留在本机。
2. 通过官方 `codex app-server` 的结构化协议通信，不抓取桌面画面、不解析终端 ANSI 文本。
3. 单用户、单密码登录；不引入账号系统、第三方 Relay 或云端数据同步。
4. 手机端拥有完整的信息层次和操作闭环，而不是简单的聊天页面或远程终端。
5. Codex 升级后可以通过协议版本探测和适配层演进，而不是大面积重写 UI。

OpenAI Docs 在当前网络环境下无法直接抓取正文，官方页面可能返回访问拦截页。因此，实际协议以运行时安装的 Codex 版本通过 `generate-ts`/`generate-json-schema` 生成的产物为准；升级时再用 [OpenAI Docs - Codex](https://developers.openai.com/codex) 核对语义和兼容性。本文不把实验性协议字段当作跨版本稳定 API。

原始设计基线为 `codex-cli 0.115.0`。当前兼容性验证版本为 `0.177.4`。`codex app-server` 及协议仍属于 experimental，必须记录能力集并维护兼容测试。

## 2. 目标和非目标

### 2.1 第一阶段目标

- 在本机启动 Web 服务和 `codex app-server` 子进程。
- 浏览器使用密码登录后，建立一个受认证的 HTTP + WebSocket 会话。
- 查看线程列表、线程历史和当前状态。
- 在 daemon 用户可访问的任意已有目录创建线程，并支持恢复线程、发送新 Turn、运行中追加指令、打断 Turn。
- 实时展示 Agent 消息、Reasoning 摘要、Plan、命令执行、文件修改、Diff、MCP 调用和错误。
- 在手机上处理 Codex 的命令审批、文件修改审批和用户问题。
- 发现 app-server 模型列表，并允许保存额外模型标识供本机已配置的第三方 Provider 使用。
- 桌面左右侧栏独立折叠，在可编辑的任意服务器目录执行无需 Codex 审批的任意 Shell 命令。
- 页面刷新或网络短暂断开后恢复当前线程和未显示事件。
- 使用 PWA 安装到手机主屏幕，适配 iOS Safari 和 Android Chrome。
- 浏览器可选任务结束提醒，需保留已登录并连接的页面。

### 2.2 后续目标

- 本机文件树、文件预览和 Git diff。
- 图片附件、生成图片和文件下载。
- 多项目配置和项目级默认模型/沙箱/审批策略。
- 所有页面关闭后的离线推送。
- 多主机支持（每台主机运行一个本地控制台实例）。
- Capacitor 包装为原生 App，但复用同一套 Web UI 和协议层。

### 2.3 明确非目标

- 不实现模型调用、Codex Agent runtime 或 Responses API 代理。
- 不把聊天内容同步到第三方服务器。
- 不实现多租户、团队账号、角色权限和公共注册。
- 不直接暴露 `codex app-server` 的公网 WebSocket。
- 不通过截图、Chrome DevTools Protocol 或 tmux 屏幕抓取仿制 Codex UI。
- 不实现交互式 PTY、终端复用和 SSH 协议。直接命令使用本机 Shell 非交互执行；Codex 产生的命令仍按 app-server 审批协议处理。

## 3. 总体架构

```text
┌──────────────────────────────┐
│ 手机 / 桌面浏览器              │
│ React + PWA                   │
└──────────────┬───────────────┘
               │ HTTPS + WebSocket
               │ 密码登录后的 HttpOnly Session Cookie
┌──────────────▼───────────────┐
│ codex-console daemon          │
│                              │
│ HTTP API / WebSocket Gateway │
│ Auth + Session               │
│ Project Policy               │
│ Profile Router + Codex Adapter│
│ Timeline / WebSocket         │
└──────────────┬───────────────┘
               │ Unix sockets / Windows named pipes
┌──────────────▼───────────────┐
│ codex-console-runtime        │
│ Turns / Approvals / Queues   │
└──────────────┬───────────────┘
               │ stdin/stdout JSONL
       ┌───────┴────────┐
       ▼                ▼
  API app-server    官方 app-server
  现有配置目录       独立 CODEX_HOME
                   Clash HTTP 代理
       └───────┬────────┘
               ▼
       项目目录 / Git / Shell
```

### 3.1 进程边界

Linux 上，Web 和运行服务由两个独立的 systemd 用户单元管理，分属不同的 cgroup。只有 Web 接受浏览器连接。运行服务独占 app-server 的 stdio，在没有 Web 连接时继续消费输出、记录活动轮次和审批。每个账号使用独立的 Unix 套接字，目录权限 0700，套接字权限 0600。Web 的停止、崩溃或连接背压不会向 Codex 发送中止信号。

Windows 通过两个独立的用户进程运行 Web 和运行服务，可由登录计划任务分别拉起。每个账号使用独立命名管道。管道名按用户目录和规范化运行目录生成，只用于寻址。运行服务每次启动时在当前用户的私有配置目录生成新的随机密钥，双方使用 TLS-PSK 验证后才交换状态和 RPC。整个连接只走本机管道，不开放 TCP 端口。Linux 不加载 Windows 管道模块，继续使用原有 Unix 套接字、权限校验和抽象套接字锁。

Windows 脚本按用户和安装实例管理进程。两个平台共享 Codex stdio 协议和 Web 重连机制。Linux 独有的外部进程识别依赖 `/proc`，Windows 只管理本服务启动的 Codex。前端按服务器工作目录的格式处理路径，手机或电脑浏览器的操作系统不参与判断。

Web 重新连接时先同步线程归属、运行设置、活动轮次、压缩状态、审批和队列，再通过 Codex 历史重建页面。运行服务在内存中保留已确认的队列。Web 离线时新指令等待重新连接，运行服务在确认启动排队轮次后才移除该条目。断线后不会自动重放未确认的普通 RPC。运行服务自身退出或主机重启仍会中断任务。

运行服务按账号 Profile 管理 app-server。`api` Profile 沿用服务用户当前的 Codex 配置和 `CODEX_HOME`，保证已有 API Provider、线程和设置继续使用。`official` Profile 使用独立的 `CODEX_HOME`，通过 app-server 的 ChatGPT 设备码登录。线程列表合并两个 Profile，线程摘要带有归属 Profile，后续读写按线程归属转发。两个 app-server 都只经由运行服务的 stdio 管理。

官方 Profile 的网络环境仅传给它自己的 Codex 子进程。`CODEX_OFFICIAL_PROXY_URL` 可设置 HTTP 代理地址；代理地址和官方账号令牌不写入仓库或前端。daemon 根据 `CODEX_CONSOLE_DATA_DIR` 将官方 Profile 数据保存在仓库之外。官方登录通过 `account/login/start` 获取设备码并跳转到官方验证页，一次性验证码只在本机浏览器短暂展示。

### 3.2 监听地址

- 默认监听 `127.0.0.1:8787`，避免启动后意外暴露到局域网。
- 需要手机访问时显式设置 `CODEX_CONSOLE_HOST=0.0.0.0`，并通过局域网、Tailscale 或反向代理提供入口。
- app-server 只使用 `stdio://`，不启用官方 experimental 的公网 WebSocket 监听。
- 生产部署应使用 HTTPS。若暂时使用局域网 HTTP，必须在启动日志和设置页明确显示“密码会以明文传输”的风险。

## 4. 推荐仓库结构

```text
codex-console/
├── apps/
│   ├── web/                         # React + Vite + PWA
│   └── daemon/                      # Fastify HTTP/WS 服务、进程管理
├── packages/
│   ├── domain/                      # 与 Codex 版本无关的稳定领域模型
│   ├── codex-adapter/               # JSON-RPC、Schema、版本能力适配
│   ├── protocol/                    # 浏览器 <-> daemon 的 DTO 与 Zod schema
│   ├── ui/                          # 时间线、消息块、审批卡片、Diff 等共享组件
│   └── config/                      # 配置读取、默认值、路径策略
├── generated/
│   └── codex/                       # 当前 Codex 生成的 TS 类型和 JSON Schema
├── scripts/
│   ├── generate-codex-schema.mjs
│   └── install-service.sh
├── docs/
│   └── TECHNICAL_DESIGN.md
├── package.json
├── pnpm-workspace.yaml
└── README.md
```

建议使用 `pnpm` workspace。所有包使用 TypeScript strict 模式；前端和 daemon 共享 DTO，但前端不直接 import `generated/codex`，只能依赖 `domain` 和 `protocol`。

## 5. Codex app-server 适配层

### 5.1 启动和握手

Daemon 启动：

```bash
codex app-server --listen stdio://
```

进程管理器必须：

- 使用 `child_process.spawn`，分别持有 stdin/stdout/stderr；
- 以换行分隔 JSON 为读取单位，不用整块 stdout 解析；
- 只把 stdout 当作 JSON-RPC 通道，stderr 进入脱敏日志；
- 为每个请求维护 `id -> Promise` 关联表；
- 限制单行最大字节数，超限时丢弃该帧并继续读取；
- 进程退出时拒绝全部未完成请求，并向浏览器发送 `server/unavailable`；
- 使用指数退避重启，连续失败达到阈值后停止自动重启并显示可操作错误。

每个 app-server 连接只执行一次：

```text
initialize -> initialized notification
```

`initialize.params.clientInfo` 应填入稳定的客户端名称和版本，例如：

```json
{
  "clientInfo": {
    "name": "codex_console",
    "title": "Codex Console",
    "version": "0.1.0"
  }
}
```

### 5.2 版本和 Schema

安装或升级 Codex 后运行：

```bash
codex --version
codex app-server generate-ts --out generated/codex
codex app-server generate-json-schema --out generated/codex-schema
```

在构建产物中记录：

```json
{
  "codexVersion": "0.115.0",
  "generatedAt": "2026-08-31T00:00:00Z",
  "protocolGeneration": "v1-or-v2"
}
```

适配层应该将原始协议映射为稳定接口：

```ts
interface CodexAdapter {
  initialize(): Promise<AdapterCapabilities>;
  listThreads(input: ListThreadsInput): Promise<ThreadSummary[]>;
  readThread(threadId: string): Promise<ThreadSnapshot>;
  startThread(input: StartThreadInput): Promise<ThreadSnapshot>;
  resumeThread(input: ResumeThreadInput): Promise<ThreadSnapshot>;
  startTurn(threadId: string, input: UserInput[]): Promise<TurnSummary>;
  steerTurn(threadId: string, input: UserInput[]): Promise<void>;
  interruptTurn(threadId: string, turnId: string): Promise<void>;
  respondToServerRequest(
    requestId: string,
    response: ServerRequestResponse,
  ): Promise<void>;
}
```

未知通知必须保留为 `unknown` 事件并记录协议方法名，不得因为一个新事件让整个连接崩溃。未知的服务端请求默认拒绝，并在 UI 显示“当前版本不支持此请求”。

### 5.3 第一版使用的方法和事件

#### 0.162.1 至 0.177.4 的兼容约定

- `thread/rollback` 已移除。分页线程先通过 `thread/turns/list` 找到最后一轮，再发送 `thread/revert {threadId,beforeTurnId}`；此操作只调整会话历史，不撤销文件修改。
- `historyMode=legacy` 不能使用 `thread/revert`。旧版服务器保留原有 rollback；新版服务器改为 `thread/fork {threadId,lastTurnId}` 保留截至上一轮的历史，第一轮重发创建同目录和模型/审批/沙箱设置的新线程。原线程不被截断，前端通过 `replacesThreadId` 切换订阅。
- daemon 从 app-server 的标准输出按字节读取 JSONL，单帧最多 64 MiB。超过限制立即释放缓冲，跳到下一换行符。能确认请求 ID 时只拒绝对应 RPC。即使请求超时，也要继续消费输出流。
- 浏览器打开分页线程时先加载问答摘要。运行服务持有的轮次优先于历史索引，正在运行、已中断或失败的最新轮次通过 `thread/items/list` 倒序读取最近 60 项。首屏最多等待明细 500 ms，超出后同一请求继续读取，总预算 12 秒。返回后仅向仍在查看同一份快照的订阅者推送更新，保留期间收到的新事件。轮次中途的回复按时间放在后续操作前，避免旧回复盖过最新进度。
- 已完成轮次的明细、失败重试和更早的执行记录由已登录的 `GET /api/threads/:threadId/process/:turnId?direction=older` 按需读取。首次展开显示最近一页，继续加载时使用原游标向前翻页，每页按时间正序展示。单页超限时保留游标和方向，将请求数量减半重试，最小为 1 项。
- 需要完整快照的操作先读取元数据，再用每页 20 轮、总预算 3 秒的 `thread/turns/list itemsView=full` 读取完整明细。若完整读取超时或单帧超限，改用原生 `itemsView=summary` 分页加载全部用户消息和最终回复，并标记部分历史执行明细暂不可用；不修改 Codex 历史。该线程在接下来 60 秒内直接读取摘要，同一线程的并发读取合并。摘要展示不等待接管；回退边界单独查询最新一轮摘要，不依赖完整执行历史。未持久化的新线程按空历史处理。
- 新版按消息提供毫秒级 `startedAtMs`；历史优先读取该字段，实时展示使用开始事件时间，完成通知不会把它替换为完成时间。旧历史仍回退到既有时间字段。
- `0.170.0` 的回复展示标记为 `hide` 或 `block` 时，daemon 将对应历史项和包含该项的实时通知替换为占位提示，不转发该项的原文或私有展示元数据。
- `0.177.4` 的动态工具请求如果声明 `supportedResultFormat: "structuredContent"`，点击「忽略并继续」会返回 `{success: false, errorMessage}`。较早版本继续接收带文本内容项的失败响应。
- Plan 的步骤为 `{step,status}`；Token 用量为 `{total:{inputTokens,outputTokens,totalTokens},last:...}`；文件修改类型为 `{type,move_path?}`。daemon 与前端均规范化为稳定领域字段，不把对象直接渲染为数字或状态文字。
- 权限请求回复 `{permissions,scope:"turn"}`，MCP elicitation 回复 `{action,content,_meta}`，不是通用 `{decision}`。所有 pending 请求保存在进程适配层，刷新和重新订阅时恢复；未知请求返回 JSON-RPC 错误，避免永久等待。
- 普通 HTTP 局域网可能没有 `crypto.randomUUID`。所有前端本地 ID 复用兼容生成器；React 错误边界提供重载入口。发送失败显示错误并恢复文本，不允许错误展示自身导致黑屏。
- 启动运行服务后主动初始化 app-server，健康检查无需浏览器先打开模型列表。退出后立即将版本/ready 状态清空；后续请求可重新启动进程。
- `npm run codex:smoke` 用隔离 Codex home 与本机模拟模型验证真实进程握手、发送、回退重发和旧历史分支；`npm run test:e2e` 验证局域网 HTTP 的 UI 回归。协议生成目录不提交。

当前生成的协议至少包含以下能力，具体字段必须以生成产物为准：

| 类别 | 方法/事件 | UI 用途 |
|---|---|---|
| 初始化 | `initialize`、`initialized` | 建立能力集和版本信息 |
| 线程 | `thread/list`、`thread/read`、`thread/start`、`thread/resume`、`thread/fork` | 会话列表、打开、创建、分支 |
| Turn | `turn/start`、`turn/steer`、`turn/interrupt` | 发送、追加指令、中断 |
| Goal | `thread/goal/get`、`set`、`clear`、`updated`、`cleared` | 目标内容/状态/预算/耗时，启用、暂停、编辑、确认删除 |
| 主状态 | `thread/status/changed`、`turn/started`、`turn/completed` | 顶部状态、按钮状态、完成时间 |
| 文本 | `item/agentMessage/delta`、`item/completed` | 流式 Agent 消息 |
| 推理 | `item/reasoning/summaryTextDelta`、`summaryPartAdded` | 可折叠的思考摘要 |
| 工具 | `item/started`、命令输出 delta、MCP progress | 命令卡片、工具进度、耗时 |
| 文件 | 文件变更事件、`turn/diff/updated` | 修改文件列表、Diff 面板 |
| 计划 | `item/plan/delta`、`turn/plan/updated` | Plan 卡片和步骤进度 |
| 资源 | `thread/tokenUsage/updated`、模型列表 | 用量栏、模型选择器 |
| 服务端请求 | 命令审批、文件审批、`item/tool/requestUserInput`、MCP elicitation | 手机审批卡片和表单 |
| 错误 | `error`、`configWarning`、`deprecationNotice` | 可定位的错误提示 |

## 6. Daemon 内部模块

Goal 状态独立于 Turn。daemon 的认证 `GET/PATCH/DELETE /api/threads/:threadId/goal` 规范化数据并校验目标内容、正整数预算、仅允许用户触发 active/paused。写操作显式传入 `origin:user`，内容修改不隐式改变状态，删除与暂停分离。前端不直接发送 RPC 方法名；相同线程的目标写操作复用 Turn 串行队列。

页面打开或刷新读取当前目标，处理目标通知实时更新；外部 CLI 没有共享 daemon 通知时每 5 秒只读轮询，切回可见页面立即同步。其他进程持有 writer 时允许展示，禁止强制关闭 CLI。暂停/删除只操作目标，不使用进程信号，立即停止消息仍使用已有中止按钮。面板提供明确的只读/不支持/错误解释；桌面边栏、手机 Sheet 和主题共用一套组件。

其他已接入的前端能力及协议边界见 `docs/FRONTEND_CAPABILITY_AUDIT.md`。握手声明 `experimentalApi:true`，协议生成也包含实验字段，原生 `collaborationMode` 与服务速度通过 `turn/start` 传入，不以提示词模拟计划模式。

首屏线程列表使用 `thread/list useStateDbOnly=true`，不等待扫描/修复历史 JSONL，也不等待每个线程的 rollout 尾部与 `/proc` 检查；活动状态先复用最近观测，再通过 `thread_activity` 推送补全。普通扫描由独立的后台索引协调器在首屏后延迟执行，同类扫描跨请求合并，最近/归档扫描串行，每类自动扫描至少间隔 60 秒。扫描完成仅发送 `thread_index_updated {archived}`，前端重新读取当前筛选的快速列表，不替换对话快照、草稿或滚动位置；已经加载的额外列表分页保留。`POST /api/threads/refresh` 经现有鉴权安排手动后台扫描，不暴露任意 RPC。后台失败不使快速列表失败，也不立即形成重试风暴。

浏览器只在 `localStorage` 保存最近的未归档线程 ID，不缓存对话正文。登录恢复后并行读取该线程与列表；已不存在的保存线程回退到可用最近线程，临时服务器错误不静默切换线程。WebSocket 只在 HTTP 历史就绪后订阅，避免启动时重复加载同一历史；仅接管/加载运行设置的 `thread/resume` 使用 `excludeTurns=true`，不重复传输历史。超长线程的完整历史读取仍可能增加单个线程打开的延迟，与首屏索引瓶颈分开处理。

跨账号续聊使用已鉴权的 `POST /api/threads/:threadId/continue`。请求只接受目标 `profile`、可选 `model` 和 `recentTurns`（1、10、30，省略时取全部）。原生分页会话可能依赖原账号数据库中的上游分支，不能直接在另一账号恢复同一个 ID。daemon 在原线程操作锁内检查运行状态、排队、压缩及待处理请求，读取原账号的问答。分页线程取 `thread/turns/list` 的 summary 视图，老线程取 `thread/read`。只导出用户文本和可见最终回复，在私有临时目录生成独立的 legacy 格式问答记录，由目标账号通过 `thread/fork` 创建新 ID。成功或失败均清理临时文件。原线程及原生存储保持不变。下次用户主动发送消息时才使用新账号进行对话。工作目录经 realpath 确认。双向切换均继承原线程实际的沙箱模式和审批策略。缺少运行设置时通过 thread/resume 读取，无法确认权限或目标返回的权限不一致时停止切换。

跨账号续聊会在本机数据目录的 `process-links/` 下单独保存按目标账号和线程分开的轮次索引。索引只记录账号类型和线程、轮次 ID，原子写入，不含消息正文或工具输出，不放入模型上下文。再次切换账号时直接指向最初来源，创建分支时只继承分支实际保留的轮次。打开线程只标记可展开的轮次，点击后才通过原有鉴权接口 `GET /api/threads/:threadId/process/:turnId` 只读查询来源。分页记录从最新的 60 项开始，legacy 记录按轮次截取，缺失的工具名称和时间可从该轮本机 JSONL 限长分块恢复。原记录已删除或暂时无法访问时保留问答并提示重试。升级前创建且没有索引的续聊无法仅凭相似文本可靠判断来源，不能自动关联。

子智能体详情通过 `GET /api/threads/:threadId/subagents/:childId?timeline=1` 获取。每次读取都校验直接父子关系。分页线程返回各轮问答和最新一轮的执行尾页，较早明细用相同地址加 `turnId` 和可选的 `cursor` 按需读取。legacy 线程使用原生只读历史。面板复用主时间线的折叠、导航、命令输出、文件差异和富文本渲染，排除 reasoning，不恢复子线程、不发起模型调用、不更换主线程订阅。无参数接口兼容旧版简略预览。

时间线消息通过稳定的 `turnId` 关联原生轮次，历史快照与实时 Item 通知均保留关联。用户消息和最终回复旁提供分支入口：默认分别选择本轮之前或之后；对话框明确分支以整轮为边界，不能截断某轮内部的工具调用。`POST /api/threads/:threadId/fork` 接受互斥的 `beforeTurnId`（不包含本轮）或 `lastTurnId`（包含本轮），空对象仍复制全部历史。仅使用 Codex 原生 `thread/fork`，不改写 rollout 文件、不截断原线程；未知位置或不支持的协议明确失败，不回退为复制全部历史。通过 `deferGoalContinuation=true` 防止复制目标后自动开始执行。创建前沿用活动检查和每线程操作串行锁；有活动 Turn、压缩或排队指令时等待结束。新分支继承界面模型与下一轮设置，打开后定位末尾；在本轮之前分支时只将本轮首条用户消息文字作为未发送草稿，附件需重新添加。分支共享当前文件系统，既不复制项目文件，也不回退文件修改。

排队指令保存完整附件和下一轮执行设置。队列编辑/删除/排序与 drain、Turn 发送共用每线程串行锁，排序验证全部 ID 严格匹配，已发出的指令不能修改。此队列只属于本 daemon，明确不代表其他 CLI 的原生队列。归档、分支与压缩有活动检查；打开归档记录不恢复它，恢复是独立操作。上下文压缩占用健康接口的 `turnOperations`，防止空闲部署重启打断它。

#### 运行中的任务与后续指令

右栏「任务」提供暂停、继续、网络中断自动恢复和后续指令。后续指令有独立的文本框，通过已鉴权的 `POST /api/threads/:threadId/queue` 排队。主输入框中已有的草稿和附件可通过「将主草稿排队」发送为 `queue_turn`。主输入框的发送按钮在运行中仍即时引导当前轮次。暂停或等待恢复时发送的内容也会排队。对于 WebApp 管理的任务，只有当前轮次成功完成或用户选择「下一条」后才会按序执行。停止、审批中、网络中断和其他失败都不会越过当前任务。队列由本机运行服务保留，关闭浏览器或仅重启 Web 不会清空队列。重启整个运行服务会丢失未发送的队列。

通过已鉴权的 `POST /api/threads/:threadId/control` 控制本机托管的轮次。操作包括 `auto`（带 `enabled`）和 `pause`、`continue`、`cancel`、`next`（带 `turnId`）。状态随快照和 `turn_control` 通知同步。当前 app-server 没有冻结与解冻单个轮次的协议，暂停使用 `turn/interrupt` 并等待确认。继续时核对会话归属、最新轮次、审批和运行状态，再用 `turn/start` 在同会话发起一轮核对进度与续接的请求。原来的命令和模型流可能已终止，续接会产生新的模型用量。

输入框的红色中止按钮仍发送 `interrupt_turn`。当最新轮次被确认为 `interrupted` 时，原位置显示绿色继续按钮，右栏「任务」也提供「继续执行」。实时事件和历史快照都保留 `lastTurnId` 和 `lastTurnStatus`。用户点击继续后，服务器重新核对 Codex 最新轮次 ID 和状态，沿用暂停续接流程。续接保留草稿。中止后若队列为空，可直接发送新指令，若已有队列，则等待手动续接或选择「下一条」。

自动恢复按会话选择，默认关闭。只处理 Codex 内置重试结束后明确报告为网络失败的轮次。Web 服务按 5、10、20、40、80、160 秒退避，之后间隔 300 秒持续重试。手动暂停或停止、正常完成、配额与鉴权错误不会触发自动续接。在数据目录的 `turn-controls.json` 原子保存开关、轮次标识和恢复进度，重连后按本机运行服务的活动轮次及历史核对状态。每个线程的恢复与指令派发共用串行锁，旧轮次的重复通知不能再次触发恢复。

#### 本轮设置与旁问

任务面板、线程标头与 Usage 使用相同的本轮设置。开始、恢复或分支会话时通过会话级配置启用 `features.step_model_switching`。只有控制台持有的运行中轮次能通过已鉴权的 `PATCH /api/threads/:threadId/turn-settings` 修改。请求携带 `turnId` 和 `changes`，允许的字段为 `model`、`effort` 和 `serviceTier`。在操作锁内核对轮次，经 `turn/settings/update` 返回 `applied` 后才广播并保存本轮覆盖值。Fast 对应所选模型支持的优先服务级别，标准速度使用 `default`。已开始的推理和子智能体不变，后续模型请求采用新设置，轮次结束后清除覆盖值。旧会话如遇开关未启用，可在任务与队列结束后主动重新载入。后台终端、活动目标或待处理审批存在时拒绝重新载入。

旁问使用已鉴权的 `/api/threads/:threadId/side-chat`。GET 读取、POST 提问、DELETE 清空本会话的独立问答。服务器在每次提问时读取当前轮次 ID，调用所属账号的 `thread/sample`，允许对执行中的轮次采样。问题附带最近约 48,000 字符以内的旁问历史，主线模型上下文由 Codex 在采样时提供。它不持续订阅未来进度。旁问使用同一账号的模型额度，不调用主任务的 `turn/start`、`turn/steer` 或 `turn/interrupt`，不占用主线程的发送锁。工具调用或来源轮次不匹配的结果不写入历史。文字问答按账号类型和会话分开，保存在本机数据目录的 `side-chat/` 下，文件权限为 0600。

前端以 `background: true` 提交旁问，收到 202 后通过 GET 查询进度。每个会话同一时间只处理一个问题，切换标签或浏览器断开不会重发。Codex 0.177.4 的 `thread/sample` 在实测中约 30 秒超时。遇到采样超时或网络断流时，服务器自动用同一账号和模型启动一次隔离的临时只读会话，等待回答最多 180 秒。该会话在独立进程与临时目录中运行，不加载主线程。恢复时只提供近期可见对话、计划、目标、变更文件名与旁问历史，排除命令输出、推理、排队内容与附件。使用精简上下文的旁问会明确标注，此请求可能额外消耗额度。账号或轮次不匹配、认证失败、配额不足和限流均不触发这次重试。只将成功的回答写入历史，失败草稿在 Web 进程内暂存。重启 Web 会中止未完成的旁问。

会话权限通过已鉴权的 `PATCH /api/threads/:threadId/permissions` 修改。只接受 `sandbox` 和 `approvalPolicy` 的有效枚举，未选字段保持不变。daemon 在该线程的操作锁内通过所属账号发送 `thread/settings/update`。沙箱使用 Codex 内置的 `:read-only`、`:workspace` 和 `:danger-full-access`，以便恢复会话时沿用设置。RPC 返回空对象后，必须核对 `thread/settings/updated` 的实际结果。权限变化作用于会话的后续轮次，含已排队的指令。不会替用户处理待审批项，不强制关闭外部写入者，不改变文件面板、独立命令窗口或其他会话的权限。

实际运行设置来自 resume/start 响应、`thread/settings/updated` 与 `model/rerouted`；下一轮选择与运行模型分开展示。累计 token 和 `last` token / `modelContextWindow` 分开计算，缺数据不估造容量。MCP/Skills/已安装插件/Hooks 与账户配额使用只读 RPC 和字段白名单，排除凭据、账户 ID、原始命令与原始配置。MCP 状态翻页完整读取；不执行 OAuth、远程插件安装或账户配置修改。

专用结构化时间线项覆盖子代理、搜索、查看/生成图片、审查、等待与压缩。搜索只允许无凭据 HTTP(S) 链接；本机图片走已鉴权文件接口，内联图片只允许有大小上限的栅格格式；未知项显示兼容说明而非直接转发完整原始对象。工具耗时和退出码是独立展示字段。

```text
HTTP Server
├── authController
├── healthController
└── websocketController

Application Services
├── ThreadService
├── TurnService
├── ApprovalService
├── ProjectService
└── ReplayService

Infrastructure
├── CodexProcessManager
├── JsonRpcTransport
├── EventBus
├── SessionStore
├── ConfigStore
└── Logger
```

### 6.1 EventBus

所有 app-server 通知先进入 Daemon 的事件归一化器，再发布给浏览器：

```ts
type ConsoleEvent = {
  eventId: string;       // 单调递增或 ULID
  threadId?: string;
  receivedAt: string;
  sourceMethod: string;
  payload: DomainEvent;
};
```

EventBus 保存有限大小的内存环形缓冲区，例如最近 2,000 个事件或 10 分钟，以便断线重放。事件不默认永久保存 Prompt 或完整输出，避免把敏感代码和凭据写进数据库。

### 6.2 会话状态

运行中的轮次首次收到终态事件时，Web 服务向已鉴权的浏览器广播 `task_stopped`，仅含线程 ID、轮次 ID、简短标题与完成、失败、暂停或中止状态。历史快照、轮询空闲状态及已安排自动重试的轮次不触发提醒。浏览器按站点保存开关，默认关闭。桌面通知通过 Web Locks、短期轮次 ID 列表与通知标签去重。没有浏览器权限或非安全上下文时显示页内提示。无需额外中转服务。

每个浏览器连接维护：

```text
authenticated
  -> subscribing(threadId)
  -> live(lastEventId)
  -> reconnecting
  -> resyncing(thread/read)
  -> live
```

重连时浏览器发送 `lastEventId`。若环形缓冲区仍覆盖该 ID，Daemon 只补发缺失事件；否则先执行 `thread/read`，发送完整 `thread/snapshot`，再切换到实时事件。前端 reducer 必须按 `eventId` 去重。

### 6.3 并发和请求路由

- 同一线程只允许一个活动 Turn；按钮在请求发送后立即进入 pending，防止重复点击。
- `turn/steer` 只允许发送到正在运行且状态支持 steering 的 Turn。
- 一个服务端审批请求只能被响应一次；重复响应返回幂等成功或明确的 `already_resolved`。
- 多个浏览器标签页可以观察同一线程，但第一版只允许一个控制连接写入，以避免手机和桌面同时发送造成竞态。观察连接仍可只读。

## 7. 密码登录和安全模型

用户要求只使用登录密码控制访问。这里的“只需要密码”表示不引入账号、OAuth、设备配对或第三方身份服务；仍然需要正确的会话、传输和浏览器安全措施。

### 7.1 初始化密码

首次启动如果没有密码哈希，Daemon 必须拒绝提供业务页面，只提供本机初始化命令：

```bash
codex-console password set
codex-console password change
```

密码规则：最少 12 个字符；不强制复杂字符，避免用户使用弱密码时产生错误安全感；CLI 通过隐藏输入读取。配置文件只保存 Argon2id 哈希和参数，不保存明文密码。

推荐参数：Argon2id、内存 64 MiB、迭代 3、并行度 1（实际参数应根据本机基准调整）。登录失败采用恒定时间比较，并对 IP/会话进行速率限制，例如 5 次/分钟，超过后逐步延迟。

### 7.2 HTTP 会话

- `POST /api/auth/login`：提交密码，成功后设置随机 256-bit HttpOnly、SameSite=Strict、Secure（HTTPS 时）Cookie。
- Daemon 只保存会话 token 的哈希、创建时间、最后访问时间和过期时间；进程重启后默认使旧会话失效。
- `POST /api/auth/logout`：撤销当前会话。
- `GET /api/auth/me`：返回登录状态和服务能力，不返回任何凭据。
- 默认会话有效期 7 天，滑动续期；可在配置中缩短。
- 登录响应不区分“用户不存在”和“密码错误”（本项目没有用户名），错误信息统一为“密码错误”。

### 7.3 WebSocket 认证

浏览器 WebSocket 使用同源 Cookie 完成认证，服务端必须：

1. 校验 Cookie 会话。
2. 校验 `Origin` 等于配置的 Web Origin；缺失或不匹配直接拒绝。
3. 限制单连接消息大小和消息频率。
4. 在连接建立后发送 `server/ready`，包含 Codex 版本和能力集。

不要把 session token 放在 URL query string，避免出现在访问日志、代理日志和浏览器历史中。

### 7.4 传输和暴露策略

- 默认 loopback；用户主动开放局域网时才监听 `0.0.0.0`。
- 生产环境使用 Caddy/Nginx 提供 HTTPS，或使用 Tailscale HTTPS；这不增加新的应用层登录方式，只保护传输。
- 永远不将 `codex app-server --listen ws://...` 直接暴露公网。
- 服务端健康检查 `/healthz` 不泄露项目路径、Codex token 或环境变量。
- 日志禁止写入登录密码、Cookie、Prompt 全文、环境变量、SSH 私钥和认证 token。

### 7.5 本机权限

- 使用普通 OS 用户运行 Daemon 和 Codex，禁止 root。
- 文件面板、上传、预览、目录操作、新线程和直接命令均允许访问 daemon 用户有权限访问的任意服务器路径，不设置应用层工作区白名单。已有路径先通过 `realpath` 规范化并验证类型；新文件和新目录只能在已规范化的父目录下创建。
- 默认 Codex 沙箱为 `workspace-write`，默认审批策略为 `on-request`。
- 新线程对话框使用一个目录选择器，可进入 daemon 用户有权读取的任意服务器目录并在当前位置新建文件夹；绝对路径直接使用，相对路径按 `CODEX_CWD` 解析。
- UI 的直接命令接口启动 `CODEX_CONSOLE_SHELL -c`，不经过 Codex 审批，可执行 daemon 用户有权执行的任意命令。目录字段默认当前线程目录，也可选择任意存在的服务器目录；Shell 后续可通过绝对路径或 `cd` 访问其他位置。单条命令限制为 10 分钟、1 MiB 输出，同时最多两条；中止操作终止整个命令进程组。

## 8. 浏览器协议

浏览器协议与 app-server 协议隔离。浏览器永远不传递任意 JSON-RPC 方法名，而是调用受限的业务动作。

### 8.1 HTTP API

```text
GET  /api/healthz
POST /api/auth/login
POST /api/auth/logout
GET  /api/auth/me

GET    /api/models
GET    /api/models?profile=api|official
GET    /api/profiles
POST   /api/profiles/official/login/start
POST   /api/models/custom
DELETE /api/models/custom

GET  /api/projects
POST /api/projects
PATCH /api/projects/:projectId

GET  /api/fs/list?path=
POST /api/fs/upload?path=&name=&mime=
POST /api/uploads?name=&mime=
POST /api/fs/directories
GET  /api/fs/server-directories?path=
POST /api/fs/server-directories
GET  /api/fs/content?path=
GET  /api/fs/raw?path=
POST /api/fs/video-preview?path=
GET  /api/fs/video-preview?path=
GET  /api/fs/word-preview?path=
GET  /api/fs/presentation-preview?path=
POST /api/commands
DELETE /api/commands/:commandId

GET  /api/threads?projectId=&cursor=
GET  /api/threads/:threadId
POST /api/threads
POST /api/threads/:threadId/resume
POST /api/threads/:threadId/fork
POST /api/threads/:threadId/continue
PATCH /api/threads/:threadId/permissions
POST /api/threads/:threadId/archive
```

所有接口返回统一结构：

```ts
type ApiResponse<T> =
  | { ok: true; data: T; requestId: string }
  | { ok: false; error: { code: string; message: string; retryable: boolean }; requestId: string };
```

预览文件流使用本机鉴权。`#page=N` 只在浏览器中用于定位 PDF 页码，传给文件接口和复制到剪贴板的都是不含页码片段的文件路径。PDF 阅读器默认适应宽度，支持连续滚动和缩放，按视口仅渲染附近页面；大画布改用可见分块，并按当前缩放和设备像素密度绘制。`.doc`、`.docx` 使用 LibreOffice Writer 转换，`.ppt`、`.pptx` 使用 Impress 输出静态幻灯片。两者共用本机临时配置、并发和转换时间限制，关闭宏和活动内容；Word 的自动链接更新也被关闭。下载接口返回原文件。

预览器使用 PDF.js 文字层支持原生选中和复制，文字层与画布共用页面坐标；不对图片做 OCR。桌面 `Ctrl + 滚轮` 使用连续比例并尽量保持鼠标下的内容位置，普通滚轮仍用于滚动。

Office 预览会在加载阅读器模块时并行请求转换。daemon 验证鉴权、文件路径、类型和可读权限后按源文件标识及修改时间合并同版本转换，并在转换结束后再次检查源版本。成功的结果只缓存在内存中，最长 15 分钟，最多 24 份且总计不超过 96 MiB；缓存命中不占用转换槽。

上传在读取请求体前校验会话。两个入口以流式方式写入目标目录下的私有临时文件，不设应用层文件大小上限；完整接收后才创建最终文件名，且不覆盖同名文件。浏览器按已发送字节显示进度，收到保存确认后才标记完成。空闲部署也会等待活动上传。

本地视频优先用浏览器直接播放；原文件和兼容版本均通过已鉴权的字节范围接口支持拖动进度。按需转换只接收已规范化且格式允许的本机文件，用 FFmpeg 固定解封装器，不访问网络。兼容结果最多缓存两份、15 分钟，转换期间不会自动部署重启。

### 8.2 WebSocket 客户端动作

```ts
type ClientAction =
  | { type: "subscribe_thread"; threadId: string; lastEventId?: string }
  | { type: "start_turn"; threadId: string; input: UserInput[]; settings?: TurnSettings }
  | { type: "steer_turn"; threadId: string; input: UserInput[] }
  | { type: "interrupt_turn"; threadId: string; turnId: string }
  | { type: "respond_request"; requestId: string; response: ServerRequestResponse };
```

服务端推送：

```ts
type ServerEvent =
  | { type: "thread_snapshot"; eventId: string; snapshot: ThreadSnapshot }
  | { type: "thread_event"; eventId: string; threadId: string; event: DomainEvent }
  | { type: "server_request"; eventId: string; request: PendingServerRequest }
  | { type: "server_ready"; codexVersion: string; capabilities: AdapterCapabilities }
  | { type: "server_unavailable"; reason: string; retryAt?: string }
  | { type: "error"; error: ConsoleError };
```

## 9. UI/UX 设计：接近 Codex App 的信息结构

目标是复用 Codex App 的工作流、信息层次和交互语义，而不是承诺复制桌面端像素。官方 App 的私有视觉细节不作为本项目的 API 依赖。页面必须优先支持“选线程 -> 看进度 -> 处理请求 -> 继续指令 -> 检查结果”。

### 9.1 桌面布局

```text
┌──────────────┬──────────────────────────────────────┬─────────────────┐
│ 线程/项目栏   │ 当前线程时间线                         │ 上下文/检查栏     │
│              │                                      │                 │
│ 搜索          │ 顶部：标题、状态、模型、用量、更多操作 │ Plan / Command   │
│ 项目切换      │                                      │ Changed files   │
│ 最近线程      │ 用户消息                             │ Diff            │
│ 归档线程      │ Agent 消息                            │ Files           │
│              │ Reasoning / Plan / Tool 卡片          │ Usage           │
│              │ 审批卡片                              │                 │
│              │ 底部固定 Composer                      │                 │
└──────────────┴──────────────────────────────────────┴─────────────────┘
```

- 左栏宽度 280-320px，可折叠；线程项显示标题、最近更新时间、运行状态点和未读标记。
- 中栏是唯一主阅读流，消息按 Turn 分组；用户输入、Agent 文本、Reasoning、命令、文件修改和审批保持时间顺序。
- 左右栏均可独立折叠并在本机浏览器中记住状态；右栏以 Tab 显示 Plan、Changed files、Diff、Files、直接 Shell 命令和 Usage。
- 顶部状态栏显示当前模型、推理强度、沙箱/审批模式、Token 用量和运行耗时。
- Composer 固定在中栏底部，支持多行输入、图片附件入口、发送/停止按钮和“追加到当前 Turn”状态。
- 下一轮执行设置以模型旁的紧凑按钮呈现，浮层编辑推理强度、服务速度与模式，收起后只显示摘要；不占输入框下方的独立行，浮层不改变 Composer 高度且支持点击外部/Escape 关闭。
- 每次进入线程在历史截取和首次折叠布局完成后瞬时定位最新消息；短时间观察内容尺寸以校正字体/初始快照布局，不持续跟随流式消息。用户滚轮、触摸、拖动、键盘导航或加载更早消息立即停止初始校正；同线程后续快照不重新初始化定位。

### 9.1.1 长对话阅读与回复预览

时间线按消息索引定位。首次打开及远距离跳转仅挂载目标附近的 96 个时间线项，前后翻页保留重叠区域。提问序号按完整快照计算，页面滚动时对已挂载的提问位置做二分查找。问答原文仍由快照保留。

最近三条最终回复、用户消息和执行过程不做正文预览折叠。其他超过 900 个字符或 18 行的最终回复只解析开头，最多 420 个字符、10 行。单条可查看全文，右下角可切换已渲染回复的展开模式，后续页面沿用该选择，切换会话重置。复制 Markdown 使用完整原文，折叠时的纯文本与富文本复制按需解析完整内容，不自动展开。

### 9.2 手机布局

手机端不把三栏硬缩到不可用，而是采用单主列 + 抽屉/底部 Sheet：

```text
┌──────────────────────┐
│ ☰ 线程标题     ⋯     │  顶部 App Bar
├──────────────────────┤
│ 状态/模型/用量        │  可横向滚动但不换行溢出
├──────────────────────┤
│                      │
│     时间线            │  主内容
│                      │
├──────────────────────┤
│ Plan Diff Files ...   │  横向滚动上下文 Tab
├──────────────────────┤
│ Composer              │  多行输入 + 发送/停止
└──────────────────────┘
```

- 左上角菜单打开项目/线程抽屉；抽屉中支持搜索、最近、运行中、归档筛选。
- Plan、Diff、Files、Usage 通过底部 Sheet 打开，不离开当前线程；Sheet 可下拉关闭。
- 审批和用户问题使用全宽、固定底部的高优先级卡片；按钮至少 44px 触控尺寸，危险动作使用明确的红色语义。
- 长命令、Diff 和 Reasoning 默认折叠，点击后展开；文本不得横向溢出，代码使用横向滚动容器。
- 流式回答期间保留滚动位置：用户向上阅读历史时不强制跳到底部；回到底部后才自动跟随新事件。
- 页面刷新后优先恢复上一次打开的线程和面板，不弹出营销或说明页。

### 9.3 视觉系统

- 使用中性深浅双色主题，强调色只用于状态和操作，不让界面成为单一色调。
- 8px 以下圆角，避免层层嵌套卡片；页面区域使用无框布局，卡片只用于重复的消息块、审批、Diff 文件项和模态内容。
- 使用 Lucide 图标表示发送、停止、展开、复制、回到末尾、搜索、设置等操作；图标按钮提供 tooltip/无障碍名称。
- 所有固定格式元素设置稳定尺寸：顶部栏、Composer、图标按钮、状态徽标和代码块不能因流式文字改变布局。
- 颜色不能作为唯一状态信号；运行、等待、成功、失败必须同时使用文字或图标。
- 必须支持键盘导航、屏幕阅读器标签、焦点可见和减少动画偏好。

### 9.4 核心组件

```text
AppShell
├── ProjectThreadDrawer
├── ThreadHeader
│   ├── ThreadStatus
│   ├── ModelBadge
│   └── ThreadActions
├── ConversationTimeline
│   ├── UserMessageBlock
│   ├── AgentMessageBlock
│   ├── ReasoningBlock
│   ├── PlanBlock
│   ├── CommandExecutionBlock
│   ├── FileChangeBlock
│   ├── McpToolBlock
│   └── ApprovalRequestCard
├── ContextPanel / MobileContextSheet
│   ├── PlanPanel
│   ├── ChangedFilesPanel
│   ├── DiffPanel
│   ├── FilePreviewPanel
│   └── UsagePanel
└── Composer
```

## 10. 前端状态模型

前端使用事件 reducer，不在组件中直接拼接字符串：

```ts
type ThreadStore = {
  connection: "offline" | "connecting" | "live" | "resyncing";
  selectedThreadId: string | null;
  threads: Record<string, ThreadSummary>;
  snapshots: Record<string, ThreadSnapshot>;
  pendingRequests: Record<string, PendingServerRequest>;
  lastEventId: string | null;
  composer: ComposerState;
};
```

Reducer 规则：

- `item/agentMessage/delta` 追加到对应 Item 的 buffer；收到 `item/completed` 后冻结该 Item。
- Turn/Thread 状态只能由带版本或有序事件推进，过期事件丢弃。
- 网络重连期间 Composer 可离线排队，但第一版只允许排队一条文本指令，并在发送前明确显示“待发送”。
- 服务器请求 pending 时禁止因页面重渲染丢失；刷新后通过 `thread/read` 重新发现仍未解决的请求。
- 所有服务端错误映射为稳定的本地化错误码，原始 JSON 仅在开发诊断面板可见。

## 11. 数据持久化

第一版只持久化控制面数据，建议 SQLite：

```text
settings
  key, value_json, updated_at

auth_sessions
  token_hash, created_at, last_seen_at, expires_at, revoked_at

projects
  id, name, canonical_path, enabled, default_settings_json, created_at, updated_at

ui_preferences
  key, value_json, updated_at
```

不复制完整 Codex Transcript。线程历史由 app-server 提供；仅在内存中保留有限事件环形缓冲区。若未来需要离线搜索，再以明确的“本地缓存开启”设置加入加密数据库，并提供清空功能。

SQLite 文件权限设为 `0600`，默认位置：

```text
Linux: $XDG_STATE_HOME/codex-console/state.db
macOS: ~/Library/Application Support/Codex Console/state.db
Windows: %LOCALAPPDATA%/Codex Console/state.db
```

## 12. 部署和运行

### 12.1 开发模式

```bash
pnpm install
pnpm codex:schema
pnpm dev
```

开发模式启动 Vite 和 Daemon，Vite 仅用于前端热更新；真正的 WebSocket 仍由 Daemon 提供。

### 12.2 生产模式

```bash
pnpm build
codex-console password set
codex-console start
```

Linux 使用 systemd：

```ini
[Unit]
Description=Codex Console
After=network.target codex-console-runtime.service
Wants=codex-console-runtime.service

[Service]
Environment=CODEX_CONSOLE_RUNTIME_DIR=%t/codex-console
Type=simple
User=%i
ExecStart=/usr/local/bin/codex-console start
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
# 不启用 PrivateTmp 或 ProtectSystem；外部 Turn 识别需要读取 /proc/<pid>/fd，
# Files 和命令窗口也按 daemon 用户自身权限访问服务器文件系统。

[Install]
WantedBy=default.target
```

使用专用普通用户运行服务，不要使用 root。应用的文件访问范围等同于该用户的操作系统权限。

### 12.3 手机访问

开发阶段：

1. Daemon 显式绑定局域网地址。
2. 手机和本机处于同一网络。
3. 浏览器访问 `http://<本机局域网地址>:8787`。

长期使用：通过 Tailscale 或 Caddy 提供 HTTPS。应用层仍只使用一个密码，不引入额外登录服务。

## 13. 可观测性和故障处理

### 13.1 健康状态

`/api/healthz` 返回：

```json
{
  "ok": true,
  "daemonVersion": "0.1.0",
  "codexVersion": "0.115.0",
  "appServer": "ready",
  "activeThreads": 2,
  "uptimeSeconds": 1234
}
```

不返回路径、环境变量、账号信息或 token。

### 13.2 状态分类

前端必须区分：

- `connecting`：尚未完成 WebSocket 握手；
- `offline`：网络断开，可重连；
- `codex_starting`：Daemon 正在拉起 app-server；
- `codex_unavailable`：进程退出或握手失败；
- `thread_loading`：正在读取线程历史；
- `turn_running`：Turn 运行中；
- `waiting_approval`：等待用户审批；
- `waiting_input`：等待用户问题回答；
- `completed`、`failed`、`interrupted`：Turn 终态。

错误界面必须给出恢复动作：重试连接、重启 app-server、重新读取线程、复制诊断 ID。

## 14. 测试策略

### 14.1 单元测试

- JSONL 分帧、JSON-RPC 请求响应关联和异常进程退出。
- 协议事件到领域事件的映射。
- EventBus 环形缓冲和重放边界。
- reducer 对重复、乱序和重连事件的处理。
- 任意服务器路径的规范化、文件类型检查和权限错误处理。
- Argon2id 密码校验、会话撤销、过期和速率限制。

### 14.2 集成测试

- 用真实 `codex app-server` 完成 initialize、thread/start、turn/start 和 turn/completed。
- 模拟命令审批、文件修改审批和用户问题，验证手机端响应能正确回写 JSON-RPC。
- app-server 被杀死后，Daemon 状态和浏览器提示正确转换，并验证自动重启退避。
- 浏览器断线、刷新和补发事件，不产生重复消息或重复 Turn。

### 14.3 Playwright E2E

至少覆盖 390x844（手机）、768x1024（平板）和 1440x900（桌面）：

1. 登录、错误密码、登出和过期会话。
2. 手机打开线程抽屉、选择线程、发送消息。
3. 流式 Agent 消息、Reasoning、命令、文件修改和 Plan 渲染。
4. 审批卡片在手机底部不遮挡 Composer，点击后状态更新。
5. 横向 Diff、长命令和长文件名不造成页面溢出。
6. 切换 Plan/Diff/Files/Usage Sheet 后返回时间线，滚动位置合理。
7. WebSocket 断开后自动重连和状态补齐。

### 14.4 协议兼容矩阵

每次 Codex 升级至少跑一遍真实协议冒烟测试，并记录：

```text
Codex version | schema generation | initialize | thread | turn | approvals | diff | result
```

发现方法或字段变化时，先在 `codex-adapter` 添加兼容分支，再更新 UI，不允许前端直接读取未经适配的新字段。

## 15. 分阶段交付

### Milestone 0：协议 Spike

- 建立 workspace 和 `codex-adapter`。
- 自动生成 TS/JSON Schema。
- 完成 app-server 启动、握手、线程读取和一个 Turn。
- 输出结构化调试日志。

验收：命令行脚本可以创建线程、发送 Prompt、打印完整事件序列。

### Milestone 1：Daemon MVP

- HTTP、密码登录、Session Cookie。
- WebSocket 鉴权和事件广播。
- 服务器路径规范化、线程列表、线程读取、发送/中断 Turn。
- systemd/本机启动脚本。

验收：同一局域网浏览器可登录并完成一次 Codex 任务。

### Milestone 2：Codex 风格 Web UI

- 三栏桌面布局、手机抽屉和底部 Sheet。
- 时间线、流式 Agent 消息、命令、文件变更、Reasoning、Plan。
- Composer、运行状态、用量和错误状态。

验收：手机 390px 宽度下主要流程无需横向缩放或桌面模式。

### Milestone 3：审批和可靠性

- 命令/文件/用户问题请求卡片。
- EventBus replay、thread/read resync、幂等响应。
- app-server 崩溃恢复和诊断页。

验收：手机可以在 Codex 等待期间完成审批或回答问题，断网恢复后不丢消息。

### Milestone 4：文件和定制能力

- 文件树、Diff、图片附件、通知。
- 项目级配置和可插拔面板。
- 可选 Capacitor 打包。

## 16. 关键设计决策记录

### ADR-001：使用 app-server，不使用终端抓取

选择结构化 JSON-RPC，因为它直接表达线程、Turn、Item、审批和文件变更；终端抓取会依赖渲染文本，难以可靠处理流式事件、折叠内容和版本升级。

### ADR-002：PWA 优先

个人使用场景下，PWA 可以同时覆盖 iOS、Android 和桌面浏览器，并让 UI 快速迭代。原生能力不足时再用 Capacitor 包装，不维护两套 UI。

### ADR-003：单密码而非账号系统

只有一个使用者，不需要用户名、注册、OAuth 或第三方身份服务。密码仍通过 Argon2id、HttpOnly Cookie、Origin 校验和速率限制实现完整会话安全。

### ADR-004：本地状态优先，Codex 为事实源

控制台只持久化项目配置、UI 偏好和会话元数据；对话历史和运行状态从 app-server 恢复，减少敏感数据复制和状态分叉。

### ADR-005：前端协议隔离

浏览器动作使用白名单 DTO，Codex 协议只存在于适配层。这样可以在不改 UI 的情况下适配不同 Codex CLI 版本，并避免浏览器获得任意 RPC 能力。

## 17. 第一批实现任务清单

- [ ] 初始化 pnpm workspace、TypeScript strict、ESLint、Prettier、Vitest、Playwright。
- [ ] 实现 `scripts/generate-codex-schema.mjs`，记录 Codex 版本和生成时间。
- [ ] 实现 JSONL transport、JSON-RPC correlation、CodexProcessManager。
- [ ] 实现 `initialize`、`thread/list`、`thread/read`、`thread/start`、`thread/resume`、`turn/start`、`turn/interrupt`。
- [ ] 实现 EventBus、事件 ID、环形缓冲和 resync。
- [ ] 实现 Argon2id 密码初始化、登录、HttpOnly Session Cookie、登出。
- [ ] 实现服务器路径 `realpath` 规范化和类型校验。
- [ ] 实现浏览器 WebSocket DTO、Origin 校验和请求频控。
- [ ] 实现桌面三栏/手机单列布局骨架。
- [ ] 实现消息、命令、文件、Plan、审批等时间线卡片。
- [ ] 为 390px、768px、1440px 视口建立 Playwright 基线截图和溢出检查。

## 18. 完成定义

第一版只有在以下条件全部满足时才算可用：

- Codex 和控制台均可作为本机服务长期运行，重启后能恢复。
- 未登录无法获取项目、线程或 WebSocket 数据。
- 手机可以完成“登录 -> 打开线程 -> 发送指令 -> 查看流式输出 -> 处理审批 -> 查看结果”的闭环。
- 断线重连不会重复消息、重复发送或丢失待处理审批。
- 默认不向公网暴露 app-server；日志和数据库不包含明文密码及 Codex token。
- 在手机、平板和桌面视口下没有横向溢出、遮挡或无法点击的主要控件。
- Codex 升级后，协议冒烟测试能够明确报告兼容或不兼容，而不是静默产生错误状态。

### 会话置顶、附件与文件写入

- POST /api/threads/:threadId/pin 保存有序线程 ID，最近列表首页补齐分页外的置顶会话。用户消息同时从发送草稿和 Codex 历史记录还原附件，浏览器通过鉴权文件接口读取本地内容。
- POST /api/fs/operate 在规范化父目录中创建文件、确认删除或执行 ZIP 操作。ZIP 由本机 Python 3.8+ 子进程处理，解压到新目录，拒绝路径穿越与符号链接，最多 10 万项、总展开大小不超过 16 GiB 和剩余空间。
- POST /api/fs/save 核对读取时的 SHA-256 版本，同目录写入临时文件后替换目标。版本冲突保留浏览器草稿。
- /api/fs/operate 兼容单文件调用。compress 和 move 接受同一父目录内的 names，最多 1000 个不重复的条目。压缩清单从标准输入传给本地进程，在同目录完成临时 ZIP 后用硬链接发布，防止覆盖。目录内的链接和特殊文件计入 skipped。移动前验证目标、同名冲突、设备及目录包含关系。批量删除逐项确认规范路径、类型和修改时间。移动和删除在全部预检通过后依次执行，系统错误可能导致部分完成。

### 可选设备中台

[设备中台](CONSOLE_HUB.md)从受控配置读取设备 ID、回环端口和 SSH 用户 UID，转发前核对 Linux 监听者。浏览器通过 /devices/{id}/ 加载中台自带的 WebApp 构建，以带设备 ID 的 API 和 WebSocket 路径访问相应 daemon。线程选择、默认执行参数和模型偏好按设备隔离。中台入口和现有直连入口可并行使用。
