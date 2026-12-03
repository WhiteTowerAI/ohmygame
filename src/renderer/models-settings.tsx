import { ChevronDown, ChevronRight, CircleCheck, CirclePlus, Code2, ExternalLink, Spinner, Pencil, Plug, Server, RefreshCw, SettingsMinimal, Trash2, UserRound } from "./icons.js";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type {
  CustomProviderDetails,
  CustomProviderModel,
  ModelAuthMethod,
  ModelAuthNotification,
  ImageModel,
  ModelProviderSummary,
  ProviderCapability,
  ProviderSummary,
  VideoModel,
} from "../shared/contracts.js";
import {
  getCustomProvider,
  getVolcengineTtsSettings,
  removeProvider,
  setProviderEnabled,
  getOpenAIEndpointSettings,
  listProviders,
  listImageModelCatalog,
  notifyAgentModelsChanged,
  updateOpenAIEndpointSettings,
  updateModel3DProviderApiKey,
  updateMinimaxApiKey,
  updateSeedanceApiKey,
  updateVolcengineTtsApiKey,
  updateElevenLabsSettings,
  removeElevenLabsSettings,
  saveVolcengineTtsDefaultVoiceId,
  previewVolcengineTtsSpeech,
  listVideoModelCatalog,
  listAudioModelCatalog,
  loginAgentRuntime,
  recheckCodexImages,
  saveStorePluginConfiguration,
  readPluginMarket,
  listStorePlugins,
  setStorePluginEveryProject,
  listAgentRuntimes,
} from "./api.js";
import type { AgentRuntimeId, AgentRuntimeStatus } from "../shared/agent-runtimes.js";
import { AgentMark, AgentSwitch, agentSummary } from "./coding-agents-settings.js";
import { AUDIO_VOICE_ID_MAX_LENGTH, AUDIO_VOICE_ID_PATTERN, findVolcengineTtsVoice, type AudioModel } from "../shared/audio.js";
import { DoubaoVoiceOptions, DoubaoVoiceSample } from "./doubao-voices.js";
import { PROVIDER_ICONS } from "./provider-icons.js";
import { usePluginIcon } from "./plugin-mark-icon.js";
import { CustomProviderDialog, PROVIDER_API_LABELS, type CustomProviderField } from "./custom-provider-dialog.js";
import { CustomProviderModels } from "./custom-provider-model-list.js";
import { ProviderModels } from "./provider-models.js";
import { PluginMediaModels } from "./plugin-media-models.js";
import { PLUGIN_MEDIA_KINDS } from "../shared/plugin-manifest.js";
import { OpenAIImageModels } from "./openai-image-models.js";
import { ProviderResponsesTransport } from "./responses-transport-settings.js";
import { Provider3DBalance } from "./provider-3d-balance.js";
import { MODEL3D_CONNECTION_ID } from "../shared/model3d-operations.js";
import { GlobalMediaModelDefaults } from "./media-model-defaults.js";
import { useModelProviderAuth } from "./use-model-provider-auth.js";
import { ExternalLinkFallback, useExternalLink } from "./external-link.js";
import { Badge, Button, Dialog, Disclosure, IconButton, SearchInput, Switch, Tabs, type MenuEntry } from "./ui/index.js";
import { SettingsDetailHead, SettingsGroup, SettingsNote, SettingsRow } from "./settings-parts.js";
import { useAuth } from "./auth.js";
import { accountCloudState, cloudQuotaSummary, CloudQuotaDetails } from "./cloud-quota.js";
import { getCloudQuotas } from "./api.js";
import { followProviderSettings } from "./model-settings-events.js";
import { HYPER3D_CONNECTION_ID } from "../shared/cloud-models.js";
import { isLocalModelProvider, LOCAL_MODEL_PROVIDERS, withLocalModelProviders, type LocalModelProviderId } from "./local-model-providers.js";
import { groupProviders, isGatewayProvider, sortGateways } from "./provider-groups.js";
import { useMarketImages } from "./plugin-catalog.js";
import { isGatewayPlugin, pluginRoles } from "../shared/plugin-roles.js";
import { VENDOR_PLUGINS } from "../shared/vendor-plugins.js";
import type { MarketPlugin } from "../shared/plugins.js";
import { pluginHash, pluginsSectionHash } from "./routes.js";
import { language, t } from "./i18n.js";
// The plugin page shows providers too, before Settings may have loaded.
import "./settings.css";

export type ModelsView = { page: "providers" } | { page: "provider"; provider: ProviderSummary };

/** Each navigation supplies a new link; opening a detail keeps the current one. */
export interface ProvidersLink { kind?: ProviderCapability }

const SEEDANCE_PROVIDER_IDS = new Set(["volcengine-ark", "byteplus-modelark"]);
const MINIMAX_PROVIDER_IDS = new Set(["minimax-video-cn", "minimax-video-global"]);
type ProviderFilter = "all" | "added" | ProviderCapability;
const PROVIDER_CAPABILITY_FILTERS: Array<{ value: ProviderFilter; label: string }> = [
  { value: "all", label: t("common.all") },
  { value: "language", label: t("capability.language") },
  { value: "image", label: t("capability.image") },
  { value: "video", label: t("capability.video") },
  { value: "3d", label: t("capability.3d") },
  { value: "audio", label: t("capability.audio") },
];
const PROVIDER_CAPABILITY_LABELS: Record<ProviderCapability, string> = {
  language: t("capability.language"),
  image: t("capability.image"),
  video: t("capability.video"),
  "3d": t("capability.3d"),
  audio: t("capability.audio"),
};

/** `onOpenAgents` opens Agents, or one agent's page there. */
export function ModelsSettings({ view, link, onViewChange, onOpenAgents }: { view: ModelsView; link?: ProvidersLink; onViewChange: (view: ModelsView) => void; onOpenAgents: (agent?: AgentRuntimeId) => void }) {
  const [pickedFilter, setFilter] = useState<ProviderFilter>(link?.kind ?? "all");
  useEffect(() => { setFilter(link?.kind ?? "all"); }, [link]);
  const openProvider = (provider: ProviderSummary): void => onViewChange({ page: "provider", provider });
  if (view.page === "providers") return <ProviderList pickedFilter={pickedFilter} onFilterChange={setFilter} onProvider={openProvider} onAgent={onOpenAgents} />;
  return <ProviderAuthView provider={view.provider} onBack={() => onViewChange({ page: "providers" })} onCompleted={() => onViewChange({ page: "providers" })} onOpenAgents={() => onOpenAgents()} />;
}

