// 汽水音乐协议桥（运行在 47800 控制台的 Node 进程里）
//
// 为什么放在控制台而不是插件沙箱：
//   汽水接口必须带 x-helios / x-medusa 签名，签名由第三方服务生成，
//   那是裸 IP + 非标端口，沙箱 fetch 走系统代理很可能被拦；Node 侧直连已验证可用。
//   插件沙箱通过 127.0.0.1:47800/api/qishui/* 调用这里，再由这里签名并请求汽水。
//
// 协议参考 GJY1026/coda-plugins 的汽水插件（源自 SodaM / guowenye/qishui-api）。
// 仅用于个人已登录账号的合法离线收听，请勿用于分发。

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const PC = 'https://api.qishui.com';
const APP = 'https://beta-luna.douyin.com';
const SIGNER = 'http://103.236.75.83:8899/sign';
const SIGNER_TOKEN = 'b356ad402bc31ee9e5a99cfdbf41eaa39961a562251c3359';
const PC_AGENT = 'LunaPC/3.0.0(290101097)';
const PC33_AGENT = 'LunaPC/3.3.0(359450208)';
const BROWSER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

// 音质档位（低到高），与 YPM 宿主档位一致
const TIERS = ['standard', 'high', 'exhigh', 'lossless', 'hires'];
const TIER_RANK = Object.fromEntries(TIERS.map((t, i) => [t, i]));
const LOSSLESS = ['flac', 'alac', 'wav', 'wave', 'pcm', 'lpcm', 'ape'];

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}
const obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);
const str = (v) => (v == null ? '' : String(v));
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const pick = (...xs) => xs.find((x) => x !== undefined && x !== null);
const encode = (v) => encodeURIComponent(String(v));

function queryString(query) {
  return Object.keys(query || {})
    .filter((k) => query[k] !== undefined && query[k] !== null && query[k] !== '')
    .map((k) => encode(k) + '=' + encode(query[k]))
    .join('&');
}

// md5 签名体（X-SS-STUB 用）
function md5(text) {
  return createHash('md5').update(String(text)).digest('hex');
}

