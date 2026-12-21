// 跨平台「打开终端窗口运行指定命令」。
//
// 控制台通过这里在各平台的原生终端中启动 console/logtail.mjs，
// 终端窗口同时跟踪插件 diagnostics.log 与过滤后的宿主 app.log。

export const LOG_TERMINAL_TITLE = '小林音源增强版（含下载） · 终端日志';

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function shQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function winQuote(value) {
  return '"' + String(value).replace(/"/g, '\\"') + '"';
}

function appleScriptString(value) {
  return '"' + String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n') + '"';
}

function normalizeOptions(options) {
  const opts = options || {};
  const argv = (Array.isArray(opts.argv) ? opts.argv : []).map(String);
  if (!argv.length) throw new Error('缺少要运行的命令');
  return {
    argv,
    title: String(opts.title || LOG_TERMINAL_TITLE),
    cwd: opts.cwd ? String(opts.cwd) : '',
  };
}

/**
 * 返回首选终端启动方案以及依次尝试的 fallback。
 * @param {'win32'|'darwin'|'linux'} platform
 * @param {{argv: string[], title?: string, cwd?: string}} options
 * @returns {{via: string, cmd: string, args: string[], cwd?: string, fallbacks?: {via: string, cmd: string, args: string[], cwd?: string}[]}}
 */
export function planTerminalWindow(platform, options) {
  const { argv, title, cwd } = normalizeOptions(options);
  const baseCwd = cwd ? { cwd } : {};

  if (platform === 'win32') {
    const psCommand = '$Host.UI.RawUI.WindowTitle = ' + psQuote(title) + '; & ' +
      argv.map(psQuote).join(' ');
    const viaCmdStart = (shell, via) => ({
      via,
      cmd: 'cmd.exe',
      args: ['/d', '/c', 'start', '', shell, '-NoLogo', '-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCommand],
      ...baseCwd,
    });
    return {
      ...viaCmdStart('powershell.exe', 'PowerShell'),
      fallbacks: [viaCmdStart('pwsh.exe', 'PowerShell (pwsh)')],
    };
  }

  const shellCommand = 'exec ' + argv.map(shQuote).join(' ');

  if (platform === 'darwin') {
    const terminalScript = [
      'tell application "Terminal"',
      '  activate',
      '  do script ' + appleScriptString(shellCommand),
      'end tell',
    ].join('\n');
    const itermScript = [
      'tell application "iTerm"',
      '  activate',
      '  create window with default profile command ' + appleScriptString(shellCommand),
      'end tell',
    ].join('\n');
    return {
      via: 'Terminal.app',
      cmd: 'osascript',
      args: ['-e', terminalScript],
      ...baseCwd,
      fallbacks: [
        { via: 'iTerm2', cmd: 'osascript', args: ['-e', itermScript], ...baseCwd },
      ],
    };
  }

  // Linux / 其他类 Unix：常见终端依次尝试，缺哪个（ENOENT）就换下一个。
  const terminals = [
    ['x-terminal-emulator', ['-e', ...argv]],
    ['gnome-terminal', ['--', ...argv]],
    ['kgx', ['--', ...argv]],
    ['konsole', ['-e', ...argv]],
    ['xfce4-terminal', ['-x', ...argv]],
    ['kitty', ['--title', title, ...argv]],
    ['alacritty', ['-e', ...argv]],
    ['wezterm', ['start', '--', ...argv]],
    ['foot', [...argv]],
    ['terminator', ['-x', ...argv]],
    ['xterm', ['-e', ...argv]],
    ['urxvt', ['-e', ...argv]],
  ];
  const plans = terminals.map(([cmd, args]) => ({ via: cmd, cmd, args, ...baseCwd }));
  return { ...plans[0], fallbacks: plans.slice(1) };
}

/** 找不到可用终端时，给用户可以手动粘贴执行的命令 */
export function manualCommand(platform, options) {
  const { argv } = normalizeOptions(options);
  return platform === 'win32'
    ? argv.map(winQuote).join(' ')
    : argv.map(shQuote).join(' ');
}
