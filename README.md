# Codex WebApp

[简体中文](README.zh-CN.md)

An open-source, self-hosted web console for controlling Codex from a phone or desktop browser while Codex keeps running on your local machine.

> This project is unofficial and is not affiliated with or endorsed by OpenAI.

## Anime wallpapers & minimalist themes

By default, Codex WebApp picks a random anime wallpaper each time you open or reload the app. In **Settings → Appearance** (设置 → 外观), pair it with light or dark mode, adjust opacity and blur, or click **换一张** to try another image. Your browser remembers these preferences.

Wallpapers fill the screen without stretching. When you resize a window or rotate your phone, the current image stays visible until a suitable replacement loads. If the first image fails to load, you can keep working with a plain background.

**Privacy** — Your browser fetches images directly from LoliAPI and Dmoe. Select **Minimalist** (极简) to disable wallpaper requests.

![Codex WebApp in dark mode with an anime wallpaper and translucent chat panels](docs/images/anime-wallpaper.jpg)

### Wallpaper opacity comparison

Each screenshot uses the same sample conversation. Higher opacity makes the wallpaper more visible. Click an image to enlarge it. Wallpapers via LoliAPI.

| Red bridge · Light · 34% (default) | Red bridge · Light · 65% |
| :---: | :---: |
| ![Red bridge · Light · 34% (default)](docs/images/skins/bridge-34.jpg) | ![Red bridge · Light · 65%](docs/images/skins/bridge-65.jpg) |

| Forest at night · Dark · 25% | Forest at night · Dark · 65% |
| :---: | :---: |
| ![Forest at night · Dark · 25%](docs/images/skins/forest-25.jpg) | ![Forest at night · Dark · 65%](docs/images/skins/forest-65.jpg) |

| Sunset · Dark · 45% | Blue skies · Light · 48% |
| :---: | :---: |
| ![Sunset · Dark · 45%](docs/images/skins/sunset-45.jpg) | ![Blue skies · Light · 48%](docs/images/skins/blue-48.jpg) |

### Minimalist themes

<img width="2552" height="1340" alt="image" src="https://github.com/user-attachments/assets/4257dc7e-883f-4cac-8bb6-dcad3cefdc60" />
<img width="2547" height="1337" alt="image" src="https://github.com/user-attachments/assets/5802f8a8-3d63-43a8-8213-c255b7168460" />

## What It Does

A separate local runtime manages both Codex profiles over stdio. Running turns survive a Web service crash or restart. The browser connects to the daemon through authenticated HTTP and WebSocket endpoints. No cloud relay is required.

```text
Phone / desktop browser
          |
          | HTTP + WebSocket
          v
codex-console Web
          | private Unix sockets (Linux/macOS) or named pipes (Windows)
          v
codex-console-runtime
          |
          | stdin/stdout JSONL
          v
official codex app-server -> local projects and tools
```

## Features

- Responsive Codex-style conversation UI for phones, tablets, and desktops.
- Separate local API and official ChatGPT Codex profiles, with isolated official-account login through a locally configured proxy.
- Continue a conversation under the other profile in a separate thread with all or selected recent text turns.
- Password login with Argon2id password hashing and HttpOnly session cookies.
- Create threads in any existing server directory, then resume, fork, archive, and switch between them.
- Live Turn status, approval prompts, user-input requests, and external Codex activity detection.
- Optional desktop notifications for completed, failed, paused or interrupted tasks, including conversations in the background.
- Interrupt active Turns, send follow-up instructions while a Turn is running, and queue later instructions per thread.
- Edit and resend the latest user message.
- View and manage thread goals, including pause/resume, objective editing, token budgets, and confirmed deletion; external-writer goals remain read-only.
- Inspect, edit, cancel, and reorder pending instructions; choose next-turn reasoning effort, service tier, and native plan/execution mode.
- Display effective runtime settings and model rerouting, context-window pressure and compaction, account quotas, and read-only MCP/Skills/plugin/hook status.
- Rename conversations, branch before or after a chosen conversation turn from a message, browse/search paginated recent or archived threads, and restore archives.
- New threads prefer a signed-in official profile. **Full access, no approval and medium reasoning** are the initial defaults. Review Settings before running commands on sensitive systems.
- Advanced search filters messages by folder, account, archive status and update date. An optional Codex chat turns hints into local queries.
- Structured sub-agent, web-search, image, review, compaction and tool timing/exit-code cards.
- Separate user, execution-progress, and final-answer messages, with collapsible execution details.
- Markdown/GFM and LaTeX/KaTeX rendering.
- Live Codex model discovery plus persistent custom model names for locally configured third-party providers.
- Per-thread model selection, image/file/audio attachments, and desktop clipboard paste for images and files.
- Authenticated server-filesystem browsing, uploads, line-numbered text, media, PDF page links, local Word and PowerPoint previews, and copy-absolute-path actions.
- Independently collapsible desktop sidebars and an authenticated shell-command window with a selectable server directory.
- Random anime wallpapers with adjustable opacity and blur, plus minimalist light and dark themes.
- Installable PWA support.

## Configure With Codex

The intended setup path is to give this repository to your own Codex and let it inspect the machine before installing anything. Send it the repository URL and ask it to follow the repository instructions:

```text
Please configure Codex WebApp on this machine.

Repository: https://github.com/bianyh/Codex-WebApp

First read AGENTS.md, README.md, docs/CODEX_SETUP.md, and
docs/TECHNICAL_DESIGN.md. Then inspect the local Node.js and Codex CLI
installation, verify that Codex is logged in, install dependencies, build,
run the tests, ask me to set the login password, and configure the daemon
for my chosen workspace. On Linux, install the user-level systemd service
only after checking for existing services and active Codex Turns.
On Windows, check existing processes and active Turns before using the
PowerShell scripts in deploy/windows/.

Do not print or commit passwords, tokens, cookies, API keys, private keys,
uploaded files, or machine-specific secrets. Do not restart or interrupt an
active important Turn without asking me first. Report the final local/LAN
URL, service status, health-check result, and validation commands.
```

Codex-specific execution rules are in [AGENTS.md](AGENTS.md), and the detailed automated setup procedure is in [docs/CODEX_SETUP.md](docs/CODEX_SETUP.md).

## Human Documentation

For manual installation, environment variables, Linux systemd and Windows background deployment, security guidance, upgrades, and troubleshooting, read [README4HUMAN.md](README4HUMAN.md).

The architecture and protocol design are documented in [docs/TECHNICAL_DESIGN.md](docs/TECHNICAL_DESIGN.md).

## License

This repository currently does not include an open-source license. Until the owner adds one, the code remains subject to the default rights under applicable copyright law.
