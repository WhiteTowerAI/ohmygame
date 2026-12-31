// Project Plugins dialog, top-bar missing-plugins pill, and workspace hook: star plugins used in a project
// (`ohmygame.json` `plugins`, `omg plugin star <name> [--no-starred]`), and install or enable missing/disabled
// starred plugins individually or in one reviewed batch.
import { ConfirmRequired } from "@omg/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { openInNewWindow } from "../appearance.ts";
import { keepChoice, PLUGIN_NOTICE_DISMISSED_PREFIX, readChoice, useChoice } from "../choices.ts";
import { engine, onNewEvents, onResync, pluginTitle, type Project, projectClient, projectKind, useCanManageHost } from "../engine.ts";
import { t, type Words, wordsIn } from "../i18n.ts";
import { ChevronRight, Search, Sparkles, Spinner, Star, StarBold, X } from "../icons.ts";
import { within } from "../paths.ts";
import { PluginTile } from "../plugin-tile.tsx";
import { projectPath, useProjects } from "../shell.tsx";
import { Alert, Button, Dialog, Empty, Loading, Popover, useToast } from "../ui/index.ts";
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

export interface NeededPlugin {
  kind: "disabled" | "missing";
  name: string;
  title: string;
  description?: string;
  icon?: string;
  source?: string;
}

interface InstallPreview {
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
}

interface ReviewedInstall {
  name: string;
  label: string;
  source: string;
  preview: InstallPreview;
}

interface PendingReview {
  entries: ReviewedInstall[];
  toEnable: NeededPlugin[];
  unavailable: string[];
  resolve: (confirmed: boolean) => void;
}

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const titleOf = pluginTitle;
const EMPTY_SET: ReadonlySet<string> = new Set();

/** Parses a persisted comma-separated list of dismissed plugin names for one project. */
export function parseDismissedPlugins(raw: string | null | undefined): ReadonlySet<string> {
  if (!raw) return EMPTY_SET;
  const items = raw
    .split(",")
    .map((each) => each.trim())
    .filter(Boolean);
  return items.length ? new Set(items) : EMPTY_SET;
}

/** Serializes a set of dismissed plugin names in stable sorted order, or null when empty. */
export function serializeDismissedPlugins(names: Iterable<string>): string | null {
  const unique = [...new Set([...names].map((each) => each.trim()).filter(Boolean))].sort();
  return unique.length ? unique.join(",") : null;
}

/** True when at least one currently needed plugin has not been permanently dismissed for this project. */
export function hasUndismissedPlugins(needed: readonly Pick<NeededPlugin, "name">[], dismissed: ReadonlySet<string>): boolean {
  return needed.some((item) => !dismissed.has(item.name));
}

/** Summarizes the top-bar pill copy state (`missing` for missing or mixed plugins; `disabled` only when all are disabled). */
export function pluginPillSummary(needed: readonly Pick<NeededPlugin, "kind" | "title">[]): { mode: "missing" | "disabled"; count: number; singleName?: string } | undefined {
  if (!needed.length) return undefined;
  const mode = needed.every((item) => item.kind === "disabled") ? "disabled" : "missing";
  return { mode, count: needed.length, ...(needed.length === 1 ? { singleName: needed[0]!.title } : {}) };
}

/** Returns which header batch action applies when 2+ needed plugins can be installed or enabled on this computer. */
export function batchActionKind(needed: readonly Pick<NeededPlugin, "kind" | "source">[]): "install" | "enable" | "both" | undefined {
  const installable = needed.filter((item) => item.kind === "missing" && Boolean(item.source)).length;
  const disabled = needed.filter((item) => item.kind === "disabled").length;
  if (installable + disabled < 2) return undefined;
  if (installable > 0 && disabled > 0) return "both";
  return installable > 0 ? "install" : "enable";
}

function batchActionLabel(kind: ReturnType<typeof batchActionKind>): string | undefined {
  if (kind === "install") return t("projectPlugins.installAll");
  if (kind === "enable") return t("projectPlugins.enableAll");
  if (kind === "both") return t("projectPlugins.installAndEnable");
  return undefined;
}

