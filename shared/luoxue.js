// 洛雪音源（lx-music）运行时。
//
// 洛雪音源是一份依赖 globalThis.lx 的脚本：它注册 request 回调，收到
// { action: 'musicUrl', source, info } 时返回音频地址。QQ 音乐/网易云的
// 灰歌可以交给它去别的平台找。
//
// QuickJS 支持 eval / new Function / 异步函数（已实测），所以能在插件里跑。
// 但脚本是用户导入的，必须隔离：只暴露最小 lx 接口，不传 host。
import { fail } from '../providers/qq/client.js';
import { t } from '../shared/i18n.js';
import { scoped } from './storage.js';
import { findId } from './searchid.js';
import {
  detectTrialUrl, parseAudioDuration, evaluatePlaybackClip,
  evaluateAudioQuality, qualityRank, qualityLabel, QUALITY_ORDER,
  normalizeCoreQuality, normalizeQualityMode,
} from './audio-probe.js';

/** 同时运行的音源上限，避免用户导入太多把内存吃满 */
const MAX_SCRIPTS = 50;
/** 单次取址超时（毫秒）；超时立即换下一个音源，不再久等慢源 */
const TIMEOUT = 5000;
/** 等脚本异步上报 inited 的上限（毫秒）。同步上报的脚本不受影响 */
const INITED_WAIT = 2000;
/** 播放前对返回地址做 Range 试播校验的超时（毫秒） */
const PREFLIGHT_TIMEOUT = 2500;
/** 单次回落取址 + 试播的总预算（毫秒）；QQ 可用源较少，封顶 10 秒避免连续等待慢源 */
const RESOLVE_BUDGET = 10000;
const PROBE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36';
/** 宿主 toast 的文本上限 */
const NOTICE_LIMIT = 120;
/** 预取歌曲的命中提示最多暂存多久 */
const PENDING_HIT_TTL = 15 * 60 * 1000;
const PENDING_HIT_LIMIT = 32;
const PLATFORM_LABEL = {
  wy: '网易云音乐',
  tx: 'QQ音乐',
  kw: '酷我音乐',
  kg: '酷狗音乐',
  mg: '咪咕音乐',
  qs: '汽水音乐',
};

/** 已加载的音源：key 是用户起的名字。脚本原文存 host.files，跨进程每次按磁盘同步 */
const loaded = new Map();
const pendingHits = new Map();
const store = scoped('luoxue');
const STORE_FILE = 'luoxue/scripts.json';
const HEALTH_FILE = 'luoxue/health.json';
let currentOrder = [];
let lastStateText = null;
let lastDisabledSignature = '';
let disabledKeys = new Set();
let disabledInfoNames = new Set();
let savedHashes = new Map();
let preservedScripts = new Map();
let restoreTasks = [];

function filesApi() {
  return typeof host !== 'undefined' && host.files &&
    typeof host.files.readText === 'function' && typeof host.files.write === 'function'
    ? host.files : null;
}

