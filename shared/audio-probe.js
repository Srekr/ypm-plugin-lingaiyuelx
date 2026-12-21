// 播放地址校验：识别试听/截断片段。插件（QuickJS）与控制台（Node）共用，不依赖宿主 API。

export const QUALITY_ORDER = ['128k', '192k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master'];
export const QUALITY_RANK = {
  '128k': 0,
  '192k': 1,
  '320k': 2,
  flac: 3,
  flac24bit: 3,
  hires: 3,
  atmos: 5,
  atmos_plus: 6,
  master: 7,
  jymaster: 7,
  sky: 7,
  jyeffect: 7,
};
export const QUALITY_LABEL = {
  '128k': '128k',
  '192k': '192k',
  '320k': '320k',
  flac: '无损',
  flac24bit: '无损',
  hires: '无损',
  atmos: 'Atmos',
  atmos_plus: 'Atmos+',
  master: 'Master',
  jymaster: 'Master',
  sky: 'Sky',
  jyeffect: 'Effect',
  low: '低码率',
};
/** 控制台逐档评估与播放器回落实际会请求的三个核心音质档位（Hi-Res 与 FLAC 统一归纳为无损） */
export const CORE_QUALITIES = ['128k', '320k', 'flac'];
/** 音质设置模式：自动档按分组路由回落，其余为固定档位 */
export const QUALITY_MODES = ['auto_best', 'lossless', 'high', 'standard'];
export function normalizeQualityMode(value) {
  const key = String(value ?? '').trim().toLowerCase();
  if (['auto_best', 'auto', 'best', 'hires', 'auto_available', 'available', 'fallback', 'auto_fallback'].includes(key)) return 'auto_best';
  if (['lossless', 'flac', 'flac24bit', 'lossless_flac'].includes(key)) return 'lossless';
  if (['high', '320k', 'exhigh'].includes(key)) return 'high';
  if (['standard', '128k'].includes(key)) return 'standard';
  return '';
}
/** 把任意历史档位/模式名归一为核心档位：无损（含 Hi-Res）、320k、128k */
export function normalizeCoreQuality(value) {
  const key = String(value ?? '').trim().toLowerCase();
  if (['flac', 'flac24bit', 'hires', 'lossless', 'atmos', 'atmos_plus', 'master', 'jymaster', 'sky', 'jyeffect'].includes(key)) return 'flac';
  if (['320k', 'high', 'exhigh'].includes(key)) return '320k';
  if (['128k', 'standard'].includes(key)) return '128k';
  const mode = normalizeQualityMode(key);
  if (mode === 'auto_best' || mode === 'lossless') return 'flac';
  if (mode === 'high') return '320k';
  if (mode === 'standard') return '128k';
  return '';
}
export function qualityModeBand(mode) {
  const value = normalizeQualityMode(mode) || 'auto_best';
  if (value === 'auto_best' || value === 'lossless') return 'flac';
  if (value === 'high') return '320k';
  return '128k';
}
export function qualityModeTiers(mode) {
  const value = normalizeQualityMode(mode) || 'auto_best';
  if (value === 'auto_best') return ['flac', '320k', '128k'];
  return [qualityModeBand(value)];
}
export function qualityModeAuto(mode) {
  const value = normalizeQualityMode(mode) || 'auto_best';
  return value === 'auto_best';
}
/** 有损格式按实测平均码率归档的下限（kbps） */
const LOSSY_BITRATE_THRESHOLDS = { '320k': 280, '192k': 160, '128k': 96 };

