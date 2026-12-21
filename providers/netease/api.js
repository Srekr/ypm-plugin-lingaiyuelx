import { api, report, fail, id, hasSession, requireAccount, resetSession, verify } from "./client.js";
import { scoped, setting as readSetting, qualityOf } from '../../shared/storage.js';
const store = scoped('netease');
import * as model from "./models.js";
import { t } from "./i18n.js";
import { detectTrialUrl, normalizeCoreQuality, qualityModeBand, qualityRank } from "../../shared/audio-probe.js";

const PAGE = 50;
// 评论一页 20 条，和宿主评论页滚动加载的节奏一致。
const COMMENT_PAGE = 20;
const DAILY_PLAYLIST = /^daily-recommendations-\d{4}-\d{2}-\d{2}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const offsetOf = (value) => Math.max(0, Math.floor(Number(value) || 0));
const currentId = () => store.get("account")?.id || "";
let loginSequence = 0;

// 心动模式：接口只认「我喜欢的音乐」歌单作为上下文，seed 是接着哪首放。
const HEARTBEAT = "heartbeat";
// 「我喜欢的音乐」顺序与收藏时间来自歌单的 trackIds[].at，like/get 只给 id、没有顺序。
const LIKED_TTL = 30000;
const LIKED_PAGE_TTL = 5000;
const sessionKey = (userId) => `${userId}:${store.get("sessionEpoch") || 0}`;
const attachAdded = (track, added) => (track && added ? { ...track, added } : track);
const isLikedPlaylist = (x, userId) => Boolean(userId) && String(x?.creator?.userId ?? x?.userId ?? "") === userId && Number(x?.specialType) === 5;
let likedPlaylistCache = null;
let likedCache = null;

export async function account() {
  if (!hasSession()) return null;
  try { return await verify(); }
  catch (e) {
    // 网络错误保留会话，只有确实过期时才清掉。
    if (e.code !== "signIn") throw e;
    resetSession();
    return null;
  }
}

export async function signIn() {
  // 生成新二维码时保留原会话；用户取消或网络失败不会登出已有账号。
  const original = store.get("cookies");
  const originalAccount = store.get("account");
  const epoch = store.get("sessionEpoch") || 0;
  const sequence = ++loginSequence;
  const deadline = Date.now() + 8 * 60 * 1000;
  let succeeded = false;
  function current() {
    if (sequence !== loginSequence || (store.get("sessionEpoch") || 0) !== epoch) {
      fail("signIn", "扫码登录已取消，请重新点击登录");
    }
    if (Date.now() >= deadline) fail("signIn", "扫码登录超时，请重新点击登录");
  }
  // 取新码或检查状态的短暂网络失败不能直接结束整个登录流程。
  async function request(path, data, options, qr = "") {
    for (let retry = 0; ; retry++) {
      current();
      try {
        const result = await api(path, data, options);
        current();
        return result;
      } catch (e) {
        current();
        if (!e.retryable || retry >= 2) throw e;
        host.signInPrompt({ qr, text: t("网络暂时不稳定，正在重试…") });
        await sleep(1500 * (retry + 1));
      }
    }
  }
  try {
    // 不限制只能刷新三次；在宿主十分钟时限前主动结束。
    while (Date.now() < deadline) {
      current();
      host.signInPrompt({ text: t("正在获取新的登录二维码…") });
      const keyResult = await request("/api/login/qrcode/unikey", { type: 3 }, { cookies: {}, persist: false });
      const key = keyResult.unikey;
      if (!key) fail("failed", "网易云未返回登录二维码，请稍后重试");
      const qr = `https://music.163.com/login?codekey=${encodeURIComponent(key)}`;
      const created = Date.now();
      host.signInPrompt({ qr, text: t("请用网易云音乐 App 扫码，并在手机上确认登录") });
      // 即使服务端一直返回等待状态，也提前轮换，避免展示已失效的旧码。
      // 次数限制还可应对系统时间被用户向后调整的情况。
      for (let poll = 0; poll < 60 && Date.now() - created < 120000; poll++) {
        await sleep(1800);
        current();
        if (Date.now() - created >= 120000) break;
        const { result, cookies } = await request("/api/login/qrcode/client/login", { key, type: 3 }, {
          cookies: {}, raw: true, persist: false, withCookies: true,
        }, qr);
        switch (Number(result.code)) {
          case 800:
            host.signInPrompt({ text: t("二维码已过期，正在刷新…") });
            poll = 60;
            break;
          case 801:
            host.signInPrompt({ qr, text: t("请用网易云音乐 App 扫码，并在手机上确认登录") });
            break;
          case 802:
            host.signInPrompt({ qr, text: t("已扫码，请在手机上确认登录") });
            break;
          case 803: {
            const result = await verify(cookies, current);
            current();
            succeeded = true;
            return result;
          }
          default:
            fail("failed", "网易云暂时无法完成扫码登录，请先在官方客户端完成安全验证后重试");
        }
      }
    }
    fail("signIn", "扫码登录超时，请重新点击登录");
  } finally {
    // 重新点登录后，旧调用的结果不能清掉新调用的二维码或覆盖其会话。
    if (sequence === loginSequence) host.signInPrompt();
    if (!succeeded && sequence === loginSequence && (store.get("sessionEpoch") || 0) === epoch) {
      store.set("cookies", original ?? null);
      store.set("account", originalAccount ?? null);
    }
  }
}

