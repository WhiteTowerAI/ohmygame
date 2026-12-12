// The canvas's nodes as React Flow draws them, and the board's actions they reach through `Actions`.
import type { CanvasBoardData, CanvasNode, CanvasTable } from "@omg/protocol";
import { Handle, type Node, type NodeProps, NodeResizer, Position, useNodeId } from "@xyflow/react";
import { createContext, type CSSProperties, memo, useContext, useEffect, useRef, useState } from "react";
import { fileOfUrl, isLocal, projectClient, useNow } from "../engine.ts";
import { t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { ArrowUp, Box, ChevronDown, ChevronLeft, ChevronRight, Eye, FileText, Film, Folder, type IconComponent, Image, Maximize, Music2, Package, Pencil, Plus, Scissors, SlidersHorizontal, Star, TriangleAlert, Type, X } from "../icons.ts";
import { Dialog, DropdownMenu, FilterChips, IconButton, Input, type MenuEntry, Popover, Spinner, Switch } from "../ui/index.ts";
import { Markdown } from "../markdown.tsx";
import { ModelView, viewable } from "./model-view.tsx";
import { ImageDialog } from "../image-viewer.tsx";
import type { MediaTool } from "../media-tools.ts";
import { VideoDialog } from "../video-trimmer.tsx";

/** One upstream or library reference attached to a media node, resolved for display. */
export interface NodeMediaInput {
  type: "node" | "library";
  /** Connected node id, or library asset id. */
  id: string;
  label: string;
  kind: "image" | "video" | "model";
  file?: string;
  missing?: boolean;
}

/** Resolved upstream and library inputs shown in a media node's composer. */
export interface NodeInputs {
  prompt?: { nodeId: string; title: string; kind: "text" | "document"; text: string };
  media: NodeMediaInput[];
  source?: { nodeId: string; title: string };
}

/** What a drawn node needs; the canvas's own node stays as the file has it. */
export type Shown = Node<{ node: CanvasNode; file?: string; /** The project path of a file the node made that isn't there any more. */ missing?: string; stats?: CanvasBoardData["files"][string]; run?: CanvasBoardData["runs"][string]; versions?: CanvasBoardData["versions"][string]; document?: CanvasBoardData["documents"][string]; table?: CanvasTable; inputs?: NodeInputs }>;

/** The board's actions, for nodes to reach without passing them through React Flow's data. */
export const Actions = createContext<{
  boardId: string;
  root: string;
  readOnly: boolean;
  /** Changes the board and remembers how to change it back; resolves to the ids it added, or undefined when it failed. */
  change(edits: unknown[]): Promise<string[] | undefined>;
  run(node: string): Promise<void>;
  /** The models a kind of node can run on, once `loadModels` has asked the engine. */
  models(media: string): MediaModel[] | "loading" | "failed";
  loadModels(media: string): void;
  /** Puts files made from node `from` (a trimmed video, a crop, a grid's pieces; paths in the project) on the board beside it. */
  placeBeside(from: string, paths: string[]): Promise<void>;
  /** A port of node `node` was clicked at `x`, `y`: offers the nodes that can be added connected to it. */
  openPort(menu: PortMenu): void;
  /** The tools for files (Remove background, plugins'), and running one on a node's file. */
  tools: MediaTool[];
  applyTool(node: string, tool: string, path: string): Promise<void>;
  /** The game's main design document (OhMyGame's `mainDocumentId`), and making another one it. */
  mainDocument?: string;
  setMain(document: string): Promise<void>;
  /** Opens the project's default media models settings dialog on the Models tab. */
  openProjectModels?: () => void;
  /** Opens MediaPicker to attach library reference images to a media node (capped at `max`). */
  pickReferences(node: CanvasNode, max: number): void;
  /** Removes a library reference atomically against the latest board state. */
  removeLibraryReference(nodeId: string, field: "images" | "references", assetId: string): void;
}>(null!);

/** A model as `models` lists it, with how a node names it; the canvas needs its name and sizes. */
export interface MediaModel {
  provider: string;
  id: string;
  name: string;
  /** What can be set for it, by input name (aspectRatio, seconds, the model's own). */
  settings: Record<string, Setting>;
  /** Maximum reference images the model accepts (0 when it takes none; undefined when unbounded). */
  maxImages?: number;
  /** What a node without a model of its own runs with. */
  default?: boolean;
}

/** One of a model's settings, as its JSON Schema: the canvas offers choices, numbers and switches. */
export interface Setting {
  type?: string;
  title?: string;
  enum?: unknown[];
  anyOf?: { const?: unknown; title?: string }[];
  minimum?: number;
  maximum?: number;
  default?: unknown;
}
const NAMED: Record<string, string> = { aspectRatio: "canvas.aspectRatio", resolution: "canvas.resolution", seconds: "canvas.seconds" };
/** Where a node keeps a setting: the old app's name for how long, the input's own name for the rest. */
const paramOf = (key: string) => (key === "seconds" ? "duration" : key);
/** How the canvas offers a setting, or nothing for one it can't (text, lists). */
function shapeOf(setting: Setting): { choices: { value: string | number; label: string }[] } | "number" | "switch" | undefined {
  const choices = setting.enum?.map((value) => ({ value, label: String(value) })) ?? setting.anyOf?.map((option) => ({ value: option.const, label: option.title ?? String(option.const) }));
  if (choices?.every((choice) => typeof choice.value === "string" || typeof choice.value === "number")) return { choices: choices as { value: string | number; label: string }[] };
  if (setting.type === "boolean") return "switch";
  if (setting.type === "number" || setting.type === "integer") return "number";
  return undefined;
}

/** A model's settings for a node, kept in its `params`, behind one chip that says the chosen choices. */
function Settings({ node, settings }: { node: CanvasNode; settings: Record<string, Setting> }) {
  const { change } = useContext(Actions);
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const params = (node.data.params ?? {}) as Record<string, unknown>;
  const shown = Object.entries(settings).flatMap(([key, setting]) => {
    const shape = shapeOf(setting);
    return shape ? [{ key, setting, shape, name: NAMED[key] ? t(NAMED[key]) : (setting.title ?? key), value: params[paramOf(key)] ?? setting.default }] : [];
  });
  if (!shown.length) return null;
  const set = (key: string, value: unknown) => void change([{ op: "update", id: node.id, data: { params: { [paramOf(key)]: value } } }]);
  const summary = shown
    .flatMap(({ key, shape, value }) => {
      if (typeof shape === "object") return shape.choices.filter((choice) => choice.value === value).map((choice) => choice.label);
      return key === "seconds" && typeof value === "number" ? [t("canvas.secondsShort", { count: value })] : [];
    })
    .join(" · ");
  return (
    <>
      <button ref={anchor} type="button" className="canvas-chip" aria-label={t("canvas.settings")} aria-expanded={open} onClick={() => setOpen(!open)}>
        <SlidersHorizontal size="xs" />
        {summary && <span>{summary}</span>}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={anchor} placement="bottom-start" label={t("canvas.settings")} className="canvas-settings">
        {shown.map(({ key, setting, shape, name, value }) => (
          <div key={key} className="canvas-setting">
            <span>{name}</span>
            {typeof shape === "object" ? (
              <FilterChips
                label={name}
                options={shape.choices.map((choice) => ({ value: String(choice.value), label: choice.label }))}
                value={value === undefined ? [] : [String(value)]}
                onChange={(picked) => {
                  const choice = shape.choices.find((option) => String(option.value) === picked.at(-1));
                  if (choice && choice.value !== value) set(key, choice.value);
                }}
              />
            ) : shape === "switch" ? (
              <Switch size="sm" label={name} checked={value === true} onChange={(checked) => set(key, checked)} />
            ) : (
              <Input
                key={String(value)}
                size="sm"
                type="number"
                aria-label={name}
                min={setting.minimum}
                max={setting.maximum}
                step={setting.type === "integer" ? 1 : "any"}
                defaultValue={typeof value === "number" ? value : ""}
                onKeyDown={(event) => event.key === "Enter" && !isComposing(event) && event.currentTarget.blur()}
                onBlur={(event) => {
                  const typed = event.currentTarget.value.trim();
                  // Kept within what the model takes, which a model with other limits reads anew.
                  const number = typed === "" ? null : Math.min(setting.maximum ?? Infinity, Math.max(setting.minimum ?? -Infinity, setting.type === "integer" ? Math.round(Number(typed)) : Number(typed)));
                  if (number === null || Number.isFinite(number)) {
                    if (number !== (params[paramOf(key)] ?? null)) set(key, number);
                    else event.currentTarget.value = number === null ? "" : String(number);
                  }
                }}
              />
            )}
          </div>
        ))}
      </Popover>
    </>
  );
}


/** Node types by the kind `models` and `gen` know them as. */
export const GEN_MEDIA: Record<string, string> = { image: "image", video: "video", audio: "audio", "model-3d": "3d" };

const IS_MAC = /Mac/.test(navigator.platform);
const sizeOf = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`);
export const WIDTH = 240;

/** A node's port that was clicked: the menu of nodes to add already connected to it. */
export interface PortMenu {
  node: string;
  port: "source" | "target";
  x: number;
  y: number;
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
export const handles = (
  <>
    <Handle type="target" position={Position.Left} />
    <Handle type="source" position={Position.Right} />
  </>
);

const MEDIA_ICON: Record<string, IconComponent> = { image: Image, video: Film, audio: Music2 };

/** Image, video, audio and 3D nodes, as OhMyGame's: a label above the picture, and under a selected one its form. */
export const MediaNode = memo(function MediaNode({ data: { node, file, missing, run, versions, inputs }, selected }: NodeProps<Shown>) {
  const { readOnly, change, root, placeBeside, tools } = useContext(Actions);
  const [trimming, setTrimming] = useState(false);
  const [viewing, setViewing] = useState(false);
  const filePath = file ? fileOfUrl(file) : undefined;
  const shown = versions?.findIndex((version) => version.assetId === node.data.assetId) ?? -1;
  const show = (index: number) => {
    const to = versions?.[index];
    if (to) void change([{ op: "update", id: node.id, data: { assetId: to.assetId } }]);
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
          <small className="canvas-node-status is-danger" role="status" data-tooltip={run.error}>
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
      {viewing && filePath && <ImageDialog root={root} path={filePath} editable={!readOnly} tools={tools.filter((tool) => tool.media.includes("image"))} onClose={() => setViewing(false)} onSaved={(saved) => (setViewing(false), void placeBeside(node.id, saved))} />}
      <div className={`canvas-media-stage${running ? " is-generating" : ""}`}>
        {file && node.type === "image" && <img src={file} alt="" draggable={false} onDoubleClick={filePath ? () => setViewing(true) : undefined} />}
        {file && node.type === "video" && <video className="nodrag" src={file} controls preload="metadata" />}
        {file && node.type === "audio" && <audio className="canvas-media-audio nodrag" src={file} controls preload="metadata" />}
        {file && tone === "model" && turnable && <ModelView url={file} label={label} interactive={selected} controls={selected} />}
        {file && tone === "model" && !turnable && <span className="canvas-media-file">{decodeURIComponent(file.split("%2F").pop() ?? "")}</span>}
        {missing && !running && (
          <div className="canvas-media-empty" title={missing}>
            <Icon size={34} aria-hidden="true" />
            <strong>{t("canvas.fileMissing")}</strong>
          </div>
        )}
        {!file && !missing && !running && (
          <div className="canvas-media-empty">
            <Icon size={34} aria-hidden="true" />
            <strong>{t(`canvas.none.${tone}`)}</strong>
          </div>
        )}
        {running && <Generating at={run.at} />}
      </div>
      {mediaHandles}
      {selected && !readOnly && <Form node={node} inputs={inputs} running={running} error={run?.status === "failed" ? run.error : undefined} />}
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

/** Under a selected media node, as OhMyGame's: what to make, its inputs, model and shape, and Run. */
function Form({ node, inputs, running, error }: { node: CanvasNode; inputs?: NodeInputs; running: boolean; error?: string }) {
  const { change, run, models, loadModels, openProjectModels, pickReferences, removeLibraryReference } = useContext(Actions);
  const saved = typeof node.data.prompt === "string" ? node.data.prompt : "";
  const [prompt, setPrompt] = useState(saved);
  useEffect(() => setPrompt(saved), [saved]);
  // A long prompt is written in a dialog, the same form made big.
  const [expanded, setExpanded] = useState(false);
  const model = node.data.model as { provider?: string; id?: string } | undefined;
  const save = async () => {
    if (prompt !== saved) await change([{ op: "update", id: node.id, data: { prompt } }]);
  };
  const media = GEN_MEDIA[node.type];
  useEffect(() => {
    if (media) loadModels(media);
  }, [media, loadModels]);
  const list = media ? models(media) : [];
  const options = Array.isArray(list) ? list : [];
  const chosen = options.find((option) => option.provider === model?.provider && option.id === model?.id);
  // A node without a model of its own runs with the default: its settings are that one's.
  const shaped = chosen ?? (model ? undefined : options.find((option) => option.default));
  const modelItems: MenuEntry[] = [
    ...(list === "loading"
      ? [{ label: t("canvas.loadingModels"), disabled: true }]
      : list === "failed"
        ? [{ label: t("canvas.modelsFailed"), disabled: true }]
        : options.length
          ? options.map((option) => ({
              label: option.name,
              checked: option === chosen,
              radio: true,
              onSelect: () => void change([{ op: "update", id: node.id, data: { model: { provider: option.provider, id: option.id } } }]),
            }))
          : [{ label: t("canvas.noModels"), disabled: true }]),
    ...(openProjectModels ? ["separator" as const, { label: t("canvas.projectDefaultModels"), icon: <SlidersHorizontal size="sm" />, onSelect: openProjectModels }] : []),
  ];
  const maxRefs = shaped?.maxImages ?? 14;
  const acceptsRefs = (node.type === "image" || node.type === "video" || node.type === "model-3d") && maxRefs > 0;
  const refCount = inputs?.media.length ?? 0;
  const canAddRefs = acceptsRefs && refCount < maxRefs;
  const hasInputs = Boolean(inputs?.prompt || inputs?.source || refCount);
  const hasLinkedPrompt = Boolean(inputs?.prompt?.text.trim());
  const canRun = Boolean(prompt.trim() || hasLinkedPrompt || (node.type === "model-3d" && refCount));
  const placeholder = inputs?.prompt
    ? t("canvas.promptSupplement")
    : node.type === "model-3d" && refCount
      ? t("canvas.promptOptional")
      : t("canvas.prompt");
  const removeMedia = (item: NodeMediaInput) => {
    if (item.type === "node") {
      void change([{ op: "disconnect", from: item.id, to: node.id }]);
      return;
    }
    const field = node.type === "video" ? "references" : "images";
    removeLibraryReference(node.id, field, item.id);
  };
  const promptPreview = inputs?.prompt?.text.replace(/\s+/g, " ").trim();
  const promptTitle = inputs?.prompt
    ? promptPreview
      ? `${t("canvas.promptFromNode", { title: inputs.prompt.title })}: ${promptPreview.slice(0, 120)}${promptPreview.length > 120 ? "…" : ""}`
      : `${t("canvas.promptFromNode", { title: inputs.prompt.title })} (${t("canvas.emptyUpstream")})`
    : undefined;
  const composer = (
    <div className={`canvas-media-composer nodrag nowheel${expanded ? " is-expanded" : ""}`}>
      {hasInputs && (
        <div className="canvas-media-inputs">
          {inputs?.prompt && (
            <div className={`canvas-input-chip${hasLinkedPrompt ? "" : " is-empty"}`} title={promptTitle}>
              {inputs.prompt.kind === "document" ? <FileText size="xs" aria-hidden="true" /> : <Type size="xs" aria-hidden="true" />}
              <span>{inputs.prompt.title}</span>
              {!hasLinkedPrompt && <small>{t("canvas.emptyUpstream")}</small>}
              <button
                type="button"
                className="canvas-input-remove"
                aria-label={t("canvas.disconnect")}
                title={t("canvas.disconnect")}
                onClick={() => void change([{ op: "disconnect", from: inputs.prompt!.nodeId, to: node.id }])}
              >
                <X size={10} />
              </button>
            </div>
          )}
          {inputs?.source && (
            <div className="canvas-input-chip" title={t("canvas.sourceModel", { title: inputs.source.title })}>
              <Box size="xs" aria-hidden="true" />
              <span>{inputs.source.title}</span>
              <button
                type="button"
                className="canvas-input-remove"
                aria-label={t("canvas.disconnect")}
                title={t("canvas.disconnect")}
                onClick={() => void change([{ op: "disconnect", from: inputs.source!.nodeId, to: node.id }])}
              >
                <X size={10} />
              </button>
            </div>
          )}
          {inputs?.media.length ? (
            <div className="canvas-ref-strip">
              {inputs.media.map((item) => {
                const label = item.type === "node" ? t("canvas.referenceFromNode", { title: item.label }) : item.label;
                const removeLabel = item.type === "node" ? t("canvas.disconnect") : t("canvas.removeReference");
                return (
                  <div key={`${item.type}:${item.id}`} className={`canvas-ref-thumb${item.type === "node" ? " is-linked" : ""}${item.missing ? " is-missing" : ""}`} title={label}>
                    <div className="canvas-ref-thumb-frame">
                      {item.file && item.kind === "image" ? (
                        <img src={item.file} alt={item.label} draggable={false} />
                      ) : item.file && item.kind === "video" ? (
                        <video src={item.file} muted preload="metadata" />
                      ) : item.missing ? (
                        <TriangleAlert size="sm" aria-hidden="true" />
                      ) : item.kind === "video" ? (
                        <Film size="sm" aria-hidden="true" />
                      ) : (
                        <Image size="sm" aria-hidden="true" />
                      )}
                    </div>
                    <button type="button" className="canvas-ref-remove" aria-label={removeLabel} title={removeLabel} onClick={() => removeMedia(item)}>
                      <X size={10} />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      )}
      <div className="canvas-media-prompt-box">
        {!expanded && (
          <IconButton className="canvas-media-expand" size="sm" label={t("canvas.expandPrompt")} onClick={() => setExpanded(true)}>
            <Maximize size="sm" />
          </IconButton>
        )}
        <textarea placeholder={placeholder} value={prompt} onChange={(event) => setPrompt(event.target.value)} onBlur={() => void save()} aria-label={t("canvas.prompt")} rows={expanded ? 16 : 3} autoFocus={expanded} />
      </div>
      {error && <p>{error}</p>}
      <div className="canvas-media-controls">
        {acceptsRefs && (
          <button
            type="button"
            className="canvas-chip canvas-ref-add"
            disabled={!canAddRefs}
            aria-label={canAddRefs ? t("canvas.addReferences") : t("canvas.maxReferences", { max: maxRefs })}
            data-tooltip={canAddRefs ? t("canvas.addReferences") : t("canvas.maxReferences", { max: maxRefs })}
            onClick={() => pickReferences(node, maxRefs)}
          >
            <Image size="xs" />
          </button>
        )}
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
        {shaped && <Settings node={node} settings={shaped.settings} />}
        <button
          type="button"
          aria-label={t("canvas.run")}
          title={t("canvas.run")}
          disabled={running || !canRun}
          onClick={async () => {
            await save();
            setExpanded(false);
            await run(node.id);
          }}
        >
          <ArrowUp size="md" />
        </button>
      </div>
    </div>
  );
  return (
    <div className="canvas-node-auxiliary">
      {expanded ? (
        <Dialog
          open
          size="lg"
          title={t("canvas.promptEditor")}
          onClose={() => {
            void save();
            setExpanded(false);
          }}
        >
          {composer}
        </Dialog>
      ) : (
        composer
      )}
    </div>
  );
}

/** A note on the board, as OhMyGame's: a selected one is written in place; leaving it saves (and Undo takes it back). */
export const TextNode = memo(function TextNode({ data: { node }, selected }: NodeProps<Shown>) {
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
    if (draft !== saved) void change([{ op: "update", id: node.id, data: { text: draft } }]);
  };
  return (
    <div className={`canvas-node canvas-text-node${selected ? " is-selected" : ""}`}>
      <Resizer node={node} selected={selected} />
      <header className="canvas-media-node-label canvas-node-label is-text">
        <Type size={14} aria-hidden="true" />
        <span>{node.title || t("canvas.kind.text")}</span>
      </header>
      <div className="canvas-text-output">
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
export const DocumentNode = memo(function DocumentNode({ data: { node, document }, selected }: NodeProps<Shown>) {
  const { change, readOnly, root, mainDocument, setMain } = useContext(Actions);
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
    if (draft !== saved) void change([{ op: "document", id: node.id, markdown: draft }]);
  };
  const rename = () => {
    const next = name.trim();
    if (!next) setName(title);
    else if (next !== title) void change([{ op: "document", id: node.id, title: next }]);
  };
  const editing = editable && selected && writing;
  return (
    <div className={`canvas-node canvas-text-node canvas-document-node${selected ? " is-selected" : ""}`}>
      <Resizer node={node} selected={selected} />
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
              if (isComposing(event)) return;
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
      <div className="canvas-text-output">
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
              <Markdown text={draft} root={root} />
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

/**
 * The corners and edges a selected text, document, table or group node is sized by, as OhMyGame's: letting go saves
 * the size (and the place, when a left or top edge moved), one change to undo. Not on a phone.
 */
export function Resizer({ node, selected }: { node: CanvasNode; selected: boolean }) {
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
        void change([{ op: "update", id: node.id, ...size, position }]);
      }}
    />
  );
}

export const GroupNode = memo(function GroupNode({ data: { node }, selected }: NodeProps<Shown>) {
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
export const FileNode = memo(function FileNode({ data: { node, stats }, selected }: NodeProps<Shown>) {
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
export const OtherNode = memo(function OtherNode({ data: { node }, selected }: NodeProps<Shown>) {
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