export function qualityRank(value) {
  const key = String(value || '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(QUALITY_RANK, key) ? QUALITY_RANK[key] : -1;
}

export function qualityLabel(value) {
  const key = String(value || '').toLowerCase();
  return QUALITY_LABEL[key] || String(value || '');
}

function readU16(bytes, at) {
  return (bytes[at] << 8) | bytes[at + 1];
}

function readU32(bytes, at) {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function asciiAt(bytes, at, length) {
  if (at < 0 || at + length > bytes.length) return '';
  let out = '';
  for (let i = at; i < at + length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

function queryParams(search) {
  const out = [];
  const text = String(search || '').replace(/^\?/, '');
  if (!text) return out;
  for (const part of text.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rawKey = eq >= 0 ? part.slice(0, eq) : part;
    const rawValue = eq >= 0 ? part.slice(eq + 1) : '';
    let key = rawKey;
    let value = rawValue;
    try { key = decodeURIComponent(rawKey.replace(/\+/g, ' ')); } catch (_) { /* 保留原值 */ }
    try { value = decodeURIComponent(rawValue.replace(/\+/g, ' ')); } catch (_) { /* 保留原值 */ }
    out.push([key, value]);
  }
  return out;
}

const TRIAL_QUERY_KEY = /^(?:trial|preview|audition|is_try|isTry|free_trial|freeTrial|try)$/i;
const TRIAL_QUERY_TRUE = /^(?:1|true|yes|on)$/i;

export function detectTrialUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let pathname = '';
  let search = '';
  try {
    const parsed = new URL(raw);
    pathname = parsed.pathname || '';
    search = parsed.search || '';
  } catch (_) {
    const noHash = raw.split('#')[0];
    const q = noHash.indexOf('?');
    pathname = q >= 0 ? noHash.slice(0, q) : noHash;
    search = q >= 0 ? noHash.slice(q) : '';
  }
  try { pathname = decodeURIComponent(pathname); } catch (_) { /* 保留原值 */ }
  const base = (pathname.split('/').filter(Boolean).pop() || '').toLowerCase();
  if (/^rs02[0-9a-z]*\.(?:mp3|m4a|flac|aac|ogg)$/.test(base)) return 'QQ 试听铃声（RS02）';
  if (/(?:^|[_\-.])30s?\.(?:mp3|m4a|flac|aac|ogg)$/.test(base) ||
      /(?:^|[_\-.])short\.(?:mp3|m4a|flac|aac|ogg)$/.test(base)) return '30 秒试听文件';
  if (/(?:^|[_\-.])(?:preview|trial|audition|free[_-]?trial|试听)(?:[_\-.]|$)/.test(base)) return '试听文件名';
  if (/(?:^|\/)(?:preview|trial|audition|free[_-]?trial|试听)(?:\/|$)/.test(pathname)) return '试听路径';
  for (const pair of queryParams(search)) {
    const key = pair[0];
    const val = pair[1];
    if (/^fromtag$/i.test(key) && /(?:preview|trial|audition|try)/i.test(val)) {
      return '试听来源标记（fromtag=' + val + '）';
    }
    if (TRIAL_QUERY_KEY.test(key) && TRIAL_QUERY_TRUE.test(val)) {
      return '试听参数（' + key + '=' + val + '）';
    }
    if (/^(?:trybegin|tryend)$/i.test(key)) return '试听参数（' + key + '）';
  }
  return '';
}

function id3Info(bytes) {
  if (bytes.length < 10 || asciiAt(bytes, 0, 3) !== 'ID3') return null;
  const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) |
    ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
  const footer = (bytes[5] & 0x10) ? 10 : 0;
  return { size, end: 10 + size + footer };
}

function parseFlacStreamInfo(bytes, at) {
  let pos = at + 4;
  while (pos + 4 <= bytes.length) {
    const header = bytes[pos];
    const type = header & 0x7f;
    const last = (header & 0x80) !== 0;
    const length = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    if (type === 0) {
      if (length < 34 || pos + 4 + 18 > bytes.length) return null;
      const p = pos + 4;
      const sampleRate = (bytes[p + 10] << 12) | (bytes[p + 11] << 4) | (bytes[p + 12] >> 4);
      const channels = ((bytes[p + 12] >> 1) & 7) + 1;
      const bitsPerSample = (((bytes[p + 12] & 1) << 4) | (bytes[p + 13] >> 4)) + 1;
      const totalSamples = (bytes[p + 13] & 0x0f) * 4294967296 + readU32(bytes, p + 14);
      return {
        sampleRate,
        channels,
        bitsPerSample,
        totalSamples,
        seconds: sampleRate > 0 && totalSamples > 0 ? totalSamples / sampleRate : 0,
      };
    }
    pos += 4 + length;
    if (last) break;
  }
  return null;
}

function parseFlacDuration(bytes, at) {
  const info = parseFlacStreamInfo(bytes, at);
  return info && info.seconds > 0 ? info.seconds : 0;
}

function parseMp4Duration(bytes) {
  const limit = bytes.length - 24;
  for (let i = 4; i <= limit; i++) {
    if (bytes[i] !== 0x6d || bytes[i + 1] !== 0x76 || bytes[i + 2] !== 0x68 || bytes[i + 3] !== 0x64) continue;
    const version = bytes[i + 4];
    if (version === 0) {
      const timescale = readU32(bytes, i + 16);
      const duration = readU32(bytes, i + 20);
      if (timescale > 0 && duration > 0) return duration / timescale;
    } else if (version === 1 && i + 36 <= bytes.length) {
      const timescale = readU32(bytes, i + 24);
      const hi = readU32(bytes, i + 28);
      const lo = readU32(bytes, i + 32);
      const duration = hi * 4294967296 + lo;
      if (timescale > 0 && duration > 0) return duration / timescale;
    }
  }
  return 0;
}

function parseWavDuration(bytes) {
  let pos = 12;
  let byteRate = 0;
  let dataSize = 0;
  while (pos + 8 <= bytes.length) {
    const id = asciiAt(bytes, pos, 4);
    const size = readU32(bytes, pos + 4);
    if (id === 'fmt ' && pos + 20 <= bytes.length) byteRate = readU32(bytes, pos + 16);
    else if (id === 'data') {
      dataSize = size;
      break;
    }
    pos += 8 + size + (size & 1);
  }
  if (!byteRate || byteRate > 2000000) return 0;
  return dataSize > 0 ? dataSize / byteRate : 0;
}

const MP3_BITRATES = {
  v1l1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0],
  v1l2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0],
  v1l3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0],
  v2l1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0],
  v2l2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
  v2l3: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
};