function NeededPluginActions({
  item,
  local,
  busy,
  rowBusy,
  starSize,
  onEnable,
  onInstall,
  onUnstar,
}: {
  item: NeededPlugin;
  local: boolean;
  busy: boolean;
  rowBusy: boolean;
  starSize: "sm" | "md";
  onEnable: (name: string) => void;
  onInstall: (item: NeededPlugin) => void;
  onUnstar: (name: string) => void;
}) {
  return (
    <div className="project-plugin-actions">
      {item.kind === "disabled" ? (
        local ? (
          <Button size="sm" disabled={busy} icon={rowBusy ? <Spinner size="sm" /> : undefined} onClick={() => onEnable(item.name)}>
            {t("projectPlugins.enable")}
          </Button>
        ) : null
      ) : local && item.source ? (
        <Button size="sm" variant="primary" disabled={busy} icon={rowBusy ? <Spinner size="sm" /> : undefined} onClick={() => onInstall(item)}>
          {t("projectPlugins.install")}
        </Button>
      ) : null}
      <button
        type="button"
        className="project-plugin-star is-starred"
        disabled={busy}
        aria-label={t("projectPlugins.unstar", { name: item.title })}
        aria-pressed
        title={t("projectPlugins.unstar", { name: item.title })}
        onClick={() => onUnstar(item.name)}
      >
        <StarBold size={starSize} />
      </button>
    </div>
  );
}

/** Resolves missing and disabled starred plugins against installed, bundled, and market records. */
export function resolveNeededPlugins(
  starred: readonly string[],
  installedByName: ReadonlyMap<string, ListedPlugin>,
  availableByName: ReadonlyMap<string, AvailablePlugin>,
  marketByName: ReadonlyMap<string, MarketPlugin>,
): NeededPlugin[] {
  return starred.flatMap((name): NeededPlugin[] => {
    const installed = installedByName.get(name);
    if (installed && !installed.disabled) return [];
    if (installed?.disabled) {
      return [
        {
          kind: "disabled",
          name,
          title: titleOf(installed),
          ...(installed.description ? { description: wordsIn(installed.description) } : {}),
          icon: installed.icon,
        },
      ];
    }
    const bundled = availableByName.get(name);
    if (bundled) {
      return [
        {
          kind: "missing",
          name,
          title: titleOf(bundled),
          ...(bundled.description ? { description: wordsIn(bundled.description) } : {}),
          icon: bundled.icon,
          source: bundled.source ?? bundled.name,
        },
      ];
    }
    const indexed = marketByName.get(name);
    if (indexed) {
      return [
        {
          kind: "missing",
          name,
          title: titleOf(indexed),
          ...(indexed.description ? { description: wordsIn(indexed.description) } : {}),
          icon: indexed.icon,
          source: `market:${indexed.id}`,
        },
      ];
    }
    return [{ kind: "missing", name, title: name }];
  });
}

function indexMarketByName(market: readonly MarketPlugin[]): Map<string, MarketPlugin> {
  const map = new Map<string, MarketPlugin>();
  for (const item of market) {
    if (!map.has(item.name) || item.id.startsWith("ohmygame/")) map.set(item.name, item);
  }
  return map;
}

