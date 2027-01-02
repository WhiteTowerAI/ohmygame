// The canvas's nodes as React Flow draws them, and the board's actions they reach through `Actions`.
import type { CanvasBoardData, CanvasNode, CanvasTable, ChatErrorDiagnostics } from "@omg/protocol";
import { Handle, type Node, type NodeProps, NodeResizer, Position, useNodeId } from "@xyflow/react";
import { type CompositionEvent, createContext, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, memo, type PointerEvent as ReactPointerEvent, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { navigate } from "../app.tsx";
import { useCopied } from "../clipboard.ts";
import { fileOfUrl, isLocal, projectClient, useNow } from "../engine.ts";
import { classifyRelayError, findRelayModel, openPlansDialog, useRelayStore } from "../relay-store.ts";
import { openSignIn } from "./account.tsx";
import { formatBytes } from "../format.ts";
import { language, t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { type CanvasMediaKind, filterParamsForSettings, type GenerationMediaKind, mediaNodeSize, missingRequiredSettings, nextChoiceSettingValue, paramOf, type RememberedGenerationSettings, type Setting, shapeOf, shouldSubmitCanvasPrompt, WIDTH } from "./canvas-view.ts";
import { ArrowUp, Ban, Box, Check, ChevronDown, ChevronLeft, ChevronRight, Copy, DangerCircle, ExternalLink, Eye, FileText, Film, Folder, type IconComponent, Image, Maximize, MousePointer2, Music2, Package, Pause, Pencil, Play, Plus, RotateCcw, SlidersHorizontal, Star, StarBold, Stop, TriangleAlert, Type, Volume2, VolumeX, X } from "../icons.ts";
import { ConflictNotice, documentTitle } from "./design.tsx";
import { Button, Dialog, type DialogNav, FilterChips, IconButton, Input, Popover, Spinner, Switch, Textarea } from "../ui/index.ts";
import { Markdown } from "../markdown.tsx";
import { useForegroundVideo, useMediaThumbnail, useNearViewport, useVideoLifecycle } from "../media-thumbnails.ts";
import { pathName, pathParent } from "../paths.ts";
import { LARGE_MODEL_BYTES, ModelDialog, ModelStill, ModelView, viewable } from "./model-view.tsx";
import { AudioDialog, ImageDialog } from "../image-viewer.tsx";
import { AudioPlayer } from "../audio-player.tsx";
import { claimAudioPlayback, confirmAudioPlayback, formatAudioTime, releaseAudioPlayback } from "../audio-waveform.ts";
import { type CanvasMediaPolicy, type CanvasUiSnapshot, type CanvasUiStore, type MediaModelList, NO_TOOLS } from "./canvas-store.ts";
import { displayModelName } from "../providers/icons.ts";
import { useInstalledPlugins } from "../plugin-pages.tsx";
import { type MediaModelExtraOption, MediaModelPicker, MediaProviderMark } from "./media-model-picker.tsx";
import { VideoDialog } from "../video-trimmer.tsx";

/** Compact expandable & copyable error strip for narrow canvas generation nodes. */
function CanvasNodeError({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const { copied, copy } = useCopied();
  const display = text.replace(/\s+/g, " ").trim();
  const isLong = display.length > 72 || text.includes("\n");
  return (
    <div className="canvas-media-error" role="alert">
      <DangerCircle className="canvas-media-error-icon" size="sm" aria-hidden="true" />
      <p className={`canvas-media-error-text${expanded ? " is-expanded" : ""}`} title={expanded ? undefined : display}>
        {expanded ? text.trim() : display}
      </p>
      <div className="canvas-media-error-actions">
        <IconButton
          size="sm"
          className={copied ? "is-copied" : undefined}
          label={t(copied ? "common.copied" : "chat.copyDetails")}
          onClick={() => void copy(text)}
        >
          {copied ? <Check size="xs" /> : <Copy size="xs" />}
        </IconButton>
        {isLong ? (
          <IconButton
            size="sm"
            className={`canvas-media-error-toggle${expanded ? " is-open" : ""}`}
            label={t("chat.showDetails")}
            onClick={() => setExpanded((value) => !value)}
          >
            <ChevronRight size="xs" />
          </IconButton>
        ) : null}
      </div>
    </div>
  );
}

/** One upstream or library reference attached to a media node, resolved for display. */
export interface NodeMediaInput {
  type: "node" | "library";
  /** Connected node id, or library asset id. */
  id: string;
  label: string;
  kind: "image" | "video" | "audio" | "model";
  file?: string;
  /** Project-relative file path when available, used for preview dialogs. */
  path?: string;
  version?: string;
  missing?: boolean;
}

/** Resolved upstream and library inputs shown in a media node's composer. */
export interface NodeInputs {
  prompt?: { nodeId: string; title: string; kind: "text" | "document"; text: string };
  media: NodeMediaInput[];
  source?: { nodeId: string; title: string };
}

/** What a drawn node needs; the canvas's own node stays as the file has it. */
export type Shown = Node<{
  node: CanvasNode;
  file?: string;
  fileBytes?: number;
  fileVersion?: string;
  dimensions?: { width: number; height: number };
  /** The project path of a file the node made that isn't there any more. */
  missing?: string;
  stats?: CanvasBoardData["files"][string];
  run?: CanvasBoardData["runs"][string];
  versions?: CanvasBoardData["versions"][string];
  document?: CanvasBoardData["documents"][string];
  table?: CanvasTable;
  inputs?: NodeInputs;
  /** Whether the board has compatible sibling nodes (or existing links) for this node to pick visually. */
  canPickOnCanvas?: boolean;
  /** True while this node is being Option/Alt-dragged to create a duplicate. */
  altCopying?: boolean;
  /** True on a selected media node while more than one node is selected (keeps node composers collapsed and 3D stills unloaded). */
  multiSelected?: boolean;
}>;

/** Outcome of saving a document node's Markdown via `file_write`. */
export type SaveDocumentResult =
  | { status: "saved"; content: string; merged?: boolean }
  | { status: "conflict" }
  | { status: "failed" };

/** The board's stable actions, for nodes to reach without passing them through React Flow's data. */
export interface CanvasActions {
  boardId: string;
  root: string;
  readOnly: boolean;
  /** Stable per-Board store for reactive UI state nodes subscribe to (renaming, models, tools, main design document, known files). */
  ui: CanvasUiStore;
  /** Changes the board and remembers how to change it back; resolves to the ids it added, or undefined when it failed. */
  change(edits: unknown[]): Promise<string[] | undefined>;
  run(node: string): Promise<void>;
  cancelRun(jobId: string): Promise<void>;
  loadModels(media: string): void;
  /** Puts files made from node `from` (a trimmed video, a crop, a grid's pieces; paths in the project) on the board beside it. */
  placeBeside(from: string, paths: string[]): Promise<void>;
  /** A port of node `node` was clicked at `x`, `y`: offers the nodes that can be added connected to it. */
  openPort(menu: PortMenu): void;
  applyTool(node: string, tool: string, path: string): Promise<void>;
  setMain(filePath: string): Promise<void>;
  /** Saves edited Markdown directly to the referenced project file (`file_write`), merging non-overlapping edits with `base`. */
  saveDocument(filePath: string, content: string, base?: string, notifyOnConflict?: boolean): Promise<SaveDocumentResult>;
  /** Starts inline title editing on `nodeId`. */
  startRename(nodeId: string): void;
  /** Ends inline title editing; persists `next` when defined and non-empty. */
  finishRename(node: CanvasNode, next?: string): void;
  /** Opens a project Markdown file in the Design panel. */
  openDesign?: (filePath: string) => void;
  /** Opens the project's default media models settings dialog on the Models tab. */
  openProjectModels?: () => void;
  /** Opens MediaPicker to attach library reference files to a media node (capped at `max`). */
  pickReferences(node: CanvasNode, max: number, kinds: ("image" | "video" | "audio")[]): void;
  /** Removes a library reference atomically against the latest board state. */
  removeLibraryReference(nodeId: string, field: "images" | "references", assetId: string): void;
  /** Toggles visual "Pick on canvas" reference mode for `nodeId`. */
  togglePickOnCanvas(nodeId: string): void;
  /** Remembers the user's last-chosen generation model & params for a media kind within this session. */
  rememberGeneration(media: GenerationMediaKind, settings: RememberedGenerationSettings): void;
}

export const Actions = createContext<CanvasActions>(null!);

/** Node id currently in visual "Pick on canvas" reference mode, provided synchronously so nodes update in the same render. */
export const PickingOnCanvas = createContext<string | undefined>(undefined);

/** Subscribes to one slice of the Board's UI store; selectors return primitives or stable references so unrelated changes bail out. */
export function useCanvasUi<T>(select: (ui: CanvasUiSnapshot) => T): T {
  const { ui } = useContext(Actions);
  return useSyncExternalStore(ui.subscribe, () => select(ui.snapshot));
}

/** Shared empty list used before a media node's kind is known. */
const EMPTY_MODEL_LIST: MediaModelList = { models: [] };

export type { Setting };
const NAMED: Record<string, string> = {
  aspectRatio: "canvas.aspectRatio",
  resolution: "canvas.resolution",
  seconds: "canvas.seconds",
  format: "canvas.format",
  voice: "canvas.voice",
};

const settingName = (key: string, setting: Setting): string => (NAMED[key] ? t(NAMED[key]) : (setting.title ?? key));

/** A model's settings for a node, kept in its `params`, behind one chip that says the chosen choices. */
function Settings({ node, settings }: { node: CanvasNode; settings: Record<string, Setting> }) {
  const { change, rememberGeneration } = useContext(Actions);
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const params = (node.data.params ?? {}) as Record<string, unknown>;
  const missingKeys = new Set(missingRequiredSettings(params, settings));
  const shown = Object.entries(settings).flatMap(([key, setting]) => {
    const shape = shapeOf(setting);
    return shape ? [{ key, setting, shape, name: settingName(key, setting), value: params[paramOf(key)] ?? setting.default }] : [];
  });
  if (!shown.length) return null;
  const set = (key: string, value: unknown) => {
    const paramKey = paramOf(key);
    const media = GEN_MEDIA[node.type];
    if (media) {
      const nextParams: Record<string, unknown> = { ...params };
      if (value === null || value === undefined) delete nextParams[paramKey];
      else nextParams[paramKey] = value;
      const filtered = filterParamsForSettings(nextParams, settings);
      const currentModel = node.data.model as { provider?: string; id?: string } | undefined;
      rememberGeneration(media, {
        ...(currentModel?.provider && currentModel?.id ? { model: { provider: currentModel.provider, id: currentModel.id } } : {}),
        ...(Object.keys(filtered).length ? { params: filtered } : {}),
      });
    }
    void change([{ op: "update", id: node.id, data: { params: { [paramKey]: value } } }]);
  };
  const summaryParts = shown.flatMap(({ key, shape, value }) => {
    if (typeof shape === "object") return shape.choices.filter((choice) => choice.value === value).map((choice) => choice.label);
    return key === "seconds" && typeof value === "number" ? [t("canvas.secondsShort", { count: value })] : [];
  });
  const missingLabels = shown.filter(({ key }) => missingKeys.has(key)).map(({ name }) => t("canvas.chooseSetting", { name }));
  const summary = [...missingLabels, ...summaryParts].join(" · ");
  const hasMissingRequired = missingKeys.size > 0;
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={`canvas-chip${hasMissingRequired ? " is-required" : ""}`}
        aria-label={t("canvas.settings")}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <SlidersHorizontal size="xs" />
        {summary && <span>{summary}</span>}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={anchor} placement="bottom-start" label={t("canvas.settings")} className="canvas-settings">
        {shown.map(({ key, setting, shape, name, value }) => (
          <div key={key} className="canvas-setting">
            <span className="canvas-setting-label">
              {name}
              {setting.required ? (
                <span className="canvas-setting-required" aria-hidden="true">
                  *
                </span>
              ) : null}
            </span>
            {typeof shape === "object" ? (
              <FilterChips
                label={name}
                options={shape.choices.map((choice) => ({ value: String(choice.value), label: choice.label }))}
                value={value === undefined ? [] : [String(value)]}
                onChange={(picked) => {
                  const next = nextChoiceSettingValue(setting, shape.choices, value, picked);
                  if (next !== undefined) set(key, next);
                }}
              />
            ) : shape === "switch" ? (
              <Switch size="sm" label={name} checked={value === true} onChange={(checked) => set(key, checked)} />
            ) : (
              <NumericSettingInput
                name={name}
                value={value}
                currentParam={params[paramOf(key)]}
                minimum={setting.minimum}
                maximum={setting.maximum}
                integer={setting.type === "integer"}
                onCommit={(number) => set(key, number)}
              />
            )}
          </div>
        ))}
      </Popover>
    </>
  );
}


function NumericSettingInput({
  name,
  value,
  currentParam,
  minimum,
  maximum,
  integer,
  onCommit,
}: {
  name: string;
  value: unknown;
  currentParam: unknown;
  minimum?: number;
  maximum?: number;
  integer: boolean;
  onCommit: (next: number | null) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const formatted = typeof value === "number" ? String(value) : "";
  // Sync external SSE param updates without remounting the input while the person is typing.
  useEffect(() => {
    const el = inputRef.current;
    if (el && window.document.activeElement !== el) el.value = formatted;
  }, [formatted]);
  return (
    <Input
      ref={inputRef}
      size="sm"
      type="number"
      aria-label={name}
      min={minimum}
      max={maximum}
      step={integer ? 1 : "any"}
      defaultValue={formatted}
      onKeyDown={(event) => event.key === "Enter" && !isComposing(event) && event.currentTarget.blur()}
      onBlur={(event) => {
        const typed = event.currentTarget.value.trim();
        // Kept within what the model takes, which a model with other limits reads anew.
        const number =
          typed === ""
            ? null
            : Math.min(maximum ?? Infinity, Math.max(minimum ?? -Infinity, integer ? Math.round(Number(typed)) : Number(typed)));
        if (number === null || Number.isFinite(number)) {
          if (number !== (currentParam ?? null)) onCommit(number);
          else event.currentTarget.value = number === null ? "" : String(number);
        }
      }}
    />
  );
}

/** Node types by the kind `models` and `gen` know them as. */
export const GEN_MEDIA: Record<string, GenerationMediaKind> = { image: "image", video: "video", audio: "audio", "model-3d": "3d" };

const TEXT_AUTOSAVE_DELAY_MS = 800;

const pageHideHandlers = new Set<() => void>();
const pageHiddenHandlers = new Set<() => void>();
let flushListenersAttached = false;

const dispatchPageHide = () => {
  for (const fn of pageHideHandlers) fn();
};
const dispatchPageVisibility = () => {
  if (!window.document.hidden) return;
  for (const fn of pageHiddenHandlers) fn();
};

/** Shares a single pair of `pagehide`/`visibilitychange` listeners across all mounted TextNode and DocumentNode editors. */
function registerPageFlush(onPageHide: () => void, onHidden: () => void): () => void {
  pageHideHandlers.add(onPageHide);
  pageHiddenHandlers.add(onHidden);
  if (!flushListenersAttached) {
    flushListenersAttached = true;
    window.addEventListener("pagehide", dispatchPageHide);
    window.document.addEventListener("visibilitychange", dispatchPageVisibility);
  }
  return () => {
    pageHideHandlers.delete(onPageHide);
    pageHiddenHandlers.delete(onHidden);
    if (flushListenersAttached && pageHideHandlers.size === 0 && pageHiddenHandlers.size === 0) {
      flushListenersAttached = false;
      window.removeEventListener("pagehide", dispatchPageHide);
      window.document.removeEventListener("visibilitychange", dispatchPageVisibility);
    }
  };
}

/**
 * Debounced auto-save for canvas text/prompt fields (~800ms after typing pauses, paused during IME composition,
 * flushed on blur, unmount, `pagehide`, and `visibilitychange` when hidden, with double-commit deduplication).
 */
function useDebouncedCommit({
  saved,
  commit,
  resetKey,
  disabled = false,
  isActive,
}: {
  saved: string;
  commit: (value: string) => Promise<unknown> | void;
  resetKey: string;
  disabled?: boolean;
  isActive?: () => boolean;
}) {
  const [value, setValue] = useState(saved);
  const valueRef = useRef(saved);
  const lastCommittedRef = useRef(saved);
  const composingRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const inFlightRef = useRef<Promise<boolean>>(undefined);
  const commitRef = useRef(commit);
  const disabledRef = useRef(disabled);
  const isActiveRef = useRef(isActive);
  const prevKeyRef = useRef(resetKey);
  const latestRef = useRef({ saved, commit, disabled, isActive });
  latestRef.current = { saved, commit, disabled, isActive };

  const sameKey = prevKeyRef.current === resetKey;
  if (sameKey) {
    commitRef.current = commit;
    disabledRef.current = disabled;
    isActiveRef.current = isActive;
  }

  const cancelTimer = () => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
  };

  const flush = (): Promise<boolean> => {
    cancelTimer();
    if (disabledRef.current) return Promise.resolve(true);
    const next = valueRef.current;
    if (next === lastCommittedRef.current) {
      return inFlightRef.current ?? Promise.resolve(true);
    }
    const previous = lastCommittedRef.current;
    lastCommittedRef.current = next;
    const promise = Promise.resolve(commitRef.current(next))
      .then((outcome) => {
        if (outcome === undefined) {
          if (lastCommittedRef.current === next) lastCommittedRef.current = previous;
          return false;
        }
        return true;
      })
      .catch(() => {
        if (lastCommittedRef.current === next) lastCommittedRef.current = previous;
        return false;
      })
      .finally(() => {
        if (inFlightRef.current === promise) inFlightRef.current = undefined;
      });
    inFlightRef.current = promise;
    return promise;
  };
  const flushRef = useRef(flush);
  flushRef.current = flush;

  const schedule = () => {
    cancelTimer();
    if (disabledRef.current || composingRef.current) return;
    if (valueRef.current === lastCommittedRef.current) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      if (!composingRef.current) void flushRef.current();
    }, TEXT_AUTOSAVE_DELAY_MS);
  };
  const scheduleRef = useRef(schedule);
  scheduleRef.current = schedule;

  // Declared before the `[resetKey, saved]` sync effect so when `resetKey` changes, cleanup flushes the
  // previous node through its own `commitRef` before setup swaps refs and resets local state to the new `saved`.
  useEffect(() => {
    if (prevKeyRef.current !== resetKey) {
      const next = latestRef.current;
      prevKeyRef.current = resetKey;
      commitRef.current = next.commit;
      disabledRef.current = next.disabled;
      isActiveRef.current = next.isActive;
      cancelTimer();
      inFlightRef.current = undefined;
      composingRef.current = false;
      valueRef.current = next.saved;
      lastCommittedRef.current = next.saved;
      setValue(next.saved);
    }
    const unregister = registerPageFlush(
      () => void flushRef.current(),
      () => {
        if (!composingRef.current) void flushRef.current();
      },
    );
    return () => {
      unregister();
      void flushRef.current();
    };
  }, [resetKey]);

  useEffect(() => {
    // Own commit echoing back from optimistic patch or reload: preserve any newer characters typed meanwhile.
    if (saved === lastCommittedRef.current) return;
    const dirty = valueRef.current !== lastCommittedRef.current;
    if (!dirty || !isActiveRef.current?.()) {
      cancelTimer();
      valueRef.current = saved;
      lastCommittedRef.current = saved;
      setValue(saved);
    } else if (saved === valueRef.current) {
      cancelTimer();
      lastCommittedRef.current = saved;
    } else if (!inFlightRef.current) {
      // Server now holds an external edit while the user is actively editing a draft: advance baseline and schedule commit.
      lastCommittedRef.current = saved;
      scheduleRef.current();
    }
  }, [resetKey, saved]);

  return {
    value: sameKey ? value : saved,
    onChange: (next: string) => {
      valueRef.current = next;
      setValue(next);
      schedule();
    },
    onCompositionStart: () => {
      composingRef.current = true;
      cancelTimer();
    },
    onCompositionEnd: (event: CompositionEvent<HTMLTextAreaElement>) => {
      composingRef.current = false;
      const next = event.currentTarget.value;
      if (next !== valueRef.current) {
        valueRef.current = next;
        setValue(next);
      }
      schedule();
    },
    flush,
  };
}

