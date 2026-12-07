// node measure.mjs <name> <window owner> <busy js|-> <command> [args...]: opens Next on the test game, times the window,
// waits, adds up memory, reads the game's frame reports (fps.log), then makes the page busy (if it can) and reads again.
import { execFileSync, spawn } from "node:child_process"; import { readFileSync } from "node:fs";
const [name, owner, busy, command, ...args] = process.argv.slice(2);
const E = process.env.E, omg = process.env.OMG;
const sh = (c) => execFileSync("sh", ["-c", c], { encoding: "utf8" });
const webkit = () => new Set(sh("ps -axo pid=,comm= | grep com.apple.WebKit | awk '{print $1}'").split("\n").filter(Boolean));
const before = webkit();
const url = JSON.parse(execFileSync(omg, ["open", "--no-browser", "--json"], { encoding: "utf8" })).result.data.url.replace("/login#", "/login?then=%2Fp%2Ffps-test#");
const t0 = Date.now();
const child = spawn(command, args, { env: { ...process.env, OMG_URL: url }, stdio: "ignore" });
let shown;
while (Date.now() - t0 < 15000) { if (sh(`${E}/window-of '${owner}'`).trim()) { shown = Date.now() - t0; break; } await new Promise((r) => setTimeout(r, 20)); }
await new Promise((r) => setTimeout(r, 20000));
const tree = (pid) => { const rows = sh("ps -axo pid=,ppid=").trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number)); const out = [pid]; for (let i = 0; i < out.length; i++) for (const [p, pp] of rows) if (pp === out[i]) out.push(p); return out; };
const mine = [...tree(child.pid), ...[...webkit()].filter((p) => !before.has(p)).map(Number)];
const rss = mine.reduce((sum, pid) => { try { return sum + Number(sh(`ps -o rss= -p ${pid}`).trim() || 0); } catch { return sum; } }, 0);
const reports = (from, to) => readFileSync(`${E}/fps.log`, "utf8").trim().split("\n").map((l) => l.split(" ")).filter(([at]) => +at >= from && +at <= to).map((p) => p.slice(1).join(" "));
const idle = reports(Date.now() - 8000, Date.now());
let busyReports = [];
if (busy !== "-") { sh(busy); const from = Date.now(); await new Promise((r) => setTimeout(r, 8000)); busyReports = reports(from + 1500, Date.now()); }
child.kill(); await new Promise((r) => setTimeout(r, 1500)); try { process.kill(child.pid, "SIGKILL"); } catch {}
console.log(JSON.stringify({ name, windowMs: shown, processes: mine.length, rssMB: Math.round(rss / 1024), idle: idle.slice(-4), busy: busyReports.slice(-4) }, null, 1));
