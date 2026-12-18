// `omg doctor`: whether this computer has what Next needs, one line a thing, with how to fix what's missing. The
// engine and each module add their own checks (ModuleContext.check). `--bundle <file>` also writes a zip to send
// with a problem report: the report, the end of the engine's log and the settings, tokens and keys taken out.
import { existsSync } from "node:fs";
import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { CONFIG_KEYS, type Config, type ConfigKey, shown } from "./config.ts";
import { defineEntry, requireLocal, type Entry } from "./entry.ts";
import { EngineError } from "./errors.ts";
import type { Check } from "./module.ts";
import { normalizeProxyUrl } from "./network.ts";
import { openProgram } from "./process.ts";
import type { RouteHandler } from "./server.ts";
import { createArchiveTempDir, streamTempArchive } from "../project/archive.ts";
import { writeZip } from "../share/pack.ts";

export type CheckSource = () => Check[] | Promise<Check[]>;

const LOG_BYTES = 1024 * 1024;
const MARK = { ok: "✓", warn: "!", fail: "✗" } as const;
/** The order lines come in, whichever module added them; "Plugin" covers each plugin's. */
const ORDER = ["Engine", "Agents", "Playtests", "Plugin", "Local network", "Account", "Updates"];
const rank = (check: Check) => {
  const index = ORDER.findIndex((name) => check.name === name || check.name.startsWith(`${name} `) || (name === "Plugin" && check.name === "Plugins"));
  return index < 0 ? ORDER.length : index;
};

