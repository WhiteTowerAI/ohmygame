// A plugin's omg-plugin.json and the entry definitions its module exports. See docs/plugins.zh-CN.md.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PLUGIN_EVENTS, type PluginEvent, TOOL_MEDIA, type Tool } from "@omg/protocol";
import { EngineError } from "../core/errors.ts";
import { newer } from "../update/module.ts";

export const MANIFEST = "omg-plugin.json";
/** Becomes the first word of its commands (`omg pixel-sprites search`) and, with `_`, its entries' prefix. */
export const PLUGIN_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SECRET_NAME = /^[a-zA-Z][a-zA-Z0-9]*$/;
/** A host name, or `*.` and a domain for all its subdomains. */
const HOST = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const ENTRY_NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const WORD = /^(?![0-9]+$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** What a plugin entry may be: `public` puts something in front of people (a build, a release), and asks first. */
const RISKS = ["read", "write", "paid", "public"] as const;
export const MEDIA = ["image", "video", "audio", "3d", "assets"] as const;

export interface Manifest {
  name: string;
  /** The name people read, such as "ElevenLabs"; `name` is the command's word. */
  displayName?: Words;
  version: string;
  /** The oldest OhMyGame it runs on, such as "0.1.0": a newer plugin needs what older ones lack, so they don't install it. */
  minAppVersion?: string;
  description: Words;
  /** Name → what it is and where to get it, and the only hosts `host.fetch` puts it into requests for. */
  secrets: Record<string, Secret>;
  /** The entries module, relative to the plugin's folder. */
  entries?: string;
  /** Its pages: self-contained HTML files, each shown in one place of the web UI. */
  pages?: Page[];
  /** A folder of templates for `omg new`, one folder each, as the engine's own (docs/plugins.zh-CN.md). */
  templates?: string;
  /** A folder of Skills, one folder each with a SKILL.md, which every chat's agent gets while the plugin is installed. */
  skills?: string;
  /** Other entries (the engine's, another plugin's) its code and pages call, by name, such as "canvas_gen". */
  uses?: string[];
  /** Programs on this computer `host.run` may start: name → what it is and where to look for it. */
  programs: Record<string, Program>;
  /** Games this plugin builds for the web: a project with the file `when` at its top plays from `folder`, which the entry `build` makes. */
  web?: WebSpec;
  /** What it is for, from CATEGORIES; the plugins page groups by them. */
  categories?: string[];
  /** Its icon, an .svg, .png or .webp file in its folder: the plugins page, its panel's tab and the + menu show it. */
  icon?: string;
  /** Sites to search for assets made by others, as OhMyGame's `assetSources`: `omg assets search`, the Assets panel's Sources. */
  sources?: Source[];
  /**
   * Requests to try it with, as OhMyGame's plugin examples: up to MAX_TRIES sentences a person could send an agent.
   * "Try it" on the plugins page puts one in a new chat's box in a project they pick. Optional; older manifests have none.
   */
  try?: Words[];
  /** Coding agents it adds to chats (Settings › Agents, the model menu), each run by one of the engine's drivers. */
  agents?: AgentSpec[];
  /** Event → one of its entries, which runs on each in the project it happened in (PLUGIN_EVENTS). */
  on?: Partial<Record<PluginEvent, string>>;
  /** MCP servers (stdio) every chat's agent gets while the plugin is installed, each one of its `programs`. */
  mcp?: McpSpec[];
}

/** One of a plugin's MCP servers: `program` (one of its `programs`) started with `args`; "./" in one is the plugin's folder. */
export interface McpSpec {
  name: string;
  program: string;
  args: string[];
}

export const MAX_TRIES = 3;

const APP_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Why this OhMyGame can't run a plugin made for a newer one, or undefined when it can. `release` is the installed
 * OhMyGame's version; an engine run from source has none, and is newer than any release.
 */
export function tooNew(plugin: { name: string; minAppVersion?: string }, release: string | undefined): string | undefined {
  if (!plugin.minAppVersion || !release || !newer(plugin.minAppVersion, release)) return undefined;
  return `${plugin.name} needs OhMyGame ${plugin.minAppVersion} or newer; this is ${release}`;
}

/** The engine's drivers an agent can name: its own for Claude Code, Codex and Pi, and one for any agent speaking ACP. */
export const AGENT_DRIVERS = ["acp", "claude", "codex", "pi"] as const;

/** A coding agent a plugin adds. */
export interface AgentSpec {
  /** Its id in chats, settings and `omg chat send --agent`, such as "opencode". */
  id: string;
  /** The name people read, such as "OpenCode". */
  title: string;
  driver: (typeof AGENT_DRIVERS)[number];
  /** For "acp": the program (a name looked up on the PATH and where installers put it) and its arguments for ACP over stdio. */
  command?: string;
  args?: string[];
  /** How a person gets it: the official install command, the page that explains it, and how to sign in after. */
  install?: { command: string; url: string; signIn: string };
}

/** A name in the person's language: text, or language → text with "en" among them. */
export type Words = string | Record<string, string>;

/** What a source finds. */
export const SOURCE_MEDIA = ["image", "video", "audio", "3d"] as const;

export interface Source {
  id: string;
  title: Words;
  description?: Words;
  media: (typeof SOURCE_MEDIA)[number][];
  /** Its entries: `search` takes { query, collection?, cursor?, thumbnails? }; `fetch` takes { id } and downloads into host.data. */
  search: string;
  fetch: string;
  /** How long a search or a download may take; 120 seconds when left out. */
  timeoutSeconds?: number;
  /** How long a search's answer is reused; 10 minutes when left out, 0 for never. */
  cacheSeconds?: number;
  /** Its parts, each a tab: "all" first, when it has one. */
  collections?: { id: string; title: Words }[];
}

export interface Secret {
  /** One sentence on what it is and where to get it. */
  about: Words;
  /** Host names, or `*.` and a domain for all its subdomains. */
  hosts: string[];
}

/** Where a page goes: a whole page from the sidebar, a section of Settings, a panel of the project page, a card on Home. */
export const PAGE_PLACES = ["sidebar", "settings", "project", "home"] as const;
const AREAS = ["left", "center", "right", "bottom"] as const;
const MAX_PAGES = 8;

export interface Page {
  id: string;
  place: (typeof PAGE_PLACES)[number];
  /** The HTML file, relative to the plugin's folder. */
  file: string;
  /** What it is called where it shows; the plugin's name when left out. */
  title?: Words;
  /** For a project panel: the area it opens in, the middle when left out. */
  area?: (typeof AREAS)[number];
}

export const ICON_TYPES: Record<string, string> = { ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp" };
export const MAX_ICON_BYTES = 64 * 1024;

/** A plugin's icon as a data: URL, for the web page; none when it has none, or one too large or missing. */
export async function iconOf(folder: string, manifest: Pick<Manifest, "icon">): Promise<string | undefined> {
  if (!manifest.icon) return undefined;
  const bytes = await readFile(path.join(folder, manifest.icon)).catch(() => undefined);
  if (!bytes || bytes.length > MAX_ICON_BYTES) return undefined;
  return `data:${ICON_TYPES[path.extname(manifest.icon).toLowerCase()]};base64,${bytes.toString("base64")}`;
}

const MAX_SOURCES = 4;

/** Text, or language → text with "en" among them; undefined when it isn't either. */
export function words(value: unknown, max: number): Words | undefined {
  if (typeof value === "string") return value.trim() && value.length <= max ? value.trim() : undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const all = Object.entries(value as Record<string, unknown>);
  if (!all.some(([language]) => language === "en") || !all.every(([language, text]) => /^[a-z]{2}(?:-[A-Z]{2})?$/.test(language) && typeof text === "string" && text.trim() && text.length <= max)) return undefined;
  return Object.fromEntries(all.map(([language, text]) => [language, (text as string).trim()]));
}

/** A name in `language`, else in English. */
export const wordsIn = (value: Words, language = "en"): string => (typeof value === "string" ? value : (value[language] ?? value.en!));

function readSources(raw: unknown): Source[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_SOURCES) throw bad(`${MANIFEST} "sources" must list at most ${MAX_SOURCES} sources`);
  const seen = new Set<string>();
  return raw.map((value, index) => {
    const at = `${MANIFEST} "sources"[${index}]`;
    const source = value as Record<string, unknown>;
    if (!source || typeof source !== "object") throw bad(`${at} must be { "id", "title", "media", "search", "fetch" }`);
    if (typeof source.id !== "string" || !PLUGIN_NAME.test(source.id) || source.id.length > 40 || seen.has(source.id)) throw bad(`${at} needs an "id" of its own: lowercase words joined by "-"`);
    seen.add(source.id);
    const title = words(source.title, 60);
    if (!title) throw bad(`${at} "title" must be a name of up to 60 characters, or language → name with "en"`);
    const description = source.description === undefined ? undefined : words(source.description, 400);
    if (source.description !== undefined && !description) throw bad(`${at} "description" must be up to 400 characters, or language → text with "en"`);
    // OhMyGame called 3D "model".
    const media = Array.isArray(source.media) ? source.media.map((kind) => (kind === "model" ? "3d" : kind)) : [];
    if (!media.length || !media.every((kind) => SOURCE_MEDIA.includes(kind as never)) || new Set(media).size !== media.length) throw bad(`${at} "media" must list what it finds: ${SOURCE_MEDIA.join(", ")}`);
    for (const key of ["search", "fetch"] as const) if (typeof source[key] !== "string" || !ENTRY_NAME.test(source[key])) throw bad(`${at} "${key}" must name one of the plugin's entries`);
    const seconds = (key: string, min: number, max: number) => {
      const given = source[key];
      if (given === undefined) return undefined;
      if (typeof given !== "number" || !Number.isInteger(given) || given < min || given > max) throw bad(`${at} "${key}" must be whole seconds from ${min} to ${max}`);
      return given;
    };
    const timeoutSeconds = seconds("timeoutSeconds", 1, 3600);
    const cacheSeconds = seconds("cacheSeconds", 0, 7 * 86400);
    let collections: Source["collections"];
    if (source.collections !== undefined) {
      const list = source.collections as { id?: unknown; title?: unknown }[];
      if (!Array.isArray(list) || !list.length || list.length > 30) throw bad(`${at} "collections" must list 1 to 30 { "id", "title" }`);
      collections = list.map((collection) => {
        const title = words(collection?.title, 40);
        if (typeof collection?.id !== "string" || !WORD.test(collection.id) || !title) throw bad(`${at} "collections" each need an "id" (a lowercase word) and a "title"`);
        return { id: collection.id, title };
      });
      if (new Set(collections.map(({ id }) => id)).size !== collections.length) throw bad(`${at} "collections" ids must differ`);
    }
    return {
      id: source.id,
      title,
      ...(description ? { description } : {}),
      media: media as Source["media"],
      search: source.search as string,
      fetch: source.fetch as string,
      ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      ...(cacheSeconds !== undefined ? { cacheSeconds } : {}),
      ...(collections ? { collections } : {}),
    };
  });
}

/** OhMyGame's plugin categories, the same words its plugins use; others are left out, so newer ones don't break a plugin. */
export const CATEGORIES = ["engine", "gateway", "art", "3d", "audio", "video", "design", "story", "templates", "testing", "publishing", "online", "workflow", "integration", "agent", "theme", "learning"];

export interface Program {
  /** What it is and where to get it. */
  about: Words;
  /** Names looked up on the PATH, or paths (`~/` is the home folder, `*` any name in a part); the first found is used unless the plugin picks one. */
  find: string[];
}

export interface WebSpec {
  when: string;
  build: string;
  folder: string;
}

/** One entry as the plugin's module exports it, without its `run`. */
export interface EntrySpec {
  name: string;
  command: string[];
  summary: string;
  description?: string;
  risk: (typeof RISKS)[number];
  scope: "global" | "project";
  input: Record<string, unknown>;
  positional?: string[];
  provides?: (typeof MEDIA)[number];
  tool?: Tool;
  /** Only its pages call it (writing their own files): left out of agents' MCP tools and a panel chat's list. */
  agents?: false;
  /** Inputs `omg plugin check` checks against the schema, and runs for entries that only read. */
  examples?: { input: Record<string, unknown>; about?: string }[];
}

const bad = (message: string) => new EngineError("invalid_input", message);

/** Reads and checks the manifest in `folder`. Unknown fields are ignored, so newer plugins still load. */
export async function readManifest(folder: string): Promise<Manifest> {
  const file = path.join(folder, MANIFEST);
  if (!existsSync(file)) throw bad(`No ${MANIFEST} in ${folder}. A plugin is a folder with one at its top.`);
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  } catch (cause) {
    throw bad(`${file} is not valid JSON: ${(cause as Error).message}`);
  }
  const text = (key: string) => {
    const value = raw[key];
    if (typeof value !== "string" || !value.trim()) throw bad(`${MANIFEST} needs "${key}" as text`);
    return value.trim();
  };
  const name = text("name");
  if (raw.minAppVersion !== undefined && (typeof raw.minAppVersion !== "string" || !APP_VERSION.test(raw.minAppVersion)))
    throw bad(`${MANIFEST} "minAppVersion" must be an OhMyGame version, such as "0.1.0"`);
  if (!PLUGIN_NAME.test(name) || name.length > 40) throw bad(`Plugin name "${name}" must be lowercase letters and digits, words joined by "-"`);
  const rawSecrets = (raw.secrets ?? {}) as Record<string, unknown>;
  if (typeof rawSecrets !== "object" || Array.isArray(rawSecrets)) throw bad(`${MANIFEST} "secrets" must map names to { "about", "hosts" }`);
  const hostList = (value: unknown) => Array.isArray(value) && value.length > 0 && value.every((host) => typeof host === "string" && HOST.test(host));
  const secrets: Record<string, Secret> = {};
  for (const [key, value] of Object.entries(rawSecrets)) {
    const secret = value as Partial<Secret>;
    const about = words(secret?.about, 400);
    if (!SECRET_NAME.test(key) || !about || !hostList(secret.hosts))
      throw bad(`Secret "${key}" needs a camelCase name, "about" (what it is and where to get it) and "hosts" (where it may be sent, such as "api.example.com" or "*.example.com")`);
    secrets[key] = { about, hosts: secret.hosts! };
  }
  let entries: string | undefined;
  if (raw.entries !== undefined) {
    if (typeof raw.entries !== "string" || !/\.m?js$/.test(raw.entries)) throw bad(`${MANIFEST} "entries" must be the path of a .mjs or .js module`);
    const resolved = path.resolve(folder, raw.entries);
    if (!resolved.startsWith(path.resolve(folder) + path.sep)) throw bad(`${MANIFEST} "entries" must be inside the plugin's folder`);
    entries = raw.entries;
  }
  if (raw.ui !== undefined) throw bad(`${MANIFEST} "ui" is now "pages": [{ "id": "panel", "place": "project", "file": "${String(raw.ui)}" }]`);
  const pages = raw.pages ?? [];
  if (!Array.isArray(pages) || pages.length > MAX_PAGES) throw bad(`${MANIFEST} "pages" must list at most ${MAX_PAGES} pages`);
  const seen = new Set<string>();
  for (const [index, page] of (pages as Partial<Page>[]).entries()) {
    const at = `${MANIFEST} "pages"[${index}]`;
    if (!page || typeof page !== "object") throw bad(`${at} must be { "id", "place", "file" }`);
    if (typeof page.id !== "string" || !PLUGIN_NAME.test(page.id) || page.id.length > 40 || seen.has(page.id)) throw bad(`${at} needs an "id" of its own: lowercase words joined by "-"`);
    seen.add(page.id);
    if (!PAGE_PLACES.includes(page.place as never)) throw bad(`${at} "place" must be one of ${PAGE_PLACES.join(", ")}`);
    if (typeof page.file !== "string" || !page.file.endsWith(".html") || !path.resolve(folder, page.file).startsWith(path.resolve(folder) + path.sep)) throw bad(`${at} "file" must be an .html file inside the plugin's folder`);
    if (page.title !== undefined && !words(page.title, 40)) throw bad(`${at} "title" must be a name of up to 40 characters, or language → name with "en"`);
    if (page.area !== undefined && (page.place !== "project" || !AREAS.includes(page.area))) throw bad(`${at} "area" is for project pages: one of ${AREAS.join(", ")}`);
  }
  const uses = raw.uses ?? [];
  if (!Array.isArray(uses) || uses.length > 50 || !uses.every((name) => typeof name === "string" && ENTRY_NAME.test(name)) || new Set(uses).size !== uses.length)
    throw bad(`${MANIFEST} "uses" must list up to 50 entry names, each once, such as "canvas_gen"`);
  let icon: string | undefined;
  if (raw.icon !== undefined) {
    if (typeof raw.icon !== "string" || !ICON_TYPES[path.extname(raw.icon).toLowerCase()]) throw bad(`${MANIFEST} "icon" must be the path of an .svg, .png or .webp file`);
    if (!path.resolve(folder, raw.icon).startsWith(path.resolve(folder) + path.sep)) throw bad(`${MANIFEST} "icon" must be inside the plugin's folder`);
    icon = raw.icon;
  }
  let skills: string | undefined;
  if (raw.skills !== undefined) {
    if (typeof raw.skills !== "string" || !path.resolve(folder, raw.skills).startsWith(path.resolve(folder) + path.sep)) throw bad(`${MANIFEST} "skills" must be a folder inside the plugin's folder`);
    skills = raw.skills;
  }
  let templates: string | undefined;
  if (raw.templates !== undefined) {
    if (typeof raw.templates !== "string" || !path.resolve(folder, raw.templates).startsWith(path.resolve(folder) + path.sep)) throw bad(`${MANIFEST} "templates" must be a folder inside the plugin's folder`);
    templates = raw.templates;
  }
  const programs = (raw.programs ?? {}) as Record<string, Partial<Program>>;
  if (typeof programs !== "object" || Array.isArray(programs)) throw bad(`${MANIFEST} "programs" must map names to { about, find }`);
  for (const [key, value] of Object.entries(programs))
    if (!PLUGIN_NAME.test(key) || !words(value?.about, 400) || !Array.isArray(value.find) || !value.find.length || !value.find.every((place) => typeof place === "string" && place.trim()))
      throw bad(`Program "${key}" needs a lowercase name, "about" (what it is) and "find" (names or paths to look for)`);
  let web: WebSpec | undefined;
  if (raw.web !== undefined) {
    const spec = raw.web as Partial<WebSpec>;
    const inside = (value: unknown) => typeof value === "string" && !!value.trim() && !path.isAbsolute(value) && !value.split(/[\\/]/).includes("..");
    if (!spec || !inside(spec.when) || typeof spec.build !== "string" || !ENTRY_NAME.test(spec.build) || !inside(spec.folder))
      throw bad(`${MANIFEST} "web" needs "when" (a file in the project, such as project.godot), "build" (one of its entries) and "folder" (where the build goes, inside the project)`);
    web = { when: spec.when!, build: spec.build, folder: spec.folder! };
  }
  const categories = raw.categories ?? [];
  if (!Array.isArray(categories) || !categories.every((category) => typeof category === "string")) throw bad(`${MANIFEST} "categories" must list words, such as "engine" or "art"`);
  const known = categories.filter((category) => CATEGORIES.includes(category));
  const displayName = raw.displayName === undefined ? undefined : words(raw.displayName, 60);
  if (raw.displayName !== undefined && !displayName) throw bad(`${MANIFEST} "displayName" must be a name of up to 60 characters, or language → name with "en"`);
  const description = words(raw.description, 500);
  if (!description) throw bad(`${MANIFEST} needs "description": a sentence of up to 500 characters, or language → text with "en"`);
  const sources = readSources(raw.sources);
  const tries = raw.try === undefined ? [] : Array.isArray(raw.try) && raw.try.length <= MAX_TRIES ? raw.try.map((each) => words(each, 200)) : [undefined];
  if (tries.some((each) => !each)) throw bad(`${MANIFEST} "try" must list up to ${MAX_TRIES} requests to try it with, each up to 200 characters, or language → text with "en"`);
  if (sources.length && !entries) throw bad(`${MANIFEST} "sources" need "entries", the module with their search and fetch`);
  const agents = readAgents(raw.agents);
  const on = readOn(raw.on);
  const mcp = readMcp(raw.mcp, programs);
  if (Object.keys(on).length && !entries) throw bad(`${MANIFEST} "on" needs "entries", the module with the entries it names`);
  return { ...(sources.length ? { sources } : {}), name, ...(displayName ? { displayName } : {}), version: text("version"), ...(typeof raw.minAppVersion === "string" ? { minAppVersion: raw.minAppVersion } : {}), programs: Object.fromEntries(Object.entries(programs).map(([key, value]) => [key, { about: words(value.about, 400)!, find: value.find! }])), ...(web ? { web } : {}), description, secrets, ...(entries ? { entries } : {}), ...(uses.length ? { uses: uses as string[] } : {}), ...(pages.length ? { pages: (pages as Page[]).map(({ id, place, file, title, area }) => ({ id, place, file, ...(title ? { title: words(title, 40)! } : {}), ...(area ? { area } : {}) })) } : {}), ...(templates ? { templates } : {}), ...(skills ? { skills } : {}), ...(known.length ? { categories: known } : {}), ...(icon ? { icon } : {}), ...(tries.length ? { try: tries as Words[] } : {}), ...(agents.length ? { agents } : {}), ...(Object.keys(on).length ? { on } : {}), ...(mcp.length ? { mcp } : {}) };
}

