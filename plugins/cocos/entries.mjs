// OhMyGame plugin for the npm Cocos CLI (Cocos 4.x). The CLI is started by the engine (`host.run`).
// The plugin never reads the sign-in token and never passes one on the command line.
// `prepare` downloads the pinned CLI from the public npm registry, checks the checksum, and runs `npm install`.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_ID = "ohmygame";
const CLI_VERSION = "0.2.0-beta.5";
const CLI_REGISTRY = "https://registry.npmjs.org/";
const CLI_TARBALL = `${CLI_REGISTRY}@cocos/cocos-cli/-/cocos-cli-${CLI_VERSION}.tgz`;
/** The registry's `dist.integrity` for that version. */
const CLI_INTEGRITY = "sha512-8t41u3Mjf84stu9pjbScch64UPq2QWnTDeHx+QKosHTH1PMDeKPpzIIVIfbYr2UCbJTZGUeQJTypMJErAelxJg==";
const WEB_FOLDER = ".ohmygame/build/web";
const OPENPAAS_DEST = "build/openpaas";
const MINUTE = 60_000;
const CLI_4 = /^4\./;
const CREATOR_3 = /^3\./;

const cliRoot = (data) => path.join(data, "cli");
const cliEntry = (data) => path.join(cliRoot(data), "dist", "entry", "cli.js");

function redact(value) {
  return String(value ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
    .replace(/(access[_-]?token|refresh[_-]?token|OPENPAAS_ACCESS_TOKEN)\s*[:=]\s*\S+/gi, "$1=[redacted]");
}

function errors(output) {
  const found = [];
  for (const line of String(output ?? "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || /^\s*at\s/.test(line)) continue;
    if (!/\berror\b|failed|需要登录|sign in|未登录|过期/i.test(trimmed)) continue;
    if (!found.includes(trimmed)) found.push(trimmed);
  }
  return found.slice(0, 30);
}

function tail(output, lines = 20) {
  return String(output ?? "").trim().split("\n").slice(-lines).join("\n");
}

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

async function projectInfo(host) {
  if (!host.project) throw new Error("This command needs a project.");
  const raw = await readFile(path.join(host.project, "package.json"), "utf8").catch(() => "");
  let pkg;
  try {
    pkg = raw ? JSON.parse(raw) : undefined;
  } catch {
    pkg = undefined;
  }
  const version = typeof pkg?.creator?.version === "string" ? pkg.creator.version : "";
  const marker = existsSync(path.join(host.project, "settings/v2/packages/project.json"));
  return { pkg, version, marker, cocos: Boolean(version || marker) };
}

function refuseVersion(version) {
  if (CREATOR_3.test(version)) {
    throw new Error(`This project uses Cocos ${version} (package.json creator.version), while the cocos plugin is for Cocos 4.x CLI projects. Use omg cocos-creator.`);
  }
  if (!version) {
    throw new Error("This project names no creator.version. The cocos plugin is for Cocos 4.x CLI projects.");
  }
  throw new Error(`This project uses Cocos ${version} (package.json creator.version), while the cocos plugin is for Cocos 4.x CLI projects.`);
}

async function requireCliProject(host) {
  const info = await projectInfo(host);
  if (!info.cocos) {
    throw new Error("This isn't a Cocos CLI project. Create one with omg cocos create, or open a project that has settings/v2/packages/project.json.");
  }
  if (!CLI_4.test(info.version)) refuseVersion(info.version);
  return info;
}

async function nodeVersion(host) {
  const ran = await host.run("node", ["-p", "process.versions.node"], { timeoutMs: 15_000, progress: false });
  const version = ran.stdout.trim() || ran.output.trim();
  const major = Number(version.split(".")[0]);
  if (ran.exitCode !== 0 || !Number.isInteger(major) || major < 22) {
    throw new Error(`Cocos CLI needs Node 22 or later. This Node is ${version || "unknown"}.`);
  }
  return version;
}

async function cliReady(data) {
  try {
    const metadata = await readJson(path.join(cliRoot(data), "package.json"));
    return metadata.version === CLI_VERSION && existsSync(cliEntry(data)) && existsSync(path.join(cliRoot(data), "node_modules", "commander"));
  } catch {
    return false;
  }
}

async function needCli(host) {
  await nodeVersion(host);
  if (!(await cliReady(host.data))) throw new Error("The Cocos CLI isn't prepared yet. Run omg cocos prepare.");
}

function cliEnv() {
  return { COCOS_OAUTH_CLIENT_ID: CLIENT_ID };
}

async function cocos(host, args, { timeoutMs = 2 * MINUTE, client = false } = {}) {
  await needCli(host);
  const ran = await host.run("node", [cliEntry(host.data), "--no-interactive", ...args], {
    timeoutMs,
    env: client ? cliEnv() : {},
  });
  const output = redact([ran.stdout, ran.stderr, ran.output].filter(Boolean).join("\n"));
  if (ran.exitCode === 0) return { ...ran, output };
  const said = errors(output);
  const hint = /signs in as the client cocos-cli/.test(output)
    ? "This Cocos CLI signs in only as cocos-cli. OpenPaaS from this plugin needs a CLI that can sign in as ohmygame."
    : "";
  throw new Error(`cocos ${args[0]} failed (exit ${ran.exitCode}).\n${hint ? `${hint}\n` : ""}${said.length ? said.join("\n") : tail(output, 30)}`);
}

function untar(archive) {
  const files = [];
  for (let at = 0; at + 512 <= archive.length; ) {
    const header = archive.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) => header.subarray(start, start + length).toString("utf8").replace(/\0[\s\S]*$/, "");
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 0);
    const prefix = field(345, 155);
    const name = `${prefix ? `${prefix}/` : ""}${field(0, 100)}`;
    const body = archive.subarray(at + 512, at + 512 + size);
    if (name && type !== "5" && type !== "x" && type !== "g" && type !== "L" && type !== "K") files.push({ name, body });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

async function extractCli(data, tarball) {
  const root = cliRoot(data);
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  for (const file of untar(gunzipSync(tarball))) {
    const relative = file.name.replace(/^package\//, "");
    if (!relative || relative.includes("..")) continue;
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.body);
  }
}

async function copyTree(from, to) {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) await copyTree(source, target);
    else if (entry.isFile()) await writeFile(target, await readFile(source));
  }
}

