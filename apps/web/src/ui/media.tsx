import { type MouseEvent, type PointerEvent, type ReactNode, type Ref, useState } from "react";
import { CategoryMark } from "./chip.js";
import type { Category } from "./display.js";
import "./media.css";

/** A picture this small (its longer side) is drawn with sharp pixels when scaled up: sprites are usually pixel art. */
export const PIXEL_ART = 256;

/** A project or library asset: a preview, its kind, its name and a short note; `action` is a button over the preview. */
export function MediaTile({
  ref,
  src,
  preview,
  category,
  name,
  title,
  meta,
  selected = false,
  onClick,
  badge,
  action,
  actionReveal = false,
  ratio = "4 / 3",
  onPointerDown,
  onContextMenu,
}: {
  ref?: Ref<HTMLButtonElement>;
  src?: string;
  /** Drawn in place of an image (a video frame, a file mark). */
  preview?: ReactNode;
  category: Category;
  name: string;
  /** Tooltip for the tile (e.g. its full path when `name` is only the filename). */
  title?: string;
  meta?: ReactNode;
  selected?: boolean;
  onClick?: () => void;
  badge?: ReactNode;
  action?: ReactNode;
  /** Keep `action` hidden until the tile is hovered or focused. */
  actionReveal?: boolean;
  ratio?: string;
  onPointerDown?: (event: PointerEvent<HTMLButtonElement>) => void;
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
}) {
  const [pixelArtSrc, setPixelArtSrc] = useState<string>();
  const [failedSrc, setFailedSrc] = useState<string>();
  const showImage = !!src && failedSrc !== src;
  const pixelated = showImage && category === "image" && pixelArtSrc === src;
  const checker = (showImage && category === "image") || category === "model";
  const tile = (
    <button
      ref={ref}
      type="button"
      className={`ui-media${selected ? " is-selected" : ""}`}
      aria-pressed={onClick ? selected : undefined}
      onClick={onClick}
      onPointerDown={onPointerDown}
      onContextMenu={action ? undefined : onContextMenu}
    >
      <span className={`ui-media-preview${checker ? " is-checker" : ""}`} style={{ aspectRatio: ratio }}>
        {showImage ? (
          <img
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            className={pixelated ? "is-pixelated" : category === "video" ? "is-cover" : undefined}
            onLoad={(event) => {
              if (category !== "image") return;
              const { naturalWidth, naturalHeight } = event.currentTarget;
              if (naturalWidth && Math.max(naturalWidth, naturalHeight) <= PIXEL_ART) setPixelArtSrc(src);
            }}
            onError={() => setFailedSrc(src)}
          />
        ) : (
          (preview ?? <CategoryMark category={category} size={20} />)
        )}
        {badge ? <span className="ui-media-badge">{badge}</span> : null}
      </span>
      <span className="ui-media-text">
        <span className="ui-media-name">
          <CategoryMark category={category} size={8} />
          <span className="ui-media-name-text" title={title ?? name}>
            {name}
          </span>
        </span>
        {meta ? (
          <span className="ui-media-meta" title={typeof meta === "string" ? meta : undefined}>
            {meta}
          </span>
        ) : null}
      </span>
    </button>
  );
  // Beside the tile, not in it: a button can't hold another.
  return action ? (
    <div className="ui-media-holder" onContextMenu={onContextMenu}>
      {tile}
      <span className={`ui-media-action${actionReveal ? " is-reveal" : ""}`}>{action}</span>
    </div>
  ) : (
    tile
  );
}