function ProviderList({ pickedFilter, onFilterChange, onProvider, onAgent }: {
  pickedFilter: ProviderFilter;
  onFilterChange: (filter: ProviderFilter) => void;
  onProvider: (provider: ProviderSummary) => void;
  onAgent: (agent: AgentRuntimeId) => void;
}) {
  const auth = useAuth();
  const userId = auth.state.status === "signed-in" ? auth.state.user.id : undefined;
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [query, setQuery] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const [adding, setAdding] = useState<"custom" | LocalModelProviderId>();
  const [pending, setPending] = useState<Set<string>>(new Set());
  // The market says which vendors' plugins can be installed; without it the built-in connections stay.
  const [market, setMarket] = useState<readonly MarketPlugin[]>();
  useEffect(() => {
    let active = true;
    void readPluginMarket().then((listing) => { if (active) setMarket(listing.plugins); }, () => undefined);
    return () => { active = false; };
  }, []);
  useEffect(() => {
    let active = true;
    const stop = followProviderSettings(async () => {
      try {
        const loaded = await listProviders();
        if (active) { setProviders(loaded); setError(undefined); }
      } catch (cause) {
        if (active) setError(errorMessage(cause));
      } finally {
        if (active) setLoading(false);
      }
    });
    return () => { active = false; stop(); };
  }, [userId]);
  const [agents, setAgents] = useCodingAgents();
  async function toggleProvider(provider: ProviderSummary, enabled: boolean): Promise<void> {
    setPending((current) => new Set(current).add(provider.id));
    setError(undefined);
    setProviders((current) => current.map((item) => item.id === provider.id ? { ...item, enabled } : item));
    try {
      const saved = await setProviderEnabled(provider.id, enabled);
      setProviders((current) => current.map((item) => item.id === provider.id ? saved : item));
    } catch (cause) {
      setProviders((current) => current.map((item) => item.id === provider.id ? provider : item));
      setError(errorMessage(cause));
    } finally {
      setPending((current) => { const next = new Set(current); next.delete(provider.id); return next; });
    }
  }
  const [removing, setRemoving] = useState<{ provider: ProviderSummary; busy?: boolean }>();
  async function removeFromList(provider: ProviderSummary): Promise<void> {
    setRemoving({ provider, busy: true });
    setError(undefined);
    try {
      await removeConnection(provider);
      setProviders(await listProviders());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setRemoving(undefined);
    }
  }
  const rowActions = { onToggle: (provider: ProviderSummary, enabled: boolean) => void toggleProvider(provider, enabled), onRemove: (provider: ProviderSummary) => setRemoving({ provider }), pending };
  // A vendor's plugin ships off; Connect turns it on, then its page takes the key.
  async function connectPlugin(plugin: string): Promise<void> {
    setError(undefined);
    try {
      if ((await listStorePlugins()).some((item) => item.id === plugin)) await setStorePluginEveryProject(plugin, true);
      window.location.hash = pluginHash(plugin);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }
  const openProvider = (provider: CatalogueProvider): void => {
    if (provider.installs) void connectPlugin(provider.installs);
    else if (!provider.custom && isLocalModelProvider(provider)) setAdding(provider.preset);
    else onProvider(provider);
  };
  const availableProviders = (loading ? providers : withLocalModelProviders(providers)).map((provider) => {
    if (!provider.managed) return provider;
    const cloud = accountCloudState(provider.cloud, userId);
    return { ...provider, cloud, ...(provider.cloud?.userId !== userId || !userId ? { configured: false, status: "not_configured" as const } : {}) };
  });
  const normalizedQuery = query.trim().toLowerCase();
  // Hyper3D's account and key connections share one settings entry.
  const listedProviders = availableProviders.filter((provider) => provider.id !== HYPER3D_CONNECTION_ID || !availableProviders.some((item) => item.id === "hyper3d"));
  const grouping = {
    isConnected: (provider: ProviderSummary) => provider.status === "connected",
    isFree: (provider: ProviderSummary) => provider.managed === "free_cloud" || provider.id === "hyper3d",
    isLocal: (provider: ProviderSummary) => provider.id === "codex-cli" || isLocalModelProvider(provider),
  };
  // One list of every provider, built in or from a plugin, each once in its
  // group, with what the person has added first in it; Added shows only those.
  const pluginProviders = listedProviders.filter((provider) => provider.plugin);
  const connectedProviders = groupProviders(listedProviders.filter((provider) => !provider.plugin), grouping).connected;
  // Connections, then plugins' providers, connected ones first.
  const added = new Set<ProviderSummary>([...connectedProviders, ...addedFirstBy(pluginProviders, (provider) => provider.status === "connected")]);
  // A coding agent that is on and signed in counts as added too.
  const readyAgents = agents.filter(agentReady);
  const addedCount = added.size + readyAgents.length;
  // Added goes with the last provider in it, and the list shows them all again.
  const capability = pickedFilter === "added" && !addedCount ? "all" : pickedFilter;
  const addedFirst = <T extends ProviderSummary>(list: readonly T[]): T[] => addedFirstBy(list, (provider) => added.has(provider));
  // The market says which plugins are gateways, for one whose package doesn't yet.
  const gatewayPlugins = new Set(market?.filter((plugin) => isGatewayPlugin(plugin.categories)).map((plugin) => plugin.id));
  const isGateway = (provider: CatalogueProvider): boolean => isGatewayProvider(provider)
    || gatewayPlugins.has(provider.plugin?.id ?? provider.installs ?? "");
  const matches = (provider: ProviderSummary): boolean => (capability === "all" || capability === "added" ? true : provider.capabilities.includes(capability)) && (!normalizedQuery || [
    provider.name,
    ...(isLocalModelProvider(provider) ? [LOCAL_MODEL_PROVIDERS[provider.preset].name] : []),
    providerDescription(provider),
    ...provider.capabilities.map((item) => PROVIDER_CAPABILITY_LABELS[item]),
  ].some((value) => value.toLowerCase().includes(normalizedQuery)));
  const everything: CatalogueProvider[] = [...added, ...modelServiceOffers(listedProviders, market).filter((provider) => !added.has(provider))];
  const catalogue = addedFirst(everything.filter((provider) => (capability !== "added" || added.has(provider)) && matches(provider)));
  const gatewayProviders = addedFirst(sortGateways(catalogue.filter(isGateway)));
  const { free, popular, local, more } = groupProviders(catalogue.filter((provider) => !isGateway(provider)), { ...grouping, isConnected: () => false });
  const [freeProviders, popularProviders, localProviders] = [free, popular, local].map(addedFirst);
  // By name, with the market's model services among the built-in ones; closed, it still shows what's added.
  const moreProviders = addedFirst([...more].sort((first, second) => first.name.localeCompare(second.name, language)));
  const moreShown = moreOpen ? moreProviders : moreProviders.filter((provider) => added.has(provider));
  const filtering = capability !== "all" || Boolean(normalizedQuery);
  // Agents answer in language only, so other kinds' filters leave them out.
  const agentMatches = (agent: AgentRuntimeStatus): boolean => !normalizedQuery
    || [agent.name, t("providers.group.agents"), PROVIDER_CAPABILITY_LABELS.language].some((value) => value.toLowerCase().includes(normalizedQuery));
  const agentRows = (capability === "added" ? readyAgents : capability === "all" || capability === "language" ? agents : []).filter(agentMatches);
  // With nothing connected yet, the page is one path: choose a provider below.
  const hasConnections = connectedProviders.length > 0 || pluginProviders.some((provider) => provider.status === "connected");
  const filters = addedCount ? [PROVIDER_CAPABILITY_FILTERS[0]!, { value: "added" as const, label: `${t("providers.filterAdded")} ${addedCount}` }, ...PROVIDER_CAPABILITY_FILTERS.slice(1)] : PROVIDER_CAPABILITY_FILTERS;
  return (
    <>
      {adding ? <CustomProviderDialog initialProvider={adding === "custom" ? undefined : LOCAL_MODEL_PROVIDERS[adding]} onClose={() => setAdding(undefined)} onSaved={(saved) => {
        setAdding(undefined);
        setQuery("");
        onFilterChange("all");
        // The new provider's page follows, where its models are managed.
        void listProviders().then((list) => {
          setProviders(list);
          const added = list.find((provider) => provider.id === saved.id);
          if (added) onProvider(added);
        }).catch((cause) => setError(errorMessage(cause)));
      }} /> : null}
      {removing ? <Dialog open size="sm" title={removing.provider.name} onClose={() => { if (!removing.busy) setRemoving(undefined); }} footer={<>
        <Button variant="ghost" disabled={removing.busy} onClick={() => setRemoving(undefined)}>{t("common.cancel")}</Button>
        <Button variant="danger" disabled={removing.busy} onClick={() => void removeFromList(removing.provider)}>
          {removing.busy ? t("common.deleting") : removing.provider.id === "hyper3d" ? t("providers.delete.removeKey") : t("providers.delete.button")}
        </Button>
      </>}>{deleteQuestion(removing.provider)}</Dialog> : null}
      {hasConnections ? <GlobalMediaModelDefaults /> : null}
      <section className="settings-catalogue" aria-label={t("providers.catalogue")}>
        <header className="settings-catalogue-head">
          <div>
            <h2>{hasConnections || loading ? t("providers.catalogue") : t("providers.start")}</h2>
            {hasConnections || loading ? null : <p>{t("providers.startHint")}</p>}
          </div>
          <Button size="sm" variant="ghost" icon={<CirclePlus size="sm" />} onClick={() => setAdding("custom")}>{t("providers.addCustom")}</Button>
        </header>
        <div className="settings-catalogue-filters">
          <SearchInput value={query} onChange={setQuery} placeholder={t("providers.search")} label={t("providers.search")} />
          <Tabs variant="pills" label={t("providers.filterLabel")} tabs={filters} value={capability} onChange={onFilterChange} />
        </div>
        {loading ? <div className="settings-loading-row"><Spinner size="md" />{t("providers.loadingProviders")}</div> : null}
        {!loading && catalogue.length === 0 && !agentRows.length ? <SettingsNote>{t("providers.noMatch")}</SettingsNote> : null}
        {/* Many people work through an agent CLI, so they lead the list. */}
        {agentRows.length ? <CodingAgentGroup agents={agentRows} onAgent={onAgent} onSaved={(saved) => setAgents((current) => current.map((item) => item.id === saved.id ? saved : item))} onError={setError} /> : null}
        {filtering && catalogue.length ? <ProviderGroup {...rowActions} title={capability === "added" && !normalizedQuery ? t("providers.group.added") : t("providers.group.providers")} providers={catalogue} isGateway={isGateway} onProvider={openProvider} /> : null}
        {!filtering && freeProviders.length ? <ProviderGroup {...rowActions} title={t("providers.group.free")} providers={freeProviders} onProvider={openProvider} /> : null}
        {!filtering && popularProviders.length ? <ProviderGroup {...rowActions} title={t("providers.group.popular")} providers={popularProviders} onProvider={openProvider} /> : null}
        {!filtering && gatewayProviders.length ? <ProviderGroup {...rowActions} title={t("providers.group.gateways")} providers={gatewayProviders} onProvider={openProvider} /> : null}
        {!filtering && localProviders.length ? <ProviderGroup {...rowActions} title={t("providers.group.local")} providers={localProviders} onProvider={openProvider} /> : null}
        {!filtering && moreProviders.length ? (
          <SettingsGroup label={t("providers.group.more")} title={
            <button className="settings-provider-more" type="button" aria-expanded={moreOpen} onClick={() => setMoreOpen((open) => !open)}>
              {t("providers.group.more")} <span className="settings-count">{moreProviders.length}</span>
              <ChevronDown size="sm" />
            </button>
          } bare={!moreShown.length}>
            {moreShown.map((provider) => <ProviderRow {...rowActions} provider={provider} gateway={isGateway(provider)} onProvider={openProvider} key={provider.id} />)}
          </SettingsGroup>
        ) : null}
        {/* Plugins add the rest, so Discover opens where the kind picked above is. */}
        <SettingsRow icon={<Plug size="md" />} title={t("providers.fromPlugins")} description={t("providers.fromPluginsHint")}>
          <Button size="sm" onClick={() => {
            window.location.hash = capability === "all" || capability === "added" ? pluginsSectionHash("models") : pluginsSectionHash(`models-${capability}`);
          }}>{t("codingAgents.browsePlugins")}</Button>
        </SettingsRow>
      </section>
      {error ? <SettingsNote tone="danger">{error}</SettingsNote> : null}
    </>
  );
}

/** The list with what passes first, each part in its order. */
function addedFirstBy<T>(list: readonly T[], first: (item: T) => boolean): T[] {
  return [...list.filter(first), ...list.filter((item) => !first(item))];
}

/**
 * A catalogue row. `installs` is the plugin whose Connect turns it on, or opens
 * it in Discover to get; `listing` is its market entry, for one not installed.
 */
type CatalogueProvider = ProviderSummary & { installs?: string; listing?: MarketPlugin };

/**
 * Plugins the catalogue doesn't offer: the vendors' own plugins, offered as
 * their built-in row below, and Hyper3D's, which stays built in for the free
 * daily allowance its entry holds.
 */
const UNOFFERED_PLUGINS = new Set([...Object.values(VENDOR_PLUGINS), "ohmygame/hyper3d"]);

/**
 * What can still be added, wherever it comes from. A vendor that now comes as
 * a plugin is offered as that plugin: one row per plugin, whose Connect turns
 * it on (the app ships it off) and opens its page, or none once it's on, as its
 * provider is then listed from the plugin. A connection that is set up stays
 * where it is until its settings move to the plugin, and the built-in row stays
 * when the market doesn't list the plugin. Every other model service the
 * market lists, and that isn't on, is offered the same way.
 */
function modelServiceOffers(providers: readonly ProviderSummary[], market: readonly MarketPlugin[] | undefined): CatalogueProvider[] {
  const installed = new Set(providers.flatMap((provider) => provider.plugin ? [provider.plugin.id] : []));
  const offered = new Set<string>();
  const vendors = providers.flatMap((provider): CatalogueProvider[] => {
    const plugin = VENDOR_PLUGINS[provider.id];
    if (!plugin || provider.plugin || provider.configured) return [provider];
    if (installed.has(plugin)) return [];
    const listing = market?.find((item) => item.id === plugin);
    if (!listing) return [provider];
    if (offered.has(plugin)) return [];
    offered.add(plugin);
    return [{ ...provider, name: listing.displayName, capabilities: listing.providerKinds?.length ? [...listing.providerKinds] : provider.capabilities, methods: [], installs: plugin }];
  });
  const listed = (market ?? []).filter((plugin) => pluginRoles(plugin).includes("models") && plugin.providerKinds?.length
    && !installed.has(plugin.id) && !UNOFFERED_PLUGINS.has(plugin.id));
  return [...vendors, ...listed.map((plugin): CatalogueProvider => ({
    id: `plugin:${plugin.id}`, name: plugin.displayName, configured: false, status: "not_configured",
    methods: [], capabilities: [...plugin.providerKinds!], installs: plugin.id, listing: plugin,
  }))];
}

type ProviderRowActions = {
  onToggle: (provider: ProviderSummary, enabled: boolean) => void;
  pending: Set<string>;
  /** Asks to delete a connection from its row's menu. */
  onRemove?: (provider: ProviderSummary) => void;
};

/** `isGateway` marks the gateways, where the group doesn't say so already. */
function ProviderGroup({ detail, isGateway, onProvider, providers, title, ...actions }: { detail?: string; isGateway?: (provider: CatalogueProvider) => boolean; onProvider: (provider: CatalogueProvider) => void; providers: CatalogueProvider[]; title: string } & ProviderRowActions) {
  return (
    <SettingsGroup label={title} title={<>{title} <span className="settings-count">{providers.length}</span></>}>
      {providers.map((provider) => <ProviderRow {...actions} provider={provider} detail={detail} featured={provider.id === "openrouter"} gateway={isGateway?.(provider)} onProvider={onProvider} key={provider.id} />)}
    </SettingsGroup>
  );
}

function ProviderRow({ detail, featured = false, gateway = false, onProvider, provider, onToggle, onRemove, pending }: { detail?: string; featured?: boolean; gateway?: boolean; onProvider: (provider: CatalogueProvider) => void; provider: CatalogueProvider } & ProviderRowActions) {
  const combined = provider.id === "hyper3d";
  const actionLabel = combined ? t("providers.manageHyper3d") : t("providers.rowAction", { action: providerAction(provider), name: provider.name });
  const labels = [...gateway ? [t("providers.gateway")] : [], ...provider.capabilities.map((capability) => PROVIDER_CAPABILITY_LABELS[capability]), ...(provider.custom && !isLocalModelProvider(provider) ? [t("providers.custom")] : [])];
  const busy = provider.status === "connecting" || pending.has(provider.id);
  // A connection's right-click menu: what its switch and button do, and deleting it.
  const menu: MenuEntry[] | undefined = combined || provider.configured ? [
    { label: t("providers.action.manage"), icon: <SettingsMinimal size="sm" />, disabled: busy, onSelect: () => onProvider(provider) },
    { label: t("common.enabled"), icon: <CircleCheck size="sm" />, checked: provider.enabled !== false, disabled: pending.has(provider.id), onSelect: () => onToggle(provider, provider.enabled === false) },
    ...(onRemove && provider.configured && providerRemovable(provider) ? ["separator" as const, {
      label: combined ? t("providers.delete.removeKey") : t("common.delete"), icon: <Trash2 size="sm" />, danger: true, disabled: busy,
      onSelect: () => onRemove(provider),
    }] : []),
  ] : undefined;
  return (
    <SettingsRow
      className="settings-provider-row"
      menu={menu}
      icon={provider.listing ? <MarketMark plugin={provider.listing} /> : <ProviderMark provider={provider} />}
      title={<><span className="settings-provider-name">{provider.name}</span>{featured && !provider.configured ? <Badge tone="outline">{t("providers.recommended")}</Badge> : null}</>}
      description={
        <span className="settings-meta settings-provider-details">
          <span className="settings-provider-description">{provider.managed ? cloudQuotaSummary(provider.cloud) : providerDescription(provider)}{detail ? <> · {detail}</> : null}</span>
          <span className="settings-meta" aria-label={t("providers.labels", { labels: labels.join(", ") })}>
            {labels.map((label) => <span className="settings-cap" key={label}>{label}</span>)}
          </span>
        </span>
      }
      onClick={busy ? undefined : () => onProvider(provider)}
    >
      {combined || provider.configured ? (
        <Switch label={t("providers.enableProvider", { name: provider.name })} checked={provider.enabled !== false} disabled={pending.has(provider.id)} onChange={(enabled) => onToggle(provider, enabled)} />
      ) : provider.status === "not_configured" ? null : <span className={`settings-provider-status is-${provider.status}`}>{providerStatus(provider)}</span>}
      {combined || provider.configured ? (
        <IconButton size="sm" label={actionLabel} disabled={busy} onClick={() => onProvider(provider)}><SettingsMinimal size="md" /></IconButton>
      ) : (
        <Button size="sm" aria-label={actionLabel} disabled={busy} icon={provider.status === "connecting" ? <Spinner size="sm" /> : provider.status === "error" ? <RefreshCw size="sm" /> : undefined} onClick={() => onProvider(provider)}>
          {provider.status === "error" ? t("common.retry") : t("providers.action.connect")}
        </Button>
      )}
    </SettingsRow>
  );
}

/** The coding agents on this computer, followed as providers are; their errors show on Agents. */
function useCodingAgents() {
  const [agents, setAgents] = useState<AgentRuntimeStatus[]>([]);
  useEffect(() => {
    let active = true;
    const stop = followProviderSettings(() => listAgentRuntimes().then((loaded) => { if (active) setAgents(loaded); }, () => undefined));
    return () => { active = false; stop(); };
  }, []);
  return [agents, setAgents] as const;
}

const agentReady = (agent: AgentRuntimeStatus): boolean => agent.installed && agent.enabled && agent.auth.status !== "signed-out";

/**
 * Coding agents, as the model picker lists them beside providers, with a
 * switch as a provider has. They bring their own accounts, so the rest of
 * their setup is on their page under Agents.
 */
function CodingAgentGroup({ agents, onAgent, onSaved, onError }: {
  agents: AgentRuntimeStatus[];
  onAgent: (agent: AgentRuntimeId) => void;
  onSaved: (saved: AgentRuntimeStatus) => void;
  onError: (message: string) => void;
}) {
  const title = t("providers.group.agents");
  return (
    <SettingsGroup label={title} title={<>{title} <span className="settings-count">{agents.length}</span></>}>
      {agents.map((agent) => {
        const action = agent.installed ? t("codingAgents.manage", { name: agent.name }) : t("codingAgents.setUp", { name: agent.name });
        return (
          <SettingsRow
            key={agent.id}
            className="settings-provider-row"
            icon={<AgentMark id={agent.id} iconRevision={agent.iconRevision} />}
            title={<span className="settings-provider-name">{agent.name}</span>}
            description={
              <span className="settings-meta settings-provider-details">
                <span className="settings-provider-description">{agentSummary(agent)}</span>
                <span className="settings-meta"><span className="settings-cap">{PROVIDER_CAPABILITY_LABELS.language}</span></span>
              </span>
            }
            onClick={() => onAgent(agent.id)}
          >
            {agent.installed ? <>
              <AgentSwitch agent={agent} onSaved={onSaved} onError={onError} />
              <IconButton size="sm" label={action} onClick={() => onAgent(agent.id)}><SettingsMinimal size="md" /></IconButton>
            </> : <Button size="sm" aria-label={action} onClick={() => onAgent(agent.id)}>{t("codingAgents.installGuide")}</Button>}
          </SettingsRow>
        );
      })}
    </SettingsGroup>
  );
}

/** A market plugin's icon, or its initial, as a provider's mark; empty while the icon loads. */
function MarketMark({ plugin }: { plugin: MarketPlugin }) {
  const [icon] = useMarketImages("icon", plugin.source, [plugin.icon]);
  if (plugin.icon && icon === undefined) return <span className="settings-mark" aria-hidden="true" />;
  return <span className={`settings-mark ${icon ? "is-color" : "is-initial"}`} aria-hidden="true">
    {icon ? <img src={icon} alt="" /> : plugin.displayName.trim().charAt(0).toUpperCase()}
  </span>;
}

// A provider without a logo shows its initial, as the model picker does.
function ProviderMark({ provider }: { provider: Pick<ProviderSummary, "id" | "preset" | "name" | "plugin"> }) {
  const pluginIcon = usePluginIcon(provider.plugin?.icon ? provider.id : undefined, provider.plugin?.icon);
  const known = PROVIDER_ICONS[isLocalModelProvider(provider) ? provider.preset : provider.id];
  const icon = known ?? (pluginIcon ? { src: pluginIcon, tone: "color" as const } : undefined);
  const initial = provider.name.trim().charAt(0).toUpperCase();
  // While a plugin's icon loads, the mark stays empty rather than flashing the initial.
  if (!icon && provider.plugin?.icon && pluginIcon === undefined) return <span className="settings-mark" aria-hidden="true" />;
  return (
    <span className={`settings-mark${icon ? ` is-${icon.tone}` : initial ? " is-initial" : ""}`} aria-hidden="true">
      {icon ? <img src={icon.src} alt="" /> : initial || <Server size="md" />}
    </span>
  );
}

export function ProviderAuthView({ provider, onBack, onCompleted, onOpenAgents }: { provider: ProviderSummary; onBack: () => void; onCompleted: () => void; onOpenAgents?: () => void }) {
  if (provider.id === "codex-cli") return <CodexImageProviderDetail provider={provider} onBack={onBack} onOpenAgents={onOpenAgents} />;
  if (provider.id === "hyper3d") return <Hyper3DProviderDetail provider={provider} onBack={onBack} onRemoved={onCompleted} />;
  if (provider.managed === "free_cloud") return <FreeCloudProviderDetail provider={provider} onBack={onBack} />;
  if (provider.plugin) return <PluginProviderDetail provider={provider} onBack={onBack} />;
  if (provider.custom) return <CustomProviderDetail provider={provider} onBack={onBack} onRemoved={onCompleted} />;
  if (provider.id === "meshy" || provider.id === "tripo") return <Native3DProviderAuthView provider={provider} onBack={onBack} onCompleted={onCompleted} />;
  if (SEEDANCE_PROVIDER_IDS.has(provider.id)) return <SeedanceAuthView provider={provider} onBack={onBack} onCompleted={onCompleted} />;
  if (MINIMAX_PROVIDER_IDS.has(provider.id)) return <MinimaxAuthView provider={provider} onBack={onBack} onCompleted={onCompleted} />;
  if (provider.id === "volcengine-tts") return <AudioProviderAuthView provider={provider} onBack={onBack} onCompleted={onCompleted} />;
  if (provider.id === "elevenlabs") return <ElevenLabsProviderAuthView provider={provider} onBack={onBack} onCompleted={onCompleted} />;
  const [method, setMethod] = useState<ModelAuthMethod | undefined>(provider.configured ? undefined : provider.methods.length === 1 ? provider.methods[0]?.type : undefined);
  if (provider.configured || provider.id === "openai") return <ConnectedProvider provider={provider} onBack={onBack} onRemoved={onCompleted} />;
  if (!method) return <AuthMethodChoice provider={provider} onBack={onBack} onChoose={setMethod} />;
  return <ActiveProviderAuth provider={provider} method={method} onBack={onBack} onCompleted={onCompleted} />;
}

function ElevenLabsProviderAuthView({ provider, onBack, onCompleted }: { provider: ProviderSummary; onBack: () => void; onCompleted: () => void }) {
  const deletion = useProviderDeletion(provider.id, onCompleted, removeElevenLabsSettings);
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(undefined);
    try {
      await updateElevenLabsSettings(apiKey.trim());
      setApiKey("");
      onCompleted();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setSaving(false); }
  }
  return <section className="settings-panel settings-provider-detail">
    <ProviderDetailHeader provider={provider} onBack={onBack}>
      {provider.configured ? <><ProviderDeleteButton deletion={deletion} disabled={saving} label={t("providers.delete.removeKey")} /><ProviderEnableControl provider={provider} disabled={deletion.busy || saving} /></> : null}
    </ProviderDetailHeader>
    <ProviderDeleteConfirmation provider={provider} deletion={deletion} disabled={saving} />
    <form className="settings-detail-field" onSubmit={(event) => void save(event)}>
      <label className="settings-search-field-label">{t("providers.apiKey")}</label>
      <div className="settings-detail-inline">
        <input className="settings-search-input" type="password" value={apiKey} placeholder={provider.configured ? t("providers.replaceKeyPlaceholder") : t("providers.keyPlaceholder", { name: provider.name })} onChange={(event) => setApiKey(event.target.value)} />
        <Button variant="primary" type="submit" disabled={saving || !apiKey.trim()}>{saving ? t("common.saving") : t("common.save")}</Button>
      </div>
      {error ? <p className="settings-note is-danger">{error}</p> : null}
    </form>
    {provider.configured ? <AudioModels providerId={provider.id} /> : null}
  </section>;
}

