import {
  REACTIONS, MODE_LABEL,
  isValidRoomId, hostPeerId, peerOptions,
  formatDuration, sanitizeName, toast, floatReaction,
  localizeTimer, timerRemaining,
} from './common.js';

const $ = (id) => document.getElementById(id);
const NAME_KEY = 'studycam.viewerName';
const REACTION_COOLDOWN_MS = 800;

const roomId = location.hash.slice(1);
const hostId = hostPeerId(roomId);

let name = '';
let peer = null;
let conn = null;
let call = null;
let retryTimer = null;
let stopped = false;        // 退出させられた / URLが無効化された
let connected = false;
let state = null;           // 配信者から届いた最新の状態
let lastReaction = 0;

// ---------- 画面表示 ----------
function setStatus(text, kind = '') {
  const el = $('status');
  el.textContent = text;
  el.className = `status ${kind}`;
}

function show(section) {
  for (const id of ['join', 'watching', 'message']) $(id).hidden = id !== section;
}

function showMessage(title, text) {
  $('message-title').textContent = title;
  $('message-text').textContent = text;
  show('message');
}

function setWaiting(text) {
  connected = false;
  $('waiting').hidden = false;
  $('waiting-text').textContent = text;
  $('live-badge').hidden = true;
  $('tap-to-play').hidden = true;
  setStatus('待機中', 'warn');
}

function setLive() {
  $('waiting').hidden = true;
  $('live-badge').hidden = false;
  setStatus('● 視聴中', 'ok');
}

function renderState() {
  if (!state) return;
  const names = state.viewers ?? [];
  $('viewer-count').textContent = String(names.length);
  $('watching-badge').hidden = names.length === 0;
  $('viewer-names').textContent = names.length ? names.join('、') : '-';
  $('goal').textContent = state.goal || '（未設定）';
  $('goal').classList.toggle('muted', !state.goal);
  $('away-badge').hidden = !state.away;

  const micOn = Boolean(state.micOn);
  $('audio-btn').hidden = !micOn;
  $('mic-off').hidden = micOn;
  if (!micOn) $('video').muted = true;
  renderAudioButton();
  renderTimer();
}

function renderAudioButton() {
  $('audio-btn').textContent = $('video').muted ? '🔊 音声を聞く' : '🔇 音声を消す';
}

function renderTimer() {
  const t = state?.timer;
  if (!t || !connected) return;
  $('session-time').textContent = formatDuration(Date.now() - t.sessionStartedAt);
  $('pomodoro-count').textContent = String(t.pomodoros ?? 0);
  const st = $('stage-timer');
  st.hidden = t.mode === 'idle';
  const label = MODE_LABEL[t.mode] ?? '';
  st.textContent = `${label} ${formatDuration(timerRemaining(t))}${t.running ? '' : '（一時停止）'}`;
  st.className = `stage-timer ${t.mode}`;
}

setInterval(renderTimer, 250);

// ---------- 接続 ----------
function ensurePeer() {
  if (peer && !peer.destroyed) {
    if (peer.disconnected) peer.reconnect(); // 再接続後 'open' で connectToHost が呼ばれる
    else if (peer.open) connectToHost();
    return;
  }
  setStatus('接続中…', 'warn');
  const p = new Peer(peerOptions());
  peer = p;

  p.on('open', () => {
    if (p === peer) connectToHost();
  });

  p.on('call', (incoming) => {
    if (incoming.peer !== hostId) {
      incoming.close();
      return;
    }
    if (call && call !== incoming) call.close();
    call = incoming;
    incoming.answer(); // 視聴者からは映像・音声を送らない
    incoming.on('stream', (stream) => {
      const video = $('video');
      video.srcObject = stream;
      playVideo();
    });
    incoming.on('close', () => {
      if (call === incoming) call = null;
    });
  });

  p.on('disconnected', () => {
    if (p !== peer || stopped) return;
    // シグナリングだけ切れた場合、映像は続いていることが多い
    if (!connected) scheduleRetry(3000);
  });

  p.on('error', (err) => {
    if (p !== peer || stopped) return;
    console.warn('peer error', err.type, err);
    switch (err.type) {
      case 'peer-unavailable':
        setWaiting('配信はまだ始まっていません。\n始まると自動でつながります。');
        scheduleRetry(5000);
        return;
      case 'network':
      case 'server-error':
      case 'socket-error':
      case 'socket-closed':
        setWaiting('サーバーに接続できません。再試行中…');
        p.destroy();
        scheduleRetry(5000);
        return;
      case 'browser-incompatible':
        showMessage('このブラウザは対応していません', '最新の Chrome / Safari / Edge / Firefox で開いてください。');
        stopped = true;
        return;
      default:
        scheduleRetry(5000);
    }
  });
}

