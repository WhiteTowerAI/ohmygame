// Previews: the engine serves a project's folder on 127.0.0.1 so a browser,
// `omg play` or a phone (later) can open the game. One server per project.
import { createReadStream, existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Type } from "typebox";
import { defineEntry } from "../entry.ts";
import { EngineError } from "../errors.ts";
import type { EngineModule } from "../module.ts";
import { parseSteps, play, STEP_HELP } from "./play.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

export interface Preview {
  url: string;
  root: string;
}

/** The project folder for `cwd`: the nearest folder with ohmygame.json, else `cwd` itself. */
export async function projectRoot(cwd: string): Promise<string> {
  const start = await realpath(cwd).catch(() => {
    throw new EngineError("invalid_input", `No such folder: ${cwd}`);
  });
  for (let folder = start; ; folder = path.dirname(folder)) {
    if (existsSync(path.join(folder, "ohmygame.json"))) return folder;
    if (path.dirname(folder) === folder) return start;
  }
}

export class Previews {
  readonly #servers = new Map<string, { server: Server; url: string }>();
  readonly #onRequest: () => void;

  constructor(onRequest: () => void = () => {}) {
    this.#onRequest = onRequest;
  }

  async open(root: string): Promise<Preview> {
    const known = this.#servers.get(root);
    if (known) return { url: known.url, root };
    const server = createServer((request, response) => {
      this.#onRequest();
      void serve(root, request.url ?? "/", response);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    this.#servers.set(root, { server, url });
    return { url, root };
  }

  get(root: string): Preview | undefined {
    const known = this.#servers.get(root);
    return known && { url: known.url, root };
  }

  list(): Preview[] {
    return [...this.#servers].map(([root, { url }]) => ({ url, root }));
  }

  async close(root: string): Promise<boolean> {
    const known = this.#servers.get(root);
    if (!known) return false;
    this.#servers.delete(root);
    known.server.closeAllConnections();
    await new Promise<void>((resolve) => known.server.close(() => resolve()));
    return true;
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.#servers.keys()].map((root) => this.close(root)));
  }
}

async function serve(root: string, url: string, response: import("node:http").ServerResponse): Promise<void> {
  const fail = (status: number, message: string) => {
    response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    response.end(message);
  };
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(url, "http://preview").pathname);
  } catch {
    return fail(400, "Bad path");
  }
  let file = path.join(root, pathname);
  // Only files inside the project, even through symlinks.
  const inside = (candidate: string) => candidate === root || candidate.startsWith(`${root}${path.sep}`);
  if (!inside(file)) return fail(404, "Not found");
  let info = await stat(file).catch(() => undefined);
  if (info?.isDirectory()) {
    file = path.join(file, "index.html");
    info = await stat(file).catch(() => undefined);
  }
  if (!info?.isFile()) return fail(404, "Not found");
  const real = await realpath(file).catch(() => "");
  if (!inside(real)) return fail(404, "Not found");
  response.writeHead(200, {
    "content-type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
    "content-length": info.size,
    "cache-control": "no-store",
  });
  createReadStream(file).pipe(response);
}

export function previewModule(): EngineModule {
  return ({ catalog, activity }) => {
    const previews = new Previews(activity);
    catalog.register(
      defineEntry({
        name: "preview",
        command: ["preview"],
        summary: "Serve this project's folder and print its address",
        description:
          "Serves the project (the nearest folder with ohmygame.json, or this folder) on this computer, so a browser or `omg play` can open the game. Running it again gives the same address; files are read fresh on every request. Previews stop with the engine.",
        risk: "write",
        scope: "project",
        input: Type.Object({
          stop: Type.Optional(Type.Boolean({ description: "Stop this project's preview instead" })),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          if (input.stop) {
            const stopped = await previews.close(root);
            return { text: stopped ? `Stopped the preview of ${root}.` : "No preview was running for this project.", data: { stopped, root } };
          }
          const preview = await previews.open(root);
          return { text: preview.url, data: preview };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "play",
        command: ["play"],
        summary: "Playtest the game in a headless browser: act like a player, get screenshots and errors",
        description: `Opens the project's preview in headless Chromium, runs the steps in order, and reports screenshots (the last one is taken at the end), page errors, console errors and warnings, failed loads, and what the game exposes as window.__OHMYGAME_PLAYTEST__. Look at the screenshots. ${STEP_HELP}`,
        risk: "write",
        scope: "project",
        input: Type.Object({
          step: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 100, description: 'One step, e.g. "press Enter" or "hold Space+ArrowLeft 1500"; repeat in order' })),
          path: Type.String({ default: "/", description: "The page to open, relative to the project" }),
          width: Type.Integer({ minimum: 200, maximum: 3840, default: 960, description: "Viewport width in pixels" }),
          height: Type.Integer({ minimum: 200, maximum: 2160, default: 640, description: "Viewport height in pixels" }),
          settle: Type.Integer({ minimum: 0, maximum: 30_000, default: 1000, description: "Milliseconds to let the game start before the first step" }),
        }),
        async run(input, context) {
          const steps = parseSteps(input.step ?? []);
          const root = await projectRoot(context.cwd ?? process.cwd());
          const preview = await previews.open(root);
          const report = await play({
            url: new URL(input.path.replace(/^\/*/, ""), preview.url).href,
            root,
            steps,
            width: input.width,
            height: input.height,
            settleMs: input.settle,
            signal: context.signal,
            progress: (message) => context.progress(message),
          });
          const section = (title: string, lines: string[]) => (lines.length ? [`${title} (${lines.length}):`, ...lines.map((line) => `  ${line}`)] : []);
          const clean = !report.errors.length && !report.failedRequests.length && !report.console.some((line) => line.startsWith("error"));
          const text = [
            `Played ${report.title ? `"${report.title}"` : preview.url} with ${steps.length} step${steps.length === 1 ? "" : "s"}; ${report.screenshots.length} screenshot${report.screenshots.length === 1 ? "" : "s"}.`,
            ...(clean ? ["No errors."] : []),
            ...section("Page errors", report.errors),
            ...section("Failed loads", report.failedRequests),
            ...section("Console", report.console),
            ...(report.state === undefined ? [] : [`Game state: ${JSON.stringify(report.state)}`]),
          ].join("\n");
          return { text, data: { url: preview.url, ...report }, files: report.screenshots };
        },
      }),
    );
    return { stop: () => previews.closeAll() };
  };
}
