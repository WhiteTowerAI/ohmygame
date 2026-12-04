import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { applyNodeChanges, type Connection, type Edge, type NodeChange, type ReactFlowInstance } from "@xyflow/react";
import type { AssetCanvasEdge, AssetCanvasNode, ProjectState } from "../shared/contracts.js";
import type { CanvasAssetCatalogEntry } from "../shared/canvas-assets.js";
import { canvasDiffOps, mergePatch, type CanvasBoardContent } from "../shared/canvas-core/ops.js";
import { canvasReadsAs, withCanvasSource, withoutCanvasSource } from "../shared/canvas-core/references.js";
import { canvasNodeSourceIds, staleCanvasNodes } from "../shared/canvas-chains.js";
import { RESIZABLE_CANVAS_NODE_SIZES, isResizableCanvasNodeType } from "../shared/canvas-node-layout.js";
import { MAX_ASSET_CANVAS_NODES } from "../shared/asset-canvas-schema.js";
import { CanvasBoardStore, type CanvasBoardState } from "./canvas-board-store.js";
import { CanvasGenerationContext, useCanvasGeneration } from "./canvas-generation.js";
import { CanvasContent } from "./canvas-content.js";
import { ExpandedCanvasDocument, type CanvasDocuments } from "./canvas-document-node.js";
import type { CanvasTables } from "./canvas-table-node.js";
import { nodeReferences } from "./canvas-generation-nodes.js";
import { applyRememberedSettings, createFlowNode, toAssetCanvasNode } from "./canvas-node-flow.js";
import { CANVAS_EDITOR_NODE_TYPES, CanvasNodeActionsContext, type CanvasEditorFlowNode, type CanvasNodeActions } from "./canvas-node-registry.js";
import { EditorCanvas, isTextEntry, undoShortcut, type CanvasContextMenuState } from "./editor-canvas.js";
import { CanvasInteractions, CANVAS_CONNECTION_DRAG_THRESHOLD, CANVAS_REFERENCE_EDGE_TYPES } from "./canvas-node-interactions.js";
import { canvasAbsolutePosition, canvasDescendantIds, canvasDropGroup, canvasSelectionRoots, expandCanvasGroups, orderedCanvasNodes, reparentCanvasNode } from "./canvas-groups.js";
import { getCanvasBoard, saveCanvasBoardView, sendCanvasOps } from "./canvas-api.js";
import { addCanvasMediaFromProject, getWorkspaceAsset } from "./api.js";
import { AssetCanvasAddControl, AssetCanvasContextMenu, canvasNodeTarget, type CanvasNodeCreationLeaf } from "./canvas-menus.js";
import { importCanvasFiles, type DroppedFolder } from "./canvas-file-import.js";
import { clipboardFiles, hasTransferredFiles, pasteNativeFiles, transferredFiles, type TransferredFile } from "./file-transfer.js";
import { FolderImportDialog } from "./asset-canvas-nodes.js";
import { errorMessage } from "./asset-canvas-flow.js";
import type { ProjectMedia } from "./media-picker.js";
import { canvasClipboardOutside, createCanvasClipboard, duplicateCanvasSelection, lastCanvasClipboard, parseCanvasClipboard, readCanvasClipboard, rememberCanvasClipboard, writeCanvasClipboard, type CanvasClipboard } from "./asset-canvas-clipboard.js";
import { pngBlob } from "./image-viewer.js";
import { followCanvasChanges, followCanvasOps } from "./canvas-sync.js";
import { workspaceVersion } from "./workspace-version.js";
import { NodeToolbar, Position } from "@xyflow/react";
import { Empty, Loading, Button, useToast } from "./ui/index.js";
import { Layers3, Spinner, TriangleAlert, Upload, X } from "./icons.js";
import { t } from "./i18n.js";

const EDGE_PREFIX = "reads:";
const readsEdgeId = (target: string, source: string) => `${EDGE_PREFIX}${target}:${source}`;

/**
 * The new board editor (canvas plan, PR 8), behind a switch until it does all the old one does. The board lives
 * in a `CanvasBoardStore`: each change shows at once and goes to the daemon as operations, and what the agent or
 * another window changes arrives the same way. React Flow places the nodes; each node's body draws again only
 * when its own node changes.
 */