export function signOut() {
  // 仅退出本插件，避免使用户官方客户端的登录失效。
  loginSequence++;
  resetSession();
}

export async function search({ query = "", kind = "tracks", offset = 0 }) {
  if (!query.trim()) return { [kind]: [], more: false };
  const types = { tracks: 1, albums: 10, artists: 100, playlists: 1000 };
  const names = { tracks: "songs", albums: "albums", artists: "artists", playlists: "playlists" };
  const counts = { tracks: "songCount", albums: "albumCount", artists: "artistCount", playlists: "playlistCount" };
  const mappers = { tracks: model.track, albums: model.album, artists: model.artist, playlists: (x) => model.playlist(x, currentId()) };
  if (!types[kind]) fail("unsupported", "不支持这种搜索类型");
  const start = offsetOf(offset);
  const j = await api("/api/cloudsearch/pc", { s: query.trim(), type: types[kind], limit: PAGE, offset: start, total: true });
  const r = j.result || {};
  const items = r[names[kind]] || [];
  // 不把 Array.map 的序号误传成 track 的 privilege 参数。
  const mapped = items.map((x) => mappers[kind](x));
  const total = r[counts[kind]];
  return { [kind]: mapped, more: typeof total === "number" ? start + items.length < total : Boolean(r.hasMore), ...(typeof total === "number" ? { total } : {}) };
}

export async function suggest({ query = "" }) {
  if (!query.trim()) return [];
  const j = await api("/api/search/suggest/web", { s: query.trim() });
  return [...new Set([
    ...(j.result?.songs || []).map((x) => x.name),
    ...(j.result?.artists || []).map((x) => x.name),
    ...(j.result?.albums || []).map((x) => x.name),
  ].filter(Boolean))].slice(0, 10);
}

async function details(ids) {
  if (!ids.length) return [];
  const result = [];
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500).map(id);
    const j = await api("/api/v3/song/detail", { c: JSON.stringify(batch.map((value) => ({ id: value }))) });
    const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
    const songs = new Map((j.songs || []).map((x) => [String(x.id), model.track(x, privileges.get(String(x.id)))]));
    for (const value of batch) {
      result.push(songs.get(value) || { id: value, name: t("歌曲暂不可用"), unavailable: true });
    }
  }
  return result;
}

export async function album({ id: value }) {
  const albumId = id(value);
  const key = sessionKey(currentId());
  const catalog = api(`/api/v1/album/${albumId}`);
  // 收藏状态是账号数据，不在曲库详情中。旁路读取失败不能挡住曲目加载。
  const status = hasSession()
    ? api("/api/album/detail/dynamic", { id: albumId }, { timeoutMs: 2500, persist: false }).catch(() => null)
    : null;
  const [j, dynamic] = await Promise.all([catalog, status]);
  const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
  const album = model.album(j.album);
  if (hasSession() && sessionKey(currentId()) === key && typeof dynamic?.isSub === "boolean") {
    album.saved = dynamic.isSub;
  }
  return {
    album,
    tracks: (j.songs || []).map((x) => ({ ...model.track(x, privileges.get(String(x.id))), album })),
  };
}

export async function artist({ id: value }) {
  const artistId = id(value);
  const [j, albums] = await Promise.all([
    api(`/api/v1/artist/${artistId}`),
    api(`/api/artist/albums/${artistId}`, { limit: 100, offset: 0, total: true }),
  ]);
  return { artist: model.artist(j.artist), tracks: (j.hotSongs || []).map((x) => model.track(x)), albums: (albums.hotAlbums || []).map(model.album), related: [] };
}

async function dailyTracks() {
  const j = await api("/api/v3/discovery/recommend/songs", {});
  return (j.data?.dailySongs || []).map((x) => model.track(x));
}

