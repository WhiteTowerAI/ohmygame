// Codex Image: pictures from the person's own Codex CLI, on the plan they already pay for. One short-lived
// `codex app-server` per picture, in an empty folder, with a thread that can use nothing but Codex's built-in
// image generation: no shell, no MCP servers, no project instructions, no approvals. As the old app does it
// (src/daemon/agent-runtimes/codex-image-provider.ts), so the same Codex versions work.
import { isInsidePath } from "../core/relative.ts";
import { type Message, spawnProgram } from "../core/process.ts";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Type } from "typebox";
import { CODEX_ENV, CODEX_INSTALL, codexPath } from "../chat/codex.ts";
import { AgentProcess, couldNotRun, isFound } from "../chat/driver.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { redactSecrets } from "../core/redact.ts";
import { cropMiddle, decodePicture, encodePng, pictureType, type PictureType } from "../image/picture.ts";
import { projectRoot } from "../project/module.ts";
import { resolveProjectInput } from "../project/paths.ts";

const TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
export const MAX_PICTURE_BYTES = 32 * 1024 * 1024;
const PROFILE = "ohmygame-image";
const INSTRUCTIONS =
  "Generate exactly one image with your built-in image generation tool, using supplied reference images in order if present. Do not ask questions, run commands, edit files, use external tools, or delegate. Return a generated image or report failure; never substitute SVG, code, text, or a script.";
/** Codex features that give a thread tools or run the person's own code; Codex ignores names it doesn't know. */
const TOOL_FEATURES = [
  "shell_tool", "unified_exec", "shell_snapshot", "multi_agent", "code_mode", "code_mode_host", "plugins", "apps", "remote_plugin", "browser_use",
  "browser_use_external", "browser_use_full_cdp_access", "in_app_browser", "computer_use", "in_app_local_automation", "view_image", "worktrees",
  "goals", "hooks", "sleep_tool", "tool_suggest", "skill_search", "skill_mcp_dependency_install", "workspace_dependencies",
];
const PICTURE = /^data:image\/(?:png|jpeg|webp);base64,/;

/** A thread's settings that leave it Codex's image generation and nothing else. */
export function sealedCodexImageConfig(configured: Message | undefined, platform: NodeJS.Platform = process.platform): Message {
  const servers = configured?.mcp_servers && typeof configured.mcp_servers === "object" ? Object.keys(configured.mcp_servers) : [];
  // Windows' sandbox requires `:root` read access; `:minimal` is rejected (#409).
  const filesystem =
    platform === "win32"
      ? { ":root": "read", ":workspace_roots": { ".": "read" } }
      : { ":minimal": "read", ":workspace_roots": { ".": "read" } };
  return {
    default_permissions: PROFILE,
    permissions: { [PROFILE]: { filesystem, network: { enabled: true } } },
    ...Object.fromEntries(TOOL_FEATURES.map((name) => [`features.${name}`, false])),
    "features.image_generation": true,
    "features.multi_agent_v2.enabled": false,
    // Low reasoning keeps one-shot image threads from inheriting a global high/xhigh coding effort.
    model_reasoning_effort: "low",
    "agents_md.max_total": 0,
    // Without it Codex still reads project instructions, which the Windows sandbox refuses for this profile (#1806).
    project_doc_max_bytes: 0,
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
  readonly #process: AgentProcess;
  #next = 0;
  /** Why the process ended, when it did. */
  readonly exited: Promise<string>;
  onNotification: (method: string, params: Message) => void = () => {};

  constructor(command: string[], cwd: string) {
    const [program, ...first] = command;
    let ended!: (why: string) => void;
    this.exited = new Promise((resolve) => (ended = resolve));
    this.#process = new AgentProcess(spawnProgram(program!, [...first, "app-server"], { cwd, env: { ...process.env, ...CODEX_ENV }, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" }), {
      title: "Codex",
      notRun: (cause) => couldNotRun("Codex", program ?? "codex", cause, CODEX_INSTALL, "OMG_CODEX"),
      record: (message) => this.#handle(message),
      exited: (why) => ended(why ?? "Codex stopped."),
    });
  }

  #handle(message: Message): void {
    if (message.id !== undefined && message.method === undefined) this.#process.settle(message.id, message.error ? new Error(String(message.error.message ?? "Codex refused the request")) : undefined, message.result);
    // A question for the person: this thread may do nothing that needs one.
    else if (message.id !== undefined) this.#process.write({ id: message.id, result: { decision: "decline" } });
    else if (typeof message.method === "string") this.onNotification(message.method, message.params ?? {});
  }

  notify(method: string, params: Message = {}): void {
    this.#process.write({ method, params });
  }

  request(method: string, params: Message): Promise<Message> {
    const id = ++this.#next;
    return this.#process.request(id, { id, method, params }, method, REQUEST_TIMEOUT_MS);
  }

  stop(): Promise<void> {
    return this.#process.close();
  }
}

