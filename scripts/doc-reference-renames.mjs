import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";

function inventory(records, entry) {
  const paths = new Set();
  const uniqueByBlob = new Map();
  for (const record of records.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    const path = record.slice(tab + 1);
    const { blob, usable } = entry(record.slice(0, tab).split(" "));
    paths.add(path);
    // Count every occurrence, including unchanged files and conflict stages.
    uniqueByBlob.set(blob, uniqueByBlob.has(blob) ? null : { path, usable });
  }
  return { paths, uniqueByBlob };
}

function missing(path) {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return true;
    throw error;
  }
}

/** Find unambiguous, byte-identical regular files moved between base and the index. */
export function loadRenames(root, base) {
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
      maxBuffer: 32 * 1024 * 1024,
    });
  const commit = git(
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${base}^{commit}`,
  ).trim();
  const before = inventory(
    git("ls-tree", "-rz", "--full-tree", commit),
    ([mode, , blob]) => ({
      blob,
      usable: mode.startsWith("100"),
    }),
  );
  const after = inventory(
    git("ls-files", "--stage", "-v", "-z"),
    ([tag, mode, blob, stage]) => ({
      // Git can suppress worktree changes on skip-worktree and assume-unchanged entries.
      blob,
      usable: tag === "H" && stage === "0" && mode.startsWith("100"),
    }),
  );
  const dirty = new Set(
    git(
      "diff",
      "--no-ext-diff",
      "--no-renames",
      "--name-only",
      "-z",
      "--",
    ).split("\0"),
  );
  const renames = new Map();
  for (const [blob, source] of before.uniqueByBlob) {
    const target = after.uniqueByBlob.get(blob);
    if (!source?.usable || !target?.usable) continue;
    if (after.paths.has(source.path) || before.paths.has(target.path)) continue;
    if (dirty.has(target.path) || !missing(join(root, source.path))) continue;
    renames.set(source.path, target.path);
  }
  return renames;
}
