// Usage heatmap colors and shareable vector SVG usage card dialog (landscape, portrait, strip; dark/light; 2x PNG export).
import { type CSSProperties, type Ref, useEffect, useMemo, useRef, useState } from "react";
import { BrandLogoArt } from "../brand/brand-logo.tsx";
import { keepChoice, readChoice } from "../choices.ts";
import { download } from "../download.ts";
import { language, t } from "../i18n.ts";
import { Copy, Download } from "../icons.ts";
import { Button, Dialog, SegmentedControl, Switch, useToast } from "../ui/index.ts";
import { compact, heatmap, RANGES, type Range, startOf, type Stats, summarize, tokensOf, type UsageGroup } from "./usage.tsx";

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
  const stored = readChoice(COLOR_KEY);
  return USAGE_COLORS.includes(stored as UsageColor) ? (stored as UsageColor) : "blue";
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
          style={{ "--swatch": COLOR_VALUES[color].page } as CSSProperties}
          onClick={() => onChange(color)}
        />
      ))}
    </div>
  );
}

// ---------- SVG card ----------

const CARD_FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';

const SIZES: Record<CardLayout, { width: number; height: number }> = {
  landscape: { width: 1200, height: 640 },
  portrait: { width: 1080, height: 1440 },
  strip: { width: 1200, height: 420 },
};

interface Palette {
  background: string;
  text: string;
  secondary: string;
  faint: string;
  track: string;
  accent: string;
  levels: string[];
}

function mix(color: string, background: string, share: number): string {
  const channels = (hex: string) => [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
  const top = channels(color);
  const bottom = channels(background);
  return `#${top
    .map((value, index) => Math.round(value * share + bottom[index]! * (1 - share)).toString(16).padStart(2, "0"))
    .join("")}`;
}

function palette(look: CardLook, color: UsageColor): Palette {
  const base =
    look === "dark"
      ? { background: "#11151D", text: "#F5F7FB", secondary: "#A3AAB8", faint: "#6B7383", track: "#232A36", empty: "#1C222D" }
      : { background: "#FFFFFF", text: "#11151D", secondary: "#545B68", faint: "#9097A3", track: "#ECEEF2", empty: "#EFF1F4" };
  const accent = COLOR_VALUES[color][look];
  return {
    ...base,
    accent,
    levels: [base.empty, ...[0.3, 0.55, 0.8, 1].map((share) => mix(accent, base.background, share))],
  };
}

function formatDay(date: string, options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" }): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Intl.DateTimeFormat(language(), { ...options, timeZone: "UTC" }).format(new Date(Date.UTC(year!, month! - 1, day!)));
}

function shortDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return t("usage.underMinute");
  if (minutes < 60) return t("usage.minutes", { count: minutes });
  return t("usage.hours", { count: Number((minutes / 60).toFixed(minutes >= 600 ? 0 : 1)) });
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  return [...(parts[0] ?? "?")].slice(0, 2).join("").toUpperCase();
}

function truncate(value: string, length: number): string {
  const chars = [...value];
  return chars.length <= length ? value : `${chars.slice(0, length - 1).join("")}…`;
}

/** Fetches a remote avatar as a data URL so an exported SVG never taints the canvas. */
function useImageDataUrl(url: string | undefined, active: boolean): string | undefined {
  const [dataUrl, setDataUrl] = useState<string>();
  useEffect(() => {
    if (!active || !url) return void setDataUrl(undefined);
    let live = true;
    fetch(url)
      .then((res) => (res.ok ? res.blob() : Promise.reject(new Error("unavailable"))))
      .then(
        (blob) =>
          new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
          }),
      )
      .then((encoded) => live && setDataUrl(encoded))
      .catch(() => live && setDataUrl(undefined));
    return () => {
      live = false;
    };
  }, [url, active]);
  return dataUrl;
}

interface CardIdentity {
  name: string;
  avatar?: string;
}

