// The fake old daemon's canvas tools: canvas_edit and generate_canvas_media writing OhMyGame's canvas files as
// the real daemon does (checked against it by experiments/canvas-smoke.ts), without its layout and validation.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { writePicture } from "../../packages/engine/src/image/cutout.ts";

type Json = Record<string, any>;

export const CANVAS_TOOLS = [
  {
    name: "canvas_edit",
    description: "Change a board with a list of edits, applied together: all of them or, when one fails, none. Makes the canvas when there is none.",
    inputSchema: {
      type: "object",
      required: ["edits"],
      properties: {
        boardId: { type: "string", minLength: 1, maxLength: 100 },
        edits: { type: "array", minItems: 1, maxItems: 200, items: { type: "object", required: ["op"], properties: { op: { enum: ["add", "update", "remove", "group", "connect", "disconnect"] } } } },
      },
      additionalProperties: false,
    },
  },
  {
    name: "generate_canvas_media",
    description: "Generate saved media nodes using their current prompt, configured model and references.",
    inputSchema: {
      type: "object",
      required: ["boardId", "nodeIds"],
      properties: { boardId: { type: "string" }, nodeIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 8 }, regenerate: { type: "boolean" } },
      additionalProperties: false,
    },
  },
];

/** Written as the real daemon writes: a temporary file renamed into place. */
function save(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, file);
}
const load = (file: string): Json => JSON.parse(readFileSync(file, "utf8")) as Json;

function canvas(root: string): { index: Json; board: (id: string) => string } {
  const indexFile = path.join(root, "canvas/index.json");
  if (!existsSync(indexFile)) {
    const id = randomUUID();
    save(indexFile, { version: 1, boards: [{ id, name: "Untitled" }], documents: [] });
    save(path.join(root, `canvas/boards/${id}.json`), { version: 2, viewport: { width: 1280, height: 720 }, nodes: [], edges: [] });
  }
  return { index: load(indexFile), board: (id) => path.join(root, `canvas/boards/${id}.json`) };
}

const DEFAULTS: Record<string, () => Json> = {
  image: () => ({ prompt: "", images: [], model: { provider: "fake", id: "fake-image" }, params: { resolution: "1K", aspectRatio: "1:1" } }),
  text: () => ({ text: "", instruction: "" }),
};

/** RFC 7396: objects merge, null removes, anything else replaces. */
function merge(target: Json, patch: Json): Json {
  const out: Json = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else if (typeof value === "object" && !Array.isArray(value) && typeof out[key] === "object" && out[key] && !Array.isArray(out[key])) out[key] = merge(out[key], value);
    else out[key] = value;
  }
  return out;
}

export function canvasEdit(root: string, args: Json): { text: string; isError?: boolean } {
  const { index, board } = canvas(root);
  const boardId = String(args.boardId ?? index.boards[0].id);
  if (!index.boards.some((entry: Json) => entry.id === boardId)) return { text: `The canvas has no board ${boardId}`, isError: true };
  const file = board(boardId);
  const content = load(file);
  const nodes: Json[] = content.nodes;
  const edges: Json[] = content.edges;
  const added: string[] = [];
  const find = (id: string) => {
    const node = nodes.find((each) => each.id === id);
    if (!node) throw new Error(`The board has no node ${id}`);
    return node;
  };
  try {
    for (const edit of args.edits as Json[]) {
      if (edit.op === "add") {
        const id = edit.id ?? randomUUID();
        const node: Json = { id, type: edit.type, position: edit.position ?? { x: 96 + nodes.length * 400, y: 96 }, data: merge(DEFAULTS[edit.type]?.() ?? {}, edit.data ?? {}) };
        for (const key of ["title", "description", "width", "height", "parentId"]) if (edit[key] !== undefined) node[key] = edit[key];
        nodes.push(node);
        added.push(id);
      } else if (edit.op === "update") {
        const node = find(edit.id);
        for (const key of ["title", "description", "position", "width", "height", "parentId"])
          if (edit[key] === null) delete node[key];
          else if (edit[key] !== undefined) node[key] = edit[key];
        if (edit.data) node.data = merge(node.data, edit.data);
      } else if (edit.op === "remove") {
        nodes.splice(nodes.indexOf(find(edit.id)), 1);
        for (let at = edges.length - 1; at >= 0; at--) if (edges[at]!.source === edit.id || edges[at]!.target === edit.id) edges.splice(at, 1);
      } else if (edit.op === "connect") {
        find(edit.from);
        const target = find(edit.to);
        if (!edges.some((each) => each.source === edit.from && each.target === edit.to)) edges.push({ id: randomUUID(), source: edit.from, target: edit.to });
        if (target.type === "image") target.data.images = [...(target.data.images ?? []), { type: "node", nodeId: edit.from }];
      } else if (edit.op === "disconnect") {
        const target = find(edit.to);
        for (let at = edges.length - 1; at >= 0; at--) if (edges[at]!.source === edit.from && edges[at]!.target === edit.to) edges.splice(at, 1);
        if (Array.isArray(target.data.images)) target.data.images = target.data.images.filter((reference: Json) => reference.nodeId !== edit.from);
      } else throw new Error(`The fake doesn't do ${edit.op}`);
    }
  } catch (cause) {
    return { text: `No edit was applied: ${(cause as Error).message}. Fix that edit and send the whole list again.`, isError: true };
  }
  save(file, content);
  const count = (args.edits as Json[]).length;
  return { text: [`Board ${boardId}: ${count} edit${count === 1 ? "" : "s"} applied.`, ...added.map((id) => `Added ${id}`)].join("\n") };
}

