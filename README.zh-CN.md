# Codex WebApp

[English README](README.md)

一个开源、自托管的 Codex Web 控制台。Codex 持续运行在本机，你可以使用手机或桌面浏览器查看对话、发送指令和处理中断。

> 本项目是非官方项目，与 OpenAI 没有任何隶属、授权或背书关系。

## 二次元壁纸与极简主题

默认开启二次元皮肤，每次打开或刷新页面都会随机选一张壁纸。进入 **设置 → 外观**，可以搭配深色或浅色主题，调节不透明度和模糊程度，也可以点 **换一张**。浏览器会记住你的偏好。

壁纸会等比裁剪、铺满屏幕。调整窗口大小或旋转手机时，当前壁纸会一直保留，直到新图加载成功。首次加载失败时，页面会使用极简背景，不影响对话。

**隐私提示**：浏览器会直接向 LoliAPI 和樱花（Dmoe）请求图片。选择 **极简** 即可关闭壁纸请求。

![Codex WebApp 深色主题下的二次元壁纸与半透明对话面板](docs/images/anime-wallpaper.jpg)

### 壁纸不透明度对比

使用同一段演示对话对比壁纸效果。数值越高，背景越清晰。点击图片可查看大图。壁纸来自 LoliAPI。

| 红桥 · 浅色 · 34%（默认值） | 红桥 · 浅色 · 65% |
| :---: | :---: |
| ![红桥 · 浅色 · 34%（默认值）](docs/images/skins/bridge-34.jpg) | ![红桥 · 浅色 · 65%](docs/images/skins/bridge-65.jpg) |

| 夜林 · 深色 · 25% | 夜林 · 深色 · 65% |
| :---: | :---: |
| ![夜林 · 深色 · 25%](docs/images/skins/forest-25.jpg) | ![夜林 · 深色 · 65%](docs/images/skins/forest-65.jpg) |

| 落日 · 深色 · 45% | 晴空 · 浅色 · 48% |
| :---: | :---: |
| ![落日 · 深色 · 45%](docs/images/skins/sunset-45.jpg) | ![晴空 · 浅色 · 48%](docs/images/skins/blue-48.jpg) |

### 极简主题

<img width="2552" height="1340" alt="image" src="https://github.com/user-attachments/assets/f2338052-777d-4c06-8cbb-3f2facec86b8" />
<img width="2547" height="1337" alt="image" src="https://github.com/user-attachments/assets/c883a2ae-3772-4401-97b7-086e381d8b80" />

## 项目用途

本机独立运行服务通过 stdio 管理两个账号的 `codex app-server`。Web 服务崩溃或重启时，正在执行的 Codex 任务继续运行。浏览器通过经过认证的 HTTP 和 WebSocket 连接 daemon，不需要云端中转服务。

```text
手机 / 桌面浏览器
          |
          | HTTP + WebSocket
          v
codex-console Web
          | 本机私有 Unix 套接字（Linux/macOS）或命名管道（Windows）
          v
codex-console-runtime
          |
          | stdin/stdout JSONL
          v
官方 codex app-server -> 本机项目和工具
```

## 功能

- 适配手机、平板和桌面浏览器的 Codex 风格响应式对话界面。
- 点击会话顶部的账号标签，可将全部或最近几轮文字问答带到另一账号继续对话，原会话独立保留。
- API 账号与官方 ChatGPT Codex 账号可分别使用；官方账号数据隔离，并可通过本机代理在 WebApp 内启动登录。
- 密码登录、Argon2id 密码哈希和 HttpOnly 会话 Cookie。
- 可在服务器任意已有目录创建线程，并支持恢复、分支、归档和切换线程。
- 实时显示 Turn 状态、审批请求、用户输入请求和其他 Codex 窗口的活动。
- 可在设置中开启任务提醒，当前及后台会话的任务完成、失败、暂停或中止时均可收到桌面通知。
- 中止正在运行的 Turn，在执行期间发送后续指令，并按线程排队等待执行。
- 编辑最近一条用户消息并重新发送。
- 查看和管理线程 Goal：暂停/继续、目标内容修改、Token 预算及确认删除；其他 Codex 窗口占用的目标只读展示。
- 展示并编辑、取消、排序控制台排队指令；选择下一轮推理强度、服务速度与原生计划/执行模式。
- 展示实际运行设置与模型重新路由、上下文压力及压缩、账户配额和只读 MCP/Skills/插件/Hooks 状态。
- 重命名对话，从用户消息或最终回复处选择本轮之前/之后创建分支，分页搜索最近/归档线程并恢复归档。
- 新会话默认优先使用就绪的官方账号，初始权限为**完全访问、不审批**，思考程度为中。可在设置中调整，操作敏感系统前请确认权限。
- 高级搜索支持按正文、文件夹、账号、归档状态与更新日期检索。可选用 Codex 小对话将搜索线索转换为本地查询。
- 专用子代理、网络搜索、图片、审查与压缩卡片，工具耗时与命令退出码。
- 区分用户消息、执行过程消息和最终回复，执行过程可以整体收纳或展开。
- 支持 Markdown/GFM 和 LaTeX/KaTeX 渲染。
- 自动发现 Codex 模型，并可持久添加本机第三方 Provider 支持的自定义模型名。
- 支持按线程切换模型、图片/文件/音频附件，以及桌面端剪贴板粘贴图片和文件。
- 支持受认证保护的服务器文件系统浏览和上传、带行号的文本预览、媒体预览、PDF 指定页预览、本机 Word 和 PowerPoint 转换预览和复制服务器绝对路径。
- 桌面端左右侧栏可以独立收起，并可在任意服务器目录运行无需 Codex 审批的任意 Shell 命令。
- 支持随机二次元壁纸，可调节不透明度和模糊程度，也可切换到深色或浅色极简主题。
- 支持安装为 PWA。

## 使用 Codex 配置

推荐的配置方式是把本仓库交给你自己的 Codex，让它先检查当前机器环境，再执行安装。把仓库地址和下面的 Prompt 发给它，并要求它遵守仓库中的文档：

```text
请在这台机器上配置 Codex WebApp。

仓库地址：https://github.com/bianyh/Codex-WebApp

先阅读 AGENTS.md、README.md、docs/CODEX_SETUP.md 和
docs/TECHNICAL_DESIGN.md。然后检查本机 Node.js 和 Codex CLI，确认
Codex 已登录，安装依赖、构建项目、运行测试，请我设置登录密码，并
根据我选择的工作区配置 daemon。在 Linux 上，只有检查现有服务和活动
Codex Turn 后，才安装用户级 systemd 服务。Windows 请先检查现有进程和活动任务，
再使用 deploy/windows/ 下的 PowerShell 脚本。

不要输出或提交密码、Token、Cookie、API key、私钥、上传文件或机器
相关的敏感信息。没有先询问我，不要重启服务或中断重要的活动 Turn。
最后报告本机/局域网访问地址、服务状态、健康检查结果和验证命令。
```

给 Codex 的执行规则见 [AGENTS.md](AGENTS.md)，自动配置的详细步骤见 [docs/CODEX_SETUP.md](docs/CODEX_SETUP.md)。

## 面向人类的文档

手动安装、环境变量、Linux systemd 和 Windows 后台部署、安全建议、升级和故障排查请阅读 [README4HUMAN.md](README4HUMAN.md)。

架构和协议设计见 [docs/TECHNICAL_DESIGN.md](docs/TECHNICAL_DESIGN.md)。

## 许可证

本仓库目前没有附带开源许可证。在项目所有者补充许可证之前，代码仍受适用版权法下的默认权利保护。
