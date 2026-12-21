// 将插件运行期 console 输出同步写入 files/logs/diagnostics.log，
// 供控制台查看；宿主自带的诊断日志只在宿主内存，插件无法直接读取。
const LOG_FILE = 'logs/diagnostics.log';
const MAX_CHARS = 256 * 1024;
const MAX_MESSAGE = 16 * 1024;
const FLUSH_DELAY_MS = 250;
const hostApi = typeof host !== 'undefined' ? host : (globalThis.host || null);
const isConsoleRuntime = Boolean(hostApi && hostApi.__console === true);
const live = { pending: '', timer: null };

function filesApi() {
  return hostApi && hostApi.files &&
    typeof hostApi.files.readText === 'function' &&
    typeof hostApi.files.write === 'function'
    ? hostApi.files
    : null;
}

function pad(value, width = 2) {
  let text = String(value);
  while (text.length < width) text = '0' + text;
  return text;
}

function stamp() {
  const now = new Date();
  return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + ' ' +
    pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds()) + '.' +
    pad(now.getMilliseconds(), 3);
}

function formatArg(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack || (value.name + ': ' + value.message);
  if (value && typeof value === 'object') {
    if (typeof value.stack === 'string' && value.stack) return value.stack;
    try {
      const text = JSON.stringify(value);
      if (text !== undefined) return text;
    } catch (_) { /* 循环对象改用 String */ }
  }
  return String(value);
}

function flush(force = false) {
  if (!force && !live.pending) return;
  const files = filesApi();
  if (!files) {
    live.pending = '';
    return;
  }
  const chunk = live.pending;
  live.pending = '';
  if (!chunk) return;
  try {
    const previous = files.readText(LOG_FILE) || '';
    let next = previous + chunk;
    if (next.length > MAX_CHARS) {
      next = next.slice(next.length - MAX_CHARS);
      const firstBreak = next.indexOf('\n');
      if (firstBreak >= 0 && firstBreak < 240) next = next.slice(firstBreak + 1);
    }
    files.write(LOG_FILE, next);
  } catch (_) { /* 日志落盘失败不影响插件 */ }
}

function scheduleFlush(immediate = false) {
  if (immediate) {
    if (live.timer != null) {
      try { clearTimeout(live.timer); } catch (_) { /* 忽略 */ }
      live.timer = null;
    }
    flush(true);
    return;
  }
  if (live.timer != null) return;
  live.timer = setTimeout(() => {
    live.timer = null;
    flush(true);
  }, FLUSH_DELAY_MS);
}

function appendEntry(prefix, message, detail = '') {
  let body = String(message == null ? '' : message).slice(0, MAX_MESSAGE);
  let extra = String(detail == null ? '' : detail).slice(0, MAX_MESSAGE);
  if (!body && !extra) body = '';
  let out = '[' + stamp() + '] ' + prefix + '\n';
  const writeBody = (text) => {
    const normalized = String(text || '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    if (!normalized) return;
    for (const line of normalized.split('\n')) out += (line ? '  ' + line : '') + '\n';
  };
  writeBody(body);
  if (extra && extra !== body) writeBody(extra);
  live.pending += out;
  scheduleFlush(live.pending.length >= 64 * 1024);
}

export function markDiagnostic(event, message = '', detail = '') {
  if (isConsoleRuntime) return;
  appendEntry('lifecycle/' + String(event || 'event'), message, detail);
}

if (!isConsoleRuntime && typeof globalThis.console === 'object' && globalThis.console) {
  const native = globalThis.console;
  const wrap = (level) => {
    const original = typeof native[level] === 'function' ? native[level] : null;
    return (...args) => {
      try {
        const text = args.map(formatArg).join(' ');
        appendEntry('console/' + level, text);
      } catch (_) { /* 采集失败不影响原生输出 */ }
      if (original) {
        try { original.apply(native, args); } catch (_) { /* 忽略宿主 console 异常 */ }
      }
    };
  };
  try {
    globalThis.console = {
      log: wrap('log'),
      info: wrap('info'),
      warn: wrap('warn'),
      error: wrap('error'),
      debug: wrap('debug'),
    };
  } catch (_) { /* 宿主拒绝替换 console 时仍保留原输出 */ }
}
