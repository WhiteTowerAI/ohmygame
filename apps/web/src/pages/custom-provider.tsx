// Custom & relay provider UI flows: two-step Connect → Choose Models wizard, connection editor,
// Refresh Models picker modal (pick new models instead of blindly adding all), manual model adder,
// multi-usage model configuration dialog, and local Ollama / LM Studio presets.
import { type FormEvent, useId, useMemo, useState } from "react";
import type { ProviderAuthMethod, ProviderAuthMethodType } from "@omg/protocol";
import { engine } from "../engine.ts";
import { t, type Words, wordsIn } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { ExternalLink, Plus, Spinner, Trash2 } from "../icons.ts";
import { Alert, Button, Checkbox, Dialog, Field, IconButton, Input, SearchInput, Select, Switch, Tabs, Tooltip } from "../ui/index.ts";
import { displayModelName } from "../providers/icons.ts";
import { effortLabel } from "./model-picker.tsx";
import { failure } from "./settings-shared.tsx";

export const CUSTOM_LANGUAGE_APIS = [
  { value: "openai-completions", label: "OpenAI Chat Completions" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic Messages" },
  { value: "google-generative-ai", label: "Google Gemini" },
] as const;
export type CustomLanguageApi = (typeof CUSTOM_LANGUAGE_APIS)[number]["value"];

/** All APIs stored on a custom provider, including legacy `openai-images`. */
export const ALL_CUSTOM_APIS = [
  ...CUSTOM_LANGUAGE_APIS,
  { value: "openai-images", label: "OpenAI Images" },
] as const;
export type CustomApi = (typeof ALL_CUSTOM_APIS)[number]["value"];

const IMAGE_PROTOCOLS = [
  { value: "openai-images", label: () => t("settings.providerImageProtocols.openai") },
  { value: "gemini-generate-content", label: () => t("settings.providerImageProtocols.gemini") },
  { value: "openrouter-images", label: () => t("settings.providerImageProtocols.openrouter") },
  { value: "openai-chat-images", label: () => t("settings.providerImageProtocols.openaiChat") },
] as const;
export type CustomImageProtocol = (typeof IMAGE_PROTOCOLS)[number]["value"];

const VIDEO_PROTOCOLS = [
  { value: "openrouter-videos", label: () => t("settings.providerVideoProtocols.openrouter") },
  { value: "seedance", label: () => t("settings.providerVideoProtocols.seedance") },
] as const;
export type CustomVideoProtocol = (typeof VIDEO_PROTOCOLS)[number]["value"];

export type CustomAuthMode = "api_key" | "none";
export type CustomPresetId = "ollama" | "lmstudio";

export interface LocalProviderPreset {
  preset: CustomPresetId;
  name: string;
  url: string;
  api: CustomLanguageApi;
  auth: CustomAuthMode;
}

export const LOCAL_PROVIDER_PRESETS: Record<CustomPresetId, LocalProviderPreset> = {
  ollama: { preset: "ollama", name: "Ollama", url: "http://localhost:11434/v1", api: "openai-completions", auth: "none" },
  lmstudio: { preset: "lmstudio", name: "LM Studio", url: "http://localhost:1234/v1", api: "openai-completions", auth: "none" },
};

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevel = (typeof THINKING_LEVELS)[number];
const DEFAULT_THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high"];

const THINKING_FORMAT_OPTIONS = [
  { value: "auto", label: () => t("settings.providerModelThinkingFormatAuto") },
  { value: "openai", label: () => "OpenAI (reasoning_effort)" },
  { value: "openrouter", label: () => "OpenRouter (reasoning)" },
  { value: "deepseek", label: () => "DeepSeek (thinking)" },
  { value: "qwen", label: () => "Qwen (enable_thinking)" },
  { value: "qwen-chat-template", label: () => "Qwen Chat Template" },
  { value: "zai", label: () => "Z.AI (thinking)" },
  { value: "together", label: () => "Together (reasoning)" },
] as const;
type ThinkingFormatOption = (typeof THINKING_FORMAT_OPTIONS)[number]["value"];
type ThinkingFormat = Exclude<ThinkingFormatOption, "auto">;

const CONTEXT_PRESETS = [
  { value: 32_000, label: "32K" },
  { value: 64_000, label: "64K" },
  { value: 128_000, label: "128K" },
  { value: 200_000, label: "200K" },
  { value: 400_000, label: "400K" },
  { value: 1_000_000, label: "1M" },
] as const;

const OUTPUT_PRESETS = [
  { value: 4_096, label: "4K" },
  { value: 8_192, label: "8K" },
  { value: 16_384, label: "16K" },
  { value: 32_768, label: "32K" },
  { value: 65_536, label: "64K" },
] as const;

const REF_IMAGE_PRESETS = [
  { value: "0", label: "0" },
  { value: "1", label: "1" },
  { value: "4", label: "4" },
  { value: "8", label: "8" },
  { value: "14", label: "14" },
  { value: "16", label: "16" },
] as const;

export interface CustomImageUsage {
  protocol: CustomImageProtocol;
  baseUrl?: string;
  aspectRatios?: string[];
  resolutions?: string[];
  maxReferenceImages?: number;
}

export interface CustomVideoUsage {
  protocol: CustomVideoProtocol;
  baseUrl?: string;
  aspectRatios?: string[];
  resolutions?: string[];
  durations?: number[];
  maxReferenceImages?: number;
  referenceMode?: "frame" | "reference";
}

export interface CustomModelUsages {
  language?: true;
  image?: CustomImageUsage;
  video?: CustomVideoUsage;
}

export interface CustomModelConfig {
  name?: string;
  api?: CustomLanguageApi;
  baseUrl?: string;
  usages?: CustomModelUsages;
  reasoning?: boolean;
  thinkingLevels?: ThinkingLevel[];
  thinkingFormat?: ThinkingFormat;
  vision?: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

export interface CustomProviderSummary {
  id: string;
  title: string;
  displayName?: Words;
  icon?: string;
  kinds: ("language" | "image" | "video" | "3d" | "audio")[];
  keyUrl?: string;
  gateway?: true;
  set: boolean;
  keySet?: boolean;
  authType?: ProviderAuthMethodType;
  authMethods?: ProviderAuthMethod[];
  signedInLabel?: string;
  multiStepApiKey?: true;
  oauthOnly?: true;
  requiresBaseUrl?: true;
  enabled: boolean;
  baseUrl?: string;
  defaultBaseUrl?: string;
  canBaseUrl?: boolean;
  pi?: string;
  piApi?: CustomLanguageApi;
  extraModels?: { models: string[]; modelConfigs?: Record<string, CustomModelConfig> };
  plugin?: string;
  pluginKey?: string;
  dynamicModels?: true;
  custom?: {
    url: string;
    api: string;
    auth?: CustomAuthMode;
    preset?: CustomPresetId;
    models: string[];
    discoveredModels?: string[];
    modelConfigs?: Record<string, CustomModelConfig>;
  };
}

export const providerName = (provider: CustomProviderSummary) => provider.displayName ? wordsIn(provider.displayName) : provider.title;

export const ownsKey = (provider: CustomProviderSummary) => !provider.oauthOnly && !provider.multiStepApiKey && (!provider.plugin || Boolean(provider.pluginKey));

export function providerKeyLink(provider: CustomProviderSummary) {
  return provider.keyUrl ? (
    <a className="provider-key-link" href={provider.keyUrl} target="_blank" rel="noreferrer">
      {t("settings.providerGetKey", { name: providerName(provider) })} <ExternalLink size="xs" aria-hidden="true" />
    </a>
  ) : null;
}

type UsageKind = "language" | "image" | "video";
type PickerFilter = "all" | UsageKind | "unassigned";

const parseModelIds = (raw: string): string[] => [...new Set(raw.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean))];

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_048_576 && tokens % 1_048_576 === 0) return `${tokens / 1_048_576}M`;
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1000 && tokens % 1000 === 0) return `${tokens / 1000}K`;
  if (tokens >= 1024 && tokens % 1024 === 0) return `${tokens / 1024}K`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

