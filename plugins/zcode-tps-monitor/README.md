# zcode-tps-monitor

项目介绍、安装与使用说明见[仓库首页 README](../../README.md)。本文件面向插件内部结构与开发测试。

## 效果预览

**① 输入框底栏**要求 ZCode 桌面端 3.18.2 或更高版本。插件自动在上下文用量圆环左边显示当前会话的速率。生成中的值为流式估算，已完成的请求速率会按会话保存。

**② 多会话实时大屏**(每会话一条泳道,点击聚焦详情):

![多会话监控大屏](docs/effect-dashboard-v3.png)

**③ 桌面悬浮窗(可选)**:macOS 置顶小窗(常规/单行两种形态)、Windows 文字悬浮条:

| macOS 常驻小窗 | macOS 单行模式(`?style=line`) |
|---|---|
| ![macOS 悬浮窗](docs/effect-overlay-macos.png) | ![单行悬浮](docs/effect-overlay-line.png) |

## 配置

手动查询的格式可在 `~/.zcode/tps-monitor.config.json` 设置。

```json
{
  "statsFormat": {
    "wrap": "quote",
    "sep": "dot",
    "clock": true,
    "spark": true,
    "sparkMax": 4
  }
}
```

| 键 | 取值 | 说明 |
|---|---|---|
| `statsFormat.wrap` | `quote` / `code` / `plain` / `italic` | 单行包裹:引用块(默认,速率加粗)/ 行内代码胶囊(等宽+底色,不加粗)/ 裸行 / 斜体 |
| `statsFormat.sep` | `dot` / `bar` | 单行分隔符:`·`(默认)/ `│` |
| `statsFormat.clock` | `true` / `false` | 行尾 ⏱ 时刻 |
| `statsFormat.spark` | `true` / `false` | 桌面卡片走势条(默认开);`sparkMax` 限段数(1–8,默认 4) |

