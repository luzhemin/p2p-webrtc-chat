# P2P WebRTC 聊天室

基于 Node.js 的多人 WebRTC 聊天室。**视频与文字消息通过 WebRTC 点对点（P2P）直连传输，服务器仅用于信令交换**（建立连接时转发 offer/answer/ICE 候选），不中转任何聊天内容。

## 功能

- ✅ 输入相同「房间 ID」进入同一房间
- ✅ 视频聊天（摄像头 + 麦克风）
- ✅ 文字聊天（走 WebRTC DataChannel，纯 P2P，不经服务器）
- ✅ 屏幕分享（可随时开始/停止，结束后自动恢复摄像头）
- ✅ 摄像头/麦克风/扬声器设备选择（设置记忆在本地），麦克风静音、摄像头开关
- ✅ 支持 2 人及更多人的网状（Mesh）P2P 连接——房间内每人之间都有一条直连
- ✅ 完美协商（Perfect Negotiation），自动处理双方同时发起连接的冲突
- ✅ 输入状态提示、逐连接的状态指示灯
- ✅ 响应式布局：PC（1080p ~ 2160p）与移动端（手机/平板），Chrome 为主、兼容 Safari
- ✅ HTTPS（OpenSSL 本地证书）+ 守护进程（崩溃自动重启）

## 快速开始

```bash
npm install
npm run gen-cert   # 生成本地 HTTPS 证书（需要 openssl；跳过则以 HTTP 运行）
npm run daemon     # 守护模式启动（崩溃自动重启）；或 npm start 前台启动
```

打开 **https://localhost:8887**（自签名证书首次访问需点「高级 → 继续访问」），输入房间 ID 和昵称进入房间。

- 局域网其他设备：访问 `https://<本机IP>:8887#房间ID`（打开后自动填入房间 ID）
- 不带证书运行时用 `http://localhost:8887`（设置环境变量 `CHAT_INSECURE=1` 跳过证书检查提示）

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
├── server.js          # 信令服务器（HTTP/HTTPS，端口 8887）
├── daemon.sh          # 守护脚本（bash 版，Unix / Git Bash）
├── scripts/
│   ├── daemon.js      # 守护进程（Node 版，跨平台，推荐 Windows 使用）
│   └── gen-cert.sh    # OpenSSL 生成自签名证书
├── public/
│   ├── index.html     # 页面（大厅 + 房间）
│   ├── app.js         # WebRTC 网状连接、聊天、设备管理
│   └── style.css      # 响应式样式
└── cert/              # 本地生成的证书（git 忽略）
```

## 说明

- 默认端口 `8887`，可用环境变量 `PORT` 修改；监听地址 `HOST` 默认 `0.0.0.0`。
- NAT 穿透仅使用公共 STUN 服务器；若双方都处于对称型 NAT 后可能无法直连，需要自建 TURN 服务器（在 `public/app.js` 的 `RTC_CONFIG.iceServers` 中添加 `turn:` 条目）。
- 自签名证书只对本机与生成了证书时收录的 IP 有效；IP 变化后重新运行 `npm run gen-cert 192.168.x.x`。
- 浏览器兼容：Chrome/Edge 完整支持（含扬声器选择）；Safari 支持视频/文字/屏幕分享（扬声器选择暂不支持，已自动隐藏）。
