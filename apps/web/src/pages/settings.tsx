// Settings (/settings/<section>), as OhMyGame's (settings-page.tsx, settings-sections.ts): a page of its own, its
// sections in the side column under the way back, one section at a time. This app has fewer settings than the old one, so fewer sections:
// General (the language, where the app opens, the send key and a run's notification and sound, kept in the browser;
// where new projects go and keeping a Mac awake, `projects.folder` and `power.keepAwake`), Appearance (theme and
// palette, OhMyGame's tiles; the chat's font), Agents (which chats use), Providers (the default model for each kind of
// media, `gen.<media>`, Codex Image's switch, and the providers' keys, as on their plugin page), Network (the proxy), Account (who is signed
// in and the games they've shared: `omg share list`, `omg share remove --game`), This computer (`omg doctor`, the diagnostics
// zip) and About (the version and a newer one, when the engine found
// one). The rest of `omg config` (sign-in and cloud addresses) is for development and stays on the command line. On a
// paired phone, keys and folders only show: neither belongs on the network; there the section list is a page of its
// own, and a section opens from it.
import { AppImportDialog, useAppImport } from "./app-import.tsx";
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { navigate } from "../app.tsx";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { ago, engine, isLocal } from "../engine.ts";
import { type AppearanceChoice, appearanceChoice, type ChatFont, chatFontChoice, macWindow, type Palette, paletteChoice, setAppearance, setChatFont, setPalette } from "../appearance.ts";
import { copyText } from "../clipboard.ts";
import { LANGUAGE_NAMES, type LanguageChoice, language, languageChoice, setLanguage, t } from "../i18n.ts";
import { follow, useSidebarLayout } from "../shell.tsx";
import { ArrowLeft, ChevronLeft, CircleCheck, CircleX, Copy, Cpu, ExternalLink, InfoCircle, Key, Monitor, Palette as PaletteIcon, Plug, RefreshCw, Routing, Search, Server, SettingsMinimal, TriangleAlert, User, type IconComponent } from "../icons.ts";
import { Alert, Avatar, Badge, Button, Empty, IconButton, Input, SegmentedControl, Select, Switch, Textarea, useConfirm, useToast } from "../ui/index.ts";
import { IS_MAC, type OpenTo, openTo, runNotifications, runSound, type SendKey, sendKey, setOpenTo, setRunNotifications, setRunSound, setSendKey } from "../preferences.ts";
import { chime, notificationsAvailable } from "../run-alerts.ts";
import { type SidebarEntry, useSidebarEntries } from "../sidebar-entries.tsx";
import { PluginPageIcon, pluginSection, usePluginPages } from "../plugin-pages.tsx";
import { PluginPanel } from "./plugin-panel.tsx";
import { SystemThemePreview, ThemePreview } from "./theme-preview.tsx";
import { openSignIn, signOut, useUser } from "./account.tsx";
import { CopyCommand } from "./parts.tsx";
import { AgentUsageInline } from "./agent-usage.tsx";
import { PROVIDER_ICONS } from "../providers/icons.ts";
import type { AgentLimit } from "@omg/protocol";
import { Providers } from "./providers.tsx";
import { McpConnections } from "./mcp-settings.tsx";
import { McpServer } from "./mcp-server-settings.tsx";
import { WebSearch } from "./search-settings.tsx";
import { FileHistoryAutoClear } from "./file-history.tsx";
import { TokenUsage } from "./usage.tsx";

export const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

/** One setting: what it is on the left, its control on the right (OhMyGame's SettingsRow), maybe after a mark. */
export function Row({ title, description, icon, compact = false, className = "", children }: { title: ReactNode; description?: ReactNode; icon?: ReactNode; compact?: boolean; className?: string; children?: ReactNode }) {
  return (
    <div className={`settings-row${compact ? " is-compact" : ""}${className ? ` ${className}` : ""}`}>
      {icon ? <span className="settings-row-icon">{icon}</span> : null}
      <div className="settings-row-text">
        <strong>{title}</strong>
        {description ? <span>{description}</span> : null}
      </div>
      {children ? <div className="settings-row-control">{children}</div> : null}
    </div>
  );
}

