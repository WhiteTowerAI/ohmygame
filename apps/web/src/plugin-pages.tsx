// The installed plugins' pages and where each goes (`pages` in a manifest, docs/plugins.md): a whole page from
// the sidebar, a section of Settings, a panel of the project page, a card on Home. Listed once for every page that
// shows them, and again when the catalog changes (a plugin added or removed) or the plugins page asks.
import { useEffect, useState } from "react";
import { engine, onNewEvents, onResync } from "./engine.ts";
import { Plug } from "./icons.ts";
import { onLanguage, type Words, wordsIn } from "./i18n.ts";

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
let initialRefresh: Promise<void> | undefined;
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

/** Lists the pages again, for every page that shows them. */
export async function refreshPluginPages(): Promise<void> {
  const seq = ++refreshSeq;
  try {
    const next = ((await engine.run("plugin_list", {})).data as { plugins: Listed[] }).plugins;
    if (seq < appliedSeq) return;
    appliedSeq = seq;
    listed = next;
  } catch {
    if (listed !== undefined) return;
    listed = [];
  }
  show();
}

/** The installed plugins' pages for `place`; undefined until they are listed. */
export function usePluginPages(place: PagePlace): PluginPageInfo[] | undefined {
  const [all, setAll] = useState(pages);
  useEffect(() => {
    listeners.add(setAll);
    if (!pages) {
      initialRefresh ??= refreshPluginPages().finally(() => {
        initialRefresh = undefined;
      });
    } else setAll(pages);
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

export const pluginPagePath = (page: Pick<PluginPageInfo, "plugin" | "id">) => `/plugin/${encodeURIComponent(page.plugin)}/${encodeURIComponent(page.id)}`;
/** A Settings section's id for a plugin's settings page. */
export const pluginSection = (page: Pick<PluginPageInfo, "plugin" | "id">) => `plugin:${page.plugin}:${page.id}`;

/** The plugin's icon at an icon's size, or a plug. */
export function PluginPageIcon({ page, size = 16 }: { page: Pick<PluginPageInfo, "icon">; size?: number }) {
  return page.icon ? <img className="plugin-icon-image" src={page.icon} width={size} height={size} alt="" aria-hidden="true" /> : <Plug size={size} />;
}
