// A picture full size in a dialog, as OhMyGame's canvas media viewer: copy and download it, crop it (its
// canvas-image-crop.tsx's box: drag a new one, move it, or pull its edges, in an aspect ratio or free) or cut it into
// a grid, or run a plugin's tool on it. A crop or grid is done by the engine (`omg image
// crop|grid`), as new PNGs beside the picture; the caller gets their paths, a tool's files too. Only PNG and JPEG can be
// cut, as the engine reads those.
import { type PointerEvent, type ReactNode, type SyntheticEvent, useCallback, useMemo, useState } from "react";
import { canCopyImage, copyImageUrl } from "./clipboard.ts";
import { download } from "./download.ts";
import { fileUrl, isLocal, projectClient } from "./engine.ts";
import { formatDuration } from "./format.ts";
import { type MediaTool, runTool } from "./media-tools.ts";
import { Copy, Download, FolderOpen, LayoutGrid, MoreHorizontal, Scissors, Spinner, WandSparkles } from "./icons.ts";
import { t } from "./i18n.ts";
import { pathName, within } from "./paths.ts";
import { IS_MAC } from "./preferences.ts";
import { Button, CategoryMark, Dialog, type DialogNav, DropdownMenu, IconButton, Input, type MenuEntry, PIXEL_ART, Select, useContextMenu, useToast } from "./ui/index.ts";

type Area = { left: number; top: number; width: number; height: number };
type Point = { x: number; y: number };
type Mode = "view" | "crop" | "grid";

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;
const RATIOS = [
  ["1", "1:1"],
  [String(4 / 3), "4:3"],
  [String(3 / 4), "3:4"],
  [String(16 / 9), "16:9"],
  [String(9 / 16), "9:16"],
] as const;
const GRIDS = [
  [2, 2],
  [3, 3],
  [4, 4],
  [4, 1],
] as const;
/** The engine cuts at most this many pieces (image/crop.ts). */
const MAX_PIECES = 50;

/** Whether the engine can crop the file: it reads PNG and JPEG. */
export const croppable = (path: string) => /\.(png|jpe?g)$/i.test(path);

/** Raster images up to PIXEL_ART on their longer side render with crisp pixels; SVGs stay vector-smooth. */
const isPixelArt = (path: string, width: number, height: number) => !/\.svg$/i.test(path) && width > 0 && Math.max(width, height) <= PIXEL_ART;

/** Shows a project file in Finder or File Explorer on this computer; omitted on remote clients. */
export function RevealFileButton({ root, path }: { root: string; path: string }) {
  const toast = useToast();
  if (!isLocal()) return null;
  const label = IS_MAC ? t("assets.revealFinder") : t("assets.revealFolder");
  const reveal = async () => {
    try {
      await projectClient(root).run("project_reveal", { file: within(root, path) ?? path });
    } catch (cause) {
      toast({
        title: t("assets.revealFailed"),
        description: (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause)),
        tone: "danger",
      });
    }
  };
  return (
    <IconButton label={label} onClick={() => void reveal()}>
      <FolderOpen size="md" />
    </IconButton>
  );
}

/** Shared copy/save image actions and right-click context menu for chat image tiles, Code panel images, and ImageDialog. */
export function useImageContextMenu(
  url: string,
  name: string,
  { disabled = false, contained = false, copyDisabled = false }: { disabled?: boolean; contained?: boolean; copyDisabled?: boolean } = {},
) {
  const toast = useToast();
  const canCopy = canCopyImage();
  const copy = useCallback(async () => {
    const copied = await copyImageUrl(url);
    if (copied === "image") toast({ title: t("imageViewer.copied"), tone: "success" });
    else if (copied === "url") toast({ title: t("common.copied") });
    else toast({ title: t("imageViewer.copyFailed"), tone: "danger" });
  }, [toast, url]);
  const items = useMemo<MenuEntry[]>(
    () => [
      {
        label: canCopy ? t("chat.copyImage") : t("common.copyLink"),
        icon: <Copy size="sm" />,
        disabled: canCopy && copyDisabled,
        onSelect: () => void copy(),
      },
      {
        label: t("chat.saveImage"),
        icon: <Download size="sm" />,
        onSelect: () => download(url, name),
      },
    ],
    [canCopy, copy, copyDisabled, name, url],
  );
  const contextMenu = useContextMenu(items, { disabled, contained, resetKey: url });
  return { ...contextMenu, copy, canCopy };
}

function ImageBroken({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="image-viewer-broken" role="status">
      <CategoryMark category="image" size={28} />
      <span>{t("files.failed")}</span>
      <Button size="sm" onClick={onRetry}>
        {t("common.retry")}
      </Button>
    </div>
  );
}

