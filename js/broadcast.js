import {
  REACTIONS, FOCUS_MIN, BREAK_MIN, MODE_LABEL,
  peerOptions, watchUrl,
  formatDuration, sanitizeName, sanitizeText, toast, floatReaction, chime,
  timerRemaining,
} from './common.js?v=3';
import {
  loadHostIdentity, hostPeerIdFor, keyFingerprint, displayCode,
  checkProof, signParts, verifyParts, randomNonce,
  waitForFingerprints, isBase64, isFingerprint, isPlainObject, createRateLimiter,
} from './security.js?v=3';

const $ = (id) => document.getElementById(id);
const GOAL_KEY = 'studycam.goal';
const REACTION_INTERVAL_MS = 700;

// 同時接続の上限（大量接続による負荷・嫌がらせ対策）
const MAX_CONNECTIONS = 20;
const MAX_PENDING = 5;
const MAX_APPROVED = 8;
const HANDSHAKE_TIMEOUT_MS = 20_000;

// ---------- 状態 ----------
let identity = null;       // { privateKey, spki, roomId, persisted }
let myPeerId = '';
let peer = null;
let peerGen = 0;           // 古い Peer のイベントを無視するための世代番号
let idTakenCount = 0;
let localStream = null;
let facing = 'user';
let micOn = false;
let away = false;
let live = false;
let wakeLock = null;
let sessionStartedAt = 0;
let goal = localStorage.getItem(GOAL_KEY) || '';

/**
 * 接続中の相手（視聴者）。キーは PeerJS の peer ID。
 * stage: hello（証明待ち）→ join（名乗り待ち）→ pending（承認待ち）→ approved（視聴中）
 */
const entries = new Map();

const timer = {
  mode: 'idle',            // idle | focus | break
  running: false,
  endsAt: null,
  remainingMs: FOCUS_MIN * 60_000,
  totalMs: FOCUS_MIN * 60_000,
  pomodoros: 0,
};

// ---------- 許可リスト ----------
// trusted: 「次回から自動で許可」した視聴者の鍵（このブラウザに保存、URLごと）
// session: この配信で許可/拒否した視聴者（再読み込みしても配信を終えるまで有効）
const trustedKey = () => `studycam.trusted.${identity.roomId}`;
const sessionKey = (kind) => `studycam.${kind}.${identity.roomId}`;