function normalizeScriptName(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function isConsoleRuntime() {
  return typeof host !== 'undefined' && Boolean(host) && host.__console === true;
}

function cleanSourceMode(value) {
  const key = String(value ?? '').trim().toLowerCase();
  return key === 'auto' || key === '自动' ? 'auto' : 'manual';
}

/** 音源来源：manual（指定，默认）只加载控制台选中的音源；auto 加载全部并走可用音源排序。 */
function readSourceSelection() {
  let mode = '';
  let name = '';
  if (typeof host !== 'undefined' && host && typeof host.setting === 'function') {
    try { mode = host.setting('sourceMode'); } catch (_) { mode = ''; }
    try { name = String(host.setting('sourceName') || '').trim(); } catch (_) { name = ''; }
  }
  return { mode: cleanSourceMode(mode), name };
}

function scriptNameOf(item) {
  return String(item && item.name || '').trim();
}

function pickSelectedScript(saved, requestedName) {
  const list = Array.isArray(saved && saved.scripts)
    ? saved.scripts.filter((item) => item && scriptNameOf(item) && typeof item.source === 'string')
    : [];
  if (!list.length) return null;
  const wanted = String(requestedName || '').trim();
  if (wanted) {
    const exact = list.find((item) => scriptNameOf(item) === wanted);
    if (exact) return exact;
  }
  const order = Array.isArray(saved && saved.order) ? saved.order.map(String) : [];
  let best = list[0];
  let bestRank = Infinity;
  for (const item of list) {
    const name = scriptNameOf(item);
    const at = order.indexOf(name);
    const rank = at >= 0 ? at : order.length + (Number(item.importedAt) || 0);
    if (rank < bestRank) {
      bestRank = rank;
      best = item;
    }
  }
  return best;
}

function detectEmbeddedSourceNames(text) {
  const names = [];
  const re = /(?:^|\n)\s*\/\/\s*[=\-]{3,}\s*子源\s*[:：]\s*([^\r\n]+?)\s*\(/g;
  let match;
  while ((match = re.exec(String(text || '')))) {
    const name = match[1].trim();
    if (!name) continue;
    const normalized = normalizeScriptName(name);
    if (!names.some((item) => normalizeScriptName(item) === normalized)) names.push(name);
  }
  return names;
}

function splitWrapperSource(source) {
  const text = String(source || '');
  const markerRe = /(^|\n)([ \t]*\/\/[ \t]*[=\-]{3,}[ \t]*子源[ \t]*[:：][^\r\n]*)/g;
  const markers = [];
  let match;
  while ((match = markerRe.exec(text))) {
    markers.push({ lineStart: match.index + (match[1] ? match[1].length : 0), header: match[2] });
  }
  if (markers.length < 2) return null;
  const dispatchRe = /(^|\n)([ \t]*\/\/[ \t]*[=\-]{3,}[ \t]*(?:聚合调度|调度器|聚合调度器)[^\r\n]*)/;
  const lastStart = markers[markers.length - 1].lineStart;
  const dispatch = dispatchRe.exec(text.slice(lastStart));
  if (!dispatch) return null;
  const suffixAt = lastStart + dispatch.index + (dispatch[1] ? dispatch[1].length : 0);
  const prefix = text.slice(0, markers[0].lineStart);
  const suffix = text.slice(suffixAt);
  const blocks = markers.map((marker, index) => {
    const start = marker.lineStart;
    const end = index + 1 < markers.length ? markers[index + 1].lineStart : suffixAt;
    const nameMatch = /子源\s*[:：]\s*([^\r\n]+?)\s*\(/.exec(marker.header);
    return {
      name: nameMatch ? nameMatch[1].trim() : ('子源' + (index + 1)),
      start,
      end,
      body: text.slice(start, end),
    };
  });
  return { prefix, suffix, blocks };
}

function buildWrapperPlans(scripts, disabledKeys) {
  const entries = [];
  for (const item of scripts) {
    if (!item || !item.name || typeof item.source !== 'string') continue;
    const key = String(item.name);
    const text = item.source;
    const meta = parseScriptInfo(text, key);
    const wrapper = splitWrapperSource(text);
    entries.push({
      key,
      text,
      infoName: meta.name || key,
      normName: normalizeScriptName(meta.name || key),
      wrapper,
    });
  }
  const standalone = new Map();
  for (const entry of entries) {
    if (entry.wrapper) continue;
    if (!standalone.has(entry.normName)) standalone.set(entry.normName, []);
    standalone.get(entry.normName).push(entry);
  }
  const plans = new Map();
  const claimedBy = new Map();
  for (const entry of entries) {
    if (!entry.wrapper) continue;
    const wrapper = entry.wrapper;
    const activeChildren = [];
    const activeBlocks = [];
    const managedChildren = [];
    const disabledChildren = [];
    for (const block of wrapper.blocks) {
      const norm = normalizeScriptName(block.name);
      const twins = standalone.get(norm) || [];
      if (twins.length > 0) {
        const item = { name: block.name, by: twins.map((twin) => twin.key).join('、') };
        if (twins.some((twin) => disabledKeys.has(twin.key))) disabledChildren.push(item);
        else managedChildren.push(item);
        continue;
      }
      if (claimedBy.has(norm)) {
        managedChildren.push({ name: block.name, by: claimedBy.get(norm) });
        continue;
      }
      claimedBy.set(norm, entry.key);
      activeChildren.push(block.name);
      activeBlocks.push(block);
    }
    const fullyManaged = activeBlocks.length === 0;
    let executionSource = entry.text;
    if (!fullyManaged && activeBlocks.length < wrapper.blocks.length) {
      executionSource = wrapper.prefix + activeBlocks.map((block) => block.body).join('') + wrapper.suffix;
    }
    plans.set(entry.key, {
      kind: 'wrapper',
      allChildren: wrapper.blocks.map((block) => block.name),
      activeChildren,
      managedChildren,
      disabledChildren,
      fullyManaged,
      pruned: activeBlocks.length < wrapper.blocks.length,
      executionSource: fullyManaged ? '' : executionSource,
    });
  }
  return plans;
}

function createScriptConsole(muted, sink = null) {
  const base = typeof console !== 'undefined' && console ? console : {};
  const make = (kind) => (...args) => {
    if (sink) {
      try {
        const text = args.map((arg) => {
          if (typeof arg === 'string') return arg;
          if (arg && typeof arg === 'object' && 'message' in arg) return String(arg.message);
          try { return JSON.stringify(arg); } catch (_) { return String(arg); }
        }).join(' ');
        sink.push(String(text || '').slice(0, 600));
        if (sink.length > 200) sink.splice(0, sink.length - 200);
      } catch (_) { /* 日志捕获失败不影响脚本 */ }
    }
    if (muted) return;
    const fn = typeof base[kind] === 'function' ? base[kind] : (typeof base.log === 'function' ? base.log : null);
    if (!fn) return;
    try { fn.apply(base, args); } catch (_) { /* 忽略脚本日志异常 */ }
  };
  return {
    log: make('log'), info: make('info'), warn: make('warn'), error: make('error'), debug: make('debug'),
    trace: make('trace'), dir: make('dir'), table: make('table'), group: make('group'),
    groupCollapsed: make('groupCollapsed'), groupEnd: make('groupEnd'), time: make('time'),
    timeEnd: make('timeEnd'), assert: make('assert'), count: make('count'),
  };
}

function clearTimerRuntime(runtime) {
  if (!runtime) return;
  runtime.loading = false;
  for (const id of runtime.timers || []) {
    try { runtime.clearTimeout(id); } catch (_) { /* 已清除 */ }
  }
  if (runtime.timers) runtime.timers.clear();
}

function createScriptTimerRuntime(sandbox) {
  const nativeSetTimeout = typeof setTimeout === 'function' ? setTimeout : null;
  const nativeClearTimeout = typeof clearTimeout === 'function' ? clearTimeout : null;
  const runtime = {
    loading: true,
    activeRequests: 0,
    timers: new Set(),
    blocked: 0,
  };
  runtime.setTimeout = (fn, delay = 0, ...args) => {
    if (!nativeSetTimeout || typeof fn !== 'function') return 0;
    const ms = Math.max(0, Number(delay) || 0);
    const initPending = runtime.loading && !(sandbox && sandbox.inited);
    const allowed = runtime.activeRequests > 0 || (initPending && ms <= INITED_WAIT);
    if (!allowed) {
      runtime.blocked++;
      return 0;
    }
    const id = nativeSetTimeout(() => {
      runtime.timers.delete(id);
      try {
        const result = fn(...args);
        if (result && typeof result.catch === 'function') {
          result.catch((e) => console.warn('[luoxue] 音源定时回调异常: ' + (e && e.message ? e.message : e)));
        }
      } catch (e) {
        console.warn('[luoxue] 音源定时回调异常: ' + (e && e.message ? e.message : e));
      }
    }, ms);
    runtime.timers.add(id);
    return id;
  };
  runtime.setInterval = () => {
    runtime.blocked++;
    return 0;
  };
  runtime.clearTimeout = (id) => {
    runtime.timers.delete(id);
    if (!nativeClearTimeout) return;
    try { nativeClearTimeout(id); } catch (_) { /* 已清除 */ }
  };
  runtime.clearInterval = runtime.clearTimeout;
  return runtime;
}

function dropLoaded(key) {
  const entry = loaded.get(key);
  if (entry) clearTimerRuntime(entry.timerRuntime);
  return loaded.delete(key);
}

function parseSaved(text) {
  try {
    const value = JSON.parse(text);
    if (typeof value === 'string') {
      const doc = JSON.parse(value);
      return {
        scripts: Array.isArray(doc?.scripts) ? doc.scripts : [],
        order: Array.isArray(doc?.order) ? doc.order.map(String) : [],
      };
    }
    if (Array.isArray(value)) return { scripts: value, order: [] };
    return {
      scripts: Array.isArray(value?.scripts) ? value.scripts : [],
      order: Array.isArray(value?.order) ? value.order.map(String) : [],
    };
  } catch (e) {
    console.warn('[luoxue] scripts.json 解析失败: ' + (e && e.message ? e.message : e));
    return null;
  }
}

function readSavedState() {
  const files = filesApi();
  let text = '';
  let raw = null;
  if (files) {
    try { raw = files.readText(STORE_FILE); }
    catch (e) { console.warn('[luoxue] 读取 scripts.json 失败: ' + (e && e.message ? e.message : e)); }
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = parseSaved(raw);
      if (parsed) return { text: raw, ...parsed };
    }
  }

  // 兼容 0.3.9 及更早版本：旧脚本曾存在 storage 的 p:luoxue:scripts。
  const legacy = store.get('scripts');
  const legacyOrder = store.get('order');
  const scripts = Array.isArray(legacy) ? legacy.filter((x) => x && x.name && typeof x.source === 'string') : [];
  const order = Array.isArray(legacyOrder) ? legacyOrder.map(String) : [];
  if (scripts.length && files) {
    text = JSON.stringify({ version: 1, scripts, order });
    try {
      files.write(STORE_FILE, text);
      console.warn('[luoxue] 已将旧存储中的 ' + scripts.length + ' 个音源迁移到 host.files');
    } catch (e) {
      console.warn('[luoxue] 迁移旧音源失败: ' + (e && e.message ? e.message : e));
    }
  }
  return { text, scripts, order };
}

/** 把磁盘版本与当前内存对齐；返回异步初始化音源的 Promise 列表 */
function syncFromDisk(force = false) {
  const saved = readSavedState();
  if (saved.text !== lastStateText) {
    savedHashes = new Map();
    for (const item of saved.scripts) {
      if (item && item.name && typeof item.source === 'string') {
        savedHashes.set(String(item.name), fingerprint(item.source));
      }
    }
  }
  const health = readHealth();
  const nextDisabledKeys = new Set();
  const nextDisabledInfo = new Set();
  const signatureParts = [];
  for (const item of saved.scripts) {
    if (!item || !item.name || typeof item.source !== 'string') continue;
    const key = String(item.name);
    const record = health?.sources?.[key];
    const hash = savedHashes.get(key) || fingerprint(item.source);
    if (record && record.enabled === false && (!record.hash || record.hash === hash)) {
      nextDisabledKeys.add(key);
      signatureParts.push(key + '@' + hash);
      const infoName = parseScriptInfo(item.source, key).name || key;
      nextDisabledInfo.add(normalizeScriptName(infoName));
    }
  }
  const disabledSignature = signatureParts.sort().join('\u0001');
  const consoleMode = isConsoleRuntime();
  const selection = readSourceSelection();
  const manualRuntime = !consoleMode && selection.mode === 'manual';
  const sourceSignature = manualRuntime ? ('m:' + selection.name) : 'a';
  const runtimeSignature = (consoleMode ? 'c' : 'p') + '|' + disabledSignature + '|' + sourceSignature;
  if (!force && saved.text === lastStateText && runtimeSignature === lastDisabledSignature) return restoreTasks;
  lastStateText = saved.text;
  lastDisabledSignature = runtimeSignature;
  disabledKeys = nextDisabledKeys;
  disabledInfoNames = nextDisabledInfo;
  currentOrder = saved.order.slice();
  const validScripts = saved.scripts.filter((item) => item && scriptNameOf(item) && typeof item.source === 'string');
  const selectedItem = manualRuntime ? pickSelectedScript(saved, selection.name) : null;
  const scriptItems = manualRuntime ? (selectedItem ? [selectedItem] : []) : validScripts;
  if (manualRuntime && !selectedItem && validScripts.length) {
    console.warn('[luoxue] 接入方式「指定」没有可加载的音源');
  }
  const activeKeys = new Set(scriptItems.map(scriptNameOf));
  for (const key of [...loaded.keys()]) {
    if (!activeKeys.has(key)) dropLoaded(key);
  }
  const nextPreserved = new Map();
  if (!consoleMode) {
    for (const item of validScripts) {
      const key = scriptNameOf(item);
      if (!activeKeys.has(key)) nextPreserved.set(key, item);
    }
  }
  const wrapperPlans = buildWrapperPlans(scriptItems, manualRuntime ? new Set() : disabledKeys);
  const pending = [];
  for (const item of scriptItems) {
    let key = '';
    try {
      key = scriptNameOf(item);
      const plan = wrapperPlans.get(key) || null;
      if (plan && plan.fullyManaged && !manualRuntime) {
        dropLoaded(key);
        if (consoleMode) registerManagedPlaceholder(item, plan, savedHashes.get(key));
        continue;
      }
      const executionSource = plan ? plan.executionSource : item.source;
      const waiting = loadInto(key, executionSource, item.importedAt, {
        origin: item.origin,
        subscription: item.subscription,
        disabledKeys: manualRuntime ? new Set() : disabledKeys,
        disabledInfoNames: manualRuntime ? new Set() : disabledInfoNames,
        skipDisabled: !consoleMode && !manualRuntime,
        wrapperPlan: plan,
        originalSource: item.source,
      });
      if (waiting === null) {
        dropLoaded(key);
        if (!consoleMode) nextPreserved.set(key, item);
        continue;
      }
      if (waiting && typeof waiting.then === 'function') {
        pending.push(waiting.catch((e) => {
          dropLoaded(key);
          if (!consoleMode) nextPreserved.set(key, item);
          console.warn('[luoxue] 恢复「' + item.name + '」失败: ' + (e && e.message ? e.message : e));
        }));
      }
    } catch (e) {
      if (key) dropLoaded(key);
      if (key && !consoleMode) nextPreserved.set(key, item);
      console.warn('[luoxue] 恢复「' + item.name + '」失败: ' + (e && e.message ? e.message : e));
    }
  }
  preservedScripts = nextPreserved;
  restoreTasks = pending;
  return pending;
}

/** 把已导入的脚本原文存起来，插件重载后能恢复 */
function persist() {
  const list = [...loaded.values()].map((x) => ({
    name: x.name,
    source: x.source,
    sources: x.sources,
    importedAt: x.importedAt,
    ...(x.origin ? { origin: x.origin } : {}),
    ...(x.subscription ? { subscription: x.subscription } : {}),
    ...(x.multiBackend ? {
      multiBackend: true,
      backendCount: x.backendCount,
      backendGroups: x.backendGroups,
    } : {}),
  }));
  const names = new Set(list.map((x) => x.name));
  for (const [name, item] of preservedScripts) {
    if (names.has(name) || !item || typeof item.source !== 'string') continue;
    list.push(item);
    names.add(name);
  }
  currentOrder = currentOrder.filter((name) => names.has(name));
  const text = JSON.stringify({ version: 1, scripts: list, order: currentOrder });
  const files = filesApi();
  if (files) {
    files.write(STORE_FILE, text);
  } else {
    store.set('scripts', list);
    store.set('order', currentOrder);
  }
  lastStateText = text;
  restoreTasks = [];
}

function utf8Encode(text) {
  const out = [];
  const str = String(text ?? '');
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return new Uint8Array(out);
}

function utf8Decode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const a = bytes[i++];
    let code;
    if (a < 0x80) code = a;
    else if (a < 0xe0) code = ((a & 31) << 6) | (bytes[i++] & 63);
    else if (a < 0xf0) code = ((a & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    else code = ((a & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    if (code > 0xffff) {
      code -= 0x10000;
      out += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 1023));
    } else {
      out += String.fromCharCode(code);
    }
  }
  return out;
}

function hexToBytes(hex) {
  const text = String(hex || '');
  const out = new Uint8Array(Math.floor(text.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function base64ToBytes(value) {
  const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const text = String(value || '').replace(/[^A-Za-z0-9+/=]/g, '');
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '=') break;
    const val = table.indexOf(ch);
    if (val < 0) continue;
    buffer = ((buffer << 6) | val) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function bytesToHex(bytes) {
  const hex = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += hex[bytes[i] >> 4] + hex[bytes[i] & 15];
  return out;
}

function bytesToBase64(bytes) {
  const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += table[a >> 2] + table[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? table[((b & 15) << 2) | (c >> 6)] : '=';
    out += i + 2 < bytes.length ? table[c & 63] : '=';
  }
  return out;
}

function toBytes(data, encoding) {
  if (typeof data === 'string') {
    const enc = String(encoding || 'utf-8').toLowerCase();
    if (enc === 'base64') return base64ToBytes(data);
    if (enc === 'hex') return hexToBytes(data);
    if (enc === 'latin1' || enc === 'binary') {
      const out = new Uint8Array(data.length);
      for (let i = 0; i < data.length; i++) out[i] = data.charCodeAt(i) & 0xff;
      return out;
    }
    return utf8Encode(data);
  }
  if (data instanceof Uint8Array) return data;
  if (typeof ArrayBuffer !== 'undefined') {
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) return new Uint8Array(data);
  return utf8Encode(String(data ?? ''));
}

function bufToString(buf, encoding = 'utf-8') {
  const enc = String(encoding || 'utf-8').toLowerCase();
  const bytes = toBytes(buf);
  if (enc === 'hex') return bytesToHex(bytes);
  if (enc === 'base64') return bytesToBase64(bytes);
  return utf8Decode(bytes);
}

/**
 * lx 宿主垫片。只提供脚本真正用到的能力：
 * - EVENT_NAMES / on / send：注册回调与上报初始化
 * - request：发 HTTP（走插件的 fetch，受 permissions.network 限制）
 * - env / version / currentScriptInfo / utils：不少仓库脚本会读
 */
function parseScriptInfo(sourceText, fallbackName) {
  const rawScript = String(sourceText ?? '');
  const info = {
    name: String(fallbackName || ''),
    description: '',
    version: '0',
    author: '',
    homepage: '',
    rawScript,
  };
  const head = rawScript.slice(0, 8192);
  const block = head.match(/^\s*\/\*[\s\S]*?\*\//);
  const meta = block ? block[0] : head.slice(0, 4096);
  const seen = new Set();
  for (const line of meta.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:\/\*+|\*+|\/\/)?\s*@(name|description|version|author|homepage)\b[ \t]*(.*?)\s*$/);
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    const value = match[2].replace(/\*\/\s*$/, '').trim();
    if (value) info[match[1]] = value;
  }
  if (!info.name) info.name = String(fallbackName || '');
  if (!info.version) info.version = '0';
  return info;
}

function createHost(name, sandbox, sourceText) {
  const handlers = {};
  const hostCrypto = typeof host !== 'undefined' && host.crypto ? host.crypto : null;
  const scriptInfo = parseScriptInfo(sourceText, name);
  return {
    EVENT_NAMES: {
      request: 'request',
      inited: 'inited',
      updateAlert: 'updateAlert',
    },
    on(event, fn) { handlers[event] = fn; },
    send(event, payload) {
      if (event === 'inited') {
        sandbox.inited = payload;
        // 异步初始化的脚本会晚一步上报，叫醒正在等它的导入流程
        if (typeof sandbox.onInited === 'function') sandbox.onInited(payload);
      }
      if (event === 'updateAlert') sandbox.updateAlert = payload;
    },
    request(url, options, callback) {
      // 洛雪脚本用的是回调风格：request(url, opts, (err, resp, body) => {})
      const opts = options || {};
      const scriptTimeout = Number(opts.timeout);
      const requestTimeout = Number.isFinite(scriptTimeout) && scriptTimeout > 0
        ? Math.min(scriptTimeout, TIMEOUT)
        : TIMEOUT;
      const init = {
        method: opts.method || 'GET',
        headers: opts.headers || {},
        signal: AbortSignal.timeout(requestTimeout),
      };
      if (opts.body !== undefined) {
        init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
      }
      const done = (err, resp, body) => {
        if (typeof callback !== 'function') return;
        try { callback(err, resp, body); }
        catch (e) { console.warn('[luoxue] 脚本 request 回调异常: ' + (e && e.message ? e.message : String(e))); }
      };
      fetch(url, init)
        .then(async (res) => {
          const text = await res.text();
          const headers = {};
          try { res.headers.forEach((v, k) => { headers[k] = v; }); } catch (_) { /* 有些实现不支持遍历 */ }
          done(null, { statusCode: res.status, headers, body: text }, text);
        })
        .catch((err) => done(err, null, null));
    },
    env: 'desktop',
    version: '2.0.0',
    currentScriptInfo: scriptInfo,
    utils: {
      crypto: {
        md5(text) {
          if (!hostCrypto || typeof hostCrypto.md5 !== 'function') throw new Error('md5 不可用');
          return hostCrypto.md5(String(text));
        },
        aesEncrypt(data, mode, key) {
          const m = String(mode || '').toLowerCase();
          if (m.includes('ecb') && hostCrypto && typeof hostCrypto.aesEcbEncrypt === 'function') {
            return hexToBytes(hostCrypto.aesEcbEncrypt(String(key), String(data)));
          }
          throw new Error('当前运行时不支持加密模式: ' + mode);
        },
      },
      buffer: { from: toBytes, bufToString },
    },
    __handlers: handlers,
    __name: name,
  };
}

/**
 * 导入一份洛雪音源脚本。
 * @param {string} name 用户起的名字，用于在设置里选择
 * @param {string} source 脚本全文
 * @returns {{ name: string, sources: string[], actions: string[] }}
 */
/** 真正把脚本跑起来，返回 { handler, sources }。导入和恢复共用这一段 */
function loadInto(name, source, importedAt, extra = {}) {
  const key = String(name || '').trim();
  const executionText = String(source || '');
  const fullText = typeof extra.originalSource === 'string' ? extra.originalSource : executionText;
  if (!key) fail('setup', '请给音源起一个名字');
  if (loaded.size >= MAX_SCRIPTS && !loaded.has(key)) fail('setup', t('最多导入 {n} 个音源', { n: MAX_SCRIPTS }));
  if (!fullText.trim()) fail('setup', '脚本内容为空');
  if (fullText.length > 2 * 1024 * 1024) fail('setup', '脚本过大（上限 2 MB）');

  const scriptInfo = parseScriptInfo(fullText, key);
  const infoName = scriptInfo.name || key;
  const wrapperPlan = extra.wrapperPlan || null;
  const embeddedNames = wrapperPlan && Array.isArray(wrapperPlan.allChildren)
    ? wrapperPlan.allChildren
    : detectEmbeddedSourceNames(fullText);
  const disabledKeys = extra.disabledKeys instanceof Set ? extra.disabledKeys : new Set();
  const disabledInfo = extra.disabledInfoNames instanceof Set ? extra.disabledInfoNames : new Set();
  const selfDisabled = disabledKeys.has(key) || disabledInfo.has(normalizeScriptName(infoName));
  const blockedBy = wrapperPlan
    ? []
    : embeddedNames.filter((item) => disabledInfo.has(normalizeScriptName(item)));
  if (extra.skipDisabled && (selfDisabled || blockedBy.length > 0)) return null;
  const consoleLogs = [];
  const scriptState = {
    ...extra,
    infoName,
    embeddedNames,
    blockedBy,
    wrapperPlan,
    muted: selfDisabled || blockedBy.length > 0,
    consoleLogs,
  };

  const sandbox = { inited: null, updateAlert: null };
  const lx = createHost(key, sandbox, fullText);
  const timerRuntime = createScriptTimerRuntime(sandbox);

  // 用 new Function 构造一个作用域：脚本里 const {EVENT_NAMES...} = globalThis.lx
  // 需要 globalThis.lx 指向我们的垫片。QuickJS 支持改写 globalThis，但为了不污染
  // 其他音源，运行完立刻恢复。
  const previous = globalThis.lx;
  try {
    globalThis.lx = lx;
    new Function('lx', 'console', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', executionText)(
      lx,
      createScriptConsole(Boolean(scriptState.muted), consoleLogs),
      timerRuntime.setTimeout,
      timerRuntime.setInterval,
      timerRuntime.clearTimeout,
      timerRuntime.clearInterval,
    );
  } catch (e) {
    clearTimerRuntime(timerRuntime);
    fail('failed', t('音源脚本执行失败：{msg}', { msg: e && e.message ? e.message : String(e) }));
  } finally {
    if (previous === undefined) delete globalThis.lx; else globalThis.lx = previous;
  }

  scriptState.timerRuntime = timerRuntime;
  const finishRegister = (value) => {
    try {
      return register(key, fullText, lx, value, importedAt, scriptState);
    } catch (e) {
      clearTimerRuntime(timerRuntime);
      throw e;
    }
  };
  const inited = sandbox.inited;
  if (inited) return finishRegister(inited);
  // 有的脚本是异步初始化的（先 await 拉配置，或 setTimeout 里才 send(inited)），
  // 脚本执行完这一刻还没上报——等一会儿再看，别再把它当成「没初始化」。
  return waitInited(sandbox, INITED_WAIT).then(finishRegister);
}

/**
 * 等脚本异步上报 inited：send 时立刻兑现，不轮询。
 * 运行时不支持定时器时直接按当前值结算，避免卡死。
 * @returns {Promise<object|null>}
 */
function waitInited(sandbox, ms) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      sandbox.onInited = null;
      resolve(value);
    };
    sandbox.onInited = finish;
    try {
      setTimeout(() => finish(sandbox.inited), ms);
    } catch (_) {
      finish(sandbox.inited);
    }
  });
}

