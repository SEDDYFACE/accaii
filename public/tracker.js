/*!
 * 簡易アクセス解析トラッカー v2.0（複数サイト対応）
 *
 * 使い方: 解析したいサイトの全ページに以下を埋め込む
 * <script src="https://あなたのサイト.vercel.app/tracker.js"
 *         data-analytics-site="mysite"
 *         data-analytics-endpoint="https://script.google.com/macros/s/XXXXXXXX/exec"
 *         defer></script>
 *
 * - エンドポイントは GAS ウェブアプリのURL(スプレッドシート側で作成)
 * - data-analytics-site にサイトごとに異なるIDを指定する
 * - 同じオリジン上に複数サイトを置く場合も、localStorageをサイトIDごとに分離する
 * - セッション: 30分無活動で新セッション(localStorage + タイムスタンプ)
 * - リピータ: 同一ブラウザで過去に来訪歴があれば true
 * - ボット対策: JSを実行しないボットはそもそも計測されない / UA で GAS 側でも除外
 */
(function () {
  'use strict';

  var script = document.currentScript;
  var ENDPOINT = (script && script.getAttribute('data-analytics-endpoint')) || window.ANALYTICS_ENDPOINT || '';
  var rawSiteId = (script && script.getAttribute('data-analytics-site')) || window.ANALYTICS_SITE || 'default';
  var SITE_ID = String(rawSiteId).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(SITE_ID)) SITE_ID = 'default';
  var STORAGE_PREFIX = 'a_analytics_' + SITE_ID + '_';
  var WRITE_TOKEN = (script && script.getAttribute('data-analytics-token')) || window.ANALYTICS_TOKEN || '';
  if (!ENDPOINT) return;

  var SESSION_MS = 30 * 60 * 1000; // 30分
  // サイトIDごとに保存領域を分け、同じドメイン上の別サイト間で
  // visitor/session情報が混ざらないようにする。
  var LS_VISITOR = STORAGE_PREFIX + 'vid';
  var LS_SEEN = STORAGE_PREFIX + 'seen';
  var LS_SESSION = STORAGE_PREFIX + 'sess';

  // 既存サイトをdefault IDで使い続ける場合、v1の保存キーを一度だけ移行する。
  // これにより、従来のvisitor ID・セッション・リピーター情報を可能な範囲で維持する。
  if (SITE_ID === 'default') {
    try {
      var migrations = [
        [LS_VISITOR, 'a_vid'],
        [LS_SEEN, 'a_seen'],
        [LS_SESSION, 'a_sess']
      ];
      migrations.forEach(function (pair) {
        if (!localStorage.getItem(pair[0])) {
          var legacyValue = localStorage.getItem(pair[1]);
          if (legacyValue !== null) localStorage.setItem(pair[0], legacyValue);
        }
      });
    } catch (migrationError) {}
  }

  function uuid() {
    try {
      if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    } catch (e) {}
    return 'v-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function getVisitorId() {
    try {
      var v = localStorage.getItem(LS_VISITOR);
      if (!v) { v = uuid(); localStorage.setItem(LS_VISITOR, v); }
      return v;
    } catch (e) { return uuid(); } // プライベートモード等ではCookie/ストレージ不可
  }

  function hasSeenBefore() {
    try { return !!localStorage.getItem(LS_SEEN); } catch (e) { return false; }
  }

  function markSeen() {
    try { localStorage.setItem(LS_SEEN, '1'); } catch (e) {}
  }

  // 30分ルールのセッション管理。セッション開始時に「以前にも来たか」を判定して返す
  function getSession() {
    var now = Date.now();
    try {
      var raw = localStorage.getItem(LS_SESSION);
      if (raw) {
        var s = JSON.parse(raw);
        if (s && s.id && now - s.last < SESSION_MS) {
          s.last = now;
          localStorage.setItem(LS_SESSION, JSON.stringify(s));
          return { id: s.id, repeat: false }; // 同一セッション継続中(開始時に判定済み)
        }
      }
    } catch (e) {}
    var sid = uuid();
    try { localStorage.setItem(LS_SESSION, JSON.stringify({ id: sid, last: now })); } catch (e) {}
    return { id: sid, repeat: hasSeenBefore() };
  }

  function send(type, extra) {
    var sess = getSession();
    var tz = '';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
    var payload = {
      site: SITE_ID,
      type: type,
      ts: Date.now(),
      vid: getVisitorId(),
      sid: sess.id,
      repeat: sess.repeat,
      url: location.pathname + location.search,
      title: document.title,
      ref: document.referrer || '',
      ua: navigator.userAgent,
      lang: navigator.language || '',
      tz: tz,
      screen: screen.width + 'x' + screen.height
    };
    if (extra) { for (var k in extra) payload[k] = extra[k]; }
    var url = ENDPOINT + (ENDPOINT.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(WRITE_TOKEN);
    var body = JSON.stringify(payload);
    var queued = false;
    try {
      // text/plainはCORSプリフライト不要。sendBeaconがfalseを返した場合もfetchへフォールバックする。
      queued = navigator.sendBeacon(url, new Blob([body], { type: 'text/plain' }));
    } catch (e) {
      queued = false;
    }
    if (!queued) {
      try {
        fetch(url, { method: 'POST', mode: 'no-cors', headers: { 'Content-Type': 'text/plain' }, body: body, keepalive: true }).catch(function () {});
      } catch (e2) {}
    }
  }

  // ページビュー計測
  send('pv');
  markSeen();

  // 外部リンク(他サイトへのリンク)クリック計測
  document.addEventListener('click', function (ev) {
    var t = ev.target;
    var a = t && t.closest ? t.closest('a[href]') : null;
    if (!a) return;
    var href = a.getAttribute('href') || '';
    if (!href || href.charAt(0) === '#') return;
    var target = null;
    try { target = new URL(href, location.href); } catch (e) { return; }
    if (target.host && target.host !== location.host) {
      // 遷移を妨げないように非同期で送る
      send('click', { href: target.href });
    }
  }, { passive: true });
})();
