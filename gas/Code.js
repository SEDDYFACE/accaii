/**
 * 簡易アクセス解析 — Google Apps Script 改訂版
 *
 * 役割:
 * 1) doPost() で tracker.js からのイベントを Raw / BotLog に保存
 * 2) publishStatsToGitHub() でスプレッドシートを集計し、
 *    GitHub REST API を使って public/stats.json を作成・更新
 * 3) installHourlyTrigger() で毎時の自動集計を設定
 *
 * 必要なスクリプト プロパティ:
 *   SPREADSHEET_ID : 対象スプレッドシートID
 *   WRITE_TOKEN    : (任意だが推奨) tracker.js からの書き込み用トークン
 *   GITHUB_TOKEN   : Fine-grained PAT。対象リポジトリの Contents: Read and write
 *   GITHUB_OWNER   : GitHubユーザー/組織名 (例: SEDDYFACE)
 *   GITHUB_REPO    : リポジトリ名 (例: accaii)
 *   GITHUB_BRANCH  : ブランチ名 (例: main)
 *   GITHUB_PATH    : 更新先 (例: public/stats.json)
 *   STATS_TZ       : 集計タイムゾーン (例: Asia/Tokyo)
 *   TRACKED_SITE_IDS: 推奨。表示対象サイトIDをカンマ区切りで指定 (例: nyghtml,hortal,outstats)。未指定ならRaw/BotLogから自動検出
 *
 * 既存BotLogとの互換性:
 *   旧形式 ts,kind,ua はそのまま残し、4列目にsite列を追加します。
 *   旧データにはsite情報がないため、複数サイトを区別できません。
 *   siteが空欄の過去BotLog行は、誤集計を避けるためサイト別集計から除外します。
 * 複数サイト対応: stats.jsonに全サイトの統計を格納し、ダッシュボードで切り替えます。
 */

var SHEET_RAW = 'Raw';
var SHEET_BOT = 'BotLog';
var MAX_EXPORT_ROWS = 100000; // Raw/BotLogそれぞれ末尾10万行まで集計
var DEFAULT_TIMEZONE = 'Asia/Tokyo';
var FALLBACK_SITE_ID = 'nyghtml';

var RAW_HEADERS = [
  'ts', 'site', 'type', 'vid', 'sid', 'repeat', 'url', 'title',
  'ref', 'ua', 'lang', 'tz', 'screen', 'href'
];
var BOT_HEADERS = ['ts', 'kind', 'ua', 'site'];

// 検索エンジン/主要サービスのクローラー
var SEARCH_BOT_RE = /Googlebot|Bingbot|bingpreview|YandexBot|YandexImages|DuckDuckBot|Baiduspider|Slurp|Applebot|Yeti|facebookexternalhit|meta-externalagent|Twitterbot|LinkedInBot|Slackbot|LineBot|discordapp/i;
// その他のボット/自動化ツール
var OTHER_BOT_RE = /bot|crawl|spider|scrap|curl|wget|python-requests|python-urllib|aiohttp|Go-http-client|Java\/|okhttp|libwww|HttpClient|HeadlessChrome|PhantomJS|semrush|ahrefs|mj12bot|dotbot|petalbot|bytespider|dataforseo|uptime|monitor|scanner|zgrab|nmap/i;