/** A card of rows, maybe titled (OhMyGame's SettingsGroup); `bare` has no card, for what lays itself out. */
export function Group({ title, description, actions, bare = false, label, children }: { title?: string; description?: ReactNode; actions?: ReactNode; bare?: boolean; label?: string; children: ReactNode }) {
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

/** A provider's or agent's logo in a settings row, as OhMyGame's settings-mark; its initial when there is none. */
export function SettingsMark({ id, name }: { id: string; name: string }) {
  const icon = PROVIDER_ICONS[id];
  return (
    <span className={`settings-mark${!icon ? " is-initial" : icon.tone === "monochrome" ? " is-monochrome" : " is-color"}`} aria-hidden="true">
      {icon ? <img src={icon.src} alt="" /> : name.charAt(0)}
    </span>
  );
}

export type SettingsSection = "general" | "appearance" | "agents" | "providers" | "search" | "mcp" | "mcpServer" | "network" | "account" | "computer" | "about";

export const SETTINGS_NAV: { heading?: () => string; items: { section: SettingsSection; icon: IconComponent }[] }[] = [
  { items: [{ section: "general", icon: SettingsMinimal }, { section: "appearance", icon: PaletteIcon }] },
  { heading: () => t("settings.nav.ai"), items: [{ section: "agents", icon: Cpu }, { section: "providers", icon: Key }, { section: "search", icon: Search }] },
  { heading: () => t("settings.nav.connections"), items: [{ section: "mcp", icon: Plug }, { section: "mcpServer", icon: Server }, { section: "network", icon: Routing }] },
  { heading: () => t("settings.nav.accountGroup"), items: [{ section: "account", icon: User }, { section: "computer", icon: Monitor }, { section: "about", icon: InfoCircle }] },
];
const SECTIONS = SETTINGS_NAV.flatMap((group) => group.items.map((item) => item.section));
export const isSettingsSection = (value: string | undefined): value is SettingsSection => SECTIONS.includes(value as SettingsSection);
/** A plugin's settings page as a section: `plugin:<name>:<page>` (pluginSection). */
export type PluginSection = `plugin:${string}:${string}`;
export const isPluginSection = (value: string | undefined): value is PluginSection => /^plugin:[^:]+:[^:]+$/.test(value ?? "");

/** The page Settings was opened from, for the way back. */
let before = "/";
export function rememberOutsideSettings(path: string): void {
  if (!path.startsWith("/settings")) before = path + location.search;
}

/** `section` absent: General, or on a phone the list of sections. */
export function Settings({ section }: { section?: SettingsSection | PluginSection }) {
  const { narrow } = useSidebarLayout();
  const shown = section ?? (narrow ? undefined : "general");
  // Plugins' settings pages, after the app's own sections.
  const pluginPages = usePluginPages("settings") ?? [];
  const pluginShown = pluginPages.find((page) => pluginSection(page) === shown);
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
            {pluginPages.length ? (
              <div className="settings-nav-group">
                <div className="settings-nav-heading">{t("settings.nav.plugins")}</div>
                {pluginPages.map((page) => {
                  const item = pluginSection(page);
                  return (
                    <a key={item} href={`/settings/${item}`} className={`settings-nav-item${shown === item ? " is-current" : ""}`} aria-current={shown === item ? "page" : undefined} onClick={(event) => follow(event, `/settings/${item}`)}>
                      <PluginPageIcon page={page} />
                      <span>{page.title}</span>
                    </a>
                  );
                })}
              </div>
            ) : null}
          </nav>
        </aside>
        {shown ? (
          <main className="settings-scroll">
            {/* On macOS, the page's top edge drags the window, as OhMyGame's. */}
            {macWindow() ? <div className="window-drag-region" aria-hidden="true" data-tauri-drag-region /> : null}
            <div className="settings-body">
              <header className="settings-head">
                {narrow ? (
                  <IconButton label={t("settings.title")} onClick={() => navigate("/settings")}>
                    <ChevronLeft size="md" />
                  </IconButton>
                ) : null}
                <h1>{isPluginSection(shown) ? (pluginShown?.title ?? "") : t(`settings.nav.${shown}`)}</h1>
              </header>
              {shown === "general" ? <General /> : null}
              {shown === "appearance" ? <Appearance /> : null}
              {shown === "agents" ? <Agents /> : null}
              {shown === "providers" ? <Providers /> : null}
              {shown === "search" ? <WebSearch /> : null}
              {shown === "mcp" ? <McpConnections /> : null}
              {shown === "mcpServer" ? <McpServer /> : null}
              {shown === "network" ? <Network /> : null}
              {shown === "account" ? <Account /> : null}
              {shown === "computer" ? <Computer /> : null}
              {shown === "about" ? <About /> : null}
              {isPluginSection(shown) ? (
                pluginShown ? (
                  <div className="plugin-settings-page">
                    <PluginPanel client={engine} plugin={pluginShown.plugin} page={pluginShown.id} />
                  </div>
                ) : (
                  <Empty title={t("plugins.pageMissing")} description={t("plugins.pageMissingHint", { plugin: shown.split(":")[1] ?? "" })} />
                )
              ) : null}
            </div>
          </main>
        ) : null}
      </div>
    </div>
  );
}

