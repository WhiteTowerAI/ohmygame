// The person's choices in these pages (language, appearance, the sidebar, layouts, Settings'), kept in the engine's
// home (GET and PUT /v1/ui) for every page and window on this computer. The browser keeps them for one address only, so a new
// port, a cleared browser or another window lost them. localStorage holds a copy, read as the page starts, before the
// engine answers. Caches stay in localStorage only. A phone's page keeps its own, in its browser.
import { compareVersion, type EngineEvent, WEB_HEADER } from "@omg/protocol";
import { useSyncExternalStore } from "react";

export type ChoiceSyncState = "loading" | "synced" | "unavailable";

const NAMES = new Set([
  "omg.language",
  "omg.appearance",
  "omg.palette",
  "omg.appIcon",
  "omg.chatFont",
  "omg.zoom",
  "omg.openTo",
  "omg.sendKey",
  "omg.lastProject",
  "omg.runNotifications",
  "omg.runSound",
  "omg.projects-sort",
  "omg.projects-layout",
  "omg.assets-sort",
  "ohmygame:usage-color",
  "ohmygame:sidebar-collapsed",
  "ohmygame:sidebar-width",
  "ohmygame:sidebar-apps-folded",
  "ohmygame:sidebar-apps-expanded",
  "ohmygame:quick-access-folded",
  "ohmygame:quick-access-count",
  "ohmygame:home-hidden-pages",
  "ohmygame:pinned-projects",
  "ohmygame:project-order",
  "ohmygame:project-rail-hidden",
  "ohmygame:project-sessions-open",
  "ohmygame:project-sessions-width",
  "ohmygame:code-show-hidden",
  "ohmygame:layout",
  "ohmygame:model-recents",
  "ohmygame:command-recents",
  "ohmygame:chat-permission",
  "ohmygame:canvas-views",
  "omg.onboarding",
  "omg.setupBannerDismissed",
  "omg.starPromptDismissed",
  "omg.starPromptEligible",
  "omg.starPromptSnoozeUntil",
  "omg.letterSeen",
  "omg.whatsNew.lastSeenVersion",
]);
/** Monotonic SemVer keys written via conditional `ifValues` so stale tabs never regress them. */
const MONOTONIC_VERSION_KEYS = new Set(["omg.whatsNew.lastSeenVersion"]);
/** One per project: its layout, the design document shown, and dismissed missing-plugin notices. */
export const PLUGIN_NOTICE_DISMISSED_PREFIX = "ohmygame:plugin-notice-dismissed:";
export const PROJECT_CHOICE_PREFIXES = ["ohmygame:layout:", "design-document:", PLUGIN_NOTICE_DISMISSED_PREFIX] as const;
/** In the engine once this browser's choices went there, so a later browser takes the engine's instead of its own. */
const MOVED = "omg.choicesMoved";

const isChoice = (key: string) => NAMES.has(key) || PROJECT_CHOICE_PREFIXES.some((prefix) => key.startsWith(prefix));
/** In-memory fallback for pages where localStorage is blocked (private windows). */
const unstored = new Map<string, string | null>();
const watchers = new Set<() => void>();
const notify = () => {
  for (const watcher of watchers) watcher();
};

/**
 * Per-window chrome choices (sidebar collapse/width, rail visibility, sessions drawer, code explorer).
 * Initialized from persisted defaults (and hydrated once on cold `/v1/ui` sync when untouched), then owned locally
 * by this window so sibling windows never clobber each other's layout chrome while still updating the default for
 * newly opened windows.
 */
const windowChoices = new Map<string, string | null>();
const touchedWindowChoices = new Set<string>();
const windowWatchers = new Set<() => void>();
const notifyWindow = () => {
  for (const watcher of windowWatchers) watcher();
};

function subscribeWindowChoice(changed: () => void): () => void {
  windowWatchers.add(changed);
  return () => {
    windowWatchers.delete(changed);
  };
}

/** Reads a window-scoped chrome choice, seeding once from the persisted default on first read. */
export function readWindowChoice(key: string): string | null {
  if (windowChoices.has(key)) return windowChoices.get(key) ?? null;
  const initial = readChoice(key);
  windowChoices.set(key, initial);
  return initial;
}

/** Subscribes to a window-scoped chrome choice (shared across components in this window only). */
export function useWindowChoice(key: string): string | null {
  return useSyncExternalStore(subscribeWindowChoice, () => readWindowChoice(key));
}

