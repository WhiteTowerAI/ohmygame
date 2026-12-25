// Single persisted disk SSOT for OhMyGame's relay model catalog: `<OMG_HOME>/relay-catalog.json`.
// Written atomically via `core/stored.ts`. Pi's `models.json` is strictly a derived projection and is
// never read back as a source of truth.
import { rmSync } from "node:fs";
import path from "node:path";
import type { RelayModel, RelayModelCapabilities, RelayModelHealth, RelayModelPricing } from "@omg/protocol";
import { readStored, writeStored } from "../core/stored.ts";
import { cleanModelConfig, type CustomModelConfig } from "../providers/custom.ts";

const RELAY_CATALOG_FILE = "relay-catalog.json";

export interface StoredRelayCatalog {
  version: 2;
  cloud: string;
  user: string;
  etag?: string;
  catalogRevision?: string;
  healthRevision?: string;
  entitlementRevision?: number;
  currentPlanKey?: string | null;
  syncedAt: number;
  models: RelayModel[];
  /** Optional persisted models.dev capability enrichment keyed by model ID (kept separate from raw Relay capabilities). */
  enrichment?: Record<string, CustomModelConfig>;
}

function cleanStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function cleanNumberArray(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const nums = value.filter((item): item is number => typeof item === "number" && Number.isFinite(item) && item > 0);
  return nums.length ? nums : undefined;
}

function parseHealth(value: unknown): RelayModelHealth {
  if (value === "degraded" || value === "unavailable") return value;
  return "operational";
}

function parseCapabilities(raw: unknown): RelayModelCapabilities {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const value = raw as Record<string, unknown>;
  const aspectRatios = cleanStringArray(value.aspect_ratios);
  const resolutions = cleanStringArray(value.resolutions);
  const durations = cleanNumberArray(value.durations);
  const formats = cleanStringArray(value.formats).filter((format) => ["wav", "mp3", "ogg"].includes(format));
  return {
    ...(typeof value.context_length === "number" && Number.isFinite(value.context_length) && value.context_length > 0 ? { context_length: value.context_length } : {}),
    ...(typeof value.max_output_tokens === "number" && Number.isFinite(value.max_output_tokens) && value.max_output_tokens > 0 ? { max_output_tokens: value.max_output_tokens } : {}),
    ...(typeof value.vision === "boolean" ? { vision: value.vision } : {}),
    ...(typeof value.tools === "boolean" ? { tools: value.tools } : {}),
    ...(typeof value.reasoning === "boolean" ? { reasoning: value.reasoning } : {}),
    ...(aspectRatios.length ? { aspect_ratios: aspectRatios } : {}),
    ...(resolutions.length ? { resolutions } : {}),
    ...(durations ? { durations } : {}),
    ...(Array.isArray(value.formats) ? { formats } : {}),
    ...(Array.isArray(value.voices) ? { voices: cleanStringArray(value.voices) } : {}),
    ...(typeof value.voice_required === "boolean" ? { voice_required: value.voice_required } : {}),
    ...(typeof value.max_reference_images === "number" && Number.isSafeInteger(value.max_reference_images) && value.max_reference_images >= 0 ? { max_reference_images: value.max_reference_images } : {}),
  };
}

function parsePricing(raw: unknown): RelayModelPricing | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  return {
    ...(typeof value.quota_type === "number" ? { quota_type: value.quota_type } : {}),
    ...(typeof value.billing_mode === "string" ? { billing_mode: value.billing_mode } : {}),
    ...(typeof value.input_per_million_usd === "number" ? { input_per_million_usd: value.input_per_million_usd } : {}),
    ...(typeof value.output_per_million_usd === "number" ? { output_per_million_usd: value.output_per_million_usd } : {}),
    ...(typeof value.cache_read_per_million_usd === "number" ? { cache_read_per_million_usd: value.cache_read_per_million_usd } : {}),
    ...(typeof value.cache_write_per_million_usd === "number" ? { cache_write_per_million_usd: value.cache_write_per_million_usd } : {}),
    ...(typeof value.per_request_usd === "number" ? { per_request_usd: value.per_request_usd } : {}),
    ...(typeof value.per_minute_usd === "number" && Number.isFinite(value.per_minute_usd) && value.per_minute_usd >= 0 ? { per_minute_usd: value.per_minute_usd } : {}),
    ...(typeof value.credits_per_request === "number" ? { credits_per_request: value.credits_per_request } : {}),
    ...(Array.isArray(value.tiers) ? { tiers: value.tiers } : {}),
  };
}

