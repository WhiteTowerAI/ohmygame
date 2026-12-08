#!/usr/bin/env node
// A stand-in for Douyin's mini game command line (tmg's bin/tmg.js), for the Douyin mini game plugin's tests. Plain
// JavaScript, as the plugin runs it with OhMyGame's Node. Like tmg 2.1.2, a failed preview or upload exits 0:
//   preview <p> --output <png>                         writes the QR code
//   upload <p> --app-version <v> --app-changelog <log>  says "🎉 Upload success"
// FAKE_TMG_LOG names a file each call appends its arguments to; FAKE_TMG_FAIL is "login" (no saved sign-in),
// "preview" or "upload".
import { appendFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_TMG_LOG) appendFileSync(process.env.FAKE_TMG_LOG, `${args.join(" ")}\n`);
const failure = process.env.FAKE_TMG_FAIL;
if (failure === "login") console.log("✖ Error: 检测到本地无 Cookie，请重新登录");
else if (args[0] === "preview") {
  if (failure === "preview") console.log("✖ Error: 代码包超过 20MB");
  else writeFileSync(args[args.indexOf("--output") + 1], "PNG");
} else if (failure === "upload") console.log("✖ Error: 版本号必须大于线上版本 1.0.3");
else console.log("🎉 Upload success");
