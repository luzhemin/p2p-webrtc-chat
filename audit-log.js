// ==============================================================================
//  audit-log.js -- 信令服务器审计日志
// ==============================================================================
//
//  把服务器运行状况与信令会话落成「一行一事件」的纯文本日志，便于长期追溯：
//    - 按天分文件：audit-YYYY-MM-DD.log，默认保留 200 天（≥ 6 个月）
//    - 记录：服务启停、连接被拒原因、加入/离开房间（含在线时长）、洪泛断开、异常
//    - 同时镜像到 stdout，守护进程/控制台仍能看到实时动态
//
//  存放位置默认是项目目录的【同级】目录（../chat-audit），刻意放在仓库之外：
//  公开仓库里不应出现本机路径，数据也不该被 git clean / 重新克隆冲掉。
//  可用环境变量 AUDIT_LOG_DIR 覆盖，AUDIT_LOG_RETENTION_DAYS 调整保留天数（0=永久）。
//
//  行格式（空格分隔，字段为 key=value，含空格的值会加引号）：
//    2027-01-02 02:15:33.123 JOIN    room=房间A name=小明 ip=192.168.1.5 peer=9c1f2a7b size=2
// ==============================================================================

import fs from 'node:fs';
import path from 'node:path';

const FILE_RE = /^audit-(\d{4})-(\d{2})-(\d{2})\.log$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000; // 每 6 小时清一次过期文件

const pad2 = (n) => String(n).padStart(2, '0');

/** 本地时间戳：2027-01-02 02:15:33.123（比 ISO 更好读，且天然可按文件名排序） */
function formatTimestamp(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.` +
    String(d.getMilliseconds()).padStart(3, '0');
}

function dayKey(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 人类可读时长：1h23m45s / 23m45s / 45s */
export function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h ? h + 'h' : ''}${h || m ? pad2(m) + 'm' : ''}${s}s`;
}

/** 值里含空格/引号时加引号，保证 key=value 可被简单切分解析 */
function formatValue(v) {
  const s = String(v ?? '');
  return /[\s"]/.test(s) ? JSON.stringify(s) : s;
}

/** 把一行日志解析回 { ts, event, fields }（供报表脚本使用）；无法解析返回 null */
export function parseLine(line) {
  const m = String(line).replace(/^\uFEFF/, '').match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\s+(\S+)\s*(.*)$/);
  if (!m) return null;
  const fields = {};
  // 依次取出 key=value（值可能是带引号的字符串）
  const re = /(\w+)=(?:"((?:[^"\\]|\\.)*)"|(\S+))/g;
  let f;
  while ((f = re.exec(m[3])) !== null) {
    fields[f[1]] = f[2] !== undefined ? JSON.parse(`"${f[2]}"`) : f[3];
  }
  return { ts: m[1], date: m[1].slice(0, 10), event: m[2], fields };
}

/**
 * 创建审计日志器。
 * @param {object} opts
 * @param {string} opts.dir             日志目录
 * @param {number} opts.retentionDays   保留天数，0 表示永久保留
 * @param {boolean} opts.enabled        是否启用
 * @param {number} opts.maxFileMB       单个日志文件的体积上限（MB），0 = 不限制。
 *                                      服务器暴露公网时访问日志可能很大，用它兜底防磁盘被写满；
 *                                      超限后当日不再落盘（仍输出到控制台），次日自动恢复。
 * @param {function} opts.onConsole     镜像到控制台（默认 console.log）
 */