底栏统计、语言和数字规则见[仓库 README](../../README.md#使用)。

## 能力一览

| 形态 | 入口 | 说明 |
|---|---|---|
| 原生底栏 | `extension.mjs` | 订阅生成速率，按会话更新 ZCode 的 `composer.status`，并保存完成请求的速率 |
| 远程桥接 | `scripts/lib/bridge.mjs` | 桌面端与 usage 库分处两岸时(WSL 等):钩子拉起大屏服务(仅监听 127.0.0.1),扩展按秒轮询 `/api/sessions`,把远端会话的速率与首字延迟按会话写进底栏;WSL 里默认开启,`TPS_BRIDGE` 显式开关 |
| 手动统计 | `scripts/token-rate.mjs` | 查询已写入数据库的本轮和会话用量 |
| 会话状态 | `hooks/session-start.mjs`、`hooks/prompt-submit.mjs` | 记录会话与提问时间，供手动查询和大屏使用 |
| 自检 | `/tps-doctor`(`scripts/doctor.mjs`) | 检查 Node 版本、数据库与表结构、状态/配置文件、大屏进程;`--json` 可编程消费 |
| 实时大屏 | `dashboard/server.mjs` | **多会话**浏览器监控面板(0.10.0):左栏每个会话一条泳道(生成中/活跃/空闲三态、迷你走势、即时速率、终身累计),右侧点击聚焦的会话详情与全量速率曲线,每秒刷新;`/zcode-tps-monitor:dashboard` 拉起,或手动运行 |
| 全会话总览 | `token-rate.mjs --sessions` | 一行一会话的命令行总览(速率/累计/状态),与 `/tps` 命令集成 |
| 悬浮条 | `dashboard/overlay.ps1` | Windows 桌面常驻文字悬浮条 |
| 悬浮窗(macOS) | `dashboard/overlay/start-macos.sh` | 一键启动置顶常驻小窗:自动探测并以 nohup 拉起 17873 悬浮窗服务 → 未编译则现编译 → 前台运行 OverlayPanel;页面每秒刷新(生成中/空闲/无数据三态),面板 URL 参数可选(默认 `http://127.0.0.1:17873/`) |
| 斜杠命令 | `/zcode-tps-monitor:tps` | 即时快照;`/zcode-tps-monitor:tps 10` 采样观察 10 秒 |
| 技能 | `zcode-tps-monitor` | 用户询问速率/TPS 相关问题时自动触发 |
| MCP 工具 | `tps_snapshot` / `tps_watch` | stdio MCP server(`mcp/tps-server.mjs`),供 agent 程序化取数 |
| Stop 钩子 | `hooks/stop.mjs` | 更新本会话的状态文件，保留提问时间戳 |
| 统计格式配置 | `~/.zcode/tps-monitor.config.json` | `statsFormat` 用于手动查询的文本和卡片样式 |

## 数据源

### Token 速率(真实,默认开启)

由钩子读取 ZCode usage 数据库(`model_usage` 表)计算,可手动验证:

```bash
node scripts/token-rate.mjs                  # 最近一次请求 + 会话统计
node scripts/token-rate.mjs --turn --current # 最新一问(本问)即时统计,本问无数据时不输出
node scripts/token-rate.mjs --json           # JSON
```

可设置 `ZCODE_SESSION_ID` 环境变量只统计当前会话(钩子已自动设置)。未显式指定会话时按:钩子全局状态文件里 cwd 与当前目录一致的显式记录(用户本人发消息时记下,同目录多会话——主会话与子代理 actor 并存——也不串)→ 当前工作目录查 usage 库 `session` 表(并发会话天然隔离)→ 钩子全局状态文件 → 全局最新完成请求;提问时刻(`--current` 守卫依据)优先读本会话分状态文件(`~/.zcode/tps-monitor.sessions/<id>.json`)。

数据库路径默认按用户主目录解析(`~/.zcode/cli/db/db.sqlite`,Windows 同理),可用 `ZCODE_USAGE_DB` 环境变量覆盖;以只读方式打开 WAL 库,不影响运行中的客户端。

### 业务 TPS(demo / remote)

- **demo(默认)**:内置模拟数据(随机游走,数值连续逼真),开箱即可看到效果。
- **remote(真实)**:在 **设置 → 插件管理 → zcode-tps-monitor** 中配置 `metrics_url`,
  指向任何返回 JSON 的指标接口。字段兼容(支持最多三层嵌套):
  - 吞吐:`tps` / `qps` / `throughput` / `transactionsPerSecond`
  - 延迟:`p50` / `p95` / `p99`(或 `latency_p50` 等)
  - 错误率:`error_rate` / `errorRate` / `err_rate`

  例:`{"data":{"tps":1240,"p50":11,"p95":28,"p99":46,"error_rate":0.05}}`

### 浏览器大屏与本机访问

运行 `/zcode-tps-monitor:dashboard` 自动启动或复用服务并打开浏览器。手动启动服务时，请打开终端提示的本地 HTML 入口。浏览器授权后可直接刷新。服务重启后再次从本地入口打开，旧凭证随重启失效。

服务仅监听 `127.0.0.1`。浏览器用本地入口换取 HttpOnly 会话 Cookie。桥接、Windows 悬浮条和自定义本机客户端使用 `Authorization: Bearer <token>` 请求头。当前用户的入口与令牌分别位于 `~/.zcode/tps-monitor.access/<端口>.html` 和 `<端口>.token`。请勿分享这两个文件或把内容贴到命令行、日志和问题反馈中。能读取该用户私有文件的程序仍然可以访问数据。

WSL 下服务会自动将入口和凭证复制到对应的 Windows 用户目录。若无法自动定位，可在 WSL 侧设置 `TPS_BRIDGE_WINDOWS_HOME` 为 Windows 用户目录的挂载路径（如 `/mnt/c/Users/me`），然后重启大屏。升级时请同时更新两侧插件，用 `/tps-doctor` 检查并停止旧的大屏进程。

## 开发与测试

```bash
# 自动启动并在浏览器中打开，也可以用 --port 指定端口
node dashboard/open.mjs

# 只启动服务，打开终端提示的本地文件。默认端口 7423，空闲 180 分钟自退
node dashboard/server.mjs
node dashboard/server.mjs --port 8080
node dashboard/server.mjs --idle-exit 30
TPS_URL=http://host/metrics node dashboard/server.mjs   # 接真实数据源

# macOS 悬浮窗(置顶常驻;一键:探测/拉起 17873 服务 → 未编译则现编译 → 前台运行面板)
bash dashboard/overlay/start-macos.sh                   # 默认面板 http://127.0.0.1:17873/
bash dashboard/overlay/start-macos.sh http://127.0.0.1:17873/   # 显式指定面板 URL
node dashboard/overlay/server.mjs --port 17873 --idle-exit 480 # 服务单独调参(空闲 8h 自退,0 = 常驻)

# 自检
node scripts/doctor.mjs             # 人类可读(❌ 项给出修复建议)
node scripts/doctor.mjs --json      # JSON,失败时退出码 1

# 业务 TPS 采集 CLI
node scripts/collect.mjs            # 人类可读快照
node scripts/collect.mjs --json     # JSON
node scripts/collect.mjs --watch 5  # 采样 5 秒

# 单元测试(仓库根目录;临时库夹具,不读真实数据)
node --test
```

```bash
# MCP server 冒烟
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"manual","version":"0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | node mcp/tps-server.mjs
```
## 目录结构

```
zcode-tps-monitor/
├── .zcode-plugin/plugin.json   # 插件清单(name / userConfig)
├── .claude-plugin/plugin.json  # 兼容清单
├── extension.mjs              # ZCode 输入框底栏
├── .mcp.json                   # MCP server 注册(${ZCODE_PLUGIN_ROOT})
├── commands/tps.md             # /zcode-tps-monitor:tps
├── commands/dashboard.md       # /zcode-tps-monitor:dashboard
├── commands/tps-doctor.md      # /zcode-tps-monitor:tps-doctor
├── skills/zcode-tps-monitor/SKILL.md  # 自动触发技能
├── hooks/hooks.json            # 钩子注册(SessionStart + UserPromptSubmit + Stop)
├── hooks/session-start.mjs     # 会话启动:记录会话 ID(分文件+全局)
├── hooks/prompt-submit.mjs     # 每轮:记录提问时刻(分文件+全局)
├── hooks/stop.mjs              # 只维护本会话分状态文件并保留 promptTs
├── mcp/tps-server.mjs          # stdio MCP server
├── dashboard/
│   ├── open.mjs                # 自动启动或复用服务并打开本地入口
│   ├── server.mjs              # HTTP 服务(页面 + /api/metrics + /api/sessions 多会话泳道)
│   ├── index.html              # 多会话大屏(每会话一条泳道 + 聚焦详情,纯原生无依赖)
│   ├── overlay.ps1             # Windows 悬浮条
│   └── overlay/                # macOS 悬浮窗(置顶常驻,可选)
│       ├── server.mjs          # 悬浮窗服务(端口 17873,按 --cwd 锁定会话)
│       ├── overlay.html        # 悬浮窗页面(每秒刷新,生成中/空闲/无数据三态)
│       ├── OverlayPanel.swift  # 置顶面板(.floating 层级、跨所有空间、不抢焦点)
│       ├── build-macos.sh      # swiftc 编译 OverlayPanel.app(需 Xcode Command Line Tools)
│       └── start-macos.sh      # 一键启动:拉起服务 → 编译(如需)→ 前台运行面板
├── scripts/
│   ├── token-rate.mjs          # token 速率 CLI(--turn/--sessions/--card/--table/--json)
│   ├── collect.mjs             # 业务 TPS CLI 入口
│   ├── doctor.mjs              # 自检(人类可读 / --json)
│   ├── lib/collect-core.mjs    # 采集核心(CLI/MCP 共用,零依赖)
│   ├── lib/dashboard-access.mjs # 大屏私有入口与本机客户端凭证
│   └── lib/session.mjs         # 会话解析(cwd → session 表)与状态文件读写(共用)
└── docs/
    ├── effect-turn-card-2x.png           # 回复结尾统计卡片(桌面端 Gen UI)
    ├── effect-dashboard-v3.png  # 多会话大屏
    ├── effect-overlay-macos.png       # macOS 悬浮窗(常规)
    └── effect-overlay-line.png        # macOS 悬浮窗(单行模式)
```

## 修改后生效

在 **设置 → 插件管理** 中重新安装/刷新插件,并重开会话使钩子重新注册。要求 Node ≥ 22.5(需内置 `node:sqlite`)。

## License

[MIT](../../LICENSE)
