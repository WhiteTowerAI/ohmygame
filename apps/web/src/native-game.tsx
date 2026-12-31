// The game panel in the desktop shell, as OhMyGame's (desktop-game-preview.tsx): the game is a view of its own the
// shell places over the panel (apps/desktop/src/game_view.rs), not a frame in this page, because WebKit holds a frame
// from another port to 30 frames a second until it is clicked and runs it on this page's thread. A native view sits
// above the page, so it is clipped to what scrolls the panel and hidden under menus and dialogs, with a still of the
// game standing in. In a browser the panel keeps its frame; the bridge's messages go either way (`gameLink`).
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { inShell, macWindow, shellInvoke as invoke } from "./appearance.ts";
import { t } from "./i18n.ts";
import { Button, Empty, scrollAffects } from "./ui/index.ts";

/** In the desktop shell on macOS the game is a view of its own. */
export const nativeGame = (): boolean => inShell() && macWindow();

// Standalone game windows (community games and local project previews) currently popped out in the desktop shell.
// Keyed by origin (matching `game_window_label` in `apps/desktop/src/main.rs`) -> currently displayed full URL.
const poppedOut = new Map<string, string>();
const windowKey = (url: string): string => {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
};
addEventListener("omg-game-window", (event) => {
  const detail = (event as CustomEvent<{ url: string; open: boolean }>).detail;
  const key = windowKey(detail.url);
  if (detail.open) poppedOut.set(key, detail.url);
  else poppedOut.delete(key);
});

/** Opens a standalone local preview window on desktop (independent of the main Game panel), or a new tab in a browser. */
export async function openStandaloneWindow(url: string, title: string): Promise<void> {
  if (!inShell()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
  await invoke("game_window", { url, title, close: false });
}

/** Tracks whether `url` is playing in a standalone desktop window, and opens, focuses, reloads, or closes it. */
export function useGameWindow(url: string | undefined) {
  const isPopped = (target: string | undefined) => Boolean(target && poppedOut.get(windowKey(target)) === target);
  const [open, setOpen] = useState(() => isPopped(url));
  useEffect(() => {
    setOpen(isPopped(url));
    if (!url) return;
    const key = windowKey(url);
    const heard = (event: Event) => {
      const detail = (event as CustomEvent<{ url: string; open: boolean }>).detail;
      if (windowKey(detail.url) !== key) return;
      setOpen(detail.open && detail.url === url);
    };
    addEventListener("omg-game-window", heard);
    return () => removeEventListener("omg-game-window", heard);
  }, [url]);

  const control = useCallback(
    async (options: { title: string; close?: boolean; reload?: boolean; size?: readonly [number, number] }) => {
      if (!url) return;
      const key = windowKey(url);
      const set = (yes: boolean) => {
        if (yes) poppedOut.set(key, url);
        else poppedOut.delete(key);
        setOpen(yes);
      };
      if (!inShell()) {
        if (!options.close && !options.reload) window.open(url, "_blank", "noopener,noreferrer");
        if (!options.reload) set(!options.close);
        return;
      }
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
      await invoke("game_window", {
        url,
        title: options.title,
        close: Boolean(options.close),
        ...(options.reload ? { reload: true } : {}),
        ...(options.size ? { width: options.size[0], height: options.size[1] } : {}),
      });
      if (!options.reload) set(!options.close);
    },
    [url],
  );

  return { open, control };
}

/** How long a still taken as a menu was pressed can stand in for the game. */
const STILL_REUSE_MS = 1500;
/** How long the view waits for its still before it hides anyway. */
const STILL_WAIT_MS = 500;
const OVERLAYS = '[aria-modal="true"], [role="dialog"], [role="menu"], [role="listbox"], [role="alert"], [data-native-preview-overlay]';

interface Placement {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

/** Where the view goes over `element`: clipped by what scrolls it, hidden beneath overlays. */
function placement(element: HTMLElement, wanted: boolean): Placement {
  const rect = element.getBoundingClientRect();
  let left = Math.max(0, rect.left);
  let top = Math.max(0, rect.top);
  let right = Math.min(window.innerWidth, rect.right);
  let bottom = Math.min(window.innerHeight, rect.bottom);
  // What scrolls clips it, up to a box fixed to the window (a game filling it), which nothing above clips.
  for (let child: HTMLElement = element, parent = element.parentElement; parent && getComputedStyle(child).position !== "fixed"; child = parent, parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    const bounds = parent.getBoundingClientRect();
    if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) {
      left = Math.max(left, bounds.left);
      right = Math.min(right, bounds.right);
    }
    if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) {
      top = Math.max(top, bounds.top);
      bottom = Math.min(bottom, bounds.bottom);
    }
  }
  let visible = wanted && element.isConnected && right > left && bottom > top;
  if (visible)
    for (const overlay of document.querySelectorAll<HTMLElement>(OVERLAYS)) {
      const bounds = overlay.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0 || getComputedStyle(overlay).visibility === "hidden") continue;
      if (overlay.getAttribute("aria-modal") === "true" || (bounds.left < right && bounds.right > left && bounds.top < bottom && bounds.bottom > top)) {
        visible = false;
        break;
      }
    }
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top), visible };
}

