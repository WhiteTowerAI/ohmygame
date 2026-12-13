// A picture full size in a dialog, as OhMyGame's canvas media viewer: copy and download it, crop it (its
// canvas-image-crop.tsx's box: drag a new one, move it, or pull its edges, in an aspect ratio or free) or cut it into
// a grid, or run a tool on it (Remove background, a plugin's). A crop or grid is done by the engine (`omg image
// crop|grid`), as new PNGs beside the picture; the caller gets their paths, a tool's files too. Only PNG and JPEG can be
// cut, as the engine reads those.
import { type PointerEvent, type ReactNode, useEffect, useState } from "react";
import { copyText } from "./clipboard.ts";
import { download } from "./download.ts";
import { fileUrl, projectClient } from "./engine.ts";
import { ImageRegion, type Stroke } from "./image-region.tsx";
import { type MediaTool, runTool } from "./media-tools.ts";
import { Copy, Download, Layers3, LayoutGrid, MoreHorizontal, Pencil, Scissors, Spinner, Trash2, Undo2, WandSparkles } from "./icons.ts";
import { t } from "./i18n.ts";
import { Button, Dialog, DropdownMenu, IconButton, Input, type MenuEntry, PIXEL_ART, SegmentedControl, Select, Slider, useToast } from "./ui/index.ts";

type Area = { left: number; top: number; width: number; height: number };
type Point = { x: number; y: number };
const REGION_TOOLS = [
  { mode: "repaint", icon: WandSparkles },
  { mode: "erase", icon: Pencil },
  { mode: "layers", icon: Layers3 },
] as const;
type RegionMode = (typeof REGION_TOOLS)[number]["mode"];
type Mode = "view" | "crop" | "grid" | RegionMode;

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

