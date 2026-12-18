// A stand-in for `agy` (Antigravity CLI) image generation: handles `-p ... --output-format stream-json` and
// `conversations clean --yes <id>`, writing generated images into FAKE_AGY_BRAIN (or ~/.gemini/antigravity-cli/brain).
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodePng } from "../../packages/engine/src/image/picture.ts";

const args = process.argv.slice(2);
const brain = process.env.FAKE_AGY_BRAIN || path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");

if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write("0.0.0-fake\n");
  process.exit(0);
}

if (args[0] === "conversations" && args[1] === "clean") {
  const ids = args.slice(2).filter((arg) => !arg.startsWith("-"));
  for (const id of ids) rmSync(path.join(brain, id), { recursive: true, force: true });
  if (process.env.FAKE_AGY_CLEANED) writeFileSync(process.env.FAKE_AGY_CLEANED, JSON.stringify(ids));
  process.exit(0);
}

const promptIndex = args.indexOf("-p");
if (promptIndex < 0) process.exit(1);
const prompt = args[promptIndex + 1] ?? "";
if (process.env.FAKE_AGY_OUT) {
  writeFileSync(process.env.FAKE_AGY_OUT, JSON.stringify({ args, cwd: process.cwd(), files: readdirSync(process.cwd()).sort() }));
}

const emit = (record: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(record)}\n`);
const conversationId = randomUUID();
emit({ event: "init", conversation_id: conversationId, init: { cwd: process.cwd(), permission_mode: "request-review" } });

if (prompt.includes("signed-out")) {
  emit({ event: "result", result: { conversation_id: conversationId, status: "ERROR", response: "", error: "Authentication required: not signed in" } });
  process.exit(1);
}

if (prompt.includes("slow")) {
  await new Promise(() => {});
}

emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: 2, state: "ACTIVE", step_type: "subagent", tool_name: "invoke_subagent" } });

if (prompt.includes("refuse")) {
  emit({ event: "result", result: { conversation_id: conversationId, status: "SUCCESS", response: "I cannot draw that." } });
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

const folder = path.join(brain, conversationId);
mkdirSync(folder, { recursive: true });

if (prompt.includes("escape")) {
  const outside = path.join(brain, `outside-${conversationId}.png`);
  writeFileSync(outside, png);
  emit({ event: "result", result: { conversation_id: conversationId, status: "SUCCESS", response: outside } });
  process.exit(0);
}

const file = prompt.includes("nested") ? path.join(folder, "artifacts", "generated.png") : path.join(folder, "generated.png");
mkdirSync(path.dirname(file), { recursive: true });
writeFileSync(file, png);
const response = prompt.includes("no-path-in-reply") ? "Generated the image." : `${file}\n`;
emit({ event: "result", result: { conversation_id: conversationId, status: "SUCCESS", response } });
