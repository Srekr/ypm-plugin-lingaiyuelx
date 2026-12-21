#!/usr/bin/env node
// 多音源播放器 · 本地管理控制台
//
// 为什么需要它：YesPlayMusic 宿主只有一个账号槽位，两个音源的登录无法在应用内切换。
// 插件能访问 127.0.0.1（已实测），所以把账号管理搬到本地网页，直接读写插件的 storage.json。
import http from 'node:http';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { installHost } from './host-shim.mjs';
import { manualCommand, planTerminalWindow } from './logcmd.mjs';
import { createSourceManager } from './sources.mjs';
import { withRemoved } from '../shared/accounts.js';
import { normalizeQualityMode } from '../shared/audio-probe.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 47801);

function argValue(flag) {
  const at = process.argv.indexOf(flag);
  return at > 0 && process.argv[at + 1] ? process.argv[at + 1] : '';
}

function cleanDir(value) {
  return value ? path.resolve(String(value)) : '';
}

function parentRoot(dir, folder) {
  if (!dir) return '';
  const parent = path.dirname(dir);
  return path.basename(parent).toLowerCase() === folder.toLowerCase() ? path.dirname(parent) : '';
}

// 3.2 的 Go 版使用 YesPlayMusic-go；3.0 / 3.1 的 Flutter 版使用 YesPlayMusic。
// 正常由宿主拉起时，优先使用 host.dir / host.dataDir，不再靠目录名猜。
function appRootCandidates() {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  switch (process.platform) {
    case 'win32': {
      const base = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
      return ['YesPlayMusic-go', 'YesPlayMusic-go-dev', 'YesPlayMusic'].map((name) => path.join(base, name));
    }
    case 'darwin': {
      const base = path.join(home, 'Library', 'Application Support');
      return ['YesPlayMusic-go', 'YesPlayMusic-go-dev', 'YesPlayMusic'].map((name) => path.join(base, name));
    }
    default: {
      const config = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
      const data = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
      return [
        path.join(config, 'YesPlayMusic-go'),
        path.join(config, 'YesPlayMusic-go-dev'),
        path.join(data, 'YesPlayMusic'),
      ];
    }
  }
}

// 由插件 spawn 时 HERE 就是插件目录里的 console/，上一级永远是正确的插件根。
const PLUGIN_DIR = cleanDir(argValue('--plugin-dir') || process.env.PLUGIN_DIR) || path.resolve(HERE, '..');
const PLUGIN_ID = (() => {
  try {
    return JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8')).id || 'multisource';
  } catch {
    return 'multisource';
  }
})();

function findInstalledRoot(id) {
  const roots = appRootCandidates();
  for (const root of roots) {
    if (existsSync(path.join(root, 'plugins', id, 'plugin.json'))) return root;
  }
  for (const root of roots) {
    if (existsSync(path.join(root, 'plugin-data', id))) return root;
  }
  return roots[0];
}

const explicitDataDir = cleanDir(argValue('--data-dir') || process.env.DATA_DIR);
const rootFromPlugin = parentRoot(PLUGIN_DIR, 'plugins');
const rootFromData = parentRoot(explicitDataDir, 'plugin-data');
const ROOT = cleanDir(process.env.YPM_APP_ROOT) || rootFromPlugin || rootFromData || findInstalledRoot(PLUGIN_ID);
const DATA_DIR = explicitDataDir || path.join(ROOT, 'plugin-data', PLUGIN_ID);
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const DIAG_LOG_FILE = path.join(DATA_DIR, 'files', 'logs', 'diagnostics.log');
const HOST_LOG_FILE = path.join(ROOT, 'logs', 'app.log');
const LOGTAIL_SCRIPT = path.join(HERE, 'logtail.mjs');

// 由插件启动时传入 --parent <pid>：父进程没了就自己退出，
// 避免宿主异常结束留下孤儿进程占着端口。
// 默认看护父进程：宿主 spawn 出来的子进程，ppid 就是宿主进程。
// 宿主被强杀时不会替我们收进程，所以自己盯着。
const PARENT_PID = (() => {
  const arg = Number(argValue('--parent'));
  if (arg > 0) return arg;
  // 手动从 bat 启动时 ppid 是 cmd，父进程一关也该退出，行为一致
  return process.ppid || 0;
})();
if (PARENT_PID && PARENT_PID > 0) {
  setInterval(() => {
    try {
      process.kill(PARENT_PID, 0);
    } catch (_) {
      log('父进程已退出（pid ' + PARENT_PID + '），控制台自动关闭');
      process.exit(0);
    }
  }, 2000).unref();
}

const PROVIDERS = ['netease', 'qq'];
const LABEL = { netease: '网易云音乐', qq: 'QQ 音乐' };
const EVALUATION_TRACK_LIMIT = 600;
const evaluationTracks = new Map();

