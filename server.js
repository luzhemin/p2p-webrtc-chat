import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { createAuditLog, formatDuration } from './audit-log.js';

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

/* ---------------- 安全响应头 ----------------
   页面本身没有内联脚本/内联样式（app.js、style.css 均为外部文件），
   因此可以给出相当严格的 CSP；frame-ancestors 'none' 同时防点击劫持。

   connect-src 必须显式带上 wss 源：CSP3 虽然规定 'self' 可匹配同源的
   wss:，但 WebKit（Safari / iOS）并不这么实现，只写 'self' 会让 iPhone
   上的信令连接被直接拦掉（WebSocket 构造函数抛 SecurityError）。
   这里按请求的 Host 头推导出本页实际使用的 ws/wss 源，范围与 'self' 等价。 */
function buildCsp(req) {
  // 仅接受 主机名 / IPv4 / [IPv6]（可带 :端口），与 HTTPS 跳转处的校验一致，
  // 避免把畸形 Host 头拼进 CSP 头里
  const rawHost = String(req?.headers?.host || '').trim();
  const m = rawHost.match(/^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.\-]+)(?::\d+)?$/);
  const wsSource = m ? `${scheme === 'https' ? 'wss' : 'ws'}://${m[0]}` : '';
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "media-src 'self' blob:",
    wsSource ? `connect-src 'self' ${wsSource}` : "connect-src 'self'",
    "font-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; ');
}

// 只放出本页面真正用到的媒体能力，其余一律关闭
const PERMISSIONS_POLICY =
  'camera=(self), microphone=(self), display-capture=(self), ' +
  'geolocation=(), payment=(), usb=(), serial=(), browsing-topics=()';

const STATUS_TEXT = {
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  429: 'Too Many Requests',
  503: 'Service Unavailable',
};

/** 所有响应统一附带的安全头；HSTS 仅在 HTTPS 模式下下发（HTTP 下无意义且会被忽略）。
 *  scheme 在文件后面才确定，但本函数只在请求处理时被调用，届时已初始化。 */
function securityHeaders(req) {
  const headers = {
    'Content-Security-Policy': buildCsp(req),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY', // 老浏览器兜底（CSP frame-ancestors 覆盖现代浏览器）
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': PERMISSIONS_POLICY,
  };
  if (scheme === 'https' && LIMITS.hstsMaxAge > 0) {
    headers['Strict-Transport-Security'] = `max-age=${LIMITS.hstsMaxAge}; includeSubDomains`;
  }
  return headers;
}

/* ---------------- 限流 / 容量上限（防资源耗尽） ----------------
   媒体走 P2P 不经服务器，服务器压力主要在连接数与信令消息量，
   因此这里限制的是「连接数、消息频率、房间/成员数量」这三类可被脚本放大的资源。
   全部可用环境变量覆盖，设 0 表示不限制。 */
function intFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

const LIMITS = {
  maxWsClients: intFromEnv('MAX_WS_CLIENTS', 128),              // 全局 WebSocket 连接上限
  maxConnPerIp: intFromEnv('MAX_CONN_PER_IP', 8),               // 单 IP 并发连接上限（HTTP + WS）
  maxRooms: intFromEnv('MAX_ROOMS', 64),                        // 房间数上限
  maxMembersPerRoom: intFromEnv('MAX_MEMBERS_PER_ROOM', 16),    // 单房间人数上限
  wsMsgBurst: intFromEnv('WS_MSG_BURST', 400),                  // 单连接消息突发额度
  wsMsgRefillPerSec: intFromEnv('WS_MSG_REFILL', 40),           // 单连接消息每秒回充
  httpBurst: intFromEnv('HTTP_BURST', 120),                     // 单 IP HTTP 请求突发额度
  httpRefillPerSec: intFromEnv('HTTP_REFILL', 20),              // 单 IP HTTP 请求每秒回充
  maxRawConnections: intFromEnv('MAX_RAW_CONNECTIONS', 512),    // 多路复用层并发 TCP 连接上限
  hstsMaxAge: intFromEnv('HSTS_MAX_AGE', 31536000),             // HSTS max-age（秒），0 = 不下发
};

