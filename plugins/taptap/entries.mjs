// TapTap Developer plugin for OhMyGame: connects any game project (Web/H5, Godot, Unity, Cocos, or TapTap Maker)
// to the TapTap Developer Center through the official `@taptap/cli` binary.
//
// CLI distribution follows a contract-gated hybrid strategy:
// - Reuses a compatible local installation (explicit `omg plugin program` override or global `@taptap/cli`), OR
// - Installs/upgrades on demand into `host.data/cli/current` via `omg taptap prepare [--upgrade]`, fetching package
//   metadata (version + official SHA-512 integrity) from registry.npmjs.org, downloading the tarball mirror-first in
//   China time zones (npmmirror -> npmjs fallback), verifying exact official SHA-512 before unpacking only the host
//   OS/arch Go binary + bundled skills, and verifying `contract === "3"` + `>= MIN_CLI_VERSION` before atomic swap.
//
// Credentials remain owned by TapTap's own `~/.taptap-cli/` store. Device-code secrets and immutable review submission
// plans live strictly inside `host.data` (never in `store.json` or project-editable folders) and are never emitted
// in outputs, logs, or progress messages.

import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";

export const PACKAGE_NAME = "@taptap/cli";
export const REQUIRED_CONTRACT = "3";
export const MIN_CLI_VERSION = "2026.12.26";

const OFFICIAL_REGISTRY = "https://registry.npmjs.org";
const MIRROR_REGISTRY = "https://registry.npmmirror.com";
const MAX_SINGLE_PLATFORM_UNPACKED = 96 * 1024 * 1024;
const MAX_ARCHIVE_FILES = 2_000;
const MINUTE = 60_000;
const PLAN_TTL_MS = 15 * MINUTE;
const MAX_RETAINED_PLANS = 32;
const AUTH_POLL_MAX_MS = 15 * MINUTE;
const SUBMIT_TIMEOUT_MS = 10 * MINUTE;
const AUTH_LOCK_STALE_MS = AUTH_POLL_MAX_MS + 5 * MINUTE;
const SUBMIT_LOCK_STALE_MS = SUBMIT_TIMEOUT_MS + 10 * MINUTE;
const PREPARE_LOCK_STALE_MS = 15 * MINUTE;
const SIX_HOURS_SEC = 6 * 3600;
const READ_TIMEOUT_MS = 90_000;
const PRECHECK_TIMEOUT_MS = 3 * MINUTE;
const MAX_AUTH_URL_LEN = 4000;
const VERSION_STATUS_CODE = { "0": "draft", "1": "reviewing", "2": "rejected", "3": "online", "4": "scheduled", "5": "manual_ready" };

const PLATFORM_MAP = { darwin: "darwin", linux: "linux", win32: "windows" };
const ARCH_MAP = { x64: "amd64", arm64: "arm64", riscv64: "riscv64" };
const CHINA_TIMEZONES = new Set([
  "Asia/Shanghai",
  "Asia/Chongqing",
  "Asia/Harbin",
  "Asia/Urumqi",
  "Asia/Hong_Kong",
  "Asia/Macau",
  "Asia/Taipei",
  "PRC",
]);
const TRUSTED_AUTH_SUFFIXES = ["taptap.cn", "taptap.com", "taptap.io", "xd.com", "xd.cn"];
const DEFINITE_ERROR_TYPES = new Set(["validation", "invalid_argument", "precondition", "failed_precondition", "conflict", "permission", "forbidden", "unauthorized", "not_found", "rate_limit", "confirmation_required", "business"]);
const AMBIGUOUS_ERROR_MARKERS = /(?:result_unknown|ambiguous_outcome|timed?\s*out|econnreset|socket hang up|network|aborted)/i;
const SIGNED_OUT_MARKERS = /(?:not logged|unauthenticated|unauthorized|token.*expired|credential.*missing|auth_required|login.*required|未登录|登录.*过期|凭证.*缺失)/i;
const SCREENS = { landscape: 0, portrait: 1 };
const EXCLUDE_HEADER = "# TapTap CLI local project binding";
const EXCLUDE_ENTRY = "/.taptap/";

// ── Pure helpers (exported for unit tests) ──────────────────────────────────────────────────────────────────────

/** Parse a dot-separated version string such as `2026.12.26` or `2026.12.26-beta.1`. */
export function parseVersion(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? "",
  };
}

/** Compare two dot-separated versions: negative if `a < b`, 0 if equal, positive if `a > b`. */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (const key of ["major", "minor", "patch"]) {
    if (pa[key] !== pb[key]) return pa[key] - pb[key];
  }
  if (!pa.prerelease && !pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  return pa.prerelease.localeCompare(pb.prerelease, "en", { numeric: true });
}

/** Validate that an OAuth verification URL uses HTTPS on a trusted TapTap/XD host without credentials or control chars. */
export function isTrustedAuthUrl(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_AUTH_URL_LEN) return false;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  return TRUSTED_AUTH_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/** Normalize and validate `release_schedule` inputs for `precheck` and `submit_review`. */
export function normalizeReleaseSchedule(schedule, releaseTime, nowSec = Math.floor(Date.now() / 1000)) {
  const kind = schedule ?? "immediate";
  if (kind !== "immediate" && kind !== "manual" && kind !== "scheduled_exact") {
    throw new Error(`Unsupported release schedule "${kind}". Use "immediate", "manual", or "scheduled_exact".`);
  }
  if (kind === "scheduled_exact") {
    if (typeof releaseTime !== "number" || !Number.isInteger(releaseTime) || releaseTime <= 0) {
      throw new Error("--release-time (positive Unix timestamp in seconds) is required when --schedule is scheduled_exact.");
    }
    if (releaseTime < nowSec + SIX_HOURS_SEC) {
      throw new Error("Scheduled release time must be at least 6 hours in the future (TapTap front-end rule).");
    }
    return { kind, release_time: releaseTime };
  }
  if (releaseTime !== undefined) {
    throw new Error("--release-time is only valid when --schedule is scheduled_exact.");
  }
  return { kind };
}

/** Extract regular files from a POSIX tar buffer (ustar prefixes, GNU long names, pax paths). */
export function untar(archive) {
  const files = [];
  let longName;
  let pax = {};
  for (let at = 0; at + 512 <= archive.length; ) {
    const header = archive.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) => header.subarray(start, start + length).toString("utf8").replace(/\0[\s\S]*$/, "");
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    if (!Number.isFinite(size) || size < 0) throw new Error("The TapTap CLI archive has a malformed entry size.");
    const type = String.fromCharCode(header[156]);
    const prefix = field(345, 155);
    const name = longName ?? pax.path ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    const body = archive.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") longName = body.toString("utf8").replace(/\0[\s\S]*$/, "");
    else if (type === "x") pax = Object.fromEntries([...body.toString("utf8").matchAll(/^\d+ ([^=]+)=(.*)$/gm)].map((m) => [m[1], m[2]]));
    else if (type === "g") continue;
    else {
      longName = undefined;
      pax = {};
      if (type === "2" || type === "1") throw new Error(`The TapTap CLI archive contains an unexpected link: ${name}`);
      if (type === "0" || type === "\0") files.push({ name, body });
    }
  }
  return files;
}

/** Compute the expected native Go binary path inside the `@taptap/cli` tarball for a given OS/arch. */
export function platformBinaryName(platform = process.platform, arch = process.arch) {
  const osName = PLATFORM_MAP[platform];
  const archName = ARCH_MAP[arch];
  if (!osName || !archName) throw new Error(`Unsupported platform for TapTap CLI: ${platform}-${arch}.`);
  return `taptap-cli-${osName}-${archName}${platform === "win32" ? ".exe" : ""}`;
}

function verifySha512(bytes, integrity) {
  if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) return false;
  return createHash("sha512").update(bytes).digest("base64") === integrity.slice("sha512-".length);
}

/**
 * Verify a downloaded `@taptap/cli` `.tgz` against its official npm `sha512-...` integrity digest, then extract ONLY
 * the target host platform's native binary (`taptap-cli[.exe]`), `package.json`, and embedded `skills/` into `folder`.
 */
export async function extractCli(tgz, integrity, folder, { platform = process.platform, arch = process.arch } = {}) {
  if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) {
    throw new Error("Missing official SHA-512 integrity digest for @taptap/cli.");
  }
  if (!verifySha512(tgz, integrity)) {
    throw new Error("The downloaded @taptap/cli tarball failed official npm SHA-512 verification. Installation aborted.");
  }
  const targetBinEntry = `bin/${platformBinaryName(platform, arch)}`;
  const destBinName = platform === "win32" ? "taptap-cli.exe" : "taptap-cli";
  const entries = untar(gunzipSync(tgz));
  let totalBytes = 0;
  let fileCount = 0;
  let foundBinary = false;

  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  const normalizedFolder = path.resolve(folder);

  for (const file of entries) {
    if (!file.name.startsWith("package/")) {
      throw new Error(`The @taptap/cli archive has a file outside package/: ${file.name}`);
    }
    const relative = file.name.slice("package/".length);
    if (!relative || path.isAbsolute(relative) || relative.split("/").includes("..")) {
      throw new Error(`The @taptap/cli archive has an unsafe path: ${file.name}`);
    }
    let outRelative = null;
    let executable = false;
    if (relative === targetBinEntry) {
      outRelative = destBinName;
      executable = true;
      foundBinary = true;
    } else if (relative === "package.json" || relative.startsWith("skills/")) {
      outRelative = relative;
    } else {
      continue;
    }
    totalBytes += file.body.length;
    fileCount += 1;
    if (totalBytes > MAX_SINGLE_PLATFORM_UNPACKED || fileCount > MAX_ARCHIVE_FILES) {
      await rm(folder, { recursive: true, force: true });
      throw new Error("The @taptap/cli archive exceeded safe extraction bounds.");
    }
    const target = path.resolve(normalizedFolder, outRelative);
    if (!target.startsWith(`${normalizedFolder}${path.sep}`)) {
      await rm(folder, { recursive: true, force: true });
      throw new Error(`Refused to unpack file outside destination: ${file.name}`);
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.body);
    if (executable && platform !== "win32") await chmod(target, 0o755);
  }
  if (!foundBinary) {
    await rm(folder, { recursive: true, force: true });
    throw new Error(`The @taptap/cli archive did not include ${targetBinEntry}.`);
  }
  return path.join(normalizedFolder, destBinName);
}

const preferChinaMirror = () => {
  try {
    return CHINA_TIMEZONES.has(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return false;
  }
};

// ── File & Lock Helpers in host.data ────────────────────────────────────────────────────────────────────────────

const managedDirOf = (data) => path.join(data, "cli", "current");
const managedBinOf = (data) => path.join(managedDirOf(data), process.platform === "win32" ? "taptap-cli.exe" : "taptap-cli");
const authAttemptFileOf = (data) => path.join(data, "auth-attempt.json");
const plansDirOf = (data) => path.join(data, "plans");
const planFileOf = (data, planId) => path.join(plansDirOf(data), `${planId}.json`);

async function writePrivateJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") await chmod(tmp, 0o600).catch(() => {});
  await rename(tmp, file);
}

