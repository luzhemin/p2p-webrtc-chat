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
- ✅ **P2P 延迟显示**：每个远程视频窗口**右上角**实时显示与该成员的往返延迟（RTT，每 2 秒从 WebRTC `getStats` 候选对读取，无需额外协议开销），按数值着色：<80ms 绿 / <200ms 黄 / ≥200ms 红，建连中显示 `…`；鼠标悬停可看实际连接路径（IPv4/IPv6、直连/中继、候选类型）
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
- ✅ **HTTP 自动升级 HTTPS**：同一端口 8887 同时识别明文 HTTP，访问 `http://<地址>:8887/…` 会 308 自动跳转到 `https://<同主机>:8887/…`（保留路径与查询参数）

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

> HTTP 明文访问同样由 8887 端口承接（自动 308 跳转到 HTTPS），因此**无需**为 HTTP 额外放行端口。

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

手动配置任务计划（可选）：程序 `powershell.exe`，参数 `-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "<项目目录>\scripts\daemon.ps1"`，触发器「登录时」并延迟 15 秒，勾选「任务失败时重启」，取消运行时长限制（需常驻）。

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
├── server.js          # 信令服务器（HTTPS，含 HTTP 自动升级；双栈端口 8887）
├── audit-log.js       # 审计日志模块（按天分文件、保留期清理、行解析）
├── daemon.sh          # 守护脚本（bash 版，Unix / Git Bash）
├── scripts/
│   ├── daemon.ps1     # 守护进程（PowerShell 版，Windows 推荐）
│   ├── daemon.js      # 守护进程（Node 版，跨平台备用）
│   ├── gen-cert.ps1   # OpenSSL 生成自签名证书（PowerShell）
│   ├── gen-cert.sh    # OpenSSL 生成自签名证书（bash）
│   ├── install-task.ps1  # 注册/移除开机自启动任务计划（chat-daemon）
│   ├── audit-report.mjs  # 审计日志汇总 / 单日明细 / 按房间或 IP 追溯
│   ├── set-audit-acl.ps1 # 收紧审计日志目录权限（仅当前用户 / SYSTEM / Administrators）
│   └── test-signaling.mjs  # 信令服务器冒烟测试
├── public/
│   ├── index.html     # 页面（大厅 + 房间）
│   ├── app.js         # WebRTC 网状连接、聊天、设备管理
│   └── style.css      # 响应式样式
├── img/               # 网站图标（/img/* 路由此处提供）
└── cert/              # 本地生成的证书（git 忽略）

../chat-audit/         # 审计日志存放目录（项目同级，刻意放在仓库之外，git 忽略）
└── audit-YYYY-MM-DD.log
```

## 说明

- 默认端口 `8887`（环境变量 `PORT` 修改）；监听 `::` 双栈，IPv4/IPv6 均可访问（环境变量 `HOST` 可改）。
- **HTTP 自动升级 HTTPS**：启用 HTTPS 时，同一端口 8887 会多路复用明文 HTTP——用 `http://<主机>:8887/…` 访问时服务器返回 308 自动跳转到 `https://<同主机>:8887/…`（保留路径与查询参数），并对 `Host` 头做校验以防开放重定向。`CHAT_INSECURE=1` 调试模式或无证书以纯 HTTP 运行时不启用该跳转。
- **安全响应头**：所有响应（含 308 跳转、404/405/429 等错误页）统一附带
  - `Content-Security-Policy`：`default-src 'self'`、`script-src 'self'`、`style-src 'self'`、`object-src 'none'`、`frame-ancestors 'none'`（防点击劫持）等；页面没有内联脚本/样式，因此无需 `'unsafe-inline'`。
    `connect-src` 会按请求的 `Host` 自动补上同源 `wss://<host>:<port>`——CSP3 虽然规定 `'self'` 可匹配同源 `wss:`，但 WebKit（Safari/iOS）并未实现，只写 `'self'` 会让 iPhone 上的信令连接被直接拦掉。
  - `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`（老浏览器兜底）、`Referrer-Policy: no-referrer`。
  - `Permissions-Policy`：只把 `camera` / `microphone` / `display-capture` 放开给本页，其余（地理位置、支付、USB、串口等）一律关闭。
  - `Strict-Transport-Security`：仅 HTTPS 模式下下发，`HSTS_MAX_AGE` 可改秒数，设 `0` 关闭。
