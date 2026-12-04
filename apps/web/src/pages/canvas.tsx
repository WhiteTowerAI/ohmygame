// The project's canvas (M6, docs/canvas.zh-CN.md): OhMyGame's boards drawn with React Flow. Everything it
// shows comes from `canvas_board` and is read again on `canvas.changed`; every change goes through the same
// entries agents use (`canvas edit`, `canvas gen`), so the agent and the person see each other's work.
import "@xyflow/react/dist/base.css";
import type { EngineClient } from "@omg/client";
import type { CanvasBoardData, CanvasChangedEvent, CanvasNode } from "@omg/protocol";
import {
  Background,
  BackgroundVariant,
  type Connection,
  type Edge,
  Handle,
  MarkerType,
  type Node,
  type NodeProps,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  useViewport,
} from "@xyflow/react";
import { createContext, type CSSProperties, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { fileUrl, onEvents, useNow } from "../engine.ts";
import { t } from "../i18n.ts";
import { ArrowUp, Box, ChevronDown, FileText, Film, type IconComponent, Image, Layers3, Maximize, Minus, Music2, Plus, Type } from "../icons.ts";
import { DropdownMenu, Spinner } from "../ui/index.ts";

/** What a drawn node needs; the canvas's own node stays as the file has it. */
type Shown = Node<{ node: CanvasNode; file?: string; run?: CanvasBoardData["runs"][string] }>;

/** The board's actions, for nodes to reach without passing them through React Flow's data. */
const Actions = createContext<{ boardId: string; root: string; readOnly: boolean; edit(edits: unknown[]): Promise<string | undefined>; run(node: string): Promise<void> }>(null!);

const MEDIA = new Set(["image", "video", "audio", "model-3d", "animate-3d"]);
const WIDTH = 240;
const kind = (type: string) => (MEDIA.has(type) ? "media" : type === "text" || type === "group" ? type : "other");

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
      ...(node.type === "text" || node.type === "group" ? { style: { width: node.width ?? (node.type === "group" ? 480 : WIDTH), height: node.height ?? (node.type === "group" ? 320 : 120) } } : {}),
      selected: old?.selected ?? false,
      dragging: old?.dragging ?? false,
      data: { node, ...(asset ? { file: fileUrl(root, asset.path) } : {}), ...(data.runs[node.id] ? { run: data.runs[node.id] } : {}) },
    };
  });
}

export function Canvas({ client, root, phone }: { client: EngineClient; root: string; phone: boolean }) {
  return (
    <ReactFlowProvider>
      <Board client={client} root={root} phone={phone} />
    </ReactFlowProvider>
  );
}