function mp3Bitrate(version, layer, index) {
  const prefix = version === 3 ? 'v1' : 'v2';
  const suffix = layer === 3 ? 'l1' : layer === 2 ? 'l2' : 'l3';
  const table = MP3_BITRATES[prefix + suffix] || [];
  return table[index] || 0;
}

function parseMp3Info(bytes, totalBytes) {
  const empty = { seconds: 0, exact: false, bitrate: 0, sampleRate: 0, version: 0, layer: 0 };
  let offset = 0;
  const id3 = id3Info(bytes);
  if (id3) {
    offset = id3.end;
    if (offset + 4 > bytes.length) return empty;
  }
  const limit = Math.min(bytes.length - 4, offset + 16384);
  let frame = -1;
  for (let i = offset; i <= limit; i++) {
    if (bytes[i] !== 0xff || (bytes[i + 1] & 0xe0) !== 0xe0) continue;
    const version = (bytes[i + 1] >> 3) & 3;
    const layer = (bytes[i + 1] >> 1) & 3;
    const br = (bytes[i + 2] >> 4) & 15;
    const sr = (bytes[i + 2] >> 2) & 3;
    if (version === 1 || layer === 0 || br === 0 || br === 15 || sr === 3) continue;
    frame = i;
    break;
  }
  if (frame < 0 || frame + 4 > bytes.length) return empty;
  const version = (bytes[frame + 1] >> 3) & 3;
  const layer = (bytes[frame + 1] >> 1) & 3;
  const brIndex = (bytes[frame + 2] >> 4) & 15;
  const srIndex = (bytes[frame + 2] >> 2) & 3;
  const channelMode = (bytes[frame + 3] >> 6) & 3;
  const rateTable = version === 3 ? [44100, 48000, 32000] : version === 2 ? [22050, 24000, 16000] : [11025, 12000, 8000];
  const sampleRate = rateTable[srIndex] || 0;
  const bitrate = mp3Bitrate(version, layer, brIndex) * 1000;
  if (!sampleRate || !bitrate) return empty;
  const base = { bitrate, sampleRate, version, layer };
  const samplesPerFrame = layer === 3 ? 384 : (layer === 2 ? 1152 : (version === 3 ? 1152 : 576));
  if (layer === 1) {
    const side = version === 3 ? (channelMode === 3 ? 17 : 32) : (channelMode === 3 ? 9 : 17);
    const x = frame + 4 + side;
    if (x + 16 <= bytes.length) {
      const tag = asciiAt(bytes, x, 4);
      if (tag === 'Xing' || tag === 'Info') {
        const flags = readU32(bytes, x + 4);
        if (flags & 1) {
          const frames = readU32(bytes, x + 8);
          if (frames > 0 && frames < 2000000) {
            return { ...base, seconds: frames * samplesPerFrame / sampleRate, exact: true };
          }
        }
      }
    }
  }
  if (Number.isFinite(totalBytes) && totalBytes > offset + 128) {
    const seconds = (totalBytes - offset - 128) * 8 / bitrate;
    if (seconds > 0) return { ...base, seconds, exact: false };
  }
  return empty;
}

