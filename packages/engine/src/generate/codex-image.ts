// Codex Image: pictures from the person's own Codex CLI, on the plan they already pay for. One short-lived
// `codex app-server` per picture, in an empty folder, with a thread that can use nothing but Codex's built-in
// image generation: no shell, no MCP servers, no project instructions, no approvals. As the old app does it
// (src/daemon/agent-runtimes/codex-image-provider.ts), so the same Codex versions work.
import { killProgram, spawnProgram } from "../core/process.ts";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { Type } from "typebox";
import { CODEX_INSTALL, codexPath } from "../chat/codex.ts";
import { couldNotRun } from "../chat/driver.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { cropMiddle, decodePicture, encodePng } from "../image/cutout.ts";
import { projectRoot } from "../project/module.ts";

type Message = Record<string, any>;

const TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_BYTES = 32 * 1024 * 1024;
const PROFILE = "ohmygame-image";
const INSTRUCTIONS =
  "Generate exactly one image using your built-in image generation tool. Use the supplied reference images in their given order if present. Do not ask questions, run commands, edit files, use external tools or delegate. Do not substitute SVG, code, text or an API script for a generated image. If image generation is unavailable, report that failure.";
/** Codex features that give a thread tools or run the person's own code; Codex ignores names it doesn't know. */
const TOOL_FEATURES = [
  "shell_tool", "unified_exec", "shell_snapshot", "multi_agent", "code_mode", "code_mode_host", "plugins", "apps", "remote_plugin", "browser_use",
  "browser_use_external", "browser_use_full_cdp_access", "in_app_browser", "computer_use", "in_app_local_automation", "view_image", "worktrees",
  "goals", "hooks", "sleep_tool", "tool_suggest", "skill_search", "skill_mcp_dependency_install", "workspace_dependencies",
];
const PICTURE = /^data:image\/(?:png|jpeg|webp);base64,/;

/** The type of a picture's bytes, or undefined when they aren't one. */
export function pictureType(bytes: Buffer): "png" | "jpg" | "webp" | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  return undefined;
}

/** A thread's settings that leave it Codex's image generation and nothing else. */
function sealed(configured: Message | undefined): Message {
  const servers = configured?.mcp_servers && typeof configured.mcp_servers === "object" ? Object.keys(configured.mcp_servers) : [];
  return {
    default_permissions: PROFILE,
    permissions: { [PROFILE]: { filesystem: { ":minimal": "read", ":workspace_roots": { ".": "read" } }, network: { enabled: true } } },
    ...Object.fromEntries(TOOL_FEATURES.map((name) => [`features.${name}`, false])),
    "features.image_generation": true,
    "features.multi_agent_v2.enabled": false,
    "agents_md.max_total": 0,
    "skills.include_instructions": false,
    developer_instructions: "",
    web_search: "disabled",
    notify: [],
    project_root_markers: [],
    ...Object.fromEntries(servers.map((name) => [`mcp_servers.${name}.enabled`, false])),
  };
}

/** One app-server, spoken to a JSON line at a time. */
class AppServer {
  readonly #child: ChildProcess;
  readonly #pending = new Map<number, { resolve(value: Message): void; reject(error: Error): void }>();
  #next = 0;
  #stderr = "";
  readonly exited: Promise<string>;
  onNotification: (method: string, params: Message) => void = () => {};

