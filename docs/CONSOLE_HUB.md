# Codex Console 设备中台

中台是可选的自托管入口。只将自己管理、相互信任的 WebApp 接入同一中台。新安装的 WebApp 默认不会外连。中台与每台设备之间使用设备主动建立的 SSH 反向端口转发，目标始终是设备本机的 WebApp HTTP 端口。禁止将 Codex app-server 直接转发。

## 在现有中台增加设备

1. 在新设备上运行 WebApp，并在 SSH 客户端核对、保存中台服务器的主机指纹。Linux 设备执行 `bash apps/hub/connect.sh laptop`，其中 laptop 是唯一设备 ID。命令生成专用密钥并打印公钥，只传递这一行公钥。
2. 在中台服务器将公钥保存到临时文件，执行 `sudo python3 /opt/codex-hub/register.py laptop '我的笔记本' < laptop.pub`。记录输出的 SSH 用户名和反向端口。此步骤分配无交互登录权限的系统用户，限制公钥监听到指定的回环端口，热加载设备列表。每台设备用独立用户及密钥。
3. 在 Linux 新设备执行 `bash apps/hub/connect.sh laptop HUB_HOST REMOTE_PORT 8787 22`，将 HUB_HOST 和 REMOTE_PORT 替换为服务器地址和分配的端口。最后两个参数分别为本地 WebApp 端口、服务器 SSH 端口。脚本会安装用户级 systemd 服务并自动重连，需要退出登录后持续运行时启用该用户的 linger。Windows 可用系统 OpenSSH 及登录计划任务执行同等命令，设置失败重试。
   ```sh
   ssh -NT -i KEY -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -R 127.0.0.1:REMOTE_PORT:127.0.0.1:8787 hub-laptop@HUB_HOST
   ```
4. 回到中台刷新，打开新设备并输入该设备自己的 WebApp 密码。设备卡显示在线状态与活跃任务数，总览汇集已解锁设备的最近会话。可加载更多会话，按项目、名称或状态筛选已加载的列表。完整历史、归档、文件和终端在各设备工作台内访问。
5. 移除设备时停止对应的反向连接，撤销该专用用户的公钥并断开其已有 SSH 连接，移除相应的设备 JSON，重启中台以清理所有中台登录会话。不会中止设备上的 Codex。

## 部署新的中台

- Linux 中台主机使用 OpenSSH，GatewayPorts 保持 no，允许反向转发。创建无登录权限的 codex-hub 系统用户及同名组。管理目录 /etc/codex-hub/devices 归 root 所有、组 codex-hub 可读。为已有的首台 SSH 反向连接建立对应的主设备文件，例如 home.json。uid 是中台上该 SSH 连接的专用 Linux 用户 ID。只允许一个 primary。没有现有连接时也可用 register.py 创建首台用户及公钥配置，在首次启动前将生成的配置设为 primary，首次注册的 reload 需要服务启动后才能生效。
  ```json
  {"id":"home","name":"主机","uid":1001,"port":19878,"primary":true}
  ```
- 使用 Node.js 22.13+。把 Node 可执行文件安装或链接为 /opt/codex-hub/node，把 apps/hub 下的文件放入 /opt/codex-hub，执行 npm run build 后将 dist/web 放到 /opt/codex-hub/web。目录和程序由 root 管理，仅授予服务用户读取及必要的执行权限。更新中台前端时同步整个 web 目录。
- 在 /etc/codex-hub/environment 中设置以下内容，将示例地址替换为真实的 HTTPS 地址，端口仅供本机反向代理使用。
  ```ini
  HUB_PORT=13879
  HUB_ORIGIN=https://console.example.org
  HUB_WEB=/opt/codex-hub/web
  HUB_DEVICES=/etc/codex-hub/devices
  ```
- 安装 deploy/codex-hub.service 到 /etc/systemd/system，执行 systemctl daemon-reload 和 systemctl enable --now codex-hub。HTTPS 反向代理将所有路径交给 127.0.0.1 上的 HUB_PORT，保留 Origin、Cookie 和 WebSocket Upgrade，禁用敏感请求日志与缓存，允许流式上传、下载和长连接。为中台使用独立可信域名，避免与不受信任的服务共享 Cookie 域。验证根页面、未登录 /hub/devices 返回 401、登录和设备 WebSocket。
- 中台以主设备的现有 WebApp 密码验证新登录。主设备离线时无法新登录，已登录的其他设备可继续使用。登录凭据通过自托管的 HTTPS 入口及 SSH 隧道传输，密码不保存，设备会话令牌仅在中台进程内保存，12 小时后失效。退出中台会断开该会话的所有代理 WebSocket，并尝试注销各设备会话。重启中台需要重新登录。中台不落盘存储会话记录和文件。
