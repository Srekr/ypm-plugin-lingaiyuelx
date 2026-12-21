// 洛雪音源订阅、真实播放检查与自动禁用。
//
// 订阅来源为 liuyunss/LX-source、pdone/lx-music-source、
// dialen2/lx-music-source 与 Miao-moe/Lumen-Music-Source；
// 按仓库检测结果或直连主脚本导入音源并去重。
// 同步后对每条实际播放地址发 Range 请求，确认
// 返回的是音频字节而不是 522/HTML/空响应，再把结果写到
// plugin-data/multisource/files/luoxue/health.json 供播放器进程读取。
import {
  detectTrialUrl, parseAudioDuration, evaluatePlaybackClip,
  evaluateAudioQuality, qualityRank, qualityLabel, CORE_QUALITIES,
  normalizeCoreQuality, normalizeQualityMode, qualityModeBand,
} from '../shared/audio-probe.js';

const SUBSCRIPTION_REPOS = [
  {
    id: 'liuyunss/LX-source',
    repo: 'https://github.com/liuyunss/LX-source',
    slug: 'liuyunss/LX-source',
    branch: 'master',
    detection: 'readme-status',
    priority: 0,
  },
  {
    id: 'pdone/lx-music-source',
    repo: 'https://github.com/pdone/lx-music-source',
    slug: 'pdone/lx-music-source',
    branch: 'main',
    healthBranch: 'health-status',
    detection: 'health-state',
    priority: 1,
  },
  {
    id: 'dialen2/lx-music-source',
    repo: 'https://github.com/dialen2/lx-music-source',
    slug: 'dialen2/lx-music-source',
    branch: 'main',
    detection: 'direct-script',
    file: 'lx-source.js',
    label: 'Dialen音源',
    priority: 2,
  },
  {
    id: 'Miao-moe/Lumen-Music-Source',
    repo: 'https://github.com/Miao-moe/Lumen-Music-Source',
    slug: 'Miao-moe/Lumen-Music-Source',
    branch: 'main',
    detection: 'direct-script',
    file: 'lumen.js',
    label: '拾光音源',
    priority: 3,
  },
];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36';

function allSubscriptionSpecs(sub) {
  return [
    ...SUBSCRIPTION_REPOS.map((item) => ({ ...item, custom: false })),
    ...normalizeCustomRepoList(sub && sub.customRepos),
  ];
}

const SUB_FILE = 'luoxue/subscription.json';
const HEALTH_FILE = 'luoxue/health.json';
const EVALUATION_FILE = 'luoxue/evaluation.json';
const HEALTH_VERSION = 3;

const SYNC_INTERVAL = 6 * 60 * 60 * 1000;
const RETRY_GUARD = 10 * 60 * 1000;
const FETCH_TIMEOUT = 10000;
// 与播放器回落阈值保持一致，避免把超过运行期上限的慢源写进路由表
const SOURCE_TIMEOUT = 5000;
const PROBE_TIMEOUT = 2500;
// 检查节拍：同一音源的相邻请求留间隔，多后端源内部会自行扇出后端，间隔更长并串行跑。
const CELL_GAP_MS = 300;
const MULTI_CELL_GAP_MS = 1200;
const PLATFORM_GAP_MS = 500;
const MULTI_PLATFORM_GAP_MS = 1500;
const MULTI_SOURCE_GAP_MS = 1500;
const PENDING_GRACE_MS = 3000;
const EXTRA_PROXY_PREFIXES = ['https://ghproxy.net/'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pendingSourceRuns = new WeakMap();

const SAMPLE_TRACKS = {
  wy: [
    {
      title: '我对缘分小心翼翼',
      info: {
        id: '3353437817', musicId: '3353437817', songmid: '3353437817', rid: '3353437817',
        songId: '3353437817', songMid: '3353437817', mid: '3353437817',
        name: '我对缘分小心翼翼', title: '我对缘分小心翼翼', artist: '林俊杰', singer: '林俊杰',
        album: '我对缘分小心翼翼', albumName: '我对缘分小心翼翼', duration: 282, interval: 282, source: 'wy',
        hash: '3353437817', FileHash: '3353437817', HQFileHash: '', SQFileHash: '',
      },
    },
  ],
  tx: [
    {
      title: '我对缘分小心翼翼',
      info: {
        id: '001xu6nK47SZjH', musicId: '001xu6nK47SZjH', songmid: '001xu6nK47SZjH', rid: '001xu6nK47SZjH',
        songId: '001xu6nK47SZjH', songMid: '001xu6nK47SZjH', mid: '001xu6nK47SZjH',
        strMediaMid: '001xu6nK47SZjH', mediaMid: '001xu6nK47SZjH',
        name: '我对缘分小心翼翼', title: '我对缘分小心翼翼', artist: '林俊杰', singer: '林俊杰',
        album: '我对缘分小心翼翼（影视剧《逐玉》主题曲）', albumName: '我对缘分小心翼翼（影视剧《逐玉》主题曲）', duration: 282, interval: 282, source: 'tx',
        hash: '001xu6nK47SZjH', FileHash: '001xu6nK47SZjH', HQFileHash: '', SQFileHash: '',
      },
    },
  ],
};

/** 与 shared/luoxue.js 的 fingerprint 保持一致：FNV-1a 32 位十六进制 */
export function fingerprint(text) {
  let hash = 2166136261;
  const str = String(text ?? '');
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function cleanMarkdownLabel(value) {
  return String(value || '')
    .replace(/[*_`~]/g, '')
    .replace(/[（(].*$/, '')
    .trim();
}

function expandSourceUrls(url) {
  const urls = [url];
  const add = (value) => {
    if (value && !urls.includes(value)) urls.push(value);
  };
  let parsed;
  try { parsed = new URL(url); } catch { return urls; }
  const jsdelivr = parsed.pathname.match(/^\/gh\/([^/]+)\/([^/@]+)@([^/]+)\/(.+\.js)$/i);
  if (jsdelivr) {
    const [, owner, repo, branch, file] = jsdelivr;
    add(`https://testingcf.jsdelivr.net/gh/${owner}/${repo}@${branch}/${file}`);
    const raw = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${file}`;
    add(raw);
    add('https://gh-proxy.com/' + raw);
    return urls;
  }
  const rawMatch = url.match(/^https?:\/\/raw\.githubusercontent\.com\/(.+)$/i);
  if (rawMatch) {
    for (const prefix of EXTRA_PROXY_PREFIXES) add(prefix + 'raw.githubusercontent.com/' + rawMatch[1]);
    add('https://gh-proxy.com/https://raw.githubusercontent.com/' + rawMatch[1]);
  }
  return urls;
}

/** 直连主脚本仓库的下载镜像顺序 */
function directScriptUrls(spec, fileName) {
  const slug = spec.slug;
  const branch = spec.branch;
  const raw = `https://raw.githubusercontent.com/${slug}/${branch}/${fileName}`;
  return [
    `https://fastly.jsdelivr.net/gh/${slug}@${branch}/${fileName}`,
    `https://gcore.jsdelivr.net/gh/${slug}@${branch}/${fileName}`,
    raw,
    `https://testingcf.jsdelivr.net/gh/${slug}@${branch}/${fileName}`,
    'https://gh-proxy.com/' + raw,
    'https://gh-proxy.org/raw.githubusercontent.com/' + slug + '/' + branch + '/' + fileName,
    'https://ghproxy.net/raw.githubusercontent.com/' + slug + '/' + branch + '/' + fileName,
  ];
}

function cleanCustomValue(value, max = 240) {
  return String(value ?? '').trim().slice(0, max);
}

function normalizeCustomBranch(value) {
  return cleanCustomValue(value, 120).replace(/^\/+|\/+$/g, '');
}

function normalizeCustomFile(value) {
  return cleanCustomValue(value, 300).replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+/g, '/');
}

/** 把用户输入的 GitHub 仓库/文件地址或 raw/jsDelivr 直链规范成可持久化的订阅项。 */
export function normalizeCustomRepo(input = {}) {
  let raw = cleanCustomValue(input.repo || input.url, 1200);
  if (!raw) throw new Error('请填写 GitHub 仓库地址或脚本直链');
  if (/^[\w.-]+\/[\w.-]+(?:\.git)?$/i.test(raw)) raw = 'https://github.com/' + raw;
  let parsed;
  try {
    parsed = new URL(raw);
    if (!/^https?:$/i.test(parsed.protocol)) throw new Error('protocol');
  } catch (_) {
    throw new Error('地址必须是 http(s) 的 GitHub 仓库、文件链接或脚本直链');
  }
  const host = parsed.hostname.toLowerCase();
  let slug = '';
  let repo = parsed.href;
  let branch = normalizeCustomBranch(input.branch);
  let file = normalizeCustomFile(input.file || input.path);
  let directUrl = '';
  let detection = 'auto';

  if (host === 'github.com' || host === 'www.github.com') {
    const parts = parsed.pathname.split('/').filter(Boolean).map((part) => {
      try { return decodeURIComponent(part); } catch (_) { return part; }
    });
    if (parts.length < 2) throw new Error('GitHub 仓库地址至少需要 owner/repo');
    slug = parts[0] + '/' + parts[1].replace(/\.git$/i, '');
    repo = 'https://github.com/' + slug;
    const rest = parts.slice(2);
    if (rest[0] === 'tree' || rest[0] === 'blob' || rest[0] === 'raw') {
      const kind = rest.shift();
      if (rest.length) {
        const pathBranch = normalizeCustomBranch(rest.shift());
        if (!branch) branch = pathBranch;
      }
      if (rest.length && !file) file = normalizeCustomFile(rest.join('/'));
      if (kind === 'blob' || kind === 'raw') detection = 'direct-script';
    }
    if (file && /\.js$/i.test(file)) detection = 'direct-script';
    else if (file && file !== '') {
      if (detection === 'direct-script') throw new Error('脚本路径需要指向 .js 文件');
      file = '';
    }
  } else if (host === 'raw.githubusercontent.com') {
    const parts = parsed.pathname.split('/').filter(Boolean).map((part) => {
      try { return decodeURIComponent(part); } catch (_) { return part; }
    });
    if (parts.length >= 4) {
      slug = parts[0] + '/' + parts[1];
      repo = 'https://github.com/' + slug;
      branch = branch || normalizeCustomBranch(parts[2]);
      file = file || normalizeCustomFile(parts.slice(3).join('/'));
      detection = /\.js$/i.test(file) ? 'direct-script' : 'auto';
    } else {
      directUrl = parsed.href;
      detection = 'direct-url';
    }
  } else {
    const jsdelivr = parsed.pathname.match(/^\/gh\/([^/]+)\/([^/@]+)@([^/]+)\/(.+\.js)$/i);
    if (jsdelivr) {
      slug = jsdelivr[1] + '/' + jsdelivr[2];
      repo = 'https://github.com/' + slug;
      branch = branch || normalizeCustomBranch(jsdelivr[3]);
      file = file || normalizeCustomFile(jsdelivr[4]);
      detection = 'direct-script';
    } else if (/\.js(?:$|\?)/i.test(parsed.pathname)) {
      directUrl = parsed.href;
      detection = 'direct-url';
    } else {
      throw new Error('仅支持 GitHub 仓库地址、raw/jsDelivr 文件或 .js 直链');
    }
  }

  if (detection === 'direct-script' && !file) throw new Error('直连脚本需要 .js 文件路径');
  if (!slug && !directUrl) throw new Error('未识别到仓库或脚本地址');

  const label = cleanCustomValue(input.label || input.name, 100) ||
    (file ? file.split('/').pop().replace(/\.js$/i, '') : (slug ? slug.split('/').pop() : host));
  const idKey = [slug || 'url', branch || '', file || '', directUrl || (slug ? repo : parsed.href)].join('|');
  return {
    id: 'custom:' + fingerprint(idKey),
    custom: true,
    name: label,
    label,
    repo,
    slug,
    branch,
    file,
    directUrl,
    detection,
    priority: 10,
  };
}

function normalizeCustomRepoList(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    try {
      const normalized = normalizeCustomRepo(item);
      if (seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      out.push(normalized);
    } catch (_) { /* 忽略损坏的自定义项 */ }
  }
  return out;
}

/** 从仓库 README 解析每个音源的标题、标识和下载链接（兼容旧版 latest.js 目录结构） */
export function parseRepoReadme(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const byDir = new Map();
  let activeLabel = '';
  let skipSection = false;
  let inFence = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      const heading = line.match(/^#{2,6}\s+(.+?)\s*#*$/);
      if (heading) {
        const title = cleanMarkdownLabel(heading[1]);
        const generic = /^(音源列表|在线导入|其他加速站点|音源可用性|数据来源|软件下载|备用地址|第三方推荐|源状态|失效源|复测记录|更新记录|免责声明)/.test(title);
        activeLabel = generic ? '' : title;
        skipSection = /备用地址|第三方推荐|源状态|软件下载|免责声明|失效源|复测记录|更新记录/.test(title);
        continue;
      }
      const bold = line.match(/^\*\*(.+?)\*\*$/);
      if (bold) {
        activeLabel = cleanMarkdownLabel(bold[1]);
        continue;
      }
    }
    const match = line.match(/https?:\/\/[^\s)>"'`]+/);
    if (!match) continue;
    const url = match[0].replace(/[.,;]+$/, '');
    let parsed;
    try { parsed = new URL(url); } catch { continue; }
    const legacy = parsed.pathname.match(/\/([^/]+)\/latest\.js$/i);
    if (legacy) {
      const dir = decodeURIComponent(legacy[1]);
      let item = byDir.get(dir);
      if (!item) {
        const generic = !activeLabel || /^(其他|在线导入|音源可用性|数据来源)/.test(activeLabel);
        item = { name: generic ? dir : activeLabel, dir, urls: [] };
        byDir.set(dir, item);
      }
      for (const candidateUrl of expandSourceUrls(url)) {
        if (!item.urls.includes(candidateUrl)) item.urls.push(candidateUrl);
      }
      continue;
    }
    if (skipSection || !inFence) continue;
    if (!/\.js$/i.test(parsed.pathname)) continue;
    const fileName = decodeURIComponent(parsed.pathname.split('/').pop() || '');
    if (!/\.js$/i.test(fileName)) continue;
    const dir = fileName.replace(/\.js$/i, '');
    if (!dir) continue;
    let item = byDir.get(dir);
    if (!item) {
      item = { name: activeLabel || dir, dir, urls: [] };
      byDir.set(dir, item);
    } else if (activeLabel && item.name === item.dir) {
      item.name = activeLabel;
    }
    for (const candidateUrl of expandSourceUrls(url)) {
      if (!item.urls.includes(candidateUrl)) item.urls.push(candidateUrl);
    }
  }
  return [...byDir.values()];
}

/** 解析 liuyunss/LX-source README 里的每日状态表：只有明确标记“可用”的音源才会自动导入。 */
export function parseLiuyunssStatus(markdown) {
  const text = String(markdown || '');
  const block = text.match(/<!--\s*SOURCE_STATUS:START\s*-->([\s\S]*?)<!--\s*SOURCE_STATUS:END\s*-->/i);
  const body = block ? block[1] : text;
  const sources = {};
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('|') || !line.endsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 2) continue;
    const fileMatch = cells[0].match(/`([^`]+\.js)`/i);
    if (!fileMatch) continue;
    const status = cells[cells.length - 1].replace(/[*_`]/g, '').trim();
    const available = /可用/.test(status) && !/失效|不可用/.test(status);
    sources[fileMatch[1]] = { available, label: status };
  }
  const timeMatch = text.match(/_\u6700\u8fd1\u68c0\u6d4b[：:]\s*([^_\r\n]+)_/)
    || text.match(/\u6700\u8fd1\u68c0\u6d4b[：:]\s*([^\r\n]+?)\s*$/m);
  return {
    updatedAt: timeMatch ? timeMatch[1].trim() : '',
    sources,
  };
}