export type NativeGameStatus = "loading" | "ready" | "crashed" | "failed";

export interface NativeGameState {
  still?: string;
  status: NativeGameStatus;
  error?: string;
}

/**
 * Keeps the shell's game view over `element`, showing `url` (a new `reload` reloads it): clipped, hidden beneath
 * menus and dialogs with a still standing in, reconciled on foreground return, and taken away when the panel goes.
 * Returns the still to show and the native view's lifecycle status.
 */
export function useNativeGame(element: RefObject<HTMLElement | null>, url: string | undefined, reload: number): NativeGameState {
  const [still, setStill] = useState<string>();
  const [status, setStatus] = useState<NativeGameStatus>("loading");
  const [error, setError] = useState<string>();
  const shownStill = useRef<string | undefined>(undefined);
  const showStill = (next: string | undefined) => {
    if (shownStill.current === next) return;
    if (shownStill.current) URL.revokeObjectURL(shownStill.current);
    shownStill.current = next;
    setStill(next);
  };
  const reloadNow = useRef(reload);
  reloadNow.current = reload;
  const lastReload = useRef(reload);
  const replace = useRef<() => void>(() => {});

  useLayoutEffect(() => {
    if (!url) return;
    lastReload.current = reloadNow.current;
    setStatus("loading");
    setError(undefined);
    let animation = 0;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    let hideFrame1 = 0;
    let hideFrame2 = 0;
    let last = "";
    let applied = "";
    let shown = false;
    let paused = false;
    let disposed = false;
    const cancelHide = () => {
      clearTimeout(hideTimer);
      hideTimer = undefined;
      cancelAnimationFrame(hideFrame1);
      hideFrame1 = 0;
      cancelAnimationFrame(hideFrame2);
      hideFrame2 = 0;
    };
    // The view can only hide whole, so a still of the game stands in while a menu covers it. It is taken as the
    // person presses whatever opens the menu, so it is ready when the menu appears; the view hides once it painted.
    let early: { at: number; still: Promise<string | undefined> } | undefined;
    const discard = (pending: Promise<string | undefined>) => void pending.then((each) => each && URL.revokeObjectURL(each));
    const takeStill = async () => {
      const jpeg = (await invoke("game_capture").catch(() => undefined)) as ArrayBuffer | undefined;
      if (!jpeg?.byteLength) return undefined;
      const address = URL.createObjectURL(new Blob([jpeg], { type: "image/jpeg" }));
      const image = new Image();
      image.src = address;
      await image.decode().catch(() => {});
      return address;
    };
    const prepare = (event: Event) => {
      // Only a control opens a menu or dialog; typing never needs a still.
      if (paused || !shown || !(event.target instanceof Element) || element.current?.contains(event.target)) return;
      if (event instanceof KeyboardEvent && event.key !== "Enter" && event.key !== " " && event.key !== "ArrowDown") return;
      const control = event.target.closest('button, [role="button"], [role="menuitem"], [role="combobox"]');
      if (!control) return;
      // Switching or closing a tab hides or keeps the game; only a tab strip's menus cover it.
      if (control.closest('[role="tablist"]') && !control.hasAttribute("aria-haspopup")) return;
      if (early) discard(early.still);
      early = { at: performance.now(), still: takeStill() };
    };
    const update = () => {
      if (disposed || paused || !element.current) return;
      const place = placement(element.current, true);
      const serialized = JSON.stringify([place, reloadNow.current]);
      if (serialized === last && serialized === applied) return;
      cancelHide();
      last = serialized;
      const send = () => {
        if (disposed || paused || last !== serialized) return;
        void invoke("game_place", { url, reload: reloadNow.current, ...place }).then(
          () => {
            if (!disposed && last === serialized) applied = serialized;
          },
          () => {
            if (!disposed && last === serialized) {
              last = "";
              applied = "";
            }
          },
        );
      };
      // Only capture a stand-in still when an overlay covers a still-sized panel; switching tabs collapses the box
      // to 0x0 and should hide the native view immediately without waiting for `game_capture`.
      const covered = shown && !place.visible && place.width > 0 && place.height > 0;
      shown = place.visible;
      if (place.visible || place.width <= 0 || place.height <= 0) showStill(undefined);
      if (!covered) {
        if (early) {
          discard(early.still);
          early = undefined;
        }
        return send();
      }
      const fresh = early && performance.now() - early.at < STILL_REUSE_MS;
      if (early && !fresh) discard(early.still);
      const pending = fresh && early ? early.still : takeStill();
      early = undefined;
      // Hide the view once the still is on screen, a frame after it renders.
      const hide = () => {
        if (disposed || last !== serialized) return;
        hideFrame1 = requestAnimationFrame(() => {
          hideFrame1 = 0;
          if (disposed || last !== serialized) return;
          hideFrame2 = requestAnimationFrame(() => {
            hideFrame2 = 0;
            send();
          });
        });
      };
      let late = false;
      hideTimer = setTimeout(() => {
        hideTimer = undefined;
        late = true;
        hide();
      }, STILL_WAIT_MS);
      void pending.then((each) => {
        if (late || disposed || last !== serialized) {
          if (each) URL.revokeObjectURL(each);
          return;
        }
        clearTimeout(hideTimer);
        hideTimer = undefined;
        if (each) showStill(each);
        hide();
      });
    };
    const schedule = () => {
      if (animation || paused) return;
      animation = requestAnimationFrame(() => {
        animation = 0;
        update();
      });
    };
    // The zoom changed (the View menu): the same CSS pixels are other points, so place it again.
    const rezoom = () => {
      if (paused) return;
      last = "";
      applied = "";
      schedule();
    };
    // Reconcile native placement when returning from hidden tabs, OS sleep, Space switches, or window refocus.
    const reconcile = () => {
      if (paused || document.visibilityState === "hidden") return;
      last = "";
      applied = "";
      schedule();
    };
    const onLoaded = (event: Event) => {
      const detail = (event as CustomEvent<{ url?: string }>).detail;
      if (detail?.url === url) {
        setStatus("ready");
        setError(undefined);
      }
    };
    const clearPendingCapture = () => {
      cancelHide();
      if (early) {
        discard(early.still);
        early = undefined;
      }
      showStill(undefined);
    };
    const stopView = (nextStatus: "crashed" | "failed", nextError: string | undefined) => {
      clearPendingCapture();
      paused = true;
      cancelAnimationFrame(animation);
      animation = 0;
      shown = false;
      last = "";
      applied = "";
      setStatus(nextStatus);
      setError(nextError);
      window.dispatchEvent(new CustomEvent("omg-game-loaded", { detail: { url: undefined } }));
    };
    const onCrashed = (event: Event) => {
      const detail = (event as CustomEvent<{ url?: string | null; reloading?: boolean; deferred?: boolean; reason?: string }>).detail;
      if (detail?.url && detail.url !== url) return;
      if (detail?.deferred) {
        // The view terminated while hidden (inactive tab or Dock); desktop removed it cleanly so returning recreates it.
        clearPendingCapture();
        shown = false;
        last = "";
        applied = "";
        setStatus("loading");
        setError(undefined);
        window.dispatchEvent(new CustomEvent("omg-game-loaded", { detail: { url: undefined } }));
        if (document.visibilityState !== "hidden") schedule();
        return;
      }
      if (detail?.reloading) {
        // Desktop hid the native view while reloading; reset `loaded` listeners so the loading state shows.
        clearPendingCapture();
        setStatus("loading");
        setError(undefined);
        window.dispatchEvent(new CustomEvent("omg-game-loaded", { detail: { url: undefined } }));
        return;
      }
      // Crash-loop guard tripped and desktop removed the overlay; pause placement until `url` or `reload` changes.
      stopView("crashed", detail?.reason);
    };
    const onFailed = (event: Event) => {
      const detail = (event as CustomEvent<{ url?: string | null; error?: string }>).detail;
      if (detail?.url && detail.url !== url) return;
      stopView("failed", detail?.error);
    };
    replace.current = () => {
      paused = false;
      last = "";
      applied = "";
      setError(undefined);
      setStatus((current) => (current === "crashed" || current === "failed" ? "loading" : current));
      schedule();
    };
    const resize = new ResizeObserver(schedule);
    let observedParents: Element[] = [];
    const syncResizeObservers = (box: HTMLElement | null): boolean => {
      const next: Element[] = [];
      for (let parent: Element | null = box; parent; parent = parent.parentElement) next.push(parent);
      if (next.length === observedParents.length && next.every((node, index) => node === observedParents[index])) return false;
      resize.disconnect();
      for (const node of next) resize.observe(node);
      observedParents = next;
      return true;
    };
    syncResizeObservers(element.current);
    const hasOverlay = (nodes: NodeList): boolean => {
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (!(node instanceof Element)) continue;
        if (node.matches(OVERLAYS) || node.querySelector(OVERLAYS) !== null) return true;
      }
      return false;
    };
    // Filter mutations before scheduling rAF layout reads so streaming chat tokens, shimmer animations, and canvas
    // updates do not trigger forced synchronous layouts while still catching every overlay, ancestor toggle, or panel move.
    const mutations = new MutationObserver((records) => {
      const box = element.current;
      if (disposed || paused || !box) return;
      if (syncResizeObservers(box)) {
        schedule();
        return;
      }
      if (!shown && box.offsetParent === null) return;
      for (let i = 0; i < records.length; i++) {
        const record = records[i]!;
        if (record.type === "attributes") {
          const target = record.target;
          if (!(target instanceof Element)) continue;
          if (target === box || target.contains(box) || target.matches(OVERLAYS) || target.closest(OVERLAYS) !== null) {
            schedule();
            return;
          }
        } else if (hasOverlay(record.addedNodes) || hasOverlay(record.removedNodes)) {
          schedule();
          return;
        }
      }
    });
    mutations.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "class", "hidden", "aria-hidden", "aria-modal"] });
    const onScroll = (event: Event) => {
      if (scrollAffects(event.target, element.current)) schedule();
    };
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("omg-zoom", rezoom);
    window.addEventListener("omg-window-focus", reconcile);
    window.addEventListener("pageshow", reconcile);
    document.addEventListener("visibilitychange", reconcile);
    window.addEventListener("omg-game-loaded", onLoaded);
    window.addEventListener("omg-game-crashed", onCrashed);
    window.addEventListener("omg-game-failed", onFailed);
    document.addEventListener("pointerdown", prepare, true);
    document.addEventListener("keydown", prepare, true);
    update();
    return () => {
      disposed = true;
      cancelHide();
      if (early) discard(early.still);
      cancelAnimationFrame(animation);
      resize.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("omg-zoom", rezoom);
      window.removeEventListener("omg-window-focus", reconcile);
      window.removeEventListener("pageshow", reconcile);
      document.removeEventListener("visibilitychange", reconcile);
      window.removeEventListener("omg-game-loaded", onLoaded);
      window.removeEventListener("omg-game-crashed", onCrashed);
      window.removeEventListener("omg-game-failed", onFailed);
      document.removeEventListener("pointerdown", prepare, true);
      document.removeEventListener("keydown", prepare, true);
      replace.current = () => {};
      void invoke("game_remove").catch(() => {});
    };
  }, [url]);

  // A reload is a new placement: the view reloads, and the still (if any) goes.
  useEffect(() => {
    if (lastReload.current === reload) return;
    lastReload.current = reload;
    replace.current();
  }, [reload]);
  useEffect(
    () => () => {
      if (shownStill.current) URL.revokeObjectURL(shownStill.current);
      shownStill.current = undefined;
    },
    [],
  );
  return { still, status, error };
}

