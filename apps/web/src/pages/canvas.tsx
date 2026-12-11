// The project's canvas: OhMyGame's boards drawn with React Flow. Everything it
// shows comes from `canvas_board` and is read again on `canvas.changed`; every change goes through the same
// entries agents use (`canvas edit`, `canvas gen`), so the agent and the person see each other's work.
import "@xyflow/react/dist/base.css";
import type { EngineClient } from "@omg/client";
import type { CanvasBoardData, CanvasChangedEvent, CanvasNode } from "@omg/protocol";
import { Background, BackgroundVariant, type Connection, type Edge, MarkerType, NodeToolbar, Panel, Position, ReactFlow, ReactFlowProvider, useNodesInitialized, useReactFlow, useNodesStore, useViewportStore, type Viewport } from "@xyflow/react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { fileOfUrl, fileUrl, onNewEvents, upload } from "../engine.ts";
import { t } from "../i18n.ts";
import { Box, ChevronDown, Clipboard, Columns2, Copy, Download, FileText, Film, Hand, type IconComponent, Image, Layers3, Maximize, Minus, MousePointer2, Music2, Play, Plus, Skill, Redo2, Trash2, Type, Undo2, Upload, WandSparkles, WindowFrame } from "../icons.ts";
import { download } from "../download.ts";
import { shortcut } from "../command-menu.tsx";
import { DropdownMenu, MenuAtPoint, type MenuEntry, Spinner, useConfirm } from "../ui/index.ts";
import { BoardMenu, boardName } from "./canvas-boards.tsx";
import { Actions, DocumentNode, FileNode, GEN_MEDIA, GroupNode, type MediaModel, MediaNode, OtherNode, type PortMenu, type Shown, TextNode, WIDTH } from "./canvas-nodes.tsx";
import { TableNode } from "./canvas-table.tsx";
import { filesInEntry } from "../pick.ts";
import { zipFiles } from "../zip.ts";
import { pathName } from "../paths.ts";
import { MediaPicker } from "./media-picker.tsx";
import { type MediaTool, runTool, useMediaTools } from "../media-tools.ts";

/** What "From assets" puts on the board at once, as many as canvas import takes. */
const MAX_PICKED = 20;

