// What runs a plugin's entries: each entry the plugin's module exports becomes a catalog entry whose run goes to the
// plugin's own process (runner.ts), and what that process asks of `host` is done here: `fetch` with the plugin's keys
// filled in for their hosts only, `save`, `write`, `read` and `list` inside the project, `run` and `mcp` for the
// programs its manifest lists, and `call` for the entries it "uses".
import { lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CallResult, Risk } from "@omg/protocol";
import { Default } from "typebox/value";
import { registerAsset, withCanvasLock } from "../canvas/store.ts";
import { askFirst } from "../core/consent.ts";
import type { EntryCatalog } from "../core/catalog.ts";
import { type CallContext, defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { refreshUserPath } from "../core/process.ts";
import type { ModuleContext } from "../core/module.ts";
import { describeFetchError, netFetch } from "../core/network.ts";
import { isWithinPath, relativePath } from "../core/relative.ts";
import { findProject, projectRoot, writeInside } from "../project/paths.ts";
import { allowedHost, checkEntry, entryPrefix, type EntrySpec, type Manifest, type Program, wordsIn } from "./manifest.ts";
import type { ManagedProcessInfo, ManagedProcesses } from "./processes.ts";
import { environment, findProgram, findPrograms, programOf, runProgram } from "./programs.ts";
import { type FetchAnswer, type FetchRequest, type PluginProcesses, type SaveCredit, toResult } from "./runner.ts";

const MAX_RESPONSE = 100 * 1024 * 1024;
const MIN_FETCH_TIMEOUT_MS = 1_000;
const MAX_FETCH_TIMEOUT_MS = 600_000;
const MAX_FETCH_RETRIES = 5;
const MAX_RETRY_AFTER_MS = 30_000;
const RETRYABLE_FETCH_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const PLACEHOLDER = /\{\{secret:([a-zA-Z][a-zA-Z0-9]*)\}\}/g;
const HAS_PLACEHOLDER = /\{\{secret:([a-zA-Z][a-zA-Z0-9]*)\}\}/;
const URL_PLACEHOLDER = /(?:(?:\{|%7[Bb]){2})secret(?::|%3[Aa])([a-zA-Z][a-zA-Z0-9]*)(?:(?:\}|%7[Dd]){2})/g;
const HAS_URL_PLACEHOLDER = /(?:(?:\{|%7[Bb]){2})secret(?::|%3[Aa])([a-zA-Z][a-zA-Z0-9]*)(?:(?:\}|%7[Dd]){2})/;
export const CREDITS_FILE = "CREDITS.md";
/** Licenses that ask for no credit. */
const NO_CREDIT = /\bCC0\b|public domain|unlicense/i;

class NonRetryableFetchError extends Error {}

const formatByteCap = (maxBytes: number) =>
  maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / (1024 * 1024))} MB` : `${maxBytes} bytes`;

class ResponseTooLargeError extends NonRetryableFetchError {
  constructor(maxBytes: number) {
    super(`host.fetch: the response is larger than ${formatByteCap(maxBytes)}`);
  }
}

/** Reads a fetch response body via streaming while enforcing a hard byte cap to prevent unbounded buffering. */
export async function readResponseBytes(response: Response, maxBytes = MAX_RESPONSE): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ResponseTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } catch (cause) {
    if (!(cause instanceof ResponseTooLargeError)) await reader.cancel().catch(() => {});
    throw cause;
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array();
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function retryDelayMs(attempt: number, retryAfterHeader: string | null): number {
  const backoff = Math.min(1_000 * 2 ** attempt, MAX_RETRY_AFTER_MS);
  if (!retryAfterHeader) return backoff;
  const trimmed = retryAfterHeader.trim();
  if (/^\d+$/.test(trimmed)) return Math.min(Math.max(Number(trimmed) * 1_000, 0), MAX_RETRY_AFTER_MS);
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) return Math.min(Math.max(at - Date.now(), 0), MAX_RETRY_AFTER_MS);
  return backoff;
}

function waitWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Cancelled"));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Cancelled"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RetryFetchOptions {
  signal: AbortSignal;
  timeoutMs?: number;
  retries?: number;
  /** Computes delay in ms before retrying; defaults to capped exponential backoff honoring Retry-After. */
  retryDelay?: (attempt: number, retryAfter: string | null) => number;
}

/**
 * Runs a fetch attempt with optional per-attempt timeout and opt-in retries for strictly transient failures
 * (network errors, per-attempt timeouts, HTTP 408/429/500/502/503/504). Never retries caller aborts, non-retryable
 * errors, or client errors such as 400/401/402/403/404.
 */
export async function retryFetch<T extends { status: number; retryAfter?: string | null; discard?: () => Promise<void> }>(
  runAttempt: (attemptSignal: AbortSignal, canRetry: boolean) => Promise<T>,
  options: RetryFetchOptions,
): Promise<T> {
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(Math.max(Math.round(options.timeoutMs), MIN_FETCH_TIMEOUT_MS), MAX_FETCH_TIMEOUT_MS)
      : undefined;
  const maxRetries =
    typeof options.retries === "number" && Number.isFinite(options.retries) && options.retries > 0
      ? Math.min(Math.floor(options.retries), MAX_FETCH_RETRIES)
      : 0;
  const delayOf = options.retryDelay ?? retryDelayMs;
  for (let attempt = 0; ; attempt++) {
    if (options.signal.aborted) throw options.signal.reason ?? new Error("Cancelled");
    const canRetry = attempt < maxRetries;
    const attemptSignal = timeoutMs !== undefined ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : options.signal;
    let result: T;
    try {
      result = await runAttempt(attemptSignal, canRetry);
    } catch (cause) {
      if (options.signal.aborted) throw options.signal.reason ?? cause;
      if (cause instanceof NonRetryableFetchError || !canRetry) throw cause;
      await waitWithSignal(delayOf(attempt, null), options.signal);
      continue;
    }
    if (canRetry && RETRYABLE_FETCH_STATUS.has(result.status)) {
      await result.discard?.().catch(() => {});
      await waitWithSignal(delayOf(attempt, result.retryAfter ?? null), options.signal);
      continue;
    }
    return result;
  }
}

export function pluginHost({ home, catalog, ask, readKeys, allowsAi, ownEntries, processes }: { home: string; catalog: EntryCatalog; ask: ModuleContext["ask"]; readKeys: () => Record<string, Record<string, string>>; allowsAi: (plugin: string) => boolean; ownEntries: (plugin: string) => string[]; processes: ManagedProcesses }) {
  /**
   * Any https site, or this computer over http; a secret only to the hosts the manifest names for it. The plugin
   * only ever wrote placeholders, which are filled in here.
   */
  const pluginFetch = async (name: string, manifest: Manifest, request: FetchRequest, signal: AbortSignal, untrusted = false): Promise<FetchAnswer> => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      throw new Error(`host.fetch: ${request.url} is not a URL`);
    }
    const reachable = (target: URL) => target.protocol === "https:" || (target.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname));
    if (!reachable(url)) throw new Error(`host.fetch only uses https (${url.origin})`);
    if (
      HAS_URL_PLACEHOLDER.test(url.hash) ||
      HAS_URL_PLACEHOLDER.test(url.username) ||
      HAS_URL_PLACEHOLDER.test(url.password) ||
      HAS_URL_PLACEHOLDER.test(`${url.username}:${url.password}`)
    )
      throw new Error("host.fetch: secrets may only appear in headers or query parameters");
    const urlParts = [url.pathname, url.search, ...[...url.searchParams.entries()].flat()];
    const used = new Set([
      ...urlParts.flatMap((text) => [...text.matchAll(URL_PLACEHOLDER)].map((match) => match[1]!)),
      ...Object.values(request.headers).map(String).flatMap((text) => [...text.matchAll(PLACEHOLDER)].map((match) => match[1]!)),
    ]);
    for (const key of used) {
      const secret = manifest.secrets[key];
      if (!secret) throw new Error(`host.fetch: ${key} isn't one of the plugin's "secrets"`);
      if (!allowedHost(secret.hosts, url.hostname)) throw new Error(`host.fetch: ${key} goes only to ${secret.hosts.join(", ")}, not ${url.hostname}`);
    }
    const secrets = untrusted ? {} : (readKeys()[name] ?? {});
    const fill = (text: string, encode = false, pattern: RegExp = PLACEHOLDER) =>
      text.replace(pattern, (_, key: string) => {
        const value = secrets[key];
        if (!value) {
          if (untrusted) throw new EngineError("auth_required", `Plugin ${name} cannot read saved secrets during omg plugin check for an uninstalled folder; link with omg plugin dev first.`);
          throw new EngineError("auth_required", `Plugin ${name} needs its ${key}: ${wordsIn(manifest.secrets[key]!.about)}`, { next: `omg plugin config ${name} ${key} <value>` });
        }
        return encode ? encodeURIComponent(value) : value;
      });
    const withSecrets = Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, fill(String(value))]));
    const plain = Object.fromEntries(Object.entries(request.headers).filter(([, value]) => !HAS_PLACEHOLDER.test(String(value))));
    // Redirects are followed here, so every hop is checked and a secret goes on only to its own hosts.
    const keepsSecrets = (target: URL) => [...used].every((key) => allowedHost(manifest.secrets[key]!.hosts, target.hostname));
    const initialTarget = new URL(url.href);
    const searchEntries = [...initialTarget.searchParams.entries()];
    if (searchEntries.some(([key, value]) => HAS_URL_PLACEHOLDER.test(key) || HAS_URL_PLACEHOLDER.test(value))) {
      const filled = searchEntries.map(([key, value]) => [fill(key, false, URL_PLACEHOLDER), fill(value, false, URL_PLACEHOLDER)] as const);
      initialTarget.search = filled.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
    }
    const hadPathSecret = HAS_URL_PLACEHOLDER.test(initialTarget.pathname);
    if (hadPathSecret) initialTarget.pathname = fill(initialTarget.pathname, true, URL_PLACEHOLDER);
    if (!keepsSecrets(initialTarget)) throw new Error(`host.fetch: secret host check failed for ${initialTarget.hostname}`);
    const initialMethod = request.method.toUpperCase();
    const initialBody: Uint8Array | undefined = request.body;
    let lastTarget = initialTarget;
    const fetched = await retryFetch(
      async (attemptSignal, canRetry) => {
        let target = new URL(initialTarget.href);
        let method = initialMethod;
        let body = initialBody;
        for (let hop = 0; ; hop++) {
          lastTarget = target;
          const response = await netFetch(target, {
            method,
            headers: keepsSecrets(target) ? withSecrets : plain,
            ...(body && method !== "GET" && method !== "HEAD" ? { body: Buffer.from(body) } : {}),
            redirect: "manual",
            signal: attemptSignal,
          });
          const location = response.headers.get("location");
          if (response.status >= 300 && response.status < 400 && location && hop < 5) {
            await response.body?.cancel().catch(() => {});
            let next: URL;
            try {
              next = new URL(location, target);
            } catch {
              throw new NonRetryableFetchError(`host.fetch: invalid redirect target ${location}`);
            }
            if (!reachable(next)) throw new NonRetryableFetchError(`host.fetch: redirected to ${next.origin}, which isn't https`);
            if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
              method = "GET";
              body = undefined;
            }
            target = next;
            continue;
          }
          if (canRetry && RETRYABLE_FETCH_STATUS.has(response.status)) {
            return {
              status: response.status,
              retryAfter: response.headers.get("retry-after"),
              discard: async () => {
                await response.body?.cancel();
              },
              answer: undefined as FetchAnswer | undefined,
            };
          }
          let bytes: Uint8Array;
          if (method === "HEAD") {
            await response.body?.cancel().catch(() => {});
            bytes = new Uint8Array();
          } else {
            const length = Number(response.headers.get("content-length") ?? 0);
            // A HEAD answer carries the size of what a GET would send, and no body.
            if (Number.isFinite(length) && length > MAX_RESPONSE) {
              await response.body?.cancel().catch(() => {});
              throw new ResponseTooLargeError(MAX_RESPONSE);
            }
            bytes = await readResponseBytes(response, MAX_RESPONSE);
          }
          // The public part of the address only: secrets in the query, path, or fragment never come back to the plugin.
          const shown = new URL(target);
          if (hadPathSecret && shown.origin === url.origin) shown.pathname = url.pathname;
          shown.search = "";
          shown.hash = "";
          shown.username = "";
          shown.password = "";
          return {
            status: response.status,
            answer: { url: shown.href, status: response.status, headers: Object.fromEntries(response.headers), body: bytes },
          };
        }
      },
      {
        signal,
        ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
        ...(request.retries !== undefined ? { retries: request.retries } : {}),
      },
    ).catch((cause) => {
      if (signal.aborted) throw signal.reason ?? cause;
      if (cause instanceof NonRetryableFetchError) throw new Error(cause.message);
      throw new Error(describeFetchError(lastTarget, cause));
    });
    return fetched.answer!;
  };

  /**
   * What a plugin may call, from its entries (`host.call`) or its pages: its own entries, and those its manifest
   * "uses" that change at most a project. Says why the person must say yes first, if they must: it publishes, it
   * spends what `agreed` (the risk the person already took) doesn't cover, or it has their agent answer or work and
   * they haven't let the plugin use their AI.
   */
  const mayCall = (name: string, manifest: Manifest, wanted: string, agreed: (own: boolean, entry: Entry) => Risk | undefined, how: string, untrusted = false): { entry: Entry; ask?: "public" | "paid" | "ai" } => {
    // Its own: those it loaded, not any with its name's prefix (another plugin's may start the same, "board-x", and
    // the engine's too, "config").
    const own = (untrusted ? [] : ownEntries(name)).includes(wanted);
    if (!own && !manifest.uses?.includes(wanted)) throw new EngineError("invalid_input", `${how}: ${wanted} isn't in the plugin's "uses" (${manifest.uses?.join(", ") || "empty"})`);
    const entry = catalog.get(wanted);
    if (!entry) throw new EngineError("not_found", `${how}: there is no entry ${wanted} in this engine`);
    const { risk, scope, ai } = entry.descriptor;
    if (entry.localOnly) throw new EngineError("invalid_input", `${how}: ${wanted} can only be run directly on this computer`);
    if (untrusted && risk !== "read") throw new EngineError("invalid_input", `${how}: ${wanted} cannot run during omg plugin check for an uninstalled folder`);
    if (!own && (risk === "secret" || (risk === "write" && scope !== "project"))) throw new EngineError("invalid_input", `${how}: ${wanted} changes things outside a project; a plugin may only change the project it runs in`);
    if (!own && ["chat_mode", "chat_auto", "chat_answer", "chat_permissions"].includes(wanted))
      throw new EngineError("unauthorized", `${how}: only the person can run omg ${entry.descriptor.command.join(" ")}, not a plugin.`);
    const canUseAi = !untrusted && allowsAi(name);
    const ask = risk === "public" ? "public" : risk === "paid" && agreed(own, entry) !== "paid" ? "paid" : ai && !canUseAi ? "ai" : undefined;
    return { entry, ...(ask ? { ask } : {}) };
  };

  const MAX_CALL_DEPTH = 8;
  const callDepth = new WeakMap<CallContext, number>();

  /**
   * `host.call` from a plugin's entry (mayCall). What runs in a project runs in the one the plugin's entry runs in.
   * Anything the person must say yes to, or that asks first as installing does, waits for them in the chat the call
   * came from, and outside a chat is refused.
   */
  const hostCall = async (name: string, manifest: Manifest, caller: Risk, wanted: string, given: unknown, context: CallContext, project: string | undefined, untrusted = false): Promise<CallResult> => {
    const depth = callDepth.get(context) ?? 0;
    if (depth >= MAX_CALL_DEPTH) throw new EngineError("invalid_input", `host.call: call depth exceeded (${MAX_CALL_DEPTH}); check for recursive plugin calls`);
    const { entry, ask: why } = mayCall(name, manifest, wanted, () => caller, "host.call", untrusted);
    const { scope, command } = entry.descriptor;
    if (context.chat && entry.descriptor.agents === false && entry.descriptor.risk !== "read")
      throw new EngineError("unauthorized", `Only the person can run omg ${command.join(" ")}, not an agent in a chat.`);
    if (scope === "project" && !project) throw new Error(`host.call: ${wanted} works on a project, and this call isn't in one`);
    const input = Default(entry.schema, given ?? {});
    catalog.validate(entry, input);
    const inner: CallContext = { home, ...(project ? { cwd: project } : context.cwd ? { cwd: context.cwd } : {}), ...(context.chat ? { chat: context.chat } : {}), signal: context.signal, progress: context.progress };
    callDepth.set(inner, depth + 1);
    if (why === "ai" && !context.chat)
      throw new EngineError("invalid_input", `${name} wanted to run omg ${command.join(" ")}, which has your agent answer or work; let ${name} use your AI first (omg plugin ai ${name} --allow, or on its page in Plugins).`, { next: `omg plugin ai ${name} --allow` });
    if (context.chat) await askFirst(entry, input, { ...inner, chat: context.chat }, { ask, always: why !== undefined, asker: manifest.displayName ? wordsIn(manifest.displayName) : name, progress: context.progress });
    else if (why || (entry.preview && (await entry.preview(input, inner))))
      throw new EngineError("invalid_input", `${name} wanted to run omg ${command.join(" ")}, which needs someone to say yes first; plugins ask only in a chat. Run it yourself, or ask for it in a chat.`);
    return entry.run(input, inner);
  };

  /** A plugin's own folder for downloads and caches (`host.data`). */
  const dataOf = (name: string) => path.join(home, "plugin-data", name);
  /** Where a plugin's program is now: where the person pointed (`plugin_program`), else where its manifest says. */
  const programAt = (name: string, program: string, spec: Program) => findProgram(programOf(home, name, program, spec), dataOf(name));

  const toEntries = (
    name: string,
    manifest: Manifest,
    runner: PluginProcesses,
    specs: unknown[],
    overrides?: { data?: string; processes?: ManagedProcesses; untrusted?: boolean; onRunFailure?: (cause: unknown, entry: string) => Promise<void> | void },
  ): { entries: Entry[]; specs: EntrySpec[]; problems: string[] } => {
    const managed = overrides?.processes ?? processes;
    const untrusted = overrides?.untrusted ?? false;
    const entries: Entry[] = [];
    const validated: EntrySpec[] = [];
    const problems: string[] = [];
    for (const value of specs) {
      const spec = checkEntry(value);
      if (typeof spec === "string") {
        problems.push(spec);
        continue;
      }
      if ((value as { run?: unknown }).run === "missing") {
        problems.push(`Entry ${spec.name} has no run function`);
        continue;
      }
      validated.push(spec);
      entries.push(
        defineEntry({
          name: `${entryPrefix(name)}_${spec.name}`,
          command: [name, ...spec.command],
          summary: spec.summary,
          ...(spec.description ? { description: spec.description } : {}),
          risk: spec.risk as "read",
          scope: spec.scope,
          input: spec.input as never,
          ...(spec.positional ? { positional: spec.positional as never[] } : {}),
          ...(spec.provides ? { provides: spec.provides } : {}),
          ...(spec.tool ? { tool: spec.tool } : {}),
          ...(spec.agents === false ? { agents: false as const } : {}),
          // What the person says yes to before a public entry runs: what it does, and with what.
          ...(spec.risk === "public"
            ? { preview: async (input: Record<string, unknown>) => ({ text: `${manifest.displayName ? wordsIn(manifest.displayName) : name}: ${spec.summary}${Object.keys(input).length ? ` (${JSON.stringify(input)})` : ""}.`, data: { plugin: name, entry: spec.name, input } }) as never }
            : {}),
          run: async (input, context) => {
            const project = context.cwd ? (spec.scope === "project" ? await projectRoot(context.cwd) : await findProject(context.cwd)) : undefined;
            const saved: string[] = [];
            const data = overrides?.data ?? dataOf(name);
            /** Where one of its programs is, for `how` (host.run, host.mcp, host.process). */
            const programPlaces = async (how: string, wanted: string) => {
              if (untrusted)
                throw new EngineError("unauthorized", `${how} is disabled during omg plugin check for an uninstalled folder; link with omg plugin dev first.`);
              const declared = manifest.programs[wanted];
              if (!declared) throw new Error(`${how}: ${wanted} isn't one of the plugin's "programs" (${Object.keys(manifest.programs).join(", ") || "none"})`);
              const program = programOf(home, name, wanted, declared);
              let found = findPrograms(program, data);
              if (!found.length) {
                await refreshUserPath();
                found = findPrograms(program, data);
              }
              if (!found.length) throw new EngineError("unavailable", `${name} needs ${wanted} (${wordsIn(program.about)}), and it isn't on this computer. Looked for: ${program.find.join(", ")}.`);
              return found;
            };
            // Its process may read and write the project's folder, by its real path as Node checks it.
            const realProject = project ? await realpath(project) : undefined;
            const processScope = spec.scope === "project" ? realProject : undefined;
            const ownProcessInfo = ({ plugin: _plugin, ...rest }: ManagedProcessInfo) => rest;
            try {
              const value = await runner.for(realProject).run(spec.name, withDefaults(spec.input, input), {
                signal: context.signal,
                ...(project ? { project } : {}),
                progress: context.progress,
                fetch: (request, signal) => pluginFetch(name, manifest, request, signal, untrusted),
                save: async (file, body, credit) => {
                  const root = inProject(project, "host.save", file);
                  const target = await writeInside(root, path.join(".ohmygame", "media", "plugins", name, path.normalize(file)), body);
                  if (credit) await recordCredit(root, target, manifest.displayName ? wordsIn(manifest.displayName) : name, credit);
                  saved.push(target);
                  return target;
                },
                write: async (file, body, credit) => {
                  const root = inProject(project, "host.write", file);
                  const target = await writeInside(root, path.normalize(file), body);
                  if (credit) await recordCredit(root, target, manifest.displayName ? wordsIn(manifest.displayName) : name, credit);
                  saved.push(target);
                  return target;
                },
                exec: async (request, signal) => {
                  const found = await programPlaces("host.run", request.program);
                  // `at` picks one of the places found (a version of an editor), never anything else.
                  const at = request.options.at;
                  if (at !== undefined && !found.includes(at)) throw new Error(`host.run: ${at} isn't one of the places ${request.program} was found (${found.join(", ")})`);
                  const executable = at ?? found[0]!;
                  // In the project, a folder in it, or (outside one: `godot --version`) the temp folder.
                  const cwd = request.options.cwd === undefined ? (project ?? os.tmpdir()) : await folderInside(inProject(project, "host.run", request.options.cwd), request.options.cwd);
                  return runProgram(executable, request, cwd, signal, (line) => context.progress(line));
                },
                mcp: async (request, signal) => runner.servers.ask(name, (await programPlaces("host.mcp", request.program))[0]!, request, realProject ?? os.tmpdir(), environment(request.env), signal),
                processStart: async (request, signal) => {
                  const found = await programPlaces("host.process", request.program);
                  const at = request.at;
                  if (at !== undefined && !found.includes(at)) throw new Error(`host.process: ${at} isn't one of the places ${request.program} was found (${found.join(", ")})`);
                  const executable = at ?? found[0]!;
                  let cwd: string;
                  if (spec.scope === "project") {
                    const root = inProject(processScope, "host.process", request.cwd ?? ".");
                    cwd = request.cwd === undefined ? root : await folderInside(root, request.cwd, "host.process", "project");
                  } else {
                    await mkdir(data, { recursive: true });
                    cwd = request.cwd === undefined ? data : await folderInside(data, request.cwd, "host.process", "plugin data folder");
                  }
                  const started = await managed.start(name, processScope, executable, request, cwd, environment(request.env), signal);
                  return ownProcessInfo(started);
                },
                processStop: async (id) => managed.stop(name, processScope, id),
                processGet: async (id) => {
                  const found = managed.get(name, processScope, id);
                  return found ? ownProcessInfo(found) : null;
                },
                processList: async () => managed.listScoped(name, processScope).map(ownProcessInfo),
                call: async (wanted, given) => {
                  const result = await hostCall(name, manifest, spec.risk, wanted, given, context, project, untrusted);
                  saved.push(...(result.files ?? []));
                  return result;
                },
                which: async (program, all) => {
                  const known = manifest.programs[program];
                  if (!known) throw new Error(`host.which: ${program} isn't one of the plugin's "programs"`);
                  const specForProgram = untrusted ? known : programOf(home, name, program, known);
                  const read = () => (all ? findPrograms(specForProgram, data) : (findProgram(specForProgram, data) ?? null));
                  const first = read();
                  if (all ? (first as string[]).length : first) return first;
                  await refreshUserPath();
                  return read();
                },
                read: async (file) => {
                  const root = inProject(project, "host.read", file);
                  const target = path.join(root, path.normalize(file));
                  // The real path too: a link in the project mustn't lead out of it.
                  const real = await realpath(target).catch(() => {
                    throw new Error(`host.read: no file ${file} in the project`);
                  });
                  if (!real.startsWith(`${await realpath(root)}${path.sep}`)) throw new Error(`host.read: ${file} is outside the project`);
                  return new Uint8Array(await readFile(real));
                },
                list: async (folder) => {
                  // "." is the project itself; folders end with "/".
                  const root = inProject(project, "host.list", folder || ".");
                  const real = await realpath(path.join(root, path.normalize(folder || "."))).catch(() => {
                    throw new Error(`host.list: no folder ${folder} in the project`);
                  });
                  const top = await realpath(root);
                  if (!isWithinPath(top, real)) throw new Error(`host.list: ${folder} is outside the project`);
                  const names = await readdir(real, { withFileTypes: true }).catch(() => {
                    throw new Error(`host.list: ${folder} isn't a folder`);
                  });
                  return names.map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name)).sort();
                },
              });
              return toResult(value, saved);
            } catch (cause) {
              await overrides?.onRunFailure?.(cause, spec.name);
              throw cause;
            }
          },
        }),
      );
    }
    return { entries, specs: validated, problems };
  };

  /**
   * A call from the plugin's page (mayCall): the person is there, and its own entries spend as its buttons say; what
   * it uses spends or publishes once they say yes on the page.
   */
  const pageCall = (name: string, manifest: Manifest, wanted: string) => mayCall(name, manifest, wanted, (own, entry) => (own ? entry.descriptor.risk : undefined), `The ${name} page`);

  return { dataOf, programAt, toEntries, pageCall };
}


