import path from "node:path";
import { defineTool, type ToolDefinition as PiToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AssetCanvasNode, ProjectState, ToolJob } from "../shared/contracts.js";
import { canvasNodeSourceIds, staleCanvasNodes } from "../shared/canvas-chains.js";
import { checkCanvasWorkspace } from "./canvas-check.js";
import { CANVAS_EDIT_SCHEMA, CanvasEditError, canvasEditOps } from "./canvas-edit.js";
import { CanvasError, readCanvasIndex, writeCanvasDocument, type CanvasStore } from "./canvas-workspace.js";
import { applyCanvasOps, CanvasOpError } from "../shared/canvas-core/ops.js";
import { readProjectAssets, registerProjectAsset } from "./project-assets.js";
import { getWorkspaceMedia } from "./workspace.js";

/** Nodes listed for each board when the whole canvas is read. */
const BOARD_LINES = 120;
const excerpt = (text: string, length = 80) => { const line = text.replace(/\s+/g, " ").trim(); return line.length > length ? `${line.slice(0, length - 1)}…` : line; };

/** What a node is about, in a few words. */
function gist(node: AssetCanvasNode, titles: ReadonlyMap<string, string>): string {
  const data = node.data as Record<string, unknown>;
  if (node.type === "text") return excerpt(String(data.text || data.instruction || ""));
  if (node.type === "group") return `group "${String(data.name)}"`;
  if (node.type === "asset") return `${String(data.mediaType)} asset`;
  if (node.type === "file") return String(data.path);
  if (node.type === "document") return `document ${String(data.documentId)}${titles.has(String(data.documentId)) ? ` "${titles.get(String(data.documentId))}"` : ""}`;
  if (node.type === "table") return `table ${String(data.tableId)}${titles.has(String(data.tableId)) ? ` "${titles.get(String(data.tableId))}"` : ""}`;
  if (node.type === "plugin") return String(data.node);
  const model = data.model as { provider: string; id: string } | undefined;
  return [model ? `${model.provider}/${model.id}` : "default model", excerpt(String(data.prompt ?? ""))].filter(Boolean).join(": ");
}

