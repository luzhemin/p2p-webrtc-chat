// 守护进程：启动 server.js 并在崩溃时自动重启（跨平台，Windows / Linux / macOS）
//
// 用法: npm run daemon    （或 node scripts/daemon.js）
// 停止: Ctrl+C
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, '..', 'server.js');

const RESTART_DELAY = 2000;      // 崩溃后重启延迟
const MAX_FAST_CRASHES = 5;      // 快速崩溃次数上限（防止疯狂重启）
const FAST_WINDOW = 10_000;      // 快速崩溃判定窗口（运行时长小于此值视为快速崩溃）

let child = null;
let stopping = false;
let startedAt = 0;
let fastCrashes = 0;

function start() {
  if (stopping) return;
  child = spawn(process.execPath, [SERVER], {
    stdio: 'inherit',
    env: process.env,
  });
  startedAt = Date.now();
  console.log(`[daemon] 服务已启动 (pid=${child.pid})`);

  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) return;

    const uptime = Date.now() - startedAt;
    if (uptime < FAST_WINDOW) {
      fastCrashes++;
      if (fastCrashes >= MAX_FAST_CRASHES) {
        console.error(
          `[daemon] ❌ 服务在 ${FAST_WINDOW / 1000}s 内连续崩溃 ${fastCrashes} 次，` +
          `疑似配置错误，停止重启。请检查后手动运行: npm start`,
        );
        process.exit(1);
      }
    } else {
      fastCrashes = 0;
    }

    console.log(`[daemon] 服务退出 (code=${code}${signal ? `, signal=${signal}` : ''})，` +
      `${RESTART_DELAY / 1000}s 后自动重启…`);
    setTimeout(start, RESTART_DELAY);
  });

  child.on('error', (err) => {
    console.error('[daemon] 启动失败:', err.message);
  });
}

function stop() {
  if (stopping) return;
  stopping = true;
  console.log('[daemon] 正在停止…');
  if (child) {
    // Windows 上信号会被映射为无条件终止，Unix 上为优雅终止
    try { child.kill('SIGINT'); } catch { /* 忽略 */ }
    const timer = setTimeout(() => {
      try { child && child.kill('SIGKILL'); } catch { /* 忽略 */ }
      process.exit(0);
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      process.exit(0);
    });
    // 3 秒兜底后若仍未退出
  } else {
    process.exit(0);
  }
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.on('exit', () => {
  if (child) { try { child.kill(); } catch { /* 忽略 */ } }
});

console.log('[daemon] P2P WebRTC 聊天室守护进程 (Ctrl+C 停止)');
start();
