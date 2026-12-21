// 多音源播放器插件：网易云 + QQ 音乐共用一个入口，id 用「provider:原始id」区分。
// 宿主只把 id 原样回传，所以命名空间是唯一能区分来源的办法。
import * as netease from './providers/netease/api.js';
import * as qq from './providers/qq/api.js';
import * as qishui from './providers/qishui/api.js';
import { encode, decode, PROVIDERS } from './shared/ids.js';
import { scoped } from './shared/storage.js';
import { t } from './shared/i18n.js';
import * as luoxue from './shared/luoxue.js';
// 副作用导入：模块加载时把 Web 控制台拉起来，宿主关插件它就跟着结束
import './shared/console-launcher.js';

const registry = { netease, qq, qishui };
const LABEL = { netease: '网易云音乐', qq: 'QQ 音乐', qishui: '汽水音乐' };
/** 搜索默认查哪些音源；网易云作为主音源，官方优先 */
const PRIMARY = 'netease';
/** 搜索结果总量上限：超过就不再返回 more，避免宿主无限加载把内存撑爆 */
const SEARCH_MAX_ITEMS = 300;

/** 单源返回的歌曲上限，合并后按此截断，避免一次拉太多 */
const MERGE_LIMIT = 40;

const store = scoped('core');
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
  const raw = typeof host.setting === 'function' ? host.setting('fallback') : '';
  return raw === 'true' || raw === '1';
};

/** 音质：插件设置面板的全局项优先，其次控制台按平台存的项，都没有就是最好音质 */
const QUALITY_LEVELS = ['standard', 'high', 'lossless', 'hires'];
function readQuality(provider, fallback = '') {
  const known = (value) => (QUALITY_LEVELS.includes(value) ? value : '');
  try {
    if (typeof host.setting === 'function') {
      const global = known(host.setting('quality'));
      if (global) return global;
      const own = known(host.setting(provider + ':quality'));
      if (own) return own;
    }
  } catch (_) { /* 设置读不到就用最好音质 */ }
  return known(fallback) || 'hires';
}

// 音源集合固定为全部已登录的音源：没登录的那个在调用时会抛错并被跳过，
// 所以不需要额外的开关让用户勾选。


function activeSources() {
  return PROVIDERS;
}

/** 首页候选顺序：primary 优先，其余按 sources */
/**
 * 用户数据（歌单、喜欢的歌、收藏专辑）只显示当前账号所属的音源。
 * 不能用 activeSources()：那会合并两个平台的歌单，切换账号后看起来没变。
 * 没有当前账号时才退回全部音源。
 */
function currentSources() {
  const account = activeAccountProvider();
  if (!account) return PROVIDERS;
  return [account, ...PROVIDERS.filter((x) => x !== account)];
}

function homeOrder() {
  // 首页只跟随当前账号：登的是哪个平台就用哪个平台的推荐。
  // 关键：必须和 account() 一样过滤掉 hiddenProviders。宿主设置面板里的
  // activeProvider 可能还是旧的 netease，但 netease 已被 signOut 隐藏，
  // 不能让它把首页拉回网易云。
  const skip = hidden();
  const account = activeAccountProvider();
  const order = account ? [account, ...PROVIDERS.filter((x) => x !== account)] : PROVIDERS;
  const visible = order.filter((x) => !skip.includes(x));
  console.warn('[diag] homeOrder account=' + account + ' skip=' + skip.join(',') + ' order=' + visible.join(','));
  return visible.length ? visible : PROVIDERS;
}

/**
 * 当前音源。用户在控制台点「使用这个平台」时写入 activeProvider；
 * 没手动选过就用最近登录的平台，避免出现「刚登完 QQ 却还在看网易云」。
 */
