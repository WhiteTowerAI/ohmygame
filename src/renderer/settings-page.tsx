import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Cloud, ExternalLink, Globe2, MessageCircle, Pencil, User } from "./icons.js";
import githubMark from "@lobehub/icons-static-svg/icons/github.svg";
import { useAuth } from "./auth.js";
import { ModelsSettings, type ModelsView, type ProvidersLink } from "./models-settings.js";
import { AgentsSettings } from "./agents-settings.js";
import { PageFrame } from "./page-frame.js";
import type { SettingsSection } from "./routes.js";
import { UserAvatar } from "./user-avatar.js";
import { BrandLogo } from "./brand-logo.js";
import { WindowDragRegion } from "./window-drag-region.js";
import { installingText, useDesktopUpdate } from "./use-desktop-update.js";
import { SETTINGS_NAV as NAV } from "./settings-sections.js";
import {
  readAppearance, readChatFont, readPalette, readPluginTheme, readZoom,
  setAppearance as persistAppearance, setChatFont, setPalette, setPluginTheme, setZoom,
  ZOOM_LEVELS, type Appearance, type ChatFont, type Palette,
} from "./appearance.js";
import type { PluginTheme } from "../shared/plugins.js";
import { ConnectionsSettings } from "./connections-settings.js";
import { WebSearchSettingsPanel } from "./web-search-settings.js";
import { NetworkSettingsPanel } from "./network-settings.js";
import { ExternalAgentsSettings } from "./external-agents-settings.js";
import { readNotificationSettings, setNotificationSettings, useNotificationPermission, type NotificationSettings as NotificationPreferences } from "./agent-notifications.js";
import { readLanguagePreference, setLanguagePreference, t, type LanguagePreference } from "./i18n.js";
import { ChangelogPanel } from "./changelog-panel.js";
import { ApiError, exportDiagnostics, getProjectLocation, listPluginThemes, setProjectLocation } from "./api.js";
import { accountNameProblem, normalizeAccountName } from "../shared/account-names.js";
import { readGeneralPreferences, setGeneralPreference, type GeneralPreferences } from "./general-preferences.js";
import { Badge, Button, Disclosure, IconButton, Input, Progress, SegmentedControl, Select, Spinner, Switch, Tooltip } from "./ui/index.js";
import { SettingsGroup, SettingsNote, SettingsRow } from "./settings-parts.js";
import { FileHistoryAutoClear } from "./project-file-history.js";
import { ExternalLinkFallback, useExternalLink } from "./external-link.js";
import { TokenUsage } from "./usage-stats.js";
import "./settings.css";
import { SystemThemePreview, ThemePreview } from "./theme-preview.js";
import { readUsageDataEnabled, setUsageDataEnabled } from "./analytics.js";

const BILLING_DASHBOARD_URL = "https://account.ohmygame.ai/account/billing";
/** The account site opens its list of sign-in methods, where GitHub and Google are linked. */
const SIGN_IN_METHODS_URL = "https://account.ohmygame.ai/?open=sign-in-methods";
const LANGUAGE_OPTIONS: readonly { value: LanguagePreference; label: string }[] = [
  { value: "system", label: t("settings.appearance.system") },
  // Language names stay in their own language so people can find theirs.
  { value: "en", label: "English" },
  { value: "zh-CN", label: "简体中文" },
];

