// Copying text and pasting native files from Finder / File Explorer in the desktop shell. A phone reaches the
// engine over the network by plain http, where browsers give a page no navigator.clipboard, so there it copies
// through a selected text area.
import { type ClipboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { inShell, shellInvoke } from "./appearance.ts";
import { type DroppedEntry } from "./file-drop.ts";

/** Reads files and folders copied in Finder / Explorer as local disk entries via the desktop shell. */
async function readDesktopClipboardEntries(): Promise<DroppedEntry[]> {
  const raw = await shellInvoke("read_clipboard_files");
  return Array.isArray(raw) ? (raw as DroppedEntry[]) : [];
}

type PasteEventLike = Pick<ClipboardEvent<HTMLElement> | globalThis.ClipboardEvent, "clipboardData" | "target" | "preventDefault">;

export interface PasteFileHandlers {
  /** Files from the browser clipboard (e.g. screenshots or browser/phone file paste). */
  onFiles: (files: File[]) => void;
  /** Local disk files and folders copied in Finder / Explorer in the desktop shell (same shape as `useFileDrop`). */
  onNative: (entries: DroppedEntry[]) => void;
  onError?: (message: string) => void;
  /** Runs when no OS files were pasted (e.g. canvas in-app node paste), returning true if handled synchronously. */
  onFallback?: () => boolean | void;
}

/**
 * Handles file paste in composers and the canvas:
 * - Ordinary text paste (no Files / text/uri-list in `clipboardData` and non-empty plain text) is never intercepted
 *   in composers, so native selection, caret, and Undo work synchronously with zero IPC delay.
 * - When `clipboardData` may carry files (Finder/Explorer copy or screenshot) in the desktop shell, reads native
 *   disk entries first so videos, large files, non-images (`.wav`, `.glb`), and folders attach directly by disk path
 *   without base64 IPC limits or HTTP uploads; in-memory screenshots fall back to `clipboardData.files`.
 */
export function handlePasteFiles(event: PasteEventLike, { onFiles, onNative, onError, onFallback }: PasteFileHandlers): void {
  const clipboard = event.clipboardData;
  const webFiles = clipboard ? [...clipboard.files] : [];
  if (!inShell()) {
    if (webFiles.length) {
      event.preventDefault();
      onFiles(webFiles);
      return;
    }
    if (onFallback?.()) event.preventDefault();
    return;
  }
  const plain = clipboard?.getData("text/plain") ?? "";
  const types = clipboard ? [...clipboard.types] : [];
  const mightHaveFiles = webFiles.length > 0 || types.includes("Files") || types.includes("text/uri-list") || !plain;
  if (!mightHaveFiles) {
    if (onFallback?.()) event.preventDefault();
    return;
  }
  const target = event.target as HTMLElement | null;
  event.preventDefault();
  void readDesktopClipboardEntries().then(
    (entries) => {
      if (entries.length) {
        onNative(entries);
        return;
      }
      if (webFiles.length) {
        onFiles(webFiles);
        return;
      }
      if (onFallback) {
        onFallback();
        return;
      }
      if (plain && target && target.isConnected && document.activeElement === target) {
        document.execCommand("insertText", false, plain);
      }
    },
    (cause) => {
      if (onError) onError(cause instanceof Error ? cause.message : String(cause));
    },
  );
}

/** Whether the text was copied. */
export async function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Refused (the page lost focus, say): try the old way.
    }
  }
  const focused = document.activeElement as HTMLElement | null;
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  // iOS selects a text area's text only by range.
  area.setSelectionRange(0, text.length);
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  }
  area.remove();
  focused?.focus();
  return copied;
}

/** Tracks copy confirmation state with a single cancelable timer (clears on re-copy or unmount). */
export function useCopied<K = boolean>(delay = 1500) {
  const [copied, setCopied] = useState<K | undefined>(undefined);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = useCallback(
    async (text: string, key: K = true as K): Promise<boolean> => {
      if (!(await copyText(text))) return false;
      clearTimeout(timer.current);
      setCopied(key);
      timer.current = window.setTimeout(() => setCopied(undefined), delay);
      return true;
    },
    [delay],
  );
  return { copied, copy };
}
