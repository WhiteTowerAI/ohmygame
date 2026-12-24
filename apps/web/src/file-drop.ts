// Native OS file-drop dispatcher for the desktop shell (`omg-file-drop` CustomEvents sent by Tauri's
// `WebviewEvent::DragDrop`). Delivers real disk paths on macOS and Windows alike (folders stay un-zipped, local files
// stay un-uploaded); browsers and phones without the desktop shell continue using standard DOM `onDrop`.
import { type RefObject, useEffect, useRef } from "react";

export interface DroppedEntry {
  path: string;
  name: string;
  dir: boolean;
  size: number;
  /** Number of regular files inside a dropped directory (bounded scan). */
  count?: number;
  /** Bounded `data:image/...;base64,...` thumbnail for small dropped regular image files (<= 5 MB, up to 4). */
  preview?: string;
}

interface DropEventDetail {
  kind: "enter" | "over" | "leave" | "drop";
  x?: number;
  y?: number;
  entries?: DroppedEntry[];
}

export interface FileDropTarget {
  element: () => HTMLElement | null;
  disabled?: () => boolean;
  onHover: (hovering: boolean) => void;
  onDrop: (entries: DroppedEntry[], point: { x: number; y: number }) => void;
}

const targets = new Set<FileDropTarget>();
let hovered: FileDropTarget | undefined;
let listening = false;

function clearHover() {
  if (!hovered) return;
  const previous = hovered;
  hovered = undefined;
  previous.onHover(false);
}

function hitTarget(x: number, y: number): FileDropTarget | undefined {
  const top = document.elementFromPoint(x, y);
  let best: FileDropTarget | undefined;
  let bestEl: HTMLElement | undefined;
  for (const target of targets) {
    if (target.disabled?.()) continue;
    const el = target.element();
    if (!el || !el.isConnected) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;
    if (top && top !== el && !el.contains(top)) continue;
    if (!bestEl || bestEl.contains(el)) {
      best = target;
      bestEl = el;
    }
  }
  return best;
}

function handleDropEvent(event: Event) {
  const detail = (event as CustomEvent<DropEventDetail>).detail;
  if (!detail) return;
  if (detail.kind === "leave") {
    clearHover();
    return;
  }
  const x = detail.x ?? 0;
  const y = detail.y ?? 0;
  if (detail.kind === "enter" || detail.kind === "over") {
    const next = hitTarget(x, y);
    if (next !== hovered) {
      hovered?.onHover(false);
      next?.onHover(true);
      hovered = next;
    }
    return;
  }
  if (detail.kind === "drop") {
    clearHover();
    const entries = Array.isArray(detail.entries) ? detail.entries : [];
    if (!entries.length) return;
    hitTarget(x, y)?.onDrop(entries, { x, y });
  }
}

function ensureListening() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("omg-file-drop", handleDropEvent);
  window.addEventListener("blur", clearHover);
}

export function registerFileDropTarget(target: FileDropTarget): () => void {
  ensureListening();
  targets.add(target);
  return () => {
    if (hovered === target) clearHover();
    targets.delete(target);
  };
}

/** Registers a DOM element to receive native desktop OS file drops (`omg-file-drop`). */
export function useFileDrop(
  ref: RefObject<HTMLElement | null>,
  options: {
    disabled?: boolean;
    onHover: (hovering: boolean) => void;
    onDrop: (entries: DroppedEntry[], point: { x: number; y: number }) => void;
  },
): void {
  const latest = useRef(options);
  latest.current = options;
  useEffect(() => {
    return registerFileDropTarget({
      element: () => ref.current,
      disabled: () => Boolean(latest.current.disabled),
      onHover: (hovering) => latest.current.onHover(hovering),
      onDrop: (entries, point) => latest.current.onDrop(entries, point),
    });
  }, [ref]);
}