const MEDIA_EXTENSIONS: [RegExp, CanvasMediaKind][] = [
  [/\.(?:png|jpe?g|webp|gif|svg)$/i, "image"],
  [/\.(?:mp4|webm|mov)$/i, "video"],
  [/\.(?:mp3|wav|ogg|m4a)$/i, "audio"],
  [/\.(?:glb|gltf|fbx|obj)$/i, "model"],
];

const normalizeMediaKind = (value: unknown): CanvasMediaKind | undefined =>
  value === "image" || value === "video" || value === "audio" || value === "model" ? value : value === "model-3d" || value === "animate-3d" ? "model" : undefined;

/** Media kind inferred from a project file path's extension, or undefined for non-media files. */
export const mediaKindOfPath = (filePath: string | undefined): CanvasMediaKind | undefined =>
  filePath ? MEDIA_EXTENSIONS.find(([pattern]) => pattern.test(filePath))?.[1] : undefined;

/** Resolved media kind for generation media nodes and `asset` media nodes, or undefined for non-media nodes. */
export function mediaKind(node: CanvasNode, filePath?: string): CanvasMediaKind | undefined {
  return node.type === "asset" ? (normalizeMediaKind(node.data.mediaType) ?? mediaKindOfPath(filePath)) : normalizeMediaKind(node.type);
}

