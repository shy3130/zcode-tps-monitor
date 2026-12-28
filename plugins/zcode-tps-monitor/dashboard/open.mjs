#!/usr/bin/env node
// /zcode-tps-monitor:dashboard 的入口。复用运行中的实例，只将本地文件路径交给系统浏览器。
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { accessFiles, dashboardHeaders, windowsHome } from "../scripts/lib/dashboard-access.mjs";

const args = process.argv.slice(2);
const idx = args.indexOf("--port");
const port = idx === -1 ? 7423 : Number(args[idx + 1]);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("端口无效");
const url = new URL(`http://127.0.0.1:${port}/api/ready`);

async function ready() {
  try {
    const res = await fetch(url, {
      headers: dashboardHeaders(url), redirect: "error", signal: AbortSignal.timeout(800),
    });
    await res.body?.cancel();
    return res.status === 204 && existsSync(accessFiles(port).page);
  } catch {
    return false;
  }
}

function launch(command, args) {
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.unref();
  return child;
}

if (!(await ready())) {
  const server = fileURLToPath(new URL("./server.mjs", import.meta.url));
  const child = launch(process.execPath, [server, "--port", String(port)]);
  let started = false;
  for (let i = 0; i < 60; i++) {
    await delay(100);
    if (await ready()) { started = true; break; }
    if (child.exitCode !== null) break;
  }
  if (!started) throw new Error("大屏启动失败。请用 /tps-doctor 检查旧进程，确认端口可用后重试。");
}

const home = windowsHome();
const page = accessFiles(port, home || undefined).page;
if (!existsSync(page)) throw new Error("未找到大屏入口文件，请检查 Windows 用户目录并重启大屏。");
if (home) {
  const windowsPage = execFileSync("wslpath", ["-w", page], { encoding: "utf8" }).trim();
  launch("explorer.exe", [windowsPage]);
} else {
  const opener = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  launch(opener, [page]);
}