function Board({ client, root, phone }: { client: EngineClient; root: string; phone: boolean }) {
  const [data, setData] = useState<CanvasBoardData>();
  const [boardId, setBoardId] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const [nodes, setNodes, onNodesChange] = useNodesState<Shown>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const flow = useReactFlow<Shown, Edge>();
  const fitted = useRef(false);
  const surface = useRef<HTMLDivElement>(null);
  const say = useCallback((cause: unknown) => setFailed(cause instanceof Error ? cause.message : String(cause)), []);

  const load = useCallback(async () => {
    try {
      const result = (await client.run("canvas_board", boardId ? { board: boardId } : {})).data as CanvasBoardData;
      setData(result);
      setNodes((before) => toFlow(result, root, before));
      setEdges((result.board?.edges ?? []).map((edge) => ({ id: edge.id, source: edge.source, target: edge.target })));
    } catch (cause) {
      say(cause);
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

  // Fit the board once it first has nodes.
  useEffect(() => {
    if (fitted.current || !nodes.length) return;
    fitted.current = true;
    requestAnimationFrame(() => void flow.fitView({ padding: 0.15, maxZoom: 1 }));
  }, [nodes.length, flow]);

  const current = data?.board?.id;
  const edit = useCallback(
    async (edits: unknown[]) => {
      setFailed(undefined);
      try {
        const result = await client.run("legacy_canvas_edit", { ...(current ? { boardId: current } : {}), edits });
        return /^Added (\S+)/m.exec(result.text)?.[1];
      } catch (cause) {
        say(cause);
        void load();
        return undefined;
      }
    },
    [client, current, say, load],
  );
  const run = useCallback(
    async (node: string) => {
      if (!current) return;
      setFailed(undefined);
      try {
        // A person's click is their yes; the node shows how it goes.
        await client.call("legacy_generate_canvas_media", { boardId: current, nodeIds: [node] }, { wait: 0, yes: true });
      } catch (cause) {
        say(cause);
      }
    },
    [client, current, say],
  );

  const add = async (type: "image" | "text") => {
    const box = surface.current?.getBoundingClientRect();
    const center = flow.screenToFlowPosition({ x: (box?.left ?? 0) + (box?.width ?? 0) / 2, y: (box?.top ?? 0) + (box?.height ?? 0) / 3 });
    const id = await edit([{ op: "add", type, title: type === "image" ? t("canvas.newImage") : undefined, position: { x: Math.round(center.x - WIDTH / 2), y: Math.round(center.y) } }]);
    if (id) setNodes((list) => list.map((node) => ({ ...node, selected: node.id === id })));
  };

  const actions = useMemo(() => ({ boardId: current ?? "", root, readOnly: phone, edit, run }), [current, root, phone, edit, run]);
  const empty = data && !data.board?.nodes.length;
  const board = data?.boards.find((option) => option.id === current);

  return (
    <Actions.Provider value={actions}>
      <div ref={surface} className="canvas-surface">
        <ReactFlow<Shown, Edge>
          className="canvas-flow canvas-flow-pointer"
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onNodeDragStop={(_event, _node, moved) => void edit(moved.map((node) => ({ op: "update", id: node.id, position: { x: Math.round(node.position.x), y: Math.round(node.position.y) } })))}
          onConnect={(connection: Connection) => void edit([{ op: "connect", from: connection.source, to: connection.target }])}
          onNodesDelete={(gone) => void edit(gone.map((node) => ({ op: "remove", id: node.id })))}
          onEdgesDelete={(gone) => {
            // Removing a node takes its lines too; only lines removed alone are disconnects.
            const left = gone.filter((line) => nodes.some((node) => node.id === line.source) && nodes.some((node) => node.id === line.target) && !nodes.some((node) => node.selected && (node.id === line.source || node.id === line.target)));
            if (left.length) void edit(left.map((line) => ({ op: "disconnect", from: line.source, to: line.target })));
          }}
          nodesDraggable={!phone}
          nodesConnectable={!phone}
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
          <Panel className="canvas-toolbar" position="bottom-center">
            {!phone && (
              <>
                <DropdownMenu
                  placement="top-start"
                  items={[
                    { label: t("canvas.image"), icon: <Image size="sm" />, onSelect: () => void add("image") },
                    { label: t("canvas.text"), icon: <Type size="sm" />, onSelect: () => void add("text") },
                  ]}
                  trigger={(props) => (
                    <button {...props} type="button" aria-label={t("canvas.add")} data-tooltip={t("canvas.add")}>
                      <Plus size="md" />
                    </button>
                  )}
                />
                <span className="canvas-toolbar-separator" aria-hidden="true" />
              </>
            )}
            <ZoomMenu />
          </Panel>
        </ReactFlow>
        {data && data.boards.length > 1 && (
          <div className="canvas-board-picker">
            <DropdownMenu
              items={data.boards.map((option) => ({
                label: option.name,
                checked: option.id === current,
                radio: true,
                onSelect: () => ((fitted.current = false), setBoardId(option.id)),
              }))}
              trigger={(props) => (
                <button {...props} type="button" className="canvas-board-button" aria-label={t("canvas.board")}>
                  <Layers3 size="sm" aria-hidden="true" />
                  <span>{board?.name}</span>
                  <ChevronDown size="sm" aria-hidden="true" />
                </button>
              )}
            />
          </div>
        )}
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
        { label: t("canvas.fit"), icon: <Maximize size="sm" />, onSelect: () => void fitView({ padding: 0.15, maxZoom: 1 }) },
      ]}
      trigger={(props) => (
        <button {...props} type="button" className="canvas-zoom-value" aria-label={t("canvas.zoom")}>
          {Math.round(zoom * 100)}%<ChevronDown size="sm" />
        </button>
      )}
    />
  );
}

// A picture's handles sit at the middle of the picture, below its label; other nodes' at their middle.
const mediaHandles = (
  <>
    <Handle type="target" position={Position.Left} className="canvas-media-input-handle" />
    <Handle type="source" position={Position.Right} className="canvas-media-output-handle" />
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
const MediaNode = memo(function MediaNode({ data: { node, file, run }, selected }: NodeProps<Shown>) {
  const { readOnly } = useContext(Actions);
  const Icon = MEDIA_ICON[node.type] ?? Box;
  const tone = node.type === "image" || node.type === "video" || node.type === "audio" ? node.type : "model";
  const label = node.title || t(`canvas.kind.${tone}`);
  const running = run?.status === "running";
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
      </header>
      <div className={`canvas-media-stage${running ? " is-generating" : ""}`}>
        {file && node.type === "image" && <img src={file} alt="" draggable={false} />}
        {file && node.type === "video" && <video src={file} muted />}
        {file && node.type !== "image" && node.type !== "video" && <span className="canvas-media-file">{decodeURIComponent(file.split("%2F").pop() ?? "")}</span>}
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

/** Under a selected media node, as OhMyGame's: what to make, the model, and Run. */
function Form({ node, running, error }: { node: CanvasNode; running: boolean; error?: string }) {
  const { edit, run } = useContext(Actions);
  const saved = typeof node.data.prompt === "string" ? node.data.prompt : "";
  const [prompt, setPrompt] = useState(saved);
  useEffect(() => setPrompt(saved), [saved]);
  const model = node.data.model as { id?: string } | undefined;
  const params = node.data.params as { aspectRatio?: string } | undefined;
  const save = async () => {
    if (prompt !== saved) await edit([{ op: "update", id: node.id, data: { prompt } }]);
  };
  return (
    <div className="canvas-node-auxiliary">
      <div className="canvas-media-composer nodrag nowheel">
        <textarea placeholder={t("canvas.prompt")} value={prompt} onChange={(event) => setPrompt(event.target.value)} onBlur={() => void save()} aria-label={t("canvas.prompt")} rows={3} />
        {error && <p>{error}</p>}
        <div className="canvas-media-controls">
          <span className="canvas-media-model">{[model?.id, params?.aspectRatio].filter(Boolean).join(" · ")}</span>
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

/** A note on the board. Agents write them; here they are read. */
const TextNode = memo(function TextNode({ data: { node }, selected }: NodeProps<Shown>) {
  const text = typeof node.data.text === "string" && node.data.text ? node.data.text : typeof node.data.instruction === "string" ? node.data.instruction : "";
  return (
    <div className={`canvas-node canvas-text-node${selected ? " is-selected" : ""}`}>
      <div className="canvas-text-output">
        <header className="canvas-media-node-label canvas-node-label is-text">
          <Type size={14} aria-hidden="true" />
          <span>{node.title || t("canvas.kind.text")}</span>
        </header>
        <div className={`canvas-text-body${text ? "" : " is-placeholder"}`}>{text || t("canvas.emptyText")}</div>
      </div>
      {handles}
    </div>
  );
});

const GroupNode = memo(function GroupNode({ data: { node }, selected }: NodeProps<Shown>) {
  return (
    <div className={`canvas-group${selected ? " is-selected" : ""}`}>
      <span className="canvas-group-name">{node.title || (node.data.name as string) || t("canvas.group")}</span>
    </div>
  );
});

/** Documents, tables, files, plugin nodes: shown, not edited here yet. */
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

const NODE_TYPES = { media: MediaNode, text: TextNode, group: GroupNode, other: OtherNode };