export function SettingsPage({ section, agent, providersLink, onSectionChange, onLeave, onOpenOnboarding }: {
  section: SettingsSection;
  /** An agent's own page under Agents (`#/settings/agents/<id>`). */
  agent?: string;
  /** Providers filtered to what makes this (`#/settings/providers?kind=<kind>`). */
  providersLink?: ProvidersLink;
  onSectionChange: (section: SettingsSection, agent?: string) => void;
  /** Back to the page Settings was opened from. */
  onLeave: () => void;
  onOpenOnboarding?: () => void;
}) {
  const [modelsView, setModelsView] = useState<ModelsView>({ page: "providers" });

  function chooseSection(next: SettingsSection): void {
    if (next === "providers") setModelsView({ page: "providers" });
    onSectionChange(next);
  }

  // Billing is hidden from the list but still answers its link.
  const current = NAV.flatMap((group) => group.items).find((item) => item.section === section)
    ?? (section === "billing" ? { label: t("settings.nav.billing") } : undefined);
  // A detail page carries its own back header, so the section title steps aside.
  const inDetail = (section === "agents" && Boolean(agent)) || (section === "providers" && modelsView.page === "provider");
  return (
    // Settings takes the window, as a place of its own: its sections where the
    // sidebar was, and the way back above them.
    <PageFrame aside={
      <nav className="settings-nav" aria-label={t("settings.nav.label")}>
        <button type="button" className="settings-nav-back" onClick={onLeave}>
          <ArrowLeft size="sm" />
          <span>{t("navigation.backToApp")}</span>
        </button>
        {NAV.map((group, index) => (
          <div className="settings-nav-group" key={index}>
            {group.heading ? <div className="settings-nav-heading">{group.heading}</div> : null}
            {group.items.map((item) => {
              const Icon = item.icon;
              const active = section === item.section;
              return (
                <button className={`settings-nav-item${active ? " is-current" : ""}`} type="button" aria-current={active ? "page" : undefined} onClick={() => chooseSection(item.section)} key={item.section}>
                  <Icon size={16} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        ))}
      </nav>
    }>
      <main className="settings-scroll scroll-on-hover">
        <WindowDragRegion />
        <div className="settings-body">
          {!inDetail && current ? (
            <header className="settings-head">
              <h1>{current.label}</h1>
            </header>
          ) : null}
          {section === "general" ? <GeneralSettings /> : null}
          {section === "appearance" ? <AppearanceSettings /> : null}
          {section === "account" ? <AccountSettings /> : null}
          {section === "billing" ? <BillingSettings /> : null}
          {section === "providers" ? <ModelsSettings view={modelsView} link={providersLink} onViewChange={setModelsView} onOpenAgents={(agent) => onSectionChange("agents", agent)} /> : null}
          {section === "agents" ? <AgentsSettings agent={agent} onOpen={(id) => onSectionChange("agents", id)} onBack={() => onSectionChange("agents")} onOpenSection={chooseSection} /> : null}
          {section === "web-search" ? <WebSearchSettingsPanel /> : null}
          {section === "network" ? <NetworkSettingsPanel /> : null}
          {section === "connections" ? <ConnectionsSettings /> : null}
          {section === "mcp-server" ? <ExternalAgentsSettings /> : null}
          {section === "about" ? <AboutSettings onOpenNetwork={() => chooseSection("network")} onOpenOnboarding={onOpenOnboarding} /> : null}
        </div>
      </main>
    </PageFrame>
  );
}

// ---------- general ----------

function GeneralSettings() {
  const [language, updateLanguage] = useState<LanguagePreference>(readLanguagePreference);
  const [preferences, updatePreferences] = useState<GeneralPreferences>(readGeneralPreferences);
  const desktop = Boolean(window.ohMyGameDesktop);
  const mod = window.ohMyGameDesktop?.platform === "darwin" || navigator.platform.toLowerCase().includes("mac") ? "⌘" : "Ctrl";
  function change<K extends keyof GeneralPreferences>(key: K, value: GeneralPreferences[K]): void {
    setGeneralPreference(key, value);
    updatePreferences((current) => ({ ...current, [key]: value }));
  }
  return (
    <>
      <SettingsGroup>
        <SettingsRow title={t("settings.general.openTo")}>
          <Select size="sm" label={t("settings.general.openTo")} value={preferences.openTo} onChange={(value) => change("openTo", value)} options={[
            { value: "home", label: t("settings.general.openToHome") },
            { value: "last", label: t("settings.general.openToLast") },
          ]} />
        </SettingsRow>
        <SettingsRow title={t("settings.appearance.language")} description={t("settings.general.languageHint")}>
          <Select size="sm" label={t("settings.appearance.languageLabel")} options={LANGUAGE_OPTIONS} value={language} onChange={(next) => {
            updateLanguage(next);
            setLanguagePreference(next);
          }} />
        </SettingsRow>
        <ProjectLocationRow />
      </SettingsGroup>
      <SettingsGroup title={t("settings.general.conversation")}>
        <SettingsRow title={t("settings.general.sendKey")} description={preferences.sendKey === "enter" ? t("settings.general.sendEnterHint") : t("settings.general.sendModEnterHint", { mod })}>
          <SegmentedControl size="sm" label={t("settings.general.sendKey")} value={preferences.sendKey} onChange={(value) => change("sendKey", value)} options={[
            { value: "enter", label: "Enter" },
            { value: "mod-enter", label: `${mod} Enter` },
          ]} />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup title={t("projectFileHistory.title")}>
        <FileHistoryAutoClear />
      </SettingsGroup>
      <SettingsGroup title={t("settings.general.notifications")}>
        {window.ohMyGameDesktop?.notifications ? <DesktopNotificationRow /> : <SettingsRow title={t("settings.general.runNotifications")} description={t("settings.general.runNotificationsHint")}>
          <Switch label={t("settings.general.runNotifications")} checked={preferences.runNotifications} onChange={(value) => change("runNotifications", value)} />
        </SettingsRow>}
        <SettingsRow title={t("settings.general.runSound")}>
          <Switch label={t("settings.general.runSound")} checked={preferences.runSound} onChange={(value) => change("runSound", value)} />
        </SettingsRow>
      </SettingsGroup>
      {desktop ? (
        <SettingsGroup title={t("settings.general.system")}>
          {window.ohMyGameDesktop?.backgroundRunning ? <BackgroundRunningRow /> : null}
          {window.ohMyGameDesktop?.gpuFallback ? <GpuFallbackRow /> : null}
          <SettingsRow title={t("settings.general.keepAwake")} description={t("settings.general.keepAwakeHint")}>
            <Switch label={t("settings.general.keepAwake")} checked={preferences.keepAwake} onChange={(value) => change("keepAwake", value)} />
          </SettingsRow>
          {window.ohMyGameDesktop?.updates?.setAutomatic ? (
            <SettingsRow title={t("settings.general.autoUpdate")} description={t("settings.general.autoUpdateHint")}>
              <Switch label={t("settings.general.autoUpdate")} checked={preferences.autoUpdate} onChange={(value) => change("autoUpdate", value)} />
            </SettingsRow>
          ) : null}
        </SettingsGroup>
      ) : null}
    </>
  );
}

/** The desktop owns this preference so it is available before a renderer opens. */
function BackgroundRunningRow() {
  const bridge = window.ohMyGameDesktop!.backgroundRunning!;
  const [enabled, setEnabled] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let active = true;
    void bridge.get().then((value) => {
      if (active) { setEnabled(value); setLoaded(true); }
    }, (cause: unknown) => { if (active) setError(String(cause)); });
    return () => { active = false; };
  }, [bridge]);
  async function change(value: boolean) {
    setBusy(true);
    setError(undefined);
    try { setEnabled(await bridge.set(value)); }
    catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }
  return <>
    <SettingsRow title={t("settings.general.backgroundRunning")} description={t(window.ohMyGameDesktop?.platform === "win32" ? "settings.general.backgroundRunningWindowsHint" : "settings.general.backgroundRunningMacHint")}>
      <Switch label={t("settings.general.backgroundRunning")} checked={enabled} disabled={!loaded || busy} onChange={(value) => { void change(value); }} />
    </SettingsRow>
    {error ? <SettingsNote tone="danger">{error}</SettingsNote> : null}
  </>;
}

/** Hardware acceleration, which the desktop turns off itself when the GPU process keeps crashing. */
function GpuFallbackRow() {
  const bridge = window.ohMyGameDesktop!.gpuFallback!;
  const [disabled, setDisabled] = useState<boolean>();
  const [turnedOn, setTurnedOn] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let active = true;
    void bridge.get().then((value) => { if (active) setDisabled(value.disabled); }, (cause: unknown) => { if (active) setError(String(cause)); });
    return () => { active = false; };
  }, [bridge]);
  async function change(disabled: boolean) {
    setError(undefined);
    try { setDisabled((await bridge.set(disabled)).disabled); setTurnedOn(true); }
    catch (cause) { setError(String(cause)); }
  }
  if (disabled === undefined && error === undefined) return null;
  return <>
    {disabled ? (
      <SettingsRow title={t("settings.general.hardwareAcceleration")} description={t("settings.general.hardwareAccelerationOffHint")}>
        <Button size="sm" onClick={() => { void change(false); }}>{t("settings.general.hardwareAccelerationTurnOn")}</Button>
      </SettingsRow>
    ) : null}
    {turnedOn && disabled === false ? (
      <SettingsRow title={t("settings.general.hardwareAcceleration")} description={t("settings.general.hardwareAccelerationRestartHint")}>
        <Button size="sm" onClick={() => { void window.ohMyGameDesktop?.restartApp?.(); }}>{t("settings.general.hardwareRestartNow")}</Button>
      </SettingsRow>
    ) : null}
    {error ? <SettingsNote tone="danger">{error}</SettingsNote> : null}
  </>;
}