/** The canvas tools: reading it in brief, and editing it with operations instead of writing its files. */
export function createCanvasTools(project: ProjectState, store: CanvasStore): PiToolDefinition[] {
  const workspace = project.workspacePath;
  return [defineTool({
    name: "canvas_read",
    label: "Read Canvas",
    description: "Read the canvas in brief: its boards, documents and tables, and per node its ID, type, title, what it is about, the file it made (its current version), whether it is generating, failed or out of date because something it reads changed, and what it reads. Ends with problems in the canvas files. Pass boardId for all of one board's nodes, and nodeIds for those nodes' full data, before changing them with canvas_edit.",
    parameters: Type.Object({
      boardId: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
      nodeIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { minItems: 1, maxItems: 40, uniqueItems: true, description: "Nodes on boardId, or on the first board, to give in full." })),
    }),
    execute: async (_toolCallId, input, signal) => {
      signal?.throwIfAborted();
      const index = await readCanvasIndex(workspace);
      if (!index) return { content: [{ type: "text", text: "This project has no canvas yet. canvas_edit makes one with the first node it adds, as the media tools do." }], details: {} };
      const boardId = input.boardId ?? (input.nodeIds ? index.boards[0]?.id : undefined);
      if (boardId && !index.boards.some((board) => board.id === boardId)) throw new CanvasError(`The canvas has no board ${boardId}; its boards are ${index.boards.map((board) => board.id).join(", ")}`, 404);
      const [jobs, { assets }] = await Promise.all([store.jobs(project.id), readProjectAssets(workspace)]);
      const titles = new Map([...index.documents.map((document) => [document.id, document.title] as const), ...(index.tables ?? []).map((table) => [table.id, table.title] as const)]);
      const lines: string[] = [];
      for (const entry of index.boards.filter((board) => !boardId || board.id === boardId)) {
        const { board } = await store.board(project.id, entry.id);
        const latest = new Map<string, ToolJob>(), upstream: Record<string, Record<string, string> | undefined> = {};
        for (const job of jobs) {
          const nodeId = job.context?.boardId === entry.id ? job.context.nodeId : undefined;
          if (!nodeId) continue;
          if (!latest.has(nodeId)) latest.set(nodeId, job);
          if (job.status === "succeeded" && !Object.hasOwn(upstream, nodeId)) upstream[nodeId] = job.upstream;
        }
        const markdown = new Map<string, string>();
        for (const node of board.nodes) if (node.type === "document" && !markdown.has(node.data.documentId)) markdown.set(node.data.documentId, (await store.read(project.id, node.data.documentId))?.document.markdown ?? "");
        const stale = staleCanvasNodes(board.nodes, upstream, (documentId) => markdown.get(documentId));
        const listed = input.nodeIds ? board.nodes.filter((node) => input.nodeIds!.includes(node.id)) : boardId ? board.nodes : board.nodes.slice(0, BOARD_LINES);
        lines.push(`Board ${entry.id} "${entry.name}": ${board.nodes.length} nodes`);
        for (const node of listed) {
          const output = (node.data as { assetId?: string }).assetId, job = latest.get(node.id), reads = canvasNodeSourceIds(node);
          lines.push([
            `- ${node.id} ${node.type}`, node.title ? ` "${node.title}"` : "", node.parentId ? ` in ${node.parentId}` : "", `: ${gist(node, titles)}`,
            output ? ` → ${assets[output]?.path ?? `asset ${output} (not recorded)`}` : "",
            job?.status === "running" ? " [generating]" : job?.status === "failed" ? ` [last run failed: ${excerpt(job.error ?? "", 160)}]` : "",
            stale.has(node.id) ? " [out of date]" : "", reads.length ? ` reads ${reads.join(", ")}` : "",
          ].join(""));
          if (input.nodeIds) lines.push(`  ${JSON.stringify(node)}`);
        }
        const missing = input.nodeIds?.filter((nodeId) => !board.nodes.some((node) => node.id === nodeId)) ?? [];
        if (missing.length) lines.push(`Not on this board: ${missing.join(", ")}`);
        else if (listed.length < board.nodes.length && !input.nodeIds) lines.push(`- … ${board.nodes.length - listed.length} more; canvas_read with boardId ${entry.id} lists them all`);
      }
      if (!boardId) {
        if (index.documents.length) lines.push(`Documents: ${index.documents.map((document) => `${document.id} "${document.title}" (canvas/documents/${document.id}.md)`).join("; ")}`);
        if (index.tables?.length) lines.push(`Tables: ${index.tables.map((table) => `${table.id} "${table.title}" (canvas/tables/${table.id}.json)`).join("; ")}`);
      }
      const { issues } = await checkCanvasWorkspace(workspace);
      if (issues.length) lines.push("Problems:", ...issues.map((issue) => `- ${issue.file}: ${issue.message}`));
      return { content: [{ type: "text", text: lines.join("\n") }], details: {} };
    },
  }), defineTool({
    name: "canvas_edit",
    label: "Edit Canvas",
    description: [
      "Change a board with a list of edits, applied together: all of them or, when one fails, none. Makes the canvas when there is none. Returns the IDs of nodes it added.",
      "- add: a node of a type, with the data fields you set; the rest get their defaults, and a node without a position goes beside the others. text: data.text, or data.instruction for a model to write it. image, video, audio, model-3d: data.prompt, data.model {provider,id} and data.params (inspect_media_models lists a model's settings); for background removal, an image node with data.backgroundRemoval true, an empty prompt, one image and a model from list_background_removal_models. animate-3d: data.actionIds and data.params.heightMeters. asset and file: path, a project file. document: data.documentId, or title and markdown for a new document; table: data.tableId; group: title or data.name; plugin: data.node (publisher/name:node), data.params.",
      "- update: title, description, position, width/height (text, document, table and group only), parentId, or data as a JSON Merge Patch (objects merge, null removes a key, lists are replaced).",
      "- remove: a node, with what other nodes read from it and its lines; what was in a removed group stays.",
      "- group: put nodes in a new group sized around them. connect / disconnect: make node `to` read node `from`, as its prompt text, reference image, source model or a plugin input (input).",
      "Edits don't generate: call generate_canvas_media with the node IDs for that, or a media tool, which places its own node.",
    ].join("\n"),
    parameters: Type.Object({
      boardId: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "The board to edit; the first when absent." })),
      edits: CANVAS_EDIT_SCHEMA,
    }),
    execute: async (_toolCallId, input, signal) => {
      signal?.throwIfAborted();
      const boardId = input.boardId ?? (await store.workspace(project.id)).boards[0]?.id;
      if (!boardId) throw new CanvasError("The canvas has no board", 409);
      const media = async (file: string) => {
        const found = await getWorkspaceMedia(workspace, file).catch((cause: unknown) => { throw new CanvasEditError(`${file}: ${cause instanceof Error ? cause.message : String(cause)}`); });
        const { id: assetId } = await registerProjectAsset(workspace, { name: path.basename(found.relativePath), path: found.relativePath });
        return { assetId, mediaType: found.mediaType };
      };
      let added: string[] = [];
      try {
        const { board } = await store.applyOps(project.id, boardId, async (content) => {
          const result = await canvasEditOps(content, input.edits, media);
          // New documents are written only once the operations that show them are known to apply.
          if (result.documents.length) {
            try { applyCanvasOps(content, result.ops); } catch (cause) { throw cause instanceof CanvasOpError ? new CanvasEditError(cause.message) : cause; }
            for (const document of result.documents) await writeCanvasDocument(workspace, document, project.type !== "asset-canvas");
          }
          added = result.added;
          return result.ops;
        });
        const nodes = new Map(board.nodes.map((node) => [node.id, node]));
        const lines = [`Board ${boardId}: ${input.edits.length} edit${input.edits.length === 1 ? "" : "s"} applied.`, ...added.map((nodeId) => `Added ${nodeId} (${nodes.get(nodeId)?.type}${nodes.get(nodeId)?.title ? ` "${nodes.get(nodeId)!.title}"` : ""})`)];
        return { content: [{ type: "text", text: lines.join("\n") }], details: { boardId, added } };
      } catch (cause) {
        if (!(cause instanceof CanvasEditError || cause instanceof CanvasError)) throw cause;
        throw new Error(`No edit was applied: ${cause.message}. Fix that edit and send the whole list again.`);
      }
    },
  })];
}