export async function playlist({ id: value }) {
  // 日推是插件内的只读列表，不是网易云歌单，不能传给普通歌单接口。
  if (typeof value === "string" && DAILY_PLAYLIST.test(value)) {
    requireAccount();
    const tracks = await dailyTracks();
    return {
      id: value, name: t("每日推荐"), subtitle: t("根据你的听歌喜好更新"),
      imageUrl: tracks.find((track) => track.album?.imageUrl)?.album.imageUrl || "",
      fixed: true, mine: false, trackCount: tracks.length, tracks,
    };
  }
  const j = await api("/api/v6/playlist/detail", { id: id(value), n: 1000, s: 0 });
  if (!j.playlist) fail("unavailable", "歌单不存在，或没有访问权限");
  const p = j.playlist;
  const entries = (p.trackIds || []).map((x) => ({ id: String(x.id), added: model.timestamp(x.at) }));
  const ids = entries.map((x) => x.id);
  if (ids.length > 10000) fail("unsupported", "该歌单超过一万首，暂不支持一次载入，请拆分后再打开");
  const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
  const known = new Map((p.tracks || []).map((x) => [String(x.id), model.track(x, privileges.get(String(x.id)))]));
  const missing = ids.filter((x) => !known.has(x));
  for (const t of await details(missing)) known.set(t.id, t);
  const added = new Map(entries.map((x) => [x.id, x.added]));
  const tracks = ids.length ? ids.map((x) => attachAdded(known.get(x), added.get(x))) : [...known.values()];
  return { ...model.playlist(p, currentId()), tracks, trackCount: p.trackCount ?? tracks.length };
}

export async function playlists() {
  const user = requireAccount();
  const key = sessionKey(user.id);
  const result = [];
  // API 最多 1000 条一页；按 more 取完，不能静默丢失后面的歌单。
  for (let offset = 0; offset < 10000; offset += 1000) {
    const j = await api("/api/user/playlist", { uid: user.id, limit: 1000, offset, includeVideo: false });
    const items = j.playlist || [];
    for (const item of items) {
      const mapped = model.playlist(item, user.id);
      if (mapped.fixed && mapped.id && sessionKey(currentId()) === key) {
        likedPlaylistCache = { key, id: mapped.id };
        store.set("likedListId", mapped.id);
      }
      result.push(mapped);
    }
    if (!j.more || !items.length) return result;
  }
  fail("unsupported", "账号歌单数量超过插件当前支持范围");
}

/** 「我喜欢的音乐」歌单编号；带缓存，换账号或换会话时失效 */
async function likedPlaylistId(user) {
  const key = sessionKey(user.id);
  if (likedPlaylistCache?.key === key) return likedPlaylistCache.id;
  const stored = store.get("likedListId");
  if (stored) {
    if (sessionKey(currentId()) === key) likedPlaylistCache = { key, id: String(stored) };
    return String(stored);
  }
  for (let offset = 0; offset < 10000; offset += 1000) {
    const j = await api("/api/user/playlist", { uid: user.id, limit: 1000, offset, includeVideo: false });
    const items = j.playlist || [];
    const found = items.find((x) => isLikedPlaylist(x, user.id));
    if (found?.id != null) {
      const value = String(found.id);
      if (sessionKey(currentId()) === key) {
        likedPlaylistCache = { key, id: value };
        store.set("likedListId", value);
      }
      return value;
    }
    if (!j.more || !items.length) return "";
  }
  return "";
}

/**
 * 「我喜欢的音乐」快照：entries 是带收藏时间的编号顺序，known 是已拿到的曲目详情。
 * 找不到红心歌单或详情缺曲目编号时，回退到喜欢编号列表接口。
 */
async function likedSnapshot(refresh) {
  const user = requireAccount();
  const key = sessionKey(user.id);
  const ttl = refresh ? LIKED_TTL : LIKED_PAGE_TTL;
  if (likedCache?.key === key && Date.now() - likedCache.fetchedAt < ttl) return likedCache;
  let entries = null;
  let known = new Map();
  const playlistId = await likedPlaylistId(user);
  if (playlistId) {
    // n=0 只取 trackIds 和收藏时间，歌曲详情按当前页再补。
    const j = await api("/api/v6/playlist/detail", { id: id(playlistId), n: 0, s: 0 });
    const pl = j.playlist;
    if (pl) {
      const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
      known = new Map((pl.tracks || []).map((x) => [String(x.id), model.track(x, privileges.get(String(x.id)))]));
      if (Array.isArray(pl.trackIds) && pl.trackIds.length) {
        // 最新收藏在前；没有时间戳的条目排在最后，并保持接口原有顺序。
        entries = pl.trackIds
          .map((x) => ({ id: String(x.id), at: Number(x.at) || 0, added: model.timestamp(x.at) }))
          .sort((a, b) => b.at - a.at)
          .map(({ id: trackId, added }) => ({ id: trackId, added }));
      } else if (!Number(pl.trackCount) && Array.isArray(pl.trackIds)) {
        entries = [];
      } else if (known.size) {
        entries = [...known.keys()].map((trackId) => ({ id: trackId, added: "" }));
      }
    }
  }
  if (!entries) {
    entries = (await likedIds()).map((trackId) => ({ id: trackId, added: "" }));
    known = new Map();
  }
  const snapshot = { key, fetchedAt: Date.now(), entries, known };
  if (sessionKey(currentId()) === key) {
    likedCache = snapshot;
    // likedIds 的短缓存跟着排序结果走，isLiked 不用重新打接口。
    store.set("likedIds", entries.map((x) => x.id));
    store.set("likedAt", Date.now());
  }
  return snapshot;
}