function formatPluginInstallLines(preview: InstallPreview | undefined, label: string): string[] {
  const secretLines = (preview?.secrets ?? []).map((key) => {
    const note = preview?.keyNotes?.[key] ? wordsIn(preview.keyNotes[key]) : "";
    const hosts = preview?.keyHosts?.[key]?.length ? t("plugins.keyHosts", { hosts: preview.keyHosts[key]!.join(", ") }) : "";
    return `${key}${note || hosts ? ` (${[note, hosts].filter(Boolean).join(" · ")})` : ""}`;
  });
  const agentLines = (preview?.agents ?? []).map((agent) => `${agent.title} (${[agent.command, ...(agent.args ?? [])].join(" ")})`);
  return [
    preview?.version
      ? `${label} v${preview.version}${preview.source ? ` (${preview.source.replace(/^market:/, "")})` : ""}${preview.replaces ? ` · ${t("plugins.replace", { version: preview.replaces })}` : ""}`
      : label,
    ...(preview?.code ? [t("plugins.capNative")] : [t("plugins.noCode")]),
    ...(preview?.programs?.length ? [`${t("plugins.capProcesses")}: ${preview.programs.join(", ")}`] : []),
    ...(agentLines.length ? [`${t("plugins.capAgents")}: ${agentLines.join(", ")}`] : []),
    ...(preview?.uses?.length ? [`${t("plugins.capUses")}: ${preview.uses.map((each) => (each.command ? `omg ${each.command}` : each.name)).join(", ")}`] : []),
    ...(secretLines.length ? [`${t("plugins.keys")}: ${secretLines.join("; ")}`] : []),
  ];
}

