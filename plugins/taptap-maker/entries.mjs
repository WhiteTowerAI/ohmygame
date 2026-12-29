// TapTap Maker for OhMyGame: games in UrhoX and Lua on TapTap Maker, powered by Maker's official CLI and MCP server
// (@taptap/maker-mcp, contract 1.x >= 1.0.1). The CLI is downloaded once into `host.data` (checking official version
// and SHA-512 integrity on registry.npmjs.org with mirror acceleration in China and automatic fallback), alongside a
// private Python environment for Lua checks, and runs on OhMyGame's bundled Node. Sign-in stays where Maker keeps it
// (~/.taptap-maker). A project connects via Maker's `init`, which makes the folder that project's Git repository and
// writes `.maker-mcp/config.json`. Maker's output can hold tokens (a tokenized Git URL, account tokens): raw stderr
// and error stdout are never passed through.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";

export const MAKER_PACKAGE = "@taptap/maker-mcp";
export const MAKER_MAJOR = 1;
export const MAKER_MIN_VERSION = "1.0.1";
const OFFICIAL_REGISTRY = "https://registry.npmjs.org";
const MIRROR_REGISTRY = "https://registry.npmmirror.com";
const CHINA_TIMEZONES = new Set([
  "Asia/Shanghai",
  "Asia/Chongqing",
  "Asia/Harbin",
  "Asia/Urumqi",
  "Asia/Hong_Kong",
  "Asia/Macau",
  "Asia/Taipei",
  "PRC",
]);
const LUA_CHECKS = ["maker-lua-lsp==0.22.2", "watchdog==4.0.2"];
// A market plugin runs independently of the engine. Only this exact new-project file is ours to move.
const LOCAL_RULES = [".tmp/", "node_modules/", "dist/", ".DS_Store", ".env", ".env.*", "!.env.example"];
const DEFAULT_IGNORE = [".ohmygame/*", "!.ohmygame/canvas/", "!.ohmygame/media/", "!.ohmygame/assets.json", ...LOCAL_RULES, ""].join("\n");
const APP_FILES = ["/ohmygame.json", "/.ohmygame/", "/.taptap/"];
const HEADER = "# OhMyGame's own files, kept out of Maker builds";
/** Maker's tools that put the game or a test of it in front of people: `publish`, which asks first. */
export const PUBLIC_TOOLS = ["maker_build_current_directory", "generate_test_qrcode", "add_test_whitelist"];
/** Audited Maker MCP tools permitted on the ordinary `tool` entry; unknown newly-added upstream tools fail closed. */
export const SAFE_TOOLS = [
  "maker_status_lite",
  "maker_local_preview",
  "maker_open_workbench",
  "maker_workflow_preferences",
  "lua_lsp",
  "get_ad_config",
  "get_debug_feedbacks",
  "generate_resource_meta",
  "generate_image",
  "batch_generate_images",
  "batch_sound_effects",
  "create_3d_asset",
  "create_video_task",
];
const PREVIEW_ACTIONS = ["status", "install", "start", "refresh", "stop", "logs"];
const AUTHORIZATION_MISSING = /(?:PAT|JWT) (?:missing|not found)|not logged|login.*required|unauthorized|HTTP 40[13]|token.*expired/i;
/** Maker retires a preview whose window was closed: nothing failed, and it can start again. */
const RETIRED = /no longer running|stale session/i;
const MINUTE = 60_000;

const parseSemver = (raw) => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(raw ?? "").trim());
  return match ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] ?? "" } : null;
};

const compareSemver = (a, b) => {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (const key of ["major", "minor", "patch"]) if (pa[key] !== pb[key]) return pa[key] - pb[key];
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre, "en", { numeric: true });
};

