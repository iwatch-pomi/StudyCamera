import { ICE_SERVERS, FORCE_RELAY, PEER_SERVER } from './config.js?v=3';

// アプリのバージョン。ファイルを更新したら、HTMLの <meta name="studycam-version"> と
// 各ファイルの読み込み先の ?v= もそろえて上げる（README「更新するとき」参照）。
export const APP_VERSION = '3';

// 他サイトの iframe に埋め込まれて操作させられる（クリックジャッキング）のを防ぐ
if (window.top !== window.self) {
  document.documentElement.textContent = 'このページは埋め込み表示できません。';
  throw new Error('StudyCamera: framed');
}

// HTML とスクリプトのバージョンが食い違っている（更新直後に古いHTMLがキャッシュに残っている）場合は、
// キャッシュを使わずに読み直す。そのまま動かすと、ボタンを押しても何も起きないなどの不具合になる。
{
  const htmlVersion = document.querySelector('meta[name="studycam-version"]')?.content;
  if (htmlVersion !== APP_VERSION) {
    const url = new URL(location.href);
    if (url.searchParams.get('v') !== APP_VERSION) {
      window.__studycamReloading = true;
      url.searchParams.set('v', APP_VERSION);
      location.replace(url.toString());
    }
    throw new Error(`StudyCamera: version mismatch (html ${htmlVersion}, script ${APP_VERSION})`);
  }
}

// 応援スタンプとして送れる絵文字
export const REACTIONS = ['👏', '🔥', '💪', '📚', '☕', '👀'];

export const FOCUS_MIN = 25;
export const BREAK_MIN = 5;

export function isValidRoomId(id) {
  return typeof id === 'string' && /^[a-z2-7]{26}$/.test(id);
}

export function peerOptions() {
  return {
    debug: 1,
    config: {
      iceServers: ICE_SERVERS,
      iceTransportPolicy: FORCE_RELAY ? 'relay' : 'all',
    },
    ...PEER_SERVER,
  };
}

/** 視聴用URL。ルームIDは # 以降に置くのでサーバーのログや LINE のリンクプレビューには送られない */
export function watchUrl(roomId) {
  const url = new URL('watch.html', location.href);
  url.search = '';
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

// 制御文字・ゼロ幅文字・文字の向きを変える記号（表示の偽装に使われる）を取り除く
const UNSAFE_CHARS = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u115F\u1160\u180E\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u206F\u3164\uFEFF\uFFF9-\uFFFB]/g;

export function sanitizeText(text, max = 60) {
  if (typeof text !== 'string') return '';
  return text.slice(0, max * 4).replace(UNSAFE_CHARS, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function sanitizeName(name) {
  return sanitizeText(name, 20) || 'ゲスト';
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
