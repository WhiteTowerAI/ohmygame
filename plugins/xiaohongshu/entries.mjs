// The Xiaohongshu plugin's entry. A mini tool (小工具) is an offline web page in a zip that Builder Hub takes: one
// index.html at the root, only some file types, no inline scripts or handlers, no eval, WebAssembly, frames or
// anything from the network (rules: miniapp-sandbox.xiaohongshu.com/minitool/doc). Xiaohongshu has no command line,
// so this packs and checks; the person uploads. The game's files are the ones `omg share publish` sends (built first),
// from project_export.

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

const ZIP = ".ohmygame/build/xiaohongshu.zip";
const ALLOWED = new Set(["html", "css", "js", "png", "jpg", "jpeg", "gif", "webp", "svg", "mp3", "m4a", "aac", "wav", "mp4", "woff", "woff2", "json"]);
/** Files left out without a word: source maps (the rules exclude them) and notes about the game, not part of it. */
const QUIET = /\.(map|md|txt)$|(^|\/)(LICENSE|LICENCE|NOTICE)(\.\w+)?$/i;
const UPLOAD = "Upload it at creator.xiaohongshu.com/new/red-app › Builder Hub › 小工具, or in the app: 我 › 创作服务平台 › 小工具管理.";

/** The files in a zip, by name. */
function unzip(zip) {
  const files = new Map();
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error("The exported game isn't a zip.");
  let at = zip.readUInt32LE(end + 16);
  for (let count = zip.readUInt16LE(end + 10); count > 0; count--) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const body = zip.subarray(start, start + size);
    if (!name.endsWith("/")) files.set(name, method === 8 ? inflateRawSync(body) : Buffer.from(body));
  }
  return files;
}

