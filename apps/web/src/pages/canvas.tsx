// The project's canvas: OhMyGame's boards drawn with React Flow. Everything it
// shows comes from `canvas_board` and is read again on `canvas.changed`; every change goes through the same
// entries agents use (`canvas edit`, `canvas gen`), so the agent and the person see each other's work.
import "@xyflow/react/dist/base.css";
import type { EngineClient } from "@omg/client";
import type { CanvasBoardData, CanvasChangedEvent, CanvasNode, JobFinishedEvent, ProjectChangedEvent } from "@omg/protocol";
import { Background, BackgroundVariant, BaseEdge, type Connection, type Edge, EdgeLabelRenderer, type EdgeProps, getBezierPath, NodeToolbar, Panel, Position, ReactFlow, ReactFlowProvider, useEdgesState, useNodesState, useNodesInitialized, useReactFlow, useNodesStore, useViewport, useViewportStore, type Viewport } from "@xyflow/react";
import { createContext, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { handlePasteFiles } from "../clipboard.ts";
import { useFileDrop } from "../file-drop.ts";
import { fileOfUrl, fileUrl, onNewEvents, upload } from "../engine.ts";
import { t } from "../i18n.ts";
import { Box, ChevronDown, Clipboard, Columns2, Copy, Download, FileText, Film, Hand, type IconComponent, Image, Layers3, Maximize, Minus, MousePointer2, Music2, Pencil, Play, Plus, Redo2, Scissors, Skill, Trash2, Type, Undo2, Upload, WandSparkles, WindowFrame } from "../icons.ts";
import { download } from "../download.ts";
import { shortcut } from "../command-menu.tsx";
import { Button, Dialog, DropdownMenu, Input, MenuAtPoint, type MenuEntry, Spinner, useConfirm } from "../ui/index.ts";
import { BoardMenu, boardName, NameDialog } from "./canvas-boards.tsx";
import { Actions, DocumentNode, FileNode, GEN_MEDIA, GroupNode, mediaKind, mediaKindOfPath, type MediaModel, type MediaModelList, MediaNode, type NodeInputs, type NodeMediaInput, OtherNode, type PortMenu, type Shown, TextNode, WIDTH } from "./canvas-nodes.tsx";
import { planDragEdits } from "./canvas-drag.ts";
import { TableNode } from "./canvas-table.tsx";
import { filesInEntry } from "../pick.ts";
import { zipFiles } from "../zip.ts";
import { pathName } from "../paths.ts";
import { intoProject, MediaPicker, type Picked } from "./media-picker.tsx";
import { runTool, useMediaTools } from "../media-tools.ts";
import { mediaModelName } from "../providers/icons.ts";
import { documentTitle, isMarkdownFile, sortMarkdownPaths } from "./design.tsx";
import type { ProjectFile } from "./project.tsx";

/** What "From assets" puts on the board at once, as many as canvas import takes. */
const MAX_PICKED = 20;

/** What `models` says about one kind. */
interface Listed {
  name: string;
  label?: string;
  node: { provider: string; id: string };
  settings: MediaModel["settings"];
  maxImages?: number;
  maxVideos?: number;
  maxAudios?: number;
  default?: boolean;
}

/** The nodes a node reads (its prompt text, pictures, source model, plugin inputs), each once. */
function reads(node: CanvasNode): string[] {
  const data = node.data as Record<string, unknown>;
  const list = (value: unknown) => (Array.isArray(value) ? value : []);
  const inputs = node.type === "plugin" && data.inputs && typeof data.inputs === "object" ? Object.values(data.inputs).flatMap(list) : [];
  const references = [...list(data.images), ...list(data.references), data.promptSource, data.source, ...inputs] as { type?: string; nodeId?: unknown }[];
  return [...new Set(references.flatMap((reference) => (reference?.type === "node" && typeof reference.nodeId === "string" ? [reference.nodeId] : [])))];
}

/** Space held over the canvas pans it, as in OhMyGame and most canvases; not while typing. */
function useSpacePan(target: React.RefObject<HTMLElement | null>): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    const typing = (element: EventTarget | null) => element instanceof HTMLElement && (element.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName));
    const down = (event: KeyboardEvent) => {
      if (event.code !== "Space" || event.repeat || typing(event.target) || !target.current?.matches(":hover")) return;
      event.preventDefault();
      setHeld(true);
    };
    const up = (event: KeyboardEvent) => event.code === "Space" && setHeld(false);
    const leave = () => setHeld(false);
    addEventListener("keydown", down);
    addEventListener("keyup", up);
    addEventListener("blur", leave);
    return () => {
      removeEventListener("keydown", down);
      removeEventListener("keyup", up);
      removeEventListener("blur", leave);
    };
  }, [target]);
  return held;
}

/** `data` with each node it reads (`{ type: "node", nodeId }`) as `to` says: another id, or left out. */
function readsOn(data: CanvasNode["data"], to: (id: string) => string | undefined): CanvasNode["data"] {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk).filter((item) => item !== undefined);
    if (!value || typeof value !== "object") return value;
    const fields = value as Record<string, unknown>;
    if (fields.type === "node" && typeof fields.nodeId === "string") {
      const id = to(fields.nodeId);
      return id ? { ...fields, nodeId: id } : undefined;
    }
    return Object.fromEntries(Object.entries(fields).flatMap(([key, item]) => {
      const next = walk(item);
      return next === undefined ? [] : [[key, next]];
    }));
  };
  return walk(data) as CanvasNode["data"];
}

/** The lines a board shows, as OhMyGame draws them: what each node reads, and the board's own lines. */
function lines(board: CanvasBoardData["board"], before: Edge[] = []): Edge[] {
  if (!board) return [];
  const kept = new Map(before.map((edge) => [edge.id, edge]));
  const ids = new Set(board.nodes.map((node) => node.id));
  const read = board.nodes.flatMap((node) => reads(node).filter((source) => ids.has(source)).map((source) => ({ id: `reads:${node.id}:${source}`, source, target: node.id })));
  const seen = new Set(read.map((edge) => `${edge.source}\0${edge.target}`));
  const drawn = board.edges
    .filter((edge) => ids.has(edge.source) && ids.has(edge.target) && !seen.has(`${edge.source}\0${edge.target}`))
    .map((edge) => ({ id: edge.id, source: edge.source, target: edge.target }));
  return [...read, ...drawn].map((edge) => ({ ...edge, selected: kept.get(edge.id)?.selected ?? false }));
}


/** A file dropped or uploaded, a folder dropped, or a file on this computer by its path (one picked from a project). */
type Dropped = File | { folder: string; entry: FileSystemDirectoryEntry } | { path: string };

const kind = (node: CanvasNode, filePath?: string) => (mediaKind(node, filePath) ? "media" : node.type === "text" || node.type === "group" || node.type === "document" || node.type === "table" || node.type === "file" ? node.type : "other");
/** What Add, a double-click on the board and a node's ports make, as the old app's, without its 3D animation or plugin nodes. */
type AddType = "text" | "document" | "table" | "image" | "video" | "audio" | "model-3d" | "group";
const ADDABLE: { type: AddType; icon: IconComponent; label: string }[] = [
  { type: "text", icon: Type, label: "canvas.kind.text" },
  { type: "document", icon: FileText, label: "canvas.kind.document" },
  { type: "table", icon: Columns2, label: "canvas.kind.table" },
  { type: "image", icon: Image, label: "canvas.kind.image" },
  { type: "video", icon: Film, label: "canvas.kind.video" },
  { type: "audio", icon: Music2, label: "canvas.kind.audio" },
  { type: "model-3d", icon: Box, label: "canvas.kind.model" },
  { type: "group", icon: WindowFrame, label: "canvas.group" },
];
/** Whether a `to` node can read a node of type `from` (an asset by its media), as the engine's `connect` allows (`readsAs`). */
function canRead(from: string, to: string): boolean {
  const text = from === "text" || from === "document";
  const image = from === "image";
  const model = from === "model" || from === "model-3d" || from === "animate-3d";
  if (to === "text" || to === "document") return text || image;
  if (text && ["image", "video", "audio", "model-3d"].includes(to)) return true;
  if (to === "image") return image;
  if (to === "model-3d") return image || model;
  if (to === "video") return image || from === "video" || from === "audio";
  return false;
}
const readType = (node: CanvasNode, filePath?: string) => mediaKind(node, filePath) ?? node.type;

/** Sizes of the nodes people size, when the board doesn't say (the engine's RESIZABLE). */
const SIZED: Record<string, { width: number; height: number }> = { text: { width: WIDTH, height: 120 }, group: { width: 480, height: 320 }, document: { width: 320, height: 360 }, table: { width: 640, height: 360 } };

/** Nodes copied on a canvas, pasted on any board of the same project (their files are that project's). */
let copied: { root: string; nodes: CanvasNode[]; fresh?: boolean } | undefined;
/** A document's or a table's copy would share what it holds; those aren't copied. Groups copy with their children. */
const copyable = (node: CanvasNode) => !["document", "table"].includes(node.type);

/** Grouped nodes share a group, or none, before they are grouped. */
const groupable = (chosen: Shown[]) => chosen.length > 1 && chosen.every((node) => node.parentId === chosen[0]!.parentId && !chosen.some((other) => other.id === node.parentId));

