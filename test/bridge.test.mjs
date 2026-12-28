// 单元测试:node --test test/bridge.test.mjs
// 覆盖远程工作区桥接(scripts/lib/bridge.mjs 与 extension.mjs 里的轮询):
//   ① 开关:WSL 里钩子默认拉起服务,其余环境保持原生;TPS_BRIDGE 显式开关优先;
//     桌面端默认轮询
//   ② 钩子拉起大屏服务:服务不在才拉起、在则复用;服务退出时清掉 PID 文件
//   ③ 扩展:远端会话按会话写底栏,工作台里的会话不被覆盖,内容没变不重复写,
//     切换语言后重写;探不到服务时沿用上一轮数据;内置面板并入远端泳道;
//     排障日志默认不写,放上 bridge.debug 才写
// 夹具为临时 SQLite 库 + 本机临时端口上的 HTTP 服务,不依赖真机 ~/.zcode 数据。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { activate } from "../plugins/zcode-tps-monitor/extension.mjs";
import { accessFiles, dashboardHeaders, publishAccess } from "../plugins/zcode-tps-monitor/scripts/lib/dashboard-access.mjs";
import { bridgeRunning, ensureBridge, fetchBridgeSessions, pollBridge, serveBridge } from "../plugins/zcode-tps-monitor/scripts/lib/bridge.mjs";

process.removeAllListeners("warning");
process.on("warning", () => {});

const PLUGIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "zcode-tps-monitor");

// --- 夹具(被测模块都在调用时才读环境) ---
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tps-bridge-test-"));
process.env.ZCODE_USAGE_DB = path.join(tmp, "usage.sqlite");
process.env.TPS_MONITOR_STATE_FILE = path.join(tmp, "state.json");
process.env.TPS_MONITOR_DASHBOARD_PID = path.join(tmp, "dashboard.pid");
process.env.TOKEN_RATE_MIN_MS = "1";
process.env.HOME = tmp; // 大屏服务与钩子按主目录找状态文件,隔离到夹具
process.env.USERPROFILE = tmp;
process.env.TPS_BRIDGE_WINDOWS_HOME = path.join(tmp, "windows");
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