// Origin 白名单：留空则沿用「Origin 必须与 Host 一致」的默认策略；
// 配置后只允许列出的 Origin（形如 https://chat.example.com,https://192.168.1.10:8887），
// 且此时不再放行「不带 Origin」的请求（便于只允许浏览器访问）。
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || '')
  .split(/[,;\s]+/)
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

/* ---------------- 审计日志（运行状况 + 会话追溯 + 访问审查） ----------------
   按天分文件的纯文本日志，默认保留 200 天（≥ 6 个月），记录：
     - 服务启停、连接被拒原因、加入/离开房间（含在线时长）、洪泛断开、未捕获异常
     - 每一条 HTTP 请求（时间 / IP / 方法 / 路径 / 状态码 / UA），以及只连不发数据的
       TCP 连接与 TLS 握手失败——这两类正是公网扫描最主要的痕迹，便于事后审查
   详见 audit-log.js。

   默认写到项目【同级】目录 ../chat-audit，刻意放在仓库之外：
     - 公开仓库里不应出现本机绝对路径，数据也不该被 git clean / 重新克隆冲掉
     - 该目录不在 Web 根目录下，外部无法通过 HTTP 读到
   可用 AUDIT_LOG_DIR 改位置、AUDIT_LOG_RETENTION_DAYS 改保留天数（0 = 永久）、
   AUDIT_MAX_FILE_MB 限制单日文件体积（默认 32MB，防被扫描刷爆磁盘）、
   AUDIT_LOG_CONNS=0 关闭纯连接事件、AUDIT_LOG=0 完全关闭。
   日志含房间号、昵称、来源 IP 与 UA，属于个人数据，目录权限已收紧到当前用户。 */
const AUDIT_DIR = process.env.AUDIT_LOG_DIR
  ? path.resolve(process.env.AUDIT_LOG_DIR)
  : path.resolve(__dirname, '..', 'chat-audit');
const AUDIT_RETENTION_DAYS = intFromEnv('AUDIT_LOG_RETENTION_DAYS', 200);
const AUDIT_MAX_FILE_MB = intFromEnv('AUDIT_MAX_FILE_MB', 32);
const AUDIT_LOG_CONNS = process.env.AUDIT_LOG_CONNS !== '0';
const audit = createAuditLog({
  dir: AUDIT_DIR,
  retentionDays: AUDIT_RETENTION_DAYS,
  enabled: process.env.AUDIT_LOG !== '0',
  maxFileMB: AUDIT_MAX_FILE_MB,
});
const STARTED_AT = Date.now();

/** 令牌桶：capacity 为突发额度，refillPerSec 为每秒回充速率。0 容量表示拒绝一切。 */
class TokenBucket {
  constructor(capacity, refillPerSec) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.tokens = capacity;
    this.last = Date.now();
  }
  take(cost = 1) {
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 1000) * this.refillPerSec);
    this.last = now;
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }
}

/** 客户端 IP（不信任 X-Forwarded-For：本服务直接面向局域网/公网，无反代）。
 *  既接受 http.IncomingMessage，也接受裸 net.Socket / tls.Socket（记录纯连接事件时用）。 */
function clientIp(req) {
  const sock = req?.socket || req;
  let ip = String(sock?.remoteAddress || '').trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7); // IPv4-mapped IPv6 归一为 IPv4
  if (ip === '::1') ip = '127.0.0.1';             // 回环归一，便于统一限额
  return ip || 'unknown';
}

/** 尽早把对端 IP 记在 socket 上。
 *  socket 一旦被关闭/销毁，remoteAddress 就可能取不到了（实测 Node 26 上
 *  「连上就断、没发过数据」的连接在 close 事件里 remoteAddress 为 undefined），
 *  而 CONN / clientError 恰恰是在那些时刻触发的，所以必须在连接建立时就取好。 */
function stampIp(socket) {
  socket._auditIp = clientIp(socket);
  return socket._auditIp;
}
function socketIp(socket) {
  return socket?._auditIp || clientIp(socket);
}

/** 请求路径：只取 pathname（丢掉查询串），并截断超长路径。
 *  不记录查询串是有意为之——本项目的房间号/昵称走 URL hash（不会发给服务器），
 *  查询串里一旦出现口令或令牌就没有必要落盘。 */
