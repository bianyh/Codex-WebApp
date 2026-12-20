# 给 Codex 的配置手册

本文件供另一个 Codex 在一台新机器上配置 Codex WebApp 时阅读和执行。目标是完成“本机 Codex + 本机 daemon + 手机浏览器”的部署，而不是把项目改造成云端服务。

执行任何写入、安装或服务重启前，先阅读仓库根目录的 `AGENTS.md` 和 `README.md`。不要输出实际密码、会话 Cookie、Token、SSH 密钥、代理凭据或 Codex 登录状态内容。

## 1. 识别环境

记录当前仓库的绝对路径和当前用户，但不要把它们写死到源代码中：

```bash
pwd
id -un
uname -srm
node --version
npm --version
codex --version
command -v node
command -v codex
```

Windows 使用 PowerShell 的 `Get-Location`、`whoami`、`Get-Command node,npm.cmd,codex.cmd,codex.exe -ErrorAction SilentlyContinue` 检查本机安装。按实际找到的可执行文件检查版本，运行 npm 命令时可用 `npm.cmd`。Windows 原生部署跳过 Linux 的 systemd、`/proc`、ss、chmod 和第 8 节的空闲部署命令，按第 6b 节执行。

项目要求 Node.js 22.13+。如果 `node` 或 `codex` 不存在，先停止并告诉用户需要安装对应工具；不要自动下载未知来源的二进制文件。若 Node/Codex 由 Volta、nvm 或其他版本管理器提供，记下后台服务需要使用的绝对路径。需要预览 Word 或 PowerPoint 时，检查 daemon 用户是否能运行本机 LibreOffice Writer 或 Impress；不需要对应预览时可不安装。

确认 Codex CLI 已由当前用户完成登录。只检查命令的退出状态或版本信息，不读取、复制或打印 `~/.codex`、API key、Token 等认证文件。如果 Codex 未登录，要求用户先在本机完成官方登录流程。

## 2. 检查已有部署

Windows 可先通过以下命令检查计划任务、监听端口和当前任务。若使用了其他端口请替换 8787。

```powershell
Get-ScheduledTask -TaskName "CodexConsole*" -ErrorAction SilentlyContinue
Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue
Invoke-RestMethod http://127.0.0.1:8787/api/healthz -TimeoutSec 3
```

Linux 先检查已有服务、监听端口和当前任务。

```bash
systemctl --user status codex-console.service codex-console-runtime.service --no-pager
ss -ltnp | rg ':8787\b' || true
curl -sS --max-time 3 http://127.0.0.1:8787/api/healthz || true
```

如果已有 `codex-console.service`，先确认它的 `WorkingDirectory`、`CODEX_CONSOLE_DATA_DIR` 和构建版本。不要因为配置文档被重新读取就直接重启服务。

如果健康接口显示 `activeThreads` 大于 0，或界面/日志表明 Codex 正在执行重要 Turn：

- 可以继续做只读检查和编辑文档；
- 不要执行 `systemctl --user restart`、杀掉 app-server 或覆盖状态目录；
- 等待 Turn 完成，或让用户明确确认中止/重启。

## 3. 安装、构建和测试

在仓库根目录执行：

```bash
npm install
npm run build
npm test
npm audit --omit=dev
```

任何一步失败都要保留错误摘要并先修复或向用户报告，不要启动一个未构建成功的生产服务。`npm run build` 会生成 `dist/web` 和 `apps/daemon/dist`；这些构建产物不提交到 Git。

## 4. 设置登录密码

密码由 daemon 使用 Argon2id 哈希保存到 `CODEX_CONSOLE_DATA_DIR`。让用户在本机交互式设置至少 12 个字符的密码：

```bash
npm run start -- password set
```

如果后台服务要使用非默认数据目录，设置密码时必须使用同一个环境变量：

```bash
CODEX_CONSOLE_DATA_DIR="$HOME/.local/state/codex-console" \
  npm run start -- password set
```

不要替用户生成、猜测、回显或记录密码，不要把密码作为命令行参数写进 shell 历史。更换密码使用 `password change`。

## 5. 选择默认目录和监听地址

根据用户意图设置：

