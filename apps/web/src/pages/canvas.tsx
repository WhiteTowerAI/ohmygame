// The project's canvas: OhMyGame's boards drawn with React Flow. Everything it
// shows comes from `canvas_board` and is read again on `canvas.changed`; every change goes through the same
// entries agents use (`canvas edit`, `canvas gen`), so the agent and the person see each other's work.
import "@xyflow/react/dist/base.css";
import type { EngineClient } from "@omg/client";
import type { CanvasBoardData, CanvasCell, CanvasChangedEvent, CanvasNode, CanvasTable } from "@omg/protocol";
import {
  Background,
  BackgroundVariant,
  type Connection,
  type Edge,
  Handle,
  MarkerType,
  type Node,
  type NodeProps,
  NodeResizer,
  NodeToolbar,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useNodesInitialized,
  useReactFlow,
  useNodeId,
  useNodesStore,
  useViewport,
  useViewportStore,
  type Viewport,
} from "@xyflow/react";
import { createContext, type CSSProperties, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { fileUrl, isLocal, onEvents, onNewEvents, projectClient, upload, useNow } from "../engine.ts";
import { t } from "../i18n.ts";
import { ArrowUp, Box, ChevronDown, ChevronLeft, ChevronRight, Columns2, Eye, FileText, Film, Folder, Hand, type IconComponent, Image, Layers3, Maximize, Minus, MousePointer2, Music2, Package, Pencil, Play, Plus, Scissors, Skill, Star, Trash2, Type, Undo2, Upload } from "../icons.ts";
import { DropdownMenu, MenuAtPoint, type MenuEntry, Spinner, useConfirm } from "../ui/index.ts";
import { BoardMenu, boardName } from "./canvas-boards.tsx";
import { Markdown } from "../markdown.tsx";
import { filesInEntry } from "../pick.ts";
import { zipFiles } from "../zip.ts";
import { ModelView, viewable } from "./model-view.tsx";
import { ImageDialog } from "../image-viewer.tsx";
import { VideoDialog } from "../video-trimmer.tsx";
import { MediaPicker } from "./media-picker.tsx";

/** What "From assets" puts on the board at once, as many as canvas import takes. */
const MAX_PICKED = 20;

/** What a drawn node needs; the canvas's own node stays as the file has it. */
type Shown = Node<{ node: CanvasNode; file?: string; stats?: CanvasBoardData["files"][string]; run?: CanvasBoardData["runs"][string]; versions?: CanvasBoardData["versions"][string]; document?: CanvasBoardData["documents"][string]; table?: CanvasTable }>;

/** The board's actions, for nodes to reach without passing them through React Flow's data. */
const Actions = createContext<{
  boardId: string;
  root: string;
  readOnly: boolean;
  /** Changes the board and remembers how to change it back; resolves to the ids it added, or undefined when it failed. */
  change(edits: unknown[], undo: unknown[]): Promise<string[] | undefined>;
  run(node: string): Promise<void>;
  /** The models a kind of node can run on, once `loadModels` has asked the engine. */
  models(media: string): MediaModel[] | "loading" | "failed";
  loadModels(media: string): void;
  /** Puts files made from node `from` (a trimmed video, a crop, a grid's pieces; paths in the project) on the board beside it. */
  placeBeside(from: string, paths: string[]): Promise<void>;
  /** A port of node `node` was clicked at `x`, `y`: offers the nodes that can be added connected to it. */
  openPort(menu: PortMenu): void;
  /** The game's main design document (OhMyGame's `mainDocumentId`), and making another one it. */
  mainDocument?: string;
  setMain(document: string): Promise<void>;
}>(null!);

/** A model as `models` lists it, with how a node names it; the canvas needs its name and sizes. */
interface MediaModel {
  provider: string;
  id: string;
  name: string;
  aspectRatios?: string[];
  aspectRatiosByResolution?: Record<string, string[]>;
  /** What a node without a model of its own runs with. */
  default?: boolean;
}

/** What `models` says about one kind. */
interface Listed {
  name: string;
  label?: string;
  node: { provider: string; id: string };
  aspectRatios?: string[];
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

/** The lines a board shows, as OhMyGame draws them: what each node reads, and the board's own lines. */
function lines(board: CanvasBoardData["board"]): { id: string; source: string; target: string }[] {
  if (!board) return [];
  const ids = new Set(board.nodes.map((node) => node.id));
  const read = board.nodes.flatMap((node) => reads(node).filter((source) => ids.has(source)).map((source) => ({ id: `reads:${node.id}:${source}`, source, target: node.id })));
  return [...read, ...board.edges.map((edge) => ({ id: edge.id, source: edge.source, target: edge.target }))];
}

/** Node types by the kind `models` and `gen` know them as. */
const GEN_MEDIA: Record<string, string> = { image: "image", video: "video", audio: "audio", "model-3d": "3d" };

const IS_MAC = /Mac/.test(navigator.platform);
/** What a drop brings: files, and folders as entries to read. */
/** A file dropped or uploaded, a folder dropped, or a file on this computer by its path (one picked from a project). */
type Dropped = File | { folder: string; entry: FileSystemDirectoryEntry } | { path: string };
const sizeOf = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`);

const MEDIA = new Set(["image", "video", "audio", "model-3d", "animate-3d"]);
const WIDTH = 240;
const kind = (type: string) => (MEDIA.has(type) ? "media" : type === "text" || type === "group" || type === "document" || type === "table" || type === "file" ? type : "other");
/** What Add, a double-click on the board and a node's ports make, as OhMyGame's; Next has no 3D animation or plugin nodes. */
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
/** A node's port that was clicked: the menu of nodes to add already connected to it. */
interface PortMenu {
  node: string;
  port: "source" | "target";
  x: number;
  y: number;
}

/** Sizes of the nodes people size, when the board doesn't say (the engine's RESIZABLE). */
const SIZED: Record<string, { width: number; height: number }> = { text: { width: WIDTH, height: 120 }, group: { width: 480, height: 320 }, document: { width: 320, height: 360 }, table: { width: 640, height: 360 } };

/** The board as React Flow draws it; what the person is dragging keeps the place they are giving it. */
function toFlow(data: CanvasBoardData, root: string, before: Shown[]): Shown[] {
  const kept = new Map(before.map((node) => [node.id, node]));
  return (data.board?.nodes ?? []).map((node) => {
    const old = kept.get(node.id);
    const assetId = typeof node.data.assetId === "string" ? node.data.assetId : undefined;
    const asset = assetId ? data.assets[assetId] : undefined;
    return {
      id: node.id,
      type: kind(node.type),
      position: old?.dragging ? old.position : node.position,
      ...(node.parentId ? { parentId: node.parentId } : {}),
      ...(SIZED[node.type] ? { style: { width: node.width ?? SIZED[node.type]!.width, height: node.height ?? SIZED[node.type]!.height } } : {}),
      selected: old?.selected ?? false,
      dragging: old?.dragging ?? false,
      data: { node, ...(asset ? { file: fileUrl(root, asset.path) } : {}), ...(data.runs[node.id] ? { run: data.runs[node.id] } : {}), ...(data.versions[node.id] ? { versions: data.versions[node.id] } : {}), ...(typeof node.data.documentId === "string" && data.documents?.[node.data.documentId] ? { document: data.documents[node.data.documentId] } : {}), ...(typeof node.data.tableId === "string" && data.tables?.[node.data.tableId] ? { table: data.tables[node.data.tableId] } : {}), ...(typeof node.data.path === "string" && data.files?.[node.data.path] ? { stats: data.files[node.data.path] } : {}) },
    };
  });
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
      setEdges(lines(result.board));
    } catch (cause) {
      // The board shown was removed (here or elsewhere): show the first.
      if (boardId && (cause as { body?: { code?: string } }).body?.code === "not_found") setBoardId(undefined);
      else say(cause);
    }
  }, [client, boardId, root, say, setNodes, setEdges]);

  useEffect(() => {
    void load();
    // Several writes land together (a node, its job, the registry): read once they settle.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onEvents((event) => {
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
        return (result.data as { added: string[] }).added;
      } catch (cause) {
        say(cause);
        void load();
        return undefined;
      }
    },
    [client, current, say, load],
  );
  // What this page changed, newest last, as the edits that change it back. `canvas edit` doesn't return its
  // reverse, so the page works it out from the board before the change. An agent's changes aren't here.
  const history = useRef<unknown[][]>([]);
  const [undoable, setUndoable] = useState(0);
  const change = useCallback(
    async (edits: unknown[], undo: unknown[]) => {
      const added = await edit(edits);
      if (added) {
        history.current.push(added.length ? [...added.map((id) => ({ op: "remove", id })), ...undo] : undo);
        if (history.current.length > 100) history.current.shift();
        setUndoable(history.current.length);
      }
      return added;
    },
    [edit],
  );
  const undo = useCallback(async () => {
    const edits = history.current.pop();
    setUndoable(history.current.length);
    if (edits?.length) await edit(edits);
  }, [edit]);
  // A new board starts a new history.
  useEffect(() => {
    history.current = [];
    setUndoable(0);
  }, [current]);
  useEffect(() => {
    if (phone) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.key.toLowerCase() !== "z") return;
      const target = event.target as HTMLElement;
      // Text fields undo their own typing; a canvas out of sight isn't the one meant.
      if (target.closest("input, textarea, [contenteditable]") || !surface.current?.offsetParent) return;
      event.preventDefault();
      void undo();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [undo, phone]);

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
          const shown = listed.map((model) => ({ ...model.node, name: model.label ?? model.name, ...(model.aspectRatios ? { aspectRatios: model.aspectRatios } : {}), ...(model.default ? { default: true } : {}) }));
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
  const picked = new Set(nodes.filter((node) => node.selected).map((node) => node.id));
  const batch = nodes.filter((node) => GEN_MEDIA[node.data.node.type] && (picked.has(node.id) || (node.parentId !== undefined && picked.has(node.parentId))));
  const offerBatch = !phone && (batch.length > 1 || (batch.length === 1 && !picked.has(batch[0]!.id)));
  const runBatch = async () => {
    if (!current || !(await confirm({ title: t("canvas.runSelectedTitle", { count: batch.length }), description: t("canvas.runSelectedDescription"), confirmLabel: t("canvas.run") }))) return;
    setFailed(undefined);
    try {
      await client.call("canvas_gen", { board: current, nodes: batch.map((node) => node.id) }, { wait: 0, yes: true });
    } catch (cause) {
      say(cause);
    }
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
    const added = await change(edits, []);
    if (added?.length) setNodes((list) => list.map((node) => ({ ...node, selected: node.id === id })));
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
    try {
      // A folder goes packed as a ZIP, its name ending in / (canvas import unpacks it).
      const paths = await Promise.all(files.map(async (file) => (file instanceof File ? upload(file, file.name) : "path" in file ? file.path : upload(await zipFiles(await filesInEntry(file.entry)), `${file.folder}.zip`))));
      const result = await client.run("canvas_import", { files: paths, names: files.map((file) => (file instanceof File ? file.name : "path" in file ? "" : `${file.folder}/`)), x: Math.round(where.x - WIDTH / 2), y: Math.round(where.y), ...(current ? { board: current } : {}) });
      const added = (result.data as { board: string; added: string[] }).added;
      if (!current) setBoardId((result.data as { board: string }).board);
      history.current.push(added.map((id) => ({ op: "remove", id })));
      setUndoable(history.current.length);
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

  // As OhMyGame's: the kept part of a video becomes a node of its own to the right of the one it came from.
  const placeBeside = useCallback(
    async (from: string, paths: string[]) => {
      const node = flow.getNode(from);
      const x = Math.round((node?.position.x ?? 0) + (node?.measured?.width ?? WIDTH) + 60);
      const result = await client.run("canvas_import", { files: paths, x, y: Math.round(node?.position.y ?? 0), ...(current ? { board: current } : {}) });
      const added = (result.data as { added: string[] }).added;
      history.current.push(added.map((id) => ({ op: "remove", id })));
      setUndoable(history.current.length);
      await load();
      setNodes((list) => list.map((each) => ({ ...each, selected: added.includes(each.id) })));
      // Both in sight, the video and the part kept from it, no closer than the view is.
      requestAnimationFrame(() => void flow.fitView({ nodes: [{ id: from }, ...added.map((id) => ({ id }))], maxZoom: flow.getZoom(), padding: FIT_PADDING }));
    },
    [flow, client, current, load, setNodes],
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
  const actions = useMemo(() => ({ boardId: current ?? "", root, readOnly: phone, change, run, models, loadModels, placeBeside, openPort, mainDocument, setMain }), [current, root, phone, change, run, models, loadModels, placeBeside, openPort, mainDocument, setMain]);
  // As OhMyGame's: right-click on a picture offers to save the selected pictures' style as a Skill.
  const [styleMenu, setStyleMenu] = useState<{ x: number; y: number }>();
  // The board as its file has it, for working out how to undo a change.
  const saved = (id: string) => data?.board?.nodes.find((node) => node.id === id);
  const empty = data && !data.board?.nodes.length;
  const board = data?.boards.find((option) => option.id === current);
  // What the chat tells the agent: the board and, as OhMyGame's, the nodes selected on it.
  const selection = nodes.filter((node) => node.selected).map((node) => node.id).join("\n");
  const named = board ? boardName(board.name) : undefined;
  useEffect(() => {
    if (current && named) onFocus?.({ board: current, name: named, nodes: selection ? selection.split("\n") : [] });
  }, [current, named, selection, onFocus]);
  useEffect(() => () => onFocus?.(undefined), [onFocus]);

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
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onNodeDragStop={(_event, _node, moved) =>
            void change(
              moved.map((node) => ({ op: "update", id: node.id, position: { x: Math.round(node.position.x), y: Math.round(node.position.y) } })),
              moved.flatMap((node) => {
                const before = saved(node.id);
                return before ? [{ op: "update", id: node.id, position: before.position }] : [];
              }),
            )
          }
          onNodeContextMenu={(event, node) => {
            if (!onSaveStyle || phone || node.data.node.type !== "image" || !node.data.file) return;
            event.preventDefault();
            if (!node.selected) setNodes((list) => list.map((each) => (each.selected === (each.id === node.id) ? each : { ...each, selected: each.id === node.id })));
            setStyleMenu({ x: event.clientX, y: event.clientY });
          }}
          onConnect={(connection: Connection) => void change([{ op: "connect", from: connection.source, to: connection.target }], [{ op: "disconnect", from: connection.source, to: connection.target }])}
          onNodesDelete={(gone) => {
            const ids = new Set(gone.map((node) => node.id));
            // Back under their own ids, then their lines.
            const restore = [
              ...gone.flatMap((node) => {
                const before = saved(node.id);
                if (!before) return [];
                const { id, type, title, description, position, width, height, parentId, data: fields } = before;
                return [{ op: "add", id, type, position, data: fields, ...(title ? { title } : {}), ...(description ? { description } : {}), ...(width ? { width } : {}), ...(height ? { height } : {}), ...(parentId ? { parentId } : {}) }];
              }),
              ...lines(data?.board).filter((line) => ids.has(line.source) || ids.has(line.target)).map((line) => ({ op: "connect", from: line.source, to: line.target })),
            ];
            void change(gone.map((node) => ({ op: "remove", id: node.id })), restore);
          }}
          onEdgesDelete={(gone) => {
            // Removing a node takes its lines too; only lines removed alone are disconnects.
            const left = gone.filter((line) => nodes.some((node) => node.id === line.source) && nodes.some((node) => node.id === line.target) && !nodes.some((node) => node.selected && (node.id === line.source || node.id === line.target)));
            if (left.length)
              void change(
                left.map((line) => ({ op: "disconnect", from: line.source, to: line.target })),
                left.map((line) => ({ op: "connect", from: line.source, to: line.target })),
              );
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
          onMoveStart={() => (setAddMenu(undefined), setPortMenu(undefined))}
          deleteKeyCode={phone ? null : ["Backspace", "Delete"]}
          minZoom={0.1}
          maxZoom={2}
          proOptions={{ hideAttribution: true }}
          defaultEdgeOptions={EDGE_OPTIONS}
          connectionLineStyle={EDGE_OPTIONS.style}
        >
          <Background variant={BackgroundVariant.Dots} gap={24} size={1} color="var(--canvas-grid)" />
          <ZoomVariable target={surface} />
          {empty && (
            <div className="canvas-flow-empty" role="note">
              <strong>{t(data.boards.length ? "canvas.emptyBoard" : "canvas.noCanvas")}</strong>
              <span>{t(phone ? "canvas.emptyHintPhone" : "canvas.emptyHint")}</span>
            </div>
          )}
          {offerBatch && (
            <NodeToolbar nodeId={[...picked]} isVisible position={Position.Top} offset={10} className="canvas-batch-toolbar nodrag nopan nowheel">
              <button type="button" className="canvas-batch-button" disabled={batch.some((node) => node.data.run?.status === "running")} onClick={() => void runBatch()}>
                <Play size="md" aria-hidden="true" />
                <span>{t("canvas.runSelected", { count: batch.length })}</span>
              </button>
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
                <button type="button" aria-label={t("canvas.undo")} data-tooltip={t("canvas.undo")} disabled={!undoable} onClick={() => void undo()}>
                  <Undo2 size="md" />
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
        <MenuAtPoint point={styleMenu} items={[{ label: t("chat.saveStyleSkill"), icon: <Skill size="sm" />, onSelect: () => onSaveStyle?.() }]} onClose={() => setStyleMenu(undefined)} />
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

// OhMyGame's lines: the muted text colour with an arrow, darker when selected.
const EDGE_OPTIONS = {
  style: { stroke: "var(--canvas-edge-color)", strokeWidth: 1.5 },
  markerEnd: { type: MarkerType.ArrowClosed, width: 12, height: 12, color: "var(--canvas-edge-color)" },
};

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

/** A node's connection point, as OhMyGame's: drag it onto another node to connect them, or click it for a node to add connected. */
function Port({ type, className = "" }: { type: "source" | "target"; className?: string }) {
  const node = useNodeId();
  const { readOnly, openPort } = useContext(Actions);
  const down = useRef<{ x: number; y: number }>(undefined);
  const label = t(type === "target" ? "canvas.addContext" : "canvas.continueFromNode");
  const open = (x: number, y: number) => node && !readOnly && openPort({ node, port: type, x, y });
  return (
    <Handle
      type={type}
      position={type === "target" ? Position.Left : Position.Right}
      className={`canvas-port ${className}`}
      isConnectable={!readOnly}
      role="button"
      tabIndex={readOnly ? -1 : 0}
      aria-label={label}
      aria-disabled={readOnly}
      data-tooltip={label}
      onPointerDown={(event) => (down.current = { x: event.clientX, y: event.clientY })}
      onClick={(event) => {
        event.stopPropagation();
        // A drag to connect ends in a click too; only one that stayed put opens the menu.
        const start = down.current;
        if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return;
        open(event.clientX, event.clientY);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.stopPropagation();
        const box = event.currentTarget.getBoundingClientRect();
        open(box.x + box.width / 2, box.y + box.height / 2);
      }}
    >
      <span className="canvas-port-icon">
        <Plus size="sm" />
      </span>
    </Handle>
  );
}

// A picture's ports sit at the middle of the picture, below its label; other nodes' at their middle.
const mediaHandles = (
  <>
    <Port type="target" className="canvas-media-input-handle" />
    <Port type="source" className="canvas-media-output-handle" />
  </>
);
const ports = (
  <>
    <Port type="target" />
    <Port type="source" />
  </>
);
const handles = (
  <>
    <Handle type="target" position={Position.Left} />
    <Handle type="source" position={Position.Right} />
  </>
);

const MEDIA_ICON: Record<string, IconComponent> = { image: Image, video: Film, audio: Music2 };

/** Image, video, audio and 3D nodes, as OhMyGame's: a label above the picture, and under a selected one its form. */
const MediaNode = memo(function MediaNode({ data: { node, file, run, versions }, selected }: NodeProps<Shown>) {
  const { readOnly, change, root, placeBeside } = useContext(Actions);
  const [trimming, setTrimming] = useState(false);
  const [viewing, setViewing] = useState(false);
  const filePath = file ? (new URL(file, location.href).searchParams.get("path") ?? undefined) : undefined;
  const shown = versions?.findIndex((version) => version.assetId === node.data.assetId) ?? -1;
  const show = (index: number) => {
    const to = versions?.[index];
    if (to) void change([{ op: "update", id: node.id, data: { assetId: to.assetId } }], [{ op: "update", id: node.id, data: { assetId: node.data.assetId ?? null } }]);
  };
  const Icon = MEDIA_ICON[node.type] ?? Box;
  const tone = node.type === "image" || node.type === "video" || node.type === "audio" ? node.type : "model";
  const label = node.title || t(`canvas.kind.${tone}`);
  const running = run?.status === "running";
  // A model turns once its node is selected; before, a drag moves the node.
  const turnable = Boolean(filePath && viewable(filePath));
  return (
    <div className={`canvas-node canvas-media-node canvas-generation-media-node${selected ? " is-selected" : ""}`} style={{ "--canvas-media-width": `${WIDTH}px`, "--canvas-media-height": `${WIDTH}px` } as CSSProperties}>
      <header className={`canvas-media-node-label canvas-node-label is-${tone}`}>
        <Icon size={14} aria-hidden="true" />
        <span title={label}>{label}</span>
        {run?.status === "failed" && (
          <small className="canvas-node-status is-danger" role="status" title={run.error}>
            {t("canvas.failed")}
          </small>
        )}
        {versions && versions.length > 1 && shown >= 0 && (
          <div className="canvas-node-versions nodrag" role="group" aria-label={t("canvas.versions")}>
            <button type="button" aria-label={t("canvas.previousVersion")} title={t("canvas.previousVersion")} disabled={readOnly || shown === 0} onClick={() => show(shown - 1)}>
              <ChevronLeft size="xs" />
            </button>
            <small title={t("canvas.versionOf", { index: shown + 1, count: versions.length })}>
              {shown + 1}/{versions.length}
            </small>
            <button type="button" aria-label={t("canvas.nextVersion")} title={t("canvas.nextVersion")} disabled={readOnly || shown === versions.length - 1} onClick={() => show(shown + 1)}>
              <ChevronRight size="xs" />
            </button>
          </div>
        )}
        {node.type === "image" && filePath && (
          <button type="button" className="canvas-node-open nodrag" aria-label={t("imageViewer.open", { name: label })} title={t("imageViewer.open", { name: label })} onClick={() => setViewing(true)}>
            <Maximize size="xs" />
          </button>
        )}
        {node.type === "video" && filePath && !readOnly && (
          <button type="button" className="canvas-node-trim nodrag" aria-label={t("videoTrim.trim")} title={t("videoTrim.trim")} onClick={() => setTrimming(true)}>
            <Scissors size="xs" />
          </button>
        )}
      </header>
      {trimming && filePath && <VideoDialog root={root} path={filePath} onClose={() => setTrimming(false)} onSaved={(saved) => (setTrimming(false), void placeBeside(node.id, [saved]))} />}
      {viewing && filePath && <ImageDialog root={root} path={filePath} editable={!readOnly} onClose={() => setViewing(false)} onSaved={(saved) => (setViewing(false), void placeBeside(node.id, saved))} />}
      <div className={`canvas-media-stage${running ? " is-generating" : ""}`}>
        {file && node.type === "image" && <img src={file} alt="" draggable={false} onDoubleClick={filePath ? () => setViewing(true) : undefined} />}
        {file && node.type === "video" && <video className="nodrag" src={file} controls preload="metadata" />}
        {file && node.type === "audio" && <audio className="canvas-media-audio nodrag" src={file} controls preload="metadata" />}
        {file && tone === "model" && turnable && <ModelView url={file} label={label} interactive={selected} controls={selected} />}
        {file && tone === "model" && !turnable && <span className="canvas-media-file">{decodeURIComponent(file.split("%2F").pop() ?? "")}</span>}
        {!file && !running && (
          <div className="canvas-media-empty">
            <Icon size={34} aria-hidden="true" />
            <strong>{t(`canvas.none.${tone}`)}</strong>
          </div>
        )}
        {running && <Generating at={run.at} />}
      </div>
      {mediaHandles}
      {selected && !readOnly && <Form node={node} running={running} error={run?.status === "failed" ? run.error : undefined} />}
    </div>
  );
});

function Generating({ at }: { at: string }) {
  const now = useNow(true);
  const seconds = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  return (
    <div className="canvas-media-empty canvas-media-generation" role="status">
      <Spinner size={20} />
      <strong>{t("canvas.generating")}</strong>
      <span>
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
      </span>
    </div>
  );
}

/** Under a selected media node, as OhMyGame's: what to make, its model and shape, and Run. */
function Form({ node, running, error }: { node: CanvasNode; running: boolean; error?: string }) {
  const { change, run, models, loadModels } = useContext(Actions);
  const saved = typeof node.data.prompt === "string" ? node.data.prompt : "";
  const [prompt, setPrompt] = useState(saved);
  useEffect(() => setPrompt(saved), [saved]);
  const model = node.data.model as { provider?: string; id?: string } | undefined;
  const params = (node.data.params ?? {}) as { aspectRatio?: string; resolution?: string };
  const save = async () => {
    if (prompt !== saved) await change([{ op: "update", id: node.id, data: { prompt } }], [{ op: "update", id: node.id, data: { prompt: saved } }]);
  };
  const media = GEN_MEDIA[node.type];
  useEffect(() => {
    if (media) loadModels(media);
  }, [media, loadModels]);
  const list = media ? models(media) : [];
  const options = Array.isArray(list) ? list : [];
  const chosen = options.find((option) => option.provider === model?.provider && option.id === model?.id);
  // A node without a model of its own runs with the default: its shapes are that one's.
  const shaped = chosen ?? (model ? undefined : options.find((option) => option.default));
  const ratios = shaped ? (shaped.aspectRatiosByResolution ? (shaped.aspectRatiosByResolution[params.resolution ?? ""] ?? Object.values(shaped.aspectRatiosByResolution)[0] ?? []) : (shaped.aspectRatios ?? [])) : [];
  const modelItems: MenuEntry[] =
    list === "loading"
      ? [{ label: t("canvas.loadingModels"), disabled: true }]
      : list === "failed"
        ? [{ label: t("canvas.modelsFailed"), disabled: true }]
        : options.length
          ? options.map((option) => ({
              label: option.name,
              checked: option === chosen,
              radio: true,
              onSelect: () => void change([{ op: "update", id: node.id, data: { model: { provider: option.provider, id: option.id } } }], [{ op: "update", id: node.id, data: { model: model ?? null } }]),
            }))
          : [{ label: t("canvas.noModels"), disabled: true }];
  return (
    <div className="canvas-node-auxiliary">
      <div className="canvas-media-composer nodrag nowheel">
        <textarea placeholder={t("canvas.prompt")} value={prompt} onChange={(event) => setPrompt(event.target.value)} onBlur={() => void save()} aria-label={t("canvas.prompt")} rows={3} />
        {error && <p>{error}</p>}
        <div className="canvas-media-controls">
          {media && (
            <DropdownMenu
              items={modelItems}
              trigger={(props) => (
                <button {...props} type="button" className="canvas-chip" aria-label={`${t("canvas.model")}: ${chosen?.name ?? model?.id ?? t("canvas.defaultModel")}`}>
                  <span>{chosen?.name ?? model?.id ?? t("canvas.defaultModel")}</span>
                  <ChevronDown size="xs" />
                </button>
              )}
            />
          )}
          {ratios.length > 1 && (
            <DropdownMenu
              items={ratios.map((ratio) => ({
                label: ratio,
                checked: ratio === params.aspectRatio,
                radio: true,
                onSelect: () => void change([{ op: "update", id: node.id, data: { params: { aspectRatio: ratio } } }], [{ op: "update", id: node.id, data: { params: { aspectRatio: params.aspectRatio ?? null } } }]),
              }))}
              trigger={(props) => (
                <button {...props} type="button" className="canvas-chip" aria-label={`${t("canvas.aspectRatio")}: ${params.aspectRatio ?? ""}`}>
                  <span>{params.aspectRatio}</span>
                  <ChevronDown size="xs" />
                </button>
              )}
            />
          )}
          <button
            type="button"
            aria-label={t("canvas.run")}
            title={t("canvas.run")}
            disabled={running || !prompt.trim()}
            onClick={async () => {
              await save();
              await run(node.id);
            }}
          >
            <ArrowUp size="md" />
          </button>
        </div>
      </div>
    </div>
  );
}

/** A note on the board, as OhMyGame's: a selected one is written in place; leaving it saves (and Undo takes it back). */
const TextNode = memo(function TextNode({ data: { node }, selected }: NodeProps<Shown>) {
  const { change, readOnly } = useContext(Actions);
  const saved = typeof node.data.text === "string" ? node.data.text : "";
  // An agent's instruction for a text not written yet.
  const hint = typeof node.data.instruction === "string" && node.data.instruction ? node.data.instruction : t("canvas.emptyText");
  const [draft, setDraft] = useState(saved);
  const editor = useRef<HTMLTextAreaElement>(null);
  // What the board says, whenever it is read again (Undo, an agent's edit), unless the person is writing.
  useEffect(() => {
    if (document.activeElement !== editor.current) setDraft(saved);
  }, [node, saved]);
  const save = () => {
    if (draft !== saved) void change([{ op: "update", id: node.id, data: { text: draft } }], [{ op: "update", id: node.id, data: { text: saved } }]);
  };
  return (
    <div className={`canvas-node canvas-text-node${selected ? " is-selected" : ""}`}>
      <Resizer node={node} selected={selected} />
      <div className="canvas-text-output">
        <header className="canvas-media-node-label canvas-node-label is-text">
          <Type size={14} aria-hidden="true" />
          <span>{node.title || t("canvas.kind.text")}</span>
        </header>
        {readOnly ? (
          <div className={`canvas-text-body${saved ? "" : " is-placeholder"}`}>{saved || hint}</div>
        ) : (
          <textarea
            ref={editor}
            className={`canvas-text-editor${selected ? " nodrag nowheel" : ""}`}
            aria-label={t("canvas.textLabel", { title: node.title || t("canvas.kind.text") })}
            value={draft}
            readOnly={!selected}
            placeholder={hint}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={save}
          />
        )}
      </div>
      {ports}
    </div>
  );
});

/**
 * A document: its Markdown to read, or to write once selected (the Pencil in its footer; an empty one opens writing).
 * The title is written in its label. Each is saved when the person leaves it, as one change to undo; what an agent
 * writes meanwhile shows unless the person is writing there.
 */
const DocumentNode = memo(function DocumentNode({ data: { node, document }, selected }: NodeProps<Shown>) {
  const { change, readOnly, mainDocument, setMain } = useContext(Actions);
  const documentId = typeof node.data.documentId === "string" ? node.data.documentId : undefined;
  const main = documentId !== undefined && documentId === mainDocument;
  const title = node.title || document?.title || t("canvas.kind.document");
  const saved = document?.markdown ?? "";
  // A very long document comes cut short, so it is only read here.
  const editable = !readOnly && document?.markdown !== undefined && !document.truncated;
  const [writing, setWriting] = useState(!saved.trim());
  const [draft, setDraft] = useState(saved);
  const [name, setName] = useState(title);
  const editor = useRef<HTMLTextAreaElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (window.document.activeElement !== editor.current) setDraft(saved);
  }, [document, saved]);
  useEffect(() => {
    if (window.document.activeElement !== titleInput.current) setName(title);
  }, [node, title]);
  const save = () => {
    if (draft !== saved) void change([{ op: "document", id: node.id, markdown: draft }], [{ op: "document", id: node.id, markdown: saved }]);
  };
  const rename = () => {
    const next = name.trim();
    if (!next) setName(title);
    else if (next !== title) void change([{ op: "document", id: node.id, title: next }], [{ op: "document", id: node.id, title }]);
  };
  const editing = editable && selected && writing;
  return (
    <div className={`canvas-node canvas-text-node canvas-document-node${selected ? " is-selected" : ""}`}>
      <Resizer node={node} selected={selected} />
      <div className="canvas-text-output">
        <header className="canvas-media-node-label canvas-node-label is-document">
          <FileText size={14} aria-hidden="true" />
          {editable && selected ? (
            <input
              ref={titleInput}
              className="canvas-document-title nodrag"
              aria-label={t("canvas.documentTitle")}
              value={name}
              maxLength={200}
              onChange={(event) => setName(event.target.value)}
              onBlur={rename}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
                else if (event.key === "Escape") {
                  setName(title);
                  requestAnimationFrame(() => titleInput.current?.blur());
                }
              }}
            />
          ) : (
            <span title={title}>{title}</span>
          )}
          {/* As OhMyGame's: the main design document is marked; a selected other one can become it. */}
          {main ? (
            <span className="canvas-document-main" role="img" aria-label={t("canvasDoc.main")} title={t("canvasDoc.main")}>
              <Star size="xs" />
            </span>
          ) : documentId && document && selected && !readOnly ? (
            <button type="button" className="canvas-node-open nodrag" aria-label={t("canvasDoc.setMain")} title={t("canvasDoc.setMain")} onClick={() => void setMain(documentId)}>
              <Star size="xs" />
            </button>
          ) : null}
        </header>
        {editing ? (
          <textarea
            ref={editor}
            className="canvas-text-editor canvas-document-editor nodrag nowheel"
            aria-label={t("canvas.documentMarkdown", { title })}
            spellCheck={false}
            value={draft}
            placeholder={t("canvas.emptyDocument")}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={save}
          />
        ) : (
          <div className={`canvas-document-body${selected ? " nowheel" : ""}`}>
            {document?.markdown === undefined ? (
              <p className="is-placeholder">{t("canvas.documentMissing")}</p>
            ) : draft.trim() ? (
              <Markdown text={draft} />
            ) : (
              <p className="is-placeholder">{t("canvas.emptyDocument")}</p>
            )}
          </div>
        )}
        {editable && (
          <footer className={`canvas-document-footer nodrag${selected ? "" : " is-hidden"}`}>
            <div className="canvas-mode-control" role="group" aria-label={t("canvas.documentView")}>
              <button type="button" aria-label={t("canvas.editMarkdown")} aria-pressed={writing} onClick={() => setWriting(true)}>
                <Pencil size={14} />
              </button>
              <button type="button" aria-label={t("canvas.previewMarkdown")} aria-pressed={!writing} onClick={() => setWriting(false)}>
                <Eye size={14} />
              </button>
            </div>
          </footer>
        )}
      </div>
      {ports}
    </div>
  );
});

/** Rows a table node draws; the rest are said as a count. */
const SHOWN_ROWS = 200;
const freshId = () => ("randomUUID" in crypto ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
type Spot = { row: string; column: string };

/** What a person typed, as the column keeps it: numbers and true/false where the column says (the engine checks it). */
function typedCell(text: string, type: CanvasTable["columns"][number]["type"]): CanvasCell {
  if (type === "text") return text;
  if (!text.trim()) return null;
  if (type === "number") return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text.trim()) ? Number(text) : text;
  return /^(true|yes|1)$/i.test(text.trim()) ? true : /^(false|no|0)$/i.test(text.trim()) ? false : text;
}

/**
 * A table (.ohmygame/canvas/tables/<id>.json): read in the node; once selected, a cell or a column's title is written by
 * clicking it, and the footer adds rows and columns or removes the chosen cell's. Each change is one to undo. What an
 * agent writes meanwhile shows, unless a cell is being written.
 */
const TableNode = memo(function TableNode({ data: { node, table }, selected }: NodeProps<Shown>) {
  const { change, readOnly } = useContext(Actions);
  const title = node.title || table?.title || t("canvas.kind.table");
  const editable = !readOnly && !!table;
  const [local, setLocal] = useState(table);
  const [spot, setSpot] = useState<Spot>();
  const [draft, setDraft] = useState("");
  const [name, setName] = useState(title);
  const titleInput = useRef<HTMLInputElement>(null);
  const cellInput = useRef<HTMLInputElement>(null);
  // Each cell opened is a new turn; a cell's input closed another way (Enter, Escape, removing) doesn't save on blur.
  const turn = useRef(0);
  useEffect(() => {
    if (!cellInput.current) setLocal(table);
  }, [table]);
  useEffect(() => {
    if (window.document.activeElement !== titleInput.current) setName(title);
  }, [node, title]);
  useEffect(() => {
    if (!selected) setSpot(undefined);
  }, [selected]);
  useEffect(() => {
    if (spot) cellInput.current?.focus();
  }, [spot]);

  const save = (next: CanvasTable) => {
    if (!local) return;
    const before = local;
    setLocal(next);
    void change([{ op: "table", id: node.id, columns: next.columns, rows: next.rows }], [{ op: "table", id: node.id, columns: before.columns, rows: before.rows }]);
  };
  const cellText = (row: CanvasTable["rows"][number], column: string) => String(row.cells[column] ?? "");
  const open = (next: Spot) => {
    if (!local) return;
    const row = local.rows.find((each) => each.id === next.row);
    turn.current++;
    setDraft(next.row === "head" ? (local.columns.find((column) => column.id === next.column)?.title ?? "") : row ? cellText(row, next.column) : "");
    setSpot(next);
  };
  /** Saves the cell being written, if it changed. */
  const commit = () => {
    if (!local || !spot) return;
    const column = local.columns.find((each) => each.id === spot.column);
    if (!column) return;
    if (spot.row === "head") {
      if (draft.trim() && draft !== column.title) save({ ...local, columns: local.columns.map((each) => (each.id === column.id ? { ...each, title: draft.trim() } : each)) });
      return;
    }
    const row = local.rows.find((each) => each.id === spot.row);
    if (!row || draft === cellText(row, column.id)) return;
    save({ ...local, rows: local.rows.map((each) => (each.id === row.id ? { ...each, cells: { ...each.cells, [column.id]: typedCell(draft, column.type) } } : each)) });
  };
  const close = () => {
    turn.current++;
    setSpot(undefined);
  };
  /** Enter goes down a row, Tab across a column; Escape leaves the cell as it was. */
  const move = (rows: number, columns: number) => {
    if (!local || !spot) return;
    commit();
    const order = ["head", ...local.rows.map((row) => row.id)];
    const row = order[Math.max(0, Math.min(order.length - 1, order.indexOf(spot.row) + rows))]!;
    const at = local.columns.findIndex((column) => column.id === spot.column) + columns;
    const column = local.columns[Math.max(0, Math.min(local.columns.length - 1, at))]!.id;
    if (row === spot.row && column === spot.column) close();
    else open({ row, column });
  };
  const rename = () => {
    const next = name.trim();
    if (!next) setName(title);
    else if (next !== title) void change([{ op: "table", id: node.id, title: next }], [{ op: "table", id: node.id, title }]);
  };

  const shown = local?.rows.slice(0, SHOWN_ROWS) ?? [];
  const width = 38 + (local?.columns.reduce((sum, column) => sum + (column.width ?? 160), 0) ?? 0);
  const mine = turn.current;
  const editor = (label: string) => (
    <input
      ref={cellInput}
      className="nodrag"
      aria-label={label}
      value={draft}
      maxLength={10_000}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (mine !== turn.current) return;
        commit();
        close();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault();
          move(event.key === "Enter" ? (event.shiftKey ? -1 : 1) : 0, event.key === "Tab" ? (event.shiftKey ? -1 : 1) : 0);
        } else if (event.key === "Escape") close();
      }}
    />
  );
  return (
    <div className={`canvas-node canvas-text-node canvas-table-node${selected ? " is-selected" : ""}`}>
      <Resizer node={node} selected={selected} />
      <div className="canvas-text-output">
        <header className="canvas-media-node-label canvas-node-label is-document">
          <Columns2 size={14} aria-hidden="true" />
          {editable && selected ? (
            <input
              ref={titleInput}
              className="canvas-document-title nodrag"
              aria-label={t("canvas.tableTitle")}
              value={name}
              maxLength={200}
              onChange={(event) => setName(event.target.value)}
              onBlur={rename}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
                else if (event.key === "Escape") {
                  setName(title);
                  requestAnimationFrame(() => titleInput.current?.blur());
                }
              }}
            />
          ) : (
            <span title={title}>{title}</span>
          )}
        </header>
        {!local ? (
          <p className="canvas-table-empty">{t("canvas.tableMissing")}</p>
        ) : (
          <div className={`canvas-table-scroll${selected ? " nowheel" : ""}`} role="region" aria-label={t("canvas.tableLabel", { title })}>
            <table style={{ width }}>
              <colgroup>
                <col style={{ width: 38 }} />
                {local.columns.map((column) => (
                  <col key={column.id} style={{ width: column.width ?? 160 }} />
                ))}
              </colgroup>
              <thead>
                <tr>
                  <th aria-label={t("canvas.tableRows")} />
                  {local.columns.map((column) => {
                    const here = spot?.row === "head" && spot.column === column.id;
                    return (
                      <th key={column.id} scope="col" className={here ? "is-editing" : undefined} onClick={editable && selected && !here ? () => open({ row: "head", column: column.id }) : undefined}>
                        {here ? editor(t("canvas.columnTitle")) : column.title}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {shown.map((row, index) => (
                  <tr key={row.id} className={spot?.row === row.id ? "is-current" : undefined}>
                    <th scope="row" className="canvas-table-row-number">
                      {index + 1}
                    </th>
                    {local.columns.map((column) => {
                      const here = spot?.row === row.id && spot.column === column.id;
                      return (
                        <td key={column.id} className={`${here ? "is-editing" : ""}${column.type === "number" ? " is-number" : ""}`.trim() || undefined} onClick={editable && selected && !here ? () => open({ row: row.id, column: column.id }) : undefined}>
                          {here ? editor(t("canvas.cellLabel", { row: index + 1, column: column.title })) : cellText(row, column.id)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            {!local.rows.length && <p className="canvas-table-empty">{t("canvas.tableNoRows")}</p>}
            {local.rows.length > SHOWN_ROWS && <p className="canvas-table-empty">{t("canvas.tableMoreRows", { count: local.rows.length - SHOWN_ROWS })}</p>}
          </div>
        )}
        {editable && local && (
          <footer className={`canvas-document-footer canvas-table-footer nodrag${selected ? "" : " is-hidden"}`}>
            <button type="button" disabled={local.rows.length >= 1000} onClick={() => save({ ...local, rows: [...local.rows, { id: freshId(), cells: {} }] })}>
              <Plus size={14} aria-hidden="true" />
              <span>{t("canvas.addRow")}</span>
            </button>
            <button type="button" disabled={local.columns.length >= 100} onClick={() => save({ ...local, columns: [...local.columns, { id: freshId(), title: t("canvas.newColumn", { index: local.columns.length + 1 }), type: "text" }] })}>
              <Plus size={14} aria-hidden="true" />
              <span>{t("canvas.addColumn")}</span>
            </button>
            {spot && spot.row !== "head" && (
              <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => (close(), save({ ...local, rows: local.rows.filter((row) => row.id !== spot.row) }))}>
                <Trash2 size={14} aria-hidden="true" />
                <span>{t("canvas.removeRow")}</span>
              </button>
            )}
            {spot && local.columns.length > 1 && (
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  close();
                  save({ ...local, columns: local.columns.filter((column) => column.id !== spot.column), rows: local.rows.map((row) => ({ ...row, cells: Object.fromEntries(Object.entries(row.cells).filter(([id]) => id !== spot.column)) })) });
                }}
              >
                <Trash2 size={14} aria-hidden="true" />
                <span>{t("canvas.removeColumn")}</span>
              </button>
            )}
          </footer>
        )}
      </div>
      {handles}
    </div>
  );
});

/**
 * The corners and edges a selected text, document, table or group node is sized by, as OhMyGame's: letting go saves
 * the size (and the place, when a left or top edge moved), one change to undo. Not on a phone.
 */
function Resizer({ node, selected }: { node: CanvasNode; selected: boolean }) {
  const { change, readOnly } = useContext(Actions);
  return (
    <NodeResizer
      isVisible={selected && !readOnly}
      minWidth={240}
      minHeight={node.type === "text" ? 100 : 160}
      maxWidth={4096}
      maxHeight={4096}
      color="var(--color-ink)"
      handleClassName="canvas-node-resize-handle"
      lineClassName="canvas-node-resize-line"
      onResizeEnd={(_event, box) => {
        const size = { width: Math.round(box.width), height: Math.round(box.height) };
        const position = { x: Math.round(box.x), y: Math.round(box.y) };
        if (size.width === node.width && size.height === node.height && position.x === node.position.x && position.y === node.position.y) return;
        void change([{ op: "update", id: node.id, ...size, position }], [{ op: "update", id: node.id, width: node.width ?? null, height: node.height ?? null, position: node.position }]);
      }}
    />
  );
}

const GroupNode = memo(function GroupNode({ data: { node }, selected }: NodeProps<Shown>) {
  return (
    <div className={`canvas-group${selected ? " is-selected" : ""}`}>
      <Resizer node={node} selected={selected} />
      <span className="canvas-group-name">{node.title || (node.data.name as string) || t("canvas.group")}</span>
    </div>
  );
});

/**
 * A file or folder in the project that isn't media, a document or a table, as OhMyGame's file node: its name and
 * kind, where it is and how big; this computer's page can show it in the file browser.
 */
const FileNode = memo(function FileNode({ data: { node, stats }, selected }: NodeProps<Shown>) {
  const { root, readOnly } = useContext(Actions);
  const filePath = typeof node.data.path === "string" ? node.data.path : "";
  const folder = node.data.directory === true;
  const name = filePath.split("/").at(-1) || t(folder ? "canvas.folder" : "canvas.file");
  const extension = folder ? "" : /\.([^./]+)$/.exec(name)?.[1]?.toUpperCase();
  const Icon = folder ? Folder : Package;
  const [failed, setFailed] = useState<string>();
  const reveal = async () => {
    setFailed(undefined);
    try {
      await projectClient(root).run("project_reveal", { file: filePath });
    } catch (cause) {
      setFailed(cause instanceof Error ? cause.message : String(cause));
    }
  };
  return (
    <div className={`canvas-node canvas-media-node canvas-file-node${selected ? " is-selected" : ""}`} style={{ "--canvas-media-width": "300px", "--canvas-media-height": "150px" } as CSSProperties}>
      <header className="canvas-media-node-label canvas-node-label is-code">
        <Icon size={14} aria-hidden="true" />
        <span title={name}>{name}</span>
        {folder ? <small>{t("canvas.folder")}</small> : extension ? <small>{extension}</small> : null}
      </header>
      <div className="canvas-media-stage">
        <div className="canvas-media-empty">
          <Icon size={30} />
          <span className="canvas-file-path" title={filePath}>
            {filePath}
          </span>
          <span>{stats?.missing ? t("canvas.fileMissing") : stats?.bytes !== undefined ? sizeOf(stats.bytes) : stats?.items !== undefined ? t("canvas.folderItems", { count: stats.items }) : ""}</span>
          {!readOnly && isLocal() && !stats?.missing && (
            <button className="canvas-file-reveal nodrag" type="button" onClick={() => void reveal()}>
              {IS_MAC ? t("assets.revealFinder") : t("assets.revealFolder")}
            </button>
          )}
          {failed && (
            <span className="canvas-file-error" role="alert">
              {failed}
            </span>
          )}
        </div>
      </div>
      {handles}
    </div>
  );
});

/** Plugin nodes: shown, not run here yet. */
const OtherNode = memo(function OtherNode({ data: { node }, selected }: NodeProps<Shown>) {
  const title = node.title || (typeof node.data.path === "string" ? node.data.path : t("canvas.untitled"));
  return (
    <div className={`canvas-node${selected ? " is-selected" : ""}`} style={{ width: WIDTH }}>
      <header className="canvas-media-node-label canvas-node-label is-document canvas-other-label">
        <FileText size={14} aria-hidden="true" />
        <span title={title}>{title}</span>
        <small>{node.type}</small>
      </header>
      {node.description && <p>{node.description}</p>}
      {handles}
    </div>
  );
});

const NODE_TYPES = { media: MediaNode, text: TextNode, document: DocumentNode, table: TableNode, file: FileNode, group: GroupNode, other: OtherNode };