function requestPath(req) {
  try {
    const p = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    return p.length > 200 ? p.slice(0, 200) + '…' : p;
  } catch {
    return String(req.url || '').slice(0, 200) || '-';
  }
}

/** 清理 UA / Host 之类头部值：去掉控制字符并截断，避免污染日志行 */
function cleanHeader(v, max = 80) {
  const s = String(v || '').replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : (s || '-');
}

/** 记录一条 HTTP 访问：时间戳由 audit 统一加，这里只给 IP / 方法 / 路径 / 状态 / UA。
 *  扫描者留下的痕迹大多就是 404/403/405/429 与奇怪路径；正常 200 也一并记，
 *  这样「谁在什么时候来过」才有完整基线可对照。 */
function logHttpRequest(req, status) {
  if (!audit.enabled) return;
  audit.log('HTTP', {
    ip: clientIp(req),
    method: cleanHeader(req.method, 8),
    path: requestPath(req),
    status,
    host: cleanHeader(req.headers.host, 60),
    ua: cleanHeader(req.headers['user-agent'], 80),
  });
}

const ipBuckets = new Map();      // ip -> { bucket, lastSeen }
const ipConnections = new Map();  // ip -> 并发连接数
const IP_TTL_MS = 5 * 60_000;

/** 单 IP HTTP 请求是否放行（令牌桶） */
function httpAllowed(ip) {
  if (LIMITS.httpBurst <= 0) return true;
  let entry = ipBuckets.get(ip);
  if (!entry) {
    // 简单兜底：表过大时先清一遍过期项，避免被大量伪源 IP 撑爆内存
    if (ipBuckets.size > 20_000) sweepIdle();
    entry = { bucket: new TokenBucket(LIMITS.httpBurst, LIMITS.httpRefillPerSec), lastSeen: 0 };
    ipBuckets.set(ip, entry);
  }
  entry.lastSeen = Date.now();
  return entry.bucket.take(1);
}

function ipCanConnect(ip) {
  return LIMITS.maxConnPerIp <= 0 || (ipConnections.get(ip) || 0) < LIMITS.maxConnPerIp;
}
function ipAddConnection(ip) {
  ipConnections.set(ip, (ipConnections.get(ip) || 0) + 1);
}
function ipRemoveConnection(ip) {
  const n = (ipConnections.get(ip) || 0) - 1;
  if (n <= 0) ipConnections.delete(ip);
  else ipConnections.set(ip, n);
}

function sweepIdle() {
  const now = Date.now();
  for (const [ip, entry] of ipBuckets) {
    if (now - entry.lastSeen > IP_TTL_MS) ipBuckets.delete(ip);
  }
}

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

/** 统一响应出口：自动附加安全头，并按实际字节数补全 Content-Length
 *  （手写长度容易算错——'Method Not Allowed' 是 18 字节而不是 17，
 *   长度不符会让客户端解析器报 HPE_* 错误甚至挂住连接）。 */
