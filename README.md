# P2P WebRTC 聊天室

基于 Node.js 的多人 WebRTC 聊天室。**视频与文字消息通过 WebRTC 点对点（P2P）直连传输，服务器仅用于信令交换**（建立连接时转发 offer/answer/ICE 候选），不中转任何聊天内容。

## 功能

- ✅ 输入相同「房间 ID」进入同一房间
- ✅ **链接书签**：房间与昵称自动写入链接（`#room=xxx&name=yyy`），保存为书签后再次打开**自动进入聊天室**
- ✅ **房间与昵称记忆**：每次进入后保存到浏览器 localStorage（最近 10 条、同房间去重），下次打开自动填入默认值；聚焦房间输入框可弹出历史列表——点击任意一条回填房间与昵称，点 ✕ 删除该记录；链接参数始终优先，`#room=&name=` 直达功能不受影响
- ✅ **设备记忆**：摄像头/麦克风/扬声器选择保存在浏览器 localStorage，下次聊天自动使用
- ✅ 视频聊天（摄像头 + 麦克风）
- ✅ 文字聊天（走 WebRTC DataChannel，纯 P2P，不经服务器）；**通道握手期间发送的消息自动暂存**，通道就绪后按顺序补发，并有**三重兜底**（通道 onopen、连接就绪、每 2 秒自愈重试）确保不丢不重（不再报「未能发送」）；成员真正离开才清理对应暂存
- ✅ 屏幕分享（可随时开始/停止，结束后自动恢复摄像头）
- ✅ 麦克风静音、摄像头开关
- ✅ **P2P 延迟显示**：每个远程视频窗口**右上角**实时显示与该成员的往返延迟（RTT，每 2 秒从 WebRTC `getStats` 候选对读取，无需额外协议开销），按数值着色：<80ms 绿 / <200ms 黄 / ≥200ms 红，建连中显示 `…`
- ✅ **舞台式视频布局**：所有成员小窗显示，点击任一小窗放大到主舞台，可自由切换放大对象（默认自动放大第一个加入的对方画面，只有自己时放大自己；**单人时点击自己不会固化选择，第二个人加入后自动切换为放大对方、自己缩入小窗条**）；横屏（PC/平板横置）时小窗条**竖排于屏幕右侧**，竖屏时保持**横排于下方**
- ✅ **画面按原始比例等比缩放适配，无黑边**：舞台画面按视频流原生宽高比**等比缩放**适配窗口（`object-fit: contain`，只保比例不保分辨率 —— 640×480 小相机在 1080p/4K 大屏上会自动放大充满窗口，超大流则缩小适配），绝不拉伸变形；画面四周透明、露出页面底色（`#0f1115`）而非纯黑填充，全屏舞台同样延续页面底色；小窗条铺满裁剪（轻微裁剪换满格显示），任何分辨率比例、任何屏幕尺寸下都不出现黑色字幕条/黑边
- ✅ **文字聊天区默认隐藏**：点击顶部 💬 手动打开/收起，为视频让出全部空间；隐藏期间收到新消息时右下角弹出未读气泡（点击直接打开聊天）；**竖屏时聊天区位于屏幕底部**（视频上下分屏），**横屏时为右侧栏并适当加宽**（1080p 横屏 320px、≥1600px 屏 360px）
- ✅ 支持 2 人及更多人的网状（Mesh）P2P 连接——房间内每人之间都有一条直连
- ✅ 完美协商（Perfect Negotiation），自动处理双方同时发起连接的冲突
- ✅ 输入状态提示、逐连接的状态指示灯、**通话时长计时**（进入房间开始计时，显示于头部，不足 1 小时为 mm:ss，超过 1 小时为 h:mm:ss）
- ✅ **双全屏模式**：头部 ⛶ 一键网页全屏；舞台右下角浮动 ⛶ 将舞台（当前放大画面）全屏 —— 全屏后按钮仍在画面内可直接点击退出（Esc 亦可），再次点击即退出；窄屏手机头部隐藏网页全屏按钮以节省空间（舞台全屏不受影响）
- ✅ **离开房间二次确认**：点击「离开」弹出确认框（默认焦点在「取消」防误触，支持取消 / Esc / 点遮罩关闭），确认后才真正退出；异常断线清理时也会自动关闭弹窗
- ✅ **每个视频窗口右下角静音按钮**：自己窗口 = 麦克风开/关（与头部 🎙️ 按钮双向同步）；他人窗口 = 本地关闭/恢复 TA 的声音（仅自己听不到，不影响房间里的其他人）；放大时按钮自动让开右下角的舞台全屏按钮，点击静音不会误触切换画面
- ✅ **IPv4 + IPv6 双栈监听**，局域网设备可直接访问
- ✅ 响应式布局：PC（1080p ~ 2160p）与移动端（手机/平板），Chrome 为主、兼容 Safari
- ✅ **紧凑而清晰的 UI**：全局字号提升（按钮/消息/标签 +1px）但通过锁定行高保持头部、聊天栏**高度不变**；视频区去除内边距，画面进一步放大；窄屏手机头部单行自适应（房间徽章 + 计时 + 全部按钮一行放下）
- ✅ HTTPS（OpenSSL 本地证书）+ 守护进程（崩溃自动重启）

## 快速开始

