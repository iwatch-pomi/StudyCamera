// 読み込みの見張り役（通常のスクリプト。モジュールが失敗しても必ず動く）
// アプリ本体（モジュール）の読み込みや初期化に失敗したとき、何も起きないままにせず、
// 画面に理由と「再読み込み」ボタンを出す。
(function () {
  'use strict';
  var shown = false;

  function freshReload() {
    // URLを少し変えて、ブラウザのキャッシュを使わずに読み直す
    var url = new URL(location.href);
    url.searchParams.set('r', String(Date.now()));
    location.replace(url.toString());
  }

  function fail(detail) {
    if (shown || window.__studycamReady || window.__studycamReloading) return;
    shown = true;
    var box = document.createElement('div');
    box.className = 'boot-error';
    var title = document.createElement('strong');
    title.textContent = 'ページを正しく読み込めませんでした';
    var text = document.createElement('p');
    text.textContent = 'アプリが更新された直後などに起こることがあります。下のボタンで読み込み直してください。';
    var info = document.createElement('p');
    info.className = 'small';
    info.textContent = '詳細: ' + (detail || '不明なエラー');
    var btn = document.createElement('button');
    btn.className = 'btn primary';
    btn.textContent = '再読み込み';
    btn.addEventListener('click', freshReload);
    box.appendChild(title);
    box.appendChild(text);
    box.appendChild(info);
    box.appendChild(btn);
    (document.body || document.documentElement).appendChild(box);
  }

  window.addEventListener('error', function (e) {
    if (e && e.target && e.target !== window && e.target.src) {
      fail('ファイルを読み込めません (' + e.target.src.split('/').pop() + ')');
    } else {
      fail(e && e.message);
    }
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    fail(e && e.reason && e.reason.message);
  });
  window.addEventListener('load', function () {
    setTimeout(function () {
      if (!window.__studycamReady) fail('読み込みがタイムアウトしました');
    }, 10000);
  });
})();
