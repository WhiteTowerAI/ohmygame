// The Godot plugin's entries. Godot itself is started by the engine (`host.run`, the "godot" program in
// omg-plugin.json): headless runs for agents, the web export the preview plays, and the editor for the person.
//
// The web export needs Godot's web templates. When Godot has none for its version, the export (or `omg godot
// templates` ahead of time) reads the two files the web build uses (about 18 MB) out of the official release's 1 GB
// archive with range requests, checks them, and keeps them in this plugin's own folder; the export then runs Godot
// with its data folder there.
import { existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32, inflateRawSync } from "node:zlib";

const WEB_FOLDER = ".ohmygame/build/web";
const PRESET = "Web";
const TEMPLATE_FILES = ["web_nothreads_release.zip", "web_nothreads_debug.zip"];
const MISSING_TEMPLATES = /No export template found|export templates? (?:are )?missing|template file not found/i;
// Godot 4.x headless can omit the explicit template line and print an empty configuration-errors block.
const EMPTY_CONFIG_ERROR = /Cannot export project with preset "[^"]+" due to configuration errors:[ \t]*(?:\r?\n[ \t]*)*(?:$|(?:at:|ERROR:|WARNING:))/i;

/** Godot's error lines, each with the "at:" line after it (the script and line), once each. */
function errorLines(output) {
  const lines = output.split("\n");
  const errors = [];
  lines.forEach((line, index) => {
    if (!/^\s*(?:SCRIPT ERROR|ERROR|Parse Error|USER ERROR)\b/.test(line)) return;
    const at = lines[index + 1]?.trim().startsWith("at:") ? ` (${lines[index + 1].trim()})` : "";
    const error = `${line.trim()}${at}`;
    if (!errors.includes(error)) errors.push(error);
  });
  return errors.slice(0, 40);
}

/** `4.6.1.stable.official.14d19694e` → its parts; undefined when it isn't a Godot version. */
function godotBuild(text) {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?\.([a-z]+\d*)((?:\.[a-z0-9]+)*)/.exec(String(text).trim().split("\n").pop() ?? "");
  if (!match) return undefined;
  const number = match[3] && match[3] !== "0" ? `${match[1]}.${match[2]}.${match[3]}` : `${match[1]}.${match[2]}`;
  const flags = match[5].split(".");
  return { version: `${number}.${match[4]}`, number, status: match[4], major: Number(match[1]), minor: Number(match[2]), mono: flags.includes("mono"), official: flags.includes("official") };
}

async function godot(host) {
  const executable = await host.which("godot");
  if (!executable) throw new Error("Godot isn't on this computer. Install Godot 4.3 or later from godotengine.org (on a Mac, into Applications).");
  const { output } = await host.run("godot", ["--headless", "--version"], { timeoutMs: 30_000 });
  const build = godotBuild(output);
  if (!build) throw new Error(`${executable} didn't say a Godot version: ${output.trim().slice(-200)}`);
  return { executable, build };
}

/** Where Godot looks for its data when the export runs from the plugin's folder: HOME, XDG and Windows' AppData there. */
const godotHome = (host) => path.join(host.data, "godot-home");
const DATA_FOLDER = { darwin: ["Library", "Application Support", "Godot"], win32: ["AppData", "Roaming", "Godot"] }[process.platform] ?? [".local", "share", "godot"];
const templatesFolder = (host, build) => path.join(godotHome(host), ...DATA_FOLDER, "export_templates", build.version);
const ownTemplates = (host, build) => existsSync(path.join(templatesFolder(host, build), TEMPLATE_FILES[0]));
const systemTemplates = (build) => {
  const base =
    process.platform === "win32" && process.env.APPDATA
      ? path.join(process.env.APPDATA, "Godot")
      : process.platform !== "darwin" && process.platform !== "win32" && process.env.XDG_DATA_HOME
        ? path.join(process.env.XDG_DATA_HOME, "godot")
        : path.join(process.env.HOME || os.homedir(), ...DATA_FOLDER);
  return existsSync(path.join(base, "export_templates", build.version, TEMPLATE_FILES[0]));
};
const homeEnvironment = (host) => {
  const home = godotHome(host);
  return {
    HOME: home,
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
  };
};

function templatesProblem(build) {
  if (build.major < 4 || (build.major === 4 && build.minor < 3)) return `The web build needs Godot 4.3 or later; this is ${build.version}.`;
  if (build.mono) return "This is Godot's .NET build, which can't export to the web. Use the standard Godot for GDScript games.";
  if (!build.official) return "This isn't an official Godot build, so there are no official templates for it. Install them in Godot: Editor › Manage Export Templates.";
  return undefined;
}