async function likedIds() {
  const user = requireAccount();
  const cached = store.get("likedIds");
  if (Array.isArray(cached) && Date.now() - (store.get("likedAt") || 0) < LIKED_TTL) return cached;
  const j = await api("/api/song/like/get", { uid: user.id });
  const ids = (j.ids || []).map(String);
  store.set("likedIds", ids);
  store.set("likedAt", Date.now());
  return ids;
}

export async function liked({ offset = 0 }) {
  const start = offsetOf(offset);
  const snapshot = await likedSnapshot(start === 0);
  const slice = snapshot.entries.slice(start, start + PAGE);
  const missing = [...new Set(slice.map((x) => x.id).filter((x) => !snapshot.known.has(x)))];
  for (const track of await details(missing)) snapshot.known.set(track.id, track);
  return {
    tracks: slice.map(({ id: trackId, added }) => attachAdded(snapshot.known.get(trackId), added)),
    more: start + PAGE < snapshot.entries.length,
  };
}

export async function isLiked({ ids = [] }) {
  if (!hasSession()) return Object.fromEntries(ids.map((x) => [x, false]));
  const set = new Set(await likedIds());
  return Object.fromEntries(ids.map((x) => [x, set.has(String(x))]));
}

export async function like({ id: value, on }) {
  requireAccount();
  await api("/api/radio/like", { alg: "itembased", trackId: id(value), like: Boolean(on), time: "3" });
  store.remove("likedIds");
  store.remove("likedAt");
  likedCache = null;
}

export async function savedAlbums({ offset = 0 }) {
  requireAccount();
  const j = await api("/api/album/sublist", { limit: PAGE, offset: offsetOf(offset), total: true });
  const albums = (j.data || []).map((x) => ({ ...model.album(x), saved: true }));
  // 音乐库的原始数据读取路径要求数组；返回空数组时结束分页。
  // 分页信号挂在数组属性上：宿主按数组读，内部按 .more 翻页。
  const total = Number(j.total || 0);
  albums.more = albums.length > 0 && (total > 0 ? offsetOf(offset) + albums.length < total : albums.length === PAGE);
  return albums;
}

export async function saveAlbum({ id: value, on }) {
  requireAccount();
  await api(`/api/album/${on ? "sub" : "unsub"}`, { id: id(value) });
}

export async function recent() {
  requireAccount();
  const j = await api("/api/play-record/song/list", { limit: 50 });
  return (j.data?.list || []).filter((x) => x.data?.id).map((x) => model.track(x.data));
}

/** 心动模式的起点：优先接着最近播放，其次用第一首收藏 */
async function heartbeatSeed() {
  try {
    const [played] = await recent();
    if (played?.id) return String(played.id);
  } catch (e) {
    if (e.code === "signIn") throw e;
  }
  const [liked] = await likedIds();
  if (liked) return String(liked);
  fail("unavailable", "心动模式需要先收藏或播放一些歌曲");
}

export async function station({ id: value = "", seed = "" }) {
  if (String(value).split(":")[0] !== HEARTBEAT) fail("unsupported", "不支持这个电台");
  const user = requireAccount();
  const explicit = Boolean(seed);
  const start = seed ? id(seed) : await heartbeatSeed();
  const playlistId = await likedPlaylistId(user);
  if (!playlistId) fail("unavailable", "心动模式需要先收藏或播放一些歌曲");
  const j = await api("/api/playmode/intelligence/list", {
    songId: start, type: "fromPlayOne", playlistId, startMusicId: start, count: 100,
  });
  const seen = new Set([start]);
  const tracks = [];
  // seed 放队首：宿主换队列时看到队首正是正在播放的歌，会接着播完它而不是重新加载；
  // 续批时 seed 是队列最后一首，宿主追加时按 key 去重。
  if (explicit) {
    try {
      const [lead] = await details([start]);
      if (lead && !lead.unavailable) tracks.push(lead);
    } catch (e) {
      if (e.code === "signIn") throw e;
    }
  }
  for (const item of j.data || []) {
    const song = item?.songInfo;
    if (!song?.id || seen.has(String(song.id))) continue;
    seen.add(String(song.id));
    tracks.push(model.track(song, song.privilege));
  }
  if (!tracks.length) fail("unavailable", "心动模式暂时没有可推荐的歌曲");
  return { tracks, more: true };
}

