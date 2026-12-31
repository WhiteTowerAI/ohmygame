// A plugin's whole page (`"place": "sidebar"` in its manifest), opened from the sidebar at /plugin/<name>/<page>.
// Its entries run without a project.
import { useEffect } from "react";
import { syncWindowMeta } from "../appearance.ts";
import { engine } from "../engine.ts";
import { t } from "../i18n.ts";
import { usePluginPages } from "../plugin-pages.tsx";
import { Empty } from "../ui/index.ts";
import { PluginPanel } from "./plugin-panel.tsx";

export function PluginPage({ plugin, page }: { plugin: string; page: string }) {
  const pages = usePluginPages("sidebar");
  const found = pages?.find((each) => each.plugin === plugin && each.id === page);
  useEffect(() => {
    const title = found?.title ? `${found.title} — OhMyGame` : "OhMyGame";
    syncWindowMeta(title, `${location.pathname}${location.search}`);
  }, [found?.title, plugin, page]);
  return found ? (
    <main className="plugin-page-whole" aria-label={found.title}>
      <PluginPanel client={engine} plugin={plugin} page={page} />
    </main>
  ) : pages ? (
    <main className="sidebar-page">
      <Empty fill title={t("plugins.pageMissing")} description={t("plugins.pageMissingHint", { plugin })} />
    </main>
  ) : null;
}
