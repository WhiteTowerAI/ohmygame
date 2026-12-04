import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { applyNodeChanges, type Connection, type Edge, type NodeChange, type ReactFlowInstance } from "@xyflow/react";
import type { AssetCanvasNode, ProjectState } from "../shared/contracts.js";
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
import { CanvasContextMenu, EditorCanvas, isTextEntry, undoShortcut, type CanvasContextMenuState } from "./editor-canvas.js";
import { CanvasInteractions, CANVAS_CONNECTION_DRAG_THRESHOLD, CANVAS_REFERENCE_EDGE_TYPES } from "./canvas-node-interactions.js";
import { canvasAbsolutePosition, canvasDescendantIds, canvasDropGroup, canvasSelectionRoots, expandCanvasGroups, orderedCanvasNodes, reparentCanvasNode } from "./canvas-groups.js";
import { getCanvasBoard, saveCanvasBoardView, sendCanvasOps } from "./canvas-api.js";
import { followCanvasChanges, followCanvasOps } from "./canvas-sync.js";
import { workspaceVersion } from "./workspace-version.js";
import { NodeToolbar, Position } from "@xyflow/react";
import { Empty, Loading, Button, useToast } from "./ui/index.js";
import { Box, Database, FileText, Film, Headphones, Image as ImageIcon, Layers3, Plug, Plus, Running, Trash2, TriangleAlert, Type, X } from "./icons.js";
import { t } from "./i18n.js";

const EDGE_PREFIX = "reads:";
/** What the add menu offers, in order, before the project's plugin nodes. */
const ADDED_NODES = [
  { type: "text", icon: Type, label: "assetCanvas.node.text" },
  { type: "document", icon: FileText, label: "assetCanvas.node.document" },
  { type: "table", icon: Database, label: "assetCanvas.node.table" },
  { type: "image", icon: ImageIcon, label: "assetCanvas.node.image" },
  { type: "video", icon: Film, label: "assetCanvas.node.video" },
  { type: "audio", icon: Headphones, label: "assetCanvas.node.audio" },
  { type: "model-3d", icon: Box, label: "assetCanvas.node.model3d" },
  { type: "animate-3d", icon: Running, label: "assetCanvas.node.animate3d" },
  { type: "group", icon: Layers3, label: "assetCanvas.groupName" },
] as const;
type AddedNodeType = (typeof ADDED_NODES)[number]["type"];
const readsEdgeId = (target: string, source: string) => `${EDGE_PREFIX}${target}:${source}`;

/**
 * The new board editor (canvas plan, PR 8), behind a switch until it does all the old one does. The board lives
 * in a `CanvasBoardStore`: each change shows at once and goes to the daemon as operations, and what the agent or
 * another window changes arrives the same way. React Flow places the nodes; each node's body draws again only
 * when its own node changes.
 */
export function CanvasBoardEditorV2({ project, boardId, documents, tables, assets, expandedDocument, overlay, onSaveReady, onAssetsAdded }: {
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
    onSaveReady?.(() => store.flush());
    return () => { stopOps(); stopFile(); onSaveReady?.(undefined); };
  }, [project.id, store, onSaveReady]);
  if (!opened) return <section className="viewer-pane canvas-pane"><div className="canvas-state"><Loading label={t("assetCanvas.loading")} /></div></section>;
  if ("error" in opened) return <section className="viewer-pane canvas-pane"><div className="canvas-state"><Empty fill tone="error" icon={<TriangleAlert size="md" />} title={t("assetCanvas.loadFailed", { error: opened.error })}
    action={<Button variant="primary" onClick={() => setAttempt((value) => value + 1)}>{t("assetCanvas.reload")}</Button>} /></div></section>;
  return <BoardCanvas key={opened.store.boardId} project={project} store={opened.store} view={opened.view} documents={documents} tables={tables} assets={assets} expandedDocument={expandedDocument} overlay={overlay} report={report} onAssetsAdded={onAssetsAdded} />;
}

