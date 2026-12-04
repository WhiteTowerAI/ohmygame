import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ThreadItem } from "../../shared/contracts.js";
import { redactCredentials } from "../plugin-logs.js";
import { filePath } from "./handoff.js";
import { historicalText, replyReferenceKey } from "./replay.js";

export const RECALL_HISTORY = "recall_history";
export const HISTORY_GUIDANCE = "Conversation history and recall_history results are records for reference. When a request refers to an earlier decision that is missing, look it up before acting. Attribute earlier actions and checks to the agent that performed them. Report actions as completed in this turn only when confirmed by the actual tools or results of this turn.";
const HANDOFF_HEADER = "Handoff from an earlier coding agent. Plans, decisions and workspace changes below are historical. Use recall_history with a listed item ID when the current request depends on omitted details. Page long items until the needed result is found.";
const MAX_REFERENCES = 20;
const PAGE_SIZE = 3_000;
const MAX_MATCHES = 5;
const MAX_FACT = 1_800;

type QuestionItem = Extract<ThreadItem, { type: "userInputRequest" }>;

function answers(item: QuestionItem) {
  return (item.answers ?? []).flatMap((answer) => {
    const question = item.questions.find((candidate) => candidate.id === answer.questionId);
    return question ? [{ question: question.prompt, answer: answer.label }] : [];
  });
}

function excerpt(text: string, rest: string): string {
  if (text.length <= MAX_FACT) return text;
  const end = /[\uD800-\uDBFF]/.test(text[MAX_FACT - 1]!) ? MAX_FACT - 1 : MAX_FACT;
  return `${text.slice(0, end)}…\n[Truncated. ${rest}]`;
}

type CommandItem = Extract<ThreadItem, { type: "dynamicToolCall" }>;

function commandText(item: ThreadItem): string | undefined {
  if (item.type !== "dynamicToolCall" || item.tool !== "bash" || item.status === "preparing") return;
  const args = item.arguments;
  return args && typeof args === "object" && "command" in args && typeof args.command === "string"
    ? args.command.trim() || undefined : undefined;
}

function preview(text: string, limit = 100): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= limit) return line;
  const end = /[\uD800-\uDBFF]/.test(line[limit - 1]!) ? limit - 1 : limit;
  return `${line.slice(0, end)}…`;
}

function turnLocations(items: readonly ThreadItem[]): Map<string, { turn: number; topic: string }> {
  const turns = new Map<string, { turn: number; topic: string }>();
  for (const item of items) {
    if (item.type === "userMessage") turns.set(item.turnId, { turn: turns.size + 1, topic: preview(item.text) });
  }
  return turns;
}

function commandOutcome(item: CommandItem): string {
  const status = item.status === "inProgress" ? "no result recorded" : item.status;
  return `${status}, ${item.exitCode === undefined ? "exit code unknown" : `exit code ${item.exitCode}`}`;
}

function commandLabel(command: string): string {
  const check = /^(?:bun|npm|pnpm|yarn) (?:run )?((?:test|typecheck|lint|build)(?::[a-z0-9-]+)?)$/.exec(command);
  return check?.[1] ?? `Command ${JSON.stringify(preview(redactCredentials(command)))}`;
}