/** Shared inline recovery surface when a native game view stops or fails to load. */
export function NativeGameFallback({ status, error, onRetry }: { status: NativeGameStatus; error?: string; onRetry: () => void }) {
  if (status !== "crashed" && status !== "failed") return null;
  return (
    <Empty
      fill
      tone="error"
      title={t(status === "crashed" ? "game.viewStopped" : "game.loadFailed")}
      description={status === "failed" ? error : undefined}
      action={<Button onClick={onRetry}>{t("common.retry")}</Button>}
    />
  );
}

/** The game's bridge (packages/engine/src/preview/bridge.ts), in the panel's frame or the shell's view. */
export interface GameLink {
  post(message: Record<string, unknown>): void;
  /** Hears what the game's bridge says; returns the way to stop. */
  listen(heard: (data: unknown) => void): () => void;
}

/** A recording's piece comes from the shell's view as base64 (game_view.rs's host). */
function fromShell(data: unknown): unknown {
  if (!data || typeof data !== "object") return data;
  const piece = (data as { data?: unknown }).data;
  if (!piece || typeof piece !== "object" || typeof (piece as { base64?: unknown }).base64 !== "string") return data;
  const { base64, type } = piece as { base64: string; type?: unknown };
  const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  return { ...data, data: new Blob([bytes], typeof type === "string" ? { type } : {}) };
}

function frameOrigin(frame: HTMLIFrameElement | null): string | undefined {
  if (!frame) return undefined;
  const raw = frame.getAttribute("src") ?? frame.src;
  if (!raw) return undefined;
  try {
    const origin = new URL(raw, location.href).origin;
    return origin === "null" ? undefined : origin;
  } catch {
    return undefined;
  }
}

export function gameLink(frame: RefObject<HTMLIFrameElement | null>): GameLink {
  return {
    post: (message) => {
      if (nativeGame()) void invoke("game_post", { message }).catch(() => {});
      else {
        const target = frameOrigin(frame.current);
        if (target) frame.current?.contentWindow?.postMessage(message, target);
      }
    },
    listen: (heard) => {
      const fromFrame = (event: MessageEvent) => {
        const expected = frameOrigin(frame.current);
        if (frame.current?.contentWindow && event.source === frame.current.contentWindow && (!expected || event.origin === expected)) heard(event.data);
      };
      const fromView = (event: Event) => heard(fromShell((event as CustomEvent).detail));
      window.addEventListener("message", fromFrame);
      window.addEventListener("omg-game", fromView);
      return () => {
        window.removeEventListener("message", fromFrame);
        window.removeEventListener("omg-game", fromView);
      };
    },
  };
}
