// A contact sheet: many screenshots on one image, to look at a whole
// experiment at once. Renders with `omg play` itself.
//
//   node experiments/sheet.ts <out.png> <label>=<image> ...
//
// Three columns; each cell is the image scaled to 340×226 with its label.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const [out, ...cells] = process.argv.slice(2);
if (!out || !cells.length) {
  console.error("Usage: sheet.ts <out.png> <label>=<image> ...");
  process.exit(2);
}

const root = path.resolve(import.meta.dirname, "..");
const omg = path.join(root, "crates/omg/target/release/omg");
const work = mkdtempSync(path.join(os.tmpdir(), "omg-sheet-"));
const page = path.join(work, "page");
const env = { ...process.env, OMG_HOME: path.join(work, "home"), OMG_NODE: process.execPath };
try {
  execFileSync("mkdir", ["-p", page]);
  const items = cells.map((cell, index) => {
    const at = cell.indexOf("=");
    const name = `${index + 1}${path.extname(cell)}`;
    copyFileSync(path.resolve(cell.slice(at + 1)), path.join(page, name));
    return { label: cell.slice(0, at), name };
  });
  const escape = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
  writeFileSync(
    path.join(page, "index.html"),
    `<body style="margin:0;background:#222;color:#fff;font:12px sans-serif;display:grid;grid-template-columns:repeat(3,340px);gap:4px">${items
      .map((item) => `<div><div>${escape(item.label)}</div><img src="${item.name}" style="width:340px;height:226px;object-fit:contain;background:#000"></div>`)
      .join("")}</body>`,
  );
  const rows = Math.ceil(items.length / 3);
  execFileSync(omg, ["play", "--width", "1030", "--height", String(Math.min(2160, rows * 248)), "--settle", "500"], { cwd: page, env, stdio: "ignore" });
  const runs = path.join(page, ".ohmygame", "playtest");
  copyFileSync(path.join(runs, readdirSync(runs)[0]!, "1.png"), path.resolve(out));
  console.log(path.resolve(out));
} finally {
  try {
    execFileSync(omg, ["stop", "--no-start"], { env, stdio: "ignore" });
  } catch {
    // Never started.
  }
  rmSync(work, { recursive: true, force: true });
}
