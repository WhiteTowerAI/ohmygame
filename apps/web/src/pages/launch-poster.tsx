// Shareable 3:4 portrait and 16:9 landscape vector launch posters for published games,
// reusing shared SVG->2x PNG export and QR module generation.
import { type Ref, useId, useMemo, useRef } from "react";
import { BrandLogoArt } from "../brand/brand-logo.tsx";
import { CARD_FONT, fitSvgText, initials, useCardExport, useImageDataUrl } from "../card-export.ts";
import { fileUrl } from "../engine.ts";
import { t } from "../i18n.ts";
import { Copy, Download } from "../icons.ts";
import { Button, SegmentedControl } from "../ui/index.ts";
import { useUser } from "./account.tsx";
import { qrData } from "./share.tsx";

export type PosterRatio = "portrait" | "landscape";
export type PosterLook = "dark" | "light";

const readable = (url: string) => url.replace(/^https?:\/\//, "");

function PosterCover({
  clipId,
  logoId,
  x,
  y,
  width,
  height,
  coverDataUrl,
  coverBg,
  stroke,
}: {
  clipId: string;
  logoId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  coverDataUrl?: string;
  coverBg: string;
  stroke: string;
}) {
  const logoSize = 56;
  const logoX = x + (width - logoSize) / 2;
  const logoY = y + (height - logoSize) / 2;
  return (
    <>
      <defs>
        <clipPath id={clipId}>
          <rect x={x} y={y} width={width} height={height} rx="14" />
        </clipPath>
      </defs>
      <rect x={x} y={y} width={width} height={height} rx="14" fill={coverBg} />
      {coverDataUrl ? (
        <image href={coverDataUrl} x={x} y={y} width={width} height={height} preserveAspectRatio="xMidYMid slice" clipPath={`url(#${clipId})`} />
      ) : (
        <g transform={`translate(${logoX} ${logoY}) scale(${logoSize / 280})`}>
          <BrandLogoArt gradient={`${logoId}-empty`} />
        </g>
      )}
      <rect x={x + 0.5} y={y + 0.5} width={width - 1} height={height - 1} rx="13.5" fill="none" stroke={stroke} />
    </>
  );
}

/** Crisp-edged QR code with a full 4-module quiet zone on white so phones scan reliably after social compression. */
function PosterQr({ x, y, size, url }: { x: number; y: number; size: number; url: string }) {
  const qr = useMemo(() => qrData(url), [url]);
  const quiet = 4;
  const total = qr.count + quiet * 2;
  const scale = size / total;
  return (
    <>
      <rect x={x} y={y} width={size} height={size} rx="10" fill="#FFFFFF" />
      <g transform={`translate(${x + quiet * scale} ${y + quiet * scale}) scale(${scale})`}>
        <path d={qr.d} fill="#000000" shapeRendering="crispEdges" />
      </g>
    </>
  );
}

function PosterBrand({ x, y, logoId, fill }: { x: number; y: number; logoId: string; fill: string }) {
  return (
    <>
      <g transform={`translate(${x} ${y}) scale(${20 / 280})`}>
        <BrandLogoArt gradient={logoId} />
      </g>
      <text x={x + 28} y={y + 15} fontSize="12.5" fontWeight="600" fill={fill}>
        OhMyGame
      </text>
    </>
  );
}

function LaunchPoster({
  ref,
  ratio,
  look,
  title,
  description,
  url,
  coverDataUrl,
  author,
}: {
  ref?: Ref<SVGSVGElement>;
  ratio: PosterRatio;
  look: PosterLook;
  title: string;
  description: string;
  url: string;
  coverDataUrl?: string;
  author?: string;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const dark = look === "dark";
  const bg = dark ? "#14161B" : "#FFFFFF";
  const card = dark ? "#1C1F26" : "#F6F7F9";
  const coverBg = dark ? "#1B202B" : "#EEF1F6";
  const fg = dark ? "#F4F6FA" : "#14161B";
  const sub = dark ? "#9AA2B2" : "#5B6270";
  const stroke = dark ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.08)";
  const clipId = `launch-poster-clip-${uid}`;
  const logoId = `launch-poster-logo-${uid}`;
  const monoFont = 'ui-monospace, "SF Mono", Menlo, monospace';

  if (ratio === "portrait") {
    // True 3:4 aspect ratio (420 x 560 -> 840 x 1120 at 2x PNG).
    const summary = description.trim();
    const fittedTitle = fitSvgText(title, 372, 22, 700);
    const fittedDesc = summary ? fitSvgText(summary, 372, 12.5, 400) : "";
    const fittedUrl = fitSvgText(readable(url), 232, 11.5, 400, monoFont);
    const fittedAuthor = author ? fitSvgText(t("share.poster.byAuthor", { author }), 206, 12, 400) : "";
    return (
      <svg
        ref={ref}
        xmlns="http://www.w3.org/2000/svg"
        width={420}
        height={560}
        viewBox="0 0 420 560"
        fontFamily={CARD_FONT}
        role="img"
        aria-label={title}
        className="publication-poster-svg is-portrait"
      >
        <rect width="420" height="560" rx="22" fill={bg} />
        <rect x="0.5" y="0.5" width="419" height="559" rx="21.5" fill="none" stroke={stroke} />
        <PosterCover clipId={clipId} logoId={logoId} x={22} y={22} width={376} height={248} coverDataUrl={coverDataUrl} coverBg={coverBg} stroke={stroke} />
        <text x="24" y="306" fontSize="22" fontWeight="700" fill={fg}>
          {fittedTitle}
        </text>
        {fittedDesc ? (
          <text x="24" y="330" fontSize="12.5" fill={sub}>
            {fittedDesc}
          </text>
        ) : null}
        <rect x="22" y="356" width="376" height="132" rx="14" fill={card} stroke={stroke} />
        <PosterQr x={36} y={370} size={104} url={url} />
        <text x="156" y="402" fontSize="13.5" fontWeight="600" fill={fg}>
          {fitSvgText(t("share.poster.scanToPlay"), 228, 13.5, 600)}
        </text>
        <text x="156" y="424" fontSize="11.5" fill={sub} fontFamily={monoFont}>
          {fittedUrl}
        </text>
        {author ? (
          <>
            <circle cx="166" cy="452" r="10" fill="#2563EB" fillOpacity="0.22" />
            <text x="166" y="456" fontSize="9.5" fontWeight="700" textAnchor="middle" fill={dark ? "#60A5FA" : "#2563EB"}>
              {initials(author)}
            </text>
            <text x="183" y="456" fontSize="12" fill={sub}>
              {fittedAuthor}
            </text>
          </>
        ) : null}
        <PosterBrand x={24} y={514} logoId={logoId} fill={sub} />
      </svg>
    );
  }

  // True 16:9 aspect ratio (560 x 315 -> 1120 x 630 at 2x PNG).
  const fittedTitle = fitSvgText(title, 180, 19, 700);
  const fittedAuthor = author ? fitSvgText(t("share.poster.byAuthor", { author }), 180, 11.5, 400) : "";
  const fittedUrl = fitSvgText(readable(url), 180, 11, 400, monoFont);
  return (
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      width={560}
      height={315}
      viewBox="0 0 560 315"
      fontFamily={CARD_FONT}
      role="img"
      aria-label={title}
      className="publication-poster-svg is-landscape"
    >
      <rect width="560" height="315" rx="20" fill={bg} />
      <rect x="0.5" y="0.5" width="559" height="314" rx="19.5" fill="none" stroke={stroke} />
      <PosterCover clipId={clipId} logoId={logoId} x={20} y={20} width={320} height={225} coverDataUrl={coverDataUrl} coverBg={coverBg} stroke={stroke} />
      <text x="360" y="54" fontSize="19" fontWeight="700" fill={fg}>
        {fittedTitle}
      </text>
      {author ? (
        <text x="360" y="78" fontSize="11.5" fill={sub}>
          {fittedAuthor}
        </text>
      ) : null}
      <PosterQr x={360} y={98} size={116} url={url} />
      <text x="360" y="234" fontSize="11" fill={sub} fontFamily={monoFont}>
        {fittedUrl}
      </text>
      <PosterBrand x={20} y={269} logoId={logoId} fill={sub} />
    </svg>
  );
}

export function LaunchPosterSection({
  root,
  title,
  description,
  name,
  url,
  cover,
  ratio,
  look,
  onRatio,
  onLook,
}: {
  root: string;
  title: string;
  description: string;
  name?: string;
  url: string;
  cover?: string;
  ratio: PosterRatio;
  look: PosterLook;
  onRatio: (next: PosterRatio) => void;
  onLook: (next: PosterLook) => void;
}) {
  const user = useUser();
  const svgRef = useRef<SVGSVGElement>(null);
  const coverUrl = cover ? fileUrl(root, cover) : undefined;
  const coverImage = useImageDataUrl(coverUrl);
  // Only show an explicit public display name on a public poster (never expose an email prefix automatically).
  const author = user?.name?.trim() || undefined;
  const fileSlug =
    (name || title)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "ohmygame";
  const { busy, canCopy, copyImage, saveImage } = useCardExport(svgRef, `${fileSlug}-${ratio}.png`, {
    copied: t("share.poster.copied"),
    copyFailed: t("share.poster.copyFailed"),
    failed: t("share.poster.failed"),
  });
  const coverLoading = coverImage.status === "loading";

  return (
    <div className="publication-poster">
      <div className="publication-poster-controls">
        <SegmentedControl<PosterRatio>
          size="sm"
          label={t("share.poster.ratio")}
          value={ratio}
          onChange={onRatio}
          options={[
            { value: "portrait", label: t("share.poster.portrait") },
            { value: "landscape", label: t("share.poster.landscape") },
          ]}
        />
        <SegmentedControl<PosterLook>
          size="sm"
          label={t("share.poster.look")}
          value={look}
          onChange={onLook}
          options={[
            { value: "dark", label: t("share.poster.dark") },
            { value: "light", label: t("share.poster.light") },
          ]}
        />
      </div>
      <div className="publication-poster-stage">
        <LaunchPoster
          ref={svgRef}
          ratio={ratio}
          look={look}
          title={title}
          description={description}
          url={url}
          coverDataUrl={coverImage.dataUrl}
          author={author}
        />
      </div>
      {coverImage.status === "error" ? (
        <p className="publish-cover-status" role="status">
          {t("share.poster.coverUnavailable")}
        </p>
      ) : null}
      <div className="publication-poster-actions">
        {canCopy ? (
          <Button size="sm" icon={<Copy size="sm" />} disabled={busy || coverLoading} onClick={() => void copyImage()}>
            {t("share.poster.copy")}
          </Button>
        ) : null}
        <Button size="sm" variant="primary" icon={<Download size="sm" />} disabled={busy || coverLoading} onClick={() => void saveImage()}>
          {t("share.poster.save")}
        </Button>
      </div>
    </div>
  );
}
