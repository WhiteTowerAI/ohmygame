// Both setup steps use the same provider credentials. Only a media model in the engine's active
// catalog can make its kind ready; a saved key alone does not tell us that.
import { type FormEvent, lazy, type ReactNode, Suspense, useRef, useState } from "react";
import { inShell, shellInvoke } from "../appearance.ts";
import { engine } from "../engine.ts";
import { type Language, language, t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { Check, Spinner } from "../icons.ts";
import { Alert, Button, Dialog, Input, Loading, SearchInput, SegmentedControl, useConfirm } from "../ui/index.ts";
import { type CustomProviderSummary as Provider, effectiveModelUsages, ownsKey, providerKeyLink, providerName } from "./custom-provider.tsx";
import { AgentInstall, agentSignInCommand, CopyCommand } from "./parts.tsx";
import type { AgentRow } from "./settings-agents.tsx";
import { failure, SettingsMark } from "./settings-shared.tsx";

const ProviderSetup = lazy(() => import("./providers.tsx").then((mod) => ({ default: mod.ProviderSetup })));
const KINDS = ["image", "video", "audio", "3d"] as const;
type Kind = (typeof KINDS)[number];
type Filter = Kind | "all";
type Choice = AgentRow | Provider;
export type LoadResult = { ok: true } | { ok: false; error?: string };
type Reload = () => Promise<LoadResult>;

export interface Browse {
  filter: Filter | "language";
  /** Undefined until the person asks to see all providers. */
  query?: string;
}
interface KeyEntry {
  saving: boolean;
  saveKey: (provider: string, value: string) => Promise<void>;
}
export interface MediaModels {
  media: { media: Kind; models: { name: string }[]; off?: boolean }[];
  codexImage?: boolean;
  antigravityImage?: boolean;
}

const LANGUAGE_PROVIDERS: Record<Language, string[]> = {
  en: ["openai", "anthropic", "google", "openrouter", "deepseek"],
  "zh-CN": ["deepseek", "moonshotai-cn", "kimi-coding", "zhipu", "minimax-cn", "openrouter"],
};
const MEDIA_PROVIDERS: Record<Language, string[]> = {
  en: ["google", "fal", "openai", "elevenlabs", "openrouter", "volcengine", "meshy"],
  "zh-CN": ["volcengine", "fal", "google", "openrouter", "elevenlabs", "openai", "tripo"],
};

export const agentReady = (agent: AgentRow) => agent.name !== "pi" && !agent.hidden && agent.installed && !agent.needs;
export const hasVisibleLanguageModel = (provider: Provider, hiddenModels: ReadonlySet<string>): boolean => {
  if (!provider.custom) return provider.kinds.includes("language");
  const { api, models, modelConfigs } = provider.custom;
  return models.some((id) => !hiddenModels.has(`${provider.id}/${id}`) && Boolean(effectiveModelUsages(api, modelConfigs?.[id]).language));
};
export const chatProviderReady = (provider: Provider, hiddenModels: ReadonlySet<string>): boolean =>
  provider.enabled && Boolean(provider.custom ? hasVisibleLanguageModel(provider, hiddenModels) : provider.kinds.includes("language") && provider.set && (!provider.requiresBaseUrl || provider.baseUrl));
const mediaProviderConnected = (provider: Provider): boolean =>
  Boolean(
    provider.custom ||
      ((provider.authType !== undefined ? provider.keySet : provider.set) &&
        (!provider.requiresBaseUrl || provider.baseUrl)),
  );
const kindLabel = (kind: Kind) => t(`settings.providerKinds.${kind}`);
const imageName = (agent: AgentRow) => agent.name === "codex" ? "Codex Image" : "Antigravity Image";
const hasModel = (list: MediaModels["media"][number] | undefined, owner: string) =>
  !list?.off && list?.models.some((model) => model.name.startsWith(`${owner}/`));

function ReadyTag() {
  return (
    <span className="onboarding-ready-tag">
      <Check size="xs" aria-hidden="true" />
      {t("onboarding.ready")}
    </span>
  );
}

function AgentSetup({ agent, load }: { agent: AgentRow; load: Reload }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<"checking" | "checked">();
  const [error, setError] = useState<string>();
  const signIn = agentSignInCommand(agent);
  const check = async () => {
    setStatus("checking");
    setError(undefined);
    const result = await load();
    if (!result.ok) {
      setStatus(undefined);
      if (result.error) setError(result.error);
      return;
    }
    setStatus("checked");
  };
  return (
    <>
      <Button size="sm" onClick={() => {
        setStatus(undefined);
        setError(undefined);
        setOpen(true);
      }}>
        {agent.installed ? t("sidebar.signIn") : t("chat.installGuide")}
      </Button>
      {open ? (
        <Dialog
          open
          size="sm"
          title={agent.installed ? t("chat.signedOut", { agent: agent.title }) : t("onboarding.installTitle")}
          description={agent.installed ? t(inShell() ? "settings.agentSignInShell" : "settings.agentSignInCopy") : t("onboarding.installHint")}
          onClose={() => setOpen(false)}
          footer={
            <>
              {agent.installed && inShell() && signIn ? (
                <Button onClick={() => void shellInvoke("open_terminal", { command: signIn }).catch((cause) => setError(failure(cause)))}>
                  {t("settings.agentSignInOpen")}
                </Button>
              ) : null}
              <Button variant="primary" disabled={status === "checking"} icon={status === "checking" ? <Spinner size="xs" /> : undefined} onClick={() => void check()}>
                {t("chat.checkAgain")}
              </Button>
            </>
          }
        >
          {error ? <Alert tone="danger" title={error} /> : null}
          {agent.installed && signIn ? <CopyCommand command={signIn} /> : agent.install ? <AgentInstall title={agent.title} install={agent.install} /> : null}
          {status === "checked" ? <p className="settings-detail-hint" role="status">{t(agent.installed ? "settings.agentSignedOutTitle" : "settings.agentNotFound")}</p> : null}
        </Dialog>
      ) : null}
    </>
  );
}

function EnableGeneration({ setting, title, load }: { setting: string; title: string; load: Reload }) {
  const [confirm, dialog] = useConfirm();
  const [enabling, setEnabling] = useState(false);
  const [error, setError] = useState<string>();
  const enable = async () => {
    if (enabling) return;
    if (!(await confirm({ title: t("onboarding.enableTitle", { name: title }), confirmLabel: t("projectPlugins.enable") }))) return;
    setEnabling(true);
    setError(undefined);
    try {
      await engine.run("config_unset", { key: setting }, { yes: true });
      await load();
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setEnabling(false);
    }
  };
  return (
    <>
      <Button size="sm" disabled={enabling} icon={enabling ? <Spinner size="xs" /> : undefined} onClick={() => void enable()}>
        {t("projectPlugins.enable")}
      </Button>
      {dialog}
      {error ? <span className="onboarding-key-error" role="alert">{error}</span> : null}
    </>
  );
}

export function AgentChoice({ agent, load, image, models }: { agent: AgentRow; load: Reload; image?: boolean; models?: MediaModels }) {
  const title = image ? imageName(agent) : agent.title;
  let note: string | undefined;
  let action: ReactNode;
  if (!agent.installed || agent.needs === "signIn") {
    if (agent.installed) note = t("onboarding.agentSignedOut");
    else if (image) note = t("onboarding.installAgent", { name: agent.title });
    if (agent.install) action = <AgentSetup agent={agent} load={load} />;
  } else if (agent.needs === "key") {
    note = t("onboarding.agentNeedsModel");
  } else if (image) {
    const images = models?.media.find((list) => list.media === "image");
    const enabled = agent.name === "codex" ? models?.codexImage : models?.antigravityImage;
    if (enabled === false && !images?.off) {
      note = t("onboarding.turnedOff", { name: title });
      action = <EnableGeneration setting={`gen.${agent.name}-image`} title={title} load={load} />;
    } else {
      note = t("onboarding.agentLogin", { name: agent.title });
      if (hasModel(images, agent.name)) action = <ReadyTag />;
    }
  } else {
    action = <ReadyTag />;
  }
  return (
    <div className="onboarding-row" role="group" aria-label={title}>
      <SettingsMark id={agent.name} name={agent.title} icon={agent.icon} plugin={agent.plugin} />
      <span className="onboarding-row-copy">
        <strong>{title}</strong>
        {note ? <small>{note}</small> : null}
      </span>
      {action}
    </div>
  );
}

export function ProviderChoices({
  browse, onBrowse, agents, providers, hiddenModels, models, load, saving, saveKey,
}: KeyEntry & { load: Reload; browse: Browse; onBrowse: (next: Browse) => void; agents: AgentRow[]; providers: Provider[]; hiddenModels: ReadonlySet<string>; models?: MediaModels }) {
  const { filter, query } = browse;
  const media = filter !== "language";
  const expanded = query !== undefined;
  const [editing, setEditing] = useState<string>();
  const [guided, setGuided] = useState<{ id: string; key: number; switchingToKey: boolean }>();
  const guidedSeq = useRef(0);
  const guidedProvider = guided ? providers.find((item) => item.id === guided.id) : undefined;
  const search = useRef<HTMLDivElement>(null);
  const popular = (media ? MEDIA_PROVIDERS : LANGUAGE_PROVIDERS)[language()];
  const images = media && (filter === "all" || filter === "image");
  const isConnected = (provider: Provider) => (media ? mediaProviderConnected(provider) : chatProviderReady(provider, hiddenModels));
  const choices: Choice[] = providers.filter((provider) =>
    filter === "all"
      ? provider.kinds.some((kind) => kind !== "language")
      : filter === "language"
        ? hasVisibleLanguageModel(provider, hiddenModels)
        : provider.kinds.includes(filter),
  );
  if (images) {
    choices.push(...agents.filter((agent) => (agent.name === "codex" || agent.name === "antigravity") && (agent.installed || agent.install)));
  }

  // Pin existing connections first. Don't move a row out from under the person editing it.
  const [initial] = useState(() => new Set(providers.filter(isConnected).map((provider) => provider.id)));
  const rank = (item: Choice) => {
    if ("installed" in item) return item.installed ? -3 : filter === "image" ? -2 : popular.length + 1;
    if (initial.has(item.id)) return -4;
    if (filter === "image" && item.id === "google") return -1;
    const index = popular.indexOf(item.id);
    return index < 0 ? popular.length : index;
  };
  choices.sort((a, b) => rank(a) - rank(b));
  const needle = query?.trim().toLowerCase() ?? "";
  const visible = choices.filter((item, index) => {
    if (!expanded) {
      if (rank(item) < 0 || ("id" in item && isConnected(item))) return true;
      return media ? index < 4 : "id" in item && popular.includes(item.id);
    }
    const text = "installed" in item ? [item.name, imageName(item)] : [item.id, item.title, providerName(item), item.id === "google" ? "Gemini Image" : ""];
    return text.join(" ").toLowerCase().includes(needle);
  });
  const more = choices.length - visible.length;
  const active = (kind: Kind) => models?.media.find((list) => list.media === kind);

  return (
    <>
      {media ? (
        <SegmentedControl<Filter>
          label={t("settings.providerFilter.label")}
          value={filter}
          onChange={(kind) => {
            if (kind === filter) return;
            onBrowse({ ...browse, filter: kind });
            setEditing(undefined);
          }}
          options={["all" as const, ...KINDS].map((value) => ({
            value, label: value === "all" ? t("settings.providerFilter.all") : kindLabel(value), disabled: saving,
          }))}
        />
      ) : null}
      <div className="onboarding-card">
        {expanded ? (
          <div className="onboarding-search" ref={search}>
            <SearchInput size="sm" label={t("onboarding.searchProviders")} placeholder={t("onboarding.searchProviders")} value={query} onChange={(value) => {
              if (saving) return;
              setEditing(undefined);
              onBrowse({ filter, query: value });
            }} />
          </div>
        ) : null}
        {media && filter !== "all" && active(filter)?.off ? (
          <div className="onboarding-row">
            <span className="onboarding-row-copy">{t("onboarding.turnedOff", { name: kindLabel(filter) })}</span>
            <EnableGeneration setting={`gen.${filter}`} title={kindLabel(filter)} load={load} />
          </div>
        ) : null}
        {visible.map((item) => {
          if ("installed" in item) return <AgentChoice key={`agent:${item.name}`} agent={item} image models={models} load={load} />;
          const kinds = media ? KINDS.filter((kind) => item.kinds.includes(kind)) : [];
          const usable = (kind: Kind) => hasModel(active(kind), item.plugin ?? item.id);
          const connected = isConnected(item);
          const ready = connected && (!media || (filter === "all" ? kinds.every(usable) : usable(filter)));
          const name = providerName(item);
          const gemini = media && item.id === "google";
          const title = gemini ? "Gemini Image" : name;
          const note = kinds.map((kind) => filter === "all" && active(kind)?.off ? t("onboarding.turnedOff", { name: kindLabel(kind) }) : kindLabel(kind));
          if (gemini) note.push(t("onboarding.geminiKey"));
          if (filter === "audio" && item.id === "elevenlabs") note.push(t("onboarding.audioTools"));
          if (filter === "audio" && item.id === "fish-audio") note.push(t("onboarding.speechOnly"));
          const switchingToKey = media && item.authType === "oauth" && !item.keySet;
          const advanced = item.requiresBaseUrl || !ownsKey(item) || switchingToKey;
          const open = editing === item.id && !connected && !advanced;
          return (
            <div key={item.id} className="onboarding-provider" role="group" aria-label={title} tabIndex={-1}>
              <div className="onboarding-row">
                <SettingsMark id={item.custom?.preset ?? item.id} name={name} icon={item.icon} plugin={item.plugin} />
                <span className="onboarding-row-copy">
                  <strong>{title}</strong>
                  {note.length ? <small>{note.join(" · ")}</small> : null}
                </span>
                {ready ? <ReadyTag /> : connected ? (
                  <span className="onboarding-connected">{t("settings.providerConnected")}</span>
                ) : advanced ? (
                  <Button size="sm" onClick={() => setGuided({ id: item.id, key: ++guidedSeq.current, switchingToKey })} disabled={saving}>
                    {item.oauthOnly ? t("sidebar.signIn") : t("settings.providerConnect")}
                  </Button>
                ) : (
                  <Button size="sm" variant={open ? "ghost" : "secondary"} disabled={saving} aria-expanded={open} onClick={() => setEditing(open ? undefined : item.id)}>
                    {open ? t("common.cancel") : t("onboarding.configure")}
                  </Button>
                )}
              </div>
              {open ? <KeyForm provider={item} saving={saving} saveKey={saveKey} close={() => setEditing(undefined)} /> : null}
            </div>
          );
        })}
        {!visible.length ? <p className="onboarding-card-status">{t("onboarding.noProviders")}</p> : null}
        {!expanded && more > 0 ? (
          <button type="button" className="onboarding-more" disabled={saving} onClick={() => {
            onBrowse({ filter, query: "" });
            requestAnimationFrame(() => search.current?.querySelector("input")?.focus());
          }}>
            {t(media ? "onboarding.moreMediaProviders" : "onboarding.moreProviders", { count: more })}
          </button>
        ) : null}
      </div>
      {guided && guidedProvider ? (
        <Dialog open size="md" title={providerName(guidedProvider)} onClose={() => setGuided((current) => (current?.key === guided.key ? undefined : current))}>
          <Suspense fallback={<Loading />}>
            <ProviderSetup
              key={guided.key}
              provider={guidedProvider}
              switchingToKey={guided.switchingToKey}
              load={load}
              onClose={() => setGuided((current) => (current?.key === guided.key ? undefined : current))}
            />
          </Suspense>
        </Dialog>
      ) : null}
    </>
  );
}

function KeyForm({ provider, saving, saveKey, close }: KeyEntry & { provider: Provider; close: () => void }) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string>();
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = draft.trim();
    if (!value || saving) return;
    const row = event.currentTarget.parentElement;
    setError(undefined);
    try {
      await saveKey(provider.id, value);
      close();
      row?.focus();
    } catch (cause) {
      setError(failure(cause));
    }
  };
  return (
    <form className="onboarding-key-form" onSubmit={(event) => void save(event)} onKeyDown={(event) => {
      if (!saving && !isComposing(event) && event.key === "Escape") {
        event.currentTarget.parentElement?.querySelector("button")?.focus();
        close();
      }
    }}>
      <div className="onboarding-key-field">
        <Input
          size="sm"
          type="password"
          autoFocus
          autoComplete="off"
          aria-label={t("settings.providerApiKey")}
          placeholder={t("settings.providerApiKey")}
          value={draft}
          disabled={saving}
          aria-invalid={Boolean(error)}
          onChange={(event) => {
            setDraft(event.target.value);
            setError(undefined);
          }}
        />
        <Button size="sm" variant="primary" type="submit" disabled={saving || !draft.trim()} icon={saving ? <Spinner size="xs" /> : undefined}>
          {t("common.save")}
        </Button>
      </div>
      {error ? <p className="onboarding-key-error" role="alert">{error}</p> : providerKeyLink(provider)}
    </form>
  );
}
