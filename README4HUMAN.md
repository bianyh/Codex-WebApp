# Codex WebApp: Human Setup Guide

[English project README](README.md) | [简体中文项目说明](README.zh-CN.md)

This document contains the manual installation, configuration, deployment, security, upgrade, and troubleshooting information for people who want to operate Codex WebApp themselves. For the shorter project overview and the recommended Codex configuration prompt, see the main [README](README.md).

## Overview

Codex WebApp is a self-hosted mobile console. Codex runs on the local machine, while a phone or desktop browser connects to the local `codex-console` daemon. A separate runtime owns the official `codex app-server` processes and communicates with Web over private Unix sockets on Linux/macOS or private local named pipes on Windows.

```text
Phone / desktop browser
              | HTTP + WebSocket
              v
codex-console Web
          | private Unix sockets / Windows named pipes
          v
codex-console-runtime
              | stdin/stdout JSONL
              v
official codex app-server -> local projects and tools
```

> This project is unofficial and is not affiliated with or endorsed by OpenAI.

## Requirements

- Linux, macOS, or Windows 10/11. Linux uses user-level systemd services and native Windows uses the PowerShell scripts under `deploy/windows/`.
- Node.js 22.13 or newer and npm 10 or newer.
- The official Codex CLI installed and logged in for the same user that runs the daemon.
- Git.
- Optional: LibreOffice Writer for `.doc` and `.docx` previews, and LibreOffice Impress for `.ppt` and `.pptx` previews. PDF previews do not require LibreOffice.
- Optional: FFmpeg with H.264 (`libx264`) and AAC encoders for video compatibility playback. Native browser playback does not require FFmpeg.
- A network path from your phone to the server: local LAN, Tailscale, VPN, or an HTTPS reverse proxy.

## Manual Installation

From the repository root:

```bash
npm install
npm run build
npm run start -- password set
npm run start
```

The password is stored as an Argon2id hash. It must contain at least 12 characters. Do not put it in shell history, `.env`, Git, logs, or a service file.

By default the daemon listens only on `http://127.0.0.1:8787`. To access it from a phone on the LAN:

```bash
CODEX_CONSOLE_HOST=0.0.0.0 npm run start
```

Open the server's LAN address on the phone, for example `http://192.168.1.20:8787`. Use `hostname -I` to inspect local addresses when needed.

### Desktop notifications

Open **Settings → Task alerts (设置 → 任务提醒)**, enable the switch, grant browser permission and click **测试提醒**. Keep one signed-in tab connected. Notifications include a short conversation title that may be visible on the lock screen. This preference is off by default and applies to this browser and site only.

