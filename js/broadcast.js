import {
  REACTIONS, FOCUS_MIN, BREAK_MIN, MODE_LABEL,
  generateRoomId, isValidRoomId, hostPeerId, peerOptions, watchUrl,
  formatDuration, sanitizeName, sanitizeText, toast, floatReaction, chime,
  timerRemaining,
} from './common.js';

const $ = (id) => document.getElementById(id);
const ROOM_KEY = 'studycam.roomId';
const GOAL_KEY = 'studycam.goal';
const REACTION_INTERVAL_MS = 700;

// ---------- 状態 ----------
let roomId = loadRoomId();
let peer = null;
let peerGen = 0;           // 古い Peer のイベントを無視するための世代番号
let localStream = null;
let facing = 'user';
let micOn = false;
let away = false;
let live = false;
let wakeLock = null;
let sessionStartedAt = 0;
let goal = localStorage.getItem(GOAL_KEY) || '';
/** @type {Map<string, {name: string, conn: any, call: any, lastReaction: number}>} */
const viewers = new Map();

const timer = {
  mode: 'idle',            // idle | focus | break
  running: false,
  endsAt: null,
  remainingMs: FOCUS_MIN * 60_000,
  totalMs: FOCUS_MIN * 60_000,
  pomodoros: 0,
};

function loadRoomId() {
  const saved = localStorage.getItem(ROOM_KEY);
  if (isValidRoomId(saved)) return saved;
  const id = generateRoomId();
  localStorage.setItem(ROOM_KEY, id);
  return id;
}

// ---------- 画面表示 ----------
function setStatus(text, kind = '') {
  const el = $('status');
  el.textContent = text;
  el.className = `status ${kind}`;
}

function show(section) {
  for (const id of ['setup', 'live', 'ended']) $(id).hidden = id !== section;
}

function renderShareUrl() {
  $('share-url').value = watchUrl(roomId);
}

function renderViewers() {
  const list = $('viewer-list');
  list.replaceChildren();
  for (const [id, v] of viewers) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = `👤 ${v.name}`;
    const kick = document.createElement('button');
    kick.className = 'btn ghost tiny';
    kick.textContent = '退出させる';
    kick.title = 'この人の視聴を終了します（完全に締め出すには「新しいURLを発行」してください）';
    kick.addEventListener('click', () => kickViewer(id));
    li.append(name, kick);
    list.append(li);
  }
  $('no-viewers').hidden = viewers.size > 0;
  $('viewer-count').textContent = String(viewers.size);
  $('watching-badge').classList.toggle('active', viewers.size > 0);
  document.title = viewers.size > 0
    ? `🔴 ${viewers.size}人が見ています | StudyCamera`
    : '🔴 配信中 | StudyCamera';
}

function renderMic() {
  const btn = $('mic-btn');
  const hasAudio = localStream?.getAudioTracks().length > 0;
  btn.disabled = !hasAudio;
  btn.textContent = !hasAudio ? '🎙 マイクなし' : micOn ? '🎙 マイクON' : '🔇 マイクOFF';
  btn.classList.toggle('on', micOn);
}

function renderTimer() {
  const remaining = timerRemaining(timer);
  $('timer-mode').textContent = MODE_LABEL[timer.mode];
  $('timer-mode').className = `timer-mode ${timer.mode}`;
  $('timer-remaining').textContent = formatDuration(remaining);
  $('timer-start').hidden = timer.running;
  $('timer-start').textContent = timer.mode === 'idle' ? '▶ 集中スタート' : '▶ 再開';
  $('timer-pause').hidden = !timer.running;
  $('timer-skip').hidden = timer.mode === 'idle';
  $('timer-reset').hidden = timer.mode === 'idle';
  $('pomodoro-count').textContent = String(timer.pomodoros);
  $('session-time').textContent = formatDuration(live ? Date.now() - sessionStartedAt : 0);

  const st = $('stage-timer');
  st.hidden = timer.mode === 'idle';
  st.textContent = `${MODE_LABEL[timer.mode]} ${formatDuration(remaining)}${timer.running ? '' : '（一時停止）'}`;
  st.className = `stage-timer ${timer.mode}`;
}

// ---------- 視聴者への送信 ----------
function timerSnapshot() {
  return {
    mode: timer.mode,
    running: timer.running,
    remainingMs: timerRemaining(timer),
    totalMs: timer.totalMs,
    sessionMs: Date.now() - sessionStartedAt,
    pomodoros: timer.pomodoros,
  };
}

function send(v, msg) {
  try {
    if (v.conn.open) v.conn.send(msg);
  } catch (err) {
    console.warn('send failed', err);
  }
}