/** 校验 inited 并把音源登记进 loaded；同步与异步两条路径共用 */
function fingerprint(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

const REGEX_PREFIX_WORDS = [
  'return', 'case', 'throw', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'yield', 'await', 'else', 'do',
];

function canStartRegex(token) {
  if (!token) return true;
  if ('([{:;,=!?&|+-*%^~<>'.includes(token)) return true;
  return REGEX_PREFIX_WORDS.includes(token);
}

function skipScriptComment(src, start, limit) {
  const next = src[start + 1];
  if (next === '/') {
    let i = start + 2;
    while (i < limit && src[i] !== '\n' && src[i] !== '\r') i++;
    return i;
  }
  let i = start + 2;
  while (i < limit && !(src[i] === '*' && src[i + 1] === '/')) i++;
  return Math.min(limit, i + 2);
}

function skipScriptString(src, start, limit) {
  const quote = src[start];
  let i = start + 1;
  while (i < limit) {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === quote) return i + 1;
    i++;
  }
  return limit;
}

function skipScriptRegex(src, start, limit) {
  let i = start + 1;
  let inClass = false;
  while (i < limit) {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '\n' || c === '\r') return i;
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    i++;
    if (c === '/' && !inClass) return i;
  }
  return limit;
}

function maskScriptCode(src) {
  const out = [];
  let token = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && (n === '/' || n === '*')) {
      const end = skipScriptComment(src, i, src.length);
      for (let k = i; k < end; k++) out.push(src[k] === '\n' || src[k] === '\r' ? src[k] : ' ');
      i = end;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const end = skipScriptString(src, i, src.length);
      const closed = end > i + 1 && src[end - 1] === c;
      for (let k = i; k < end; k++) {
        out.push(k === i || (closed && k === end - 1) ? src[k] : (src[k] === '\n' || src[k] === '\r' ? src[k] : ' '));
      }
      i = end;
      token = 'str';
      continue;
    }
    if (c === '/' && canStartRegex(token)) {
      const end = skipScriptRegex(src, i, src.length);
      const closed = end > i + 1 && src[end - 1] === '/';
      for (let k = i; k < end; k++) {
        out.push(k === i || (closed && k === end - 1) ? src[k] : (src[k] === '\n' || src[k] === '\r' ? src[k] : ' '));
      }
      i = end;
      token = '/';
      continue;
    }
    out.push(c);
    if (/[A-Za-z_$]/.test(c)) token = /^[A-Za-z_$][\w$]*$/.test(token) ? token + c : c;
    else if (/[0-9]/.test(c)) token = /^[0-9]+$/.test(token) ? token + c : '0';
    else if (!/\s/.test(c)) token = c;
    i++;
  }
  return out.join('');
}

