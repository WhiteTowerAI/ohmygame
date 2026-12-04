// The project's canvas (M6, docs/canvas.zh-CN.md): OhMyGame's boards drawn with React Flow. Everything it
// shows comes from `canvas_board` and is read again on `canvas.changed`; every change goes through the same
// entries agents use (`canvas edit`, `canvas gen`), so the agent and the person see each other's work.
import "@xyflow/react/dist/base.css";
import type { EngineClient } from "@omg/client";
import type { CanvasBoardData, CanvasChangedEvent, CanvasNode } from "@omg/protocol";
import { Button, Spinner } from "@pawkit/ui";
import {
  Background,
  BackgroundVariant,
  type Connection,
  type Edge,
  Handle,
  type Node,
  type NodeProps,
  NodeToolbar,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
} from "@xyflow/react";
import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { fileUrl, onEvents, useNow } from "../engine.ts";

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
    const box = document.querySelector(".omg-canvas")?.getBoundingClientRect();
    const center = flow.screenToFlowPosition({ x: (box?.left ?? 0) + (box?.width ?? 0) / 2, y: (box?.top ?? 0) + (box?.height ?? 0) / 3 });
    const id = await edit([{ op: "add", type, title: type === "image" ? "New image" : undefined, position: { x: Math.round(center.x - WIDTH / 2), y: Math.round(center.y) } }]);
    if (id) setNodes((list) => list.map((node) => ({ ...node, selected: node.id === id })));
  };

  const actions = useMemo(() => ({ boardId: current ?? "", root, readOnly: phone, edit, run }), [current, root, phone, edit, run]);
  const empty = data && !data.board?.nodes.length;

  return (
    <Actions.Provider value={actions}>
      <div className="omg-canvas relative h-full overflow-hidden rounded-[10px] bg-bg outline -outline-offset-1 outline-hairline">
        <ReactFlow<Shown, Edge>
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
          defaultEdgeOptions={{ style: { stroke: "var(--color-fg-3, #a1a1aa)", strokeWidth: 1.5 } }}
        >
          <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} color="var(--color-hairline)" />
        </ReactFlow>
        <div className="absolute top-2.5 left-2.5 flex items-center gap-1">
          {data && data.boards.length > 1 && (
            <select className="field h-7 rounded-md bg-surface px-1.5 text-[12.5px]" value={current} onChange={(event) => ((fitted.current = false), setBoardId(event.target.value))} aria-label="Board">
              {data.boards.map((board) => (
                <option key={board.id} value={board.id}>
                  {board.name}
                </option>
              ))}
            </select>
          )}
          {!phone && (
            <div className="flex gap-0.5 rounded-lg bg-surface p-0.5 outline -outline-offset-1 outline-hairline">
              <Button variant="ghost" size="sm" onClick={() => void add("image")}>
                + Image
              </Button>
              <Button variant="ghost" size="sm" onClick={() => void add("text")}>
                + Text
              </Button>
            </div>
          )}
        </div>
        <div className="absolute top-2.5 right-2.5">
          <Button variant="ghost" size="sm" onClick={() => void flow.fitView({ padding: 0.15, maxZoom: 1, duration: 0 })}>
            Fit
          </Button>
        </div>
        {empty && (
          <p className="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 text-center text-[13px] text-fg-2">
            {data.boards.length ? "This board is empty." : "No canvas yet."} Ask the agent to lay out the game's art here{phone ? "." : ", or add a node."}
          </p>
        )}
        {(failed || data?.issues.length) && (
          <div className="absolute inset-x-2.5 bottom-2.5 grid gap-0.5 rounded-lg bg-surface px-3 py-2 text-[12.5px] outline -outline-offset-1 outline-hairline">
            {failed && <p className="text-danger">{failed}</p>}
            {data?.issues.map((issue) => (
              <p key={issue} className="text-fg-2">
                {issue}
              </p>
            ))}
          </div>
        )}
      </div>
    </Actions.Provider>
  );
}

const handles = (
  <>
    <Handle type="target" position={Position.Left} className="!size-2.5 !border-hairline !bg-surface" />
    <Handle type="source" position={Position.Right} className="!size-2.5 !border-hairline !bg-surface" />
  </>
);

const frame = (selected: boolean) => `rounded-[10px] bg-surface text-[12.5px] outline -outline-offset-1 ${selected ? "outline-[1.5px] outline-fg" : "outline-hairline"}`;