function broadcast(msg) {
  for (const v of viewers.values()) send(v, msg);
}

function broadcastState() {
  if (!live) return;
  broadcast({
    type: 'state',
    viewers: [...viewers.values()].map((v) => v.name),
    timer: timerSnapshot(),
    micOn,
    goal,
    away,
  });
}

// ---------- PeerJS ----------
function startPeer() {
  const gen = ++peerGen;
  const isCurrent = () => gen === peerGen && live;
  setStatus('サーバーに接続中…', 'warn');

  const p = new Peer(hostPeerId(roomId), peerOptions());
  peer = p;

  p.on('open', () => {
    if (!isCurrent()) return;
    setStatus('● 配信中', 'ok');
  });

  p.on('connection', (conn) => {
    if (!isCurrent()) return conn.close();
    handleConnection(conn);
  });

  p.on('disconnected', () => {
    if (!isCurrent() || p.destroyed) return;
    // シグナリングサーバーから切れただけ。既存の視聴者との映像は続く。
    setStatus('再接続中…', 'warn');
    setTimeout(() => {
      if (isCurrent() && !p.destroyed && p.disconnected) p.reconnect();
    }, 2000);
  });

  p.on('error', (err) => {
    if (!isCurrent()) return;
    console.warn('peer error', err.type, err);
    switch (err.type) {
      case 'peer-unavailable':
        return; // 退出済みの視聴者への発信など。無視してよい
      case 'unavailable-id':
        // リロード直後は前の接続がサーバーに数秒残る。別タブで配信中の場合もここに来る。
        setStatus('前の接続が残っています。再試行中…（別のタブで配信していたら閉じてください）', 'warn');
        restartPeerLater(4000);
        return;
      case 'network':
      case 'server-error':
      case 'socket-error':
      case 'socket-closed':
        setStatus('サーバーに接続できません。再試行中…', 'warn');
        restartPeerLater(5000);
        return;
      case 'browser-incompatible':
        setStatus('このブラウザは対応していません', 'error');
        return;
      default:
        setStatus(`エラー: ${err.type}`, 'error');
    }
  });
}

function restartPeerLater(ms) {
  const gen = peerGen;
  peer?.destroy();
  setTimeout(() => {
    if (gen === peerGen && live) startPeer();
  }, ms);
}

function handleConnection(conn) {
  conn.on('data', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello') onHello(conn, msg);
    else if (msg.type === 'reaction') onReaction(conn.peer, msg);
  });
  conn.on('close', () => removeViewer(conn.peer));
  conn.on('error', (err) => {
    console.warn('conn error', err);
    removeViewer(conn.peer);
  });
}

function onHello(conn, msg) {
  if (viewers.has(conn.peer)) return;
  const name = sanitizeName(msg.name);
  const v = { name, conn, call: null, lastReaction: 0 };
  viewers.set(conn.peer, v);
  callViewer(conn.peer, v);
  toast(`👀 ${name} が見に来ました`);
  renderViewers();
  broadcastState();
}

function callViewer(id, v) {
  const call = peer.call(id, localStream);
  if (!call) return;
  v.call = call;
  call.on('error', (err) => console.warn('call error', err));
  call.on('close', () => {
    if (v.call === call) v.call = null;
  });
}

function onReaction(id, msg) {
  const v = viewers.get(id);
  if (!v || !REACTIONS.includes(msg.emoji)) return;
  const now = Date.now();
  if (now - v.lastReaction < REACTION_INTERVAL_MS) return;
  v.lastReaction = now;
  floatReaction($('reactions-layer'), msg.emoji, v.name);
  broadcast({ type: 'reaction', emoji: msg.emoji, name: v.name });
}

function removeViewer(id, { quiet = false } = {}) {
  const v = viewers.get(id);
  if (!v) return;
  viewers.delete(id);
  try { v.call?.close(); } catch { /* noop */ }
  try { v.conn.close(); } catch { /* noop */ }
  if (!quiet && live) toast(`👋 ${v.name} が退出しました`);
  renderViewers();
  broadcastState();
}

function kickViewer(id) {
  const v = viewers.get(id);
  if (!v) return;
  send(v, { type: 'kicked' });
  setTimeout(() => removeViewer(id, { quiet: true }), 300);
  toast(`${v.name} を退出させました`);
}

function closeAllViewers(msg) {
  broadcast(msg);
  const ids = [...viewers.keys()];
  return new Promise((resolve) => {
    // メッセージが届くよう少し待ってから切断する
    setTimeout(() => {
      for (const id of ids) removeViewer(id, { quiet: true });
      resolve();
    }, 300);
  });
}

