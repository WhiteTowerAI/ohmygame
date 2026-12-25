// A project's Git changes for the code panel, the CLI and agents (`omg file changes`, `omg file diff <file>`), as
// OhMyGame's: what changed since the last commit (or, before one, everything), files Git doesn't know yet included.
// Only read: git runs without optional locks or the fsmonitor, so a person's own Git never finds the index locked,
// and nothing is staged or committed for them. A project inside another repository isn't one: its parent's changes
// aren't its own.
import { isInsidePath } from "../core/relative.ts";
import { execFile } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { compareBytes, countTextLines, type FileDiff } from "../chat/checkpoints.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { unified } from "../core/line-diff.ts";
import { projectRoot } from "./paths.ts";

/** Larger than this, a file is told in bytes only (as a turn's changes). */
const MAX_BYTES = 1024 * 1024;
/** The most changes listed. */
const MAX_CHANGES = 1000;

export interface GitChange {
  path: string;
  change: "added" | "modified" | "removed";
  /** Not known to Git yet. */
  untracked?: true;
  /** Lines added and removed, when the file is text on both sides. */
  added?: number;
  removed?: number;
}

export type GitChanges = { available: false } | { available: true; head?: string; changes: GitChange[]; truncated?: true };

class GitFailed extends Error {
  readonly missing: boolean;
  readonly status: number | undefined;
  readonly stderr: string;
  constructor(cause: { code?: number | string; stderr?: Buffer | string }) {
    super(`git failed: ${String(cause.stderr ?? cause.code ?? "")}`.trim());
    this.missing = cause.code === "ENOENT";
    this.status = typeof cause.code === "number" ? cause.code : undefined;
    this.stderr = String(cause.stderr ?? "");
  }
}

function git(root: string, args: string[], maxBuffer = 16 * MAX_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", root, ...args],
      {
        encoding: "buffer",
        maxBuffer,
        timeout: 10_000,
        windowsHide: true,
        // The person's GIT_DIR and the like are for their shell, not this project.
        env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_LITERAL_PATHSPECS: "1", LC_ALL: "C" },
      },
      (error, stdout, stderr) => (error ? reject(new GitFailed({ code: (error as NodeJS.ErrnoException).code ?? (error as { code?: number }).code, stderr })) : resolve(stdout)),
    );
    // hash-object --stdin reads nothing: the empty tree.
    child.stdin?.end();
  });
}

const MAX_REPO_ROOT_CACHE = 128;
const repoRootCache = new Map<string, { gitSig: string; isRoot: boolean }>();

/** Whether `root` is the top of a Git repository and `git` is installed. */
async function isRepositoryRoot(root: string): Promise<boolean> {
  // Only a repository whose top is `root` counts (line below checks realpath(top) === realpath(root)), so skip spawning git when `.git` isn't there.
  const resolved = path.resolve(root);
  const gitInfo = await lstat(path.join(resolved, ".git"), { bigint: true }).catch(() => undefined);
  if (!gitInfo) {
    repoRootCache.delete(resolved);
    return false;
  }
  const gitSig = `${gitInfo.ino}:${gitInfo.size}:${gitInfo.mtimeNs}:${gitInfo.ctimeNs}:${gitInfo.mode}`;
  const cached = repoRootCache.get(resolved);
  if (cached && cached.gitSig === gitSig) return cached.isRoot;
  let top: string;
  try {
    top = (await git(resolved, ["rev-parse", "--show-toplevel"])).toString().trim();
  } catch (cause) {
    if (cause instanceof GitFailed && (cause.missing || /not a git repository/i.test(cause.stderr))) {
      repoRootCache.delete(resolved);
      return false;
    }
    throw cause;
  }
  const isRoot = (await realpath(top).catch(() => top)) === (await realpath(resolved).catch(() => resolved));
  repoRootCache.delete(resolved);
  repoRootCache.set(resolved, { gitSig, isRoot });
  while (repoRootCache.size > MAX_REPO_ROOT_CACHE) {
    const oldest = repoRootCache.keys().next().value;
    if (oldest === undefined) break;
    repoRootCache.delete(oldest);
  }
  return isRoot;
}