/** Where new projects go when no folder is chosen for them. */
function ProjectLocationRow() {
  const [location, setLocation] = useState<string>();
  const [storage, setStorage] = useState<string>();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const choose = window.ohMyGameDesktop?.selectProjectDirectory;
  useEffect(() => {
    let active = true;
    void getProjectLocation()
      .then((value) => { if (active) { setLocation(value.location); setStorage(value.storage); setLoaded(true); } })
      .catch((cause) => { if (active) setError(errorMessage(cause)); });
    return () => { active = false; };
  }, []);
  async function save(next: string | undefined): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      const saved = await setProjectLocation(next);
      setLocation(saved.location);
      setStorage(saved.storage);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  async function pick(): Promise<void> {
    const selected = await choose?.();
    if (selected) await save(selected);
  }
  return (
    <>
      <SettingsRow title={t("settings.general.projectLocation")}>
        {loaded ? <span className="settings-mono settings-muted settings-location" title={location ?? storage}><bdi>{location ?? storage ?? t("settings.general.projectLocationDefault")}</bdi></span> : null}
        {location ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => void save(undefined)}>{t("settings.general.projectLocationReset")}</Button> : null}
        {choose ? <Button size="sm" disabled={busy || !loaded} onClick={() => void pick()}>{t("settings.general.projectLocationChange")}</Button> : null}
      </SettingsRow>
      {error ? <div className="settings-pad"><SettingsNote tone="danger">{error}</SettingsNote></div> : null}
    </>
  );
}

