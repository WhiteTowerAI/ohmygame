// Recovers from stale or transiently unavailable dynamic-import chunks after an in-place app update.
// Pure ES2023 (no DOM lib assumptions) so unit tests import it directly under Node's tsconfig.
const RELOAD_KEY = "omg.chunkReloadAt";
const RELOAD_COOLDOWN_MS = 15_000;
const PROBE_ATTEMPTS = 6;
const PROBE_DELAY_MS = 500;
const PROBE_TIMEOUT_MS = 2_000;
const MAX_DURATION_MS = 5_000;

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
  probeTimeoutMs?: number;
  maxDurationMs?: number;
  probeUrl?: string;
  /** Explicit user retry bypasses the automatic cooldown while still checking HTML readiness first. */
  force?: boolean;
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

function writeTimestamp(storage: ChunkRecoveryStorage | undefined, value: number): boolean {
  if (!storage) return false;
  const encoded = String(value);
  try {
    storage.setItem(RELOAD_KEY, encoded);
    return storage.getItem(RELOAD_KEY) === encoded;
  } catch {
    return false;
  }
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function probeHtml(fetchFn: typeof fetch, url: string, timeoutMs: number): Promise<boolean> {
  const controller = typeof AbortController === "function" ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    const response = await fetchFn(url, {
      cache: "no-store",
      headers: { accept: "text/html" },
      ...(controller ? { signal: controller.signal } : {}),
    });
    return response.ok && (response.headers.get("content-type") ?? "").toLowerCase().includes("text/html");
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Triggers a loop-safe reload after verifying the app shell responds with HTML (so an in-progress update's
 * transient 503 never replaces the page with plain text). Returns `true` when recovery is claimed or already
 * running; returns `false` if a reload already ran within the cooldown window or cooldown storage is unavailable.
 */
export function recoverChunkLoad(options: ChunkRecoveryOptions = {}): boolean {
  if (reloading) {
    if (options.onFailed) failureListeners.add(options.onFailed);
    return true;
  }
  const force = Boolean(options.force);
  const now = options.now ?? Date.now;
  const cooldownMs = options.cooldownMs ?? RELOAD_COOLDOWN_MS;
  const storage = options.storage ?? defaultStorage();
  if (!force) {
    if (!storage) return false;
    const last = readTimestamp(storage);
    const elapsed = now() - last;
    if (Number.isFinite(last) && elapsed >= 0 && elapsed < cooldownMs) return false;
  }

  reloading = true;
  if (options.onFailed) failureListeners.add(options.onFailed);

  const fetchFn = options.fetchFn ?? (typeof fetch === "function" ? fetch : undefined);
  const reload = options.reload ?? (() => (globalThis as BrowserHost).location?.reload());
  const sleep = options.sleep ?? wait;
  const probeUrl = options.probeUrl ?? "/";
  const probeAttempts = Math.max(1, options.probeAttempts ?? PROBE_ATTEMPTS);
  const probeDelayMs = options.probeDelayMs ?? PROBE_DELAY_MS;
  const probeTimeoutMs = Math.max(1, options.probeTimeoutMs ?? PROBE_TIMEOUT_MS);
  const maxDurationMs = Math.max(1, options.maxDurationMs ?? MAX_DURATION_MS);
  const deadline = now() + maxDurationMs;

  void (async () => {
    for (let attempt = 0; attempt < probeAttempts; attempt++) {
      const remaining = deadline - now();
      if (attempt > 0 && remaining <= 0) break;
      const ready = !fetchFn || (await probeHtml(fetchFn, probeUrl, Math.max(1, Math.min(probeTimeoutMs, remaining))));
      if (ready && now() <= deadline) {
        if (force || writeTimestamp(storage, now())) {
          reload();
          return;
        }
        break;
      }
      const left = deadline - now();
      if (attempt + 1 < probeAttempts && left > 0) await sleep(Math.min(probeDelayMs, left));
    }
    reloading = false;
    const listeners = [...failureListeners];
    failureListeners.clear();
    for (const notify of listeners) notify();
  })();

  return true;
}

/**
 * Installs a global `unhandledrejection` listener for uncaught dynamic-import chunk failures.
 * Optional imports with their own `catch` fallbacks (telemetry, locale fallback) stay untouched,
 * while `React.lazy` route/panel failures are handled by `ErrorBoundary`.
 */
export function installChunkRecovery(
  target: ChunkRecoveryTarget = globalThis as unknown as ChunkRecoveryTarget,
  options: ChunkRecoveryOptions = {},
): () => void {
  const onUnhandledRejection = (event: Event) => {
    const reason = (event as Event & { reason?: unknown }).reason;
    if (!isChunkLoadError(reason)) return;
    if (recoverChunkLoad(options)) event.preventDefault();
  };
  target.addEventListener("unhandledrejection", onUnhandledRejection);
  return () => {
    target.removeEventListener("unhandledrejection", onUnhandledRejection);
  };
}
