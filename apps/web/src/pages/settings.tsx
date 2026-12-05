// Settings (/settings/<section>), as OhMyGame's (settings-page.tsx, settings-sections.ts): a page of its own, its
// sections in the side column under the way back, one section at a time. Next has fewer settings, so fewer sections:
// General (the language), Appearance (theme and palette, OhMyGame's tiles), Agents (which chats use), Providers (the
// default model for each kind of media, `gen.<media>`, and the providers' keys, as on their plugin page), Network
// (the proxy), Account (who is signed in and the games they've shared: `omg shares`, `omg unshare --game`), This
// computer (`omg doctor`, the diagnostics zip, and where the OhMyGame app is: `legacy.root`) and About (the version
// and a newer one, when the engine found one). The rest of `omg config` (sign-in and cloud addresses) is for
// development and stays on the command line. On a paired phone, keys and folders only show: neither belongs on the
// network; there the section list is a page of its own, and a section opens from it.
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { navigate } from "../app.tsx";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { ago, engine, isLocal } from "../engine.ts";
import { type AppearanceChoice, appearanceChoice, type Palette, paletteChoice, setAppearance, setPalette } from "../appearance.ts";
import { copyText } from "../clipboard.ts";
import { LANGUAGE_NAMES, type LanguageChoice, languageChoice, setLanguage, t } from "../i18n.ts";
import { follow, useSidebarLayout } from "../shell.tsx";
import { ArrowLeft, ChevronLeft, CircleCheck, CircleX, Copy, Cpu, InfoCircle, Key, Monitor, Palette as PaletteIcon, Routing, SettingsMinimal, TriangleAlert, User, type IconComponent } from "../icons.ts";
import { Alert, Avatar, Button, IconButton, Input, Select, useConfirm, useToast } from "../ui/index.ts";
import { SystemThemePreview, ThemePreview } from "./theme-preview.tsx";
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

/** A card of rows, maybe titled (OhMyGame's SettingsGroup); `bare` has no card, for what lays itself out. */
function Group({ title, description, actions, bare = false, label, children }: { title?: string; description?: ReactNode; actions?: ReactNode; bare?: boolean; label?: string; children: ReactNode }) {
  return (
    <section className="settings-group" aria-label={label ?? title}>
      {title || description || actions ? (
        <header>
          <div>
            {title ? <h2>{title}</h2> : null}
            {description ? <p>{description}</p> : null}
          </div>
          {actions ? <div className="settings-group-actions">{actions}</div> : null}
        </header>
      ) : null}
      {bare ? children : <div className="settings-card">{children}</div>}
    </section>
  );
}

export type SettingsSection = "general" | "appearance" | "agents" | "providers" | "network" | "account" | "computer" | "about";

export const SETTINGS_NAV: { heading?: () => string; items: { section: SettingsSection; icon: IconComponent }[] }[] = [
  { items: [{ section: "general", icon: SettingsMinimal }, { section: "appearance", icon: PaletteIcon }] },
  { heading: () => t("settings.nav.ai"), items: [{ section: "agents", icon: Cpu }, { section: "providers", icon: Key }] },
  { heading: () => t("settings.nav.connections"), items: [{ section: "network", icon: Routing }] },
  { heading: () => t("settings.nav.accountGroup"), items: [{ section: "account", icon: User }, { section: "computer", icon: Monitor }, { section: "about", icon: InfoCircle }] },
];
const SECTIONS = SETTINGS_NAV.flatMap((group) => group.items.map((item) => item.section));
export const isSettingsSection = (value: string | undefined): value is SettingsSection => SECTIONS.includes(value as SettingsSection);

/** The page Settings was opened from, for the way back. */
let before = "/";
export function rememberOutsideSettings(path: string): void {
  if (!path.startsWith("/settings")) before = path + location.search;
}

