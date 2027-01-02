// A plugin's omg-plugin.json and the entry definitions its module exports. See docs/plugins.md.
import { isWithinPath } from "../core/relative.ts";
import { existsSync, readFileSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { parseJson } from "../core/stored.ts";
import { MAX_PLUGIN_CATEGORIES, PLUGIN_CATEGORY_IDS, TOOL_MEDIA, type Tool } from "@omg/protocol";
import { schemaPatternProblem } from "../core/catalog.ts";
import { EngineError } from "../core/errors.ts";
import { newer } from "../update/module.ts";

export const MANIFEST = "omg-plugin.json";
/** True when executing from the packaged `lib/omg/engine/main.mjs` bundle rather than TypeScript source or tests. */
export const PACKAGED_BUNDLE = import.meta.url.endsWith("/main.mjs");

/** Becomes the first word of its commands (`omg pixel-sprites search`) and, with `_`, its entries' prefix. */
export const PLUGIN_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SECRET_NAME = /^[a-zA-Z][a-zA-Z0-9]*$/;
/** Slug identifying one user-configured endpoint for a plugin. */
export const ENDPOINT_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
export const MAX_PLUGIN_ENDPOINTS = 20;
/** Prefix in `plugin-keys` for an endpoint's origin-bound credentials (disjoint from `SECRET_NAME`, which forbids `:`). */
export const endpointSecretPrefix = (id: string) => `endpoint:${id}:`;
/** Internal key in `plugin-keys` binding an endpoint credential to its exact authorized URL origin. */
export const endpointSecretKey = (id: string, origin: string) => `${endpointSecretPrefix(id)}${origin}`;
/** Canonical URL origin for an endpoint URL, or undefined if unparseable. */
export const endpointOriginOf = (url: string): string | undefined => {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
};
/** A host name, or `*.` and a domain for all its subdomains. */
const HOST = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const ENTRY_NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const WORD = /^(?![0-9]+$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** What a plugin entry may be: `public` puts something in front of people (a build, a release), and asks first. */
const RISKS = ["read", "write", "paid", "public"] as const;
export const MEDIA = ["image", "video", "audio", "3d"] as const;
export type MediaKind = (typeof MEDIA)[number];

export interface Manifest {
  name: string;
  /** The name people read, such as "ElevenLabs"; `name` is the command's word. */
  displayName?: Words;
  version: string;
  /** The oldest OhMyGame it runs on, such as "0.1.0": a newer plugin needs what older ones lack, so they don't install it. */
  minAppVersion?: string;
  description: Words;
  /** Optional longer overview for complex plugins, shown at the top of the plugin's About tab. */
  about?: Words;
  /** Optional https documentation or project website URL, shown in the plugin's Information card. */
  homepage?: string;
  /** Name → what it is and where to get it, and the only hosts `host.fetch` puts it into requests for. */
  secrets: Record<string, Secret>;
  /** Opt-in declaration for user-configured BYO servers (HTTPS with optional credential, or exact-origin unauthenticated HTTP). */
  endpoints?: EndpointsSpec;
  /** The entries module, relative to the plugin's folder. */
  entries?: string;
  /** Its pages: self-contained HTML files, each shown in one place of the web UI. */
  pages?: Page[];
  /** A folder of templates for `omg new`, one folder each, as the engine's own (docs/plugins.md). */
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
  /**
   * Requests to try it with, as OhMyGame's plugin examples: up to MAX_TRIES sentences a person could send an agent.
   * "Try it" on the plugins page puts one in a new chat's box in a project they pick. Optional; older manifests have none.
   */
  try?: Words[];
  /** Coding agents it adds to chats (Settings › Agents, the model menu), each run by one of the engine's drivers. */
  agents?: AgentSpec[];
}

export const MAX_TRIES = 3;
export const MAX_ABOUT = 1500;
export const MAX_HOMEPAGE = 300;

/** An https URL, trimmed, up to MAX_HOMEPAGE characters. */
export function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_HOMEPAGE) return undefined;
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" && url.hostname ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

export const APP_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Why this OhMyGame can't run a plugin made for a newer one, or undefined when it can. `release` is the installed
 * OhMyGame's version; an engine run from source has none, and is newer than any release.
 */
export function tooNew(plugin: { name: string; minAppVersion?: unknown }, release: string | undefined): string | undefined {
  if (typeof plugin.minAppVersion !== "string" || !plugin.minAppVersion || !release || !newer(plugin.minAppVersion, release)) return undefined;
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
  /** How a person gets it: the official install command, the page that explains it, how to sign in after, and optionally how to update it. */
  install?: { command: string; url: string; signIn: string; update?: string };
  /**
   * Seconds `omg mcp` may wait before handing back a job id. ACP cannot raise the client's MCP tool timeout
   * (Antigravity CLI's is 180 s), so the driver default is 150. Set this when the client's timeout is different.
   */
  mcpWaitSeconds?: number;
}

/** A name in the person's language: text, or language → text with "en" among them. */
export type Words = string | Record<string, string>;

export interface Secret {
  /** Short human-readable label shown in Settings; defaults to the secret's camelCase key. */
  title?: Words;
  /** One sentence on what it is and where to get it. */
  about: Words;
  /** Host names, or `*.` and a domain for all its subdomains. */
  hosts: string[];
  /** True when this key is an alternative or optional credential (setting any one optional secret/endpoint configures the plugin). */
  optional?: boolean;
}

export interface EndpointsSpec {
  /** Short heading shown in Settings; defaults to "Endpoints". */
  title?: Words;
  /** One sentence explaining what user-configured servers this plugin connects to. */
  about: Words;
}

/**
 * Computes plugin-level configuration readiness from declared secrets (and optional user-configured endpoints).
 * Required secrets (`!optional`) must all be set; when every declared secret is `optional: true`, any one set secret
 * or configured endpoint marks the plugin configured.
 */
export function pluginSecretsStatus(
  secrets: Record<string, Secret>,
  configured: Record<string, boolean>,
  options?: { endpointsDeclared?: boolean; endpointCount?: number },
): { ready: boolean; missingKeys: string[]; optionalKeys: string[] } {
  const allKeys = Object.keys(secrets);
  const optionalKeys = allKeys.filter((key) => Boolean(secrets[key]?.optional));
  const requiredKeys = allKeys.filter((key) => !secrets[key]?.optional);
  const endpointCount = options?.endpointCount ?? 0;
  if (requiredKeys.length > 0) {
    const missingKeys = requiredKeys.filter((key) => !configured[key]);
    return { ready: missingKeys.length === 0, missingKeys, optionalKeys };
  }
  if (optionalKeys.length > 0) {
    const anySet = optionalKeys.some((key) => Boolean(configured[key])) || endpointCount > 0;
    return { ready: anySet, missingKeys: anySet ? [] : allKeys, optionalKeys };
  }
  if (options?.endpointsDeclared) {
    return { ready: endpointCount > 0, missingKeys: [], optionalKeys: [] };
  }
  return { ready: true, missingKeys: [], optionalKeys: [] };
}

/** Where a page goes: a whole page from the sidebar, a section of Settings, a panel of the project page, a card on Home. */
export const PAGE_PLACES = ["sidebar", "settings", "project", "home"] as const;
const AREAS = ["left", "center", "right", "bottom"] as const;
export const MAX_PAGES = 8;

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

/** A plugin's icon as a data: URL, for the web page; none when it has none, escapes the plugin folder, or is too large or missing. */
export async function iconOf(folder: string, manifest: Pick<Manifest, "icon">): Promise<string | undefined> {
  if (!manifest.icon) return undefined;
  const mime = ICON_TYPES[path.extname(manifest.icon).toLowerCase()];
  if (!mime) return undefined;
  try {
    const [root, target] = await Promise.all([realpath(folder), realpath(path.resolve(folder, manifest.icon))]);
    if (!isWithinPath(root, target)) return undefined;
    const info = await stat(target);
    if (!info.isFile() || info.size > MAX_ICON_BYTES) return undefined;
    const bytes = await readFile(target);
    if (bytes.length > MAX_ICON_BYTES) return undefined;
    return `data:${mime};base64,${bytes.toString("base64")}`;
  } catch {
    return undefined;
  }
}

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

/** OhMyGame's plugin categories (single source of truth in `@omg/protocol`); unknown tags are ignored on read. */
export const CATEGORIES: readonly string[] = PLUGIN_CATEGORY_IDS;

/** Validates and deduplicates 1–3 canonical plugin categories (for publish overrides). */
export function validatePluginCategories(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const item of raw) {
    const id = item.trim();
    if (!CATEGORIES.includes(id)) throw new EngineError("invalid_input", `Unknown plugin category "${item}". Valid categories: ${CATEGORIES.join(", ")}.`);
    seen.add(id);
  }
  const unique = [...seen];
  if (!unique.length || unique.length > MAX_PLUGIN_CATEGORIES) {
    throw new EngineError("invalid_input", `Choose 1 to ${MAX_PLUGIN_CATEGORIES} categories (primary first). Valid categories: ${CATEGORIES.join(", ")}.`);
  }
  return unique;
}

