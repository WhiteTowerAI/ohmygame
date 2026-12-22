// What agents used, as OhMyGame's Settings › Account shows it (usage-stats.ts): the tokens each turn reported, in
// every known project's chats, added up by day, project, agent and model. A turn's time runs from the person's
// message to the agent's end, leaving out what it waited for an answer to a question.
import { GEN_MEDIA, type MediaUsageRow } from "../generate/usage.ts";
import { listChatUsageViews, type ChatUsageItem } from "./store.ts";

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The agents' own figure at API prices, where they gave one (Claude Code). */
  costUsd: number;
  turns: number;
  durationMs: number;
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

export const emptyTotals = (): UsageTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, turns: 0, durationMs: 0 });

export function addTotals(target: UsageTotals, value: UsageTotals): UsageTotals {
  target.input += value.input;
  target.output += value.output;
  target.cacheRead += value.cacheRead;
  target.cacheWrite += value.cacheWrite;
  target.costUsd += value.costUsd;
  target.turns += value.turns;
  target.durationMs += value.durationMs;
  return target;
}

export const totalTokens = (value: UsageTotals) => value.input + value.output + value.cacheRead + value.cacheWrite;

/** A day as `YYYY-MM-DD` in `timeZone`; throws RangeError for a zone Intl doesn't know. */
export function dayIn(timeZone: string | undefined): (time: Date) => string {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  return (time) => format.format(time);
}

/** Largest single gap between consecutive turn items counted as active work (caps laptop sleep / idle stalls). */
const MAX_TURN_GAP_MS = 15 * 60_000;

/** Each turn's time: from the message that started it to its usage, less waits for answers and idle/sleep gaps over 15 min. */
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
    last = at;
    if (item.kind === "confirm" || item.kind === "questions") {
      waiting = true;
    } else {
      waiting = false;
      if (item.kind === "usage") {
        times.set(item.id, active);
        last = undefined;
      }
    }
  }
  return times;
}

const count = (amount: number) => (amount < 1000 ? String(amount) : amount < 1_000_000 ? `${Number((amount / 1000).toFixed(1))}k` : `${Number((amount / 1_000_000).toFixed(1))}M`);
const plural = (amount: number, word: string) => `${amount} ${word}${amount === 1 ? "" : "s"}`;

/** `omg chat usage`'s text: the period's totals, media generations, then the models and projects that used the most. */
export function describeUsageRows(
  rows: UsageRow[],
  days: number,
  today: string,
  names: Record<string, string>,
  agents: Record<string, string>,
  mediaRows: readonly MediaUsageRow[] = [],
): string {
  const from = days ? new Date(Date.parse(`${today}T00:00:00Z`) - (days - 1) * 86_400_000).toISOString().slice(0, 10) : "";
  const period = days ? `Last ${plural(days, "day")}` : "All time";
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
  if (!rows.length && !mediaRows.length) return "No usage yet: it is added up from what agents report at the end of each turn in a chat.";
  const shown = rows.filter((row) => row.date >= from && row.date <= today);
  if (!shown.length) return mediaLine ? `${period}: ${mediaLine}` : `${period}: no usage. \`omg chat usage --days 0\` adds up all of it.`;
  const totals = shown.reduce((sum, row) => addTotals(sum, row), emptyTotals());
  const all = totalTokens(totals);
  const top = (key: (row: UsageRow) => string) => {
    const groups = new Map<string, number>();
    for (const row of shown) groups.set(key(row), (groups.get(key(row)) ?? 0) + totalTokens(row));
    return [...groups]
      .filter(([, amount]) => amount > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, amount]) => `  ${name}  ${count(amount)}  ${all ? `${Math.max(1, Math.round((amount / all) * 100))}%` : ""}`);
  };
  const read = totals.input + totals.cacheRead + totals.cacheWrite;
  const minutes = Math.round(totals.durationMs / 60_000);
  const time = minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return [
    `${period}: ${count(all)} tokens over ${plural(totals.turns, "turn")} on ${plural(new Set(shown.map((row) => row.date)).size, "day")}; ${count(read)} in${read ? ` (${Math.round((totals.cacheRead / read) * 100)}% from cache)` : ""}, ${count(totals.output)} out; ${time} of agent time${totals.costUsd ? `; $${totals.costUsd.toFixed(2)} at API prices` : ""}.`,
    ...(mediaLine ? [mediaLine] : []),
    "By model:",
    ...top((row) => `${agents[row.agent] ?? row.agent} · ${row.model || "default model"}`),
    "By project:",
    ...top((row) => names[row.project] ?? row.project),
  ].join("\n");
}

/** Every turn's usage in these projects, added up by day, project, agent and model, oldest day first. */
export function usageRows(projects: string[], timeZone?: string): UsageRow[] {
  const day = dayIn(timeZone);
  const rows = new Map<string, UsageRow>();
  for (const project of projects) {
    for (const chat of listChatUsageViews(project)) {
      const times = turnTimes(chat.items);
      for (const item of chat.items) {
        if (item.kind !== "usage" || !item.usage) continue;
        const at = new Date(item.at);
        if (Number.isNaN(at.getTime())) continue;
        // Turns before agents/models were noted on them count under the chat's current agent/model.
        const agent = item.agent ?? chat.agent;
        const model = item.model ?? chat.model ?? "";
        const date = day(at);
        const key = JSON.stringify([date, project, agent, model]);
        const row = rows.get(key) ?? rows.set(key, { date, project, agent, model, ...emptyTotals() }).get(key)!;
        addTotals(row, { ...item.usage, costUsd: item.usage.costUsd ?? 0, turns: 1, durationMs: times.get(item.id) ?? 0 });
      }
    }
  }
  return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date));
}