/** The manifest's `on`: event → entry. Events this OhMyGame doesn't have (a newer one's) are left out, as unknown fields are. */
const MAX_MCP = 4;

/** The manifest's `mcp`, checked against its `programs`. */
function readMcp(value: unknown, programs: Record<string, unknown>): McpSpec[] {
  if (value === undefined) return [];
  const shape = `${MANIFEST} "mcp" must list up to ${MAX_MCP} servers, each { "name" (not "ohmygame", OhMyGame's own), "program": one of its "programs", "args": [...] }`;
  if (!Array.isArray(value) || value.length > MAX_MCP) throw bad(shape);
  const seen = new Set<string>();
  return value.map((raw) => {
    const spec = (raw ?? {}) as Partial<McpSpec>;
    const args = spec.args ?? [];
    if (typeof spec.name !== "string" || !PLUGIN_NAME.test(spec.name) || spec.name.length > 40 || seen.has(spec.name) || spec.name === "ohmygame" || typeof spec.program !== "string" || !Object.hasOwn(programs, spec.program) || !Array.isArray(args) || args.length > 50 || !args.every((arg) => typeof arg === "string" && arg.length <= 1000)) throw bad(shape);
    seen.add(spec.name);
    return { name: spec.name, program: spec.program, args: args as string[] };
  });
}

