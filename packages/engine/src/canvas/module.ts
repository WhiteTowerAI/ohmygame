// The canvas: the old app's canvas files, in .ohmygame/canvas.
// `canvas edit` changes a board (edit.ts, store.ts), `canvas read` summarizes the canvas for agents, `canvas board`
// gives a frontend one board whole, and `canvas.changed` says when the files changed, whoever changed them.
// Running nodes is `canvas gen`, in the generate module.
import { watch, type FSWatcher } from "node:fs";
import { cp, copyFile, lstat, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import type { CanvasBoardData, CanvasChangedEvent, CanvasEdge, CanvasNode } from "@omg/protocol";
import { defineEntry } from "../core/entry.ts";
import { applyEdits, openSpot, RESIZABLE, reverseEdits, sourceIds, type Edit, type Previous } from "./edit.ts";
import { type BoardChange, CANVAS_FOLDER, changeBoards, chooseBoard, ensureIndex, mainDocument, MAX_BOARDS, readAssets, readBoard, readDocument, readIndex, readJobs, readTable, registerAsset, setMainDocument, withCanvasLock, writeBoard, writeDocuments } from "./store.ts";
import { tableFromDelimited, tableText } from "./table.ts";
import { EngineError } from "../core/errors.ts";
import type { EngineModule } from "../core/module.ts";
import { IMPORTED_MEDIA } from "../project/contents.ts";
import { projectRoot } from "../project/module.ts";
import { UPLOADS } from "../core/server.ts";
import { unzip } from "../core/zip.ts";
import { relativePath } from "../core/relative.ts";
import { editedSince } from "../core/watch.ts";

const SETTLE_MS = 100;
const MAX_WATCHED = 20;
/**
 * The canvas's files, relative to the project. Folders alone don't count: macOS reports a folder's creation as
 * its own change, and the files in it come as theirs.
 */
const CANVAS_FILES = /^\.ohmygame[\\/](?:canvas[\\/](?:.*[\\/])?[^\\/]+\.\w+|jobs[\\/][^\\/]+\.json|assets\.json)$/;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `file` resolves inside `root` and is a regular file there. */
async function hasProjectFile(root: string, file: string): Promise<boolean> {
  const full = path.resolve(root, file);
  const relative = path.relative(root, full);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
  return Boolean((await stat(full).catch(() => undefined))?.isFile());
}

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

/** More of a document than a board shows. */
const MAX_DOCUMENT = 200_000;

/** Reads a project's canvas as OhMyGame wrote it; what can't be read goes into `issues`. */
export async function readCanvas(root: string, boardId?: string): Promise<CanvasBoardData> {
  const issues: string[] = [];
  const data: CanvasBoardData = { boards: [], assets: {}, runs: {}, versions: {}, documents: {}, tables: {}, files: {}, issues };
  const index = await readJson(path.join(root, CANVAS_FOLDER, "index.json"));
  if (index === undefined) {
    if (boardId) throw new EngineError("not_found", "This project has no canvas yet.", { next: "omg canvas edit" });
    return data;
  }
  if (index instanceof Error || !isObject(index) || !Array.isArray(index.boards)) {
    issues.push(`.ohmygame/canvas/index.json can't be read (${index instanceof Error ? index.message : "not a canvas index"}).`);
    return data;
  }
  if (typeof index.version === "number" && index.version > 1) issues.push(`.ohmygame/canvas/index.json is version ${index.version}, from a newer OhMyGame; some of it may be missing here.`);
  data.boards = index.boards.filter((board): board is Json => isObject(board) && typeof board.id === "string").map((board) => ({ id: board.id as string, name: typeof board.name === "string" ? board.name : "Untitled" }));
  const chosen = boardId ? data.boards.find((board) => board.id === boardId) : data.boards[0];
  if (!chosen) {
    if (boardId) throw new EngineError("not_found", `The canvas has no board ${boardId}; its boards: ${data.boards.map((board) => board.id).join(", ") || "none"}.`);
    return data;
  }

  const file = `.ohmygame/canvas/boards/${chosen.id}.json`;
  const board = /^[\w-]+$/.test(chosen.id) ? await readJson(path.join(root, file)) : new Error("its id isn't a file name");
  if (board === undefined) data.board = { ...chosen, nodes: [], edges: [] };
  else if (board instanceof Error || !isObject(board) || !Array.isArray(board.nodes)) issues.push(`${file} can't be read (${board instanceof Error ? board.message : "not a board"}).`);
  else {
    if (typeof board.version === "number" && board.version > 2) issues.push(`${file} is version ${board.version}, from a newer OhMyGame; some of it may be missing here.`);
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
    const registry = await readAssets(root).catch((cause: Error) => cause);
    // The file it names, as the project's own path.
    if (registry instanceof Error) issues.push(registry.message.replace(/(\S+)( can't be read)/, (_, file: string, rest: string) => relativePath(root, file) + rest));
    else
      for (const id of wanted) {
        const asset = registry[id];
        if (!isObject(asset) || typeof asset.path !== "string") continue;
        const there = await hasProjectFile(root, asset.path);
        data.assets[id] = { path: asset.path, name: typeof asset.name === "string" ? asset.name : path.basename(asset.path), ...(there ? {} : { missing: true as const }) };
      }
  }

  // The documents the board's document nodes show, with their Markdown (.ohmygame/canvas/documents/<id>.md).
  const titles = new Map((Array.isArray(index.documents) ? index.documents : []).filter((document): document is Json => isObject(document) && typeof document.id === "string").map((document) => [document.id as string, typeof document.title === "string" ? document.title : ""]));
  const named = typeof index.mainDocumentId === "string" && titles.has(index.mainDocumentId) ? index.mainDocumentId : titles.keys().next().value;
  if (named) data.mainDocument = named;
  for (const node of data.board.nodes) {
    const id = node.type === "document" ? node.data.documentId : undefined;
    if (typeof id !== "string" || id in data.documents || !/^[\w-]+$/.test(id)) continue;
    const markdown = await readFile(path.join(root, CANVAS_FOLDER, "documents", `${id}.md`), "utf8").catch(() => undefined);
    data.documents[id] = { title: titles.get(id) || id, ...(markdown === undefined ? {} : markdown.length > MAX_DOCUMENT ? { markdown: `${markdown.slice(0, MAX_DOCUMENT)}\n\n…`, truncated: true } : { markdown }) };
  }
  // What the board's file nodes show: a file's size, a folder's count of files, or that it's gone.
  for (const node of data.board.nodes) {
    const file = node.type === "file" ? node.data.path : undefined;
    if (typeof file !== "string" || file in data.files) continue;
    const full = path.resolve(root, file);
    const relative = path.relative(root, full);
    if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
    const info = await stat(full).catch(() => undefined);
    data.files[file] = !info ? { missing: true } : info.isDirectory() ? { items: (await readdir(full).catch(() => [] as string[])).filter((name) => !SKIP_IN_FOLDERS.has(name)).length } : { bytes: info.size };
  }
  // The tables the board's table nodes show (.ohmygame/canvas/tables/<id>.json).
  for (const node of data.board.nodes) {
    const id = node.type === "table" ? node.data.tableId : undefined;
    if (typeof id !== "string" || id in data.tables) continue;
    try {
      const table = await readTable(root, id);
      if (table) data.tables[id] = table;
    } catch (cause) {
      issues.push((cause as Error).message);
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

const excerpt = (text: string, length = 80) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
};

/** What a node is about, in a few words. */
function gist(node: Json): string {
  const data = (node.data ?? {}) as Json;
  if (node.type === "text") return excerpt(String(data.text || data.instruction || ""));
  if (node.type === "group") return `group "${String(data.name)}"`;
  if (node.type === "asset") return `${String(data.mediaType)} asset`;
  if (node.type === "file") return `${data.directory ? "folder" : "file"} ${String(data.path)}`;
  if (node.type === "document") return `document ${String(data.documentId)}`;
  if (node.type === "table") return `table ${String(data.tableId)}`;
  if (node.type === "plugin") return String(data.node);
  const model = data.model as { provider: string; id: string } | undefined;
  return [model ? `${model.provider}/${model.id}` : "default model", excerpt(String(data.prompt ?? ""))].filter(Boolean).join(": ");
}

/** A table node's size in a few words: " (3 columns × 12 rows)", or that its file is missing or broken. */
async function tableSize(root: string, node: Json): Promise<string> {
  const id = (node.data as Record<string, unknown> | undefined)?.tableId;
  if (typeof id !== "string") return "";
  const table = await readTable(root, id).catch(() => null);
  if (table === null) return ` (.ohmygame/canvas/tables/${id}.json can't be read)`;
  if (!table) return " (its file is missing)";
  return ` "${table.title}" (${table.columns.length} column${table.columns.length === 1 ? "" : "s"} × ${table.rows.length} row${table.rows.length === 1 ? "" : "s"})`;
}

/** The canvas in brief, for working on it: per node its id, type, what it is about, its file and its last run. */
async function summarize(root: string, input: { board?: string; nodes?: string[] }): Promise<string> {
  const index = await readIndex(root);
  if (!index) return "This project has no canvas yet. `omg canvas edit` makes one with the first node it adds, as `omg gen` does.";
  const only = input.board ?? (input.nodes ? chooseBoard(index) : undefined);
  if (only) chooseBoard(index, only);
  const [jobs, assets] = await Promise.all([readJobs(root), readAssets(root)]);
  const lines: string[] = [];
  for (const entry of index.boards.filter((board) => !only || board.id === only)) {
    const board = await readBoard(root, entry.id);
    const latest = new Map<string, (typeof jobs)[number]>();
    for (const job of jobs) if (job.context?.boardId === entry.id && !latest.has(job.context.nodeId)) latest.set(job.context.nodeId, job);
    const listed = input.nodes ? board.nodes.filter((node) => input.nodes!.includes(node.id)) : only ? board.nodes : board.nodes.slice(0, 120);
    lines.push(`Board ${entry.id} "${entry.name}": ${board.nodes.length} nodes`);
    for (const node of listed) {
      const made = (node.data as Json | undefined)?.assetId as string | undefined;
      const job = latest.get(node.id);
      const reads = sourceIds(node);
      lines.push(
        [
          `- ${node.id} ${node.type}`,
          node.title ? ` "${node.title}"` : "",
          node.parentId ? ` in ${node.parentId}` : "",
          `: ${gist(node)}`,
          node.type === "table" ? await tableSize(root, node) : "",
          made ? ` → ${assets[made] ? `${assets[made].path}${(await hasProjectFile(root, assets[made].path)) ? "" : " (file missing)"}` : `asset ${made} (not recorded)`}` : "",
          job?.status === "running" ? " [generating]" : job?.status === "failed" ? ` [last run failed: ${excerpt(job.error ?? "", 160)}]` : "",
          reads.length ? ` reads ${reads.join(", ")}` : "",
        ].join(""),
      );
      if (input.nodes) lines.push(`  ${JSON.stringify(node)}`);
      // Asked about, a table shows what it holds.
      if (input.nodes && node.type === "table" && typeof (node.data as Record<string, unknown> | undefined)?.tableId === "string") {
        const table = await readTable(root, (node.data as Record<string, string>).tableId!).catch(() => undefined);
        if (table) lines.push(...tableText(table).map((line) => `  ${line}`));
      }
    }
    const missing = input.nodes?.filter((id) => !board.nodes.some((node) => node.id === id)) ?? [];
    if (missing.length) lines.push(`Not on this board: ${missing.join(", ")}`);
    else if (listed.length < board.nodes.length && !input.nodes) lines.push(`- … ${board.nodes.length - listed.length} more; \`omg canvas read --board ${entry.id}\` lists them all`);
  }
  if (!only && index.documents.length) lines.push(`Documents: ${index.documents.map((document) => `${document.id} "${document.title}" (.ohmygame/canvas/documents/${document.id}.md)`).join("; ")}`);
  if (!only && index.tables?.length) lines.push(`Tables: ${index.tables.map((table) => `${table.id} "${table.title}" (.ohmygame/canvas/tables/${table.id}.json)`).join("; ")}`);
  return lines.join("\n");
}

const EDITS_HELP = [
  "Change a board with a list of edits, applied together: all of them or, when one fails, none. Makes the canvas when there is none. Says the ids of the nodes it added; with --json, also the edits that undo it (data.undo, none when nothing changed), which give back the ones that redo it. Edits don't generate: `omg canvas gen <node>` does.",
  "- add: a node of a type (text, image, video, audio, model-3d, animate-3d, asset, file, document, table, group, plugin) with the data fields you set; the rest get their defaults, and one without a position goes beside the others. text: data.text. image, video, audio, model-3d: data.prompt, data.model {provider, id} (as `omg models` names it, split at the first /) and data.params (aspectRatio, resolution; duration for video); image/model-3d data.images and video data.references accept `{type: \"library\", path}` for project files. asset and file: path, a project file. document: title and markdown. table: title, columns and rows as the table edit takes them. group: title.",
  "- update: title, description, position, width/height (text, document, table and group only), parentId, or data as a JSON Merge Patch (objects merge, null removes a key, lists are replaced).",
  "- remove: a node, with what other nodes read from it; what was in a removed group stays.",
  "- document: id (a document node), title and/or markdown: renames the document or replaces its Markdown (.ohmygame/canvas/documents/<id>.md).",
  "- table: id (a table node) and any of title, columns, rows (.ohmygame/canvas/tables/<id>.json). columns: titles, or {id, title, type: text|number|boolean} (an id keeps that column and its cells). rows: lists of cells in column order, or {id, cells by column id}; they replace all the rows. csv: a CSV's or TSV's text in their place, its first row the column titles. `omg canvas read --nodes <id>` shows a table's cells; `--json` on canvas board gives its ids.",
  "- group: ids and a name; a new group sized around them. connect / disconnect: from and to: node `to` reads node `from`, as its prompt text, a reference picture or a source model.",
  "- restore: what data.undo holds (whole nodes, ids to remove, the nodes' order, lines, documents and tables as they were); send it back as it came.",
].join("\n");

const MEDIA_TYPES: Record<string, string> = { ".png": "image", ".jpg": "image", ".jpeg": "image", ".webp": "image", ".gif": "image", ".mp4": "video", ".webm": "video", ".mov": "video", ".mp3": "audio", ".wav": "audio", ".ogg": "audio", ".m4a": "audio", ".glb": "model", ".gltf": "model", ".fbx": "model", ".obj": "model" };

/** Files that aren't media, documents or tables, and folders, as the app keeps them: file nodes show them. */
const IMPORTED_FILES = ".ohmygame/media/files";
const MAX_FOLDER_FILES = 1000;
/** Never copied with a folder: dependencies, version control, the file browser's own files. */
const SKIP_IN_FOLDERS = new Set(["node_modules", ".git", ".DS_Store", "__MACOSX", "Thumbs.db"]);
const MAX_IMPORT = 50;
const MAX_IMPORT_BYTES = 200 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 1024 * 1024;
const TEXT_FILES = new Set([".md", ".markdown", ".txt"]);
const TABLE_FILES: Record<string, "," | "\t"> = { ".csv": ",", ".tsv": "\t" };
/** A media kind's node: running it later makes a new version, as for a generated one. */
const IMPORT_TYPES: Record<string, string> = { image: "image", video: "video", audio: "audio", model: "model-3d" };
/** How far apart imported nodes go, in rows of three. */
const IMPORT_STEP = { x: 400, y: 480 };

/** `name` in `folder`, or `name-2`, `name-3`… when it is taken. */
async function freeName(folder: string, name: string, directory = false): Promise<string> {
  const extension = directory ? "" : path.extname(name);
  const stem = name.slice(0, name.length - extension.length).replace(/[\\/]/g, "-") || "file";
  for (let count = 1; ; count++) {
    const candidate = path.join(folder, `${stem}${count === 1 ? "" : `-${count}`}${extension}`);
    if (!(await lstat(candidate).catch(() => undefined))) return candidate;
  }
}

/** How many files a folder holds and their bytes, leaving out what a folder is never copied with. */
async function folderSize(folder: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  const walk = async (at: string) => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      if (SKIP_IN_FOLDERS.has(entry.name)) continue;
      if (entry.isDirectory()) await walk(path.join(at, entry.name));
      else if (entry.isFile()) {
        files++;
        bytes += (await stat(path.join(at, entry.name))).size;
      }
      if (files > MAX_FOLDER_FILES) return;
    }
  };
  await walk(folder);
  return { files, bytes };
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
      const edited = editedSince(root);
      watcher = watch(root, { recursive: true }, (event, name) => name && CANVAS_FILES.test(name) && !name.endsWith(".tmp") && edited(event, name) && this.#changed(root, name));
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
    const board = /^\.ohmygame[\\/]canvas[\\/]boards[\\/]([\w-]+)\.json$/.exec(name)?.[1];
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

  /** Stops watching `root`: its folder is about to move (Windows won't move a watched folder). */
  release(root: string): void {
    if (this.#watchers.has(root)) this.#forget(root);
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
  return ({ home, catalog, publish, log, onRelease }) => {
    const watching = new CanvasWatch((data) => publish("canvas.changed", data), log);
    // Watched again at the new folder when its canvas is next read.
    onRelease((root) => {
      watching.release(root);
      return undefined;
    });
    catalog.register(
      defineEntry({
        name: "canvas_read",
        command: ["canvas", "read"],
        summary: "Read the canvas in brief: its boards and, per node, what it is about, the file it made and its last run",
        description: "Lists the boards and, per node, its id, type, title, what it is about, the file it made (its current version), whether it is generating or its last run failed, and what it reads. --board lists all of one board's nodes; --nodes gives those nodes' full data (and a table's cells), to change them with `omg canvas edit`.",
        risk: "read",
        scope: "project",
        input: Type.Object({
          board: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "One board; all when left out" })),
          nodes: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { minItems: 1, maxItems: 40, uniqueItems: true, description: "Nodes to give in full" })),
        }),
        async run(input, call) {
          const root = await projectRoot(call.cwd ?? process.cwd());
          return { text: await summarize(root, input) };
        },
      }),
      defineEntry({
        name: "canvas_edit",
        command: ["canvas", "edit"],
        summary: "Change a canvas board with a list of edits, all applied or none",
        description: EDITS_HELP,
        risk: "write",
        scope: "project",
        input: Type.Object({
          board: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "The board to change; the first when left out" })),
          edits: Type.Array(Type.Object({ op: Type.Union(["add", "update", "remove", "group", "connect", "disconnect", "document", "table", "restore"].map((op) => Type.Literal(op))) }, { additionalProperties: true }), { minItems: 1, maxItems: 1000, description: "The edits, as JSON" }),
        }),
        async run(input, call) {
          const root = await projectRoot(call.cwd ?? process.cwd());
          const media = async (file: string) => {
            const full = path.resolve(root, file);
            const relative = path.relative(root, full);
            if (relative.startsWith("..") || path.isAbsolute(relative)) throw new EngineError("invalid_input", `${file} is outside the project`);
            if (!(await lstat(full).catch(() => undefined))?.isFile()) throw new EngineError("invalid_input", `No file ${file} in the project`);
            const mediaType = MEDIA_TYPES[path.extname(full).toLowerCase()];
            if (!mediaType) throw new EngineError("invalid_input", `${file} isn't a picture, video, sound or 3D model`);
            const assetId = await registerAsset(root, { name: path.basename(full), path: relative.split(path.sep).join("/"), origin: "workspace" });
            return { assetId, mediaType };
          };
          const { boardId, added, board, undo } = await withCanvasLock(root, async () => {
            const index = await ensureIndex(root);
            const boardId = chooseBoard(index, input.board);
            const before = await readBoard(root, boardId);
            const prepared = await applyEdits(before, input.edits as Edit[], media, (id) => readTable(root, id));
            // What the change rewrites, as it is now, to set it back.
            const previous: Previous = { documents: [], tables: [] };
            const changed = new Map<string, { title: boolean; markdown: boolean }>();
            for (const change of prepared.documents) {
              const seen = changed.get(change.id);
              changed.set(change.id, { title: Boolean(seen?.title) || change.title !== undefined, markdown: Boolean(seen?.markdown) || change.markdown !== undefined });
            }
            for (const [id, fields] of changed) {
              const known = index.documents.find((document) => document.id === id);
              if (!known) continue;
              const markdown = fields.markdown ? await readDocument(root, id) : undefined;
              previous.documents.push({ id, ...(fields.title ? { title: known.title } : {}), ...(markdown !== undefined ? { markdown } : {}) });
            }
            for (const table of prepared.tables) {
              const was = await readTable(root, table.id);
              if (was) previous.tables.push(was);
            }
            await writeDocuments(root, index, prepared.documents, prepared.tables);
            await writeBoard(root, boardId, prepared.board);
            return { boardId, added: prepared.added, board: prepared.board, undo: reverseEdits(before, prepared.board, previous) };
          }).catch((cause: unknown) => {
            if (cause instanceof EngineError && cause.code === "invalid_input") throw new EngineError("invalid_input", `No edit was applied: ${cause.message}. Fix that edit and send the whole list again.`);
            throw cause;
          });
          watching.watch(root);
          const nodes = new Map(board.nodes.map((node) => [node.id as string, node]));
          const count = input.edits.length;
          const lines = [`Board ${boardId}: ${count} edit${count === 1 ? "" : "s"} applied.`, ...added.map((id) => `Added ${id} (${String(nodes.get(id)?.type)}${nodes.get(id)?.title ? ` "${String(nodes.get(id)!.title)}"` : ""})`)];
          return { text: lines.join("\n"), data: { board: boardId, added, undo } };
        },
      }),
      defineEntry({
        name: "canvas_boards",
        command: ["canvas", "boards"],
        summary: "Add, rename, move or remove a canvas board",
        description: `One change a call. --add makes a board with that name (a canvas holds up to ${MAX_BOARDS}). The others change the board --board names: --rename names it, --move up or down moves it in the list, --remove deletes it and its nodes; the canvas keeps at least one board, and documents, tables and files stay.`,
        risk: "write",
        scope: "project",
        input: Type.Object({
          add: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: "Make a board with this name" })),
          board: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "The board to rename, move or remove" })),
          rename: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: "Its new name" })),
          move: Type.Optional(Type.Union([Type.Literal("up"), Type.Literal("down")], { description: "Move it up or down the list" })),
          remove: Type.Optional(Type.Boolean({ description: "Delete it" })),
        }),
        async run(input, call) {
          const root = await projectRoot(call.cwd ?? process.cwd());
          const asked = [input.add !== undefined, input.rename !== undefined, input.move !== undefined, input.remove === true].filter(Boolean).length;
          if (asked !== 1) throw new EngineError("invalid_input", "Give one of --add, --rename, --move or --remove.");
          if (input.add !== undefined && input.board) throw new EngineError("invalid_input", "--add makes a new board: leave out --board.");
          if (input.add === undefined && !input.board) throw new EngineError("invalid_input", "Say which board with --board.", { next: "omg canvas read" });
          const board = input.board!;
          const change: BoardChange =
            input.add !== undefined ? { add: input.add } : input.rename !== undefined ? { board, rename: input.rename } : input.move ? { board, move: input.move } : { board, remove: true };
          const before = (await readIndex(root))?.boards.find((option) => option.id === input.board)?.name;
          const { board: id, index } = await withCanvasLock(root, () => changeBoards(root, change));
          watching.watch(root);
          const named = index.boards.find((option) => option.id === id)?.name ?? before;
          const text =
            "add" in change ? `Added board ${id} "${named}".`
            : "rename" in change ? `Renamed board ${id} "${named}".`
            : "move" in change ? `Moved board ${id} "${named}" to ${index.boards.findIndex((option) => option.id === id) + 1} of ${index.boards.length}.`
            : `Removed board ${id} "${named}".`;
          return { text, data: { board: id, boards: index.boards } };
        },
      }),
      defineEntry({
        name: "canvas_documents",
        command: ["canvas", "documents"],
        summary: "List the canvas's documents and which is the game's main design; or read one",
        description:
          "Lists every document on the canvas's boards: its id, title, where it is, and the main design document, which agents read as the game's design (OhMyGame's `mainDocumentId` in .ohmygame/canvas/index.json; the first document when none is chosen). --document or --main gives that document's Markdown. `omg canvas document` changes one.",
        risk: "read",
        scope: "project",
        input: Type.Object({
          document: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "Read this document" })),
          main: Type.Optional(Type.Boolean({ description: "Read the main design document" })),
        }),
        async run(input, call) {
          const root = await projectRoot(call.cwd ?? process.cwd());
          const index = await readIndex(root);
          const main = index ? mainDocument(index) : undefined;
          // Where each document's node is, by the boards' order.
          const placed = new Map<string, { board: string; node: string }>();
          for (const board of index?.boards ?? []) {
            for (const node of (await readBoard(root, board.id).catch(() => undefined))?.nodes ?? []) {
              const id = (node.data as { documentId?: unknown } | undefined)?.documentId;
              if (node.type === "document" && typeof id === "string" && !placed.has(id)) placed.set(id, { board: board.id, node: String(node.id) });
            }
          }
          const documents = (index?.documents ?? []).map((document) => ({ ...document, ...(document.id === main ? { main: true } : {}), ...placed.get(document.id) }));
          watching.watch(root);
          const wanted = input.document ?? (input.main ? main : undefined);
          if (input.document !== undefined || input.main) {
            const found = documents.find((document) => document.id === wanted);
            if (!found) throw new EngineError("not_found", input.main ? "This project has no documents yet." : `There is no document ${input.document}.`, { next: "omg canvas documents" });
            const markdown = (await readDocument(root, found.id)) ?? "";
            return { text: `# ${found.title}\n\n${markdown}`.trimEnd(), data: { documents, ...(main ? { main } : {}), document: { ...found, markdown } } };
          }
          if (!documents.length) return { text: "No documents on the canvas yet.", data: { documents } };
          const lines = documents.map((document) => `  ${document.id}  "${document.title}"${document.main ? "  (main design)" : ""}${document.board ? ` on board ${document.board}` : ""}`);
          return { text: [`Documents (${documents.length}):`, ...lines].join("\n"), data: { documents, ...(main ? { main } : {}) } };
        },
      }),
      defineEntry({
        name: "canvas_document",
        command: ["canvas", "document"],
        summary: "Change a canvas document: its title, its Markdown, or make it the game's main design",
        description:
          "Changes the document --document names (see `omg canvas documents`): --title renames it, --markdown replaces its text, --main makes it the main design document agents read as the game's design. With --base (the text the change was made from), a document changed since is left as it is and the call fails with conflict. To add a document, add a document node with `omg canvas edit`.",
        risk: "write",
        scope: "project",
        positional: ["document"],
        input: Type.Object({
          document: Type.String({ minLength: 1, maxLength: 100, description: "Which document" }),
          title: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Its new title" })),
          markdown: Type.Optional(Type.String({ maxLength: 1024 * 1024, description: "Its new text, Markdown" })),
          base: Type.Optional(Type.String({ maxLength: 1024 * 1024, description: "The text --markdown was made from: the change is refused if the document is no longer that" })),
          main: Type.Optional(Type.Literal(true, { description: "Make it the main design document" })),
        }),
        async run(input, call) {
          const root = await projectRoot(call.cwd ?? process.cwd());
          if (input.title === undefined && input.markdown === undefined && !input.main) throw new EngineError("invalid_input", "Give --title, --markdown or --main.");
          const title = input.title?.trim();
          if (input.title !== undefined && !title) throw new EngineError("invalid_input", "A document's title can't be blank.");
          const named = await withCanvasLock(root, async () => {
            const index = await ensureIndex(root);
            const found = index.documents.find((document) => document.id === input.document);
            if (!found) throw new EngineError("not_found", `There is no document ${input.document}.`, { next: "omg canvas documents" });
            if (input.base !== undefined && input.markdown !== undefined && ((await readDocument(root, found.id)) ?? "") !== input.base)
              throw new EngineError("conflict", `Document ${input.document} changed since this edit began; read it again (omg canvas documents ${input.document}) and change that.`);
            if (title !== undefined || input.markdown !== undefined) await writeDocuments(root, index, [{ id: found.id, ...(title !== undefined ? { title } : {}), ...(input.markdown !== undefined ? { markdown: input.markdown } : {}) }]);
            if (input.main) await setMainDocument(root, found.id);
            return title ?? found.title;
          });
          watching.watch(root);
          const changes = [title !== undefined && "renamed", input.markdown !== undefined && "saved", input.main && "made the main design document"].filter(Boolean);
          return { text: `Document ${input.document} "${named}": ${changes.join(", ")}.`, data: { document: input.document, title: named } };
        },
      }),
      defineEntry({
        name: "canvas_import",
        command: ["canvas", "import"],
        summary: "Put files on a canvas board: pictures, videos, sounds and 3D models as their nodes, Markdown and text as documents, CSV and TSV as tables, anything else and folders as file nodes",
        description: `Copies each file into the project's ${IMPORTED_MEDIA}/ (one already in the project stays where it is) and adds a node showing it, in rows from --x/--y or beside the other nodes; a .md or .txt file becomes a document node, a .csv or .tsv a table (its first row the column titles), any other file or a folder a file node (copied into .ohmygame/media/files/ unless it is in the project already). Running such a node later makes a new version of it. All the files come in, or none.`,
        risk: "write",
        scope: "project",
        positional: ["files"],
        input: Type.Object({
          files: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: MAX_IMPORT, description: "The files" }),
          names: Type.Optional(Type.Array(Type.String({ maxLength: 200 }), { maxItems: MAX_IMPORT, description: "The files' own names, in the same order, for files a page uploaded (\"\" for the others); a name ending in / is a folder the page packed as a ZIP" })),
          board: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "The board; the first when left out" })),
          x: Type.Optional(Type.Number({ description: "Where the first node goes on the board" })),
          y: Type.Optional(Type.Number()),
        }),
        async run(input, call) {
          const cwd = call.cwd ?? process.cwd();
          const root = await projectRoot(cwd);
          const uploads = path.join(home, UPLOADS);
          const uploadedInputs = input.files.map((given) => path.resolve(cwd, given)).filter((source) => path.dirname(source) === uploads);
          try {
            // What each file is, before anything is copied: one that can't come in stops them all.
            const files = await Promise.all(
            input.files.map(async (given, index) => {
              const source = path.resolve(cwd, given);
              const uploaded = path.dirname(source) === uploads;
              const name = path.basename(uploaded ? input.names?.[index] || source : source);
              const info = await stat(source).catch(() => undefined);
              // A page's folder comes packed, its name ending in /.
              const packed = uploaded && (input.names?.[index] ?? "").endsWith("/");
              if (info?.isDirectory() && !uploaded) {
                const { files, bytes } = await folderSize(source);
                if (files > MAX_FOLDER_FILES) throw new EngineError("invalid_input", `${name} has more than ${MAX_FOLDER_FILES} files; put fewer on the canvas at once.`);
                if (bytes > MAX_IMPORT_BYTES) throw new EngineError("invalid_input", `${name} is larger than ${MAX_IMPORT_BYTES / 1024 ** 2} MB.`);
                return { source, uploaded, name, type: "folder", packed: false };
              }
              if (!info?.isFile()) throw new EngineError("invalid_input", `There is no file ${uploaded ? name : given}.`);
              if (packed) return { source, uploaded, name: name.replace(/\/+$/, "") || "folder", type: "folder", packed: true };
              const extension = path.extname(name).toLowerCase();
              const type = IMPORT_TYPES[MEDIA_TYPES[extension] ?? ""] ?? (TEXT_FILES.has(extension) ? "document" : TABLE_FILES[extension] ? "table" : "file");
              if ((type === "document" || type === "table") && info.size > MAX_DOCUMENT_BYTES) throw new EngineError("invalid_input", `${name} is larger than 1 MB, too large for a ${type}.`);
              if (info.size > MAX_IMPORT_BYTES) throw new EngineError("invalid_input", `${name} is larger than ${MAX_IMPORT_BYTES / 1024 ** 2} MB.`);
              return { source, uploaded, name, type, packed: false };
            }),
          );
          const placed = (index: number) =>
            input.x === undefined || input.y === undefined ? {} : { position: { x: Math.round(input.x + (index % 3) * IMPORT_STEP.x), y: Math.round(input.y + Math.floor(index / 3) * IMPORT_STEP.y) } };
          const copied: string[] = [];
          try {
            const { boardId, added } = await withCanvasLock(root, async () => {
              const edits: Edit[] = [];
              for (const [index, file] of files.entries()) {
                const title = file.name.replace(/\.[^.]+$/, "").slice(0, 200) || file.name;
                if (file.type === "document") {
                  edits.push({ op: "add", type: "document", title, markdown: await readFile(file.source, "utf8"), ...placed(index) } as Edit);
                  continue;
                }
                if (file.type === "table") {
                  const text = await readFile(file.source, "utf8");
                  let parsed: ReturnType<typeof tableFromDelimited>;
                  try {
                    parsed = tableFromDelimited(text, TABLE_FILES[path.extname(file.name).toLowerCase()]!);
                  } catch (cause) {
                    throw new EngineError("invalid_input", `${file.name}: ${(cause as Error).message}.`);
                  }
                  edits.push({ op: "add", type: "table", title, ...parsed, ...placed(index) } as Edit);
                  continue;
                }
                const inside = path.relative(root, file.source);
                let relative = !file.uploaded && !inside.startsWith("..") && !path.isAbsolute(inside) ? inside : undefined;
                if (file.type === "file" || file.type === "folder") {
                  if (!relative || !inside) {
                    const target = await freeName(path.join(root, IMPORTED_FILES), file.name, file.type === "folder");
                    await mkdir(path.dirname(target), { recursive: true });
                    copied.push(target);
                    if (file.packed)
                      await unzip(await readFile(file.source), target, { maxFiles: MAX_FOLDER_FILES, maxBytes: MAX_IMPORT_BYTES }).catch((cause: Error) => {
                        throw new EngineError("invalid_input", `${file.name}: ${cause.message}`);
                      });
                    else if (file.type === "folder") await cp(file.source, target, { recursive: true, filter: (from) => !SKIP_IN_FOLDERS.has(path.basename(from)) });
                    else await copyFile(file.source, target);
                    relative = path.relative(root, target);
                  }
                  edits.push({ op: "add", type: "file", path: relative.split(path.sep).join("/"), title: file.name, ...(file.type === "folder" ? { data: { directory: true } } : {}), ...placed(index) } as Edit);
                  continue;
                }
                if (!relative) {
                  const target = await freeName(path.join(root, IMPORTED_MEDIA), file.name);
                  await mkdir(path.dirname(target), { recursive: true });
                  await copyFile(file.source, target);
                  copied.push(target);
                  relative = path.relative(root, target);
                }
                const assetId = await registerAsset(root, { name: file.name, path: relative.split(path.sep).join("/"), origin: "uploaded" });
                edits.push({ op: "add", type: file.type, title, data: { assetId }, ...placed(index) } as Edit);
              }
              const index = await ensureIndex(root);
              const boardId = chooseBoard(index, input.board);
              const current = await readBoard(root, boardId);
              // From where they were dropped, each in the nearest open space.
              const taken: { x: number; y: number; width: number; height: number }[] = [];
              for (const edit of edits) {
                if (!edit.position) continue;
                edit.position = openSpot(current.nodes, edit.position, edit.type, taken);
                taken.push({ ...edit.position, ...(RESIZABLE[edit.type] ?? { width: 340, height: 420 }) });
              }
              const prepared = await applyEdits(current, edits, () => Promise.reject(new Error("unused")));
              await writeDocuments(root, index, prepared.documents, prepared.tables);
              await writeBoard(root, boardId, prepared.board);
              return { boardId, added: prepared.added };
            });
            for (const file of files) if (file.uploaded) await rm(file.source, { force: true });
            watching.watch(root);
            return {
              text: [`Board ${boardId}: added ${added.length} node${added.length === 1 ? "" : "s"}.`, ...added.map((id, index) => `Added ${id} (${files[index]!.type} "${files[index]!.name}")`)].join("\n"),
              data: { board: boardId, added },
            };
          } catch (cause) {
            for (const file of copied) await rm(file, { recursive: true, force: true });
            throw cause;
          }
          } finally {
            for (const source of uploadedInputs) await rm(source, { force: true }).catch(() => {});
          }
        },
      }),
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
