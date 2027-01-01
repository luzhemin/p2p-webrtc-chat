// ==============================================================================
//  audit-report.mjs -- 审计日志查看 / 追溯工具
// ==============================================================================
//
//  读取 server.js 写出的 audit-YYYY-MM-DD.log，给出易读的汇总与明细。
//
//  用法:
//    node scripts/audit-report.mjs                 # 最近 7 天概览
//    node scripts/audit-report.mjs --days 30       # 最近 30 天概览
//    node scripts/audit-report.mjs 2027-01-02      # 某一天的明细（逐条事件 + 房间汇总）
//    node scripts/audit-report.mjs --room 房间A    # 跨所有日志追溯某个房间号
//    node scripts/audit-report.mjs --ip 192.168.1.5
//
//  日志目录与 server.js 使用同一套解析规则（AUDIT_LOG_DIR 环境变量优先）。
// ==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLine } from '../audit-log.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const AUDIT_DIR = process.env.AUDIT_LOG_DIR
  ? path.resolve(process.env.AUDIT_LOG_DIR)
  : path.resolve(ROOT, '..', 'chat-audit');

const FILE_RE = /^audit-(\d{4}-\d{2}-\d{2})\.log$/;

/** "1h23m45s" / "23m45s" / "45s" -> 毫秒 */
function parseDuration(s) {
  const m = /^(\d+)h(?:(\d+)m)?(?:(\d+)s)?$|^(\d+)m(?:(\d+)s)?$|^(\d+)s$/.exec(String(s || ''));
  if (!m) return 0;
  if (m[1] !== undefined) return ((+m[1]) * 3600 + (+(m[2] || 0)) * 60 + +(m[3] || 0)) * 1000;
  if (m[4] !== undefined) return (+m[4] * 60 + +(m[5] || 0)) * 1000;
  return +m[6] * 1000;
}

