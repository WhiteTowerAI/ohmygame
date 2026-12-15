// TapTap Maker for OhMyGame Next: games in UrhoX and Lua on TapTap Maker, made with Maker's own CLI and MCP server
// (@taptap/maker, pinned below). The CLI is downloaded once into the plugin's folder and checked against the
// registry's hash, with a private Python environment for its Lua checks; it runs on the Node that runs OhMyGame. Its
// sign-in stays where Maker keeps it (~/.taptap-maker). A project is connected to a Maker project by Maker's `init`,
// which makes the folder that project's Git repository and writes `.maker-mcp/config.json`. The game runs in Maker
// Runtime's own window. Maker's tools (images, sounds, builds…) come from its MCP server, through `host.mcp`.
// Maker's output can hold tokens (a Git address with one, the account's): none of it is shown, only what it reports
// as JSON on success, and our own words on failure. Rewritten from OhMyGame's plugin (ohmygame-plugins,
// plugins/taptap-maker), which runs the same CLI the same way.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";

export const MAKER_VERSION = "0.0.39";
const MAKER_TARBALL = `https://registry.npmjs.org/@taptap/maker/-/maker-${MAKER_VERSION}.tgz`;
/** The registry's `dist.integrity` for that version. */
export const MAKER_INTEGRITY = "sha512-T91tiu63hKFeQBCk75Weaef1KHrtQLqVeWDvZF4C3q74+9fOV1t9wcrCE+5HuQNnlEUDeYTrYRxNzYa1Co+uNw==";
const LUA_CHECKS = ["maker-lua-lsp==0.22.2", "watchdog==4.0.2"];
/** What Next keeps in a project, which Maker's builds (it commits what Git doesn't ignore) must leave out. */
// A market plugin runs independently of the engine. Only this exact new-project file is ours to move.
const LOCAL_RULES = [".tmp/", "node_modules/", "dist/", ".DS_Store", ".env", ".env.*", "!.env.example"];
const DEFAULT_IGNORE = [".ohmygame/*", "!.ohmygame/canvas/", "!.ohmygame/media/", "!.ohmygame/assets.json", ...LOCAL_RULES, ""].join("\n");
const APP_FILES = ["/ohmygame.json", "/.ohmygame/"];
const HEADER = "# OhMyGame's own files, kept out of Maker builds";
/** Maker's tools that put the game or a test of it in front of people: `publish`, which asks first. */
export const PUBLIC_TOOLS = ["maker_build_current_directory", "generate_test_qrcode", "add_test_whitelist"];
const PREVIEW_ACTIONS = ["status", "install", "start", "refresh", "stop", "logs"];
const AUTHORIZATION_MISSING = /(?:PAT|JWT) (?:missing|not found)|not logged|login.*required|unauthorized|HTTP 40[13]|token.*expired/i;
/** Maker retires a preview whose window was closed: nothing failed, and it can start again. */
const RETIRED = /no longer running|stale session/i;
const MINUTE = 60_000;

const cliOf = (data) => path.join(data, "tools", "node_modules", "@taptap", "maker", "bin", "taptap-maker");
const pythonOf = (data) => path.join(data, "python", "bin", "python");
const environment = (data) => ({ TAPTAP_MAKER_DISTRIBUTION: "ohmygame_plugin", TAPTAP_MAKER_PYTHON_BIN: pythonOf(data) });
const exists = (file) => stat(file).then(() => true, () => false);