function connectToHost() {
  if (stopped || !peer?.open) return;
  if (conn) {
    const old = conn;
    conn = null;
    old.close();
  }
  const c = peer.connect(hostId, { reliable: true });
  conn = c;
  const openTimeout = setTimeout(() => {
    if (conn === c && !c.open) {
      conn = null;
      c.close();
      setWaiting('配信者につながりません。再試行中…');
      scheduleRetry(3000);
    }
  }, 15_000);

  c.on('open', () => {
    clearTimeout(openTimeout);
    if (conn !== c) return;
    connected = true;
    c.send({ type: 'hello', name });
    setLive();
  });
  c.on('data', (msg) => {
    if (conn === c) handleMessage(msg);
  });
  c.on('close', () => {
    clearTimeout(openTimeout);
    if (conn !== c) return;
    conn = null;
    if (stopped) return;
    setWaiting('接続が切れました。再接続中…');
    scheduleRetry(3000);
  });
  c.on('error', (err) => console.warn('conn error', err));
}

function scheduleRetry(ms) {
  if (stopped || retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    ensurePeer();
  }, ms);
}

function stopWatching() {
  stopped = true;
  clearTimeout(retryTimer);
  call?.close();
  conn?.close();
  peer?.destroy();
  $('video').srcObject = null;
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'state':
      state = { ...msg, timer: localizeTimer(msg.timer) };
      renderState();
      break;
    case 'reaction':
      if (REACTIONS.includes(msg.emoji)) {
        floatReaction($('reactions-layer'), msg.emoji, sanitizeName(msg.name));
      }
      break;
    case 'ended':
      if (msg.reason === 'renewed') {
        stopWatching();
        showMessage('このURLは使えなくなりました', '配信している人が新しいURLを発行しました。新しいURLを送ってもらってください。');
        setStatus('終了');
        return;
      }
      call?.close();
      $('video').srcObject = null;
      $('stage-timer').hidden = true;
      $('away-badge').hidden = true;
      setWaiting('配信は終了しました。\n次の配信が始まると自動でつながります。');
      // 配信者がリロードした場合もここに来るので、少し待って再接続
      if (conn) {
        const old = conn;
        conn = null;
        old.close();
      }
      scheduleRetry(5000);
      break;
    case 'kicked':
      stopWatching();
      showMessage('視聴を終了しました', '配信している人によって視聴が終了されました。');
      setStatus('終了');
      break;
    default:
      break;
  }
}

// ---------- 映像 ----------
async function playVideo() {
  const video = $('video');
  try {
    await video.play();
    $('tap-to-play').hidden = true;
  } catch {
    $('tap-to-play').hidden = false;
  }
}

$('tap-to-play').addEventListener('click', playVideo);

$('audio-btn').addEventListener('click', () => {
  const video = $('video');
  video.muted = !video.muted;
  playVideo();
  renderAudioButton();
});

// ---------- 応援スタンプ ----------
function buildReactionBar() {
  const bar = $('reaction-bar');
  for (const emoji of REACTIONS) {
    const btn = document.createElement('button');
    btn.className = 'reaction-btn';
    btn.textContent = emoji;
    btn.setAttribute('aria-label', `${emoji} を送る`);
    btn.addEventListener('click', () => sendReaction(emoji, btn));
    bar.append(btn);
  }
}

function sendReaction(emoji, btn) {
  if (!conn?.open) {
    toast('まだ配信につながっていません');
    return;
  }
  const now = Date.now();
  if (now - lastReaction < REACTION_COOLDOWN_MS) return;
  lastReaction = now;
  conn.send({ type: 'reaction', emoji });
  btn.classList.add('sent');
  setTimeout(() => btn.classList.remove('sent'), 300);
}

// ---------- 開始 ----------
function start(nameValue) {
  name = sanitizeName(nameValue);
  localStorage.setItem(NAME_KEY, name);
  show('watching');
  setWaiting('接続中…');
  ensurePeer();
}

function init() {
  if (!isValidRoomId(roomId)) {
    showMessage('URLが正しくありません', '送られてきたURLをもう一度、最後までコピーして開いてください。');
    setStatus('エラー', 'error');
    return;
  }
  if (typeof Peer === 'undefined') {
    showMessage('読み込みに失敗しました', 'ネットワークを確認して、ページを再読み込みしてください。');
    setStatus('エラー', 'error');
    return;
  }
  buildReactionBar();
  $('name-input').value = localStorage.getItem(NAME_KEY) || '';
  $('join-form').addEventListener('submit', (e) => {
    e.preventDefault();
    start($('name-input').value);
  });
  show('join');
  setStatus('準備中');
}

window.addEventListener('hashchange', () => location.reload());
window.addEventListener('pagehide', () => {
  conn?.close();
  peer?.destroy();
});

init();
