// Settings' General, Appearance, Network and About sections (settings.tsx holds the page and its rows).

import { type PointerEvent as ReactPointerEvent, type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { compareVersion, isReleaseVersion, type ReleaseNoteEntry, type ReleaseNotesResult, type TelemetryStatus } from "@omg/protocol";
import { navigate } from "../app.tsx";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { ExternalLink, Globe2, GripVertical, MessageCircle } from "../icons.ts";
import { engine, isLocal, useCanManageHost } from "../engine.ts";
import {
  APP_ICONS,
  appIconChoice,
  appearanceChoice,
  chatFontChoice,
  inShell,
  macWindow,
  onSystemAppearance,
  paletteChoice,
  pickDesktopFolder,
  setAppIcon,
  setAppearance,
  setChatFont,
  setPalette,
  setZoom,
  systemAppearance,
  ZOOMS,
  zoomChoice,
} from "../appearance.ts";
import { LANGUAGE_NAMES, type LanguageChoice, language, languageChoice, setLanguage, t } from "../i18n.ts";
import { Markdown } from "../markdown.tsx";
import { cleanTypedPath } from "../paths.ts";
import { noteExternalStarVisit, STAR_REPO_URL } from "../star-prompt.ts";
import { HighlightList } from "../whats-new.tsx";
import { Alert, Button, Collapsible, Input, SegmentedControl, Select, Skeleton, Switch, Tooltip } from "../ui/index.ts";
import { IS_MAC, openTo, runNotifications, runSound, sendKey, setOpenTo, setRunNotifications, setRunSound, setSendKey } from "../preferences.ts";
import {
  chime,
  ensureShellNotifications,
  type NativeNotificationPermission,
  notificationsAvailable,
  openNativeNotificationSettings,
  queryNativeNotificationPermission,
  requestNativeNotificationPermission,
  usesNativeNotifications,
} from "../run-alerts.ts";
import { useChoiceValue } from "../choices.ts";
import { type SidebarEntry, useSidebarEntries } from "../sidebar-entries.tsx";
import { SystemThemePreview, ThemePreview } from "./theme-preview.tsx";
import { OnboardingPup } from "./onboarding-pup.tsx";
import { FileHistoryAutoClear } from "./file-history.tsx";
import { EditableRow, useConfig, Group, Row, failure } from "./settings-shared.tsx";
import { checkUpdate, downloadUpdate, installUpdate, retryUpdate, useUpdate, useUpdateCheck } from "../update.tsx";
import { GitHubIcon } from "./account.tsx";
import { Diagnostics } from "./settings-agents.tsx";

export function General() {
  const language = useChoiceValue(languageChoice);
  const opening = useChoiceValue(openTo);
  const sending = useChoiceValue(sendKey);
  const notifying = useChoiceValue(runNotifications);
  const sounding = useChoiceValue(runSound);
  const nativeNotify = usesNativeNotifications();
  const webNotify = notificationsAvailable();
  const desktop = inShell();
  const [permission, setPermission] = useState<NativeNotificationPermission>(() => (nativeNotify ? "default" : webNotify ? Notification.permission : "unsupported"));
  const config = useConfig();
  const [platform, setPlatform] = useState<string | undefined>(() => (isLocal() ? (IS_MAC ? "darwin" : /Win/i.test(navigator.platform) ? "win32" : undefined) : undefined));
  useEffect(() => {
    if (!nativeNotify && !webNotify) return;
    let active = true;
    const refresh = () => {
      if (nativeNotify) {
        void queryNativeNotificationPermission().then((next) => {
          if (active) setPermission(next);
        });
      } else {
        setPermission(Notification.permission);
      }
    };
    refresh();
    const onVisibility = () => {
      if (document.visibilityState === "visible") refresh();
    };
    addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [nativeNotify, webNotify]);
  useEffect(() => {
    if (!webNotify || !notifying || permission !== "default") return;
    let active = true;
    void ensureShellNotifications().then((next) => {
      if (active) setPermission(next);
    });
    return () => {
      active = false;
    };
  }, [webNotify, notifying, permission]);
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
  const currentFolder = folder ?? config.fallback("projects.folder");
  const local = useCanManageHost();
  const [pickingFolder, setPickingFolder] = useState(false);
  const [pickerError, setPickerError] = useState<string>();
  const [pickerUnavailable, setPickerUnavailable] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const pickFolder = async () => {
    if (pickingFolder) return;
    setPickingFolder(true);
    setPickerError(undefined);
    let chosen: string | null;
    try {
      chosen = await pickDesktopFolder(currentFolder);
    } catch (cause) {
      if (mounted.current) {
        setPickerError(failure(cause));
        // Fall back to manual text entry if the OS picker failed (e.g. missing zenity).
        setPickerUnavailable(true);
      }
      return;
    } finally {
      if (mounted.current) setPickingFolder(false);
    }
    if (mounted.current && chosen) await config.change("projects.folder", chosen);
  };
  return (
    <>
      {config.failed ? <Alert tone="danger" title={config.failed} /> : null}
      {pickerError ? <Alert tone="danger" title={pickerError} /> : null}
      <Group>
        <Row title={t("account.language")} compact>
          <Select
            size="sm"
            label={t("account.language")}
            value={language}
            options={languages}
            onChange={setLanguage}
          />
        </Row>
        <Row title={t("settings.general.openTo")} compact={local} description={!local ? t("settings.general.browserHint") : undefined}>
          <Select
            size="sm"
            label={t("settings.general.openTo")}
            value={opening}
            options={[
              { value: "home", label: t("settings.general.openToHome") },
              { value: "last", label: t("settings.general.openToLast") },
            ]}
            onChange={setOpenTo}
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
            onChange={setSendKey}
          />
        </Row>
      </Group>
      <Group title={t("settings.general.projects")}>
        {local && desktop && !pickerUnavailable ? (
          <Row title={t("settings.general.projectLocation")}>
            {currentFolder ? (
              <Tooltip content={currentFolder}>
                <span className="settings-folder-path">{currentFolder}</span>
              </Tooltip>
            ) : !config.loaded ? (
              <Skeleton width={120} height={14} />
            ) : null}
            {folder ? (
              <Button size="sm" variant="ghost" disabled={pickingFolder} onClick={() => void config.change("projects.folder", "")}>
                {t("settings.general.projectLocationReset")}
              </Button>
            ) : null}
            <Button size="sm" disabled={pickingFolder || !config.loaded} onClick={() => void pickFolder()}>
              {t("settings.change")}
            </Button>
          </Row>
        ) : (
          <EditableRow
            title={t("settings.general.projectLocation")}
            value={folder}
            defaultValue={currentFolder}
            editable={local}
            loading={!config.loaded}
            placeholder={currentFolder ?? ""}
            onSave={(next) => {
              setPickerError(undefined);
              return config.change("projects.folder", next ? cleanTypedPath(next) : "");
            }}
          />
        )}
        <FileHistoryAutoClear />
      </Group>
      {local ? (
        <Group title={t("settings.general.system")}>
          {platform === "darwin" || platform === "win32" ? (
            <Row title={t("settings.general.keepAwake")} description={t("settings.general.keepAwakeHint")}>
              <Switch checked={config.value("power.keepAwake") !== "off"} label={t("settings.general.keepAwake")} onChange={(on) => void config.change("power.keepAwake", on ? "" : "off")} />
            </Row>
          ) : null}
          <Row title={t("settings.general.autoUpdate")} description={t("settings.general.autoUpdateHint")}>
            <Switch checked={config.value("update.auto") !== "off"} label={t("settings.general.autoUpdate")} onChange={(on) => void config.change("update.auto", on ? "" : "off")} />
          </Row>
        </Group>
      ) : null}
      <Group title={t("settings.general.notifications")}>
        <Row
          title={t("settings.general.runNotifications")}
          description={
            nativeNotify
              ? permission === "denied"
                ? t("settings.general.notificationsSystemBlocked")
                : t("settings.general.runNotificationsHint")
              : desktop
                ? t("settings.general.runNotificationsHint")
                : !webNotify
                  ? t("settings.general.notificationsUnavailable")
                  : permission === "denied"
                    ? t("settings.general.notificationsBlocked")
                    : t("settings.general.runNotificationsHint")
          }
        >
          {nativeNotify && permission === "denied" ? (
            <Button size="sm" variant="secondary" onClick={() => void openNativeNotificationSettings()}>
              {t("settings.general.openSystemSettings")}
            </Button>
          ) : null}
          <Switch
            checked={notifying && (nativeNotify ? permission !== "denied" : desktop || (webNotify && permission === "granted"))}
            disabled={nativeNotify ? permission === "denied" : !desktop && (!webNotify || permission === "denied")}
            label={t("settings.general.runNotifications")}
            onChange={async (on) => {
              if (nativeNotify) {
                if (on && permission === "default") {
                  const next = await requestNativeNotificationPermission();
                  setPermission(next);
                  setRunNotifications(next !== "denied");
                  return;
                }
                setRunNotifications(on);
                return;
              }
              if (!desktop && on && webNotify && Notification.permission === "default") {
                const next = await Notification.requestPermission();
                setPermission(next);
                setRunNotifications(next === "granted");
                return;
              }
              setRunNotifications(on);
              if (desktop && on) void ensureShellNotifications().then(setPermission);
            }}
          />
        </Row>
        <Row title={t("settings.general.runSound")}>
          <Switch
            checked={sounding}
            label={t("settings.general.runSound")}
            onChange={(on) => {
              setRunSound(on);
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
  const appearance = useChoiceValue(appearanceChoice);
  const palette = useChoiceValue(paletteChoice);
  const appIcon = useChoiceValue(appIconChoice);
  const font = useChoiceValue(chatFontChoice);
  const zoom = useChoiceValue(zoomChoice);
  const desktop = inShell();
  const system = useSyncExternalStore(onSystemAppearance, systemAppearance);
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
              onSelect={() => setAppearance(value)}
            >
              {value === "system" ? <SystemThemePreview palette={palette} /> : <ThemePreview appearance={value} palette={palette} />}
            </ThemeTile>
          ))}
        </div>
      </Group>
      <Group title={t("settings.palette")} bare>
        <div className="theme-tiles" role="radiogroup" aria-label={t("settings.palette")}>
          {(["neutral", "warm", "contrast"] as const).map((value) => (
            <ThemeTile
              key={value}
              selected={palette === value}
              label={t(`settings.palettes.${value}`)}
              description={t(`settings.palettes.${value}Hint`)}
              onSelect={() => setPalette(value)}
            >
              <ThemePreview appearance={shown} palette={value} />
            </ThemeTile>
          ))}
        </div>
      </Group>
      <Group title={t("settings.display")}>
        {desktop ? (
          <Row title={t("settings.zoom")} compact>
            <Select<string>
              size="sm"
              label={t("settings.zoom")}
              value={String(zoom)}
              options={ZOOMS.map((step) => ({ value: String(step), label: `${step}%` }))}
              onChange={(next) => setZoom(Number(next))}
            />
          </Row>
        ) : null}
        <Row title={t("settings.chatFont")} description={<span className={`font-sample${font === "serif" ? " is-serif" : ""}`}>{t("settings.chatFontSample")}</span>}>
          <SegmentedControl
            label={t("settings.chatFont")}
            value={font}
            options={[
              { value: "sans", label: t("settings.fontDefault") },
              { value: "serif", label: t("settings.fontSerif") },
            ]}
            onChange={setChatFont}
          />
        </Row>
        {desktop ? (
          <Row title={t("settings.appIcon")}>
            <div className="app-icon-picker" role="radiogroup" aria-label={t("settings.appIcon")}>
              {APP_ICONS.map((value) => (
                <Tooltip key={value} content={t(`settings.appIcons.${value}`)} placement="top">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={appIcon === value}
                    aria-label={t(`settings.appIcons.${value}`)}
                    className={`app-icon-option${appIcon === value ? " is-selected" : ""}`}
                    onClick={() => setAppIcon(value)}
                  >
                    <BrandLogo size={24} variant={value} />
                  </button>
                </Tooltip>
              ))}
            </div>
          </Row>
        ) : null}
      </Group>
      <SidebarOrder />
    </>
  );
}

/** The sidebar's entries, split into primary navigation and plugin apps; drag or use Alt+Arrow within each group. */
function SidebarOrder() {
  const { core, apps, customized, save } = useSidebarEntries();
  const [failed, setFailed] = useState<string>();
  const local = useCanManageHost();
  const keep = (next: Pick<SidebarEntry, "id" | "hidden">[] | undefined) => {
    setFailed(undefined);
    return save(next).catch((cause: unknown) => {
      setFailed(failure(cause));
    });
  };
  const visibleCoreCount = core.filter((entry) => !entry.hidden).length;
  return (
    <>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      <Group
        title={t("settings.sidebar")}
        actions={
          customized && local ? (
            <Button size="sm" variant="ghost" onClick={() => void keep(undefined)}>
              {t("settings.sidebarReset")}
            </Button>
          ) : undefined
        }
      >
        {apps.length ? <div className="sidebar-order-subheading">{t("settings.sidebarCore")}</div> : null}
        <SidebarOrderList
          label={apps.length ? t("settings.sidebarCore") : t("settings.sidebar")}
          entries={core}
          local={local}
          canHide={(entry) => entry.hidden || visibleCoreCount > 1}
          onChange={(nextCore) => keep([...nextCore, ...apps])}
        />
        {apps.length ? (
          <>
            <div className="sidebar-order-subheading">{t("settings.sidebarApps")}</div>
            <SidebarOrderList
              label={t("settings.sidebarApps")}
              entries={apps}
              local={local}
              canHide={() => true}
              onChange={(nextApps) => keep([...core, ...nextApps])}
            />
          </>
        ) : null}
      </Group>
    </>
  );
}

function SidebarOrderList({
  label,
  entries,
  local,
  canHide,
  onChange,
}: {
  label: string;
  entries: SidebarEntry[];
  local: boolean;
  canHide: (entry: SidebarEntry) => boolean;
  onChange: (next: SidebarEntry[]) => Promise<void>;
}) {
  const [draft, setDraft] = useState<SidebarEntry[]>();
  const [dragged, setDragged] = useState<string>();
  const shown = draft ?? entries;
  const commit = (next: SidebarEntry[]) => {
    void onChange(next).finally(() => setDraft(undefined));
  };
  const listRef = useRef<HTMLDivElement>(null);
  const cancelDrag = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => cancelDrag.current?.(), []);
  const moved = (list: SidebarEntry[], id: string, to: number) => {
    const entry = list.find((each) => each.id === id)!;
    const rest = list.filter((each) => each.id !== id);
    return [...rest.slice(0, to), entry, ...rest.slice(to)];
  };
  const startDrag = (event: ReactPointerEvent<HTMLDivElement>, id: string) => {
    if (!local || shown.length < 2 || event.button !== 0 || (event.target as Element).closest("button, input, [role='switch']")) return;
    cancelDrag.current?.();
    const startY = event.clientY;
    let active = false;
    let current = shown;
    const finish = (apply: boolean) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      window.removeEventListener("keydown", onKey);
      cancelDrag.current = undefined;
      document.body.style.cursor = "";
      if (!active) return;
      setDragged(undefined);
      if (apply && current.some((each, at) => each.id !== entries[at]?.id)) commit(current);
      else setDraft(undefined);
    };
    const onMove = (move: PointerEvent) => {
      if (!active) {
        if (Math.abs(move.clientY - startY) < 4) return;
        active = true;
        setDragged(id);
        setDraft(current);
        document.body.style.cursor = "grabbing";
      }
      const rows = listRef.current?.querySelectorAll<HTMLElement>("[data-sidebar-order]");
      if (!rows?.length) return;
      let to = current.findIndex((each) => each.id === id);
      for (let index = 0; index < rows.length; index++) {
        const rect = rows[index]!.getBoundingClientRect();
        if (move.clientY < rect.top + rect.height / 2) {
          to = index;
          break;
        }
        to = index;
      }
      const from = current.findIndex((each) => each.id === id);
      if (to >= 0 && to !== from) {
        current = moved(current, id, to);
        setDraft(current);
      }
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onKey = (key: KeyboardEvent) => {
      if (key.key === "Escape") finish(false);
    };
    cancelDrag.current = onCancel;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
    window.addEventListener("keydown", onKey);
  };
  return (
    <div ref={listRef} className="sidebar-order" role="list" aria-label={label}>
      {shown.map((entry, index) => (
        <div
          key={entry.id}
          role="listitem"
          data-sidebar-order={entry.id}
          data-draggable={(local && shown.length > 1) || undefined}
          className={`settings-row sidebar-order-row${dragged === entry.id ? " is-dragged" : ""}`}
          tabIndex={local && shown.length > 1 ? 0 : undefined}
          aria-label={local ? entry.label : undefined}
          aria-keyshortcuts={local && shown.length > 1 ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
          onPointerDown={(event) => startDrag(event, entry.id)}
          onKeyDown={(event) => {
            if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown") || event.target !== event.currentTarget) return;
            event.preventDefault();
            const to = index + (event.key === "ArrowUp" ? -1 : 1);
            if (to < 0 || to >= shown.length) return;
            const row = event.currentTarget;
            commit(moved(shown, entry.id, to));
            // The row keeps focus where it went.
            requestAnimationFrame(() => (row.parentElement?.children[to] as HTMLElement | undefined)?.focus());
          }}
        >
          <div className="settings-row-text sidebar-order-name">
            {local ? (
              <span className={`sidebar-order-grip${shown.length <= 1 ? " is-static" : ""}`} aria-hidden="true">
                <GripVertical size="sm" />
              </span>
            ) : null}
            <span className="sidebar-order-icon" aria-hidden="true">
              {entry.icon(false)}
            </span>
            <strong>{entry.label}</strong>
          </div>
          <div className="settings-row-control">
            <Switch
              checked={!entry.hidden}
              disabled={!local || !canHide(entry)}
              label={t("settings.sidebarShow", { name: entry.label })}
              onChange={(on) => commit(shown.map((each) => (each.id === entry.id ? { ...each, hidden: !on } : each)))}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

interface NetworkCheck {
  host: string;
  reachable: boolean;
  ms: number;
  error?: string;
  /** This computer's own proxy, when the setting doesn't use it. */
  system?: string;
}

/**
 * Settings › Network, as OhMyGame's: direct or through a proxy, the proxy's address typed in place, and a check that
 * the internet answers (`omg network check`), which also offers this computer's own proxy.
 */
export function Network() {
  const config = useConfig();
  const proxy = config.value("network.proxy");
  const bypass = config.value("network.bypass") ?? "";
  const local = useCanManageHost();
  const [mode, setMode] = useState<"direct" | "proxy">();
  const shownMode = mode ?? (proxy ? "proxy" : "direct");
  // The address as typed; a saved one with a password comes back hidden, so it starts empty.
  const [typed, setTyped] = useState<string>();
  const [typedBypass, setTypedBypass] = useState<string>();
  const address = typed ?? (proxy?.includes("***") ? "" : (proxy ?? ""));
  const bypassText = typedBypass ?? bypass;
  const [check, setCheck] = useState<NetworkCheck | "checking" | { failed: string }>();
  const test = async () => {
    setCheck("checking");
    try {
      setCheck((await engine.run("network_check", {})).data as NetworkCheck);
    } catch (cause) {
      setCheck({ failed: failure(cause) });
    }
  };
  const use = async (next: string) => {
    await config.change("network.proxy", next);
    setTyped(undefined);
    setCheck(undefined);
  };
  const saveBypass = async (next: string) => {
    await config.change("network.bypass", next);
    setTypedBypass(undefined);
  };
  const choose = (next: "direct" | "proxy") => {
    setMode(next);
    if (next === "direct" && proxy) void use("");
  };
  const done = check && check !== "checking" && !("failed" in check) ? check : undefined;
  return (
    <>
      {config.failed ? <Alert tone="danger" title={config.failed} /> : null}
      <Group title={t("settings.network.proxy")}>
        <Row title={t("settings.network.mode")} description={t(shownMode === "direct" ? "settings.network.directHint" : "settings.network.proxyHint")}>
          <SegmentedControl<"direct" | "proxy">
            size="sm"
            label={t("settings.network.mode")}
            value={shownMode}
            onChange={choose}
            options={[
              { value: "direct", label: t("settings.network.direct"), disabled: !local },
              { value: "proxy", label: t("settings.network.manual"), disabled: !local },
            ]}
          />
        </Row>
        {shownMode === "proxy" ? (
          <>
            <Row title={t("settings.network.address")} description={t("settings.network.addressHint")}>
              <form
                className="settings-key"
                onSubmit={(event) => {
                  event.preventDefault();
                  void use(address.trim());
                }}
              >
                <Input size="sm" aria-label={t("settings.network.address")} value={address} placeholder={proxy?.includes("***") ? proxy : "http://127.0.0.1:7890"} spellCheck={false} disabled={!local} onChange={(event) => setTyped(event.target.value)} />
                <Button size="sm" type="submit" disabled={!local || !address.trim() || address.trim() === proxy}>
                  {t("common.save")}
                </Button>
              </form>
            </Row>
            <Row title={t("settings.network.bypass")} description={t("settings.network.bypassHint")}>
              <form
                className="settings-key"
                onSubmit={(event) => {
                  event.preventDefault();
                  void saveBypass(bypassText.trim());
                }}
              >
                <Input size="sm" aria-label={t("settings.network.bypass")} value={bypassText} placeholder="*.local, internal.example.com" spellCheck={false} disabled={!local} onChange={(event) => setTypedBypass(event.target.value)} />
                <Button size="sm" type="submit" disabled={!local || bypassText.trim() === bypass.trim()}>
                  {t("common.save")}
                </Button>
              </form>
            </Row>
          </>
        ) : null}
      </Group>
      <Group title={t("settings.network.status")}>
        <Row
          title={t("settings.network.reach", { host: done?.host ?? "api.openai.com" })}
          description={
            check === "checking"
              ? t("settings.network.checking")
              : check && "failed" in check
                ? <span className="settings-inline-error" role="alert">{check.failed}</span>
                : done
                  ? done.reachable
                    ? t("settings.network.reached", { ms: done.ms })
                    : <span className="settings-inline-error" role="alert">{t("settings.network.unreachable", { error: done.error ?? "" })}</span>
                  : undefined
          }
        >
          <Button size="sm" disabled={check === "checking"} onClick={() => void test()}>
            {t("settings.network.test")}
          </Button>
        </Row>
        {done?.system ? (
          <Row title={t("settings.network.system")} description={done.system}>
            {local ? (
              <Button size="sm" variant={done.reachable ? "secondary" : "primary"} onClick={() => void use(done.system!).then(() => setMode("proxy")).then(test)}>
                {t("settings.network.useSystem")}
              </Button>
            ) : null}
          </Row>
        ) : null}
      </Group>
    </>
  );
}

/** Where OhMyGame lives, as OhMyGame's About links to it. */
const LINKS = [
  { href: "https://ohmygame.ai", title: () => t("settings.about.website"), icon: <Globe2 size="md" /> },
  { href: "https://github.com/WhiteTowerAI/ohmygame/issues", title: () => t("settings.about.reportIssue"), icon: <MessageCircle size="md" /> },
];

/** Artwork the app ships under a licence; Solar's CC BY 4.0 asks for this credit. */
const CREDITS = [
  { href: "https://github.com/480-Design/Solar-Icon-Set", title: () => t("settings.about.solarIcons"), licence: "CC BY 4.0" },
  { href: "https://github.com/Nieobie/game-icon-pack", title: () => t("settings.about.gameIcons"), licence: "CC0 1.0" },
];

/** About, as OhMyGame's: the version with its links and update, what this computer has (`omg doctor`), and credits. */
export function About() {
  const [version, setVersion] = useState<string | undefined>(() => __OMG_APP_VERSION__ || undefined);
  const [telemetry, setTelemetry] = useState<TelemetryStatus>();
  const [starHover, setStarHover] = useState(false);
  const [preferCurrentNotes, setPreferCurrentNotes] = useState(() => new URLSearchParams(location.search).get("notes") === "1");
  const [notesFocusNonce, setNotesFocusNonce] = useState(0);
  const changelogRef = useRef<HTMLDivElement>(null);
  const update = useUpdate();
  const updateCheck = useUpdateCheck();
  const local = useCanManageHost();
  const [checking, setChecking] = useState<"checking" | { failed: string }>();
  useEffect(() => {
    void engine.run("status", {}).then(
      (status) => {
        const data = status.data as { engineVersion?: string; telemetry?: TelemetryStatus };
        setVersion(data.engineVersion);
        if (data.telemetry) setTelemetry(data.telemetry);
      },
      () => {},
    );
  }, []);
  const checkNow = async () => {
    setChecking("checking");
    try {
      await checkUpdate();
      setChecking(undefined);
    } catch (cause) {
      setChecking({ failed: failure(cause) });
    }
  };
  useEffect(() => {
    const consume = () => {
      const params = new URLSearchParams(location.search);
      if (local && params.get("check") === "1") {
        history.replaceState(null, "", location.pathname);
        void checkNow();
        return;
      }
      if (params.get("notes") === "1") {
        setPreferCurrentNotes(true);
        setNotesFocusNonce((count) => count + 1);
        history.replaceState(null, "", location.pathname);
        requestAnimationFrame(() => changelogRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
      }
    };
    consume();
    addEventListener("popstate", consume);
    return () => removeEventListener("popstate", consume);
  }, [local]);
  const formatCheckedTime = (timestamp: number) =>
    new Intl.DateTimeFormat(language(), { dateStyle: "medium", timeStyle: "short" }).format(timestamp);
  // The engine checks periodically for a newer version; Check asks now.
  const macDesktop = macWindow() && inShell();
  const idleDescription = (() => {
    if (checking === "checking" || updateCheck?.state === "checking") return t("settings.about.checking");
    if (checking) return checking.failed;
    if (updateCheck?.state === "source") return t("settings.about.sourceBuild");
    if (updateCheck?.state === "disabled") return t("settings.about.checksDisabled");
    if (updateCheck?.state === "failed") return t("settings.about.checkFailed");
    if (updateCheck?.state === "unknown") return t("settings.about.notChecked");
    if (updateCheck?.state === "checked" && updateCheck.checkedAt) {
      return `${t("settings.newest")} ${t("settings.about.lastChecked", { time: formatCheckedTime(updateCheck.checkedAt) })}`;
    }
    return t("settings.newest");
  })();
  const description =
    update.state === "available"
      ? t("settings.updateAvailable", { latest: update.version, version: version ?? "" })
      : update.state === "ready"
        ? t(macDesktop ? "update.readyMac" : "update.ready", { version: update.version })
        : update.state === "downloading"
          ? update.percent !== undefined
            ? `${t("update.downloading")} · ${update.percent}%`
            : t("update.downloading")
          : update.state === "verifying"
            ? t("update.verifying")
            : update.state === "waiting"
              ? t("update.waitingTasks", { count: update.count })
              : update.state === "installing"
                ? (macDesktop ? t("update.installingMac") : (update.message ?? t("update.installing")))
                : update.state === "error"
                  ? <span className="settings-inline-error" role="alert">{`${t("update.failed")}: ${update.message}`}</span>
                  : idleDescription;
  const action =
    update.state === "available"
      ? { label: t("update.update"), run: downloadUpdate }
      : update.state === "ready"
        ? { label: t("update.restart"), run: installUpdate }
        : update.state === "error"
          ? { label: t("common.retry"), run: retryUpdate }
          : update.state === "none"
            ? { label: t("settings.about.check"), run: () => void checkNow() }
            : undefined;
  return (
    <>
      <div className="settings-about-hero">
        <OnboardingPup excited={starHover} silent />
        <Group label={t("settings.nav.about")}>
          <div className="settings-identity">
            <span className="settings-about-logo">
              <BrandLogo size={44} />
            </span>
            <div className="settings-identity-text">
              <strong>OhMyGame</strong>
              {version ? <span className="settings-mono">v{version}</span> : null}
            </div>
            <nav className="settings-about-links" aria-label={t("settings.about.links")}>
              <Tooltip content={t("settings.about.github")} placement="bottom">
                <a
                  className="ui-button ui-button-secondary ui-button-sm settings-star-link"
                  href={STAR_REPO_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  onMouseEnter={() => setStarHover(true)}
                  onMouseLeave={() => setStarHover(false)}
                  onFocus={() => setStarHover(true)}
                  onBlur={() => setStarHover(false)}
                  onClick={() => noteExternalStarVisit("about", "link")}
                >
                  <GitHubIcon />
                  <span>{t("settings.about.star")}</span>
                </a>
              </Tooltip>
              {LINKS.map((link) => (
                <Tooltip key={link.href} content={link.title()} placement="bottom">
                  <a className="ui-icon-button ui-icon-button-md" href={link.href} target="_blank" rel="noreferrer" aria-label={link.title()}>
                    {link.icon}
                  </a>
                </Tooltip>
              ))}
            </nav>
          </div>
          {version ? (
            <Row title={t("settings.updates")} description={description}>
              {update.state === "error" && (!update.reason || update.reason === "unavailable") ? (
                <Button size="sm" variant="ghost" onClick={() => navigate("/settings/network")}>
                  {t("settings.about.networkSettings")}
                </Button>
              ) : null}
              {action && local ? (
                <Button size="sm" variant={update.state === "available" || update.state === "ready" ? "primary" : "secondary"} disabled={checking === "checking"} onClick={action.run}>
                  {action.label}
                </Button>
              ) : null}
            </Row>
          ) : null}
          {local ? (
            <Row title={t("settings.about.gettingStarted")}>
              <Button size="sm" variant="ghost" onClick={() => navigate("/welcome?replay=1")}>
                {t("onboarding.reopen")}
              </Button>
            </Row>
          ) : null}
        </Group>
      </div>
      {version ? (
        <div ref={changelogRef}>
          <ChangelogPanel
            currentVersion={version}
            availableVersion={
              "version" in update && update.version && isReleaseVersion(update.version) && compareVersion(update.version, version) > 0
                ? update.version
                : undefined
            }
            readyVersion={update.state === "ready" ? update.version : undefined}
            checkedAt={updateCheck?.checkedAt}
            preferCurrent={preferCurrentNotes}
            focusNonce={notesFocusNonce}
          />
        </div>
      ) : null}
      <Diagnostics />
      <UsageDataSettings envDisabled={Boolean(telemetry?.envDisabled)} />
      <Group title={t("settings.about.acknowledgements")}>
        {CREDITS.map((credit) => (
          <Row key={credit.href} title={credit.title()} description={credit.licence}>
            <Tooltip content={credit.href.replace("https://", "")} placement="top">
              <a className="ui-icon-button ui-icon-button-md" href={credit.href} target="_blank" rel="noreferrer" aria-label={t("settings.about.openCredit", { name: credit.title() })}>
                <ExternalLink size="md" />
              </a>
            </Tooltip>
          </Row>
        ))}
      </Group>
    </>
  );
}

/** Usage data & redacted crash report opt-out backed by the engine's `telemetry.enabled` setting. */
function UsageDataSettings({ envDisabled }: { envDisabled: boolean }) {
  const config = useConfig();
  const local = useCanManageHost();
  const [saving, setSaving] = useState(false);
  const enabled = !envDisabled && config.value("telemetry.enabled") !== "off";
  const label = t("settings.usageData.toggle");
  const toggle = async (next: boolean) => {
    setSaving(true);
    try {
      await config.change("telemetry.enabled", next ? "" : "off");
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      {config.failed ? <Alert tone="danger" title={config.failed} /> : null}
      <Group title={t("settings.usageData.title")}>
        <Row title={label} description={t(envDisabled ? "settings.usageData.envDisabled" : "settings.usageData.description")}>
          <Switch checked={enabled} disabled={!local || envDisabled || !config.loaded || saving} label={label} onChange={(next) => void toggle(next)} />
        </Row>
      </Group>
    </>
  );
}

const RELEASES_URL = "https://github.com/WhiteTowerAI/ohmygame/releases";
const SHOWN_RELEASES = 6;

/** Release notes served by the engine (`omg release notes`), showing localized full changelog notes with fallback highlights. */
function ChangelogPanel({
  currentVersion,
  availableVersion,
  readyVersion,
  checkedAt,
  preferCurrent,
  focusNonce,
}: {
  currentVersion: string;
  availableVersion?: string;
  readyVersion?: string;
  checkedAt?: number;
  preferCurrent?: boolean;
  focusNonce: number;
}) {
  const [localBundle, setLocalBundle] = useState<ReleaseNotesResult | undefined>();
  const [localLoaded, setLocalLoaded] = useState(false);
  const [remoteState, setRemoteState] = useState<{ target: string; data?: ReleaseNotesResult } | undefined>();
  const [loadingAvailable, setLoadingAvailable] = useState(false);

  // Load installed release notes immediately without blocking on remote update-source requests.
  useEffect(() => {
    let live = true;
    setLocalLoaded(false);
    void engine
      .run("release_notes", { limit: SHOWN_RELEASES, details: true })
      .then((res) => {
        if (!live) return;
        const data = res.data as ReleaseNotesResult | undefined;
        if (data && Array.isArray(data.releases)) setLocalBundle(data);
      })
      .catch(() => {})
      .finally(() => {
        if (live) setLocalLoaded(true);
      });
    return () => {
      live = false;
    };
  }, [currentVersion]);

  // Lazily hydrate notes for a newer detected update (local staged package first, else update source).
  useEffect(() => {
    if (!availableVersion) {
      setRemoteState(undefined);
      setLoadingAvailable(false);
      return;
    }
    let live = true;
    setLoadingAvailable(true);
    void engine
      .run("release_notes", { limit: SHOWN_RELEASES, details: true, includeAvailable: true })
      .then((res) => {
        if (!live) return;
        const data = res.data as ReleaseNotesResult | undefined;
        if (data && Array.isArray(data.releases)) setRemoteState({ target: availableVersion, data });
      })
      .catch(() => {})
      .finally(() => {
        if (!live) return;
        setRemoteState((prev) => (prev?.target === availableVersion ? prev : { target: availableVersion }));
        setLoadingAvailable(false);
      });
    return () => {
      live = false;
    };
  }, [currentVersion, availableVersion, readyVersion, checkedAt]);

  const activeRemote = availableVersion && remoteState?.target === availableVersion ? remoteState.data : undefined;
  const pendingAvailable = Boolean(availableVersion && (loadingAvailable || remoteState?.target !== availableVersion));
  const byVersion = new Map<string, ReleaseNoteEntry>();
  for (const entry of localBundle?.releases ?? []) byVersion.set(entry.version, entry);
  for (const entry of activeRemote?.releases ?? []) {
    if (!byVersion.has(entry.version)) byVersion.set(entry.version, entry);
  }
  if (!byVersion.has(currentVersion)) {
    byVersion.set(currentVersion, { version: currentVersion, date: "", highlights: [] });
  }
  if (availableVersion && !byVersion.has(availableVersion)) {
    byVersion.set(availableVersion, { version: availableVersion, date: "", highlights: [] });
  }
  const entries = [...byVersion.values()].sort((a, b) => compareVersion(b.version, a.version));
  const initialOpen = preferCurrent ? currentVersion : (availableVersion ?? currentVersion);
  const shown = entries.slice(0, SHOWN_RELEASES);
  for (const required of [initialOpen, currentVersion]) {
    if (!shown.some((entry) => entry.version === required)) {
      const target = entries.find((entry) => entry.version === required);
      if (target) shown.push(target);
    }
  }
  const hasMore = Boolean(localBundle?.truncated || activeRemote?.truncated) || entries.length > shown.length;
  const zh = language() === "zh-CN";
  return (
    <Group
      title={t("settings.about.changelog")}
      actions={
        hasMore ? (
          <a className="ui-button ui-button-ghost ui-button-sm" href={RELEASES_URL} target="_blank" rel="noreferrer">
            {t("settings.about.allReleases")}
          </a>
        ) : undefined
      }
    >
      {shown.map((entry) => {
        const detail = zh && entry.notesZhCN ? entry.notesZhCN : entry.notes;
        const loading =
          !detail &&
          ((entry.version === availableVersion && pendingAvailable) || (entry.version === currentVersion && !localLoaded));
        const key = preferCurrent && entry.version === currentVersion ? `${entry.version}:${focusNonce}` : entry.version;
        return (
          <Collapsible
            key={key}
            title={`v${entry.version}`}
            meta={entry.date ? <time dateTime={entry.date}>{entry.date}</time> : undefined}
            defaultOpen={entry.version === initialOpen}
          >
            {detail ? (
              <div className="settings-changelog">
                <Markdown text={detail} />
              </div>
            ) : loading ? (
              <p className="settings-changelog settings-changelog-empty">{t("common.loading")}</p>
            ) : (
              <>
                <HighlightList entry={entry} className="whats-new-items settings-changelog-highlights" />
                <p className="settings-changelog settings-changelog-empty">
                  {t("settings.about.notesUnavailable")}{" "}
                  <a href={`${RELEASES_URL}/tag/v${encodeURIComponent(entry.version)}`} target="_blank" rel="noreferrer">
                    {t("settings.about.viewRelease")}
                  </a>
                </p>
              </>
            )}
          </Collapsible>
        );
      })}
    </Group>
  );
}
