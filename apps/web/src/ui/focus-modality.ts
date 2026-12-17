// Tracks whether focus moved via keyboard navigation so browser :focus-visible
// heuristics (initial page/window load, window reactivation, or programmatic
// .focus() after a text input) never draw focus rings on pointer interactions.
// Mirrors sdk/plugin-ui/ui/1/base.js, starting suppressed until real keyboard
// navigation occurs.
import { isComposing } from "../keys.js";

const ARROW_NAV_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

const NON_TEXT_INPUTS = new Set([
  "checkbox",
  "radio",
  "range",
  "button",
  "submit",
  "reset",
  "file",
  "color",
  "image",
]);

interface FocusModalityKeyEvent {
  key?: string;
  keyCode?: number;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  target?: unknown;
  composedPath?: () => unknown[];
}

export interface FocusModalityDocument {
  documentElement?: { dataset: Record<string, string | undefined> } | null;
  addEventListener: (type: string, listener: (event: FocusModalityKeyEvent) => void, capture?: boolean) => void;
  removeEventListener: (type: string, listener: (event: FocusModalityKeyEvent) => void, capture?: boolean) => void;
}

const watchedDocs = new WeakMap<FocusModalityDocument, () => void>();

function defaultDoc(): FocusModalityDocument | undefined {
  return (globalThis as { document?: FocusModalityDocument }).document;
}

function isEditableOrCombobox(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { localName?: string; type?: string; isContentEditable?: boolean; getAttribute?: (name: string) => string | null };
  if (el.localName === "textarea" || el.isContentEditable || el.getAttribute?.("role") === "combobox") return true;
  return el.localName === "input" && !NON_TEXT_INPUTS.has((el.type || "text").toLowerCase());
}

/** Whether the last navigation input in `doc` was keyboard navigation. */
export function isKeyboardFocusModality(doc: FocusModalityDocument | undefined = defaultDoc()): boolean {
  return doc?.documentElement?.dataset.focusModality === "keyboard";
}

/**
 * Keeps `data-focus-modality="keyboard"` on `doc.documentElement` only while
 * the user navigates with Tab or non-editing arrow/paging keys. Idempotent per
 * document; returns a cleanup handle.
 */
export function watchFocusModality(doc: FocusModalityDocument | undefined = defaultDoc()): () => void {
  if (!doc?.documentElement) return () => {};
  const existing = watchedDocs.get(doc);
  if (existing) return existing;
  const root = doc.documentElement;

  const setKeyboard = () => {
    root.dataset.focusModality = "keyboard";
  };
  const clearKeyboard = () => {
    delete root.dataset.focusModality;
  };
  clearKeyboard();

  const onTab = (event: FocusModalityKeyEvent) => {
    // Allow Shift+Tab and macOS WebKit Option+Tab (altKey) focus navigation;
    // ignore OS/browser window/tab switches (Cmd+Tab, Ctrl+Tab).
    if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !isComposing(event)) {
      setKeyboard();
    }
  };
  const onKeyDown = (event: FocusModalityKeyEvent) => {
    onTab(event);
    if (event.metaKey || event.ctrlKey || event.altKey || isComposing(event) || !event.key || !ARROW_NAV_KEYS.has(event.key)) return;
    const target = event.composedPath?.()[0] ?? event.target;
    if (!isEditableOrCombobox(target)) {
      setKeyboard();
    }
  };

  doc.addEventListener("pointerdown", clearKeyboard, true);
  doc.addEventListener("keyup", onTab, true);
  doc.addEventListener("keydown", onKeyDown, true);

  const stop = () => {
    doc.removeEventListener("pointerdown", clearKeyboard, true);
    doc.removeEventListener("keyup", onTab, true);
    doc.removeEventListener("keydown", onKeyDown, true);
    clearKeyboard();
    watchedDocs.delete(doc);
  };
  watchedDocs.set(doc, stop);
  return stop;
}