var SEARCH_HOSTS = [
  'google.', 'bing.com', 'duckduckgo.com', 'yahoo.com', 'yahoo.co.jp',
  'baidu.com', 'yandex.', 'ecosia.org', 'startpage.com', 'ask.com'
];
var SNS_HOSTS = [
  'twitter.com', 'x.com', 't.co', 'facebook.com', 'fb.com', 'instagram.com',
  'linkedin.com', 'tiktok.com', 'pinterest.com', 'note.com', 'mastodon',
  'bsky.app', 'threads.net', 'line.me', 'l.line.me', 'reddit.com',
  'hatena.ne.jp', 'b.hatena.ne.jp', 'misskey', 'vk.com'
];
var TZ_LABELS = {
  'Asia/Tokyo': '日本', 'Asia/Seoul': '韓国', 'Asia/Shanghai': '中国',
  'Asia/Taipei': '台湾', 'Asia/Hong_Kong': '香港', 'Asia/Singapore': 'シンガポール',
  'Asia/Bangkok': 'タイ', 'Asia/Jakarta': 'インドネシア', 'Asia/Manila': 'フィリピン',
  'Asia/Kolkata': 'インド', 'Asia/Dubai': '中東', 'Europe/London': 'イギリス',
  'Europe/Paris': 'フランス', 'Europe/Berlin': 'ドイツ', 'Europe/Moscow': 'ロシア',
  'America/New_York': 'アメリカ(東部)', 'America/Chicago': 'アメリカ(中部)',
  'America/Denver': 'アメリカ(山間部)', 'America/Los_Angeles': 'アメリカ(西部)',
  'America/Sao_Paulo': 'ブラジル', 'Australia/Sydney': 'オーストラリア',
  'Pacific/Auckland': 'ニュージーランド'
};

/* ============================================================
 * 受信処理: tracker.js -> GAS -> スプレッドシート
 * ============================================================ */

function doPost(e) {
  try {
    var props = PropertiesService.getScriptProperties();
    var writeToken = props.getProperty('WRITE_TOKEN') || '';
    var params = (e && e.parameter) ? e.parameter : {};

    // トークン不一致時もサイト側へ詳細を返さず、従来どおり最小応答にする。
    if (writeToken && String(params.token || '') !== writeToken) {
      return jsonOutput_({ ok: true });
    }

    if (!e || !e.postData || !e.postData.contents) {
      return jsonOutput_({ ok: true });
    }

    var body;
    try {
      body = JSON.parse(e.postData.contents);
    } catch (parseError) {
      Logger.log('doPost: JSON parse error: ' + parseError);
      return jsonOutput_({ ok: true });
    }

    var rawSiteId = String(body.site || FALLBACK_SITE_ID).trim() || FALLBACK_SITE_ID;
    if (!isValidSiteId_(rawSiteId)) {
      Logger.log('doPost: invalid site ID; event ignored.');
      return jsonOutput_({ ok: true });
    }
    var siteId = rawSiteId;
    var ua = String(body.ua || '');
    var ts = toDate_(body.ts) || new Date();

    // ボットはRawに入れず、BotLogへsite ID付きで記録。
    if (SEARCH_BOT_RE.test(ua)) {
      logBot_(ts, 'search', ua, siteId);
      return jsonOutput_({ ok: true });
    }
    if (OTHER_BOT_RE.test(ua)) {
      logBot_(ts, 'other', ua, siteId);
      return jsonOutput_({ ok: true });
    }

    appendValues_(SHEET_RAW, [[
      ts.toISOString(),
      siteId,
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
      String(body.href || '')
    ]]);
  } catch (err) {
    // 解析処理の失敗でサイト閲覧そのものを妨げない。
    Logger.log('doPost error: ' + (err && err.stack ? err.stack : err));
  }
  return jsonOutput_({ ok: true });
}

function logBot_(ts, kind, ua, siteId) {
  // 旧BotLog(ts,kind,ua)の列順を維持し、4列目にsiteを追加する。
  appendValues_(SHEET_BOT, [[
    ts.toISOString(),
    String(kind || 'other'),
    String(ua || '').slice(0, 300),
    String(siteId || FALLBACK_SITE_ID)
  ]]);
}

function appendValues_(sheetName, rows) {
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    lock.waitLock(10000);
    locked = true;
    var sheet = getSheet_(sheetName);
    var startRow = sheet.getLastRow() + 1;
    sheet.getRange(startRow, 1, rows.length, rows[0].length).setValues(rows);
  } catch (err) {
    // 記録欠落を完全には防げないが、従来の「ページ表示を妨げない」方針を維持。
    Logger.log('appendValues error (' + sheetName + '): ' + err);
  } finally {
    if (locked) {
      try { lock.releaseLock(); } catch (releaseError) {}
    }
  }
}

/* ============================================================
 * スプレッドシート接続とシート準備
 * ============================================================ */

