// Settings → Providers, as OhMyGame's (models-settings.tsx): the default model for each kind of media, then one list
// of the companies whose keys give OhMyGame its models (`omg provider list`). Connecting one only takes its key
// (`omg provider key`): a language model's goes to Pi, a media one's plugin is installed in the background. OhMyGame
// opens a page per provider; a key is all OhMyGame asks for, so it is a small dialog over the list.
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { engine, isLocal, onNewEvents } from "../engine.ts";
import { t, type Words, wordsIn } from "../i18n.ts";
import { CirclePlus, SettingsMinimal } from "../icons.ts";
import { Alert, Button, Dialog, Empty, Field, IconButton, Input, Loading, SearchInput, Select, Switch, Tabs } from "../ui/index.ts";
import { openSignIn, useUser } from "./account.tsx";
import { failure, Group, KeyControl, Row, SettingsMark, useConfig } from "./settings.tsx";
import { ProviderMark } from "./model-picker.tsx";
import { money, type Usage } from "./settings-account.tsx";

const MEDIA = ["image", "video", "3d", "audio"] as const;
const KINDS = ["language", "image", "video", "3d", "audio"] as const;
type Kind = (typeof KINDS)[number];

interface ModelProvider {
  id: string;
  title: string;
  kinds: Kind[];
  keyUrl?: string;
  set: boolean;
  plugin?: string;
  pluginKey?: string;
  /** One added by its address (`omg provider add`). */
  custom?: { url: string; api: string; models: string[] };
}