async function readJsonFile(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (cause) {
    if (cause?.code === "ENOENT") return null;
    throw cause;
  }
}

const lockOwnerFile = (lockDir) => path.join(lockDir, "owner.json");

async function tryAcquireLock(lockDir, staleMs) {
  await mkdir(path.dirname(lockDir), { recursive: true });
  const owner = `${process.pid}-${randomBytes(8).toString("hex")}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await mkdir(lockDir);
      try {
        await writeFile(lockOwnerFile(lockDir), JSON.stringify({ owner, pid: process.pid, createdAt: Date.now() }), { encoding: "utf8", mode: 0o600 });
      } catch (writeCause) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => {});
        throw writeCause;
      }
      return owner;
    } catch (cause) {
      if (cause?.code !== "EEXIST") throw cause;
      const info = await readJsonFile(lockOwnerFile(lockDir)).catch(() => null);
      const dirMtime = await stat(lockDir).then((s) => s.mtimeMs, () => 0);
      const createdAt = typeof info?.createdAt === "number" ? info.createdAt : dirMtime;
      if (createdAt > 0 && Date.now() - createdAt > staleMs) {
        await rm(lockDir, { recursive: true, force: true });
        continue;
      }
      return null;
    }
  }
  return null;
}

async function releaseLock(lockDir, owner) {
  const current = await readJsonFile(lockOwnerFile(lockDir)).catch(() => null);
  if (!current || current.owner !== owner) return;
  await rm(lockDir, { recursive: true, force: true }).catch(() => {});
}

async function withLock(lockDir, busyMessage, work, { staleMs = PREPARE_LOCK_STALE_MS } = {}) {
  const owner = await tryAcquireLock(lockDir, staleMs);
  if (!owner) throw new Error(busyMessage);
  try {
    return await work();
  } finally {
    await releaseLock(lockDir, owner);
  }
}

const appSubmitLockOf = (data, devId, appId) => path.join(data, `submit-${devId}-${appId}.lock`);

function needsWarningApproval(plan) {
  return plan.preauditStatus !== "passed" || (Array.isArray(plan.warnings) && plan.warnings.length > 0);
}

function normalizeRemoteVersionStatus(rawStatus, lastEvent) {
  if (lastEvent === "schedule_cancelled") return "schedule_cancelled";
  const key = rawStatus === undefined || rawStatus === null ? "" : String(rawStatus).trim().toLowerCase();
  return VERSION_STATUS_CODE[key] ?? (key || "unknown");
}

const RECONCILE_TRANSITIONS = {
  reviewing: { state: "submitted", resolvedTo: "submitted" },
  scheduled: { state: "submitted", resolvedTo: "submitted" },
  manual_ready: { state: "submitted", resolvedTo: "submitted" },
  online: { state: "submitted", resolvedTo: "submitted" },
  rejected: { state: "rejected", resolvedTo: "review_rejected" },
  schedule_cancelled: { state: "schedule_cancelled", resolvedTo: "schedule_cancelled" },
  draft: { state: "failed", resolvedTo: "not_submitted_still_draft" },
};

const formatIssues = (items) => items.map((item) => `- ${item.code ? `[${item.code}] ` : ""}${item.message}`).join("\n");

/** Add `/.taptap/` to `.git/info/exclude` inside Maker Git repos so `.taptap/project.json` never enters Maker builds. */
async function excludeTapTapInMakerGit(project) {
  if (!existsSync(path.join(project, ".maker-mcp"))) return;
  const dotGit = path.join(project, ".git");
  const info = await stat(dotGit).catch(() => null);
  if (!info) return;
  let gitDir = dotGit;
  if (info.isFile()) {
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, "utf8").catch(() => ""));
    if (!pointer) return;
    gitDir = path.resolve(project, pointer[1]);
    const common = await readFile(path.join(gitDir, "commondir"), "utf8").catch(() => "");
    if (common.trim()) gitDir = path.resolve(gitDir, common.trim());
  } else if (!info.isDirectory()) return;
  const file = path.join(gitDir, "info", "exclude");
  const current = await readFile(file, "utf8").catch((cause) => (cause?.code === "ENOENT" ? "" : null));
  if (current === null) return;
  const lines = current.split(/\r?\n/).map((line) => line.trim());
  const at = lines.lastIndexOf(EXCLUDE_ENTRY);
  if (at >= 0 && !lines.slice(at + 1).some((line) => line.startsWith("!"))) return;
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${current && !current.endsWith("\n") ? "\n" : ""}${EXCLUDE_HEADER}\n${EXCLUDE_ENTRY}\n`);
}

// ── CLI Discovery, Execution & Error Sanitization ───────────────────────────────────────────────────────────────

class CliError extends Error {
  constructor(message, { type = "failed", subtype = "", code = null, ambiguous = false } = {}) {
    super(message);
    this.type = type;
    this.subtype = subtype;
    this.exitCode = code;
    this.ambiguous = ambiguous;
  }
}

const isJsWrapper = (filePath) => /\.(?:[cm]?js)$/i.test(filePath);
const isWindowsShim = (filePath) => /\.(?:cmd|bat|ps1)$/i.test(filePath);

function cliEnv(host, executablePath) {
  const env = {
    TAPTAP_CLI_NO_UPDATE_NOTIFIER: "1",
    TAPTAP_CLI_NO_SKILLS_NOTIFIER: "1",
    TAPTAP_CLI_NO_TELEMETRY: "1",
  };
  const managedRoot = path.resolve(managedDirOf(host.data));
  if (path.resolve(executablePath).startsWith(`${managedRoot}${path.sep}`)) {
    env.TAPTAP_CLI_BUNDLED_SKILLS_ROOT = managedRoot;
  }
  return env;
}

