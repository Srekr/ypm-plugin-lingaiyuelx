// 多音源播放器插件：网易云 + QQ 音乐共用一个入口，id 用「provider:原始id」区分。
// 宿主只把 id 原样回传，所以命名空间是唯一能区分来源的办法。
import { markDiagnostic } from './shared/diag-log.js';
import * as netease from './providers/netease/api.js';
import * as qq from './providers/qq/api.js';
import { encode, decode, PROVIDERS } from './shared/ids.js';
import { scoped } from './shared/storage.js';
import { normalizeQualityMode, qualityModeBand, normalizeCoreQuality, qualityLabel } from './shared/audio-probe.js';
import * as accountStore from './shared/accounts.js';
import { t } from './shared/i18n.js';
import * as luoxue from './shared/luoxue.js';
// 副作用导入：模块加载时把 Web 控制台拉起来，宿主关插件它就跟着结束
import './shared/console-launcher.js';

const registry = { netease, qq };
const LABEL = { netease: '网易云音乐', qq: 'QQ 音乐' };
const PLATFORM_TAG = { netease: '网易云音乐', qq: 'QQ音乐' };
const CONSOLE_URL = 'http://127.0.0.1:47801';
/** 搜索默认查哪些音源；网易云作为主音源，官方优先 */
const PRIMARY = 'netease';
const SEARCH_MODES = ['auto', 'alternate', 'netease', 'qq'];
/** 搜索结果总量上限：超过就不再返回 more，避免宿主无限加载把内存撑爆 */
const SEARCH_MAX_ITEMS = 300;

/** 单源返回的歌曲上限，合并后按此截断，避免一次拉太多 */
const MERGE_LIMIT = 40;

const store = scoped('core');
const neteaseStore = scoped('netease');
/** 设置项 clearSessions 是自毁开关：读到 true 就清凭据，提示用户手动关掉 */
function honorClear() {
  if (typeof host.setting !== 'function') return;
  if (host.setting('clearSessions') !== 'true') return;
  for (const name of PROVIDERS) {
    try {
      // signOut 只是切走当前账号；真正删凭据要清账号表
      const api = registry[name];
      if (typeof api.clearAll === 'function') api.clearAll();
      else api.signOut();
    } catch (_) { /* 已登出 */ }
  }
  store.set('hiddenProviders', []);
  store.set('shownProvider', '');
  console.warn('[multisource] 已清除全部登录凭据，请手动关闭「清除全部登录」开关');
}
const enabled = () => {
  if (typeof host === 'undefined' || typeof host.setting !== 'function') return true;
  const raw = host.setting('fallback');
  if (raw === false || raw === 0 || raw === 'false' || raw === '0') return false;
  return true;
};

function readQuality(provider, fallback = '') {
  try {
    if (typeof host.setting === 'function') {
      const global = normalizeQualityMode(host.setting('quality'));
      if (global) return global;
      const own = normalizeQualityMode(host.setting(provider + ':quality'));
      if (own) return own;
    }
  } catch (_) { /* 设置读不到就用自动最高可用 */ }
  return normalizeQualityMode(fallback) || 'auto_best';
}

/**
 * 用户数据（歌单、喜欢的歌、收藏专辑）只显示当前账号所属的音源。
 * 不合并两个平台的歌单，切换「使用平台」后数据跟着改变。
 * 没有当前账号时才退回全部音源。
 */
function currentSources() {
  const account = activeAccountProvider();
  if (!account) return PROVIDERS;
  return [account, ...PROVIDERS.filter((x) => x !== account)];
}

function hasLocalLogin(name) {
  try {
    if (name === 'qq') {
      const current = accountStore.current('qq');
      return Boolean(current && current.credential && current.credential.musickey && !current.invalid);
    }
    if (name === 'netease') {
      const cookies = neteaseStore.get('cookies');
      return Boolean(cookies && cookies.MUSIC_U);
    }
  } catch (_) { /* 本地状态读不到时按未登录处理 */ }
  return false;
}

function readSearchMode() {
  try {
    if (typeof host !== 'undefined' && typeof host.setting === 'function') {
      const raw = String(host.setting('searchMode') || '').trim().toLowerCase();
      if (SEARCH_MODES.includes(raw)) return raw;
    }
  } catch (_) { /* 设置读取失败时使用自动 */ }
  return 'auto';
}