- **请求方法**：仅允许 `GET` / `HEAD`，其余方法（`TRACE`、`OPTIONS`、`POST`、`PUT`、`DELETE`、`PATCH`…）统一返回 `405` 并带 `Allow: GET, HEAD`。
- **WebSocket Origin 校验**：浏览器发起跨站 WebSocket 时不受同源策略限制，因此握手阶段要求 `Origin` 与 `Host` 同源，否则直接以 `403` 拒绝——避免任意网页把访客浏览器变成免费信令中继或连接洪泛源。
  需要固定域名部署时可用 `ALLOWED_ORIGINS="https://chat.example.com,https://192.168.1.10:8887"` 改为显式白名单；**白名单模式下不带 `Origin` 的请求也会被拒绝**（非浏览器客户端如 `scripts/test-signaling.mjs` 需改走浏览器或一并评估）。
- **限流与容量上限**（防资源耗尽；媒体走 P2P 不经服务器，压力主要在连接数与信令消息量。全部可用环境变量覆盖，设 `0` 表示不限制）：
  - `MAX_WS_CLIENTS=128` 全局 WebSocket 连接上限（超出握手返回 `503`）
  - `MAX_CONN_PER_IP=8` 单 IP 并发连接上限（超出返回 `429`）
  - `HTTP_BURST=120` / `HTTP_REFILL=20` 单 IP HTTP 请求令牌桶（突发额度 / 每秒回充），超出返回 `429`
  - `WS_MSG_BURST=400` / `WS_MSG_REFILL=40` 单连接信令消息令牌桶，按字节计价（每 512 字节 1 个令牌），超出以 `4008` 断开；单条消息上限仍为 64KB
  - `MAX_ROOMS=64` / `MAX_MEMBERS_PER_ROOM=16` 房间数与单房间人数上限（P2P 为全网格建连，人数越多每个新成员要发起的连接数线性增长）
  - `MAX_RAW_CONNECTIONS=512` HTTPS 同端口多路复用层的并发 TCP 连接上限
- **链接书签**：进入房间后地址含 `#room=xxx&name=yyy`，同时含两者时打开链接自动进入聊天室。
- **设备记忆**：摄像头/麦克风/扬声器的选择保存在浏览器 localStorage，下次聊天自动使用。
- 自签名证书 SAN 含 `localhost` / `127.0.0.1` / `::1`；通过局域网 IP 首次访问需在浏览器选择「继续访问」。如需减少警告可追加：`npm run gen-cert -- 192.168.x.x`。
- **gen-cert 覆盖保护**：`cert/key.pem` 或 `cert/cert.pem` 已存在时，`npm run gen-cert`（及 `gen-cert.sh`）**默认拒绝生成**并退出，同时打印现有证书的 subject / issuer / 到期日，方便你判断它是不是外部签发的正式证书。这是为了避免误把 Let's Encrypt / ACME 部署过来的证书冲掉——那会让 `https://<你的域名>` 的 TLS 一直失效到下一次续期重新部署为止。确认要用自签名证书覆盖时显式加参数，覆盖前旧证书会先备份到 `cert/backup/<时间戳>/`：
  ```powershell
  npm run gen-cert -- -Force        # 或 .\scripts\gen-cert.ps1 -Force
  ```
  bash 版对应 `./scripts/gen-cert.sh --force`。全新环境（cert/ 下没有证书）时行为不变，直接生成。
- NAT 穿透默认使用公共 STUN 服务器，客户端通过 `GET /ice-config` 获取；若双方都处于对称型 NAT（手机蜂窝网络常见）后可能无法直连，可启动服务时配置 TURN 中继：`TURN_URLS="turn:host:3478"`、`TURN_USER=用户名`、`TURN_CREDENTIAL=密码`（多个地址用逗号分隔；IPv6 地址需加方括号，如 `TURN_URLS="turn:[2001:db8::10]:3478,turn:203.0.113.10:3478"`，建议同时提供 IPv4 与 IPv6 入口以覆盖纯 IPv6 移动网络），服务器会自动把 TURN 下发给客户端。
- 自动播放：进入房间即尝试带声音播放（点「进入房间」本身就是用户手势，Chrome/Edge/Android 通常直接放行，无需再点一次）；仅当被浏览器策略拦截（如书签链接无手势自动进房）时，客户端才先静音出画面并在页面底部显示「点击开启声音」横幅，点击任意位置即可恢复声音。
- 浏览器兼容：Chrome/Edge 完整支持（含扬声器选择）；Safari 支持视频/文字/屏幕分享（扬声器选择暂不支持，已自动隐藏）。
- 守护脚本：`npm run daemon`（PowerShell，Windows 推荐）；`npm run daemon:node`（跨平台 Node 版）；`npm run daemon:sh`（bash）。
- 开机自启动：Windows 任务计划 `chat-daemon`（登录后延迟 15 秒），见「快速开始 → 开机自启动」。