const preferChinaMirror = () => {
  try {
    return CHINA_TIMEZONES.has(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return false;
  }
};

const cliRootsOf = (data) => [
  path.join(data, "tools", "node_modules", "@taptap", "maker-mcp"),
  path.join(data, "tools", "node_modules", "@taptap", "maker"),
];

function installedCliInfo(data) {
  for (const dir of cliRootsOf(data)) {
    const bin = path.join(dir, "bin", "taptap-maker");
    const pkgFile = path.join(dir, "package.json");
    if (!existsSync(bin) || !existsSync(pkgFile)) continue;
    return { dir, bin, pkgFile };
  }
  return null;
}

const cliOf = (data) => installedCliInfo(data)?.bin ?? path.join(data, "tools", "node_modules", "@taptap", "maker-mcp", "bin", "taptap-maker");
const pythonOf = (data) => path.join(data, "python", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
const WINDOWS_STORE_PYTHON = /[\\/]Microsoft[\\/]WindowsApps[\\/]python(?:3(?:\.\d+)?)?\.exe$/i;
const environment = (data) => ({ TAPTAP_MAKER_DISTRIBUTION: "ohmygame_plugin", TAPTAP_MAKER_PYTHON_BIN: pythonOf(data) });
const exists = (file) => stat(file).then(() => true, () => false);

async function readInstalledVersion(data) {
  const info = installedCliInfo(data);
  if (!info) return null;
  try {
    const metadata = JSON.parse(await readFile(info.pkgFile, "utf8"));
    const name = typeof metadata.name === "string" ? metadata.name : "";
    const version = typeof metadata.version === "string" ? metadata.version : "";
    if (!version) return null;
    const isModern = name === MAKER_PACKAGE && parseSemver(version)?.major === MAKER_MAJOR && compareSemver(version, MAKER_MIN_VERSION) >= 0;
    const isLegacy = name === "@taptap/maker" && Boolean(parseSemver(version));
    if (!isModern && !isLegacy) return null;
    return { name, version, bin: info.bin, modern: isModern };
  } catch {
    return null;
  }
}

async function cliReady(data) {
  return Boolean(await readInstalledVersion(data));
}

/** Whether the CLI and the Python for its Lua checks are in place; reads files only. */
const prepared = async (data) => (await cliReady(data)) && existsSync(pythonOf(data));

class MakerFailed extends Error {
  constructor(message, lines = []) {
    super(message);
    this.lines = lines;
  }
}

/** The JSON objects among `text`'s lines (init and login print one per step). */
const jsonLines = (text) =>
  text.split("\n").flatMap((line) => {
    try {
      const value = JSON.parse(line);
      return value && typeof value === "object" ? [value] : [];
    } catch {
      return [];
    }
  });

/**
 * Runs Maker's CLI and answers what it printed as JSON. With `report`, a failed command that still printed a report
 * (`{ state }`, as `preview status` does for a failed preview) answers it, so its own diagnosis shows.
 */
async function maker(host, args, { report = false, timeoutMs = 2 * MINUTE } = {}) {
  const ran = await host.run("node", [cliOf(host.data), ...args], { env: environment(host.data), progress: false, timeoutMs });
  if (ran.exitCode === 0) {
    try {
      return JSON.parse(ran.stdout);
    } catch {
      return { lines: jsonLines(ran.stdout) };
    }
  }
  const signedOut = AUTHORIZATION_MISSING.test(`${ran.stdout}\n${ran.stderr}`);
  if (report && !signedOut) {
    try {
      const value = JSON.parse(ran.stdout);
      if (value && (typeof value.state === "string" || typeof value.outcome === "string" || typeof value.status === "string")) return value;
    } catch {}
  }
  const lines = jsonLines(ran.stdout);
  if (signedOut) throw new MakerFailed("Your Maker sign-in is missing or expired. Sign in again: omg taptap-maker sign-in (or Sign in in the TapTap Maker panel).", lines);
  if (args[0] === "init" && /Conflicting local files:/.test(ran.stdout + ran.stderr))
    throw new MakerFailed("Maker found local files with the same paths as files in the remote game. Back up the conflicting files outside this folder, then resume the connection.", lines);
  // Its own output can hold a token (a Git address with one), so it isn't passed on.
  throw new MakerFailed(`Maker's \`${args.slice(0, 2).join(" ")}\` failed${ran.exitCode === null ? " (stopped)" : ` (exit ${ran.exitCode})`}. Check the network and the project, then try again.`, lines);
}

const needPrepared = async (host) => {
  if (!(await prepared(host.data))) throw new Error("Maker's tools aren't prepared yet: omg taptap-maker prepare (or Prepare in the TapTap Maker panel).");
};

async function doctor(host) {
  const result = await maker(host, ["lua-lsp", "doctor", "--json"]);
  if (!result?.ready) throw new Error("Maker's Lua checks aren't ready: run omg taptap-maker prepare again.");
}

// ── The download ────────────────────────────────────────────────────────────────────────────────────────────────

/** The files in a tar archive: regular files only, with ustar prefixes, GNU long names and pax paths. */
export function untar(archive) {
  const files = [];
  let longName;
  let pax = {};
  for (let at = 0; at + 512 <= archive.length; ) {
    const header = archive.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) => header.subarray(start, start + length).toString("utf8").replace(/\0[\s\S]*$/, "");
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156]);
    const prefix = field(345, 155);
    const name = longName ?? pax.path ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    const body = archive.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") longName = body.toString("utf8").replace(/\0[\s\S]*$/, "");
    else if (type === "x") pax = Object.fromEntries([...body.toString("utf8").matchAll(/^\d+ ([^=]+)=(.*)$/gm)].map((match) => [match[1], match[2]]));
    else if (type === "g") continue;
    else {
      longName = undefined;
      pax = {};
      if (type === "0" || type === "\0") files.push({ name, body });
    }
  }
  return files;
}

function verifySha512(bytes, integrity) {
  if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) return false;
  return createHash("sha512").update(bytes).digest("base64") === integrity.slice("sha512-".length);
}

/** Checks the npm package `tgz` against `integrity`, then puts its files (`package/…`) in `folder`. */
export async function unpack(tgz, integrity, folder) {
  if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) {
    throw new Error("Missing official SHA-512 integrity digest for Maker's CLI.");
  }
  if (!verifySha512(tgz, integrity)) throw new Error("The downloaded Maker CLI isn't the one this plugin checks for (its hash differs). Try again later.");
  await rm(folder, { recursive: true, force: true });
  const normalizedFolder = path.resolve(folder);
  for (const file of untar(gunzipSync(tgz))) {
    const relative = file.name.replace(/^package\//, "");
    const target = path.resolve(normalizedFolder, relative);
    if (!file.name.startsWith("package/") || path.isAbsolute(relative) || relative.split("/").includes("..") || !target.startsWith(`${normalizedFolder}${path.sep}`))
      throw new Error(`The Maker CLI package has a file outside it: ${file.name}`);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.body);
  }
}

async function fetchLatestMaker(host) {
  const response = await host.fetch(`${OFFICIAL_REGISTRY}/${MAKER_PACKAGE}/latest`, {
    headers: { accept: "application/json" },
    timeoutMs: 30_000,
    retries: 2,
  });
  if (!response.ok) throw new Error(`Couldn't check latest ${MAKER_PACKAGE} metadata from registry.npmjs.org (HTTP ${response.status}).`);
  const meta = await response.json();
  const version = typeof meta?.version === "string" ? meta.version.trim() : "";
  const integrity = typeof meta?.dist?.integrity === "string" ? meta.dist.integrity.trim() : "";
  const officialTarball = typeof meta?.dist?.tarball === "string" ? meta.dist.tarball.trim() : "";
  const parsed = parseSemver(version);
  if (meta?.name !== MAKER_PACKAGE || !parsed || parsed.major !== MAKER_MAJOR || compareSemver(version, MAKER_MIN_VERSION) < 0 || !integrity.startsWith("sha512-") || !officialTarball.startsWith(`${OFFICIAL_REGISTRY}/`)) {
    throw new Error(`Latest ${MAKER_PACKAGE} release (${version || "unknown"}) does not match compatible ${MAKER_MAJOR}.x (>= ${MAKER_MIN_VERSION}) contract.`);
  }
  const mirrorTarball = `${MIRROR_REGISTRY}/${MAKER_PACKAGE}/-/maker-mcp-${version}.tgz`;
  return { version, integrity, officialTarball, mirrorTarball };
}

