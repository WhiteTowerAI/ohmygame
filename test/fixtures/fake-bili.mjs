#!/usr/bin/env node
// A stand-in for Bilibili's mini game command line (bili-sgame-cli's index.js), for the Bilibili mini game plugin's
// tests. Plain JavaScript, as the plugin runs it with OhMyGame's Node. Like bili-sgame-cli 2.1.25 it works on the
// folder it's started in and exits 0 whatever happens, saying how it went in `[cli console]|<n>|…|` lines:
//   upload <uid> <description> [--playable 1]
// FAKE_BILI_LOG names a file each call appends its folder and arguments to, the PATH it ran with, and "end" when it's
// done; FAKE_BILI_FAIL is "login" (no saved sign-in) or "upload"; FAKE_BILI_SLOW makes an upload take 300 ms.
import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_BILI_LOG) appendFileSync(process.env.FAKE_BILI_LOG, `${process.cwd()}: ${args.join(" ")}\n`);
const { appId, version } = JSON.parse(readFileSync("game.json", "utf8"));
// As it does, before anything else: what it was given, the description too.
console.log(`appId : ${appId}\nuid : ${args[1]}\nversion : ${version}\ndescription : ${args[2]}`);
// The PATH it ran with, for the test: its build runs npm and node from there.
if (process.env.FAKE_BILI_LOG) appendFileSync(process.env.FAKE_BILI_LOG, `PATH ${process.env.PATH}\n`);
if (process.env.FAKE_BILI_FAIL === "login") console.error(`未找到 uid=${args[1]} appId=${appId} 的登录凭证，请先执行 bili-sgame-cli login`);
else if (process.env.FAKE_BILI_FAIL === "upload") {
  console.log("[cli console]|0|编译小游戏成功|");
  console.log("[cli console]|1|构建失败: 版本号需大于线上版本|");
} else {
  if (process.env.FAKE_BILI_SLOW) await new Promise((resolve) => setTimeout(resolve, 300));
  console.log("[cli console]|0|编译小游戏成功|");
  console.log(`[cli console]|2|https://miniapp.bilibili.com/${args.includes("--playable") ? "playable" : "game"}/predev-${appId}?_biliFrom=testdev&pkgVersion=${version}|`);
}
if (process.env.FAKE_BILI_LOG) appendFileSync(process.env.FAKE_BILI_LOG, "end\n");
