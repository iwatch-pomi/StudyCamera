// StudyCamera の接続設定
//
// 既定では PeerJS の無料クラウドシグナリングサーバー (0.peerjs.com) を使います。
// 映像そのものはサーバーを経由せず、配信者と視聴者の間で直接 (P2P)・暗号化されて届きます。
// シグナリングサーバーに登録されるのはルームIDのハッシュだけで、URLは知られません。
//
// ※ 接続先サーバーを変える場合は、各HTMLの Content-Security-Policy の connect-src も書き換えてください。

// STUN/TURN サーバー
// 学校・会社のネットワークや一部のモバイル回線では P2P 接続ができないことがあります。
// その場合は TURN サーバー（例: Metered, Cloudflare などの無料枠）を取得して追記してください。
//   { urls: 'turn:example.com:3478', username: 'xxx', credential: 'yyy' }
export const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

// true にすると、すべての通信を TURN サーバー経由にします（TURN の設定が必須）。
// 配信者と視聴者の間でお互いのIPアドレスが伝わらなくなります。
export const FORCE_RELAY = false;

// 自前の PeerJS サーバーを使う場合はここに設定します（空なら PeerJS クラウド）。
//   例: { host: 'peer.example.com', port: 443, path: '/', secure: true }
export const PEER_SERVER = {};
