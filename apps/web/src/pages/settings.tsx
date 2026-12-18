// Settings (/settings/<section>), as OhMyGame's (settings-page.tsx, settings-sections.ts): a page of its own, its
// sections in the side column under the way back, one section at a time. This app has fewer settings than the old one, so fewer sections:
// General (the language, where the app opens, the send key and a run's notification and sound, kept in the browser;
// where new projects go and keeping a Mac awake, `projects.folder` and `power.keepAwake`), Appearance (theme and
// palette, OhMyGame's tiles; the chat's font), Agents (which chats use), Providers (the default model for each kind of
// media, `gen.<media>`, Codex Image's switch, and the providers' keys, as on their plugin page), Network (the proxy), Account (who is signed
// in and their credits; the games they shared are on their community page), Usage (what agents used), This computer (`omg doctor`, the diagnostics
// zip) and About (the version and a newer one, when the engine found
// one). The rest of `omg config` (sign-in and cloud addresses) is for development and stays on the command line. On a
// paired phone, keys and folders only show: neither belongs on the network; there the section list is a page of its
// own, and a section opens from it.

import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { navigate } from "../app.tsx";
import { engine, onNewEvents } from "../engine.ts";
import { framelessWindow } from "../appearance.ts";
import { t } from "../i18n.ts";
import { follow, useSidebarLayout } from "../shell.tsx";
import { ArrowLeft, Chart, ChevronLeft, Cpu, InfoCircle, Key, Palette as PaletteIcon, Pencil, Plug, Routing, Search, Server, SettingsMinimal, Trash2, User, type IconComponent } from "../icons.ts";
import { Button, Empty, IconButton, Input, Skeleton, Tooltip } from "../ui/index.ts";
import { keep, kept } from "../kept.ts";
import { PluginPageIcon, pluginSection, usePluginPages } from "../plugin-pages.tsx";
import { PluginPanel } from "./plugin-panel.tsx";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { PROVIDER_ICONS, vendorOf } from "../providers/icons.ts";
import { Providers } from "./providers.tsx";
import { McpConnections } from "./mcp-settings.tsx";
import { McpServer } from "./mcp-server-settings.tsx";
import { WebSearch } from "./search-settings.tsx";
import { General, Appearance, Network, About } from "./settings-general.tsx";
import { Agents } from "./settings-agents.tsx";
import { Account } from "./settings-account.tsx";
import { TokenUsage } from "./usage.tsx";

export const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

/** One setting: what it is on the left, its control on the right (OhMyGame's SettingsRow), maybe after a mark; `onClick` opens a page. */
export function Row({ title, description, icon, compact = false, className = "", onClick, children }: { title: ReactNode; description?: ReactNode; icon?: ReactNode; compact?: boolean; className?: string; onClick?: () => void; children?: ReactNode }) {
  return (
    <div className={`settings-row${compact ? " is-compact" : ""}${onClick ? " is-link" : ""}${className ? ` ${className}` : ""}`} onClick={onClick}>
      {icon ? <span className="settings-row-icon">{icon}</span> : null}
      <div className="settings-row-text">
        <strong>{title}</strong>
        {description ? <span>{description}</span> : null}
      </div>
      {children ? <div className="settings-row-control" onClick={onClick ? (event) => event.stopPropagation() : undefined}>{children}</div> : null}
    </div>
  );
}

/** A card of rows, maybe titled (OhMyGame's SettingsGroup); `bare` has no card, for what lays itself out. */
export function Group({ title, description, actions, footer, bare = false, label, children }: { title?: string; description?: ReactNode; actions?: ReactNode; footer?: ReactNode; bare?: boolean; label?: string; children: ReactNode }) {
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
      {footer ? <div className="settings-group-footer">{footer}</div> : null}
    </section>
  );
}

/** A provider's or agent's logo in a settings row, as OhMyGame's settings-mark; its initial when there is none. */
export function SettingsMark({ id, name }: { id: string; name: string }) {
  if (id === "pi" || id === "ohmygame") {
    return (
      <span className="settings-mark is-color" aria-hidden="true">
        <BrandLogo size={24} />
      </span>
    );
  }
  const icon = PROVIDER_ICONS[vendorOf(id)];
  return (
    <span className={`settings-mark${!icon ? " is-initial" : icon.tone === "monochrome" ? " is-monochrome" : " is-color"}`} aria-hidden="true">
      {icon ? <img src={icon.src} alt="" /> : name.charAt(0)}
    </span>
  );
}

export type SettingsSection = "general" | "appearance" | "agents" | "providers" | "search" | "mcp" | "mcpServer" | "network" | "account" | "usage" | "about";

