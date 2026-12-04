import { mediaJobNotice, migratedMediaBoard, type MediaMigrationState } from "./media-model-migration.js";
import { Compile } from "typebox/schema";
import { canvasChainHasCycle, canvasChainTextStep, canvasDownstream, canvasNodeSourceIds, canvasUpstreamKeys } from "../shared/canvas-chains.js";
import { tableValidator, layoutValidator } from "../shared/canvas-validators.js";
import { CANVAS_TABLE_SCHEMA, createCanvasTable, isCanvasTable, canvasTablePath, type CanvasTable, type CanvasTableDetail } from "../shared/canvas-table.js";
import { createHash, randomUUID } from "node:crypto";
import { applyCanvasNodeLayout, canvasNodeLayout, contentNodeSizeIssue, isResizableCanvasNodeType } from "../shared/canvas-node-layout.js";
import { lstat, readdir, readFile, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import type { AssetCanvasNode, AssetCanvasNodeLayout, AssetCanvasReference, ModelRef, ProjectState, RunToolRequest, ToolJob, ToolId } from "../shared/contracts.js";
import { createCanvasBoard, fitCanvasLayout, isCanvasBoard, isCanvasIndex, CANVAS_INDEX_SCHEMA, CANVAS_BOARD_SCHEMA, CANVAS_LAYOUT_SCHEMA, type CanvasBoard, type CanvasBoardDetail, type CanvasNodeVersion, type CanvasOpsEvent, type CanvasWorkspaceDetail, type CanvasWorkspaceIndex } from "../shared/canvas-workspace.js";
import { canvasNodeAssetIds } from "../shared/canvas-assets.js";
import { migrateLegacyAudioNodes } from "../shared/audio-legacy.js";
import { migrateNodeParams } from "../shared/canvas-node-params.js";
import { migratePresetFields, migrateTemplateFields, presetLinkedNodeIds, textNodeText } from "../shared/canvas-preset-fields.js";
import { createAssetCanvasDocument, resolveAssetCanvasAssetId, validateAssetCanvasDocument } from "../shared/asset-canvas.js";
import { getWorkspaceMedia } from "./workspace.js";
import { createCanvasDocument, canvasDocumentPath, type CanvasDocumentDetail, type CanvasMarkdownDocument } from "../shared/canvas-document.js";
import { isCanvasDocument } from "../shared/canvas-document-schema.js";
import type { ProjectManager } from "./projects.js";
import { GenerationShutdown } from "./media-task-journal.js";
import type { ToolRunner } from "./tools.js";
import { CanvasError, canvasPath, parseCanvasJson, readCanvasFile, writeCanvasFile as writeAtomic, writeCanvasJson as writeJson } from "./canvas-files.js";
import { addCanvasAsset, canvasAssetCatalog, inspectCanvasAssets, requireCanvasAssets } from "./canvas-assets.js";
import { mediaRequest, nodeRecipe, saveGeneratedMedia, type CanvasTarget, type MediaNode, type MediaNodeData, type MediaNodeSettings, type MediaNodeType } from "./media-generation.js";
import { readProjectAssets, registerProjectAsset } from "./project-assets.js";
import { pruneMediaJobs, readMediaJobs, writeMediaJob, type StoredJob } from "./media-jobs.js";
import { sameJson } from "../shared/same-json.js";
import { applyCanvasOps, CanvasOpError, type CanvasBoardContent, type CanvasOp } from "../shared/canvas-core/ops.js";
import { canvasViewStorage, readCanvasView, saveCanvasView, type CanvasView } from "./canvas-views.js";
import type { ProjectWrites } from "./project-writes.js";
export { CanvasError } from "./canvas-files.js";

const boardFileValidator = Compile(CANVAS_BOARD_SCHEMA);
const locks = new Map<string, Promise<unknown>>();
export function withCanvasLock<T>(workspace: string, operation: () => Promise<T>): Promise<T> {
  const result = (locks.get(workspace) ?? Promise.resolve()).catch(() => {}).then(operation);
  locks.set(workspace, result);
  void result.finally(() => { if (locks.get(workspace) === result) locks.delete(workspace); }).catch(() => {});
  return result;
}
const validId = (id: string) => { if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new CanvasError("Invalid canvas ID"); return id; };
/** A canvas file's revision, as the editor and the agent compare it. */
export const revision = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
const PARAMS_INSTRUCTIONS = "- A generation or text node keeps what it asks its model for in data.params: the settings of its kind, such as an image node's resolution and aspectRatio, beside any its model declares (inspect_media_models lists them).";
const BACKGROUND_REMOVAL_INSTRUCTIONS = "- For background removal, use an image node with data.backgroundRemoval:true, an empty prompt, exactly one image reference, and a model from list_background_removal_models. Keep its required data.params resolution and aspectRatio; processing ignores them and preserves source dimensions and colors. Do not add a promptSource or image preset. Generate through generate_canvas_media for shared, resumable jobs. This is separate from prompted AI redraw cutout.";
const MODEL_3D_INSTRUCTIONS = "- A model-3d node makes a GLB. data.operation is image (from data.images), text (from the prompt), retexture or remesh (of data.source, a model). Its data.params targetPolycount, texture and pbr must fit the model; inspect_media_models with media 3d gives its range. An animate-3d node rigs data.source, a model-3d node or GLB asset, and bakes the moves in data.actionIds; they belong to the provider and rig version, and inspect_media_models with media animation lists them.";
const CANVAS_TOOLS = "These files are the project's Design and Asset Canvas. Read the canvas with canvas_read and change boards with canvas_edit, which fill in IDs, defaults and layout, keep references whole and check each change; the editor shows it at once. Don't write board files by hand.";
const BOARD_FILE_ROW = "| boards/<id>.json | Node IDs, positions, text/document/table/group sizes, optional titles/descriptions, content and references; a node without a position is placed automatically |";
// compat: since beta.5.13, remove from beta.7 and 2027-01-05. Generated lines from before boards held their own layout
// and nodes their settings in data.params. Only these lines are replaced, so whatever else a project added to its
// AGENTS.md or README.md stays.
const LEGACY_LINES: readonly (readonly [string, string])[] = [
  ["- For background removal, use an image node with data.backgroundRemoval:true, an empty prompt, exactly one image reference, and a model from list_background_removal_models. Keep required resolution/aspectRatio fields for file compatibility; processing ignores them and preserves source dimensions and colors. Do not add a promptSource or image preset. Generate through generate_canvas_media for shared, resumable jobs. This is separate from prompted AI redraw cutout.\n", `${PARAMS_INSTRUCTIONS}\n${BACKGROUND_REMOVAL_INSTRUCTIONS}\n`],
  ["- A model-3d node makes a GLB. data.operation is image (from data.images), text (from the prompt), retexture or remesh (of data.source, a model). targetPolycount, texture and pbr must fit the model; inspect_media_models with media 3d gives its range. An animate-3d node rigs data.source, a model-3d node or GLB asset, and bakes the moves in data.actionIds; they belong to the provider and rig version, and inspect_media_models with media animation lists them.\n", `${MODEL_3D_INSTRUCTIONS}\n`],
  ["- editor/<board-id>.json stores positions, zoom, and width/height for text, document, table, and group nodes only; media and generation nodes size to their content. fitView requests a one-time fit when a remixed board is first opened; the editor clears it after saving the new viewport. New nodes are placed automatically; layout edits are only needed when the user asks to arrange the canvas.\n", ""],
  ["- Group nodes have data.name and a required width/height in editor layout. A node may have parentId pointing at a group; its position is relative to that group. Parents must exist and cannot form cycles. Removing a group in the editor removes its descendants; ungrouping preserves them.\n", ""],
  ["| boards/<id>.json | Node IDs, optional titles/descriptions, content and references |\n", `${BOARD_FILE_ROW}\n`],
  ["| editor/<id>.json | Positions, text/document/table node dimensions and canvas viewport; missing node positions are filled automatically |\n", ""],
  // compat: since beta.5.14, remove from beta.7 and 2027-01-05. Lines that taught writing the files, and their layout and groups, before canvas_read and canvas_edit.
  ["Canvas files are the source of truth in both Design and Asset Canvas. Use normal read, edit, and write tools to create and change boards, nodes, documents, and references.\n", `${CANVAS_TOOLS}\n`],
  ["- Read README.md and schemas/ before changing a contract. Run canvas_check after editing.\n", ""],
  ["- Each node in boards/<id>.json has its position, and text, document, table and group nodes also their width/height; media and generation nodes size to their content. A node without a position is placed beside the others, so set positions only when the user asks to arrange the canvas.\n", ""],
  ["- Group nodes have data.name and a required width/height. A node may have parentId pointing at a group; its position is relative to that group. Parents must exist and cannot form cycles. Removing a group in the editor removes its descendants; ungrouping preserves them.\n", ""],
];
const CANVAS_INSTRUCTIONS = `# Canvas workspace

${CANVAS_TOOLS}

- index.json lists boards, documents, optional tables, and the main document. Documents are Markdown in documents/<id>.md: read and edit their bodies as files, and add a new one with canvas_edit. Tables are tables/<id>.json; keep row/column IDs stable and match cells to their column types.
- Give nodes meaningful titles. Descriptions explain their intended role; do not describe unseen image pixels as verified facts.
- For game work, identify reference mockups and production assets in node titles/descriptions. Record production assets' intended gameplay use in the design document; reference mockups do not fulfill those requirements.
- Read actual image files with read when judging their appearance. A name, description, or generation prompt is not proof of what the image shows.
${PARAMS_INSTRUCTIONS}
${BACKGROUND_REMOVAL_INSTRUCTIONS}
- Resume a failed or cancelled media task through its saved job's Retry action. Calling generate_canvas_media again for a failed node creates new work, so do not use a new call to replace an uncertain paid task. Ordinary image recovery requires a provider that explicitly supports it.
- An audio node makes speech, sound effects or music; its model decides which. A model whose capabilities set readsText speaks the prompt word for word, and one that sets requiresVoice needs a voiceId from its provider's voice list; the others follow the prompt as a description. Options a model doesn't advertise are ignored. Generation metadata is saved beside the audio. Keep provider-specific credentials out of canvas files; select models by provider/id and only use options advertised by that model's capabilities.
${MODEL_3D_INSTRUCTIONS}
- A file node points at any other project file by its project-relative path (data.path), such as a source file, font, archive or editor project; with directory: true it points at a folder whose structure matters, such as an asset pack. Files and folders imported on the canvas live under .ohmygame/media/files/. Read them in place; to use one in the game, copy it into the game's own files as with any media. Update the path if you move them.
- Do not trigger generation merely by editing a prompt or adding a reference. A game-creation request includes its needed media unless the user narrows the scope. Use generate_canvas_media with the boardId and nodeIds to generate nodes you added or changed; it uses the node settings and shared generation history. The media tools, such as generate_image, place their own node instead, or make a new version of the nodeId they are given.
- A plugin node (type "plugin") runs a project plugin's code: data.node names it as publisher/name:node, data.params holds its settings, data.inputs maps each input ID to node or asset references, and its output is data.assetId or data.text. Keep data.node as it is, and generate it with generate_canvas_media like other generation nodes.
- An editor-context block identifies the current board and selected nodes. Read them before changing them, and preserve other user changes.
`;
const CANVAS_README = `# Canvas workspace

The canvas edits ordinary project files. Documents are Markdown, and media files are ordinary project files: OhMyGame keeps the media it generates or copies in under .ohmygame/media/. Other files imported on the canvas are kept beside that media, under files/, and shown as file nodes.

| File | Content |
| --- | --- |
| index.json | Board IDs/names, document and table IDs/titles, and mainDocumentId |
${BOARD_FILE_ROW}
| documents/<id>.md | Canonical document body |
| tables/<id>.json | Typed columns and rows with stable IDs; cells keyed by column ID |
| schemas/ | Exact persisted file contracts |

Read AGENTS.md for editing conventions. Asset IDs and their project-relative paths are recorded in .ohmygame/assets.json; Markdown image links are relative to the document file. Node IDs need only be unique within their board; asset, document and table IDs are shared across the canvas workspace.
`;
export async function ensureCanvasContract(workspace: string, replaceReadme = false): Promise<void> {
  for (const [name, value] of [["index", CANVAS_INDEX_SCHEMA], ["board", CANVAS_BOARD_SCHEMA], ["table", CANVAS_TABLE_SCHEMA]] as const) {
    const file = `schemas/${name}.schema.json`, text = `${JSON.stringify(value, null, 2)}\n`;
    if (await readCanvasFile(workspace, file) !== text) await writeAtomic(workspace, file, text);
  }
  // compat: since beta.5.13, remove from beta.7 and 2027-01-05. The layout files it described are gone.
  await removeCanvasFile(workspace, "schemas/layout.schema.json");
  for (const [name, text] of [["AGENTS.md", CANVAS_INSTRUCTIONS], ["README.md", CANVAS_README]] as const) {
    const current = await readCanvasFile(workspace, name);
    if ((replaceReadme && name === "README.md") || current === undefined) { await writeAtomic(workspace, name, text); continue; }
    const upgraded = LEGACY_LINES.reduce((value, [before, after]) => value.replace(before, after), current);
    if (upgraded !== current) await writeAtomic(workspace, name, upgraded);
  }
}
export async function readCanvasIndex(workspace: string): Promise<CanvasWorkspaceIndex | undefined> {
  const text = await readCanvasFile(workspace, "index.json", 512_000);
  if (text === undefined) return undefined;
  const value = parseCanvasJson<CanvasWorkspaceIndex>(text, "index.json", CANVAS_INDEX_SCHEMA);
  if (!isCanvasIndex(value)) throw new CanvasError("canvas/index.json: duplicate IDs or unknown mainDocumentId");
  return value;
}
async function present(file: string): Promise<boolean> {
  try { await lstat(file); return true; }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false; throw cause; }
}
async function ensureCanvasIndex(workspace: string): Promise<CanvasWorkspaceIndex> {
  const current = await readCanvasIndex(workspace);
  if (current) return current;
  // compat: since beta.5.6, remove from beta.7 and 2026-12-11. A message for the canvas format from before
  // beta.2, whose migration script went in beta.5.6: a Design in design/, or an Asset Canvas in canvas.json.
  for (const legacy of [["design", "index.json"], ["editor", "layout.json"]]) {
    if (legacy[0] === "editor" && !(await present(path.join(workspace, "canvas.json")))) continue;
    if (!(await present(path.join(workspace, ...legacy)))) continue;
    throw new CanvasError("This project's Canvas is in the format from before beta.2 (design/ or canvas.json), which this version doesn't open. Its files are unchanged. To move them to canvas/, stop OhMyGame and run scripts/migrate-canvas-workspaces.ts from the source of OhMyGame v0.0.0-beta.5.5 against its data directory.", 409);
  }
  try {
    await lstat(path.join(workspace, "canvas"));
    throw new CanvasError("The canvas directory is missing index.json. Restore its index before opening it.", 409);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
  }
  const board = createCanvasBoard();
  const index: CanvasWorkspaceIndex = { version: 1, boards: [{ id: board.id, name: "Untitled" }], documents: [] };
  await writeCanvasBoard(workspace, board);
  await ensureCanvasContract(workspace);
  await writeJson(workspace, "index.json", index);
  return index;
}
export async function readCanvasDocument(workspace: string, documentId?: string): Promise<CanvasDocumentDetail | undefined> {
  const index = await readCanvasIndex(workspace), id = documentId ?? index?.mainDocumentId;
  if (!id) return undefined;
  const entry = index?.documents.find((document) => document.id === validId(id));
  if (!entry) return undefined;
  return readDocumentEntry(workspace, entry);
}
async function readDocumentEntry(workspace: string, entry: CanvasWorkspaceIndex["documents"][number]): Promise<CanvasDocumentDetail> {
  const markdown = await readFile(await canvasPath(workspace, `documents/${entry.id}.md`), "utf8");
  if (Buffer.byteLength(markdown) > 2 * 1024 * 1024) throw new CanvasError("Canvas document is too large");
  const document = { ...entry, markdown };
  return { document, revision: revision(document) };
}
export function readCanvasDocuments(workspace: string, index: CanvasWorkspaceIndex): Promise<CanvasDocumentDetail[]> {
  return Promise.all(index.documents.map((entry) => readDocumentEntry(workspace, entry)));
}
export async function writeCanvasDocument(workspace: string, document: CanvasMarkdownDocument, selectMain = true): Promise<CanvasDocumentDetail> {
  if (!isCanvasDocument(document) || Buffer.byteLength(document.markdown) > 2 * 1024 * 1024) throw new CanvasError("Invalid or oversized canvas document");
  const index = await ensureCanvasIndex(workspace);
  const entry = index.documents.find((entry) => entry.id === document.id);
  if (!entry && index.documents.length >= 200) throw new CanvasError("The workspace supports up to 200 documents");
  await writeAtomic(workspace, `documents/${validId(document.id)}.md`, document.markdown);
  if (entry) entry.title = document.title;
  else index.documents.push({ id: document.id, title: document.title });
  if (selectMain) index.mainDocumentId ??= document.id;
  await writeJson(workspace, "index.json", index);
  return { document, revision: revision(document) };
}
export async function readCanvasTable(workspace: string, tableId: string): Promise<CanvasTableDetail | undefined> {
  validId(tableId);
  if (!(await readCanvasIndex(workspace))?.tables?.some((table) => table.id === tableId)) return undefined;
  return readTableFile(workspace, tableId);
}
async function readTableFile(workspace: string, tableId: string): Promise<CanvasTableDetail> {
  const file = `tables/${tableId}.json`, text = await readCanvasFile(workspace, file, 4 * 1024 * 1024);
  if (text === undefined) throw new CanvasError(`canvas/${file}: table file is missing`, 409);
  const table = parseCanvasJson<CanvasTable>(text, file, CANVAS_TABLE_SCHEMA, tableValidator);
  if (!isCanvasTable(table) || table.id !== tableId) throw new CanvasError(`canvas/${file}: invalid table IDs or cell types`);
  return { table, revision: revision(text) };
}
async function writeCanvasTable(workspace: string, table: CanvasTable): Promise<CanvasTableDetail> {
  if (!isCanvasTable(table)) throw new CanvasError("Invalid canvas table");
  const text = `${JSON.stringify(table, null, 2)}\n`;
  if (Buffer.byteLength(text) > 4 * 1024 * 1024) throw new CanvasError("Canvas table is too large");
  const index = await ensureCanvasIndex(workspace);
  const tables = index.tables ??= [];
  const entry = tables.find((entry) => entry.id === table.id);
  if (!entry && tables.length >= 200) throw new CanvasError("The workspace supports up to 200 tables");
  await writeAtomic(workspace, `tables/${validId(table.id)}.json`, text);
  if (entry) entry.title = table.title;
  else tables.push({ id: table.id, title: table.title });
  await writeJson(workspace, "index.json", index);
  return { table, revision: revision(text) };
}
export async function readCanvasBoard(workspace: string, id: string): Promise<CanvasBoardDetail | undefined> {
  return (await inspectCanvasBoard(workspace, id))?.detail;
}
/** Reads a board and lists tolerated problems in it that canvas_check reports but the editor ignores. */
export async function inspectCanvasBoard(workspace: string, id: string): Promise<InspectedBoard | undefined> {
  const name = `boards/${validId(id)}.json`, text = await readCanvasFile(workspace, name);
  if (text === undefined) return undefined;
  return inspectCanvasBoardText(workspace, id, text);
}
type InspectedBoard = {
  detail: CanvasBoardDetail; issues: string[];
  /** The view a version 1 board kept in its layout file, which this computer now keeps. */
  legacyView?: Pick<CanvasBoard["editorLayout"], "viewport" | "fitView">;
};
// compat: since beta.5.13, remove from beta.7 and 2027-01-05. Version 1 kept positions, sizes and the view in editor/<id>.json.
const legacyLayoutName = (id: string) => `editor/${validId(id)}.json`;
/**
 * Asks each version 1 board copied in from elsewhere, such as an example, to fit its nodes when it first
 * opens here: its layout file holds the view of the screen it was made on, which may hide the board on this one.
 * A layout file that can't be read is left as it is.
 */
