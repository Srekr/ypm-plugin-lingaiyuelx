#!/usr/bin/env node
// 终端日志查看器：合并跟踪插件诊断日志与过滤后的宿主 app.log。
// 由 console/server.mjs 在目标平台的终端窗口中启动，也可手动运行：
//   node console/logtail.mjs --diag <diagnostics.log> --host <app.log>
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';

const TITLE = '小林音源增强版（含下载） · 终端日志';
const POLL_MS = 350;
const MAX_INITIAL_BYTES = 512 * 1024;
const MAX_CHUNK_BYTES = 1024 * 1024;
const DEFAULT_LINES = 200;
const DIAG_HEAD = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\]\s*(.*)$/;
const HOST_HEAD = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s*/;
const HOST_FILTER = /multisource|小林音源增强版（含下载）|\[luoxue\]|\[fallback\]|\[console\]|\[host\]|\[sources\]|\[tx\]/;

function argValue(flag) {
  const at = process.argv.indexOf(flag);
  return at > 0 && process.argv[at + 1] ? process.argv[at + 1] : '';
}

function parseTime(text) {
  const ms = Date.parse(String(text || '').replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : 0;
}

const diagArg = argValue('--diag');
const hostArg = argValue('--host');
if (!diagArg && !hostArg) {
  console.error('用法: node console/logtail.mjs --diag <diagnostics.log> --host <app.log> [--lines 200] [--once]');
  process.exit(2);
}

const diagFile = diagArg ? path.resolve(diagArg) : '';
const hostFile = hostArg ? path.resolve(hostArg) : '';
const tailLines = Math.max(1, Math.min(5000, Number(argValue('--lines')) || DEFAULT_LINES));
const once = process.argv.includes('--once');

process.title = TITLE;
process.stdout.on('error', () => process.exit(0));

function write(text) {
  if (!text) return;
  try {
    process.stdout.write(text);
  } catch (_) { /* 终端关闭时退出 */ }
}

function readBuffer(file, start, length) {
  const buffer = Buffer.alloc(Math.max(0, length));
  if (!buffer.length) return buffer;
  let fd = null;
  try {
    fd = openSync(file, 'r');
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, start + read);
      if (!n) break;
      read += n;
    }
    return buffer.subarray(0, read);
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch (_) { /* 忽略 */ }
    }
  }
}

function readInitialTail(file) {
  if (!file) return { exists: false, text: '', size: 0, end: 0, ino: 0 };
  let stat;
  try {
    stat = statSync(file);
  } catch (_) {
    return { exists: false, text: '', size: 0, end: 0, ino: 0 };
  }
  const size = stat.size;
  const start = Math.max(0, size - MAX_INITIAL_BYTES);
  const length = size - start;
  if (!length) return { exists: true, text: '', size, end: size, ino: stat.ino || 0 };
  let buffer = readBuffer(file, start, length);
  let consumed = length;
  if (!once) {
    // 实时模式只消费到最后一个完整换行，剩下的半行留给下一轮补齐。
    const lastBreak = buffer.lastIndexOf(0x0a);
    if (lastBreak < 0) {
      consumed = 0;
      buffer = buffer.subarray(0, 0);
    } else {
      consumed = lastBreak + 1;
      buffer = buffer.subarray(0, lastBreak + 1);
    }
  }
  let text = buffer.toString('utf8');
  if (start > 0) {
    const firstBreak = text.indexOf('\n');
    if (firstBreak >= 0) text = text.slice(firstBreak + 1);
  }
  return { exists: true, text, size, end: start + consumed, ino: stat.ino || 0 };
}

function diagEntries(text) {
  const lines = text.split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  const selected = lines.slice(-tailLines);
  const entries = [];
  for (const line of selected) {
    const match = DIAG_HEAD.exec(line);
    if (match) {
      entries.push({
        source: 'diag',
        time: parseTime(match[1]),
        head: '[' + match[1] + '] ' + match[2],
        lines: [],
      });
    } else if (entries.length) {
      entries[entries.length - 1].lines.push(line);
    } else if (line.trim()) {
      entries.push({ source: 'diag', time: 0, head: line, lines: [] });
    }
  }
  return entries;
}

function hostEntries(text) {
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line || !HOST_FILTER.test(line)) continue;
    const match = HOST_HEAD.exec(line);
    entries.push({ source: 'host', time: match ? parseTime(match[1]) : 0, text: line });
  }
  return entries.slice(-tailLines);
}

