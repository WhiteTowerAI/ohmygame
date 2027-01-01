// Antigravity Image: pictures from the person's own Antigravity CLI (`agy`), powered by Nano Banana on the Google
// account they already signed into. One short-lived, settings-sealed headless `agy` run per picture in an empty temp
// workspace (prompt via `--input-format stream-json`, private `--settings` file outside the workspace, only verified
// copies of `--images` staged inside it), followed by conversation and artifact cleanup.
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { type AgentInstall, couldNotRun, findProgram, homeDir, isFound } from "../chat/driver.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { mapConcurrent } from "../core/files.ts";
import { envValue, execProgram, killProcessTree, type Message, readRecords, recordLine, spawnProgram } from "../core/process.ts";
import { createTerminalLineStream, redactSecrets, sanitizeTerminalText, sliceHead, sliceTail } from "../core/redact.ts";
import { isInsidePath } from "../core/relative.ts";
import { decodePicture, pictureType, type PictureType } from "../image/picture.ts";
import { projectRoot } from "../project/module.ts";
import { resolveProjectInput } from "../project/paths.ts";
import { MAX_PICTURE_BYTES, saveGeneratedPicture } from "./codex-image.ts";

const TIMEOUT_MS = 5 * 60_000;
const CLEANUP_TIMEOUT_MS = 10_000;
const ABORT_CLEANUP_TIMEOUT_MS = 3_000;
const STAGE_CONCURRENCY = 4;
const MAX_BRAIN_DEPTH = 4;
const MAX_BRAIN_ENTRIES = 500;
const MAX_BRAIN_FILES = 200;
const MAX_MENTIONED_CANDIDATES = 32;
const PICTURE_EXT = /\.(?:png|jpe?g|webp)$/i;
const CONVERSATION_ID = /^[A-Za-z0-9_-]+$/;
const PROXY_AUTH_ERROR = /\b(?:407|proxy auth(?:entication|orization))\b/i;
const AUTH_ERROR =
  /\b(?:unauthenticated|unauthorized|http\s*401|status(?:\s*code)?\s*[:=]?\s*401|401\s+unauthorized|not logged in|not signed in|logged out|signed out|login required|sign[\s-]?in required|please (?:sign[\s-]?in|log[\s-]?in)|must (?:sign[\s-]?in|log[\s-]?in)|run\s+`?agy\s+login`?|re-?authenticate|auth(?:entication|orization)? (?:failed|required|error)|token expired|invalid credentials?)\b/i;
const CAPACITY_ERROR =
  /\b(?:503|service unavailable|model(?: is)? unavailable|temporarily unavailable|no capacity|overloaded|server capacity|status\s*[:=]\s*unavailable)\b/i;
const QUOTA_ERROR =
  /\b(?:quota|credits?|(?:quota|credits?|plan|usage|daily|monthly)\s+limit\s+reached|resource[_\s-]?exhausted|insufficient(?:_user)?_quota|billing|plan limit)\b/i;
