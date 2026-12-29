// A stand-in for `agy` (Antigravity CLI): mirrors real `agy 1.6.4`'s `--input-format stream-json --output-format stream-json`
// handshake (startup flag checks before `init`, `init` emitted before reading the user prompt from stdin), `login --status`,
// and `conversations clean --yes <id>` (which deletes conversation DBs while preserving `brain/<id>` artifacts).
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { encodePng } from "../../packages/engine/src/image/picture.ts";

const args = process.argv.slice(2);
const brain = process.env.FAKE_AGY_BRAIN || path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
const mode = process.env.FAKE_AGY_MODE ?? "";

if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write("1.6.4-fake\n");
  process.exit(0);
}

if (args[0] === "login" && args.includes("--status")) {
  const authMode = process.env.FAKE_AGY_AUTH ?? "signed-in";
  if (authMode === "signed-in") {
    process.stdout.write("Signed in as tester@example.com (Google OAuth).\n");
    process.exit(0);
  }
  if (authMode === "signed-out") {
    process.stderr.write("Not signed in. Run `agy login` to authenticate.\n");
    process.exit(1);
  }
  if (authMode === "signed-out-zero") {
    process.stdout.write("Not signed in.\n");
    process.exit(0);
  }
  process.stderr.write("unknown command: login\n");
  process.exit(2);
}

if (args[0] === "conversations" && args[1] === "clean") {
  const ids = args.slice(2).filter((arg) => !arg.startsWith("-"));
  if (process.env.FAKE_AGY_CLEANED) {
    const prev: string[] = existsSync(process.env.FAKE_AGY_CLEANED) ? JSON.parse(readFileSync(process.env.FAKE_AGY_CLEANED, "utf8")) : [];
    writeFileSync(process.env.FAKE_AGY_CLEANED, JSON.stringify([...prev, ...ids]));
  }
  if (mode === "clean-fail") {
    process.stderr.write("error: database locked\n");
    process.exit(1);
  }
  // Real `agy conversations clean` deletes conversation DBs while preserving `brain/<id>` artifact files.
  process.stdout.write(`Deleted ${ids.length} conversation(s).\n`);
  process.exit(0);
}