/** The picture an imageGeneration item carries, as bytes, or the file Codex kept for this thread. */
export async function readCodexPicture(item: Message, threadId: string): Promise<Buffer> {
  if (typeof item.result === "string" && item.result) {
    const encoded = item.result.replace(PICTURE, "");
    if (encoded.length > Math.ceil(MAX_PICTURE_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error("Codex returned an unreadable picture");
    return Buffer.from(encoded, "base64");
  }
  // Only this thread's folder of generated pictures, never a path the model could choose.
  if (typeof item.savedPath !== "string" || !/^[A-Za-z0-9_-]+$/.test(threadId)) throw new Error("Codex returned no picture");
  const folder = path.join(await realpath(process.env.CODEX_HOME || path.join(os.homedir(), ".codex")), "generated_images", threadId);
  const file = await realpath(item.savedPath);
  if (!isInsidePath(folder, file)) throw new Error("Codex's picture is outside this thread's folder");
  const bytes = await readFile(file);
  if (bytes.length > MAX_PICTURE_BYTES) throw new Error("Codex's picture is too large");
  return bytes;
}

/** Saves generated picture bytes under `.ohmygame/media/<folder>/<prefix>-YYYY-MM-DD-<hash>.<extension>`. */
export async function saveGeneratedPicture(root: string, folder: string, prefix: string, bytes: Buffer, extension: string): Promise<string> {
  const name = `${prefix}-${new Date().toLocaleDateString("sv-SE")}-${createHash("sha256").update(bytes).digest("hex").slice(0, 10)}.${extension}`;
  const file = path.join(root, ".ohmygame", "media", folder, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bytes);
  return file;
}

async function resolvePictureFile(file: string, cwd: string, root: string): Promise<string> {
  const { real } = await resolveProjectInput(root, cwd, file);
  const info = await stat(real).catch(() => {
    throw new EngineError("not_found", `No picture ${file}`);
  });
  if (!info.isFile()) throw new EngineError("invalid_input", `${file} isn't a PNG, JPEG or WebP picture`);
  if (info.size > MAX_PICTURE_BYTES) throw new EngineError("invalid_input", `${file} is too large for a reference picture (max 32 MB)`);
  return real;
}

/** Verifies PNG/JPEG/WebP reference pictures from inside the project by reading only their 12-byte magic header. */
async function validateReferencePictures(files: string[] | undefined, cwd: string, root: string): Promise<string[]> {
  return Promise.all(
    (files ?? []).map(async (file) => {
      const real = await resolvePictureFile(file, cwd, root);
      const handle = await open(real, "r").catch(() => {
        throw new EngineError("not_found", `No picture ${file}`);
      });
      let type: PictureType | undefined;
      try {
        const header = Buffer.alloc(12);
        const { bytesRead } = await handle.read(header, 0, 12, 0);
        type = pictureType(header.subarray(0, bytesRead));
      } finally {
        await handle.close();
      }
      if (!type) throw new EngineError("invalid_input", `${file} isn't a PNG, JPEG or WebP picture`);
      return real;
    }),
  );
}

/** Reads verified PNG/JPEG/WebP reference pictures from inside the project (including through symlinks). */
export async function readReferencePictures(files: string[] | undefined, cwd: string, root: string): Promise<{ file: string; real: string; bytes: Buffer; type: PictureType }[]> {
  return Promise.all(
    (files ?? []).map(async (file) => {
      const real = await resolvePictureFile(file, cwd, root);
      const bytes = await readFile(real).catch(() => {
        throw new EngineError("not_found", `No picture ${file}`);
      });
      if (bytes.length > MAX_PICTURE_BYTES) throw new EngineError("invalid_input", `${file} is too large for a reference picture (max 32 MB)`);
      const type = pictureType(bytes);
      if (!type) throw new EngineError("invalid_input", `${file} isn't a PNG, JPEG or WebP picture`);
      return { file, real, bytes, type };
    }),
  );
}

/** Validates image bytes and saves a Codex-generated image into `<root>/.ohmygame/media/codex/`. */
export async function saveCodexPicture(root: string, bytes: Buffer): Promise<{ file: string; type: PictureType }> {
  const type = pictureType(bytes);
  if (!type) throw new EngineError("failed", "Codex returned something that isn't a PNG, JPEG or WebP picture");
  return { file: await saveGeneratedPicture(root, "codex", "codex", bytes, type), type };
}

/** Asks Codex for one picture; `images` are files it is shown first. */
async function generate(command: string[], prompt: string, images: string[], signal: AbortSignal, progress?: (message: string) => void): Promise<{ bytes: Buffer; revisedPrompt?: string }> {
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
      if (method === "item/started" && item?.type === "imageGeneration") progress?.("Codex is drawing");
      if (method === "item/completed" && item?.type === "imageGeneration" && !picture) {
        if (item.status !== "completed" || item.failure) return reject(new EngineError("failed", "Codex couldn't make the picture. Check your Codex plan's usage limits."));
        picture = readCodexPicture(item, threadId).then((bytes) => ({ bytes, ...(typeof item.revisedPrompt === "string" ? { revisedPrompt: item.revisedPrompt } : {}) }));
        // The picture is the whole answer: what the model says after it adds nothing and may take minutes.
        picture.then(resolve, reject);
      }
      if (method === "turn/completed" && !picture) {
        const turn = params.turn as Message | undefined;
        const why =
          turn?.status === "completed"
            ? "Codex made no picture. Image generation may not be on for your Codex account or model."
            : redactSecrets(stripVTControlCharacters(String(turn?.error?.message ?? "Codex couldn't finish")));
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
      server.request("thread/start", { cwd: folder, ephemeral: true, approvalPolicy: "never", permissions: PROFILE, config: sealedCodexImageConfig(read.config), developerInstructions: INSTRUCTIONS, dynamicTools: [] }),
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
    throw new EngineError("failed", redactSecrets(stripVTControlCharacters(cause instanceof Error ? cause.message : String(cause))));
  } finally {
    await server.stop().catch(() => {});
    await rm(folder, { recursive: true, force: true, maxRetries: 10 }).catch(() => {});
  }
}

export interface CodexImageOptions {
  /** The program and its first arguments; `codex` found as the chat finds it by default. */
  command?: string[];
  /** Optional switch guard (`gen.codex-image !== "off"`), checked even on direct `omg call codex_image`. */
  enabled?: () => boolean;
}

/** True when there is a Codex to run. */
export const codexFound = (options: CodexImageOptions) => !!options.command || isFound(codexPath());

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
    description: "Runs Codex's built-in image generation in a sealed thread: it can't run commands or read the project, only see the pictures given as --images. No cost beyond your Codex plan's usage. Saves the generated image in the project's .ohmygame/media/codex/.",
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
      return { model: "Codex Image", free: true };
    },
    async run(input, context) {
      if (options.enabled && !options.enabled()) {
        throw new EngineError("unavailable", "Codex Image is turned off (`gen.codex-image` is off). Enable it in Settings → Providers or run `omg config unset gen.codex-image`.", {
          next: "omg config unset gen.codex-image",
          retryable: false,
        });
      }
      if (!input.prompt.trim()) throw new EngineError("invalid_input", "Prompt can't be empty.");
      const cwd = context.cwd ?? process.cwd();
      const root = await projectRoot(cwd);
      const images = await validateReferencePictures(input.images, cwd, root);
      context.progress("Codex is preparing");
      // Codex picks the size from what it's asked; the shape goes in the request, as its own sizes.
      const shape = input.aspectRatio ? shapeFor(input.aspectRatio) : undefined;
      const prompt = shape ? `${input.prompt.trim()}\n\n${shape.ask}` : input.prompt;
      const drawn = await generate(options.command ?? [codexPath()], prompt, images, context.signal, context.progress);
      const { revisedPrompt } = drawn;
      let bytes = drawn.bytes;
      const type = pictureType(bytes);
      if (!type) throw new EngineError("failed", "Codex returned something that isn't a PNG, JPEG or WebP picture");
      let said = "Drew it with Codex Image:";
      if (shape?.cropped) {
        // WebP can't be read here; Codex sends PNG.
        if (type === "webp") said = `Drew it with Codex Image at ${shape.drawn}; it came as WebP, which can't be cropped here, so it isn't ${input.aspectRatio}:`;
        else {
          const picture = decodePicture(bytes, "Codex's picture");
          const keep = shape.wanted > picture.width / picture.height ? { width: picture.width, height: Math.round(picture.width / shape.wanted) } : { width: Math.round(picture.height * shape.wanted), height: picture.height };
          bytes = encodePng(cropMiddle(picture, keep.width, keep.height));
          said = `Drew it with Codex Image at ${shape.drawn} (${picture.width}×${picture.height}) and cropped the middle to ${input.aspectRatio} (${keep.width}×${keep.height}):`;
        }
      }
      const { file } = await saveCodexPicture(root, bytes);
      // The file follows the text in every frontend.
      return { text: said, data: revisedPrompt ? { revisedPrompt } : {}, files: [file] };
    },
  });
}
