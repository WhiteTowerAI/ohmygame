// A chat's items, usage and limits written as text: what `omg chat show` prints and what an agent reads back.
import type { ChatItem, ChatLater, ChatUsage } from "@omg/protocol";
import type { AgentLimit } from "./driver.ts";
import { formatBytes } from "../share/pack.ts";
import { hasSpend } from "./usage.ts";

export const TITLE_LENGTH = 60;
/** The ids of the items a later `rewound` item folds: kept to read, no longer the conversation. */
export function foldedItems(items: Iterable<ChatItem>): Set<string> {
  const list = [...items];
  const folded = new Set<string>();
  for (const rewound of list) {
    if (rewound.kind !== "rewound") continue;
    for (const each of list) if (Number(each.id) >= Number(rewound.from) && Number(each.id) < Number(rewound.id)) folded.add(each.id);
  }
  return folded;
}

export const oneLine = (text: string, length: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
};

/** `2026-12-04 21:51` in this computer's time zone. */
export function localTime(iso: string): string {
  const date = new Date(iso);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** "Later [l1a2b3c] at 2026-12-06 03:00: Continue…", or missed. */
export function describeLater(item: ChatLater): string {
  return `Later [${item.id}] ${item.missed ? "missed, was due" : "at"} ${localTime(item.at)}${item.afterLimit ? " (when the usage limit resets)" : ""}: ${oneLine(item.text, TITLE_LENGTH)}`;
}

/**
 * Which agent each item of a chat came in with, by its id: the agent before the chat's first switch (its first
 * agent), then the one each `switched` item names. `current` is the chat's agent, for a chat that never switched.
 */
export function speakers(items: Iterable<ChatItem>, current: string): (id: string) => string {
  const list = [...items];
  const switches = list.filter((item): item is ChatItem & { kind: "switched" } => item.kind === "switched");
  const first = switches[0]?.from ?? current;
  return (id) => switches.findLast((each) => Number(each.id) <= Number(id))?.agent ?? first;
}

/** A chat as text: what people and agents read. `agent`: the title of the agent that said the item. */
export function describeItem(item: ChatItem, agent: string, titleOf: (name: string) => string = (name) => name): string {
  switch (item.kind) {
    case "user":
      // Numbered, as `omg chat edit` and `branch` take it.
      return `You [${item.id}]: ${item.text}${item.images?.length ? ` [${item.images.length === 1 ? "a picture" : `${item.images.length} pictures`}: ${item.images.join(", ")}]` : ""}${item.files?.length ? ` [${item.files.length === 1 ? "a file" : `${item.files.length} files`}: ${item.files.join(", ")}]` : ""}${item.folders?.length ? ` [${item.folders.length === 1 ? "a folder" : `${item.folders.length} folders`}: ${item.folders.join(", ")}]` : ""}${item.canvas ? ` [board "${item.canvas.name}"${item.canvas.selected ? `, ${item.canvas.selected} selected` : ""}]` : ""}${item.elements?.length ? ` [picked in the game: ${item.elements.join(", ")}]` : ""}${item.document ? ` [document "${item.document}"]` : ""}${item.skill ? (item.style ? " [save the style as a Skill]" : " [save as a Skill]") : ""}${item.plan ? " [plan mode]" : ""}`;
    case "agent":
      return `${agent}: ${item.text}`;
    case "tool": {
      if (item.step?.action === "helper") {
        const parts: string[] = [];
        if (item.status === "running") {
          parts.push("running");
          if (item.helperProgress?.steps) parts.push(`${item.helperProgress.steps} ${item.helperProgress.steps === 1 ? "step" : "steps"}`);
          if (item.helperProgress?.activityTitle) parts.push(oneLine(item.helperProgress.activityTitle, 60));
        } else if (item.status === "failed") {
          parts.push(item.step.helper?.outcome === "interrupted" ? "stopped" : "failed");
          if (item.step.helper?.steps) parts.push(`${item.step.helper.steps} ${item.step.helper.steps === 1 ? "step" : "steps"}`);
        } else {
          if (item.step.helper?.outcome === "unknown") parts.push("still running in background");
          else if (item.step.helper?.steps) parts.push(`${item.step.helper.steps} ${item.step.helper.steps === 1 ? "step" : "steps"}`);
        }
        return `  · ${item.title}${parts.length ? ` (${parts.join(" · ")})` : ""}`;
      }
      return `  · ${item.title}${item.status === "running" ? " (running)" : item.status === "failed" ? " (failed)" : ""}`;
    }
    case "confirm":
      return `  ? [${item.id}] ${item.title}${item.detail ? ` (${item.detail})` : ""}: ${item.answer ?? "waiting"}`;
    case "questions":
      return item.questions
        .map((question) => {
          const choices = question.options.map((option) => option.label).join(" / ");
          const answer = item.skipped ? "skipped" : item.answers ? (item.answers[question.id] ?? []).join(", ") : "waiting";
          return `  ? [${item.id}${item.questions.length > 1 ? ` ${question.id}` : ""}] ${question.question}${choices ? ` (${choices}${question.other ? " / your own" : ""}${question.multiple ? "; several" : ""})` : ""}: ${answer}`;
        })
        .join("\n");
    case "plan":
      return `${agent}'s plan:\n${item.text.split("\n").map((line) => `  | ${line}`).join("\n")}`;
    case "todos":
      if (!item.todos.length) return "  To do: cleared";
      return `  To do (${item.todos.filter((todo) => todo.status === "done").length}/${item.todos.length} done):\n${item.todos.map((todo) => `    [${todo.status === "done" ? "x" : todo.status === "running" ? ">" : " "}] ${todo.text}`).join("\n")}`;
    case "note":
      return `  — ${item.text}`;
    case "changes": {
      const shown = item.files
        .slice(0, 5)
        .map((file) => (file.change === "renamed" ? `${file.from} → ${file.path}` : `${file.change === "added" ? "+" : file.change === "removed" ? "-" : "~"}${file.path}`));
      const state = item.undone ? (item.kept ? `; undone, ${item.kept} kept` : "; undone") : item.kept ? `; ${item.kept} kept` : "";
      return `  ~ [${item.id}] ${item.count === 1 ? "1 file" : `${item.count} files`} changed: ${shown.join(", ")}${item.count > 5 ? `, and ${item.count - 5} more` : ""}${state}`;
    }
    case "usage":
      return `  # ${describeUsage(item.usage)}`;
    case "rewound":
      return `  ↺ Went back to before [${item.from}] and ${item.edited ? "sent the message changed" : "sent it again"}; what came after is folded above`;
    case "switched":
      return `  ⇄ ${titleOf(item.agent)} from here on (was ${titleOf(item.from)})`;
    case "skill":
      return `  * ${item.updated ? "Updated" : "Saved"} the Skill ${item.name} in .agents/skills (omg skill move ${item.name} --to global for every project)`;
  }
}

/** 950, 12.3k, 1.2M. */
export const formatTokens = (count: number) => (count < 1000 ? String(count) : count < 1_000_000 ? `${Number((count / 1000).toFixed(1))}k` : `${Number((count / 1_000_000).toFixed(1))}M`);

/** "152.3k tokens in (140k from cache), 1.2k out; $0.04 at API prices". */
export function describeUsage(usage: ChatUsage): string {
  const read = usage.input + usage.cacheRead + usage.cacheWrite;
  return `${formatTokens(read)} tokens in${usage.cacheRead ? ` (${formatTokens(usage.cacheRead)} from cache)` : ""}, ${formatTokens(usage.output)} out${usage.costUsd ? `; $${usage.costUsd < 0.01 ? usage.costUsd.toFixed(4) : usage.costUsd.toFixed(2)} at API prices` : ""}${usage.context ? `; context ${Math.round((usage.context.used / usage.context.window) * 100)}% full` : ""}`;
}

/** What a chat's turns spent together, by what their agents reported; undefined when none reported. */
export function chatUsage(items: Iterable<ChatItem>): (ChatUsage & { turns: number }) | undefined {
  let total: (ChatUsage & { turns: number }) | undefined;
  for (const item of items) {
    if (item.kind !== "usage" || !hasSpend(item.usage)) continue;
    total ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 };
    total.input += item.usage.input;
    total.output += item.usage.output;
    total.cacheRead += item.usage.cacheRead;
    total.cacheWrite += item.usage.cacheWrite;
    if (item.usage.costUsd) total.costUsd = (total.costUsd ?? 0) + item.usage.costUsd;
    total.turns++;
  }
  return total;
}