export function normalizeRelayModel(raw: unknown): RelayModel | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  // Older Cloud deployments and persisted catalogs can still list the retired shared provider.
  if (!id || id.startsWith("cloud-hyper3d/")) return undefined;
  const rawModalities = record.modalities && typeof record.modalities === "object" && !Array.isArray(record.modalities)
    ? (record.modalities as Record<string, unknown>)
    : undefined;
  const endpoints = cleanStringArray(record.endpoints);
  const inputModalities = cleanStringArray(rawModalities?.input);
  const billingType = record.billing_type === "free_daily_credits" ? "free_daily_credits" : "plan_quota";
  const pricing = parsePricing(record.pricing);
  return {
    id,
    name: typeof record.name === "string" && record.name.trim() ? record.name.trim() : id,
    vendor: typeof record.vendor === "string" && record.vendor.trim() ? record.vendor.trim() : "OhMyGame",
    ...(typeof record.description === "string" && record.description.trim() ? { description: record.description.trim() } : {}),
    tags: cleanStringArray(record.tags),
    modalities: {
      input: inputModalities.length ? inputModalities : ["text"],
      // A route filtered out by the current plan can explicitly have no output.
      output: Array.isArray(rawModalities?.output) ? cleanStringArray(rawModalities.output) : ["text"],
    },
    endpoints,
    capabilities: parseCapabilities(record.capabilities),
    billing_type: billingType,
    routable: record.routable !== false,
    health: parseHealth(record.health),
    ...(pricing ? { pricing } : {}),
    entitled: record.entitled !== false,
    active_multiplier:
      typeof record.active_multiplier === "number" && Number.isFinite(record.active_multiplier)
        ? record.active_multiplier
        : null,
    upgrade_plans: cleanStringArray(record.upgrade_plans),
  };
}

function parseEnrichment(raw: unknown, allowedIds: ReadonlySet<string>): Record<string, CustomModelConfig> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries: [string, CustomModelConfig][] = [];
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!allowedIds.has(id)) continue;
    const cleaned = cleanModelConfig(value);
    if (cleaned) entries.push([id, cleaned]);
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function readStoredRelayCatalog(home: string): StoredRelayCatalog | undefined {
  return readStored<StoredRelayCatalog | undefined>(path.join(home, RELAY_CATALOG_FILE), undefined, (document) => {
    if (document.version !== 2 || !Array.isArray(document.models)) return undefined;
    if (typeof document.cloud !== "string" || !document.cloud) return undefined;
    if (typeof document.user !== "string" || !document.user) return undefined;
    if (typeof document.syncedAt !== "number" || !Number.isFinite(document.syncedAt)) return undefined;
    const seen = new Set<string>();
    const models: RelayModel[] = [];
    for (const item of document.models as unknown[]) {
      const normalized = normalizeRelayModel(item);
      if (!normalized || seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      models.push(normalized);
    }
    const enrichment = parseEnrichment(document.enrichment, seen);
    return {
      version: 2,
      cloud: document.cloud,
      user: document.user,
      ...(typeof document.etag === "string" && document.etag ? { etag: document.etag } : {}),
      ...(typeof document.catalogRevision === "string" && document.catalogRevision ? { catalogRevision: document.catalogRevision } : {}),
      ...(typeof document.healthRevision === "string" && document.healthRevision ? { healthRevision: document.healthRevision } : {}),
      ...(typeof document.entitlementRevision === "number" && Number.isFinite(document.entitlementRevision) ? { entitlementRevision: document.entitlementRevision } : {}),
      ...(typeof document.currentPlanKey === "string" || document.currentPlanKey === null ? { currentPlanKey: document.currentPlanKey } : {}),
      syncedAt: document.syncedAt,
      models,
      ...(enrichment ? { enrichment } : {}),
    };
  }).value;
}

export function writeStoredRelayCatalog(home: string, snapshot: StoredRelayCatalog): void {
  const allowed = new Set(snapshot.models.map((m) => m.id));
  const enrichment = parseEnrichment(snapshot.enrichment, allowed);
  const { enrichment: _ignored, ...rest } = snapshot;
  writeStored(path.join(home, RELAY_CATALOG_FILE), { ...rest, ...(enrichment ? { enrichment } : {}) }, 0o600);
}

export function deleteStoredRelayCatalog(home: string): void {
  rmSync(path.join(home, RELAY_CATALOG_FILE), { force: true });
}