/** The settings `omg config` keeps: what they are set to here (not their defaults), and a way to change one. */
export function useConfig(): { value: (key: string) => string | undefined; change: (key: string, value: string) => Promise<void>; failed?: string } {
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
  const [opening, chooseOpening] = useState<OpenTo>(openTo);
  const [sending, chooseSending] = useState<SendKey>(sendKey);
  const [notifying, setNotifying] = useState(runNotifications);
  const [sounding, setSounding] = useState(runSound);
  const [permission, setPermission] = useState(() => (notificationsAvailable() ? Notification.permission : "denied"));
  const config = useConfig();
  const [platform, setPlatform] = useState<string>();
  useEffect(() => {
    void engine.run("status", {}).then(
      (status) => setPlatform((status.data as { platform?: string }).platform),
      () => {},
    );
  }, []);
  const languages: { value: LanguageChoice; label: string }[] = [
    { value: "system", label: t("account.system") },
    { value: "en", label: LANGUAGE_NAMES.en },
    { value: "zh-CN", label: LANGUAGE_NAMES["zh-CN"] },
  ];
  const folder = config.value("projects.folder");
  return (
    <>
      {config.failed ? <Alert tone="danger" title={config.failed} /> : null}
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
        <Row title={t("settings.general.openTo")} description={t("settings.general.browserHint")}>
          <Select
            size="sm"
            label={t("settings.general.openTo")}
            value={opening}
            options={[
              { value: "home", label: t("settings.general.openToHome") },
              { value: "last", label: t("settings.general.openToLast") },
            ]}
            onChange={(next) => {
              chooseOpening(next);
              setOpenTo(next);
            }}
          />
        </Row>
      </Group>
      <Group title={t("settings.general.conversation")}>
        <Row title={t("settings.general.sendKey")} description={sending === "enter" ? t("settings.general.sendEnterHint") : t("settings.general.sendModEnterHint", { mod: IS_MAC ? "⌘" : "Ctrl" })}>
          <SegmentedControl
            label={t("settings.general.sendKey")}
            value={sending}
            options={[
              { value: "enter", label: "Enter" },
              { value: "mod-enter", label: `${IS_MAC ? "⌘" : "Ctrl"} + Enter` },
            ]}
            onChange={(next) => {
              chooseSending(next);
              setSendKey(next);
            }}
          />
        </Row>
        <Row title={t("settings.general.autoChats")} description={t("settings.general.autoChatsHint")}>
          <Switch checked={config.value("chat.auto") === "on"} label={t("settings.general.autoChats")} onChange={(on) => void config.change("chat.auto", on ? "on" : "")} />
        </Row>
      </Group>
      <Group title={t("settings.general.projects")}>
        <Row title={t("settings.general.projectLocation")} description={folder ?? t("settings.general.projectLocationDefault")}>
          {isLocal() ? <TextControl label={t("settings.general.projectLocation")} placeholder="~/Games" value={folder} onChange={(next) => config.change("projects.folder", next)} /> : null}
        </Row>
        {platform === "darwin" ? (
          <Row title={t("settings.general.keepAwake")} description={t("settings.general.keepAwakeHint")}>
            <Switch checked={config.value("power.keepAwake") !== "off"} label={t("settings.general.keepAwake")} onChange={(on) => void config.change("power.keepAwake", on ? "" : "off")} />
          </Row>
        ) : null}
        <FileHistoryAutoClear />
      </Group>
      <Group title={t("settings.general.notifications")}>
        <Row title={t("settings.general.runNotifications")} description={!notificationsAvailable() ? t("settings.general.notificationsUnavailable") : permission === "denied" ? t("settings.general.notificationsBlocked") : t("settings.general.runNotificationsHint")}>
          <Switch
            checked={notifying && permission === "granted"}
            disabled={!notificationsAvailable() || permission === "denied"}
            label={t("settings.general.runNotifications")}
            onChange={async (on) => {
              setRunNotifications(on);
              setNotifying(on);
              if (on && Notification.permission === "default") setPermission(await Notification.requestPermission());
            }}
          />
        </Row>
        <Row title={t("settings.general.runSound")}>
          <Switch
            checked={sounding}
            label={t("settings.general.runSound")}
            onChange={(on) => {
              setRunSound(on);
              setSounding(on);
              // Heard once, so the person knows it (and the page may play it later).
              if (on) chime();
            }}
          />
        </Row>
      </Group>
    </>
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
  const [font, chooseFont] = useState<ChatFont>(chatFontChoice);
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
      <Group>
        <Row title={t("settings.chatFont")} description={<span className={`font-sample${font === "serif" ? " is-serif" : ""}`}>{t("settings.chatFontSample")}</span>}>
          <SegmentedControl
            label={t("settings.chatFont")}
            value={font}
            options={[
              { value: "sans", label: t("settings.fontDefault") },
              { value: "serif", label: t("settings.fontSerif") },
            ]}
            onChange={(next) => {
              chooseFont(next);
              setChatFont(next);
            }}
          />
        </Row>
      </Group>
      <SidebarOrder />
    </>
  );
}