/** 解析 pdone/lx-music-source health-status 分支的 health-state.json。 */
export function parsePdoneHealthState(input) {
  let data = input;
  if (typeof input === 'string') {
    try { data = JSON.parse(input); } catch { return { updatedAt: '', sources: {} }; }
  }
  const raw = data && data.sources && typeof data.sources === 'object' && !Array.isArray(data.sources)
    ? data.sources
    : {};
  const sources = {};
  for (const [name, status] of Object.entries(raw)) {
    const label = String(status ?? '').trim();
    sources[name] = { available: label === '\u53ef\u7528', label };
  }
  return {
    updatedAt: String(data && data.updated_at ? data.updated_at : ''),
    sources,
  };
}

function normalizeComparableName(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function parseScriptMeta(text, fallbackName = '') {
  const head = String(text || '').slice(0, 12000);
  const name = (head.match(/@name[ \t]+([^\r\n*]+)/) || [])[1];
  const version = (head.match(/@version[ \t]+([^\r\n*]+)/) || [])[1];
  const infoName = String(name || fallbackName || '').trim();
  return {
    infoName,
    normName: normalizeComparableName(infoName || fallbackName),
    version: String(version || '0').trim(),
  };
}

function versionParts(value) {
  const match = String(value || '').match(/\d+(?:\.\d+)*/);
  return match ? match[0].split('.').map((part) => Number(part) || 0) : [];
}

function compareVersions(a, b) {
  const left = versionParts(a);
  const right = versionParts(b);
  if (!left.length && !right.length) return 0;
  if (!left.length) return -1;
  if (!right.length) return 1;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff) return diff;
  }
  return 0;
}

function sanitizeMessage(value) {
  let text = value && value.message ? value.message : String(value ?? '');
  text = text.replace(/https?:\/\/[^\s"'<>]+/g, (url) => {
    try { return new URL(url).host; } catch { return '[链接]'; }
  });
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 240 ? text.slice(0, 237) + '…' : text;
}

function safeHost(url) {
  try { return new URL(String(url)).host; } catch { return ''; }
}

function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    }, ms);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * 同一个音源一次只跑一条请求；超时后宿主放弃等待时，源脚本可能仍在后台跑内部后端链。
 * 先等它在宽限期内自己收尾，仍未结束就跳过下一次调用，避免重叠请求把源打进冷却。
 */
async function requestSource(entry, source, quality, info) {
  const pending = pendingSourceRuns.get(entry);
  if (pending) {
    const settled = await Promise.race([
      pending.then(() => true, () => true),
      sleep(PENDING_GRACE_MS).then(() => false),
    ]);
    if (!settled && pendingSourceRuns.get(entry) === pending) {
      throw new Error('音源取址超时（上一步请求仍在运行，已跳过以避免限流）');
    }
  }
  const task = Promise.resolve().then(() => entry.request(source, quality, info));
  const tracked = task.finally(() => {
    if (pendingSourceRuns.get(entry) === tracked) pendingSourceRuns.delete(entry);
  });
  tracked.catch(() => {});
  pendingSourceRuns.set(entry, tracked);
  return withTimeout(tracked, SOURCE_TIMEOUT, '音源取址超时');
}

async function runPool(items, limit, worker) {
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const current = index++;
      if (current >= items.length) return;
      await worker(items[current], current);
    }
  });
  await Promise.all(runners);
}

async function fetchText(url, timeout = FETCH_TIMEOUT) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: { 'User-Agent': UA, Accept: '*/*' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  } catch (e) {
    if (controller.signal.aborted) throw new Error('请求超时');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function looksLikeMarkup(bytes) {
  for (let i = 0; i < Math.min(bytes.length, 32); i++) {
    const b = bytes[i];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0xef || b === 0xbb || b === 0xbf) continue;
    return b === 0x3c || b === 0x7b || b === 0x5b;
  }
  return false;
}

function isAudioSignature(bytes) {
  if (!bytes || !bytes.length) return false;
  const ascii = (start, length) => {
    let out = '';
    for (let i = start; i < start + length && i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  };
  if (ascii(0, 3) === 'ID3') return true;
  if (['fLaC', 'OggS', 'RIFF', 'MThd', 'wvpk', 'MAC '].includes(ascii(0, 4))) return true;
  if (ascii(4, 4) === 'ftyp') return true;
  if (bytes[0] === 0xff && bytes.length > 1 && (bytes[1] & 0xe0) === 0xe0) return true;
  if (ascii(0, 5) === '#!AMR') return true;
  return false;
}

async function readPrefix(res, maxBytes) {
  let first = new Uint8Array(0);
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    try {
      while (got < maxBytes) {
        const chunk = await reader.read();
        if (!chunk || chunk.done || !chunk.value) break;
        const view = chunk.value instanceof Uint8Array ? chunk.value : new Uint8Array(chunk.value);
        chunks.push(view);
        got += view.length;
      }
    } finally {
      try { await reader.cancel(); } catch (_) { /* 已关闭 */ }
    }
    const size = Math.min(got, maxBytes);
    first = new Uint8Array(size);
    let offset = 0;
    for (const view of chunks) {
      if (offset >= size) break;
      const part = view.subarray(0, Math.min(view.length, size - offset));
      first.set(part, offset);
      offset += part.length;
    }
  } else {
    const buffer = new Uint8Array(await res.arrayBuffer());
    first = buffer.slice(0, Math.min(buffer.length, maxBytes));
  }
  return first;
}

const RESPONSE_PREVIEW_LIMIT = 800;
const RESPONSE_PREVIEW_BYTES = 8192;
const isTextContentType = (contentType) => /html|json|xml|javascript|text\/plain/.test(contentType || '');

function responsePreviewFromBytes(bytes) {
  const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  if (!source.length) return {};
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: false }).decode(source);
  } catch (_) {
    text = Array.from(source, (byte) => String.fromCharCode(byte)).join('');
  }
  text = text.replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();
  if (!text) return {};
  const controlCount = (text.match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/g) || []).length;
  if (controlCount > Math.max(2, Math.floor(text.length * 0.05))) return {};
  return {
    responsePreview: text.slice(0, RESPONSE_PREVIEW_LIMIT),
    responsePreviewTruncated: text.length > RESPONSE_PREVIEW_LIMIT || source.length >= RESPONSE_PREVIEW_BYTES,
  };
}

async function probeAudioUrl(url, context = {}) {
  const expectedSec = Number(context && (context.durationSec || context.duration || context.interval)) || 0;
  const startTrial = detectTrialUrl(url);
  if (startTrial) {
    return {
      ok: false, status: 'trial_clip', trial: true, httpStatus: 0, contentType: '',
      host: safeHost(url), requestUrl: url, finalUrl: '',
      error: '播放地址是试听片段（' + startTrial + '）',
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { Range: 'bytes=0-32767', 'User-Agent': UA, Accept: '*/*' },
      signal: controller.signal,
    });
    const finalUrl = res.url || url;
    const host = safeHost(finalUrl);
    const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const responseBase = { requestUrl: url, finalUrl };
    if (res.status !== 200 && res.status !== 206) {
      let preview = {};
      if (isTextContentType(contentType) || !contentType) {
        try { preview = responsePreviewFromBytes(await readPrefix(res, RESPONSE_PREVIEW_BYTES)); } catch (_) { /* 忽略预览读取失败 */ }
      } else {
        try { await res.body?.cancel(); } catch (_) { /* 已关闭 */ }
      }
      return {
        ok: false, status: 'http_' + res.status, httpStatus: res.status, contentType, host,
        ...responseBase, ...preview, error: '播放地址返回 HTTP ' + res.status,
      };
    }
    if (isTextContentType(contentType)) {
      const preview = responsePreviewFromBytes(await readPrefix(res, RESPONSE_PREVIEW_BYTES));
      return {
        ok: false, status: 'invalid_content', httpStatus: res.status, contentType, host,
        ...responseBase, ...preview,
        error: '播放地址返回的是 ' + (contentType || '文本') + '，不是音频',
      };
    }
    const finalTrial = detectTrialUrl(finalUrl);
    if (finalTrial) {
      try { await res.body?.cancel(); } catch (_) { /* 已关闭 */ }
      return {
        ok: false, status: 'trial_clip', trial: true, httpStatus: res.status, contentType, host,
        ...responseBase,
        error: '播放地址跳转到了试听片段（' + finalTrial + '）',
      };
    }
    const lenHeader = res.headers.get('content-length');
    const length = lenHeader == null || lenHeader === '' ? NaN : Number(lenHeader);
    const rangeHeader = String(res.headers.get('content-range') || '');
    const rangeTotal = rangeHeader.match(/\/(\d+)\s*$/);
    const totalBytes = res.status === 206
      ? (rangeTotal ? Number(rangeTotal[1]) : NaN)
      : (Number.isFinite(length) ? length : NaN);
    const totalSafe = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0;
    const first = await readPrefix(res, 32768);
    if (!first.length) {
      return {
        ok: false, status: 'empty', httpStatus: res.status, contentType, host,
        ...responseBase, error: '播放地址没有返回音频数据',
      };
    }
    if (looksLikeMarkup(first)) {
      return {
        ok: false, status: 'invalid_content', httpStatus: res.status, contentType, host,
        ...responseBase, ...responsePreviewFromBytes(first),
        error: '播放地址返回的是网页或错误信息，不是音频',
      };
    }
    const audioType = /^audio\//.test(contentType) || /^video\//.test(contentType) ||
      contentType === 'application/octet-stream' || contentType === '';
    if (!isAudioSignature(first) && !audioType) {
      return {
        ok: false, status: 'invalid_content', httpStatus: res.status, contentType, host,
        ...responseBase, ...responsePreviewFromBytes(first),
        error: '播放地址返回的内容不是音频' + (contentType ? '（' + contentType + '）' : ''),
      };
    }
    const audio = parseAudioDuration(first, totalBytes);
    const clip = evaluatePlaybackClip({ audio, totalBytes, durationSec: expectedSec });
    if (clip) {
      return {
        ok: false, status: 'trial_clip', trial: true, httpStatus: res.status,
        contentType: contentType || 'application/octet-stream', host,
        ...responseBase, totalBytes: totalSafe,
        audioSeconds: audio.seconds || 0, error: clip,
      };
    }
    const quality = evaluateAudioQuality({
      bytes: first, totalBytes, requestedQuality: context && context.quality ? context.quality : '',
    });
    const actual = quality.info || {};
    return {
      ok: true, status: 'ok', httpStatus: res.status, contentType: contentType || 'application/octet-stream',
      host, ...responseBase, totalBytes: totalSafe, audioSeconds: audio.seconds || 0,
      audioDurationExact: Boolean(audio.exact),
      actualType: quality.actualType,
      actualLabel: quality.actualLabel,
      qualitySatisfied: quality.satisfied,
      qualityReason: quality.reason,
      container: actual.container || '',
      bitsPerSample: actual.bitsPerSample || 0,
      sampleRate: actual.sampleRate || 0,
      avgKbps: actual.avgKbps || 0,
    };
  } catch (e) {
    return {
      ok: false, status: controller.signal.aborted ? 'timeout' : 'unreachable',
      httpStatus: 0, contentType: '', host: safeHost(url), requestUrl: url, finalUrl: '',
      error: controller.signal.aborted
        ? '播放地址请求超时'
        : '播放地址无法访问：' + sanitizeMessage(e && e.cause && e.cause.code ? e.cause.code : e),
    };
  } finally {
    clearTimeout(timer);
  }
}