function parseMp3Duration(bytes, totalBytes) {
  const info = parseMp3Info(bytes, totalBytes);
  return { seconds: info.seconds, exact: info.exact };
}

export function parseAudioDuration(bytes, totalBytes = NaN) {
  const empty = { seconds: 0, exact: false };
  if (!bytes || bytes.length < 12) return empty;
  let flacAt = -1;
  if (asciiAt(bytes, 0, 4) === 'fLaC') flacAt = 0;
  else if (asciiAt(bytes, 0, 3) === 'ID3') {
    const id3 = id3Info(bytes);
    if (id3 && asciiAt(bytes, id3.end, 4) === 'fLaC') flacAt = id3.end;
  }
  if (flacAt >= 0) {
    const seconds = parseFlacDuration(bytes, flacAt);
    if (seconds > 0) return { seconds, exact: true };
  }
  if (asciiAt(bytes, 4, 4) === 'ftyp') {
    const seconds = parseMp4Duration(bytes);
    if (seconds > 0) return { seconds, exact: true };
  }
  if (asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 4) === 'WAVE') {
    const seconds = parseWavDuration(bytes);
    if (seconds > 0) return { seconds, exact: true };
  }
  const mp3 = parseMp3Duration(bytes, totalBytes);
  if (mp3.seconds > 0) return mp3;
  return empty;
}

function parseWavInfo(bytes) {
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const id = asciiAt(bytes, pos, 4);
    const size = readU32(bytes, pos + 4);
    if (id === 'fmt ' && pos + 24 <= bytes.length) {
      return {
        format: readU16(bytes, pos + 8),
        channels: readU16(bytes, pos + 10),
        sampleRate: readU32(bytes, pos + 12),
        bitsPerSample: readU16(bytes, pos + 22),
      };
    }
    if (size > bytes.length) break;
    pos += 8 + size + (size & 1);
  }
  return null;
}

/** 按真实字节头解析容器与音频参数；不信任脚本或 Content-Type 自称的音质。 */
export function inspectAudio(bytes, totalBytes = NaN) {
  const info = {
    container: 'unknown',
    codec: '',
    lossless: false,
    bitsPerSample: 0,
    sampleRate: 0,
    channels: 0,
    audioSeconds: 0,
    exact: false,
    avgKbps: 0,
    headerKbps: 0,
  };
  if (!bytes || bytes.length < 12) return info;
  const parsed = parseAudioDuration(bytes, totalBytes);
  info.audioSeconds = parsed.seconds || 0;
  info.exact = Boolean(parsed.exact);

  let flacAt = -1;
  if (asciiAt(bytes, 0, 4) === 'fLaC') flacAt = 0;
  else if (asciiAt(bytes, 0, 3) === 'ID3') {
    const id3 = id3Info(bytes);
    if (id3 && asciiAt(bytes, id3.end, 4) === 'fLaC') flacAt = id3.end;
  }
  if (flacAt >= 0) {
    const stream = parseFlacStreamInfo(bytes, flacAt);
    info.container = 'flac';
    info.codec = 'flac';
    info.lossless = Boolean(stream);
    if (stream) {
      info.bitsPerSample = stream.bitsPerSample;
      info.sampleRate = stream.sampleRate;
      info.channels = stream.channels;
      if (!info.audioSeconds && stream.seconds > 0) {
        info.audioSeconds = stream.seconds;
        info.exact = true;
      }
    }
  } else if (asciiAt(bytes, 4, 4) === 'ftyp') {
    info.container = 'mp4';
    info.codec = 'mp4';
  } else if (asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 4) === 'WAVE') {
    info.container = 'wav';
    info.codec = 'pcm';
    info.lossless = true;
    const wav = parseWavInfo(bytes);
    if (wav) {
      info.bitsPerSample = wav.bitsPerSample;
      info.sampleRate = wav.sampleRate;
      info.channels = wav.channels;
    }
  } else if (asciiAt(bytes, 0, 4) === 'OggS') {
    info.container = 'ogg';
    info.codec = 'ogg';
  } else {
    const mp3 = parseMp3Info(bytes, totalBytes);
    if (mp3.seconds > 0 && mp3.bitrate > 0) {
      info.container = 'mp3';
      info.codec = 'mp3';
      info.sampleRate = mp3.sampleRate;
      info.headerKbps = Math.round(mp3.bitrate / 1000);
    }
  }
  const total = Number(totalBytes);
  if (info.audioSeconds > 0 && Number.isFinite(total) && total > 0) {
    info.avgKbps = Math.round((total * 8 / info.audioSeconds) / 1000);
  }
  return info;
}

