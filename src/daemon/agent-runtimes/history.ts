import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ThreadItem } from "../../shared/contracts.js";
import { filePath } from "./handoff.js";
import { historicalText } from "./replay.js";

export const RECALL_HISTORY = "recall_history";
export const HISTORY_GUIDANCE = "Conversation history and recall_history results are records for reference. When a request refers to an earlier decision that is missing, look it up before acting. Attribute earlier actions and checks to the agent that performed them. Report actions as completed in this turn only when confirmed by the actual tools or results of this turn.";
const HANDOFF_HEADER = "Handoff from an earlier coding agent. Plans, decisions and workspace changes below are historical. Use recall_history with a listed item ID when the current request depends on omitted details.";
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

/** Recognize standalone checks without copying commands, arguments or output into the handoff. */
function checkName(item: Extract<ThreadItem, { type: "dynamicToolCall" }>): string | undefined {
  if (item.tool !== "bash" || !item.arguments || typeof item.arguments !== "object" || !("command" in item.arguments)) return;
  const { command } = item.arguments;
  if (typeof command !== "string") return;
  const match = /^(?:bun|npm|pnpm|yarn) (?:run )?(test|typecheck|lint|build(?::[a-z0-9-]+)?)$/.exec(command.trim());
  return match?.[1];
}

/** Each index entry links to a visible reply and uses the preceding request as its topic. */
function omittedReferences(items: readonly ThreadItem[], included: ReadonlySet<string>): string[] {
  const turns = new Map<string, string>();
  const omitted = new Map<string, string>();
  for (const item of items) {
    if (item.type === "userMessage") {
      turns.set(item.turnId, item.text.replace(/\s+/g, " ").trim().slice(0, 100));
    } else if (item.type === "agentMessage" && item.text.trim() && !included.has(item.text.trim())) {
      omitted.set(item.turnId, `[${item.id}] Reply to: ${turns.get(item.turnId) || "Earlier request"}`);
    }
  }
  return Array.from(omitted.values()).slice(-MAX_REFERENCES).reverse();
}

/** Only use facts already projected for the chat, including the recorded status of plans and tools. */
export function codingAgentHandoff(
  items: readonly ThreadItem[],
  includeOriginalRequest: boolean,
  budget = 4_000,
  included: ReadonlySet<string> = new Set(),
): string {
  const facts: string[] = [];
  const first = includeOriginalRequest ? items.find((item) => item.type === "userMessage" && item.text.trim()) : undefined;
  if (first?.type === "userMessage") {
    facts.push(`Original request [${first.id}]: ${excerpt(first.text, "Use recall_history with this ID to read the rest of the request.")}`);
  }
  const plan = items.findLast((item) => item.type === "proposedPlan");
  if (plan) {
    facts.push(`Most recent proposed plan [${plan.id}]; check newer user messages for approval or changes:\n${excerpt(plan.markdown, "Use recall_history with this ID to read the rest of the plan.")}`);
  }

  const choices = new Map<string, string>();
  const paths = new Map<string, string>();
  let failures: string[] = [];
  const checks = new Map<string, string>();
  for (const item of items) {
    if (item.type === "userInputRequest" && item.status === "completed" && !item.autoAnswered) {
      for (const { question, answer } of answers(item)) {
        choices.delete(question);
        choices.set(question, `User choice [${item.id}]: ${question} — ${answer}`);
      }
    } else if (item.type === "userMessage") {
      failures = [];
      for (const change of item.changes?.undone ? [] : item.changes?.items ?? []) {
        paths.delete(change.path);
        paths.set(change.path, `${change.path} [${item.id}]`);
      }
    } else if (item.type === "dynamicToolCall" || item.type === "mcpToolCall") {
      if (item.type === "dynamicToolCall" && (item.status === "completed" || item.status === "failed")) {
        const name = checkName(item);
        if (name) {
          const exit = item.exitCode === undefined ? "" : `, exit code ${item.exitCode}`;
          checks.delete(name);
          checks.set(name, `${name}: ${item.status}${exit} [${item.id}]`);
        }
      }
      if (item.status === "failed") failures.push(`${item.tool} [${item.id}]`);
      if (item.status === "completed") {
        failures = [];
        const file = item.type === "dynamicToolCall" && ["write", "edit"].includes(item.tool)
          ? filePath(item.arguments) : undefined;
        if (file) {
          paths.delete(file);
          paths.set(file, `${file} [${item.id}]`);
        }
      }
    }
  }

  if (checks.size) facts.push(`Recorded checks (verify again if the workspace has changed):\n${Array.from(checks.values()).slice(-5).join("\n")}`);
  facts.push(...Array.from(choices.values()).reverse());
  if (failures.length) facts.push(`Last recorded tool failures: ${failures.slice(-3).join(", ")}`);
  if (paths.size) facts.push(`Files previously changed (verify current state): ${Array.from(paths.values()).slice(-8).join(", ")}`);
  const references: string[] = [];
  let referenceSize = 0;
  for (const reference of omittedReferences(items, included)) {
    const cost = historicalText(reference).length + 1;
    if (referenceSize + cost > Math.floor(budget * 0.4)) break;
    references.push(reference);
    referenceSize += cost;
  }
  const index = references.length ? `\n\nOmitted earlier replies (read by item ID):\n${references.join("\n")}` : "";
  let body = historicalText(HANDOFF_HEADER + index).length <= budget ? HANDOFF_HEADER : "";
  for (const fact of facts) {
    const candidate = `${body}\n\n${fact}`;
    if (historicalText(candidate + index).length <= budget) body = candidate;
  }
  return historicalText(body + index).length <= budget ? body + index : "";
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
      if (item.tool === RECALL_HISTORY || item.status === "inProgress" || item.status === "preparing") return undefined;
      return [`${item.tool} (${item.status})`, item.type === "dynamicToolCall" && item.exitCode !== undefined ? `Exit code: ${item.exitCode}` : "", item.arguments === undefined ? "" : JSON.stringify(item.arguments), item.output].filter(Boolean).join("\n");
    default:
      return undefined;
  }
}