// ---------- カメラ・マイク ----------
function videoConstraints(facingMode) {
  return {
    facingMode,
    width: { ideal: 1280 },
    height: { ideal: 720 },
    frameRate: { ideal: 15, max: 24 }, // 勉強の様子なので低フレームレートで帯域を節約
  };
}

async function openCamera() {
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: videoConstraints(facing),
      audio: { echoCancellation: true, noiseSuppression: true },
    });
  } catch (err) {
    if (err.name === 'NotAllowedError' || err.name === 'NotFoundError' || err.name === 'NotReadableError') {
      // マイクだけ拒否・未接続の可能性があるので映像のみで再挑戦
      return await navigator.mediaDevices.getUserMedia({ video: videoConstraints(facing), audio: false });
    }
    throw err;
  }
}

function setupTracks() {
  for (const t of localStream.getAudioTracks()) t.enabled = micOn;
  const video = localStream.getVideoTracks()[0];
  if (video) {
    video.addEventListener('ended', () => {
      if (live) setStatus('カメラが停止しました。ページを再読み込みしてください', 'error');
    });
  }
  const preview = $('preview');
  preview.srcObject = localStream;
  preview.classList.toggle('mirror', facing === 'user');
}

async function switchCamera() {
  const next = facing === 'user' ? 'environment' : 'user';
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(next) });
    const newTrack = s.getVideoTracks()[0];
    const oldTrack = localStream.getVideoTracks()[0];
    for (const v of viewers.values()) {
      const sender = v.call?.peerConnection?.getSenders().find((x) => x.track?.kind === 'video');
      await sender?.replaceTrack(newTrack);
    }
    if (oldTrack) {
      localStream.removeTrack(oldTrack);
      oldTrack.stop();
    }
    localStream.addTrack(newTrack);
    facing = next;
    setupTracks();
  } catch (err) {
    console.warn(err);
    toast('カメラを切り替えられませんでした');
  }
}

async function updateCameraButton() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    $('camera-btn').hidden = devices.filter((d) => d.kind === 'videoinput').length < 2;
  } catch {
    $('camera-btn').hidden = true;
  }
}

function toggleMic() {
  micOn = !micOn;
  for (const t of localStream.getAudioTracks()) t.enabled = micOn;
  renderMic();
  broadcastState();
  toast(micOn ? '🎙 音声を配信しています' : '🔇 音声を止めました');
}

// ---------- 画面スリープ防止 ----------
async function requestWakeLock() {
  if (!('wakeLock' in navigator) || !live) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
  } catch {
    // 省電力モードなどで取得できないことがある
  }
}

document.addEventListener('visibilitychange', () => {
  if (!live) return;
  away = document.visibilityState === 'hidden';
  broadcastState();
  if (!away) requestWakeLock();
});

// ---------- タイマー ----------
function startPhase(mode) {
  timer.mode = mode;
  timer.totalMs = (mode === 'break' ? BREAK_MIN : FOCUS_MIN) * 60_000;
  timer.remainingMs = timer.totalMs;
  timer.running = true;
  timer.endsAt = Date.now() + timer.remainingMs;
}

function timerStart() {
  if (timer.mode === 'idle') {
    startPhase('focus');
  } else {
    timer.running = true;
    timer.endsAt = Date.now() + timer.remainingMs;
  }
  renderTimer();
  broadcastState();
}

function timerPause() {
  timer.remainingMs = timerRemaining(timer);
  timer.running = false;
  timer.endsAt = null;
  renderTimer();
  broadcastState();
}

function timerReset() {
  Object.assign(timer, {
    mode: 'idle', running: false, endsAt: null,
    remainingMs: FOCUS_MIN * 60_000, totalMs: FOCUS_MIN * 60_000,
  });
  renderTimer();
  broadcastState();
}

function finishPhase({ skipped = false } = {}) {
  if (timer.mode === 'focus') {
    if (!skipped) timer.pomodoros += 1;
    startPhase('break');
    if (!skipped) toast(`🍅 集中タイム完了！ ${BREAK_MIN}分休憩しましょう`);
  } else {
    startPhase('focus');
    if (!skipped) toast(`📚 休憩おわり！ ${FOCUS_MIN}分集中しましょう`);
  }
  if (!skipped) chime();
  renderTimer();
  broadcastState();
}

setInterval(() => {
  if (!live) return;
  if (timer.running && timerRemaining(timer) <= 0) finishPhase();
  renderTimer();
}, 250);

// 時計のズレ補正のため定期的に状態を送り直す
setInterval(broadcastState, 15_000);

