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

/** Formats seconds as `m:ss` (or `h:mm:ss`) for audio and video metadata. */
export function formatDuration(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}` : `${minutes}:${String(rest).padStart(2, "0")}`;
}
