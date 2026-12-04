// The legacy bridge: the old daemon's agent tools become catalog entries.
// Each bridged entry goes away when Next rebuilds that capability (plan §4).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { CallResult, Risk, Scope } from "@omg/protocol";
import { Type } from "typebox";
import type { Config } from "../config.ts";
import { defineEntry, type CallContext, type Entry } from "../entry.ts";
import { EngineError } from "../errors.ts";
import type { EngineModule } from "../module.ts";
import { LegacyDaemon, sourceCommand, type LegacyRunning } from "./daemon.ts";
import { copyFile, mkdir } from "node:fs/promises";
import { projectRoot } from "../preview/module.ts";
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
}

/** How each old tool appears in Next. Tools not listed here appear under `omg legacy`. */
const MAPPINGS: Record<string, Mapping | "hidden"> = {
  list_projects: { command: ["projects"], risk: "read", scope: "global" },
  get_project: { command: ["project", "show"], risk: "read" },
  project_guide: { command: ["project", "guide"], risk: "read", positional: ["topic"] },
  inspect_media_models: { command: ["models"], risk: "read", positional: ["media"] },
  generate_image: { command: ["gen", "image"], risk: "paid", positional: ["prompt"], saves: true },
  generate_video: { command: ["gen", "video"], risk: "paid", positional: ["prompt"], saves: true },
  generate_3d_asset: { command: ["gen", "3d"], risk: "paid", positional: ["prompt"], saves: true },
  animate_3d_asset: { command: ["gen", "animate"], risk: "paid", positional: ["modelPath"], saves: true },
  generate_audio: { command: ["gen", "audio"], risk: "paid", positional: ["prompt"], saves: true },
  remove_image_background: { command: ["image", "remove-bg"], risk: "paid", positional: ["sourcePath"], saves: true },
  list_background_removal_models: { command: ["image", "bg-models"], risk: "read" },
  canvas_check: { command: ["canvas", "check"], risk: "read" },
  canvas_initialize: { command: ["canvas", "init"], risk: "write" },
  generate_canvas_media: { command: ["canvas", "gen"], risk: "paid" },
  asset_search: { command: ["assets", "search"], risk: "read", positional: ["query"] },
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

    const registerTools = () => {
      if (!existsSync(toolsFile)) return;
      try {
        const { tools } = JSON.parse(readFileSync(toolsFile, "utf8")) as { tools: McpTool[] };
        const entries = tools.flatMap((tool) => toolEntry(tool, client) ?? []);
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

    catalog.register(...coreEntries({ start, client, stop: () => daemon?.stop() ?? Promise.resolve(), running: () => !!daemon?.running, lastError: () => lastError, dataDirectory, home, config, launch }));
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

function toolEntry(tool: McpTool, client: LegacyMcpClient): Entry | undefined {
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
    run: async (input, context) => {
      const { [SAVE_AS]: saveAs, ...rest } = input as Record<string, unknown>;
      const result = await callTool(client, tool.name, rest, context, known.risk === "paid");
      return typeof saveAs === "string" ? saveCopy(result, saveAs, context.cwd) : result;
    },
  });
  return entry;
}

/**
 * Calls an old tool and follows its job to the end. Paid calls are never
 * aborted mid-request: the daemon would keep the generation running without
 * telling us its job, so a cancel waits for the answer and cancels the job.
 */
async function callTool(client: LegacyMcpClient, name: string, input: unknown, context: CallContext, paid: boolean): Promise<CallResult> {
  const { cwd, signal } = context;
  let result = await client.callTool(cwd, name, input, paid ? undefined : signal);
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
  return toResult(result);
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

function runningJob(result: McpToolResult): string | undefined {
  if (result.isError) return undefined;
  const text = result.content?.find((part) => part.type === "text")?.text ?? "";
  return STILL_RUNNING.exec(text)?.[1];
}

function toResult(result: McpToolResult): CallResult {
  const text = (result.content ?? [])
    .filter((part) => part.type === "text" && part.text)
    .map((part) => part.text)
    .join("\n");
  if (result.isError) {
    if (text.includes(NO_PROJECT))
      throw new EngineError("conflict", "This folder is not an OhMyGame project.", { next: "omg init" });
    const unavailable = NOT_AVAILABLE.exec(text);
    if (unavailable) {
      const mapping = MAPPINGS[unavailable[1]!];
      const command = mapping && mapping !== "hidden" ? `omg ${mapping.command.join(" ")}` : unavailable[1];
      const why = unavailable[2] || (unavailable[1] === "asset_search" ? "It needs an asset source plugin turned on in OhMyGame." : "");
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

const TOOL_NAME = new RegExp(`\\b(${Object.keys(MAPPINGS).filter((name) => MAPPINGS[name] !== "hidden").join("|")})\\b`, "g");

/** Old descriptions name old tools; Next users know them as commands. */
function rename(value: unknown): unknown {
  if (typeof value === "string") return value.replace(TOOL_NAME, (name) => `\`omg ${(MAPPINGS[name] as Mapping).command.join(" ")}\``);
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
  start: () => Promise<LegacyRunning>;
  client: LegacyMcpClient;
  stop: () => Promise<void>;
  running: () => boolean;
  lastError: () => string | undefined;
  dataDirectory: string;
  home: string;
  config: Config;
  launch: () => { command: string[]; cwd: string } | undefined;
}

/** Entries the bridge adds besides the old tools. */
function coreEntries(options: CoreOptions): Entry[] {
  return [
    defineEntry({
      name: "project_init",
      command: ["init"],
      summary: "Make this folder an OhMyGame project",
      description: "Registers the working folder as a project, so project commands such as `omg gen image` work in it. A folder that is already a project stays as it is.",
      risk: "write",
      scope: "global",
      input: Type.Object({
        name: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "Project name; the folder's name if left out" })),
        type: Type.Union([Type.Literal("web-game"), Type.Literal("general"), Type.Literal("asset-canvas")], { default: "web-game", description: "What kind of project" }),
      }),
      async run(input, context) {
        if (!context.cwd) throw new EngineError("invalid_input", "No working folder was sent with the call.");
        const legacy = await options.start();
        const response = await fetch(`${legacy.url}/projects`, {
          method: "POST",
          headers: { authorization: `Bearer ${legacy.appToken}`, "content-type": "application/json" },
          body: JSON.stringify({ name: input.name ?? path.basename(context.cwd), type: input.type, workspacePath: context.cwd }),
        });
        const body = (await response.json()) as { id?: string; name?: string; type?: string; workspacePath?: string; error?: string };
        if (!response.ok || !body.id) throw new EngineError(response.status === 400 ? "invalid_input" : "failed", body.error ?? `Could not create the project (HTTP ${response.status})`);
        const existed = response.status === 200;
        options.client.reset();
        return {
          text: existed ? `${body.name} is already a project.` : `Made ${body.name} a ${body.type} project.`,
          data: { project: { id: body.id, name: body.name, type: body.type, workspacePath: body.workspacePath }, created: !existed },
        };
      },
    }),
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
