// The legacy bridge: the old daemon's agent tools become catalog entries.
// Each bridged entry goes away when Next rebuilds that capability (plan §4).
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CallResult, Risk, Scope } from "@omg/protocol";
import { Type } from "typebox";
import type { Config } from "../config.ts";
import { defineEntry, type CallContext, type Cost, type Entry } from "../entry.ts";
import { EngineError } from "../errors.ts";
import type { EngineModule } from "../module.ts";
import { LegacyDaemon, sourceCommand, type LegacyRunning } from "./daemon.ts";
import { copyFile, mkdir } from "node:fs/promises";
import { cutoutFile, describeCutout, ON_MAGENTA } from "../image/module.ts";
import { findProject, projectRoot } from "../project/module.ts";
import { ProjectRegistry } from "../project/registry.ts";
import { describePlan, planImport, runImport } from "./import-app.ts";
import { defaultAppFolder, importSettings } from "./import-settings.ts";
import { LegacyMcpClient, type McpTool, type McpToolResult } from "./mcp.ts";

interface Mapping {
  command: string[];
  risk: Risk;
  scope?: Scope;
  positional?: string[];
  experimental?: boolean;
  /** Makes a media file: gets `--save-as` to copy it where the game wants it. */
  saves?: boolean;
  /** Makes a picture from a prompt: gets `--transparent`. */
  transparent?: boolean;
  /** What to say instead of an empty JSON list. */
  empty?: string;
  /** The kind `inspect_media_models` takes, to tell the person in a chat which model a generation uses. */
  media?: "image" | "video" | "audio" | "3d" | "animation";
}

/** How each old tool appears in Next. Tools not listed here appear under `omg legacy`. */
const MAPPINGS: Record<string, Mapping | "hidden"> = {
  list_projects: { command: ["legacy", "projects"], risk: "read", scope: "global", empty: "The OhMyGame app has no projects yet. It learns of a project the first time a command that needs it runs there." },
  get_project: { command: ["project", "show"], risk: "read" },
  project_guide: { command: ["project", "guide"], risk: "read", positional: ["topic"] },
  inspect_media_models: { command: ["legacy", "models"], risk: "read", positional: ["media"] },
  generate_image: { command: ["legacy", "gen", "image"], risk: "paid", positional: ["prompt"], saves: true, transparent: true, media: "image" },
  generate_video: { command: ["legacy", "gen", "video"], risk: "paid", positional: ["prompt"], saves: true, media: "video" },
  generate_3d_asset: { command: ["legacy", "gen", "3d"], risk: "paid", positional: ["prompt"], saves: true, media: "3d" },
  animate_3d_asset: { command: ["gen", "animate"], risk: "paid", positional: ["modelPath"], saves: true, media: "animation" },
  generate_audio: { command: ["legacy", "gen", "audio"], risk: "paid", positional: ["prompt"], saves: true, media: "audio" },
  remove_image_background: { command: ["image", "remove-bg"], risk: "paid", positional: ["sourcePath"], saves: true },
  list_background_removal_models: {
    command: ["image", "bg-models"],
    risk: "read",
    empty:
      "No background removal model is set up. For a picture on a flat color, `omg image cutout <file>` removes the background on this computer for free. To use the models set up in the OhMyGame app, run `omg dev import-settings`.",
  },
  // Next reads and writes the canvas itself (canvas edit, read, gen); nodes set to the app's models still run there.
  generate_canvas_media: { command: ["legacy", "canvas-gen"], risk: "paid" },
  canvas_check: "hidden",
  canvas_read: "hidden",
  canvas_edit: "hidden",
  canvas_initialize: "hidden",
  // Next searches plugins' asset sources itself (omg assets search, plugins/sources.ts).
  asset_search: "hidden",
  web_fetch: { command: ["web", "fetch"], risk: "read", scope: "global", positional: ["url"] },
  fork_plugin: { command: ["plugin", "fork"], risk: "write", experimental: true },
  // These need the desktop app's windows; every H1 agent tried game_use and failed.
  // Next gets its own headless playtest in M2.
  game_use: "hidden",
  panel_screenshot: "hidden",
  browser_use: "hidden",
  // The working folder picks the project, and jobs are Next's own.
  open_project: "hidden",
  get_job: "hidden",
  wait_job: "hidden",
  cancel_job: "hidden",
};

