'use strict';
/**
 * 簡易アクセス解析 — 集計スクリプト
 * GitHub Actions が毎時実行し、GAS(doGet ?action=export)経由で
 * スプレッドシートの生ログを取得 → 集計して public/stats.json を書き出す。
 *
 * 必要な環境変数(リポジトリシークレット):
 *   GAS_URL   : GAS ウェブアプリのURL
 *   GAS_TOKEN : EXPORT_TOKEN を設定した場合のみ(任意)
 *   STATS_TZ  : 集計タイムゾーン(既定 Asia/Tokyo)
 *
 * Node.js 20+ / 外部ライブラリ不要
 */
const fs = require('fs');
const path = require('path');

const GAS_URL = process.env.GAS_URL;
const GAS_TOKEN = process.env.GAS_TOKEN || '';
const TZ = process.env.STATS_TZ || 'Asia/Tokyo';

const SEARCH_HOSTS = [
  'google.', 'bing.com', 'duckduckgo.com', 'yahoo.com', 'yahoo.co.jp',
  'baidu.com', 'yandex.', 'ecosia.org', 'startpage.com', 'ask.com'
];
const SNS_HOSTS = [
  'twitter.com', 'x.com', 't.co', 'facebook.com', 'fb.com', 'instagram.com',
  'linkedin.com', 'tiktok.com', 'pinterest.com', 'note.com', 'mastodon',
  'bsky.app', 'threads.net', 'line.me', 'l.line.me', 'reddit.com',
  'hatena.ne.jp', 'b.hatena.ne.jp', 'misskey', 'vk.com'
];
const TZ_LABELS = {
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

// sv-SE ロケールは "YYYY-MM-DD HH:mm" 形式で返るので解析が楽
const dtf = new Intl.DateTimeFormat('sv-SE', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false });

function dateAndHour(ts) {
  const s = dtf.format(new Date(ts)); // "2026-11-30 09:07"
  const [date, time] = s.split(' ');
  return { date, hour: time.slice(0, 2) };
}

function isoWeek(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((t - yearStart) / 86400000) + 1) / 7);
  return t.getUTCFullYear() + '-W' + String(week).padStart(2, '0');
}

function refTypeOf(ref) {
  if (!ref) return 'direct';
  let host = '';
  try { host = new URL(ref).hostname.toLowerCase(); } catch (e) { return 'direct'; }
  if (!host) return 'direct';
  if (SEARCH_HOSTS.some((h) => host.includes(h))) return 'search';
  if (SNS_HOSTS.some((h) => host.includes(h))) return 'sns';
  return 'referral';
}

function parseOS(ua) {
  ua = String(ua);
  if (/Windows NT/.test(ua)) return 'Windows';
  if (/Android/.test(ua)) return 'Android';
  if (/iPhone|iPad|iPod/.test(ua)) return 'iOS';
  if (/Mac OS X/.test(ua)) return 'macOS';
  if (/CrOS/.test(ua)) return 'Chrome OS';
  if (/Linux/.test(ua)) return 'Linux';
  return 'その他';
}

function parseBrowser(ua) {
  ua = String(ua);
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\/|Opera/.test(ua)) return 'Opera';
  if (/SamsungBrowser/.test(ua)) return 'Samsung Internet';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  if (/MSIE|Trident/.test(ua)) return 'IE';
  return 'その他';
}

function topN(map, n) {
  return [...map.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, n || 10);
}