async function downloadMakerTarball(host, { version, integrity, officialTarball, mirrorTarball }) {
  const urls = preferChinaMirror()
    ? [
        { source: "npmmirror", url: mirrorTarball },
        { source: "npmjs", url: officialTarball },
      ]
    : [
        { source: "npmjs", url: officialTarball },
        { source: "npmmirror", url: mirrorTarball },
      ];
  let lastError;
  for (const candidate of urls) {
    host.progress(`Downloading ${MAKER_PACKAGE} ${version} (${candidate.source})`);
    try {
      const response = await host.fetch(candidate.url, { timeoutMs: 3 * MINUTE, retries: 1 });
      if (!response.ok) {
        lastError = new Error(`HTTP ${response.status} from ${candidate.source}`);
        continue;
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!verifySha512(bytes, integrity)) {
        lastError = new Error(`SHA-512 mismatch from ${candidate.source}`);
        continue;
      }
      return { bytes, source: candidate.source };
    } catch (cause) {
      lastError = cause;
    }
  }
  throw new Error(`Couldn't download verified Maker CLI ${version} (${lastError?.message ?? "network error"}). Check the network and try again.`);
}

let preparing;
/** Downloads the latest compatible 1.x Maker CLI and makes the private Python environment, once for every project. */
async function prepare(host, options = {}) {
  const wantUpgrade = Boolean(options.upgrade);
  if (preparing) {
    const running = preparing;
    const result = await running.promise;
    if (!wantUpgrade || running.upgraded) return result;
  }
  const entry = {
    upgraded: wantUpgrade,
    promise: prepareNow(host, { upgrade: wantUpgrade }).finally(() => {
      if (preparing === entry) preparing = undefined;
    }),
  };
  preparing = entry;
  return entry.promise;
}

/**
 * The first Python 3.8 or later that runs, as `host.run`'s `at` and the arguments before its own: Windows' Store
 * aliases (which only offer to install it) last, and the `py` launcher asked for Python 3.
 */
async function findPython(host) {
  const found = (await host.which("python3", { all: true })) ?? [];
  for (const at of found.sort((a, b) => Number(WINDOWS_STORE_PYTHON.test(a)) - Number(WINDOWS_STORE_PYTHON.test(b)))) {
    const prefix = /^py(?:\.exe)?$/i.test(path.win32.basename(at)) ? ["-3"] : [];
    const ran = await host.run("python3", [...prefix, "-c", "import sys; assert sys.version_info >= (3, 8)"], { at, progress: false, timeoutMs: 15_000 }).catch(() => undefined);
    if (ran?.exitCode === 0) return { at, prefix };
  }
  throw new Error("Maker's Lua checks need Python 3.8 or later (python3). Install it from python.org, then prepare again.");
}

async function prepareNow(host, { upgrade = false } = {}) {
  const data = host.data;
  const active = path.join(data, "tools");
  const previous = path.join(data, "tools-previous");
  // Crash recovery: restore previous installation if an earlier upgrade died mid-swap.
  if (!existsSync(active) && existsSync(previous)) {
    await rename(previous, active);
  }
  const current = await readInstalledVersion(data);
  let installedVersion = current?.version;
  if (!current || upgrade || !current.modern) {
    host.progress(`Checking latest ${MAKER_PACKAGE} release`);
    const release = await fetchLatestMaker(host);
    if (!current || !current.modern || compareSemver(release.version, current.version) > 0) {
      const { bytes } = await downloadMakerTarball(host, release);
      const staging = path.join(data, "tools-download");
      try {
        await unpack(bytes, release.integrity, path.join(staging, "node_modules", "@taptap", "maker-mcp"));
        const hadActive = existsSync(active);
        if (hadActive) {
          await rm(previous, { recursive: true, force: true });
          await rename(active, previous);
        }
        try {
          await rename(staging, active);
          if (!(await cliReady(data))) throw new Error("Unpacked Maker CLI failed version check.");
          await rm(previous, { recursive: true, force: true });
        } catch (cause) {
          await rm(active, { recursive: true, force: true }).catch(() => {});
          if (hadActive && existsSync(previous)) {
            try {
              await rename(previous, active);
            } catch (restoreErr) {
              throw new Error(`${cause.message} (additionally failed to restore previous Maker CLI backup: ${restoreErr.message})`);
            }
          }
          throw cause;
        }
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => {});
      }
      installedVersion = release.version;
    }
  }
  if (!existsSync(pythonOf(data))) {
    host.progress("Making a Python environment for Maker's Lua checks");
    const python = await findPython(host);
    await rm(path.join(data, "python"), { recursive: true, force: true });
    const venv = await host.run("python3", [...python.prefix, "-m", "venv", path.join(data, "python")], { at: python.at, progress: false, timeoutMs: 5 * MINUTE });
    if (venv.exitCode !== 0) throw new Error("Couldn't make a Python environment for Maker. Check that your Python includes venv and pip.");
  }
  host.progress("Installing Maker's Lua checks");
  const pip = await host.run("maker-python", ["-m", "pip", "install", "--disable-pip-version-check", ...LUA_CHECKS], { progress: false, timeoutMs: 15 * MINUTE });
  if (pip.exitCode !== 0) {
    // Made again next time, not left half done.
    await rm(path.join(data, "python"), { recursive: true, force: true });
    throw new Error("Couldn't install Maker's Lua checks. Check the network and prepare again.");
  }
  await doctor(host);
  return { version: installedVersion ?? (await readInstalledVersion(data))?.version ?? MAKER_MIN_VERSION };
}

