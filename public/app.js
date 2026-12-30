'use strict';

/* ================= 常量与全局状态 ================= */

// 内置 STUN 兜底配置；实际建连优先使用服务器下发的 /ice-config
// （服务器配置了 TURN_URLS 环境变量时会附带 TURN 中继——手机蜂窝网络
//   多为对称 NAT/CGNAT，仅靠 STUN 经常无法直连，表现为画面黑屏）
const RTC_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ],
};

let activeIceConfig = RTC_CONFIG; // 当前生效的 ICE 配置（进房时从服务器刷新）
let iceConfigPromise = null;      // 拉取结果缓存（成功时一次页面加载只请求一次）
let iceConfigStatus = 'unknown';  // 'ok' | 'invalid' | 'error'：失败时用于在房间内明确提示

function getIceConfig() {
  if (!iceConfigPromise) {
    iceConfigPromise = fetch('/ice-config', { cache: 'no-store' })
      .then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then((cfg) => {
        if (cfg && Array.isArray(cfg.iceServers) && cfg.iceServers.length) {
          iceConfigStatus = 'ok';
          return cfg;
        }
        throw new Error('iceServers 为空');
      })
      .catch((err) => {
        // 失败不缓存：下次进入房间会重试（服务端可能刚重启）
        console.warn('获取 /ice-config 失败，回退内置 STUN:', err);
        iceConfigPromise = null;
        iceConfigStatus = 'error';
        return RTC_CONFIG;
      });
  }
  return iceConfigPromise;
}

const TYPING_INTERVAL = 1500; // 输入状态通知节流
const TYPING_SHOW_MS = 2500;  // 输入状态显示时长

const state = {
  ws: null,            // 信令 WebSocket（仅用于建立 P2P 连接，不传聊天内容）
  clientId: makeId(),  // 本页面会话的稳定标识：自动重连时服务端据此立即替换旧连接
  myId: null,
  myName: '',
  room: '',
  localStream: null,   // 本地摄像头/麦克风媒体流
  localVideo: null,    // 本地预览 <video> 元素
  localTile: null,     // 本地画面块（舞台/小窗通用）
  spotlightId: null,   // 显式选择放大的成员 id；null = 自动模式
  peers: new Map(),    // peerId -> PeerEntry；网状拓扑：与房间内每个成员各建一条 P2P 连接
  screenTrack: null,   // 屏幕分享轨道
  isScreenSharing: false,
  settings: { cameraId: '', micId: '', speakerId: '' }, // 设备选择（localStorage 持久化）
  deviceInfos: { cameras: [], mics: [], speakers: [] },
  lastTypingSent: 0,
  joined: false,
  closing: false,          // 正在主动离开房间（避免触发断线重连）
  reconnecting: false,     // 信令断线后是否处于自动重连流程
  reconnectAttempts: 0,
  reconnectTimer: null,
};

const seenIds = new Set(); // 收到的聊天消息 ID，去重（通道冗余时防重复显示）

/* ================= DOM 引用 ================= */

const $ = (id) => document.getElementById(id);

const lobbyEl      = $('lobby');
const roomEl       = $('room');
const roomInput    = $('room-input');
const nameInput    = $('name-input');
const joinBtn      = $('join-btn');
const lobbyError   = $('lobby-error');
const roomHistoryEl = $('room-history');
const roomLabel    = $('room-label');
const onlineCount  = $('online-count');
const callTimer    = $('call-timer');
const mainStage    = $('main-stage');
const tileStrip    = $('tile-strip');
const chatPanel    = $('chat-panel');
const chatCloseBtn = $('chat-close-btn');
const messagesEl   = $('messages');
const typingBar    = $('typing-bar');
const chatForm     = $('chat-form');
const chatInput    = $('chat-input');
const micBtn       = $('mic-btn');
const camBtn       = $('cam-btn');
const shareBtn     = $('share-btn');
const settingsBtn  = $('settings-btn');
const chatToggleBtn = $('chat-toggle-btn');
const chatBadge     = $('chat-badge');
const chatBadgeCount = $('chat-badge-count');
const fsPageBtn     = $('fs-page-btn');
const fsStageBtn    = $('fs-stage-btn');
const leaveBtn     = $('leave-btn');
const leaveConfirmPanel = $('leave-confirm');
const leaveCancelBtn = $('leave-cancel-btn');
const leaveConfirmBtn = $('leave-confirm-btn');
const settingsPanel = $('settings-panel');
const settingsClose = $('settings-close');
const cameraSelect = $('camera-select');
const micSelect    = $('mic-select');
const speakerSelect = $('speaker-select');
const speakerRow   = $('speaker-row');
const settingsError = $('settings-error');
const mediaRetryBtn = $('media-retry-btn');
const soundBanner = $('sound-banner');

/* ================= 工具函数 ================= */

function makeId() {
  return (crypto.randomUUID && crypto.randomUUID()) ||
    String(Date.now()) + '-' + Math.random().toString(36).slice(2, 10);
}

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem('chat-settings') || '{}');
    if (typeof saved === 'object' && saved) {
      state.settings = { ...state.settings, ...saved };
    }
  } catch { /* 忽略 */ }
}

function saveSettings() {
  try { localStorage.setItem('chat-settings', JSON.stringify(state.settings)); } catch { /* 忽略 */ }
}

/* ---- 房间历史（localStorage）：记住进入过的房间/昵称 ----
   用于：下次打开时输入框默认值 + 聚焦房间框时的下拉列表（可选择、可删除） */
const ROOM_HISTORY_KEY = 'chat-room-history';
const ROOM_HISTORY_MAX = 10;

function loadRoomHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(ROOM_HISTORY_KEY) || '[]');
    return Array.isArray(list)
      ? list.filter((e) => e && typeof e.room === 'string' && e.room)
      : [];
  } catch { return []; }
}

function rememberRoom(room, name) {
  try {
    const list = loadRoomHistory().filter((e) => e.room !== room); // 同房间去重
    list.unshift({ room, name, ts: Date.now() });                  // 最近在前
    localStorage.setItem(ROOM_HISTORY_KEY, JSON.stringify(list.slice(0, ROOM_HISTORY_MAX)));
  } catch { /* 忽略 */ }
}

function forgetRoom(room) {
  try {
    localStorage.setItem(
      ROOM_HISTORY_KEY,
      JSON.stringify(loadRoomHistory().filter((e) => e.room !== room))
    );
  } catch { /* 忽略 */ }
}

/* ================= 加入 / 离开 ================= */

async function joinRoom() {
  if (state.joined) return;
  const roomId = roomInput.value.trim();
  const name = nameInput.value.trim() || '匿名';
  lobbyError.textContent = '';

  if (!roomId) { lobbyError.textContent = '请输入房间 ID'; roomInput.focus(); return; }

  joinBtn.disabled = true;
  joinBtn.textContent = '连接中…';

  state.closing = false;
  state.reconnecting = false;
  state.reconnectAttempts = 0;
  if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }

  try {
    // 先获取媒体（失败不阻塞进入，可稍后重试或纯文字聊天）；
    // ICE 配置与媒体获取并行拉取（获取摄像头可能因权限弹窗耗时较久）
    const iceCfgPromise = getIceConfig();
    await acquireMedia();
    activeIceConfig = await iceCfgPromise;
    await connectSignaling(roomId, name);
  } catch (err) {
    lobbyError.textContent = '无法连接服务器：' + err.message;
    joinBtn.disabled = false;
    joinBtn.textContent = '进入房间';
    return;
  }

  state.joined = true;
  state.room = roomId;
  state.myName = name;
  rememberRoom(roomId, name); // 记入历史（去重、最近在前、上限10条）
  roomLabel.textContent = roomId;
  updateOnlineCount();

  // 按钮状态复位（之前成功后仍停留在「连接中…」）
  joinBtn.disabled = false;
  joinBtn.textContent = '进入房间';

  lobbyEl.classList.add('hidden');
  roomEl.classList.remove('hidden');
  resetRoomUI();
  startCallTimer(); // 进入房间开始计通话时长
  startLatencyStats(); // 开始统计各成员的 P2P 延迟

  addLocalTile();
  if (iceConfigStatus === 'error') {
    addSystemMessage('⚠️ 获取服务器 ICE 配置失败（/ice-config 无响应或返回错误），已回退内置 STUN；若服务器配置了 TURN 中继，对称 NAT/移动网络下可能无法直连');
  }
  if (!state.localStream) {
    // Android Chrome / Edge 等现代浏览器严格要求 HTTPS 安全上下文才暴露摄像头/麦克风
    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      addSystemMessage('⚠️ 当前页面不是 HTTPS 安全上下文，浏览器禁止使用摄像头/麦克风，已进入纯文字模式；请改用 https:// 地址访问');
    } else {
      addSystemMessage('⚠️ 未能获取摄像头/麦克风，当前为纯文字模式（点工具栏「⚙️ 设备设置」或「↻」重试）');
    }
    mediaRetryBtnShow();
  }
  // 房间 + 昵称写入链接，方便保存为书签
  const params = new URLSearchParams();
  params.set('room', roomId);
  params.set('name', name);
  history.replaceState(null, '', '#' + params.toString());
  chatInput.focus();
}

function leaveRoom() {
  try {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'leave' }));
    }
  } catch { /* 忽略 */ }
  cleanup();
}

function cleanup() {
  state.closing = true;
  state.joined = false;
  state.reconnecting = false;
  state.reconnectAttempts = 0;
  if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
  for (const peerId of [...state.peers.keys()]) removePeer(peerId, { silent: true });

  if (state.screenTrack) { try { state.screenTrack.stop(); } catch { /* 忽略 */ } }
  state.screenTrack = null;
  state.isScreenSharing = false;

  if (state.localStream) {
    for (const t of state.localStream.getTracks()) { try { t.stop(); } catch { /* 忽略 */ } }
    state.localStream = null;
  }

  const oldWs = state.ws;
  state.ws = null;
  try { if (oldWs) oldWs.close(); } catch { /* 忽略 */ }
  state.myId = null;
  state.room = '';

  // 若正处于舞台全屏则退出，避免空舞台占满屏幕
  if (currentFullscreenEl() === mainStage) {
    try {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      const p = exit && exit.call(document);
      if (p && p.catch) p.catch(() => { /* 忽略 */ });
    } catch { /* 忽略 */ }
  }

  mainStage.replaceChildren(fsStageBtn);
  tileStrip.replaceChildren();
  state.localTile = null;
  state.spotlightId = null;
  messagesEl.innerHTML = '';
  typingPeers.clear();
  seenIds.clear();
  outbox = [];
  outboxNoticeShown = false;
  outboxDropped = 0;
  outboxStuckWarned = false;
  if (outboxTimer) { clearInterval(outboxTimer); outboxTimer = null; }
  state.localVideo = null;
  hideSoundBanner();

  roomEl.classList.add('hidden');
  lobbyEl.classList.remove('hidden');
  stopCallTimer();
  stopLatencyStats();
  closeLeaveConfirm();
  resetRoomUI();
  joinBtn.disabled = false;
  joinBtn.textContent = '进入房间';
  history.replaceState(null, '', location.pathname);
  state.closing = false;
}