/** What `models` says about one kind. */
interface Listed {
  name: string;
  label?: string;
  node: { provider: string; id: string };
  settings: MediaModel["settings"];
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
function lines(board: CanvasBoardData["board"]): { id: string; source: string; target: string }[] {
  if (!board) return [];
  const ids = new Set(board.nodes.map((node) => node.id));
  const read = board.nodes.flatMap((node) => reads(node).filter((source) => ids.has(source)).map((source) => ({ id: `reads:${node.id}:${source}`, source, target: node.id })));
  return [...read, ...board.edges.map((edge) => ({ id: edge.id, source: edge.source, target: edge.target }))];
}


/** A file dropped or uploaded, a folder dropped, or a file on this computer by its path (one picked from a project). */
type Dropped = File | { folder: string; entry: FileSystemDirectoryEntry } | { path: string };

const MEDIA = new Set(["image", "video", "audio", "model-3d", "animate-3d"]);
const kind = (type: string) => (MEDIA.has(type) ? "media" : type === "text" || type === "group" || type === "document" || type === "table" || type === "file" ? type : "other");
/** What Add, a double-click on the board and a node's ports make, as the old app's, without its 3D animation or plugin nodes. */
type AddType = "text" | "document" | "table" | "image" | "video" | "audio" | "model-3d";
const ADDABLE: { type: AddType; icon: IconComponent; label: string }[] = [
  { type: "text", icon: Type, label: "canvas.kind.text" },
  { type: "document", icon: FileText, label: "canvas.kind.document" },
  { type: "table", icon: Columns2, label: "canvas.kind.table" },
  { type: "image", icon: Image, label: "canvas.kind.image" },
  { type: "video", icon: Film, label: "canvas.kind.video" },
  { type: "audio", icon: Music2, label: "canvas.kind.audio" },
  { type: "model-3d", icon: Box, label: "canvas.kind.model" },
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
  if (to === "video") return image || from === "video";
  return false;
}
const readType = (node: CanvasNode) => (node.type === "asset" ? String(node.data.mediaType ?? "") : node.type);

/** Sizes of the nodes people size, when the board doesn't say (the engine's RESIZABLE). */
const SIZED: Record<string, { width: number; height: number }> = { text: { width: WIDTH, height: 120 }, group: { width: 480, height: 320 }, document: { width: 320, height: 360 }, table: { width: 640, height: 360 } };

/** Nodes copied on a canvas, pasted on any board of the same project (their files are that project's). */
let copied: { root: string; nodes: CanvasNode[] } | undefined;
/** A document's, a table's or a group's copy would share what it holds; those aren't copied. */
const copyable = (node: CanvasNode) => !["document", "table", "group"].includes(node.type);

/** Media nodes in `nodes` that are selected directly or belong to a selected group. */
const batchable = (nodes: Shown[], picked: Set<string>) =>
  nodes.filter((node) => GEN_MEDIA[node.data.node.type] && (picked.has(node.id) || (node.parentId !== undefined && picked.has(node.parentId))));

/** Stable deep equality for JSON-serializable board records so unchanged nodes keep their object identity across reloads. */
function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Reuses the previous edge list when the board's lines haven't changed. */
function syncEdges(board: CanvasBoardData["board"], before: Edge[]): Edge[] {
  const next = lines(board);
  if (next.length === before.length && next.every((edge, index) => edge.id === before[index]?.id && edge.source === before[index]?.source && edge.target === before[index]?.target)) return before;
  return next;
}

/** The board as React Flow draws it; what the person is dragging keeps the place they are giving it, and unchanged nodes keep their identity for `React.memo`. */
function toFlow(data: CanvasBoardData, root: string, before: Shown[], fresh = false): Shown[] {
  const kept = new Map(before.map((node) => [node.id, node]));
  const next = (data.board?.nodes ?? []).map((node) => {
    const old = kept.get(node.id);
    const assetId = typeof node.data.assetId === "string" ? node.data.assetId : undefined;
    const asset = assetId ? data.assets[assetId] : undefined;
    const type = kind(node.type);
    const position = old?.dragging ? old.position : node.position;
    const parentId = node.parentId || undefined;
    const sized = SIZED[node.type];
    const width = sized ? (node.width ?? sized.width) : undefined;
    const height = sized ? (node.height ?? sized.height) : undefined;
    const nextData: Shown["data"] = {
      node,
      ...(asset ? (asset.missing ? { missing: asset.path } : { file: fileUrl(root, asset.path) }) : {}),
      ...(data.runs[node.id] ? { run: data.runs[node.id] } : {}),
      ...(data.versions[node.id] ? { versions: data.versions[node.id] } : {}),
      ...(typeof node.data.documentId === "string" && data.documents?.[node.data.documentId] ? { document: data.documents[node.data.documentId] } : {}),
      ...(typeof node.data.tableId === "string" && data.tables?.[node.data.tableId] ? { table: data.tables[node.data.tableId] } : {}),
      ...(typeof node.data.path === "string" && data.files?.[node.data.path] ? { stats: data.files[node.data.path] } : {}),
    };
    if (
      !fresh &&
      old &&
      old.type === type &&
      old.position.x === position.x &&
      old.position.y === position.y &&
      old.parentId === parentId &&
      old.style?.width === width &&
      old.style?.height === height &&
      old.data.file === nextData.file &&
      old.data.missing === nextData.missing &&
      sameJson(old.data.node, nextData.node) &&
      sameJson(old.data.run, nextData.run) &&
      sameJson(old.data.versions, nextData.versions) &&
      sameJson(old.data.document, nextData.document) &&
      sameJson(old.data.table, nextData.table) &&
      sameJson(old.data.stats, nextData.stats)
    ) {
      return old;
    }
    return {
      id: node.id,
      type,
      position,
      ...(parentId ? { parentId } : {}),
      ...(sized ? { style: { width, height } } : {}),
      selected: old?.selected ?? false,
      dragging: old?.dragging ?? false,
      data: nextData,
    };
  });
  if (next.length === before.length && next.every((node, index) => node === before[index])) return before;
  return next;
}

/** The board shown and the nodes selected on it, for the chat to tell the agent; undefined once the canvas closes. */
export type CanvasFocus = { board: string; name: string; nodes: string[] } | undefined;

/** `onSaveStyle`: "Save style as Skill" was picked for the selected pictures, which the chat then carries. */
export function Canvas({ client, root, phone, onFocus, onSaveStyle }: { client: EngineClient; root: string; phone: boolean; onFocus?: (focus: CanvasFocus) => void; onSaveStyle?: () => void }) {
  return (
    <ReactFlowProvider>
      <Board client={client} root={root} phone={phone} onFocus={onFocus} onSaveStyle={onSaveStyle} />
    </ReactFlowProvider>
  );
}

function Board({ client, root, phone, onFocus, onSaveStyle }: { client: EngineClient; root: string; phone: boolean; onFocus?: (focus: CanvasFocus) => void; onSaveStyle?: () => void }) {
  const [data, setData] = useState<CanvasBoardData>();
  const [boardId, setBoardId] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const flow = useReactFlow<Shown, Edge>();
  const surface = useRef<HTMLDivElement>(null);
  const moving = useRef(false);
  const say = useCallback((cause: unknown) => setFailed(cause instanceof Error ? cause.message : String(cause)), []);
  const selectNodes = useCallback(
    (ids: string[]) => {
      const target = new Set(ids);
      flow.setNodes((list) => list.map((node) => (node.selected === target.has(node.id) ? node : { ...node, selected: target.has(node.id) })));
    },
    [flow],
  );

  const load = useCallback(async (fresh = false) => {
    try {
      const result = (await client.run("canvas_board", boardId ? { board: boardId } : {})).data as CanvasBoardData;
      setData(result);
      flow.setNodes((before) => toFlow(result, root, before, fresh));
      flow.setEdges((before) => syncEdges(result.board, before));
    } catch (cause) {
      // The board shown was removed (here or elsewhere): show the first.
      if (boardId && (cause as { body?: { code?: string } }).body?.code === "not_found") setBoardId(undefined);
      else say(cause);
    }
  }, [client, boardId, root, say, flow]);

  useEffect(() => {
    void load();
    // Several writes land together (a node, its job, the registry): read once they settle.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onNewEvents((event) => {
      if (event.type !== "canvas.changed") return;
      const changed = event.data as CanvasChangedEvent;
      if (changed.project !== root || (changed.board && boardId && changed.board !== boardId)) return;
      clearTimeout(timer);
      timer = setTimeout(() => void load(), 60);
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [load, root, boardId]);

  const current = data?.board?.id;
  const edit = useCallback(
    async (edits: unknown[]) => {
      setFailed(undefined);
      try {
        const result = await client.run("canvas_edit", { ...(current ? { board: current } : {}), edits });
        return result.data as { added: string[]; undo: unknown[] };
      } catch (cause) {
        say(cause);
        void load(true);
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
  /** What ⌘C and ⌘V do, true when they did it; set below, once copying and pasting are. */
  const clipboardKeys = useRef<{ copy: () => boolean; paste: () => boolean }>({ copy: () => false, paste: () => false });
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
        if (result) void load(true);
      });
    },
    [serial, edit, counted, load],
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
    // Text fields undo their own typing; a canvas out of sight isn't the one meant.
    // A frame (a plugin's panel) keeps its own.
    const mine = (target: Element | null) => !target?.closest("input, textarea, [contenteditable], iframe") && Boolean(surface.current?.offsetParent);
    let keyed = 0;
    // ⌘Z undoes, ⇧⌘Z redoes (Ctrl on Windows and Linux, where Ctrl+Y redoes too); ⌘C and ⌘V copy and paste nodes.
    const onKey = (event: globalThis.KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && (key === "c" || key === "v") && mine(event.target as Element)) {
        // Text selected on the page is the browser's to copy.
        if (key === "c" ? clipboardKeys.current.copy() : clipboardKeys.current.paste()) event.preventDefault();
        return;
      }
      const which = key === "z" ? (event.shiftKey ? "redo" : "undo") : key === "y" && event.ctrlKey && !event.shiftKey ? "redo" : undefined;
      if (!(event.metaKey || event.ctrlKey) || !which || !mine(event.target as Element)) return;
      event.preventDefault();
      keyed = Date.now();
      void step(which);
    };
    // The desktop shell's Edit › Undo and Redo (main.rs), which have the keys on macOS; once, when the page saw them too.
    const onEdit = (event: Event) => {
      const which = (event as CustomEvent<string>).detail;
      if ((which !== "undo" && which !== "redo") || !mine(document.activeElement)) return;
      event.preventDefault();
      if (Date.now() - keyed > 300) void step(which);
    };
    addEventListener("keydown", onKey);
    addEventListener("omg-edit", onEdit);
    return () => {
      removeEventListener("keydown", onKey);
      removeEventListener("omg-edit", onEdit);
    };
  }, [step, phone]);

  const [mediaModels, setMediaModels] = useState<Record<string, MediaModel[] | "loading" | "failed">>({});
  const models = useCallback((media: string) => mediaModels[media] ?? "loading", [mediaModels]);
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
          const listed = (result.data as { media: { models: Listed[] }[] }).media[0]?.models ?? [];
          const shown = listed.map((model) => ({ ...model.node, name: model.label ?? model.name, settings: model.settings, ...(model.default ? { default: true } : {}) }));
          setMediaModels((list) => ({ ...list, [media]: shown }));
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
  // A provider connected or a default changed: the lists shown are asked for again, kept until the new ones come.
  useEffect(
    () =>
      onNewEvents((event) => {
        if (event.type !== "providers.changed") return;
        const shown = [...asked.current];
        asked.current.clear();
        for (const media of shown) loadModels(media);
      }),
    [loadModels],
  );

  const run = useCallback(
    async (node: string) => {
      if (!current) return;
      setFailed(undefined);
      try {
        // A person's click is their yes; the node shows how it goes.
        await client.call("canvas_gen", { board: current, nodes: [node] }, { wait: 0, yes: true });
      } catch (cause) {
        say(cause);
      }
    },
    [client, current, say],
  );

  // Several nodes selected, or a group: the ones in it that make something run together, each after what it reads.
  const [confirm, confirmDialog] = useConfirm();
  const runBatch = useCallback(
    async (list: Shown[]) => {
      if (!current || !(await confirm({ title: t("canvas.runSelectedTitle", { count: list.length }), description: t("canvas.runSelectedDescription"), confirmLabel: t("canvas.run") }))) return;
      setFailed(undefined);
      try {
        await client.call("canvas_gen", { board: current, nodes: list.map((node) => node.id) }, { wait: 0, yes: true });
      } catch (cause) {
        say(cause);
      }
    },
    [client, current, confirm, say],
  );
  /** A node and the ones that read it, and those that read them: what runs again when it changed. */
  const following = (id: string) => {
    const found = new Set([id]);
    const currentEdges = flow.getEdges();
    for (const at of found) for (const edge of currentEdges) if (edge.source === at) found.add(edge.target);
    return flow.getNodes().filter((node) => found.has(node.id) && GEN_MEDIA[node.data.node.type]);
  };

  // A new node: in the middle of the view, where the board was double-clicked, or beside a node and connected to it.
  const add = async (type: AddType, at?: { x: number; y: number }, from?: PortMenu) => {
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
    const title = type === "image" ? t("canvas.newImage") : type === "table" || type === "document" ? t(`canvas.kind.${type}`) : undefined;
    const edits: unknown[] = [{ op: "add", id, type, ...(title ? { title } : {}), position: { x: Math.round(position.x), y: Math.round(position.y) }, ...(anchor?.parentId ? { parentId: anchor.parentId } : {}) }];
    if (from) edits.push(from.port === "source" ? { op: "connect", from: from.node, to: id } : { op: "connect", from: id, to: from.node });
    const added = await change(edits);
    if (added?.length) selectNodes([id]);
  };
  const addItems = (at?: { x: number; y: number }, from?: PortMenu): MenuEntry[] => {
    const anchor = from && saved(from.node);
    return ADDABLE.filter(({ type }) => !anchor || (from.port === "source" ? canRead(readType(anchor), type) : canRead(type, anchor.type))).map(({ type, icon: Icon, label }) => ({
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
      selectNodes(added);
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
      selectNodes(added);
      // Both in sight, the video and the part kept from it, no closer than the view is.
      requestAnimationFrame(() => void flow.fitView({ nodes: [{ id: from }, ...added.map((id) => ({ id }))], maxZoom: flow.getZoom(), padding: FIT_PADDING }));
    },
    [flow, client, current, load, selectNodes, serial, record],
  );

  const mainDocument = data?.mainDocument;
  const setMain = useCallback(
    async (document: string) => {
      try {
        await client.run("canvas_document", { document, main: true });
      } catch (cause) {
        say(cause);
      }
    },
    [client, say],
  );
  const openPort = useCallback((menu: PortMenu) => setPortMenu(menu), []);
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
  const actions = useMemo(() => ({ boardId: current ?? "", root, readOnly: phone, change, run, models, loadModels, placeBeside, openPort, tools, applyTool, mainDocument, setMain }), [current, root, phone, change, run, models, loadModels, placeBeside, openPort, tools, applyTool, mainDocument, setMain]);
  // As OhMyGame's: right-click on the board offers what Add does and Undo; on a node, what can be done with the selected
  // ones (a picture's style saved as a Skill among them).
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; at?: { x: number; y: number }; node?: Shown }>();
  // The board as its file has it.
  const saved = (id: string) => data?.board?.nodes.find((node) => node.id === id);
  // Copies of nodes, selected; Undo takes them off. Beside the originals, or with the first where `at` says; in their
  // group only while it is on this board. A copy reads the copy of a node copied with it, else the node on this board,
  // else nothing.
  const place = async (originals: CanvasNode[], at?: { x: number; y: number }) => {
    const first = originals[0];
    if (!first) return;
    const shift = at ? { x: at.x - first.position.x, y: at.y - first.position.y } : { x: 40, y: 40 };
    const ids = new Map(originals.map((node) => [node.id, `${node.type}-${crypto.randomUUID().slice(0, 8)}`]));
    const copies = originals.map(({ id, type, title, description, position, width, height, parentId, data: fields }) => {
      const kept = parentId && !at && saved(parentId) ? parentId : undefined;
      const data = readsOn(fields, (read) => ids.get(read) ?? (saved(read) ? read : undefined));
      return { op: "add", id: ids.get(id), type, position: { x: Math.round(position.x + shift.x), y: Math.round(position.y + shift.y) }, data, ...(title ? { title } : {}), ...(description ? { description } : {}), ...(width ? { width } : {}), ...(height ? { height } : {}), ...(kept ? { parentId: kept } : {}) };
    });
    const added = await change(copies);
    if (added?.length) selectNodes(added);
  };
  const copy = (ids: string[]) => {
    const chosen = ids.flatMap((id) => saved(id) ?? []).filter(copyable);
    if (chosen.length) copied = { root, nodes: chosen };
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
  clipboardKeys.current = {
    copy: () => {
      const chosen = flow.getNodes().filter((node) => node.selected);
      if (!chosen.length || document.getSelection()?.toString()) return false;
      copy(chosen.map((node) => node.id));
      return true;
    },
    paste: () => {
      if (!pasteable()) return false;
      paste();
      return true;
    },
  };
  /** Grouped nodes share a group, or none, before they are grouped. */
  const groupable = (chosen: Shown[]) => chosen.length > 1 && chosen.every((node) => node.parentId === chosen[0]!.parentId && !chosen.some((other) => other.id === node.parentId));
  const contextItems = (menu: { at?: { x: number; y: number }; node?: Shown }): MenuEntry[] => {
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
    const currentNodes = flow.getNodes();
    const chosen = menu.node.selected ? currentNodes.filter((node) => node.selected) : [menu.node];
    const batch = batchable(currentNodes, new Set(chosen.map((node) => node.id)));
    const copies = chosen.every((node) => copyable(node.data.node));
    const one = chosen.length === 1 ? chosen[0] : undefined;
    const files = chosen.flatMap((node) => (node.data.file ? [node.data.file] : []));
    const running: MenuEntry[] = batch.length > 1 ? [{ label: t("canvas.runSelected", { count: batch.length }), icon: <Play size="sm" />, onSelect: () => void runBatch(batch) }] : one && GEN_MEDIA[one.data.node.type] ? [{ label: t("canvas.run"), icon: <Play size="sm" />, disabled: one.data.run?.status === "running", onSelect: () => void run(one.id) }] : [];
    const chain = one && batch.length <= 1 ? following(one.id) : [];
    if (chain.length > 1 || (chain.length === 1 && chain[0] !== one)) running.push({ label: t("canvas.runFromHere"), icon: <Play size="sm" />, disabled: chain.some((node) => node.data.run?.status === "running"), onSelect: () => void runBatch(chain) });
    const path = one?.data.file && fileOfUrl(one.data.file);
    const kind = one && GEN_MEDIA[one.data.node.type];
    const usable = path && kind ? tools.filter((tool) => tool.media.includes(kind as MediaTool["media"][number])) : [];
    const pictures = onSaveStyle && chosen.every((node) => node.data.node.type === "image" && node.data.file);
    return [
      ...running,
      ...(copies
        ? [
            { label: t("canvas.copy"), icon: <Copy size="sm" />, shortcut: shortcut("C"), onSelect: () => copy(chosen.map((node) => node.id)) },
            { label: t("canvas.duplicate"), icon: <Layers3 size="sm" />, onSelect: () => void place(chosen.flatMap((node) => saved(node.id) ?? [])) },
          ]
        : []),
      ...(groupable(chosen) ? [{ label: t("canvas.group"), icon: <WindowFrame size="sm" />, onSelect: () => void change([{ op: "group", ids: chosen.map((node) => node.id), name: t("canvas.group") }]) }] : []),
      // A group taken away leaves what it held where it was.
      ...(one?.data.node.type === "group" ? [{ label: t("canvas.ungroup"), icon: <WindowFrame size="sm" />, onSelect: () => void change([{ op: "remove", id: one.id }]) }] : []),
      ...usable.map((tool) => ({ label: tool.title, icon: <WandSparkles size="sm" />, onSelect: () => void applyTool(one!.id, tool.name, path!) })),
      ...(files.length ? [{ label: t("canvas.download"), icon: <Download size="sm" />, onSelect: () => files.forEach((file) => download(file, pathName(fileOfUrl(file) ?? "file"))) }] : []),
      ...(pictures ? [{ label: t("chat.saveStyleSkill"), icon: <Skill size="sm" />, onSelect: () => onSaveStyle() }] : []),
      "separator",
      { label: t("canvas.delete"), icon: <Trash2 size="sm" />, danger: true, onSelect: () => void flow.deleteElements({ nodes: chosen.map((node) => ({ id: node.id })) }) },
    ];
  };
  const empty = data && !data.board?.nodes.length;
  const board = data?.boards.find((option) => option.id === current);
  const named = board ? boardName(board.name) : undefined;
  // Clicking a node reports the focus again even if it was already selected, without re-rendering Board.
  const onNodeClick = useCallback(
    (_event: unknown, clicked: Shown) => {
      if (!current || !named) return;
      const selected = flow.getNodes().filter((node) => node.selected).map((node) => node.id);
      const ids = selected.includes(clicked.id) ? selected : [...selected, clicked.id];
      onFocus?.({ board: current, name: named, nodes: ids });
    },
    [current, named, flow, onFocus],
  );
  useEffect(() => () => onFocus?.(undefined), [onFocus]);

  const onMoveStart = useCallback(() => {
    moving.current = true;
    surface.current?.classList.add("is-moving");
    setAddMenu(undefined);
    setPortMenu(undefined);
    setContextMenu(undefined);
  }, []);
  const onMoveEnd = useCallback((_event: unknown, viewport: Viewport) => {
    moving.current = false;
    surface.current?.classList.remove("is-moving");
    surface.current?.style.setProperty("--canvas-zoom", String(viewport.zoom));
  }, []);
  const onNodeDragStop = useCallback(
    (_event: unknown, _node: Shown, moved: Shown[]) => void change(moved.map((node) => ({ op: "update", id: node.id, position: { x: Math.round(node.position.x), y: Math.round(node.position.y) } }))),
    [change],
  );
  const onConnect = useCallback((connection: Connection) => void change([{ op: "connect", from: connection.source, to: connection.target }]), [change]);
  const onNodesDelete = useCallback((gone: Shown[]) => void change(gone.map((node) => ({ op: "remove", id: node.id }))), [change]);
  const onEdgesDelete = useCallback(
    (gone: Edge[]) => {
      // Removing a node takes its lines too; only lines removed alone are disconnects.
      const currentNodes = flow.getNodes();
      const left = gone.filter((line) => currentNodes.some((node) => node.id === line.source) && currentNodes.some((node) => node.id === line.target) && !currentNodes.some((node) => node.selected && (node.id === line.source || node.id === line.target)));
      if (left.length) void change(left.map((line) => ({ op: "disconnect", from: line.source, to: line.target })));
    },
    [flow, change],
  );

  return (
    <Actions.Provider value={actions}>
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
          defaultNodes={EMPTY_NODES}
          defaultEdges={EMPTY_EDGES}
          nodeTypes={NODE_TYPES}
          onlyRenderVisibleElements
          onNodeClick={onNodeClick}
          onNodeDragStop={onNodeDragStop}
          onNodeContextMenu={(event, node) => {
            // A field being written in keeps the browser's own menu (cut, copy, paste).
            if (phone || (event.target as Element).closest("input:not([readonly]), textarea:not([readonly]), [contenteditable=true]")) return;
            event.preventDefault();
            if (!node.selected) selectNodes([node.id]);
            setContextMenu({ x: event.clientX, y: event.clientY, node });
          }}
          onPaneContextMenu={(event) => {
            if (phone || panning) return;
            event.preventDefault();
            setContextMenu({ x: event.clientX, y: event.clientY, at: flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }) });
          }}
          onConnect={onConnect}
          onNodesDelete={onNodesDelete}
          onEdgesDelete={onEdgesDelete}
          nodesDraggable={!phone && !panning}
          nodesConnectable={!phone && !panning}
          elementsSelectable={!panning}
          selectionOnDrag={!phone && !panning}
          selectionKeyCode={null}
          multiSelectionKeyCode={MULTI_SELECTION_KEYS}
          panActivationKeyCode={null}
          panOnDrag={phone || panning ? PAN_DRAG_ALL : PAN_DRAG_MIDDLE}
          panOnScroll={!phone}
          zoomOnScroll={phone}
          zoomOnPinch
          zoomOnDoubleClick={false}
          connectOnClick={false}
          onDoubleClick={(event) => {
            if (phone || panning || !(event.target as Element).classList.contains("react-flow__pane")) return;
            setAddMenu({ x: event.clientX, y: event.clientY, at: flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }) });
          }}
          onMoveStart={onMoveStart}
          onMoveEnd={onMoveEnd}
          deleteKeyCode={phone ? null : DELETE_KEYS}
          minZoom={0.1}
          maxZoom={2}
          proOptions={PRO_OPTIONS}
          defaultEdgeOptions={EDGE_OPTIONS}
          connectionLineStyle={EDGE_OPTIONS.style}
        >
          <Background variant={BackgroundVariant.Dots} gap={24} size={1} color="var(--canvas-grid)" />
          <ZoomVariable target={surface} moving={moving} />
          <FocusSync board={current} name={named} onFocus={onFocus} />
          {empty && (
            <div className="canvas-flow-empty" role="note">
              <strong>{t(data.boards.length ? "canvas.emptyBoard" : "canvas.noCanvas")}</strong>
            </div>
          )}
          {!phone && <BatchToolbar onRun={runBatch} />}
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
    </Actions.Provider>
  );
}