export function CanvasBoardEditorV2({ project, boardId, documents, tables, assets, expandedDocument, overlay, onSaveReady, onAssetsAdded, onSelectionChange }: {
  project: ProjectState;
  boardId: string;
  /** The workspace's documents and tables, which document and table nodes show and edit. */
  documents: CanvasDocuments;
  tables: CanvasTables;
  assets: readonly CanvasAssetCatalogEntry[];
  /** A document the workspace opened full size from one of this board's nodes. */
  expandedDocument?: { id: string; nodeId?: string; busy: boolean; onClose(): void };
  onAssetsAdded?: (entries: CanvasAssetCatalogEntry[]) => void;
  overlay?: ReactNode;
  onSaveReady?: (save: (() => Promise<void>) | undefined) => void;
  /** The selected nodes, which chat tells the agent about. */
  onSelectionChange?: (nodes: AssetCanvasNode[]) => void;
}) {
  const toast = useToast();
  const report = useCallback((message: string) => toast({ title: t("canvas.actionFailed"), description: message, tone: "danger" }), [toast]);
  const [opened, setOpened] = useState<{ store: CanvasBoardStore; view?: { x: number; y: number; zoom: number } } | { error: string }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true, store: CanvasBoardStore | undefined;
    const version = workspaceVersion(project.id);
    let view: { x: number; y: number; zoom: number } | undefined;
    const transport = {
      load: async (knownRevision?: string) => {
        const detail = knownRevision ? await getCanvasBoard(project.id, boardId, knownRevision) : await getCanvasBoard(project.id, boardId);
        if (!detail) return undefined;
        const { editorLayout, ...board } = detail.board;
        if (!editorLayout.fitView) view = editorLayout.viewport;
        return { board: board as CanvasBoardContent, revision: detail.revision };
      },
      send: (ops: Parameters<typeof sendCanvasOps>[2], batch: string) => sendCanvasOps(project.id, boardId, ops, batch, version),
    };
    CanvasBoardStore.open(transport, report).then((opened) => {
      if (!active) { opened.close(); return; }
      store = opened;
      setOpened({ store: opened, view });
    }, (cause: unknown) => { if (active) setOpened({ error: cause instanceof Error ? cause.message : String(cause) }); });
    return () => { active = false; store?.close(); setOpened(undefined); };
  }, [project.id, boardId, attempt, report]);
  const store = opened && "store" in opened ? opened.store : undefined;
  useEffect(() => {
    if (!store) return;
    const stopOps = followCanvasOps(project.id, (event) => store.receive(event));
    const stopFile = followCanvasChanges(project.id, "board", () => store.refresh());
    return () => { stopOps(); stopFile(); };
  }, [project.id, store]);
  if (!opened) return <section className="viewer-pane canvas-pane"><div className="canvas-state"><Loading label={t("assetCanvas.loading")} /></div></section>;
  if ("error" in opened) return <section className="viewer-pane canvas-pane"><div className="canvas-state"><Empty fill tone="error" icon={<TriangleAlert size="md" />} title={t("assetCanvas.loadFailed", { error: opened.error })}
    action={<Button variant="primary" onClick={() => setAttempt((value) => value + 1)}>{t("assetCanvas.reload")}</Button>} /></div></section>;
  return <BoardCanvas key={opened.store.boardId} project={project} store={opened.store} view={opened.view} documents={documents} tables={tables} assets={assets} expandedDocument={expandedDocument} overlay={overlay} report={report} onSaveReady={onSaveReady} onAssetsAdded={onAssetsAdded} onSelectionChange={onSelectionChange} />;
}