function readOn(value: unknown): Partial<Record<PluginEvent, string>> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw bad(`${MANIFEST} "on" must map events to entries, such as { "job.finished": "tidy" }`);
  const on: Partial<Record<PluginEvent, string>> = {};
  for (const [event, entry] of Object.entries(value)) {
    if (typeof entry !== "string" || !ENTRY_NAME.test(entry)) throw bad(`${MANIFEST} "on" "${event}" must name one of its entries, such as "tidy"`);
    if ((PLUGIN_EVENTS as readonly string[]).includes(event)) on[event as PluginEvent] = entry;
  }
  return on;
}

const AGENT_ID = /^[a-z][a-z0-9-]{0,29}$/;
/** A program found by name on the PATH: no folders, no options. */
const PROGRAM_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_AGENTS = 5;

/** The manifest's `agents`, checked. */
export function readAgents(value: unknown): AgentSpec[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_AGENTS) throw bad(`${MANIFEST} "agents" must list up to ${MAX_AGENTS} agents`);
  const seen = new Set<string>();
  return value.map((raw, index) => {
    const at = `${MANIFEST} "agents"[${index}]`;
    const spec = raw as Partial<AgentSpec> | null;
    if (!spec || typeof spec !== "object") throw bad(`${at} must be { "id", "title", "driver", ... }`);
    if (typeof spec.id !== "string" || !AGENT_ID.test(spec.id) || seen.has(spec.id)) throw bad(`${at} needs an "id" of its own: lowercase words joined by "-", such as "opencode"`);
    seen.add(spec.id);
    if (typeof spec.title !== "string" || !spec.title.trim() || spec.title.length > 40) throw bad(`${at} needs a "title" of up to 40 characters, such as "OpenCode"`);
    if (!AGENT_DRIVERS.includes(spec.driver as never)) throw bad(`${at} "driver" must be one of ${AGENT_DRIVERS.join(", ")}`);
    const acp = spec.driver === "acp";
    if (acp && (typeof spec.command !== "string" || !PROGRAM_NAME.test(spec.command))) throw bad(`${at} needs "command": the program's name, such as "opencode"`);
    const args = spec.args ?? [];
    if (!Array.isArray(args) || args.length > 10 || !args.every((arg) => typeof arg === "string" && arg.length <= 100)) throw bad(`${at} "args" must list up to 10 arguments`);
    const install = spec.install;
    if (install !== undefined && (typeof install !== "object" || ![install.command, install.signIn].every((text) => typeof text === "string" && text.trim() && text.length <= 200) || typeof install.url !== "string" || !install.url.startsWith("https://")))
      throw bad(`${at} "install" needs "command" (the official install command), "url" (an https page that explains it) and "signIn" (how to sign in after)`);
    return { id: spec.id, title: spec.title.trim(), driver: spec.driver!, ...(acp ? { command: spec.command!, args: args as string[] } : {}), ...(install ? { install: { command: install.command.trim(), url: install.url, signIn: install.signIn.trim() } } : {}) };
  });
}