/** "5-hour", "weekly": what a window covers, from its length; a bucket other than the agent's own is named. */
function limitWindow(limit: AgentLimit, agent: string): string {
  const minutes = limit.windowMinutes ?? 0;
  const window = minutes <= 0 ? "limit" : minutes === 7 * 24 * 60 ? "weekly" : minutes === 24 * 60 ? "daily" : minutes % (24 * 60) === 0 ? `${minutes / (24 * 60)}-day` : minutes % 60 === 0 ? `${minutes / 60}-hour` : `${minutes}-minute`;
  const bucket = limit.id.split("/")[0] ?? "";
  return bucket && bucket !== agent ? `${bucket} ${window}` : window;
}

/** "5-hour 12% used (resets in 2h 27m)": a window whose reset has passed counts as empty. */
export function describeLimit(limit: AgentLimit, agent: string, now: number): string {
  const reset = limit.resetsAt === undefined ? undefined : limit.resetsAt * 1000 - now;
  if (reset !== undefined && reset <= 0) return `${limitWindow(limit, agent)} 0% used (reset since)`;
  const minutes = reset === undefined ? 0 : Math.max(1, Math.ceil(reset / 60_000));
  const [days, hours, rest] = [Math.floor(minutes / (24 * 60)), Math.floor((minutes % (24 * 60)) / 60), minutes % 60];
  const time = days ? `${days}d ${hours}h` : hours ? `${hours}h ${rest}m` : `${rest}m`;
  return `${limitWindow(limit, agent)} ${Math.round(limit.usedPercent)}% used${reset === undefined ? "" : ` (resets in ${time})`}`;
}

export function describeClear(clearing: { turns: number; bytes: number }): string {
  if (!clearing.turns && !clearing.bytes) return "nothing to clear.";
  if (!clearing.turns) return `no turn loses its undo; ${formatBytes(clearing.bytes)} of files no turn uses freed.`;
  return `${clearing.turns} turn${clearing.turns === 1 ? "" : "s"} can no longer be undone, ${formatBytes(clearing.bytes)} freed.`;
}