/** Updates a window-scoped chrome choice in this window and persists it as the default for newly opened windows. */
export function keepWindowChoice(key: string, value: string | null): void {
  touchedWindowChoices.add(key);
  const changed = !windowChoices.has(key) || windowChoices.get(key) !== value;
  windowChoices.set(key, value);
  if (changed) notifyWindow();
  keepChoice(key, value);
}

/** Re-seeds untouched window chrome choices once after initial `/v1/ui` hydration on a cold browser. */
function hydrateUntouchedWindowChoices(): void {
  let changed = false;
  for (const key of windowChoices.keys()) {
    if (touchedWindowChoices.has(key)) continue;
    const next = readChoice(key);
    if (windowChoices.get(key) !== next) {
      windowChoices.set(key, next);
      changed = true;
    }
  }
  if (changed) notifyWindow();
}

/** Resets per-window chrome choice cache (tests only). */
export function resetWindowChoicesForTest(): void {
  windowChoices.clear();
  touchedWindowChoices.clear();
}

interface DomGlobals {
  location?: { pathname?: string };
  localStorage?: StorageLike;
  addEventListener?: (type: string, listener: (event: { key?: string | null }) => void) => void;
  removeEventListener?: (type: string, listener: (event: { key?: string | null }) => void) => void;
  dispatchEvent?: (event: unknown) => void;
  StorageEvent?: new (type: string, init?: { key?: string | null; oldValue?: string | null; newValue?: string | null; storageArea?: unknown }) => unknown;
}

interface StorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const dom = () => globalThis as unknown as DomGlobals;

/** Reads a kept choice, falling back to this page's memory when localStorage is unavailable. */
export function readChoice(key: string): string | null {
  // Headless `omg plugin shot` pages stay isolated from persisted user choices so Playwright's colorScheme and locale win.
  const pathname = dom().location?.pathname;
  if (typeof pathname === "string" && pathname.startsWith("/shot/plugin/")) return null;
  try {
    return dom().localStorage?.getItem(key) ?? unstored.get(key) ?? null;
  } catch {
    return unstored.get(key) ?? null;
  }
}

/** Subscribes to choice updates from this page (`keepChoice`), another tab (`storage`), or the engine (`take`). */
export function subscribeChoice(changed: () => void): () => void {
  watchers.add(changed);
  dom().addEventListener?.("storage", changed);
  return () => {
    watchers.delete(changed);
    dom().removeEventListener?.("storage", changed);
  };
}

/** A kept choice as it is now, following changes here, in another window, or from the engine. */
export function useChoice(key: string): string | null {
  return useSyncExternalStore(subscribeChoice, () => readChoice(key));
}

/** A parsed choice value derived from `read`, following changes here, in another window, or from the engine. */
export function useChoiceValue<T>(read: () => T): T {
  return useSyncExternalStore(subscribeChoice, read);
}

function writeLocalChoice(key: string, value: string | null): void {
  try {
    const store = dom().localStorage;
    if (!store) throw new Error("unavailable");
    if (value === null) store.removeItem(key);
    else store.setItem(key, value);
    unstored.delete(key);
  } catch {
    // A private window may refuse storage; keep in memory while open, and the engine still keeps it.
    if (value === null) unstored.delete(key);
    else unstored.set(key, value);
  }
  notify();
}

/** Changes a choice here and, on this computer, for every page: null removes it. */
export function keepChoice(key: string, value: string | null): void {
  writeLocalChoice(key, value);
  if (!isChoice(key) || here || MONOTONIC_VERSION_KEYS.has(key)) return;
  pending.set(key, value);
  unsent();
  // Changes made together (a layout and the latest one) go together.
  clearTimeout(timer);
  timer = setTimeout(flush);
}

/** Monotonically advances a SemVer choice (such as `omg.whatsNew.lastSeenVersion`) using conditional writes so stale tabs cannot regress it. */
export async function advanceVersionChoice(key: string, version: string): Promise<void> {
  const current = readChoice(key);
  if (current && compareVersion(version, current) <= 0) return;
  writeLocalChoice(key, version);
  if (!isChoice(key) || here || !sendConditional) return;
  let expected: string | null = current;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await sendConditional({ [key]: version }, { [key]: expected });
      return;
    } catch (cause) {
      if ((cause as { status?: number })?.status !== 409) return;
      try {
        const snapshot = (await answer(fetch("/v1/ui"))) as { values: Record<string, string>; unreadable?: boolean };
        if (snapshot.unreadable) return;
        const remote = Object.hasOwn(snapshot.values, key) ? snapshot.values[key]! : null;
        if (remote && compareVersion(version, remote) <= 0) {
          take(key, remote);
          return;
        }
        expected = remote;
      } catch {
        return;
      }
    }
  }
}

