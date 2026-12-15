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
export async function home() { unsupported('首页推荐'); }
export async function browse() { unsupported('发现页'); }
export async function playlists() { return []; }
export async function playlist({ id: value }) { return { id: value, title: '', tracks: [] }; }
export async function liked({ offset = 0 } = {}) { return { tracks: [], more: false }; }
export async function savedAlbums({ offset = 0 } = {}) { return { albums: [], more: false }; }
export async function isLiked({ ids = [] } = {}) { return Object.fromEntries(ids.map((id) => [id, false])); }
export async function like({ id: value, on }) { return { ok: false }; }
export async function comments({ id: value, sort = 'new', offset = 0 } = {}) { return { comments: [], more: false }; }
