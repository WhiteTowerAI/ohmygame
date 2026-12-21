#!/usr/bin/env node
// A stand-in for Bilibili's official `toy` CLI (github.com/bilibili/toy), for the Bilibili Toy plugin's tests.
// Supports: version, whoami, create <zip>, update <id> [zip], mylist, review-info [id], stats <id>,
// video list <id> | mine | bind <video> --toy <id> | unbind <video> --toy <id>.
// FAKE_TOY_LOG records each command line; FAKE_TOY_FAIL="login" simulates an expired session (exit 1, plain text);
// FAKE_TOY_FAIL="submit" simulates a server rejection on --yes submissions.
import { appendFileSync, existsSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_TOY_LOG) appendFileSync(process.env.FAKE_TOY_LOG, `${args.join(" ")}\n`);

const flag = (name) => {
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
};

const cmd = args[0];
if (cmd === "version") {
  console.log("toy v0.9.0 (fake)");
  process.exit(0);
}

if (process.env.FAKE_TOY_FAIL === "login") {
  console.error("error: 尚未登录，请先执行 toy login");
  process.exit(1);
}

if (cmd === "whoami") {
  console.log(JSON.stringify({ mid: 123456, uname: "TestUP" }));
} else if (cmd === "create") {
  const pkg = args[1];
  if (!pkg || !existsSync(pkg)) {
    console.error(`error: package not found: ${pkg}`);
    process.exit(1);
  }
  const slug = flag("slug") ?? "demo-toy";
  const yes = args.includes("--yes");
  if (yes && process.env.FAKE_TOY_FAIL === "submit") {
    console.error("error: 307010 审核提交失败：标题包含敏感词");
    process.exit(1);
  }
  if (!yes) {
    console.log(JSON.stringify({ preview_url: `https://www.bilibili.com/toy/preview/${slug}?token=abc` }));
  } else {
    console.log(JSON.stringify({ id: 9001, slug, status: "auditing", preview_url: `https://www.bilibili.com/toy/${slug}` }));
  }
} else if (cmd === "update") {
  const id = args[1];
  const maybeZip = args[2] && !args[2].startsWith("-") ? args[2] : null;
  if (maybeZip && !existsSync(maybeZip)) {
    console.error(`error: package not found: ${maybeZip}`);
    process.exit(1);
  }
  const yes = args.includes("--yes");
  if (!yes) {
    console.log(JSON.stringify({ id: Number(id), preview_url: `https://www.bilibili.com/toy/preview/update-${id}?token=def` }));
  } else {
    console.log(JSON.stringify({ id: Number(id), slug: "demo-toy", status: "auditing", preview_url: `https://www.bilibili.com/toy/demo-toy` }));
  }
} else if (cmd === "mylist") {
  console.log(JSON.stringify({ list: [{ id: 9001, title: "Star Hopper", slug: "demo-toy", status: "published", visibility: "public" }] }));
} else if (cmd === "review-info") {
  console.log(JSON.stringify({ id: args[1] ? Number(args[1]) : 9001, result: "审核中，暂无结论" }));
} else if (cmd === "stats") {
  console.log(JSON.stringify({ id: Number(args[1]), pv: 420, uv: 180 }));
} else if (cmd === "video") {
  const sub = args[1];
  if (sub === "mine") console.log(JSON.stringify({ list: [{ bvid: "BV1xx411c7QG", title: "My Game Devlog" }] }));
  else if (sub === "list") console.log(JSON.stringify({ list: [{ bvid: "BV1xx411c7QG" }] }));
  else if (sub === "bind" || sub === "unbind") console.log(JSON.stringify({ ok: true, action: sub, video: args[2], toy: Number(flag("toy")) }));
  else {
    console.error(`error: unknown video subcommand: ${sub}`);
    process.exit(1);
  }
} else {
  console.error(`error: unknown command: ${cmd}`);
  process.exit(1);
}
