import type { Message, TranscriptContext, UserMessage } from "@earendil-works/pi-ai";
import { isAgentRuntimeId } from "../../shared/agent-runtimes.js";
import { findAgentRuntimeDefinition } from "./definitions.js";
import { collapseSystemMessages } from "@earendil-works/pi-ai/utils/transcript";
import { normalizeAssistantText } from "../assistant-thinking.js";
import { record } from "./driver-context.js";

/** The `api` of assistant messages a coding agent's turn recorded in the shared session. */
export const NATIVE_API = "ohmygame-native";

/** Starts a turn the coding agent began by itself, with no message of the person's, in the shared session. */
export const AGENT_TURN_ENTRY = "ohmygame-agent-turn";

const MAX_RECENT_ITEMS = 12;
const DEFAULT_HANDOFF_CHARS = 12_000;
const MAX_HANDOFF_CHARS = 24_000;
const HANDOFF_BUDGET_STEP = 2_000;

/** Spend at most one handoff character per estimated remaining token. */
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

type NativeReply = { agent: string; text: string; position: number; timestamp: number };
type RenderedHandoff = { overview: string; excerpts: Array<{ index: number; text: string }>; size: number };

export function replyReferenceKey(timestamp: number | undefined, text: string): string {
  return JSON.stringify([timestamp ?? 0, text.trim()]);
}

export interface NativeHandoffMemo {
  entry?: { key: string; replies: NativeReply[]; rendered: RenderedHandoff };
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

      for (const block of Array.isArray(data?.content) ? data.content : []) {
        const part = record(block);
        if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
          const text = normalizeAssistantText(part.text).trim();
          if (text) replies.push({ agent, text, position: retained.length, timestamp });
        }
        if (part?.type === "toolCall" && typeof part.id === "string") nativeCalls.add(part.id);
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
  const canReuse = previous && previous.key === key && previous.rendered.size <= budget &&
    previous.replies.length === replies.length &&
    replies.every((reply, index) => reply.agent === previous.replies[index]?.agent &&
      reply.text === previous.replies[index]?.text && reply.timestamp === previous.replies[index]?.timestamp);
  // Leave slack when shrinking the cached prefix in a long conversation.
  const renderBudget = budget < HANDOFF_BUDGET_STEP ? budget : Math.floor(budget / HANDOFF_BUDGET_STEP) * HANDOFF_BUDGET_STEP;
  const rendered = canReuse ? previous.rendered : renderHandoff(replies, renderBudget, handoff);
  if (reuse && key !== undefined && !canReuse) reuse.memo.entry = { key, replies, rendered };

  // Leave each CLI reply where it originally occurred, including across later switches.
  const output: Array<Message | UserMessage> = [];
  let nextExcerpt = 0;
  const quote = (text: string, timestamp: number): UserMessage => ({
    role: "user", content: [{ type: "text", text }], timestamp,
  });
  for (let position = 0; position <= retained.length; position++) {
    for (let excerpt = rendered.excerpts[nextExcerpt]; excerpt; excerpt = rendered.excerpts[++nextExcerpt]) {
      const reply = replies[excerpt.index]!;
      if (reply.position !== position) break;
      output.push(quote(excerpt.text, reply.timestamp));
    }
    if (position === handoffIndex) output.push(quote(rendered.overview, handoffTime));
    if (position < retained.length) output.push(retained[position]!);
  }
  return output;
}

function renderHandoff(
  replies: readonly NativeReply[],
  budget: number,
  handoff: (budget: number, included: ReadonlySet<string>) => string,
): RenderedHandoff {
  // Leave room for the handoff facts and the index of omitted records.
  const factsBudget = Math.floor(budget / 2);
  let remaining = budget - factsBudget;
  const excerpts: RenderedHandoff["excerpts"] = [];
  const included = new Set<string>();
  for (let index = replies.length - 1; index >= 0 && excerpts.length < MAX_RECENT_ITEMS; index--) {
    const { agent, text, timestamp } = replies[index]!;
    const full = `Reply from ${agent} to the preceding request\n${text}`;
    let excerpt = full;
    if (historicalText(excerpt, "coding-agent-reply").length > remaining && excerpts.length === 0) {
      excerpt = truncatedText(full, remaining);
    }
    const cost = historicalText(excerpt, "coding-agent-reply").length;
    if (!excerpt || cost > remaining) continue;
    excerpts.push({ index, text: historicalText(excerpt, "coding-agent-reply") });
    remaining -= cost;
    if (excerpt === full) included.add(replyReferenceKey(timestamp, text));
  }

  const overview = historicalText(handoff(factsBudget + remaining, included));
  return { overview, excerpts: excerpts.reverse(), size: overview.length + excerpts.reduce((sum, entry) => sum + entry.text.length, 0) };
}

function truncatedText(text: string, limit: number): string {
  const suffix = `\n${TRUNCATED_REPLY}`;
  let end = limit - historicalText(suffix, "coding-agent-reply").length;
  while (end > 0) {
    if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    const excerpt = text.slice(0, end) + suffix;
    const excess = historicalText(excerpt, "coding-agent-reply").length - limit;
    if (excess <= 0) return excerpt;
    end -= excess;
  }
  return "";
}

export function historicalText(text: string, tag: "conversation-history" | "coding-agent-reply" = "conversation-history"): string {
  const end = `</${tag}>`;
  return `<${tag}>\n${text.replaceAll(end, `<\\/${tag}>`)}\n${end}`;
}

/** Merge user-role neighbors after attachment preparation. On providers that
 * collapse system updates, fold those updates first so they cannot hide a pair. */
export function coalesceHandoffUsers(context: TranscriptContext, keepSystemUpdates: boolean): TranscriptContext {
  const projected = keepSystemUpdates ? context : collapseSystemMessages(context);
  const messages: Message[] = [];
  let merged: Exclude<UserMessage["content"], string> | undefined;
  const blocks = (content: UserMessage["content"]) =>
    typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
  for (const message of projected.messages) {
    const previous = messages.at(-1);
    if (message.role === "user" && previous?.role === "user") {
      if (!merged) {
        merged = [...blocks(previous.content)];
        messages[messages.length - 1] = { ...previous, content: merged };
      }
      merged.push({ type: "text", text: "\n\n" }, ...blocks(message.content));
    } else {
      merged = undefined;
      messages.push(message);
    }
  }
  return { ...projected, messages };
}