const IS_MAC = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);

/** Inline editable node title: double-click (or context-menu Rename) edits in place; Enter commits, Escape cancels. */
function InlineNodeTitle({ node, label, placeholder, title, className }: { node: CanvasNode; label: string; placeholder?: string; title?: string; className?: string }) {
  const { readOnly, startRename, finishRename } = useContext(Actions);
  const renaming = useCanvasUi((ui) => ui.renamingId === node.id);
  const editing = !readOnly && renaming;
  const cancelled = useRef(false);
  const committed = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      cancelled.current = false;
      committed.current = false;
      inputRef.current?.select();
    }
  }, [editing]);

  if (editing) {
    return (
      <input
        ref={inputRef}
        className={`canvas-node-rename nodrag nopan nokey${className ? ` ${className}` : ""}`}
        aria-label={t("canvas.renameNode")}
        placeholder={placeholder ?? label}
        autoFocus
        maxLength={200}
        defaultValue={label}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onBlur={(event) => {
          if (committed.current) return;
          committed.current = true;
          if (cancelled.current) {
            finishRename(node, undefined);
            return;
          }
          const value = event.currentTarget.value.trim();
          const unchanged = value === label.trim() && !(node.type === "document" && Boolean(node.title));
          finishRename(node, !value || unchanged ? undefined : [...value].slice(0, 200).join(""));
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (isComposing(event)) return;
          if (event.key !== "Enter" && event.key !== "Escape") return;
          event.preventDefault();
          const input = event.currentTarget;
          if (event.key === "Escape") {
            cancelled.current = true;
            input.value = label;
          }
          const host = input.closest<HTMLElement>(".react-flow__node");
          input.blur();
          host?.focus({ preventScroll: true });
        }}
      />
    );
  }
  return (
    <span
      className={className}
      title={node.description ? undefined : (title ?? label)}
      onDoubleClick={
        !readOnly
          ? (event) => {
              event.stopPropagation();
              startRename(node.id);
            }
          : undefined
      }
    >
      {label}
    </span>
  );
}

/** A node's port that was clicked or dragged to blank canvas: the menu of nodes to add already connected to it. */
export interface PortMenu {
  node: string;
  port: "source" | "target";
  x: number;
  y: number;
  /** Flow coordinates where a port drag was dropped on blank canvas. */
  at?: { x: number; y: number };
}