Use HTTPS or localhost for [desktop notifications](https://developer.mozilla.org/en-US/docs/Web/API/Notification/requestPermission_static). Plain HTTP on a LAN IP and browsers without permission get in-page alerts. If you already have SSH access, you can run `ssh -N -L 127.0.0.1:8787:127.0.0.1:8787 user@server` on your computer and open `http://localhost:8787` with the default server port and origin settings. If the test is silent, check browser and OS notification permissions and Do Not Disturb.

For development, run the Vite frontend and daemon together:

```bash
npm run dev
```

Vite uses `http://127.0.0.1:5173` and proxies API/WebSocket traffic to port `8787`.

## Configuration

Configuration is supplied through environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `CODEX_CONSOLE_HOST` | `127.0.0.1` | HTTP bind address. Use `0.0.0.0` only when LAN/VPN/HTTPS access is intentional. |
| `CODEX_CONSOLE_PORT` | `8787` | HTTP and WebSocket port. |
| `CODEX_CONSOLE_ORIGIN` | empty | When set, only the exact browser Origin is accepted. |
| `CODEX_CONSOLE_DATA_DIR` | `~/.local/state/codex-console` | Password hash, session state, and uploaded attachments. |
| `CODEX_CWD` | daemon startup directory | Default working directory for new threads and Codex. |
| `CODEX_COMMAND` | `codex` | Codex executable. Use an absolute path with version managers. |
| `CODEX_OFFICIAL_PROXY_URL` | unset | HTTP proxy for the isolated official ChatGPT Codex profile, such as a local Clash HTTP proxy. It is passed only to that Codex process. |
| `CODEX_OFFICIAL_HOME` | `$CODEX_CONSOLE_DATA_DIR/profiles/official/codex-home` | Optional isolated Codex data directory for official-account login and threads. Keep it outside the repository. |
| `CODEX_CONSOLE_SHELL` | `$SHELL` or `/bin/bash` (`powershell.exe` on Windows) | Shell executable used by the direct command window. Supports POSIX shells (`-c`), PowerShell/`pwsh`, and `cmd.exe`. |
| `CODEX_CONSOLE_LIBREOFFICE` | `libreoffice` (`soffice` on Windows) | Optional LibreOffice executable used for Word and PowerPoint previews; use its absolute path if it is not on the daemon's `PATH`. |
| `CODEX_CONSOLE_FFMPEG` | `ffmpeg` | Optional FFmpeg executable used for video compatibility playback. |
| `CODEX_CONSOLE_SESSION_DAYS` | `7` | Session lifetime in days. |
| `LOG_LEVEL` | `info` | Fastify log level. |

Example:

```bash
CODEX_CWD=/srv/projects/demo \
CODEX_CONSOLE_HOST=0.0.0.0 \
CODEX_CONSOLE_PORT=8787 \
npm run start
```

The new-thread dialog and Files panel can navigate to any server path available to the daemon's operating-system user. Absolute paths are used directly, and relative paths are resolved from `CODEX_CWD`. The Files panel can upload files, create directories, preview or download files, and copy server-side absolute paths anywhere that user has permission. Files panel and chat uploads show byte-based progress and stream to disk without an application-level file size cap. Available storage, reverse proxy limits/timeouts, and Codex provider limits may still apply. Text previews are limited to 5 MiB, and each message can include up to eight attachments.

PDF links such as `report.pdf#page=5` open at page 5. Scroll up or down to browse pages continuously. Use `−` and `+`, or hold Ctrl while scrolling over the document to zoom continuously around the pointer. Click the percentage to fit the width again. The viewer redraws visible content at the new scale instead of stretching the old bitmap.

Open a video from Files or a conversation link to play it in the preview. Browser-supported files, typically MP4 or WebM with supported codecs, play directly and can seek without downloading the whole file first. If the browser cannot decode the original, choose **兼容播放** to generate a temporary H.264/AAC MP4 locally with FFmpeg (up to 720p, one conversion at a time, with a three-minute timeout). The download button always returns the original.

Word and PowerPoint share the viewer and convert to PDF locally. The first conversion runs while the PDF reader loads; simultaneous requests for the same unchanged file share the conversion. Reopening an unchanged file can reuse a result held in server memory for up to 15 minutes, with no preview cache written to disk. Input is limited to 25 MiB, the result to 50 MiB and conversion to 25 seconds. Text retained in the preview can be selected and copied; text inside images is not recognized. Available server fonts can affect layout. PowerPoint previews are static; animations, transitions, and embedded audio/video do not play. The download button still returns the original file.

### Custom models and providers

The Settings dialog can store additional model identifiers that are not returned by the installed Codex version's `model/list` response. Custom entries are saved in the daemon state outside the repository and appear in the default-model, new-thread, and composer selectors on every device.

The WebApp stores only the model identifier and an optional display name. It passes the identifier unchanged through the local app-server's `thread/start` and `turn/start` requests. Configure third-party API base URLs, providers, and credentials in the local Codex CLI configuration supported by your installed Codex version. Do not enter API keys in the model-name field or store them in WebApp state. A custom name does not make an unsupported provider available by itself; the local Codex configuration must already be able to resolve it.

New threads can use either the existing API profile or a separate official ChatGPT profile. Set `CODEX_OFFICIAL_PROXY_URL` in the service environment to a local HTTP proxy that can reach the official authentication service, then start device-code login from the new-thread dialog. The official profile receives its own `CODEX_HOME` under the daemon data directory by default. It does not read API keys or base URLs inherited from the service environment, and its proxy settings do not alter the existing API profile. Existing API threads remain assigned to the API profile.

To continue a conversation under the other profile, select the account badge above the messages or open the thread actions menu. Choose all turns or the last 1, 10, or 30 turns, then select a target model. The app creates a separate thread in the same directory and keeps the original thread intact. Only the text of questions and visible final answers carries over. Reattach any files or images you need. Tool logs, goals, and queued instructions stay in the original thread. When you send a message, the selected history becomes context for the new provider. Check it for sensitive information first.

### Changing permissions in an existing conversation

Open **线程操作 → 会话权限** or **执行设置 → 会话权限** in the composer. Pick a sandbox mode and an approval policy, then select **保存权限**. Changes apply to future turns in this thread, including queued messages. The same thread ID, account, working directory and history are retained. Full access allows Codex to use the operating system user's filesystem and network access. The “never” policy disables requests for extra permission and can make restricted operations fail. These settings only govern Codex. The file panel and direct shell window run using the daemon's own permissions.


### Workspace commands

The right context sidebar includes a direct shell-command window. Its directory field defaults to the current thread directory, but you may enter any existing directory on the server that the daemon's operating-system user can access. It invokes `CODEX_CONSOLE_SHELL -c <command>` and supports any command available to that user, including pipes, redirection, command chaining, scripts, network clients, and mutating commands. These commands do not pass through Codex and do not use the Codex approval flow.

This is a non-interactive shell rather than a PTY: programs that require terminal input, full-screen rendering, or password prompts may not work. Each command has a 10-minute timeout and a combined 1 MiB output limit, with at most two commands running concurrently. The UI can terminate the command's process group.

The daemon canonicalizes selected paths and verifies their type, but it does not enforce an application-level workspace boundary. The command window and Files panel can access anything permitted to the daemon's OS user. Treat access to Codex WebApp as equivalent to filesystem and shell access to that account.

## Background Service on Linux

The Web and runtime templates in `deploy/` assume the checkout is `~/Codex-WebApp` and that `node` and `codex` are in `PATH`. For any other installation, keep machine-specific values outside Git in `~/.config/codex-console/environment`:

```bash
mkdir -p ~/.config/codex-console
${EDITOR:-vi} ~/.config/codex-console/environment
chmod 600 ~/.config/codex-console/environment
```

At minimum, set `CODEX_CONSOLE_REPO`, `CODEX_NODE`, `CODEX_CWD`, and `CODEX_COMMAND` to values valid on the machine. Set `CODEX_CONSOLE_HOST=0.0.0.0` only when phone access is needed.

For a new installation, install and start both services. For a running installation, use the idle deployment procedure in [CODEX_SETUP.md](docs/CODEX_SETUP.md) so the old owner releases both profiles before migration.

```bash
mkdir -p ~/.config/systemd/user
install -m 600 "$PWD"/deploy/codex-console{,-runtime}.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now codex-console-runtime.service codex-console.service
```

Useful commands:

```bash
systemctl --user status codex-console-runtime.service codex-console.service
journalctl --user -u codex-console.service -f
systemctl --user stop codex-console.service
systemctl --user restart codex-console.service
```

The service uses `Restart=always`. Authentication state is normally stored in `~/.local/state/codex-console`. To keep a user service running after logout, enable linger if appropriate:

```bash
loginctl enable-linger "$USER"
```

Restarting only `codex-console.service` leaves Codex and its tools running. Web reconnects to `codex-console-runtime.service`, restores approvals and dispatches waiting instructions once their thread is idle. Direct shell commands and uploads belong to Web and can be interrupted. Check that `/api/healthz` reports `runtimeConnected: true` before relying on a new installation.

Wait until all tasks and pending requests finish before stopping or upgrading the runtime. Stopping it interrupts active Codex work and clears in-memory queues. Both services use the same environment file. In standalone Linux runs, `npm run start` launches or reuses a detached runtime in the data directory. For manual supervision set the same private `CODEX_CONSOLE_RUNTIME_DIR` for both processes and start `node apps/daemon/dist/runtime.js` before Web. Only one Web instance should attach to a given runtime.

The external Turn detector reads rollout links through `/proc/<pid>/fd` for the same user. Do not add systemd options such as `PrivateTmp=true` or `ProtectSystem=true`, which create an isolated mount namespace and break that detection.

Copy both units into the user configuration directory: do not symlink it to a repository on a late-mounted disk. For a checkout on a separate mount, add a machine-local `RequiresMountsFor=/actual/repository/path` dependency to `[Unit]`. The template waits for the configured Node executable and built daemon before starting.

## Background Service on Windows

Native Windows runs the same two-process architecture (`codex-console-runtime` + `codex-console` Web) connected over per-user local Windows named pipes derived from `CODEX_CONSOLE_RUNTIME_DIR`.

Keep machine-specific overrides outside Git in `%USERPROFILE%\.config\codex-console\environment` using the same `KEY=VALUE` format (for example `CODEX_CONSOLE_REPO`, `CODEX_CWD`, `CODEX_COMMAND`, `CODEX_CONSOLE_HOST`, `CODEX_CONSOLE_SHELL`, and `CODEX_OFFICIAL_PROXY_URL`).

Use absolute paths in the environment file. If you override the data directory, use that same directory when setting the password. From PowerShell in the repository root, load the configuration in a separate shell for password setup.

```powershell
. .\deploy\windows\load-environment.ps1
$cfg = Import-CodexConsoleEnvironment
& $cfg.NodeExe (Join-Path $cfg.RepoRoot "apps\daemon\dist\index.js") password set
```

Run the following commands in a fresh PowerShell session. Keep the data directory, runtime directory and user profile private. The runtime rotates separate pipe keys in `%USERPROFILE%\.local\state\codex-console\pipe-keys` at startup. Both processes must run as the same user. Use a separate port and data directory for each installation.

Check `/api/healthz` before stopping the runtime. Wait for all turns, approvals and queued work to finish.

```powershell
# Start both runtime and Web in the background (hidden windows, logs under ~/.local/state/codex-console/logs)
powershell -ExecutionPolicy Bypass -File .\deploy\windows\start-codex-console.ps1

# Stop only Web (keeps Codex runtime and active turns running)
powershell -ExecutionPolicy Bypass -File .\deploy\windows\stop-codex-console.ps1

# Stop both Web and runtime
powershell -ExecutionPolicy Bypass -File .\deploy\windows\stop-codex-console.ps1 -IncludeRuntime
```

To start automatically at user logon, register the two user-level tasks. Their names include an installation identifier. Use the same environment file for installation and removal. Choose either scheduled tasks or manual background startup for a given instance.

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\windows\install-tasks.ps1 -StartNow

# Remove the Scheduled Tasks and stop both processes
powershell -ExecutionPolicy Bypass -File .\deploy\windows\uninstall-tasks.ps1
```

### Windows operation

- PowerShell scripts manage only processes they launch. The stop script leaves the runtime running by default. Use the same environment file and repository location to find it again.
- For Codex, use a native executable or the npm `codex.cmd` shim. The daemon runs the shim’s JavaScript entry point directly. Custom batch scripts are unsupported.
- Windows upgrades use the PowerShell scripts. Wait for idle, stop both processes, rebuild and test, then start both and check `runtimeConnected` on `/api/healthz`.
- `npm run start` also works directly on Windows and launches a detached local runtime automatically when `CODEX_CONSOLE_RUNTIME_DIR` is not set externally.
- If `CODEX_CONSOLE_HOST=0.0.0.0` is enabled for phone access over LAN, allow inbound TCP port `8787` (or your configured port) on your Private network profile in Windows Defender Firewall, or access the machine over Tailscale/VPN.
- External Codex CLI Turn discovery reads Linux `/proc/<pid>/fd` rollout links and is therefore Linux-only; turns started or managed through Codex WebApp work normally on Windows.

## Security

- Do not expose port `8787` directly to the public Internet. Prefer Tailscale/VPN or an HTTPS reverse proxy.
- Plain LAN HTTP is not encrypted. Use HTTPS for anything beyond a trusted private network.
- Never commit `.env`, state files, uploaded attachments, cookies, tokens, SSH keys, or Codex credentials.
- Filesystem operations and direct commands can access every path permitted to the daemon's OS user. Use a dedicated non-root account, a strong unique password, and a trusted VPN or HTTPS endpoint.
- The authenticated command window can execute arbitrary shell commands as the daemon's OS user without Codex approval. Do not expose the service directly to the public Internet, use a strong unique password, and protect it with a VPN/Tailscale or HTTPS.
- Keep the app-server on stdio; do not configure a public app-server listener.

## Development, Tests, and Protocol Updates

```bash
npm run build
npm test
npm audit --omit=dev
```

`codex app-server` is an experimental interface. After upgrading the Codex CLI, regenerate protocol artifacts for the installed version and rebuild:

```bash
npm run codex:schema
npm run build
npm test
npm run codex:smoke
```

Generated files are placed under `generated/codex` and are ignored because they depend on the local Codex version. See [docs/TECHNICAL_DESIGN.md](docs/TECHNICAL_DESIGN.md) for the adapter and compatibility model.

The protocol smoke test uses an isolated temporary Codex home and a loopback-only mock Responses provider. It does not use your credentials, call a paid model, or change existing conversations. Browser regression tests run with `npm run test:e2e` and cover plain-HTTP LAN origins.

### Deferred deployment on Linux while conversations are running

Build to an external staging directory instead of replacing live assets:

```bash
build_dir=$(mktemp -d)
CODEX_CONSOLE_BUILD_DIR="$build_dir" npm run build
npm test
CODEX_CONSOLE_BUILD_DIR="$build_dir" npm run test:e2e
```

After validation, run `CODEX_CONSOLE_BUILD_DIR="$build_dir" npm run deploy:when-idle` through a separate user `systemd-run` service so it survives your Codex turn or SSH session ending. It stages a versioned release, waits for six consecutive idle checks five seconds apart, installs both user units as real files, preserves the existing environment, and restarts and verifies both services. Failed health checks restore the prior configuration. Set `CODEX_CONSOLE_EXPECTED_VERSION` to require a particular running Codex version.

Releases, configuration backups, and the final `result.json` are stored under `~/.local/state/codex-console/deployment`. The active release is selected with `current`. No API keys or plaintext passwords are written there. The new health endpoint checks active turns, commands, queued inputs, pending requests, and in-flight turn operations. When upgrading from an older daemon, only its available counters can be checked; avoid starting new commands during the idle window.

Codex 0.162.1 uses `thread/revert` for paginated conversation history. Legacy histories cannot be reverted in place: editing the latest message creates a branch through the previous turn (or a new thread when editing the first turn), then sends the revised message there. The original legacy thread is preserved and the UI switches to the replacement automatically. Conversation rollback never reverts files already edited by Codex.

## Goal controls

Use the target icon in the conversation header or the **Goal** context tab. An existing goal appears in a banner above the conversation, with its objective and current lifecycle state. The panel shows token usage, optional budget, and elapsed goal time, and provides an on/off switch, pause/resume, edit, and confirmed delete.

Turning the switch off pauses the goal and retains its objective. New goals are saved paused unless **enable immediately** is explicitly checked. Editing content or budget alone does not resume a paused goal. Clearing a goal removes that goal, not the conversation or files. Enabling/resuming a goal can immediately start automated work. Goal status is distinct from Turn status; use the composer stop button to interrupt the currently running message.

Goals in another CLI/app-server process are refreshed with read-only polling and remain visible. Codex's active-writer lock can prevent changes: the UI explains the read-only state and never closes the original CLI to force a goal update. Once the original writer exits, reopen the thread in the console to acquire control. Unsupported goal APIs show a disabled explanation instead of breaking messages.

## Conversation controls and runtime visibility

- **Queue**: the context panel shows pending console instructions, their model/settings and attachments. Edit text without discarding attachments, cancel entries, or move them up/down. The runtime keeps this queue in memory across Web restarts. Restarting the runtime clears it. Mutations serialize with delivery, and stale reorder requests are rejected.
- **Next-turn execution settings**: click the compact settings button beside the model in the composer toolbar. A themed popover lets you select model-supported reasoning effort, service tier and native plan/execution mode without adding an extra composer row. The button summarizes overrides; reset returns to inherited Codex settings. Settings follow queued messages and normal resend. An instruction steering a running Turn does not change that Turn's settings. Custom providers may reject unsupported values. No API keys are configured in the browser.
- **Usage**: cumulative thread tokens are separate from the last-turn context-pressure estimate. Cached input, reasoning output and model context capacity appear when Codex reports them. The panel also shows effective model, provider, effort, speed, mode, approval and sandbox settings, including model rerouting. Unknown values are explicitly unavailable. A confirmed context-compaction action is available only when the thread is idle, controlled locally and has no pending queue; it does not undo files.
- **Thread actions**: the header's ellipsis button renames, forks or archives the selected conversation. Forking copies current history into a new thread, without rolling back files or changing the source thread. The drawer switches between recent and archived lists, supports server-side title search and loads further pages. Archived conversations remain archived when opened; restore them before sending messages.
- **Structured results**: sub-agent calls link to their threads and show returned state/messages; search results use safe HTTP(S) links; image cards use authenticated local file access or raster data. Reviews, waits and compaction have explicit cards. Commands show exit code and execution duration; tool durations appear when available. Execution groups remain collapsible and the timeline stays bounded.
- **Status**: the read-only panel shows account quota windows/reset times, MCP readiness/tool counts, Skills, installed plugins and Hooks. It refreshes once per minute while visible, with a manual refresh button. Unsupported quota/API inventory data is not inferred as unlimited usage. Backend denial of ordinary usage remains visible even if percentages appear low. No login, installation, OAuth or configuration mutation happens from this panel, and credentials/raw hook commands are not shown.

Capabilities and remaining protocol boundaries are documented in [docs/FRONTEND_CAPABILITY_AUDIT.md](docs/FRONTEND_CAPABILITY_AUDIT.md).

## Troubleshooting

Check the local health endpoint first:

```bash
curl -sS http://127.0.0.1:8787/api/healthz
```

- **Login fails:** run `npm run start -- password set` on the server and make sure it uses the same `CODEX_CONSOLE_DATA_DIR` as the service.
- **Models or threads cannot load:** verify `codex --version`, Codex login status, `CODEX_COMMAND`, and the systemd journal.
- **The phone cannot connect:** verify the bind address, firewall, network isolation, and the correct LAN address and port.
- **External activity is not detected:** run the daemon and Codex CLI as the same Linux user and keep `PrivateTmp`/`ProtectSystem` disabled.
- **Protocol errors after an upgrade:** run `npm run codex:schema`, rebuild, and inspect the Codex version and method names in the logs.

## Documentation

- [Project overview and Codex prompt](README.md)
- [简体中文项目说明](README.zh-CN.md)
- [Codex automated setup instructions](docs/CODEX_SETUP.md)
- [Repository instructions for Codex](AGENTS.md)
- [Technical design](docs/TECHNICAL_DESIGN.md)

## License

This repository currently does not include an open-source license. Until the owner adds one, the code remains subject to the default rights under applicable copyright law.

### New conversation preferences and search

Settings → 新会话默认设置 stores preferences per browser. New conversations prefer a configured, signed-in, available official account, falling back to API when unavailable. You can pin either account. The initial defaults are **full access, no approval, medium reasoning**. This allows commands with the service user's filesystem and network privileges without confirmation. Select read-only or workspace-write and on-request before creating threads on sensitive systems. Existing conversations are unchanged.

The filter button beside the sidebar search field opens 高级搜索. Search visible message text through Codex thread/search or search titles via thread/list. Folder substring, account, archive and local update date filters can be combined. Blank keywords search metadata only. Load more for older matches. The optional Codex helper uses a separate ephemeral read-only thread and sends up to five search prompts to the selected provider for keyword and folder suggestions. Results are retrieved locally, not sent to the planner. This uses model quota.

### 会话置顶与文件管理

点击左栏图钉置顶或取消置顶。置顶顺序在服务器保存，归档时自动取消。发送后的图片和文件可在用户消息中点击预览，历史附件需要原文件仍可访问。

在 Files 顶部新建文件或文件夹，用条目右侧的「…」压缩、解压或删除。删除需要确认，删除文件夹会永久删除全部内容。ZIP 操作需要服务器安装 Python 3.8 或更高版本（Linux 使用 python3，Windows 使用 python），输出不能覆盖已有文件或目录。打开不超过 5 MiB 的受支持 UTF-8 文本、代码或 Markdown 文件后，点击「编辑」即可修改并保存。

批量操作时，勾选文件和文件夹，再点「压缩」「移动」或删除图标。可先按名称筛选，再全选当前列表。桌面支持 Ctrl / ⌘ 点击多选、Shift 连选和沿复选框拖动选择。拖动文件名到「压缩」可创建 ZIP，拖到文件夹或返回上级按钮可预填移动目标。手机上也可以输入目标目录。移动需确认，仅支持同一文件系统，不能覆盖同名项。

ZIP 保留所选项目各自的目录结构，自动跳过其中的链接和特殊文件并报告数量。完成后可直接下载。Linux 移动需要 GNU mv，Windows 移动使用 Python。

### 复制文件内容与设备中台

文件预览右上角可以复制文本原文、编辑中的草稿或 PDF、Word、PPT 全部页面的可提取文字。图片在支持写入图片的安全浏览器环境中可复制为 PNG。扫描件没有文字层时不会自动 OCR。

多设备场景可选用[自托管设备中台](docs/CONSOLE_HUB.md)，从同一页面查看不同机器的项目与运行状态，切换完整工作台。