/** The snake_case prefix of a plugin's entries. */
export const entryPrefix = (plugin: string) => plugin.replaceAll("-", "_");

/** Checks what the plugin's module exported, entry by entry; a bad one is a problem, not a crash. */
export function checkEntry(value: unknown): EntrySpec | string {
  const spec = value as Partial<EntrySpec> & Record<string, unknown>;
  if (!spec || typeof spec !== "object") return "An entry must be an object";
  if (typeof spec.name !== "string" || !ENTRY_NAME.test(spec.name)) return `Entry name ${String(spec.name)} must be snake_case`;
  const command = spec.command ?? spec.name.split("_");
  if (!Array.isArray(command) || !command.length || !command.every((word) => typeof word === "string" && WORD.test(word)))
    return `Entry ${spec.name} needs a command of kebab-case words`;
  if (typeof spec.summary !== "string" || !spec.summary.trim()) return `Entry ${spec.name} needs a one-sentence summary`;
  if (!RISKS.includes(spec.risk as never)) return `Entry ${spec.name} risk must be one of ${RISKS.join(", ")}`;
  const input = spec.input ?? { type: "object", properties: {} };
  if (typeof input !== "object" || (input as { type?: unknown }).type !== "object") return `Entry ${spec.name} input must be a JSON Schema object`;
  if (spec.provides !== undefined && !MEDIA.includes(spec.provides)) return `Entry ${spec.name} provides must be one of ${MEDIA.join(", ")}`;
  let tool: Tool | undefined;
  if (spec.tool !== undefined) {
    const { media, title } = spec.tool as { media?: unknown; title?: unknown };
    const named = words(title, 40);
    if (!Array.isArray(media) || !media.length || !media.every((kind) => TOOL_MEDIA.includes(kind)) || !named) return `Entry ${spec.name} tool must be { "media": [${TOOL_MEDIA.map((kind) => `"${kind}"`).join(", ")} …], "title": a name of up to 40 characters, or language → name with "en" }`;
    const { properties, required } = input as { properties?: Record<string, { type?: unknown }>; required?: unknown[] };
    if (properties?.file?.type !== "string" || (required ?? []).some((name) => name !== "file")) return `Entry ${spec.name} is a tool, so it takes the file as a string "file" and needs nothing else`;
    tool = { media: [...new Set(media as Tool["media"])], title: named };
  }
  const examples = spec.examples ?? [];
  if (!Array.isArray(examples) || examples.length > 10 || !examples.every((example) => example && typeof example === "object" && typeof example.input === "object" && example.input !== null && !Array.isArray(example.input) && (example.about === undefined || typeof example.about === "string")))
    return `Entry ${spec.name} examples must list up to 10 { "input": {...}, "about"? }`;
  return {
    name: spec.name,
    command: command as string[],
    summary: spec.summary.trim(),
    ...(typeof spec.description === "string" ? { description: spec.description } : {}),
    risk: spec.risk!,
    scope: spec.scope === "project" ? "project" : "global",
    input: input as Record<string, unknown>,
    ...(Array.isArray(spec.positional) ? { positional: spec.positional.filter((item): item is string => typeof item === "string") } : {}),
    ...(spec.provides ? { provides: spec.provides } : {}),
    ...(tool ? { tool } : {}),
    ...(spec.agents === false ? { agents: false as const } : {}),
    ...(examples.length ? { examples: examples.map(({ input, about }) => ({ input, ...(about ? { about } : {}) })) } : {}),
  };
}

/** True when `host` is one of `hosts` (a secret's). */
export function allowedHost(hosts: string[], host: string): boolean {
  const name = host.toLowerCase();
  return hosts.some((allowed) => (allowed.startsWith("*.") ? name.endsWith(allowed.slice(1)) : name === allowed));
}