function ImageViewerActions({
  root,
  path,
  url,
  name,
  canCopy,
  copyDisabled = false,
  onCopy,
}: {
  root: string;
  path: string;
  url: string;
  name: string;
  canCopy: boolean;
  copyDisabled?: boolean;
  onCopy: () => void;
}) {
  return (
    <>
      {canCopy && (
        <IconButton label={t("imageViewer.copy")} disabled={copyDisabled} onClick={onCopy}>
          <Copy size="md" />
        </IconButton>
      )}
      <RevealFileButton root={root} path={path} />
      <IconButton label={t("imageViewer.download")} onClick={() => download(url, name)}>
        <Download size="md" />
      </IconButton>
    </>
  );
}

function useImageState(path: string, url: string, refreshTick = 0) {
  const [retryCount, setRetryCount] = useState(0);
  const loadKey = `${url}\0${refreshTick}\0${retryCount}`;
  const [loaded, setLoaded] = useState({ key: "", width: 0, height: 0 });
  const [failedKey, setFailedKey] = useState<string>();
  const broken = failedKey === loadKey;
  const size = loaded.key === loadKey ? loaded : { width: 0, height: 0 };
  const pixelated = isPixelArt(path, size.width, size.height);
  return {
    loadKey,
    broken,
    size,
    pixelated,
    retry: () => setRetryCount((count) => count + 1),
    onLoad: (event: SyntheticEvent<HTMLImageElement>) =>
      setLoaded({ key: loadKey, width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight }),
    onError: () => setFailedKey(loadKey),
  };
}

/** Inline image viewer for the Code panel: matches VideoFileView and ModelFileView with stage, dimensions, and actions. */
export function ImageFileView({ root, path, url, refreshTick = 0 }: { root: string; path: string; url: string; refreshTick?: number }) {
  const name = pathName(path);
  const { loadKey, broken, size, pixelated, retry, onLoad, onError } = useImageState(path, url, refreshTick);
  const pixelStyle = pixelated
    ? size.width >= size.height
      ? { aspectRatio: `${size.width} / ${size.height}`, width: `min(100%, ${PIXEL_ART}px)` }
      : { aspectRatio: `${size.width} / ${size.height}`, height: `min(100%, ${PIXEL_ART}px)` }
    : undefined;
  const { onContextMenu, menu, copy, canCopy } = useImageContextMenu(url, name, { copyDisabled: broken });

  return (
    <div className="image-file-viewer">
      <div className="image-viewer-stage">
        {broken ? (
          <ImageBroken onRetry={retry} />
        ) : (
          <img
            key={loadKey}
            className={pixelated ? "is-pixelated" : undefined}
            style={pixelStyle}
            src={url}
            alt={name}
            draggable={false}
            onContextMenu={onContextMenu}
            onLoad={onLoad}
            onError={onError}
          />
        )}
      </div>
      <div className="image-viewer-footer">
        <span className="image-viewer-size">{size.width > 0 && `${size.width} × ${size.height}`}</span>
        <ImageViewerActions root={root} path={path} url={url} name={name} canCopy={canCopy} copyDisabled={broken} onCopy={() => void copy()} />
      </div>
      {menu}
    </div>
  );
}

