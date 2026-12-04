// The canvas (M6, docs/canvas.zh-CN.md): OhMyGame's canvas files, unchanged. While generation comes through the
// legacy bridge its daemon is their only writer, so agents and the web change boards with the bridged
// `canvas edit` and run nodes with `canvas gen`. This module only reads: `canvas_board` gives a frontend one board
// whole, and `canvas.changed` says when the files changed, whoever changed them.
import { watch, type FSWatcher } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import type { CanvasBoardData, CanvasChangedEvent, CanvasEdge, CanvasNode } from "@omg/protocol";
import { defineEntry } from "../entry.ts";
import { EngineError } from "../errors.ts";
import type { EngineModule } from "../module.ts";
import { projectRoot } from "../project/module.ts";

const SETTLE_MS = 100;
const MAX_WATCHED = 20;
/**
 * The canvas's files, relative to the project. Folders alone don't count: macOS reports a folder's creation as
 * its own change, and the files in it come as theirs.
 */
const CANVAS_FILES = /^(?:canvas[\\/](?:.*[\\/])?[^\\/]+\.\w+|\.ohmygame[\\/](?:jobs[\\/][^\\/]+\.json|assets\.json))$/;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** A file's JSON; undefined when it isn't there, an Error when it can't be read. */
async function readJson(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return cause instanceof Error ? cause : new Error(String(cause));
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return new Error("not valid JSON");
  }
}