interface CardParts {
  identity?: CardIdentity;
  colors: Palette;
  summary: ReturnType<typeof summarize>;
  weeks: ReturnType<typeof heatmap>;
  yearActiveDays: number;
  tokens: number;
  range: Range;
  period: string;
  width: number;
  height: number;
}

function UsageCard({
  ref,
  layout,
  look,
  color,
  stats,
  range,
  identity,
}: {
  ref?: Ref<SVGSVGElement>;
  layout: CardLayout;
  look: CardLook;
  color: UsageColor;
  stats: Stats;
  range: Range;
  identity?: CardIdentity;
}) {
  const { width, height } = SIZES[layout];
  const colors = palette(look, color);
  const summary = useMemo(() => summarize(stats, range), [stats, range]);
  const weeks = useMemo(() => heatmap(stats.rows, stats.today, 52), [stats]);
  const yearActiveDays = useMemo(() => weeks.reduce((sum, week) => sum + week.filter((cell) => !cell.future && cell.tokens > 0).length, 0), [weeks]);
  const tokens = tokensOf(summary.totals);
  const start = startOf(range, stats.today);
  const period = start ? `${formatDay(start)} – ${formatDay(stats.today)}` : t("usage.card.until", { date: formatDay(stats.today, { dateStyle: "medium" }) });
  const card: CardParts = { colors, summary, weeks, yearActiveDays, tokens, range, period, width, height, identity };
  return (
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      fontFamily={CARD_FONT}
      role="img"
      aria-label={`${t("usage.title")}: ${compact(tokens)}`}
      className={`usage-share-svg is-${layout}`}
    >
      <rect width={width} height={height} rx="40" fill={colors.background} />
      {look === "light" ? <rect x="0.5" y="0.5" width={width - 1} height={height - 1} rx="40" fill="none" stroke={colors.track} /> : null}
      {layout === "landscape" ? <Landscape {...card} /> : layout === "portrait" ? <Portrait {...card} /> : <Strip {...card} />}
    </svg>
  );
}

function Landscape({ colors, summary, weeks, yearActiveDays, tokens, range, period, width, height, identity }: CardParts) {
  return (
    <>
      <Header colors={colors} identity={identity} x={64} y={52} size={56} />
      <Period colors={colors} range={range} period={period} x={width - 64} y={84} />
      <text x="64" y="176" fontSize="22" fill={colors.faint}>
        {t("usage.total")}
      </text>
      <text x="60" y="262" fontSize="88" fontWeight="700" letterSpacing="-2" fill={colors.text}>
        {compact(tokens)}
      </text>
      <Facts colors={colors} summary={summary} x={64} y={316} columns={4} columnWidth={152} rowHeight={0} size={28} />
      <Models colors={colors} models={summary.models} tokens={tokens} x={700} y={176} width={width - 764} count={4} />
      <Heatmap colors={colors} weeks={weeks} activeDays={yearActiveDays} x={64} y={436} width={width - 128} />
      <Footer colors={colors} identity={identity} x={64} y={height - 36} width={width - 128} />
    </>
  );
}

function Portrait({ colors, summary, weeks, yearActiveDays, tokens, range, period, width, height, identity }: CardParts) {
  return (
    <>
      <Header colors={colors} identity={identity} x={72} y={72} size={72} />
      <Period colors={colors} range={range} period={period} x={width - 72} y={112} />
      <text x="72" y="290" fontSize="30" fill={colors.faint}>
        {t("usage.total")}
      </text>
      <text x="66" y="420" fontSize="150" fontWeight="700" letterSpacing="-4" fill={colors.text}>
        {compact(tokens)}
      </text>
      <Facts colors={colors} summary={summary} x={72} y={510} columns={2} columnWidth={468} rowHeight={120} size={46} />
      <Models colors={colors} models={summary.models} tokens={tokens} x={72} y={800} width={width - 144} count={4} rowHeight={64} size={26} />
      <Heatmap colors={colors} weeks={weeks} activeDays={yearActiveDays} x={72} y={1166} width={width - 144} />
      <Footer colors={colors} identity={identity} x={72} y={height - 56} width={width - 144} />
    </>
  );
}

