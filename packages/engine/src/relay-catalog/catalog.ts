// Single atomic owner of OhMyGame's local relay model catalog (`<OMG_HOME>/relay-catalog.json`).
// Fetches `GET /api/v1/me/catalog` with `If-None-Match` -> `304`, guards against races with monotonic
// `(generation, syncSeq, commitSeq)`, and atomically projects snapshots to Pi, Claude Code, Codex,
// and OhMyGame Media entries (`ohmygame-media`). Health-only changes never restart Pi or rebuild media entries.
import path from "node:path";
import type {
  AccountCatalog,
  ChatModel,
  EventType,
  RelayModel,
  RelayStateSnapshot,
  RelaySyncResult,
  RelaySyncStatus,
} from "@omg/protocol";
import type { CloudClient } from "../account/cloud-client.ts";
import type { AccountState } from "../account/state.ts";
import { withAbort } from "../account/module.ts";
import type { EntryCatalog } from "../core/catalog.ts";
import { EngineError } from "../core/errors.ts";
import {
  buildOhMyGameMediaEntries,
  OHMYGAME_MEDIA_GROUP,
  type RelayInvoker,
} from "../generate/ohmygame/entries.ts";
import {
  type CustomModelConfig,
  lookupModelsDev,
  OHMYGAME_PROVIDER,
  readDisabledProviders,
  setPiProvider,
} from "../providers/custom.ts";
import {
  getCachedPiBuiltinModelIndex,
  getPiBuiltinModelIndex,
  type PiBuiltinModelIndex,
} from "../providers/pi-runtime.ts";
import {
  entitledChatModels,
  GATEWAY_PATH,
  healthFingerprint,
  type NativeAgentModelEfforts,
  projectAgentModelIds,
  projectMediaModelIds,
  projectModelsForAgent,
  type ProjectModelsForAgentOptions,
  projectPiProvider,
  topologyFingerprint,
  withResolvedCapabilities,
} from "./project.ts";
import {
  deleteStoredRelayCatalog,
  normalizeRelayModel,
  readStoredRelayCatalog,
  type StoredRelayCatalog,
  writeStoredRelayCatalog,
} from "./store.ts";

const PASSIVE_TTL_MS = 60_000;
const REACTIVE_COOLDOWN_MS = 30_000;

interface RelayCatalogOptions {
  home: string;
  cloud: CloudClient;
  catalog: EntryCatalog;
  gateway: RelayInvoker;
  engineUrl: () => string;
  accountState?: AccountState;
  publish?: (type: EventType, data: unknown) => void;
  onTopologyChanged?: (info: { removedChatIds: string[]; cleared: boolean }) => void;
  onHealthChanged?: () => void;
  log?: (message: string) => void;
}

interface RefreshOptions {
  force?: boolean;
  ignoreEtag?: boolean;
  signal?: AbortSignal;
  /** Throws why the sync failed instead of reporting it as `stale` or `failed`. */
  strict?: boolean;
}

function diffModels(previous: readonly RelayModel[], next: readonly RelayModel[]): { added: string[]; removed: string[]; updated: string[] } {
  const prevById = new Map(previous.filter((m) => m.entitled).map((m) => [m.id, m]));
  const nextById = new Map(next.filter((m) => m.entitled).map((m) => [m.id, m]));
  const added: string[] = [];
  const removed: string[] = [];
  const updated: string[] = [];
  for (const [id, model] of nextById) {
    const prior = prevById.get(id);
    if (!prior) added.push(id);
    else if (JSON.stringify(prior) !== JSON.stringify(model)) updated.push(id);
  }
  for (const id of prevById.keys()) {
    if (!nextById.has(id)) removed.push(id);
  }
  return { added, removed, updated };
}

const byHome = new Map<string, RelayCatalog>();

/** Looks up the active `RelayCatalog` instance for `home`, if an engine is running there. */
export function relayCatalogFor(home: string): RelayCatalog | undefined {
  return byHome.get(path.resolve(home));
}

/** Reads the persisted `<OMG_HOME>/relay-catalog.json` snapshot directly (never reads `pi/models.json`). */
export function readRelaySnapshot(home: string): StoredRelayCatalog | undefined {
  return readStoredRelayCatalog(home);
}