// ---------- notifications ----------

/** The desktop app's system notifications, in General beside the completion sound. */
function DesktopNotificationRow() {
  const [notifications, updateNotifications] = useState<NotificationPreferences>(readNotificationSettings);
  const [permission, setPermission] = useNotificationPermission();
  const desktop = window.ohMyGameDesktop?.notifications;

  function changeEnabled(enabled: boolean): void {
    const next = { ...notifications, enabled };
    updateNotifications(next);
    setNotificationSettings(next);
    // Turning them on is the moment to ask macOS, while it has not asked yet.
    if (enabled && permission === "not-determined" && desktop) void desktop.requestPermission().then(setPermission, () => undefined);
  }

  return (
    <>
      <SettingsRow title={t("settings.notifications.enabled")} description={t("settings.notifications.enabledDescription")}>
        <Switch label={t("settings.notifications.enabled")} checked={notifications.enabled} onChange={changeEnabled} />
      </SettingsRow>
      {notifications.enabled && permission === "denied" ? (
        <div className="settings-pad">
          <SettingsNote role="status">
            {t("settings.notifications.blocked")}{" "}
            <Button size="sm" variant="ghost" onClick={() => void desktop?.openSettings()}>{t("settings.notifications.openSystemSettings")}</Button>
          </SettingsNote>
        </div>
      ) : null}
    </>
  );
}

// ---------- appearance ----------

function ThemeTile({ selected, label, description, onSelect, children }: {
  selected: boolean;
  label: string;
  description?: string;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button type="button" role="radio" aria-checked={selected} className={`theme-tile${selected ? " is-selected" : ""}`} onClick={onSelect}>
      {children}
      <span>{label}{description ? <small>{description}</small> : null}</span>
    </button>
  );
}