async function cliReady(data) {
  try {
    const metadata = JSON.parse(await readFile(path.join(data, "tools", "node_modules", "@taptap", "maker", "package.json"), "utf8"));
    return metadata.version === MAKER_VERSION && existsSync(cliOf(data));
  } catch {
    return false;
  }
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
      if (value && typeof value.state === "string") return value;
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

/** Checks the npm package `tgz` against `integrity`, then puts its files (`package/…`) in `folder`. */
export async function unpack(tgz, integrity, folder) {
  const [algorithm, expected] = integrity.split(/-(.*)/s);
  if (createHash(algorithm).update(tgz).digest("base64") !== expected) throw new Error("The downloaded Maker CLI isn't the one this plugin checks for (its hash differs). Try again later.");
  await rm(folder, { recursive: true, force: true });
  for (const file of untar(gunzipSync(tgz))) {
    const relative = file.name.replace(/^package\//, "");
    const target = path.join(folder, relative);
    if (!file.name.startsWith("package/") || path.isAbsolute(relative) || !target.startsWith(`${folder}${path.sep}`)) throw new Error(`The Maker CLI package has a file outside it: ${file.name}`);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.body);
  }
}

let preparing;
/** Downloads the pinned CLI and makes the private Python environment, once for every project. */
function prepare(host) {
  preparing ??= prepareNow(host).finally(() => (preparing = undefined));
  return preparing;
}

async function prepareNow(host) {
  const data = host.data;
  if (!(await cliReady(data))) {
    host.progress(`Downloading Maker's CLI ${MAKER_VERSION}`);
    const response = await host.fetch(MAKER_TARBALL);
    if (!response.ok) throw new Error(`Couldn't download Maker's CLI (HTTP ${response.status}). Check the network and try again.`);
    const staging = path.join(data, "tools-download");
    await unpack(Buffer.from(await response.arrayBuffer()), MAKER_INTEGRITY, path.join(staging, "node_modules", "@taptap", "maker"));
    await rm(path.join(data, "tools"), { recursive: true, force: true });
    await rename(staging, path.join(data, "tools"));
  }
  if (!existsSync(pythonOf(data))) {
    host.progress("Making a Python environment for Maker's Lua checks");
    const found = await host.run("python3", ["-c", "import sys; assert sys.version_info >= (3, 8)"], { progress: false });
    if (found.exitCode !== 0) throw new Error("Maker's Lua checks need Python 3.8 or later (python3). Install it from python.org, then prepare again.");
    await rm(path.join(data, "python"), { recursive: true, force: true });
    const venv = await host.run("python3", ["-m", "venv", path.join(data, "python")], { progress: false, timeoutMs: 5 * MINUTE });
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
    return { file, state: JSON.parse(await readFile(file, "utf8")) };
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
  // An entry holds when no negation follows it: Git's last matching rule wins.
  const missing = APP_FILES.filter((entry) => {
    const at = lines.lastIndexOf(entry);
    return at < 0 || lines.slice(at + 1).some((line) => line.startsWith("!"));
  });
  // Put the defaults before the app block: its final negation must not invalidate that block.
  if (missing.length) missing.unshift(HEADER);
  if (keepDefaults && !current.includes(LOCAL_RULES.join("\n"))) missing.unshift(...LOCAL_RULES);
  if (!missing.length) return;
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${current && !current.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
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

// Maker refuses even an identical untracked file at a checkout path. Journal the default before
// removing it. Never follow a symlink, replace a checkout's file, or replace an edit made during init.
const initializing = new Set();

async function restoreIgnore(file) {
  try {
    await writeFile(file, DEFAULT_IGNORE, { flag: "wx" });
  } catch (cause) {
    if (cause.code !== "EEXIST") throw cause;
  }
}

async function defaultIgnore(file, resuming) {
  const info = await lstat(file).catch((cause) => {
    if (cause.code !== "ENOENT") throw cause;
  });
  if (!info) return false;
  if (info.isFile() && info.size === DEFAULT_IGNORE.length && (await readFile(file, "utf8")) === DEFAULT_IGNORE) return true;
  // After checkout Maker fetches without checking out again. Leave its file in place.
  if (resuming && info.isFile() && await exists(path.join(path.dirname(file), ".git", "index"))) return false;
  throw new Error("This folder has its own .gitignore. Back it up outside the project and move it aside before retrying. Your file is unchanged.");
}

/** Maker's `init` for this folder. A retry uses the selected project even when checkout failed. */
async function initialize(host, selection, kept) {
  if (initializing.has(kept.file)) throw new Error("Maker is already connecting this folder.");
  initializing.add(kept.file);
  try {
    const file = path.join(host.project, ".gitignore");
    const pending = kept.state?.completed ? undefined : kept.state;
    const projectId = selection[0] === "--app-id" ? selection[1] : undefined;
    if (pending?.projectId && projectId !== pending.projectId)
      throw new Error("Finish connecting the previously selected Maker project before choosing another.");
    const move = await defaultIgnore(file, pending);
    const progress = { projectId, defaultIgnore: move || pending?.defaultIgnore };
    // A concurrent request may have finished while this one was checking the account.
    const latest = await initialization(host);
    if (JSON.stringify(latest.state) !== JSON.stringify(kept.state)) throw new Error("The Maker connection changed. Check its status before retrying.");
    await checkout(host, selection, kept.file, progress, move);
    const connected = await binding(host.project);
    if (!connected) throw new Error("Maker's init finished without connecting the folder. Try again.");
    await excludeAppFiles(host.project, progress.defaultIgnore);
    await record(kept.file, { projectId: connected.id, completed: true });
    return status(host);
  } finally {
    initializing.delete(kept.file);
  }
}

async function checkout(host, selection, journal, progress, move) {
  const file = path.join(host.project, ".gitignore");
  await record(journal, progress);
  let lines = [];
  try {
    if (move) await rm(file);
    lines = (await maker(host, ["init", ...selection, "--target-dir", host.project, "--skip-mcp-install", "--skip-confirm", "--json"], { timeoutMs: 30 * MINUTE })).lines ?? [];
  } catch (cause) {
    lines = cause.lines ?? [];
    throw cause;
  } finally {
    try {
      const made = lines.find((line) => line.step === "app" && typeof line.data?.app_id === "string");
      if (made) await record(journal, { ...progress, projectId: made.data.app_id });
    } finally {
      if (progress.defaultIgnore) await restoreIgnore(file);
    }
  }
}

/** The account's state and the folder's Maker project, with its name when the account has it. */
async function status(host) {
  let project = await binding(host.project);
  const { file, state: pending } = await initialization(host);
  if (pending && !pending.completed) {
    project = null;
    if (pending.defaultIgnore && !initializing.has(file)) await restoreIgnore(path.join(host.project, ".gitignore"));
  }
  if (project) await excludeAppFiles(host.project);
  const folder = path.basename(host.project);
  const result = (connection) => ({
    connection, project, folder,
    ...(pending && !pending.completed ? { unfinished: true, resumeId: pending.projectId } : {}),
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
  if (!(await binding(host.project)) || (pending && !pending.completed)) throw new Error("This project isn't connected to a Maker project yet: omg taptap-maker create <name> or connect <id>, or the TapTap Maker panel.");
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
  return (listed?.tools ?? []).map((tool) => ({ name: tool.name, description: tool.description ?? "", inputSchema: tool.inputSchema ?? { type: "object" }, public: PUBLIC_TOOLS.includes(tool.name) }));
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
    async run(_input, host) {
      const state = await status(host);
      return { text: said(state), data: state };
    },
  },
  {
    name: "prepare",
    summary: "Download Maker's CLI and its Lua checks, once for every project (needs Python 3.8 or later)",
    description: `Downloads @taptap/maker ${MAKER_VERSION} from npm (checked against its hash) into the plugin's folder and makes a Python environment there with maker-lua-lsp, which Maker's Lua checks use. Nothing is installed elsewhere. Run it again if Maker's checks stop working.`,
    risk: "write",
    scope: "global",
    input: { type: "object", properties: {} },
    async run(_input, host) {
      await prepare(host);
      return { text: `Maker's CLI ${MAKER_VERSION} and its Lua checks are ready. Next: omg taptap-maker sign-in, if not signed in yet.`, data: { version: MAKER_VERSION } };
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
    async run(input, host) {
      await needPrepared(host);
      const current = await binding(host.project);
      const kept = await initialization(host);
      if (current && (!kept.state || kept.state.completed)) {
        const state = await status(host);
        return { text: said(state), data: state };
      }
      const pending = kept.state?.completed ? undefined : kept.state;
      const remote = current?.id ?? pending?.projectId;
      if (pending && !remote) throw new Error("A create here stopped before Maker said which project it made. Look for it with omg taptap-maker projects and connect it, instead of making another.");
      if (!remote) await notARepository(host.project);
      await doctor(host);
      host.progress(remote ? "Finishing the connection to Maker" : "Making the Maker project");
      const state = await initialize(host, remote ? ["--app-id", remote] : ["--create", "--name", input.name.trim()], kept);
      return { text: said(state), data: state };
    },
  },
  {
    name: "connect",
    summary: "Connect this project to one of your Maker projects",
    description: "Makes this folder the Maker project's Git repository and gets its files (files already here stay, unless the Maker project has files at the same paths). A folder that is a Git repository already is refused. omg taptap-maker projects lists the ids.",
    risk: "write",
    scope: "project",
    positional: ["project"],
    input: { type: "object", properties: { project: { type: "string", minLength: 1, maxLength: 200, description: "The Maker project's id" } }, required: ["project"] },
    async run(input, host) {
      await needPrepared(host);
      const current = await binding(host.project);
      const kept = await initialization(host);
      if (current) {
        if (current.id !== input.project) throw new Error(`This project is connected to the Maker project ${current.id} already.`);
        if (!kept.state || kept.state.completed) {
          const state = await status(host);
          return { text: said(state), data: state };
        }
        await doctor(host);
        const state = await initialize(host, ["--app-id", current.id], kept);
        return { text: said(state), data: state };
      }
      const resuming = !kept.state?.completed && kept.state?.projectId === input.project;
      if (!resuming) await notARepository(host.project);
      await doctor(host);
      if (!projectList(await maker(host, ["apps", "--json"])).some((each) => each.id === input.project)) throw new Error(`Your Maker account has no project ${input.project}: omg taptap-maker projects lists them.`);
      host.progress("Connecting the Maker project");
      const state = await initialize(host, ["--app-id", input.project], kept);
      return { text: said(state), data: state };
    },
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
    description: "omg taptap-maker tool <name> --arguments '{...}' runs one; the ones that put the game in front of people (builds, test links, the test whitelist) go through omg taptap-maker publish.",
    risk: "read",
    scope: "project",
    input: { type: "object", properties: {} },
    async run(_input, host) {
      await needConnected(host);
      const listed = await tools(host);
      return { text: listed.map((tool) => `${tool.name}${tool.public ? " (publish)" : ""}: ${tool.description.split("\n")[0]}`).join("\n") || "Maker listed no tools.", data: { tools: listed } };
    },
  },
  {
    name: "tool",
    summary: "Run one of Maker's tools in this project",
    risk: "write",
    scope: "project",
    positional: ["name"],
    input: toolInput(),
    async run(input, host) {
      if (PUBLIC_TOOLS.includes(input.name)) throw new Error(`${input.name} puts the game in front of people: run it with omg taptap-maker publish ${input.name}.`);
      await needConnected(host);
      return callTool(host, input.name, input.arguments);
    },
  },
  {
    name: "publish",
    summary: "Submit a Maker build, make a test link, or add testers: Maker's tools that put the game in front of people",
    description: "maker_build_current_directory commits and pushes the project's main branch, then builds it on Maker and answers the build's page; generate_test_qrcode makes a test link; add_test_whitelist adds testers. Only when the person asks for it.",
    risk: "public",
    scope: "project",
    positional: ["name"],
    input: toolInput(PUBLIC_TOOLS),
    async run(input, host) {
      await needConnected(host);
      return callTool(host, input.name, input.arguments);
    },
  },
];