const PROBE_FILE = path.join(process.env.TEMP || '/tmp', 'ypm-probe.log');
const log = (msg) => {
  const line = new Date().toISOString().slice(11, 19) + ' ' + msg;
  console.log(line);
  try { appendFileSync(PROBE_FILE, line + '\n', 'utf8'); } catch { /* 落盘失败不影响主流程 */ }
};
// 第三方洛雪脚本偶尔会抛出没人接管的异步拒绝；控制台不能因此退出
process.on('unhandledRejection', (reason) => {
  log('捕获未处理的异步错误（已忽略）: ' + (reason && reason.message ? reason.message : String(reason)));
});
// 插件里的 console.log 走的是本进程 stdout，重定向到文件时可能被缓冲；
// 这里同步镜像一份到独立文件，扫码探针才不会丢。
for (const level of ['log', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    original(...args);
    try {
      appendFileSync(PROBE_FILE, new Date().toISOString().slice(11, 19) + ' [' + level + '] ' + args.map(String).join(' ') + '\n', 'utf8');
    } catch { /* 忽略 */ }
  };
}

function readSettings() {
  if (!existsSync(SETTINGS_FILE)) return {};
  try { return JSON.parse(readFileSync(SETTINGS_FILE, 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; }
}
function writeSettings(next) {
  // 数据目录可能还不存在（首次运行、或用户指了一个新路径），先建再写
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2), 'utf8');
}
function migrateLegacySettings() {
  const current = readSettings();
  const next = { ...current };
  let changed = false;
  for (const key of ['quality', 'qq:quality', 'netease:quality']) {
    if (!Object.prototype.hasOwnProperty.call(next, key)) continue;
    const normalized = normalizeQualityMode(next[key]);
    if (normalized && normalized !== next[key]) {
      next[key] = normalized;
      changed = true;
    }
  }
  if (changed) writeSettings(next);
}
migrateLegacySettings();

/* ---------------- 下载引擎 ---------------- */

// 下载时临时把音质提到最高可用档：provider 从 settings 读质量模式，
// 用计数器而非布尔值，避免多个下载并发时互相把标记关掉。
let qualityBoostCount = 0;
function effectiveSettings() {
  const s = readSettings();
  if (qualityBoostCount <= 0) return s;
  return { ...s, quality: 'auto_best', 'netease:quality': 'auto_best', 'qq:quality': 'auto_best' };
}

// 下载落盘目录：用户设置（settings.downloadDir）优先，其次环境变量 YPM_DOWNLOAD_DIR，最后默认 D:\music。
const DEFAULT_DOWNLOAD_DIR = (() => {
  const custom = process.env.YPM_DOWNLOAD_DIR;
  if (custom) return path.resolve(custom);
  return path.resolve('D:/music');
})();
function getDownloadDir() {
  const saved = readSettings().downloadDir;
  if (typeof saved === 'string' && saved.trim()) return path.resolve(saved.trim());
  return DEFAULT_DOWNLOAD_DIR;
}

// 非法文件名字符 -> 下划线，限制长度，去掉首尾空格和点（Windows 规则）
function safeFileName(name) {
  return String(name || '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 120) || '未命名';
}

const EXT_BY_TYPE = {
  flac: 'flac', m4a: 'm4a', mp3: 'mp3', ogg: 'ogg', aac: 'aac', wav: 'wav', wma: 'wma',
};
function fileExtension(type, url) {
  const byType = EXT_BY_TYPE[String(type || '').toLowerCase()];
  if (byType) return byType;
  const m = String(url || '').split('?')[0].match(/\.(flac|m4a|mp3|ogg|aac|wav|wma)$/i);
  return m ? m[1].toLowerCase() : 'mp3';
}

// 下载任务表：右键菜单触发后前端可轮询进度
const downloads = [];
let downloadSeq = 0;

function findDownload(id) {
  return downloads.find((d) => d.id === id) || null;
}

/** 以最高可用音质取直链（临时提升音质后恢复） */
async function resolveBestUrl(trackId) {
  qualityBoostCount++;
  try {
    const mod = await pluginApi();
    if (typeof mod.stream !== 'function') throw new Error('插件没有 stream 接口');
    const info = await mod.stream({ id: trackId, quality: 'auto_best' });
    if (!info || !info.url) throw new Error('没有可用的音频直链');
    return info;
  } finally {
    qualityBoostCount--;
  }
}

/** 跟随重定向的流式下载，写入临时文件后再原子改名 */
function streamToFile(resourceUrl, dest, task, depth = 0) {
  return new Promise((resolve, reject) => {
    if (depth > 8) return reject(new Error('重定向过多'));
    let u;
    try { u = new URL(resourceUrl); } catch { return reject(new Error('直链地址无效')); }
    const client = u.protocol === 'https:' ? https : http;
    const req = client.get(resourceUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        return streamToFile(new URL(res.headers.location, resourceUrl).href, dest, task, depth + 1).then(resolve, reject);
      }
      if (code !== 200) {
        res.resume();
        return reject(new Error('音频服务返回 HTTP ' + code));
      }
      const total = Number(res.headers['content-length']) || 0;
      task.size = total;
      const tmp = dest + '.part';
      const file = createWriteStream(tmp);
      let received = 0;
      res.on('data', (chunk) => {
        received += chunk.length;
        task.received = received;
        if (total) task.progress = Math.min(99, Math.round((received / total) * 100));
      });
      res.on('error', (e) => { try { file.destroy(); unlinkSync(tmp); } catch { /* 忽略 */ } reject(e); });
      file.on('error', (e) => { try { res.destroy(); unlinkSync(tmp); } catch { /* 忽略 */ } reject(e); });
      file.on('finish', () => {
        try {
          renameSync(tmp, dest);
          task.progress = 100;
          resolve({ bytes: received, file: dest });
        } catch (e) {
          try { unlinkSync(tmp); } catch { /* 忽略 */ }
          reject(e);
        }
      });
      res.pipe(file);
    });
    req.setTimeout(60000, () => req.destroy(new Error('连接超时')));
    req.on('error', reject);
  });
}