// Stable React Flow option references so memoized internals never churn on unrelated renders.
const EMPTY_NODES: Shown[] = [];
const EMPTY_EDGES: Edge[] = [];
const MULTI_SELECTION_KEYS = ["Shift", "Meta", "Control"];
const DELETE_KEYS = ["Backspace", "Delete"];
const PAN_DRAG_ALL = [0, 1];
const PAN_DRAG_MIDDLE = [1];
const PRO_OPTIONS = { hideAttribution: true };

// OhMyGame's lines: the muted text colour with an arrow, darker when selected.
const EDGE_OPTIONS = {
  style: { stroke: "var(--canvas-edge-color)", strokeWidth: 1.5 },
  markerEnd: { type: MarkerType.ArrowClosed, width: 12, height: 12, color: "var(--canvas-edge-color)" },
};

/**
 * Tells the CSS the zoom so node frames and handles keep their screen thickness.
 * Subscribes only to zoom (never pan x/y) and defers DOM writes while a wheel/pinch gesture is moving
 * (flushed on `onMoveEnd`), avoiding per-frame full-board style/layout recalculations.
 */
const ZoomVariable = memo(function ZoomVariable({ target, moving }: { target: React.RefObject<HTMLDivElement | null>; moving: React.RefObject<boolean> }) {
  const zoom = useViewportStore((state) => state.transform[2]);
  useLayoutEffect(() => {
    if (!moving.current) target.current?.style.setProperty("--canvas-zoom", String(zoom));
  }, [target, moving, zoom]);
  return null;
});