// ── The project ─────────────────────────────────────────────────────────────────────────────────────────────────

/** The Maker project the folder is connected to, from `.maker-mcp/config.json`; null when it isn't. */
async function binding(project) {
  try {
    const file = await realpath(path.join(project, ".maker-mcp", "config.json"));
    const relative = path.relative(await realpath(project), file);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("The Maker connection (.maker-mcp/config.json) leads outside the project.");
    const value = JSON.parse(await readFile(file, "utf8"));
    if (typeof value.project_id !== "string" || !value.project_id.trim()) throw new Error("The Maker connection (.maker-mcp/config.json) names no project.");
    return { id: value.project_id };
  } catch (cause) {
    if (cause.code === "ENOENT") return null;
    throw cause;
  }
}

/** The record of a create or connect for this folder, kept so a retry never makes a second Maker project. */
async function initialization(host) {
  const key = createHash("sha256").update(await realpath(host.project)).digest("hex");
  const file = path.join(host.data, "initializations", `${key}.json`);
  try {
    const state = JSON.parse(await readFile(file, "utf8"));
    return { file, state: state.completed ? undefined : state };
  } catch (cause) {
    if (cause.code === "ENOENT") return { file };
    throw cause;
  }
}

async function record(file, state) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(state));
  await rename(`${file}.tmp`, file);
}

/** The repository's `info/exclude`, also for a worktree or submodule (a `.git` file naming its Git folder). */
async function excludeFile(project) {
  const dotGit = path.join(project, ".git");
  const info = await stat(dotGit).catch(() => null);
  if (!info) return null;
  let folder = dotGit;
  if (info.isFile()) {
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, "utf8"));
    if (!pointer) return null;
    folder = path.resolve(project, pointer[1]);
    const common = await readFile(path.join(folder, "commondir"), "utf8").catch(() => "");
    if (common.trim()) folder = path.resolve(folder, common.trim());
  } else if (!info.isDirectory()) return null;
  return path.join(folder, "info", "exclude");
}

