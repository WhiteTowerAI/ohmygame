// Pure range calculation for fixed-row-height virtualized lists and tables (used by list-window.tsx).

export interface VirtualRange {
  start: number;
  end: number;
  top: number;
  bottom: number;
}

/** Visible slice `[start, end)` and top/bottom spacer heights for a fixed-row-height scroll container. */
export function virtualRange(count: number, rowHeight: number, scrollTop: number, viewportHeight: number, overscan = 12, headerHeight = 0): VirtualRange {
  if (count <= 0) return { start: 0, end: 0, top: 0, bottom: 0 };
  const bodyHeight = Math.max(rowHeight, viewportHeight - headerHeight);
  const maxScroll = Math.max(0, count * rowHeight - bodyHeight);
  const clamped = Math.max(0, Math.min(scrollTop, maxScroll));
  const first = Math.floor(clamped / rowHeight);
  const visible = Math.ceil(bodyHeight / rowHeight) + 1;
  const start = Math.max(0, first - overscan);
  const end = Math.min(count, first + visible + overscan);
  return { start, end, top: start * rowHeight, bottom: (count - end) * rowHeight };
}
