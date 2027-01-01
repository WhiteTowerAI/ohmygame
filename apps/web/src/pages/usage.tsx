// Settings › Usage, as OhMyGame's (usage-stats.tsx), signed in or not: what agents used in chats on
// this computer (`omg chat usage`), the period's totals, a year of days as a heatmap with streaks, and the models and
// projects that used the most. The engine adds the turns up by day in this browser's time zone.
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { t } from "../i18n.ts";
import { Share2 } from "../icons.ts";
import { pathName } from "../paths.ts";
import { Button, Empty, IconButton, Loading, SegmentedControl, Select, Stat } from "../ui/index.ts";
import { useUser } from "./account.tsx";
import { Group } from "./settings-shared.tsx";
import { useChoiceValue } from "../choices.ts";
import { ColorSwatches, readUsageColor, saveUsageColor, usageColorValue, UsageShareDialog } from "./usage-card.tsx";
import {
  consumeGlobalUsageTarget,
  empty,
  hasUsageActivity,
  heatmap,
  RANGES,
  type Range,
  startOf,
  type Stats,
  summarize,
  summarizeMedia,
  tokensOf,
} from "./usage-data.ts";
import { ApiValueStat, Breakdown, compact, dayName, duration, MediaUsage, useUsageStats, whole } from "./usage-summary.tsx";