function findMatchingBracket(src, start, open, close) {
  let depth = 0;
  let token = '';
  let i = start;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && (n === '/' || n === '*')) { i = skipScriptComment(src, i, src.length); continue; }
    if (c === "'" || c === '"' || c === '`') { i = skipScriptString(src, i, src.length); token = 'str'; continue; }
    if (c === '/' && canStartRegex(token)) { i = skipScriptRegex(src, i, src.length); token = '/'; continue; }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
    if (/[A-Za-z_$]/.test(c)) token = /^[A-Za-z_$][\w$]*$/.test(token) ? token + c : c;
    else if (/[0-9]/.test(c)) token = /^[0-9]+$/.test(token) ? token + c : '0';
    else if (!/\s/.test(c)) token = c;
    i++;
  }
  return -1;
}

function splitTopLevelEntries(src, start, end) {
  const entries = [];
  let last = start + 1;
  let depth = 0;
  let token = '';
  let i = start + 1;
  while (i < end) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && (n === '/' || n === '*')) { i = skipScriptComment(src, i, end); continue; }
    if (c === "'" || c === '"' || c === '`') { i = skipScriptString(src, i, end); token = 'str'; continue; }
    if (c === '/' && canStartRegex(token)) { i = skipScriptRegex(src, i, end); token = '/'; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      entries.push(src.slice(last, i).trim());
      last = i + 1;
    }
    if (/[A-Za-z_$]/.test(c)) token = /^[A-Za-z_$][\w$]*$/.test(token) ? token + c : c;
    else if (/[0-9]/.test(c)) token = /^[0-9]+$/.test(token) ? token + c : '0';
    else if (!/\s/.test(c)) token = c;
    i++;
  }
  const tail = src.slice(last, end).trim();
  if (tail) entries.push(tail);
  return entries;
}

