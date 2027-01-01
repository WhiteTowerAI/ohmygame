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

import { navigate } from "../app.tsx";
import { framelessWindow } from "../appearance.ts";
import { engine } from "../engine.ts";
import { t } from "../i18n.ts";
import { ArrowLeft, ArrowRight, ChevronLeft } from "../icons.ts";
import { PluginPageIcon, pluginPagePath, pluginSection, usePluginPages } from "../plugin-pages.tsx";
import { follow, useSidebarLayout } from "../shell.tsx";
import { Button, Empty, IconButton } from "../ui/index.ts";
import { McpServer } from "./mcp-server-settings.tsx";
import { McpConnections } from "./mcp-settings.tsx";
import { PluginPanel } from "./plugin-panel.tsx";
import { Providers } from "./providers.tsx";
import { WebSearch } from "./search-settings.tsx";
import { Account } from "./settings-account.tsx";
import { Agents } from "./settings-agents.tsx";
import { About, Appearance, General, Network } from "./settings-general.tsx";
import { isPluginSection, type PluginSection, SETTINGS_NAV, settingsReturnPath, type SettingsSection } from "./settings-shared.tsx";
import { TokenUsage } from "./usage.tsx";

/** `section` absent: General, or on a phone the list of sections. */
export function Settings({ section, detail }: { section?: SettingsSection | PluginSection; detail?: string }) {
  const { narrow } = useSidebarLayout();
  const shown = section ?? (narrow ? undefined : "general");
  // Plugins' settings pages, after the app's own sections.
  const pluginPages = usePluginPages("settings") ?? [];
  const sidebarPluginPages = usePluginPages("sidebar") ?? [];
  const pluginShown = pluginPages.find((page) => pluginSection(page) === shown);
  const pluginSidebarPages = pluginShown ? sidebarPluginPages.filter((page) => page.plugin === pluginShown.plugin) : [];
  const hasSubpage = Boolean(detail) && (shown === "agents" || shown === "providers");
  return (
    <div className="page-frame is-bare">
      {/* In the desktop shell, the page's top edge drags the window across both section and narrow list views. */}
      {framelessWindow() ? <div className="window-drag-region" aria-hidden="true" data-tauri-drag-region /> : null}
      <div className={`page-sheet page-sheet-with-aside${shown ? " has-settings-section" : ""}`}>
        <aside className="page-aside">
          <nav className="settings-nav" aria-label={t("settings.nav.label")}>
            <button type="button" className="settings-nav-back" onClick={() => navigate(settingsReturnPath())}>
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
              {hasSubpage ? null : (
                <header className="settings-head">
                  {narrow ? (
                    <IconButton label={t("settings.title")} onClick={() => navigate("/settings")}>
                      <ChevronLeft size="md" />
                    </IconButton>
                  ) : null}
                  <h1>{isPluginSection(shown) ? (pluginShown?.title ?? "") : t(`settings.nav.${shown}`)}</h1>
                  {pluginSidebarPages.length ? (
                    <div className="settings-head-actions">
                      {pluginSidebarPages.map((page) => (
                        <Button key={page.id} size="sm" variant="secondary" icon={<ArrowRight size="sm" />} onClick={() => navigate(pluginPagePath(page))}>
                          {t("plugins.openPage", { title: page.title })}
                        </Button>
                      ))}
                    </div>
                  ) : null}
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