export async function home() {
  const j = await api("/api/personalized/playlist", { limit: 24, total: true, n: 1000 });
  const sections = [];
  if (hasSession()) {
    // 宿主把 modes 画成首页大卡/小行。心动模式放第一个，后面跟我喜欢的音乐和最近播放。
    const modes = [{ title: t("心动模式"), subtitle: t("接着当前歌曲继续推荐"), station: HEARTBEAT }];
    const account = store.get("account");
    if (account?.id) {
      try {
        const listId = await likedPlaylistId(account);
        if (listId) {
          // 宿主大卡（_CoversHero）优先用 tracks 的封面：
          // 传前几首收藏的歌，封面跟着收藏变化，比静态歌单封面鲜活；
        // playlist 也要传——点卡片进歌单页，播放按钮播整个歌单。
          let cover = "";
          let sample = [];
          try {
            const d = await api("/api/v6/playlist/detail", { id: listId, n: 3 });
            const pl = d.playlist || {};
            sample = (pl.tracks || []).slice(0, 3);
            cover = sample[0]?.al?.picUrl || pl.coverImgUrl || "";
          } catch (_) { /* 拿不到就只传 playlist id */ }
          modes.push({
            title: t("我喜欢的音乐"),
            subtitle: t("从你收藏的歌曲继续"),
            playlist: listId,
            ...(sample.length ? { tracks: sample.map(model.track) } : {}),
            ...(cover ? { imageUrl: cover } : {}),
          });
        }
      } catch (_) { /* 取不到就不放这一项 */ }
    }
    try {
      const tracks = (await recent()).slice(0, 50);
      if (tracks.length) modes.push({ title: t("最近播放"), subtitle: t("接着上次的收听"), tracks });
    } catch (_) { /* 取不到就不放这一项 */ }
    sections.push({ style: "modes", modes });
    sections.push({ title: t("每日推荐"), links: [{ title: t("每日推荐歌曲"), page: "daily", subtitle: t("根据你的听歌喜好更新") }] });
  }
  sections.push({ title: t("推荐歌单"), style: "shelf", playlists: (j.result || []).map((x) => model.playlist(x, currentId())) });
  sections.push({ title: t("发现音乐"), links: [{ title: t("排行榜"), page: "charts" }, { title: t("最新专辑"), page: "new-albums" }, { title: t("热门歌单"), page: "playlists:全部:0" }] });
  return { title: t("网易云音乐"), sections };
}