/** `editable`: it can be cropped and cut here (not on a phone-sized screen, where the canvas only shows). `details` go under it. */
export function ImageDialog({ root, path, version, editable = true, tools = [], details, nav, onClose, onSaved }: { root: string; path: string; version?: string; editable?: boolean; tools?: MediaTool[]; details?: ReactNode; nav?: DialogNav; onClose: () => void; onSaved?: (paths: string[]) => void }) {
  const url = fileUrl(root, path, version);
  const name = pathName(path);
  const [mode, setMode] = useState<Mode>("view");
  const { loadKey, broken, size, pixelated, retry, onLoad, onError } = useImageState(path, url);
  const [area, setArea] = useState<Area>({ left: 0, top: 0, width: 0, height: 0 });
  const [aspect, setAspect] = useState("free");
  const [grid, setGrid] = useState({ columns: 2, rows: 2 });
  /** "Other": the columns and rows are typed. */
  const [custom, setCustom] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorState, setErrorState] = useState<{ path: string; text: string }>();
  const error = errorState?.path === path ? errorState.text : undefined;
  const setError = (text?: string) => setErrorState(text ? { path, text } : undefined);
  const [drag, setDrag] = useState<{ start: Point; area: Area; handle: string }>();
  const { onContextMenu, menu, copy, canCopy } = useImageContextMenu(url, name, { disabled: mode !== "view" || busy, copyDisabled: broken, contained: true });

  const ratio = aspect === "original" ? size.width / size.height : aspect === "free" ? undefined : Number(aspect);
  const chooseAspect = (value: string) => {
    setAspect(value);
    if (value === "free") return;
    const next = value === "original" ? size.width / size.height : Number(value);
    const width = Math.min(size.width, size.height * next);
    const height = width / next;
    setArea({ left: (size.width - width) / 2, top: (size.height - height) / 2, width, height });
  };
  const point = (event: PointerEvent<SVGSVGElement>): Point => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return { x: clamp(((event.clientX - bounds.left) / bounds.width) * size.width, 0, size.width), y: clamp(((event.clientY - bounds.top) / bounds.height) * size.height, 0, size.height) };
  };
  const move = (event: PointerEvent<SVGSVGElement>) => {
    if (!drag || busy) return;
    const next = point(event);
    const { area: from, start, handle } = drag;
    if (handle === "move") {
      setArea({ ...from, left: clamp(from.left + next.x - start.x, 0, size.width - from.width), top: clamp(from.top + next.y - start.y, 0, size.height - from.height) });
      return;
    }
    // The corner or edge that stays put; a new box grows from where the drag began.
    const anchorX = handle === "draw" ? start.x : handle.includes("w") ? from.left + from.width : from.left;
    const anchorY = handle === "draw" ? start.y : handle.includes("n") ? from.top + from.height : from.top;
    let x = handle === "n" || handle === "s" ? from.left + from.width : next.x;
    let y = handle === "e" || handle === "w" ? from.top + from.height : next.y;
    if (ratio) {
      const signX = x < anchorX ? -1 : 1;
      const signY = y < anchorY ? -1 : 1;
      let width = Math.abs(x - anchorX);
      let height = Math.abs(y - anchorY);
      if (handle === "n" || handle === "s" || height * ratio > width) width = height * ratio;
      else height = width / ratio;
      if (!width || !height) return;
      const scale = Math.min(1, (signX > 0 ? size.width - anchorX : anchorX) / width, (signY > 0 ? size.height - anchorY : anchorY) / height);
      x = anchorX + signX * width * scale;
      y = anchorY + signY * height * scale;
    }
    setArea({ left: Math.min(anchorX, x), top: Math.min(anchorY, y), width: Math.abs(x - anchorX), height: Math.abs(y - anchorY) });
  };
  const whole = {
    left: Math.round(area.left),
    top: Math.round(area.top),
    width: Math.min(size.width, Math.round(area.left + area.width)) - Math.round(area.left),
    height: Math.min(size.height, Math.round(area.top + area.height)) - Math.round(area.top),
  };

  /** Runs what makes the new files; the dialog closes on them, or says why there are none. */
  const make = async (work: () => Promise<string[]>) => {
    setBusy(true);
    setError(undefined);
    try {
      onSaved?.(await work());
    } catch (cause) {
      setError(t("imageViewer.failed", { error: cause instanceof Error ? cause.message : String(cause) }));
      setBusy(false);
    }
  };

  const save = () =>
    make(async () => {
      const client = projectClient(root);
      const result =
        mode === "crop" ? await client.run("image_crop", { file: path, ...whole }) : await client.run("image_grid", { file: path, columns: grid.columns, rows: grid.rows });
      const data = result.data as { file?: string; files?: string[] };
      return data.files ?? (data.file ? [data.file] : []);
    });

  const start = (next: Mode) => {
    setMode(next);
    setError(undefined);
    setAspect("free");
    setCustom(false);
    setGrid({ columns: 2, rows: 2 });
    setArea({ left: 0, top: 0, ...size });
  };
  const pieces = grid.columns * grid.rows;
  const count = (value: string) => clamp(Math.round(Number(value)) || 1, 1, MAX_PIECES);
  const canCrop = croppable(path);
  const canEdit = editable && Boolean(onSaved);
  const toolItems: MenuEntry[] = canEdit
    ? [
        ...(canCrop
          ? [
              { label: t("imageViewer.crop"), icon: <Scissors size="sm" />, onSelect: () => start("crop") },
              { label: t("imageViewer.grid"), icon: <LayoutGrid size="sm" />, onSelect: () => start("grid") },
            ]
          : []),
        ...(canCrop && tools.length ? ["separator" as const] : []),
        ...tools.map((tool) => ({
          label: tool.title,
          icon: <WandSparkles size="sm" />,
          onSelect: () => void make(() => runTool(root, tool.name, path)),
        })),
      ]
    : [];

  return (
    <Dialog open size="lg" title={name} nav={mode === "view" && !busy ? nav : undefined} onClose={() => !busy && onClose()} className="image-viewer-dialog" backdropClassName="ui-backdrop-viewer">
      <div className="image-viewer">
        <div className="image-viewer-stage">
          {broken ? (
            <ImageBroken onRetry={retry} />
          ) : (
            <div
              className={`image-viewer-picture${pixelated ? " is-pixelated" : ""}`}
              // As large as the stage allows, a small picture too, once its size is known; the crop box is drawn over it in its own pixels.
              style={size.width ? { aspectRatio: `${size.width} / ${size.height}`, width: `min(100%, calc(var(--image-viewer-height) * ${size.width / size.height}))` } : undefined}
            >
              <img
                key={loadKey}
                src={url}
                alt={name}
                draggable={false}
                onContextMenu={onContextMenu}
                onLoad={onLoad}
                onError={onError}
              />
            {mode === "crop" && size.width > 0 && (
              <svg
                className="image-crop"
                viewBox={`0 0 ${size.width} ${size.height}`}
                preserveAspectRatio="none"
                aria-label={t("imageViewer.cropHint")}
                onPointerDown={(event) => {
                  if (busy || event.button !== 0) return;
                  event.preventDefault();
                  event.currentTarget.setPointerCapture(event.pointerId);
                  setDrag({ start: point(event), area, handle: (event.target as SVGElement).getAttribute("data-handle") ?? "draw" });
                }}
                onPointerMove={move}
                onPointerUp={() => setDrag(undefined)}
                onPointerCancel={() => setDrag(undefined)}
              >
                <rect width={size.width} height={size.height} fill="transparent" />
                <path className="image-crop-shade" pointerEvents="none" fillRule="evenodd" d={`M0 0H${size.width}V${size.height}H0Z M${area.left} ${area.top}v${area.height}h${area.width}v-${area.height}Z`} />
                <rect className="image-crop-selection" data-handle="move" pointerEvents="visibleStroke" x={area.left} y={area.top} width={area.width} height={area.height} />
                {[1, 2].map((third) => (
                  <g className="image-crop-guides" key={third} pointerEvents="none">
                    <line x1={area.left + (area.width * third) / 3} x2={area.left + (area.width * third) / 3} y1={area.top} y2={area.top + area.height} />
                    <line y1={area.top + (area.height * third) / 3} y2={area.top + (area.height * third) / 3} x1={area.left} x2={area.left + area.width} />
                  </g>
                ))}
                {HANDLES.map((handle) => {
                  const across = handle.includes("w") ? 0 : handle.includes("e") ? 1 : 0.5;
                  const down = handle.includes("n") ? 0 : handle.includes("s") ? 1 : 0.5;
                  const side = Math.max(size.width, size.height) / 40;
                  return <rect key={handle} className={`image-crop-handle is-${handle}`} data-handle={handle} x={area.left + area.width * across - side / 2} y={area.top + area.height * down - side / 2} width={side} height={side} />;
                })}
              </svg>
            )}
            {mode === "grid" && size.width > 0 && (
              <svg className="image-grid-lines" viewBox={`0 0 ${size.width} ${size.height}`} preserveAspectRatio="none" aria-hidden="true">
                {Array.from({ length: grid.columns - 1 }, (_, index) => {
                  const x = Math.floor(size.width / grid.columns) * (index + 1);
                  return <line key={`c${index}`} x1={x} x2={x} y1={0} y2={size.height} />;
                })}
                {Array.from({ length: grid.rows - 1 }, (_, index) => {
                  const y = Math.floor(size.height / grid.rows) * (index + 1);
                  return <line key={`r${index}`} y1={y} y2={y} x1={0} x2={size.width} />;
                })}
              </svg>
            )}
            </div>
          )}
        </div>
        {error && (
          <p className="image-viewer-error" role="alert">
            {error}
          </p>
        )}
        <div className="image-viewer-footer">
          {mode === "view" && (
            <>
              <span className="image-viewer-size">{size.width > 0 && `${size.width} × ${size.height}`}</span>
              <ImageViewerActions root={root} path={path} url={url} name={name} canCopy={canCopy} copyDisabled={broken} onCopy={() => void copy()} />
              {toolItems.length > 0 && (
                <DropdownMenu
                  placement="bottom-end"
                  items={toolItems}
                  trigger={(props) => (
                    <IconButton {...props} label={t("imageViewer.tools")} disabled={busy || !size.width}>
                      {busy ? <Spinner size="sm" /> : <MoreHorizontal size="md" />}
                    </IconButton>
                  )}
                />
              )}
            </>
          )}
          {mode === "crop" && (
            <>
              <Select
                label={t("imageViewer.cropAspect")}
                value={aspect}
                disabled={busy}
                onChange={chooseAspect}
                options={[
                  { value: "free", label: t("imageViewer.cropFree") },
                  { value: "original", label: t("imageViewer.cropOriginal") },
                  ...RATIOS.map(([value, label]) => ({ value, label })),
                ]}
              />
              <span className="image-viewer-size">{`${whole.width} × ${whole.height}`}</span>
              <Button disabled={busy} onClick={() => setMode("view")}>
                {t("common.cancel")}
              </Button>
              <Button variant="primary" icon={busy ? <Spinner size="sm" /> : undefined} disabled={busy || whole.width < 1 || whole.height < 1} onClick={() => void save()}>
                {t("imageViewer.cropConfirm")}
              </Button>
            </>
          )}
          {mode === "grid" && (
            <>
              <Select
                label={t("imageViewer.grid")}
                value={custom ? "custom" : `${grid.columns}x${grid.rows}`}
                disabled={busy}
                onChange={(value) => {
                  const [columns, rows] = value.split("x").map(Number);
                  setCustom(!columns || !rows);
                  if (columns && rows) setGrid({ columns, rows });
                }}
                options={[
                  ...GRIDS.map(([columns, rows]) => ({ value: `${columns}x${rows}`, label: t("imageViewer.gridPreset", { count: columns * rows, columns, rows }) })),
                  { value: "custom", label: t("imageViewer.gridCustom") },
                ]}
              />
              {custom && (
                <>
                  <Input className="image-viewer-count" type="number" min={1} max={MAX_PIECES} aria-label={t("imageViewer.columns")} value={grid.columns} disabled={busy} onChange={(event) => setGrid({ ...grid, columns: count(event.target.value) })} />
                  <span aria-hidden="true">×</span>
                  <Input className="image-viewer-count" type="number" min={1} max={MAX_PIECES} aria-label={t("imageViewer.rows")} value={grid.rows} disabled={busy} onChange={(event) => setGrid({ ...grid, rows: count(event.target.value) })} />
                </>
              )}
              <span className="image-viewer-spacer" />
              <Button disabled={busy} onClick={() => setMode("view")}>
                {t("common.cancel")}
              </Button>
              <Button variant="primary" icon={busy ? <Spinner size="sm" /> : undefined} disabled={busy || pieces > MAX_PIECES || pieces < 2} onClick={() => void save()}>
                {pieces > MAX_PIECES ? t("imageViewer.gridTooMany", { max: MAX_PIECES }) : t("imageViewer.gridConfirm", { count: pieces })}
              </Button>
            </>
          )}
        </div>
        {mode === "view" && details}
        {menu}
      </div>
    </Dialog>
  );
}

