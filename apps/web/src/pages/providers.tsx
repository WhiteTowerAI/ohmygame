// Settings → Providers, as OhMyGame's (models-settings.tsx): the default model for each kind of media, then one list
// of the companies whose keys give OhMyGame its models (`omg provider list`), and installed plugins that make media.
// Each opens a page of its own (/settings/providers/<id>): its key, its models and the plugin that makes its media.
// A model service's plugin page shows the same page as its Settings.
import { type FormEvent, type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { engine, isLocal, onNewEvents, pluginSecretTitle, pluginTitle } from "../engine.ts";
import { t, type Words, wordsIn } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { Ban, ChevronLeft, ChevronRight, CirclePlus, ExternalLink, Pencil, Plus, RefreshCw, Search, SlidersHorizontal } from "../icons.ts";
import { Alert, Button, Checkbox, Dialog, Empty, Field, IconButton, Input, Loading, SearchInput, Select, Switch, Tabs, Tooltip, useConfirm, useToast } from "../ui/index.ts";
import { openSignIn, useUser } from "./account.tsx";
import { EditableRow, failure, Group, Row, SettingsMark, useConfig } from "./settings.tsx";
import { type AgentRow, agentStateOf, setAgentShown } from "./settings-agents.tsx";
import { PluginTile } from "../plugin-tile.tsx";
import { mediaModelName, providerLabel } from "../providers/icons.ts";
import { effortLabel, ProviderMark } from "./model-picker.tsx";
import { type AccountSubscription, money } from "./settings-account.tsx";

const MEDIA = ["image", "video", "3d", "audio"] as const;
const KINDS = ["language", "image", "video", "3d", "audio"] as const;
type Kind = (typeof KINDS)[number];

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

interface CustomModelConfig {
  name?: string;
  reasoning?: boolean;
  thinkingLevels?: ThinkingLevel[];
  thinkingFormat?: ThinkingFormat;
  vision?: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_048_576 && tokens % 1_048_576 === 0) return `${tokens / 1_048_576}M`;
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1024 && tokens % 1024 === 0) return `${tokens / 1024}K`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

interface ModelProvider {
  id: string;
  title: string;
  /** One an installed plugin adds: its name in the plugin's words. */
  displayName?: Words;
  kinds: Kind[];
  keyUrl?: string;
  set: boolean;
  enabled: boolean;
  baseUrl?: string;
  defaultBaseUrl?: string;
  canBaseUrl?: boolean;
  /** Pi's provider: its language models are `<pi>/<model>`. */
  pi?: string;
  /** Default wire API for a built-in Pi language provider. */
  piApi?: Api;
  /** User-added extra models for a built-in Pi language provider. */
  extraModels?: { models: string[]; modelConfigs?: Record<string, CustomModelConfig> };
  plugin?: string;
  pluginKey?: string;
  /** One added by its address (`omg provider add`). */
  custom?: { url: string; api: string; models: string[]; discoveredModels?: string[]; modelConfigs?: Record<string, CustomModelConfig> };
}

const nameOf = (provider: ModelProvider) => (provider.displayName ? wordsIn(provider.displayName) : provider.title);
const pagePath = (provider: ModelProvider) => `/settings/providers/${encodeURIComponent(provider.id)}`;