/** Reads a project's canvas as OhMyGame wrote it; what can't be read goes into `issues`. */
export async function readCanvas(root: string, boardId?: string): Promise<CanvasBoardData> {
  const issues: string[] = [];
  const data: CanvasBoardData = { boards: [], assets: {}, runs: {}, versions: {}, issues };
  const index = await readJson(path.join(root, "canvas/index.json"));
  if (index === undefined) {
    if (boardId) throw new EngineError("not_found", "This project has no canvas yet.", { next: "omg canvas edit" });
    return data;
  }
  if (index instanceof Error || !isObject(index) || !Array.isArray(index.boards)) {
    issues.push(`canvas/index.json can't be read (${index instanceof Error ? index.message : "not a canvas index"}).`);
    return data;
  }
  if (typeof index.version === "number" && index.version > 1) issues.push(`canvas/index.json is version ${index.version}, from a newer OhMyGame; some of it may be missing here.`);
  data.boards = index.boards.filter((board): board is Json => isObject(board) && typeof board.id === "string").map((board) => ({ id: board.id as string, name: typeof board.name === "string" ? board.name : "Untitled" }));
  const chosen = boardId ? data.boards.find((board) => board.id === boardId) : data.boards[0];
  if (!chosen) {
    if (boardId) throw new EngineError("not_found", `The canvas has no board ${boardId}; its boards: ${data.boards.map((board) => board.id).join(", ") || "none"}.`);
    return data;
  }

  const file = `canvas/boards/${chosen.id}.json`;
  const board = /^[\w-]+$/.test(chosen.id) ? await readJson(path.join(root, file)) : new Error("its id isn't a file name");
  if (board === undefined) data.board = { ...chosen, nodes: [], edges: [] };
  else if (board instanceof Error || !isObject(board) || !Array.isArray(board.nodes)) issues.push(`${file} can't be read (${board instanceof Error ? board.message : "not a board"}).`);
  else {
    if (board.version !== 2)
      issues.push(
        typeof board.version === "number" && board.version > 2
          ? `${file} is version ${board.version}, from a newer OhMyGame; some of it may be missing here.`
          : `${file} is in an older format; \`omg canvas read\` updates it.`,
      );
    const nodes = board.nodes.filter((node): node is Json => isObject(node) && typeof node.id === "string" && typeof node.type === "string");
    data.board = {
      ...chosen,
      nodes: nodes.map((node) => ({ ...node, position: isObject(node.position) ? node.position : { x: 0, y: 0 }, data: isObject(node.data) ? node.data : {} }) as CanvasNode),
      edges: (Array.isArray(board.edges) ? board.edges : []).filter((edge): edge is CanvasEdge => isObject(edge) && typeof edge.id === "string" && typeof edge.source === "string" && typeof edge.target === "string"),
    };
  }
  if (!data.board) return data;

  // The files the nodes show: their assetId, and the assets they read (references to the asset registry).
  const wanted = new Set<string>();
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(collect);
    else if (isObject(value)) {
      if (typeof value.assetId === "string") wanted.add(value.assetId);
      for (const [key, inner] of Object.entries(value)) if (key !== "assetId") collect(inner);
    }
  };
  data.board.nodes.forEach((node) => collect(node.data));
  if (wanted.size) {
    const registry = await readJson(path.join(root, ".ohmygame/assets.json"));
    if (registry instanceof Error || (registry !== undefined && !(isObject(registry) && isObject(registry.assets))))
      issues.push(`.ohmygame/assets.json can't be read (${registry instanceof Error ? registry.message : "not an asset registry"}).`);
    else if (isObject(registry)) {
      if (registry.version !== 2) issues.push(`.ohmygame/assets.json is version ${String(registry.version)}; \`omg canvas read\` updates an older one.`);
      for (const id of wanted) {
        const asset = (registry.assets as Json)[id];
        if (isObject(asset) && typeof asset.path === "string") data.assets[id] = { path: asset.path, name: typeof asset.name === "string" ? asset.name : path.basename(asset.path) };
      }
    }
  }

  // Each node's latest generation on this board, and its versions: what the successful ones made (the old app's
  // `versions`, from the same records: the first file of a run).
  const folder = path.join(root, ".ohmygame/jobs");
  const names = await readdir(folder).catch(() => [] as string[]);
  const jobs = await Promise.all(names.filter((name) => name.endsWith(".json")).map((name) => readJson(path.join(folder, name))));
  for (const job of jobs) {
    if (!isObject(job) || !isObject(job.context) || job.context.boardId !== chosen.id || typeof job.context.nodeId !== "string") continue;
    const node = job.context.nodeId;
    const at = typeof job.createdAt === "string" ? job.createdAt : "";
    const status = job.status === "running" || job.status === "queued" ? "running" : job.status === "succeeded" || job.status === "failed" || job.status === "cancelled" ? job.status : undefined;
    if (!status) continue;
    const made = status === "succeeded" && isObject(job.run) && Array.isArray(job.run.files) && isObject(job.run.files[0]) ? job.run.files[0].assetId : undefined;
    if (typeof made === "string") (data.versions[node] ??= []).push({ assetId: made, at });
    const known = data.runs[node];
    if (known && known.at >= at) continue;
    data.runs[node] = { status, at, ...(status === "failed" && typeof job.error === "string" ? { error: job.error } : {}) };
  }
  for (const list of Object.values(data.versions)) list.sort((one, other) => one.at.localeCompare(other.at));
  return data;
}

/** One line per board and a count, for people; `--json` has everything. */
function describe(data: CanvasBoardData): string {
  if (!data.boards.length && !data.issues.length) return "This project has no canvas yet. `omg canvas edit` adds the first node; `omg gen image` puts what it makes on one.";
  const lines: string[] = [];
  if (data.board) {
    const { nodes, edges } = data.board;
    const running = Object.values(data.runs).filter((run) => run.status === "running").length;
    lines.push(`Board ${data.board.id} "${data.board.name}": ${nodes.length} ${nodes.length === 1 ? "node" : "nodes"}, ${edges.length} ${edges.length === 1 ? "line" : "lines"}${running ? `, ${running} generating` : ""}.`);
  }
  const others = data.boards.filter((board) => board.id !== data.board?.id);
  if (others.length) lines.push(`Other boards: ${others.map((board) => `${board.id} "${board.name}"`).join(", ")}.`);
  lines.push(...data.issues);
  lines.push("`omg canvas read` summarizes it for working on it; `--json` gives every node.");
  return lines.join("\n");
}