function resetRoomUI() {
  micBtn.textContent = '🎙️';
  micBtn.classList.remove('off');
  micBtn.disabled = false;
  camBtn.textContent = '📷';
  camBtn.classList.remove('off');
  camBtn.disabled = false;
  shareBtn.textContent = '🖥️';
  shareBtn.classList.remove('active');
  shareBtn.title = '屏幕分享';
  mediaRetryBtnHide();
  chatPanel.classList.remove('open');
  clearUnread();
  typingBar.classList.add('hidden');
  closeSettings();
}

/* ================= 信令 ================= */

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 15000;

/**
 * 打开信令 WebSocket 并发送 join，收到 joined 后 resolve(joinedMsg)。
 * 连接建好后的意外断开由 onclose 交给自动重连流程处理。
 */
function openSignalingSocket(roomId, name) {
  return new Promise((resolve, reject) => {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws;
    try {
      ws = new WebSocket(`${proto}//${location.host}/ws`);
    } catch (err) {
      reject(err);
      return;
    }
    state.ws = ws;
    let settled = false;

    ws.onopen = () => {
      if (ws !== state.ws) return;
      ws.send(JSON.stringify({ type: 'join', room: roomId, name, clientId: state.clientId }));
    };

    ws.onmessage = (ev) => {
      if (ws !== state.ws) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'joined' && !settled) {
        settled = true;
        state.myId = msg.peerId;
        resolve(msg);
      } else if (settled) {
        handleServerMessage(msg);
      }
    };

    ws.onerror = () => {
      if (settled) return;
      settled = true;
      if (state.ws === ws) state.ws = null;
      try { ws.close(); } catch { /* 忽略 */ }
      reject(new Error('WebSocket 连接失败'));
    };

    ws.onclose = () => {
      if (ws !== state.ws) return; // 旧连接/主动关闭的残留事件
      state.ws = null;
      if (!settled) {
        settled = true;
        reject(new Error('连接已关闭'));
        return;
      }
      if (!state.joined || state.closing) return;
      onSignalingLost();
    };
  });
}

function applyJoinedPeers(msg) {
  // 网状建连：新加入方（本端）向房间内每个已有成员发起 P2P 连接
  for (const p of msg.peers || []) {
    if (p && p.peerId && p.peerId !== state.myId) {
      createPeer(p.peerId, p.name || '匿名', true);
    }
  }
  updateOnlineCount();
}

function connectSignaling(roomId, name) {
  return openSignalingSocket(roomId, name).then((msg) => {
    applyJoinedPeers(msg);
  });
}

function onSignalingLost() {
  if (!state.joined || state.closing || state.reconnecting) return;
  state.reconnecting = true;
  state.reconnectAttempts = 0;
  // 信令重连后服务器会分配新的 peerId，旧的 P2P 连接对应旧 peerId，先清理
  for (const peerId of [...state.peers.keys()]) removePeer(peerId, { silent: true });
  state.myId = null;
  updateOnlineCount();
  addSystemMessage('🔄 与信令服务器的连接已断开，正在自动重连…');
  scheduleReconnect();
}

function scheduleReconnect() {
  if (!state.joined || state.closing) { state.reconnecting = false; return; }
  if (state.reconnectTimer) return;
  const base = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, state.reconnectAttempts));
  const delay = Math.round(base * (0.85 + Math.random() * 0.3)); // 少量抖动，避免同时重连
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    attemptReconnect();
  }, delay);
}

async function attemptReconnect() {
  if (!state.joined || state.closing) { state.reconnecting = false; return; }
  state.reconnectAttempts++;
  try {
    const msg = await openSignalingSocket(state.room, state.myName);
    if (!state.joined || state.closing) {
      // 重连期间用户主动离开
      const ws = state.ws;
      state.ws = null;
      try { if (ws) ws.close(); } catch { /* 忽略 */ }
      return;
    }
    state.reconnecting = false;
    state.reconnectAttempts = 0;
    applyJoinedPeers(msg);
    addSystemMessage('✅ 信令连接已恢复');
  } catch (err) {
    if (!state.joined || state.closing) { state.reconnecting = false; return; }
    if ([2, 4, 7, 10].includes(state.reconnectAttempts)) {
      addSystemMessage(`⚠️ 信令重连失败（已尝试 ${state.reconnectAttempts} 次），继续重试…`);
    }
    scheduleReconnect();
  }
}

function handleServerMessage(msg) {
  switch (msg.type) {
    case 'peer-joined': {
      const existed = state.peers.has(msg.peerId);
      const peer = createPeer(msg.peerId, msg.name, false);
      if (peer && !existed) {
        addSystemMessage(`👋 ${msg.name} 加入了房间`);
      } else if (peer) {
        // 重复的 peer-joined：只更新昵称，不重复提示「加入了房间」
        peer.name = msg.name || peer.name;
        const nameEl = peer.tile && peer.tile.querySelector('.tile-name');
        if (nameEl) nameEl.textContent = peer.name;
      }
      updateOnlineCount();
      break;
    }
    case 'peer-left': {
      const peer = state.peers.get(msg.peerId);
      if (peer) {
        const name = peer.name;
        removePeer(msg.peerId);
        addSystemMessage(`🚪 ${name} 离开了房间`);
      }
      break;
    }
    case 'signal':
      // 处理已排入该 peer 的串行队列，异常在队列内捕获，无需在此再挂 catch
      handleSignal(msg.from, msg.data);
      break;
    case 'error':
      addSystemMessage('⚠️ ' + (msg.message || '服务器错误'));
      break;
    default:
      break;
  }
}

function sendSignal(to, data) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    try {
      state.ws.send(JSON.stringify({ type: 'signal', to, data }));
    } catch (err) {
      console.warn('发送信令失败:', err);
    }
  }
}

/* ================= P2P 连接（无初始 glare 的协商状态机） ================= */

const NEGOTIATION_DEBOUNCE_MS = 50;   // 合并同一轮多次 addTrack 触发的协商事件
const MIN_OFFER_INTERVAL_MS = 250;    // 两轮 offer 最小间隔
const OFFER_TIMEOUT_MS = 10000;       // 发出 offer 后等待 answer 的超时
const OFFER_WINDOW_MS = 10000;        // 频控窗口
const MAX_OFFERS_PER_WINDOW = 6;      // 窗口内最多 offer 数（防无限 offer/answer 循环）
const OFFER_LOOP_COOLDOWN_MS = 5000;  // 触发频控后的冷却时间
const ICE_RESTART_MIN_MS = 6000;      // restartIce 节流
const ICE_DISCONNECT_GRACE_MS = 5000; // disconnected 持续多久后才重启 ICE
const REBUILD_WINDOW_MS = 30000;      // 重建连接频控窗口
const MAX_REBUILDS_PER_WINDOW = 3;

/** 远端 SDP 中是否包含 DataChannel 的 m=application 段 */
function sdpHasApplication(pc) {
  const sdp = pc && pc.remoteDescription && pc.remoteDescription.sdp;
  return /(?:^|\r?\n)m=application\s/.test(sdp || '');
}

/** 加入本地媒体轨道；responder 在收到首个 offer 前暂缓加轨，避免主动触发 offer 造成 glare */
function addLocalTracksToPeer(peer, { createRecvonly = false } = {}) {
  const pc = peer.pc;
  if (!pc || peer.closed) return;
  if (!peer.initiator && !peer.initialRemoteOfferReceived) return;
  const tracks = state.localStream ? state.localStream.getTracks() : [];
  for (const track of tracks) {
    if (pc.getSenders().some((s) => s.track === track)) continue;
    try { pc.addTrack(track, state.localStream); } catch { /* 忽略 */ }
  }
  if (createRecvonly) {
    // 发起方即便没有本地媒体也声明 audio/video m-line，应答方的本地媒体才能在 answer 中直接回传
    for (const kind of ['audio', 'video']) {
      if (tracks.some((t) => t.kind === kind)) continue;
      try { pc.addTransceiver(kind, { direction: 'recvonly' }); } catch { /* 忽略 */ }
    }
  }
}

/** 把单个新轨道加入某 peer（如媒体重试/切设备）；等待首轮协商的 responder 延迟到 answer 时统一加入 */
function addTrackToPeer(peer, track, stream) {
  if (!peer || peer.closed || !peer.pc) return;
  if (!peer.initiator && !peer.initialRemoteOfferReceived) return;
  if (peer.pc.getSenders().some((s) => s.track === track)) return;
  try { peer.pc.addTrack(track, stream || state.localStream || new MediaStream()); } catch { /* 忽略 */ }
}

function clearOfferTimeout(peer) {
  if (peer.offerTimeoutTimer) {
    clearTimeout(peer.offerTimeoutTimer);
    peer.offerTimeoutTimer = null;
  }
}

function enqueuePeer(peer, fn) {
  peer.queue = peer.queue
    .then(fn)
    .catch((err) => { if (!peer.closed) console.warn('P2P 操作失败:', err); });
  return peer.queue;
}

function scheduleNegotiation(peer, delay = NEGOTIATION_DEBOUNCE_MS) {
  if (peer.closed) return;
  peer.negotiationWanted = true;
  if (peer.negotiationScheduled) return;
  peer.negotiationScheduled = true;
  peer.negotiationTimer = setTimeout(() => {
    peer.negotiationTimer = null;
    peer.negotiationScheduled = false;
    enqueuePeer(peer, () => runNegotiation(peer));
  }, Math.max(0, delay));
}

/** 当前处于 stable 且有待处理的协商请求时立即补发（而不是丢弃） */
function kickNegotiation(peer) {
  if (peer.closed || !peer.pc) return;
  if (peer.negotiationWanted && peer.pc.signalingState === 'stable') {
    scheduleNegotiation(peer, 0);
  }
}