function activeAccountProvider() {
  const raw = typeof host.setting === 'function' ? host.setting('activeProvider') : '';
  const configured = String(raw || '').trim();
  const skip = hidden();
  // 显式设置也要受 hidden 约束：宿主设置面板里的 activeProvider 常常是旧的
  // netease，而 netease 已被 signOut 隐藏。让它优先会把首页拉回网易云。
  // 真正可靠的是 shownProvider——account() 显示哪个账号就写哪个。
  const shown = store.get('shownProvider');
  if (PROVIDERS.includes(shown) && !skip.includes(shown)) return shown;
  if (PROVIDERS.includes(configured) && !skip.includes(configured)) return configured;
  const recent = store.get('lastSignInProvider');
  return PROVIDERS.includes(recent) && !skip.includes(recent) ? recent : '';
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
        // 记下这次显示的是谁，signOut 才知道该摘掉哪一个
        store.set('shownProvider', name);
        return { ...value, id: encode(name, value.id), name: value.name + ' · ' + LABEL[name] };
      }
    } catch (_) { /* 某个音源未登录或离线不影响另一个 */ }
  }
  return null;
}

/**
 * 宿主只有一个「登录」按钮，但插件里有两个账号体系。
 * 用设置项 signInProvider 决定这次登哪个，默认网易云；登完后切到另一个再点一次即可。
 */
export async function signIn() {
  honorClear();
  const chosen = typeof host.setting === 'function' ? host.setting('signInProvider') : '';
  const name = PROVIDERS.includes(chosen) ? chosen : PRIMARY;
  const value = await registry[name].signIn();
  // 记住最近登录的平台，下次默认用它
  if (value) store.set('lastSignInProvider', name);
  if (!value) return value;
  // 登录成功就把这个音源从隐藏列表里放出来，否则刚登完仍然看不到
  const list = hidden().filter((x) => x !== name);
  store.set('hiddenProviders', list);
  store.set('shownProvider', name);
  return { ...value, id: encode(name, value.id), name: value.name + ' · ' + LABEL[name] };
}

/**
 * 宿主只有一个按钮，登了 A 就没法登 B。所以这里的「退出登录」只把当前音源
 * 从显示里摘掉，凭据留在 storage 里；设置项 signInProvider 切到另一个音源再点登录即可。
 * 真要删凭据用「清除全部登录」开关（见 clearSessions）。
 */