/** The project, when `file` is a relative path that stays inside it. */
function inProject(project: string | undefined, what: string, file: string): string {
  if (!project) throw new Error(`${what} needs a project: run this inside one`);
  const relative = path.normalize(file);
  if (!file || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) throw new Error(`${what}: ${file} must be a path inside the project`);
  return project;
}

/** Fills in the `default`s of a plain JSON Schema (TypeBox's Default only knows its own schemas), objects included. */
export function withDefaults(schema: Record<string, unknown>, value: unknown): unknown {
  if (value === undefined && "default" in schema) return structuredClone(schema.default);
  const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
  if (!properties || typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const filled: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const [key, property] of Object.entries(properties)) {
    const next = withDefaults(property, filled[key]);
    if (next !== undefined) filled[key] = next;
  }
  return filled;
}

/** The folder `relative` under `root`, refusing one that isn't there or that a link leads out of. */
async function folderInside(root: string, relative: string, how = "host.run", label = "project"): Promise<string> {
  const real = await realpath(path.join(root, relative)).catch(() => undefined);
  const rootReal = await realpath(root);
  if (!real || !(await stat(real)).isDirectory()) throw new Error(`${how}: there's no folder ${relative} in the ${label}`);
  if (!isWithinPath(rootReal, real)) throw new Error(`${how}: ${relative} is outside the ${label}`);
  return real;
}