/** The repository the project is the top of, with its last commit; none when it isn't one or git isn't installed. */
async function repository(root: string): Promise<{ head?: string } | undefined> {
  if (!(await isRepositoryRoot(root))) return undefined;
  try {
    const head = (await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"])).toString().trim();
    return head ? { head } : {};
  } catch (cause) {
    if (cause instanceof GitFailed && cause.status === 1) return {};
    throw cause;
  }
}

/**
 * Untracked files and whole directories ignored by Git in `root` (`.gitignore`, `.git/info/exclude`, global excludes),
 * with forward slashes and no trailing slash, for pruning checkpoint snapshots; undefined outside a Git repository.
 */
export async function gitIgnored(root: string): Promise<ReadonlySet<string> | undefined> {
  if (!(await isRepositoryRoot(root).catch(() => false))) return undefined;
  const out = await git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]).catch(() => undefined);
  if (!out) return undefined;
  const ignored = new Set<string>();
  for (const entry of out.toString("utf8").split("\0")) {
    if (!entry) continue;
    ignored.add(entry.endsWith("/") ? entry.slice(0, -1) : entry);
  }
  return ignored.size ? ignored : undefined;
}

/** HEAD, or before a first commit the empty tree (in the repository's own hash). */
async function baseline(root: string, head: string | undefined): Promise<string> {
  return head ?? (await git(root, ["hash-object", "-t", "tree", "--stdin"])).toString().trim();
}

/** The engine's own work is not the game's, as in the file tree. */
const own = (file: string) => file === ".ohmygame" || file.startsWith(".ohmygame/");

const DIFF = ["diff", "--raw", "--numstat", "-z", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv"];
const INDEX_REMOVAL_CONCURRENCY = 8;
const UNTRACKED_CONCURRENCY = 16;

function parseDiff(output: Buffer): Map<string, GitChange> {
  const changes = new Map<string, GitChange>();
  const records = output.toString("utf8").split("\0");
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (!record) continue;
    if (record.startsWith(":")) {
      const status = record.slice(record.lastIndexOf(" ") + 1);
      const file = records[++index];
      if (!file || own(file)) continue;
      changes.set(file, { path: file, change: status === "A" ? "added" : status === "D" ? "removed" : "modified" });
    } else {
      const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(record);
      const change = match && changes.get(match[3]!);
      if (change && match[1] !== "-") Object.assign(change, { added: Number(match[1]), removed: Number(match[2]) });
    }
  }
  return changes;
}

/** Compares a file removed from the index (`git rm --cached`) whose working copy remains on disk against `base`. */
async function diffIndexRemoval(
  root: string,
  base: string,
  file: string,
  modeSettings: Map<string, Promise<Buffer>>,
): Promise<Buffer | undefined> {
  try {
    const diff = await git(root, [...DIFF, `${base}:${file}`, "--", file]);
    // Blob/file comparisons do not apply Git's mode settings. Compare the bare blob when Git ignores executable bits
    // or stores symlinks as regular placeholder files.
    const modes = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]+) /.exec(diff.toString("utf8"));
    if (!modes || !/^100(644|755)$/.test(modes[2]!)) return diff;
    let setting: string;
    if (modes[1] === "120000") setting = "core.symlinks";
    else if (/^100(644|755)$/.test(modes[1]!) && modes[1] !== modes[2]) setting = "core.filemode";
    else return diff;

    let value = modeSettings.get(setting);
    if (!value) {
      value = git(root, ["config", "--type=bool", "--default=true", "--get", setting]);
      modeSettings.set(setting, value);
    }
    return (await value).toString("utf8").trim() === "false"
      ? await git(root, [...DIFF, modes[3]!, "--", file])
      : diff;
  } catch (cause) {
    // The untracked snapshot may outlive the file. Keep its deletion when it disappears or becomes a directory;
    // propagate other Git failures.
    const info = await lstat(path.join(root, file)).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (!info || info.isDirectory()) return undefined;
    throw cause;
  }
}

