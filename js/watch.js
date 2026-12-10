import {
  REACTIONS, MODE_LABEL,
  isValidRoomId, peerOptions,
  formatDuration, sanitizeName, sanitizeText, toast, floatReaction,
  localizeTimer, timerRemaining,
} from './common.js?v=3';
import {
  loadViewerIdentity, hostPeerIdFor, roomIdFromSpki, displayCode,
  makeProof, signParts, verifyParts, randomNonce,
  waitForFingerprints, isBase64, isFingerprint, isPlainObject, createRateLimiter,
} from './security.js?v=3';

const $ = (id) => document.getElementById(id);
const NAME_KEY = 'studycam.viewerName';
const REACTION_COOLDOWN_MS = 800;
const AUTH_TIMEOUT_MS = 15_000;
const MAX_HOUR_MS = 48 * 3600_000;

const roomId = location.hash.slice(1);
let hostId = '';
let identity = null;        // 視聴者の鍵 { privateKey, spki, fingerprint }

let name = '';
let peer = null;
let conn = null;            // 配信者とのデータ通信
let link = null;            // conn ごとの認証状態
let call = null;            // 映像
let media = null;           // call ごとの照合状態
let heldCall = null;        // 「許可」の通知より先に届いた映像の着信
let retryTimer = null;
let stopped = false;        // 退出させられた / 安全のため中止した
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

function showMessage(title, text, { retry = false } = {}) {
  $('message-title').textContent = title;
  $('message-text').textContent = text;
  $('retry-btn').hidden = !retry;
  show('message');
}

function setWaiting(text, { showCode = false } = {}) {
  $('waiting').hidden = false;
  $('waiting-text').textContent = text;
  $('my-code-box').hidden = !showCode;
  $('live-badge').hidden = true;
  $('tap-to-play').hidden = true;
  $('stage-timer').hidden = true;
  $('away-badge').hidden = true;
  setStatus(showCode ? '許可待ち' : '待機中', 'warn');
}

function setLive() {
  $('waiting').hidden = true;
  $('live-badge').hidden = false;
  setStatus('● 視聴中', 'ok');
}

function renderState() {
  if (!state) return;
  const names = state.viewers;
  $('viewer-count').textContent = String(names.length);
  $('watching-badge').hidden = names.length === 0;
  $('viewer-names').textContent = names.length ? names.join('、') : '-';
  $('goal').textContent = state.goal || '（未設定）';
  $('goal').classList.toggle('muted', !state.goal);
  $('away-badge').hidden = !state.away || !$('waiting').hidden;

  $('audio-btn').hidden = !state.micOn;
  $('mic-off').hidden = state.micOn;
  if (!state.micOn) $('video').muted = true;
  renderAudioButton();
  renderTimer();
}

function renderAudioButton() {
  $('audio-btn').textContent = $('video').muted ? '🔊 音声を聞く' : '🔇 音声を消す';
}

function renderTimer() {
  const t = state?.timer;
  if (!t || link?.stage !== 'approved') return;
  $('session-time').textContent = formatDuration(Date.now() - t.sessionStartedAt);
  $('pomodoro-count').textContent = String(t.pomodoros);
  const st = $('stage-timer');
  st.hidden = t.mode === 'idle' || !$('waiting').hidden;
  st.textContent = `${MODE_LABEL[t.mode]} ${formatDuration(timerRemaining(t))}${t.running ? '' : '（一時停止）'}`;
  st.className = `stage-timer ${t.mode}`;
}

setInterval(renderTimer, 250);

// ---------- 受信データの検証 ----------
const isMs = (x) => Number.isFinite(x) && x >= 0 && x <= MAX_HOUR_MS;

function parseState(msg) {
  const t = msg.timer;
  if (!Array.isArray(msg.viewers) || msg.viewers.length > 50 || !isPlainObject(t)) return null;
  if (!['idle', 'focus', 'break'].includes(t.mode) || typeof t.running !== 'boolean') return null;
  if (!isMs(t.remainingMs) || !isMs(t.totalMs) || !isMs(t.sessionMs)) return null;
  if (!Number.isInteger(t.pomodoros) || t.pomodoros < 0 || t.pomodoros > 1000) return null;
  return {
    viewers: msg.viewers.map(sanitizeName),
    goal: sanitizeText(msg.goal),
    micOn: msg.micOn === true,
    away: msg.away === true,
    timer: localizeTimer({
      mode: t.mode, running: t.running, remainingMs: t.remainingMs,
      totalMs: t.totalMs, sessionMs: t.sessionMs, pomodoros: t.pomodoros,
    }),
  };
}