/**
 * Changes the engine hasn't taken yet, kept in localStorage too: a page reloaded or closed right after a change sends
 * it when it next follows the engine, instead of taking the engine's older value.
 */
const UNSENT = "omg.choicesUnsent";
const pending = new Map<string, string | null>(
  (() => {
    try {
      return Object.entries(JSON.parse(dom().localStorage?.getItem(UNSENT) ?? "{}") as Record<string, string | null>);
    } catch {
      return [];
    }
  })(),
);
const unsent = (flushed?: ReadonlyMap<string, string | null>) => {
  try {
    const store = dom().localStorage;
    if (!store) return;
    let stored: Record<string, string | null> = {};
    try {
      const parsed = JSON.parse(store.getItem(UNSENT) ?? "{}") as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stored = { ...(parsed as Record<string, string | null>) };
    } catch {
      stored = {};
    }
    if (flushed) {
      for (const [key, value] of flushed) {
        if (Object.hasOwn(stored, key) && stored[key] === value && !pending.has(key)) delete stored[key];
      }
    }
    for (const [key, value] of pending) stored[key] = value;
    if (Object.keys(stored).length) store.setItem(UNSENT, JSON.stringify(stored));
    else store.removeItem(UNSENT);
  } catch {
    // Sent while the page is open.
  }
};
let timer: ReturnType<typeof setTimeout> | undefined;
/** A page on a paired phone: its choices stay in its browser. */
let here = false;
let choiceSyncState: ChoiceSyncState = "loading";
const syncWatchers = new Set<() => void>();

function setChoiceSyncState(next: ChoiceSyncState): void {
  if (choiceSyncState === next) return;
  choiceSyncState = next;
  for (const watcher of syncWatchers) watcher();
}

function subscribeChoiceSync(changed: () => void): () => void {
  syncWatchers.add(changed);
  return () => {
    syncWatchers.delete(changed);
  };
}

/** Current engine `/v1/ui` synchronization state (`"synced"` once authoritative choices or LAN-local mode settled). */
export function useChoicesSyncState(): ChoiceSyncState {
  return useSyncExternalStore(subscribeChoiceSync, () => choiceSyncState);
}

/** For a page that isn't on this computer (a phone's): nothing goes to the engine. */
export function keepChoicesHere(): void {
  here = true;
  const cleared = new Map(pending);
  pending.clear();
  unsent(cleared);
  setChoiceSyncState("synced");
}
let send: ((values: Record<string, string | null>) => Promise<unknown>) | undefined;
let sendConditional: ((values: Record<string, string | null>, ifValues: Record<string, string | null>) => Promise<unknown>) | undefined;

function flush(): void {
  if (!send || !pending.size) return;
  const values = Object.fromEntries(pending);
  send(values).then(
    () => {
      // Taken: what changed again meanwhile stays to send; only remove keys this window actually flushed.
      const flushed = new Map<string, string | null>();
      for (const [key, value] of Object.entries(values)) {
        if (pending.get(key) === value) {
          pending.delete(key);
          flushed.set(key, value);
        }
      }
      unsent(flushed);
      if (pending.size) flush();
    },
    // Sent again with the next change, or when the page next follows the engine.
    () => undefined,
  );
}

/** Takes the engine's value for `key`, telling the page's parts as another tab's change would. */
function take(key: string, value: string | null): void {
  if (pending.has(key)) return;
  let old: string | null = null;
  const host = dom();
  try {
    const store = host.localStorage;
    if (!store) throw new Error("unavailable");
    old = store.getItem(key);
    if (old === value) return;
    if (value === null) store.removeItem(key);
    else store.setItem(key, value);
    unstored.delete(key);
  } catch {
    const prev = unstored.get(key) ?? null;
    if (prev === value) return;
    if (value === null) unstored.delete(key);
    else unstored.set(key, value);
    notify();
    return;
  }
  if (host.dispatchEvent && host.StorageEvent) {
    host.dispatchEvent(new host.StorageEvent("storage", { key, oldValue: old, newValue: value, storageArea: host.localStorage }));
  } else {
    notify();
  }
}

