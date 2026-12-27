import {
  CLOUD_NAME_PATTERN,
  GUEST_TOKEN_REFUSED,
  LEADERBOARD_PAGE_MAX,
  SAVE_MAX_BYTES,
  type CloudConfig,
  type LeaderboardEntry,
  type LeaderboardOrder,
  type PlayerScore,
  type SaveRecord,
  type SaveSummary,
  type ScoreResult,
} from "./cloud-protocol.js";
import { isOhMyGameError, OhMyGameError } from "./errors.js";
import { GuestIdentity, responseStatus, serviceRequest, type IdentityProvider } from "./identity.js";
import { isRecord } from "./multiplayer-protocol.js";

/**
 * Saves that follow the player. Every write lands in the browser first and then on the
 * game service when the game has one ("cloud" in manifest.json): a save made offline is
 * sent when the service can be reached again. Without a service, or in a local build,
 * saves stay in this browser.
 */
export interface GameStorage {
  /** Whether saves reach the game service; false when they stay in this browser. */
  readonly cloud: boolean;
  /**
   * The save under key, or undefined. Reads the service's copy when it can be reached,
   * else this browser's. A save this browser has not sent yet wins over the service's.
   */
  get<T = unknown>(key: string): Promise<T | undefined>;
  /**
   * Keeps value, plain JSON of at most SAVE_MAX_BYTES, under key. Resolves once it is
   * kept in this browser and, when it can be reached, on the service; offline it is sent
   * later. Rejects with quota_exceeded when the player keeps too many saves or it is too large.
   */
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
  /** The keys the player keeps. */
  keys(): Promise<string[]>;
  /** Sends saves made while the service could not be reached. The SDK also does this when the browser comes back online. */
  sync(): Promise<void>;
}

/**
 * Leaderboards on the game service. Only signed-in players appear publicly; a guest's
 * score is kept for them, and me() tells them where it would place.
 */
export interface GameLeaderboard {
  /** Whether the game has a game service; without one every call rejects with not_configured. */
  readonly available: boolean;
  /**
   * Submits a score and resolves with the player's best on the board. A board keeps the
   * order of its first score: "desc" (the default) ranks higher scores first, "asc" lower
   * ones, as for a time. Later scores may leave order out; naming the other order rejects
   * with conflict. Rejects with rate_limited after 10 scores in a minute.
   */
  submit(board: string, score: number, options?: { order?: LeaderboardOrder }): Promise<ScoreResult>;
  /** Public entries, best first: 10 by default, at most LEADERBOARD_PAGE_MAX. */
  top(board: string, options?: { limit?: number; offset?: number }): Promise<LeaderboardEntry[]>;
  /** The player's best and rank, or undefined before their first score. */
  me(board: string): Promise<PlayerScore | undefined>;
}

/** One save as this browser keeps it. dirty: not yet on the service. A removed save is kept as deleted until the service hears. */
interface LocalSave {
  value?: unknown;
  deleted?: true;
  dirty?: true;
}

/** @internal How the cloud modules learn who the player is. */
export interface CloudPlayer {
  /** Whose saves this browser keeps for the current player; known without the network. */
  owner(): string;
  /** Waits for an in-flight embedding-page handshake before deciding the owner, if one is running. */
  ready?(): Promise<void> | undefined;
  /** A token for the service, together with the owner it belongs to. */
  session(): Promise<{ owner: string; token: string }>;
  /** A token for the service. */
  token(): Promise<string>;
  /** Whether this player uses server-side guest merging (OhMyGame accounts) rather than a custom identity. */
  readonly usesMerge: boolean;
  /** The owner of saves made as a guest in this browser. */
  readonly guestOwner: string;
}

const UTF8 = new TextEncoder();

/**
 * @internal The player for cloud requests: the signed-in account, or else a guest of the
 * service. The first request after an OhMyGame sign-in in a browser that played as a guest
 * gives that guest's saves and scores to the account; the guest is forgotten once they
 * kept nothing.
 */