// ---------- 接続 ----------
function ensurePeer() {
  if (stopped) return;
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

  // 視聴者は誰からのデータ接続も受け付けない
  p.on('connection', (c) => c.close());

  p.on('call', (incoming) => {
    // 本人確認済み・許可済みの配信者からの映像だけ受け取る
    if (incoming.peer !== hostId || !conn?.open) {
      incoming.close();
      return;
    }
    if (link?.stage === 'approved') {
      acceptCall(incoming);
    } else if (link?.stage === 'joining' || link?.stage === 'pending') {
      // 通信経路の違いで「許可」の通知より先に着信することがあるので少しだけ保留する
      heldCall?.close();
      heldCall = incoming;
      setTimeout(() => {
        if (heldCall === incoming) {
          heldCall = null;
          incoming.close();
        }
      }, 5000);
    } else {
      incoming.close();
    }
  });

  p.on('disconnected', () => {
    if (p !== peer || stopped) return;
    // シグナリングだけ切れた場合、映像は続いていることが多い
    if (!conn?.open) scheduleRetry(3000);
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
        stopWatching();
        showMessage('このブラウザは対応していません', '最新の Chrome / Safari / Edge / Firefox で開いてください。');
        return;
      default:
        scheduleRetry(5000);
    }
  });
}

function closeConn() {
  if (conn) {
    const old = conn;
    conn = null;
    link = null;
    old.close();
  }
  closeCall();
}

function closeCall() {
  heldCall?.close();
  heldCall = null;
  if (call) {
    const old = call;
    call = null;
    media = null;
    old.close();
  }
  $('video').srcObject = null;
}