const RATE_LIMIT_ERROR = /\b(?:429|rate[\s-]?limit(?:ed|ing)?|too many requests|throttl(?:ed|ing)?)\b/i;
const PERMISSION_ERROR = /\b(?:permission denied|permission check failed|auto-denied|denied permission)\b/i;
const SAFETY_ERROR =
  /\b(?:safety|content policy|policy violation|prohibited|violat(?:es?|ion) (?:our |the )?(?:safety|policy|guidelines|terms)|inappropriate|cannot (?:generate|create|draw)|can't (?:generate|create|draw)|unable to (?:generate|create|draw)|refused to (?:generate|create|draw)|content (?:was )?(?:blocked|filtered))\b/i;
const INVALID_EFFORT_ERROR = /invalid model selection|--effort is not supported|(?:flags? provided but not defined:|unknown flag:)[^\n]*-effort\b/i;
const NO_SERVER_UNKNOWN_FLAG = /(?:flags? provided but not defined:|unknown flag:)[^\n]*-no-server\b/i;
const REQUIRED_UNKNOWN_FLAG = /(?:flags? provided but not defined:|unknown flag:)[^\n]*-(?:settings|input-format|output-format|disable-slash-commands|sandbox|print-timeout)\b/i;
const PROGRESS_CHATTER = /^(?:generating(?:\s+the)?\s+image|waiting\s+for\s+(?:the\s+)?(?:`?image-generator`?\s+)?subagent|i\s+have\s+started\s+generating)\b/i;
const NO_PICTURE = "Antigravity made no picture. Make sure you are signed in (`agy login`) and have quota available.";
/** Aspect ratios Nano Banana handles natively via `image-generator`. */
const RATIOS = ["1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"] as const;

export const ANTIGRAVITY_INSTALL: AgentInstall = {
  command: process.platform === "win32" ? "irm https://antigravity.google/cli/install.ps1 | iex" : "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  url: "https://antigravity.google/docs/cli/install",
  signIn: "agy login",
  update: "agy update",
};

export interface AntigravityImageOptions {
  /** The program and its first arguments; `agy` found as the chat plugin finds it by default. */
  command?: string[];
  /** Override for Antigravity's brain directory (`~/.gemini/antigravity-cli/brain` by default; used in tests). */
  brainDir?: string;
  /** Optional switch guard (`gen.antigravity-image !== "off"`), checked even on direct `omg call antigravity_image`. */
  enabled?: () => boolean;
}

/**
 * Ephemeral `--settings` payload sealing an Antigravity Image run: overrides the user's saved execution mode,
 * tool permission preset (`strict` breaks workspace reference reads; `always-proceed` removes guardrails),
 * non-workspace file access, AI-credit overages, shared server attachment, and `permissions.allow` list while
 * explicitly denying shell, file writes, web, browser, and MCP tools.
 */
export function sealedAntigravityImageSettings(): Message {
  return {
    agentMode: "",
    toolPermission: "request-review",
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    notifications: false,
    showFeedbackSurvey: false,
    sharedServer: "off",
    useG1Credits: false,
    permissions: {
      allow: [],
      ask: [],
      deny: ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"],
    },
  };
}

/** Where Antigravity CLI is: `OMG_ANTIGRAVITY`, PATH, or common user binary locations (`~/.local/bin`). */
export function antigravityPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return findProgram("agy", envValue(env, "OMG_ANTIGRAVITY", platform), [], env, platform);
}

/** True when there is an Antigravity CLI to run. */
export const antigravityFound = (options: AntigravityImageOptions = {}) => Boolean(options.command) || isFound(antigravityPath());

function brainRoot(options: AntigravityImageOptions): string {
  return options.brainDir ?? path.join(homeDir(), ".gemini", "antigravity-cli", "brain");
}

function buildPrompt(prompt: string, aspectRatio: string | undefined, stagedNames: string[]): string {
  const rules = [
    "Generate exactly one image using your built-in image-generator subagent (Nano Banana).",
    ...(aspectRatio ? [`Aspect ratio: ${aspectRatio}.`] : []),
    ...(stagedNames.length ? [`Reference images in the current workspace (in order): ${stagedNames.join(", ")}.`] : []),
    "Do not run shell commands, edit files, browse the web, use MCP tools, or ask questions.",
    "Reply only with the saved image file path returned by image-generator, or a brief error message if it failed.",
  ];
  return `${rules.join("\n")}\n\n<prompt>\n${prompt}\n</prompt>`;
}

async function writeAll(handle: Awaited<ReturnType<typeof open>>, buf: Buffer, length: number): Promise<void> {
  let offset = 0;
  while (offset < length) {
    const { bytesWritten } = await handle.write(buf, offset, length - offset);
    offset += bytesWritten;
  }
}

/** Copies verified project reference pictures into the isolated workspace from one open handle (no TOCTOU, bounded RAM). */
async function stageReferences(files: string[] | undefined, cwd: string, root: string, workspace: string): Promise<string[]> {
  const list = (files ?? []).map((file, index) => ({ file, index }));
  return mapConcurrent(list, STAGE_CONCURRENCY, async ({ file, index }) => {
    const { real } = await resolveProjectInput(root, cwd, file);
    const src = await open(real, "r").catch(() => {
      throw new EngineError("not_found", `No picture ${file}`);
    });
    let dst: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const info = await src.stat();
      if (!info.isFile()) throw new EngineError("invalid_input", `${file} isn't a PNG, JPEG or WebP picture`);
      if (info.size > MAX_PICTURE_BYTES) throw new EngineError("invalid_input", `${file} is too large for a reference picture (max 32 MB)`);
      const buf = Buffer.alloc(64 * 1024);
      const first = await src.read(buf, 0, buf.length, 0);
      const type = pictureType(buf.subarray(0, Math.min(first.bytesRead, 12)));
      if (!type) throw new EngineError("invalid_input", `${file} isn't a PNG, JPEG or WebP picture`);
      const name = `ref-${index + 1}.${type}`;
      dst = await open(path.join(workspace, name), "wx", 0o600);
      await writeAll(dst, buf, first.bytesRead);
      let total = first.bytesRead;
      for (;;) {
        const { bytesRead } = await src.read(buf, 0, buf.length, total);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > MAX_PICTURE_BYTES) throw new EngineError("invalid_input", `${file} is too large for a reference picture (max 32 MB)`);
        await writeAll(dst, buf, bytesRead);
      }
      return name;
    } finally {
      await dst?.close().catch(() => {});
      await src.close().catch(() => {});
    }
  });
}