function getSpreadsheet_() {
  var id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  if (id) {
    return SpreadsheetApp.openById(id.trim());
  }
  // 初期設定中の手動実行向けフォールバック。時間主導型運用ではID設定を推奨。
  var active = SpreadsheetApp.getActiveSpreadsheet();
  if (!active) {
    throw new Error('SPREADSHEET_ID が未設定です。スクリプト プロパティに対象スプレッドシートIDを登録してください。');
  }
  return active;
}

function getSheet_(name) {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
  }

  if (name === SHEET_RAW) {
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, RAW_HEADERS.length).setValues([RAW_HEADERS]);
    }
  } else if (name === SHEET_BOT) {
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, BOT_HEADERS.length).setValues([BOT_HEADERS]);
    } else {
      // 旧形式の3列(ts,kind,ua)を壊さず、D列へsite見出しを追加。
      var d1 = String(sheet.getRange(1, 4).getValue() || '').trim();
      if (!d1) {
        sheet.getRange(1, 4).setValue('site');
      } else if (d1 !== 'site') {
        throw new Error('BotLogのD1がsiteではありません。既存シートの列構成を確認してください。');
      }
    }
  }
  return sheet;
}

function jsonOutput_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// GETは状態確認のみ。生ログを外部へ返す旧export機能は新構成では使用しない。
function doGet(e) {
  return jsonOutput_({
    ok: true,
    service: 'analytics-gas',
    export: 'disabled',
    message: '集計はGAS内部で実行されます。'
  });
}

/* ============================================================
 * 集計処理: build-stats.js の仕様をGASへ移植
 * ============================================================ */

/*
 * 1サイト分の統計を返す互換関数。
 * 手動確認や既存処理から呼ぶ場合に利用できます。
 */
function buildAnalyticsStats(siteId) {
  var props = PropertiesService.getScriptProperties();
  var timezone = String(props.getProperty('STATS_TZ') || DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE;
  var selectedSite = normalizeSiteId_(siteId || props.getProperty('STATS_SITE_ID') || FALLBACK_SITE_ID);
  validateTimezone_(timezone);
  var rawRows = readTail_(getSheet_(SHEET_RAW), RAW_HEADERS.length);
  var botRows = readTail_(getSheet_(SHEET_BOT), BOT_HEADERS.length);
  return buildAnalyticsStatsForSite_(selectedSite, rawRows, botRows, timezone);
}

/*
 * 全サイトを自動検出して集計する。
 * RawのB列(site)とBotLogのD列(site)からIDを検出し、
 * TRACKED_SITE_IDSに指定されたIDも空データの状態から表示できるよう含めます。
 */
function buildAllAnalyticsStats() {
  var props = PropertiesService.getScriptProperties();
  var timezone = String(props.getProperty('STATS_TZ') || DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE;
  validateTimezone_(timezone);

  var rawRows = readTail_(getSheet_(SHEET_RAW), RAW_HEADERS.length);
  var botRows = readTail_(getSheet_(SHEET_BOT), BOT_HEADERS.length);
  var siteIds = collectSiteIds_(rawRows, botRows, props);
  if (siteIds.length > 50) {
    throw new Error('サイトIDが50個を超えています。TRACKED_SITE_IDSやRaw/BotLogのsite列を確認してください。');
  }

  var sites = [];
  for (var i = 0; i < siteIds.length; i++) {
    sites.push({
      id: siteIds[i],
      stats: buildAnalyticsStatsForSite_(siteIds[i], rawRows, botRows, timezone)
    });
  }

  var unassignedLegacyBotRows = 0;
  var since = Date.now() - 30 * 24 * 60 * 60 * 1000;
  for (var b = 0; b < botRows.length; b++) {
    if (!String(botRows[b][3] || '').trim()) {
      var legacyDate = toDate_(botRows[b][0]);
      if (legacyDate && legacyDate.getTime() >= since) unassignedLegacyBotRows++;
    }
  }

  return {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    timezone: timezone,
    sites: sites,
    unassignedLegacyBotRows: unassignedLegacyBotRows
  };
}

function collectSiteIds_(rawRows, botRows, props) {
  var found = Object.create(null);
  function add(value) {
    var id = String(value || '').trim();
    if (!id || id.toLowerCase() === 'default' || !isValidSiteId_(id)) return;
    found[id] = true;
  }

  // 明示登録されたサイトID。設定順をダッシュボードの選択肢順として維持する。
  var configured = props.getProperty('TRACKED_SITE_IDS') || 'nyghtml,hortal,outstats';
  configured.split(',').forEach(function (id) { add(id); });

  // Rawのsite列から実際に記録されたサイトIDを検出する。
  // 空欄の旧データは所属サイトを判定できないため、誤配分しないよう除外する。
  for (var i = 0; i < rawRows.length; i++) {
    add(rawRows[i][1] || '');
  }

  // 新形式BotLogのD列。旧3列データはサイトを特定できないため追加しない。
  for (var j = 0; j < botRows.length; j++) {
    add(botRows[j][3] || '');
  }

  var ids = Object.keys(found);
  // TRACKED_SITE_IDS未設定時でも、新しい計測先が空データで表示されるようにする。
  // 設定されたIDの順番 (nyghtml, hortal, outstats) は並べ替えず、そのまま維持する。
  if (!ids.length) ids.push(FALLBACK_SITE_ID);
  return ids;
}

function isValidSiteId_(siteId) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(siteId || ''));
}