/** The model providers a plugin adds, as Settings lists them; kept current as their keys and switches change. */
export function usePluginProviders(pluginId: string | undefined): { providers?: ProviderSummary[]; error?: string } {
  const [state, setState] = useState<{ id: string; providers?: ProviderSummary[]; error?: string }>();
  useEffect(() => {
    if (!pluginId) return;
    let active = true;
    const stop = followProviderSettings(async () => {
      try {
        const providers = (await listProviders()).filter((provider) => provider.plugin?.id === pluginId);
        if (active) setState({ id: pluginId, providers });
      } catch (cause) {
        if (active) setState((current) => ({ ...current?.id === pluginId ? current : undefined, id: pluginId, error: errorMessage(cause) }));
      }
    });
    return () => { active = false; stop(); };
  }, [pluginId]);
  // Keep this plugin’s settings mounted while its providers refresh on return.
  return state && state.id === pluginId ? state : {};
}

/** A plugin's model providers as rows like Settings → Providers; each opens its settings in a dialog on the plugin's page. */
export function PluginProviderList({ providers }: { providers: ProviderSummary[] }) {
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [switched, setSwitched] = useState<Record<string, boolean>>({});
  const [openId, setOpenId] = useState<string>();
  const [error, setError] = useState<string>();
  // A switch shows where it was turned until the list reloads.
  useEffect(() => { setSwitched({}); }, [providers]);
  const shown = providers.map((provider) => provider.id in switched ? { ...provider, enabled: switched[provider.id] } : provider);
  const open = shown.find((provider) => provider.id === openId);
  async function toggle(provider: ProviderSummary, enabled: boolean): Promise<void> {
    setPending((current) => new Set(current).add(provider.id));
    setSwitched((current) => ({ ...current, [provider.id]: enabled }));
    setError(undefined);
    try {
      await setProviderEnabled(provider.id, enabled);
    } catch (cause) {
      setSwitched(({ [provider.id]: _, ...rest }) => rest);
      setError(errorMessage(cause));
    } finally {
      setPending((current) => { const next = new Set(current); next.delete(provider.id); return next; });
    }
  }
  // Settings' look applies inside `settings-body`.
  return <div className="settings-body plugin-providers">
    <SettingsGroup label={t("providers.plugin.title")} title={t("providers.plugin.title")}>
      {shown.map((provider) => <ProviderRow key={provider.id} provider={provider} pending={pending} onProvider={() => setOpenId(provider.id)} onToggle={(item, enabled) => void toggle(item, enabled)} />)}
    </SettingsGroup>
    {error ? <p className="settings-note is-danger" role="alert">{error}</p> : null}
    {open ? <Dialog open size="lg" title={<span className="plugin-provider-dialog-title"><ProviderMark provider={open} />{open.name}</span>} onClose={() => setOpenId(undefined)}>
      <div className="settings-body plugin-providers"><PluginProviderSettings provider={open} /></div>
    </Dialog> : null}
  </div>;
}

/** A provider an installed plugin adds, in Settings: the same settings its plugin's page opens. */
function PluginProviderDetail({ provider, onBack }: { provider: ProviderSummary; onBack: () => void }) {
  const { providers } = usePluginProviders(provider.plugin?.id);
  return <PluginProviderSettings provider={providers?.find((item) => item.id === provider.id) ?? provider} onBack={onBack} />;
}