export async function gitChanges(root: string): Promise<GitChanges> {
  const repo = await repository(root);
  if (!repo) return { available: false };
  const base = await baseline(root, repo.head);
  const [tracked, untracked] = await Promise.all([
    git(root, [...DIFF, base, "--"]),
    git(root, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  const changes = parseDiff(tracked);
  const untrackedPaths = untracked.toString("utf8").split("\0").filter((file) => file && !own(file));
  const indexRemovals: string[] = [];
  const addedUntracked: string[] = [];
  for (const file of untrackedPaths) {
    // An index removal (`git rm --cached`) leaves the working copy on disk; compare it to HEAD instead of leaving it as removed.
    if (changes.get(file)?.change === "removed") indexRemovals.push(file);
    else if (!changes.has(file)) addedUntracked.push(file);
  }
  if (indexRemovals.length) {
    const modeSettings = new Map<string, Promise<Buffer>>();
    for (let start = 0; start < indexRemovals.length; start += INDEX_REMOVAL_CONCURRENCY) {
      await Promise.all(
        indexRemovals.slice(start, start + INDEX_REMOVAL_CONCURRENCY).map(async (file) => {
          const diff = await diffIndexRemoval(root, base, file, modeSettings);
          if (diff === undefined) return;
          const current = parseDiff(diff).get(file);
          if (current) changes.set(file, { ...current, untracked: true });
          else changes.delete(file);
        }),
      );
    }
  }
  const room = Math.max(0, MAX_CHANGES - changes.size);
  const truncated = addedUntracked.length > room;
  const toRead = addedUntracked.slice(0, room);
  if (toRead.length) {
    const rootReal = await realpath(root).catch(() => root);
    for (let start = 0; start < toRead.length; start += UNTRACKED_CONCURRENCY) {
      await Promise.all(
        toRead.slice(start, start + UNTRACKED_CONCURRENCY).map(async (file) => {
          const change: GitChange = { path: file, change: "added", untracked: true };
          const full = path.join(root, file);
          const info = await lstat(full).catch(() => undefined);
          if (info?.isFile() && info.size <= MAX_BYTES) {
            const real = await realpath(full).catch(() => undefined);
            if (real && isInsidePath(rootReal, real)) {
              const content = await readFile(real).catch(() => undefined);
              const added = content ? countTextLines(content) : undefined;
              if (added !== undefined) Object.assign(change, { added, removed: 0 });
            }
          }
          changes.set(file, change);
        }),
      );
    }
  }
  const all = [...changes.values()].sort((a, b) => a.path.localeCompare(b.path));
  return { available: true, ...(repo.head ? { head: repo.head } : {}), changes: all.slice(0, MAX_CHANGES), ...(truncated || all.length > MAX_CHANGES ? { truncated: true as const } : {}) };
}

/** One file against the last commit, line by line; links and submodules aren't compared. */
export async function gitDiff(root: string, given: string): Promise<FileDiff & { change: "added" | "modified" | "removed"; unsupported?: true; head?: string }> {
  const file = given.trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
  const full = path.resolve(root, file);
  if (!file || !isInsidePath(root, full)) throw new EngineError("invalid_input", `${given} isn't in the project.`);
  const repo = await repository(root);
  if (!repo) throw new EngineError("not_found", "This project isn't a Git repository.");
  const relative = path.relative(root, full).split(path.sep).join("/");
  // What the last commit has there: a file, a link (120000) or a submodule (160000), with blob size in the same call.
  const entry = repo.head ? /^(\d{6}) (\w+) (\w+) +(\d+|-)\t/.exec((await git(root, ["ls-tree", "-l", "-z", repo.head, "--", relative])).toString()) : null;
  const info = await lstat(full).catch(() => undefined);
  const change: "added" | "modified" | "removed" = entry && info ? "modified" : entry ? "removed" : "added";
  const head = repo.head ? { head: repo.head } : {};
  if ((entry && entry[1] !== "100644" && entry[1] !== "100755") || (info && !info.isFile())) return { path: relative, change, added: 0, removed: 0, bytes: {}, unsupported: true, ...head };
  if (!entry && !info) throw new EngineError("not_found", `There is no ${relative} in the project or its last commit.`);
  let real: string | undefined;
  if (info) {
    const rootReal = await realpath(root).catch(() => root);
    real = await realpath(full).catch(() => undefined);
    if (!real || !isInsidePath(rootReal, real)) throw new EngineError("invalid_input", `${given} isn't in the project.`);
  }
  const beforeSize = entry ? Number(entry[4]) : 0;
  if (beforeSize > MAX_BYTES || (info?.size ?? 0) > MAX_BYTES) return { path: relative, change, added: 0, removed: 0, large: true, bytes: { ...(entry ? { before: beforeSize } : {}), ...(info ? { after: info.size } : {}) }, ...head };
  const before = entry ? await git(root, ["cat-file", "blob", entry[3]!]) : undefined;
  const after = real ? await readFile(real) : undefined;
  return { ...compareBytes({ path: relative, change }, before, after), change, ...head };
}

export function gitEntries(): Entry[] {
  return [
    defineEntry({
      name: "file_changes",
      command: ["file", "changes"],
      agents: false,
      summary: "List the project's files changed since its last Git commit",
      description: `When the project is the top of a Git repository: files changed, added (new ones Git doesn't know yet too) or removed since the last commit, or every file before a first commit, with lines added and removed. Leaves out .ohmygame; at most ${MAX_CHANGES}. Reads only: nothing is staged or committed.`,
      risk: "read",
      scope: "project",
      input: Type.Object({}),
      async run(_input, context) {
        const root = await projectRoot(context.cwd ?? process.cwd());
        const changes = await gitChanges(root);
        if (!changes.available) return { text: "This project isn't a Git repository.", data: { root, ...changes } };
        const mark = { added: "A", modified: "M", removed: "D" } as const;
        const lines = changes.changes.map((each) => `${mark[each.change]}  ${each.path}${each.added === undefined ? "" : `  +${each.added} -${each.removed}`}${each.untracked ? "  (new to Git)" : ""}`);
        const since = changes.head ? `Since the last commit (${changes.head.slice(0, 7)})` : "No commit yet; all of it is new";
        const text = lines.length ? [`${since}:`, ...lines, ...(changes.truncated ? [`Stopped at ${MAX_CHANGES} files.`] : [])].join("\n") : changes.head ? "Nothing changed since the last commit." : "No commit yet, and no files.";
        return { text, data: { root, ...changes } };
      },
    }),
    defineEntry({
      name: "file_diff",
      command: ["file", "diff"],
      agents: false,
      summary: "Show how a file differs from the project's last Git commit",
      description: "A unified diff of one file against the last commit (before a first commit, against nothing). Files over 1 MB or not text are told in bytes; links and submodules aren't compared.",
      risk: "read",
      scope: "project",
      positional: ["path"],
      input: Type.Object({ path: Type.String({ minLength: 1, description: "The file, relative to the project" }) }),
      async run(input, context) {
        const root = await projectRoot(context.cwd ?? process.cwd());
        const diff = await gitDiff(root, input.path);
        const size = (bytes: number | undefined) => (bytes === undefined ? "none" : `${bytes} bytes`);
        const text = diff.unsupported
          ? `${diff.path} is a link or a submodule; its change isn't compared.`
          : diff.large || diff.binary
            ? `${diff.path} ${diff.change}: ${diff.binary ? "not text" : "over 1 MB"}, ${size(diff.bytes.before)} before and ${size(diff.bytes.after)} now.`
            : diff.hunks?.length
              ? unified(diff.path, diff.change, diff.hunks) + (diff.clipped ? `\n… cut short: ${diff.added} lines added and ${diff.removed} removed in all` : "")
              : `${diff.path}: no lines changed${diff.bytes.before && diff.bytes.after ? " (only line endings or its mode)" : ""}.`;
        return { text, data: { root, ...diff } };
      },
    }),
  ];
}
