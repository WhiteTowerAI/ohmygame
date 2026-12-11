import { useId } from "react";
import { APP_ICON_BODY_PATH, APP_ICON_FILL, type AppIcon, appIconChoice } from "../appearance.ts";
import { useChoiceValue } from "../choices.ts";

const TILE_STROKE: Record<AppIcon, string> = { blue: "rgba(255,255,255,0.16)", black: "rgba(255,255,255,0.12)" };

/** The OhMyGame app icon, following the choice in Settings › Appearance unless `variant` fixes one. */
export function BrandLogo({ size = 24, variant }: { size?: number; variant?: AppIcon }) {
  const gradient = useId();
  const chosen = useChoiceValue(appIconChoice);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 280 280"
      fill="none"
      aria-hidden="true"
      className="brand-logo"
    >
      <BrandLogoArt gradient={gradient} variant={variant ?? chosen} />
    </svg>
  );
}

/**
 * The icon's shapes in a 280-unit square, for drawing it inside another SVG
 * such as an exported image. `gradient` must be unique in that SVG.
 */
export function BrandLogoArt({ gradient, variant = "blue" }: { gradient: string; variant?: AppIcon }) {
  return (
    <>
      <rect width="280" height="280" rx="64" fill={APP_ICON_FILL[variant]} />
      <rect x="4" y="4" width="272" height="272" rx="60" stroke={TILE_STROKE[variant]} strokeWidth="8" />
      <path d={APP_ICON_BODY_PATH} fill={`url(#${gradient})`} />
      <circle cx="94.2234" cy="120.375" r="11.9928" fill="#111318" />
      <circle cx="94.2234" cy="120.375" r="4.4343" fill="#2B2E34" />
      <rect
        x="182.758"
        y="100.219"
        width="11.892"
        height="36.7846"
        rx="5.946"
        fill="#111318"
      />
      <rect
        x="170.312"
        y="112.665"
        width="36.784"
        height="11.892"
        rx="5.946"
        fill="#111318"
      />
      <defs>
        <linearGradient
          id={gradient}
          x1="141.5"
          y1="64.5404"
          x2="140.499"
          y2="220.25"
          gradientUnits="userSpaceOnUse"
        >
          <stop stopColor="#FFFFFF" />
          <stop offset="0.4423" stopColor="#FCFDFF" />
          <stop offset="1" stopColor="#EDF1FC" />
        </linearGradient>
      </defs>
    </>
  );
}
