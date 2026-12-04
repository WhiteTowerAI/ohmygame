import { MEDIA_TOOL_GROUPS, isMultiImageOperation, type CanvasMediaToolbarAction } from "../shared/media-tools.js";
import { CanvasLayerEditor, CanvasVideoFrameEditor, type CanvasLayerSetting } from "./canvas-media-editors.js";
import { ArrowLeft, ArrowRight, ChevronDown, ChevronRight, Film, Image as ImageIcon, Spinner, Layers3, Widget, Scissors, Captions, X, type IconComponent } from "./icons.js";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { NodeToolbar, Position, useViewport } from "@xyflow/react";
import { canvasAbsolutePosition, type Groupable } from "./canvas-groups.js";
import { useWorkspaceAssetUrl } from "./use-workspace-asset-url.js";
import { type CanvasMediaOperation } from "./canvas-api.js";
import { Button, IconButton } from "./ui/index.js";
import { t } from "./i18n.js";
import { CanvasAssetRecovery } from "./asset-canvas-nodes.js";

/** The media toolbar above a selected image, video or audio node, and the dialogs its tools open. */
export type MediaGridSize = { columns: number; rows: number };

export type DialogMediaOperation = Exclude<CanvasMediaOperation, "crop-image" | "split-image-grid" | "extract-gif-frames">;