export const SETTINGS_NAV: { heading?: () => string; items: { section: SettingsSection; icon: IconComponent }[] }[] = [
  { items: [{ section: "general", icon: SettingsMinimal }, { section: "appearance", icon: PaletteIcon }] },
  { heading: () => t("settings.nav.ai"), items: [{ section: "agents", icon: Cpu }, { section: "providers", icon: Key }, { section: "search", icon: Search }] },
  { heading: () => t("settings.nav.connections"), items: [{ section: "mcp", icon: Plug }, { section: "mcpServer", icon: Server }, { section: "network", icon: Routing }] },
  { heading: () => t("settings.nav.accountGroup"), items: [{ section: "account", icon: User }, { section: "usage", icon: Chart }, { section: "about", icon: InfoCircle }] },
];
const SECTIONS = SETTINGS_NAV.flatMap((group) => group.items.map((item) => item.section));
export const isSettingsSection = (value: string | undefined): value is SettingsSection => SECTIONS.includes(value as SettingsSection);
/** A plugin's settings page as a section: `plugin:<name>:<page>` (pluginSection). */
export type PluginSection = `plugin:${string}:${string}`;
export const isPluginSection = (value: string | undefined): value is PluginSection => /^plugin:[^:]+:[^:]+$/.test(value ?? "");

/** The page Settings was opened from, for the way back. */
let before = "/";
export function rememberOutsideSettings(path: string): void {
  if (!path.startsWith("/settings") && path !== "/welcome") before = path + location.search;
}