function AppearanceSettings() {
  const [appearance, updateAppearance] = useState<Appearance>(readAppearance);
  const [palette, updatePalette] = useState<Palette>(readPalette);
  const [pluginTheme, updatePluginTheme] = useState<PluginTheme | undefined>(readPluginTheme);
  const [pluginThemes, setPluginThemes] = useState<PluginTheme[]>([]);
  const [chatFont, updateChatFont] = useState<ChatFont>(readChatFont);
  const [zoom, updateZoom] = useState(readZoom);
  useEffect(() => {
    let current = true;
    void listPluginThemes().then((themes) => { if (current) setPluginThemes(themes); }, () => undefined);
    // View › Zoom In and Zoom Out change the zoom while this is open.
    const onResize = () => updateZoom(readZoom());
    window.addEventListener("resize", onResize);
    return () => {
      current = false;
      window.removeEventListener("resize", onResize);
    };
  }, []);
  // A zoom set from the menu may sit between the listed ones; it takes the place of one it rounds to.
  const percent = (value: number) => `${Math.round(value * 100)}%`;
  const zoomOptions = [...ZOOM_LEVELS.filter((value) => !zoom || percent(value) !== percent(zoom)), ...(zoom ? [zoom] : [])]
    .sort((a, b) => a - b).map((value) => ({ value: String(value), label: percent(value) }));
  const mac = window.ohMyGameDesktop?.platform === "darwin";
  const system = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  const shown = appearance === "system" ? system : appearance;
  const themes: Appearance[] = ["system", "light", "dark"];
  const palettes: Palette[] = ["neutral", "warm", "contrast"];
  return (
    <>
      <SettingsGroup title={t("settings.appearance.theme")} bare>
        <div className="theme-tiles" role="radiogroup" aria-label={t("settings.appearance.theme")}>
          {themes.map((value) => (
            <ThemeTile key={value} selected={appearance === value} label={t(`settings.appearance.${value}`)} onSelect={() => {
              updateAppearance(value);
              persistAppearance(value);
            }}>
              {value === "system" ? (
                <SystemThemePreview palette={palette} theme={pluginTheme} />
              ) : <ThemePreview appearance={value} palette={palette} theme={pluginTheme} />}
            </ThemeTile>
          ))}
        </div>
      </SettingsGroup>
      <SettingsGroup title={t("settings.appearance.palette")} description={t("settings.appearance.paletteHint")} bare>
        <div className="theme-tiles" role="radiogroup" aria-label={t("settings.appearance.palette")}>
          {palettes.map((value) => (
            <ThemeTile key={value} selected={!pluginTheme && palette === value} label={t(`settings.appearance.palettes.${value}`)} description={t(`settings.appearance.palettes.${value}Hint`)} onSelect={() => {
              updatePalette(value);
              updatePluginTheme(undefined);
              setPalette(value);
            }}>
              <ThemePreview appearance={shown} palette={value} />
            </ThemeTile>
          ))}
          {/* Plugins' themes, over the neutral greys. */}
          {pluginThemes.map((theme) => (
            <ThemeTile key={theme.id} selected={pluginTheme?.id === theme.id} label={theme.title} description={t("settings.appearance.pluginTheme", { plugin: theme.plugin })} onSelect={() => {
              updatePalette("neutral");
              updatePluginTheme(theme);
              setPluginTheme(theme);
            }}>
              <ThemePreview appearance={shown} palette="neutral" theme={theme} />
            </ThemeTile>
          ))}
        </div>
      </SettingsGroup>
      <SettingsGroup title={t("settings.appearance.display")}>
        {zoom ? (
          <SettingsRow title={t("settings.appearance.zoom")} description={t("settings.appearance.zoomHint", { zoomIn: mac ? "⌘+" : "Ctrl+=", zoomOut: mac ? "⌘−" : "Ctrl+−" })}>
            <Select<string> size="sm" label={t("settings.appearance.zoom")} options={zoomOptions} value={String(zoom)} onChange={(next) => {
              updateZoom(Number(next));
              setZoom(Number(next));
            }} />
          </SettingsRow>
        ) : null}
        <SettingsRow title={t("settings.appearance.chatFont")} description={<span className={`font-sample${chatFont === "serif" ? " is-serif" : ""}`}>{t("settings.appearance.chatFontSample")}</span>}>
          <SegmentedControl size="sm" label={t("settings.appearance.chatFont")} value={chatFont} onChange={(next) => {
            updateChatFont(next);
            setChatFont(next);
          }} options={[
            { value: "sans", label: t("settings.appearance.fontDefault") },
            { value: "serif", label: t("settings.appearance.fontSerif") },
          ]} />
        </SettingsRow>
      </SettingsGroup>
    </>
  );
}

// ---------- account and billing ----------

function AccountSettings() {
  const auth = useAuth();
  const link = useExternalLink();
  const [error, setError] = useState<string>();
  // Usage is this machine's, so it shows signed in or not.
  if (auth.state.status !== "signed-in") {
    const loading = auth.state.status === "loading";
    return (
      <>
        <section className="settings-account-head" aria-label={t("settings.nav.account")}>
          <span className="settings-account-avatar" aria-hidden="true"><User size="lg" /></span>
          <div className="settings-account-text">
            <strong>{loading ? t("settings.account.loading") : t("settings.account.signedOut")}</strong>
            <span className="settings-account-detail">{t("settings.account.signedOutHint")}</span>
          </div>
          <Button variant="primary" disabled={loading} onClick={auth.openSignIn}>{t("common.signIn")}</Button>
        </section>
        <TokenUsage />
      </>
    );
  }
  const { user } = auth.state;
  return (
    <>
      <section className="settings-account-head" aria-label={t("settings.nav.account")}>
        <UserAvatar className="settings-account-avatar" name={user.name} avatarUrl={user.avatarUrl} />
        <div className="settings-account-text">
          <AccountName key={user.id} name={user.name} onRename={auth.rename} />
          {user.email ? <span className="settings-account-detail">{user.email}</span> : null}
        </div>
        <Button variant="ghost" onClick={() => void auth.signOut().catch((cause) => setError(errorMessage(cause)))}>{t("common.signOut")}</Button>
      </section>
      {error ? <SettingsNote tone="danger" role="alert">{error}</SettingsNote> : null}
      <SettingsGroup>
        <SettingsRow title={t("settings.account.signInMethods")}>
          <Button variant="ghost" icon={<ExternalLink size="sm" />} onClick={() => void link.open(SIGN_IN_METHODS_URL)}>{t("settings.account.manage")}</Button>
        </SettingsRow>
        <ExternalLinkFallback url={link.failedUrl} />
      </SettingsGroup>
      <TokenUsage />
    </>
  );
}