export function signOut() {
  const shown = store.get('shownProvider');
  const name = PROVIDERS.includes(shown) ? shown : PRIMARY;
  const list = hidden();
  if (!list.includes(name)) store.set('hiddenProviders', [...list, name]);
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
  const names = provider ? [provider] : currentSources();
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
    buckets.push(list.slice(0, quota).map((x) => tag(name, x)));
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

export async function suggest({ query = '' }) {
  const all = [];
  for (const name of activeSources()) {
    try { all.push(...await registry[name].suggest({ query })); } catch (_) { /* 忽略单源失败 */ }
  }
  return [...new Set(all)].slice(0, 10);
}

export async function home() {
  for (const name of homeOrder()) {
    try {
      const page = await registry[name].home();
      if (page) return injectHomeEntry(retagPage(name, page));
    } catch (_) { /* 换下一个音源 */ }
  }
  throw Object.assign(new Error(t('没有可用的音源')), { code: 'setup' });
}

/** 宿主不读 plugin.json 的 navigation 字段，自定义页只能从首页链接 / 发现页 tab 进入。
 *  首页顶部放一个明确的「听歌模式」入口，点击走 browse({page:'listening-modes'})。 */
function injectHomeEntry(page) {
  if (!page || typeof page !== 'object') return page;
  const sections = Array.isArray(page.sections) ? [...page.sections] : [];
  const entryTitle = t('汽水听歌模式');
  if (!sections.some((s) => s && s.title === entryTitle)) {
    sections.unshift({
      title: entryTitle,
      links: [{ title: t('进入听歌模式 · 45 个场景'), page: 'listening-modes', subtitle: t('驾车 / 通勤 / 深夜 EMO …') }],
    });
  }
  return { ...page, sections };
}

/** 发现页顶部 tab 注入「听歌模式」，对齐 SodaM 的 Listening Modes 入口。 */
function injectBrowseTab(page) {
  if (!page || typeof page !== 'object') return page;
  const tabs = Array.isArray(page.tabs) ? [...page.tabs] : [];
  if (!tabs.some((x) => x && x.page === 'listening-modes')) {
    tabs.unshift({ title: t('听歌模式'), page: 'listening-modes' });
  }
  return { ...page, tabs };
}

function retagPage(provider, page) {
  if (!page || typeof page !== 'object') return page;
  const out = { ...page };
  if (Array.isArray(page.sections)) {
    out.sections = page.sections.map((section) => ({
      ...section,
      tracks: section.tracks?.map((x) => tagTrack(provider, x)),
      albums: section.albums?.map((x) => tagAlbum(provider, x)),
      artists: section.artists?.map((x) => tagArtist(provider, x)),
      playlists: section.playlists?.map((x) => tagPlaylist(provider, x)),
    }));
  }
  return out;
}

/** 汽水听歌模式（对齐 SodaM 的 Listening Modes）：
 *  主页 = 常用场景卡 + 45 个场景入口 + 探索歌单网格；
 *  子页 = 某个场景的歌单网格，可「换一批」。 */
async function listeningModesPage(page) {
  const api = registry.qishui;
  if (!api || typeof api.feedModes !== 'function') {
    throw Object.assign(new Error(t('该音源不支持听歌模式')), { code: 'unsupported' });
  }
  const rest = page.slice('listening-modes'.length).replace(/^:/, '');
  if (!rest) {
    const data = await api.feedModes();
    const modes = data.modes || [];
    const sections = [];
    if (modes.length) {
      // 宿主把 mode 卡渲染成带「播放」按钮的卡片，点播放时它直接消费 tracks。
      // 所以每张场景卡必须带真实曲目（id 带 qishui: 前缀），否则点播放没反应。
      const featured = modes.slice(0, 6);
      const cards = await Promise.all(featured.map(async (m) => {
        const card = {
          title: m.name,
          subtitle: m.description || t('点击进入'),
          imageUrl: m.coverUrl,
          page: 'listening-modes:' + encodeURIComponent(m.subQueueType) + '|' + (m.sceneModeId || 0),
        };
        try {
          // 官方场景推荐曲目（song-tab + scene_mode_id），与汽水听歌模式一致
          const feed = await api.sceneTracks({ sceneModeId: m.sceneModeId, subQueueType: m.subQueueType, first: true });
          if (feed.tracks.length) card.tracks = feed.tracks.slice(0, 30);
        } catch (_) { /* 单个场景拿不到曲目就只展示可跳转的卡 */ }
        return card;
      }));
      sections.push({ style: 'modes', modes: cards });
    }
    sections.push({
      title: t('全部听歌模式'),
      links: modes.map((m) => ({
        title: m.name,
        page: 'listening-modes:' + encodeURIComponent(m.subQueueType) + '|' + (m.sceneModeId || 0),
        subtitle: m.description || '',
      })),
    });
    try {
      const mix = await api.discoverMix({ blockType: 'scene_mode', count: 20 });
      if (mix.playlists.length) {
        sections.push({
          title: t('探索更多模式'),
          style: 'grid',
          playlists: mix.playlists.map((p) => tagPlaylist('qishui', p)),
        });
      }
    } catch (_) { /* 探索流失败不影响场景列表 */ }
    return { title: t('听歌模式'), sections };
  }

  const parts = rest.split('|');
  const type = decodeURIComponent(parts[0]);
  const sceneModeId = Number(parts[1]) || 0;
  let title = type;
  try {
    const data = await api.feedModes();
    const found = (data.modes || []).find((m) => m.subQueueType === type);
    if (found) title = found.name;
  } catch (_) { /* 标题拿不到就用场景代号 */ }
  // 场景子页直接返回该场景的推荐歌曲流（对齐 SodaM 听歌模式：选场景→听歌，不是歌单网格）
  const sections = [];
  try {
    const feed = await api.sceneTracks({ sceneModeId, subQueueType: type, first: true });
    if (feed.tracks.length) {
      sections.push({ title: title, style: 'songs', tracks: feed.tracks });
    } else {
      sections.push({ title: t('这个场景暂时没有歌曲'), links: [] });
    }
    // 换一批：timestamp 让宿主当作新页面重新请求 song-tab 拿下一批
    sections.push({ links: [{ title: t('换一批'), page: 'listening-modes:' + encodeURIComponent(type) + '|' + sceneModeId + '|' + Date.now() }] });
  } catch (e) {
    sections.push({ title: t('这个场景暂时没有歌曲'), links: [] });
  }
  return { title, sections };
}

export async function browse({ page = '' }) {
  // 汽水听歌模式是插件自己的页面，优先于 provider 前缀解析
  if (page === 'listening-modes' || page.startsWith('listening-modes:')) {
    return listeningModesPage(page);
  }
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
      if (page0) return injectBrowseTab(retagPage(name, page0));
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
  const preferred = activeAccountProvider() || PRIMARY;
  const skip = hidden();
  const order = [preferred, ...PROVIDERS.filter((x) => x !== preferred && !skip.includes(x))];
  const empty = { [kind]: [], more: false };
  for (const name of order) {
    const api = registry[name];
    if (!api || skip.includes(name)) continue;
    let out;
    try {
      if (kind === "tracks") {
        if (typeof api.liked !== "function") continue;
        const page = await api.liked({ offset });
        out = { tracks: (page.tracks || []).map((x) => tagTrack(name, x)), more: Boolean(page.more) };
      } else if (kind === "albums") {
        if (typeof api.savedAlbums !== "function") continue;
        const list = await api.savedAlbums({ offset });
        // 兼容两种 provider 返回：老路径直接给数组，新路径给 {albums, more}。
        const albums = (Array.isArray(list) ? list : (list?.albums || [])).map((x) => tagAlbum(name, x));
        out = { albums, more: Array.isArray(list) ? Boolean(list.more) : Boolean(list?.more) };
      } else if (kind === "playlists") {
        if (typeof api.playlists !== "function") continue;
        const list = await api.playlists();
        out = { playlists: (Array.isArray(list) ? list : []).map((x) => tagPlaylist(name, x)), more: false };
      } else {
        // 关注的歌手接口两个音源都没有，返回空而不是报错
        return { artists: [], more: false };
      }
    } catch (_) {
      continue; // 这个音源没登录/请求失败，换下一个
    }
    const rows = out[kind] || [];
    if (rows.length || out.more) return out;
  }
  return empty;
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
    const direct = await tryLuoxueWithId(provider, id, quality).catch(() => null);
    if (direct) return direct;

    // 官方 ID 这条路也失败，直接报原始错误。
    // 不再按歌名去酷我搜（内置那条路命中率低，而且容易匹配到翻唱）。
    throw e;
  }

  /** 用当前平台的官方 ID 直接向洛雪音源要地址 */
  async function tryLuoxueWithId(provider, id, quality) {
    if (!luoxue.listScripts().length) return null;
    const detail = await describe(provider, id).catch(() => null);
    if (!detail) return null;
    // 回落也要跟随设置：洛雪按 128k / 320k / flac / flac24bit 分档，
    // 以前写死 320k，等于把用户选的 Hi-Res 悄悄降级。
    const band = {
      standard: '128k', high: '320k', lossless: 'flac', hires: 'flac24bit',
    }[readQuality(provider, quality)] || '320k';
    const wrap = (hit, title) => {
      console.warn('[fallback] ' + title + ' 从「' + hit.from + '」取到地址（' + band + '）');
      // 按实际拿到的地址回报：脚本给 flac 时不能再写 mp3/320k，否则界面显示的是假的
      const ext = (String(hit.url).split('?')[0].match(/\.(flac|mp3|m4a|ogg|aac)$/i) || [])[1] || '';
      const type = ext ? ext.toLowerCase() : 'mp3';
      const lossless = type === 'flac';
      return {
        url: hit.url,
        type,
        quality: lossless ? (band === 'flac24bit' ? 'hires' : 'lossless') : (band === '128k' ? 'standard' : 'high'),
        bitRate: lossless ? (band === 'flac24bit' ? 9216000 : 1411200) : (band === '128k' ? 128000 : 320000),
      };
    };

    if (provider === 'qishui') {
      // 汽水 ID 落雪里走 qs 平台（用户导入的星海/HYW 都支持）。
      // 先用官方 ID 直连；不行再按歌名+歌手搜其他平台。
      // 注意汽水 detail.duration 是毫秒，而 findId 比的是秒，必须换算。
      const title = detail.name || detail.title || '';
      const artist = Array.isArray(detail.artists)
        ? detail.artists.map((a) => (a && a.name) || a).filter(Boolean).join(' / ')
        : (detail.artist || '');
      const musicInfo = {
        name: title, singer: artist, title, artist,
        interval: detail.duration, duration: detail.duration,
        songmid: id, id, musicId: id, rid: id, hash: id, FileHash: id,
        HQFileHash: '', SQFileHash: '', source: 'qs',
      };
      const hit = await luoxue.resolveUrlWithId({ musicInfo, source: 'qs', quality: band }).catch(() => null)
        || await luoxue.resolveUrl({
          title, artist,
          duration: Math.round((detail.duration || detail.durationMs || 0) / 1000),
          quality: band,
        }).catch(() => null);
      return hit ? wrap(hit, title) : null;
    }

    // 洛雪音源的平台代号：网易云 wy / QQ tx / 酷我 kw / 酷狗 kg
    const code = { netease: 'wy', qq: 'tx' }[provider];
    if (!code) return null;
    const musicInfo = {
      name: detail.title, singer: detail.artist, title: detail.title, artist: detail.artist,
      interval: detail.duration, duration: detail.duration,
      songmid: id, id, musicId: id, rid: id, hash: id, FileHash: id,
      HQFileHash: '', SQFileHash: '',
      source: code,
    };
    const hit = await luoxue.resolveUrlWithId({ musicInfo, source: code, quality: band });
    return hit ? wrap(hit, detail.title) : null;
  }
}

