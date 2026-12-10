// Usage heatmap colors and shareable usage card dialog (landscape, portrait, strip; dark/light; crisp Canvas 2D export).
import { useEffect, useMemo, useRef, useState } from "react";
import { keepChoice } from "../choices.ts";
import { download } from "../download.ts";
import { language, t } from "../i18n.ts";
import { Copy, Download } from "../icons.ts";
import { Button, Dialog, SegmentedControl, Switch, useToast } from "../ui/index.ts";
import { compact, duration, heatmap, RANGES, type Range, startOf, type Stats, summarize, tokensOf } from "./usage.tsx";

export type UsageColor = "blue" | "green" | "orange" | "purple" | "pink" | "mono";
type CardLayout = "landscape" | "portrait" | "strip";
type CardLook = "dark" | "light";

const USAGE_COLORS: readonly UsageColor[] = ["blue", "green", "orange", "purple", "pink", "mono"];
const CARD_LAYOUTS: readonly CardLayout[] = ["landscape", "portrait", "strip"];

const COLOR_VALUES: Record<UsageColor, { page: string; dark: string; light: string }> = {
  blue: { page: "var(--color-accent)", dark: "#4C8DFF", light: "#2563EB" },
  green: { page: "#22A55B", dark: "#3FCF7A", light: "#1F9D55" },
  orange: { page: "#F07A1A", dark: "#FF9A3D", light: "#EA6C0C" },
  purple: { page: "#8B5CF6", dark: "#A68BFF", light: "#7C4DEB" },
  pink: { page: "#E5488A", dark: "#FF6FA8", light: "#DB2F77" },
  mono: { page: "var(--color-text)", dark: "#EDF1FC", light: "#11151D" },
};

const COLOR_KEY = "ohmygame:usage-color";

export function readUsageColor(): UsageColor {
  try {
    const stored = localStorage.getItem(COLOR_KEY);
    return USAGE_COLORS.includes(stored as UsageColor) ? (stored as UsageColor) : "blue";
  } catch {
    return "blue";
  }
}

export function saveUsageColor(color: UsageColor): void {
  keepChoice(COLOR_KEY, color === "blue" ? null : color);
}

export function usageColorValue(color: UsageColor): string {
  return COLOR_VALUES[color].page;
}

export function ColorSwatches({ value, onChange }: { value: UsageColor; onChange: (next: UsageColor) => void }) {
  return (
    <div className="usage-colors" role="radiogroup" aria-label={t("usage.color.label")}>
      {USAGE_COLORS.map((color) => (
        <button
          key={color}
          type="button"
          role="radio"
          aria-checked={value === color}
          aria-label={t(`usage.color.${color}`)}
          title={t(`usage.color.${color}`)}
          className={`usage-color-swatch${value === color ? " is-selected" : ""}`}
          style={{ "--swatch": COLOR_VALUES[color].page } as React.CSSProperties}
          onClick={() => onChange(color)}
        />
      ))}
    </div>
  );
}

const DIMENSIONS: Record<CardLayout, { width: number; height: number; weeks: number }> = {
  landscape: { width: 1080, height: 608, weeks: 44 },
  portrait: { width: 760, height: 960, weeks: 34 },
  strip: { width: 1200, height: 340, weeks: 52 },
};

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

