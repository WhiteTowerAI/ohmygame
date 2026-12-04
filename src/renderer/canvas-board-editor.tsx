import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { applyNodeChanges, type Connection, type Edge, type NodeChange, type ReactFlowInstance } from "@xyflow/react";
import type { AgentModelRef, AssetCanvasEdge, AssetCanvasNode, AssetCanvasNodeType, ProjectState } from "../shared/contracts.js";
import { canvasNodeTitle, type CanvasAssetCatalogEntry } from "../shared/canvas-assets.js";
import { canvasDiffOps, mergePatch, type CanvasBoardContent, type CanvasOp } from "../shared/canvas-core/ops.js";
import { canvasReadsAs, withCanvasSource, withoutCanvasSource } from "../shared/canvas-core/references.js";
import { canRegenerateFrom, canRunWithImages, canvasNodeRuns, canvasNodeSourceIds, staleCanvasNodes } from "../shared/canvas-chains.js";
import { CanvasTextarea, textEffort } from "./canvas-text-composer.js";
import { BatchImagePicker, GroupCanvasToolbarOverlay, RegenerateDialog, runCanvasGroup } from "./canvas-chain-runs.js";
import { RESIZABLE_CANVAS_NODE_SIZES, isResizableCanvasNodeType } from "../shared/canvas-node-layout.js";
import { MAX_ASSET_CANVAS_NODES } from "../shared/asset-canvas-schema.js";
import { CanvasBoardStore, type CanvasBoardState } from "./canvas-board-store.js";
import { CanvasGenerationContext, useCanvasGeneration } from "./canvas-generation.js";
import { CanvasContent } from "./canvas-content.js";
import { ExpandedCanvasDocument, type CanvasDocuments } from "./canvas-document-node.js";
import type { CanvasTables } from "./canvas-table-node.js";
import { nodeReferences, textModels } from "./canvas-generation-nodes.js";
import { applyRememberedSettings, createFlowNode, toAssetCanvasNode, toFlowNode } from "./canvas-node-flow.js";
import { canvasCanLink, type CanvasLinkContext } from "./canvas-links.js";
import { importOldCanvasDraft } from "./canvas-old-drafts.js";
import { CANVAS_EDITOR_NODE_TYPES, CanvasNodeActionsContext, type CanvasEditorFlowNode, type CanvasNodeActions } from "./canvas-node-registry.js";
import { CanvasContextMenu, EditorCanvas, isTextEntry, ownsCanvasKeys, undoShortcut, type CanvasContextMenuState } from "./editor-canvas.js";
import { CanvasInteractions, CANVAS_CONNECTION_DRAG_THRESHOLD, CANVAS_REFERENCE_EDGE_TYPES, type CanvasPortType } from "./canvas-node-interactions.js";
import { placeInOpenSpace, snapCanvasPosition } from "./canvas-alignment.js";
import { canvasAbsolutePosition, canvasDescendantIds, clampCanvasGroupResizeChanges, canvasDropGroup, canvasSelectionRoots, canvasGroupExecutionPlan, expandCanvasGroups, findCanvasFreeArea, orderedCanvasNodes, reparentCanvasNode } from "./canvas-groups.js";
import { getCanvasBoard, runCanvasMedia, saveCanvasBoardView, sendCanvasOps } from "./canvas-api.js";
import { MediaCanvasToolbarOverlay, MediaToolDialog, type DialogMediaOperation, type MediaGridSize } from "./canvas-media-tools.js";
import { CanvasImageCrop } from "./canvas-image-crop.js";
import { isMultiImageOperation, type CanvasMediaOperation, type CanvasMediaToolbarAction } from "../shared/media-tools.js";
import { addCanvasMedia, addCanvasMediaFromProject, getWorkspaceAsset } from "./api.js";
import { CanvasAssetViewer, useAutoCover, viewableCanvasAsset, type ViewableCanvasAsset } from "./canvas-media-viewer.js";
import { SendToProjectDialog } from "./send-to-project-dialog.js";
import { useCanvasAssetSources } from "./use-workspace-asset-url.js";
import { canvasAssetDownloadName, canvasMedia, downloadAssetBlob } from "./media-assets.js";
import { trimmedVideoFile } from "./video-trimmer.js";
import { AssetCanvasAddControl, AssetCanvasContextMenu, canvasCreationGroups, canvasNodeTarget, isCanvasNodeCreationLeaf, type CanvasNodeCreationLeaf } from "./canvas-menus.js";
import { importCanvasFiles, type DroppedFolder } from "./canvas-file-import.js";
import { clipboardFiles, hasTransferredFiles, pasteNativeFiles, transferredFiles, type TransferredFile } from "./file-transfer.js";
import { FolderImportDialog } from "./asset-canvas-nodes.js";
import { errorMessage, modelRef, sameModel, titleCase, type AssetCanvasFlowNode } from "./asset-canvas-flow.js";
import type { ProjectMedia } from "./media-picker.js";
import { canvasBatchCopies, canvasClipboardOutside, createCanvasClipboard, duplicateCanvasSelection, lastCanvasClipboard, parseCanvasClipboard, readCanvasClipboard, rememberCanvasClipboard, writeCanvasClipboard, writeImageClipboard, type CanvasClipboard } from "./asset-canvas-clipboard.js";
import { pngBlob } from "./image-viewer.js";
import { followCanvasChanges, followCanvasOps } from "./canvas-sync.js";
import { workspaceVersion } from "./workspace-version.js";
import { NodeToolbar, Position } from "@xyflow/react";
import { Empty, Loading, Button, useToast } from "./ui/index.js";
import { Layers3, MousePointer2, Spinner, TriangleAlert, Type, Upload, X } from "./icons.js";
import { t } from "./i18n.js";

const EDGE_PREFIX = "reads:";
type CanvasNodeType = Extract<CanvasNodeCreationLeaf["action"], { kind: "node" }>["type"];
const readsEdgeId = (target: string, source: string) => `${EDGE_PREFIX}${target}:${source}`;

/**
 * The new board editor (canvas plan, PR 8), behind a switch until it does all the old one does. The board lives
 * in a `CanvasBoardStore`: each change shows at once and goes to the daemon as operations, and what the agent or
 * another window changes arrives the same way. React Flow places the nodes; each node's body draws again only
 * when its own node changes.
 */
/** A board that couldn't be read again: why, and a way to try again that rejects while it still can't be. */
export interface CanvasSyncPause { error: string; retry(): Promise<void> }