/** Resolves effective usages for a model on a custom provider (matches engine's `effectiveUsages`). */
export function effectiveModelUsages(providerApi: string, config?: CustomModelConfig): CustomModelUsages {
  if (config?.usages !== undefined) return config.usages;
  return providerApi === "openai-images" ? { image: { protocol: "openai-images" } } : { language: true };
}

function modelUsageKinds(providerApi: string, config?: CustomModelConfig): UsageKind[] {
  const usages = effectiveModelUsages(providerApi, config);
  const kinds: UsageKind[] = [];
  if (usages.language) kinds.push("language");
  if (usages.image) kinds.push("image");
  if (usages.video) kinds.push("video");
  return kinds;
}

export function imageProtocolShortLabel(protocol: CustomImageProtocol): string {
  switch (protocol) {
    case "gemini-generate-content":
      return "Gemini";
    case "openrouter-images":
      return "OpenRouter";
    case "openai-chat-images":
      return "Chat";
    default:
      return "OpenAI Images";
  }
}

export function videoProtocolShortLabel(protocol: CustomVideoProtocol): string {
  return protocol === "seedance" ? "Seedance" : "OpenRouter";
}

function modelCaps(config?: CustomModelConfig): string[] {
  const caps: string[] = [];
  if (config?.reasoning) caps.push(t("settings.providerModelCapReasoning"));
  if (config?.vision) caps.push(t("settings.providerModelCapVision"));
  if (config?.contextWindow) caps.push(formatTokenCount(config.contextWindow));
  return caps;
}

function summarizeCategories(models: readonly string[], providerApi: string, configs: Record<string, CustomModelConfig>): string {
  let lang = 0;
  let image = 0;
  let video = 0;
  for (const id of models) {
    const kinds = modelUsageKinds(providerApi, configs[id]);
    if (kinds.includes("language")) lang++;
    if (kinds.includes("image")) image++;
    if (kinds.includes("video")) video++;
  }
  const parts = [
    lang ? `${t("settings.providerKinds.language")} ${lang}` : undefined,
    image ? `${t("settings.providerKinds.image")} ${image}` : undefined,
    video ? `${t("settings.providerKinds.video")} ${video}` : undefined,
  ].filter(Boolean);
  return parts.length ? `${t("settings.providerFoundCount", { count: models.length })} · ${parts.join(" · ")}` : t("settings.providerFoundCount", { count: models.length });
}