function tryParseEnvelope(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function sanitizeMessage(raw, secretToScrub) {
  let msg = String(raw ?? "").replace(/\r?\n/g, " ").trim();
  if (secretToScrub && secretToScrub.length >= 4) {
    msg = msg.split(secretToScrub).join("[redacted]");
  }
  msg = msg.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]");
  msg = msg.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "[redacted]");
  msg = msg.replace(/(device_code|access_token|refresh_token|app_secret)\s*[:=]\s*["']?[^\s"',}]+/gi, "$1=[redacted]");
  return msg.slice(0, 600);
}

/** Run `taptap-cli` at an explicit verified path and parse its structured JSON envelope safely. */
async function execCliAt(host, at, args, { timeoutMs = READ_TIMEOUT_MS, scrubSecret, allowNonZero = false } = {}) {
  if (isWindowsShim(at)) {
    throw new CliError(
      `Unsupported Windows command shim (${path.basename(at)}). Run \`omg taptap prepare\` or point \`omg plugin program taptap taptap-cli <path>\` at the native taptap-cli .exe or scripts/run.js.`,
      { type: "invalid_program" },
    );
  }
  const env = cliEnv(host, at);
  let ran;
  try {
    ran = isJsWrapper(at)
      ? await host.run("node", [at, ...args], { env, progress: false, timeoutMs })
      : await host.run("taptap-cli", args, { at, env, progress: false, timeoutMs });
  } catch (cause) {
    const msg = sanitizeMessage(cause?.message ?? String(cause), scrubSecret);
    throw new CliError(msg, { type: "transport", ambiguous: true });
  }

  const outEnvelope = tryParseEnvelope(ran.stdout);
  const errEnvelope = tryParseEnvelope(ran.stderr);
  const envelope = outEnvelope ?? errEnvelope;

  if (ran.exitCode === 0) {
    if (!envelope) {
      throw new CliError(
        `TapTap CLI returned non-JSON or truncated output for \`${args.slice(0, 2).join(" ")}\`. Narrow pagination or check CLI installation.`,
        { type: "truncated_output", code: 0, ambiguous: true },
      );
    }
    if (envelope.ok === false) {
      const err = envelope.error ?? {};
      const type = String(err.type ?? "failed");
      const subtype = String(err.subtype ?? "");
      const ambiguous = AMBIGUOUS_ERROR_MARKERS.test(`${type} ${subtype} ${err.message ?? ""}`);
      throw new CliError(sanitizeMessage(err.message ?? "TapTap CLI reported an error.", scrubSecret), { type, subtype, code: 0, ambiguous });
    }
    return envelope;
  }

  if (allowNonZero && envelope) return envelope;

  const combined = `${ran.stderr ?? ""}\n${ran.stdout ?? ""}`;
  if (SIGNED_OUT_MARKERS.test(combined) || envelope?.error?.type === "auth" || envelope?.error?.subtype === "unauthenticated") {
    throw new CliError("Not signed in to TapTap Developer Center. Run `omg taptap login` (or sign in from Plugins › TapTap Developer › Settings).", {
      type: "auth",
      subtype: "unauthenticated",
      code: ran.exitCode,
    });
  }

  if (envelope?.error) {
    const err = envelope.error;
    const type = String(err.type ?? "failed");
    const subtype = String(err.subtype ?? "");
    const hint = err.hint ? ` (${sanitizeMessage(err.hint, scrubSecret)})` : "";
    const ambiguous = ran.exitCode === null || AMBIGUOUS_ERROR_MARKERS.test(`${type} ${subtype} ${err.message ?? ""}`);
    throw new CliError(`${sanitizeMessage(err.message ?? "TapTap CLI command failed.", scrubSecret)}${hint}`, {
      type,
      subtype,
      code: ran.exitCode,
      ambiguous,
    });
  }

  const ambiguous = ran.exitCode === null || AMBIGUOUS_ERROR_MARKERS.test(combined);
  throw new CliError(
    `TapTap CLI \`${args.slice(0, 2).join(" ")}\` failed${ran.exitCode === null ? " (stopped or timed out)" : ` (exit ${ran.exitCode})`}.`,
    { type: ran.exitCode === null ? "timeout" : "failed", code: ran.exitCode, ambiguous },
  );
}

/** Probe a candidate CLI path for its version, contract, and catalog version. */
async function probeCli(host, at) {
  if (isWindowsShim(at)) {
    return { path: at, compatible: false, reason: "Windows .cmd/.bat/.ps1 shim is unsupported; use native .exe or scripts/run.js." };
  }
  try {
    const env = await execCliAt(host, at, ["version"], { timeoutMs: 15_000 });
    const version = typeof env.data?.version === "string" ? env.data.version : "";
    const contract = env.data?.contract !== undefined ? String(env.data.contract) : "";
    const catalogVersion = typeof env.meta?.catalog?.source_version === "string" ? env.meta.catalog.source_version : undefined;
    const managedRoot = path.resolve(managedDirOf(host.data));
    const managed = path.resolve(at).startsWith(`${managedRoot}${path.sep}`);
    if (contract !== REQUIRED_CONTRACT) {
      return { path: at, version, contract, catalogVersion, managed, compatible: false, reason: `Incompatible TapTap CLI contract "${contract || "unknown"}" (requires contract ${REQUIRED_CONTRACT}).` };
    }
    if (!parseVersion(version) || compareVersions(version, MIN_CLI_VERSION) < 0) {
      return { path: at, version, contract, catalogVersion, managed, compatible: false, reason: `TapTap CLI ${version || "unknown"} is older than required ${MIN_CLI_VERSION}.` };
    }
    return { path: at, version, contract, catalogVersion, managed, compatible: true };
  } catch (cause) {
    return { path: at, compatible: false, reason: cause.message };
  }
}

/**
 * Resolve the active TapTap CLI binary:
 * - Respects an explicit user override (`omg plugin program taptap taptap-cli <path>`) first (checking compatibility).
 * - Otherwise picks the highest compatible `contract === "3"` (`>= MIN_CLI_VERSION`) candidate across managed `@data`
 *   and system installations (preferring managed on equal version).
 */
async function resolveCli(host) {
  const candidates = ((await host.which("taptap-cli", { all: true })) ?? []).filter(Boolean);
  if (!candidates.length) return { ready: null, incompatible: [] };

  const managedRoot = path.resolve(managedDirOf(host.data));
  const isManagedPath = (p) => path.resolve(p).startsWith(`${managedRoot}${path.sep}`);
  const probed = [];
  for (const candidate of candidates) {
    const info = await probeCli(host, candidate);
    probed.push(info);
  }
  const compatible = probed.filter((item) => item.compatible);
  const incompatible = probed.filter((item) => !item.compatible);
  if (!compatible.length) return { ready: null, incompatible };

  // `@data/cli/current/...` is first in manifest `find`; if a non-managed candidate precedes a managed one,
  // it came from an explicit `omg plugin program` override and takes precedence when compatible.
  const first = probed[0];
  if (first?.compatible && !isManagedPath(first.path) && probed.some((item, idx) => idx > 0 && isManagedPath(item.path))) {
    return { ready: first, incompatible };
  }

  compatible.sort((a, b) => {
    const cmp = compareVersions(b.version, a.version);
    if (cmp !== 0) return cmp;
    return Number(isManagedPath(b.path)) - Number(isManagedPath(a.path));
  });
  return { ready: compatible[0], incompatible };
}

async function requireCli(host) {
  const { ready, incompatible } = await resolveCli(host);
  if (ready) return ready;
  if (incompatible.length) {
    const first = incompatible[0];
    throw new Error(
      `${first.reason} Run \`omg taptap prepare --upgrade\` (or \`taptap-cli update\` for a global install) to install TapTap CLI ${MIN_CLI_VERSION} or newer.`,
    );
  }
  throw new Error(
    "TapTap CLI (@taptap/cli) is not installed yet. Run `omg taptap prepare` (or click Prepare in Plugins › TapTap Developer › Settings).",
  );
}

// ── Managed Download & Upgrade (`prepare`) ──────────────────────────────────────────────────────────────────────

/** Fetch latest release metadata from official registry.npmjs.org so version and SHA-512 come from the authoritative source. */
async function fetchOfficialLatest(host) {
  const response = await host.fetch(`${OFFICIAL_REGISTRY}/${PACKAGE_NAME}/latest`, {
    headers: { accept: "application/json" },
    timeoutMs: 30_000,
    retries: 2,
  });
  if (!response.ok) {
    throw new Error(`Could not check latest ${PACKAGE_NAME} metadata from registry.npmjs.org (HTTP ${response.status}).`);
  }
  const meta = await response.json();
  const version = typeof meta?.version === "string" ? meta.version.trim() : "";
  const integrity = typeof meta?.dist?.integrity === "string" ? meta.dist.integrity.trim() : "";
  const officialTarball = typeof meta?.dist?.tarball === "string" ? meta.dist.tarball.trim() : "";
  if (meta?.name !== PACKAGE_NAME || !parseVersion(version) || !integrity.startsWith("sha512-") || !officialTarball.startsWith(`${OFFICIAL_REGISTRY}/`)) {
    throw new Error(`Received invalid release metadata for ${PACKAGE_NAME} from registry.npmjs.org.`);
  }
  if (compareVersions(version, MIN_CLI_VERSION) < 0) {
    throw new Error(`Registry latest ${PACKAGE_NAME}@${version} is older than required ${MIN_CLI_VERSION}.`);
  }
  const mirrorTarball = `${MIRROR_REGISTRY}/${PACKAGE_NAME}/-/cli-${version}.tgz`;
  return { version, integrity, officialTarball, mirrorTarball };
}

async function downloadTarball(host, { version, integrity, officialTarball, mirrorTarball }) {
  const urls = preferChinaMirror()
    ? [
        { source: "npmmirror", url: mirrorTarball },
        { source: "npmjs", url: officialTarball },
      ]
    : [
        { source: "npmjs", url: officialTarball },
        { source: "npmmirror", url: mirrorTarball },
      ];
  let lastError;
  for (const candidate of urls) {
    host.progress(`Downloading @taptap/cli ${version} (${candidate.source})...`);
    try {
      const response = await host.fetch(candidate.url, { timeoutMs: 5 * MINUTE, retries: 1 });
      if (!response.ok) {
        lastError = new Error(`HTTP ${response.status} from ${candidate.source}`);
        continue;
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!verifySha512(bytes, integrity)) {
        lastError = new Error(`SHA-512 mismatch from ${candidate.source}`);
        continue;
      }
      return { bytes, source: candidate.source };
    } catch (cause) {
      lastError = cause;
    }
  }
  throw new Error(`Could not download verified @taptap/cli ${version}: ${lastError?.message ?? "network error"}. Check network/proxy or install globally with \`npm i -g @taptap/cli\`.`);
}

async function prepareCli(host, { upgrade = false } = {}) {
  return withLock(
    path.join(host.data, "prepare.lock"),
    "Another TapTap CLI installation is already in progress.",
    async () => {
      const cliRoot = path.join(host.data, "cli");
      const active = managedDirOf(host.data);
      const previous = path.join(cliRoot, "previous");

      // Crash recovery: if a prior upgrade crashed between moving active -> previous and staging -> active, restore first.
      if (!existsSync(active) && existsSync(previous)) {
        await rename(previous, active);
      }

      const current = await resolveCli(host);
      if (!upgrade && current.ready) {
        return {
          alreadyReady: true,
          ...current.ready,
        };
      }

      host.progress("Checking latest @taptap/cli release on registry.npmjs.org...");
      const release = await fetchOfficialLatest(host);
      if (current.ready && current.ready.managed && compareVersions(current.ready.version, release.version) >= 0) {
        return { alreadyReady: true, ...current.ready };
      }

      const { bytes, source } = await downloadTarball(host, release);
      const staging = path.join(cliRoot, `staging-${process.pid}-${randomBytes(4).toString("hex")}`);

      host.progress(`Verifying SHA-512 and extracting ${platformBinaryName()}...`);
      try {
        await extractCli(bytes, release.integrity, staging);
        const hadActive = existsSync(active);
        if (hadActive) {
          await rm(previous, { recursive: true, force: true });
          await rename(active, previous);
        }
        try {
          await rename(staging, active);
          const verified = await probeCli(host, managedBinOf(host.data));
          if (!verified.compatible) {
            throw new Error(verified.reason || "Installed TapTap CLI failed contract verification.");
          }
          await rm(previous, { recursive: true, force: true });
          return { alreadyReady: false, downloadedFrom: source, ...verified };
        } catch (cause) {
          await rm(active, { recursive: true, force: true }).catch(() => {});
          if (hadActive && existsSync(previous)) {
            try {
              await rename(previous, active);
            } catch (restoreErr) {
              throw new Error(`${cause.message} (additionally failed to restore previous CLI backup: ${restoreErr.message})`);
            }
          }
          throw cause;
        }
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => {});
      }
    },
    { staleMs: PREPARE_LOCK_STALE_MS },
  );
}

// ── Project & Scope Helpers ─────────────────────────────────────────────────────────────────────────────────────

async function readLocalProjectBindings(project) {
  if (!project) return { taptap: null, maker: null, makerPublishHint: null };
  const realRoot = await realpath(project);
  const safeRead = async (...segments) => {
    try {
      const target = await realpath(path.join(project, ...segments));
      const rel = path.relative(realRoot, target);
      if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
      return JSON.parse(await readFile(target, "utf8"));
    } catch {
      return null;
    }
  };
  const taptapRaw = await safeRead(".taptap", "project.json");
  const makerRaw = await safeRead(".maker-mcp", "config.json");
  const makerProj = await safeRead(".project", "project.json");

  const taptap = taptapRaw && typeof taptapRaw === "object"
    ? {
        devId: taptapRaw.developer_id !== undefined ? String(taptapRaw.developer_id) : taptapRaw.dev_id !== undefined ? String(taptapRaw.dev_id) : undefined,
        appId: taptapRaw.app_id !== undefined ? String(taptapRaw.app_id) : undefined,
        packageType: typeof taptapRaw.package_type === "string" ? taptapRaw.package_type : undefined,
      }
    : null;
  const maker = typeof makerRaw?.project_id === "string" && makerRaw.project_id.trim() ? { projectId: makerRaw.project_id.trim() } : null;
  const publishAppId = makerProj?.publish?.app_id;
  const makerPublishHint =
    (typeof publishAppId === "number" && Number.isSafeInteger(publishAppId) && publishAppId > 0) ||
    (typeof publishAppId === "string" && /^\d+$/.test(publishAppId.trim()))
      ? { appId: String(publishAppId).trim() }
      : null;

  return { taptap, maker, makerPublishHint };
}

async function resolveScope(host, cli, input) {
  let devId = input.devId?.trim();
  let appId = input.appId?.trim();
  if (!devId || !appId) {
    const local = await readLocalProjectBindings(host.project);
    if (!devId && local.taptap?.devId) devId = local.taptap.devId;
    if (!appId && local.taptap?.appId) appId = local.taptap.appId;
    if (!devId || !appId) {
      const current = await execCliAt(host, cli.path, ["app", "+current-project", "--json"], { timeoutMs: 20_000 }).catch(() => null);
      const data = current?.data ?? {};
      const boundDev = data.developer_id ?? data.dev_id ?? data.binding?.developer_id;
      const boundApp = data.app_id ?? data.binding?.app_id;
      if (!devId && boundDev !== undefined && boundDev !== null && String(boundDev).trim()) devId = String(boundDev).trim();
      if (!appId && boundApp !== undefined && boundApp !== null && String(boundApp).trim()) appId = String(boundApp).trim();
    }
  }
  if (!devId || !appId) {
    throw new Error(
      "Missing TapTap developer/app binding for this project. Run `omg taptap apps` to list your developers and games, then link with `omg taptap connect --dev-id <id> --app-id <id>`.",
    );
  }
  if (!/^\d+$/.test(devId) || !/^\d+$/.test(appId)) {
    throw new Error("--dev-id and --app-id must be numeric TapTap IDs.");
  }
  return { devId, appId };
}

async function readAuthSummary(host, cli) {
  const env = await execCliAt(host, cli.path, ["auth", "status", "--json"], { timeoutMs: 20_000, allowNonZero: true });
  const data = env?.data ?? {};
  const signedIn = Boolean(data.hasAccessToken && !data.accessTokenExpired && data.authenticated !== false);
  const serverUrl = typeof data.serverUrl === "string" ? data.serverUrl : undefined;
  const userName = typeof data.userName === "string" ? data.userName : typeof data.user?.name === "string" ? data.user.name : undefined;
  const userId = data.userId !== undefined ? String(data.userId) : data.user?.id !== undefined ? String(data.user.id) : undefined;
  const accountKey = `${serverUrl ?? ""}|${userId ?? userName ?? (signedIn ? "signed-in" : "signed-out")}`;
  return {
    signedIn,
    hasAccessToken: Boolean(data.hasAccessToken),
    expired: Boolean(data.accessTokenExpired),
    serverUrl,
    ...(userName ? { userName } : {}),
    ...(userId ? { userId } : {}),
    accountKey,
  };
}