- `CODEX_CWD`：新线程、Files 面板的默认目录和所有相对路径的解析基准，必须是实际存在的本机目录。目录选择器和 Files 面板可以进入 daemon 用户有权限访问的任意路径。
- `CODEX_CONSOLE_HOST`：默认 `127.0.0.1`。手机访问时通常设为 `0.0.0.0`，但这会开放到所有网卡，必须配合局域网/VPN/HTTPS 安全措施。
- `CODEX_CONSOLE_PORT`：默认 `8787`。端口冲突时先告诉用户并选择新端口，不要杀掉未知进程。
- `CODEX_COMMAND`：Codex 不在 `PATH` 时填写绝对可执行文件路径。
- `CODEX_OFFICIAL_PROXY_URL`：官方账号 Profile 使用的 HTTP 代理地址，例如本机 Clash HTTP 监听地址。此变量只传给官方 Codex app-server，API Profile 沿用现有网络设置。
- `CODEX_OFFICIAL_HOME`：可选，官方账号专用的 Codex 数据目录。默认位于 `CODEX_CONSOLE_DATA_DIR/profiles/official/codex-home`，目录在仓库之外。
- `CODEX_AGY_COMMAND` / `CODEX_AGY_ENABLED`：可选，用于接入本机 Google Antigravity（`agy acp --stdio`）。本机 `PATH` 中检测到 `agy` 时自动启用；未安装或设为 `CODEX_AGY_ENABLED=0` 时完全不启动、也不显示对应 UI，不影响原有 Codex 功能。使用前需先在终端完成 `agy login`。
- `CODEX_DSH_COMMAND` / `CODEX_DSH_ENABLED`：可选，用于接入本机 DeepSeek Harness（`dsh --profile acp`）。自动检测 `PATH` 中的 `dsh` 或 Windows 桌面版内置 `dsh.cmd`（直启 `DeepSeek Harness.exe`，不经 `cmd.exe`）；未安装或设为 `CODEX_DSH_ENABLED=0` 时完全不启用，不影响原有 Codex 功能。
- `CODEX_CONSOLE_SHELL`：命令窗口使用的 Shell，Linux/macOS 默认取 `$SHELL` 或 `/bin/bash`，Windows 默认为 `powershell.exe`（也支持 `pwsh.exe`、`cmd.exe` 或 Git Bash）。该窗口可绕过 Codex 审批执行 daemon 用户有权执行的任意命令，应只在受信网络中启用服务。
- `CODEX_CONSOLE_LIBREOFFICE`：可选，Word 和 PowerPoint 预览使用的可执行文件（Linux/macOS 默认 `libreoffice`，Windows 默认 `soffice`）；不在服务的 `PATH` 时设置绝对路径。
- `CODEX_CONSOLE_ORIGIN`：使用固定域名或反向代理时填写完整 Origin，例如 `https://codex.example.com`。

快速前台验证可以这样运行：

```bash
CODEX_CWD=/path/to/default-project \
CODEX_CONSOLE_HOST=0.0.0.0 \
CODEX_CONSOLE_PORT=8787 \
CODEX_COMMAND=codex \
npm run start
```

验证完成后用 `Ctrl-C` 停止前台进程，再选择是否安装后台服务。不要在同一个端口启动第二个 daemon。

## 6. 安装用户级 systemd 服务（Linux）

`deploy/codex-console.service` 是模板，不是跨机器即用的二进制安装器。它默认假设仓库位于 `~/Codex-WebApp`，且 `node`、`codex` 位于 `PATH`。其他情况应在仓库之外创建环境覆盖文件，不要把本机绝对路径写回仓库：

```bash
mkdir -p "$HOME/.config/codex-console"
${EDITOR:-vi} "$HOME/.config/codex-console/environment"
chmod 600 "$HOME/.config/codex-console/environment"
```

至少设置实际的 `CODEX_CONSOLE_REPO`、`CODEX_NODE`、`CODEX_CWD` 和 `CODEX_COMMAND`；手机访问时设置 `CODEX_CONSOLE_HOST=0.0.0.0`。`CODEX_NODE` 和 `CODEX_COMMAND` 在使用 Volta、nvm 或其他版本管理器时应填写绝对路径。需要在 WebApp 登录官方账号时，设置 `CODEX_OFFICIAL_PROXY_URL` 指向可访问官方认证服务的本机 HTTP 代理；登录码由 WebApp 调用官方 app-server 取得。

```bash
mkdir -p "$HOME/.config/systemd/user"
install -m 600 "$PWD"/deploy/codex-console{,-runtime}.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now codex-console-runtime.service codex-console.service
```

首次安装同时启用两个单元。已有单服务安装请使用第 8 节空闲部署流程，避免新旧进程同时持有会话。两个单元共享环境文件，`CODEX_CONSOLE_RUNTIME_DIR` 默认由模板指向同一私有运行目录。运行服务拥有该目录，Web 只连接套接字。不要添加会联动停止运行服务的依赖。健康接口中的 `runtimeConnected` 应为 true，完整部署后 `runtimeRevision` 应与 `buildRevision` 一致。