function Strip({ colors, weeks, yearActiveDays, tokens, range, period, width, height, identity }: CardParts) {
  return (
    <>
      <Header colors={colors} identity={identity} x={64} y={48} size={56} />
      <text x={width - 64} y="86" fontSize="44" fontWeight="700" textAnchor="end" fill={colors.text}>
        {compact(tokens)}
        <tspan fontSize="20" fontWeight="400" fill={colors.secondary}>{` ${t("usage.card.tokens")}`}</tspan>
      </text>
      <text x={width - 64} y="116" fontSize="17" textAnchor="end" fill={colors.faint}>{`${t(`usage.card.range.${range}`)} · ${period}`}</text>
      <Heatmap colors={colors} weeks={weeks} activeDays={yearActiveDays} x={64} y={192} width={width - 128} />
      <Footer colors={colors} identity={identity} x={64} y={height - 30} width={width - 128} />
    </>
  );
}

function Logo({ x, y, size }: { x: number; y: number; size: number }) {
  return (
    <g transform={`translate(${x} ${y}) scale(${size / 280})`}>
      <BrandLogoArt gradient="usage-card-logo" />
    </g>
  );
}

function Header({ colors, identity, x, y, size }: { colors: Palette; identity?: CardIdentity; x: number; y: number; size: number }) {
  if (!identity) {
    const mark = Math.round(size * 0.78);
    const top = y + (size - mark) / 2;
    return (
      <>
        <Logo x={x} y={top} size={mark} />
        <text x={x + mark + 12} y={top + mark * 0.72} fontSize={mark * 0.56} fontWeight="650" fill={colors.text}>
          OhMyGame
        </text>
      </>
    );
  }
  const radius = size / 2;
  return (
    <>
      <defs>
        <clipPath id="usage-card-avatar">
          <circle cx={x + radius} cy={y + radius} r={radius} />
        </clipPath>
      </defs>
      {identity.avatar ? (
        <image href={identity.avatar} x={x} y={y} width={size} height={size} preserveAspectRatio="xMidYMid slice" clipPath="url(#usage-card-avatar)" />
      ) : (
        <>
          <circle cx={x + radius} cy={y + radius} r={radius} fill={mix(colors.accent, colors.background, 0.2)} />
          <text x={x + radius} y={y + radius + size * 0.13} fontSize={size * 0.38} fontWeight="650" textAnchor="middle" fill={colors.accent}>
            {initials(identity.name)}
          </text>
        </>
      )}
      <circle cx={x + radius} cy={y + radius} r={radius - 0.5} fill="none" stroke={colors.text} strokeOpacity="0.12" />
      <text x={x + size + 16} y={y + size * 0.46} fontSize={size * 0.44} fontWeight="650" fill={colors.text}>
        {truncate(identity.name, 24)}
      </text>
      <text x={x + size + 16} y={y + size * 0.88} fontSize={size * 0.3} fill={colors.faint}>
        {t("usage.card.subtitle")}
      </text>
    </>
  );
}

function Period({ colors, range, period, x, y }: { colors: Palette; range: Range; period: string; x: number; y: number }) {
  return (
    <>
      <text x={x} y={y} fontSize="20" textAnchor="end" fill={colors.secondary}>
        {t(`usage.card.range.${range}`)}
      </text>
      <text x={x} y={y + 26} fontSize="18" textAnchor="end" fill={colors.faint}>
        {period}
      </text>
    </>
  );
}