/** Watches projects' canvas files and says when they changed, a little after they settle. */
class CanvasWatch {
  readonly #watchers = new Map<string, { watcher: FSWatcher; used: number }>();
  readonly #pending = new Map<string, { timer: NodeJS.Timeout; boards: Set<string>; other: boolean }>();
  readonly #publish: (data: CanvasChangedEvent) => void;
  readonly #log: (message: string) => void;

  constructor(publish: (data: CanvasChangedEvent) => void, log: (message: string) => void) {
    this.#publish = publish;
    this.#log = log;
  }

  /** Starts watching `root` if it isn't yet; the least recently read project stops beyond MAX_WATCHED. */
  watch(root: string): void {
    const known = this.#watchers.get(root);
    if (known) {
      known.used = Date.now();
      return;
    }
    let watcher: FSWatcher;
    try {
      // The whole project, filtered: the canvas folder may not exist yet, and `.ohmygame/jobs` lives elsewhere.
      // OhMyGame writes `<file>.<uuid>.tmp` and renames it, which reports the file itself.
      watcher = watch(root, { recursive: true }, (_event, name) => name && CANVAS_FILES.test(name) && !name.endsWith(".tmp") && this.#changed(root, name));
    } catch (cause) {
      this.#log(`canvas: can't watch ${root}: ${cause instanceof Error ? cause.message : String(cause)}`);
      return;
    }
    watcher.on("error", () => this.#forget(root));
    this.#watchers.set(root, { watcher, used: Date.now() });
    if (this.#watchers.size > MAX_WATCHED) {
      const oldest = [...this.#watchers.entries()].sort((a, b) => a[1].used - b[1].used)[0]![0];
      this.#forget(oldest);
    }
  }

  #changed(root: string, name: string): void {
    const board = /^canvas[\\/]boards[\\/]([\w-]+)\.json$/.exec(name)?.[1];
    const pending = this.#pending.get(root) ?? { timer: undefined as unknown as NodeJS.Timeout, boards: new Set<string>(), other: false };
    if (board) pending.boards.add(board);
    else pending.other = true;
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      this.#pending.delete(root);
      // One board's file alone: say which. Anything else (the index, jobs, the registry) may concern any board.
      if (!pending.other && pending.boards.size === 1) this.#publish({ project: root, board: [...pending.boards][0]! });
      else this.#publish({ project: root });
    }, SETTLE_MS);
    this.#pending.set(root, pending);
  }

  #forget(root: string): void {
    this.#watchers.get(root)?.watcher.close();
    this.#watchers.delete(root);
    clearTimeout(this.#pending.get(root)?.timer);
    this.#pending.delete(root);
  }

  close(): void {
    for (const root of this.#watchers.keys()) this.#forget(root);
  }
}

export function canvasModule(): EngineModule {
  return ({ catalog, publish, log }) => {
    const watching = new CanvasWatch((data) => publish("canvas.changed", data), log);
    catalog.register(
      defineEntry({
        name: "canvas_board",
        command: ["canvas", "board"],
        summary: "Read one canvas board whole: its nodes, lines, the files they made and how their generations went",
        description:
          "For frontends drawing the canvas: the board file's nodes and lines as they are, the files their current versions are, and each node's latest generation. To work on the canvas, `omg canvas read` summarizes it and `omg canvas edit` changes it. After this, the `canvas.changed` event says when the project's canvas files change.",
        risk: "read",
        scope: "project",
        experimental: true,
        input: Type.Object({
          board: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "Which board; the first by default" })),
        }),
        async run(input, call) {
          const root = await projectRoot(call.cwd ?? process.cwd());
          const data = await readCanvas(root, input.board);
          watching.watch(root);
          return { text: describe(data), data };
        },
      }),
    );
    return {
      stop: async () => watching.close(),
    };
  };
}