/** The APIs a custom provider may speak, as OhMyGame's custom provider dialog names them. */
const APIS = [
  { value: "openai-completions", label: "OpenAI Chat Completions" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic Messages" },
  { value: "google-generative-ai", label: "Google Gemini" },
  { value: "openai-images", label: "OpenAI Images" },
] as const;
type Api = (typeof APIS)[number]["value"];

interface Listed {
  name: string;
  label?: string;
  default?: boolean;
}

/** `detail`: one provider's page. */
export function Providers({ detail }: { detail?: string }) {
  return detail === "ohmygame" ? <OhMyGameProviderDetail /> : detail ? <ProviderDetail key={detail} id={detail} /> : <ProviderList />;
}

function ProviderList() {
  const local = isLocal();
  const config = useConfig();
  const [models, setModels] = useState<Record<string, Listed[]>>();
  const [providers, setProviders] = useState<ModelProvider[]>();
  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [togglingAgent, setTogglingAgent] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const [kind, setKind] = useState<"all" | "added" | Kind>("all");
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [own, setOwn] = useState<OwnModels>();
  // Whether Codex Image is on; undefined without Codex.
  const [codexImage, setCodexImage] = useState<boolean>();
  const user = useUser();
  const load = useCallback(async () => {
    try {
      const [listed, offered, loadedAgents] = await Promise.all([
        engine.run("models", {}),
        engine.run("providers", {}),
        engine.run("agents", {}).catch(() => undefined),
      ]);
      const lists = listed.data as { media: { media: string; models: Listed[] }[]; codexImage?: boolean };
      setModels(Object.fromEntries(lists.media.map((list) => [list.media, list.models])));
      setCodexImage(lists.codexImage);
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
  useEffect(() => onNewEvents((event) => (event.type === "providers.changed" || event.type === "plugin.changed") && void load()), [load]);
  const error = failed ?? config.failed;
  // Defaults matter once some model can be picked: from a provider, the OhMyGame app, or one set before.
  const hasModels = MEDIA.some((media) => models?.[media]?.length || config.value(`gen.${media}`));
  // A custom provider is added whether or not it has a key (a model on this computer needs none).
  const added = providers?.filter((provider) => provider.set || provider.custom) ?? [];
  const installedAgents = agents.filter((agent) => agent.installed && agent.name !== "pi");
  const readyAgents = installedAgents.filter((agent) => !agent.hidden && !agent.needs);
  const addedCount = added.length + readyAgents.length + (own?.signedIn ? 1 : 0) + (codexImage ? 1 : 0);
  // Added goes with the last provider in it.
  const shown = kind === "added" && !addedCount ? "all" : kind;
  const words = query.trim().toLowerCase();
  const found = (text: string) => !words || text.toLowerCase().includes(words);
  const matches = (provider: ModelProvider) => (shown === "all" || shown === "added" || provider.kinds.includes(shown)) && found(`${nameOf(provider)} ${provider.id}`);
  const shownAgents = (shown === "added" ? readyAgents : shown === "all" || shown === "language" ? installedAgents : []).filter((agent) =>
    found(`${agent.title} ${agent.name} ${t("settings.providerAgents")} ${t("settings.providerKinds.language")}`),
  );
  const rest = (providers ?? []).filter((provider) => !added.includes(provider) && shown !== "added" && matches(provider));
  const tabs = [
    { value: "all" as const, label: t("settings.providerFilter.all") },
    ...(addedCount ? [{ value: "added" as const, label: t("settings.providerFilter.added"), count: addedCount }] : []),
    ...KINDS.map((each) => ({ value: each, label: t(`settings.providerKinds.${each}`) })),
  ];
  // As OhMyGame's: the default for each kind first, each model with its provider's mark; Automatic names the one it takes.
  const mark = (model: Listed) => {
    const provider = model.name.split("/")[0]!;
    const found = providers?.find((each) => each.id === provider || each.plugin === provider);
    return <ProviderMark provider={provider} model={model.name} name={found ? nameOf(found) : provider} />;
  };
  const defaults = hasModels ? (
      <Group title={t("settings.models")}>
        {/* As OhMyGame's, a kind shows once some model makes it. */}
        {MEDIA.filter((media) => models?.[media]?.length || config.value(`gen.${media}`)).map((media) => {
          const list = models?.[media] ?? [];
          const rawCurrent = config.value(`gen.${media}`);
          const current = rawCurrent?.trim().toLowerCase() === "off" ? "off" : (rawCurrent ?? "");
          const automatic = list.find((model) => model.default) ?? list[0];
          const options = [
            automatic
              ? { value: "", label: t("settings.automaticModel", { model: mediaModelName(automatic) }), icon: mark(automatic) }
              : { value: "", label: t("settings.automatic") },
            { value: "off", label: t("settings.mediaOff"), icon: <Ban size="sm" /> },
            ...list.map((model) => {
              const providerId = model.name.split("/")[0]!;
              const from = providers?.find((each) => each.id === providerId || each.plugin === providerId);
              const description = from ? nameOf(from) : providerLabel(providerId);
              return { value: model.name, label: mediaModelName(model), description, icon: mark(model) };
            }),
            // Set to one this page doesn't list (the app's, or a plugin since removed): still shown.
            ...(current && current !== "off" && !list.some((model) => model.name === current) ? [{ value: current, label: current }] : []),
          ];
          return (
            <Row key={media} compact title={t(`settings.media.${media}`)}>
              <Select size="sm" label={t(`settings.media.${media}`)} value={current} options={options} disabled={!models || (!list.length && !current)} onChange={(next) => void config.change(`gen.${media}`, next)} />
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
  // What OhMyGame brings without a key: the account's models, and Codex Image with Codex.
  const ownRow = own && (shown === "all" || shown === "language" || (shown === "added" && own.signedIn)) && found("OhMyGame");
  const codexRow = codexImage !== undefined && (shown === "all" || shown === "image" || (shown === "added" && codexImage)) && found("Codex Image");
  const builtIn =
    ownRow || codexRow ? (
      <section className="settings-group" aria-label="OhMyGame">
        <div className="settings-card">
          {ownRow ? <OwnModelsRow own={own} userId={user?.id} onToggle={local && own.signedIn ? (on) => void toggleProvider("ohmygame", on) : undefined} /> : null}
          {codexRow ? (
            <CodexImageRow
              on={codexImage}
              onChange={async (on) => {
                setCodexImage(on);
                await config.change("gen.codex-image", on ? "" : "off");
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
        <CustomDialog
          onClose={() => setAdding(false)}
          onSaved={async () => {
            setAdding(false);
            await load();
          }}
        />
      ) : null}
      {defaults}
      {!providers ? (
        failed ? null : <Loading />
      ) : (
        <section className="settings-catalogue" aria-label={t("settings.providers")}>
          <header className="settings-catalogue-head">
            <div>
              {hasModels || !(addedCount || own?.models.length) ? (
                <h2>{addedCount || own?.models.length ? t("settings.providers") : t("settings.providersStart")}</h2>
              ) : null}
            </div>
            {local ? (
              <Button size="sm" variant="ghost" icon={<CirclePlus size="sm" />} onClick={() => setAdding(true)}>
                {t("settings.providerCustom")}
              </Button>
            ) : null}
          </header>
          <div className="settings-catalogue-filters">
            <SearchInput value={query} onChange={setQuery} placeholder={t("settings.providerSearch")} label={t("settings.providerSearch")} />
            <Tabs variant="pills" label={t("settings.providerFilter.label")} tabs={tabs} value={shown} onChange={setKind} />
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
                    icon={<SettingsMark id={agent.name} name={agent.title} />}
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
          {rest.length ? <ProviderGroup title={added.length ? t("settings.providersMore") : t("settings.providers")} providers={rest} /> : null}
          {!builtIn && !shownAgents.length && !added.some(matches) && !rest.length ? <Empty icon={<Search size="md" />} title={t("settings.providerNoMatch")} /> : null}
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
  // The account's subscription plan and remaining included usage, when the cloud reports it.
  const [sub, setSub] = useState<AccountSubscription>();
  useEffect(() => {
    setSub(undefined);
    if (!own.signedIn || !userId) return;
    let live = true;
    engine.run("account_subscription", {}).then(
      (result) => live && setSub(result.data as AccountSubscription),
      () => live && setSub(undefined),
    );
    return () => {
      live = false;
    };
  }, [own.signedIn, userId]);
  const enabled = own.enabled !== false;
  const remaining = sub?.current && sub.quota ? Math.max(sub.quota.total - sub.quota.used, 0) : typeof sub?.wallet_credits === "number" ? sub.wallet_credits : undefined;
  const baseMeta = !own.signedIn
    ? t("settings.ownSignIn")
    : sub?.current
      ? [sub.current.plan_name, ...(own.models.length ? [t("settings.ownModels", { count: own.models.length })] : []), ...(remaining !== undefined ? [t("settings.ownBalance", { amount: money(remaining) })] : [])].join(" · ")
      : sub?.activation
        ? t("settings.account.activating", { plan: sub.activation.plan_name })
        : sub?.payment_issue
          ? t("settings.account.paymentIssue", { status: sub.payment_issue.status })
          : own.models.length
            ? t("settings.ownModels", { count: own.models.length })
            : t("settings.ownModelsNone");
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

/** OhMyGame's own provider page (`/settings/providers/ohmygame`): subscription status, enable toggle, and synced models. */
function OhMyGameProviderDetail() {
  const local = isLocal();
  const toast = useToast();
  const user = useUser();
  const [own, setOwn] = useState<OwnModels>();
  const [hiddenModels, setHiddenModels] = useState<Set<string>>(new Set());
  const [media, setMedia] = useState<Record<string, PageModel[]>>({});
  const [sub, setSub] = useState<AccountSubscription>();
  const [failed, setFailed] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async (): Promise<string[]> => {
    const id = ++seq.current;
    try {
      const [offered, listed] = await Promise.all([engine.run("providers", {}), engine.run("models", { all: true })]);
      if (id !== seq.current) return [];
      const offeredData = offered.data as { ohmygame?: OwnModels; hiddenModels?: string[] };
      const ownData = offeredData.ohmygame ?? { signedIn: Boolean(user), enabled: true, models: [] };
      const nextMedia = Object.fromEntries(
        (listed.data as { media: { media: string; models: PageModel[] }[] }).media.map((list) => [list.media, list.models.filter((model) => model.name.startsWith("ohmygame/"))]),
      );
      setOwn(ownData);
      setHiddenModels(new Set(offeredData.hiddenModels ?? []));
      setMedia(nextMedia);
      setFailed(undefined);
      if (ownData.signedIn && user?.id) {
        engine.run("account_subscription", {}).then(
          (result) => id === seq.current && setSub(result.data as AccountSubscription),
          () => id === seq.current && setSub(undefined),
        );
      } else {
        setSub(undefined);
      }
      return [...ownData.models.map((model) => `ohmygame/${model}`), ...Object.values(nextMedia).flat().map((model) => model.name)];
    } catch (cause) {
      if (id === seq.current) setFailed(failure(cause));
      return [];
    }
  }, [user]);

  useEffect(() => {
    void load();
    return () => {
      seq.current += 1;
    };
  }, [load]);
  useEffect(() => onNewEvents((event) => (event.type === "providers.changed" || event.type === "plugin.changed") && void load()), [load]);

  const refreshModels = async () => {
    setRefreshing(true);
    setFailed(undefined);
    const before = new Set([...(own?.models ?? []).map((id) => `ohmygame/${id}`), ...Object.values(media).flat().map((model) => model.name)]);
    try {
      await engine.run("account_subscription", { refresh: true });
      const after = await load();
      const added = after.filter((name) => !before.has(name)).length;
      toast({ title: added ? t("settings.providerNewModels", { count: added }) : t("settings.providerNoNewModels") });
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

  if (!own) return failed ? <Alert tone="danger" title={failed} /> : <Loading />;

  const enabled = own.enabled !== false;
  const languageModels: PageModel[] = own.models.map((id) => ({ name: `ohmygame/${id}`, label: id }));
  const mediaKinds = MEDIA.filter((kind) => (media[kind]?.length ?? 0) > 0);
  const kinds: Kind[] = ["language", ...mediaKinds];
  const totalModels = languageModels.length + mediaKinds.reduce((sum, kind) => sum + (media[kind]?.length ?? 0), 0);
  const remaining = sub?.current && sub.quota ? Math.max(sub.quota.total - sub.quota.used, 0) : typeof sub?.wallet_credits === "number" ? sub.wallet_credits : undefined;
  const subTitle = sub?.current
    ? sub.current.plan_name
    : sub?.activation
      ? t("settings.account.activating", { plan: sub.activation.plan_name })
      : sub?.payment_issue
        ? t("settings.account.paymentIssue", { status: sub.payment_issue.status })
        : t("settings.account.notSubscribed");
  const subDescription = sub?.current
    ? [remaining !== undefined ? t("settings.ownBalance", { amount: money(remaining) }) : undefined, totalModels ? t("settings.ownModels", { count: totalModels }) : undefined].filter(Boolean).join(" · ")
    : sub?.activation
      ? t("settings.account.activatingHint")
      : sub?.payment_issue
        ? t("settings.account.paymentIssueHint")
        : t("settings.account.notSubscribedHint");
  const hasSubscription = Boolean(sub?.current || sub?.activation || sub?.payment_issue);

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
      <Group title={t("settings.providerConnection")}>
        {!own.signedIn ? (
          <Row title={t("settings.signedOut")} description={t("settings.ownSignIn")}>
            <Button size="sm" variant="primary" onClick={openSignIn}>
              {t("sidebar.signIn")}
            </Button>
          </Row>
        ) : (
          <Row title={subTitle} description={subDescription}>
            <Button size="sm" variant={hasSubscription ? "ghost" : "primary"} onClick={() => navigate("/settings/account")}>
              {hasSubscription ? t("settings.account.manage") : t("settings.account.viewPlans")}
            </Button>
          </Row>
        )}
      </Group>
      <Group
        title={t("settings.providerModelsTitle")}
        bare={own.signedIn && enabled}
        actions={
          own.signedIn ? (
            <IconButton size="sm" label={t("settings.providerRefreshModels")} disabled={refreshing} onClick={() => void refreshModels()}>
              <RefreshCw size="sm" className={refreshing ? "spin" : undefined} />
            </IconButton>
          ) : undefined
        }
      >
        {own.signedIn && enabled ? (
          kinds.map((kind) => (
            <ModelList
              key={kind}
              kind={kind}
              models={kind === "language" ? languageModels : media[kind]}
              ready
              hiddenModels={hiddenModels}
              onVisibility={local ? updateVisibility : undefined}
            />
          ))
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

/** Codex Image: draws with the person's Codex sign-in, so it has a switch instead of a key. */
function CodexImageRow({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className="settings-row settings-provider-row">
      <span className="settings-row-icon">
        <SettingsMark id="codex" name="Codex" />
      </span>
      <div className="settings-row-text">
        <strong>
          <span className="settings-provider-name">Codex Image</span>
        </strong>
        <span className="settings-meta">{t("settings.codexImage")}</span>
      </div>
      <div className="settings-row-control">
        <Switch checked={on} label={t("settings.codexImageSwitch")} onChange={onChange} />
        <span className="settings-row-chevron-spacer" aria-hidden="true" />
      </div>
    </div>
  );
}

function ProviderGroup({ title, providers, onToggle }: { title: string; providers: ModelProvider[]; onToggle?: (id: string, enabled: boolean) => void }) {
  return (
    <section className="settings-group" aria-label={title}>
      <header>
        <div>
          <h2>
            {title} <span className="settings-count">{providers.length}</span>
          </h2>
        </div>
      </header>
      <div className="settings-card">
        {providers.map((provider) => (
          <ProviderRow key={provider.id} provider={provider} onToggle={onToggle} />
        ))}
      </div>
    </section>
  );
}

/** What a provider makes, as small labels; a custom one says so. */
function Kinds({ provider }: { provider: ModelProvider }) {
  return (
    <span className="settings-meta">
      {[...provider.kinds.map((kind) => t(`settings.providerKinds.${kind}`)), ...(provider.custom ? [t("settings.providerCustom")] : [])].map((label) => (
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
        <SettingsMark id={provider.id} name={name} />
      </span>
      <div className="settings-row-text">
        <strong>
          <span className="settings-provider-name">{name}</span>
        </strong>
        <span className="settings-meta settings-provider-details">
          <Kinds provider={provider} />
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
  icon?: string;
  builtIn?: true;
  keys: Record<string, boolean>;
  keyNotes: Record<string, Words>;
  keyTitles?: Record<string, Words>;
}

/** A model on a provider's page: `models` lists media models, `chat models` Pi's language models. */
interface PageModel {
  name: string;
  label?: string;
  default?: boolean;
}

/** How many of a kind's models show before Show all. */
const FEW_MODELS = 8;

/** Compact provider card shown in a model-service plugin's Settings tab, linking straight to Settings › Providers. */
export function ProviderCard({ plugin, fallback, onChanged }: { plugin: string; fallback?: ReactNode; onChanged?: () => Promise<void> }) {
  const local = isLocal();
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
  useEffect(() => onNewEvents((event) => (event.type === "providers.changed" || event.type === "plugin.changed") && void load()), [load]);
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

/** One provider's page: its key, Base URL, models by kind, and linked plugin. */
function ProviderDetail({ id }: { id: string }) {
  const local = isLocal();
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [provider, setProvider] = useState<ModelProvider | null>();
  const [hiddenModels, setHiddenModels] = useState<Set<string>>(new Set());
  const [media, setMedia] = useState<Record<string, PageModel[]>>({});
  const [language, setLanguage] = useState<PageModel[]>();
  const [from, setFrom] = useState<PluginRow>();
  const [failed, setFailed] = useState<string>();
  const [editingCustom, setEditingCustom] = useState(false);
  const [addingBuiltInModels, setAddingBuiltInModels] = useState(false);
  const [configuringModel, setConfiguringModel] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const [offered, listed, plugins] = await Promise.all([engine.run("providers", {}), engine.run("models", { all: true }), engine.run("plugin_list", { all: true })]);
      if (seq !== loadSeq.current) return;
      const offeredData = offered.data as { providers: ModelProvider[]; hiddenModels?: string[] };
      const found = offeredData.providers.find((each) => each.id === id) ?? null;
      setProvider(found);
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
  useEffect(() => onNewEvents((event) => (event.type === "providers.changed" || event.type === "plugin.changed") && void load()), [load]);
  if (provider === undefined) return failed ? <Alert tone="danger" title={failed} /> : <Loading />;
  if (provider === null) return <Empty title={t("settings.providerMissing")} action={<Button onClick={() => navigate("/settings/providers")}>{t("settings.nav.providers")}</Button>} />;
  const name = nameOf(provider);
  const configured = provider.set || Boolean(provider.custom);
  // The provider's own key (a plugin's one key is it), then the plugin's other keys (e.g. second region or speech
  // service; saving one on a bundled provider plugin auto-installs it, matching primary apiKey).
  const ownKey = !provider.plugin || Boolean(provider.pluginKey);
  const pluginKeys = from ? Object.keys(from.keys).filter((key) => key !== provider.pluginKey) : [];
  const hasPluginKey = pluginKeys.some((key) => from?.keys[key]);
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
    if (!provider.custom && !provider.pi) return;
    setRefreshing(true);
    try {
      const result = (await engine.run("provider_fetch_models", { provider: provider.id, refresh: true })).data as { added?: string[]; removed?: string[] };
      const added = result.added?.length ?? 0;
      const removed = result.removed?.length ?? 0;
      const title =
        added && removed
          ? t("settings.providerModelsUpdated", { added, removed })
          : added
            ? t("settings.providerNewModels", { count: added })
            : removed
              ? t("settings.providerRemovedModels", { count: removed })
              : t("settings.providerNoNewModels");
      toast({ title });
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
  const kinds = provider.kinds.filter((kind) => kind === "language" || media[kind]?.length || !provider.set);
  const customLanguage = Boolean(provider.custom && provider.custom.api !== "openai-images");
  const builtInLanguage = Boolean(provider.pi && !provider.custom);
  const extraModelSet = builtInLanguage && provider.extraModels?.models.length ? new Set(provider.extraModels.models) : undefined;
  const activeModelConfigs = customLanguage ? provider.custom?.modelConfigs : builtInLanguage ? provider.extraModels?.modelConfigs : undefined;
  return (
    <div className="settings-provider-detail">
      {editingCustom && provider.custom ? (
        <CustomDialog
          provider={provider}
          onClose={() => setEditingCustom(false)}
          onSaved={async () => {
            setEditingCustom(false);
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
      {configuringModel && (customLanguage || (builtInLanguage && extraModelSet?.has(configuringModel))) ? (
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
        <span className="settings-detail-mark">{from?.icon && !provider.pi && !provider.keyUrl ? <PluginTile slug={from.name} name={name} icon={from.icon} size="lg" /> : <SettingsMark id={provider.id} name={name} />}</span>
        <div className="settings-detail-title">
          <h1>{name}</h1>
          <p className="settings-provider-details">
            <Kinds provider={provider} />
          </p>
        </div>
        {(configured || hasPluginKey) && local ? (
          <div className="settings-detail-actions">
            <Switch
              checked={provider.enabled}
              label={t("settings.providerEnableName", { name })}
              onChange={(on) => void engine.run("provider_enable", { provider: provider.id, enabled: on }).then(load, (cause) => setFailed(failure(cause)))}
            />
          </div>
        ) : null}
      </header>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      <Group
        title={t("settings.providerConnection")}
        actions={
          provider.custom && local ? (
            <IconButton size="sm" label={t("settings.providerEdit")} onClick={() => setEditingCustom(true)}>
              <Pencil size="sm" />
            </IconButton>
          ) : undefined
        }
        footer={
          provider.keyUrl ? (
            <a className="provider-key-link" href={provider.keyUrl} target="_blank" rel="noreferrer">
              {t("settings.providerGetKey", { name })} <ExternalLink size="xs" />
            </a>
          ) : undefined
        }
      >
        {provider.custom ? (
          <>
            <Row title={t("settings.providerBaseUrl")}>
              <Tooltip content={provider.custom.url}>
                <span className="settings-folder-path">{provider.custom.url}</span>
              </Tooltip>
            </Row>
            <Row title={t("settings.providerApi")}>
              <span className="settings-value">{APIS.find((api) => api.value === provider.custom!.api)?.label ?? provider.custom.api}</span>
            </Row>
          </>
        ) : null}
        {ownKey ? (
          <EditableRow
            title={t("settings.providerApiKey")}
            description={provider.custom && !provider.set ? t("settings.providerKeyOptional") : undefined}
            secret
            set={provider.set}
            defaultOpen={!provider.set && !provider.custom}
            editable={local}
            placeholder={t("plugins.keyPlaceholder")}
            onSave={async (value) => (await engine.run("provider_key", { provider: provider.id, value }), await load())}
          />
        ) : null}
        {provider.canBaseUrl ? (
          <EditableRow
            title={t("settings.providerBaseUrl")}
            value={provider.baseUrl}
            defaultValue={provider.defaultBaseUrl}
            editable={local}
            placeholder={provider.defaultBaseUrl ?? "https://api.example.com/v1"}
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
              onSave={async (value) => (await engine.run("plugin_config", { plugin: provider.plugin!, key, value }), await load())}
            />
          );
        })}
        {!ownKey && !pluginKeys.length && !provider.custom ? <Row title={t("settings.providerApiKey")} description={t("settings.providerNoKey")} /> : null}
      </Group>
      <Group
        title={t("settings.providerModelsTitle")}
        bare={provider.enabled && (configured || hasPluginKey)}
        actions={
          local && (provider.custom || (builtInLanguage && configured && provider.enabled)) ? (
            <>
              {builtInLanguage ? (
                <IconButton size="sm" label={t("settings.providerAddModel")} onClick={() => setAddingBuiltInModels(true)}>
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
          kinds.map((kind) => (
            <ModelList
              key={kind}
              kind={kind}
              models={
                kind === "language"
                  ? provider.custom && !language?.length
                    ? provider.custom.models.map((model) => ({ name: `${provider.id}/${model}`, label: provider.custom?.modelConfigs?.[model]?.name }))
                    : language
                  : media[kind]
              }
              ready={configured || (kind !== "language" && hasPluginKey)}
              hiddenModels={hiddenModels}
              customConfigs={kind === "language" ? activeModelConfigs : undefined}
              configurableIds={kind === "language" && builtInLanguage ? extraModelSet : undefined}
              onVisibility={local ? updateVisibility : undefined}
              onConfigure={kind === "language" && (customLanguage || Boolean(extraModelSet?.size)) && local ? setConfiguringModel : undefined}
            />
          ))
        ) : (
          <div className="settings-row">
            <span className="settings-row-text">
              <span>{configured || hasPluginKey ? t("settings.providerDisabled") : t("settings.providerModelsAfterKey")}</span>
            </span>
          </div>
        )}
      </Group>
      {from ? (
        <Group title={t("settings.providerPlugin")}>
          <Row
            icon={<PluginTile slug={from.name} name={pluginTitle(from)} icon={from.icon} />}
            title={pluginTitle(from)}
            description={[`v${from.version}`, ...(from.builtIn || provider.keyUrl ? [t("settings.providerBuiltIn")] : [])].join(" · ")}
            onClick={() => navigate(`/plugins/${encodeURIComponent(from.name)}`)}
          >
            <IconButton size="sm" tooltip={false} label={t("settings.providerOpenPlugin")} onClick={() => navigate(`/plugins/${encodeURIComponent(from.name)}`)}>
              <ChevronRight size="md" />
            </IconButton>
          </Row>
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
  models,
  ready,
  hiddenModels,
  customConfigs,
  configurableIds,
  onVisibility,
  onConfigure,
}: {
  kind: Kind;
  models?: PageModel[];
  ready: boolean;
  hiddenModels: Set<string>;
  customConfigs?: Record<string, CustomModelConfig>;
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
  const found = pool.filter((model) => !words || `${model.name} ${model.label ?? ""}`.toLowerCase().includes(words));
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
        <h3>
          {title}{" "}
          {ready && list.length ? (
            <span className="settings-count">{hiddenCount ? t("settings.providerModelsShownCount", { shown: visibleCount, total: list.length }) : list.length}</span>
          ) : null}
        </h3>
        <div className="provider-models-tools">
          {ready && list.length > FEW_MODELS ? <SearchInput size="sm" value={query} onChange={setQuery} placeholder={t("settings.providerSearchModels")} label={t("settings.providerSearchModels")} /> : null}
          {ready && onVisibility && list.length > 0 ? (
            <Button size="sm" variant="ghost" onClick={() => setEditing((was) => !was)}>
              {editing ? t("common.done") : t("settings.providerEditModels")}
            </Button>
          ) : null}
        </div>
      </div>
      {editing && ready && list.length > 1 ? (
        <div className="provider-models-bulk">
          <Button size="sm" variant="ghost" disabled={busy || hiddenCount === 0} onClick={() => void change([], list.map((model) => model.name))}>
            {t("settings.providerShowAllModels")}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy || visibleCount === 0} onClick={() => void change(list.map((model) => model.name), [])}>
            {t("settings.providerHideAllModels")}
          </Button>
        </div>
      ) : null}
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
            if (config?.reasoning) caps.push(t("settings.providerModelCapReasoning"));
            if (config?.vision) caps.push(t("settings.providerModelCapVision"));
            if (config?.contextWindow && config?.maxTokens) {
              caps.push(`${formatTokenCount(config.contextWindow)} / ${formatTokenCount(config.maxTokens)}`);
            } else if (config?.contextWindow) {
              caps.push(formatTokenCount(config.contextWindow));
            } else if (config?.maxTokens) {
              caps.push(`≤${formatTokenCount(config.maxTokens)}`);
            }
            const title = mediaModelName(model);
            const showId = title !== id;
            const description =
              showId || caps.length ? (
                <span className="provider-model-meta">
                  {showId ? <span className="plugins-mono">{id}</span> : null}
                  {caps.map((cap) => (
                    <span className="provider-model-cap" key={cap}>
                      {cap}
                    </span>
                  ))}
                </span>
              ) : undefined;
            return (
              <Row key={model.name} compact className="provider-model" title={title} description={description}>
                {editing ? (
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
                ) : null}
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

/** Add or edit a custom provider: name, Base URL, API, key, and model selection (fetched or typed). */
function CustomDialog({ provider, onClose, onSaved }: { provider?: ModelProvider; onClose: () => void; onSaved: () => Promise<void> }) {
  const editing = Boolean(provider?.custom);
  const [name, setName] = useState(provider?.title ?? "");
  const [url, setUrl] = useState(provider?.custom?.url ?? "");
  const [api, setApi] = useState<Api>((provider?.custom?.api as Api) ?? "openai-completions");
  const [key, setKey] = useState("");
  const [models, setModels] = useState(provider?.custom?.models.join(", ") ?? "");
  const [discovered, setDiscovered] = useState<string[]>();
  const [fetchedIds, setFetchedIds] = useState<Set<string>>(() => new Set(provider?.custom?.discoveredModels ?? []));
  const [fetchedFor, setFetchedFor] = useState<{ url: string; api: Api; configs: Record<string, CustomModelConfig> }>();
  const [selected, setSelected] = useState<Set<string>>(() => new Set(provider?.custom?.models ?? []));
  const [modelSearch, setModelSearch] = useState("");
  const [extraModel, setExtraModel] = useState("");
  const [fetching, setFetching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const image = api === "openai-images";
  const typedIds = models.split(/[\s,]+/).filter(Boolean);
  const chosenIds = discovered ? [...selected] : typedIds;
  const validUrl = /^https?:\/\/\S+/.test(url.trim());
  const ready = Boolean(name.trim() && validUrl && (discovered ? chosenIds.length > 0 : (!image && !editing) || typedIds.length > 0));

  const fetchAvailable = async () => {
    if (!validUrl) return;
    setFetching(true);
    setFailed(undefined);
    try {
      const targetUrl = url.trim();
      const targetApi = api;
      const result = (
        await engine.run("provider_fetch_models", {
          url: targetUrl,
          api: targetApi,
          ...(key.trim() ? { key: key.trim() } : {}),
          ...(provider ? { provider: provider.id } : {}),
        })
      ).data as { models: string[]; modelConfigs?: Record<string, CustomModelConfig>; truncated?: boolean };
      const existing = discovered ? [...selected] : typedIds;
      const fetchedSet = new Set(result.models);
      const keepManual = (id: string) => Boolean(result.truncated) || !fetchedIds.has(id) || fetchedSet.has(id);
      const keptExisting = existing.filter(keepManual);
      const merged = [...new Set([...keptExisting, ...result.models])];
      setDiscovered(merged);
      setFetchedIds(result.truncated ? new Set([...fetchedIds, ...result.models]) : fetchedSet);
      setFetchedFor({ url: targetUrl, api: targetApi, configs: result.modelConfigs ?? {} });
      setSelected(new Set(keptExisting.length ? keptExisting : result.models.slice(0, 12)));
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setFetching(false);
    }
  };

  const addExtra = () => {
    const id = extraModel.trim();
    if (!id) return;
    setDiscovered((prev) => (prev ? (prev.includes(id) ? prev : [id, ...prev]) : [id]));
    setSelected((prev) => new Set([...prev, id]));
    setExtraModel("");
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setFailed(undefined);
    try {
      const targetUrl = url.trim();
      const activeConfigs = !image && fetchedFor && fetchedFor.url === targetUrl && fetchedFor.api === api ? fetchedFor.configs : undefined;
      const pickedConfigs = activeConfigs
        ? Object.fromEntries(chosenIds.flatMap((id) => (Object.hasOwn(activeConfigs, id) ? [[id, activeConfigs[id]!]] : [])))
        : undefined;
      const hasConfigs = Boolean(pickedConfigs && Object.keys(pickedConfigs).length);
      const discoveredModels = chosenIds.filter((id) => fetchedIds.has(id));
      if (editing && provider) {
        await engine.run("provider_update", {
          provider: provider.id,
          name: name.trim(),
          url: targetUrl,
          api,
          models: chosenIds,
          discoveredModels,
          ...(hasConfigs ? { modelConfigs: pickedConfigs } : {}),
          ...(key.trim() ? { key: key.trim() } : {}),
        });
      } else {
        await engine.run("provider_add", {
          name: name.trim(),
          url: targetUrl,
          api,
          ...(key.trim() ? { key: key.trim() } : {}),
          ...(chosenIds.length ? { models: chosenIds } : {}),
          ...(discoveredModels.length ? { discoveredModels } : {}),
          ...(hasConfigs ? { modelConfigs: pickedConfigs } : {}),
        });
      }
      await onSaved();
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };

  const shownDiscovered = (discovered ?? []).filter((id) => !modelSearch.trim() || id.toLowerCase().includes(modelSearch.trim().toLowerCase()));
  const form = "provider-custom";
  return (
    <Dialog
      open
      size="md"
      title={editing ? t("settings.providerEditTitle") : t("settings.providerCustomTitle")}
      onClose={() => (busy ? undefined : onClose())}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form={form} disabled={busy || !ready}>
            {editing ? t("common.save") : t("settings.providerCustomAdd")}
          </Button>
        </>
      }
    >
      <form id={form} className="provider-key-form" onSubmit={(event) => void submit(event)}>
        <Field label={t("settings.providerName")}>
          {(field) => <Input {...field} value={name} onChange={(event) => setName(event.target.value)} placeholder={t("settings.providerNamePlaceholder")} disabled={busy} />}
        </Field>
        <Field label={t("settings.providerBaseUrl")} hint={t("settings.providerUrlHint")}>
          {(field) => <Input {...field} value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://api.example.com/v1" spellCheck={false} disabled={busy} />}
        </Field>
        <Field label={t("settings.providerApi")}>
          {(field) => <Select id={field.id} label={t("settings.providerApi")} value={api} options={APIS} onChange={setApi} disabled={busy} />}
        </Field>
        <Field label={t("settings.providerApiKey")}>
          {(field) => (
            <Input
              {...field}
              type="password"
              value={key}
              onChange={(event) => setKey(event.target.value)}
              placeholder={editing && provider?.set ? t("settings.providerKeepKey") : t("settings.providerKeyOptional")}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
          )}
        </Field>
        <div className="ui-field">
          <div className="provider-fetch-head">
            <span className="ui-field-label">{t("settings.providerModels")}</span>
            <IconButton size="sm" label={fetching ? t("settings.providerFetchingModels") : t("settings.providerFetchModels")} disabled={busy || fetching || !validUrl} onClick={() => void fetchAvailable()}>
              <RefreshCw size="sm" className={fetching ? "spin" : undefined} />
            </IconButton>
          </div>
          {discovered ? (
            <div className="provider-fetch-picker">
              {discovered.length > 8 ? <SearchInput size="sm" value={modelSearch} onChange={setModelSearch} placeholder={t("settings.providerSearchModels")} label={t("settings.providerSearchModels")} /> : null}
              <div className="provider-fetch-bulk">
                <span>{t("settings.providerSelectedCount", { selected: selected.size, total: discovered.length })}</span>
                <Button size="sm" variant="ghost" onClick={() => setSelected(new Set(discovered))}>
                  {t("settings.providerShowAllModels")}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                  {t("settings.providerHideAllModels")}
                </Button>
              </div>
              <div className="provider-fetch-list" role="group" aria-label={t("settings.providerModels")}>
                {shownDiscovered.map((modelId) => (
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
              <div className="provider-fetch-extra">
                <Input
                  size="sm"
                  value={extraModel}
                  onChange={(event) => setExtraModel(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !isComposing(event)) {
                      event.preventDefault();
                      addExtra();
                    }
                  }}
                  placeholder={t("settings.providerAddModelPlaceholder")}
                  spellCheck={false}
                  disabled={busy}
                />
                <IconButton size="sm" label={t("settings.providerCustomAdd")} disabled={busy || !extraModel.trim()} onClick={addExtra}>
                  <Plus size="sm" />
                </IconButton>
              </div>
              {failed ? <Alert tone="danger" title={failed} /> : null}
            </div>
          ) : (
            <div className="ui-field-control">
              <Input aria-label={t("settings.providerModels")} value={models} onChange={(event) => setModels(event.target.value)} placeholder={image ? "gpt-image-2" : "gpt-5, claude-sonnet-5"} spellCheck={false} disabled={busy} />
              {failed ? <p className="ui-field-error">{failed}</p> : <p className="ui-field-hint">{image ? t("settings.providerModelsImage") : t("settings.providerModelsHint")}</p>}
            </div>
          )}
        </div>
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
      const novel = result.models.filter((id) => !existingBuiltIn.has(id));
      const pool = novel.length ? novel : result.models;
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

/** Configure per-model capabilities (reasoning depth, thinking format, vision, context & output limits) for a custom or built-in extra language model. */
function CustomModelDialog({
  provider,
  model,
  config,
  onClose,
  onSaved,
}: {
  provider: ModelProvider;
  model: string;
  config?: CustomModelConfig;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const isOpenAiCompletions = (provider.custom?.api ?? provider.piApi) === "openai-completions";
  const initialName = config?.name ?? "";
  const initialReasoning = Boolean(config?.reasoning);
  const initialLevels: readonly ThinkingLevel[] = config?.thinkingLevels?.length ? config.thinkingLevels : DEFAULT_THINKING_LEVELS;
  const initialFormat: ThinkingFormatOption = config?.thinkingFormat ?? "auto";
  const initialVision = Boolean(config?.vision);
  const initialContext = config?.contextWindow ?? 0;
  const initialMax = config?.maxTokens ?? 0;

  const [name, setName] = useState(initialName);
  const [reasoning, setReasoning] = useState(initialReasoning);
  const [levels, setLevels] = useState<ThinkingLevel[]>(() => [...initialLevels]);
  const [thinkingFormat, setThinkingFormat] = useState<ThinkingFormatOption>(initialFormat);
  const [vision, setVision] = useState(initialVision);
  const [contextWindow, setContextWindow] = useState(initialContext ? String(initialContext) : "");
  const [maxTokens, setMaxTokens] = useState(initialMax ? String(initialMax) : "");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();

  const toggleLevel = (level: ThinkingLevel) => {
    setLevels((prev) => {
      if (prev.includes(level)) return prev.length > 1 ? prev.filter((each) => each !== level) : prev;
      return THINKING_LEVELS.filter((each) => each === level || prev.includes(each));
    });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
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
    const trimmedName = name.trim();
    const isDefaultLevels = levels.length === DEFAULT_THINKING_LEVELS.length && DEFAULT_THINKING_LEVELS.every((level, index) => levels[index] === level);
    const levelsChanged = levels.length !== initialLevels.length || initialLevels.some((level, index) => levels[index] !== level);
    const patch: Record<string, unknown> = {};
    if (trimmedName !== initialName) patch.name = trimmedName;
    if (reasoning !== initialReasoning) patch.reasoning = reasoning;
    if (reasoning) {
      if (levelsChanged || (reasoning !== initialReasoning && !isDefaultLevels)) {
        patch.thinkingLevels = isDefaultLevels ? [] : levels;
      }
      if (isOpenAiCompletions && (thinkingFormat !== initialFormat || (reasoning !== initialReasoning && thinkingFormat !== "auto"))) {
        patch.thinkingFormat = thinkingFormat;
      }
    }
    if (vision !== initialVision) patch.vision = vision;
    if (parsedContext !== initialContext) patch.contextWindow = parsedContext;
    if (parsedMax !== initialMax) patch.maxTokens = parsedMax;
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

  const formatOptions = THINKING_FORMAT_OPTIONS.map((option) => ({ value: option.value, label: option.label() }));
  const form = "provider-model-config";
  return (
    <Dialog
      open
      size="md"
      title={t("settings.providerModelTitle")}
      description={<span className="plugins-mono">{model}</span>}
      onClose={() => (busy ? undefined : onClose())}
      footer={
        <>
          {config ? (
            <Button className="provider-model-reset" variant="ghost" disabled={busy} onClick={() => void reset()}>
              {t("settings.providerModelReset")}
            </Button>
          ) : null}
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
        {failed ? <Alert tone="danger" title={failed} /> : null}
        <Field label={t("settings.providerModelDisplayName")}>
          {(field) => <Input {...field} value={name} onChange={(event) => setName(event.target.value)} placeholder={model} disabled={busy} />}
        </Field>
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
      </form>
    </Dialog>
  );
}