function localChoices(): Record<string, string> {
  const found: Record<string, string> = {};
  try {
    const store = dom().localStorage;
    if (!store) return found;
    for (let index = 0; index < store.length; index++) {
      const key = store.key(index);
      if (key && isChoice(key)) found[key] = store.getItem(key)!;
    }
  } catch {
    // Nothing to read.
  }
  return found;
}

async function answer(request: Promise<Response>): Promise<unknown> {
  const response = await request;
  if (!response.ok) {
    const error = new Error(`${response.status}`) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  return response.json();
}

/**
 * Follows the engine's choices once signed in: the first browser gives its own, later ones take the engine's, and
 * each change any page makes comes in. Returns a function that stops following.
 */
export function followChoices(
  onEvents: (listener: (event: EngineEvent) => void) => () => void,
  onSettled?: (state: Exclude<ChoiceSyncState, "loading">) => void,
  onResync?: (listener: () => void) => () => void,
): () => void {
  here = false;
  setChoiceSyncState("loading");
  let stopped = false;
  let syncSeq = 0;
  let settledOnce = false;
  // The page hears the engine's recent events as it loads: only the changes after the values read count, the ones
  // already in them would replay old choices. Until they are read, changes wait.
  let syncing = true;
  let since = -1;
  const waiting: EngineEvent[] = [];
  const hear = (event: EngineEvent) => {
    if (event.type !== "ui.changed") return;
    if (syncing) return void waiting.push(event);
    if (event.id <= since) return;
    for (const [key, value] of Object.entries((event.data as { values: Record<string, string | null> }).values)) if (isChoice(key)) take(key, value);
  };
  let stopEvents: (() => void) | undefined;
  const ensureEvents = () => {
    stopEvents ??= onEvents(hear);
  };
  const haltEvents = () => {
    stopEvents?.();
    stopEvents = undefined;
  };

  const syncFromEngine = () => {
    const seq = ++syncSeq;
    ensureEvents();
    // Buffer incoming events while fetching so events from a restarted engine (IDs restarting at 1) apply after the snapshot.
    syncing = true;
    waiting.length = 0;
    void answer(fetch("/v1/ui")).then(
      (result) => {
        if (stopped || seq !== syncSeq) return;
        const { values, event, unreadable } = result as { values: Record<string, string>; event: number; unreadable?: boolean };
        if (unreadable) {
          syncing = false;
          waiting.length = 0;
          haltEvents();
          setChoiceSyncState("unavailable");
          onSettled?.("unavailable");
          return;
        }
        // Never let stale unconditional pending writes overwrite monotonic version keys.
        for (const key of MONOTONIC_VERSION_KEYS) pending.delete(key);
        if (values[MOVED]) {
          for (const key of Object.keys(localChoices())) if (!(key in values)) take(key, null);
          for (const [key, value] of Object.entries(values)) if (isChoice(key)) take(key, value);
        } else {
          for (const [key, value] of Object.entries({ ...localChoices(), [MOVED]: "1" })) {
            if (!MONOTONIC_VERSION_KEYS.has(key) && !pending.has(key)) pending.set(key, value);
          }
          unsent();
        }
        hydrateUntouchedWindowChoices();
        syncing = false;
        since = event;
        for (const heard of waiting.splice(0)) hear(heard);
        send = (changed) => answer(fetch("/v1/ui", { method: "PUT", headers: { [WEB_HEADER]: "1" }, body: JSON.stringify({ values: changed }) }));
        sendConditional = (changed, ifValues) =>
          answer(fetch("/v1/ui", { method: "PUT", headers: { [WEB_HEADER]: "1" }, body: JSON.stringify({ values: changed, ifValues }) }));
        flush();
        settledOnce = true;
        setChoiceSyncState("synced");
        onSettled?.("synced");
      },
      () => {
        if (stopped || seq !== syncSeq) return;
        syncing = false;
        if (settledOnce) {
          // Drop the old watermark on a transient resync error (the engine may have restarted from ID 1) so live events still apply.
          since = -1;
          for (const heard of waiting.splice(0)) hear(heard);
        } else {
          waiting.length = 0;
          haltEvents();
          setChoiceSyncState("unavailable");
          onSettled?.("unavailable");
        }
      },
    );
  };

  syncFromEngine();
  const stopResync = onResync?.(() => {
    if (!stopped) syncFromEngine();
  });

  return () => {
    stopped = true;
    send = undefined;
    sendConditional = undefined;
    setChoiceSyncState("loading");
    stopResync?.();
    haltEvents();
  };
}
