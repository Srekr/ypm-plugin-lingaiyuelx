# 控制台

小林的音源扩展 · 本地管理控制台。

管理两个平台的账号、洛雪音源订阅与健康检查、音质与回落开关，并按歌曲逐源实测真实能力。宿主只有一个账号槽位，多账号只能在这里切。

## 随插件自动启动

插件加载时会用 `host.spawn` 拉起控制台，宿主退出时它跟着退出。**不需要手动开。**

- 插件侧：`shared/console-launcher.js`（模块加载即启动）
- 权限：`plugin.json` 的 `permissions.process`
- 目录：启动参数带上宿主的 `host.dir` / `host.dataDir`
- 生命周期：控制台盯宿主 pid（`--parent`，缺省用 `process.ppid`），父进程没了就退出

**必须安装 Node.js 18+**。本版不再提供播放器插件面板内的直接登录（按钮只负责打开控制台），账号登录、多账号切换与音源管理都由控制台负责；没装 Node 时控制台无法启动，也就无法完成登录和音源配置。

Windows 还需要在「设置 → 插件 → 小林的音源扩展」菜单开启「允许运行本机程序」。插件从其他来源替换或本地重装时，宿主可能清空这项授权；开启后要重新加载插件。

## 手动启动

```
Windows        双击 启动管理控制台.bat
macOS / Linux  sh 启动管理控制台.sh
或者            node server.mjs
```

然后访问 http://127.0.0.1:47800

## 跨平台

控制台优先使用宿主传入的真实插件目录和数据目录；手动启动时按插件所在目录布局推断，并兼容两代宿主目录：

| 系统 | YesPlayMusic 3.2.0（Go） | YesPlayMusic 3.0 / 3.1（Flutter） |
| --- | --- | --- |
| Windows | `%APPDATA%\YesPlayMusic-go` | `%APPDATA%\YesPlayMusic` |
| macOS | `~/Library/Application Support/YesPlayMusic-go` | `~/Library/Application Support/YesPlayMusic` |
| Linux | `$XDG_CONFIG_HOME/YesPlayMusic-go`（默认 `~/.config/YesPlayMusic-go`） | `$XDG_DATA_HOME/YesPlayMusic`（默认 `~/.local/share/YesPlayMusic`） |

插件目录在根目录的 `plugins/<id>`，数据目录在 `plugin-data/<id>`。目录名不再写死在启动逻辑里。

node 的位置也会依次尝试 PATH 和各平台常见安装路径（Homebrew、`/usr/bin`、`/snap/bin`）。

## 目录

```
server.mjs         HTTP 服务 + API
host-shim.mjs      在 Node 里模拟宿主的 host 全局
sources.mjs        订阅 liuyunss/LX-source、pdone/lx-music-source、dialen2/lx-music-source 与 Miao-moe/Lumen-Music-Source、平台×音质能力实测与音源评测任务
logcmd.mjs         跨平台终端启动方案（Windows PowerShell / macOS Terminal / Linux 常见终端）
logtail.mjs        终端日志跟踪器（合并 diagnostics.log 与过滤后的 app.log）
index.html         前端（单文件：音源管理 / 音源评测 / 账号与设置）
启动管理控制台.bat   Windows 手动启动
启动管理控制台.sh    macOS / Linux 手动启动
```

## 为什么需要 host-shim

控制台要复用插件里的登录、加密、洛雪音源运行时，这些都是 JS 模块，依赖宿主提供的 `host` 全局（`storage`、`crypto`、`signInPrompt` 等）。

`host-shim.mjs` 在 Node 里把这些补齐，然后直接 `import` 插件的模块：

```js
installHost({ dataDir, pluginDir, getSettings, onPrompt });
const login = await import(pathToFileURL(pluginDir + '/providers/qq/login.js'));
await login.signIn();   // 跑的是插件自己的代码
```

所以控制台和播放器用的是同一份逻辑，不会出现「控制台能登录、播放器不能」这种不一致。

Node shim 每次读写 `storage.json` 前会检查磁盘上的新版本，避免直接用旧内存副本覆盖宿主刚写入的数据；同时补齐了 `host.files`，洛雪脚本与排序通过 `plugin-data/multisource/files/luoxue/scripts.json` 跨进程同步。播放器里的 QuickJS 运行时仍会缓存自己的 storage / settings，所以在控制台登录或改完设置（含接入方式与指定音源）后，需要重新加载插件或重启 YesPlayMusic 才会同步到播放器；洛雪脚本的新增、删除与排序无需重载。

