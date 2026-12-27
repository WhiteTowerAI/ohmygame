// Shared settings rows, config hook, provider/agent marks, and navigation metadata kept outside settings.tsx so
// lightweight callers (app.tsx, command-menu.tsx, home.tsx, project-menu.tsx) do not pull the Settings route chunk.
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { engine, onNewEvents } from "../engine.ts";
import { t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { Chart, Cpu, InfoCircle, Key, Palette as PaletteIcon, Pencil, Plug, Routing, Search, Server, SettingsMinimal, Trash2, User, type IconComponent } from "../icons.ts";
import { keep, kept } from "../kept.ts";
import { PluginTile } from "../plugin-tile.tsx";
import { PROVIDER_ICONS, vendorOf } from "../providers/icons.ts";
import { Button, IconButton, Input, Skeleton, Tooltip } from "../ui/index.ts";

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

/** A provider's or agent's logo in a settings row, as OhMyGame's settings-mark; falls back to its plugin icon or initial. */
export function SettingsMark({ id, name, icon: customIcon, plugin, size = "md" }: { id: string; name: string; icon?: string; plugin?: string; size?: "md" | "lg" }) {
  if (id === "pi" || id === "ohmygame") {
    return (
      <span className="settings-mark is-color" aria-hidden="true">
        <BrandLogo size={24} />
      </span>
    );
  }
  const icon = PROVIDER_ICONS[vendorOf(id)];
  if (!icon && customIcon) {
    return <PluginTile slug={plugin ?? id} name={name} icon={customIcon} size={size} />;
  }
  return (
    <span className={`settings-mark${!icon ? " is-initial" : ` is-${icon.tone}`}`} aria-hidden="true">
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
export function settingsReturnPath(): string {
  return before;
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
                if (event.key === "Escape" && canCancel && !isComposing(event)) {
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