/** Adds the Web preset the build needs when the project has none; other presets stay. */
async function ensurePreset(host) {
  const text = await host.read("export_presets.cfg").then((bytes) => new TextDecoder().decode(bytes), () => "");
  let next = 0;
  let inPreset = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      const section = /^\[preset\.(\d+)\]\s*(?:;.*)?$/.exec(line);
      inPreset = section !== null;
      if (section) next = Math.max(next, Number(section[1]) + 1);
    } else if (inPreset && /^name\s*=\s*"Web"\s*(?:;.*)?$/.test(line)) return;
  }
  const preset = [`[preset.${next}]`, "", `name="${PRESET}"`, 'platform="Web"', "runnable=true", 'export_filter="all_resources"', 'exclude_filter=".ohmygame/*"', `export_path="${WEB_FOLDER}/index.html"`, "", `[preset.${next}.options]`, "", "variant/thread_support=false", ""].join("\n");
  await host.write("export_presets.cfg", `${text.trimEnd()}${text ? "\n\n" : ""}${preset}`);
}

/** Reads byte ranges of a file over HTTPS; a server that ignores ranges is refused rather than read whole. */
const ranges = (host, url) => ({
  async size() {
    const response = await host.fetch(url, { method: "HEAD" });
    const size = Number(response.headers.get("content-length"));
    if (!response.ok || !Number.isSafeInteger(size) || size < 22) throw new Error(`The templates download answered ${response.status}`);
    return size;
  },
  async read(start, end) {
    const response = await host.fetch(url, { headers: { range: `bytes=${start}-${end}` } });
    if (response.status !== 206) throw new Error(`The templates download doesn't allow partial downloads (${response.status})`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== end - start + 1) throw new Error("The templates download ended early");
    return bytes;
  },
});

/** The archive's directory: name → method, CRC-32, sizes and where its header is (ZIP64 too: the archive is 1 GB). */
async function zipDirectory(reader) {
  const size = await reader.size();
  const tail = await reader.read(Math.max(0, size - 65_557), size - 1);
  const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error("The templates archive has no directory");
  let count = tail.readUInt16LE(end + 10);
  let length = tail.readUInt32LE(end + 12);
  let offset = tail.readUInt32LE(end + 16);
  if (offset === 0xffffffff || length === 0xffffffff || count === 0xffff) {
    const locator = end - 20;
    if (locator < 0 || tail.readUInt32LE(locator) !== 0x07064b50) throw new Error("The templates archive's directory can't be read");
    const record = await reader.read(Number(tail.readBigUInt64LE(locator + 8)), Number(tail.readBigUInt64LE(locator + 8)) + 55);
    count = Number(record.readBigUInt64LE(32));
    length = Number(record.readBigUInt64LE(40));
    offset = Number(record.readBigUInt64LE(48));
  }
  if (length > 1_048_576) throw new Error("The templates archive's directory is too large");
  const directory = await reader.read(offset, offset + length - 1);
  const files = new Map();
  for (let at = 0, index = 0; index < count && at + 46 <= directory.length && directory.readUInt32LE(at) === 0x02014b50; index++) {
    const nameLength = directory.readUInt16LE(at + 28);
    const extraLength = directory.readUInt16LE(at + 30);
    let compressed = directory.readUInt32LE(at + 20);
    let uncompressed = directory.readUInt32LE(at + 24);
    let header = directory.readUInt32LE(at + 42);
    for (let extra = at + 46 + nameLength; extra + 4 <= at + 46 + nameLength + extraLength; extra += 4 + directory.readUInt16LE(extra + 2)) {
      if (directory.readUInt16LE(extra) !== 0x0001) continue;
      let field = extra + 4;
      if (uncompressed === 0xffffffff) {
        uncompressed = Number(directory.readBigUInt64LE(field));
        field += 8;
      }
      if (compressed === 0xffffffff) {
        compressed = Number(directory.readBigUInt64LE(field));
        field += 8;
      }
      if (header === 0xffffffff) header = Number(directory.readBigUInt64LE(field));
    }
    files.set(directory.toString("utf8", at + 46, at + 46 + nameLength), { method: directory.readUInt16LE(at + 10), crc: directory.readUInt32LE(at + 16), compressed, uncompressed, header });
    at += 46 + nameLength + extraLength + directory.readUInt16LE(at + 32);
  }
  return files;
}