/** A project sound in the same lg viewer frame as pictures, videos and models: centered stage + footer with duration and download. */
export function AudioDialog({ root, path, version, details, nav, onClose }: { root: string; path: string; version?: string; details?: ReactNode; nav?: DialogNav; onClose: () => void }) {
  const url = fileUrl(root, path, version);
  const name = pathName(path);
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toUpperCase() : "";
  const [loaded, setLoaded] = useState<{ url: string; seconds: number }>();
  const duration = loaded?.url === url ? loaded.seconds : undefined;
  const meta = [ext, duration !== undefined && Number.isFinite(duration) ? formatDuration(duration) : undefined].filter(Boolean).join(" · ");
  return (
    <Dialog open size="lg" title={name} nav={nav} onClose={onClose} className="image-viewer-dialog audio-viewer-dialog" backdropClassName="ui-backdrop-viewer">
      <div className="image-viewer">
        <div className="audio-viewer-stage">
          <span className="audio-viewer-mark" aria-hidden="true">
            <CategoryMark category="audio" size={28} />
          </span>
          <audio
            key={url}
            className="audio-dialog-player"
            src={url}
            controls
            autoPlay
            onLoadedMetadata={(event) => {
              const value = event.currentTarget.duration;
              if (Number.isFinite(value) && value >= 0) setLoaded({ url, seconds: value });
            }}
          />
        </div>
        <div className="image-viewer-footer">
          <span className="image-viewer-size">{meta}</span>
          <RevealFileButton root={root} path={path} />
          <IconButton label={t("imageViewer.download")} onClick={() => download(url, name)}>
            <Download size="md" />
          </IconButton>
        </div>
        {details}
      </div>
    </Dialog>
  );
}