function qualityModeOf(settings) {
  const raw = settings && (settings.quality || settings['qq:quality'] || settings['netease:quality']);
  return normalizeQualityMode(raw) || 'auto_best';
}

function qualityBand(settings) {
  return qualityModeBand(qualityModeOf(settings));
}

const CHECK_PLATFORMS = ['wy', 'tx'];

const COOLDOWN_TEXT_RE = /\u51b7\u5374|\u9650\u6d41|\u9650\u901f|\u9891\u7387|\u9891\u7e41|\u8fc7\u901f|\u8fc7\u9891|\u8bf7\u6c42\u8fc7\u591a|\u8bf7\u6c42\u592a\u591a|\u8bf7\u6c42\u8f83\u591a|\u6b21\u6570[^\n]{0,18}(?:\u7528\u5b8c|\u4e0a\u9650|\u8d85\u9650|\u4e0d\u8db3|\u8fbe\u5230)|\u989d\u5ea6[^\n]{0,18}(?:\u7528\u5b8c|\u4e0a\u9650|\u8017\u5c3d|\u8d85\u9650|\u4e0d\u8db3)|\u4eca\u65e5[^\n]{0,18}(?:\u7528\u5b8c|\u4e0a\u9650|\u8fbe\u5230)|\u660e\u5929[^\n]{0,10}(\u518d|\u91cd\u8bd5)|\u7a0d\u540e[^\n]{0,10}(\u518d\u8bd5|\u91cd\u8bd5)|\u9891\u7e41[^\n]{0,10}(\u8bf7\u6c42|\u8bbf\u95ee)|too many requests|rate.?limit|quota|cooldown|http[^\n]{0,8}429/i;
const QUOTA_SENSITIVE_NAME_RE = /\u661f\u5c18|xingchen|yy\.zddyr\.top/i;
const NO_URL_FAILURE_RE = /\u65e0URL|\u6ca1\u6709\u8fd4\u56de|\u672a\u8fd4\u56de[^\n]{0,12}\u5730\u5740|\u65e0\u6548\u7684\u64ad\u653e\u5730\u5740|\u672a\u8fd4\u56de\u64ad\u653e\u5730\u5740|no url/i;

function looksLikeCooldown(text) {
  const value = String(text || '');
  if (!value) return false;
  return COOLDOWN_TEXT_RE.test(value) || /\b429\b/.test(value);
}

function isQuotaSensitiveSource(entry) {
  const label = String((entry && entry.name) || '') + ' ' + String((entry && entry.infoName) || '');
  return QUOTA_SENSITIVE_NAME_RE.test(label);
}

function detectCooldown(entry, text, logs = [], allowQuotaSourceFallback = false) {
  const combined = [text, ...(Array.isArray(logs) ? logs : [])].filter(Boolean).join('\n');
  if (looksLikeCooldown(combined)) return true;
  return Boolean(allowQuotaSourceFallback && isQuotaSensitiveSource(entry) && NO_URL_FAILURE_RE.test(combined));
}

function cooldownReason(detail) {
  const clean = sanitizeMessage(detail || '');
  if (!clean) return '\u97f3\u6e90\u9650\u6d41\u6216\u51b7\u5374\u4e2d\uff0c\u7a0d\u540e\u91cd\u8bd5';
  return clean + '\uff08\u89e6\u53d1\u9650\u6d41/\u51b7\u5374\uff0c\u7a0d\u540e\u91cd\u8bd5\uff09';
}

function capabilityScore(cell) {
  if (!cell) return -1;
  const rank = qualityRank(cell.actualType);
  if (cell.ok) return 100 + rank;
  if (cell.state === 'near') return 80 + rank;
  if (rank >= 0) return 40 + rank;
  return 0;
}

function briefCapabilityReason(cell) {
  if (!cell) return '未检查';
  if (cell.skipped) return '基础档未取到有效音频，未继续测试';
  if (cell.state === 'cooldown') {
    const why = String(cell.reason || cell.error || '音源限流或冷却中');
    return why.length > 44 ? why.slice(0, 41) + '…' : why;
  }
  if (cell.state === 'near') return '样曲仅 ' + (cell.actualLabel || qualityLabel(cell.actualType) || '无损 16bit');
  if (cell.state === 'unverified' || cell.state === 'timeout') {
    const why = String(cell.reason || cell.error || '样曲取址失败');
    return why.length > 42 ? why.slice(0, 39) + '…' : why;
  }
  if (cell.actualLabel) return '样曲为 ' + cell.actualLabel;
  const reason = String(cell.reason || cell.error || cell.status || '不可用');
  return reason.length > 48 ? reason.slice(0, 45) + '…' : reason;
}

function isRoutableCell(cell) {
  if (!cell || typeof cell !== 'object') return false;
  const state = String(cell.state || (cell.ok ? 'ok' : ''));
  return cell.ok === true || state === 'ok' || state === 'near';
}

function routeCellScore(cell, requestedQuality) {
  if (!isRoutableCell(cell)) return -1;
  const state = String(cell.state || (cell.ok ? 'ok' : ''));
  const ok = cell.ok === true || state === 'ok';
  const actualRank = Math.max(0, qualityRank(cell.actualType || requestedQuality || ''));
  const elapsedMs = Math.max(0, Number(cell.elapsedMs) || 0);
  const speed = Math.max(0, Math.min(10, 10 - elapsedMs / 1000));
  const value = ok
    ? 80 + Math.min(12, actualRank * 2) + speed
    : 60 + Math.min(6, actualRank) + speed;
  return Math.round(value * 10) / 10;
}

function routeEntryTestSong(cell) {
  if (!cell) return '';
  if (cell.testSong) return String(cell.testSong);
  const attempts = Array.isArray(cell.attempts) ? cell.attempts : [];
  return attempts.length ? String(attempts[0].sample || '') : '';
}

/**
 * 按实测结果生成回落路由表：只收录 ok / near；单后端优先于多后端，
 * 同组内按达标优先、真实档位、耗时、用户顺序决胜。
 */
export function buildRouteTable(sources, scripts) {
  const inputSources = sources && typeof sources === 'object' ? sources : {};
  const list = Array.isArray(scripts) ? scripts : [];
  const table = {};
  for (const platform of CHECK_PLATFORMS) {
    table[platform] = {};
    for (const quality of CORE_QUALITIES) {
      const rows = [];
      for (let order = 0; order < list.length; order++) {
        const script = list[order];
        if (!script || !script.name || script.managed) continue;
        if (Array.isArray(script.blockedBy) && script.blockedBy.length) continue;
        const record = inputSources[script.name];
        if (!record || record.status === 'removed' || record.enabled === false) continue;
        if (record.hash && script.hash && record.hash !== script.hash) continue;
        const cell = record.routes && record.routes[platform] && record.routes[platform].qualities
          ? record.routes[platform].qualities[quality]
          : null;
        if (!isRoutableCell(cell)) continue;
        const ok = cell.ok === true || String(cell.state || '') === 'ok';
        rows.push({
          name: script.name,
          hash: script.hash || record.hash || '',
          state: ok ? 'ok' : 'near',
          priority: routeCellScore(cell, quality),
          actualType: cell.actualType || '',
          actualLabel: cell.actualLabel || '',
          elapsedMs: Math.max(0, Number(cell.elapsedMs) || 0),
          checkedAt: Number(cell.checkedAt) || 0,
          testSong: routeEntryTestSong(cell),
          testMode: cell.testMode || '',
          multiBackend: Boolean(script.multiBackend),
          order,
        });
      }
      rows.sort((a, b) => {
        const multiDiff = Number(a.multiBackend) - Number(b.multiBackend);
        if (multiDiff) return multiDiff;
        const priorityDiff = Number(b.priority) - Number(a.priority);
        if (priorityDiff) return priorityDiff;
        const stateDiff = (b.state === 'ok' ? 1 : 0) - (a.state === 'ok' ? 1 : 0);
        if (stateDiff) return stateDiff;
        const actualDiff = qualityRank(b.actualType) - qualityRank(a.actualType);
        if (actualDiff) return actualDiff;
        const elapsedDiff = a.elapsedMs - b.elapsedMs;
        if (elapsedDiff) return elapsedDiff;
        return a.order - b.order;
      });
      table[platform][quality] = rows.map((row, index) => ({
        rank: index + 1,
        name: row.name,
        hash: row.hash,
        state: row.state,
        priority: row.priority,
        actualType: row.actualType,
        actualLabel: row.actualLabel,
        elapsedMs: row.elapsedMs,
        checkedAt: row.checkedAt,
        testSong: row.testSong,
        testMode: row.testMode,
        multiBackend: row.multiBackend,
      }));
    }
  }
  return table;
}

function pruneRouteTable(table, name) {
  const out = {};
  if (!table || typeof table !== 'object') return out;
  for (const [platform, byQuality] of Object.entries(table)) {
    out[platform] = {};
    if (!byQuality || typeof byQuality !== 'object') continue;
    for (const [quality, rows] of Object.entries(byQuality)) {
      if (!Array.isArray(rows)) continue;
      out[platform][quality] = rows
        .filter((row) => row && row.name !== name)
        .map((row, index) => ({ ...row, rank: index + 1 }));
    }
  }
  return out;
}

function summarizeSourceRecord(record, entry) {
  const relevant = (entry.sources || []).filter((name) => CHECK_PLATFORMS.includes(name));
  const cells = [];
  for (const source of relevant) {
    const qualities = record.routes && record.routes[source] && record.routes[source].qualities
      ? record.routes[source].qualities
      : {};
    for (const quality of CORE_QUALITIES) {
      if (qualities[quality]) cells.push({ source, quality, cell: qualities[quality] });
    }
  }
  const okCells = cells.filter((item) => item.cell.ok);
  const routableCells = cells.filter((item) => isRoutableCell(item.cell));
  const cooldownCells = cells.filter((item) => !item.cell.ok && (item.cell.state === 'cooldown' || item.cell.cooldown === true));
  const badCells = cells.filter((item) => !item.cell.ok && !cooldownCells.includes(item));
  const summarize = (items, limit) => {
    const text = items.slice(0, limit).map((item) =>
      item.source + ' ' + qualityLabel(item.quality) + '（' + briefCapabilityReason(item.cell) + '）').join('；');
    return items.length > limit ? text + ' 等 ' + items.length + ' 项' : text;
  };
  let status;
  let enabled;
  let error = '';
  if (!relevant.length) {
    status = 'untested';
    enabled = true;
    error = '仅支持未接入的平台';
  } else if (!cells.length) {
    status = 'untested';
    enabled = true;
  } else if (!badCells.length && !cooldownCells.length) {
    status = 'healthy';
    enabled = true;
  } else if (routableCells.length) {
    status = 'degraded';
    enabled = true;
    error = [
      badCells.length ? '部分平台档位未达标/不可用/待验证：' + summarize(badCells, 4) : '',
      cooldownCells.length ? '部分平台档位冷却中：' + summarize(cooldownCells, 4) : '',
    ].filter(Boolean).join('；');
  } else if (cooldownCells.length) {
    status = 'cooldown';
    enabled = true;
    error = (badCells.length ? '音源冷却中，另有不可用档位：' : '音源限流或冷却中，稍后自动复检：') +
      summarize([...cooldownCells, ...badCells], 4);
  } else {
    status = 'unhealthy';
    enabled = false;
    error = '所有平台档位均不可用：' + summarize(badCells, 4);
  }
  if (record.manualDisabled === true) enabled = false;
  return {
    ...record,
    status,
    enabled,
    error: error.length > 300 ? error.slice(0, 297) + '…' : error,
    checkedAt: Number(record.checkedAt) || Date.now(),
    okCount: okCells.length,
    usableCount: routableCells.length,
    cellCount: cells.length,
    cooldownCount: cooldownCells.length,
  };
}

