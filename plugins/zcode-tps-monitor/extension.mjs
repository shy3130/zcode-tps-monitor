import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { snapshot } from "./scripts/lib/collect-core.mjs";
import { bridgeLastError, fetchBridgeSessions, pollBridge } from "./scripts/lib/bridge.mjs";

const numbers = new Intl.NumberFormat("en-US");
const compactNumbers = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const compact = (value) => compactNumbers.format(value).replace(/K$/, "k");
const rateValue = (value) => value < 1000 ? value.toFixed(1) : compact(value);
const countText = (value) => value == null ? "—" : numbers.format(value);
const englishCount = (value, noun) => `${countText(value)} ${noun}${value === 1 ? "" : "s"}`;
const seconds = (ms, unit) => ms == null ? "—" : `${(ms / 1000).toFixed(1)} ${unit}`;
const netTime = (ms, copy) => ms > 0 && ms < 1000 ? `${ms} ${copy.milliseconds}` : seconds(ms || null, copy.seconds);
const bolt = "⚡\uFE0F";
// 桥接轮询:取到数据每秒一次;探不到服务(会话主机不是远端、钩子还没跑过)时 5 秒一次
const BRIDGE_INTERVAL_MS = 1000;
const BRIDGE_RETRY_MS = 5000;

const chinese = {
  live: "流式估算",
  last: "最近一段",
  turns: (count) => `会话 ${countText(count)} 轮`,
  segments: (count, current) => `${current ? "本轮" : "最近一轮"} ${countText(count)} 段`,
  waiting: "本轮等待请求完成",
  empty: "暂无请求统计",
  trend: "走势",
  output: "输出",
  reasoning: "思考",
  peak: "峰值",
  avg: "均速",
  tooShort: "样本过短",
  first: "首字",
  net: "净生成",
  total: "总用时",
  seconds: "秒",
  milliseconds: "毫秒",
  open: "📊 点击打开监控面板 →",
  // Pad labels to four CJK widths so the values line up in one column.
  stats: (groups) => groups.flat().map(([label, value]) => label.padEnd(4, "\u3000") + value),
  noSample: () => [[chinese.peak, chinese.tooShort], [chinese.avg, chinese.tooShort]],
};

const english = {
  live: "Live estimate",
  last: "Last segment",
  turns: (count) => englishCount(count, "turn"),
  segments: (count, current) => `${englishCount(count, "segment")} ${current ? "this" : "last"} turn`,
  waiting: "Waiting for request to finish",
  empty: "No request stats",
  trend: "Trend",
  output: "Output",
  reasoning: "Reasoning",
  peak: "Peak",
  avg: "Avg",
  tooShort: "Sample too short",
  first: "TTFT",
  net: "Net gen",
  total: "Total",
  seconds: "s",
  milliseconds: "ms",
  open: "📊 Open TPS monitor →",
  // Proportional Latin text cannot line up, so each group stays on one line.
  stats: (groups) => groups.map((group) => group.map(([label, value, separator = " "]) => label + separator + value).join(" · ")),
  noSample: () => [[`${english.peak} / ${english.avg}`, english.tooShort, " · "]],
};

const copyForLocale = (locale) => /^zh(?:[-_]|$)/i.test(locale) ? chinese : english;

// Fit a card in the 200-character slot without cutting a value or the monitor action.
function fitLines(lines, open) {
  const tooltip = [...lines, "", open].join("\n");
  if (tooltip.length <= 200) return tooltip;
  const body = lines.filter(Boolean).join("\n");
  const limit = 199 - open.length;
  const end = body.length <= limit ? body.length : Math.max(0, body.lastIndexOf("\n", limit));
  return `${body.slice(0, end)}\n${open}`;
}

// ZCode closes the tooltip whenever its content grows taller under the pointer, so the
// card always has the same rows: a value that does not exist yet shows "—".
function rateTooltip(text, summary, rateLabel, copy) {
  const { sessionTurns, turn, current } = summary ?? {};
  const dash = "—";
  const tokens = (count) => turn ? `${compact(count)} tok` : dash;
  const rate = (value) => `${rateValue(value)} tok/s`;
  const spark = copy.stats([[[copy.trend, turn?.spark || dash]]]);
  let lines = [
    `${bolt} ${rateLabel ? `${text} · ${rateLabel}` : text}`,
    turn ? `${copy.turns(sessionTurns)} · ${copy.segments(turn.requests, current)}` : `${copy.turns(sessionTurns)} · ${current ? copy.waiting : copy.empty}`,
    "",
    ...spark,
    // Groups of [label, value]; copy.stats lays them out for the locale.
    ...copy.stats([
      [[copy.output, tokens(turn?.totalOutput)], [copy.reasoning, turn?.totalReasoning > 0 ? tokens(turn.totalReasoning) : dash]],
      turn?.rated > 0 ? [[copy.peak, rate(turn.peak)], [copy.avg, rate(turn.tokPerSec)]] : turn ? copy.noSample() : [[copy.peak, dash], [copy.avg, dash]],
      [[copy.first, seconds(turn?.ttftMs, copy.seconds)], [copy.net, netTime(turn?.genMs, copy)]],
      [[copy.total, seconds(turn?.totalMs, copy.seconds)]],
    ]),
  ];
  // A long English card drops the sparkline before it drops any statistic. Judge by the longer
  // headline so the row count stays the same when the live rate becomes the last rate.
  const length = (headline) => [headline, ...lines.slice(1), "", copy.open].join("\n").length;
  if (length(`${bolt} ${text} · ${copy.live}`) > 200) lines = lines.filter((line) => !spark.includes(line));
  return fitLines(lines, copy.open);
}

function supportsDesktopVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 3 || (major === 3 && (minor > 18 || (minor === 18 && patch >= 2)));
}

export async function activate(ctx) {
  // The extension API version is also 1.4.0 on ZCode 3.18.0 and 3.18.1.
  let version;
  try {
    const manifest = join(process.resourcesPath, "app.asar", "package.json");
    ({ version } = JSON.parse(readFileSync(manifest, "utf8")));
  } catch {
    ctx.log.warn("Could not determine the ZCode Desktop version. TPS requires ZCode 3.18.2 or later.");
    return;
  }
  if (!supportsDesktopVersion(version)) {
    ctx.log.warn(`TPS requires ZCode 3.18.2 or later (installed: ${version}).`);
    return;
  }

  const directory = join(ctx.extension.dataPath, "rates");
  const completed = new Map();
  const estimates = new Map();
  const summaries = new Map();
  let copy = copyForLocale(Intl.DateTimeFormat().resolvedOptions().locale);
  const fileFor = (sessionId) => join(directory, `${encodeURIComponent(sessionId)}.json`);

  function show(sessionId) {
    const estimate = estimates.get(sessionId);
    const rate = estimate?.rate ?? completed.get(sessionId);
    const text = rate == null ? "— tok/s" : `${rateValue(rate)} tok/s`;
    const rateLabel = estimate ? copy.live : rate == null ? "" : copy.last;
    const tooltip = rateTooltip(text, summaries.get(sessionId), rateLabel, copy);
    ctx.slots.update("tps", { text, tooltip }, sessionId ? { sessionId } : "app");
  }

  async function refreshStats(sessionId, current = false) {
    try {
      const { queryTurn } = await import("./scripts/token-rate.mjs");
      current ||= estimates.has(sessionId);
      summaries.set(sessionId, { ...queryTurn(sessionId, { current, composer: true }), current });
      show(sessionId);
    } catch (error) {
      ctx.log.warn("Could not refresh TPS details", error);
    }
  }

  function restore(sessionId) {
    if (!completed.has(sessionId)) {
      let rate = null;
      try {
        const saved = JSON.parse(readFileSync(fileFor(sessionId), "utf8"));
        if (Number.isFinite(saved) && saved > 0) rate = saved;
      } catch (error) {
        if (error.code !== "ENOENT") ctx.log.warn("Could not read saved token rate", error);
      }
      completed.set(sessionId, rate);
    }
    show(sessionId);
    return refreshStats(sessionId);
  }

  function restoreVisible(sessions) {
    return Promise.all(sessions
      .filter(({ sessionId }) => !estimates.has(sessionId))
      .map(({ sessionId }) => restore(sessionId)));
  }

  // 远程工作区桥接(WSL 等,见 scripts/lib/bridge.mjs):桌面端只把本地工作区的会话登记
  // 给扩展,登记不到的会话改由桥接数据驱动。底栏按「应用 → 工作区 → 会话」叠加取值,
  // 会话级只要有会话 ID 就能生效,不需要会话被登记。
  const workbench = new Set();
  const trackWorkbench = (sessions) => {
    workbench.clear();
    for (const { sessionId } of sessions) workbench.add(sessionId);
    return sessions;
  };
  let bridgeLanes = [];
  const bridgeShown = new Map(); // sessionId -> 已写进底栏的 { text, tooltip },变了才再写
  // 排障开关:数据目录里放一个空的 bridge.debug 文件(或设 TPS_BRIDGE_DEBUG)才写
  // bridge.debug.log,只记状态变化与实际写入;超过 64 KB 截掉前一半
  const bridgeDebug = join(ctx.extension.dataPath, "bridge.debug");
  const bridgeDebugLog = `${bridgeDebug}.log`;
  function bridgeLog(event, detail = {}) {
    if (!process.env.TPS_BRIDGE_DEBUG && !existsSync(bridgeDebug)) return;
    try {
      if (existsSync(bridgeDebugLog) && statSync(bridgeDebugLog).size > 64 * 1024) {
        writeFileSync(bridgeDebugLog, readFileSync(bridgeDebugLog, "utf8").split("\n").slice(-200).join("\n"));
      }
      appendFileSync(bridgeDebugLog, `${JSON.stringify({ time: new Date().toISOString(), event, ...detail })}\n`);
    } catch {}
  }
  async function showBridge() {
    const { sparkBars } = await import("./scripts/token-rate.mjs");
    for (const lane of bridgeLanes) {
      // 工作台里的会话由生成事件驱动,桥接不抢
      if (workbench.has(lane.sessionId)) continue;
      const rate = lane.latest?.tokPerSec;
      const text = rate == null ? "— tok/s" : `${rateValue(rate)} tok/s`;
      const turn = lane.turn && { ...lane.turn, spark: sparkBars(lane.history.slice(-8)) };
      const summary = { sessionTurns: lane.turns, turn, current: turn?.current === true };
      const tooltip = rateTooltip(text, summary, rate == null ? "" : copy.last, copy);
      const previous = bridgeShown.get(lane.sessionId);
      if (previous?.text === text && previous.tooltip === tooltip) continue;
      ctx.slots.update("tps", { text, tooltip }, { sessionId: lane.sessionId });
      bridgeShown.set(lane.sessionId, { text, tooltip });
      bridgeLog("show", { sessionId: lane.sessionId, text });
    }
  }
  const refreshBridge = () => showBridge().catch((error) => ctx.log.warn("Could not show the TPS bridge", error));
  let bridgeUp = false;
  let bridgeError = null;
  let bridgeTimer;
  async function pollBridgeTick() {
    // 取不到就沿用上一轮数据;探不到服务(会话主机不是远端、钩子还没跑过)时放慢重试
    let lanes = null;
    let failed = false;
    try {
      lanes = await fetchBridgeSessions();
      if (lanes) {
        bridgeLanes = lanes;
        await showBridge();
      }
    } catch (error) {
      failed = true;
      ctx.log.warn("Could not read the TPS bridge", error);
    }
    // 只在状态变化时记日志:连上、断开,或断开期间失败原因变了
    const error = lanes ? null : bridgeLastError();
    if (!!lanes !== bridgeUp || (error && error !== bridgeError)) {
      bridgeUp = !!lanes;
      bridgeError = error;
      bridgeLog(bridgeUp ? "up" : "down", { sessions: lanes?.length ?? 0, ...(error ? { error } : {}) });
    }
    bridgeTimer = setTimeout(pollBridgeTick, lanes && !failed ? BRIDGE_INTERVAL_MS : BRIDGE_RETRY_MS);
    bridgeTimer.unref?.();
  }
  if (pollBridge()) {
    bridgeTimer = setTimeout(pollBridgeTick, 0);
    bridgeTimer.unref?.();
  }
  show(null);
  ctx.env?.onDidChange?.(({ locale }) => {
    const next = copyForLocale(locale);
    if (next === copy) return;
    copy = next;
    show(null);
    for (const sessionId of new Set([...completed.keys(), ...estimates.keys()])) show(sessionId);
    refreshBridge();
  });
  ctx.views.register("dashboard", {
    entry: "./dashboard/index.html",
    tools: {
      sessions: {
        async run(_input, { view }) {
          const { querySessions } = await import("./scripts/token-rate.mjs");
          const data = querySessions();
          const sessions = data.sessions.map((session) => {
            const estimate = estimates.get(session.sessionId)?.rate;
            const requestRate = estimate ?? completed.get(session.sessionId);
            if (requestRate == null) return session;
            return { ...session, requestRate, requestRateEstimated: estimate != null };
          });
          // 远端会话只存在于会话主机的 usage 库,并入泳道;同 ID 时以本机数据为准
          const lanes = new Map(bridgeLanes.map((lane) => [lane.sessionId, lane]));
          for (const session of sessions) lanes.set(session.sessionId, session);
          const merged = [...lanes.values()].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
          const total = (data.total ?? data.sessions.length) + merged.length - sessions.length;
          return { ...data, sessions: merged, total, focusedSessionId: view.sessionId };
        },
      },
      metrics: { run: () => snapshot({}) },
    },
  });
  ctx.commands.register("open-dashboard", ({ scope }) => {
    const target = scope.kind === "session" ? { sessionId: scope.sessionId }
      : scope.kind === "workspace" ? { workspace: scope.workspace }
        : "app";
    return ctx.views.open("dashboard", target);
  });
  ctx.workbench.onDidChange(({ sessions }) => restoreVisible(trackWorkbench(sessions)));
  ctx.models.onDidGenerate(({ sessionId, requestId, phase, outputTokensPerSecond: rate }) => {
    if (!Number.isFinite(rate) || rate <= 0) return;
    const previous = estimates.get(sessionId);
    const newRequest = !previous || previous.requestId !== requestId;
    if (phase === "streaming") {
      estimates.set(sessionId, { requestId, rate });
      show(sessionId);
      return newRequest ? refreshStats(sessionId, true) : undefined;
    }

    estimates.delete(sessionId);
    completed.set(sessionId, rate);
    show(sessionId);
    const destination = fileFor(sessionId);
    try {
      mkdirSync(directory, { recursive: true });
      writeFileSync(`${destination}.tmp`, JSON.stringify(rate), { mode: 0o600 });
      renameSync(`${destination}.tmp`, destination);
    } catch (error) {
      ctx.log.warn("Could not save completed token rate", error);
    }
    return refreshStats(sessionId, true);
  });
  await restoreVisible(trackWorkbench(await ctx.workbench.visibleSessions()));
}