const NAME_PROBLEMS = {
  long: "settings.account.nameLong",
  characters: "settings.account.nameCharacters",
  reserved: "settings.account.nameReserved",
} as const;

/**
 * The account's name, which the Cloud keeps and Community and games show.
 * The pencil turns it into a field in place: Enter or leaving it saves, Escape
 * puts the name back.
 */
function AccountName({ name, onRename }: { name: string; onRename?: (name: string) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  // Set once Enter or Escape has settled the edit, so the blur as the field goes doesn't save again.
  const settled = useRef(false);
  // Enter or Escape gives focus back to the pencil; leaving the field keeps it where it went.
  const pencil = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    pencil.current?.focus();
  }, [editing]);
  const next = normalizeAccountName(value);
  const problem = accountNameProblem(next);
  const error = problem && problem !== "empty" ? t(NAME_PROBLEMS[problem]) : failure;
  function edit() {
    settled.current = false;
    setValue(name);
    setFailure(undefined);
    setEditing(true);
  }
  function cancel() {
    settled.current = true;
    setEditing(false);
    setValue(name);
    setFailure(undefined);
  }
  async function save(leaving: boolean) {
    if (settled.current || !onRename) return;
    // Nothing to save, or leaving a name that can't be saved: the old name stays.
    if (problem === "empty" || next === name || (problem && leaving)) return cancel();
    if (problem) return;
    settled.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await onRename(next);
      setEditing(false);
    } catch (cause) {
      // The field stays, with what was typed, to try again.
      settled.current = false;
      refocus.current = false;
      setFailure(cause instanceof ApiError && cause.code === "rate_limited" ? t("settings.account.nameRateLimited") : errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  if (!editing || !onRename) {
    return (
      <span className="settings-account-name">
        <strong>{name}</strong>
        {onRename ? <IconButton ref={pencil} size="sm" label={t("settings.account.changeName")} onClick={edit}><Pencil size="sm" /></IconButton> : null}
      </span>
    );
  }
  return (
    <span className="settings-account-name is-editing">
      <Input className="settings-account-input" aria-label={t("settings.account.name")} aria-invalid={Boolean(error)}
        autoFocus maxLength={64} autoComplete="nickname" value={value} disabled={busy}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => { setValue(event.target.value); setFailure(undefined); }}
        onKeyDown={(event) => {
          // Enter and Escape while an input method composes belong to it.
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") { event.preventDefault(); refocus.current = true; void save(false); }
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); refocus.current = true; cancel(); }
        }}
        onBlur={() => void save(true)} />
      {busy ? <Spinner size={14} /> : null}
      {error ? <span className="settings-account-error" role="alert">{error}</span> : null}
    </span>
  );
}

function BillingSettings() {
  const link = useExternalLink();
  return (
    <SettingsGroup>
      <SettingsRow title={t("settings.billing.title")} description={t("settings.billing.description")}>
        <Button icon={<ExternalLink size="sm" />} onClick={() => void link.open(BILLING_DASHBOARD_URL)}>{t("settings.billing.open")}</Button>
      </SettingsRow>
      <ExternalLinkFallback url={link.failedUrl} />
    </SettingsGroup>
  );
}

// ---------- about ----------

const PROJECT_LINKS = [
  { href: "https://github.com/WhiteTowerAI/ohmygame", title: () => "GitHub", icon: <span className="settings-about-github" aria-hidden="true" style={{ maskImage: `url("${githubMark}")` }} /> },
  { href: "https://ohmygame.ai", title: () => t("settings.about.website"), icon: <Globe2 size="md" aria-hidden="true" /> },
  { href: "https://github.com/WhiteTowerAI/ohmygame/issues", title: () => t("settings.about.reportIssue"), icon: <MessageCircle size="md" aria-hidden="true" /> },
];