function BoardCanvas({ project, store, view, documents, tables, assets, expandedDocument, overlay, report, onAssetsAdded }: {
  project: ProjectState;
  store: CanvasBoardStore;
  view?: { x: number; y: number; zoom: number };
  documents: CanvasDocuments;
  tables: CanvasTables;
  assets: readonly CanvasAssetCatalogEntry[];
  expandedDocument?: { id: string; nodeId?: string; busy: boolean; onClose(): void };
  overlay?: ReactNode;
  report: (message: string) => void;
  onAssetsAdded?: (entries: CanvasAssetCatalogEntry[]) => void;
}) {
  const projectId = project.id;
  const state: CanvasBoardState = useSyncExternalStore(store.subscribe, store.state);
  const board = state.board;
  const [flow, setFlow] = useState<CanvasEditorFlowNode[]>([]);
  const flowRef = useRef(flow); flowRef.current = flow;
  const dragging = useRef(new Set<string>());
  const instance = useRef<ReactFlowInstance<CanvasEditorFlowNode, Edge>>(null);
  const [renaming, setRenaming] = useState<string>();
  const [menu, setMenu] = useState<CanvasContextMenuState>();
  // The board's nodes as React Flow's: a node keeps its object while nothing about it changed, so it isn't drawn again.
  useEffect(() => setFlow((current) => toFlowNodes(board.nodes, current, dragging.current)), [board.nodes]);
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

  function finishDrag(dragged: readonly CanvasEditorFlowNode[]): void {
    const ids = new Set(dragged.map((node) => node.id));
    let next = flowRef.current;
    for (const node of canvasSelectionRoots(next, ids)) {
      const target = canvasDropGroup(node, next, ids);
      if (target !== node.parentId) next = next.map((candidate) => candidate.id === node.id ? reparentCanvasNode(candidate, target, next) : candidate);
    }
    dragging.current.clear();
    commit({ nodes: placed(expandCanvasGroups(orderedCanvasNodes(next))), edges: store.state().board.edges });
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
  function add(type: AddedNodeType | { plugin: string }, position: { x: number; y: number }): void {
    setMenu(undefined);
    if (store.state().board.nodes.length >= MAX_ASSET_CANVAS_NODES) { report(t("assetCanvas.nodeLimit")); return; }
    const id = crypto.randomUUID();
    if (typeof type === "object") { apply([{ op: "add-node", node: { id, type: "plugin", position, data: { node: type.plugin, params: {}, inputs: {} } } }]); return; }
    const size = isResizableCanvasNodeType(type) ? RESIZABLE_CANVAS_NODE_SIZES[type] : undefined;
    if (type === "group") { apply([{ op: "add-node", node: { id, type, position, ...size!, data: { name: t("assetCanvas.groupName") } } }]); return; }
    // A document or table node shows a new file, made first.
    if (type === "document" || type === "table") {
      void (type === "document" ? content.documents.add() : content.tables.add()).then((file) => {
        if (file) apply([{ op: "add-node", node: type === "document" ? { id, type, position, ...size, data: { documentId: file } } : { id, type, position, ...size, data: { tableId: file } } }]);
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
    apply([{ op: "add-node", node: { ...toAssetCanvasNode(flow, catalogs.model3D.models), ...size } }]);
  }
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
  const addMenu = (position: { x: number; y: number }) => <>
    {ADDED_NODES.map(({ type, icon: Icon, label }) => <button key={type} type="button" role="menuitem" onClick={() => add(type, position)}><Icon size="sm" /><span>{t(label)}</span></button>)}
    {generation.plugins.length ? <div className="canvas-context-menu-label">{t("assetCanvas.group.plugins")}</div> : null}
    {generation.plugins.map((plugin) => <button key={plugin.id} type="button" role="menuitem" title={plugin.description} onClick={() => add({ plugin: plugin.id }, position)}><Plug size="sm" /><span>{plugin.title}</span></button>)}
  </>;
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
          <div ref={surface} className="canvas-surface" tabIndex={0} onKeyDown={(event) => {
            if (isTextEntry(event.target)) return;
            const undo = undoShortcut(event.nativeEvent);
            if (undo) { event.preventDefault(); if (undo === "undo") store.undo(); else store.redo(); return; }
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "g") { event.preventDefault(); if (event.shiftKey) ungroup(); else group(); }
          }}>
            {overlay}
            <EditorCanvas<CanvasEditorFlowNode>
              nodes={flow}
              edges={edges}
              nodeTypes={CANVAS_EDITOR_NODE_TYPES}
              edgeTypes={CANVAS_REFERENCE_EDGE_TYPES}
              connectOnClick={false}
              connectionRadius={28}
              connectionDragThreshold={CANVAS_CONNECTION_DRAG_THRESHOLD}
              onInit={(flowInstance) => { instance.current = flowInstance; }}
              addControl={<Button size="sm" variant="ghost" aria-label={t("common.add")} title={t("common.add")} onClick={(event) => {
                const bounds = event.currentTarget.getBoundingClientRect();
                setMenu({ kind: "add", screenPosition: { x: bounds.left, y: bounds.bottom + 6 }, flowPosition: center() });
              }}><Plus size="md" /></Button>}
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
              onNodeDragStart={(_event, _node, dragged) => { for (const node of dragged) dragging.current.add(node.id); setMenu(undefined); }}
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
        {menu ? <CanvasContextMenu screenPosition={menu.screenPosition} label={t(menu.kind === "node" ? "assetCanvas.nodeActions" : "assetCanvas.addNode")} onClose={() => setMenu(undefined)}>
          {menu.kind === "node" && menu.nodeId
            ? <button className="is-danger" type="button" role="menuitem" onClick={() => { remove(new Set([menu.nodeId!])); setMenu(undefined); }}><Trash2 size="sm" /><span>{t("common.delete")}</span></button>
            : addMenu(menu.flowPosition)}
        </CanvasContextMenu> : null}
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
