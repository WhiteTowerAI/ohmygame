// The project's canvas: OhMyGame's boards drawn with React Flow. Everything it
// shows comes from `canvas_board` and is read again on `canvas.changed`; every change goes through the same
// entries agents use (`canvas edit`, `canvas gen`), so the agent and the person see each other's work.
import "@xyflow/react/dist/base.css";
import type { EngineClient } from "@omg/client";
import type { CanvasBoardData, CanvasChangedEvent, CanvasNode, JobFinishedEvent, ProjectChangedEvent } from "@omg/protocol";
import { Background, BackgroundVariant, BaseEdge, type Connection, type Edge, EdgeLabelRenderer, type EdgeProps, getBezierPath, NodeToolbar, type OnNodesChange, Position, ReactFlow, ReactFlowProvider, useEdgesState, useNodesState, useNodesInitialized, useReactFlow, useNodesStore, useViewportStore, type Viewport, ViewportPortal } from "@xyflow/react";
import { createContext, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { keepChoice, readChoice } from "../choices.ts";
import { isInteractiveSpaceTarget } from "../audio-waveform.ts";
import { canCopyImage, copyText, fetchImageAsPng, handlePasteFiles, writePngClipboard } from "../clipboard.ts";
import { useFileDrop } from "../file-drop.ts";
import { fileOfUrl, fileUrl, fileVersion, onNewEvents, onResync, upload } from "../engine.ts";
import { formatBytes } from "../format.ts";
import { freshId } from "../fresh-id.ts";
import { t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { Box, ChevronDown, Clipboard, Columns2, Copy, DangerCircle, Download, FileText, Film, Hand, type IconComponent, Image, Layers3, Maximize, Minus, MousePointer2, Music2, Pencil, Play, Plus, Redo2, Scissors, Skill, Trash2, Type, Undo2, Upload, WandSparkles, WindowFrame, X } from "../icons.ts";
import { download } from "../download.ts";
import { shortcut } from "../command-menu.tsx";
import { Button, Dialog, DropdownMenu, IconButton, Input, MenuAtPoint, type MenuEntry, Spinner, useConfirm, useToast } from "../ui/index.ts";
import { BoardMenu, boardName } from "./canvas-boards.tsx";
import { isEditableTarget } from "./chat-thread.tsx";
import { Actions, type CanvasActions, DocumentNode, FileNode, GEN_MEDIA, GroupNode, mediaKind, mediaKindOfPath, MediaNode, type NodeInputs, type NodeMediaInput, OtherNode, PickingOnCanvas, type PortMenu, type SaveDocumentResult, type Shown, TextNode } from "./canvas-nodes.tsx";
import { type AlignmentGuide, ALT_COPY_MIN_DISTANCE, cloneNodeForDuplicate, type DragNode, planDragEdits, prepareSnapContext, remapNodeRefs, SNAP_THRESHOLD, type SnapContext, snapNodeWithContext } from "./canvas-drag.ts";
import { applyOptimisticEdits, orderParentsFirst, readField } from "./canvas-optimistic.ts";
import { AUDIO_STAGE_SIZE, canvasDownloadName, type DropSizeEntry, GenerationMemory, type GenerationMediaKind, MAX_ZOOM, MIN_ZOOM, newDocumentPath, parseCanvasViews, pinchedViewport, putCanvasView, type RememberedGenerationSettings, renamedDocumentName, shouldConfirmFolderDrop, summarizeFolderDrop, WIDTH } from "./canvas-view.ts";
import { TableNode } from "./canvas-table.tsx";
import { CanvasRunTracker, CanvasUiStore } from "./canvas-store.ts";
import { filesInEntry } from "../pick.ts";
import { type PickedFile, zipFiles } from "../zip.ts";
import { intoProject, MediaPicker, type Picked } from "./media-picker.tsx";
import { runTool, useMediaTools } from "../media-tools.ts";
import { documentTitle, isMarkdownFile, sortMarkdownPaths } from "./design.tsx";
import type { ProjectFile } from "./project.tsx";

/** What "From assets" puts on the board at once, as many as canvas import takes. */
const MAX_PICKED = 20;
const CANVAS_VIEWS_KEY = "ohmygame:canvas-views";
const MOTION_SETTLE_MS = 140;
const IS_MAC = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);

/** Reads the last saved viewport for `(root, boardId)`, or undefined when none was saved yet. */
function readSavedViewport(root: string, boardId: string): Viewport | undefined {
  const entry = parseCanvasViews(readChoice(CANVAS_VIEWS_KEY))[`${root}\0${boardId}`];
  return entry ? { x: entry[0], y: entry[1], zoom: entry[2] } : undefined;
}

/** Persists a board's `{ x, y, zoom }` in a bounded LRU map synced through `/v1/ui` and `localStorage`. */
function saveBoardViewport(root: string, boardId: string, viewport: Viewport): void {
  const next = putCanvasView(parseCanvasViews(readChoice(CANVAS_VIEWS_KEY)), `${root}\0${boardId}`, viewport);
  if (next) keepChoice(CANVAS_VIEWS_KEY, JSON.stringify(next));
}

let clipboardWriteSeq = 0;

/**
 * Mirrors single-image or text-node copies into the OS clipboard so users can paste straight into Figma/Slack/etc.,
 * while keeping internal canvas paste intact. Must be invoked synchronously inside the copy gesture for WebKit.
 */
function copyNodesToSystemClipboard(chosen: readonly Shown[]): void {
  if (!chosen.length) return;
  if (chosen.length === 1) {
    const only = chosen[0]!;
    const onlyPath = only.data.file ? fileOfUrl(only.data.file) : undefined;
    if (only.data.file && mediaKind(only.data.node, onlyPath) === "image") {
      if (canCopyImage()) {
        const seq = ++clipboardWriteSeq;
        const png = fetchImageAsPng(only.data.file).then((blob) => {
          if (seq !== clipboardWriteSeq) throw new Error("superseded");
          return blob;
        });
        void writePngClipboard(png).catch(() => undefined);
      }
      return;
    }
  }
  const texts = chosen.flatMap((item) =>
    item.data.node.type === "text" && typeof item.data.node.data.text === "string" && item.data.node.data.text.trim() ? [item.data.node.data.text] : [],
  );
  if (texts.length === chosen.length && texts.length > 0) {
    clipboardWriteSeq++;
    void copyText(texts.join("\n\n"));
  }
}

/** The nodes a node reads (its prompt text, pictures, source model, plugin inputs), each once. */
function reads(node: CanvasNode): string[] {
  const data = node.data as Record<string, unknown>;
  const list = (value: unknown) => (Array.isArray(value) ? value : []);
  const inputs = node.type === "plugin" && data.inputs && typeof data.inputs === "object" ? Object.values(data.inputs).flatMap(list) : [];
  const references = [...list(data.images), ...list(data.references), data.promptSource, data.source, ...inputs] as { type?: string; nodeId?: unknown }[];
  return [...new Set(references.flatMap((reference) => (reference?.type === "node" && typeof reference.nodeId === "string" ? [reference.nodeId] : [])))];
}

/** Space held over the canvas pans it, as in OhMyGame and most canvases; not while typing or on focused buttons/sliders. */
function useSpacePan(target: React.RefObject<HTMLElement | null>): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.code !== "Space" || event.repeat || isInteractiveSpaceTarget(event.target) || !target.current?.matches(":hover")) return;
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

/** Structural value equality for plain canvas data (primitives, arrays, plain objects) to preserve memoized node references. */
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const right = b as unknown[];
    if (a.length !== right.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], right[i])) return false;
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key) || !sameValue(left[key], right[key])) return false;
  }
  return true;
}

/** The lines a board shows, as OhMyGame draws them: what each node reads, and the board's own lines. */
function lines(board: CanvasBoardData["board"], before: Edge[] = []): Edge[] {
  if (!board) return before.length ? [] : before;
  const kept = new Map(before.map((edge) => [edge.id, edge]));
  const ids = new Set(board.nodes.map((node) => node.id));
  const read = board.nodes.flatMap((node) => reads(node).filter((source) => ids.has(source)).map((source) => ({ id: `reads:${node.id}:${source}`, source, target: node.id })));
  const seen = new Set(read.map((edge) => `${edge.source}\0${edge.target}`));
  const drawn = board.edges
    .filter((edge) => ids.has(edge.source) && ids.has(edge.target) && !seen.has(`${edge.source}\0${edge.target}`))
    .map((edge) => ({ id: edge.id, source: edge.source, target: edge.target }));
  const next = [...read, ...drawn].map((edge) => {
    const old = kept.get(edge.id);
    const selected = old?.selected ?? false;
    if (old && old.source === edge.source && old.target === edge.target && Boolean(old.selected) === selected) return old;
    return { ...edge, selected };
  });
  return next.length === before.length && next.every((edge, index) => edge === before[index]) ? before : next;
}


/** A file dropped or uploaded, a folder dropped, or a file on this computer by its path (one picked from a project). */
type Dropped = File | { folder: string; entry: FileSystemDirectoryEntry } | { path: string; size?: number; dir?: boolean; count?: number };
type ResolvedDrop = File | { folder: string; picked: PickedFile[] } | { path: string; size?: number; dir?: boolean; count?: number };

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
const readType = (node: CanvasNode, filePath?: string) => mediaKind(node, filePath) ?? node.type;

/** Sizes of the nodes people size, when the board doesn't say (the engine's RESIZABLE). */
const SIZED: Record<string, { width: number; height: number }> = { text: { width: WIDTH, height: 120 }, group: { width: 480, height: 320 }, document: { width: 320, height: 360 }, table: { width: 640, height: 360 } };

function toDragNode(node: Shown, position = node.position): DragNode {
  return {
    id: node.id,
    type: node.data.node.type,
    parentId: node.parentId ?? null,
    position,
    width: node.measured?.width ?? node.data.node.width ?? SIZED[node.data.node.type]?.width ?? WIDTH,
    height: node.measured?.height ?? node.data.node.height ?? SIZED[node.data.node.type]?.height ?? WIDTH,
  };
}

function sameGuides(a: readonly AlignmentGuide[], b: readonly AlignmentGuide[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    const left = a[index]!;
    const right = b[index]!;
    if (left.axis !== right.axis || left.position !== right.position || left.from !== right.from || left.to !== right.to) return false;
  }
  return true;
}

/** Nodes copied on a canvas, pasted on any board of the same project (their files are that project's). */
let copied: { root: string; nodes: CanvasNode[]; fresh?: boolean } | undefined;
/** Last user-chosen generation model & params per media kind, remembered within this session. */
const rememberedGeneration = new GenerationMemory();
/** A document's or a table's copy would share what it holds; those aren't copied via clipboard. Groups copy with their children. */
const copyable = (node: CanvasNode) => !["document", "table"].includes(node.type);
/** Option/Alt-drag clones tables into independent table copies too; only file-backed documents stay non-duplicated. */
const altCopyable = (node: CanvasNode) => node.type !== "document";

function absoluteFlowPosition(byId: ReadonlyMap<string, Shown>, node: Shown): { x: number; y: number } {
  let x = node.position.x;
  let y = node.position.y;
  const seen = new Set<string>([node.id]);
  for (let parentId = node.parentId; parentId && !seen.has(parentId); ) {
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) break;
    x += parent.position.x;
    y += parent.position.y;
    parentId = parent.parentId;
  }
  return { x, y };
}