/** Text with anything that looks like a credential replaced; `known` are values to take out wherever they are. */
export function redact(text: string, known: string[] = []): string {
  let clean = text;
  for (const value of known) if (value.length >= 6) clean = clean.split(value).join("[removed]");
  return clean
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, "[removed]")
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, "$1 [removed]")
    .replace(/\b(sk|pk|rk|key|fal|xi|gsk|r8|xai|msy|tsk)[-_][\w-]{16,}/g, "[removed]")
    .replace(/\b(AIza[\w-]{20,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,})/g, "[removed]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s?#@:]*:)[^/\s?#@]+@/gi, "$1[removed]@")
    .replace(/([?&;\s"']?(?:access_token|refresh_token|token|api[_-]?key|apikey|key|secret|password|signature|sig|code)["']?\s*[=:]\s*["']?)[^\s&"',;}]{6,}/gi, "$1[removed]");
}

async function tail(file: string, bytes: number): Promise<string | undefined> {
  const size = await stat(file).then((found) => found.size, () => undefined);
  if (size === undefined) return undefined;
  const handle = await open(file, "r");
  try {
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    return `${start ? `[the first ${start} bytes left out]\n` : ""}${buffer.toString("utf8")}`;
  } finally {
    await handle.close();
  }
}

interface Doctor {
  checks: CheckSource[];
  config: Config;
  version: string;
  home: string;
}

/** Every check, in their order, with the report `omg doctor` prints. */
export async function runChecks(sources: CheckSource[]): Promise<{ checks: Check[]; problems: number; report: string }> {
  const results = await Promise.all(
    sources.map((source) =>
      Promise.resolve()
        .then(source)
        .catch((cause: unknown): Check[] => {
          const error = cause instanceof Error ? cause.message : String(cause);
          return [{ name: "Check", status: "fail", detail: `couldn't check: ${error}`, code: "check.failed", values: { error } }];
        }),
    ),
  );
  const checks = results.flat().sort((one, other) => rank(one) - rank(other));
  const problems = checks.filter((check) => check.status !== "ok").length;
  const lines = checks.flatMap((check) => [
    `${MARK[check.status]} ${check.name}: ${check.detail}`,
    ...(check.fix ? [`  ${check.fix}`] : []),
    ...(check.commands ?? []).map((each) => `  ${each.label ? `${each.label}: ` : ""}${each.command}`),
  ]);
  const report = [...lines, "", problems ? `${problems} thing${problems === 1 ? "" : "s"} to look at.` : "Everything this checks is fine."].join("\n");
  return { checks, problems, report };
}

/** Writes the diagnostic zip at `file` (not replacing one): the report, the end of the log, the settings, redacted. */
async function writeBundle(doctor: Doctor, report: string, file: string, signal?: AbortSignal): Promise<string[]> {
  const endpoint = await readFile(path.join(doctor.home, "run/endpoint.json"), "utf8").then((text) => [String(JSON.parse(text).token ?? "")], () => []);
  const proxySecrets: string[] = [];
  const rawProxy = doctor.config.get("network.proxy").value;
  if (rawProxy) {
    try {
      const normalized = normalizeProxyUrl(rawProxy);
      if (normalized) {
        const parsed = new URL(normalized);
        if (parsed.password) {
          proxySecrets.push(parsed.password);
          const decoded = decodeURIComponent(parsed.password);
          if (decoded !== parsed.password) proxySecrets.push(decoded);
        }
      }
    } catch {
      // Ignore malformed proxy values; URL userinfo regex still redacts them.
    }
  }
  const known = [...endpoint, ...proxySecrets];
  const settings = (Object.keys(CONFIG_KEYS) as ConfigKey[]).map((key) => {
    const { value, from } = doctor.config.get(key);
    return `${key} = ${shown(key, value) ?? "(unset)"}${from === "env" ? "  (from the environment)" : from === "default" ? "  (default)" : ""}`;
  });
  const log = await tail(path.join(doctor.home, "run/engine.log"), LOG_BYTES);
  const about = `OhMyGame ${doctor.version}, ${process.platform}-${process.arch}, Node ${process.versions.node}, ${new Date().toISOString()}`;
  const files: Record<string, string> = {
    "doctor.txt": redact(`${about}\n\n${report}\n`, known),
    "settings.txt": redact(`${settings.join("\n")}\n`, known),
    ...(log ? { "engine.log": redact(log, known) } : {}),
  };
  const staging = await createArchiveTempDir(doctor.home, "doctor-");
  try {
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(staging, name), text);
    await writeZip(
      staging,
      Object.entries(files).map(([name, text]) => ({ path: name, bytes: Buffer.byteLength(text) })),
      file,
      { purpose: "diagnostics", signal },
    ).catch((cause: NodeJS.ErrnoException) => {
      if (cause instanceof EngineError) throw cause;
      throw new EngineError("invalid_input", cause.code === "EEXIST" ? `${file} is already there; give another name.` : `Couldn't write ${file}: ${cause.message}`);
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return Object.keys(files);
}

/** GET /v1/doctor-bundle: the same zip, for the settings page to download. */
export function doctorBundleRoute(doctor: Doctor): RouteHandler {
  return async (_url, response) => {
    const folder = await createArchiveTempDir(doctor.home, "doctor-");
    const cancel = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) cancel.abort();
    };
    response.once("close", onClose);
    const file = path.join(folder, "bundle.zip");
    try {
      await writeBundle(doctor, (await runChecks(doctor.checks)).report, file, cancel.signal);
    } catch (cause) {
      response.off("close", onClose);
      await rm(folder, { recursive: true, force: true }).catch(() => {});
      throw cause;
    }
    response.off("close", onClose);
    const name = `ohmygame-diagnostics-${new Date().toISOString().slice(0, 10)}.zip`;
    await streamTempArchive(response, file, folder, name);
  };
}

export function doctorEntry(doctor: Doctor): Entry {
  return defineEntry({
    name: "doctor",
    command: ["doctor"],
    agents: false,
    summary: "Check that this computer has what OhMyGame needs, and say how to fix what doesn't",
    description:
      "One line each: the engine, the agents (Claude Code, Codex), the browser playtests use, the programs installed plugins start, the local network phones use, sign-in and updates; what's missing says how to get it. --bundle <file.zip> also writes this report, the end of the engine's log and the settings into a zip to send with a problem report, with tokens and keys taken out (file paths stay). The settings page shows the same and downloads the same zip.",
    risk: "write",
    scope: "global",
    input: Type.Object({
      bundle: Type.Optional(Type.String({ minLength: 1, description: "A .zip to write the report, the engine's log and the settings into; not replaced if it exists" })),
    }),
    async run(input, context) {
      if (input.bundle) requireLocal(context);
      const { checks, problems, report } = await runChecks(doctor.checks);
      if (!input.bundle) return { text: report, data: { checks, problems } };
      const file = path.resolve(context.cwd ?? context.home, input.bundle.endsWith(".zip") ? input.bundle : `${input.bundle}.zip`);
      const files = await writeBundle(doctor, report, file, context.signal);
      return {
        text: `${report}\n\nWrote ${file}: this report, ${files.includes("engine.log") ? "the engine's log, " : ""}and the settings, with tokens and keys taken out. It still has file paths from this computer; look it over before sending it.`,
        data: { checks, problems, bundle: file, files },
        files: [file],
      };
    },
  });
}

/** `omg logs`: opens the engine's logs folder (revealing engine.log when present) on this computer. */
export function doctorLogsEntry(home: string): Entry {
  return defineEntry({
    name: "doctor_logs",
    command: ["logs"],
    agents: false,
    localOnly: true,
    summary: "Open the engine's logs folder on this computer",
    risk: "read",
    scope: "global",
    input: Type.Object({}),
    async run() {
      const folder = path.join(home, "run");
      await mkdir(folder, { recursive: true });
      const file = path.join(folder, "engine.log");
      const hasFile = existsSync(file);
      const mac = process.platform === "darwin";
      const windows = process.platform === "win32";
      const [command, ...args] = hasFile
        ? mac
          ? ["open", "-R", file]
          : windows
            ? ["explorer", `/select,${file}`]
            : ["xdg-open", folder]
        : [mac ? "open" : windows ? "explorer" : "xdg-open", folder];
      await openProgram(command!, args).catch(() => {
        throw new EngineError("unavailable", `${command} couldn't be started.`);
      });
      return { text: `Opened ${hasFile ? file : folder}.`, data: { folder, ...(hasFile ? { file } : {}) } };
    },
  });
}
