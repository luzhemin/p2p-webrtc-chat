import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

const PORT = process.env.PORT ? Number(process.env.PORT) : 8887;
// 默认 '::' 双栈监听：同时接受 IPv4 与 IPv6 连接（局域网设备/IPv6 环境均可访问）
const HOST = process.env.HOST || '::';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const IMG_DIR = path.join(__dirname, 'img'); // 网站图标等图片（/img/* 路由）
const CERT_DIR = path.join(__dirname, 'cert');
const CERT_KEY = path.join(CERT_DIR, 'key.pem');
const CERT_CRT = path.join(CERT_DIR, 'cert.pem');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/* ---------------- ICE 配置（STUN 默认 + 可选 TURN 中继） ----------------
   手机蜂窝网络多为对称 NAT/CGNAT，仅有 STUN 时 P2P 经常无法建连（表现为黑屏）。
   设置环境变量可启用 TURN 中继兜底：
     TURN_URLS="turn:your.turn.server:3478"   （多个用逗号/空格分隔，可含 turn:s+tcp 等）
     TURN_USER=用户名  TURN_CREDENTIAL=密码
   客户端通过 GET /ice-config 获取。 */

function buildIceConfig() {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];
  const turnUrls = String(process.env.TURN_URLS || '').split(/[,;\s]+/).filter(Boolean);
  if (turnUrls.length) {
    const entry = { urls: turnUrls };
    if (process.env.TURN_USER) {
      entry.username = process.env.TURN_USER;
      entry.credential = process.env.TURN_CREDENTIAL || '';
    }
    iceServers.push(entry);
  }
  return { iceServers };
}

/* ---------------- 静态文件服务 ---------------- */

function requestHandler(req, res) {
  (async () => {
    try {
      let urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (urlPath === '/') urlPath = '/index.html';
      // ICE 配置接口：客户端建连前拉取（含 TURN，若已配置）
      if (urlPath === '/ice-config') {
        res.writeHead(200, {
          'Content-Type': MIME['.json'],
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(buildIceConfig()));
        return;
      }
      // /img/* 映射到项目根目录 img/（favicon 等）
      let baseDir = PUBLIC_DIR;
      if (urlPath.startsWith('/img/')) {
        baseDir = IMG_DIR;
        urlPath = urlPath.slice(4);
      }
      const filePath = path.normalize(path.join(baseDir, urlPath));
      // 防目录穿越：必须位于 baseDir 内部（startsWith 会被 public2 这类同前缀兄弟目录绕过）
      const rel = path.relative(baseDir, filePath);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      const data = await readFile(filePath);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-cache', // 静态资源每次变更后浏览器及时拉取
      });
      res.end(data);
    } catch {
      res.writeHead(404).end('Not Found');
    }
  })();
}

/* ---------------- HTTP / HTTPS ---------------- */
// 默认使用 OpenSSL 生成的本地证书（cert/）开启 HTTPS；
// 设置环境变量 CHAT_INSECURE=1 可强制 HTTP（仅建议本机调试用）。
let server;
let scheme = 'http';

if (!process.env.CHAT_INSECURE && fs.existsSync(CERT_KEY) && fs.existsSync(CERT_CRT)) {
  server = https.createServer(
    { key: fs.readFileSync(CERT_KEY), cert: fs.readFileSync(CERT_CRT) },
    requestHandler,
  );
  scheme = 'https';
} else {
  if (!process.env.CHAT_INSECURE) {
    console.log('⚠️ 未找到本地证书（cert/key.pem、cert/cert.pem），以 HTTP 模式运行。');
    console.log('   局域网其他设备访问时将无法使用摄像头/屏幕分享（需 HTTPS 安全上下文）。');
    console.log('   请运行 npm run gen-cert 生成证书后重启。');
  }
  server = http.createServer(requestHandler);
}

/* ---------------- 信令服务（仅负责建连，不传输聊天内容） ---------------- */

/** roomId -> Map<peerId, { peerId, name, clientId, ws }> */
const rooms = new Map();

function sendTo(ws, msg) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(msg));
  } catch { /* 连接恰好关闭时忽略 */ }
}

function broadcast(room, msg, exceptWs = null) {
  for (const p of room.values()) {
    if (p.ws !== exceptWs) sendTo(p.ws, msg);
  }
}

// 信令消息（SDP/ICE）通常只有几 KB，限制单条消息上限避免异常/恶意大包占满内存
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