/**
 * 搜索平台：
 * - auto：只搜索「使用平台」选中的当前平台
 * - alternate：同时搜索两个平台，已登录/当前平台优先并交替排列
 * - netease / qq：只返回指定平台
 */
async function searchSources() {
  const mode = readSearchMode();
  if (mode === 'netease') return ['netease'];
  if (mode === 'qq') return ['qq'];
  if (mode === 'auto') return [activeAccountProvider() || PRIMARY];
  const base = currentSources();
  if (base.length < 2) return base;
  const logged = [];
  const others = [];
  for (const name of base) (hasLocalLogin(name) ? logged : others).push(name);
  return [...logged, ...others];
}

function homeOrder() {
  // 首页发现严格跟随「使用平台」设置，不混入另一个平台。
  const account = activeAccountProvider();
  return account ? [account] : PROVIDERS;
}

/**
 * 当前音源。用户在控制台点「使用这个平台」时写入 activeProvider；
 * 没手动选过就用最近登录的平台，避免出现「刚登完 QQ 却还在看网易云」。
 */
function activeAccountProvider() {
  const raw = typeof host.setting === 'function' ? host.setting('activeProvider') : '';
  const name = String(raw || '').trim();
  if (PROVIDERS.includes(name)) return name;
  // 没手动选过时用最近登录的平台
  const recent = store.get('lastSignInProvider');
  return PROVIDERS.includes(recent) ? recent : '';
}

function target(value) {
  const { provider, id } = decode(value);
  // 裸 id 优先归当前账号所属音源，而不是写死网易云：
  // 宿主的页面缓存里可能存着切换前的 id，跟着账号走才不会张冠李戴。
  const name = provider || activeAccountProvider() || PRIMARY;
  const api = registry[name];
  if (!api) throw Object.assign(new Error(t('未知音源')), { code: 'unsupported' });
  return { provider: name, api, id };
}

/** 把 provider 返回的实体里的 id 全部加上命名空间 */
const tagTrack = (provider, track) => track && { ...track, id: encode(provider, track.id) };
const tagAlbum = (provider, album) => album && { ...album, id: encode(provider, album.id) };
const tagArtist = (provider, artist) => artist && { ...artist, id: encode(provider, artist.id) };
const tagPlaylist = (provider, playlist) => playlist && {
  ...playlist,
  id: encode(provider, playlist.id),
  tracks: Array.isArray(playlist.tracks) ? playlist.tracks.map((x) => tagTrack(provider, x)) : playlist.tracks,
};

function withSearchPlatform(provider, entity) {
  if (!entity || typeof entity !== 'object') return entity;
  const key = PLATFORM_TAG[provider];
  const label = key ? t(key) : '';
  if (!label) return entity;
  return { ...entity, name: '【' + label + '】' + String(entity.name || '') };
}

/** 当前要显示哪个音源的账号；被 signOut 隐藏的音源不进候选 */
const hidden = () => {
  const raw = store.get('hiddenProviders');
  return Array.isArray(raw) ? raw : [];
};

export async function account() {
  // 设置项可以填账号 ID，也可以填昵称（模糊匹配），都找不到就退回「最近登录」。
  honorClear();
  const skip = hidden();
  // 用户切换过账号就以它为准，否则按 PROVIDERS 顺序
  const preferred = activeAccountProvider();
  const order = preferred ? [preferred, ...PROVIDERS.filter((x) => x !== preferred)] : PROVIDERS;
  for (const name of order) {
    if (skip.includes(name)) continue;
    try {
      const value = await registry[name].account();
      if (value) {
        // 记下当前展示的音源，供账号切换与状态展示使用
        store.set('shownProvider', name);
        return { ...value, id: encode(name, value.id), name: value.name + ' · ' + LABEL[name] };
      }
    } catch (_) { /* 某个音源未登录或离线不影响另一个 */ }
  }
  return null;
}

function openConsole() {
  if (typeof host !== 'undefined' && typeof host.openURL === 'function') {
    host.openURL(CONSOLE_URL);
  }
}

/** 宿主只有一个「登录」按钮，统一打开账号管理控制台，由用户在控制台选择平台登录。 */
export async function signIn() {
  honorClear();
  openConsole();
  throw Object.assign(new Error(t('已打开账号管理控制台，请在那里选择平台登录，完成后重新加载插件')), { code: 'setup' });
}

