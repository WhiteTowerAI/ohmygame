// Settings → Providers, as OhMyGame's (models-settings.tsx): the default model for each kind of media, then one list
// of the companies whose keys give OhMyGame its models (`omg provider list`), and installed plugins that make media.
// Each opens a page of its own (/settings/providers/<id>): its key, its models and the plugin that makes its media.
// A model service's plugin page shows the same page as its Settings.
import { type FormEvent, type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { relayModelKind, usdQuotas } from "@omg/protocol";
import type { ProviderAuthEvent, ProviderAuthMethodType, ProviderAuthNotification, ProviderAuthPrompt, RelayModel, RelayStateSnapshot } from "@omg/protocol";
import { navigate } from "../app.tsx";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { ago, engine, onEvents, onNewEvents, pluginSecretTitle, pluginTitle, useCanManageHost } from "../engine.ts";
import { type Language, language, t, type Words, wordsIn } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { ArrowRight, Ban, Box, ChevronLeft, ChevronRight, CirclePlus, Code2, Copy, ExternalLink, Eye, Film, Image, Music2, Pencil, Plus, RefreshCw, Search, SlidersHorizontal, Sparkles } from "../icons.ts";
import { Alert, Badge, Button, Checkbox, Dialog, Disclosure, Empty, Field, IconButton, Input, Loading, SearchInput, Select, Spinner, Switch, Tabs, Tooltip, useConfirm, useToast } from "../ui/index.ts";
import { openSignIn, useUser } from "./account.tsx";
import { EditableRow, failure, Group, Row, SettingsMark, useConfig } from "./settings-shared.tsx";
import { type AgentRow, agentStateOf, setAgentShown } from "./settings-agents.tsx";
import { PluginTile } from "../plugin-tile.tsx";
import { pluginPagePath, useInstalledPlugins } from "../plugin-pages.tsx";
import { AGGREGATOR_PROVIDERS, displayModelName, mediaModelName, modelVendorLabel } from "../providers/icons.ts";
import { ProviderMark } from "../providers/mark.tsx";
import { MediaModelPicker, MediaProviderMark } from "./media-model-picker.tsx";
import { runPluginUpdate } from "./plugin-dialogs.tsx";
import { PluginPanel } from "./plugin-panel.tsx";
import { type PluginEndpointRow, PluginEndpointsSection, type PluginEndpointsSpec } from "./plugin-endpoints.tsx";
import {
  includedQuotaMeter,
  money,
  openPlansDialog,
  paymentIssueStatusLabel,
  refreshAccountBilling,
  refreshOhMyGameModels,
  useAccountBilling,
  useGatewaySnapshot,
  wholeMoney,
} from "../relay-store.ts";
import {
  ALL_CUSTOM_APIS,
  AddCustomModelDialog,
  CustomModelDialog,
  CustomProviderDialog,
  EditCustomConnectionDialog,
  LOCAL_PROVIDER_PRESETS,
  RefreshCustomModelsDialog,
  effectiveModelUsages,
  formatTokenCount,
  imageProtocolShortLabel,
  videoProtocolShortLabel,
  type CustomModelConfig,
  type CustomPresetId,
  type CustomProviderSummary,
  providerName as nameOf,
  ownsKey,
  providerKeyLink,
  type LocalProviderPreset,
} from "./custom-provider.tsx";

const MEDIA = ["image", "video", "3d", "audio"] as const;
const KINDS = ["language", "image", "video", "3d", "audio"] as const;
type Kind = (typeof KINDS)[number];
type ModelProvider = CustomProviderSummary;

/** Parses `?kind=<language|image|video|3d|audio>` from `/settings/providers` query strings. */
export function parseProviderKind(search: string): Kind | undefined {
  const value = new URLSearchParams(search).get("kind")?.trim().toLowerCase();
  return value && (KINDS as readonly string[]).includes(value) ? (value as Kind) : undefined;
}

const POPULAR_BY_LANG: Record<Language, readonly string[]> = {
  en: ["openai", "anthropic", "google", "deepseek", "github-copilot", "meshy", "tripo", "fal", "elevenlabs"],
  "zh-CN": ["deepseek", "moonshotai-cn", "kimi-coding", "zhipu", "minimax-cn", "qwen-token-plan-cn", "volcengine", "openai", "anthropic", "google"],
};

const pagePath = (provider: ModelProvider) => `/settings/providers/${encodeURIComponent(provider.id)}`;
const refreshToastTitle = (added: number, removed: number) =>
  added && removed
    ? t("settings.providerModelsUpdated", { added, removed })
    : added
      ? t("settings.providerNewModels", { count: added })
      : removed
        ? t("settings.providerRemovedModels", { count: removed })
        : t("settings.providerNoNewModels");

interface Listed {
  name: string;
  label?: string;
  detail?: string;
  default?: boolean;
}

/** `detail`: one provider's page. */
export function Providers({ detail }: { detail?: string }) {
  return detail === "ohmygame" ? <OhMyGameProviderDetail /> : detail ? <ProviderDetail key={detail} id={detail} /> : <ProviderList />;
}

function ProviderList() {
  const local = useCanManageHost();
  const config = useConfig();
  const [models, setModels] = useState<Record<string, Listed[]>>();
  const [providers, setProviders] = useState<ModelProvider[]>();
  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [togglingAgent, setTogglingAgent] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const [kind, setKind] = useState<"all" | "added" | Kind>(() => parseProviderKind(location.search) ?? "all");
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState<"custom" | CustomPresetId>();
  const [moreOpen, setMoreOpen] = useState(false);
  const [own, setOwn] = useState<OwnModels>();
  const catalogueRef = useRef<HTMLElement>(null);
  // Whether CLI image generators are on; undefined when their CLI isn't installed.
  const [codexImage, setCodexImage] = useState<boolean>();
  const [antigravityImage, setAntigravityImage] = useState<boolean>();
  const user = useUser();
  const ownGateway = useGatewaySnapshot(own?.signedIn ? user?.id : undefined);
  const installedPlugins = useInstalledPlugins();
  useEffect(() => {
    const sync = () => {
      if (location.pathname !== "/settings/providers") return;
      setKind(parseProviderKind(location.search) ?? "all");
    };
    addEventListener("popstate", sync);
    return () => removeEventListener("popstate", sync);
  }, []);
  const chooseKind = (next: "all" | "added" | Kind) => {
    setKind(next);
    if (location.search) {
      const params = new URLSearchParams(location.search);
      if (next === "all" || next === "added") params.delete("kind");
      else params.set("kind", next);
      const nextSearch = params.toString();
      const nextUrl = nextSearch ? `${location.pathname}?${nextSearch}` : location.pathname;
      if (nextUrl !== `${location.pathname}${location.search}`) history.replaceState(null, "", nextUrl);
    }
  };
  const load = useCallback(async () => {
    try {
      const [listed, offered, loadedAgents] = await Promise.all([
        engine.run("models", {}),
        engine.run("providers", {}),
        engine.run("agents", {}).catch(() => undefined),
      ]);
      const lists = listed.data as { media: { media: string; models: Listed[] }[]; codexImage?: boolean; antigravityImage?: boolean };
      setModels(Object.fromEntries(lists.media.map((list) => [list.media, list.models])));
      setCodexImage(lists.codexImage);
      setAntigravityImage(lists.antigravityImage);
      setProviders((offered.data as { providers: ModelProvider[] }).providers);
      setOwn((offered.data as { ohmygame?: OwnModels }).ohmygame);
      if (loadedAgents) setAgents((loadedAgents.data as { agents: AgentRow[] }).agents);
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, []);
  // Signing in or out changes OhMyGame's models; the engine says when it has them.
  useEffect(() => void load(), [load, user?.id]);
  useEffect(() => onNewEvents((event) => (event.type === "providers.changed" || event.type === "plugin.changed" || event.type === "catalog.changed") && void load()), [load]);
  const error = failed ?? config.failed;
  // Defaults matter once some model can be picked: from a provider, the OhMyGame app, or one set before.
  const hasModels = MEDIA.some((media) => models?.[media]?.length || config.value(`gen.${media}`));
  // A custom provider is added whether or not it has a key (a model on this computer needs none).
  const added = providers?.filter((provider) => provider.set || provider.custom) ?? [];
  const installedAgents = agents.filter((agent) => agent.installed && agent.name !== "pi");
  const readyAgents = installedAgents.filter((agent) => !agent.hidden && !agent.needs);
  const addedCount = added.length + readyAgents.length + (own?.signedIn ? 1 : 0) + (codexImage ? 1 : 0) + (antigravityImage ? 1 : 0);
  // Added goes with the last provider in it.
  const shown = kind === "added" && !addedCount ? "all" : kind;
  const words = query.trim().toLowerCase();
  const found = (text: string) => !words || text.toLowerCase().includes(words);
  const matches = (provider: ModelProvider) =>
    (shown === "all" || shown === "added" || provider.kinds.includes(shown)) &&
    found(`${nameOf(provider)} ${provider.id} ${provider.gateway ? t("settings.providerGateway") : ""}`);
  const shownAgents = (shown === "added" ? readyAgents : shown === "all" || shown === "language" ? installedAgents : []).filter((agent) =>
    found(`${agent.title} ${agent.name} ${t("settings.providerAgents")} ${t("settings.providerKinds.language")}`),
  );
  const rest = (providers ?? []).filter((provider) => !added.includes(provider) && shown !== "added" && matches(provider));
  const localPresets = (Object.values(LOCAL_PROVIDER_PRESETS) as LocalProviderPreset[]).filter(
    (preset) =>
      local &&
      shown !== "added" &&
      (shown === "all" || shown === "language") &&
      !providers?.some((provider) => provider.custom?.preset === preset.preset || provider.id === preset.preset) &&
      found(`${preset.name} ${preset.preset} ${t("settings.providerLocal")}`),
  );
  const customNames = (providers ?? []).filter((provider) => Boolean(provider.custom)).map((provider) => provider.title);
  const grouped = !words && (shown === "all" || shown === "language") && rest.length > 10;
  const gateways = grouped ? rest.filter((provider) => provider.gateway) : [];
  const lang = language();
  const popularOrder = POPULAR_BY_LANG[lang];
  const popularIds = new Set(popularOrder);
  const popular = grouped
    ? rest
        .filter((provider) => !provider.gateway && popularIds.has(provider.id))
        .sort((a, b) => popularOrder.indexOf(a.id) - popularOrder.indexOf(b.id))
    : [];
  const more = grouped
    ? rest
        .filter((provider) => !provider.gateway && !popularIds.has(provider.id))
        .sort((a, b) => nameOf(a).localeCompare(nameOf(b), lang))
    : [];
  const tabs = [
    { value: "all" as const, label: t("settings.providerFilter.all") },
    ...(addedCount ? [{ value: "added" as const, label: t("settings.providerFilter.added"), count: addedCount }] : []),
    ...KINDS.map((each) => ({ value: each, label: t(`settings.providerKinds.${each}`) })),
  ];
  const providerNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const provider of providers ?? []) {
      const label = nameOf(provider);
      names.set(provider.id, label);
      if (provider.plugin) names.set(provider.plugin, label);
    }
    return names;
  }, [providers]);
  const mark = (model: Listed) => {
    const provider = model.name.split("/")[0]!;
    return (
      <MediaProviderMark
        provider={provider}
        model={model.name}
        name={providerNames.get(provider) ?? provider}
        plugin={installedPlugins.get(provider)}
      />
    );
  };
  const defaults = hasModels ? (
      <Group title={t("settings.models")}>
        {MEDIA.map((media) => {
          const list = models?.[media] ?? [];
          const rawCurrent = config.value(`gen.${media}`);
          const current = rawCurrent?.trim().toLowerCase() === "off" ? "off" : (rawCurrent ?? "");
          if (models && !list.length && !current) {
            const href = `/settings/providers?kind=${encodeURIComponent(media)}`;
            return (
              <Row key={media} compact title={t(`settings.media.${media}`)}>
                <a
                  href={href}
                  className="ui-button ui-button-ghost ui-button-sm"
                  aria-label={t("settings.providerConnectFor", { kind: t(`settings.media.${media}`) })}
                  onClick={(event) => {
                    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
                    event.preventDefault();
                    setQuery("");
                    setKind(media);
                    if (`${location.pathname}${location.search}` !== href) navigate(href);
                    catalogueRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                  }}
                >
                  {t("settings.providerConnectKind")}
                </a>
              </Row>
            );
          }
          const automatic = list.find((model) => model.default) ?? list[0];
          const extraOptions = [
            automatic
              ? { value: "", label: t("settings.automaticModel", { model: mediaModelName(automatic) }), icon: mark(automatic) }
              : { value: "", label: t("settings.automatic") },
            { value: "off", label: t("settings.mediaOff"), icon: <Ban size="sm" /> },
            // Set to one this page doesn't list (the app's, or a plugin since removed): still shown.
            ...(current && current !== "off" && !list.some((model) => model.name === current) ? [{ value: current, label: current }] : []),
          ];
          return (
            <Row key={media} compact title={t(`settings.media.${media}`)}>
              <MediaModelPicker
                label={t(`settings.media.${media}`)}
                models={list}
                value={current}
                matchWidth
                providerNames={providerNames}
                relayModels={ownGateway?.models}
                extraOptions={extraOptions}
                disabled={!models || (!list.length && !current)}
                onSelect={(next) => void config.change(`gen.${media}`, next)}
              />
            </Row>
          );
        })}
      </Group>
  ) : null;
  const toggleProvider = async (providerId: string, enabled: boolean) => {
    try {
      await engine.run("provider_enable", { provider: providerId, enabled });
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  // What OhMyGame brings without a key: the account's models, and CLI image generators when installed.
  const ownKinds: Kind[] = [
    "language",
    ...(ownGateway?.media.image.length ? (["image"] as const) : []),
    ...(ownGateway?.media.video.length ? (["video"] as const) : []),
    ...(ownGateway?.media.audio.length ? (["audio"] as const) : []),
    ...(ownGateway?.media["3d"].length ? (["3d"] as const) : []),
  ];
  const ownRow =
    own &&
    (shown === "all" || (shown === "added" && own.signedIn) || (shown !== "added" && ownKinds.includes(shown))) &&
    found("OhMyGame");
  const codexRow = codexImage !== undefined && (shown === "all" || shown === "image" || (shown === "added" && codexImage)) && found("Codex Image");
  const antigravityRow = antigravityImage !== undefined && (shown === "all" || shown === "image" || (shown === "added" && antigravityImage)) && found("Antigravity Image Nano Banana");
  const builtIn =
    ownRow || codexRow || antigravityRow ? (
      <section className="settings-group" aria-label="OhMyGame">
        <div className="settings-card">
          {ownRow ? <OwnModelsRow own={own} userId={user?.id} onToggle={local && own.signedIn ? (on) => void toggleProvider("ohmygame", on) : undefined} /> : null}
          {codexRow ? (
            <CliImageRow
              id="codex"
              markName="Codex"
              title="Codex Image"
              description={t("settings.codexImage")}
              switchLabel={t("settings.codexImageSwitch")}
              on={codexImage}
              onChange={async (on) => {
                setCodexImage(on);
                await config.change("gen.codex-image", on ? "" : "off");
                await load();
              }}
            />
          ) : null}
          {antigravityRow ? (
            <CliImageRow
              id="antigravity"
              markName="Antigravity"
              title="Antigravity Image"
              description={t("settings.antigravityImage")}
              switchLabel={t("settings.antigravityImageSwitch")}
              on={antigravityImage}
              onChange={async (on) => {
                setAntigravityImage(on);
                await config.change("gen.antigravity-image", on ? "" : "off");
                await load();
              }}
            />
          ) : null}
        </div>
      </section>
    ) : null;
  const toggleAgent = async (name: string, enabled: boolean) => {
    setTogglingAgent(name);
    try {
      await setAgentShown(agents, name, enabled);
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setTogglingAgent(undefined);
    }
  };
  return (
    <>
      {error ? <Alert tone="danger" title={error} /> : null}
      {adding ? (
        <CustomProviderDialog
          initialPreset={adding === "custom" ? undefined : LOCAL_PROVIDER_PRESETS[adding]}
          existingNames={customNames}
          onClose={() => setAdding(undefined)}
          onSaved={async (newId) => {
            setAdding(undefined);
            await load();
            navigate(`/settings/providers/${encodeURIComponent(newId)}`);
          }}
        />
      ) : null}
      {defaults}
      {!providers ? (
        failed ? null : <Loading />
      ) : (
        <section ref={catalogueRef} className="settings-catalogue" aria-label={t("settings.providers")}>
          <header className="settings-catalogue-head">
            <div>
              {hasModels || !(addedCount || own?.models.length) ? (
                <h2>{addedCount || own?.models.length ? t("settings.providers") : t("settings.providersStart")}</h2>
              ) : null}
            </div>
            {local ? (
              <Button size="sm" variant="ghost" icon={<CirclePlus size="sm" />} onClick={() => setAdding("custom")}>
                {t("settings.providerCustom")}
              </Button>
            ) : null}
          </header>
          <div className="settings-catalogue-filters">
            <SearchInput value={query} onChange={setQuery} placeholder={t("settings.providerSearch")} label={t("settings.providerSearch")} />
            <Tabs variant="pills" label={t("settings.providerFilter.label")} tabs={tabs} value={shown} onChange={chooseKind} />
          </div>
          {builtIn}
          {shownAgents.length ? (
            <section className="settings-group" aria-label={t("settings.providerAgents")}>
              <header>
                <div>
                  <h2>
                    {t("settings.providerAgents")} <span className="settings-count">{shownAgents.length}</span>
                  </h2>
                </div>
              </header>
              <div className="settings-card">
                {shownAgents.map((agent) => (
                  <Row
                    key={agent.name}
                    className="settings-provider-row"
                    icon={<SettingsMark id={agent.name} name={agent.title} icon={agent.icon} plugin={agent.plugin} />}
                    title={agent.title}
                    description={[agentStateOf(agent), t("settings.providerKinds.language")].filter(Boolean).join(" · ")}
                    onClick={() => navigate(`/settings/agents/${encodeURIComponent(agent.name)}`)}
                  >
                    <Switch
                      checked={!agent.hidden}
                      disabled={togglingAgent === agent.name}
                      label={t("settings.agentShowToggle", { name: agent.title })}
                      onChange={(on) => void toggleAgent(agent.name, on)}
                    />
                    <IconButton size="sm" tooltip={false} label={t("settings.agentManage", { name: agent.title })} onClick={() => navigate(`/settings/agents/${encodeURIComponent(agent.name)}`)}>
                      <ChevronRight size="md" />
                    </IconButton>
                  </Row>
                ))}
              </div>
            </section>
          ) : null}
          {added.some(matches) ? <ProviderGroup title={t("settings.providerFilter.added")} providers={added.filter(matches)} onToggle={local ? toggleProvider : undefined} /> : null}
          {grouped ? (
            <>
              {gateways.length ? <ProviderGroup title={t("settings.providersGateways")} providers={gateways} /> : null}
              {popular.length ? <ProviderGroup title={t("settings.providersPopular")} providers={popular} /> : null}
              {localPresets.length ? (
                <ProviderGroup title={t("settings.providersLocal")} providers={[]} localPresets={localPresets} onConnectPreset={(preset) => setAdding(preset)} />
              ) : null}
              {more.length ? (
                <Disclosure
                  variant="section"
                  className="provider-more-disclosure"
                  open={moreOpen}
                  onOpenChange={setMoreOpen}
                  summary={
                    <>
                      {t("settings.providersMore")} <span className="settings-count">{more.length}</span>
                    </>
                  }
                >
                  <div className="settings-card">
                    {more.map((provider) => (
                      <ProviderRow key={provider.id} provider={provider} />
                    ))}
                  </div>
                </Disclosure>
              ) : null}
            </>
          ) : rest.length || localPresets.length ? (
            <ProviderGroup
              title={added.length ? t("settings.providersMore") : t("settings.providers")}
              providers={rest}
              localPresets={localPresets}
              onConnectPreset={(preset) => setAdding(preset)}
            />
          ) : null}
          {!builtIn && !shownAgents.length && !added.some(matches) && !rest.length && !localPresets.length ? <Empty icon={<Search size="md" />} title={t("settings.providerNoMatch")} /> : null}
        </section>
      )}
    </>
  );
}

/** OhMyGame's own models, from the account signed in: no key, only signing in. */
interface OwnModels {
  signedIn: boolean;
  enabled?: boolean;
  models: string[];
}

function OwnModelsRow({ own, userId, onToggle }: { own: OwnModels; userId?: string; onToggle?: (enabled: boolean) => void }) {
  const { billing, quotas, billingLoading, billingError } = useAccountBilling(own.signedIn ? userId : undefined);
  const gateway = useGatewaySnapshot(own.signedIn ? userId : undefined);
  const enabled = own.enabled !== false;
  const { remainingUsd: remaining } = usdQuotas(quotas);
  const entitledCount = gateway ? gateway.models.filter((m) => m.entitled).length : own.models.length;
  const baseMeta = !own.signedIn
    ? t("settings.ownSignIn")
    : billing?.fulfillment?.state === "failed"
      ? t("settings.account.syncFailed")
    : billing?.current
      ? [
          billing.current.plan_name,
          ...(entitledCount ? [t("settings.ownModels", { count: entitledCount })] : []),
          ...(remaining !== undefined ? [t("settings.ownBalance", { amount: money(remaining) })] : []),
          ...(billing.payment_issue ? [paymentIssueStatusLabel(billing.payment_issue.status)] : []),
        ].join(" · ")
      : billing?.payment_issue
        ? paymentIssueStatusLabel(billing.payment_issue.status)
        : billing?.state === "activating"
          ? t("settings.account.activatingGeneric")
          : billing?.paused
            ? t("settings.account.paused", { plan: billing.paused.plan_name })
            : entitledCount
              ? t("settings.ownModels", { count: entitledCount })
              : billingLoading && !billing
                ? t("common.loading")
                : billingError
                  ? t("settings.subscriptionFailed")
                  : t("settings.account.notSubscribed");
  const meta = own.signedIn && !enabled ? [baseMeta, t("settings.providerDisabled")].join(" · ") : baseMeta;
  const open = () => navigate("/settings/providers/ohmygame");
  return (
    <div className={`settings-row settings-provider-row${own.signedIn ? " is-link" : ""}${own.signedIn && !enabled ? " is-disabled" : ""}`} onClick={own.signedIn ? open : undefined}>
      <span className="settings-row-icon">
        <span className="settings-mark is-color" aria-hidden="true">
          <BrandLogo size={20} />
        </span>
      </span>
      <div className="settings-row-text">
        <strong>
          <span className="settings-provider-name">OhMyGame</span>
        </strong>
        <span className="settings-meta">{meta}</span>
      </div>
      <div className="settings-row-control" onClick={(event) => event.stopPropagation()}>
        {own.signedIn ? (
          <>
            {onToggle ? <Switch checked={enabled} label={t("settings.providerEnableName", { name: "OhMyGame" })} onChange={onToggle} /> : null}
            <IconButton size="sm" tooltip={false} label={t("settings.providerManage", { name: "OhMyGame" })} onClick={open}>
              <ChevronRight size="md" />
            </IconButton>
          </>
        ) : (
          <Button size="sm" onClick={openSignIn}>
            {t("sidebar.signIn")}
          </Button>
        )}
      </div>
    </div>
  );
}

function kindIcon(kind: Kind): ReactNode {
  switch (kind) {
    case "language":
      return <Code2 size="xs" aria-hidden="true" />;
    case "image":
      return <Image size="xs" aria-hidden="true" />;
    case "video":
      return <Film size="xs" aria-hidden="true" />;
    case "3d":
      return <Box size="xs" aria-hidden="true" />;
    case "audio":
      return <Music2 size="xs" aria-hidden="true" />;
  }
}

function ohmygameModelMeta(model: RelayModel, kind: Kind, gateway: RelayStateSnapshot | undefined, vendor?: string): string {
  const parts: string[] = [];
  if (kind === "language") {
    const agents: string[] = [];
    if (gateway?.agents.pi.includes(model.id)) agents.push("Pi");
    if (gateway?.agents.claude.includes(model.id)) agents.push("Claude");
    if (gateway?.agents.codex.includes(model.id)) agents.push("Codex");
    if (agents.length) parts.push(...agents);
    else if (vendor) parts.push(vendor);
    if (model.capabilities.context_length) parts.push(formatTokenCount(model.capabilities.context_length));
    return parts.join(" · ");
  }
  if (vendor) parts.push(vendor);
  const ratios = model.capabilities.aspect_ratios;
  if (ratios?.length) parts.push(ratios.slice(0, 3).join(" / "));
  if (kind === "audio" && model.capabilities.formats?.length) {
    parts.push(model.capabilities.formats.slice(0, 3).map((format) => format.toUpperCase()).join(" / "));
  }
  if (model.billing_type === "free_daily_credits" && model.pricing?.credits_per_request) {
    parts.push(t("settings.account.suiteCreditsEach", { credits: model.pricing.credits_per_request }));
  }
  return parts.join(" · ");
}

function ModelCapabilityIcons({ vision, reasoning, referenceImage }: { vision?: boolean; reasoning?: boolean; referenceImage?: boolean }) {
  if (!vision && !reasoning && !referenceImage) return null;
  return (
    <span className="provider-cap-icons">
      {vision ? (
        <Tooltip content={t("settings.modelCapVision")}>
          <span className="provider-cap-icon" aria-label={t("settings.modelCapVision")}>
            <Eye size="xs" />
          </span>
        </Tooltip>
      ) : null}
      {reasoning ? (
        <Tooltip content={t("settings.modelCapReasoning")}>
          <span className="provider-cap-icon" aria-label={t("settings.modelCapReasoning")}>
            <Sparkles size="xs" />
          </span>
        </Tooltip>
      ) : null}
      {referenceImage ? (
        <Tooltip content={t("settings.modelCapReferenceImage")}>
          <span className="provider-cap-icon" aria-label={t("settings.modelCapReferenceImage")}>
            <Image size="xs" />
          </span>
        </Tooltip>
      ) : null}
    </span>
  );
}

function OhMyGameModelGroup({
  kind,
  models,
  gateway,
  hiddenModels,
  local,
  onVisibility,
}: {
  kind: Kind;
  models: RelayModel[];
  gateway: RelayStateSnapshot | undefined;
  hiddenModels: Set<string>;
  local: boolean;
  onVisibility: (hide: string[], show: string[]) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const words = query.trim().toLowerCase();
  const title = t(`settings.providerKinds.${kind}`);
  const hiddenCount = models.filter((model) => hiddenModels.has(`ohmygame/${model.id}`)).length;
  const visibleCount = models.length - hiddenCount;
  const shown = words
    ? models.filter((model) => `${model.name} ${model.id} ${modelVendorLabel("ohmygame", model.id, model.vendor) ?? ""}`.toLowerCase().includes(words))
    : models;

  return (
    <div className="provider-models" aria-label={title}>
      <div className="provider-models-head">
        <h3 className="provider-models-heading">
          {kindIcon(kind)}
          <span>{title}</span>
          <span className="settings-count">
            {hiddenCount ? t("settings.providerModelsShownCount", { shown: visibleCount, total: models.length }) : models.length}
          </span>
        </h3>
        {models.length > FEW_MODELS ? (
          <div className="provider-models-tools">
            <SearchInput size="sm" value={query} onChange={setQuery} placeholder={t("settings.providerSearchModels")} label={t("settings.providerSearchModels")} />
          </div>
        ) : null}
      </div>
      <div className="settings-card">
        {!shown.length ? (
          <div className="settings-row">
            <span className="settings-row-text">
              <span>{t("settings.providerNoMatch")}</span>
            </span>
          </div>
        ) : (
          shown.map((model) => {
            const fullId = `ohmygame/${model.id}`;
            const visible = !hiddenModels.has(fullId);
            const label = displayModelName(model.name || model.id, { provider: "ohmygame", modelId: model.id });
            const vendor = modelVendorLabel("ohmygame", model.id, model.vendor);
            const meta = ohmygameModelMeta(model, kind, gateway, vendor);
            // Provider switch list omits routine multipliers; keep only free-daily badge and exception-only health.
            const freeDaily = model.billing_type === "free_daily_credits";
            const healthTone = model.health === "unavailable" || !model.routable ? "danger" : model.health === "degraded" ? "warning" : undefined;
            const healthLabel =
              healthTone === "danger"
                ? t("settings.healthUnavailable")
                : healthTone === "warning"
                  ? t("settings.healthDegraded")
                  : undefined;
            return (
              <div key={model.id} className={`settings-row settings-ohmygame-model-row${visible ? "" : " is-disabled"}`}>
                <span className="settings-row-icon">
                  <span className="settings-ohmygame-vmark" aria-hidden="true">
                    <ProviderMark provider="ohmygame" model={model.id} name={vendor || label} size={16} />
                  </span>
                </span>
                <div className="settings-row-text">
                  <strong className="settings-ohmygame-model-title">
                    <span title={model.id}>{label}</span>
                    {freeDaily ? <Badge tone="neutral">{t("settings.ownFreeDaily")}</Badge> : null}
                    {healthLabel && healthTone ? <Badge tone={healthTone}>{healthLabel}</Badge> : null}
                  </strong>
                  {meta || model.capabilities.vision || model.capabilities.reasoning || (kind !== "language" && Boolean(model.capabilities.max_reference_images)) ? (
                    <span className="settings-meta settings-ohmygame-model-meta">
                      {meta ? <span>{meta}</span> : null}
                      <ModelCapabilityIcons
                        vision={kind === "language" && Boolean(model.capabilities.vision)}
                        reasoning={kind === "language" && Boolean(model.capabilities.reasoning)}
                        referenceImage={kind !== "language" && Boolean(model.capabilities.max_reference_images && model.capabilities.max_reference_images > 0)}
                      />
                    </span>
                  ) : null}
                </div>
                {local ? (
                  <div className="settings-row-control">
                    <Switch
                      checked={visible}
                      label={label}
                      onChange={(on) => void onVisibility(on ? [] : [fullId], on ? [fullId] : [])}
                    />
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

/** OhMyGame's own provider page (`/settings/providers/ohmygame`): subscription status, enable toggle, and synced models. */
function OhMyGameProviderDetail() {
  const local = useCanManageHost();
  const toast = useToast();
  const user = useUser();
  const userId = user?.id;
  const [own, setOwn] = useState<OwnModels>();
  const [hiddenModels, setHiddenModels] = useState<Set<string>>(new Set());
  const { billing, quotas, billingLoading, billingError, gatewayLoading, gatewayError } = useAccountBilling(own?.signedIn === false ? undefined : userId);
  const gateway = useGatewaySnapshot(own?.signedIn === false ? undefined : userId);
  const [failed, setFailed] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const id = ++seq.current;
    try {
      const offered = await engine.run("providers", {});
      if (id !== seq.current) return;
      const offeredData = offered.data as { ohmygame?: OwnModels; hiddenModels?: string[] };
      const ownData = offeredData.ohmygame ?? { signedIn: Boolean(userId), enabled: true, models: [] };
      setOwn(ownData);
      setHiddenModels(new Set(offeredData.hiddenModels ?? []));
      setFailed(undefined);
    } catch (cause) {
      if (id === seq.current) setFailed(failure(cause));
    }
  }, [userId]);

  useEffect(() => {
    void load();
    return () => {
      seq.current += 1;
    };
  }, [load]);

  useEffect(
    () =>
      onNewEvents((event) => {
        if (
          event.type === "providers.changed" ||
          event.type === "plugin.changed" ||
          event.type === "catalog.changed" ||
          event.type === "relay.catalog.changed"
        ) {
          void load();
        }
      }),
    [load],
  );

  const refreshModels = async () => {
    setRefreshing(true);
    setFailed(undefined);
    try {
      const sync = await refreshOhMyGameModels();
      await load();
      toast({ title: refreshToastTitle(sync.added.length, sync.removed.length) });
    } catch (cause) {
      await load();
      toast({ title: t("settings.providerRefreshFailed"), description: failure(cause), tone: "danger" });
    } finally {
      setRefreshing(false);
    }
  };

  const updateVisibility = async (hide: string[], show: string[]) => {
    try {
      const result = (await engine.run("provider_models", { ...(hide.length ? { hide } : {}), ...(show.length ? { show } : {}) })).data as { hiddenModels: string[] };
      setHiddenModels(new Set(result.hiddenModels));
    } catch (cause) {
      setFailed(failure(cause));
    }
  };

  if (!own) return failed ? <Alert tone="danger" title={failed} /> : <Loading />;

  const enabled = own.enabled !== false;
  const allModels = gateway?.models ?? [];
  const entitledModels = allModels.filter((model) => model.entitled);
  const mediaKinds: Kind[] = [
    ...(gateway?.media.image.length ? (["image"] as const) : []),
    ...(gateway?.media.video.length ? (["video"] as const) : []),
    ...(gateway?.media.audio.length ? (["audio"] as const) : []),
    ...(gateway?.media["3d"].length ? (["3d"] as const) : []),
  ];
  const kinds: Kind[] = ["language", ...mediaKinds];

  const { included, remainingUsd: remaining, extraUsd } = usdQuotas(quotas);
  const current = billing?.current ?? null;
  const isAdminGrant = current?.managed_by === "admin";
  const isPrepaid = current?.managed_by === "prepaid";
  const canRenewPrepaid = Boolean(isPrepaid && billing?.allowed_actions.includes("renew"));
  const syncFailed = billing?.fulfillment?.state === "failed";
  const activating = billing?.state === "activating";
  const suspended = billing?.account_status === "suspended";
  const paymentIssue = billing?.payment_issue ?? null;
  const paused = billing?.paused ?? null;
  const canChange = !suspended && !paused && (!paymentIssue || paymentIssue.status === "incomplete");

  const { usedPct, settledPct, reservedPct, tone: gaugeTone } = includedQuotaMeter(included, Boolean(paymentIssue));

  const modelGroups = KINDS.map((kind) => ({
    kind,
    models: entitledModels.filter((model) => relayModelKind(model, gateway) === kind),
  })).filter((group) => group.models.length > 0);

  const subTitle = suspended
    ? t("settings.account.suspended")
    : syncFailed
    ? t("settings.account.syncFailed")
    : current
    ? current.plan_name
    : paymentIssue
      ? paymentIssueStatusLabel(paymentIssue.status)
      : activating
        ? t("settings.account.activatingGeneric")
        : paused
          ? t("settings.account.paused", { plan: paused.plan_name })
          : billingLoading && !billing
            ? t("common.loading")
            : billingError
              ? t("settings.subscriptionFailed")
              : t("settings.account.notSubscribed");

  const syncedAgo = gateway?.syncedAt ? t("settings.ownSyncedAgo", { time: ago(new Date(gateway.syncedAt).toISOString()).toLowerCase() }) : undefined;
  const subDescription = suspended
    ? t("settings.account.suspendedHint")
    : syncFailed
    ? t("settings.account.syncFailedHint")
    : current
    ? [
        remaining !== undefined ? t("settings.ownBalance", { amount: money(remaining) }) : undefined,
        paymentIssue ? paymentIssueStatusLabel(paymentIssue.status) : undefined,
      ]
        .filter(Boolean)
        .join(" · ")
    : paymentIssue
      ? paymentIssue.status === "incomplete"
        ? t("settings.account.paymentIssueHintIncomplete")
        : t("settings.account.paymentIssueHint")
      : activating
        ? t("settings.account.activatingHint")
        : paused
          ? t("settings.account.pausedHint")
          : billingLoading && !billing
            ? undefined
            : billingError
              ? billingError
              : t("settings.account.notSubscribedHint");
  const hasSubscription = Boolean(current || activating || paymentIssue || paused);
  const showPassSummary = Boolean(own.signedIn && current && !suspended && !syncFailed);

  return (
    <div className="settings-provider-detail">
      <header className="settings-detail-head">
        <IconButton label={t("settings.nav.providers")} onClick={() => navigate("/settings/providers")}>
          <ChevronLeft size="md" />
        </IconButton>
        <span className="settings-detail-mark">
          <span className="settings-mark is-color" aria-hidden="true">
            <BrandLogo size={24} />
          </span>
        </span>
        <div className="settings-detail-title">
          <h1>OhMyGame</h1>
          <p className="settings-provider-details">
            <span className="settings-meta">
              {kinds.map((kind) => (
                <span className="settings-cap" key={kind}>
                  {t(`settings.providerKinds.${kind}`)}
                </span>
              ))}
            </span>
          </p>
        </div>
        {own.signedIn && local ? (
          <div className="settings-detail-actions">
            <Switch
              checked={enabled}
              label={t("settings.providerEnableName", { name: "OhMyGame" })}
              onChange={(on) => void engine.run("provider_enable", { provider: "ohmygame", enabled: on }).then(load, (cause) => setFailed(failure(cause)))}
            />
          </div>
        ) : null}
      </header>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      <Group title={t("settings.subscription")}>
        {!own.signedIn ? (
          <Row title={t("settings.signedOut")} description={t("settings.ownSignIn")}>
            <div className="settings-account-group-actions">
              <Button size="sm" variant="secondary" onClick={() => openPlansDialog()}>
                {t("settings.account.viewPlans")}
              </Button>
              <Button size="sm" variant="primary" onClick={openSignIn}>
                {t("sidebar.signIn")}
              </Button>
            </div>
          </Row>
        ) : showPassSummary && current ? (
          <div className="settings-row settings-ohmygame-sub">
            <div className="settings-ohmygame-sub-main">
              <div className="settings-ohmygame-sub-head">
                <strong>{current.plan_name}</strong>
                {isAdminGrant ? <Badge tone="neutral">{t("settings.account.grantedByOhMyGame")}</Badge> : null}
                {paymentIssue ? <Badge tone="danger">{paymentIssueStatusLabel(paymentIssue.status)}</Badge> : null}
              </div>
              {included ? (
                <>
                  <div className="settings-ohmygame-sub-quota">
                    <span className="settings-ohmygame-sub-balance">
                      {t("settings.ownBalance", { amount: money(included.remainingUsd) })}
                    </span>
                    <span className="settings-ohmygame-sub-total">/ {wholeMoney(included.totalUsd)}</span>
                    {included.reservedUsd > 0 ? (
                      <span className="settings-meta">· {t("settings.account.includedUsageReserved", { amount: money(included.reservedUsd) })}</span>
                    ) : null}
                    {extraUsd > 0 ? (
                      <span className="settings-meta">· {t("settings.account.extraBalance", { amount: money(extraUsd) })}</span>
                    ) : null}
                  </div>
                  {included.totalUsd > 0 ? (
                    <div className={`settings-ohmygame-sub-meter${gaugeTone}`} role="progressbar" aria-valuenow={usedPct} aria-valuemin={0} aria-valuemax={100}>
                      <span className="settings-ohmygame-sub-fill is-settled" style={{ width: `${settledPct}%` }} />
                      {reservedPct > 0 ? (
                        <span className="settings-ohmygame-sub-fill is-reserved" style={{ width: `${reservedPct}%`, left: `${settledPct}%` }} />
                      ) : null}
                    </div>
                  ) : null}
                </>
              ) : subDescription ? (
                <span className="settings-meta">{subDescription}</span>
              ) : null}
            </div>
            <div className="settings-row-control">
              {canRenewPrepaid ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => openPlansDialog({ initialCheckout: { planKey: current.plan_key, intent: "renew" } })}
                >
                  {t("settings.account.renewPlan")}
                </Button>
              ) : canChange ? (
                <Button size="sm" variant="ghost" onClick={() => openPlansDialog()}>
                  {isAdminGrant ? t("settings.account.viewPlans") : t("settings.account.changePlan")}
                </Button>
              ) : null}
              <Button size="sm" variant="secondary" onClick={() => navigate("/settings/account")}>
                {t("settings.account.manage")}
              </Button>
            </div>
          </div>
        ) : (
          <Row title={subTitle} description={subDescription}>
            {billingError && !billing ? (
              <Button size="sm" variant="secondary" disabled={billingLoading} onClick={() => user?.id && void refreshAccountBilling(user.id, { refresh: true })}>
                {t("common.retry")}
              </Button>
            ) : (
              <Button size="sm" variant={hasSubscription ? "ghost" : "primary"} onClick={() => (hasSubscription ? navigate("/settings/account") : openPlansDialog())}>
                {hasSubscription ? t("settings.account.manage") : t("settings.account.viewPlans")}
              </Button>
            )}
          </Row>
        )}
      </Group>
      <Group
        title={entitledModels.length ? `${t("settings.providerModelsTitle")} · ${entitledModels.length}` : t("settings.providerModelsTitle")}
        bare={Boolean(own.signedIn && enabled && modelGroups.length > 0)}
        actions={
          own.signedIn ? (
            <div className="settings-account-group-actions">
              {syncedAgo ? <span className="settings-meta">{syncedAgo}</span> : null}
              <IconButton size="sm" label={t("settings.providerRefreshModels")} disabled={refreshing} onClick={() => void refreshModels()}>
                <RefreshCw size="sm" className={refreshing ? "spin" : undefined} />
              </IconButton>
            </div>
          ) : undefined
        }
      >
        {own.signedIn && enabled ? (
          modelGroups.length ? (
            modelGroups.map((group) => (
              <OhMyGameModelGroup
                key={group.kind}
                kind={group.kind}
                models={group.models}
                gateway={gateway}
                hiddenModels={hiddenModels}
                local={local}
                onVisibility={updateVisibility}
              />
            ))
          ) : (
            <div className="settings-row">
              <span className="settings-row-text">
                <span>{gatewayLoading && !gateway ? t("common.loading") : (gatewayError ?? t("settings.ownModelsNone"))}</span>
              </span>
            </div>
          )
        ) : (
          <div className="settings-row">
            <span className="settings-row-text">
              <span>{own.signedIn ? t("settings.providerDisabled") : t("settings.ownModelsAfterSignIn")}</span>
            </span>
          </div>
        )}
      </Group>
    </div>
  );
}

/** CLI-backed image generation (Codex Image, Antigravity Image): draws with a local CLI sign-in, toggled with a switch. */
function CliImageRow({ id, markName, title, description, switchLabel, on, onChange }: { id: string; markName: string; title: string; description: string; switchLabel: string; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className="settings-row settings-provider-row">
      <span className="settings-row-icon">
        <SettingsMark id={id} name={markName} />
      </span>
      <div className="settings-row-text">
        <strong>
          <span className="settings-provider-name">{title}</span>
        </strong>
        <span className="settings-meta">{description}</span>
      </div>
      <div className="settings-row-control">
        <Switch checked={on} label={switchLabel} onChange={onChange} />
        <span className="settings-row-chevron-spacer" aria-hidden="true" />
      </div>
    </div>
  );
}

function ProviderGroup({
  title,
  providers,
  localPresets = [],
  onToggle,
  onConnectPreset,
}: {
  title: string;
  providers: ModelProvider[];
  localPresets?: readonly LocalProviderPreset[];
  onToggle?: (id: string, enabled: boolean) => void;
  onConnectPreset?: (preset: CustomPresetId) => void;
}) {
  const total = providers.length + localPresets.length;
  return (
    <section className="settings-group" aria-label={title}>
      <header>
        <div>
          <h2>
            {title} <span className="settings-count">{total}</span>
          </h2>
        </div>
      </header>
      <div className="settings-card">
        {providers.map((provider) => (
          <ProviderRow key={provider.id} provider={provider} onToggle={onToggle} />
        ))}
        {localPresets.map((preset) => (
          <div key={preset.preset} className="settings-row settings-provider-row is-link" onClick={() => onConnectPreset?.(preset.preset)}>
            <span className="settings-row-icon">
              <SettingsMark id={preset.preset} name={preset.name} />
            </span>
            <div className="settings-row-text">
              <strong>
                <span className="settings-provider-name">{preset.name}</span>
              </strong>
              <span className="settings-meta settings-provider-details">
                <span className="settings-meta">
                  <span className="settings-cap">{t("settings.providerKinds.language")}</span>
                  <span className="settings-cap">{t("settings.providerLocal")}</span>
                </span>
              </span>
            </div>
            <div className="settings-row-control" onClick={(event) => event.stopPropagation()}>
              <Button size="sm" aria-label={t("settings.providerConnectName", { name: preset.name })} onClick={() => onConnectPreset?.(preset.preset)}>
                {t("settings.providerConnect")}
              </Button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

/** What a provider makes, as small labels; a custom, local, or gateway one says so. */
function Kinds({ provider }: { provider: ModelProvider }) {
  const tag = provider.custom?.preset ? t("settings.providerLocal") : provider.custom ? t("settings.providerCustom") : undefined;
  const labels = [
    ...(provider.gateway ? [t("settings.providerGateway")] : []),
    ...provider.kinds.map((kind) => t(`settings.providerKinds.${kind}`)),
    ...(tag ? [tag] : []),
  ];
  return (
    <span className="settings-meta">
      {labels.map((label) => (
        <span className="settings-cap" key={label}>
          {label}
        </span>
      ))}
    </span>
  );
}

/** OhMyGame's provider row: its mark, name and what it makes; it opens the provider's page. */
function ProviderRow({ provider, onToggle }: { provider: ModelProvider; onToggle?: (id: string, enabled: boolean) => void }) {
  const open = () => navigate(pagePath(provider));
  const name = nameOf(provider);
  const configured = provider.set || Boolean(provider.custom);
  return (
    <div className={`settings-row settings-provider-row is-link${configured && !provider.enabled ? " is-disabled" : ""}`} onClick={open}>
      <span className="settings-row-icon">
        <SettingsMark id={provider.custom?.preset ?? provider.id} name={name} icon={provider.icon} plugin={provider.plugin} />
      </span>
      <div className="settings-row-text">
        <strong>
          <span className="settings-provider-name">{name}</span>
        </strong>
        <span className="settings-meta settings-provider-details">
          <Kinds provider={provider} />
          {configured && provider.enabled && provider.authType === "oauth" ? <span>{t("settings.providerSignedIn")}</span> : null}
          {configured && !provider.enabled ? <span>{t("settings.providerDisabled")}</span> : null}
        </span>
      </div>
      <div className="settings-row-control" onClick={(event) => event.stopPropagation()}>
        {configured ? (
          <>
            {onToggle ? <Switch checked={provider.enabled} label={t("settings.providerEnableName", { name })} onChange={(on) => onToggle(provider.id, on)} /> : null}
            <IconButton size="sm" tooltip={false} label={t("settings.providerManage", { name })} onClick={open}>
              <ChevronRight size="md" />
            </IconButton>
          </>
        ) : (
          <Button size="sm" aria-label={t("settings.providerConnectName", { name })} onClick={open}>
            {t("settings.providerConnect")}
          </Button>
        )}
      </div>
    </div>
  );
}

/** An installed plugin, or one that is part of OhMyGame, as `plugin list --all` lists it. */
interface PluginRow {
  name: string;
  displayName?: Words;
  version: string;
  source?: string;
  update?: string;
  icon?: string;
  builtIn?: true;
  disabled?: true;
  problems?: string[];
  pages?: { id: string; place: "sidebar" | "settings" | "project" | "home"; title?: Words }[];
  keys: Record<string, boolean>;
  configured?: boolean;
  keyNotes: Record<string, Words>;
  keyTitles?: Record<string, Words>;
  endpointsSpec?: PluginEndpointsSpec;
  endpoints?: PluginEndpointRow[];
}

const isOfficialPluginRow = (plugin: PluginRow) =>
  Boolean(plugin.builtIn || plugin.source === plugin.name || plugin.source?.toLowerCase() === `market:ohmygame/${plugin.name}`);

/** A model on a provider's page: `models` lists media models, `chat models` Pi's language models. */
interface PageModel {
  name: string;
  label?: string;
  detail?: string;
  default?: boolean;
}

/** How many of a kind's models show before Show all. */
const FEW_MODELS = 8;

/** Compact provider card shown in a model-service plugin's Settings tab, linking straight to Settings › Providers. */
export function ProviderCard({ plugin, fallback, onChanged }: { plugin: string; fallback?: ReactNode; onChanged?: () => Promise<void> }) {
  const local = useCanManageHost();
  const [provider, setProvider] = useState<ModelProvider | null>();
  const [failed, setFailed] = useState<string>();
  const load = useCallback(async () => {
    try {
      const offered = (await engine.run("providers", {})).data as { providers: ModelProvider[] };
      setProvider(offered.providers.find((each) => each.plugin === plugin) ?? null);
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, [plugin]);
  useEffect(() => void load(), [load]);
  useEffect(() => onNewEvents((event) => (event.type === "providers.changed" || event.type === "plugin.changed" || event.type === "catalog.changed") && void load()), [load]);
  const toggle = async (id: string, enabled: boolean) => {
    try {
      await engine.run("provider_enable", { provider: id, enabled });
      await load();
      await onChanged?.();
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  if (provider === undefined) return failed ? <Alert tone="danger" title={failed} /> : <Loading />;
  if (provider === null) return fallback;
  return (
    <Group title={t("settings.nav.providers")}>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      <ProviderRow provider={provider} onToggle={local ? (id, on) => void toggle(id, on) : undefined} />
    </Group>
  );
}

const otherKeys = (provider: ModelProvider, from?: PluginRow) => from ? Object.keys(from.keys).filter((key) => key !== provider.pluginKey) : [];

function providerCredentialState(provider: ModelProvider, from?: PluginRow) {
  const isOAuth = provider.authType === "oauth";
  const oauthMethod = provider.authMethods?.find((method) => method.type === "oauth");
  const isMultiStep = Boolean(provider.multiStepApiKey);
  const ownKey = ownsKey(provider);
  const pluginKeys = otherKeys(provider, from);
  return { isOAuth, oauthMethod, isMultiStep, ownKey, pluginKeys };
}

/** The same credential fields are used in Settings and during first run. */
function ProviderFields({
  provider, from, switchingToKey = false, onKeySaved, load,
}: {
  provider: ModelProvider;
  from?: PluginRow;
  switchingToKey?: boolean;
  onKeySaved?: () => void;
  load: () => Promise<unknown>;
}) {
  const local = useCanManageHost();
  const name = nameOf(provider);
  const { isOAuth, oauthMethod, isMultiStep, ownKey, pluginKeys } = providerCredentialState(provider, from);
  const hasMediaKinds = provider.kinds.some((kind) => kind !== "language");
  const hasSettingsPages = Boolean(from && (from.pages ?? []).some((page) => page.place === "settings"));
  const showOwnKeyRow = ownKey && (!isOAuth || switchingToKey) && (!provider.custom || provider.custom.auth !== "none" || provider.set);
  return (
    <>
      {showOwnKeyRow ? (
        <EditableRow
          title={t("settings.providerApiKey")}
          description={
            provider.custom && !provider.set
              ? t("settings.providerKeyOptional")
              : isOAuth && switchingToKey
                ? hasMediaKinds
                  ? t("settings.providerReplaceSignInMediaHint")
                  : t("settings.providerReplaceSignInHint")
                : undefined
          }
          secret
          set={
            provider.keySet !== undefined
              ? provider.keySet
              : provider.pluginKey && from
                ? Boolean(from.keys[provider.pluginKey])
                : Boolean(provider.set && !isOAuth)
          }
          defaultOpen={(!provider.set && !provider.custom && !oauthMethod) || switchingToKey}
          editable={local}
          placeholder={t("plugins.keyPlaceholder")}
          onSave={async (value) => {
            await engine.run("provider_key", { provider: provider.id, value });
            onKeySaved?.();
            await load();
          }}
        />
      ) : provider.custom?.auth === "none" ? (
        <Row title={t("settings.providerApiKey")} description={t("settings.providerNoKey")} />
      ) : null}
      {provider.canBaseUrl && !isOAuth ? (
        <EditableRow
          title={t("settings.providerBaseUrl")}
          description={
            provider.requiresBaseUrl && !provider.baseUrl
              ? t("settings.providerAzureBaseUrlHint")
              : provider.baseUrl && provider.plugin
                ? t("settings.providerBaseUrlLanguageOnly")
                : undefined
          }
          value={provider.baseUrl}
          defaultValue={provider.defaultBaseUrl}
          defaultOpen={Boolean(provider.requiresBaseUrl && !provider.baseUrl)}
          editable={local}
          placeholder={provider.requiresBaseUrl ? "https://<resource>.openai.azure.com/openai/v1" : (provider.defaultBaseUrl ?? "https://api.example.com/v1")}
          onSave={async (next) => {
            await engine.run("provider_url", { provider: provider.id, url: next });
            await load();
          }}
        />
      ) : null}
      {pluginKeys.map((key) => {
        const keyLabel = pluginSecretTitle(from, key);
        return (
          <EditableRow
            key={key}
            title={keyLabel}
            label={`${name} ${keyLabel}`}
            description={from?.keyNotes[key] && wordsIn(from.keyNotes[key])}
            secret
            set={from!.keys[key]!}
            defaultOpen={!ownKey && pluginKeys.length === 1 && !from!.keys[key]}
            editable={local}
            placeholder={t("plugins.keyPlaceholder")}
            onSave={async (value) => {
              await engine.run("plugin_config", { plugin: provider.plugin!, key, value });
              await load();
            }}
          />
        );
      })}
      {!ownKey && !oauthMethod && !isMultiStep && !pluginKeys.length && !provider.custom && !hasSettingsPages && !from?.endpointsSpec ? <Row title={t("settings.providerApiKey")} description={t("settings.providerNoKey")} /> : null}
    </>
  );
}

/** Guided setup without leaving the current step. Auth flows own their cancellation on unmount. */
export function ProviderSetup({ provider, load, onClose, switchingToKey = false }: { provider: ModelProvider; load: () => Promise<unknown>; onClose: () => void; switchingToKey?: boolean }) {
  const [from, setFrom] = useState<PluginRow>();
  const [failed, setFailed] = useState<string>();
  const method = switchingToKey ? undefined : provider.oauthOnly ? "oauth" : provider.multiStepApiKey ? "api_key" : undefined;
  const plugin = method ? undefined : provider.plugin;
  const reload = useCallback(async () => {
    if (!plugin) return;
    try {
      const result = await engine.run("plugin_list", { all: true });
      const found = (result.data as { plugins: PluginRow[] }).plugins.find((entry) => entry.name === plugin);
      setFrom(found);
      setFailed(found ? undefined : t("settings.providerMissing"));
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, [plugin]);
  useEffect(() => void reload(), [reload]);
  if (method) {
    return <ProviderAuthFlow provider={provider} method={method} onClose={onClose} onCompleted={async () => {
      onClose();
      void load();
    }} />;
  }
  if (failed) return <Alert tone="danger" title={failed} action={<Button onClick={() => void reload()}>{t("common.retry")}</Button>} />;
  if (plugin && !from) return <Loading />;
  return (
    <Group title={t("settings.providerConnection")} footer={providerKeyLink(provider)}>
      <ProviderFields
        provider={provider}
        from={from}
        switchingToKey={switchingToKey}
        onKeySaved={switchingToKey ? onClose : undefined}
        load={async () => { await Promise.all([load(), reload()]); }}
      />
    </Group>
  );
}

/** One provider's page: its key, Base URL, models by kind, and linked plugin. */
function ProviderDetail({ id }: { id: string }) {
  const local = useCanManageHost();
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [provider, setProvider] = useState<ModelProvider | null>();
  const [customNames, setCustomNames] = useState<string[]>([]);
  const [hiddenModels, setHiddenModels] = useState<Set<string>>(new Set());
  const [media, setMedia] = useState<Record<string, PageModel[]>>({});
  const [language, setLanguage] = useState<PageModel[]>();
  const [from, setFrom] = useState<PluginRow>();
  const [failed, setFailed] = useState<string>();
  const [editingCustom, setEditingCustom] = useState(false);
  const [addingCustomModel, setAddingCustomModel] = useState(false);
  const [addingBuiltInModels, setAddingBuiltInModels] = useState(false);
  const [configuringModel, setConfiguringModel] = useState<string>();
  const [refreshCandidate, setRefreshCandidate] = useState<{
    newModels: string[];
    delistedModels: string[];
    fetchedConfigs: Record<string, CustomModelConfig>;
  }>();
  const [refreshing, setRefreshing] = useState(false);
  const [updatingPlugin, setUpdatingPlugin] = useState(false);
  const [activeAuth, setActiveAuth] = useState<ProviderAuthMethodType>();
  const [switchingToKey, setSwitchingToKey] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const [offered, listed, plugins] = await Promise.all([engine.run("providers", {}), engine.run("models", { all: true }), engine.run("plugin_list", { all: true })]);
      if (seq !== loadSeq.current) return;
      const offeredData = offered.data as { providers: ModelProvider[]; hiddenModels?: string[] };
      const found = offeredData.providers.find((each) => each.id === id) ?? null;
      setProvider(found);
      setCustomNames(offeredData.providers.filter((each) => Boolean(each.custom)).map((each) => each.title));
      setHiddenModels(new Set(offeredData.hiddenModels ?? []));
      const owner = found?.plugin ?? found?.id;
      setMedia(Object.fromEntries((listed.data as { media: { media: string; models: PageModel[] }[] }).media.map((list) => [list.media, list.models.filter((model) => model.name.startsWith(`${owner}/`))])));
      setFrom(found?.plugin ? (plugins.data as { plugins: PluginRow[] }).plugins.find((each) => each.name === found.plugin) : undefined);
      setFailed(undefined);
      // Pi lists a provider's language models once it has the key; asking it starts no chat.
      if (found?.kinds.includes("language") && found.enabled && (found.set || found.custom)) {
        const prefix = `${found.pi ?? found.id}/`;
        engine.run("chat_models", { agent: "pi", all: true }).then(
          (result) => {
            if (seq === loadSeq.current) setLanguage((result.data as { models: { id: string; title: string }[] }).models.filter((model) => model.id.startsWith(prefix)).map((model) => ({ name: model.id, label: model.title })));
          },
          () => {
            if (seq === loadSeq.current) setLanguage([]);
          },
        );
      } else setLanguage(undefined);
    } catch (cause) {
      if (seq === loadSeq.current) setFailed(failure(cause));
    }
  }, [id]);
  useEffect(() => {
    void load();
    return () => {
      loadSeq.current += 1;
    };
  }, [load]);
  useEffect(() => onNewEvents((event) => (event.type === "providers.changed" || event.type === "plugin.changed" || event.type === "catalog.changed") && void load()), [load]);
  if (provider === undefined) return failed ? <Alert tone="danger" title={failed} /> : <Loading />;
  if (provider === null) return <Empty title={t("settings.providerMissing")} action={<Button onClick={() => navigate("/settings/providers")}>{t("settings.nav.providers")}</Button>} />;
  const name = nameOf(provider);
  const configured = provider.set || Boolean(provider.custom);
  const { isOAuth, oauthMethod, isMultiStep, ownKey, pluginKeys } = providerCredentialState(provider, from);
  const hasPluginKey = from?.configured !== undefined ? from.configured : pluginKeys.some((key) => from?.keys[key]);
  const signOut = async () => {
    setSigningOut(true);
    setFailed(undefined);
    try {
      await engine.run("provider_logout", { provider: provider.id });
      setSwitchingToKey(false);
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setSigningOut(false);
    }
  };
  const removeCustom = async () => {
    if (!(await confirm({ title: t("settings.providerRemove"), description: t("settings.providerRemoveHint"), confirmLabel: t("files.delete"), danger: true }))) return;
    try {
      await engine.run("provider_remove", { provider: provider.id });
      navigate("/settings/providers");
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  const refreshModels = async () => {
    if (!provider.custom && !provider.pi && !provider.dynamicModels) return;
    setRefreshing(true);
    try {
      if (provider.custom) {
        // Preview discovered models and let the user pick which new ones to add (and whether to prune delisted ones).
        const fetched = (await engine.run("provider_fetch_models", { provider: provider.id })).data as {
          models: string[];
          modelConfigs?: Record<string, CustomModelConfig>;
          truncated?: boolean;
        };
        const existingSet = new Set(provider.custom.models);
        const fetchedSet = new Set(fetched.models);
        const discoveredSet = new Set(provider.custom.discoveredModels ?? []);
        const newModels = fetched.models.filter((modelId) => !existingSet.has(modelId));
        const selectableNew = newModels.filter((modelId) => {
          const usages = effectiveModelUsages(provider.custom!.api, fetched.modelConfigs?.[modelId]);
          return Boolean(usages.language || usages.image || usages.video);
        });
        const delistedModels = fetched.truncated ? [] : provider.custom.models.filter((modelId) => discoveredSet.has(modelId) && !fetchedSet.has(modelId));
        const canPruneWithoutEmpty = delistedModels.length > 0 && delistedModels.length < provider.custom.models.length;
        if (!selectableNew.length && !canPruneWithoutEmpty) {
          toast({ title: t("settings.providerNoNewModels") });
        } else {
          setRefreshCandidate({
            newModels,
            delistedModels,
            fetchedConfigs: fetched.modelConfigs ?? {},
          });
        }
        return;
      }
      const result = (await engine.run("provider_fetch_models", { provider: provider.id, refresh: true })).data as { added?: string[]; removed?: string[] };
      toast({ title: refreshToastTitle(result.added?.length ?? 0, result.removed?.length ?? 0) });
      await load();
    } catch (cause) {
      toast({ title: t("settings.providerRefreshFailed"), description: failure(cause), tone: "danger" });
    } finally {
      setRefreshing(false);
    }
  };
  const updateVisibility = async (hide: string[], show: string[]) => {
    try {
      const result = (await engine.run("provider_models", { ...(hide.length ? { hide } : {}), ...(show.length ? { show } : {}) })).data as { hiddenModels: string[] };
      setHiddenModels(new Set(result.hiddenModels));
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  const builtInLanguage = Boolean(provider.pi && !provider.custom);
  const extraModelSet = builtInLanguage && provider.extraModels?.models.length ? new Set(provider.extraModels.models) : undefined;
  const activeModelConfigs = provider.custom ? provider.custom.modelConfigs : builtInLanguage ? provider.extraModels?.modelConfigs : undefined;
  const customModelsByKind = provider.custom
    ? (() => {
        const grouped: { language: PageModel[]; image: PageModel[]; video: PageModel[]; unassigned: string[] } = { language: [], image: [], video: [], unassigned: [] };
        for (const model of provider.custom.models) {
          const config = provider.custom.modelConfigs?.[model];
          const usages = effectiveModelUsages(provider.custom.api, config);
          const item: PageModel = { name: `${provider.id}/${model}`, label: config?.name };
          if (usages.language) grouped.language.push(item);
          if (usages.image) grouped.image.push(item);
          if (usages.video) grouped.video.push(item);
          if (!usages.language && !usages.image && !usages.video) grouped.unassigned.push(model);
        }
        return grouped;
      })()
    : undefined;
  const kinds = provider.custom
    ? (["language", "image", "video"] as const).filter((kind) => (customModelsByKind?.[kind].length ?? 0) > 0)
    : provider.kinds.filter((kind) => kind === "language" || media[kind]?.length || !provider.set);
  const hasConnectionFields = Boolean(provider.custom || oauthMethod || isMultiStep || ownKey || pluginKeys.length || provider.canBaseUrl);
  const pluginSettingsPages = from && !from.disabled ? (from.pages ?? []).filter((page) => page.place === "settings") : [];
  const pluginSidebarPages = from && !from.disabled && !from.problems?.length ? (from.pages ?? []).filter((page) => page.place === "sidebar") : [];
  const hasDeclaredSettingsPages = Boolean(from && (from.pages ?? []).some((page) => page.place === "settings"));
  return (
    <div className="settings-provider-detail">
      {editingCustom && provider.custom ? (
        <EditCustomConnectionDialog
          provider={provider}
          existingNames={customNames}
          onClose={() => setEditingCustom(false)}
          onSaved={async () => {
            setEditingCustom(false);
            await load();
          }}
        />
      ) : null}
      {addingCustomModel && provider.custom ? (
        <AddCustomModelDialog
          provider={provider}
          onClose={() => setAddingCustomModel(false)}
          onSaved={async () => {
            setAddingCustomModel(false);
            await load();
          }}
        />
      ) : null}
      {refreshCandidate && provider.custom ? (
        <RefreshCustomModelsDialog
          provider={provider}
          newModels={refreshCandidate.newModels}
          delistedModels={refreshCandidate.delistedModels}
          fetchedConfigs={refreshCandidate.fetchedConfigs}
          onClose={() => setRefreshCandidate(undefined)}
          onApplied={async ({ added, removed }) => {
            setRefreshCandidate(undefined);
            toast({ title: refreshToastTitle(added, removed) });
            await load();
          }}
        />
      ) : null}
      {addingBuiltInModels && builtInLanguage ? (
        <BuiltInModelsDialog
          provider={provider}
          existingBuiltIn={new Set((language ?? []).map((model) => model.name.slice(model.name.indexOf("/") + 1)).filter((modelId) => !extraModelSet?.has(modelId)))}
          onClose={() => setAddingBuiltInModels(false)}
          onSaved={async () => {
            setAddingBuiltInModels(false);
            await load();
          }}
        />
      ) : null}
      {configuringModel && (provider.custom || (builtInLanguage && extraModelSet?.has(configuringModel))) ? (
        <CustomModelDialog
          provider={provider}
          model={configuringModel}
          config={activeModelConfigs?.[configuringModel]}
          onClose={() => setConfiguringModel(undefined)}
          onSaved={async () => {
            setConfiguringModel(undefined);
            await load();
          }}
        />
      ) : null}
      <header className="settings-detail-head">
        <IconButton label={t("settings.nav.providers")} onClick={() => navigate("/settings/providers")}>
          <ChevronLeft size="md" />
        </IconButton>
        <span className="settings-detail-mark">
          <SettingsMark id={provider.custom?.preset ?? provider.id} name={name} icon={provider.icon ?? (!provider.pi && !provider.keyUrl ? from?.icon : undefined)} plugin={provider.plugin ?? from?.name} size="lg" />
        </span>
        <div className="settings-detail-title">
          <h1>{name}</h1>
          <p className="settings-provider-details">
            <Kinds provider={provider} />
          </p>
        </div>
        {pluginSidebarPages.length || ((configured || hasPluginKey) && local) ? (
          <div className="settings-detail-actions">
            {pluginSidebarPages.map((page) => (
              <Button
                key={page.id}
                size="sm"
                variant="secondary"
                icon={<ArrowRight size="sm" />}
                onClick={() => navigate(pluginPagePath({ plugin: from!.name, id: page.id }))}
              >
                {t("plugins.openPage", { title: page.title ? wordsIn(page.title) : name })}
              </Button>
            ))}
            {(configured || hasPluginKey) && local ? (
              <Switch
                checked={provider.enabled}
                label={t("settings.providerEnableName", { name })}
                onChange={(on) => void engine.run("provider_enable", { provider: provider.id, enabled: on }).then(load, (cause) => setFailed(failure(cause)))}
              />
            ) : null}
          </div>
        ) : null}
      </header>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {hasConnectionFields || (!hasDeclaredSettingsPages && !from?.endpointsSpec) ? (
        <Group
          title={t("settings.providerConnection")}
          actions={
            provider.custom && local ? (
              <IconButton size="sm" label={t("settings.providerEdit")} onClick={() => setEditingCustom(true)}>
                <Pencil size="sm" />
              </IconButton>
            ) : undefined
          }
          footer={providerKeyLink(provider)}
        >
          {provider.custom ? (
            <>
              <Row title={t("settings.providerBaseUrl")}>
                <Tooltip content={provider.custom.url}>
                  <span className="settings-folder-path">{provider.custom.url}</span>
                </Tooltip>
              </Row>
              <Row title={t("settings.providerDefaultProtocol")}>
                <span className="settings-value">{ALL_CUSTOM_APIS.find((api) => api.value === provider.custom!.api)?.label ?? provider.custom.api}</span>
              </Row>
            </>
          ) : null}
          {oauthMethod ? (
            <Row
              title={t("settings.providerSignIn")}
              description={isOAuth ? (provider.signedInLabel ?? t("settings.providerSignedIn")) : oauthMethod.label}
            >
              {local ? (
                isOAuth ? (
                  <>
                    <Button size="sm" variant="ghost" disabled={Boolean(activeAuth) || signingOut} onClick={() => setActiveAuth("oauth")}>
                      {t("settings.providerReconnect")}
                    </Button>
                    {ownKey && !switchingToKey ? (
                      <Button size="sm" variant="ghost" disabled={Boolean(activeAuth) || signingOut} onClick={() => setSwitchingToKey(true)}>
                        {t("settings.providerUseApiKey")}
                      </Button>
                    ) : null}
                    <Button size="sm" variant="danger" disabled={Boolean(activeAuth) || signingOut} onClick={() => void signOut()}>
                      {t("settings.providerSignOut")}
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant={provider.oauthOnly || !configured ? "primary" : "ghost"} disabled={Boolean(activeAuth)} onClick={() => setActiveAuth("oauth")}>
                    {t("settings.providerSignIn")}
                  </Button>
                )
              ) : null}
            </Row>
          ) : null}
          {isMultiStep ? (
            <Row
              title={t("settings.providerCredentials")}
              description={provider.set ? t("settings.providerConnected") : t("settings.providerMultiStepHint")}
            >
              {local ? (
                provider.set ? (
                  <>
                    <Button size="sm" variant="ghost" disabled={Boolean(activeAuth) || signingOut} onClick={() => setActiveAuth("api_key")}>
                      {t("settings.providerReconfigure")}
                    </Button>
                    <Button size="sm" variant="danger" disabled={Boolean(activeAuth) || signingOut} onClick={() => void signOut()}>
                      {t("settings.providerSignOut")}
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant="primary" disabled={Boolean(activeAuth)} onClick={() => setActiveAuth("api_key")}>
                    {t("settings.providerConnect")}
                  </Button>
                )
              ) : null}
            </Row>
          ) : null}
          {activeAuth ? (
            <ProviderAuthFlow
              provider={provider}
              method={activeAuth}
              onClose={() => setActiveAuth(undefined)}
              onCompleted={async () => {
                setActiveAuth(undefined);
                setSwitchingToKey(false);
                await load();
              }}
            />
          ) : null}
          <ProviderFields provider={provider} from={from} switchingToKey={switchingToKey} onKeySaved={() => setSwitchingToKey(false)} load={load} />
        </Group>
      ) : null}
      {from?.endpointsSpec ? (
        <PluginEndpointsSection
          plugin={from.name}
          spec={from.endpointsSpec}
          endpoints={from.endpoints ?? []}
          local={local}
          onChanged={load}
        />
      ) : null}
      {pluginSettingsPages.map((page) => (
        <Group
          key={page.id}
          title={hasConnectionFields || pluginSettingsPages.length > 1 ? (page.title ? wordsIn(page.title) : t("plugins.settings")) : t("settings.providerConnection")}
          bare
        >
          <div className="plugin-settings-page">
            <PluginPanel client={engine} plugin={from!.name} page={page.id} />
          </div>
        </Group>
      ))}
      <Group
        title={t("settings.providerModelsTitle")}
        bare={provider.enabled && (configured || hasPluginKey) && (kinds.length > 0 || Boolean(customModelsByKind?.unassigned.length))}
        actions={
          local &&
          (provider.custom ||
            (builtInLanguage && configured && provider.enabled) ||
            (provider.dynamicModels && provider.enabled && (configured || hasPluginKey))) ? (
            <>
              {provider.custom || (builtInLanguage && configured && provider.enabled) ? (
                <IconButton
                  size="sm"
                  label={t("settings.providerAddModel")}
                  onClick={() => (provider.custom ? setAddingCustomModel(true) : setAddingBuiltInModels(true))}
                >
                  <Plus size="sm" />
                </IconButton>
              ) : null}
              <IconButton size="sm" label={t("settings.providerRefreshModels")} disabled={refreshing} onClick={() => void refreshModels()}>
                <RefreshCw size="sm" className={refreshing ? "spin" : undefined} />
              </IconButton>
            </>
          ) : undefined
        }
      >
        {provider.enabled && (configured || hasPluginKey) ? (
          kinds.length || customModelsByKind?.unassigned.length ? (
            <>
              {kinds.map((kind) => (
                <ModelList
                  key={kind}
                  kind={kind}
                  providerId={provider.id}
                  showVendorMark={Boolean(provider.gateway || AGGREGATOR_PROVIDERS.has(provider.id))}
                  models={
                    kind === "language"
                      ? provider.custom
                        ? language?.length
                          ? language
                          : customModelsByKind?.language
                        : language
                      : provider.custom
                        ? media[kind]?.length
                          ? media[kind]
                          : customModelsByKind?.[kind as "image" | "video"]
                        : media[kind]
                  }
                  ready={configured || (kind !== "language" && hasPluginKey)}
                  hiddenModels={hiddenModels}
                  customConfigs={activeModelConfigs}
                  customProviderApi={provider.custom?.api}
                  configurableIds={kind === "language" && builtInLanguage ? extraModelSet : undefined}
                  onVisibility={local ? updateVisibility : undefined}
                  onConfigure={(provider.custom || (kind === "language" && Boolean(extraModelSet?.size))) && local ? setConfiguringModel : undefined}
                />
              ))}
              {customModelsByKind?.unassigned.length ? (
                <UnassignedModelList
                  models={customModelsByKind.unassigned}
                  configs={activeModelConfigs}
                  onConfigure={local ? setConfiguringModel : undefined}
                />
              ) : null}
            </>
          ) : (
            <div className="settings-row">
              <span className="settings-row-text">
                <span>{t("settings.providerNoModels")}</span>
              </span>
            </div>
          )
        ) : (
          <div className="settings-row">
            <span className="settings-row-text">
              <span>{configured || hasPluginKey ? t("settings.providerDisabled") : oauthMethod || isMultiStep ? t("settings.providerModelsAfterConnect") : t("settings.providerModelsAfterKey")}</span>
            </span>
          </div>
        )}
      </Group>
      {from ? (
        <Group title={t("settings.providerPlugin")}>
          {(() => {
            const pluginHasKey = Object.values(from.keys).some(Boolean) || Boolean(from.endpoints?.length);
            const pluginInactive = Boolean(from.disabled || (from.builtIn && pluginHasKey));
            return (
              <Row
                icon={<PluginTile slug={from.name} name={pluginTitle(from)} icon={from.icon} />}
                title={pluginTitle(from)}
                description={[
                  `v${from.version}`,
                  ...(isOfficialPluginRow(from) ? [t("settings.providerBuiltIn")] : []),
                  ...(pluginInactive ? [t("plugins.disabled")] : []),
                ].join(" · ")}
                onClick={() => navigate(`/plugins/${encodeURIComponent(from.name)}`)}
              >
                {local && pluginInactive ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={updatingPlugin}
                    icon={updatingPlugin ? <Spinner size={12} /> : undefined}
                    onClick={async (event) => {
                      event.stopPropagation();
                      setUpdatingPlugin(true);
                      setFailed(undefined);
                      try {
                        await engine.run("provider_enable", { provider: provider.id, enabled: true });
                        await load();
                      } catch (cause) {
                        setFailed(failure(cause));
                      } finally {
                        setUpdatingPlugin(false);
                      }
                    }}
                  >
                    {t("plugins.reEnable")}
                  </Button>
                ) : null}
                {local && from.update && !from.builtIn ? (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={updatingPlugin}
                    icon={updatingPlugin ? <Spinner size={12} /> : undefined}
                    onClick={async (event) => {
                      event.stopPropagation();
                      setUpdatingPlugin(true);
                      setFailed(undefined);
                      try {
                        if ((await runPluginUpdate(from, confirm)) === "updated") await load();
                      } catch (cause) {
                        setFailed(failure(cause));
                      } finally {
                        setUpdatingPlugin(false);
                      }
                    }}
                  >
                    {t("plugins.updateTo", { version: from.update })}
                  </Button>
                ) : null}
                <IconButton size="sm" tooltip={false} label={t("settings.providerOpenPlugin")} onClick={() => navigate(`/plugins/${encodeURIComponent(from.name)}`)}>
                  <ChevronRight size="md" />
                </IconButton>
              </Row>
            );
          })()}
        </Group>
      ) : null}
      {provider.custom && local ? (
        <Group>
          <Row title={t("settings.providerRemove")}>
            <Button size="sm" variant="danger" onClick={() => void removeCustom()}>
              {t("files.delete")}
            </Button>
          </Row>
        </Group>
      ) : null}
      {confirmDialog}
    </div>
  );
}

/** A kind's models on a provider's page: a few, then Show all and a search; Edit toggles which models appear in pickers. */
function ModelList({
  kind,
  providerId,
  showVendorMark,
  models,
  ready,
  hiddenModels,
  customConfigs,
  customProviderApi,
  configurableIds,
  onVisibility,
  onConfigure,
}: {
  kind: Kind;
  providerId: string;
  showVendorMark?: boolean;
  models?: PageModel[];
  ready: boolean;
  hiddenModels: Set<string>;
  customConfigs?: Record<string, CustomModelConfig>;
  customProviderApi?: string;
  configurableIds?: ReadonlySet<string>;
  onVisibility?: (hide: string[], show: string[]) => Promise<void>;
  onConfigure?: (modelId: string) => void;
}) {
  const [all, setAll] = useState(false);
  const [editing, setEditing] = useState(false);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const words = query.trim().toLowerCase();
  const list = models ?? [];
  const hiddenCount = list.filter((model) => hiddenModels.has(model.name)).length;
  const visibleCount = list.length - hiddenCount;
  const pool = editing ? list : list.filter((model) => !hiddenModels.has(model.name));
  const found = pool.filter((model) => !words || `${model.name} ${model.label ?? ""} ${model.detail ?? ""}`.toLowerCase().includes(words));
  const shown = all || words || editing ? found : found.slice(0, FEW_MODELS);
  const title = t(`settings.providerKinds.${kind}`);
  const change = async (hide: string[], show: string[]) => {
    if (!onVisibility) return;
    setBusy(true);
    try {
      await onVisibility(hide, show);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="provider-models" aria-label={title}>
      <div className="provider-models-head">
        <h3 className="provider-models-heading">
          {kindIcon(kind)}
          <span>{title}</span>
          {ready && list.length ? (
            <span className="settings-count">{hiddenCount ? t("settings.providerModelsShownCount", { shown: visibleCount, total: list.length }) : list.length}</span>
          ) : null}
        </h3>
        <div className="provider-models-tools">
          {ready && list.length > FEW_MODELS ? <SearchInput size="sm" value={query} onChange={setQuery} placeholder={t("settings.providerSearchModels")} label={t("settings.providerSearchModels")} /> : null}
          {editing && ready && list.length > 1 ? (
            <>
              <Button size="sm" variant="ghost" disabled={busy || hiddenCount === 0} onClick={() => void change([], list.map((model) => model.name))}>
                {t("settings.providerShowAllModels")}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy || visibleCount === 0} onClick={() => void change(list.map((model) => model.name), [])}>
                {t("settings.providerHideAllModels")}
              </Button>
            </>
          ) : null}
          {ready && onVisibility && list.length > 0 ? (
            <Button size="sm" variant={editing ? "secondary" : "ghost"} onClick={() => setEditing((was) => !was)}>
              {editing ? t("common.done") : t("settings.providerEditModels")}
            </Button>
          ) : null}
        </div>
      </div>
      <div className="settings-card">
        {!ready ? (
          <div className="settings-row">
            <span className="settings-row-text">
              <span>{t("settings.providerModelsAfterKey")}</span>
            </span>
          </div>
        ) : !models ? (
          <Loading />
        ) : !shown.length ? (
          <div className="settings-row">
            <span className="settings-row-text">
              <span>{words ? t("settings.providerNoMatch") : hiddenCount ? t("settings.providerAllHidden") : t("settings.providerNoModels")}</span>
            </span>
            {!words && hiddenCount && onVisibility ? (
              <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
                {t("settings.providerEditModels")}
              </Button>
            ) : null}
          </div>
        ) : (
          shown.map((model) => {
            const id = model.name.slice(model.name.indexOf("/") + 1);
            const visible = !hiddenModels.has(model.name);
            const config = customConfigs?.[id];
            const caps: string[] = [];
            if (kind === "language") {
              if (config?.api && customProviderApi && config.api !== customProviderApi) {
                caps.push(ALL_CUSTOM_APIS.find((a) => a.value === config.api)?.label ?? config.api);
              }
              if (config?.contextWindow && config?.maxTokens) {
                caps.push(`${formatTokenCount(config.contextWindow)} / ${formatTokenCount(config.maxTokens)}`);
              } else if (config?.contextWindow) {
                caps.push(formatTokenCount(config.contextWindow));
              } else if (config?.maxTokens) {
                caps.push(`≤${formatTokenCount(config.maxTokens)}`);
              }
            } else if (kind === "image" && customProviderApi) {
              const imgUsage = effectiveModelUsages(customProviderApi, config).image;
              if (imgUsage) caps.push(imageProtocolShortLabel(imgUsage.protocol));
            } else if (kind === "video" && customProviderApi) {
              const vidUsage = effectiveModelUsages(customProviderApi, config).video;
              if (vidUsage) caps.push(videoProtocolShortLabel(vidUsage.protocol));
            }
            const title = mediaModelName(model);
            const showId = title !== id;
            const description =
              model.detail || showId ? (
                <>
                  {model.detail ? <span>{model.detail}</span> : null}
                  {model.detail && showId ? " · " : null}
                  {showId ? <span className="plugins-mono">{id}</span> : null}
                </>
              ) : undefined;
            const vendorIcon = showVendorMark ? (
              <span className="settings-ohmygame-vmark" aria-hidden="true">
                <ProviderMark provider={providerId} model={id} name={providerId} size={16} />
              </span>
            ) : undefined;
            const control = editing ? (
              <Switch
                checked={visible}
                disabled={busy}
                label={t("settings.providerShowModel", { name: title })}
                onChange={(checked) => void change(checked ? [] : [model.name], checked ? [model.name] : [])}
              />
            ) : onConfigure && (!configurableIds || configurableIds.has(id)) ? (
              <IconButton size="sm" label={t("settings.providerModelConfigure", { name: title })} onClick={() => onConfigure(id)}>
                <SlidersHorizontal size="sm" />
              </IconButton>
            ) : null;
            return (
              <Row key={model.name} compact icon={vendorIcon} className="provider-model" title={title} description={description}>
                {kind === "language" && (config?.vision || config?.reasoning) ? (
                  <ModelCapabilityIcons vision={Boolean(config?.vision)} reasoning={Boolean(config?.reasoning)} />
                ) : null}
                {caps.length ? (
                  <span className="provider-model-caps">
                    {caps.map((cap) => (
                      <span className="provider-model-cap" key={cap}>
                        {cap}
                      </span>
                    ))}
                  </span>
                ) : null}
                {control}
              </Row>
            );
          })
        )}
        {ready && !editing && !all && !words && found.length > FEW_MODELS ? (
          <button type="button" className="settings-row provider-models-more" onClick={() => setAll(true)}>
            {t("settings.providerShowAll", { count: found.length })}
          </button>
        ) : null}
        {ready && !editing && !words && hiddenCount > 0 && shown.length > 0 && onVisibility ? (
          <button type="button" className="settings-row provider-models-more" onClick={() => setEditing(true)}>
            {t("settings.providerHiddenCount", { count: hiddenCount })}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** Interactive Pi authentication flow (OAuth browser / device code, or multi-step cloud setup like Bedrock/Vertex/Cloudflare). */
function ProviderAuthFlow({
  provider,
  method,
  onClose,
  onCompleted,
}: {
  provider: ModelProvider;
  method: ProviderAuthMethodType;
  onClose: () => void;
  onCompleted: () => Promise<void>;
}) {
  const toast = useToast();
  const [operationId, setOperationId] = useState<string>();
  const [notification, setNotification] = useState<ProviderAuthNotification>();
  const [prompt, setPrompt] = useState<{ id: string; value: ProviderAuthPrompt }>();
  const [answer, setAnswer] = useState("");
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string>();
  const opRef = useRef<string | undefined>(undefined);
  const seenSeq = useRef(0);
  const openedUrl = useRef<string | undefined>(undefined);
  const callbacks = useRef({ onClose, onCompleted });
  callbacks.current = { onClose, onCompleted };

  const applyEvent = useCallback((event: ProviderAuthEvent) => {
    if (event.seq <= seenSeq.current) return;
    seenSeq.current = event.seq;
    if (event.type === "notification") {
      setNotification(event.notification);
    } else if (event.type === "prompt") {
      setPrompt({ id: event.promptId, value: event.prompt });
      setAnswer(event.prompt.type === "select" ? (event.prompt.options[0]?.id ?? "") : "");
    } else if (event.type === "completed") {
      opRef.current = undefined;
      setOperationId(undefined);
      setPrompt(undefined);
      void callbacks.current.onCompleted();
    } else if (event.type === "cancelled") {
      opRef.current = undefined;
      setOperationId(undefined);
      setPrompt(undefined);
      callbacks.current.onClose();
    } else if (event.type === "error") {
      opRef.current = undefined;
      setOperationId(undefined);
      setPrompt(undefined);
      setError(event.error);
    }
  }, []);

  useEffect(() => {
    let active = true;
    seenSeq.current = 0;
    openedUrl.current = undefined;
    setNotification(undefined);
    setPrompt(undefined);
    setError(undefined);
    void engine
      .run("provider_login", { provider: provider.id, method, background: true })
      .then((result) => {
        const snap = result.data as { operationId: string; events: ProviderAuthEvent[]; finished: boolean };
        if (!active) {
          if (!snap.finished) void engine.run("provider_auth_cancel", { operation: snap.operationId }).catch(() => undefined);
          return;
        }
        opRef.current = snap.finished ? undefined : snap.operationId;
        setOperationId(snap.finished ? undefined : snap.operationId);
        for (const event of snap.events) applyEvent(event);
      })
      .catch((cause) => {
        if (active) setError(failure(cause));
      });
    return () => {
      active = false;
      const pendingId = opRef.current;
      opRef.current = undefined;
      if (pendingId) void engine.run("provider_auth_cancel", { operation: pendingId }).catch(() => undefined);
    };
  }, [provider.id, method, applyEvent]);

  useEffect(() => {
    if (!operationId) return;
    return onEvents((event) => {
      if (event.type !== "provider.auth") return;
      const payload = event.data as ProviderAuthEvent | undefined;
      if (payload?.operationId === operationId) applyEvent(payload);
    });
  }, [operationId, applyEvent]);

  const externalUrl =
    notification?.type === "auth_url"
      ? notification.url
      : notification?.type === "device_code"
        ? (notification.verificationUriComplete ?? notification.verificationUri)
        : undefined;

  useEffect(() => {
    if (method !== "oauth" || !externalUrl || openedUrl.current === externalUrl) return;
    openedUrl.current = externalUrl;
    window.open(externalUrl, "_blank", "noopener,noreferrer");
  }, [method, externalUrl]);

  const cancel = async () => {
    const id = opRef.current;
    opRef.current = undefined;
    setOperationId(undefined);
    if (id) await engine.run("provider_auth_cancel", { operation: id }).catch(() => undefined);
    onClose();
  };

  const submitPrompt = async (event: FormEvent) => {
    event.preventDefault();
    const id = opRef.current;
    if (!id || !prompt || responding) return;
    const value = prompt.value.type === "select" ? (answer || prompt.value.options[0]?.id || "") : answer;
    setResponding(true);
    setError(undefined);
    try {
      const currentPromptId = prompt.id;
      const res = await engine.run("provider_auth_respond", { operation: id, prompt: currentPromptId, value });
      const snap = res.data as { events: ProviderAuthEvent[] };
      setPrompt((current) => (current?.id === currentPromptId ? undefined : current));
      for (const next of snap.events) applyEvent(next);
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setResponding(false);
    }
  };

  const copyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      toast({ title: t("settings.providerCopiedCode") });
    } catch {
      // Clipboard may be unavailable; code stays selectable in the box.
    }
  };

  const browserFallback = prompt?.value.type === "manual_code" && Boolean(externalUrl);
  const statusCopy =
    notification?.type === "progress" || notification?.type === "info"
      ? notification.message
      : notification?.type === "auth_url" || notification?.type === "device_code"
        ? (notification.instructions ?? t("settings.providerFinishInBrowser"))
        : t("settings.providerPreparingAuth");

  return (
    <div className="provider-auth-box">
      {error ? <Alert tone="danger" title={error} /> : null}
      {prompt && !browserFallback ? (
        <form className="settings-form" onSubmit={(event) => void submitPrompt(event)}>
          {notification?.type === "info" ? (
            <p className="settings-detail-hint">
              {notification.message}
              {notification.links?.length ? (
                <span className="provider-auth-links">
                  {notification.links.map((link) => (
                    <a key={link.url} className="provider-key-link" href={link.url} target="_blank" rel="noreferrer">
                      {link.label} <ExternalLink size="xs" />
                    </a>
                  ))}
                </span>
              ) : null}
            </p>
          ) : null}
          <Field
            label={prompt.value.message}
            hint={prompt.value.type !== "select" && prompt.value.optional ? t("settings.providerOptionalField") : undefined}
          >
            {(props) =>
              prompt.value.type === "select" ? (
                <Select
                  id={props.id}
                  size="sm"
                  label={prompt.value.message}
                  value={answer || prompt.value.options[0]?.id || ""}
                  options={prompt.value.options.map((option) => ({ value: option.id, label: option.label }))}
                  onChange={setAnswer}
                />
              ) : (
                <Input
                  {...props}
                  size="sm"
                  type={prompt.value.type === "secret" ? "password" : "text"}
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  value={answer}
                  placeholder={prompt.value.placeholder}
                  onChange={(event) => setAnswer(event.target.value)}
                />
              )
            }
          </Field>
          <div className="provider-auth-actions">
            <Button size="sm" variant="ghost" disabled={responding} onClick={() => void cancel()}>
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              type="submit"
              disabled={responding || (prompt.value.type !== "select" && !prompt.value.optional && !answer.trim())}
              icon={responding ? <Spinner size={12} /> : undefined}
            >
              {t("settings.providerContinue")}
            </Button>
          </div>
        </form>
      ) : (
        <>
          {!error ? (
            <div className="provider-auth-status">
              <Spinner size={14} />
              <span className="provider-auth-status-copy">
                <strong>{method === "oauth" ? t("settings.providerWaitingSignIn") : t("settings.providerPreparingAuth")}</strong>
                <small>{statusCopy}</small>
              </span>
            </div>
          ) : null}
          {notification?.type === "device_code" ? (
            <div className="settings-device-code">{notification.userCode}</div>
          ) : null}
          <div className="provider-auth-actions">
            <Button size="sm" variant="ghost" onClick={() => void cancel()}>
              {t("common.cancel")}
            </Button>
            {notification?.type === "device_code" ? (
              <Button size="sm" variant="secondary" icon={<Copy size="sm" />} onClick={() => void copyCode(notification.userCode)}>
                {t("settings.providerCopyCode")}
              </Button>
            ) : null}
            {externalUrl ? (
              <Button size="sm" variant="primary" icon={<ExternalLink size="sm" />} onClick={() => window.open(externalUrl, "_blank", "noopener,noreferrer")}>
                {t("settings.providerOpenBrowser")}
              </Button>
            ) : null}
          </div>
          {browserFallback && prompt ? (
            <form className="provider-auth-fallback" onSubmit={(event) => void submitPrompt(event)}>
              <span className="settings-detail-hint">{t("settings.providerRedirectHint")}</span>
              <div className="provider-auth-inline">
                <Input
                  size="sm"
                  spellCheck={false}
                  value={answer}
                  placeholder={prompt.value.type === "manual_code" ? prompt.value.placeholder : undefined}
                  onChange={(event) => setAnswer(event.target.value)}
                />
                <Button size="sm" variant="secondary" type="submit" disabled={responding || !answer.trim()}>
                  {t("settings.providerContinue")}
                </Button>
              </div>
            </form>
          ) : null}
        </>
      )}
    </div>
  );
}

/** Models discovered on a custom provider whose ID looks non-chat/non-media: collapsed by default with a Set use action. */
function UnassignedModelList({
  models,
  configs,
  onConfigure,
}: {
  models: readonly string[];
  configs?: Record<string, CustomModelConfig>;
  onConfigure?: (modelId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="provider-models" aria-label={t("settings.providerNeedsUse")}>
      <div className="provider-models-head">
        <h3>
          {t("settings.providerNeedsUse")} <span className="settings-count">{models.length}</span>
        </h3>
        <Button size="sm" variant="ghost" onClick={() => setOpen((was) => !was)}>
          {open ? t("common.done") : t("settings.providerShowAll", { count: models.length })}
        </Button>
      </div>
      {open ? (
        <div className="settings-card">
          {models.map((id) => {
            const name = configs?.[id]?.name?.trim() || id;
            const showId = name !== id;
            return (
              <Row key={id} compact className="provider-model" title={name} description={showId ? <span className="plugins-mono">{id}</span> : undefined}>
                {onConfigure ? (
                  <Button size="sm" variant="ghost" onClick={() => onConfigure(id)}>
                    {t("settings.providerSetUse")}
                  </Button>
                ) : null}
              </Row>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/** Add or manage extra models on a built-in language provider (e.g. newly released models not yet in Pi's catalog). */
function BuiltInModelsDialog({
  provider,
  existingBuiltIn,
  onClose,
  onSaved,
}: {
  provider: ModelProvider;
  existingBuiltIn: ReadonlySet<string>;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const form = useId();
  const initial = provider.extraModels?.models ?? [];
  const [known, setKnown] = useState<string[]>(initial);
  const [selected, setSelected] = useState<Set<string>>(() => new Set(initial));
  const [fetchedConfigs, setFetchedConfigs] = useState<Record<string, CustomModelConfig>>();
  const [extraModel, setExtraModel] = useState("");
  const [search, setSearch] = useState("");
  const [fetching, setFetching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();

  const addManual = () => {
    const ids = extraModel
      .split(/[\s,]+/)
      .map((each) => each.trim())
      .filter(Boolean);
    if (!ids.length) return;
    setKnown((prev) => [...new Set([...ids, ...prev])]);
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
    setExtraModel("");
  };

  const fetchAvailable = async () => {
    setFetching(true);
    setFailed(undefined);
    try {
      const result = (await engine.run("provider_fetch_models", { provider: provider.id })).data as {
        models: string[];
        modelConfigs?: Record<string, CustomModelConfig>;
      };
      const languageOnly = result.models.filter((id) => Boolean(effectiveModelUsages(provider.piApi ?? "openai-completions", result.modelConfigs?.[id]).language));
      const novel = languageOnly.filter((id) => !existingBuiltIn.has(id));
      const pool = novel.length ? novel : languageOnly;
      setKnown((prev) => [...new Set([...prev, ...pool])]);
      if (result.modelConfigs) setFetchedConfigs((prev) => ({ ...prev, ...result.modelConfigs }));
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setFetching(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const pending = extraModel
      .split(/[\s,]+/)
      .map((each) => each.trim())
      .filter(Boolean);
    const nextModels = [...new Set([...selected, ...pending])];
    setBusy(true);
    setFailed(undefined);
    try {
      await engine.run("provider_update", {
        provider: provider.id,
        models: nextModels,
        ...(fetchedConfigs && Object.keys(fetchedConfigs).length ? { modelConfigs: fetchedConfigs } : {}),
      });
      await onSaved();
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };

  const needle = search.trim().toLowerCase();
  const shown = known.filter((id) => !needle || id.toLowerCase().includes(needle));
  const title = nameOf(provider);

  return (
    <Dialog
      open
      onClose={onClose}
      size="md"
      title={t("settings.providerAddModelTitle", { name: title })}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form={form} disabled={busy}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form id={form} className="provider-key-form" onSubmit={(event) => void submit(event)}>
        <div className="ui-field">
          <div className="provider-fetch-head">
            <span className="ui-field-label">{t("settings.providerModels")}</span>
            <IconButton size="sm" label={fetching ? t("settings.providerFetchingModels") : t("settings.providerFetchModels")} disabled={busy || fetching} onClick={() => void fetchAvailable()}>
              <RefreshCw size="sm" className={fetching ? "spin" : undefined} />
            </IconButton>
          </div>
          <div className="provider-fetch-extra">
            <Input
              size="sm"
              data-modal-initial-focus=""
              value={extraModel}
              onChange={(event) => setExtraModel(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !isComposing(event)) {
                  event.preventDefault();
                  addManual();
                }
              }}
              placeholder={t("settings.providerAddModelPlaceholder")}
              spellCheck={false}
              disabled={busy}
            />
            <IconButton size="sm" label={t("settings.providerCustomAdd")} disabled={busy || !extraModel.trim()} onClick={addManual}>
              <Plus size="sm" />
            </IconButton>
          </div>
          {known.length > 0 ? (
            <div className="provider-fetch-picker">
              {known.length > 8 ? <SearchInput size="sm" value={search} onChange={setSearch} placeholder={t("settings.providerSearchModels")} label={t("settings.providerSearchModels")} /> : null}
              <div className="provider-fetch-list" role="group" aria-label={t("settings.providerModels")}>
                {shown.map((modelId) => (
                  <div key={modelId} className="provider-fetch-item">
                    <Checkbox
                      checked={selected.has(modelId)}
                      label={modelId}
                      onChange={(checked) =>
                        setSelected((prev) => {
                          const next = new Set(prev);
                          if (checked) next.add(modelId);
                          else next.delete(modelId);
                          return next;
                        })
                      }
                    />
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          {failed ? <Alert tone="danger" title={failed} /> : null}
        </div>
      </form>
    </Dialog>
  );
}
