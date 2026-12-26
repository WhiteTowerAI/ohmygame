#!/usr/bin/env node
import { mkdirSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2).filter((arg) => arg !== "--no-interactive");
const log = process.env.FAKE_COCOS_LOG;
if (log) appendFileSync(log, `${process.env.COCOS_OAUTH_CLIENT_ID ?? ""} ${args.join(" ")}\n`);

if (args[0] === "--version" || args.includes("--version")) {
  console.log("0.2.0-beta.5");
  process.exit(0);
}

const command = args[0];
const flag = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};

if (command === "doctor") {
  console.log(JSON.stringify({ ok: true, cli: { version: "0.2.0-beta.5" } }));
  process.exit(0);
}

if (command === "component" || command === "engine") {
  console.log(`${command} ${args[1] ?? ""}`.trim());
  process.exit(0);
}

if (command === "auth") {
  if (process.env.COCOS_OAUTH_CLIENT_ID !== "ohmygame") {
    console.error("auth expected client ohmygame");
    process.exit(1);
  }
  if (process.env.FAKE_COCOS_AUTH_FAIL === "1") {
    console.error("cocos auth signs in as the client cocos-cli, and COCOS_OAUTH_CLIENT_ID names ohmygame.");
    process.exit(1);
  }
  console.log("Signed in. Expires later.");
  process.exit(0);
}

if (command === "create") {
  const project = flag("--project");
  mkdirSync(path.join(project, "settings/v2/packages"), { recursive: true });
  writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "demo", type: flag("--type") ?? "2d", creator: { version: "4.0.0" } }));
  writeFileSync(path.join(project, "settings/v2/packages/project.json"), "{}");
  console.log("Project created successfully!");
  process.exit(0);
}

if (command === "build") {
  const project = flag("--project");
  const platform = flag("--platform");
  if (platform === "broken") {
    console.error("ERROR Build failed: missing scene");
    process.exit(34);
  }
  const dest = path.join(project, "build", platform);
  mkdirSync(dest, { recursive: true });
  if (platform.startsWith("web-")) writeFileSync(path.join(dest, "index.html"), `<html>${platform}</html>`);
  else writeFileSync(path.join(dest, "game.json"), "{}");
  console.log(`Build Dest: project://build/${platform}`);
  process.exit(0);
}

if (command === "make") {
  const dest = flag("--dest");
  mkdirSync(path.join(dest, "dist"), { recursive: true });
  writeFileSync(path.join(dest, "dist", "game.sp"), "sp");
  console.log("make ok");
  process.exit(0);
}

if (command === "upload" || command === "publish") {
  const dest = flag("--dest");
  if (!existsSync(path.join(dest, "dist", "game.sp")) && command === "upload") {
    console.error("ERROR no package");
    process.exit(1);
  }
  writeFileSync(path.join(dest, `${command}.ok`), "1");
  console.log(`${command} ok`);
  process.exit(0);
}

console.error(`unknown ${args.join(" ")}`);
process.exit(1);
