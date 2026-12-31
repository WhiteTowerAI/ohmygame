// The installed plugins' pages and where each goes (`pages` in a manifest, docs/plugins.md): a whole page from
// the sidebar, a section of Settings, a panel of the project page, a card on Home. Listed once for every page that
// shows them, and again when the catalog changes (a plugin added or removed) or the plugins page asks.
import { useEffect, useState } from "react";
import { engine, onNewEvents, onResync } from "./engine.ts";
import { onLanguage, type Words, wordsIn } from "./i18n.ts";
import { PluginTile, type PluginTileSize } from "./plugin-tile.tsx";

export type PagePlace = "sidebar" | "settings" | "project" | "home";

export interface PluginPageInfo {
  plugin: string;
  id: string;
  place: PagePlace;
  /** The page's title, else the plugin's name. */
  title: string;
  /** The plugin's icon, a data: URL. */
  icon?: string;
  /** For a project page: the area it opens in. */
  area?: "left" | "center" | "right" | "bottom";
}

interface Listed {
  name: string;
  displayName?: Words;
  icon?: string;
  disabled?: boolean;
  pages?: { id: string; place: PagePlace; title?: Words; area?: PluginPageInfo["area"] }[];
}

let listed: Listed[] | undefined;
let pages: PluginPageInfo[] | undefined;
let refreshSeq = 0;
let appliedSeq = 0;
let refreshInFlight: Promise<void> | undefined;
let refreshPending = false;
const listeners = new Set<(pages: PluginPageInfo[]) => void>();
let watching = false;

// Titles are resolved in the current language, so they are built again when it changes.
function show(): void {
  pages = (listed ?? []).flatMap((plugin) =>
    plugin.disabled
      ? []
      : (plugin.pages ?? []).map((page) => ({
          plugin: plugin.name,
          id: page.id,
          place: page.place,
          title: wordsIn(page.title ?? plugin.displayName ?? plugin.name),
          ...(plugin.icon ? { icon: plugin.icon } : {}),
          ...(page.area ? { area: page.area } : {}),
        })),
  );
  for (const listener of listeners) listener(pages);
}

/** Lists the pages again, coalescing bursts of `catalog.changed` / `plugin.changed` events into at most one queued trailing pass. */
export function refreshPluginPages(): Promise<void> {
  if (refreshInFlight) {
    refreshPending = true;
    return refreshInFlight;
  }
  const run = (async () => {
    do {
      refreshPending = false;
      const seq = ++refreshSeq;
      try {
        const next = ((await engine.run("plugin_list", {})).data as { plugins: Listed[] }).plugins;
        if (seq < appliedSeq) continue;
        appliedSeq = seq;
        listed = next;
      } catch {
        if (listed !== undefined) continue;
        listed = [];
      }
      show();
    } while (refreshPending);
  })().finally(() => {
    refreshInFlight = undefined;
  });
  refreshInFlight = run;
  return run;
}

/** The installed plugins' pages for `place`; undefined until they are listed. */
export function usePluginPages(place: PagePlace): PluginPageInfo[] | undefined {
  const [all, setAll] = useState(pages);
  useEffect(() => {
    listeners.add(setAll);
    if (!pages) void refreshPluginPages();
    else setAll(pages);
    if (!watching) {
      watching = true;
      onNewEvents((event) => {
        if (event.type === "catalog.changed" || event.type === "plugin.changed") void refreshPluginPages();
      });
      onResync(() => void refreshPluginPages());
      onLanguage(show);
    }
    return () => void listeners.delete(setAll);
  }, []);
  return all?.filter((page) => page.place === place);
}

/** Finds one declared page of `plugin` by `id` (loading the cached page list on demand when needed). */
export async function findPluginPage(plugin: string, id: string): Promise<PluginPageInfo | undefined> {
  if (!pages) await refreshPluginPages();
  return pages?.find((page) => page.plugin === plugin && page.id === id);
}

export const pluginPagePath = (page: Pick<PluginPageInfo, "plugin" | "id">) => `/plugin/${encodeURIComponent(page.plugin)}/${encodeURIComponent(page.id)}`;
/** Path to a plugin's Settings tab inside Plugins. */
export const pluginSettingsPath = (plugin: string) => `/plugins/${encodeURIComponent(plugin)}?tab=settings`;
/** A Settings section's id for a plugin's settings page. */
export const pluginSection = (page: Pick<PluginPageInfo, "plugin" | "id">) => `plugin:${page.plugin}:${page.id}`;

/** The plugin's icon at an icon's size, or its colored monogram tile. */
export function PluginPageIcon({ page, size = "xs" }: { page: Pick<PluginPageInfo, "plugin" | "title" | "icon">; size?: PluginTileSize }) {
  return <PluginTile size={size} slug={page.plugin} name={page.title || page.plugin} icon={page.icon} />;
}