/** Reports the current board and selected node IDs to chat without re-rendering during node drags. */
const FocusSync = memo(function FocusSync({ board, name, onFocus }: { board?: string; name?: string; onFocus?: (focus: CanvasFocus) => void }) {
  const selection = useNodesStore((state) => {
    let key = "";
    for (const node of state.nodes) {
      if (node.selected) key += key ? `\n${node.id}` : node.id;
    }
    return key;
  });
  useEffect(() => {
    if (board && name) onFocus?.({ board, name, nodes: selection ? selection.split("\n") : [] });
  }, [board, name, selection, onFocus]);
  return null;
});

/** Selection toolbar for batch-running multiple media nodes or a group; ignores position updates during drags. */
const BatchToolbar = memo(function BatchToolbar({ onRun }: { onRun: (list: Shown[]) => Promise<void> }) {
  const flow = useReactFlow<Shown, Edge>();
  const encoded = useNodesStore((state) => {
    const picked = new Set<string>();
    for (const node of state.nodes) if (node.selected) picked.add(node.id);
    if (!picked.size) return "";
    const batch = batchable(state.nodes as Shown[], picked);
    if (!(batch.length > 1 || (batch.length === 1 && !picked.has(batch[0]!.id)))) return "";
    const running = batch.some((node) => node.data.run?.status === "running");
    return JSON.stringify([[...picked], batch.length, running]);
  });
  const parsed = useMemo(() => (encoded ? (JSON.parse(encoded) as [string[], number, boolean]) : undefined), [encoded]);
  if (!parsed) return null;
  const [pickedIds, count, running] = parsed;
  const handleRun = () => {
    const list = batchable(flow.getNodes(), new Set(pickedIds));
    if (list.length) void onRun(list);
  };
  return (
    <NodeToolbar nodeId={pickedIds} isVisible position={Position.Top} offset={10} className="canvas-batch-toolbar nodrag nopan nowheel">
      <button type="button" className="canvas-batch-button" disabled={running} onClick={handleRun}>
        <Play size="md" aria-hidden="true" />
        <span>{t("canvas.runSelected", { count })}</span>
      </button>
    </NodeToolbar>
  );
});