function armOfferTimeout(peer, seq) {
  clearOfferTimeout(peer);
  peer.offerTimeoutTimer = setTimeout(() => {
    peer.offerTimeoutTimer = null;
    if (peer.closed || !peer.pc) return;
    if (peer.pendingOfferSeq !== seq || peer.pc.signalingState !== 'have-local-offer') return;
    enqueuePeer(peer, async () => {
      if (peer.closed || !peer.pc) return;
      const pc = peer.pc;
      if (peer.pendingOfferSeq !== seq || pc.signalingState !== 'have-local-offer') return;
      peer.negotiationFailures++;
      console.warn(`与 ${peer.name} 的协商超时（${OFFER_TIMEOUT_MS}ms 未收到 answer），回滚并重试`);
      try { await pc.setLocalDescription({ type: 'rollback' }); } catch { /* 忽略 */ }
      peer.makingOffer = false;
      if (peer.negotiationFailures >= 3 && !peer.negotiationTimedOutHinted) {
        peer.negotiationTimedOutHinted = true;
        addSystemMessage(`⚠️ 与 ${peer.name} 的协商多次超时，正在自动重试；若持续失败请尝试重新进入房间`);
      }
      const delay = Math.min(8000, 500 * Math.pow(2, Math.min(peer.negotiationFailures, 4)));
      peer.backoffUntil = Date.now() + delay;
      scheduleNegotiation(peer, delay);
    });
  }, OFFER_TIMEOUT_MS);
}

async function runNegotiation(peer) {
  if (peer.closed || !peer.pc) return;
  if (!peer.negotiationWanted) return;
  // 初始协商固定由新加入方发起；老成员等收到 offer 后在 answer 中回传本地媒体
  if (!peer.initiator && !peer.initialRemoteOfferReceived) return;

  const pc = peer.pc;
  if (pc.signalingState !== 'stable') return; // 保留 negotiationWanted，等回到 stable 后由 kickNegotiation 补发

  const now = Date.now();
  if (now < peer.backoffUntil) {
    scheduleNegotiation(peer, peer.backoffUntil - now);
    return;
  }
  if (peer.lastOfferAt && now - peer.lastOfferAt < MIN_OFFER_INTERVAL_MS) {
    scheduleNegotiation(peer, MIN_OFFER_INTERVAL_MS - (now - peer.lastOfferAt));
    return;
  }
  peer.offerTimestamps = peer.offerTimestamps.filter((t) => now - t < OFFER_WINDOW_MS);
  if (peer.offerTimestamps.length >= MAX_OFFERS_PER_WINDOW) {
    peer.backoffUntil = now + OFFER_LOOP_COOLDOWN_MS;
    if (!peer.loopHinted) {
      peer.loopHinted = true;
      addSystemMessage(`⚠️ 与 ${peer.name} 的协商过于频繁，已暂停 ${OFFER_LOOP_COOLDOWN_MS / 1000} 秒后重试（已阻止无限 offer/answer 循环）`);
    }
    scheduleNegotiation(peer, OFFER_LOOP_COOLDOWN_MS);
    return;
  }

  peer.negotiationWanted = false;
  peer.makingOffer = true;
  try {
    const offer = await pc.createOffer();
    if (peer.closed || peer.pc !== pc) { peer.makingOffer = false; return; }
    if (pc.signalingState !== 'stable') {
      // await 期间远端描述已到达：放回待协商标记，稍后在 stable 后补发
      peer.negotiationWanted = true;
      peer.makingOffer = false;
      return;
    }
    await pc.setLocalDescription(offer);
    if (peer.closed || peer.pc !== pc) return;
    peer.makingOffer = false;
    const sentAt = Date.now();
    peer.lastOfferAt = sentAt;
    peer.offerTimestamps.push(sentAt);
    const seq = ++peer.offerSeq;
    peer.pendingOfferSeq = seq;
    armOfferTimeout(peer, seq);
    sendSignal(peer.id, { description: pc.localDescription.toJSON() });
  } catch (err) {
    peer.makingOffer = false;
    if (peer.closed) return;
    console.warn('协商失败:', err);
    peer.negotiationFailures++;
    const delay = Math.min(8000, 500 * Math.pow(2, Math.min(peer.negotiationFailures, 4)));
    peer.backoffUntil = Date.now() + delay;
    scheduleNegotiation(peer, delay);
  }
}

/**
 * 创建一个 peer 对象并建立首条 RTCPeerConnection。
 * initiator=true（新加入方）：创建 DataChannel、本地轨道/recvonly m-line，并作为首轮唯一 offerer。
 * initiator=false（原房间成员）：不主动 offer；收到首个 offer 时再把本地媒体加入 answer，
 * 从源头消除初始 glare（Chromium 回滚带 DataChannel 的 offer 后 m=application 段会消失，
 * 进而导致 answer 后反复触发 negotiationneeded 的无限 offer/answer 循环）。
 */
function createPeer(remoteId, remoteName, initiator) {
  if (state.peers.has(remoteId)) return state.peers.get(remoteId);

  const peer = {
    id: remoteId,
    pc: null,
    name: remoteName,
    initiator: !!initiator,
    polite: state.myId < remoteId,
    makingOffer: false,
    ignoreOffer: false,
    negotiationWanted: false,
    negotiationScheduled: false,
    negotiationTimer: null,
    negotiationFailures: 0,
    negotiationTimedOutHinted: false,
    backoffUntil: 0,
    lastOfferAt: 0,
    offerTimestamps: [],
    offerSeq: 0,
    pendingOfferSeq: 0,
    offerTimeoutTimer: null,
    loopHinted: false,
    channels: [],              // 与该成员之间的聊天数据通道（可能有冗余）
    stream: new MediaStream(), // 该成员的远端媒体流
    tile: null,
    audioMuted: false,         // 本地是否关闭了 TA 的声音（仅对自己生效，不通知他人）
    queue: Promise.resolve(),  // 信令处理串行队列：SDP/ICE 操作逐一执行，杜绝并发竞态
    createdAt: Date.now(),     // 建连开始时间（用于「连接卡住」超时提示）
    stallHinted: false,        // 是否已提示过首次建连卡住
    dropHinted: false,         // 是否已提示过连接中断
    everConnected: false,
    disconnectedAt: 0,
    lastIceRestartAt: 0,
    restartCount: 0,
    initialRemoteOfferReceived: false,
    remoteCandidates: [],      // 远端描述就绪前到达的候选，稍后按序补加
    rebuildTimes: [],
    rebuildTimer: null,
    rebuildPending: false,
    rebuildWarned: false,
    closed: false,
  };
  state.peers.set(remoteId, peer);
  // 从单人画面进入多人：清掉对"自己"的固定放大，自动模式会放大第一个对方成员
  if (state.spotlightId === 'local' && state.peers.size === 1) state.spotlightId = null;

  setupPeerConnection(peer);
  createRemoteTile(peer);
  return peer;
}

/** 为 peer 创建/重建 RTCPeerConnection 并绑定全部事件处理器 */
function setupPeerConnection(peer) {
  peer.makingOffer = false;
  peer.ignoreOffer = false;
  peer.negotiationWanted = false;
  peer.negotiationScheduled = false;
  if (peer.negotiationTimer) { clearTimeout(peer.negotiationTimer); peer.negotiationTimer = null; }
  clearOfferTimeout(peer);
  peer.negotiationFailures = 0;
  peer.negotiationTimedOutHinted = false;
  peer.backoffUntil = 0;
  peer.lastOfferAt = 0;
  peer.offerTimestamps = [];
  peer.pendingOfferSeq = 0;
  peer.loopHinted = false;
  peer.initialRemoteOfferReceived = false;
  peer.remoteCandidates = [];
  peer.disconnectedAt = 0;
  peer.channels = [];
  peer.stream = new MediaStream();

  const pc = new RTCPeerConnection(activeIceConfig);
  peer.pc = pc;

  pc.onnegotiationneeded = () => {
    if (peer.closed || peer.pc !== pc) return;
    if (!peer.initiator && !peer.initialRemoteOfferReceived) return;
    scheduleNegotiation(peer);
  };

  // ICE 候选通过信令通道转发给对方
  pc.onicecandidate = ({ candidate }) => {
    if (peer.closed || peer.pc !== pc) return;
    if (candidate) sendSignal(peer.id, { candidate: candidate.toJSON() });
  };

  // 收到远端媒体 → 挂到对应画面
  pc.ontrack = ({ track }) => {
    if (peer.closed || peer.pc !== pc) return;
    if (!peer.stream.getTracks().includes(track)) peer.stream.addTrack(track);
    attachRemoteTile(peer);
  };

  pc.onconnectionstatechange = () => {
    if (peer.closed || peer.pc !== pc) return;
    updateTileStatus(peer);
    const cs = pc.connectionState;
    if (cs === 'connected') {
      peer.everConnected = true;
      peer.disconnectedAt = 0;
      peer.dropHinted = false;
      peer.negotiationFailures = 0;
      peer.backoffUntil = 0;
      peer.rebuildWarned = false;
      flushOutboxFor(peer.id); // 第二重兜底：连接就绪即补发（即使错过了通道 onopen 事件）
      if (state.isScreenSharing && state.screenTrack) {
        // 屏幕分享期间新加入的成员，补发屏幕轨道
        const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
        if (sender) sender.replaceTrack(state.screenTrack).catch(() => { /* 忽略 */ });
      }
    } else if (cs === 'disconnected') {
      if (!peer.disconnectedAt) peer.disconnectedAt = Date.now();
    } else if (cs === 'failed') {
      if (!peer.disconnectedAt) peer.disconnectedAt = Date.now();
      requestIceRestart(peer, '连接失败');
    }
  };

  pc.oniceconnectionstatechange = () => {
    if (peer.closed || peer.pc !== pc) return;
    if (pc.iceConnectionState === 'failed') requestIceRestart(peer, 'ICE 失败');
  };

  pc.ondatachannel = ({ channel }) => {
    if (peer.pc === pc) wireChannel(peer, channel);
  };

  // 聊天数据通道（P2P 文字消息走这里，不经过服务器）
  if (peer.initiator) {
    wireChannel(peer, pc.createDataChannel('chat', { ordered: true }));
  }
  addLocalTracksToPeer(peer, { createRecvonly: peer.initiator });
  if (peer.initiator) scheduleNegotiation(peer);
}

/** ICE 重启：节流，且只在 stable 时调用；后续仍失败由状态轮询再次触发 */
function requestIceRestart(peer, reason) {
  if (peer.closed || !peer.pc) return;
  const pc = peer.pc;
  if (pc.signalingState !== 'stable') return;
  const now = Date.now();
  if (now - peer.lastIceRestartAt < ICE_RESTART_MIN_MS) return;
  peer.lastIceRestartAt = now;
  peer.restartCount++;
  console.warn(`与 ${peer.name} 的 ICE 重启（${reason}，第 ${peer.restartCount} 次）`);
  try {
    pc.restartIce();
    scheduleNegotiation(peer, NEGOTIATION_DEBOUNCE_MS);
  } catch (err) {
    console.warn('restartIce 失败:', err);
  }
}