/** 建立下载任务，异步执行 */
function startDownload({ trackId, title, artist, album }) {
  const id = 'dl' + (++downloadSeq);
  const task = {
    id,
    title: safeFileName(title || '未命名'),
    artist: safeFileName(artist || ''),
    status: 'running',
    progress: 0,
    size: 0,
    received: 0,
    file: '',
    error: '',
    createdAt: new Date().toISOString(),
  };
  downloads.unshift(task);
  if (downloads.length > 50) downloads.length = 50;

  (async () => {
    try {
      const downloadDir = getDownloadDir();
      mkdirSync(downloadDir, { recursive: true });
      const info = await resolveBestUrl(trackId);
      const ext = fileExtension(info.type, info.url);
      const base = task.artist ? `${task.artist} - ${task.title}` : task.title;
      let dest = path.join(downloadDir, `${base}.${ext}`);
      let n = 1;
      while (existsSync(dest)) dest = path.join(downloadDir, `${base} (${n++}).${ext}`);
      task.quality = info.quality || info.type || '';
      const result = await streamToFile(info.url, dest, task);
      task.file = result.file;
      task.status = 'done';
      log('下载完成: ' + path.basename(result.file) + ' (' + result.bytes + ' bytes)');
    } catch (e) {
      task.status = 'error';
      task.error = e && e.message ? e.message : String(e);
      log('下载失败 ' + task.title + ': ' + task.error);
    }
  })();

  return task;
}

// 登录二维码状态：宿主用 signInPrompt 推给 UI，这里转成轮询接口
const prompts = { netease: null, qq: null };
const loginState = {
  netease: { status: 'idle', message: '' },
  qq: { status: 'idle', message: '' },
};

const hostBridge = installHost({
  dataDir: DATA_DIR,
  pluginDir: PLUGIN_DIR,
  getSettings: effectiveSettings,
  onPrompt: (value) => {
    // 只有 pending 的登录才接受二维码；取消后插件后台还在推，
    // 不拦住的话刷新页面二维码会复活。
    const who = activeLogin;
    if (!who || !loginState[who] || loginState[who].status !== 'pending') return;
    if (value && value.qr) {
      const qr = String(value.qr);
      // 防止旧登录的 prompt 串到新登录的卡片上：
      // 网易云的码是 music.163.com 的 URL，QQ 的是 base64 图片。
      const neteaseQr = qr.includes('music.163.com') || qr.includes('codekey=');
      const qqQr = qr.startsWith('data:image');
      if (who === 'qq' && neteaseQr) return;
      if (who === 'netease' && qqQr) return;
      prompts[who] = { qr, text: value.text || '' };
    }
    if (value && value.text) {
      const msg = String(value.text);
      // 纯文字提示也要防串台：文案里的平台名能识别来源
      const neteaseMsg = msg.includes('网易云');
      const qqMsg = msg.includes('微信') || msg.includes('QQ 登录') || msg.includes('手机 QQ');
      if (who === 'qq' && neteaseMsg) return;
      if (who === 'netease' && qqMsg) return;
      loginState[who].message = msg;
    }
  },
  onLog: (m) => log('[host] ' + m),
});

let activeLogin = null;

const pluginApi = () => import(pathToFileURL(path.join(PLUGIN_DIR, 'index.js')).href);
const sourceManager = createSourceManager({
  getApi: pluginApi,
  files: hostBridge.files,
  log,
  getSettings: effectiveSettings,
});

function bumpLoginEpoch(name) {
  const key = 'p:' + name + ':sessionEpoch';
  const current = Number(hostBridge.storage.get(key)) || 0;
  hostBridge.storage.set(key, current + 1);
}

function markSignedIn(name) {
  const current = hostBridge.storage.get('p:core:hiddenProviders');
  const hidden = Array.isArray(current) ? current : [];
  hostBridge.storage.set('p:core:hiddenProviders', hidden.filter((item) => item !== name));
  hostBridge.storage.set('p:core:lastSignInProvider', name);
  hostBridge.storage.set('p:core:shownProvider', name);
}

const modules = new Map();
async function provider(name) {
  if (modules.has(name)) return modules.get(name);
  const file = path.join(PLUGIN_DIR, 'providers', name, 'api.js');
  if (!existsSync(file)) throw new Error('找不到 provider: ' + name);
  const mod = await import(pathToFileURL(file).href);
  modules.set(name, mod);
  return mod;
}

