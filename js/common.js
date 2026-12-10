import { ICE_SERVERS, PEER_SERVER } from './config.js';

// 配信者の PeerJS ID の接頭辞
const HOST_PREFIX = 'studycam-v1-';

// 応援スタンプとして送れる絵文字
export const REACTIONS = ['👏', '🔥', '💪', '📚', '☕', '👀'];

export const FOCUS_MIN = 25;
export const BREAK_MIN = 5;

/** 推測できないルームID（128bit を base32 で 26 文字）を生成する */
export function generateRoomId() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

export function isValidRoomId(id) {
  return typeof id === 'string' && /^[a-z2-7]{26}$/.test(id);
}

export function hostPeerId(roomId) {
  return HOST_PREFIX + roomId;
}

/**
 * PeerJS のオプション。
 * テスト用に ?peerhost=localhost&peerport=9000 でシグナリングサーバーを差し替えられる。
 */
export function peerOptions() {
  const opts = { debug: 1, config: { iceServers: ICE_SERVERS }, ...PEER_SERVER };
  const params = new URLSearchParams(location.search);
  if (params.get('peerhost')) {
    opts.host = params.get('peerhost');
    opts.port = Number(params.get('peerport') || 9000);
    opts.path = params.get('peerpath') || '/';
    opts.secure = params.get('peersecure') === '1';
  }
  return opts;
}

/** 視聴用URL。ルームIDは # 以降に置くのでサーバーのログには残らない */
export function watchUrl(roomId) {
  const url = new URL('watch.html', location.href);
  url.search = location.search;
  url.hash = roomId;
  return url.toString();
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function sanitizeName(name) {
  const trimmed = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 20);
  return trimmed || 'ゲスト';
}

export function sanitizeText(text, max = 60) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 画面右下にトーストを出す */
export function toast(message, ms = 3500) {
  let box = document.getElementById('toasts');
  if (!box) {
    box = document.createElement('div');
    box.id = 'toasts';
    document.body.append(box);
  }
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  box.append(el);
  setTimeout(() => el.classList.add('hide'), ms);
  setTimeout(() => el.remove(), ms + 500);
}

/** 応援スタンプを映像の上にふわっと浮かべる */
export function floatReaction(container, emoji, name) {
  const el = document.createElement('div');
  el.className = 'float-reaction';
  el.style.left = `${10 + Math.random() * 75}%`;
  const e = document.createElement('span');
  e.className = 'emoji';
  e.textContent = emoji;
  const n = document.createElement('span');
  n.className = 'name';
  n.textContent = name;
  el.append(e, n);
  container.append(el);
  setTimeout(() => el.remove(), 3200);
}

/** 短いチャイム音 */
export function chime() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [880, 1320].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      const t = ctx.currentTime + i * 0.25;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.3, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.65);
    });
    setTimeout(() => ctx.close(), 1500);
  } catch {
    // 音が鳴らせない環境では何もしない
  }
}

/**
 * タイマー状態（送信用）。端末間の時計のズレを避けるため、絶対時刻ではなく
 * 「送信時点での残り/経過ミリ秒」を送る。
 *   { mode: 'idle'|'focus'|'break', running, remainingMs, totalMs, sessionMs, pomodoros }
 * 受信側は受信時刻を基準にローカルで計算する。
 */
export function localizeTimer(t, receivedAt = Date.now()) {
  if (!t) return null;
  return {
    ...t,
    endsAt: t.running ? receivedAt + t.remainingMs : null,
    sessionStartedAt: receivedAt - t.sessionMs,
  };
}

export function timerRemaining(t, now = Date.now()) {
  if (!t) return 0;
  return t.running ? Math.max(0, t.endsAt - now) : t.remainingMs;
}

export const MODE_LABEL = {
  idle: 'タイマー未開始',
  focus: '集中タイム',
  break: '休憩中',
};