/** The APIs a custom provider may speak, as OhMyGame's custom provider dialog names them. */
const APIS = [
  { value: "openai-completions", label: "OpenAI Chat Completions" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic Messages" },
  { value: "openai-images", label: "OpenAI Images" },
] as const;
type Api = (typeof APIS)[number]["value"];

interface Listed {
  name: string;
  label?: string;
  default?: boolean;
}

interface Plugin {
  name: string;
  displayName?: Words;
  keys: Record<string, boolean>;
  keyNotes: Record<string, Words>;
}

export function Providers() {
  const local = isLocal();
  const config = useConfig();
  const [models, setModels] = useState<Record<string, Listed[]>>();
  const [providers, setProviders] = useState<ModelProvider[]>();
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [failed, setFailed] = useState<string>();
  const [kind, setKind] = useState<"all" | "added" | Kind>("all");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<ModelProvider>();
  const [adding, setAdding] = useState(false);
  const [own, setOwn] = useState<OwnModels>();
  // Whether Codex Image is on; undefined without Codex.
  const [codexImage, setCodexImage] = useState<boolean>();
  const user = useUser();
  const load = useCallback(async () => {
    try {
      const [listed, offered, installed] = await Promise.all([engine.run("models", {}), engine.run("providers", {}), engine.run("plugin_list", {}).catch(() => undefined)]);
      const lists = listed.data as { media: { media: string; models: Listed[] }[]; codexImage?: boolean };
      setModels(Object.fromEntries(lists.media.map((list) => [list.media, list.models])));
      setCodexImage(lists.codexImage);
      setProviders((offered.data as { providers: ModelProvider[] }).providers);
      setOwn((offered.data as { ohmygame?: OwnModels }).ohmygame);
      setPlugins((installed?.data as { plugins?: Plugin[] } | undefined)?.plugins ?? []);
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, []);
  // Signing in or out changes OhMyGame's models; the engine says when it has them.
  useEffect(() => void load(), [load, user?.id]);
  useEffect(() => onNewEvents((event) => event.type === "providers.changed" && void load()), [load]);
  const error = failed ?? config.failed;
  // Defaults matter once some model can be picked: from a provider, the OhMyGame app, or one set before.
  const hasModels = MEDIA.some((media) => models?.[media]?.length || config.value(`gen.${media}`));
  // A custom provider is added whether or not it has a key (a model on this computer needs none).
  const added = providers?.filter((provider) => provider.set || provider.custom) ?? [];
  // Added goes with the last provider in it.
  const shown = kind === "added" && !added.length ? "all" : kind;
  const words = query.trim().toLowerCase();
  const found = (text: string) => !words || text.toLowerCase().includes(words);
  const matches = (provider: ModelProvider) => (shown === "all" || shown === "added" || provider.kinds.includes(shown)) && found(`${provider.title} ${provider.id}`);
  const rest = (providers ?? []).filter((provider) => !added.includes(provider) && shown !== "added" && matches(provider));
  // Keys installed plugins need besides their provider's (a second region's key, a plugin from elsewhere).
  const shared = new Set((providers ?? []).flatMap((provider) => (provider.plugin && provider.pluginKey ? [`${provider.plugin}.${provider.pluginKey}`] : [])));
  const pluginKeys = shown !== "all" && shown !== "added" ? [] : plugins.flatMap((plugin) => Object.entries(plugin.keys).filter(([key]) => !shared.has(`${plugin.name}.${key}`) && found(`${wordsIn(plugin.displayName ?? plugin.name)} ${key}`)).map(([key, set]) => ({ plugin, key, set })));
  const tabs = [
    { value: "all" as const, label: t("settings.providerFilter.all") },
    ...(added.length ? [{ value: "added" as const, label: `${t("settings.providerFilter.added")} ${added.length}` }] : []),
    ...KINDS.map((each) => ({ value: each, label: t(`settings.providerKinds.${each}`) })),
  ];
  // As OhMyGame's: the default for each kind first, each model with its provider's mark; Automatic names the one it takes.
  const mark = (model: Listed) => {
    const provider = model.name.split("/")[0]!;
    return <ProviderMark provider={provider} name={providers?.find((each) => each.id === provider)?.title ?? provider} />;
  };
  const defaults = hasModels ? (
      <Group title={t("settings.models")}>
        {/* As OhMyGame's, a kind shows once some model makes it. */}
        {MEDIA.filter((media) => models?.[media]?.length || config.value(`gen.${media}`)).map((media) => {
          const list = models?.[media] ?? [];
          const current = config.value(`gen.${media}`);
          const automatic = list.find((model) => model.default);
          const options = [
            automatic
              ? { value: "", label: t("settings.automaticModel", { model: automatic.label ?? automatic.name }), icon: mark(automatic) }
              : { value: "", label: t("settings.automatic") },
            ...list.map((model) => ({ value: model.name, label: model.label ?? model.name, description: providers?.find((each) => each.id === model.name.split("/")[0])?.title, icon: mark(model) })),
            // Set to one this page doesn't list (the app's, or a plugin since removed): still shown.
            ...(current && !list.some((model) => model.name === current) ? [{ value: current, label: current }] : []),
          ];
          return (
            <Row key={media} compact title={t(`settings.media.${media}`)}>
              <Select size="sm" label={t(`settings.media.${media}`)} value={current ?? ""} options={options} disabled={!models || (!list.length && !current)} onChange={(next) => void config.change(`gen.${media}`, next)} />
            </Row>
          );
        })}
      </Group>
  ) : null;
  // What OhMyGame brings without a key: the account's models, and Codex Image with Codex.
  const ownRow = own && (shown === "all" || shown === "language" || (shown === "added" && own.signedIn)) && found("OhMyGame");
  const codexRow = codexImage !== undefined && (shown === "all" || shown === "image" || (shown === "added" && codexImage)) && found("Codex Image");
  const builtIn =
    ownRow || codexRow ? (
      <section className="settings-group" aria-label="OhMyGame">
        <div className="settings-card">
          {ownRow ? <OwnModelsRow own={own} /> : null}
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
  return (
    <>
      {error ? <Alert tone="danger" title={error} /> : null}
      {open ? (
        <KeyDialog
          provider={open}
          onClose={() => setOpen(undefined)}
          onSaved={async () => {
            setOpen(undefined);
            await load();
          }}
        />
      ) : null}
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
              <h2>{added.length || own?.models.length ? t("settings.providers") : t("settings.providersStart")}</h2>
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
          {added.some(matches) ? <ProviderGroup title={t("settings.providerFilter.added")} providers={added.filter(matches)} local={local} onOpen={setOpen} /> : null}
          {rest.length ? <ProviderGroup title={added.length ? t("settings.providersMore") : t("settings.providers")} providers={rest} local={local} onOpen={setOpen} /> : null}
          {pluginKeys.length ? (
            <Group title={t("settings.pluginKeys")} description={t("settings.pluginKeysHint")}>
              {pluginKeys.map(({ plugin, key, set }) => (
                <Row key={`${plugin.name}.${key}`} title={`${wordsIn(plugin.displayName ?? plugin.name)} · ${key}`} description={plugin.keyNotes[key] && wordsIn(plugin.keyNotes[key])}>
                  <KeyControl plugin={plugin.name} name={key} set={set} local={local} onChanged={load} />
                </Row>
              ))}
            </Group>
          ) : null}
          {!builtIn && !added.some(matches) && !rest.length && !pluginKeys.length ? <Empty title={t("settings.providerNoMatch")} /> : null}
        </section>
      )}
    </>
  );
}

/** OhMyGame's own models, from the account signed in: no key, only signing in. */
interface OwnModels {
  signedIn: boolean;
  models: string[];
}

function OwnModelsRow({ own }: { own: OwnModels }) {
  // What's left on the account, when the cloud says.
  const [balance, setBalance] = useState<number>();
  useEffect(() => {
    if (!own.signedIn) return setBalance(undefined);
    let live = true;
    engine.run("account_usage", {}).then(
      (result) => live && setBalance((result.data as Usage).summary.available_balance),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [own.signedIn]);
  return (
    <div className="settings-row settings-provider-row">
      <span className="settings-row-icon">
        <span className="settings-mark is-color" aria-hidden="true">
          <BrandLogo size={20} />
        </span>
      </span>
      <div className="settings-row-text">
        <strong>
          <span className="settings-provider-name">OhMyGame</span>
        </strong>
        <span className="settings-meta">{own.signedIn ? [own.models.length ? t("settings.ownModels", { count: own.models.length }) : t("settings.ownModelsNone"), ...(balance === undefined ? [] : [t("settings.ownBalance", { amount: money(balance) })])].join(" · ") : t("settings.ownSignIn")}</span>
      </div>
      <div className="settings-row-control">
        {own.signedIn ? (
          <span className="settings-key-state">{t("settings.ownConnected")}</span>
        ) : (
          <Button size="sm" onClick={openSignIn}>
            {t("sidebar.signIn")}
          </Button>
        )}
      </div>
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
      </div>
    </div>
  );
}

function ProviderGroup({ title, providers, local, onOpen }: { title: string; providers: ModelProvider[]; local: boolean; onOpen: (provider: ModelProvider) => void }) {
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
          <ProviderRow key={provider.id} provider={provider} local={local} onOpen={onOpen} />
        ))}
      </div>
    </section>
  );
}

