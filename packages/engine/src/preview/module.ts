// Previews: the engine serves a project's folder on 127.0.0.1 so a browser,
// `omg play` or a phone (later) can open the game. One server per project.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Type } from "typebox";
import { defineEntry } from "../entry.ts";
import { serveFile } from "../files.ts";
import type { EngineModule } from "../module.ts";
import { projectRoot } from "../project/module.ts";
import { listPlaytests, parseSteps, play, type PlayReport, STEP_HELP } from "./play.ts";

export interface Preview {
  url: string;
  root: string;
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
      void serveFile(root, request.url ?? "/", response);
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
          const text = [
            `Played ${report.title ? `"${report.title}"` : preview.url} with ${steps.length} step${steps.length === 1 ? "" : "s"}; ${report.screenshots.length} screenshot${report.screenshots.length === 1 ? "" : "s"}.`,
            ...describeReport(report),
          ].join("\n");
          return { text, data: { url: preview.url, ...report }, files: report.screenshots };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "playtest_list",
        command: ["playtests"],
        summary: "Show this project's recent playtests, newest first",
        description: "The playtests `omg play` kept (the last ten), newest first, each with its screenshots, errors and game state as `omg play` reported them. --limit 1 gives only the latest.",
        risk: "read",
        scope: "project",
        input: Type.Object({
          limit: Type.Integer({ minimum: 1, maximum: 10, default: 10, description: "How many to show" }),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const playtests = await listPlaytests(root, input.limit);
          const text = playtests.length
            ? playtests
                .map((playtest) =>
                  [
                    `${playtest.at}${playtest.title ? `  "${playtest.title}"` : ""}  ${playtest.screenshots.length} screenshot${playtest.screenshots.length === 1 ? "" : "s"}`,
                    ...(playtest.incomplete ? ["Did not finish."] : describeReport(playtest as PlayReport)),
                    ...(playtest.screenshots.length ? [`Last screenshot: ${playtest.screenshots.at(-1)}`] : []),
                  ].join("\n"),
                )
                .join("\n\n")
            : "No playtests yet. `omg play` runs one.";
          return { text, data: { root, playtests } };
        },
      }),
    );
    return { stop: () => previews.closeAll() };
  };
}

/** Errors, where it stopped and the game's state, as lines. */
function describeReport(report: PlayReport): string[] {
  const section = (title: string, lines: string[]) => (lines.length ? [`${title} (${lines.length}):`, ...lines.map((line) => `  ${line}`)] : []);
  const clean = !report.stoppedAt && !report.errors.length && !report.failedRequests.length && !report.console.some((line) => line.startsWith("error"));
  return [
    ...(clean ? ["No errors."] : []),
    ...(report.stoppedAt ? [`Stopped at ${report.stoppedAt}. The last screenshot shows where.`] : []),
    ...section("Page errors", report.errors),
    ...section("Failed loads", report.failedRequests),
    ...section("Console", report.console),
    ...(report.state === undefined ? [] : [`Game state: ${JSON.stringify(report.state)}`]),
  ];
}