export type { NativeAgentModelEfforts, ProjectModelsForAgentOptions };

/**
 * The signed-in account's entitled chat models for Claude Code (`anthropic`) or Codex (`openai-response`),
 * read strictly from `<OMG_HOME>/relay-catalog.json` (or the live in-memory `RelayCatalog`).
 */
export function ownModels(
  home: string | undefined,
  agent: "claude" | "codex",
  options: ProjectModelsForAgentOptions = {},
): ChatModel[] {
  if (!home || readDisabledProviders(home).has(OHMYGAME_PROVIDER)) return [];
  const live = relayCatalogFor(home);
  if (live) return live.modelsForAgent(agent, options);
  const stored = readStoredRelayCatalog(home);
  if (!stored) return [];
  return projectModelsForAgent(stored.models, agent, {
    builtinIndex: options.builtinIndex ?? getCachedPiBuiltinModelIndex(),
    enrichment: options.enrichment ?? stored.enrichment,
    nativeEfforts: options.nativeEfforts,
    configuredEffort: options.configuredEffort,
  });
}

/** Whether `home` currently has at least one enabled, entitled OhMyGame chat model in its catalog SSOT. */
export function hasOhMyGameChatModels(home: string): boolean {
  if (readDisabledProviders(home).has(OHMYGAME_PROVIDER)) return false;
  const live = relayCatalogFor(home);
  if (live) return entitledChatModels(live.models()).length > 0;
  const stored = readStoredRelayCatalog(home);
  return stored ? entitledChatModels(stored.models).length > 0 : false;
}

export class RelayCatalog {
  readonly #home: string;
  readonly #cloud: CloudClient;
  readonly #catalog: EntryCatalog;
  readonly #gateway: RelayInvoker;
  readonly #engineUrl: () => string;
  readonly #accountState?: AccountState;
  readonly #publish?: (type: EventType, data: unknown) => void;
  readonly #onTopologyChanged?: (info: { removedChatIds: string[]; cleared: boolean }) => void;
  readonly #onHealthChanged?: () => void;
  readonly #log?: (message: string) => void;

  #generation = 0;
  #syncSeq = 0;
  #commitSeq = 0;
  #snapshot: StoredRelayCatalog | undefined;
  #syncStatus: RelaySyncStatus | "idle" = "idle";
  /** Why a sync that reported `error` failed, for `strict` callers. */
  readonly #failures = new WeakMap<RelaySyncResult, unknown>();
  #lastProjectedUrl: string | undefined;
  #lastPiSpecJson = "";
  #lastTopologyFp = "";
  #lastHealthFp = "";
  #lastReactiveAt = 0;
  #builtinIndex: PiBuiltinModelIndex | undefined;
  #inFlight: { key: string; generation: number; seq: number; promise: Promise<RelaySyncResult> } | undefined;