/** What the fake "generates" for a node: a 32×32 square of a color from its prompt. */
function picture(prompt: string) {
  const data = new Uint8Array(32 * 32 * 4);
  const hue = [...prompt].reduce((sum, character) => sum + character.charCodeAt(0), 0);
  const color = [hue % 200, (hue * 7) % 200, (hue * 13) % 200, 255];
  for (let pixel = 0; pixel < 32 * 32; pixel++) data.set(color, pixel * 4);
  return { width: 32, height: 32, data };
}

/** Runs the nodes like the real tool: a job file each, running, then the picture, its registry entry and the node's assetId. */
export async function generateCanvasMedia(root: string, args: Json): Promise<{ text: string; isError?: boolean }> {
  const file = path.join(root, `canvas/boards/${String(args.boardId)}.json`);
  if (!existsSync(file)) return { text: `The canvas has no board ${String(args.boardId)}`, isError: true };
  const nodes = (args.nodeIds as string[]).map((id) => (load(file).nodes as Json[]).find((node) => node.id === id));
  if (nodes.some((node) => !node)) return { text: "No such node", isError: true };
  const said: string[] = [];
  await Promise.all(
    nodes.map(async (node) => {
      const prompt = String(node!.data.prompt ?? "");
      const job = { id: randomUUID(), toolId: "generate-image", createdAt: new Date().toISOString(), status: "running", title: prompt.slice(0, 200), context: { projectId: "fake", boardId: args.boardId, nodeId: node!.id } };
      const jobFile = path.join(root, `.ohmygame/jobs/${job.id}.json`);
      save(jobFile, job);
      await new Promise((resolve) => setTimeout(resolve, Number(/slow(\d+)/.exec(prompt)?.[1] ?? 300)));
      if (!prompt.trim() || prompt.includes("fail")) {
        save(jobFile, { ...job, status: "failed", error: prompt.trim() ? "The provider refused the prompt" : "The node has no prompt" });
        said.push(`${node!.id}: failed`);
        return;
      }
      const name = `${prompt.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/-$/, "")}.png`;
      mkdirSync(path.join(root, ".ohmygame/media/generated"), { recursive: true });
      await writePicture(path.join(root, ".ohmygame/media/generated", name), picture(prompt));
      const assetId = randomUUID();
      const registryFile = path.join(root, ".ohmygame/assets.json");
      const registry = existsSync(registryFile) ? load(registryFile) : { version: 2, assets: {} };
      registry.assets[assetId] = { name, path: `.ohmygame/media/generated/${name}`, origin: "generated", prompt };
      save(registryFile, registry);
      const content = load(file);
      const current = (content.nodes as Json[]).find((each) => each.id === node!.id);
      if (current) current.data.assetId = assetId;
      save(file, content);
      save(jobFile, { ...job, status: "succeeded", run: { files: [{ assetId, path: `.ohmygame/media/generated/${name}` }] } });
      said.push(`${node!.id}: .ohmygame/media/generated/${name}`);
    }),
  );
  return { text: `Generated:\n${said.join("\n")}` };
}