// ── Immutable Submission Plans in host.data ─────────────────────────────────────────────────────────────────────

const PLAN_ID_RE = /^[a-f0-9]{16}$/;

function isKnownPlanRecord(parsed, expectedId) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (parsed.version !== 1) return false;
  if (typeof parsed.planId !== "string" || !PLAN_ID_RE.test(parsed.planId)) return false;
  if (expectedId && parsed.planId !== expectedId) return false;
  return (
    typeof parsed.devId === "string" &&
    parsed.devId.length > 0 &&
    typeof parsed.appId === "string" &&
    parsed.appId.length > 0 &&
    typeof parsed.versionId === "string" &&
    parsed.versionId.length > 0 &&
    typeof parsed.state === "string" &&
    parsed.state.length > 0 &&
    typeof parsed.expiresAt === "number" &&
    Number.isFinite(parsed.expiresAt)
  );
}

async function loadPlans(data, { includeFutureUnresolved = false } = {}) {
  const dir = plansDirOf(data);
  const names = await readdir(dir).catch(() => []);
  const plans = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const expectedId = name.slice(0, -5);
    if (!PLAN_ID_RE.test(expectedId)) continue;
    const parsed = await readJsonFile(path.join(dir, name)).catch(() => null);
    if (isKnownPlanRecord(parsed, expectedId)) {
      plans.push(parsed);
    } else if (
      includeFutureUnresolved &&
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof parsed.version === "number" &&
      parsed.version > 1 &&
      typeof parsed.planId === "string" &&
      parsed.planId === expectedId &&
      typeof parsed.devId === "string" &&
      typeof parsed.appId === "string" &&
      isUnresolved(parsed)
    ) {
      plans.push(parsed);
    }
  }
  return plans.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

async function prunePlans(data) {
  const now = Date.now();
  const plans = await loadPlans(data);
  let kept = 0;
  for (const plan of plans) {
    if (plan.state === "unknown" || plan.state === "submitting") {
      kept += 1;
      continue;
    }
    const expired = typeof plan.expiresAt === "number" && plan.expiresAt < now && plan.state === "ready";
    if (expired || kept >= MAX_RETAINED_PLANS) {
      await rm(planFileOf(data, plan.planId), { force: true }).catch(() => {});
    } else {
      kept += 1;
    }
  }
}

const isUnresolved = (plan) => plan.state === "unknown" || plan.state === "submitting";

async function findUnresolvedAppPlans(data, devId, appId, excludePlanId, { includeFuture = false } = {}) {
  const plans = await loadPlans(data, { includeFutureUnresolved: includeFuture });
  return plans.filter((plan) => plan.devId === devId && plan.appId === appId && plan.planId !== excludePlanId && isUnresolved(plan));
}

function summarizeIssues(items) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    if (typeof item === "string") return { message: item };
    return {
      ...(item?.code ? { code: String(item.code) } : {}),
      ...(Array.isArray(item?.field_ids) && item.field_ids.length ? { fieldIds: item.field_ids.map(String) } : {}),
      message: String(item?.message ?? item?.reason ?? JSON.stringify(item)).slice(0, 400),
    };
  });
}

function resolvePreauditStatus(result) {
  const raw = typeof result?.preaudit_status === "string" ? result.preaudit_status : "";
  if (raw === "passed" || raw === "rejected" || raw === "unavailable") return raw;
  if (raw) return "unknown";
  if (typeof result?.preaudit_passed === "boolean") return result.preaudit_passed ? "passed" : "unknown";
  return "unknown";
}

function describeSchedule(schedule) {
  if (!schedule) return "draft default";
  if (schedule.kind === "immediate") return "immediate release after approval";
  if (schedule.kind === "manual") return "manual release after approval";
  if (schedule.kind === "scheduled_exact") return `scheduled at ${new Date(schedule.release_time * 1000).toISOString()} (${schedule.release_time})`;
  return String(schedule.kind);
}

function scheduleMatches(planSchedule, inputSchedule, inputReleaseTime) {
  const kind = inputSchedule;
  if (planSchedule?.kind !== kind) return false;
  if (kind === "scheduled_exact") return planSchedule.release_time === inputReleaseTime;
  return inputReleaseTime === undefined;
}

const idProperty = (description) => ({ type: "string", pattern: "^[0-9]+$", description });
const SCHEDULE_ENUM = ["immediate", "manual", "scheduled_exact"];

// ── Catalog Entries ─────────────────────────────────────────────────────────────────────────────────────────────