Web 单元单独重启时，Codex 继续执行，浏览器会重连。Web 的上传、视频转换和直接 Shell 命令仍可能受影响。停止运行服务会中断 Codex 任务，清空内存审批与队列。部署前检查两个单元和全部活动计数。

服务单元必须保持以下安全前提：

- `NoNewPrivileges=true` 和 `UMask=0077` 可以保留；
- 不要添加 `PrivateTmp=true` 或 `ProtectSystem=true`，因为外部 Turn 识别需要读取同一用户的 `/proc/<pid>/fd` rollout 链接；
- `codex app-server` 只通过 stdio 启动，不配置公网监听参数；
- 服务重启前再次检查活动 Turn。

用户服务单元必须复制到用户配置目录，不要链接到可能延迟挂载的数据盘。仓库位于独立挂载点时，在机器本地单元的 `[Unit]` 中加入 `RequiresMountsFor=/actual/repository/path`；模板启动前也会等待 Node 和构建文件就绪。机器路径不能提交到仓库。

启用后检查：

```bash
systemctl --user status codex-console.service codex-console-runtime.service --no-pager
curl -sS http://127.0.0.1:8787/api/healthz
journalctl --user -u codex-console.service -n 80 --no-pager
```

如果用户要求退出 SSH/桌面会话后仍运行，可以询问并执行：

```bash
loginctl enable-linger "$USER"
```

如果服务无法启动，先查看 `systemctl --user status` 和日志，重点检查 Node 路径、工作目录、端口和 `CODEX_COMMAND`，不要删除状态目录。

## 6b. Windows 本机后台运行与登录自启

Windows 10/11 支持原生运行（无需 WSL），Web 与运行服务之间通过基于 `CODEX_CONSOLE_RUNTIME_DIR` 派生的本机私有命名管道（Named Pipes）通信，并支持直接启动 npm 安装的 `codex.cmd` 或独立 `codex.exe`。

将机器相关配置写在仓库外的 `%USERPROFILE%\.config\codex-console\environment`（与 Linux 相同的 `KEY=VALUE` 格式），然后使用 `deploy/windows/` 下的 PowerShell 脚本管理后台进程：

```powershell
# 同时启动 runtime 与 Web 后台进程（日志位于 ~/.local/state/codex-console/logs）
powershell -ExecutionPolicy Bypass -File .\deploy\windows\start-codex-console.ps1

# 仅停止 Web（不中断正在执行的 Codex 任务）
powershell -ExecutionPolicy Bypass -File .\deploy\windows\stop-codex-console.ps1

# 同时停止 Web 与 runtime
powershell -ExecutionPolicy Bypass -File .\deploy\windows\stop-codex-console.ps1 -IncludeRuntime
```

如需登录桌面时自动启动，使用带实例标识的两项用户计划任务。手动后台启动与计划任务二选一。

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\windows\install-tasks.ps1 -StartNow
```

检查健康接口：

```powershell
Invoke-RestMethod http://127.0.0.1:8787/api/healthz
```

启动和停止都使用相同的环境文件，配置使用绝对路径。脚本只管理本实例启动的进程。实例之间分开设置数据目录和端口。Windows 管道连接需要同一用户的私有密钥，位于 `%USERPROFILE%\.local\state\codex-console\pipe-keys`，运行服务启动时自动更换。不要共享用户配置、数据或密钥目录。

Windows 升级前检查活动任务和审批、队列、命令、上传等计数。确认空闲后才停止运行服务，构建并测试后再按原方式启动。确认健康接口 `runtimeConnected` 为 true 且 `appServer` 为 ready。

外部 Codex CLI 窗口的 Turn 自动发现依赖 Linux `/proc/<pid>/fd`，在 Windows 上自动降级关闭；通过 Codex WebApp 发起和管理的会话、审批、排队、文件预览和直接命令窗口均可正常使用。

## 7. 输出访问信息

部署完成后报告以下信息：

1. 服务监听地址和端口。
2. 本机访问地址，例如 `http://127.0.0.1:8787`。
3. 局域网地址（仅在用户明确启用了局域网监听时），可用 `hostname -I` 获取。
4. 登录密码由用户在第 4 步自行设置，不在输出中显示。
5. systemd 服务状态、健康接口结果和测试结果。

提醒用户：局域网 HTTP 不加密，公网使用必须经过 Tailscale/VPN 或 HTTPS 反向代理；手机访问不了时先检查防火墙、网卡地址和网络隔离。

## 8. 升级和维护