/** A node's connection point, as OhMyGame's: drag it onto another node to connect them, or click it for a node to add connected. */
function Port({ type, className = "" }: { type: "source" | "target"; className?: string }) {
  const node = useNodeId();
  const { readOnly, openPort } = useContext(Actions);
  const pickingOnCanvas = useContext(PickingOnCanvas);
  const disabled = readOnly || Boolean(pickingOnCanvas);
  const down = useRef<{ x: number; y: number }>(undefined);
  const label = t(type === "target" ? "canvas.addContext" : "canvas.continueFromNode");
  const open = (x: number, y: number) => node && !disabled && openPort({ node, port: type, x, y });
  return (
    <Handle
      type={type}
      position={type === "target" ? Position.Left : Position.Right}
      className={`canvas-port ${className}`}
      isConnectable={!disabled}
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-disabled={disabled}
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
// Static `asset` nodes are media sources only: keep a passive left handle for any existing board edges, without a + input port.
const assetHandles = (
  <>
    <Handle type="target" position={Position.Left} className="canvas-port canvas-media-input-handle" isConnectable={false} aria-disabled="true" aria-hidden="true" tabIndex={-1} />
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

/** Defers cold heavy media work (3D stills, video posters, audio waveforms) while viewport settles, moves, or shows overview. */
const shouldDeferCanvasMedia = (policy: CanvasMediaPolicy, selected: boolean): boolean =>
  !policy.ready || policy.moving || (policy.zoomTier === "overview" && !selected);

/**
 * Canvas image stage: renders bounded 320px/640px cached thumbnails by zoom tier so large boards don't decode
 * gigabytes of full-res RGBA, and seamlessly upgrades to the original image only when zoomed in close (`detail`).
 */
function CanvasImageStage({
  file,
  fileBytes,
  dimensions,
  onDimensions,
  onOpen,
}: {
  file: string;
  fileBytes?: number;
  dimensions?: { width: number; height: number };
  onDimensions?: (width: number, height: number) => void;
  onOpen?: () => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const mediaPolicy = useCanvasUi((ui) => ui.mediaPolicy);
  const [fullLoadedFile, setFullLoadedFile] = useState<string>();
  const [fullFailedFile, setFullFailedFile] = useState<string>();

  const thumbMaxDim = mediaPolicy.zoomTier === "normal" || mediaPolicy.zoomTier === "detail" ? 640 : 320;
  const deferCold = !mediaPolicy.ready || mediaPolicy.moving;
  const knownMaxDim = dimensions ? Math.max(dimensions.width, dimensions.height) : undefined;

  // Keep the thumbnail hook active while near the viewport so zooming back out from detail swaps to the warm
  // thumbnail on the same render frame with zero IntersectionObserver delay or blank flash.
  const thumb = useMediaThumbnail(stageRef, file, "image", {
    bytes: fileBytes,
    knownMaxDim,
    maxDim: thumbMaxDim,
    rootMargin: "240px",
    trackExit: true,
    deferCold,
  });

  const fullFailed = fullFailedFile === file;
  const keepFull = !fullFailed && fullLoadedFile === file && mediaPolicy.zoomTier === "detail" && thumb.near;
  const wantsFull =
    !fullFailed &&
    (keepFull || (mediaPolicy.zoomTier === "detail" && mediaPolicy.ready && !mediaPolicy.moving && thumb.near));
  const showFull = wantsFull && !thumb.passthrough;
  const fullReady = showFull && fullLoadedFile === file;
  const showFallback = !fullFailed && thumb.failed && !thumb.missing && !showFull;
  const showThumb = Boolean(thumb.src && !fullReady);

  return (
    <div ref={stageRef} className="canvas-image-stage" onDoubleClick={onOpen}>
      {showThumb && (
        <img
          src={thumb.src}
          alt=""
          draggable={false}
          decoding="async"
          onLoad={(event) => {
            if (thumb.passthrough) onDimensions?.(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight);
          }}
        />
      )}
      {(showFull || showFallback) && (
        <img
          src={file}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={(event) => {
            onDimensions?.(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight);
            if (showFull) setFullLoadedFile(file);
          }}
          onError={() => setFullFailedFile(file)}
        />
      )}
      {!showThumb && !showFull && !showFallback && <Image size={34} className="canvas-video-mark" aria-hidden="true" />}
    </div>
  );
}

/** Canvas video stage: shows a bounded WebP poster when idle and only mounts a live `<video>` while playing. */
function CanvasVideoStage({
  file,
  label,
  selected = false,
  suspended = false,
  onDimensions,
  onOpen,
}: {
  file: string;
  label: string;
  selected?: boolean;
  suspended?: boolean;
  onDimensions?: (width: number, height: number) => void;
  onOpen?: () => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  const scrubbingRef = useRef(false);
  const mediaPolicy = useCanvasUi((ui) => ui.mediaPolicy);
  const near = useNearViewport(stageRef, { rootMargin: "200px", trackExit: true });
  const [activeFile, setActiveFile] = useState<string>();
  const [isPlaying, setIsPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [metaDuration, setMetaDuration] = useState<number>();
  const [currentTime, setCurrentTime] = useState(0);
  const [scrubRatio, setScrubRatio] = useState<number>();
  const active = activeFile === file && near && !suspended;
  const deferCold = shouldDeferCanvasMedia(mediaPolicy, selected);
  const thumb = useMediaThumbnail(stageRef, file, "video", {
    rootMargin: "200px",
    trackExit: true,
    active: !active && !suspended,
    deferCold,
  });
  useVideoLifecycle(videoRef, active ? file : undefined);
  useForegroundVideo(active && isPlaying);

  const duration = metaDuration ?? (thumb.duration !== undefined && thumb.duration > 0 ? thumb.duration : undefined);
  const seekable = duration !== undefined && Number.isFinite(duration) && duration > 0;

  useEffect(() => {
    setMetaDuration(undefined);
    setCurrentTime(0);
    setScrubRatio(undefined);
    setIsPlaying(false);
    scrubbingRef.current = false;
  }, [file]);

  // Clear any in-progress scrub whenever the active inline player unmounts (e.g., dragging to 100% triggers `ended` before pointerup).
  useEffect(() => {
    if (active) return;
    scrubbingRef.current = false;
    setScrubRatio(undefined);
    setIsPlaying(false);
  }, [active]);

  useEffect(() => {
    if ((!near || suspended) && activeFile) setActiveFile(undefined);
  }, [near, suspended, activeFile]);

  // Coordinate inline video playback with the workspace-wide single-active audio/media coordinator.
  useEffect(() => {
    if (!active) return;
    const el = videoRef.current;
    if (!el) return;
    claimAudioPlayback(el);
    return () => releaseAudioPlayback(el);
  }, [active, file]);

  // Smooth 60 fps progress updates while playing.
  useEffect(() => {
    if (!active || !isPlaying) return;
    let frame = 0;
    const tick = () => {
      const el = videoRef.current;
      if (el && !scrubbingRef.current) setCurrentTime(el.currentTime);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [active, isPlaying]);

  const togglePlay = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.paused) {
      if (duration && el.currentTime >= duration - 0.02) el.currentTime = 0;
      claimAudioPlayback(el);
      void el.play().catch(() => {
        releaseAudioPlayback(el);
        setIsPlaying(false);
      });
    } else {
      el.pause();
    }
  }, [duration]);

  const seekToRatio = useCallback(
    (ratio: number) => {
      const clamped = Math.min(1, Math.max(0, ratio));
      const el = videoRef.current;
      if (!el) return;
      const total = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : duration;
      if (!total || total <= 0) return;
      const nextTime = clamped * total;
      if (Number.isFinite(el.duration) && el.duration > 0) el.currentTime = nextTime;
      setCurrentTime(nextTime);
    },
    [duration],
  );

  const ratioFromClientX = (clientX: number): number => {
    const rect = progressRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  };

  const onProgressPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !seekable) return;
    event.stopPropagation();
    scrubbingRef.current = true;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Best-effort capture; pointerup still fires on the element.
    }
    const ratio = ratioFromClientX(event.clientX);
    setScrubRatio(ratio);
    seekToRatio(ratio);
  };

  const onProgressPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return;
    event.stopPropagation();
    const ratio = ratioFromClientX(event.clientX);
    setScrubRatio(ratio);
    seekToRatio(ratio);
  };

  const finishScrub = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return;
    event.stopPropagation();
    scrubbingRef.current = false;
    const ratio = ratioFromClientX(event.clientX);
    setScrubRatio(undefined);
    seekToRatio(ratio);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Already released.
    }
  };

  const onProgressKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      togglePlay();
      return;
    }
    const isSeekKey = event.key === "ArrowRight" || event.key === "ArrowUp" || event.key === "ArrowLeft" || event.key === "ArrowDown" || event.key === "Home" || event.key === "End";
    if (!isSeekKey) return;
    event.preventDefault();
    event.stopPropagation();
    if (!seekable) return;
    const total = duration;
    const step = Math.min(total < 10 ? 0.5 : 5, Math.max(0.05, total / 10));
    let next = currentTime;
    if (event.key === "ArrowRight" || event.key === "ArrowUp") next = Math.min(total, currentTime + step);
    else if (event.key === "ArrowLeft" || event.key === "ArrowDown") next = Math.max(0, currentTime - step);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = total;
    seekToRatio(next / total);
  };

  const progress = scrubRatio ?? (duration && duration > 0 ? Math.min(1, Math.max(0, currentTime / duration)) : 0);
  const shownTime = scrubRatio !== undefined && duration ? scrubRatio * duration : currentTime;

  return (
    <div
      ref={stageRef}
      className={`canvas-video-stage${active ? " is-active" : ""}${active && !isPlaying ? " is-paused" : ""}`}
      onDoubleClick={
        onOpen
          ? (event) => {
              if ((event.target as HTMLElement).closest(".canvas-video-controls, .canvas-video-play")) return;
              event.stopPropagation();
              onOpen();
            }
          : undefined
      }
    >
      {active ? (
        <>
          <video
            key={file}
            ref={videoRef}
            className="nodrag"
            src={file}
            autoPlay
            playsInline
            muted={muted}
            preload="metadata"
            onClick={(event) => {
              event.stopPropagation();
              togglePlay();
            }}
            onLoadedMetadata={(event) => {
              const el = event.currentTarget;
              onDimensions?.(el.videoWidth, el.videoHeight);
              if (Number.isFinite(el.duration) && el.duration > 0) setMetaDuration(el.duration);
            }}
            onDurationChange={(event) => {
              const d = event.currentTarget.duration;
              if (Number.isFinite(d) && d > 0) setMetaDuration(d);
            }}
            onPlay={(event) => setIsPlaying(confirmAudioPlayback(event.currentTarget))}
            onPause={(event) => {
              if (!event.currentTarget.paused) return;
              releaseAudioPlayback(event.currentTarget);
              setIsPlaying(false);
            }}
            onEnded={(event) => {
              releaseAudioPlayback(event.currentTarget);
              setIsPlaying(false);
              setCurrentTime(0);
              setActiveFile(undefined);
            }}
            onTimeUpdate={(event) => {
              if (!scrubbingRef.current) setCurrentTime(event.currentTarget.currentTime);
            }}
          />
          <div className="canvas-video-controls nodrag nopan" onPointerDown={(event) => event.stopPropagation()}>
            <div
              ref={progressRef}
              className={`canvas-video-progress${seekable ? "" : " is-disabled"}`}
              role="slider"
              tabIndex={seekable ? 0 : undefined}
              aria-disabled={seekable ? undefined : true}
              aria-label={t("audio.videoSeek")}
              aria-valuemin={0}
              aria-valuemax={seekable ? Math.round(duration * 10) / 10 : 0}
              aria-valuenow={seekable ? Math.round(shownTime * 10) / 10 : 0}
              aria-valuetext={`${formatAudioTime(shownTime, duration)} / ${seekable ? formatAudioTime(duration, duration) : "--:--"}`}
              onPointerDown={onProgressPointerDown}
              onPointerMove={onProgressPointerMove}
              onPointerUp={finishScrub}
              onPointerCancel={finishScrub}
              onKeyDown={onProgressKeyDown}
            >
              <div className="canvas-video-progress-rail">
                <div className="canvas-video-progress-fill" style={{ width: `${progress * 100}%` }} />
              </div>
            </div>
            <div className="canvas-video-controls-row">
              <button
                type="button"
                className="canvas-video-ctrl"
                aria-label={t(isPlaying ? "assets.pause" : "assets.play")}
                title={t(isPlaying ? "assets.pause" : "assets.play")}
                onClick={(event) => {
                  event.stopPropagation();
                  togglePlay();
                }}
              >
                {isPlaying ? <Pause size={12} /> : <Play size={12} />}
              </button>
              <span className="canvas-video-time">
                {formatAudioTime(shownTime, duration)}
                <span className="canvas-video-time-total"> / {duration !== undefined ? formatAudioTime(duration, duration) : "--:--"}</span>
              </span>
              <button
                type="button"
                className="canvas-video-ctrl is-mute"
                aria-label={t(muted ? "audio.unmute" : "audio.mute")}
                title={t(muted ? "audio.unmute" : "audio.mute")}
                aria-pressed={muted}
                onClick={(event) => {
                  event.stopPropagation();
                  setMuted((value) => !value);
                }}
              >
                {muted ? <VolumeX size="xs" /> : <Volume2 size="xs" />}
              </button>
            </div>
          </div>
        </>
      ) : (
        <>
          {thumb.src ? (
            <img src={thumb.src} alt={label} draggable={false} decoding="async" />
          ) : (
            <Film size={34} className="canvas-video-mark" aria-hidden="true" />
          )}
          {thumb.duration !== undefined && thumb.duration > 0 && (
            <span className="canvas-video-duration">{formatAudioTime(thumb.duration, thumb.duration)}</span>
          )}
          <button
            type="button"
            className="canvas-video-play nodrag"
            aria-label={t("assets.play")}
            title={t("assets.play")}
            onClick={(event) => {
              event.stopPropagation();
              setActiveFile(file);
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <Play size="md" aria-hidden="true" />
          </button>
        </>
      )}
    </div>
  );
}

/** Canvas 3D model stage: stays a lightweight cached still while idle/selected/dragging; activates live WebGL on demand. */
function CanvasModelStage({
  file,
  version,
  label,
  selected = false,
  active,
  suspended,
  autoLive,
  onOpen,
}: {
  file: string;
  version: string;
  label: string;
  selected?: boolean;
  active: boolean;
  suspended?: boolean;
  autoLive?: boolean;
  onOpen?: () => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const mediaPolicy = useCanvasUi((ui) => ui.mediaPolicy);
  const near = useNearViewport(stageRef, { rootMargin: "200px", trackExit: true });
  const [liveFile, setLiveFile] = useState<string | undefined>(() => (autoLive ? file : undefined));
  const wasActive = useRef(active);
  const live = liveFile === file && active && near && !suspended;
  const deferCold = shouldDeferCanvasMedia(mediaPolicy, selected);

  useEffect(() => {
    const deselected = wasActive.current && !active;
    wasActive.current = active;
    if ((deselected || !near || suspended) && liveFile) setLiveFile(undefined);
  }, [active, near, suspended, liveFile]);

  return (
    <div ref={stageRef} className="canvas-model-stage" onDoubleClick={!live ? onOpen : undefined}>
      {live ? (
        <ModelView url={file} label={label} posterVersion={version} />
      ) : (
        <>
          <ModelStill url={file} version={version} deferCold={deferCold} />
          <button
            type="button"
            className="canvas-model-interact nodrag"
            aria-label={t("modelView.interact")}
            title={t("modelView.interact")}
            onClick={() => setLiveFile(file)}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <RotateCcw size="xs" aria-hidden="true" />
            <span>{t("modelView.interact")}</span>
          </button>
        </>
      )}
    </div>
  );
}

/** Canvas audio stage: defers cold waveform decoding during overview or active pan/zoom while keeping playback instant. */
function CanvasAudioStage({
  file,
  fileName,
  fileBytes,
  selected,
  suspended,
  spaceShortcut,
  onOpen,
}: {
  file: string;
  fileName: string;
  fileBytes?: number;
  selected: boolean;
  suspended: boolean;
  spaceShortcut?: "tap";
  onOpen?: () => void;
}) {
  const mediaPolicy = useCanvasUi((ui) => ui.mediaPolicy);
  const deferDecode = shouldDeferCanvasMedia(mediaPolicy, selected);
  return (
    <AudioPlayer
      key={file}
      variant="card"
      src={file}
      fileName={fileName}
      fileBytes={fileBytes}
      suspended={suspended}
      deferDecode={deferDecode}
      spaceShortcut={spaceShortcut}
      onOpen={onOpen}
    />
  );
}

/** Reference chip thumbnail for image inputs in the selected node composer without decoding full-res originals for 44px chips. */
function ReferenceImageThumb({ url, label }: { url: string; label: string }) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const thumb = useMediaThumbnail(boxRef, url, "image", { rootMargin: "120px", trackExit: true });
  return (
    <span ref={boxRef} className="canvas-media-reference-thumb">
      {thumb.src ? <img src={thumb.src} alt={label} draggable={false} decoding="async" /> : <Image size="md" aria-hidden="true" />}
    </span>
  );
}

/** Reference chip thumbnail for video inputs in the selected node composer without holding a live `<video>` decoder. */
function ReferenceVideoThumb({ url, label }: { url: string; label: string }) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const thumb = useMediaThumbnail(boxRef, url, "video", { rootMargin: "120px", trackExit: true });
  return (
    <span ref={boxRef} className="canvas-media-reference-thumb">
      {thumb.src ? <img src={thumb.src} alt={label} draggable={false} decoding="async" /> : <Film size="md" aria-hidden="true" />}
    </span>
  );
}