function coverUrl(url, size = 512) {
  const value = String(url || "").replace(/^http:\/\//, "https://").split("?")[0];
  return /\.music\.126\.net\//.test(value) ? `${value}?param=${size}y${size}` : value;
}

async function chartsPage() {
  const j = await api("/api/toplist/detail/v2");
  const sections = [];
  for (const group of j.data || []) {
    const list = (group.list || []).filter((item) => item.id && item.targetType === "PLAYLIST");
    if (!list.length) continue;
    if (group.displayType === "TOP_3") {
      sections.push({
        title: group.name,
        style: "charts",
        playlists: list.map((item) => ({
          id: String(item.id),
          name: item.name,
          imageUrl: coverUrl(item.coverUrl),
          description: item.updateFrequency || "",
          tracks: (item.tracks || []).slice(0, 3).map((song, index) => ({
            id: `${item.id}-${index}`,
            name: song.first || "",
            artists: [{ id: "", name: song.second || "" }],
          })),
        })),
      });
    } else {
      sections.push({
        title: group.name,
        style: "grid",
        playlists: list.map((item) => ({
          id: String(item.id),
          name: item.name,
          imageUrl: coverUrl(item.coverUrl || item.firstCoverUrl),
          subtitle: item.updateFrequency || "",
        })),
      });
    }
  }
  return { title: t("排行榜"), sections };
}

export async function browse({ page = "" }) {
  if (page === "cloud" || page.startsWith("cloud:")) {
    requireAccount();
    const rawOffset = page === "cloud" ? "0" : page.slice(6);
    if (!/^\d+$/.test(rawOffset) || !Number.isSafeInteger(Number(rawOffset))) fail("unsupported", "不支持这个发现页面");
    const offset = Number(rawOffset);
    const j = await api("/api/v1/cloud/get", { limit: PAGE, offset });
    if (!Array.isArray(j.data)) fail("failed", "网易云返回了无法识别的响应，请稍后重试");
    const next = offset + j.data.length;
    const more = j.data.length > 0 && (j.hasMore == null ? Number(j.count) > next : j.hasMore === true || j.hasMore === 1);
    const sections = [{ title: t("我的云盘"), tracks: j.data.map((x) => model.cloudTrack(x)), empty: t("云盘中还没有歌曲") }];
    const links = [];
    if (offset > 0) links.push({ title: t("上一页"), page: `cloud:${Math.max(0, offset - PAGE)}` });
    if (more) links.push({ title: t("下一页"), page: `cloud:${next}` });
    if (links.length) sections.push({ links });
    return {
      title: t("我的云盘"), sections,
      tabs: [{ title: t("热门歌单"), page: "" }, { title: t("我的云盘"), page: "cloud", selected: true }],
      // 新版宿主的发现页通过 filters 翻页，保留 links 兼容旧版页面。
      filters: links.length ? [links] : [],
    };
  }
  if (page === "daily") {
    requireAccount();
    return { title: t("每日推荐歌曲"), sections: [{ tracks: await dailyTracks() }] };
  }
  // 上游新发现页使用单数 chart；保留旧 page=charts，兼容已有导航和外部链接。
  if (page === "charts" || page === "chart") return chartsPage();
  if (page === "new-albums") {
    const j = await api("/api/discovery/newAlbum");
    return { title: t("最新专辑"), sections: [{ style: "grid", albums: (j.albums || []).map(model.album) }] };
  }
  const [prefix, category = "全部", offset = "0"] = page.split(":");
  if (page && prefix !== "playlists") fail("unsupported", "不支持这个发现页面");
  const start = offsetOf(offset);
  const j = await api("/api/playlist/list", { cat: category, order: "hot", limit: 30, offset: start, total: true });
  const sections = [{ style: "grid", playlists: (j.playlists || []).map((x) => model.playlist(x, currentId())) }];
  if (j.more) sections.push({ links: [{ title: t("下一页"), page: `playlists:${category}:${start + 30}` }] });
  return {
    title: t("热门歌单"), sections,
    tabs: [...["全部", "华语", "欧美", "日语", "韩语", "轻音乐", "古典", "电子"].map((title) => ({ title: t(title), page: `playlists:${title}:0`, selected: title === category })), { title: t("我的云盘"), page: "cloud" }],
  };
}

export async function stream({ id: value, quality = "high" }) {
  const mode = qualityOf('netease');
  const songId = id(value);
  const requestLevel = async (level) => {
    const j = await api("/api/song/enhance/player/url/v1", { ids: JSON.stringify([songId]), level, encodeType: "flac" });
    const s = j.data?.[0];
    if (!s?.url || (s.freeTrialInfo && s.freeTrialInfo !== "null")) return null;
    if (!/^https?:\/\//i.test(s.url) || detectTrialUrl(s.url)) return null;
    const returnedLevel = String(s.level || level).toLowerCase();
    const returnedTier = ['hires', 'lossless', 'jyeffect', 'sky', 'jymaster', 'master'].includes(returnedLevel) || Number(s.br) >= 700000
      ? 'flac'
      : (['exhigh', 'high'].includes(returnedLevel) || Number(s.br) >= 200000 ? '320k' : '128k');
    return { s, returnedTier };
  };
  const formatResult = ({ s, returnedTier }) => {
    const resultQuality = returnedTier === 'flac' ? 'lossless' : returnedTier === '320k' ? 'high' : 'standard';
    return {
      url: s.url.replace(/^http:\/\//i, "https://"),
      type: s.type || (returnedTier === 'flac' ? 'flac' : 'mp3'),
      quality: resultQuality,
      bitRate: s.br || (returnedTier === 'flac' ? 1411200 : returnedTier === '320k' ? 320000 : 128000),
      size: s.size || 0,
    };
  };
  if (mode === 'auto_best') {
    const levels = ['standard', 'exhigh', 'lossless'];
    const settled = await Promise.allSettled(levels.map((level) => requestLevel(level)));
    const usable = [];
    let firstError = null;
    settled.forEach((item, index) => {
      if (item.status === 'fulfilled') {
        if (item.value) usable.push({ ...item.value, index, rank: qualityRank(item.value.returnedTier) });
      } else if (!firstError) {
        firstError = item.reason;
      }
    });
    usable.sort((a, b) => (b.rank - a.rank) || (b.index - a.index));
    if (usable.length) return formatResult(usable[0]);
    if (firstError) throw firstError;
  } else {
    const level = mode === 'lossless' ? 'lossless' : mode === 'high' ? 'exhigh' : 'standard';
    const fixedTier = normalizeCoreQuality(qualityModeBand(mode));
    const got = await requestLevel(level);
    if (got && qualityRank(got.returnedTier) >= qualityRank(fixedTier)) return formatResult(got);
  }
  fail("unavailable", hasSession() ? "此歌曲需要会员、单独购买，或当前地区无版权；不会以试听片段代替完整歌曲" : "此歌曲需要登录或相应会员权限，请先扫码登录网易云音乐");
}

const lyricText = (value) => typeof value === "string" ? value : value?.lyric || "";
// 网易云会用「暂无歌词」「纯音乐」等占位行代替空歌词，不能只判断字符串是否为空。
const LYRIC_PLACEHOLDER = /^(暂无歌词|无歌词|纯音乐|纯音乐，?请欣赏)$/;
function missingOnlineLyrics(lrc, response) {
  if (response?.nolyric || response?.uncollected) return true;
  const text = lrc.replace(/\[[^\]]*\]/g, "").trim();
  return !text || LYRIC_PLACEHOLDER.test(text);
}

// 逐字歌词（yrc）的行头是 [行起点ms,行时长ms]，字级时间标签是 (字起点,字时长,未知)。
const LYRIC_LINE = /^\[(\d+),(\d+)\](.*)$/;
const LYRIC_WORD_TAG = /\((\d+),(\d+),\d+\)/g;
const LYRIC_TAG = /^\[[a-z]+:.*\]$/i;
const LEADING_TAGS = /^(?:\[[^\]]*\]|\(\d+,\d+,\d+\))+/;
const TRANSLATION_TOLERANCE = 800;

function parseLrcLines(text) {
  const map = new Map();
  for (const raw of String(text || "").split("\n")) {
    const line = raw.trim();
    const match = /^\[(\d+):(\d+)(?:[.:](\d+))?\](.*)$/.exec(line);
    if (!match) continue;
    const [, minutes, seconds, fraction = "0", body] = match;
    if (!body.trim()) continue;
    const start = Number(minutes) * 60000 + Number(seconds) * 1000 + Number(fraction.padEnd(3, "0").slice(0, 3));
    if (!map.has(start)) map.set(start, { at: start, text: body });
  }
  return [...map.values()].sort((a, b) => a.at - b.at);
}

function matchTranslation(list, start, end) {
  let best = null;
  let distance = TRANSLATION_TOLERANCE;
  for (const item of list) {
    const gap = Math.abs(item.at - start);
    if (gap <= distance) {
      distance = gap;
      best = item;
    }
  }
  if (best) return best.text;
  const inside = list.find((item) => item.at > start && item.at < end);
  return inside ? inside.text : "";
}

// 把 yrc 转成宿主优先读取的 lines[].words；没有逐字标签的行走行级降级。
function parseYrc(yrc, translationLrc = "") {
  const translation = parseLrcLines(translationLrc);
  const lines = [];
  const byStart = new Map();
  for (const raw of String(yrc || "").split("\n")) {
    const text = raw.trim();
    if (!text || LYRIC_TAG.test(text)) continue;
    const match = LYRIC_LINE.exec(text);
    if (!match) continue;
    const start = Number(match[1]);
    const end = start + Number(match[2]);
    const content = match[3];
    const words = [];
    // 只在合法时间标签处切分，普通括号、嵌套文字和不完整标签都原样留在正文里。
    const tags = [...content.matchAll(LYRIC_WORD_TAG)];
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      const [, wordStart, wordDuration] = tag;
      const body = content.slice(tag.index + tag[0].length, tags[i + 1]?.index ?? content.length);
      if (!body) continue;
      const at = Number(wordStart);
      words.push({ start: at, end: at + Number(wordDuration), text: body });
    }
    const body = words.length ? words.map((word) => word.text).join("") : content.replace(LEADING_TAGS, "");
    if (!body.trim()) continue;
    const line = { start, end, text: body };
    const translated = matchTranslation(translation, start, end);
    if (translated) line.translation = translated;
    if (words.length) line.words = words;
    // 同一起点的多段合并，避免宿主在同一时刻反复跳行。
    const existing = byStart.get(start);
    if (existing) {
      existing.text += body;
      if (words.length) existing.words = [...(existing.words || []), ...words];
      existing.end = Math.max(existing.end, end);
      continue;
    }
    byStart.set(start, line);
    lines.push(line);
  }
  lines.sort((a, b) => a.start - b.start);
  return lines.length ? lines : undefined;
}