/** A zip of `files` (name → bytes), deflated where that's smaller. */
function zipOf(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, body] of files) {
    const packed = deflateRawSync(body);
    const deflated = packed.length < body.length;
    const data = deflated ? packed : body;
    const nameBytes = Buffer.from(name, "utf8");
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(deflated ? 8 : 0, 8);
    header.writeUInt32LE(0x00210000, 10);
    header.writeUInt32LE(crc32(body), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(body.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    header.copy(entry, 6, 4, 30);
    entry.writeUInt32LE(offset, 42);
    locals.push(header, nameBytes, data);
    central.push(entry, nameBytes);
    offset += header.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const extension = (name) => path.posix.extname(name).slice(1).toLowerCase();
const EXTERNAL = /^(?:https?:)?\/\//i;
/** A quoted URL on another host, loaded by code: fetch, XHR's open, import, an element's src. */
const LOADS = /(?:\b(?:fetch|open|import)\s*\(\s*(?:["'`][A-Z]+["'`]\s*,\s*)?|\.src\s*=\s*|\bfrom\s*)["'`]((?:https?:)?\/\/[^"'`\s]+)/gi;

/** External url()s and @imports in CSS, a file's or a page's own. */
function cssProblems(name, css, errors) {
  for (const match of css.matchAll(/url\(\s*["']?([^"')\s]+)|@import\s+["']([^"']+)/gi)) {
    const target = match[1] ?? match[2];
    if (EXTERNAL.test(target)) errors.push(`${name}: ${target.slice(0, 80)} is on the network; put it in the game's files.`);
  }
}

/**
 * What Builder Hub refuses (errors) and what may not work there (warnings), file by file. The page's structure is
 * checked for sure; code only by its text, so what text can't tell apart (eval in a comment, a feature test for
 * WebAssembly) is a warning, and Xiaohongshu's own check has the last word.
 */
function check(files) {
  const errors = [];
  const warnings = [];
  const html = [...files.keys()].filter((name) => extension(name) === "html");
  if (!files.has("index.html")) errors.push("There's no index.html at the root: Builder Hub opens that.");
  for (const name of html.filter((name) => name !== "index.html")) errors.push(`${name}: a mini tool has one page, index.html; make it part of that page.`);
  for (const [name, body] of files) {
    const type = extension(name);
    if (!["html", "js", "css"].includes(type)) continue;
    let text = body.toString("utf8");
    if (type === "html") {
      text = text.replace(/<!--[\s\S]*?-->/g, "");
      for (const [, attributes, code] of text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        const source = /(?:^|\s)src\s*=\s*["']?([^"'\s>]+)/i.exec(attributes)?.[1];
        if (!source && code.trim()) errors.push(`${name}: an inline <script>; move it into a .js file.`);
        if (source && (EXTERNAL.test(source) || /^(data|blob):/i.test(source))) errors.push(`${name}: a script from ${source.slice(0, 60)}; put it in the game's files.`);
        if (/\btype\s*=\s*["']?module/i.test(attributes)) warnings.push(`${name}: a module script (type="module"); bundle it into a plain script if it doesn't run there.`);
      }
      if (/<[a-z][^>]*\son[a-z]+\s*=/i.test(text)) errors.push(`${name}: an inline event handler (onclick="…"); bind it with addEventListener in a .js file.`);
      if (/<(iframe|object|embed)\b/i.test(text)) errors.push(`${name}: an <iframe>, <object> or <embed>, which mini tools can't have.`);
      if (/\bjavascript:/i.test(text)) errors.push(`${name}: a javascript: link.`);
      for (const [, tag, attributes] of text.matchAll(/<(img|link|audio|video|source)\b([^>]*)>/gi)) {
        const targets = [...attributes.matchAll(/(?:^|\s)(?:src|href|poster)\s*=\s*["']?([^"'\s>]+)/gi)].map((match) => match[1]);
        for (const set of attributes.matchAll(/(?:^|\s)srcset\s*=\s*["']([^"']+)/gi)) targets.push(...set[1].split(",").map((candidate) => candidate.trim().split(/\s+/)[0]));
        for (const target of targets) {
          if (EXTERNAL.test(target)) errors.push(`${name}: ${target.slice(0, 80)} is on the network; mini tools are offline, so put it in the game's files.`);
          else if (/^(audio|video|source)$/i.test(tag) && /^(data|blob):/i.test(target)) errors.push(`${name}: sound or video from a ${target.split(":")[0]}: URL; put it in the game's files.`);
        }
      }
      // The page's own CSS: <style> blocks and style="" / style='' attributes.
      for (const [, css] of text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) cssProblems(name, css, errors);
      for (const [, , css] of text.matchAll(/\sstyle\s*=\s*(["'])([\s\S]*?)\1/gi)) cssProblems(name, css, errors);
    }
    if (type === "css") cssProblems(name, text, errors);
    if (type === "js") {
      for (const match of text.matchAll(LOADS)) errors.push(`${name}: loads ${match[1].slice(0, 80)} from the network; mini tools are offline.`);
      if (/\beval\s*\(|\bFunction\s*\(/.test(text)) warnings.push(`${name}: eval() or Function(), which mini tools refuse when it runs; make sure it doesn't.`);
      if (/\bWebAssembly\s*\.\s*(?:instantiate|compile|Module)/.test(text)) warnings.push(`${name}: WebAssembly, which mini tools refuse when it runs; make sure the game doesn't need it.`);
      if (/\b(?:localStorage|sessionStorage|indexedDB)\b/.test(text)) warnings.push(`${name}: browser storage (localStorage, sessionStorage or IndexedDB); save with window.xhs.miniTool's setStorage and getStorage there.`);
    }
  }
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

const size = (bytes) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const list = (lines, most = 30) => [...lines.slice(0, most), ...(lines.length > most ? [`…and ${lines.length - most} more`] : [])].map((line) => `- ${line}`).join("\n");

export default [
  {
    name: "pack",
    summary: "Pack the game as a Xiaohongshu mini tool, checked against its rules, ready to upload",
    description: `Builds the game as \`omg share publish\` would, keeps the file types mini tools take (leaving out source maps and notes, and saying what else it leaves out), checks the rules Builder Hub refuses a package for (one index.html at the root; no inline scripts or event handlers, eval, WebAssembly, frames, or anything loaded from the network) and writes ${ZIP}. It refuses to write one with problems and lists them to fix in the game's source. Mini tools run on old phones too (ES2017, Chrome 61), and save with window.xhs.miniTool's storage, not localStorage. ${UPLOAD}`,
    risk: "write",
    scope: "project",
    async run(_input, host) {
      const out = path.join(host.project, ZIP);
      await rm(out, { force: true });
      await mkdir(path.dirname(out), { recursive: true });
      await host.call("project_export", { web: true, file: out });
      const exported = unzip(await readFile(out));
      const kept = new Map();
      const left = [];
      for (const [name, body] of exported) {
        const ext = extension(name);
        if (ALLOWED.has(ext) && !QUIET.test(name)) kept.set(name, body);
        else if (!QUIET.test(name)) left.push(`${name}: mini tools don't take ${ext ? `.${ext} files` : "files without an extension"}${["ogg", "flac"].includes(ext) ? "; convert it to .mp3 if the game plays it" : ["ttf", "otf"].includes(ext) ? "; convert it to .woff2 if the game uses it" : ""}.`);
      }
      const { errors, warnings } = check(kept);
      if (errors.length) {
        await rm(out, { force: true });
        throw new Error(`Not ready for Xiaohongshu: ${errors.length} problem${errors.length === 1 ? "" : "s"} to fix in the game's source.\n${list(errors)}${left.length || warnings.length ? `\nAlso:\n${list([...left, ...warnings])}` : ""}`);
      }
      const zip = zipOf(kept);
      await writeFile(out, zip);
      const notes = [...left, ...warnings];
      return {
        text: `Packed ${kept.size} file${kept.size === 1 ? "" : "s"} into ${ZIP} (${size(zip.length)}).${notes.length ? `\nCheck these:\n${list(notes)}` : ""}\n${UPLOAD}`,
        data: { file: ZIP, files: kept.size, bytes: zip.length, left: left.length, warnings },
      };
    },
  },
];