const emit = (record: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(record)}\n`);
const settingsIdx = args.indexOf("--settings");
const settingsPath = settingsIdx >= 0 ? args[settingsIdx + 1] : undefined;
const settings = settingsPath && existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : undefined;

const recordRun = (extra: Record<string, unknown>) => {
  if (!process.env.FAKE_AGY_OUT) return;
  const prev = existsSync(process.env.FAKE_AGY_OUT) ? (JSON.parse(readFileSync(process.env.FAKE_AGY_OUT, "utf8")) as { attempts?: unknown[] }) : {};
  const entry = { args, cwd: process.cwd(), files: readdirSync(process.cwd()).sort(), settingsPath, settings, ...extra };
  writeFileSync(process.env.FAKE_AGY_OUT, JSON.stringify({ ...entry, attempts: [...(prev.attempts ?? []), entry] }));
};

// Startup-only flag / effort rejection scenarios happen BEFORE `init` and BEFORE reading stdin, just like real `agy`.
if (mode === "old-no-settings" && settingsIdx >= 0) {
  recordRun({ promptReceived: false });
  process.stderr.write("flags provided but not defined: -settings\n");
  process.exit(2);
}

if (mode === "old-no-server" && args.includes("--no-server")) {
  recordRun({ promptReceived: false });
  process.stderr.write("flags provided but not defined: -no-server\n");
  process.exit(2);
}

if (mode === "invalid-effort" && args.includes("--effort")) {
  recordRun({ promptReceived: false });
  const msg = 'invalid model selection (--model "" --effort "low"): --effort is not supported for the current model';
  process.stderr.write(`error: ${msg}\n`);
  emit({ event: "result", result: { conversation_id: "", status: "ERROR", response: "", error: msg, finished_reason: "error" } });
  process.exit(1);
}

const conversationId = randomUUID();
const subagentId = randomUUID();
const initPayload: Record<string, unknown> = { cwd: process.cwd() };
if (mode === "unsealed-mode") initPayload.permission_mode = "always-proceed";
else if (mode !== "missing-permission-mode") initPayload.permission_mode = "request-review";

// Real `agy --input-format stream-json --output-format stream-json` emits `init` BEFORE reading the first stdin message.
emit({ event: "init", conversation_id: conversationId, init: initPayload });

async function readPrompt(): Promise<string | undefined> {
  const promptIndex = args.indexOf("-p");
  if (promptIndex >= 0) return args[promptIndex + 1] ?? "";
  const inputIdx = args.indexOf("--input-format");
  if (inputIdx >= 0 && args[inputIdx + 1] === "stream-json") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    if (!raw.trim()) return undefined;
    for (const line of raw.split(/\r?\n/).filter((entry) => entry.trim())) {
      const parsed = JSON.parse(line) as { event?: string; message?: { content?: string | { type?: string; text?: string }[] } };
      if (parsed.event === "user") {
        const content = parsed.message?.content;
        if (typeof content === "string") return content;
        if (Array.isArray(content)) return content.map((block) => block.text ?? "").join("");
      }
    }
    return undefined;
  }
  process.exit(1);
}

const prompt = await readPrompt();
if (prompt === undefined) {
  recordRun({ promptReceived: false });
  process.exit(0);
}

recordRun({ promptReceived: true, prompt });

if (prompt.includes("secret-stderr")) {
  process.stderr.write("proxy connect failed via http://alice:topsecretpass@proxy.example:8080/tunnel\n");
  process.exit(1);
}

if (prompt.includes("signed-out")) {
  emit({ event: "result", result: { conversation_id: conversationId, status: "ERROR", response: "", error: "Authentication required: not signed in" } });
  process.exit(1);
}

if (prompt.includes("slow")) {
  mkdirSync(path.join(brain, conversationId), { recursive: true });
  // Keep a real active handle so Node 24 stays alive until cancelled (an unresolved promise alone exits 13).
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
}

if (prompt.includes("foreign-subagent") && process.env.FAKE_AGY_BYSTANDER) {
  // Emit a mismatched step_update naming another conversation's brain dir; it must never be read or deleted.
  emit({
    event: "step_update",
    conversation_id: "other-conversation",
    step_update: {
      conversation_id: "other-conversation",
      step_index: 1,
      state: "DONE",
      step_type: "subagent",
      tool_name: "invoke_subagent",
      subagent_info: { subagents: [{ type_name: "image-generator", role: "Image Generator", conversation_id: process.env.FAKE_AGY_BYSTANDER }] },
    },
  });
  emit({ event: "result", result: { conversation_id: conversationId, status: "SUCCESS", response: "Generated." } });
  process.exit(0);
}

emit({
  event: "step_update",
  conversation_id: conversationId,
  step_update: {
    conversation_id: conversationId,
    step_index: 2,
    state: "DONE",
    step_type: "subagent",
    tool_name: "invoke_subagent",
    subagent_info: { subagents: [{ type_name: "image-generator", role: "Image Generator", conversation_id: subagentId }] },
  },
});

if (prompt.includes("capacity-503")) {
  emit({
    event: "result",
    result: {
      conversation_id: conversationId,
      status: "SUCCESS",
      response: "Generating the image...\nImage generation failed: `transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server`. No image file was saved.\n",
    },
  });
  process.exit(0);
}

if (prompt.includes("denied-secret")) {
  emit({
    event: "result",
    result: {
      conversation_id: conversationId,
      status: "SUCCESS",
      response: "",
      denied_actions: [{ action: "read_url", display_name: "read_url(https://bob:deniedsecret@proxy.internal/x)" }],
    },
  });
  process.exit(0);
}

const dims = (text: string): [number, number] => {
  const match = /Aspect ratio:\s*(\d+):(\d+)/.exec(text);
  return match ? [Number(match[1]) * 4, Number(match[2]) * 4] : [1, 1];
};

const [width, height] = dims(prompt);
const data = new Uint8Array(width * height * 4);
for (let i = 0; i < width * height; i++) data.set([30, 144, 255, 255], i * 4);
const png = encodePng({ width, height, data });

if (prompt.includes("symlink-brain")) {
  const outsideDir = path.join(brain, `outside-dir-${conversationId}`);
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(path.join(outsideDir, "generated.png"), png);
  const linkPath = path.join(brain, conversationId);
  try {
    symlinkSync(outsideDir, linkPath, "junction");
  } catch {
    // Platform blocked symlinks; fall back to missing folder so refusal still holds.
  }
  emit({ event: "result", result: { conversation_id: conversationId, status: "SUCCESS", response: `${path.join(linkPath, "generated.png")}\n` } });
  process.exit(0);
}

const folder = path.join(brain, conversationId);
mkdirSync(folder, { recursive: true });

if (prompt.includes("escape")) {
  const outside = path.join(brain, `outside-${conversationId}.png`);
  writeFileSync(outside, png);
  emit({ event: "result", result: { conversation_id: conversationId, status: "SUCCESS", response: outside } });
  process.exit(0);
}

if (prompt.includes("corrupt-png")) {
  const bad = path.join(folder, "generated.png");
  writeFileSync(bad, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
  emit({ event: "result", result: { conversation_id: conversationId, status: "SUCCESS", response: `${bad}\n` } });
  process.exit(0);
}

if (prompt.includes("tiny-webp")) {
  const bad = path.join(folder, "generated.webp");
  writeFileSync(bad, Buffer.from([0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]));
  emit({ event: "result", result: { conversation_id: conversationId, status: "SUCCESS", response: `${bad}\n` } });
  process.exit(0);
}

if (prompt.includes("subagent-brain")) {
  const subFolder = path.join(brain, subagentId);
  mkdirSync(subFolder, { recursive: true });
  const subFile = path.join(subFolder, "generated.png");
  writeFileSync(subFile, png);
  emit({ event: "result", result: { conversation_id: conversationId, status: "SUCCESS", response: `${subFile}\n` } });
  process.exit(0);
}

const file = prompt.includes("nested") ? path.join(folder, "artifacts", "generated.png") : path.join(folder, "generated.png");
mkdirSync(path.dirname(file), { recursive: true });
writeFileSync(file, png);

if (prompt.includes("nonzero-with-success")) {
  emit({ event: "result", result: { conversation_id: conversationId, status: "SUCCESS", response: `${file}\n` } });
  process.exit(1);
}

if (prompt.includes("missing-status")) {
  emit({ event: "result", result: { conversation_id: conversationId, response: `${file}\n` } });
  process.exit(0);
}

const response = prompt.includes("no-path-in-reply")
  ? "Generated the image."
  : prompt.includes("file-url")
    ? `Saved: [result](${pathToFileURL(file).href})\n`
    : `${file}\n`;
emit({ event: "result", result: { conversation_id: conversationId, status: "SUCCESS", response } });