/** Resolves `<realRoot>/<id>` only when `id` is valid, not a symlink, and resolves strictly inside `realRoot`. */
async function resolveOwnedBrainDir(realRoot: string, id: string | undefined): Promise<string | undefined> {
  if (!id || !CONVERSATION_ID.test(id)) return undefined;
  const candidate = path.join(realRoot, id);
  const info = await lstat(candidate).catch(() => undefined);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return undefined;
  const resolved = await realpath(candidate).catch(() => undefined);
  if (!resolved || !isInsidePath(realRoot, resolved)) return undefined;
  return resolved;
}

/** Extracts candidate picture paths from a reply, including `file://` URLs, Markdown links, and spaced paths. */
function mentionedPaths(response: string): string[] {
  const found: string[] = [];
  const push = (raw: string) => {
    if (found.length >= MAX_MENTIONED_CANDIDATES) return;
    let cleaned = raw.trim().replace(/^["'`(<]+|["'`>),.;:!?]+$/g, "").trim();
    if (!cleaned) return;
    if (/^file:\/\//i.test(cleaned)) {
      try {
        cleaned = fileURLToPath(cleaned);
      } catch {
        return;
      }
    }
    if (PICTURE_EXT.test(cleaned) && !found.includes(cleaned)) found.push(cleaned);
  };
  for (const match of response.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) push(match[1]!);
  for (const match of response.matchAll(/file:\/\/[^\s"'`<>()[\]]+\.(?:png|jpe?g|webp)/gi)) push(match[0]);
  for (const line of response.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^[-*]\s+/, "");
    push(trimmed);
  }
  for (const raw of response.match(/[^\s"'`<>()[\]]+\.(?:png|jpe?g|webp)/gi) ?? []) push(raw);
  return found;
}

/** Validates image magic bytes and decodable headers (PNG/JPEG/WebP chunks) so truncated or corrupt outputs are rejected. */
function verifyPictureBytes(bytes: Buffer): PictureType | undefined {
  const type = pictureType(bytes);
  if (!type) return undefined;
  if (type === "webp") {
    if (bytes.length < 20) return undefined;
    const declared = bytes.readUInt32LE(4) + 8;
    if (declared < 20 || declared > bytes.length) return undefined;
    const fourcc = bytes.subarray(12, 16).toString("ascii");
    if (fourcc !== "VP8 " && fourcc !== "VP8L" && fourcc !== "VP8X") return undefined;
    const chunkSize = bytes.readUInt32LE(16);
    return chunkSize > 0 && 20 + chunkSize <= declared ? "webp" : undefined;
  }
  try {
    decodePicture(bytes, "Antigravity's picture");
    return type;
  } catch {
    return undefined;
  }
}

/** Reads one generated picture strictly from this run's verified brain folder(s), never an arbitrary path. */
async function readGeneratedPicture(
  root: string,
  conversationId: string | undefined,
  subagentIds: readonly string[],
  response: string,
): Promise<{ bytes: Buffer; type: PictureType } | undefined> {
  const realRoot = await realpath(root).catch(() => undefined);
  if (!realRoot) return undefined;
  const primary = await resolveOwnedBrainDir(realRoot, conversationId);
  const secondary = (await Promise.all(subagentIds.map((id) => resolveOwnedBrainDir(realRoot, id)))).filter(
    (dir): dir is string => Boolean(dir && dir !== primary),
  );
  const folders = [...(primary ? [primary] : []), ...secondary];
  if (!folders.length) return undefined;

  const tryFile = async (candidate: string): Promise<{ bytes: Buffer; type: PictureType } | undefined> => {
    const linkInfo = await lstat(candidate).catch(() => undefined);
    if (!linkInfo || linkInfo.isSymbolicLink() || !linkInfo.isFile()) return undefined;
    const resolved = await realpath(candidate).catch(() => undefined);
    if (!resolved || !folders.some((folder) => isInsidePath(folder, resolved))) return undefined;
    if (linkInfo.size > MAX_PICTURE_BYTES) throw new EngineError("failed", "Antigravity's picture is too large");
    const bytes = await readFile(resolved).catch(() => undefined);
    if (!bytes) return undefined;
    if (bytes.length > MAX_PICTURE_BYTES) throw new EngineError("failed", "Antigravity's picture is too large");
    const type = verifyPictureBytes(bytes);
    return type ? { bytes, type } : undefined;
  };

  for (const cleaned of mentionedPaths(response)) {
    const candidates = path.isAbsolute(cleaned) ? [cleaned] : folders.map((folder) => path.join(folder, cleaned));
    for (const candidate of candidates) {
      const found = await tryFile(candidate);
      if (found) return found;
    }
  }

  // Fall back to non-hidden pictures saved inside this run's brain folder(s), primary first, bounded by entries and files.
  for (const folder of folders) {
    const files: { path: string; name: string; mtimeMs: number }[] = [];
    let visited = 0;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > MAX_BRAIN_DEPTH || files.length >= MAX_BRAIN_FILES || visited >= MAX_BRAIN_ENTRIES) return;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (files.length >= MAX_BRAIN_FILES || visited >= MAX_BRAIN_ENTRIES) break;
        visited++;
        if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full, depth + 1);
        } else if (entry.isFile() && PICTURE_EXT.test(entry.name)) {
          const info = await lstat(full).catch(() => undefined);
          if (info && !info.isSymbolicLink() && info.isFile()) files.push({ path: full, name: entry.name, mtimeMs: info.mtimeMs });
        }
      }
    };
    await walk(folder, 0);
    files.sort((a, b) => Number(response.includes(b.name)) - Number(response.includes(a.name)) || b.mtimeMs - a.mtimeMs);
    for (const candidate of files) {
      const found = await tryFile(candidate.path);
      if (found) return found;
    }
  }
  return undefined;
}

/** Strips ANSI escapes, redacts secrets/proxy credentials, drops filler progress lines, and bounds length. */
function sanitizeDetail(text: string, maxChars = 280): string {
  const clean = redactSecrets(sanitizeTerminalText(text));
  const lines = clean
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const substantive = lines.filter((line) => !PROGRESS_CHATTER.test(line));
  const chosen = (substantive.length ? substantive : lines).join(" ").replace(/\s+/g, " ").trim();
  return chosen.length > maxChars ? `${sliceHead(chosen, maxChars - 1)}…` : chosen;
}

export interface FailureInfo {
  errorText: string;
  response: string;
  toolError: string;
  deniedActions: string[];
  status?: string;
  finishedReason?: string;
  noPicture?: boolean;
}

export function classifyFailure(info: FailureInfo): EngineError {
  if (info.finishedReason === "print_timeout") {
    return new EngineError("unavailable", "Antigravity took more than 5 minutes.", { reason: "timeout", retryable: true });
  }
  if (info.finishedReason === "interrupted") {
    return new EngineError("unavailable", "Antigravity was interrupted before finishing.", { reason: "interrupted", retryable: true });
  }
  const errorDetail = sanitizeDetail(info.errorText);
  const responseDetail = sanitizeDetail(info.response);
  const toolDetail = sanitizeDetail(info.toolError);
  const combined = [errorDetail, responseDetail, toolDetail].filter(Boolean).join(" ");
  const detail = errorDetail || responseDetail || toolDetail;

  if (!PROXY_AUTH_ERROR.test(combined) && AUTH_ERROR.test(combined)) {
    return new EngineError("auth_required", "Antigravity CLI isn't signed in. Sign in with `agy login` and try again.", {
      reason: "authentication_required",
      next: ANTIGRAVITY_INSTALL.signIn,
      retryable: false,
    });
  }
  if (RATE_LIMIT_ERROR.test(combined)) {
    return new EngineError("unavailable", "Antigravity is rate-limiting image requests right now. Try again shortly.", {
      reason: "rate_limited",
      retryable: true,
    });
  }
  if (CAPACITY_ERROR.test(combined)) {
    return new EngineError(
      "unavailable",
      "Antigravity's image model is temporarily unavailable (no server capacity). Try again shortly or switch models.",
      { reason: "model_temporarily_unavailable", retryable: true },
    );
  }
  if (QUOTA_ERROR.test(combined)) {
    return new EngineError(
      "failed",
      detail ? `Antigravity couldn't make the picture: ${detail}` : "Antigravity quota is exhausted. Check your Antigravity plan or quota and try again later.",
      { reason: "insufficient_user_quota", retryable: false },
    );
  }
  if (info.deniedActions.length > 0 || PERMISSION_ERROR.test(combined)) {
    const safeActions = [...new Set(info.deniedActions.map((action) => sanitizeDetail(action, 80)).filter(Boolean))].slice(0, 4);
    const blocked = safeActions.length ? ` (${safeActions.join(", ")})` : "";
    return new EngineError(
      "failed",
      detail ? `Antigravity blocked a required action${blocked}: ${detail}` : `Antigravity blocked a required permission${blocked} in headless mode.`,
      { reason: "permission_denied", retryable: false },
    );
  }
  if (SAFETY_ERROR.test(combined)) {
    return new EngineError("failed", detail ? `Antigravity refused to make the picture: ${detail}` : "Antigravity refused to make the picture.", {
      reason: "safety_refusal",
      retryable: false,
    });
  }
  if (info.noPicture) {
    return new EngineError("failed", detail ? `Antigravity made no picture: ${detail}` : NO_PICTURE);
  }
  return new EngineError(
    "failed",
    detail || (info.status ? `Antigravity couldn't make the picture (${info.status}).` : "Antigravity stopped before finishing."),
  );
}

interface AttemptResult {
  code: number | null;
  conversationId?: string;
  resultConversationId?: string;
  subagentIds: string[];
  sealedInit: boolean;
  result?: Message;
  stderr: string;
  stdoutText: string;
  toolError: string;
}

const UNSEALED_CLI_ERROR = () =>
  new EngineError(
    "unavailable",
    "Antigravity CLI did not apply the isolated permission mode required for Antigravity Image. Update it (`agy update`) and try again.",
    { reason: "unsupported_cli", next: ANTIGRAVITY_INSTALL.update, retryable: false },
  );

const abortError = (signal: AbortSignal) =>
  signal.aborted
    ? new EngineError("cancelled", "Cancelled")
    : new EngineError("unavailable", "Antigravity took more than 5 minutes.", { reason: "timeout", retryable: true });

async function runAttempt(
  program: string,
  args: string[],
  workspace: string,
  fullPrompt: string,
  abort: AbortSignal,
  signal: AbortSignal,
  onOwned: (kind: "primary" | "subagent", id: string) => void,
  progress?: (message: string) => void,
): Promise<AttemptResult> {
  if (abort.aborted) throw abortError(signal);
  const child = spawnProgram(program, args, {
    cwd: workspace,
    env: { ...process.env },
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const stderrLines: string[] = [];
  const stderrStream = createTerminalLineStream({
    maxLineChars: 4_000,
    onLine: (line) => {
      if (!line.trim()) return;
      stderrLines.push(line);
      if (stderrLines.length > 64) stderrLines.shift();
    },
  });
  let stdoutText = "";
  let toolError = "";
  let conversationId: string | undefined;
  let resultConversationId: string | undefined;
  let sealedInit = false;
  let promptSent = false;
  const subagentIds = new Set<string>();
  let result: Message | undefined;
  let drawing = false;
  let settled = false;
  let exited = false;

  const ran = await new Promise<{ code: number | null }>((resolve, reject) => {
    const fail = (cause: EngineError) => {
      if (settled) return;
      settled = true;
      abort.removeEventListener("abort", onAbort);
      try {
        child.stdin?.end();
      } catch {
        // Stdin may already be closed.
      }
      reject(cause);
    };
    const onAbort = () => fail(abortError(signal));
    abort.addEventListener("abort", onAbort, { once: true });
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.once("error", (cause) => {
      exited = true;
      fail(new EngineError("failed", couldNotRun("Antigravity CLI", program, cause, ANTIGRAVITY_INSTALL, "OMG_ANTIGRAVITY")));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrStream.push(chunk);
    });
    readRecords(
      child.stdout!,
      (record) => {
        if (record.event === "init") {
          if (!conversationId && typeof record.conversation_id === "string" && record.conversation_id) {
            conversationId = record.conversation_id;
            onOwned("primary", conversationId);
          }
          const init = record.init as Message | undefined;
          // Fail closed BEFORE writing the user prompt if Antigravity did not apply `request-review` isolation.
          if (init?.permission_mode !== "request-review") {
            fail(UNSEALED_CLI_ERROR());
            return;
          }
          sealedInit = true;
          if (!promptSent) {
            promptSent = true;
            try {
              child.stdin?.write(recordLine({ event: "user", message: { content: fullPrompt } }));
              child.stdin?.end();
            } catch {
              // Process may already have failed or exited.
            }
          }
          return;
        }
        if (record.event === "step_update") {
          const step = record.step_update as Message | undefined;
          const recordConvId = typeof record.conversation_id === "string" && record.conversation_id ? record.conversation_id : undefined;
          const stepConvId = typeof step?.conversation_id === "string" && step.conversation_id ? step.conversation_id : undefined;
          const convIds = [recordConvId, stepConvId].filter((id): id is string => Boolean(id));
          if (!conversationId || !convIds.length || convIds.some((id) => id !== conversationId)) return;
          if (step?.step_type === "subagent") {
            if (!drawing) {
              drawing = true;
              progress?.("Antigravity is drawing");
            }
            const subagents = step.subagent_info?.subagents;
            if (Array.isArray(subagents)) {
              for (const sub of subagents as Message[]) {
                if (typeof sub?.conversation_id === "string" && CONVERSATION_ID.test(sub.conversation_id)) {
                  subagentIds.add(sub.conversation_id);
                  onOwned("subagent", sub.conversation_id);
                }
              }
            }
          }
          if (step?.step_type === "tool" && typeof step?.tool_info?.error?.message === "string" && step.tool_info.error.message) {
            toolError = sliceHead(step.tool_info.error.message, 1_000);
          }
        }
        if (record.event === "result" && record.result && typeof record.result === "object") {
          result = record.result as Message;
          if (typeof result.conversation_id === "string" && result.conversation_id) {
            resultConversationId = result.conversation_id;
            if (!conversationId) onOwned("primary", resultConversationId);
          }
        }
      },
      {
        onText: (line) => {
          stdoutText = sliceTail(`${stdoutText}\n${line}`, 4_000);
        },
        onError: (cause) => {
          fail(cause instanceof EngineError ? cause : new EngineError("failed", cause instanceof Error ? cause.message : String(cause)));
        },
      },
    );
    child.once("close", (code, closeSignal) => {
      exited = true;
      if (settled) return;
      settled = true;
      abort.removeEventListener("abort", onAbort);
      resolve({ code: closeSignal ? null : code });
    });
  }).catch(async (cause) => {
    if (!exited) await killProcessTree(child, { graceMs: 1_500 });
    throw cause;
  });

  stderrStream.flush();
  const stderr = sliceTail(stderrLines.join("\n"), 4_000);

  return {
    code: ran.code,
    ...(conversationId ? { conversationId } : {}),
    ...(resultConversationId ? { resultConversationId } : {}),
    subagentIds: [...subagentIds],
    sealedInit,
    ...(result ? { result } : {}),
    stderr,
    stdoutText,
    toolError,
  };
}

/** Cleans up ephemeral Antigravity conversation DBs and removes verified brain artifact dirs only after clean succeeds. */
async function cleanupConversations(
  program: string,
  first: readonly string[],
  root: string,
  primaryIds: readonly string[],
  subagentIds: readonly string[],
  aborted: boolean,
): Promise<void> {
  const validPrimary = [...new Set(primaryIds.filter((id) => CONVERSATION_ID.test(id)))];
  const validSub = [...new Set(subagentIds.filter((id) => CONVERSATION_ID.test(id)))];
  if (!validPrimary.length && !validSub.length) return;

  const cleanedPrimary = new Set<string>();
  const timeout = aborted ? ABORT_CLEANUP_TIMEOUT_MS : CLEANUP_TIMEOUT_MS;
  for (const id of validPrimary) {
    const cleaned = await execProgram(program, [...first, "conversations", "clean", "--yes", id], {
      cwd: os.tmpdir(),
      timeout,
    }).catch(() => undefined);
    const out = `${cleaned?.stdout ?? ""}\n${cleaned?.stderr ?? ""}`;
    if (cleaned?.code === 0 && !(/\bactive\b/i.test(out) && /\bskip/i.test(out))) cleanedPrimary.add(id);
  }

  // `agy conversations clean` intentionally preserves artifact files under brain/<id>/; only remove dirs whose
  // conversation DB was confirmed deleted (never after a failed, timed-out, or skipped active-session clean).
  const realRoot = await realpath(root).catch(() => undefined);
  if (!realRoot) return;
  const allPrimaryCleaned = validPrimary.length > 0 && cleanedPrimary.size === validPrimary.length;
  const toRemove = [...cleanedPrimary, ...(allPrimaryCleaned ? validSub : [])];
  await Promise.all(
    toRemove.map(async (id) => {
      const dir = await resolveOwnedBrainDir(realRoot, id);
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    }),
  );
}

/** Runs one isolated, settings-sealed headless `agy` call and reads the picture saved for that conversation. */
async function generate(
  command: string[],
  options: AntigravityImageOptions,
  prompt: string,
  aspectRatio: string | undefined,
  images: string[] | undefined,
  cwd: string,
  root: string,
  signal: AbortSignal,
  progress?: (message: string) => void,
): Promise<{ bytes: Buffer; type: PictureType }> {
  const runDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "omg-antigravity-image-")));
  const workspace = path.join(runDir, "workspace");
  const settingsFile = path.join(runDir, "settings.json");
  const [program, ...first] = command;
  const ownedPrimaryIds: string[] = [];
  const ownedSubagentIds: string[] = [];
  const trackOwned = (kind: "primary" | "subagent", id: string) => {
    if (!CONVERSATION_ID.test(id)) return;
    const list = kind === "primary" ? ownedPrimaryIds : ownedSubagentIds;
    if (!list.includes(id)) list.push(id);
  };
  try {
    await mkdir(workspace, { mode: 0o700 });
    await writeFile(settingsFile, `${JSON.stringify(sealedAntigravityImageSettings())}\n`, { mode: 0o600 });
    const staged = await stageReferences(images, cwd, root, workspace);
    const fullPrompt = buildPrompt(prompt, aspectRatio, staged);
    const abort = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);

    const buildArgs = (useNoServer: boolean, useLowEffort: boolean): string[] => [
      ...first,
      ...(useNoServer ? ["--no-server"] : []),
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      ...(useLowEffort ? ["--effort", "low"] : []),
      "--sandbox",
      "--disable-slash-commands",
      "--settings",
      settingsFile,
      "--print-timeout",
      `${Math.round(TIMEOUT_MS / 1000)}s`,
    ];

    progress?.("Antigravity is preparing");
    let useNoServer = true;
    let useLowEffort = true;
    let attempt!: AttemptResult;
    for (let tries = 0; tries < 3; tries++) {
      attempt = await runAttempt(program!, buildArgs(useNoServer, useLowEffort), workspace, fullPrompt, abort, signal, trackOwned, progress);
      const startupError = [
        typeof attempt.result?.error === "string" ? attempt.result.error : "",
        attempt.stderr,
        attempt.stdoutText,
      ].join("\n");
      const startupOnly = !attempt.conversationId && !attempt.resultConversationId && attempt.code !== 0;
      if (startupOnly && REQUIRED_UNKNOWN_FLAG.test(startupError)) {
        throw new EngineError("unavailable", "This Antigravity CLI is too old for Antigravity Image. Update it (`agy update`) and try again.", {
          reason: "unsupported_cli",
          next: ANTIGRAVITY_INSTALL.update,
          retryable: false,
        });
      }
      if (startupOnly && useNoServer && NO_SERVER_UNKNOWN_FLAG.test(startupError)) {
        // compat: since 0.0.0-beta.6.5, remove from 0.2.0 and 2027-06-01. Antigravity CLI < 1.6.0 rejects --no-server.
        useNoServer = false;
        continue;
      }
      if (startupOnly && useLowEffort && INVALID_EFFORT_ERROR.test(startupError)) {
        // Saved user models such as Orchestrator or Gemini Argon reject `--effort low` before making any model request.
        useLowEffort = false;
        continue;
      }
      break;
    }

    if (attempt.code === 0 && !attempt.sealedInit) {
      throw UNSEALED_CLI_ERROR();
    }

    const result = attempt.result;
    const status = typeof result?.status === "string" ? result.status : undefined;
    const finishedReason = typeof result?.finished_reason === "string" ? result.finished_reason : undefined;
    const response = typeof result?.response === "string" ? result.response : "";
    const deniedActions = Array.isArray(result?.denied_actions)
      ? (result.denied_actions as Message[])
          .map((item) => (typeof item?.display_name === "string" && item.display_name ? item.display_name : typeof item?.action === "string" ? item.action : ""))
          .filter(Boolean)
      : [];
    const errorText = [typeof result?.error === "string" ? result.error : "", attempt.stderr.trim(), attempt.stdoutText.trim()].find(Boolean) ?? "";

    if (attempt.code !== 0 || status !== "SUCCESS" || (finishedReason && finishedReason !== "normal")) {
      throw classifyFailure({ errorText, response, toolError: attempt.toolError, deniedActions, status, finishedReason });
    }
    if (attempt.conversationId && attempt.resultConversationId && attempt.resultConversationId !== attempt.conversationId) {
      throw new EngineError("failed", "Antigravity returned a result for a different conversation.");
    }
    const effectiveConversationId = attempt.conversationId ?? attempt.resultConversationId;
    if (signal.aborted) throw new EngineError("cancelled", "Cancelled");

    const picture = await readGeneratedPicture(brainRoot(options), effectiveConversationId, attempt.subagentIds, response);
    if (!picture) {
      throw classifyFailure({ errorText, response, toolError: attempt.toolError, deniedActions, status, finishedReason, noPicture: true });
    }
    return picture;
  } finally {
    await rm(runDir, { recursive: true, force: true, maxRetries: 10 }).catch(() => {});
    await cleanupConversations(program!, first, brainRoot(options), ownedPrimaryIds, ownedSubagentIds, signal.aborted);
  }
}