function normalizeSiteId_(siteId) {
  var id = String(siteId || FALLBACK_SITE_ID).trim() || FALLBACK_SITE_ID;
  if (id.toLowerCase() === 'default') id = FALLBACK_SITE_ID;
  if (!isValidSiteId_(id)) {
    throw new Error('サイトIDが不正です。英数字で始まり、英数字・ハイフン・アンダースコア・ドットのみ、64文字以内にしてください。');
  }
  return id;
}

function validateTimezone_(timezone) {
  try {
    Utilities.formatDate(new Date(), timezone, 'yyyy-MM-dd HH');
  } catch (err) {
    throw new Error('STATS_TZ が不正です: ' + timezone);
  }
}

function buildAnalyticsStatsForSite_(siteId, rawRows, botRows, timezone) {
  // site IDが一致するRaw行だけを対象にする。
  var events = [];
  for (var i = 0; i < rawRows.length; i++) {
    var r = rawRows[i];
    var rowSite = String(r[1] || '').trim();
    if (!rowSite || rowSite.toLowerCase() === 'default' || !isValidSiteId_(rowSite) || rowSite !== siteId) continue;

    var date = toDate_(r[0]);
    var type = String(r[2] || '');
    var sid = String(r[4] || '');
    if (!date || !sid || (type !== 'pv' && type !== 'click')) continue;

    events.push({
      ts: date.getTime(),
      type: type,
      vid: String(r[3] || ''),
      sid: sid,
      repeat: isTruthyRepeat_(r[5]),
      ref: String(r[8] || ''),
      ua: String(r[9] || ''),
      tz: String(r[11] || ''),
      href: String(r[13] || '')
    });
  }
  events.sort(function (a, b) { return a.ts - b.ts; });

  // セッション単位に集約する。
  var sessions = Object.create(null);
  var clickEvents = [];
  for (var j = 0; j < events.length; j++) {
    var event = events[j];
    if (event.type === 'click') {
      clickEvents.push(event);
      continue;
    }

    var session = sessions[event.sid];
    if (!session) {
      session = {
        start: event.ts,
        pv: 0,
        clicks: 0,
        repeat: !!event.repeat,
        refType: 'direct',
        tz: event.tz,
        ua: event.ua
      };
      sessions[event.sid] = session;
    }
    session.pv += 1;
    if (session.pv === 1) {
      session.refType = refTypeOf_(event.ref);
      session.tz = event.tz || session.tz;
      session.ua = event.ua || session.ua;
    }
  }

  for (var c = 0; c < clickEvents.length; c++) {
    var clickSession = sessions[clickEvents[c].sid];
    if (clickSession) clickSession.clicks += 1;
  }

  var sessionList = Object.keys(sessions).map(function (key) { return sessions[key]; });
  var nSessions = sessionList.length;
  var nPv = 0;
  var bounces = 0;
  var repeats = 0;
  var clicks = 0;
  for (var s = 0; s < sessionList.length; s++) {
    var item = sessionList[s];
    nPv += item.pv;
    if (item.pv === 1) bounces++;
    if (item.repeat) repeats++;
    clicks += item.clicks;
  }

  // 時間別バケット。セッションは開始時刻に計上。
  var hSess = Object.create(null);
  var hPv = Object.create(null);
  for (var ss = 0; ss < sessionList.length; ss++) {
    var sessionHour = dateAndHour_(new Date(sessionList[ss].start), timezone);
    hSess[sessionHour] = (hSess[sessionHour] || 0) + 1;
  }
  for (var ev = 0; ev < events.length; ev++) {
    if (events[ev].type !== 'pv') continue;
    var pvHour = dateAndHour_(new Date(events[ev].ts), timezone);
    hPv[pvHour] = (hPv[pvHour] || 0) + 1;
  }

  var hourKeys = Object.create(null);
  Object.keys(hSess).forEach(function (key) { hourKeys[key] = true; });
  Object.keys(hPv).forEach(function (key) { hourKeys[key] = true; });
  var keys = Object.keys(hourKeys).sort();
  var hourly = keys.map(function (key) {
    return {
      key: key,
      sessions: hSess[key] || 0,
      pv: hPv[key] || 0
    };
  });

  var stats = {
    generatedAt: new Date().toISOString(),
    timezone: timezone,
    total: {
      sessions: nSessions,
      pv: nPv,
      bounceRate: nSessions ? bounces / nSessions : 0,
      pagesPerSession: nSessions ? nPv / nSessions : 0,
      clicksPerSession: nSessions ? clicks / nSessions : 0,
      repeatRate: nSessions ? repeats / nSessions : 0,
      deeperPvShare: nPv ? Math.max(0, nPv - nSessions) / nPv : 0
    },
    referrer: { search: 0, sns: 0, referral: 0, direct: 0 },
    series: {
      hourly: hourly.slice(-72),
      daily: bucket_(hourly, function (key) { return key.slice(0, 10); }, 90),
      weekly: bucket_(hourly, function (key) { return isoWeek_(key.slice(0, 10)); }, 104),
      monthly: bucket_(hourly, function (key) { return key.slice(0, 7); }, 36),
      quarterly: bucket_(hourly, function (key) {
        return key.slice(0, 4) + '-Q' + Math.ceil(Number(key.slice(5, 7)) / 3);
      }, 12),
      yearly: bucket_(hourly, function (key) { return key.slice(0, 4); }, 0)
    },
    clickLog: clickEvents.slice(-200).reverse().map(function (e) {
      return { ts: new Date(e.ts).toISOString(), href: safeClickUrl_(e.href) };
    }),
    regions: [],
    os: [],
    browsers: [],
    bots: { search: 0, other: 0, sinceDays: 30 }
  };

  // リンク元(セッション単位)
  for (var ri = 0; ri < sessionList.length; ri++) {
    var refType = sessionList[ri].refType;
    if (Object.prototype.hasOwnProperty.call(stats.referrer, refType)) {
      stats.referrer[refType] += 1;
    }
  }

  // 地域(タイムゾーンから推定)/OS/ブラウザ
  var regions = Object.create(null);
  var osMap = Object.create(null);
  var browserMap = Object.create(null);
  for (var di = 0; di < sessionList.length; di++) {
    var sessionData = sessionList[di];
    var region = TZ_LABELS[sessionData.tz] || (sessionData.tz ? sessionData.tz : '不明');
    var os = parseOS_(sessionData.ua);
    var browser = parseBrowser_(sessionData.ua);
    regions[region] = (regions[region] || 0) + 1;
    osMap[os] = (osMap[os] || 0) + 1;
    browserMap[browser] = (browserMap[browser] || 0) + 1;
  }
  stats.regions = topN_(regions, 15);
  stats.os = topN_(osMap, 10);
  stats.browsers = topN_(browserMap, 10);

  // BotLogは旧3列形式を維持し、4列目siteで新規ログを識別する。
  // siteが空の過去ログは、複数サイト間で誤配分しないよう除外する。
  var since = Date.now() - 30 * 24 * 60 * 60 * 1000;
  var legacyBotRows = 0;
  for (var bi = 0; bi < botRows.length; bi++) {
    var botRow = botRows[bi];
    var botSite = String(botRow[3] || '').trim();
    if (!botSite) {
      legacyBotRows++;
      continue;
    }
    if (botSite !== siteId) continue;
    var botDate = toDate_(botRow[0]);
    if (!botDate || botDate.getTime() < since) continue;
    if (String(botRow[1]) === 'search') stats.bots.search++;
    else stats.bots.other++;
  }
  if (legacyBotRows > 0) {
    Logger.log('注意: site情報のない旧BotLog行が' + legacyBotRows + '件あります。サイト別集計から除外しました。');
  }

  Logger.log('集計完了: site=' + siteId + ', sessions=' + nSessions + ', PV=' + nPv);
  return stats;
}