/** Grouped nodes share a group, or none, before they are grouped. */
const groupable = (chosen: Shown[]) => chosen.length > 1 && chosen.every((node) => node.parentId === chosen[0]!.parentId && !chosen.some((other) => other.id === node.parentId));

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
        const version = asset && !asset.missing ? fileVersion(asset) : undefined;
        media.push({
          type: "node",
          id: source.id,
          label: source.title || t(`canvas.kind.${inputKind}`),
          kind: inputKind,
          ...(asset && !asset.missing ? { file: fileUrl(root, asset.path, version), path: asset.path, ...(version ? { version } : {}) } : {}),
          ...(asset?.missing ? { missing: true } : {}),
        });
      } else if (entry?.type === "library" && typeof entry.assetId === "string") {
        const asset = data.assets[entry.assetId];
        const rawKind = mediaKindOfPath(asset?.path);
        const inputKind: NodeMediaInput["kind"] = rawKind === "video" || rawKind === "audio" || rawKind === "model" ? rawKind : "image";
        const version = asset && !asset.missing ? fileVersion(asset) : undefined;
        media.push({
          type: "library",
          id: entry.assetId,
          label: asset?.name ?? entry.assetId,
          kind: inputKind,
          ...(asset && !asset.missing ? { file: fileUrl(root, asset.path, version), path: asset.path, ...(version ? { version } : {}) } : {}),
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

/** Adjacency map (`source -> targets`) from `board`, decoupled from React Flow's UI `edges` selection state. */
function buildOutgoingMap(board: CanvasBoardData["board"] | undefined): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (!board) return map;
  const ids = new Set(board.nodes.map((node) => node.id));
  const link = (source: string, target: string) => {
    if (!ids.has(source) || !ids.has(target)) return;
    const list = map.get(source);
    if (list) list.push(target);
    else map.set(source, [target]);
  };
  for (const node of board.nodes) for (const source of reads(node)) link(source, node.id);
  for (const edge of board.edges) link(edge.source, edge.target);
  return map;
}

/** Nodes transitively reading `targetId` (including `targetId`), for cycle prevention and "Run from here". */
function collectDownstream(outgoing: ReadonlyMap<string, string[]>, targetId: string): Set<string> {
  const found = new Set([targetId]);
  for (const at of found) for (const next of outgoing.get(at) ?? []) found.add(next);
  return found;
}

/** The board as React Flow draws it; unchanged nodes keep their prior references so memoized node views skip re-renders. */
function toFlow(data: CanvasBoardData, root: string, before: Shown[], runs: CanvasBoardData["runs"]): Shown[] {
  const kept = new Map(before.map((node) => [node.id, node]));
  const boardNodes = orderParentsFirst(data.board?.nodes ?? []);
  const byId = new Map(boardNodes.map((node) => [node.id, node]));
  const outgoing = buildOutgoingMap(data.board);
  const candidates = boardNodes.flatMap((candidate) => {
    if (candidate.type === "group") return [];
    const assetPath = typeof candidate.data.assetId === "string" ? data.assets[candidate.data.assetId]?.path : undefined;
    return [{ id: candidate.id, type: readType(candidate, assetPath) }];
  });
  const canPickFor = (target: CanvasNode): boolean => {
    if (!GEN_MEDIA[target.type] || candidates.length < 2) return false;
    const linked = new Set(reads(target));
    const blocked = outgoing.has(target.id) ? collectDownstream(outgoing, target.id) : undefined;
    return candidates.some((candidate) => {
      if (candidate.id === target.id) return false;
      if (linked.has(candidate.id)) return true;
      if (blocked?.has(candidate.id)) return false;
      return Boolean(readField(candidate.type, target.type));
    });
  };
  const next = boardNodes.map((node) => {
    const old = kept.get(node.id);
    const assetId = typeof node.data.assetId === "string" ? node.data.assetId : undefined;
    const asset = assetId ? data.assets[assetId] : undefined;
    const version = asset && !asset.missing ? fileVersion(asset) : undefined;
    const inputs = nodeInputs(node, data, root, byId);
    const canPickOnCanvas = canPickFor(node);
    const nextType = kind(node, asset?.path);
    const position = old?.dragging ? old.position : node.position;
    const parentId = node.parentId || undefined;
    const style = SIZED[node.type] ? { width: node.width ?? SIZED[node.type]!.width, height: node.height ?? SIZED[node.type]!.height } : undefined;
    const selected = old?.selected ?? false;
    const dragging = old?.dragging ?? false;
    const nextData: Shown["data"] = {
      node,
      ...(asset
        ? asset.missing
          ? { missing: asset.path }
          : {
              file: fileUrl(root, asset.path, version),
              ...(asset.bytes !== undefined ? { fileBytes: asset.bytes } : {}),
              ...(version ? { fileVersion: version } : {}),
              ...(asset.width && asset.height ? { dimensions: { width: asset.width, height: asset.height } } : {}),
            }
        : {}),
      ...(runs[node.id] ? { run: runs[node.id] } : {}),
      ...(data.versions[node.id] ? { versions: data.versions[node.id] } : {}),
      ...(node.type === "document" && typeof node.data.path === "string" && data.documents?.[node.data.path] ? { document: data.documents[node.data.path] } : {}),
      ...(typeof node.data.tableId === "string" && data.tables?.[node.data.tableId] ? { table: data.tables[node.data.tableId] } : {}),
      ...(node.type === "file" && typeof node.data.path === "string" && data.files?.[node.data.path] ? { stats: data.files[node.data.path] } : {}),
      ...(inputs ? { inputs } : {}),
      ...(canPickOnCanvas ? { canPickOnCanvas: true } : {}),
    };
    if (
      old &&
      old.type === nextType &&
      old.position.x === position.x &&
      old.position.y === position.y &&
      old.parentId === parentId &&
      old.style?.width === style?.width &&
      old.style?.height === style?.height &&
      Boolean(old.selected) === selected &&
      Boolean(old.dragging) === dragging &&
      sameValue(old.data, nextData)
    ) {
      return old;
    }
    return {
      id: node.id,
      type: nextType,
      position,
      ...(parentId ? { parentId } : {}),
      ...(style ? { style } : {}),
      selected,
      dragging,
      data: nextData,
    };
  });
  return next.length === before.length && next.every((node, index) => node === before[index]) ? before : next;
}

/** The board shown and the nodes selected on it, for the chat to tell the agent; undefined once the canvas closes. */
export type CanvasFocus = { board: string; name: string; nodes: string[] } | undefined;

/** `onSaveStyle`: "Save style as Skill" was picked for the selected pictures, which the chat then carries. */
export function Canvas({ client, root, phone, files, knownFiles, onFocus, onSaveStyle, onOpenProjectModels, onOpenDesign, onChanged, onRenamed }: { client: EngineClient; root: string; phone: boolean; files?: ProjectFile[]; knownFiles?: ReadonlySet<string>; onFocus?: (focus: CanvasFocus) => void; onSaveStyle?: () => void; onOpenProjectModels?: () => void; onOpenDesign?: (path: string) => void; onChanged?: () => void; onRenamed?: (from: string, to: string) => void }) {
  return (
    <ReactFlowProvider>
      <Board client={client} root={root} phone={phone} files={files} knownFiles={knownFiles} onFocus={onFocus} onSaveStyle={onSaveStyle} onOpenProjectModels={onOpenProjectModels} onOpenDesign={onOpenDesign} onChanged={onChanged} onRenamed={onRenamed} />
    </ReactFlowProvider>
  );
}

function Board({ client, root, phone, files, knownFiles, onFocus, onSaveStyle, onOpenProjectModels, onOpenDesign, onChanged, onRenamed }: { client: EngineClient; root: string; phone: boolean; files?: ProjectFile[]; knownFiles?: ReadonlySet<string>; onFocus?: (focus: CanvasFocus) => void; onSaveStyle?: () => void; onOpenProjectModels?: () => void; onOpenDesign?: (path: string) => void; onChanged?: () => void; onRenamed?: (from: string, to: string) => void }) {
  const [data, setData] = useState<CanvasBoardData>();
  const [boardId, setBoardId] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const [nodes, setNodes, onNodesChange] = useNodesState<Shown>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const flow = useReactFlow<Shown, Edge>();
  const toast = useToast();
  const surface = useRef<HTMLDivElement>(null);
  // Reactive node state lives in a per-Board store; Actions keeps one identity across rename,
  // selection, picking and catalog updates, while its board-bound callbacks stay tied to their board.
  const [uiStore] = useState(() => new CanvasUiStore());
  const [runTracker] = useState(() => new CanvasRunTracker());
  const say = useCallback((cause: unknown) => setFailed(cause instanceof Error ? cause.message : String(cause)), []);
  const dataRef = useRef<CanvasBoardData | undefined>(undefined);
  const boardIdRef = useRef(boardId);
  boardIdRef.current = boardId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const assetCacheRef = useRef(new Map<string, CanvasBoardData["assets"][string]>());
  const editSeq = useRef(0);
  const loadSeq = useRef(0);
  const pendingByBoard = useRef(new Map<string, number>());
  const reloadAfterEdits = useRef(new Set<string>());
  const pendingCount = (id: string) => pendingByBoard.current.get(id) ?? 0;
  const adjustPending = (id: string, delta: number) => {
    const next = Math.max(0, pendingCount(id) + delta);
    if (next === 0) pendingByBoard.current.delete(id);
    else pendingByBoard.current.set(id, next);
    return next;
  };
  const reconcileTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const clearReconcileTimer = useCallback((jobId: string) => {
    const timer = reconcileTimersRef.current.get(jobId);
    if (timer === undefined) return;
    clearTimeout(timer);
    reconcileTimersRef.current.delete(jobId);
  }, []);
  const clearReconcileTimers = useCallback(() => {
    for (const timer of reconcileTimersRef.current.values()) clearTimeout(timer);
    reconcileTimersRef.current.clear();
  }, []);
  useEffect(() => clearReconcileTimers, [clearReconcileTimers]);
  useEffect(() => {
    assetCacheRef.current.clear();
    clearReconcileTimers();
    runTracker.reset();
  }, [root, clearReconcileTimers, runTracker]);
  const [guides, setGuides] = useState<AlignmentGuide[]>([]);
  const snapSessionRef = useRef<{ id: string; context: SnapContext } | undefined>(undefined);
  const moveSettleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const beginViewportMotion = useCallback(() => {
    clearTimeout(moveSettleTimerRef.current);
    moveSettleTimerRef.current = undefined;
    uiStore.setViewportMoving(true);
  }, [uiStore]);
  const endViewportMotion = useCallback(() => {
    clearTimeout(moveSettleTimerRef.current);
    moveSettleTimerRef.current = setTimeout(() => {
      moveSettleTimerRef.current = undefined;
      uiStore.setViewportMoving(false);
    }, MOTION_SETTLE_MS);
  }, [uiStore]);
  useEffect(() => () => clearTimeout(moveSettleTimerRef.current), []);
  const [altCopyIds, setAltCopyIds] = useState<ReadonlySet<string>>();
  const altCopyRef = useRef<{
    origins: Map<string, { x: number; y: number }>;
    absOrigins: Map<string, { x: number; y: number }>;
    rootIds: string[];
    cancelled: boolean;
  }>(undefined);
  const pendingSelectionRef = useRef<ReadonlySet<string>>(undefined);
  const altHeld = useRef(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Alt") altHeld.current = event.type === "keydown";
    };
    const reset = () => {
      altHeld.current = false;
    };
    addEventListener("keydown", onKey);
    addEventListener("keyup", onKey);
    addEventListener("blur", reset);
    return () => {
      removeEventListener("keydown", onKey);
      removeEventListener("keyup", onKey);
      removeEventListener("blur", reset);
    };
  }, []);

  const flowFrom = useCallback(
    (boardData: CanvasBoardData, before: Shown[]) => {
      const id = boardData.board?.id;
      const runs = id ? runTracker.overlayRuns(id, boardData.runs) : boardData.runs;
      return toFlow(boardData, root, before, runs);
    },
    [root, runTracker],
  );
  const syncRunOverlay = useCallback(() => {
    const currentData = dataRef.current;
    if (!currentData?.board) return;
    setNodes((before) => flowFrom(currentData, before));
  }, [flowFrom, setNodes]);
  const serverRunsFor = useCallback(
    (targetBoard: string) => (dataRef.current?.board?.id === targetBoard ? dataRef.current.runs : undefined),
    [],
  );

  const load = useCallback(async () => {
    if (boardId !== boardIdRef.current || !mountedRef.current) return;
    const req = ++loadSeq.current;
    const seqBefore = editSeq.current;
    try {
      const result = (await client.run("canvas_board", boardId ? { board: boardId } : {})).data as CanvasBoardData;
      if (req !== loadSeq.current || boardId !== boardIdRef.current || !mountedRef.current) return;
      const resultBoard = result.board?.id ?? "";
      if (pendingCount(resultBoard) > 0 || (resultBoard === (dataRef.current?.board?.id ?? "") && editSeq.current !== seqBefore)) return;
      for (const [id, asset] of Object.entries(result.assets)) {
        assetCacheRef.current.delete(id);
        assetCacheRef.current.set(id, asset);
        if (assetCacheRef.current.size > 500) {
          const oldest = assetCacheRef.current.keys().next().value;
          if (oldest !== undefined) assetCacheRef.current.delete(oldest);
        }
      }
      const prevBoardId = dataRef.current?.board?.id;
      const sameBoard = Boolean(prevBoardId && result.board?.id === prevBoardId);
      // Pin the resolved board ID after initial load so reordering boards never switches the user's open board.
      if (!boardId && result.board?.id) {
        boardIdRef.current = result.board.id;
        setBoardId(result.board.id);
      }
      if (result.board) runTracker.reconcileBoard(result.board.id, result.runs, req);
      dataRef.current = result;
      snapSessionRef.current = undefined;
      setData(result);
      const selectIds = pendingSelectionRef.current;
      const applyPending = Boolean(selectIds && result.board?.nodes.some((node) => selectIds.has(node.id)));
      if (applyPending) pendingSelectionRef.current = undefined;
      setNodes((before) => {
        const next = flowFrom(result, sameBoard ? before : []);
        return applyPending && selectIds ? next.map((node) => ({ ...node, selected: selectIds.has(node.id) })) : next;
      });
      setEdges((before) => lines(result.board, sameBoard ? before : []));
    } catch (cause) {
      if (req !== loadSeq.current || boardId !== boardIdRef.current || !mountedRef.current) return;
      // The board shown was removed (here or elsewhere): show the first.
      if (boardId && (cause as { body?: { code?: string } }).body?.code === "not_found") setBoardId(undefined);
      else say(cause);
    }
  }, [client, boardId, flowFrom, runTracker, say, setNodes, setEdges]);

  const reloadTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const scheduleReload = useCallback(() => {
    clearTimeout(reloadTimerRef.current);
    // Several writes land together (a node, its job, the registry, or a linked Markdown file): read once they settle.
    reloadTimerRef.current = setTimeout(() => {
      reloadTimerRef.current = undefined;
      const activeBoard = boardIdRef.current ?? dataRef.current?.board?.id ?? "";
      if (pendingCount(activeBoard) > 0) {
        reloadAfterEdits.current.add(activeBoard);
        return;
      }
      void load();
    }, 60);
  }, [load]);

  const referencedPathsSet = useMemo(
    () =>
      new Set([
        ...(data?.board?.nodes ?? [])
          .filter((node) => (node.type === "document" || node.type === "file") && typeof node.data.path === "string")
          .map((node) => node.data.path as string),
        ...Object.values(data?.assets ?? {}).map((asset) => asset.path),
      ]),
    [data?.board?.nodes, data?.assets],
  );
  const referencedPaths = useRef(referencedPathsSet);
  referencedPaths.current = referencedPathsSet;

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

  const reconcileJob = useCallback(
    async (jobId: string, attempt = 0) => {
      clearReconcileTimer(jobId);
      const outcome = await runTracker.reconcileJob(client, jobId);
      if (!mountedRef.current) return;
      if (outcome.kind === "retry") {
        if (runTracker.hasJob(jobId)) {
          const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
          const timer = setTimeout(() => {
            reconcileTimersRef.current.delete(jobId);
            void reconcileJob(jobId, attempt + 1);
          }, delay);
          reconcileTimersRef.current.set(jobId, timer);
        }
        return;
      }
      if (outcome.kind !== "settled") return;
      if (outcome.boardId === dataRef.current?.board?.id) {
        if (outcome.hadNodes) syncRunOverlay();
        scheduleReload();
      }
      if (outcome.errorMessage) say(outcome.errorMessage);
    },
    [clearReconcileTimer, client, runTracker, say, scheduleReload, syncRunOverlay],
  );

  useEffect(() => {
    void load();
    const stop = onNewEvents((event) => {
      if (event.type === "job.finished") {
        const finished = event.data as JobFinishedEvent;
        if (finished.entry !== "canvas_gen" || finished.cwd !== root || finished.status === "running") return;
        clearReconcileTimer(finished.id);
        const outcome = runTracker.finishJob(finished.id, finished.status);
        if (outcome.tracked) {
          if (outcome.hadNodes && outcome.boardId === dataRef.current?.board?.id) {
            syncRunOverlay();
            scheduleReload();
          }
          if (finished.status === "failed") void surfaceJobError(finished.id);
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
      scheduleReload();
    });
    const stopResync = onResync(() => {
      for (const jobId of runTracker.markResync()) void reconcileJob(jobId);
      scheduleReload();
    });
    return () => {
      stop();
      stopResync();
      clearTimeout(reloadTimerRef.current);
      reloadTimerRef.current = undefined;
    };
  }, [clearReconcileTimer, load, root, boardId, reconcileJob, runTracker, scheduleReload, surfaceJobError, syncRunOverlay]);

  const current = data?.board?.id;
  const applyOptimistic = useCallback(
    (edits: unknown[]): boolean => {
      const currentData = dataRef.current;
      if (!currentData?.board) return false;
      const patched = applyOptimisticEdits(currentData, edits, assetCacheRef.current);
      if (!patched) return false;
      dataRef.current = patched;
      snapSessionRef.current = undefined;
      setData(patched);
      setNodes((before) => flowFrom(patched, before));
      setEdges((before) => lines(patched.board, before));
      return true;
    },
    [flowFrom, setNodes, setEdges],
  );
  const boardKey = current ? `${root}\0${current}` : undefined;
  const [readyBoard, setReadyBoard] = useState<string>();
  const [settledBoard, setSettledBoard] = useState<string>();
  const viewportReady = Boolean(data) && (!boardKey || readyBoard === boardKey);
  useLayoutEffect(() => {
    uiStore.setViewportReady(viewportReady);
  }, [uiStore, viewportReady]);
  const markBoardReady = useCallback((key: string) => setReadyBoard(key), []);
  const markBoardSettled = useCallback((key: string) => setSettledBoard(key), []);
  const saveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pendingSave = useRef<{ root: string; boardId: string; viewport: Viewport }>(undefined);
  const flushSavedViewport = useCallback(() => {
    clearTimeout(saveTimer.current);
    saveTimer.current = undefined;
    const queued = pendingSave.current;
    pendingSave.current = undefined;
    if (queued) saveBoardViewport(queued.root, queued.boardId, queued.viewport);
  }, []);
  const scheduleSaveViewport = useCallback((saveRoot: string, saveBoardId: string, viewport: Viewport) => {
    pendingSave.current = { root: saveRoot, boardId: saveBoardId, viewport };
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      const queued = pendingSave.current;
      pendingSave.current = undefined;
      saveTimer.current = undefined;
      if (queued) saveBoardViewport(queued.root, queued.boardId, queued.viewport);
    }, 250);
  }, []);
  useEffect(() => {
    const onHide = () => flushSavedViewport();
    addEventListener("pagehide", onHide);
    return () => {
      removeEventListener("pagehide", onHide);
      flushSavedViewport();
    };
  }, [boardKey, flushSavedViewport]);
  const edit = useCallback(
    async (edits: unknown[], targetBoard = current ?? "") => {
      setFailed(undefined);
      try {
        const result = await client.run("canvas_edit", { ...(targetBoard ? { board: targetBoard } : {}), edits });
        return result.data as { added: string[]; undo: unknown[] };
      } catch (cause) {
        say(cause);
        reloadAfterEdits.current.add(targetBoard);
        return undefined;
      }
    },
    [client, current, say],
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
  const trackEdit = useCallback(
    <T,>(targetBoard: string, work: () => Promise<T>): Promise<T> => {
      editSeq.current += 1;
      adjustPending(targetBoard, 1);
      return serial(async () => {
        try {
          return await work();
        } finally {
          if (adjustPending(targetBoard, -1) === 0 && reloadAfterEdits.current.delete(targetBoard) && targetBoard === (dataRef.current?.board?.id ?? "")) {
            void load();
          }
        }
      });
    },
    [serial, load],
  );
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
      const targetBoard = current ?? "";
      const activeBoard = dataRef.current?.board?.id ?? "";
      const applied = targetBoard === activeBoard && applyOptimistic(edits);
      return trackEdit(targetBoard, async () => {
        const result = await edit(edits, targetBoard);
        if (result) {
          if (log === history.current && targetBoard === (dataRef.current?.board?.id ?? "")) record(log, result.undo);
          if (!applied) reloadAfterEdits.current.add(targetBoard);
        }
        return result?.added;
      });
    },
    [current, applyOptimistic, trackEdit, edit, record],
  );
  const step = useCallback(
    (from: "undo" | "redo") => {
      const log = history.current;
      const targetBoard = current ?? "";
      return trackEdit(targetBoard, async () => {
        const edits = log[from].pop();
        counted();
        if (!edits) return;
        reloadAfterEdits.current.add(targetBoard);
        const result = await edit(edits, targetBoard);
        if (!result) {
          log[from].push(edits);
          counted();
          return;
        }
        if (result.undo.length) log[from === "undo" ? "redo" : "undo"].push(result.undo);
        counted();
      });
    },
    [current, trackEdit, edit, counted],
  );
  const undo = useCallback(() => step("undo"), [step]);
  const redo = useCallback(() => step("redo"), [step]);
  // A new board starts a new history and resets transient editor modes.
  useEffect(() => {
    history.current = { undo: [], redo: [] };
    counted();
    setGuides((prev) => (prev.length ? [] : prev));
    snapSessionRef.current = undefined;
    clearTimeout(moveSettleTimerRef.current);
    moveSettleTimerRef.current = undefined;
    uiStore.setViewportMoving(false);
    altCopyRef.current = undefined;
    setAltCopyIds(undefined);
    pendingSelectionRef.current = undefined;
    uiStore.setRenamingId(undefined);
    setPickingOnCanvas(undefined);
  }, [current, counted, uiStore]);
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

  const loadModels = useCallback((media: string) => {
    void uiStore.loadModels(client, media);
  }, [client, uiStore]);
  // Pre-load model catalogs for kinds with remembered session settings so newly added nodes can validate them.
  useEffect(() => {
    for (const media of rememberedGeneration.kinds()) loadModels(media);
  }, [loadModels]);
  // A provider connected, a default changed, relay catalog updated, or a dev-linked `provides` plugin reloaded: refresh shown model lists.
  useEffect(
    () =>
      onNewEvents((event) => {
        if (
          event.type !== "providers.changed" &&
          event.type !== "plugin.changed" &&
          event.type !== "catalog.changed" &&
          event.type !== "relay.catalog.changed"
        ) {
          return;
        }
        uiStore.invalidateModels(client);
      }),
    [client, uiStore],
  );
  const rememberGeneration = useCallback((media: GenerationMediaKind, settings: RememberedGenerationSettings) => {
    rememberedGeneration.remember(media, settings);
  }, []);

  const startGen = useCallback(
    async (nodeIds: string[], targetBoard = current) => {
      if (!targetBoard || !nodeIds.length) return;
      const runs = serverRunsFor(targetBoard);
      if (nodeIds.some((id) => runTracker.isBusy(targetBoard, id, runs))) return;
      setFailed(undefined);
      const token = runTracker.begin(targetBoard, nodeIds);
      if (targetBoard === dataRef.current?.board?.id) syncRunOverlay();
      const releaseAndRefresh = () => {
        const released = runTracker.release(token);
        if (!released || !mountedRef.current) return false;
        if (targetBoard === dataRef.current?.board?.id) {
          syncRunOverlay();
          scheduleReload();
        }
        return true;
      };
      try {
        // Ensure any queued prompt, model, or parameter edit finishes persisting before `canvas_gen` reads the board.
        await queue.current;
        if (!mountedRef.current || !runTracker.has(token)) return;
        // A person's click is their yes; pass `force: true` so explicit UI runs always generate a fresh variant.
        const response = await client.call("canvas_gen", { board: targetBoard, nodes: nodeIds, force: true }, { wait: 0, yes: true });
        if ("error" in response) {
          if (releaseAndRefresh()) say(response.error.message);
        } else if ("confirm" in response) {
          if (releaseAndRefresh()) say(response.confirm.text);
        } else if ("job" in response && response.job.status === "running") {
          const accepted = runTracker.accept(token, response.job.id, loadSeq.current, serverRunsFor(targetBoard));
          if (!accepted || !mountedRef.current) return;
          if (accepted.boardId === dataRef.current?.board?.id) syncRunOverlay();
          if (accepted.alreadyFinished) {
            if (accepted.boardId === dataRef.current?.board?.id) scheduleReload();
            if (accepted.alreadyFinished === "failed") void surfaceJobError(response.job.id);
          } else if (accepted.crossedResync) {
            void reconcileJob(response.job.id);
          }
        } else {
          if (releaseAndRefresh() && "job" in response && response.job.status === "failed" && response.job.error) {
            say(response.job.error.message);
          }
        }
      } catch (cause) {
        if (releaseAndRefresh()) say(cause);
      }
    },
    [client, current, reconcileJob, runTracker, say, scheduleReload, serverRunsFor, surfaceJobError, syncRunOverlay],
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
  const { selectedNodes, picked, batch, selectedGroups, selection, batchRunning } = useMemo(() => {
    const selectedNodes: Shown[] = [];
    const picked = new Set<string>();
    const selectedGroups: Shown[] = [];
    for (const node of nodes) {
      if (!node.selected) continue;
      selectedNodes.push(node);
      picked.add(node.id);
      if (node.data.node.type === "group") selectedGroups.push(node);
    }
    const batch = picked.size
      ? nodes.filter((node) => GEN_MEDIA[node.data.node.type] && (picked.has(node.id) || (node.parentId !== undefined && picked.has(node.parentId))))
      : [];
    const selection = selectedNodes.map((node) => node.id).join("\n");
    const batchRunning = batch.some((node) => node.data.run?.status === "running");
    return { selectedNodes, picked, batch, selectedGroups, selection, batchRunning };
  }, [nodes]);
  const pickedIds = useMemo(() => (selection ? selection.split("\n") : []), [selection]);
  const multiSelected = picked.size > 1;
  const offerBatch = !phone && (batch.length > 1 || (batch.length === 1 && !picked.has(batch[0]!.id)));
  const canGroupSelected = !phone && groupable(selectedNodes);
  const canUngroupSelected = !phone && selectedGroups.length > 0;
  const singleSelectedGroup = !phone && selectedNodes.length === 1 && selectedGroups.length === 1 ? selectedGroups[0] : undefined;
  const [pickingOnCanvas, setPickingOnCanvas] = useState<string>();
  const showSelectionToolbar = !pickingOnCanvas && (offerBatch || canGroupSelected || canUngroupSelected);
  const runBatch = async (list = batch) => {
    const targetBoard = current;
    const ids = list.map((node) => node.id);
    if (!targetBoard || !ids.length) return;
    if (ids.some((id) => runTracker.isBusy(targetBoard, id, serverRunsFor(targetBoard)))) return;
    if (!(await confirm({ title: t("canvas.runSelectedTitle", { count: ids.length }), description: t("canvas.runSelectedDescription"), confirmLabel: t("canvas.run") }))) return;
    if (!mountedRef.current || (boardIdRef.current ?? dataRef.current?.board?.id) !== targetBoard) return;
    await startGen(ids, targetBoard);
  };

  // A new node: in the middle of the view, where the board was double-clicked, or beside a node and connected to it.
  const [pickingDoc, setPickingDoc] = useState<{ at?: { x: number; y: number }; from?: PortMenu }>();
  const markdownPaths = useMemo(
    () => sortMarkdownPaths((files ?? []).map((file) => file.path).filter(isMarkdownFile), data?.mainDocument),
    [files, data?.mainDocument],
  );
  const placeNode = async (type: AddType, extra: Record<string, unknown>, at?: { x: number; y: number }, from?: PortMenu) => {
    const width = SIZED[type]?.width ?? (type === "audio" ? AUDIO_STAGE_SIZE.width : WIDTH);
    const height = SIZED[type]?.height ?? (type === "audio" ? AUDIO_STAGE_SIZE.height : type === "video" ? 180 : WIDTH);
    const anchor = from && flow.getNode(from.node);
    const dropAt = at ?? from?.at;
    let position: { x: number; y: number };
    let parentId: string | undefined;
    if (from && dropAt) {
      // Port dragged onto blank canvas: place the new node anchored at the drop point.
      position = {
        x: from.port === "source" ? dropAt.x : dropAt.x - width,
        y: dropAt.y - height / 2,
      };
    } else if (anchor && from) {
      // Port clicked: what reads the node to its right, what it reads to its left, moved down past nodes in the way.
      const x = from.port === "source" ? anchor.position.x + (anchor.measured?.width ?? WIDTH) + 120 : anchor.position.x - width - 120;
      const taken = flow.getNodes().filter((node) => node.parentId === anchor.parentId);
      let y = anchor.position.y;
      const blocking = () => taken.find((node) => x < node.position.x + (node.measured?.width ?? WIDTH) && node.position.x < x + width && y < node.position.y + (node.measured?.height ?? WIDTH) + 40 && node.position.y < y + height + 40);
      for (let block = blocking(), tries = 0; block && tries < 50; block = blocking(), tries++) y = block.position.y + (block.measured?.height ?? WIDTH) + 40;
      position = { x, y };
      parentId = anchor.parentId;
    } else if (dropAt) position = dropAt;
    else {
      const box = surface.current?.getBoundingClientRect();
      const center = flow.screenToFlowPosition({ x: (box?.left ?? 0) + (box?.width ?? 0) / 2, y: (box?.top ?? 0) + (box?.height ?? 0) / 3 });
      position = { x: center.x - width / 2, y: center.y };
    }
    const id = `${type}-${freshId().slice(0, 8)}`;
    const edits: unknown[] = [{ op: "add", id, type, ...extra, position: { x: Math.round(position.x), y: Math.round(position.y) }, ...(parentId ? { parentId } : {}) }];
    if (from) edits.push(from.port === "source" ? { op: "connect", from: from.node, to: id } : { op: "connect", from: id, to: from.node });
    const added = await change(edits);
    if (added?.length) setNodes((list) => list.map((node) => ({ ...node, selected: node.id === id })));
  };
  const createAndPlaceDocument = async (name: string, at?: { x: number; y: number }, from?: PortMenu) => {
    try {
      const made = (await client.run("file_new", { path: newDocumentPath(name, !markdownPaths.length), free: true })).data as { path: string };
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
      else await createAndPlaceDocument("", at, from);
      return;
    }
    const title = type === "image" ? t("canvas.newImage") : type === "group" ? t("canvas.group") : type === "table" ? t(`canvas.kind.${type}`) : undefined;
    const media = GEN_MEDIA[type];
    const list = media ? uiStore.models(media) : undefined;
    const remembered = media && typeof list === "object" ? rememberedGeneration.resolve(media, list.models, list.off) : {};
    const seededData: Record<string, unknown> = {
      ...(remembered.model ? { model: remembered.model } : {}),
      ...(remembered.params && Object.keys(remembered.params).length ? { params: remembered.params } : {}),
    };
    const extra: Record<string, unknown> = {
      ...(title ? { title } : {}),
      ...(Object.keys(seededData).length ? { data: seededData } : {}),
    };
    await placeNode(type, extra, at, from);
  };
  const addItems = (at?: { x: number; y: number }, from?: PortMenu): MenuEntry[] => {
    const anchor = from && saved(from.node);
    const anchorPath = anchor && typeof anchor.data.assetId === "string" ? data?.assets[anchor.data.assetId]?.path : undefined;
    return ADDABLE.filter(({ type }) => !anchor || (from.port === "source" ? Boolean(readField(readType(anchor, anchorPath), type)) : Boolean(readField(type, anchor.type)))).map(({ type, icon: Icon, label }) => ({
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
  const importingRef = useRef(false);
  const [dropping, setDropping] = useState(false);
  // As OhMyGame's canvas: Select drags nodes and draws a selection box, Pan drags the board; holding Space pans too.
  const [mode, setMode] = useState<"pointer" | "pan">("pointer");
  const spacePanning = useSpacePan(surface);
  const panning = mode === "pan" || spacePanning;
  const picker = useRef<HTMLInputElement>(null);
  const [picking, setPicking] = useState(false);
  const importFiles = async (files: Dropped[], at?: { x: number; y: number }, confirmLarge = false) => {
    if (!files.length || importingRef.current) return;
    const box = surface.current?.getBoundingClientRect();
    const where = at ?? flow.screenToFlowPosition({ x: (box?.left ?? 0) + (box?.width ?? 0) / 2, y: (box?.top ?? 0) + (box?.height ?? 0) / 3 });
    importingRef.current = true;
    setFailed(undefined);
    const log = history.current;
    try {
      // Resolve dropped folder entries immediately while FileSystemDirectoryEntry handles are live.
      const resolved: ResolvedDrop[] = await Promise.all(
        files.map(async (file): Promise<ResolvedDrop> => (file instanceof File || "path" in file ? file : { folder: file.folder, picked: await filesInEntry(file.entry) })),
      );
      if (confirmLarge) {
        const sizeEntries = resolved.flatMap((item): DropSizeEntry[] =>
          item instanceof File
            ? [{ size: item.size }]
            : "picked" in item
              ? item.picked.length
                ? item.picked.map((entry) => ({ size: entry.file.size, folder: true }))
                : [{ size: 0, count: 0, folder: true }]
              : [{ size: item.size, ...(item.dir ? { folder: true, count: item.count ?? 0 } : {}) }],
        );
        if (shouldConfirmFolderDrop(sizeEntries)) {
          const { count, bytes, hasFolder } = summarizeFolderDrop(sizeEntries);
          const accepted = await confirm({
            title: hasFolder
              ? count === 1
                ? t("canvas.importFolderTitleOne")
                : t("canvas.importFolderTitle", { count })
              : t("canvas.importFilesTitle", { count }),
            description: hasFolder
              ? count === 1
                ? t("canvas.importFolderDetailOne", { size: formatBytes(bytes) })
                : t("canvas.importFolderDetail", { count, size: formatBytes(bytes) })
              : t("canvas.importFilesDetail", { count, size: formatBytes(bytes) }),
            confirmLabel: t("canvas.importFolderConfirm"),
          });
          if (!accepted) return;
        }
      }
      setImporting(true);
      // A folder goes packed as a ZIP, its name ending in / (canvas import unpacks it).
      const paths = await Promise.all(
        resolved.map(async (file) => (file instanceof File ? upload(file, file.name) : "path" in file ? file.path : upload(await zipFiles(file.picked), `${file.folder}.zip`))),
      );
      const result = await serial(async () => {
        const result = await client.run("canvas_import", { files: paths, names: resolved.map((file) => (file instanceof File ? file.name : "path" in file ? "" : `${file.folder}/`)), x: Math.round(where.x - WIDTH / 2), y: Math.round(where.y), ...(current ? { board: current } : {}) });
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
    } finally {
      importingRef.current = false;
      setImporting(false);
    }
  };
  const carriesFiles = (event: React.DragEvent) => !phone && event.dataTransfer.types.includes("Files");
  useFileDrop(surface, {
    disabled: phone || importing,
    onHover: setDropping,
    onDrop: (entries, point) =>
      void importFiles(
        entries.map((entry) => ({ path: entry.path, size: entry.size, dir: entry.dir, count: entry.count })),
        flow.screenToFlowPosition(point),
        true,
      ),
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
  const inFlightDocumentSaves = useRef(new Map<string, Promise<SaveDocumentResult>>());
  const saveDocument = useCallback(
    async (filePath: string, content: string, base?: string, notifyOnConflict = false): Promise<SaveDocumentResult> => {
      const runSave = async (): Promise<SaveDocumentResult> => {
        try {
          const result = await client.run("file_write", { path: filePath, content, ...(base !== undefined ? { base } : {}) });
          const data = result.data as { merged?: boolean; content?: string } | undefined;
          const merged = Boolean(data?.merged && typeof data.content === "string");
          const written = merged ? data!.content! : content;
          await load();
          return { status: "saved", content: written, ...(merged ? { merged: true } : {}) };
        } catch (cause) {
          if ((cause as { body?: { code?: string } }).body?.code === "conflict") {
            if (notifyOnConflict) say(t("designDoc.conflict"));
            await load();
            return { status: "conflict" };
          }
          say(cause);
          return { status: "failed" };
        }
      };
      const pending = runSave();
      inFlightDocumentSaves.current.set(filePath, pending);
      try {
        return await pending;
      } finally {
        if (inFlightDocumentSaves.current.get(filePath) === pending) inFlightDocumentSaves.current.delete(filePath);
      }
    },
    [client, load, say],
  );
  const startRename = useCallback((nodeId: string) => uiStore.setRenamingId(nodeId), [uiStore]);
  const finishRename = useCallback(
    (node: CanvasNode, next?: string) => {
      uiStore.clearRenaming(node.id);
      if (!next) return;
      // A document node is its Markdown file, so renaming it renames the file; engine `moveAssets` clears any stale title across boards.
      const filePath = node.type === "document" && typeof node.data.path === "string" ? node.data.path : undefined;
      if (filePath && !dataRef.current?.documents[filePath]?.missing) {
        const renamed = renamedDocumentName(next, filePath);
        if (renamed.kind === "invalid") return;
        if (renamed.kind === "same") {
          if (node.title) void change([{ op: "update", id: node.id, title: null }]);
          return;
        }
        void (async () => {
          try {
            const pendingSave = inFlightDocumentSaves.current.get(filePath);
            if (pendingSave) await pendingSave;
            const result = (await client.run("file_rename", { path: filePath, name: renamed.name })).data as { path?: string } | undefined;
            if (result?.path && result.path !== filePath) onRenamed?.(filePath, result.path);
            onChanged?.();
            await load();
          } catch (cause) {
            say(cause);
          }
        })();
        return;
      }
      const editOp =
        node.type === "group"
          ? { op: "update", id: node.id, title: next, data: { name: next } }
          : node.type === "table"
            ? { op: "table", id: node.id, title: next }
            : { op: "update", id: node.id, title: next };
      void change([editOp]);
    },
    [change, client, load, onChanged, onRenamed, say, uiStore],
  );
  const openPort = useCallback((menu: PortMenu) => setPortMenu(menu), []);
  const [pickingRefsFor, setPickingRefsFor] = useState<{ node: CanvasNode; max: number; kinds: ("image" | "video" | "audio")[] }>();
  const pickReferences = useCallback((node: CanvasNode, max: number, kinds: ("image" | "video" | "audio")[]) => setPickingRefsFor({ node, max, kinds }), []);
  const outgoingById = useMemo(() => buildOutgoingMap(data?.board), [data?.board]);
  const downstreamOf = useCallback((targetId: string): Set<string> => collectDownstream(outgoingById, targetId), [outgoingById]);
  /** A node and the ones that read it, and those that read them: what runs again when it changed. */
  const following = (id: string) => {
    const found = downstreamOf(id);
    return nodes.filter((node) => found.has(node.id) && GEN_MEDIA[node.data.node.type]);
  };
  const togglePickOnCanvas = useCallback((nodeId: string) => {
    setAddMenu(undefined);
    setPortMenu(undefined);
    setContextMenu(undefined);
    setPickingOnCanvas((currentId) => (currentId === nodeId ? undefined : nodeId));
  }, []);
  // Exit pick-references mode if the target node disappears or the user presses Escape (when no modal dialog is open).
  useEffect(() => {
    if (pickingOnCanvas && !data?.board?.nodes.some((node) => node.id === pickingOnCanvas)) setPickingOnCanvas(undefined);
  }, [pickingOnCanvas, data]);
  useEffect(() => {
    if (!pickingOnCanvas) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isComposing(event)) return;
      if (document.querySelector('[role="dialog"]')) return;
      if (isEditableTarget(event.target) || (event.target instanceof HTMLElement && event.target.closest(".user-message-editor"))) return;
      event.preventDefault();
      event.stopPropagation();
      const targetId = pickingOnCanvas;
      setPickingOnCanvas(undefined);
      setNodes((list) => list.map((node) => ({ ...node, selected: node.id === targetId })));
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [pickingOnCanvas, setNodes]);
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
  // Removes a library reference synchronously against `dataRef.current` so rapid clicks stay ordered and instant.
  const removeLibraryReference = useCallback(
    (nodeId: string, field: "images" | "references", assetId: string) => {
      const fresh = dataRef.current?.board?.nodes.find((candidate) => candidate.id === nodeId);
      if (!fresh) return;
      const existing = Array.isArray(fresh.data[field]) ? (fresh.data[field] as { type?: string; assetId?: string }[]) : [];
      const next = existing.filter((entry) => !(entry?.type === "library" && entry.assetId === assetId));
      if (next.length === existing.length) return;
      void change([{ op: "update", id: nodeId, data: { [field]: next } }]);
    },
    [change],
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
  // Mirror remaining Board-owned values into the UI store in one batched layout update (never during render).
  useLayoutEffect(() => {
    uiStore.setBoard({ knownFiles, tools, mainDocument });
  }, [uiStore, knownFiles, tools, mainDocument]);
  const onOpenDesignRef = useRef(onOpenDesign);
  onOpenDesignRef.current = onOpenDesign;
  const onOpenProjectModelsRef = useRef(onOpenProjectModels);
  onOpenProjectModelsRef.current = onOpenProjectModels;
  const hasOpenDesign = Boolean(onOpenDesign);
  const hasOpenProjectModels = Boolean(onOpenProjectModels);
  const openDesign = useMemo(() => (hasOpenDesign ? (path: string) => onOpenDesignRef.current?.(path) : undefined), [hasOpenDesign]);
  const openProjectModels = useMemo(() => (hasOpenProjectModels ? () => onOpenProjectModelsRef.current?.() : undefined), [hasOpenProjectModels]);
  const actions = useMemo<CanvasActions>(
    () => ({
      boardId: current ?? "",
      root,
      readOnly: phone,
      ui: uiStore,
      change,
      run,
      cancelRun,
      loadModels,
      placeBeside,
      openPort,
      applyTool,
      setMain,
      saveDocument,
      startRename,
      finishRename,
      pickReferences,
      removeLibraryReference,
      togglePickOnCanvas,
      rememberGeneration,
      ...(openDesign ? { openDesign } : {}),
      ...(openProjectModels ? { openProjectModels } : {}),
    }),
    [current, root, phone, uiStore, change, run, cancelRun, loadModels, placeBeside, openPort, applyTool, setMain, saveDocument, startRename, finishRename, pickReferences, removeLibraryReference, togglePickOnCanvas, rememberGeneration, openDesign, openProjectModels],
  );
  // Dedicated edge hover store so hovering one wire only re-renders the 1-2 affected edges (not all edges or Board).
  const markerPrefix = useId().replace(/:/g, "");
  const hoveredRef = useRef<{ id: string; ready: boolean }>(undefined);
  const hoverListenersRef = useRef(new Set<() => void>());
  const leavingEdge = useRef(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  const getHover = useCallback(() => hoveredRef.current, []);
  const subscribeHover = useCallback((listener: () => void) => {
    hoverListenersRef.current.add(listener);
    return () => {
      hoverListenersRef.current.delete(listener);
    };
  }, []);
  const setHover = useCallback((next?: { id: string; ready: boolean }) => {
    const prev = hoveredRef.current;
    if (prev?.id === next?.id && prev?.ready === next?.ready) return;
    hoveredRef.current = next;
    for (const listener of hoverListenersRef.current) listener();
  }, []);
  const enterEdge = useCallback(
    (id: string, immediate = false) => {
      clearTimeout(hoverTimer.current);
      leavingEdge.current = false;
      if (hoveredRef.current?.id === id && hoveredRef.current.ready) return;
      setHover({ id, ready: immediate });
      if (!immediate) hoverTimer.current = setTimeout(() => hoveredRef.current?.id === id && setHover({ id, ready: true }), 120);
    },
    [setHover],
  );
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
  }, [setHover]);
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
      getHover,
      subscribeHover,
      enter: enterEdge,
      leave: leaveEdge,
      openMenu: openEdgeMenu,
      arrow: `${markerPrefix}-arrow`,
      arrowHover: `${markerPrefix}-arrow-hover`,
      arrowSelected: `${markerPrefix}-arrow-selected`,
    }),
    [getHover, subscribeHover, enterEdge, leaveEdge, openEdgeMenu, markerPrefix],
  );
  // The board as its file has it, indexed by id for O(1) lookups.
  const savedById = useMemo(() => new Map((data?.board?.nodes ?? []).map((node) => [node.id, node])), [data?.board?.nodes]);
  const saved = useCallback((id: string) => savedById.get(id), [savedById]);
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
    const ids = new Map(originals.map((node) => [node.id, `${node.type}-${freshId().slice(0, 8)}`]));
    const roots = originals.filter((node) => !node.parentId || !ids.has(node.parentId));
    const anchor = roots[0] ?? originals[0]!;
    const shift = at ? { x: at.x - anchor.position.x, y: at.y - anchor.position.y } : { x: 40, y: 40 };
    const copies = originals.map(({ id, type, title, description, position, width, height, parentId, data: fields }) => {
      const copiedParent = parentId ? ids.get(parentId) : undefined;
      const kept = copiedParent ?? (parentId && !at && saved(parentId) ? parentId : undefined);
      const nextPos = copiedParent
        ? { x: Math.round(position.x), y: Math.round(position.y) }
        : { x: Math.round(position.x + shift.x), y: Math.round(position.y + shift.y) };
      const data = remapNodeRefs(fields, (read) => ids.get(read) ?? (saved(read) ? read : undefined));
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
    const idSet = new Set(ids);
    copyNodesToSystemClipboard(nodes.filter((node) => idSet.has(node.id)));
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
          void importFiles(
            entries.map((entry) => ({ path: entry.path, size: entry.size, dir: entry.dir, count: entry.count })),
            undefined,
            true,
          );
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
      const targetBoard = current ?? "";
      await trackEdit(targetBoard, async () => {
        const latest = (await client.run("canvas_board", targetBoard ? { board: targetBoard } : {})).data as CanvasBoardData;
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
        reloadAfterEdits.current.add(targetBoard);
        const result = await edit([{ op: "update", id: target.id, data: { [field]: [...existing, ...added] } }], targetBoard);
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
    const downloadable = chosen.flatMap((node) => (node.data.file ? [{ url: node.data.file, name: canvasDownloadName(node.data.node.title, fileOfUrl(node.data.file) ?? "file") }] : []));
    const running: MenuEntry[] = batch.length > 1 ? [{ label: t("canvas.runSelected", { count: batch.length }), icon: <Play size="sm" />, disabled: batchRunning, onSelect: () => void runBatch() }] : one && GEN_MEDIA[one.data.node.type] ? [{ label: t("canvas.run"), icon: <Play size="sm" />, disabled: one.data.run?.status === "running", onSelect: () => void run(one.id) }] : [];
    const chain = one && batch.length <= 1 ? following(one.id) : [];
    if (chain.length > 1 || (chain.length === 1 && chain[0] !== one)) running.push({ label: t("canvas.runFromHere"), icon: <Play size="sm" />, disabled: chain.some((node) => node.data.run?.status === "running"), onSelect: () => void runBatch(chain) });
    const path = one?.data.file && fileOfUrl(one.data.file);
    const media = one && mediaKind(one.data.node, path);
    const toolKind = media === "model" ? "3d" : media;
    const usable = path && toolKind ? tools.filter((tool) => tool.media.includes(toolKind)) : [];
    const pictures = onSaveStyle && chosen.every((node) => mediaKind(node.data.node, node.data.file ? fileOfUrl(node.data.file) : undefined) === "image" && node.data.file);
    return [
      ...running,
      ...(one ? [{ label: t("canvas.rename"), icon: <Pencil size="sm" />, onSelect: () => startRename(one.id) }] : []),
      ...(copies
        ? [
            { label: t("canvas.copy"), icon: <Copy size="sm" />, shortcut: shortcut("C"), onSelect: () => copy(chosen.map((node) => node.id)) },
            { label: t("canvas.duplicate"), icon: <Layers3 size="sm" />, shortcut: shortcut("D"), onSelect: () => void place(expandForCopy(chosen.map((node) => node.id))) },
          ]
        : []),
      ...(one
        ? [
            {
              label: t("canvas.copyNodeId"),
              icon: <Clipboard size="sm" />,
              onSelect: () => void copyText(one.id).then((done) => done && toast({ title: t("common.copied") })),
            },
          ]
        : []),
      ...(groupable(chosen) ? [{ label: t("canvas.group"), icon: <WindowFrame size="sm" />, shortcut: shortcut("G"), onSelect: () => void groupNodes(chosen) }] : []),
      // A group taken away leaves what it held where it was.
      ...(chosenGroups.length > 0 ? [{ label: t("canvas.ungroup"), icon: <WindowFrame size="sm" />, shortcut: shortcut("G", true), onSelect: () => void ungroupNodes(chosenGroups) }] : []),
      ...usable.map((tool) => ({ label: tool.title, icon: <WandSparkles size="sm" />, onSelect: () => void applyTool(one!.id, tool.name, path!) })),
      ...(downloadable.length ? [{ label: t("canvas.download"), icon: <Download size="sm" />, onSelect: () => downloadable.forEach((item) => download(item.url, item.name)) }] : []),
      ...(pictures ? [{ label: t("chat.saveStyleSkill"), icon: <Skill size="sm" />, onSelect: () => onSaveStyle() }] : []),
      "separator",
      { label: t("canvas.delete"), icon: <Trash2 size="sm" />, danger: true, onSelect: () => void flow.deleteElements({ nodes: chosen.map((node) => ({ id: node.id })) }) },
    ];
  };
  const board = useMemo(() => data?.boards.find((option) => option.id === current), [data?.boards, current]);
  // What the chat tells the agent: the board and, as OhMyGame's, the nodes selected on it.
  const named = board ? boardName(board.name) : undefined;
  useEffect(() => {
    if (current && named) onFocus?.({ board: current, name: named, nodes: pickedIds });
  }, [current, named, pickedIds, onFocus]);
  useEffect(() => () => onFocus?.(undefined), [onFocus]);

  // Escape cancels an in-progress Option/Alt-drag duplication and immediately snaps dragged nodes back.
  useEffect(() => {
    if (!altCopyIds?.size) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const session = altCopyRef.current;
      if (!session || session.cancelled) return;
      event.preventDefault();
      event.stopPropagation();
      session.cancelled = true;
      setAltCopyIds(undefined);
      setGuides((prev) => (prev.length ? [] : prev));
      setNodes((list) =>
        list.map((item) => {
          const origin = session.origins.get(item.id);
          return origin ? { ...item, position: origin } : item;
        }),
      );
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [altCopyIds, setNodes]);

  // Snap single-node drags to sibling edges/centers purely from React Flow's measured bounds (zero DOM reads),
  // reusing one precomputed candidate snapshot across pointermove frames for the active drag.
  const handleNodesChange = useCallback<OnNodesChange<Shown>>(
    (changes) => {
      const clearGuides = () => {
        snapSessionRef.current = undefined;
        setGuides((prev) => (prev.length ? [] : prev));
      };
      const cancelledOrigins = altCopyRef.current?.cancelled ? altCopyRef.current.origins : undefined;
      if (cancelledOrigins) {
        clearGuides();
        for (const item of changes.getByType("position")) {
          if (cancelledOrigins.has(item.id)) changes.remove(item);
        }
        onNodesChange(changes);
        return;
      }
      if (phone || altHeld.current) {
        clearGuides();
        onNodesChange(changes);
        return;
      }
      if (changes.getByType("dimensions").length || changes.getByType("add").length || changes.getByType("remove").length) {
        snapSessionRef.current = undefined;
      }
      const positions = changes.getByType("position");
      const moving = positions.filter((item) => item.dragging === true && item.position !== undefined);
      if (moving.length === 1) {
        const changeItem = moving[0]!;
        if (positions.some((item) => item.id !== changeItem.id)) {
          snapSessionRef.current = undefined;
        }
        let session = snapSessionRef.current;
        let dragged: Shown | undefined;
        if (!session || session.id !== changeItem.id) {
          const all = flow.getNodes();
          const otherDragging = all.some((node) => node.dragging && node.id !== changeItem.id);
          dragged = all.find((node) => node.id === changeItem.id);
          if (!otherDragging && dragged) {
            const snapshot = all.map((node) => toDragNode(node, node.id === changeItem.id ? changeItem.position! : node.position));
            session = { id: changeItem.id, context: prepareSnapContext(changeItem.id, snapshot) };
            snapSessionRef.current = session;
          } else {
            snapSessionRef.current = undefined;
          }
        } else {
          dragged = flow.getNode(changeItem.id);
        }
        if (session && dragged) {
          const active = toDragNode(dragged, changeItem.position!);
          const snapped = snapNodeWithContext(active, session.context, SNAP_THRESHOLD);
          setGuides((prev) => (sameGuides(prev, snapped.guides) ? prev : snapped.guides));
          if (snapped.position.x !== changeItem.position!.x || snapped.position.y !== changeItem.position!.y) {
            changes.remove(changeItem);
            changes.add({ ...changeItem, position: snapped.position });
          }
          onNodesChange(changes);
          return;
        }
      }
      if (moving.length > 1 || positions.some((item) => item.dragging === false)) clearGuides();
      onNodesChange(changes);
    },
    [phone, flow, onNodesChange],
  );

  // Starts Option/Alt-drag duplication when the user initiates a drag while holding Alt/Option.
  const handleNodeDragStart = (event: MouseEvent | TouchEvent, _node: Shown, dragged: Shown[]) => {
    snapSessionRef.current = undefined;
    setAddMenu(undefined);
    setPortMenu(undefined);
    setContextMenu(undefined);
    altCopyRef.current = undefined;
    setAltCopyIds(undefined);
    if (phone || pickTarget || !(event.altKey || altHeld.current) || !dragged.length) return;
    const draggedIds = new Set(dragged.map((item) => item.id));
    const rootIds = dragged
      .filter((item) => (!item.parentId || !draggedIds.has(item.parentId)) && altCopyable(item.data.node))
      .map((item) => item.id);
    if (!rootIds.length) return;
    const all = flow.getNodes();
    const byId = new Map(all.map((item) => [item.id, item]));
    for (const item of dragged) byId.set(item.id, item);
    const origins = new Map<string, { x: number; y: number }>();
    const absOrigins = new Map<string, { x: number; y: number }>();
    for (const item of dragged) {
      origins.set(item.id, { x: item.position.x, y: item.position.y });
      absOrigins.set(item.id, absoluteFlowPosition(byId, item));
    }
    const visualIds = new Set(rootIds);
    let grew = true;
    while (grew) {
      grew = false;
      for (const item of all) {
        if (item.parentId && visualIds.has(item.parentId) && !visualIds.has(item.id) && altCopyable(item.data.node)) {
          visualIds.add(item.id);
          grew = true;
        }
      }
    }
    altCopyRef.current = { origins, absOrigins, rootIds, cancelled: false };
    setAltCopyIds(visualIds);
  };

  // Saves moved positions, reparents nodes dragged into or out of groups, and expands groups when children overflow an edge;
  // during an Option/Alt-drag, snaps originals back locally and commits cloned copy nodes atomically at the drop spots.
  const handleNodeDragStop = (moved: Shown[]) => {
    snapSessionRef.current = undefined;
    setGuides((prev) => (prev.length ? [] : prev));
    const session = altCopyRef.current;
    if (session) {
      altCopyRef.current = undefined;
      setAltCopyIds(undefined);
      setNodes((list) =>
        list.map((item) => {
          const origin = session.origins.get(item.id);
          return origin ? { ...item, position: origin, dragging: false } : item;
        }),
      );
      if (session.cancelled) return;
      let maxDistance = 0;
      for (const item of moved) {
        const origin = session.origins.get(item.id);
        if (!origin) continue;
        maxDistance = Math.max(maxDistance, Math.hypot(item.position.x - origin.x, item.position.y - origin.y));
      }
      if (maxDistance < ALT_COPY_MIN_DISTANCE) return;
      const boardData = dataRef.current;
      const boardNodes = boardData?.board?.nodes ?? [];
      const included = new Set(session.rootIds);
      let grew = true;
      while (grew) {
        grew = false;
        for (const candidate of boardNodes) {
          if (candidate.parentId && included.has(candidate.parentId) && !included.has(candidate.id)) {
            included.add(candidate.id);
            grew = true;
          }
        }
      }
      const originals = orderParentsFirst(boardNodes.filter((candidate) => included.has(candidate.id) && altCopyable(candidate)));
      if (!originals.length) return;
      const movedById = new Map(moved.map((item) => [item.id, item]));
      const allFlowNodes = flow.getNodes();
      const allFlowById = new Map(allFlowNodes.map((item) => [item.id, item]));
      const idMap = new Map(originals.map((orig) => [orig.id, `${orig.type}-${freshId().slice(0, 8)}`]));
      const existingSnapshot: DragNode[] = allFlowNodes.map((item) =>
        toDragNode(item, session.origins.get(item.id) ?? item.position),
      );
      const absDropByCloneId = new Map<string, { x: number; y: number }>();
      const cloneRootDragNodes: DragNode[] = [];
      const rootCloneIds = new Set<string>();
      for (const orig of originals) {
        if (orig.parentId && idMap.has(orig.parentId)) continue;
        const cloneId = idMap.get(orig.id)!;
        const movedNode = movedById.get(orig.id);
        const flowNode = movedNode ?? allFlowById.get(orig.id);
        const origin = session.origins.get(orig.id) ?? orig.position;
        const absOrigin = session.absOrigins.get(orig.id) ?? orig.position;
        const dropPos = movedNode?.position ?? origin;
        const absDrop = { x: absOrigin.x + (dropPos.x - origin.x), y: absOrigin.y + (dropPos.y - origin.y) };
        const nodeW = flowNode?.measured?.width ?? orig.width ?? SIZED[orig.type]?.width ?? WIDTH;
        const nodeH = flowNode?.measured?.height ?? orig.height ?? SIZED[orig.type]?.height ?? WIDTH;
        absDropByCloneId.set(cloneId, absDrop);
        rootCloneIds.add(cloneId);
        cloneRootDragNodes.push({
          id: cloneId,
          type: orig.type,
          parentId: null,
          position: absDrop,
          width: nodeW,
          height: nodeH,
        });
      }
      const placementEdits = planDragEdits([...existingSnapshot, ...cloneRootDragNodes], rootCloneIds);
      const placementById = new Map(placementEdits.map((item) => [item.id, item]));
      const addEdits = originals.map((orig) => {
        const cloneId = idMap.get(orig.id)!;
        const clonedParent = orig.parentId ? idMap.get(orig.parentId) : undefined;
        let nextParentId: string | undefined;
        let nextPos: { x: number; y: number };
        if (clonedParent) {
          nextParentId = clonedParent;
          nextPos = orig.position;
        } else {
          const placed = placementById.get(cloneId);
          nextParentId = placed?.parentId ?? undefined;
          nextPos = placed?.position ?? absDropByCloneId.get(cloneId) ?? orig.position;
        }
        const tableId = orig.type === "table" && typeof orig.data.tableId === "string" ? orig.data.tableId : undefined;
        const table = tableId ? boardData?.tables?.[tableId] : undefined;
        return cloneNodeForDuplicate(orig, nextPos, {
          id: cloneId,
          ...(nextParentId ? { parentId: nextParentId } : {}),
          ...(table ? { table } : {}),
          remapNodeRef: (refId) => idMap.get(refId),
        });
      });
      const groupAdjustEdits = placementEdits.filter((item) => !rootCloneIds.has(item.id));
      pendingSelectionRef.current = rootCloneIds;
      void change([...addEdits, ...groupAdjustEdits]).then((added) => {
        if (!added?.length) {
          if (pendingSelectionRef.current === rootCloneIds) pendingSelectionRef.current = undefined;
          return;
        }
        setNodes((list) => {
          if (!list.some((item) => rootCloneIds.has(item.id))) return list;
          if (pendingSelectionRef.current === rootCloneIds) pendingSelectionRef.current = undefined;
          return list.map((item) => ({ ...item, selected: rootCloneIds.has(item.id) }));
        });
      });
      return;
    }
    if (!moved.length) return;
    const all = flow.getNodes();
    const byId = new Map(all.map((node) => [node.id, node]));
    for (const node of moved) byId.set(node.id, node);
    const snapshot = [...byId.values()].map((node) => toDragNode(node));
    const edits = planDragEdits(snapshot, new Set(moved.map((node) => node.id)));
    if (edits.length) void change(edits);
  };

  // Visual "Pick on canvas" reference mode: annotate each node with its compatibility class and accessible action label.
  const pickTarget = pickingOnCanvas ? saved(pickingOnCanvas) : undefined;
  const pickLinked = useMemo(() => (pickTarget ? new Set(reads(pickTarget)) : undefined), [pickTarget]);
  const pickBlocked = useMemo(() => (pickTarget ? downstreamOf(pickTarget.id) : undefined), [pickTarget, downstreamOf]);
  const pickStateOf = useCallback(
    (candidate: CanvasNode): "target" | "selected" | "candidate" | "group" | "unavailable" => {
      if (!pickTarget || !pickLinked || !pickBlocked) return "unavailable";
      if (candidate.id === pickTarget.id) return "target";
      if (candidate.type === "group") return "group";
      if (pickLinked.has(candidate.id)) return "selected";
      if (pickBlocked.has(candidate.id)) return "unavailable";
      const assetPath = typeof candidate.data.assetId === "string" ? data?.assets[candidate.data.assetId]?.path : undefined;
      return readField(readType(candidate, assetPath), pickTarget.type) ? "candidate" : "unavailable";
    },
    [pickTarget, pickLinked, pickBlocked, data],
  );
  const wrappedNodesRef = useRef(new WeakMap<Shown, { copying: boolean; selectedMedia: boolean; wrapped: Shown }>());
  const displayNodes = useMemo(() => {
    if (!pickTarget && !altCopyIds?.size && !multiSelected) return nodes;
    const cache = wrappedNodesRef.current;
    return nodes.map((shown) => {
      const copying = Boolean(altCopyIds?.has(shown.id));
      const selectedMedia = multiSelected && Boolean(shown.selected) && shown.type === "media";
      if (!pickTarget) {
        if (!copying && !selectedMedia) return shown;
        const cached = cache.get(shown);
        if (cached && cached.copying === copying && cached.selectedMedia === selectedMedia) return cached.wrapped;
        const wrapped: Shown = {
          ...shown,
          data: { ...shown.data, ...(copying ? { altCopying: true } : {}), ...(selectedMedia ? { multiSelected: true } : {}) },
        };
        cache.set(shown, { copying, selectedMedia, wrapped });
        return wrapped;
      }
      const nextData = copying || selectedMedia
        ? { ...shown.data, ...(copying ? { altCopying: true } : {}), ...(selectedMedia ? { multiSelected: true } : {}) }
        : shown.data;
      const state = pickStateOf(shown.data.node);
      const title = nodeDisplayName(shown.data.node, data);
      const className =
        state === "target"
          ? "canvas-reference-target"
          : state === "selected"
            ? "canvas-reference-selected"
            : state === "candidate"
              ? "canvas-reference-candidate"
              : state === "group"
                ? "canvas-reference-group"
                : "canvas-reference-unavailable";
      const ariaLabel =
        state === "selected"
          ? t("canvas.pickReferenceRemove", { title })
          : state === "candidate"
            ? t("canvas.pickReferenceSelect", { title })
            : state === "unavailable"
              ? t("canvas.pickReferenceUnavailable", { title })
              : title;
      return { ...shown, data: nextData, className, ariaLabel };
    });
  }, [nodes, pickTarget, pickStateOf, data, altCopyIds, multiSelected]);
  const pickLinkedCount = pickTarget && pickLinked ? (data?.board?.nodes.filter((node) => pickLinked.has(node.id)).length ?? 0) : 0;

  return (
    <Actions.Provider value={actions}>
      <PickingOnCanvas.Provider value={pickingOnCanvas}>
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
          void importFiles(dropped, flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }), true);
        }}
      >
        <ReactFlow<Shown, Edge>
          className={`canvas-flow canvas-flow-${panning ? "pan" : "pointer"}${viewportReady ? "" : " is-viewport-pending"}${pickTarget ? " is-picking-references" : ""}`}
          nodes={displayNodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          onNodesChange={handleNodesChange}
          onEdgesChange={onEdgesChange}
          onNodeClick={(event, clicked) => {
            if (pickTarget) {
              event.stopPropagation();
              const state = pickStateOf(clicked.data.node);
              if (state === "selected") void change([{ op: "disconnect", from: clicked.id, to: pickTarget.id }]);
              else if (state === "candidate") void change([{ op: "connect", from: clicked.id, to: pickTarget.id }]);
              return;
            }
            // Plain-clicking the sole already-selected node re-reports focus without re-rendering the board: the chat may have cleared it.
            if (clicked.selected && pickedIds.length === 1 && pickedIds[0] === clicked.id && !(event.shiftKey || event.metaKey || event.ctrlKey) && current && named) {
              onFocus?.({ board: current, name: named, nodes: pickedIds });
            }
          }}
          onNodeDragStart={(event, node, dragged) => handleNodeDragStart(event, node, dragged)}
          onNodeDragStop={(_event, _node, moved) => handleNodeDragStop(moved)}
          onNodeContextMenu={(event, node) => {
            // A field being written in keeps the browser's own menu (cut, copy, paste).
            if (phone || pickTarget || (event.target as Element).closest("input:not([readonly]), textarea:not([readonly]), [contenteditable=true]")) return;
            event.preventDefault();
            if (!node.selected) setNodes((list) => list.map((each) => (each.selected === (each.id === node.id) ? each : { ...each, selected: each.id === node.id })));
            setContextMenu({ x: event.clientX, y: event.clientY, node });
          }}
          onEdgeContextMenu={openEdgeMenu}
          onEdgeMouseEnter={(_event, edge) => enterEdge(edge.id)}
          onEdgeMouseMove={(_event, edge) => moveEdge(edge.id)}
          onEdgeMouseLeave={() => leaveEdge()}
          onPaneContextMenu={(event) => {
            if (phone || panning || pickTarget) return;
            event.preventDefault();
            setContextMenu({ x: event.clientX, y: event.clientY, at: flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }) });
          }}
          onConnect={(connection: Connection) => void change([{ op: "connect", from: connection.source, to: connection.target }])}
          onConnectEnd={(event, state) => {
            if (phone || panning || pickTarget) return;
            if (state.isValid || state.toNode || !state.fromNode || !state.fromHandle) return;
            const target = event.target as Element | null;
            // Clicking a handle ends over the handle itself; only open the drop menu when released over blank canvas pane.
            if (!target?.closest(".react-flow__pane") || target.closest(".react-flow__node, .react-flow__handle")) return;
            const point = "changedTouches" in event ? event.changedTouches[0] : event;
            if (!point) return;
            const at = flow.screenToFlowPosition({ x: point.clientX, y: point.clientY });
            const menu: PortMenu = { node: state.fromNode.id, port: state.fromHandle.type, x: point.clientX, y: point.clientY, at };
            if (!addItems(at, menu).length) return;
            setAddMenu(undefined);
            setContextMenu(undefined);
            setPortMenu(menu);
          }}
          onNodesDelete={(gone) => void change(gone.map((node) => ({ op: "remove", id: node.id })))}
          onEdgesDelete={(gone) => {
            // Removing a node takes its lines too; only lines removed alone are disconnects.
            const byId = new Map(nodes.map((node) => [node.id, node]));
            const left = gone.filter((line) => {
              const source = byId.get(line.source);
              const target = byId.get(line.target);
              return Boolean(source && target && !source.selected && !target.selected);
            });
            if (left.length)
              void change(left.map((line) => ({ op: "disconnect", from: line.source, to: line.target })));
          }}
          nodesDraggable={!phone && !panning && !pickTarget}
          nodesConnectable={!phone && !panning && !pickTarget}
          elementsSelectable={!panning && !pickTarget}
          selectionOnDrag={!phone && !panning && !pickTarget}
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
            if (phone || panning || pickTarget || !(event.target as Element).classList.contains("react-flow__pane")) return;
            setAddMenu({ x: event.clientX, y: event.clientY, at: flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }) });
          }}
          onMoveStart={() => {
            surface.current?.classList.add("is-moving");
            beginViewportMotion();
            setAddMenu(undefined);
            setPortMenu(undefined);
            setContextMenu(undefined);
          }}
          onMoveEnd={(_event, viewport) => {
            surface.current?.classList.remove("is-moving");
            uiStore.setViewportZoom(viewport.zoom);
            endViewportMotion();
            if (viewportReady && current) scheduleSaveViewport(root, current, viewport);
          }}
          deleteKeyCode={phone || pickTarget ? null : ["Backspace", "Delete"]}
          minZoom={MIN_ZOOM}
          maxZoom={MAX_ZOOM}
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
          {guides.length > 0 && <AlignmentGuides guides={guides} />}
          <ZoomVariable target={surface} ui={uiStore} />
          <PinchZoomOverScrollingContent
            target={surface}
            minZoom={MIN_ZOOM}
            maxZoom={MAX_ZOOM}
            onZoom={(viewport) => {
              beginViewportMotion();
              uiStore.setViewportZoom(viewport.zoom);
              endViewportMotion();
              if (viewportReady && current) scheduleSaveViewport(root, current, viewport);
            }}
          />
          {showSelectionToolbar && (
            <NodeToolbar nodeId={pickedIds} isVisible position={Position.Top} offset={selectedGroups.length ? 30 : 10} className="canvas-batch-toolbar nodrag nopan nowheel">
              {offerBatch && (
                <button type="button" className="canvas-batch-button" disabled={batchRunning} onClick={() => void runBatch()}>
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
                <button type="button" className="canvas-batch-button" onClick={() => startRename(singleSelectedGroup.id)}>
                  <Pencil size="md" aria-hidden="true" />
                  <span>{t("canvas.rename")}</span>
                </button>
              )}
            </NodeToolbar>
          )}
          {boardKey && settledBoard !== boardKey && (
            <BoardViewport
              key={boardKey}
              boardKey={boardKey}
              root={root}
              boardId={current!}
              nodeCount={data?.board?.nodes.length ?? 0}
              onReady={markBoardReady}
              onSettled={(viewport) => saveBoardViewport(root, current!, viewport)}
              onDone={markBoardSettled}
            />
          )}
        </ReactFlow>
        {/* Sibling of <ReactFlow> (not a <Panel> inside it) so scrolling viewport transforms in WebKit cannot composite nodes over it. */}
        <div className={`canvas-toolbar${viewportReady ? "" : " is-viewport-pending"}`}>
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
        </div>
        {/* Always there, even on a brand-new blank canvas, so people can name or add boards right away. */}
        {data && ((board && current) || (!data.boards.length && !data.issues.length)) && (
          <div className="canvas-board-picker">
            <BoardMenu client={client} boards={data.boards} current={current} readOnly={phone} onPick={setBoardId} onFailed={say} />
          </div>
        )}
        {pickTarget && (
          <div className="canvas-reference-mode" role="status">
            <MousePointer2 size="sm" aria-hidden="true" />
            <div>
              <strong>{t("canvas.pickReferencesTitle", { title: nodeDisplayName(pickTarget, data) })}</strong>
              <span>{t("canvas.pickReferencesHint", { count: pickLinkedCount })}</span>
            </div>
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                const id = pickTarget.id;
                setPickingOnCanvas(undefined);
                setNodes((list) => list.map((node) => ({ ...node, selected: node.id === id })));
              }}
            >
              {t("common.done")}
            </Button>
          </div>
        )}
        <MenuAtPoint point={addMenu} items={[{ heading: t("canvas.addNode") }, ...(addMenu ? addItems(addMenu.at) : [])]} onClose={() => setAddMenu(undefined)} />
        <MenuAtPoint
          point={portMenu}
          items={portMenu ? [{ heading: t(portMenu.port === "source" ? "canvas.continueFromNode" : "canvas.addContext") }, ...addItems(portMenu.at, portMenu)] : []}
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
            onCreate={(name) => {
              const target = pickingDoc;
              setPickingDoc(undefined);
              void createAndPlaceDocument(name, target.at, target.from);
            }}
          />
        )}
        {confirmDialog}
        {(failed || data?.issues.length) && (
          <div className="canvas-issues" role={failed ? "alert" : "status"}>
            {failed ? <DangerCircle className="canvas-issues-icon" size="sm" aria-hidden="true" /> : null}
            <div className="canvas-issues-body">
              {failed && <p className="is-error">{failed}</p>}
              {data?.issues.map((issue) => (
                <p key={issue}>{issue}</p>
              ))}
            </div>
            {failed ? (
              <IconButton size="sm" className="canvas-issues-dismiss" label={t("common.close")} onClick={() => setFailed(undefined)}>
                <X size="xs" />
              </IconButton>
            ) : null}
          </div>
        )}
      </div>
      </EdgeContext.Provider>
      </PickingOnCanvas.Provider>
    </Actions.Provider>
  );
}