/** 实测一个音源在指定平台、指定请求档位的真实能力；只有任一字节校验达标才算 ok。 */
async function testCapability(entry, source, quality, tracks = null, evaluation = false) {
  const samples = Array.isArray(tracks) && tracks.length ? tracks : (SAMPLE_TRACKS[source] || []);
  const noun = evaluation ? '该曲' : '样曲';
  const attempts = [];
  const requestedRank = qualityRank(quality);
  let bestMeasured = null;
  let bestSample = null;
  let lastError = null;
  let timedOutSamples = 0;
  for (const sample of samples) {
    const startedAt = Date.now();
    const logStart = typeof entry.logCount === 'function' ? entry.logCount() : 0;
    const logsSince = () => (typeof entry.recentLogs === 'function' ? entry.recentLogs(logStart) : []);
    let cell;
    try {
      const hit = await requestSource(entry, source, quality, sample.info);
      const url = hit && typeof hit === 'object' ? hit.url : hit;
      const picked = hit && typeof hit === 'object' && hit.type ? String(hit.type) : '';
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
        const reason = '音源没有返回 http(s) 播放地址';
        const cooldown = detectCooldown(entry, reason, logsSince(), true);
        const finalReason = cooldown ? cooldownReason(reason) : reason;
        cell = {
          ok: false, usable: false, confirmed: false, state: cooldown ? 'cooldown' : 'unverified',
          status: cooldown ? 'cooldown' : 'no_url', ...(cooldown ? { cooldown: true } : {}),
          requestedQuality: quality, pickedQuality: picked || quality,
          actualType: '', actualLabel: '', quality: '', reason: finalReason, error: finalReason,
          elapsedMs: Date.now() - startedAt, checkedAt: Date.now(),
        };
      } else {
        const probe = await probeAudioUrl(url, {
          durationSec: sample.info.duration || sample.info.interval || 0,
          quality,
        });
        if (probe.ok) {
          const actualType = probe.actualType || '';
          const actualRank = qualityRank(actualType);
          const measurable = actualRank >= 0;
          const satisfies = measurable && probe.qualitySatisfied === true && actualRank >= requestedRank;
          const near = measurable && !satisfies && requestedRank === qualityRank('flac24bit') && actualType === 'flac';
          let state = 'unverified';
          if (satisfies) state = 'ok';
          else if (near) state = 'near';
          else if (measurable) state = 'incapable';
          let reason = '';
          if (!satisfies) {
            reason = measurable
              ? (probe.qualityReason || ('实际为 ' + (probe.actualLabel || actualType) + '，低于请求的 ' + qualityLabel(quality)))
              : '无法确认返回音频的格式或码率；播放时会按实际结果校验';
          }
          cell = {
            ok: satisfies,
            usable: satisfies || near || !measurable,
            confirmed: measurable,
            state,
            status: satisfies ? 'ok' : (near ? 'below_target' : (measurable ? 'quality_mismatch' : 'unverified')),
            requestedQuality: quality,
            pickedQuality: picked || quality,
            actualType,
            actualLabel: probe.actualLabel || '',
            quality: actualType,
            reason,
            error: reason,
            httpStatus: probe.httpStatus,
            contentType: probe.contentType,
            host: probe.host,
            requestUrl: probe.requestUrl || url,
            finalUrl: probe.finalUrl || '',
            ...(probe.responsePreview ? {
              responsePreview: probe.responsePreview,
              responsePreviewTruncated: Boolean(probe.responsePreviewTruncated),
            } : {}),
            ...(Number(probe.totalBytes) > 0 ? { totalBytes: Number(probe.totalBytes) } : {}),
            ...(Number(probe.audioSeconds) > 0 ? { audioSeconds: Number(probe.audioSeconds) } : {}),
            container: probe.container || '',
            bitsPerSample: probe.bitsPerSample || 0,
            sampleRate: probe.sampleRate || 0,
            avgKbps: probe.avgKbps || 0,
            elapsedMs: Date.now() - startedAt,
            checkedAt: Date.now(),
          };
        } else {
          const reason = probe.error || '播放地址不可用';
          const cooldown = Number(probe.httpStatus) === 429 || detectCooldown(entry, reason, logsSince(), false);
          const finalReason = cooldown ? cooldownReason(reason) : reason;
          cell = {
            ok: false, usable: false, confirmed: false,
            state: cooldown ? 'cooldown' : (probe.trial ? 'incapable' : 'unverified'),
            status: cooldown ? 'cooldown' : (probe.status || 'probe_failed'),
            ...(cooldown ? { cooldown: true } : {}),
            requestedQuality: quality, pickedQuality: picked || quality,
            actualType: '', actualLabel: '', quality: '',
            httpStatus: probe.httpStatus || 0, contentType: probe.contentType || '', host: probe.host || '',
            requestUrl: probe.requestUrl || url,
            finalUrl: probe.finalUrl || '',
            ...(probe.responsePreview ? {
              responsePreview: probe.responsePreview,
              responsePreviewTruncated: Boolean(probe.responsePreviewTruncated),
            } : {}),
            reason: finalReason, error: finalReason,
            elapsedMs: Date.now() - startedAt, checkedAt: Date.now(),
          };
        }
      }
    } catch (e) {
      const message = sanitizeMessage(e);
      const timedOut = /音源取址超时|超时|timeout|timed out/i.test(message);
      if (timedOut) timedOutSamples++;
      const cooldown = detectCooldown(entry, message, logsSince(), true);
      const finalMessage = cooldown ? cooldownReason(message) : message;
      cell = {
        ok: false, usable: false, confirmed: false,
        state: cooldown ? 'cooldown' : (timedOut ? 'timeout' : 'unverified'),
        status: cooldown ? 'cooldown' : (timedOut ? 'timeout' : 'handler_error'),
        ...(cooldown ? { cooldown: true } : {}),
        requestedQuality: quality, pickedQuality: quality,
        actualType: '', actualLabel: '', quality: '', reason: finalMessage, error: finalMessage,
        elapsedMs: Date.now() - startedAt, checkedAt: Date.now(),
      };
    }
    attempts.push({
      sample: sample.title,
      state: cell.state,
      actualType: cell.actualType || '',
      actualLabel: cell.actualLabel || '',
      error: cell.ok ? '' : (cell.reason || ''),
      requestUrl: cell.requestUrl || '',
      finalUrl: cell.finalUrl || '',
      elapsedMs: cell.elapsedMs,
    });
    if (cell.state === 'cooldown') { lastError = cell; break; }
    if (cell.ok) { bestMeasured = cell; bestSample = sample; break; }
    if (cell.confirmed) {
      if (!bestMeasured || capabilityScore(cell) > capabilityScore(bestMeasured)) {
        bestMeasured = cell;
        bestSample = sample;
      }
    } else {
      lastError = cell;
    }
  }
  let result;
  if (bestMeasured) {
    result = bestMeasured;
    if (result.state === 'near') {
      const label = result.actualLabel || 'FLAC 16bit';
      result.reason = evaluation
        ? '实测 ' + label + '，未达到 ' + qualityLabel(quality)
        : '样曲仅 ' + label + '，未证实 24bit；播放时会按实际结果校验';
      result.error = result.reason;
      result.usable = true;
    }
  } else {
    const err = lastError || {
      ok: false, usable: false, confirmed: false, state: 'unverified', status: 'no_samples',
      requestedQuality: quality, pickedQuality: quality,
      actualType: '', actualLabel: '', quality: '', reason: '没有可用的测试曲目', error: '没有可用的测试曲目',
      elapsedMs: 0, checkedAt: Date.now(),
    };
    const state = err.state === 'cooldown'
      ? 'cooldown'
      : err.state === 'timeout' && timedOutSamples >= samples.length
      ? 'timeout'
      : (err.state === 'incapable' ? 'incapable' : 'unverified');
    const why = err.reason || '无有效音频';
    const cooldown = state === 'cooldown';
    result = {
      ...err,
      ok: false,
      usable: cooldown ? false : (evaluation ? false : true),
      confirmed: false,
      state,
      reason: cooldown ? why : evaluation
        ? '该曲取址失败：' + why
        : '样曲取址未成功（' + why + '），未证实该档能力；播放时会按实际结果校验',
      error: cooldown ? why : evaluation
        ? '该曲取址失败：' + why
        : '样曲取址未成功（' + why + '），未证实该档能力',
    };
  }
  if (!bestMeasured && result.state === 'unverified' && timedOutSamples >= samples.length) {
    result.state = 'timeout';
  }
  if (result.state === 'near' && bestMeasured) {
    result.error = result.reason;
  }
  result.attempts = attempts;
  result.timedOutSamples = timedOutSamples;
  result.testSong = String((bestSample || samples[0] || {}).title || '');
  result.testMode = evaluation ? 'manual' : 'auto';
  return result;
}

function evaluationCellScore(cell, requestedQuality) {
  if (!cell) return 0;
  if (cell.ok) {
    const elapsed = Math.max(0, Number(cell.elapsedMs) || 0);
    const speed = Math.max(0, Math.min(10, 10 - elapsed / 1000));
    return 90 + speed;
  }
  if (cell.state === 'near') return 68;
  if (cell.state === 'incapable') {
    const actualRank = qualityRank(cell.actualType || '');
    const requestedRank = qualityRank(requestedQuality);
    if (actualRank >= 0 && requestedRank > 0) {
      return Math.min(58, Math.round(25 + 30 * actualRank / requestedRank));
    }
    return 25;
  }
  return 0;
}

function evaluationTier(score) {
  if (score >= 93) return 'S';
  if (score >= 82) return 'A';
  if (score >= 62) return 'B';
  if (score >= 35) return 'C';
  return 'D';
}

function refreshEvaluationSummary(job) {
  if (!job) return job;
  const totals = { ok: 0, near: 0, incapable: 0, cooldown: 0, failed: 0 };
  let totalTested = 0;
  for (const item of job.results || []) {
    const summary = { verdict: 'pending', tested: 0, ok: 0, near: 0, incapable: 0, cooldown: 0, failed: 0,
      score: null, tier: '', avgOkMs: null, best: null };
    let scoreSum = 0;
    let okMsSum = 0;
    for (const quality of job.qualities || []) {
      const cell = item.cells && item.cells[quality];
      if (!cell) continue;
      summary.tested++;
      totalTested++;
      scoreSum += evaluationCellScore(cell, quality);
      if (cell.ok) {
        summary.ok++;
        totals.ok++;
        const elapsed = Math.max(0, Number(cell.elapsedMs) || 0);
        okMsSum += elapsed;
        if (!summary.best || qualityRank(quality) > qualityRank(summary.best.quality)) {
          summary.best = {
            quality,
            actualType: cell.actualType || '',
            actualLabel: cell.actualLabel || qualityLabel(cell.actualType || quality),
            elapsedMs: elapsed,
          };
        }
      } else if (cell.state === 'near') {
        summary.near++;
        totals.near++;
      } else if (cell.state === 'incapable') {
        summary.incapable++;
        totals.incapable++;
      } else if (cell.state === 'cooldown' || cell.cooldown === true) {
        summary.cooldown++;
        totals.cooldown++;
      } else {
        summary.failed++;
        totals.failed++;
      }
    }
    if (summary.tested > 0) {
      if (summary.ok === summary.tested) summary.verdict = 'pass';
      else if (summary.ok > 0) summary.verdict = 'partial';
      else if (summary.near + summary.incapable > 0) summary.verdict = 'below';
      else if (summary.cooldown > 0) summary.verdict = 'cooldown';
      else summary.verdict = 'failed';
      summary.score = Math.round(scoreSum / summary.tested);
      summary.tier = evaluationTier(summary.score);
      summary.avgOkMs = summary.ok ? Math.round(okMsSum / summary.ok) : null;
    }
    item.summary = summary;
  }
  const results = job.results || [];
  const withOk = results.filter((item) => item.summary && item.summary.ok > 0);
  let best = null;
  for (const item of withOk) {
    const score = item.summary.score ?? 0;
    const elapsed = item.summary.best ? item.summary.best.elapsedMs : Infinity;
    if (!best || score > best.score || (score === best.score && elapsed < best.elapsedMs)) {
      best = {
        source: item.name,
        score,
        tier: item.summary.tier,
        quality: item.summary.best ? item.summary.best.quality : '',
        actualType: item.summary.best ? item.summary.best.actualType : '',
        actualLabel: item.summary.best ? item.summary.best.actualLabel : '',
        elapsedMs: elapsed,
      };
    }
  }
  const testedSources = results.filter((item) => item.summary && item.summary.tested > 0).length;
  job.summary = {
    totalSources: results.length,
    testedSources,
    sourcesWithOk: withOk.length,
    fullPass: results.filter((item) => item.summary && item.summary.verdict === 'pass').length,
    partialPass: results.filter((item) => item.summary && item.summary.verdict === 'partial').length,
    belowOnly: results.filter((item) => item.summary && item.summary.verdict === 'below').length,
    sourcesCooling: results.filter((item) => item.summary && (item.summary.verdict === 'cooldown' || item.summary.cooldown > 0)).length,
    failed: results.filter((item) => item.summary && item.summary.verdict === 'failed').length,
    totalSteps: Number(job.totalSteps) || 0,
    completedSteps: Number(job.completedSteps) || 0,
    testedCells: totalTested,
    okCells: totals.ok,
    nearCells: totals.near,
    incapableCells: totals.incapable,
    cooldownCells: totals.cooldown,
    failedCells: totals.failed,
    best,
  };
  return job;
}