function dateAndHour_(date, timezone) {
  var datePart = Utilities.formatDate(date, timezone, 'yyyy-MM-dd');
  var hourPart = Utilities.formatDate(date, timezone, 'HH');
  return datePart + 'T' + hourPart + ':00';
}

function isoWeek_(dateString) {
  var parts = dateString.split('-').map(Number);
  var date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  var day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  var yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  var week = Math.ceil((((date - yearStart) / 86400000) + 1) / 7);
  return date.getUTCFullYear() + '-W' + ('0' + week).slice(-2);
}

function refTypeOf_(ref) {
  if (!ref) return 'direct';
  var text = String(ref);
  var match = text.match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i);
  if (!match) return 'direct';
  var host = match[1].toLowerCase().replace(/^.*@/, '').replace(/:\d+$/, '');
  if (!host) return 'direct';
  for (var i = 0; i < SEARCH_HOSTS.length; i++) {
    if (host.indexOf(SEARCH_HOSTS[i]) !== -1) return 'search';
  }
  for (var j = 0; j < SNS_HOSTS.length; j++) {
    if (host.indexOf(SNS_HOSTS[j]) !== -1) return 'sns';
  }
  return 'referral';
}

function parseOS_(ua) {
  ua = String(ua || '');
  if (/Windows NT/.test(ua)) return 'Windows';
  if (/Android/.test(ua)) return 'Android';
  if (/iPhone|iPad|iPod/.test(ua)) return 'iOS';
  if (/Mac OS X/.test(ua)) return 'macOS';
  if (/CrOS/.test(ua)) return 'Chrome OS';
  if (/Linux/.test(ua)) return 'Linux';
  return 'その他';
}

