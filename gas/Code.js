/**
 * 簡易アクセス解析 — Google Apps Script 側
 *
 * セットアップ:
 * 1. Google スプレッドシートを新規作成
 * 2. メニュー「拡張機能」>「Apps Script」を開き、このファイルの内容を貼り付け
 * 3. (任意) 歯車「プロジェクトの設定」>「スクリプト プロパティ」で
 *    - EXPORT_TOKEN: 集計データの取り出し用パスワード(空なら認証なし)
 *    - WRITE_TOKEN : 記録用パスワード(空なら誰でも書き込める)
 * 4.「デプロイ」>「新しいデプロイ」> 種類「ウェブアプリ」
 *    - 実行者: 自分
 *    - アクセスできるユーザー: 全員
 * 5. 表示されたウェブアプリURLをトラッカーの data-analytics-endpoint に設定
 * 6. 同じURLを GitHub リポジトリのシークレット GAS_URL に保存(集計用)
 *
 * シートは自動生成されます:
 *   Raw   … 人間のアクセス生ログ
 *   BotLog… 除外されたボット(ts, kind=search|other, ua)
 */

var SHEET_RAW = 'Raw';
var SHEET_BOT = 'BotLog';
var MAX_EXPORT_ROWS = 100000;

// 検索エンジン/主要サービスのクローラー →「検索ボット」として集計
var SEARCH_BOT_RE = /Googlebot|Bingbot|bingpreview|YandexBot|YandexImages|DuckDuckBot|Baiduspider|Slurp|Applebot|Yeti|facebookexternalhit|meta-externalagent|Twitterbot|LinkedInBot|Slackbot|LineBot|discordapp/i;
// それ以外のボット/不正ツール →「迷惑ボット(その他ボット)」として集計
var OTHER_BOT_RE = /bot|crawl|spider|scrap|curl|wget|python-requests|python-urllib|aiohttp|Go-http-client|Java\/|okhttp|libwww|HttpClient|HeadlessChrome|PhantomJS|semrush|ahrefs|mj12bot|dotbot|petalbot|bytespider|dataforseo|uptime|monitor|scanner|zgrab|nmap/i;

function doPost(e) {
  try {
    var writeToken = PropertiesService.getScriptProperties().getProperty('WRITE_TOKEN') || '';
    if (writeToken && (!e.parameter || e.parameter.token !== writeToken)) return ok();

    var body = {};
    if (e.postData && e.postData.contents) body = JSON.parse(e.postData.contents);

    var ua = String(body.ua || '');
    var ts = new Date(Number(body.ts) || Date.now());

    // ボットは Raw に入れず、BotLog に数だけ記録
    if (SEARCH_BOT_RE.test(ua)) { logBot(ts, 'search', ua); return ok(); }
    if (OTHER_BOT_RE.test(ua)) { logBot(ts, 'other', ua); return ok(); }

    append(getSheet(SHEET_RAW), [[
      ts.toISOString(),
      String(body.site || 'default'),
      String(body.type || ''),
      String(body.vid || ''),
      String(body.sid || ''),
      body.repeat === true ? 1 : 0,
      String(body.url || ''),
      String(body.title || ''),
      String(body.ref || ''),
      ua,
      String(body.lang || ''),
      String(body.tz || ''),
      String(body.screen || ''),
      String(body.href || '') // click イベントのクリック先
    ]]);
  } catch (err) {
    // 解析なので落ちてもサイトに影響させない
  }
  return ok();
}

function logBot(ts, kind, ua) {
  append(getSheet(SHEET_BOT), [[ts.toISOString(), kind, String(ua).slice(0, 300)]]);
}

function append(sheet, rows) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
  } catch (err) {
    // ロック失敗時は破棄(欠測は許容)
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
}

function getSheet(name) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    if (name === SHEET_RAW) {
      sheet.appendRow(['ts', 'site', 'type', 'vid', 'sid', 'repeat', 'url', 'title', 'ref', 'ua', 'lang', 'tz', 'screen', 'href']);
    } else {
      sheet.appendRow(['ts', 'kind', 'ua']);
    }
  }
  return sheet;
}

function ok() {
  return ContentService
    .createTextOutput(JSON.stringify({ ok: true }))
    .setMimeType(ContentService.MimeType.JSON);
}

// GitHub Actions からの集計データ取り出し用: ?action=export[&token=...]
function doGet(e) {
  var out;
  try {
    var exportToken = PropertiesService.getScriptProperties().getProperty('EXPORT_TOKEN') || '';
    if (exportToken && (!e.parameter || e.parameter.token !== exportToken)) {
      out = { error: 'unauthorized' };
    } else if (String(e.parameter.action) === 'export') {
      out = { exportedAt: new Date().toISOString(), raw: readTail(getSheet(SHEET_RAW), 14), bots: readTail(getSheet(SHEET_BOT), 3) };
    } else {
      out = { ok: true };
    }
  } catch (err) {
    out = { error: String(err) };
  }
  return ContentService
    .createTextOutput(JSON.stringify(out))
    .setMimeType(ContentService.MimeType.JSON);
}

// 行数が増えすぎないよう末尾 MAX_EXPORT_ROWS 行だけ返す
function readTail(sheet, cols) {
  var last = sheet.getLastRow();
  if (last < 2) return [];
  var start = Math.max(2, last - MAX_EXPORT_ROWS + 1);
  return sheet.getRange(start, 1, last - start + 1, cols).getValues();
}