function readJson(storage, key, fallback) {
  try {
    const v = JSON.parse(storage.getItem(key));
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

function getTrusted() {
  const list = readJson(localStorage, trustedKey(), []);
  return Array.isArray(list) ? list.filter((x) => typeof x?.fp === 'string') : [];
}

function setTrusted(list) {
  localStorage.setItem(trustedKey(), JSON.stringify(list.slice(-50)));
  renderTrusted();
}

function isTrusted(fp) {
  return getTrusted().some((x) => x.fp === fp);
}

function addTrusted(fp, name) {
  setTrusted([...getTrusted().filter((x) => x.fp !== fp), { fp, name }]);
}

function removeTrusted(fp) {
  setTrusted(getTrusted().filter((x) => x.fp !== fp));
}

function sessionSet(kind) {
  const list = readJson(sessionStorage, sessionKey(kind), []);
  return new Set(Array.isArray(list) ? list : []);
}

function sessionAdd(kind, fp) {
  const set = sessionSet(kind);
  set.add(fp);
  sessionStorage.setItem(sessionKey(kind), JSON.stringify([...set]));
}

function sessionDelete(kind, fp) {
  const set = sessionSet(kind);
  set.delete(fp);
  sessionStorage.setItem(sessionKey(kind), JSON.stringify([...set]));
}

function clearSession() {
  if (!identity) return;
  sessionStorage.removeItem(sessionKey('approved'));
  sessionStorage.removeItem(sessionKey('blocked'));
  sessionStorage.removeItem(sessionKey('suspicious'));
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

const approved = () => [...entries.values()].filter((e) => e.stage === 'approved');
const pending = () => [...entries.values()].filter((e) => e.stage === 'pending');

function renderShareUrl() {
  $('share-url').value = watchUrl(identity.roomId);
}

function renderViewers() {
  const list = $('viewer-list');
  list.replaceChildren();
  const viewers = approved();
  for (const e of viewers) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = `👤 ${e.name}`;
    const code = document.createElement('span');
    code.className = 'code';
    code.textContent = e.code;
    const kick = document.createElement('button');
    kick.className = 'btn ghost tiny';
    kick.textContent = '退出させる';
    kick.title = 'この人の視聴を終了し、この配信中は入れなくします（自動許可も解除されます）';
    kick.addEventListener('click', () => kick_(e));
    li.append(name, code, kick);
    list.append(li);
  }
  $('no-viewers').hidden = viewers.length > 0;
  $('viewer-count').textContent = String(viewers.length);
  $('watching-badge').classList.toggle('active', viewers.length > 0);
  const waiting = pending().length;
  document.title = waiting > 0
    ? `🔔 リクエスト${waiting}件 | StudyCamera`
    : viewers.length > 0 ? `🔴 ${viewers.length}人が見ています | StudyCamera` : '🔴 配信中 | StudyCamera';
}

function renderRequests() {
  const list = $('request-list');
  list.replaceChildren();
  const reqs = pending();
  for (const e of reqs) {
    const li = document.createElement('li');
    const info = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = e.name;
    const code = document.createElement('span');
    code.className = 'code';
    code.textContent = `確認コード ${e.code}`;
    info.append(name, ' ', code);

    const remember = document.createElement('label');
    remember.className = 'remember small';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    remember.append(cb, ' 次回から自動で許可');

    const actions = document.createElement('div');
    actions.className = 'btn-row';
    const ok = document.createElement('button');
    ok.className = 'btn primary';
    ok.textContent = '許可';
    ok.addEventListener('click', () => approve(e, { remember: cb.checked }));
    const ng = document.createElement('button');
    ng.className = 'btn danger';
    ng.textContent = '拒否';
    ng.addEventListener('click', () => deny(e));
    actions.append(ok, ng);

    li.append(info, remember, actions);
    list.append(li);
  }
  $('requests').hidden = reqs.length === 0;
  renderViewers();
}

function renderTrusted() {
  if (!identity) return;
  const list = getTrusted();
  $('trusted-box').hidden = list.length === 0;
  $('trusted-names').textContent = list.map((x) => x.name).join('、');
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

function send(e, msg) {
  try {
    if (e.conn.open) e.conn.send(msg);
  } catch (err) {
    console.warn('send failed', err);
  }
}

/** 許可済みの視聴者にだけ送る */
function broadcast(msg) {
  for (const e of approved()) send(e, msg);
}

function broadcastState() {
  if (!live) return;
  broadcast({
    type: 'state',
    viewers: approved().map((e) => e.name),
    timer: timerSnapshot(),
    micOn,
    goal,
    away,
  });
}

// ---------- PeerJS ----------
async function startPeer() {
  const gen = ++peerGen;
  const isCurrent = () => gen === peerGen && live;
  setStatus('サーバーに接続中…', 'warn');
  myPeerId = await hostPeerIdFor(identity.roomId);
  if (!isCurrent()) return;

  const p = new Peer(myPeerId, peerOptions());
  peer = p;

  p.on('open', () => {
    if (!isCurrent()) return;
    idTakenCount = 0;
    setStatus('● 配信中', 'ok');
  });

  p.on('connection', (conn) => {
    if (!isCurrent()) return conn.close();
    handleConnection(conn);
  });

  // 配信者は映像を受け取らない
  p.on('call', (call) => call.close());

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
        idTakenCount += 1;
        setStatus(idTakenCount < 6
          ? '前の接続が残っています。再試行中…（別のタブで配信していたら閉じてください）'
          : 'このURLが別の場所で使われています。別のタブで配信していなければ「新しいURLを発行」してください', 'warn');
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
  // JSON 以外の形式（バイナリ）は受け付けない。上限を超える接続も断る。
  if (conn.serialization !== 'json' || entries.size >= MAX_CONNECTIONS) {
    conn.close();
    return;
  }
  const old = entries.get(conn.peer);
  if (old) dropEntry(old, { quiet: true });

  const e = {
    id: conn.peer,
    conn,
    stage: 'hello',
    busy: false,
    name: '',
    fp: '',
    code: '',
    nonceV: '',
    nonceH: '',
    fps: null,
    call: null,
    senders: {},
    hostMediaRemote: null,
    viewerMediaFp: null,
    mediaVerified: false,
    lastReaction: 0,
    allow: createRateLimiter(30, 5000),
  };
  entries.set(conn.peer, e);

  // 一定時間内に本人確認が終わらない接続は切る
  e.handshakeTimer = setTimeout(() => {
    if (e.stage === 'hello' || e.stage === 'join') dropEntry(e, { quiet: true });
  }, HANDSHAKE_TIMEOUT_MS);

  conn.on('data', (msg) => {
    onMessage(e, msg).catch((err) => {
      console.warn('message handling failed', err);
      dropEntry(e, { quiet: true });
    });
  });
  conn.on('close', () => dropEntry(e));
  conn.on('error', (err) => {
    console.warn('conn error', err);
    dropEntry(e);
  });
}

async function onMessage(e, msg) {
  if (entries.get(e.id) !== e) return;
  if (!e.allow()) {
    console.warn('rate limit exceeded', e.id);
    dropEntry(e, { quiet: true });
    return;
  }
  if (!isPlainObject(msg) || typeof msg.type !== 'string') {
    dropEntry(e, { quiet: true });
    return;
  }
  if (e.busy) return; // 検証中に届いたメッセージは捨てる

  switch (e.stage) {
    case 'hello':
      if (msg.type !== 'hello') return dropEntry(e, { quiet: true });
      e.busy = true;
      try { await onHello(e, msg); } finally { e.busy = false; }
      return;
    case 'join':
      if (msg.type !== 'join') return dropEntry(e, { quiet: true });
      e.busy = true;
      try { await onJoin(e, msg); } finally { e.busy = false; }
      return;
    case 'pending':
      return; // 許可されるまでは何も受け付けない
    case 'approved':
      if (msg.type === 'reaction') onReaction(e, msg);
      else if (msg.type === 'media-fp') onViewerMediaFp(e, msg);
      return;
    default:
  }
}

/** 1. 視聴者が「ルームIDを知っている」ことを確認し、配信者の署名を返す */
async function onHello(e, msg) {
  if (!isBase64(msg.nonce, 64) || !isBase64(msg.proof, 100)) return dropEntry(e, { quiet: true });
  e.fps = await waitForFingerprints(e.conn.peerConnection, 5000);
  // 視聴者から見た「自分側/相手側」は、配信者から見ると逆になる
  const ok = await checkProof(identity.roomId,
    ['hello', msg.nonce, e.fps.remote, e.fps.local, e.id, myPeerId], msg.proof);
  if (!ok) {
    console.warn('invalid proof from', e.id);
    return dropEntry(e, { quiet: true });
  }
  e.nonceV = msg.nonce;
  e.nonceH = randomNonce();
  const sig = await signParts(identity.privateKey,
    ['auth', e.nonceV, e.nonceH, e.fps.local, e.fps.remote, myPeerId, e.id]);
  e.stage = 'join';
  send(e, { type: 'auth', spki: identity.spki, nonce: e.nonceH, sig });
}

/** 2. 視聴者の名前と鍵を受け取り、許可・承認待ちを決める */
async function onJoin(e, msg) {
  if (typeof msg.name !== 'string' || msg.name.length > 100 || !isBase64(msg.key, 200)) {
    return dropEntry(e, { quiet: true });
  }
  const ok = await verifyParts(msg.key,
    ['join', e.nonceH, e.nonceV, e.fps.remote, e.fps.local, msg.name], msg.sig);
  if (!ok) {
    console.warn('invalid join signature from', e.id);
    return dropEntry(e, { quiet: true });
  }
  clearTimeout(e.handshakeTimer);
  e.name = sanitizeName(msg.name);
  e.fp = await keyFingerprint(msg.key);
  e.code = displayCode(e.fp);

  // 同じ人の古い接続が残っていたら片付ける
  for (const other of entries.values()) {
    if (other !== e && other.fp === e.fp) dropEntry(other, { quiet: true });
  }

  if (sessionSet('suspicious').has(e.fp)) {
    send(e, { type: 'security' });
    setTimeout(() => dropEntry(e, { quiet: true }), 300);
    return;
  }
  if (sessionSet('blocked').has(e.fp)) {
    send(e, { type: 'denied' });
    setTimeout(() => dropEntry(e, { quiet: true }), 300);
    return;
  }
  if (isTrusted(e.fp) || sessionSet('approved').has(e.fp)) {
    approve(e, { silent: true });
    return;
  }
  if (pending().length >= MAX_PENDING) {
    send(e, { type: 'busy' });
    setTimeout(() => dropEntry(e, { quiet: true }), 300);
    return;
  }
  e.stage = 'pending';
  send(e, { type: 'pending' });
  renderRequests();
  toast(`🔔 ${e.name} が見守りをリクエストしています`);
  chime();
}

function approve(e, { remember = false, silent = false } = {}) {
  if (entries.get(e.id) !== e || !live) return;
  if (approved().length >= MAX_APPROVED) {
    send(e, { type: 'full' });
    toast(`見守りは${MAX_APPROVED}人までです`);
    setTimeout(() => dropEntry(e, { quiet: true }), 300);
    renderRequests();
    return;
  }
  e.stage = 'approved';
  sessionAdd('approved', e.fp);
  if (remember) addTrusted(e.fp, e.name);
  send(e, { type: 'approved' });
  startCall(e);
  toast(silent ? `👀 ${e.name} が見に来ました` : `✅ ${e.name} を許可しました`);
  renderRequests();
  broadcastState();
}

function deny(e) {
  sessionAdd('blocked', e.fp);
  send(e, { type: 'denied' });
  setTimeout(() => dropEntry(e, { quiet: true }), 300);
  e.stage = 'closing';
  renderRequests();
}

function kick_(e) {
  sessionAdd('blocked', e.fp);
  sessionDelete('approved', e.fp);
  removeTrusted(e.fp);
  send(e, { type: 'kicked' });
  e.stage = 'closing';
  setTimeout(() => dropEntry(e, { quiet: true }), 300);
  toast(`${e.name} を退出させました（この配信中は入れません）`);
  renderRequests();
  broadcastState();
}

/** 3. 映像を送る。フィンガープリントを照合できるまでは映像・音声トラックを空にしておく */
function startCall(e) {
  const call = peer.call(e.id, localStream);
  if (!call) return;
  e.call = call;
  const pc = call.peerConnection;
  for (const sender of pc.getSenders()) {
    if (sender.track) {
      e.senders[sender.track.kind] = sender;
      sender.replaceTrack(null);
    }
  }
  call.on('error', (err) => console.warn('call error', err));
  call.on('close', () => {
    if (e.call === call) {
      e.call = null;
      e.mediaVerified = false;
    }
  });
  waitForFingerprints(pc, 30_000).then((fps) => {
    if (e.call !== call) return;
    e.hostMediaRemote = fps.remote;
    send(e, { type: 'media-fp', fp: fps.local });
    tryEnableMedia(e);
  }).catch(() => {
    if (e.call === call) dropEntry(e, { quiet: true });
  });
}

function onViewerMediaFp(e, msg) {
  if (!isFingerprint(msg.fp) || e.viewerMediaFp) return;
  e.viewerMediaFp = msg.fp;
  tryEnableMedia(e);
}

function tryEnableMedia(e) {
  if (!e.viewerMediaFp || !e.hostMediaRemote || e.mediaVerified) return;
  if (e.viewerMediaFp !== e.hostMediaRemote) {
    console.warn('media fingerprint mismatch', e.id);
    // この配信中は同じ相手に映像を送らない（再接続のたびに繰り返さないように）
    sessionAdd('suspicious', e.fp);
    sessionDelete('approved', e.fp);
    toast(`⚠️ 通信が横取りされている可能性があるため、${e.name} への配信を止めました`, 8000);
    send(e, { type: 'security' });
    e.stage = 'closing';
    setTimeout(() => dropEntry(e, { quiet: true }), 300);
    renderRequests();
    broadcastState();
    return;
  }
  e.mediaVerified = true;
  for (const [kind, sender] of Object.entries(e.senders)) {
    sender.replaceTrack(currentTrack(kind)).catch((err) => console.warn(err));
  }
}

function currentTrack(kind) {
  return localStream?.getTracks().find((t) => t.kind === kind) ?? null;
}

function onReaction(e, msg) {
  if (!REACTIONS.includes(msg.emoji)) return;
  const now = Date.now();
  if (now - e.lastReaction < REACTION_INTERVAL_MS) return;
  e.lastReaction = now;
  floatReaction($('reactions-layer'), msg.emoji, e.name);
  broadcast({ type: 'reaction', emoji: msg.emoji, name: e.name });
}

function dropEntry(e, { quiet = false } = {}) {
  if (entries.get(e.id) !== e) return;
  entries.delete(e.id);
  clearTimeout(e.handshakeTimer);
  const wasApproved = e.stage === 'approved';
  e.stage = 'closed';
  try { e.call?.close(); } catch { /* noop */ }
  try { e.conn.close(); } catch { /* noop */ }
  if (!quiet && live && wasApproved) toast(`👋 ${e.name} が退出しました`);
  renderRequests();
  if (wasApproved) broadcastState();
}

function closeAll(msg) {
  for (const e of entries.values()) {
    if (e.stage === 'approved' || e.stage === 'pending') send(e, msg);
  }
  const all = [...entries.values()];
  return new Promise((resolve) => {
    // メッセージが届くよう少し待ってから切断する
    setTimeout(() => {
      for (const e of all) dropEntry(e, { quiet: true });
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
    for (const e of approved()) {
      if (e.mediaVerified) await e.senders.video?.replaceTrack(newTrack);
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
const START_LABEL = 'カメラを起動して配信開始';
const CAMERA_HINT_MS = 8000;

async function startLive() {
  const btn = $('start-btn');
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '準備中…';
  $('setup-error').hidden = true;
  $('setup-hint').hidden = true;
  try {
    await startLiveInner();
  } catch (err) {
    // 想定外のエラーでも「何も起きない」状態にしない
    console.error(err);
    stopCameraIfNotLive();
    showSetupError(`配信を開始できませんでした（${err?.message || err}）。ページを再読み込みしてお試しください。`);
  } finally {
    btn.textContent = START_LABEL;
    btn.disabled = false;
    $('setup-hint').hidden = true;
  }
}

async function startLiveInner() {
  if (typeof Peer === 'undefined') {
    showSetupError('通信ライブラリを読み込めませんでした。ページを再読み込みしてください。');
    return;
  }
  if (!window.isSecureContext || !crypto?.subtle || !navigator.mediaDevices?.getUserMedia) {
    showSetupError('このブラウザではカメラや暗号化機能を使えません。HTTPSのページで、最新のChrome / Safari / Edge から開いてください。');
    return;
  }
  try {
    identity ??= await loadHostIdentity();
  } catch (err) {
    console.error(err);
    showSetupError('暗号鍵を準備できませんでした。ブラウザを最新にしてお試しください。');
    return;
  }

  $('start-btn').textContent = 'カメラを起動中…';
  // カメラの起動が終わらないとき（許可の確認待ち・他のアプリが使用中など）は案内を出す
  const hintTimer = setTimeout(() => { $('setup-hint').hidden = false; }, CAMERA_HINT_MS);
  try {
    localStream = await openCamera();
  } catch (err) {
    console.error(err);
    showSetupError(err.name === 'NotAllowedError'
      ? 'カメラの使用が許可されませんでした。ブラウザの設定でカメラを許可してから、もう一度お試しください。'
      : `カメラを起動できませんでした（${err.name}）。他のアプリやタブがカメラを使っていないか確認し、ブラウザを開き直すかカメラをつなぎ直してください。`);
    return;
  } finally {
    clearTimeout(hintTimer);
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
  renderRequests();
  renderTrusted();
  show('live');
  updateCameraButton();
  requestWakeLock();
  if (!identity.persisted) toast('このブラウザではURLを保存できないため、次回は新しいURLになります', 6000);
  startPeer();
}

function stopCameraIfNotLive() {
  if (live) return;
  for (const t of localStream?.getTracks() ?? []) t.stop();
  localStream = null;
}

function showSetupError(text) {
  $('setup-error').textContent = text;
  $('setup-error').hidden = false;
}

async function endLive() {
  if (!confirm('配信を終了しますか？')) return;
  await closeAll({ type: 'ended' });
  live = false;
  peerGen++;
  peer?.destroy();
  peer = null;
  for (const t of localStream?.getTracks() ?? []) t.stop();
  localStream = null;
  $('preview').srcObject = null;
  try { await wakeLock?.release(); } catch { /* noop */ }
  wakeLock = null;
  clearSession();
  $('summary-time').textContent = formatDuration(Date.now() - sessionStartedAt);
  $('summary-pomodoros').textContent = String(timer.pomodoros);
  setStatus('配信終了');
  document.title = '配信する | StudyCamera';
  show('ended');
}

async function renewUrl() {
  if (!confirm('新しいURLを発行しますか？\n今のURLは使えなくなり、見ている人の接続も切れます。新しいURLを送り直してください。')) return;
  await closeAll({ type: 'ended', reason: 'renewed' });
  peerGen++;
  peer?.destroy();
  localStorage.removeItem(trustedKey());
  clearSession();
  identity = await loadHostIdentity({ fresh: true });
  renderShareUrl();
  renderTrusted();
  idTakenCount = 0;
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
$('share-url').addEventListener('focus', (ev) => ev.target.select());
$('timer-start').addEventListener('click', timerStart);
$('timer-pause').addEventListener('click', timerPause);
$('timer-reset').addEventListener('click', timerReset);
$('timer-skip').addEventListener('click', () => finishPhase({ skipped: true }));
$('trusted-clear').addEventListener('click', () => {
  if (!confirm('自動許可をすべて解除しますか？（次回から全員、許可が必要になります）')) return;
  setTrusted([]);
});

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

window.addEventListener('beforeunload', (ev) => {
  if (!live) return;
  ev.preventDefault();
  ev.returnValue = '';
});
window.addEventListener('pagehide', () => {
  if (live) broadcast({ type: 'ended' });
});

// 旧バージョンで保存していたルームIDは使わない
localStorage.removeItem('studycam.roomId');
renderTimer();
setStatus('準備中');
window.__studycamReady = true;