function connectToHost() {
  if (stopped || !peer?.open) return;
  closeConn();
  const c = peer.connect(hostId, { reliable: true, serialization: 'json' });
  const l = { stage: 'connecting', nonceV: '', fps: null, allow: createRateLimiter(60, 5000) };
  conn = c;
  link = l;

  const authTimer = setTimeout(() => {
    if (conn === c && (l.stage === 'connecting' || l.stage === 'auth')) {
      closeConn();
      setWaiting('配信者につながりません。再試行中…');
      scheduleRetry(3000);
    }
  }, AUTH_TIMEOUT_MS);

  c.on('open', async () => {
    if (conn !== c) return;
    try {
      l.fps = await waitForFingerprints(c.peerConnection, 5000);
      l.nonceV = randomNonce();
      // URL（ルームID）を知っていることを、この接続専用の値と組み合わせて証明する
      const proof = await makeProof(roomId, ['hello', l.nonceV, l.fps.local, l.fps.remote, peer.id, hostId]);
      if (conn !== c) return;
      l.stage = 'auth';
      c.send({ type: 'hello', nonce: l.nonceV, proof });
    } catch (err) {
      console.warn(err);
      closeConn();
      scheduleRetry(3000);
    }
  });
  c.on('data', (msg) => {
    if (conn !== c) return;
    if (!l.allow()) {
      console.warn('rate limit exceeded');
      return;
    }
    handleMessage(c, l, msg).catch((err) => console.warn('message handling failed', err));
  });
  c.on('close', () => {
    clearTimeout(authTimer);
    if (conn !== c) return;
    conn = null;
    link = null;
    closeCall();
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
  retryTimer = null;
  closeConn();
  peer?.destroy();
  peer = null;
}

function securityStop(reason) {
  console.warn('security stop:', reason);
  stopWatching();
  setStatus('中止', 'error');
  showMessage('⚠️ 安全のため接続を中止しました',
    `${reason}\nURLが正しいか、配信している人に直接確認してください。`, { retry: true });
}

async function handleMessage(c, l, msg) {
  if (!isPlainObject(msg) || typeof msg.type !== 'string') return;

  // 配信者の本人確認が済むまでは 'auth' 以外を受け付けない
  if (l.stage === 'auth') {
    if (msg.type !== 'auth') return;
    l.stage = 'verifying';
    const isHost = isBase64(msg.spki, 200) && isBase64(msg.nonce, 64)
      && (await roomIdFromSpki(msg.spki)) === roomId
      && (await verifyParts(msg.spki,
        ['auth', l.nonceV, msg.nonce, l.fps.remote, l.fps.local, hostId, peer.id], msg.sig));
    if (conn !== c) return;
    if (!isHost) {
      securityStop('接続先が本物の配信者であることを確認できませんでした（なりすまし・通信の横取りの可能性があります）。');
      return;
    }
    const sig = await signParts(identity.privateKey,
      ['join', msg.nonce, l.nonceV, l.fps.local, l.fps.remote, name]);
    if (conn !== c) return;
    l.stage = 'joining';
    c.send({ type: 'join', name, key: identity.spki, sig });
    return;
  }
  if (!['joining', 'pending', 'approved'].includes(l.stage)) return;

  switch (msg.type) {
    case 'pending':
      if (l.stage !== 'joining') return;
      l.stage = 'pending';
      setWaiting('配信している人の許可を待っています…\n相手の画面にも同じ確認コードが表示されています。', { showCode: true });
      return;
    case 'approved':
      l.stage = 'approved';
      setWaiting('映像を受信中…');
      if (heldCall) {
        const held = heldCall;
        heldCall = null;
        acceptCall(held);
      }
      return;
    case 'denied':
      stopWatching();
      showMessage('見守りできませんでした', '配信している人に許可されませんでした。');
      setStatus('終了');
      return;
    case 'kicked':
      stopWatching();
      showMessage('視聴を終了しました', '配信している人によって視聴が終了されました。');
      setStatus('終了');
      return;
    case 'security':
      securityStop('映像の通信が横取りされている可能性があるため、配信している人の側で接続を止めました。');
      return;
    case 'busy':
    case 'full':
      closeConn();
      setWaiting(msg.type === 'full' ? '見守りの人数が上限です。\nしばらくしてから自動で再接続します。' : 'リクエストが混み合っています。\nしばらくしてから自動で再接続します。');
      scheduleRetry(30_000);
      return;
    case 'ended':
      if (msg.reason === 'renewed') {
        stopWatching();
        showMessage('このURLは使えなくなりました', '配信している人が新しいURLを発行しました。新しいURLを送ってもらってください。');
        setStatus('終了');
        return;
      }
      closeConn();
      setWaiting('配信は終了しました。\n次の配信が始まると自動でつながります。');
      // 配信者がリロードした場合もここに来るので、少し待って再接続
      scheduleRetry(5000);
      return;
    default:
  }

  if (l.stage !== 'approved') return;
  switch (msg.type) {
    case 'state': {
      const s = parseState(msg);
      if (s) {
        state = s;
        renderState();
      }
      return;
    }
    case 'reaction':
      if (REACTIONS.includes(msg.emoji)) {
        floatReaction($('reactions-layer'), msg.emoji, sanitizeName(msg.name));
      }
      return;
    case 'media-fp':
      if (media && isFingerprint(msg.fp) && !media.hostFp) {
        media.hostFp = msg.fp;
        tryShowVideo();
      }
      return;
    default:
  }
}

// ---------- 映像 ----------
function acceptCall(incoming) {
  closeCall();
  call = incoming;
  const m = { stream: null, myRemote: null, hostFp: null, shown: false };
  media = m;
  incoming.answer(); // 視聴者からは映像・音声を送らない
  incoming.on('stream', (stream) => {
    if (call !== incoming) return;
    m.stream = stream;
    tryShowVideo();
  });
  incoming.on('close', () => {
    if (call === incoming) {
      call = null;
      media = null;
    }
  });
  waitForFingerprints(incoming.peerConnection, 20_000).then((fps) => {
    if (call !== incoming || !conn?.open) return;
    m.myRemote = fps.remote;
    conn.send({ type: 'media-fp', fp: fps.local });
    tryShowVideo();
  }).catch(() => {
    if (call === incoming) closeCall();
  });
}

/** 映像用の接続が本物の配信者とつながっていると確認できてから表示する */
function tryShowVideo() {
  const m = media;
  if (!m || m.shown || !m.stream || !m.myRemote || !m.hostFp) return;
  if (m.myRemote !== m.hostFp) {
    securityStop('映像の通信が横取りされている可能性があります。');
    return;
  }
  m.shown = true;
  $('video').srcObject = m.stream;
  setLive();
  renderState();
  playVideo();
}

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
  if (!conn?.open || link?.stage !== 'approved') {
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

async function init() {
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
  if (!window.isSecureContext || !crypto?.subtle) {
    showMessage('このブラウザでは開けません', 'HTTPSのページで、最新の Chrome / Safari / Edge / Firefox から開いてください。');
    setStatus('エラー', 'error');
    return;
  }
  try {
    hostId = await hostPeerIdFor(roomId);
    identity = await loadViewerIdentity();
  } catch (err) {
    console.error(err);
    showMessage('準備できませんでした', 'ブラウザを最新にして、もう一度お試しください。');
    return;
  }
  $('my-code').textContent = displayCode(identity.fingerprint);
  buildReactionBar();
  $('name-input').value = localStorage.getItem(NAME_KEY) || '';
  $('join-form').addEventListener('submit', (e) => {
    e.preventDefault();
    start($('name-input').value);
  });
  show('join');
  setStatus('準備中');
}

$('retry-btn').addEventListener('click', () => location.reload());
window.addEventListener('hashchange', () => location.reload());
window.addEventListener('pagehide', () => {
  conn?.close();
  peer?.destroy();
});

init().finally(() => { window.__studycamReady = true; });