export function TokenUsage() {
  const user = useUser();
  const initialTarget = useRef(consumeGlobalUsageTarget());
  const { stats, error, loading, reload } = useUsageStats();
  const [range, setRange] = useState<Range>(() => initialTarget.current?.range ?? "30d");
  const [agentFilter, setAgentFilter] = useState("");
  const [projectFilter, setProjectFilter] = useState(() => initialTarget.current?.project ?? "");
  const color = useChoiceValue(readUsageColor);
  const [shareOpen, setShareOpen] = useState(false);
  const changeColor = saveUsageColor;
  // Narrower than a year of weeks (a phone), the heatmap scrolls; it starts at today.
  const map = useRef<HTMLDivElement>(null);

  const agentOptions = useMemo(() => {
    if (!stats) return [];
    const seen = new Set(stats.rows.map((row) => row.agent));
    return [...seen].map((id) => ({ value: id, label: stats.agents[id] ?? id })).sort((a, b) => a.label.localeCompare(b.label));
  }, [stats]);
  const projectOptions = useMemo(() => {
    if (!stats) return [];
    const names = new Map(stats.projects.map((project) => [project.root, project.name]));
    const seen = new Set([...stats.rows.map((row) => row.project), ...(stats.mediaRows ?? []).map((row) => row.project)]);
    // Keep a deep-linked registered project selectable even when it has zero recorded usage so its empty state stays scoped.
    if (projectFilter && names.has(projectFilter)) seen.add(projectFilter);
    return [...seen].map((root) => ({ value: root, label: names.get(root) ?? pathName(root) })).sort((a, b) => a.label.localeCompare(b.label));
  }, [stats, projectFilter]);

  // Only clear a pre-selected project filter if it is neither in usage rows nor in registered projects.
  useEffect(() => {
    if (!stats || !projectFilter) return;
    if (!projectOptions.some((option) => option.value === projectFilter)) setProjectFilter("");
  }, [stats, projectFilter, projectOptions]);

  const filteredStats = useMemo<Stats | undefined>(() => {
    if (!stats) return undefined;
    if (!agentFilter && !projectFilter) return stats;
    return {
      ...stats,
      rows: stats.rows.filter((row) => (!agentFilter || row.agent === agentFilter) && (!projectFilter || row.project === projectFilter)),
    };
  }, [stats, agentFilter, projectFilter]);
  const defaultModelLabel = t("usage.defaultModel");
  const summary = useMemo(() => (filteredStats ? summarize(filteredStats, range, defaultModelLabel) : undefined), [filteredStats, range, defaultModelLabel]);
  const weeks = useMemo(() => (filteredStats ? heatmap(filteredStats.rows, filteredStats.today) : undefined), [filteredStats]);
  const mediaSummary = useMemo(
    () => (stats?.mediaRows?.length ? summarizeMedia(stats.mediaRows, range, stats.today, projectFilter) : undefined),
    [stats, range, projectFilter],
  );
  const yearActiveDays = useMemo(() => weeks?.reduce((sum, week) => sum + week.filter((cell) => !cell.future && cell.tokens > 0).length, 0) ?? 0, [weeks]);
  useEffect(() => {
    const element = map.current;
    if (!element) return;
    const toToday = () => (element.scrollLeft = element.scrollWidth);
    toToday();
    const resized = new ResizeObserver(toToday);
    resized.observe(element);
    return () => resized.disconnect();
  }, [weeks]);
  const used = Boolean(summary && hasUsageActivity(summary.totals));
  const hasMedia = Boolean(mediaSummary && mediaSummary.total > 0);
  const start = stats ? startOf(range, stats.today) : undefined;
  const { totals } = summary ?? { totals: empty() };
  const read = totals.input + totals.cacheRead + totals.cacheWrite;
  const showFilters = agentOptions.length > 1 || projectOptions.length > 1 || Boolean(projectFilter);

  return (
    <div className="usage" style={{ "--usage-color": usageColorValue(color) } as CSSProperties}>
      <Group
        title={t("usage.title")}
        actions={
          <div className="usage-actions">
            <SegmentedControl<Range>
              size="sm"
              label={t("usage.range")}
              value={range}
              onChange={setRange}
              options={RANGES.map((value) => ({ value, label: t(`usage.${value}`) }))}
            />
            <IconButton size="sm" label={t("usage.share.open")} disabled={!filteredStats || !used} onClick={() => setShareOpen(true)}>
              <Share2 size="sm" />
            </IconButton>
          </div>
        }
      >
        {error ? (
          <Empty
            tone="error"
            title={t("usage.failed", { message: error })}
            action={
              <Button size="sm" onClick={reload}>
                {t("common.retry")}
              </Button>
            }
          />
        ) : loading || !summary || !weeks || !stats ? (
          <Loading label={t("usage.loading")} />
        ) : (
          <>
            {showFilters ? (
              <div className="usage-filters">
                {agentOptions.length > 1 ? (
                  <Select
                    size="sm"
                    label={t("usage.filterAgent")}
                    value={agentFilter}
                    onChange={setAgentFilter}
                    options={[{ value: "", label: t("usage.allAgents") }, ...agentOptions]}
                  />
                ) : null}
                {projectOptions.length > 1 || Boolean(projectFilter) ? (
                  <Select
                    size="sm"
                    label={t("usage.filterProject")}
                    value={projectFilter}
                    onChange={setProjectFilter}
                    options={[{ value: "", label: t("usage.allProjects") }, ...projectOptions]}
                  />
                ) : null}
              </div>
            ) : null}
            {used ? (
              <div className="usage-totals">
                <Stat
                  label={t("usage.total")}
                  value={compact(tokensOf(totals))}
                  note={totals.turns ? t(totals.turns === 1 ? "usage.turnsOne" : "usage.turns", { count: totals.turns }) : undefined}
                />
                <Stat
                  label={t("usage.input")}
                  value={compact(read)}
                  note={read ? t("usage.cacheHit", { percent: Math.round((totals.cacheRead / read) * 100) }) : undefined}
                />
                <Stat label={t("usage.output")} value={compact(totals.output)} />
                <Stat
                  label={t("usage.time")}
                  value={totals.durationMs ? duration(totals.durationMs) : "—"}
                  note={totals.turns && totals.durationMs ? t("usage.perTurn", { duration: duration(totals.durationMs / totals.turns) }) : undefined}
                />
                <ApiValueStat totals={totals} />
              </div>
            ) : (
              <Empty
                title={
                  hasMedia
                    ? t("usage.projectChatEmpty")
                    : filteredStats?.rows.length
                      ? t("usage.emptyRange")
                      : projectFilter
                        ? t("usage.projectEmpty")
                        : t("usage.empty")
                }
              />
            )}
            <div className="usage-heatmap-section">
              <div className="usage-heatmap-head">
                <span>{t("usage.pastYear")}</span>
                <span className="usage-heatmap-facts">
                  <span>{t(summary.current === 1 ? "usage.currentStreakOne" : "usage.currentStreak", { count: summary.current })}</span>
                  <span>{t(summary.longest === 1 ? "usage.longestStreakOne" : "usage.longestStreak", { count: summary.longest })}</span>
                </span>
              </div>
              <div
                ref={map}
                className="usage-heatmap"
                role="img"
                aria-label={t(yearActiveDays === 1 ? "usage.heatmapOne" : "usage.heatmap", { count: yearActiveDays })}
              >
                {weeks.map((week) => (
                  <div className="usage-heatmap-week" key={week[0]!.date}>
                    {week.map((cell) => (
                      <span
                        key={cell.date}
                        className={`usage-heatmap-cell is-level-${cell.level}${cell.future ? " is-future" : ""}${start && cell.date >= start && !cell.future ? " is-in-range" : ""}`}
                        data-tooltip={
                          cell.future
                            ? undefined
                            : cell.tokens
                              ? t("usage.dayTokens", { date: dayName(cell.date), tokens: whole(cell.tokens) })
                              : t("usage.dayNone", { date: dayName(cell.date) })
                        }
                      />
                    ))}
                  </div>
                ))}
              </div>
              <div className="usage-heatmap-foot">
                <ColorSwatches value={color} onChange={changeColor} />
                <div className="usage-heatmap-legend" aria-hidden="true">
                  <span>{t("usage.less")}</span>
                  {([0, 1, 2, 3, 4] as const).map((level) => (
                    <span key={level} className={`usage-heatmap-cell is-level-${level}`} />
                  ))}
                  <span>{t("usage.more")}</span>
                </div>
              </div>
            </div>
          </>
        )}
      </Group>
      {summary && used ? (
        <>
          <Breakdown title={t("usage.byModel")} groups={summary.models} total={tokensOf(totals)} />
          {!projectFilter ? (
            <Breakdown
              title={t("usage.byProject")}
              groups={summary.projects}
              total={tokensOf(totals)}
              limit={8}
              onSelect={projectOptions.length > 1 ? setProjectFilter : undefined}
            />
          ) : null}
        </>
      ) : null}
      {hasMedia && mediaSummary ? <MediaUsage summary={mediaSummary} /> : null}
      {filteredStats ? (
        <UsageShareDialog
          open={shareOpen}
          onClose={() => setShareOpen(false)}
          stats={filteredStats}
          range={range}
          color={color}
          onColor={changeColor}
          user={user}
        />
      ) : null}
    </div>
  );
}