/**
 * 重建 RTCPeerConnection 兜底：用于检测到 DataChannel m=application 段在协商中丢失时，
 * 避免停留在「answer → negotiationneeded → 新 offer → answer」的死循环。
 * 带频控与延迟，防止快速反复重建。
 */
function rebuildPeerConnection(peer, reason) {
  if (peer.closed || peer.rebuildPending) return;
  const now = Date.now();
  peer.rebuildTimes = peer.rebuildTimes.filter((t) => now - t < REBUILD_WINDOW_MS);
  if (peer.rebuildTimes.length >= MAX_REBUILDS_PER_WINDOW) {
    if (!peer.rebuildWarned) {
      peer.rebuildWarned = true;
      addSystemMessage(`⚠️ 与 ${peer.name} 的 P2P 协商反复失败（${reason}），稍后自动重试`);
    }
    if (!peer.rebuildTimer) {
      peer.rebuildTimer = setTimeout(() => {
        peer.rebuildTimer = null;
        if (peer.closed) return;
        peer.rebuildTimes = [];
        rebuildPeerConnection(peer, reason);
      }, OFFER_LOOP_COOLDOWN_MS);
    }
    return;
  }
  peer.rebuildPending = true;
  setTimeout(() => {
    peer.rebuildPending = false;
    if (peer.closed) return;
    peer.rebuildTimes.push(Date.now());
    console.warn(`重建与 ${peer.name} 的 P2P 连接: ${reason}`);
    const oldPc = peer.pc;
    peer.pc = null;
    clearOfferTimeout(peer);
    if (peer.negotiationTimer) { clearTimeout(peer.negotiationTimer); peer.negotiationTimer = null; }
    peer.negotiationScheduled = false;
    for (const ch of peer.channels) { try { ch.close(); } catch { /* 忽略 */ } }
    peer.channels = [];
    if (peer.tile) {
      const video = peer.tile.querySelector('video');
      if (video) video.srcObject = null;
    }
    try { if (oldPc) oldPc.close(); } catch { /* 忽略 */ }
    setupPeerConnection(peer);
    updateTileStatus(peer);
  }, 0);
}

/**
 * 信令入口：把该 peer 的所有 SDP/ICE 操作排入串行队列逐一执行，
 * 与本地 offer 生成共用同一队列，杜绝 setLocal/setRemoteDescription 并发竞态。
 */
function handleSignal(from, data) {
  const peer = state.peers.get(from);
  if (!peer || !data || peer.closed) return;
  enqueuePeer(peer, () => processSignal(peer, data));
}

async function flushRemoteCandidates(peer) {
  if (peer.closed || !peer.pc || !peer.pc.remoteDescription || !peer.remoteCandidates.length) return;
  const list = peer.remoteCandidates;
  peer.remoteCandidates = [];
  for (const candidate of list) {
    if (peer.closed || !peer.pc) return;
    try {
      await peer.pc.addIceCandidate(candidate);
    } catch (err) {
      if (!peer.ignoreOffer) console.warn('补加 ICE 候选失败:', err);
    }
  }
}

async function processSignal(peer, data) {
  if (peer.closed || !peer.pc) return;
  const pc = peer.pc;

  if (data.description) {
    const desc = data.description;

    if (desc.type === 'offer') {
      // 双方同时发 offer 时的冲突（glare）处理；初始协商已由 initiator 独占 offer，正常不会触发
      const offerCollision = peer.makingOffer || pc.signalingState !== 'stable';
      peer.ignoreOffer = !peer.polite && offerCollision;
      if (peer.ignoreOffer) return; // impolite 一方坚持自己的 offer

      if (offerCollision) {
        // polite 一方回滚自己的 offer，接受对方的 offer
        try { await pc.setLocalDescription({ type: 'rollback' }); }
        catch { /* 现代浏览器 setRemoteDescription 会隐式回滚 */ }
        clearOfferTimeout(peer);
        peer.pendingOfferSeq = 0;
        peer.makingOffer = false;
      }

      await pc.setRemoteDescription(desc);
      peer.ignoreOffer = false;
      const isInitialOffer = !peer.initialRemoteOfferReceived;
      if (isInitialOffer) {
        peer.initialRemoteOfferReceived = true;
        // 老成员在 answer 中把本地音视频回传给新加入者（复用 offer 的 m-line）
        addLocalTracksToPeer(peer);
      }
      await flushRemoteCandidates(peer);

      // 显式 createAnswer（不依赖 setLocalDescription() 无参调用的新规范行为，兼容性更好）
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      sendSignal(peer.id, { description: pc.localDescription.toJSON() });

      // 自愈：最坏情况下（例如回滚导致本地数据通道段丢失）远端 offer/本端 answer 都不含
      // m=application，此时重建连接并重新作为 offerer，避免陷入 offer/answer 死循环。
      if (peer.initiator && !sdpHasApplication(pc)) {
        rebuildPeerConnection(peer, 'offer/answer 缺少数据通道段');
        return;
      }
      kickNegotiation(peer);
      return;
    }

    if (desc.type === 'answer') {
      if (pc.signalingState !== 'have-local-offer') {
        console.warn('收到非预期 answer（当前未处于 have-local-offer），已忽略');
        return;
      }
      await pc.setRemoteDescription(desc);
      peer.ignoreOffer = false;
      peer.pendingOfferSeq = 0;
      clearOfferTimeout(peer);
      peer.negotiationFailures = 0;
      peer.backoffUntil = 0;
      await flushRemoteCandidates(peer);

      // 核心修复：Chromium 回滚带 DataChannel 的 offer 后，后续 offer 可能永久丢失
      // m=application 段。若 answer 里没有 application 段而本端本应有聊天通道，
      // 不要继续触发新的 offer（那会形成无限循环），而是重建连接重新协商一次。
      if (peer.initiator && !sdpHasApplication(pc)) {
        rebuildPeerConnection(peer, 'answer 缺少数据通道段');
        return;
      }
      kickNegotiation(peer);
      return;
    }

    // 其他类型（如 rollback/pranswer）：按标准流程应用
    await pc.setRemoteDescription(desc);
    return;
  }

  if (data.candidate) {
    if (peer.ignoreOffer) return; // 属于被忽略 offer 的候选
    if (!pc.remoteDescription) {
      // 远端描述尚未就绪：缓存候选，等 setRemoteDescription 后按序补加，避免直接丢弃
      peer.remoteCandidates.push(data.candidate);
      return;
    }
    try {
      await pc.addIceCandidate(data.candidate);
    } catch (err) {
      if (!peer.ignoreOffer) console.warn('addIceCandidate 失败:', err);
    }
  }
}

function removePeer(peerId, { silent = false } = {}) {
  const peer = state.peers.get(peerId);
  if (!peer) return;
  const name = peer.name;
  peer.closed = true;
  clearOfferTimeout(peer);
  if (peer.negotiationTimer) { clearTimeout(peer.negotiationTimer); peer.negotiationTimer = null; }
  if (peer.rebuildTimer) { clearTimeout(peer.rebuildTimer); peer.rebuildTimer = null; }
  try { if (peer.pc) peer.pc.close(); } catch { /* 忽略 */ }
  peer.pc = null;
  if (peer.tile) peer.tile.remove();
  for (const ch of peer.channels) { try { ch.close(); } catch { /* 忽略 */ } }
  typingPeers.delete(peerId);
  const lost = purgeOutbox(peerId, silent ? null : name);
  if (lost > 0 && !silent) {
    addSystemMessage(`⚠️ 有 ${lost} 条发给 ${name} 的消息未送达（对方已离开，P2P 直连已结束）`);
  }
  state.peers.delete(peerId);
  if (state.spotlightId === peerId) state.spotlightId = null; // 被放大的成员离开 → 恢复自动模式
  renderSpotlight();
  renderTyping();
  updateOnlineCount();
}

/* ================= 聊天（DataChannel，P2P 不经服务器） ================= */

function wireChannel(peer, channel) {
  peer.channels.push(channel);

  const onOpen = () => {
    updateTileStatus(peer);
    flushOutboxFor(peer.id); // 通道就绪 → 补发暂存消息
  };
  channel.onopen = onOpen;
  channel.onclose = () => {
    peer.channels = peer.channels.filter((c) => c !== channel);
    updateTileStatus(peer);
    // 注意：这里不清理发给 TA 的暂存消息 —— 通道可能只是瞬时断开（如 ICE 重启），
    // 留着等通道重新就绪再补发；成员真正离开时由 removePeer 清理。
  };
  channel.onmessage = ({ data }) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }

    if (msg.kind === 'chat') {
      if (!msg.id || seenIds.has(msg.id)) return; // 去重
      rememberId(msg.id);
      addChatMessage(msg, false);
      typingPeers.delete(msg.from);
      renderTyping();
    } else if (msg.kind === 'typing') {
      showTyping(msg.from);
    }
  };
  // 竞态兜底：通道在挂好处理器之前就已 open（接收端事件排队晚到）时
  // onopen 永远不会再触发 —— 此时立即补发一次，避免消息卡在暂存队列
  if (channel.readyState === 'open') onOpen();
}

function rememberId(id) {
  seenIds.add(id);
  if (seenIds.size > 500) seenIds.clear(); // 简单防无限增长
}

function sendChatMessage(text) {
  const msg = {
    kind: 'chat',
    id: makeId(),
    from: state.myId,
    name: state.myName,
    text,
    ts: Date.now(),
  };
  rememberId(msg.id);
  addChatMessage(msg, true); // 本地立即回显
  broadcastData(msg);
}

/** 通过所有已打开的 P2P 数据通道广播（不经过服务器）
 *  聊天消息：还有成员的通道没打开时先暂存，其通道就绪（onopen）后自动补发，
 *  避免刚进房间/新成员刚加入的握手窗口期消息直接丢失并报「未能发送」；
 *  输入状态等瞬时信息：没有打开的通道就直接丢弃（不暂存、不提示）。 */
const OUTBOX_MAX = 100;          // 暂存上限
const OUTBOX_STUCK_MS = 20000;   // 超过该时长仍无法送达则明确提示失败状态
let outbox = [];                 // 暂存队列：[{ data, pending: Set<peerId>, queuedAt }]，pending = 尚未送达的成员
let outboxNoticeShown = false;   // 本轮暂存是否已提示过（避免重复刷屏）
let outboxDropped = 0;           // 因队列满被丢弃的消息数
let outboxStuckWarned = false;   // 本轮是否已提示「长时间未送达」