/**
 * A plugin provider's key, switch and models. Its key is the plugin's own
 * setting, so it is the same here and on the plugin's page. With `onBack` it
 * is a Settings page, which also leads to the plugin.
 */
function PluginProviderSettings({ provider, onBack }: { provider: ProviderSummary; onBack?: () => void }) {
  const plugin = provider.plugin!;
  const keySetting = plugin.keySetting;
  const [modelsRevision, setModelsRevision] = useState(0);
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const saveKey = async (value: string | null) => {
    await saveStorePluginConfiguration(plugin.id, { [keySetting!]: value });
    notifyAgentModelsChanged();
  };
  const deletion = useProviderDeletion(provider.id, undefined, () => saveKey(null));
  // A removed key closes its confirmation.
  useEffect(() => { if (!provider.configured) deletion.setConfirming(false); }, [provider.configured]);
  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    setSaving(true);
    setError(undefined);
    try {
      await saveKey(apiKey.trim());
      setApiKey("");
      // Another key may reach other models.
      setModelsRevision((value) => value + 1);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }
  const actions = provider.configured ? <>
    {keySetting ? <ProviderDeleteButton deletion={deletion} disabled={saving} label={t("providers.delete.removeKey")} /> : null}
    <ProviderEnableControl provider={provider} disabled={deletion.busy || saving} onChanged={() => setModelsRevision((value) => value + 1)} />
  </> : null;
  return <section className="settings-panel settings-provider-detail">
    {onBack ? <ProviderDetailHeader provider={provider} onBack={onBack}>
      <Button size="sm" variant="ghost" onClick={() => { window.location.hash = pluginHash(plugin.id); }}>{t("providers.plugin.open")}</Button>
      {actions}
    </ProviderDetailHeader>
      : actions ? <div className="settings-detail-actions plugin-provider-actions">{actions}</div> : null}
    <ProviderDeleteConfirmation provider={provider} deletion={deletion} disabled={saving} />
    {keySetting ? <form className="settings-detail-field" onSubmit={(event) => void save(event)}>
      <label className="settings-search-field-label" htmlFor={`${provider.id}-api-key`}>{t("providers.apiKey")}</label>
      <div className="settings-detail-inline">
        <input id={`${provider.id}-api-key`} className="settings-search-input" type="password" autoComplete="off" spellCheck={false} value={apiKey} onChange={(event) => setApiKey(event.target.value)}
          placeholder={provider.configured ? t("providers.replaceKeyPlaceholder") : t("providers.keyPlaceholder", { name: provider.name })} disabled={saving || deletion.busy} />
        <Button variant="primary" type="submit" disabled={saving || deletion.busy || !apiKey.trim()}>{saving ? t("common.saving") : t("common.save")}</Button>
      </div>
      {plugin.keyHint ? <p className="settings-detail-hint">{plugin.keyHint}</p> : null}
    </form> : provider.configured ? null : <p className="settings-detail-hint">{t("providers.plugin.unavailable")}</p>}
    {error || deletion.error ? <p className="settings-note is-danger" role="alert">{deletion.error ?? error}</p> : null}
    {plugin.baseUrl ? <div className="settings-provider-connection">
      <div className="settings-provider-setting-row">
        <span className="settings-search-field-label">{t("providers.baseUrl")}</span>
        <span className="settings-provider-setting-value" title={plugin.baseUrl}>{plugin.baseUrl}</span>
        <span />
      </div>
    </div> : null}
    {/* Chat models only: a provider that only makes media has none in the model runtime. */}
    {provider.configured && provider.capabilities.includes("language") ? <ProviderModels key={modelsRevision} providerId={provider.id} /> : null}
    {provider.configured && provider.enabled !== false && plugin.model3dBalance ? <Provider3DBalance model={{ provider: provider.id, id: MODEL3D_CONNECTION_ID }} /> : null}
    {/* What its media adapter makes once the key is set: its models, and more listed from the vendor. */}
    {provider.configured ? PLUGIN_MEDIA_KINDS.filter((kind) => provider.capabilities.includes(kind)).map((kind) => <PluginMediaModels key={`${kind}-${modelsRevision}`} providerId={provider.id} providerName={provider.name} kind={kind} />) : null}
  </section>;
}

