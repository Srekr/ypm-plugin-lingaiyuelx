// 汽水音乐 provider（沙箱侧薄层）
// 汽水接口需要 x-helios/x-medusa 签名，而签名服务是裸 IP + 非标端口，沙箱 fetch 走系统代理会被拦。
// 所以真正的协议请求交给本地 47800 控制台（Node 进程）完成，这里只做 HTTP 调用 + 数据整形。
// 控制台桥：console/qishui.mjs，接口：/api/qishui/*

import { t } from '../netease/i18n.js';

const CONSOLE = 'http://127.0.0.1:47800';

function fail(code, message) {
  throw Object.assign(new Error(t(message)), { code });
}

async function call(path, options = {}) {
  let res;
  try {
    res = await fetch(CONSOLE + path, {
      ...options,
      signal: AbortSignal.timeout(options.timeout || 30000),
    });
  } catch (_) {
    fail('failed', '无法连接本地控制台，请确认 YesPlayMusic 已打开且插件控制台正在运行');
  }
  let body;
  try { body = await res.json(); } catch { fail('failed', '本地控制台返回了无法识别的数据'); }
  if (!res.ok || body?.error) fail(body?.code || 'failed', body?.error || '汽水音乐请求失败（HTTP ' + res.status + '）');
  return body;
}

const q = (params) => '?' + new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();

function validId(value) {
  const id = String(value ?? '').replace(/^qishui:/, '');
  if (!id) fail('unavailable', '无效的汽水歌曲编号');
  return id;
}

export async function account() {
  try {
    const r = await call('/api/qishui/account', { timeout: 8000 });
    return r.account || null;
  } catch { return null; }
}

export async function signIn() {
  const deadline = Date.now() + 8 * 60 * 1000;
  let lastToken = '';
  let lastQr = '';
  try {
    while (Date.now() < deadline) {
      host.signInPrompt({ text: t('正在获取汽水音乐登录二维码…') });
      const started = await call('/api/qishui/qr', { method: 'POST' });
      lastToken = started.token;
      lastQr = started.qr;
      host.signInPrompt({ qr: lastQr, text: t('请用「抖音 App」扫码登录（不要用汽水 App，否则程序无法完成登录）') });
      const created = Date.now();
      let expired = false;
      // 单个二维码轮询约 2 分钟，之后换新码。2.5s 间隔对齐上游，避免触发限流。
      let verifying = 0;
      for (let i = 0; i < 80 && Date.now() - created < 120000; i++) {
        await new Promise((r) => setTimeout(r, 2500));
        let r;
        try { r = await call('/api/qishui/check' + q({ token: lastToken }), { timeout: 12000 }); }
        catch (e) {
          if (e.code === 'failed') continue; // 网络抖动，继续轮询
          throw e; // loginState 等明确错误直接呈现给用户，不再静默重试
        }
        if (r.status === 'waiting') {
          host.signInPrompt({ qr: lastQr, text: t('等待扫码：请务必用抖音 App 扫码（汽水 App 扫码程序收不到确认）') });
        } else if (r.status === 'scanned') {
          host.signInPrompt({ qr: lastQr, text: t('已扫码，请在手机上确认登录') });
        } else if (r.status === 'needVerify') {
          verifying++;
          host.signInPrompt({
            qr: lastQr,
            text: t(verifying === 1 ? '已扫码，请在手机抖音 App 里完成安全验证（可能需要输入验证码）' : '等待手机端完成安全验证…'),
          });
        } else if (r.status === 'confirmed') {
          // 登录成功就切到汽水：否则 activeAccountProvider 仍指向网易云，
          // 音乐库/歌单读的是旧平台，用户会以为「登录了却看不到收藏」。
          call('/api/activeProvider', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'qishui' }) }).catch(() => {});
          host.signInPrompt({ text: t('登录成功') });
          return r.account;
        } else if (r.status === 'expired') {
          expired = true;
          host.signInPrompt({ text: t('二维码已过期，正在刷新…') });
          break;
        }
      }
      if (expired) continue;
    }
    fail('signIn', '扫码登录超时，请重新点击登录');
  } finally {
    host.signInPrompt();
  }
}