async function zipEntry(reader, file) {
  if (file.compressed > 64 * 1_048_576 || file.uncompressed > 64 * 1_048_576) throw new Error("A template file is larger than expected");
  const header = await reader.read(file.header, file.header + 29);
  if (header.readUInt32LE(0) !== 0x04034b50) throw new Error("The templates archive is damaged");
  const start = file.header + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  const data = await reader.read(start, start + file.compressed - 1);
  const bytes = file.method === 0 ? data : file.method === 8 ? inflateRawSync(data) : undefined;
  if (!bytes || bytes.length !== file.uncompressed || crc32(bytes) !== file.crc) throw new Error("A template file didn't arrive intact");
  return bytes;
}

const downloading = new Map();

/** Reads the two files the web build uses out of the official release into this plugin's folder. */
async function downloadTemplates(host, build) {
  const problem = templatesProblem(build);
  if (problem) throw new Error(problem);
  const folder = templatesFolder(host, build);
  const pending = downloading.get(folder);
  if (pending) return pending;
  const run = (async () => {
    const tag = `${build.number}-${build.status}`;
    const repository = build.status === "stable" ? "godot" : "godot-builds";
    const reader = ranges(host, `https://github.com/godotengine/${repository}/releases/download/${tag}/Godot_v${tag}_export_templates.tpz`);
    host.progress("Reading the templates archive");
    const files = await zipDirectory(reader);
    const staging = `${folder}.partial-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    await mkdir(staging, { recursive: true });
    try {
      for (const [index, name] of TEMPLATE_FILES.entries()) {
        const file = files.get(`templates/${name}`);
        if (!file) throw new Error(`The templates archive has no ${name}`);
        host.progress(`Downloading ${name}`, index / TEMPLATE_FILES.length);
        await writeFile(path.join(staging, name), await zipEntry(reader, file));
      }
      await rm(folder, { recursive: true, force: true });
      await rename(staging, folder);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    return folder;
  })();
  downloading.set(folder, run);
  try {
    return await run;
  } finally {
    if (downloading.get(folder) === run) downloading.delete(folder);
  }
}

async function exportWeb(host) {
  const { build } = await godot(host);
  await ensurePreset(host);
  // Makes the folder (Godot doesn't), and refuses one that is a link out of the project.
  await host.write(`${WEB_FOLDER}/.gdignore`, "");
  const run = async (own) => {
    const env = own ? homeEnvironment(host) : undefined;
    host.progress("Importing assets");
    const imported = await host.run("godot", ["--headless", "--path", ".", "--import"], { timeoutMs: 300_000, ...(env ? { env } : {}) });
    if (imported.exitCode !== 0) throw new Error(`Asset import failed (exit ${imported.exitCode}):\n${errorLines(imported.output).join("\n") || imported.output.slice(-3000)}`);
    host.progress("Exporting the web build");
    return host.run("godot", ["--headless", "--path", ".", "--export-release", PRESET, `${WEB_FOLDER}/index.html`], { timeoutMs: 600_000, ...(env ? { env } : {}) });
  };
  const own = ownTemplates(host, build);
  let result = await run(own);
  // Godot has no web templates of its own: get them (once, about 18 MB) instead of sending the person to a terminal.
  if (!own && result.exitCode !== 0 && (MISSING_TEMPLATES.test(result.output) || (EMPTY_CONFIG_ERROR.test(result.output) && !systemTemplates(build)))) {
    await downloadTemplates(host, build);
    result = await run(true);
  }
  if (result.exitCode !== 0) throw new Error(`The web export failed (exit ${result.exitCode}):\n${errorLines(result.output).join("\n") || result.output.slice(-3000)}`);
  return build;
}

const RESERVED_RUN_ENV = new Set([
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SYSTEMROOT",
  "WINDIR",
  "NODE_OPTIONS",
  "ELECTRON_RUN_AS_NODE",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "PYTHONHOME",
  "PERL5OPT",
  "RUBYOPT",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "IFS",
  "GCONV_PATH",
  "CDPATH",
  "VK_DRIVER_FILES",
  "VK_ADD_DRIVER_FILES",
  "VK_ICD_FILENAMES",
  "VK_LAYER_PATH",
  "VK_ADD_LAYER_PATH",
  "VK_IMPLICIT_LAYER_PATH",
  "VK_ADD_IMPLICIT_LAYER_PATH",
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_CONFIG_DIRS",
  "XDG_DATA_HOME",
  "XDG_DATA_DIRS",
]);

/** Validates caller-supplied per-run env overrides, including on older engines that only block OMG_*. */
function checkRunEnv(env) {
  if (!env) return undefined;
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (!name || /[=\0]/.test(name) || upper.startsWith("OMG_") || upper.startsWith("LD_") || upper.startsWith("DYLD_") || RESERVED_RUN_ENV.has(upper)) {
      throw new Error(`godot run: ${name} can't be set`);
    }
    if (typeof value !== "string" || value.includes("\0")) throw new Error(`godot run: ${name} has an invalid value`);
  }
  return env;
}