export function cloudPlayer(
  config: CloudConfig,
  identity: IdentityProvider | undefined,
  account: { readonly player?: { id: string }; pendingHost?(): Promise<unknown> | undefined },
  storage: Storage | undefined,
): CloudPlayer {
  const guest = new GuestIdentity({ serverUrl: config.serverUrl, storage });
  const custom = identity !== undefined && identity !== account;
  let merging: Promise<void> | undefined;
  // Tracked per account ID: a service that cannot merge, or left the guest saves the account
  // already had or had no room for, is not asked again for that account.
  const unmergeableFor = new Set<string>();
  const currentOwner = () => (account.player ? `account:${account.player.id}` : custom ? "player" : "guest");
  const merge = async (accountId: string, token: string, guestToken: string) => {
    let response: Response;
    try {
      response = await serviceRequest(config.serverUrl, `/v1/games/${encodeURIComponent(config.gameId)}/merge-guest`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ guestToken }),
      }, [401]);
    } catch (cause) {
      // Transient failures (offline, timeout, 429, 5xx) retry on the next request.
      if (!transient(cause)) unmergeableFor.add(accountId);
      return;
    }
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      // A guest too old to bring anything is done with. A refused account token is not the
      // guest's fault: they stay, and a fresh token for this account can still merge later.
      if (isRecord(body) && body.code === GUEST_TOKEN_REFUSED) guest.forget();
      return;
    }
    const kept = isRecord(body) && Array.isArray(body.kept) ? body.kept.filter((key): key is string => typeof key === "string") : undefined;
    if (!kept) {
      unmergeableFor.add(accountId);
      return;
    }
    forgetCopies(storage, savePrefix(config.gameId, "guest"), new Set(kept));
    // Saves the account already had, or had no room for, stay with the guest; signing out
    // reaches them again, so the guest is forgotten only once nothing is left behind.
    if (kept.length) unmergeableFor.add(accountId);
    else guest.forget();
  };
  const resolveSession = async (): Promise<{ owner: string; token: string }> => {
    const token = await identity?.getToken();
    if (token === undefined) return { owner: "guest", token: await guest.getToken() };
    const accountId = account.player?.id;
    // If the account signed out while getToken() was in flight, do not bind an account token to the guest namespace.
    if (!custom && !accountId) {
      throw new OhMyGameError("cancelled", "The signed-in player changed while contacting the game service.");
    }
    const owner = accountId ? `account:${accountId}` : "player";
    const guestToken = !custom && accountId && !unmergeableFor.has(accountId) ? guest.saved() : undefined;
    if (guestToken) {
      merging ??= merge(accountId!, token, guestToken).finally(() => {
        merging = undefined;
      });
      await merging;
    }
    return { owner, token };
  };
  return {
    guestOwner: "guest",
    usesMerge: !custom && identity === account,
    owner: currentOwner,
    ready: () => {
      const pending = !custom ? account.pendingHost?.() : undefined;
      return pending ? pending.then(() => undefined, () => undefined) : undefined;
    },
    session: resolveSession,
    async token() {
      return (await resolveSession()).token;
    },
  };
}

/** Where this browser keeps one owner's saves of a game. */
function savePrefix(gameKey: string, owner: string): string {
  return `ohmygame:save:${gameKey}:${owner}:`;
}
/**
 * Drops this browser's copies of saves that moved from a guest to an account. Saves the
 * guest kept, and saves not sent yet, stay: reading one the account lacks still brings it over.
 */
function forgetCopies(storage: Storage | undefined, prefix: string, kept: ReadonlySet<string>): void {
  const names: string[] = [];
  try {
    for (let index = 0; index < (storage?.length ?? 0); index++) {
      const name = storage!.key(index);
      if (name?.startsWith(prefix) && !kept.has(name.slice(prefix.length))) names.push(name);
    }
  } catch {
    return;
  }
  for (const name of names) {
    try {
      const save: unknown = JSON.parse(storage!.getItem(name) ?? "null");
      if (!isRecord(save) || !save.dirty) storage!.removeItem(name);
    } catch {
      // A corrupted record is not a valid dirty save; drop it so it does not stall cleanup.
      try {
        storage!.removeItem(name);
      } catch {
        /* Ignore storage removal errors. */
      }
    }
  }
}