/** Non-blocking advisory messages for a raw `omg-plugin.json` `categories` field (used by `plugin_check` and Studio). */
export function categoryAdvisories(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw.filter((each): each is string => typeof each === "string") : [];
  if (!list.length) {
    return [`Add 1–${MAX_PLUGIN_CATEGORIES} categories in ${MANIFEST} (primary first) so Discover places this plugin accurately (${CATEGORIES.join(", ")}).`];
  }
  const notes: string[] = [];
  const seen = new Set<string>();
  const duplicates: string[] = [];
  const unknown: string[] = [];
  for (const item of list) {
    if (!CATEGORIES.includes(item)) {
      if (!unknown.includes(item)) unknown.push(item);
      continue;
    }
    if (seen.has(item)) {
      if (!duplicates.includes(item)) duplicates.push(item);
    } else {
      seen.add(item);
    }
  }
  if (unknown.length) {
    notes.push(`Unrecognized ${unknown.length === 1 ? "category" : "categories"} in ${MANIFEST}: ${unknown.join(", ")}. Valid categories: ${CATEGORIES.join(", ")}.`);
  }
  if (duplicates.length) {
    notes.push(`Duplicate ${duplicates.length === 1 ? "category" : "categories"} in ${MANIFEST}: ${duplicates.join(", ")}.`);
  }
  if (seen.size > MAX_PLUGIN_CATEGORIES) {
    notes.push(`${MANIFEST} lists ${seen.size} categories; keep 1–${MAX_PLUGIN_CATEGORIES} (primary first).`);
  }
  return notes;
}