function broadcastData(data) {
  const reached = new Set();
  for (const [peerId, peer] of state.peers) {
    for (const ch of peer.channels) {
      if (ch.readyState === 'open') {
        try { ch.send(JSON.stringify(data)); reached.add(peerId); } catch { /* 忽略单个通道错误 */ }
      }
    }
  }
  if (data.kind !== 'chat') return; // 瞬时信息（如「正在输入」）不排队、不提示

  const pending = new Set();
  for (const peerId of state.peers.keys()) {
    if (!reached.has(peerId)) pending.add(peerId);
  }
  if (pending.size === 0) return; // 所有成员都已送达

  outbox.push({ data, pending, queuedAt: Date.now() });
  if (outbox.length > OUTBOX_MAX) {
    // 队列满：明确告知用户有消息未发送成功，而不是静默丢弃
    outbox.shift();
    outboxDropped++;
    if (outboxDropped === 1 || outboxDropped % 10 === 0) {
      addSystemMessage(`⚠️ 暂存消息已达上限（${OUTBOX_MAX} 条），已有 ${outboxDropped} 条消息未能发送；请检查与对方的 P2P 连接是否建立`);
    }
  }
  ensureOutboxTimer(); // 启动自愈重试（清空后自动停止）
  if (!outboxNoticeShown) {
    outboxNoticeShown = true;
    addSystemMessage('⏳ P2P 通道建立中，消息已暂存，通道就绪后自动发送');
  }
}

/** 某成员的通道就绪：把暂存中发给 TA 的消息按顺序补发 */
function flushOutboxFor(peerId) {
  if (!outbox.length) return;
  const peer = state.peers.get(peerId);
  if (!peer) return;
  const openChs = peer.channels.filter((c) => c.readyState === 'open');
  if (!openChs.length) return;
  const remain = [];
  for (const entry of outbox) {
    if (entry.pending.has(peerId)) {
      const payload = JSON.stringify(entry.data);
      let sent = false;
      for (const ch of openChs) {
        try { ch.send(payload); sent = true; } catch { /* 忽略 */ }
      }
      if (sent) entry.pending.delete(peerId);
    }
    if (entry.pending.size > 0) remain.push(entry);
  }
  outbox = remain;
  if (!outbox.length) { // 本轮结束，下次排队重新提示
    outboxNoticeShown = false;
    outboxStuckWarned = false;
    outboxDropped = 0;
  }
}

/** 成员真正离开：把它从暂存消息的待送达名单中移除，名单清空则丢弃该条。
 *  返回该成员本来还没收到的消息条数（用于提示未送达）。 */
function purgeOutbox(peerId) {
  let lost = 0;
  for (let i = outbox.length - 1; i >= 0; i--) {
    const entry = outbox[i];
    if (!entry.pending.has(peerId)) continue;
    entry.pending.delete(peerId);
    lost++;
    if (entry.pending.size === 0) outbox.splice(i, 1);
  }
  if (!outbox.length) {
    outboxNoticeShown = false;
    outboxStuckWarned = false;
    outboxDropped = 0;
  }
  return lost;
}

/** 第三重兜底（自愈）：暂存未清空时每 2 秒对所有未送达成员重试补发，
 *  覆盖错过 onopen、连接就绪事件先于入队、send 暂时失败等一切漏发场景 */
let outboxTimer = null;

function ensureOutboxTimer() {
  if (outboxTimer || !outbox.length) return;
  outboxTimer = setInterval(retryOutbox, 2000);
}

function retryOutbox() {
  if (!outbox.length) {
    clearInterval(outboxTimer);
    outboxTimer = null;
    return;
  }
  const ids = new Set();
  for (const entry of outbox) for (const id of entry.pending) ids.add(id);
  for (const id of ids) flushOutboxFor(id);
  if (!outbox.length) return;

  // 纯 P2P 失败状态提示：长时间无任何通道可用时明确告诉用户消息还没送达
  if (!outboxStuckWarned) {
    const now = Date.now();
    const oldest = outbox.reduce((min, e) => Math.min(min, e.queuedAt || now), now);
    if (now - oldest > OUTBOX_STUCK_MS) {
      outboxStuckWarned = true;
      const pendingIds = new Set();
      for (const entry of outbox) for (const id of entry.pending) pendingIds.add(id);
      const names = [...pendingIds].map((id) => state.peers.get(id)?.name).filter(Boolean);
      const who = names.length ? `（${names.join('、')}）` : '';
      addSystemMessage(`⚠️ 有 ${outbox.length} 条消息仍未送达${who}：P2P 数据通道未能建立，消息会继续暂存但对方暂时收不到`);
    }
  }
}

/* ================= 输入状态提示 ================= */

const typingPeers = new Map(); // peerId -> timeout

chatInput.addEventListener('input', () => {
  const now = Date.now();
  if (!chatInput.value.trim() || now - state.lastTypingSent < TYPING_INTERVAL) return;
  state.lastTypingSent = now;
  broadcastData({ kind: 'typing', from: state.myId, name: state.myName });
});

function showTyping(peerId) {
  if (!state.peers.has(peerId)) return;
  clearTypingTimer(peerId);
  typingPeers.set(peerId, setTimeout(() => {
    typingPeers.delete(peerId);
    renderTyping();
  }, TYPING_SHOW_MS));
  renderTyping();
}

function clearTypingTimer(peerId) {
  const t = typingPeers.get(peerId);
  if (t) { clearTimeout(t); typingPeers.delete(peerId); }
}

function renderTyping() {
  const names = [...typingPeers.keys()]
    .map((id) => state.peers.get(id) && state.peers.get(id).name)
    .filter(Boolean);
  if (names.length === 0) {
    typingBar.classList.add('hidden');
  } else {
    typingBar.textContent = names.join('、') + ' 正在输入…';
    typingBar.classList.remove('hidden');
  }
}

/* ================= 聊天面板开关与未读气泡 ================= */

let unreadCount = 0;

function isChatOpen() {
  return chatPanel.classList.contains('open');
}

/** 打开/关闭聊天面板；打开时清除未读气泡 */
function setChatOpen(open) {
  chatPanel.classList.toggle('open', open);
  if (open) clearUnread();
}

/** 聊天面板隐藏期间收到消息：右下角弹出未读气泡 */
function notifyUnread() {
  unreadCount++;
  chatBadgeCount.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
  chatBadge.classList.remove('hidden');
  // 重放弹出动画
  chatBadge.classList.remove('pop');
  void chatBadge.offsetWidth;
  chatBadge.classList.add('pop');
}

function clearUnread() {
  unreadCount = 0;
  chatBadge.classList.add('hidden');
  chatBadge.classList.remove('pop');
}

/* ================= 消息显示 ================= */

function addChatMessage(msg, self) {
  const div = document.createElement('div');
  div.className = 'msg' + (self ? ' self' : '');
  const time = new Date(msg.ts || Date.now())
    .toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  meta.textContent = self ? `我 · ${time}` : `${msg.name || '匿名'} · ${time}`;
  const body = document.createElement('div');
  body.className = 'msg-body';
  body.textContent = msg.text || '';
  div.append(meta, body);
  messagesEl.append(div);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  // 面板隐藏期间收到对方消息 → 角落气泡提示
  if (!self && !isChatOpen()) notifyUnread();
}