/** Shared install / enable / reviewed-batch actions for both the header pill popover and the Plugins & Skills dialog. */
function usePluginInstallActions(reload: () => Promise<void>) {
  const [pending, setPending] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const [review, setReview] = useState<PendingReview>();
  const latestReview = useRef(review);
  latestReview.current = review;
  useEffect(() => () => latestReview.current?.resolve(false), []);

  const askReview = useCallback(
    (entries: ReviewedInstall[], toEnable: NeededPlugin[] = [], unavailable: string[] = []) =>
      new Promise<boolean>((resolve) => {
        setReview((current) => {
          current?.resolve(false);
          return { entries, toEnable, unavailable, resolve };
        });
      }),
    [],
  );

  const settleReview = useCallback((confirmed: boolean) => {
    setReview((current) => {
      current?.resolve(confirmed);
      return undefined;
    });
  }, []);

  const enablePlugin = useCallback(
    async (name: string) => {
      setPending(name);
      setFailed(undefined);
      try {
        await engine.run("plugin_enable", { name, enabled: true }, { yes: true });
        await reload();
      } catch (cause) {
        setFailed(failure(cause));
      }
      setPending(undefined);
    },
    [reload],
  );

  const installPlugin = useCallback(
    async (item: NeededPlugin) => {
      if (!item.source) return;
      setPending(item.name);
      setFailed(undefined);
      try {
        await engine.run("plugin_add", { source: item.source });
        await reload();
      } catch (cause) {
        if (cause instanceof ConfirmRequired) {
          const preview = (cause.confirm.data as InstallPreview | undefined) ?? {};
          const ok = await askReview([{ name: item.name, label: item.title, source: item.source, preview }]);
          if (ok) {
            try {
              await engine.run("plugin_add", { source: item.source, ...(preview.reviewId ? { reviewId: preview.reviewId } : {}) }, { yes: true });
              await reload();
            } catch (inner) {
              setFailed(failure(inner));
            }
          }
        } else {
          setFailed(failure(cause));
        }
      }
      setPending(undefined);
    },
    [askReview, reload],
  );

  const applyAll = useCallback(
    async (items: readonly NeededPlugin[]) => {
      const installable = items.filter((item): item is NeededPlugin & { source: string } => item.kind === "missing" && Boolean(item.source));
      const toEnable = items.filter((item) => item.kind === "disabled");
      if (!installable.length && !toEnable.length) return;
      setPending("__all__");
      setFailed(undefined);
      try {
        const reviewed: ReviewedInstall[] = [];
        const unavailable: string[] = [];
        const previewErrors: string[] = [];
        let changed = false;

        if (installable.length) {
          const results = await Promise.all(
            installable.map(async (item) => {
              try {
                await engine.run("plugin_add", { source: item.source });
                return { kind: "done" as const, item };
              } catch (cause) {
                if (cause instanceof ConfirmRequired) {
                  return { kind: "confirm" as const, item, preview: (cause.confirm.data as InstallPreview | undefined) ?? {} };
                }
                return { kind: "error" as const, item, message: failure(cause) };
              }
            }),
          );
          for (const result of results) {
            if (result.kind === "done") changed = true;
            else if (result.kind === "confirm") reviewed.push({ name: result.item.name, label: result.item.title, source: result.item.source, preview: result.preview });
            else {
              unavailable.push(result.item.title);
              previewErrors.push(`${result.item.title}: ${result.message}`);
            }
          }
        }

        if (reviewed.length) {
          const ok = await askReview(reviewed, toEnable, unavailable);
          if (!ok) {
            if (changed) await reload();
            return;
          }
        } else if (previewErrors.length && !toEnable.length) {
          setFailed(previewErrors.join(" · "));
          if (changed) await reload();
          return;
        }

        const runErrors: string[] = [...previewErrors];
        for (const entry of reviewed) {
          try {
            await engine.run("plugin_add", { source: entry.source, ...(entry.preview.reviewId ? { reviewId: entry.preview.reviewId } : {}) }, { yes: true });
            changed = true;
          } catch (cause) {
            runErrors.push(`${entry.label}: ${failure(cause)}`);
          }
        }
        for (const item of toEnable) {
          try {
            await engine.run("plugin_enable", { name: item.name, enabled: true }, { yes: true });
            changed = true;
          } catch (cause) {
            runErrors.push(`${item.title}: ${failure(cause)}`);
          }
        }
        if (changed) await reload();
        if (runErrors.length) setFailed(runErrors.join(" · "));
      } finally {
        setPending(undefined);
      }
    },
    [askReview, reload],
  );

  const single = review && review.entries.length === 1 && !review.toEnable.length && !review.unavailable.length ? review.entries[0] : undefined;
  const dialogTitle = review
    ? review.entries.length === 1
      ? review.entries[0]!.label
      : t("projectPlugins.installReviewTitle", { count: review.entries.length })
    : "";
  const confirmLabel = single
    ? single.preview.replaces
      ? t("plugins.replace", { version: single.preview.replaces })
      : t("projectPlugins.install")
    : review?.toEnable.length
      ? t("projectPlugins.installAndEnable")
      : t("projectPlugins.installAll");

  const reviewDialog = (
    <Dialog
      open={Boolean(review)}
      size="sm"
      onClose={() => settleReview(false)}
      title={dialogTitle}
      description={
        single
          ? formatPluginInstallLines(single.preview, single.label).map((line, index) => (
              <span key={`${index}:${line}`} className="plugin-update-line">
                {line}
              </span>
            ))
          : undefined
      }
      footer={
        <>
          <Button onClick={() => settleReview(false)}>{t("common.cancel")}</Button>
          <Button variant="primary" autoFocus onClick={() => settleReview(true)}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {review && !single ? (
        <div className="project-plugin-review-list">
          {review.entries.map((entry) => (
            <div key={entry.name} className="project-plugin-review-card">
              {formatPluginInstallLines(entry.preview, entry.label).map((line, index) => (
                <span key={`${entry.name}:${index}`} className="plugin-update-line">
                  {line}
                </span>
              ))}
            </div>
          ))}
          {review.toEnable.length ? (
            <p className="project-plugin-review-note">
              {t("projectPlugins.installReviewAlsoEnable", {
                count: review.toEnable.length,
                names: review.toEnable.map((item) => item.title).join(", "),
              })}
            </p>
          ) : null}
          {review.unavailable.length ? (
            <p className="project-plugin-review-note">
              {t("projectPlugins.installReviewUnavailable", { names: review.unavailable.join(", ") })}
            </p>
          ) : null}
        </div>
      ) : null}
    </Dialog>
  );

  return {
    pending,
    confirming: Boolean(review),
    failed,
    clearFailed: useCallback(() => setFailed(undefined), []),
    enablePlugin,
    installPlugin,
    applyAll,
    reviewDialog,
  };
}

/** Live starred- and needed-plugin state for `root`, shared by the `+` panel picker, top-bar pill, and Plugins & Skills dialog. */
export function useProjectPlugins(root: string, active = true) {
  const [plugins, setPlugins] = useState<ListedPlugin[]>();
  const [available, setAvailable] = useState<AvailablePlugin[]>([]);
  const [market, setMarket] = useState<MarketPlugin[]>([]);
  const [marketLoading, setMarketLoading] = useState(false);
  const [starred, setStarred] = useState<string[]>([]);
  const [loadFailed, setLoadFailed] = useState<string>();
  const loadSeq = useRef(0);
  const marketSeq = useRef(0);
  const marketLoadedRef = useRef(false);
  const toast = useToast();

  const load = useCallback(async () => {
    if (!active) return;
    const seq = ++loadSeq.current;
    try {
      const first = await projectClient(root).run("plugin_list", {});
      if (loadSeq.current !== seq) return;
      let data = first.data as { plugins: ListedPlugin[]; available?: AvailablePlugin[]; starred?: string[] };
      let nextStarred = data.starred ?? [];
      let installedNames = new Set(data.plugins.filter((plugin) => !plugin.builtIn).map((plugin) => plugin.name));
      // Only escalate to `all: true` (which scans PATH/Registry for bundled tools) when a starred plugin is missing.
      if (nextStarred.some((name) => !installedNames.has(name))) {
        const full = await projectClient(root).run("plugin_list", { all: true });
        if (loadSeq.current !== seq) return;
        data = full.data as { plugins: ListedPlugin[]; available?: AvailablePlugin[]; starred?: string[] };
        nextStarred = data.starred ?? [];
        installedNames = new Set(data.plugins.filter((plugin) => !plugin.builtIn).map((plugin) => plugin.name));
      }
      const bundledNames = new Set((data.available ?? []).map((plugin) => plugin.name));
      setPlugins(data.plugins);
      setAvailable(data.available ?? []);
      setStarred(nextStarred);
      setLoadFailed(undefined);
      if (nextStarred.some((name) => !installedNames.has(name) && !bundledNames.has(name))) {
        if (!marketLoadedRef.current) {
          const mseq = ++marketSeq.current;
          setMarketLoading(true);
          engine
            .run("plugin_market", {})
            .then((res) => {
              if (marketSeq.current === mseq) {
                marketLoadedRef.current = true;
                setMarket((res.data as { plugins?: MarketPlugin[] }).plugins ?? []);
              }
            })
            .catch(() => {})
            .finally(() => {
              if (marketSeq.current === mseq) setMarketLoading(false);
            });
        }
      } else {
        marketSeq.current += 1;
        setMarketLoading(false);
      }
    } catch (cause) {
      if (loadSeq.current === seq) setLoadFailed(failure(cause));
    }
  }, [root, active]);

  const scheduleLoad = useCoalescedLoader(load);

  useEffect(() => {
    loadSeq.current += 1;
    marketSeq.current += 1;
    setMarketLoading(false);
    setPlugins(undefined);
    setAvailable([]);
    setStarred([]);
    setLoadFailed(undefined);
    if (active) scheduleLoad();
  }, [root, active, scheduleLoad]);

  useEffect(() => {
    if (!active) return;
    const stopEvents = onNewEvents((event) => {
      if (event.type === "plugin.changed") scheduleLoad();
      if (event.type === "project.plugins" && (event.data as { project?: string }).project === root) scheduleLoad();
    });
    const stopResync = onResync(() => {
      marketLoadedRef.current = false;
      scheduleLoad();
    });
    return () => {
      stopEvents();
      stopResync();
    };
  }, [root, active, scheduleLoad]);

  const toggleStar = useCallback(
    async (name: string, nextStarred: boolean, onError?: (message: string) => void) => {
      setStarred((prev) => (nextStarred ? (prev.includes(name) ? prev : [...prev, name]) : prev.filter((each) => each !== name)));
      if (nextStarred) {
        const dismissKey = `${PLUGIN_NOTICE_DISMISSED_PREFIX}${root}`;
        const dismissed = parseDismissedPlugins(readChoice(dismissKey));
        if (dismissed.has(name)) {
          const remaining = [...dismissed].filter((each) => each !== name);
          keepChoice(dismissKey, serializeDismissedPlugins(remaining));
        }
      }
      try {
        await projectClient(root).run("plugin_star", { name, starred: nextStarred }, { yes: true });
      } catch (cause) {
        const message = failure(cause);
        if (onError) onError(message);
        else toast({ title: message, tone: "danger" });
        await load();
      }
    },
    [root, load, toast],
  );

  const installedByName = useMemo(() => new Map((plugins ?? []).filter((plugin) => !plugin.builtIn).map((plugin) => [plugin.name, plugin])), [plugins]);
  const availableByName = useMemo(() => new Map(available.map((plugin) => [plugin.name, plugin])), [available]);
  const marketByName = useMemo(() => indexMarketByName(market), [market]);
  const needed = useMemo(
    () => (plugins ? resolveNeededPlugins(starred, installedByName, availableByName, marketByName) : []),
    [plugins, starred, installedByName, availableByName, marketByName],
  );
  const starredSet = useMemo(() => (starred.length ? new Set(starred) : EMPTY_SET), [starred]);

  return { plugins, starred: starredSet, starredCount: starred.length, needed, marketLoading, loadFailed, toggleStar, reload: load };
}

export type ProjectPluginsState = ReturnType<typeof useProjectPlugins>;

/** Top-bar compact capsule showing missing/disabled project plugins with an action-list Popover and persistent dismiss. */
export function ProjectPluginsPill({
  projectRoot,
  projectPlugins,
  onManageAll,
}: {
  projectRoot: string;
  projectPlugins: ProjectPluginsState;
  onManageAll: () => void;
}) {
  const local = useCanManageHost();
  const toast = useToast();
  const anchor = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const actions = usePluginInstallActions(projectPlugins.reload);
  const dismissKey = `${PLUGIN_NOTICE_DISMISSED_PREFIX}${projectRoot}`;
  const dismissedRaw = useChoice(dismissKey);
  const dismissed = useMemo(() => parseDismissedPlugins(dismissedRaw), [dismissedRaw]);
  const { needed, marketLoading, toggleStar } = projectPlugins;
  const visible = hasUndismissedPlugins(needed, dismissed);

  useEffect(() => {
    setOpen(false);
    actions.clearFailed();
  }, [projectRoot, actions.clearFailed]);

  useEffect(() => {
    if (!visible) setOpen(false);
  }, [visible]);

  const summary = useMemo(() => pluginPillSummary(needed), [needed]);
  const batchKind = useMemo(() => (local ? batchActionKind(needed) : undefined), [local, needed]);

  const dismissForever = useCallback(() => {
    const previous = dismissedRaw;
    const next = serializeDismissedPlugins([...dismissed, ...needed.map((item) => item.name)]);
    keepChoice(dismissKey, next);
    setOpen(false);
    toast({
      title: t("projectPlugins.dismissedToast"),
      action: {
        label: t("common.undo"),
        onClick: () => keepChoice(dismissKey, previous),
      },
    });
  }, [dismissKey, dismissed, dismissedRaw, needed, toast]);

  if (!visible || !summary) return actions.reviewDialog;

  const pillLabel =
    summary.mode === "disabled"
      ? summary.singleName
        ? t("projectPlugins.pillDisabledSingle", { name: summary.singleName })
        : t("projectPlugins.pillDisabledMany", { count: summary.count })
      : summary.singleName
        ? t("projectPlugins.pillMissingSingle", { name: summary.singleName })
        : t("projectPlugins.pillMissingMany", { count: summary.count });

  const headerTitle = summary.mode === "disabled" ? t("projectPlugins.disabledTitle") : t("projectPlugins.missingTitle");
  const batchLabel = batchActionLabel(batchKind);
  const isSingle = needed.length === 1;
  const busy = actions.pending !== undefined;

  return (
    <>
      <div ref={anchor} className={`project-plugins-pill${open ? " is-open" : ""}`}>
        <button
          type="button"
          className="project-plugins-pill-trigger"
          aria-haspopup="dialog"
          aria-expanded={open}
          title={pillLabel}
          onClick={() => setOpen((current) => !current)}
        >
          <span className="project-plugins-pill-icons" aria-hidden="true">
            {needed.slice(0, 3).map((item) => (
              <PluginTile key={item.name} slug={item.name} name={item.title} icon={item.icon} size="xs" />
            ))}
          </span>
          <span className="project-plugins-pill-label">{pillLabel}</span>
        </button>
        <button
          type="button"
          className="project-plugins-pill-close"
          disabled={busy}
          aria-label={t("projectPlugins.dontShowAgain")}
          title={t("projectPlugins.dontShowAgain")}
          onClick={(event) => {
            event.stopPropagation();
            dismissForever();
          }}
        >
          <X size="xs" aria-hidden="true" />
        </button>
      </div>
      <Popover
        open={open && !actions.confirming}
        onClose={() => setOpen(false)}
        anchor={anchor}
        placement="bottom-end"
        className="project-plugins-popover"
        label={headerTitle}
      >
        {!isSingle ? (
          <div className="project-plugins-popover-head">
            <span className="project-plugins-popover-title">
              {headerTitle}
              <span className="project-plugins-popover-count">{needed.length}</span>
            </span>
            {batchLabel ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || marketLoading}
                icon={actions.pending === "__all__" ? <Spinner size="sm" /> : undefined}
                onClick={() => void actions.applyAll(needed)}
              >
                {batchLabel}
              </Button>
            ) : !local ? (
              <span className="project-plugins-note">{t("plugins.onComputer")}</span>
            ) : null}
          </div>
        ) : !local ? (
          <div className="project-plugins-popover-note">{t("plugins.onComputer")}</div>
        ) : null}
        {actions.failed ? (
          <div className="project-plugins-popover-alert">
            <Alert tone="danger" title={actions.failed} />
          </div>
        ) : null}
        <div className={`project-plugins-popover-list${isSingle ? " is-single" : ""}`}>
          {needed.map((item) => {
            const rowBusy = actions.pending === item.name || actions.pending === "__all__";
            const missingNoSource = item.kind === "missing" && !item.source && !marketLoading;
            const statusText = t(
              item.kind === "disabled"
                ? "projectPlugins.disabledShort"
                : missingNoSource
                  ? "projectPlugins.notFoundShort"
                  : !item.source && marketLoading
                    ? "common.loading"
                    : "projectPlugins.notInstalledShort",
            );
            const subtitle = isSingle
              ? item.description || statusText
              : !local
                ? statusText
                : missingNoSource || (item.kind === "missing" && !item.source && marketLoading)
                  ? statusText
                  : undefined;
            return (
              <div key={item.name} className="project-plugins-popover-row">
                <div className="project-plugins-popover-info" title={item.description ?? item.title}>
                  <PluginTile slug={item.name} name={item.title} icon={item.icon} size={isSingle ? "md" : "sm"} />
                  <span className="project-plugins-popover-text">
                    <strong>{item.title}</strong>
                    {subtitle ? <small>{subtitle}</small> : null}
                  </span>
                </div>
                <NeededPluginActions
                  item={item}
                  local={local}
                  busy={busy}
                  rowBusy={rowBusy}
                  starSize="sm"
                  onEnable={(name) => void actions.enablePlugin(name)}
                  onInstall={(target) => void actions.installPlugin(target)}
                  onUnstar={(name) => void toggleStar(name, false)}
                />
              </div>
            );
          })}
        </div>
        <div className="project-plugins-popover-foot">
          <button type="button" className="project-plugins-popover-link" disabled={busy} onClick={dismissForever}>
            {t("projectPlugins.dontShowAgain")}
          </button>
          <button
            type="button"
            className="project-plugins-popover-link is-forward"
            onClick={() => {
              setOpen(false);
              onManageAll();
            }}
          >
            {t("projectPlugins.allPlugins")}
            <ChevronRight size="xs" aria-hidden="true" />
          </button>
        </div>
      </Popover>
      {actions.reviewDialog}
    </>
  );
}