export default [
  {
    name: "status",
    summary: "Say which Godot this plugin uses and whether it can make the web build",
    risk: "read",
    async run(_input, host) {
      const executable = await host.which("godot");
      if (!executable) return { text: "Godot isn't on this computer. Install Godot 4.3 or later from godotengine.org (on a Mac, into Applications).", data: { found: false } };
      const { build } = await godot(host);
      const problem = templatesProblem(build);
      const templates = ownTemplates(host, build) ? "Web templates: in this plugin's folder." : problem ?? "Web templates: Godot's own if it has them; the export downloads them otherwise.";
      return { text: `Godot ${build.version}: ${executable}\n${templates}`, data: { found: true, executable, version: build.version, ownTemplates: ownTemplates(host, build), ...(problem ? { problem } : {}) } };
    },
  },
  {
    name: "run",
    summary: "Run the game headless for some frames and report Godot's errors",
    description: "Runs the main scene (or --scene) without a window for --frames frames (60 by default, about a second), then reports script, parse and resource errors and the end of Godot's output. Run it after editing scripts or scenes. --args go to the game (OS.get_cmdline_user_args()). Use --input to pass env overrides for this run only. --window shows the game in a window instead, for the person to watch.",
    risk: "write",
    scope: "project",
    input: {
      type: "object",
      properties: {
        scene: { type: "string", description: "A scene to run instead of the main one, as res://path.tscn" },
        frames: { type: "integer", minimum: 1, maximum: 36000, default: 60, description: "Frames to run before quitting" },
        args: { type: "array", items: { type: "string" }, maxItems: 50, description: "Arguments for the game" },
        env: { type: "object", additionalProperties: { type: "string" }, description: "Game environment variables for this run only. Engine (OMG_*) and loader/runtime variables are reserved." },
        window: { type: "boolean", default: false, description: "Show a window instead of running headless" },
      },
    },
    async run(input, host) {
      const env = checkRunEnv(input.env);
      const args = [...(input.window ? [] : ["--headless"]), "--path", ".", "--quit-after", String(input.frames), ...(input.scene ? [input.scene] : []), ...(input.args?.length ? ["--", ...input.args] : [])];
      const { exitCode, output } = await host.run("godot", args, { timeoutMs: 300_000, ...(env ? { env } : {}) });
      const errors = errorLines(output);
      const tail = output.trim().split("\n").slice(-20).join("\n");
      const head = errors.length
        ? `${errors.length} error${errors.length === 1 ? "" : "s"} in ${input.frames} frames (exit ${exitCode}):\n${errors.join("\n")}`
        : exitCode !== 0
          ? `Godot run failed (exit ${exitCode}).`
          : `Ran ${input.frames} frames with no errors (exit ${exitCode}).`;
      return { text: `${head}${tail ? `\nOutput:\n${tail}` : ""}`, data: { exitCode, errors, output: output.slice(-8000) } };
    },
  },
  {
    name: "export",
    summary: "Export the web build the preview, omg play and omg share publish use",
    description: `Imports the project's assets and exports the Web preset (added to export_presets.cfg if missing) into ${WEB_FOLDER}/. The preview, \`omg play\` and \`omg share publish\` run this by themselves when the project changed.`,
    risk: "write",
    scope: "project",
    async run(_input, host) {
      const build = await exportWeb(host);
      return { text: `Exported the web build with Godot ${build.version} into ${WEB_FOLDER}/.`, data: { folder: WEB_FOLDER, version: build.version } };
    },
  },
  {
    name: "templates",
    summary: "Download the web export templates for this Godot (about 18 MB)",
    description: "Reads the two files the web build uses out of the official Godot release (godotengine/godot on GitHub) and keeps them in this plugin's folder; Godot's own folder isn't touched. The export does this itself when Godot has no web templates; this gets them ahead of time.",
    risk: "write",
    async run(_input, host) {
      const { build } = await godot(host);
      if (ownTemplates(host, build)) return { text: `The web templates for Godot ${build.version} are already here.`, data: { folder: templatesFolder(host, build) } };
      const folder = await downloadTemplates(host, build);
      return { text: `Downloaded the web templates for Godot ${build.version}; the web export uses them now.`, data: { folder } };
    },
  },
  {
    name: "open",
    summary: "Open the project in the Godot editor",
    risk: "write",
    scope: "project",
    async run(_input, host) {
      await host.run("godot", ["--path", ".", "--editor"], { background: true });
      return "Opened the project in Godot.";
    },
  },
];