let qqModelPromise = null;
function loadQqModels() {
  if (!qqModelPromise) {
    qqModelPromise = import(pathToFileURL(path.join(PLUGIN_DIR, 'providers', 'qq', 'models.js')).href)
      .catch(() => null);
  }
  return qqModelPromise;
}

function projectEvaluationTrack(track) {
  return {
    key: track.key,
    provider: track.provider || '',
    id: track.id || '',
    platform: track.platform || '',
    title: track.title || '',
    artist: track.artist || '',
    album: track.album || '',
    durationSec: Number(track.durationSec) || 0,
    sample: Boolean(track.sample),
  };
}

function rememberEvaluationTrack(track) {
  if (!track || !track.key) return;
  evaluationTracks.delete(track.key);
  evaluationTracks.set(track.key, track);
  while (evaluationTracks.size > EVALUATION_TRACK_LIMIT) {
    evaluationTracks.delete(evaluationTracks.keys().next().value);
  }
}

function buildEvaluationMusicInfo(track, platform) {
  const rawId = String(track.id || '');
  const duration = Math.max(0, Number(track.durationSec) || 0);
  const mediaMid = platform === 'tx' ? String(track.mediaMid || rawId) : rawId;
  const info = {
    id: rawId, musicId: rawId, songmid: rawId, rid: rawId,
    songId: rawId, songMid: rawId, mid: rawId,
    name: track.title || '', title: track.title || '',
    artist: track.artist || '', singer: track.artist || '',
    album: track.album || '', albumName: track.album || '',
    duration, interval: duration, source: platform,
    hash: rawId, FileHash: rawId, HQFileHash: '', SQFileHash: '',
  };
  if (platform === 'tx') {
    info.strMediaMid = mediaMid;
    info.mediaMid = mediaMid;
  }
  return info;
}

function initSampleTracks() {
  for (const sample of sourceManager.getSampleTracks()) {
    rememberEvaluationTrack({ ...sample, musicInfo: sample.musicInfo });
  }
}

async function searchEvaluationTracks(providerName, rawQuery) {
  const query = String(rawQuery || '').trim();
  if (!['qq', 'netease'].includes(providerName)) throw new Error('不支持的搜索平台');
  if (!query) return [];
  const mod = await provider(providerName);
  const result = await mod.search({ query, kind: 'tracks', offset: 0 });
  const items = Array.isArray(result && result.tracks) ? result.tracks : [];
  const platform = providerName === 'qq' ? 'tx' : 'wy';
  const models = providerName === 'qq' ? await loadQqModels() : null;
  const tracks = [];
  for (const item of items.slice(0, 30)) {
    const id = String(item && item.id || '').trim();
    if (!id) continue;
    const artist = Array.isArray(item.artists)
      ? item.artists.map((entry) => entry && entry.name).filter(Boolean).join(' / ')
      : '';
    let mediaMid = '';
    if (models && models.songCache) {
      const raw = models.songCache.get(id);
      mediaMid = String(raw && raw.file && raw.file.media_mid || raw && raw.strMediaMid || '').trim();
    }
    const track = {
      key: providerName + ':' + id,
      provider: providerName,
      id,
      platform,
      title: String(item.name || '未知歌曲').trim(),
      artist: artist || '未知歌手',
      album: String(item.album && item.album.name || ''),
      durationSec: Math.round((Number(item.duration) || 0) / 1000),
      mediaMid,
      sample: false,
    };
    track.musicInfo = buildEvaluationMusicInfo(track, platform);
    rememberEvaluationTrack(track);
    tracks.push(projectEvaluationTrack(track));
  }
  return tracks;
}

const mask = (v) => {
  const s = String(v ?? '');
  if (s.length <= 12) return s ? '***' : '';
  return s.slice(0, 6) + '…' + s.slice(-4);
};

