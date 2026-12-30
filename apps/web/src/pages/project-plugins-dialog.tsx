// Project Plugins dialog and workspace hook: star plugins used in a project (`ohmygame.json` `plugins`,
// `omg plugin star <name> [--no-starred]`), and one-click install or enable any missing/disabled starred plugins.
import { ConfirmRequired } from "@omg/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { engine, onNewEvents, onResync, pluginTitle, type Project, projectClient, useCanManageHost } from "../engine.ts";
import { t, type Words, wordsIn } from "../i18n.ts";
import { Search, Star, StarBold } from "../icons.ts";
import { within } from "../paths.ts";
import { Alert, Button, Empty, Loading, useConfirm, useToast } from "../ui/index.ts";
import { PluginTile } from "../plugin-tile.tsx";
import { useCoalescedLoader } from "./use-coalesced-loader.ts";

interface ListedPlugin {
  name: string;
  source?: string;
  dev?: boolean;
  displayName?: Words;
  description?: Words;
  icon?: string;
  disabled?: boolean;
  builtIn?: boolean;
  starred?: boolean;
  projectTool?: boolean;
}

interface AvailablePlugin {
  name: string;
  source?: string;
  displayName?: Words;
  description?: Words;
  icon?: string;
  projectTool?: boolean;
}

interface MarketPlugin {
  id: string;
  name: string;
  displayName?: Words;
  description?: Words;
  icon?: string;
}

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const titleOf = pluginTitle;

const EMPTY_SET: ReadonlySet<string> = new Set();

/** Live starred-plugin state for `root`, shared by the workspace `+` panel picker and missing-plugin banner. */
export function useProjectPlugins(root: string, active = true) {
  const [state, setState] = useState<{ starred: string[]; missing: string[]; disabled: string[] }>({ starred: [], missing: [], disabled: [] });
  const loadSeq = useRef(0);
  const toast = useToast();

  const load = useCallback(async () => {
    if (!active) return;
    const seq = ++loadSeq.current;
    try {
      const result = await projectClient(root).run("plugin_list", {});
      if (loadSeq.current !== seq) return;
      const data = result.data as { plugins: ListedPlugin[]; starred?: string[] };
      const starred = data.starred ?? [];
      const byName = new Map(data.plugins.map((plugin) => [plugin.name, plugin]));
      const missing = starred.filter((name) => !byName.has(name));
      const disabled = starred.filter((name) => byName.get(name)?.disabled);
      setState({ starred, missing, disabled });
    } catch {
      // Keep last known state on transient failures.
    }
  }, [root, active]);

  const scheduleLoad = useCoalescedLoader(load);

  useEffect(() => {
    scheduleLoad();
  }, [scheduleLoad]);

  useEffect(() => {
    if (!active) return;
    const stopEvents = onNewEvents((event) => {
      if (event.type === "plugin.changed") scheduleLoad();
      if (event.type === "project.plugins" && (event.data as { project?: string }).project === root) scheduleLoad();
    });
    const stopResync = onResync(() => scheduleLoad());
    return () => {
      stopEvents();
      stopResync();
    };
  }, [root, active, scheduleLoad]);

  const toggleStar = useCallback(
    async (name: string, nextStarred: boolean) => {
      setState((prev) => {
        const starred = nextStarred ? (prev.starred.includes(name) ? prev.starred : [...prev.starred, name]) : prev.starred.filter((each) => each !== name);
        return {
          starred,
          missing: nextStarred ? prev.missing : prev.missing.filter((each) => each !== name),
          disabled: nextStarred ? prev.disabled : prev.disabled.filter((each) => each !== name),
        };
      });
      try {
        await projectClient(root).run("plugin_star", { name, starred: nextStarred }, { yes: true });
      } catch (cause) {
        toast({ title: failure(cause), tone: "danger" });
        void load();
      }
    },
    [root, load, toast],
  );

  const starredSet = useMemo(() => (state.starred.length ? new Set(state.starred) : EMPTY_SET), [state.starred]);
  return { starred: starredSet, missing: state.missing, disabled: state.disabled, toggleStar };
}