/** Shared model picker with automatic category tabs, search, usage & capability tags, and filtered select/clear. */
function ModelPickerList({
  models,
  providerApi,
  configs,
  selected,
  onChange,
  disabled,
  manualIds,
}: {
  models: readonly string[];
  providerApi: string;
  configs: Record<string, CustomModelConfig>;
  selected: ReadonlySet<string>;
  onChange: (next: Set<string>) => void;
  disabled?: boolean;
  manualIds?: ReadonlySet<string>;
}) {
  const [filter, setFilter] = useState<PickerFilter>("all");
  const [search, setSearch] = useState("");

  const classified = useMemo(() => {
    const items = models.map((id) => {
      const config = configs[id];
      const kinds = modelUsageKinds(providerApi, config);
      const label = config?.name?.trim() || displayModelName(id);
      return { id, config, kinds, usable: kinds.length > 0, label, manual: Boolean(manualIds?.has(id)) };
    });
    // Manually typed models first, then usable models alphabetically, then unassigned ("needs a use") at the bottom.
    items.sort((a, b) => {
      if (a.manual !== b.manual) return a.manual ? -1 : 1;
      if (a.usable !== b.usable) return a.usable ? -1 : 1;
      return a.label.localeCompare(b.label);
    });
    return items;
  }, [models, providerApi, configs, manualIds]);

  const counts = useMemo(() => {
    let language = 0;
    let image = 0;
    let video = 0;
    let unassigned = 0;
    for (const item of classified) {
      if (!item.usable) unassigned++;
      else {
        if (item.kinds.includes("language")) language++;
        if (item.kinds.includes("image")) image++;
        if (item.kinds.includes("video")) video++;
      }
    }
    return { all: classified.length, language, image, video, unassigned };
  }, [classified]);

  const activeCategories = [counts.language > 0, counts.image > 0, counts.video > 0, counts.unassigned > 0].filter(Boolean).length;
  const activeFilter: PickerFilter =
    filter !== "all" && counts[filter] === 0 ? "all" : filter;

  const tabs = useMemo(() => {
    const list: { value: PickerFilter; label: string; count?: number }[] = [{ value: "all", label: t("settings.providerFilter.all"), count: counts.all }];
    if (counts.language > 0) list.push({ value: "language", label: t("settings.providerKinds.language"), count: counts.language });
    if (counts.image > 0) list.push({ value: "image", label: t("settings.providerKinds.image"), count: counts.image });
    if (counts.video > 0) list.push({ value: "video", label: t("settings.providerKinds.video"), count: counts.video });
    if (counts.unassigned > 0) list.push({ value: "unassigned", label: t("settings.providerNeedsUse"), count: counts.unassigned });
    return list;
  }, [counts]);

  const needle = search.trim().toLowerCase();
  const visible = useMemo(
    () =>
      classified.filter((item) => {
        if (activeFilter === "unassigned" && item.usable) return false;
        if (activeFilter !== "all" && activeFilter !== "unassigned" && !item.kinds.includes(activeFilter)) return false;
        if (!needle) return true;
        return `${item.id} ${item.label}`.toLowerCase().includes(needle);
      }),
    [classified, activeFilter, needle],
  );

  const selectableVisible = visible.filter((item) => item.usable);
  const allVisibleSelected = selectableVisible.length > 0 && selectableVisible.every((item) => selected.has(item.id));
  const anyVisibleSelected = selectableVisible.some((item) => selected.has(item.id));

  const selectFiltered = () => {
    const next = new Set(selected);
    for (const item of selectableVisible) next.add(item.id);
    onChange(next);
  };

  const clearFiltered = () => {
    const next = new Set(selected);
    for (const item of selectableVisible) next.delete(item.id);
    onChange(next);
  };

  const toggleOne = (id: string, checked: boolean) => {
    const next = new Set(selected);
    if (checked) next.add(id);
    else next.delete(id);
    onChange(next);
  };

  return (
    <div className="provider-wizard-picker">
      {activeCategories > 1 ? (
        <Tabs variant="pills" label={t("settings.providerFilter.label")} tabs={tabs} value={activeFilter} onChange={setFilter} />
      ) : null}
      {models.length > 6 ? (
        <SearchInput size="sm" value={search} onChange={setSearch} placeholder={t("settings.providerSearchModels")} label={t("settings.providerSearchModels")} />
      ) : null}
      <div className="provider-fetch-bulk">
        <span>{t("settings.providerSelectedCount", { selected: selected.size, total: counts.all - counts.unassigned })}</span>
        <Button size="sm" variant="ghost" disabled={disabled || !selectableVisible.length || allVisibleSelected} onClick={selectFiltered}>
          {t("settings.providerSelectAll")}
        </Button>
        <Button size="sm" variant="ghost" disabled={disabled || !anyVisibleSelected} onClick={clearFiltered}>
          {t("settings.providerClearSelection")}
        </Button>
      </div>
      <div className="provider-wizard-list" role="group" aria-label={t("settings.providerModels")}>
        {visible.length === 0 ? (
          <p className="provider-wizard-empty">{t("settings.providerNoMatch")}</p>
        ) : (
          visible.map((item) => {
            const caps = item.usable ? modelCaps(item.config) : [];
            const showId = item.label !== item.id;
            const nonLangTags = item.kinds.filter((kind) => kind !== "language");
            const showLangTag = item.kinds.includes("language") && nonLangTags.length > 0;
            const usageBadges = [
              ...(showLangTag ? [t("settings.providerKinds.language")] : []),
              ...nonLangTags.map((kind) => t(`settings.providerKinds.${kind}`)),
            ];
            return (
              <div
                key={item.id}
                className={`provider-wizard-item${item.usable ? "" : " is-muted"}`}
                title={item.usable ? undefined : t("settings.providerNeedsUseHint")}
              >
                <Checkbox
                  checked={selected.has(item.id)}
                  disabled={disabled || !item.usable}
                  label={
                    <span className="provider-wizard-row">
                      <span className="provider-wizard-copy">
                        <strong className="provider-wizard-name">{item.label}</strong>
                        {showId ? <span className="provider-wizard-id plugins-mono">{item.id}</span> : null}
                      </span>
                      <span className="provider-wizard-tags">
                        {!item.usable ? (
                          <span className="provider-model-cap is-muted">{t("settings.providerNeedsUse")}</span>
                        ) : (
                          <>
                            {usageBadges.map((badge) => (
                              <span key={badge} className="provider-model-cap is-kind">
                                {badge}
                              </span>
                            ))}
                            {caps.map((cap) => (
                              <span key={cap} className="provider-model-cap">
                                {cap}
                              </span>
                            ))}
                          </>
                        )}
                      </span>
                    </span>
                  }
                  onChange={(checked) => toggleOne(item.id, checked)}
                />
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

/**
 * Two-step wizard for adding a custom or relay provider:
 * Step 1 ("connect"): Name, Base URL, default language protocol, auth mode & key → Connect fetches `/models`.
 * Step 2 ("models"): Full-height categorized model picker + manual ID input; unchecked models are saved hidden.
 */
export function CustomProviderDialog({
  initialPreset,
  existingNames = [],
  onClose,
  onSaved,
}: {
  initialPreset?: LocalProviderPreset;
  existingNames?: readonly string[];
  onClose: () => void;
  onSaved: (id: string) => Promise<void> | void;
}) {
  const formId = useId();
  const [step, setStep] = useState<"connect" | "models">("connect");
  const [name, setName] = useState(initialPreset?.name ?? "");
  const [url, setUrl] = useState(initialPreset?.url ?? "");
  const [api, setApi] = useState<CustomLanguageApi>(initialPreset?.api ?? "openai-completions");
  const [auth, setAuth] = useState<CustomAuthMode>(initialPreset?.auth ?? "api_key");
  const [key, setKey] = useState("");

  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [manualModels, setManualModels] = useState<string[]>([]);
  const [fetchedConfigs, setFetchedConfigs] = useState<Record<string, CustomModelConfig>>({});
  const [resolvedUrl, setResolvedUrl] = useState<string>();
  const [truncated, setTruncated] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [typedModel, setTypedModel] = useState("");

  const [fetching, setFetching] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();

  const existingLower = useMemo(() => new Set(existingNames.map((n) => n.trim().toLowerCase())), [existingNames]);
  const duplicateName = name.trim().length > 0 && existingLower.has(name.trim().toLowerCase());
  const validUrl = /^https?:\/\/\S+/.test(url.trim());
  const canConnect = Boolean(name.trim() && !duplicateName && validUrl && (auth === "none" || key.trim().length > 0));

  const allModels = useMemo(() => [...new Set([...manualModels, ...fetchedModels])], [manualModels, fetchedModels]);
  const manualSet = useMemo(() => new Set(manualModels), [manualModels]);
  const pendingTyped = typedModel.trim();
  const chosenCount = selected.size + (pendingTyped && !selected.has(pendingTyped) ? 1 : 0);

  const connect = async (event: FormEvent) => {
    event.preventDefault();
    if (!canConnect || fetching) return;
    setFetching(true);
    setDiscoveryError(undefined);
    setFailed(undefined);
    try {
      const result = (
        await engine.run("provider_fetch_models", {
          url: url.trim(),
          api,
          ...(auth === "api_key" && key.trim() ? { key: key.trim() } : {}),
        })
      ).data as {
        models: string[];
        modelConfigs?: Record<string, CustomModelConfig>;
        resolvedUrl?: string;
        truncated?: boolean;
      };
      const configs = result.modelConfigs ?? {};
      const usable = result.models.filter((id) => modelUsageKinds(api, configs[id]).length > 0);
      setFetchedModels(result.models);
      setFetchedConfigs(configs);
      setResolvedUrl(result.resolvedUrl);
      setTruncated(Boolean(result.truncated));
      // Keep any models the user already picked before going Back; otherwise auto-select small lists (<= 5 usable models).
      setSelected((prev) => {
        const kept = [...prev].filter((id) => result.models.includes(id) || manualModels.includes(id));
        if (kept.length) return new Set(kept);
        return new Set(usable.length <= 5 ? usable : []);
      });
      setStep("models");
    } catch (cause) {
      setDiscoveryError(failure(cause));
    } finally {
      setFetching(false);
    }
  };

  const enterManually = () => {
    setDiscoveryError(undefined);
    setFailed(undefined);
    setFetchedModels([]);
    setFetchedConfigs({});
    setResolvedUrl(undefined);
    setTruncated(false);
    setStep("models");
  };

  const addTyped = () => {
    const ids = parseModelIds(typedModel);
    if (!ids.length) return;
    setManualModels((prev) => [...new Set([...ids, ...prev])]);
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
    setTypedModel("");
    setFailed(undefined);
  };

  const finish = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const extra = parseModelIds(typedModel);
    const finalModels = [...new Set([...extra, ...allModels])];
    const finalSelected = new Set([...selected, ...extra]);
    if (!finalModels.length) {
      setFailed(t("settings.providerModelsRequired"));
      return;
    }
    const hiddenModels = finalModels.filter((id) => !finalSelected.has(id));
    const discoveredSet = new Set(fetchedModels);
    const discoveredModels = finalModels.filter((id) => discoveredSet.has(id));
    const pickedConfigs = Object.fromEntries(
      finalModels.flatMap((id) => (Object.hasOwn(fetchedConfigs, id) ? [[id, fetchedConfigs[id]!]] : [])),
    );
    setBusy(true);
    setFailed(undefined);
    try {
      const result = (
        await engine.run("provider_add", {
          name: name.trim(),
          url: resolvedUrl ?? url.trim(),
          api,
          auth,
          ...(initialPreset ? { preset: initialPreset.preset } : {}),
          ...(auth === "api_key" && key.trim() ? { key: key.trim() } : {}),
          models: finalModels,
          ...(hiddenModels.length ? { hiddenModels } : {}),
          ...(discoveredModels.length ? { discoveredModels } : {}),
          ...(Object.keys(pickedConfigs).length ? { modelConfigs: pickedConfigs } : {}),
          allowOverwrite: false,
        })
      ).data as { id: string };
      await onSaved(result.id);
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };

  const choosing = step === "models";
  const title = choosing
    ? t("settings.providerChooseModels", { name: name.trim() })
    : initialPreset
      ? t("settings.providerConnectName", { name: initialPreset.name })
      : t("settings.providerCustomTitle");
  const description = choosing
    ? allModels.length
      ? summarizeCategories(allModels, api, fetchedConfigs)
      : t("settings.providerNothingListed")
    : initialPreset
      ? undefined
      : t("settings.providerCustomHint");
  const submitLabel = busy
    ? t("common.saving")
    : choosing
      ? chosenCount > 0
        ? t("settings.providerAddSelectedModels", { count: chosenCount })
        : t("settings.providerCustomAdd")
      : fetching
        ? t("settings.providerConnecting")
        : t("settings.providerConnect");

  return (
    <Dialog
      open
      size="md"
      title={title}
      description={description}
      onClose={() => (busy || fetching ? undefined : onClose())}
      footer={
        <>
          <Button variant="ghost" disabled={busy || fetching} onClick={choosing ? () => { setStep("connect"); setFailed(undefined); } : onClose}>
            {choosing ? t("onboarding.back") : t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            disabled={busy || fetching || (choosing ? allModels.length === 0 && !pendingTyped : !canConnect)}
            icon={busy || fetching ? <Spinner size="sm" /> : undefined}
          >
            {submitLabel}
          </Button>
        </>
      }
    >
      <form id={formId} className="provider-key-form" onSubmit={(event) => void (choosing ? finish(event) : connect(event))}>
        {!choosing ? (
          <>
            <ConnectionFields
              name={name}
              url={url}
              api={api}
              apiOptions={CUSTOM_LANGUAGE_APIS}
              auth={auth}
              keyValue={key}
              keyPlaceholder={t("plugins.keyPlaceholder")}
              duplicateName={duplicateName}
              disabled={fetching}
              autoFocusName
              onNameChange={(next) => {
                setName(next);
                setFailed(undefined);
              }}
              onUrlChange={(next) => {
                setUrl(next);
                setDiscoveryError(undefined);
              }}
              onApiChange={(next) => {
                setApi(next);
                setDiscoveryError(undefined);
              }}
              onAuthChange={(next) => {
                setAuth(next);
                setDiscoveryError(undefined);
              }}
              onKeyChange={(next) => {
                setKey(next);
                setDiscoveryError(undefined);
              }}
            />
            {discoveryError ? (
              <div className="provider-connect-error">
                <Alert tone="danger" title={discoveryError} />
                <Button size="sm" variant="secondary" disabled={fetching} onClick={enterManually}>
                  {t("settings.providerEnterModelsManually")}
                </Button>
              </div>
            ) : null}
          </>
        ) : (
          <div className="provider-wizard-step2">
            {resolvedUrl ? (
              <p className="provider-wizard-note" role="status">
                {t("settings.providerResolvedUrl", { url: resolvedUrl })}
              </p>
            ) : null}
            {truncated ? (
              <p className="provider-wizard-note" role="status">
                {t("settings.providerFetchedFirst", { count: fetchedModels.length })}
              </p>
            ) : null}
            {allModels.length > 0 ? (
              <ModelPickerList
                models={allModels}
                providerApi={api}
                configs={fetchedConfigs}
                selected={selected}
                onChange={setSelected}
                disabled={busy}
                manualIds={manualSet}
              />
            ) : null}
            <div className="provider-fetch-extra">
              <Input
                size="sm"
                data-modal-initial-focus={allModels.length === 0 ? "" : undefined}
                value={typedModel}
                onChange={(event) => {
                  setTypedModel(event.target.value);
                  setFailed(undefined);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !isComposing(event)) {
                    event.preventDefault();
                    addTyped();
                  }
                }}
                placeholder={allModels.length ? t("settings.providerTypeUnlisted") : initialPreset?.preset === "ollama" ? "qwen3:8b" : t("settings.providerAddModelPlaceholder")}
                spellCheck={false}
                disabled={busy}
              />
              <Button size="sm" variant="secondary" icon={<Plus size="sm" />} disabled={busy || !pendingTyped} onClick={addTyped}>
                {t("settings.providerCustomAdd")}
              </Button>
            </div>
            {failed ? <Alert tone="danger" title={failed} /> : null}
          </div>
        )}
      </form>
    </Dialog>
  );
}

/** Shared connection fields for Step 1 of Add Custom Provider and Edit Connection dialogs. */
function ConnectionFields<T extends CustomApi>({
  name,
  url,
  api,
  apiOptions,
  auth,
  keyValue,
  keyPlaceholder,
  duplicateName,
  disabled,
  autoFocusName,
  onNameChange,
  onUrlChange,
  onApiChange,
  onAuthChange,
  onKeyChange,
}: {
  name: string;
  url: string;
  api: T;
  apiOptions: readonly { value: T; label: string }[];
  auth: CustomAuthMode;
  keyValue: string;
  keyPlaceholder: string;
  duplicateName: boolean;
  disabled: boolean;
  autoFocusName?: boolean;
  onNameChange: (value: string) => void;
  onUrlChange: (value: string) => void;
  onApiChange: (value: T) => void;
  onAuthChange: (value: CustomAuthMode) => void;
  onKeyChange: (value: string) => void;
}) {
  return (
    <>
      <Field label={t("settings.providerName")} error={duplicateName ? t("settings.providerNameTaken") : undefined}>
        {(field) => (
          <Input
            {...field}
            data-modal-initial-focus={autoFocusName ? "" : undefined}
            value={name}
            onChange={(event) => onNameChange(event.target.value)}
            placeholder={t("settings.providerNamePlaceholder")}
            disabled={disabled}
          />
        )}
      </Field>
      <Field label={t("settings.providerBaseUrl")} hint={t("settings.providerUrlHint")}>
        {(field) => (
          <Input
            {...field}
            value={url}
            onChange={(event) => onUrlChange(event.target.value)}
            placeholder="https://api.example.com/v1"
            spellCheck={false}
            disabled={disabled}
          />
        )}
      </Field>
      <div className="provider-form-row">
        <Field label={t("settings.providerDefaultProtocol")}>
          {(field) => <Select id={field.id} label={t("settings.providerDefaultProtocol")} value={api} options={apiOptions} onChange={onApiChange} disabled={disabled} />}
        </Field>
        <Field label={t("settings.providerAuth")}>
          {(field) => (
            <Select<CustomAuthMode>
              id={field.id}
              label={t("settings.providerAuth")}
              value={auth}
              options={[
                { value: "api_key", label: t("settings.providerApiKey") },
                { value: "none", label: t("settings.providerNoKey") },
              ]}
              onChange={onAuthChange}
              disabled={disabled}
            />
          )}
        </Field>
      </div>
      {auth === "api_key" ? (
        <Field label={t("settings.providerApiKey")}>
          {(field) => (
            <Input
              {...field}
              type="password"
              value={keyValue}
              onChange={(event) => onKeyChange(event.target.value)}
              placeholder={keyPlaceholder}
              autoComplete="off"
              spellCheck={false}
              disabled={disabled}
            />
          )}
        </Field>
      ) : null}
    </>
  );
}

/** Edit connection fields only (name, Base URL, default protocol, authentication/key) for an existing custom provider. */
export function EditCustomConnectionDialog({
  provider,
  existingNames = [],
  onClose,
  onSaved,
}: {
  provider: CustomProviderSummary;
  existingNames?: readonly string[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const custom = provider.custom!;
  const formId = useId();
  const [name, setName] = useState(provider.title);
  const [url, setUrl] = useState(custom.url);
  const [api, setApi] = useState<CustomApi>(custom.api as CustomApi);
  const [auth, setAuth] = useState<CustomAuthMode>(custom.auth ?? (provider.set ? "api_key" : "none"));
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();

  const otherNames = useMemo(
    () => new Set(existingNames.filter((n) => n.trim().toLowerCase() !== provider.title.trim().toLowerCase()).map((n) => n.trim().toLowerCase())),
    [existingNames, provider.title],
  );
  const duplicateName = name.trim().length > 0 && otherNames.has(name.trim().toLowerCase());
  const validUrl = /^https?:\/\/\S+/.test(url.trim());
  const needsNewKey = auth === "api_key" && !provider.set && !key.trim();
  const ready = Boolean(name.trim() && !duplicateName && validUrl && !needsNewKey);
  const apiOptions = custom.api === "openai-images" ? ALL_CUSTOM_APIS : CUSTOM_LANGUAGE_APIS;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setFailed(undefined);
    try {
      await engine.run("provider_update", {
        provider: provider.id,
        name: name.trim(),
        url: url.trim(),
        api,
        auth,
        ...(auth === "api_key" && key.trim() ? { key: key.trim() } : {}),
      });
      await onSaved();
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      size="md"
      title={t("settings.providerEditTitle")}
      onClose={() => (busy ? undefined : onClose())}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form={formId} disabled={busy || !ready}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form id={formId} className="provider-key-form" onSubmit={(event) => void submit(event)}>
        {failed ? <Alert tone="danger" title={failed} /> : null}
        <ConnectionFields
          name={name}
          url={url}
          api={api}
          apiOptions={apiOptions}
          auth={auth}
          keyValue={key}
          keyPlaceholder={provider.set ? t("settings.providerKeepKey") : t("plugins.keyPlaceholder")}
          duplicateName={duplicateName}
          disabled={busy}
          onNameChange={setName}
          onUrlChange={setUrl}
          onApiChange={setApi}
          onAuthChange={setAuth}
          onKeyChange={setKey}
        />
      </form>
    </Dialog>
  );
}

/** Interactive modal shown after clicking Refresh on a custom provider: pick which newly discovered models to add (and optionally prune delisted ones). */
export function RefreshCustomModelsDialog({
  provider,
  newModels,
  delistedModels,
  fetchedConfigs,
  onClose,
  onApplied,
}: {
  provider: CustomProviderSummary;
  newModels: readonly string[];
  delistedModels: readonly string[];
  fetchedConfigs: Record<string, CustomModelConfig>;
  onClose: () => void;
  onApplied: (summary: { added: number; removed: number }) => Promise<void>;
}) {
  const custom = provider.custom!;
  const formId = useId();
  const [selected, setSelected] = useState<Set<string>>(() => {
    const usable = newModels.filter((id) => modelUsageKinds(custom.api, fetchedConfigs[id]).length > 0);
    return new Set(usable.length <= 5 ? usable : []);
  });
  const [pruneDelisted, setPruneDelisted] = useState(delistedModels.length > 0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();

  const delistedSet = useMemo(() => new Set(delistedModels), [delistedModels]);
  const removeCount = pruneDelisted ? delistedModels.length : 0;
  const canApply = selected.size > 0 || removeCount > 0;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canApply || busy) return;
    setBusy(true);
    setFailed(undefined);
    try {
      const keptExisting = pruneDelisted ? custom.models.filter((id) => !delistedSet.has(id)) : custom.models;
      const toAdd = newModels.filter((id) => selected.has(id));
      const nextModels = [...keptExisting, ...toAdd];
      if (!nextModels.length) {
        setFailed(t("settings.providerModelsRequired"));
        setBusy(false);
        return;
      }
      // Preserve manual provenance and keep discovery ownership on delisted models the user chose not to prune.
      const nextDiscovered = [...(custom.discoveredModels ?? []), ...toAdd].filter((id) => nextModels.includes(id));
      const addedConfigs = Object.fromEntries(toAdd.flatMap((id) => (Object.hasOwn(fetchedConfigs, id) ? [[id, fetchedConfigs[id]!]] : [])));
      await engine.run("provider_update", {
        provider: provider.id,
        models: nextModels,
        discoveredModels: [...new Set(nextDiscovered)],
        ...(Object.keys(addedConfigs).length ? { modelConfigs: addedConfigs } : {}),
      });
      await onApplied({ added: toAdd.length, removed: removeCount });
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };

  const description = newModels.length
    ? summarizeCategories(newModels, custom.api, fetchedConfigs)
    : t("settings.providerDelistedSummary", { count: delistedModels.length });

  const submitLabel = busy
    ? t("common.saving")
    : selected.size > 0 && removeCount > 0
      ? t("settings.providerApplyChanges")
      : selected.size > 0
        ? t("settings.providerAddSelectedModels", { count: selected.size })
        : t("settings.providerRemoveDelistedAction", { count: removeCount });

  return (
    <Dialog
      open
      size="md"
      title={t("settings.providerRefreshTitle", { name: provider.title })}
      description={description}
      onClose={() => (busy ? undefined : onClose())}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form={formId} disabled={busy || !canApply}>
            {submitLabel}
          </Button>
        </>
      }
    >
      <form id={formId} className="provider-key-form" onSubmit={(event) => void submit(event)}>
        {failed ? <Alert tone="danger" title={failed} /> : null}
        {newModels.length > 0 ? (
          <ModelPickerList
            models={newModels}
            providerApi={custom.api}
            configs={fetchedConfigs}
            selected={selected}
            onChange={setSelected}
            disabled={busy}
          />
        ) : null}
        {delistedModels.length > 0 ? (
          <div className="provider-delisted-box">
            <Checkbox
              checked={pruneDelisted}
              disabled={busy}
              label={t("settings.providerRemoveDelisted", { count: delistedModels.length })}
              onChange={setPruneDelisted}
            />
            <p className="provider-delisted-ids plugins-mono">{delistedModels.slice(0, 8).join(", ")}{delistedModels.length > 8 ? ` +${delistedModels.length - 8}` : ""}</p>
          </div>
        ) : null}
      </form>
    </Dialog>
  );
}

/** Manually add one or more model IDs to an existing custom provider, choosing their initial usage. */
export function AddCustomModelDialog({
  provider,
  onClose,
  onSaved,
}: {
  provider: CustomProviderSummary;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const custom = provider.custom!;
  const formId = useId();
  const [rawIds, setRawIds] = useState("");
  const [kind, setKind] = useState<UsageKind>(custom.api === "openai-images" ? "image" : "language");
  const [imageProtocol, setImageProtocol] = useState<CustomImageProtocol>("openai-images");
  const [videoProtocol, setVideoProtocol] = useState<CustomVideoProtocol>("openrouter-videos");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();

  const parsedIds = useMemo(() => parseModelIds(rawIds), [rawIds]);
  const newIds = parsedIds.filter((id) => !custom.models.includes(id));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!parsedIds.length || busy) return;
    if (!newIds.length) {
      setFailed(t("settings.providerModelAlreadyExists"));
      return;
    }
    setBusy(true);
    setFailed(undefined);
    try {
      const usages: CustomModelUsages =
        kind === "language" ? { language: true } : kind === "image" ? { image: { protocol: imageProtocol } } : { video: { protocol: videoProtocol } };
      const modelConfigs = Object.fromEntries(newIds.map((id) => [id, { usages }]));
      await engine.run("provider_update", {
        provider: provider.id,
        models: [...custom.models, ...newIds],
        modelConfigs,
      });
      await onSaved();
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      size="sm"
      title={t("settings.providerAddModelTitle", { name: provider.title })}
      onClose={() => (busy ? undefined : onClose())}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form={formId} disabled={busy || !parsedIds.length}>
            {t("settings.providerCustomAdd")}
          </Button>
        </>
      }
    >
      <form id={formId} className="provider-key-form" onSubmit={(event) => void submit(event)}>
        {failed ? <Alert tone="danger" title={failed} /> : null}
        <Field label={t("settings.providerModels")} hint={t("settings.providerAddModelMultiHint")}>
          {(field) => (
            <Input
              {...field}
              data-modal-initial-focus=""
              value={rawIds}
              onChange={(event) => {
                setRawIds(event.target.value);
                setFailed(undefined);
              }}
              placeholder={kind === "image" ? "gpt-image-2" : kind === "video" ? "veo-3.1" : "gpt-5.4, claude-opus-4-6"}
              spellCheck={false}
              disabled={busy}
            />
          )}
        </Field>
        <Field label={t("settings.providerModelUsage")}>
          {(field) => (
            <Select<UsageKind>
              id={field.id}
              label={t("settings.providerModelUsage")}
              value={kind}
              options={[
                { value: "language", label: t("settings.providerKinds.language") },
                { value: "image", label: t("settings.providerKinds.image") },
                { value: "video", label: t("settings.providerKinds.video") },
              ]}
              onChange={setKind}
              disabled={busy}
            />
          )}
        </Field>
        {kind === "image" ? (
          <Field label={t("settings.providerImageProtocol")}>
            {(field) => (
              <Select<CustomImageProtocol>
                id={field.id}
                label={t("settings.providerImageProtocol")}
                value={imageProtocol}
                options={IMAGE_PROTOCOLS.map((p) => ({ value: p.value, label: p.label() }))}
                onChange={setImageProtocol}
                disabled={busy}
              />
            )}
          </Field>
        ) : null}
        {kind === "video" ? (
          <Field label={t("settings.providerVideoProtocol")}>
            {(field) => (
              <Select<CustomVideoProtocol>
                id={field.id}
                label={t("settings.providerVideoProtocol")}
                value={videoProtocol}
                options={VIDEO_PROTOCOLS.map((p) => ({ value: p.value, label: p.label() }))}
                onChange={setVideoProtocol}
                disabled={busy}
              />
            )}
          </Field>
        ) : null}
      </form>
    </Dialog>
  );
}

function parseTokenField(raw: string, min: number, max: number): number | "invalid" {
  const trimmed = raw.trim().replaceAll(",", "");
  if (!trimmed) return 0;
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const parsed = Number.parseInt(trimmed, 10);
  return parsed >= min && parsed <= max ? parsed : "invalid";
}

/** Configure per-model usages (language / image / video), protocol overrides, capabilities, or delete a custom model. */
export function CustomModelDialog({
  provider,
  model,
  config,
  onClose,
  onSaved,
}: {
  provider: CustomProviderSummary;
  model: string;
  config?: CustomModelConfig;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const isCustomProvider = Boolean(provider.custom);
  const providerApi = (provider.custom?.api ?? provider.piApi ?? "openai-completions") as CustomApi;
  const initialUsages = effectiveModelUsages(providerApi, config);

  const [name, setName] = useState(config?.name ?? "");
  const [useLanguage, setUseLanguage] = useState(Boolean(initialUsages.language));
  const [useImage, setUseImage] = useState(Boolean(initialUsages.image));
  const [useVideo, setUseVideo] = useState(Boolean(initialUsages.video));

  // Language settings
  const [langApi, setLangApi] = useState<"default" | CustomLanguageApi>(config?.api ?? "default");
  const [langBaseUrl, setLangBaseUrl] = useState(config?.baseUrl ?? "");
  const [reasoning, setReasoning] = useState(Boolean(config?.reasoning));
  const [levels, setLevels] = useState<ThinkingLevel[]>(() => (config?.thinkingLevels?.length ? [...config.thinkingLevels] : [...DEFAULT_THINKING_LEVELS]));
  const [thinkingFormat, setThinkingFormat] = useState<ThinkingFormatOption>(config?.thinkingFormat ?? "auto");
  const [vision, setVision] = useState(Boolean(config?.vision));
  const [contextWindow, setContextWindow] = useState(config?.contextWindow ? String(config.contextWindow) : "");
  const [maxTokens, setMaxTokens] = useState(config?.maxTokens ? String(config.maxTokens) : "");

  // Image settings
  const [imageProtocol, setImageProtocol] = useState<CustomImageProtocol>(initialUsages.image?.protocol ?? (providerApi === "google-generative-ai" ? "gemini-generate-content" : "openai-images"));
  const [imageBaseUrl, setImageBaseUrl] = useState(initialUsages.image?.baseUrl ?? "");
  const [imageMaxRefs, setImageMaxRefs] = useState(String(initialUsages.image?.maxReferenceImages ?? 8));

  // Video settings
  const [videoProtocol, setVideoProtocol] = useState<CustomVideoProtocol>(initialUsages.video?.protocol ?? "openrouter-videos");
  const [videoBaseUrl, setVideoBaseUrl] = useState(initialUsages.video?.baseUrl ?? "");
  const [videoRefMode, setVideoRefMode] = useState<"frame" | "reference">(initialUsages.video?.referenceMode ?? (videoProtocol === "seedance" ? "frame" : "reference"));
  const [videoRefModeExplicit, setVideoRefModeExplicit] = useState(Boolean(initialUsages.video?.referenceMode));

  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();

  const effectiveLangApi = langApi === "default" ? (providerApi === "openai-images" ? "openai-completions" : providerApi) : langApi;
  const isOpenAiCompletions = effectiveLangApi === "openai-completions";

  const toggleLevel = (level: ThinkingLevel) => {
    setLevels((prev) => {
      if (prev.includes(level)) return prev.length > 1 ? prev.filter((each) => each !== level) : prev;
      return THINKING_LEVELS.filter((each) => each === level || prev.includes(each));
    });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const patch: Record<string, unknown> = {};
    const trimmedName = name.trim();
    if (trimmedName !== (config?.name ?? "")) patch.name = trimmedName;

    if (isCustomProvider) {
      const nextUsages: CustomModelUsages = {};
      if (useLanguage) nextUsages.language = true;
      if (useImage) {
        const refs = Number.parseInt(imageMaxRefs, 10);
        nextUsages.image = {
          ...(initialUsages.image?.aspectRatios ? { aspectRatios: initialUsages.image.aspectRatios } : {}),
          ...(initialUsages.image?.resolutions ? { resolutions: initialUsages.image.resolutions } : {}),
          protocol: imageProtocol,
          ...(imageBaseUrl.trim() ? { baseUrl: imageBaseUrl.trim() } : {}),
          ...(Number.isFinite(refs) && refs !== 8 ? { maxReferenceImages: refs } : {}),
        };
      }
      if (useVideo) {
        const defaultMode = videoProtocol === "seedance" ? "frame" : "reference";
        nextUsages.video = {
          ...(initialUsages.video?.aspectRatios ? { aspectRatios: initialUsages.video.aspectRatios } : {}),
          ...(initialUsages.video?.resolutions ? { resolutions: initialUsages.video.resolutions } : {}),
          ...(initialUsages.video?.durations ? { durations: initialUsages.video.durations } : {}),
          ...(initialUsages.video?.maxReferenceImages !== undefined ? { maxReferenceImages: initialUsages.video.maxReferenceImages } : {}),
          protocol: videoProtocol,
          ...(videoBaseUrl.trim() ? { baseUrl: videoBaseUrl.trim() } : {}),
          ...(videoRefModeExplicit || videoRefMode !== defaultMode ? { referenceMode: videoRefMode } : {}),
        };
      }
      if (JSON.stringify(nextUsages) !== JSON.stringify(initialUsages)) {
        patch.usages = nextUsages;
      }
    }

    if (useLanguage || !isCustomProvider) {
      const parsedContext = parseTokenField(contextWindow, 1024, 10_000_000);
      if (parsedContext === "invalid") {
        setFailed(t("settings.providerModelInvalidContext"));
        return;
      }
      const parsedMax = parseTokenField(maxTokens, 1, 2_000_000);
      if (parsedMax === "invalid") {
        setFailed(t("settings.providerModelInvalidMaxTokens"));
        return;
      }
      if (parsedContext > 0 && parsedMax > 0 && parsedMax > parsedContext) {
        setFailed(t("settings.providerModelMaxExceedsContext"));
        return;
      }
      if (isCustomProvider) {
        if (langApi !== (config?.api ?? "default")) patch.api = langApi;
        if (langBaseUrl.trim() !== (config?.baseUrl ?? "")) patch.baseUrl = langBaseUrl.trim();
      }
      const initialReasoning = Boolean(config?.reasoning);
      const initialLevels: readonly ThinkingLevel[] = config?.thinkingLevels?.length ? config.thinkingLevels : DEFAULT_THINKING_LEVELS;
      const initialFormat: ThinkingFormatOption = config?.thinkingFormat ?? "auto";
      const isDefaultLevels = levels.length === DEFAULT_THINKING_LEVELS.length && DEFAULT_THINKING_LEVELS.every((level, index) => levels[index] === level);
      const levelsChanged = levels.length !== initialLevels.length || initialLevels.some((level, index) => levels[index] !== level);
      if (reasoning !== initialReasoning) patch.reasoning = reasoning;
      if (reasoning) {
        if (levelsChanged || (reasoning !== initialReasoning && !isDefaultLevels)) {
          patch.thinkingLevels = isDefaultLevels ? [] : levels;
        }
        if (isOpenAiCompletions && (thinkingFormat !== initialFormat || (reasoning !== initialReasoning && thinkingFormat !== "auto"))) {
          patch.thinkingFormat = thinkingFormat;
        }
      }
      if (vision !== Boolean(config?.vision)) patch.vision = vision;
      if (parsedContext !== (config?.contextWindow ?? 0)) patch.contextWindow = parsedContext;
      if (parsedMax !== (config?.maxTokens ?? 0)) patch.maxTokens = parsedMax;
    }

    if (!Object.keys(patch).length) {
      onClose();
      return;
    }
    setBusy(true);
    setFailed(undefined);
    try {
      await engine.run("provider_model", { provider: provider.id, model, ...patch });
      await onSaved();
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };

  const reset = async () => {
    setBusy(true);
    setFailed(undefined);
    try {
      await engine.run("provider_model", { provider: provider.id, model, reset: true });
      await onSaved();
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };

  const removeModel = async () => {
    setBusy(true);
    setFailed(undefined);
    try {
      await engine.run("provider_model", { provider: provider.id, model, remove: true });
      await onSaved();
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };

  const formatOptions = THINKING_FORMAT_OPTIONS.map((option) => ({ value: option.value, label: option.label() }));
  const langProtocolOptions = [
    { value: "default" as const, label: t("settings.providerModelProtocolDefault") },
    ...CUSTOM_LANGUAGE_APIS,
  ];
  const formId = "provider-model-config";

  return (
    <Dialog
      open
      size="md"
      title={t("settings.providerModelTitle")}
      description={<span className="plugins-mono">{model}</span>}
      onClose={() => (busy ? undefined : onClose())}
      footer={
        <>
          <div className="provider-model-footer-left">
            {isCustomProvider ? (
              <Tooltip content={t("settings.providerRemoveModel")}>
                <IconButton size="sm" label={t("settings.providerRemoveModel")} disabled={busy} onClick={() => void removeModel()}>
                  <Trash2 size="sm" />
                </IconButton>
              </Tooltip>
            ) : null}
            {config ? (
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void reset()}>
                {t("settings.providerModelReset")}
              </Button>
            ) : null}
          </div>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form={formId} disabled={busy}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form id={formId} className="provider-key-form" onSubmit={(event) => void submit(event)}>
        {failed ? <Alert tone="danger" title={failed} /> : null}
        <Field label={t("settings.providerModelDisplayName")}>
          {(field) => <Input {...field} value={name} onChange={(event) => setName(event.target.value)} placeholder={model} disabled={busy} />}
        </Field>
        {isCustomProvider ? (
          <div className="ui-field">
            <span className="ui-field-label">{t("settings.providerModelUsage")}</span>
            <div className="provider-usage-checks" role="group" aria-label={t("settings.providerModelUsage")}>
              <Checkbox checked={useLanguage} disabled={busy} label={t("settings.providerKinds.language")} onChange={setUseLanguage} />
              <Checkbox checked={useImage} disabled={busy} label={t("settings.providerKinds.image")} onChange={setUseImage} />
              <Checkbox checked={useVideo} disabled={busy} label={t("settings.providerKinds.video")} onChange={setUseVideo} />
            </div>
            {!useLanguage && !useImage && !useVideo ? <p className="ui-field-hint">{t("settings.providerNeedsUseHint")}</p> : null}
          </div>
        ) : null}
        {useLanguage || !isCustomProvider ? (
          <div className={isCustomProvider ? "provider-model-sub" : undefined}>
            {isCustomProvider ? <h4 className="provider-model-section-title">{t("settings.providerKinds.language")}</h4> : null}
            {isCustomProvider ? (
              <div className="provider-form-row">
                <Field label={t("settings.providerLanguageProtocol")}>
                  {(field) => (
                    <Select<"default" | CustomLanguageApi>
                      id={field.id}
                      label={t("settings.providerLanguageProtocol")}
                      value={langApi}
                      options={langProtocolOptions}
                      onChange={setLangApi}
                      disabled={busy}
                    />
                  )}
                </Field>
                <Field label={t("settings.providerBaseUrlOverride")}>
                  {(field) => (
                    <Input
                      {...field}
                      value={langBaseUrl}
                      onChange={(event) => setLangBaseUrl(event.target.value)}
                      placeholder={t("settings.providerUseProviderUrl")}
                      spellCheck={false}
                      disabled={busy}
                    />
                  )}
                </Field>
              </div>
            ) : null}
            <div className="provider-model-toggle">
              <div className="ui-field-label">{t("settings.providerModelReasoning")}</div>
              <Switch checked={reasoning} label={t("settings.providerModelReasoning")} disabled={busy} onChange={setReasoning} />
            </div>
            {reasoning ? (
              <div className="provider-model-sub">
                <div className="ui-field">
                  <span className="ui-field-label">{t("settings.providerModelThinkingLevels")}</span>
                  <div className="provider-model-pills" role="group" aria-label={t("settings.providerModelThinkingLevels")}>
                    {THINKING_LEVELS.map((level) => {
                      const active = levels.includes(level);
                      return (
                        <button
                          key={level}
                          type="button"
                          className={`provider-model-pill${active ? " is-active" : ""}`}
                          aria-pressed={active}
                          disabled={busy || (active && levels.length === 1)}
                          onClick={() => toggleLevel(level)}
                        >
                          {effortLabel(level)}
                        </button>
                      );
                    })}
                  </div>
                </div>
                {isOpenAiCompletions ? (
                  <Field label={t("settings.providerModelThinkingFormat")} hint={t("settings.providerModelThinkingFormatHint")}>
                    {(field) => (
                      <Select
                        id={field.id}
                        aria-describedby={field["aria-describedby"]}
                        label={t("settings.providerModelThinkingFormat")}
                        value={thinkingFormat}
                        options={formatOptions}
                        onChange={setThinkingFormat}
                        disabled={busy}
                      />
                    )}
                  </Field>
                ) : null}
              </div>
            ) : null}
            <div className="provider-model-toggle">
              <div className="ui-field-label">{t("settings.providerModelVision")}</div>
              <Switch checked={vision} label={t("settings.providerModelVision")} disabled={busy} onChange={setVision} />
            </div>
            <Field label={t("settings.providerModelContextWindow")}>
              {(field) => (
                <div className="provider-model-limit">
                  <Input {...field} inputMode="numeric" value={contextWindow} onChange={(event) => setContextWindow(event.target.value)} placeholder="128000" spellCheck={false} disabled={busy} />
                  <div className="provider-model-pills">
                    {CONTEXT_PRESETS.map((preset) => {
                      const active = contextWindow.trim().replaceAll(",", "") === String(preset.value);
                      return (
                        <button
                          key={preset.value}
                          type="button"
                          className={`provider-model-pill${active ? " is-active" : ""}`}
                          aria-pressed={active}
                          disabled={busy}
                          onClick={() => setContextWindow(active ? "" : String(preset.value))}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </Field>
            <Field label={t("settings.providerModelMaxTokens")}>
              {(field) => (
                <div className="provider-model-limit">
                  <Input {...field} inputMode="numeric" value={maxTokens} onChange={(event) => setMaxTokens(event.target.value)} placeholder="16384" spellCheck={false} disabled={busy} />
                  <div className="provider-model-pills">
                    {OUTPUT_PRESETS.map((preset) => {
                      const active = maxTokens.trim().replaceAll(",", "") === String(preset.value);
                      return (
                        <button
                          key={preset.value}
                          type="button"
                          className={`provider-model-pill${active ? " is-active" : ""}`}
                          aria-pressed={active}
                          disabled={busy}
                          onClick={() => setMaxTokens(active ? "" : String(preset.value))}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </Field>
          </div>
        ) : null}
        {isCustomProvider && useImage ? (
          <div className="provider-model-sub">
            <h4 className="provider-model-section-title">{t("settings.providerKinds.image")}</h4>
            <div className="provider-form-row">
              <Field label={t("settings.providerImageProtocol")}>
                {(field) => (
                  <Select<CustomImageProtocol>
                    id={field.id}
                    label={t("settings.providerImageProtocol")}
                    value={imageProtocol}
                    options={IMAGE_PROTOCOLS.map((p) => ({ value: p.value, label: p.label() }))}
                    onChange={setImageProtocol}
                    disabled={busy}
                  />
                )}
              </Field>
              <Field label={t("settings.providerMaxRefImages")}>
                {(field) => (
                  <Select
                    id={field.id}
                    label={t("settings.providerMaxRefImages")}
                    value={imageMaxRefs}
                    options={REF_IMAGE_PRESETS}
                    onChange={setImageMaxRefs}
                    disabled={busy}
                  />
                )}
              </Field>
            </div>
            <Field label={t("settings.providerBaseUrlOverride")}>
              {(field) => (
                <Input
                  {...field}
                  value={imageBaseUrl}
                  onChange={(event) => setImageBaseUrl(event.target.value)}
                  placeholder={t("settings.providerUseProviderUrl")}
                  spellCheck={false}
                  disabled={busy}
                />
              )}
            </Field>
          </div>
        ) : null}
        {isCustomProvider && useVideo ? (
          <div className="provider-model-sub">
            <h4 className="provider-model-section-title">{t("settings.providerKinds.video")}</h4>
            <div className="provider-form-row">
              <Field label={t("settings.providerVideoProtocol")}>
                {(field) => (
                  <Select<CustomVideoProtocol>
                    id={field.id}
                    label={t("settings.providerVideoProtocol")}
                    value={videoProtocol}
                    options={VIDEO_PROTOCOLS.map((p) => ({ value: p.value, label: p.label() }))}
                    onChange={(next) => {
                      setVideoProtocol(next);
                      if (!videoRefModeExplicit) setVideoRefMode(next === "seedance" ? "frame" : "reference");
                    }}
                    disabled={busy}
                  />
                )}
              </Field>
              <Field label={t("settings.providerVideoRefMode")}>
                {(field) => (
                  <Select<"frame" | "reference">
                    id={field.id}
                    label={t("settings.providerVideoRefMode")}
                    value={videoRefMode}
                    options={[
                      { value: "reference", label: t("settings.providerVideoRefModes.reference") },
                      { value: "frame", label: t("settings.providerVideoRefModes.frame") },
                    ]}
                    onChange={(next) => {
                      setVideoRefMode(next);
                      setVideoRefModeExplicit(true);
                    }}
                    disabled={busy}
                  />
                )}
              </Field>
            </div>
            <Field label={t("settings.providerBaseUrlOverride")}>
              {(field) => (
                <Input
                  {...field}
                  value={videoBaseUrl}
                  onChange={(event) => setVideoBaseUrl(event.target.value)}
                  placeholder={t("settings.providerUseProviderUrl")}
                  spellCheck={false}
                  disabled={busy}
                />
              )}
            </Field>
          </div>
        ) : null}
      </form>
    </Dialog>
  );
}
