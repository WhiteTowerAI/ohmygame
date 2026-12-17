// A stand-in for WeChat DevTools' command line (cli), for the WeChat mini game plugin's tests:
//   open | preview | auto-preview | upload --project <p> …  needs <p>/project.config.json; preview writes a PNG to
//                                                           --qr-output; all three write --info-output's size
// FAKE_WECHAT_LOG names a file each call appends its arguments to; FAKE_WECHAT_FAIL is "port" (the service port is
// off), "login" (signed out) or "other".
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (process.env.FAKE_WECHAT_LOG) appendFileSync(process.env.FAKE_WECHAT_LOG, `${args.join(" ")}\n`);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const fail = (message: string) => {
  console.log(message);
  process.exit(255);
};
const failure = process.env.FAKE_WECHAT_FAIL;
if (failure === "port") fail("[error] IDE service port disabled. To use CLI Call, please enter y to confirm enabling CLI capability, or open IDE -> Settings -> Security Settings, and set Service Port On.");
if (failure === "login" && args[0] !== "open") fail("[error] {\"code\":10,\"message\":\"Error: need re-login 需要重新登录\"}");
if (failure === "other") fail("✔ IDE server started\n[error] Error: 代码包大小超过限制 (main package 4.2 MB > 4 MB)");
const project = option("--project")!;
if (!existsSync(path.join(project, "project.config.json"))) fail(`[error] ${project} has no project.config.json`);
const info = option("--info-output");
if (info) writeFileSync(info, JSON.stringify({ size: { total: 204_800, packages: [{ name: "__FULL__", size: 204_800 }] } }));
const qr = option("--qr-output");
if (qr) writeFileSync(qr, "PNG");
console.log("✔ done");
