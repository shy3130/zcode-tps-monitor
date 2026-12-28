#!/usr/bin/env node
// TPS 实时监控大屏服务:零依赖,Node >= 18。
//   node dashboard/server.mjs [--port 7423]
// 页面每秒轮询 /api/metrics;数据源同采集脚本(TPS_URL 环境变量,未设置时演示数据)。

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { accessFiles, isWsl, publishAccess, windowsHome } from "../scripts/lib/dashboard-access.mjs";
import { snapshot } from "../scripts/lib/collect-core.mjs";
import { query as tokenRateQuery, queryTurn as tokenRateTurnQuery, querySessions as tokenRateSessions } from "../scripts/token-rate.mjs";

// 状态文件:钩子(SessionStart/UserPromptSubmit)记录"用户最后所处的会话"
const STATE_FILE = path.join(os.homedir(), ".zcode", "tps-monitor.last-session.json");

function followedSessionId() {
  try {
    const st = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (st && st.sessionId && Date.now() - (st.ts || 0) < 7 * 24 * 3600 * 1000) {
      return { id: st.sessionId, source: st.source || "hook" };
    }
  } catch {}
  return { id: null, source: "auto" };
}

const args = process.argv.slice(2);
const portIdx = args.indexOf("--port");
const PORT = portIdx !== -1 ? Number(args[portIdx + 1]) || 7423 : 7423;
const HOST = "127.0.0.1";
// 空闲自退:连续无 HTTP 请求超过该分钟数则自动退出,避免关闭会话后残留后台进程(0 = 不自退)
const idleIdx = args.indexOf("--idle-exit");
const IDLE_EXIT_MIN = idleIdx !== -1 ? Number(args[idleIdx + 1]) : 180;
const here = path.dirname(fileURLToPath(import.meta.url));
const secret = () => randomBytes(32).toString("hex");
const clientToken = secret();
const browserLogin = secret();
const browserCookie = secret();
// Cookie 不按端口隔离。用每次启动独立的路径，避免随其他本机服务的普通请求发送。
// 这里的路由前缀可公开，不是凭证。只有本地入口文件提交成功才会设置 HttpOnly Cookie。
const browserPath = "/api/" + randomBytes(16).toString("hex") + "/";
const indexHtml = fs.readFileSync(path.join(here, "index.html"), "utf8")
  .replace("<head>", `<head><meta name="tps-api" content="${browserPath}">`);
const removeAccess = [];

function matches(actual, expected) {
  return typeof actual === "string" && Buffer.byteLength(actual) === expected.length &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

async function login(req, res) {
  if (req.headers["content-length"] !== String(4 + browserLogin.length) ||
      !req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")) {
    return res.writeHead(401).end();
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  if (!matches(body, "key=" + browserLogin)) return res.writeHead(401).end();
  lastRequestAt = Date.now();
  res.writeHead(303, {
    "Set-Cookie": `tps=${browserCookie}; Path=${browserPath}; HttpOnly; SameSite=Strict`,
    Location: "/",
  }).end();
}

// PID 文件:供 /tps-doctor 与桥接(lib/bridge.mjs)探测运行状态并提供停止方式;
// TPS_MONITOR_DASHBOARD_PID 可覆盖(测试)
const PID_FILE =
  process.env.TPS_MONITOR_DASHBOARD_PID || path.join(os.homedir(), ".zcode", "tps-monitor.dashboard.pid");
function writePid() {
  try {
    fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
    fs.writeFileSync(PID_FILE, String(process.pid));
  } catch {}
}
function cleanup() {
  for (const remove of removeAccess) remove();
  try {
    if (fs.existsSync(PID_FILE) && fs.readFileSync(PID_FILE, "utf8").trim() === String(process.pid)) {
      fs.unlinkSync(PID_FILE);
    }
  } catch {}
}
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("exit", cleanup);

let lastRequestAt = Date.now();
const server = http.createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  const host = req.headers.host;
  const origin = req.headers.origin;
  const portSuffix = PORT === 80 ? "" : ":" + PORT;
  if (host !== HOST + portSuffix && host !== "localhost" + portSuffix) return res.writeHead(403).end();
  if (req.method === "POST" && req.url === "/login") {
    // file: 入口提交表单时浏览器发送 Origin: null。
    if (origin && origin !== "null" && origin !== "http://" + host) return res.writeHead(403).end();
    return login(req, res).catch(() => res.destroy());
  }
  if (req.method !== "GET") return res.writeHead(405, { Allow: "GET" }).end();
  const route = req.url.split("?", 1)[0];
  if (route === "/" || route === "/index" || route === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(indexHtml);
  }
  if (!route.startsWith("/api/")) return res.writeHead(404).end();
  if (origin && origin !== "http://" + host) return res.writeHead(403).end();

  // 统一在读库、调用指标源和刷新空闲时间之前鉴权，包括以后新增的 API。
  const browser = route.startsWith(browserPath);
  const authorized = browser
    ? req.headers.cookie?.split(/;\s*/).some((pair) => matches(pair, "tps=" + browserCookie))
    : matches(req.headers.authorization, "Bearer " + clientToken);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (!authorized) return res.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));

  const name = route.slice(browser ? browserPath.length : "/api/".length);
  lastRequestAt = Date.now();
  try {
    if (name === "ready" && !browser) return res.writeHead(204).end();
    if (name === "metrics") return res.end(JSON.stringify(await snapshot()));
    if (name === "token-rate") {
      const followed = followedSessionId();
      const r = tokenRateQuery(followed.id);
      r.follow = followed;
      try {
        r.turn = tokenRateTurnQuery(followed.id).turn;
      } catch {}
      return res.end(JSON.stringify(r));
    }
    if (name === "sessions") return res.end(JSON.stringify(tokenRateSessions()));
    res.writeHead(404).end(JSON.stringify({ error: "not found" }));
  } catch (err) {
    res.writeHead(500).end(JSON.stringify({ error: err.message }));
  }
});

server.listen(PORT, HOST, () => {
  // 成功绑定后再发布，端口冲突时不会覆盖正在运行的实例。
  removeAccess.push(publishAccess(PORT, clientToken, browserLogin));
  if (isWsl()) {
    const home = windowsHome();
    try {
      if (!home) throw new Error();
      removeAccess.push(publishAccess(PORT, clientToken, browserLogin, home));
    } catch {
      console.warn("[zcode-tps-monitor] 无法写入 Windows 用户目录，请检查 TPS_BRIDGE_WINDOWS_HOME");
    }
  }
  const remote = process.env.TPS_URL && !process.env.TPS_URL.startsWith("${");
  console.log(`[zcode-tps-monitor] 大屏已启动，浏览器入口 ${pathToFileURL(accessFiles(PORT).page).href}   数据源 ${remote ? "remote" : "demo"}`);
  if (IDLE_EXIT_MIN > 0) {
    console.log(`[zcode-tps-monitor] ${IDLE_EXIT_MIN} 分钟无访问将自动退出(--idle-exit 0 关闭该行为)`);
  }
  writePid();
});

// 空闲自退巡检:取空闲阈值的一半作为巡检间隔(夹紧在 1s~60s)
if (IDLE_EXIT_MIN > 0) {
  const tick = Math.min(60000, Math.max(1000, (IDLE_EXIT_MIN * 60 * 1000) / 2));
  const timer = setInterval(() => {
    if (Date.now() - lastRequestAt > IDLE_EXIT_MIN * 60 * 1000) {
      console.log("[zcode-tps-monitor] 长时间无访问,大屏自动退出");
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    }
  }, tick);
  timer.unref();
}