const CONNECTION_LINE_STYLE = { stroke: "var(--canvas-edge-color)", strokeWidth: 1.5 };

type EdgeRef = Pick<Edge, "id" | "source" | "target">;

const EdgeContext = createContext<{
  getHover(): { id: string; ready: boolean } | undefined;
  subscribeHover(listener: () => void): () => void;
  enter(id: string, immediate?: boolean): void;
  leave(): void;
  openMenu(event: React.MouseEvent, edge: EdgeRef): void;
  arrow: string;
  arrowHover: string;
  arrowSelected: string;
}>({
  getHover: () => undefined,
  subscribeHover: () => () => {},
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
  const { getHover, subscribeHover, enter, leave, openMenu, arrow, arrowHover, arrowSelected } = useContext(EdgeContext);
  const hoverState = useSyncExternalStore(subscribeHover, () => {
    const hovered = getHover();
    return hovered?.id === id ? (hovered.ready ? 2 : 1) : 0;
  });
  const [edgePath, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const isHovered = hoverState > 0;
  const showDelete = !readOnly && (Boolean(selected) || hoverState === 2);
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

/** Crisp 1px accent SVG guide lines rendered in React Flow viewport coordinates while dragging a node. */
function AlignmentGuides({ guides }: { guides: readonly AlignmentGuide[] }) {
  const zoom = useViewportStore((state) => state.transform[2]);
  const strokeWidth = 1 / zoom;
  return (
    <ViewportPortal>
      <svg className="canvas-alignment-guides" aria-hidden="true">
        {guides.map((guide, index) =>
          guide.axis === "vertical" ? (
            <line key={`v:${guide.position}:${index}`} x1={guide.position} y1={guide.from} x2={guide.position} y2={guide.to} strokeWidth={strokeWidth} />
          ) : (
            <line key={`h:${guide.position}:${index}`} x1={guide.from} y1={guide.position} x2={guide.to} y2={guide.position} strokeWidth={strokeWidth} />
          ),
        )}
      </svg>
    </ViewportPortal>
  );
}

/**
 * React Flow leaves wheel events over `.nowheel` scrollable content to that content, including trackpad pinch
 * gestures (`ctrlKey: true` on macOS). Intercept pinch events over `.nowheel` so zooming the board works everywhere.
 */
function PinchZoomOverScrollingContent({ target, minZoom, maxZoom, onZoom }: { target: React.RefObject<HTMLDivElement | null>; minZoom: number; maxZoom: number; onZoom: (viewport: Viewport) => void }) {
  const { getViewport, setViewport } = useReactFlow();
  const onZoomRef = useRef(onZoom);
  onZoomRef.current = onZoom;
  useEffect(() => {
    const host = target.current;
    if (!host) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey || !(event.target instanceof Element) || !event.target.closest(".nowheel")) return;
      event.preventDefault();
      const flowEl = host.querySelector<HTMLElement>(".react-flow") ?? host;
      const bounds = flowEl.getBoundingClientRect();
      const next = pinchedViewport(
        getViewport(),
        { x: event.clientX - bounds.left, y: event.clientY - bounds.top },
        event,
        { minZoom, maxZoom, mac: IS_MAC },
      );
      void setViewport(next);
      onZoomRef.current(next);
    };
    host.addEventListener("wheel", onWheel, { passive: false });
    return () => host.removeEventListener("wheel", onWheel);
  }, [target, minZoom, maxZoom, getViewport, setViewport]);
  return null;
}

/** Tells CSS the zoom (throttled to ~2.5% steps during active gestures, snapped to exact zoom once motion settles) and updates the quantized zoom tier. */
function ZoomVariable({ target, ui }: { target: React.RefObject<HTMLDivElement | null>; ui: CanvasUiStore }) {
  const zoom = useViewportStore((state) => state.transform[2]);
  const moving = useSyncExternalStore(ui.subscribe, () => ui.snapshot.mediaPolicy.moving);
  const lastCssZoom = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    ui.setViewportZoom(zoom);
    const host = target.current;
    if (!host) return;
    const prev = lastCssZoom.current;
    if (moving && prev !== undefined && Math.abs(zoom - prev) / Math.max(prev, 0.05) < 0.025) return;
    if (prev === zoom) return;
    lastCssZoom.current = zoom;
    host.style.setProperty("--canvas-zoom", String(zoom));
  }, [target, ui, zoom, moving]);
  return null;
}