/** Reads the raw manifest's `categories` field and returns non-blocking Discover taxonomy advisories. */
export async function categoryNotes(root: string): Promise<string[]> {
  try {
    const raw = parseJson(await readFile(path.join(root, MANIFEST), "utf8")) as Record<string, unknown>;
    return categoryAdvisories(raw?.categories);
  } catch {
    return [];
  }
}

export interface Program {
  /** What it is and where to get it. */
  about: Words;
  /** Names looked up on the PATH, or paths (`~/` is the home folder, `*` any name in a part); the first found is used unless the plugin picks one. */
  find: string[];
}

export interface WebMatch {
  /** Project-relative file to inspect (defaults to `when`). */
  file?: string;
  /** Dot-separated JSON key path (such as `"creator.version"`); when omitted, checks trimmed lines of the file. */
  json?: string;
  /** Required prefix (or allowed prefixes) on the string value, or on a trimmed line when `json` is omitted. */
  prefix: string | string[];
}

export interface WebSpec {
  when: string;
  match?: WebMatch;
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
  /** Local global read-only entry in the same plugin whose `data.models` refreshes this generator's model choices. */
  modelSource?: string;
  tool?: Tool;
  /** Only its pages call it (writing their own files): left out of agents' MCP tools and a panel chat's list. */
  agents?: false;
  /** Inputs `omg plugin check` checks against the schema, and runs for entries that only read. */
  examples?: { input: Record<string, unknown>; about?: string }[];
}

const bad = (message: string) => new EngineError("invalid_input", message);