/** Orders nodes so parent groups always precede their children (required by React Flow), keeping relative order when already valid. */
function orderParentsFirst(list: CanvasNode[]): CanvasNode[] {
  const positions = new Map(list.map((node, index) => [node.id, index]));
  const needsOrder = list.some((node, index) => node.parentId !== undefined && (positions.get(node.parentId) ?? -1) > index);
  if (!needsOrder) return list;
  const byId = new Map(list.map((node) => [node.id, node]));
  const ordered: CanvasNode[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (node: CanvasNode) => {
    if (state.get(node.id)) return;
    state.set(node.id, "visiting");
    if (node.parentId) {
      const parent = byId.get(node.parentId);
      if (parent) visit(parent);
    }
    state.set(node.id, "done");
    ordered.push(node);
  };
  for (const node of list) visit(node);
  return ordered;
}

/** Resolved upstream prompt source, reference media, and source model for a media node. */
function nodeInputs(node: CanvasNode, data: CanvasBoardData, root: string, byId: Map<string, CanvasNode>): NodeInputs | undefined {
  if (node.type === "asset" || !mediaKind(node)) return undefined;
  const fields = node.data as Record<string, unknown>;
  let prompt: NodeInputs["prompt"];
  const promptRef = fields.promptSource as { type?: string; nodeId?: unknown } | undefined;
  if (promptRef?.type === "node" && typeof promptRef.nodeId === "string") {
    const source = byId.get(promptRef.nodeId);
    if (source?.type === "text") {
      prompt = { nodeId: source.id, title: source.title || t("canvas.kind.text"), kind: "text", text: typeof source.data.text === "string" ? source.data.text : "" };
    } else if (source?.type === "document") {
      const docPath = typeof source.data.path === "string" ? source.data.path : undefined;
      const doc = docPath ? data.documents?.[docPath] : undefined;
      prompt = { nodeId: source.id, title: source.title || (docPath ? documentTitle(docPath) : t("canvas.kind.document")), kind: "document", text: doc?.markdown ?? "" };
    }
  }
  const refList = (node.type === "video" ? fields.references : fields.images) as ({ type?: string; nodeId?: unknown; assetId?: unknown } | undefined)[] | undefined;
  const media: NodeMediaInput[] = [];
  if (Array.isArray(refList)) {
    for (const entry of refList) {
      if (entry?.type === "node" && typeof entry.nodeId === "string") {
        const source = byId.get(entry.nodeId);
        if (!source) continue;
        const assetId = typeof source.data.assetId === "string" ? source.data.assetId : undefined;
        const asset = assetId ? data.assets[assetId] : undefined;
        const rawKind = mediaKind(source, asset?.path);
        const inputKind: NodeMediaInput["kind"] = rawKind === "video" || rawKind === "audio" || rawKind === "model" ? rawKind : "image";
        media.push({
          type: "node",
          id: source.id,
          label: source.title || t(`canvas.kind.${inputKind}`),
          kind: inputKind,
          ...(asset && !asset.missing ? { file: fileUrl(root, asset.path) } : {}),
          ...(asset?.missing ? { missing: true } : {}),
        });
      } else if (entry?.type === "library" && typeof entry.assetId === "string") {
        const asset = data.assets[entry.assetId];
        const rawKind = mediaKindOfPath(asset?.path);
        const inputKind: NodeMediaInput["kind"] = rawKind === "video" || rawKind === "audio" || rawKind === "model" ? rawKind : "image";
        media.push({
          type: "library",
          id: entry.assetId,
          label: asset?.name ?? entry.assetId,
          kind: inputKind,
          ...(asset && !asset.missing ? { file: fileUrl(root, asset.path) } : {}),
          ...(!asset || asset.missing ? { missing: true } : {}),
        });
      }
    }
  }
  let source: NodeInputs["source"];
  const modelRef = fields.source as { type?: string; nodeId?: unknown } | undefined;
  if (modelRef?.type === "node" && typeof modelRef.nodeId === "string") {
    const upstream = byId.get(modelRef.nodeId);
    if (upstream) source = { nodeId: upstream.id, title: upstream.title || t("canvas.kind.model") };
  }
  if (!prompt && !media.length && !source) return undefined;
  return { ...(prompt ? { prompt } : {}), media, ...(source ? { source } : {}) };
}

/** The board as React Flow draws it; what the person is dragging keeps the place they are giving it. */
function toFlow(data: CanvasBoardData, root: string, before: Shown[]): Shown[] {
  const kept = new Map(before.map((node) => [node.id, node]));
  const boardNodes = orderParentsFirst(data.board?.nodes ?? []);
  const byId = new Map(boardNodes.map((node) => [node.id, node]));
  return boardNodes.map((node) => {
    const old = kept.get(node.id);
    const assetId = typeof node.data.assetId === "string" ? node.data.assetId : undefined;
    const asset = assetId ? data.assets[assetId] : undefined;
    const inputs = nodeInputs(node, data, root, byId);
    return {
      id: node.id,
      type: kind(node, asset?.path),
      position: old?.dragging ? old.position : node.position,
      ...(node.parentId ? { parentId: node.parentId } : {}),
      ...(SIZED[node.type] ? { style: { width: node.width ?? SIZED[node.type]!.width, height: node.height ?? SIZED[node.type]!.height } } : {}),
      selected: old?.selected ?? false,
      dragging: old?.dragging ?? false,
      data: { node, ...(asset ? (asset.missing ? { missing: asset.path } : { file: fileUrl(root, asset.path) }) : {}), ...(data.runs[node.id] ? { run: data.runs[node.id] } : {}), ...(data.versions[node.id] ? { versions: data.versions[node.id] } : {}), ...(node.type === "document" && typeof node.data.path === "string" && data.documents?.[node.data.path] ? { document: data.documents[node.data.path] } : {}), ...(typeof node.data.tableId === "string" && data.tables?.[node.data.tableId] ? { table: data.tables[node.data.tableId] } : {}), ...(node.type === "file" && typeof node.data.path === "string" && data.files?.[node.data.path] ? { stats: data.files[node.data.path] } : {}), ...(inputs ? { inputs } : {}) },
    };
  });
}

/** The board shown and the nodes selected on it, for the chat to tell the agent; undefined once the canvas closes. */
export type CanvasFocus = { board: string; name: string; nodes: string[] } | undefined;

/** `onSaveStyle`: "Save style as Skill" was picked for the selected pictures, which the chat then carries. */
export function Canvas({ client, root, phone, files, knownFiles, onFocus, onSaveStyle, onOpenProjectModels, onOpenDesign, onChanged }: { client: EngineClient; root: string; phone: boolean; files?: ProjectFile[]; knownFiles?: ReadonlySet<string>; onFocus?: (focus: CanvasFocus) => void; onSaveStyle?: () => void; onOpenProjectModels?: () => void; onOpenDesign?: (path: string) => void; onChanged?: () => void }) {
  return (
    <ReactFlowProvider>
      <Board client={client} root={root} phone={phone} files={files} knownFiles={knownFiles} onFocus={onFocus} onSaveStyle={onSaveStyle} onOpenProjectModels={onOpenProjectModels} onOpenDesign={onOpenDesign} onChanged={onChanged} />
    </ReactFlowProvider>
  );
}

function Board({ client, root, phone, files, knownFiles, onFocus, onSaveStyle, onOpenProjectModels, onOpenDesign, onChanged }: { client: EngineClient; root: string; phone: boolean; files?: ProjectFile[]; knownFiles?: ReadonlySet<string>; onFocus?: (focus: CanvasFocus) => void; onSaveStyle?: () => void; onOpenProjectModels?: () => void; onOpenDesign?: (path: string) => void; onChanged?: () => void }) {
  const [data, setData] = useState<CanvasBoardData>();
  const [boardId, setBoardId] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const [nodes, setNodes, onNodesChange] = useNodesState<Shown>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const flow = useReactFlow<Shown, Edge>();
  const surface = useRef<HTMLDivElement>(null);
  const say = useCallback((cause: unknown) => setFailed(cause instanceof Error ? cause.message : String(cause)), []);

  const load = useCallback(async () => {
    try {
      const result = (await client.run("canvas_board", boardId ? { board: boardId } : {})).data as CanvasBoardData;
      setData(result);
      setNodes((before) => toFlow(result, root, before));
      setEdges((before) => lines(result.board, before));
    } catch (cause) {
      // The board shown was removed (here or elsewhere): show the first.
      if (boardId && (cause as { body?: { code?: string } }).body?.code === "not_found") setBoardId(undefined);
      else say(cause);
    }
  }, [client, boardId, root, say, setNodes, setEdges]);

  const referencedPaths = useRef(new Set<string>());
  referencedPaths.current = new Set(
    (data?.board?.nodes ?? [])
      .filter((node) => (node.type === "document" || node.type === "file") && typeof node.data.path === "string")
      .map((node) => node.data.path as string),
  );

  const genJobs = useRef(new Set<string>());
  const recentFailedJobs = useRef(new Set<string>());
  const surfaceJobError = useCallback(
    async (jobId: string) => {
      try {
        const state = await client.job(jobId, 0);
        if ("error" in state) say(state.error.message);
      } catch {
        // Job may have expired or engine restarted.
      }
    },
    [client, say],
  );

  useEffect(() => {
    void load();
    // Several writes land together (a node, its job, the registry, or a linked Markdown file): read once they settle.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onNewEvents((event) => {
      if (event.type === "job.finished") {
        const finished = event.data as JobFinishedEvent;
        if (finished.entry !== "canvas_gen" || finished.cwd !== root) return;
        if (finished.status === "failed") {
          if (genJobs.current.has(finished.id)) {
            genJobs.current.delete(finished.id);
            void surfaceJobError(finished.id);
          } else {
            recentFailedJobs.current.add(finished.id);
            if (recentFailedJobs.current.size > 30) {
              const first = recentFailedJobs.current.values().next().value;
              if (first !== undefined) recentFailedJobs.current.delete(first);
            }
          }
        } else {
          genJobs.current.delete(finished.id);
        }
        return;
      }
      if (event.type === "canvas.changed") {
        const changed = event.data as CanvasChangedEvent;
        if (changed.project !== root || (changed.board && boardId && changed.board !== boardId)) return;
      } else if (event.type === "project.changed") {
        const changed = event.data as ProjectChangedEvent;
        if (changed.project !== root) return;
        const relevant =
          changed.files.includes("ohmygame.json") ||
          (referencedPaths.current.size > 0 && (Boolean(changed.truncated) || changed.files.some((file) => referencedPaths.current.has(file))));
        if (!relevant) return;
      } else return;
      clearTimeout(timer);
      timer = setTimeout(() => void load(), 60);
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [load, root, boardId, surfaceJobError]);

  const current = data?.board?.id;
  const edit = useCallback(
    async (edits: unknown[]) => {
      setFailed(undefined);
      try {
        const result = await client.run("canvas_edit", { ...(current ? { board: current } : {}), edits });
        return result.data as { added: string[]; undo: unknown[] };
      } catch (cause) {
        say(cause);
        void load();
        return undefined;
      }
    },
    [client, current, say, load],
  );
  // What this page changed, newest last, as the edits `canvas edit` gave back to change it back; undoing one gives
  // the edits that redo it. An agent's changes aren't here. One board's, replaced when another is shown; changes and
  // steps go one at a time, so an answer that comes late lands in the history it was asked from, in order.
  type History = { undo: unknown[][]; redo: unknown[][] };
  const history = useRef<History>({ undo: [], redo: [] });
  /** Canvas keyboard and clipboard actions, true when handled; updated below once board helpers are ready. */
  const shortcutKeys = useRef<{
    copy: () => boolean;
    pasteFresh: () => boolean;
    pasteEvent: (event: ClipboardEvent) => void;
    duplicate: () => boolean;
    group: () => boolean;
    ungroup: () => boolean;
  }>({
    copy: () => false,
    pasteFresh: () => false,
    pasteEvent: () => {},
    duplicate: () => false,
    group: () => false,
    ungroup: () => false,
  });
  const [steps, setSteps] = useState({ undo: 0, redo: 0 });
  const counted = useCallback(() => setSteps({ undo: history.current.undo.length, redo: history.current.redo.length }), []);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const serial = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const next = queue.current.then(work, work);
    queue.current = next.catch(() => undefined);
    return next;
  }, []);
  const record = useCallback(
    (log: History, undo: unknown[]) => {
      if (!undo.length) return;
      log.undo = [...log.undo, undo].slice(-100);
      log.redo = [];
      counted();
    },
    [counted],
  );
  const change = useCallback(
    (edits: unknown[]) => {
      const log = history.current;
      return serial(async () => {
        const result = await edit(edits);
        if (result) record(log, result.undo);
        return result?.added;
      });
    },
    [serial, edit, record],
  );
  const step = useCallback(
    (from: "undo" | "redo") => {
      const log = history.current;
      return serial(async () => {
        const edits = log[from].pop();
        counted();
        if (!edits) return;
        const result = await edit(edits);
        if (result?.undo.length) log[from === "undo" ? "redo" : "undo"].push(result.undo);
        counted();
      });
    },
    [serial, edit, counted],
  );
  const undo = useCallback(() => step("undo"), [step]);
  const redo = useCallback(() => step("redo"), [step]);
  // A new board starts a new history.
  useEffect(() => {
    history.current = { undo: [], redo: [] };
    counted();
  }, [current, counted]);
  useEffect(() => {
    if (phone) return;
    // Text fields and dialogs keep their own editing shortcuts; a canvas out of sight isn't the one meant.
    // A frame (a plugin's panel) keeps its own.
    const mine = (target: Element | null) => !target?.closest("input, textarea, [contenteditable], iframe, dialog, [role=dialog]") && Boolean(surface.current?.offsetParent);
    let keyed = 0;
    // ⌘Z undoes, ⇧⌘Z redoes (Ctrl on Windows and Linux, where Ctrl+Y redoes too); ⌘C/⌘V copy/paste; ⌘D duplicate; ⌘G/⇧⌘G group/ungroup.
    const onKey = (event: globalThis.KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && !event.altKey && mine(event.target as Element)) {
        if (!event.shiftKey && key === "c") {
          // Text selected on the page is the browser's to copy.
          if (shortcutKeys.current.copy()) event.preventDefault();
          return;
        }
        if (!event.shiftKey && key === "v") {
          // Fresh in-app node copy pastes directly; otherwise let the native `paste` event fire for OS clipboard images/files.
          if (shortcutKeys.current.pasteFresh()) event.preventDefault();
          return;
        }
        if (!event.shiftKey && key === "d") {
          if (shortcutKeys.current.duplicate()) event.preventDefault();
          return;
        }
        if (key === "g") {
          if (event.shiftKey ? shortcutKeys.current.ungroup() : shortcutKeys.current.group()) event.preventDefault();
          return;
        }
      }
      const which = key === "z" ? (event.shiftKey ? "redo" : "undo") : key === "y" && event.ctrlKey && !event.shiftKey ? "redo" : undefined;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || !which || !mine(event.target as Element)) return;
      event.preventDefault();
      keyed = Date.now();
      void step(which);
    };
    const onPaste = (event: ClipboardEvent) => {
      if (event.defaultPrevented || !mine(event.target as Element)) return;
      shortcutKeys.current.pasteEvent(event);
    };
    const onBlur = () => {
      if (copied?.fresh) copied.fresh = false;
    };
    // The desktop shell's Edit › Undo and Redo (main.rs), which have the keys on macOS; once, when the page saw them too.
    const onEdit = (event: Event) => {
      const which = (event as CustomEvent<string>).detail;
      if ((which !== "undo" && which !== "redo") || !mine(document.activeElement)) return;
      event.preventDefault();
      if (Date.now() - keyed > 300) void step(which);
    };
    addEventListener("keydown", onKey);
    addEventListener("paste", onPaste);
    addEventListener("blur", onBlur);
    addEventListener("omg-edit", onEdit);
    return () => {
      removeEventListener("keydown", onKey);
      removeEventListener("paste", onPaste);
      removeEventListener("blur", onBlur);
      removeEventListener("omg-edit", onEdit);
    };
  }, [step, phone]);

  const [mediaModels, setMediaModels] = useState<Record<string, MediaModelList>>({});
  const models = useCallback((media: string): MediaModelList => mediaModels[media] ?? "loading", [mediaModels]);
  const asked = useRef(new Set<string>());
  // The latest request for each kind: an older answer arriving after it is dropped.
  const latest = useRef(new Map<string, number>());
  const loadModels = useCallback(
    (media: string) => {
      if (asked.current.has(media)) return;
      asked.current.add(media);
      const request = (latest.current.get(media) ?? 0) + 1;
      latest.current.set(media, request);
      client.run("models", { media }).then(
        (result) => {
          if (latest.current.get(media) !== request) return;
          const entry = (result.data as { media: { models: Listed[]; off?: boolean }[] }).media[0];
          const listed = entry?.models ?? [];
          const shown = listed.map((model) => ({
            ...model.node,
            name: mediaModelName(model),
            settings: model.settings,
            ...(model.maxImages !== undefined ? { maxImages: model.maxImages } : {}),
            ...(model.maxVideos !== undefined ? { maxVideos: model.maxVideos } : {}),
            ...(model.maxAudios !== undefined ? { maxAudios: model.maxAudios } : {}),
            ...(model.default ? { default: true } : {}),
          }));
          setMediaModels((list) => ({ ...list, [media]: { models: shown, ...(entry?.off ? { off: true } : {}) } }));
        },
        () => {
          if (latest.current.get(media) !== request) return;
          asked.current.delete(media);
          setMediaModels((list) => ({ ...list, [media]: "failed" }));
        },
      );
    },
    [client],
  );
  // A provider connected, a default changed, or a dev-linked `provides` plugin reloaded: refresh shown model lists.
  useEffect(
    () =>
      onNewEvents((event) => {
        if (event.type !== "providers.changed" && event.type !== "plugin.changed") return;
        const shown = [...asked.current];
        asked.current.clear();
        for (const media of shown) loadModels(media);
      }),
    [loadModels],
  );

  const startGen = useCallback(
    async (nodeIds: string[]) => {
      if (!current) return;
      setFailed(undefined);
      try {
        // A person's click is their yes; the node shows how it goes, and batch-level errors surface via say().
        const response = await client.call("canvas_gen", { board: current, nodes: nodeIds }, { wait: 0, yes: true });
        if ("error" in response) {
          say(response.error.message);
        } else if ("confirm" in response) {
          say(response.confirm.text);
        } else if ("job" in response && response.job.status === "running") {
          if (recentFailedJobs.current.has(response.job.id)) {
            recentFailedJobs.current.delete(response.job.id);
            void surfaceJobError(response.job.id);
          } else {
            genJobs.current.add(response.job.id);
          }
        }
      } catch (cause) {
        say(cause);
      }
    },
    [client, current, say, surfaceJobError],
  );

  const run = useCallback((node: string) => startGen([node]), [startGen]);

  const cancelRun = useCallback(
    async (jobId: string) => {
      try {
        const response = await client.cancel(jobId);
        if ("error" in response && response.error.code !== "cancelled") say(response.error.message);
      } catch (cause) {
        say(cause);
      }
    },
    [client, say],
  );

  // Several nodes selected, or a group: the ones in it that make something run together, each after what it reads.
  const [confirm, confirmDialog] = useConfirm();
  const selectedNodes = nodes.filter((node) => node.selected);
  const picked = new Set(selectedNodes.map((node) => node.id));
  const multiSelected = picked.size > 1;
  const batch = nodes.filter((node) => GEN_MEDIA[node.data.node.type] && (picked.has(node.id) || (node.parentId !== undefined && picked.has(node.parentId))));
  const offerBatch = !phone && (batch.length > 1 || (batch.length === 1 && !picked.has(batch[0]!.id)));
  const selectedGroups = selectedNodes.filter((node) => node.data.node.type === "group");
  const canGroupSelected = !phone && groupable(selectedNodes);
  const canUngroupSelected = !phone && selectedGroups.length > 0;
  const singleSelectedGroup = !phone && selectedNodes.length === 1 && selectedGroups.length === 1 ? selectedGroups[0] : undefined;
  const showSelectionToolbar = offerBatch || canGroupSelected || canUngroupSelected;
  const runBatch = async (list = batch) => {
    if (!current || !(await confirm({ title: t("canvas.runSelectedTitle", { count: list.length }), description: t("canvas.runSelectedDescription"), confirmLabel: t("canvas.run") }))) return;
    await startGen(list.map((node) => node.id));
  };
  /** A node and the ones that read it, and those that read them: what runs again when it changed. */
  const following = (id: string) => {
    const found = new Set([id]);
    for (const at of found) for (const edge of edges) if (edge.source === at) found.add(edge.target);
    return nodes.filter((node) => found.has(node.id) && GEN_MEDIA[node.data.node.type]);
  };

  // A new node: in the middle of the view, where the board was double-clicked, or beside a node and connected to it.
  const [pickingDoc, setPickingDoc] = useState<{ at?: { x: number; y: number }; from?: PortMenu }>();
  const markdownPaths = useMemo(
    () => sortMarkdownPaths((files ?? []).map((file) => file.path).filter(isMarkdownFile), data?.mainDocument),
    [files, data?.mainDocument],
  );
  const placeNode = async (type: AddType, extra: Record<string, unknown>, at?: { x: number; y: number }, from?: PortMenu) => {
    const width = SIZED[type]?.width ?? WIDTH;
    const anchor = from && flow.getNode(from.node);
    let position: { x: number; y: number };
    if (anchor) {
      // As OhMyGame's: what reads the node to its right, what it reads to its left, moved down past nodes in the way.
      const x = from.port === "source" ? anchor.position.x + (anchor.measured?.width ?? WIDTH) + 120 : anchor.position.x - width - 120;
      const taken = flow.getNodes().filter((node) => node.parentId === anchor.parentId);
      let y = anchor.position.y;
      const height = SIZED[type]?.height ?? WIDTH + 40;
      const blocking = () => taken.find((node) => x < node.position.x + (node.measured?.width ?? WIDTH) && node.position.x < x + width && y < node.position.y + (node.measured?.height ?? WIDTH) + 40 && node.position.y < y + height);
      for (let block = blocking(), tries = 0; block && tries < 50; block = blocking(), tries++) y = block.position.y + (block.measured?.height ?? WIDTH) + 40;
      position = { x, y };
    } else if (at) position = at;
    else {
      const box = surface.current?.getBoundingClientRect();
      const center = flow.screenToFlowPosition({ x: (box?.left ?? 0) + (box?.width ?? 0) / 2, y: (box?.top ?? 0) + (box?.height ?? 0) / 3 });
      position = { x: center.x - width / 2, y: center.y };
    }
    const id = `${type}-${crypto.randomUUID().slice(0, 8)}`;
    const edits: unknown[] = [{ op: "add", id, type, ...extra, position: { x: Math.round(position.x), y: Math.round(position.y) }, ...(anchor?.parentId ? { parentId: anchor.parentId } : {}) }];
    if (from) edits.push(from.port === "source" ? { op: "connect", from: from.node, to: id } : { op: "connect", from: id, to: from.node });
    const added = await change(edits);
    if (added?.length) setNodes((list) => list.map((node) => ({ ...node, selected: node.id === id })));
  };
  const createAndPlaceDocument = async (at?: { x: number; y: number }, from?: PortMenu) => {
    try {
      const target = markdownPaths.length ? "docs/untitled.md" : "docs/design.md";
      const made = (await client.run("file_new", { path: target, free: true })).data as { path: string };
      if (!markdownPaths.length && !data?.mainDocument) await client.run("project_design", { path: made.path });
      onChanged?.();
      await placeNode("document", { path: made.path }, at, from);
    } catch (cause) {
      say(cause);
    }
  };
  const add = async (type: AddType, at?: { x: number; y: number }, from?: PortMenu) => {
    if (type === "document") {
      if (markdownPaths.length) setPickingDoc({ at, from });
      else await createAndPlaceDocument(at, from);
      return;
    }
    const title = type === "image" ? t("canvas.newImage") : type === "group" ? t("canvas.group") : type === "table" ? t(`canvas.kind.${type}`) : undefined;
    await placeNode(type, title ? { title } : {}, at, from);
  };
  const addItems = (at?: { x: number; y: number }, from?: PortMenu): MenuEntry[] => {
    const anchor = from && saved(from.node);
    const anchorPath = anchor && typeof anchor.data.assetId === "string" ? data?.assets[anchor.data.assetId]?.path : undefined;
    return ADDABLE.filter(({ type }) => !anchor || (from.port === "source" ? canRead(readType(anchor, anchorPath), type) : canRead(type, anchor.type))).map(({ type, icon: Icon, label }) => ({
      label: t(label),
      icon: <Icon size="sm" />,
      onSelect: () => void add(type, at, from),
    }));
  };
  // As OhMyGame's: a double-click on the empty board offers a node there; a click on a node's port, one connected to it.
  const [addMenu, setAddMenu] = useState<{ x: number; y: number; at: { x: number; y: number } }>();
  const [portMenu, setPortMenu] = useState<PortMenu>();

  // Files dropped on the board or picked from Add: uploaded, then `canvas import` copies them into the project and adds
  // their nodes from where they were dropped. Undo takes the nodes off; the files stay in the project.
  const [importing, setImporting] = useState(false);
  const [dropping, setDropping] = useState(false);
  // As OhMyGame's canvas: Select drags nodes and draws a selection box, Pan drags the board; holding Space pans too.
  const [mode, setMode] = useState<"pointer" | "pan">("pointer");
  const spacePanning = useSpacePan(surface);
  const panning = mode === "pan" || spacePanning;
  const picker = useRef<HTMLInputElement>(null);
  const [picking, setPicking] = useState(false);
  const importFiles = async (files: Dropped[], at?: { x: number; y: number }) => {
    if (!files.length || importing) return;
    const box = surface.current?.getBoundingClientRect();
    const where = at ?? flow.screenToFlowPosition({ x: (box?.left ?? 0) + (box?.width ?? 0) / 2, y: (box?.top ?? 0) + (box?.height ?? 0) / 3 });
    setImporting(true);
    setFailed(undefined);
    const log = history.current;
    try {
      // A folder goes packed as a ZIP, its name ending in / (canvas import unpacks it).
      const paths = await Promise.all(files.map(async (file) => (file instanceof File ? upload(file, file.name) : "path" in file ? file.path : upload(await zipFiles(await filesInEntry(file.entry)), `${file.folder}.zip`))));
      const result = await serial(async () => {
        const result = await client.run("canvas_import", { files: paths, names: files.map((file) => (file instanceof File ? file.name : "path" in file ? "" : `${file.folder}/`)), x: Math.round(where.x - WIDTH / 2), y: Math.round(where.y), ...(current ? { board: current } : {}) });
        record(log, (result.data as { added: string[] }).added.map((id) => ({ op: "remove", id })));
        return result;
      });
      const added = (result.data as { board: string; added: string[] }).added;
      if (!current) setBoardId((result.data as { board: string }).board);
      await load();
      setNodes((list) => list.map((node) => ({ ...node, selected: added.includes(node.id) })));
      // Open space may be out of sight: then the view moves to show them, no closer than it is.
      requestAnimationFrame(() => {
        const box = surface.current?.getBoundingClientRect();
        if (!box) return;
        const from = flow.screenToFlowPosition({ x: box.left, y: box.top });
        const to = flow.screenToFlowPosition({ x: box.right, y: box.bottom });
        const shown = flow.getNodes().filter((node) => added.includes(node.id));
        const hidden = shown.some((node) => node.position.x < from.x || node.position.y < from.y || node.position.x + (node.measured?.width ?? WIDTH) > to.x || node.position.y + (node.measured?.height ?? WIDTH) > to.y);
        if (hidden) void flow.fitView({ nodes: shown.map((node) => ({ id: node.id })), maxZoom: flow.getZoom(), padding: FIT_PADDING });
      });
    } catch (cause) {
      say(cause);
    }
    setImporting(false);
  };
  const carriesFiles = (event: React.DragEvent) => !phone && event.dataTransfer.types.includes("Files");
  useFileDrop(surface, {
    disabled: phone || importing,
    onHover: setDropping,
    onDrop: (entries, point) => void importFiles(entries.map((entry) => ({ path: entry.path })), flow.screenToFlowPosition(point)),
  });

  // As OhMyGame's: the kept part of a video becomes a node of its own to the right of the one it came from.
  const placeBeside = useCallback(
    async (from: string, paths: string[]) => {
      const node = flow.getNode(from);
      const x = Math.round((node?.position.x ?? 0) + (node?.measured?.width ?? WIDTH) + 60);
      const log = history.current;
      const added = await serial(async () => {
        const result = await client.run("canvas_import", { files: paths, x, y: Math.round(node?.position.y ?? 0), ...(current ? { board: current } : {}) });
        const added = (result.data as { added: string[] }).added;
        record(log, added.map((id) => ({ op: "remove", id })));
        return added;
      });
      await load();
      setNodes((list) => list.map((each) => ({ ...each, selected: added.includes(each.id) })));
      // Both in sight, the video and the part kept from it, no closer than the view is.
      requestAnimationFrame(() => void flow.fitView({ nodes: [{ id: from }, ...added.map((id) => ({ id }))], maxZoom: flow.getZoom(), padding: FIT_PADDING }));
    },
    [flow, client, current, load, setNodes, serial, record],
  );

  const mainDocument = data?.mainDocument;
  const setMain = useCallback(
    async (filePath: string) => {
      try {
        await client.run("project_design", { path: filePath });
        await load();
      } catch (cause) {
        say(cause);
      }
    },
    [client, load, say],
  );
  const saveDocument = useCallback(
    async (filePath: string, content: string, base?: string): Promise<"saved" | "conflict" | "failed"> => {
      try {
        await client.run("file_write", { path: filePath, content, ...(base !== undefined ? { base } : {}) });
        await load();
        return "saved";
      } catch (cause) {
        if ((cause as { body?: { code?: string } }).body?.code === "conflict") {
          say(t("designDoc.conflict"));
          await load();
          return "conflict";
        }
        say(cause);
        return "failed";
      }
    },
    [client, load, say],
  );
  const [renaming, setRenaming] = useState<CanvasNode>();
  const renameNode = useCallback((node: CanvasNode) => setRenaming(node), []);
  const openPort = useCallback((menu: PortMenu) => setPortMenu(menu), []);
  const [pickingRefsFor, setPickingRefsFor] = useState<{ node: CanvasNode; max: number; kinds: ("image" | "video" | "audio")[] }>();
  const pickReferences = useCallback((node: CanvasNode, max: number, kinds: ("image" | "video" | "audio")[]) => setPickingRefsFor({ node, max, kinds }), []);
  // Clear reference picker state if the target node disappears or reaches its reference cap.
  useEffect(() => {
    if (!pickingRefsFor) return;
    const live = data?.board?.nodes.find((candidate) => candidate.id === pickingRefsFor.node.id);
    if (!live) {
      setPickingRefsFor(undefined);
      return;
    }
    const field = live.type === "video" ? "references" : "images";
    const count = Array.isArray(live.data[field]) ? live.data[field].length : 0;
    if (pickingRefsFor.max - count <= 0) setPickingRefsFor(undefined);
  }, [pickingRefsFor, data]);
  // Serialized read-modify-write against the latest board so quick clicks or concurrent edits never restore removed refs.
  const removeLibraryReference = useCallback(
    (nodeId: string, field: "images" | "references", assetId: string) => {
      const log = history.current;
      void serial(async () => {
        try {
          const latest = (await client.run("canvas_board", current ? { board: current } : {})).data as CanvasBoardData;
          const fresh = latest.board?.nodes.find((candidate) => candidate.id === nodeId);
          if (!fresh) return;
          const existing = Array.isArray(fresh.data[field]) ? (fresh.data[field] as { type?: string; assetId?: string }[]) : [];
          const next = existing.filter((entry) => !(entry?.type === "library" && entry.assetId === assetId));
          if (next.length === existing.length) return;
          const result = await edit([{ op: "update", id: nodeId, data: { [field]: next } }]);
          if (result) record(log, result.undo);
        } catch (cause) {
          say(cause);
        }
      });
    },
    [client, current, serial, edit, record, say],
  );
  const tools = useMediaTools(root);
  const applyTool = useCallback(
    async (node: string, tool: string, path: string) => {
      setFailed(undefined);
      try {
        await placeBeside(node, await runTool(root, tool, path));
      } catch (cause) {
        say(cause);
      }
    },
    [root, placeBeside, say],
  );
  const actions = useMemo(() => ({ boardId: current ?? "", root, knownFiles, readOnly: phone, multiSelected, change, run, cancelRun, models, loadModels, placeBeside, openPort, tools, applyTool, mainDocument, setMain, saveDocument, renameNode, openDesign: onOpenDesign, openProjectModels: onOpenProjectModels, pickReferences, removeLibraryReference }), [current, root, knownFiles, phone, multiSelected, change, run, cancelRun, models, loadModels, placeBeside, openPort, tools, applyTool, mainDocument, setMain, saveDocument, renameNode, onOpenDesign, onOpenProjectModels, pickReferences, removeLibraryReference]);
  // Dedicated edge hover/marker context so hovering a wire never re-renders canvas nodes.
  const markerPrefix = useId().replace(/:/g, "");
  const [hoveredEdge, setHoveredEdge] = useState<{ id: string; ready: boolean }>();
  const hoveredRef = useRef<{ id: string; ready: boolean }>(undefined);
  const leavingEdge = useRef(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  const setHover = (next?: { id: string; ready: boolean }) => {
    hoveredRef.current = next;
    setHoveredEdge(next);
  };
  const enterEdge = useCallback((id: string, immediate = false) => {
    clearTimeout(hoverTimer.current);
    leavingEdge.current = false;
    if (hoveredRef.current?.id === id && hoveredRef.current.ready) return;
    setHover({ id, ready: immediate });
    if (!immediate) hoverTimer.current = setTimeout(() => hoveredRef.current?.id === id && setHover({ id, ready: true }), 120);
  }, []);
  const moveEdge = useCallback(
    (id: string) => {
      if (leavingEdge.current || hoveredRef.current?.id !== id) enterEdge(id);
    },
    [enterEdge],
  );
  const leaveEdge = useCallback(() => {
    clearTimeout(hoverTimer.current);
    leavingEdge.current = true;
    hoverTimer.current = setTimeout(() => {
      leavingEdge.current = false;
      setHover(undefined);
    }, 250);
  }, []);
  // As OhMyGame's: right-click on the board offers what Add does and Undo; on a node, what can be done with the selected
  // ones (a picture's style saved as a Skill among them); on an edge, Disconnect.
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; at?: { x: number; y: number }; node?: Shown; edge?: EdgeRef }>();
  const openEdgeMenu = useCallback(
    (event: React.MouseEvent, edge: EdgeRef) => {
      if (phone || panning) return;
      event.preventDefault();
      event.stopPropagation();
      setEdges((list) => list.map((each) => (each.selected === (each.id === edge.id) ? each : { ...each, selected: each.id === edge.id })));
      setContextMenu({ x: event.clientX, y: event.clientY, edge });
    },
    [phone, panning, setEdges],
  );
  const edgeContext = useMemo(
    () => ({
      hovered: hoveredEdge,
      enter: enterEdge,
      leave: leaveEdge,
      openMenu: openEdgeMenu,
      arrow: `${markerPrefix}-arrow`,
      arrowHover: `${markerPrefix}-arrow-hover`,
      arrowSelected: `${markerPrefix}-arrow-selected`,
    }),
    [hoveredEdge, enterEdge, leaveEdge, openEdgeMenu, markerPrefix],
  );
  // The board as its file has it.
  const saved = (id: string) => data?.board?.nodes.find((node) => node.id === id);
  // Expands selected ids to include all descendants of selected groups, filtered to copyable nodes in parent-first order.
  const expandForCopy = (ids: string[]): CanvasNode[] => {
    const boardNodes = data?.board?.nodes ?? [];
    const included = new Set(ids);
    let grew = true;
    while (grew) {
      grew = false;
      for (const node of boardNodes) {
        if (node.parentId && included.has(node.parentId) && !included.has(node.id)) {
          included.add(node.id);
          grew = true;
        }
      }
    }
    return orderParentsFirst(boardNodes.filter((node) => included.has(node.id) && copyable(node)));
  };
  // Copies of nodes (including groups with their children), selected; Undo takes them off. Beside the originals, or with
  // the first root where `at` says; children keep relative coordinates inside their copied group. A copy reads the copy of
  // a node copied with it, else the node on this board, else nothing.
  const place = async (originals: CanvasNode[], at?: { x: number; y: number }) => {
    if (!originals.length) return;
    const ids = new Map(originals.map((node) => [node.id, `${node.type}-${crypto.randomUUID().slice(0, 8)}`]));
    const roots = originals.filter((node) => !node.parentId || !ids.has(node.parentId));
    const anchor = roots[0] ?? originals[0]!;
    const shift = at ? { x: at.x - anchor.position.x, y: at.y - anchor.position.y } : { x: 40, y: 40 };
    const copies = originals.map(({ id, type, title, description, position, width, height, parentId, data: fields }) => {
      const copiedParent = parentId ? ids.get(parentId) : undefined;
      const kept = copiedParent ?? (parentId && !at && saved(parentId) ? parentId : undefined);
      const nextPos = copiedParent
        ? { x: Math.round(position.x), y: Math.round(position.y) }
        : { x: Math.round(position.x + shift.x), y: Math.round(position.y + shift.y) };
      const data = readsOn(fields, (read) => ids.get(read) ?? (saved(read) ? read : undefined));
      return { op: "add", id: ids.get(id), type, position: nextPos, data, ...(title ? { title } : {}), ...(description ? { description } : {}), ...(width ? { width } : {}), ...(height ? { height } : {}), ...(kept ? { parentId: kept } : {}) };
    });
    const added = await change(copies);
    if (added?.length) {
      const rootIds = new Set(roots.map((node) => ids.get(node.id)!));
      setNodes((list) => list.map((node) => ({ ...node, selected: rootIds.has(node.id) })));
    }
  };
  const copy = (ids: string[]): boolean => {
    const chosen = expandForCopy(ids);
    if (!chosen.length) return false;
    copied = { root, nodes: chosen, fresh: true };
    return true;
  };
  // Asked when used: a copy with the keyboard doesn't draw the page again.
  const pasteable = () => copied?.root === root;
  const paste = (at?: { x: number; y: number }) => {
    if (copied?.root !== root) return;
    // Where they were, a little off, on the board they came from; in the middle of the view on another.
    const here = copied.nodes.every((node) => saved(node.id));
    const box = surface.current?.getBoundingClientRect();
    void place(copied.nodes, at ?? (here ? undefined : flow.screenToFlowPosition({ x: (box?.left ?? 0) + (box?.width ?? 0) / 3, y: (box?.top ?? 0) + (box?.height ?? 0) / 3 })));
  };

  const groupNodes = (chosen: Shown[]) => {
    if (!groupable(chosen)) return false;
    void change([{ op: "group", ids: chosen.map((node) => node.id), name: t("canvas.group") }]);
    return true;
  };
  const ungroupNodes = (groups: Shown[]) => {
    if (!groups.length) return false;
    void change(groups.map((group) => ({ op: "remove", id: group.id })));
    return true;
  };

  shortcutKeys.current = {
    copy: () => {
      const chosen = nodes.filter((node) => node.selected);
      if (!chosen.length || document.getSelection()?.toString()) return false;
      return copy(chosen.map((node) => node.id));
    },
    pasteFresh: () => {
      if (!pasteable() || !copied?.fresh) return false;
      paste();
      return true;
    },
    pasteEvent: (event: ClipboardEvent) => {
      handlePasteFiles(event, {
        onFiles: (files) => {
          if (copied) copied.fresh = false;
          void importFiles(files);
        },
        onNative: (entries) => {
          if (copied) copied.fresh = false;
          void importFiles(entries.map((entry) => ({ path: entry.path })));
        },
        onError: say,
        onFallback: () => {
          if (!pasteable()) return false;
          paste();
          return true;
        },
      });
    },
    duplicate: () => {
      const chosen = nodes.filter((node) => node.selected);
      if (!chosen.length) return false;
      const expanded = expandForCopy(chosen.map((node) => node.id));
      if (!expanded.length) return false;
      void place(expanded);
      return true;
    },
    group: () => groupNodes(nodes.filter((node) => node.selected)),
    ungroup: () => ungroupNodes(nodes.filter((node) => node.selected && node.data.node.type === "group")),
  };
  const attachReferences = async (target: CanvasNode, max: number, items: (Picked | File)[]) => {
    if (!items.length) return;
    setFailed(undefined);
    const log = history.current;
    try {
      const field = target.type === "video" ? "references" : "images";
      // Verify the node still exists and has room before copying/uploading files into the project.
      const precheck = (await client.run("canvas_board", current ? { board: current } : {})).data as CanvasBoardData;
      const preNode = precheck.board?.nodes.find((candidate) => candidate.id === target.id);
      if (!preNode) return;
      const preExisting = Array.isArray(preNode.data[field]) ? (preNode.data[field] as Record<string, unknown>[]) : [];
      const preRoom = Math.max(0, max - preExisting.length);
      if (!preRoom) return;
      const paths = await Promise.all(items.slice(0, preRoom).map((item) => intoProject(root, item)));
      await serial(async () => {
        const latest = (await client.run("canvas_board", current ? { board: current } : {})).data as CanvasBoardData;
        const currentNode = latest.board?.nodes.find((candidate) => candidate.id === target.id);
        if (!currentNode) return;
        const existing = Array.isArray(currentNode.data[field]) ? (currentNode.data[field] as Record<string, unknown>[]) : [];
        const room = Math.max(0, max - existing.length);
        if (!room) return;
        const seenPaths = new Set(
          existing.flatMap((entry) => {
            if (entry?.type !== "library" || typeof entry.assetId !== "string") return [];
            const assetPath = latest.assets[entry.assetId]?.path;
            return assetPath ? [assetPath] : [];
          }),
        );
        const added: { type: "library"; path: string }[] = [];
        for (const filePath of paths) {
          if (added.length >= room) break;
          if (seenPaths.has(filePath)) continue;
          seenPaths.add(filePath);
          added.push({ type: "library", path: filePath });
        }
        if (!added.length) return;
        const result = await edit([{ op: "update", id: target.id, data: { [field]: [...existing, ...added] } }]);
        if (result) record(log, result.undo);
      });
    } catch (cause) {
      say(cause);
    }
  };
  const contextItems = (menu: { at?: { x: number; y: number }; node?: Shown; edge?: EdgeRef }): MenuEntry[] => {
    if (menu.edge) {
      const edge = menu.edge;
      return [{ label: t("canvas.disconnect"), icon: <Trash2 size="sm" />, danger: true, onSelect: () => void change([{ op: "disconnect", from: edge.source, to: edge.target }]) }];
    }
    if (!menu.node)
      return [
        { heading: t("canvas.addNode") },
        ...addItems(menu.at),
        "separator",
        { label: t("mediaPicker.fromAssets"), icon: <Layers3 size="sm" />, disabled: importing, onSelect: () => setPicking(true) },
        { label: t("canvas.upload"), icon: <Upload size="sm" />, disabled: importing, onSelect: () => picker.current?.click() },
        { label: t("canvas.paste"), icon: <Clipboard size="sm" />, shortcut: shortcut("V"), disabled: !pasteable(), onSelect: () => paste(menu.at) },
        "separator",
        { label: t("canvas.undo"), icon: <Undo2 size="sm" />, shortcut: shortcut("Z"), disabled: !steps.undo, onSelect: () => void undo() },
        { label: t("canvas.redo"), icon: <Redo2 size="sm" />, shortcut: shortcut("Z", true), disabled: !steps.redo, onSelect: () => void redo() },
      ];
    const chosen = menu.node.selected ? nodes.filter((node) => node.selected) : [menu.node];
    const copies = chosen.some((node) => copyable(node.data.node));
    const one = chosen.length === 1 ? chosen[0] : undefined;
    const chosenGroups = chosen.filter((node) => node.data.node.type === "group");
    const files = chosen.flatMap((node) => (node.data.file ? [node.data.file] : []));
    const running: MenuEntry[] = batch.length > 1 ? [{ label: t("canvas.runSelected", { count: batch.length }), icon: <Play size="sm" />, onSelect: () => void runBatch() }] : one && GEN_MEDIA[one.data.node.type] ? [{ label: t("canvas.run"), icon: <Play size="sm" />, disabled: one.data.run?.status === "running", onSelect: () => void run(one.id) }] : [];
    const chain = one && batch.length <= 1 ? following(one.id) : [];
    if (chain.length > 1 || (chain.length === 1 && chain[0] !== one)) running.push({ label: t("canvas.runFromHere"), icon: <Play size="sm" />, disabled: chain.some((node) => node.data.run?.status === "running"), onSelect: () => void runBatch(chain) });
    const path = one?.data.file && fileOfUrl(one.data.file);
    const media = one && mediaKind(one.data.node, path);
    const toolKind = media === "model" ? "3d" : media;
    const usable = path && toolKind ? tools.filter((tool) => tool.media.includes(toolKind)) : [];
    const pictures = onSaveStyle && chosen.every((node) => mediaKind(node.data.node, node.data.file ? fileOfUrl(node.data.file) : undefined) === "image" && node.data.file);
    return [
      ...running,
      ...(one ? [{ label: t("canvas.rename"), icon: <Pencil size="sm" />, onSelect: () => renameNode(one.data.node) }] : []),
      ...(copies
        ? [
            { label: t("canvas.copy"), icon: <Copy size="sm" />, shortcut: shortcut("C"), onSelect: () => copy(chosen.map((node) => node.id)) },
            { label: t("canvas.duplicate"), icon: <Layers3 size="sm" />, shortcut: shortcut("D"), onSelect: () => void place(expandForCopy(chosen.map((node) => node.id))) },
          ]
        : []),
      ...(groupable(chosen) ? [{ label: t("canvas.group"), icon: <WindowFrame size="sm" />, shortcut: shortcut("G"), onSelect: () => void groupNodes(chosen) }] : []),
      // A group taken away leaves what it held where it was.
      ...(chosenGroups.length > 0 ? [{ label: t("canvas.ungroup"), icon: <WindowFrame size="sm" />, shortcut: shortcut("G", true), onSelect: () => void ungroupNodes(chosenGroups) }] : []),
      ...usable.map((tool) => ({ label: tool.title, icon: <WandSparkles size="sm" />, onSelect: () => void applyTool(one!.id, tool.name, path!) })),
      ...(files.length ? [{ label: t("canvas.download"), icon: <Download size="sm" />, onSelect: () => files.forEach((file) => download(file, pathName(fileOfUrl(file) ?? "file"))) }] : []),
      ...(pictures ? [{ label: t("chat.saveStyleSkill"), icon: <Skill size="sm" />, onSelect: () => onSaveStyle() }] : []),
      "separator",
      { label: t("canvas.delete"), icon: <Trash2 size="sm" />, danger: true, onSelect: () => void flow.deleteElements({ nodes: chosen.map((node) => ({ id: node.id })) }) },
    ];
  };
  const board = data?.boards.find((option) => option.id === current);
  // What the chat tells the agent: the board and, as OhMyGame's, the nodes selected on it.
  const selection = nodes.filter((node) => node.selected).map((node) => node.id).join("\n");
  const named = board ? boardName(board.name) : undefined;
  // Clicking a node says the focus again, even when it was selected already: the chat may have taken it off.
  const [clicks, setClicks] = useState(0);
  useEffect(() => {
    if (current && named) onFocus?.({ board: current, name: named, nodes: selection ? selection.split("\n") : [] });
  }, [current, named, selection, clicks, onFocus]);
  useEffect(() => () => onFocus?.(undefined), [onFocus]);

  // Saves moved positions, reparents nodes dragged into or out of groups, and expands groups when children overflow an edge.
  const handleNodeDragStop = (moved: Shown[]) => {
    if (!moved.length) return;
    const all = flow.getNodes();
    const byId = new Map(all.map((node) => [node.id, node]));
    for (const node of moved) byId.set(node.id, node);
    const snapshot = [...byId.values()].map((node) => ({
      id: node.id,
      type: node.data.node.type,
      parentId: node.parentId ?? null,
      position: node.position,
      width: node.measured?.width ?? node.data.node.width ?? SIZED[node.data.node.type]?.width ?? WIDTH,
      height: node.measured?.height ?? node.data.node.height ?? SIZED[node.data.node.type]?.height ?? WIDTH,
    }));
    const edits = planDragEdits(snapshot, new Set(moved.map((node) => node.id)));
    if (edits.length) void change(edits);
  };

  return (
    <Actions.Provider value={actions}>
      <EdgeContext.Provider value={edgeContext}>
      <div
        ref={surface}
        className="canvas-surface"
        onDragOver={(event) => {
          if (!carriesFiles(event)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          setDropping(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) setDropping(false);
        }}
        onDrop={(event) => {
          if (!carriesFiles(event)) return;
          event.preventDefault();
          setDropping(false);
          // Folders are read through their entries, which only last as long as the drop event.
          const dropped = [...event.dataTransfer.items].flatMap((item): Dropped[] => {
            const entry = item.webkitGetAsEntry?.();
            if (entry?.isDirectory) return [{ folder: entry.name, entry: entry as FileSystemDirectoryEntry }];
            const file = item.getAsFile();
            return file ? [file] : [];
          });
          void importFiles(dropped, flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }));
        }}
      >
        <ReactFlow<Shown, Edge>
          className={`canvas-flow canvas-flow-${panning ? "pan" : "pointer"}`}
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onNodeClick={() => setClicks((count) => count + 1)}
          onNodeDragStop={(_event, _node, moved) => handleNodeDragStop(moved)}
          onNodeContextMenu={(event, node) => {
            // A field being written in keeps the browser's own menu (cut, copy, paste).
            if (phone || (event.target as Element).closest("input:not([readonly]), textarea:not([readonly]), [contenteditable=true]")) return;
            event.preventDefault();
            if (!node.selected) setNodes((list) => list.map((each) => (each.selected === (each.id === node.id) ? each : { ...each, selected: each.id === node.id })));
            setContextMenu({ x: event.clientX, y: event.clientY, node });
          }}
          onEdgeContextMenu={openEdgeMenu}
          onEdgeMouseEnter={(_event, edge) => enterEdge(edge.id)}
          onEdgeMouseMove={(_event, edge) => moveEdge(edge.id)}
          onEdgeMouseLeave={() => leaveEdge()}
          onPaneContextMenu={(event) => {
            if (phone || panning) return;
            event.preventDefault();
            setContextMenu({ x: event.clientX, y: event.clientY, at: flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }) });
          }}
          onConnect={(connection: Connection) => void change([{ op: "connect", from: connection.source, to: connection.target }])}
          onNodesDelete={(gone) => void change(gone.map((node) => ({ op: "remove", id: node.id })))}
          onEdgesDelete={(gone) => {
            // Removing a node takes its lines too; only lines removed alone are disconnects.
            const left = gone.filter((line) => nodes.some((node) => node.id === line.source) && nodes.some((node) => node.id === line.target) && !nodes.some((node) => node.selected && (node.id === line.source || node.id === line.target)));
            if (left.length)
              void change(left.map((line) => ({ op: "disconnect", from: line.source, to: line.target })));
          }}
          nodesDraggable={!phone && !panning}
          nodesConnectable={!phone && !panning}
          elementsSelectable={!panning}
          selectionOnDrag={!phone && !panning}
          selectionKeyCode={null}
          multiSelectionKeyCode={["Shift", "Meta", "Control"]}
          panActivationKeyCode={null}
          panOnDrag={phone || panning ? [0, 1] : [1]}
          panOnScroll={!phone}
          zoomOnScroll={phone}
          zoomOnPinch
          zoomOnDoubleClick={false}
          connectOnClick={false}
          onDoubleClick={(event) => {
            if (phone || panning || !(event.target as Element).classList.contains("react-flow__pane")) return;
            setAddMenu({ x: event.clientX, y: event.clientY, at: flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }) });
          }}
          onMoveStart={() => (setAddMenu(undefined), setPortMenu(undefined), setContextMenu(undefined))}
          deleteKeyCode={phone ? null : ["Backspace", "Delete"]}
          minZoom={0.1}
          maxZoom={2}
          proOptions={{ hideAttribution: true }}
          connectionLineStyle={CONNECTION_LINE_STYLE}
        >
          <svg className="canvas-edge-defs" aria-hidden="true">
            <defs>
              <marker id={edgeContext.arrow} viewBox="-10 -10 20 20" refX="0" refY="0" markerWidth="12" markerHeight="12" orient="auto-start-reverse">
                <polyline className="canvas-edge-arrow" points="-5,-4 0,0 -5,4 -5,-4" strokeLinecap="round" strokeLinejoin="round" />
              </marker>
              <marker id={edgeContext.arrowHover} viewBox="-10 -10 20 20" refX="0" refY="0" markerWidth="12" markerHeight="12" orient="auto-start-reverse">
                <polyline className="canvas-edge-arrow is-hovered" points="-5,-4 0,0 -5,4 -5,-4" strokeLinecap="round" strokeLinejoin="round" />
              </marker>
              <marker id={edgeContext.arrowSelected} viewBox="-10 -10 20 20" refX="0" refY="0" markerWidth="12" markerHeight="12" orient="auto-start-reverse">
                <polyline className="canvas-edge-arrow is-selected" points="-5,-4 0,0 -5,4 -5,-4" strokeLinecap="round" strokeLinejoin="round" />
              </marker>
            </defs>
          </svg>
          <Background variant={BackgroundVariant.Dots} gap={24} size={1} color="var(--canvas-grid)" />
          <ZoomVariable target={surface} />
          {showSelectionToolbar && (
            <NodeToolbar nodeId={[...picked]} isVisible position={Position.Top} offset={selectedGroups.length ? 30 : 10} className="canvas-batch-toolbar nodrag nopan nowheel">
              {offerBatch && (
                <button type="button" className="canvas-batch-button" disabled={batch.some((node) => node.data.run?.status === "running")} onClick={() => void runBatch()}>
                  <Play size="md" aria-hidden="true" />
                  <span>{t("canvas.runSelected", { count: batch.length })}</span>
                </button>
              )}
              {canGroupSelected && (
                <button type="button" className="canvas-batch-button" data-tooltip={shortcut("G")} onClick={() => void groupNodes(selectedNodes)}>
                  <WindowFrame size="md" aria-hidden="true" />
                  <span>{t("canvas.group")}</span>
                </button>
              )}
              {canUngroupSelected && (
                <button type="button" className="canvas-batch-button" data-tooltip={shortcut("G", true)} onClick={() => void ungroupNodes(selectedGroups)}>
                  <WindowFrame size="md" aria-hidden="true" />
                  <span>{t("canvas.ungroup")}</span>
                </button>
              )}
              {singleSelectedGroup && (
                <button type="button" className="canvas-batch-button" onClick={() => renameNode(singleSelectedGroup.data.node)}>
                  <Pencil size="md" aria-hidden="true" />
                  <span>{t("canvas.rename")}</span>
                </button>
              )}
            </NodeToolbar>
          )}
          <Panel className="canvas-toolbar" position="bottom-center">
            {!phone && (
              <>
                <DropdownMenu
                  placement="top-start"
                  items={[
                    ...addItems(),
                    "separator",
                    { label: t("mediaPicker.fromAssets"), icon: <Layers3 size="sm" />, disabled: importing, onSelect: () => setPicking(true) },
                    { label: t("canvas.upload"), icon: <Upload size="sm" />, disabled: importing, onSelect: () => picker.current?.click() },
                  ]}
                  trigger={(props) => (
                    <button {...props} type="button" aria-label={t("canvas.add")} data-tooltip={t("canvas.add")}>
                      <Plus size="md" />
                    </button>
                  )}
                />
                <button type="button" aria-label={t("canvas.undo")} data-tooltip={t("canvas.undo")} disabled={!steps.undo} onClick={() => void undo()}>
                  <Undo2 size="md" />
                </button>
                <button type="button" aria-label={t("canvas.redo")} data-tooltip={t("canvas.redo")} disabled={!steps.redo} onClick={() => void redo()}>
                  <Redo2 size="md" />
                </button>
                <span className="canvas-toolbar-separator" aria-hidden="true" />
                <button className={mode === "pointer" ? "is-active" : undefined} type="button" data-tooltip={t("canvas.select")} aria-label={t("canvas.select")} aria-pressed={mode === "pointer"} onClick={() => setMode("pointer")}>
                  <MousePointer2 size="md" />
                </button>
                <button className={mode === "pan" ? "is-active" : undefined} type="button" data-tooltip={t("canvas.pan")} aria-label={t("canvas.pan")} aria-pressed={mode === "pan"} onClick={() => setMode("pan")}>
                  <Hand size="md" />
                </button>
                <span className="canvas-toolbar-separator" aria-hidden="true" />
              </>
            )}
            <ZoomMenu />
          </Panel>
          <FirstFit key={data?.board?.id} />
        </ReactFlow>
        {/* Always there, as OhMyGame's: it names the board even when there is one. */}
        {data && board && current && (
          <div className="canvas-board-picker">
            <BoardMenu client={client} boards={data.boards} current={current} onPick={setBoardId} onFailed={say} />
          </div>
        )}
        <MenuAtPoint point={addMenu} items={[{ heading: t("canvas.addNode") }, ...(addMenu ? addItems(addMenu.at) : [])]} onClose={() => setAddMenu(undefined)} />
        <MenuAtPoint
          point={portMenu}
          items={portMenu ? [{ heading: t(portMenu.port === "source" ? "canvas.continueFromNode" : "canvas.addContext") }, ...addItems(undefined, portMenu)] : []}
          onClose={() => setPortMenu(undefined)}
        />
        <MenuAtPoint point={contextMenu} items={contextMenu ? contextItems(contextMenu) : []} onClose={() => setContextMenu(undefined)} />
        {picking && (
          <MediaPicker
            title={t("mediaPicker.fromAssets")}
            root={root}
            multiple={{ max: MAX_PICKED, action: (count) => t("mediaPicker.add", { count }) }}
            onClose={() => setPicking(false)}
            onPick={(items) => {
              setPicking(false);
              // This project's files stay where they are; another project's are copied in by canvas import.
              void importFiles(items.map((item) => (item instanceof File ? item : { path: `${item.root}/${item.path}` })));
            }}
          />
        )}
        {pickingRefsFor && (() => {
          const live = saved(pickingRefsFor.node.id);
          if (!live) return null;
          const field = live.type === "video" ? "references" : "images";
          const currentList = live.data[field];
          const remaining = pickingRefsFor.max - (Array.isArray(currentList) ? currentList.length : 0);
          if (remaining <= 0) return null;
          return (
            <MediaPicker
              title={t("canvas.addReferences")}
              root={root}
              kinds={pickingRefsFor.kinds}
              upload={pickingRefsFor.kinds.map((kind) => `${kind}/*`).join(",")}
              multiple={{ max: remaining, action: (count) => t("mediaPicker.add", { count }) }}
              onClose={() => setPickingRefsFor(undefined)}
              onPick={(items) => {
                const target = live;
                const max = pickingRefsFor.max;
                setPickingRefsFor(undefined);
                void attachReferences(target, max, items);
              }}
            />
          );
        })()}
        <input
          ref={picker}
          className="visually-hidden"
          type="file"
          multiple
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => {
            void importFiles([...(event.target.files ?? [])]);
            event.target.value = "";
          }}
        />
        {dropping && (
          <div className="canvas-file-drop-overlay">
            <Upload size="md" />
            <span>{t("canvas.dropFiles")}</span>
          </div>
        )}
        {importing && (
          <div className="canvas-file-import-status" role="status">
            <Spinner size={14} />
            <span>{t("canvas.importing")}</span>
          </div>
        )}
        {pickingDoc && (
          <CanvasDocumentPicker
            paths={markdownPaths}
            main={mainDocument}
            onClose={() => setPickingDoc(undefined)}
            onPick={(docPath) => {
              const target = pickingDoc;
              setPickingDoc(undefined);
              void placeNode("document", { path: docPath }, target.at, target.from);
            }}
            onCreate={() => {
              const target = pickingDoc;
              setPickingDoc(undefined);
              void createAndPlaceDocument(target.at, target.from);
            }}
          />
        )}
        {renaming && (() => {
          const initial = nodeDisplayName(renaming, data);
          return (
            <NameDialog
              initial={initial}
              title={t("canvas.renameNode")}
              maxLength={200}
              onClose={() => setRenaming(undefined)}
              onSave={async (next) => {
                if (next === initial) return;
                const editOp =
                  renaming.type === "group"
                    ? { op: "update", id: renaming.id, title: next, data: { name: next } }
                    : renaming.type === "table"
                      ? { op: "table", id: renaming.id, title: next }
                      : { op: "update", id: renaming.id, title: next };
                await change([editOp]);
              }}
            />
          );
        })()}
        {confirmDialog}
        {(failed || data?.issues.length) && (
          <div className="canvas-issues" role="status">
            {failed && <p className="is-error">{failed}</p>}
            {data?.issues.map((issue) => (
              <p key={issue}>{issue}</p>
            ))}
          </div>
        )}
      </div>
      </EdgeContext.Provider>
    </Actions.Provider>
  );
}