async function status() {
  const out = [];
  for (const name of PROVIDERS) {
    const mod = await provider(name).catch(() => null);
    let account = null, error = '';
    if (mod) {
      try { account = await mod.account(); }
      catch (e) { error = e && e.message ? e.message : String(e); }
    }
    let accountList = [];
    if (name === 'qq' && typeof mod?.accounts_ === 'function') {
      try { accountList = mod.accounts_(); } catch { /* 账号表损坏时忽略 */ }
    }
    out.push({
      name,
      label: LABEL[name],
      loggedIn: Boolean(account),
      account: account ? { id: account.id, name: account.name, imageUrl: account.imageUrl || '' } : null,
      accounts: accountList,
      error,
      login: loginState[name],
      prompt: prompts[name],
    });
  }
  const settings = readSettings();
  // 标出当前使用中的音源，UI 用它高亮
  const saved = String(settings.activeProvider || '').trim();
  const recent = hostBridge.storage.get('p:core:lastSignInProvider');
  const active = PROVIDERS.includes(saved) ? saved : (PROVIDERS.includes(recent) ? recent : 'netease');
  for (const p of out) p.active = p.name === active;
  // 插件版本：直接读 plugin.json，页脚显示用
  let version = '';
  try {
    version = JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8')).version || '';
  } catch { /* 读不到就不显示 */ }
  return {
    providers: out,
    settings,
    activeProvider: active,
    version,
    pluginDir: PLUGIN_DIR,
    dataDir: DATA_DIR,
  };
}

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return {}; }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = readFileSync(path.join(HERE, 'index.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    if (url.pathname === '/api/status') return json(res, 200, await status());

    // 下载目录：读取当前值 / 校验并保存新值（空值恢复默认）
    if (url.pathname === '/api/download-dir') {
      if (req.method === 'GET') return json(res, 200, { downloadDir: getDownloadDir() });
      if (req.method === 'POST') {
        const body = await readBody(req);
        const raw = typeof body?.path === 'string' ? body.path.trim() : '';
        if (!raw) {
          const s = readSettings();
          delete s.downloadDir;
          writeSettings(s);
          return json(res, 200, { ok: true, downloadDir: getDownloadDir() });
        }
        let dir;
        try {
          dir = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve('C:/', raw);
          mkdirSync(dir, { recursive: true });
          const probe = path.join(dir, '.ypm-write-probe-' + process.pid);
          writeFileSync(probe, '');
          unlinkSync(probe);
        } catch (e) {
          return json(res, 400, { error: '目录不可写：' + (e && e.message ? e.message : String(e)) });
        }
        writeSettings({ ...readSettings(), downloadDir: dir });
        return json(res, 200, { ok: true, downloadDir: getDownloadDir() });
      }
    }

    if (url.pathname === '/api/settings' && req.method === 'POST') {
      const patch = await readBody(req);
      writeSettings({ ...readSettings(), ...patch });
      return json(res, 200, { ok: true, settings: readSettings() });
    }

    if (url.pathname === '/api/login' && req.method === 'POST') {
      const { provider: name } = await readBody(req);
      if (!PROVIDERS.includes(name)) return json(res, 400, { error: '未知音源' });
      const mod = await provider(name);

      // 同一时间只允许一个音源在登录。
      // 否则旧登录的 signInPrompt 会把提示写到新登录的卡片上
      // （host.signInPrompt 不带 provider，只能靠 activeLogin 归属）。
      for (const other of PROVIDERS) {
        if (other === name) continue;
        if (loginState[other] && loginState[other].status === 'pending') {
          try {
            bumpLoginEpoch(other);
          } catch (e) { /* 忽略 */ }
          loginState[other] = { status: 'idle', message: '已取消' };
          prompts[other] = null;
        }
      }

      activeLogin = name;
      prompts[name] = null;
      loginState[name] = { status: 'pending', message: '正在获取二维码…' };
      // 登录是长任务（扫码最长 10 分钟），不阻塞 HTTP 响应
      mod.signIn().then((account) => {
        if (account) markSignedIn(name);
        loginState[name] = { status: account ? 'done' : 'idle', message: account ? '登录成功' : '已取消' };
        prompts[name] = null;
        log(name + ' 登录成功: ' + (account ? account.name : '(取消)'));
      }).catch((e) => {
        loginState[name] = { status: 'error', message: e && e.message ? e.message : String(e) };
        log(name + ' 登录失败: ' + loginState[name].message);
      }).finally(() => { if (activeLogin === name) activeLogin = null; });
      return json(res, 200, { ok: true, started: true });
    }

    if (url.pathname === '/api/logout' && req.method === 'POST') {
      const { provider: name } = await readBody(req);
      if (!PROVIDERS.includes(name)) return json(res, 400, { error: '未知音源' });
      const mod = await provider(name);
      mod.signOut();
      loginState[name] = { status: 'idle', message: '已退出' };
      prompts[name] = null;
      return json(res, 200, { ok: true });
    }

    if (url.pathname === '/api/loginCookie' && req.method === 'POST') {
      const body = await readBody(req);
      const mod = await provider('qq');
      if (typeof mod.signInByCookie !== 'function') return json(res, 400, { error: '当前插件版本不支持手动填 cookie' });
      try {
        const account = await mod.signInByCookie({
          uin: body.uin,
          musickey: body.musickey,
          loginType: body.loginType,
        });
        markSignedIn('qq');
        log('qq 手动 cookie 登录成功: ' + (account && account.name ? account.name : '(未知)'));
        return json(res, 200, { ok: true, account });
      } catch (e) {
        const message = e && e.message ? e.message : String(e);
        log('qq 手动 cookie 登录失败: ' + message);
        return json(res, 400, { error: message });
      }
    }

    if (url.pathname === '/api/debug/diagnostics' && req.method === 'GET') {
      let text = '';
      let readError = '';
      try {
        text = readFileSync(DIAG_LOG_FILE, 'utf8');
      } catch (e) {
        if (!e || e.code !== 'ENOENT') readError = e && e.message ? e.message : String(e);
      }
      if (text.length > 300000) text = text.slice(-300000);
      return json(res, 200, {
        ok: true,
        exists: existsSync(DIAG_LOG_FILE),
        text,
        bytes: Buffer.byteLength(text, 'utf8'),
        lines: text ? text.split(/\r?\n/).length : 0,
        error: readError,
      });
    }

    if (url.pathname === '/api/debug/diagnostics/clear' && req.method === 'POST') {
      try {
        mkdirSync(path.dirname(DIAG_LOG_FILE), { recursive: true });
        writeFileSync(DIAG_LOG_FILE, '', 'utf8');
        return json(res, 200, { ok: true });
      } catch (e) {
        return json(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
    }

    if ((url.pathname === '/api/debug/logs' || url.pathname === '/api/debug/terminal') && req.method === 'POST') {
      // 在三平台原生终端里运行 logtail.mjs，同时跟踪插件诊断日志与过滤后的宿主 app.log。
      const argv = [process.execPath, LOGTAIL_SCRIPT, '--diag', DIAG_LOG_FILE, '--host', HOST_LOG_FILE];
      const plan = planTerminalWindow(process.platform, {
        argv,
        title: '小林音源增强版（含下载） · 终端日志',
        cwd: HERE,
      });
      const attempts = [plan, ...(plan.fallbacks || [])];
      const failures = [];

      for (const attempt of attempts) {
        const started = await new Promise((resolve) => {
          let settled = false;
          let child;
          try {
            child = spawn(attempt.cmd, attempt.args, {
              detached: true,
              stdio: 'ignore',
              windowsHide: false,
              cwd: attempt.cwd || HERE,
            });
          } catch (e) {
            return resolve({ ok: false, error: e && e.message ? e.message : String(e) });
          }
          child.once('error', (e) => {
            if (settled) return;
            settled = true;
            resolve({ ok: false, error: e && e.message ? e.message : String(e) });
          });
          child.once('spawn', () => {
            if (settled) return;
            settled = true;
            child.unref();
            resolve({ ok: true });
          });
          // 兜底：个别平台不给 spawn 事件，等待 1 秒仍无报错就当已启动
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            child.unref();
            resolve({ ok: true });
          }, 1000);
          if (typeof timer.unref === 'function') timer.unref();
        });

        if (started.ok) {
          const files = [
            { label: '插件诊断', path: DIAG_LOG_FILE, exists: existsSync(DIAG_LOG_FILE) },
            { label: '宿主日志', path: HOST_LOG_FILE, exists: existsSync(HOST_LOG_FILE) },
          ];
          log('已在终端打开日志窗口（' + attempt.via + '）：插件诊断 + 宿主日志');
          return json(res, 200, { ok: true, via: attempt.via, files });
        }
        failures.push(attempt.via + ': ' + started.error);
      }

      const command = manualCommand(process.platform, { argv });
      return json(res, 500, {
        error: '没有找到可用终端，可手动运行：' + command,
        command,
        tried: attempts.map((a) => a.via),
        failures,
      });
    }

    if (url.pathname === '/api/capabilities') {
      // 只对 qq provider 探一次：确认插件运行环境能不能执行导入的脚本
      const mod = await provider('qq');
      const api = await pluginApi();
      const probe = typeof api.probeCapabilities === 'function' ? api.probeCapabilities() : { error: '插件没有 probeCapabilities' };
      return json(res, 200, { probe, provider: Boolean(mod) });
    }

    if (url.pathname === '/api/sources/luoxue') {
      return json(res, 200, await sourceManager.getState());
    }

    if (url.pathname === '/api/sources/subscription') {
      return json(res, 200, await sourceManager.getState());
    }

    if (url.pathname === '/api/sources/subscription/sync' && req.method === 'POST') {
      const result = sourceManager.startSync('manual');
      if (result.started) log('开始手动同步订阅音源并检查可用性');
      return json(res, 200, { ok: true, ...result });
    }

    if (url.pathname === '/api/sources/subscription/restore' && req.method === 'POST') {
      const result = sourceManager.restoreSuppressed();
      if (result.started) log('已恢复被移除的订阅音源，开始重新同步');
      return json(res, 200, { ok: true, ...result });
    }

    if (url.pathname === '/api/sources/subscription/custom' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        if (body.action === 'remove') {
          const result = await sourceManager.removeCustomRepo(body.id);
          log('已移除自定义订阅仓库：' + (result.repo && (result.repo.label || result.repo.repo) || body.id));
          return json(res, 200, { ok: true, ...result });
        }
        const result = sourceManager.addCustomRepo({
          repo: body.repo,
          branch: body.branch,
          file: body.file,
          label: body.label,
        });
        log('已添加自定义订阅仓库：' + result.repo.repo);
        return json(res, 200, { ok: true, ...result });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/sources/check' && req.method === 'POST') {
      const body = await readBody(req);
      const names = Array.isArray(body.names) ? body.names.map(String).filter(Boolean) : null;
      const result = sourceManager.startCheck('manual', names && names.length ? names : null);
      if (result.started) log('开始手动检查音源可用性');
      return json(res, 200, { ok: true, ...result });
    }

    if (url.pathname === '/api/sources/enable' && req.method === 'POST') {
      const { name } = await readBody(req);
      try {
        sourceManager.enableSource(name);
        log('重新启用音源「' + String(name || '').trim() + '」，正在复检');
        return json(res, 200, { ok: true, state: await sourceManager.getState() });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/sources/import' && req.method === 'POST') {
      const { name, source } = await readBody(req);
      const api = await pluginApi();
      if (typeof api.importSource !== 'function') return json(res, 400, { error: '当前插件版本不支持导入音源' });
      try {
        // 异步初始化的脚本要等它 send(inited)，所以这里 await
        const info = await api.importSource({ name, source });
        sourceManager.onManualImport(info.name);
        log('导入洛雪音源「' + info.name + '」支持: ' + info.sources.join(','));
        return json(res, 200, { ok: true, info, scripts: api.listSources() });
      } catch (e) {
        const message = e && e.message ? e.message : String(e);
        log('导入洛雪音源失败: ' + message);
        return json(res, 400, { error: message });
      }
    }

    if (url.pathname === '/api/sources/importUrl' && req.method === 'POST') {
      const { name, url: sourceUrl } = await readBody(req);
      const api = await pluginApi();
      if (typeof api.importSourceFromUrl !== 'function') return json(res, 400, { error: '当前插件版本不支持网络导入' });
      try {
        const info = await api.importSourceFromUrl({ name, url: sourceUrl });
        sourceManager.onManualImport(info.name);
        log('从网络导入「' + info.name + '」: ' + (info.from || sourceUrl));
        return json(res, 200, { ok: true, info, scripts: api.listSources() });
      } catch (e) {
        const message = e && e.message ? e.message : String(e);
        log('网络导入失败: ' + message);
        return json(res, 400, { error: message });
      }
    }

    if (url.pathname === '/api/sources/reorder' && req.method === 'POST') {
      const { names } = await readBody(req);
      const api = await pluginApi();
      if (typeof api.reorderSources !== 'function') return json(res, 400, { error: '当前插件版本不支持排序' });
      try {
        const scripts = api.reorderSources({ names });
        await sourceManager.rebuildRoutes();
        log('音源顺序已更新: ' + (names || []).join(' > '));
        return json(res, 200, { ok: true, scripts });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/sources/remove' && req.method === 'POST') {
      const { name } = await readBody(req);
      const api = await pluginApi();
      try {
        const before = (typeof api.listSources === 'function' ? api.listSources() : [])
          .find((item) => item.name === name);
        api.removeSource({ name });
        sourceManager.onSourceRemoved(name, Boolean(before && before.subscription));
        return json(res, 200, { ok: true, scripts: api.listSources() });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/evaluate/samples' && req.method === 'GET') {
      const samples = sourceManager.getSampleTracks().map((sample) => projectEvaluationTrack(sample));
      return json(res, 200, { samples });
    }

    if (url.pathname === '/api/evaluate/search' && req.method === 'GET') {
      const providerName = url.searchParams.get('provider') || 'qq';
      const query = url.searchParams.get('q') || '';
      if (!['qq', 'netease'].includes(providerName)) {
        return json(res, 400, { error: '不支持的搜索平台' });
      }
      if (!query.trim()) return json(res, 200, { provider: providerName, tracks: [] });
      try {
        const tracks = await searchEvaluationTracks(providerName, query);
        return json(res, 200, { provider: providerName, tracks });
      } catch (e) {
        return json(res, 400, { error: '搜索失败：' + (e && e.message ? e.message : String(e)) });
      }
    }

    if (url.pathname === '/api/evaluate/start' && req.method === 'POST') {
      const body = await readBody(req);
      const trackKey = String(body.trackKey || '').trim();
      const track = evaluationTracks.get(trackKey);
      if (!track) return json(res, 404, { error: '歌曲信息已过期，请重新搜索并选择' });
      try {
        const result = await sourceManager.startEvaluation({
          track,
          platform: body.platform,
          qualities: body.qualities,
          sources: body.sources,
        });
        if (!result.started) {
          return json(res, 409, { error: '已有评测任务正在运行，请等待完成或先停止', ...result });
        }
        log('开始音源评测：' + track.title + ' · ' + String(body.platform || ''));
        return json(res, 200, { ok: true, ...result });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/evaluate/status' && req.method === 'GET') {
      const id = url.searchParams.get('id') || '';
      const job = sourceManager.getEvaluation(id);
      if (!job) return json(res, 404, { error: '评测任务不存在' });
      return json(res, 200, job);
    }

    if (url.pathname === '/api/evaluate/latest' && req.method === 'GET') {
      const job = sourceManager.getLastEvaluation();
      return json(res, 200, { job: job || null });
    }

    if (url.pathname === '/api/evaluate/cancel' && req.method === 'POST') {
      const body = await readBody(req);
      const result = sourceManager.cancelEvaluation(body.id);
      if (!result.ok) return json(res, 404, { error: result.error || '评测任务不存在' });
      if (result.stopping) log('已请求停止音源评测：' + String(body.id || ''));
      return json(res, 200, result);
    }

    if (url.pathname === '/api/accounts') {
      const mod = await provider('qq');
      const list = typeof mod.accounts_ === 'function' ? mod.accounts_() : [];
      return json(res, 200, { accounts: list, loginMode: readSettings()['qq:loginMode'] || 'wechat' });
    }

    if (url.pathname === '/api/accounts/switch' && req.method === 'POST') {
      const { id } = await readBody(req);
      const mod = await provider('qq');
      const accounts = mod.switchAccount(id);
      // 同时记下这个账号属于哪个音源，插件用它决定首页/账号显示
      writeSettings({ ...readSettings(), activeProvider: 'qq' });
      markSignedIn('qq');
      log('切换账号: ' + id + '（音源 qq）');
      return json(res, 200, { ok: true, accounts });
    }

    if (url.pathname === '/api/activeProvider' && req.method === 'POST') {
      const { provider: name } = await readBody(req);
      if (!['netease', 'qq'].includes(name)) return json(res, 400, { error: '未知音源' });
      writeSettings({ ...readSettings(), activeProvider: name });
      log('当前音源切换为: ' + name);
      return json(res, 200, { ok: true, provider: name });
    }

    if (url.pathname === '/api/accounts/remove' && req.method === 'POST') {
      const { id } = await readBody(req);
      const mod = await provider('qq');
      const accounts = mod.removeAccount(id);
      // 只写 storage 是不够的：宿主持有一份内存副本，几秒后就把整表写回磁盘，
      // 删掉的账号会复活。所以在 settings.json 里留一条墓碑（它只在插件加载时读一次），
      // 插件下次加载看到墓碑会把这些账号从自己的存储里清掉。
      const settings = readSettings();
      writeSettings({ ...settings, removedAccounts: withRemoved(settings.removedAccounts, 'qq', String(id)) });
      log('删除账号: ' + id);
      return json(res, 200, { ok: true, accounts });
    }

    if (url.pathname === '/api/accounts/verify' && req.method === 'POST') {
      const mod = await provider('qq');
      const accounts = typeof mod.verifyAccounts === 'function' ? await mod.verifyAccounts() : mod.accounts_();
      const dead = accounts.filter((a) => a.invalid).length;
      log('检查登录状态: ' + accounts.length + ' 个账号，' + dead + ' 个失效');
      return json(res, 200, { ok: true, accounts });
    }

    if (url.pathname === '/api/loginMode' && req.method === 'POST') {
      const { mode } = await readBody(req);
      if (!['wechat', 'qq', 'app'].includes(mode)) return json(res, 400, { error: '未知登录方式' });
      writeSettings({ ...readSettings(), 'qq:loginMode': mode });
      return json(res, 200, { ok: true, mode });
    }

    if (url.pathname === '/api/prompt') {
      const name = url.searchParams.get('provider') || 'netease';
      return json(res, 200, { prompt: prompts[name] || null, login: loginState[name] || null });
    }

    if (url.pathname === '/api/cancel' && req.method === 'POST') {
      const { provider: name } = await readBody(req);
      if (PROVIDERS.includes(name)) {
        // 真正取消：增加 sessionEpoch，插件的 signIn 循环靠它中断。
        // 只清 prompts 不够——插件后台还在推二维码，刷新后会复活。
        try {
          bumpLoginEpoch(name);
        } catch (e) {
          log('取消登录时更新 sessionEpoch 失败: ' + e.message);
        }
        loginState[name] = { status: 'idle', message: '已取消' };
        prompts[name] = null;
        activeLogin = null;
      }
      return json(res, 200, { ok: true });
    }

    // 下载：由插件右键菜单调用，立即返回任务 id，后台流式落盘
    if (url.pathname === '/api/download' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body?.trackId) return json(res, 400, { error: '缺少歌曲 id' });
      const task = startDownload({
        trackId: body.trackId,
        title: body.title,
        artist: body.artist,
        album: body.album,
      });
      return json(res, 200, { ok: true, task, downloadDir: getDownloadDir() });
    }

    if (url.pathname === '/api/downloads') {
      return json(res, 200, { items: downloads, downloadDir: getDownloadDir() });
    }

    if (url.pathname === '/api/download/clear' && req.method === 'POST') {
      downloads.length = 0;
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    log('请求失败 ' + url.pathname + ': ' + (e && e.stack ? e.stack.split('\n')[0] : e));
    return json(res, 500, { error: e && e.message ? e.message : String(e) });
  }
});

// 启动就把数据目录建好，避免第一次写设置时才报错
mkdirSync(DATA_DIR, { recursive: true });
initSampleTracks();

server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    log('端口 ' + PORT + ' 已被占用，视为控制台已在运行，本次退出');
    process.exit(0);
  }
  log('控制台启动失败: ' + (e && e.message ? e.message : e));
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  log('管理控制台已启动: http://127.0.0.1:' + PORT);
  log('插件目录: ' + PLUGIN_DIR);
  log('数据目录: ' + DATA_DIR);
  sourceManager.startScheduler();
});
