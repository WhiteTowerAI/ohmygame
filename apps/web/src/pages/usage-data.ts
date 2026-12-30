// Pure domain types, aggregation, pricing coverage, and navigation handoff shared by Settings › Usage and Project Settings › Usage.
import { pathName } from "../paths.ts";

export interface UsagePricing {
  reportedTurns: number;
  estimatedTurns: number;
  unpricedTurns: number;
}

export interface Totals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  turns: number;
  durationMs: number;
  pricing: UsagePricing;
}

export interface Row {
  date: string;
  project: string;
  agent: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  turns: number;
  durationMs: number;
  pricing?: UsagePricing;
}

export type MediaKind = "image" | "video" | "3d" | "audio";
export const MEDIA_KINDS: readonly MediaKind[] = ["image", "video", "3d", "audio"];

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

interface MediaModelGroup {
  key: string;
  label: string;
  media: MediaKind;
  count: number;
  durationMs: number;
}

interface Cell {
  date: string;
  tokens: number;
  /** 0 for none, then 1–4 by its rank among the busy days. */
  level: 0 | 1 | 2 | 3 | 4;
  future: boolean;
}

interface PricingCoverage {
  state: "complete" | "partial" | "unavailable";
  pricedTurns: number;
  totalTurns: number;
  unpricedTurns: number;
}

const emptyPricing = (): UsagePricing => ({ reportedTurns: 0, estimatedTurns: 0, unpricedTurns: 0 });

function inferPricing(row: Pick<Row, "turns" | "costUsd" | "pricing">): UsagePricing {
  if (row.pricing) return row.pricing;
  // Fallback if an older engine or synthetic fixture omits `pricing`.
  if (row.costUsd > 0) return { reportedTurns: row.turns, estimatedTurns: 0, unpricedTurns: 0 };
  return { reportedTurns: 0, estimatedTurns: 0, unpricedTurns: row.turns };
}

export const empty = (): Totals => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  costUsd: 0,
  turns: 0,
  durationMs: 0,
  pricing: emptyPricing(),
});

function add(target: Totals, value: Omit<Totals, "pricing"> & { pricing?: UsagePricing }): Totals {
  target.input += value.input;
  target.output += value.output;
  target.cacheRead += value.cacheRead;
  target.cacheWrite += value.cacheWrite;
  target.costUsd += value.costUsd ?? 0;
  target.turns += value.turns;
  target.durationMs += value.durationMs;
  const pricing = inferPricing(value);
  target.pricing.reportedTurns += pricing.reportedTurns;
  target.pricing.estimatedTurns += pricing.estimatedTurns;
  target.pricing.unpricedTurns += pricing.unpricedTurns;
  return target;
}

export const tokensOf = (value: Pick<Totals, "input" | "output" | "cacheRead" | "cacheWrite">) =>
  value.input + value.output + value.cacheRead + value.cacheWrite;

export const hasUsageActivity = (value: Pick<Totals, "input" | "output" | "cacheRead" | "cacheWrite" | "costUsd" | "turns">) =>
  tokensOf(value) > 0 || value.costUsd > 0 || value.turns > 0;

export function pricingCoverage(totals: Pick<Totals, "turns" | "pricing">): PricingCoverage {
  const pricedTurns = totals.pricing.reportedTurns + totals.pricing.estimatedTurns;
  const totalTurns = pricedTurns + totals.pricing.unpricedTurns || totals.turns;
  const unpricedTurns = Math.max(0, totalTurns - pricedTurns);
  if (totalTurns <= 0) return { state: "unavailable", pricedTurns: 0, totalTurns: 0, unpricedTurns: 0 };
  if (pricedTurns <= 0) return { state: "unavailable", pricedTurns: 0, totalTurns, unpricedTurns: totalTurns };
  if (unpricedTurns > 0) return { state: "partial", pricedTurns, totalTurns, unpricedTurns };
  return { state: "complete", pricedTurns, totalTurns, unpricedTurns: 0 };
}

/** The calendar day `days` after `date`, both `YYYY-MM-DD`. */
function shift(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const moved = new Date(Date.UTC(year!, month! - 1, day! + days));
  return moved.toISOString().slice(0, 10);
}

export const startOf = (range: Range, today: string) =>
  range === "7d" ? shift(today, -6) : range === "30d" ? shift(today, -29) : undefined;

export function summarize(stats: Stats, range: Range, defaultModelLabel = "Default model") {
  const start = startOf(range, stats.today);
  const totals = empty();
  const models = new Map<string, UsageGroup>();
  const projects = new Map<string, UsageGroup>();
  const names = new Map(stats.projects.map((project) => [project.root, project.name]));
  const active = new Set<string>();
  for (const row of stats.rows) {
    if ((start && row.date < start) || row.date > stats.today) continue;
    add(totals, row);
    if (hasUsageActivity(row)) active.add(row.date);
    const agent = stats.agents[row.agent] ?? row.agent;
    const model = `${row.agent}/${row.model}`;
    if (!models.has(model)) models.set(model, { key: model, label: row.model || defaultModelLabel, detail: agent, ...empty() });
    add(models.get(model)!, row);
    if (!projects.has(row.project)) {
      projects.set(row.project, { key: row.project, label: names.get(row.project) ?? pathName(row.project), ...empty() });
    }
    add(projects.get(row.project)!, row);
  }
  const busiest = (groups: Map<string, UsageGroup>) =>
    [...groups.values()]
      .filter((group) => hasUsageActivity(group))
      .sort((a, b) => tokensOf(b) - tokensOf(a) || b.costUsd - a.costUsd || b.turns - a.turns);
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

export function summarizeMedia(rows: readonly MediaRow[], range: Range, today: string, projectFilter = "") {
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

// One-shot in-memory handoff from Project Settings › Usage to Settings › Usage without leaking OS paths into URLs.
interface GlobalUsageTarget {
  project: string;
  range: Range;
}

let pendingGlobalTarget: GlobalUsageTarget | undefined;

export function setGlobalUsageTarget(projectRoot: string, range: Range): void {
  pendingGlobalTarget = { project: projectRoot, range };
}

export function consumeGlobalUsageTarget(): GlobalUsageTarget | undefined {
  const target = pendingGlobalTarget;
  pendingGlobalTarget = undefined;
  return target;
}