function BoardCanvas({ project, store, view, documents, tables, assets, expandedDocument, overlay, report, onSaveReady, onAssetsAdded, onSelectionChange }: {
  project: ProjectState;
  store: CanvasBoardStore;
  view?: { x: number; y: number; zoom: number };
  documents: CanvasDocuments;
  tables: CanvasTables;
  assets: readonly CanvasAssetCatalogEntry[];
  expandedDocument?: { id: string; nodeId?: string; busy: boolean; onClose(): void };
  overlay?: ReactNode;
  report: (message: string) => void;
  onSaveReady?: (save: (() => Promise<void>) | undefined) => void;
  onAssetsAdded?: (entries: CanvasAssetCatalogEntry[]) => void;
  onSelectionChange?: (nodes: AssetCanvasNode[]) => void;
}) {
  const projectId = project.id, toast = useToast();
  const state: CanvasBoardState = useSyncExternalStore(store.subscribe, store.state);
  const board = state.board;
  const [flow, setFlow] = useState<CanvasEditorFlowNode[]>([]);
  const flowRef = useRef(flow); flowRef.current = flow;
  const dragging = useRef(new Set<string>());
  const instance = useRef<ReactFlowInstance<CanvasEditorFlowNode, Edge>>(null);
  const [renaming, setRenaming] = useState<string>();
  const [menu, setMenu] = useState<CanvasContextMenuState>();
  /** Nodes this window just added, which become the selection once they show. */
  const selectNext = useRef<ReadonlySet<string>>(undefined);
  // The board's nodes as React Flow's: a node keeps its object while nothing about it changed, so it isn't drawn again.
  useEffect(() => setFlow((current) => {
    const next = toFlowNodes(board.nodes, current, dragging.current), select = selectNext.current;
    if (!select || !next.some((node) => select.has(node.id))) return next;
    selectNext.current = undefined;
    return next.map((node) => select.has(node.id) === Boolean(node.selected) ? node : { ...node, selected: select.has(node.id) });
  }), [board.nodes]);
  /** Shows and sends a change, or says why it can't apply. */
  const apply = useCallback((ops: Parameters<CanvasBoardStore["apply"]>[0], options?: Parameters<CanvasBoardStore["apply"]>[1]) => {
    try { store.apply(ops, options); } catch (cause) { report(cause instanceof Error ? cause.message : String(cause)); }
  }, [store, report]);
  /** Changes the board to `next`, made with the same rules as the old editor, sending only what differs. */
  const commit = useCallback((next: Pick<CanvasBoardContent, "nodes" | "edges">) => apply(canvasDiffOps(store.state().board, next)), [store, apply]);
  /** The board with each node placed where React Flow has it now. */
  const placed = useCallback((nodes: readonly CanvasEditorFlowNode[]): AssetCanvasNode[] => {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    return store.state().board.nodes.map((node) => {
      const shown = byId.get(node.id);
      if (!shown) return node;
      const { parentId: _parentId, width: _width, height: _height, ...rest } = node;
      return {
        ...rest, position: shown.position, ...(shown.parentId ? { parentId: shown.parentId } : {}),
        ...(isResizableCanvasNodeType(node.type) && shown.width !== undefined && shown.height !== undefined ? { width: Math.round(shown.width), height: Math.round(shown.height) } : {}),
      } as AssetCanvasNode;
    });
  }, [store]);
  const remove = useCallback((ids: ReadonlySet<string>) => {
    const current = store.state().board, gone = new Set([...ids, ...canvasDescendantIds(current.nodes, ids)]);
    const nodes = current.nodes.filter((node) => !gone.has(node.id)).map((node) => {
      let data = node.data as Record<string, unknown>;
      for (const id of gone) { const patch = withoutCanvasSource({ ...node, data } as AssetCanvasNode, id); if (patch) data = mergePatch(data, patch)[0]; }
      return data === node.data ? node : { ...node, data } as AssetCanvasNode;
    });
    commit({ nodes, edges: current.edges.filter((edge) => !gone.has(edge.source) && !gone.has(edge.target)) });
  }, [store, commit]);
  const [content] = useState(() => new CanvasContent(documents, tables));
  useLayoutEffect(() => content.set(documents, tables), [content, documents, tables]);
  const generation = useCanvasGeneration({ project, store, content, assets, apply, onAssetsAdded });
  // Out-of-date nodes as one key, so the node bodies draw again only when that set changes.
  const upstream = useSyncExternalStore(generation.jobs.subscribe, generation.jobs.upstream);
  const staleKey = useMemo(() => [...staleCanvasNodes(board.nodes, upstream)].join("\n"), [board.nodes, upstream]);
  const actions = useMemo<CanvasNodeActions>(() => {
    const stale = new Set(staleKey.split("\n"));
    const byId = new Map(assets.map((asset) => [asset.id, asset]));
    return {
      assets: byId,
      change: (id, patch, coalesce) => apply([{ op: "update-node", id, patch }], coalesce ? { coalesce } : {}),
      settle: () => store.settle(),
      report,
      details: (node) => ({
        title: node.title?.trim(), description: node.description, edit: () => setRenaming(node.id),
        // Running it again from here comes in 8d.
        ...(stale.has(node.id) ? { stale: {} } : {}),
        ...(renaming === node.id ? { rename: (name?: string) => {
          setRenaming(undefined);
          if (name === undefined) return;
          const title = name.trim();
          if (title !== (node.title ?? "")) actions.change(node.id, { title: title || null });
        } } : {}),
      }),
      resize: (node) => {
        if (!isResizableCanvasNodeType(node.type)) return undefined;
        const size = RESIZABLE_CANVAS_NODE_SIZES[node.type];
        return { end: () => commit({ nodes: placed(flowRef.current), edges: store.state().board.edges }), reset: () => actions.change(node.id, { ...size }) };
      },
    };
  }, [assets, store, apply, report, renaming, commit, placed, staleKey]);
  const edges = useMemo(() => readsEdges(board), [board]);
  const selected = flow.filter((node) => node.selected);
  const canGroup = canvasSelectionRoots(flow, new Set(selected.map((node) => node.id))).length > 1;
  const canUngroup = selected.some((node) => node.type === "group");
  // Told again only when what is selected, or a selected node, changes.
  const selection = JSON.stringify(selected.map((node) => node.data.node));
  useEffect(() => { onSelectionChange?.(JSON.parse(selection) as AssetCanvasNode[]); }, [selection, onSelectionChange]);

  /** Adds nodes, which become the selection. */
  function addNodes(nodes: readonly AssetCanvasNode[], edges: readonly AssetCanvasEdge[] = []): void {
    selectNext.current = new Set(nodes.filter((node) => !node.parentId).map((node) => node.id));
    apply([...nodes.map((node) => ({ op: "add-node" as const, node })), ...edges.map((edge) => ({ op: "add-edge" as const, edge }))]);
  }
  const [importing, setImporting] = useState(false);
  const [folderPrompt, setFolderPrompt] = useState<{ folders: DroppedFolder[]; answer: (choice: "folder" | "files" | undefined) => void }>();
  const importRun = useRef<Promise<void>>(undefined);
  // Saving waits for an import, so its nodes reach the board before a switch closes it.
  useEffect(() => {
    onSaveReady?.(async () => { await importRun.current; await store.flush(); });
    return () => onSaveReady?.(undefined);
  }, [store, onSaveReady]);
  /** Copies files into the project and adds a node for each near `position`; one import runs at a time. */
  function importFiles(source: TransferredFile[] | Promise<TransferredFile[]>, position: { x: number; y: number }): void {
    if (importRun.current) { void Promise.resolve(source).catch(() => {}); report(t("assetCanvas.importRunning")); return; }
    setImporting(true);
    importRun.current = importCanvasFiles(source, position, {
      projectId, documents: content.documents, tables: content.tables, nodes: () => flowRef.current,
      onAssetsAdded: (entries) => onAssetsAdded?.(entries),
      askFolders: (folders) => {
        // The dialog asks instead of the spinner.
        setImporting(false);
        return new Promise<"folder" | "files" | undefined>((answer) => setFolderPrompt({ folders, answer }))
          .finally(() => { setFolderPrompt(undefined); setImporting(true); });
      },
    }).then(({ nodes, failures }) => {
      if (nodes.length) addNodes(nodes);
      if (failures.length) toast({ title: t("assetCanvas.transferFailed"), description: failures.join("\n"), tone: "danger" });
    }).finally(() => { importRun.current = undefined; setImporting(false); });
  }
  /** Puts a project's media file on the board, copied in when it is another project's. */
  function addMedia(file: ProjectMedia, position: { x: number; y: number }): void {
    void addCanvasMediaFromProject(projectId, { projectId: file.projectId, path: file.path }).then((entry) => {
      onAssetsAdded?.([entry]);
      addNodes([{ id: crypto.randomUUID(), type: "asset", position, data: { assetId: entry.id, mediaType: entry.mediaType } }]);
    }, (cause: unknown) => report(errorMessage(cause)));
  }
  const [dropActive, setDropActive] = useState(false);
  const dragDepth = useRef(0);
  /** Copies left where Option-dragged nodes started, shown during the drag and added if they moved. */
  const dragCopies = useRef<AssetCanvasNode[]>(undefined);
  function startDrag(event: { altKey: boolean }, dragged: readonly CanvasEditorFlowNode[]): void {
    for (const node of dragged) dragging.current.add(node.id);
    setMenu(undefined);
    if (!event.altKey) return;
    const { nodes } = store.state().board, value = copied(new Set(dragged.map((node) => node.id)));
    // A copy that can't be made leaves the drag as a copy of nothing, not a move.
    if (nodes.length + value.nodes.length > MAX_ASSET_CANVAS_NODES) { dragCopies.current = []; report(t("assetCanvas.nodeLimit")); return; }
    const roots = value.nodes.filter((node) => !node.parentId);
    const made = duplicateCanvasSelection(value.nodes, [], { x: Math.min(...roots.map((node) => node.position.x)), y: Math.min(...roots.map((node) => node.position.y)) }).nodes;
    // Each copy stays where its original was, in its group.
    const copies = made.map((copy, index) => {
      const original = nodes.find((node) => node.id === value.nodes[index]!.id)!;
      return copy.parentId || !original.parentId ? copy : { ...copy, parentId: original.parentId, position: original.position };
    });
    dragCopies.current = copies;
    setFlow((current) => [...current, ...toFlowNodes(copies, [], new Set())]);
  }
  function finishDrag(dragged: readonly CanvasEditorFlowNode[]): void {
    const copies = dragCopies.current ?? [], copyIds = new Set(copies.map((node) => node.id));
    dragCopies.current = undefined;
    const ids = new Set(dragged.map((node) => node.id));
    let next = flowRef.current.filter((node) => !copyIds.has(node.id));
    for (const node of canvasSelectionRoots(next, ids)) {
      const target = canvasDropGroup(node, next, ids);
      if (target !== node.parentId) next = next.map((candidate) => candidate.id === node.id ? reparentCanvasNode(candidate, target, next) : candidate);
    }
    dragging.current.clear();
    const { nodes, edges } = store.state().board, before = new Map(nodes.map((node) => [node.id, node.position]));
    if (copyIds.size && dragged.every((node) => node.position.x === before.get(node.id)?.x && node.position.y === before.get(node.id)?.y)) { setFlow(next); return; }
    commit({ nodes: [...placed(expandCanvasGroups(orderedCanvasNodes(next))), ...copies], edges });
  }
  function group(): void {
    const nodes = flowRef.current, roots = canvasSelectionRoots(nodes, new Set(nodes.filter((node) => node.selected).map((node) => node.id)));
    if (roots.length < 2) return;
    if (nodes.length >= MAX_ASSET_CANVAS_NODES) { report(t("assetCanvas.nodeLimit")); return; }
    const parentId = roots.every((node) => node.parentId === roots[0]?.parentId) ? roots[0]?.parentId : undefined;
    const parent = nodes.find((node) => node.id === parentId), origin = parent ? canvasAbsolutePosition(parent, nodes) : { x: 0, y: 0 };
    const at = roots.map((node) => ({ node, at: canvasAbsolutePosition(node, nodes) }));
    const left = Math.min(...at.map(({ at }) => at.x)) - 28, top = Math.min(...at.map(({ at }) => at.y)) - 54;
    const right = Math.max(...at.map(({ node, at }) => at.x + (node.width ?? node.measured?.width ?? 440))) + 28;
    const bottom = Math.max(...at.map(({ node, at }) => at.y + (node.height ?? node.measured?.height ?? 320))) + 28;
    if (right - left > 4096 || bottom - top > 4096) { report(t("assetCanvas.groupTooLarge")); return; }
    const id = crypto.randomUUID(), members = new Set(roots.map((node) => node.id));
    const frame = { id, type: "group" as const, position: { x: left - origin.x, y: top - origin.y }, width: Math.min(4096, Math.max(500, right - left)), height: Math.min(4096, Math.max(400, bottom - top)), data: { name: t("assetCanvas.groupName") }, ...(parentId ? { parentId } : {}) };
    const moved = nodes.map((node) => members.has(node.id) ? { ...node, parentId: id, position: { x: canvasAbsolutePosition(node, nodes).x - left, y: canvasAbsolutePosition(node, nodes).y - top } } : node);
    const current = store.state().board;
    commit({ nodes: [frame, ...placed(moved)], edges: current.edges });
  }
  function ungroup(): void {
    const nodes = flowRef.current, groups = new Set(nodes.filter((node) => node.selected && node.type === "group").map((node) => node.id));
    if (!groups.size) return;
    const kept = nodes.filter((node) => !groups.has(node.id)).map((node) => {
      if (!node.parentId || !groups.has(node.parentId)) return node;
      let destination = nodes.find((candidate) => candidate.id === node.parentId)?.parentId;
      while (destination && groups.has(destination)) destination = nodes.find((candidate) => candidate.id === destination)?.parentId;
      return reparentCanvasNode(node, destination, nodes);
    });
    const current = store.state().board;
    commit({ nodes: placed(kept).filter((node) => !groups.has(node.id)), edges: current.edges.filter((edge) => !groups.has(edge.source) && !groups.has(edge.target)) });
  }
  function add({ action }: CanvasNodeCreationLeaf, position: { x: number; y: number }): void {
    if (store.state().board.nodes.length >= MAX_ASSET_CANVAS_NODES) { report(t("assetCanvas.nodeLimit")); return; }
    const id = crypto.randomUUID();
    if (action.kind === "plugin") { addNodes([{ id, type: "plugin", position, data: { node: action.node, params: {}, inputs: {} } }]); return; }
    const { type } = action, size = isResizableCanvasNodeType(type) ? RESIZABLE_CANVAS_NODE_SIZES[type] : undefined;
    // A document or table node shows a new file, made first.
    if (type === "document" || type === "table") {
      void (type === "document" ? content.documents.add() : content.tables.add()).then((file) => {
        if (file) addNodes([type === "document" ? { id, type, position, ...size, data: { documentId: file } } : { id, type, position, ...size, data: { tableId: file } }]);
      });
      return;
    }
    // A new node starts with the last settings chosen for its type, or the project's default model.
    const { catalogs, text } = generation;
    const flow = applyRememberedSettings(createFlowNode(type, position, catalogs.image.models, catalogs.video.models, text.defaultModel), generation.remembered()[type], {
      imageModels: catalogs.image.models, videoModels: catalogs.video.models, audioModels: catalogs.audio.models, model3DModels: catalogs.model3D.models, textModels: text.models,
      ...(catalogs.image.defaultModel ? { defaultImageModel: catalogs.image.defaultModel } : {}), ...(catalogs.video.defaultModel ? { defaultVideoModel: catalogs.video.defaultModel } : {}),
      defaultAudioModels: catalogs.audio.defaultModels, ...(catalogs.model3D.defaultModel ? { defaultModel3D: catalogs.model3D.defaultModel } : {}),
    });
    addNodes([{ ...toAssetCanvasNode(flow, catalogs.model3D.models), ...size }]);
  }
  /** These nodes and what their groups hold, each placed on the board itself when its group isn't among them. */
  function copied(ids: ReadonlySet<string>): CanvasClipboard {
    const { nodes, edges } = store.state().board, all = canvasDescendantIds(nodes, ids);
    const picked = orderedCanvasNodes(nodes.filter((node) => all.has(node.id))).map((node) => {
      if (!node.parentId || all.has(node.parentId)) return node;
      const { parentId: _parentId, ...rest } = node;
      return { ...rest, position: canvasAbsolutePosition(node, nodes) } as AssetCanvasNode;
    });
    return createCanvasClipboard(projectId, picked, edges);
  }
  /** Copies nodes for this board, and their image or words for other apps. */
  function copy(ids: ReadonlySet<string>): void {
    const value = copied(ids);
    if (!value.nodes.length) return;
    rememberCanvasClipboard(value);
    const { imageAssetId, text } = canvasClipboardOutside(value.nodes), image = imageAssetId ? actions.assets.get(imageAssetId) : undefined;
    void writeCanvasClipboard(value, { text, png: image ? getWorkspaceAsset(projectId, image.path).then(pngBlob) : undefined })
      .then((withImage) => { if (!withImage) report(t("assetCanvas.copyImageFailed")); }, (cause: unknown) => report(t("assetCanvas.copyFailed", { error: cause instanceof Error ? cause.message : String(cause) })));
  }
  /** Puts copied nodes at `position`, as new nodes, which become the selection. */
  function paste(value: CanvasClipboard, position: { x: number; y: number }): void {
    if (store.state().board.nodes.length + value.nodes.length > MAX_ASSET_CANVAS_NODES) { report(t("assetCanvas.nodeLimit")); return; }
    // Documents, tables and files are this project's files.
    if (value.projectId !== projectId && value.nodes.some((node) => node.type === "document" || node.type === "table" || node.type === "file")) { report(t("assetCanvas.pasteProject")); return; }
    const copies = duplicateCanvasSelection(value.nodes, value.edges, position);
    addNodes(copies.nodes, copies.edges);
  }
  const selectedIds = () => new Set(flowRef.current.filter((node) => node.selected).map((node) => node.id));
  /** A copy of the selection a little below and right of it. */
  function duplicate(ids: ReadonlySet<string>): void {
    const value = copied(ids), roots = value.nodes.filter((node) => !node.parentId);
    if (roots.length) paste(value, { x: Math.min(...roots.map((node) => node.position.x)) + 40, y: Math.min(...roots.map((node) => node.position.y)) + 40 });
  }
  const pointer = useRef<{ x: number; y: number }>(undefined), pasteRun = useRef({ text: "", count: 0 });
  /** Where something pasted goes: under the pointer, or the middle of the board. */
  const pastePosition = () => pointer.current && instance.current ? instance.current.screenToFlowPosition(pointer.current) : center();
  function connect(connection: Connection): void {
    const current = store.state().board, source = current.nodes.find((node) => node.id === connection.source), target = current.nodes.find((node) => node.id === connection.target);
    const patch = source && target ? withCanvasSource(target, source) : undefined;
    if (patch && target) actions.change(target.id, { data: patch });
  }
  function disconnect(edgeId: string): void {
    if (!edgeId.startsWith(EDGE_PREFIX)) {
      apply([{ op: "remove-edge", id: edgeId }]);
      return;
    }
    const [targetId, sourceId] = edgeId.slice(EDGE_PREFIX.length).split(":");
    const target = store.state().board.nodes.find((node) => node.id === targetId), patch = target && sourceId ? withoutCanvasSource(target, sourceId) : undefined;
    if (patch && target) actions.change(target.id, { data: patch });
  }
  const menuNode = menu?.kind === "node" ? board.nodes.find((node) => node.id === menu.nodeId) : undefined;
  const pluginCanvas = useMemo(() => ({ nodes: [...generation.plugins] }), [generation.plugins]);
  const expanded = expandedDocument ? content.document(expandedDocument.id) : undefined;
  const expandedNode = expandedDocument?.nodeId ? board.nodes.find((node) => node.id === expandedDocument.nodeId && node.type === "document") : undefined;
  const surface = useRef<HTMLDivElement>(null);
  const center = () => {
    const bounds = surface.current?.getBoundingClientRect();
    return instance.current && bounds ? instance.current.screenToFlowPosition({ x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 }) : { x: 96, y: 96 };
  };
  // The form below a selected node opens in view: the board pans just enough that it isn't cut off at an edge
  // or under the toolbar.
  const formNode = selected.length === 1 ? selected[0]!.id : undefined;
  useEffect(() => {
    if (!formNode) return;
    const frame = requestAnimationFrame(() => {
      const host = surface.current, flowInstance = instance.current;
      const form = host?.querySelector(`.react-flow__node[data-id="${CSS.escape(formNode)}"] .canvas-node-auxiliary`);
      if (!host || !form || !flowInstance) return;
      const offset = formOffset(form.getBoundingClientRect(), host.getBoundingClientRect(), host.querySelector(".canvas-toolbar")?.getBoundingClientRect());
      if (!offset.x && !offset.y) return;
      const viewport = flowInstance.getViewport();
      void flowInstance.setViewport({ ...viewport, x: viewport.x + offset.x, y: viewport.y + offset.y }, { duration: 200 });
    });
    return () => cancelAnimationFrame(frame);
  }, [formNode]);
  const viewTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const saveView = (viewport: { x: number; y: number; zoom: number }) => {
    clearTimeout(viewTimer.current);
    viewTimer.current = setTimeout(() => { void saveCanvasBoardView(projectId, store.boardId, viewport).catch(() => {}); }, 500);
  };
  useEffect(() => () => clearTimeout(viewTimer.current), []);

  return <CanvasInteractions.Provider value={{
    portsDisabled: false, openPort: () => {}, pickReferences: () => {}, canPickReferences: () => false,
    disconnect, canDisconnect: () => true,
  }}>
    <CanvasGenerationContext.Provider value={generation}><CanvasNodeActionsContext.Provider value={actions}>
      <section className="viewer-pane canvas-pane" aria-label={t("canvas.assetCanvasWorkspace")}>
        <div className="canvas-pane-body">
          <div ref={surface} className="canvas-surface" tabIndex={0}
            onPointerMoveCapture={(event) => { pointer.current = { x: event.clientX, y: event.clientY }; }}
            onKeyDown={(event) => {
              if (isTextEntry(event.target) || within(event.target, ".nokey")) return;
              const undo = undoShortcut(event.nativeEvent);
              if (undo) { event.preventDefault(); if (undo === "undo") store.undo(); else store.redo(); return; }
              pasteNativeFiles(event, (files) => importFiles(files, pastePosition()), (cause) => report(errorMessage(cause)));
              if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
              const key = event.key.toLowerCase();
              if (key === "g") { event.preventDefault(); if (event.shiftKey) ungroup(); else group(); }
              if (key === "d") { event.preventDefault(); duplicate(selectedIds()); }
            }}
            onCopy={(event) => {
              if (isTextEntry(event.target) || within(event.target, ".nokey") || !selectedIds().size) return;
              event.preventDefault(); copy(selectedIds());
            }}
            onCut={(event) => {
              if (isTextEntry(event.target) || within(event.target, ".nokey") || !selectedIds().size) return;
              event.preventDefault(); copy(selectedIds()); remove(selectedIds());
            }}
            onPaste={(event) => {
              if (isTextEntry(event.target) || within(event.target, ".nokey")) return;
              // compat: since beta.5.8, remove from beta.7 and 2026-12-13. Nodes copied as text before they had their own clipboard format.
              const legacy = parseCanvasClipboard(event.clipboardData.getData("text/plain")), at = pastePosition();
              // The event's data is gone once it returns.
              const files = clipboardFiles(event.clipboardData);
              event.preventDefault();
              // Copied nodes come first: a text node's words could be legacy JSON.
              void readCanvasClipboard().then((value = legacy) => {
                if (!value) { if (files.length) importFiles(files.map((file) => ({ file })), at); return; }
                const text = JSON.stringify(value), count = pasteRun.current.text === text ? pasteRun.current.count + 1 : 0;
                pasteRun.current = { text, count };
                paste(value, { x: at.x + count * 40, y: at.y + count * 40 });
              });
            }}
            onDragEnter={(event) => { if (!hasTransferredFiles(event.dataTransfer)) return; event.preventDefault(); dragDepth.current++; setDropActive(true); }}
            onDragOver={(event) => { if (!hasTransferredFiles(event.dataTransfer)) return; event.preventDefault(); event.dataTransfer.dropEffect = "copy"; }}
            onDragLeave={(event) => { event.preventDefault(); dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDropActive(false); }}
            onDrop={(event) => {
              if (!hasTransferredFiles(event.dataTransfer)) return;
              event.preventDefault(); dragDepth.current = 0; setDropActive(false);
              importFiles(transferredFiles(event.dataTransfer), instance.current?.screenToFlowPosition({ x: event.clientX, y: event.clientY }) ?? center());
            }}>
            {overlay}
            {dropActive ? <div className="canvas-file-drop-overlay"><Upload size="md" /><span>{t("assetCanvas.dropFiles")}</span></div>
              : importing ? <div className="canvas-file-import-status" role="status"><Spinner size="sm" /><span>{t("assetCanvas.importing")}</span></div> : null}
            <EditorCanvas<CanvasEditorFlowNode>
              nodes={flow}
              edges={edges}
              nodeTypes={CANVAS_EDITOR_NODE_TYPES}
              edgeTypes={CANVAS_REFERENCE_EDGE_TYPES}
              connectOnClick={false}
              connectionRadius={28}
              connectionDragThreshold={CANVAS_CONNECTION_DRAG_THRESHOLD}
              onInit={(flowInstance) => { instance.current = flowInstance; }}
              addControl={<AssetCanvasAddControl project={project} pluginCanvas={pluginCanvas} boardId={store.boardId} importing={importing}
                onAdd={add} onAddAsset={addMedia} onUpload={(files, position) => importFiles(files.map((file) => ({ file })), position)} />}
              onOpenMenu={setMenu}
              addOnDoubleClick
              emptyHint={{ title: t("assetCanvas.emptyTitle"), description: t("assetCanvas.emptyHint") }}
              deleteKeyCode={["Backspace", "Delete"]}
              onNodesChange={(changes: NodeChange<CanvasEditorFlowNode>[]) => setFlow((current) => applyNodeChanges(changes.filter((change) => change.type !== "remove"), current))}
              onDelete={({ nodes, edges: lines }) => {
                // Removing a node takes what reads it and its lines with it; other lines are cut on their own.
                const gone = new Set(nodes.map((node) => node.id));
                if (gone.size) remove(gone);
                for (const line of lines) if (!gone.has(line.source) && !gone.has(line.target)) disconnect(line.id);
              }}
              onNodeDragStart={(event, _node, dragged) => startDrag(event, dragged)}
              onNodeDragStop={(_event, _node, dragged) => finishDrag(dragged)}
              onNodeDoubleClick={(_event, node) => { if (node.type === "group") setRenaming(node.id); }}
              onConnect={connect}
              isValidConnection={(connection) => {
                const nodes = store.state().board.nodes, source = nodes.find((node) => node.id === connection.source), target = nodes.find((node) => node.id === connection.target);
                return Boolean(source && target && source.id !== target.id && canvasReadsAs(source, target));
              }}
              onMoveStart={() => setMenu(undefined)}
              onMoveEnd={(_event, viewport) => saveView(viewport)}
              onInitialFit={saveView}
              {...(view ? { defaultViewport: view } : { fitViewOnLoad: true })}
            >
              {selected.length > 1 && (canGroup || canUngroup) ? <NodeToolbar nodeId={selected.map((node) => node.id)} isVisible position={Position.Top} offset={10} className="asset-media-toolbar-panel nodrag nopan nowheel">
                <div className="asset-media-toolbar">
                  {canGroup ? <button className="asset-media-toolbar-button" type="button" onClick={group}><Layers3 size="md" /><span>{t("assetCanvas.createGroup")}</span></button> : null}
                  {canUngroup ? <button className="asset-media-toolbar-button" type="button" onClick={ungroup}><Layers3 size="md" /><span>{t("assetCanvas.ungroup")}</span></button> : null}
                </div>
              </NodeToolbar> : null}
            </EditorCanvas>
          </div>
        </div>
        {menu ? <AssetCanvasContextMenu
          pluginCanvas={pluginCanvas}
          menu={menu}
          canUndo={state.canUndo} canRedo={state.canRedo} canPaste={Boolean(lastCanvasClipboard())}
          canDuplicate={Boolean(menuNode)} canUngroup={canUngroup}
          // Viewing, downloading and adding a node's file elsewhere come in 8d-3.
          canView={false} canDownload={false} canSendToProject={false} onView={() => {}} onDownload={() => {}} onSendToProject={() => {}}
          nodeActionsDisabled={false} importing={importing}
          onUpload={(files) => importFiles(files.map((file) => ({ file })), menu.flowPosition)}
          onClose={() => setMenu(undefined)}
          onUseInDocument={menuNode?.type === "text" && menuNode.data.text ? () => content.documents.appendText(menuNode.data.text)
            : menuNode && "assetId" in menuNode.data && menuNode.data.assetId && actions.assets.get(menuNode.data.assetId)?.mediaType === "image" ? () => content.documents.appendImage((menuNode.data as { assetId: string }).assetId) : undefined}
          onRename={menuNode ? () => setRenaming(menuNode.id) : undefined}
          onCopyId={menuNode ? () => void navigator.clipboard.writeText(menuNode.id).then(() => toast({ title: t("common.copied"), tone: "success" }), () => toast({ title: t("common.copyFailed"), tone: "danger" })) : undefined}
          onUngroup={ungroup} onUndo={() => store.undo()} onRedo={() => store.redo()}
          onPaste={() => { const value = lastCanvasClipboard(); if (value) paste(value, menu.flowPosition); }}
          onAdd={(item) => add(item, menu.flowPosition)}
          onCopy={() => { if (menuNode) copy(new Set([menuNode.id])); }}
          onDuplicate={() => { if (menuNode) duplicate(new Set([menuNode.id])); }}
          onDelete={() => { if (menuNode) remove(new Set([menuNode.id])); }}
          pluginTarget={menuNode ? canvasNodeTarget(store.boardId, menuNode) : undefined}
        /> : null}
        {folderPrompt ? createPortal(<FolderImportDialog folders={folderPrompt.folders} onAnswer={folderPrompt.answer} />, window.document.body) : null}
        {expanded && expandedDocument ? <div className="design-expanded-document" role="dialog" aria-modal="true" aria-label={expanded.title}>
          <ExpandedCanvasDocument design={documents} document={expanded}
            references={expandedNode ? nodeReferences(expandedNode, { sources: expandedSources(board.nodes, expandedNode), documents: documents.documents }, actions) : undefined}
            referenceSource={expandedNode ? { boardId: store.boardId, nodeId: expandedNode.id } : undefined} />
          <button className="design-expanded-close" type="button" title={t("canvas.backToCanvas")} aria-label={t("canvas.backToCanvas")} disabled={expandedDocument.busy} onClick={expandedDocument.onClose}><X size="md" /></button>
        </div> : null}
      </section>
    </CanvasNodeActionsContext.Provider></CanvasGenerationContext.Provider>
  </CanvasInteractions.Provider>;
}