function send(req, res, status, headers, body) {
  const buf = body === undefined || body === null
    ? null
    : (Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
  const out = { ...securityHeaders(req), ...headers };
  if (buf && out['Content-Length'] === undefined) out['Content-Length'] = buf.length;
  // 所有响应都经过这里，因此访问日志集中记一处即可（含 200/308/403/404/405/429）
  logHttpRequest(req, status);
  res.writeHead(status, out);
  res.end(buf ?? undefined); // HEAD 请求 Node 会自动只发头不发体
}

function requestHandler(req, res) {
  (async () => {
    try {
      // 只允许 GET / HEAD：TRACE、OPTIONS、POST、PUT 等一律 405。
      // 本服务是纯静态站 + 信令接口，没有任何需要写操作的方法；
      // 统一拒绝可避免被当作开放中继/探测入口（如 TRACE 回显、OPTIONS 探测）。
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        send(req, res, 405, {
          'Content-Type': 'text/plain; charset=utf-8',
          Allow: 'GET, HEAD',
          Connection: 'close',
        }, 'Method Not Allowed');
        return;
      }

      // 单 IP 请求限流：防脚本高频刷静态资源/接口耗尽带宽与文件描述符
      if (!httpAllowed(clientIp(req))) {
        send(req, res, 429, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Retry-After': '1',
          Connection: 'close',
        }, 'Too Many Requests');
        return;
      }

      let urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (urlPath === '/') urlPath = '/index.html';
      // ICE 配置接口：客户端建连前拉取（含 TURN，若已配置）
      if (urlPath === '/ice-config') {
        send(req, res, 200, {
          'Content-Type': MIME['.json'],
          'Cache-Control': 'no-store',
        }, JSON.stringify(buildIceConfig()));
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
        send(req, res, 403, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Forbidden');
        return;
      }
      const data = await readFile(filePath);
      send(req, res, 200, {
        'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-cache', // 静态资源每次变更后浏览器及时拉取
      }, data);
    } catch {
      send(req, res, 404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Not Found');
    }
  })();
}

/** 明文 HTTP 请求：308 永久重定向到 HTTPS（保留路径与查询参数）。
 *  从 Host 头取出主机名（去掉其携带的端口），统一拼接到 HTTPS 主端口 PORT 上，
 *  因此 http://<主机>:PORT 会自动升级为 https://<主机>:PORT/原路径。 */
function redirectToHttps(req, res) {
  // 非 GET/HEAD 的明文请求同样拒绝（与 HTTPS 侧一致）
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(req, res, 405, {
      'Content-Type': 'text/plain; charset=utf-8',
      Allow: 'GET, HEAD',
      Connection: 'close',
    }, 'Method Not Allowed');
    return;
  }
  if (!httpAllowed(clientIp(req))) {
    send(req, res, 429, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Retry-After': '1',
      Connection: 'close',
    }, 'Too Many Requests');
    return;
  }
  const rawHost = String(req.headers.host || '').trim();
  // 仅接受 主机名 / IPv4 / [IPv6]（可带 :端口），防止恶意 Host 头注入跳转地址
  const m = rawHost.match(/^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.\-]+)(?::\d+)?$/);
  const host = m ? m[1] : 'localhost';
  const url = String(req.url || '/');
  const targetPath = url.startsWith('/') ? url : '/';
  const location = `https://${host}:${PORT}${targetPath}`;
  // 重定向响应也带安全头：HSTS 在此处下发才能真正被浏览器缓存
  send(req, res, 308, {
    Location: location,
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'close',
  }, `Redirecting to ${location}\n`);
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

// 信令消息（SDP/ICE）通常只有几 KB，限制单条消息上限避免异常/恶意大包占满内存。
// noServer：握手由下方 upgrade 监听器自行完成，以便在握手【之前】就做
// Origin 白名单、单 IP 连接数、全局连接数与握手限流，避免为滥用连接付 TLS/WS 握手成本。
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

/** Origin 校验：浏览器跨站 WebSocket 不受同源策略限制，必须自己挡。
 *  - 配置了 ALLOWED_ORIGINS：只允许白名单内的 Origin，且拒绝不带 Origin 的请求；
 *  - 未配置：默认要求 Origin 与 Host 一致（同源），并放行不带 Origin 的非浏览器客户端
 *    （如 scripts/test-signaling.mjs、移动端原生客户端）。 */
function originAllowed(req) {
  const origin = String(req.headers.origin || '').trim();
  if (!origin) return ALLOWED_ORIGINS.length === 0;
  const normalized = origin.toLowerCase();
  if (ALLOWED_ORIGINS.length) return ALLOWED_ORIGINS.includes(normalized);
  let originHost = '';
  try { originHost = new URL(origin).host.toLowerCase(); } catch { return false; } // 非法/`null` Origin 一律拒绝
  return originHost === String(req.headers.host || '').trim().toLowerCase();
}