export function CanvasBoardEditor({ project, boardId, documents, tables, assets, expandedDocument, overlay, onSaveReady, onSyncPaused, onAssetsAdded, onSelectionChange, onSaveStyleSkill }: {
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
  /** Says when the board can't be read again, and again once it can. */
  onSyncPaused?: (pause: CanvasSyncPause | undefined) => void;
  /** Asks the agent to save the selected images' look as a Skill. */
  onSaveStyleSkill?: () => void;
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
      importOldCanvasDraft(project.id, boardId, opened);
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
  return <BoardCanvas key={opened.store.boardId} project={project} store={opened.store} view={opened.view} documents={documents} tables={tables} assets={assets} expandedDocument={expandedDocument} overlay={overlay} report={report} onSaveReady={onSaveReady} onSyncPaused={onSyncPaused} onAssetsAdded={onAssetsAdded} onSelectionChange={onSelectionChange} onSaveStyleSkill={onSaveStyleSkill} />;
}

function BoardCanvas({ project, store, view, documents, tables, assets, expandedDocument, overlay, report, onSaveReady, onSyncPaused, onAssetsAdded, onSelectionChange, onSaveStyleSkill }: {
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
  onSyncPaused?: (pause: CanvasSyncPause | undefined) => void;
  onAssetsAdded?: (entries: CanvasAssetCatalogEntry[]) => void;
  onSaveStyleSkill?: () => void;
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
  /** The text node open full size. */
  const [expandedText, setExpandedText] = useState<string>();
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
  /** Changes the board to `next`, sending only what differs. */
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
    // A node deleted while it is dragged gets no drop, and a drag left with no nodes leaves no copies.
    for (const id of gone) dragging.current.delete(id);
    if (!dragging.current.size) dragCopies.current = undefined;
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
  const runs = useSyncExternalStore(generation.jobs.subscribe, generation.jobs.runs);
  const latestJobs = useMemo(() => [...runs.values()].flatMap((run) => run.job ? [run.job] : []), [runs]);
  const media = useMemo(() => assets.map(canvasMedia), [assets]);
  useAutoCover({ projectId, enabled: project.type === "asset-canvas", nodes: board.nodes, jobs: latestJobs, assets: media });
  const assetSources = useCanvasAssetSources();
  const [viewed, setViewed] = useState<ViewableCanvasAsset>();
  const [sent, setSent] = useState<{ from: { projectId: string; path: string }; name: string }>();
  function assetBlob(assetId: string): Promise<Blob> {
    const local = assetSources.get(assetId);
    return local ? getWorkspaceAsset(local.projectId, local.path) : Promise.reject(new Error(t("assetCanvas.mediaTools.resultUnavailable")));
  }
  /** The name a node's file downloads as: the node's title, else the file's name. */
  function downloadName(assetId: string, nodeId: string): string {
    const node = store.state().board.nodes.find((candidate) => candidate.id === nodeId), asset = assets.find((candidate) => candidate.id === assetId);
    return canvasAssetDownloadName(node?.title, asset?.name || titleCase(node?.type ?? "asset"), asset?.contentType);
  }
  function download(assetId: string, name: string): void {
    void assetBlob(assetId).then((blob) => downloadAssetBlob(blob, name)).catch((cause: unknown) => report(t("assetCanvas.downloadFailed", { error: errorMessage(cause) })));
  }
  function sendToProject(assetId: string, fallbackName: string): void {
    setViewed(undefined);
    const local = assetSources.get(assetId);
    if (!local) { report(t("assetCanvas.sendFailed", { error: t("assetCanvas.mediaTools.resultUnavailable") })); return; }
    setSent({ from: { projectId: local.projectId, path: local.path }, name: assets.find((candidate) => candidate.id === assetId)?.name ?? fallbackName });
  }
  function openViewer(nodeId: string): void {
    const node = store.state().board.nodes.find((candidate) => candidate.id === nodeId), asset = node ? viewableCanvasAsset(node) : undefined;
    if (asset) setViewed(asset);
  }
  /** Saves the kept part of a viewed video as a new video, beside the node it came from. */
  async function saveTrimmed(from: ViewableCanvasAsset, video: Blob): Promise<void> {
    const trimmed = trimmedVideoFile(video, assets.find((candidate) => candidate.id === from.assetId)?.name ?? "video");
    const entry = await addCanvasMedia(projectId, trimmed.file, trimmed.mediaType);
    onAssetsAdded?.([entry]);
    addNodes([{ id: crypto.randomUUID(), type: "asset", position: besideNode(from.nodeId, { width: 440, height: 520 }), data: { assetId: entry.id, mediaType: entry.mediaType } }]);
    setViewed(undefined);
  }
  /** The nearest open place for a block of `size` to the right of node `nodeId`. */
  function besideNode(nodeId: string | undefined, size: { width: number; height: number }): { x: number; y: number } {
    const shown = flowRef.current, source = shown.find((node) => node.id === nodeId), at = source ? canvasAbsolutePosition(source, shown) : { x: 0, y: 0 };
    return snapCanvasPosition(findCanvasFreeArea(shown, size, { x: at.x + (source?.measured?.width ?? 440) + 60, y: at.y }));
  }
  /** Brings new nodes in `block` into view: they aren't measured yet, so fitting to them would skip them. */
  function reveal(block: { x: number; y: number; width: number; height: number }, several: boolean): void {
    const view = instance.current;
    if (several) void view?.fitBounds(block, { padding: 0.15, duration: 300 });
    else void view?.setCenter(block.x + block.width / 2, block.y + block.height / 2, { zoom: Math.min(view.getViewport().zoom, 1), duration: 300 });
  }
  // Out-of-date nodes as one key, so the node bodies draw again only when that set changes.
  const upstream = useSyncExternalStore(generation.jobs.subscribe, generation.jobs.upstream);
  const [staleKey, regenerableKey] = useMemo(() => {
    const stale = [...staleCanvasNodes(board.nodes, upstream)];
    return [stale.join("\n"), stale.filter((id) => canRegenerateFrom(board.nodes, id)).join("\n")];
  }, [board.nodes, upstream]);
  /** The node whose chain to run again, once confirmed. */
  const [regenerating, setRegenerating] = useState<string>();
  const actions = useMemo<CanvasNodeActions>(() => {
    const stale = new Set(staleKey.split("\n")), regenerable = new Set(regenerableKey.split("\n"));
    const byId = new Map(assets.map((asset) => [asset.id, asset]));
    return {
      assets: byId,
      change: (id, patch, coalesce) => apply([{ op: "update-node", id, patch }], coalesce ? { coalesce } : {}),
      settle: () => store.settle(),
      report,
      details: (node) => ({
        title: node.title?.trim(), description: node.description, edit: () => setRenaming(node.id),
        ...(stale.has(node.id) ? { stale: regenerable.has(node.id) ? { regenerate: () => setRegenerating(node.id) } : {} } : {}),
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
        return {
          end: () => commit({ nodes: placed(flowRef.current), edges: store.state().board.edges }), reset: () => actions.change(node.id, { ...size }),
          ...(node.type === "text" ? { open: () => setExpandedText(node.id) } : {}),
        };
      },
    };
  }, [assets, store, apply, report, renaming, commit, placed, staleKey, regenerableKey]);
  const edges = useMemo(() => readsEdges(board), [board]);
  const selected = flow.filter((node) => node.selected);
  const canGroup = canvasSelectionRoots(flow, new Set(selected.map((node) => node.id))).length > 1;
  const canUngroup = selected.some((node) => node.type === "group");
  // The media toolbar works on the selected images, the selected videos, or one selected audio.
  const selectedMedia = selected.flatMap((node) => { const file = mediaFile(node.data.node); return file ? [{ node, ...file }] : []; });
  const mediaType = selectedMedia.length && selectedMedia.every((file) => file.mediaType === "image") ? "image"
    : selectedMedia.length && selectedMedia.every((file) => file.mediaType === "video") ? "video"
      : selectedMedia.length === 1 && selectedMedia[0]!.mediaType === "audio" ? "audio" : undefined;
  const isGif = selectedMedia.length === 1 && assets.find((asset) => asset.id === selectedMedia[0]!.assetId)?.contentType === "image/gif";
  const [cropping, setCropping] = useState<string>();
  const [toolDialog, setToolDialog] = useState<{ operation: DialogMediaOperation; assetIds: string[] }>();
  const [toolBusy, setToolBusy] = useState(false);
  const [toolError, setToolError] = useState<string>();
  const selectedKey = selected.map((node) => node.id).join("\n");
  useEffect(() => setCropping(undefined), [selectedKey]);
  function openTool(operation: CanvasMediaToolbarAction, grid?: MediaGridSize): void {
    const ids = selectedMedia.map((file) => file.assetId);
    if (toolBusy || !ids.length || (isMultiImageOperation(operation) && ids.length < 2) || (operation === "extract-gif-frames" && !isGif)) return;
    setToolError(undefined);
    if (operation === "remove-image-background") { removeBackground(selectedMedia[0]!.node.id); return; }
    if (operation === "crop-image") { setCropping(selectedMedia[0]!.node.id); return; }
    setCropping(undefined);
    if (operation === "transcribe-audio" || operation === "extract-gif-frames") { void runTool(operation, ids.slice(0, 1), {}); return; }
    if (operation === "split-image-grid") { void runTool(operation, ids.slice(0, 1), { ...grid, format: "png" }); return; }
    setToolDialog({ operation, assetIds: isMultiImageOperation(operation) ? ids : ids.slice(0, 1) });
  }
  /** Adds a background removal node reading `sourceId`, beside it. */
  function removeBackground(sourceId: string): void {
    if (store.state().board.nodes.length >= MAX_ASSET_CANVAS_NODES) { report(t("assetCanvas.nodeLimit")); return; }
    const { catalogs, text } = generation, models = catalogs.image.backgroundRemovalModels, model = models.length === 1 ? models[0] : undefined;
    const created = createFlowNode("image", besideNode(sourceId, { width: 440, height: 440 }), [], [], text.defaultModel);
    addNodes([toAssetCanvasNode({ ...created, data: {
      ...created.data, backgroundRemoval: true, prompt: "", model: model ? modelRef(model) : undefined, images: [{ type: "node", nodeId: sourceId }],
    } }, catalogs.model3D.models)]);
  }
  /** Runs a media tool on the files `assetIds`; what it makes lands beside their node, or downloads. */
  async function runTool(operation: CanvasMediaOperation, assetIds: string[], options: Record<string, unknown>): Promise<void> {
    if (toolBusy) return;
    const frames = Array.isArray(options.selectedFrames) ? options.selectedFrames.length : undefined;
    const expected = operation === "split-image-grid" ? frames ?? Number(options.columns ?? 2) * Number(options.rows ?? 2)
      : operation === "video-frame-strip" ? frames ?? 1 : 1;
    if (store.state().board.nodes.length + expected > MAX_ASSET_CANVAS_NODES) { setToolError(t("assetCanvas.nodeLimit")); report(t("assetCanvas.nodeLimit")); return; }
    setToolBusy(true);
    setToolError(undefined);
    try {
      await store.flush();
      const result = await runCanvasMedia(projectId, { boardId: store.boardId, operation, assetIds, options });
      const source = store.state().board.nodes.find((node) => { const file = mediaFile(node); return file && assetIds.includes(file.assetId); });
      if (result.kind === "download") downloadAssetBlob(await getWorkspaceAsset(projectId, result.path), result.name);
      else if (result.kind === "text") {
        const size = { width: 440, height: 300 }, position = besideNode(source?.id, size), node = await newNode({ kind: "node", type: "text" }, position);
        if (node?.type === "text") { addNodes([{ ...node, data: { ...node.data, text: result.text } }]); reveal({ ...position, ...size }, false); }
      } else {
        const entries = result.kind === "assets" ? result.assets : [result.asset];
        if (!entries.length) throw new Error(t("assetCanvas.mediaTools.resultUnavailable"));
        if (store.state().board.nodes.length + entries.length > MAX_ASSET_CANVAS_NODES) throw new Error(t("assetCanvas.nodeLimit"));
        onAssetsAdded?.(entries);
        // The results go as one block, in open space nearest the file they came from.
        const columns = Math.min(3, entries.length), block = { width: columns * 480 - 40, height: Math.ceil(entries.length / columns) * 560 - 40 };
        const start = besideNode(source?.id, block);
        addNodes(entries.map((entry, index) => ({ id: crypto.randomUUID(), type: "asset", position: { x: start.x + (index % columns) * 480, y: start.y + Math.floor(index / columns) * 560 }, data: { assetId: entry.id, mediaType: entry.mediaType } })));
        reveal({ ...start, ...block }, entries.length > 1);
      }
      setToolDialog(undefined);
      setCropping(undefined);
    } catch (cause) {
      const message = errorMessage(cause), detail = message === "Unsupported media operation" ? t("assetCanvas.mediaTools.restartService") : message;
      setToolError(detail);
      // These run straight from the toolbar, with no dialog to show the error.
      if (operation === "split-image-grid" || operation === "extract-gif-frames" || operation === "transcribe-audio") report(detail);
    } finally {
      setToolBusy(false);
    }
  }
  // Told again only when what is selected, or a selected node, changes.
  const selection = JSON.stringify(selected.map((node) => node.data.node));
  useEffect(() => { onSelectionChange?.(JSON.parse(selection) as AssetCanvasNode[]); }, [selection, onSelectionChange]);

  /** Adds nodes, which become the selection, with `changes` to other nodes in the same batch. */
  function addNodes(nodes: readonly AssetCanvasNode[], edges: readonly AssetCanvasEdge[] = [], changes: readonly CanvasOp[] = []): void {
    selectNext.current = new Set(nodes.filter((node) => !node.parentId).map((node) => node.id));
    apply([...nodes.map((node) => ({ op: "add-node" as const, node })), ...edges.map((edge) => ({ op: "add-edge" as const, edge })), ...changes]);
  }
  const [importing, setImporting] = useState(false);
  const [folderPrompt, setFolderPrompt] = useState<{ folders: DroppedFolder[]; answer: (choice: "folder" | "files" | undefined) => void }>();
  const importRun = useRef<Promise<void>>(undefined);
  /** Where the board was last panned or zoomed to, written a moment after it stops moving, or when the board is saved. */
  const viewWrite = useRef<{ next?: { x: number; y: number; zoom: number }; timer?: ReturnType<typeof setTimeout> }>({});
  const writeView = useCallback(async () => {
    const { next, timer } = viewWrite.current;
    clearTimeout(timer);
    viewWrite.current = {};
    if (next) await saveCanvasBoardView(projectId, store.boardId, next).catch(() => {});
  }, [projectId, store]);
  useEffect(() => () => clearTimeout(viewWrite.current.timer), []);
  // Saving waits for an import, so its nodes reach the board before a switch closes it.
  useEffect(() => {
    onSaveReady?.(async () => { await importRun.current; await Promise.all([store.flush(), writeView()]); });
    return () => onSaveReady?.(undefined);
  }, [store, onSaveReady, writeView]);
  const readError = state.readError;
  useEffect(() => {
    if (!readError) return;
    onSyncPaused?.({ error: readError, retry: async () => {
      await store.refresh();
      const still = store.state().readError;
      if (still) throw new Error(still);
    } });
    return () => onSyncPaused?.(undefined);
  }, [store, readError, onSyncPaused]);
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
  // A selected group runs its nodes, each after what it reads.
  const selectedGroup = selected.length === 1 && selected[0]!.type === "group" ? selected[0] : undefined;
  const groupNodes = selectedGroup ? groupRunNodes(board.nodes, selectedGroup.id, generation.text.defaultModel) : [];
  const [groupRunning, setGroupRunning] = useState(false);
  const groupRun = useRef<AbortController>(undefined);
  useEffect(() => () => groupRun.current?.abort(), []);
  async function runGroup(nodes: readonly AssetCanvasNode[]): Promise<void> {
    if (groupRun.current || !nodes.length) return;
    const plan = canvasGroupExecutionPlan(nodes);
    if (!plan) { report(t("assetCanvas.groupDependencyCycle")); return; }
    const controller = new AbortController();
    groupRun.current = controller;
    setGroupRunning(true);
    try {
      const failures = await runCanvasGroup(plan, (node) => runGroupNode(node.id, controller.signal), controller.signal);
      if (failures.length) report(failures.join("\n"));
    } finally {
      groupRun.current = undefined;
      if (!controller.signal.aborted) setGroupRunning(false);
    }
  }
  /** Runs one node of a group run, settling once its text is written or its job has finished. */
  async function runGroupNode(id: string, signal: AbortSignal): Promise<void> {
    const node = store.state().board.nodes.find((candidate) => candidate.id === id);
    if (!node) throw new Error(t("assetCanvas.groupNodeUnavailable"));
    if (node.type === "text") {
      const model = node.data.model ?? generation.text.defaultModel, saved = node.data.params ?? {};
      if (!model) throw new Error(t("assetCanvas.selectModel"));
      const listed = generation.text.models.find((candidate) => sameModel(candidate, model));
      // A model still loading keeps the node's saved effort.
      await generation.write(id, model, listed ? textEffort(listed, saved, textModels(generation)) : saved);
    } else {
      await generation.generate(id);
      const job = generation.jobs.run(id).error ? undefined : await generation.jobs.finished(id, signal);
      if (job && job.status !== "succeeded") throw new Error(job.error || t("assetCanvas.groupGenerationFailed"));
    }
    const error = generation.jobs.run(id).error;
    if (error) throw new Error(error);
  }
  /** The image whose chain runs once per picked image. */
  const [batchSource, setBatchSource] = useState<string>();
  /** Copies the chain after an image once per picked image, each in its own group, and runs every copy. */
  async function runWithImages(sourceId: string, picked: readonly ProjectMedia[]): Promise<void> {
    const entries = await Promise.all(picked.map((file) => addCanvasMediaFromProject(projectId, { projectId: file.projectId, path: file.path })));
    onAssetsAdded?.(entries);
    const board = store.state().board, { nodes: copies, starts } = canvasBatchCopies(board.nodes, sourceId, entries.map((entry) => ({ assetId: entry.id, name: entry.name })), (name) => name);
    if (!copies.length) return;
    if (board.nodes.length + copies.length > MAX_ASSET_CANVAS_NODES) { report(t("assetCanvas.nodeLimit")); return; }
    addNodes(copies);
    for (const start of starts) generation.regenerate(start);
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
    // A copy that can't be made leaves the drag as a copy of nothing, not a move: the drop puts the nodes back.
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
    const copies = dragCopies.current ?? [], copyIds = new Set(copies.map((node) => node.id)), ids = new Set(dragged.map((node) => node.id));
    const blocked = dragCopies.current?.length === 0;
    dragCopies.current = undefined;
    if (blocked) {
      dragging.current.clear();
      const at = new Map(store.state().board.nodes.map((node) => [node.id, node.position]));
      setFlow((current) => current.map((node) => ids.has(node.id) ? { ...node, position: at.get(node.id) ?? node.position } : node));
      return;
    }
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
  /** A new node for a menu item, with a new file first for a document or table; undefined when that fails. */
  async function newNode(action: CanvasNodeCreationLeaf["action"], position: { x: number; y: number }): Promise<AssetCanvasNode | undefined> {
    const id = crypto.randomUUID();
    if (action.kind === "plugin") return { id, type: "plugin", position, data: { node: action.node, params: {}, inputs: {} } };
    const { type } = action, size = isResizableCanvasNodeType(type) ? RESIZABLE_CANVAS_NODE_SIZES[type] : undefined;
    if (type === "document") { const file = await content.documents.add(); return file ? { id, type, position, ...size, data: { documentId: file } } : undefined; }
    if (type === "table") { const file = await content.tables.add(); return file ? { id, type, position, ...size, data: { tableId: file } } : undefined; }
    return { ...configured(type, position), id };
  }
  /** A new generation node, with the last settings chosen for its type or the project's default model. */
  function configured(type: Exclude<AssetCanvasNodeType, "asset" | "plugin" | "group" | "file" | "document" | "table">, position: { x: number; y: number }): AssetCanvasNode {
    const { catalogs, text } = generation, size = isResizableCanvasNodeType(type) ? RESIZABLE_CANVAS_NODE_SIZES[type] : undefined;
    const flow = applyRememberedSettings(createFlowNode(type, position, catalogs.image.models, catalogs.video.models, text.defaultModel), generation.remembered()[type], {
      imageModels: catalogs.image.models, videoModels: catalogs.video.models, audioModels: catalogs.audio.models, model3DModels: catalogs.model3D.models, textModels: text.models,
      ...(catalogs.image.defaultModel ? { defaultImageModel: catalogs.image.defaultModel } : {}), ...(catalogs.video.defaultModel ? { defaultVideoModel: catalogs.video.defaultModel } : {}),
      defaultAudioModels: catalogs.audio.defaultModels, ...(catalogs.model3D.defaultModel ? { defaultModel3D: catalogs.model3D.defaultModel } : {}),
    });
    return { ...toAssetCanvasNode(flow, catalogs.model3D.models), ...size };
  }
  /**
   * Whether node `to` can read node `from` now, through `input` on a plugin node: by the two types, and by the
   * kind of file, the model's limits and what `to` already reads. The board's nodes are converted once it's asked.
   */
  const canRead = useMemo(() => {
    const { image, video, model3D } = generation.catalogs;
    let context: CanvasLinkContext | undefined, byId = new Map<string, AssetCanvasFlowNode>();
    const read = (from: AssetCanvasNode, to: AssetCanvasNode, input?: string): boolean => {
      // A plugin node reads a node when one of its inputs can.
      if (to.type === "plugin" && input === undefined) return (generation.plugins.find((node) => node.id === to.data.node)?.inputs ?? []).some((candidate) => read(from, to, candidate.id));
      if (!canvasReadsAs(from, to, input)) return false;
      if (!context) {
        const nodes = board.nodes.map((node) => toFlowNode(node, image.models, video.models));
        byId = new Map(nodes.map((node) => [node.id, node]));
        context = { nodes, media, imageModels: image.models, model3DModels: model3D.models, pluginNodes: generation.plugins };
      }
      // A node about to be added isn't on the board yet.
      const flow = (node: AssetCanvasNode) => byId.get(node.id) ?? toFlowNode(node, image.models, video.models);
      return canvasCanLink(flow(from), flow(to), input, context);
    };
    return read;
  }, [board.nodes, generation.catalogs, generation.plugins, media]);
  /**
   * The patch that makes `to` read `from`. On a plugin node it goes to `input`, or else to the first input that
   * can read `from`, one still empty before one that already reads something.
   */
  function linkPatch(to: AssetCanvasNode, from: AssetCanvasNode, input?: string): Record<string, unknown> | undefined {
    if (to.type === "plugin" && input === undefined) {
      const open = (generation.plugins.find((node) => node.id === to.data.node)?.inputs ?? []).filter((candidate) => canRead(from, to, candidate.id));
      input = (open.find((candidate) => !to.data.inputs?.[candidate.id]?.length) ?? open[0])?.id;
    }
    return withCanvasSource(to, from, input);
  }
  function add({ action }: CanvasNodeCreationLeaf, position: { x: number; y: number }): void {
    if (store.state().board.nodes.length >= MAX_ASSET_CANVAS_NODES) { report(t("assetCanvas.nodeLimit")); return; }
    void newNode(action, position).then((node) => { if (node) addNodes([node]); }, (cause: unknown) => report(errorMessage(cause)));
  }
  const [port, setPort] = useState<{ nodeId: string; type: CanvasPortType; position: { x: number; y: number }; handle?: string }>();
  /** Adds a node of `type` beside the port's node: reading it from an output port, read by it from an input port. */
  function addConnected(type: CanvasNodeType, from: NonNullable<typeof port>): void {
    setPort(undefined);
    if (store.state().board.nodes.length >= MAX_ASSET_CANVAS_NODES) { report(t("assetCanvas.nodeLimit")); return; }
    const shown = flowRef.current, anchor = shown.find((node) => node.id === from.nodeId);
    if (!anchor) return;
    const at = canvasAbsolutePosition(anchor, shown), width = isResizableCanvasNodeType(type) ? RESIZABLE_CANVAS_NODE_SIZES[type].width : 440;
    // Near the port's node, without covering other nodes or the forms below them.
    const position = placeInOpenSpace(
      snapCanvasPosition({ x: from.type === "source" ? at.x + (anchor.measured?.width ?? 440) + 120 : at.x - width - 120, y: at.y }), { width, height: 460 },
      shown.map((node) => ({ ...canvasAbsolutePosition(node, shown), width: node.measured?.width ?? 440, height: (node.measured?.height ?? 400) + 160 })),
    );
    void newNode({ kind: "node", type }, position).then((node) => {
      const current = store.state().board.nodes.find((candidate) => candidate.id === from.nodeId);
      if (!node || !current) return;
      if (from.type === "source") {
        const patch = withCanvasSource(node, current);
        addNodes([patch ? { ...node, data: mergePatch(node.data as Record<string, unknown>, patch)[0] } as AssetCanvasNode : node]);
      } else {
        const patch = linkPatch(current, node, from.handle);
        addNodes([node], [], patch ? [{ op: "update-node", id: current.id, patch: { data: patch } }] : []);
      }
    }, (cause: unknown) => report(errorMessage(cause)));
  }
  /** The node whose references are being picked by clicking other nodes, and the input they go to on a plugin node. */
  const [picking, setPicking] = useState<{ nodeId: string; handle?: string }>();
  const canPick = (id: string) => { const node = store.state().board.nodes.find((candidate) => candidate.id === id); return Boolean(node && !["asset", "file", "table", "group"].includes(node.type)); };
  function startPicking(nodeId: string, handle?: string): void {
    if (!canPick(nodeId)) return;
    setPort(undefined); setMenu(undefined);
    setPicking({ nodeId, ...(handle ? { handle } : {}) });
    setFlow((current) => current.map((node) => (node.id === nodeId) === Boolean(node.selected) ? node : { ...node, selected: node.id === nodeId }));
    surface.current?.focus();
  }
  /** Links the picked node to the one clicked, or unlinks it when it already reads it. */
  function pick(sourceId: string): void {
    const nodes = store.state().board.nodes, target = nodes.find((node) => node.id === picking?.nodeId), source = nodes.find((node) => node.id === sourceId);
    if (!picking || !target || !source || source.id === target.id) return;
    const patch = withoutCanvasSource(target, source.id, picking.handle) ?? (canRead(source, target, picking.handle) ? linkPatch(target, source, picking.handle) : undefined);
    if (patch) actions.change(target.id, { data: patch });
  }
  const pickTarget = picking ? board.nodes.find((node) => node.id === picking.nodeId) : undefined;
  useEffect(() => {
    if (!picking) return;
    if (!pickTarget) { setPicking(undefined); return; }
    // A board left behind another panel stays mounted, and Escape belongs to the one in use.
    const finish = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.isComposing && ownsCanvasKeys(surface.current)) { event.preventDefault(); setPicking(undefined); } };
    window.addEventListener("keydown", finish);
    return () => window.removeEventListener("keydown", finish);
  }, [picking, pickTarget]);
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
    const patch = source && target ? linkPatch(target, source, connection.targetHandle ?? undefined) : undefined;
    if (patch && target) actions.change(target.id, { data: patch });
  }
  function disconnect(edgeId: string): void {
    if (!edgeId.startsWith(EDGE_PREFIX)) {
      apply([{ op: "remove-edge", id: edgeId }]);
      return;
    }
    const [targetId, sourceId, ...input] = edgeId.slice(EDGE_PREFIX.length).split(":");
    const target = store.state().board.nodes.find((node) => node.id === targetId), patch = target && sourceId ? withoutCanvasSource(target, sourceId, input.length ? input.join(":") : undefined) : undefined;
    if (patch && target) actions.change(target.id, { data: patch });
  }
  const pluginCanvas = useMemo(() => ({ nodes: [...generation.plugins] }), [generation.plugins]);
  const portNode = port ? board.nodes.find((node) => node.id === port.nodeId) : undefined;
  // The node types that can read the port's node, or that it can read through this port.
  const portOptions = port && portNode ? canvasCreationGroups(pluginCanvas).flatMap((group) => group.items.filter(isCanvasNodeCreationLeaf)).flatMap(({ action, label, icon }) => {
    if (action.kind !== "node" || action.type === "table") return [];
    const candidate = action.type === "document" ? { id: "", type: "document", position: { x: 0, y: 0 }, data: { documentId: "" } } as AssetCanvasNode : configured(action.type, { x: 0, y: 0 });
    const reads = port.type === "source" ? canRead(portNode, candidate) : canRead(candidate, portNode, port.handle);
    return reads ? [{ type: action.type, label, icon }] : [];
  }) : [];
  // While picking, each node says whether clicking it links, unlinks, or can't.
  const pickedCount = pickTarget ? board.nodes.filter((node) => withoutCanvasSource(pickTarget, node.id, picking?.handle)).length : 0;
  const several = selected.length > 1;
  const shownFlow = useMemo(() => {
    // A node selected with others keeps its form closed.
    const marked = several ? flow.map((node) => node.selected ? { ...node, data: selectedWithOthers(node.data) } : node) : flow;
    if (!pickTarget) return marked;
    const byId = new Map(board.nodes.map((node) => [node.id, node]));
    return marked.map((shown) => {
      const node = byId.get(shown.id);
      if (!node) return shown;
      const name = canvasNodeTitle(node, content.documents.documents, actions.assets);
      if (node.id === pickTarget.id) return { ...shown, className: "canvas-reference-target", ariaLabel: name };
      const linked = Boolean(withoutCanvasSource(pickTarget, node.id, picking?.handle)), eligible = !linked && canRead(node, pickTarget, picking?.handle);
      return { ...shown, className: linked ? "canvas-reference-selected" : eligible ? "canvas-reference-candidate" : "canvas-reference-unavailable",
        ariaLabel: t(linked ? "canvasInteraction.removeReference" : eligible ? "canvasInteraction.selectReference" : "canvasInteraction.unavailableReference", { name }) };
    });
  }, [flow, several, board.nodes, pickTarget, picking?.handle, content, actions.assets, canRead]);
  const expandedTextNode = expandedText ? board.nodes.find((node) => node.id === expandedText) : undefined;
  const menuNode = menu?.kind === "node" ? board.nodes.find((node) => node.id === menu.nodeId) : undefined;
  const menuAssetId = menuNode && "assetId" in menuNode.data && typeof menuNode.data.assetId === "string" ? menuNode.data.assetId : undefined;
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
  const saveView = (viewport: { x: number; y: number; zoom: number }) => {
    clearTimeout(viewWrite.current.timer);
    viewWrite.current = { next: viewport, timer: setTimeout(() => void writeView(), 500) };
  };

  return <CanvasInteractions.Provider value={{
    portsDisabled: Boolean(picking),
    openPort: (nodeId, type, position, handle) => {
      setMenu(undefined);
      setFlow((current) => current.map((node) => (node.id === nodeId) === Boolean(node.selected) ? node : { ...node, selected: node.id === nodeId }));
      setPort({ nodeId, type, position, ...(handle ? { handle } : {}) });
    },
    pickReferences: startPicking, canPickReferences: canPick,
    disconnect, canDisconnect: () => true,
  }}>
    <CanvasGenerationContext.Provider value={generation}><CanvasNodeActionsContext.Provider value={actions}>
      <section className="viewer-pane canvas-pane" aria-label={t("canvas.assetCanvasWorkspace")}>
        <div className="canvas-pane-body">
          <div ref={surface} className="canvas-surface" tabIndex={0}
            onPointerMoveCapture={(event) => { pointer.current = { x: event.clientX, y: event.clientY }; }}
            onKeyDown={(event) => {
              if (isTextEntry(event.target) || within(event.target, ".nokey")) return;
              // React Flow's keyboard activation sends no node click, so a focused node is picked here.
              if (picking && (event.key === "Enter" || event.key === " ") && event.target instanceof HTMLElement && event.target.matches(".react-flow__node") && event.target.dataset.id) {
                event.preventDefault(); event.stopPropagation(); pick(event.target.dataset.id); return;
              }
              const undo = undoShortcut(event.nativeEvent);
              // While nodes are dragged, their drop is the next change; undo waits for it.
              if (undo) { event.preventDefault(); if (dragging.current.size) return; if (undo === "undo") store.undo(); else store.redo(); return; }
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
            {picking && pickTarget ? <div className="canvas-reference-mode nodrag nowheel" role="region" aria-label={t("canvasInteraction.referenceMode")}>
              <MousePointer2 size="sm" />
              <div><strong role="status">{t("canvasInteraction.referenceMode")}</strong><span>{t("canvasInteraction.referenceModeHint", { count: pickedCount })}</span></div>
              <Button size="sm" variant="ghost" onClick={() => void instance.current?.fitView({ nodes: [{ id: pickTarget.id }], maxZoom: 1, duration: 200, padding: 0.5 })}>{t("canvasInteraction.returnToNode")}</Button>
              <Button size="sm" variant="primary" onClick={() => setPicking(undefined)}>{t("common.done")}</Button>
            </div> : null}
            <EditorCanvas<CanvasEditorFlowNode>
              nodes={shownFlow}
              edges={edges}
              nodeTypes={CANVAS_EDITOR_NODE_TYPES}
              edgeTypes={CANVAS_REFERENCE_EDGE_TYPES}
              connectOnClick={false}
              connectionRadius={28}
              connectionDragThreshold={CANVAS_CONNECTION_DRAG_THRESHOLD}
              onInit={(flowInstance) => { instance.current = flowInstance; }}
              addControl={<AssetCanvasAddControl project={project} pluginCanvas={pluginCanvas} boardId={store.boardId} importing={importing}
                onAdd={add} onAddAsset={addMedia} onUpload={(files, position) => importFiles(files.map((file) => ({ file })), position)} />}
              onOpenMenu={(opened) => { if (!picking) setMenu(opened); }}
              addOnDoubleClick={!picking}
              emptyHint={{ title: t("assetCanvas.emptyTitle"), description: t("assetCanvas.emptyHint") }}
              deleteKeyCode={picking ? null : ["Backspace", "Delete"]}
              // While picking references, a click links a node instead of selecting it.
              onNodesChange={(changes: NodeChange<CanvasEditorFlowNode>[]) => setFlow((current) => applyNodeChanges(clampCanvasGroupResizeChanges(changes.filter((change) => change.type !== "remove" && !(picking && change.type === "select")), current), current))}
              onNodeClick={(event, node) => { if (picking) pick(node.id); else if (within(event.target, ".canvas-media-view-button")) openViewer(node.id); }}
              onPaneClick={() => setPort(undefined)}
              onDelete={({ nodes, edges: lines }) => {
                // Removing a node takes what reads it and its lines with it; other lines are cut on their own.
                const gone = new Set(nodes.map((node) => node.id));
                if (gone.size) remove(gone);
                for (const line of lines) if (!gone.has(line.source) && !gone.has(line.target)) disconnect(line.id);
              }}
              onNodeDragStart={(event, _node, dragged) => startDrag(event, dragged)}
              onNodeDragStop={(_event, _node, dragged) => finishDrag(dragged)}
              // Only the picture opens the viewer; a form's fields keep their own double-click.
              onNodeDoubleClick={(event, node) => { if (picking) return; if (node.type === "group") setRenaming(node.id); else if (within(event.target, ".canvas-media-stage")) openViewer(node.id); }}
              onConnect={connect}
              isValidConnection={(connection) => {
                const nodes = store.state().board.nodes, source = nodes.find((node) => node.id === connection.source), target = nodes.find((node) => node.id === connection.target);
                return Boolean(source && target && canRead(source, target, connection.targetHandle ?? undefined));
              }}
              onMoveStart={() => { setMenu(undefined); setPort(undefined); }}
              onMoveEnd={(_event, viewport) => saveView(viewport)}
              onInitialFit={saveView}
              {...(view ? { defaultViewport: view } : { fitViewOnLoad: true })}
            >
              {selected.length > 1 && !mediaType && (canGroup || canUngroup) ? <NodeToolbar nodeId={selected.map((node) => node.id)} isVisible position={Position.Top} offset={10} className="asset-media-toolbar-panel nodrag nopan nowheel">
                <div className="asset-media-toolbar">
                  {canGroup ? <button className="asset-media-toolbar-button" type="button" onClick={group}><Layers3 size="md" /><span>{t("assetCanvas.createGroup")}</span></button> : null}
                  {canUngroup ? <button className="asset-media-toolbar-button" type="button" onClick={ungroup}><Layers3 size="md" /><span>{t("assetCanvas.ungroup")}</span></button> : null}
                </div>
              </NodeToolbar> : null}
              {selectedGroup ? <GroupCanvasToolbarOverlay node={selectedGroup} nodes={flow} canExecute={groupNodes.length > 0 && !groupRunning}
                onExecute={() => void runGroup(groupNodes)} onUngroup={ungroup} /> : null}
              {mediaType && !cropping ? <MediaCanvasToolbarOverlay node={selectedMedia[0]!.node} nodes={flow}
                // Only a generation node has a form, which shows while it is the only node selected.
                formOpen={!several && selectedMedia[0]!.node.type !== "asset"}
                canvasElement={surface} mediaType={mediaType} isGif={isGif} canRemoveBackground={generation.catalogs.image.backgroundRemovalModels.length > 0}
                imageCount={mediaType === "image" ? selectedMedia.length : 0} busy={toolBusy} onOpen={openTool}
                onGroup={canGroup ? group : undefined} onUngroup={canUngroup ? ungroup : undefined} /> : null}
              {cropping && selectedMedia[0]?.node.id === cropping ? <CanvasImageCrop key={cropping} nodeId={cropping} busy={toolBusy} error={toolError}
                onClose={() => { if (!toolBusy) setCropping(undefined); }}
                onSubmit={(crop) => void runTool("crop-image", [selectedMedia[0]!.assetId], { ...crop, format: "png" })} /> : null}
            </EditorCanvas>
          </div>
        </div>
        {port && portNode ? <CanvasContextMenu screenPosition={port.position} label={t(port.type === "target" ? "canvasInteraction.addContext" : "canvasInteraction.continueFromNode")} onClose={() => setPort(undefined)}>
          <div className="canvas-context-menu-label">{t(port.type === "target" ? "canvasInteraction.addContext" : "canvasInteraction.continueFromNode")}</div>
          {port.type === "target" && canPick(port.nodeId) ? <button type="button" role="menuitem" onClick={() => startPicking(port.nodeId, port.handle)}><MousePointer2 size="sm" /><span>{t("canvasInteraction.canvasReference")}</span></button> : null}
          {portOptions.map(({ type, label, icon: Icon }) => <button key={type} type="button" role="menuitem" onClick={() => addConnected(type, port)}><Icon size={14} /><span>{label}</span></button>)}
          {!portOptions.length ? <span>{t("canvasInteraction.noCompatibleNodes")}</span> : null}
        </CanvasContextMenu> : null}
        {menu ? <AssetCanvasContextMenu
          pluginCanvas={pluginCanvas}
          menu={menu}
          canUndo={state.canUndo} canRedo={state.canRedo} canPaste={Boolean(lastCanvasClipboard())}
          canDuplicate={Boolean(menuNode)} canUngroup={canUngroup}
          canView={Boolean(menuNode && viewableCanvasAsset(menuNode))} canDownload={Boolean(menuAssetId)} canSendToProject={Boolean(menuAssetId)}
          onView={() => { if (menuNode) openViewer(menuNode.id); }}
          onRegenerate={menuNode && canRegenerateFrom(board.nodes, menuNode.id) ? () => generation.regenerate(menuNode.id) : undefined}
          onBatch={menuNode && canRunWithImages(board.nodes, menuNode.id) ? () => setBatchSource(menuNode.id) : undefined}
          onDownload={() => { if (menuNode && menuAssetId) download(menuAssetId, downloadName(menuAssetId, menuNode.id)); }}
          onSendToProject={() => { if (menuNode && menuAssetId) sendToProject(menuAssetId, titleCase(menuNode.type)); }}
          onSaveStyleSkill={onSaveStyleSkill && menuAssetId && (menuNode?.type === "image" || (menuNode?.type === "asset" && menuNode.data.mediaType === "image")) ? onSaveStyleSkill : undefined}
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
        {viewed ? <CanvasAssetViewer asset={viewed} name={downloadName(viewed.assetId, viewed.nodeId)}
          onDownload={(name) => download(viewed.assetId, name)}
          onCopyImage={viewed.mediaType === "image" ? () => void writeImageClipboard(assetBlob(viewed.assetId).then(pngBlob))
            .then(() => toast({ title: t("imageViewer.copied"), tone: "success" }), () => toast({ title: t("imageViewer.copyFailed"), tone: "danger" })) : undefined}
          onSendToProject={(name) => sendToProject(viewed.assetId, name)}
          onClose={() => setViewed(undefined)}
          {...(viewed.mediaType === "video" ? { trimmer: { loadSource: () => assetBlob(viewed.assetId), onSave: (video: Blob) => saveTrimmed(viewed, video) } } : {})} /> : null}
        {toolDialog ? <MediaToolDialog key={toolDialog.operation} operation={toolDialog.operation} assetIds={toolDialog.assetIds} busy={toolBusy} error={toolError}
          onClose={() => { if (!toolBusy) setToolDialog(undefined); }}
          onSubmit={(options, ordered) => void runTool(toolDialog.operation, ordered, options)} /> : null}
        <RegenerateDialog nodes={board.nodes} nodeId={regenerating} onClose={() => setRegenerating(undefined)} onConfirm={(id) => { setRegenerating(undefined); generation.regenerate(id); }} />
        {batchSource ? <BatchImagePicker projectId={projectId} nodes={board.nodes} sourceId={batchSource} onClose={() => setBatchSource(undefined)} onPick={(picked) => {
          setBatchSource(undefined);
          runWithImages(batchSource, picked).catch((cause: unknown) => report(errorMessage(cause)));
        }} /> : null}
        {sent ? <SendToProjectDialog from={sent.from} name={sent.name} onClose={() => setSent(undefined)} /> : null}
        {folderPrompt ? createPortal(<FolderImportDialog folders={folderPrompt.folders} onAnswer={folderPrompt.answer} />, window.document.body) : null}
        {expandedTextNode?.type === "text" ? <div className="design-expanded-document" role="dialog" aria-modal="true" aria-label={t("assetCanvas.expandedText")}>
          <header className="design-expanded-toolbar"><Type size="md" /><strong>{t("assetCanvas.node.text")}</strong></header>
          <div className="design-expanded-body"><CanvasTextarea autoFocus aria-label={t("assetCanvas.expandedText")} value={expandedTextNode.data.text}
            onChange={(text) => actions.change(expandedTextNode.id, { data: { text } }, `text:${expandedTextNode.id}`)} /></div>
          <button type="button" className="design-expanded-close" title={t("canvas.backToCanvas")} aria-label={t("canvas.backToCanvas")} onClick={() => setExpandedText(undefined)}><X size="md" /></button>
        </div> : null}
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

/** The nodes inside group `groupId` that its run runs: what makes something, and text with an instruction and a model. */
function groupRunNodes(nodes: readonly AssetCanvasNode[], groupId: string, defaultTextModel: AgentModelRef | undefined): AssetCanvasNode[] {
  const inside = canvasDescendantIds(nodes, new Set([groupId]));
  return orderedCanvasNodes(nodes).filter((node) => inside.has(node.id)
    && (node.type === "text" ? Boolean(node.data.instruction.trim() && (node.data.model ?? defaultTextModel)) : canvasNodeRuns(node)));
}

/** One marked copy per node data, so a node selected with others draws again only when its node or the count changes. */
const markedData = new WeakMap<CanvasEditorFlowNode["data"], CanvasEditorFlowNode["data"]>();
function selectedWithOthers(data: CanvasEditorFlowNode["data"]): CanvasEditorFlowNode["data"] {
  let marked = markedData.get(data);
  if (!marked) markedData.set(data, marked = { ...data, several: true });
  return marked;
}

/** A node's image, video or audio file, which the media tools can work on. */
function mediaFile(node: AssetCanvasNode): { assetId: string; mediaType: "image" | "video" | "audio" } | undefined {
  const assetId = "assetId" in node.data ? node.data.assetId : undefined, mediaType = node.type === "asset" ? node.data.mediaType : node.type;
  return assetId && (mediaType === "image" || mediaType === "video" || mediaType === "audio") ? { assetId, mediaType } : undefined;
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
    // A resizable node saved without a size, as the agent may add one, takes its type's size rather than its content's.
    const size = isResizableCanvasNodeType(node.type) ? RESIZABLE_CANVAS_NODE_SIZES[node.type] : undefined;
    return {
      id: node.id, type: node.type, data: { node },
      // A node being dragged stays under the pointer until it is dropped.
      position: shown && dragging.has(node.id) ? shown.position : node.position,
      ...(node.parentId ? { parentId: node.parentId } : {}),
      ...(size ? { width: node.width ?? size.width, height: node.height ?? size.height } : {}),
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
  const reads = board.nodes.flatMap((node): Edge[] => {
    // A plugin node has one line for each input that reads the node, all to its one input port.
    if (node.type === "plugin") return Object.entries(node.data.inputs ?? {}).flatMap(([input, list]) => canvasNodeSourceIds({ type: "plugin", data: { inputs: { [input]: list } } } as Pick<AssetCanvasNode, "type" | "data">)
      .filter((source) => ids.has(source)).map((source) => ({ id: `${readsEdgeId(node.id, source)}:${input}`, source, target: node.id, type: "reference" })));
    return canvasNodeSourceIds(node).filter((source) => ids.has(source)).map((source) => ({ id: readsEdgeId(node.id, source), source, target: node.id, type: "reference" }));
  });
  return [...reads, ...board.edges.map((edge) => ({ ...edge, type: "reference" }))];
}