export async function fitCopiedCanvasViews(workspace: string): Promise<void> {
  let names: string[];
  try { names = await readdir(path.dirname(await canvasPath(workspace, "editor/x.json"))); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return; throw cause; }
  for (const name of names) {
    if (!/^[a-zA-Z0-9_-]+\.json$/.test(name)) continue;
    let layout: unknown;
    try {
      const text = await readCanvasFile(workspace, `editor/${name}`);
      layout = text === undefined ? undefined : JSON.parse(text);
    } catch { continue; }
    if (!layout || typeof layout !== "object" || Array.isArray(layout) || (layout as { fitView?: unknown }).fitView === true) continue;
    await writeJson(workspace, `editor/${name}`, { ...layout, fitView: true });
  }
}
/** Removes a file Design no longer writes, and its folder once that is empty. */
async function removeCanvasFile(workspace: string, name: string): Promise<void> {
  let file: string;
  try { file = await canvasPath(workspace, name); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return; throw cause; }
  await rm(file, { force: true });
  await rmdir(path.dirname(file)).catch(() => undefined);
}
/**
 * Writes a version 1 board as one file, keeping the view its layout file held on this computer unless it was
 * waiting to be fitted. Callers hold the canvas lock.
 */
async function migrateLegacyBoard(workspace: string, storage: string, { detail, legacyView }: InspectedBoard): Promise<CanvasBoardDetail> {
  if (!legacyView) return detail;
  const { id } = detail.board;
  if (!legacyView.fitView && !(await readCanvasView(storage, id))) await saveCanvasView(storage, id, legacyView.viewport);
  // An agent may have changed either file since they were read.
  if ((await inspectCanvasBoard(workspace, id))?.detail.revision !== detail.revision) throw new CanvasError("The board changed while it was being updated. Open it again.", 409);
  const written = await writeCanvasBoard(workspace, detail.board);
  await removeCanvasFile(workspace, legacyLayoutName(id));
  return written;
}
function withLegacyLayout(value: unknown, layout: CanvasBoard["editorLayout"]): unknown {
  const board = value as { version?: unknown; nodes?: unknown };
  if (board?.version !== 1 || !Array.isArray(board.nodes) || !board.nodes.every((node) => typeof node?.id === "string")) return value;
  const fitted = fitCanvasLayout(board.nodes as AssetCanvasNode[], layout);
  return { ...board, version: 2, nodes: (board.nodes as AssetCanvasNode[]).map((node) => placedNode(node, fitted.nodes[node.id]!)) };
}
/** A node with its place and size written after its type, where a reader of the file looks for them. */
function placedNode(node: AssetCanvasNode, { x, y, width, height }: AssetCanvasNodeLayout): AssetCanvasNode {
  const { id, type, position: _position, width: _width, height: _height, ...rest } = node;
  return { id, type, position: { x, y }, ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}), ...rest } as AssetCanvasNode;
}
async function inspectCanvasBoardText(workspace: string, id: string, text: string): Promise<InspectedBoard> {
  const name = `boards/${validId(id)}.json`;
  let legacyAudio: string[] = [], legacyParams: string[] = [], legacyPresets: string[] = [], bakedLinks: string[] = [], legacyTemplates: string[] = [];
  const documents = await presetLinkedDocuments(workspace, text);
  // Only a version 1 board reads it, so a leftover beside a version 2 board can't stop it opening.
  const layoutFile = await readCanvasFile(workspace, legacyLayoutName(id)).then((text) => ({ text }), (error: unknown) => ({ error, text: undefined }));
  const layoutText = layoutFile.text;
  let legacy: CanvasBoard["editorLayout"] | undefined;
  const raw = parseCanvasJson<Omit<CanvasBoard, "editorLayout">>(text, name, CANVAS_BOARD_SCHEMA, boardFileValidator, (value) => {
    if ((value as { version?: unknown })?.version === 1) {
      if ("error" in layoutFile) throw layoutFile.error;
      legacy = layoutText === undefined ? createAssetCanvasDocument().editorLayout : parseCanvasJson<CanvasBoard["editorLayout"]>(layoutText, legacyLayoutName(id), CANVAS_LAYOUT_SCHEMA, layoutValidator);
      value = withLegacyLayout(value, legacy);
    }
    const audio = migrateLegacyAudioNodes(value), settings = migrateNodeParams(audio.value);
    const nodeText = textNodeText(settings.value), presets = migratePresetFields(settings.value, (nodeId) => nodeText(nodeId) ?? documents.get(nodeId));
    legacyAudio = audio.migrated;
    legacyParams = settings.migrated.filter((nodeId) => !legacyAudio.includes(nodeId));
    const templates = migrateTemplateFields(presets.value);
    legacyPresets = presets.migrated; bakedLinks = presets.baked; legacyTemplates = templates.migrated;
    return templates.value;
  });
  const placed = fitCanvasLayout(raw.nodes, { ...createAssetCanvasDocument().editorLayout, nodes: Object.fromEntries(raw.nodes.flatMap((node) => node.position ? [[node.id, node.position]] : [])) });
  const editorLayout = { ...placed, nodes: Object.fromEntries(raw.nodes.map((node) => [node.id, canvasNodeLayout({ ...node, position: placed.nodes[node.id]! })])) };
  const issues = legacyAudio.map((nodeId) => `Node ${nodeId}: saved in an older audio shape. It opens as type "audio" with its text in prompt, without audioReferences, audioReferenceSerial or subtitles, and with any legacy Seed Audio reference moved to its current provider. Save it that way.`)
    .concat(legacyParams.map((nodeId) => `Node ${nodeId}: settings saved at the top of data. They open in data.params; save them there.`))
    .concat(legacyPresets.map((nodeId) => `Node ${nodeId}: saved with preset settings. It opens with them written into its prompt${bakedLinks.includes(nodeId) ? ", which now also holds the text it linked to, and without promptSource" : ""}; save it that way.`))
    .concat(legacyTemplates.map((nodeId) => `Node ${nodeId}: saved with fields from an Asset preset or Home template (sourceInput, exampleImage, quickReskinMode, pixelStyle, a guide instruction or examplePrompt). It opens as an ordinary node without them; a filled upload slot opens as an asset node, an empty one as an empty text note, and nodes that read an empty slot no longer reference it. Save it that way.`));
  for (const node of raw.nodes) {
    const { width, height, ...position } = editorLayout.nodes[node.id]!;
    if (isResizableCanvasNodeType(node.type) || (width === undefined && height === undefined)) continue;
    // Older edits could size content-sized nodes; ignore the size so those boards still open.
    editorLayout.nodes[node.id] = position;
    issues.push(contentNodeSizeIssue(node));
  }
  const board = { ...raw, editorLayout, nodes: raw.nodes.map((node) => placedNode(node, editorLayout.nodes[node.id]!)) };
  // The file schemas were checked above; validate cross-node rules once.
  try { validateAssetCanvasDocument(board); }
  catch (cause) { throw new CanvasError(`canvas/${name}: ${cause instanceof Error ? cause.message : String(cause)}`); }
  if (board.id !== id) throw new CanvasError(`canvas/${name}: board ID does not match its file name`);
  // A preset's prompt took in the documents it linked to, so the board reads as changed when they change.
  const parts = [text, legacy ? layoutText ?? "" : ""];
  return { detail: { board, revision: revision(documents.size ? [...parts, [...documents]] : parts) }, issues, ...(legacy ? { legacyView: { viewport: legacy.viewport, fitView: legacy.fitView } } : {}) };
}
// compat: since beta.5.13, remove from beta.7 and 2027-01-05. The documents preset nodes read their prompt from,
// which their migrated prompt takes in.
async function presetLinkedDocuments(workspace: string, text: string): Promise<Map<string, string>> {
  const documents = new Map<string, string>();
  if (!text.includes('"presetId"')) return documents;
  let value: { nodes?: Array<{ id?: unknown; type?: unknown; data?: { documentId?: unknown } }> };
  try { value = JSON.parse(text); } catch { return documents; }
  const read = new Map<string, Promise<string | undefined>>();
  for (const nodeId of new Set(presetLinkedNodeIds(value))) {
    const node = value.nodes?.find((candidate) => candidate.id === nodeId);
    const documentId = node?.type === "document" ? node.data?.documentId : undefined;
    if (typeof documentId !== "string") continue;
    if (!read.has(documentId)) read.set(documentId, readCanvasDocument(workspace, documentId).then((detail) => detail?.document.markdown, () => undefined));
    const markdown = await read.get(documentId)!;
    if (markdown !== undefined) documents.set(nodeId, markdown);
  }
  return documents;
}
/** A board as its file stores it: each node with its place, without the view. */
function canvasBoardContent({ editorLayout, ...content }: CanvasBoard): CanvasBoardContent {
  return { ...content, nodes: content.nodes.map((node) => placedNode(node, editorLayout.nodes[node.id]!)) };
}
async function writeCanvasBoard(workspace: string, board: CanvasBoard): Promise<CanvasBoardDetail> {
  if (!isCanvasBoard(board)) throw new CanvasError("Invalid canvas board");
  const text = `${JSON.stringify(canvasBoardContent(board), null, 2)}\n`;
  if (Buffer.byteLength(text) > 4 * 1024 * 1024) throw new CanvasError("Canvas board is too large");
  await writeAtomic(workspace, `boards/${validId(board.id)}.json`, text);
  return (await readCanvasBoard(workspace, board.id))!;
}
const documentLink = (file: string) => `../../${file.split("/").map(encodeURIComponent).join("/")}`;