function CodexImageProviderDetail({ provider, onBack, onOpenAgents }: { provider: ProviderSummary; onBack: () => void; onOpenAgents?: () => void }) {
  const [current, setCurrent] = useState(provider);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [command, setCommand] = useState<string>();
  const [revision, setRevision] = useState(0);
  const link = useExternalLink();
  async function recheck() {
    setBusy(true); setError(undefined);
    try {
      const checked = await recheckCodexImages();
      setCurrent(checked);
      if (checked.authStatus === "signed-in") setCommand(undefined);
      setRevision((value) => value + 1);
      notifyAgentModelsChanged();
    }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  async function login() {
    setBusy(true); setError(undefined); setCommand(undefined);
    try {
      const result = await loginAgentRuntime("codex-cli");
      if (result.url) await link.open(result.url);
      if (result.command) setCommand(result.command);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  return <section className="settings-panel settings-provider-detail">
    <ProviderDetailHeader provider={current} onBack={onBack}>
      <ProviderEnableControl provider={current} label={t("codexImages.enable")} disabled={busy} onChanged={() => setRevision((value) => value + 1)} />
    </ProviderDetailHeader>
    <section className="settings-detail-section">
      <h4>{current.configured ? t("codexImages.ready") : t("codexImages.unavailable")}</h4>
      <p className="settings-detail-hint">{t("codexImages.managedOptions")}</p>
      {current.error ? <p className="settings-detail-hint">{current.error}</p> : null}
      <div className="settings-form-actions">
        <Button disabled={busy} onClick={() => void recheck()}><RefreshCw size="sm" className={busy ? "spin" : undefined} />{t("codexImages.checkAgain")}</Button>
        {current.authStatus === "signed-out" ? <Button disabled={busy} onClick={() => void login()}>{t("common.signIn")}</Button> : null}
        {onOpenAgents ? <Button onClick={onOpenAgents}>{t("agents.open")}</Button> : null}
      </div>
      {command ? <p className="settings-detail-hint">{t("codingAgents.loginCommand")} <code>{command}</code></p> : null}
      {error ? <p className="settings-note is-danger" role="alert">{error}</p> : null}
      <ExternalLinkFallback url={link.failedUrl} />
    </section>
    <ProviderImageModels key={revision} providerId="codex-cli" />
  </section>;
}

function Hyper3DProviderDetail({ provider, onBack, onRemoved }: { provider: ProviderSummary; onBack: () => void; onRemoved: () => void }) {
  const auth = useAuth();
  const userId = auth.state.status === "signed-in" ? auth.state.user.id : undefined;
  const [providers, setProviders] = useState([provider]);
  const [error, setError] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [modelsRevision, setModelsRevision] = useState(0);
  const [savingKey, setSavingKey] = useState(false);
  const deletion = useProviderDeletion("hyper3d", onRemoved);
  const refreshRef = useRef<(force?: boolean) => Promise<void>>(async () => {});
  useEffect(() => {
    let active = true, sequence = 0;
    const load = async (force = false) => {
      const revision = ++sequence;
      setRefreshing(true);
      try {
        if (force) await getCloudQuotas?.();
        const loaded = await listProviders();
        if (active && revision === sequence) { setProviders(loaded); setError(undefined); if (force) setModelsRevision((value) => value + 1); }
      } catch (cause) { if (active && revision === sequence) setError(errorMessage(cause)); }
      finally { if (active && revision === sequence) setRefreshing(false); }
    };
    refreshRef.current = load;
    const stop = followProviderSettings(load);
    return () => { active = false; stop(); };
  }, [userId]);
  const keyProvider = providers.find((item) => item.id === "hyper3d");
  const account = providers.find((item) => item.id === HYPER3D_CONNECTION_ID);
  const current = keyProvider ?? provider;
  return <section className="settings-panel settings-provider-detail">
    <ProviderDetailHeader provider={current} description={t("providers.hyper3d.description")} onBack={onBack}>
      {keyProvider?.configured ? <ProviderDeleteButton deletion={deletion} disabled={savingKey} label={t("providers.delete.removeKey")} /> : null}
      <ProviderEnableControl provider={current} disabled={deletion.busy || savingKey} onChanged={() => void refreshRef.current()} />
    </ProviderDetailHeader>
    <ProviderDeleteConfirmation provider={current} deletion={deletion} disabled={savingKey} />
    <FreeCloudAccount provider={account} refreshing={refreshing} onRefresh={() => void refreshRef.current(true)} />
    {keyProvider ? <Native3DProviderKeyForm key={String(keyProvider.configured)} provider={keyProvider} deletion={deletion} onSavingChange={setSavingKey} /> : null}
    {error ? <p className="settings-note is-danger" role="alert">{error}</p> : null}
    <ProviderModels key={`${userId}-${keyProvider?.configured}-${modelsRevision}`} providerId="hyper3d" additionalProviderId={account?.id}
      sourceLabels={{ hyper3d: keyProvider?.configured ? t("providers.hyper3d.yourKey") : t("providers.hyper3d.keyRequired"), [HYPER3D_CONNECTION_ID]: t("providers.hyper3d.freeAccount") }} />
  </section>;
}

function FreeCloudAccount({ provider, refreshing, onRefresh }: { provider?: ProviderSummary; refreshing: boolean; onRefresh: () => void }) {
  const auth = useAuth();
  const userId = auth.state.status === "signed-in" ? auth.state.user.id : undefined;
  const cloud = accountCloudState(provider?.cloud, userId);
  const needsSignIn = !userId || cloud?.availability === "sign_in_required";
  const quota = cloud?.quota;
  return <>
    <div className="settings-provider-connection">
      <div className="settings-provider-setting-row settings-provider-auth-row">
        <span className="settings-search-field-label">{t("providers.account")}</span>
        <span className="settings-provider-setting-value" title={auth.state.status === "signed-in" ? auth.state.user.email : undefined}>{auth.state.status === "signed-in" ? auth.state.user.email ?? auth.state.user.name : t("providers.ohMyGameAccount")}</span>
        {needsSignIn ? <Button onClick={auth.openSignIn}>{t("common.signIn")}</Button> : null}
      </div>
    </div>
    <section className="settings-detail-section provider-models" aria-label={t("providers.quota.title")}>
      <div className="provider-models-heading">
        <h4>{t("providers.quota.title")}</h4>
        {userId ? <IconButton size="sm" disabled={refreshing} onClick={onRefresh} label={t("providers.quota.refresh")}><RefreshCw size="sm" className={refreshing ? "spin" : undefined} aria-hidden="true" /></IconButton> : null}
      </div>
      {quota ? <CloudQuotaDetails quota={quota} /> : <p className="settings-detail-hint" role="status">{needsSignIn ? t("providers.quota.signIn") : refreshing ? t("providers.quota.checking") : cloudQuotaSummary(cloud)}</p>}
      {quota && cloud?.availability !== "ready" ? <p className="settings-detail-hint" role="status">{cloud?.availability === "personal_exhausted" ? t("providers.quota.exhausted") : cloudQuotaSummary(cloud)}</p> : null}
    </section>
  </>;
}

function FreeCloudProviderDetail({ provider, onBack }: { provider: ProviderSummary; onBack: () => void }) {
  const auth = useAuth();
  const userId = auth.state.status === "signed-in" ? auth.state.user.id : undefined;
  const [current, setCurrent] = useState(provider);
  const [modelsRevision, setModelsRevision] = useState(0);
  const [error, setError] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const refreshRef = useRef<(force?: boolean) => void>(() => {});
  useEffect(() => {
    let active = true, sequence = 0;
    const load = (force = false) => {
      const revision = ++sequence;
      setRefreshing(true);
      return (force ? getCloudQuotas?.() ?? Promise.resolve() : Promise.resolve()).then(listProviders).then((providers) => {
        if (!active || revision !== sequence) return;
        setCurrent(providers.find((item) => item.id === provider.id) ?? provider);
        setError(undefined);
        if (force) setModelsRevision((value) => value + 1);
      }).catch((cause) => { if (active && revision === sequence) setError(errorMessage(cause)); })
        .finally(() => { if (active && revision === sequence) setRefreshing(false); });
    };
    refreshRef.current = load;
    const stop = followProviderSettings(load);
    return () => { active = false; stop(); };
  }, [provider.id, userId]);
  return <section className="settings-panel settings-provider-detail">
    <ProviderDetailHeader provider={current} onBack={onBack}>
      <ProviderEnableControl provider={current} onChanged={() => refreshRef.current()} />
    </ProviderDetailHeader>
    <FreeCloudAccount provider={current} refreshing={refreshing} onRefresh={() => refreshRef.current(true)} />
    {error ? <p className="settings-note is-danger" role="alert">{error}</p> : null}
    <ProviderModels key={`${provider.id}-${userId}-${modelsRevision}`} providerId={provider.id} />
  </section>;
}

function SeedanceAuthView({ provider, onBack, onCompleted }: { provider: ProviderSummary; onBack: () => void; onCompleted: () => void }) {
  const deletion = useProviderDeletion(provider.id, onCompleted);
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [modelsRevision, setModelsRevision] = useState(0);
  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    setSaving(true);
    setError(undefined);
    try {
      await updateSeedanceApiKey(provider.id, apiKey);
      onCompleted();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }
  const inputId = `${provider.id}-api-key`;
  return (
    <section className="settings-panel settings-provider-detail">
      <ProviderDetailHeader provider={provider} onBack={onBack}>
        {provider.configured ? <><ProviderDeleteButton deletion={deletion} disabled={saving} /><ProviderEnableControl provider={provider} disabled={deletion.busy} onChanged={() => setModelsRevision((value) => value + 1)} /></> : null}
      </ProviderDetailHeader>
      <ProviderDeleteConfirmation provider={provider} deletion={deletion} disabled={saving} />
      <form className="settings-detail-field" onSubmit={(event) => void save(event)}>
        <label className="settings-search-field-label" htmlFor={inputId}>{t("providers.apiKey")}</label>
        <div className="settings-detail-inline">
          <input
            id={inputId}
            className="settings-search-input"
            type="password"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            placeholder={provider.configured ? t("providers.replaceKeyPlaceholder") : t("providers.keyPlaceholder", { name: provider.name })}
            disabled={saving || deletion.busy}
          />
          <Button variant="primary" type="submit" disabled={saving || deletion.busy || !apiKey.trim()}>
            {saving ? t("common.saving") : t("common.save")}
          </Button>
        </div>
      </form>
      {error || deletion.error ? <p className="settings-note is-danger" role="alert">{deletion.error ?? error}</p> : null}
      {provider.configured && provider.id === "volcengine-ark" ? <ProviderImageModels key={`seedream-${modelsRevision}`} providerId={provider.id} /> : null}
      {provider.configured ? <SeedanceModels key={`seedance-${modelsRevision}`} providerId={provider.id} /> : null}
    </section>
  );
}

function MinimaxAuthView({ provider, onBack, onCompleted }: { provider: ProviderSummary; onBack: () => void; onCompleted: () => void }) {
  const deletion = useProviderDeletion(provider.id, onCompleted);
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [modelsRevision, setModelsRevision] = useState(0);
  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    setSaving(true);
    setError(undefined);
    try {
      await updateMinimaxApiKey(provider.id, apiKey);
      onCompleted();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }
  const inputId = `${provider.id}-api-key`;
  return (
    <section className="settings-panel settings-provider-detail">
      <ProviderDetailHeader provider={provider} onBack={onBack}>
        {provider.configured ? <><ProviderDeleteButton deletion={deletion} disabled={saving} /><ProviderEnableControl provider={provider} disabled={deletion.busy} onChanged={() => setModelsRevision((value) => value + 1)} /></> : null}
      </ProviderDetailHeader>
      <ProviderDeleteConfirmation provider={provider} deletion={deletion} disabled={saving} />
      <form className="settings-detail-field" onSubmit={(event) => void save(event)}>
        <label className="settings-search-field-label" htmlFor={inputId}>{t("providers.apiKey")}</label>
        <div className="settings-detail-inline">
          <input
            id={inputId}
            className="settings-search-input"
            type="password"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            placeholder={provider.configured ? t("providers.replaceKeyPlaceholder") : t("providers.keyPlaceholder", { name: provider.name })}
            disabled={saving || deletion.busy}
          />
          <Button variant="primary" type="submit" disabled={saving || deletion.busy || !apiKey.trim()}>
            {saving ? t("common.saving") : t("common.save")}
          </Button>
        </div>
      </form>
      {error || deletion.error ? <p className="settings-note is-danger" role="alert">{deletion.error ?? error}</p> : null}
      {provider.configured ? <SeedanceModels key={`minimax-${modelsRevision}`} providerId={provider.id} /> : null}
    </section>
  );
}

function AudioProviderAuthView({ provider, onBack, onCompleted }: { provider: ProviderSummary; onBack: () => void; onCompleted: () => void }) {
  const [defaultVoiceId, setDefaultVoiceId] = useState<string>();
  const [distinctKeys, setDistinctKeys] = useState(false);
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const deletion = useProviderDeletion(provider.id, onCompleted);
  useEffect(() => {
    let active = true;
    void getVolcengineTtsSettings().then((settings) => { if (active) { setDefaultVoiceId(settings.defaultVoiceId); setDistinctKeys(Boolean(settings.distinctKeys)); } }).catch((cause) => { if (active) setError(errorMessage(cause)); });
    return () => { active = false; };
  }, [provider.id, provider.configured]);
  return (
    <section className="settings-panel settings-provider-detail">
      <ProviderDetailHeader provider={provider} onBack={onBack}>
        {provider.configured ? <><ProviderDeleteButton deletion={deletion} /><ProviderEnableControl provider={provider} disabled={deletion.busy} onChanged={() => setRevision((value) => value + 1)} /></> : null}
      </ProviderDetailHeader>
      <ProviderDeleteConfirmation provider={provider} deletion={deletion} />
      {error ? <p className="settings-note is-danger" role="alert">{error}</p> : null}
      <DoubaoServiceSettings key={`${provider.id}-${revision}-${defaultVoiceId ?? ""}`} provider={provider} defaultVoiceId={defaultVoiceId} distinctKeys={distinctKeys} onChanged={onCompleted} />
    </section>
  );
}

/** Doubao Speech: one key for speech synthesis and Seed Audio, a default voice, and a preview of each. */
function DoubaoServiceSettings({ provider, defaultVoiceId: savedVoiceId, distinctKeys, onChanged }: { provider: ProviderSummary; defaultVoiceId?: string; distinctKeys: boolean; onChanged: () => void }) {
  const [apiKey, setApiKey] = useState("");
  const [keyError, setKeyError] = useState<string>();
  const [savingKey, setSavingKey] = useState(false);
  const [defaultVoiceId, setDefaultVoiceId] = useState(savedVoiceId ?? "");
  const [customVoice, setCustomVoice] = useState(false);
  const [voiceError, setVoiceError] = useState<string>();
  const [savingVoice, setSavingVoice] = useState(false);

  async function saveKey(event: FormEvent): Promise<void> {
    event.preventDefault();
    setSavingKey(true);
    setKeyError(undefined);
    try {
      await updateVolcengineTtsApiKey(apiKey.trim());
      setApiKey("");
      onChanged();
    } catch (cause) { setKeyError(errorMessage(cause)); }
    finally { setSavingKey(false); }
  }
  async function saveVoice(event: FormEvent): Promise<void> {
    event.preventDefault();
    setSavingVoice(true);
    setVoiceError(undefined);
    try {
      const settings = await saveVolcengineTtsDefaultVoiceId(defaultVoiceId.trim() || null);
      setDefaultVoiceId(settings.defaultVoiceId ?? "");
    } catch (cause) { setVoiceError(errorMessage(cause)); }
    finally { setSavingVoice(false); }
  }

  const usesCustomVoice = customVoice || (Boolean(defaultVoiceId) && !findVolcengineTtsVoice(defaultVoiceId));
  const keyId = `${provider.id}-api-key`;
  return (
    <>
      {provider.configured ? (
        <form className="settings-detail-field" onSubmit={(event) => void saveVoice(event)}>
          <label className="settings-search-field-label" htmlFor="volcengine-tts-voice-select">{t("providers.defaultVoiceId")}</label>
          <div className="settings-detail-inline">
            <select
              id="volcengine-tts-voice-select"
              className="settings-search-input"
              value={usesCustomVoice ? "__custom" : defaultVoiceId}
              onChange={(event) => { const custom = event.target.value === "__custom"; setCustomVoice(custom); setDefaultVoiceId(custom ? "" : event.target.value); }}
              disabled={savingVoice}
            >
              <option value="">{t("providers.voiceNone")}</option>
              <DoubaoVoiceOptions />
              <option value="__custom">{t("providers.voiceSelectCustom")}</option>
            </select>
            {usesCustomVoice ? null : <DoubaoVoiceSample voiceId={defaultVoiceId} className="ui-button ui-button-secondary ui-button-md settings-voice-sample" />}
            <Button variant="primary" type="submit" disabled={savingVoice}>
              {savingVoice ? t("common.saving") : t("common.save")}
            </Button>
          </div>
          {usesCustomVoice ? <input
            id="volcengine-tts-voice-id"
            aria-label={t("providers.voiceIdInputLabel")}
            className="settings-search-input"
            value={defaultVoiceId}
            onChange={(event) => setDefaultVoiceId(event.target.value)}
            maxLength={AUDIO_VOICE_ID_MAX_LENGTH}
            pattern={AUDIO_VOICE_ID_PATTERN}
            placeholder={t("providers.defaultVoiceIdPlaceholder")}
            disabled={savingVoice}
          /> : null}
          {voiceError ? <p className="settings-note is-danger" role="alert">{voiceError}</p> : null}
        </form>
      ) : null}
      {provider.configured ? <>
        <DoubaoPreview kind="speech" voiceId={defaultVoiceId.trim()} disabled={provider.enabled === false} />
        <DoubaoPreview kind="seed" disabled={provider.enabled === false} />
      </> : null}
      <form className="settings-detail-field" onSubmit={(event) => void saveKey(event)}>
          <label className="settings-search-field-label" htmlFor={keyId}>{t("providers.apiKey")}</label>
          <div className="settings-detail-inline">
            <input
              id={keyId}
              className="settings-search-input"
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder={provider.configured ? t("providers.replaceKeyPlaceholder") : t("providers.keyPlaceholder", { name: provider.name })}
              disabled={savingKey}
            />
            <Button variant="primary" type="submit" disabled={savingKey || !apiKey.trim()}>
              {savingKey ? t("common.saving") : t("common.save")}
            </Button>
          </div>
          {distinctKeys ? <p className="settings-note">{t("providers.doubaoDistinctKeys")}</p> : null}
          {keyError ? <p className="settings-note is-danger" role="alert">{keyError}</p> : null}
      </form>
      {provider.configured ? <AudioModels providerId={provider.id} /> : null}
    </>
  );
}

/** A short, billable test of one Doubao Speech service: a spoken line, or a Seed Audio sound. */
function DoubaoPreview({ kind, voiceId, disabled }: { kind: "speech" | "seed"; voiceId?: string; disabled: boolean }) {
  const speech = kind === "speech";
  const [text, setText] = useState(speech ? t("providers.previewSampleText") : t("providers.seedPreviewSamplePrompt"));
  const [url, setUrl] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  async function run(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const blob = speech
        ? await previewVolcengineTtsSpeech({ text: text.trim(), ...(voiceId ? { voiceId } : {}) })
        : await previewVolcengineTtsSpeech({ model: "seed-audio-1.0", text: text.trim() });
      setUrl(URL.createObjectURL(blob));
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  const id = `doubao-${kind}-preview`;
  return (
    <section className="settings-detail-field" aria-label={speech ? t("providers.previewTitle") : t("providers.seedPreviewTitle")}>
      <label className="settings-search-field-label" htmlFor={id}>{speech ? t("providers.previewTextLabel") : t("providers.seedPreviewPromptLabel")}</label>
      <div className="settings-detail-inline">
        <input id={id} className="settings-search-input" value={text} onChange={(event) => setText(event.target.value)} maxLength={500} disabled={busy} />
        <Button variant="primary" title={speech ? t("providers.previewHint") : t("providers.seedPreviewHint")} disabled={busy || !text.trim() || disabled} onClick={() => void run()}>
          {busy ? <span className="settings-loading-inline"><Spinner size="sm" />{t("common.loading")}</span> : t("providers.previewAction")}
        </Button>
      </div>
      {url ? <audio controls src={url} className="settings-audio-preview" /> : null}
      {error ? <p className="settings-note is-danger" role="alert">{error}</p> : null}
    </section>
  );
}

function AudioModels({ providerId }: { providerId: string }) {
  const [models, setModels] = useState<AudioModel[]>();
  const [emptyMessage, setEmptyMessage] = useState(t("providers.noAudioModels"));
  const [error, setError] = useState<string>();
  useEffect(() => {
    let active = true;
    void listAudioModelCatalog().then((catalog) => {
      if (!active) return;
      const status = catalog.providers.find((provider) => provider.provider === providerId);
      setModels(catalog.models.filter((model) => model.provider === providerId));
      setEmptyMessage(status?.message ?? t("providers.noAudioModels"));
      setError(status?.state === "error" ? status.message : undefined);
    }).catch((cause) => {
      if (active) setError(errorMessage(cause));
    });
    return () => { active = false; };
  }, [providerId]);
  const groups = [
    ["speech", t("mediaDefaults.usage.speech"), (model: AudioModel) => model.capabilities.produces.includes("speech")],
    ["sound-effect", t("mediaDefaults.usage.sound-effect"), (model: AudioModel) => model.capabilities.produces.includes("sound-effect")],
    ["music", t("mediaDefaults.usage.music"), (model: AudioModel) => model.capabilities.produces.includes("music")],
    ["transcription", t("mediaDefaults.usage.transcription"), (model: AudioModel) => model.capabilities.transcribes === true],
  ] as const;

  return (
    <section className="settings-detail-section provider-models" aria-label={t("providers.audioModels")}>
      <div className="provider-models-heading">
        <h4>{t("providers.audioModels")} <small>{models?.length ?? ""}</small></h4>
      </div>
      {error ? <p className="settings-note is-danger" role="alert">{error}</p> : null}
      {models ? (
        <div className="provider-models-list provider-audio-models-list" role="list" aria-label={t("providers.audioModels")}>
          {groups.map(([kind, label, matches]) => {
            const entries = models.filter(matches);
            if (!entries.length) return null;
            return <section className="provider-audio-model-group" key={kind} aria-label={label}>
              <h5>{label} <small>{entries.length}</small></h5>
              {entries.map((model) => <div className="provider-model-row" key={model.id} role="listitem">
                <div className="provider-model-readonly">
                  <span className="provider-model-copy">
                    <strong title={model.name}>{model.name}</strong>
                    <small title={model.id}>{model.id}</small>
                  </span>
                </div>
              </div>)}
            </section>;
          })}
          {!models.length && !error ? <p className="settings-empty">{emptyMessage}</p> : null}
        </div>
      ) : !error ? <div className="settings-loading-row"><Spinner size="md" />{t("providers.loadingModels")}</div> : null}
    </section>
  );
}

function ProviderImageModels({ providerId }: { providerId: string }) {
  const [models, setModels] = useState<ImageModel[]>();
  const [emptyMessage, setEmptyMessage] = useState(t("providers.noImageModels"));
  const [error, setError] = useState<string>();
  useEffect(() => {
    let active = true;
    void listImageModelCatalog().then((catalog) => {
      if (!active) return;
      const status = catalog.providers.find((provider) => provider.provider === providerId);
      setModels(catalog.models.filter((model) => model.provider === providerId));
      setEmptyMessage(status?.message ?? t("providers.noImageModels"));
      setError(status?.state === "error" ? status.message : undefined);
    }).catch((cause) => {
      if (active) setError(errorMessage(cause));
    });
    return () => { active = false; };
  }, [providerId]);

  return (
    <section className="settings-detail-section provider-models" aria-label={t("providers.imageModels")}>
      <div className="provider-models-heading">
        <h4>{t("providers.imageModels")} <small>{models?.length ?? ""}</small></h4>
      </div>
      {error ? <p className="settings-note is-danger" role="alert">{error}</p> : null}
      {models ? (
        <div className="provider-models-list" role="list" aria-label={t("providers.imageModels")}>
          {models.map((model) => (
            <div className="provider-model-row" key={model.id} role="listitem">
              <label>
                <span className="provider-model-copy">
                  <strong title={model.name}>{model.name}</strong>
                  <small title={model.id}>{model.id}</small>
                </span>
              </label>
            </div>
          ))}
          {!models.length && !error ? <p className="settings-empty">{emptyMessage}</p> : null}
        </div>
      ) : !error ? <div className="settings-loading-row"><Spinner size="md" />{t("providers.loadingModels")}</div> : null}
    </section>
  );
}

function SeedanceModels({ providerId }: { providerId: string }) {
  const [models, setModels] = useState<VideoModel[]>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let active = true;
    void listVideoModelCatalog().then((catalog) => {
      if (active) setModels(catalog.models.filter((model) => model.provider === providerId));
    }).catch((cause) => {
      if (active) setError(errorMessage(cause));
    });
    return () => { active = false; };
  }, [providerId]);

  return (
    <section className="settings-detail-section provider-models" aria-label={t("providers.videoModels")}>
      <div className="provider-models-heading">
        <h4>{t("providers.videoModels")} <small>{models?.length ?? ""}</small></h4>
      </div>
      {error ? <p className="settings-note is-danger" role="alert">{error}</p> : null}
      {models ? (
        <div className="provider-models-list" role="list" aria-label={t("providers.videoModels")}>
          {models.map((model) => (
            <div className="provider-model-row" key={model.id} role="listitem">
              <div className="provider-model-readonly">
                <span className="provider-model-copy">
                  <strong title={model.name}>{model.name}</strong>
                  <small title={model.id}>{model.id}</small>
                </span>
              </div>
            </div>
          ))}
          {!models.length ? <p className="settings-empty">{t("providers.noVideoModels")}</p> : null}
        </div>
      ) : !error ? <div className="settings-loading-row"><Spinner size="md" />{t("providers.loadingModels")}</div> : null}
    </section>
  );
}

/**
 * Its connection can be deleted from the list as from its page: not OhMyGame's
 * free models or Codex's images, which use their sign-ins, nor a plugin's,
 * whose key is the plugin's setting.
 */
function providerRemovable(provider: ProviderSummary): boolean {
  return provider.managed !== "free_cloud" && provider.id !== "codex-cli" && !provider.plugin;
}

/** What deleting a provider's connection removes, as its page does it. */
function removeConnection(provider: ProviderSummary): Promise<void> {
  return provider.id === "elevenlabs" ? removeElevenLabsSettings() : removeProvider(provider.id);
}

/** What deleting it removes, asked before it goes. */
function deleteQuestion(provider: ProviderSummary): string {
  return `${provider.id === "hyper3d" ? t("providers.delete.hyper3d") : provider.custom ? t("providers.delete.custom") : t("providers.delete.builtIn")}${!provider.custom && provider.credentialType === "oauth" ? t("providers.delete.subscriptionKept") : ""}`;
}

function useProviderDeletion(providerId: string, onRemoved?: () => void, removeAction: () => Promise<void> = () => removeProvider(providerId)) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => { setConfirming(false); setError(undefined); }, [providerId]);
  async function remove() {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try { await removeAction(); onRemoved?.(); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  return { confirming, setConfirming, busy, error, remove };
}

function ProviderAdvanced({ children, defaultOpen = true }: { children: ReactNode; defaultOpen?: boolean }) {
  return <Disclosure className="settings-provider-advanced" summary={t("common.advanced")} defaultOpen={defaultOpen}>
    <div className="settings-form">{children}</div>
  </Disclosure>;
}

function ProviderDeleteButton({ deletion, disabled = false, label = t("providers.delete.button") }: { deletion: ReturnType<typeof useProviderDeletion>; disabled?: boolean; label?: string }) {
  return <IconButton className="settings-provider-delete" label={label} aria-expanded={deletion.confirming} disabled={deletion.busy || disabled} onClick={() => deletion.setConfirming((value) => !value)}><Trash2 size="md" /></IconButton>;
}

function ProviderDeleteConfirmation({ provider, deletion, disabled = false }: { provider: ProviderSummary; deletion: ReturnType<typeof useProviderDeletion>; disabled?: boolean }) {
  if (!deletion.confirming) return null;
  return <div className="settings-note settings-provider-delete-confirmation" role="group" aria-label={t("providers.delete.confirmation")}>
    <span>{deleteQuestion(provider)}</span>
    <span className="settings-actions">
      <Button size="sm" variant="ghost" disabled={deletion.busy} onClick={() => deletion.setConfirming(false)}>{t("common.cancel")}</Button>
      <Button size="sm" variant="danger" disabled={deletion.busy || disabled} onClick={() => void deletion.remove()}>{deletion.busy ? t("common.deleting") : provider.id === "hyper3d" ? t("providers.delete.removeKey") : t("providers.delete.button")}</Button>
    </span>
  </div>;
}

function CustomProviderDetail({ provider, onBack, onRemoved }: { provider: ProviderSummary; onBack: () => void; onRemoved: () => void }) {
  const deletion = useProviderDeletion(provider.id, onRemoved);
  const [settings, setSettings] = useState<CustomProviderDetails>();
  const [editing, setEditing] = useState<CustomProviderField>();
  const [openingEditor, setOpeningEditor] = useState(false);
  const deleting = deletion.busy;
  const [error, setError] = useState<string>();
  useEffect(() => {
    let active = true;
    void (async () => {
      let value = await getCustomProvider(provider.id);
      if (value.modelConfigurationVersion !== 2) {
        await listImageModelCatalog().catch(() => undefined);
        value = await getCustomProvider(provider.id);
      }
      if (active) setSettings(value);
    })().catch((cause) => { if (active) setError(errorMessage(cause)); });
    return () => { active = false; };
  }, [provider.id]);
  async function openEditor(field: CustomProviderField): Promise<void> {
    if (openingEditor || deleting || editing) return;
    setOpeningEditor(true);
    setError(undefined);
    try {
      // Another window may have changed the settings since the detail loaded.
      setSettings(await getCustomProvider(provider.id));
      setEditing(field);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setOpeningEditor(false); }
  }
  const fields: Array<{ field: CustomProviderField; label: string; value: string }> = settings ? [
    { field: "apiKey", label: t("providers.apiKey"), value: settings.authentication === "api_key" ? "••••••••" : t("providers.notRequired") },
    { field: "baseUrl", label: t("providers.baseUrl"), value: settings.baseUrl },
    { field: "api", label: t("providers.api"), value: PROVIDER_API_LABELS[settings.api] ?? settings.api },
  ] : [];
  // Models may override the provider URL; show one balance per distinct compatible connection.
  const balanceConnections = new Map<string, CustomProviderModel>();
  for (const model of settings?.models ?? []) {
    const config = model.usages?.["3d"];
    if (!config) continue;
    const connection = JSON.stringify([config.protocol, (config.baseUrl ?? settings!.baseUrl).replace(/\/+$/, "")]);
    if (!balanceConnections.has(connection)) balanceConnections.set(connection, model);
  }
  return <section className="settings-panel settings-provider-detail">
    <ProviderDetailHeader provider={{ ...provider, name: settings?.name ?? provider.name }} onBack={onBack}>
      <ProviderDeleteButton deletion={deletion} disabled={openingEditor || Boolean(editing)} />
      <ProviderEnableControl provider={provider} disabled={deleting} />
    </ProviderDetailHeader>
    <ProviderDeleteConfirmation provider={{ ...provider, name: settings?.name ?? provider.name }} deletion={deletion} disabled={openingEditor || Boolean(editing)} />
    {settings ? <div className="settings-provider-connection">
      {fields.map(({ field, label, value }) => <div className="settings-provider-setting-row" key={field}>
        <span className="settings-search-field-label">{label}</span>
        <span className="settings-provider-setting-value" title={field === "apiKey" ? undefined : value}>{value}</span>
        <IconButton size="sm" label={t("providers.edit", { label })} disabled={deleting || openingEditor || Boolean(editing)} onClick={() => void openEditor(field)}><Pencil size="sm" aria-hidden="true" /></IconButton>
      </div>)}
    </div> : !error ? <div className="settings-loading-row"><Spinner size="md" />{t("providers.loadingConfiguration")}</div> : null}
    {error || deletion.error ? <p className="settings-note is-danger" role="alert">{deletion.error ?? error}</p> : null}
    {provider.configured ? [...balanceConnections].map(([connection, model]) => <Provider3DBalance key={connection} model={{ provider: provider.id, id: model.id }} label={balanceConnections.size > 1 ? t("providers.apiBalance", { model: model.name }) : undefined} />) : null}
    {settings ? <CustomProviderModels settings={settings} disabled={deleting || openingEditor || Boolean(editing)} onSaved={setSettings} /> : null}
    {editing && settings ? <CustomProviderDialog settings={settings} initialFocus={editing} onClose={() => setEditing(undefined)} onSaved={(value) => { setSettings(value); setEditing(undefined); }} /> : null}
    {settings && (settings.api === "openai-responses" || settings.models.some((model) => model.api === "openai-responses")) ? <ProviderAdvanced>
      <ProviderResponsesTransport key={provider.id} providerId={provider.id} disabled={deleting || openingEditor || Boolean(editing)} />
    </ProviderAdvanced> : null}
  </section>;
}

function Native3DProviderAuthView({ provider, onBack, onCompleted }: { provider: ProviderSummary; onBack: () => void; onCompleted: () => void }) {
  const deletion = useProviderDeletion(provider.id, onCompleted);
  const [savingKey, setSavingKey] = useState(false);
  return <section className="settings-panel settings-provider-detail">
    <ProviderDetailHeader provider={provider} description={t("providers.apiKey")} onBack={onBack}>
      {provider.configured ? <><ProviderDeleteButton deletion={deletion} disabled={savingKey} /><ProviderEnableControl provider={provider} disabled={deletion.busy || savingKey} /></> : null}
    </ProviderDetailHeader>
    <ProviderDeleteConfirmation provider={provider} deletion={deletion} disabled={savingKey} />
    <Native3DProviderKeyForm provider={provider} deletion={deletion} onSaved={onCompleted} onSavingChange={setSavingKey} />
    {provider.configured ? <ProviderModels providerId={provider.id} /> : null}
  </section>;
}

function Native3DProviderKeyForm({ provider, deletion, onSaved, onSavingChange }: { provider: ProviderSummary; deletion: ReturnType<typeof useProviderDeletion>; onSaved?: () => void; onSavingChange?: (saving: boolean) => void }) {
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    setSaving(true);
    onSavingChange?.(true);
    setError(undefined);
    try {
      await updateModel3DProviderApiKey(provider.id, apiKey);
      setApiKey("");
      onSaved?.();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
      onSavingChange?.(false);
    }
  }

  return <>
    <form className="settings-detail-field" onSubmit={(event) => void save(event)}>
      <div className="provider-models-heading">
        <label className="settings-search-field-label" htmlFor={`${provider.id}-api-key`}>{provider.id === "hyper3d" ? t("providers.hyper3d.yourKey") : t("providers.apiKey")}</label>
      </div>
      <div className="settings-detail-inline">
        <input id={`${provider.id}-api-key`} className="settings-search-input" type="password" autoComplete="off" spellCheck={false} value={apiKey} onChange={(event) => setApiKey(event.target.value)}
          placeholder={provider.configured ? t("providers.replaceKeyPlaceholder") : t("providers.keyPlaceholder", { name: provider.name })} disabled={saving || deletion.busy} />
        <Button variant="primary" type="submit" disabled={saving || deletion.busy || !apiKey.trim()}>{saving ? t("common.saving") : t("common.save")}</Button>
      </div>
    </form>
    {provider.id === "hyper3d" ? <p className="settings-detail-hint">{t("providers.hyper3d.keyHint")}</p> : null}
    {provider.configured ? <Provider3DBalance model={{ provider: provider.id, id: MODEL3D_CONNECTION_ID }} /> : null}
    {error || deletion.error ? <p className="settings-note is-danger" role="alert">{deletion.error ?? error}</p> : null}
  </>;
}

function authMethodLabel(method: ModelProviderSummary["methods"][number]): string {
  if (method.type === "api_key" && method.label.endsWith(" API key")) {
    return t("providers.connect.providerApiKey", { name: method.label.slice(0, -" API key".length) });
  }
  if (method.type === "api_key" && method.label === "API key") return t("providers.apiKey");
  if (method.type === "oauth" && method.label.startsWith("Sign in with ")) {
    return t("providers.connect.signInWith", { name: method.label.slice("Sign in with ".length) });
  }
  return method.label;
}

function oauthHint(providerId: string): string {
  if (providerId === "openai") return t("providers.connect.oauthHintOpenAI");
  if (providerId === "anthropic") return t("providers.connect.oauthHintAnthropic");
  return t("providers.connect.oauthHint");
}

function AuthMethodChoice({ provider, onBack, onChoose }: { provider: ModelProviderSummary; onBack: () => void; onChoose: (method: ModelAuthMethod) => void }) {
  return (
    <section className="settings-panel settings-provider-detail">
      <ProviderDetailHeader provider={provider} onBack={onBack} />
      <div className="settings-detail-section">
        <DetailSectionHeader title={t("providers.connect.title")} description={t("providers.connect.description")} />
        <AuthMethodList provider={provider} onChoose={onChoose} />
      </div>
    </section>
  );
}

/** The ways to connect a provider, one row each: a sign-in, an API key. */
function AuthMethodList({ provider, onChoose, disabled = false }: { provider: ModelProviderSummary; onChoose: (method: ModelAuthMethod) => void; disabled?: boolean }) {
  return (
    <div className="settings-method-list">
      {provider.methods.map((method) => {
        const Icon = method.type === "oauth" ? UserRound : Code2;
        return (
          <button className="settings-method-row" type="button" key={method.type} disabled={disabled} onClick={() => onChoose(method.type)}>
            <span className="settings-method-icon"><Icon size={15} /></span>
            <span className="settings-method-copy">
              <strong>{authMethodLabel(method)}</strong>
              <small>{method.type === "oauth" ? oauthHint(provider.id) : t("providers.connect.apiKeyHint")}</small>
            </span>
            <ChevronRight size="sm" />
          </button>
        );
      })}
    </div>
  );
}

function ConnectedProvider({ provider, onBack, onRemoved }: { provider: ProviderSummary; onBack: () => void; onRemoved: () => void }) {
  const deletion = useProviderDeletion(provider.id, onRemoved);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [editing, setEditing] = useState<ModelAuthMethod | "endpoint">();
  const [credentialType, setCredentialType] = useState(provider.credentialType ?? "api_key");
  const [chatConnected, setChatConnected] = useState(provider.languageConfigured ?? provider.configured);
  const [imageConnected, setImageConnected] = useState(provider.imageConfigured ?? false);
  const displayedProvider = provider.id === "openai" ? { ...provider, configured: chatConnected || imageConnected, languageConfigured: chatConnected, imageConfigured: imageConnected, credentialType: chatConnected ? credentialType : undefined } : provider;
  const [modelsRevision, setModelsRevision] = useState(0);
  const endpoint = useProviderEndpoint(provider.id);
  function edit(setting: ModelAuthMethod | "endpoint"): void {
    setNotice(undefined);
    setError(undefined);
    setEditing(setting);
  }
  function completeAuth(method: ModelAuthMethod): void {
    setChatConnected(true);
    setCredentialType(method);
    setEditing(undefined);
    setModelsRevision((value) => value + 1);
    setNotice(method === "oauth" ? t("providers.notice.oauth") : t("providers.notice.apiKey"));
  }
  async function saveEndpoint(event: FormEvent): Promise<void> {
    event.preventDefault();
    setError(undefined);
    setNotice(undefined);
    try {
      await endpoint.save();
      notifyAgentModelsChanged();
      setEditing(undefined);
      setNotice(t("providers.notice.baseUrl"));
      setModelsRevision((value) => value + 1);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }
  const displayedError = deletion.error ?? error ?? endpoint.error;
  // Only API keys can go through a proxy; a ChatGPT sign-in always talks to OpenAI directly.
  const showsEndpoint = chatConnected && endpoint.supported && credentialType !== "oauth";
  const canEditKey = chatConnected && credentialType !== "oauth" && provider.methods.some((method) => method.type === "api_key");
  const alternateMethod = chatConnected && provider.methods.length > 1 ? provider.methods.find((method) => method.type !== credentialType)?.type : undefined;
  const oauthMethod = provider.methods.find((method) => method.type === "oauth");
  const oauthName = oauthMethod?.label.startsWith("Sign in with ") ? oauthMethod.label.slice("Sign in with ".length) : undefined;
  const authEditor = editing === "api_key" || editing === "oauth" ? <div className="settings-provider-setting-editor"><ActiveProviderAuth provider={{ ...provider, configured: chatConnected }} method={editing} inline onBack={() => setEditing(undefined)} onCompleted={() => completeAuth(editing)} onFailed={(message) => { setEditing(undefined); setError(message); }} /></div> : null;
  const showsTransport = provider.id === "openai" && chatConnected;
  return (
    <section className="settings-panel settings-provider-detail">
      <ProviderDetailHeader provider={displayedProvider} onBack={onBack}>
        {displayedProvider.configured ? <><ProviderDeleteButton deletion={deletion} disabled={Boolean(editing) || endpoint.saving} /><ProviderEnableControl provider={displayedProvider} disabled={deletion.busy} onChanged={() => setModelsRevision((value) => value + 1)} /></> : null}
      </ProviderDetailHeader>
      {displayedProvider.configured ? <ProviderDeleteConfirmation provider={{ ...displayedProvider, credentialType: chatConnected ? credentialType : undefined }} deletion={deletion} disabled={Boolean(editing) || endpoint.saving} /> : null}
      {!chatConnected ? <div className="settings-detail-section"><DetailSectionHeader title={t("openAIImages.chatTitle")} description={t("openAIImages.chatHint")} />{editing === "api_key" || editing === "oauth" ? authEditor : <AuthMethodList provider={provider} disabled={Boolean(editing) || deletion.busy} onChoose={edit} />}</div> : null}
      {chatConnected ? <section className="settings-detail-section" aria-label={t("providers.connection.title")}>
        <div className="provider-models-heading">
          <h4>{t("providers.connection.title")}</h4>
          {alternateMethod ? <div className="provider-models-heading-actions">
            <Button disabled={Boolean(editing) || deletion.busy} onClick={() => edit(alternateMethod)}>{alternateMethod === "oauth" ? t("providers.useBrowserSignIn") : t("providers.useApiKey")}</Button>
          </div> : null}
        </div>
        <div className="settings-provider-connection">
          {credentialType === "oauth" ? <div className="settings-provider-setting-row settings-provider-auth-row">
            <span className="settings-search-field-label">{t("providers.signIn")}</span>
            <span className="settings-provider-setting-value">{oauthName ? t("providers.connection.signedInWith", { name: oauthName }) : t("providers.connection.signedIn")}</span>
            {oauthMethod ? <Button disabled={Boolean(editing) || deletion.busy} onClick={() => edit("oauth")}>{t("providers.connection.reconnect")}</Button> : <span />}
          </div> : <div className="settings-provider-setting-row">
            <span className="settings-search-field-label">{t("providers.apiKey")}</span>
            <span className="settings-provider-setting-value" aria-label={t("providers.apiKeyConfigured")}>••••••••</span>
            {canEditKey ? <IconButton size="sm" label={t("providers.editApiKey")} aria-expanded={editing === "api_key"} disabled={Boolean(editing) || deletion.busy} onClick={() => edit("api_key")}><Pencil size="sm" aria-hidden="true" /></IconButton> : <span />}
          </div>}
          {authEditor}
        </div>
      </section> : null}
      {displayedError ? <p className="settings-note is-danger" role="alert">{displayedError}</p> : null}
      {notice ? <p className="settings-note is-success" role="status">{notice}</p> : null}
      {chatConnected ? <ProviderModels key={modelsRevision} providerId={provider.id} /> : null}
      {provider.id === "openai" ? <OpenAIImageModels revision={modelsRevision} disabled={deletion.busy || Boolean(editing)} onChanged={setImageConnected} /> : provider.capabilities.includes("image") ? <ProviderImageModels key={`images-${modelsRevision}`} providerId={provider.id} /> : null}
      {showsEndpoint || showsTransport ? <ProviderAdvanced>
        {showsEndpoint ? <section aria-label={t("providers.baseUrlSettings")}>
          <div className="settings-provider-setting-row">
            <span className="settings-search-field-label">{t("providers.baseUrl")}</span>
            <span className="settings-provider-setting-value" title={endpoint.savedBaseUrl}>{endpoint.loading ? t("common.loading") : endpoint.savedBaseUrl || t("providers.unavailable")}</span>
            <IconButton size="sm" label={t("providers.editBaseUrl")} aria-expanded={editing === "endpoint"} disabled={Boolean(editing) || endpoint.loading || deletion.busy} onClick={() => edit("endpoint")}><Pencil size="sm" aria-hidden="true" /></IconButton>
          </div>
          {editing === "endpoint" ? <form className="settings-provider-setting-editor settings-detail-section" onSubmit={(event) => void saveEndpoint(event)}>
            <BaseUrlField endpoint={endpoint} />
            <div className="settings-form-actions">
              <Button disabled={endpoint.saving} onClick={() => { endpoint.reset(); setEditing(undefined); setError(undefined); }}>{t("common.cancel")}</Button>
              <Button variant="primary" type="submit" disabled={endpoint.loading || endpoint.saving || !endpoint.baseUrl.trim() || !endpoint.dirty}>{endpoint.saving ? t("common.saving") : t("common.save")}</Button>
            </div>
          </form> : null}
        </section> : null}
        {showsTransport ? <ProviderResponsesTransport providerId={provider.id} disabled={deletion.busy || Boolean(editing)} /> : null}
      </ProviderAdvanced> : null}
    </section>
  );
}

export function ActiveProviderAuth({ provider, method, inline = false, onBack, onCompleted, onFailed }: { provider: ModelProviderSummary; method: ModelAuthMethod; inline?: boolean; onBack: () => void; onCompleted: () => void; onFailed?: (error: string) => void }) {
  const auth = useModelProviderAuth({ providerId: provider.id, method, onCompleted, onCancelled: onBack, onFailed });
  const { prompt, notification, external } = auth;
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState<string>();
  const endpoint = useProviderEndpoint(inline && provider.configured ? "" : provider.id);
  const editingKey = inline && provider.configured && method === "api_key";
  const apiKeyMethod = provider.methods.find((candidate) => candidate.type === "api_key");
  // Translate the SDK's standard key prompt, keeping multi-step/custom auth instructions intact.
  const standardKeyPrompt = method === "api_key" && prompt?.value.type === "secret"
    && apiKeyMethod && (apiKeyMethod.label === "API key" || apiKeyMethod.label.endsWith(" API key"))
    && prompt.value.message === `Enter ${apiKeyMethod.label}`;
  // A proxy Base URL only applies to API keys; never send a ChatGPT sign-in through it.
  const editsEndpoint = endpoint.supported && method === "api_key";
  const cancel = auth.cancel;

  useEffect(() => { setAnswer(""); }, [prompt?.id]);

  async function respond(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!prompt || auth.responding) return;
    const value = prompt.value.type === "select" ? answer || prompt.value.options[0]?.id || "" : answer;
    setError(undefined);
    try {
      if (editsEndpoint) await endpoint.save();
      await auth.respond(value);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }

  const displayedError = error ?? auth.error ?? endpoint.error;
  // Browser sign-in also offers pasting the redirect URL, in case the callback never reaches the app.
  const browserFallback = prompt?.value.type === "manual_code" && Boolean(external);
  return (
    <section className={inline ? undefined : "settings-panel settings-provider-detail"}>
      {!inline ? <ProviderDetailHeader provider={provider} onBack={() => void cancel()} /> : null}
      {prompt && !browserFallback ? (
        <form className="settings-detail-section" onSubmit={(event) => void respond(event)}>
          {editsEndpoint ? <BaseUrlField endpoint={endpoint} /> : null}
          <label className="settings-detail-field">
            <span className="settings-search-field-label">{editingKey && prompt.value.type === "secret" ? t("providers.newApiKey") : standardKeyPrompt ? t("providers.connect.enterApiKey", { name: provider.name }) : prompt.value.message}</span>
            {prompt.value.type === "select" ? (
              <select className="settings-search-input" value={answer || prompt.value.options[0]?.id || ""} onChange={(event) => setAnswer(event.target.value)}>
                {prompt.value.options.map((option) => <option value={option.id} key={option.id}>{option.label}</option>)}
              </select>
            ) : (
              <input className="settings-search-input" type={prompt.value.type === "secret" ? "password" : "text"} value={answer} placeholder={editingKey && prompt.value.type === "secret" ? t("providers.replaceKeyPlaceholder") : standardKeyPrompt ? t("providers.keyPlaceholder", { name: provider.name }) : prompt.value.placeholder} onChange={(event) => setAnswer(event.target.value)} autoFocus autoComplete={prompt.value.type === "secret" ? "new-password" : "off"} spellCheck={false} />
            )}
          </label>
          <div className="settings-form-actions">
            <Button onClick={() => void cancel()}>{t("common.cancel")}</Button>
            <Button variant="primary" type="submit" disabled={auth.responding || endpoint.loading || endpoint.saving || (editsEndpoint && !endpoint.baseUrl.trim()) || (prompt.value.type !== "select" && !prompt.value.optional && !answer.trim())}>{editingKey && prompt.value.type === "secret" ? t("providers.saveKey") : t("common.continue")}</Button>
          </div>
        </form>
      ) : (
        <div className="settings-detail-section">
          <div className="settings-detail-status settings-detail-waiting">
            <Spinner size="md" />
            <span className="settings-detail-status-copy">
              <strong>{method === "oauth" ? t("providers.waitingSignIn") : t("providers.preparing")}</strong>
              <small>{external && method === "oauth" ? t("providers.finishInBrowser") : notificationText(notification)}</small>
            </span>
          </div>
          {notification?.type === "device_code" ? <div className="settings-device-code">{notification.userCode}</div> : null}
          <div className="settings-form-actions">
            <Button onClick={() => void cancel()}>{t("common.cancel")}</Button>
            {external ? <Button variant="primary" onClick={() => void auth.openBrowser(external)}><ExternalLink size="sm" />{method === "oauth" ? t("providers.openBrowserAgain") : t("providers.openBrowser")}</Button> : null}
          </div>
          <ExternalLinkFallback url={auth.openFailedUrl} />
          {browserFallback && prompt ? (
            <form className="settings-detail-field settings-auth-fallback" onSubmit={(event) => void respond(event)}>
              <label className="settings-detail-hint" htmlFor="model-auth-redirect">{t("providers.redirectHint")}</label>
              <div className="settings-detail-inline">
                <input id="model-auth-redirect" className="settings-search-input" value={answer} placeholder={prompt.value.type === "manual_code" ? prompt.value.placeholder : undefined} onChange={(event) => setAnswer(event.target.value)} spellCheck={false} />
                <Button type="submit" disabled={auth.responding || !answer.trim()}>{t("common.continue")}</Button>
              </div>
            </form>
          ) : null}
        </div>
      )}
      {displayedError ? <p className="settings-note is-danger" role="alert">{displayedError}</p> : null}
    </section>
  );
}

function ProviderDetailHeader({ provider, onBack, children, description }: { provider: ModelProviderSummary; onBack: () => void; children?: ReactNode; description?: string }) {
  return (
    <SettingsDetailHead mark={<ProviderMark provider={provider} />} title={provider.name} description={description ?? providerDescription(provider)} onBack={onBack} backLabel={t("settings.providers.back")}>
      {children}
    </SettingsDetailHead>
  );
}

function ProviderEnableControl({ provider, onChanged, disabled = false, label }: { provider: ProviderSummary; onChanged?: () => void; disabled?: boolean; label?: string }) {
  const [enabled, setEnabled] = useState(provider.enabled !== false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => { setEnabled(provider.enabled !== false); }, [provider.id, provider.enabled]);
  async function toggle(next: boolean): Promise<void> {
    if (busy) return;
    const previous = enabled;
    setEnabled(next);
    setBusy(true);
    setError(undefined);
    try { setEnabled((await setProviderEnabled(provider.id, next)).enabled !== false); onChanged?.(); }
    catch (cause) { setEnabled(previous); setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  return <span className="settings-provider-enable-control" title={enabled ? t("providers.availableForRequests") : t("providers.disabledKept")}>
    <small className="settings-muted">{enabled ? t("common.enabled") : t("common.disabled")}</small>
    <Switch label={label ?? t("providers.enableProvider", { name: provider.name })} checked={enabled} disabled={busy || disabled} onChange={(next) => void toggle(next)} />
    {error ? <span className="settings-provider-enable-error" role="alert">{error}</span> : null}
  </span>;
}

function DetailSectionHeader({ title, description }: { title: string; description: string }) {
  return <div className="settings-search-section-header"><h4>{title}</h4><p>{description}</p></div>;
}

function BaseUrlField({ endpoint }: { endpoint: ReturnType<typeof useProviderEndpoint> }) {
  return (
    <div className="settings-detail-field">
      <label className="settings-search-field-label" htmlFor="model-provider-base-url">{t("providers.baseUrl")}</label>
      <div className="settings-detail-inline">
        <input id="model-provider-base-url" className="settings-search-input" value={endpoint.baseUrl} onChange={(event) => endpoint.setBaseUrl(event.target.value)} disabled={endpoint.loading || endpoint.saving} spellCheck={false} />
      </div>
      <small className="settings-detail-hint">{t("providers.baseUrlHint")}</small>
    </div>
  );
}

function useProviderEndpoint(providerId: string) {
  const supported = providerId === "openai";
  const [baseUrl, setBaseUrl] = useState("");
  const [savedBaseUrl, setSavedBaseUrl] = useState("");
  const [loading, setLoading] = useState(supported);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!supported) return;
    let active = true;
    void getOpenAIEndpointSettings().then((settings) => {
      if (!active) return;
      setBaseUrl(settings.baseUrl);
      setSavedBaseUrl(settings.baseUrl);
    }).catch((cause) => {
      if (active) setError(errorMessage(cause));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [supported]);

  async function save(): Promise<void> {
    if (!supported) return;
    setSaving(true);
    setError(undefined);
    try {
      const settings = await updateOpenAIEndpointSettings(baseUrl.trim());
      setBaseUrl(settings.baseUrl);
      setSavedBaseUrl(settings.baseUrl);
    } finally {
      setSaving(false);
    }
  }

  return { supported, baseUrl, savedBaseUrl, setBaseUrl, reset: () => setBaseUrl(savedBaseUrl), dirty: baseUrl.trim() !== savedBaseUrl, loading, saving, error, save };
}

function providerDescription(provider: Pick<CatalogueProvider, "id" | "methods" | "custom" | "preset" | "managed" | "plugin" | "installs" | "listing">): string {
  // A plugin's provider says how it connects, as a built-in one does, not where it comes from.
  if (provider.plugin) return provider.plugin.keySetting ? t("providers.apiKey") : t("providers.description.noKey");
  if (provider.installs) return provider.listing?.description ?? t("providers.apiKey");
  if (provider.id === "codex-cli") return t("codexImages.description");
  if (provider.id === "hyper3d") return t("providers.description.hyper3d");
  // Ark's two providers sell the same models in different regions, with separate accounts.
  if (provider.id === "volcengine-ark") return t("providers.description.volcengineArk");
  if (provider.id === "byteplus-modelark") return t("providers.description.byteplusModelArk");
  if (provider.id === "volcengine-tts") return t("providers.description.doubaoSpeech");
  if (provider.managed) return t("providers.group.free");
  if (isLocalModelProvider(provider)) return t("providers.description.local");
  if (provider.custom) return t("providers.description.custom");
  const oauth = provider.methods.some((method) => method.type === "oauth");
  const apiKey = provider.methods.some((method) => method.type === "api_key");
  if (oauth && apiKey) return t("providers.description.oauthOrKey");
  if (oauth) return t("providers.browserSignIn");
  return t("providers.apiKey");
}

function providerStatus(provider: ProviderSummary): string {
  if (provider.status === "connected") return t("providers.status.connected");
  if (provider.status === "connecting") return t("providers.status.checking");
  if (provider.status === "error") return t("providers.status.failed");
  return t("providers.status.notConfigured");
}

function providerAction(provider: ProviderSummary): string {
  if (provider.status === "connected") return t("providers.action.manage");
  if (provider.status === "connecting") return t("providers.status.checking");
  if (provider.status === "error") return t("common.retry");
  return t("providers.action.connect");
}

function notificationText(notification: ModelAuthNotification | undefined): string {
  if (!notification) return t("providers.auth.starting");
  if (notification.type === "device_code") return t("providers.auth.deviceCode");
  if (notification.type === "auth_url") return notification.instructions ?? t("providers.auth.complete");
  return notification.message;
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
