// Settings (/settings), from the account menu as in OhMyGame: its groups and rows (settings-parts.tsx), on one page
// because Next has few settings: the language, the version (and a newer one, when the engine found one), the
// default model for each kind of media (`gen.<media>`), the model providers' keys (plugins' keys, as on their plugin
// page) and where the OhMyGame app is (`legacy.root`). The rest of `omg config` (sign-in and cloud addresses) is for
// development and stays on the command line. On a paired phone, keys and the app's folder only show: neither belongs
// on the network. "This computer" is `omg doctor`: what Next needs here, how to fix what's missing, and the
// diagnostics zip to send with a problem report. "Account" is who is signed in and the games they've shared
// (`omg shares`), with each one's link and a way to take it down (`omg unshare --game`).
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { navigate } from "../app.tsx";
import { ago, engine, isLocal } from "../engine.ts";
import { type AppearanceChoice, appearanceChoice, setAppearance } from "../appearance.ts";
import { LANGUAGE_NAMES, type LanguageChoice, languageChoice, setLanguage, t } from "../i18n.ts";
import { PageFrame } from "../shell.tsx";
import { CircleCheck, CircleX, Copy, TriangleAlert } from "../icons.ts";
import { Alert, Button, IconButton, Input, SegmentedControl, Select, useConfirm, useToast } from "../ui/index.ts";
import { openSignIn, signOut, useUser } from "./account.tsx";
import { CopyCommand } from "./parts.tsx";

const MEDIA = ["image", "video", "3d", "audio"] as const;

interface Listed {
  name: string;
  label?: string;
  default?: boolean;
}

interface Provider {
  name: string;
  entries: string[];
  keys: Record<string, boolean>;
  keyNotes: Record<string, string>;
}

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

/** One setting: what it is on the left, its control on the right (OhMyGame's SettingsRow). */
function Row({ title, description, compact = false, children }: { title: ReactNode; description?: ReactNode; compact?: boolean; children?: ReactNode }) {
  return (
    <div className={`settings-row${compact ? " is-compact" : ""}`}>
      <div className="settings-row-text">
        <strong>{title}</strong>
        {description ? <span>{description}</span> : null}
      </div>
      {children ? <div className="settings-row-control">{children}</div> : null}
    </div>
  );
}

/** A titled card of rows (OhMyGame's SettingsGroup). */
function Group({ title, description, actions, children }: { title: string; description?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="settings-group" aria-label={title}>
      <header>
        <div>
          <h2>{title}</h2>
          {description ? <p>{description}</p> : null}
        </div>
        {actions ? <div className="settings-group-actions">{actions}</div> : null}
      </header>
      <div className="settings-card">{children}</div>
    </section>
  );
}