/** OhMyGame's provider row: its mark, name and what it makes; a click connects it, or manages its key once set. */
function ProviderRow({ provider, local, onOpen }: { provider: ModelProvider; local: boolean; onOpen: (provider: ModelProvider) => void }) {
  const open = local ? () => onOpen(provider) : undefined;
  return (
    <div className={`settings-row settings-provider-row${open ? " is-link" : ""}`} onClick={open}>
      <span className="settings-row-icon">
        <SettingsMark id={provider.id} name={provider.title} />
      </span>
      <div className="settings-row-text">
        <strong>
          <span className="settings-provider-name">{provider.title}</span>
        </strong>
        <span className="settings-meta settings-provider-details">
          <span className="settings-meta">
            {[...provider.kinds.map((kind) => t(`settings.providerKinds.${kind}`)), ...(provider.custom ? [t("settings.providerCustom")] : [])].map((label) => (
              <span className="settings-cap" key={label}>
                {label}
              </span>
            ))}
          </span>
        </span>
      </div>
      {open ? (
        <div className="settings-row-control" onClick={(event) => event.stopPropagation()}>
          {provider.set || provider.custom ? (
            <IconButton size="sm" label={t("settings.providerManage", { name: provider.title })} onClick={open}>
              <SettingsMinimal size="md" />
            </IconButton>
          ) : (
            <Button size="sm" aria-label={t("settings.providerConnectName", { name: provider.title })} onClick={open}>
              {t("settings.providerConnect")}
            </Button>
          )}
        </div>
      ) : (
        <div className="settings-row-control">
          <span className="settings-key-state">{provider.set ? t("plugins.keySet") : t("plugins.keyNotSet")}</span>
        </div>
      )}
    </div>
  );
}