/** Parses and validates a raw manifest object for a plugin at `folder`. Unknown fields are ignored. */
export function parseManifest(raw: Record<string, unknown>, folder: string): Manifest {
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
    const title = secret?.title === undefined ? undefined : words(secret.title, 60);
    if (secret?.title !== undefined && !title) throw bad(`Secret "${key}" "title" must be text (at most 60 characters)`);
    if (secret?.optional !== undefined && typeof secret.optional !== "boolean")
      throw bad(`Secret "${key}" "optional" must be a boolean`);
    const about = words(secret?.about, 400);
    if (!SECRET_NAME.test(key) || !about || !hostList(secret.hosts))
      throw bad(`Secret "${key}" needs a camelCase name, "about" (what it is and where to get it) and "hosts" (where it may be sent, such as "api.example.com" or "*.example.com")`);
    secrets[key] = { ...(title ? { title } : {}), about, hosts: secret.hosts!, ...(secret.optional ? { optional: true } : {}) };
  }
  let endpoints: EndpointsSpec | undefined;
  if (raw.endpoints !== undefined) {
    const spec = raw.endpoints as Partial<EndpointsSpec> | null;
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw bad(`${MANIFEST} "endpoints" must be { "about", "title"? }`);
    const title = spec.title === undefined ? undefined : words(spec.title, 60);
    if (spec.title !== undefined && !title) throw bad(`${MANIFEST} "endpoints.title" must be text (at most 60 characters)`);
    const about = words(spec.about, 400);
    if (!about) throw bad(`${MANIFEST} "endpoints" needs "about" (what user-configured servers this plugin connects to)`);
    endpoints = { ...(title ? { title } : {}), about };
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
    let match: WebMatch | undefined;
    if (spec.match !== undefined) {
      const rawMatch = spec.match as Partial<WebMatch> | null;
      const validPrefix = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 100 && value.trim().length > 0;
      const prefixesOk =
        rawMatch &&
        typeof rawMatch === "object" &&
        !Array.isArray(rawMatch) &&
        (validPrefix(rawMatch.prefix) || (Array.isArray(rawMatch.prefix) && rawMatch.prefix.length > 0 && rawMatch.prefix.length <= 10 && rawMatch.prefix.every(validPrefix)));
      const fileOk = rawMatch?.file === undefined || inside(rawMatch.file);
      const jsonOk =
        rawMatch?.json === undefined ||
        (typeof rawMatch.json === "string" && !!rawMatch.json.trim() && rawMatch.json.length <= 200 && rawMatch.json.trim().split(".").every((part) => part.length > 0));
      if (!prefixesOk || !fileOk || !jsonOk)
        throw bad(`${MANIFEST} "web.match" needs "prefix" (a non-empty string or up to 10 strings) and optional project-relative "file" and dot-separated "json" path`);
      const prefix = Array.isArray(rawMatch.prefix) ? [...rawMatch.prefix] : rawMatch.prefix!;
      match = {
        ...(rawMatch.file !== undefined ? { file: rawMatch.file.trim() } : {}),
        ...(rawMatch.json !== undefined ? { json: rawMatch.json.trim() } : {}),
        prefix,
      };
    }
    web = { when: spec.when!, ...(match ? { match } : {}), build: spec.build, folder: spec.folder! };
  }
  const categories = raw.categories ?? [];
  if (!Array.isArray(categories) || !categories.every((category) => typeof category === "string")) throw bad(`${MANIFEST} "categories" must list words, such as "engine" or "art"`);
  const known = [...new Set(categories.filter((category) => CATEGORIES.includes(category)))];
  const displayName = raw.displayName === undefined ? undefined : words(raw.displayName, 60);
  if (raw.displayName !== undefined && !displayName) throw bad(`${MANIFEST} "displayName" must be a name of up to 60 characters, or language → name with "en"`);
  const description = words(raw.description, 500);
  if (!description) throw bad(`${MANIFEST} needs "description": a sentence of up to 500 characters, or language → text with "en"`);
  const about = raw.about === undefined ? undefined : words(raw.about, MAX_ABOUT);
  if (raw.about !== undefined && !about) throw bad(`${MANIFEST} "about" must be text of up to ${MAX_ABOUT} characters, or language → text with "en"`);
  const homepage = raw.homepage === undefined ? undefined : httpsUrl(raw.homepage);
  if (raw.homepage !== undefined && !homepage) throw bad(`${MANIFEST} "homepage" must be an https URL of up to ${MAX_HOMEPAGE} characters`);
  const tries = raw.try === undefined ? [] : Array.isArray(raw.try) && raw.try.length <= MAX_TRIES ? raw.try.map((each) => words(each, 200)) : [undefined];
  if (tries.some((each) => !each)) throw bad(`${MANIFEST} "try" must list up to ${MAX_TRIES} requests to try it with, each up to 200 characters, or language → text with "en"`);
  const agents = readAgents(raw.agents);
  return { name, ...(displayName ? { displayName } : {}), version: text("version"), ...(typeof raw.minAppVersion === "string" ? { minAppVersion: raw.minAppVersion } : {}), programs: Object.fromEntries(Object.entries(programs).map(([key, value]) => [key, { about: words(value.about, 400)!, find: value.find! }])), ...(web ? { web } : {}), description, ...(about ? { about } : {}), ...(homepage ? { homepage } : {}), secrets, ...(endpoints ? { endpoints } : {}), ...(entries ? { entries } : {}), ...(uses.length ? { uses: uses as string[] } : {}), ...(pages.length ? { pages: (pages as Page[]).map(({ id, place, file, title, area }) => ({ id, place, file, ...(title ? { title: words(title, 40)! } : {}), ...(area ? { area } : {}) })) } : {}), ...(templates ? { templates } : {}), ...(skills ? { skills } : {}), ...(known.length ? { categories: known } : {}), ...(icon ? { icon } : {}), ...(tries.length ? { try: tries as Words[] } : {}), ...(agents.length ? { agents } : {}) };
}