/** `section` absent: General, or on a phone the list of sections. */
export function Settings({ section, detail }: { section?: SettingsSection | PluginSection; detail?: string }) {
  const { narrow } = useSidebarLayout();
  const shown = section ?? (narrow ? undefined : "general");
  // Plugins' settings pages, after the app's own sections.
  const pluginPages = usePluginPages("settings") ?? [];
  const pluginShown = pluginPages.find((page) => pluginSection(page) === shown);
  return (
    <div className="page-frame is-bare">
      {/* In the desktop shell, the page's top edge drags the window across both section and narrow list views. */}
      {framelessWindow() ? <div className="window-drag-region" aria-hidden="true" data-tauri-drag-region /> : null}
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
            <div className="settings-body">
{/* A page one step in has its own head, with the way back. */}
              {detail ? null : (
              <header className="settings-head">
                {narrow ? (
                  <IconButton label={t("settings.title")} onClick={() => navigate("/settings")}>
                    <ChevronLeft size="md" />
                  </IconButton>
                ) : null}
                <h1>{isPluginSection(shown) ? (pluginShown?.title ?? "") : t(`settings.nav.${shown}`)}</h1>
              </header>
              )}
              {shown === "general" ? <General /> : null}
              {shown === "appearance" ? <Appearance /> : null}
              {shown === "agents" ? <Agents detail={detail} /> : null}
              {shown === "providers" ? <Providers detail={detail} /> : null}
              {shown === "search" ? <WebSearch /> : null}
              {shown === "mcp" ? <McpConnections /> : null}
              {shown === "mcpServer" ? <McpServer /> : null}
              {shown === "network" ? <Network /> : null}
              {shown === "account" ? <Account /> : null}
              {shown === "usage" ? <TokenUsage /> : null}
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

type ConfigSetting = { key: string; value?: string; from: string; fallback?: string };

/** The settings `omg config` keeps: what they are set to here (not their defaults), and a way to change one. */
export function useConfig(): { loaded: boolean; value: (key: string) => string | undefined; fallback: (key: string) => string | undefined; change: (key: string, value: string) => Promise<boolean>; failed?: string } {
  const [settings, setSettings] = useState<ConfigSetting[] | undefined>(() => kept<ConfigSetting[]>("config"));
  const [failed, setFailed] = useState<string>();
  const load = useCallback(async () => {
    try {
      const next = ((await engine.run("config_list", {})).data as { settings: ConfigSetting[] }).settings;
      setSettings(keep("config", next));
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, []);
  useEffect(() => {
    void load();
    return onNewEvents((event) => {
      if (event.type === "config.changed") void load();
    });
  }, [load]);
  const list = settings ?? [];
  return {
    loaded: settings !== undefined,
    value: (key) => list.find((setting) => setting.key === key && setting.from !== "default")?.value,
    fallback: (key) => list.find((setting) => setting.key === key)?.fallback,
    change: async (key, value) => {
      try {
        if (value) await engine.run("config_set", { key, value }, { yes: true });
        else await engine.run("config_unset", { key }, { yes: true });
        await load();
        return true;
      } catch (cause) {
        setFailed(failure(cause));
        return false;
      }
    },
    ...(failed ? { failed } : {}),
  };
}

export interface EditableRowProps {
  title: ReactNode;
  description?: ReactNode;
  label?: string;
  value?: string;
  defaultValue?: string;
  emptyLabel?: string;
  secret?: boolean;
  set?: boolean;
  defaultOpen?: boolean;
  editable?: boolean;
  loading?: boolean;
  placeholder: string;
  prefill?: boolean;
  mono?: boolean;
  onSave: (next: string) => Promise<void | boolean>;
}

/**
 * A setting read in its row (masked key, path or address) and edited in a full-width strip underneath, so long keys and
 * URLs fit comfortably and every editable row across Settings shares one rhythm. `onSave("")` clears it.
 */
export function EditableRow({
  title,
  description,
  label,
  value,
  defaultValue,
  emptyLabel,
  secret = false,
  set = false,
  defaultOpen = false,
  editable = true,
  loading = false,
  placeholder,
  prefill,
  mono = true,
  onSave,
}: EditableRowProps) {
  const [editing, setEditing] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const hasValue = secret ? Boolean(set) : Boolean(value);
  const locked = busy || loading;
  const autoOpen = Boolean(defaultOpen && editable && !locked && !hasValue);
  const open = Boolean(editable && (editing || autoOpen));
  const canCancel = editing && !autoOpen;
  const inputLabel = label ?? (typeof title === "string" ? title : placeholder);
  const shouldPrefill = prefill ?? !secret;

  const startEdit = () => {
    setTyped(shouldPrefill ? (value ?? "") : "");
    setFailed(undefined);
    setEditing(true);
  };
  const cancel = () => {
    setEditing(false);
    setTyped("");
    setFailed(undefined);
  };
  const save = async (next: string) => {
    setBusy(true);
    setFailed(undefined);
    try {
      const saved = await onSave(next);
      if (saved !== false) {
        setTyped("");
        setEditing(false);
      }
    } catch (cause) {
      setFailed(failure(cause));
    }
    setBusy(false);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const next = typed.trim();
    if (!next) return;
    if (!secret && value !== undefined && next === value) return;
    void save(next);
  };

  const shown = secret ? undefined : (value ?? defaultValue ?? emptyLabel);

  return (
    <div className={`settings-row is-editable${open ? " is-editing" : ""}`}>
      <div className="settings-row-text">
        <strong>{title}</strong>
        {description ? <span>{description}</span> : null}
      </div>
      {!open ? (
        <div className="settings-row-control">
          {secret ? (
            hasValue ? (
              <span className="settings-key-state is-masked" aria-label={t("plugins.keySet")}>
                ••••••••
              </span>
            ) : !editable || emptyLabel ? (
              <span className="settings-key-state" aria-label={t("plugins.keyNotSet")}>
                {emptyLabel ?? t("plugins.keyNotSet")}
              </span>
            ) : null
          ) : shown ? (
            <Tooltip content={shown}>
              <span className={`settings-folder-path${value ? "" : " is-muted"}${mono ? "" : " is-sans"}`}>{shown}</span>
            </Tooltip>
          ) : loading ? (
            <Skeleton width={120} height={14} />
          ) : null}
          {editable ? (
            <>
              <IconButton size="sm" label={hasValue ? t("settings.change") : t("settings.set")} disabled={locked} onClick={startEdit}>
                <Pencil size="sm" />
              </IconButton>
              {hasValue ? (
                <IconButton size="sm" label={t("plugins.clearKey")} disabled={locked} onClick={() => void save("")}>
                  <Trash2 size="sm" />
                </IconButton>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
      {open ? (
        <form className="settings-row-editor" onSubmit={submit}>
          <div className="settings-row-editor-bar">
            <Input
              size="md"
              type={secret ? "password" : undefined}
              aria-label={inputLabel}
              aria-invalid={failed ? true : undefined}
              value={typed}
              onChange={(event) => {
                setTyped(event.target.value);
                if (failed) setFailed(undefined);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape" && canCancel) {
                  event.preventDefault();
                  cancel();
                }
              }}
              placeholder={placeholder}
              autoComplete={secret ? "off" : undefined}
              spellCheck={false}
              disabled={busy}
              autoFocus={editing}
            />
            {canCancel ? (
              <Button size="md" variant="ghost" disabled={busy} onClick={cancel}>
                {t("common.cancel")}
              </Button>
            ) : null}
            <Button size="md" variant="primary" type="submit" disabled={busy || !typed.trim() || (!secret && value !== undefined && typed.trim() === value)}>
              {t("plugins.save")}
            </Button>
          </div>
          {failed ? (
            <p className="settings-row-editor-error" role="alert">
              {failed}
            </p>
          ) : null}
        </form>
      ) : failed ? (
        <p className="settings-row-editor-error" role="alert">
          {failed}
        </p>
      ) : null}
    </div>
  );
}