export function useProjectPluginsPanel(project: Project, onClose: () => void, active = true) {
  const local = useCanManageHost();
  const allProjects = useProjects();
  const pluginStudios = useMemo(
    () => (allProjects ?? []).filter((each) => !each.missing && projectKind(each) === "plugin"),
    [allProjects],
  );
  const state = useProjectPlugins(project.root, active);
  const actions = usePluginInstallActions(state.reload);
  const [query, setQuery] = useState("");
  const [starring, setStarring] = useState<string>();
  const [starFailed, setStarFailed] = useState<string>();

  const toggle = async (name: string, nextStarred: boolean) => {
    setStarring(name);
    setStarFailed(undefined);
    actions.clearFailed();
    await state.toggleStar(name, nextStarred, setStarFailed);
    setStarring(undefined);
  };

  const openPlugin = (name: string) => {
    onClose();
    navigate(`/plugins/${encodeURIComponent(name)}`);
  };

  const { plugins, starred: starredSet, starredCount, needed, marketLoading, loadFailed } = state;
  const batchKind = useMemo(() => (local ? batchActionKind(needed) : undefined), [local, needed]);
  const batchLabel = batchActionLabel(batchKind);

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

  const busy = starring !== undefined || actions.pending !== undefined;
  const failed = actions.failed ?? starFailed ?? loadFailed;

  const starButton = (name: string, label: string, isStarred: boolean) => (
    <button
      type="button"
      className={`project-plugin-star${isStarred ? " is-starred" : ""}`}
      disabled={busy}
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
    const devStudio =
      local && plugin.dev && plugin.source
        ? pluginStudios.find((studio) => within(studio.root, plugin.source!) !== undefined)
        : undefined;
    return (
      <div key={plugin.name} className="project-skill-row">
        <button type="button" className="project-skill-open" onClick={() => openPlugin(plugin.name)}>
          <PluginTile slug={plugin.name} name={label} icon={plugin.icon} />
          <span className="project-skill-text">
            <strong>{label}</strong>
            <small>{meta}</small>
          </span>
        </button>
        <div className="project-skill-row-controls">
          {devStudio ? (
            <Button
              size="sm"
              variant="ghost"
              icon={<Sparkles size="xs" />}
              onClick={(event) => {
                onClose();
                if (event.metaKey || event.ctrlKey) void openInNewWindow(projectPath(devStudio));
                else navigate(projectPath(devStudio));
              }}
            >
              {t("plugins.editInStudio")}
            </Button>
          ) : null}
          {starButton(plugin.name, label, isStarred)}
        </div>
      </div>
    );
  };

  const footer = (
    <div className="project-skills-footer">
      <span className="project-skills-count">{plugins ? t("projectPlugins.count", { count: starredCount }) : ""}</span>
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
            {batchLabel ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || marketLoading}
                icon={actions.pending === "__all__" ? <Spinner size="sm" /> : undefined}
                onClick={() => void actions.applyAll(needed)}
              >
                {batchLabel}
              </Button>
            ) : !local ? (
              <span className="project-plugins-note">{t("plugins.onComputer")}</span>
            ) : null}
          </div>
          <div className="project-skills-list">
            {needed.map((item) => {
              const rowBusy = actions.pending === item.name || actions.pending === "__all__";
              return (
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
                  <NeededPluginActions
                    item={item}
                    local={local}
                    busy={busy}
                    rowBusy={rowBusy}
                    starSize="md"
                    onEnable={(name) => void actions.enablePlugin(name)}
                    onInstall={(target) => void actions.installPlugin(target)}
                    onUnstar={(name) => void toggle(name, false)}
                  />
                </div>
              );
            })}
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

  return { body, footer, count: plugins ? starredCount : undefined, description: t("projectPlugins.hint"), confirmDialog: actions.reviewDialog };
}