function buildDb(file) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE model_usage (
    session_id TEXT, status TEXT, query_source TEXT, model_id TEXT,
    output_tokens INTEGER, reasoning_tokens INTEGER, input_tokens INTEGER, cache_read_input_tokens INTEGER,
    first_token_at INTEGER, completed_at INTEGER, time_to_first_token_ms INTEGER, turn_id TEXT);
    CREATE TABLE session (
    id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL, time_deleted INTEGER)`);
  return db;
}

async function waitFor(predicate, timeoutMs = 5000, message = "条件在限时内未满足") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

test("开关:WSL 里钩子默认拉起服务,其余环境保持原生;TPS_BRIDGE 优先;桌面端默认轮询", (t) => {
  const originalRelease = os.release;
  t.after(() => {
    os.release = originalRelease;
    delete process.env.TPS_BRIDGE;
  });
  delete process.env.TPS_BRIDGE;
  os.release = () => "6.6.87.2-microsoft-standard-WSL2";
  assert.equal(serveBridge(), process.platform === "linux", "WSL 内核:仅 Linux 上默认开启");
  os.release = () => "23.0.0";
  assert.equal(serveBridge(), false, "非 WSL 内核默认不拉起");
  process.env.TPS_BRIDGE = "1";
  assert.equal(serveBridge(), true, "显式开启");
  process.env.TPS_BRIDGE = "off";
  assert.equal(serveBridge(), false, "显式关闭");
  assert.equal(pollBridge(), false, "桌面端随之停止轮询");
  delete process.env.TPS_BRIDGE;
  assert.equal(pollBridge(), true, "桌面端默认轮询:它无从得知会话主机在不在远端");
});

test("钩子拉起桥接服务:不在才拉起、在则复用,服务退出时清掉 PID 文件", async (t) => {
  const port = await freePort();
  process.env.TPS_BRIDGE = "1";
  process.env.TPS_BRIDGE_PORT = String(port);
  process.env.TPS_BRIDGE_URL = `http://127.0.0.1:${port}`;
  buildDb(process.env.ZCODE_USAGE_DB).close();
  const pidFile = process.env.TPS_MONITOR_DASHBOARD_PID;
  let pid = 0;
  t.after(() => {
    try {
      if (pid) process.kill(pid);
    } catch {}
    delete process.env.TPS_BRIDGE;
    delete process.env.TPS_BRIDGE_PORT;
  });
  assert.equal(bridgeRunning(), false);
  assert.equal(ensureBridge(), false, "服务不在 → 拉起");
  pid = await waitFor(() => (bridgeRunning() ? Number(fs.readFileSync(pidFile, "utf8")) : 0));
  assert.equal(ensureBridge(), true, "服务已在 → 复用,不再拉起");
  assert.equal(Number(fs.readFileSync(pidFile, "utf8")), pid, "没有拉起第二个服务");
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/sessions`)).status, 401);
  assert.deepEqual(await fetchBridgeSessions(), [], "夹具库没有任何请求 → 空泳道");
  process.kill(pid);
  pid = 0;
  // Windows 上 process.kill 是强制终止,服务来不及跑 exit 收尾,PID 文件不会删;只在不强制终止的平台上验证
  if (process.platform !== "win32") {
    await waitFor(() => !fs.existsSync(pidFile), 5000, "服务退出后应清掉 PID 文件");
  }
});

test("大屏仅在认证后返回数据，浏览器、桥接与悬浮条共用服务，重启撤销旧授权", async (t) => {
  const home = fs.mkdtempSync(path.join(tmp, "private-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const files = accessFiles(port, home);
  const dbFile = path.join(home, "data.sqlite");
  const db = buildDb(dbFile);
  const now = Date.now();
  db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, NULL)").run("session-test", "/demo/project", now, now);
  db.prepare("INSERT INTO model_usage VALUES (?, 'completed', 'main_turn', 'fixture', 150, 10, 100, 0, ?, ?, 500, 'turn-1')")
    .run("session-test", now - 3000, now - 1000);
  db.close();

  let child, log = "";
  async function start() {
    const pid = path.join(home, "dashboard.pid");
    child = spawn(process.execPath, [path.join(PLUGIN, "dashboard/server.mjs"), "--port", String(port)], {
      env: { ...process.env, HOME: home, USERPROFILE: home, TPS_MONITOR_DASHBOARD_PID: pid,
        ZCODE_USAGE_DB: dbFile, TPS_URL: "", TPS_MONITOR_STATE_FILE: path.join(home, "state.json") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => { log += chunk; });
    child.stderr.on("data", (chunk) => { log += chunk; });
    await waitFor(() => fs.existsSync(pid) && Number(fs.readFileSync(pid, "utf8")) === child.pid);
  }
  async function stop() {
    if (child?.exitCode === null && !child.signalCode) {
      const closed = once(child, "close");
      child.kill();
      await closed;
    }
  }
  t.after(stop);
  const request = (route, headers) => fetch(base + route, { headers, redirect: "error" });
  const login = (key) => fetch(base + "/login", { method: "POST", body: new URLSearchParams({ key }), redirect: "manual" });

  await start();
  const native = fs.readFileSync(files.token, "utf8");
  const page = fs.readFileSync(files.page, "utf8");
  const browser = page.match(/name="key" value="([a-f0-9]{64})"/)?.[1];
  assert.ok(browser && browser !== native && !page.includes(native));
  if (process.platform !== "win32") {
    for (const file of [files.page, files.token]) assert.equal(fs.statSync(file).mode & 0o077, 0);
  }

  const root = await request("/");
  const html = await root.text();
  const prefix = html.match(/name="tps-api" content="(\/api\/[a-f0-9]+\/)"/)?.[1];
  assert.ok(prefix);
  assert.ok(!root.headers.has("set-cookie"));
  assert.equal(root.headers.get("cache-control"), "no-store");
  assert.ok(!html.includes(native) && !html.includes(browser));
  assert.ok(!log.includes(native) && !log.includes(browser));
  const bearer = { Authorization: "Bearer " + native };
  for (const name of ["metrics", "token-rate", "sessions"]) {
    for (const start of ["/api/", prefix]) {
      const denied = await request(start + name);
      assert.equal(denied.status, 401);
      assert.deepEqual(await denied.json(), { error: "unauthorized" });
      assert.equal(denied.headers.get("cache-control"), "no-store");
    }
    assert.equal((await request("/api/" + name, { Authorization: "Bearer " + browser })).status, 401);
  }
  assert.equal((await request("/api/sessions", { ...bearer, Origin: "https://other.invalid" })).status, 403);
  assert.equal((await request("/api/ready", bearer)).status, 204);
  const overlay = await (await request("/api/token-rate", bearer)).json();
  assert.equal(overlay.latest.tokPerSec, 75);
  const lanes = await (await request("/api/sessions", bearer)).json();
  assert.equal(lanes.sessions[0].cwd, "/demo/project");
  assert.equal((await login(native)).status, 401);
  const grant = await login(browser);
  assert.equal(grant.status, 303);
  assert.equal(grant.headers.get("location"), "/");
  const cookie = grant.headers.get("set-cookie");
  assert.ok(cookie.includes("HttpOnly") && cookie.includes("SameSite=Strict") && cookie.includes("Path=" + prefix));
  const headers = { Cookie: cookie.split(";")[0] };
  assert.equal((await request("/api/sessions", headers)).status, 401);
  const list = await (await request(prefix + "sessions", headers)).json();
  assert.deepEqual(list.sessions, lanes.sessions);
  assert.equal((await (await request(prefix + "metrics", headers)).json()).mode, "demo");
  assert.ok(!html.includes(headers.Cookie) && !log.includes(headers.Cookie));

  await stop();
  if (process.platform !== "win32") {
    assert.ok(!fs.existsSync(files.page) && !fs.existsSync(files.token));
  }
  await start();
  assert.ok(fs.readFileSync(files.token, "utf8") !== native);
  assert.equal((await request("/api/sessions", bearer)).status, 401);
  assert.equal((await request(prefix + "sessions", headers)).status, 401);
  assert.equal((await login(browser)).status, 401);
});

test("桥接只把本地凭证交给对应端口，Windows 用户目录的副本随服务清理", async (t) => {
  const port = await freePort();
  const win = path.join(tmp, "mock-user");
  const token = randomBytes(32).toString("hex");
  const key = randomBytes(32).toString("hex");
  const removeLocal = publishAccess(port, token, key);
  const removeWindows = publishAccess(port, token, key, win);
  t.after(removeLocal);
  t.after(removeWindows);
  assert.ok(fs.readFileSync(accessFiles(port, win).token, "utf8") === token);
  assert.ok(dashboardHeaders(new URL(`http://127.0.0.1:${port}`)).Authorization === "Bearer " + token);
  assert.ok(!dashboardHeaders(new URL(`https://external.invalid:${port}/`)).Authorization);
  assert.ok(!dashboardHeaders(new URL("http://127.0.0.1:1/")).Authorization);
  removeWindows();
  assert.ok(!fs.existsSync(accessFiles(port, win).token) && !fs.existsSync(accessFiles(port, win).page));
  assert.ok(fs.existsSync(accessFiles(port).token));
});