## 审计日志与追溯

服务器会把运行状况、信令会话和**每一条访问请求**落成按天分文件的纯文本日志，用于事后追溯两类问题：

- 「谁在什么时候进了哪个房间、待了多久、哪些连接被拒过」
- 「公网上有没有人在扫描/探测这台服务器」——每条 HTTP 请求（时间、IP、方法、路径、状态码、UA）以及只连不发数据的 TCP 连接、TLS 握手失败都会存档，配合 `npm run audit -- --scan` 可以直接看出扫描来源、被探测的路径和扫描器特征

### 存放位置与权限

- 默认目录是**项目根的同级目录** `../chat-audit`（即 `chat/` 旁边），刻意放在仓库之外：公开仓库里不该出现本机路径，日志也不该被 `git clean` / 重新克隆冲掉。该目录不在 Web 根目录下，外部无法通过 HTTP 读到。
- 日志含房间号、昵称、来源 IP，属于个人数据。用 `npm run audit:acl`（即 `scripts/set-audit-acl.ps1`）把目录权限收紧到**只有当前用户 / SYSTEM / Administrators**，并阻断继承；脚本是幂等的，换机器或改目录后重跑一次即可。
- 文件按天命名：`audit-YYYY-MM-DD.log`，UTF-8 编码（新建文件带 BOM，方便记事本 / PowerShell 直接打开不乱码）。

### 保留期

默认保留 **200 天**（约 6.6 个月，满足「至少 6 个月」）。服务启动时和之后每 6 小时自动清理过期文件（按文件名日期判断，不依赖 mtime，改系统时间也不会误删）。

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `AUDIT_LOG_DIR` | `../chat-audit` | 日志目录（相对路径按项目根解析） |
| `AUDIT_LOG_RETENTION_DAYS` | `200` | 保留天数，`0` = 永久保留 |
| `AUDIT_MAX_FILE_MB` | `32` | 单日日志文件体积上限，超限后当日不再落盘（次日自动恢复），防止被扫描刷爆磁盘；`0` = 不限制 |
| `AUDIT_LOG_CONNS` | `1` | 设为 `0` 关闭纯 TCP 连接事件（`CONN`），只保留 HTTP 访问与会话事件 |
| `AUDIT_LOG` | `1` | 设为 `0` 完全关闭审计日志 |

> **不记录查询串**：访问日志只记路径（`path=/foo`），刻意丢掉 `?` 后面的查询串。本项目的房间号/昵称走 URL hash（浏览器不会发给服务器），查询串里一旦出现口令或令牌就没有必要落盘。

### 记录哪些事件

一行一事件，格式为 `时间戳 事件名 key=value ...`（含空格的值自动加引号）：

```
2027-01-02 02:22:34.679 START   scheme=https port=8887 listen=:: node=v26.15.1 pid=17508 tz=Asia/Shanghai ice=stun origin=same-host limits=ws=128/ip=8/msg=400@40ps/rooms=64x16 auditDir=<项目同级>/chat-audit retentionDays=200
2027-01-02 02:49:15.902 HTTP    ip=127.0.0.1 method=GET path=/ status=200 host=localhost:8887 ua="Mozilla/5.0 ..."
2027-01-02 02:49:15.918 HTTP    ip=203.0.113.9 method=GET path=/.env status=404 host=luzhemin.duckdns.org:8887 ua="sqlmap/1.7#stable"
2027-01-02 02:49:16.040 CONN    ip=203.0.113.9 reason=closed-without-data
2027-01-02 02:49:17.119 CONN    ip=203.0.113.9 reason=tls-error detail=ERR_SSL_LENGTH_TOO_SHORT
2027-01-02 02:22:47.774 JOIN    room=房间A name=小明 ip=192.168.1.5 peer=fb503635 client=- size=2
2027-01-02 02:22:48.728 LEAVE   room=房间A name=小明 ip=192.168.1.5 peer=fb503635 duration=1s reason=client remain=1
2027-01-02 02:22:49.041 REJECT  ip=203.0.113.9 status=403 reason=origin
2027-01-02 02:23:10.113 FLOOD   ip=192.168.1.5 room=房间A peer=fb503635 reason=ws-msg-rate
2027-01-02 02:30:00.000 STOP    signal=SIGTERM uptime=7m30s rooms=0 clients=0 exitCode=0
```