/** 回落需要歌名和时长，而 stream 只拿到 id，所以查一次详情 */
async function describe(provider, id) {
  const found = await registry[provider]?.detail?.(id);
  return found || null;
}

/** 账号管理：给控制台用，宿主 UI 不调用 */

/** 洛雪音源管理：导入 / 列出 / 删除，由控制台调用 */
export async function importSource({ name, source }) {
  return luoxue.importScript(name, source);
}
export async function importSourceFromUrl({ name, url }) {
  return luoxue.importFromUrl(name, url);
}
export function listSources() {
  return luoxue.listScripts();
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
  const { provider } = decode(track?.id);
  const api = registry[provider || PRIMARY];
  const result = api?.trackMenu ? api.trackMenu({ track }) : [];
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

/** 下载：把歌曲信息交给本地控制台，由 Node 以最高音质取直链并流式落盘到音乐文件夹。
 *  插件沙箱不能写任意文件、也有 32MB / 30 秒限制，所以必须走控制台。 */
async function requestDownload(track) {
  const artists = Array.isArray(track?.artists) ? track.artists.map((a) => a?.name).filter(Boolean) : [];
  try {
    const res = await fetch('http://127.0.0.1:47800/api/download', {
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
  const { provider, api } = target(args?.track?.id);
  return api.menuAction ? api.menuAction(args) : {};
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