function Facts({
  colors,
  summary,
  x,
  y,
  columns,
  columnWidth,
  rowHeight,
  size,
}: {
  colors: Palette;
  summary: ReturnType<typeof summarize>;
  x: number;
  y: number;
  columns: number;
  columnWidth: number;
  rowHeight: number;
  size: number;
}) {
  const { totals } = summary;
  const read = totals.input + totals.cacheRead + totals.cacheWrite;
  const hit = read > 0 ? Math.round((totals.cacheRead / read) * 100) : undefined;
  const facts = [
    { label: t("usage.input"), value: compact(read) },
    { label: t("usage.output"), value: compact(totals.output) },
    totals.durationMs > 0
      ? { label: t("usage.time"), value: shortDuration(totals.durationMs) }
      : { label: t("usage.card.cacheHit"), value: hit !== undefined ? `${hit}%` : "—" },
    { label: t("usage.card.longestStreak"), value: t(summary.longest === 1 ? "usage.card.daysOne" : "usage.card.days", { count: summary.longest }) },
  ];
  return (
    <>
      {facts.map((fact, index) => (
        <g key={fact.label} transform={`translate(${x + (index % columns) * columnWidth} ${y + Math.floor(index / columns) * rowHeight})`}>
          <text fontSize={size * 0.6} fill={colors.faint}>
            {fact.label}
          </text>
          <text y={size * 1.36} fontSize={size} fontWeight="600" fill={colors.text}>
            {fact.value}
          </text>
        </g>
      ))}
    </>
  );
}