/** Image, video, audio, 3D and media `asset` nodes: a label above the media stage, and a form under selected generation nodes. */
export const MediaNode = memo(function MediaNode({ data: { node, file, fileBytes, fileVersion: version, dimensions, missing, run, versions, inputs, canPickOnCanvas, altCopying, multiSelected }, selected }: NodeProps<Shown>) {
  const { readOnly, change, root, placeBeside } = useContext(Actions);
  const [viewing, setViewing] = useState(false);
  const renaming = useCanvasUi((ui) => ui.renamingId === node.id);
  const picking = Boolean(useContext(PickingOnCanvas));
  const tools = useCanvasUi((ui) => (viewing ? ui.tools : NO_TOOLS));
  const [loadedLargeFile, setLoadedLargeFile] = useState<string>();
  const [intrinsic, setIntrinsic] = useState<{ file?: string; width: number; height: number }>();
  const filePath = file ? fileOfUrl(file) : undefined;
  const shown = versions?.findIndex((entry) => entry.assetId === node.data.assetId) ?? -1;
  const shownVersion = shown >= 0 ? versions?.[shown] : undefined;
  const show = (index: number) => {
    const to = versions?.[index];
    if (to) void change([{ op: "update", id: node.id, data: { assetId: to.assetId } }]);
  };
  const kind = mediaKind(node, filePath ?? missing) ?? "model";
  const generatable = Boolean(GEN_MEDIA[node.type]);
  const Icon = MEDIA_ICON[kind] ?? Box;
  const label = node.title || t(`canvas.kind.${kind}`);
  const running = run?.status === "running";
  const byAgent = shownVersion?.by === "agent" || (running && run?.by === "agent");
  // Selecting or dragging a 3D node keeps its lightweight still; live WebGL mounts on explicit interaction.
  const turnable = Boolean(filePath && viewable(filePath));
  const largeModelGate = Boolean(file && kind === "model" && turnable && (fileBytes ?? 0) > LARGE_MODEL_BYTES && loadedLargeFile !== file);
  const modelActive = Boolean(file && kind === "model" && turnable && !largeModelGate && selected && !multiSelected);
  const pixelDims = kind === "image" || kind === "video" ? (dimensions ?? (intrinsic && intrinsic.file === file ? { width: intrinsic.width, height: intrinsic.height } : undefined)) : undefined;
  const params = (node.data.params ?? {}) as Record<string, unknown>;
  const stageSize = mediaNodeSize(kind, pixelDims, params.aspectRatio);
  const rememberDims = (width: number, height: number) => {
    if (dimensions || width <= 0 || height <= 0) return;
    setIntrinsic((prev) => (prev && prev.file === file && prev.width === width && prev.height === height ? prev : { file, width, height }));
  };
  return (
    <div
      className={`canvas-node canvas-media-node${generatable ? " canvas-generation-media-node" : ""}${selected ? " is-selected" : ""}${altCopying ? " is-alt-copying" : ""}`}
      style={{ "--canvas-media-width": `${stageSize.width}px`, "--canvas-media-height": `${stageSize.height}px` } as CSSProperties}
    >
      <header className={`canvas-media-node-label canvas-node-label is-${kind}`} data-tooltip={node.description || undefined}>
        <Icon size={14} aria-hidden="true" />
        <InlineNodeTitle node={node} label={label} placeholder={t(`canvas.kind.${kind}`)} />
        {pixelDims && !renaming && (
          <small className="canvas-node-dimensions">
            {pixelDims.width}×{pixelDims.height}
          </small>
        )}
        {byAgent && !renaming && (
          <small className="canvas-node-status is-agent" title={t("canvas.generatedByAgent")}>
            {t("canvas.agent")}
          </small>
        )}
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
        {(kind === "image" || kind === "video" || kind === "audio") && filePath && (
          <button type="button" className="canvas-node-open nodrag" aria-label={t("imageViewer.open", { name: label })} title={t("imageViewer.open", { name: label })} onClick={() => setViewing(true)}>
            <Maximize size="xs" />
          </button>
        )}
        {kind === "model" && turnable && file && (
          <button type="button" className="canvas-node-open nodrag" aria-label={t("canvas.openModel", { name: label })} title={t("canvas.openModel", { name: label })} onClick={() => setViewing(true)}>
            <Maximize size="xs" />
          </button>
        )}
      </header>
      {viewing && kind === "video" && filePath && <VideoDialog root={root} path={filePath} version={version} editable={!readOnly} tools={tools.filter((tool) => tool.media.includes("video"))} onClose={() => setViewing(false)} onSaved={(saved) => (setViewing(false), void placeBeside(node.id, saved))} />}
      {viewing && kind === "image" && filePath && <ImageDialog root={root} path={filePath} version={version} editable={!readOnly} tools={tools.filter((tool) => tool.media.includes("image"))} onClose={() => setViewing(false)} onSaved={(saved) => (setViewing(false), void placeBeside(node.id, saved))} />}
      {viewing && kind === "audio" && filePath && <AudioDialog root={root} path={filePath} version={version} onClose={() => setViewing(false)} />}
      {viewing && kind === "model" && turnable && file && <ModelDialog url={file} name={label} root={root} path={filePath} editable={!readOnly} tools={tools.filter((tool) => tool.media.includes("3d"))} onClose={() => setViewing(false)} onSaved={(saved) => (setViewing(false), void placeBeside(node.id, saved))} />}
      <div className={`canvas-media-stage${kind === "audio" ? " is-audio" : ""}${running ? " is-generating" : ""}`}>
        {file && kind === "image" && (
          <CanvasImageStage
            file={file}
            fileBytes={fileBytes}
            dimensions={dimensions}
            onDimensions={rememberDims}
            onOpen={filePath && !picking ? () => setViewing(true) : undefined}
          />
        )}
        {file && kind === "video" && (
          <CanvasVideoStage
            file={file}
            label={label}
            selected={Boolean(selected)}
            suspended={viewing}
            onDimensions={rememberDims}
            onOpen={filePath && !picking ? () => setViewing(true) : undefined}
          />
        )}
        {file && kind === "audio" && (
          <CanvasAudioStage
            file={file}
            fileName={filePath ?? label}
            fileBytes={fileBytes}
            selected={Boolean(selected)}
            suspended={viewing}
            spaceShortcut={selected && !multiSelected && !viewing && !renaming && !picking ? "tap" : undefined}
            onOpen={filePath && !picking ? () => setViewing(true) : undefined}
          />
        )}
        {file && kind === "model" && turnable && largeModelGate && (
          <div className="canvas-media-empty canvas-model-gate">
            <Box size={30} aria-hidden="true" />
            <strong>{formatBytes(fileBytes!)}</strong>
            <Button
              size="sm"
              variant="secondary"
              className="nodrag"
              onClick={() => setLoadedLargeFile(file)}
            >
              {t("modelView.loadPreview")}
            </Button>
          </div>
        )}
        {file && kind === "model" && turnable && !largeModelGate && (
          <CanvasModelStage
            file={file}
            version={version ?? file}
            label={label}
            selected={Boolean(selected)}
            active={modelActive}
            suspended={viewing}
            autoLive={loadedLargeFile === file}
            onOpen={!picking ? () => setViewing(true) : undefined}
          />
        )}
        {file && kind === "model" && !turnable && <span className="canvas-media-file">{filePath ? pathName(filePath) : ""}</span>}
        {missing && !running && (
          <div className="canvas-media-empty" title={missing}>
            <Icon size={34} aria-hidden="true" />
            <strong>{t("canvas.fileMissing")}</strong>
          </div>
        )}
        {!file && !missing && !running && (
          <div className="canvas-media-empty">
            <Icon size={34} aria-hidden="true" />
            <strong>{t(`canvas.none.${kind}`)}</strong>
          </div>
        )}
        {running && <Generating at={run.at} jobId={!readOnly ? run.jobId : undefined} />}
      </div>
      {node.type === "asset" ? assetHandles : mediaHandles}
      {generatable && selected && !multiSelected && !readOnly && !picking && (
        <Form
          node={node}
          inputs={inputs}
          canPickOnCanvas={canPickOnCanvas}
          running={running}
          jobId={run?.jobId}
          error={run?.status === "failed" ? run.error : undefined}
          errorCode={run?.status === "failed" ? run.errorCode : undefined}
          errorMeta={run?.status === "failed" ? run.errorMeta : undefined}
        />
      )}
    </div>
  );
});

function useCancelRun(jobId?: string) {
  const { cancelRun } = useContext(Actions);
  const [cancelling, setCancelling] = useState(false);
  const cancel = () => {
    if (!jobId || cancelling) return;
    setCancelling(true);
    void cancelRun(jobId).finally(() => setCancelling(false));
  };
  return { cancelling, cancel };
}

function Generating({ at, jobId }: { at: string; jobId?: string }) {
  const { cancelling, cancel } = useCancelRun(jobId);
  const now = useNow(true);
  const seconds = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  return (
    <div className="canvas-media-empty canvas-media-generation" role="status">
      <Spinner size={20} />
      <strong>{t("canvas.generating")}</strong>
      <span className="canvas-generation-timer">
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
      </span>
      {jobId && (
        <button
          type="button"
          className="canvas-generation-cancel nodrag"
          aria-label={t("common.cancel")}
          title={t("common.cancel")}
          disabled={cancelling}
          onClick={(event) => {
            event.stopPropagation();
            cancel();
          }}
        >
          {cancelling ? <Spinner size={12} /> : <X size="sm" aria-hidden="true" />}
        </button>
      )}
    </div>
  );
}