function drawCard(
  canvas: HTMLCanvasElement,
  options: {
    stats: Stats;
    range: Range;
    layout: CardLayout;
    look: CardLook;
    color: UsageColor;
    identity?: { name: string };
  },
): void {
  const { stats, range, layout, look, color, identity } = options;
  const dim = DIMENSIONS[layout];
  const dpr = 2;
  canvas.width = dim.width * dpr;
  canvas.height = dim.height * dpr;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.scale(dpr, dpr);

  const summary = summarize(stats, range);
  // Keep the exported heatmap scoped to the chosen range so shorter exports don't disclose older activity.
  const rangeStart = startOf(range, stats.today);
  const scopedRows = stats.rows.filter((row) => (!rangeStart || row.date >= rangeStart) && row.date <= stats.today);
  const mapWeeks = range === "7d" ? 2 : range === "30d" ? Math.min(dim.weeks, 6) : dim.weeks;
  const weeks = heatmap(scopedRows, stats.today, mapWeeks);
  const total = tokensOf(summary.totals);
  const read = summary.totals.input + summary.totals.cacheRead + summary.totals.cacheWrite;
  const cacheHit = read ? Math.round((summary.totals.cacheRead / read) * 100) : 0;

  const dark = look === "dark";
  const accent = dark ? COLOR_VALUES[color].dark : COLOR_VALUES[color].light;
  const bg = dark ? "#111318" : "#F8F9FB";
  const surface = dark ? "#181B22" : "#FFFFFF";
  const border = dark ? "rgba(255, 255, 255, 0.09)" : "rgba(15, 23, 42, 0.09)";
  const text = dark ? "#F3F5F9" : "#11151D";
  const muted = dark ? "#9AA3B2" : "#647084";
  const cellEmpty = dark ? "rgba(255, 255, 255, 0.06)" : "rgba(15, 23, 42, 0.06)";
  const font = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif';

  // Background
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, dim.width, dim.height);

  // Subtle accent glow at top right
  const glow = ctx.createRadialGradient(dim.width * 0.88, dim.height * 0.08, 12, dim.width * 0.88, dim.height * 0.08, dim.width * 0.55);
  glow.addColorStop(0, hexToRgba(accent, dark ? 0.14 : 0.1));
  glow.addColorStop(1, hexToRgba(accent, 0));
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, dim.width, dim.height);

  // Outer card border
  const pad = layout === "strip" ? 28 : 40;
  roundRect(ctx, 16, 16, dim.width - 32, dim.height - 32, 24);
  ctx.fillStyle = surface;
  ctx.fill();
  ctx.strokeStyle = border;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  const innerX = pad + 12;
  const innerRight = dim.width - pad - 12;
  const innerW = innerRight - innerX;

  // Header: Brand mark + title + range badge / identity
  let y = layout === "strip" ? 44 : 56;
  roundRect(ctx, innerX, y, 36, 36, 10);
  ctx.fillStyle = accent;
  ctx.fill();
  ctx.fillStyle = dark && color === "mono" ? "#11151D" : "#FFFFFF";
  ctx.font = `700 18px ${font}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("O", innerX + 18, y + 19);

  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = text;
  ctx.font = `600 19px ${font}`;
  ctx.fillText("OhMyGame", innerX + 48, y + 17);
  ctx.fillStyle = muted;
  ctx.font = `400 13px ${font}`;
  ctx.fillText(identity ? identity.name : t("usage.card.subtitle"), innerX + 48, y + 35);

  // Range pill on top right
  const rangeLabel = t(`usage.card.range.${range}`);
  const untilLabel = t("usage.card.until", { date: new Intl.DateTimeFormat(language(), { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${stats.today}T00:00:00Z`)) });
  ctx.textAlign = "right";
  ctx.fillStyle = text;
  ctx.font = `600 14px ${font}`;
  ctx.fillText(rangeLabel, innerRight, y + 16);
  ctx.fillStyle = muted;
  ctx.font = `400 12px ${font}`;
  ctx.fillText(untilLabel, innerRight, y + 34);

  const cellColor = (level: 0 | 1 | 2 | 3 | 4) => {
    if (level === 0) return cellEmpty;
    if (level === 1) return hexToRgba(accent, 0.28);
    if (level === 2) return hexToRgba(accent, 0.52);
    if (level === 3) return hexToRgba(accent, 0.78);
    return accent;
  };

  const drawHeatmap = (hx: number, hy: number, hw: number, hh: number) => {
    const gap = 4;
    const cols = weeks.length;
    const cellW = Math.floor((hw - gap * (cols - 1)) / cols);
    const cellH = Math.floor((hh - gap * 6) / 7);
    const size = Math.max(4, Math.min(cellW, cellH, 16));
    const gridW = cols * size + (cols - 1) * gap;
    const startX = hx + Math.max(0, Math.floor((hw - gridW) / 2));
    for (let w = 0; w < cols; w++) {
      for (let d = 0; d < 7; d++) {
        const cell = weeks[w]![d]!;
        if (cell.future) continue;
        roundRect(ctx, startX + w * (size + gap), hy + d * (size + gap), size, size, Math.max(2, Math.round(size * 0.22)));
        ctx.fillStyle = cellColor(cell.level);
        ctx.fill();
      }
    }
    return hy + 7 * size + 6 * gap;
  };

  const drawStats = (sx: number, sy: number, sw: number, columns: number) => {
    const items = [
      { label: t("usage.total"), value: compact(total), accent: true },
      { label: t("usage.card.cacheHit"), value: `${cacheHit}%` },
      { label: t("usage.card.longestStreak"), value: t(summary.longest === 1 ? "usage.card.daysOne" : "usage.card.days", { count: summary.longest }) },
      { label: t("usage.time"), value: summary.totals.durationMs ? duration(summary.totals.durationMs) : "—" },
    ];
    const gap = 14;
    const boxW = (sw - gap * (columns - 1)) / columns;
    const boxH = layout === "strip" ? 76 : 86;
    items.forEach((item, index) => {
      const col = index % columns;
      const row = Math.floor(index / columns);
      const bx = sx + col * (boxW + gap);
      const by = sy + row * (boxH + gap);
      roundRect(ctx, bx, by, boxW, boxH, 14);
      ctx.fillStyle = dark ? "rgba(255, 255, 255, 0.03)" : "rgba(15, 23, 42, 0.025)";
      ctx.fill();
      ctx.strokeStyle = border;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.textAlign = "left";
      ctx.fillStyle = muted;
      ctx.font = `500 12px ${font}`;
      ctx.fillText(item.label, bx + 16, by + 28);
      ctx.fillStyle = item.accent ? accent : text;
      ctx.font = `700 ${layout === "strip" ? 24 : 28}px ${font}`;
      ctx.fillText(item.value, bx + 16, by + (layout === "strip" ? 58 : 64));
    });
    const rows = Math.ceil(items.length / columns);
    return sy + rows * boxH + (rows - 1) * gap;
  };

  const drawTopModels = (mx: number, my: number, mw: number, maxItems: number) => {
    const top = summary.models.slice(0, maxItems);
    if (!top.length) return;
    ctx.textAlign = "left";
    ctx.fillStyle = muted;
    ctx.font = `600 12px ${font}`;
    ctx.fillText(t("usage.card.topModels"), mx, my + 12);
    let cy = my + 30;
    for (const model of top) {
      const modelTokens = tokensOf(model);
      const share = total ? modelTokens / total : 0;
      const shareText = share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`;
      ctx.textAlign = "left";
      ctx.fillStyle = text;
      ctx.font = `500 14px ${font}`;
      const label = model.label.length > 32 ? `${model.label.slice(0, 31)}…` : model.label;
      ctx.fillText(label, mx, cy);
      ctx.textAlign = "right";
      ctx.fillStyle = muted;
      ctx.font = `500 13px ${font}`;
      ctx.fillText(`${compact(modelTokens)} · ${shareText}`, mx + mw, cy);
      roundRect(ctx, mx, cy + 8, mw, 6, 3);
      ctx.fillStyle = cellEmpty;
      ctx.fill();
      roundRect(ctx, mx, cy + 8, Math.max(6, mw * share), 6, 3);
      ctx.fillStyle = accent;
      ctx.fill();
      cy += 34;
    }
  };

  if (layout === "strip") {
    y += 58;
    const leftW = 460;
    drawStats(innerX, y, leftW, 2);
    drawHeatmap(innerX + leftW + 28, y + 10, innerW - leftW - 28, 160);
  } else if (layout === "landscape") {
    y += 60;
    y = drawStats(innerX, y, innerW, 4) + 26;
    const mapEnd = drawHeatmap(innerX, y, innerW, 136);
    drawTopModels(innerX, mapEnd + 24, innerW, 3);
  } else {
    y += 64;
    y = drawStats(innerX, y, innerW, 2) + 28;
    const mapEnd = drawHeatmap(innerX, y, innerW, 148);
    drawTopModels(innerX, mapEnd + 30, innerW, 5);
  }

  // Footer note
  ctx.textAlign = "left";
  ctx.fillStyle = muted;
  ctx.font = `400 12px ${font}`;
  ctx.fillText(t(summary.activeDays === 1 ? "usage.card.activeDaysOne" : "usage.card.activeDays", { count: summary.activeDays }), innerX, dim.height - 34);
  ctx.textAlign = "right";
  ctx.fillText("ohmygame.ai", innerRight, dim.height - 34);
}

export function UsageShareDialog({
  open,
  onClose,
  stats,
  range: initialRange,
  color,
  onColor,
  userName,
}: {
  open: boolean;
  onClose: () => void;
  stats: Stats;
  range: Range;
  color: UsageColor;
  onColor: (next: UsageColor) => void;
  userName?: string;
}) {
  const toast = useToast();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [range, setRange] = useState<Range>(initialRange);
  const [layout, setLayout] = useState<CardLayout>("landscape");
  const [look, setLook] = useState<CardLook>(() => (document.documentElement.dataset.appearance === "light" ? "light" : "dark"));
  const [showIdentity, setShowIdentity] = useState(false);
  const [busy, setBusy] = useState(false);
  const canCopy = typeof navigator !== "undefined" && typeof navigator.clipboard?.write === "function" && typeof ClipboardItem !== "undefined";

  useEffect(() => {
    if (open) setRange(initialRange);
  }, [open, initialRange]);

  const identity = useMemo(() => (showIdentity && userName ? { name: userName } : undefined), [showIdentity, userName]);

  useEffect(() => {
    if (!open || !canvasRef.current) return;
    drawCard(canvasRef.current, { stats, range, layout, look, color, identity });
  }, [open, stats, range, layout, look, color, identity]);

  const toBlob = (): Promise<Blob> =>
    new Promise((resolve, reject) => {
      const canvas = canvasRef.current;
      if (!canvas) return reject(new Error("No canvas"));
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Could not render PNG"))), "image/png");
    });

  const copyImage = async () => {
    if (!canCopy) return;
    setBusy(true);
    try {
      // Pass the PNG promise directly into ClipboardItem inside the click gesture (required by Safari/WebKit).
      await navigator.clipboard.write([new ClipboardItem({ "image/png": toBlob() })]);
      toast({ title: t("usage.share.copied"), tone: "success" });
    } catch {
      toast({ title: t("usage.share.failed"), tone: "danger" });
    } finally {
      setBusy(false);
    }
  };

  const saveImage = async () => {
    setBusy(true);
    try {
      download(await toBlob(), `ohmygame-usage-${range}-${stats.today}.png`);
    } catch {
      toast({ title: t("usage.share.failed"), tone: "danger" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      size="lg"
      title={t("usage.share.title")}
      description={t("usage.share.description")}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.close")}
          </Button>
          {canCopy ? (
            <Button icon={<Copy size="sm" />} disabled={busy} onClick={() => void copyImage()}>
              {t("usage.share.copy")}
            </Button>
          ) : null}
          <Button variant="primary" icon={<Download size="sm" />} disabled={busy} onClick={() => void saveImage()}>
            {t("usage.share.save")}
          </Button>
        </>
      }
    >
      <div className="usage-share-controls">
        <SegmentedControl<Range> size="sm" label={t("usage.range")} value={range} onChange={setRange} options={RANGES.map((each) => ({ value: each, label: t(`usage.${each}`) }))} />
        <SegmentedControl<CardLayout> size="sm" label={t("usage.share.layout")} value={layout} onChange={setLayout} options={CARD_LAYOUTS.map((each) => ({ value: each, label: t(`usage.share.layouts.${each}`) }))} />
        <SegmentedControl<CardLook>
          size="sm"
          label={t("usage.share.look")}
          value={look}
          onChange={setLook}
          options={[
            { value: "dark", label: t("usage.share.dark") },
            { value: "light", label: t("usage.share.light") },
          ]}
        />
        <ColorSwatches value={color} onChange={onColor} />
        {userName ? (
          <label className="usage-share-identity">
            <span>{t("usage.share.identity")}</span>
            <Switch checked={showIdentity} label={t("usage.share.identity")} onChange={setShowIdentity} />
          </label>
        ) : null}
      </div>
      <div className="usage-share-stage">
        <canvas ref={canvasRef} className={`usage-share-canvas is-${layout}`} />
      </div>
    </Dialog>
  );
}
