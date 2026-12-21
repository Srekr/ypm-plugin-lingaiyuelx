import { QUALITY_MODES, normalizeQualityMode } from './audio-probe.js';

// 两个音源的 storage 键会撞车（都用 account / sessionEpoch），按前缀隔离。
// 宿主只给一个全局 host，所以每个 provider 拿自己的作用域访问器。
const PREFIX = 'p:';

export function scoped(provider) {
  const key = (name) => PREFIX + provider + ':' + name;
  return {
    get: (name) => host.storage.get(key(name)),
    set: (name, value) => host.storage.set(key(name), value),
    remove: (name) => host.storage.remove(key(name)),
  };
}

/** 设置项也按 provider 分开，避免两个音质设置互相覆盖。
 *  只传一个参数时当作完整键名——历史上音质设置就是这么读的，
 *  传成 setting('qq:quality') 会被拼成 qq:quality:undefined 并静默读空。 */
/** 音质模式：两个自动策略档 + 三个固定档位 */
export const QUALITY_LEVELS = QUALITY_MODES;

/** 音质：插件设置面板的全局项优先，其次控制台按平台存的项，都没有就用自动最佳音质 */
export function qualityOf(provider) {
  return normalizeQualityMode(setting('quality'))
    || (provider ? normalizeQualityMode(setting(provider, 'quality')) : '')
    || 'auto_best';
}

export function setting(provider, name) {
  const key = name === undefined ? String(provider) : provider + ':' + name;
  return typeof host.setting === 'function' ? host.setting(key) : '';
}
