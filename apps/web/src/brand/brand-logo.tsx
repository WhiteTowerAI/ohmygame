import { useId } from "react";
import type { AppIcon } from "../appearance.ts";
import { ChristmasHat } from "../christmas.tsx";

const TILE_FILL: Record<AppIcon, string> = { blue: "#2563EB", black: "#11151D" };
const TILE_STROKE: Record<AppIcon, string> = { blue: "rgba(255,255,255,0.16)", black: "rgba(255,255,255,0.12)" };
const BODY_PATH =
  "M94.436 59C103.87 59 113.072 61.9271 120.773 67.377L126.168 71.1953C130.359 74.1608 135.366 75.7529 140.499 75.7529C145.634 75.7529 150.641 74.161 154.831 71.1953L160.227 67.377C167.927 61.9271 177.129 59 186.562 59H193.146C197.491 59 201.88 59.2743 205.975 60.7266C231.589 69.8111 249.208 103.021 247.934 178.353C247.677 193.53 244.125 210.306 230.431 216.854C226.163 218.895 221.16 220.25 215.462 220.25C208.626 220.25 203.196 218.301 199.005 215.555C189.181 209.115 181.982 198.361 171.554 192.954C165.276 189.699 158.308 188 151.238 188H129.761C122.691 188 115.723 189.699 109.446 192.954C99.018 198.361 91.8189 209.113 81.9946 215.555C77.8039 218.301 72.3737 220.25 65.5366 220.25C59.8388 220.25 54.8353 218.895 50.5678 216.854C36.8732 210.306 33.3216 193.53 33.0649 178.353C31.7905 103.022 49.4091 69.8111 75.0229 60.7266C79.1179 59.2743 83.5071 59 87.852 59H94.436Z";

/** The OhMyGame brand mark; always uses the classic black tile unless `variant` specifies another (e.g. desktop icon picker). */
export function BrandLogo({ size = 24, variant = "black", seasonal = false }: { size?: number; variant?: AppIcon; seasonal?: boolean }) {
  const gradient = useId();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 280 280"
      fill="none"
      aria-hidden="true"
      className="brand-logo"
    >
      <BrandLogoArt gradient={gradient} variant={variant} />
      {seasonal ? <ChristmasHat /> : null}
    </svg>
  );
}

/**
 * The icon's shapes in a 280-unit square, for drawing it inside another SVG
 * such as an exported image. `gradient` must be unique in that SVG.
 */
export function BrandLogoArt({ gradient, variant = "black" }: { gradient: string; variant?: AppIcon }) {
  return (
    <>
      <rect width="280" height="280" rx="64" fill={TILE_FILL[variant]} />
      <rect x="4" y="4" width="272" height="272" rx="60" stroke={TILE_STROKE[variant]} strokeWidth="8" />
      <path d={BODY_PATH} fill={`url(#${gradient})`} />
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