/** Points the documents' links to a file or folder renamed from `from` to `to`. */
export async function renameCanvasDocumentLinks(workspace: string, from: string, to: string): Promise<void> {
  await withCanvasLock(workspace, async () => {
    const index = await readCanvasIndex(workspace);
    for (const detail of index ? await readCanvasDocuments(workspace, index) : []) {
      const markdown = detail.document.markdown
        .replaceAll(`](${documentLink(from)})`, `](${documentLink(to)})`)
        .replaceAll(`](${documentLink(from)}/`, `](${documentLink(to)}/`);
      if (markdown !== detail.document.markdown) await writeAtomic(workspace, `documents/${detail.document.id}.md`, markdown);
    }
  });
}

/** Takes assets off the boards and their pictures out of the documents; their records are the project's to forget. */
export async function removeCanvasAssetReferences(workspace: string, storage: string, assetIds: string | readonly string[]): Promise<void> {
  const ids = new Set(typeof assetIds === "string" ? [assetIds] : assetIds);
  if (!ids.size) return;
  const { assets } = await readProjectAssets(workspace);
  await withCanvasLock(workspace, async () => {
    const index = await readCanvasIndex(workspace);
    const boards = await Promise.all((index?.boards ?? []).map(async (entry) => {
      const inspected = await inspectCanvasBoard(workspace, entry.id);
      if (!inspected) throw new CanvasError("Canvas board data is missing", 409);
      return inspected;
    }));
    const removedLinks = new Set([...ids].flatMap((assetId) => assets[assetId] ? [documentLink(assets[assetId]!.path)] : []));
    if (index && removedLinks.size) {
      const removedImages = new RegExp(`!\\[[^\\]\\n]*\\]\\((?:${[...removedLinks].map((link) => link.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\)`, "g");
      for (const detail of await readCanvasDocuments(workspace, index)) {
        const markdown = detail.document.markdown.replace(removedImages, "");
        if (markdown !== detail.document.markdown) await writeAtomic(workspace, `documents/${detail.document.id}.md`, markdown);
      }
    }
    for (const inspected of boards) {
      if (!canvasNodeAssetIds(inspected.detail.board.nodes).some((assetId) => ids.has(assetId))) continue;
      // compat: since beta.5.13, remove from beta.7 and 2027-01-05. Keep a version 1 board's view before changing it.
      const detail = await migrateLegacyBoard(workspace, storage, inspected);
      const removed = new Set(detail.board.nodes.filter((node) => node.type === "asset" && ids.has(node.data.assetId)).map((node) => node.id));
      detail.board.nodes = detail.board.nodes.filter((node) => !removed.has(node.id)).map((node) => {
        const data = { ...node.data };
        if ("assetId" in data && data.assetId && ids.has(data.assetId)) delete data.assetId;
        if ("images" in data) data.images = data.images.filter((reference) => reference.type === "library" ? !ids.has(reference.assetId) : !removed.has(reference.nodeId));
        if ("references" in data && data.references) data.references = data.references.filter((reference) => reference.type === "library" ? !ids.has(reference.assetId) : !removed.has(reference.nodeId));
        if ("source" in data && data.source && (data.source.type === "library" ? ids.has(data.source.assetId) : removed.has(data.source.nodeId))) delete data.source;
        if (node.type === "plugin") (data as typeof node.data).inputs = Object.fromEntries(Object.entries(node.data.inputs).map(([key, references]) => [key, references.filter((reference) => reference.type === "library" ? !ids.has(reference.assetId) : !removed.has(reference.nodeId))]));
        return { ...node, data } as AssetCanvasNode;
      });
      detail.board.edges = detail.board.edges.filter((edge) => !removed.has(edge.source) && !removed.has(edge.target));
      detail.board.editorLayout.nodes = Object.fromEntries(detail.board.nodes.map((node) => [node.id, canvasNodeLayout(node)]));
      await writeCanvasBoard(workspace, detail.board);
    }
  });
}