function MediaCanvasToolbar({ mediaType, imageCount, isGif, canRemoveBackground, busy, menuBelow, onOpen, onGroup, onUngroup }: {
  mediaType: "image" | "video" | "audio";
  imageCount: number;
  isGif: boolean;
  /** Whether a provider offers a background removal model. */
  canRemoveBackground: boolean;
  busy: boolean;
  menuBelow: boolean;
  onOpen: (operation: CanvasMediaToolbarAction, grid?: MediaGridSize) => void;
  onGroup?: () => void;
  onUngroup?: () => void;
}) {
  const [openGroup, setOpenGroup] = useState<string>();
  const [customGrid, setCustomGrid] = useState(false);
  const [gridOffset, setGridOffset] = useState(0);
  const toolbar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!openGroup) return;
    const dismiss = (event: PointerEvent) => {
      if (!toolbar.current?.contains(event.target as globalThis.Node)) setOpenGroup(undefined);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenGroup(undefined);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [openGroup]);
  function revealCustomGrid(element: HTMLElement): void {
    const rect = element.getBoundingClientRect();
    const preferred = rect.right + 190 <= window.innerWidth ? rect.width : -190;
    setGridOffset(Math.max(-rect.left, Math.min(window.innerWidth - 190 - rect.left, preferred)));
    setCustomGrid(true);
  }
  const group = (id: string, label: string, Icon: IconComponent, items: { id: string; label: string; onClick: () => void; disabled?: boolean; title?: string }[], extra?: ReactNode) => <div className={`asset-media-toolbar-group${menuBelow ? " is-below" : ""}`} key={id} onMouseEnter={() => { if (!busy) setOpenGroup(id); }} onMouseLeave={() => { setOpenGroup(undefined); setCustomGrid(false); }}>
    <button className="asset-media-toolbar-button" type="button" disabled={busy} aria-haspopup="menu" aria-expanded={openGroup === id} aria-label={label} onClick={() => setOpenGroup(id)}>
      <Icon size={16} /><span>{label}</span><ChevronDown size="sm" />
    </button>
    {openGroup === id ? <div className={`asset-media-toolbar-menu${menuBelow ? " is-below" : ""}${id === "grid" ? " has-submenu" : ""}`} role="menu" aria-label={label}>
      {items.map((item) => <button key={item.id} type="button" role="menuitem" title={item.title} disabled={busy || item.disabled} onMouseEnter={() => setCustomGrid(false)} onClick={() => { setOpenGroup(undefined); item.onClick(); }}>{item.label}</button>)}
      {extra}
    </div> : null}
  </div>;
  const operation = (id: CanvasMediaToolbarAction) => ({ id, label: t(`assetCanvas.mediaTools.${id}`), title: id === "remove-image-background" && !canRemoveBackground ? t("assetCanvas.mediaTools.removeBackgroundUnavailable") : undefined, onClick: () => onOpen(id), disabled: (isMultiImageOperation(id) && imageCount < 2) || (id === "extract-gif-frames" && !isGif) || (id === "remove-image-background" && !canRemoveBackground) });
  return <div ref={toolbar} className="asset-media-toolbar" role="toolbar" aria-label={t("assetCanvas.mediaTools.toolbar") } onPointerDown={(event) => event.stopPropagation()}>
    {onGroup ? <button className="asset-media-toolbar-button" type="button" onClick={onGroup}><Layers3 size="md" /><span>{t("assetCanvas.createGroup")}</span></button> : null}
    {onUngroup ? <button className="asset-media-toolbar-button" type="button" onClick={onUngroup}><Layers3 size="md" /><span>{t("assetCanvas.ungroup")}</span></button> : null}
    {mediaType === "image" ? <>
      {MEDIA_TOOL_GROUPS.map((entry) => <Fragment key={entry.id}>
        {entry.id === "gif-frames" ? group("grid", t("assetCanvas.mediaTools.grid"), Widget, [
          ...[2, 3, 4, 5].map((side) => ({ id: String(side), label: t("assetCanvas.mediaTools.gridPreset", { count: side * side, columns: side, rows: side }), onClick: () => onOpen("split-image-grid", { columns: side, rows: side }) })),
        ], <div className="asset-grid-submenu-trigger" onMouseEnter={(event) => revealCustomGrid(event.currentTarget)} onMouseLeave={() => setCustomGrid(false)} onFocus={(event) => revealCustomGrid(event.currentTarget)} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setCustomGrid(false); }}>
          <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={customGrid} onClick={(event) => revealCustomGrid(event.currentTarget.parentElement!)}>{t("assetCanvas.mediaTools.gridCustom")}<ChevronRight size="sm" /></button>
          {customGrid ? <div className="asset-grid-submenu" style={{ left: gridOffset }} role="menu" aria-label={t("assetCanvas.mediaTools.gridCustom")}><MediaGridPicker onPick={(grid) => { setOpenGroup(undefined); setCustomGrid(false); onOpen("split-image-grid", grid); }} /></div> : null}
        </div>) : null}
        {group(entry.id, t(`assetCanvas.mediaTools.${entry.id}`), entry.id === "image-processing" ? Scissors : Film, entry.operations.map(operation))}
      </Fragment>)}
    </> : mediaType === "audio" ? <button className="asset-media-toolbar-button" type="button" disabled={busy} onClick={() => onOpen("transcribe-audio")}>
      <Captions size="md" /><span>{t("assetCanvas.mediaTools.transcribe-audio")}</span>
    </button> : <>
      <button className="asset-media-toolbar-button" type="button" disabled={busy} onClick={() => onOpen("video-frame-strip")}>
        <Film size="md" /><span>{t("assetCanvas.mediaTools.video-frame-strip")}</span>
      </button>
    </>}
    {busy ? <Spinner size="sm" aria-label={t("common.loading")} /> : null}
  </div>;
}

function MediaGridPicker({ onPick }: { onPick: (grid: MediaGridSize) => void }) {
  const [hover, setHover] = useState({ columns: 2, rows: 2 });
  return <div className="asset-grid-picker">
    <div className="asset-grid-picker-cells" role="group" aria-label={t("assetCanvas.mediaTools.gridCustom")}>
      {Array.from({ length: 64 }, (_, index) => {
        const columns = index % 8 + 1;
        const rows = Math.floor(index / 8) + 1;
        return <button key={index} type="button" aria-label={`${columns} × ${rows}`} className={columns <= hover.columns && rows <= hover.rows ? "is-active" : ""} onMouseEnter={() => setHover({ columns, rows })} onFocus={() => setHover({ columns, rows })} onClick={() => onPick({ columns, rows })} />;
      })}
    </div>
    <span>{hover.columns} × {hover.rows}</span>
  </div>;
}

