// Shared pure projection, provider grouping, and multi-word filtering for media model pickers
// (Canvas media nodes, Canvas header default models, Project Settings › Models, and Settings › Providers).
import { mediaModelName, providerLabel } from "../providers/vendor.ts";

/** Show search once a media picker has more than 6 models so small lists stay compact and large dynamic lists filter immediately. */
export const MEDIA_PICKER_SEARCH_MIN = 7;

export interface MediaModelSource {
  /** Canonical catalog name (`<provider>/<id>`). */
  name: string;
  label?: string;
  /** Optional per-model secondary label from `properties.model.anyOf[].description`. */
  detail?: string;
}

export interface MediaModelRelayMeta {
  billing_type?: string;
  active_multiplier?: number | null;
  health?: string;
  routable?: boolean;
}

export interface MediaModelOption {
  /** Canonical `<provider>/<id>` catalog name and selection key. */
  name: string;
  /** Provider/plugin slug (prefix before `/`). */
  provider: string;
  /** Human-readable provider or plugin title. */
  providerTitle: string;
  /** Bare model id (suffix after `<provider>/`). */
  id: string;
  /** Primary display name shown on the row. */
  title: string;
  /** Optional quiet secondary line (model detail, disambiguating raw id, or billing multiplier). */
  meta?: string;
  /** Exception-only health tone (`danger` = unavailable, `warning` = degraded). */
  healthTone?: "danger" | "warning";
  /** Full hover tooltip carrying complete title, detail, and raw id when distinct. */
  tooltip: string;
  /** Pre-lowercased multi-field search haystack. */
  searchText: string;
}

export interface MediaModelGroup {
  provider: string;
  title: string;
  models: MediaModelOption[];
}

export interface BuildMediaModelOptionsParams {
  providerNames?: ReadonlyMap<string, string>;
  plugins?: ReadonlyMap<string, { title: string }>;
  relayMeta?: (catalogName: string, bareId: string) => MediaModelRelayMeta | undefined;
  freeDailyLabel?: string;
}

/** Resolves a media provider's display title: explicit custom name, built-in vendor label, installed plugin title, then raw id. */
export function resolveMediaProviderTitle(
  provider: string,
  providerNames?: ReadonlyMap<string, string>,
  plugins?: ReadonlyMap<string, { title: string }>,
): string {
  const custom = providerNames?.get(provider)?.trim();
  if (custom) return custom;
  const known = providerLabel(provider);
  if (known !== provider) return known;
  const pluginTitle = plugins?.get(provider)?.title?.trim();
  if (pluginTitle) return pluginTitle;
  return known;
}

/** Projects listed media models into normalized picker options with O(n) duplicate-title disambiguation. */
export function buildMediaModelOptions(
  models: readonly MediaModelSource[],
  params: BuildMediaModelOptionsParams = {},
): MediaModelOption[] {
  const prepared = models.map((model) => {
    const slash = model.name.indexOf("/");
    const provider = slash > 0 ? model.name.slice(0, slash) : model.name;
    const id = slash > 0 ? model.name.slice(slash + 1) : model.name;
    const title = mediaModelName(model);
    const detail = model.detail?.trim() || undefined;
    return { model, provider, id, title, detail };
  });

  // Count duplicate titles within each provider in O(n) so identical labels show their raw id as a quiet disambiguator.
  const titleCounts = new Map<string, number>();
  for (const item of prepared) {
    const key = `${item.provider}\0${item.title}`;
    titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1);
  }

  return prepared.map(({ model, provider, id, title, detail }) => {
    const providerTitle = resolveMediaProviderTitle(provider, params.providerNames, params.plugins);
    const duplicate = (titleCounts.get(`${provider}\0${title}`) ?? 0) > 1;
    const relay = provider === "ohmygame" ? params.relayMeta?.(model.name, id) : undefined;
    const metaParts: string[] = [];
    if (detail) metaParts.push(detail);
    if (duplicate && id !== title && id !== detail) metaParts.push(id);
    if (relay) {
      if (relay.billing_type === "free_daily_credits" && params.freeDailyLabel) {
        metaParts.push(params.freeDailyLabel);
      } else if (relay.active_multiplier !== null && relay.active_multiplier !== undefined && relay.active_multiplier !== 1) {
        metaParts.push(`${relay.active_multiplier}×`);
      }
    }
    const healthTone: MediaModelOption["healthTone"] = relay
      ? relay.health === "unavailable" || relay.routable === false
        ? "danger"
        : relay.health === "degraded"
          ? "warning"
          : undefined
      : undefined;
    const tooltipParts = [title];
    if (detail && !title.includes(detail)) tooltipParts.push(detail);
    if (id !== title && id !== detail) tooltipParts.push(id);
    const meta = metaParts.length ? metaParts.join(" · ") : undefined;
    return {
      name: model.name,
      provider,
      providerTitle,
      id,
      title,
      ...(meta ? { meta } : {}),
      ...(healthTone ? { healthTone } : {}),
      tooltip: tooltipParts.join(" · "),
      searchText: `${title} ${detail ?? ""} ${id} ${model.name} ${providerTitle}`.toLowerCase(),
    };
  });
}

/** Groups media model options by provider while preserving deterministic catalog order. */
export function groupMediaModelOptions(options: readonly MediaModelOption[]): MediaModelGroup[] {
  const groups = new Map<string, MediaModelGroup>();
  for (const option of options) {
    const existing = groups.get(option.provider);
    if (existing) existing.models.push(option);
    else groups.set(option.provider, { provider: option.provider, title: option.providerTitle, models: [option] });
  }
  return [...groups.values()];
}

/** Multi-word case-insensitive filter across title, detail, raw id, and provider title. */
export function filterMediaModelOptions(
  options: readonly MediaModelOption[],
  query: string,
  providerFilter?: string,
): MediaModelOption[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length) {
    return options.filter((option) => words.every((word) => option.searchText.includes(word)));
  }
  if (providerFilter) {
    return options.filter((option) => option.provider === providerFilter);
  }
  return [...options];
}

export const shouldShowMediaSearch = (modelCount: number): boolean => modelCount >= MEDIA_PICKER_SEARCH_MIN;

export const shouldShowMediaFilters = (groups: readonly MediaModelGroup[], modelCount: number): boolean =>
  groups.length > 1 && modelCount >= MEDIA_PICKER_SEARCH_MIN;
