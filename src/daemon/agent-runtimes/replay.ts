import type { UserMessage } from "@earendil-works/pi-ai";
import { isAgentRuntimeId } from "../../shared/agent-runtimes.js";
import { findAgentRuntimeDefinition } from "./definitions.js";
import { record } from "./driver-context.js";

/** The `api` of assistant messages a coding agent's turn recorded in the shared session. */
export const NATIVE_API = "ohmygame-native";

const MAX_RECENT_ITEMS = 12;
const DEFAULT_HANDOFF_CHARS = 12_000;
const MAX_HANDOFF_CHARS = 24_000;

export function handoffCharacterBudget(window: number | undefined, maxOutput: number, input: number): number {
  if (!window || !Number.isFinite(window)) return DEFAULT_HANDOFF_CHARS;
  const reserve = Math.max(Math.ceil(window / 8), Math.min(maxOutput, Math.ceil(window / 4)));
  return Math.min(MAX_HANDOFF_CHARS, Math.max(0, window - reserve - input));
}
const TRUNCATED_REPLY = "[The rest of this reply is omitted; use recall_history to read it.]";

export function isNativeAssistant(message: unknown): boolean {
  const data = record(message);
  return data?.role === "assistant" && data.api === NATIVE_API;
}

type NativeReply = { agent: string; text: string };

export interface NativeHandoffMemo {
  entry?: { key: string; replies: NativeReply[]; text: string };
}

/** Quote native replies as historical context for Pi. Native tool calls and their
 * results never become assistant examples or tool messages in a Pi request. */
export function replayNativeMessages<Message>(
  messages: readonly Message[],
  handoff: (budget: number, included: ReadonlySet<string>) => string,
  budgetFor: (retained: readonly Message[]) => number = () => DEFAULT_HANDOFF_CHARS,
  reuse?: { memo: NativeHandoffMemo; key: () => string },
): Array<Message | UserMessage> {
  const nativeCalls = new Set<string>();
  const retained: Message[] = [];
  const replies: NativeReply[] = [];
  let handoffIndex = -1;
  let handoffTime = 0;
  for (const message of messages) {
    const data = record(message);
    if (isNativeAssistant(message)) {
      const timestamp = typeof data?.timestamp === "number" ? data.timestamp : 0;
      const provider = data?.provider;
      const agent = isAgentRuntimeId(provider)
        ? findAgentRuntimeDefinition(provider)?.name ?? "Coding agent"
        : "Coding agent";
      const lines: string[] = [];
      for (const block of Array.isArray(data?.content) ? data.content : []) {
        const part = record(block);
        if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
          lines.push(part.text.trim());
        }
        if (part?.type === "toolCall" && typeof part.id === "string") nativeCalls.add(part.id);
      }
      if (lines.length > 0) {
        replies.push({ agent, text: lines.join("\n\n") });
      }
      handoffIndex = retained.length;
      handoffTime = timestamp;
    } else if (data?.role === "toolResult" && typeof data.toolCallId === "string" && nativeCalls.delete(data.toolCallId)) {
      handoffIndex = retained.length;
    } else {
      retained.push(message);
    }
  }
  if (handoffIndex === -1) return messages.slice();

  const budget = budgetFor(retained);
  if (budget < 256) return retained;
  const key = reuse?.key();
  const previous = reuse?.memo.entry;
  const canReuse = previous && previous.key === key && previous.text.length <= budget &&
    previous.replies.length === replies.length &&
    replies.every((reply, index) => reply.agent === previous.replies[index]?.agent && reply.text === previous.replies[index]?.text);
  const text = canReuse ? previous.text : renderHandoff(replies, budget, handoff);
  if (reuse && key !== undefined && !canReuse) reuse.memo.entry = { key, replies, text };
  const message: UserMessage = { role: "user", content: [{ type: "text", text }], timestamp: handoffTime };
  return [...retained.slice(0, handoffIndex), message, ...retained.slice(handoffIndex)];
}

function renderHandoff(
  replies: readonly NativeReply[],
  budget: number,
  handoff: (budget: number, included: ReadonlySet<string>) => string,
): string {
  // Leave room for the handoff facts and the index of omitted records.
  const factsBudget = Math.floor(budget / 2);
  let remaining = budget - factsBudget;
  const excerpts: string[] = [];
  const included = new Set<string>();
  for (let index = replies.length - 1; index >= 0 && excerpts.length < MAX_RECENT_ITEMS; index--) {
    const { agent, text } = replies[index]!;
    const full = `Reply from ${agent}\n${text}`;
    let excerpt = full;
    if (historicalText(excerpt).length > remaining && excerpts.length === 0) {
      excerpt = truncatedText(full, remaining);
    }
    const cost = historicalText(excerpt).length + 2;
    if (!excerpt || cost > remaining) continue;
    excerpts.push(excerpt);
    remaining -= cost;
    if (excerpt === full) included.add(text);
  }

  const facts = handoff(factsBudget + remaining, included);
  return historicalText([facts, ...excerpts.reverse()].filter(Boolean).join("\n\n"));
}

function truncatedText(text: string, limit: number): string {
  const suffix = `\n${TRUNCATED_REPLY}`;
  let end = limit - historicalText(suffix).length - 2;
  while (end > 0) {
    if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    const excerpt = text.slice(0, end) + suffix;
    const excess = historicalText(excerpt).length + 2 - limit;
    if (excess <= 0) return excerpt;
    end -= excess;
  }
  return "";
}

export function historicalText(text: string): string {
  return `<conversation-history>\n${text.replaceAll("</conversation-history>", "<\\/conversation-history>")}\n</conversation-history>`;
}