/** OhMyGame's fits leave a fifth of the view around the nodes (`padding: 0.2` in React Flow 12); 13 counts a number in pixels. */
const FIT_PADDING = "10%";
const FIT_SETTLE_MS = 600;
const FIT_LIMIT_MS = 5000;
const FIT_REVEAL_FALLBACK_MS = 1500;
const sameView = (a: Viewport, b: Viewport) => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.zoom - b.zoom) < 0.001;

/**
 * Restores a board's persisted viewport immediately, or fits a board opened for the first time while keeping it
 * hidden until the first `fitView` applies so the user never sees a 100% -> fit flash. Once restored or settled,
 * calls `onDone` so the board unmounts this watcher and drops its per-frame `useNodesStore` subscription.
 */
function BoardViewport({
  boardKey,
  root,
  boardId,
  nodeCount,
  onReady,
  onSettled,
  onDone,
}: {
  boardKey: string;
  root: string;
  boardId: string;
  nodeCount: number;
  onReady: (key: string) => void;
  onSettled: (viewport: Viewport) => void;
  onDone: (key: string) => void;
}) {
  const initialized = useNodesInitialized();
  const width = useViewportStore((state) => state.width);
  const height = useViewportStore((state) => state.height);
  const sizes = useNodesStore((state) => {
    let key = "";
    for (const node of state.nodeLookup.values()) key += `${node.id}:${node.measured.width ?? 0}x${node.measured.height ?? 0};`;
    return key;
  });
  const { fitView, getViewport, setViewport } = useReactFlow();
  const savedView = useMemo(() => readSavedViewport(root, boardId), [root, boardId]);
  const mounted = useRef(true);
  const fitted = useRef<Viewport>(undefined);
  const done = useRef(false);
  const revealed = useRef(false);
  const settle = useRef<ReturnType<typeof setTimeout>>(undefined);
  const limit = useRef<ReturnType<typeof setTimeout>>(undefined);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  const reveal = useCallback(() => {
    if (!mounted.current || revealed.current) return;
    revealed.current = true;
    onReadyRef.current(boardKey);
  }, [boardKey]);

  const finish = useCallback(
    (persist = false) => {
      if (done.current) return;
      done.current = true;
      clearTimeout(settle.current);
      clearTimeout(limit.current);
      reveal();
      if (persist && fitted.current && sameView(getViewport(), fitted.current)) onSettledRef.current(fitted.current);
      if (mounted.current) onDoneRef.current(boardKey);
    },
    [boardKey, getViewport, reveal],
  );

  useEffect(() => {
    mounted.current = true;
    done.current = false;
    revealed.current = false;
    return () => {
      mounted.current = false;
      clearTimeout(settle.current);
      clearTimeout(limit.current);
    };
  }, []);

  // Safety net: once the canvas container has positive dimensions, never stay hidden indefinitely.
  useEffect(() => {
    if (width <= 0 || height <= 0 || revealed.current) return;
    const timer = setTimeout(reveal, FIT_REVEAL_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [width, height, reveal]);

  // Saved viewport or empty board: restore immediately without running fitView, then unmount.
  useEffect(() => {
    if (done.current) return;
    if (!savedView && nodeCount > 0) return;
    if (width <= 0 || height <= 0) return;
    if (!savedView) {
      done.current = true;
      reveal();
      onDoneRef.current(boardKey);
      return;
    }
    let cancelled = false;
    let frame = 0;
    void setViewport(savedView).finally(() => {
      if (cancelled || !mounted.current || done.current) return;
      frame = requestAnimationFrame(() => {
        if (cancelled || !mounted.current || done.current) return;
        done.current = true;
        reveal();
        onDoneRef.current(boardKey);
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [boardKey, savedView, nodeCount, width, height, setViewport, reveal]);

  // First visit with nodes: fit once nodes initialize, reveal on the fitted frame, and settle if media sizes adjust.
  useEffect(() => {
    if (done.current || savedView || nodeCount === 0 || !initialized || width <= 0 || height <= 0) return;
    if (fitted.current && !sameView(getViewport(), fitted.current)) {
      finish(false);
      return;
    }
    let disposed = false;
    let frame = 0;
    void fitView({ padding: FIT_PADDING, maxZoom: 1 }).then((ok) => {
      if (disposed || !mounted.current || done.current) return;
      if (!ok) {
        finish(false);
        return;
      }
      limit.current ??= setTimeout(() => finish(true), FIT_LIMIT_MS);
      fitted.current = getViewport();
      frame = requestAnimationFrame(reveal);
      clearTimeout(settle.current);
      settle.current = setTimeout(() => finish(true), FIT_SETTLE_MS);
    });
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
    };
  }, [savedView, nodeCount, initialized, width, height, sizes, fitView, getViewport, finish, reveal]);

  return null;
}

function ZoomMenu() {
  const { zoomIn, zoomOut, zoomTo, fitView } = useReactFlow();
  const percent = useViewportStore((state) => Math.round(state.transform[2] * 100));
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
          {percent}%<ChevronDown size="sm" />
        </button>
      )}
    />
  );
}

function CanvasDocumentPicker({ paths, main, onClose, onPick, onCreate }: { paths: string[]; main?: string; onClose: () => void; onPick: (path: string) => void; onCreate: (name: string) => void }) {
  const [query, setQuery] = useState("");
  const term = query.trim().toLocaleLowerCase();
  const shown = term ? paths.filter((item) => item.toLocaleLowerCase().includes(term)) : paths;
  const targetName = term ? newDocumentPath(query, false).slice("docs/".length) : undefined;
  const createLabel = targetName && targetName !== "untitled.md"
    ? t("designDoc.newNamedDocument", { name: targetName.length > 28 ? `${targetName.slice(0, 25)}…` : targetName })
    : t("designDoc.newDocument");
  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title={t("designDoc.pickDocument")}
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" icon={<Plus size="sm" />} onClick={() => onCreate(query)}>
            {createLabel}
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