function within(target: EventTarget | null, selector: string): boolean {
  return target instanceof Element && Boolean(target.closest(selector));
}

/** The nodes `node` reads. */
function expandedSources(nodes: readonly AssetCanvasNode[], node: AssetCanvasNode): AssetCanvasNode[] {
  const ids = new Set(canvasNodeSourceIds(node));
  return nodes.filter((candidate) => ids.has(candidate.id));
}

/** React Flow's nodes for the board, parents first, reusing each one whose node and place didn't change. */
function toFlowNodes(nodes: readonly AssetCanvasNode[], current: readonly CanvasEditorFlowNode[], dragging: ReadonlySet<string>): CanvasEditorFlowNode[] {
  const previous = new Map(current.map((node) => [node.id, node]));
  return orderedCanvasNodes(nodes).map((node) => {
    const shown = previous.get(node.id);
    if (shown && shown.data.node === node && !dragging.has(node.id)) return shown;
    const sized = isResizableCanvasNodeType(node.type) && node.width !== undefined && node.height !== undefined;
    return {
      id: node.id, type: node.type, data: { node },
      // A node being dragged stays under the pointer until it is dropped.
      position: shown && dragging.has(node.id) ? shown.position : node.position,
      ...(node.parentId ? { parentId: node.parentId } : {}),
      ...(sized ? { width: node.width, height: node.height } : {}),
      ...(shown?.selected ? { selected: true } : {}),
      ...(shown?.measured ? { measured: shown.measured } : {}),
      deletable: true,
    };
  });
}