/** Takes or replaces a provider's key, or removes it. The key goes to the engine and is never shown again. */
function KeyDialog({ provider, onClose, onSaved }: { provider: ModelProvider; onClose: () => void; onSaved: () => Promise<void> }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const save = async (next: string, remove = false) => {
    setBusy(true);
    setFailed(undefined);
    try {
      if (remove) await engine.run("provider_remove", { provider: provider.id });
      else await engine.run("provider_key", { provider: provider.id, value: next });
      await onSaved();
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (value.trim()) void save(value.trim());
  };
  const form = `provider-key-${provider.id}`;
  return (
    <Dialog
      open
      size="sm"
      title={provider.title}
      description={provider.custom ? `${provider.custom.url} · ${provider.custom.models.join(", ")}` : undefined}
      onClose={() => (busy ? undefined : onClose())}
      footer={
        <>
          {provider.custom ? (
            <Button variant="danger" disabled={busy} onClick={() => void save("", true)}>
              {t("settings.providerRemove")}
            </Button>
          ) : provider.set ? (
            <Button variant="danger" disabled={busy} onClick={() => void save("")}>
              {t("settings.providerRemoveKey")}
            </Button>
          ) : null}
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form={form} disabled={busy || !value.trim()}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form id={form} className="provider-key-form" onSubmit={submit}>
        <Field label={t("settings.providerApiKey")} error={failed}>
          {(field) => (
            <Input
              {...field}
              type="password"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              placeholder={provider.set ? t("settings.providerReplaceKey") : t("settings.providerKeyFor", { name: provider.title })}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
          )}
        </Field>
        {provider.keyUrl ? (
          <a className="provider-key-link" href={provider.keyUrl} target="_blank" rel="noreferrer">
            {t("settings.providerGetKey", { name: provider.title })}
          </a>
        ) : null}
      </form>
    </Dialog>
  );
}

/** A provider the list doesn't have: its name, address, the API it speaks, its key and models (`omg provider add`). */
function CustomDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [api, setApi] = useState<Api>("openai-completions");
  const [key, setKey] = useState("");
  const [models, setModels] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const image = api === "openai-images";
  const ids = models.split(/[\s,]+/).filter(Boolean);
  const ready = name.trim() && /^https?:\/\/\S+/.test(url.trim()) && (!image || ids.length);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setFailed(undefined);
    try {
      await engine.run("provider_add", { name: name.trim(), url: url.trim(), api, ...(key.trim() ? { key: key.trim() } : {}), ...(ids.length ? { models: ids } : {}) });
      await onSaved();
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };
  const form = "provider-custom";
  return (
    <Dialog
      open
      size="sm"
      title={t("settings.providerCustomTitle")}
      description={t("settings.providerCustomHint")}
      onClose={() => (busy ? undefined : onClose())}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form={form} disabled={busy || !ready}>
            {t("settings.providerCustomAdd")}
          </Button>
        </>
      }
    >
      <form id={form} className="provider-key-form" onSubmit={(event) => void submit(event)}>
        <Field label={t("settings.providerName")}>
          {(field) => <Input {...field} value={name} onChange={(event) => setName(event.target.value)} placeholder={t("settings.providerNamePlaceholder")} disabled={busy} />}
        </Field>
        <Field label="Base URL" hint={t("settings.providerUrlHint")}>
          {(field) => <Input {...field} value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://api.example.com/v1" spellCheck={false} disabled={busy} />}
        </Field>
        <Field label={t("settings.providerApi")}>
          {(field) => <Select id={field.id} label={t("settings.providerApi")} value={api} options={APIS} onChange={setApi} disabled={busy} />}
        </Field>
        <Field label={t("settings.providerApiKey")}>
          {(field) => <Input {...field} type="password" value={key} onChange={(event) => setKey(event.target.value)} placeholder={t("settings.providerKeyOptional")} autoComplete="off" spellCheck={false} disabled={busy} />}
        </Field>
        <Field label={t("settings.providerModels")} hint={image ? t("settings.providerModelsImage") : t("settings.providerModelsHint")} error={failed}>
          {(field) => <Input {...field} value={models} onChange={(event) => setModels(event.target.value)} placeholder={image ? "gpt-image-2" : "gpt-5, claude-sonnet-5"} spellCheck={false} disabled={busy} />}
        </Field>
      </form>
    </Dialog>
  );
}
