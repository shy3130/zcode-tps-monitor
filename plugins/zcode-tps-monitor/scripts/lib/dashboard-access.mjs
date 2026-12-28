// 大屏入口只交给启动服务的用户。每个端口独立，重启后旧凭证失效。
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const isWsl = () => process.platform === "linux" && /microsoft|wsl/i.test(os.release());

export function accessFiles(port, home = os.homedir()) {
  const dir = path.join(home, ".zcode", "tps-monitor.access");
  return { dir, token: path.join(dir, port + ".token"), page: path.join(dir, port + ".html") };
}

// WSL 与 Windows 的主目录不同。只在服务启动时解析一次 Windows 用户目录。
// cmd /u 保留非 ASCII 用户名；set 只查询变量，不把目录拼接到命令中。
export function windowsHome() {
  if (!isWsl()) return null;
  const configured = process.env.TPS_BRIDGE_WINDOWS_HOME;
  if (configured) return path.isAbsolute(configured) ? configured : null;
  const opts = { timeout: 2000, stdio: ["ignore", "pipe", "ignore"], cwd: "/" };
  try {
    const env = execFileSync("cmd.exe", ["/d", "/u", "/c", "set USERPROFILE"], { ...opts, encoding: "utf16le" });
    const profile = /^USERPROFILE=([A-Z]:\\[^\r\n]+)/im.exec(env)?.[1];
    if (profile) return execFileSync("wslpath", ["-u", profile], { ...opts, encoding: "utf8" }).trim();
  } catch {}
  return null;
}

// 只有回环地址可使用当前用户的本地凭证，不能把凭证发给自定义远端或跟随跳转。
export function dashboardHeaders(url) {
  const headers = { Accept: "application/json" };
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)) return headers;
  try {
    const token = fs.readFileSync(accessFiles(url.port || 80).token, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(token)) headers.Authorization = "Bearer " + token;
  } catch {} // 自定义兼容服务可能没有本地文件；受保护的大屏会返回 401。
  return headers;
}

// 排他创建临时文件再原子替换，防止跟随旧链接或继承旧文件的宽松权限。
function writePrivate(file, data) {
  const tmp = file + "." + randomBytes(8).toString("hex");
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// 浏览器只打开本地文件。表单提交单独的浏览器凭证，不经 URL、命令行或日志。
export function publishAccess(port, token, login, home) {
  const files = accessFiles(port, home);
  fs.mkdirSync(files.dir, { recursive: true, mode: 0o700 });
  const dir = fs.lstatSync(files.dir);
  // Windows 和挂载的 Windows 用户目录由 Windows 用户配置文件的 ACL 隔离。
  if (!dir.isDirectory() || (!home && process.getuid && (dir.uid !== process.getuid() || (dir.mode & 0o077)))) {
    throw new Error("请检查大屏凭证目录的所有者和访问权限");
  }
  const html = `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<title>ZCode TPS Monitor</title>
<form action="http://127.0.0.1:${port}/login" method="post">
<input type="hidden" name="key" value="${login}"><button>打开监控面板</button>
</form><script>document.forms[0].submit()</script>\n`;
  function remove() {
    // 另一个实例可能已接管该端口。
    try {
      if (fs.readFileSync(files.page, "utf8") === html) fs.unlinkSync(files.page);
    } catch {}
    try {
      if (fs.readFileSync(files.token, "utf8") === token) fs.unlinkSync(files.token);
    } catch {}
  }
  try {
    writePrivate(files.page, html);
    writePrivate(files.token, token);
  } catch (err) {
    remove();
    throw err;
  }
  return remove;
}