function parseBrowser_(ua) {
  ua = String(ua || '');
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\/|Opera/.test(ua)) return 'Opera';
  if (/SamsungBrowser/.test(ua)) return 'Samsung Internet';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  if (/MSIE|Trident/.test(ua)) return 'IE';
  return 'その他';
}

function topN_(objectMap, limit) {
  return Object.keys(objectMap).map(function (name) {
    return { name: name, count: objectMap[name] };
  }).sort(function (a, b) {
    if (b.count !== a.count) return b.count - a.count;
    return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
  }).slice(0, limit);
}

function bucket_(series, keyFunction, cap) {
  var map = Object.create(null);
  for (var i = 0; i < series.length; i++) {
    var key = keyFunction(series[i].key);
    if (!map[key]) map[key] = { key: key, sessions: 0, pv: 0 };
    map[key].sessions += series[i].sessions;
    map[key].pv += series[i].pv;
  }
  var result = Object.keys(map).map(function (key) { return map[key]; });
  result.sort(function (a, b) { return a.key < b.key ? -1 : (a.key > b.key ? 1 : 0); });
  if (cap && result.length > cap) result = result.slice(-cap);
  return result;
}

function readTail_(sheet, columns) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var startRow = Math.max(2, lastRow - MAX_EXPORT_ROWS + 1);
  return sheet.getRange(startRow, 1, lastRow - startRow + 1, columns).getValues();
}

