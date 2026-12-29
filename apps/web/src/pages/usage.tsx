// Settings › Usage, as OhMyGame's (usage-stats.tsx), signed in or not: what agents used in chats on
// this computer (`omg chat usage`), the period's totals, a year of days as a heatmap with streaks, and the models and
// projects that used the most. The engine adds the turns up by day in this browser's time zone.
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { engine } from "../engine.ts";
import { language, t } from "../i18n.ts";
import { Share2 } from "../icons.ts";
import { pathName } from "../paths.ts";
import { Empty, IconButton, Loading, SegmentedControl, Select, Stat } from "../ui/index.ts";
import { useUser } from "./account.tsx";
import { Group } from "./settings-shared.tsx";
import { money } from "../relay-store.ts";
import { useChoiceValue } from "../choices.ts";
import { ColorSwatches, readUsageColor, saveUsageColor, usageColorValue, UsageShareDialog } from "./usage-card.tsx";

interface Totals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  turns: number;
  durationMs: number;
}

interface Row extends Totals {
  date: string;
  project: string;
  agent: string;
  model: string;
}

type MediaKind = "image" | "video" | "3d" | "audio";
const MEDIA_KINDS: readonly MediaKind[] = ["image", "video", "3d", "audio"];

export interface MediaRow {
  date: string;
  project: string;
  media: MediaKind;
  model: string;
  count: number;
  durationMs: number;
}

export interface Stats {
  rows: Row[];
  mediaRows?: MediaRow[];
  today: string;
  projects: { root: string; name: string }[];
  agents: Record<string, string>;
}

export type Range = "7d" | "30d" | "all";
export const RANGES: readonly Range[] = ["7d", "30d", "all"];

export interface UsageGroup extends Totals {
  key: string;
  label: string;
  detail?: string;
}

interface Cell {
  date: string;
  tokens: number;
  /** 0 for none, then 1–4 by its rank among the busy days. */
  level: 0 | 1 | 2 | 3 | 4;
  future: boolean;
}

const empty = (): Totals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, turns: 0, durationMs: 0 });
function add(target: Totals, value: Totals): Totals {
  target.input += value.input;
  target.output += value.output;
  target.cacheRead += value.cacheRead;
  target.cacheWrite += value.cacheWrite;
  target.costUsd += value.costUsd ?? 0;
  target.turns += value.turns;
  target.durationMs += value.durationMs;
  return target;
}
export const tokensOf = (value: Totals) => value.input + value.output + value.cacheRead + value.cacheWrite;

/** The calendar day `days` after `date`, both `YYYY-MM-DD`. */
function shift(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const moved = new Date(Date.UTC(year!, month! - 1, day! + days));
  return moved.toISOString().slice(0, 10);
}

export const startOf = (range: Range, today: string) => (range === "7d" ? shift(today, -6) : range === "30d" ? shift(today, -29) : undefined);

export function summarize(stats: Stats, range: Range) {
  const start = startOf(range, stats.today);
  const totals = empty();
  const models = new Map<string, UsageGroup>();
  const projects = new Map<string, UsageGroup>();
  const names = new Map(stats.projects.map((project) => [project.root, project.name]));
  const active = new Set<string>();
  for (const row of stats.rows) {
    if ((start && row.date < start) || row.date > stats.today) continue;
    add(totals, row);
    if (tokensOf(row) > 0) active.add(row.date);
    const agent = stats.agents[row.agent] ?? row.agent;
    const model = `${row.agent}/${row.model}`;
    if (!models.has(model)) models.set(model, { key: model, label: row.model || t("usage.defaultModel"), detail: agent, ...empty() });
    add(models.get(model)!, row);
    if (!projects.has(row.project)) projects.set(row.project, { key: row.project, label: names.get(row.project) ?? pathName(row.project), ...empty() });
    add(projects.get(row.project)!, row);
  }
  const busiest = (groups: Map<string, UsageGroup>) => [...groups.values()].filter((group) => tokensOf(group) > 0).sort((a, b) => tokensOf(b) - tokensOf(a));
  const activeDates = new Set(stats.rows.filter((row) => tokensOf(row) > 0 && row.date <= stats.today).map((row) => row.date));
  return { totals, models: busiest(models), projects: busiest(projects), activeDays: active.size, ...streaks(activeDates, stats.today) };
}