function addSystemMessage(text) {
  const div = document.createElement('div');
  div.className = 'msg system';
  div.textContent = text;
  messagesEl.append(div);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

/* ================= 视频画面（舞台 + 小窗布局） ================= */

/**
 * 当前应放大显示的成员：
 * 显式选择 > 自动模式（放大第一个加入的非本人画面；只有自己时放大自己）
 */
function currentSpotlightId() {
  if (state.spotlightId) {
    if (state.spotlightId === 'local' && state.localTile) return 'local';
    if (state.peers.has(state.spotlightId)) return state.spotlightId;
  }
  // 自动模式：Map 按加入顺序迭代，取第一个对方成员
  const firstPeer = state.peers.keys().next().value;
  return firstPeer || 'local';
}

/**
 * 点击小窗选择放大；点击舞台上的画面恢复自动模式。
 * 单人时点击自己保持自动模式（此时本就放大自己；若固化为"固定自己"，
 * 之后第二个人加入时将无法自动上台放大对方）。
 */
function selectSpotlight(id) {
  if (id === 'local' && state.peers.size === 0 && state.spotlightId !== 'local') return; // 单人：不固定自己，保留清除残留固定的入口
  state.spotlightId = (state.spotlightId === id) ? null : id;
  renderSpotlight();
}

/** 重排画面：放大目标上主舞台，其余成员小窗横排（本人在前） */
function renderSpotlight() {
  if (!state.localTile && state.peers.size === 0) return;

  const members = [];
  if (state.localTile) members.push({ id: 'local', tile: state.localTile });
  for (const [pid, peer] of state.peers) {
    if (peer.tile) members.push({ id: pid, tile: peer.tile });
  }
  if (members.length === 0) return;

  const targetId = currentSpotlightId();
  const target = members.find((m) => m.id === targetId) || members[0];

  // 主舞台（浮动全屏按钮保留在舞台内，保证全屏后可点击退出）
  if (mainStage.firstElementChild !== target.tile || mainStage.lastElementChild !== fsStageBtn) {
    mainStage.replaceChildren(target.tile, fsStageBtn);
  }
  target.tile.classList.add('stage');
  target.tile.classList.remove('strip');

  // 小窗条
  for (const m of members) {
    if (m === target) continue;
    m.tile.classList.remove('stage');
    m.tile.classList.add('strip');
    tileStrip.appendChild(m.tile);
  }
}

function addLocalTile() {
  const tile = document.createElement('div');
  tile.className = 'tile local';

  const video = document.createElement('video');
  video.autoplay = true;
  video.muted = true;   // 本地预览静音，避免回声
  video.playsInline = true;
  video.setAttribute('playsinline', ''); // Safari / iOS
  if (state.localStream) video.srcObject = state.localStream;

  const info = document.createElement('div');
  info.className = 'tile-info';
  const name = document.createElement('span');
  name.className = 'tile-name';
  name.textContent = `${state.myName}（我）`;
  info.append(name);

  const muteBtn = document.createElement('button');
  muteBtn.type = 'button';
  muteBtn.className = 'tile-mute';
  muteBtn.addEventListener('click', (e) => {
    e.stopPropagation(); // 阻止冒泡到瓦片，避免误触切换放大
    toggleMic();
  });

  tile.append(video, info, muteBtn);
  tile.addEventListener('click', () => selectSpotlight('local'));
  state.localTile = tile;
  state.localVideo = video;
  updateSelfMuteBtn();
  renderSpotlight();
}

function createRemoteTile(peer) {
  const tile = document.createElement('div');
  tile.className = 'tile';

  const video = document.createElement('video');
  video.autoplay = true;
  video.muted = true;   // 先静音：手机浏览器拦截带声音视频的自动播放，静音播放保证画面先出来
  video.playsInline = true;
  video.setAttribute('playsinline', ''); // Safari / iOS

  const status = document.createElement('span');
  status.className = 'status connecting';

  const info = document.createElement('div');
  info.className = 'tile-info';
  const name = document.createElement('span');
  name.className = 'tile-name';
  name.textContent = peer.name;
  info.append(status, name);

  const muteBtn = document.createElement('button');
  muteBtn.type = 'button';
  muteBtn.className = 'tile-mute';
  muteBtn.addEventListener('click', (e) => {
    e.stopPropagation(); // 阻止冒泡到瓦片，避免误触切换放大
    togglePeerAudio(peer);
  });

  // P2P 延迟徽标（右上角）：每 2 秒从 getStats 读候选对 RTT 更新
  const latency = document.createElement('span');
  latency.className = 'tile-latency';
  latency.textContent = '…';
  latency.title = '与该成员的 P2P 往返延迟（RTT）';

  tile.append(video, info, muteBtn, latency);
  tile.addEventListener('click', () => selectSpotlight(peer.id));

  peer.tile = tile;
  peer.latencyEl = latency;
  updatePeerMuteBtn(peer);
  updateTileStatus(peer);
  renderSpotlight();
}

/**
 * 挂载远端流并播放。
 * 策略：进入房间即尝试「带声音」播放——点按钮进房本身就是用户手势，
 * 浏览器（Chrome/Edge/Android 等）通常直接放行，无需再点一次；
 * 仅当被自动播放策略拦截（如无手势的书签链接自动进房、iOS 要求在
 * 手势处理器内调用 play()）时，才立刻退回静音播放保证画面可见，
 * 并显示「点击开启声音」横幅，用户触摸页面任意处后由 unlockSound() 恢复。
 */
function attachRemoteTile(peer) {
  if (!peer.tile) createRemoteTile(peer);
  const video = peer.tile.querySelector('video');
  // 仅当流对象或轨道数变化时才重新赋值 srcObject：
  // 部分 iOS/Safari 版本对「赋值后追加的轨道」不渲染（黑屏），需要重挂刷新；
  // 但无谓的重赋值会打断正在进行的 play()（abort），因此加了判断。
  const trackCount = peer.stream.getTracks().length;
  if (video.srcObject !== peer.stream || peer.attachedTrackCount !== trackCount) {
    video.srcObject = peer.stream;
    peer.attachedTrackCount = trackCount;
  }
  playRemoteVideo(peer);
}

/** 尝试带声音播放远端视频；仅当真正被自动播放策略拦截时才降级静音并提示 */
function playRemoteVideo(peer, attempt = 0) {
  const video = peer.tile && peer.tile.querySelector('video');
  if (!video) return;
  // 之前已被拦截且尚未解锁 → 直接静音，避免重复触发一次注定失败的 play()
  const blockedBefore = !soundUnlocked && !soundBanner.classList.contains('hidden');
  video.muted = peer.audioMuted || blockedBefore;
  const p = video.play();
  if (!p || !p.catch) return;
  p.catch((err) => {
    // 被新的流加载/赋值打断（AbortError）不是自动播放拦截，重试播放即可，
    // 切勿降级静音或弹横幅（否则 Edge 上双轨道先后到达时会误报“被拦截”）
    if (err && err.name === 'AbortError') {
      if (attempt < 3) playRemoteVideo(peer, attempt + 1);
      return;
    }
    if (video.muted) return; // 静音播放也失败（如连接已断开），无能为力
    // 真正的自动播放拦截（如 NotAllowedError）→ 先静音把画面放出来，并提示点击开启声音
    video.muted = true;
    video.play().catch(() => { /* 忽略 */ });
    showSoundBanner();
  });
}

/* ---- 声音解锁：用户手势后恢复远端声音 ---- */

let soundUnlocked = false; // 本次页面加载中是否已有用户手势

function showSoundBanner() { soundBanner.classList.remove('hidden'); }
function hideSoundBanner() { soundBanner.classList.add('hidden'); }

function unlockSound() {
  // 尚无手势，或横幅仍在（说明上次解锁后播放仍被拦截）时才需要处理
  const needRetry = !soundUnlocked || !soundBanner.classList.contains('hidden');
  if (!needRetry) return;
  soundUnlocked = true;
  hideSoundBanner();
  for (const peer of state.peers.values()) {
    const video = peer.tile && peer.tile.querySelector('video');
    if (!video) continue;
    // 在手势事件处理器内调用 play()：iOS/Safari 据此放行带声音播放
    video.muted = peer.audioMuted;
    const p = video.play();
    if (p && p.catch) {
      p.catch((err) => {
        if (err && err.name === 'AbortError') return; // 被打断不算拦截，交给 attachRemoteTile 重试
        // 仍被拦截 → 恢复静音播放并保留横幅，等下一次手势重试
        if (!peer.audioMuted) {
          video.muted = true;
          video.play().catch(() => { /* 忽略 */ });
          showSoundBanner();
        }
      });
    }
  }
}

// 捕获阶段监听任意交互：触摸/点击/按键即视为用户手势，允许浏览器放行带声音播放
document.addEventListener('pointerdown', unlockSound, true);
document.addEventListener('touchend', unlockSound, true); // 老 iOS 无 Pointer Events 时兜底
document.addEventListener('keydown', unlockSound, true);

const STATE_CLASS = {
  connected: 'connected',
  completed: 'connected',
  connecting: 'connecting',
  new: 'connecting',
  checking: 'connecting',
  disconnected: 'disconnected',
  failed: 'failed',
  closed: 'failed',
};

function updateTileStatus(peer) {
  if (!peer.tile) return;
  const status = peer.tile.querySelector('.status');
  if (!status) return;
  const cs = peer.pc.connectionState;
  const cls = STATE_CLASS[cs] || 'connecting';
  status.className = 'status ' + cls;
  status.title = `连接状态: ${cs} / ICE: ${peer.pc.iceConnectionState}`;
}

function updateOnlineCount() {
  onlineCount.textContent = `👥 ${1 + state.peers.size} 人在线`;
}

/* ================= P2P 延迟统计（getStats 候选对 RTT） ================= */

let latencyTimer = null;

/** 从 pc.getStats() 读取当前生效候选对：RTT（毫秒）+ 实际连接路径（IPv4/IPv6、直连/中继、候选类型） */
async function readPeerStats(pc) {
  try {
    const stats = await pc.getStats();
    const getById = (id) => (id && stats.get ? stats.get(id) : null);
    let best = null;
    stats.forEach((r) => {
      if (r.type !== 'candidate-pair' || r.state !== 'succeeded') return;
      if (typeof r.currentRoundTripTime !== 'number') return;
      // 优先取被提名（真正在用）的候选对
      if (!best || (r.nominated && !best.nominated)) best = r;
    });
    if (!best) return null;

    const local = getById(best.localCandidateId);
    const remote = getById(best.remoteCandidateId);
    const addrOf = (c) => (c && (c.address || c.ip)) || '';
    const sample = addrOf(remote) || addrOf(local);
    return {
      rtt: Math.round(best.currentRoundTripTime * 1000),
      family: sample.includes(':') ? 'IPv6' : 'IPv4',
      localType: (local && local.candidateType) || '?',
      remoteType: (remote && remote.candidateType) || '?',
      protocol: String((local && local.protocol) || (remote && remote.protocol) || '').toUpperCase(),
      relay: (local && local.candidateType === 'relay') || (remote && remote.candidateType === 'relay'),
    };
  } catch { return null; }
}

function renderLatency(peer, info) {
  const el = peer.latencyEl;
  if (!el) return;
  if (!info) {
    el.textContent = '…';
    el.className = 'tile-latency';
    el.title = '与该成员的 P2P 往返延迟（RTT）';
    return;
  }
  const { rtt } = info;
  el.textContent = rtt + 'ms';
  el.className = 'tile-latency ' + (rtt < 80 ? 'ok' : rtt < 200 ? 'mid' : 'bad');
  // tooltip 显示实际路径：IPv4/IPv6 + 直连/中继 + 候选类型（host 本机 / srflx 公网映射 / relay 中继）
  const path = `${info.family} ${info.relay ? '中继' : '直连'} · ${info.localType} ↔ ${info.remoteType}` +
    (info.protocol ? ` · ${info.protocol}` : '');
  el.title = `与该成员的 P2P 往返延迟（RTT）· 路径：${path}`;
}

/** 直连超过该时长仍未建立时，提示一次可能原因（帮助定位网络受限） */
const STALL_HINT_MS = 15000;

async function updateLatencies() {
  const now = Date.now();
  for (const peer of state.peers.values()) {
    if (!peer.latencyEl || peer.closed || !peer.pc) continue;
    const pc = peer.pc;
    renderLatency(peer, await readPeerStats(pc));

    const cs = pc.connectionState;
    const ics = pc.iceConnectionState;

    // disconnected 持续超过宽限期才重启 ICE（节流在 requestIceRestart 内）；failed 已在事件里触发
    if (cs === 'disconnected' || ics === 'disconnected') {
      if (!peer.disconnectedAt) peer.disconnectedAt = now;
      else if (now - peer.disconnectedAt > ICE_DISCONNECT_GRACE_MS) requestIceRestart(peer, '连接中断');
    } else if (cs === 'connected' || cs === 'completed' || ics === 'connected' || ics === 'completed') {
      peer.disconnectedAt = 0;
    }

    if (peer.everConnected) {
      // 曾经连上过、后来断开：提示「连接中断」而不是误报「直连尚未建立」
      const bad = cs === 'failed' || cs === 'disconnected' || ics === 'failed' || ics === 'disconnected';
      if (bad && !peer.dropHinted) {
        peer.dropHinted = true;
        addSystemMessage(`⚠️ 与 ${peer.name} 的连接中断（${cs}），正在尝试自动恢复；若长时间未恢复可尝试重新进入房间`);
      }
      continue;
    }

    // 首次连接卡住提示：15 秒仍未连上 → 区分信令/协商/ICE 原因，每个成员只提示一次
    if (!peer.stallHinted && cs !== 'connected' && cs !== 'completed' && now - peer.createdAt > STALL_HINT_MS) {
      peer.stallHinted = true;
      let reason;
      if (state.reconnecting || !state.ws || state.ws.readyState !== WebSocket.OPEN) {
        reason = '信令连接已断开，正在自动重连';
      } else if (peer.negotiationFailures > 0 || pc.signalingState !== 'stable') {
        reason = 'SDP 媒体协商未能完成（answer/offer 超时或失败）';
      } else if (cs === 'failed' || ics === 'failed') {
        reason = 'ICE 连接失败，可能是双方网络/防火墙/NAT 限制';
      } else {
        reason = 'ICE 候选连通性检查尚未完成，可能是双方网络/防火墙/NAT 限制';
      }
      addSystemMessage(`⚠️ 与 ${peer.name} 的直连尚未建立（${cs}）：${reason}；画面与聊天暂不可用，可尝试切换网络（如 Wi-Fi ↔ 流量）后重新进入房间`);
    }
  }
}

function startLatencyStats() {
  if (latencyTimer) return;
  updateLatencies();
  latencyTimer = setInterval(updateLatencies, 2000);
}

function stopLatencyStats() {
  if (latencyTimer) { clearInterval(latencyTimer); latencyTimer = null; }
}

/* ================= 通话时长计时 ================= */

let callTimerHandle = null;
let callStartedAt = 0;

/** 时长格式：不足 1 小时 → mm:ss；≥1 小时 → h:mm:ss */
function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** 每次渲染都按时间戳重算，即使后台标签节流导致间隔不准也不会累计误差 */
function renderCallTimer() {
  callTimer.textContent = '⏱ ' + formatDuration(Date.now() - callStartedAt);
}

function startCallTimer() {
  stopCallTimer();
  callStartedAt = Date.now();
  callTimer.classList.remove('hidden');
  renderCallTimer();
  callTimerHandle = setInterval(renderCallTimer, 1000);
}

function stopCallTimer() {
  if (callTimerHandle) { clearInterval(callTimerHandle); callTimerHandle = null; }
  callTimer.classList.add('hidden');
  callTimer.textContent = '⏱ 00:00';
}

// 切回标签页时立即校正（后台标签 setInterval 可能被节流）
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && callTimerHandle) renderCallTimer();
});