function formatSampleRate(rate) {
  if (!rate) return '';
  if (rate % 1000 === 0) return (rate / 1000) + 'kHz';
  return (Math.round(rate / 100) / 10) + 'kHz';
}

/** 把实测字节映射为实际可达音质档位（有损按平均码率归档，无损按位深/采样率归档）。 */
export function actualQualityFromInfo(info) {
  if (!info) return '';
  if (info.container === 'flac' || info.container === 'wav') {
    if (!info.lossless) return '';
    if (info.bitsPerSample >= 24 && info.sampleRate >= 44100) return 'flac24bit';
    return 'flac';
  }
  const kbps = Number(info.avgKbps) || Number(info.headerKbps) || 0;
  if (kbps >= LOSSY_BITRATE_THRESHOLDS['320k']) return '320k';
  if (kbps >= LOSSY_BITRATE_THRESHOLDS['192k']) return '192k';
  if (kbps >= LOSSY_BITRATE_THRESHOLDS['128k']) return '128k';
  if (kbps > 0) return 'low';
  return '';
}

export function describeAudioQuality(info, actualType = '') {
  if (!info) return actualType ? qualityLabel(actualType) : '';
  const kbps = Number(info.avgKbps) || Number(info.headerKbps) || 0;
  if (info.container === 'flac' || info.container === 'wav') {
    const depth = info.bitsPerSample ? info.bitsPerSample + 'bit' : '';
    const rate = formatSampleRate(info.sampleRate);
    const parts = [depth, rate].filter(Boolean);
    const name = info.container === 'wav' ? 'WAV' : 'FLAC';
    return name + (parts.length ? ' ' + parts.join('/') : '') + (kbps > 0 ? '（约 ' + kbps + 'kbps）' : '');
  }
  const names = { mp3: 'MP3', mp4: 'M4A', ogg: 'OGG', unknown: '音频' };
  const name = names[info.container] || '音频';
  return name + (kbps > 0 ? ' 约 ' + kbps + 'kbps' : '');
}

/**
 * 判断一段真实音频字节是否达到请求档位。
 * ok 只表示“是完整可播音频”；satisfied 表示“实际格式/码率达标”。
 */
export function evaluateAudioQuality({ bytes, totalBytes = NaN, requestedQuality = '' } = {}) {
  const info = inspectAudio(bytes, totalBytes);
  const actualType = actualQualityFromInfo(info);
  const requested = String(requestedQuality || '').toLowerCase();
  const requestedRank = qualityRank(requested);
  const actualRank = qualityRank(actualType);
  const satisfied = requestedRank < 0
    ? true
    : (actualRank >= 0 && actualRank >= requestedRank);
  let reason = '';
  if (!satisfied) {
    if (!actualType) reason = '无法确认返回音频的格式或码率';
    else {
      reason = '实际为 ' + describeAudioQuality(info, actualType) +
        '，低于请求的 ' + qualityLabel(requested);
    }
  }
  return {
    ok: satisfied,
    satisfied,
    actualType,
    actualLabel: actualType ? describeAudioQuality(info, actualType) : '',
    requestedQuality: requested,
    requestedRank,
    actualRank,
    reason,
    info,
  };
}

export function formatAudioSize(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1048576) return (value / 1048576).toFixed(1) + ' MB';
  if (value >= 1024) return Math.round(value / 1024) + ' KB';
  return Math.round(value) + ' B';
}

export function evaluatePlaybackClip({ audio, totalBytes, durationSec } = {}) {
  const expected = Number(durationSec) || 0;
  const total = Number(totalBytes);
  const info = audio || {};
  const actual = Number(info.seconds) || 0;
  if (expected < 45) return '';
  if (info.exact && actual > 0 && actual < expected * 0.75 && expected - actual >= 12) {
    return '音频只有 ' + Math.round(actual) + ' 秒（歌曲约 ' + Math.round(expected) + ' 秒），是试听或截断片段';
  }
  if (expected >= 60 && Number.isFinite(total) && total > 0 && total < expected * 8000) {
    return '音频体积仅 ' + formatAudioSize(total) + '（歌曲约 ' + Math.round(expected) + ' 秒），疑似试听或截断片段';
  }
  return '';
}