/** Artwork the app ships under a licence; Solar's CC BY 4.0 requires this credit. */
const CREDITS = [
  { href: "https://github.com/480-Design/Solar-Icon-Set", title: () => t("settings.about.solarIcons"), licence: "CC BY 4.0" },
  { href: "https://github.com/Nieobie/game-icon-pack", title: () => t("settings.about.gameIcons"), licence: "CC0 1.0" },
];

function AboutSettings({ onOpenNetwork, onOpenOnboarding }: { onOpenNetwork: () => void; onOpenOnboarding?: () => void }) {
  const update = useDesktopUpdate();
  const [copied, setCopied] = useState(false);
  const updates = window.ohMyGameDesktop?.updates;
  const status = update?.status;
  const version = update?.currentVersion ?? __APP_VERSION__;
  const retry = () => {
    if (status?.type !== "error" || !updates) return;
    if (status.retry === "download") void updates.download();
    else if (status.retry === "install") void updates.install();
    else void updates.check();
  };
  const copyDetails = async () => {
    if (status?.type !== "error") return;
    await navigator.clipboard.writeText([
      `OhMyGame ${version}`,
      `Update ${status.phase}/${status.code}`,
      status.detail,
    ].join("\n"));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2_000);
  };
  return (
    <>
      <SettingsGroup label={t("settings.nav.about")}>
        <div className="settings-identity">
          <span className="settings-about-logo"><BrandLogo size={44} /></span>
          <div className="settings-identity-text">
            <strong>OhMyGame</strong>
            <span className="settings-mono">v{version}</span>
          </div>
          <nav className="settings-about-links" aria-label={t("settings.about.projectLinks")}>
            {PROJECT_LINKS.map((link) => (
              // The card clips what overflows it, so the tooltip floats above the page.
              <Tooltip key={link.href} content={link.title()} placement="bottom">
                <a className="ui-icon-button ui-icon-button-md" href={link.href} target="_blank" rel="noreferrer"
                  aria-label={link.title()}>{link.icon}</a>
              </Tooltip>
            ))}
          </nav>
          {updates ? <UpdateControl status={status} onRetry={retry} /> : null}
        </div>
        {status?.type === "error" ? (
          <div className="settings-pad settings-form" role="alert">
            <div>
              <p>{updateErrorText(status).message}</p>
              {status.dataSafe ? <p className="settings-muted">{t("settings.about.dataSafe")}</p> : null}
            </div>
            <Disclosure summary={t("common.technicalDetails")}>
              <code>{status.detail}</code>
            </Disclosure>
            <div className="settings-actions is-start">
              {status.code === "network" ? <Button size="sm" onClick={onOpenNetwork}>{t("settings.about.networkSettings")}</Button> : null}
              <Button size="sm" variant="ghost" onClick={() => void copyDetails()}>{copied ? t("common.copied") : t("common.copyDetails")}</Button>
            </div>
          </div>
        ) : null}
      </SettingsGroup>
      {onOpenOnboarding ? (
        <SettingsGroup label={t("settings.about.gettingStarted")}>
          <SettingsRow title={t("settings.about.gettingStarted")}>
            <Button size="sm" variant="ghost" onClick={onOpenOnboarding}>{t("onboarding.reopen")}</Button>
          </SettingsRow>
        </SettingsGroup>
      ) : null}
      <ChangelogPanel currentVersion={version} availableRelease={update?.availableRelease} />
      <DiagnosticsSettings />
      <UsageDataSettings />
      <SettingsGroup title={t("settings.about.acknowledgements")}>
        {CREDITS.map((credit) => (
          <SettingsRow key={credit.href} title={credit.title()} description={credit.licence}>
            <Tooltip content={credit.href.replace("https://", "")} placement="top">
              <a className="ui-icon-button ui-icon-button-md" href={credit.href} target="_blank" rel="noreferrer"
                aria-label={t("settings.about.openCredit", { name: credit.title() })}><ExternalLink size="md" aria-hidden="true" /></a>
            </Tooltip>
          </SettingsRow>
        ))}
      </SettingsGroup>
    </>
  );
}