  constructor(options: RelayCatalogOptions) {
    this.#home = path.resolve(options.home);
    this.#cloud = options.cloud;
    this.#catalog = options.catalog;
    this.#gateway = options.gateway;
    this.#engineUrl = options.engineUrl;
    this.#accountState = options.accountState;
    this.#publish = options.publish;
    this.#onTopologyChanged = options.onTopologyChanged;
    this.#onHealthChanged = options.onHealthChanged;
    this.#log = options.log;
    byHome.set(this.#home, this);
    this.#hydrateFromDisk();
  }

  dispose(): void {
    this.#generation += 1;
    this.#inFlight = undefined;
    if (byHome.get(this.#home) === this) byHome.delete(this.#home);
  }

  #scope(): { cloud: string; user: string; key: string } | undefined {
    const cloud = this.#cloud.cloudUrl();
    const user = this.#cloud.userId();
    return cloud && user ? { cloud, user, key: `${cloud}\0${user}` } : undefined;
  }

  #isCurrent(scope: { cloud: string; user: string }, generation: number): boolean {
    return this.#generation === generation && this.#cloud.cloudUrl() === scope.cloud && this.#cloud.userId() === scope.user;
  }

  /** Hydrates in-memory snapshot from `<OMG_HOME>/relay-catalog.json` if it matches the current `(cloud, user)`. */
  #hydrateFromDisk(): StoredRelayCatalog | undefined {
    const scope = this.#scope();
    if (!scope) {
      this.#snapshot = undefined;
      return undefined;
    }
    if (this.#snapshot && this.#snapshot.cloud === scope.cloud && this.#snapshot.user === scope.user) {
      return this.#snapshot;
    }
    const stored = readStoredRelayCatalog(this.#home);
    if (stored && stored.cloud === scope.cloud && stored.user === scope.user) {
      this.#snapshot = stored;
      return stored;
    }
    this.#snapshot = undefined;
    return undefined;
  }

  /** Current catalog models (all returned models for this account, entitled and upgrade-eligible). */
  models(): RelayModel[] {
    return this.#hydrateFromDisk()?.models ?? [];
  }

  /** Entitled models only. */
  entitledModels(): RelayModel[] {
    return this.models().filter((model) => model.entitled);
  }

  async #ensureBuiltinIndex(): Promise<PiBuiltinModelIndex | undefined> {
    if (this.#builtinIndex) return this.#builtinIndex;
    const cached = getCachedPiBuiltinModelIndex();
    if (cached) {
      this.#builtinIndex = cached;
      return cached;
    }
    try {
      this.#builtinIndex = await getPiBuiltinModelIndex();
    } catch {
      this.#builtinIndex = undefined;
    }
    return this.#builtinIndex;
  }

  /** Entitled chat models strictly filtered by `endpoints` for Claude Code or Codex. */
  modelsForAgent(agent: "claude" | "codex", options: ProjectModelsForAgentOptions = {}): ChatModel[] {
    if (readDisabledProviders(this.#home).has(OHMYGAME_PROVIDER)) return [];
    const stored = this.#hydrateFromDisk();
    return projectModelsForAgent(stored?.models ?? [], agent, {
      builtinIndex: options.builtinIndex ?? this.#builtinIndex ?? getCachedPiBuiltinModelIndex(),
      enrichment: options.enrichment ?? stored?.enrichment,
      nativeEfforts: options.nativeEfforts,
      configuredEffort: options.configuredEffort,
    });
  }

  /** Looks up a single model by bare ID or `ohmygame/<id>`. */
  findModel(idOrPrefixed: string): RelayModel | undefined {
    const bare = idOrPrefixed.startsWith("ohmygame/") ? idOrPrefixed.slice("ohmygame/".length) : idOrPrefixed;
    return this.models().find((model) => model.id === bare);
  }

  /** Full snapshot returned by `gateway_status`. Returns empty `agents` and `media` when OhMyGame provider is disabled. */
  snapshot(): RelayStateSnapshot {
    const stored = this.#hydrateFromDisk();
    const rawModels = stored?.models ?? [];
    const models = withResolvedCapabilities(rawModels, {
      builtinIndex: this.#builtinIndex ?? getCachedPiBuiltinModelIndex(),
      enrichment: stored?.enrichment,
    });
    const disabled = readDisabledProviders(this.#home).has(OHMYGAME_PROVIDER);
    const baseUrl = this.#engineUrl();
    return {
      url: baseUrl ? `${baseUrl}${GATEWAY_PATH}/v1` : `${GATEWAY_PATH}/v1`,
      ...(stored?.catalogRevision ? { revision: stored.catalogRevision } : {}),
      ...(stored?.healthRevision ? { healthRevision: stored.healthRevision } : {}),
      ...(stored?.entitlementRevision !== undefined ? { entitlementRevision: stored.entitlementRevision } : {}),
      ...(stored?.currentPlanKey !== undefined ? { currentPlanKey: stored.currentPlanKey } : {}),
      ...(stored?.syncedAt !== undefined ? { syncedAt: stored.syncedAt } : {}),
      syncStatus: this.#syncStatus,
      models,
      agents: disabled ? { pi: [], claude: [], codex: [] } : projectAgentModelIds(rawModels),
      media: disabled ? { image: [], video: [], audio: [], "3d": [] } : projectMediaModelIds(rawModels),
    };
  }

  /**
   * Projects any hydrated same-account disk snapshot immediately on engine startup (0 ms cold start)
   * so Pi and Media entries point at this engine's new port before the async SWR refresh completes.
   */
  async projectCurrent(): Promise<void> {
    const scope = this.#scope();
    const generation = this.#generation;
    const stored = this.#hydrateFromDisk();
    if (!scope || !stored) {
      setPiProvider(this.#home, OHMYGAME_PROVIDER, undefined);
      const prepared = this.#catalog.prepareGroupReplacement(OHMYGAME_MEDIA_GROUP, []);
      this.#catalog.commitGroupReplacement(prepared);
      this.#lastTopologyFp = "";
      this.#lastHealthFp = "";
      this.#lastPiSpecJson = "";
      this.#lastProjectedUrl = undefined;
      return;
    }
    const builtinIndex = await this.#ensureBuiltinIndex();
    if (!this.#isCurrent(scope, generation)) return;
    const latest = this.#hydrateFromDisk();
    if (!latest) return;
    this.#applyProjections(latest.models, {
      forcePi: true,
      forceMedia: true,
      notify: false,
      builtinIndex,
      enrichment: latest.enrichment,
    });
  }

  /**
   * Ensures the catalog is reasonably fresh (passive 60s SWR unless `force` is set).
   * If signed out, clears projections and returns empty `not_modified`.
   */
  async ensureFresh(options: RefreshOptions = {}): Promise<RelaySyncResult> {
    const scope = this.#scope();
    if (!scope) {
      this.forget();
      return { status: "not_modified", added: [], removed: [], updated: [], total: 0 };
    }
    const generation = this.#generation;
    const stored = this.#hydrateFromDisk();
    const isFresh = Boolean(stored && Date.now() - stored.syncedAt < PASSIVE_TTL_MS);
    if (!options.force && isFresh) {
      if (this.#engineUrl() && this.#lastProjectedUrl !== this.#engineUrl()) {
        const builtinIndex = await this.#ensureBuiltinIndex();
        if (this.#isCurrent(scope, generation)) {
          const latest = this.#hydrateFromDisk();
          if (latest && this.#engineUrl() && this.#lastProjectedUrl !== this.#engineUrl()) {
            this.#applyProjections(latest.models, {
              forcePi: true,
              forceMedia: true,
              notify: false,
              builtinIndex,
              enrichment: latest.enrichment,
            });
          }
        }
      }
      return {
        status: "not_modified",
        ...(stored!.catalogRevision ? { revision: stored!.catalogRevision } : {}),
        ...(stored!.healthRevision ? { healthRevision: stored!.healthRevision } : {}),
        syncedAt: stored!.syncedAt,
        added: [],
        removed: [],
        updated: [],
        total: stored!.models.filter((m) => m.entitled).length,
      };
    }
    return this.refresh(options);
  }

  /**
   * Refreshes the catalog from `GET /api/v1/me/catalog`.
   * - Single-flight deduplicated when `force` is false.
   * - Monotonic `(generation, syncSeq, commitSeq)` prevents out-of-order responses from overwriting newer commits.
   * - Supports conditional `If-None-Match` -> `304` (skipped when `ignoreEtag: true`).
   */
  async refresh(options: RefreshOptions = {}): Promise<RelaySyncResult> {
    const scope = this.#scope();
    if (!scope) {
      this.forget();
      throw new EngineError("auth_required", "Using OhMyGame's models needs you signed in to OhMyGame.", {
        next: "omg account login",
      });
    }
    const generation = this.#generation;
    if (!options.force && this.#inFlight && this.#inFlight.key === scope.key && this.#inFlight.generation === generation) {
      return withAbort(this.#inFlight.promise, options.signal);
    }
    const seq = ++this.#syncSeq;
    const promise = this.#executeRefresh(scope, generation, seq, Boolean(options.ignoreEtag)).finally(() => {
      if (this.#inFlight?.promise === promise) this.#inFlight = undefined;
    });
    this.#inFlight = { key: scope.key, generation, seq, promise };
    const result = await withAbort(promise, options.signal);
    const cause = options.strict ? this.#failures.get(result) : undefined;
    if (cause) throw cause;
    return result;
  }

  /** Cooled (30s) reactive refresh triggered by gateway 403/404/503 responses. */
  reactiveRefresh(): void {
    const now = Date.now();
    if (now - this.#lastReactiveAt < REACTIVE_COOLDOWN_MS) return;
    if (!this.#scope()) return;
    this.#lastReactiveAt = now;
    void this.refresh({ force: true }).catch(() => {});
  }

  async #executeRefresh(
    scope: { cloud: string; user: string; key: string },
    generation: number,
    seq: number,
    ignoreEtag: boolean,
  ): Promise<RelaySyncResult> {
    const prior = this.#hydrateFromDisk();
    const etag = !ignoreEtag && prior?.cloud === scope.cloud && prior.user === scope.user ? prior.etag : undefined;

    try {
      const result = await this.#cloud.catalog(etag ? { etag } : {});
      if (!this.#isCurrent(scope, generation) || seq < this.#commitSeq) {
        return {
          status: "stale",
          added: [],
          removed: [],
          updated: [],
          total: prior?.models.filter((m) => m.entitled).length ?? 0,
        };
      }
      if (result.notModified) {
        const current = this.#hydrateFromDisk();
        // Guard against a concurrent 200 advancing `#snapshot` to a different ETag while this 304 was in flight.
        if (!current || (etag && current.etag && current.etag !== etag)) {
          return {
            status: "stale",
            ...(current?.catalogRevision ? { revision: current.catalogRevision } : {}),
            ...(current?.healthRevision ? { healthRevision: current.healthRevision } : {}),
            ...(current?.syncedAt ? { syncedAt: current.syncedAt } : {}),
            added: [],
            removed: [],
            updated: [],
            total: current?.models.filter((m) => m.entitled).length ?? 0,
          };
        }
        const syncedAt = Date.now();
        const needsReproject = Boolean(this.#engineUrl() && this.#lastProjectedUrl !== this.#engineUrl());
        const builtinIndex = needsReproject ? await this.#ensureBuiltinIndex() : this.#builtinIndex;
        if (!this.#isCurrent(scope, generation) || seq < this.#commitSeq) {
          return {
            status: "stale",
            added: [],
            removed: [],
            updated: [],
            total: (this.#hydrateFromDisk()?.models ?? current.models).filter((m) => m.entitled).length,
          };
        }
        // Re-read after awaiting so a concurrent 200 commit cannot be rolled back by this 304.
        const latest = this.#hydrateFromDisk();
        if (!latest || (etag && latest.etag && latest.etag !== etag)) {
          return {
            status: "stale",
            ...(latest?.catalogRevision ? { revision: latest.catalogRevision } : {}),
            ...(latest?.healthRevision ? { healthRevision: latest.healthRevision } : {}),
            ...(latest?.syncedAt ? { syncedAt: latest.syncedAt } : {}),
            added: [],
            removed: [],
            updated: [],
            total: latest?.models.filter((m) => m.entitled).length ?? 0,
          };
        }
        this.#commitSeq = seq;
        this.#syncStatus = "not_modified";
        const updated: StoredRelayCatalog = { ...latest, syncedAt, ...(result.etag ? { etag: result.etag } : {}) };
        this.#snapshot = updated;
        writeStoredRelayCatalog(this.#home, updated);
        if (this.#engineUrl() && this.#lastProjectedUrl !== this.#engineUrl()) {
          this.#applyProjections(updated.models, {
            forcePi: true,
            forceMedia: true,
            notify: false,
            builtinIndex,
            enrichment: updated.enrichment,
          });
        }
        return {
          status: "not_modified",
          ...(updated.catalogRevision ? { revision: updated.catalogRevision } : {}),
          ...(updated.healthRevision ? { healthRevision: updated.healthRevision } : {}),
          syncedAt,
          added: [],
          removed: [],
          updated: [],
          total: updated.models.filter((m) => m.entitled).length,
        };
      }

      return await this.#commitCatalog(scope, generation, seq, result.data, result.etag);
    } catch (cause) {
      if (!this.#isCurrent(scope, generation) || seq < this.#commitSeq) {
        return {
          status: "stale",
          added: [],
          removed: [],
          updated: [],
          total: prior?.models.filter((m) => m.entitled).length ?? 0,
        };
      }
      const errorMessage = cause instanceof Error ? cause.message : String(cause);
      const failed = (result: RelaySyncResult): RelaySyncResult => {
        this.#failures.set(result, cause);
        return result;
      };
      const authOrEntitlementLost =
        cause instanceof EngineError &&
        (cause.code === "auth_required" || (cause.code === "failed" && cause.retryable === false));
      if (authOrEntitlementLost) {
        this.#commitSeq = seq;
        const removed = (prior?.models ?? []).filter((m) => m.entitled).map((m) => m.id);
        const removedChatIds = entitledChatModels(prior?.models ?? []).map((m) => m.id);
        this.#snapshot = undefined;
        this.#syncStatus = "failed";
        deleteStoredRelayCatalog(this.#home);
        this.#applyProjections([], { forcePi: true, forceMedia: true, notify: true, removedChatIds, cleared: true });
        return failed({
          status: "failed",
          added: [],
          removed,
          updated: [],
          total: 0,
          error: errorMessage,
        });
      }
      // Transient 5xx/network error: keep previous snapshot & projections intact, report honest `stale` or `failed`.
      this.#syncStatus = prior ? "stale" : "failed";
      this.#log?.(`OhMyGame relay catalog sync failed: ${errorMessage}`);
      return failed({
        status: prior ? "stale" : "failed",
        ...(prior?.catalogRevision ? { revision: prior.catalogRevision } : {}),
        ...(prior?.healthRevision ? { healthRevision: prior.healthRevision } : {}),
        ...(prior?.syncedAt ? { syncedAt: prior.syncedAt } : {}),
        added: [],
        removed: [],
        updated: [],
        total: prior?.models.filter((m) => m.entitled).length ?? 0,
        error: errorMessage,
      });
    }
  }

  /** Atomic commit pipeline: persist -> prepare media -> project Pi (only on topology/URL change) -> commit media -> emit granular events. */
  async #commitCatalog(
    scope: { cloud: string; user: string; key: string },
    generation: number,
    seq: number,
    data: AccountCatalog,
    etag: string | undefined,
  ): Promise<RelaySyncResult> {
    const seen = new Set<string>();
    const nextModels: RelayModel[] = [];
    for (const raw of Array.isArray(data.models) ? data.models : []) {
      const normalized = normalizeRelayModel(raw);
      if (!normalized || seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      nextModels.push(normalized);
    }

    const syncedAt = Date.now();
    const nextSnapshot: StoredRelayCatalog = {
      version: 2,
      cloud: scope.cloud,
      user: scope.user,
      ...(etag ? { etag } : {}),
      ...(data.catalog_revision ? { catalogRevision: data.catalog_revision } : {}),
      ...(data.health_revision ? { healthRevision: data.health_revision } : {}),
      ...(typeof data.entitlement_revision === "number" ? { entitlementRevision: data.entitlement_revision } : {}),
      currentPlanKey: data.current_plan_key ?? null,
      syncedAt,
      models: nextModels,
    };

    const nextChatModels = entitledChatModels(nextModels);
    const nextChatIds = new Set(nextChatModels.map((m) => m.id));

    // Preload local zero-network Pi built-in model index before committing so projection stays synchronous and race-free.
    const builtinIndex = await this.#ensureBuiltinIndex();

    // Only query models.dev for chat models missing both local Pi metadata and any already-persisted enrichment.
    const preAwaitEnrichment = this.#snapshot?.enrichment ?? {};
    const missingForModelsDev = nextChatModels
      .filter((model) => {
        if (Object.hasOwn(preAwaitEnrichment, model.id)) return false;
        if (builtinIndex?.resolve(model.id, { vendor: model.vendor })) return false;
        return (
          model.capabilities.reasoning === undefined ||
          model.capabilities.vision === undefined ||
          !model.capabilities.context_length ||
          !model.capabilities.max_output_tokens
        );
      })
      .map((model) => model.id);
    const fetchedEnrichment =
      missingForModelsDev.length > 0 ? await lookupModelsDev(missingForModelsDev, "openai-completions").catch(() => ({})) : {};

    // Re-verify generation & monotonic commit sequence AFTER all async awaits, then compute diffs against live state!
    if (!this.#isCurrent(scope, generation) || seq < this.#commitSeq) {
      return {
        status: "stale",
        added: [],
        removed: [],
        updated: [],
        total: (this.#snapshot?.models ?? []).filter((m) => m.entitled).length,
      };
    }

    const previousModels = this.#snapshot?.models ?? [];
    const nextTopologyFp = topologyFingerprint(nextModels);
    const nextHealthFp = healthFingerprint(nextModels);
    const prevTopologyFp = this.#lastTopologyFp || topologyFingerprint(previousModels);
    const prevHealthFp = this.#lastHealthFp || healthFingerprint(previousModels);
    const topologyChanged = nextTopologyFp !== prevTopologyFp;
    const healthChanged = nextHealthFp !== prevHealthFp;

    const prevChatIds = new Set(entitledChatModels(previousModels).map((m) => m.id));
    const removedChatIds = [...prevChatIds].filter((id) => !nextChatIds.has(id));

    const livePriorEnrichment = this.#snapshot?.enrichment ?? {};
    const retainedEnrichment: Record<string, CustomModelConfig> = {};
    for (const id of nextChatIds) {
      if (Object.hasOwn(livePriorEnrichment, id)) retainedEnrichment[id] = livePriorEnrichment[id]!;
    }
    const mergedEnrichment: Record<string, CustomModelConfig> = { ...retainedEnrichment, ...fetchedEnrichment };
    const enrichment = Object.keys(mergedEnrichment).length ? mergedEnrichment : undefined;

    const finalSnapshot: StoredRelayCatalog = {
      ...nextSnapshot,
      ...(enrichment ? { enrichment } : {}),
    };

    this.#commitSeq = seq;
    this.#snapshot = finalSnapshot;
    this.#syncStatus = "fresh";
    writeStoredRelayCatalog(this.#home, finalSnapshot);

    const engineUrl = this.#engineUrl();
    const disabled = readDisabledProviders(this.#home).has(OHMYGAME_PROVIDER);
    const nextPiSpec =
      engineUrl && !disabled ? projectPiProvider(nextModels, engineUrl, { builtinIndex, enrichment }) : undefined;
    const piSpecChanged = Boolean(engineUrl && JSON.stringify(nextPiSpec ?? null) !== this.#lastPiSpecJson);

    this.#applyProjections(nextModels, {
      forcePi: topologyChanged || piSpecChanged || (Boolean(engineUrl) && this.#lastProjectedUrl !== engineUrl),
      forceMedia: topologyChanged || this.#lastProjectedUrl === undefined,
      notify: topologyChanged || piSpecChanged,
      healthChanged,
      builtinIndex,
      enrichment,
      ...(engineUrl ? { precomputedPiSpec: nextPiSpec } : {}),
      removedChatIds,
      cleared: false,
      revision: finalSnapshot.catalogRevision,
      healthRevision: finalSnapshot.healthRevision,
    });

    const { added, removed, updated } = diffModels(previousModels, nextModels);
    return {
      status: "fresh",
      ...(finalSnapshot.catalogRevision ? { revision: finalSnapshot.catalogRevision } : {}),
      ...(finalSnapshot.healthRevision ? { healthRevision: finalSnapshot.healthRevision } : {}),
      syncedAt,
      added,
      removed,
      updated,
      total: nextModels.filter((m) => m.entitled).length,
    };
  }

  #applyProjections(
    models: readonly RelayModel[],
    options: {
      forcePi: boolean;
      forceMedia: boolean;
      notify: boolean;
      healthChanged?: boolean;
      builtinIndex?: PiBuiltinModelIndex;
      enrichment?: Record<string, CustomModelConfig>;
      precomputedPiSpec?: Record<string, unknown> | undefined;
      removedChatIds?: string[];
      cleared?: boolean;
      revision?: string;
      healthRevision?: string;
    },
  ): void {
    const engineUrl = this.#engineUrl();
    const nextTopologyFp = topologyFingerprint(models);
    const nextHealthFp = healthFingerprint(models);
    const disabled = readDisabledProviders(this.#home).has(OHMYGAME_PROVIDER);

    // Stage 1: Prepare media catalog replacement before mutating Pi or committing.
    const preparedMedia = options.forceMedia
      ? this.#catalog.prepareGroupReplacement(
          OHMYGAME_MEDIA_GROUP,
          disabled
            ? []
            : buildOhMyGameMediaEntries({
                home: this.#home,
                gateway: this.#gateway,
                cloud: this.#cloud,
                accountState: this.#accountState,
                models,
                findModel: (id) => this.findModel(id),
              }),
        )
      : undefined;
    if (preparedMedia?.problems.length) {
      this.#log?.(`OhMyGame media entries: ${preparedMedia.problems.join("; ")}`);
    }

    // Stage 2: Project Pi provider ONLY when topology, resolved Pi spec, or engineUrl changed (NEVER on health-only updates!).
    if (options.forcePi && engineUrl) {
      const piSpec =
        "precomputedPiSpec" in options
          ? options.precomputedPiSpec
          : disabled
            ? undefined
            : projectPiProvider(models, engineUrl, {
                builtinIndex: options.builtinIndex ?? this.#builtinIndex ?? getCachedPiBuiltinModelIndex(),
                enrichment: options.enrichment,
              });
      setPiProvider(this.#home, OHMYGAME_PROVIDER, piSpec);
      this.#lastPiSpecJson = JSON.stringify(piSpec ?? null);
      this.#lastProjectedUrl = engineUrl;
    }

    // Stage 3: Commit prepared media catalog entries (emits `catalog.changed` only if descriptors actually changed).
    if (preparedMedia) {
      this.#catalog.commitGroupReplacement(preparedMedia);
    }

    this.#lastTopologyFp = nextTopologyFp;
    this.#lastHealthFp = nextHealthFp;

    // Stage 4: Emit targeted events.
    if (options.notify) {
      this.#onTopologyChanged?.({
        removedChatIds: options.removedChatIds ?? [],
        cleared: Boolean(options.cleared),
      });
      this.#publish?.("relay.catalog.changed", {
        revision: options.revision,
        total: models.filter((m) => m.entitled).length,
      });
    }
    if (options.healthChanged) {
      this.#onHealthChanged?.();
      this.#publish?.("relay.health.changed", {
        healthRevision: options.healthRevision,
      });
    }
  }

  /** Re-applies local Pi & media projections after OhMyGame provider is enabled/disabled without a network call. */
  async reapplyEnableState(): Promise<void> {
    const scope = this.#scope();
    const generation = this.#generation;
    const builtinIndex = await this.#ensureBuiltinIndex();
    if (scope && !this.#isCurrent(scope, generation)) return;
    const stored = this.#hydrateFromDisk();
    const models = stored?.models ?? [];
    const disabled = readDisabledProviders(this.#home).has(OHMYGAME_PROVIDER);
    const removedChatIds = disabled ? entitledChatModels(models).map((m) => m.id) : [];
    this.#applyProjections(models, {
      forcePi: true,
      forceMedia: true,
      notify: true,
      builtinIndex,
      enrichment: stored?.enrichment,
      removedChatIds,
      cleared: disabled,
      revision: stored?.catalogRevision,
      healthRevision: stored?.healthRevision,
    });
  }

  /** Bumps generation + syncSeq, drops disk SSOT, clears Pi & media projections, and notifies consumers. */
  forget(): void {
    const prevChatIds = entitledChatModels(this.#snapshot?.models ?? []).map((m) => m.id);
    const hadAny = Boolean(this.#snapshot || prevChatIds.length);
    this.#generation += 1;
    this.#syncSeq += 1;
    this.#commitSeq = this.#syncSeq;
    this.#inFlight = undefined;
    this.#snapshot = undefined;
    this.#syncStatus = "idle";
    this.#lastTopologyFp = "";
    this.#lastHealthFp = "";
    this.#lastPiSpecJson = "";
    this.#lastProjectedUrl = undefined;
    deleteStoredRelayCatalog(this.#home);
    setPiProvider(this.#home, OHMYGAME_PROVIDER, undefined);
    const prepared = this.#catalog.prepareGroupReplacement(OHMYGAME_MEDIA_GROUP, []);
    this.#catalog.commitGroupReplacement(prepared);
    if (hadAny) {
      this.#onTopologyChanged?.({ removedChatIds: prevChatIds, cleared: true });
      this.#publish?.("relay.catalog.changed", { total: 0 });
    }
  }
}