/** The sidebar's entries: drag one, or Alt with an arrow key, to move it; the switch shows or hides it. */
function SidebarOrder() {
  const { entries, customized, save } = useSidebarEntries();
  const [draft, setDraft] = useState<SidebarEntry[]>();
  const [dragged, setDragged] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const shown = draft ?? entries;
  const local = isLocal();
  const keep = (next: SidebarEntry[] | undefined) => {
    setFailed(undefined);
    save(next).then(
      () => setDraft(undefined),
      (cause: unknown) => {
        setDraft(undefined);
        setFailed(failure(cause));
      },
    );
  };
  const moved = (list: SidebarEntry[], id: string, to: number) => {
    const entry = list.find((each) => each.id === id)!;
    const rest = list.filter((each) => each.id !== id);
    return [...rest.slice(0, to), entry, ...rest.slice(to)];
  };
  return (
    <>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      <Group
        title={t("settings.sidebar")}
        description={local ? t("settings.sidebarHint") : undefined}
        actions={
          customized && local ? (
            <Button size="sm" variant="ghost" onClick={() => keep(undefined)}>
              {t("settings.sidebarReset")}
            </Button>
          ) : undefined
        }
      >
        <div className="sidebar-order" role="list" aria-label={t("settings.sidebar")}>
          {shown.map((entry, index) => (
            <div
              key={entry.id}
              role="listitem"
              className={`settings-row sidebar-order-row${dragged === entry.id ? " is-dragged" : ""}`}
              draggable={local}
              tabIndex={local ? 0 : undefined}
              aria-label={local ? entry.label : undefined}
              aria-keyshortcuts={local ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = "move";
                setDragged(entry.id);
                setDraft(shown);
              }}
              onDragOver={(event) => {
                if (!dragged || dragged === entry.id) return;
                event.preventDefault();
                setDraft(moved(shown, dragged, index));
              }}
              onDrop={(event) => event.preventDefault()}
              onDragEnd={() => {
                setDragged(undefined);
                if (draft && draft.some((each, at) => each.id !== entries[at]?.id)) keep(draft);
                else setDraft(undefined);
              }}
              onKeyDown={(event) => {
                if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown") || event.target !== event.currentTarget) return;
                event.preventDefault();
                const to = index + (event.key === "ArrowUp" ? -1 : 1);
                if (to < 0 || to >= shown.length) return;
                const row = event.currentTarget;
                keep(moved(shown, entry.id, to));
                // The row keeps focus where it went.
                requestAnimationFrame(() => (row.parentElement?.children[to] as HTMLElement | undefined)?.focus());
              }}
            >
              <div className="settings-row-text sidebar-order-name">
                <span className="sidebar-order-icon" aria-hidden="true">
                  {entry.icon(false)}
                </span>
                <strong>{entry.label}</strong>
              </div>
              <div className="settings-row-control">
                <Switch
                  checked={!entry.hidden}
                  disabled={!local}
                  label={t("settings.sidebarShow", { name: entry.label })}
                  onChange={(on) => keep(shown.map((each) => (each.id === entry.id ? { ...each, hidden: !on } : each)))}
                />
              </div>
            </div>
          ))}
        </div>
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
            <strong>OhMyGame</strong>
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

/** `omg account usage`: the cloud's `/api/usage`, in dollars. */
export interface Usage {
  summary: { total_spend: number; available_balance: number; total_requests: number };
  logs: { id: number | string; created_at: string; model: string; prompt_tokens: number; completion_tokens: number; amount: number }[];
  topUp: string;
}

/** Dollars as people read them: cents, and a little more for the small amounts one request costs. */
export const money = (amount: number) => `$${amount !== 0 && Math.abs(amount) < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`;

/** The account's credits: what's left, what the last 30 days spent, the latest requests; adding more is on the web. */
function Credits() {
  const [usage, setUsage] = useState<Usage>();
  const [failed, setFailed] = useState<string>();
  useEffect(() => {
    let live = true;
    engine.run("account_usage", {}).then(
      (result) => live && setUsage(result.data as Usage),
      (cause: unknown) => live && setFailed(failure(cause)),
    );
    return () => {
      live = false;
    };
  }, []);
  const count = usage?.summary.total_requests ?? 0;
  const tokens = (value: number) => value.toLocaleString(language());
  return (
    <Group
      title={t("settings.credits")}
      actions={
        <a className="ui-button ui-button-secondary ui-button-sm" href={usage?.topUp ?? "https://account.ohmygame.ai"} target="_blank" rel="noreferrer">
          {t("settings.addCredits")}
        </a>
      }
    >
      {failed ? <Row title={t("settings.creditsFailed")} description={failed} /> : null}
      {usage ? (
        <>
          <Row title={t("settings.balance")}>
            <span className="settings-credits-amount is-balance">{money(usage.summary.available_balance)}</span>
          </Row>
          <Row title={t("settings.spent")} description={count === 1 ? t("settings.oneRequest") : t("settings.requests", { count })}>
            <span className="settings-credits-amount">{money(usage.summary.total_spend)}</span>
          </Row>
          {usage.logs.slice(0, 5).map((log) => (
            <Row key={log.id} title={log.model} description={[ago(log.created_at), t("settings.tokensInOut", { input: tokens(log.prompt_tokens), output: tokens(log.completion_tokens) })].join(" · ")}>
              <span className="settings-credits-amount">{money(log.amount)}</span>
            </Row>
          ))}
        </>
      ) : null}
    </Group>
  );
}

/** Who is signed in, their credits, and the games they've shared, as OhMyGame's account page lists them. */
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
      {user ? <Credits /> : null}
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
      <TokenUsage />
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
  install?: { command: string; url: string; signIn: string };
  /** What it needs before its own models answer: its program signed in, or (Pi) a language model's key. */
  needs?: "signIn" | "key";
}