/* ================= 全屏（网页全屏 / 舞台全屏） ================= */

/** 当前处于全屏的元素（兼容 webkit 前缀），无则返回 null */
function currentFullscreenEl() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}

/** 让指定元素进入/退出全屏（同一元素再点为退出；已有其他元素全屏则先退后进） */
function toggleFullscreen(el) {
  const cur = currentFullscreenEl();
  const exitFs = () => {
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (exit) { const p = exit.call(document); if (p && p.catch) p.catch(() => { /* 忽略 */ }); }
  };
  const enterFs = () => {
    const req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (!req) return; // 浏览器不支持（如 iOS Safari 不支持任意元素全屏）
    try { const p = req.call(el); if (p && p.catch) p.catch(() => { /* 用户拒绝或不支持，静默 */ }); }
    catch { /* 忽略 */ }
  };

  if (cur === el) {
    exitFs();
  } else if (cur) {
    // 部分浏览器不支持全屏中直接替换元素：先退出，收到事件后再进入
    const onChange = () => {
      document.removeEventListener('fullscreenchange', onChange);
      document.removeEventListener('webkitfullscreenchange', onChange);
      enterFs();
    };
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('webkitfullscreenchange', onChange);
    exitFs();
  } else {
    enterFs();
  }
}

/** 按当前全屏状态同步两个按钮的高亮与提示文字 */
function syncFullscreenBtns() {
  const cur = currentFullscreenEl();
  const pageFs = cur === document.documentElement;
  const stageFs = cur === mainStage;
  fsPageBtn.classList.toggle('active', pageFs);
  fsPageBtn.title = pageFs ? '退出网页全屏' : '网页全屏';
  fsStageBtn.classList.toggle('active', stageFs);
  fsStageBtn.title = stageFs ? '退出舞台全屏' : '舞台全屏';
}

fsPageBtn.addEventListener('click', () => toggleFullscreen(document.documentElement));
fsStageBtn.addEventListener('click', () => toggleFullscreen(mainStage));
document.addEventListener('fullscreenchange', syncFullscreenBtns);
document.addEventListener('webkitfullscreenchange', syncFullscreenBtns);

/* ================= 媒体：获取 / 开关 / 切换 ================= */

/** 获取摄像头+麦克风（优先使用记忆的设备，失败退回默认设备） */
async function acquireMedia() {
  if (state.localStream) return true;
  const { cameraId, micId } = state.settings;
  try {
    state.localStream = await navigator.mediaDevices.getUserMedia({
      video: cameraId ? { deviceId: { exact: cameraId } } : true,
      audio: micId ? { deviceId: { exact: micId } } : true,
    });
    return true;
  } catch { /* 退回默认设备 */ }
  try {
    state.localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    return true;
  } catch { /* 放弃 */ }
  return false;
}

function toggleTrack(kind, btn, onIcon, offIcon) {
  if (!state.localStream) return;
  const track = state.localStream.getTracks().find((t) => t.kind === kind);
  if (!track) {
    addSystemMessage(kind === 'audio' ? '⚠️ 没有麦克风设备' : '⚠️ 没有摄像头设备');
    return;
  }
  track.enabled = !track.enabled;
  btn.textContent = track.enabled ? onIcon : offIcon;
  btn.classList.toggle('off', !track.enabled);
  if (kind === 'video' && state.localVideo) {
    state.localVideo.classList.toggle('cam-off', !track.enabled);
  }
  if (kind === 'audio') updateSelfMuteBtn();
}

/** 头部麦克风按钮与自己视频窗口静音按钮共用的切换入口 */
function toggleMic() {
  toggleTrack('audio', micBtn, '🎙️', '🔇');
}

/** 按当前麦克风状态刷新自己视频窗口右下角的静音按钮 */
function updateSelfMuteBtn() {
  const btn = state.localTile && state.localTile.querySelector('.tile-mute');
  if (!btn) return;
  const track = state.localStream && state.localStream.getTracks().find((t) => t.kind === 'audio');
  if (!track) {
    btn.textContent = '🔇';
    btn.classList.add('off');
    btn.title = '没有可用的麦克风';
    return;
  }
  btn.textContent = track.enabled ? '🎙️' : '🔇';
  btn.classList.toggle('off', !track.enabled);
  btn.title = track.enabled ? '静音我的麦克风' : '麦克风已静音，点击恢复';
}

/** 关闭/恢复某个远端成员的声音（仅对本机生效，不影响房间里的其他人） */
function togglePeerAudio(peer) {
  peer.audioMuted = !peer.audioMuted;
  const video = peer.tile && peer.tile.querySelector('video');
  if (video) video.muted = peer.audioMuted || !soundUnlocked;
  updatePeerMuteBtn(peer);
}

/** 按静音状态刷新某远端成员视频窗口右下角的按钮 */
function updatePeerMuteBtn(peer) {
  const btn = peer.tile && peer.tile.querySelector('.tile-mute');
  if (!btn) return;
  btn.textContent = peer.audioMuted ? '🔇' : '🔊';
  btn.classList.toggle('off', peer.audioMuted);
  btn.title = peer.audioMuted ? '已关闭 TA 的声音，点击恢复' : '关闭 TA 的声音（仅自己听不到）';
}

/** 把视频轨道替换进所有 P2P 连接（切换摄像头 / 屏幕分享共用） */
async function replaceVideoTrack(newTrack) {
  const jobs = [];
  for (const peer of state.peers.values()) {
    const sender = peer.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (sender) {
      // 同类轨道替换，无需重新协商
      jobs.push(sender.replaceTrack(newTrack).catch((err) => console.warn('replaceTrack 失败:', err)));
    } else {
      // 没有视频发送器（如纯文字模式），新增轨道触发自动协商
      addTrackToPeer(peer, newTrack, state.localStream || new MediaStream());
    }
  }
  await Promise.all(jobs);
}

async function switchCamera(deviceId) {
  if (!deviceId || state.isScreenSharing) return;
  state.settings.cameraId = deviceId;
  saveSettings();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: { exact: deviceId } },
      audio: false,
    });
    const newTrack = stream.getVideoTracks()[0];
    const oldTrack = state.localStream && state.localStream.getVideoTracks()[0];
    if (oldTrack) newTrack.enabled = oldTrack.enabled; // 保持开/关状态
    await replaceVideoTrack(newTrack);
    if (oldTrack) {
      oldTrack.stop();
      try { state.localStream.removeTrack(oldTrack); } catch { /* 忽略 */ }
    }
    if (state.localStream) state.localStream.addTrack(newTrack);
    if (state.localVideo) state.localVideo.srcObject = state.localStream;
    addSystemMessage('✅ 已切换摄像头');
  } catch (err) {
    addSystemMessage('⚠️ 切换摄像头失败: ' + err.message);
  }
  renderDeviceOptions();
}

async function switchMic(deviceId) {
  if (!deviceId) return;
  state.settings.micId = deviceId;
  saveSettings();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: { exact: deviceId } },
      video: false,
    });
    const newTrack = stream.getAudioTracks()[0];
    const oldTrack = state.localStream && state.localStream.getAudioTracks()[0];
    if (oldTrack) newTrack.enabled = oldTrack.enabled; // 保持静音状态
    for (const peer of state.peers.values()) {
      const sender = peer.pc.getSenders().find((s) => s.track && s.track.kind === 'audio');
      if (sender) {
        await sender.replaceTrack(newTrack).catch((err) => console.warn('replaceTrack 失败:', err));
      } else {
        addTrackToPeer(peer, newTrack, state.localStream || new MediaStream());
      }
    }
    if (oldTrack) {
      oldTrack.stop();
      try { state.localStream.removeTrack(oldTrack); } catch { /* 忽略 */ }
    }
    if (state.localStream) state.localStream.addTrack(newTrack);
    addSystemMessage('✅ 已切换麦克风');
  } catch (err) {
    addSystemMessage('⚠️ 切换麦克风失败: ' + err.message);
  }
  renderDeviceOptions();
}

async function switchSpeaker(deviceId) {
  if (!deviceId) return;
  state.settings.speakerId = deviceId;
  saveSettings();
  if (!('setSinkId' in HTMLMediaElement.prototype)) return;
  for (const peer of state.peers.values()) {
    const v = peer.tile && peer.tile.querySelector('video');
    if (v) {
      try { await v.setSinkId(deviceId); } catch (err) { console.warn('setSinkId 失败:', err); }
    }
  }
}