const cleanText = (value: unknown, max: number) => (typeof value === "string" && value.trim() ? value.replace(/[\r\n\t]+/g, " ").trim().slice(0, max) : undefined);
const httpsUrl = (value: unknown) => (typeof value === "string" && value.startsWith("https://") && value.length <= 2000 ? value : undefined);

/** Records a saved asset's credit in .ohmygame/assets.json and, when its license asks for it, adds a line to CREDITS.md. */
async function recordCredit(root: string, target: string, fallbackSource: string, given: SaveCredit): Promise<void> {
  const source = cleanText(given.source, 100) ?? fallbackSource;
  const author = cleanText(given.author, 200);
  const license = cleanText(given.license, 100);
  const url = httpsUrl(given.url);
  const relative = relativePath(root, target);
  const name = path.basename(target);
  const sourcedFrom = { source, ...(author ? { author } : {}), ...(license ? { license } : {}), ...(url ? { url } : {}) };
  await withCanvasLock(root, async () => {
    await registerAsset(root, { name, path: relative, sourcedFrom });
    const needsCredit = Boolean((author || license) && !(license && NO_CREDIT.test(license)));
    const credits = path.join(root, CREDITS_FILE);
    // Written in place, so never through a link to a file outside the project.
    const existing = await lstat(credits).catch(() => undefined);
    if (existing && !existing.isFile()) throw new EngineError("conflict", `${CREDITS_FILE} is not a file in the project.`);
    const current = existing ? await readFile(credits, "utf8") : undefined;
    const prefix = `- \`${relative}\`:`;
    if (!needsCredit) {
      if (!current?.includes(prefix)) return;
      const lines = current.split("\n").filter((line) => !line.startsWith(prefix));
      await writeFile(credits, lines.join("\n"));
      return;
    }
    const entry = `${prefix} ${name}${author ? ` by ${author}` : ""}${license ? `, ${license}` : ""}${url ? `, <${url}>` : ""}`;
    if (current?.includes(prefix)) {
      const updated = current
        .split("\n")
        .map((line) => (line.startsWith(prefix) ? entry : line))
        .join("\n");
      if (updated !== current) await writeFile(credits, updated);
      return;
    }
    const start = current ?? "# Credits\n\nAssets from others, with the credit their licenses ask for.\n\n";
    await writeFile(credits, `${start}${start.endsWith("\n") ? "" : "\n"}${entry}\n`);
  });
}