/** Keeps Next's own files out of Maker's commits; adds only what is missing. */
async function excludeAppFiles(project, keepDefaults = false) {
  const file = await excludeFile(project);
  if (!file) return;
  let current = await readFile(file, "utf8").catch((cause) => {
    if (cause.code === "ENOENT") return "";
    throw cause;
  });
  // compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-03-07. The canvas was OhMyGame's `canvas/` and was
  // excluded under the header; it is in .ohmygame now, and a `canvas/` there is the game's own, which Maker must build.
  // An old canvas the engine hasn't moved yet (it moves on the first read) stays excluded until then.
  let raw = current.split(/\r?\n/);
  const oldCanvas = existsSync(path.join(project, "canvas", "index.json")) && existsSync(path.join(project, "canvas", "boards"));
  if (!oldCanvas) {
    let block = false;
    const kept = raw.filter((line) => {
      if (line === HEADER) return (block = true);
      if (block && line === "/canvas/") return false;
      if (!APP_FILES.includes(line)) block = false;
      return true;
    });
    if (kept.length !== raw.length) {
      raw = kept;
      current = raw.join("\n");
      await writeFile(file, current);
    }
  }
  const lines = raw.map((line) => line.replace(/(?<!\\) +$/, ""));
  const hasDefaults = !keepDefaults || LOCAL_RULES.every((rule) => lines.includes(rule));
  // An entry holds when no negation follows it: Git's last matching rule wins.
  const missing = APP_FILES.filter((entry) => {
    const at = lines.lastIndexOf(entry);
    return at < 0 || lines.slice(at + 1).some((line) => line.startsWith("!"));
  });
  const add = [];
  if (!hasDefaults) add.push(...LOCAL_RULES);
  // Put APP_FILES after LOCAL_RULES so LOCAL_RULES's trailing `!.env.example` never trails APP_FILES.
  if (missing.length || !hasDefaults) add.push(HEADER, ...(missing.length ? missing : APP_FILES));
  if (!add.length) return;
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${current && !current.endsWith("\n") ? "\n" : ""}${add.join("\n")}\n`);
}

/** Maker makes the folder its project's repository, replacing a remote and branch: a folder that is one already is left alone. */
async function notARepository(project) {
  if (await exists(path.join(project, ".git")))
    throw new Error("This project's folder is already a Git repository. Maker would replace its remote and branch, so connect Maker from a project that isn't one.");
}

const projectList = (value) => {
  if (!Array.isArray(value)) throw new Error("Maker answered no project list.");
  return value.map((item) => ({ id: String(item.id), name: String(item.name ?? item.id) }));
};

async function ignoreInfo(file) {
  try {
    return await lstat(file);
  } catch (cause) {
    if (cause.code !== "ENOENT") throw cause;
  }
}

// Restores OhMyGame's starter `.gitignore` only if Maker did not write one; never overwrites existing files.
async function restoreDefaultIgnore(file) {
  try {
    await writeFile(file, DEFAULT_IGNORE, { flag: "wx" });
  } catch (cause) {
    if (cause.code !== "EEXIST") throw cause;
  }
}

async function checkout(host, kept, projectId, name, current) {
  const file = path.join(host.project, ".gitignore");
  const pending = kept.state;
  if (pending?.checkedOut && current) return pending;
  const info = await ignoreInfo(file);
  const starter = info?.isFile() && info.size === DEFAULT_IGNORE.length && (await readFile(file, "utf8")) === DEFAULT_IGNORE;
  if (info && !starter)
    throw new Error("This folder has its own .gitignore. Back it up outside the project and move it aside before retrying. Your file is unchanged.");

  const restoreIgnore = starter || Boolean(pending?.restoreIgnore);
  const progress = { projectId, defaultIgnore: starter || pending?.defaultIgnore, ...(restoreIgnore ? { restoreIgnore: true } : {}) };
  await record(kept.file, progress);
  if (starter) {
    try {
      await rm(file);
    } catch (cause) {
      // Maker never ran. An empty create record would incorrectly block the next attempt.
      if (!pending) await rm(kept.file);
      throw cause;
    }
  }
  try {
    await runInit(host, kept.file, progress, name);
  } finally {
    if (restoreIgnore) {
      await restoreDefaultIgnore(file);
      delete progress.restoreIgnore;
      await record(kept.file, progress);
    }
  }
  return progress;
}

async function runInit(host, journal, progress, name) {
  const selection = progress.projectId ? ["--app-id", progress.projectId] : ["--create", "--name", name.trim()];
  const installed = await readInstalledVersion(host.data);
  const extraFlags = installed?.modern ? ["--no-open"] : [];
  let lines = [];
  try {
    lines = (await maker(host, ["init", ...selection, "--target-dir", host.project, "--skip-mcp-install", "--skip-confirm", ...extraFlags, "--json"], { timeoutMs: 30 * MINUTE })).lines ?? [];
    progress.checkedOut = true;
  } catch (cause) {
    lines = cause.lines ?? [];
    throw cause;
  } finally {
    // Maker can return the new id even when the checkout itself failed.
    const made = lines.find((line) => line.step === "app" && typeof line.data?.app_id === "string");
    if (made) progress.projectId = made.data.app_id;
    await record(journal, progress);
  }
}

// Guard per project folder across the entire decision, including the account check.
const initializing = new Set();
async function initialize({ project, name }, host) {
  const kept = await initialization(host);
  if (initializing.has(kept.file)) throw new Error("Maker is already connecting this folder.");
  initializing.add(kept.file);
  try {
    await needPrepared(host);
    const current = await binding(host.project);
    const pending = kept.state;
    if (current && project && current.id !== project) throw new Error(`This project is connected to the Maker project ${current.id} already.`);
    if (current && !pending) return describe(host);
    const projectId = project ?? current?.id ?? pending?.projectId;
    const hasGit = await exists(path.join(host.project, ".git"));
    if (pending?.projectId && projectId !== pending.projectId && (current || hasGit))
      throw new Error("Finish connecting the previously selected Maker project before choosing another.");
    if (pending && !projectId) throw new Error("A create here stopped before Maker said which project it made. Look for it with omg taptap-maker projects and connect it, instead of making another.");
    if (!current && !pending?.projectId) await notARepository(host.project);
    await doctor(host);
    if (project && !current && !projectList(await maker(host, ["apps", "--json"])).some((each) => each.id === project))
      throw new Error(`Your Maker account has no project ${project}: omg taptap-maker projects lists them.`);
    host.progress(projectId ? "Connecting the Maker project" : "Making the Maker project");
    const progress = await checkout(host, kept, projectId, name, current);
    const connected = await binding(host.project);
    if (!connected || (progress.projectId && connected.id !== progress.projectId)) throw new Error("Maker's init finished without connecting the selected project. Try again.");
    await excludeAppFiles(host.project, progress.defaultIgnore);
    await record(kept.file, { projectId: connected.id, completed: true });
    return describe(host);
  } finally {
    initializing.delete(kept.file);
  }
}

/** The account's state and the folder's Maker project, with its name when the account has it. */
async function status(host) {
  const { state: pending } = await initialization(host);
  let project = pending ? null : await binding(host.project);
  const folder = path.basename(host.project);
  const installed = await readInstalledVersion(host.data);
  const result = (connection) => ({
    connection,
    project,
    folder,
    ...(installed ? { cliVersion: installed.version, cliPackage: installed.name } : {}),
    ...(pending ? { unfinished: true, resumeId: pending.projectId } : {}),
  });
  if (!(await prepared(host.data))) return result("needs-setup");
  try {
    await doctor(host);
  } catch {
    return result("needs-setup");
  }
  try {
    const available = projectList(await maker(host, ["apps", "--json"]));
    const name = project && available.find((item) => item.id === project.id)?.name;
    if (name && name !== project.id) project = { ...project, name };
    return result("ready");
  } catch (cause) {
    if (/sign-in is missing/.test(cause.message)) return result("needs-auth");
    throw cause;
  }
}

async function describe(host) {
  const state = await status(host);
  return { text: said(state), data: state };
}

function said(state) {
  if (state.connection === "needs-setup") return "Maker's tools aren't prepared yet: omg taptap-maker prepare downloads them (once, for every project).";
  if (state.connection === "needs-auth") return "Not signed in to Maker: omg taptap-maker sign-in (it opens the browser).";
  if (!state.project)
    return state.unfinished
      ? "Connecting this project to Maker stopped partway: run the same create or connect again to finish it."
      : "This project isn't connected to a Maker project yet: omg taptap-maker create <name>, or omg taptap-maker connect <id> (omg taptap-maker projects lists them).";
  return `Maker is ready. This project is the Maker project ${state.project.name ? `"${state.project.name}" (${state.project.id})` : state.project.id}.`;
}

/** Ready to work on the game: prepared and connected. */
async function needConnected(host) {
  await needPrepared(host);
  const pending = (await initialization(host)).state;
  if (!(await binding(host.project)) || pending) throw new Error("This project isn't connected to a Maker project yet: omg taptap-maker create <name> or connect <id>, or the TapTap Maker panel.");
  await excludeAppFiles(host.project);
}

// ── The preview ─────────────────────────────────────────────────────────────────────────────────────────────────

function previewState(value, logs = false) {
  const missing = value.install_state !== "ready" && !value.executable;
  const retired = !value.process_alive && RETIRED.test(String(value.error ?? ""));
  const state = value.process_alive ? "running" : missing ? "missing" : value.state === "failed" && !retired ? "error" : "stopped";
  return {
    status: state,
    ...(value.error && !retired ? { message: String(value.error).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"<>]+/gi, (address) => address.replace(/\/\/[^/@\s]*@/, "//").replace(/[?#].*$/, "")).slice(0, 2000) } : {}),
    ...(logs ? { logs: (Array.isArray(value.logs) ? value.logs.map((line) => (typeof line === "string" ? line : String(line?.text ?? ""))).join("\n") : "").slice(-16_000) } : {}),
  };
}

async function preview(host, action) {
  const run = (name, options) => maker(host, ["preview", name, "--target-dir", host.project, ...(name === "logs" ? ["--tail", "--limit", "100"] : []), "--json"], { timeoutMs: 15 * MINUTE, ...options });
  if (action === "status" || action === "logs") return previewState(await run(action, { report: true }), action === "logs");
  const failure = await run(action).then(
    () => undefined,
    (cause) => cause,
  );
  if (/sign-in is missing/.test(failure?.message ?? "")) throw failure;
  // Status says what happened; the runtime's identity is Maker's, never guessed here.
  const value = await run("status", { report: true });
  const done = action === "stop" ? !value.process_alive : action === "install" ? value.install_state === "ready" || Boolean(value.executable) : value.process_alive;
  if (failure && !done && !value.error) throw failure;
  return previewState(value);
}

const PREVIEW_SAID = {
  running: "The game is running in Maker Runtime's window.",
  stopped: "The preview isn't running.",
  missing: "Maker Runtime isn't installed: omg taptap-maker preview install.",
  error: "The preview didn't start.",
};

// ── Maker's tools ───────────────────────────────────────────────────────────────────────────────────────────────

const server = (host) => ({ program: "node", args: [cliOf(host.data)], env: environment(host.data), timeoutMs: 60 * MINUTE });

async function tools(host) {
  const listed = await host.mcp(server(host), "tools/list");
  return (listed?.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description ?? "",
    inputSchema: tool.inputSchema ?? { type: "object" },
    public: PUBLIC_TOOLS.includes(tool.name),
    allowed: SAFE_TOOLS.includes(tool.name) || PUBLIC_TOOLS.includes(tool.name),
  }));
}

async function resources(host) {
  const listed = await host.mcp(server(host), "resources/list");
  return (listed?.resources ?? []).map((item) => ({
    uri: String(item.uri),
    ...(item.name ? { name: String(item.name) } : {}),
    ...(item.description ? { description: String(item.description) } : {}),
    ...(item.mimeType ? { mimeType: String(item.mimeType) } : {}),
  }));
}

async function readResource(host, uri) {
  const result = await host.mcp(server(host), "resources/read", { uri });
  const contents = (result?.contents ?? []).map((item) => ({
    uri: String(item.uri ?? uri),
    ...(item.mimeType ? { mimeType: String(item.mimeType) } : {}),
    ...(typeof item.text === "string" ? { text: item.text } : {}),
    ...(typeof item.blob === "string" ? { blob: item.blob } : {}),
  }));
  const text = contents
    .map((item) => (typeof item.text === "string" ? item.text : `[binary ${item.mimeType ?? "data"}]`))
    .join("\n\n")
    .trim();
  if (!text) throw new Error(`Maker returned no content for ${uri}. omg taptap-maker resources lists available URIs.`);
  return { text, data: { uri, contents } };
}

/** Checks ahead/behind against Maker's origin/main without changing local files. */
async function gitStatus(host) {
  const raw = await maker(host, ["git", "status", "--target-dir", host.project], { report: true, timeoutMs: 30_000 });
  if (!raw || typeof raw !== "object") return undefined;
  const behindCount = Number(raw.behindCount ?? raw.behind ?? 0) || 0;
  const aheadCount = Number(raw.aheadCount ?? raw.ahead ?? 0) || 0;
  const state = typeof raw.status === "string" ? raw.status : undefined;
  return { status: state ?? (behindCount > 0 ? "needs_pull" : "up_to_date"), aheadCount, behindCount };
}

/** Pulls remote Maker commits (such as follow-up commits after a build) via Maker's own `git sync`. */
async function gitSync(host) {
  const raw = await maker(host, ["git", "sync", "--target-dir", host.project], { report: true, timeoutMs: 5 * MINUTE });
  const outcome = typeof raw?.outcome === "string" ? raw.outcome : undefined;
  const conflictFiles = Array.isArray(raw?.conflictFiles) ? raw.conflictFiles.map(String) : [];
  const pulled = Number(raw?.pulled ?? raw?.pulledCount ?? raw?.behindCount ?? 0) || 0;
  if (!outcome && pulled === 0) {
    throw new MakerFailed("Maker's `git sync` returned an unexpected response. Inspect local Git status and try again.", Array.isArray(raw?.lines) ? raw.lines : []);
  }
  const resolved = outcome ?? "updated";
  const data = {
    outcome: resolved,
    ...(pulled > 0 ? { pulled } : {}),
    ...(conflictFiles.length ? { conflictFiles } : {}),
  };
  if (resolved === "conflict") {
    const files = conflictFiles.length ? `: ${conflictFiles.join(", ")}` : "";
    return { text: `Sync stopped due to merge conflicts (merge aborted; local files unchanged)${files}. Resolve the conflicts, commit, then run omg taptap-maker sync again.`, data };
  }
  if (resolved === "blocked") {
    return { text: "Sync is blocked and could not finish cleanly. Inspect local Git status before retrying.", data };
  }
  if (resolved === "unavailable") {
    return { text: "Could not reach TapTap Maker remote right now. Check your network and sign-in, then try `omg taptap-maker sync` again.", data };
  }
  if (resolved === "ahead") {
    return { text: "Local main is ahead of TapTap Maker with no new remote commits to pull.", data };
  }
  if (resolved === "updated" || resolved === "merged" || resolved === "fast_forwarded" || pulled > 0) {
    return { text: pulled > 0 ? `Synced with TapTap Maker (pulled ${pulled} remote ${pulled === 1 ? "commit" : "commits"}).` : "Synced with TapTap Maker.", data };
  }
  if (resolved === "up_to_date" || resolved === "already_up_to_date" || resolved === "noop") {
    return { text: "Already up to date with TapTap Maker.", data };
  }
  return { text: `Sync ended with outcome "${resolved}". Inspect local Git status before retrying.`, data };
}

/** Calls one of Maker's tools in this project, with the project as its `target_dir` where it takes one. */
async function callTool(host, name, given) {
  const tool = (await tools(host)).find((each) => each.name === name);
  if (!tool) throw new Error(`Maker has no tool ${name}. omg taptap-maker tools lists them.`);
  const takes = tool.inputSchema?.properties ?? {};
  const args = { ...given, ...("target_dir" in takes && !given?.target_dir ? { target_dir: host.project } : {}) };
  const result = await host.mcp(server(host), "tools/call", { name, arguments: args });
  const text = (result?.content ?? [])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n")
    .trim();
  if (result?.isError) throw new Error(`Maker's ${name} failed: ${text || "no reason given"}`);
  const files = [];
  for (const [index, item] of (result?.content ?? []).entries())
    if (item.type === "image" && typeof item.data === "string") files.push(await host.save(`${name}-${Date.now()}-${index}.${item.mimeType === "image/jpeg" ? "jpg" : "png"}`, Buffer.from(item.data, "base64")));
  return { text: text || `Maker's ${name} finished.`, data: { tool: name, ...(result?.structuredContent !== undefined ? { result: result.structuredContent } : {}) }, ...(files.length ? { files } : {}) };
}

