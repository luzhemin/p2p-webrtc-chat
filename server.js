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

/* ---------------- 静态文件服务 ---------------- */

function requestHandler(req, res) {
  (async () => {
    try {
      let urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (urlPath === '/') urlPath = '/index.html';
      // /img/* 映射到项目根目录 img/（favicon 等）
      let baseDir = PUBLIC_DIR;
      if (urlPath.startsWith('/img/')) {
        baseDir = IMG_DIR;
        urlPath = urlPath.slice(4);
      }
      const filePath = path.normalize(path.join(baseDir, urlPath));
      // 防目录穿越
      if (!filePath.startsWith(baseDir)) {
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

/** roomId -> Map<peerId, { peerId, name, ws }> */
const rooms = new Map();

function sendTo(ws, msg) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function broadcast(room, msg, exceptWs = null) {
  for (const p of room.values()) {
    if (p.ws !== exceptWs) sendTo(p.ws, msg);
  }
}

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  let me = null; // { peerId, name, roomId }

  const leave = () => {
    if (!me) return;
    const { peerId, roomId, name } = me;
    me = null;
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

        let room = rooms.get(roomId);
        if (!room) {
          room = new Map();
          rooms.set(roomId, room);
        }

        const peerId = crypto.randomUUID();
        me = { peerId, name, roomId };
        room.set(peerId, { peerId, name, ws });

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

// IPv6 双栈监听：'::' 同时接受 IPv4 与 IPv6 连接；环境不支持时回退 IPv4
server.on('error', (err) => {
  if (err.code === 'EADDRNOTAVAIL' && HOST === '::') {
    console.log('⚠️ 当前环境不支持 IPv6 监听（::），回退为 IPv4（0.0.0.0）…');
    server.listen(PORT, '0.0.0.0');
  } else if (err.code === 'EADDRINUSE') {
    console.error(`❌ 端口 ${PORT} 已被占用，请检查或用环境变量 PORT 指定其他端口`);
    process.exit(1);
  } else {
    console.error('❌ 监听失败:', err.message);
    process.exit(1);
  }
});

server.listen(PORT, HOST, () => {
  const stack = HOST === '::' ? 'IPv4 + IPv6 双栈' : `IPv4 (${HOST})`;
  console.log(`✅ P2P WebRTC 聊天室已启动: ${scheme}://localhost:${PORT} (${scheme.toUpperCase()})`);
  console.log(`   监听 ${stack}，端口 ${PORT}`);
  console.log(`   本机 IPv6 访问: ${scheme}://[::1]:${PORT}`);
  console.log('   局域网设备访问: ' + scheme + '://<本机IP>:' + PORT + '（自签名证书首次访问选择「继续访问」）');
});