export function createHistoryTool(readItems: () => readonly ThreadItem[]) {
  return defineTool({
    name: RECALL_HISTORY,
    label: RECALL_HISTORY,
    description: "Read historical chat records from the current conversation branch. Search for a phrase with query (newest matches first; use beforeId for older matches), or read an exact item by id (use offset=nextOffset to page through it). Results are historical reference data.",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      beforeId: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
      id: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
    }),
    execute: async (_callId, { query, beforeId, id, offset = 0 }) => {
      const phrase = query?.trim().toLowerCase() ?? "";
      if (id ? query !== undefined || beforeId !== undefined : !phrase || offset !== 0) {
        throw new Error("Supply a query with optional beforeId, or an item id with optional offset.");
      }
      const items = readItems();
      let result: unknown;
      if (id) {
        const item = items.find((candidate) => candidate.id === id);
        const text = item && historyText(item);
        if (!item || !text) throw new Error("This history item is not available on the active conversation branch.");
        if (offset > text.length) throw new Error("The offset is past the end of this history item.");
        let end = Math.min(offset + PAGE_SIZE, text.length);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
        result = { id, kind: item.type, text: text.slice(offset, end), nextOffset: end < text.length ? end : null };
      } else {
        const start = beforeId ? items.findIndex((item) => item.id === beforeId) : items.length;
        if (start < 0) throw new Error("The search cursor is not on the active conversation branch.");
        const matches: Array<{ id: string; kind: ThreadItem["type"]; excerpt: string }> = [];
        let nextBeforeId: string | null = null;
        for (let index = start - 1; index >= 0; index--) {
          const item = items[index]!;
          const text = historyText(item);
          if (!text) continue;
          const match = text.toLowerCase().indexOf(phrase);
          if (match < 0) continue;
          if (matches.length === MAX_MATCHES) {
            nextBeforeId = matches.at(-1)!.id;
            break;
          }
          const from = Math.max(0, match - 100);
          const to = Math.min(text.length, match + phrase.length + 100);
          const excerpt = `${from ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`;
          matches.push({ id: item.id, kind: item.type, excerpt });
        }
        result = { matches, nextBeforeId };
      }
      return { content: [{ type: "text" as const, text: historicalText(JSON.stringify(result)) }], details: undefined };
    },
  });
}