function toDate_(value) {
  if (value instanceof Date) {
    return isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === 'number' && isFinite(value)) {
    // 数値がミリ秒Unix時刻ならそれを使用。小さい数値はSheetsの日付シリアル値として扱う。
    if (value > 100000000000) return new Date(value);
    if (value > 0) return new Date(Date.UTC(1899, 11, 30) + value * 86400000);
    return null;
  }
  if (value === null || value === undefined || value === '') return null;
  var parsed = new Date(value);
  return isNaN(parsed.getTime()) ? null : parsed;
}

function isTruthyRepeat_(value) {
  return value === true || value === 1 || String(value) === '1' || String(value).toLowerCase() === 'true';
}

function safeClickUrl_(value) {
  var url = String(value || '').trim();
  // ダッシュボード上でリンクとして扱うため、HTTP(S) URLだけを公開する。
  if (!/^https?:\/\//i.test(url)) return '';
  return url.slice(0, 2048);
}

/* ============================================================
 * GitHub Contents API: public/stats.json を作成・更新
 * ============================================================ */

function publishStatsToGitHub() {
  // 全サイトをまとめて一つのJSONとして公開する。
  var statsDocument = buildAllAnalyticsStats();
  var config = getGitHubConfig_();
  var jsonText = JSON.stringify(statsDocument, null, 2) + '\n';

  // 同じGASプロジェクトからの同時publishを防ぐ。
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    lock.waitLock(30000);
    locked = true;
    var result = putGitHubFile_(config, jsonText);
    Logger.log('GitHub更新成功: ' + config.path + ' / commit=' + result.commitSha);
    Logger.log('集計サイト数: ' + statsDocument.sites.length);
    statsDocument.sites.forEach(function (entry) {
      Logger.log('site=' + entry.id + ', sessions=' + entry.stats.total.sessions + ', PV=' + entry.stats.total.pv);
    });
    return result;
  } finally {
    if (locked) {
      try { lock.releaseLock(); } catch (releaseError) {}
    }
  }
}

function getGitHubConfig_() {
  var props = PropertiesService.getScriptProperties();
  var config = {
    token: props.getProperty('GITHUB_TOKEN') || '',
    owner: props.getProperty('GITHUB_OWNER') || '',
    repo: props.getProperty('GITHUB_REPO') || '',
    branch: props.getProperty('GITHUB_BRANCH') || 'main',
    path: props.getProperty('GITHUB_PATH') || 'public/stats.json'
  };
  if (!config.token) throw new Error('GITHUB_TOKEN が未設定です。スクリプト プロパティを確認してください。');
  if (!config.owner) throw new Error('GITHUB_OWNER が未設定です。');
  if (!config.repo) throw new Error('GITHUB_REPO が未設定です。');
  if (!config.branch) throw new Error('GITHUB_BRANCH が未設定です。');
  if (!config.path || config.path.charAt(0) === '/' || config.path.indexOf('..') !== -1) {
    throw new Error('GITHUB_PATH が不正です。例: public/stats.json');
  }
  return config;
}