/** `section` absent: General, or on a phone the list of sections. */
export function Settings({ section }: { section?: SettingsSection }) {
  const { narrow } = useSidebarLayout();
  const shown = section ?? (narrow ? undefined : "general");
  return (
    <div className="page-frame is-bare">
      <div className={`page-sheet page-sheet-with-aside${shown ? " has-settings-section" : ""}`}>
        <aside className="page-aside">
          <nav className="settings-nav" aria-label={t("settings.nav.label")}>
            <button type="button" className="settings-nav-back" onClick={() => navigate(before)}>
              <ArrowLeft size="sm" />
              <span>{t("settings.backToApp")}</span>
            </button>
            {SETTINGS_NAV.map((group, index) => (
              <div className="settings-nav-group" key={index}>
                {group.heading ? <div className="settings-nav-heading">{group.heading()}</div> : null}
                {group.items.map(({ section: item, icon: Icon }) => (
                  <a
                    key={item}
                    href={`/settings/${item}`}
                    className={`settings-nav-item${shown === item ? " is-current" : ""}`}
                    aria-current={shown === item ? "page" : undefined}
                    onClick={(event) => follow(event, `/settings/${item}`)}
                  >
                    <Icon size={16} />
                    <span>{t(`settings.nav.${item}`)}</span>
                  </a>
                ))}
              </div>
            ))}
          </nav>
        </aside>
        {shown ? (
          <main className="settings-scroll">
            <div className="settings-body">
              <header className="settings-head">
                {narrow ? (
                  <IconButton label={t("settings.title")} onClick={() => navigate("/settings")}>
                    <ChevronLeft size="md" />
                  </IconButton>
                ) : null}
                <h1>{t(`settings.nav.${shown}`)}</h1>
              </header>
              {shown === "general" ? <General /> : null}
              {shown === "appearance" ? <Appearance /> : null}
              {shown === "agents" ? <Agents /> : null}
              {shown === "providers" ? <Providers /> : null}
              {shown === "network" ? <Network /> : null}
              {shown === "account" ? <Account /> : null}
              {shown === "computer" ? <Computer /> : null}
              {shown === "about" ? <About /> : null}
            </div>
          </main>
        ) : null}
      </div>
    </div>
  );
}