function streaks(active: Set<string>, today: string) {
  let longest = 0;
  for (const date of active) {
    if (active.has(shift(date, -1))) continue;
    let length = 1;
    while (active.has(shift(date, length))) length++;
    longest = Math.max(longest, length);
  }
  let day = active.has(today) ? today : shift(today, -1);
  let current = 0;
  while (active.has(day)) {
    current++;
    day = shift(day, -1);
  }
  return { current, longest };
}

/** 53 weeks, Sunday to Saturday, the last holding today; a day's level is its rank among the busy days shown. */
export function heatmap(rows: Row[], today: string, weeks = 53): Cell[][] {
  const days = new Map<string, number>();
  for (const row of rows) days.set(row.date, (days.get(row.date) ?? 0) + tokensOf(row));
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const first = shift(today, -(weeks - 1) * 7 - weekday);
  const busy: number[] = [];
  for (let index = 0; index < weeks * 7; index++) {
    const date = shift(first, index);
    const tokens = date <= today ? (days.get(date) ?? 0) : 0;
    if (tokens > 0) busy.push(tokens);
  }
  busy.sort((a, b) => a - b);
  // By rank, so one huge day doesn't flatten the rest.
  const level = (tokens: number): Cell["level"] => {
    if (tokens <= 0) return 0;
    if (busy.length < 2) return 4;
    let rank = busy.length - 1;
    while (rank > 0 && busy[rank]! > tokens) rank--;
    return Math.min(4, 1 + Math.floor((rank / (busy.length - 1)) * 4)) as Cell["level"];
  };
  return Array.from({ length: weeks }, (_, week) =>
    Array.from({ length: 7 }, (_, index) => {
      const date = shift(first, week * 7 + index);
      const future = date > today;
      const tokens = future ? 0 : (days.get(date) ?? 0);
      return { date, tokens, level: level(tokens), future };
    }),
  );
}

export const compact = (value: number) => new Intl.NumberFormat(language(), { notation: "compact", maximumFractionDigits: 1 }).format(value);
const whole = (value: number) => new Intl.NumberFormat(language()).format(value);
const dayName = (date: string) => new Intl.DateTimeFormat(language(), { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));

export function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return t("usage.underMinute");
  if (minutes < 60) return t("usage.minutes", { count: minutes });
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? t("usage.hoursMinutes", { hours, minutes: minutes % 60 }) : t("usage.hours", { count: hours });
}

function mediaDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return t("usage.mediaSeconds", { count: Math.max(1, seconds) });
  return duration(ms);
}

interface MediaModelGroup {
  key: string;
  label: string;
  media: MediaKind;
  count: number;
  durationMs: number;
}

function summarizeMedia(rows: readonly MediaRow[], range: Range, today: string, projectFilter: string) {
  const start = startOf(range, today);
  const byKind: Record<MediaKind, number> = { image: 0, video: 0, "3d": 0, audio: 0 };
  const models = new Map<string, MediaModelGroup>();
  let total = 0;
  let durationMs = 0;
  for (const row of rows) {
    if ((start && row.date < start) || row.date > today) continue;
    if (projectFilter && row.project !== projectFilter) continue;
    total += row.count;
    durationMs += row.durationMs;
    byKind[row.media] = (byKind[row.media] ?? 0) + row.count;
    const key = `${row.media}:${row.model}`;
    const existing = models.get(key) ?? { key, label: row.model, media: row.media, count: 0, durationMs: 0 };
    existing.count += row.count;
    existing.durationMs += row.durationMs;
    models.set(key, existing);
  }
  return { total, durationMs, byKind, models: [...models.values()].sort((a, b) => b.count - a.count) };
}