async function testPlatform(entry, source, targetQuality) {
  const cells = {};
  let shortCircuit = '';
  let shortCircuitCooldown = false;
  for (let i = 0; i < CORE_QUALITIES.length; i++) {
    const quality = CORE_QUALITIES[i];
    if (shortCircuit) {
      cells[quality] = {
        ok: false, usable: false,
        state: shortCircuitCooldown ? 'cooldown' : 'timeout',
        status: shortCircuitCooldown ? 'skipped_cooldown' : 'skipped_unresponsive',
        ...(shortCircuitCooldown ? { cooldown: true } : {}),
        requestedQuality: quality, pickedQuality: quality,
        actualType: '', actualLabel: '', quality: '',
        reason: shortCircuit, error: shortCircuit,
        confirmed: false, elapsedMs: 0, checkedAt: Date.now(), skipped: true, attempts: [],
      };
      continue;
    }
    if (i > 0) await sleep(entry.multiBackend ? MULTI_CELL_GAP_MS : CELL_GAP_MS);
    const cell = await testCapability(entry, source, quality);
    cells[quality] = cell;
    if (cell.state === 'cooldown') {
      shortCircuitCooldown = true;
      shortCircuit = '基础档 ' + qualityLabel(quality) + ' 触发限流/冷却，本轮停止继续请求更高档位';
      continue;
    }
    if (i === 0 && cell.confirmed !== true && (!entry.multiBackend || cell.state === 'timeout')) {
      shortCircuit = '基础档 128k 默认测试曲未取到有效音频，未继续测试更高档位';
    }
  }
  const targetKey = normalizeCoreQuality(targetQuality) || targetQuality;
  const summaryCell = cells[targetKey] || cells.flac || cells['320k'] || cells['128k'];
  const okQualities = CORE_QUALITIES.filter((q) => cells[q] && cells[q].ok);
  const usableQualities = CORE_QUALITIES.filter((q) => cells[q] && cells[q].usable);
  const summaryOk = Boolean(summaryCell && summaryCell.ok);
  return {
    ok: summaryOk,
    status: summaryCell ? summaryCell.status : 'failed',
    quality: summaryCell?.actualType || '',
    actualLabel: summaryCell?.actualLabel || '',
    requestedQuality: targetQuality,
    pickedQuality: summaryCell?.pickedQuality || '',
    httpStatus: summaryCell?.httpStatus || 0,
    contentType: summaryCell?.contentType || '',
    host: summaryCell?.host || '',
    ...(Number(summaryCell?.totalBytes) > 0 ? { totalBytes: Number(summaryCell.totalBytes) } : {}),
    ...(Number(summaryCell?.audioSeconds) > 0 ? { audioSeconds: Number(summaryCell.audioSeconds) } : {}),
    elapsedMs: summaryCell?.elapsedMs || 0,
    checkedAt: summaryCell?.checkedAt || Date.now(),
    error: summaryOk ? '' : (summaryCell?.reason || ''),
    qualities: cells,
    capabilities: okQualities,
    usableQualities,
  };
}

async function testSource(entry, quality, prevRecord) {
  const relevant = (entry.sources || []).filter((name) => CHECK_PLATFORMS.includes(name));
  const routes = {};
  for (const source of relevant) {
    routes[source] = await testPlatform(entry, source, quality);
    if (source !== relevant[relevant.length - 1]) {
      await sleep(entry.multiBackend ? MULTI_PLATFORM_GAP_MS : PLATFORM_GAP_MS);
    }
  }
  const record = {
    ...(prevRecord || {}),
    hash: entry.hash,
    checkedAt: Date.now(),
    targetQuality: quality,
    routes,
  };
  return summarizeSourceRecord(record, entry);
}

