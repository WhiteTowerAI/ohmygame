// The canvas: the old app's canvas files, in .ohmygame/canvas.
// `canvas edit` changes a board (edit.ts, store.ts), `canvas read` summarizes the canvas for agents, `canvas board`
// gives a frontend one board whole, and `canvas.changed` says when the files changed, whoever changed them.
// Running nodes is `canvas gen`, in the generate module.
import { randomUUID } from "node:crypto";
import { cp, copyFile, lstat, mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import type { CanvasBoardData, CanvasChangedEvent, CanvasEdge, CanvasNode } from "@omg/protocol";
import { defineEntry } from "../core/entry.ts";
import { mapConcurrent } from "../core/files.ts";
import { clearDimensionsCache, readMediaDimensions } from "./dimensions.ts";
import { applyEdits, NODE_TYPES, nodeExtent, openSpot, reverseEdits, sourceIds, type Edit, type Previous } from "./edit.ts";
import { type Asset, type BoardChange, CANVAS_FOLDER, changeBoards, chooseBoard, clearJobCache, ensureIndex, IO_CONCURRENCY, isActiveJobStatus, type JobReconcileContext, MAX_BOARDS, readAssets, readBoard, readIndex, readJobRecords, readJobs, readTable, registerAsset, removeTableFile, withCanvasLock, writeAssets, writeBoard, writeIndex, writeTables } from "./store.ts";
import { tableFromDelimited, tableText } from "./table.ts";
import { EngineError } from "../core/errors.ts";
import type { EngineModule } from "../core/module.ts";
import { assetKind, IMPORTED_MEDIA } from "../project/contents.ts";
import { insideProjectFile } from "../project/edit.ts";
import { chosenDesign } from "../project/paths.ts";
import { projectRoot } from "../project/module.ts";
import { DEFAULT_WATCH_IDLE_MS, type RootWatchHandle, type RootWatchRegistry, sharedWatch, watchKey } from "../project/watch.ts";
import { UPLOADS } from "../core/server.ts";
import { unzipFile } from "../core/zip.ts";
import { isWithinPath, relativePath } from "../core/relative.ts";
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

/** Resolves `file` inside `root` and stats it when it is a regular file there; undefined otherwise. */
async function statProjectFile(root: string, file: string) {
  const full = path.resolve(root, file);
  const relative = path.relative(root, full);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  const info = await stat(full).catch(() => undefined);
  return info?.isFile() ? { full, info } : undefined;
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
export async function readCanvas(root: string, boardId?: string, reconcile?: JobReconcileContext): Promise<CanvasBoardData> {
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
  const docPaths: string[] = [];
  const docSeen = new Set<string>();
  const filePaths: string[] = [];
  const fileSeen = new Set<string>();
  const tableIds: string[] = [];
  const tableSeen = new Set<string>();
  for (const node of data.board.nodes) {
    collect(node.data);
    if (node.type === "document" && typeof node.data.path === "string" && !docSeen.has(node.data.path)) {
      docSeen.add(node.data.path);
      docPaths.push(node.data.path);
    }
    if (node.type === "file" && typeof node.data.path === "string" && !fileSeen.has(node.data.path)) {
      fileSeen.add(node.data.path);
      filePaths.push(node.data.path);
    }
    if (node.type === "table" && typeof node.data.tableId === "string" && !tableSeen.has(node.data.tableId)) {
      tableSeen.add(node.data.tableId);
      tableIds.push(node.data.tableId);
    }
  }

  const assetIssues: string[] = [];
  const tableIssues: string[] = [];

  const [, mainDesign, , , , jobs] = await Promise.all([
    // Assets referenced by nodes on this board.
    wanted.size
      ? readAssets(root).then(
          async (registry) => {
            const entries = await mapConcurrent([...wanted], IO_CONCURRENCY, async (id) => {
              const asset = registry[id];
              if (!isObject(asset) || typeof asset.path !== "string") return undefined;
              const found = await statProjectFile(root, asset.path);
              const dimensions = found ? await readMediaDimensions(found.full, found.info) : undefined;
              return [
                id,
                {
                  path: asset.path,
                  name: typeof asset.name === "string" ? asset.name : path.basename(asset.path),
                  ...(found ? { bytes: found.info.size, mtimeMs: Math.trunc(found.info.mtimeMs) } : { missing: true as const }),
                  ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
                },
              ] as const;
            });
            for (const entry of entries) if (entry) data.assets[entry[0]] = entry[1];
          },
          (cause: Error) => {
            assetIssues.push(cause.message.replace(/(\S+)( can't be read)/, (_, file: string, rest: string) => relativePath(root, file) + rest));
          },
        )
      : Promise.resolve(),

    // Main game design document path.
    chosenDesign(root),

    // The board's document nodes read real project files directly by `data.path`.
    mapConcurrent(docPaths, IO_CONCURRENCY, async (docPath) => {
      const checked = await insideProjectFile(root, docPath, false).catch(() => undefined);
      if (!checked) {
        data.documents[docPath] = { missing: true };
        return;
      }
      const info = await lstat(checked.full).catch(() => undefined);
      if (!info || !info.isFile()) {
        data.documents[docPath] = { missing: true };
        return;
      }
      const markdown = await readFile(checked.full, "utf8").catch(() => undefined);
      data.documents[docPath] = markdown === undefined ? { missing: true } : markdown.length > MAX_DOCUMENT ? { markdown: `${markdown.slice(0, MAX_DOCUMENT)}\n\n…`, truncated: true } : { markdown };
    }),

    // What the board's file nodes show: a file's size, a folder's count of files, or that it's gone.
    mapConcurrent(filePaths, IO_CONCURRENCY, async (filePath) => {
      const full = path.resolve(root, filePath);
      const relative = path.relative(root, full);
      if (relative.startsWith("..") || path.isAbsolute(relative)) return;
      const info = await stat(full).catch(() => undefined);
      data.files[filePath] = !info
        ? { missing: true }
        : info.isDirectory()
          ? { items: (await readdir(full).catch(() => [] as string[])).filter((name) => !SKIP_IN_FOLDERS.has(name)).length }
          : { bytes: info.size, mtimeMs: Math.trunc(info.mtimeMs) };
    }),

    // The tables the board's table nodes show (.ohmygame/canvas/tables/<id>.json).
    mapConcurrent(tableIds, IO_CONCURRENCY, async (id) => {
      try {
        const table = await readTable(root, id);
        return { id, table };
      } catch (cause) {
        return { id, issue: (cause as Error).message };
      }
    }).then((loaded) => {
      for (const entry of loaded) {
        if ("issue" in entry && entry.issue) tableIssues.push(entry.issue);
        else if ("table" in entry && entry.table) data.tables[entry.id] = entry.table;
      }
    }),

    // Each node's latest generation on this board, and its versions (mtime/size cached in store.ts).
    readJobRecords(root, reconcile),
  ]);

  if (mainDesign) data.mainDocument = mainDesign;
  issues.push(...assetIssues, ...tableIssues);

  for (const job of jobs) {
    if (!isObject(job) || !isObject(job.context) || job.context.boardId !== chosen.id || typeof job.context.nodeId !== "string") continue;
    const node = job.context.nodeId;
    const at = typeof job.createdAt === "string" ? job.createdAt : "";
    const status = isActiveJobStatus(job.status) ? "running" : job.status === "succeeded" || job.status === "failed" || job.status === "cancelled" ? job.status : undefined;
    if (!status) continue;
    const by = job.by === "agent" ? ("agent" as const) : undefined;
    const made = status === "succeeded" && isObject(job.run) && Array.isArray(job.run.files) && isObject(job.run.files[0]) ? job.run.files[0].assetId : undefined;
    if (typeof made === "string") (data.versions[node] ??= []).push({ assetId: made, at, ...(by ? { by } : {}) });
    const known = data.runs[node];
    if (known && known.at >= at) continue;
    const cancellableJobId =
      status === "running" &&
      typeof job.jobId === "string" &&
      (!reconcile?.jobStatus || reconcile.jobStatus(job.jobId) === "running")
        ? job.jobId
        : undefined;
    data.runs[node] = {
      status,
      at,
      ...(status === "failed" && typeof job.error === "string" ? { error: job.error } : {}),
      ...(status === "failed" && typeof job.errorCode === "string" ? { errorCode: job.errorCode } : {}),
      ...(status === "failed" && isObject(job.errorMeta) ? { errorMeta: job.errorMeta as CanvasBoardData["runs"][string]["errorMeta"] } : {}),
      ...(cancellableJobId ? { jobId: cancellableJobId } : {}),
      ...(by ? { by } : {}),
    };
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
  if (node.type === "document") return `document ${String(data.path ?? "")}`;
  if (node.type === "table") return `table ${String(data.tableId)}`;
  if (node.type === "plugin") return String(data.node);
  const model = data.model as { provider: string; id: string } | undefined;
  return [model ? `${model.provider}/${model.id}` : "default model", excerpt(String(data.prompt ?? ""))].filter(Boolean).join(": ");
}

/** The canvas in brief, for working on it: per node its id, type, what it is about, its file and its last run. */
async function summarize(root: string, input: { board?: string; nodes?: string[] }, reconcile?: JobReconcileContext): Promise<string> {
  const index = await readIndex(root);
  if (!index) return "This project has no canvas yet. `omg canvas edit` makes one with the first node it adds, as `omg gen` does.";
  const only = input.board ?? (input.nodes ? chooseBoard(index) : undefined);
  if (only) chooseBoard(index, only);
  const selectedBoards = index.boards.filter((board) => !only || board.id === only);
  const [jobs, assets, boards] = await Promise.all([
    readJobs(root, reconcile),
    readAssets(root),
    mapConcurrent(selectedBoards, IO_CONCURRENCY, (entry) => readBoard(root, entry.id)),
  ]);
  const lines: string[] = [];
  for (const [boardIndex, entry] of selectedBoards.entries()) {
    const board = boards[boardIndex]!;
    const latest = new Map<string, (typeof jobs)[number]>();
    for (const job of jobs) if (job.context?.boardId === entry.id && !latest.has(job.context.nodeId)) latest.set(job.context.nodeId, job);
    const listed = input.nodes ? board.nodes.filter((node) => input.nodes!.includes(node.id)) : only ? board.nodes : board.nodes.slice(0, 120);
    lines.push(`Board ${entry.id} "${entry.name}": ${board.nodes.length} nodes`);
    const nodeLines = await mapConcurrent(listed, IO_CONCURRENCY, async (node) => {
      const made = (node.data as Json | undefined)?.assetId as string | undefined;
      const job = latest.get(node.id);
      const reads = sourceIds(node);
      const tableId = node.type === "table" && typeof (node.data as Record<string, unknown> | undefined)?.tableId === "string" ? ((node.data as Record<string, string>).tableId!) : undefined;
      const [table, assetExists] = await Promise.all([
        tableId ? readTable(root, tableId).catch(() => null) : Promise.resolve(undefined),
        made && assets[made] ? statProjectFile(root, assets[made].path).then(Boolean) : Promise.resolve(true),
      ]);
      const tableSummary = !tableId
        ? ""
        : table === null
          ? ` (.ohmygame/canvas/tables/${tableId}.json can't be read)`
          : !table
            ? " (its file is missing)"
            : ` "${table.title}" (${table.columns.length} column${table.columns.length === 1 ? "" : "s"} × ${table.rows.length} row${table.rows.length === 1 ? "" : "s"})`;
      const out: string[] = [
        [
          `- ${node.id} ${node.type}`,
          node.title ? ` "${node.title}"` : "",
          node.parentId ? ` in ${node.parentId}` : "",
          `: ${gist(node)}`,
          tableSummary,
          made ? ` → ${assets[made] ? `${assets[made].path}${assetExists ? "" : " (file missing)"}` : `asset ${made} (not recorded)`}` : "",
          isActiveJobStatus(job?.status) ? " [generating]" : job?.status === "failed" ? ` [last run failed: ${excerpt(job.error ?? "", 160)}]` : "",
          reads.length ? ` reads ${reads.join(", ")}` : "",
          ` @(${Math.round(Number(node.position?.x) || 0)},${Math.round(Number(node.position?.y) || 0)})`,
        ].join(""),
      ];
      if (input.nodes) out.push(`  ${JSON.stringify(node)}`);
      // Asked about, a table shows what it holds.
      if (input.nodes && table) out.push(...tableText(table).map((line) => `  ${line}`));
      return out;
    });
    for (const part of nodeLines) lines.push(...part);
    const missing = input.nodes?.filter((id) => !board.nodes.some((node) => node.id === id)) ?? [];
    if (missing.length) lines.push(`Not on this board: ${missing.join(", ")}`);
    else if (listed.length < board.nodes.length && !input.nodes) lines.push(`- … ${board.nodes.length - listed.length} more; \`omg canvas read --board ${entry.id}\` lists them all`);
  }
  if (!only && index.tables?.length) lines.push(`Tables: ${index.tables.map((table) => `${table.id} "${table.title}" (.ohmygame/canvas/tables/${table.id}.json)`).join("; ")}`);
  return lines.join("\n");
}

const EDITS_HELP = [
  "Change a board with a list of edits, applied together: all of them or, when one fails, none. Makes the canvas when there is none. Says the ids of the nodes it added; with --json, also the edits that undo it (data.undo, none when nothing changed), which give back the ones that redo it. Edits don't generate: `omg canvas gen <node>` does.",
  "- add: a node of a type (text, image, video, audio, model-3d, animate-3d, asset, file, document, table, group, plugin) with optional caller-chosen id (letters, digits, _ and -), title, description, parentId, position {x, y}, width/height, and data; pass your own ids to `add` and `connect` (or `group`) in one batch, and omit `position` for automatic left-to-right column layout from upstream sources. text: data.text. image, video, audio, model-3d: data.prompt, data.model {provider, id} (as `omg models` names it, split at the first /) and data.params (aspectRatio, resolution; duration for video); image/model-3d data.images and video data.references accept `{type: \"library\", path}` for project files. asset, file and document: path, a project file (document nodes reference Markdown files such as docs/design.md). table: title, columns and rows as the table edit takes them. group: title.",
  "- update: id and any of title, description, position {x, y}, width/height (text, document, table and group only; null resets), parentId (null unparents), or data as a JSON Merge Patch object (objects merge, null removes a key, lists are replaced).",
  "- remove: id of a node, removing what other nodes read from it; what was in a removed group stays.",
  "- table: id (a table node) and any of title, columns, rows (.ohmygame/canvas/tables/<id>.json). columns: titles, or {id, title, type: text|number|boolean} (an id keeps that column and its cells). rows: lists of cells in column order, or {id, cells by column id}; they replace all the rows. csv: a CSV's or TSV's text in their place, its first row the column titles. `omg canvas read --nodes <id>` shows a table's cells; `--json` on canvas board gives its ids.",
  "- group: ids, name, and optional id; a new group sized around them. connect / disconnect: from and to: node `to` reads node `from`, as its prompt text, a reference picture or a source model.",
  "- restore: what data.undo holds (whole nodes, ids to remove, the nodes' order, lines and tables as they were); send it back as it came.",
].join("\n");

const PositionSchema = Type.Object({ x: Type.Number(), y: Type.Number() }, { description: "Canvas coordinates {x, y}" });
const NodeIdSchema = Type.String({ minLength: 1, maxLength: 100 });
const NodeDataSchema = Type.Record(Type.String(), Type.Unknown(), { description: "Node data object" });
const EditOpSchema = Type.Union([
  Type.Object(
    {
      op: Type.Literal("add"),
      type: Type.Union(NODE_TYPES.map((type) => Type.Literal(type))),
      id: Type.Optional(NodeIdSchema),
      title: Type.Optional(Type.String()),
      description: Type.Optional(Type.String()),
      position: Type.Optional(PositionSchema),
      width: Type.Optional(Type.Number()),
      height: Type.Optional(Type.Number()),
      parentId: Type.Optional(NodeIdSchema),
      path: Type.Optional(Type.String()),
      data: Type.Optional(NodeDataSchema),
      columns: Type.Optional(Type.Array(Type.Unknown())),
      rows: Type.Optional(Type.Array(Type.Unknown())),
    },
    { additionalProperties: true },
  ),
  Type.Object(
    {
      op: Type.Literal("update"),
      id: NodeIdSchema,
      title: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      description: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      position: Type.Optional(PositionSchema),
      width: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
      height: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
      parentId: Type.Optional(Type.Union([NodeIdSchema, Type.Null()])),
      data: Type.Optional(NodeDataSchema),
    },
    { additionalProperties: true },
  ),
  Type.Object({ op: Type.Literal("remove"), id: NodeIdSchema }, { additionalProperties: true }),
  Type.Object(
    {
      op: Type.Literal("group"),
      ids: Type.Array(NodeIdSchema, { minItems: 1 }),
      name: Type.String(),
      id: Type.Optional(NodeIdSchema),
    },
    { additionalProperties: true },
  ),
  Type.Object(
    {
      op: Type.Literal("connect"),
      from: NodeIdSchema,
      to: NodeIdSchema,
      input: Type.Optional(Type.String()),
    },
    { additionalProperties: true },
  ),
  Type.Object({ op: Type.Literal("disconnect"), from: NodeIdSchema, to: NodeIdSchema }, { additionalProperties: true }),
  Type.Object(
    {
      op: Type.Literal("table"),
      id: NodeIdSchema,
      title: Type.Optional(Type.String()),
      columns: Type.Optional(Type.Array(Type.Unknown())),
      rows: Type.Optional(Type.Array(Type.Unknown())),
      csv: Type.Optional(Type.String()),
    },
    { additionalProperties: true },
  ),
  Type.Object(
    {
      op: Type.Literal("restore"),
      nodes: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
      expected: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      remove: Type.Optional(Type.Array(NodeIdSchema)),
      order: Type.Optional(Type.Array(NodeIdSchema)),
      edges: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
      tables: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
    },
    { additionalProperties: true },
  ),
]);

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

interface WatchedCanvas {
  root: string;
  handle: RootWatchHandle;
  used: number;
  idleTimer?: NodeJS.Timeout;
}

/** Watches projects' canvas files through the shared project watcher registry and releases idle watches. */
export class CanvasWatch {
  readonly #watchers = new Map<string, WatchedCanvas>();
  readonly #pending = new Map<string, { timer: NodeJS.Timeout; boards: Set<string>; other: boolean }>();
  readonly #publish: (data: CanvasChangedEvent) => void;
  readonly #log: (message: string) => void;
  readonly #registry: RootWatchRegistry;
  readonly #idleMs: number;

  constructor(
    publish: (data: CanvasChangedEvent) => void,
    log: (message: string) => void,
    options: { registry?: RootWatchRegistry; idleMs?: number } = {},
  ) {
    this.#publish = publish;
    this.#log = log;
    this.#registry = options.registry ?? sharedWatch;
    this.#idleMs = options.idleMs ?? DEFAULT_WATCH_IDLE_MS;
  }

  /** Starts watching `root` if it isn't yet; the least recently read project stops beyond MAX_WATCHED. */
  watch(root: string): void {
    const key = watchKey(root);
    const known = this.#watchers.get(key);
    if (known) {
      known.used = Date.now();
      return;
    }
    const edited = editedSince(root);
    let handle: RootWatchHandle;
    try {
      // Shares the canonical project watcher with ProjectWatch and Previews so one project opens at most one OS watcher.
      // OhMyGame writes `<file>.<uuid>.tmp` and renames it, which reports the file itself.
      handle = this.#registry.acquire(root, {
        onEvent: (event, name) => {
          if (CANVAS_FILES.test(name) && !name.endsWith(".tmp") && edited(event, name)) this.#changed(key, root, name);
        },
        onError: () => this.#forget(key),
      });
    } catch (cause) {
      this.#log(`canvas: can't watch ${root}: ${cause instanceof Error ? cause.message : String(cause)}`);
      return;
    }
    const entry: WatchedCanvas = { root, handle, used: Date.now() };
    this.#watchers.set(key, entry);
    this.#armIdle(key, entry);
    if (this.#watchers.size > MAX_WATCHED) {
      const oldest = [...this.#watchers.entries()].sort((a, b) => a[1].used - b[1].used)[0]![0];
      this.#forget(oldest);
    }
  }

  #armIdle(key: string, entry: WatchedCanvas): void {
    if (this.#idleMs <= 0) return;
    const remaining = this.#idleMs - (Date.now() - entry.used);
    if (remaining <= 0) {
      this.#forget(key);
      return;
    }
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (this.#watchers.get(key) !== entry) return;
      entry.idleTimer = undefined;
      this.#armIdle(key, entry);
    }, remaining);
    entry.idleTimer.unref();
  }

  #changed(key: string, root: string, name: string): void {
    const known = this.#watchers.get(key);
    if (known) known.used = Date.now();
    const board = /^\.ohmygame[\\/]canvas[\\/]boards[\\/]([\w-]+)\.json$/.exec(name)?.[1];
    const pending = this.#pending.get(key) ?? { timer: undefined as unknown as NodeJS.Timeout, boards: new Set<string>(), other: false };
    if (board) pending.boards.add(board);
    else pending.other = true;
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      this.#pending.delete(key);
      // One board's file alone: say which. Anything else (the index, jobs, the registry) may concern any board.
      if (!pending.other && pending.boards.size === 1) this.#publish({ project: root, board: [...pending.boards][0]! });
      else this.#publish({ project: root });
    }, SETTLE_MS);
    this.#pending.set(key, pending);
  }

  /** Stops watching `root`: its folder is about to move (Windows won't move a watched folder). */
  release(root: string): void {
    const key = watchKey(root);
    if (this.#watchers.has(key)) this.#forget(key);
  }

  #forget(key: string): void {
    const known = this.#watchers.get(key);
    if (!known) return;
    this.#watchers.delete(key);
    clearTimeout(known.idleTimer);
    known.handle.release();
    clearTimeout(this.#pending.get(key)?.timer);
    this.#pending.delete(key);
  }

  close(): void {
    for (const key of this.#watchers.keys()) this.#forget(key);
  }
}

export function canvasModule(): EngineModule {
  return ({ home, catalog, publish, log, onRelease, jobStatus }) => {
    const watching = new CanvasWatch((data) => publish("canvas.changed", data), log);
    // Watched again at the new folder when its canvas is next read.
    onRelease((root) => {
      watching.release(root);
      clearJobCache(root);
      clearDimensionsCache(root);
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
          return { text: await summarize(root, input, { home, jobStatus }) };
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
          edits: Type.Array(EditOpSchema, { minItems: 1, maxItems: 1000, description: "The edits, as JSON" }),
        }),
        async run(input, call) {
          const root = await projectRoot(call.cwd ?? process.cwd());
          const { boardId, added, board, undo } = await withCanvasLock(root, async () => {
            const index = await ensureIndex(root);
            const boardId = chooseBoard(index, input.board);
            const before = await readBoard(root, boardId);
            // Stage new asset registrations in memory until every edit and `boardIssue` passes so invalid batches never mutate `.ohmygame/assets.json`.
            const existingAssets = await readAssets(root);
            const stagedAssets: Record<string, Asset> = structuredClone(existingAssets);
            let assetsChanged = false;
            const media = async (file: string) => {
              const full = path.resolve(root, file);
              const relative = path.relative(root, full);
              if (relative.startsWith("..") || path.isAbsolute(relative)) throw new EngineError("invalid_input", `${file} is outside the project`);
              if (!(await lstat(full).catch(() => undefined))?.isFile()) throw new EngineError("invalid_input", `No file ${file} in the project`);
              const mediaType = assetKind(full);
              if (!mediaType) throw new EngineError("invalid_input", `${file} isn't a picture, video, sound or 3D model`);
              const normalizedPath = relative.split(path.sep).join("/");
              const known = Object.entries(stagedAssets).find(([, recorded]) => recorded.path === normalizedPath);
              const assetId = known?.[0] ?? randomUUID();
              if (known) {
                const origin = known[1].origin && known[1].origin !== "unknown" ? known[1].origin : "workspace";
                if (known[1].origin !== origin) {
                  stagedAssets[assetId] = { ...known[1], origin };
                  assetsChanged = true;
                }
              } else {
                stagedAssets[assetId] = { name: [...path.basename(full)].slice(0, 200).join(""), path: normalizedPath, origin: "workspace" };
                assetsChanged = true;
              }
              return { assetId, mediaType };
            };
            const prepared = await applyEdits(before, input.edits as Edit[], media, (id) => readTable(root, id));
            // What the change rewrites, as it is now, to set it back (and roll back on write error).
            const previous: Previous = { tables: [] };
            const previousTableById = new Map<string, (typeof prepared.tables)[number] | undefined>();
            for (const table of prepared.tables) {
              const was = await readTable(root, table.id);
              previousTableById.set(table.id, was);
              if (was) previous.tables.push(was);
            }
            const indexSnapshot = structuredClone(index);
            let wroteAssets = false;
            let wroteTables = false;
            try {
              if (assetsChanged) {
                await writeAssets(root, stagedAssets);
                wroteAssets = true;
              }
              if (prepared.tables.length) {
                await writeTables(root, index, prepared.tables);
                wroteTables = true;
              }
              await writeBoard(root, boardId, prepared.board);
            } catch (writeCause) {
              // Best-effort rollback so a partial multi-file I/O failure leaves tables, index, and assets consistent with the board.
              if (wroteTables) {
                if (previous.tables.length) await writeTables(root, indexSnapshot, previous.tables).catch(() => {});
                for (const table of prepared.tables) {
                  if (!previousTableById.get(table.id)) await removeTableFile(root, table.id).catch(() => {});
                }
                await writeIndex(root, indexSnapshot).catch(() => {});
              }
              if (wroteAssets) await writeAssets(root, existingAssets).catch(() => {});
              throw writeCause;
            }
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
        description: `One change a call. --add makes a board with that name (creates the first named board when there is no canvas yet; a canvas holds up to ${MAX_BOARDS}). The others change the board --board names: --rename names it (--board may be omitted when only one board exists), --move up or down moves it in the list, --remove deletes it and its nodes; the canvas keeps at least one board, and documents, tables and files stay.`,
        risk: "write",
        scope: "project",
        input: Type.Object({
          add: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: "Make a board with this name" })),
          board: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "The board to rename, move or remove (optional for --rename when only one board exists)" })),
          rename: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: "Its new name" })),
          move: Type.Optional(Type.Union([Type.Literal("up"), Type.Literal("down")], { description: "Move it up or down the list" })),
          remove: Type.Optional(Type.Boolean({ description: "Delete it" })),
        }),
        async run(input, call) {
          const root = await projectRoot(call.cwd ?? process.cwd());
          const asked = [input.add !== undefined, input.rename !== undefined, input.move !== undefined, input.remove === true].filter(Boolean).length;
          if (asked !== 1) throw new EngineError("invalid_input", "Give one of --add, --rename, --move or --remove.");
          if (input.add !== undefined && input.board) throw new EngineError("invalid_input", "--add makes a new board: leave out --board.");
          if (input.add === undefined && input.rename === undefined && !input.board)
            throw new EngineError("invalid_input", "Say which board with --board.", { next: "omg canvas read" });
          const { board: id, index, before, change } = await withCanvasLock(root, async () => {
            const currentIndex = await readIndex(root);
            let targetBoard = input.board;
            if (input.rename !== undefined && !targetBoard) {
              if (!currentIndex) throw new EngineError("not_found", "This project has no canvas yet.", { next: "omg canvas edit" });
              if (currentIndex.boards.length !== 1) throw new EngineError("invalid_input", "Say which board with --board.", { next: "omg canvas read" });
              targetBoard = currentIndex.boards[0]!.id;
            }
            const change: BoardChange =
              input.add !== undefined
                ? { add: input.add }
                : input.rename !== undefined
                  ? { board: targetBoard!, rename: input.rename }
                  : input.move
                    ? { board: targetBoard!, move: input.move }
                    : { board: targetBoard!, remove: true };
            const before = currentIndex?.boards.find((option) => option.id === targetBoard)?.name;
            const result = await changeBoards(root, change);
            return { ...result, before, change };
          });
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
        name: "canvas_board_copy",
        command: ["canvas", "copy-board"],
        summary: "Copy a canvas board and its referenced files to another project",
        description: "Copies a board (its nodes, groups, edges, layout, generation settings, and asset references) into another project as a new independent board. Local files, folders, documents, and registered assets referenced by the board are copied keeping their relative directory structure. Existing boards, documents, and files in the target project are preserved (collisions are skipped and reported). Missing source files are reported.",
        risk: "write",
        scope: "project",
        input: Type.Object({
          board: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "The source board id (optional when only one board exists)" })),
          target: Type.String({ minLength: 1, description: "Target project folder path" }),
          name: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: "Name for the copied board in the target project" })),
        }),
        async run(input, call) {
          const sourceRoot = await projectRoot(call.cwd ?? process.cwd());
          const targetRoot = await projectRoot(input.target);
          if (path.resolve(sourceRoot) === path.resolve(targetRoot)) {
            throw new EngineError("invalid_input", "Choose a different target project than the source project.");
          }
          const snapshot = await withCanvasLock(sourceRoot, async () => {
            const index = await readIndex(sourceRoot);
            if (!index || !index.boards.length) throw new EngineError("not_found", "This project has no canvas yet.", { next: "omg canvas edit" });
            const chosenId = input.board ?? (index.boards.length === 1 ? index.boards[0]!.id : undefined);
            if (!chosenId) throw new EngineError("invalid_input", "Say which board with --board.", { next: "omg canvas read" });
            const entry = index.boards.find((option) => option.id === chosenId);
            if (!entry) throw new EngineError("not_found", `The canvas has no board ${chosenId}; its boards: ${index.boards.map((option) => option.id).join(", ") || "none"}.`);
            const board = await readBoard(sourceRoot, chosenId);
            if (!board) throw new EngineError("not_found", `Board ${chosenId} has no file yet.`);
            const assets = await readAssets(sourceRoot);
            return { entry, board, assets };
          });

          const referencedAssets = new Set<string>();
          const collectAssets = (value: unknown): void => {
            if (Array.isArray(value)) value.forEach(collectAssets);
            else if (isObject(value)) {
              if (typeof value.assetId === "string") referencedAssets.add(value.assetId);
              for (const [key, inner] of Object.entries(value)) if (key !== "assetId") collectAssets(inner);
            }
          };
          const relPaths = new Set<string>();
          for (const node of snapshot.board.nodes) {
            collectAssets(node.data);
            if ((node.type === "document" || node.type === "file" || node.type === "folder") && typeof node.data?.path === "string" && node.data.path.trim()) {
              relPaths.add(node.data.path.trim().replace(/\\/g, "/"));
            }
          }
          for (const id of referencedAssets) {
            const asset = snapshot.assets[id];
            if (asset && typeof asset.path === "string" && asset.path.trim()) {
              relPaths.add(asset.path.trim().replace(/\\/g, "/"));
            }
          }

          const result = await withCanvasLock(targetRoot, async () => {
            const currentIndex = (await readIndex(targetRoot)) ?? { version: 1 as const, boards: [] };
            if (currentIndex.boards.length >= MAX_BOARDS) {
              throw new EngineError("conflict", `The target project already has ${MAX_BOARDS} boards.`);
            }
            const newBoardId = randomUUID();
            const boardName = input.name?.trim() || snapshot.entry.name;
            const warnings: string[] = [];
            if (currentIndex.boards.some((option) => option.name === boardName)) {
              warnings.push(`Target project already has a board named "${boardName}".`);
            }
            const copied: string[] = [];
            const skipped: string[] = [];
            const missing: string[] = [];
            for (const rel of relPaths) {
              const sourceFull = path.resolve(sourceRoot, rel);
              const targetFull = path.resolve(targetRoot, rel);
              if (!isWithinPath(sourceRoot, sourceFull) || !isWithinPath(targetRoot, targetFull)) {
                warnings.push(`Skipped path outside project: ${rel}`);
                continue;
              }
              const info = await lstat(sourceFull).catch(() => undefined);
              if (!info) {
                missing.push(rel);
                continue;
              }
              if (info.isSymbolicLink()) {
                warnings.push(`Skipped symbolic link: ${rel}`);
                continue;
              }
              const exists = await lstat(targetFull).catch(() => undefined);
              if (exists) {
                skipped.push(rel);
                continue;
              }
              await mkdir(path.dirname(targetFull), { recursive: true });
              if (info.isDirectory()) await cp(sourceFull, targetFull, { recursive: true });
              else await copyFile(sourceFull, targetFull);
              copied.push(rel);
            }
            const targetAssets = await readAssets(targetRoot);
            let assetsChanged = false;
            for (const id of referencedAssets) {
              const asset = snapshot.assets[id];
              if (!asset || targetAssets[id]) continue;
              targetAssets[id] = asset;
              assetsChanged = true;
            }
            if (assetsChanged) await writeAssets(targetRoot, targetAssets);
            await writeBoard(targetRoot, newBoardId, snapshot.board);
            const nextIndex = { ...currentIndex, boards: [...currentIndex.boards, { id: newBoardId, name: boardName }] };
            await writeIndex(targetRoot, nextIndex);
            return { board: newBoardId, name: boardName, boards: nextIndex.boards, copied, skipped, missing, warnings };
          });
          watching.watch(targetRoot);
          const summary = [
            `Copied board "${result.name}" to ${targetRoot} as ${result.board}.`,
            result.copied.length ? `Copied ${result.copied.length} referenced path(s).` : "",
            result.skipped.length ? `Skipped ${result.skipped.length} existing path(s): ${result.skipped.join(", ")}.` : "",
            result.missing.length ? `Missing ${result.missing.length} source path(s): ${result.missing.join(", ")}.` : "",
            ...result.warnings,
          ].filter(Boolean);
          return { text: summary.join("\n"), data: { ...result, target: targetRoot } };
        },
      }),
      defineEntry({
        name: "canvas_import",
        command: ["canvas", "import"],
        summary: "Put files on a canvas board: pictures, videos, sounds and 3D models as their nodes, Markdown and text as documents, CSV and TSV as tables, anything else and folders as file nodes",
        description: `Copies each file into the project's ${IMPORTED_MEDIA}/ (Markdown/text goes into docs/; one already in the project stays where it is) and adds a node showing it, in rows from --x/--y or beside the other nodes; a .md or .txt file becomes a document node referencing its project path, a .csv or .tsv a table (its first row the column titles), any other file or a folder a file node (copied into .ohmygame/media/files/ unless it is in the project already). Running a media node later makes a new version of it. All the files come in, or none.`,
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
              const realSource = info ? await realpath(source).catch(() => undefined) : undefined;
              const inProject = !uploaded && Boolean(realSource) && isWithinPath(root, realSource!);
              // A page's folder comes packed, its name ending in /.
              const packed = uploaded && (input.names?.[index] ?? "").endsWith("/");
              if (info?.isDirectory() && !uploaded) {
                if (!inProject) {
                  const { files, bytes } = await folderSize(source);
                  if (files > MAX_FOLDER_FILES) throw new EngineError("invalid_input", `${name} has more than ${MAX_FOLDER_FILES} files; put fewer on the canvas at once.`);
                  if (bytes > MAX_IMPORT_BYTES) throw new EngineError("invalid_input", `${name} is larger than ${MAX_IMPORT_BYTES / 1024 ** 2} MB.`);
                }
                return { source, realSource, inProject, uploaded, name, type: "folder", packed: false };
              }
              if (!info?.isFile()) throw new EngineError("invalid_input", `There is no file ${uploaded ? name : given}.`);
              if (packed) return { source, realSource, inProject: false, uploaded, name: name.replace(/\/+$/, "") || "folder", type: "folder", packed: true };
              const extension = path.extname(name).toLowerCase();
              const type = IMPORT_TYPES[assetKind(name) ?? ""] ?? (TEXT_FILES.has(extension) ? "document" : TABLE_FILES[extension] ? "table" : "file");
              if ((type === "document" || type === "table") && info.size > MAX_DOCUMENT_BYTES) throw new EngineError("invalid_input", `${name} is larger than 1 MB, too large for a ${type}.`);
              if (!inProject && info.size > MAX_IMPORT_BYTES) throw new EngineError("invalid_input", `${name} is larger than ${MAX_IMPORT_BYTES / 1024 ** 2} MB.`);
              return { source, realSource, inProject, uploaded, name, type, packed: false };
            }),
          );
          const placed = (index: number) =>
            input.x === undefined || input.y === undefined ? {} : { position: { x: Math.round(input.x + (index % 3) * IMPORT_STEP.x), y: Math.round(input.y + Math.floor(index / 3) * IMPORT_STEP.y) } };
          const copied: string[] = [];
          try {
            const { boardId, added } = await withCanvasLock(root, async () => {
              const edits: Edit[] = [];
              const pendingAssets: { editIndex: number; name: string; path: string }[] = [];
              for (const [index, file] of files.entries()) {
                const title = file.name.replace(/\.[^.]+$/, "").slice(0, 200) || file.name;
                let relative = file.inProject && file.realSource ? path.relative(root, file.realSource) : undefined;
                if (file.type === "document") {
                  const valid = relative ? await insideProjectFile(root, relative, false).catch(() => undefined) : undefined;
                  const direct = valid && (await lstat(valid.full).catch(() => undefined))?.isFile() ? valid.relative : undefined;
                  if (!direct) {
                    const target = await freeName(path.join(root, "docs"), file.name);
                    await mkdir(path.dirname(target), { recursive: true });
                    copied.push(target);
                    await copyFile(file.source, target);
                    relative = path.relative(root, target);
                  } else {
                    relative = direct;
                  }
                  edits.push({ op: "add", type: "document", path: relative.split(path.sep).join("/"), ...placed(index) } as Edit);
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
                if (file.type === "file" || file.type === "folder") {
                  if (!relative) {
                    const target = await freeName(path.join(root, IMPORTED_FILES), file.name, file.type === "folder");
                    await mkdir(path.dirname(target), { recursive: true });
                    copied.push(target);
                    if (file.packed)
                      await unzipFile(file.source, target, { maxFiles: MAX_FOLDER_FILES, maxBytes: MAX_IMPORT_BYTES }, call.signal).catch((cause: Error) => {
                        if (cause instanceof EngineError) throw cause;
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
                pendingAssets.push({ editIndex: edits.length, name: file.name, path: relative.split(path.sep).join("/") });
                edits.push({ op: "add", type: file.type, title, data: {}, ...placed(index) } as Edit);
              }
              const index = await ensureIndex(root);
              const boardId = chooseBoard(index, input.board);
              const current = await readBoard(root, boardId);
              // From where they were dropped, each in the nearest open space.
              const taken: { x: number; y: number; width: number; height: number }[] = [];
              for (const edit of edits) {
                if (!edit.position) continue;
                edit.position = openSpot(current.nodes, edit.position, edit.type, taken);
                taken.push({ ...edit.position, ...nodeExtent({ type: edit.type }) });
              }
              const prepared = await applyEdits(current, edits, () => Promise.reject(new Error("unused")));
              for (const entry of pendingAssets) {
                const assetId = await registerAsset(root, { name: entry.name, path: entry.path, origin: "uploaded" });
                const nodeId = prepared.added[entry.editIndex]!;
                const node = prepared.board.nodes.find((candidate) => candidate.id === nodeId);
                if (node) node.data = { ...node.data, assetId };
              }
              await writeTables(root, index, prepared.tables);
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
          const data = await readCanvas(root, input.board, { home, jobStatus });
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