export async function lyrics({ id: value }) {
  const songId = id(value);
  const j = await api("/api/song/lyric", { id: songId, tv: -1, lv: -1, rv: -1, kv: -1, _nmclfl: 1 });
  let lrc = j.lrc?.lyric || "";
  let translation = j.tlyric?.lyric || "";
  // yrc 带逐字时间；取不到就只交行级 lrc，由宿主退回逐行滚动。
  let lines = parseYrc(lyricText(j.yrc), translation);
  // 云盘歌曲没有在线歌词时，读取上传文件内嵌的歌词；普通曲库文件不带歌词。
  const account = hasSession() ? store.get("account") : null;
  if (missingOnlineLyrics(lrc, j) && account?.id) {
    try {
      const cloud = await api("/api/cloud/lyric/get", { userId: account.id, songId, lv: -1, kv: -1 });
      const embedded = lyricText(cloud.lrc);
      if (embedded.trim()) {
        lrc = embedded;
        translation = lyricText(cloud.tlyric);
        // 内嵌歌词通常没有逐字信息，换源后不能沿用上一首的 words。
        lines = undefined;
      }
    } catch (_) { /* 内嵌歌词是可选的，取不到时保持无歌词 */ }
  }
  const setting = typeof host.setting === "function" ? host.setting("hideLyricTranslation") : false;
  const hideTranslation = setting === true || setting === "true" || setting === 1 || setting === "1";
  const result = { lrc, translation: hideTranslation ? "" : translation };
  if (lines) {
    result.lines = hideTranslation ? lines.map(({ translation: _, ...rest }) => rest) : lines;
  }
  return result;
}

/**
 * 歌曲评论：热门评论取接口返回的 hotComments（精选，不分页），最新评论按 offset 翻页。
 * 宿主只读展示，不发送也不点赞（按上游范围）。
 */