## 音源订阅与健康检查

- 内置四个订阅仓库：`liuyunss/LX-source`（`master` 分支 `README.md` 音源列表 + `SOURCE_STATUS` 每日检测表）、`pdone/lx-music-source`（`main` 分支 `README.md` 音源列表 + `health-status` 分支 `health-state.json` 每日检测结果）、`dialen2/lx-music-source`（`main` 分支直连主脚本 `lx-source.js`）与 `Miao-moe/Lumen-Music-Source`（`main` 分支直连主脚本 `lumen.js`）。前两个仓库每次同步只自动导入明确检测为「可用」的音源，`失效`、`异常` 或没有检测结果的条目会跳过；后两个官方仓库直接导入各自最新主脚本。
- 控制台还支持添加自定义仓库：输入 GitHub 仓库地址或 raw/jsDelivr `.js` 直链，可选分支、脚本路径与显示名称。仓库留空脚本路径时先用 GitHub tree 自动发现 `.js`，读取内容验证 `globalThis.lx` / `EVENT_NAMES` 后再作为音源导入；GitHub API 受限时回落 README 解析。自定义项保存在 `subscription.json.customRepos`，与内置仓库共用跨仓库去重与镜像下载；移除自定义项时会清理它导入的音源。
- 跨仓库按脚本 `@name` 去重，优先保留版本号更高的脚本（例如 `liuyunss` 快照中的旧 Dialen 会被官方仓库新版自动覆盖）；已有订阅项沿用原名称更新，手动导入的同源脚本不重复导入，用户移除的源继续受 `suppressed` 保护。旧版 v1 订阅配置自动迁移。每个下载地址自动附带 `fastly.jsdelivr.net` / `gcore.jsdelivr.net` / `testingcf.jsdelivr.net` 镜像、GitHub raw 与多个 `gh-proxy` 代理备用线路，README 与检测结果也按 CDN、raw 与代理依次重试。
- 控制台启动后自动同步订阅（之后每 6 小时）；自动同步只更新音源列表，**不自动执行健康检查**，也不会改写现有健康记录或路由表。健康检查仅在手动点击「同步并检查」「立即检查」「重新启用」或手动评测时运行，没有后台定时巡检。洛雪脚本自身在 `inited` 后挂载的后台 `setTimeout` 以及所有 `setInterval` 也会被沙箱拦截，只保留初始化阶段短定时器与请求处理期间的超时/重试定时器。
- 检查/评测的请求节拍与状态保护：同一音源相邻格间隔 300ms，多后端源 1.2 秒；平台之间 0.5 秒（多后端 1.5 秒），多后端源之间 1.5 秒。手动检查中单后端源以 2 并发跑，多后端聚合源放在单后端之后逐个串行执行，避免每个聚合源内部的多后端并发叠加。同一音源同一时刻只允许一条请求在跑；如果外层 5 秒超时但脚本仍在后台运行，会先等最多 3 秒让它自行收尾，仍未结束则该格记为取址超时并跳过下一次叠发，避免撞上源内限流/冷却。多后端源基础档 `128k` 失败时仍继续尝试 `320k / 无损`（仅超时或冷却才短路），避免只保留中高档的聚合源被误禁用。
- 每个音源按 `wy`（网易）/ `tx`（QQ）两个平台分别请求三个核心档位（`128k` / `320k` / `flac` 无损；FLAC、Hi-Res 与 `flac24bit` 统一归纳为无损）；每格默认用林俊杰《我对缘分小心翼翼》取址（QQ `001xu6nK47SZjH` / 网易云 `3353437817`），再对返回地址发 `Range: bytes=0-32767` 请求，验证返回 200/206、确实是音频字节且不是试听/截断片段；试听识别见下方「试听与截断片段拦截」。随后按真实字节判断实际档位：FLAC 读取 STREAMINFO 的位深/采样率作为实际格式详情（16bit/24bit 都归入无损档）；MP3/M4A 用 `Content-Range` 总长度与音频头时长计算平均码率归档（≥280kbps→`320k`、≥160→`192k`、≥96→`128k`，更低记 `low`），不信任脚本回报的 `type`。
- 能力格详情写入 `plugin-data/multisource/files/luoxue/health.json` 的 `sources[name].routes[platform].qualities[quality]`，区分 `ok`（✓ 实测达标）、`cooldown`（◷ 冷却中/限流/额度或次数用完）、`incapable`（✕ 实测格式/码率明确低于请求档位）、`unverified` / `timeout`（未证实）；历史 `near` 单元格仍兼容读取。冷却判定覆盖 429、限流、额度/次数用完、冷却提示以及星尘源这类限额源的无 URL 失败；冷却源不会被自动禁用，其可用档位仍保留在路由表，同时整源归入「冷却中」统计与筛选。单轮内某档触发冷却后，该源后续更高档位标记跳过，避免继续请求限额接口。基础档 `128k` 默认测试曲没有有效音频且非冷却时，该平台更高档位也标记跳过，不再耗时测试。
- 顶层 `routeTable[platform][quality]` 是播放器实际使用的回落路由表：只收录 `ok`（以及历史兼容的 `near`）可用项，不可用、冷却中、未证实、跳过或整源禁用的音源不写入；先比较单后端/多后端，再按综合优先级分数降序，同分再按真实档位、耗时与控制台顺序，多后端聚合源每档默认后置。结果与订阅元数据写入 `health.json` / `subscription.json`。旧版无 `routeTable` 的健康表兼容回退到原顺序与过滤逻辑。
- 播放器回落已移除并发竞速与运行期失败永久锁：按路由表优先级逐个串行请求，前一个请求结束后才发起下一个；返回地址做 Range 试播并按真实字节复算实际档位。单源取址上限 5 秒、试播上限 2.5 秒、跨音源回落总预算封顶 10 秒，脚本自己声明的更长 `timeout` 也会被压到 5 秒；指定单源且自动音质时按该源可用档位每档 5 秒依次尝试（最多三档 15 秒），与评测上限一致。任何运行期报错、超时、未返回地址、试播不可用、试听/截断或预算不足都只写日志并继续下一个，不修改 `health.json`，不产生任何永久或临时锁。唯一 `自动` 档按 `三档全通组（无损）→ 两档全通组（320k）→ 128k 路由` 尝试；`无损 / 高音质 320k / 标准 128k` 是固定档位，只请求对应档位的路由表且全部不可用后结束音源替代。
- 前台回落提示始终开启、不提供关闭选项，只保留最终结果：成功用 `host.ui.toast()` 显示 `来自{音源}:{音质}`（如 `来自星尘源:无损`）；全部回落失败显示 `无可用音源，请手动调试` 与 `异常：{原因}`（原因取最后一次实际错误，最多约 52 字，整条不超过宿主 120 字上限）。逐音源取址失败、试播不可用、试听/截断跳过与降级不再弹窗，只写日志与控制台。后台预取命中不会提前弹，歌曲真正开始播放时再补发；后台预取失败不弹窗。
- 健康检查记录每个档位的取址耗时、实际格式/位深/采样率/平均码率与失败原因；只在手动触发时重新评估并覆盖矩阵，脚本内容更新后旧结果自动失效。
- 洛雪音源列表的每个平台 chip 会显示三档能力诊断（如 `QQ tx 128✓ · 320✓ · 无损✓`）：`✓` 实测达标、`◷` 冷却中、`✕` 不可用/超时、`?` 未检查；只有实测可用项进入回落路由表，冷却、待证实与不可用项不收录。悬浮提示逐档写明请求档位、实测格式/码率/耗时、原因与检查时间。
- 插件会静态识别脚本中的多后端聚合结构（例如 `TX_BACKENDS/WY_BACKENDS/...` 数组、后端池与工厂后端，以及反复接管 `globalThis.lx` / 内嵌 `子源:` 段包装多份子源的脚本，如 `聚合源`），在洛雪音源列表标出「多后端」标签，并在每格路由表中排到普通音源之后：先按路由优先级尝试全部单后端音源，没有达标结果时才尝试多后端聚合源；检测不按脚本体积或混淆特征猜测，旧脚本加载时自动重新识别。对可拆分的包装脚本，按 `@name` 将内嵌子源与独立音源对齐：已被独立音源覆盖的子源从包装脚本裁掉（不重复调用），已禁用的子源直接裁掉，只有独有子源保留在裁剪后的聚合源里运行；全部子源被托管的聚合源不执行、不巡检，管理页标出「子源已托管」并列出托管/禁用子源，统计增加「子源已托管」。
- 首页可手动「同步并检查」「立即检查」「重新启用」；手动删除订阅音源会记入 `subscription.json` 的 `suppressed`，不会被下次同步复活，可用「恢复已移除」找回。
- 控制台「插件设置」只保留音质与洛雪音源开关：洛雪音源默认开启；音质只保留唯一「自动」（默认）与三个固定档「无损」「高音质 320k」「标准 128k」。自动档官方并发请求三档取最高可用，洛雪按三档全通组→两档全通组→128k 路由依次尝试；后三个固定档只走各自档位的可用音源且失败后不降级；可用音源按 128k / 320k / 无损三档建立。
- 插件设置「音源来源」与控制台「接入方式」共用 `sourceMode`：默认 `manual`（手动 / 指定），只加载并尝试控制台选中的 `sourceName` 音源；`auto`（自动）加载全部已启用音源并按可用音源排序回落。控制台进程始终加载全部音源，保证「指定音源」下拉框与手动检查、评测列表完整；播放器进程在指定模式下只加载所选源，其余音源原文保留在 `scripts.json`，切回自动后恢复。
- 「使用平台」与控制台账号卡片的「使用这个平台」共用 `activeProvider`（网易云 / QQ音乐），控制首页发现、音乐库与自动搜索的平台；「搜索设置」使用 `searchMode`：`auto` 只搜当前平台，`alternate` 双平台交替并保留平台前缀，`netease` / `qq` 只搜对应平台，联想词使用同一份平台选择。控制台修改后需重载插件。