/** "2.1.337 (Claude Code)" or "codex-cli 0.172.0" as OhMyGame shows them: v2.1.337. */
const shortVersion = (version?: string) => {
  const number = version?.match(/\d+(?:\.\d+)+/)?.[0];
  return number ? `v${number}` : version;
};

/** The coding agents chats use (`omg chat agents`): which are here, their versions, and the one new chats start with. */
function Agents() {
  const [agents, setAgents] = useState<AgentRow[]>();
  const [failed, setFailed] = useState<string>();
  /** Claude Code's and Codex's subscription windows (`omg chat limits`), by agent; shown once known. */
  const [limits, setLimits] = useState<Record<string, AgentLimit[]>>({});
  const load = useCallback(async () => {
    try {
      setAgents(((await engine.run("agents", {})).data as { agents: AgentRow[] }).agents);
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
    engine.run("chat_limits", {}).then(
      (result) => setLimits(Object.fromEntries((result.data as { agents: { agent: string; limits: AgentLimit[] }[] }).agents.map((each) => [each.agent, each.limits]))),
      () => {},
    );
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
  const here = agents?.filter((agent) => agent.installed) ?? [];
  const more = agents?.filter((agent) => !agent.installed) ?? [];
  // As OhMyGame's: each agent's mark, name and state, the default marked; what it still needs under its name. The
  // ones to add after: how to install each, and where other agents come from.
  return (
    <>
    <Group
      title={t("settings.agentsHere")}
      actions={
        <IconButton size="sm" label={t("settings.agentsRescan")} onClick={() => void load()}>
          <RefreshCw size="sm" />
        </IconButton>
      }
    >
      {failed ? <Row title={failed} /> : null}
      {here.map((agent) => (
        <Row
          key={agent.name}
          className="settings-agent-row"
          icon={<SettingsMark id={agent.name} name={agent.title} />}
          title={
            <>
              {agent.title}
              {agent.default ? <Badge tone="outline">{t("settings.agentDefault")}</Badge> : null}
            </>
          }
          description={
            <>
              {[t("settings.agentInstalled"), shortVersion(agent.version), agent.needs === "signIn" ? t("settings.agentSignedOut") : agent.needs === "key" ? t("settings.agentNoKey") : undefined].filter(Boolean).join(" · ")}
              {agent.needs === "signIn" && agent.install ? <CopyCommand command={agent.install.signIn} /> : null}
            </>
          }
        >
          {limits[agent.name]?.length ? <AgentUsageInline limits={limits[agent.name]!} agent={agent.name} compact /> : null}
          {!agent.default ? (
            <Button size="sm" onClick={() => void choose(agent.name)}>
              {t("settings.agentUse")}
            </Button>
          ) : null}
        </Row>
      ))}
    </Group>
    {agents ? (
      <Group title={t("settings.agentsMore")} description={t("settings.agentsMoreHint")}>
        {more.map((agent) => (
          <Row
            key={agent.name}
            className="settings-agent-row"
            icon={<SettingsMark id={agent.name} name={agent.title} />}
            title={agent.title}
            description={
              <>
                {agent.install ? (
                  <a className="settings-agent-guide" href={agent.install.url} target="_blank" rel="noreferrer">
                    {t("chat.installGuide")}
                    <ExternalLink size="sm" />
                  </a>
                ) : (
                  t("settings.agentMissing")
                )}
                {agent.install ? <CopyCommand command={agent.install.command} /> : null}
              </>
            }
          />
        ))}
        <Row title={t("settings.agentsOther")} description={t("settings.agentsOtherHint")}>
          <Button size="sm" onClick={() => navigate("/plugins")}>
            {t("settings.agentsOtherOpen")}
          </Button>
        </Row>
      </Group>
    ) : null}
    <AgentInstructions />
    </>
  );
}

/** At most this many characters, as the engine's chat.instructions check. */
const INSTRUCTIONS_MAX = 4000;

/** Settings › Agents: the person's own instructions, which every chat's agent gets after OhMyGame's (`chat.instructions`). */
function AgentInstructions() {
  const config = useConfig();
  const saved = config.value("chat.instructions") ?? "";
  const [draft, setDraft] = useState<string>();
  const [done, setDone] = useState(false);
  const [saving, setSaving] = useState(false);
  const text = draft ?? saved;
  const length = text.trim().length;
  const changed = text.trim() !== saved.trim();
  const save = async () => {
    setSaving(true);
    await config.change("chat.instructions", text.trim());
    setSaving(false);
    setDraft(undefined);
    setDone(true);
  };
  return (
    <Group title={t("settings.instructions")} description={t("settings.instructionsHint")} bare>
      <div className="agent-instructions-editor">
        {config.failed ? <Alert tone="danger" title={config.failed} /> : null}
        <Textarea
          value={text}
          rows={6}
          disabled={saving}
          placeholder={t("settings.instructionsPlaceholder")}
          aria-label={t("settings.instructions")}
          onChange={(event) => {
            setDraft(event.target.value);
            setDone(false);
          }}
        />
        <div className="agent-instructions-actions">
          <span className={`agent-instructions-count${length > INSTRUCTIONS_MAX ? " is-over" : ""}`}>{t("settings.instructionsCount", { count: length, max: INSTRUCTIONS_MAX })}</span>
          {done && !changed ? (
            <span className="agent-instructions-saved" role="status">
              {t("settings.instructionsSaved")}
            </span>
          ) : null}
          <Button size="sm" variant="primary" disabled={!changed || length > INSTRUCTIONS_MAX || saving} onClick={() => void save()}>
            {t("common.save")}
          </Button>
        </div>
      </div>
    </Group>
  );
}

/** This computer: `omg doctor`'s checks, one row each, and its diagnostics zip. */
function Computer() {
  const local = isLocal();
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
      <AppImportGroup />
    </>
  );
}

/** Bringing the OhMyGame app's games and settings over again (app-import.tsx). */
function AppImportGroup() {
  const { plan, check } = useAppImport();
  const [open, setOpen] = useState(false);
  return (
    <Group label={t("appImport.row")}>
      <Row title={t("appImport.row")} description={plan?.count ? t("appImport.rowSome", { count: plan.count }) : t("appImport.rowNone")}>
        <Button size="sm" disabled={!plan?.count} onClick={() => setOpen(true)}>
          {t("appImport.rowButton")}
        </Button>
      </Row>
      {plan ? <AppImportDialog plan={plan} open={open} onClose={() => setOpen(false)} onDone={check} /> : null}
    </Group>
  );
}

/** A key in a row: set or not; a new one typed here goes to the engine and isn't shown again. */
export function KeyControl({ plugin, name, set, local, onChanged }: { plugin: string; name: string; set: boolean; local: boolean; onChanged: () => Promise<void> }) {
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
export function TextControl({ label, placeholder, value, prefill = true, secret = false, onChange }: { label: string; placeholder: string; value?: string; prefill?: boolean; secret?: boolean; onChange: (next: string) => Promise<void> }) {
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
      <Input size="sm" aria-label={label} type={secret ? "password" : undefined} autoComplete={secret ? "off" : undefined} value={typed} onChange={(event) => setTyped(event.target.value)} placeholder={placeholder} spellCheck={false} autoFocus />
      <Button size="sm" type="submit" disabled={!typed.trim()}>
        {t("plugins.save")}
      </Button>
      <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
        {t("common.cancel")}
      </Button>
    </form>
  );
}
