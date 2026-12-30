// `omg release notes`: serves curated multilingual highlights and optional full changelog notes
// from the bundled `release-notes.json` (in packaged installs) or directly from root `CHANGELOG.md`
// + `CHANGELOG.zh-CN.md` when running from a source checkout. When `includeAvailable` is set and a
// newer update is known, fills missing entries from the local staged package or the update source.
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { compareVersion, type ReleaseNotesResult } from "@omg/protocol";
import { Type } from "typebox";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import {
  buildReleaseNotesBundle,
  isReleaseVersion,
  MAX_BUNDLE_BYTES,
  parseReleaseNotesBundle,
  queryReleaseNotes,
  RELEASES_URL,
  type BundledReleaseEntry,
  type ReleaseNotesBundle,
} from "./changelog-format.ts";
import { installedVersion, isMacApp } from "./module.ts";

const REMOTE_NOTES_TIMEOUT_MS = 5_000;
const REMOTE_NOTES_RETRY_MS = 60_000;

function engineResourceDir(root: string): string {
  return isMacApp(root) ? path.join(root, "Contents", "Resources", "omg", "engine") : path.join(root, "lib", "omg", "engine");
}

function findRepoRoot(from = import.meta.dirname): string | undefined {
  let dir = path.resolve(from);
  for (let depth = 0; depth < 6; depth++) {
    if (existsSync(path.join(dir, "CHANGELOG.md")) && existsSync(path.join(dir, "packages", "engine", "package.json"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function loadBundledFile(file: string): ReleaseNotesBundle | undefined {
  try {
    const info = statSync(file);
    if (!info.isFile() || info.size > MAX_BUNDLE_BYTES) return undefined;
    return parseReleaseNotesBundle(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}

export function loadReleaseNotes(root: string | undefined, currentVersion: string): ReleaseNotesBundle | undefined {
  if (root) {
    const file = path.join(engineResourceDir(root), "release-notes.json");
    return loadBundledFile(file);
  }
  // Running from a bundled engine outside a recognized install layout (if any) or from the source checkout.
  const beside = path.join(import.meta.dirname, "release-notes.json");
  const fromBeside = loadBundledFile(beside);
  if (fromBeside) return fromBeside;
  const repo = findRepoRoot();
  if (!repo) return undefined;
  try {
    const changelog = readFileSync(path.join(repo, "CHANGELOG.md"), "utf8");
    const zhFile = path.join(repo, "CHANGELOG.zh-CN.md");
    const changelogZhCN = existsSync(zhFile) ? readFileSync(zhFile, "utf8") : undefined;
    return buildReleaseNotesBundle({ appVersion: currentVersion, changelog, changelogZhCN, strict: false });
  } catch {
    return undefined;
  }
}

function findEntry(bundle: ReleaseNotesBundle | undefined, version: string): BundledReleaseEntry | undefined {
  return bundle?.releases.find((release) => release.version === version);
}

function hasFullNotes(entry: BundledReleaseEntry | undefined): boolean {
  return Boolean(entry?.notes?.trim());
}

function hasUsableEntry(bundle: ReleaseNotesBundle | undefined, version: string, details: boolean): boolean {
  const entry = findEntry(bundle, version);
  if (!entry) return false;
  return !details || hasFullNotes(entry);
}

/** Merges newer entries from `incoming` without overwriting verified installed entries in `base` or hiding gaps. */
export function mergeReleaseNotesBundles(
  base: ReleaseNotesBundle | undefined,
  incoming: ReleaseNotesBundle,
  maxVersion: string,
): ReleaseNotesBundle {
  const byVersion = new Map<string, BundledReleaseEntry>();
  for (const release of base?.releases ?? []) {
    if (compareVersion(release.version, maxVersion) <= 0) byVersion.set(release.version, release);
  }
  for (const release of incoming.releases) {
    if (compareVersion(release.version, maxVersion) > 0) continue;
    if (!byVersion.has(release.version)) byVersion.set(release.version, release);
  }
  const releases = [...byVersion.values()].sort((a, b) => compareVersion(b.version, a.version));
  let coverageAfter: string | undefined;
  if (!base) {
    coverageAfter = incoming.coverageAfter;
  } else if (incoming.coverageAfter) {
    // Only bridge across `incoming.coverageAfter` when `base` actually covers that boundary version.
    coverageAfter = byVersion.has(incoming.coverageAfter) ? base.coverageAfter : incoming.coverageAfter;
  } else if (base.coverageAfter) {
    coverageAfter = byVersion.has(base.coverageAfter) ? undefined : base.coverageAfter;
  }
  return {
    version: 2,
    appVersion: maxVersion,
    releases,
    ...(coverageAfter ? { coverageAfter } : {}),
  };
}

/** Strips ANSI/VT escape sequences and residual C0/C1 terminal control characters (keeping `\n` and `\t`) for CLI output. */
export function sanitizeTerminalText(text: string): string {
  return stripVTControlCharacters(text.replace(/\r\n?/g, "\n")).replace(/(?![\t\n])\p{Cc}/gu, "");
}

function formatText(result: ReleaseNotesResult, details: boolean): string {
  if (!result.releases.length) {
    return `No release notes found for OhMyGame ${result.currentVersion}.`;
  }
  const blocks = result.releases.map((release) => {
    const lines = [`OhMyGame ${release.version} · ${release.date}`];
    if (release.highlights.length) {
      for (const item of release.highlights) lines.push(`- ${sanitizeTerminalText(item.en)}`);
    }
    if (details && release.notes) {
      if (release.highlights.length) lines.push("");
      lines.push(sanitizeTerminalText(release.notes));
    } else if (details) {
      lines.push(`Full notes: ${RELEASES_URL}/tag/v${release.version}`);
    }
    return lines.join("\n");
  });
  if (result.truncated) blocks.push(`Full changelog: ${RELEASES_URL}`);
  return blocks.join("\n\n");
}

export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (cause) => {
        signal.removeEventListener("abort", onAbort);
        reject(cause);
      },
    );
  });
}

export function releaseNotesEntry(options: {
  root: string | undefined;
  version?: string;
  available?: () => string | undefined;
  stagedRoot?: () => string | undefined;
  sources?: () => readonly string[];
  checkedAt?: () => number | undefined;
  readRemote?: (source: string, signal: AbortSignal | undefined, timeoutMs: number, maxBytes: number) => Promise<string>;
  shutdownSignal?: AbortSignal;
}): Entry {
  let cached: { key: string; bundle: ReleaseNotesBundle | undefined } | undefined;
  let remoteCache:
    | { key: string; complete: boolean; checkedAt: number | undefined; expiresAt: number; bundle: ReleaseNotesBundle | undefined }
    | undefined;
  let remoteInFlight: { key: string; promise: Promise<ReleaseNotesBundle | undefined> } | undefined;

  const currentBundle = (currentVersion: string): ReleaseNotesBundle | undefined => {
    if (options.root) {
      const file = path.join(engineResourceDir(options.root), "release-notes.json");
      let mtime = "missing";
      try {
        mtime = String(statSync(file).mtimeMs);
      } catch {
        // Missing file.
      }
      const key = `${currentVersion}:${file}:${mtime}`;
      if (cached?.key === key) return cached.bundle;
      const bundle = loadReleaseNotes(options.root, currentVersion);
      cached = { key, bundle };
      return bundle;
    }
    const repo = findRepoRoot();
    if (repo) {
      let key = currentVersion;
      try {
        const cl = statSync(path.join(repo, "CHANGELOG.md")).mtimeMs;
        const zhFile = path.join(repo, "CHANGELOG.zh-CN.md");
        const zh = existsSync(zhFile) ? String(statSync(zhFile).mtimeMs) : "missing";
        key = `${currentVersion}:${cl}:${zh}`;
      } catch {
        // Ignore stat error.
      }
      if (cached?.key === key) return cached.bundle;
      const bundle = loadReleaseNotes(undefined, currentVersion);
      cached = { key, bundle };
      return bundle;
    }
    return loadReleaseNotes(undefined, currentVersion);
  };

  const fetchRemoteBundle = async (
    targetVersion: string,
    sources: readonly string[],
    signal?: AbortSignal,
  ): Promise<ReleaseNotesBundle | undefined> => {
    if (!sources.length || !options.readRemote) return undefined;
    signal?.throwIfAborted();
    const key = `${targetVersion}\0${sources.join("\0")}`;
    const currentCheckedAt = options.checkedAt?.();
    if (
      remoteCache &&
      remoteCache.key === key &&
      (remoteCache.complete || (Date.now() < remoteCache.expiresAt && remoteCache.checkedAt === currentCheckedAt))
    ) {
      return remoteCache.bundle;
    }
    const inFlightKey = `${key}\0${currentCheckedAt ?? ""}`;
    let pending = remoteInFlight && remoteInFlight.key === inFlightKey ? remoteInFlight : undefined;
    if (!pending) {
      const fetchCheckedAt = currentCheckedAt;
      const promise = (async () => {
        let partial: ReleaseNotesBundle | undefined;
        for (const source of sources) {
          if (options.shutdownSignal?.aborted) return undefined;
          let fetched: ReleaseNotesBundle | undefined;
          try {
            const raw = await options.readRemote!(source, options.shutdownSignal, REMOTE_NOTES_TIMEOUT_MS, MAX_BUNDLE_BYTES);
            fetched = parseReleaseNotesBundle(JSON.parse(raw));
          } catch {
            continue;
          }
          const entry = findEntry(fetched, targetVersion);
          if (!entry) continue;
          if (hasFullNotes(entry)) return fetched;
          if (!partial) partial = fetched;
        }
        return partial;
      })();
      pending = { key: inFlightKey, promise };
      remoteInFlight = pending;
      void promise.then(
        (bundle) => {
          if (remoteInFlight !== pending) return;
          remoteInFlight = undefined;
          if (options.shutdownSignal?.aborted) return;
          const complete = hasFullNotes(findEntry(bundle, targetVersion));
          remoteCache = {
            key,
            bundle,
            complete,
            checkedAt: fetchCheckedAt,
            expiresAt: complete ? Number.POSITIVE_INFINITY : Date.now() + REMOTE_NOTES_RETRY_MS,
          };
        },
        () => {
          if (remoteInFlight === pending) remoteInFlight = undefined;
        },
      );
    }
    return raceAbort(pending.promise, signal);
  };

  return defineEntry({
    name: "release_notes",
    command: ["release", "notes"],
    agents: false,
    summary: "Show release notes for this installation",
    description:
      "Shows curated release highlights and optional full changelog notes bundled with this OhMyGame version. Pass --since to list releases newer than an earlier version, or --include-available to also include notes for a known newer update from a staged package or update source.",
    risk: "read",
    scope: "global",
    input: Type.Object({
      since: Type.Optional(Type.String({ maxLength: 80, description: "Only show versions newer than this version" })),
      limit: Type.Integer({ minimum: 1, maximum: 6, default: 3, description: "Maximum number of releases to return" }),
      details: Type.Boolean({ default: false, description: "Include full Markdown changelog notes for each release" }),
      includeAvailable: Type.Optional(
        Type.Boolean({ default: false, description: "Also include release notes for a newer available update when reachable" }),
      ),
    }),
    async run(input, context) {
      const currentVersion = options.version ?? installedVersion(options.root);
      const since = input.since?.trim().replace(/^v/, "");
      if (since && !isReleaseVersion(since)) {
        throw new EngineError("invalid_input", `Invalid version "${input.since}".`);
      }
      let bundle = currentBundle(currentVersion);
      let maxVersion = currentVersion;
      const rawAvailable = input.includeAvailable ? options.available?.()?.trim().replace(/^v/, "") : undefined;
      const availableVersion =
        rawAvailable && isReleaseVersion(rawAvailable) && compareVersion(rawAvailable, currentVersion) > 0
          ? rawAvailable
          : undefined;
      if (availableVersion) {
        if (hasUsableEntry(bundle, availableVersion, input.details)) {
          maxVersion = availableVersion;
        } else {
          let extra: ReleaseNotesBundle | undefined;
          let stagedFallback: ReleaseNotesBundle | undefined;
          const staged = options.stagedRoot?.();
          if (staged) {
            const fromStaged = loadBundledFile(path.join(engineResourceDir(staged), "release-notes.json"));
            const stagedEntry = findEntry(fromStaged, availableVersion);
            if (stagedEntry) {
              if (!input.details || hasFullNotes(stagedEntry)) extra = fromStaged;
              else stagedFallback = fromStaged;
            }
          }
          if (!extra) {
            extra = (await fetchRemoteBundle(availableVersion, options.sources?.() ?? [], context.signal)) ?? stagedFallback;
          }
          if (extra && findEntry(extra, availableVersion)) {
            bundle = mergeReleaseNotesBundles(bundle, extra, availableVersion);
            maxVersion = availableVersion;
          }
        }
      }
      const installed = Boolean(options.root);
      if (!bundle) {
        const data: ReleaseNotesResult = { currentVersion, installed, truncated: false, releases: [] };
        return { text: formatText(data, input.details), data, links: [RELEASES_URL] };
      }
      const { releases, truncated } = queryReleaseNotes(
        { ...bundle, appVersion: maxVersion },
        { ...(since ? { since } : {}), limit: input.limit, details: input.details },
      );
      const data: ReleaseNotesResult = { currentVersion, installed, truncated, releases };
      return { text: formatText(data, input.details), data, links: [RELEASES_URL] };
    },
  });
}