export default [
  {
    name: "status",
    summary: "Check TapTap CLI availability, sign-in status, and this project's TapTap store binding",
    risk: "read",
    examples: [{ input: {}, about: "Check local TapTap CLI and account status" }],
    async run(_input, host) {
      let resolved;
      try {
        resolved = await resolveCli(host);
      } catch (cause) {
        if (/disabled during omg plugin check/i.test(cause.message)) {
          return { text: "TapTap CLI probe skipped during `omg plugin check`.", data: { checked: false } };
        }
        throw cause;
      }

      const local = await readLocalProjectBindings(host.project);
      const pendingAuth = await readJsonFile(authAttemptFileOf(host.data)).catch(() => null);
      const authPending =
        pendingAuth &&
        typeof pendingAuth.deviceCode === "string" &&
        pendingAuth.deviceCode &&
        typeof pendingAuth.expiresAt === "number" &&
        pendingAuth.expiresAt * 1000 > Date.now()
          ? { attemptId: pendingAuth.attemptId, verificationUrl: pendingAuth.verificationUrl, expiresAt: pendingAuth.expiresAt }
          : null;

      let auth = null;
      if (resolved.ready) {
        auth = await readAuthSummary(host, resolved.ready).catch(() => null);
      }

      let activePlan = null;
      let unknownPlan = null;
      if (host.project) {
        const real = await realpath(host.project);
        const allPlans = await loadPlans(host.data);
        const projectPlans = allPlans.filter((p) => p.projectRealpath === real);
        const targetUnresolved =
          local.taptap?.devId && local.taptap?.appId
            ? allPlans.find((p) => p.devId === local.taptap.devId && p.appId === local.taptap.appId && isUnresolved(p))
            : null;
        unknownPlan = targetUnresolved ?? projectPlans.find(isUnresolved) ?? null;
        activePlan =
          projectPlans.find(
            (p) =>
              p.state === "ready" &&
              p.expiresAt > Date.now() &&
              (!local.taptap?.appId || (p.appId === local.taptap.appId && p.devId === local.taptap.devId)),
          ) ?? null;
      }

      const lines = [];
      if (resolved.ready) {
        lines.push(
          `TapTap CLI: v${resolved.ready.version} (contract ${resolved.ready.contract}, ${resolved.ready.managed ? "managed" : "system"})${resolved.ready.catalogVersion ? ` · catalog ${resolved.ready.catalogVersion}` : ""}`,
        );
      } else if (resolved.incompatible.length) {
        lines.push(`TapTap CLI needs upgrade: ${resolved.incompatible[0].reason} Run \`omg taptap prepare --upgrade\`.`);
      } else {
        lines.push("TapTap CLI is not installed yet: run `omg taptap prepare` (or `npm i -g @taptap/cli`).");
      }

      if (auth) {
        lines.push(
          auth.signedIn
            ? `Account: signed in${auth.userName ? ` (${auth.userName})` : ""}${auth.serverUrl ? ` · ${auth.serverUrl}` : ""}`
            : auth.expired
              ? "Account: session expired — run `omg taptap login`."
              : "Account: not signed in — run `omg taptap login`.",
        );
      }
      if (authPending && !auth?.signedIn) {
        lines.push(`Pending login attempt: ${authPending.attemptId} (expires ${new Date(authPending.expiresAt * 1000).toISOString()}).`);
      }
      if (host.project) {
        if (local.taptap?.appId && local.taptap?.devId) {
          lines.push(`Linked TapTap app: developer ${local.taptap.devId}, app ${local.taptap.appId}.`);
        } else {
          lines.push("Linked TapTap app: none yet (`omg taptap apps` then `omg taptap connect --dev-id <id> --app-id <id>`).");
        }
        if (local.maker?.projectId) {
          lines.push(`TapTap Maker project detected: ${local.maker.projectId}${local.makerPublishHint ? ` (Maker project.json hints app ${local.makerPublishHint.appId})` : ""}.`);
        }
        if (unknownPlan) {
          lines.push(`Submission reconciliation needed: plan ${unknownPlan.planId} (app ${unknownPlan.appId}, version ${unknownPlan.versionId}) ended with unknown outcome. Run \`omg taptap review-status\` before retrying.`);
        } else if (activePlan) {
          lines.push(`Active precheck plan: ${activePlan.planId} for app ${activePlan.appId} version ${activePlan.versionId} (rev ${activePlan.revision}, ${activePlan.blockers.length} blocker(s), pre-audit: ${activePlan.preauditStatus}).`);
        }
      }

      return {
        text: lines.join("\n"),
        data: {
          cli: resolved.ready
            ? { path: resolved.ready.path, version: resolved.ready.version, contract: resolved.ready.contract, catalogVersion: resolved.ready.catalogVersion, managed: resolved.ready.managed }
            : null,
          incompatible: resolved.incompatible.map(({ path: p, version, contract, reason }) => ({ path: p, version, contract, reason })),
          auth,
          authPending,
          project: host.project
            ? {
                binding: local.taptap,
                maker: local.maker,
                makerPublishHint: local.makerPublishHint,
                unknownPlan: unknownPlan ? { planId: unknownPlan.planId, appId: unknownPlan.appId, versionId: unknownPlan.versionId, updatedAt: unknownPlan.updatedAt } : null,
                activePlan: activePlan
                  ? {
                      planId: activePlan.planId,
                      devId: activePlan.devId,
                      appId: activePlan.appId,
                      appName: activePlan.appName,
                      versionId: activePlan.versionId,
                      revision: activePlan.revision,
                      releaseSchedule: activePlan.releaseSchedule,
                      preauditStatus: activePlan.preauditStatus,
                      blockers: activePlan.blockers ?? [],
                      warnings: activePlan.warnings ?? [],
                      blockerCount: activePlan.blockers?.length ?? 0,
                      warningCount: activePlan.warnings?.length ?? 0,
                      needsWarningApproval: needsWarningApproval(activePlan),
                      expiresAt: activePlan.expiresAt,
                    }
                  : null,
              }
            : null,
        },
      };
    },
  },
  {
    name: "prepare",
    summary: "Install or upgrade the official @taptap/cli binary into this plugin's local data folder",
    description:
      "Fetches the latest @taptap/cli release metadata and official SHA-512 digest from registry.npmjs.org, downloads the archive (mirror-first in China with automatic npmjs fallback), verifies the SHA-512 digest before extracting only this computer's native Go binary and bundled skills into `~/.ohmygame/plugin-data/taptap/`, and verifies contract 3 compatibility before activating. Reuses an already compatible CLI unless --upgrade is passed.",
    risk: "write",
    scope: "global",
    input: {
      type: "object",
      properties: {
        upgrade: { type: "boolean", default: false, description: "Check registry.npmjs.org for a newer @taptap/cli release and upgrade the managed binary" },
      },
    },
    async run(input, host) {
      const result = await prepareCli(host, { upgrade: Boolean(input.upgrade) });
      const text = result.alreadyReady
        ? `TapTap CLI v${result.version} (contract ${result.contract}, ${result.managed ? "managed" : "system"}) is already ready.`
        : `Installed TapTap CLI v${result.version} (contract ${result.contract}) from ${result.downloadedFrom}. Next: omg taptap login.`;
      return {
        text,
        data: {
          version: result.version,
          contract: result.contract,
          catalogVersion: result.catalogVersion,
          managed: result.managed,
          alreadyReady: result.alreadyReady,
          downloadedFrom: result.downloadedFrom,
        },
      };
    },
  },
  {
    name: "login",
    summary: "Start TapTap Developer Center browser authorization (device-code flow)",
    description:
      "Starts TapTap's link-based authorization (`taptap-cli auth login --no-wait --json`), keeps the device code private inside this plugin's local data folder, and returns the verified HTTPS authorization URL. Open the URL in your browser and then run `omg taptap login-finish` to complete sign-in. Credentials stay in TapTap's own ~/.taptap-cli store.",
    risk: "write",
    scope: "global",
    input: { type: "object", properties: {} },
    async run(_input, host) {
      const cli = await requireCli(host);
      const env = await execCliAt(host, cli.path, ["auth", "login", "--no-wait", "--json"], { timeoutMs: 30_000 });
      const data = env.data ?? {};
      const verificationUrl = typeof data.verification_url === "string" ? data.verification_url.trim() : "";
      const deviceCode = typeof data.device_code === "string" ? data.device_code.trim() : "";
      if (!verificationUrl || !deviceCode) {
        throw new Error("TapTap CLI did not return an authorization link. Try again or run `taptap-cli auth login` in a terminal.");
      }
      if (!isTrustedAuthUrl(verificationUrl)) {
        throw new Error("TapTap CLI returned an untrusted authorization URL; refused to present it.");
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const expiresAt =
        typeof data.expires_at === "number" && Number.isFinite(data.expires_at)
          ? Math.floor(data.expires_at)
          : nowSec + (typeof data.expires_in === "number" && Number.isFinite(data.expires_in) ? Math.floor(data.expires_in) : 600);
      const interval = typeof data.interval === "number" && Number.isFinite(data.interval) && data.interval > 0 ? Math.floor(data.interval) : 5;
      const attemptId = randomBytes(8).toString("hex");

      await writePrivateJson(authAttemptFileOf(host.data), {
        attemptId,
        deviceCode,
        verificationUrl,
        expiresAt,
        interval,
        createdAt: Date.now(),
      });

      // Stream bare URL over CLI SSE (capped at MAX_AUTH_URL_LEN <= 4096) so it never truncates.
      host.progress(verificationUrl, { prompt: true });
      return {
        text: `Open this URL in your browser to authorize TapTap:\n${verificationUrl}\n\nAfter approving, run \`omg taptap login-finish\` (attempt ${attemptId}).`,
        data: { attemptId, verificationUrl, expiresAt, interval },
      };
    },
  },
  {
    name: "login_finish",
    command: ["login-finish"],
    summary: "Complete a pending TapTap Developer Center login after authorizing in the browser",
    description:
      "Polls TapTap's device-code authorization started by `omg taptap login` until approved or expired, then verifies the signed-in session. Keeps the device code private and never prints credentials.",
    risk: "write",
    scope: "global",
    input: {
      type: "object",
      properties: {
        attempt: { type: "string", pattern: "^[a-f0-9]{16}$", description: "Optional attempt ID returned by `omg taptap login`" },
      },
    },
    async run(input, host) {
      const cli = await requireCli(host);
      return withLock(
        path.join(host.data, "auth-poll.lock"),
        "Another TapTap login check is already running.",
        async () => {
          const attemptFile = authAttemptFileOf(host.data);
          const pending = await readJsonFile(attemptFile);
          if (!pending || typeof pending.deviceCode !== "string" || !pending.deviceCode) {
            const auth = await readAuthSummary(host, cli).catch(() => null);
            if (auth?.signedIn) return { text: "Already signed in to TapTap Developer Center.", data: { signedIn: true, auth } };
            throw new Error("No pending TapTap login attempt. Run `omg taptap login` first.");
          }
          if (input.attempt && input.attempt !== pending.attemptId) {
            throw new Error(`Login attempt ${input.attempt} does not match the active attempt (${pending.attemptId}). Run \`omg taptap login\` to start a fresh authorization.`);
          }
          const clearIfSameAttempt = async () => {
            const latest = await readJsonFile(attemptFile).catch(() => null);
            if (latest?.attemptId === pending.attemptId) {
              await rm(attemptFile, { force: true }).catch(() => {});
            }
          };
          const remainingMs = pending.expiresAt * 1000 - Date.now();
          if (remainingMs <= 0) {
            await clearIfSameAttempt();
            throw new Error("The TapTap authorization link expired. Run `omg taptap login` to generate a new link.");
          }
          host.progress("Waiting for TapTap browser authorization to complete...");
          const args = [
            "auth",
            "login",
            "--device-code",
            pending.deviceCode,
            "--expires-at-unix",
            String(pending.expiresAt),
            "--interval-seconds",
            String(pending.interval ?? 5),
            "--json",
          ];
          try {
            await execCliAt(host, cli.path, args, {
              timeoutMs: Math.min(AUTH_POLL_MAX_MS, Math.max(15_000, remainingMs + 10_000)),
              scrubSecret: pending.deviceCode,
            });
          } catch (cause) {
            if (/expired/i.test(cause.message) || pending.expiresAt * 1000 <= Date.now()) {
              await clearIfSameAttempt();
            }
            throw cause;
          }
          // Check whether a newer login attempt or logout superseded this polling attempt while it was running.
          // Because `auth-poll.lock` serializes `login-finish`, no newer poll could have succeeded in parallel;
          // revoke whatever credentials this superseded poll just committed before reporting supersession.
          const afterAttempt = await readJsonFile(attemptFile).catch(() => null);
          if (!afterAttempt || afterAttempt.loggedOut || afterAttempt.attemptId !== pending.attemptId) {
            await execCliAt(host, cli.path, ["auth", "logout", "--json"], { timeoutMs: 20_000 }).catch(() => {});
            throw new Error("This login attempt was superseded by a newer login or logout while waiting. Check `omg taptap status` and finish the latest login link if needed.");
          }
          await clearIfSameAttempt();
          const auth = await readAuthSummary(host, cli);
          if (!auth.signedIn) {
            throw new Error("TapTap authorization finished, but no active session was confirmed. Run `omg taptap status` to check.");
          }
          return {
            text: `Signed in to TapTap Developer Center${auth.userName ? ` as ${auth.userName}` : ""}.`,
            data: { signedIn: true, auth },
          };
        },
        { staleMs: AUTH_LOCK_STALE_MS },
      );
    },
  },
  {
    name: "logout",
    summary: "Sign out of TapTap Developer Center and clear saved local TapTap CLI credentials",
    risk: "write",
    scope: "global",
    input: { type: "object", properties: {} },
    async run(_input, host) {
      await writePrivateJson(authAttemptFileOf(host.data), { version: 1, loggedOut: true, at: Date.now() }).catch(() => {});
      const cli = await requireCli(host);
      await execCliAt(host, cli.path, ["auth", "logout", "--json"], { timeoutMs: 20_000 });
      return { text: "Signed out of TapTap Developer Center.", data: { signedIn: false } };
    },
  },
  {
    name: "apps",
    summary: "List your TapTap developer accounts, or list games under a developer account",
    description:
      "Without --dev-id, lists visible developer accounts (`developer +list`). With --dev-id, lists paged games under that developer (`app +list`, bounded page size to stay compact). Present candidates to the user before linking or mutating.",
    risk: "read",
    scope: "global",
    input: {
      type: "object",
      properties: {
        devId: idProperty("Developer account ID; omit to list your developer accounts"),
        query: { type: "string", maxLength: 100, description: "Optional game name keyword or numeric app ID filter (requires --dev-id)" },
        page: { type: "integer", minimum: 1, default: 1, description: "1-based page number (requires --dev-id)" },
        pageSize: { type: "integer", minimum: 1, maximum: 50, default: 20, description: "Games per page (max 50)" },
      },
    },
    async run(input, host) {
      const cli = await requireCli(host);
      if (!input.devId) {
        const env = await execCliAt(host, cli.path, ["developer", "+list", "--json"], { timeoutMs: READ_TIMEOUT_MS });
        const raw = env.data?.developers ?? env.data?.list ?? env.data?.result?.list ?? (Array.isArray(env.data) ? env.data : []);
        const developers = Array.isArray(raw)
          ? raw.map((item) => ({
              id: String(item.developer_id ?? item.id ?? ""),
              name: String(item.name ?? item.title ?? item.developer_name ?? item.id ?? ""),
              ...(item.status_label || item.status ? { status: String(item.status_label ?? item.status) } : {}),
            }))
          : [];
        const guidance = env.data?.developers?.guidance ?? env.data?.guidance ?? null;
        if (!developers.length) {
          const createUrl = guidance?.create_url;
          return {
            text: createUrl ? `No TapTap developer accounts found. Register a developer account at:\n${createUrl}` : "No TapTap developer accounts found for this login.",
            data: { developers: [], guidance },
          };
        }
        return {
          text: developers.map((d) => `${d.id}  ${d.name}${d.status ? ` [${d.status}]` : ""}`).join("\n"),
          data: { developers },
        };
      }

      const args = [
        "app",
        "+list",
        "--dev-id",
        input.devId,
        "--page",
        String(input.page ?? 1),
        "--page-size",
        String(input.pageSize ?? 20),
        "--json",
      ];
      if (input.query?.trim()) args.push("--kw", input.query.trim());
      const env = await execCliAt(host, cli.path, args, { timeoutMs: READ_TIMEOUT_MS });
      const raw = env.data?.apps ?? env.data?.list ?? env.data?.result?.list ?? (Array.isArray(env.data) ? env.data : []);
      const apps = Array.isArray(raw)
        ? raw.map((item) => ({
            id: String(item.app_id ?? item.id ?? ""),
            name: String(item.title ?? item.name ?? item.app_name ?? item.id ?? ""),
            status: String(item.review_status_label ?? item.status_label ?? item.status ?? "unknown"),
            ...(typeof item.page_url === "string" ? { pageUrl: item.page_url } : {}),
          }))
        : [];
      const total = Number(env.data?.total ?? env.data?.result?.total ?? apps.length);
      return {
        text: apps.length
          ? apps.map((a) => `${a.id}  ${a.name} [${a.status}]`).join("\n")
          : `No games found under developer ${input.devId}${input.query ? ` matching "${input.query}"` : ""}.`,
        data: { devId: input.devId, page: input.page ?? 1, pageSize: input.pageSize ?? 20, total, apps },
      };
    },
  },
  {
    name: "connect",
    summary: "Verify and link this project to a TapTap developer account and game app",
    description:
      "Verifies the developer ID and app ID with TapTap and saves the non-secret binding in `.taptap/project.json` (and adds `/.taptap/` to `.git/info/exclude` inside TapTap Maker Git repositories). Does not edit store fields or submit anything.",
    risk: "write",
    scope: "project",
    input: {
      type: "object",
      properties: {
        devId: idProperty("TapTap developer account ID"),
        appId: idProperty("TapTap game app ID"),
        packageType: { type: "string", enum: ["apk", "windows", "h5", "mini_app", "spark"], description: "Optional package type metadata recorded in .taptap/project.json" },
      },
      required: ["devId", "appId"],
    },
    async run(input, host) {
      const cli = await requireCli(host);
      const args = ["app", "+bind-project", "--dev-id", input.devId, "--app-id", input.appId, "--json"];
      if (input.packageType) args.push("--package-type", input.packageType);
      const env = await execCliAt(host, cli.path, args, { timeoutMs: READ_TIMEOUT_MS });
      await excludeTapTapInMakerGit(host.project);
      const title = env.data?.title ?? env.data?.app_name ?? env.data?.binding?.title;
      return {
        text: `Linked this project to TapTap app ${title ? `"${title}" (${input.appId})` : input.appId} under developer ${input.devId}.`,
        data: { devId: input.devId, appId: input.appId, ...(title ? { title: String(title) } : {}), raw: env.data },
      };
    },
  },
  {
    name: "readiness",
    summary: "Inspect TapTap store submission readiness, blockers, qualifications, and package/Spark status",
    description:
      "Runs `taptap-cli app +readiness --json` and reads bound packages (plus Spark versions when applicable) without modifying the draft. Surfaces blockers, qualification status, release settings, and Spark/package readiness.",
    risk: "read",
    scope: "project",
    input: {
      type: "object",
      properties: {
        devId: idProperty("TapTap developer ID (defaults to this project's .taptap/project.json binding)"),
        appId: idProperty("TapTap app ID (defaults to this project's .taptap/project.json binding)"),
        withPrecheck: { type: "boolean", default: false, description: "Also include content pre-audit feedback in the readiness report" },
        schedule: { type: "string", enum: SCHEDULE_ENUM, description: "Optional intended release schedule when --with-precheck is set" },
        releaseTime: { type: "integer", minimum: 1, description: "Unix seconds when --schedule is scheduled_exact" },
        playOn: {
          type: "array",
          items: { type: "string", enum: ["android", "ios", "pc"] },
          maxItems: 3,
          description: "Optional target platforms to check package bindings and distribution settings against",
        },
        locale: { type: "string", enum: ["zh-CN", "en-US"], default: "zh-CN", description: "Language for server readiness messages" },
      },
    },
    async run(input, host) {
      const cli = await requireCli(host);
      const { devId, appId } = await resolveScope(host, cli, input);
      const args = ["app", "+readiness", "--dev-id", devId, "--app-id", appId, "--json", "--locale", input.locale ?? "zh-CN"];
      if (input.withPrecheck) {
        args.push("--with-precheck");
        if (input.schedule) {
          const normalized = normalizeReleaseSchedule(input.schedule, input.releaseTime);
          args.push("--release-schedule", JSON.stringify(normalized));
        }
      }
      if (Array.isArray(input.playOn) && input.playOn.length) {
        for (const platform of input.playOn) args.push("--play-on", platform);
      }
      host.progress("Checking TapTap store readiness...");
      const local = await readLocalProjectBindings(host.project);
      const [readinessEnv, packagesEnv, bindEnv, verEnv] = await Promise.all([
        execCliAt(host, cli.path, args, { timeoutMs: PRECHECK_TIMEOUT_MS }),
        execCliAt(host, cli.path, ["app", "list-packages", "--dev-id", devId, "--app-id", appId], { timeoutMs: READ_TIMEOUT_MS }).catch(() => null),
        local.maker
          ? execCliAt(host, cli.path, ["app", "get-spark-binding-info", "--dev-id", devId, "--app-id", appId], { timeoutMs: READ_TIMEOUT_MS }).catch(() => null)
          : null,
        local.maker
          ? execCliAt(
              host,
              cli.path,
              ["package-management", "list-spark-versions", "--dev-id", devId, "--app-id", appId, "--data", JSON.stringify({ page: 1, page_size: 10 })],
              { timeoutMs: READ_TIMEOUT_MS },
            ).catch(() => null)
          : null,
      ]);
      const sparkBinding = bindEnv?.data?.result ?? null;
      const sparkVersions = verEnv?.data?.result ?? null;

      const report = readinessEnv.data ?? {};
      const blockers = summarizeIssues(report.blockers ?? report.submission?.blockers ?? []);
      const warnings = summarizeIssues(report.warnings ?? report.submission?.warnings ?? []);
      const lines = [`TapTap readiness for app ${appId} (developer ${devId}):`];
      if (report.app?.title) lines.push(`Game: ${report.app.title}`);
      if (report.app?.version_id) lines.push(`Draft version: ${report.app.version_id}${report.app.status ? ` [${report.app.status}]` : ""}`);
      lines.push(blockers.length ? `Blockers (${blockers.length}):\n${formatIssues(blockers)}` : "Blockers: none reported.");
      if (warnings.length) {
        lines.push(`Warnings (${warnings.length}):\n${formatIssues(warnings)}`);
      }
      if (sparkBinding) {
        lines.push(
          sparkBinding.binding_status === 1
            ? `Spark project binding: linked to ${sparkBinding.project_id}`
            : `Spark project binding: not linked yet${local.maker ? ` (local Maker project: ${local.maker.projectId})` : ""}.`,
        );
      }

      return {
        text: lines.join("\n"),
        data: {
          devId,
          appId,
          readiness: report,
          blockers,
          warnings,
          packages: packagesEnv?.data?.result ?? null,
          sparkBinding,
          sparkVersions,
          localMaker: local.maker,
        },
      };
    },
  },
  {
    name: "precheck",
    summary: "Run TapTap review snapshot + precheck and save an immutable submission plan",
    description:
      "Runs TapTap's read-only 2-step pre-submission check (`prepare-review-snapshot` then `precheck-review` with your chosen release schedule), verifies both steps target the exact same draft version, and saves a short-lived immutable submission plan inside this plugin's private data folder. Pass the returned plan details to `omg taptap submit-review` only after explicit user approval.",
    risk: "read",
    scope: "project",
    input: {
      type: "object",
      properties: {
        devId: idProperty("TapTap developer ID (defaults to linked project)"),
        appId: idProperty("TapTap app ID (defaults to linked project)"),
        appName: { type: "string", minLength: 1, maxLength: 120, description: "Optional display name of the game shown in confirmation prompts" },
        schedule: { type: "string", enum: SCHEDULE_ENUM, default: "immediate", description: "Intended release schedule: immediate, manual, or scheduled_exact" },
        releaseTime: { type: "integer", minimum: 1, description: "Positive Unix timestamp in seconds (required when --schedule is scheduled_exact; must be >= now + 6 hours)" },
      },
    },
    async run(input, host) {
      const cli = await requireCli(host);
      const { devId, appId } = await resolveScope(host, cli, input);
      const releaseSchedule = normalizeReleaseSchedule(input.schedule ?? "immediate", input.releaseTime);
      const auth = await readAuthSummary(host, cli);
      if (!auth.signedIn) {
        throw new Error("Not signed in to TapTap Developer Center. Run `omg taptap login` first.");
      }

      const realRoot = await realpath(host.project);
      const pendingUnknown = (await findUnresolvedAppPlans(host.data, devId, appId, undefined, { includeFuture: true }))[0];
      if (pendingUnknown) {
        throw new Error(
          `Previous submission plan ${pendingUnknown.planId} (version ${pendingUnknown.versionId}) ended with an unknown outcome. Run \`omg taptap review-status\` to reconcile before starting a new precheck.`,
        );
      }

      host.progress("Preparing TapTap review snapshot...");
      const snapEnv = await execCliAt(host, cli.path, ["app", "prepare-review-snapshot", "--dev-id", devId, "--app-id", appId], { timeoutMs: PRECHECK_TIMEOUT_MS });
      const snap = snapEnv.data?.result ?? {};
      const versionId = typeof snap.version_id === "string" && snap.version_id.trim() ? snap.version_id.trim() : "";
      const revision = snap.revision !== undefined && snap.revision !== null ? String(snap.revision) : "";
      if (!versionId || !revision) {
        throw new Error("TapTap CLI `prepare-review-snapshot` did not return version_id and revision. Verify the app has an editable draft.");
      }

      host.progress("Running TapTap review precheck...");
      const preEnv = await execCliAt(
        host,
        cli.path,
        ["app", "precheck-review", "--dev-id", devId, "--app-id", appId, "--data", JSON.stringify({ release_schedule: releaseSchedule })],
        { timeoutMs: PRECHECK_TIMEOUT_MS },
      );
      const pre = preEnv.data?.result ?? {};
      const preVersionId = typeof pre.version_id === "string" ? pre.version_id.trim() : "";
      if (!preVersionId || preVersionId !== versionId) {
        throw new Error(`Precheck draft version (${preVersionId || "missing"}) did not match snapshot version (${versionId}). Re-run \`omg taptap precheck\`.`);
      }

      const blockers = summarizeIssues(pre.blockers);
      const warnings = [...summarizeIssues(snap.warnings), ...summarizeIssues(pre.warnings)];
      const preauditStatus = resolvePreauditStatus(pre);

      let appName = input.appName?.trim() || "";
      if (!appName) {
        const current = await execCliAt(host, cli.path, ["app", "+current-project", "--json"], { timeoutMs: 20_000 }).catch(() => null);
        appName = String(current?.data?.title ?? current?.data?.app_name ?? current?.data?.binding?.title ?? `App ${appId}`).trim();
      }

      const now = Date.now();
      const planId = randomBytes(8).toString("hex");
      const idempotencyKey = `omg-review-${appId}-${versionId}-${planId}`;
      const plan = {
        version: 1,
        planId,
        projectRealpath: realRoot,
        accountKey: auth.accountKey,
        cliVersion: cli.version, // diagnostic metadata
        devId,
        appId,
        appName,
        versionId,
        revision,
        releaseSchedule,
        blockers,
        warnings,
        preauditStatus,
        changes: Array.isArray(snap.changes) ? snap.changes : [],
        idempotencyKey,
        state: "ready",
        createdAt: now,
        updatedAt: now,
        expiresAt: now + PLAN_TTL_MS,
      };
      await writePrivateJson(planFileOf(host.data, planId), plan);
      await prunePlans(host.data);

      const preauditLine =
        preauditStatus === "passed"
          ? "Content pre-audit: passed"
          : preauditStatus === "rejected"
            ? "Content pre-audit: REJECTED (advisory — does not hard-block submission, but likely rejected during human review; pass --allow-warnings only after explicit confirmation)"
            : preauditStatus === "unavailable"
              ? "Content pre-audit: UNAVAILABLE (machine pre-audit service did not return a verdict — this is NOT a content rejection; retry precheck later or pass --allow-warnings to submit directly)"
              : "Content pre-audit: unknown (no verdict returned)";

      const lines = [
        `Precheck plan ${planId} ready for "${appName}" (app ${appId}, dev ${devId}).`,
        `Draft: version ${versionId}, revision ${revision} · Schedule: ${describeSchedule(releaseSchedule)}`,
        blockers.length ? `Blockers (${blockers.length}):\n${formatIssues(blockers)}` : "Blockers: none",
        preauditLine,
        ...(warnings.length ? [`Warnings (${warnings.length}):\n${formatIssues(warnings)}`] : []),
        `Expires: ${new Date(plan.expiresAt).toISOString()}`,
      ];

      return {
        text: lines.join("\n"),
        data: {
          planId,
          devId,
          appId,
          appName,
          versionId,
          revision,
          releaseSchedule,
          blockers,
          warnings,
          preauditStatus,
          changes: plan.changes,
          needsWarningApproval: needsWarningApproval(plan),
          canSubmitDirectly: blockers.length === 0 && !needsWarningApproval(plan),
          expiresAt: plan.expiresAt,
        },
      };
    },
  },
  {
    name: "submit_review",
    command: ["submit-review"],
    summary: "Submit a prechecked TapTap store draft for review (public, requires confirmation)",
    description:
      "Submits the exact draft validated by `omg taptap precheck`. All human-readable target fields (appId, appName, versionId, revision, schedule) must match the saved immutable plan in plugin data, and the live draft snapshot is re-verified immediately before calling `taptap-cli app submit-review --yes` with the plan's stable idempotency key. Only run after explicit user approval.",
    risk: "public",
    scope: "project",
    input: {
      type: "object",
      properties: {
        plan: { type: "string", pattern: "^[a-f0-9]{16}$", description: "Plan ID returned by `omg taptap precheck`" },
        devId: idProperty("TapTap developer ID matching the precheck plan"),
        appId: idProperty("TapTap app ID matching the precheck plan"),
        appName: { type: "string", minLength: 1, maxLength: 120, description: "Game display name matching the precheck plan" },
        versionId: { type: "string", minLength: 1, maxLength: 64, description: "Draft version_id matching the precheck plan" },
        revision: { type: "string", minLength: 1, maxLength: 64, description: "Draft revision matching the precheck plan" },
        schedule: { type: "string", enum: SCHEDULE_ENUM, description: "Release schedule matching the precheck plan" },
        releaseTime: { type: "integer", minimum: 1, description: "Unix seconds matching the precheck plan (only for scheduled_exact)" },
        allowWarnings: {
          type: "boolean",
          default: false,
          description: "Explicitly proceed when preaudit_status is rejected/unavailable/unknown or warnings exist",
        },
        forceBlockers: {
          type: "boolean",
          default: false,
          description: "Explicitly force submission despite precheck blockers (the server still makes the final decision)",
        },
      },
      required: ["plan", "devId", "appId", "appName", "versionId", "revision", "schedule"],
    },
    async run(input, host) {
      const cli = await requireCli(host);
      const realRoot = await realpath(host.project);

      return withLock(
        appSubmitLockOf(host.data, input.devId, input.appId),
        "Another TapTap review submission is already in progress for this app.",
        async () => {
          const planPath = planFileOf(host.data, input.plan);
          const plan = await readJsonFile(planPath);
          if (!plan) {
            throw new Error(`Submission plan ${input.plan} was not found. Run \`omg taptap precheck\` first.`);
          }
          if (!isKnownPlanRecord(plan, input.plan)) {
            throw new Error(
              `Submission plan ${input.plan} uses an unsupported or corrupted format (version ${String(plan.version ?? "unknown")}) and cannot be submitted by this plugin version.`,
            );
          }
          if (plan.projectRealpath !== realRoot) {
            throw new Error(`Submission plan ${input.plan} belongs to a different project folder.`);
          }
          // Block sibling ready plans whenever any earlier plan for this dev/app is still unresolved (including newer-version records).
          const unresolvedSiblings = await findUnresolvedAppPlans(host.data, plan.devId, plan.appId, plan.planId, { includeFuture: true });
          if (unresolvedSiblings.length) {
            const sib = unresolvedSiblings[0];
            throw new Error(
              `Earlier submission plan ${sib.planId} (version ${sib.versionId}) for app ${plan.appId} has an unresolved outcome. Run \`omg taptap review-status\` to reconcile before submitting another plan.`,
            );
          }
          if (plan.state === "submitted") {
            return {
              text: `Plan ${plan.planId} was already submitted for review${plan.auditId ? ` (audit ${plan.auditId})` : ""}.`,
              data: { alreadySubmitted: true, auditId: plan.auditId ?? null, versionId: plan.versionId, status: "reviewing" },
            };
          }
          if (isUnresolved(plan)) {
            throw new Error(
              `Plan ${plan.planId} previously ended with an unknown outcome. Run \`omg taptap review-status\` to check whether version ${plan.versionId} is already in review before taking further action.`,
            );
          }
          if (plan.state !== "ready") {
            throw new Error(`Plan ${plan.planId} is in state "${plan.state}" and cannot be submitted. Run a fresh \`omg taptap precheck\`.`);
          }
          if (Date.now() > plan.expiresAt) {
            throw new Error(`Submission plan ${plan.planId} expired. Run a fresh \`omg taptap precheck\` so you review the latest draft state.`);
          }

          // Strict field equality against the immutable plan.
          if (
            plan.devId !== input.devId ||
            plan.appId !== input.appId ||
            plan.appName !== input.appName ||
            plan.versionId !== input.versionId ||
            plan.revision !== input.revision ||
            !scheduleMatches(plan.releaseSchedule, input.schedule, input.releaseTime)
          ) {
            throw new Error("Submission parameters do not match the saved precheck plan. Re-run `omg taptap precheck` and confirm the updated plan.");
          }

          // Re-validate scheduled_exact 6-hour floor at submit time too.
          if (plan.releaseSchedule.kind === "scheduled_exact") {
            normalizeReleaseSchedule("scheduled_exact", plan.releaseSchedule.release_time);
          }

          if (plan.blockers.length > 0 && !input.forceBlockers) {
            throw new Error(
              `Precheck reported ${plan.blockers.length} blocker(s). Resolve them and re-run \`omg taptap precheck\`, or pass --force-blockers after explicit user approval:\n${formatIssues(plan.blockers)}`,
            );
          }
          if (needsWarningApproval(plan) && !input.allowWarnings) {
            const reasons = [];
            if (plan.preauditStatus === "unavailable") {
              reasons.push("Content pre-audit was unavailable (no verdict returned — not a rejection).");
            } else if (plan.preauditStatus === "rejected") {
              reasons.push("Content pre-audit flagged issues (rejected).");
            } else if (plan.preauditStatus !== "passed") {
              reasons.push("Content pre-audit verdict could not be confirmed.");
            }
            if (plan.warnings.length > 0) {
              reasons.push(`Precheck reported ${plan.warnings.length} warning(s):\n${formatIssues(plan.warnings)}`);
            }
            throw new Error(`${reasons.join("\n")}\nRetry \`omg taptap precheck\` later, or pass --allow-warnings after explicit user approval to submit directly.`);
          }

          const auth = await readAuthSummary(host, cli);
          if (!auth.signedIn) {
            throw new Error("Not signed in to TapTap Developer Center. Sign in and re-run `omg taptap precheck`.");
          }
          if (auth.accountKey !== plan.accountKey) {
            throw new Error("The signed-in TapTap account changed since precheck. Re-run `omg taptap precheck` under the current account.");
          }

          // Live drift revalidation immediately before external mutation.
          host.progress("Re-verifying draft revision before submitting...");
          const liveSnap = await execCliAt(host, cli.path, ["app", "prepare-review-snapshot", "--dev-id", plan.devId, "--app-id", plan.appId], { timeoutMs: PRECHECK_TIMEOUT_MS });
          const liveResult = liveSnap.data?.result ?? {};
          const liveVersion = String(liveResult.version_id ?? "").trim();
          const liveRevision = liveResult.revision !== undefined && liveResult.revision !== null ? String(liveResult.revision) : "";
          if (liveVersion !== plan.versionId || liveRevision !== plan.revision) {
            throw new Error(
              `Draft changed since precheck (expected version ${plan.versionId} rev ${plan.revision}, found version ${liveVersion || "?"} rev ${liveRevision || "?"}). Re-run \`omg taptap precheck\` before submitting.`,
            );
          }

          // Persist submitting state + idempotency key BEFORE the external call so crashes/timeouts stay reconcilable.
          plan.state = "submitting";
          plan.updatedAt = Date.now();
          await writePrivateJson(planPath, plan);

          host.progress(`Submitting "${plan.appName}" (${plan.versionId}) for TapTap review...`);
          const args = [
            "app",
            "submit-review",
            "--dev-id",
            plan.devId,
            "--app-id",
            plan.appId,
            "--data",
            JSON.stringify({ release_schedule: plan.releaseSchedule }),
            "--idempotency-key",
            plan.idempotencyKey,
            "--yes",
          ];

          let submitted;
          try {
            submitted = await execCliAt(host, cli.path, args, { timeoutMs: SUBMIT_TIMEOUT_MS });
          } catch (cause) {
            const definiteReject = cause instanceof CliError && !cause.ambiguous && DEFINITE_ERROR_TYPES.has(cause.type);
            plan.state = definiteReject ? "failed" : "unknown";
            plan.lastError = cause.message;
            plan.updatedAt = Date.now();
            await writePrivateJson(planPath, plan);
            if (!definiteReject) {
              throw new Error(
                `TapTap review submission ended with an uncertain outcome (${cause.message}). Do NOT blindly resubmit — run \`omg taptap review-status\` first to verify whether version ${plan.versionId} is already in review.`,
              );
            }
            throw cause;
          }

          const result = submitted.data?.result ?? {};
          const auditId = typeof result.audit_id === "string" ? result.audit_id : undefined;
          const status = typeof result.status === "string" ? result.status : "reviewing";
          plan.state = "submitted";
          plan.auditId = auditId ?? null;
          plan.updatedAt = Date.now();
          await writePrivateJson(planPath, plan);

          return {
            text: `Submitted "${plan.appName}" (app ${plan.appId}, version ${result.version_id ?? plan.versionId}) for TapTap store review${auditId ? ` (audit ${auditId})` : ""}. Status: ${status}. Typical review takes 1-3 business days; releasing a version does not automatically change distribution status.`,
            data: {
              planId: plan.planId,
              devId: plan.devId,
              appId: plan.appId,
              appName: plan.appName,
              versionId: String(result.version_id ?? plan.versionId),
              auditId: auditId ?? null,
              status,
              releaseSchedule: plan.releaseSchedule,
            },
          };
        },
        { staleMs: SUBMIT_LOCK_STALE_MS },
      );
    },
  },
  {
    name: "review_status",
    command: ["review-status"],
    summary: "Check TapTap version review status and reconcile any uncertain submissions",
    description:
      "Lists recent versions (`app list-versions`) and optional single-version detail (`app get-version`), reconciles any local `unknown` submission plan in plugin data, and distinguishes cancelled schedules (`schedule_cancelled`) from review rejections (`review_rejected`).",
    risk: "read",
    scope: "project",
    input: {
      type: "object",
      properties: {
        devId: idProperty("TapTap developer ID (defaults to linked project)"),
        appId: idProperty("TapTap app ID (defaults to linked project)"),
        versionId: { type: "string", minLength: 1, maxLength: 64, description: "Optional version string (e.g. 1.0.0) to inspect detailed review logs" },
      },
    },
    async run(input, host) {
      const cli = await requireCli(host);
      const { devId, appId } = await resolveScope(host, cli, input);
      const listEnv = await execCliAt(
        host,
        cli.path,
        ["app", "list-versions", "--dev-id", devId, "--app-id", appId, "--data", JSON.stringify({ page: 1, page_size: 20 })],
        { timeoutMs: READ_TIMEOUT_MS },
      );
      const list = Array.isArray(listEnv.data?.result?.list) ? listEnv.data.result.list : [];
      const versions = list.map((item) => {
        const lastEvent = typeof item.last_event === "string" ? item.last_event : undefined;
        const effectiveStatus = normalizeRemoteVersionStatus(item.status, lastEvent);
        return {
          version: String(item.version ?? item.version_id ?? ""),
          status: effectiveStatus,
          ...(item.status_label ? { statusLabel: String(item.status_label) } : {}),
          ...(lastEvent ? { lastEvent } : {}),
          ...(item.status_reason ? { reason: String(item.status_reason) } : {}),
          ...(typeof item.release_time === "number" && item.release_time > 0 ? { releaseTime: item.release_time } : {}),
        };
      });

      let detail = null;
      if (input.versionId?.trim()) {
        const detEnv = await execCliAt(
          host,
          cli.path,
          ["app", "get-version", "--dev-id", devId, "--app-id", appId, "--data", JSON.stringify({ version: input.versionId.trim() })],
          { timeoutMs: READ_TIMEOUT_MS },
        );
        detail = detEnv.data?.result ?? null;
      }

      // Coordinate reconciliation under the same per-app submission lock so live in-flight submissions are never
      // mutated, and query `app get-version` directly for every unresolved plan (even beyond page 1).
      const reconciled = [];
      const unresolved = await findUnresolvedAppPlans(host.data, devId, appId);
      let submissionInProgress = false;
      if (unresolved.length) {
        const lockDir = appSubmitLockOf(host.data, devId, appId);
        const owner = await tryAcquireLock(lockDir, SUBMIT_LOCK_STALE_MS);
        if (!owner) {
          submissionInProgress = true;
        } else {
          try {
            for (const livePlan of await findUnresolvedAppPlans(host.data, devId, appId)) {
              let remoteStatus = null;
              if (detail && String(detail.version ?? detail.version_id ?? "") === livePlan.versionId) {
                remoteStatus = normalizeRemoteVersionStatus(detail.status, typeof detail.last_event === "string" ? detail.last_event : undefined);
              } else {
                const verEnv = await execCliAt(
                  host,
                  cli.path,
                  ["app", "get-version", "--dev-id", devId, "--app-id", appId, "--data", JSON.stringify({ version: livePlan.versionId })],
                  { timeoutMs: READ_TIMEOUT_MS },
                ).catch(() => null);
                const verRes = verEnv?.data?.result;
                if (verRes && (verRes.status !== undefined || verRes.last_event !== undefined)) {
                  remoteStatus = normalizeRemoteVersionStatus(verRes.status, typeof verRes.last_event === "string" ? verRes.last_event : undefined);
                } else {
                  remoteStatus = versions.find((v) => v.version === livePlan.versionId)?.status ?? null;
                }
              }

              const transition = remoteStatus ? RECONCILE_TRANSITIONS[remoteStatus] : undefined;
              if (!transition) {
                reconciled.push({ planId: livePlan.planId, versionId: livePlan.versionId, resolvedTo: "unresolved", remoteStatus: remoteStatus ?? "unknown" });
                continue;
              }
              livePlan.state = transition.state;
              livePlan.updatedAt = Date.now();
              await writePrivateJson(planFileOf(host.data, livePlan.planId), livePlan);
              reconciled.push({ planId: livePlan.planId, versionId: livePlan.versionId, resolvedTo: transition.resolvedTo, remoteStatus });
            }
          } finally {
            await releaseLock(lockDir, owner);
          }
        }
      }

      const lines = versions.length
        ? versions.slice(0, 10).map((v) => {
            const label = v.status === "schedule_cancelled" ? "schedule cancelled (editable draft)" : v.statusLabel || v.status;
            return `- ${v.version}: ${label}${v.reason ? ` — ${v.reason}` : ""}`;
          })
        : [`No versions found for TapTap app ${appId}.`];
      if (submissionInProgress) {
        lines.push("A review submission is currently in progress for this app; reconciliation skipped until it finishes.");
      }
      if (reconciled.length) {
        lines.push(...reconciled.map((r) => `Reconciled plan ${r.planId}: remote version ${r.versionId} is ${r.remoteStatus} (${r.resolvedTo}).`));
      }

      return {
        text: lines.join("\n"),
        data: { devId, appId, versions, detail, reconciled, submissionInProgress },
      };
    },
  },
  {
    name: "bind_spark_project",
    command: ["bind-spark-project"],
    summary: "Bind a TapTap Maker Spark project to this TapTap store app (irreversible, public)",
    description:
      "Permanently binds a TapTap Maker/Spark project ID to the linked TapTap store app via `taptap-cli app +bind-spark-project --yes`. Checks current binding first and refuses if already bound. Only run after explicit user confirmation.",
    risk: "public",
    scope: "project",
    input: {
      type: "object",
      properties: {
        devId: idProperty("TapTap developer ID (defaults to linked project)"),
        appId: idProperty("TapTap store app ID (defaults to linked project)"),
        projectId: { type: "string", minLength: 1, maxLength: 120, description: "TapTap Maker / Spark project ID to bind permanently" },
        screenOrientation: { type: "string", enum: ["landscape", "portrait"], description: "Optional screen orientation when required by the app schema" },
        collectionAppId: idProperty("Optional collection game app ID when required by the app schema"),
      },
      required: ["projectId"],
    },
    async run(input, host) {
      const cli = await requireCli(host);
      const { devId, appId } = await resolveScope(host, cli, input);
      const before = await execCliAt(host, cli.path, ["app", "get-spark-binding-info", "--dev-id", devId, "--app-id", appId], { timeoutMs: READ_TIMEOUT_MS });
      const info = before.data?.result ?? {};
      if (info.binding_status === 1) {
        if (String(info.project_id) === input.projectId.trim()) {
          return { text: `TapTap app ${appId} is already bound to Maker/Spark project ${info.project_id}.`, data: { alreadyBound: true, binding: info } };
        }
        throw new Error(`TapTap app ${appId} is already permanently bound to Spark project ${info.project_id}; bindings cannot be switched.`);
      }

      const key = `omg-bind-spark-project-${appId}-${createHash("sha256").update(input.projectId.trim()).digest("hex").slice(0, 12)}`;
      const args = [
        "app",
        "+bind-spark-project",
        "--dev-id",
        devId,
        "--app-id",
        appId,
        "--project-id",
        input.projectId.trim(),
        "--idempotency-key",
        key,
        "--json",
        "--yes",
      ];
      if (input.screenOrientation) args.push("--screen-orientation", String(SCREENS[input.screenOrientation]));
      if (input.collectionAppId) args.push("--collection-app-id", input.collectionAppId);

      host.progress(`Binding Spark project ${input.projectId.trim()} to TapTap app ${appId}...`);
      const bound = await execCliAt(host, cli.path, args, { timeoutMs: READ_TIMEOUT_MS });
      const after = await execCliAt(host, cli.path, ["app", "get-spark-binding-info", "--dev-id", devId, "--app-id", appId], { timeoutMs: READ_TIMEOUT_MS }).catch(() => null);
      return {
        text: `Bound Maker/Spark project ${input.projectId.trim()} to TapTap app ${appId}.`,
        data: { devId, appId, projectId: input.projectId.trim(), binding: after?.data?.result ?? bound.data },
      };
    },
  },
  {
    name: "bind_spark_version",
    command: ["bind-spark-version"],
    summary: "Bind an existing ready TapTap Maker Spark version to the draft's main package slot (public)",
    description:
      "Reads live `package_slots` from `app list-packages`, verifies the main slot is available and uses the server's exact `expected` snapshot, runs `+bind-spark-version --dry-run` to obtain its payload digest, then applies the binding with `--yes` and reads back the updated slot.",
    risk: "public",
    scope: "project",
    input: {
      type: "object",
      properties: {
        devId: idProperty("TapTap developer ID (defaults to linked project)"),
        appId: idProperty("TapTap store app ID (defaults to linked project)"),
        versionCode: { type: "string", minLength: 1, maxLength: 64, description: "Ready Spark map version_code to bind as the main package" },
      },
      required: ["versionCode"],
    },
    async run(input, host) {
      const cli = await requireCli(host);
      const { devId, appId } = await resolveScope(host, cli, input);
      const versionCode = input.versionCode.trim();

      const pkgEnv = await execCliAt(host, cli.path, ["app", "list-packages", "--dev-id", devId, "--app-id", appId], { timeoutMs: READ_TIMEOUT_MS });
      const pkgResult = pkgEnv.data?.result ?? {};
      const slots = pkgResult.package_slots;
      const mainSlot = Array.isArray(slots) ? slots.find((s) => s.slot === "main" || s.name === "main") : slots?.main;
      if (!mainSlot || mainSlot.available !== true || !("expected" in mainSlot)) {
        throw new Error("The TapTap app draft does not expose an editable `main` package slot right now. Confirm an editable draft exists and try again.");
      }

      const payload = JSON.stringify({ version_code: versionCode, expected: mainSlot.expected });
      const key = `omg-bind-spark-ver-${appId}-${versionCode}-${randomBytes(4).toString("hex")}`;
      const dryEnv = await execCliAt(
        host,
        cli.path,
        ["app", "+bind-spark-version", "--dev-id", devId, "--app-id", appId, "--data", payload, "--idempotency-key", key, "--dry-run", "--json"],
        { timeoutMs: READ_TIMEOUT_MS },
      );
      const digest = dryEnv.data?.payload_digest ?? dryEnv.data?.digest;
      const applyArgs = ["app", "+bind-spark-version", "--dev-id", devId, "--app-id", appId, "--data", payload, "--idempotency-key", key, "--json", "--yes"];
      if (typeof digest === "string" && digest) applyArgs.push("--payload-digest", digest);

      host.progress(`Binding Spark version ${versionCode} to TapTap app ${appId}...`);
      const applied = await execCliAt(host, cli.path, applyArgs, { timeoutMs: READ_TIMEOUT_MS });
      return {
        text: `Bound Spark version ${versionCode} to the main package slot of TapTap app ${appId}. Run \`omg taptap precheck\` before submitting for review.`,
        data: { devId, appId, versionCode, result: applied.data },
      };
    },
  },
];