function formatEntry(entry) {
  if (!entry) return '';
  if (entry.source === 'diag') {
    let out = '[插件] ' + entry.head + '\n';
    for (const line of entry.lines || []) out += '       ' + line + '\n';
    return out;
  }
  return '[宿主] ' + entry.text + '\n';
}

function prefixDiagLine(line) {
  if (!line) return '';
  return (DIAG_HEAD.test(line) ? '[插件] ' : '       ') + line + '\n';
}

function prefixHostLine(line) {
  if (!line || !HOST_FILTER.test(line)) return '';
  return '[宿主] ' + line + '\n';
}

const diagInitial = readInitialTail(diagFile);
const hostInitial = readInitialTail(hostFile);

write(TITLE + '\n');
write('  插件诊断: ' + (diagFile || '（未指定）') + (diagFile && diagInitial.exists ? '' : '（尚未生成）') + '\n');
write('  宿主日志: ' + (hostFile || '（未指定）') + (hostFile && hostInitial.exists ? '（仅显示插件相关事件，已过滤 mygo / artwork）' : '（尚未生成）') + '\n');
write('  [插件] = 插件诊断输出；[宿主] = app.log 中与插件相关的事件\n');
write(once ? '  单次快照模式\n' : '  实时跟踪中，按 Ctrl+C 退出\n');
write('────────────────────────────────────────────────────────\n');

const initial = [
  ...diagEntries(diagInitial.text),
  ...hostEntries(hostInitial.text),
];
initial.sort((a, b) => (a.time || 0) - (b.time || 0));
for (const entry of initial) write(formatEntry(entry));

if (once) process.exit(0);

const state = {
  diag: {
    file: diagFile,
    kind: 'diag',
    seen: diagInitial.exists,
    offset: diagInitial.end,
    ino: diagInitial.ino,
    partial: '',
    decoder: new StringDecoder('utf8'),
  },
  host: {
    file: hostFile,
    kind: 'host',
    seen: hostInitial.exists,
    offset: hostInitial.end,
    ino: hostInitial.ino,
    partial: '',
    decoder: new StringDecoder('utf8'),
  },
};

function resetStream(stream) {
  stream.offset = 0;
  stream.partial = '';
  stream.decoder = new StringDecoder('utf8');
}

function consumeLines(stream, text) {
  stream.partial += text;
  const lines = stream.partial.split(/\r?\n/);
  stream.partial = lines.pop() || '';
  for (const line of lines) {
    write(stream.kind === 'diag' ? prefixDiagLine(line) : prefixHostLine(line));
  }
}

function pollStream(stream) {
  if (!stream.file) return;
  let stat;
  try {
    stat = statSync(stream.file);
  } catch (_) {
    if (stream.seen) {
      write('[提示] 等待日志文件：' + stream.file + '\n');
      stream.seen = false;
      stream.ino = 0;
      resetStream(stream);
    }
    return;
  }

  if (!stream.seen) {
    stream.seen = true;
    stream.ino = stat.ino || 0;
    stream.offset = Math.max(0, stat.size - MAX_INITIAL_BYTES);
    resetStream(stream);
    write('[提示] 已检测到日志文件：' + stream.file + '\n');
  }

  if (stat.size < stream.offset || (stream.ino && stat.ino && stream.ino !== stat.ino)) {
    stream.ino = stat.ino || 0;
    resetStream(stream);
    write('[提示] 日志已轮转，重新读取：' + stream.file + '\n');
  }

  if (stat.size <= stream.offset) return;
  if (stat.size - stream.offset > MAX_CHUNK_BYTES) {
    stream.offset = stat.size - MAX_CHUNK_BYTES;
    stream.partial = '';
    stream.decoder = new StringDecoder('utf8');
    write('[提示] 日志增长过快，仅显示最新部分：' + stream.file + '\n');
  }

  const length = stat.size - stream.offset;
  let buffer;
  try {
    buffer = readBuffer(stream.file, stream.offset, length);
  } catch (_) {
    return;
  }
  stream.offset += buffer.length;
  if (buffer.length) consumeLines(stream, stream.decoder.write(buffer));
}

const timer = setInterval(() => {
  pollStream(state.diag);
  pollStream(state.host);
}, POLL_MS);

function stop() {
  clearInterval(timer);
  write('\n');
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
