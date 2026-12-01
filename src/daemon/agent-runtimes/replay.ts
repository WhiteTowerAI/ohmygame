import type { UserMessage } from "@earendil-works/pi-ai";
import { isAgentRuntimeId } from "../../shared/agent-runtimes.js";
import { findAgentRuntimeDefinition } from "./definitions.js";
import { record } from "./driver-context.js";

/** The `api` of assistant messages a coding agent's turn recorded in the shared session. */
export const NATIVE_API = "ohmygame-native";

const MAX_RECENT_ITEMS = 12;
const MAX_RECENT_TEXT = 8_000;

export function isNativeAssistant(message: unknown): boolean {
  const data = record(message);
  return data?.role === "assistant" && data.api === NATIVE_API;
}

/** Quote native replies as historical context for Pi. Native tool calls and their
 * results never become assistant examples or tool messages in a Pi request. */
export function replayNativeMessages<Message>(
  messages: readonly Message[],
  handoff: () => string,
): Array<Message | UserMessage> {
  const nativeCalls = new Set<string>();
  const replayed: Array<{ message: Message } | { excerpt: string; timestamp: number }> = [];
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
        replayed.push({ excerpt: historicalText(`Reply from ${agent}\n${lines.join("\n\n")}`), timestamp });
      }
      handoffIndex = replayed.length;
      handoffTime = timestamp;
    } else if (data?.role === "toolResult" && typeof data.toolCallId === "string" && nativeCalls.delete(data.toolCallId)) {
      handoffIndex = replayed.length;
    } else {
      replayed.push({ message });
    }
  }
  if (handoffIndex === -1) return messages.slice();

  const selected = new Set<number>();
  let remaining = MAX_RECENT_TEXT;
  for (let index = replayed.length - 1; index >= 0 && selected.size < MAX_RECENT_ITEMS; index--) {
    const entry = replayed[index]!;
    if ("message" in entry || entry.excerpt.length > remaining) continue;
    selected.add(index);
    remaining -= entry.excerpt.length;
  }

  const toMessage = (text: string, timestamp: number): UserMessage => ({
    role: "user", content: [{ type: "text", text }], timestamp,
  });
  const output: Array<Message | UserMessage> = [];
  for (let index = 0; index <= replayed.length; index++) {
    if (index === handoffIndex) output.push(toMessage(handoff(), handoffTime));
    const entry = replayed[index];
    if (!entry) break;
    if ("message" in entry) output.push(entry.message);
    else if (selected.has(index)) output.push(toMessage(entry.excerpt, entry.timestamp));
  }
  return output;
}

export function historicalText(text: string): string {
  return `<conversation-history>\n${text.replaceAll("</conversation-history>", "<\\/conversation-history>")}\n</conversation-history>`;
}
