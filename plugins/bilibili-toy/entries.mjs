// The Bilibili Toy plugin's entries. Packs and validates web builds offline against Bilibili Toy's container rules
// (relative asset paths under /toy/<slug>/, index.html <= 1 MB uncompressed, image dimensions < 10000 px, allowed
// file extensions), then drives Bilibili's official `toy` CLI (github.com/bilibili/toy) for preview links, review
// submission, updates, review feedback, stats, and video binding. Keeps no credentials here: `toy login` manages its
// own OAuth session.

import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

const ZIP = ".ohmygame/build/bilibili-toy.zip";
const STATE = ".ohmygame/bilibili-toy.json";
const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_IMAGE_DIM = 10_000;
const MAX_ICON_BYTES = 512 * 1024;
const MAX_ICON_DIM = 1024;
const UPLOAD_TIMEOUT_MS = 600_000;
const READ_TIMEOUT_MS = 60_000;

const ALLOWED = new Set([
  "html", "htm", "css", "js", "json", "wasm", "data", "md", "csv", "tsv",
  "png", "jpg", "jpeg", "gif", "svg", "webp", "ico",
  "woff2", "woff", "ttf", "eot",
  "mp3", "wav", "ogg", "m4a", "mp4", "webm",
]);
/** Files dropped quietly: source maps and legal notes not needed at runtime. */
const QUIET = /\.map$|(^|\/)(LICENSE|LICENCE|NOTICE)(\.\w+)?$/i;

const MISSING_CLI =
  "There's no `toy` CLI on this computer. Install it from github.com/bilibili/toy " +
  "(macOS/Linux: `curl -fsSL https://boss.hdslb.com/toy-cli/toy/install.sh | bash`; " +
  "Windows: `irm https://boss.hdslb.com/toy-cli/toy/install.ps1 | iex`), then sign in once in a terminal: `toy login`.";
const SIGN_IN = "Sign in once in a terminal: `toy login`.";
const MANUAL_UPLOAD = "You can upload this zip directly at https://www.bilibili.com/toy/publish, or run `omg bilibili-toy preview` with the `toy` CLI.";

const SIGNED_OUT = /尚未登录|登录态已失效|请先执行\s*toy login|not logged in/i;
const CATEGORIES = ["GAME", "INTERACTIVE_PLAY", "TOOL", "TEST", "GUIDE", "COLLECTION", "OTHER"];
const VISIBILITIES = ["link-only", "password", "public"];
const THEMES = ["dark", "light"];

const extension = (name) => path.posix.extname(name).slice(1).toLowerCase();
const formatSize = (bytes) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const bullets = (lines, most = 30) => [...lines.slice(0, most), ...(lines.length > most ? [`…and ${lines.length - most} more`] : [])].map((line) => `- ${line}`).join("\n");

/** Unpack a zip buffer into a Map<posixPath, Buffer>. */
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