/** Under a selected media node, as OhMyGame's: what to make, its inputs, model and shape, and Run. */
function Form({
  node,
  inputs,
  canPickOnCanvas,
  running,
  jobId,
  error,
  errorCode,
  errorMeta,
}: {
  node: CanvasNode;
  inputs?: NodeInputs;
  canPickOnCanvas?: boolean;
  running: boolean;
  jobId?: string;
  error?: string;
  errorCode?: string;
  errorMeta?: ChatErrorDiagnostics["meta"];
}) {
  const { boardId, root, change, run, loadModels, openProjectModels, pickReferences, removeLibraryReference, togglePickOnCanvas, rememberGeneration } = useContext(Actions);
  const relayStore = useRelayStore();
  const installedPlugins = useInstalledPlugins();
  const { cancelling, cancel } = useCancelRun(jobId);
  const media = GEN_MEDIA[node.type];
  const list = useCanvasUi((ui): MediaModelList => (media ? (ui.mediaModels[media] ?? "loading") : EMPTY_MODEL_LIST));
  const isPickingThis = useContext(PickingOnCanvas) === node.id;
  const saved = typeof node.data.prompt === "string" ? node.data.prompt : "";
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const promptField = useDebouncedCommit({
    saved,
    resetKey: `${boardId}\0${node.id}`,
    commit: (next) => change([{ op: "update", id: node.id, data: { prompt: next } }]),
    isActive: () => document.activeElement === promptRef.current,
  });
  const prompt = promptField.value;
  // A long prompt is written in a dialog, the same form made big.
  const [expanded, setExpanded] = useState(false);
  const [viewingRefKey, setViewingRefKey] = useState<string>();
  const submitting = useRef(false);
  const model = node.data.model as { provider?: string; id?: string } | undefined;
  useEffect(() => {
    if (media) loadModels(media);
  }, [media, loadModels]);
  const options = typeof list === "object" ? list.models : [];
  const isDefaultOff = typeof list === "object" && Boolean(list.off) && !model;
  const chosen = options.find((option) => option.provider === model?.provider && option.id === model?.id);
  const isTombstonedOhMyGame = Boolean(
    typeof list === "object" &&
      model?.provider === "ohmygame" &&
      model.id &&
      !chosen,
  );
  const chosenRelayMeta = chosen?.provider === "ohmygame" ? findRelayModel(relayStore.gateway?.models, chosen.id) : undefined;
  const isTemporarilyUnavailableOhMyGame = Boolean(
    chosenRelayMeta && (!chosenRelayMeta.routable || chosenRelayMeta.health === "unavailable"),
  );
  // A node without a model of its own runs with the default: its settings are that one's.
  // Never fall back to a BYOK paid model when a node explicitly pins a tombstoned `ohmygame/*` model.
  const shaped = chosen ?? (model || isDefaultOff ? undefined : options.find((option) => option.default));
  const relayClassified = error
    ? classifyRelayError(
        errorCode,
        undefined,
        errorMeta,
        model?.provider && model.id ? `${model.provider}/${model.id}` : undefined,
        model?.provider,
      )
    : undefined;
  const hasVideoRef = Boolean(inputs?.media.some((item) => item.kind === "video"));
  const hasAudioRef = Boolean(inputs?.media.some((item) => item.kind === "audio"));
  const unsupportedVideo = Boolean(node.type === "video" && shaped && hasVideoRef && shaped.maxVideos === 0);
  const unsupportedAudio = Boolean(node.type === "video" && shaped && hasAudioRef && shaped.maxAudios === 0);
  const refIssue =
    unsupportedVideo && unsupportedAudio
      ? t("canvas.unsupportedVideoAndAudioRef", { model: shaped!.name })
      : unsupportedVideo
        ? t("canvas.unsupportedVideoRef", { model: shaped!.name })
        : unsupportedAudio
          ? t("canvas.unsupportedAudioRef", { model: shaped!.name })
          : undefined;
  const defaultModelOption = options.find((option) => option.default);
  const defaultProviderId = defaultModelOption?.catalogName.split("/")[0];
  const pickerStatus: "loading" | "failed" | "ready" = list === "loading" ? "loading" : list === "failed" ? "failed" : "ready";
  const pickerModels = useMemo(
    () =>
      options.map((option) => ({
        name: option.catalogName,
        label: option.name,
        ...(option.detail ? { detail: option.detail } : {}),
      })),
    [options],
  );
  const defaultExtraOptions: MediaModelExtraOption[] =
    pickerStatus === "ready" && (options.length > 0 || isDefaultOff || Boolean(typeof list === "object" && list.off))
      ? [
          {
            value: "",
            label: t("canvas.defaultModel"),
            meta: typeof list === "object" && list.off ? t("canvas.modelOff") : defaultModelOption?.name,
            title:
              typeof list === "object" && list.off
                ? `${t("canvas.defaultModel")} · ${t("canvas.modelOff")}`
                : defaultModelOption
                  ? `${t("canvas.defaultModel")} · ${defaultModelOption.name}`
                  : t("canvas.defaultModel"),
            icon:
              typeof list === "object" && list.off ? (
                <Ban size="sm" />
              ) : defaultModelOption ? (
                <MediaProviderMark
                  provider={defaultProviderId}
                  model={defaultModelOption.catalogName}
                  plugin={defaultProviderId ? installedPlugins.get(defaultProviderId) : undefined}
                />
              ) : (
                <SlidersHorizontal size="sm" />
              ),
          },
        ]
      : [];
  const pickerValue = model ? chosen?.catalogName : "";
  const selectModel = (nextValue: string) => {
    if (!nextValue) {
      if (media && defaultModelOption) {
        const filtered = filterParamsForSettings(node.data.params as Record<string, unknown> | undefined, defaultModelOption.settings);
        rememberGeneration(media, Object.keys(filtered).length ? { params: filtered } : {});
      }
      void change([{ op: "update", id: node.id, data: { model: null } }]);
      return;
    }
    const option = options.find((candidate) => candidate.catalogName === nextValue);
    if (!option) return;
    const nextModel = { provider: option.provider, id: option.id };
    if (media) {
      const filtered = filterParamsForSettings(node.data.params as Record<string, unknown> | undefined, option.settings);
      rememberGeneration(media, {
        model: nextModel,
        ...(Object.keys(filtered).length ? { params: filtered } : {}),
      });
    }
    void change([{ op: "update", id: node.id, data: { model: nextModel } }]);
  };
  const imageCap = shaped ? (shaped.maxImages ?? 14) : 14;
  const videoCap = node.type === "video" ? (shaped ? (shaped.maxVideos ?? 10) : 10) : 0;
  const audioCap = node.type === "video" ? (shaped ? (shaped.maxAudios ?? 10) : 10) : 0;
  const maxRefs = imageCap + videoCap + audioCap;
  const refKinds: ("image" | "video" | "audio")[] = [
    ...(imageCap > 0 ? (["image"] as const) : []),
    ...(videoCap > 0 ? (["video"] as const) : []),
    ...(audioCap > 0 ? (["audio"] as const) : []),
  ];
  const acceptsRefs = (node.type === "image" || node.type === "video" || node.type === "model-3d") && maxRefs > 0;
  const refCount = inputs?.media.length ?? 0;
  const canAddRefs = acceptsRefs && refCount < maxRefs;
  const hasCanvasRefs = Boolean(canPickOnCanvas);
  const showReferences = Boolean(inputs?.prompt || inputs?.source || refCount || canAddRefs || hasCanvasRefs || isPickingThis);
  const hasLinkedPrompt = Boolean(inputs?.prompt?.text.trim());
  const missingSettings = shaped ? missingRequiredSettings(node.data.params as Record<string, unknown> | undefined, shaped.settings) : [];
  const missingSettingsHint = missingSettings.length
    ? t("canvas.missingRequiredSettings", {
        settings: missingSettings.map((key) => settingName(key, shaped!.settings[key]!)).join(language().startsWith("zh") ? "、" : ", "),
      })
    : undefined;
  const runDisabledReason = isDefaultOff ? t("canvas.runDisabledOff") : missingSettingsHint;
  const canRun = Boolean(prompt.trim() || hasLinkedPrompt || (node.type === "model-3d" && refCount));
  const submit = async () => {
    if (submitting.current || running || !canRun || isDefaultOff || Boolean(refIssue) || Boolean(missingSettingsHint)) return;
    submitting.current = true;
    try {
      const savedOk = await promptField.flush();
      if (!savedOk) return;
      setExpanded(false);
      await run(node.id);
    } finally {
      submitting.current = false;
    }
  };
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
  const previewableRefs = (inputs?.media ?? []).flatMap((item) => {
    if (item.missing || !item.file || !item.path) return [];
    if (item.kind === "model" && !viewable(item.path)) return [];
    return [{ key: `${item.type}:${item.id}`, item, file: item.file, path: item.path }];
  });
  const previewableKeys = new Set(previewableRefs.map((entry) => entry.key));
  const viewingRefIndex = viewingRefKey ? previewableRefs.findIndex((entry) => entry.key === viewingRefKey) : -1;
  const viewingRef = viewingRefIndex >= 0 ? previewableRefs[viewingRefIndex] : undefined;
  const refNav: DialogNav | undefined =
    viewingRef && previewableRefs.length > 1
      ? {
          index: viewingRefIndex,
          total: previewableRefs.length,
          onPrev: viewingRefIndex > 0 ? () => setViewingRefKey(previewableRefs[viewingRefIndex - 1]!.key) : undefined,
          onNext: viewingRefIndex < previewableRefs.length - 1 ? () => setViewingRefKey(previewableRefs[viewingRefIndex + 1]!.key) : undefined,
        }
      : undefined;
  const promptPreview = inputs?.prompt?.text.replace(/\s+/g, " ").trim();
  const promptTitle = inputs?.prompt
    ? promptPreview
      ? `${t("canvas.promptFromNode", { title: inputs.prompt.title })}: ${promptPreview.slice(0, 120)}${promptPreview.length > 120 ? "…" : ""}`
      : `${t("canvas.promptFromNode", { title: inputs.prompt.title })} (${t("canvas.emptyUpstream")})`
    : undefined;
  const composer = (
    <div className={`canvas-media-composer nodrag nowheel${expanded ? " is-expanded" : ""}`}>
      {showReferences && (
        <div className="canvas-media-references" aria-label={t("canvas.references")}>
          {inputs?.prompt && (
            <div className={`canvas-media-reference canvas-text-reference${hasLinkedPrompt ? "" : " is-empty"}`} title={promptTitle}>
              {inputs.prompt.kind === "document" ? <FileText size="lg" aria-hidden="true" /> : <Type size="lg" aria-hidden="true" />}
              <button
                type="button"
                aria-label={t("canvas.disconnect")}
                title={t("canvas.disconnect")}
                disabled={running}
                onClick={() => void change([{ op: "disconnect", from: inputs.prompt!.nodeId, to: node.id }])}
              >
                <X size={10} />
              </button>
            </div>
          )}
          {inputs?.source && (
            <div className="canvas-media-reference canvas-text-reference" title={t("canvas.sourceModel", { title: inputs.source.title })}>
              <Box size="lg" aria-hidden="true" />
              <button
                type="button"
                aria-label={t("canvas.disconnect")}
                title={t("canvas.disconnect")}
                disabled={running}
                onClick={() => void change([{ op: "disconnect", from: inputs.source!.nodeId, to: node.id }])}
              >
                <X size={10} />
              </button>
            </div>
          )}
          {inputs?.media.map((item) => {
            const itemKey = `${item.type}:${item.id}`;
            const label = item.type === "node" ? t("canvas.referenceFromNode", { title: item.label }) : item.label;
            const removeLabel = item.type === "node" ? t("canvas.disconnect") : t("canvas.removeReference");
            const canPreview = previewableKeys.has(itemKey);
            const thumb =
              item.file && item.kind === "image" ? (
                <ReferenceImageThumb url={item.file} label={item.label} />
              ) : item.file && item.kind === "video" ? (
                <ReferenceVideoThumb url={item.file} label={item.label} />
              ) : item.missing ? (
                <TriangleAlert size="md" aria-hidden="true" />
              ) : item.kind === "video" ? (
                <Film size="md" aria-hidden="true" />
              ) : item.kind === "audio" ? (
                <Music2 size="md" aria-hidden="true" />
              ) : item.kind === "model" ? (
                <Box size="md" aria-hidden="true" />
              ) : (
                <Image size="md" aria-hidden="true" />
              );
            return (
              <div key={itemKey} className={`canvas-media-reference${item.missing ? " is-missing" : ""}${canPreview ? " is-previewable" : ""}`} title={canPreview ? undefined : label}>
                {canPreview ? (
                  <button
                    type="button"
                    className="canvas-media-reference-preview"
                    aria-label={t(item.kind === "model" ? "canvas.openModel" : "imageViewer.open", { name: label })}
                    title={label}
                    onClick={() => setViewingRefKey(itemKey)}
                  >
                    {thumb}
                  </button>
                ) : (
                  thumb
                )}
                <button type="button" aria-label={removeLabel} title={removeLabel} disabled={running} onClick={() => removeMedia(item)}>
                  <X size={10} />
                </button>
              </div>
            );
          })}
          {canAddRefs && (
            <button
              type="button"
              className="canvas-media-reference-add"
              disabled={running}
              aria-label={t("canvas.addReferences")}
              title={t("canvas.addReferences")}
              onClick={() => pickReferences(node, maxRefs, refKinds)}
            >
              <Plus size={18} aria-hidden="true" />
            </button>
          )}
          {(hasCanvasRefs || isPickingThis) && (
            <button
              type="button"
              className={`canvas-media-reference-add canvas-media-reference-pick${isPickingThis ? " is-active" : ""}`}
              disabled={running}
              aria-label={t("canvas.pickOnCanvas")}
              aria-pressed={isPickingThis}
              title={t("canvas.pickOnCanvas")}
              onClick={() => {
                setExpanded(false);
                togglePickOnCanvas(node.id);
              }}
            >
              <MousePointer2 size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      <div className="canvas-media-prompt-box">
        {!expanded && (
          <IconButton className="canvas-media-expand" size="sm" label={t("canvas.expandPrompt")} onClick={() => setExpanded(true)}>
            <Maximize size="sm" />
          </IconButton>
        )}
        <textarea
          ref={promptRef}
          placeholder={placeholder}
          value={prompt}
          onChange={(event) => promptField.onChange(event.target.value)}
          onCompositionStart={promptField.onCompositionStart}
          onCompositionEnd={promptField.onCompositionEnd}
          onKeyDown={(event) => {
            if (shouldSubmitCanvasPrompt(event)) {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) void submit();
            }
          }}
          onBlur={() => void promptField.flush()}
          aria-label={t("canvas.prompt")}
          rows={expanded ? 16 : 3}
          autoFocus={expanded}
        />
      </div>
      {refIssue && <p role="alert">{refIssue}</p>}
      {isTombstonedOhMyGame && model?.id ? (
        <div className="canvas-node-error-recovery" role="status">
          <p>{t("canvas.tombstoneModelHint", { model: model.id })}</p>
          <div className="canvas-node-error-actions">
            <Button size="sm" variant="secondary" onClick={() => openPlansDialog({ highlightModel: model.id })}>
              {t("settings.account.viewPlans")}
            </Button>
          </div>
        </div>
      ) : isTemporarilyUnavailableOhMyGame && model?.id ? (
        <div className="canvas-node-error-recovery" role="status">
          <p>{t("canvas.temporaryUnavailableHint", { model: model.id })}</p>
        </div>
      ) : null}
      {error ? (
        <div className="canvas-node-error-recovery">
          <CanvasNodeError text={error} />
          {relayClassified ? (
            <div className="canvas-node-error-actions">
              {(relayClassified.kind === "subscription_required" || relayClassified.kind === "model_not_entitled" || relayClassified.kind === "quota_exhausted") ? (
                <Button size="sm" variant="primary" onClick={() => openPlansDialog("model" in relayClassified ? { highlightModel: relayClassified.model } : {})}>
                  {t("settings.account.viewPlans")}
                </Button>
              ) : null}
              {relayClassified.kind === "auth_required" ? (
                <Button size="sm" variant="primary" onClick={openSignIn}>
                  {t("sidebar.signIn")}
                </Button>
              ) : null}
              {relayClassified.kind === "provider_disabled" ? (
                <Button size="sm" variant="secondary" onClick={() => navigate("/settings/providers/ohmygame")}>
                  {t("chat.openProviders")}
                </Button>
              ) : null}
              {(relayClassified.kind === "route_unavailable" || relayClassified.kind === "rate_limited") && !running ? (
                <Button size="sm" variant="secondary" onClick={() => void submit()}>
                  {relayClassified.kind === "rate_limited" && relayClassified.retryAfterSeconds
                    ? t("chat.relayError.rateLimitedWaitHint", { seconds: relayClassified.retryAfterSeconds })
                    : t("common.retry")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="canvas-media-controls">
        {media && (
          <MediaModelPicker
            label={t("canvas.model")}
            models={pickerModels}
            value={pickerValue}
            status={pickerStatus}
            extraOptions={defaultExtraOptions}
            relayModels={relayStore.gateway?.models}
            onSelect={selectModel}
            footer={
              openProjectModels
                ? (close) => (
                    <button
                      type="button"
                      className="media-picker-footer-action"
                      onClick={() => {
                        close();
                        openProjectModels();
                      }}
                    >
                      <SlidersHorizontal size="sm" aria-hidden="true" />
                      <span>{t("canvas.projectDefaultModels")}</span>
                    </button>
                  )
                : undefined
            }
            trigger={(props) => {
              const rawName = chosen?.name ?? (model?.id ? displayModelName(model.id, { provider: model.provider, modelId: model.provider ? `${model.provider}/${model.id}` : model.id }) : t("canvas.defaultModel"));
              const modelLabel = isDefaultOff
                ? t("canvas.modelOff")
                : isTombstonedOhMyGame
                  ? `${rawName} (${t("settings.healthUnavailable")})`
                  : rawName;
              const chipTitle = chosen?.detail ? `${modelLabel} · ${chosen.detail}` : modelLabel;
              return (
                <button
                  {...props}
                  type="button"
                  className={`canvas-chip${isDefaultOff || isTombstonedOhMyGame ? " is-off" : ""}`}
                  title={chipTitle}
                  aria-label={`${t("canvas.model")}: ${modelLabel}`}
                >
                  {(isDefaultOff || isTombstonedOhMyGame) && <Ban size="xs" aria-hidden="true" />}
                  <span>{modelLabel}</span>
                  <ChevronDown size="xs" />
                </button>
              );
            }}
          />
        )}
        {shaped && <Settings node={node} settings={shaped.settings} />}
        {running && jobId ? (
          <button type="button" aria-label={t("common.cancel")} title={t("common.cancel")} disabled={cancelling} onClick={cancel}>
            {cancelling ? <Spinner size={14} /> : <Stop size="sm" />}
          </button>
        ) : (
          <button
            type="button"
            aria-label={runDisabledReason ?? t("canvas.run")}
            title={runDisabledReason ?? t("canvas.run")}
            data-tooltip={runDisabledReason}
            disabled={running || !canRun || isDefaultOff || Boolean(refIssue) || Boolean(missingSettingsHint)}
            onClick={() => void submit()}
          >
            <ArrowUp size="md" />
          </button>
        )}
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
            void promptField.flush();
            setExpanded(false);
          }}
        >
          {composer}
        </Dialog>
      ) : (
        composer
      )}
      {viewingRef &&
        (viewingRef.item.kind === "image" ? (
          <ImageDialog root={root} path={viewingRef.path} version={viewingRef.item.version} editable={false} nav={refNav} onClose={() => setViewingRefKey(undefined)} />
        ) : viewingRef.item.kind === "video" ? (
          <VideoDialog root={root} path={viewingRef.path} version={viewingRef.item.version} editable={false} nav={refNav} onClose={() => setViewingRefKey(undefined)} />
        ) : viewingRef.item.kind === "audio" ? (
          <AudioDialog root={root} path={viewingRef.path} version={viewingRef.item.version} nav={refNav} onClose={() => setViewingRefKey(undefined)} />
        ) : (
          <ModelDialog url={viewingRef.file} name={viewingRef.item.label} root={root} path={viewingRef.path} editable={false} nav={refNav} onClose={() => setViewingRefKey(undefined)} />
        ))}
    </div>
  );
}

/** A note on the board, as OhMyGame's: a selected one is written in place or in an expanded dialog; auto-saves after pauses and flushes on leave. */
export const TextNode = memo(function TextNode({ data: { node, altCopying }, selected }: NodeProps<Shown>) {
  const { boardId, change, readOnly } = useContext(Actions);
  const saved = typeof node.data.text === "string" ? node.data.text : "";
  // An agent's instruction for a text not written yet.
  const hint = typeof node.data.instruction === "string" && node.data.instruction ? node.data.instruction : t("canvas.emptyText");
  const title = node.title || t("canvas.kind.text");
  const renaming = useCanvasUi((ui) => ui.renamingId === node.id);
  const [expanded, setExpanded] = useState(false);
  const expandedRef = useRef(false);
  expandedRef.current = expanded;
  const editor = useRef<HTMLTextAreaElement>(null);
  const textField = useDebouncedCommit({
    saved,
    resetKey: `${boardId}\0${node.id}`,
    disabled: readOnly,
    commit: (next) => change([{ op: "update", id: node.id, data: { text: next } }]),
    isActive: () => expandedRef.current || document.activeElement === editor.current,
  });
  const closeExpanded = () => {
    void textField.flush();
    setExpanded(false);
  };
  return (
    <div className={`canvas-node canvas-text-node${selected ? " is-selected" : ""}${altCopying ? " is-alt-copying" : ""}`}>
      <Resizer node={node} selected={selected} />
      <header className="canvas-media-node-label canvas-node-label is-text" data-tooltip={node.description || undefined}>
        <Type size={14} aria-hidden="true" />
        <InlineNodeTitle node={node} label={title} placeholder={t("canvas.kind.text")} />
        {!readOnly && !renaming && (
          <button
            type="button"
            className="canvas-node-open nodrag"
            aria-label={t("canvas.editText")}
            title={t("canvas.editText")}
            onMouseDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              setExpanded(true);
            }}
          >
            <Maximize size="xs" />
          </button>
        )}
      </header>
      <div className="canvas-text-output">
        {readOnly ? (
          <div className={`canvas-text-body${saved ? "" : " is-placeholder"}`}>{saved || hint}</div>
        ) : (
          <textarea
            ref={editor}
            className={`canvas-text-editor${selected ? " nodrag nowheel" : ""}`}
            aria-label={t("canvas.textLabel", { title })}
            value={textField.value}
            readOnly={!selected}
            placeholder={hint}
            onChange={(event) => textField.onChange(event.target.value)}
            onCompositionStart={textField.onCompositionStart}
            onCompositionEnd={textField.onCompositionEnd}
            onBlur={() => void textField.flush()}
          />
        )}
      </div>
      {expanded && !readOnly && (
        <Dialog
          open
          size="lg"
          className="canvas-text-dialog"
          title={title}
          onClose={closeExpanded}
          footer={
            <Button variant="primary" onClick={closeExpanded}>
              {t("common.done")}
            </Button>
          }
        >
          <Textarea
            aria-label={t("canvas.textLabel", { title })}
            value={textField.value}
            placeholder={hint}
            rows={16}
            autoFocus
            onChange={(event) => textField.onChange(event.target.value)}
            onCompositionStart={textField.onCompositionStart}
            onCompositionEnd={textField.onCompositionEnd}
            onBlur={() => void textField.flush()}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !isComposing(event)) {
                event.preventDefault();
                event.stopPropagation();
                closeExpanded();
              }
            }}
          />
        </Dialog>
      )}
      {ports}
    </div>
  );
});

/**
 * A document node referencing a real project Markdown file (`node.data.path`): renders its Markdown, edits inline
 * through `file_write`, toggles main design document status, and jumps straight to the Design panel for full reading.
 */
export const DocumentNode = memo(function DocumentNode({ data: { node, document }, selected }: NodeProps<Shown>) {
  const { boardId, readOnly, root, setMain, saveDocument, openDesign } = useContext(Actions);
  const filePath = typeof node.data.path === "string" ? node.data.path : undefined;
  const main = useCanvasUi((ui) => filePath !== undefined && ui.mainDocument === filePath);
  const knownFiles = useCanvasUi((ui) => ui.knownFiles);
  const title = node.title || (filePath ? documentTitle(filePath) : t("canvas.kind.document"));
  const saved = document?.markdown ?? "";
  // A very long or missing document is read-only here.
  const editable = !readOnly && Boolean(filePath) && document?.markdown !== undefined && !document.truncated && !document.missing;
  const [writing, setWriting] = useState(Boolean(editable && !saved.trim()));
  const [draft, setDraft] = useState(saved);
  const [conflict, setConflict] = useState(false);
  const baseRef = useRef(saved);
  const draftRef = useRef(saved);
  const dirtyRef = useRef(false);
  const conflictRef = useRef(false);
  const inFlightRef = useRef<{ path: string; content: string; force: boolean } | undefined>(undefined);
  const pendingFlushRef = useRef<{ path: string; force: boolean; notifyOnConflict: boolean } | undefined>(undefined);
  const prevPathRef = useRef(filePath);
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const filePathRef = useRef(filePath);
  filePathRef.current = filePath;
  const saveDocumentRef = useRef(saveDocument);
  saveDocumentRef.current = saveDocument;
  const composingRef = useRef(false);

  useEffect(() => {
    if (prevPathRef.current !== filePath) {
      prevPathRef.current = filePath;
      composingRef.current = false;
      dirtyRef.current = false;
      conflictRef.current = false;
      inFlightRef.current = undefined;
      pendingFlushRef.current = undefined;
      setConflict(false);
      baseRef.current = saved;
      draftRef.current = saved;
      setDraft(saved);
      return;
    }
    if (!dirtyRef.current && !inFlightRef.current && !conflictRef.current) {
      baseRef.current = saved;
      draftRef.current = saved;
      setDraft(saved);
    }
  }, [filePath, document, saved]);

  const flush = (targetPath = filePathRef.current, force = false, notifyOnConflict = false) => {
    if (!targetPath) return;
    if (!force && (conflictRef.current || !dirtyRef.current)) return;
    const content = draftRef.current;
    const base = force ? undefined : baseRef.current;
    if (!force && content === base) {
      dirtyRef.current = false;
      return;
    }
    const active = inFlightRef.current;
    if (active) {
      if (active.path === targetPath && active.content === content && active.force === force) return;
      pendingFlushRef.current = { path: targetPath, force: force || Boolean(pendingFlushRef.current?.force), notifyOnConflict: notifyOnConflict || Boolean(pendingFlushRef.current?.notifyOnConflict) };
      return;
    }
    const attempt = { path: targetPath, content, force };
    inFlightRef.current = attempt;
    void saveDocumentRef.current(targetPath, content, base, notifyOnConflict).then((outcome) => {
      if (inFlightRef.current === attempt) inFlightRef.current = undefined;
      if (filePathRef.current !== targetPath) return;
      if (outcome.status === "saved") {
        conflictRef.current = false;
        setConflict(false);
        if (draftRef.current === content) {
          dirtyRef.current = false;
          baseRef.current = outcome.content;
          if (outcome.content !== content) {
            draftRef.current = outcome.content;
            setDraft(outcome.content);
          }
        } else {
          // Keep dirty and advance base to the flushed snapshot so a follow-up save merges cleanly with newer edits.
          baseRef.current = content;
          dirtyRef.current = true;
        }
      } else if (outcome.status === "conflict") {
        // Never overwrite the user's unsaved draft on conflict: keep dirty and let them choose Use theirs / Keep mine.
        dirtyRef.current = true;
        conflictRef.current = true;
        setConflict(true);
        pendingFlushRef.current = undefined;
        return;
      } else {
        dirtyRef.current = conflictRef.current || draftRef.current !== baseRef.current;
      }
      const next = pendingFlushRef.current;
      pendingFlushRef.current = undefined;
      if (next && next.path === filePathRef.current) flushRef.current(next.path, next.force, next.notifyOnConflict);
    });
  };
  const flushRef = useRef(flush);
  flushRef.current = flush;

  const useTheirs = () => {
    conflictRef.current = false;
    setConflict(false);
    dirtyRef.current = false;
    pendingFlushRef.current = undefined;
    baseRef.current = savedRef.current;
    draftRef.current = savedRef.current;
    setDraft(savedRef.current);
  };

  const keepMine = () => {
    flush(filePathRef.current, true);
  };

  // Flush unsaved edits when leaving edit selection, switching boards, changing path, or unmounting.
  useEffect(() => {
    if (!selected) flushRef.current();
  }, [selected]);
  useEffect(() => {
    const path = filePath;
    return () => {
      if (path) flushRef.current(path, false, true);
    };
  }, [boardId, filePath]);
  useEffect(
    () =>
      registerPageFlush(
        () => flushRef.current(),
        () => {
          if (!composingRef.current) flushRef.current();
        },
      ),
    [],
  );

  const editing = editable && selected && writing;
  useEffect(() => {
    if (!editing) composingRef.current = false;
  }, [editing]);
  return (
    <div className={`canvas-node canvas-text-node canvas-document-node${selected ? " is-selected" : ""}`}>
      <Resizer node={node} selected={selected} />
      <header className="canvas-media-node-label canvas-node-label is-document" data-tooltip={node.description || undefined}>
        <FileText size={14} aria-hidden="true" />
        <InlineNodeTitle node={node} label={title} placeholder={filePath ? documentTitle(filePath) : t("canvas.kind.document")} title={filePath ?? title} />
        {filePath && !document?.missing && selected && openDesign ? (
          <button type="button" className="canvas-node-open nodrag" aria-label={t("designDoc.openInDesign")} title={t("designDoc.openInDesign")} onClick={() => openDesign(filePath)}>
            <ExternalLink size="xs" />
          </button>
        ) : null}
        {main ? (
          <span className="canvas-document-main" role="img" aria-label={t("canvasDoc.main")} title={t("canvasDoc.main")}>
            <StarBold size="xs" />
          </span>
        ) : filePath && !document?.missing && selected && !readOnly ? (
          <button type="button" className="canvas-node-open nodrag" aria-label={t("canvasDoc.setMain")} title={t("canvasDoc.setMain")} onClick={() => void setMain(filePath)}>
            <Star size="xs" />
          </button>
        ) : null}
      </header>
      <div className="canvas-text-output">
        {!readOnly && conflict ? <ConflictNotice className="nodrag canvas-document-notice" onUseTheirs={useTheirs} onKeepMine={keepMine} /> : null}
        {editing ? (
          <textarea
            className="canvas-text-editor canvas-document-editor nodrag nowheel"
            aria-label={t("canvas.documentMarkdown", { title })}
            spellCheck={false}
            value={draft}
            placeholder={t("canvas.emptyDocument")}
            onChange={(event) => {
              const next = event.target.value;
              draftRef.current = next;
              dirtyRef.current = conflictRef.current || next !== baseRef.current;
              setDraft(next);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(event) => {
              composingRef.current = false;
              const next = event.currentTarget.value;
              draftRef.current = next;
              dirtyRef.current = conflictRef.current || next !== baseRef.current;
              setDraft(next);
            }}
            onBlur={() => flush()}
          />
        ) : (
          <div className={`canvas-document-body${selected ? " nowheel" : ""}`}>
            {document?.missing || document?.markdown === undefined ? (
              <p className="is-placeholder">{t("canvas.documentMissing")}</p>
            ) : draft.trim() ? (
              <Markdown
                text={draft}
                root={root}
                baseDir={filePath ? pathParent(filePath) || undefined : undefined}
                knownFiles={knownFiles}
              />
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
              <button
                type="button"
                aria-label={t("canvas.previewMarkdown")}
                aria-pressed={!writing}
                onClick={() => {
                  flush();
                  setWriting(false);
                }}
              >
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

export const GroupNode = memo(function GroupNode({ data: { node, altCopying }, selected }: NodeProps<Shown>) {
  const label = node.title || (node.data.name as string) || t("canvas.group");
  return (
    <div className={`canvas-group${selected ? " is-selected" : ""}${altCopying ? " is-alt-copying" : ""}`}>
      <Resizer node={node} selected={selected} />
      <div className="canvas-group-header" data-tooltip={node.description || undefined}>
        <InlineNodeTitle node={node} label={label} placeholder={t("canvas.group")} className="canvas-group-name" />
      </div>
    </div>
  );
});

/**
 * A file or folder in the project that isn't media, a document or a table, as OhMyGame's file node: its name and
 * kind, where it is and how big; this computer's page can show it in the file browser.
 */
export const FileNode = memo(function FileNode({ data: { node, stats, altCopying }, selected }: NodeProps<Shown>) {
  const { root, readOnly } = useContext(Actions);
  const filePath = typeof node.data.path === "string" ? node.data.path : "";
  const folder = node.data.directory === true;
  const name = node.title || pathName(filePath) || t(folder ? "canvas.folder" : "canvas.file");
  const extension = folder ? "" : /\.([^./]+)$/.exec(pathName(filePath))?.[1]?.toUpperCase();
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
    <div className={`canvas-node canvas-media-node canvas-file-node${selected ? " is-selected" : ""}${altCopying ? " is-alt-copying" : ""}`} style={{ "--canvas-media-width": "300px", "--canvas-media-height": "150px" } as CSSProperties}>
      <header className="canvas-media-node-label canvas-node-label is-code" data-tooltip={node.description || undefined}>
        <Icon size={14} aria-hidden="true" />
        <InlineNodeTitle node={node} label={name} placeholder={pathName(filePath) || t(folder ? "canvas.folder" : "canvas.file")} />
        {folder ? <small>{t("canvas.folder")}</small> : extension ? <small>{extension}</small> : null}
      </header>
      <div className="canvas-media-stage">
        <div className="canvas-media-empty">
          <Icon size={30} />
          <span className="canvas-file-path" title={filePath}>
            {filePath}
          </span>
          <span>{stats?.missing ? t("canvas.fileMissing") : stats?.bytes !== undefined ? formatBytes(stats.bytes) : stats?.items !== undefined ? t("canvas.folderItems", { count: stats.items }) : ""}</span>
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
export const OtherNode = memo(function OtherNode({ data: { node, altCopying }, selected }: NodeProps<Shown>) {
  const title = node.title || (typeof node.data.path === "string" ? node.data.path : t("canvas.untitled"));
  return (
    <div className={`canvas-node${selected ? " is-selected" : ""}${altCopying ? " is-alt-copying" : ""}`} style={{ width: WIDTH }}>
      <header className="canvas-media-node-label canvas-node-label is-document canvas-other-label" data-tooltip={node.description || undefined}>
        <FileText size={14} aria-hidden="true" />
        <InlineNodeTitle node={node} label={title} placeholder={t("canvas.untitled")} />
        <small>{node.type}</small>
      </header>
      {node.description && <p>{node.description}</p>}
      {handles}
    </div>
  );
});