/** 握手阶段直接以 HTTP 状态码拒绝（不完成 WS 升级），并记入审计日志 */
function rejectUpgrade(socket, status, reason, ip) {
  const text = STATUS_TEXT[status] || 'Error';
  const body = Buffer.from(text, 'utf8');
  const head =
    `HTTP/1.1 ${status} ${text}\r\n` +
    'Connection: close\r\n' +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    `Content-Length: ${body.length}\r\n` +
    '\r\n';
  try { socket.end(Buffer.concat([Buffer.from(head, 'latin1'), body])); } catch { /* 忽略 */ }
  try { socket.destroy(); } catch { /* 忽略 */ }
  audit.log('REJECT', { ip: ip || '-', status, reason });
}

server.on('upgrade', (req, socket, head) => {
  const ip = clientIp(req);
  let urlPath = '';
  try { urlPath = new URL(req.url, 'http://localhost').pathname; } catch { /* 保持空 */ }
  if (urlPath !== '/ws') { rejectUpgrade(socket, 404, 'path', ip); return; }
  if (!httpAllowed(ip)) { rejectUpgrade(socket, 429, 'http-rate', ip); return; }       // 握手也计入限流
  if (!ipCanConnect(ip)) { rejectUpgrade(socket, 429, 'per-ip-conn', ip); return; }    // 单 IP 连接数上限
  if (LIMITS.maxWsClients > 0 && wss.clients.size >= LIMITS.maxWsClients) {           // 全局连接数上限
    rejectUpgrade(socket, 503, 'global-cap', ip);
    return;
  }
  if (!originAllowed(req)) { rejectUpgrade(socket, 403, 'origin', ip); return; }       // Origin 白名单/同源

  wss.handleUpgrade(req, socket, head, (ws) => {
    ipAddConnection(ip);
    ws.once('close', () => ipRemoveConnection(ip));
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws, req) => {
  const ip = clientIp(req);
  // 单连接消息限流：按字节计价（大消息扣更多令牌），超限直接断开并清理房间。
  // 正常信令（SDP/ICE  trickle）远低于此额度，突发额度足够覆盖多人同时建连。
  ws.msgBucket = new TokenBucket(LIMITS.wsMsgBurst, LIMITS.wsMsgRefillPerSec);

  let me = null; // { peerId, name, roomId, clientId, joinedAt }
  ws._replaced = false; // 同一客户端重连替换旧连接后，旧连接的事件全部忽略
  ws._dead = false;     // 心跳超时被强制断开（用于在审计日志里区分原因）

  // 心跳保活：手机锁屏/切网/NAT 超时后 TCP 可能半开（收不到 FIN），
  // 服务器若不下发 ping 就无法察觉，房间里会残留「僵尸成员」——
  // 新加入者向僵尸发起 P2P 永远无响应，画面黑屏、在线数虚高。
  // 定期 ping，一个周期内无 pong 则强制断开（触发 close → leave，清理房间）。
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  /** 离开房间并记录审计日志；reason 区分主动离开 / 连接断开 / 心跳超时 / 异常 */
  const leave = (reason = 'close') => {
    if (!me) return;
    const { peerId, roomId, name, joinedAt } = me;
    const duration = formatDuration(Date.now() - (joinedAt || Date.now()));
    me = null;
    if (ws._replaced) return; // 旧连接已被同会话的新连接替换，peer-left 已在替换时广播
    const room = rooms.get(roomId);
    audit.log('LEAVE', {
      room: roomId, name, ip,
      peer: peerId.slice(0, 8),
      duration,
      reason,
      remain: room ? Math.max(0, room.size - 1) : 0,
    });
    if (!room) return;
    room.delete(peerId);
    if (room.size === 0) {
      rooms.delete(roomId);
    } else {
      broadcast(room, { type: 'peer-left', peerId, name });
    }
  };

  ws.on('message', (raw, isBinary) => {
    if (ws._replaced) return;
    if (isBinary) return;
    // 消息限流：按字节计价（每 512 字节 1 个令牌），超出突发额度即断开，
    // 防止单个连接用海量信令消息占满服务器 CPU/内存/上行带宽。
    // close() 是异步的，关闭握手完成前仍会收到排队中的消息，
    // 因此用标志位保证「断开 + 日志」每个连接只发生一次，避免刷屏。
    if (!ws.msgBucket.take(Math.max(1, Math.ceil(raw.length / 512)))) {
      if (!ws._overloaded) {
        ws._overloaded = true;
        audit.log('FLOOD', { ip, room: me?.roomId ?? '-', peer: me?.peerId.slice(0, 8) ?? '-', reason: 'ws-msg-rate' });
        try { ws.close(4008, 'Too many messages'); } catch { ws.terminate(); }
      }
      return;
    }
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
          // 房间数上限：防止脚本枚举房间 ID 无限创建 Map 占满内存
          if (LIMITS.maxRooms > 0 && rooms.size >= LIMITS.maxRooms) {
            sendTo(ws, { type: 'error', message: '服务器房间数已达上限，请稍后再试' });
            audit.log('REJECT', { ip, status: 4029, reason: 'room-limit', room: roomId });
            try { ws.close(4029, 'Room limit reached'); } catch { /* 忽略 */ }
            return;
          }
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
            audit.log('REPLACE', { room: roomId, name: old.name, ip, peer: oldId.slice(0, 8), reason: 'same-clientId' });
          }
        }

        // 单房间人数上限（P2P 全网格建连，人数越多每个新成员要发起的连接数线性增长）
        if (LIMITS.maxMembersPerRoom > 0 && room.size >= LIMITS.maxMembersPerRoom) {
          sendTo(ws, { type: 'error', message: `房间人数已达上限（${LIMITS.maxMembersPerRoom} 人）` });
          audit.log('REJECT', { ip, status: 4029, reason: 'room-full', room: roomId });
          try { ws.close(4029, 'Room is full'); } catch { /* 忽略 */ }
          return;
        }

        const peerId = crypto.randomUUID();
        me = { peerId, name, roomId, clientId, joinedAt: Date.now() };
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
        audit.log('JOIN', {
          room: roomId, name, ip,
          peer: peerId.slice(0, 8),
          client: clientId ? clientId.slice(0, 8) : '-',
          size: room.size,
        });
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
        leave('client');
        break;

      default:
        break;
    }
  });

  // close/error 会带上事件参数（关闭码、Error 对象），不能直接当 leave 用，
  // 否则 reason 会变成数字或 Error 字符串写进日志
  ws.on('close', () => leave(ws._dead ? 'heartbeat-timeout' : 'close'));
  ws.on('error', () => leave('error'));
});