/** `editable`: it can be cropped and cut here (not on a phone-sized screen, where the canvas only shows). `details` go under it. */
export function ImageDialog({ root, path, editable = true, tools = [], details, onClose, onSaved }: { root: string; path: string; editable?: boolean; tools?: MediaTool[]; details?: ReactNode; onClose: () => void; onSaved: (paths: string[]) => void }) {
  const url = fileUrl(root, path);
  const name = path.slice(path.lastIndexOf("/") + 1);
  const toast = useToast();
  const [mode, setMode] = useState<Mode>("view");
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [area, setArea] = useState<Area>({ left: 0, top: 0, width: 0, height: 0 });
  const [aspect, setAspect] = useState("free");
  const [grid, setGrid] = useState({ columns: 2, rows: 2 });
  /** "Other": the columns and rows are typed. */
  const [custom, setCustom] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [drag, setDrag] = useState<{ start: Point; area: Area; handle: string }>();
  const [regions, setRegions] = useState<RegionMode[]>([]);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [tool, setTool] = useState<Stroke["tool"]>("brush");
  const [diameter, setDiameter] = useState(1);
  const canCopy = window.isSecureContext && typeof ClipboardItem !== "undefined";
  const canCrop = croppable(path);
  const editing = mode !== "view" && mode !== "crop" && mode !== "grid";
  const tooLarge = size.width * size.height > 16 * 1024 * 1024;
  const maxDiameter = Math.min(1024, Math.max(size.width, size.height));
  useEffect(() => {
    if (!editable || !canCrop) return;
    let current = true;
    void projectClient(root).catalog().then((catalog) => {
      if (current) setRegions(REGION_TOOLS.flatMap(({ mode }) => catalog.entries.some((entry) => entry.name === `image_${mode}`) ? [mode] : []));
    }, () => {});
    return () => { current = false; };
  }, [root, editable, canCrop]);

  const select = (next: Stroke[]) => {
    if (!next.length && tool === "erase") setTool("brush");
    setStrokes(next);
    setError(undefined);
  };

  const copy = async () => {
    try {
      const blob = await (await fetch(url)).blob();
      // Clipboards take PNG; a JPEG is drawn into one first.
      const png = blob.type === "image/png" ? blob : await toPng(blob);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      toast({ title: t("imageViewer.copied"), tone: "success" });
    } catch {
      // Some browsers let pages copy text only: the picture's address then.
      if (await copyText(new URL(url, location.href).href)) toast({ title: t("common.copied") });
      else toast({ title: t("imageViewer.copyFailed"), tone: "danger" });
    }
  };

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
      onSaved(await work());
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

  const edit = (options?: { model: string; prompt: string }) =>
    make(async () => {
      const region = strokes.length ? { region: { ...size, strokes } } : {};
      const result = await projectClient(root).run(`image_${mode}`, { file: path, ...region, ...options }, { yes: true });
      return result.files ?? [];
    });

  const start = (next: Mode) => {
    setMode(next);
    setError(undefined);
    setAspect("free");
    setCustom(false);
    setGrid({ columns: 2, rows: 2 });
    setArea({ left: 0, top: 0, ...size });
    setTool("brush");
    setDiameter(clamp(Math.round(Math.min(size.width, size.height) / 15), 1, 1024));
    setStrokes([]);
  };
  const pieces = grid.columns * grid.rows;
  const count = (value: string) => clamp(Math.round(Number(value)) || 1, 1, MAX_PIECES);
  const toolItems: MenuEntry[] = editable
    ? [
        ...(canCrop
          ? [
              { label: t("imageViewer.crop"), icon: <Scissors size="sm" />, onSelect: () => start("crop") },
              { label: t("imageViewer.grid"), icon: <LayoutGrid size="sm" />, onSelect: () => start("grid") },
              ...REGION_TOOLS.filter(({ mode }) => regions.includes(mode)).map(({ mode, icon: Icon }) => ({
                label: t(`imageViewer.${mode}`),
                icon: <Icon size="sm" />,
                disabled: tooLarge,
                description: tooLarge ? t("imageViewer.regionTooLarge") : undefined,
                onSelect: () => start(mode),
              })),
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
    <Dialog open size="lg" title={name} onClose={() => !busy && onClose()} className="image-viewer-dialog">
      <div className={`image-viewer${editing ? " is-editing" : ""}`}>
        <div className="image-viewer-stage">
          <div
            className={`image-viewer-picture${size.width && Math.max(size.width, size.height) <= PIXEL_ART ? " is-pixelated" : ""}`}
            // As large as the stage allows, a small picture too, once its size is known; the crop box is drawn over it in its own pixels.
            style={size.width ? { aspectRatio: `${size.width} / ${size.height}`, width: `min(100%, calc(var(--image-viewer-height) * ${size.width / size.height}))` } : undefined}
          >
            <img src={url} alt={name} draggable={false} onLoad={(event) => setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} />
            {editing && <ImageRegion {...size} strokes={strokes} onChange={select} tool={tool} size={diameter} disabled={busy} label={t("imageViewer.selection")} />}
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
        </div>
        {editing && (
          <fieldset className="image-region-tools" disabled={busy}>
            <SegmentedControl<Stroke["tool"]>
              label={t("imageViewer.selection")}
              value={tool}
              onChange={setTool}
              options={[
                { value: "brush", label: t("imageViewer.brush") },
                { value: "rect", label: t("imageViewer.rectangle") },
                { value: "erase", label: t("imageViewer.eraser"), disabled: !strokes.length },
              ]}
            />
            {tool !== "rect" && (
              <Slider label={t("imageViewer.diameter")} value={diameter} min={1} max={maxDiameter} onChange={setDiameter} format={(value) => `${value}px`} />
            )}
            <span className="image-viewer-spacer" />
            <IconButton label={t("imageViewer.undo")} disabled={!strokes.length} onClick={() => select(strokes.slice(0, -1))}>
              <Undo2 size="sm" />
            </IconButton>
            <IconButton label={t("imageViewer.clear")} disabled={!strokes.length} onClick={() => select([])}>
              <Trash2 size="sm" />
            </IconButton>
          </fieldset>
        )}
        {error && (
          <p className="image-viewer-error" role="alert">
            {error}
          </p>
        )}
        <div className="image-viewer-footer">
          {editing && (
            <RegionActions root={root} mode={mode} selected={!!strokes.length} busy={busy} onCancel={() => start("view")} onSave={edit} />
          )}
          {mode === "view" && (
            <>
              <span className="image-viewer-size">{size.width > 0 && `${size.width} × ${size.height}`}</span>
              {canCopy && (
                <IconButton label={t("imageViewer.copy")} onClick={() => void copy()}>
                  <Copy size="md" />
                </IconButton>
              )}
              <IconButton label={t("imageViewer.download")} onClick={() => download(url, name)}>
                <Download size="md" />
              </IconButton>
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
      </div>
    </Dialog>
  );
}

type ImageModel = { name: string; label?: string; maxImages?: number; default?: boolean };

function RegionActions({ root, mode, selected, busy, onCancel, onSave }: {
  root: string;
  mode: RegionMode;
  selected: boolean;
  busy: boolean;
  onCancel: () => void;
  onSave: (options?: { model: string; prompt: string }) => Promise<void>;
}) {
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState("");
  const [models, setModels] = useState<ImageModel[] | "failed">();
  useEffect(() => {
    if (mode !== "repaint") return;
    let current = true;
    void projectClient(root).run("models", { media: "image" }).then((result) => {
      if (!current) return;
      const list = (result.data as { media: { models: ImageModel[]; off?: boolean }[] }).media[0];
      const available = list?.models.filter((item) => item.maxImages !== 0) ?? [];
      setModels(available);
      if (!list?.off) setModel(available.find((item) => item.default)?.name ?? "");
    }, () => { if (current) setModels("failed"); });
    return () => { current = false; };
  }, [mode, root]);
  const ready = (selected || mode === "layers") && (mode !== "repaint" || (model && prompt.trim()));
  const label = t(`imageViewer.${mode}`);
  return (
    <>
      <p className="image-region-hint">
        {mode === "layers" && selected ? t("imageViewer.splitSelection") : t(`imageViewer.${mode}Hint`)}
      </p>
      {mode === "repaint" && (
        <>
          <Input className="image-region-prompt" aria-label={t("canvas.promptEditor")} placeholder={t("imageViewer.repaintPrompt")} value={prompt} disabled={busy} onChange={(event) => setPrompt(event.target.value)} />
          {Array.isArray(models) && models.length ? (
            <Select
              label={t("canvas.model")}
              placeholder={t("imageViewer.chooseModel")}
              value={model}
              onChange={setModel}
              disabled={busy}
              options={models.map((item) => ({ value: item.name, label: item.label ?? item.name }))}
            />
          ) : (
            <span className="image-viewer-size" role="status">
              {models === "failed" ? t("canvas.modelsFailed") : !models ? t("canvas.loadingModels") : t("imageViewer.noEditModel")}
            </span>
          )}
        </>
      )}
      <Button disabled={busy} onClick={onCancel}>{t("common.cancel")}</Button>
      <Button variant="primary" disabled={busy || !ready} icon={busy ? <Spinner size="sm" /> : undefined} onClick={() => void onSave(mode === "repaint" ? { model, prompt: prompt.trim() } : undefined)}>
        {label}
      </Button>
    </>
  );
}

async function toPng(blob: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
  bitmap.close();
  return new Promise((resolve, reject) => canvas.toBlob((png) => (png ? resolve(png) : reject(new Error("no PNG"))), "image/png"));
}