/** Synchronously reads and validates the manifest in `folder`. */
export function readManifestSync(folder: string): Manifest {
  const file = path.join(folder, MANIFEST);
  if (!existsSync(file)) throw bad(`No ${MANIFEST} in ${folder}. A plugin is a folder with one at its top.`);
  let raw: Record<string, unknown>;
  try {
    raw = parseJson(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (cause) {
    throw bad(`${file} is not valid JSON: ${(cause as Error).message}`);
  }
  return parseManifest(raw, folder);
}

/** Reads and checks the manifest in `folder`. Unknown fields are ignored, so newer plugins still load. */
export async function readManifest(folder: string): Promise<Manifest> {
  const file = path.join(folder, MANIFEST);
  if (!existsSync(file)) throw bad(`No ${MANIFEST} in ${folder}. A plugin is a folder with one at its top.`);
  let raw: Record<string, unknown>;
  try {
    raw = parseJson(await readFile(file, "utf8")) as Record<string, unknown>;
  } catch (cause) {
    throw bad(`${file} is not valid JSON: ${(cause as Error).message}`);
  }
  return parseManifest(raw, folder);
}

export const AGENT_ID = /^[a-z][a-z0-9-]{0,29}$/;
/** A program found by name on the PATH: no folders, no options. */
const PROGRAM_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const MAX_AGENTS = 5;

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
    const installUrl = install && typeof install === "object" ? httpsUrl(install.url) : undefined;
    const installUpdate = install && typeof install === "object" && install.update !== undefined ? install.update : undefined;
    const badUpdate = installUpdate !== undefined && (typeof installUpdate !== "string" || !installUpdate.trim() || installUpdate.length > 200);
    if (install !== undefined && (typeof install !== "object" || ![install.command, install.signIn].every((text) => typeof text === "string" && text.trim() && text.length <= 200) || !installUrl || badUpdate))
      throw bad(`${at} "install" needs "command" (the official install command), "url" (an https page that explains it) and "signIn" (how to sign in after)`);
    const wait = (raw as { mcpWaitSeconds?: unknown }).mcpWaitSeconds;
    if (wait !== undefined && (typeof wait !== "number" || !Number.isInteger(wait) || wait < 1 || wait > 3600))
      throw bad(`${at} "mcpWaitSeconds" must be an integer number of seconds from 1 to 3600`);
    return {
      id: spec.id,
      title: spec.title.trim(),
      driver: spec.driver!,
      ...(acp ? { command: spec.command!, args: args as string[] } : {}),
      ...(install && installUrl
        ? { install: { command: install.command.trim(), url: installUrl, signIn: install.signIn.trim(), ...(typeof installUpdate === "string" ? { update: installUpdate.trim() } : {}) } }
        : {}),
      ...(typeof wait === "number" ? { mcpWaitSeconds: wait } : {}),
    };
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
  if (!input || typeof input !== "object" || Array.isArray(input) || (input as { type?: unknown }).type !== "object") return `Entry ${spec.name} input must be a JSON Schema object`;
  const patternIssue = schemaPatternProblem(input);
  if (patternIssue) return `Entry ${spec.name} schema ${patternIssue}`;
  if (spec.provides !== undefined && !MEDIA.includes(spec.provides)) return `Entry ${spec.name} provides must be one of ${MEDIA.join(", ")}`;
  if (spec.modelSource !== undefined) {
    if (!spec.provides) return `Entry ${spec.name} sets modelSource, which is only valid on entries with provides`;
    if (typeof spec.modelSource !== "string" || !ENTRY_NAME.test(spec.modelSource)) {
      return `Entry ${spec.name} modelSource must name a snake_case entry in the same plugin`;
    }
  }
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
    ...(spec.modelSource ? { modelSource: spec.modelSource } : {}),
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
