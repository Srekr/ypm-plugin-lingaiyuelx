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
  QR_DEVICE_FILE = path.join(dataDir, 'qishui-device.json');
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
    id: session.userId || session.sessionId,
    name: nickname,
    nickname,
    imageUrl: session.avatar || '',
    avatar: session.avatar || '',
    provider: 'qishui',
  };
}

/**
 * 拉取并持久化当前账号的昵称/头像。
 * 正确端点是 /luna/pc/me（返回 my_info.nickname 等），不是 /luna/pc/user/profile。
 * 宿主 UI 读 { name, imageUrl }，缺头像就会显示空白头像。
 */
export async function refreshProfile() {
  if (!loggedIn()) return currentAccount();
  // 头像 URL 带签名、约两天过期；十分钟内的资料直接复用，避免频繁打签名接口
  if (session.profileAt && Date.now() - session.profileAt < 10 * 60 * 1000) return currentAccount();
  let profile;
  try { profile = await signed('/luna/pc/me', {}, null); }
  catch { return currentAccount(); }
  const u = pick(profile.my_info, profile.user, profile.data && profile.data.my_info, profile.data && profile.data.user, profile);
  if (!obj(u)) return currentAccount();
  const nickname = str(pick(u.nickname, u.name, u.user_name));
  // 真实头像在 larger_avatar_url / medium_avatar_url / avatar_url 的 urls[0] 里
  const thumb = [u.larger_avatar_url, u.medium_avatar_url, u.avatar_url, u.avatar_thumb].find((v) => {
    if (typeof v === 'string') return Boolean(v);
    if (!obj(v)) return false;
    return (Array.isArray(v.urls) && typeof v.urls[0] === 'string') || (Array.isArray(v.url_list) && typeof v.url_list[0] === 'string');
  });
  const urls = obj(thumb) ? (list(thumb.urls || thumb.url_list)) : [];
  const avatar = str(urls[0] || (typeof thumb === 'string' ? thumb : '') || pick(u.avatar, u.avatar_url, u.head_url, u.headimgurl, u.image_url, u.portrait));
  let changed = false;
  if (nickname && nickname !== session.nickname) { session.nickname = nickname; changed = true; }
  if (avatar && avatar !== session.avatar) { session.avatar = avatar; changed = true; }
  const uid = str(u.id);
  if (uid && uid !== session.userId) { session.userId = uid; changed = true; }
  session.profileAt = Date.now();
  if (changed) saveSession();
  return currentAccount();
}

export function clearSession() {
  session = null;
  saveSession();
}

// ---------------- 扫码登录设备身份（对齐 libresoda / Meting-API）----------------
// 护照服务按 device_id 做风控：每次二维码都换随机设备会被判异常，扫码后一路 error_code=7。
// 因此 device_id(16位数字) / install_id(15位数字) 必须持久化复用。
let QR_DEVICE_FILE = '';
let qrDevice = null;

function digits(len) {
  let out = '';
  while (out.length < len) {
    const b = randomBytes(Math.ceil(len / 2));
    for (const byte of b) {
      // 0-9，避免前导 0
      out += String(byte % 10);
      if (out.length >= len) break;
    }
  }
  return out;
}

function loadOrCreateDevice() {
  if (qrDevice) return qrDevice;
  if (QR_DEVICE_FILE && existsSync(QR_DEVICE_FILE)) {
    try {
      const d = JSON.parse(readFileSync(QR_DEVICE_FILE, 'utf8'));
      if (d && /^\d{16}$/.test(d.device_id) && /^\d{15}$/.test(d.install_id)) {
        qrDevice = d;
        return qrDevice;
      }
    } catch { /* 重新生成 */ }
  }
  qrDevice = { device_id: digits(16), install_id: digits(15) };
  if (QR_DEVICE_FILE) {
    try { writeFileSync(QR_DEVICE_FILE, JSON.stringify(qrDevice), 'utf8'); } catch { /* 忽略 */ }
  }
  return qrDevice;
}

function randomBizTraceId() {
  return randomBytes(4).toString('hex'); // 8 hex
}

function randomMsToken() {
  // 88 字节 base64url 无填充 + '=='（对齐 Meting-API）
  return randomBytes(88).toString('base64url') + '==';
}

function randomUuid() {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
}

