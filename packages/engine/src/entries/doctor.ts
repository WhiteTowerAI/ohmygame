// `omg doctor`: whether this computer has what Next needs, one line a thing, with how to fix what's missing. The
// engine and each module add their own checks (ModuleContext.check). `--bundle <file>` also writes a zip to send
// with a problem report: the report, the end of the engine's log and the settings, tokens and keys taken out.
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { CONFIG_KEYS, type Config, type ConfigKey } from "../config.ts";
import { defineEntry, type Entry } from "../entry.ts";
import { EngineError } from "../errors.ts";
import type { Check } from "../module.ts";
import { writeZip } from "../share/pack.ts";

export type CheckSource = () => Check[] | Promise<Check[]>;

const LOG_BYTES = 1024 * 1024;
const MARK = { ok: "✓", warn: "!", fail: "✗" } as const;
/** The order lines come in, whichever module added them; "Plugin" covers each plugin's. */
const ORDER = ["Engine", "Agents", "Playtests", "Plugin", "Local network", "Account", "Old app", "Updates"];
const rank = (check: Check) => {
  const index = ORDER.findIndex((name) => check.name === name || check.name.startsWith(`${name} `) || (name === "Plugin" && check.name === "Plugins"));
  return index < 0 ? ORDER.length : index;
};

/** Text with anything that looks like a credential replaced; `known` are values to take out wherever they are. */
export function redact(text: string, known: string[] = []): string {
  let clean = text;
  for (const value of known) if (value.length >= 8) clean = clean.split(value).join("[removed]");
  return clean
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, "[removed]")
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, "$1 [removed]")
    .replace(/\b(sk|pk|rk|key|fal|xi)[-_][\w-]{16,}/g, "[removed]")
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

export function doctorEntry(options: { checks: CheckSource[]; config: Config; version: string }): Entry {
  return defineEntry({
    name: "doctor",
    command: ["doctor"],
    summary: "Check that this computer has what Next needs, and say how to fix what doesn't",
    description:
      "One line each: the engine, the agents (Claude Code, Codex), the browser playtests use, the programs installed plugins start, the local network phones use, sign-in and updates; what's missing says how to get it. --bundle <file.zip> also writes this report, the end of the engine's log and the settings into a zip to send with a problem report, with tokens and keys taken out (file paths stay).",
    risk: "write",
    scope: "global",
    input: Type.Object({
      bundle: Type.Optional(Type.String({ minLength: 1, description: "A .zip to write the report, the engine's log and the settings into; not replaced if it exists" })),
    }),
    async run(input, context) {
      const results = await Promise.all(
        options.checks.map((source) =>
          Promise.resolve()
            .then(source)
            .catch((cause: unknown): Check[] => [{ name: "Check", status: "fail", detail: `couldn't check: ${cause instanceof Error ? cause.message : String(cause)}` }]),
        ),
      );
      const checks = results.flat().sort((one, other) => rank(one) - rank(other));
      const problems = checks.filter((check) => check.status !== "ok").length;
      const lines = checks.flatMap((check) => [`${MARK[check.status]} ${check.name}: ${check.detail}`, ...(check.fix ? [`  ${check.fix}`] : [])]);
      const report = [...lines, "", problems ? `${problems} thing${problems === 1 ? "" : "s"} to look at.` : "Everything this checks is fine."].join("\n");
      if (!input.bundle) return { text: report, data: { checks, problems } };

      const file = path.resolve(context.cwd ?? context.home, input.bundle.endsWith(".zip") ? input.bundle : `${input.bundle}.zip`);
      const endpoint = await readFile(path.join(context.home, "run/endpoint.json"), "utf8").then((text) => [String(JSON.parse(text).token ?? "")], () => []);
      const settings = (Object.keys(CONFIG_KEYS) as ConfigKey[]).map((key) => {
        const { value, from } = options.config.get(key);
        return `${key} = ${value ?? "(unset)"}${from === "env" ? "  (from the environment)" : from === "default" ? "  (default)" : ""}`;
      });
      const log = await tail(path.join(context.home, "run/engine.log"), LOG_BYTES);
      const about = `OhMyGame Next ${options.version}, ${process.platform}-${process.arch}, Node ${process.versions.node}, ${new Date().toISOString()}`;
      const files: Record<string, string> = {
        "doctor.txt": redact(`${about}\n\n${report}\n`, endpoint),
        "settings.txt": redact(`${settings.join("\n")}\n`, endpoint),
        ...(log ? { "engine.log": redact(log, endpoint) } : {}),
      };
      const staging = await mkdtemp(path.join(os.tmpdir(), "omg-doctor-"));
      try {
        for (const [name, text] of Object.entries(files)) await writeFile(path.join(staging, name), text);
        await writeZip(staging, Object.entries(files).map(([name, text]) => ({ path: name, bytes: Buffer.byteLength(text) })), file).catch((cause: NodeJS.ErrnoException) => {
          throw new EngineError("invalid_input", cause.code === "EEXIST" ? `${file} is already there; give another name.` : `Couldn't write ${file}: ${cause.message}`);
        });
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
      return {
        text: `${report}\n\nWrote ${file}: this report, ${log ? "the engine's log, " : ""}and the settings, with tokens and keys taken out. It still has file paths from this computer; look it over before sending it.`,
        data: { checks, problems, bundle: file, files: Object.keys(files) },
        files: [file],
      };
    },
  });
}