export function createAuditLog({ dir, retentionDays = 200, enabled = true, maxFileMB = 32, onConsole = console.log } = {}) {
  const api = {
    dir,
    enabled: Boolean(enabled && dir),
    file: null,        // 当前写入的文件名
    stream: null,
    failed: false,     // 写失败过一次就降级为只输出控制台，避免反复报错刷屏
    maxBytes: maxFileMB > 0 ? maxFileMB * 1024 * 1024 : 0,
    writtenBytes: 0,   // 当前文件已写入字节数
    capped: false,     // 当日已达体积上限
  };

  if (!api.enabled) return { ...api, log() { }, close() { }, sweep() { } };

  function openStream(day) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const name = `audit-${day}.log`;
      const full = path.join(dir, name);
      // 新建文件时写一个 UTF-8 BOM：中文 Windows 下 PowerShell 5.1 的 Get-Content
      // 默认按 ANSI 代码页读取，没有 BOM 会把中文显示成乱码；有 BOM 则记事本 /
      // Get-Content / VS Code / grep 都能正确识别。parseLine 会忽略它。
      const needsBom = !fs.existsSync(full) || fs.statSync(full).size === 0;
      // 'a' 追加；进程重启后继续写同一天的文件
      const stream = fs.createWriteStream(full, { flags: 'a', encoding: 'utf8' });
      if (needsBom) stream.write('\uFEFF');
      stream.on('error', (err) => {
        api.failed = true;
        try { stream.destroy(); } catch { /* 忽略 */ }
        api.stream = null;
        console.warn(`[audit] 日志写入失败，已降级为仅控制台输出: ${err.message}`);
      });
      api.stream = stream;
      api.file = name;
    } catch (err) {
      api.failed = true;
      console.warn(`[audit] 无法写入日志目录 ${dir}: ${err.message}`);
    }
  }

  function ensureStream() {
    if (api.failed) return;
    const day = dayKey();
    if (!api.stream || api.file !== `audit-${day}.log`) {
      try { api.stream?.end(); } catch { /* 忽略 */ }
      api.stream = null;
      // 换天：体积计数与「已达上限」标记一起归零，次日重新可写
      api.writtenBytes = 0;
      api.capped = false;
      openStream(day);
    }
  }

  /** 写一条事件；同时镜像到控制台 */
  function log(event, fields = {}) {
    const ts = formatTimestamp();
    const pairs = Object.entries(fields)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}=${formatValue(v)}`);
    const line = `${ts} ${event.padEnd(7)} ${pairs.join(' ')}`.trimEnd();
    try { onConsole(line); } catch { /* 忽略 */ }
    if (api.failed || api.capped) return;
    ensureStream();
    if (!api.stream) return;
    const bytes = Buffer.byteLength(line, 'utf8') + 1;
    if (api.maxBytes > 0 && api.writtenBytes + bytes > api.maxBytes) {
      api.capped = true;
      console.warn(`[audit] 当日日志已达 ${Math.round(api.maxBytes / 1024 / 1024)}MB 上限，后续事件只输出到控制台（次日自动恢复）`);
      return;
    }
    try {
      api.stream.write(line + '\n');
      api.writtenBytes += bytes;
    } catch { /* error 事件里会处理 */ }
  }

  /** 删除超过保留期的日志文件（按文件名日期判断，不依赖 mtime） */
  function sweep() {
    if (retentionDays <= 0) return { removed: 0 };
    let removed = 0;
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return { removed: 0 };
    }
    const cutoff = Date.now() - retentionDays * DAY_MS;
    for (const name of names) {
      const m = FILE_RE.exec(name);
      if (!m) continue;
      const [, y, mo, d] = m;
      const fileDate = new Date(Number(y), Number(mo) - 1, Number(d));
      if (Number.isNaN(fileDate.getTime())) continue;
      if (fileDate.getTime() + DAY_MS < cutoff) {
        try {
          fs.unlinkSync(path.join(dir, name));
          removed++;
        } catch { /* 忽略单个文件失败 */ }
      }
    }
    if (removed > 0) log('RETENTION', { removed, retentionDays, dir });
    return { removed };
  }

  // 启动即清理一次，之后定时清理；unref 避免拖住进程退出
  try { sweep(); } catch { /* 忽略 */ }
  const timer = setInterval(() => { try { sweep(); } catch { /* 忽略 */ } }, SWEEP_INTERVAL_MS);
  timer.unref?.();

  function close() {
    clearInterval(timer);
    try { api.stream?.end(); } catch { /* 忽略 */ }
    api.stream = null;
  }

  return { ...api, log, sweep, close };
}
