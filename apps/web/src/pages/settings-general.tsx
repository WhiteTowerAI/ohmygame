// Settings' General, Appearance, Network and About sections (settings.tsx holds the page and its rows).

import { type ReactNode, useEffect, useState } from "react";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { engine, isLocal } from "../engine.ts";
import { type AppearanceChoice, appearanceChoice, type ChatFont, chatFontChoice, type Palette, paletteChoice, setAppearance, setChatFont, setPalette } from "../appearance.ts";
import { LANGUAGE_NAMES, type LanguageChoice, languageChoice, setLanguage, t } from "../i18n.ts";
import { Alert, Button, SegmentedControl, Select, Switch } from "../ui/index.ts";
import { IS_MAC, type OpenTo, openTo, runNotifications, runSound, type SendKey, sendKey, setOpenTo, setRunNotifications, setRunSound, setSendKey } from "../preferences.ts";
import { chime, notificationsAvailable } from "../run-alerts.ts";
import { type SidebarEntry, useSidebarEntries } from "../sidebar-entries.tsx";
import { SystemThemePreview, ThemePreview } from "./theme-preview.tsx";
import { FileHistoryAutoClear } from "./file-history.tsx";
import { useConfig, Group, Row, TextControl, failure } from "./settings.tsx";
import { downloadUpdate, installUpdate, retryUpdate, useUpdate } from "../update.tsx";

export function General() {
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

export function Appearance() {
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

export function Network() {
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

export function About() {
  const [version, setVersion] = useState<string>();
  const update = useUpdate();
  useEffect(() => {
    void engine.run("status", {}).then(
      (status) => setVersion((status.data as { engineVersion?: string }).engineVersion),
      () => {},
    );
  }, []);
  // The engine looks for a newer version once a day; the page only shows what it found.
  const description =
    update.state === "available"
      ? t("settings.updateAvailable", { latest: update.version, version: version ?? "" })
      : update.state === "ready"
        ? t("update.ready", { version: update.version })
        : update.state === "downloading"
          ? `${t("update.downloading")} · ${update.percent}%`
          : update.state === "installing"
            ? (update.message ?? t("update.installing"))
            : update.state === "error"
              ? `${t("update.failed")}: ${update.message}`
              : t("settings.newest");
  const action =
    update.state === "available"
      ? { label: t("update.update"), run: downloadUpdate }
      : update.state === "ready"
        ? { label: t("update.restart"), run: installUpdate }
        : update.state === "error"
          ? { label: t("update.retry"), run: retryUpdate }
          : undefined;
  return (
    <>
      <Group label={t("settings.nav.about")}>
        <div className="settings-identity">
          <span className="settings-about-logo">
            <BrandLogo size={44} />
          </span>
          <div className="settings-identity-text">
            <strong>OhMyGame</strong>
            {version ? <span className="settings-mono">v{version}</span> : null}
          </div>
        </div>
      </Group>
      {version ? (
        <Group>
          <Row title={t("settings.updates")} description={description}>
            {action && isLocal() ? (
              <Button size="sm" variant={update.state === "error" ? "secondary" : "primary"} onClick={action.run}>
                {action.label}
              </Button>
            ) : null}
          </Row>
        </Group>
      ) : null}
    </>
  );
}