/* ================= 屏幕分享 ================= */

async function startScreenShare() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    addSystemMessage('⚠️ 当前浏览器不支持屏幕分享');
    return;
  }
  try {
    const screen = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 30 } },
      audio: false,
    });
    const track = screen.getVideoTracks()[0];
    state.screenTrack = track;
    state.isScreenSharing = true;
    track.onended = () => stopScreenShare(); // 浏览器自带「停止分享」按钮
    await replaceVideoTrack(track);

    // 本地预览切换为屏幕内容（取消镜像）
    if (state.localVideo) {
      state.localVideo.srcObject = screen;
      state.localVideo.classList.add('no-mirror');
    }
    shareBtn.classList.add('active');
    shareBtn.textContent = '🛑';
    shareBtn.title = '停止屏幕分享';
    addSystemMessage('🖥️ 你正在分享屏幕（点击 🛑 或浏览器「停止分享」结束）');
  } catch (err) {
    if (err && err.name !== 'NotAllowedError') {
      addSystemMessage('⚠️ 屏幕分享失败: ' + err.message);
    }
  }
  renderDeviceOptions();
}

async function stopScreenShare() {
  if (!state.isScreenSharing) return;
  state.isScreenSharing = false;

  if (state.screenTrack) {
    try { state.screenTrack.stop(); } catch { /* 忽略 */ }
    state.screenTrack = null;
  }

  // 恢复摄像头画面；若没有摄像头，则把屏幕轨从各连接移除
  const camTrack = state.localStream && state.localStream.getVideoTracks()[0];
  if (camTrack) {
    await replaceVideoTrack(camTrack);
  } else {
    for (const peer of state.peers.values()) {
      const sender = peer.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
      if (sender) { try { peer.pc.removeTrack(sender); } catch { /* 忽略 */ } }
    }
  }

  if (state.localVideo) {
    state.localVideo.srcObject = state.localStream || null;
    state.localVideo.classList.remove('no-mirror');
  }
  shareBtn.classList.remove('active');
  shareBtn.textContent = '🖥️';
  shareBtn.title = '屏幕分享';
  addSystemMessage('屏幕分享已结束');
  renderDeviceOptions();
}

/* ================= 设备列表与设置弹窗 ================= */

async function refreshDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    state.deviceInfos = {
      cameras: devices.filter((d) => d.kind === 'videoinput'),
      mics: devices.filter((d) => d.kind === 'audioinput'),
      speakers: devices.filter((d) => d.kind === 'audiooutput'),
    };
    renderDeviceOptions();
  } catch (err) {
    settingsError.textContent = '无法获取设备列表: ' + err.message;
  }
}

function fillSelect(select, devices, currentId, defaultLabel) {
  const prev = select.value;
  select.innerHTML = '';
  let i = 1;
  for (const d of devices) {
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = d.label || `${defaultLabel} ${i++}`;
    select.append(opt);
  }
  const target = currentId || prev;
  if (target && [...select.options].some((o) => o.value === target)) {
    select.value = target;
  }
}

function renderDeviceOptions() {
  fillSelect(cameraSelect, state.deviceInfos.cameras, state.settings.cameraId, '摄像头');
  fillSelect(micSelect, state.deviceInfos.mics, state.settings.micId, '麦克风');
  // 扬声器选择仅在支持 setSinkId 的浏览器显示（Chrome 支持，Safari 暂不支持）
  if ('setSinkId' in HTMLMediaElement.prototype) {
    speakerRow.classList.remove('hidden');
    fillSelect(speakerSelect, state.deviceInfos.speakers, state.settings.speakerId, '扬声器');
  } else {
    speakerRow.classList.add('hidden');
  }
  // 屏幕分享期间禁止切换/关闭摄像头
  cameraSelect.disabled = state.isScreenSharing;
  camBtn.disabled = state.isScreenSharing;
}

function mediaRetryBtnShow() {
  if (mediaRetryBtn) mediaRetryBtn.classList.remove('hidden');
}

function mediaRetryBtnHide() {
  if (mediaRetryBtn) mediaRetryBtn.classList.add('hidden');
}

function openSettings() {
  settingsPanel.classList.remove('hidden');
  settingsError.textContent = '';
  refreshDevices();
}

function closeSettings() {
  settingsPanel.classList.add('hidden');
}

/* ================= 媒体重试按钮 ================= */

if (mediaRetryBtn) {
  mediaRetryBtn.addEventListener('click', async () => {
    if (state.localStream) return;
    mediaRetryBtn.disabled = true;
    try {
      const ok = await acquireMedia();
      if (ok) {
        // 把轨道加入所有已有的 P2P 连接（触发自动重新协商；等待首轮 offer 的 responder 会在 answer 时加入）
        for (const peer of state.peers.values()) {
          for (const track of state.localStream.getTracks()) {
            addTrackToPeer(peer, track, state.localStream);
          }
        }
        if (state.localVideo) state.localVideo.srcObject = state.localStream;
        updateSelfMuteBtn(); // 同步自己窗口右下角的静音按钮状态
        addSystemMessage('✅ 摄像头/麦克风已开启');
        mediaRetryBtn.classList.add('hidden');
      } else {
        addSystemMessage('⚠️ 仍无法获取摄像头/麦克风，请检查系统权限');
      }
    } finally {
      mediaRetryBtn.disabled = false;
    }
  });
}

/* ================= 事件绑定 ================= */

joinBtn.addEventListener('click', joinRoom);
roomInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(); });
nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(); });

chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;
  chatInput.value = '';
  sendChatMessage(text);
});

micBtn.addEventListener('click', toggleMic);
camBtn.addEventListener('click', () => toggleTrack('video', camBtn, '📷', '🚫'));

shareBtn.addEventListener('click', () => {
  if (state.isScreenSharing) stopScreenShare();
  else startScreenShare();
});

settingsBtn.addEventListener('click', openSettings);
settingsClose.addEventListener('click', closeSettings);
settingsPanel.addEventListener('click', (e) => {
  if (e.target === settingsPanel) closeSettings(); // 点击遮罩关闭
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeSettings(); closeLeaveConfirm(); }
});

cameraSelect.addEventListener('change', () => switchCamera(cameraSelect.value));
micSelect.addEventListener('change', () => switchMic(micSelect.value));
speakerSelect.addEventListener('change', () => switchSpeaker(speakerSelect.value));

chatToggleBtn.addEventListener('click', () => setChatOpen(!isChatOpen()));
chatCloseBtn.addEventListener('click', () => setChatOpen(false));
chatBadge.addEventListener('click', () => setChatOpen(true));

// 离开房间：二次确认弹窗（默认焦点在「取消」，防误触回车直接退出）
function openLeaveConfirm() {
  leaveConfirmPanel.classList.remove('hidden');
  leaveCancelBtn.focus();
}

function closeLeaveConfirm() {
  leaveConfirmPanel.classList.add('hidden');
}

leaveBtn.addEventListener('click', openLeaveConfirm);
leaveCancelBtn.addEventListener('click', () => { closeLeaveConfirm(); leaveBtn.focus(); });
leaveConfirmBtn.addEventListener('click', () => { closeLeaveConfirm(); leaveRoom(); });
leaveConfirmPanel.addEventListener('click', (e) => {
  if (e.target === leaveConfirmPanel) closeLeaveConfirm(); // 点击遮罩取消
});

// 设备热插拔时刷新列表
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', () => {
    if (state.joined) refreshDevices();
  });
}

/* ================= 历史房间下拉 ================= */

function renderRoomHistory() {
  const list = loadRoomHistory();
  roomHistoryEl.replaceChildren();
  for (const item of list) {
    const row = document.createElement('div');
    row.className = 'history-row';
    row.dataset.room = item.room;
    row.dataset.name = item.name || '';

    const room = document.createElement('span');
    room.className = 'history-room';
    room.textContent = item.room;

    const nm = document.createElement('span');
    nm.className = 'history-name';
    nm.textContent = item.name || '';

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'history-del';
    del.textContent = '✕';
    del.title = '删除该记录';

    row.append(room, nm, del);
    roomHistoryEl.append(row);
  }
  return list.length;
}

function showRoomHistory() {
  if (renderRoomHistory() > 0) roomHistoryEl.classList.remove('hidden');
}

function hideRoomHistory() {
  roomHistoryEl.classList.add('hidden');
}

roomInput.addEventListener('focus', showRoomHistory);
// 兜底：输入框已处于聚焦状态时（如刷新后焦点被恢复）点击不会再触发 focus 事件，
// 这里对鼠标按下也幂等触发一次展开
roomInput.addEventListener('mousedown', showRoomHistory);
roomInput.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideRoomHistory(); });

// 鼠标按下在下拉内时不抢焦点（否则输入框失焦会先隐藏下拉，点不到）
roomHistoryEl.addEventListener('mousedown', (e) => e.preventDefault());

roomHistoryEl.addEventListener('click', (e) => {
  const row = e.target.closest('.history-row');
  if (!row) return;
  if (e.target.closest('.history-del')) { // 删除该条记录
    forgetRoom(row.dataset.room);
    if (renderRoomHistory() === 0) hideRoomHistory();
    return;
  }
  // 点击行：回填房间与昵称（textContent 赋值，天然防注入）
  roomInput.value = row.dataset.room;
  nameInput.value = row.dataset.name;
  hideRoomHistory();
});

// 点击下拉之外的地方（含昵称输入框、进入按钮）则收起
document.addEventListener('mousedown', (e) => {
  const field = roomInput.closest('label');
  if (field && !field.contains(e.target)) hideRoomHistory();
});

/* ================= 初始化 ================= */

// 先载入设备偏好（localStorage），再处理链接自动进入
// （确保自动加入时 getUserMedia 就能用到已保存的设备）
loadSettings();

// 从链接解析 #room=xxx&name=yyy：同时含房间与昵称时自动进入聊天室（书签直达）
// 链接参数优先（保持直达功能不变）；链接缺省的部分用本地历史记录的最近值兜底
const hashParams = new URLSearchParams(location.hash.slice(1));
const lastJoin = loadRoomHistory()[0];
if (hashParams.get('room')) roomInput.value = hashParams.get('room');
else if (lastJoin) roomInput.value = lastJoin.room;
if (hashParams.get('name')) nameInput.value = hashParams.get('name');
else if (lastJoin && lastJoin.name) nameInput.value = lastJoin.name;
if (hashParams.get('room') && hashParams.get('name')) {
  joinRoom();
}
