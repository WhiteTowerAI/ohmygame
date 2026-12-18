const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** Formats a byte count cleanly (`512 B`, `1.0 KB`, `1.5 MB`, `2.0 GB`), rolling up before rounding reaches `1024`. */
export function formatBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (Math.round(safe) < 1024) return `${Math.round(safe)} B`;
  let value = safe / 1024;
  let unit = 1;
  while (unit < UNITS.length - 1 && Number(value.toFixed(1)) >= 1024) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${UNITS[unit]}`;
}
