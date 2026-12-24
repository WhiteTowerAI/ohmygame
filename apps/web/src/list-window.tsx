// Zero-dependency helpers for large lists and tables: fixed-row virtualization (`useVirtualRows`) and incremental
// reveal (`useListPage`), shared across the file tree, canvas tables, projects, assets, and community grids.
import { type RefObject, type UIEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { virtualRange } from "./virtual-range.ts";

/** Tracks a scroll container's size and row-quantized scroll offset to render only visible fixed-height rows. */
export function useVirtualRows({
  count,
  rowHeight,
  overscan = 12,
  headerHeight = 0,
  fallbackHeight = 600,
}: {
  count: number;
  rowHeight: number;
  overscan?: number;
  headerHeight?: number;
  fallbackHeight?: number;
}) {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const nodeRef = useRef<HTMLElement | null>(null);
  const [scrollRow, setScrollRow] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);

  const ref = useCallback((element: HTMLElement | null) => {
    nodeRef.current = element;
    setNode(element);
  }, []);

  useEffect(() => {
    if (!node) return;
    const measure = () => {
      const next = node.clientHeight;
      if (next > 0) setViewportHeight((current) => (current === next ? current : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);

  const onScroll = useCallback(
    (event: UIEvent<HTMLElement>) => {
      const next = Math.floor(Math.max(0, event.currentTarget.scrollTop) / rowHeight);
      setScrollRow((current) => (current === next ? current : next));
    },
    [rowHeight],
  );

  const scrollToIndex = useCallback(
    (index: number) => {
      const element = nodeRef.current;
      if (!element || index < 0) return;
      const viewport = element.clientHeight || fallbackHeight;
      const rowTop = index * rowHeight;
      const rowBottom = headerHeight + rowTop + rowHeight;
      let next = element.scrollTop;
      if (rowTop < next) next = rowTop;
      else if (rowBottom > next + viewport) next = rowBottom - viewport;
      next = Math.max(0, next);
      if (element.scrollTop !== next) element.scrollTop = next;
      const row = Math.floor(next / rowHeight);
      setScrollRow((current) => (current === row ? current : row));
    },
    [rowHeight, headerHeight, fallbackHeight],
  );

  const reset = useCallback(() => {
    if (nodeRef.current && nodeRef.current.scrollTop !== 0) nodeRef.current.scrollTop = 0;
    setScrollRow(0);
  }, []);

  const range = virtualRange(count, rowHeight, scrollRow * rowHeight, viewportHeight || fallbackHeight, overscan, headerHeight);
  return { ...range, ref, nodeRef, onScroll, scrollToIndex, reset };
}

const DEFAULT_PAGE_BATCH = 24;
/** Keeps how many items were revealed on a scrolling list so navigating back restores the exact scroll position. */
const keptPageLimit = new Map<string, number>();

/** Reveals a scrolling grid or list in batches as a sentinel approaches the viewport (or optional scroll container). */
export function useListPage(
  total: number,
  options?: {
    keepAs?: string;
    batch?: number;
    root?: RefObject<Element | null>;
    resetKey?: string;
  },
) {
  const keepAs = options?.keepAs;
  const batch = options?.batch ?? DEFAULT_PAGE_BATCH;
  const root = options?.root;
  const resetKey = options?.resetKey;
  const [limit, setLimit] = useState(() => (keepAs ? Math.max(batch, keptPageLimit.get(keepAs) ?? batch) : batch));
  const sentinel = useRef<HTMLDivElement>(null);
  const prevResetKey = useRef(resetKey);
  const shown = Math.min(prevResetKey.current !== resetKey ? batch : limit, total);
  useLayoutEffect(() => {
    if (prevResetKey.current === resetKey) return;
    prevResetKey.current = resetKey;
    setLimit(batch);
    if (keepAs) keptPageLimit.set(keepAs, batch);
    if (root?.current) root.current.scrollTop = 0;
  }, [resetKey, batch, keepAs, root]);
  useEffect(() => {
    if (keepAs) keptPageLimit.set(keepAs, limit);
  }, [keepAs, limit]);
  useEffect(() => {
    const node = sentinel.current;
    if (!node || shown >= total || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setLimit((value) => Math.min(total, value + batch));
      },
      { root: root?.current ?? null, rootMargin: "400px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [shown, total, batch, root]);
  const more = shown < total ? <div ref={sentinel} className="list-page-sentinel" aria-hidden="true" /> : null;
  return { limit: shown, more };
}