/** 账号切换与退出都在控制台完成；「退出登录」按钮只负责打开控制台，不静默隐藏账号。 */
export function signOut() {
  openConsole();
}

/** 设置项 clearSessions 打开时，把所有音源的凭据真正删掉 */
export function clearSessions() {
  for (const name of PROVIDERS) {
    try {
      const api = registry[name];
      if (typeof api.clearAll === 'function') api.clearAll();
      else api.signOut();
    } catch (_) { /* 已登出 */ }
  }
  store.set('hiddenProviders', []);
}

/** 单个音源的音乐库/搜索入口；id 全部加命名空间 */
export async function search({ query = '', kind = 'tracks', offset = 0, provider = '' }) {
  // 当前账号所属音源排第一，它的结果会出现在最前面
  const names = provider ? [provider] : await searchSources();
  const start = Math.max(0, Number(offset) || 0);
  // 每个音源分一半配额：合并后总数稳定在 MERGE_LIMIT 以内。
  // 不这么做的话两个音源各返回 40 条、合并 80 条，宿主翻十几页就是上千条 DOM，
  // 内存涨上去客户端会闪退；而事后截断又会让 offset 推进失真。
  const quota = Math.max(1, Math.floor(MERGE_LIMIT / names.length));
  // 各音源分别收集，最后交替排列：
  // 这样不会出现「前 20 条全是网易云、后 20 条全是 QQ」，两边的结果都能露出来。
  const buckets = [];
  let more = false;
  let total = 0;
  for (const name of names) {
    const api = registry[name];
    if (!api || typeof api.search !== 'function') continue;
    let result;
    try { result = await api.search({ query, kind, offset: start }); }
    catch (e) {
      if (names.length === 1) throw e;
      continue;
    }
    const list = result?.[kind] || [];
    const tag = { tracks: tagTrack, albums: tagAlbum, artists: tagArtist, playlists: tagPlaylist }[kind];
    buckets.push(list.slice(0, quota).map((x) => withSearchPlatform(name, tag(name, x))));
    if (result?.more) more = true;
    if (typeof result?.total === 'number') total += result.total;
  }

  // 交替排列：第 1 条来自音源 A、第 2 条来自 B、第 3 条回到 A……
  const merged = [];
  const maxLen = buckets.reduce((n, b) => Math.max(n, b.length), 0);
  for (let i = 0; i < maxLen; i++) {
    for (const b of buckets) {
      if (i < b.length) merged.push(b[i]);
    }
  }
  // 去重：不同音源可能有相同 id（罕见，但去了更稳）
  const seen = new Set();
  const page = [];
  for (const item of merged) {
    if (!item || !item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    page.push(item);
  }
  // 空页必须终止；offset 超过上限也终止。
  // 否则宿主会一直往下翻，几千条 DOM 会让客户端闪退。
  const beyond = start + page.length >= SEARCH_MAX_ITEMS;
  return { [kind]: page, more: (page.length === 0 || beyond) ? false : more, total: Math.min(total || page.length, SEARCH_MAX_ITEMS) };
}

export async function suggest({ query = '', provider = '' }) {
  const all = [];
  const names = provider ? [provider] : await searchSources();
  for (const name of names) {
    try { all.push(...await registry[name].suggest({ query })); } catch (_) { /* 忽略单源失败 */ }
  }
  return [...new Set(all)].slice(0, 10);
}

export async function home() {
  for (const name of homeOrder()) {
    try {
      const page = await registry[name].home();
      if (page) return retagPage(name, page);
    } catch (_) { /* 换下一个音源 */ }
  }
  throw Object.assign(new Error(t('没有可用的音源')), { code: 'setup' });
}

function retagChoice(provider, choice) {
  if (!choice || typeof choice !== 'object') return choice;
  const out = { ...choice };
  if (typeof choice.page === 'string') {
    const value = choice.page;
    out.page = value.startsWith(provider + ':') ? value : provider + ':' + value;
  }
  if (Array.isArray(choice.groups)) {
    out.groups = choice.groups.map((group) => ({
      ...group,
      options: Array.isArray(group.options) ? group.options.map((option) => retagChoice(provider, option)) : group.options,
    }));
  }
  if (Array.isArray(choice.options)) out.options = choice.options.map((option) => retagChoice(provider, option));
  return out;
}

function retagPage(provider, page) {
  if (!page || typeof page !== 'object') return page;
  const out = { ...page };
  if (Array.isArray(page.tabs)) out.tabs = page.tabs.map((tab) => retagChoice(provider, tab));
  if (Array.isArray(page.filters)) {
    out.filters = page.filters.map((row) => Array.isArray(row) ? row.map((item) => retagChoice(provider, item)) : row);
  }
  if (Array.isArray(page.sections)) {
    out.sections = page.sections.map((section) => {
      const next = { ...section };
      if (Array.isArray(section.tracks)) next.tracks = section.tracks.map((x) => tagTrack(provider, x));
      if (Array.isArray(section.albums)) next.albums = section.albums.map((x) => tagAlbum(provider, x));
      if (Array.isArray(section.artists)) next.artists = section.artists.map((x) => tagArtist(provider, x));
      if (Array.isArray(section.playlists)) next.playlists = section.playlists.map((x) => tagPlaylist(provider, x));
      if (Array.isArray(section.links)) next.links = section.links.map((x) => retagChoice(provider, x));
      if (Array.isArray(section.modes)) {
        next.modes = section.modes.map((mode) => ({
          ...mode,
          playlist: mode.playlist ? encode(provider, mode.playlist) : mode.playlist,
          tracks: Array.isArray(mode.tracks) ? mode.tracks.map((x) => tagTrack(provider, x)) : mode.tracks,
        }));
      }
      return next;
    });
  }
  return out;
}

export async function browse({ page = '' }) {
  // 页面名带音源前缀：netease:charts / qq:charts
  const { provider, id } = decode(page);
  if (provider) {
    const api = registry[provider];
    if (!api) throw Object.assign(new Error(t('未知音源')), { code: 'unsupported' });
    return retagPage(provider, await api.browse({ page: id }));
  }
  // 没指定音源时依次尝试：某个音源要求登录不该让整个发现页空白
  let first = null;
  for (const name of currentSources()) {
    try {
      const page0 = await registry[name].browse({ page: id });
      if (page0) return retagPage(name, page0);
    } catch (e) {
      if (!first) first = e;
    }
  }
  throw first || Object.assign(new Error(t('没有可用的音源')), { code: 'setup' });
}

export async function album({ id }) {
  const { provider, api, id: raw } = target(id);
  const result = await api.album({ id: raw });
  return { album: tagAlbum(provider, result.album), tracks: (result.tracks || []).map((x) => tagTrack(provider, x)) };
}

export async function artist({ id }) {
  const { provider, api, id: raw } = target(id);
  const result = await api.artist({ id: raw });
  return {
    artist: tagArtist(provider, result.artist),
    tracks: (result.tracks || []).map((x) => tagTrack(provider, x)),
    albums: (result.albums || []).map((x) => tagAlbum(provider, x)),
    related: (result.related || []).map((x) => tagArtist(provider, x)),
  };
}

/**
 * 音乐库的「歌曲 / 专辑 / 艺人」三个 tab 走这个函数。
 * 不实现的话宿主会退回 liked / savedAlbums，来源会混乱。
 * 这里只聚合当前账号所属音源的数据。
 */
export async function library({ kind = "tracks", offset = 0 } = {}) {
  const name = activeAccountProvider() || PRIMARY;
  const api = registry[name];
  if (!api) throw Object.assign(new Error(t("未知音源")), { code: "unsupported" });

  if (kind === "tracks") {
    if (typeof api.liked !== "function") return { tracks: [], more: false };
    const page = await api.liked({ offset });
    return { tracks: (page.tracks || []).map((x) => tagTrack(name, x)), more: Boolean(page.more) };
  }

  if (kind === "albums") {
    if (typeof api.savedAlbums !== "function") return { albums: [], more: false };
    const list = await api.savedAlbums({ offset });
    // 兼容两种 provider 返回：老路径直接给数组（收藏专辑修复），新路径给 {albums, more}。
    const albums = (Array.isArray(list) ? list : (list?.albums || [])).map((x) => tagAlbum(name, x));
    const more = Array.isArray(list) ? Boolean(list.more) : Boolean(list?.more);
    return { albums, more };
  }

  if (kind === "artists") {
    // 两个音源都没有「关注的歌手」接口，返回空而不是报错
    return { artists: [], more: false };
  }

  if (kind === "playlists") {
    if (typeof api.playlists !== "function") return { playlists: [], more: false };
    const list = await api.playlists();
    return { playlists: (Array.isArray(list) ? list : []).map((x) => tagPlaylist(name, x)), more: false };
  }

  return { more: false };
}
export async function playlists() {
  // 只显示当前账号所属平台的歌单；切换账号后这里跟着变
  for (const name of currentSources()) {
    try {
      const list = await registry[name].playlists();
      if (Array.isArray(list) && list.length) return list.map((x) => tagPlaylist(name, x));
    } catch (_) { /* 这个音源没登录，换下一个 */ }
  }
  return [];
}

export async function playlist({ id }) {
  const { provider, api, id: raw } = target(id);
  return tagPlaylist(provider, await api.playlist({ id: raw }));
}

export async function liked({ offset = 0 }) {
  for (const name of currentSources()) {
    try {
      const page = await registry[name].liked({ offset });
      if (page?.tracks?.length) return { tracks: page.tracks.map((x) => tagTrack(name, x)), more: page.more };
    } catch (_) { /* 换下一个音源 */ }
  }
  return { tracks: [], more: false };
}

export async function savedAlbums({ offset = 0 }) {
  for (const name of currentSources()) {
    try {
      const list = await registry[name].savedAlbums({ offset });
      // 顶层 savedAlbums 对外必须是数组（宿主音乐库读取路径要求）。
      const albums = Array.isArray(list) ? list : (list?.albums || []);
      if (albums.length) return albums.map((x) => tagAlbum(name, x));
    } catch (_) { /* 换下一个音源 */ }
  }
  return [];
}

export async function isLiked({ ids = [] }) {
  const groups = new Map();
  for (const value of ids) {
    const { provider, id } = decode(value);
    const name = provider || PRIMARY;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(id);
  }
  const out = {};
  for (const [name, list] of groups) {
    const api = registry[name];
    if (!api || typeof api.isLiked !== 'function') continue;
    try {
      const result = await api.isLiked({ ids: list });
      if (Array.isArray(result)) list.forEach((id, i) => { out[encode(name, id)] = Boolean(result[i]); });
      else for (const [id, on] of Object.entries(result || {})) out[encode(name, id)] = on;
    } catch (_) { /* 忽略 */ }
  }
  return out;
}

export async function like({ id, on }) {
  const { provider, api, id: raw } = target(id);
  if (typeof api.like !== 'function') throw Object.assign(new Error(t('不支持的操作')), { code: 'unsupported' });
  return api.like({ id: raw, on });
}

export async function lyrics({ id }) {
  const { provider, api, id: raw } = target(id);
  return api.lyrics({ id: raw });
}

/**
 * 歌曲评论。宿主的评论页调 comments({id, sort, offset})：
 * sort 为 hot（热门，接口自带的精选，不分页）或 new（最新，按 offset 翻页）。
 */
export async function comments({ id: value, sort = 'new', offset = 0 } = {}) {
  const { api, id } = target(value);
  if (typeof api.comments !== 'function') throw Object.assign(new Error(t('该音源不支持评论')), { code: 'unsupported' });
  return api.comments({ id, sort, offset });
}

/**
 * 播放：先走官方链路，官方判为 unavailable 时才回落第三方。
 * 回落失败仍然抛原始错误，让用户看到「需要会员」而不是「未知错误」。
 */
export async function stream({ id: value, quality = 'high' }) {
  const { provider, api, id } = target(value);
  try {
    const result = await api.stream({ id, quality });
    return { ...result, url: result.url };
  } catch (e) {
    if (!enabled() || e?.code !== 'unavailable') throw e;

    // 先用官方 ID 问第三方音源：当前平台有这首歌的 ID，
    // 第三方音源往往支持同一个平台，能直接换到可播地址。
    // 这条比「按歌名去别的平台搜」准确得多，不会搜错版本。
    const officialError = e && e.message ? e.message : '';
    const direct = await tryLuoxueWithId(provider, id, quality, officialError).catch(async (err) => {
      await luoxue.notifyFinalFailure({ trackId: value }, (err && err.message) || officialError);
      return null;
    });
    if (direct) return direct;

    // 官方 ID 这条路也失败，直接报原始错误。
    // 不再按歌名去酷我搜（内置那条路命中率低，而且容易匹配到翻唱）。
    throw e;
  }

  /** 用当前平台的官方 ID 直接向洛雪音源要地址 */
  async function tryLuoxueWithId(provider, id, quality, officialError = '') {
    const notice = { trackId: value };
    if (!luoxue.listScripts().length) {
      await luoxue.notifyFinalFailure(notice, officialError);
      return null;
    }
    const detail = await describe(provider, id).catch(() => null);
    if (!detail) {
      await luoxue.notifyFinalFailure(notice, officialError);
      return null;
    }
    // 洛雪音源的平台代号：网易云 wy / QQ tx / 酷我 kw / 酷狗 kg
    const code = { netease: 'wy', qq: 'tx' }[provider];
    if (!code) {
      await luoxue.notifyFinalFailure(notice, officialError);
      return null;
    }
    const musicInfo = {
      name: detail.title, singer: detail.artist, title: detail.title, artist: detail.artist,
      interval: detail.duration, duration: detail.duration,
      songmid: id, id, musicId: id, rid: id, hash: id, FileHash: id,
      HQFileHash: '', SQFileHash: '',
      source: code,
    };
    // 回落跟随设置：自动档进入策略判断，固定档位只走对应档位的路由表且不降级。
    const mode = readQuality(provider, quality);
    const band = qualityModeBand(mode);
    const hit = await luoxue.resolveUrlWithId({
      musicInfo, source: code, quality: band, mode,
      notice,
      officialError,
    });
    if (!hit) return null;
    const losslessBands = ['flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master'];
    const knownBands = ['low', '128k', '192k', '320k', ...losslessBands];
    const effective = knownBands.includes(hit.type) ? hit.type : band;
    const ext = (String(hit.url).split('?')[0].match(/\.(flac|mp3|m4a|ogg|aac)$/i) || [])[1] || '';
    const lossless = ext.toLowerCase() === 'flac' || losslessBands.includes(effective);
    const type = ext ? ext.toLowerCase() : (lossless ? 'flac' : 'mp3');
    const actualCore = normalizeCoreQuality(effective);
    const sameBand = actualCore === normalizeCoreQuality(band);
    const downgradeNote = !sameBand && hit.type ? '，请求 ' + qualityLabel(band) + '，实际 ' + qualityLabel(hit.type) : '';
    console.warn('[fallback] ' + detail.title + ' 用官方 ID 从「' + hit.from + '」取到地址（' +
      qualityLabel(effective) + downgradeNote + '）');
    return {
      url: hit.url,
      type,
      quality: lossless ? 'lossless' : (actualCore === '128k' ? 'standard' : 'high'),
      bitRate: lossless ? 1411200
        : (effective === 'low' ? 64000 : effective === '128k' ? 128000 : effective === '192k' ? 192000 : 320000),
    };
  }
}

/** 预取歌曲真正开始播放时补发命中提示；前台取址不依赖这里。 */
export function playback({ track } = {}) {
  if (!track || track.id == null) return;
  luoxue.consumePendingHit(track.id);
}

function eventTarget(track) {
  if (!track || track.id == null) return null;
  const { provider, id } = decode(track.id);
  if (!provider) return null;
  const api = registry[provider];
  return api ? { provider, api, id } : null;
}

export async function nowPlaying({ track } = {}) {
  const target = eventTarget(track);
  if (!target || typeof target.api.nowPlaying !== "function") return;
  return target.api.nowPlaying({ track: { ...track, id: target.id, source: target.provider } });
}

export async function scrobble({ track, startedAt, played } = {}) {
  const target = eventTarget(track);
  if (!target || typeof target.api.scrobble !== "function") return;
  return target.api.scrobble({ track: { ...track, id: target.id, source: target.provider }, startedAt, played });
}

export async function playEnded({ track, startedAt, played } = {}) {
  const target = eventTarget(track);
  if (!target || typeof target.api.playEnded !== "function") return;
  return target.api.playEnded({ track: { ...track, id: target.id, source: target.provider }, startedAt, played });
}

/** 回落需要歌名和时长，而 stream 只拿到 id，所以查一次详情 */
async function describe(provider, id) {
  const found = await registry[provider]?.detail?.(id);
  return found || null;
}

/** 账号管理：给控制台用，宿主 UI 不调用 */

/** 洛雪音源管理：导入 / 列出 / 删除，由控制台调用 */
export async function importSource({ name, source, meta }) {
  return luoxue.importScript(name, source, meta || {});
}
export async function importSourceFromUrl({ name, url, meta }) {
  return luoxue.importFromUrl(name, url, meta || {});
}
export function listSources() {
  return luoxue.listScripts();
}
export async function getLoadedSourcesForHealth() {
  return luoxue.getLoadedSources();
}
export function reorderSources({ names }) {
  return luoxue.setOrder(names);
}

export function removeSource({ name }) {
  luoxue.removeScript(name);
  return luoxue.listScripts();
}
export function clearSources() {
  luoxue.clearScripts();
  return [];
}

export function accounts() {
  return { netease: [], qq: qq.accounts_ ? qq.accounts_() : [] };
}
export function switchAccount({ provider, id }) {
  if (provider !== 'qq') throw Object.assign(new Error(t('该音源不支持多账号')), { code: 'unsupported' });
  return qq.switchAccount(id);
}
export function removeAccount({ provider, id }) {
  if (provider !== 'qq') throw Object.assign(new Error(t('该音源不支持多账号')), { code: 'unsupported' });
  return qq.removeAccount(id);
}

export function trackMenu({ track }) {
  const { provider, id } = decode(track?.id);
  const api = registry[provider || PRIMARY];
  const rawTrack = track ? { ...track, id, ...(provider ? { source: provider } : {}) } : track;
  const result = api?.trackMenu ? api.trackMenu({ track: rawTrack }) : [];
  // 菜单打开时不能联网，这里只加条目；直链在 menuAction 里现取。
  const items = Array.isArray(result) ? result : (result?.items || []);
  const extras = [];
  if (track?.id && !items.some((x) => x?.id === 'download-song')) {
    extras.push({ id: 'download-song', title: t('下载歌曲') });
  }
  if (track?.id && !items.some((x) => x?.id === 'copy-direct-url')) {
    extras.push({ id: 'copy-direct-url', title: t('复制歌曲直链') });
  }
  if (extras.length) {
    const next = [...items, ...extras];
    return Array.isArray(result) ? next : { ...result, items: next };
  }
  return result;
}

/** 下载：把歌曲信息交给本地控制台，由 Node 以最高可用音质取直链并流式落盘。
 *  插件沙箱不能写任意文件、也有 32MB / 30 秒限制，所以必须走控制台。 */
async function requestDownload(track) {
  const artists = Array.isArray(track?.artists) ? track.artists.map((a) => a?.name).filter(Boolean) : [];
  try {
    const res = await fetch(`${CONSOLE_URL}/api/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trackId: track?.id,
        title: track?.name || '',
        artist: artists.join('、'),
        album: track?.album?.name || '',
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error('控制台返回 HTTP ' + res.status);
    const out = await res.json();
    if (!out?.ok) throw new Error(out?.error || '下载请求被拒绝');
    host.ui.toast(t('已开始下载：') + (track?.name || ''));
    return { toast: t('已加入下载队列，可在控制台查看进度') };
  } catch (e) {
    const msg = t('下载失败') + '：' + (e?.message || t('无法连接本地控制台'));
    host.ui.toast(msg);
    return { toast: msg };
  }
}

export async function menuAction(args) {
  if (args?.id === 'download-song') {
    return requestDownload(args?.track);
  }
  if (args?.id === 'copy-direct-url') {
    try {
      const { url } = await stream({ id: args?.track?.id });
      if (!url) return { toast: t('没有可用的直链') };
      return { copy: url };
    } catch (e) {
      return { toast: e?.message || t('复制直链失败') };
    }
  }
  const parsed = decode(args?.track?.id);
  const { provider, api, id } = target(args?.track?.id);
  if (typeof api.menuAction !== "function") return {};
  const track = args?.track ? { ...args.track, id, ...(parsed.provider ? { source: provider } : {}) } : args?.track;
  return api.menuAction({ ...args, track });
}

/**
 * 电台（心动模式）下一批歌。宿主按 Mode.station 或 menuAction 返回的 station 调用。
 * 只认网易云的电台 id；其他音源没有电台，直接交给当前音源判断。
 */
export async function station({ id: value = "", seed = "" } = {}) {
  const head = String(value || "").split(":")[0];
  const name = PROVIDERS.includes(head) ? head : PRIMARY;
  const api = registry[name];
  if (!api || typeof api.station !== "function") throw Object.assign(new Error("这个音源没有电台"), { code: "unsupported" });
  return api.station({ id: value, seed });
}

markDiagnostic('loaded', '插件模块已加载，控制台诊断日志已开启');