function formatDuration(ms) {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${h ? h + 'h' : ''}${h || m ? String(m).padStart(2, '0') + 'm' : ''}${sec}s`;
}

function listDays() {
  let names = [];
  try { names = fs.readdirSync(AUDIT_DIR); } catch { return []; }
  return names
    .map((n) => FILE_RE.exec(n)?.[1])
    .filter(Boolean)
    .sort();
}

function readDay(day) {
  const file = path.join(AUDIT_DIR, `audit-${day}.log`);
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return text.split(/\r?\n/).filter(Boolean).map(parseLine).filter(Boolean);
}

function readAll() {
  const out = [];
  for (const day of listDays()) out.push(...readDay(day));
  return out;
}

const count = (events, type) => events.filter((e) => e.event === type).length;
const unique = (events, key) => new Set(events.map((e) => e.fields[key]).filter(Boolean)).size;

/* ------------------------------- 概览 ------------------------------- */

function overview(days) {
  console.log(`审计日志目录: ${AUDIT_DIR}`);
  if (!fs.existsSync(AUDIT_DIR)) {
    console.log('（目录尚不存在，服务还没写过日志）');
    return;
  }
  const available = listDays();
  if (!available.length) {
    console.log('（暂无日志文件）');
    return;
  }
  const picked = days ? available.slice(-days) : available.slice(-7);
  console.log(`可用日志: ${available.length} 天（${available[0]} ~ ${available[available.length - 1]}）`);
  console.log('');
  console.log('日期          事件   HTTP  CONN  JOIN  LEAVE  REJECT  FLOOD  ERROR  房间  用户  累计在线');
  console.log('-'.repeat(92));
  const zero = { events: 0, http: 0, conn: 0, join: 0, leave: 0, reject: 0, flood: 0, error: 0, ms: 0 };
  let totals = { ...zero };
  for (const day of picked) {
    const ev = readDay(day);
    const ms = ev.filter((e) => e.event === 'LEAVE').reduce((a, e) => a + parseDuration(e.fields.duration), 0);
    const row = {
      day,
      events: ev.length,
      http: count(ev, 'HTTP'),
      conn: count(ev, 'CONN'),
      join: count(ev, 'JOIN'),
      leave: count(ev, 'LEAVE'),
      reject: count(ev, 'REJECT'),
      flood: count(ev, 'FLOOD'),
      error: count(ev, 'ERROR'),
      rooms: unique(ev.filter((e) => e.event === 'JOIN'), 'room'),
      users: unique(ev.filter((e) => e.event === 'JOIN'), 'name'),
      ms,
    };
    console.log(
      `${row.day}  ${String(row.events).padStart(5)}  ${String(row.http).padStart(5)}  ${String(row.conn).padStart(5)}` +
      `  ${String(row.join).padStart(5)}  ${String(row.leave).padStart(6)}` +
      `  ${String(row.reject).padStart(6)}  ${String(row.flood).padStart(5)}  ${String(row.error).padStart(5)}` +
      `  ${String(row.rooms).padStart(4)}  ${String(row.users).padStart(4)}  ${formatDuration(row.ms).padStart(9)}`,
    );
    for (const k of Object.keys(zero)) totals[k] += row[k];
  }
  console.log('-'.repeat(92));
  console.log(
    `合计          ${String(totals.events).padStart(5)}  ${String(totals.http).padStart(5)}  ${String(totals.conn).padStart(5)}` +
    `  ${String(totals.join).padStart(5)}  ${String(totals.leave).padStart(6)}` +
    `  ${String(totals.reject).padStart(6)}  ${String(totals.flood).padStart(5)}  ${String(totals.error).padStart(5)}` +
    `                                    ${formatDuration(totals.ms).padStart(9)}`,
  );
  console.log('');
  console.log('提示: npm run audit -- --scan 可查看扫描/探测活动分析（按 IP、路径、UA 聚合）');
}

/* ------------------------- 扫描 / 探测活动分析 -------------------------
   面向「公网是否有人在扫我」这个场景：把访问日志按 IP、路径、UA 聚合，
   重点看非 2xx/3xx 的请求和只连不发的 TCP 连接。 */
function scanReport(days) {
  const available = listDays();
  if (!available.length) {
    console.log(`审计日志目录 ${AUDIT_DIR} 下暂无日志`);
    return;
  }
  const picked = days ? available.slice(-days) : available;
  const all = [];
  for (const day of picked) all.push(...readDay(day));
  console.log(`审计日志目录: ${AUDIT_DIR}`);
  console.log(`分析范围: ${picked.length} 天（${picked[0]} ~ ${picked[picked.length - 1]}），共 ${all.length} 条事件`);
  console.log('');

  const http = all.filter((e) => e.event === 'HTTP');
  const conns = all.filter((e) => e.event === 'CONN');

  // 状态码分布
  const byStatus = new Map();
  for (const e of http) {
    const s = String(e.fields.status || '?');
    byStatus.set(s, (byStatus.get(s) || 0) + 1);
  }
  console.log('=== HTTP 状态码分布 ===');
  if (!byStatus.size) console.log('  （暂无 HTTP 记录）');
  for (const [s, n] of [...byStatus].sort((a, b) => b[1] - a[1])) {
    const label = s.startsWith('2') ? '成功' : s.startsWith('3') ? '跳转' : s.startsWith('4') ? '客户端错误' : s.startsWith('5') ? '服务端错误' : '';
    console.log(`  ${s} ${label ? '(' + label + ')' : ''}  ${String(n).padStart(6)}`);
  }
  console.log('');

  // 异常请求（状态码 >= 400，即扫描探测留下的主要痕迹）按 IP / 路径聚合
  const abnormal = http.filter((e) => Number(e.fields.status || 0) >= 400);
  const top = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n);

  const byIp = new Map();
  for (const e of abnormal) byIp.set(e.fields.ip || '-', (byIp.get(e.fields.ip || '-') || 0) + 1);
  console.log(`=== 异常请求（状态码 >= 400）Top IP，共 ${abnormal.length} 条 ===`);
  if (!byIp.size) console.log('  （无）');
  for (const [ip, n] of top(byIp, 15)) console.log(`  ${String(n).padStart(6)}  ${ip}`);
  console.log('');

  const byPath = new Map();
  for (const e of abnormal) byPath.set(e.fields.path || '-', (byPath.get(e.fields.path || '-') || 0) + 1);
  console.log(`=== 被探测的路径 Top 20 ===`);
  if (!byPath.size) console.log('  （无）');
  for (const [p, n] of top(byPath, 20)) console.log(`  ${String(n).padStart(6)}  ${p}`);
  console.log('');

  const byUa = new Map();
  for (const e of http) {
    const ua = e.fields.ua || '-';
    byUa.set(ua, (byUa.get(ua) || 0) + 1);
  }
  console.log(`=== 访问来源 UA Top 15（扫描器 UA 通常一眼可辨）===`);
  if (!byUa.size) console.log('  （无）');
  for (const [ua, n] of top(byUa, 15)) console.log(`  ${String(n).padStart(6)}  ${ua}`);
  console.log('');

  // 纯连接事件（没发任何 HTTP 数据就断开 / TLS 握手失败）
  const connByReason = new Map();
  const connByIp = new Map();
  for (const e of conns) {
    const r = e.fields.reason || '-';
    connByReason.set(r, (connByReason.get(r) || 0) + 1);
    const ip = e.fields.ip || '-';
    connByIp.set(ip, (connByIp.get(ip) || 0) + 1);
  }
  console.log(`=== 纯 TCP 连接事件（端口扫描痕迹），共 ${conns.length} 条 ===`);
  if (!conns.length) {
    console.log('  （无）');
  } else {
    console.log('  按原因:');
    for (const [r, n] of top(connByReason, 10)) console.log(`    ${String(n).padStart(6)}  ${r}`);
    console.log('  按 IP Top 15:');
    for (const [ip, n] of top(connByIp, 15)) console.log(`    ${String(n).padStart(6)}  ${ip}`);
  }
  console.log('');

  // 本机 / 局域网 vs 公网来源粗分（仅按常见私网段判断，方便快速判断噪声来源）
  const isPrivate = (ip) =>
    /^(127\.|10\.|192\.168\.|169\.254\.)/.test(ip) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    /^(::1|f[cd][0-9a-f]{2}:|fe80:)/i.test(ip);
  // 'unknown' 是取不到对端地址的少数事件（如连接被对端直接 RST），单独列出，别混进公网统计
  const ips = all.map((e) => e.fields.ip).filter((ip) => ip && ip !== 'unknown');
  const pub = new Set(ips.filter((ip) => !isPrivate(ip)));
  const priv = new Set(ips.filter(isPrivate));
  const unknownCount = all.filter((e) => e.fields.ip === 'unknown' || !e.fields.ip).length;
  console.log('=== 来源概览 ===');
  console.log(`  公网 IP 数: ${pub.size}    内网/本机 IP 数: ${priv.size}    无来源地址的事件: ${unknownCount}`);
  if (pub.size && pub.size <= 40) console.log(`  公网 IP: ${[...pub].sort().join(', ')}`);
  else if (pub.size) console.log('  公网 IP 较多，用 --ip <地址> 逐个查看，或按上面的 Top IP 排查');
}

/* ------------------------------- 单日明细 ------------------------------- */

function detail(day) {
  const ev = readDay(day);
  if (!ev.length) {
    console.log(`${day} 没有日志记录`);
    return;
  }
  console.log(`=== ${day} 明细（共 ${ev.length} 条）===`);
  console.log('');
  for (const e of ev) {
    const pairs = Object.entries(e.fields)
      .filter(([k]) => !['ts'].includes(k))
      .map(([k, v]) => `${k}=${v}`)
      .join(' ');
    console.log(`${e.ts.slice(11)} ${e.event.padEnd(7)} ${pairs}`);
  }

  // 按房间汇总
  const byRoom = new Map();
  for (const e of ev) {
    if (!['JOIN', 'LEAVE', 'REPLACE', 'FLOOD'].includes(e.event)) continue;
    const room = e.fields.room || '-';
    if (!byRoom.has(room)) byRoom.set(room, []);
    byRoom.get(room).push(e);
  }
  if (byRoom.size) {
    console.log('');
    console.log('=== 按房间汇总 ===');
    for (const [room, list] of byRoom) {
      const joins = list.filter((e) => e.event === 'JOIN');
      const leaves = list.filter((e) => e.event === 'LEAVE');
      const ms = leaves.reduce((a, e) => a + parseDuration(e.fields.duration), 0);
      const names = [...new Set(joins.map((e) => e.fields.name).filter(Boolean))];
      console.log(`\n房间 ${room}`);
      console.log(`  进入 ${joins.length} 次 / 离开 ${leaves.length} 次 / 累计在线 ${formatDuration(ms)}`);
      if (names.length) console.log(`  参与者: ${names.join('、')}`);
      const ips = [...new Set(list.map((e) => e.fields.ip).filter(Boolean))];
      if (ips.length) console.log(`  来源 IP: ${ips.join('、')}`);
    }
  }
}

/* ------------------------------- 条件追溯 ------------------------------- */

function trace(field, value) {
  const all = readAll();
  const hits = all.filter((e) => e.fields[field] === value || String(e.fields[field] || '').includes(value));
  if (!hits.length) {
    console.log(`没有找到 ${field}=${value} 的记录`);
    return;
  }
  console.log(`=== ${field}=${value} 的全部记录（${hits.length} 条）===`);
  for (const e of hits) {
    const pairs = Object.entries(e.fields).map(([k, v]) => `${k}=${v}`).join(' ');
    console.log(`${e.ts} ${e.event.padEnd(7)} ${pairs}`);
  }
}

/* ------------------------------- 入口 ------------------------------- */

const argv = process.argv.slice(2);
if (!argv.length || argv[0] === '--days') {
  const days = argv[0] === '--days' ? Number(argv[1]) : undefined;
  overview(Number.isFinite(days) && days > 0 ? days : undefined);
} else if (argv[0] === '--scan') {
  const days = argv[1] && Number(argv[1]) > 0 ? Number(argv[1]) : undefined;
  scanReport(days);
} else if (/^\d{4}-\d{2}-\d{2}$/.test(argv[0])) {
  detail(argv[0]);
} else if (argv[0] === '--room' && argv[1]) {
  trace('room', argv[1]);
} else if (argv[0] === '--ip' && argv[1]) {
  trace('ip', argv[1]);
} else if (argv[0] === '--path' && argv[1]) {
  trace('path', argv[1]);
} else {
  console.log('用法:');
  console.log('  node scripts/audit-report.mjs                 # 最近 7 天概览');
  console.log('  node scripts/audit-report.mjs --days 30       # 最近 30 天概览');
  console.log('  node scripts/audit-report.mjs --scan [N]      # 扫描/探测活动分析（全部或最近 N 天）');
  console.log('  node scripts/audit-report.mjs 2027-01-02      # 某一天明细');
  console.log('  node scripts/audit-report.mjs --room 房间A    # 追溯某个房间号');
  console.log('  node scripts/audit-report.mjs --ip 1.2.3.4    # 追溯某个来源 IP');
  console.log('  node scripts/audit-report.mjs --path /admin   # 追溯某个被请求的路径');
  process.exit(argv.length ? 1 : 0);
}