async function hasScene(project) {
  const assets = path.join(project, "assets");
  if (!existsSync(assets)) return false;
  const walk = async (folder) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const at = path.join(folder, entry.name);
      if (entry.isDirectory() && (await walk(at))) return true;
      if (entry.isFile() && entry.name.endsWith(".scene")) return true;
    }
    return false;
  };
  return walk(assets);
}

async function ensureScene(host, type) {
  if (await hasScene(host.project)) return false;
  const source = path.join(ROOT, "scenes", type === "3d" ? "3d.scene" : "2d.scene");
  const target = path.join(host.project, "assets", "main.scene");
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, await readFile(source));
  return true;
}

async function buildPlatform(host, platform, config) {
  await requireCliProject(host);
  const args = ["build", "--project", host.project, "--platform", platform];
  if (config) {
    const configPath = path.join(host.project, config.replace(/^\.\//, ""));
    if (!existsSync(configPath)) throw new Error(`There's no ${config} in the project.`);
    args.push("--build-config", configPath);
  }
  host.progress(`Building ${platform} with Cocos CLI ${CLI_VERSION}`);
  await cocos(host, args, { timeoutMs: 30 * MINUTE, client: platform === "openpaas" });
  const dest = path.join(host.project, "build", platform);
  if (platform.startsWith("web-") && !existsSync(path.join(dest, "index.html"))) {
    throw new Error(`Cocos CLI said it built ${platform}, but build/${platform}/index.html isn't there.`);
  }
  return dest;
}

function spFiles(folder) {
  if (!existsSync(folder)) return [];
  return readdir(folder).then((names) => names.filter((name) => name.endsWith(".sp")).map((name) => path.join(folder, name)));
}

export default [
  {
    name: "status",
    summary: "Say whether Node and the pinned Cocos 4.x CLI are ready",
    risk: "read",
    async run(_input, host) {
      const lines = [];
      let node = "";
      try {
        node = await nodeVersion(host);
        lines.push(`Node ${node}`);
      } catch (error) {
        lines.push(error.message);
      }
      const ready = await cliReady(host.data);
      lines.push(ready ? `Cocos CLI ${CLI_VERSION}: prepared.` : "Cocos CLI is not prepared. Run omg cocos prepare.");
      lines.push(`OpenPaaS client: ${CLIENT_ID}`);
      if (host.project) {
        const info = await projectInfo(host);
        if (info.version && !CLI_4.test(info.version)) {
          lines.push(
            CREATOR_3.test(info.version)
              ? `This project uses Cocos ${info.version} (package.json creator.version); cocos is for Cocos 4.x CLI projects. Use omg cocos-creator.`
              : `This project uses Cocos ${info.version} (package.json creator.version); cocos is for Cocos 4.x CLI projects.`,
          );
        } else if (CLI_4.test(info.version)) lines.push(`Project engine: ${info.version}.`);
        else if (info.cocos) lines.push("This project names no creator.version. The cocos plugin is for Cocos 4.x CLI projects.");
        else lines.push("This folder isn't a Cocos CLI project yet.");
      }
      return { text: lines.join("\n"), data: { node, cli: ready ? CLI_VERSION : null, client: CLIENT_ID } };
    },
  },
  {
    name: "prepare",
    summary: "Download the pinned Cocos CLI from npm and the web build components",
    description: `Downloads @cocos/cocos-cli ${CLI_VERSION} from ${CLI_TARBALL}, checks the checksum, and runs npm install --registry ${CLI_REGISTRY} in the plugin's folder. Nothing is installed elsewhere.`,
    risk: "write",
    async run(_input, host) {
      await nodeVersion(host);
      if (!(await cliReady(host.data))) {
        host.progress(`Downloading Cocos CLI ${CLI_VERSION}`);
        const response = await host.fetch(CLI_TARBALL);
        if (!response.ok) throw new Error(`Couldn't download Cocos CLI ${CLI_VERSION} from npm (${response.status}).`);
        const bytes = Buffer.from(await response.arrayBuffer());
        const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
        if (integrity !== CLI_INTEGRITY) throw new Error("The Cocos CLI download didn't match the pinned checksum.");
        await extractCli(host.data, bytes);
        host.progress("Installing Cocos CLI dependencies");
        const installed = await host.run(
          "npm",
          ["install", "--prefix", cliRoot(host.data), "--omit=dev", "--ignore-scripts", "--no-fund", "--no-audit", "--registry", CLI_REGISTRY],
          { timeoutMs: 10 * MINUTE },
        );
        if (installed.exitCode !== 0) throw new Error(`npm install failed.\n${tail(redact(installed.output), 20)}`);
      }
      await cocos(host, ["component", "install", "--platform", "web-mobile"], { timeoutMs: 30 * MINUTE });
      await cocos(host, ["engine", "install", "--platform", "web-mobile"], { timeoutMs: 30 * MINUTE });
      return { text: `Cocos CLI ${CLI_VERSION} is ready.`, data: { version: CLI_VERSION, registry: CLI_REGISTRY } };
    },
  },
  {
    name: "doctor",
    summary: "Run the Cocos CLI environment check",
    risk: "read",
    async run(_input, host) {
      const args = ["doctor", "--json"];
      if (host.project) args.push("--project", host.project);
      const ran = await cocos(host, args, { timeoutMs: MINUTE });
      return { text: ran.stdout.trim() || ran.output.trim(), data: { client: CLIENT_ID } };
    },
  },
  {
    name: "create",
    summary: "Create a Cocos 4.x project and add a starter scene",
    risk: "write",
    scope: "project",
    input: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["2d", "3d"], default: "2d", description: "Project type" },
      },
    },
    async run(input, host) {
      const info = await projectInfo(host);
      if (info.cocos) throw new Error("This folder is already a Cocos project.");
      const type = input.type === "3d" ? "3d" : "2d";
      await cocos(host, ["create", "--project", host.project, "--type", type], { timeoutMs: 10 * MINUTE });
      const added = await ensureScene(host, type);
      return { text: `Created a ${type} Cocos project${added ? " and added assets/main.scene" : ""}.`, data: { type, scene: added } };
    },
  },
  {
    name: "build",
    summary: "Build the project for one platform",
    risk: "write",
    scope: "project",
    input: {
      type: "object",
      properties: {
        platform: { type: "string", pattern: "^[a-z0-9-]+$", default: "web-mobile", description: "web-mobile, web-desktop, openpaas, or another CLI platform" },
        config: { type: "string", minLength: 1, description: "Build config path inside the project" },
      },
    },
    async run(input, host) {
      const platform = input.platform ?? "web-mobile";
      await buildPlatform(host, platform, input.config);
      return { text: `Built ${platform} with Cocos CLI ${CLI_VERSION}.`, data: { platform, version: CLI_VERSION } };
    },
  },
  {
    name: "export",
    summary: "Build the web version the preview, omg play and omg share publish use",
    description: `Builds web-mobile into ${WEB_FOLDER}/. The preview, omg play and omg share publish run this when the project changed.`,
    risk: "write",
    scope: "project",
    async run(_input, host) {
      const dest = await buildPlatform(host, "web-mobile");
      const out = path.join(host.project, WEB_FOLDER);
      await rm(out, { recursive: true, force: true });
      await copyTree(dest, out);
      if (!existsSync(path.join(out, "index.html"))) throw new Error(`The web build finished, but ${WEB_FOLDER}/index.html isn't there.`);
      return { text: `Built the web version into ${WEB_FOLDER}/.`, data: { folder: WEB_FOLDER } };
    },
  },
  {
    name: "auth",
    summary: "Sign in to OpenPaaS as the ohmygame client",
    risk: "write",
    async run(_input, host) {
      const ran = await cocos(host, ["auth", "--timeout", "180"], { timeoutMs: 4 * MINUTE, client: true });
      return { text: ran.output.trim() || "Signed in as ohmygame.", data: { client: CLIENT_ID } };
    },
  },
  {
    name: "pack",
    summary: "Build the project for OpenPaaS and make the package",
    description: "Runs cocos build --platform openpaas, then cocos make. Sign in first with omg cocos auth.",
    risk: "write",
    scope: "project",
    async run(_input, host) {
      await buildPlatform(host, "openpaas");
      const dest = path.join(host.project, OPENPAAS_DEST);
      if (!existsSync(dest)) throw new Error(`OpenPaaS build finished, but ${OPENPAAS_DEST} isn't there.`);
      host.progress("Making the OpenPaaS package");
      await cocos(host, ["make", "--platform", "openpaas", "--dest", dest], { timeoutMs: 30 * MINUTE, client: true });
      const packages = await spFiles(path.join(dest, "dist"));
      if (!packages.length) throw new Error(`make finished, but ${OPENPAAS_DEST}/dist has no .sp package.`);
      return { text: `Packed OpenPaaS: ${packages.map((file) => path.relative(host.project, file)).join(", ")}.`, data: { dest: OPENPAAS_DEST, packages: packages.map((file) => path.relative(host.project, file)) } };
    },
  },
  {
    name: "upload",
    summary: "Upload the OpenPaaS package",
    risk: "public",
    scope: "project",
    async run(_input, host) {
      await requireCliProject(host);
      const dest = path.join(host.project, OPENPAAS_DEST);
      const packages = await spFiles(path.join(dest, "dist"));
      if (!packages.length) throw new Error("There's no OpenPaaS package yet. Run omg cocos pack first.");
      await cocos(host, ["upload", "--platform", "openpaas", "--dest", dest], { timeoutMs: 30 * MINUTE, client: true });
      return { text: "Uploaded the OpenPaaS package.", data: { dest: OPENPAAS_DEST } };
    },
  },
  {
    name: "publish",
    summary: "Run the OpenPaaS publish stage",
    risk: "public",
    scope: "project",
    async run(_input, host) {
      await requireCliProject(host);
      const dest = path.join(host.project, OPENPAAS_DEST);
      if (!existsSync(dest)) throw new Error("There's no OpenPaaS build yet. Run omg cocos pack first.");
      await cocos(host, ["publish", "--platform", "openpaas", "--dest", dest], { timeoutMs: 10 * MINUTE, client: true });
      return { text: "OpenPaaS publish stage finished.", data: { dest: OPENPAAS_DEST } };
    },
  },
];