export function TokenUsage() {
  const user = useUser();
  const [stats, setStats] = useState<Stats>();
  const [error, setError] = useState<string>();
  const [range, setRange] = useState<Range>("30d");
  const [agentFilter, setAgentFilter] = useState("");
  const [projectFilter, setProjectFilter] = useState("");
  const color = useChoiceValue(readUsageColor);
  const [shareOpen, setShareOpen] = useState(false);
  const changeColor = saveUsageColor;
  // Narrower than a year of weeks (a phone), the heatmap scrolls; it starts at today.
  const map = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    engine.run("usage_stats", { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }).then(
      (result) => live && setStats(result.data as Stats),
      (cause: unknown) => live && setError(cause instanceof Error ? cause.message : String(cause)),
    );
    return () => {
      live = false;
    };
  }, []);
  const agentOptions = useMemo(() => {
    if (!stats) return [];
    const seen = new Set(stats.rows.map((row) => row.agent));
    return [...seen].map((id) => ({ value: id, label: stats.agents[id] ?? id })).sort((a, b) => a.label.localeCompare(b.label));
  }, [stats]);
  const projectOptions = useMemo(() => {
    if (!stats) return [];
    const names = new Map(stats.projects.map((project) => [project.root, project.name]));
    const seen = new Set([...stats.rows.map((row) => row.project), ...(stats.mediaRows ?? []).map((row) => row.project)]);
    return [...seen].map((root) => ({ value: root, label: names.get(root) ?? pathName(root) })).sort((a, b) => a.label.localeCompare(b.label));
  }, [stats]);
  const filteredStats = useMemo<Stats | undefined>(() => {
    if (!stats) return undefined;
    if (!agentFilter && !projectFilter) return stats;
    return {
      ...stats,
      rows: stats.rows.filter((row) => (!agentFilter || row.agent === agentFilter) && (!projectFilter || row.project === projectFilter)),
    };
  }, [stats, agentFilter, projectFilter]);
  const summary = useMemo(() => (filteredStats ? summarize(filteredStats, range) : undefined), [filteredStats, range]);
  const weeks = useMemo(() => (filteredStats ? heatmap(filteredStats.rows, filteredStats.today) : undefined), [filteredStats]);
  const mediaSummary = useMemo(() => (stats?.mediaRows?.length ? summarizeMedia(stats.mediaRows, range, stats.today, projectFilter) : undefined), [stats, range, projectFilter]);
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
  const used = !!summary && (tokensOf(summary.totals) > 0 || summary.totals.turns > 0);
  const start = stats ? startOf(range, stats.today) : undefined;
  const { totals } = summary ?? { totals: empty() };
  const read = totals.input + totals.cacheRead + totals.cacheWrite;
  const showFilters = agentOptions.length > 1 || projectOptions.length > 1;

  return (
    <div className="usage" style={{ "--usage-color": usageColorValue(color) } as CSSProperties}>
      <Group
        title={t("usage.title")}
        actions={
          <div className="usage-actions">
            <SegmentedControl<Range> size="sm" label={t("usage.range")} value={range} onChange={setRange} options={RANGES.map((value) => ({ value, label: t(`usage.${value}`) }))} />
            <IconButton size="sm" label={t("usage.share.open")} disabled={!filteredStats || !used} onClick={() => setShareOpen(true)}>
              <Share2 size="sm" />
            </IconButton>
          </div>
        }
      >
        {error ? (
          <Empty tone="error" title={t("usage.failed", { message: error })} />
        ) : !summary || !weeks || !stats ? (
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
                {projectOptions.length > 1 ? (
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
                <Stat label={t("usage.total")} value={compact(tokensOf(totals))} note={totals.turns ? t(totals.turns === 1 ? "usage.turnsOne" : "usage.turns", { count: totals.turns }) : undefined} />
                <Stat label={t("usage.input")} value={compact(read)} note={read ? t("usage.cacheHit", { percent: Math.round((totals.cacheRead / read) * 100) }) : undefined} />
                <Stat label={t("usage.output")} value={compact(totals.output)} />
                <Stat label={t("usage.time")} value={totals.durationMs ? duration(totals.durationMs) : "—"} note={totals.turns && totals.durationMs ? t("usage.perTurn", { duration: duration(totals.durationMs / totals.turns) }) : undefined} />
                {totals.costUsd > 0 ? <Stat label={t("usage.apiValue")} value={money(totals.costUsd)} note={t("usage.apiValueNote")} /> : null}
              </div>
            ) : (
              <Empty title={stats.rows.length ? t("usage.emptyRange") : t("usage.empty")} />
            )}
            <div className="usage-heatmap-section">
              <div className="usage-heatmap-head">
                <span>{t("usage.pastYear")}</span>
                <span className="usage-heatmap-facts">
                  <span>{t(summary.current === 1 ? "usage.currentStreakOne" : "usage.currentStreak", { count: summary.current })}</span>
                  <span>{t(summary.longest === 1 ? "usage.longestStreakOne" : "usage.longestStreak", { count: summary.longest })}</span>
                </span>
              </div>
              <div ref={map} className="usage-heatmap" role="img" aria-label={t(yearActiveDays === 1 ? "usage.heatmapOne" : "usage.heatmap", { count: yearActiveDays })}>
                {weeks.map((week) => (
                  <div className="usage-heatmap-week" key={week[0]!.date}>
                    {week.map((cell) => (
                      <span
                        key={cell.date}
                        className={`usage-heatmap-cell is-level-${cell.level}${cell.future ? " is-future" : ""}${start && cell.date >= start && !cell.future ? " is-in-range" : ""}`}
                        data-tooltip={cell.future ? undefined : cell.tokens ? t("usage.dayTokens", { date: dayName(cell.date), tokens: whole(cell.tokens) }) : t("usage.dayNone", { date: dayName(cell.date) })}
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
          {!projectFilter ? <Breakdown title={t("usage.byProject")} groups={summary.projects.slice(0, 8)} total={tokensOf(totals)} /> : null}
        </>
      ) : null}
      {mediaSummary && mediaSummary.total > 0 ? <MediaUsage summary={mediaSummary} /> : null}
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

function MediaUsage({ summary }: { summary: ReturnType<typeof summarizeMedia> }) {
  const activeKinds = MEDIA_KINDS.filter((kind) => summary.byKind[kind] > 0);
  return (
    <Group title={t("usage.mediaTitle")}>
      <div className="usage-totals">
        <Stat
          label={t("usage.mediaTotal")}
          value={whole(summary.total)}
          note={summary.durationMs ? t("usage.mediaPerRun", { duration: mediaDuration(summary.durationMs / summary.total) }) : undefined}
        />
        {activeKinds.map((kind) => (
          <Stat key={kind} label={t(`usage.mediaKind.${kind}`)} value={whole(summary.byKind[kind])} />
        ))}
      </div>
      {summary.models.slice(0, 8).map((group) => {
        const share = summary.total ? (group.count / summary.total) * 100 : 0;
        const avg = group.durationMs ? mediaDuration(group.durationMs / group.count) : undefined;
        return (
          <div className="usage-row" key={group.key}>
            <div className="usage-row-name">
              <strong title={group.label}>{group.label}</strong>
              <span>{[t(`usage.mediaKind.${group.media}`), avg].filter(Boolean).join(" · ")}</span>
            </div>
            <span className="usage-row-meter" aria-hidden="true">
              <span style={{ width: `${Math.max(share, 1)}%` }} />
            </span>
            <span className="usage-row-tokens">{t(group.count === 1 ? "usage.mediaRunsOne" : "usage.mediaRuns", { count: group.count })}</span>
            <span className="usage-row-share">{share < 1 ? "<1%" : `${Math.round(share)}%`}</span>
          </div>
        );
      })}
    </Group>
  );
}

function Breakdown({ title, groups, total }: { title: string; groups: UsageGroup[]; total: number }) {
  if (!groups.length) return null;
  return (
    <Group title={title}>
      {groups.map((group) => {
        const tokens = tokensOf(group);
        const share = total ? (tokens / total) * 100 : 0;
        const detail = [group.detail, group.costUsd > 0 ? money(group.costUsd) : undefined].filter(Boolean).join(" · ");
        return (
          <div className="usage-row" key={group.key}>
            <div className="usage-row-name">
              <strong title={group.label}>{group.label}</strong>
              {detail ? <span>{detail}</span> : null}
            </div>
            <span className="usage-row-meter" aria-hidden="true">
              <span style={{ width: `${Math.max(share, 1)}%` }} />
            </span>
            <span className="usage-row-tokens" title={whole(tokens)}>
              {compact(tokens)}
            </span>
            <span className="usage-row-share">{share < 1 ? "<1%" : `${Math.round(share)}%`}</span>
          </div>
        );
      })}
    </Group>
  );
}
