// Suppresses the WebView's browser context menu (Back / Reload / Inspect Element / AutoFill)
// on blank chrome in desktop shell windows while keeping custom in-app context menus, native
// editing menus on text inputs / contenteditable fields, and native Copy / Look Up menus when
// right-clicking an existing text selection. Runs only in the desktop shell's main page frame.
(() => {
  if (window.top !== window) return;

  const NON_TEXT_INPUTS = new Set(["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"]);
  const SELECTION_PADDING = 2;
  // On macOS, Chromium and WebKit smart-select the word under the cursor between mousedown and
  // contextmenu; snapshot whether the pointer already hit an active selection at mousedown.
  let pendingSelection = null;

  function isEditable(target) {
    if (!target) return false;
    if (target.isContentEditable) return true;
    const field = target.closest("input, textarea");
    if (!field || field.disabled) return false;
    if (field.tagName === "TEXTAREA") return true;
    return !NON_TEXT_INPUTS.has((field.type || "text").toLowerCase());
  }

  function isPointInSelection(event) {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0 || !selection.toString().length) return false;
    // Keyboard-triggered context menus (Shift+F10 / Menu key) report (0, 0).
    if (event.clientX === 0 && event.clientY === 0 && event.screenX === 0 && event.screenY === 0) return true;
    const x = event.clientX;
    const y = event.clientY;
    for (let index = 0; index < selection.rangeCount; index++) {
      const rects = selection.getRangeAt(index).getClientRects();
      for (let rectIndex = 0; rectIndex < rects.length; rectIndex++) {
        const rect = rects[rectIndex];
        if (rect.width === 0 && rect.height === 0) continue;
        if (
          x >= rect.left - SELECTION_PADDING &&
          x <= rect.right + SELECTION_PADDING &&
          y >= rect.top - SELECTION_PADDING &&
          y <= rect.bottom + SELECTION_PADDING
        ) {
          return true;
        }
      }
    }
    return false;
  }

  window.addEventListener(
    "mousedown",
    (event) => {
      if (event.button === 2 || (event.button === 0 && event.ctrlKey)) {
        pendingSelection = { at: event.timeStamp, allowed: isPointInSelection(event) };
      } else {
        pendingSelection = null;
      }
    },
    true,
  );

  window.addEventListener("contextmenu", (event) => {
    const snapshot = pendingSelection;
    pendingSelection = null;
    if (event.defaultPrevented) return;
    const raw = typeof event.composedPath === "function" ? event.composedPath()[0] : event.target;
    const target = raw instanceof Element ? raw : raw instanceof Node ? raw.parentElement : null;
    if (isEditable(target)) return;
    const allowedSelection =
      snapshot && event.timeStamp - snapshot.at < 1000 ? snapshot.allowed : isPointInSelection(event);
    if (allowedSelection) return;
    event.preventDefault();
  });
})();
