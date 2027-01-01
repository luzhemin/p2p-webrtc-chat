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
  console.log('日期          事件   JOIN  LEAVE  REJECT  FLOOD  ERROR  房间  用户  累计在线');
  console.log('-'.repeat(78));
  let totals = { events: 0, join: 0, leave: 0, reject: 0, flood: 0, error: 0, ms: 0 };
  for (const day of picked) {
    const ev = readDay(day);
    const ms = ev.filter((e) => e.event === 'LEAVE').reduce((a, e) => a + parseDuration(e.fields.duration), 0);
    const row = {
      day,
      events: ev.length,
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
      `${row.day}  ${String(row.events).padStart(5)}  ${String(row.join).padStart(5)}  ${String(row.leave).padStart(6)}` +
      `  ${String(row.reject).padStart(6)}  ${String(row.flood).padStart(5)}  ${String(row.error).padStart(5)}` +
      `  ${String(row.rooms).padStart(4)}  ${String(row.users).padStart(4)}  ${formatDuration(row.ms).padStart(9)}`,
    );
    totals.events += row.events; totals.join += row.join; totals.leave += row.leave;
    totals.reject += row.reject; totals.flood += row.flood; totals.error += row.error; totals.ms += row.ms;
  }
  console.log('-'.repeat(78));
  console.log(
    `合计          ${String(totals.events).padStart(5)}  ${String(totals.join).padStart(5)}  ${String(totals.leave).padStart(6)}` +
    `  ${String(totals.reject).padStart(6)}  ${String(totals.flood).padStart(5)}  ${String(totals.error).padStart(5)}` +
    `                                    ${formatDuration(totals.ms).padStart(9)}`,
  );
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
} else if (/^\d{4}-\d{2}-\d{2}$/.test(argv[0])) {
  detail(argv[0]);
} else if (argv[0] === '--room' && argv[1]) {
  trace('room', argv[1]);
} else if (argv[0] === '--ip' && argv[1]) {
  trace('ip', argv[1]);
} else {
  console.log('用法:');
  console.log('  node scripts/audit-report.mjs                # 最近 7 天概览');
  console.log('  node scripts/audit-report.mjs --days 30      # 最近 30 天概览');
  console.log('  node scripts/audit-report.mjs 2027-01-02     # 某一天明细');
  console.log('  node scripts/audit-report.mjs --room 房间A   # 追溯某个房间号');
  console.log('  node scripts/audit-report.mjs --ip 1.2.3.4   # 追溯某个来源 IP');
  process.exit(argv.length ? 1 : 0);
}