export function signOut() {
  call('/api/qishui/logout', { method: 'POST' }).catch(() => {});
}

export async function clearAll() {
  call('/api/qishui/logout', { method: 'POST' }).catch(() => {});
}

export async function search({ query = '', kind = 'tracks', offset = 0 }) {
  const text = String(query || '').trim();
  if (!text) return { [kind]: [], more: false };
  const r = await call('/api/qishui/search' + q({ q: text, kind, offset }));
  return { [kind]: r[kind] || [], more: Boolean(r.more), total: r.total };
}

export async function suggest({ query = '' }) {
  const r = await call('/api/qishui/suggest' + q({ query })).catch(() => ({ items: [] }));
  return r.items || [];
}

export async function stream({ id: value, quality = 'high' }) {
  const id = validId(value);
  const r = await call('/api/qishui/stream' + q({ id, quality }));
  if (!/^https?:\/\//i.test(r.url || '')) fail('unavailable', '汽水音乐未返回有效的音频地址');
  return {
    url: r.url,
    type: r.type || 'm4a',
    quality: r.quality || '',
    bitRate: r.bitRate || 0,
    size: r.size || 0,
  };
}

export async function lyrics({ id: value }) {
  const id = validId(value);
  const r = await call('/api/qishui/lyrics' + q({ id })).catch(() => ({ lrc: '', translation: '' }));
  return { lrc: r.lrc || '', translation: r.translation || '' };
}

export async function detail(value) {
  const id = validId(value);
  const r = await call('/api/qishui/detail' + q({ id })).catch(() => ({ track: null }));
  return r.track || null;
}

// 以下能力汽水桥暂未实现：抛错让宿主的分派逻辑跳过本音源、回退到其他音源，
// 而不是返回空对象把首页/发现页变成空白。
function unsupported(what) {
  fail('unsupported', '汽水音乐暂未开放' + what + '，该功能将由其他音源提供');
}
/** 汽水首页：把「听歌模式」的场景歌单直接放到首页。
 *  homeOrder 把当前账号（qishui）排第一，所以登录汽水后首页就是这个。
 *  prefs.json homeLayout 只允许 modes / shelf，所以只返回这两种 section；
 *  裸 links / tabs 会被宿主过滤，不要再往里加。 */
export async function home() {
  const sections = [];

  // 场景卡：modes 是首页确定渲染的类型。每张卡直接带 tracks，宿主点「播放」
  // 就能立刻播这些曲目——比 playlist/station 更可靠（宿主对 mode 卡播放按钮
  // 直接消费 tracks，不依赖 id 展开链路）。
  try {
    const { modes } = await feedModes();
    if (modes.length) {
      const featured = modes.slice(0, 8);
      // 用官方场景推荐队列（song-tab + feed_preference）拿该场景的真实曲目，
      // 这才是 SodaM「听歌模式」的连续播放内容，而不是随便一个歌单的歌。
      const cards = await Promise.all(featured.map(async (m) => {
        const card = {
          title: m.name,
          subtitle: m.description || t('点击按这个模式听歌'),
          imageUrl: m.coverUrl || '',
        };
        try {
          const feed = await sceneTracks({ sceneModeId: m.sceneModeId, subQueueType: m.subQueueType, first: true });
          if (feed.tracks.length) card.tracks = feed.tracks.slice(0, 30);
        } catch (_) { /* 单个场景拿不到曲目就只展示卡片 */ }
        return card;
      }));
      sections.push({ style: 'modes', modes: cards });
    }
  } catch (_) { /* 场景拿不到就不放这一块 */ }

  // 场景歌单流：discoverMix 返回真实汽水歌单，点击进详情页可播放。
  try {
    const mix = await discoverMix({ blockType: 'scene_mode', count: 24 });
    if (mix.playlists.length) {
      sections.push({ title: t('听歌模式 · 为你推荐'), style: 'shelf', playlists: mix.playlists });
    }
  } catch (_) { /* 内容流失败不影响场景卡 */ }

  // 我的歌单
  try {
    const mine = await playlists();
    if (mine.length) {
      sections.push({ title: t('我的歌单'), style: 'shelf', playlists: mine.slice(0, 24) });
    }
  } catch (_) { /* 忽略 */ }

  if (!sections.length) unsupported('首页推荐');
  return { title: t('汽水音乐'), sections };
}

export async function browse() { unsupported('发现页'); }

// 已登录账号的歌单 / 收藏：走 47800 控制台签名桥（见 console/qishui.mjs）。
// 歌单 id 保持汽水原始 id，index.js 会统一加 qishui: 命名空间。
export async function playlists() {
  try {
    const r = await call('/api/qishui/playlists', { timeout: 15000 });
    return (r.playlists || []).map((p) => ({
      id: p.id,
      name: p.name,
      title: p.name,
      coverUrl: p.coverUrl || '',
      count: p.count || 0,
      type: p.type || 0,
    }));
  } catch { return []; }
}

export async function playlist({ id: value, cursor = '', type = 0 } = {}) {
  const pid = String(value || '').replace(/^qishui:/, '');
  if (!pid) fail('unavailable', '无效的汽水歌单编号');
  const r = await call('/api/qishui/playlist' + q({ id: pid, cursor, type }), { timeout: 15000 });
  return {
    id: pid,
    name: r.playlist?.name || '',
    title: r.playlist?.name || '',
    coverUrl: r.playlist?.coverUrl || '',
    tracks: r.tracks || [],
    more: Boolean(r.more),
    cursor: r.cursor || '',
  };
}

export async function liked({ offset = 0 } = {}) {
  try {
    const r = await call('/api/qishui/liked' + q({ offset }), { timeout: 15000 });
    return { tracks: r.tracks || [], more: Boolean(r.more) };
  } catch { return { tracks: [], more: false }; }
}

/** 听歌模式列表（45 个场景）：name/subQueueType 足够定位一个场景 */
export async function feedModes() {
  const r = await call('/api/qishui/feedModes', { timeout: 20000 });
  return { modes: r.modes || [], groups: r.groups || [] };
}

/** 场景内容流：blockType 用 feedModes 返回的 subQueueType */
export async function discoverMix({ blockType = 'scene_mode', subChannelId = 0, cursor = '', count = 20 } = {}) {
  const r = await call('/api/qishui/discoverMix' + q({ blockType, subChannelId, cursor, count }), { timeout: 20000 });
  return {
    playlists: (r.playlists || []).map((p) => ({
      id: p.id,
      name: p.name,
      title: p.name,
      coverUrl: p.coverUrl || '',
      count: p.count || 0,
      description: p.description || '',
      type: p.type || 0,
    })),
    more: Boolean(r.more),
    cursor: r.cursor || '',
  };
}

/** 听歌模式场景歌曲流：点场景直接连续播放的真实曲目（对齐 SodaM） */
export async function sceneTracks({ sceneModeId = 0, subQueueType = '', cursor = '', played = [], first = false } = {}) {
  const params = { sceneModeId, subQueueType, cursor, first: first ? 1 : '' };
  if (played.length) params.played = JSON.stringify(played);
  const r = await call('/api/qishui/sceneTracks' + q(params), { timeout: 25000 });
  return {
    tracks: (r.tracks || []).map((x) => ({
      ...x,
      id: String(x.id || '').startsWith('qishui:') ? x.id : 'qishui:' + x.id,
    })),
    more: Boolean(r.more),
    cursor: r.cursor || '',
  };
}

export async function savedAlbums({ offset = 0 } = {}) { return { albums: [], more: false }; }
export async function isLiked({ ids = [] } = {}) { return Object.fromEntries(ids.map((id) => [id, false])); }
export async function like({ id: value, on }) { return { ok: false }; }
export async function comments({ id: value, sort = 'new', offset = 0 } = {}) { return { comments: [], more: false }; }