const toolInput = (names) => ({
  type: "object",
  properties: {
    name: { type: "string", description: "The Maker tool, as omg taptap-maker tools lists it", ...(names ? { enum: names } : {}) },
    arguments: { type: "object", description: "Its input, as its schema says; target_dir is this project unless given" },
  },
  required: ["name"],
});

// ── The entries ─────────────────────────────────────────────────────────────────────────────────────────────────

export default [
  {
    name: "status",
    summary: "Whether Maker is ready here: its tools prepared, signed in, this project connected to a Maker project",
    risk: "read",
    scope: "project",
    input: { type: "object", properties: {} },
    run: (_input, host) => describe(host),
  },
  {
    name: "prepare",
    summary: "Download or upgrade Maker's CLI (@taptap/maker-mcp) and its Lua checks (needs Python 3.8 or later)",
    description: `Downloads the latest compatible ${MAKER_PACKAGE} ${MAKER_MAJOR}.x (>= ${MAKER_MIN_VERSION}) release from npm (verified against official registry.npmjs.org SHA-512 with mirror acceleration in China) into the plugin's folder and makes a Python environment there with maker-lua-lsp. Pass --upgrade to update an existing installation.`,
    risk: "write",
    scope: "global",
    input: {
      type: "object",
      properties: {
        upgrade: { type: "boolean", default: false, description: "Check npm for a newer compatible @taptap/maker-mcp 1.x release and upgrade" },
      },
    },
    async run(input, host) {
      const { version } = await prepare(host, { upgrade: Boolean(input.upgrade) });
      return { text: `Maker's CLI ${version} and its Lua checks are ready. Next: omg taptap-maker sign-in, if not signed in yet.`, data: { version } };
    },
  },
  {
    name: "sign_in",
    command: ["sign-in"],
    summary: "Sign in to your Maker account in the browser",
    description: "Maker's CLI opens its sign-in page in the browser and waits (up to 15 minutes) for it to finish. The sign-in stays where Maker keeps it (~/.taptap-maker), for every project.",
    risk: "write",
    scope: "global",
    input: { type: "object", properties: {} },
    async run(_input, host) {
      await needPrepared(host);
      host.progress("Finish signing in to Maker in the browser");
      await maker(host, ["login", "--json"], { timeoutMs: 15 * MINUTE });
      projectList(await maker(host, ["apps", "--json"]));
      return { text: "Signed in to Maker.", data: { signedIn: true } };
    },
  },
  {
    name: "projects",
    summary: "List the Maker projects your account has",
    risk: "read",
    scope: "global",
    input: { type: "object", properties: {} },
    async run(_input, host) {
      await needPrepared(host);
      const projects = projectList(await maker(host, ["apps", "--json"]));
      return { text: projects.length ? projects.map((each) => `${each.id}  ${each.name}`).join("\n") : "Your Maker account has no projects yet: omg taptap-maker create <name> makes one.", data: { projects } };
    },
  },
  {
    name: "create",
    summary: "Make a new Maker project and connect this project to it",
    description: "Creates the Maker project on your account, then makes this folder its Git repository (files already here stay, unless the Maker project has files at the same paths). A folder that is a Git repository already is refused. A create that stopped partway finishes instead of making a second one.",
    risk: "public",
    scope: "project",
    positional: ["name"],
    input: { type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 100, description: "The Maker project's name" } }, required: ["name"] },
    run: ({ name }, host) => initialize({ name }, host),
  },
  {
    name: "connect",
    summary: "Connect this project to one of your Maker projects",
    description: "Makes this folder the Maker project's Git repository and gets its files (files already here stay, unless the Maker project has files at the same paths). A folder that is a Git repository already is refused. omg taptap-maker projects lists the ids.",
    risk: "write",
    scope: "project",
    positional: ["project"],
    input: { type: "object", properties: { project: { type: "string", minLength: 1, maxLength: 200, description: "The Maker project's id" } }, required: ["project"] },
    run: ({ project }, host) => initialize({ project }, host),
  },
  {
    name: "preview",
    summary: "Run the game in Maker Runtime's own window: status, install, start, refresh, stop or logs",
    description: "start opens the game in its own window; refresh starts it again with the latest files (the game's state starts over); stop closes it; logs gives the last 100 lines; install downloads Maker Runtime (once, for every project). Stop a preview you started for a check; don't start one the person stopped.",
    risk: "write",
    scope: "project",
    positional: ["action"],
    input: { type: "object", properties: { action: { type: "string", enum: PREVIEW_ACTIONS, default: "status" } } },
    async run(input, host) {
      await needConnected(host);
      const state = await preview(host, input.action ?? "status");
      return { text: [PREVIEW_SAID[state.status], state.message, state.logs].filter(Boolean).join("\n"), data: state };
    },
  },
  {
    name: "tools",
    summary: "List Maker's own tools (images, sounds, music, 3D, video, builds…) with their inputs",
    description: "omg taptap-maker tool <name> --arguments '{...}' runs an audited tool; the ones that put the game in front of people (builds, test links, the test whitelist) go through omg taptap-maker publish.",
    risk: "read",
    scope: "project",
    input: { type: "object", properties: {} },
    async run(_input, host) {
      await needConnected(host);
      const listed = await tools(host);
      return {
        text: listed.map((tool) => `${tool.name}${tool.public ? " (publish)" : tool.allowed ? "" : " (unaudited)"}: ${tool.description.split("\n")[0]}`).join("\n") || "Maker listed no tools.",
        data: { tools: listed },
      };
    },
  },
  {
    name: "tool",
    summary: "Run an audited Maker MCP tool in this project",
    risk: "write",
    scope: "project",
    positional: ["name"],
    input: toolInput(),
    async run(input, host) {
      if (PUBLIC_TOOLS.includes(input.name)) throw new Error(`${input.name} puts the game in front of people: run it with omg taptap-maker publish ${input.name}.`);
      if (!SAFE_TOOLS.includes(input.name)) throw new Error(`Maker tool "${input.name}" is not in the audited allowlist for automatic execution. Update the taptap-maker plugin after reviewing its risk level.`);
      await needConnected(host);
      return callTool(host, input.name, input.arguments);
    },
  },
  {
    name: "resources",
    summary: "List Maker's MCP resources and guides (such as maker://ads-integration-guide)",
    description: "omg taptap-maker resource <uri> reads one of the listed resources.",
    risk: "read",
    scope: "project",
    input: { type: "object", properties: {} },
    async run(_input, host) {
      await needConnected(host);
      const listed = await resources(host);
      return {
        text: listed.map((item) => `${item.uri}${item.description ? `: ${item.description.split("\n")[0]}` : item.name ? `: ${item.name}` : ""}`).join("\n") || "Maker listed no resources.",
        data: { resources: listed },
      };
    },
  },
  {
    name: "resource",
    summary: "Read one of Maker's MCP resources (such as maker://ads-integration-guide)",
    risk: "read",
    scope: "project",
    positional: ["uri"],
    input: {
      type: "object",
      properties: { uri: { type: "string", minLength: 1, description: "The resource URI, as omg taptap-maker resources lists it" } },
      required: ["uri"],
    },
    async run({ uri }, host) {
      await needConnected(host);
      return readResource(host, uri);
    },
  },
  {
    name: "sync",
    summary: "Pull remote Maker commits into this project (such as follow-up commits added after a build)",
    description: "Runs Maker's `git sync` to fetch and fast-forward or merge origin/main while keeping local uncommitted edits. Aborts cleanly and reports conflictFiles if remote changes conflict with local commits.",
    risk: "write",
    scope: "project",
    input: { type: "object", properties: {} },
    async run(_input, host) {
      await needConnected(host);
      return gitSync(host);
    },
  },
  {
    name: "publish",
    summary: "Submit a Maker build, make a test link, or add testers: Maker's tools that put the game in front of people",
    description: "maker_build_current_directory commits and pushes the project's main branch, then builds a Spark package on Maker (this does not submit to the TapTap Store; use the `taptap` plugin for store review); generate_test_qrcode makes a test link; add_test_whitelist adds testers. Only when the person asks for it.",
    risk: "public",
    scope: "project",
    positional: ["name"],
    input: toolInput(PUBLIC_TOOLS),
    async run(input, host) {
      await needConnected(host);
      const result = await callTool(host, input.name, input.arguments);
      if (input.name === "maker_build_current_directory") {
        const pending = await gitStatus(host).catch(() => undefined);
        if (pending && (pending.status === "needs_pull" || pending.behindCount > 0)) {
          const count = pending.behindCount;
          const what = count > 0 ? `${count} remote ${count === 1 ? "commit" : "commits"}` : "remote changes";
          const pronoun = count === 1 ? "it" : "them";
          return {
            ...result,
            text: `${result.text}\nMaker added ${what} after the build. Run \`omg taptap-maker sync\` to pull ${pronoun} locally.`,
            data: { ...result.data, syncPending: pending },
          };
        }
      }
      return result;
    },
  },
];