| 事件 | 含义 |
| --- | --- |
| `START` / `STOP` | 服务启动 / 停止（含协议、端口、监听地址、Node 版本、PID、时区、限流配置、运行时长） |
| `HTTP` | **每一条 HTTP 请求**：来源 IP、方法、路径（不含查询串）、状态码、Host、User-Agent（截断到 80 字符）。所有响应都经过统一出口，因此 200 / 308 / 403 / 404 / 405 / 429 全都会记 |
| `CONN` | **没产生 HTTP 请求的连接**，端口扫描最直接的痕迹。`reason` 取值：`closed-without-data`（连上就断，没发任何数据）、`idle-timeout`（连上挂着 15 秒不发数据）、`tls-error`（TLS 握手失败，如畸形 ClientHello）、`bad-request`（HTTP 解析失败） |
| `JOIN` | 加入房间（房间号、昵称、来源 IP、peer 短 id、clientId 短 id、当时房间人数） |
| `LEAVE` | 离开房间（同上 + **在线时长** `duration` + 离开原因 + 剩余人数） |
| `REJECT` | WebSocket 握手被拒（来源 IP、状态码、原因：`origin` 跨站 / `per-ip-conn` 单 IP 连接数 / `global-cap` 全局上限 / `http-rate` 请求限流 / `path` 路径不对 / `room-full` / `room-limit`） |
| `FLOOD` | 单连接消息频率超限被断开 |
| `REPLACE` | 同一 `clientId` 重连，旧连接被替换 |
| `ERROR` | 监听失败、未捕获异常、未处理的 Promise 拒绝 |
| `RETENTION` | 清理过期日志（删除文件数） |

> 连接数超限（`MAX_RAW_CONNECTIONS`）导致的拒绝**故意不记** `CONN`：真被打连接洪流时每条都记等于用日志本身把自己再 DoS 一次，这类事件交给 WS 层的 `REJECT` 记录就够了。

`LEAVE` 的 `reason` 区分四种来源：`client`（主动点离开 / 发 leave）、`close`（连接断开）、`heartbeat-timeout`（心跳超时被强制断开）、`error`（连接出错）。

### 查看方式

```powershell
npm run audit                      # 最近 7 天概览（事件数 / 访问数 / 连接数 / 房间数 / 用户数 / 累计在线）
npm run audit -- --days 30         # 最近 30 天概览
npm run audit -- --scan            # 扫描 / 探测活动分析（全部日志）
npm run audit -- --scan 30         # 只看最近 30 天的扫描活动
npm run audit -- 2027-01-02        # 某一天的逐条明细 + 按房间汇总
npm run audit -- --room 房间A      # 跨所有日志追溯某个房间号
npm run audit -- --ip 203.0.113.9  # 追溯某个来源 IP 的全部活动
npm run audit -- --path /admin     # 追溯某个被请求过的路径
```

概览输出示例：

```
日期          事件   HTTP  CONN  JOIN  LEAVE  REJECT  FLOOD  ERROR  房间  用户  累计在线
--------------------------------------------------------------------------------------------
2027-01-02      7      0      0      3       3       0      0      0     2     3         4s
```

`--scan` 输出示例（面向「有没有人在扫我」）：

```
=== HTTP 状态码分布 ===
  404 (客户端错误)      14
  200 (成功)      11
  405 (客户端错误)       6
=== 异常请求（状态码 >= 400）Top IP，共 22 条 ===
      22  203.0.113.9
=== 被探测的路径 Top 20 ===
       6  /
       2  /.env
       2  /phpmyadmin/
       2  /.git/config
=== 访问来源 UA Top 15（扫描器 UA 通常一眼可辨）===
      14  sqlmap/1.7#stable (https://sqlmap.org)
=== 纯 TCP 连接事件（端口扫描痕迹），共 12 条 ===
  按原因:  6 bad-request / 4 closed-without-data / 2 tls-error
=== 来源概览 ===
  公网 IP 数: 1    内网/本机 IP 数: 1    无来源地址的事件: 8
```

> 日志是 UTF-8。在 PowerShell 里直接 `Get-Content` 可能因控制台代码页显示乱码，用 `npm run audit`、记事本 / VS Code，或 `Get-Content -Encoding UTF8` 查看即可；文件内容本身始终是正确编码。