function detectBackendProfile(source) {
  const text = String(source || '');
  if (!text) return { multiBackend: false, backendCount: 0, backendGroups: 0 };
  const masked = maskScriptCode(text);
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\[/g;
  let backendCount = 0;
  let backendGroups = 0;
  let match;
  while ((match = re.exec(masked))) {
    if (!/backend|provider|adapter|channel|route|mirror/i.test(match[1])) continue;
    const open = re.lastIndex - 1;
    const close = findMatchingBracket(text, open, '[', ']');
    if (close < 0) continue;
    let count = 0;
    for (const entry of splitTopLevelEntries(text, open, close)) {
      if (!entry) continue;
      const code = maskScriptCode(entry).trim();
      const objectBackend = /^\{/.test(code) &&
        /(?:^|[,{]\s*)(?:name|['"]name['"])\s*:/.test(entry) &&
        /(?:^|[,{]\s*)(?:async\s+)?(?:fetch|request|run|get|resolve|handler|call|execute)\s*(?::|\()/.test(entry);
      const factoryBackend = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\(/.test(code);
      if (objectBackend || factoryBackend) count++;
    }
    if (count > 0) {
      backendGroups++;
      backendCount += count;
    }
  }
  if (backendCount < 2) {
    // 包装型聚合脚本：在一个脚本里反复拦截/恢复 globalThis.lx，把多份子源脚本原样内嵌。
    const adapters = (masked.match(/\bglobalThis\.lx\s*=\s*Object\.assign\s*\(/g) || []).length;
    const markers = (text.match(/(?:^|\n)\s*\/\/[^\n]*子源\s*[:：]/g) || []).length;
    const embedded = Math.max(adapters >= 3 ? adapters - 1 : 0, markers);
    if (embedded >= 2) {
      backendGroups += embedded;
      backendCount += embedded;
    }
  }
  return {
    multiBackend: backendCount >= 2,
    backendCount,
    backendGroups,
  };
}

function register(key, text, lx, inited, importedAt, extra = {}) {
  const timerRuntime = extra.timerRuntime || null;
  if (!inited) {
    clearTimerRuntime(timerRuntime);
    fail('failed', t('音源脚本没有完成初始化（send inited 未调用或 status 不为 true）'));
  }
  // 洛雪桌面端不要求带 status：pdone/lx-music-source 里非常刀、全豆要、幻音、溯音、
  // helloworld 都只发 { openDevTools, sources }，按 status !== true 判会把这些正常源全部误杀。
  if (inited.status === false) {
    clearTimerRuntime(timerRuntime);
    fail('failed', t('音源脚本自报初始化失败：{msg}', { msg: String(inited.message || '').trim() || '（脚本没有给原因）' }));
  }
  const sourceInfo = inited.sources || {};
  const sources = Object.keys(sourceInfo);
  const qualities = {};
  for (const source of sources) {
    const values = sourceInfo[source]?.qualitys;
    qualities[source] = Array.isArray(values) ? values.map(String) : [];
  }
  const rawHandler = lx.__handlers.request;
  if (typeof rawHandler !== 'function') {
    clearTimerRuntime(timerRuntime);
    fail('failed', t('音源脚本没有注册 request 回调'));
  }
  const handler = (payload) => {
    if (timerRuntime) timerRuntime.activeRequests++;
    let result;
    try {
      result = rawHandler(payload);
    } catch (e) {
      if (timerRuntime) timerRuntime.activeRequests = Math.max(0, timerRuntime.activeRequests - 1);
      throw e;
    }
    if (result && typeof result.then === 'function') {
      if (!timerRuntime) return result;
      return result.finally(() => {
        timerRuntime.activeRequests = Math.max(0, timerRuntime.activeRequests - 1);
      });
    }
    if (timerRuntime) timerRuntime.activeRequests = Math.max(0, timerRuntime.activeRequests - 1);
    return result;
  };
  const wrapperPlan = extra.wrapperPlan || null;
  const backendProfile = wrapperPlan
    ? {
        multiBackend: wrapperPlan.allChildren.length >= 2,
        backendCount: wrapperPlan.allChildren.length,
        backendGroups: wrapperPlan.allChildren.length,
      }
    : detectBackendProfile(text);

  if (timerRuntime) timerRuntime.loading = false;
  dropLoaded(key);
  loaded.set(key, {
    name: key,
    infoName: extra.infoName || parseScriptInfo(text, key).name || key,
    embeddedNames: Array.isArray(extra.embeddedNames) ? extra.embeddedNames : [],
    activeChildren: wrapperPlan ? [...wrapperPlan.activeChildren] : [],
    managedChildren: wrapperPlan ? wrapperPlan.managedChildren.map((item) => ({ ...item })) : [],
    disabledChildren: wrapperPlan ? wrapperPlan.disabledChildren.map((item) => ({ ...item })) : [],
    managed: false,
    fullyManaged: false,
    blockedBy: Array.isArray(extra.blockedBy) ? extra.blockedBy : [],
    muted: Boolean(extra.muted),
    handler,
    sources,
    qualities,
    inited,
    source: text,
    hash: fingerprint(text),
    multiBackend: backendProfile.multiBackend,
    backendCount: backendProfile.backendCount,
    backendGroups: backendProfile.backendGroups,
    origin: extra.origin || '',
    subscription: extra.subscription || '',
    importedAt: importedAt || Date.now(),
    consoleLogs: Array.isArray(extra.consoleLogs) ? extra.consoleLogs : [],
    timerRuntime,
  });
  return { name: key, sources, actions: ['musicUrl'] };
}

function registerManagedPlaceholder(item, plan, hash) {
  const key = String(item.name);
  const fullText = String(item.source || '');
  const scriptInfo = parseScriptInfo(fullText, key);
  dropLoaded(key);
  loaded.set(key, {
    name: key,
    infoName: scriptInfo.name || key,
    embeddedNames: [...plan.allChildren],
    activeChildren: [],
    managedChildren: plan.managedChildren.map((child) => ({ ...child })),
    disabledChildren: plan.disabledChildren.map((child) => ({ ...child })),
    managed: true,
    fullyManaged: true,
    blockedBy: [],
    muted: true,
    handler: null,
    sources: [],
    qualities: {},
    inited: null,
    source: fullText,
    hash: hash || fingerprint(fullText),
    multiBackend: true,
    backendCount: plan.allChildren.length,
    backendGroups: plan.allChildren.length,
    origin: item.origin || '',
    subscription: item.subscription || '',
    importedAt: item.importedAt || Date.now(),
    consoleLogs: [],
  });
}

function collectManagedSources(entry) {
  const sources = new Set();
  const qualities = {};
  for (const child of entry.managedChildren || []) {
    for (const twinKey of String(child.by || '').split('、')) {
      const twin = loaded.get(twinKey);
      if (!twin || twin.managed) continue;
      for (const source of twin.sources || []) {
        sources.add(source);
        const values = twin.qualities?.[source] || [];
        qualities[source] = Array.from(new Set([...(qualities[source] || []), ...values]));
      }
    }
  }
  return { sources: Array.from(sources), qualities };
}

/**
 * 导入一份洛雪音源脚本。
 * @param {string} name 用户起的名字，用于在设置里选择
 * @param {string} source 脚本全文
 */
export async function importScript(name, source, meta = {}) {
  await readyScripts();
  const key = String(name || '').trim();
  const fullText = String(source || '');
  const planList = [...loaded.values()].map((entry) => ({ name: entry.name, source: entry.source }));
  const at = planList.findIndex((entry) => entry.name === key);
  if (at >= 0) planList[at] = { name: key, source: fullText };
  else planList.push({ name: key, source: fullText });
  const plan = buildWrapperPlans(planList, disabledKeys).get(key) || null;
  let info;
  if (plan && plan.fullyManaged) {
    registerManagedPlaceholder({ name: key, source: fullText, importedAt: meta.importedAt, origin: meta.origin, subscription: meta.subscription }, plan, fingerprint(fullText));
    info = { name: key, sources: [], actions: ['musicUrl'] };
  } else {
    // loadInto 对同步上报的脚本直接返回结果，对异步上报的返回 Promise，await 两种都吃得下
    info = await loadInto(key, plan ? plan.executionSource : fullText, meta.importedAt, {
      ...meta,
      disabledKeys,
      disabledInfoNames,
      skipDisabled: false,
      wrapperPlan: plan,
      originalSource: fullText,
    });
  }
  if (!currentOrder.includes(info.name)) currentOrder.push(info.name);
  persist();
  console.warn('[luoxue] 已导入音源「' + info.name + '」，支持: ' + info.sources.join(', '));
  return info;
}


/**
 * 从网络地址导入音源脚本。
 * 只接受 https 地址；下载后与本地导入走同一条路径（同样校验、同样持久化）。
 */
export async function importFromUrl(name, url, meta = {}) {
  const key = String(name || '').trim();
  if (!key) fail('setup', '请给音源起一个名字');
  const target = String(url || '').trim();
  if (!/^https?:\/\//i.test(target)) fail('setup', '请填写 http(s) 开头的音源地址');
  if (target.length > 2048) fail('setup', '地址过长');

  let response;
  try {
    response = await fetch(target, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36' },
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    fail('failed', t('无法下载音源脚本：{msg}', { msg: e && e.message ? e.message : String(e) }));
  }
  if (!response.ok) fail('failed', t('下载音源失败（HTTP {status}）', { status: response.status }));

  const text = await response.text();
  if (!text || !text.trim()) fail('failed', '下载到的脚本是空的');
  // 下载回来的必须像洛雪音源，避免误把 HTML 错误页当脚本执行
  if (!/globalThis\.lx|EVENT_NAMES/.test(text)) {
    fail('failed', '这个地址返回的内容不像洛雪音源脚本（缺少 globalThis.lx）');
  }

  const info = await importScript(key, text, { ...meta, origin: target });
  console.warn('[luoxue] 从网络导入「' + key + '」: ' + target);
  return { ...info, from: target };
}

export function setOrder(names) {
  syncFromDisk();
  const list = Array.isArray(names) ? names.map((x) => String(x).trim()).filter(Boolean) : [];
  currentOrder = list.filter((n) => loaded.has(n) || preservedScripts.has(n));
  persist();
  return listScripts();
}

function sortedLoaded() {
  const all = [...loaded.values()];
  const rank = (x) => {
    const at = currentOrder.indexOf(x.name);
    return at >= 0 ? at : currentOrder.length + x.importedAt;
  };
  return all.sort((a, b) => rank(a) - rank(b));
}

/** 按用户顺序排好的脚本数组，取址时按这个顺序尝试 */
function orderScripts() {
  syncFromDisk();
  return sortedLoaded();
}

async function readyScripts() {
  const pending = syncFromDisk();
  if (pending.length) {
    await Promise.allSettled(pending);
    if (restoreTasks === pending) restoreTasks = [];
  }
  return sortedLoaded();
}

function pickQuality(supported, requested) {
  const values = Array.isArray(supported) ? supported.map(String) : [];
  if (!values.length || values.includes(requested)) return requested;
  const wantedCore = normalizeCoreQuality(requested);
  if (wantedCore) {
    const sameTier = values
      .filter((value) => normalizeCoreQuality(value) === wantedCore)
      .sort((a, b) => QUALITY_ORDER.indexOf(a) - QUALITY_ORDER.indexOf(b));
    if (sameTier.length) return sameTier[0];
  }
  if (requested === 'flac24bit' && values.includes('hires')) return 'hires';
  if (requested === 'hires' && values.includes('flac24bit')) return 'flac24bit';
  const requestAt = QUALITY_ORDER.indexOf(requested);
  if (requestAt >= 0) {
    const lower = values
      .filter((q) => {
        const at = QUALITY_ORDER.indexOf(q);
        return at >= 0 && at <= requestAt;
      })
      .sort((a, b) => QUALITY_ORDER.indexOf(b) - QUALITY_ORDER.indexOf(a));
    if (lower.length) return lower[0];
    const higher = values
      .filter((q) => QUALITY_ORDER.indexOf(q) > requestAt)
      .sort((a, b) => QUALITY_ORDER.indexOf(a) - QUALITY_ORDER.indexOf(b));
    if (higher.length) return higher[0];
  }
  return values[0];
}

function effectiveSourceType(type, url) {
  const ext = (String(url || '').split('?')[0].match(/\.(flac|mp3|m4a|aac|ogg|wav)$/i) || [])[1];
  if (!ext) return type;
  const suffix = ext.toLowerCase();
  const rank = qualityRank(type);
  if (suffix === 'mp3' && (rank < 0 || rank >= qualityRank('flac'))) return '320k';
  if (suffix === 'flac' && rank >= 0 && rank < qualityRank('flac')) return 'flac';
  return type;
}

function cleanErrorText(value) {
  let text = value && value.message ? value.message : String(value ?? '');
  text = text.replace(/https?:\/\/[^\s"'<>]+/g, (url) => {
    try { return new URL(url).host; } catch (_) { return '[链接]'; }
  });
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 180 ? text.slice(0, 177) + '…' : text;
}

function clipText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text || max <= 0 || text.length <= max) return text;
  let cut = text.slice(0, Math.max(0, max - 1));
  const code = cut.charCodeAt(cut.length - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut = cut.slice(0, -1);
  return cut.trimEnd() + '…';
}

function clipToastText(value, max) {
  const lines = String(value ?? '').split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
  const text = lines.join('\n');
  if (!text || max <= 0 || text.length <= max) return text;
  let out = '';
  for (const line of lines) {
    const next = out ? out + '\n' + line : line;
    if (next.length <= max) {
      out = next;
      continue;
    }
    const room = max - out.length - (out ? 1 : 0);
    if (room > 1) out += (out ? '\n' : '') + line.slice(0, room - 1).trimEnd() + '…';
    break;
  }
  return out;
}

function hostOfUrl(value) {
  try { return new URL(String(value)).host; } catch (_) { return ''; }
}

function probeLooksLikeMarkup(bytes) {
  for (let i = 0; i < Math.min(bytes.length, 32); i++) {
    const b = bytes[i];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0xef || b === 0xbb || b === 0xbf) continue;
    return b === 0x3c || b === 0x7b || b === 0x5b;
  }
  return false;
}

function probeIsAudioSignature(bytes) {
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

/**
 * 在真正播放前验证音源返回的地址能取到音频字节、不是试听或截断片段。
 * Range 取前 16 KB 用于解析音频头时长；服务器忽略 Range 返回整段 200 时
 * 只根据响应头与总长度判断并及时中止，避免下载整首歌。
 */
async function readAudioPrefix(res, limit = 32768) {
  if (!res.body || typeof res.body.getReader !== 'function') return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done || !value || !value.byteLength) break;
      const take = value.byteLength > limit - total ? value.subarray(0, limit - total) : value;
      chunks.push(take);
      total += take.byteLength;
      if (total >= limit) break;
    }
  } finally {
    try { await reader.cancel(); } catch (_) { /* 已关闭 */ }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function probePlaybackUrl(url, timeoutMs = PREFLIGHT_TIMEOUT, context = {}) {
  const expectedSec = Number(context && (context.durationSec || context.duration || context.interval)) || 0;
  const startTrial = detectTrialUrl(url);
  if (startTrial) {
    return {
      ok: false, status: 'trial_clip', trial: true, httpStatus: 0, contentType: '',
      host: hostOfUrl(url), error: '播放地址是试听片段（' + startTrial + '）',
    };
  }
  const controller = new AbortController();
  const wait = Math.max(1000, Math.min(PREFLIGHT_TIMEOUT, timeoutMs || PREFLIGHT_TIMEOUT));
  const timer = setTimeout(() => { try { controller.abort(); } catch (_) { /* 已结束 */ } }, wait);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { Range: 'bytes=0-32767', 'User-Agent': PROBE_UA, Accept: '*/*' },
      signal: controller.signal,
    });
    const finalUrl = res.url || url;
    const contentType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const host = hostOfUrl(finalUrl);
    if (res.status !== 200 && res.status !== 206) {
      try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch (_) { /* 忽略 */ }
      return {
        ok: false, status: 'http_' + res.status, httpStatus: res.status, contentType, host, finalUrl,
        error: '播放地址返回 HTTP ' + res.status,
      };
    }
    if (/html|json|xml|javascript|text\/plain/.test(contentType)) {
      try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch (_) { /* 忽略 */ }
      return {
        ok: false, status: 'invalid_content', httpStatus: res.status, contentType, host, finalUrl,
        error: '播放地址返回的是 ' + (contentType || '文本') + '，不是音频',
      };
    }
    const finalTrial = detectTrialUrl(finalUrl);
    if (finalTrial) {
      try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch (_) { /* 忽略 */ }
      return {
        ok: false, status: 'trial_clip', trial: true, httpStatus: res.status, contentType, host, finalUrl,
        error: '播放地址跳转到了试听片段（' + finalTrial + '）',
      };
    }
    const audioType = /^audio\//.test(contentType) || /^video\//.test(contentType) ||
      contentType === 'application/octet-stream' || contentType === '';
    const lenHeader = res.headers.get('content-length');
    const length = lenHeader == null || lenHeader === '' ? NaN : Number(lenHeader);
    const rangeHeader = String(res.headers.get('content-range') || '');
    const rangeTotal = rangeHeader.match(/\/(\d+)\s*$/);
    const totalBytes = res.status === 206
      ? (rangeTotal ? Number(rangeTotal[1]) : NaN)
      : (Number.isFinite(length) ? length : NaN);
    const totalSafe = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0;
    const baseResult = {
      httpStatus: res.status,
      contentType: contentType || 'application/octet-stream',
      host,
      finalUrl,
      totalBytes: totalSafe,
    };
    let first = new Uint8Array(0);
    if (res.status === 206 || (Number.isFinite(length) && length <= 65536)) {
      const buffer = await res.arrayBuffer();
      first = new Uint8Array(buffer).slice(0, Math.min(buffer.byteLength, 65536));
    } else if (res.body && typeof res.body.getReader === 'function') {
      first = await readAudioPrefix(res, 32768);
    } else {
      try { controller.abort(); } catch (_) { /* 忽略 */ }
      if (!audioType) {
        return {
          ok: false, status: 'invalid_content', httpStatus: res.status, contentType: baseResult.contentType,
          host, finalUrl, totalBytes: totalSafe,
          error: '播放地址返回的内容不是音频' + (contentType ? '（' + contentType + '）' : ''),
        };
      }
      const clip = evaluatePlaybackClip({ audio: null, totalBytes, durationSec: expectedSec });
      if (clip) {
        return {
          ok: false, status: 'trial_clip', trial: true, httpStatus: res.status, contentType: baseResult.contentType,
          host, finalUrl, totalBytes: totalSafe, error: clip,
        };
      }
      return { ok: true, status: 'ok', ...baseResult, qualitySatisfied: true, actualType: '', actualLabel: '', qualityReason: '' };
    }
    if (!first.length) {
      return { ok: false, status: 'empty', httpStatus: res.status, contentType, host, finalUrl, error: '播放地址没有返回音频数据' };
    }
    if (probeLooksLikeMarkup(first)) {
      return {
        ok: false, status: 'invalid_content', httpStatus: res.status, contentType, host, finalUrl,
        error: '播放地址返回的是网页或错误信息，不是音频',
      };
    }
    if (!probeIsAudioSignature(first) && !audioType) {
      return {
        ok: false, status: 'invalid_content', httpStatus: res.status, contentType, host, finalUrl,
        error: '播放地址返回的内容不是音频' + (contentType ? '（' + contentType + '）' : ''),
      };
    }
    const audio = parseAudioDuration(first, totalBytes);
    const clip = evaluatePlaybackClip({ audio, totalBytes, durationSec: expectedSec });
    if (clip) {
      return {
        ok: false, status: 'trial_clip', trial: true, httpStatus: res.status, contentType: baseResult.contentType,
        host, finalUrl, totalBytes: totalSafe, audioSeconds: audio.seconds || 0, error: clip,
      };
    }
    const quality = evaluateAudioQuality({
      bytes: first, totalBytes, requestedQuality: context && context.quality ? context.quality : '',
    });
    const actual = quality.info || {};
    return {
      ok: true, status: 'ok', ...baseResult,
      audioSeconds: audio.seconds || 0,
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
    const aborted = controller.signal.aborted;
    return {
      ok: false, status: aborted ? 'timeout' : 'unreachable', httpStatus: 0, contentType: '',
      host: hostOfUrl(url),
      error: aborted ? '播放地址请求超时' : '播放地址无法访问：' + cleanErrorText(e),
    };
  } finally {
    clearTimeout(timer);
  }
}

function fallbackNoticeEnabled() {
  return true;
}

function platformLabel(source) {
  return PLATFORM_LABEL[source] ? t(PLATFORM_LABEL[source]) : String(source || '');
}

function notifyFallback(message) {
  try {
    if (!fallbackNoticeEnabled()) return;
    if (!host.ui || typeof host.ui.toast !== 'function') return;
    const text = clipToastText(message, NOTICE_LIMIT);
    if (!text) return;
    host.ui.toast(text);
  } catch (_) { /* 前台提示失败不影响播放 */ }
}

async function currentTrackId() {
  try {
    if (typeof host === 'undefined' || !host.player || typeof host.player.current !== 'function') return null;
    const state = await host.player.current();
    const id = state && state.track && state.track.id;
    return id == null ? null : String(id);
  } catch (_) {
    return null;
  }
}

async function noticeIsLive(notice) {
  const wanted = notice && notice.trackId != null ? String(notice.trackId) : '';
  if (!wanted) return true;
  const current = await currentTrackId();
  return !current || current === wanted;
}

function prunePendingHits(now = Date.now()) {
  for (const [key, item] of pendingHits) {
    if (!item || now - item.at > PENDING_HIT_TTL) pendingHits.delete(key);
  }
  while (pendingHits.size > PENDING_HIT_LIMIT) {
    const oldest = pendingHits.keys().next().value;
    if (oldest === undefined) break;
    pendingHits.delete(oldest);
  }
}

function rememberPendingHit(trackId, text) {
  const key = String(trackId || '');
  if (!key) return;
  const now = Date.now();
  prunePendingHits(now);
  pendingHits.delete(key);
  pendingHits.set(key, { text: clipToastText(text, NOTICE_LIMIT), at: now });
  prunePendingHits(now);
}

/** 预取歌曲真正开始播放时，补发它的命中提示。 */
export function consumePendingHit(trackId) {
  try {
    const key = String(trackId || '');
    if (!key) return false;
    const item = pendingHits.get(key);
    if (!item) return false;
    pendingHits.delete(key);
    if (!item.text || Date.now() - item.at > PENDING_HIT_TTL) return false;
    if (!fallbackNoticeEnabled()) return false;
    notifyFallback(item.text);
    return true;
  } catch (_) {
    return false;
  }
}

async function notifySourceHit(name, source, notice, qualityInfo = null) {
  if (!name) return;
  try {
    if (!fallbackNoticeEnabled()) return;
    const actual = qualityInfo && qualityInfo.actual;
    let text = t('来自{name}:{quality}', {
      name: clipText(name, 24),
      quality: clipText(qualityLabel(actual) || '', 16),
    });
    text = clipToastText(text, NOTICE_LIMIT);
    if (!text) return;
    if (await noticeIsLive(notice)) {
      notifyFallback(text);
    } else if (notice && notice.trackId != null) {
      rememberPendingHit(notice.trackId, text);
    }
  } catch (_) { /* 前台提示失败不影响播放 */ }
}

async function notifyResolutionFailure(notice, reason) {
  try {
    if (!fallbackNoticeEnabled()) return;
    if (!(await noticeIsLive(notice))) return;
    const detail = clipToastText(cleanErrorText(reason) || t('未知错误'), 52) || t('未知错误');
    notifyFallback(t('无可用音源，请手动调试\n异常：{reason}', { reason: detail }));
  } catch (_) { /* 前台提示失败不影响播放 */ }
}

export async function notifyFinalFailure(notice, reason) {
  await notifyResolutionFailure(notice, reason);
}

function readHealth() {
  const files = filesApi();
  if (!files) return null;
  try {
    const raw = files.readText(HEALTH_FILE);
    if (!raw || !raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (e) {
    console.warn('[luoxue] health.json 解析失败: ' + (e && e.message ? e.message : e));
    return null;
  }
}

function capabilityKey(quality) {
  return normalizeCoreQuality(quality) || String(quality || '').toLowerCase();
}

/** 读取控制台实测的平台×音质能力；无矩阵的旧健康表按“未知、可尝试”处理，绝不因旧运行期失败锁跳过。 */
function routeCapability(health, script, source, requestedQuality) {
  const record = health && health.sources ? health.sources[script.name] : null;
  if (record && record.hash && record.hash !== script.hash) {
    return { state: 'unknown', usable: true, unknown: true, reason: '' };
  }
  if (record && record.status === 'removed') {
    return { state: 'removed', usable: false, unknown: false, reason: record.error || '音源已移除' };
  }
  if (record && record.enabled === false) {
    return { state: 'disabled', usable: false, unknown: false, reason: '控制台评估无可用平台档位，已禁用' };
  }
  const route = record && record.routes ? record.routes[source] : null;
  if (!route) return { state: 'unknown', usable: true, unknown: true, reason: '' };
  const cells = route.qualities && typeof route.qualities === 'object' ? route.qualities : null;
  if (!cells) return { state: 'unknown', usable: true, unknown: true, reason: '' };
  const key = capabilityKey(requestedQuality);
  const cell = cells[key] || cells[requestedQuality];
  if (!cell || typeof cell !== 'object') return { state: 'unknown', usable: true, unknown: true, reason: '' };
  const state = String(cell.state || (cell.ok ? 'ok' : (cell.usable ? 'near' : 'incapable')));
  const usable = cell.usable === true || state === 'ok' || state === 'near';
  return {
    state,
    usable,
    unknown: false,
    cell,
    reason: cell.reason || cell.error || '',
  };
}

function routeTableRows(health, source, requestedQuality) {
  const table = health && health.routeTable;
  if (!table || typeof table !== 'object') return null;
  const byQuality = table[source];
  if (!byQuality || typeof byQuality !== 'object') return null;
  const key = capabilityKey(requestedQuality);
  const rows = byQuality[key] ?? byQuality[requestedQuality];
  return Array.isArray(rows) ? rows : [];
}

/**
 * 路由候选：优先按控制台实测路由表排序，表内只包含可用源；
 * 旧版无 routeTable 的健康表回退到用户顺序 + 能力过滤。
 */
function collectSequentialCandidates(scripts, health, source, requestedQuality) {
  const primary = [];
  const aggregate = [];
  const skipped = [];
  const eligible = new Map();
  for (const script of scripts) {
    if (!script || script.managed) continue;
    if (!Array.isArray(script.sources) || !script.sources.includes(source)) continue;
    eligible.set(script.name, script);
  }

  const tableRows = routeTableRows(health, source, requestedQuality);
  if (tableRows) {
    const used = new Set();
    for (const row of tableRows) {
      const name = String(row && row.name || '');
      if (!name || used.has(name)) continue;
      const script = eligible.get(name);
      if (!script) continue;
      used.add(name);
      if (script.blockedBy && script.blockedBy.length > 0) {
        skipped.push({ name, state: 'blocked', reason: '内嵌子源已禁用' });
        continue;
      }
      if (row.hash && script.hash && row.hash !== script.hash) {
        skipped.push({ name, state: 'stale', reason: '音源脚本已更新，等待重新检测' });
        continue;
      }
      const cap = {
        state: String(row.state || 'ok'),
        usable: true,
        unknown: false,
        reason: '',
        cell: row,
      };
      const entry = {
        script,
        type: pickQuality(script.qualities?.[source], requestedQuality),
        cap,
      };
      if (script.multiBackend) aggregate.push(entry);
      else primary.push(entry);
    }
    for (const [name, script] of eligible) {
      if (used.has(name)) continue;
      const cap = routeCapability(health, script, source, requestedQuality);
      skipped.push({
        name,
        state: cap.state || 'unavailable',
        reason: cap.reason || '路由表未收录（当前平台×档位不可用或未证实）',
      });
    }
    return { runnable: [...primary, ...aggregate], skipped };
  }

  for (const script of scripts) {
    if (!script || script.managed) continue;
    if (!Array.isArray(script.sources) || !script.sources.includes(source)) continue;
    if (script.blockedBy && script.blockedBy.length > 0) {
      skipped.push({ name: script.name, state: 'blocked', reason: '内嵌子源已禁用' });
      continue;
    }
    const cap = routeCapability(health, script, source, requestedQuality);
    if (!cap.usable) {
      skipped.push({ name: script.name, state: cap.state, reason: cap.reason || '路由表判定不可用' });
      continue;
    }
    const entry = {
      script,
      type: pickQuality(script.qualities?.[source], requestedQuality),
      cap,
    };
    if (script.multiBackend) aggregate.push(entry);
    else primary.push(entry);
  }
  return { runnable: [...primary, ...aggregate], skipped };
}

function collectPassedTiers(scripts, health, source) {
  const result = {};
  for (const tier of ['128k', '320k', 'flac']) {
    const plan = collectSequentialCandidates(scripts, health, source, tier);
    const entries = plan.runnable.filter((entry) => {
      const cap = entry && entry.cap;
      if (!cap) return false;
      const state = String(cap.state || (cap.cell && cap.cell.state) || '');
      return state === 'ok' || cap.cell?.ok === true;
    });
    result[tier] = { entries, skipped: plan.skipped };
  }
  return result;
}

function buildAutoFallbackGroups(scripts, health, source) {
  const byTier = collectPassedTiers(scripts, health, source);
  const names128 = new Set(byTier['128k'].entries.map((entry) => entry.script.name));
  const names320 = new Set(byTier['320k'].entries.map((entry) => entry.script.name));
  return [
    {
      key: 'triple',
      tier: 'flac',
      label: '三档全通组',
      entries: byTier.flac.entries.filter((entry) => names128.has(entry.script.name) && names320.has(entry.script.name)),
      skipped: byTier.flac.skipped,
    },
    {
      key: 'pair',
      tier: '320k',
      label: '两档全通组',
      entries: byTier['320k'].entries.filter((entry) => names128.has(entry.script.name)),
      skipped: byTier['320k'].skipped,
    },
    {
      key: 'base',
      tier: '128k',
      label: '128k 路由组',
      entries: byTier['128k'].entries,
      skipped: byTier['128k'].skipped,
    },
  ];
}

export function listScripts() {
  return orderScripts().map((x, i) => {
    const display = x.managed ? collectManagedSources(x) : null;
    return {
      name: x.name,
      infoName: x.infoName || x.name,
      embeddedNames: [...(x.embeddedNames || [])],
      activeChildren: [...(x.activeChildren || [])],
      managedChildren: (x.managedChildren || []).map((child) => ({ ...child })),
      disabledChildren: (x.disabledChildren || []).map((child) => ({ ...child })),
      managed: Boolean(x.managed),
      fullyManaged: Boolean(x.fullyManaged),
      blockedBy: [...(x.blockedBy || [])],
      sources: display ? display.sources : x.sources,
      qualities: { ...(display ? display.qualities : (x.qualities || {})) },
      hash: x.hash,
      importedAt: x.importedAt,
      origin: x.origin || '',
      subscription: x.subscription || '',
      multiBackend: Boolean(x.multiBackend),
      backendCount: Number(x.backendCount) || 0,
      backendGroups: Number(x.backendGroups) || 0,
      rank: i + 1,
    };
  });
}

/** 给控制台健康检查使用的内部运行器；不通过插件入口暴露 */
export async function getLoadedSources() {
  const scripts = await readyScripts();
  return scripts.map((entry) => {
    const display = entry.managed ? collectManagedSources(entry) : null;
    return {
      name: entry.name,
      infoName: entry.infoName || entry.name,
      embeddedNames: [...(entry.embeddedNames || [])],
      activeChildren: [...(entry.activeChildren || [])],
      managedChildren: (entry.managedChildren || []).map((child) => ({ ...child })),
      disabledChildren: (entry.disabledChildren || []).map((child) => ({ ...child })),
      managed: Boolean(entry.managed),
      fullyManaged: Boolean(entry.fullyManaged),
      blockedBy: [...(entry.blockedBy || [])],
      sources: display ? display.sources : [...entry.sources],
      qualities: { ...(display ? display.qualities : entry.qualities) },
      hash: entry.hash,
      origin: entry.origin || '',
      subscription: entry.subscription || '',
      multiBackend: Boolean(entry.multiBackend),
      backendCount: Number(entry.backendCount) || 0,
      backendGroups: Number(entry.backendGroups) || 0,
      logCount() {
        return Array.isArray(entry.consoleLogs) ? entry.consoleLogs.length : 0;
      },
      recentLogs(since = 0) {
        if (!Array.isArray(entry.consoleLogs)) return [];
        return entry.consoleLogs.slice(Math.max(0, Number(since) || 0));
      },
      request(source, requestedQuality, musicInfo) {
        if (entry.managed) {
          return Promise.reject(new Error('内嵌子源已由独立音源托管，不会重复调用'));
        }
        if (entry.blockedBy && entry.blockedBy.length > 0) {
          return Promise.reject(new Error('内嵌子源「' + entry.blockedBy.join('、') + '」已禁用，已自动跳过'));
        }
        const type = pickQuality(entry.qualities?.[source], requestedQuality);
        return Promise.resolve()
          .then(() => entry.handler({
            action: 'musicUrl',
            source,
            info: { type, musicInfo },
          }))
          .then((url) => ({ url, type: effectiveSourceType(type, url) }));
      },
    };
  });
}

export function removeScript(name) {
  syncFromDisk();
  const key = String(name || '').trim();
  const hadLoaded = dropLoaded(key);
  const hadPreserved = preservedScripts.delete(key);
  if (!hadLoaded && !hadPreserved) fail('unavailable', t('找不到这个音源'));
  currentOrder = currentOrder.filter((item) => item !== key);
  persist();
}

export function clearScripts() {
  syncFromDisk();
  for (const key of [...loaded.keys()]) dropLoaded(key);
  preservedScripts = new Map();
  currentOrder = [];
  persist();
}

/**
 * 按控制台实测可用音源取址。
 * 指定模式：只尝试指定音源，不切其他音源；自动音质接受实际可达档位，固定档位不降级。
 * 自动模式：自动档按三档全通组（无损）→ 两档全通组（320k）→ 128k 组逐级尝试；
 * 固定档只走对应档位的可用音源，不降级。运行期失败只写日志并继续，不改 health.json。
 */
async function resolveFromScripts({ scripts, source, quality, mode = 'auto_best', musicInfo, notice = null, officialError = '' }) {
  let deadline = Date.now() + RESOLVE_BUDGET;
  const resolveStartedAt = Date.now();
  const expectedSec = Number(musicInfo && (musicInfo.duration || musicInfo.interval)) || 0;
  const health = readHealth();
  const requested = normalizeCoreQuality(quality) || 'flac';
  const modeKey = normalizeQualityMode(mode) || 'auto_best';
  const autoMode = modeKey === 'auto_best';
  let lastErrorText = '';
  let attempted = 0;
  let skipped = 0;
  const tried = new Set();

  const finishResolve = async (hit, note = '') => {
    console.warn('[luoxue] 取址完成：使用「' + hit.from + '」(' + qualityLabel(hit.type) + ')' +
      (note ? ' · ' + note : '') + '，总耗时 ' + (Date.now() - resolveStartedAt) + 'ms');
    await notifySourceHit(hit.from, source, notice, { actual: hit.type });
    return hit;
  };

  const attemptOne = async (entry, targetQuality, phaseNote = '', options = {}) => {
    const { script } = entry;
    const pickedType = entry.type;
    const sig = script.name + '\u0000' + pickedType;
    if (tried.has(sig)) return { status: 'duplicate' };
    const remaining = deadline - Date.now();
    if (remaining < 1000) return { status: 'budget' };
    tried.add(sig);
    attempted++;
    const startedAt = Date.now();
    const elapsedMs = () => (Date.now() - startedAt) + 'ms';
    const reqLabel = qualityLabel(targetQuality);
    const qNote = pickedType && pickedType !== targetQuality
      ? '请求 ' + reqLabel + ' → 取 ' + qualityLabel(pickedType)
      : reqLabel;
    console.warn('[luoxue] 顺序尝试「' + script.name + '」(' + source + ' · ' + qNote +
      (phaseNote ? ' · ' + phaseNote : '') + ')');
    let url;
    try {
      url = await withTimeout(
        Promise.resolve().then(() => script.handler({
          action: 'musicUrl',
          source,
          info: { type: pickedType, musicInfo },
        })),
        Math.min(TIMEOUT, remaining),
      );
    } catch (e) {
      const message = cleanErrorText(e);
      lastErrorText = message;
      console.warn('[luoxue] 「' + script.name + '」(' + source + ' ' + reqLabel + ') 取址失败（耗时 ' + elapsedMs() + '）: ' + message);
      return { status: 'failed' };
    }
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
      lastErrorText = '未返回播放地址';
      console.warn('[luoxue] 「' + script.name + '」(' + source + ' ' + reqLabel + ') 未返回地址（耗时 ' + elapsedMs() + '）');
      return { status: 'failed' };
    }
    const left = deadline - Date.now();
    if (left < 800) {
      lastErrorText = '取址超时';
      console.warn('[luoxue] 「' + script.name + '」(' + source + ' ' + reqLabel + ') 总预算不足，跳过试播（耗时 ' + elapsedMs() + '）');
      return { status: 'failed' };
    }
    const probe = await probePlaybackUrl(url, Math.min(PREFLIGHT_TIMEOUT, left), {
      durationSec: expectedSec,
      quality: targetQuality,
      claimedType: pickedType,
    });
    if (!probe.ok) {
      lastErrorText = probe.error;
      console.warn('[luoxue] 「' + script.name + '」(' + source + ' ' + reqLabel + ') 返回的播放地址不可用（耗时 ' + elapsedMs() + '）: ' +
        probe.error + '，尝试下一个音源');
      return { status: 'failed' };
    }
    const actualType = probe.actualType || effectiveSourceType(pickedType, url) || pickedType;
    const actualRank = qualityRank(actualType);
    const targetRank = qualityRank(targetQuality);
    const satisfies = probe.qualitySatisfied !== false &&
      (targetRank < 0 || (actualRank >= 0 && actualRank >= targetRank));
    const hit = { url, from: script.name, source, type: actualType };
    const actualLabel = probe.actualLabel || qualityLabel(actualType);
    if (satisfies || options.acceptBelow) {
      console.warn('[luoxue] 「' + script.name + '」命中 ' + source + ': ' +
        (musicInfo.name || '') + ' (id=' + (musicInfo.id || '') + ')' +
        '（耗时 ' + elapsedMs() + '，实测 ' + actualLabel +
        (probe.audioSeconds > 0 ? '，音频 ' + Math.round(probe.audioSeconds) + 's' : '') +
        (satisfies ? '' : '，自动音质接受该实际档位') + '）');
      return { status: 'hit', hit };
    }
    const note = probe.qualityReason || actualLabel;
    lastErrorText = note || reqLabel;
    console.warn('[luoxue] 「' + script.name + '」(' + source + ') 可播但未达 ' + reqLabel + '：' + note +
      '（耗时 ' + elapsedMs() + '），继续下一个音源');
    return { status: 'below' };
  };

  const selection = readSourceSelection();
  if (selection.mode === 'manual') {
    const candidates = scripts.filter((script) => script && !script.managed);
    const script = (selection.name
      ? candidates.find((item) => String(item.name || '').trim() === selection.name)
      : null) || candidates[0] || null;
    if (!script) {
      lastErrorText = '指定音源未加载';
      console.warn('[luoxue] 接入方式「指定」：没有已加载的指定音源');
      await notifyResolutionFailure(notice, lastErrorText || officialError);
      return null;
    }
    if (!Array.isArray(script.sources) || !script.sources.includes(source)) {
      lastErrorText = '指定音源「' + script.name + '」不支持平台 ' + platformLabel(source);
      console.warn('[luoxue] ' + lastErrorText);
      await notifyResolutionFailure(notice, lastErrorText || officialError);
      return null;
    }
    const supported = Array.isArray(script.qualities?.[source]) ? script.qualities[source] : [];
    const tierOrder = ['flac', '320k', '128k'];
    const attempts = autoMode
      ? tierOrder
          .filter((tier) => !supported.length || supported.some((value) => normalizeCoreQuality(value) === tier))
          .map((tier) => ({ tier, type: pickQuality(supported, tier) }))
      : [{ tier: requested, type: pickQuality(supported, requested) }];
    if (autoMode && !attempts.length) {
      for (const tier of tierOrder) attempts.push({ tier, type: tier });
    }
    if (autoMode) {
      deadline = Math.max(deadline, Date.now() + attempts.length * TIMEOUT);
    }
    const planLabel = autoMode
      ? '自动音质依次尝试 ' + attempts.map((step) => qualityLabel(step.tier)).join(' → ')
      : '固定档位 ' + qualityLabel(requested) + ' 不降级';
    console.warn('[luoxue] 接入方式「指定」：只尝试「' + script.name + '」(' + source + ' · ' + planLabel + ')');
    let lastAttempted = '';
    for (let index = 0; index < attempts.length; index++) {
      const step = attempts[index];
      const remaining = deadline - Date.now();
      if (remaining < 900) {
        console.warn('[luoxue] 指定音源「' + script.name + '」总预算不足，跳过 ' + qualityLabel(step.tier));
        break;
      }
      lastAttempted = qualityLabel(step.tier);
      const entry = { script, type: step.type, cap: { state: 'manual', usable: true, unknown: true } };
      const result = await attemptOne(entry, step.tier, '指定音源·' + qualityLabel(step.tier), {
        acceptBelow: autoMode,
      });
      if (result.status === 'hit') {
        return finishResolve(result.hit, '指定音源 · ' + qualityLabel(step.tier) +
          (step.tier !== result.hit.type ? ' → 实际 ' + qualityLabel(result.hit.type) : ''));
      }
      if (result.status === 'budget') {
        console.warn('[luoxue] 指定音源「' + script.name + '」总预算不足，跳过 ' + qualityLabel(step.tier));
        break;
      }
    }
    console.warn('[luoxue] 指定音源取址失败：尝试 ' + attempted + ' 次' +
      (lastAttempted ? '，最后一档 ' + lastAttempted : '') + '，耗时 ' +
      (Date.now() - resolveStartedAt) + 'ms' + (lastErrorText ? '，原因：' + lastErrorText : ''));
    await notifyResolutionFailure(notice, lastErrorText || officialError);
    return null;
  }

  if (autoMode) {
    const groups = buildAutoFallbackGroups(scripts, health, source);
    const baseSkipped = groups[groups.length - 1].skipped || [];
    skipped = baseSkipped.length;
    for (const item of baseSkipped) {
      console.warn('[luoxue] 路由表跳过「' + item.name + '」(' + source + ' 128k): ' + item.reason);
    }
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      if (!group.entries.length) {
        console.warn('[luoxue] 自动回落：' + group.label + '为空，继续下一组');
        continue;
      }
      console.warn('[luoxue] 自动回落：' + group.label + '（' + source + ' · ' + qualityLabel(group.tier) +
        '，按' + qualityLabel(group.tier) + '评分次序）：可尝试 ' + group.entries.length + ' 个（' +
        group.entries.map((entry) => entry.script.name).join(' → ') + '）');
      for (const entry of group.entries) {
        if (deadline - Date.now() < 1000) break;
        if (tried.has(entry.script.name + '\u0000' + entry.type)) continue;
        const result = await attemptOne(entry, group.tier, group.label + '·' + qualityLabel(group.tier));
        if (result.status === 'hit') return finishResolve(result.hit, group.label + '·' + qualityLabel(group.tier));
      }
      if (deadline - Date.now() < 1000) break;
      console.warn('[luoxue] 自动回落：' + group.label + '未命中' + (i + 1 < groups.length ? '，继续下一组' : ''));
    }
    console.warn('[luoxue] 自动回落全部失败：尝试 ' + attempted + ' 个，三档全通组 ' + groups[0].entries.length +
      ' 个，两档全通组 ' + groups[1].entries.length + ' 个，128k 路由组 ' + groups[2].entries.length +
      ' 个，耗时 ' + (Date.now() - resolveStartedAt) + 'ms');
    await notifyResolutionFailure(notice, lastErrorText || officialError);
    return null;
  }

  const plan = collectSequentialCandidates(scripts, health, source, requested);
  skipped = plan.skipped.length;
  for (const item of plan.skipped) {
    console.warn('[luoxue] 路由表跳过「' + item.name + '」(' + source + ' ' + qualityLabel(requested) + '): ' + item.reason);
  }
  console.warn('[luoxue] 固定档位取址开始：' + source + ' ' + qualityLabel(requested) + ' 不降级，按优先级可尝试 ' +
    plan.runnable.length + ' 个' + (plan.runnable.length ? '（' + plan.runnable.map((entry) => entry.script.name).join(' → ') + '）' : ''));
  for (const entry of plan.runnable) {
    if (deadline - Date.now() < 1000) break;
    if (tried.has(entry.script.name + '\u0000' + entry.type)) continue;
    const result = await attemptOne(entry, requested, '固定 ' + qualityLabel(requested) + ' 不降级');
    if (result.status === 'hit') {
      return finishResolve(result.hit, '固定 ' + qualityLabel(requested) + ' 不降级');
    }
  }
  console.warn('[luoxue] 路由表取址全部失败：尝试 ' + attempted + ' 个，路由表跳过 ' + skipped + ' 个，耗时 ' +
    (Date.now() - resolveStartedAt) + 'ms（固定档位 ' + qualityLabel(requested) + '，不降级）');
  await notifyResolutionFailure(notice, lastErrorText || officialError);
  return null;
}

/**
 * 直接用平台 ID 取地址（跳过 findId）。
 * 用于「当前平台有这首歌的 ID，但取不到播放地址」的场景，
 * 比如 QQ 里要会员，但第三方音源支持 wy/tx 平台，可以直接拿官方 ID 去要地址。
 * @returns {Promise<{url: string, from: string, source: string} | null>}
 */
export async function resolveUrlWithId({ musicInfo, source, quality = "320k", mode = 'auto_best', notice = null, officialError = '' }) {
  const scripts = await readyScripts();
  if (!scripts.length) return null;
  if (notice && notice.trackId != null && await noticeIsLive(notice)) {
    pendingHits.delete(String(notice.trackId));
  }
  return resolveFromScripts({ scripts, source, quality, mode, musicInfo, notice, officialError });
}

export async function resolveUrl({ title, artist, duration, quality = '320k' }) {
  const scripts = await readyScripts();
  if (!scripts.length) return null;
  // 脚本的 musicUrl 要的是平台自己的歌曲 ID，不是歌名。
  // 所以先按歌名去各平台搜出最匹配的 ID，再按「脚本支持哪个平台」逐个试。
  const found = await findId({ title, artist, duration, sources: ['kw', 'kg', 'tx'] }).catch(() => null);
  if (!found) {
    console.warn('[luoxue] 没搜到匹配的歌曲 ID，跳过: ' + title);
    return null;
  }
  const source = found.source;
  const musicInfo = {
    name: found.item.title || title,
    singer: found.item.artist || artist,
    title: found.item.title || title,
    artist: found.item.artist || artist,
    interval: found.item.duration || duration,
    duration: found.item.duration || duration,
    songmid: found.item.songmid || found.item.id,
    hash: found.item.FileHash || found.item.id,
    FileHash: found.item.FileHash || found.item.id,
    HQFileHash: found.item.HQFileHash || '',
    SQFileHash: found.item.SQFileHash || '',
    rid: found.item.id,
    id: found.item.id,
    musicId: found.item.id,
    source,
  };
  return resolveFromScripts({ scripts, source, quality, musicInfo });
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('音源取址超时'));
    }, ms);
    Promise.resolve(promise).then(
      (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
