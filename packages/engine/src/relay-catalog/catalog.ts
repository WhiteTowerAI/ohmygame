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
  #lastPiSpecFp: string | undefined;
  #lastTopologyFp = "";
  #lastHealthFp = "";
  #lastReactiveAt = 0;
  #builtinIndex: PiBuiltinModelIndex | undefined;
  #inFlight: { key: string; generation: number; seq: number; promise: Promise<RelaySyncResult> } | undefined;
  #enrichmentInFlight:
    | { key: string; generation: number; etag: string | undefined; modelsJson: string; promise: Promise<void> }
    | undefined;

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
    this.#enrichmentInFlight = undefined;
    this.#lastPiSpecFp = undefined;
    this.#lastProjectedUrl = undefined;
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

  /** Entitled chat model IDs missing local Pi metadata, persisted enrichment, and full Relay capability fields. */
  #missingModelsDevIds(
    models: readonly RelayModel[],
    builtinIndex: PiBuiltinModelIndex | undefined,
    enrichment: Record<string, CustomModelConfig> | undefined,
  ): string[] {
    return entitledChatModels(models)
      .filter((model) => {
        if (enrichment && Object.hasOwn(enrichment, model.id)) return false;
        if (builtinIndex?.resolve(model.id, { vendor: model.vendor })) return false;
        return (
          model.capabilities.reasoning === undefined ||
          model.capabilities.vision === undefined ||
          !model.capabilities.context_length ||
          !model.capabilities.max_output_tokens
        );
      })
      .map((model) => model.id);
  }

  #computePiSpec(
    models: readonly RelayModel[],
    engineUrl: string,
    builtinIndex: PiBuiltinModelIndex | undefined,
    enrichment: Record<string, CustomModelConfig> | undefined,
  ): { spec: Record<string, unknown> | undefined; fp: string } {
    const disabled = readDisabledProviders(this.#home).has(OHMYGAME_PROVIDER);
    const spec = disabled ? undefined : projectPiProvider(models, engineUrl, { builtinIndex, enrichment });
    return { spec, fp: JSON.stringify(spec ?? null) };
  }

  /**
   * Non-blocking background models.dev enrichment for entitled chat models missing local metadata on HTTP 304.
   * Deduplicated per `(scope, generation, etag, models)` and strictly guarded so stale completions never overwrite
   * a newer commit or fire spurious topology changes when Relay capabilities mask the fetched fields.
   */
  #scheduleModelsDevEnrichment(
    scope: { cloud: string; user: string; key: string },
    generation: number,
    snapshot: StoredRelayCatalog,
    builtinIndex: PiBuiltinModelIndex | undefined,
    missing: string[],
  ): void {
    const expectedEtag = snapshot.etag;
    const expectedCatalogRevision = snapshot.catalogRevision;
    const expectedModelsJson = JSON.stringify(snapshot.models);
    const active = this.#enrichmentInFlight;
    if (
      active &&
      active.key === scope.key &&
      active.generation === generation &&
      active.etag === expectedEtag &&
      active.modelsJson === expectedModelsJson
    ) {
      return;
    }
    const promise = (async () => {
      const fetchedEnrichment = await lookupModelsDev(missing, "openai-completions").catch(() => ({}));
      if (!this.#isCurrent(scope, generation)) return;
      const latest = this.#hydrateFromDisk();
      if (!latest) return;
      const etagMatches = expectedEtag !== undefined ? latest.etag === expectedEtag : latest.etag === undefined;
      if (!etagMatches || latest.catalogRevision !== expectedCatalogRevision || JSON.stringify(latest.models) !== expectedModelsJson) {
        return;
      }
      const latestChatIds = new Set(entitledChatModels(latest.models).map((m) => m.id));
      const latestEnrichment = latest.enrichment ?? {};
      const addedEnrichment: Record<string, CustomModelConfig> = {};
      for (const [id, config] of Object.entries(fetchedEnrichment)) {
        if (latestChatIds.has(id) && !Object.hasOwn(latestEnrichment, id)) {
          addedEnrichment[id] = config;
        }
      }
      if (Object.keys(addedEnrichment).length === 0) return;

      const mergedEnrichment: Record<string, CustomModelConfig> = { ...latestEnrichment, ...addedEnrichment };
      const updatedSnapshot: StoredRelayCatalog = {
        ...latest,
        enrichment: mergedEnrichment,
      };
      try {
        writeStoredRelayCatalog(this.#home, updatedSnapshot);
      } catch (cause) {
        this.#log?.(`OhMyGame relay catalog enrichment persist failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        return;
      }
      this.#snapshot = updatedSnapshot;

      const engineUrl = this.#engineUrl();
      if (!engineUrl) return;
      const piProjection = this.#computePiSpec(updatedSnapshot.models, engineUrl, builtinIndex, updatedSnapshot.enrichment);
      const urlChanged = this.#lastProjectedUrl !== engineUrl;
      const piSpecChanged = piProjection.fp !== this.#lastPiSpecFp;
      if (!urlChanged && !piSpecChanged) return;
      try {
        this.#applyProjections(updatedSnapshot.models, {
          forcePi: true,
          forceMedia: urlChanged,
          notify: piSpecChanged,
          builtinIndex,
          enrichment: updatedSnapshot.enrichment,
          precomputedPiSpec: piProjection.spec,
          revision: updatedSnapshot.catalogRevision,
          healthRevision: updatedSnapshot.healthRevision,
        });
      } catch (cause) {
        this.#log?.(`OhMyGame relay catalog enrichment Pi projection failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    })().finally(() => {
      if (this.#enrichmentInFlight?.promise === promise) this.#enrichmentInFlight = undefined;
    });
    this.#enrichmentInFlight = {
      key: scope.key,
      generation,
      etag: expectedEtag,
      modelsJson: expectedModelsJson,
      promise,
    };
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
      this.#lastPiSpecFp = undefined;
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

    let result: Awaited<ReturnType<CloudClient["catalog"]>>;
    try {
      result = await this.#cloud.catalog(etag ? { etag } : {});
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
      const failed = (res: RelaySyncResult): RelaySyncResult => {
        this.#failures.set(res, cause);
        return res;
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
        this.#enrichmentInFlight = undefined;
        this.#lastPiSpecFp = undefined;
        this.#lastProjectedUrl = undefined;
        deleteStoredRelayCatalog(this.#home);
        try {
          this.#applyProjections([], { forcePi: true, forceMedia: true, notify: true, removedChatIds, cleared: true });
        } catch (projectionCause) {
          this.#log?.(
            `OhMyGame relay catalog clear projection failed: ${projectionCause instanceof Error ? projectionCause.message : String(projectionCause)}`,
          );
          const prepared = this.#catalog.prepareGroupReplacement(OHMYGAME_MEDIA_GROUP, []);
          this.#catalog.commitGroupReplacement(prepared);
          this.#onTopologyChanged?.({ removedChatIds, cleared: true });
          this.#publish?.("relay.catalog.changed", { total: 0 });
        } finally {
          this.#lastPiSpecFp = undefined;
          this.#lastProjectedUrl = undefined;
        }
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

    try {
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
        // Guard against a concurrent 200 advancing `#snapshot` to a different (or absent) ETag while this 304 was in flight.
        if (!current || (etag !== undefined && current.etag !== etag)) {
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
        const builtinIndex = this.#builtinIndex ?? (await this.#ensureBuiltinIndex());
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
        if (!latest || (etag !== undefined && latest.etag !== etag)) {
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
        const syncedAt = Date.now();
        const updated: StoredRelayCatalog = {
          ...latest,
          syncedAt,
          ...(result.etag ? { etag: result.etag } : {}),
        };
        writeStoredRelayCatalog(this.#home, updated);
        this.#commitSeq = seq;
        this.#snapshot = updated;
        this.#syncStatus = "not_modified";

        const engineUrl = this.#engineUrl();
        const urlChanged = Boolean(engineUrl && this.#lastProjectedUrl !== engineUrl);
        const piProjection = engineUrl ? this.#computePiSpec(updated.models, engineUrl, builtinIndex, updated.enrichment) : undefined;
        const piSpecChanged = Boolean(piProjection && piProjection.fp !== this.#lastPiSpecFp);
        const topologyPending = topologyFingerprint(updated.models) !== this.#lastTopologyFp;
        if (urlChanged || piSpecChanged) {
          this.#applyProjections(updated.models, {
            forcePi: true,
            forceMedia: urlChanged || topologyPending,
            notify: piSpecChanged && !urlChanged,
            builtinIndex,
            enrichment: updated.enrichment,
            ...(piProjection ? { precomputedPiSpec: piProjection.spec } : {}),
            revision: updated.catalogRevision,
            healthRevision: updated.healthRevision,
          });
        }

        // Kick off optional models.dev enrichment in the background so 304 never blocks on external network timeouts.
        const missingForModelsDev = this.#missingModelsDevIds(updated.models, builtinIndex, updated.enrichment);
        if (missingForModelsDev.length > 0) {
          this.#scheduleModelsDevEnrichment(scope, generation, updated, builtinIndex, missingForModelsDev);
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
          total: (this.#hydrateFromDisk()?.models ?? prior?.models ?? []).filter((m) => m.entitled).length,
        };
      }
      // Local persistence or Pi projection error: NEVER wipe persisted relay-catalog.json or entitlements!
      const errorMessage = cause instanceof Error ? cause.message : String(cause);
      const current = this.#hydrateFromDisk() ?? prior;
      this.#syncStatus = current ? "stale" : "failed";
      this.#log?.(`OhMyGame relay catalog local projection failed: ${errorMessage}`);
      const res: RelaySyncResult = {
        status: current ? "stale" : "failed",
        ...(current?.catalogRevision ? { revision: current.catalogRevision } : {}),
        ...(current?.healthRevision ? { healthRevision: current.healthRevision } : {}),
        ...(current?.syncedAt ? { syncedAt: current.syncedAt } : {}),
        added: [],
        removed: [],
        updated: [],
        total: current?.models.filter((m) => m.entitled).length ?? 0,
        error: errorMessage,
      };
      this.#failures.set(res, cause);
      return res;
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

    const nextChatIds = new Set(entitledChatModels(nextModels).map((m) => m.id));

    // Preload local zero-network Pi built-in model index before committing so projection stays synchronous and race-free.
    const builtinIndex = await this.#ensureBuiltinIndex();

    // Only query models.dev for chat models missing both local Pi metadata and any already-persisted enrichment.
    const missingForModelsDev = this.#missingModelsDevIds(nextModels, builtinIndex, this.#snapshot?.enrichment);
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

    writeStoredRelayCatalog(this.#home, finalSnapshot);
    this.#commitSeq = seq;
    this.#snapshot = finalSnapshot;
    this.#syncStatus = "fresh";

    const engineUrl = this.#engineUrl();
    const piProjection = engineUrl ? this.#computePiSpec(nextModels, engineUrl, builtinIndex, enrichment) : undefined;
    const piSpecChanged = Boolean(piProjection && piProjection.fp !== this.#lastPiSpecFp);
    const urlChanged = Boolean(engineUrl && this.#lastProjectedUrl !== engineUrl);

    this.#applyProjections(nextModels, {
      forcePi: topologyChanged || piSpecChanged || urlChanged,
      forceMedia: topologyChanged || this.#lastProjectedUrl === undefined,
      notify: topologyChanged || piSpecChanged,
      healthChanged,
      builtinIndex,
      enrichment,
      ...(piProjection ? { precomputedPiSpec: piProjection.spec } : {}),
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
      this.#lastPiSpecFp = JSON.stringify(piSpec ?? null);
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
    this.#enrichmentInFlight = undefined;
    this.#snapshot = undefined;
    this.#syncStatus = "idle";
    this.#lastTopologyFp = "";
    this.#lastHealthFp = "";
    this.#lastPiSpecFp = undefined;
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
