// Recovers from stale or transiently unavailable dynamic-import chunks after an in-place app update.
// Pure ES2023 (no DOM lib assumptions) so unit tests import it directly under Node's tsconfig.
const RELOAD_KEY = "omg.chunkReloadAt";
const RELOAD_COOLDOWN_MS = 15_000;
const PROBE_ATTEMPTS = 6;
const PROBE_DELAY_MS = 500;

const CHUNK_LOAD_ERROR =
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS for|Loading(?: CSS)? chunk [\w-]+ failed/i;

export interface ChunkRecoveryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ChunkRecoveryTarget {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

export interface ChunkRecoveryOptions {
  storage?: ChunkRecoveryStorage;
  fetchFn?: typeof fetch;
  reload?: () => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  cooldownMs?: number;
  probeAttempts?: number;
  probeDelayMs?: number;
  probeUrl?: string;
  onFailed?: () => void;
}

interface BrowserHost {
  sessionStorage?: ChunkRecoveryStorage;
  location?: { reload(): void };
}

let reloading = false;
const failureListeners = new Set<() => void>();

/** Resets in-memory recovery state (for tests). */
export function resetChunkRecoveryForTest(): void {
  reloading = false;
  failureListeners.clear();
}

/** Whether `error` represents a failed dynamic module or Vite CSS chunk load (stale hash or transient 503 during update). */
export function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  const name = typeof error === "object" && "name" in error ? String((error as { name?: unknown }).name ?? "") : "";
  if (name === "ChunkLoadError") return true;
  const message =
    typeof error === "string"
      ? error
      : typeof error === "object" && "message" in error
        ? String((error as { message?: unknown }).message ?? "")
        : "";
  return CHUNK_LOAD_ERROR.test(message);
}

function defaultStorage(): ChunkRecoveryStorage | undefined {
  try {
    return (globalThis as BrowserHost).sessionStorage;
  } catch {
    return undefined;
  }
}

function readTimestamp(storage: ChunkRecoveryStorage | undefined): number {
  if (!storage) return Number.NaN;
  try {
    const raw = storage.getItem(RELOAD_KEY);
    return raw ? Number(raw) : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

function writeTimestamp(storage: ChunkRecoveryStorage | undefined, value: number): void {
  if (!storage) return;
  try {
    storage.setItem(RELOAD_KEY, String(value));
  } catch {
    // Restricted webviews may block sessionStorage; the in-memory guard still deduplicates this page load.
  }
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Triggers a loop-safe reload after verifying the app shell responds with HTML (so an in-progress update's
 * transient 503 never replaces the page with plain text). Returns `true` when recovery is claimed or already
 * running; returns `false` if a reload already ran within the cooldown window.
 */
export function recoverChunkLoad(options: ChunkRecoveryOptions = {}): boolean {
  if (reloading) {
    if (options.onFailed) failureListeners.add(options.onFailed);
    return true;
  }
  const now = options.now ?? Date.now;
  const cooldownMs = options.cooldownMs ?? RELOAD_COOLDOWN_MS;
  const storage = options.storage ?? defaultStorage();
  const last = readTimestamp(storage);
  if (Number.isFinite(last) && now() - last < cooldownMs) return false;

  writeTimestamp(storage, now());
  reloading = true;
  if (options.onFailed) failureListeners.add(options.onFailed);

  const fetchFn = options.fetchFn ?? (typeof fetch === "function" ? fetch : undefined);
  const reload = options.reload ?? (() => (globalThis as BrowserHost).location?.reload());
  const sleep = options.sleep ?? wait;
  const probeUrl = options.probeUrl ?? "/";
  const probeAttempts = Math.max(1, options.probeAttempts ?? PROBE_ATTEMPTS);
  const probeDelayMs = options.probeDelayMs ?? PROBE_DELAY_MS;

  void (async () => {
    for (let attempt = 0; attempt < probeAttempts; attempt++) {
      if (!fetchFn) {
        reload();
        return;
      }
      try {
        const response = await fetchFn(probeUrl, { cache: "no-store", headers: { accept: "text/html" } });
        if (response.ok && (response.headers.get("content-type") ?? "").toLowerCase().includes("text/html")) {
          reload();
          return;
        }
      } catch {
        // Engine restarting or transiently unreachable; keep probing briefly before giving up.
      }
      if (attempt + 1 < probeAttempts) await sleep(probeDelayMs);
    }
    reloading = false;
    const listeners = [...failureListeners];
    failureListeners.clear();
    for (const notify of listeners) notify();
  })();

  return true;
}

/**
 * Installs global listeners for Vite preload failures and unhandled dynamic-import rejections.
 * Deliberately does NOT preventDefault on `vite:preloadError` so failed `import()` calls reject with
 * their original chunk error (for ErrorBoundary handling) instead of resolving to `undefined`.
 */
export function installChunkRecovery(
  target: ChunkRecoveryTarget = globalThis as unknown as ChunkRecoveryTarget,
  options: ChunkRecoveryOptions = {},
): () => void {
  const onPreloadError = (event: Event) => {
    const payload = (event as Event & { payload?: unknown }).payload;
    if (payload !== undefined && !isChunkLoadError(payload)) return;
    recoverChunkLoad(options);
  };
  const onUnhandledRejection = (event: Event) => {
    const reason = (event as Event & { reason?: unknown }).reason;
    if (!isChunkLoadError(reason)) return;
    if (recoverChunkLoad(options)) event.preventDefault();
  };
  target.addEventListener("vite:preloadError", onPreloadError);
  target.addEventListener("unhandledrejection", onUnhandledRejection);
  return () => {
    target.removeEventListener("vite:preloadError", onPreloadError);
    target.removeEventListener("unhandledrejection", onUnhandledRejection);
  };
}