export function antigravityImageEntry(options: AntigravityImageOptions = {}): Entry {
  return defineEntry({
    name: "antigravity_image",
    command: ["antigravity", "image"],
    summary: "Make a picture with your Antigravity CLI (Nano Banana), on the Google account you already signed into",
    description:
      "Runs Antigravity CLI's built-in Nano Banana image generator in a sealed, isolated temp workspace without access to project files except copies of --images references. Saves under .ohmygame/media/antigravity/.",
    risk: "paid",
    scope: "project",
    provides: "image",
    positional: ["prompt"],
    input: Type.Object({
      prompt: Type.String({ minLength: 1, description: "What to draw" }),
      model: Type.Union([Type.Literal("antigravity-image", { title: "Antigravity Image" })], { default: "antigravity-image", description: "Antigravity CLI's built-in Nano Banana image model" }),
      aspectRatio: Type.Optional(Type.Union(RATIOS.map((ratio) => Type.Literal(ratio)), { description: "Width to height, drawn natively by Nano Banana" })),
      images: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 8, description: "Reference pictures in the project" })),
    }),
    async cost() {
      return { model: "Antigravity Image", free: true };
    },
    async run(input, context) {
      if (options.enabled && !options.enabled()) {
        throw new EngineError("unavailable", "Antigravity Image is turned off (`gen.antigravity-image` is off). Enable it in Settings → Providers or run `omg config unset gen.antigravity-image`.", {
          next: "omg config unset gen.antigravity-image",
          retryable: false,
        });
      }
      if (!input.prompt.trim()) throw new EngineError("invalid_input", "Prompt can't be empty.");
      const cwd = context.cwd ?? process.cwd();
      const root = await projectRoot(cwd);
      const { bytes, type } = await generate(
        options.command ?? [antigravityPath()],
        options,
        input.prompt,
        input.aspectRatio,
        input.images,
        cwd,
        root,
        context.signal,
        context.progress,
      );
      if (context.signal.aborted) throw new EngineError("cancelled", "Cancelled");
      const file = await saveGeneratedPicture(root, "antigravity", "antigravity", bytes, type);
      return { text: "Drew it with Antigravity Image:", data: {}, files: [file] };
    },
  });
}