// ---------- 配信の開始・終了 ----------
async function startLive() {
  const btn = $('start-btn');
  btn.disabled = true;
  $('setup-error').hidden = true;
  if (typeof Peer === 'undefined') {
    showSetupError('通信ライブラリを読み込めませんでした。ネットワークを確認して再読み込みしてください。');
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    showSetupError('このブラウザではカメラを使えません。HTTPSのページで、最新のChrome / Safari / Edge から開いてください。');
    return;
  }
  try {
    localStream = await openCamera();
  } catch (err) {
    console.error(err);
    showSetupError(err.name === 'NotAllowedError'
      ? 'カメラの使用が許可されませんでした。ブラウザの設定でカメラを許可してから、もう一度お試しください。'
      : `カメラを起動できませんでした（${err.name}）。他のアプリがカメラを使っていないか確認してください。`);
    return;
  }

  live = true;
  micOn = false;
  away = false;
  sessionStartedAt = Date.now();
  timer.pomodoros = 0;
  timerReset();
  setupTracks();
  renderMic();
  renderShareUrl();
  renderViewers();
  show('live');
  updateCameraButton();
  requestWakeLock();
  startPeer();
  btn.disabled = false;
}

function showSetupError(text) {
  $('setup-error').textContent = text;
  $('setup-error').hidden = false;
  $('start-btn').disabled = false;
}

async function endLive() {
  if (!confirm('配信を終了しますか？')) return;
  await closeAllViewers({ type: 'ended' });
  live = false;
  peerGen++;
  peer?.destroy();
  peer = null;
  for (const t of localStream?.getTracks() ?? []) t.stop();
  localStream = null;
  $('preview').srcObject = null;
  try { await wakeLock?.release(); } catch { /* noop */ }
  wakeLock = null;
  $('summary-time').textContent = formatDuration(Date.now() - sessionStartedAt);
  $('summary-pomodoros').textContent = String(timer.pomodoros);
  setStatus('配信終了');
  document.title = '配信する | StudyCamera';
  show('ended');
}

async function renewUrl() {
  if (!confirm('新しいURLを発行しますか？\n今のURLは使えなくなり、見ている人の接続も切れます。新しいURLを送り直してください。')) return;
  await closeAllViewers({ type: 'ended', reason: 'renewed' });
  peerGen++;
  peer?.destroy();
  roomId = generateRoomId();
  localStorage.setItem(ROOM_KEY, roomId);
  renderShareUrl();
  startPeer();
  toast('新しいURLを発行しました');
}

// ---------- 共有 ----------
async function copyUrl() {
  const url = $('share-url').value;
  try {
    await navigator.clipboard.writeText(url);
    toast('URLをコピーしました');
  } catch {
    $('share-url').select();
    document.execCommand('copy');
    toast('URLをコピーしました');
  }
}

async function shareUrl() {
  try {
    await navigator.share({
      title: 'StudyCamera',
      text: '勉強しているところを見守ってください！',
      url: $('share-url').value,
    });
  } catch {
    // キャンセル時など
  }
}

// ---------- イベント ----------
$('start-btn').addEventListener('click', startLive);
$('restart-btn').addEventListener('click', () => {
  show('setup');
  startLive();
});
$('end-btn').addEventListener('click', endLive);
$('mic-btn').addEventListener('click', toggleMic);
$('camera-btn').addEventListener('click', switchCamera);
$('copy-btn').addEventListener('click', copyUrl);
$('renew-btn').addEventListener('click', renewUrl);
$('share-url').addEventListener('focus', (e) => e.target.select());
$('timer-start').addEventListener('click', timerStart);
$('timer-pause').addEventListener('click', timerPause);
$('timer-reset').addEventListener('click', timerReset);
$('timer-skip').addEventListener('click', () => finishPhase({ skipped: true }));

const goalInput = $('goal-input');
goalInput.value = goal;
let goalTimer = null;
goalInput.addEventListener('input', () => {
  clearTimeout(goalTimer);
  goalTimer = setTimeout(() => {
    goal = sanitizeText(goalInput.value);
    localStorage.setItem(GOAL_KEY, goal);
    broadcastState();
  }, 500);
});

if (navigator.share) $('share-btn').hidden = false;
$('share-btn').addEventListener('click', shareUrl);

window.addEventListener('beforeunload', (e) => {
  if (!live) return;
  e.preventDefault();
  e.returnValue = '';
});
window.addEventListener('pagehide', () => {
  if (live) broadcast({ type: 'ended' });
});

renderTimer();
setStatus('準備中');