export async function comments({ id: value, sort = "new", offset = 0 }) {
  const songId = id(value);
  const start = offsetOf(offset);
  const hot = sort === "hot";
  const j = await api(`/api/v1/resource/comments/R_SO_4_${songId}`, { rid: songId, limit: COMMENT_PAGE, offset: start });
  const list = hot ? j.hotComments : j.comments;
  return {
    comments: (Array.isArray(list) ? list : []).map(model.comment),
    total: Number(j.total) || 0,
    more: hot ? false : Boolean(j.more),
  };
}

/** 回落取址需要歌名、歌手和时长；失败返回 null，由调用方决定是否放弃 */
export async function detail(value) {
  try {
    const songId = id(value);
    const j = await api("/api/v3/song/detail", { c: JSON.stringify([{ id: songId }]) });
    const song = j.songs?.[0];
    if (!song) return null;
    return {
      title: song.name || "",
      artist: (song.ar || []).map((x) => x.name).filter(Boolean).join(" / "),
      duration: Math.round((song.dt || 0) / 1000),
    };
  } catch (_) {
    return null;
  }
}

const songPageURL = (songId) => `https://music.163.com/song?id=${id(songId)}`;
const canCopySongLink = (track) =>
  (!track?.source || track.source === "netease") && /^0*[1-9]\d*$/.test(String(track?.id ?? ""));

export function trackMenu({ track } = {}) {
  const items = [
    { id: "heartbeat", title: t("从这里开始心动模式") },
    { id: "open-netease", title: t("在网易云音乐网页打开") },
  ];
  if (canCopySongLink(track)) items.push({ id: "copy-song-link", title: t("复制歌曲链接") });
  return items;
}

export function menuAction({ id: action, track }) {
  if (action === "heartbeat") return { station: { id: HEARTBEAT, seed: id(track?.id) } };
  if (action === "copy-song-link") {
    if (!canCopySongLink(track)) fail("unavailable", "无效的网易云资源编号");
    return { copy: songPageURL(track.id) };
  }
  if (action !== "open-netease") fail("unsupported", "未知菜单操作");
  host.openURL(songPageURL(track.id));
  return {};
}

const reportable = (track) => {
  const songId = String(track?.id ?? "");
  if (!/^\d+$/.test(songId)) return "";
  if (track.source && track.source !== "netease") return "";
  return songId;
};

export async function nowPlaying({ track } = {}) {
  const songId = reportable(track);
  if (!songId) return;
  await report([{ action: "startplay", json: { id: Number(songId), type: "song", mainsite: "1", mainsiteWeb: "1", content: "id=" } }]);
}

// 3.2+ 宿主在播放结束时调用 playEnded，同一遍不再用 scrobble 重复上报。
function hostCallsPlayEnded() {
  try {
    return typeof host !== "undefined" && typeof host.player?.play === "function";
  } catch (_) {
    return false;
  }
}

export async function scrobble({ track, played } = {}) {
  if (hostCallsPlayEnded()) return;
  const songId = reportable(track);
  if (!songId) return;
  const seconds = Math.max(1, Math.round((Number(played) || 0) / 1000));
  await report([{
    action: "play",
    json: {
      download: 0, end: "playend", id: Number(songId), sourceId: "", time: seconds,
      type: "song", wifi: 0, source: "list", mainsite: "1", mainsiteWeb: "1", content: "id=",
    },
  }]);
}

// 网易云按每次上报的 time 累加收听时长，所以时长要在一遍播放结束时按实际听到的
// 秒数上报（playEnded），不能取 scrobble 阈值那一刻的值——那时往往只放了一半。
const LONG_TRACK_MS = 4 * 60 * 1000;
const MIN_LISTEN_MS = 30 * 1000;

// 计不计这一次沿用宿主原来的判定：曲长短于 30 秒的歌不计，其余听满半首（长曲最多
// 按 4 分钟）；宿主没给时长时退回 30 秒下限。
const worthReporting = (durationMs, playedMs) => {
  if (!(durationMs > 0)) return playedMs >= MIN_LISTEN_MS;
  if (durationMs < MIN_LISTEN_MS) return false;
  return playedMs >= Math.min(durationMs / 2, LONG_TRACK_MS);
};

export async function playEnded({ track, played } = {}) {
  if (!hostCallsPlayEnded()) return;
  const songId = reportable(track);
  if (!songId) return;
  const duration = Number(track?.duration) || 0;
  const listened = Number(played) || 0;
  if (!worthReporting(duration, listened)) return;
  const seconds = Math.max(1, Math.round(listened / 1000));
  await report([{
    action: "play",
    json: {
      download: 0, end: "playend", id: Number(songId), sourceId: "", time: seconds,
      type: "song", wifi: 0, source: "list", mainsite: "1", mainsiteWeb: "1", content: "id=",
    },
  }]);
}