## 界面与音源评测

- 控制台顶部只有「音源管理 / 音源评测 / 账号与设置」三个页签，去掉侧栏与概览看板；窄屏为单列布局，360px 宽度也无横向溢出。账号登录与插件设置合并在同一个页签，系统信息折叠显示。
- 音源管理顶部先显示「接入方式」面板：接入方式下拉（指定 / 自动）、自定义「指定音源」向上弹层（列出全部已导入音源，支持搜索筛选，每项显示检查状态徽标、可用格数、订阅/多后端标签与路由表优先级均分），下方才是改名为「可用音源」的 `wy / tx` × 三档排序表；表格按实测优先级分数与具体值排列，不可用项不显示。音源列表用每个音源两行紧凑标记呈现三档能力诊断：达标 `✓`、冷却中 `◷`、不可用 `✕` 或未检查，悬浮可看请求档位、真实位深/采样率/平均码率、线路、耗时、原因与检查时间。支持名称和状态下拉筛选、上移/下移按钮与拖拽调整同优先级参考顺序，导入面板可折叠。
- 音源评测先选平台（QQ `tx` / 网易 `wy`），按歌名或歌手搜索歌曲，或点内置样曲；再选一个或多个核心档位（`128k / 320k / flac(无损)`）和音源组合。任务严格按音源顺序串行执行，单个音源内部逐档执行，不并发请求；单步取址上限 5 秒、试播上限 2.5 秒，与播放器回落阈值一致；触发冷却的源标记为冷却中并在本轮跳过剩余档位，不自动禁用。
- 每个格子对所选歌曲请求一次，再对返回地址发 `Range: bytes=0-32767` 试播，复用与手动检查相同的真实音频头解析和试听/截断拦截；不会用其他样曲替代本次歌曲的成败。每格完成后立即把结果写回 `health.json` 对应 `平台 × 音质` 格并重建 `routeTable`，因此手动评测和手动检查共用同一张可用音源表，区别只是测试曲不同。
- 结果展示达标情况、实测格式与码率、音源主机、耗时和原因；每格「详情」可查看原因、HTTP 状态、Content-Type、音源返回地址（`requestUrl`）、跳转后最终地址（`finalUrl`）及 HTML/JSON/文本响应前 800 字片段，字段可单独复制或整格复制。综合分按达标与否、实际档位与响应速度加权，仅代表本次歌曲和所选档位，不等同于全曲库能力。任务支持进度轮询、停止（等待当前请求结束后停止并保留已完成部分）、刷新后恢复最近结果，以及从音源卡片「评测此源」快捷进入。
- 音源列表的手动检查结果在 `wy / tx` 平台行末尾提供「详情」按钮：按 `128k / 320k / 无损` 三档展示原因、HTTP 状态、Content-Type、请求地址、最终地址与 HTML/文本响应片段，并支持逐字段复制或整块复制；与评测详情共用同一个弹窗与投影字段。
- 评测报告另存于 `plugin-data/multisource/files/luoxue/evaluation.json`；实时生效的路由结果写入 `health.json`，不可用项不收录。手动检查与手动评测不能同时运行，正在同步或检查时会提示稍后再开始评测。
- 相关接口：`GET /api/evaluate/samples`、`GET /api/evaluate/search?provider=qq|netease&q=...`、`POST /api/evaluate/start`、`GET /api/evaluate/status?id=...`、`GET /api/evaluate/latest`、`POST /api/evaluate/cancel`。