先确认官方稳定版本。对于正在运行的服务，先把新版 CLI 安装到独立的版本目录，不要原地覆盖当前 `CODEX_COMMAND`。用新版实际可执行文件生成协议和执行冒烟测试：

```bash
CODEX_COMMAND=/absolute/path/to/new/codex npm run codex:schema
npm run build
npm test
CODEX_COMMAND=/absolute/path/to/new/codex npm run codex:smoke
```

上线时按下面的空闲部署流程一起切换 daemon 和 Codex；旧二进制保持可用，以便回滚。在 Linux 上如果 Codex 提示 bubblewrap 或用户命名空间不可用，文本冒烟通过不代表能执行沙箱命令。先验证旧版是否同样受影响，不要为通过测试静默放宽沙箱或修改系统安全策略。

若升级后出现协议未知事件或模型列表错误，保留日志中的方法名和 Codex 版本，阅读 `docs/TECHNICAL_DESIGN.md` 的协议适配章节；不要把完整提示词、文件内容或认证信息粘贴到公开 issue。

### 等待空闲后自动部署

仅前端修复可先运行 `CODEX_CONSOLE_BUILD_DIR=/validated/staged/build npm run deploy:web`，避免中断活动对话。脚本要求源码/构建指纹匹配且 staged daemon 与运行 release 的 daemon 字节完全一致；只添加新静态资产、原子替换 `index.html`，保留旧 hash 资产并备份旧入口，验证实际 HTTP 的 HTML/JS/CSS 和服务 PID 未变化。改变 daemon、服务工作者或现有同名资产时拒绝热发布，必须走下面的空闲完整部署。前端发布结果写到机器本地 deployment 目录的 `web-result.json`；健康接口 `buildRevision` 仍描述运行 daemon，之后可空闲切换完整 release 统一版本。

有活动任务时不能覆盖运行中的构建文件或立即重启。先创建仓库外的独立构建目录，设置 `CODEX_CONSOLE_BUILD_DIR` 后执行 `npm run build`、`npm test` 和 `npm run test:e2e`。验证通过并提交后，以当前用户的独立 `systemd-run --user` 服务执行 `npm run deploy:when-idle`，传入同一个构建目录；可设置 `CODEX_CONSOLE_EXPECTED_VERSION` 验证实际 Codex 版本。

一起升级 CLI 时，向同一个后台任务提供 `CODEX_CONSOLE_DEPLOY_CODEX_COMMAND`（新版可执行文件的绝对路径）和 `CODEX_CONSOLE_EXPECTED_VERSION`（如 `0.170.0`）。脚本准备 release 和实际切换前都会检查文件与版本；只有空闲时才写入服务的 `CODEX_COMMAND`。如新服务未通过健康校验，会恢复原配置及原 Codex 路径。

脚本准备独立 release 后，每 5 秒检查健康接口，连续 6 次确认空闲才切换两个自启动单元，先启动运行服务，再启动 Web 并验证连接。无法读取健康状态、Codex 未就绪、活动对话未结束时继续等待。新服务健康接口还提供命令、排队消息、审批和 Turn 操作计数，部署会一并等待这些工作结束。首次从旧服务升级时只拥有旧健康接口的对话计数，安排部署期间不要新开命令或新发消息。

已验证版本保存于 `~/.local/state/codex-console/deployment/releases`，当前版本由 `current` 链接指向。配置备份和部署结果也保存在此目录，权限限制为当前用户；不会保存密码明文。重启后健康检查失败会恢复原服务配置。此脚本不提交或推送代码，也不修改 Codex 凭据。

若用户只要求部署、未要求 Git 提交，可显式设置 `CODEX_CONSOLE_DEPLOY_SNAPSHOT=1`，部署已验证的工作树快照。仓库外构建自动生成 `build-manifest.json`，记录源码指纹、构建产物指纹和基础提交；部署前验证两类指纹一致，源码或产物变动必须重新构建和验证。线上版本格式为 `<baseRevision>-snapshot-<sourceFingerprint>`，不会将未提交版本伪装为 Git HEAD。快照一旦复制为独立 release，等待期间不依赖后续工作树修改。仍需通过连续空闲检查和新版本健康验证；压缩期间计入 `turnOperations`，不抢占重启。

## 必须向用户确认的情况

遇到以下情况，Codex 不得自行做出扩大权限或中断工作的决定：

- Codex CLI 未安装或未登录；
- 需要用户提供、修改或迁移密码/Token；
- 端口已被其他进程占用；
- 当前存在重要或不明确的活动 Turn；
- 需要开放防火墙、绑定公网地址、配置域名或申请 TLS 证书；
- 需要删除状态、上传文件、日志或其他用户数据。
