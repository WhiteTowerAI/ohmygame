// Shared usage formatting, loader hook, and presentation blocks reused by Settings › Usage and Project Settings › Usage.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { engine } from "../engine.ts";
import { language, t } from "../i18n.ts";
import { CircleHelp, RefreshCw } from "../icons.ts";
import { money } from "../relay-store.ts";
import { Alert, Button, Empty, IconButton, Loading, SegmentedControl, Stat, Tooltip } from "../ui/index.ts";
import { failure, Group } from "./settings-shared.tsx";
import {
  hasUsageActivity,
  MEDIA_KINDS,
  pricingCoverage,
  RANGES,
  type Range,
  type Stats,
  summarize,
  summarizeMedia,
  tokensOf,
  type Totals,
  type UsageGroup,
} from "./usage-data.ts";

export const compact = (value: number) => new Intl.NumberFormat(language(), { notation: "compact", maximumFractionDigits: 1 }).format(value);
export const whole = (value: number) => new Intl.NumberFormat(language()).format(value);
export const dayName = (date: string) =>
  new Intl.DateTimeFormat(language(), { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));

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

export interface UsageStatsState {
  stats?: Stats;
  error?: string;
  loading: boolean;
  refreshing: boolean;
  reload: () => void;
}

/** Loads `usage_stats` (machine-wide or scoped to one project), with stale-response protection and lazy activation. */
export function useUsageStats(projectRoot?: string, enabled = true): UsageStatsState {
  const [result, setResult] = useState<{ root?: string; stats?: Stats; error?: string }>();
  const [refreshing, setRefreshing] = useState(false);
  const seq = useRef(0);

  const load = useCallback(
    (preserve: boolean) => {
      const request = ++seq.current;
      if (preserve) {
        setRefreshing(true);
      } else {
        setResult(undefined);
      }
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      engine.run("usage_stats", { timeZone, ...(projectRoot ? { project: projectRoot } : {}) }).then(
        (reply) => {
          if (request !== seq.current) return;
          setResult({ root: projectRoot, stats: reply.data as Stats });
          setRefreshing(false);
        },
        (cause: unknown) => {
          if (request !== seq.current) return;
          setResult((prev) => ({
            root: projectRoot,
            stats: preserve && prev && prev.root === projectRoot ? prev.stats : undefined,
            error: failure(cause),
          }));
          setRefreshing(false);
        },
      );
    },
    [projectRoot],
  );

  useEffect(() => {
    if (!enabled) return;
    load(false);
    return () => {
      seq.current++;
    };
  }, [enabled, load]);

  const settled = Boolean(result && result.root === projectRoot);
  const stats = settled ? result?.stats : undefined;
  const reload = useCallback(() => {
    if (!enabled) return;
    load(stats !== undefined);
  }, [enabled, load, stats]);

  return {
    stats,
    error: settled ? result?.error : undefined,
    loading: enabled && !settled,
    refreshing,
    reload,
  };
}

/** Estimated API value stat with explicit pricing-coverage note and tooltip explanation. */
export function ApiValueStat({ totals }: { totals: Totals }) {
  const coverage = pricingCoverage(totals);
  const value = coverage.state === "unavailable" ? "—" : money(totals.costUsd);
  const note =
    coverage.state === "complete"
      ? t("usage.apiValueNote")
      : coverage.state === "partial"
        ? t("usage.apiValuePartial", { priced: coverage.pricedTurns, total: coverage.totalTurns })
        : t("usage.apiValueUnavailable");
  return (
    <Stat
      label={
        <span className="usage-stat-label">
          <span>{t("usage.apiValue")}</span>
          <Tooltip content={t("usage.apiValueInfo")} placement="top">
            <button type="button" className="usage-help-btn" aria-label={t("usage.apiValueInfo")}>
              <CircleHelp size="xs" aria-hidden="true" />
            </button>
          </Tooltip>
        </span>
      }
      value={value}
      note={note}
    />
  );
}

