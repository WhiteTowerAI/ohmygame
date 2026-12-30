// What agents used, as OhMyGame's Settings › Account shows it (usage-stats.ts): the tokens each turn reported, in
// every known project's chats, added up by day, project, agent and model. A turn's time runs from the person's
// message to the agent's end, leaving out what it waited for an answer to a question.
import { billingMoney } from "@omg/protocol";
import { GEN_MEDIA, type MediaUsageRow } from "../generate/usage.ts";
import { listChatUsageViews, type ChatUsageItem } from "./store.ts";

export interface UsagePricing {
  /** Turns whose agent reported an explicit `costUsd` (including explicit $0). */
  reportedTurns: number;
  /** Turns without a reported `costUsd` that were priced from model rates. */
  estimatedTurns: number;
  /** Turns without a reported `costUsd` and without an available rate. */
  unpricedTurns: number;
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The agents' own figure at API prices, where they gave one (Claude Code), plus models.dev estimates for unpriced turns. */
  costUsd: number;
  turns: number;
  durationMs: number;
  pricing: UsagePricing;
}

/** One day's use of one model by one agent in one project. */
export interface UsageRow extends UsageTotals {
  /** `YYYY-MM-DD` in the asked time zone. */
  date: string;
  project: string;
  agent: string;
  /** The model the chat had picked; "" for the agent's own default. */
  model: string;
}

const emptyPricing = (): UsagePricing => ({ reportedTurns: 0, estimatedTurns: 0, unpricedTurns: 0 });

export const emptyTotals = (): UsageTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, turns: 0, durationMs: 0, pricing: emptyPricing() });

export function addTotals(target: UsageTotals, value: UsageTotals): UsageTotals {
  target.input += value.input;
  target.output += value.output;
  target.cacheRead += value.cacheRead;
  target.cacheWrite += value.cacheWrite;
  target.costUsd += value.costUsd;
  target.turns += value.turns;
  target.durationMs += value.durationMs;
  target.pricing.reportedTurns += value.pricing.reportedTurns;
  target.pricing.estimatedTurns += value.pricing.estimatedTurns;
  target.pricing.unpricedTurns += value.pricing.unpricedTurns;
  return target;
}

export type TokenCounts = Pick<UsageTotals, "input" | "output" | "cacheRead" | "cacheWrite">;

export interface UnpricedBucket extends TokenCounts {
  turns: number;
}

export const totalTokens = (value: TokenCounts) => value.input + value.output + value.cacheRead + value.cacheWrite;

export const hasSpend = (value: TokenCounts & { costUsd?: number }) => totalTokens(value) > 0 || (value.costUsd ?? 0) > 0;

/** A day as `YYYY-MM-DD` in `timeZone`; throws RangeError for a zone Intl doesn't know. */
export function dayIn(timeZone: string | undefined): (time: Date) => string {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  return (time) => format.format(time);
}

/** Largest single gap between consecutive turn items counted as active work (caps laptop sleep / idle stalls). */
const MAX_TURN_GAP_MS = 15 * 60_000;

/** Each turn's time: from the message that started it to its usage, less waits for blocking answers and idle/sleep gaps over 15 min. */
function turnTimes(items: readonly ChatUsageItem[]): Map<string, number> {
  const times = new Map<string, number>();
  let active = 0;
  let last: number | undefined;
  let waiting = false;
  for (const item of items) {
    const at = Date.parse(item.at);
    if (Number.isNaN(at)) continue;
    if (item.kind === "user" && !item.steered) {
      active = 0;
      last = at;
      waiting = false;
      continue;
    }
    if (last === undefined) continue;
    if (!waiting) active += Math.min(MAX_TURN_GAP_MS, Math.max(0, at - last));
    last = Math.max(last, at);
    if (item.kind === "confirm" || (item.kind === "questions" && !item.async)) {
      const answeredAt = item.answeredAt ? Date.parse(item.answeredAt) : Number.NaN;
      if (Number.isFinite(answeredAt) && answeredAt >= at) {
        last = Math.max(last, answeredAt);
        waiting = false;
      } else {
        waiting = true;
      }
    } else if (item.kind === "usage") {
      times.set(item.id, active);
      last = undefined;
      waiting = false;
    } else if (!(item.kind === "user" && item.steered) && !(item.kind === "questions" && item.async)) {
      waiting = false;
    }
  }
  return times;
}