const FORM_MARGIN = 16;
/** How far to pan so `form` is inside `surface` and clear of the toolbar; it keeps its top in view when it can't all fit. */
export function formOffset(form: DOMRect, surface: DOMRect, toolbar?: DOMRect): { x: number; y: number } {
  const overToolbar = toolbar && form.right > toolbar.left && form.left < toolbar.right;
  const bottom = (overToolbar ? toolbar.top : surface.bottom) - FORM_MARGIN, top = surface.top + FORM_MARGIN;
  const y = form.bottom > bottom ? Math.max(bottom - form.bottom, top - form.top) : 0;
  const left = surface.left + FORM_MARGIN, right = surface.right - FORM_MARGIN;
  const x = form.right > right ? Math.max(right - form.right, left - form.left) : form.left < left ? left - form.left : 0;
  return { x: Math.round(x), y: Math.round(Math.min(0, y)) };
}

/** The lines the board shows: what each node reads, and the board's own edges. */
function readsEdges(board: CanvasBoardContent): Edge[] {
  const ids = new Set(board.nodes.map((node) => node.id));
  const reads = board.nodes.flatMap((node) => canvasNodeSourceIds(node).filter((source) => ids.has(source)).map((source) => ({ id: readsEdgeId(node.id, source), source, target: node.id, type: "reference" })));
  return [...reads, ...board.edges.map((edge) => ({ ...edge, type: "reference" }))];
}
