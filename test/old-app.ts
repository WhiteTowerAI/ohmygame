// Conversations as the OhMyGame app (beta.9) keeps them, for `omg import`'s tests: Pi session files in
// data/projects/<id>/session/ (and archived/), with the app's own `ohmygame-*` entries. See
// docs/research/chat-import.zh-CN.md.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/** A 1×1 PNG, as the app keeps a picture sent with a message: base64 in the session. */
export const PICTURE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function session(file: string, version: number, id: string, entries: object[]) {
  mkdirSync(path.dirname(file), { recursive: true });
  let parent: string | null = null;
  const lines = [{ type: "session", version, id, timestamp: "2026-11-01T10:00:00.000Z", cwd: "/old/workspace" }];
  for (const [index, entry] of entries.entries()) {
    const timestamp = new Date(Date.parse("2026-11-01T10:00:00.000Z") + (index + 1) * 60_000).toISOString();
    if (version < 2) lines.push({ timestamp, ...entry } as never);
    else {
      // `parent` names another entry when the entry says so: an edit's new branch.
      const own = entry as { id: string; parentId?: string | null };
      lines.push({ timestamp, ...entry, parentId: own.parentId === undefined ? parent : own.parentId } as never);
      parent = own.id;
    }
  }
  writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

const message = (id: string, value: object, parentId?: string) => ({ type: "message", id, ...(parentId ? { parentId } : {}), message: value });
const custom = (id: string, customType: string, data: object) => ({ type: "custom", id, customType, data });

/**
 * In `storage` (data/projects/<id>): a Pi chat with a picture, a failed tool, usage, an edit that left an old branch
 * and a title; a version 1 chat from OpenCode; and one nobody wrote in.
 */
export function writePiChats(storage: string) {
  session(path.join(storage, "session", "2026-11-01T10-00-00-000Z_pi-rocks.jsonl"), 3, "pi-rocks", [
    { type: "model_change", id: "a1", provider: "openai", modelId: "gpt-5.1" },
    custom("a2", "ohmygame-user-prompt", { version: 1, prompt: "make rocks", wirePromptHash: "h", attachmentContext: "", mentions: [], references: [], attachments: [] }),
    message("a3", { role: "user", content: [{ type: "text", text: 'make rocks\n\n<editor-context>\n{"items":[]}\n</editor-context>' }, { type: "image", data: PICTURE_PNG, mimeType: "image/png" }], timestamp: 0 }),
    message("a4", { role: "assistant", api: "openai-responses", provider: "openai", model: "gpt-5.1", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Making rocks." }, { type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } }], usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 0 }, stopReason: "toolUse", timestamp: 0 }),
    message("a5", { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "1 failing" }], isError: true, timestamp: 0 }),
    message("a6", { role: "assistant", api: "openai-responses", provider: "openai", model: "gpt-5.1", content: [{ type: "text", text: "Rocks are in." }], usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop", timestamp: 0 }),
    message("a7", { role: "user", content: "an old idea", timestamp: 0 }),
    message("a8", { role: "assistant", api: "openai-responses", provider: "openai", model: "gpt-5.1", content: [{ type: "text", text: "An old answer." }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop", timestamp: 0 }),
    // The person edited "an old idea": the branch from a6 is what the app shows.
    message("a9", { role: "user", content: "add stars\n\n<workspace-file-references>\n[\"stars.js\"]\n</workspace-file-references>", timestamp: 0 }, "a6"),
    message("a10", { role: "assistant", api: "openai-responses", provider: "openai", model: "gpt-5.1", content: [{ type: "text", text: "Stars added." }], usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop", timestamp: 0 }),
    { type: "session_info", id: "a11", name: "Rocks and stars" },
  ]);
  session(path.join(storage, "session", "2026-10-01T10-00-00-000Z_open-1.jsonl"), 1, "open-1", [
    { type: "message", message: { role: "user", content: "hello there", timestamp: 0 } },
    { type: "message", message: { role: "assistant", api: "ohmygame-native", provider: "opencode-cli", model: "x", content: [{ type: "text", text: "Hi from OpenCode." }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop", timestamp: 0 } },
  ]);
  session(path.join(storage, "session", "2026-12-01T10-00-00-000Z_empty-1.jsonl"), 3, "empty-1", [{ type: "model_change", id: "e1", provider: "openai", modelId: "gpt-5.1" }]);
}

/** In `storage`: a Claude Code chat (archived unless said) with a confirmation, a question answered and the agent's usage. */
export function writeClaudeChat(storage: string, id = "claude-door", text = "fix the door", archived = true) {
  session(path.join(storage, "session", ...(archived ? ["archived"] : []), `2026-11-02T10-00-00-000Z_${id}.jsonl`), 3, id, [
    message("b1", { role: "user", content: text, timestamp: 0 }),
    custom("b2", "ohmygame-native-session", { version: 2, runtime: "claude-code-cli", state: "active", sessionId: "old-claude-session" }),
    custom("b3", "ohmygame-approval", { version: 1, item: { type: "approvalRequest", requestId: "r1", request: { kind: "command", tool: "Bash", title: "Run npm test", command: "npm test" }, status: "completed", decision: "allow" } }),
    custom("b4", "ohmygame-user-input", { version: 1, item: { type: "userInputRequest", requestId: "q", questions: [{ id: "q1", prompt: "Which door?", options: [{ value: "red", label: "Red" }, { value: "blue", label: "Blue" }], allowOther: false }], status: "completed", answers: [{ questionId: "q1", value: "red", label: "Red", custom: false }] } }),
    message("b5", { role: "assistant", api: "ohmygame-native", provider: "claude-code-cli", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Fixed the red door." }], usage: { input: 999, output: 999, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop", timestamp: 0 }),
    custom("b6", "ohmygame-native-usage", { version: 1, runtime: "claude-code-cli", model: "claude-sonnet-4-5", at: 0, input: 50, output: 5, cacheRead: 10, cacheWrite: 0 }),
  ]);
}