const CONNECTION_LINE_STYLE = { stroke: "var(--canvas-edge-color)", strokeWidth: 1.5 };

type EdgeRef = Pick<Edge, "id" | "source" | "target">;

const EdgeContext = createContext<{ hovered?: { id: string; ready: boolean }; enter(id: string, immediate?: boolean): void; leave(): void; openMenu(event: React.MouseEvent, edge: EdgeRef): void; arrow: string; arrowHover: string; arrowSelected: string }>({
  enter() {},
  leave() {},
  openMenu() {},
  arrow: "",
  arrowHover: "",
  arrowSelected: "",
});

/** A connection line with CSS hover/selected highlight, a generous hit area, and a midpoint disconnect button. */
const CanvasEdge = memo(function CanvasEdge({ id, source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, selected }: EdgeProps) {
  const { readOnly, change } = useContext(Actions);
  const { hovered, enter, leave, openMenu, arrow, arrowHover, arrowSelected } = useContext(EdgeContext);
  const [edgePath, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const isHovered = hovered?.id === id;
  const showDelete = !readOnly && (Boolean(selected) || (isHovered && hovered.ready));
  const markerEnd = selected ? `url(#${arrowSelected})` : isHovered ? `url(#${arrowHover})` : `url(#${arrow})`;
  return (
    <>
      <BaseEdge id={id} path={edgePath} className={isHovered ? "is-hovered" : undefined} markerEnd={markerEnd} interactionWidth={32} />
      {showDelete && (
        <EdgeLabelRenderer>
          <div
            className="canvas-edge-actions nodrag nopan"
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px) scale(var(--canvas-chrome-scale, 1))` }}
            onMouseEnter={() => enter(id, true)}
            onMouseLeave={leave}
            onContextMenu={(event) => openMenu(event, { id, source, target })}
          >
            <button
              type="button"
              className="canvas-edge-delete"
              aria-label={t("canvas.disconnect")}
              title={t("canvas.disconnect")}
              onFocus={() => enter(id, true)}
              onClick={(event) => {
                event.stopPropagation();
                void change([{ op: "disconnect", from: source, to: target }]);
              }}
            >
              <Scissors size="md" aria-hidden="true" />
            </button>
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
});

/** Tells the CSS the zoom, so a node's label, frame and handles keep their size on screen. */
function ZoomVariable({ target }: { target: React.RefObject<HTMLDivElement | null> }) {
  const { zoom } = useViewport();
  useLayoutEffect(() => {
    target.current?.style.setProperty("--canvas-zoom", String(zoom));
  }, [target, zoom]);
  return null;
}

/** OhMyGame's fits leave a fifth of the view around the nodes (`padding: 0.2` in React Flow 12); 13 counts a number in pixels. */
const FIT_PADDING = "10%";
const FIT_SETTLE_MS = 600;
const FIT_LIMIT_MS = 5000;
const sameView = (a: Viewport, b: Viewport) => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.zoom - b.zoom) < 0.001;

/**
 * As OhMyGame's InitialCanvasView: fits a board when it is shown. Pictures and text size their nodes as they load,
 * so it fits again each time a node's size changes, until the sizes settle, the person moves the view, or a few
 * seconds pass. Keyed by the board, so another board fits too.
 */
function FirstFit() {
  const initialized = useNodesInitialized();
  const width = useViewportStore((state) => state.width);
  const height = useViewportStore((state) => state.height);
  const sizes = useNodesStore((state) => {
    let key = "";
    for (const node of state.nodeLookup.values()) key += `${node.id}:${node.measured.width ?? 0}x${node.measured.height ?? 0};`;
    return key;
  });
  const { fitView, getViewport } = useReactFlow();
  const fitted = useRef<Viewport>(undefined);
  const done = useRef(false);
  const settle = useRef<ReturnType<typeof setTimeout>>(undefined);
  const limit = useRef<ReturnType<typeof setTimeout>>(undefined);
  const finish = useCallback(() => {
    done.current = true;
    clearTimeout(settle.current);
    clearTimeout(limit.current);
  }, []);
  useEffect(() => finish, [finish]);
  useEffect(() => {
    if (done.current || !initialized || width <= 0 || height <= 0) return;
    if (fitted.current && !sameView(getViewport(), fitted.current)) return finish();
    let disposed = false;
    void fitView({ padding: FIT_PADDING, maxZoom: 1 }).then((ok) => {
      if (disposed || done.current || !ok) return;
      limit.current ??= setTimeout(finish, FIT_LIMIT_MS);
      fitted.current = getViewport();
      clearTimeout(settle.current);
      settle.current = setTimeout(finish, FIT_SETTLE_MS);
    });
    return () => {
      disposed = true;
    };
  }, [initialized, width, height, sizes, fitView, getViewport, finish]);
  return null;
}

function ZoomMenu() {
  const { zoomIn, zoomOut, zoomTo, fitView } = useReactFlow();
  const { zoom } = useViewport();
  return (
    <DropdownMenu
      placement="top"
      items={[
        { label: t("canvas.zoomIn"), icon: <Plus size="sm" />, onSelect: () => void zoomIn() },
        { label: t("canvas.zoomOut"), icon: <Minus size="sm" />, onSelect: () => void zoomOut() },
        "separator",
        { label: t("canvas.actualSize"), onSelect: () => void zoomTo(1) },
        { label: t("canvas.fit"), icon: <Maximize size="sm" />, onSelect: () => void fitView({ padding: FIT_PADDING, maxZoom: 1 }) },
      ]}
      trigger={(props) => (
        <button {...props} type="button" className="canvas-zoom-value" aria-label={t("canvas.zoom")}>
          {Math.round(zoom * 100)}%<ChevronDown size="sm" />
        </button>
      )}
    />
  );
}

function CanvasDocumentPicker({ paths, main, onClose, onPick, onCreate }: { paths: string[]; main?: string; onClose: () => void; onPick: (path: string) => void; onCreate: () => void }) {
  const [query, setQuery] = useState("");
  const term = query.trim().toLocaleLowerCase();
  const shown = term ? paths.filter((item) => item.toLocaleLowerCase().includes(term)) : paths;
  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title={t("designDoc.pickDocument")}
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" icon={<Plus size="sm" />} onClick={onCreate}>
            {t("designDoc.newDocument")}
          </Button>
        </>
      }
    >
      <div className="canvas-doc-picker">
        <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("designDoc.pickPlaceholder")} />
        <div className="canvas-doc-picker-list">
          {shown.map((item) => (
            <button key={item} type="button" className="canvas-doc-picker-item" onClick={() => onPick(item)}>
              <FileText size="sm" aria-hidden="true" />
              <span className="canvas-doc-picker-meta">
                <span className="canvas-doc-picker-title">{documentTitle(item)}</span>
                <span className="canvas-doc-picker-path">{item === main ? `${t("canvasDoc.main")} · ${item}` : item}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
    </Dialog>
  );
}

const NODE_TYPES = { media: MediaNode, text: TextNode, document: DocumentNode, table: TableNode, file: FileNode, group: GroupNode, other: OtherNode };
const EDGE_TYPES = { default: CanvasEdge };

function nodeDisplayName(node: CanvasNode, data?: CanvasBoardData): string {
  if (node.title) return node.title;
  if (node.type === "group") return (typeof node.data.name === "string" && node.data.name) || t("canvas.group");
  if (node.type === "document") return typeof node.data.path === "string" ? documentTitle(node.data.path) : t("canvas.kind.document");
  if (node.type === "file") {
    const filePath = typeof node.data.path === "string" ? node.data.path : "";
    return filePath.split("/").at(-1) || t(node.data.directory === true ? "canvas.folder" : "canvas.file");
  }
  if (node.type === "table") {
    const tableId = typeof node.data.tableId === "string" ? node.data.tableId : undefined;
    return (tableId && data?.tables?.[tableId]?.title) || t("canvas.kind.table");
  }
  if (node.type === "text") return t("canvas.kind.text");
  const assetPath = typeof node.data.assetId === "string" ? data?.assets[node.data.assetId]?.path : undefined;
  const kind = mediaKind(node, assetPath);
  const tone = kind === "image" || kind === "video" || kind === "audio" ? kind : "model";
  return t(`canvas.kind.${tone}`);
}