const count = (amount: number) => (amount < 1000 ? String(amount) : amount < 1_000_000 ? `${Number((amount / 1000).toFixed(1))}k` : `${Number((amount / 1_000_000).toFixed(1))}M`);
const plural = (amount: number, word: string) => `${amount} ${word}${amount === 1 ? "" : "s"}`;

/** `omg chat usage`'s text: the period's totals, media generations, then the models (and, when unscoped, projects) that used the most. */
export function describeUsageRows(
  rows: UsageRow[],
  days: number,
  today: string,
  names: Record<string, string>,
  agents: Record<string, string>,
  mediaRows: readonly MediaUsageRow[] = [],
  options?: { projectName?: string },
): string {
  const from = days ? new Date(Date.parse(`${today}T00:00:00Z`) - (days - 1) * 86_400_000).toISOString().slice(0, 10) : "";
  const period = days ? `Last ${plural(days, "day")}` : "All time";
  const prefix = options?.projectName ? `${options.projectName} · ` : "";
  const shownMedia = mediaRows.filter((row) => row.date >= from && row.date <= today);
  const mediaCounts = new Map<string, number>();
  for (const row of shownMedia) mediaCounts.set(row.media, (mediaCounts.get(row.media) ?? 0) + row.count);
  const mediaLabels: Record<string, [string, string]> = { image: ["image", "images"], video: ["video", "videos"], "3d": ["3D model", "3D models"], audio: ["audio", "audio clips"] };
  const mediaLine = mediaCounts.size
    ? `Media: ${GEN_MEDIA
        .filter((kind) => mediaCounts.has(kind))
        .map((kind) => {
          const amount = mediaCounts.get(kind)!;
          const [one, many] = mediaLabels[kind]!;
          return `${amount} ${amount === 1 ? one : many}`;
        })
        .join(", ")}.`
    : undefined;
  if (!rows.length && !mediaRows.length) {
    return options?.projectName
      ? `${options.projectName}: no usage yet. It is added up from what agents report at the end of each turn in a chat.`
      : "No usage yet: it is added up from what agents report at the end of each turn in a chat.";
  }
  const shown = rows.filter((row) => row.date >= from && row.date <= today);
  if (!shown.length) {
    return mediaLine
      ? `${prefix}${period}: ${mediaLine}`
      : `${prefix}${period}: no usage. \`omg chat usage${options?.projectName ? " --project ." : ""} --days 0\` adds up all of it.`;
  }
  const totals = shown.reduce((sum, row) => addTotals(sum, row), emptyTotals());
  const all = totalTokens(totals);
  const top = (key: (row: UsageRow) => string) => {
    const groups = new Map<string, { tokens: number; costUsd: number }>();
    for (const row of shown) {
      const name = key(row);
      const current = groups.get(name) ?? { tokens: 0, costUsd: 0 };
      current.tokens += totalTokens(row);
      current.costUsd += row.costUsd;
      groups.set(name, current);
    }
    return [...groups]
      .filter(([, group]) => group.tokens > 0 || group.costUsd > 0)
      .sort((a, b) => b[1].tokens - a[1].tokens || b[1].costUsd - a[1].costUsd)
      .slice(0, 5)
      .map(([name, group]) =>
        group.tokens > 0
          ? `  ${name}  ${count(group.tokens)}  ${all ? `${Math.max(1, Math.round((group.tokens / all) * 100))}%` : ""}`
          : `  ${name}  ${billingMoney(group.costUsd)}`,
      );
  };
  const read = totals.input + totals.cacheRead + totals.cacheWrite;
  const minutes = Math.round(totals.durationMs / 60_000);
  const time = minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  const activeDays = new Set(shown.filter((row) => hasSpend(row)).map((row) => row.date)).size;
  const pricedTurns = totals.pricing.reportedTurns + totals.pricing.estimatedTurns;
  const unpricedTurns = totals.pricing.unpricedTurns;
  const priceText =
    pricedTurns > 0
      ? `; ${billingMoney(totals.costUsd)} at API prices${unpricedTurns > 0 ? ` (${pricedTurns}/${totals.turns} turns priced)` : ""}`
      : totals.costUsd > 0
        ? `; ${billingMoney(totals.costUsd)} at API prices`
        : "";
  return [
    `${prefix}${period}: ${count(all)} tokens over ${plural(totals.turns, "turn")} on ${plural(activeDays, "day")}; ${count(read)} in${read ? ` (${Math.round((totals.cacheRead / read) * 100)}% from cache)` : ""}, ${count(totals.output)} out; ${time} of agent time${priceText}.`,
    ...(mediaLine ? [mediaLine] : []),
    "By model:",
    ...top((row) => `${agents[row.agent] ?? row.agent} · ${row.model || "default model"}`),
    ...(options?.projectName ? [] : ["By project:", ...top((row) => names[row.project] ?? row.project)]),
  ].join("\n");
}

