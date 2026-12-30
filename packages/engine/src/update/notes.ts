// `omg release notes`: serves curated multilingual highlights and optional full changelog notes
// from the bundled `release-notes.json` (in packaged installs) or directly from root `CHANGELOG.md`
// + `CHANGELOG.zh-CN.md` when running from a source checkout. When `includeAvailable` is set and a
// newer update is known, fills missing entries from the local staged package or the update source.
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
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
import { installedVersion, isMacApp, readText } from "./module.ts";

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
  if (!existsSync(file)) return undefined;
  try {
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

async function fetchBundleFromSource(source: string): Promise<ReleaseNotesBundle | undefined> {
  try {
    const raw = await readText(source, "release-notes.json", undefined, REMOTE_NOTES_TIMEOUT_MS, MAX_BUNDLE_BYTES);
    return parseReleaseNotesBundle(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function hasUsableEntry(bundle: ReleaseNotesBundle | undefined, version: string, details: boolean): boolean {
  const entry = bundle?.releases.find((release) => release.version === version);
  if (!entry) return false;
  return !details || entry.notes !== undefined || entry.notesZhCN !== undefined;
}

function mergeBundles(base: ReleaseNotesBundle | undefined, incoming: ReleaseNotesBundle, maxVersion: string): ReleaseNotesBundle {
  const byVersion = new Map<string, BundledReleaseEntry>();
  for (const release of base?.releases ?? []) {
    if (compareVersion(release.version, maxVersion) <= 0) byVersion.set(release.version, release);
  }
  for (const release of incoming.releases) {
    if (compareVersion(release.version, maxVersion) > 0) continue;
    const existing = byVersion.get(release.version);
    const keepExisting =
      existing &&
      (existing.notes !== undefined || existing.notesZhCN !== undefined) &&
      release.notes === undefined &&
      release.notesZhCN === undefined;
    if (!keepExisting) byVersion.set(release.version, release);
  }
  const releases = [...byVersion.values()].sort((a, b) => compareVersion(b.version, a.version));
  const coverageAfter = !base
    ? incoming.coverageAfter
    : base.coverageAfter && incoming.coverageAfter
      ? compareVersion(base.coverageAfter, incoming.coverageAfter) <= 0
        ? base.coverageAfter
        : incoming.coverageAfter
      : undefined;
  return {
    version: 2,
    appVersion: maxVersion,
    releases,
    ...(coverageAfter ? { coverageAfter } : {}),
  };
}

function formatText(result: ReleaseNotesResult, details: boolean): string {
  if (!result.releases.length) {
    return `No release notes found for OhMyGame ${result.currentVersion}.`;
  }
  const blocks = result.releases.map((release) => {
    const lines = [`OhMyGame ${release.version} · ${release.date}`];
    if (release.highlights.length) {
      for (const item of release.highlights) lines.push(`- ${item.en}`);
    }
    if (details && release.notes) {
      if (release.highlights.length) lines.push("");
      lines.push(release.notes);
    } else if (details) {
      lines.push(`Full notes: ${RELEASES_URL}/tag/v${release.version}`);
    }
    return lines.join("\n");
  });
  if (result.truncated) blocks.push(`Full changelog: ${RELEASES_URL}`);
  return blocks.join("\n\n");
}

export function releaseNotesEntry(options: {
  root: string | undefined;
  version?: string;
  available?: () => string | undefined;
  stagedRoot?: () => string | undefined;
  sources?: () => readonly string[];
}): Entry {
  let cached: { key: string; bundle: ReleaseNotesBundle | undefined } | undefined;
  let remoteCache: { key: string; expiresAt: number; bundle: ReleaseNotesBundle | undefined } | undefined;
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
    details: boolean,
  ): Promise<ReleaseNotesBundle | undefined> => {
    if (!sources.length) return undefined;
    const key = `${targetVersion}:${sources.join(",")}`;
    if (remoteCache && remoteCache.key === key && Date.now() < remoteCache.expiresAt) {
      return remoteCache.bundle;
    }
    let pending = remoteInFlight && remoteInFlight.key === key ? remoteInFlight : undefined;
    if (!pending) {
      const promise = (async () => {
        let fallback: ReleaseNotesBundle | undefined;
        for (const source of sources) {
          const fetched = await fetchBundleFromSource(source);
          if (!fetched) continue;
          if (hasUsableEntry(fetched, targetVersion, details)) return fetched;
          if (!fallback) fallback = fetched;
        }
        return fallback;
      })();
      pending = { key, promise };
      remoteInFlight = pending;
      void promise.then(
        (bundle) => {
          if (remoteInFlight === pending) remoteInFlight = undefined;
          const ok = hasUsableEntry(bundle, targetVersion, details);
          remoteCache = {
            key,
            bundle,
            expiresAt: ok ? Number.POSITIVE_INFINITY : Date.now() + REMOTE_NOTES_RETRY_MS,
          };
        },
        () => {
          if (remoteInFlight === pending) remoteInFlight = undefined;
        },
      );
    }
    return pending.promise;
  };

  return defineEntry({
    name: "release_notes",
    command: ["release", "notes"],
    agents: false,
    summary: "Show release notes for this installation",
    description: "Shows curated release highlights and optional full changelog notes bundled with this OhMyGame version. Pass --since to list releases newer than an earlier version.",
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
    async run(input) {
      const currentVersion = options.version ?? installedVersion(options.root);
      const since = input.since?.trim().replace(/^v/, "");
      if (since && !isReleaseVersion(since)) {
        throw new EngineError("invalid_input", `Invalid version "${input.since}".`);
      }
      let bundle = currentBundle(currentVersion);
      let maxVersion = currentVersion;
      const availableVersion = input.includeAvailable ? options.available?.() : undefined;
      if (
        availableVersion &&
        isReleaseVersion(availableVersion) &&
        compareVersion(availableVersion, currentVersion) > 0 &&
        !hasUsableEntry(bundle, availableVersion, input.details)
      ) {
        let extra: ReleaseNotesBundle | undefined;
        const staged = options.stagedRoot?.();
        if (staged) {
          const fromStaged = loadBundledFile(path.join(engineResourceDir(staged), "release-notes.json"));
          if (fromStaged && hasUsableEntry(fromStaged, availableVersion, input.details)) {
            extra = fromStaged;
          }
        }
        if (!extra) {
          extra = await fetchRemoteBundle(availableVersion, options.sources?.() ?? [], input.details);
        }
        if (extra) {
          bundle = mergeBundles(bundle, extra, availableVersion);
          maxVersion = availableVersion;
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