/** The settings `omg config` keeps: what they are set to here (not their defaults), and a way to change one. */
function useConfig(): { value: (key: string) => string | undefined; change: (key: string, value: string) => Promise<void>; failed?: string } {
  const [settings, setSettings] = useState<{ key: string; value?: string; from: string }[]>([]);
  const [failed, setFailed] = useState<string>();
  const load = useCallback(async () => {
    try {
      setSettings(((await engine.run("config_list", {})).data as { settings: { key: string; value?: string; from: string }[] }).settings);
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, []);
  useEffect(() => void load(), [load]);
  return {
    value: (key) => settings.find((setting) => setting.key === key && setting.from !== "default")?.value,
    change: async (key, value) => {
      try {
        if (value) await engine.run("config_set", { key, value }, { yes: true });
        else await engine.run("config_unset", { key }, { yes: true });
        await load();
      } catch (cause) {
        setFailed(failure(cause));
      }
    },
    ...(failed ? { failed } : {}),
  };
}

function General() {
  const [language, chooseLanguage] = useState<LanguageChoice>(languageChoice);
  const languages: { value: LanguageChoice; label: string }[] = [
    { value: "system", label: t("account.system") },
    { value: "en", label: LANGUAGE_NAMES.en },
    { value: "zh-CN", label: LANGUAGE_NAMES["zh-CN"] },
  ];
  return (
    <Group>
      <Row title={t("account.language")} compact>
        <Select
          size="sm"
          label={t("account.language")}
          value={language}
          options={languages}
          onChange={(next) => {
            chooseLanguage(next);
            setLanguage(next);
          }}
        />
      </Row>
    </Group>
  );
}

/** A theme or palette to pick, drawn (OhMyGame's ThemeTile). */
function ThemeTile({ selected, label, description, onSelect, children }: { selected: boolean; label: string; description?: string; onSelect: () => void; children: ReactNode }) {
  return (
    <button type="button" role="radio" aria-checked={selected} className={`theme-tile${selected ? " is-selected" : ""}`} onClick={onSelect}>
      {children}
      <span>
        {label}
        {description ? <small>{description}</small> : null}
      </span>
    </button>
  );
}

function Appearance() {
  const [appearance, chooseAppearance] = useState<AppearanceChoice>(appearanceChoice);
  const [palette, choosePalette] = useState<Palette>(paletteChoice);
  const system = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  const shown = appearance === "system" ? system : appearance;
  return (
    <>
      <Group title={t("settings.theme")} bare>
        <div className="theme-tiles" role="radiogroup" aria-label={t("settings.theme")}>
          {(["system", "light", "dark"] as const).map((value) => (
            <ThemeTile
              key={value}
              selected={appearance === value}
              label={t(`settings.appearances.${value}`)}
              onSelect={() => {
                chooseAppearance(value);
                setAppearance(value);
              }}
            >
              {value === "system" ? <SystemThemePreview palette={palette} /> : <ThemePreview appearance={value} palette={palette} />}
            </ThemeTile>
          ))}
        </div>
      </Group>
      <Group title={t("settings.palette")} description={t("settings.paletteHint")} bare>
        <div className="theme-tiles" role="radiogroup" aria-label={t("settings.palette")}>
          {(["neutral", "warm", "contrast"] as const).map((value) => (
            <ThemeTile
              key={value}
              selected={palette === value}
              label={t(`settings.palettes.${value}`)}
              description={t(`settings.palettes.${value}Hint`)}
              onSelect={() => {
                choosePalette(value);
                setPalette(value);
              }}
            >
              <ThemePreview appearance={shown} palette={value} />
            </ThemeTile>
          ))}
        </div>
      </Group>
    </>
  );
}

function Providers() {
  const local = isLocal();
  const config = useConfig();
  const [models, setModels] = useState<Record<string, Listed[]>>();
  const [providers, setProviders] = useState<Provider[]>();
  const [failed, setFailed] = useState<string>();
  const load = useCallback(async () => {
    try {
      const [listed, plugins, catalog] = await Promise.all([engine.run("models", {}), engine.run("plugin_list", {}).catch(() => undefined), engine.catalog()]);
      // A provider is a plugin with keys whose entries make media.
      const makers = new Set((catalog.entries as { name: string; provides?: string }[]).filter((entry) => entry.provides).map((entry) => entry.name));
      setModels(Object.fromEntries((listed.data as { media: { media: string; models: Listed[] }[] }).media.map((list) => [list.media, list.models])));
      setProviders(((plugins?.data as { plugins?: Provider[] } | undefined)?.plugins ?? []).filter((plugin) => Object.keys(plugin.keys).length && plugin.entries.some((entry) => makers.has(entry))));
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, []);
  useEffect(() => void load(), [load]);
  const error = failed ?? config.failed;
  return (
    <>
      {error ? <Alert tone="danger" title={error} /> : null}
      <Group title={t("settings.models")} description={t("settings.modelsHint")}>
        {MEDIA.map((media) => {
          const list = models?.[media] ?? [];
          const current = config.value(`gen.${media}`);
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
              <Select size="sm" label={t(`settings.media.${media}`)} value={current ?? ""} options={options} disabled={!models || (!list.length && !current)} onChange={(next) => void config.change(`gen.${media}`, next)} />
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
        ) : providers ? (
          <Row title={t("settings.noProviders")} description={t("settings.noProvidersHint")} />
        ) : null}
      </Group>
    </>
  );
}

function Network() {
  const config = useConfig();
  const proxy = config.value("network.proxy");
  return (
    <>
      {config.failed ? <Alert tone="danger" title={config.failed} /> : null}
      <Group>
        <Row title={t("settings.proxy")} description={proxy ?? t("settings.proxyNone")}>
          {isLocal() ? <TextControl label={t("settings.proxy")} placeholder="http://127.0.0.1:7890" value={proxy} prefill={false} onChange={(next) => config.change("network.proxy", next)} /> : null}
        </Row>
      </Group>
    </>
  );
}

function About() {
  const [version, setVersion] = useState<{ current: string; latest?: string }>();
  useEffect(() => {
    // The engine looks for a newer version once a day; the page only shows what it found.
    void engine.run("status", {}).then(
      (status) => {
        const found = status.data as { engineVersion?: string; updateAvailable?: string };
        if (found.engineVersion) setVersion({ current: found.engineVersion, ...(found.updateAvailable ? { latest: found.updateAvailable } : {}) });
      },
      () => {},
    );
  }, []);
  return (
    <>
      <Group label={t("settings.nav.about")}>
        <div className="settings-identity">
          <span className="settings-about-logo">
            <BrandLogo size={44} />
          </span>
          <div className="settings-identity-text">
            <strong>OhMyGame Next</strong>
            {version ? <span className="settings-mono">v{version.current}</span> : null}
          </div>
        </div>
      </Group>
      {version ? (
        <Group>
          <Row title={t("settings.updates")} description={version.latest ? t("settings.updateAvailable", { latest: version.latest, version: version.current }) : t("settings.newest")}>
            {version.latest && isLocal() ? <CopyCommand command="omg update" /> : null}
          </Row>
        </Group>
      ) : null}
    </>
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
    if (await copyText(share.url)) toast({ title: t("settings.linkCopied") });
    else toast({ title: t("common.copyFailed"), description: share.url, tone: "danger" });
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
      <section className="settings-account-head" aria-label={t("settings.nav.account")}>
        {user ? (
          <>
            <span className="settings-account-avatar">
              <Avatar name={name!} size={56} />
            </span>
            <div className="settings-account-text">
              <strong>{name}</strong>
              {user.email && user.email !== name ? <span className="settings-account-detail">{user.email}</span> : null}
            </div>
            <Button variant="ghost" onClick={() => void signOut()}>
              {t("account.signOut")}
            </Button>
          </>
        ) : (
          <>
            <span className="settings-account-avatar" aria-hidden="true">
              <User size="lg" />
            </span>
            <div className="settings-account-text">
              <strong>{t("settings.signedOut")}</strong>
              <span className="settings-account-detail">{t("settings.signedOutHint")}</span>
            </div>
            <Button variant="primary" onClick={openSignIn}>
              {t("sidebar.signIn")}
            </Button>
          </>
        )}
      </section>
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
  code?: string;
  values?: Record<string, string>;
}

/** A check's sentence (and its fix) in the page's language, by its code; the engine's English for one this page doesn't know. */
export function checkWords(check: Check): { detail: string; fix?: string } {
  const word = (key: string) => {
    const text = t(key, check.values);
    return text === key ? undefined : text;
  };
  if (!check.code) return { detail: check.detail, ...(check.fix ? { fix: check.fix } : {}) };
  const fix = check.fix ? (word(`settings.checkFix.${check.code}`) ?? check.fix) : undefined;
  return { detail: word(`settings.checkSays.${check.code}`) ?? check.detail, ...(fix ? { fix } : {}) };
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
    <Group description={t("settings.agentsHint")}>
      {failed ? <Row title={failed} /> : null}
      {agents?.map((agent) => (
        <Row key={agent.name} compact={agent.installed} title={agent.title} description={agent.installed ? [t("settings.agentInstalled"), agent.version].filter(Boolean).join(" · ") : agent.install ? <CopyCommand command={agent.install.command} /> : t("settings.agentMissing")}>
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

/** This computer: `omg doctor`'s checks, one row each, its diagnostics zip, and where the OhMyGame app is (on this computer only). */
function Computer() {
  const local = isLocal();
  const config = useConfig();
  const app = config.value("legacy.root");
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
  return (
    <>
      <Group
        description={t(local ? "settings.computerHintLocal" : "settings.computerHint")}
        label={t("settings.nav.computer")}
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
          const words = checkWords(item);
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
                  {words.detail}
                  {words.fix ? <span className="settings-check-fix">{words.fix}</span> : null}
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
      <Group title={t("settings.app")} description={t("settings.appHint")}>
        <Row title={t("settings.appFolder")} description={app ?? t("settings.appNone")}>
          {local ? <TextControl label={t("settings.appFolder")} placeholder="~/Git/ohmygame" value={app} onChange={(next) => config.change("legacy.root", next)} /> : null}
        </Row>
      </Group>
    </>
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