/** Image, video, audio and 3D nodes: what they made, and how their last run went. */
const MediaNode = memo(function MediaNode({ data: { node, file, run }, selected }: NodeProps<Shown>) {
  const { readOnly } = useContext(Actions);
  return (
    <div className={frame(selected)} style={{ width: WIDTH }}>
      {handles}
      <div className="flex h-[30px] items-center gap-1.5 px-2.5">
        <b className="min-w-0 flex-1 truncate font-medium">{node.title || "Untitled"}</b>
        <span className="text-fg-3">{node.type}</span>
      </div>
      <div className="checker relative mx-2 aspect-square overflow-hidden rounded-md">
        {file && node.type === "image" && <img src={file} alt="" className="absolute inset-0 size-full object-contain" draggable={false} />}
        {file && node.type === "video" && <video src={file} muted className="absolute inset-0 size-full object-contain" />}
        {file && node.type !== "image" && node.type !== "video" && <span className="absolute inset-0 grid place-items-center text-fg-2">{file.split("%2F").pop()}</span>}
      </div>
      <Status run={run} />
      {selected && !readOnly && <Form node={node} running={run?.status === "running"} />}
    </div>
  );
});

function Status({ run }: { run?: CanvasBoardData["runs"][string] }) {
  const now = useNow(run?.status === "running");
  if (run?.status === "running") {
    const seconds = Math.max(0, Math.round((now - Date.parse(run.at)) / 1000));
    return (
      <div className="flex h-7 items-center gap-1.5 px-2.5 text-fg-2">
        <Spinner className="size-3" />
        Generating · {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
      </div>
    );
  }
  if (run?.status === "failed")
    return (
      <div className="h-7 truncate px-2.5 leading-7 text-danger" title={run.error}>
        {run.error ?? "The last run failed"}
      </div>
    );
  return <div className="h-2" />;
}

/** Under a selected media node: its prompt, model and Run. */
function Form({ node, running }: { node: CanvasNode; running: boolean }) {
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
    <NodeToolbar isVisible position={Position.Bottom} offset={8} className="nodrag nopan">
      <div className="w-[300px] rounded-[10px] bg-surface p-2.5 text-[12.5px] outline -outline-offset-1 outline-hairline">
        <textarea
          className="field h-[72px] w-full resize-none rounded-lg px-2 py-1.5"
          placeholder="What to make"
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          onBlur={() => void save()}
          aria-label="Prompt"
        />
        <div className="mt-2 flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-fg-2">{[model?.id, params?.aspectRatio].filter(Boolean).join(" · ")}</span>
          <Button
            variant="primary"
            size="sm"
            disabled={running || !prompt.trim()}
            onClick={async () => {
              await save();
              await run(node.id);
            }}
          >
            Run
          </Button>
        </div>
      </div>
    </NodeToolbar>
  );
}

const TextNode = memo(function TextNode({ data: { node }, selected }: NodeProps<Shown>) {
  const text = typeof node.data.text === "string" && node.data.text ? node.data.text : typeof node.data.instruction === "string" ? node.data.instruction : "";
  return (
    <div className={`${frame(selected)} size-full overflow-hidden p-2.5 leading-[1.45] whitespace-pre-wrap`}>
      {handles}
      {text || <span className="text-fg-3">Empty text</span>}
    </div>
  );
});

const GroupNode = memo(function GroupNode({ data: { node }, selected }: NodeProps<Shown>) {
  return (
    <div className={`size-full rounded-[12px] bg-fill/40 outline -outline-offset-1 ${selected ? "outline-fg" : "outline-hairline"}`}>
      <span className="absolute -top-5 left-1 text-[12px] text-fg-2">{node.title || (node.data.name as string) || "Group"}</span>
    </div>
  );
});

/** Documents, tables, files, plugin nodes: shown, not edited here yet. */
const OtherNode = memo(function OtherNode({ data: { node }, selected }: NodeProps<Shown>) {
  return (
    <div className={`${frame(selected)} px-2.5 py-2`} style={{ width: WIDTH }}>
      {handles}
      <div className="flex items-center gap-1.5">
        <b className="min-w-0 flex-1 truncate font-medium">{node.title || (typeof node.data.path === "string" ? node.data.path : "Untitled")}</b>
        <span className="text-fg-3">{node.type}</span>
      </div>
      {node.description && <p className="mt-1 line-clamp-3 text-fg-2">{node.description}</p>}
    </div>
  );
});

const NODE_TYPES = { media: MediaNode, text: TextNode, group: GroupNode, other: OtherNode };