/** Token & cost breakdown card (by model or by project), with optional click handler and expand toggle. */
export function Breakdown({
  title,
  groups,
  total,
  limit,
  onSelect,
}: {
  title: string;
  groups: UsageGroup[];
  total: number;
  limit?: number;
  onSelect?: (key: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!groups.length) return null;
  const capped = Boolean(limit && groups.length > limit);
  const shown = capped && !expanded ? groups.slice(0, limit) : groups;
  return (
    <Group title={title}>
      {shown.map((group) => {
        const tokens = tokensOf(group);
        const share = total > 0 && tokens > 0 ? (tokens / total) * 100 : 0;
        const coverage = pricingCoverage(group);
        const priceLabel = coverage.state !== "unavailable" && (group.costUsd > 0 || coverage.state === "complete") ? money(group.costUsd) : undefined;
        const detail = [group.detail, priceLabel].filter(Boolean).join(" · ");
        const content = (
          <>
            <div className="usage-row-name">
              <strong title={group.label}>{group.label}</strong>
              {detail ? <span>{detail}</span> : null}
            </div>
            <span className="usage-row-meter" aria-hidden="true">
              <span style={{ width: tokens > 0 ? `${Math.max(share, 1)}%` : "0%" }} />
            </span>
            <span className="usage-row-tokens" title={tokens > 0 ? whole(tokens) : priceLabel}>
              {tokens > 0 ? compact(tokens) : (priceLabel ?? "—")}
            </span>
            <span className="usage-row-share">{tokens > 0 && total > 0 ? (share < 1 ? "<1%" : `${Math.round(share)}%`) : "—"}</span>
          </>
        );
        return onSelect ? (
          <button type="button" className="usage-row is-interactive" key={group.key} onClick={() => onSelect(group.key)}>
            {content}
          </button>
        ) : (
          <div className="usage-row" key={group.key}>
            {content}
          </div>
        );
      })}
      {capped ? (
        <div className="usage-more">
          <Button size="sm" variant="ghost" onClick={() => setExpanded((open) => !open)}>
            {expanded ? t("usage.showFewer") : t("usage.showAll", { count: groups.length })}
          </Button>
        </div>
      ) : null}
    </Group>
  );
}

/** Media generation runs & model breakdown card. */
export function MediaUsage({ summary, limit = 8 }: { summary: ReturnType<typeof summarizeMedia>; limit?: number }) {
  const [expanded, setExpanded] = useState(false);
  const activeKinds = MEDIA_KINDS.filter((kind) => summary.byKind[kind] > 0);
  const capped = summary.models.length > limit;
  const shown = capped && !expanded ? summary.models.slice(0, limit) : summary.models;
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
      {shown.map((group) => {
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
      {capped ? (
        <div className="usage-more">
          <Button size="sm" variant="ghost" onClick={() => setExpanded((open) => !open)}>
            {expanded ? t("usage.showFewer") : t("usage.showAll", { count: summary.models.length })}
          </Button>
        </div>
      ) : null}
    </Group>
  );
}

/** Compact project-scoped usage report rendered inside Project Settings › Usage. */
export function ProjectUsagePanel({
  projectName,
  range,
  onRangeChange,
  state,
}: {
  projectName: string;
  range: Range;
  onRangeChange: (next: Range) => void;
  state: UsageStatsState;
}) {
  const { stats, error, loading, refreshing, reload } = state;
  const defaultModelLabel = t("usage.defaultModel");
  const summary = useMemo(() => (stats ? summarize(stats, range, defaultModelLabel) : undefined), [stats, range, defaultModelLabel]);
  const mediaSummary = useMemo(
    () => (stats?.mediaRows?.length ? summarizeMedia(stats.mediaRows, range, stats.today) : undefined),
    [stats, range],
  );
  const hasChat = Boolean(summary && hasUsageActivity(summary.totals));
  const hasMedia = Boolean(mediaSummary && mediaSummary.total > 0);
  const hasAnyHistory = Boolean(stats && (stats.rows.length > 0 || (stats.mediaRows?.length ?? 0) > 0));
  const totals = summary?.totals;
  const read = totals ? totals.input + totals.cacheRead + totals.cacheWrite : 0;
  const cachePct = read > 0 ? Math.round((totals!.cacheRead / read) * 100) : 0;

  return (
    <div className="project-usage">
      <div className="project-usage-head">
        <span className="project-usage-project" title={projectName}>
          {projectName}
        </span>
        <div className="project-usage-controls">
          <SegmentedControl<Range>
            size="sm"
            label={t("usage.range")}
            value={range}
            onChange={onRangeChange}
            options={RANGES.map((value) => ({ value, label: t(`usage.${value}`) }))}
          />
          <IconButton size="sm" label={t("common.refresh")} disabled={loading || refreshing} onClick={reload}>
            <RefreshCw size="sm" className={refreshing ? "spin" : undefined} />
          </IconButton>
        </div>
      </div>

      {error && stats ? (
        <Alert
          tone="danger"
          title={t("usage.failed", { message: error })}
          action={
            <Button size="sm" variant="secondary" onClick={reload}>
              {t("common.retry")}
            </Button>
          }
        />
      ) : null}

      {error && !stats ? (
        <Empty
          tone="error"
          title={t("usage.failed", { message: error })}
          action={
            <Button size="sm" onClick={reload}>
              {t("common.retry")}
            </Button>
          }
        />
      ) : loading || !summary || !totals ? (
        <div className="project-usage-loading">
          <Loading label={t("usage.loading")} />
        </div>
      ) : !hasChat && !hasMedia ? (
        <Empty title={hasAnyHistory ? t("usage.emptyRange") : t("usage.projectEmpty")} />
      ) : (
        <>
          {hasChat ? (
            <>
              <Group label={t("usage.title")}>
                <div className="usage-totals is-project">
                  <ApiValueStat totals={totals} />
                  <Stat
                    label={t("usage.total")}
                    value={compact(tokensOf(totals))}
                    note={totals.turns ? t(totals.turns === 1 ? "usage.turnsOne" : "usage.turns", { count: totals.turns }) : undefined}
                  />
                  <Stat
                    label={t("usage.time")}
                    value={totals.durationMs ? duration(totals.durationMs) : "—"}
                    note={
                      summary.activeDays > 0
                        ? t(summary.activeDays === 1 ? "usage.activeDaysOne" : "usage.activeDays", { count: summary.activeDays })
                        : undefined
                    }
                  />
                </div>
                {tokensOf(totals) > 0 ? (
                  <div className="project-usage-tokens-detail">
                    {totals.cacheRead > 0
                      ? t("usage.tokenSplit", { input: compact(read), percent: cachePct, output: compact(totals.output) })
                      : t("usage.tokenSplitPlain", { input: compact(read), output: compact(totals.output) })}
                  </div>
                ) : null}
              </Group>
              <Breakdown title={t("usage.byModel")} groups={summary.models} total={tokensOf(totals)} limit={6} />
            </>
          ) : null}
          {hasMedia && mediaSummary ? <MediaUsage summary={mediaSummary} limit={6} /> : null}
        </>
      )}
    </div>
  );
}