// The update, in whatever state the sidebar shows it.
function UpdateControl({ status, onRetry }: { status?: NonNullable<ReturnType<typeof useDesktopUpdate>>["status"]; onRetry: () => void }) {
  const updates = window.ohMyGameDesktop?.updates;
  if (!updates) return null;
  switch (status?.type) {
    case "available":
      return <div className="settings-actions">
        <Badge tone="ink">{t("settings.about.available", { version: status.version })}</Badge>
        <span className="settings-about-actions"><Button variant="primary" onClick={() => void updates.download()}>{t("settings.about.download")}</Button></span>
      </div>;
    case "downloading":
      return <div className="settings-progress" role="status">
        <Progress value={status.percent / 100} label={t("settings.about.downloading", { percent: status.percent })} />
        <span>{t("settings.about.downloading", { percent: status.percent })}</span>
      </div>;
    case "ready":
      return <div className="settings-actions">
        <Badge tone="success">{t("settings.about.ready", { version: status.version })}</Badge>
        <span className="settings-about-actions"><Button variant="primary" onClick={() => void updates.install()}>{t("settings.about.restart")}</Button></span>
      </div>;
    case "installing":
      return <span className="settings-muted" role="status">{installingText()}</span>;
    case "error":
      return <div className="settings-actions">
        <Badge tone="danger">{updateErrorText(status).title}</Badge>
        <span className="settings-about-actions"><Button onClick={onRetry}>{t("common.tryAgain")}</Button></span>
      </div>;
    default:
      return <div className="settings-actions">
        {status?.type === "up-to-date" ? <Badge tone="success">{t("settings.about.upToDate")}</Badge> : null}
        {status?.type === "checking" ? <Spinner label={t("settings.about.checking")} /> : null}
        <span className="settings-about-actions"><Button icon={<Cloud size="sm" />} disabled={status?.type === "checking"} onClick={() => void updates.check()}>{t("settings.about.check")}</Button></span>
      </div>;
  }
}

/** The daemon words most update errors; the ones the renderer can explain better it words itself. */
function updateErrorText(status: Extract<NonNullable<NonNullable<ReturnType<typeof useDesktopUpdate>>["status"]>, { type: "error" }>): { title: string; message: string } {
  return status.code === "location"
    ? { title: t("settings.about.locationTitle"), message: t("settings.about.locationMessage") }
    : { title: status.title, message: status.message };
}

function DiagnosticsSettings() {
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string>();
  const openLogsDirectory = window.ohMyGameDesktop?.openLogsDirectory;
  const openLogs = async () => {
    setError(undefined);
    try {
      await openLogsDirectory?.();
    } catch (cause) {
      setError(t("settings.diagnostics.openLogsFailed", { message: errorMessage(cause) }));
    }
  };
  const download = async () => {
    setExporting(true);
    setError(undefined);
    try {
      const { blob, fileName } = await exportDiagnostics();
      const url = URL.createObjectURL(blob);
      const link = window.document.createElement("a");
      link.href = url;
      link.download = fileName;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (cause) {
      setError(t("settings.diagnostics.exportFailed", { message: errorMessage(cause) }));
    } finally {
      setExporting(false);
    }
  };
  return (
    <SettingsGroup title={t("settings.diagnostics.title")} description={t("settings.diagnostics.description")}>
      <SettingsRow title={t("settings.diagnostics.exportTitle")}>
        <Button disabled={exporting} onClick={() => void download()}>
          {exporting ? t("settings.diagnostics.exporting") : t("settings.diagnostics.export")}
        </Button>
      </SettingsRow>
      {openLogsDirectory ? (
        <SettingsRow title={t("settings.diagnostics.logsTitle")}>
          <Button onClick={() => void openLogs()}>{t("settings.diagnostics.openLogs")}</Button>
        </SettingsRow>
      ) : null}
      {error ? <div className="settings-pad"><SettingsNote tone="danger">{error}</SettingsNote></div> : null}
    </SettingsGroup>
  );
}

function UsageDataSettings() {
  const [enabled, setEnabled] = useState(readUsageDataEnabled);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const desktop = Boolean(window.ohMyGameDesktop?.updateUsageData);
  const label = t(desktop ? "settings.usageData.desktopToggle" : "settings.usageData.toggle");

  async function change(value: boolean): Promise<void> {
    setSaving(true);
    setFailed(false);
    try {
      await setUsageDataEnabled(value);
      setEnabled(readUsageDataEnabled());
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsGroup title={t("settings.usageData.title")}>
      <SettingsRow title={label} description={t("settings.usageData.description")}>
        <Switch label={label} checked={enabled} disabled={saving} onChange={(value) => void change(value)} />
      </SettingsRow>
      {failed ? <div className="settings-pad"><SettingsNote tone="danger">{t("settings.usageData.saveFailed")}</SettingsNote></div> : null}
    </SettingsGroup>
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