// 心跳定时器：每 25 秒向所有客户端发 ping；上一周期未收到 pong 的连接强制断开
const HEARTBEAT_MS = 25_000;
const heartbeatTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws._dead = true; ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* 忽略 */ }
  }
}, HEARTBEAT_MS);

// 定期清理长期不活跃的 IP 限流记录，避免 Map 随访问来源增长
const sweepTimer = setInterval(sweepIdle, 60_000);

wss.on('close', () => {
  clearInterval(heartbeatTimer);
  clearInterval(sweepTimer);
});

// IPv6 双栈监听：'::' 同时接受 IPv4 与 IPv6 连接（Windows/Linux 均默认双栈）；
// 环境不支持（IPv6 被禁用/协议栈缺失）时回退 IPv4，且只回退一次防止死循环。
//
// HTTPS 模式下在【同一端口】做多路复用：用 net.Server 窥探每条连接的首块数据——
//   首字节为 TLS 握手记录（0x16 0x03）→ 交给 HTTPS server（含 wss 信令）正常处理；
//   明文 HTTP → 交给 redirectServer 返回 308，自动升级到 https://同主机:PORT/原路径。
// 这样 http://<IP>:8887 与 https://<IP>:8887 都能访问，HTTP 自动升级。
// 关键顺序：先 emit('connection') 交给协议服务器，再 unshift 回推首块数据，最后 resume；
// 若把 unshift 放在 emit 之前，TLS 引擎会读不到 ClientHello 导致握手失败。
let listenTarget = server;
if (scheme === 'https') {
  const redirectServer = http.createServer(redirectToHttps);
  let rawConnections = 0; // 多路复用层并发 TCP 连接数
  listenTarget = net.createServer((socket) => {
    // 连接数上限：超出直接断开，防止连接洪泛耗尽文件描述符/内存
    if (LIMITS.maxRawConnections > 0 && rawConnections >= LIMITS.maxRawConnections) {
      socket.destroy();
      return;
    }
    rawConnections++;
    // 纯连接事件：只连不发数据就断开，是端口扫描最典型的痕迹（比任何 HTTP 404 都更早出现）。
    // 用 gotData / connLogged 两个标志保证每条连接最多记一次。
    // 注意：连接数超限（rawConnections 上限）的拒绝【故意不记】——真被打洪流时
    // 每条都记等于用日志本身把自己再 DoS 一次，这类事件交给 WS 层的 REJECT 记录即可。
    const ip = stampIp(socket); // 连接建立时立刻取 IP，别等 close 时再取（那时可能已为空）
    let gotData = false;
    let connLogged = false;
    const logConn = (reason, extra = {}) => {
      if (connLogged || !AUDIT_LOG_CONNS || !audit.enabled) return;
      connLogged = true;
      audit.log('CONN', { ip, reason, ...extra });
    };
    const timer = setTimeout(() => { logConn('idle-timeout'); socket.destroy(); }, 15_000); // 15 秒内未发送任何数据则断开（防端口扫描挂连接）
    socket.once('close', () => { clearTimeout(timer); rawConnections--; if (!gotData) logConn('closed-without-data'); });
    socket.once('error', () => { clearTimeout(timer); socket.destroy(); });
    socket.once('data', (chunk) => {
      gotData = true;
      clearTimeout(timer);
      socket.pause();
      const isTls = chunk.length >= 2 && chunk[0] === 0x16 && chunk[1] === 0x03; // TLS Handshake 记录
      (isTls ? server : redirectServer).emit('connection', socket);
      socket.unshift(chunk); // 把已读取的首块数据放回流中，交给真正的协议服务器
      socket.resume();
    });
  });

  // TLS 握手失败（扫描器发的畸形 ClientHello、非 TLS 协议探测等）
  server.on('tlsClientError', (err, tlsSocket) => {
    if (!AUDIT_LOG_CONNS || !audit.enabled) return;
    audit.log('CONN', { ip: socketIp(tlsSocket), reason: 'tls-error', detail: cleanHeader(err.code || err.message, 60) });
  });
  // 明文 HTTP 侧的畸形请求（解析失败），同样属于探测痕迹
  redirectServer.on('clientError', onClientError);
  redirectServer.on('connection', stampIp);
}