## 试听与截断片段拦截

- 地址特征：`RS02` 开头的 QQ 铃声/试听文件、`fromtag=preview`、`trial=1`、`trybegin/tryend`、`_30`/`short` 文件、`preview/trial/audition` 路径或文件名；原始地址和重定向后的最终地址都会检查，命中时不发播放请求直接判失败。
- 时长校验：Range 取前 16 KB 解析音频头，FLAC 读 STREAMINFO、MP3 读 ID3 + Xing/Info 帧数（无 Xing 时按首帧码率估算）、M4A 读 `mvhd`、WAV 读 `fmt`/`data`。解析出的时长比歌曲时长短 25% 且差距超过 12 秒时判为试听或截断片段。
- 体积兜底：无法解析时长时，若 `Content-Range` / `Content-Length` 总长度低于歌曲时长 × 8000 字节/秒（约 64 kbps 下限），同样判为试听或截断片段；没有长度头不会误杀。
- 命中试听或截断片段时：控制台检查会把它记为该平台该档位不可用（不达标）；播放器运行期只写日志并顺序换下一个音源，不修改健康表，也绝不会把试听片段作为命中或兜底返回。

## 诊断日志

- 新版 YesPlayMusic 的插件诊断弹窗把控制台输出、生命周期和调用结果保存在宿主内存，插件没有读取接口，也不会写入 `logs/app.log`
- 插件通过 `shared/diag-log.js` 接管运行期 `console.log/info/warn/error/debug`：继续转发原宿主诊断，同时把同样的消息写入 `plugin-data/multisource/files/logs/diagnostics.log`，写入按 250ms 合并并截取最近 256 KB
- 控制台「账号与设置 → 查看插件诊断」通过 `GET /api/debug/diagnostics` 读取该文件，每 1.2 秒刷新，显示行数/字节数，支持复制与 `POST /api/debug/diagnostics/clear` 清空
- 「在终端查看日志」与诊断弹窗的「终端查看」调用 `POST /api/debug/logs`（别名 `/api/debug/terminal`），在原生终端窗口运行 `console/logtail.mjs`：按时间合并显示插件 `diagnostics.log`（`[插件]`）和过滤后的宿主 `logs/app.log`（`[宿主]`，过滤 `mygo:` / `artwork:` 等噪声），初始最近 200 行，随后每 350ms 跟踪追加；终端内按 `Ctrl+C` 退出
- 终端启动：Windows 用 `cmd start` 拉起 PowerShell（Windows Terminal 为默认终端时直接进入 WT 标签页）；macOS 用 `osascript` 打开 Terminal.app，iTerm2 备用；Linux 依次尝试 `x-terminal-emulator`、`gnome-terminal`、`kgx`、`konsole`、`xfce4-terminal`、`kitty`、`alacritty`、`wezterm`、`foot`、`terminator`、`xterm`、`urxvt`。全部不可用时返回手动命令，前端自动复制到剪贴板
- 也可以直接手动运行：`node console/logtail.mjs --diag <diagnostics.log> --host <app.log>`；加 `--once` 只打印一次合并快照

## 安全

- 只监听 `127.0.0.1`，不对外网开放
- **没有鉴权**，本机任何程序都能访问
- 持有明文凭据（和宿主共用 `storage.json`）
- 用完可以关掉：控制台会随宿主退出

## 端口

固定 47800。被占用时控制台会安静退出，不影响插件。