/** OhMyGame's fits leave a fifth of the view around the nodes (`padding: 0.2` in React Flow 12); 13 counts a number in pixels. */
const FIT_PADDING = "10%";
const FIT_SETTLE_MS = 600;
const FIT_LIMIT_MS = 5000;
const sameView = (a: Viewport, b: Viewport) => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.zoom - b.zoom) < 0.001;

/**
 * Fits a board once when first shown, then unmounts its store subscriptions so later drags/edits pay zero selector cost.
 * Keyed by the board id so switching boards runs a fresh fit.
 */
function FirstFit() {
  const [active, setActive] = useState(true);
  const finish = useCallback(() => setActive(false), []);
  return active ? <FirstFitWatcher onDone={finish} /> : null;
}

function FirstFitWatcher({ onDone }: { onDone: () => void }) {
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
    if (done.current) return;
    done.current = true;
    clearTimeout(settle.current);
    clearTimeout(limit.current);
    onDone();
  }, [onDone]);
  useEffect(() => () => {
    clearTimeout(settle.current);
    clearTimeout(limit.current);
  }, []);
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

const ZoomMenu = memo(function ZoomMenu() {
  const { zoomIn, zoomOut, zoomTo, fitView } = useReactFlow();
  const percent = useViewportStore((state) => Math.round(state.transform[2] * 100));
  const items = useMemo<MenuEntry[]>(
    () => [
      { label: t("canvas.zoomIn"), icon: <Plus size="sm" />, onSelect: () => void zoomIn() },
      { label: t("canvas.zoomOut"), icon: <Minus size="sm" />, onSelect: () => void zoomOut() },
      "separator",
      { label: t("canvas.actualSize"), onSelect: () => void zoomTo(1) },
      { label: t("canvas.fit"), icon: <Maximize size="sm" />, onSelect: () => void fitView({ padding: FIT_PADDING, maxZoom: 1 }) },
    ],
    [zoomIn, zoomOut, zoomTo, fitView],
  );
  return (
    <DropdownMenu
      placement="top"
      items={items}
      trigger={(props) => (
        <button {...props} type="button" className="canvas-zoom-value" aria-label={t("canvas.zoom")}>
          {percent}%<ChevronDown size="sm" />
        </button>
      )}
    />
  );
});

const NODE_TYPES = { media: MediaNode, text: TextNode, document: DocumentNode, table: TableNode, file: FileNode, group: GroupNode, other: OtherNode };