// 协议层解析失败的请求：HTTPS 模式下来自加密后的畸形 HTTP，纯 HTTP 模式下就是明文畸形请求。
// 显式 destroy 以保持与 Node 默认行为一致（加了监听器后不再自动处理）。
function onClientError(err, socket) {
  if (AUDIT_LOG_CONNS && audit.enabled) {
    audit.log('CONN', { ip: socketIp(socket), reason: 'bad-request', detail: cleanHeader(err.code || err.message, 60) });
  }
  try { socket.destroy(); } catch { /* 忽略 */ }
}
server.on('clientError', onClientError);
// 连接建立时就把对端 IP 记下来，供 clientError / tlsClientError 使用
server.on('connection', stampIp);

let fallbackTried = false;
let listenHost = HOST; // 实际监听地址（回退 IPv4 后同步更新，日志才准确）
listenTarget.on('error', (err) => {
  if (!fallbackTried && HOST === '::' && ['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EINVAL'].includes(err.code)) {
    fallbackTried = true;
    listenHost = '0.0.0.0';
    console.log('⚠️ 当前环境不支持 IPv6 双栈监听（::），回退为 IPv4（0.0.0.0）…');
    listenTarget.listen(PORT, listenHost);
  } else if (err.code === 'EADDRINUSE') {
    console.error(`❌ 端口 ${PORT} 已被占用，请检查或用环境变量 PORT 指定其他端口`);
    audit.log('ERROR', { stage: 'listen', code: err.code, message: err.message });
    process.exit(1);
  } else {
    console.error('❌ 监听失败:', err.message);
    audit.log('ERROR', { stage: 'listen', code: err.code, message: err.message });
    process.exit(1);
  }
});