/** A job the app stopped by closing or quitting; the canvas has no retry, so the node is generated again. */
const INTERRUPTED = "Generation interrupted. Generate again to start a new request.";
/** A plugin canvas node's input, as its code gets it. */
export type CanvasPluginInput =
  | { type: "image" | "audio" | "video" | "model"; path: string; contentType: string }
  | { type: "text"; text: string };
export interface CanvasPluginRequest {
  /** `publisher/name:node`. */
  node: string;
  params: Record<string, string | number | boolean>;
  inputs: Record<string, CanvasPluginInput[]>;
}
/** Runs plugins' canvas nodes; the output is a file or text. */
export interface CanvasPluginRunner {
  /** `path`: the file it made, already in the project's media. */
  run(project: ProjectState, request: CanvasPluginRequest, signal: AbortSignal): Promise<{ path: string } | { text: string }>;
  /** The package the node would run from now, part of what a reused result must match, and the inputs it declares. */
  describe?(project: ProjectState, node: string): Promise<{ package: string; inputs: string[] } | undefined>;
}
const publicJob = ({ recoveryId: _recoveryId, inputRevision: _inputRevision, pluginOutput: _pluginOutput, ...job }: StoredJob): ToolJob => structuredClone(job);
/** How a reusing generation request was satisfied without starting another paid job. */
export type CanvasGenerationReuse = "running" | "output";
/** How a node's run starts: see `CanvasStore.start`. */
export interface CanvasRunOptions { reads?: string; reuse?: boolean; signal?: AbortSignal; by?: ToolJob["by"] }
/** The nodes the daemon runs, and the tool each runs as. */
const NODE_TOOLS = { image: "generate-image", video: "generate-video", "model-3d": "image-to-3d", "animate-3d": "animate-3d", audio: "generate-audio", plugin: "plugin-node" } as const satisfies Partial<Record<AssetCanvasNode["type"], ToolJob["toolId"]>>;
/** What a run of a node reads from the board: its own data and what each of its sources gives. */
function nodeReads(board: CanvasBoard, nodeId: string): string | undefined {
  const node = board.nodes.find((candidate) => candidate.id === nodeId);
  return node && JSON.stringify([node.type, node.data, canvasUpstreamKeys(board.nodes, node)]);
}

export class CanvasStore {
  readonly #executions = new Map<string, Set<Promise<void>>>();