function checkName(value: string, what: string): string {
  if (typeof value !== "string" || !CLOUD_NAME_PATTERN.test(value))
    throw new OhMyGameError("invalid_option", `A ${what} is 1 to 64 letters, digits, dots, dashes or underscores.`);
  return value;
}
/** The service is out of reach: keep working from this browser. */
function unreachable(cause: unknown): boolean {
  return isOhMyGameError(cause, "offline") || isOhMyGameError(cause, "timeout");
}
/** A transient failure (offline, timeout, 429 or 5xx): keep the local save dirty for later sync instead of deleting it. */
function transient(cause: unknown): boolean {
  if (unreachable(cause) || isOhMyGameError(cause, "rate_limited")) return true;
  const status = responseStatus(cause);
  return status !== undefined && (status === 429 || status >= 500);
}

const WRITE_COALESCE_MS = 300;

interface PendingWrite {
  owner: string;
  key: string;
  latest?: LocalSave;
  timer?: ReturnType<typeof setTimeout>;
  waiters: { resolve: () => void; reject: (cause: unknown) => void }[];
  running?: Promise<void>;
}

/** @internal */
export class CloudStorage implements GameStorage {
  readonly cloud: boolean;
  private syncing?: Promise<void>;
  private readonly pending = new Map<string, PendingWrite>();
  private readonly lastSent = new Map<string, number>();
  private readonly writeSeq = new Map<string, number>();