/** Deterministic zip writer (sorted names, fixed timestamp), deflated when smaller. */
function zipOf(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const name of [...files.keys()].sort()) {
    const body = files.get(name);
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

/** Deterministic content fingerprint over sorted files and optional asset overrides (icon/poster). */
function fingerprintFiles(files, extras = []) {
  const hash = createHash("sha256");
  for (const name of [...files.keys()].sort()) {
    hash.update(name);
    hash.update("\0");
    hash.update(createHash("sha256").update(files.get(name)).digest());
  }
  for (const [label, bytes] of extras) {
    hash.update(`\0extra:${label}\0`);
    hash.update(createHash("sha256").update(bytes).digest());
  }
  return hash.digest("hex");
}

/** Read pixel dimensions from PNG, GIF, JPEG, or WebP headers without external dependencies. */
function imageDimensions(ext, buf) {
  if (ext === "png" && buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (ext === "gif" && buf.length >= 10 && buf.toString("ascii", 0, 3) === "GIF") {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if ((ext === "jpg" || ext === "jpeg") && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 3 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) break;
      const marker = buf[i++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (i + 1 >= buf.length) break;
      const len = buf.readUInt16BE(i);
      if (len < 2 || i + len > buf.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && len >= 7) {
        return { width: buf.readUInt16BE(i + 5), height: buf.readUInt16BE(i + 3) };
      }
      i += len;
    }
  }
  if (ext === "webp" && buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      return {
        width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
        height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)),
      };
    }
    if (chunk === "VP8 " && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === "VP8L" && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

/** Root-absolute path like `/assets/app.js` (NOT protocol-relative `//s1.hdslb.com/...`). */
const isRootAbsolute = (target) => /^\/(?!\/)/.test(target.trim());

function checkCss(name, css, errors) {
  for (const match of css.matchAll(/url\(\s*["']?([^"')\s]+)|@import\s+["']([^"']+)/gi)) {
    const target = match[1] ?? match[2];
    if (isRootAbsolute(target)) {
      errors.push(`${name}: root-absolute URL "${target.slice(0, 80)}" breaks under /toy/<slug>/; use a relative path (e.g. ./assets/... or Vite base: "./").`);
    }
  }
}

/**
 * Local static precheck against Bilibili Toy rules:
 * - Hard errors match server/CLI rejection and known white-screen traps (missing index.html, index.html > 1 MB,
 *   root-absolute asset paths in HTML/CSS, images >= 10000 px on either side).
 * - Warnings catch subtle runtime risks (root-absolute JS loads, unguarded window.toy calls, QPS-sensitive SDK calls).
 */
function checkPackage(files) {
  const errors = [];
  const warnings = [];
  const index = files.get("index.html");
  if (!index) {
    errors.push("There's no index.html at the root: Bilibili Toy opens index.html.");
  } else if (index.length > MAX_INDEX_BYTES) {
    errors.push(
      `index.html is ${formatSize(index.length)} uncompressed (limit 1 MB, error 307000); split inline scripts, styles, or data URLs into separate files.`,
    );
  }

  let usesToySdk = false;
  let guardsToySdk = false;
  let usesRateLimitedSdk = false;

  for (const [name, body] of files) {
    const ext = extension(name);
    const dims = imageDimensions(ext, body);
    if (dims && (dims.width >= MAX_IMAGE_DIM || dims.height >= MAX_IMAGE_DIM)) {
      errors.push(`${name}: image is ${dims.width}x${dims.height} px; Bilibili Toy requires every image side to be under ${MAX_IMAGE_DIM} px.`);
    }

    if (ext === "html" || ext === "htm") {
      const html = body.toString("utf8").replace(/<!--[\s\S]*?-->/g, "");
      for (const [, attributes] of html.matchAll(/<(?:script|link|img|audio|video|source|iframe)\b([^>]*)>/gi)) {
        const targets = [...attributes.matchAll(/(?:^|\s)(?:src|href|poster)\s*=\s*["']?([^"'\s>]+)/gi)].map((m) => m[1]);
        for (const set of attributes.matchAll(/(?:^|\s)srcset\s*=\s*["']([^"']+)/gi)) {
          targets.push(...set[1].split(",").map((c) => c.trim().split(/\s+/)[0]));
        }
        for (const target of targets) {
          if (isRootAbsolute(target)) {
            errors.push(`${name}: root-absolute asset "${target.slice(0, 80)}" will 404 under /toy/<slug>/; use a relative path (e.g. ./assets/... or Vite base: "./").`);
          }
        }
      }
      for (const [, css] of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) checkCss(name, css, errors);
      for (const [, , css] of html.matchAll(/\sstyle\s*=\s*(["'])([\s\S]*?)\1/gi)) checkCss(name, css, errors);
      if (/\bwindow\.toy\b/.test(html)) usesToySdk = true;
      if (/\bwindow\.toy\?\.\w|\btypeof\s+window\.toy\b|\bwindow\.toy\s*&&|\btoy\.available\s*\(/.test(html)) guardsToySdk = true;
    } else if (ext === "css") {
      checkCss(name, body.toString("utf8"), errors);
    } else if (ext === "js") {
      const js = body.toString("utf8");
      for (const match of js.matchAll(/(?:\b(?:fetch|import)\s*\(\s*|\.src\s*=\s*)["'`](\/(?!\/)[^"'`\s]+)/g)) {
        warnings.push(`${name}: root-absolute path "${match[1].slice(0, 80)}" may 404 under /toy/<slug>/; prefer relative paths unless targeting a Bilibili root endpoint.`);
      }
      if (/\bwindow\.toy\b/.test(js)) usesToySdk = true;
      if (/\bwindow\.toy\?\.\w|\btypeof\s+window\.toy\b|\bwindow\.toy\s*&&|\btoy\?\.available|\btoy\.available\s*\(/.test(js)) guardsToySdk = true;
      if (/\b(?:getCloudStorage|setCloudStorage|removeCloudStorage|submitScore|getRankList|getMyRank)\b/.test(js)) usesRateLimitedSdk = true;
    }
  }

  if (usesToySdk && !guardsToySdk) {
    warnings.push("Code references window.toy without checking window.toy?.available?.(); add a local fallback so preview and `omg play` keep working outside the Bilibili container.");
  }
  if (usesRateLimitedSdk) {
    warnings.push("Cloud storage and leaderboard APIs share a per-Toy QPS limit (error 307044); batch writes and cache reads locally.");
  }

  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

/** Read project-local state (.ohmygame/bilibili-toy.json). Never overwrites unreadable or future-version state. */
async function readState(host) {
  if (!host.project) return { state: { version: 1 }, unreadable: false };
  const file = path.join(host.project, STATE);
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { state: { version: 1 }, unreadable: false };
    return { state: { version: 1 }, unreadable: true, reason: error.message };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { state: { version: 1 }, unreadable: true, reason: `${STATE} is not a JSON object.` };
    }
    if (parsed.version !== undefined && parsed.version !== 1) {
      return { state: { version: 1 }, unreadable: true, reason: `${STATE} uses newer version ${parsed.version}; refusing to overwrite it.` };
    }
    return { state: { version: 1, ...parsed }, unreadable: false };
  } catch {
    return { state: { version: 1 }, unreadable: true, reason: `${STATE} contains invalid JSON.` };
  }
}

async function writeState(host, next) {
  const { unreadable, reason } = await readState(host);
  if (unreadable) throw new Error(`Can't update ${STATE}: ${reason}`);
  const file = path.join(host.project, STATE);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ version: 1, ...next }, null, 2)}\n`, "utf8");
}

/** Resolve and validate a project-relative asset (icon or poster), rejecting traversal/symlink escapes. */
async function resolveProjectAsset(host, relPath, label) {
  if (!relPath) return null;
  if (path.isAbsolute(relPath)) throw new Error(`--${label} must be a path inside the project, not an absolute path.`);
  const resolved = path.resolve(host.project, relPath);
  const root = path.resolve(host.project);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`--${label} must stay inside the project folder.`);
  }
  let bytes;
  try {
    bytes = Buffer.from(await host.read(relPath));
  } catch {
    throw new Error(`--${label} file not found inside the project: ${relPath}`);
  }
  const ext = extension(relPath);
  const dims = imageDimensions(ext, bytes);
  if (label === "icon") {
    if (!["png", "jpg", "jpeg"].includes(ext)) {
      throw new Error(`--icon must be a PNG or JPEG image (got ${relPath}).`);
    }
    if (bytes.length > MAX_ICON_BYTES) {
      throw new Error(`--icon is ${formatSize(bytes.length)} (limit 512 KB): ${relPath}`);
    }
    if (dims && (dims.width > MAX_ICON_DIM || dims.height > MAX_ICON_DIM)) {
      throw new Error(`--icon is ${dims.width}x${dims.height} px (limit 1024x1024 px): ${relPath}`);
    }
  } else if (dims && (dims.width >= MAX_IMAGE_DIM || dims.height >= MAX_IMAGE_DIM)) {
    throw new Error(`--${label} is ${dims.width}x${dims.height} px; Bilibili Toy requires every image side to be under ${MAX_IMAGE_DIM} px.`);
  }
  return { abs: resolved, rel: relPath, bytes };
}

/** Export the project's web build, filter to Toy's whitelist, run static precheck, and write .ohmygame/build/bilibili-toy.zip. */
async function packProject(host, { icon, poster } = {}) {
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
    else if (!QUIET.test(name)) {
      const hint = ext === "flac" ? "; convert to .mp3 or .ogg" : ext === "otf" ? "; convert to .woff2 or .ttf" : "";
      left.push(`${name}: skipped (Bilibili Toy does not accept ${ext ? `.${ext}` : "extensionless"} files${hint}).`);
    }
  }
  const { errors, warnings } = checkPackage(kept);
  if (errors.length) {
    await rm(out, { force: true });
    throw new Error(
      `Not ready for Bilibili Toy: ${errors.length} problem${errors.length === 1 ? "" : "s"} to fix in the game's source.\n${bullets(errors)}${
        left.length || warnings.length ? `\nAlso:\n${bullets([...left, ...warnings])}` : ""
      }`,
    );
  }

  const extras = [];
  if (icon) extras.push([`icon:${icon.rel}`, icon.bytes]);
  if (poster) extras.push([`poster:${poster.rel}`, poster.bytes]);
  const sha256 = fingerprintFiles(kept, extras);
  const zip = zipOf(kept);
  await writeFile(out, zip);
  return {
    absZip: out,
    file: ZIP,
    files: kept.size,
    bytes: zip.length,
    sha256,
    left,
    warnings,
  };
}

function tryParseJson(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function cleanCliError(output) {
  const lines = output
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return "toy CLI exited with an error.";
  const last = lines.slice(-10).join("\n");
  return last.replace(/^error:\s*/i, "");
}

/** Throw a clear message if no matching preview exists (check before packing, then again with sha256). */
function requirePreview(preview, mode, toyId, sha256) {
  const sameTarget = mode === "create" ? preview?.mode === "create" : preview?.mode === "update" && String(preview.toyId ?? "") === toyId;
  const sameHash = sha256 === undefined || preview?.sha256 === sha256;
  if (sameTarget && sameHash) return;
  if (mode === "create") {
    throw new Error(
      "Package does not match the last preview (or no create preview exists yet). " +
        "Run `omg bilibili-toy preview` first, verify the preview link, and then publish without editing files in between.",
    );
  }
  throw new Error(
    `Package does not match the last preview for Toy #${toyId} (or no update preview exists yet). ` +
      `Run \`omg bilibili-toy preview --id ${toyId}\` first, inspect the preview link, then update.`,
  );
}

/** Resolve optional project-relative icon and poster assets together. */
async function resolveAssets(host, input) {
  return {
    icon: await resolveProjectAsset(host, input.icon, "icon"),
    poster: await resolveProjectAsset(host, input.poster, "poster"),
  };
}

/** Run the official `toy` CLI binary with --json and uniform auth/error handling. */
async function runToy(host, args, timeoutMs = READ_TIMEOUT_MS) {
  const at = await host.which("toy");
  if (!at) throw new Error(MISSING_CLI);
  const result = await host.run("toy", [...args, "--json"], { timeoutMs, progress: false });
  const combined = `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim() || result.output;
  if (SIGNED_OUT.test(combined)) throw new Error(SIGN_IN);
  if (result.exitCode !== 0) {
    const parsed = tryParseJson(result.stdout) ?? tryParseJson(result.stderr);
    const msg = parsed?.message ?? parsed?.error ?? cleanCliError(combined);
    throw new Error(`toy CLI failed: ${msg}`);
  }
  return { data: tryParseJson(result.stdout), stdout: result.stdout.trim() };
}

/** Append shared create/update metadata flags onto a `toy` argument array. */
function buildMetaArgs(input, { isUpdate = false, iconPath, posterPath } = {}) {
  const args = [];
  if (input.title !== undefined) args.push("--title", input.title);
  if (!isUpdate && input.slug !== undefined) args.push("--slug", input.slug);
  if (input.category !== undefined) args.push("--category", input.category);
  if (input.visibility !== undefined) args.push("--visibility", input.visibility);
  if (input.accessPassword !== undefined) args.push("--access-password", input.accessPassword);
  if (input.theme !== undefined) args.push("--theme", input.theme);
  if (iconPath) args.push("--icon", iconPath);
  if (posterPath) args.push("--poster", posterPath);
  if (input.appOnly !== undefined) {
    if (isUpdate) args.push(input.appOnly ? "--app-only" : "--app-only=false");
    else if (input.appOnly) args.push("--app-only");
  }
  if (input.watermark !== undefined) {
    if (isUpdate) args.push(input.watermark ? "--watermark" : "--watermark=false");
    else if (input.watermark) args.push("--watermark");
  }
  if (input.activity !== undefined) {
    if (isUpdate && input.activity === "") args.push("--activity=");
    else if (input.activity) args.push("--activity", input.activity);
  }
  return args;
}

function extractPreviewUrl(data, raw) {
  if (data && typeof data === "object") {
    const url = data.preview_url ?? data.previewUrl ?? data.url ?? data.data?.preview_url;
    if (typeof url === "string" && url) return url;
  }
  const match = raw.match(/https?:\/\/[^\s"'<>]+/);
  return match?.[0] ?? null;
}

function extractToyId(data) {
  if (!data || typeof data !== "object") return null;
  const id = data.id ?? data.toy_id ?? data.toyId ?? data.data?.id ?? data.data?.toy_id;
  if (typeof id === "number" && Number.isFinite(id) && id > 0) return String(id);
  if (typeof id === "string" && /^\d+$/.test(id)) return id;
  return null;
}

function extractSlug(data) {
  if (!data || typeof data !== "object") return null;
  const slug = data.slug ?? data.sub_dir ?? data.data?.slug ?? data.data?.sub_dir;
  return typeof slug === "string" && slug ? slug : null;
}

async function resolveToyId(host, explicitId) {
  if (explicitId !== undefined && explicitId !== "") return String(explicitId);
  const { state } = await readState(host);
  if (state.toyId) return String(state.toyId);
  throw new Error("No Toy ID given and this project isn't linked to a Bilibili Toy yet. Pass --id <toyId> (see `omg bilibili-toy list`).");
}

const commonMetaProperties = {
  title: { type: "string", minLength: 1, maxLength: 80, description: "Display title of the Toy" },
  category: { type: "string", enum: CATEGORIES, description: "Toy category (GAME, INTERACTIVE_PLAY, TOOL, TEST, GUIDE, COLLECTION, OTHER)" },
  visibility: { type: "string", enum: VISIBILITIES, description: "Visibility: link-only (default), password, or public" },
  accessPassword: { type: "string", minLength: 1, description: "Access password when visibility is password" },
  theme: { type: "string", enum: THEMES, description: "Container theme: dark or light" },
  icon: { type: "string", minLength: 1, description: "Project-relative path to icon image (PNG/JPEG, <= 512 KB, <= 1024 px)" },
  poster: { type: "string", minLength: 1, description: "Project-relative path to poster/cover image" },
  appOnly: { type: "boolean", description: "Restrict access to the Bilibili mobile App only" },
  watermark: { type: "boolean", description: "Enable visitor watermark (required for Toys with freeform drawing)" },
  activity: { type: "string", description: "Event/campaign code (e.g. s_race_2026); pass empty string on update to opt out" },
};

const toyIdInput = { type: "string", pattern: "^\\d+$", description: "Numeric Bilibili Toy ID (defaults to the linked Toy in .ohmygame/bilibili-toy.json)" };

export default [
  {
    name: "status",
    summary: "Check toy CLI installation, sign-in status, and this project's Bilibili Toy link",
    risk: "read",
    examples: [{ input: {}, about: "Check local Bilibili Toy readiness" }],
    async run(_input, host) {
      const at = await host.which("toy");
      const lines = [];
      let version = null;
      let account = null;
      if (!at) {
        lines.push(MISSING_CLI);
        lines.push("Offline packing still works: run `omg bilibili-toy pack` to build and validate the zip.");
      } else {
        const ver = await host.run("toy", ["version"], { timeoutMs: 10_000, progress: false }).catch(() => null);
        version = ver?.stdout?.trim() || null;
        lines.push(`toy CLI: ${at}${version ? ` (${version})` : ""}`);
        const who = await runToy(host, ["whoami"]).catch((err) => err);
        if (who instanceof Error) {
          lines.push(
            /disabled during omg plugin check/i.test(who.message)
              ? "Account: skipped during `omg plugin check`."
              : `Account: not signed in (${SIGN_IN})`,
          );
        } else {
          account = who.data ?? who.stdout;
          const name = who.data?.uname ?? who.data?.name ?? who.data?.nickname ?? who.data?.mid ?? who.stdout;
          lines.push(`Account: signed in${name ? ` (${name})` : ""}`);
        }
      }

      let linked = null;
      let zipExists = false;
      if (host.project) {
        const { state, unreadable, reason } = await readState(host);
        if (unreadable) {
          lines.push(`Project state warning: ${reason}`);
        } else {
          linked = state;
          if (state.toyId) {
            lines.push(`Linked Toy: #${state.toyId}${state.slug ? ` (slug: ${state.slug})` : ""}${state.title ? ` — ${state.title}` : ""}`);
          } else {
            lines.push("Linked Toy: none yet (new Toy on first publish).");
          }
          if (state.lastPreview?.previewUrl) {
            lines.push(`Last preview: ${state.lastPreview.previewUrl} (sha256 ${state.lastPreview.sha256?.slice(0, 12)})`);
          }
        }
        zipExists = await stat(path.join(host.project, ZIP)).then(() => true, () => false);
        if (zipExists) lines.push(`Packed zip: ${ZIP}`);
      }

      return {
        text: lines.join("\n"),
        data: { toy: at ?? null, version, account, linked, zipExists },
      };
    },
  },
  {
    name: "pack",
    summary: "Pack and validate the project's web build for Bilibili Toy (works without toy CLI)",
    description:
      `Builds the web game as \`omg share publish\` does, keeps only file types Bilibili Toy allows, checks container rules (root index.html <= 1 MB, no root-absolute /assets/... paths that break under /toy/<slug>/, image dimensions < 10000 px, SDK guard hints), and writes ${ZIP}. Refuses to write a zip when hard errors exist.`,
    risk: "write",
    scope: "project",
    async run(_input, host) {
      host.progress("Packing and checking web build for Bilibili Toy");
      const packed = await packProject(host);
      const notes = [...packed.left, ...packed.warnings];
      return {
        text: `Packed ${packed.files} file${packed.files === 1 ? "" : "s"} into ${packed.file} (${formatSize(packed.bytes)}, sha256 ${packed.sha256.slice(0, 12)}).${
          notes.length ? `\nNotes:\n${bullets(notes)}` : ""
        }\n${MANUAL_UPLOAD}`,
        data: {
          file: packed.file,
          files: packed.files,
          bytes: packed.bytes,
          sha256: packed.sha256,
          left: packed.left.length,
          warnings: packed.warnings,
        },
      };
    },
  },
  {
    name: "preview",
    summary: "Pack, check, and upload to Bilibili Toy for a preview link without submitting for review",
    description:
      "Runs local Bilibili Toy precheck and packing, then uploads the package via `toy create` or `toy update` (without `--yes`) to generate a preview URL without submitting for review. Records the package fingerprint in .ohmygame/bilibili-toy.json so `publish` or `update` can verify the exact previewed bundle.",
    risk: "write",
    scope: "project",
    input: {
      type: "object",
      properties: {
        id: toyIdInput,
        slug: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$", description: "URL slug for a new Toy (letters, digits, _, -, up to 64 bytes; immutable after publish)" },
        forceNew: { type: "boolean", default: false, description: "Preview as a brand-new Toy even if this project is already linked to one" },
        ...commonMetaProperties,
      },
    },
    async run(input, host) {
      const { state } = await readState(host);
      const targetId = input.forceNew ? null : (input.id ?? (state.toyId ? String(state.toyId) : null));
      const mode = targetId ? "update" : "create";
      if (mode === "create" && input.visibility === "password" && !input.accessPassword) {
        throw new Error("--access-password is required when creating a Toy with --visibility password.");
      }
      const { icon, poster } = await resolveAssets(host, input);
      host.progress("Packing and checking web build for Bilibili Toy");
      const packed = await packProject(host, { icon, poster });
      const args =
        mode === "update"
          ? ["update", targetId, packed.absZip, ...buildMetaArgs(input, { isUpdate: true, iconPath: icon?.abs, posterPath: poster?.abs })]
          : ["create", packed.absZip, ...buildMetaArgs(input, { isUpdate: false, iconPath: icon?.abs, posterPath: poster?.abs })];

      host.progress("Uploading preview to Bilibili Toy");
      const { data, stdout } = await runToy(host, args, UPLOAD_TIMEOUT_MS);
      const previewUrl = extractPreviewUrl(data, stdout);
      await writeState(host, {
        ...state,
        lastPreview: {
          mode,
          toyId: targetId,
          sha256: packed.sha256,
          bytes: packed.bytes,
          previewUrl,
          at: new Date().toISOString(),
        },
      });
      const notes = [...packed.left, ...packed.warnings];
      const nextStep = mode === "update" ? `omg bilibili-toy update${targetId ? ` --id ${targetId}` : ""}` : "omg bilibili-toy publish";
      return {
        text: `${previewUrl ? `Preview ready: ${previewUrl}` : "Preview uploaded to Bilibili Toy."}\nPacked ${packed.files} files (${formatSize(packed.bytes)}, sha256 ${packed.sha256.slice(0, 12)}).${
          notes.length ? `\nNotes:\n${bullets(notes)}` : ""
        }\nInspect the preview, then run \`${nextStep}\` to submit for review.`,
        data: {
          mode,
          toyId: targetId,
          previewUrl,
          sha256: packed.sha256,
          bytes: packed.bytes,
          raw: data,
        },
      };
    },
  },
  {
    name: "publish",
    summary: "Create a new Bilibili Toy and submit it for review (requires a matching preview first)",
    description:
      "Creates a new Bilibili Toy and submits it for review via `toy create <zip> --yes`. Refuses if the current project files do not match the latest `omg bilibili-toy preview` fingerprint, or if the project is already linked to a Toy (use `update`, or pass --force-new to intentionally create another). Confirm title, slug, category, visibility, and watermark with the person first.",
    risk: "public",
    scope: "project",
    input: {
      type: "object",
      properties: {
        slug: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$", description: "URL slug (letters, digits, _, -, up to 64 bytes; immutable after publish)" },
        forceNew: { type: "boolean", default: false, description: "Create a new Toy even if this project is already linked to an existing one" },
        ...commonMetaProperties,
      },
    },
    async run(input, host) {
      const { state } = await readState(host);
      if (state.toyId && !input.forceNew) {
        throw new Error(
          `This project is already linked to Bilibili Toy #${state.toyId}${state.slug ? ` (${state.slug})` : ""}. ` +
            "Use `omg bilibili-toy update` to update it (slugs cannot be changed), or pass --force-new to create a separate Toy.",
        );
      }
      if (input.visibility === "password" && !input.accessPassword) {
        throw new Error("--access-password is required when creating a Toy with --visibility password.");
      }
      requirePreview(state.lastPreview, "create", null);
      const { icon, poster } = await resolveAssets(host, input);
      host.progress("Verifying package against last preview");
      const packed = await packProject(host, { icon, poster });
      requirePreview(state.lastPreview, "create", null, packed.sha256);

      const args = ["create", packed.absZip, ...buildMetaArgs(input, { isUpdate: false, iconPath: icon?.abs, posterPath: poster?.abs }), "--yes"];
      host.progress("Submitting new Toy to Bilibili for review");
      const { data, stdout } = await runToy(host, args, UPLOAD_TIMEOUT_MS);
      const toyId = extractToyId(data);
      const slug = extractSlug(data) ?? input.slug ?? state.slug ?? null;
      const previewUrl = extractPreviewUrl(data, stdout);
      await writeState(host, {
        ...state,
        ...(toyId ? { toyId } : {}),
        ...(slug ? { slug } : {}),
        ...(input.title ? { title: input.title } : {}),
        lastPreview: null,
      });
      return {
        text: `Submitted new Bilibili Toy${toyId ? ` #${toyId}` : ""}${slug ? ` (slug: ${slug})` : ""} for review.${previewUrl ? `\nURL: ${previewUrl}` : ""}`,
        data: { toyId, slug, previewUrl, sha256: packed.sha256, raw: data },
      };
    },
  },
  {
    name: "update",
    summary: "Update an existing Bilibili Toy and submit for review",
    description:
      "Updates an existing Bilibili Toy via `toy update <id> [zip] --yes`. For package updates (default), requires a matching `omg bilibili-toy preview` fingerprint for this Toy first. Pass --metadata-only to update only title, category, visibility, theme, icon, poster, watermark, appOnly, or activity without re-uploading code.",
    risk: "public",
    scope: "project",
    input: {
      type: "object",
      properties: {
        id: toyIdInput,
        metadataOnly: { type: "boolean", default: false, description: "Update metadata only without rebuilding or uploading the package" },
        ...commonMetaProperties,
      },
    },
    async run(input, host) {
      const targetId = await resolveToyId(host, input.id);
      const { state } = await readState(host);
      if (!input.metadataOnly) requirePreview(state.lastPreview, "update", targetId);
      const { icon, poster } = await resolveAssets(host, input);
      const metaArgs = buildMetaArgs(input, { isUpdate: true, iconPath: icon?.abs, posterPath: poster?.abs });

      let args;
      let sha256 = null;
      if (input.metadataOnly) {
        if (!metaArgs.length) {
          throw new Error("Pass at least one metadata field to update (e.g. --title, --category, --visibility, --theme, --icon, --poster, --watermark, --app-only, or --activity).");
        }
        args = ["update", targetId, ...metaArgs, "--yes"];
      } else {
        host.progress("Verifying package against last preview");
        const packed = await packProject(host, { icon, poster });
        sha256 = packed.sha256;
        requirePreview(state.lastPreview, "update", targetId, packed.sha256);
        args = ["update", targetId, packed.absZip, ...metaArgs, "--yes"];
      }

      host.progress(`Submitting update for Bilibili Toy #${targetId}`);
      const { data, stdout } = await runToy(host, args, UPLOAD_TIMEOUT_MS);
      const slug = extractSlug(data) ?? state.slug ?? null;
      const previewUrl = extractPreviewUrl(data, stdout);
      await writeState(host, {
        ...state,
        toyId: targetId,
        ...(slug ? { slug } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.metadataOnly ? {} : { lastPreview: null }),
      });
      return {
        text: `Submitted ${input.metadataOnly ? "metadata " : ""}update for Bilibili Toy #${targetId}.${previewUrl ? `\nURL: ${previewUrl}` : ""}`,
        data: { toyId: targetId, slug, previewUrl, metadataOnly: Boolean(input.metadataOnly), sha256, raw: data },
      };
    },
  },
  {
    name: "list",
    summary: "List your Bilibili Toys and their current status",
    risk: "read",
    input: {
      type: "object",
      properties: {
        page: { type: "integer", minimum: 1, default: 1, description: "Page number" },
        size: { type: "integer", minimum: 1, maximum: 50, default: 20, description: "Items per page" },
      },
    },
    async run(input, host) {
      const { data, stdout } = await runToy(host, ["mylist", "--page", String(input.page), "--size", String(input.size)]);
      const items = Array.isArray(data) ? data : (data?.items ?? data?.list ?? data?.toys ?? null);
      if (Array.isArray(items)) {
        if (!items.length) return { text: "No Bilibili Toys found on this page.", data };
        const lines = items.map((item) => {
          const id = item.id ?? item.toy_id ?? "?";
          const title = item.title ?? item.name ?? "(untitled)";
          const slug = item.slug ?? item.sub_dir;
          const status = item.status ?? item.audit_status ?? item.state;
          const visibility = item.visibility;
          return `- #${id} ${title}${slug ? ` (${slug})` : ""}${status ? ` [${status}]` : ""}${visibility ? ` · ${visibility}` : ""}`;
        });
        return { text: lines.join("\n"), data };
      }
      return { text: stdout || "No Bilibili Toys returned.", data };
    },
  },
  {
    name: "review",
    summary: "Inspect review status and rejection feedback for a Bilibili Toy",
    risk: "read",
    input: {
      type: "object",
      properties: {
        id: toyIdInput,
      },
    },
    async run(input, host) {
      let targetId = input.id;
      if (!targetId && host.project) {
        const { state } = await readState(host);
        if (state.toyId) targetId = String(state.toyId);
      }
      const args = targetId ? ["review-info", targetId] : ["review-info"];
      const { data, stdout } = await runToy(host, args);
      const text = typeof data === "string" ? data : data ? JSON.stringify(data, null, 2) : stdout || "No pending or rejected reviews.";
      return { text, data };
    },
  },
  {
    name: "stats",
    summary: "Fetch PV/UV, retention, and engagement stats for a Bilibili Toy",
    risk: "read",
    input: {
      type: "object",
      properties: {
        id: toyIdInput,
        days: { type: "integer", minimum: 1, maximum: 90, description: "Recent N days ending yesterday (mutually exclusive with from/to)" },
        from: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Start date YYYY-MM-DD (requires --to)" },
        to: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "End date YYYY-MM-DD (requires --from)" },
      },
    },
    async run(input, host) {
      if (input.days && (input.from || input.to)) {
        throw new Error("Pass either --days or --from/--to, not both.");
      }
      if ((input.from && !input.to) || (!input.from && input.to)) {
        throw new Error("--from and --to must be provided together (YYYY-MM-DD).");
      }
      const targetId = await resolveToyId(host, input.id);
      const args = ["stats", targetId];
      if (input.days) args.push("--days", String(input.days));
      if (input.from && input.to) args.push("--start", input.from, "--end", input.to);
      const { data, stdout } = await runToy(host, args);
      return { text: data ? JSON.stringify(data, null, 2) : stdout, data };
    },
  },
  {
    name: "videos",
    summary: "List videos bound to a Toy or search your own published Bilibili videos",
    risk: "read",
    input: {
      type: "object",
      properties: {
        mine: { type: "boolean", default: false, description: "Search your own published videos eligible for binding instead of listing bound videos" },
        id: toyIdInput,
        keyword: { type: "string", description: "Title keyword filter when --mine is set" },
        page: { type: "integer", minimum: 1, default: 1, description: "Page number when --mine is set" },
        size: { type: "integer", minimum: 1, maximum: 50, default: 20, description: "Items per page (max 50) when --mine is set" },
      },
    },
    async run(input, host) {
      let args;
      if (input.mine) {
        args = ["video", "mine", "--page", String(input.page), "--size", String(input.size)];
        if (input.keyword) args.push("--keyword", input.keyword);
      } else {
        const targetId = await resolveToyId(host, input.id);
        args = ["video", "list", targetId];
      }
      const { data, stdout } = await runToy(host, args);
      return { text: data ? JSON.stringify(data, null, 2) : stdout || "No videos found.", data };
    },
  },
  {
    name: "bind",
    summary: "Bind or unbind a Bilibili video (BV/av) to a Toy",
    description:
      "Binds a Bilibili video (BV ID like BV1xx411c7QG or numeric av ID) to a Toy so the Toy entry appears under that video page, or unbinds it with --unbind. One video can only bind to one Toy at a time.",
    risk: "public",
    positional: ["video"],
    input: {
      type: "object",
      properties: {
        video: { type: "string", pattern: "^(?:BV[A-Za-z0-9]+|\\d+)$", description: "Bilibili video BV ID or numeric av ID" },
        id: toyIdInput,
        unbind: { type: "boolean", default: false, description: "Unbind the video from the Toy instead of binding it" },
      },
      required: ["video"],
    },
    async run(input, host) {
      const targetId = await resolveToyId(host, input.id);
      const sub = input.unbind ? "unbind" : "bind";
      const { data, stdout } = await runToy(host, ["video", sub, input.video, "--toy", targetId]);
      return {
        text: `${input.unbind ? "Unbound" : "Bound"} video ${input.video} ${input.unbind ? "from" : "to"} Bilibili Toy #${targetId}.`,
        data: { action: sub, toyId: targetId, video: input.video, raw: data ?? stdout },
      };
    },
  },
];