const NO_PROJECT = "No OhMyGame project is selected";
const SAVE_AS = "saveAs";
const TRANSPARENT = "transparent";
// The old tools say "Generated image saved to <path>" or "Saved <path>", relative to the project.
const SAVED = /(?:\bsaved to |^Saved )(\S+?)[.,;]?(?=\s|$)/m;
const NOT_AVAILABLE = /^Tool (\w+) is not available for project [^.]*\.?\s*(.*)$/s;
const STILL_RUNNING = /still running as job ([\w-]+)\./;
const SETUP = "omg config set legacy.root <path to an OhMyGame checkout>";

export interface LegacyOptions {
  /** Overrides how the daemon starts (tests use a fake one). */
  command?: { command: string[]; cwd: string };
}

export function legacyModule(options: LegacyOptions = {}): EngineModule {
  return ({ home, catalog, config, log, loading }) => {
    const dataDirectory = path.join(home, "legacy");
    const toolsFile = path.join(dataDirectory, "external-mcp", "tools.json");
    let daemon: LegacyDaemon | undefined;

    const launch = (): { command: string[]; cwd: string } | undefined => {
      if (options.command) return options.command;
      const fromEnv = process.env.OMG_LEGACY_COMMAND;
      if (fromEnv) return { command: JSON.parse(fromEnv) as string[], cwd: process.cwd() };
      const root = config.get("legacy.root").value;
      return root ? sourceCommand(root) : undefined;
    };
    const ensureDaemon = (): LegacyDaemon => {
      if (daemon) return daemon;
      const how = launch();
      if (!how) throw new EngineError("unavailable", "This needs the OhMyGame daemon, and no OhMyGame checkout is set.", { next: SETUP });
      daemon = new LegacyDaemon({ dataDirectory, ...how, logFile: path.join(home, "run", "legacy.log") });
      return daemon;
    };
    const start = async (): Promise<LegacyRunning> => {
      try {
        const running = await ensureDaemon().start();
        lastError = undefined;
        registerTools();
        return running;
      } catch (cause) {
        failed(cause);
        throw cause;
      }
    };
    const client = new LegacyMcpClient(async () => (await start()).mcp);
    /** Tells the old app about the project `cwd` is in, the first time a bridged command needs it. */
    const register = async (cwd: string | undefined): Promise<boolean> => {
      const root = cwd && (await findProject(cwd));
      if (!root) return false;
      const legacy = await start();
      const response = await fetch(`${legacy.url}/projects`, {
        method: "POST",
        headers: { authorization: `Bearer ${legacy.appToken}`, "content-type": "application/json" },
        body: JSON.stringify({ name: path.basename(root), type: "web-game", workspacePath: root }),
      });
      const body = (await response.json().catch(() => ({}))) as { id?: string; error?: string };
      if (!response.ok || !body.id) throw new EngineError("failed", `The OhMyGame app could not open this project: ${body.error ?? `HTTP ${response.status}`}`);
      client.reset();
      return true;
    };

    const registerTools = () => {
      if (!existsSync(toolsFile)) return;
      try {
        const { tools } = JSON.parse(readFileSync(toolsFile, "utf8")) as { tools: McpTool[] };
        const entries = tools.flatMap((tool) => toolEntry(tool, client, register) ?? []);
        const signature = entries.map((entry) => JSON.stringify(entry.descriptor)).join("\n");
        if (signature === registered) return;
        registered = signature;
        for (const problem of catalog.replaceGroup("legacy-tools", entries)) log(`legacy bridge: ${problem}`);
      } catch (cause) {
        log(`legacy bridge: unreadable ${toolsFile}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    };
    let registered = "";
    let lastError: string | undefined;
    const failed = (cause: unknown) => {
      lastError = cause instanceof Error ? cause.message : String(cause);
      log(`legacy bridge: ${lastError}`);
    };

    catalog.register(...coreEntries({ client, stop: () => daemon?.stop() ?? Promise.resolve(), running: () => !!daemon?.running, lastError: () => lastError, dataDirectory, home, config, launch }));
    registerTools();
    // First run: start the daemon in the background so its commands appear.
    if (!existsSync(toolsFile) && launch())
      loading(start().catch(() => {}));

    config.onChange(async (key) => {
      if (key !== "legacy.root") return;
      await daemon?.stop();
      daemon = undefined;
      client.reset();
      if (launch()) loading(start().catch(() => {}));
    });

    return {
      async stop() {
        await daemon?.stop();
      },
    };
  };
}

type Register = (cwd: string | undefined) => Promise<boolean>;

function toolEntry(tool: McpTool, client: LegacyMcpClient, register: Register): Entry | undefined {
  const mapping = MAPPINGS[tool.name];
  if (mapping === "hidden") return undefined;
  const known = mapping ?? {
    command: ["legacy", tool.name.replaceAll("_", "-")],
    risk: tool.name.startsWith("generate_") ? "paid" : "write",
    experimental: true,
  };
  const schema = rename(tool.inputSchema) as Record<string, unknown>;
  if (known.saves)
    schema.properties = {
      ...(schema.properties as object),
      [SAVE_AS]: { type: "string", minLength: 1, description: "Also copy the result to this path in the project, e.g. assets/player.png" },
      ...(known.transparent ? { [TRANSPARENT]: { type: "boolean", default: false, description: "Draw on a plain magenta background and remove it on this computer, for a sprite with transparency" } } : {}),
    };
  const properties = (schema.properties ?? {}) as Record<string, unknown>;
  const description = rename(tool.description ?? tool.name) as string;
  const entry = defineEntry({
    name: `legacy_${tool.name}`,
    command: known.command,
    summary: firstSentence(description),
    description,
    risk: known.risk as "read",
    scope: known.scope ?? "project",
    positional: (known.positional ?? []).filter((name) => name in properties) as never[],
    input: { type: "object", ...schema } as unknown as ReturnType<typeof Type.Object>,
    ...(known.experimental ? { experimental: true } : {}),
    ...(known.media && known.risk === "paid" ? { cost: (input: Record<string, unknown>, context: CallContext) => costOf(client, register, known.media!, input, context) } : {}),
    run: async (input, context) => {
      const { [SAVE_AS]: saveAs, [TRANSPARENT]: transparent, ...rest } = input as Record<string, unknown>;
      if (transparent === true && typeof rest.prompt === "string") rest.prompt = `${rest.prompt.trim().replace(/[.\s]*$/, ".")} ${ON_MAGENTA}`;
      const result = await callTool(client, register, tool.name, rest, context, known.risk === "paid", known.empty);
      if (transparent === true) return cutoutResult(result, typeof saveAs === "string" ? saveAs : undefined, context.cwd);
      return typeof saveAs === "string" ? saveCopy(result, saveAs, context.cwd) : result;
    },
  });
  return entry;
}

/**
 * The model a generation would use, as the old app picks it: the one the input names, or the project's default.
 * The old app knows no prices, so the note says who pays.
 */
async function costOf(client: LegacyMcpClient, register: Register, media: NonNullable<Mapping["media"]>, input: Record<string, unknown>, context: CallContext): Promise<Cost | undefined> {
  const named = Object.values(input).find((value): value is { provider: string; id: string } => {
    const ref = value as { provider?: unknown; id?: unknown } | null;
    return typeof ref === "object" && ref !== null && typeof ref.provider === "string" && typeof ref.id === "string";
  });
  const query = { media, ...(media === "audio" && typeof input.kind === "string" ? { kind: input.kind } : {}), ...(named ? { model: { provider: named.provider, id: named.id } } : {}) };
  const details = JSON.parse((await callTool(client, register, "inspect_media_models", query, context, false)).text) as { effective?: ModelInfo | null; model?: ModelInfo | null };
  const model = named ? (details.model ?? { ...named, name: named.id }) : details.effective;
  return model ? describeCost(model) : undefined;
}

type ModelInfo = { provider: string; id: string; name?: string };

export function describeCost(model: ModelInfo): Cost {
  const name = model.name ?? model.id;
  // The old app runs these through an agent CLI the person signed in to (Codex Image is `codex-cli`).
  if (model.provider.endsWith("-cli")) return { model: name, free: true, note: "No extra cost: it runs on your own agent sign-in." };
  // Account models come with a free quota, and the old app names them so.
  if (/·\s*Free$/.test(name)) return { model: name, free: true, note: "Free within your OhMyGame account's quota." };
  return { model: `${name} (${model.provider})`, free: false, note: `Your ${model.provider} account pays for it; OhMyGame doesn't know the price.` };
}

/**
 * Calls an old tool and follows its job to the end. Paid calls are never
 * aborted mid-request: the daemon would keep the generation running without
 * telling us its job, so a cancel waits for the answer and cancels the job.
 */
async function callTool(client: LegacyMcpClient, register: Register, name: string, input: unknown, context: CallContext, paid: boolean, empty?: string): Promise<CallResult> {
  const { cwd, signal } = context;
  let result = await client.callTool(cwd, name, input, paid ? undefined : signal);
  // Nothing ran yet, so trying again once the app knows the project is safe.
  if (result.isError && textOf(result).includes(NO_PROJECT) && (await register(cwd))) result = await client.callTool(cwd, name, input, paid ? undefined : signal);
  for (;;) {
    const job = runningJob(result);
    if (!job) break;
    context.progress(`${name} is running`);
    try {
      if (signal.aborted) throw signal.reason;
      // Leaving a wait is harmless: only cancel_job stops the generation.
      result = await client.callTool(cwd, "wait_job", { jobId: job, timeoutSeconds: 30 }, signal);
    } catch (cause) {
      if (!signal.aborted) throw cause;
      await client.callTool(cwd, "cancel_job", { jobId: job }).catch(() => {});
      throw new EngineError("cancelled", `Cancelled ${name}`);
    }
  }
  const done = toResult(result);
  return emptyList(done.text) ? { ...done, text: empty ?? "Nothing to list." } : done;
}

/** An old tool's answer that is only an empty list: `[]`, or an object holding nothing but empty lists (and nulls). */
function emptyList(text: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  if (Array.isArray(value)) return value.length === 0;
  if (!value || typeof value !== "object") return false;
  const values = Object.values(value);
  return values.some(Array.isArray) && values.every((item) => item === null || (Array.isArray(item) && item.length === 0));
}

/** Copies what a generation saved (named in its text) to where the caller wants it, inside the project. */
async function saveCopy(result: CallResult, saveAs: string, cwd: string | undefined): Promise<CallResult> {
  const saved = SAVED.exec(result.text)?.[1];
  if (!cwd || !saved) return { ...result, text: `${result.text}\nCould not find the saved file, so no copy was made at ${saveAs}.` };
  const root = await projectRoot(cwd);
  const source = path.resolve(root, saved);
  let target = path.resolve(cwd, saveAs);
  const inside = (file: string) => file.startsWith(`${root}${path.sep}`);
  if (!inside(target)) throw new EngineError("invalid_input", `--save-as must be inside the project (${root}); the result is still at ${saved}.`);
  const extension = path.extname(source);
  const asked = path.extname(target);
  let note = "";
  if (asked.toLowerCase() !== extension.toLowerCase()) {
    target = `${target.slice(0, target.length - asked.length)}${extension}`;
    if (asked) note = ` (the file is ${extension}, not ${asked})`;
  }
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(source, target);
  return { ...result, text: `${result.text}\nCopied to ${path.relative(cwd, target)}${note}.`, files: [...(result.files ?? []), target] };
}

/** Takes the magenta off a `--transparent` picture: into `saveAs`, or next to the original. Never fails a paid call. */
async function cutoutResult(result: CallResult, saveAs: string | undefined, cwd: string | undefined): Promise<CallResult> {
  const saved = SAVED.exec(result.text)?.[1];
  if (!cwd || !saved) return { ...result, text: `${result.text}\nCould not find the saved file, so the background was not removed.` };
  const root = await projectRoot(cwd);
  const source = path.resolve(root, saved);
  const target = saveAs ? path.resolve(cwd, saveAs) : path.join(path.dirname(source), `${path.basename(source, path.extname(source))}-cutout.png`);
  if (!target.startsWith(`${root}${path.sep}`)) throw new EngineError("invalid_input", `--save-as must be inside the project (${root}); the result is still at ${saved}.`);
  try {
    const done = await cutoutFile(source, target);
    return { ...result, text: `${result.text}\n${describeCutout(done, cwd)}`, files: [...(result.files ?? []), done.file] };
  } catch (cause) {
    const why = cause instanceof Error ? cause.message : String(cause);
    const copy = saveAs ? await saveCopy(result, saveAs, cwd) : result;
    return { ...copy, text: `${copy.text}\nThe background was not removed: ${why}` };
  }
}

function runningJob(result: McpToolResult): string | undefined {
  if (result.isError) return undefined;
  const text = result.content?.find((part) => part.type === "text")?.text ?? "";
  return STILL_RUNNING.exec(text)?.[1];
}

function textOf(result: McpToolResult): string {
  return (result.content ?? [])
    .filter((part) => part.type === "text" && part.text)
    .map((part) => part.text)
    .join("\n");
}

function toResult(result: McpToolResult): CallResult {
  const text = textOf(result);
  if (result.isError) {
    if (text.includes(NO_PROJECT))
      throw new EngineError("conflict", "This folder is not an OhMyGame project.", { next: "omg init" });
    const unavailable = NOT_AVAILABLE.exec(text);
    if (unavailable) {
      const mapping = MAPPINGS[unavailable[1]!];
      const command = mapping && mapping !== "hidden" ? `omg ${mapping.command.join(" ")}` : unavailable[1];
      const why = unavailable[2];
      throw new EngineError("unavailable", `${command} can't be used in this project.${why ? ` ${why}` : ""}`);
    }
    throw new EngineError("failed", text || "The OhMyGame tool failed");
  }
  const images = (result.content ?? []).filter((part) => part.type === "image").length;
  return {
    text,
    ...(result.structuredContent !== undefined || images ? { data: { ...(result.structuredContent as object | undefined), ...(images ? { inlineImages: images } : {}) } } : {}),
  };
}

/** Old tools whose work the engine's own commands now front: descriptions point there. */
const SHOWN: Record<string, string> = { generate_image: "gen image", generate_video: "gen video", generate_3d_asset: "gen 3d", generate_audio: "gen audio", inspect_media_models: "models", generate_canvas_media: "canvas gen", canvas_edit: "canvas edit", canvas_read: "canvas read", canvas_check: "canvas read", canvas_initialize: "canvas edit" };

const TOOL_NAME = new RegExp(`\\b(${Object.keys(MAPPINGS).filter((name) => MAPPINGS[name] !== "hidden" || SHOWN[name]).join("|")})\\b`, "g");

/** Old descriptions name old tools; Next users know them as commands. */

function rename(value: unknown): unknown {
  if (typeof value === "string") return value.replace(TOOL_NAME, (name) => `\`omg ${SHOWN[name] ?? (MAPPINGS[name] as Mapping).command.join(" ")}\``);
  if (Array.isArray(value)) return value.map(rename);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "description" || typeof item === "object" ? rename(item) : item]));
  return value;
}

function firstSentence(text: string): string {
  const sentence = /^.+?[.!?](?=\s|$)/.exec(text.trim())?.[0] ?? text.trim();
  return sentence.length > 100 ? `${sentence.slice(0, 97)}...` : sentence;
}

interface CoreOptions {
  client: LegacyMcpClient;
  stop: () => Promise<void>;
  running: () => boolean;
  lastError: () => string | undefined;
  dataDirectory: string;
  home: string;
  config: Config;
  launch: () => { command: string[]; cwd: string } | undefined;
}

/** The app's folder and where copies go, from the input or the defaults. */
function appFolders(input: { from?: string; into?: string }, cwd: string | undefined, config: Config): [string, string] {
  const resolve = (value: string) => path.resolve(cwd ?? process.cwd(), value.replace(/^~(?=$|\/)/, os.homedir()));
  return [input.from ? resolve(input.from) : defaultAppFolder(), resolve(input.into ?? config.get("projects.folder").value ?? "~/Games")];
}

/** Entries the bridge adds besides the old tools. */
function coreEntries(options: CoreOptions): Entry[] {
  return [
    defineEntry({
      name: "dev_import_settings",
      command: ["dev", "import-settings"],
      summary: "Copy model, provider and plugin settings from the OhMyGame app",
      description:
        "Copies the app's settings, sign-ins to providers and installed plugins into the bridge's own data folder, so Next generates with the same models. Projects, the library, caches and history stay behind. The app's folder is only read. Run it again to take newer settings; it replaces what an earlier import copied.",
      risk: "write",
      scope: "global",
      input: Type.Object({
        from: Type.Optional(Type.String({ minLength: 1, description: "The app's user data folder; found automatically when left out" })),
      }),
      async run(input, context) {
        const from = input.from ? path.resolve(context.cwd ?? process.cwd(), input.from) : defaultAppFolder();
        // The daemon must not hold these files while they change.
        await options.stop();
        options.client.reset();
        const summary = await importSettings(from, options.dataDirectory);
        return {
          text: `Copied ${summary.copied.length} items from ${from}.\nLeft out: ${summary.skipped.join(", ") || "nothing"}.\nThe OhMyGame daemon uses them from its next start.`,
          data: summary,
        };
      },
    }),
    defineEntry({
      name: "app_import",
      command: ["import"],
      summary: "Bring the OhMyGame app's projects and settings over",
      description:
        "Copies the projects the app kept in its own folder into ordinary folders, lists the ones in your own folders where they are, and copies the model, provider and plugin settings. Shows what it would do without --yes. Each project's chats in the app come as chats (what was said, steps and pictures; not the file history), and the agent gets a chat's conversation with the next message. The app's folder is only read; importing again only brings what is new. The sign-in stays behind.",
      risk: "write",
      scope: "global",
      input: Type.Object({
        from: Type.Optional(Type.String({ minLength: 1, description: "The app's user data folder; found automatically when left out" })),
        into: Type.Optional(Type.String({ minLength: 1, description: "Where copied projects go; the projects.folder setting, else ~/Games, when left out" })),
      }),
      preview: async (input, context) => {
        const plan = await planImport(...appFolders(input, context.cwd, options.config), options.home);
        return { text: describePlan(plan), data: plan };
      },
      async run(input, context) {
        const [from, into] = appFolders(input, context.cwd, options.config);
        if (!existsSync(path.join(from, "data"))) throw new EngineError("not_found", `No OhMyGame data at ${from}.`, { next: "omg import --from <the app's user data folder>" });
        const plan = await planImport(from, into, options.home);
        // The daemon must not hold the settings while they change.
        await options.stop();
        options.client.reset();
        const settings = await importSettings(from, options.dataDirectory);
        const registry = ProjectRegistry.for(options.home);
        const { roots, chats, failed } = await runImport(plan, options.home, (root) => registry.record(root, { force: true }));
        const lines = [
          `Brought over ${roots.length} project${roots.length === 1 ? "" : "s"}${roots.length ? `: ${roots.map((root) => path.basename(root)).join(", ")}` : ""}${chats ? `, and ${chats} chat${chats === 1 ? "" : "s"}` : ""}.`,
          ...(failed.length ? [`Couldn't read ${failed.length} chat${failed.length === 1 ? "" : "s"}: ${failed.join("; ")}.`] : []),
          ...(plan.skipped.length ? [`Left out ${plan.skipped.length}: ${plan.skipped.map((skipped) => `${skipped.name} (${skipped.why})`).join("; ")}.`] : []),
          `Copied ${settings.copied.length} settings items; the old app's daemon uses them from its next start.`,
          "Sign in again with omg login.",
        ];
        return { text: lines.join("\n"), data: { projects: roots, chats, failed, skipped: plan.skipped, settings } };
      },
    }),
    defineEntry({
      name: "legacy_status",
      command: ["legacy", "status"],
      summary: "Show the OhMyGame daemon Next borrows capabilities from",
      risk: "read",
      scope: "global",
      input: Type.Object({}),
      async run() {
        const root = options.config.get("legacy.root");
        const how = options.launch();
        const lastError = options.lastError();
        const data = { configured: !!how, root: root.value ?? null, running: options.running(), lastError: lastError ?? null, dataDirectory: options.dataDirectory, log: path.join(options.home, "run", "legacy.log") };
        const lines = [
          how ? `Daemon: ${data.running ? "running" : "starts when needed"}` : `Daemon: not set up; run \`${SETUP}\``,
          ...(lastError && !data.running ? [`Last start failed: ${lastError}`] : []),
          ...(root.value ? [`Checkout: ${root.value}`] : []),
          `Data: ${data.dataDirectory}`,
          `Log: ${data.log}`,
        ];
        return { text: lines.join("\n"), data };
      },
    }),
    defineEntry({
      name: "legacy_stop",
      command: ["legacy", "stop"],
      summary: "Stop the OhMyGame daemon; the next command that needs it starts it again",
      risk: "write",
      scope: "global",
      input: Type.Object({}),
      async run() {
        const was = options.running();
        await options.stop();
        options.client.reset();
        return { text: was ? "Stopped the OhMyGame daemon." : "The OhMyGame daemon was not running.", data: { stopped: was } };
      },
    }),
  ];
}