  constructor(
    private readonly config: CloudConfig | undefined,
    private readonly player: CloudPlayer | undefined,
    private readonly storage: Storage | undefined,
    private readonly gameKey: string,
  ) {
    this.cloud = !!config && !!player;
    if (this.cloud && typeof window !== "undefined") {
      window.addEventListener("online", () => void this.sync().catch(() => {}));
      window.addEventListener("pagehide", () => void this.flush(true).catch(() => {}));
    }
    if (this.cloud && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") void this.flush().catch(() => {});
      });
    }
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    checkName(key, "save key");
    if (!this.cloud) return this.local("local", key)?.value as T | undefined;
    const waitHost = this.player!.ready?.();
    if (waitHost) await waitHost;
    const owner = this.player!.owner();
    const slot = `${owner}\0${key}`;
    const pending = this.pending.get(slot);
    if (pending?.latest) return cloneSaveValue(pending.latest.value) as T | undefined;
    const mine = this.local(owner, key);
    if (mine?.dirty) {
      if (pending) return cloneSaveValue(mine.value) as T | undefined;
      await this.enqueue(owner, key, mine, true, false).catch((cause: unknown) => {
        if (!transient(cause)) throw cause;
      });
      return cloneSaveValue(mine.value) as T | undefined;
    }
    const seq = this.writeSeq.get(slot) ?? 0;
    const currentValue = (): T | undefined => {
      const latestPending = this.pending.get(slot);
      if (latestPending?.latest) return cloneSaveValue(latestPending.latest.value) as T | undefined;
      return this.local(owner, key)?.value as T | undefined;
    };
    let remote: SaveRecord | undefined;
    let resolvedOwner = owner;
    try {
      const { response, owner: sessionOwner } = await this.request(`/saves/${key}`, {}, [404]);
      resolvedOwner = sessionOwner;
      if (response.status !== 404) {
        const parsed: unknown = await response.json().catch(() => undefined);
        if (!isRecord(parsed) || !("value" in parsed))
          throw new OhMyGameError("invalid_response", "Invalid save record from game service.");
        remote = parsed as unknown as SaveRecord;
      }
    } catch (cause) {
      if (unreachable(cause)) {
        if ((this.writeSeq.get(slot) ?? 0) !== seq || this.local(owner, key)?.dirty) return currentValue();
        return mine?.value as T | undefined;
      }
      throw cause;
    }
    const activeSlot = `${resolvedOwner}\0${key}`;
    // A write that started while GET was in flight (pending, dirty, or already settled) wins over the stale read.
    if (resolvedOwner === owner && (this.writeSeq.get(slot) ?? 0) !== seq) return currentValue();
    if (this.pending.get(activeSlot)?.latest) return cloneSaveValue(this.pending.get(activeSlot)!.latest!.value) as T | undefined;
    const latestLocal = this.local(resolvedOwner, key);
    if (latestLocal?.dirty) return latestLocal.value as T | undefined;
    if (remote) {
      this.keep(resolvedOwner, key, { value: remote.value });
      return remote.value as T;
    }
    // A player who signs in brings what they saved as a guest, when the account has none.
    // Accounts using server-side merge-guest only bring unsent (dirty) offline guest saves so
    // an intentionally deleted account save is never resurrected from a clean kept guest copy.
    if (resolvedOwner !== this.player!.guestOwner) {
      const guest = this.local(this.player!.guestOwner, key);
      if (guest && !guest.deleted && (!this.player!.usesMerge || guest.dirty)) {
        await this.set(key, guest.value);
        this.forget(this.player!.guestOwner, key);
        return guest.value as T;
      }
    }
    this.forget(resolvedOwner, key);
    return undefined;
  }

  async set(key: string, value: unknown): Promise<void> {
    checkName(key, "save key");
    let json: string | undefined;
    try {
      json = JSON.stringify(value);
    } catch {
      json = undefined;
    }
    if (json === undefined) throw new OhMyGameError("invalid_option", "A save must be JSON data.");
    if (UTF8.encode(json).length > SAVE_MAX_BYTES)
      throw new OhMyGameError("quota_exceeded", `A save holds at most ${SAVE_MAX_BYTES / 1024} KB of JSON.`);
    const copy = JSON.parse(json) as unknown;
    if (!this.cloud) return this.keep("local", key, { value: copy });
    const waitHost = this.player!.ready?.();
    if (waitHost) await waitHost;
    await this.write(key, { value: copy, dirty: true });
  }

  async remove(key: string): Promise<void> {
    checkName(key, "save key");
    if (!this.cloud) return this.forget("local", key);
    const waitHost = this.player!.ready?.();
    if (waitHost) await waitHost;
    await this.write(key, { deleted: true, dirty: true }, true);
  }

  async keys(): Promise<string[]> {
    if (!this.cloud) return this.localKeys("local");
    const waitHost = this.player!.ready?.();
    if (waitHost) await waitHost;
    const owner = this.player!.owner();
    const beforeSeq = new Map<string, number>();
    for (const [key] of this.entries(owner)) beforeSeq.set(key, this.writeSeq.get(`${owner}\0${key}`) ?? 0);
    try {
      await this.sync();
      const { response, owner: resolvedOwner } = await this.request("/saves");
      const raw: unknown = await response.json().catch(() => undefined);
      if (!Array.isArray(raw)) throw new OhMyGameError("invalid_response", "Invalid save list from game service.");
      const remote = raw
        .filter((save): save is SaveSummary => isRecord(save) && typeof save.key === "string")
        .map((save) => save.key);
      const remoteSet = new Set(remote);
      const localEntries = this.entries(resolvedOwner);
      const dirtyDeleted = new Set<string>();
      const dirtyKept: string[] = [];
      for (const [key, save] of localEntries) {
        if (save.dirty) {
          if (save.deleted) dirtyDeleted.add(key);
          else dirtyKept.push(key);
        } else if (!remoteSet.has(key)) {
          // Only prune clean cache entries that did not complete a newer write while GET /saves was in flight.
          const writtenDuringList =
            resolvedOwner !== owner ||
            !beforeSeq.has(key) ||
            (this.writeSeq.get(`${resolvedOwner}\0${key}`) ?? 0) !== beforeSeq.get(key);
          if (!writtenDuringList) this.forget(resolvedOwner, key);
          else dirtyKept.push(key);
        }
      }
      return [...new Set([...remote.filter((key) => !dirtyDeleted.has(key)), ...dirtyKept])].sort();
    } catch (cause) {
      if (!unreachable(cause)) throw cause;
      return this.localKeys(owner);
    }
  }

  /** Flushes any pending coalesced writes immediately, without waiting for their debounce timers. */
  async flush(keepalive = false): Promise<void> {
    if (!this.cloud || !this.pending.size) return;
    const drain = async (slot: string, entry: PendingWrite) => {
      if (entry.running) await entry.running.catch(() => {});
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
      if (this.pending.get(slot) === entry && (entry.running || entry.waiters.length)) {
        await this.runWrite(slot, entry, keepalive).catch(() => {});
      }
    };
    await Promise.allSettled([...this.pending].map(([slot, entry]) => drain(slot, entry)));
  }

  sync(): Promise<void> {
    if (!this.cloud) return Promise.resolve();
    this.syncing ??= (async () => {
      try {
        const waitHost = this.player!.ready?.();
        if (waitHost) await waitHost;
        await this.flush();
        const owner = this.player!.owner();
        const dirty = this.entries(owner).filter(([, save]) => save.dirty);
        // Drain deletions before additions so replacing keys at SAVE_MAX_KEYS does not hit quota.
        const deletions = dirty.filter(([, save]) => save.deleted);
        const additions = dirty.filter(([, save]) => !save.deleted);
        let firstError: unknown;
        const runGroup = async (group: [string, LocalSave][]) => {
          const settled = await Promise.allSettled(
            group.map(async ([key]) => {
              const latest = this.local(owner, key);
              if (latest?.dirty) await this.enqueue(owner, key, latest, true, false);
            }),
          );
          for (const outcome of settled) {
            if (outcome.status === "rejected" && firstError === undefined) firstError = outcome.reason;
          }
        };
        if (deletions.length) await runGroup(deletions);
        if (additions.length) await runGroup(additions);
        if (firstError !== undefined) throw firstError;
      } finally {
        this.syncing = undefined;
      }
    })();
    return this.syncing;
  }

  /** Keeps the change here first, then coalesces rapid writes to the same key before sending to the service. */
  private write(key: string, save: LocalSave, immediate = false): Promise<void> {
    const owner = this.player!.owner();
    this.keep(owner, key, save);
    const slot = `${owner}\0${key}`;
    this.writeSeq.set(slot, (this.writeSeq.get(slot) ?? 0) + 1);
    return this.enqueue(owner, key, save, immediate, true);
  }

  /** Serializes a local save through the per-slot write queue so sync/get/set cannot race on the same key. */
  private enqueue(owner: string, key: string, save: LocalSave, immediate: boolean, overwriteLatest: boolean): Promise<void> {
    const slot = `${owner}\0${key}`;
    let entry = this.pending.get(slot);
    if (!entry) {
      entry = { owner, key, waiters: [] };
      this.pending.set(slot, entry);
    }
    if (overwriteLatest || !entry.latest) entry.latest = save;
    return new Promise<void>((resolve, reject) => {
      entry!.waiters.push({ resolve, reject });
      if (immediate) {
        if (entry!.timer !== undefined) {
          clearTimeout(entry!.timer);
          entry!.timer = undefined;
        }
        if (!entry!.running) void this.runWrite(slot, entry!);
      } else {
        this.scheduleWrite(slot, entry!);
      }
    });
  }

  private scheduleWrite(slot: string, entry: PendingWrite): void {
    if (entry.running || entry.timer !== undefined) return;
    const elapsed = Date.now() - (this.lastSent.get(slot) ?? 0);
    const delay = elapsed >= WRITE_COALESCE_MS ? 0 : WRITE_COALESCE_MS - elapsed;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void this.runWrite(slot, entry);
    }, delay);
  }

  private async runWrite(slot: string, entry: PendingWrite, keepalive = false): Promise<void> {
    if (entry.running) return entry.running;
    const waiters = entry.waiters.splice(0);
    const save = entry.latest ?? this.local(entry.owner, entry.key);
    if (!save?.dirty) {
      if (entry.latest === save) entry.latest = undefined;
      for (const waiter of waiters) waiter.resolve();
      if (!entry.waiters.length && entry.timer === undefined) this.pending.delete(slot);
      return;
    }
    const seq = this.writeSeq.get(slot) ?? 0;
    const run = (async () => {
      this.lastSent.set(slot, Date.now());
      try {
        await this.send(entry.owner, entry.key, save, seq, keepalive);
        if (entry.latest === save) entry.latest = undefined;
        for (const waiter of waiters) waiter.resolve();
      } catch (cause) {
        if (entry.latest === save) entry.latest = undefined;
        if (unreachable(cause)) {
          for (const waiter of waiters) waiter.resolve();
        } else {
          // Never delete the local save on transient errors (429/5xx) or owner-change cancellation: keep it dirty.
          if (
            !transient(cause) &&
            !isOhMyGameError(cause, "cancelled") &&
            (this.writeSeq.get(slot) ?? 0) === seq &&
            JSON.stringify(this.local(entry.owner, entry.key)) === JSON.stringify(save)
          ) {
            this.forget(entry.owner, entry.key);
          }
          for (const waiter of waiters) waiter.reject(cause);
        }
      }
    })().finally(() => {
      entry.running = undefined;
      if (entry.waiters.length) this.scheduleWrite(slot, entry);
      else if (entry.timer === undefined) this.pending.delete(slot);
    });
    entry.running = run;
    return run;
  }
  private async send(owner: string, key: string, save: LocalSave, seq: number, keepalive = false): Promise<void> {
    const slot = `${owner}\0${key}`;
    if (save.deleted) {
      await this.request(`/saves/${key}`, { method: "DELETE", ...(keepalive ? { keepalive: true } : {}) }, [], owner);
      // A newer write in this tab or another tab stays dirty.
      if ((this.writeSeq.get(slot) ?? 0) === seq && JSON.stringify(this.local(owner, key)) === JSON.stringify(save))
        this.forget(owner, key);
    } else {
      const body = JSON.stringify({ value: save.value });
      await this.request(
        `/saves/${key}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body,
          ...(keepalive && UTF8.encode(body).length <= 60 * 1024 ? { keepalive: true } : {}),
        },
        [],
        owner,
      );
      // A newer write in this tab or another tab stays dirty.
      if ((this.writeSeq.get(slot) ?? 0) === seq && JSON.stringify(this.local(owner, key)) === JSON.stringify(save))
        this.keep(owner, key, { value: save.value });
    }
  }
  private async request(
    path: string,
    init: RequestInit = {},
    accept: number[] = [],
    expectedOwner?: string,
  ): Promise<{ response: Response; owner: string }> {
    const { owner, token } = await this.player!.session();
    // Enforce strict owner match on writes for account-backed sessions so sign-out/switch never writes into the wrong account.
    if (expectedOwner !== undefined && this.player!.usesMerge && owner !== expectedOwner) {
      throw new OhMyGameError("cancelled", "The signed-in player changed while saving.");
    }
    const response = await serviceRequest(
      this.config!.serverUrl,
      `/v1/games/${encodeURIComponent(this.config!.gameId)}${path}`,
      { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } },
      accept,
    );
    return { response, owner };
  }

  private prefix(owner: string): string {
    return savePrefix(this.gameKey, owner);
  }
  private local(owner: string, key: string): LocalSave | undefined {
    try {
      const value: unknown = JSON.parse(this.storage?.getItem(this.prefix(owner) + key) ?? "null");
      return isRecord(value) ? (value as LocalSave) : undefined;
    } catch {
      return undefined;
    }
  }
  private keep(owner: string, key: string, save: LocalSave): void {
    try {
      this.storage?.setItem(this.prefix(owner) + key, JSON.stringify(save));
    } catch {
      /* A full or disabled storage leaves only the service's copy. */
    }
  }
  private forget(owner: string, key: string): void {
    try {
      this.storage?.removeItem(this.prefix(owner) + key);
    } catch {
      /* Nothing to remove. */
    }
  }
  private entries(owner: string): [string, LocalSave][] {
    const prefix = this.prefix(owner);
    const found: [string, LocalSave][] = [];
    try {
      for (let index = 0; index < (this.storage?.length ?? 0); index++) {
        const name = this.storage!.key(index);
        if (!name?.startsWith(prefix)) continue;
        const save = this.local(owner, name.slice(prefix.length));
        if (save) found.push([name.slice(prefix.length), save]);
      }
    } catch {
      /* Ignore unreadable storage. */
    }
    return found;
  }
  private localKeys(owner: string): string[] {
    return this.entries(owner).filter(([, save]) => !save.deleted).map(([key]) => key).sort();
  }
}

function cloneSaveValue<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

/** @internal */
export class CloudLeaderboard implements GameLeaderboard {
  readonly available: boolean;

  constructor(
    private readonly config: CloudConfig | undefined,
    private readonly player: CloudPlayer | undefined,
  ) {
    this.available = !!config && !!player;
  }

  async submit(board: string, score: number, options: { order?: LeaderboardOrder } = {}): Promise<ScoreResult> {
    checkName(board, "leaderboard name");
    if (typeof score !== "number" || !Number.isFinite(score)) throw new OhMyGameError("invalid_option", "A score is a finite number.");
    if (options.order !== undefined && options.order !== "desc" && options.order !== "asc")
      throw new OhMyGameError("invalid_option", 'order is "desc" or "asc".');
    const response = await this.request(`/leaderboards/${board}/scores`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ score, ...(options.order ? { order: options.order } : {}) }),
    });
    const parsed: unknown = await response.json().catch(() => undefined);
    if (!isRecord(parsed) || typeof parsed.score !== "number" || typeof parsed.rank !== "number")
      throw new OhMyGameError("invalid_response", "Invalid leaderboard response from game service.");
    return parsed as unknown as ScoreResult;
  }

  async top(board: string, options: { limit?: number; offset?: number } = {}): Promise<LeaderboardEntry[]> {
    checkName(board, "leaderboard name");
    const limit = options.limit ?? 10;
    const offset = options.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > LEADERBOARD_PAGE_MAX || !Number.isInteger(offset) || offset < 0)
      throw new OhMyGameError("invalid_option", `limit is 1 to ${LEADERBOARD_PAGE_MAX}, and offset a whole number.`);
    const response = await this.request(`/leaderboards/${board}?limit=${limit}&offset=${offset}`);
    const parsed: unknown = await response.json().catch(() => undefined);
    if (!Array.isArray(parsed)) throw new OhMyGameError("invalid_response", "Invalid leaderboard list from game service.");
    return parsed as LeaderboardEntry[];
  }

  async me(board: string): Promise<PlayerScore | undefined> {
    checkName(board, "leaderboard name");
    const response = await this.request(`/leaderboards/${board}/me`, {}, [404]);
    if (response.status === 404) return undefined;
    const parsed: unknown = await response.json().catch(() => undefined);
    if (!isRecord(parsed) || typeof parsed.score !== "number" || typeof parsed.rank !== "number")
      throw new OhMyGameError("invalid_response", "Invalid player score from game service.");
    return parsed as unknown as PlayerScore;
  }

  private async request(path: string, init: RequestInit = {}, accept: number[] = []): Promise<Response> {
    if (!this.available)
      throw new OhMyGameError("not_configured", "This game has no game service for leaderboards. Publish it to OhMyGame, or add \"cloud\" to manifest.json.");
    const token = await this.player!.token();
    return serviceRequest(
      this.config!.serverUrl,
      `/v1/games/${encodeURIComponent(this.config!.gameId)}${path}`,
      { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } },
      accept,
    );
  }
}