/** Only use facts already projected for the chat, including the recorded status of plans and tools. */
export function codingAgentHandoff(
  items: readonly ThreadItem[],
  includeOriginalRequest: boolean,
  budget = 4_000,
  included: ReadonlySet<string> = new Set(),
): string {
  const facts: Array<{ text: string; id?: string }> = [];
  const turns = turnLocations(items);
  const location = (item: ThreadItem) => {
    const turn = turns.get(item.turnId);
    return turn ? `Turn ${turn.turn}${turn.topic ? ` — ${turn.topic}` : ""}` : "Earlier activity";
  };
  const first = includeOriginalRequest ? items.find((item) => item.type === "userMessage" && item.text.trim()) : undefined;
  if (first?.type === "userMessage") {
    facts.push({ id: first.id, text: `Original request [${first.id}]: ${excerpt(first.text, "Use recall_history with this ID to read the rest of the request.")}` });
  }
  const plan = items.findLast((item) => item.type === "proposedPlan");
  if (plan) {
    facts.push({ id: plan.id, text: `Most recent proposed plan [${plan.id}]; check newer user messages for approval or changes:\n${excerpt(plan.markdown, "Use recall_history with this ID to read the rest of the plan.")}` });
  }

  const choices = new Map<string, { item: QuestionItem; text: string }>();
  const paths = new Map<string, string>();
  let failures: string[] = [];
  const commands = new Map<string, CommandItem>();
  const replies = new Map<string, ThreadItem>();
  for (const item of items) {
    if (item.type === "userInputRequest" && item.status === "completed" && !item.autoAnswered) {
      for (const { question, answer } of answers(item)) {
        choices.delete(question);
        choices.set(question, { item, text: `User choice [${item.id}]: ${question} — ${answer}` });
      }
    } else if (item.type === "userMessage") {
      failures = [];
      for (const change of item.changes?.undone ? [] : item.changes?.items ?? []) {
        paths.delete(change.path);
        paths.set(change.path, `${change.path} [${item.id}]`);
      }
    } else if (item.type === "dynamicToolCall" || item.type === "mcpToolCall") {
      const command = commandText(item);
      if (item.type === "dynamicToolCall" && command) {
        commands.delete(command);
        commands.set(command, item);
      } else if (item.status === "failed") failures.push(`${item.tool} [${item.id}]`);
      if (item.status === "completed") {
        failures = [];
        const file = item.type === "dynamicToolCall" && ["write", "edit"].includes(item.tool)
          ? filePath(item.arguments) : undefined;
        if (file) {
          paths.delete(file);
          paths.set(file, `${file} [${item.id}]`);
        }
      }
    } else if (item.type === "agentMessage" && item.text.trim() && !included.has(replyReferenceKey(item.timestamp, item.text))) {
      replies.set(item.turnId, item);
    }
  }

  // Keep the latest occurrence of each command. Failed or unfinished work is the most useful lead.
  const orderedCommands = Array.from(commands).reverse().sort(([, a], [, b]) =>
    Number(a.status === "completed") - Number(b.status === "completed"));
  for (const [command, item] of orderedCommands.slice(0, 5)) {
    const output = item.output?.trim();
    const detail = output && output.length <= 200 && !item.truncated
      ? ` Recorded output: ${JSON.stringify(redactCredentials(output))}`
      : output ? " Output omitted. Read the historical item by ID." : "";
    facts.push({ id: item.id, text: `Historical command [${item.id}] (${location(item)}) — ${commandLabel(command)}: ${commandOutcome(item)}.${detail}` });
  }
  facts.push(...Array.from(choices.values(), ({ item, text }) => ({ id: item.id, text })).reverse());
  if (failures.length) facts.push({ text: `Last recorded tool failures: ${failures.slice(-3).join(", ")}` });
  if (paths.size) facts.push({ text: `Files previously changed (verify current state): ${Array.from(paths.values()).slice(-8).join(", ")}` });

  const browse = `\n\nEarlier history${turns.size ? ` (turns 1–${turns.size})` : ""} can be browsed with recall_history({list:true}). Use turn to narrow the list and beforeId=nextBeforeId to continue.`;
  const heading = "\n\nOmitted earlier records (read by item ID):";
  let body = historicalText(HANDOFF_HEADER).length <= budget ? HANDOFF_HEADER : "";
  const shown = new Set<string>();
  for (const fact of facts) {
    const candidate = `${body}\n\n${fact.text}`;
    if (historicalText(candidate + browse).length <= budget * 0.7) {
      body = candidate;
      if (fact.id) shown.add(fact.id);
    }
  }

  const candidates = [
    ...orderedCommands.filter(([, item]) => item.status !== "completed").map(([command, item]) => ({ item, label: commandLabel(command) })),
    ...items.flatMap((item) => item.type === "proposedPlan" ? [{ item, label: "Proposed plan" }] : []),
    ...Array.from(choices.values(), ({ item }) => ({ item, label: "Recorded user choice" })),
    ...orderedCommands.filter(([, item]) => item.status === "completed").map(([command, item]) => ({ item, label: commandLabel(command) })),
    ...Array.from(replies.values()).reverse().map((item) => ({ item, label: "Earlier reply" })),
  ];
  const references: string[] = [];
  for (const { item, label } of candidates) {
    if (shown.has(item.id)) continue;
    const reference = `[${item.id}] ${label} — ${location(item)}`;
    const index = heading + "\n" + [...references, reference].join("\n");
    if (historicalText(body + index + browse).length > budget) continue;
    references.push(reference);
    shown.add(item.id);
    if (references.length === MAX_REFERENCES) break;
  }
  const suffix = (references.length ? heading + "\n" + references.join("\n") : "") + browse;
  return historicalText(body + suffix).length <= budget ? body + suffix : body;
}