export function MediaCanvasToolbarOverlay({ node, nodes, formOpen, canvasElement, mediaType, imageCount, isGif, canRemoveBackground, busy, onOpen, onGroup, onUngroup }: {
  node: Groupable;
  nodes: readonly Groupable[];
  /** Whether the node's form shows below it, which a toolbar below the node must clear. */
  formOpen: boolean;
  canvasElement: RefObject<HTMLDivElement | null>;
  mediaType: "image" | "video" | "audio";
  imageCount: number;
  isGif: boolean;
  canRemoveBackground: boolean;
  busy: boolean;
  onOpen: (operation: CanvasMediaToolbarAction, grid?: MediaGridSize) => void;
  onGroup?: () => void;
  onUngroup?: () => void;
}) {
  const { y, zoom } = useViewport();
  const toolbar = useRef<HTMLDivElement>(null);
  const [toolbarHeight, setToolbarHeight] = useState(180);
  const [formOffset, setFormOffset] = useState(0);
  useLayoutEffect(() => {
    // Audio's single transcribe action is fixed above its node. It does not
    // need to follow the composer below, whose settings popover can otherwise
    // trigger a ResizeObserver/MutationObserver measurement loop.
    if (mediaType === "audio") {
      setToolbarHeight(0);
      setFormOffset(0);
      return;
    }
    const canvas = canvasElement.current;
    if (!canvas) return;
    let observed: Element[] = [];
    const observer = new ResizeObserver(measure);
    function measure(): void {
      const root = [...canvas!.querySelectorAll<HTMLElement>(".react-flow__node[data-id]")].find((element) => element.dataset.id === node.id);
      const form = formOpen ? root?.querySelector<HTMLElement>(".canvas-node-auxiliary") : undefined;
      const targets = [toolbar.current, root, form].filter((element): element is HTMLElement => Boolean(element));
      if (targets.length !== observed.length || targets.some((element, index) => element !== observed[index])) {
        observer.disconnect();
        targets.forEach((element) => observer.observe(element));
        observed = targets;
      }
      const height = toolbar.current?.getBoundingClientRect().height ?? 0;
      if (height > 0) setToolbarHeight(height);
      // The form sits outside the measured node frame; NodeToolbar cannot account for it.
      setFormOffset(form && root ? Math.max(0, form.getBoundingClientRect().bottom - root.getBoundingClientRect().bottom) : 0);
    }
    // React Flow may mount the selected node's form after this overlay's layout effect.
    const mutations = new MutationObserver(measure);
    mutations.observe(canvas, { childList: true, subtree: true });
    measure();
    return () => { observer.disconnect(); mutations.disconnect(); };
  }, [canvasElement, mediaType, node.id, formOpen, node.measured?.width, node.measured?.height, zoom]);
  const screenTop = y + canvasAbsolutePosition(node, nodes).y * zoom;
  // Audio exposes one shortcut (transcribe); keeping it above the node avoids
  // colliding with the audio settings panel that expands beneath the composer.
  const below = mediaType !== "audio" && screenTop < toolbarHeight + 20;
  return <NodeToolbar nodeId={node.id} isVisible position={below ? Position.Bottom : Position.Top} offset={10 + (below ? formOffset : 0)} className="asset-media-toolbar-panel nodrag nopan nowheel">
    <div ref={toolbar}><MediaCanvasToolbar key={node.id} mediaType={mediaType} imageCount={imageCount} isGif={isGif} canRemoveBackground={canRemoveBackground} busy={busy} menuBelow={below || screenTop < toolbarHeight + 320} onOpen={onOpen} onGroup={onGroup} onUngroup={onUngroup} /></div>
  </NodeToolbar>;
}