// 护照请求的完整公共参数（对齐 libresoda common_params）
function passportCommonParams(sessionObj, bizTraceId) {
  const dev = loadOrCreateDevice();
  return {
    passport_jssdk_version: '2.4.13',
    passport_jssdk_type: 'normal',
    is_from_ttaccountsdk: '1',
    aid: '386088',
    language: 'zh',
    account_sdk_source: 'web',
    p_js_v: '2.4.13',
    p_js_t: 'pro',
    p_zt: '3.3.5',
    p_ver: '1.0.29',
    request_host: 'app%3A%2F%2Fresources',
    p_bd: '1.0.0.41',
    is_new_login: '1',
    is_from_iesaccountsaas: '1',
    device_platform: 'PC',
    version_code: '3.5.2',
    account_sdk_source_info: '00',
    biz_trace_id: bizTraceId,
    device_id: dev.device_id,
    install_id: dev.install_id,
    did: dev.device_id,
    iid: dev.install_id,
    msToken: sessionObj.msToken,
  };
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
  if (typeof cover === 'string') return normalizeImageURL(cover);
  const c = obj(cover) ? cover : {};
  const uri = str(pick(c.uri, c.url));
  if (!uri) return '';
  if (/^https?:\/\//i.test(uri)) return normalizeImageURL(uri);
  const urls = list(pick(c.urls, c.url_list));
  const base = str(urls[0]) || 'https://p3-luna.douyinpic.com/img/';
  const tpl = str(c.template_prefix) || 'tplv-b829550vbb';
  return normalizeImageURL(base + uri + '~' + tpl + '.png');
}

/** 抖音图片 URL 规范化：宿主图片下载器对 `~tplv-xxx.png` 返回 400，
 *  必须带 resize 参数且以 `.image` 结尾（实测 `~tplv-xxx-resize:960:960.image` = 200）。
 *  头像走的是另一套 URL（aweme-avatar），本来就能显示，这里不动它。 */
function normalizeImageURL(url) {
  const u = str(url);
  if (!u || !/^https?:\/\//i.test(u)) return '';
  if (!/douyinpic\.com\/img\//i.test(u)) return u; // 头像/其他域名保持原样
  // 已经是 resize + .image 的正确格式
  if (/~tplv-[^~]*-resize:[^~]*\.image$/i.test(u)) return u;
  // 拆掉已有的 tplv 后缀，重新拼标准格式
  const at = u.indexOf('~tplv-');
  const base = at > 0 ? u.slice(0, at) : u;
  return base + '~tplv-b829550vbb-resize:960:960.image';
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
  // 关键：登录态 signed('/luna/pc/track_v2') 才返回完整音频（实测 durationMs=完整时长），
  // 游客 webTrack 只给 ~30s 试听片段。已登录时优先用签名流，web 流作为兜底/补充。
  let fullBody = null;
  let fullMS = 0;
  if (loggedIn()) {
    try {
      fullBody = await signed('/luna/pc/track_v2', {}, {
        track_id: id, media_type: 'track', queue_type: 'favorite_track_playlist', scene_name: 'library',
      });
      fullMS = num(trackOf(fullBody).duration) || 0;
    } catch (e) { qdiag('stream signed track_v2 失败 id=' + id + ' err=' + (e && e.message || e)); fullBody = null; /* 签名失败退回 web */ }
  }

  const webBody = fullBody || await webTrack(id).catch(() => null);
  const track = trackOf(webBody || {});
  if (!fullMS) fullMS = num(track.duration) || 0;
  let list = [];
  if (fullBody) {
    const player = obj(fullBody.track_player) ? fullBody.track_player
      : obj(fullBody.seo_track && fullBody.seo_track.track_player) ? fullBody.seo_track.track_player : {};
    list = collectStreams(track, player, fullMS);
    qdiag('stream signed OK id=' + id + ' fullMS=' + fullMS + ' playerKeys=' + Object.keys(player).join(',') + ' list=' + list.length + ' trackDuration=' + num(track.duration));
  }
  // 兜底：video_model 里的 url_player_info 再取一次
  if (!list.length && webBody) {
    const player = obj(webBody.track_player) ? webBody.track_player
      : obj(webBody.seo_track && webBody.seo_track.track_player) ? webBody.seo_track.track_player : {};
    list = collectStreams(track, player, fullMS);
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

// ---------------- 账号歌单 / 收藏 ----------------
// 接口（对照 guowenye/qishui-api e409c10，已实测带登录 cookie + 签名可用）：
//   歌单列表 GET  /luna/pc/me/playlist        → playlists[] + total_num
//   歌单详情 POST /luna/playlist/detail        → media_resources[].entity.track_wrapper.track + next_cursor
// 「我喜欢的音乐」就是列表里 title 为「我喜欢的音乐」的那个歌单，没有单独端点。
// 分页游标是不透明串，原样回传，不能当行号。

function mapPlaylist(p) {
  if (!obj(p)) return null;
  const id = str(p.id);
  if (!id) return null;
  const count = num(pick(p.count_tracks, p.track_count, p.song_count));
  const out = {
    id,
    name: str(pick(p.title, p.name)) || '未命名歌单',
    count: count > 0 ? count : 0,
    coverUrl: coverURL(pick(p.url_cover, p.cover_url, p.cover)),
    description: str(pick(p.description, p.intro)),
    type: num(pick(p.type, p.playlist_type)),
  };
  return out;
}

/** 当前账号的歌单列表（含「我喜欢的音乐」） */
export async function playlists() {
  if (!loggedIn()) fail('signIn', '请先登录汽水音乐');
  const body = await signed('/luna/pc/me/playlist', { aid: '386088' }, null);
  const raw = list(pick(body.playlists, body.data && body.data.playlists));
  const out = raw.map(mapPlaylist).filter(Boolean);
  if (!out.length && raw.length) fail('failed', '汽水音乐歌单返回异常');
  return out;
}

/** 定位「我喜欢的音乐」歌单 id；找不到就退回列表第一个 */
export async function likedPlaylistId() {
  const list = await playlists();
  const fav = list.find((p) => /我喜欢的音乐|我喜欢|favorite/i.test(p.name));
  return fav ? fav.id : (list[0] && list[0].id) || '';
}

/**
 * 歌单曲目。cursor 为空取第一页；返回 { tracks, more, cursor, playlist }。
 * 用传入的 playlistType（列表 mapPlaylist 里的 type），缺省 0。
 */
export async function playlistTracks({ id, cursor = '', count = 20, playlistType = 0 } = {}) {
  const pid = str(id).replace(/^qishui:/, '');
  if (!pid) fail('unavailable', '无效的汽水歌单编号');
  if (!loggedIn()) fail('signIn', '请先登录汽水音乐');
  const payload = { playlist_id: pid, playlist_type: num(playlistType) || 0, count: num(count) || 20, cursor: str(cursor) };
  const body = await signed('/luna/playlist/detail', { aid: '386088' }, payload);
  const media = list(pick(body.media_resources, body.data && body.data.media_resources));
  const tracks = [];
  for (const r of media) {
    const song = trackEntity(r && r.entity ? r.entity : r);
    const mapped = mapSong(song);
    if (mapped) tracks.push(mapped);
  }
  const next = str(body.next_cursor);
  return { tracks, more: Boolean(next) && next !== cursor && tracks.length > 0, cursor: next, playlist: mapPlaylist(body.playlist) || null };
}

/** 我喜欢的音乐（宿主音乐库 liked 走这里） */
export async function liked({ offset = 0 } = {}) {
  const start = Math.max(0, num(offset));
  const pid = await likedPlaylistId();
  if (!pid) return { tracks: [], more: false };
  // 游标分页：offset 当作要跳过的条数，按页累计（每页 20）
  let cursor = '';
  let skipped = 0;
  const acc = [];
  for (let guard = 0; guard < 20; guard++) {
    const page = await playlistTracks({ id: pid, cursor, count: 20 });
    const batch = page.tracks || [];
    if (skipped + batch.length <= start) {
      skipped += batch.length;
    } else {
      acc.push(...batch.slice(Math.max(0, start - skipped)));
    }
    if (acc.length >= 20) return { tracks: acc.slice(0, 20), more: true };
    if (!page.more) break;
    cursor = page.cursor;
  }
  return { tracks: acc.slice(0, 20), more: false };
}

// ---------------- 听歌模式（场景模式）----------------
// 参考 libresoda feed.rs（2026-09 真机抓包）：
//   POST /luna/pc/feed/mode        → feed_mode_block[].feed_mode[]（45 个场景）
//   POST /luna/pc/discover/mix     → inner_block[].resources[].entity.playlist（场景内容）
// 两者都需要登录 Cookie + 应用级签名，所以走这个已签名的桥。
export async function feedModes() {
  if (!loggedIn()) fail('signIn', '请先登录汽水音乐');
  const body = await signed('/luna/pc/feed/mode', {}, {});
  const modes = [];
  const groups = [];
  for (const block of list(body.feed_mode_block)) {
    if (!obj(block)) continue;
    const group = str(pick(block.title, block.type)) || '听歌模式';
    let count = 0;
    for (const m of list(block.feed_mode)) {
      if (!obj(m)) continue;
      const sm = obj(m.entity) ? m.entity.feed_scene_mode : null;
      const name = str(m.text);
      if (!name) continue;
      modes.push({
        name,
        type: str(m.type),
        group,
        sceneModeId: num(sm && sm.scene_mode_id),
        subQueueType: str(sm && sm.sub_queue_type),
        coverUrl: coverURL(m.url_info),
        description: str(m.cutover_toast),
      });
      count++;
    }
    if (count) groups.push({ title: group, count });
  }
  return { modes, groups };
}

/** 场景内容流：返回该场景下的歌单卡片，支持不透明游标翻页 */
export async function discoverMix({ blockType = 'scene_mode', subChannelId = 0, cursor = '', count = 20 } = {}) {
  if (!loggedIn()) fail('signIn', '请先登录汽水音乐');
  const payload = {
    block_type: str(blockType) || 'scene_mode',
    sub_channel_id: num(subChannelId),
    exposure_radio_list: [],
  };
  if (cursor) payload.cursor = str(cursor);
  if (count) payload.count = num(count);
  const body = await signed('/luna/pc/discover/mix', {}, payload);
  const playlists = [];
  for (const block of list(body.inner_block)) {
    for (const resource of list(block && block.resources)) {
      const p = obj(resource && resource.entity) ? resource.entity.playlist : null;
      const id = obj(p) ? str(p.id) : '';
      if (!id) continue;
      playlists.push({
        id,
        name: str(pick(p.public_title, p.title)) || '未命名歌单',
        count: num(p.count_tracks),
        coverUrl: coverURL(p.url_cover),
        description: str(p.desc),
        type: num(p.type),
      });
    }
  }
  return { playlists, more: Boolean(body.has_more), cursor: str(body.next_cursor) };
}

/** 听歌模式的场景歌曲流：点场景后直接连续播放的真实曲目（对齐 SodaM 的 song-tab）。
 *  sceneModeId 来自 feedModes()；subQueueType 作为 preference_mode 兜底。
 *  首屏 is_first_request=true，翻页靠 cursor + played_media。 */
export async function sceneTracks({ sceneModeId = 0, subQueueType = '', cursor = '', played = [], first = false } = {}) {
  if (!loggedIn()) fail('signIn', '请先登录汽水音乐');
  const payload = {
    played_media: Array.isArray(played) ? played : [],
    did_first_use_time: Math.floor(Date.now() / 1000),
    is_first_request: Boolean(first) || !cursor,
    is_did_first_request: Boolean(first) || !cursor,
    feed_counts: { mix_session_count: first || !cursor ? 0 : 1 },
  };
  if (num(sceneModeId) > 0) payload.feed_preference = { scene_mode_id: num(sceneModeId) };
  else if (str(subQueueType) && str(subQueueType) !== 'default') payload.feed_preference = { preference_mode: str(subQueueType) };
  if (cursor) payload.cursor = str(cursor);
  const body = await signed('/luna/pc/feed/song-tab', {}, payload);
  const tracks = [];
  const seen = new Set();
  for (const resource of list(body.items)) {
    const t = trackEntity(resource);
    if (!t) continue;
    const song = mapSong(t);
    if (!song || seen.has(song.id)) continue;
    seen.add(song.id);
    tracks.push(song);
  }
  return {
    tracks,
    more: body.has_more === undefined ? true : Boolean(body.has_more),
    cursor: str(pick(body.next_cursor, body.cursor)),
  };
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

// 对齐 libresoda create_qr：完整公共参数 + passport 头 + 持久设备身份。
// 关键：二维码内容必须是服务端下发的 qrcode_index_url 原样。浏览器打开它显示 404
// 是网页行为，与 App 扫码无关；改写 scan_login 虽能在浏览器打开，但手机确认后
// 服务端永远停在 scanned（libresoda 实测踩过，勿再改回）。
export async function qrStart() {
  // 防重入：若上一个码还有效且刚生成（<3 秒），直接复用，避免重复点登录
  // 或前端异常刷新时不断生成新码、把正在轮询的 flow 冲掉（表现为每秒一个码）。
  if (flow && flow.token && Date.now() < flow.expiresAt && Date.now() - flow.created < 3000) {
    return { token: flow.token, qr: flow.qr, expiresAt: flow.expiresAt };
  }
  const bizTraceId = randomBizTraceId();
  const msToken = randomMsToken();
  const verifyPortraitId = randomUuid() + '.login';
  const params = passportCommonParams({ msToken }, bizTraceId);
  Object.assign(params, {
    next: PC, need_logo: 'false', need_short_url: 'false', is_new_login: '1',
  });
  const headers = {
    'User-Agent': PC_AGENT,
    'Accept': 'application/json, text/javascript',
    'x-tt-passport-verify-portrait': verifyPortraitId,
    'x-tt-passport-trace-id': bizTraceId,
  };
  const response = await fetch(PC + '/passport/web/get_qrcode/?' + queryString(params), {
    headers,
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) fail('failed', '汽水音乐未返回登录二维码，请稍后重试（HTTP ' + response.status + '）');
  const body = await response.json().catch(() => ({}));
  const data = obj(body.data) ? body.data : body;
  const token = str(data.token);
  if (!token) fail('failed', '汽水音乐未返回登录二维码，请稍后重试');
  // 二维码内容 = qrcode_index_url 原样（去掉两端空白，不做任何改写）
  const scanUrl = str(data.qrcode_index_url || '').trim();
  if (!scanUrl) fail('failed', '汽水音乐未返回二维码地址');
  const cookieHeader = cookieHeaderOf(setCookies(response.headers));
  const isFrontier = data.is_frontier === true;
  qdiag('二维码(index_url原样): ' + scanUrl.slice(0, 130) + ' token=' + token.slice(0, 12) + '... is_frontier=' + isFrontier);
  flow = {
    token, qr: scanUrl, cookieHeader, msToken, verifyPortraitId, isFrontier,
    expiresAt: Date.now() + 180000, created: Date.now(), lastDiag: '', confirmRetries: 0, lastCheckAt: 0,
  };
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
  // 服务端限流冷却：5 秒内直接返回上次的等待状态，不再打服务端（对齐 libresoda）
  const now = Date.now();
  if (flow.cooldownUntil && now < flow.cooldownUntil) return { status: 'waiting' };
  if (now - (flow.lastCheckAt || 0) < 2500) return { status: 'waiting' }; // 最小轮询间隔
  flow.lastCheckAt = now;

  const bizTraceId = randomBizTraceId();
  const q = passportCommonParams(flow, bizTraceId);
  const form = new URLSearchParams({
    need_logo: 'false', need_short_url: 'false',
    is_frontier: flow.isFrontier ? 'true' : 'false', // 原样回传，不硬编码
    token, is_new_login: '1', next: PC,
  });
  const bodyStr = form.toString();
  const headers = {
    'User-Agent': PC_AGENT,
    'Accept': 'application/json, text/javascript',
    'Content-Type': 'application/x-www-form-urlencoded',
    'x-tt-passport-verify-portrait': flow.verifyPortraitId,
    'x-tt-passport-trace-id': bizTraceId,
    'x-ss-stub': createHash('md5').update(bodyStr).digest('hex').toUpperCase(),
  };
  if (flow.cookieHeader) headers.Cookie = flow.cookieHeader;
  const response = await fetch(PC + '/passport/web/check_qrconnect/?' + queryString(q), {
    method: 'POST', headers, body: bodyStr, signal: AbortSignal.timeout(15000),
  });
  const rawCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie().join('; ') : str(response.headers.get('set-cookie'));
  if (!response.ok) fail('failed', '汽水音乐登录检查失败（HTTP ' + response.status + '）');
  const payload = await response.json().catch(() => ({}));
  const data = obj(payload.data) ? payload.data : payload;
  const error = Math.trunc(num(pick(data.error_code, payload.error_code, payload.status_code)));
  const status = str(pick(data.status, data.qr_status, payload.status)).toLowerCase();

  // 累积本次响应里的 cookie（get_qrcode 的 + check 的 + 响应体里的 sessionid）
  const baseJar = Object.assign({}, cookieJar(flow.cookieHeader));
  Object.assign(baseJar, setCookies(response.headers));
  const sidInHeader = sessionIdFromSetCookie(response.headers);
  if (sidInHeader) baseJar.sessionid = sidInHeader;
  const inlineCookie = str(pick(data.session_cookie, data.cookie, payload.session_cookie, payload.cookie));
  if (inlineCookie) Object.assign(baseJar, cookieJar(inlineCookie));
  const inlineSid = str(pick(data.sessionid, data.session_id, data.sid, payload.sessionid, payload.session_id,
    data.auth && data.auth.sessionid, payload.auth && payload.auth.sessionid));
  if (inlineSid && inlineSid.indexOf('=') < 0) baseJar.sessionid = inlineSid;
  else if (inlineSid) Object.assign(baseJar, cookieJar(inlineSid));
  flow.cookieHeader = cookieHeaderOf(baseJar); // 回写，供后续复查/redirect 使用

  // 只在状态变化时记日志，避免刷屏；确认相关一定记
  const diag = 'status=' + status + ' error=' + error + ' sidHeader=' + (sidInHeader ? '有' : '无')
    + ' sidBody=' + (inlineSid ? '有' : '无')
    + ' redirect=' + (str(pick(data.redirect_url, payload.redirect_url)) ? '有' : '无')
    + ' bodyKeys=' + Object.keys(data).join('|');
  if (diag !== flow.lastDiag) { qdiag(diag); flow.lastDiag = diag; }

  if (error === 7) { flow.cooldownUntil = Date.now() + 5000; return { status: 'waiting' }; } // 限流：5s 冷却
  if (error === 2046) return { status: 'needVerify' }; // 二次验证：提示用户去手机端完成
  if (error === 2 || error === 10001 || ['expired', 'cancelled', 'canceled', 'timeout', '-1', '2'].includes(status)) {
    flow = null;
    return { status: 'expired' };
  }

  // is_confirmed（对齐 libresoda）：status∈3/confirmed/success 或 logged_in 或 有 session_cookie
  const confirmed = ['3', 'confirmed', 'success'].includes(status)
    || data.logged_in === true || payload.logged_in === true
    || data.session_cookie !== undefined || payload.session_cookie !== undefined;
  const hasLoginClue = Boolean(sidInHeader || inlineSid || inlineCookie);
  if (!confirmed && !hasLoginClue) {
    if (['1', 'scanned', 'scaned'].includes(status)) return { status: 'scanned' };
    return { status: 'waiting' };
  }
  qdiag('进入登录态收集: confirmed=' + confirmed + ' 线索=' + (hasLoginClue ? '有' : '无'));

  // 确认后跟一跳 redirect_url 把签名页会话里的 cookie 引出来
  const redirectUrl = str(pick(data.redirect_url, payload.redirect_url, data.next, payload.next));
  if (redirectUrl && !sessionIdFrom(baseJar)) Object.assign(baseJar, await cookiesFromRedirect(redirectUrl, baseJar));
  let sessionId = sessionIdFrom(baseJar);
  // confirm 已到、但 cookie 偶尔晚一拍：再请求同一个 check 端点 2 次拿 Set-Cookie（不换 token）
  if (!sessionId && confirmed && flow.confirmRetries < 2) {
    flow.confirmRetries = (flow.confirmRetries || 0) + 1;
    qdiag('确认后暂未拿到 sessionid，第 ' + flow.confirmRetries + ' 次复查');
    try {
      const b2 = randomBizTraceId();
      const q2 = passportCommonParams(flow, b2);
      const h2 = Object.assign({}, headers, {
        'x-tt-passport-trace-id': b2,
        'x-ss-stub': createHash('md5').update(bodyStr).digest('hex').toUpperCase(),
      });
      const again = await fetch(PC + '/passport/web/check_qrconnect/?' + queryString(q2), {
        method: 'POST', headers: h2, body: bodyStr, signal: AbortSignal.timeout(15000),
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
  // 先落地会话，再用新 cookie 拉账号资料（signed() 读的正是 session）
  session = { sessionId, cookie, nickname: '汽水音乐用户', updatedAt: Date.now() };
  saveSession();
  await refreshProfile();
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
  // 用真实账号接口校验登录态并取昵称/头像
  await refreshProfile();
  return currentAccount();
}