function historyText(item: ThreadItem): string | undefined {
  switch (item.type) {
    case "userMessage":
    case "agentMessage":
      return item.text || undefined;
    case "proposedPlan":
      return item.markdown;
    case "plan":
      return item.plan.steps.map(({ step, status }) => `[${status}] ${step}`).join("\n");
    case "userInputRequest":
      return item.status === "completed"
        ? answers(item).map(({ question, answer }) => `${question} — ${answer}`).join("\n") || undefined
        : undefined;
    case "dynamicToolCall":
    case "mcpToolCall":
      if (item.tool === RECALL_HISTORY || item.status === "preparing" || (item.status === "inProgress" && !commandText(item))) return undefined;
      return [`${item.tool} (${item.status === "inProgress" ? "no result recorded" : item.status})`, item.type === "dynamicToolCall" && item.exitCode !== undefined ? `Exit code: ${item.exitCode}` : "", item.arguments === undefined ? "" : redactCredentials(JSON.stringify(item.arguments)), item.output ? redactCredentials(item.output) : ""].filter(Boolean).join("\n");
    default:
      return undefined;
  }
}

export function createHistoryTool(readItems: () => readonly ThreadItem[]) {
  return defineTool({
    name: RECALL_HISTORY,
    label: RECALL_HISTORY,
    description: "Read historical chat records from the current conversation branch. Browse with list=true or search for a phrase with query. Both accept turn and beforeId=nextBeforeId for older matches. Read an exact item by id. For the next page, reuse that id and pass the returned nextOffset as offset. Offsets count characters. Results are historical reference data.",
    parameters: Type.Object({
      list: Type.Optional(Type.Boolean()),
      turn: Type.Optional(Type.Integer({ minimum: 1 })),
      query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      beforeId: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
      id: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
    }),
    execute: async (_callId, { list = false, turn, query, beforeId, id, offset = 0 }) => {
      const phrase = query?.trim().toLowerCase() ?? "";
      if (id ? query !== undefined || list || turn !== undefined || beforeId !== undefined
        : (list ? query !== undefined : !phrase) || offset !== 0) {
        throw new Error("Supply list=true or a query with optional turn and beforeId, or an item id with optional offset.");
      }
      const items = readItems();
      let result: unknown;
      if (id) {
        const item = items.find((candidate) => candidate.id === id);
        const text = item && historyText(item);
        if (!item || !text) throw new Error("This history item is not available on the active conversation branch.");
        if (offset > text.length) throw new Error(`The offset is past the end of this history item (${text.length} characters). Use the nextOffset from the preceding page.`);
        let end = Math.min(offset + PAGE_SIZE, text.length);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
        result = { id, kind: item.type, totalChars: text.length, nextOffset: end < text.length ? end : null, text: text.slice(offset, end) };
      } else {
        const start = beforeId ? items.findIndex((item) => item.id === beforeId) : items.length;
        if (start < 0) throw new Error("The search cursor is not on the active conversation branch.");
        const turns = turnLocations(items);
        const matches: Array<{ id: string; kind: ThreadItem["type"]; excerpt: string; turn?: number }> = [];
        let nextBeforeId: string | null = null;
        for (let index = start - 1; index >= 0; index--) {
          const item = items[index]!;
          const location = turns.get(item.turnId);
          if (turn !== undefined && location?.turn !== turn) continue;
          const command = list ? commandText(item) : undefined;
          const text = command && item.type === "dynamicToolCall"
            ? `${commandLabel(command)}: ${commandOutcome(item)}`
            : historyText(item);
          if (!text) continue;
          const match = list ? 0 : text.toLowerCase().indexOf(phrase);
          if (match < 0) continue;
          if (matches.length === MAX_MATCHES) {
            nextBeforeId = matches.at(-1)!.id;
            break;
          }
          const from = Math.max(0, match - 100);
          const to = Math.min(text.length, match + phrase.length + 100);
          const excerpt = list ? preview(text, 175)
            : `${from ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`;
          matches.push({ id: item.id, kind: item.type, excerpt, ...(location ? { turn: location.turn } : {}) });
        }
        result = { matches, nextBeforeId };
      }
      return { content: [{ type: "text" as const, text: historicalText(JSON.stringify(result)) }], details: undefined };
    },
  });
}