export function MediaToolDialog({ operation, assetIds, busy, error, onClose, onSubmit }: {
  operation: DialogMediaOperation;
  assetIds: string[];
  busy: boolean;
  error?: string;
  onClose: () => void;
  onSubmit: (options: Record<string, unknown>, orderedIds: string[]) => void;
}) {
  const [width, setWidth] = useState("");
  const [height, setHeight] = useState("");
  const [fps, setFps] = useState(operation === "compose-video" ? "12" : "8");
  const [startTime, setStartTime] = useState("0");
  const [duration, setDuration] = useState("");
  const [format, setFormat] = useState(operation === "compose-video" ? "mp4" : "png");
  const [orderedIds, setOrderedIds] = useState(assetIds);
  const [layers, setLayers] = useState<CanvasLayerSetting[]>(() => assetIds.map((assetId) => ({ assetId, x: 0, y: 0, scale: 1, opacity: 1, visible: true })));
  const [selectedFrames, setSelectedFrames] = useState<number[]>([]);
  const [videoPreviewUnavailable, setVideoPreviewUnavailable] = useState(false);
  const [showVideoRange, setShowVideoRange] = useState(false);
  const [showFrameSelection, setShowFrameSelection] = useState(false);
  const needsPreview = operation === "compose-image-layers" || operation === "video-frame-strip";
  const sourcePreview = useWorkspaceAssetUrl(undefined, "", 0, needsPreview ? assetIds[0] : undefined);
  const title = t(`assetCanvas.mediaTools.${operation}`);
  const field = (label: string, value: string, setValue: (value: string) => void, props: { min?: number; max?: number; step?: number; required?: boolean } = {}) => (
    <label><span>{label}</span><input type="number" required={props.required} value={value} min={props.min} max={props.max} step={props.step ?? 1} onChange={(event) => setValue(event.target.value)} /></label>
  );
  function submit(event: FormEvent): void {
    event.preventDefault();
    const value: Record<string, unknown> = {};
    const number = (raw: string): number | undefined => raw.trim() ? Number(raw) : undefined;
    if (operation === "compose-image-layers") { value.width = Number(width); value.height = Number(height); value.layers = layers.map(({ x, y, scale, opacity, visible }) => ({ x, y, scale, opacity, visible })); }
    if (operation === "video-frame-strip") {
      value.fps = number(fps);
      value.startTime = showVideoRange ? number(startTime) : 0;
      value.duration = showVideoRange ? number(duration) : undefined;
      value.format = format;
      if (showFrameSelection && !videoPreviewUnavailable) value.selectedFrames = selectedFrames;
    }
    if (operation === "compose-video") { value.fps = number(fps); value.format = format; }
    if (operation === "compose-gif") value.fps = number(fps);
    onSubmit(value, operation === "compose-image-layers" ? layers.map((layer) => layer.assetId) : orderedIds);
  }
  return <div className="asset-media-tool-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <form className={`ui-dialog asset-media-tool-dialog${operation === "compose-image-layers" || operation === "video-frame-strip" ? " is-wide" : ""}`} role="dialog" aria-modal="true" aria-label={title} onSubmit={submit}>
      <div className="ui-dialog-head"><h2 className="ui-dialog-title">{title}</h2><IconButton size="sm" label={t("common.close")} className="ui-dialog-close" onClick={onClose} disabled={busy}><X size="md" /></IconButton></div>
      <div className="asset-media-tool-body">
      {operation === "compose-image-layers" ? <p className="asset-media-tool-input-count">{t("assetCanvas.mediaTools.inputCount", { count: assetIds.length })}</p> : null}
      {operation === "compose-gif" || operation === "compose-video" ? <>
        <div className="asset-media-frame-heading"><strong>{t("assetCanvas.mediaTools.frameOrder")}</strong><span>{t("assetCanvas.mediaTools.inputCount", { count: assetIds.length })}</span></div>
        <ol className="asset-media-frame-order">{orderedIds.map((id, index) => <MediaToolFrame key={`${id}-${index}`} assetId={id} index={index} count={orderedIds.length} busy={busy} onMove={(delta) => setOrderedIds((current) => { const next = [...current]; const target = index + delta; [next[index], next[target]] = [next[target]!, next[index]!]; return next; })} />)}</ol>
      </> : null}
      {operation === "compose-image-layers" ? <>
        <div className="asset-media-tool-grid">{field(t("assetCanvas.mediaTools.width"), width, setWidth, { min: 1, max: 16384, required: true })}{field(t("assetCanvas.mediaTools.height"), height, setHeight, { min: 1, max: 16384, required: true })}</div>
        <CanvasAssetRecovery preview={sourcePreview} />
        <CanvasLayerEditor layers={layers} onChange={setLayers} width={Number(width)} height={Number(height)} disabled={busy} onFirstSize={(imageWidth, imageHeight) => { setWidth((current) => current || String(imageWidth)); setHeight((current) => current || String(imageHeight)); }} />
      </> : null}
      {operation === "compose-gif" ? field(t("assetCanvas.mediaTools.fps"), fps, setFps, { min: 0.1, max: 120, step: 0.1 }) : null}
      {operation === "video-frame-strip" ? <>
        <CanvasAssetRecovery preview={sourcePreview} />
        <CanvasVideoFrameEditor
          url={sourcePreview.url}
          fps={Number(fps)}
          startTime={showVideoRange ? Number(startTime) : 0}
          duration={showVideoRange && duration ? Number(duration) : undefined}
          selected={selectedFrames}
          showSelection={showFrameSelection}
          toolbar={
            <div className="asset-video-frame-controls">
              <div className="asset-media-tool-compact-settings">
                <label className="asset-media-tool-compact-field">
                  <span>{t("assetCanvas.mediaTools.fps")}</span>
                  <input type="number" required value={fps} min={0.1} max={120} step={0.1} onChange={(event) => setFps(event.target.value)} />
                </label>
                <label className="asset-media-tool-compact-field asset-media-tool-format-field">
                  <span>{t("assetCanvas.mediaTools.format")}</span>
                  <select value={format} onChange={(event) => setFormat(event.target.value)}>
                    <option value="png">PNG</option>
                    <option value="jpg">JPEG</option>
                  </select>
                </label>
              </div>
              <div className="asset-media-tool-setting">
                <div className="asset-media-tool-setting-heading">
                  <strong>{t("assetCanvas.mediaTools.range")}</strong>
                  <span>{t(showVideoRange ? "assetCanvas.mediaTools.rangeCustomHint" : "assetCanvas.mediaTools.rangeAllHint")}</span>
                </div>
                <div className="asset-media-tool-range-row">
                  <div className="asset-media-tool-segmented" role="radiogroup" aria-label={t("assetCanvas.mediaTools.range")}>
                    <label className={!showVideoRange ? "is-active" : undefined}>
                      <input type="radio" name="video-range" value="all" checked={!showVideoRange} onChange={() => setShowVideoRange(false)} disabled={busy} />
                      <span>{t("assetCanvas.mediaTools.rangeAll")}</span>
                    </label>
                    <label className={showVideoRange ? "is-active" : undefined}>
                      <input type="radio" name="video-range" value="custom" checked={showVideoRange} onChange={() => setShowVideoRange(true)} disabled={busy} />
                      <span>{t("assetCanvas.mediaTools.rangeCustom")}</span>
                    </label>
                  </div>
                  {showVideoRange ? <div className="asset-media-tool-grid asset-media-tool-range-fields">
                    {field(t("assetCanvas.mediaTools.start"), startTime, setStartTime, { min: 0, step: 0.1 })}
                    {field(t("assetCanvas.mediaTools.duration"), duration, setDuration, { min: 0.01, max: 300, step: 0.1, required: true })}
                  </div> : null}
                </div>
              </div>
            </div>
          }
          selectionToolbar={
            <div className="asset-media-tool-setting asset-media-tool-frame-mode">
              <div className="asset-media-tool-setting-heading">
                <strong>{t("assetCanvas.mediaTools.frameSelection")}</strong>
                <span>{t(showFrameSelection ? "assetCanvas.mediaTools.frameModeSelectedHint" : "assetCanvas.mediaTools.frameModeAllHint")}</span>
              </div>
              <div className="asset-media-tool-segmented" role="radiogroup" aria-label={t("assetCanvas.mediaTools.frameSelection")}>
                <label className={!showFrameSelection ? "is-active" : undefined}>
                  <input type="radio" name="frame-mode" value="all" checked={!showFrameSelection} onChange={() => setShowFrameSelection(false)} disabled={busy} />
                  <span>{t("assetCanvas.mediaTools.frameModeAll")}</span>
                </label>
                <label className={showFrameSelection ? "is-active" : undefined}>
                  <input type="radio" name="frame-mode" value="selected" checked={showFrameSelection} onChange={() => setShowFrameSelection(true)} disabled={busy} />
                  <span>{t("assetCanvas.mediaTools.frameModeSelected")}</span>
                </label>
              </div>
            </div>
          }
          onSelected={setSelectedFrames}
          onPreviewUnavailable={setVideoPreviewUnavailable}
          disabled={busy}
        />
        {videoPreviewUnavailable ? <p className="asset-media-tool-hint">{t("assetCanvas.mediaTools.videoPreviewUnavailable")}</p> : null}
      </> : null}
      {operation === "compose-video" ? <div className="asset-media-tool-grid">
        {field(t("assetCanvas.mediaTools.fps"), fps, setFps, { min: 0.1, max: 120, step: 0.1 })}
      </div> : null}
      {operation === "compose-video" ? <label><span>{t("assetCanvas.mediaTools.format")}</span><select value={format} onChange={(event) => setFormat(event.target.value)}><option value="mp4">MP4</option></select></label> : null}
      {error ? <p className="asset-media-tool-error" role="alert">{error}</p> : null}
      </div>
      <div className="ui-dialog-footer"><Button onClick={onClose} disabled={busy}>{t("common.cancel")}</Button><Button type="submit" variant="primary" icon={busy ? <Spinner size="sm" /> : undefined} disabled={busy || (operation === "video-frame-strip" && showFrameSelection && !videoPreviewUnavailable && !selectedFrames.length) || (operation === "compose-image-layers" && (!width || !height || layers.every((layer) => !layer.visible)))}>{t(busy ? "assetCanvas.mediaTools.running" : "assetCanvas.mediaTools.run")}</Button></div>
    </form>
  </div>;
}

function MediaToolFrame({ assetId, index, count, busy, onMove }: { assetId: string; index: number; count: number; busy: boolean; onMove: (delta: number) => void }) {
  const source = useWorkspaceAssetUrl(undefined, "", 0, assetId);
  return <li className="asset-media-frame-item">
    <div className="asset-media-frame-thumb">
      {source.url ? <img src={source.url} alt="" /> : <ImageIcon size="lg" aria-hidden="true" />}
      <span className="asset-media-frame-index">{String(index + 1).padStart(2, "0")}</span>
    </div>
    <div className="asset-media-frame-actions">
      <button type="button" disabled={busy || index === 0} title={t("assetCanvas.mediaTools.moveEarlier")} aria-label={t("assetCanvas.mediaTools.moveEarlier")} onClick={() => onMove(-1)}><ArrowLeft size="sm" /></button>
      <button type="button" disabled={busy || index === count - 1} title={t("assetCanvas.mediaTools.moveLater")} aria-label={t("assetCanvas.mediaTools.moveLater")} onClick={() => onMove(1)}><ArrowRight size="sm" /></button>
    </div>
  </li>;
}