export function useProjectPluginsPanel(project: Project, onClose: () => void, active = true) {
  const local = useCanManageHost();
  const [plugins, setPlugins] = useState<ListedPlugin[]>();
  const [available, setAvailable] = useState<AvailablePlugin[]>([]);
  const [market, setMarket] = useState<MarketPlugin[]>([]);
  const [marketLoading, setMarketLoading] = useState(false);
  const [starred, setStarred] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const loadSeq = useRef(0);
  const marketSeq = useRef(0);
  const [confirm, confirmDialog] = useConfirm();

  const load = useCallback(async () => {
    if (!active) return;
    const seq = ++loadSeq.current;
    try {
      const result = await projectClient(project.root).run("plugin_list", { all: true });
      if (loadSeq.current !== seq) return;
      const data = result.data as { plugins: ListedPlugin[]; available?: AvailablePlugin[]; starred?: string[] };
      const nextStarred = data.starred ?? [];
      const installedNames = new Set(data.plugins.map((plugin) => plugin.name));
      const bundledNames = new Set((data.available ?? []).map((plugin) => plugin.name));
      setPlugins(data.plugins);
      setAvailable(data.available ?? []);
      setStarred(nextStarred);
      setFailed(undefined);
      if (nextStarred.some((name) => !installedNames.has(name) && !bundledNames.has(name))) {
        const mseq = ++marketSeq.current;
        setMarketLoading(true);
        engine
          .run("plugin_market", {})
          .then((res) => {
            if (marketSeq.current === mseq) setMarket((res.data as { plugins?: MarketPlugin[] }).plugins ?? []);
          })
          .catch(() => {})
          .finally(() => {
            if (marketSeq.current === mseq) setMarketLoading(false);
          });
      }
    } catch (cause) {
      if (loadSeq.current === seq) setFailed(failure(cause));
    }
  }, [project.root, active]);

  const scheduleLoad = useCoalescedLoader(load);

  useEffect(() => {
    scheduleLoad();
  }, [scheduleLoad]);

  useEffect(() => {
    if (!active) return;
    return onNewEvents((event) => {
      if (event.type === "plugin.changed") scheduleLoad();
      if (event.type === "project.plugins" && (event.data as { project?: string }).project === project.root) scheduleLoad();
    });
  }, [project.root, active, scheduleLoad]);

  const toggle = async (name: string, nextStarred: boolean) => {
    setPending(name);
    setFailed(undefined);
    try {
      await projectClient(project.root).run("plugin_star", { name, starred: nextStarred }, { yes: true });
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    }
    setPending(undefined);
  };

  const enablePlugin = async (name: string) => {
    setPending(name);
    setFailed(undefined);
    try {
      await engine.run("plugin_enable", { name, enabled: true }, { yes: true });
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    }
    setPending(undefined);
  };

  const installPlugin = async (name: string, source: string, label: string) => {
    setPending(name);
    setFailed(undefined);
    try {
      await engine.run("plugin_add", { source });
      await load();
    } catch (cause) {
      if (cause instanceof ConfirmRequired) {
        const preview = cause.confirm.data as {
          version?: string;
          source?: string;
          replaces?: string;
          code?: boolean;
          programs?: string[];
          agents?: { id: string; title: string; command: string; args?: string[] }[];
          uses?: { name: string; command?: string }[];
          secrets?: string[];
          keyNotes?: Record<string, Words>;
          keyHosts?: Record<string, string[]>;
          reviewId?: string;
        };
        const secretLines = (preview?.secrets ?? []).map((key) => {
          const note = preview?.keyNotes?.[key] ? wordsIn(preview.keyNotes[key]) : "";
          const hosts = preview?.keyHosts?.[key]?.length ? t("plugins.keyHosts", { hosts: preview.keyHosts[key]!.join(", ") }) : "";
          return `${key}${note || hosts ? ` (${[note, hosts].filter(Boolean).join(" · ")})` : ""}`;
        });
        const agentLines = (preview?.agents ?? []).map((agent) => `${agent.title} (${[agent.command, ...(agent.args ?? [])].join(" ")})`);
        const lines = [
          preview?.version
            ? `${label} v${preview.version}${preview.source ? ` (${preview.source.replace(/^market:/, "")})` : ""}${preview.replaces ? ` · ${t("plugins.replace", { version: preview.replaces })}` : ""}`
            : label,
          ...(preview?.code ? [t("plugins.capNative")] : [t("plugins.noCode")]),
          ...(preview?.programs?.length ? [`${t("plugins.capProcesses")}: ${preview.programs.join(", ")}`] : []),
          ...(agentLines.length ? [`${t("plugins.capAgents")}: ${agentLines.join(", ")}`] : []),
          ...(preview?.uses?.length ? [`${t("plugins.capUses")}: ${preview.uses.map((each) => (each.command ? `omg ${each.command}` : each.name)).join(", ")}`] : []),
          ...(secretLines.length ? [`${t("plugins.keys")}: ${secretLines.join("; ")}`] : []),
        ];
        const ok = await confirm({
          title: label,
          description: lines.map((line, index) => (
            <span key={`${index}:${line}`} className="plugin-update-line">
              {line}
            </span>
          )),
          confirmLabel: preview?.replaces ? t("plugins.replace", { version: preview.replaces }) : t("projectPlugins.install"),
        });
        if (ok) {
          try {
            await engine.run("plugin_add", { source, ...(preview?.reviewId ? { reviewId: preview.reviewId } : {}) }, { yes: true });
            await load();
          } catch (inner) {
            setFailed(failure(inner));
          }
        }
      } else {
        setFailed(failure(cause));
      }
    }
    setPending(undefined);
  };

  const openPlugin = (name: string) => {
    onClose();
    navigate(`/plugins/${encodeURIComponent(name)}`);
  };

  const starredSet = useMemo(() => new Set(starred), [starred]);
  const installedByName = useMemo(() => new Map((plugins ?? []).filter((plugin) => !plugin.builtIn).map((plugin) => [plugin.name, plugin])), [plugins]);
  const availableByName = useMemo(() => new Map(available.map((plugin) => [plugin.name, plugin])), [available]);
  const marketByName = useMemo(() => {
    const map = new Map<string, MarketPlugin>();
    for (const item of market) {
      if (!map.has(item.name) || item.id.startsWith("ohmygame/")) map.set(item.name, item);
    }
    return map;
  }, [market]);

  interface NeededPlugin {
    kind: "disabled" | "missing";
    name: string;
    title: string;
    icon?: string;
    source?: string;
  }

  const needed: NeededPlugin[] = plugins
    ? starred.flatMap((name): NeededPlugin[] => {
        const installed = installedByName.get(name);
        if (installed && !installed.disabled) return [];
        if (installed?.disabled) return [{ kind: "disabled" as const, name, title: titleOf(installed), icon: installed.icon }];
        const bundled = availableByName.get(name);
        if (bundled) return [{ kind: "missing" as const, name, title: titleOf(bundled), icon: bundled.icon, source: bundled.source ?? bundled.name }];
        const indexed = marketByName.get(name);
        if (indexed) return [{ kind: "missing" as const, name, title: titleOf(indexed), icon: indexed.icon, source: `market:${indexed.id}` }];
        return [{ kind: "missing" as const, name, title: name }];
      })
    : [];

  const isOwnProjectPlugin = (plugin: ListedPlugin) =>
    Boolean(project.plugin && (plugin.name === project.pluginInfo?.name || (plugin.dev && plugin.source && within(project.root, plugin.source) !== undefined)));
  const toolPlugins = (plugins ?? []).filter(
    (plugin) => !plugin.builtIn && !plugin.disabled && !isOwnProjectPlugin(plugin) && (plugin.projectTool || starredSet.has(plugin.name)),
  );
  const starredRows = toolPlugins.filter((plugin) => starredSet.has(plugin.name));
  const unstarredRows = toolPlugins.filter((plugin) => !starredSet.has(plugin.name));
  const lowered = query.trim().toLowerCase();
  const filteredUnstarred = lowered
    ? unstarredRows.filter((plugin) => `${plugin.name} ${titleOf(plugin)} ${plugin.description ? wordsIn(plugin.description) : ""}`.toLowerCase().includes(lowered))
    : unstarredRows;

  const starButton = (name: string, label: string, isStarred: boolean) => (
    <button
      type="button"
      className={`project-plugin-star${isStarred ? " is-starred" : ""}`}
      disabled={pending !== undefined}
      aria-label={t(isStarred ? "projectPlugins.unstar" : "projectPlugins.star", { name: label })}
      aria-pressed={isStarred}
      title={t(isStarred ? "projectPlugins.unstar" : "projectPlugins.star", { name: label })}
      onClick={() => void toggle(name, !isStarred)}
    >
      {isStarred ? <StarBold size="md" /> : <Star size="md" />}
    </button>
  );

  const pluginRow = (plugin: ListedPlugin, isStarred: boolean) => {
    const label = titleOf(plugin);
    const meta = plugin.description ? wordsIn(plugin.description) : plugin.name;
    return (
      <div key={plugin.name} className="project-skill-row">
        <button type="button" className="project-skill-open" onClick={() => openPlugin(plugin.name)}>
          <PluginTile slug={plugin.name} name={label} icon={plugin.icon} />
          <span className="project-skill-text">
            <strong>{label}</strong>
            <small>{meta}</small>
          </span>
        </button>
        {starButton(plugin.name, label, isStarred)}
      </div>
    );
  };

  const footer = (
    <div className="project-skills-footer">
      <span className="project-skills-count">{plugins ? t("projectPlugins.count", { count: starred.length }) : ""}</span>
      <div className="project-skills-actions">
        <Button
          variant="ghost"
          onClick={() => {
            onClose();
            navigate("/plugins");
          }}
        >
          {t("projectPlugins.manage")}
        </Button>
        <Button onClick={onClose}>{t("common.close")}</Button>
      </div>
    </div>
  );

  const body = (
    <div className="project-skills-body">
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {!plugins && !failed ? <Loading /> : null}
      {plugins && !needed.length && !toolPlugins.length ? (
        <Empty
          title={t("projectPlugins.empty")}
          action={
            <Button
              onClick={() => {
                onClose();
                navigate("/plugins");
              }}
            >
              {t("projectPlugins.discover")}
            </Button>
          }
        />
      ) : null}
      {needed.length ? (
        <section className="project-skills-section" aria-label={t("projectPlugins.needed")}>
          <div className="project-plugins-head">
            <h3>{t("projectPlugins.needed")}</h3>
            {!local ? <span className="project-plugins-note">{t("plugins.onComputer")}</span> : null}
          </div>
          <div className="project-skills-list">
            {needed.map((item) => (
              <div key={item.name} className="project-skill-row">
                <div className="project-skill-open is-static">
                  <PluginTile slug={item.name} name={item.title} icon={item.icon} />
                  <span className="project-skill-text">
                    <strong>{item.title}</strong>
                    <small>
                      {t(
                        item.kind === "disabled"
                          ? "projectPlugins.disabledMeta"
                          : !item.source && !marketLoading
                            ? "projectPlugins.missingNoSource"
                            : "projectPlugins.missingMeta",
                      )}
                    </small>
                  </span>
                </div>
                <div className="project-plugin-actions">
                  {item.kind === "disabled" ? (
                    local ? (
                      <Button size="sm" disabled={pending !== undefined} onClick={() => void enablePlugin(item.name)}>
                        {t("projectPlugins.enable")}
                      </Button>
                    ) : null
                  ) : local && item.source ? (
                    <Button size="sm" variant="primary" disabled={pending !== undefined || marketLoading} onClick={() => void installPlugin(item.name, item.source!, item.title)}>
                      {t("projectPlugins.install")}
                    </Button>
                  ) : null}
                  {starButton(item.name, item.title, true)}
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}
      {starredRows.length ? (
        <section className="project-skills-section" aria-label={t("projectPlugins.starred")}>
          <h3>{t("projectPlugins.starred")}</h3>
          <div className="project-skills-list">{starredRows.map((plugin) => pluginRow(plugin, true))}</div>
        </section>
      ) : null}
      {unstarredRows.length ? (
        <section className="project-skills-section" aria-label={t("projectPlugins.installed")}>
          <div className="project-plugins-head">
            <h3>{t("projectPlugins.installed")}</h3>
            {unstarredRows.length > 5 ? (
              <label className="project-plugins-search">
                <Search size="xs" aria-hidden="true" />
                <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("projectPlugins.search")} />
              </label>
            ) : null}
          </div>
          {filteredUnstarred.length ? (
            <div className="project-skills-list">{filteredUnstarred.map((plugin) => pluginRow(plugin, false))}</div>
          ) : (
            <div className="dock-picker-empty">{t("plugins.noMatch")}</div>
          )}
        </section>
      ) : null}
    </div>
  );

  return { body, footer, count: plugins ? starred.length : undefined, description: t("projectPlugins.hint"), confirmDialog };
}