wss.on('connection', (ws, req) => {
  // 浏览器跨站 WebSocket 不受同源策略限制：校验 Origin 与 Host 一致，阻止恶意网页跨站连入信令
  const origin = req.headers.origin;
  if (origin) {
    let originHost = '';
    try { originHost = new URL(origin).host; } catch { /* 非法 Origin 按不匹配处理 */ }
    if (originHost !== req.headers.host) {
      try { ws.close(1008, 'Forbidden origin'); } catch { /* 忽略 */ }
      return;
    }
  }

  let me = null; // { peerId, name, roomId, clientId }
  ws._replaced = false; // 同一客户端重连替换旧连接后，旧连接的事件全部忽略

  // 心跳保活：手机锁屏/切网/NAT 超时后 TCP 可能半开（收不到 FIN），
  // 服务器若不下发 ping 就无法察觉，房间里会残留「僵尸成员」——
  // 新加入者向僵尸发起 P2P 永远无响应，画面黑屏、在线数虚高。
  // 定期 ping，一个周期内无 pong 则强制断开（触发 close → leave，清理房间）。
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  const leave = () => {
    if (!me) return;
    const { peerId, roomId, name } = me;
    me = null;
    if (ws._replaced) return; // 旧连接已被同会话的新连接替换，peer-left 已在替换时广播
    const room = rooms.get(roomId);
    if (!room) return;
    room.delete(peerId);
    if (room.size === 0) {
      rooms.delete(roomId);
    } else {
      broadcast(room, { type: 'peer-left', peerId, name });
    }
    console.log(`[-] ${name} 离开房间 ${roomId}（剩余 ${room.size} 人）`);
  };

  ws.on('message', (raw, isBinary) => {
    if (ws._replaced) return;
    if (isBinary) return;
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'join': {
        if (me) return; // 一个连接只加入一个房间
        const roomId = String(msg.room ?? '').trim().slice(0, 64);
        if (!roomId) {
          sendTo(ws, { type: 'error', message: '房间 ID 不能为空' });
          return;
        }
        const name = String(msg.name ?? '').trim().slice(0, 32) || '匿名';
        // 同一页面自动重连时携带稳定 clientId：立即替换旧连接，不等心跳超时，
        // 避免半开旧连接残留成僵尸成员（新客户端会把自己旧 peerId 当成他人去建连）。
        const clientId = String(msg.clientId ?? '').trim().slice(0, 64);

        let room = rooms.get(roomId);
        if (!room) {
          room = new Map();
          rooms.set(roomId, room);
        }

        if (clientId) {
          for (const [oldId, old] of [...room]) {
            if (old.clientId !== clientId) continue;
            old.ws._replaced = true;
            room.delete(oldId);
            broadcast(room, { type: 'peer-left', peerId: oldId, name: old.name });
            try { old.ws.close(4000, 'session replaced'); } catch { /* 忽略 */ }
            console.log(`[~] ${old.name} 的旧连接已被同会话新连接替换（房间 ${roomId}）`);
          }
        }

        const peerId = crypto.randomUUID();
        me = { peerId, name, roomId, clientId };
        room.set(peerId, { peerId, name, clientId, ws });

        // 告诉新成员房间内已有谁（新成员据此向每人发起 P2P 连接）
        sendTo(ws, {
          type: 'joined',
          peerId,
          room: roomId,
          peers: [...room.values()]
            .filter((p) => p.peerId !== peerId)
            .map(({ peerId: id, name: n }) => ({ peerId: id, name: n })),
        });
        // 通知老成员有新人加入
        broadcast(room, { type: 'peer-joined', peerId, name }, ws);
        console.log(`[+] ${name} 加入房间 ${roomId}（当前 ${room.size} 人）`);
        break;
      }

      case 'signal': {
        // 纯转发：offer / answer / ICE candidate 原样中转，服务器不解析、不缓存
        if (!me) return;
        const to = String(msg.to ?? '');
        const target = rooms.get(me.roomId)?.get(to);
        if (target) {
          sendTo(target.ws, { type: 'signal', from: me.peerId, data: msg.data });
        }
        break;
      }

      case 'leave':
        leave();
        break;

      default:
        break;
    }
  });

  ws.on('close', leave);
  ws.on('error', leave);
});

// 心跳定时器：每 25 秒向所有客户端发 ping；上一周期未收到 pong 的连接强制断开
const HEARTBEAT_MS = 25_000;
const heartbeatTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* 忽略 */ }
  }
}, HEARTBEAT_MS);
wss.on('close', () => clearInterval(heartbeatTimer));

// IPv6 双栈监听：'::' 同时接受 IPv4 与 IPv6 连接（Windows/Linux 均默认双栈）；
// 环境不支持（IPv6 被禁用/协议栈缺失）时回退 IPv4，且只回退一次防止死循环
let fallbackTried = false;
let listenHost = HOST; // 实际监听地址（回退 IPv4 后同步更新，日志才准确）
server.on('error', (err) => {
  if (!fallbackTried && HOST === '::' && ['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EINVAL'].includes(err.code)) {
    fallbackTried = true;
    listenHost = '0.0.0.0';
    console.log('⚠️ 当前环境不支持 IPv6 双栈监听（::），回退为 IPv4（0.0.0.0）…');
    server.listen(PORT, listenHost);
  } else if (err.code === 'EADDRINUSE') {
    console.error(`❌ 端口 ${PORT} 已被占用，请检查或用环境变量 PORT 指定其他端口`);
    process.exit(1);
  } else {
    console.error('❌ 监听失败:', err.message);
    process.exit(1);
  }
});

server.listen(PORT, listenHost, () => {
  const stack = listenHost === '::' ? 'IPv4 + IPv6 双栈' : (listenHost.includes(':') ? `IPv6 (${listenHost})` : `IPv4 (${listenHost})`);
  const hasTurn = buildIceConfig().iceServers.some((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.some((u) => String(u).startsWith('turn'));
  });
  console.log(`✅ P2P WebRTC 聊天室已启动: ${scheme}://localhost:${PORT} (${scheme.toUpperCase()})`);
  console.log(`   监听 ${stack}，端口 ${PORT}`);
  console.log(hasTurn ? '   ICE: STUN + TURN 中继（对称 NAT/移动网络可穿透）' : '   ICE: 仅 STUN（未配置 TURN_URLS，对称 NAT 下可能无法直连）');
  if (listenHost === '::' || listenHost.includes(':')) {
    console.log(`   本机 IPv6 访问: ${scheme}://[::1]:${PORT}`);
  }
  console.log('   局域网设备访问: ' + scheme + '://<本机IP>:' + PORT + '（自签名证书首次访问选择「继续访问」）');
});