test("扩展桥接:远端会话按会话写底栏,工作台会话不被覆盖,内容没变不重复写", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tps-bridge-ext-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "app.asar");
  const data = path.join(root, "data");
  fs.mkdirSync(app);
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ version: "3.18.2" }));
  Object.defineProperty(process, "resourcesPath", { value: root, configurable: true });

  // 本机库里只有工作台里那个本地会话
  const now = Date.now();
  process.env.ZCODE_USAGE_DB = path.join(root, "usage.sqlite");
  const db = buildDb(process.env.ZCODE_USAGE_DB);
  db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, NULL)").run("sess-local", path.join(root, "proj"), now, now - 1000);
  db.prepare("INSERT INTO model_usage VALUES (?, 'completed', 'main_turn', 'fixture', 300, 0, 100, 0, ?, ?, 500, 'turn-1')")
    .run("sess-local", now - 61_000, now - 60_000);
  db.close();

  // 桥接服务的应答:一条远端会话,外加一条与工作台同 ID 的会话(后者必须被忽略)
  const remote = {
    sessionId: "sess-remote",
    cwd: "/home/u/proj",
    label: "proj",
    model: "fixture",
    status: "generating",
    lastAt: now,
    latest: { model: "fixture", outputTokens: 1200, reasoningTokens: 0, ttftMs: 2100, genMs: 15000, tokPerSec: 80, completedAt: now },
    turns: 7,
    turn: {
      requests: 3, rated: 3, ttftMs: 2100, firstAt: now - 52_000, lastAt: now, genMs: 40000,
      totalOutput: 3600, totalReasoning: 0, tokPerSec: 90, peak: 120, current: true, totalMs: 52000,
    },
    history: [100, 110, 120],
    session: null,
  };
  const intruder = { ...remote, sessionId: "sess-local", latest: { ...remote.latest, tokPerSec: 999 } };
  let failing = false;
  let failedRequests = 0;
  const server = http.createServer((req, res) => {
    if (failing) {
      failedRequests += 1;
      res.writeHead(500);
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ sessions: [remote, intruder] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.TPS_BRIDGE_URL = `http://127.0.0.1:${server.address().port}`;
  delete process.env.TPS_BRIDGE;

  const display = new Map();
  const tooltips = new Map();
  const updates = [];
  const views = new Map();
  let changeLocale;
  const ctx = {
    extension: { dataPath: data },
    log: { warn() {} },
    env: {
      onDidChange(listener) {
        changeLocale = listener;
        listener({ locale: "zh-CN" });
      },
    },
    commands: { register() {} },
    views: {
      register(id, view) { views.set(id, view); },
      async open() {},
    },
    slots: {
      update(id, { text, tooltip }, scope) {
        display.set(scope.sessionId ?? scope, text);
        tooltips.set(scope.sessionId ?? scope, tooltip);
        updates.push(scope.sessionId ?? scope);
      },
    },
    workbench: {
      async visibleSessions() { return [{ sessionId: "sess-local" }]; },
      onDidChange() {},
    },
    models: { onDidGenerate() {} },
  };
  const pushes = (id) => updates.filter((update) => update === id).length;
  t.after(() => {
    server.close();
    delete process.resourcesPath;
    delete process.env.TPS_BRIDGE_URL;
  });

  await activate(ctx);
  await waitFor(() => display.get("sess-remote"));
  assert.equal(display.get("sess-remote"), "80.0 tok/s");
  const tooltip = tooltips.get("sess-remote");
  assert.match(tooltip, /^⚡\uFE0F 80\.0 tok\/s · 最近一段\n会话 7 轮 · 本轮 3 段\n/);
  assert.match(tooltip, /走势\u3000{2}▁▅█\n/);
  assert.match(tooltip, /峰值\u3000{2}120\.0 tok\/s\n均速\u3000{2}90\.0 tok\/s\n/);
  assert.match(tooltip, /首字\u3000{2}2\.1 秒\n净生成\u3000{1}40\.0 秒\n总用时\u3000{1}52\.0 秒\n/);
  assert.equal(display.get("sess-local"), "— tok/s", "工作台里的会话由生成事件驱动,桥接不覆盖");
  assert.equal(pushes("sess-remote"), 1);

  // 同一条数据轮询多少次都不重复写;速率变了才再写一次
  remote.latest = { ...remote.latest, tokPerSec: 90.5 };
  await waitFor(() => display.get("sess-remote") === "90.5 tok/s");
  assert.equal(pushes("sess-remote"), 2);

  // 切换语言:用新语言把桥接会话重写一遍
  changeLocale({ locale: "en-US" });
  await waitFor(() => /^⚡\uFE0F 90\.5 tok\/s · Last segment\n7 turns · 3 segments this turn\n/.test(tooltips.get("sess-remote")));
  assert.match(tooltips.get("sess-remote"), /TTFT 2\.1 s · Net gen 40\.0 s\nTotal 52\.0 s\n/);

  // 排障日志默认不写:连上、写入都没留下文件
  const logFile = path.join(data, "bridge.debug.log");
  assert.equal(fs.existsSync(logFile), false, "默认不写日志");

  // 探不到服务:沿用上一轮数据,不清空;打开排障开关后,断开连同失败原因记进日志
  fs.writeFileSync(path.join(data, "bridge.debug"), "");
  failing = true;
  await waitFor(() => failedRequests > 0);
  await waitFor(() => /"event":"down","sessions":0,"error":"HTTP 500"/.test(fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : ""));
  assert.equal(display.get("sess-remote"), "90.5 tok/s");

  // 内置面板:远端泳道并入本机泳道,按最近活动排序,聚焦当前会话
  const panel = await views.get("dashboard").tools.sessions.run(undefined, { view: { sessionId: "sess-remote" } });
  assert.deepEqual(panel.sessions.map((session) => session.sessionId), ["sess-remote", "sess-local"]);
  assert.equal(panel.total, 2, "总数 = 本机总数 + 并入的远端泳道");
  assert.equal(panel.focusedSessionId, "sess-remote");

  // 服务恢复、速率变了:重新连上并再写一次。断开后按 5 秒退避重试,等待上限要留出余量
  // (与退避间隔等长会在慢机器上偶发超时)
  remote.latest = { ...remote.latest, tokPerSec: 70 };
  failing = false;
  await waitFor(() => display.get("sess-remote") === "70.0 tok/s", 10000);
  assert.match(
    fs.readFileSync(logFile, "utf8"),
    /"event":"show","sessionId":"sess-remote","text":"70\.0 tok\/s"\}\n\{"time":"[^"]+","event":"up","sessions":2\}/
  );
});