export function createSourceManager({ getApi, files, log, getSettings }) {
  const logf = (message) => { try { if (typeof log === 'function') log(message); } catch (_) { /* 忽略 */ } };
  let syncing = false;
  let checking = false;
  let progress = { phase: '', done: 0, total: 0, current: '' };
  let queuedNames = new Set();
  let chain = Promise.resolve();
  let autoTimer = null;
  let autoStart = null;
  let activeEvaluation = null;
  let savedEvaluation = null;
  let savedEvaluationLoaded = false;

  const now = () => Date.now();

  function readJson(name, fallback) {
    try {
      const text = files.readText(name);
      if (!text || !text.trim()) return fallback;
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch (e) {
      logf('[sources] 读取 ' + name + ' 失败：' + sanitizeMessage(e));
      return fallback;
    }
  }

  function writeJson(name, value) {
    try {
      files.write(name, JSON.stringify(value));
    } catch (e) {
      logf('[sources] 写入 ' + name + ' 失败：' + sanitizeMessage(e));
    }
  }

  function readSubscription() {
    const raw = readJson(SUB_FILE, null) || {};
    const base = {
      version: 2,
      repo: SUBSCRIPTION_REPOS[0].repo,
      branch: SUBSCRIPTION_REPOS[0].branch,
      enabled: true,
      lastSyncAt: 0,
      lastAttemptAt: 0,
      lastHealthCheckAt: 0,
      lastError: '',
      lastResult: null,
      candidates: [],
      suppressed: [],
      repos: [],
      customRepos: [],
    };
    if (Number(raw.version || 1) < 2 || !Array.isArray(raw.repos)) {
      return {
        ...base,
        enabled: raw.enabled !== false,
        lastHealthCheckAt: Number(raw.lastHealthCheckAt) || 0,
        suppressed: Array.isArray(raw.suppressed) ? raw.suppressed.map(String) : [],
        customRepos: normalizeCustomRepoList(raw.customRepos),
      };
    }
    return {
      ...base,
      ...raw,
      version: 2,
      repo: base.repo,
      branch: base.branch,
      suppressed: Array.isArray(raw.suppressed) ? raw.suppressed.map(String) : [],
      candidates: Array.isArray(raw.candidates) ? raw.candidates : [],
      repos: Array.isArray(raw.repos) ? raw.repos : [],
      customRepos: normalizeCustomRepoList(raw.customRepos),
    };
  }

  function writeSubscription(value) {
    writeJson(SUB_FILE, value);
  }

  function readHealth() {
    const raw = readJson(HEALTH_FILE, null) || {};
    const sources = raw.sources && typeof raw.sources === 'object' && !Array.isArray(raw.sources) ? raw.sources : {};
    return { version: 1, updatedAt: 0, checking: false, ...raw, sources };
  }

  function writeHealth(value) {
    writeJson(HEALTH_FILE, value);
  }

  async function rebuildRoutes() {
    const api = await getApi();
    let scripts = [];
    try { scripts = typeof api.listSources === 'function' ? api.listSources() : []; } catch (_) { scripts = []; }
    const health = readHealth();
    health.version = HEALTH_VERSION;
    health.routeTable = buildRouteTable(health.sources, scripts);
    writeHealth(health);
    return health.routeTable;
  }

  async function ensureRouteTable() {
    const health = readHealth();
    if (health.version >= HEALTH_VERSION && health.routeTable && typeof health.routeTable === 'object') return health.routeTable;
    return rebuildRoutes();
  }

  async function applyEvaluationCell(entry, platform, quality, cell, track, loadedFallback = null) {
    const api = await getApi();
    let scripts = [];
    try {
      scripts = typeof api.getLoadedSourcesForHealth === 'function'
        ? await api.getLoadedSourcesForHealth()
        : (typeof api.listSources === 'function' ? api.listSources() : []);
    } catch (_) {
      scripts = Array.isArray(loadedFallback) ? loadedFallback : [];
    }
    const current = scripts.find((item) => item && item.name === entry.name);
    if (!current) return false;
    const health = readHealth();
    const prev = health.sources[entry.name] && health.sources[entry.name].hash === current.hash
      ? health.sources[entry.name]
      : {};
    const routes = JSON.parse(JSON.stringify(prev.routes || {}));
    if (!routes[platform] || typeof routes[platform] !== 'object') routes[platform] = {};
    if (!routes[platform].qualities || typeof routes[platform].qualities !== 'object') routes[platform].qualities = {};
    routes[platform].qualities[quality] = {
      ...cell,
      testSong: String(track && track.title ? track.title : ''),
      testMode: 'manual',
    };
    let record = {
      ...prev,
      hash: current.hash,
      checkedAt: now(),
      targetQuality: prev.targetQuality || qualityBand(typeof getSettings === 'function' ? getSettings() : {}),
      routes,
    };
    record = summarizeSourceRecord(record, current);
    health.version = HEALTH_VERSION;
    health.sources[entry.name] = record;
    health.updatedAt = now();
    health.routeTable = buildRouteTable(health.sources, scripts);
    writeHealth(health);
    return true;
  }

  function readSavedEvaluation() {
    if (!savedEvaluationLoaded) {
      savedEvaluation = readJson(EVALUATION_FILE, null);
      savedEvaluationLoaded = true;
    }
    return savedEvaluation;
  }

  function evaluationSnapshot(job) {
    if (!job) return null;
    refreshEvaluationSummary(job);
    return JSON.parse(JSON.stringify(job));
  }

  function persistEvaluation(job) {
    const snapshot = evaluationSnapshot(job);
    savedEvaluation = snapshot;
    savedEvaluationLoaded = true;
    writeJson(EVALUATION_FILE, snapshot);
    return snapshot;
  }

  function getSampleTracks() {
    const out = [];
    for (const platform of CHECK_PLATFORMS) {
      (SAMPLE_TRACKS[platform] || []).forEach((sample, index) => {
        const info = sample.info;
        out.push({
          key: 'sample:' + platform + ':' + index,
          sample: true,
          provider: platform === 'tx' ? 'qq' : 'netease',
          id: String(info.id || ''),
          platform,
          title: sample.title,
          artist: String(info.artist || ''),
          album: String(info.album || ''),
          durationSec: Number(info.duration) || 0,
          musicInfo: { ...info },
        });
      });
    }
    return out;
  }

  async function startEvaluation({ track, platform, qualities, sources } = {}) {
    if (activeEvaluation && activeEvaluation.status === 'running') {
      return { started: false, busy: true, job: evaluationSnapshot(activeEvaluation) };
    }
    if (syncing || checking) throw new Error('正在同步或检查音源，请稍后再开始评测');
    const targetPlatform = String(platform || '').toLowerCase();
    if (!CHECK_PLATFORMS.includes(targetPlatform)) throw new Error('不支持的评测平台');
    if (!track || !track.key || !track.musicInfo) throw new Error('请先选择要评测的歌曲');
    if (track.platform && track.platform !== targetPlatform) {
      throw new Error('歌曲与评测平台不一致，请重新选择歌曲');
    }
    const requestedQualities = [...new Set((Array.isArray(qualities) ? qualities : [])
      .map((item) => String(item || '').toLowerCase()))]
      .filter((item) => CORE_QUALITIES.includes(item))
      .sort((a, b) => CORE_QUALITIES.indexOf(a) - CORE_QUALITIES.indexOf(b));
    if (!requestedQualities.length) throw new Error('请至少选择一个评测档位');

    const api = await getApi();
    let loaded = [];
    try {
      loaded = typeof api.getLoadedSourcesForHealth === 'function'
        ? await api.getLoadedSourcesForHealth()
        : [];
    } catch (_) {
      loaded = [];
    }
    const runnable = loaded.filter((entry) => entry &&
      !entry.managed &&
      !(Array.isArray(entry.blockedBy) && entry.blockedBy.length) &&
      Array.isArray(entry.sources) &&
      entry.sources.includes(targetPlatform));
    const wanted = Array.isArray(sources) && sources.length
      ? new Set(sources.map(String))
      : null;
    const entries = wanted ? runnable.filter((entry) => wanted.has(entry.name)) : runnable;
    if (!entries.length) throw new Error('所选平台没有可评测的音源');

    const createdAt = now();
    const job = {
      id: 'eval-' + createdAt.toString(36) + '-' + Math.random().toString(36).slice(2, 8),
      status: 'running',
      cancelRequested: false,
      createdAt,
      startedAt: createdAt,
      updatedAt: createdAt,
      finishedAt: 0,
      platform: targetPlatform,
      qualities: requestedQualities,
      track: {
        key: track.key,
        provider: track.provider || '',
        id: track.id || '',
        platform: targetPlatform,
        title: track.title || '',
        artist: track.artist || '',
        album: track.album || '',
        durationSec: Number(track.durationSec) || 0,
      },
      totalSteps: entries.length * requestedQualities.length,
      completedSteps: 0,
      current: null,
      results: entries.map((entry) => ({
        name: entry.name,
        multiBackend: Boolean(entry.multiBackend),
        sources: Array.isArray(entry.sources) ? [...entry.sources] : [],
        cells: {},
      })),
      summary: {},
    };
    const entryByName = new Map(entries.map((entry) => [entry.name, entry]));
    const musicInfo = track.musicInfo;
    refreshEvaluationSummary(job);
    activeEvaluation = job;
    logf('[evaluate] 开始评测「' + job.track.title + '」 · ' + targetPlatform + ' · ' +
      requestedQualities.map(qualityLabel).join('/') + ' · ' + entries.length + ' 个音源');

    const run = async () => {
      try {
        let stopped = false;
        let appliedCells = 0;
        for (const item of job.results) {
          const entry = entryByName.get(item.name);
          if (!entry) continue;
          let cooldownBlock = null;
          for (const quality of job.qualities) {
            if (job.cancelRequested) { stopped = true; break; }
            job.current = {
              source: item.name,
              quality,
              index: job.completedSteps + 1,
              total: job.totalSteps,
            };
            job.updatedAt = now();
            const startedAt = Date.now();
            let cell;
            if (cooldownBlock) {
              const reason = (cooldownBlock.reason || '音源冷却中') + '（上一步已触发限流/冷却，本轮停止继续请求）';
              cell = {
                ok: false, usable: false, confirmed: false, state: 'cooldown', status: 'skipped_cooldown', cooldown: true,
                requestedQuality: quality, pickedQuality: quality,
                actualType: '', actualLabel: '', quality: '',
                reason, error: reason, attempts: [],
                elapsedMs: 0, checkedAt: Date.now(),
              };
            } else {
              if (Object.keys(item.cells).length) {
                await sleep(entry.multiBackend ? MULTI_CELL_GAP_MS : CELL_GAP_MS);
                if (job.cancelRequested) { stopped = true; break; }
              }
              try {
                cell = await testCapability(
                  entry,
                  targetPlatform,
                  quality,
                  [{ title: job.track.title, info: musicInfo }],
                  true,
                );
              } catch (e) {
                const message = sanitizeMessage(e);
                cell = {
                  ok: false, usable: false, confirmed: false, state: 'unverified', status: 'evaluation_error',
                  requestedQuality: quality, pickedQuality: quality,
                  actualType: '', actualLabel: '', quality: '',
                  reason: message, error: message, attempts: [],
                  elapsedMs: Date.now() - startedAt, checkedAt: Date.now(),
                };
              }
              if (cell.state === 'cooldown') cooldownBlock = cell;
            }
            item.cells[quality] = cell;
            try {
              if (await applyEvaluationCell(entry, targetPlatform, quality, cell, job.track, loaded)) appliedCells++;
              else logf('[evaluate] 「' + item.name + '」已移除，结果未写入路由表');
            } catch (e) {
              logf('[evaluate] 写入路由表失败（' + item.name + ' ' + targetPlatform + ' ' + quality + '）：' + sanitizeMessage(e));
            }
            job.completedSteps++;
            job.current = null;
            job.updatedAt = now();
            refreshEvaluationSummary(job);
          }
          if (stopped) break;
          if (item !== job.results[job.results.length - 1]) {
            await sleep(entry.multiBackend ? MULTI_SOURCE_GAP_MS : PLATFORM_GAP_MS);
          }
        }
        job.current = null;
        job.status = job.cancelRequested ? 'cancelled' : 'done';
        job.finishedAt = now();
        job.updatedAt = job.finishedAt;
        const snapshot = persistEvaluation(job);
        logf('[evaluate] 评测' + (snapshot.status === 'cancelled' ? '已停止' : '完成') +
          '：达标 ' + snapshot.summary.okCells + '/' + snapshot.summary.testedCells +
          ' · 路由表已更新 ' + appliedCells + ' 格' +
          (snapshot.summary.best ? ' · 最佳「' + snapshot.summary.best.source + '」' : ''));
      } catch (e) {
        job.status = 'error';
        job.error = sanitizeMessage(e);
        job.finishedAt = now();
        job.updatedAt = job.finishedAt;
        job.current = null;
        persistEvaluation(job);
        logf('[evaluate] 评测异常：' + job.error);
      }
    };
    setTimeout(() => { run().catch(() => {}); }, 0);
    return { started: true, job: evaluationSnapshot(job) };
  }

  function getEvaluation(id) {
    const key = String(id || '').trim();
    if (activeEvaluation && (!key || activeEvaluation.id === key)) {
      return evaluationSnapshot(activeEvaluation);
    }
    const saved = readSavedEvaluation();
    if (saved && (!key || saved.id === key)) {
      refreshEvaluationSummary(saved);
      return JSON.parse(JSON.stringify(saved));
    }
    return null;
  }

  function getLastEvaluation() {
    if (activeEvaluation) return evaluationSnapshot(activeEvaluation);
    const saved = readSavedEvaluation();
    if (!saved) return null;
    refreshEvaluationSummary(saved);
    return JSON.parse(JSON.stringify(saved));
  }

  function cancelEvaluation(id) {
    const key = String(id || '').trim();
    if (!activeEvaluation || (key && activeEvaluation.id !== key)) {
      const saved = readSavedEvaluation();
      if (saved && (!key || saved.id === key)) {
        refreshEvaluationSummary(saved);
        return { ok: true, stopping: false, job: JSON.parse(JSON.stringify(saved)) };
      }
      return { ok: false, error: '评测任务不存在' };
    }
    if (activeEvaluation.status !== 'running') {
      return { ok: true, stopping: false, job: evaluationSnapshot(activeEvaluation) };
    }
    activeEvaluation.cancelRequested = true;
    activeEvaluation.updatedAt = now();
    return { ok: true, stopping: true, job: evaluationSnapshot(activeEvaluation) };
  }

  function enqueue(task) {
    chain = chain.then(task, task).catch((e) => logf('[sources] 后台任务异常：' + sanitizeMessage(e)));
    return chain;
  }

  async function fetchRepoTarget(spec, kind, branch, name) {
    const slug = spec.slug;
    const urls = [
      `https://gcore.jsdelivr.net/gh/${slug}@${branch}/${name}`,
      `https://raw.githubusercontent.com/${slug}/${branch}/${name}`,
      `https://gh-proxy.com/https://raw.githubusercontent.com/${slug}/${branch}/${name}`,
      `https://gh-proxy.org/raw.githubusercontent.com/${slug}/${branch}/${name}`,
      `https://ghproxy.net/raw.githubusercontent.com/${slug}/${branch}/${name}`,
    ];
    const errors = [];
    for (const url of urls) {
      try {
        const text = await fetchText(url);
        if (!text || !text.trim()) { errors.push('内容为空'); continue; }
        if (kind === 'readme') {
          if (/#{2,6}\s+/.test(text) && /https?:\/\/[^\s]+\.js(?:\?[^\s]*)?/i.test(text)) return text;
          errors.push('内容无效');
          continue;
        }
        if (Object.keys(parsePdoneHealthState(text).sources).length) return text;
        errors.push('检测结果为空');
      } catch (e) {
        errors.push(sanitizeMessage(e));
      }
    }
    throw new Error((kind === 'readme' ? '订阅仓库说明获取失败：' : '订阅仓库每日检测结果获取失败：') + errors.join('；'));
  }

  async function fetchScript(candidate) {
    const errors = [];
    for (const url of candidate.urls) {
      try {
        const text = await fetchText(url);
        if (text.length < 80) { errors.push('内容过短'); continue; }
        if (/^\s*<!doctype html|<html[\s>]/i.test(text)) { errors.push('返回了网页'); continue; }
        if (!/globalThis\.lx|EVENT_NAMES/.test(text)) { errors.push('不是洛雪音源脚本'); continue; }
        return { text, url };
      } catch (e) {
        errors.push(sanitizeMessage(e));
      }
    }
    throw new Error('下载失败：' + errors.slice(0, 3).join('；'));
  }

  async function resolveGitHubDefaultBranch(slug) {
    try {
      const text = await fetchText('https://api.github.com/repos/' + slug, 12000);
      const data = JSON.parse(text);
      return data && data.default_branch ? String(data.default_branch) : '';
    } catch (_) {
      return '';
    }
  }

  async function discoverCustomRepoScripts(spec) {
    const fallbackName = spec.label || spec.name || '自定义音源';
    if (spec.detection === 'direct-url' && spec.directUrl) {
      return {
        branch: spec.branch || '',
        candidates: [{ name: fallbackName, dir: 'direct', urls: [spec.directUrl], preferMetaName: true }],
      };
    }
    if (!spec.slug) throw new Error('自定义仓库缺少 owner/repo');
    let branch = spec.branch || '';
    if (!branch) branch = await resolveGitHubDefaultBranch(spec.slug);
    const branches = branch ? [branch] : ['main', 'master'];

    if (spec.detection === 'direct-script' && spec.file) {
      const urls = [];
      for (const currentBranch of branches) {
        for (const url of directScriptUrls({ slug: spec.slug, branch: currentBranch }, spec.file)) {
          if (!urls.includes(url)) urls.push(url);
        }
      }
      return {
        branch: branch || 'main/master',
        candidates: [{
          name: fallbackName || spec.file.split('/').pop().replace(/\.js$/i, ''),
          dir: spec.file.replace(/\.js$/i, ''),
          urls,
          preferMetaName: true,
        }],
      };
    }

    let treeError = '';
    for (const currentBranch of branches) {
      try {
        const treeText = await fetchText(
          'https://api.github.com/repos/' + spec.slug + '/git/trees/' +
          encodeURIComponent(currentBranch) + '?recursive=1',
          15000,
        );
        const tree = JSON.parse(treeText);
        const paths = (Array.isArray(tree && tree.tree) ? tree.tree : [])
          .filter((item) => item && item.type === 'blob' && /\.js$/i.test(String(item.path || '')))
          .filter((item) => !/(^|\/)(node_modules|\.git|bower_components)\//i.test(item.path))
          .filter((item) => !/\.min\.js$/i.test(item.path))
          .filter((item) => !Number(item.size) || Number(item.size) <= 2 * 1024 * 1024)
          .map((item) => item.path)
          .slice(0, 80);
        if (paths.length) {
          return {
            branch: currentBranch,
            candidates: paths.map((filePath) => ({
              name: paths.length === 1 ? fallbackName : filePath.split('/').pop().replace(/\.js$/i, ''),
              dir: filePath.replace(/\.js$/i, ''),
              urls: directScriptUrls({ slug: spec.slug, branch: currentBranch }, filePath),
              preferMetaName: true,
            })),
          };
        }
      } catch (e) {
        treeError = sanitizeMessage(e);
      }
    }

    let readmeError = '';
    for (const currentBranch of branches) {
      try {
        const markdown = await fetchRepoTarget({ slug: spec.slug }, 'readme', currentBranch, 'README.md');
        const parsed = parseRepoReadme(markdown);
        if (parsed.length) {
          return {
            branch: currentBranch,
            candidates: parsed.map((item) => ({ ...item, preferMetaName: true })),
          };
        }
      } catch (e) {
        readmeError = sanitizeMessage(e);
      }
    }
    throw new Error('仓库中没有发现可用洛雪脚本' + (treeError || readmeError ? '（' + (treeError || readmeError) + '）' : ''));
  }

  async function syncNow(reason) {
    const startedAt = now();
    const sub = readSubscription();
    const specs = allSubscriptionSpecs(sub);
    const subscriptionIds = new Set(specs.map((item) => item.id));
    sub.lastAttemptAt = startedAt;
    sub.lastError = '';
    sub.repo = SUBSCRIPTION_REPOS[0].repo;
    writeSubscription(sub);

    const result = {
      at: startedAt, source: reason, total: 0,
      imported: 0, updated: 0, skipped: 0,
      duplicates: 0, unavailable: 0,
      failed: [], removed: [], repos: [],
    };
    let parsedCandidates = null;
    let repoResults = [];
    try {
      const suppressed = new Set(sub.suppressed);
      const availableTargets = [];
      for (const spec of specs) {
        const rr = {
          id: spec.id, name: spec.label || spec.name || spec.id,
          repo: spec.repo, branch: spec.branch, detection: spec.detection, custom: Boolean(spec.custom),
          ok: false, statusAt: '', candidates: 0, available: 0, unavailable: 0,
          imported: 0, updated: 0, skipped: 0, error: '',
        };
        try {
          progress = { phase: 'sync', done: repoResults.length, total: specs.length, current: rr.name };
          let all;
          let status;
          if (spec.custom) {
            const found = await discoverCustomRepoScripts(spec);
            all = found.candidates;
            if (!all.length) throw new Error('仓库中没有发现可用洛雪脚本');
            rr.branch = found.branch || spec.branch || '';
            const statusSources = {};
            for (const item of all) {
              statusSources[item.dir + '.js'] = { available: true, label: '自定义仓库脚本' };
              statusSources[item.dir] = { available: true, label: '自定义仓库脚本' };
            }
            status = { updatedAt: '', sources: statusSources };
          } else if (spec.detection === 'direct-script') {
            const fileName = spec.file || 'lx-source.js';
            const dir = fileName.replace(/\.js$/i, '');
            const label = spec.label || dir;
            all = [{ name: label, dir, urls: directScriptUrls(spec, fileName) }];
            status = {
              updatedAt: '',
              sources: {
                [fileName]: { available: true, label: '仓库主脚本' },
                [dir]: { available: true, label: '仓库主脚本' },
              },
            };
          } else {
            const markdown = await fetchRepoTarget(spec, 'readme', spec.branch, 'README.md');
            all = parseRepoReadme(markdown);
            if (!all.length) throw new Error('订阅仓库没有解析到音源脚本');
            status = spec.detection === 'health-state'
              ? parsePdoneHealthState(await fetchRepoTarget(spec, 'health', spec.healthBranch || 'health-status', 'health-state.json'))
              : parseLiuyunssStatus(markdown);
          }
          rr.statusAt = status.updatedAt || '';
          rr.candidates = all.length;
          for (const item of all) {
            const statusEntry = status.sources[item.dir + '.js'] || status.sources[item.dir] || null;
            if (!statusEntry || !statusEntry.available) {
              rr.unavailable++;
              result.unavailable++;
              const why = statusEntry ? '仓库检测为 ' + statusEntry.label : '仓库未给出可用检测结果';
              logf('[sources] 跳过「' + spec.id + ' · ' + item.name + '」：' + why);
              continue;
            }
            rr.available++;
            availableTargets.push({
              ...item,
              repoId: spec.id,
              repoPriority: Number(spec.priority) || 0,
              statusLabel: statusEntry.label,
              preferMetaName: Boolean(item.preferMetaName),
              discovered: Boolean(spec.custom && spec.detection === 'auto'),
            });
          }
          rr.ok = true;
        } catch (e) {
          rr.error = sanitizeMessage(e);
          logf('[sources] 读取订阅仓库「' + spec.id + '」失败：' + rr.error);
        }
        repoResults.push(rr);
        result.repos = repoResults.map((item) => ({ ...item }));
      }
      if (!repoResults.some((item) => item.ok)) {
        throw new Error('所有订阅仓库读取失败：' + repoResults.map((item) => item.id + ' ' + item.error).join('；'));
      }
      result.total = availableTargets.length;
      progress = { phase: 'download', done: 0, total: availableTargets.length, current: '' };

      const fetched = [];
      let downloaded = 0;
      await runPool(availableTargets, 4, async (candidate) => {
        progress = { ...progress, current: candidate.name };
        try {
          const got = await fetchScript(candidate);
          const meta = parseScriptMeta(got.text, candidate.name);
          fetched.push({
            ...candidate, ...got, ...meta,
            name: candidate.preferMetaName && meta.infoName ? meta.infoName : candidate.name,
            hash: fingerprint(got.text),
          });
        } catch (e) {
          const message = sanitizeMessage(e);
          if (candidate.discovered && /不是洛雪音源脚本|内容过短|返回了网页/.test(message)) {
            logf('[sources] 自定义仓库跳过非音源脚本「' + candidate.name + '」：' + message);
          } else {
            result.failed.push({ name: candidate.name, error: message });
            logf('[sources] 下载「' + candidate.name + '」失败：' + message);
          }
        } finally {
          downloaded++;
          progress = { phase: 'download', done: downloaded, total: availableTargets.length, current: candidate.name };
        }
      });
      for (const rr of repoResults) {
        if (!rr.custom) continue;
        const okCount = fetched.filter((item) => item.repoId === rr.id).length;
        rr.available = okCount;
        rr.unavailable = Math.max(0, Number(rr.candidates || 0) - okCount);
      }
      result.repos = repoResults.map((item) => ({ ...item }));

      const groups = new Map();
      for (const item of fetched) {
        const key = item.normName || normalizeComparableName(item.name);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
      }
      const selected = [];
      for (const items of groups.values()) {
        items.sort((a, b) => {
          const versionDiff = compareVersions(b.version, a.version);
          if (versionDiff) return versionDiff;
          const priorityDiff = Number(a.repoPriority) - Number(b.repoPriority);
          if (priorityDiff) return priorityDiff;
          return String(a.name).localeCompare(String(b.name));
        });
        const winner = items[0];
        const aliases = [...new Set(items.map((item) => item.name))];
        if (items.length > 1) {
          result.duplicates += items.length - 1;
          logf('[sources] 去重：' + items.map((item) => item.repoId + ' · ' + item.name + '(' + item.version + ')').join(' vs ') +
            ' → 保留 ' + winner.repoId + ' · ' + winner.name + '(' + winner.version + ')');
        }
        if (aliases.some((name) => suppressed.has(name))) {
          result.skipped++;
          continue;
        }
        selected.push({ ...winner, aliases });
      }

      const api = await getApi();
      let existing = [];
      try { existing = typeof api.listSources === 'function' ? api.listSources() : []; } catch (_) { existing = []; }
      const existingByName = new Map(existing.map((item) => [item.name, item]));
      const existingByInfo = new Map();
      for (const item of existing) {
        const norm = normalizeComparableName(item.infoName || item.name);
        if (!existingByInfo.has(norm)) existingByInfo.set(norm, []);
        existingByInfo.get(norm).push(item);
      }
      const planned = [];
      for (const winner of selected) {
        let current = existingByName.get(winner.name) || null;
        if (!current) {
          const twins = existingByInfo.get(winner.normName) || [];
          const managedTwin = twins.find((item) => subscriptionIds.has(item.subscription));
          if (managedTwin) current = managedTwin;
          else if (twins.length) {
            result.skipped++;
            logf('[sources] 跳过重复导入「' + winner.name + '」：已有同源音源「' + twins[0].name + '」');
            continue;
          }
        }
        planned.push({ ...winner, targetName: current ? current.name : winner.name, current });
      }

      progress = { phase: 'import', done: 0, total: planned.length, current: '' };
      let processed = 0;
      for (const candidate of planned) {
        processed++;
        progress = { phase: 'import', done: processed, total: planned.length, current: candidate.targetName };
        const current = candidate.current;
        const rr = repoResults.find((item) => item.id === candidate.repoId);
        if (current && current.hash === candidate.hash && current.subscription === candidate.repoId) {
          result.skipped++;
          if (rr) rr.skipped++;
          continue;
        }
        try {
          await api.importSource({
            name: candidate.targetName,
            source: candidate.text,
            meta: {
              origin: candidate.url,
              subscription: candidate.repoId,
              importedAt: (current && current.importedAt) || now(),
            },
          });
          if (current) {
            result.updated++;
            if (rr) rr.updated++;
          } else {
            result.imported++;
            if (rr) rr.imported++;
          }
          logf('[sources] 已' + (current ? '更新' : '导入') + '订阅音源「' + candidate.targetName + '」(' + candidate.repoId + ')');
        } catch (e) {
          const message = sanitizeMessage(e);
          result.failed.push({ name: candidate.targetName, error: message });
          logf('[sources] 导入「' + candidate.targetName + '」失败：' + message);
        }
      }

      const targetNames = new Set(planned.map((item) => item.targetName));
      const selectedInfoNames = new Set();
      for (const winner of selected) {
        selectedInfoNames.add(winner.normName);
        for (const alias of winner.aliases) selectedInfoNames.add(normalizeComparableName(alias));
      }
      const succeededIds = new Set(repoResults.filter((item) => item.ok).map((item) => item.id));
      const health = readHealth();
      const sources = { ...health.sources };
      let healthDirty = false;
      for (const item of existing) {
        if (!subscriptionIds.has(item.subscription)) continue;
        if (!succeededIds.has(item.subscription)) continue;
        if (targetNames.has(item.name) || suppressed.has(item.name)) continue;
        if (selectedInfoNames.has(normalizeComparableName(item.infoName || item.name))) continue;
        const prev = sources[item.name];
        if (prev && prev.hash === item.hash && prev.status === 'removed') continue;
        sources[item.name] = {
          hash: item.hash,
          status: 'removed',
          enabled: false,
          checkedAt: now(),
          error: '仓库检测为不可用或已下架，已停止自动导入',
          routes: prev && prev.routes ? prev.routes : {},
        };
        result.removed.push(item.name);
        healthDirty = true;
      }
      if (healthDirty) {
        health.sources = sources;
        let currentScripts = [];
        try { currentScripts = typeof api.listSources === 'function' ? api.listSources() : []; } catch (_) { currentScripts = []; }
        health.version = HEALTH_VERSION;
        health.routeTable = buildRouteTable(sources, currentScripts);
        health.updatedAt = now();
        writeHealth(health);
      }
      parsedCandidates = planned.map((item) => ({
        name: item.targetName, dir: item.dir, repo: item.repoId, urls: item.urls,
      }));
      result.repos = repoResults.map((item) => ({ ...item }));
    } catch (e) {
      result.error = sanitizeMessage(e);
      logf('[sources] 同步失败：' + result.error);
    } finally {
      const latest = readSubscription();
      latest.version = 2;
      latest.repo = SUBSCRIPTION_REPOS[0].repo;
      latest.branch = SUBSCRIPTION_REPOS[0].branch;
      latest.enabled = sub.enabled !== false;
      latest.repos = repoResults.map((item) => ({ ...item }));
      latest.lastAttemptAt = startedAt;
      latest.lastResult = result;
      latest.lastError = result.error || '';
      if (!result.error) {
        latest.lastSyncAt = now();
        if (parsedCandidates) latest.candidates = parsedCandidates;
      }
      writeSubscription(latest);
    }
  }

  async function checkNow({ reason = 'manual', names = null } = {}) {
    checking = true;
    try {
      let namesFilter = Array.isArray(names) && names.length ? [...new Set(names.map(String))] : null;
      let ranAny = false;
      for (;;) {
        if (queuedNames.size) {
          const extra = [...queuedNames];
          queuedNames.clear();
          if (namesFilter) namesFilter = [...new Set([...namesFilter, ...extra])];
          else if (!ranAny) namesFilter = null;
          else namesFilter = extra;
        }
        const api = await getApi();
        let loaded = [];
        try {
          loaded = typeof api.getLoadedSourcesForHealth === 'function' ? await api.getLoadedSourcesForHealth() : [];
        } catch (e) {
          logf('[sources] 读取已导入音源失败：' + sanitizeMessage(e));
          break;
        }
        const candidates = namesFilter ? loaded.filter((entry) => namesFilter.includes(entry.name)) : loaded;
        const skipped = candidates.filter((entry) => entry.managed || (Array.isArray(entry.blockedBy) && entry.blockedBy.length > 0));
        for (const entry of skipped) {
          const why = entry.managed
            ? '内嵌子源已由独立音源托管，不重复调用'
            : '内嵌子源「' + entry.blockedBy.join('、') + '」已禁用，已自动跳过';
          logf('[sources] 跳过「' + entry.name + '」：' + why);
        }
        const targets = candidates.filter((entry) => !(entry.managed || (Array.isArray(entry.blockedBy) && entry.blockedBy.length > 0)));
        if (!targets.length && !namesFilter) {
          logf('[sources] 没有可检查的音源');
          break;
        }
        ranAny = true;
        const settings = typeof getSettings === 'function' ? getSettings() : {};
        const quality = qualityBand(settings);
        const health = readHealth();
        const next = {
          version: HEALTH_VERSION,
          updatedAt: health.updatedAt || 0,
          checking: true,
          sources: { ...health.sources },
          routeTable: health.routeTable || {},
        };
        if (!namesFilter) {
          const loadedNames = new Set(loaded.map((entry) => entry.name));
          for (const key of Object.keys(next.sources)) {
            if (!loadedNames.has(key)) delete next.sources[key];
          }
        }
        next.routeTable = buildRouteTable(next.sources, loaded);
        writeHealth(next);
        progress = { phase: 'check', done: 0, total: targets.length, current: '' };
        let done = 0;
        const checkOne = async (entry) => {
          progress = { ...progress, current: entry.name };
          const prevRecord = next.sources[entry.name] || null;
          const result = await testSource(entry, quality, prevRecord);
          done++;
          progress = { phase: 'check', done, total: targets.length, current: entry.name };
          let stillExists = true;
          try {
            stillExists = (api.listSources ? api.listSources() : []).some((item) => item.name === entry.name);
          } catch (_) { /* 保留检查结果 */ }
          if (!stillExists) return;
          next.sources[entry.name] = result;
          next.routeTable = buildRouteTable(next.sources, loaded);
          next.updatedAt = now();
          writeHealth(next);
          if (result.status === 'unhealthy') {
            logf('[sources] 已自动禁用「' + entry.name + '」：' + (result.error || '所有线路不可用'));
          } else if (result.status === 'cooldown') {
            logf('[sources] 「' + entry.name + '」冷却中，暂不禁用：' + (result.error || '稍后自动复检'));
          } else if (result.status === 'degraded') {
            logf('[sources] 「' + entry.name + '」部分线路不可用：' + (result.error || ''));
          } else if (prevRecord && prevRecord.enabled === false && result.enabled) {
            logf('[sources] 「' + entry.name + '」已恢复可用');
          }
        };
        const singleTargets = targets.filter((entry) => !entry.multiBackend);
        const multiTargets = targets.filter((entry) => entry.multiBackend);
        await runPool(singleTargets, 2, checkOne);
        for (const entry of multiTargets) {
          await checkOne(entry);
          await sleep(MULTI_SOURCE_GAP_MS);
        }
        try {
          const currentNames = new Set((api.listSources ? api.listSources() : []).map((item) => item.name));
          for (const key of Object.keys(next.sources)) {
            if (!currentNames.has(key)) delete next.sources[key];
          }
        } catch (_) { /* 保留已有结果 */ }
        next.checking = false;
        next.routeTable = buildRouteTable(next.sources, loaded);
        next.updatedAt = now();
        writeHealth(next);
        const counts = Object.values(next.sources).reduce((acc, item) => {
          if (!item) return acc;
          if (item.enabled === false) acc.disabled++;
          else if (item.status === 'degraded') acc.degraded++;
          else if (item.status === 'cooldown') acc.cooldown++;
          else if (item.status === 'healthy') acc.healthy++;
          else acc.other++;
          return acc;
        }, { healthy: 0, degraded: 0, cooldown: 0, disabled: 0, other: 0 });
        logf('[sources] 健康检查完成（' + reason + '）：可用 ' + counts.healthy +
          '，部分可用 ' + counts.degraded + '，冷却中 ' + counts.cooldown + '，已禁用 ' + counts.disabled);
        const sub = readSubscription();
        sub.lastHealthCheckAt = now();
        writeSubscription(sub);
        if (!queuedNames.size) break;
        namesFilter = null;
      }
      if (ranAny) {
        const sub = readSubscription();
        sub.lastHealthCheckAt = now();
        writeSubscription(sub);
      }
    } finally {
      checking = false;
    }
  }

  function startSync(reason = 'manual', { autoCheck = true } = {}) {
    if (syncing || checking || (activeEvaluation && activeEvaluation.status === 'running')) return { started: false, busy: true };
    syncing = true;
    progress = { phase: 'queued', done: 0, total: 0, current: '' };
    enqueue(async () => {
      try {
        await syncNow(reason);
        if (autoCheck) await checkNow({ reason: 'after-sync' });
      } finally {
        syncing = false;
        if (!checking) progress = { phase: '', done: 0, total: 0, current: '' };
      }
    });
    return { started: true };
  }

  function startCheck(reason = 'manual', names = null) {
    if (activeEvaluation && activeEvaluation.status === 'running') return { started: false, busy: true };
    if (syncing || checking) {
      if (Array.isArray(names)) for (const name of names) queuedNames.add(String(name));
      return { started: false, busy: true };
    }
    checking = true;
    if (Array.isArray(names)) for (const name of names) queuedNames.add(String(name));
    progress = { phase: 'check', done: 0, total: 0, current: '' };
    enqueue(async () => {
      try {
        await checkNow({ reason, names });
      } finally {
        checking = false;
        if (!syncing) progress = { phase: '', done: 0, total: 0, current: '' };
      }
    });
    return { started: true };
  }

  function clearHealthFor(name) {
    const key = String(name || '').trim();
    if (!key) return;
    const health = readHealth();
    if (!health.sources[key]) return;
    delete health.sources[key];
    health.routeTable = pruneRouteTable(health.routeTable, key);
    health.updatedAt = now();
    writeHealth(health);
  }

  function enableSource(name) {
    const key = String(name || '').trim();
    if (!key) throw new Error('缺少音源名称');
    if (syncing || checking || (activeEvaluation && activeEvaluation.status === 'running')) {
      throw new Error('正在同步、检查或评测，请稍后再试');
    }
    clearHealthFor(key);
    startCheck('enable', [key]);
  }

  function onManualImport(name) {
    const key = String(name || '').trim();
    if (!key) return;
    const sub = readSubscription();
    if (sub.suppressed.includes(key)) {
      sub.suppressed = sub.suppressed.filter((item) => item !== key);
      writeSubscription(sub);
    }
    startCheck('manual-import', [key]);
  }

  function onSourceRemoved(name, wasSubscribed) {
    const key = String(name || '').trim();
    if (!key) return;
    clearHealthFor(key);
    queuedNames.delete(key);
    if (wasSubscribed) {
      const sub = readSubscription();
      if (!sub.suppressed.includes(key)) {
        sub.suppressed = [...sub.suppressed, key];
        writeSubscription(sub);
      }
    }
  }

  function restoreSuppressed() {
    if (syncing || checking) return { started: false, busy: true };
    const sub = readSubscription();
    sub.suppressed = [];
    writeSubscription(sub);
    return startSync('restore');
  }

  function addCustomRepo(input = {}) {
    if (syncing || checking || (activeEvaluation && activeEvaluation.status === 'running')) {
      throw new Error('正在同步、检查或评测，请稍后再添加');
    }
    const spec = normalizeCustomRepo(input);
    const sub = readSubscription();
    const repos = normalizeCustomRepoList(sub.customRepos);
    const index = repos.findIndex((item) => item.id === spec.id);
    if (index >= 0) repos[index] = spec;
    else repos.push(spec);
    sub.version = 2;
    sub.customRepos = repos;
    writeSubscription(sub);
    logf('[sources] ' + (index >= 0 ? '更新' : '添加') + '自定义订阅仓库「' + spec.label + '」：' + spec.repo +
      (spec.branch ? ' · ' + spec.branch : '') + (spec.file ? ' · ' + spec.file : ''));
    return { ok: true, updated: index >= 0, repo: spec };
  }

  async function removeCustomRepo(id) {
    if (syncing || checking || (activeEvaluation && activeEvaluation.status === 'running')) {
      throw new Error('正在同步、检查或评测，请稍后再移除');
    }
    const key = String(id || '').trim();
    const sub = readSubscription();
    const spec = (sub.customRepos || []).find((item) => item.id === key);
    if (!spec) throw new Error('自定义仓库不存在');
    sub.customRepos = (sub.customRepos || []).filter((item) => item.id !== key);
    sub.repos = (sub.repos || []).filter((item) => item.id !== key);
    if (sub.lastResult && Array.isArray(sub.lastResult.repos)) {
      sub.lastResult.repos = sub.lastResult.repos.filter((item) => item.id !== key);
    }
    writeSubscription(sub);
    let removed = [];
    try {
      const api = await getApi();
      const scripts = typeof api.listSources === 'function' ? api.listSources() : [];
      for (const script of scripts) {
        if (script.subscription !== key) continue;
        try { api.removeSource({ name: script.name }); } catch (_) { /* 继续清理其他项 */ }
        clearHealthFor(script.name);
        removed.push(script.name);
      }
    } catch (e) {
      logf('[sources] 移除自定义仓库音源时出错：' + sanitizeMessage(e));
    }
    logf('[sources] 已移除自定义订阅仓库「' + (spec.label || spec.id) + '」' +
      (removed.length ? '，并移除音源：' + removed.join('、') : ''));
    return { ok: true, repo: spec, removed };
  }

  async function getState() {
    const api = await getApi();
    let scripts = [];
    try { scripts = typeof api.listSources === 'function' ? api.listSources() : []; } catch (_) { scripts = []; }
    const health = readHealth();
    const sub = readSubscription();
    const settings = typeof getSettings === 'function' ? getSettings() : {};
    const targetQuality = qualityBand(settings);
    const routeTable = buildRouteTable(health.sources, scripts);
    const merged = scripts.map((script) => {
      const raw = health.sources[script.name] || null;
      const fresh = Boolean(raw) && (!raw.hash || raw.hash === script.hash);
      const blockedBy = Array.isArray(script.blockedBy) ? script.blockedBy : [];
      const managedChildren = Array.isArray(script.managedChildren) ? script.managedChildren : [];
      const disabledChildren = Array.isArray(script.disabledChildren) ? script.disabledChildren : [];
      const activeChildren = Array.isArray(script.activeChildren) ? script.activeChildren : [];
      const mergedManaged = Boolean(script.managed || script.fullyManaged);
      let reason = '';
      if (mergedManaged) {
        const parts = [];
        if (managedChildren.length) parts.push('已由独立音源托管：' + managedChildren.map((child) => child.name).join('、'));
        if (disabledChildren.length) parts.push('已禁用：' + disabledChildren.map((child) => child.name).join('、'));
        reason = '内嵌子源已合并管理' + (parts.length ? '（' + parts.join('；') + '）' : '') + '，不会重复调用';
      } else if (blockedBy.length) {
        reason = '内嵌子源「' + blockedBy.join('、') + '」已禁用，已自动跳过';
      }
      const managedNote = !mergedManaged && (managedChildren.length || disabledChildren.length)
        ? [
            managedChildren.length ? '已裁剪重复子源：' + managedChildren.map((child) => child.name).join('、') + '（由独立音源托管）' : '',
            disabledChildren.length ? '已裁剪禁用子源：' + disabledChildren.map((child) => child.name).join('、') : '',
            activeChildren.length ? '当前保留独有子源：' + activeChildren.join('、') : '',
          ].filter(Boolean).join('；')
        : '';
      return {
        ...script,
        health: fresh ? raw : null,
        healthStale: Boolean(raw) && !fresh,
        merged: mergedManaged,
        autoSkipped: blockedBy.length > 0,
        autoSkipReason: reason,
        managedNote,
      };
    });
    const summary = { total: merged.length, healthy: 0, degraded: 0, cooldown: 0, disabled: 0, merged: 0, unchecked: 0, removed: 0 };
    for (const script of merged) {
      const h = script.health;
      if (h && h.status === 'removed') summary.removed++;
      else if (script.merged) summary.merged++;
      else if (script.autoSkipped) summary.disabled++;
      else if (!h || h.status === 'untested') summary.unchecked++;
      else if (h.enabled === false) summary.disabled++;
      else if ((Number(h.cooldownCount) || 0) > 0 || h.status === 'cooldown') summary.cooldown++;
      else if (h.status === 'degraded') summary.degraded++;
      else if (h.status === 'healthy') summary.healthy++;
      else summary.unchecked++;
    }
    const configuredCustom = normalizeCustomRepoList(sub.customRepos);
    const rawRepoStates = Array.isArray(sub.repos) && sub.repos.length
      ? sub.repos
      : (sub.lastResult && Array.isArray(sub.lastResult.repos) ? sub.lastResult.repos : []);
    const validRepoIds = new Set(allSubscriptionSpecs(sub).map((item) => item.id));
    const knownRepoStates = rawRepoStates.filter((item) => item && validRepoIds.has(item.id));
    const knownRepoIds = new Set(knownRepoStates.map((item) => item.id));
    const repoStates = [
      ...knownRepoStates,
      ...configuredCustom.filter((spec) => !knownRepoIds.has(spec.id)).map((spec) => ({
        id: spec.id,
        name: spec.label,
        repo: spec.repo,
        branch: spec.branch,
        detection: spec.detection,
        custom: true,
        ok: null,
        candidates: 0,
        available: 0,
        unavailable: 0,
        imported: 0,
        updated: 0,
        skipped: 0,
        error: '',
      })),
    ];
    return {
      scripts: merged,
      subscription: {
        repo: repoStates.length ? repoStates.map((item) => item.id || item.repo).join(' + ') : sub.repo,
        branch: sub.branch || SUBSCRIPTION_REPOS[0].branch,
        repos: repoStates,
        customRepos: configuredCustom,
        enabled: sub.enabled !== false,
        lastSyncAt: sub.lastSyncAt || 0,
        lastHealthCheckAt: sub.lastHealthCheckAt || health.updatedAt || 0,
        lastError: sub.lastError || '',
        lastResult: sub.lastResult || null,
        suppressed: sub.suppressed,
        candidateCount: sub.candidates.length,
        qualityMode: qualityModeOf(settings),
        targetQuality,
        syncing,
        checking,
        progress: { ...progress },
      },
      health: {
        version: health.version || 1,
        updatedAt: health.updatedAt || 0,
        checking,
        sources: health.sources,
        routeTable,
      },
      summary,
    };
  }

  async function tick(reason) {
    if (syncing || checking || (activeEvaluation && activeEvaluation.status === 'running')) return;
    await ensureRouteTable();
    if (syncing || checking || (activeEvaluation && activeEvaluation.status === 'running')) return;
    const sub = readSubscription();
    if (sub.enabled === false) return;
    const time = now();
    if (!sub.lastSyncAt || time - sub.lastSyncAt > SYNC_INTERVAL) {
      if (sub.lastAttemptAt && time - sub.lastAttemptAt < RETRY_GUARD) return;
      logf('[sources] 开始自动同步订阅音源（' + reason + '，不自动巡检）');
      startSync('auto', { autoCheck: false });
    }
  }

  function startScheduler() {
    autoStart = setTimeout(() => { tick('startup').catch(() => {}); }, 1200);
    if (autoStart.unref) autoStart.unref();
    autoTimer = setInterval(() => { tick('interval').catch(() => {}); }, 10 * 60 * 1000);
    if (autoTimer.unref) autoTimer.unref();
  }

  function stopScheduler() {
    if (autoStart) clearTimeout(autoStart);
    if (autoTimer) clearInterval(autoTimer);
    autoStart = null;
    autoTimer = null;
  }

  return {
    getState,
    startSync,
    startCheck,
    enableSource,
    onManualImport,
    onSourceRemoved,
    restoreSuppressed,
    addCustomRepo,
    removeCustomRepo,
    readHealth,
    readSubscription,
    startScheduler,
    stopScheduler,
    getSampleTracks,
    startEvaluation,
    getEvaluation,
    getLastEvaluation,
    cancelEvaluation,
    rebuildRoutes,
    testSource: (entry, quality) => testSource(entry, quality, null),
    probeAudioUrl,
  };
}