/**
 * Every turn's usage in these projects, added up by day, project, agent and model, oldest day first.
 * Skips inherited branch copies and zero-spend (context-only) records. When `unpriced` is provided, tracks the
 * per-row token subtotal and turn count from turns without a reported `costUsd` so callers can estimate only missing costs.
 */
export function usageRows(projects: string[], timeZone?: string, unpriced?: Map<UsageRow, UnpricedBucket>): UsageRow[] {
  const day = dayIn(timeZone);
  const rows = new Map<string, UsageRow>();
  for (const project of projects) {
    for (const chat of listChatUsageViews(project)) {
      const times = turnTimes(chat.items);
      for (const item of chat.items) {
        if (item.kind !== "usage" || !item.usage || item.inherited || !hasSpend(item.usage)) continue;
        const at = new Date(item.at);
        if (Number.isNaN(at.getTime())) continue;
        // Legacy turns recorded before `agent` existed fall back to the chat's current agent/model;
        // modern default-model turns (which stamp `agent` and omit `model`) stay on default even if the chat later switches.
        const agent = item.agent ?? chat.agent;
        const model = item.model ?? (item.agent === undefined ? (chat.model ?? "") : "");
        const date = day(at);
        const key = JSON.stringify([date, project, agent, model]);
        const row = rows.get(key) ?? rows.set(key, { date, project, agent, model, ...emptyTotals() }).get(key)!;
        const reported = typeof item.usage.costUsd === "number" && Number.isFinite(item.usage.costUsd) && item.usage.costUsd >= 0;
        const costUsd = reported ? item.usage.costUsd! : 0;
        addTotals(row, {
          ...item.usage,
          costUsd,
          turns: 1,
          durationMs: times.get(item.id) ?? 0,
          pricing: reported ? { reportedTurns: 1, estimatedTurns: 0, unpricedTurns: 0 } : { reportedTurns: 0, estimatedTurns: 0, unpricedTurns: 1 },
        });
        if (unpriced && !reported && totalTokens(item.usage) > 0) {
          const bucket = unpriced.get(row) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 };
          bucket.input += item.usage.input;
          bucket.output += item.usage.output;
          bucket.cacheRead += item.usage.cacheRead;
          bucket.cacheWrite += item.usage.cacheWrite;
          bucket.turns += 1;
          unpriced.set(row, bucket);
        }
      }
    }
  }
  return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date));
}
