// Copying text and pasting native files from Finder / File Explorer in the desktop shell. A phone reaches the
// engine over the network by plain http, where browsers give a page no navigator.clipboard, so there it copies
// through a selected text area.
import { type ClipboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { inShell, shellInvoke } from "./appearance.ts";

interface DesktopClipboardPayload {
  name: string;
  lastModified: number;
  base64: string;
}

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  json: "application/json",
  txt: "text/plain",
  md: "text/markdown",
  glb: "model/gltf-binary",
};

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Reads regular files copied in Finder / Explorer via the desktop shell, propagating validation errors (e.g. size cap). */
export async function readDesktopClipboardFiles(): Promise<File[]> {
  if (!inShell()) return [];
  const raw = (await shellInvoke("read_clipboard_files")) as DesktopClipboardPayload[];
  if (!Array.isArray(raw) || !raw.length) return [];
  return raw.map((entry) => {
    const ext = entry.name.split(".").at(-1)?.toLowerCase() ?? "";
    return new File([decodeBase64(entry.base64)], entry.name, {
      lastModified: entry.lastModified,
      type: MIME_BY_EXT[ext] ?? "",
    });
  });
}

/**
 * Handles file paste in composers:
 * - Ordinary text paste (no Files / text/uri-list in `clipboardData` and non-empty plain text) is never intercepted,
 *   so native selection, caret, and Undo work synchronously with zero IPC delay.
 * - When `clipboardData` may carry files (Finder/Explorer copy or screenshot) in the desktop shell, reads native
 *   regular files first so non-image files (`.wav`, `.glb`, etc.) attach cleanly instead of filenames or icon thumbnails,
 *   surfacing size/count errors via `onError`.
 */
export function handlePasteFiles(event: ClipboardEvent<HTMLElement>, onFiles: (files: File[]) => void, onError?: (message: string) => void): void {
  const webFiles = [...event.clipboardData.files];
  if (!inShell()) {
    if (!webFiles.length) return;
    event.preventDefault();
    onFiles(webFiles);
    return;
  }
  const plain = event.clipboardData.getData("text/plain");
  const types = [...event.clipboardData.types];
  const mightHaveFiles = webFiles.length > 0 || types.includes("Files") || types.includes("text/uri-list") || !plain;
  if (!mightHaveFiles) return;
  const target = event.target as HTMLElement | null;
  event.preventDefault();
  void readDesktopClipboardFiles().then(
    (nativeFiles) => {
      if (nativeFiles.length) {
        onFiles(nativeFiles);
        return;
      }
      if (webFiles.length) {
        onFiles(webFiles);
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