```bash
npm install
npm run gen-cert   # 生成自签名证书（需要 openssl；跳过则以 HTTP 运行）
npm run daemon     # 守护模式启动（崩溃自动重启）；或 npm start 前台启动
```

打开 **https://localhost:8887**（自签名证书首次访问需点「高级 → 继续访问」），输入房间 ID 和昵称进入房间。进入后地址栏变为 `…:8887/#room=房间ID&name=昵称`，直接收藏即可。

### 局域网 / IPv6 访问

服务默认双栈监听（`::`），无需关心本机 IP，IPv4 与 IPv6 客户端均可访问：

- 局域网设备：`https://<本机任意IP>:8887/#room=房间ID&name=昵称`
- IPv6：`https://[<IPv6地址>]:8887`

如发现局域网/外网设备无法访问，可放行防火墙（管理员 PowerShell，执行一次，可选）：

```powershell
netsh advfirewall firewall add rule name="chat 8887" dir=in action=allow protocol=TCP localport=8887
```

### 开机自启动（Windows 任务计划）

任务 `chat-daemon`：**用户登录后延迟 15 秒**以隐藏窗口启动 `scripts/daemon.ps1`（含崩溃自动重启、防疯狂重启保护）。已注册，立即启动：

```powershell
Start-ScheduledTask -TaskName chat-daemon   # 立即启动服务（不等下次登录）
Stop-ScheduledTask  -TaskName chat-daemon   # 停止守护及服务进程
```

重新注册 / 移除：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-task.ps1           # 注册（可重复执行）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-task.ps1 -Remove  # 移除任务
```

手动配置任务计划（可选）：程序 `powershell.exe`，参数 `-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "C:\Sandisk\chat\scripts\daemon.ps1"`，触发器「登录时」并延迟 15 秒，勾选「任务失败时重启」，取消运行时长限制（需常驻）。

## 架构

```
┌───────────┐  信令(WebSocket，仅建连)  ┌─────────────┐
│  浏览器 A  │ ◄──────────────────────► │  Node 服务器 │  只转发 offer/answer/ICE
└─────┬─────┘                          └─────▲───────┘  不解析、不缓存、不中转消息
      │                                     │
      │  视频/音频 (SRTP 直连)                │ 信令
      │  文字消息 (DataChannel 直连)          │
      ▼                                     │
┌───────────┐ ──────────────────────────────┘
│  浏览器 B  │   P2P 直连，数据不经过服务器
└───────────┘
```

- **服务器** `server.js`：静态页面 + WebSocket 信令。只做两件事：房间成员管理、信令原样转发。
- **客户端** `public/app.js`：WebRTC 网状连接。文字消息通过 `RTCDataChannel` 在浏览器间直达；视频/音频通过 SRTP 直连。
- **3 人及以上**：新成员加入时向房间内每个已有成员发起连接，形成全网状拓扑；文字消息沿各 DataChannel 广播（带 ID 去重）。

## 目录结构

```
chat/
├── server.js          # 信令服务器（HTTP/HTTPS 双栈，端口 8887）
├── daemon.sh          # 守护脚本（bash 版，Unix / Git Bash）
├── scripts/
│   ├── daemon.ps1     # 守护进程（PowerShell 版，Windows 推荐）
│   ├── daemon.js      # 守护进程（Node 版，跨平台备用）
│   ├── gen-cert.ps1   # OpenSSL 生成自签名证书（PowerShell）
│   ├── gen-cert.sh    # OpenSSL 生成自签名证书（bash）
│   ├── install-task.ps1  # 注册/移除开机自启动任务计划（chat-daemon）
│   └── test-signaling.mjs  # 信令服务器冒烟测试
├── public/
│   ├── index.html     # 页面（大厅 + 房间）
│   ├── app.js         # WebRTC 网状连接、聊天、设备管理
│   └── style.css      # 响应式样式
├── img/               # 网站图标（/img/* 路由此处提供）
└── cert/              # 本地生成的证书（git 忽略）
```

## 说明

- 默认端口 `8887`（环境变量 `PORT` 修改）；监听 `::` 双栈，IPv4/IPv6 均可访问（环境变量 `HOST` 可改）。
- **链接书签**：进入房间后地址含 `#room=xxx&name=yyy`，同时含两者时打开链接自动进入聊天室。
- **设备记忆**：摄像头/麦克风/扬声器的选择保存在浏览器 localStorage，下次聊天自动使用。
- 自签名证书 SAN 含 `localhost` / `127.0.0.1` / `::1`；通过局域网 IP 首次访问需在浏览器选择「继续访问」。如需减少警告可追加：`npm run gen-cert -- 192.168.x.x`。
- NAT 穿透仅使用公共 STUN 服务器；若双方都处于对称型 NAT 后可能无法直连，需要自建 TURN 服务器（在 `public/app.js` 的 `RTC_CONFIG.iceServers` 中添加 `turn:` 条目）。
- 浏览器兼容：Chrome/Edge 完整支持（含扬声器选择）；Safari 支持视频/文字/屏幕分享（扬声器选择暂不支持，已自动隐藏）。
- 守护脚本：`npm run daemon`（PowerShell，Windows 推荐）；`npm run daemon:node`（跨平台 Node 版）；`npm run daemon:sh`（bash）。
- 开机自启动：Windows 任务计划 `chat-daemon`（登录后延迟 15 秒），见「快速开始 → 开机自启动」。
