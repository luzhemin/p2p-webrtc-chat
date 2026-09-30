// 信令服务器冒烟测试：模拟两个客户端加入同一房间，验证
// join / peer-joined / 信令转发 / peer-left 全流程。
//
// 用法: node scripts/test-signaling.mjs [wss://localhost:8887/ws]
import WebSocket from 'ws';

const SIGNAL_URL = process.argv[2] || 'wss://localhost:8887/ws';
// 自签名证书 → 跳过校验
const opts = { rejectUnauthorized: false };
// 两个客户端使用同一个房间（只计算一次）
const ROOM = 'test-room-' + Date.now();

const results = [];
const check = (name, ok) => {
  results.push(ok);
  console.log(`${ok ? '✅' : '❌'} ${name}`);
};

function connect(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(SIGNAL_URL, opts);
    const inbox = [];
    ws.on('message', (raw) => inbox.push(JSON.parse(raw.toString())));
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'join', room: ROOM, name }));
      // 等 joined 回包
      const t = setInterval(() => {
        const joined = inbox.find((m) => m.type === 'joined');
        if (joined) {
          clearInterval(t);
          resolve({ ws, inbox, peerId: joined.peerId });
        }
      }, 50);
      setTimeout(() => { clearInterval(t); reject(new Error('join 超时')); }, 5000);
    });
    ws.on('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const a = await connect('甲');
  const b = await connect('乙');

  check('甲加入房间并收到 joined', !!a.peerId);
  check('乙加入房间并收到 joined', !!b.peerId);
  const bPeerList = (b.inbox.find((m) => m.type === 'joined')?.peers || []).map((p) => p.name);
  check('乙的房间列表包含甲', bPeerList.includes('甲'));
  check('甲收到乙加入通知 (peer-joined)', a.inbox.some((m) => m.type === 'peer-joined' && m.name === '乙'));

  // 信令转发：甲 → 乙
  a.ws.send(JSON.stringify({ type: 'signal', to: b.peerId, data: { description: { type: 'offer', sdp: 'fake-sdp' } } }));
  await sleep(300);
  const relayed = b.inbox.find((m) => m.type === 'signal' && m.from === a.peerId);
  check('甲发给乙的 offer 被服务器转发', !!relayed && relayed.data.description.sdp === 'fake-sdp');

  // 信令转发：乙 → 甲
  b.ws.send(JSON.stringify({ type: 'signal', to: a.peerId, data: { candidate: { candidate: 'candidate:1 1 udp 1 0.0.0.0 0 typ host' } } }));
  await sleep(300);
  check('乙发给甲的 ICE 候选被服务器转发',
    a.inbox.some((m) => m.type === 'signal' && m.from === b.peerId && m.data.candidate));

  // 转发给不存在的 peer 不应崩溃
  a.ws.send(JSON.stringify({ type: 'signal', to: 'nonexistent-peer', data: {} }));
  await sleep(200);
  check('转发给未知 peer 不导致崩溃', a.ws.readyState === WebSocket.OPEN);

  // 离开通知
  b.ws.send(JSON.stringify({ type: 'leave' }));
  await sleep(300);
  check('乙离开后甲收到 peer-left', a.inbox.some((m) => m.type === 'peer-left' && m.name === '乙'));

  a.ws.close();
  b.ws.close();

  const passed = results.filter(Boolean).length;
  console.log(`\n结果: ${passed}/${results.length} 通过`);
  process.exit(passed === results.length ? 0 : 1);
} catch (err) {
  console.error('❌ 测试失败:', err.message);
  process.exit(1);
}