  constructor(command: string[], cwd: string) {
    const [program, ...first] = command;
    this.#child = spawnProgram(program!, [...first, "app-server"], { cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    this.#child.stdin!.on("error", () => {});
    this.#child.stderr!.on("data", (chunk: Buffer) => (this.#stderr = (this.#stderr + chunk.toString()).slice(-2_000)));
    createInterface({ input: this.#child.stdout! }).on("line", (line) => {
      let message: Message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.id !== undefined && message.method === undefined) {
        const waiting = this.#pending.get(message.id);
        this.#pending.delete(message.id);
        if (message.error) waiting?.reject(new Error(String(message.error.message ?? "Codex refused the request")));
        else waiting?.resolve(message.result ?? {});
      } else if (message.id !== undefined) {
        // A question for the person: this thread may do nothing that needs one.
        this.#write({ id: message.id, result: { decision: "decline" } });
      } else if (typeof message.method === "string") this.onNotification(message.method, message.params ?? {});
    });
    this.exited = new Promise((resolve) => {
      this.#child.once("error", (cause) => resolve(couldNotRun("Codex", program ?? "codex", cause, CODEX_INSTALL, "OMG_CODEX")));
      this.#child.once("exit", (code, signal) => {
        const said = this.#stderr.trim().split("\n").slice(-3).join(" ");
        resolve(`Codex quit (${code ?? signal})${said ? `: ${said}` : "."}`);
      });
    });
    void this.exited.then((why) => {
      for (const waiting of this.#pending.values()) waiting.reject(new Error(why));
      this.#pending.clear();
    });
  }

  #write(message: Message): void {
    this.#child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  notify(method: string, params: Message = {}): void {
    this.#write({ method, params });
  }

  request(method: string, params: Message): Promise<Message> {
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Codex didn't answer ${method}`));
      }, REQUEST_TIMEOUT_MS);
      this.#pending.set(id, {
        resolve: (value) => (clearTimeout(timer), resolve(value)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
      this.#write({ id, method, params });
    });
  }

  async stop(): Promise<void> {
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) return;
    await killProgram(this.#child);
    const killed = setTimeout(() => void killProgram(this.#child, "SIGKILL"), 3_000);
    await this.exited;
    clearTimeout(killed);
  }
}

/** The picture an imageGeneration item carries, as bytes, or the file Codex kept for this thread. */
async function readPicture(item: Message, threadId: string): Promise<Buffer> {
  if (typeof item.result === "string" && item.result) {
    const encoded = item.result.replace(PICTURE, "");
    if (encoded.length > Math.ceil(MAX_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error("Codex returned an unreadable picture");
    return Buffer.from(encoded, "base64");
  }
  // Only this thread's folder of generated pictures, never a path the model could choose.
  if (typeof item.savedPath !== "string" || !/^[A-Za-z0-9_-]+$/.test(threadId)) throw new Error("Codex returned no picture");
  const folder = path.join(await realpath(process.env.CODEX_HOME || path.join(os.homedir(), ".codex")), "generated_images", threadId);
  const file = await realpath(item.savedPath);
  if (!file.startsWith(`${folder}${path.sep}`)) throw new Error("Codex's picture is outside this thread's folder");
  const bytes = await readFile(file);
  if (bytes.length > MAX_BYTES) throw new Error("Codex's picture is too large");
  return bytes;
}

/** Asks Codex for one picture; `images` are files it is shown first. */
async function generate(command: string[], prompt: string, images: string[], signal: AbortSignal): Promise<{ bytes: Buffer; revisedPrompt?: string }> {
  const folder = await mkdtemp(path.join(os.tmpdir(), "omg-codex-image-"));
  // macOS's sandbox won't start Codex's helper through a link (~/.local/bin/codex), so the real file.
  const [program, ...first] = command;
  const real = path.isAbsolute(program!) ? await realpath(program!).catch(() => program!) : program!;
  const server = new AppServer([real, ...first], folder);
  const abort = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  let threadId: string | undefined;
  const done = new Promise<{ bytes: Buffer; revisedPrompt?: string }>((resolve, reject) => {
    let picture: Promise<{ bytes: Buffer; revisedPrompt?: string }> | undefined;
    abort.addEventListener("abort", () => reject(signal.aborted ? new EngineError("cancelled", "Cancelled") : new EngineError("failed", "Codex took more than 5 minutes")), { once: true });
    void server.exited.then((why) => reject(new EngineError("failed", why)));
    server.onNotification = (method, params) => {
      if (!threadId || params.threadId !== threadId) return;
      const item = params.item as Message | undefined;
      if (method === "item/completed" && item?.type === "imageGeneration" && !picture) {
        if (item.status !== "completed" || item.failure) return reject(new EngineError("failed", "Codex couldn't make the picture. Check your Codex plan's usage limits."));
        picture = readPicture(item, threadId).then((bytes) => ({ bytes, ...(typeof item.revisedPrompt === "string" ? { revisedPrompt: item.revisedPrompt } : {}) }));
        // The picture is the whole answer: what the model says after it adds nothing and may take minutes.
        picture.then(resolve, reject);
      }
      if (method === "turn/completed" && !picture) {
        const turn = params.turn as Message | undefined;
        const why = turn?.status === "completed" ? "Codex made no picture. Image generation may not be on for your Codex account or model." : String(turn?.error?.message ?? "Codex couldn't finish");
        reject(new EngineError("failed", why));
      }
    };
  });
  done.catch(() => {});
  try {
    await Promise.race([server.request("initialize", { clientInfo: { name: "ohmygame", title: "OhMyGame", version: "0.1.0" }, capabilities: { experimentalApi: true } }), done]);
    server.notify("initialized");
    const read = (await Promise.race([server.request("config/read", { cwd: folder }), done])) as Message;
    const started = await Promise.race([
      server.request("thread/start", { cwd: folder, ephemeral: true, approvalPolicy: "never", permissions: PROFILE, config: sealed(read.config), developerInstructions: INSTRUCTIONS, dynamicTools: [] }),
      done,
    ]);
    // Older Codex ignores named profiles, and its thread would have the person's own permissions.
    if ((started as Message).activePermissionProfile?.id !== PROFILE) throw new EngineError("unavailable", "This Codex is too old for Codex Image. Update it (npm i -g @openai/codex) and try again.");
    threadId = String((started as Message).thread?.id ?? "");
    if (!threadId) throw new EngineError("failed", "Codex started no thread");
    await Promise.race([server.request("turn/start", { threadId, input: [{ type: "text", text: prompt, text_elements: [] }, ...images.map((file) => ({ type: "localImage", path: file }))] }), done]);
    return await done;
  } catch (cause) {
    if (cause instanceof EngineError) throw cause;
    throw new EngineError("failed", cause instanceof Error ? cause.message : String(cause));
  } finally {
    await server.stop();
    await rm(folder, { recursive: true, force: true, maxRetries: 10 });
  }
}

export interface CodexImageOptions {
  /** The program and its first arguments; `codex` found as the chat finds it by default. */
  command?: string[];
}

/** True when there is a Codex to run. */
export const codexFound = (options: CodexImageOptions) => !!options.command || path.isAbsolute(codexPath());

/** The sizes Codex's image generation makes, by the ratio people name them with. */
const SHAPES: Record<string, { width: number; height: number; words: string }> = {
  "1:1": { width: 1024, height: 1024, words: "a square picture" },
  "3:2": { width: 1536, height: 1024, words: "a landscape picture" },
  "2:3": { width: 1024, height: 1536, words: "a portrait picture" },
};
/** Shapes Codex doesn't draw: drawn at the nearest one and cropped around the middle (M10's dogfood: an agent asked for 16:9). */
const CROPPED = ["16:9", "9:16", "4:3", "3:4", "21:9"];

/** What to draw for a ratio, and the middle of it to keep. */
function shapeFor(ratio: string) {
  const [across, down] = ratio.split(":").map(Number) as [number, number];
  const wanted = across / down;
  const drawn = SHAPES[ratio] ? ratio : wanted >= 1.2 ? "3:2" : wanted <= 1 / 1.2 ? "2:3" : "1:1";
  const { width, height, words } = SHAPES[drawn]!;
  const keep = wanted > width / height ? { width, height: Math.round(width / wanted) } : { width: Math.round(height * wanted), height };
  const cropped = drawn !== ratio;
  const ask = `Make it ${words}, ${width}×${height}.${cropped ? ` It will be cropped to ${ratio} (${keep.width}×${keep.height}) around the middle, so keep everything that matters inside that.` : ""}`;
  return { drawn, wanted, cropped, ask };
}

export function codexImageEntry(options: CodexImageOptions = {}): Entry {
  return defineEntry({
    name: "codex_image",
    command: ["codex", "image"],
    summary: "Make a picture with your Codex CLI, on the Codex plan you already have",
    description: "Runs Codex's built-in image generation in a sealed thread: it can't run commands or read the project, only see the pictures given as --images. No cost beyond your Codex plan's usage. Saves a PNG in the project's .ohmygame/media/codex/.",
    risk: "paid",
    scope: "project",
    provides: "image",
    positional: ["prompt"],
    input: Type.Object({
      prompt: Type.String({ minLength: 1, description: "What to draw" }),
      model: Type.Union([Type.Literal("codex-image", { title: "Codex Image" })], { default: "codex-image", description: "Codex's image model" }),
      aspectRatio: Type.Optional(Type.Union([...Object.keys(SHAPES), ...CROPPED].map((ratio) => Type.Literal(ratio)), { description: "1:1, 3:2 and 2:3 are the sizes Codex draws; others are drawn at the nearest of those and cropped around the middle" })),
      images: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 8, description: "Reference pictures in the project" })),
    }),
    async cost() {
      return { model: "Codex Image", free: true, note: "No extra cost: it runs on your own Codex sign-in." };
    },
    async run(input, context) {
      const cwd = context.cwd ?? process.cwd();
      const root = await projectRoot(cwd);
      const images = (input.images ?? []).map((file) => {
        const full = path.resolve(cwd, file);
        if (!full.startsWith(`${root}${path.sep}`)) throw new EngineError("invalid_input", `${file} is outside the project`);
        return full;
      });
      context.progress("Codex is drawing");
      // Codex picks the size from what it's asked; the shape goes in the request, as its own sizes.
      const shape = input.aspectRatio ? shapeFor(input.aspectRatio) : undefined;
      const prompt = shape ? `${input.prompt.trim()}\n\n${shape.ask}` : input.prompt;
      const drawn = await generate(options.command ?? [codexPath()], prompt, images, context.signal);
      const { revisedPrompt } = drawn;
      let bytes = drawn.bytes;
      let type = pictureType(bytes);
      if (!type) throw new EngineError("failed", "Codex returned something that isn't a PNG, JPEG or WebP picture");
      let said = "Drew it with Codex Image:";
      if (shape?.cropped) {
        // WebP can't be read here; Codex sends PNG.
        if (type === "webp") said = `Drew it with Codex Image at ${shape.drawn}; it came as WebP, which can't be cropped here, so it isn't ${input.aspectRatio}:`;
        else {
          const picture = decodePicture(bytes, "Codex's picture");
          const keep = shape.wanted > picture.width / picture.height ? { width: picture.width, height: Math.round(picture.width / shape.wanted) } : { width: Math.round(picture.height * shape.wanted), height: picture.height };
          bytes = encodePng(cropMiddle(picture, keep.width, keep.height));
          type = "png";
          said = `Drew it with Codex Image at ${shape.drawn} (${picture.width}×${picture.height}) and cropped the middle to ${input.aspectRatio} (${keep.width}×${keep.height}):`;
        }
      }
      const name = `codex-${new Date().toLocaleDateString("sv-SE")}-${createHash("sha256").update(bytes).digest("hex").slice(0, 10)}.${type}`;
      const file = path.join(root, ".ohmygame", "media", "codex", name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
      // The file follows the text in every frontend.
      return { text: said, data: revisedPrompt ? { revisedPrompt } : {}, files: [file] };
    },
  });
}