  isProjectBusy(id: string): boolean { return Boolean(this.#executions.get(id)?.size); }
  async waitForProject(id: string): Promise<void> {
    while (this.#executions.get(id)?.size) await Promise.allSettled([...this.#executions.get(id)!]);
  }
  readonly #jobs = new Map<string, StoredJob[]>();
  readonly #controllers = new Map<string, AbortController>();
  readonly #opListeners = new Map<string, Set<(event: CanvasOpsEvent) => void>>();
  #closed = false;
  constructor(private readonly projects: ProjectManager, private readonly tools: ToolRunner, private readonly plugins?: CanvasPluginRunner, private readonly mediaMigrations: MediaMigrationState = {}, private readonly writes?: Pick<ProjectWrites, "write">) {}
  /** A run saves its output as a workspace write once it has finished: a checkpoint waits for the save, not for the provider. */
  #saveOutput(id: string, signal: AbortSignal, operation: () => Promise<void>): Promise<void> {
    const save = () => withCanvasLock(this.#project(id).workspacePath, operation);
    return this.writes ? this.writes.write(id, save, signal) : save();
  }
  #project(id: string) {
    const project = this.projects.get(id);
    if (!project) throw new CanvasError("Project not found", 404);
    if (project.workspaceAvailable === false) throw new CanvasError("Canvas requires an available project workspace", 409);
    return project;
  }
  async read(id: string, documentId?: string) { return readCanvasDocument(this.#project(id).workspacePath, documentId); }
  /** Adds a media file to the project and the canvas, returning its canvas id. */
  async addAsset(id: string, name: string, source: { file: string } | { bytes: Uint8Array }, details: Parameters<typeof addCanvasAsset>[4] = {}) {
    const project = this.#project(id);
    // A canvas never opened is made first, so its assets don't stand in for a broken one.
    return withCanvasLock(project.workspacePath, async () => {
      await ensureCanvasIndex(project.workspacePath);
      return addCanvasAsset(project, this.projects, name, source, details);
    });
  }
  /** Names a media file already in the project on the canvas, returning its canvas id. */
  async registerAsset(id: string, filePath: string) {
    const workspace = this.#project(id).workspacePath;
    const media = await getWorkspaceMedia(workspace, filePath);
    return withCanvasLock(workspace, async () => {
      await ensureCanvasIndex(workspace);
      return registerProjectAsset(workspace, { name: path.basename(media.relativePath), path: media.relativePath });
    });
  }
  async workspace(id: string): Promise<CanvasWorkspaceDetail> {
    const project = this.#project(id), workspace = project.workspacePath;
    return withCanvasLock(workspace, async () => {
      const index = await ensureCanvasIndex(workspace);
      const tableIssues: NonNullable<CanvasWorkspaceDetail["tableIssues"]> = [];
      const tables = (await Promise.all((index.tables ?? []).map(async (entry) => {
        try { const detail = await readTableFile(workspace, entry.id); return { ...detail.table, revision: detail.revision, source: canvasTablePath(entry.id) }; }
        catch (cause) { tableIssues.push({ ...entry, source: canvasTablePath(entry.id), message: cause instanceof Error ? cause.message : String(cause) }); return undefined; }
      }))).filter((table) => table !== undefined);
      const documentIssues: NonNullable<CanvasWorkspaceDetail["documentIssues"]> = [];
      const documents = (await Promise.all(index.documents.map(async (entry) => {
        try { return await readDocumentEntry(workspace, entry); }
        catch (cause) {
          documentIssues.push({ ...entry, source: canvasDocumentPath(entry.id), message: cause instanceof Error ? cause.message : String(cause) });
          return undefined;
        }
      }))).filter((document) => document !== undefined);
      await ensureCanvasContract(workspace);
      const assets = await inspectCanvasAssets(workspace, await readProjectAssets(workspace));
      // File revisions cover the large table cells and Markdown bodies. Include index titles,
      // ordering, asset availability and read errors so an external edit is always visible.
      const workspaceRevision = revision([index, assets, tables.map((table) => table.revision),
        documents.map((doc) => doc.revision), tableIssues, documentIssues]);
      return { ...index, ...assets, revision: workspaceRevision, tables, tableIssues, documentIssues, documents: documents.map((detail) => ({ ...detail.document, revision: detail.revision, source: canvasDocumentPath(detail.document.id), main: detail.document.id === index.mainDocumentId })) };
    });
  }
  async createDocument(id: string, title: string) {
    const project = this.#project(id), workspace = project.workspacePath;
    return withCanvasLock(workspace, () => writeCanvasDocument(workspace, createCanvasDocument(title.trim() || "Untitled document"), project.type !== "asset-canvas"));
  }
  async save(id: string, document: CanvasMarkdownDocument, expected: string, documentId?: string) {
    const project = this.#project(id), workspace = project.workspacePath;
    return withCanvasLock(workspace, async () => {
      const current = await readCanvasDocument(workspace, documentId);
      if (!current) throw new CanvasError("Document not found", 404);
      if (current.revision !== expected) throw new CanvasError("The document changed. Review the latest version before saving.", 409);
      if (current.document.id !== document.id) throw new CanvasError("The document ID must stay unchanged");
      return writeCanvasDocument(workspace, document, project.type !== "asset-canvas");
    });
  }
  async table(id: string, tableId: string): Promise<CanvasTableDetail> {
    const detail = await readCanvasTable(this.#project(id).workspacePath, tableId);
    if (!detail) throw new CanvasError("Table not found", 404);
    return detail;
  }
  async createTable(id: string, title: string): Promise<CanvasTableDetail> {
    const project = this.#project(id), workspace = project.workspacePath;
    return withCanvasLock(workspace, () => writeCanvasTable(workspace, createCanvasTable(title)));
  }
  async saveTable(id: string, table: CanvasTable, expected: string): Promise<CanvasTableDetail> {
    const project = this.#project(id), workspace = project.workspacePath;
    return withCanvasLock(workspace, async () => {
      const current = await this.table(id, table.id);
      if (current.revision !== expected) throw new CanvasError("The table changed. Review the latest version before saving.", 409);
      return writeCanvasTable(workspace, table);
    });
  }
  async setMainDocument(id: string, documentId: string) {
    if (this.#project(id).type === "asset-canvas") throw new CanvasError("Main game design documents require a game project", 409);
    const workspace = this.#project(id).workspacePath;
    await withCanvasLock(workspace, async () => {
      if (!await readCanvasDocument(workspace, documentId)) throw new CanvasError("Document not found", 404);
      const index = (await readCanvasIndex(workspace))!; index.mainDocumentId = documentId;
      await writeJson(workspace, "index.json", index);
    });
  }
  async board(id: string, boardId: string): Promise<CanvasBoardDetail> {
    return withCanvasLock(this.#project(id).workspacePath, () => this.#board(id, boardId));
  }
  async #board(id: string, boardId: string): Promise<CanvasBoardDetail> {
    const workspace = this.#project(id).workspacePath;
    if (!(await readCanvasIndex(workspace))?.boards.some((board) => board.id === boardId)) throw new CanvasError("Canvas board not found", 404);
    const inspected = await inspectCanvasBoard(workspace, boardId);
    if (!inspected) throw new CanvasError("Canvas board data is missing", 409);
    // compat: since beta.5.13, remove from beta.7 and 2027-01-05. A version 1 board is written as one file the first time it opens.
    let detail: CanvasBoardDetail | undefined = await migrateLegacyBoard(workspace, canvasViewStorage(this.#project(id)), inspected);
    if (this.mediaMigrations.doubao || this.mediaMigrations.elevenlabs || this.mediaMigrations.minimax || this.mediaMigrations.seedance || this.mediaMigrations.model3D?.length) detail = await this.#migrateMediaBoard(workspace, boardId);
    if (!detail) throw new CanvasError("Canvas board data is missing", 409);
    return this.#withView(id, detail);
  }
  /** The board as this computer last showed it, or fitted to its nodes when it hasn't. */
  async #withView(id: string, detail: CanvasBoardDetail): Promise<CanvasBoardDetail> {
    const view = await readCanvasView(canvasViewStorage(this.#project(id)), detail.board.id);
    const { fitView: _fitView, ...layout } = detail.board.editorLayout;
    return { ...detail, board: { ...detail.board, editorLayout: view ? { ...layout, viewport: view } : { ...layout, fitView: true } } };
  }
  // compat: since beta.5.8, remove from beta.7 and 2026-12-18. Only future
  // selections move; historical jobs and output provenance retain their owner.
  async #migrateMediaBoard(workspace: string, boardId: string): Promise<CanvasBoardDetail | undefined> {
    const name = `boards/${validId(boardId)}.json`, text = await readCanvasFile(workspace, name);
    if (text === undefined) return;
    // Validate the full current board, including tolerated legacy audio, before
    // touching raw JSON. Do not serialize editor-normalized nodes or layout.
    const current = await inspectCanvasBoardText(workspace, boardId, text);
    const raw = JSON.parse(text) as CanvasBoard;
    const migrated = migratedMediaBoard(raw, this.mediaMigrations);
    if (migrated === raw) return current.detail;
    const next = `${JSON.stringify(migrated, null, 2)}\n`;
    if (Buffer.byteLength(next) > 4 * 1024 * 1024) throw new CanvasError("The board is too large to migrate its model selections", 409);
    await inspectCanvasBoardText(workspace, boardId, next);
    if (await readCanvasFile(workspace, name) !== text) throw new CanvasError("The board changed during model migration. Reload it before continuing.", 409);
    await writeAtomic(workspace, name, next);
    return readCanvasBoard(workspace, boardId);
  }
  async saveBoard(id: string, board: CanvasBoard, expected: string) {
    return withCanvasLock(this.#project(id).workspacePath, async () => {
      const current = await this.#board(id, board.id);
      if (current.revision !== expected) throw new CanvasError("The board changed. Reload the latest board before saving.", 409);
      if (!isCanvasBoard(board)) throw new CanvasError("Invalid canvas board");
      const detail = await this.#writeBoard(id, current, board);
      // The view stays on this computer, once the editor has fitted a board it hadn't shown.
      if (!board.editorLayout.fitView) await saveCanvasView(canvasViewStorage(this.#project(id)), board.id, board.editorLayout.viewport);
      return this.#withView(id, detail);
    });
  }
  /** Keeps where this computer shows a board, which isn't part of the board. */
  async saveView(id: string, boardId: string, view: CanvasView): Promise<void> {
    await withCanvasLock(this.#project(id).workspacePath, async () => {
      if (!(await readCanvasIndex(this.#project(id).workspacePath))?.boards.some((board) => board.id === boardId)) throw new CanvasError("Canvas board not found", 404);
      await saveCanvasView(canvasViewStorage(this.#project(id)), boardId, view);
    });
  }
  /**
   * Applies operations to a board as it is on disk, so they build on whatever changed it last, an edit of
   * its file included, and tells the project's listeners. `batch` names the call for the client that made it.
   * `ops` may be worked out from the board as it is then, inside the lock.
   */
  async applyOps(id: string, boardId: string, change: readonly CanvasOp[] | ((board: CanvasBoardContent) => Promise<readonly CanvasOp[]>), batch?: string): Promise<{ from: string; revision: string; board: CanvasBoard }> {
    return withCanvasLock(this.#project(id).workspacePath, async () => {
      const current = await this.#board(id, boardId), content = canvasBoardContent(current.board);
      let next: CanvasBoardContent, ops: readonly CanvasOp[];
      try { ops = typeof change === "function" ? await change(content) : change; next = applyCanvasOps(content, ops).board; }
      catch (cause) { throw cause instanceof CanvasOpError ? new CanvasError(cause.message, cause.conflict ? 409 : 400) : cause; }
      const board = { ...next, editorLayout: { ...current.board.editorLayout, nodes: Object.fromEntries(next.nodes.map((node) => [node.id, canvasNodeLayout(node)])) } };
      const written = await this.#writeBoard(id, current, board);
      const event: CanvasOpsEvent = { boardId, from: current.revision, revision: written.revision, ops, ...(batch ? { batch } : {}) };
      for (const listener of this.#opListeners.get(id) ?? []) listener(event);
      return { from: current.revision, revision: written.revision, board: written.board };
    });
  }
  /** Hears the operations applied to a project's boards. */
  onOps(id: string, listener: (event: CanvasOpsEvent) => void): () => void {
    const listeners = this.#opListeners.get(id) ?? new Set();
    this.#opListeners.set(id, listeners.add(listener));
    return () => { listeners.delete(listener); if (!listeners.size && this.#opListeners.get(id) === listeners) this.#opListeners.delete(id); };
  }
  /** Writes a valid board over `current`, if what it references exists. Callers hold the canvas lock. */
  async #writeBoard(id: string, current: CanvasBoardDetail, board: CanvasBoard): Promise<CanvasBoardDetail> {
    const workspace = this.#project(id).workspacePath;
    board = migratedMediaBoard(board, this.mediaMigrations);
    const index = (await readCanvasIndex(workspace))!;
    const existingTables = new Set(current.board.nodes.flatMap((node) => node.type === "table" ? [node.data.tableId] : []));
    if (board.nodes.some((node) => node.type === "table" && !existingTables.has(node.data.tableId) && !index.tables?.some((table) => table.id === node.data.tableId))) throw new CanvasError("Table reference not found", 404);
    const existingDocuments = new Set(current.board.nodes.flatMap((node) => node.type === "document" ? [node.data.documentId] : []));
    if (board.nodes.some((node) => node.type === "document" && !existingDocuments.has(node.data.documentId) && !index.documents.some((document) => document.id === node.data.documentId))) throw new CanvasError("Document reference not found", 404);
    requireCanvasAssets(await readProjectAssets(workspace), canvasNodeAssetIds(board.nodes), canvasNodeAssetIds(current.board.nodes));
    const detail = await writeCanvasBoard(workspace, board);
    // Moving the view is not editing the project.
    if (!sameJson(canvasBoardContent(current.board), canvasBoardContent(board))) await this.projects.touch(id);
    return detail;
  }
  async changeBoards(id: string, action: { type: "create"; name: string } | { type: "rename" | "delete" | "move"; boardId: string; name?: string; direction?: number }) {
    const { workspacePath: workspace } = this.#project(id);
    return withCanvasLock(workspace, async () => {
      const index = await ensureCanvasIndex(workspace);
      if (action.type === "create") {
        if (index.boards.length >= 100) throw new CanvasError("The workspace supports up to 100 boards");
        const board = createCanvasBoard(); await writeCanvasBoard(workspace, board); index.boards.push({ id: board.id, name: action.name.trim() || "Untitled" });
      } else {
        const position = index.boards.findIndex((board) => board.id === action.boardId);
        if (position < 0) throw new CanvasError("Canvas board not found", 404);
        if (action.type === "rename") index.boards[position]!.name = action.name?.trim() || "Untitled";
        if (action.type === "move") { const target = Math.max(0, Math.min(index.boards.length - 1, position + (action.direction === -1 ? -1 : 1))); [index.boards[position], index.boards[target]] = [index.boards[target]!, index.boards[position]!]; }
        if (action.type === "delete") { if (index.boards.length === 1) throw new CanvasError("Keep at least one board", 409); index.boards.splice(position, 1); }
      }
      await writeJson(workspace, "index.json", index);
      if (action.type === "delete") {
        await rm(await canvasPath(workspace, `boards/${validId(action.boardId)}.json`), { force: true });
        // compat: since beta.5.13, remove from beta.7 and 2027-01-05. A version 1 board's layout file.
        await removeCanvasFile(workspace, legacyLayoutName(action.boardId));
        await saveCanvasView(canvasViewStorage(this.#project(id)), action.boardId, undefined);
      }
      return index;
    });
  }
  async insertAsset(id: string, documentId: string, assetId: string): Promise<CanvasDocumentDetail> {
    const project = this.#project(id), workspace = project.workspacePath;
    return withCanvasLock(workspace, async () => {
      const asset = (await canvasAssetCatalog(workspace, await readProjectAssets(workspace), [assetId]))[0]!;
      if (asset.mediaType !== "image") throw new CanvasError("Choose an image asset");
      const detail = await readCanvasDocument(workspace, documentId);
      if (!detail) throw new CanvasError("Document not found", 404);
      const label = asset.name.replace(/[[\]\n]/g, "");
      const link = asset.path.split("/").map(encodeURIComponent).join("/");
      const saved = await writeCanvasDocument(workspace, { ...detail.document, markdown: `${detail.document.markdown.trimEnd()}\n\n![${label}](../../${link})\n` }, project.type !== "asset-canvas");
      return saved;
    });
  }
  async #loadJobs(id: string): Promise<StoredJob[]> {
    if (this.#jobs.has(id)) return this.#jobs.get(id)!;
    const workspace = this.#project(id).workspacePath;
    await ensureCanvasIndex(workspace);
    // A job in the project's folder is the project's, also when the folder was copied from another one.
    const jobs = (await readMediaJobs(workspace)).map((job): StoredJob => job.context ? { ...job, context: { ...job.context, projectId: id } } : job);
    for (const job of jobs) if (job.status === "running") { Object.assign(job, { status: "cancelled", error: INTERRUPTED }); await writeMediaJob(workspace, job); }
    this.#jobs.set(id, jobs); return jobs;
  }
  /** Jobs whose last save failed, saved again with the next one, so a success isn't lost to one refused write. */
  readonly #unsaved = new Map<string, Set<StoredJob>>();
  async #saveJob(id: string, job: StoredJob) {
    const unsaved = this.#unsaved.get(id) ?? new Set<StoredJob>();
    this.#unsaved.set(id, unsaved.add(job));
    for (const pending of unsaved) { await writeMediaJob(this.#project(id).workspacePath, pending); unsaved.delete(pending); }
  }
  /** Adds a job to the history. One that can't be saved is dropped: its run never starts, so left as running it would never finish. */
  async #record(id: string, jobs: StoredJob[], job: StoredJob): Promise<void> {
    await this.#saveJob(id, job);
    this.#jobs.set(id, await pruneMediaJobs(this.#project(id).workspacePath, [job, ...jobs]));
  }
  /** What the canvas shows: running jobs and the newest finished ones. */
  async jobs(id: string): Promise<ToolJob[]> {
    return withCanvasLock(this.#project(id).workspacePath, async () => {
      const jobs = await this.#loadJobs(id);
      return [...jobs.filter((job) => job.status === "running"), ...jobs.filter((job) => job.status !== "running").slice(0, 80)]
        .map((job) => publicJob(mediaJobNotice(job, this.mediaMigrations)));
    });
  }
  /** Each node's versions on a board: what its successful runs made, oldest first. */
  async versions(id: string, boardId: string): Promise<Record<string, CanvasNodeVersion[]>> {
    return withCanvasLock(this.#project(id).workspacePath, async () => {
      const versions: Record<string, CanvasNodeVersion[]> = {};
      // Jobs are newest first.
      for (const job of [...await this.#loadJobs(id)].reverse()) {
        const assetId = job.run?.files[0]?.assetId, nodeId = job.context?.nodeId;
        if (job.status !== "succeeded" || job.context?.boardId !== boardId || !nodeId || !assetId) continue;
        (versions[nodeId] ??= []).push({ jobId: job.id, assetId, createdAt: job.createdAt, ...(job.by ? { by: job.by } : {}) });
      }
      return versions;
    });
  }
  async job(id: string, jobId: string): Promise<ToolJob | undefined> {
    return withCanvasLock(this.#project(id).workspacePath, async () => {
      const job = (await this.#loadJobs(id)).find((candidate) => candidate.id === jobId);
      return job && publicJob(mediaJobNotice(job, this.mediaMigrations));
    });
  }
  /**
   * `reads`: what the node read when the request was built; `signal`: the caller stopped waiting, so no run starts
   * once it has, and a run already going is followed as usual; `by`: who started it, when not a person in the app.
   */
  async start(id: string, boardId: string, nodeId: string, toolId: ToolId, input: RunToolRequest, { reads: expectedReads, reuse = false, signal, by }: CanvasRunOptions = {}): Promise<ToolJob & { reused?: CanvasGenerationReuse }> {
    const workspace = this.#project(id).workspacePath;
    const read = await this.board(id, boardId), reading = read.board.nodes.find((node) => node.id === nodeId);
    const upstream = reading ? await this.#upstream(id, read.board, reading) : {};
    const started = await withCanvasLock(workspace, async () => {
      if (this.#closed) throw new CanvasError("Generation is shutting down", 503);
      const detail = await this.#board(id, boardId);
      if (expectedReads && nodeReads(detail.board, nodeId) !== expectedReads) throw new CanvasError("The node settings changed before generation. Read the current board and try again.", 409);
      const node = detail.board.nodes.find((node) => node.id === nodeId);
      const expectedNodeType = ({ "generate-image": "image", "remove-image-background": "image", "generate-video": "video", "image-to-3d": "model-3d", "animate-3d": "animate-3d", "generate-audio": "audio" } as Partial<Record<ToolId, string>>)[toolId];
      if (!node || !expectedNodeType || expectedNodeType !== node.type) throw new CanvasError("Generation node not found", 404);
      if (node.type === "image" && (node.data.backgroundRemoval ? toolId !== "remove-image-background" : toolId !== "generate-image"))
        throw new CanvasError("The node's image operation changed", 409);
      const jobs = await this.#loadJobs(id);
      const nodeJobs = jobs.filter((job) => job.context?.boardId === boardId && job.context.nodeId === nodeId);
      const running = nodeJobs.find((job) => job.status === "running");
      if (running && reuse) return { reused: "running" as const, job: running };
      if (running) throw new CanvasError("This node is already generating", 409);
      const resolved = await this.tools.prepare(toolId, input, id);
      signal?.throwIfAborted();
      const inputRevision = revision(resolved), latest = nodeJobs.find((job) => job.status !== "cancelled");
      const currentAssetId = (node.data as { assetId?: string }).assetId;
      if (reuse && latest?.status === "succeeded" && latest.inputRevision === inputRevision && currentAssetId && latest.run?.files[0]?.assetId === currentAssetId) return { reused: "output" as const, job: await this.#reused(id, latest, upstream) };
      const prepared = structuredClone(resolved);
      const model = "imageModel" in resolved ? resolved.imageModel : "model" in resolved ? resolved.model : undefined;
      const job: StoredJob = { recoveryId: randomUUID(), inputRevision, id: randomUUID(), toolId, createdAt: new Date().toISOString(), status: "running", title: "prompt" in input ? (input.prompt ?? "Model 3D").slice(0, 200) : "Model 3D", context: { projectId: id, boardId, nodeId }, upstream, ...(model ? { model } : {}), ...(by ? { by } : {}) };
      if (jobs.filter((job) => job.status === "running").length >= 20) throw new CanvasError("Too many active generation jobs", 409);
      await this.#record(id, jobs, job); return { job, prepared };
    });
    if ("reused" in started) return { ...publicJob(started.job), reused: started.reused };
    const { job, prepared } = started;
    const controller = new AbortController(); this.#controllers.set(job.id, controller);
    this.#track(id, this.#execute(id, job, prepared, controller));
    return publicJob(job);
  }
  /** A node on a board, the first when none is named; undefined when there is no such node or canvas. */
  async node(id: string, boardId: string | undefined, nodeId: string): Promise<AssetCanvasNode | undefined> {
    const workspace = this.#project(id).workspacePath;
    return withCanvasLock(workspace, async () => {
      const index = await readCanvasIndex(workspace), board = boardId ?? index?.boards[0]?.id;
      if (!board || !index?.boards.some((entry) => entry.id === board)) return undefined;
      return (await this.#board(id, board)).board.nodes.find((node) => node.id === nodeId);
    });
  }
  /**
   * Puts a generation node on a board for the agent's media tools, making the
   * canvas when there is none: a new node, laid out beside the others, or new
   * settings for an existing one, whose output stays current until it
   * generates again. `settings` gets a reference for each input file: the
   * node it came from when the board has one, so the connection shows.
   */
  async placeGeneration<T extends MediaNodeType>(id: string, target: CanvasTarget, type: T, settings: MediaNodeSettings<T>): Promise<{ boardId: string; nodeId: string; reads: string }> {
    const workspace = this.#project(id).workspacePath;
    return withCanvasLock(workspace, async () => {
      const index = await ensureCanvasIndex(workspace);
      await ensureCanvasContract(workspace);
      const boardId = target.boardId ?? index.boards[0]?.id;
      if (!boardId) throw new CanvasError("The canvas has no board. Create one first.", 409);
      const { board } = await this.#board(id, boardId);
      const reference = async (file: string): Promise<AssetCanvasReference> => {
        const media = await getWorkspaceMedia(workspace, file).catch((cause: unknown) => { throw new CanvasError(`${file}: ${cause instanceof Error ? cause.message : String(cause)}`); });
        const { id: assetId } = await registerProjectAsset(workspace, { name: path.basename(media.relativePath), path: media.relativePath });
        // A node can't read itself, and media nodes don't read plugin nodes; those inputs are named by asset ID.
        const source = board.nodes.find((node) => node.id !== target.nodeId && node.type !== "plugin" && (node.data as { assetId?: string }).assetId === assetId);
        return source ? { type: "node", nodeId: source.id } : { type: "library", assetId };
      };
      const existing = target.nodeId === undefined ? undefined : board.nodes.find((node) => node.id === target.nodeId);
      if (target.nodeId !== undefined && !existing) throw new CanvasError(`Node ${target.nodeId} is not on board ${boardId}`, 404);
      if (existing && existing.type !== type) throw new CanvasError(`Node ${existing.id} is a ${existing.type} node; this tool makes ${type} nodes`, 409);
      if (existing && (await this.#loadJobs(id)).some((job) => job.status === "running" && job.context?.boardId === boardId && job.context.nodeId === existing.id))
        throw new CanvasError("This node is already generating", 409);
      const current = existing?.data as MediaNodeData<T> | undefined;
      const data = await settings(reference, current);
      // A node names its model; a description of it passed along, such as an inspected catalog entry, isn't stored.
      const model = (data as { model?: ModelRef }).model;
      if (model) (data as { model?: ModelRef }).model = { provider: model.provider, id: model.id };
      const assetId = (current as { assetId?: string } | undefined)?.assetId;
      const node: AssetCanvasNode = Object.assign({}, existing ?? { id: randomUUID(), type, position: { x: 0, y: 0 } },
        target.title?.trim() ? { title: target.title.trim() } : {}, { data: { ...data, ...(assetId ? { assetId } : {}) } }) as AssetCanvasNode;
      board.nodes = existing ? board.nodes.map((candidate) => candidate.id === node.id ? node : candidate) : [...board.nodes, node];
      board.editorLayout = fitCanvasLayout(board.nodes, board.editorLayout);
      board.nodes = board.nodes.map((candidate) => applyCanvasNodeLayout(candidate, board.editorLayout.nodes[candidate.id]!));
      const written = await writeCanvasBoard(workspace, board);
      await this.projects.touch(id);
      return { boardId, nodeId: node.id, reads: nodeReads(written.board, node.id)! };
    });
  }
  /** With `reuse`, an agent request follows a run already in progress, or returns the node's current output when it came from identical settings, instead of paying for another generation. */
  /**
   * `reads`: the node's settings as the caller placed them; another change since fails the call instead of
   * generating what someone else asked for. `signal` is passed to `start`.
   */
  async generateNode(id: string, boardId: string, nodeId: string, reuse = false, options: Omit<CanvasRunOptions, "reuse"> = {}): Promise<ToolJob & { reused?: CanvasGenerationReuse }> {
    const project = this.#project(id), { board } = await this.board(id, boardId);
    const node = board.nodes.find((node) => node.id === nodeId);
    if (node?.type === "plugin") return this.#startPlugin(id, boardId, nodeId, reuse);
    // The request is built from this read; edits elsewhere on the board, such as another node's output, don't stop it.
    const revision = nodeReads(board, nodeId);
    if (options.reads !== undefined && revision !== options.reads) throw new CanvasError(`Node ${nodeId} was changed by another call before it started. Read the board and call again.`, 409);
    if (!node || !["image", "video", "model-3d", "animate-3d", "audio"].includes(node.type)) throw new CanvasError("Choose a media generation node");
    const manifest = await readProjectAssets(project.workspacePath);
    const assetId = (reference: Parameters<typeof resolveAssetCanvasAssetId>[1]): string => {
      const id = resolveAssetCanvasAssetId(board.nodes, reference);
      if (!id || !manifest.assets[id]) throw new CanvasError("A referenced node has no saved output. Generate it first.");
      return id;
    };
    const assetPath = (reference: Parameters<typeof assetId>[0]): string => manifest.assets[assetId(reference)]!.path;
    const recipe = await nodeRecipe(node as MediaNode, assetPath, async (source) => {
      const linked = board.nodes.find((candidate) => candidate.id === source?.nodeId);
      return linked?.type === "text" ? linked.data.text : linked?.type === "document" ? (await this.read(id, linked.data.documentId))?.document.markdown : undefined;
    });
    const { toolId, request } = await mediaRequest(project.workspacePath, recipe);
    return this.start(id, boardId, nodeId, toolId, request, { ...options, reads: revision, reuse });
  }
  /**
   * Runs a node again, then each node after it that makes something, in
   * order. Those after it keep their output when what they read didn't
   * change. The first failure stops the rest; one that can't start is
   * recorded as a failed run on its node. Starting from a node that makes
   * nothing, such as an imported image, runs only what comes after it.
   */
  async regenerateFrom(id: string, boardId: string, nodeId: string): Promise<{ nodes: string[]; job: ToolJob & { reused?: CanvasGenerationReuse } }> {
    const { board } = await this.board(id, boardId);
    const start = board.nodes.find((node) => node.id === nodeId);
    if (!start) throw new CanvasError("Node not found", 404);
    if (canvasChainHasCycle(board.nodes, nodeId)) throw new CanvasError("The nodes after this one read each other in a loop, so there's no order to run them in.", 409);
    if (canvasChainTextStep(board.nodes, nodeId)) throw new CanvasError("A Text node after this one writes with a model. Generate it on the canvas, then run the nodes after it.", 409);
    const plan = [start, ...canvasDownstream(board.nodes, nodeId)].filter((node) => Object.hasOwn(NODE_TOOLS, node.type));
    if (!plan.length) throw new CanvasError("Nothing here or after it makes anything");
    // The first node that makes something always runs again; the rest reuse what nothing upstream changed.
    const first = await this.generateNode(id, boardId, plan[0]!.id, false);
    const rest = async () => {
      let job: ToolJob = first;
      for (const node of plan.slice(1)) {
        if ((await this.#settled(id, job.id))?.status !== "succeeded" || this.#closed) return;
        // A run already going may have read the old inputs; let it finish, then reuse it only if they still match.
        const running = (await this.#loadJobs(id)).find((candidate) => candidate.status === "running" && candidate.context?.boardId === boardId && candidate.context.nodeId === node.id);
        if (running) await this.#settled(id, running.id);
        if (this.#closed) return;
        try { job = await this.generateNode(id, boardId, node.id, true); }
        catch (cause) { await this.#failed(id, boardId, node, cause instanceof Error ? cause.message : String(cause)); return; }
      }
    };
    this.#track(id, rest());
    return { nodes: plan.map((node) => node.id), job: first };
  }
  /** A finished job handed back for a run that would read the same: it now records what that run read. */
  async #reused(id: string, job: StoredJob, upstream: Record<string, string>): Promise<StoredJob> {
    if (JSON.stringify(job.upstream ?? {}) !== JSON.stringify(upstream)) { job.upstream = upstream; await this.#saveJob(id, job); }
    return job;
  }
  /** A job once it has finished, or nothing if it is gone or the store closes first. */
  async #settled(id: string, jobId: string): Promise<ToolJob | undefined> {
    for (;;) {
      const job = (await this.#loadJobs(id)).find((candidate) => candidate.id === jobId);
      if (!job || job.status !== "running") return job;
      if (this.#closed) return undefined;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  /** Records a run that couldn't start, so its node shows why. */
  async #failed(id: string, boardId: string, node: AssetCanvasNode, error: string): Promise<void> {
    await withCanvasLock(this.#project(id).workspacePath, async () => {
      const jobs = await this.#loadJobs(id);
      const job: StoredJob = { id: randomUUID(), toolId: node.type === "image" && node.data.backgroundRemoval ? "remove-image-background" : NODE_TOOLS[node.type as keyof typeof NODE_TOOLS], createdAt: new Date().toISOString(), status: "failed", error, title: (node.title?.trim() || node.type).slice(0, 200), context: { projectId: id, boardId, nodeId: node.id } };
      await this.#record(id, jobs, job);
    }).catch(() => undefined);
  }
  /** What each of a node's sources gives now, to tell later whether its output is out of date. */
  async #upstream(id: string, board: CanvasBoard, node: AssetCanvasNode): Promise<Record<string, string>> {
    const markdown = new Map<string, string>();
    for (const source of board.nodes) if (source.type === "document" && canvasNodeSourceIds(node).includes(source.id) && !markdown.has(source.data.documentId))
      markdown.set(source.data.documentId, (await this.read(id, source.data.documentId))?.document.markdown ?? "");
    return canvasUpstreamKeys(board.nodes, node, (documentId) => markdown.get(documentId));
  }
  /** What a plugin node's code gets, and what identifies it for reuse: asset ids and text, not paths. */
  async #pluginInputs(id: string, board: CanvasBoard, node: Extract<AssetCanvasNode, { type: "plugin" }>, declared?: readonly string[]) {
    const project = this.#project(id), manifest = await readProjectAssets(project.workspacePath);
    const inputs: Record<string, CanvasPluginInput[]> = {}, signature: Record<string, string[]> = {};
    // Inputs an update of the plugin took away aren't read, so what they link to can't stop the run.
    for (const [key, references] of Object.entries(node.data.inputs).filter(([key]) => !declared || declared.includes(key))) {
      inputs[key] = []; signature[key] = [];
      for (const reference of references) {
        const source = reference.type === "node" ? board.nodes.find((candidate) => candidate.id === reference.nodeId) : undefined;
        const text = source?.type === "text" ? source.data.text
          : source?.type === "document" ? (await this.read(id, source.data.documentId))?.document.markdown ?? ""
            : source?.type === "plugin" && source.data.text !== undefined ? source.data.text : undefined;
        if (text !== undefined) {
          inputs[key].push({ type: "text", text }); signature[key].push(`text:${revision(text)}`);
          continue;
        }
        const assetId = resolveAssetCanvasAssetId(board.nodes, reference);
        const asset = assetId ? manifest.assets[assetId] : undefined;
        if (!assetId || !asset) throw new CanvasError("A referenced node has no saved output. Generate it first.");
        const media = await getWorkspaceMedia(project.workspacePath, asset.path);
        // A file changed in place keeps its id, so its size and time tell the runs apart.
        const file = await stat(media.absolutePath);
        inputs[key].push({ type: media.mediaType, path: media.absolutePath, contentType: media.contentType }); signature[key].push(`asset:${assetId}:${file.size}:${file.mtimeMs}`);
      }
    }
    return { inputs, signature };
  }
  async #startPlugin(id: string, boardId: string, nodeId: string, reuse: boolean): Promise<ToolJob & { reused?: CanvasGenerationReuse }> {
    if (!this.plugins) throw new CanvasError("Plugin nodes can't run here", 409);
    const project = this.#project(id), workspace = project.workspacePath;
    const { board } = await this.board(id, boardId);
    const node = board.nodes.find((candidate) => candidate.id === nodeId);
    if (node?.type !== "plugin") throw new CanvasError("Generation node not found", 404);
    const reads = nodeReads(board, nodeId);
    const described = await this.plugins.describe?.(project, node.data.node);
    const { inputs, signature } = await this.#pluginInputs(id, board, node, described?.inputs);
    const declared = described ? { ...node, data: { ...node.data, inputs: Object.fromEntries(Object.entries(node.data.inputs).filter(([key]) => described.inputs.includes(key))) } } : node;
    const upstream = await this.#upstream(id, board, declared);
    const request: CanvasPluginRequest = { node: node.data.node, params: node.data.params, inputs };
    const inputRevision = revision({ node: node.data.node, params: node.data.params, inputs: signature, package: described?.package });
    const output = node.data.assetId ? `asset:${node.data.assetId}` : node.data.text !== undefined ? `text:${revision(node.data.text)}` : undefined;
    const started = await withCanvasLock(workspace, async () => {
      if (this.#closed) throw new CanvasError("Generation is shutting down", 503);
      if (nodeReads((await this.#board(id, boardId)).board, nodeId) !== reads) throw new CanvasError("The node settings changed before generation. Read the current board and try again.", 409);
      const jobs = await this.#loadJobs(id);
      const nodeJobs = jobs.filter((job) => job.context?.boardId === boardId && job.context.nodeId === nodeId);
      const running = nodeJobs.find((job) => job.status === "running");
      if (running && reuse) return { reused: "running" as const, job: running };
      if (running) throw new CanvasError("This node is already generating", 409);
      const latest = nodeJobs.find((job) => job.status !== "cancelled");
      if (reuse && latest?.status === "succeeded" && latest.inputRevision === inputRevision && output && latest.pluginOutput === output) return { reused: "output" as const, job: await this.#reused(id, latest, upstream) };
      if (jobs.filter((job) => job.status === "running").length >= 20) throw new CanvasError("Too many active generation jobs", 409);
      const job: StoredJob = { recoveryId: randomUUID(), inputRevision, id: randomUUID(), toolId: "plugin-node", createdAt: new Date().toISOString(), status: "running", title: (node.title?.trim() || node.data.node).slice(0, 200), context: { projectId: id, boardId, nodeId }, upstream };
      await this.#record(id, jobs, job); return { job };
    });
    if ("reused" in started) return { ...publicJob(started.job), reused: started.reused };
    const { job } = started;
    const controller = new AbortController(); this.#controllers.set(job.id, controller);
    this.#track(id, this.#executePlugin(id, job, request, controller));
    return publicJob(job);
  }
  async #executePlugin(id: string, job: StoredJob, request: CanvasPluginRequest, controller: AbortController) {
    try {
      const output = await this.plugins!.run(this.#project(id), request, controller.signal); controller.signal.throwIfAborted();
      await this.#saveOutput(id, controller.signal, async () => {
        if (controller.signal.aborted) return;
        const project = this.#project(id), workspace = project.workspacePath, boardId = job.context!.boardId!;
        const assetId = "path" in output ? (await registerProjectAsset(workspace, { name: path.basename(output.path), path: output.path })).id : undefined;
        if ((await readCanvasIndex(workspace))?.boards.some((board) => board.id === boardId)) {
          const detail = await readCanvasBoard(workspace, boardId), node = detail?.board.nodes.find((node) => node.id === job.context!.nodeId);
          if (detail && node?.type === "plugin" && node.data.node === request.node) {
            if (assetId) { node.data.assetId = assetId; delete node.data.text; }
            else if ("text" in output) { node.data.text = output.text; delete node.data.assetId; }
            await writeCanvasBoard(workspace, detail.board);
          }
        }
        job.pluginOutput = assetId ? `asset:${assetId}` : `text:${revision("text" in output ? output.text : "")}`;
        job.status = "succeeded"; await this.#saveJob(id, job);
      });
    } catch (cause) {
      // Output already saved to the node stays a success when only the history couldn't be written.
      if (job.status !== "succeeded") { job.status = controller.signal.aborted ? "cancelled" : "failed"; job.error = controller.signal.reason instanceof GenerationShutdown ? INTERRUPTED : cause instanceof Error ? cause.message : String(cause); }
      try { await withCanvasLock(this.#project(id).workspacePath, () => this.#saveJob(id, job)); } catch { /* Removed projects have no history to update. */ }
    } finally { this.#controllers.delete(job.id); }
  }
  #track(id: string, execution: Promise<void>) {
    let executions = this.#executions.get(id);
    if (!executions) { executions = new Set(); this.#executions.set(id, executions); }
    executions.add(execution);
    void execution.finally(() => {
      executions.delete(execution);
      if (!executions.size) this.#executions.delete(id);
    });
  }
  async #execute(id: string, job: StoredJob, prepared: RunToolRequest, controller: AbortController) {
    try {
      const toolId = job.toolId;
      if (toolId === "plugin-node") throw new CanvasError("Plugin nodes run with their own execution");
      const run = await this.tools.runPrepared(toolId, prepared, controller.signal, { recoveryId: job.recoveryId ?? job.id, projectId: id }); controller.signal.throwIfAborted();
      await this.#saveOutput(id, controller.signal, async () => {
        if (controller.signal.aborted) return;
        const project = this.#project(id), workspace = project.workspacePath, boardId = job.context!.boardId!;
        const { output } = await saveGeneratedMedia(project, this.projects, this.tools, run, "prompt" in prepared && typeof prepared.prompt === "string" ? prepared.prompt : undefined, controller.signal);
        if ((await readCanvasIndex(workspace))?.boards.some((board) => board.id === boardId)) {
          const detail = await readCanvasBoard(workspace, boardId), node = detail?.board.nodes.find((node) => node.id === job.context!.nodeId);
          const expectedType = ({ "generate-image": "image", "remove-image-background": "image", "generate-video": "video", "image-to-3d": "model-3d", "animate-3d": "animate-3d", "generate-audio": "audio" } as Partial<Record<ToolId, string>>)[toolId];
          if (detail && node && expectedType && node.type === expectedType) { Object.assign(node.data, { assetId: output.assetId }); await writeCanvasBoard(workspace, detail.board); }
        }
        job.run = run; job.status = "succeeded"; await this.#saveJob(id, job);
      });
      await this.tools.removeRun(run.id).catch(() => {});
    } catch (cause) {
      // Output already saved to the node stays a success when only the history couldn't be written.
      if (job.status !== "succeeded") { job.status = controller.signal.aborted ? "cancelled" : "failed"; job.error = controller.signal.reason instanceof GenerationShutdown ? INTERRUPTED : cause instanceof Error ? cause.message : String(cause); }
      try { await withCanvasLock(this.#project(id).workspacePath, () => this.#saveJob(id, job)); } catch { /* Removed projects have no history to update. */ }
    } finally { this.#controllers.delete(job.id); }
  }
  async cancel(id: string, jobId: string): Promise<ToolJob> {
    return withCanvasLock(this.#project(id).workspacePath, async () => {
      const job = (await this.#loadJobs(id)).find((job) => job.id === jobId);
      if (!job) throw new CanvasError("Generation job not found", 404);
      if (job.status === "running") { job.status = "cancelled"; job.error = job.toolId === "image-to-3d" || job.toolId === "animate-3d" || job.toolId === "remove-image-background" ? "Stopped waiting locally. The provider task may still be running." : "Generation cancelled"; this.#controllers.get(job.id)?.abort(); await this.#saveJob(id, job); }
      return publicJob(job);
    });
  }
  async cancelProject(id: string) { for (const job of this.#jobs.get(id) ?? []) if (job.status === "running") await this.cancel(id, job.id); this.#jobs.delete(id); }
  async close() { this.#closed = true; for (const controller of this.#controllers.values()) controller.abort(new GenerationShutdown()); await Promise.allSettled([...this.#executions.values()].flatMap((executions) => [...executions])); }
}