function Models({
  colors,
  models,
  tokens,
  x,
  y,
  width,
  count,
  rowHeight = 48,
  size = 20,
}: {
  colors: Palette;
  models: UsageGroup[];
  tokens: number;
  x: number;
  y: number;
  width: number;
  count: number;
  rowHeight?: number;
  size?: number;
}) {
  const shown = models.slice(0, count);
  if (!shown.length) return null;
  const repeated = new Set(shown.map((model) => model.label).filter((label, index, labels) => labels.indexOf(label) !== index));
  const characters = Math.floor(width / (size * 0.62)) - 10;
  return (
    <>
      <text x={x} y={y} fontSize={size * 1.1} fill={colors.faint}>
        {t("usage.card.topModels")}
      </text>
      {shown.map((model, index) => {
        const modelTokens = tokensOf(model);
        const share = tokens > 0 ? modelTokens / tokens : 0;
        const rowY = y + 38 + index * rowHeight + (size - 20);
        const label = repeated.has(model.label) ? truncate(model.label, Math.max(12, characters - 14)) : truncate(model.label, characters);
        return (
          <g key={model.key}>
            <text x={x} y={rowY} fontSize={size} fontWeight="550" fill={colors.text}>
              {label}
              {repeated.has(model.label) && model.detail ? <tspan fontWeight="400" fill={colors.faint}>{` · ${truncate(model.detail, 14)}`}</tspan> : null}
            </text>
            <text x={x + width} y={rowY} fontSize={size * 0.9} textAnchor="end" fill={colors.secondary}>
              {`${compact(modelTokens)} · ${share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`}`}
            </text>
            <rect x={x} y={rowY + 12} width={width} height="6" rx="3" fill={colors.track} />
            <rect x={x} y={rowY + 12} width={Math.max(6, width * share)} height="6" rx="3" fill={colors.accent} />
          </g>
        );
      })}
    </>
  );
}

function Heatmap({ colors, weeks, activeDays, x, y, width }: { colors: Palette; weeks: ReturnType<typeof heatmap>; activeDays: number; x: number; y: number; width: number }) {
  const pitch = width / weeks.length;
  const cell = pitch - Math.max(3, pitch * 0.2);
  return (
    <>
      <text x={x} y={y - 16} fontSize="17" fill={colors.faint}>
        {t("usage.pastYear")}
      </text>
      <text x={x + width} y={y - 16} fontSize="17" textAnchor="end" fill={colors.faint}>
        {t(activeDays === 1 ? "usage.card.activeDaysOne" : "usage.card.activeDays", { count: activeDays })}
      </text>
      {weeks.map((week, column) =>
        week.map((day, row) =>
          day.future ? null : <rect key={day.date} x={x + column * pitch} y={y + row * pitch} width={cell} height={cell} rx={cell / 5} fill={colors.levels[day.level]} />,
        ),
      )}
    </>
  );
}

function Footer({ colors, identity, x, y, width }: { colors: Palette; identity?: CardIdentity; x: number; y: number; width: number }) {
  const right = x + width;
  return (
    <>
      {identity ? (
        <>
          <Logo x={x} y={y - 17} size={22} />
          <text x={x + 30} y={y} fontSize="17" fill={colors.faint}>
            <tspan fontWeight="650" fill={colors.secondary}>
              OhMyGame
            </tspan>
            {" · ohmygame.ai"}
          </text>
        </>
      ) : (
        <text x={x} y={y} fontSize="17" fill={colors.faint}>
          ohmygame.ai
        </text>
      )}
      <text x={right - 136} y={y} fontSize="15" textAnchor="end" fill={colors.faint}>
        {t("usage.less")}
      </text>
      {colors.levels.map((fill, index) => (
        <rect key={index} x={right - 128 + index * 18} y={y - 13} width="14" height="14" rx="3" fill={fill} />
      ))}
      <text x={right} y={y} fontSize="15" textAnchor="end" fill={colors.faint}>
        {t("usage.more")}
      </text>
    </>
  );
}

async function svgToPng(svg: SVGSVGElement, scale: number): Promise<Blob> {
  const width = Number(svg.getAttribute("width"));
  const height = Number(svg.getAttribute("height"));
  const markup = new XMLSerializer().serializeToString(svg);
  const image = new Image();
  image.decoding = "async";
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas is unavailable");
  context.scale(scale, scale);
  context.drawImage(image, 0, 0, width, height);
  return await new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Could not encode PNG"))), "image/png"));
}

export function UsageShareDialog({
  open,
  onClose,
  stats,
  range: initialRange,
  color,
  onColor,
  user,
}: {
  open: boolean;
  onClose: () => void;
  stats: Stats;
  range: Range;
  color: UsageColor;
  onColor: (next: UsageColor) => void;
  user?: { name?: string; email?: string; avatarUrl?: string } | null;
}) {
  const toast = useToast();
  const svgRef = useRef<SVGSVGElement>(null);
  const [range, setRange] = useState<Range>(initialRange);
  const [layout, setLayout] = useState<CardLayout>("landscape");
  const [look, setLook] = useState<CardLook>(() => (document.documentElement.dataset.appearance === "light" ? "light" : "dark"));
  const [showIdentity, setShowIdentity] = useState(false);
  const [busy, setBusy] = useState(false);
  const canCopy = typeof navigator !== "undefined" && typeof navigator.clipboard?.write === "function" && typeof ClipboardItem !== "undefined";

  useEffect(() => {
    if (open) setRange(initialRange);
  }, [open, initialRange]);

  const identityName = user?.name?.trim() || user?.email?.split("@")[0]?.trim();
  const avatarDataUrl = useImageDataUrl(user?.avatarUrl, open && showIdentity && Boolean(identityName));
  const identity = useMemo<CardIdentity | undefined>(() => (showIdentity && identityName ? { name: identityName, ...(avatarDataUrl ? { avatar: avatarDataUrl } : {}) } : undefined), [showIdentity, identityName, avatarDataUrl]);

  const toPng = (): Promise<Blob> => {
    if (!svgRef.current) return Promise.reject(new Error("No card"));
    return svgToPng(svgRef.current, 2);
  };

  const copyImage = async () => {
    if (!canCopy) return;
    setBusy(true);
    try {
      // Pass the PNG promise directly into ClipboardItem inside the click gesture (required by Safari/WebKit).
      await navigator.clipboard.write([new ClipboardItem({ "image/png": toPng() })]);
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
      download(await toPng(), `ohmygame-usage-${range}-${stats.today}.png`);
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
          {identityName ? (
            <label className="usage-share-identity">
              <Switch checked={showIdentity} label={t("usage.share.identity")} onChange={setShowIdentity} />
              <span>{t("usage.share.identity")}</span>
            </label>
          ) : null}
          <span className="usage-share-spacer" />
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
        <span className="usage-share-spacer" />
        <ColorSwatches value={color} onChange={onColor} />
      </div>
      <div className="usage-share-stage">
        <UsageCard ref={svgRef} layout={layout} look={look} color={color} stats={stats} range={range} identity={identity} />
      </div>
    </Dialog>
  );
}