listenTarget.listen(PORT, listenHost, () => {
  const stack = listenHost === '::' ? 'IPv4 + IPv6 双栈' : (listenHost.includes(':') ? `IPv6 (${listenHost})` : `IPv4 (${listenHost})`);
  const hasTurn = buildIceConfig().iceServers.some((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.some((u) => String(u).startsWith('turn'));
  });
  console.log(`✅ P2P WebRTC 聊天室已启动: ${scheme}://localhost:${PORT} (${scheme.toUpperCase()})`);
  console.log(`   监听 ${stack}，端口 ${PORT}`);
  if (scheme === 'https') {
    console.log(`   HTTP 自动升级: http://<本机IP>:${PORT} → 308 → https://<同主机>:${PORT}`);
  }
  console.log(hasTurn ? '   ICE: STUN + TURN 中继（对称 NAT/移动网络可穿透）' : '   ICE: 仅 STUN（未配置 TURN_URLS，对称 NAT 下可能无法直连）');
  console.log(
    `   安全: CSP/nosniff/防框${scheme === 'https' && LIMITS.hstsMaxAge > 0 ? '/HSTS' : ''} | ` +
    `Origin: ${ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS.join(', ') : '与 Host 同源'}`,
  );
  console.log(
    `   限流: HTTP ${LIMITS.httpBurst}/${LIMITS.httpRefillPerSec}ps | ` +
    `WS ${LIMITS.wsMsgBurst}/${LIMITS.wsMsgRefillPerSec}ps | ` +
    `连接 全局${LIMITS.maxWsClients || '∞'}/单IP${LIMITS.maxConnPerIp || '∞'} | ` +
    `房间 ${LIMITS.maxRooms || '∞'}×${LIMITS.maxMembersPerRoom || '∞'}人`,
  );
  if (listenHost === '::' || listenHost.includes(':')) {
    console.log(`   本机 IPv6 访问: ${scheme}://[::1]:${PORT}`);
  }
  console.log('   局域网设备访问: ' + scheme + '://<本机IP>:' + PORT + '（自签名证书首次访问选择「继续访问」）');

  // 结构化启动记录：出问题时能一眼确认「当时跑的是哪个版本、什么配置、日志存在哪」
  audit.log('START', {
    scheme,
    port: PORT,
    listen: listenHost,
    node: process.version,
    pid: process.pid,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone || '-',
    ice: hasTurn ? 'stun+turn' : 'stun',
    origin: ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS.join(',') : 'same-host',
    limits: `ws=${LIMITS.maxWsClients || 'inf'}/ip=${LIMITS.maxConnPerIp || 'inf'}` +
      `/msg=${LIMITS.wsMsgBurst}@${LIMITS.wsMsgRefillPerSec}ps` +
      `/rooms=${LIMITS.maxRooms || 'inf'}x${LIMITS.maxMembersPerRoom || 'inf'}`,
    auditDir: audit.enabled ? AUDIT_DIR : 'off',
    retentionDays: AUDIT_RETENTION_DAYS || 'forever',
  });
});

/* ---------------- 进程退出与异常：保证审计日志收尾 ---------------- */

function shutdown(signal, exitCode = 0) {
  audit.log('STOP', {
    signal,
    uptime: formatDuration(Date.now() - STARTED_AT),
    rooms: rooms.size,
    clients: wss.clients.size,
    exitCode,
  });
  audit.close();
  // 日志是异步流，给一点时间落盘再退出
  setTimeout(() => process.exit(exitCode), 150).unref?.();
}

process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGHUP', () => shutdown('SIGHUP', 0)); // Windows 下一般不触发，保留兼容

process.on('uncaughtException', (err) => {
  audit.log('ERROR', { stage: 'uncaughtException', message: err?.message, stack: String(err?.stack || '').split('\n')[1]?.trim() || '-' });
  console.error('❌ 未捕获异常:', err);
  shutdown('uncaughtException', 1);
});

process.on('unhandledRejection', (reason) => {
  audit.log('ERROR', { stage: 'unhandledRejection', message: String(reason?.message || reason).slice(0, 200) });
  console.error('❌ 未处理的 Promise 拒绝:', reason);
});

// 兜底：进程退出前确保日志流结束（正常路径由 shutdown() 处理）
process.on('exit', () => { try { audit.close(); } catch { /* 忽略 */ } });