export function Settings() {
  const local = isLocal();
  const [models, setModels] = useState<Record<string, Listed[]>>();
  const [chosen, setChosen] = useState<Record<string, string | undefined>>({});
  const [providers, setProviders] = useState<Provider[]>();
  const [app, setApp] = useState<string>();
  const [proxy, setProxy] = useState<string>();
  const [version, setVersion] = useState<{ current: string; latest?: string }>();
  const [failed, setFailed] = useState<string>();

  const load = useCallback(async () => {
    try {
      const [listed, config, plugins, catalog, status] = await Promise.all([engine.run("models", {}), engine.run("config_list", {}), engine.run("plugin_list", {}).catch(() => undefined), engine.catalog(), engine.run("status", {}).catch(() => undefined)]);
      // The engine looks for a newer version once a day; the page only shows what it found.
      const found = status?.data as { engineVersion?: string; updateAvailable?: string } | undefined;
      setVersion(found?.engineVersion ? { current: found.engineVersion, ...(found.updateAvailable ? { latest: found.updateAvailable } : {}) } : undefined);
      // A provider is a plugin with keys whose entries make media.
      const makers = new Set((catalog.entries as { name: string; provides?: string }[]).filter((entry) => entry.provides).map((entry) => entry.name));
      setModels(Object.fromEntries((listed.data as { media: { media: string; models: Listed[] }[] }).media.map((list) => [list.media, list.models])));
      const settings = (config.data as { settings: { key: string; value?: string; from: string }[] }).settings;
      const value = (key: string) => settings.find((setting) => setting.key === key && setting.from !== "default")?.value;
      setChosen(Object.fromEntries(MEDIA.map((media) => [media, value(`gen.${media}`)])));
      setApp(value("legacy.root"));
      setProxy(value("network.proxy"));
      setProviders(((plugins?.data as { plugins?: Provider[] } | undefined)?.plugins ?? []).filter((plugin) => Object.keys(plugin.keys).length && plugin.entries.some((entry) => makers.has(entry))));
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, []);
  useEffect(() => void load(), [load]);

  const change = async (key: string, value: string) => {
    try {
      if (value) await engine.run("config_set", { key, value }, { yes: true });
      else await engine.run("config_unset", { key }, { yes: true });
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    }
  };

  const [language, chooseLanguage] = useState<LanguageChoice>(languageChoice);
  const [appearance, chooseAppearance] = useState<AppearanceChoice>(appearanceChoice);
  const languages: { value: LanguageChoice; label: string }[] = [
    { value: "system", label: t("account.system") },
    { value: "en", label: LANGUAGE_NAMES.en },
    { value: "zh-CN", label: LANGUAGE_NAMES["zh-CN"] },
  ];

  return (
    <PageFrame active="settings">
      <div className="settings-body">
        <h1 className="visually-hidden">{t("settings.title")}</h1>
        {failed ? <Alert tone="danger" title={failed} /> : null}
        <Group title={t("settings.general")}>
          <Row title={t("account.language")} compact>
            <Select
              label={t("account.language")}
              value={language}
              options={languages}
              onChange={(next) => {
                chooseLanguage(next);
                setLanguage(next);
              }}
            />
          </Row>
          <Row title={t("settings.appearance")} compact>
            <SegmentedControl
              size="sm"
              label={t("settings.appearance")}
              value={appearance}
              options={(["system", "light", "dark"] as const).map((value) => ({ value, label: t(`settings.appearances.${value}`) }))}
              onChange={(next) => {
                chooseAppearance(next);
                setAppearance(next);
              }}
            />
          </Row>
          <Row title={t("settings.proxy")} description={proxy ?? t("settings.proxyNone")}>
            {local ? <TextControl label={t("settings.proxy")} placeholder="http://127.0.0.1:7890" value={proxy} prefill={false} onChange={(next) => change("network.proxy", next)} /> : null}
          </Row>
          {version ? (
            <Row
              title={t("settings.version")}
              description={version.latest ? t("settings.updateAvailable", { latest: version.latest, version: version.current }) : t("settings.newest", { version: version.current })}
            />
          ) : null}
        </Group>
        <Agents />
        <Account />
        <Computer local={local} />
        <Group title={t("settings.models")} description={t("settings.modelsHint")}>
          {MEDIA.map((media) => {
            const list = models?.[media] ?? [];
            const current = chosen[media];
            const automatic = list.find((model) => model.default);
            const options = [
              { value: "", label: t("settings.automatic") },
              ...list.map((model) => ({ value: model.name, label: model.label ?? model.name })),
              // Set to one this page doesn't list (the app's, or a plugin since removed): still shown.
              ...(current && !list.some((model) => model.name === current) ? [{ value: current, label: current }] : []),
            ];
            return (
              <Row
                key={media}
                compact
                title={t(`settings.media.${media}`)}
                description={current ? undefined : automatic ? t("settings.automaticIs", { model: automatic.label ?? automatic.name }) : list.length ? t("settings.appDefault") : t("settings.noModels")}
              >
                <Select label={t(`settings.media.${media}`)} value={current ?? ""} options={options} disabled={!models || (!list.length && !current)} onChange={(next) => void change(`gen.${media}`, next)} />
              </Row>
            );
          })}
        </Group>
        <Group
          title={t("settings.providers")}
          description={t("settings.providersHint")}
          actions={
            <Button size="sm" variant="ghost" onClick={() => navigate("/plugins")}>
              {t("plugins.title")}
            </Button>
          }
        >
          {providers?.length ? (
            providers.flatMap((provider) =>
              Object.entries(provider.keys).map(([key, set]) => (
                <Row key={`${provider.name}.${key}`} title={Object.keys(provider.keys).length > 1 ? `${provider.name} · ${key}` : provider.name} description={provider.keyNotes[key]}>
                  <KeyControl plugin={provider.name} name={key} set={set} local={local} onChanged={load} />
                </Row>
              )),
            )
          ) : (
            <Row title={t("settings.noProviders")} description={t("settings.noProvidersHint")} />
          )}
        </Group>
        <Group title={t("settings.app")} description={t("settings.appHint")}>
          <Row title={t("settings.appFolder")} description={app ?? t("settings.appNone")}>
            {local ? <TextControl label={t("settings.appFolder")} placeholder="~/Git/ohmygame" value={app} onChange={(next) => change("legacy.root", next)} /> : null}
          </Row>
        </Group>
      </div>
    </PageFrame>
  );
}

interface Share {
  id: string;
  title: string;
  url: string;
  listed: boolean;
  updatedAt: string;
  /** The project here it came from. */
  project?: string;
}

/** Who is signed in, and the games they've shared, as OhMyGame's account page lists them. */
function Account() {
  const user = useUser();
  const [shares, setShares] = useState<Share[]>();
  const [failed, setFailed] = useState<string>();
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const load = useCallback(async () => {
    try {
      setShares(((await engine.run("shares", {})).data as { shares: Share[] }).shares);
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, []);
  useEffect(() => {
    if (user) void load();
    else setShares(undefined);
  }, [user, load]);
  if (user === undefined) return null;
  const takeDown = async (share: Share) => {
    if (!(await confirm({ title: t("settings.takeDownTitle", { title: share.title }), description: t("settings.takeDownDescription"), confirmLabel: t("settings.takeDown"), danger: true }))) return;
    try {
      await engine.run("unshare", { game: share.id }, { yes: true });
      await load();
    } catch (cause) {
      toast({ title: t("settings.takeDownFailed"), description: failure(cause), tone: "danger" });
    }
  };
  const copy = async (share: Share) => {
    await navigator.clipboard.writeText(share.url);
    toast({ title: t("settings.linkCopied") });
  };
  // The project it came from, unless that's just the title again.
  const where = (share: Share) => {
    if (!share.project) return [t("settings.notHere")];
    const folder = share.project.slice(share.project.lastIndexOf("/") + 1);
    return folder === share.title ? [] : [folder];
  };
  const name = user ? (user.name ?? user.email ?? t("account.you")) : undefined;
  return (
    <>
      <Group title={t("settings.account")}>
        {user ? (
          <Row title={name} description={user.email && user.email !== name ? user.email : undefined}>
            <Button variant="ghost" onClick={() => void signOut()}>
              {t("account.signOut")}
            </Button>
          </Row>
        ) : (
          <Row title={t("settings.signedOut")} description={t("settings.signedOutHint")}>
            <Button onClick={openSignIn}>{t("sidebar.signIn")}</Button>
          </Row>
        )}
      </Group>
      {user ? (
        <Group title={t("settings.shared")} description={t("settings.sharedHint")}>
          {failed ? <Row title={t("settings.sharesFailed")} description={failed} /> : null}
          {shares && !shares.length && !failed ? <Row title={t("settings.noShares")} description={t("settings.noSharesHint")} /> : null}
          {shares?.map((share) => (
            <Row
              key={share.id}
              title={
                <a className="settings-share-link" href={share.url} target="_blank" rel="noreferrer">
                  {share.title}
                </a>
              }
              description={[share.listed ? t("settings.listed") : t("settings.unlisted"), ...where(share), ago(share.updatedAt)].join(" · ")}
            >
              <IconButton size="sm" label={t("settings.copyLink", { title: share.title })} onClick={() => void copy(share)}>
                <Copy size="sm" />
              </IconButton>
              <Button size="sm" variant="ghost" onClick={() => void takeDown(share)}>
                {t("settings.takeDown")}
              </Button>
            </Row>
          ))}
        </Group>
      ) : null}
      {confirmDialog}
    </>
  );
}

export interface Check {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  fix?: string;
  commands?: { label?: string; command: string }[];
}

/** A check's name in the page's language; the engine's own words for one it doesn't know. */
export function checkTitle(name: string): string {
  if (name.startsWith("Plugin ")) return t("settings.check.plugin", { name: name.slice("Plugin ".length) });
  const key = { Engine: "engine", Agents: "agents", Playtests: "playtests", Plugins: "plugins", "Local network": "network", Account: "account", "Old app": "app", Updates: "updates" }[name];
  return key ? t(`settings.check.${key}`) : name;
}

const MARKS = { ok: CircleCheck, warn: TriangleAlert, fail: CircleX };

interface AgentRow {
  name: string;
  title: string;
  installed: boolean;
  default: boolean;
  version?: string;
  install?: { command: string; url: string };
}

/** The coding agents chats use (`omg agents`): which are here, their versions, and the one new chats start with. */
function Agents() {
  const [agents, setAgents] = useState<AgentRow[]>();
  const [failed, setFailed] = useState<string>();
  const load = useCallback(async () => {
    try {
      setAgents(((await engine.run("agents", {})).data as { agents: AgentRow[] }).agents);
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, []);
  useEffect(() => {
    void load();
    // Installed in a terminal meanwhile: seen when the person comes back.
    addEventListener("focus", load);
    return () => removeEventListener("focus", load);
  }, [load]);
  const choose = async (name: string) => {
    try {
      await engine.run("config_set", { key: "chat.agent", value: name }, { yes: true });
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  if (!agents && !failed) return null;
  return (
    <Group title={t("settings.agents")} description={t("settings.agentsHint")}>
      {failed ? <Row title={failed} /> : null}
      {agents?.map((agent) => (
        <Row key={agent.name} compact={agent.installed} title={agent.title} description={agent.installed ? (agent.version ?? t("settings.agentInstalled")) : agent.install ? <CopyCommand command={agent.install.command} /> : t("settings.agentMissing")}>
          {!agent.installed ? (
            <span className="settings-agent-state">{t("settings.agentMissing")}</span>
          ) : agent.default ? (
            <span className="settings-agent-state">{t("settings.agentDefault")}</span>
          ) : (
            <Button size="sm" onClick={() => void choose(agent.name)}>
              {t("settings.agentUse")}
            </Button>
          )}
        </Row>
      ))}
    </Group>
  );
}

/** This computer: `omg doctor`'s checks, one row each, and its diagnostics zip (on this computer only). */
function Computer({ local }: { local: boolean }) {
  const [checks, setChecks] = useState<Check[]>();
  const [checking, setChecking] = useState(false);
  const check = useCallback(async () => {
    setChecking(true);
    try {
      setChecks(((await engine.run("doctor", {})).data as { checks: Check[] }).checks);
    } catch {
      setChecks(undefined);
    } finally {
      setChecking(false);
    }
  }, []);
  useEffect(() => void check(), [check]);
  // From the projects page's notice.
  useEffect(() => {
    if (checks && location.hash === "#computer") document.getElementById("computer")?.scrollIntoView({ block: "start" });
  }, [checks]);
  return (
    <div id="computer">
      <Group
        title={t("settings.computer")}
        description={t(local ? "settings.computerHintLocal" : "settings.computerHint")}
        actions={
          <>
            <Button size="sm" variant="ghost" disabled={checking} onClick={() => void check()}>
              {t("settings.checkAgain")}
            </Button>
            {local ? (
              <Button size="sm" variant="ghost" onClick={() => (location.href = "/v1/doctor-bundle")}>
                {t("settings.diagnostics")}
              </Button>
            ) : null}
          </>
        }
      >
        {(checks ?? []).map((item) => {
          const Mark = MARKS[item.status];
          return (
            <Row
              key={item.name}
              title={
                <span className={`settings-check is-${item.status}`}>
                  <Mark size="md" aria-label={t(`settings.status.${item.status}`)} />
                  {checkTitle(item.name)}
                </span>
              }
              description={
                <>
                  {item.detail}
                  {item.fix ? <span className="settings-check-fix">{item.fix}</span> : null}
                  {item.commands?.map((each) => (
                    <span key={each.command} className="settings-check-command">
                      {each.label ? <span>{each.label}</span> : null}
                      <CopyCommand command={each.command} />
                    </span>
                  ))}
                </>
              }
            />
          );
        })}
      </Group>
    </div>
  );
}

/** A key in a row: set or not; a new one typed here goes to the engine and isn't shown again. */
function KeyControl({ plugin, name, set, local, onChanged }: { plugin: string; name: string; set: boolean; local: boolean; onChanged: () => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const save = async (next: string) => {
    setBusy(true);
    setFailed(undefined);
    try {
      await engine.run("plugin_config", { plugin, key: name, value: next });
      setValue("");
      setEditing(false);
      await onChanged();
    } catch (cause) {
      setFailed(failure(cause));
    }
    setBusy(false);
  };
  const state = <span className="settings-key-state">{set ? t("plugins.keySet") : t("plugins.keyNotSet")}</span>;
  if (!local) return state;
  if (set && !editing)
    return (
      <>
        {state}
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(true)}>
          {t("settings.change")}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void save("")}>
          {t("plugins.clearKey")}
        </Button>
      </>
    );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (value.trim()) void save(value.trim());
  };
  return (
    <form className="settings-key" onSubmit={submit}>
      <Input
        size="sm"
        type="password"
        aria-label={`${plugin} ${name}`}
        aria-invalid={failed ? true : undefined}
        title={failed}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder={t("plugins.keyPlaceholder")}
        autoComplete="off"
        spellCheck={false}
        disabled={busy}
        autoFocus={editing}
      />
      <Button size="sm" type="submit" disabled={busy || !value.trim()}>
        {t("plugins.save")}
      </Button>
      {editing ? (
        <Button size="sm" variant="ghost" onClick={() => (setEditing(false), setValue(""))}>
          {t("common.cancel")}
        </Button>
      ) : null}
    </form>
  );
}

/**
 * A setting typed in its row (the app's folder, the proxy), then saved; cleared to stop using it. `prefill` off starts
 * the field empty: the proxy's value comes with its password hidden, and saving that would lose the password.
 */
function TextControl({ label, placeholder, value, prefill = true, onChange }: { label: string; placeholder: string; value?: string; prefill?: boolean; onChange: (next: string) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [typed, setTyped] = useState("");
  if (!editing)
    return (
      <>
        <Button size="sm" variant="ghost" onClick={() => (setTyped(prefill ? (value ?? "") : ""), setEditing(true))}>
          {value ? t("settings.change") : t("settings.set")}
        </Button>
        {value ? (
          <Button size="sm" variant="ghost" onClick={() => void onChange("")}>
            {t("plugins.clearKey")}
          </Button>
        ) : null}
      </>
    );
  return (
    <form
      className="settings-key"
      onSubmit={(event) => {
        event.preventDefault();
        void onChange(typed.trim()).then(() => setEditing(false));
      }}
    >
      <Input size="sm" aria-label={label} value={typed} onChange={(event) => setTyped(event.target.value)} placeholder={placeholder} spellCheck={false} autoFocus />
      <Button size="sm" type="submit" disabled={!typed.trim()}>
        {t("plugins.save")}
      </Button>
      <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
        {t("common.cancel")}
      </Button>
    </form>
  );
}