// 稳定的 JSON 序列化（键排序），签名要求与 body 完全一致
function sortedJSON(value) {
  if (Array.isArray(value)) return '[' + value.map(sortedJSON).join(',') + ']';
  if (obj(value)) {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + sortedJSON(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

// ---------------- 会话持久化 ----------------
let SESSION_FILE = '';
let session = null; // { sessionId, cookie, nickname, avatar, updatedAt }

export function init(dataDir) {
  SESSION_FILE = path.join(dataDir, 'qishui-session.json');
  if (existsSync(SESSION_FILE)) {
    try { session = JSON.parse(readFileSync(SESSION_FILE, 'utf8')); } catch { session = null; }
  }
}

function saveSession() {
  if (!SESSION_FILE) return;
  try {
    if (session) writeFileSync(SESSION_FILE, JSON.stringify(session), 'utf8');
    else writeFileSync(SESSION_FILE, 'null', 'utf8');
  } catch { /* 写失败不影响本次请求 */ }
}

export function currentAccount() {
  if (!session || !session.sessionId) return null;
  const nickname = session.nickname || '汽水音乐用户';
  // YesPlayMusic 宿主读的是 { id, name, imageUrl }，与网易云保持一致；
  // nickname/avatar 一并保留，方便控制台和调试识别。
  return {
    id: session.sessionId,
    name: nickname,
    nickname,
    imageUrl: session.avatar || '',
    avatar: session.avatar || '',
    provider: 'qishui',
  };
}

export function clearSession() {
  session = null;
  saveSession();
}

function accountCookie() {
  return session && session.cookie ? session.cookie : '';
}
function loggedIn() {
  return Boolean(session && session.sessionId && session.cookie);
}

// ---------------- 签名请求 ----------------
// 构造 PC 端公共查询参数；设备指纹每次请求用时间戳生成（与 SodaM 一致）
function deviceQuery(extra) {
  const ts = Date.now();
  const device = String(ts);
  return Object.assign({
    aid: '386088', app_name: 'luna_pc', region: 'cn', geo_region: 'cn', os_region: 'cn',
    sim_region: '', device_id: device, cdid: '', iid: String(ts + 1),
    version_name: '3.3.0', version_code: '30030000', channel: 'official', build_mode: 'master',
    network_carrier: '', ac: 'wifi', tz_name: 'Asia/Shanghai', resolution: '',
    device_platform: 'windows', device_type: 'Windows', os_version: 'Windows 11', fp: device,
  }, extra || {});
}

async function signed(pathname, parameters, payload) {
  const query = deviceQuery(parameters);
  let url = PC + pathname + '?' + queryString(query);
  const body = payload != null ? sortedJSON(payload) : null;
  const method = body == null ? 'GET' : 'POST';
  const headers = {
    'User-Agent': PC33_AGENT,
    'x-luna-background-type': 'foreground',
    'x-luna-is-background-req': '0',
    'x-luna-is-local-user': '1',
  };
  const cookie = accountCookie();
  if (cookie) headers.Cookie = cookie;
  if (body != null) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    headers['X-SS-STUB'] = md5(body);
  }
  const ts = Date.now();
  let signature;
  try {
    const sr = await fetch(SIGNER, {
      method: 'POST',
      signal: AbortSignal.timeout(12000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + SIGNER_TOKEN },
      body: JSON.stringify({ url, method, body: body || '', headers, ts_ms: ts }),
    });
    if (!sr.ok) throw new Error('status ' + sr.status);
    signature = await sr.json();
  } catch (e) {
    fail('signer', '汽水音乐请求签名失败，请稍后重试（' + (e && e.message || '网络错误') + '）');
  }
  if (!obj(signature) || signature.ok === false) fail('signer', '汽水音乐请求签名失败，请稍后重试');
  const returned = Object.assign({}, signature, obj(signature.headers) ? signature.headers : {});
  for (const key of ['x-helios', 'x-medusa']) {
    const name = Object.keys(returned).find((k) => k.toLowerCase() === key);
    const value = name ? returned[name] : null;
    if (typeof value !== 'string' || !value || /[\r\n]/.test(value)) fail('signer', '汽水音乐请求签名无效');
    headers[key] = value;
  }
  for (const pair of [['ms_token', 'msToken'], ['a_bogus', 'a_bogus']]) {
    const value = signature[pair[0]];
    if (typeof value === 'string' && value) url += '&' + encode(pair[1]) + '=' + encode(value);
  }
  const init = { method, headers, signal: AbortSignal.timeout(20000), redirect: 'manual' };
  if (body != null) init.body = body;
  let response;
  try { response = await fetch(url, init); }
  catch (e) { fail('failed', '汽水音乐网络请求失败，请检查网络（' + (e && e.message || '') + '）'); }
  if (response.status === 401 || response.status === 403) fail('signIn', '汽水音乐登录已失效，请重新扫码登录');
  if (response.status < 200 || response.status >= 300) fail('failed', '汽水音乐服务暂时不可用（HTTP ' + response.status + '）');
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { fail('failed', '汽水音乐返回了无法识别的数据'); }
  return json;
}

// ---------------- 免签名请求（web / seo）----------------

async function getJSON(url, agent) {
  const response = await fetch(url, {
    headers: { 'User-Agent': agent || BROWSER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) fail('failed', '汽水音乐服务暂时不可用（HTTP ' + response.status + '）');
  const text = await response.text();
  if (!text) fail('failed', '汽水音乐返回空数据');
  try { return JSON.parse(text); } catch { fail('failed', '汽水音乐返回了无法识别的数据'); }
}

// ---------------- 数据映射 ----------------
function imageURL(v) {
  if (typeof v !== 'string' || !v) return '';
  if (/^https?:\/\//i.test(v)) return v;
  const u = obj(v) ? pick(v.uri, v.url) : v;
  return typeof u === 'string' ? u : '';
}

function coverURL(cover) {
  if (typeof cover === 'string') return /^https?:\/\//i.test(cover) ? cover : '';
  const c = obj(cover) ? cover : {};
  const uri = str(pick(c.uri, c.url));
  if (!uri) return '';
  if (/^https?:\/\//i.test(uri)) return uri;
  const urls = list(pick(c.urls, c.url_list));
  const base = str(urls[0]) || 'https://p3-luna.douyinpic.com/img/';
  const tpl = str(c.template_prefix) || 'tplv-b829550vbb-resize:960:960';
  return base + uri + '~' + tpl + '.png';
}

function artistName(a) {
  return str(pick(a && a.name, a && a.nickname, a && a.user_name));
}

function albumInfo(a) {
  if (!obj(a)) return null;
  const id = str(a.id);
  const name = str(pick(a.name, a.title));
  return { id, name, cover: pick(a.url_cover, a.cover_url, a.cover) };
}

function mapSong(object) {
  if (!obj(object)) return null;
  const id = str(object.id);
  if (!id) return null;
  const info = albumInfo(object.album);
  const artists = list(object.artists).map((a) => {
    const name = artistName(a);
    if (!name) return null;
    const aid = str(a && a.id);
    return aid ? { id: aid, name } : { name };
  }).filter(Boolean);
  const out = {
    id,
    name: str(pick(object.name, object.title)) || '未知歌曲',
    artists,
    album: info && info.name ? info.name : '',
    duration: num(pick(object.duration, object.duration_ms)),
    coverUrl: '',
  };
  const img = (info && coverURL(info.cover)) || coverURL(pick(object.url_cover, object.cover_url, object.cover));
  if (img) out.coverUrl = img;
  return out;
}

function trackEntity(resource) {
  const entity = obj(resource && resource.entity) ? resource.entity : resource;
  const wrapped = obj(entity && entity.track_wrapper) && obj(entity.track_wrapper.track) ? entity.track_wrapper.track : null;
  const direct = obj(entity && entity.track) ? entity.track : null;
  return wrapped || direct || null;
}

function trackOf(body) {
  if (!obj(body)) return {};
  const seo = obj(body.seo_track) ? body.seo_track : {};
  return obj(body.track) ? body.track
    : obj(seo.track) ? seo.track
    : {};
}

// ---------------- 搜索 ----------------
const SEARCH_TYPES = { tracks: 'track', albums: 'album', artists: 'artist', playlists: 'playlist' };
const pages = new Map();

export async function search({ query = '', kind = 'tracks', offset = 0 }) {
  const text = String(query || '').trim();
  if (!text) return { [kind]: [], more: false };
  const type = SEARCH_TYPES[kind] || 'track';
  const limit = 20;
  const start = Math.max(0, Number(offset) || 0);
  const key = 'search:' + type + ':' + text;
  let page = (start === 0 || !pages.has(key))
    ? { resources: [], cursor: '0', more: true, seen: new Set(), cursors: new Set() }
    : pages.get(key);

  let guard = 0;
  while (page.resources.length < start + limit && page.more && guard++ < 12) {
    if (page.cursors.size >= 200 || page.cursors.has(page.cursor)) break;
    page.cursors.add(page.cursor);
    const body = await signed('/luna/pc/search/' + type, { q: text, cursor: page.cursor, count: '20' }, null);
    if (!Array.isArray(body.result_groups)) fail('failed', '汽水音乐搜索返回异常');
    const groups = list(body.result_groups);
    for (const resource of groups.reduce((all, g) => all.concat(list(g && g.data)), [])) {
      const object = type === 'track' ? trackEntity(resource) : (obj(resource && resource.entity) && obj(resource.entity[type]) ? resource.entity[type] : null);
      const id = object ? str(object.id) : '';
      if (id && !page.seen.has(id)) { page.seen.add(id); page.resources.push(object); }
    }
    const pagination = groups.find((g) => g && g.has_more) || groups[0];
    const next = str(pick(pagination && pagination.next_cursor, body.next_cursor, body.cursor));
    page.more = Boolean(pick(pagination && pagination.has_more, body.has_more)) && Boolean(next) && next !== page.cursor;
    page.cursor = next;
  }
  pages.set(key, page);
  const objects = page.resources.slice(start, start + limit);
  const mapped = type === 'track'
    ? objects.map(mapSong).filter(Boolean)
    : objects.map((o) => mapSimple(type, o)).filter(Boolean);
  return { [kind]: mapped, more: page.more && objects.length > 0, total: page.resources.length };
}

function mapSimple(type, o) {
  const id = str(o && o.id);
  if (!id) return null;
  const name = str(pick(o && o.name, o && o.title)) || '未命名';
  const out = { id, name };
  const img = coverURL(pick(o && o.url_cover, o && o.cover_url, o && o.cover));
  if (img) out.coverUrl = img;
  return out;
}

export async function suggest({ query = '' }) {
  const text = String(query || '').trim();
  if (!text) return [];
  try {
    const body = await getJSON(PC + '/luna/pc/sug?' + queryString({ aid: '386088', app_name: 'luna_pc', device_platform: 'windows', version_code: '30030000', q: text, sug_scene: 'main', sug_search_id: String(Date.now()) }), PC33_AGENT);
    const raw = pick(body.sugs, body.data) || body;
    const out = [];
    const walk = (node, d) => {
      if (d > 5 || out.length >= 10 || node == null) return;
      if (typeof node === 'string') { if (node.trim() && !out.includes(node.trim())) out.push(node.trim()); return; }
      if (Array.isArray(node)) { node.forEach((n) => walk(n, d + 1)); return; }
      if (!obj(node)) return;
      for (const k of ['suggestion', 'word', 'query', 'sug', 'text', 'keyword', 'title']) {
        if (typeof node[k] === 'string') { walk(node[k], d + 1); return; }
      }
    };
    walk(raw, 0);
    return out.slice(0, 10);
  } catch { return []; }
}

// ---------------- 取流 ----------------
async function webTrack(id) {
  try {
    return await getJSON(PC + '/luna/pc/track_v2?' + queryString({ track_id: id, media_type: 'track', aid: '386088', device_platform: 'web', channel: 'pc_web' }));
  } catch {
    return await getJSON(APP + '/luna/h5/seo_track?' + queryString({ track_id: id, device_platform: 'web' }));
  }
}

const QUALITY_MAP = { medium: 'standard', higher: 'high', highest: 'exhigh', standard: 'standard', high: 'high', exhigh: 'exhigh', lossless: 'lossless', hires: 'hires' };
function collectStreams(track, player, fullMS) {
  const candidates = [];
  const model = player && player.video_model != null ? player.video_model : player;
  let parsed = model;
  if (typeof model === 'string') { try { parsed = JSON.parse(model); } catch { parsed = null; } }
  if (!obj(parsed)) return candidates;
  const videos = list(pick(parsed.video_list, parsed.PlayInfoList, parsed.play_info_list));
  for (const v of videos) {
    const url = str(pick(v.main_url, v.MainPlayUrl && v.MainPlayUrl.url, v.url, v.play_url));
    if (!/^https?:\/\//i.test(url)) continue;
    const meta = obj(v.video_meta) ? v.video_meta : v;
    const rate = num(pick(meta.real_bitrate, meta.bitrate, v.bit_rate, v.Bitrate));
    const size = num(pick(meta.size, v.size, v.Size));
    const durationMs = num(pick(meta.duration, v.duration, v.duration_ms, v.Duration)) || fullMS;
    const format = str(pick(meta.vtype, v.format, v.Format, meta.codec_type)) || 'm4a';
    const gearQuality = String(v.gear_des_key || '').match(/5:([^|]+)/);
    const rawQuality = str(pick(meta.quality, v.quality, v.Quality, v.definition, gearQuality && gearQuality[1])).toLowerCase();
    let level = QUALITY_MAP[rawQuality] || '';
    if (!level) level = rate <= 128000 ? 'standard' : rate <= 192000 ? 'high' : rate <= 320000 ? 'exhigh' : 'lossless';
    candidates.push({ url, level, format: /m4a|mp4a|aac/i.test(format) ? 'm4a' : format, size, durationMs, bitRate: rate, encrypted: false });
  }
  return candidates;
}

async function streams(id) {
  const body = await webTrack(id);
  const track = trackOf(body);
  const fullMS = num(track.duration) || 0;
  const player = obj(body.track_player) ? body.track_player
    : obj(body.seo_track && body.seo_track.track_player) ? body.seo_track.track_player : {};
  let list = collectStreams(track, player, fullMS);
  // 兜底：video_model 里的 url_player_info 再取一次
  if (!list.length) {
    const address = str(player.url_player_info);
    if (address) {
      try {
        const r = await getJSON(address, BROWSER_AGENT);
        const data = obj(r.Result) || obj(r.result) || {};
        const info = obj(data.Data) || obj(data.data) || {};
        list = collectStreams(track, { video_model: pick(info.PlayInfoList, info.play_info_list) }, fullMS);
      } catch { /* 兜底失败就交给下面报错 */ }
    }
  }
  // 试听片段过滤：durationMs 明显小于完整时长且小于 ~60s 的跳过
  const usable = list.filter((s) => !(fullMS > 60000 && s.durationMs > 0 && s.durationMs < 60000));
  const pool = usable.length ? usable : list;
  if (!pool.length) fail('unavailable', '汽水音乐当前未提供可用的音频地址');
  return pool;
}

export async function stream({ id: value, quality = 'high' }) {
  const id = str(value).replace(/^qishui:/, '');
  if (!/^\d+$/.test(id)) fail('unavailable', '无效的汽水歌曲编号');
  const pool = await streams(id);
  const want = { hires: 'hires', lossless: 'lossless', high: 'high', standard: 'standard' }[quality] || quality;
  const best = pool.slice().sort((a, b) => (TIER_RANK[b.level] ?? -1) - (TIER_RANK[a.level] ?? -1) || b.bitRate - a.bitRate || b.size - a.size);
  // 在不超过目标档位的前提下取最好的；目标档位不存在时退到最接近的
  const limit = TIER_RANK[want];
  const matching = typeof limit === 'number' ? best.filter((s) => (TIER_RANK[s.level] ?? -1) <= limit) : [];
  const chosen = (matching.length ? matching : best)[0];
  const type = /flac|wav|ape/i.test(chosen.format) ? chosen.format : (chosen.format || 'm4a');
  return {
    url: chosen.url,
    type,
    quality: chosen.level,
    bitRate: chosen.bitRate,
    size: chosen.size,
  };
}

// ---------------- 歌词 ----------------
export async function lyrics({ id: value }) {
  const id = str(value).replace(/^qishui:/, '');
  const body = await webTrack(id).catch(() => null);
  if (!body) return { lrc: '', translation: '' };
  const payloads = [body.lyric, obj(body.seo_track) && body.seo_track.lyric, trackOf(body).lyric].filter(obj);
  let lrc = '';
  let translation = '';
  // KRC: [startMs,durMs]<offsetMs,durMs>字...  转 LRC 供宿主显示
  const krcToLrc = (text) => {
    if (typeof text !== 'string' || !text) return '';
    if (!/^\[\d+,\d+\]/.test(text.trim())) return /\[\d+:\d+/.test(text) ? text : '';
    const lines = [];
    for (const line of text.split(/\r\n|\r|\n/)) {
      const m = line.match(/^\[(\d+),(\d+)\](.*)$/);
      if (!m) continue;
      const ms = Number(m[1]);
      const t = Math.floor(ms / 60000) + ':' + String(Math.floor(ms / 1000) % 60).padStart(2, '0') + '.' + String(ms % 1000).padStart(3, '0');
      // 去掉逐字 <offset,dur> 标记，只留文字
      const words = m[3].replace(/<\d+,\d+,\d+>/g, '');
      lines.push('[' + t + ']' + words);
    }
    return lines.length ? lines.join('\n') : '';
  };
  for (const p of payloads) {
    if (!lrc) lrc = krcToLrc(p.content);
    const trans = obj(p.translations);
    const langs = obj(p.lang_translations);
    const cn = langs && obj(langs.CHINESE);
    const candidate = pick(trans && trans.cn, cn && cn.content);
    if (!translation) translation = krcToLrc(candidate);
  }
  return { lrc, translation };
}

// ---------------- 歌曲详情 ----------------
export async function detail(value) {
  const id = str(value).replace(/^qishui:/, '');
  const body = await webTrack(id).catch(() => null);
  if (!body) return null;
  const song = mapSong(trackOf(body));
  return song || null;
}

// ---------------- 二维码登录 ----------------
// 关键流程（对照 guowenye/qishui-api 与 libresoda 实测）：
//  1) get_qrcode 响应里的 Set-Cookie（passport_csrf_token 等）必须在后续 check 轮询时带上，
//     否则护照服务不认这次扫码会话，确认后也不会下发登录态。
//  2) confirm 后登录态通常不在响应体里：要么在 check 响应的 Set-Cookie，要么给 redirect_url
//     需要再请求一次让服务端下发 cookie。两种情况都要处理。
//  3) error_code=7 是限流，要冷却后继续，不能判失败；2046 是二次验证，要明确提示用户。
let flow = null; // { token, cookieHeader, expiresAt, created, lastDiag, confirmMisses }

// 诊断日志走宿主 console.log → server.mjs 会同步镜像到 %TEMP%\ypm-probe.log
function qdiag(msg) {
  try { console.log('[qishui-login] ' + msg); } catch { /* 忽略 */ }
}

// 参考 guowenye/qishui-api：undici 可能把多条 Set-Cookie 合并，
// 必须同时用 getSetCookie() 与正则从原始串里捞 sessionid。
function setCookies(headers) {
  const jar = {};
  let lines = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  if (!lines.length) {
    const raw = headers.get('set-cookie');
    if (raw) lines = [raw];
  }
  for (const line of lines) {
    const first = String(line).split(';')[0];
    const i = first.indexOf('=');
    if (i > 0) jar[first.slice(0, i).trim()] = first.slice(i + 1).trim();
  }
  return jar;
}

function sessionIdFromSetCookie(headers) {
  const chunks = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  const raw = chunks.length ? chunks.join('; ') : str(headers.get('set-cookie'));
  const match = raw.match(/(?:^|[;,\s]*)sessionid(?:_ss)?=([^;,\s]+)/i);
  return match ? decodeURIComponent(match[1]) : '';
}

function cookieHeaderOf(jar) {
  return Object.keys(jar).map((k) => k + '=' + jar[k]).join('; ');
}

function sessionIdFrom(jar) {
  // 汽水/抖音的登录态可能是 sessionid 或 sessionid_ss，二者取其一即可
  return str(pick(jar.sessionid, jar.sessionid_ss, jar.sid));
}

export async function qrStart() {
  const q = {
    aid: '386088', passport_jssdk_version: '2.4.13', passport_jssdk_type: 'normal',
    is_from_ttaccountsdk: '1', next: 'https://api.qishui.com',
    need_logo: 'false', need_short_url: 'false', is_new_login: '1',
    iid: '27960026095955', version_code: '30020100',
  };
  const response = await fetch(PC + '/passport/web/get_qrcode/?' + queryString(q), {
    headers: { 'User-Agent': BROWSER_AGENT, Accept: 'application/json', Referer: 'https://api.qishui.com/' },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) fail('failed', '汽水音乐未返回登录二维码，请稍后重试（HTTP ' + response.status + '）');
  const body = await response.json().catch(() => ({}));
  const data = obj(body.data) ? body.data : body;
  let token = str(data.token);
  if (!token) fail('failed', '汽水音乐未返回登录二维码，请稍后重试');

  // 服务端下发的 qrcode_index_url（sdk-next）自 2026-09 起指向 404 页面，
  // 直接用它当二维码内容会让抖音/汽水 App 扫码显示 404。
  // 正确做法（Mineradio / DSH Music 等一致）：从 index_url 抽出 token，
  // 自己拼官方 PC 扫码路由 scan_login —— 这个路由当前可用（实测 HTTP 200）。
  const indexUrl = str(data.qrcode_index_url || data.qrcode_index || data.qr_url);
  if (indexUrl) {
    try {
      token = str(new URL(indexUrl).searchParams.get('token')) || token;
    } catch { /* 解析失败则沿用 data.token */ }
  }
  const computerName = 'YPM-' + Math.random().toString(36).slice(2, 10).toUpperCase();
  const scanUrl = 'https://bff-pc.qishui.com/light/invoke/scan_login?'
    + 'token=' + encodeURIComponent(token)
    + '&os=windows&computer_name=' + encodeURIComponent(computerName);
  qdiag('二维码链接(scan_login): ' + scanUrl.slice(0, 160) + ' token=' + token.slice(0, 12) + '...');

  // 保存创建码时下发的 cookie，轮询必须带回（参考实现一致）
  const cookieHeader = cookieHeaderOf(setCookies(response.headers));
  flow = { token, cookieHeader, expiresAt: Date.now() + 180000, created: Date.now(), lastDiag: '', confirmRetries: 0 };
  return { token, qr: scanUrl, expiresAt: flow.expiresAt };
}

function cookieJar(text) {
  const jar = {};
  for (const part of String(text || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) jar[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return jar;
}

// 有些实现 confirm 后只给 redirect_url，需要真正请求一次让 Set-Cookie 落到响应头。
// 用 redirect:'follow' 让 undici 自动跟随整条 302 链并合并各跳的 Set-Cookie。
async function cookiesFromRedirect(url, baseJar) {
  const jar = {};
  if (!/^https?:\/\//i.test(String(url || ''))) return jar;
  qdiag('跟随 redirect_url: ' + String(url).slice(0, 120));
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': BROWSER_AGENT, Cookie: cookieHeaderOf(baseJar), Referer: 'https://api.qishui.com/' },
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    });
    Object.assign(jar, setCookies(response.headers));
    const sid = sessionIdFromSetCookie(response.headers);
    if (sid) jar.sessionid = sid;
    qdiag('redirect 后 cookie 字段: ' + Object.keys(jar).join(',') + ' sid=' + (sid ? '有' : '无'));
  } catch (e) {
    qdiag('redirect 失败: ' + (e && e.message ? e.message : String(e)));
  }
  return jar;
}

export async function qrCheck(token) {
  if (!flow || flow.token !== token) return { status: 'expired' };
  if (Date.now() >= flow.expiresAt) { flow = null; return { status: 'expired' }; }
  const q = {
    aid: '386088', passport_jssdk_version: '2.4.13', passport_jssdk_type: 'normal',
    is_from_ttaccountsdk: '1', iid: '27960026095955', version_code: '30020100',
  };
  const form = new URLSearchParams({
    token, need_logo: 'false', need_short_url: 'false', is_frontier: 'true',
    is_new_login: '1', next: 'https://api.qishui.com',
  });
  const headers = {
    'User-Agent': BROWSER_AGENT,
    'Content-Type': 'application/x-www-form-urlencoded',
    Referer: 'https://api.qishui.com/',
  };
  if (flow.cookieHeader) headers.Cookie = flow.cookieHeader;
  const response = await fetch(PC + '/passport/web/check_qrconnect/?' + queryString(q), {
    method: 'POST', headers, body: form.toString(), signal: AbortSignal.timeout(15000),
  });
  const rawCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie().join('; ') : str(response.headers.get('set-cookie'));
  if (!response.ok) fail('failed', '汽水音乐登录检查失败（HTTP ' + response.status + '）');
  const body = await response.json().catch(() => ({}));
  const data = obj(body.data) ? body.data : body;
  const error = Math.trunc(num(pick(data.error_code, body.error_code, body.status_code)));
  const status = str(pick(data.status, data.qr_status, body.status)).toLowerCase();
  const sidInHeader = sessionIdFromSetCookie(response.headers);
  // 只在状态变化时记日志，避免两分钟刷屏；确认相关一定记
  const diag = 'status=' + status + ' error=' + error + ' sidHeader=' + (sidInHeader ? '有' : '无')
    + ' redirect=' + (str(pick(data.redirect_url, body.redirect_url)) ? '有' : '无')
    + ' bodyKeys=' + Object.keys(data).join('|');
  if (diag !== flow.lastDiag) { qdiag(diag); flow.lastDiag = diag; }
  if (error === 7) return { status: 'waiting' }; // 限流：冷却后继续轮询
  if (error === 2046) return { status: 'needVerify' }; // 二次验证：提示用户去手机端完成
  if (['expired', 'cancelled', 'canceled', 'timeout', '-1', '2'].includes(status) || error === 2 || error === 10001) {
    flow = null;
    return { status: 'expired' };
  }

  // ---- 收集登录态 ----
  // 注意：确认后服务端可能给 status='3'/confirmed，也可能只给 redirect_url / Set-Cookie，
  // 所以只要这三样里出现任意登录态线索就进入收集，不再死等某个固定 status。
  const baseJar = Object.assign({}, cookieJar(flow.cookieHeader));
  Object.assign(baseJar, setCookies(response.headers));
  if (sidInHeader) baseJar.sessionid = sidInHeader;
  const inlineCookie = str(pick(data.session_cookie, data.cookie, body.session_cookie, body.cookie));
  if (inlineCookie) Object.assign(baseJar, cookieJar(inlineCookie));
  const inlineSid = str(pick(data.sessionid, data.session_id, data.sid, body.sessionid, body.session_id,
    data.auth && data.auth.sessionid, body.auth && body.auth.sessionid));
  if (inlineSid) baseJar.sessionid = inlineSid;
  const redirectUrl = str(pick(data.redirect_url, body.redirect_url, data.next, body.next));
  const confirmed = ['confirmed', '3', 'success', 'confirm'].includes(status);
  const hasLoginClue = Boolean(sidInHeader || inlineSid || inlineCookie || redirectUrl);
  if (!confirmed && !hasLoginClue) {
    if (['1', 'scanned', 'scaned'].includes(status)) return { status: 'scanned' };
    return { status: 'waiting' };
  }
  qdiag('进入登录态收集: confirmed=' + confirmed + ' 线索=' + (hasLoginClue ? '有' : '无'));
  if (redirectUrl && !sessionIdFrom(baseJar)) Object.assign(baseJar, await cookiesFromRedirect(redirectUrl, baseJar));
  let sessionId = sessionIdFrom(baseJar);
  // confirm 已到、但 cookie 偶尔晚一拍：再请求同一个 check 端点 2 次拿 Set-Cookie（不换 token）
  if (!sessionId && confirmed && flow.confirmRetries < 2) {
    flow.confirmRetries = (flow.confirmRetries || 0) + 1;
    qdiag('确认后暂未拿到 sessionid，第 ' + flow.confirmRetries + ' 次复查');
    try {
      const again = await fetch(PC + '/passport/web/check_qrconnect/?' + queryString(q), {
        method: 'POST', headers, body: form.toString(), signal: AbortSignal.timeout(15000),
      });
      Object.assign(baseJar, setCookies(again.headers));
      const sidAgain = sessionIdFromSetCookie(again.headers);
      if (sidAgain) baseJar.sessionid = sidAgain;
      const againBody = await again.json().catch(() => ({}));
      const ad = obj(againBody.data) ? againBody.data : againBody;
      const sidBody = str(pick(ad.sessionid, ad.session_id, ad.auth && ad.auth.sessionid, ad.cookie));
      if (sidBody && sidBody.indexOf('=') < 0) baseJar.sessionid = sidBody;
      else if (sidBody) Object.assign(baseJar, cookieJar(sidBody));
      sessionId = sessionIdFrom(baseJar);
    } catch { /* 复查失败走下面的提示 */ }
  }
  if (!sessionId) {
    qdiag('确认后仍无 sessionid，rawCookies=' + String(rawCookies).slice(0, 200));
    fail('loginState', '已确认登录，但汽水音乐没有返回登录态。请在手机上完成安全验证后重试，或改用控制台里的「Cookie 登录」。');
  }
  qdiag('登录成功，sessionid=' + String(sessionId).slice(0, 8) + '...');
  const cookie = cookieHeaderOf(baseJar);
  // 先落地会话，再拉昵称（拉昵称要用新 cookie，signed() 读的正是 session）
  session = { sessionId, cookie, nickname: '汽水音乐用户', updatedAt: Date.now() };
  try {
    const profile = await signed('/luna/pc/user/profile', {}, null);
    const u = obj(profile.user) ? profile.user : (obj(profile.data) && obj(profile.data.user) ? profile.data.user : profile);
    const nickname = str(pick(u && u.nickname, u && u.name));
    if (nickname) session.nickname = nickname;
  } catch { /* 昵称拿不到不影响登录 */ }
  saveSession();
  flow = null;
  return { status: 'confirmed', account: currentAccount() };
}

export function qrCancel() {
  flow = null;
}

// 手动 Cookie 登录（二维码失败时的备选）
export async function loginWithCookie(cookieText) {
  const cookie = String(cookieText || '').trim();
  if (!cookie) fail('signIn', '请先填入 Cookie');
  const jar = cookieJar(cookie);
  const sessionId = str(pick(jar.sessionid, jar.sessionid_ss));
  if (!sessionId) fail('signIn', 'Cookie 中缺少 sessionid，请重新复制');
  session = { sessionId, cookie, nickname: '汽水音乐用户', updatedAt: Date.now() };
  saveSession();
  // 验证并取昵称
  try {
    const profile = await signed('/luna/pc/user/profile', {}, null);
    const u = obj(profile.user) ? profile.user : (obj(profile.data) && obj(profile.data.user) ? profile.data.user : profile);
    const nickname = str(pick(u && u.nickname, u && u.name));
    if (nickname) { session.nickname = nickname; saveSession(); }
  } catch { /* 保留手工登录 */ }
  return currentAccount();
}