function putGitHubFile_(config, contentText) {
  var apiPath = config.path.split('/').map(function (part) {
    return encodeURIComponent(part);
  }).join('/');
  var url = 'https://api.github.com/repos/' + encodeURIComponent(config.owner) + '/' +
    encodeURIComponent(config.repo) + '/contents/' + apiPath;
  var headers = githubHeaders_(config.token);

  // SHAの競合が起きた場合に限り、最新SHAを取り直して一度だけ再試行。
  for (var attempt = 0; attempt < 2; attempt++) {
    var getResponse = UrlFetchApp.fetch(url + '?ref=' + encodeURIComponent(config.branch), {
      method: 'get',
      headers: headers,
      muteHttpExceptions: true,
      followRedirects: true
    });
    var getCode = getResponse.getResponseCode();
    var existingSha = null;

    if (getCode === 200) {
      var existing = parseJsonResponse_(getResponse, 'GitHubファイル取得');
      existingSha = existing.sha || null;
      if (!existingSha) throw new Error('GitHubから既存ファイルのSHAを取得できませんでした。');
    } else if (getCode === 404) {
      existingSha = null; // ファイル未作成なら新規作成
    } else {
      throw githubApiError_('GitHubファイル取得', getResponse);
    }

    var payload = {
      message: 'chore: update analytics stats',
      content: Utilities.base64Encode(Utilities.newBlob(contentText, 'application/json', 'stats.json').getBytes()),
      branch: config.branch
    };
    if (existingSha) payload.sha = existingSha;

    var putResponse = UrlFetchApp.fetch(url, {
      method: 'put',
      headers: headers,
      contentType: 'application/json; charset=utf-8',
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
      followRedirects: true
    });
    var putCode = putResponse.getResponseCode();
    if (putCode === 200 || putCode === 201) {
      var putResult = parseJsonResponse_(putResponse, 'GitHubファイル更新');
      return {
        commitSha: putResult.commit && putResult.commit.sha ? putResult.commit.sha : '',
        contentSha: putResult.content && putResult.content.sha ? putResult.content.sha : ''
      };
    }

    if ((putCode === 409 || putCode === 422) && attempt === 0) {
      Logger.log('GitHub更新時にSHA競合の可能性。最新SHAで再試行します。HTTP ' + putCode);
      continue;
    }
    throw githubApiError_('GitHubファイル更新', putResponse);
  }
  throw new Error('GitHubファイル更新に失敗しました。');
}

function githubHeaders_(token) {
  return {
    Authorization: 'Bearer ' + token,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'GAS-Analytics-Publisher'
  };
}

function parseJsonResponse_(response, label) {
  var text = response.getContentText();
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(label + 'の応答がJSONではありません: ' + String(text).slice(0, 500));
  }
}

function githubApiError_(label, response) {
  var code = response.getResponseCode();
  var body = response.getContentText();
  var message = body;
  try {
    var parsed = JSON.parse(body);
    message = parsed.message || body;
  } catch (err) {}
  return new Error(label + 'に失敗しました。HTTP ' + code + ': ' + String(message).slice(0, 1000));
}

/* ============================================================
 * トリガーと確認用関数
 * ============================================================ */

function installHourlyTrigger() {
  var handler = 'publishStatsToGitHub';
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === handler) {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger(handler).timeBased().everyHours(1).create();
  Logger.log('毎時トリガーを設定しました: ' + handler);
}

// 初回設定後の疎通確認用。GitHubファイルは変更しない。
function checkAnalyticsSetup() {
  var props = PropertiesService.getScriptProperties();
  var spreadsheetId = props.getProperty('SPREADSHEET_ID') || '';
  if (!spreadsheetId) throw new Error('SPREADSHEET_ID が未設定です。');
  var spreadsheet = SpreadsheetApp.openById(spreadsheetId);
  Logger.log('スプレッドシート接続成功: ' + spreadsheet.getName());

  var config = getGitHubConfig_();
  var apiPath = config.path.split('/').map(function (part) { return encodeURIComponent(part); }).join('/');
  var url = 'https://api.github.com/repos/' + encodeURIComponent(config.owner) + '/' +
    encodeURIComponent(config.repo) + '/contents/' + apiPath + '?ref=' + encodeURIComponent(config.branch);
  var response = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: githubHeaders_(config.token),
    muteHttpExceptions: true
  });
  var code = response.getResponseCode();
  if (code !== 200 && code !== 404) {
    throw githubApiError_('GitHub接続確認', response);
  }
  Logger.log(code === 200 ? 'GitHub接続成功: 更新対象ファイルは存在します。' : 'GitHub接続成功: 更新対象ファイルはまだありません。初回実行で作成します。');
  Logger.log('TRACKED_SITE_IDS=' + (props.getProperty('TRACKED_SITE_IDS') || 'nyghtml,hortal,outstats (未設定時の標準候補)'));
  return true;
}

/* ============================================================
 * 互換性用: 旧関数名を直接呼び出していた環境向け
 * ============================================================ */

function ok() {
  return jsonOutput_({ ok: true });
}