function bucket(series, keyFn, cap) {
  const map = new Map();
  for (const h of series) {
    const k = keyFn(h.key);
    const b = map.get(k) || { key: k, sessions: 0, pv: 0 };
    b.sessions += h.sessions;
    b.pv += h.pv;
    map.set(k, b);
  }
  let arr = [...map.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
  if (cap) arr = arr.slice(-cap);
  return arr;
}

async function main() {
  if (!GAS_URL) {
    console.error('GAS_URL が未設定です。GitHub リポジトリのシークレットに設定してください。');
    process.exit(1);
  }
  const url = GAS_URL + (GAS_URL.includes('?') ? '&' : '?') + 'action=export' +
    (GAS_TOKEN ? '&token=' + encodeURIComponent(GAS_TOKEN) : '');
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error('GAS export failed: HTTP ' + res.status);
  const data = await res.json();

  // GAS Raw シート: ts, site, type, vid, sid, repeat, url, title, ref, ua, lang, tz, screen, href
  const events = (data.raw || [])
    .map((r) => ({
      ts: Date.parse(r[0]),
      type: r[2], vid: r[3], sid: r[4],
      repeat: r[5] === 1 || r[5] === '1' || r[5] === true,
      ref: r[8], ua: r[9], tz: r[11], href: r[13]
    }))
    .filter((e) => e.ts && e.sid && (e.type === 'pv' || e.type === 'click'))
    .sort((a, b) => a.ts - b.ts);

  // セッション単位にまとめる
  const sessions = new Map();
  const clickEvents = [];
  for (const e of events) {
    if (e.type === 'click') { clickEvents.push(e); continue; }
    let s = sessions.get(e.sid);
    if (!s) {
      s = { start: e.ts, pv: 0, clicks: 0, repeat: !!e.repeat, refType: 'direct', tz: e.tz, ua: e.ua };
      sessions.set(e.sid, s);
    }
    s.pv += 1;
    if (s.pv === 1) { s.refType = refTypeOf(e.ref); s.tz = e.tz || s.tz; s.ua = e.ua || s.ua; }
  }
  for (const c of clickEvents) {
    const s = sessions.get(c.sid);
    if (s) s.clicks += 1; // セッションが不明なクリック(取りこぼし)は集計外
  }
  const sessionList = [...sessions.values()];
  const nSessions = sessionList.length;
  const nPv = sessionList.reduce((a, s) => a + s.pv, 0);
  const bounces = sessionList.filter((s) => s.pv === 1).length;
  const repeats = sessionList.filter((s) => s.repeat).length;
  const clicks = sessionList.reduce((a, s) => a + s.clicks, 0);

  // 毎時バケット(セッションは開始時刻の時刻に計上 → 足し合わせて日/週/月/期/年を作る)
  const hSess = new Map();
  const hPv = new Map();
  for (const s of sessionList) {
    const k = dateAndHour(s.start).date + 'T' + dateAndHour(s.start).hour + ':00';
    hSess.set(k, (hSess.get(k) || 0) + 1);
  }
  for (const e of events) {
    if (e.type !== 'pv') continue;
    const p = dateAndHour(e.ts);
    const k = p.date + 'T' + p.hour + ':00';
    hPv.set(k, (hPv.get(k) || 0) + 1);
  }
  const keys = [...new Set([...hSess.keys(), ...hPv.keys()])].sort();
  const hourly = keys.map((k) => ({ key: k, sessions: hSess.get(k) || 0, pv: hPv.get(k) || 0 }));

  const stats = {
    generatedAt: new Date().toISOString(),
    timezone: TZ,
    total: {
      sessions: nSessions,
      pv: nPv,
      bounceRate: nSessions ? bounces / nSessions : 0,
      pagesPerSession: nSessions ? nPv / nSessions : 0,
      clicksPerSession: nSessions ? clicks / nSessions : 0,
      repeatRate: nSessions ? repeats / nSessions : 0,
      // 回遊の円グラフ用: 2ページ目以降に読まれたページの割合
      deeperPvShare: nPv ? Math.max(0, nPv - nSessions) / nPv : 0
    },
    referrer: { search: 0, sns: 0, referral: 0, direct: 0 },
    series: {
      hourly: hourly.slice(-72),
      daily: bucket(hourly, (k) => k.slice(0, 10), 90),
      weekly: bucket(hourly, (k) => isoWeek(k.slice(0, 10)), 104),
      monthly: bucket(hourly, (k) => k.slice(0, 7), 36),
      quarterly: bucket(hourly, (k) => k.slice(0, 4) + '-Q' + Math.ceil(Number(k.slice(5, 7)) / 3), 12),
      yearly: bucket(hourly, (k) => k.slice(0, 4), 0)
    },
    clickLog: clickEvents
      .slice(-200)
      .reverse()
      .map((e) => ({ ts: new Date(e.ts).toISOString(), href: e.href || '' })),
    regions: [],
    os: [],
    browsers: [],
    bots: { search: 0, other: 0, sinceDays: 30 }
  };

  // リンク元(セッション単位)
  for (const s of sessionList) {
    if (stats.referrer[s.refType] !== undefined) stats.referrer[s.refType] += 1;
  }

  // 地域(タイムゾーンから推定)/OS/ブラウザ
  const regions = new Map();
  const osMap = new Map();
  const brMap = new Map();
  for (const s of sessionList) {
    const region = TZ_LABELS[s.tz] || (s.tz ? s.tz : '不明');
    regions.set(region, (regions.get(region) || 0) + 1);
    const os = parseOS(s.ua);
    osMap.set(os, (osMap.get(os) || 0) + 1);
    const br = parseBrowser(s.ua);
    brMap.set(br, (brMap.get(br) || 0) + 1);
  }
  stats.regions = topN(regions, 15);
  stats.os = topN(osMap, 10);
  stats.browsers = topN(brMap, 10);

  // ボット集計(直近30日)
  const since = Date.now() - 30 * 24 * 3600 * 1000;
  for (const b of data.bots || []) {
    const ts = Date.parse(b[0]);
    if (!ts || ts < since) continue;
    if (b[1] === 'search') stats.bots.search += 1;
    else stats.bots.other += 1;
  }

  const outPath = path.join('public', 'stats.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(stats, null, 2));
  console.log('stats.json を書き出しました: セッション ' + nSessions + ' / PV ' + nPv);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
