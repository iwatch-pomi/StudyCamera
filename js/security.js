// StudyCamera の認証・改ざん検知まわり
//
// 目的
//  1. URL（ルームID）を知らない人には何も渡さない
//     - シグナリングサーバー（PeerJS クラウド）には、ルームIDそのものではなく
//       ルームIDのハッシュから作った「接続用ID」だけを登録する。
//       → サーバー運営者や盗聴者は接続用IDからURLを逆算できない。
//     - 視聴者は最初に「ルームIDを知っている証明」(HMAC) を送る。証明がなければ配信者は何も返さない。
//  2. なりすまし配信者を見抜く
//     - ルームID = 配信者の公開鍵のハッシュ。配信者は秘密鍵で署名して本人であることを示す。
//       URLを知っている第三者が配信者のIDを乗っ取っても、署名できないので視聴者は接続を拒否する。
//  3. 中間者攻撃（通信の横取り）を見抜く
//     - WebRTC の通信は DTLS で暗号化される。各接続の DTLS 証明書のフィンガープリントを
//       上記の証明・署名に含めることで、シグナリングサーバーが通信を横取り（鍵のすり替え）しても検出できる。
//     - 映像用の接続も、検証済みのデータ通信路でフィンガープリントを照合してから映像を流す。

const enc = new TextEncoder();
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const PROTOCOL = 'studycamera/v2';

// ---------- エンコード ----------
export function base32(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = ((value << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function toBase64(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s);
}

export function fromBase64(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function isBase64(x, maxLen = 512) {
  return typeof x === 'string' && x.length > 0 && x.length <= maxLen && /^[A-Za-z0-9+/]+={0,2}$/.test(x);
}

export function randomNonce() {
  return toBase64(crypto.getRandomValues(new Uint8Array(16)));
}

export async function sha256(data) {
  const bytes = typeof data === 'string' ? enc.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

// 区切り文字の曖昧さが出ないよう JSON 配列として署名対象を作る
function transcript(parts) {
  return enc.encode(JSON.stringify([PROTOCOL, ...parts]));
}

// ---------- 鍵の保存（IndexedDB） ----------
// 秘密鍵は「取り出し不可 (extractable: false)」で生成し、CryptoKey のまま保存する。
// ページのスクリプトからも鍵の中身は読み出せない。
function openDb() {
  return new Promise((resolve, reject) => {
    // まれに応答しないままになるブラウザがあるので、待ちすぎないようにする
    const timer = setTimeout(() => reject(new Error('IndexedDB timeout')), 5000);
    const req = indexedDB.open('studycamera', 1);
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
    req.addEventListener('success', () => clearTimeout(timer));
    req.addEventListener('error', () => clearTimeout(timer));
    req.onupgradeneeded = () => req.result.createObjectStore('keys');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbGet(name) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction('keys').objectStore('keys').get(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function dbPut(name, value) {
  const db = await openDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('keys', 'readwrite');
      tx.objectStore('keys').put(value, name);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function newKeyPair() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', kp.publicKey));
  return { privateKey: kp.privateKey, spki: toBase64(spki) };
}

/** 鍵を読み込む。なければ作る。保存できない環境ではメモリ上のみ（persisted=false） */
async function loadOrCreate(name, { fresh = false } = {}) {
  if (!fresh) {
    try {
      const rec = await dbGet(name);
      if (rec?.privateKey instanceof CryptoKey && isBase64(rec.spki)) return { ...rec, persisted: true };
    } catch (err) {
      console.warn('keystore read failed', err);
    }
  }
  const rec = await newKeyPair();
  try {
    await dbPut(name, rec);
    return { ...rec, persisted: true };
  } catch (err) {
    console.warn('keystore write failed', err);
    return { ...rec, persisted: false };
  }
}

// ---------- 配信者・視聴者の身元 ----------
export async function roomIdFromSpki(spkiB64) {
  return base32((await sha256(fromBase64(spkiB64))).slice(0, 16)); // 128bit → 26文字
}

/** 配信者の鍵とルームID。fresh=true で新しいURL（新しい鍵）を発行 */
export async function loadHostIdentity({ fresh = false } = {}) {
  const rec = await loadOrCreate('host', { fresh });
  return { ...rec, roomId: await roomIdFromSpki(rec.spki) };
}

/** 視聴者の鍵（「次回から自動で許可」のための本人確認に使う） */
export async function loadViewerIdentity() {
  const rec = await loadOrCreate('viewer');
  return { ...rec, fingerprint: await keyFingerprint(rec.spki) };
}

export async function keyFingerprint(spkiB64) {
  return base32(await sha256(fromBase64(spkiB64)));
}

/** 人が見比べるための確認コード（例: K7QX-2MPA） */
export function displayCode(fingerprint) {
  const s = fingerprint.slice(0, 8).toUpperCase();
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** シグナリングサーバーに登録する配信者のID（ルームIDからは一方向にしか計算できない） */
export async function hostPeerIdFor(roomId) {
  const h = await sha256(`${PROTOCOL}/peer-id/${roomId}`);
  return `studycam-v2-${base32(h.slice(0, 16))}`;
}

// ---------- 証明・署名 ----------
async function hmacKey(roomId) {
  const raw = await sha256(`${PROTOCOL}/hmac/${roomId}`);
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

/** ルームIDを知っていることの証明 */
export async function makeProof(roomId, parts) {
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(roomId), transcript(parts));
  return toBase64(sig);
}

export async function checkProof(roomId, parts, proof) {
  if (!isBase64(proof, 100)) return false;
  try {
    return await crypto.subtle.verify('HMAC', await hmacKey(roomId), fromBase64(proof), transcript(parts));
  } catch {
    return false;
  }
}

export async function signParts(privateKey, parts) {
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, transcript(parts));
  return toBase64(sig);
}

export async function verifyParts(spkiB64, parts, sig) {
  if (!isBase64(spkiB64, 200) || !isBase64(sig, 200)) return false;
  try {
    const key = await crypto.subtle.importKey(
      'spki', fromBase64(spkiB64), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'],
    );
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, fromBase64(sig), transcript(parts));
  } catch {
    return false;
  }
}

// ---------- DTLS フィンガープリント ----------
export function sdpFingerprint(desc) {
  const found = new Set();
  const re = /^a=fingerprint:(\S+) ([0-9A-Fa-f:]+)\s*$/gm;
  let m;
  while ((m = re.exec(desc?.sdp ?? '')) !== null) found.add(`${m[1].toLowerCase()} ${m[2].toUpperCase()}`);
  return found.size ? [...found].sort().join(',') : null;
}

/** 接続の自分側・相手側のフィンガープリントがそろうまで待つ */
export function waitForFingerprints(pc, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      const local = sdpFingerprint(pc?.localDescription);
      const remote = sdpFingerprint(pc?.remoteDescription);
      if (local && remote) return resolve({ local, remote });
      if (Date.now() - started > timeoutMs) return reject(new Error('fingerprint timeout'));
      setTimeout(check, 100);
    };
    check();
  });
}

export function isFingerprint(x) {
  return typeof x === 'string' && x.length <= 400 && /^[a-z0-9-]+ [0-9A-F:]+(,[a-z0-9-]+ [0-9A-F:]+)*$/.test(x);
}

// ---------- 受信メッセージの簡易チェック ----------
export function isPlainObject(x) {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}

/** 一定時間あたりのメッセージ数を制限する */
export function createRateLimiter(max, windowMs) {
  const times = [];
  return () => {
    const now = Date.now();
    while (times.length && now - times[0] > windowMs) times.shift();
    times.push(now);
    return times.length <= max;
  };
}
