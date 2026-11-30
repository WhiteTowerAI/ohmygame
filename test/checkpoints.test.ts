import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { constants as zlibConstants, zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DamagedObjectError,
  FileChangedError,
  LooseObjects,
  readCommit,
  readTree,
  writeCommit,
  writeTree,
} from "../src/daemon/checkpoint-objects.js";
import {
  CheckpointChangedError,
  CheckpointConflictError,
  CheckpointIncompleteError,
  CheckpointStore,
  type CheckpointLocation,
} from "../src/daemon/checkpoints.js";
import {
  asGitRepository,
  blobFile,
  descriptorFile,
  historyDirectory,
  damageObject,
  indexFile,
  setWritten,
  storedObject,
  storeDirectory,
  storeObjects,
  storedObjects,
  writeStoreObject,
} from "./checkpoint-test-store.js";
import { ContentStore, INLINE_MAX_BYTES, MAX_DELTA_DEPTH } from "../src/daemon/checkpoint-content.js";
import { canClone, cloneFile } from "../src/daemon/file-clone.js";
import { FileHistorySettingsStore } from "../src/daemon/file-history-settings.js";
import { INDEX_FILE, Place, StoreIndex } from "../src/daemon/checkpoint-index.js";
import { PluginChangeError, PluginWrites } from "../src/daemon/plugin-writes.js";
import { ProjectWrites } from "../src/daemon/project-writes.js";
import { readWorkspaceNotice } from "../src/daemon/workspace-notice.js";
import type { ProjectState } from "../src/shared/contracts.js";

// Lets a test step in just before the store touches the file system, to stand in for another writer or a failing disk.
// `frozen` makes a file look the same as when it was frozen, as on a file system that keeps coarse times.
const interception = vi.hoisted(() => ({
  before: undefined as
    | ((
        operation: "lstat" | "rm" | "rename" | "copyFile" | "open" | "readdir",
        target: string,
        source?: string,
      ) => Promise<void>)
    | undefined,
  frozen: new Map<string, Stats>(),
  afterRead: undefined as ((target: string) => Promise<void>) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const intercepted = <T extends (...parameters: any[]) => Promise<unknown>>(
    operation: "lstat" | "rm" | "rename" | "copyFile" | "open" | "readdir",
    run: T,
    target = 0,
  ) =>
    (async (...parameters: Parameters<T>) => {
      await interception.before?.(
        operation,
        String(parameters[target]),
        operation === "rename" ? String(parameters[0]) : undefined,
      );
      return await run(...parameters);
    }) as T;
  const lstat = intercepted(
    "lstat",
    (async (target: string) =>
      interception.frozen.get(target) ??
      (await original.lstat(target))) as typeof original.lstat,
  );
  const mocked = {
    ...original,
    lstat,
    open: intercepted("open", original.open),
    readdir: intercepted("readdir", original.readdir),
    readFile: (async (...parameters: Parameters<typeof original.readFile>) => {
      const contents = await original.readFile(...parameters);
      await interception.afterRead?.(String(parameters[0]));
      return contents;
    }) as typeof original.readFile,
    rm: intercepted("rm", original.rm),
    rename: intercepted("rename", original.rename, 1),
    copyFile: intercepted("copyFile", original.copyFile),
  };
  return { ...mocked, default: mocked };
});

const caseInsensitive = (() => {
  const directory = mkdtempSync(
    path.join(tmpdir(), "ohmygame-checkpoints-case-"),
  );
  writeFileSync(path.join(directory, "Probe"), "");
  const found = existsSync(path.join(directory, "probe"));
  rmSync(directory, { recursive: true, force: true });
  return found;
})();
const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const roots: string[] = [];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

afterEach(async () => {
  interception.before = undefined;
  interception.afterRead = undefined;
  interception.frozen.clear();
  vi.useRealTimers();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

/** A project whose workspace holds these files, by path and content. */
async function project(files: Record<string, string>) {
  const storagePath = await mkdtemp(
    path.join(tmpdir(), "ohmygame-checkpoints-"),
  );
  roots.push(storagePath);
  const workspacePath = path.join(storagePath, "workspace");
  await mkdir(workspacePath);
  await write(workspacePath, files);
  return { workspacePath, storagePath };
}

it("writes identical checkpoint objects once when snapshots race", async () => {
  const game = await project({});
  // Large enough to be kept in a file of its own, and random, so that it is kept as it is.
  const content = randomBytes(INLINE_MAX_BYTES + 1);
  const oid = createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
  const target = path.join(storeDirectory(game), "files", oid.slice(0, 2), oid.slice(2));
  let reached!: () => void;
  let release!: () => void;
  const firstRename = new Promise<void>((resolve) => (reached = resolve));
  const hold = new Promise<void>((resolve) => (release = resolve));
  let renames = 0;
  interception.before = async (operation, destination) => {
    if (operation !== "rename" || destination !== target) return;
    renames += 1;
    if (renames === 1) {
      reached();
      await hold;
    }
  };

  const first = writeStoreObject(game, "blob", content);
  await firstRename;
  const second = writeStoreObject(game, "blob", content);
  release();
  expect(await Promise.all([first, second])).toEqual([oid, oid]);
  expect(renames).toBe(1);
  expect(await storeObjects(game).read(oid, "blob")).toEqual(content);
});

async function write(
  workspacePath: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(workspacePath, file)), {
      recursive: true,
    });
    await writeFile(path.join(workspacePath, file), content);
  }
}

/** Every file under a folder, by path and content. */
async function contents(
  directory: string,
  prefix = "",
): Promise<Record<string, string>> {
  const result: Array<[string, string]> = [];
  for (const entry of await readdir(path.join(directory, prefix), {
    withFileTypes: true,
  })) {
    const entryPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory())
      result.push(...Object.entries(await contents(directory, entryPath)));
    else
      result.push([
        entryPath,
        await readFile(path.join(directory, entryPath), "utf8"),
      ]);
  }
  // Built from entries so that a file named `__proto__` is kept as well.
  return Object.fromEntries(result);
}

/** Takes every permission away from these files and folders while `run` goes on, so that they cannot be read. */
async function locked<T>(targets: string[], run: () => Promise<T>): Promise<T> {
  const modes = await Promise.all(
    targets.map(async (target) => (await lstat(target)).mode & 0o777),
  );
  for (const target of targets) await chmod(target, 0o000);
  try {
    return await run();
  } finally {
    for (const [index, target] of targets.entries())
      await chmod(target, modes[index]!);
  }
}

/** The paths of a list of changes. */
function paths(changes: Array<{ path: string }>): string[] {
  return changes.map((change) => change.path);
}

/** The paths a snapshot says it could not read. */
async function unreadable(
  game: { workspacePath: string; storagePath: string },
  commit: string,
): Promise<string[]> {
  return (await readCommit(storeObjects(game), commit)).unreadable;
}

describe("workspace checkpoints", () => {
  it("summarizes net text changes without counting binary or oversized files", async () => {
    const game = await project({
      "game.ts": "keep\nold\n",
      "removed.txt": "gone\n",
      "large.txt": "x".repeat(300_000),
    });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, {
      "game.ts": "keep\nnew\nextra\n",
      "added.txt": "one\ntwo\n",
      "large.txt": "y".repeat(300_000),
      "binary.dat": "\u0000image",
    });
    await rm(path.join(game.workspacePath, "removed.txt"));
    const after = await store.snapshot(game);
    const summary = await store.summarize(game, before, after);
    expect(summary).toEqual({
      files: 5,
      items: [
        { path: "added.txt", kind: "added", lines: { added: 2, removed: 0 } },
        { path: "binary.dat", kind: "added" },
        { path: "game.ts", kind: "modified", lines: { added: 2, removed: 1 } },
        { path: "large.txt", kind: "modified" },
        {
          path: "removed.txt",
          kind: "removed",
          lines: { added: 0, removed: 1 },
        },
      ],
    });
    await write(game.workspacePath, { "game.ts": "later edits\n" });
    expect(await store.summarize(game, before, after)).toEqual(summary);
  });

  it("puts changed, added and removed files back and reports them", async () => {
    const files = {
      "index.html": "<main></main>",
      "src/game.ts": "export const speed = 1;\n",
      "src/levels/one.json": "{}",
      "assets/hero.png": "hero",
    };
    const game = await project(files);
    const store = new CheckpointStore();
    const before = await store.snapshot(game);

    await write(game.workspacePath, {
      "src/game.ts": "export const speed = 9;\n",
      "src/enemies/boss.ts": "export {};\n",
    });
    await rm(path.join(game.workspacePath, "src/levels"), { recursive: true });
    await rm(path.join(game.workspacePath, "assets/hero.png"));

    const restored = await store.restore(game, before);
    expect(await contents(game.workspacePath)).toEqual(files);
    expect(restored.changed).toEqual([
      "assets/hero.png",
      "src/enemies/boss.ts",
      "src/game.ts",
      "src/levels/one.json",
    ]);
    // The folder that held only the added file is gone with it.
    expect(
      (await readdir(path.join(game.workspacePath, "src"))).sort(),
    ).toEqual(["game.ts", "levels"]);
  });

  it("reuses the commit when nothing changed, also without its file cache", async () => {
    const game = await project({
      "index.html": "<main></main>",
      "src/game.ts": "export {};\n",
    });
    const store = new CheckpointStore();
    const first = await store.snapshot(game);
    expect(await store.snapshot(game)).toBe(first);
    await rm(path.join(await historyDirectory(game), "stat-cache.json"));
    expect(await store.snapshot(game)).toBe(first);
    await writeFile(
      path.join(await historyDirectory(game), "stat-cache.json"),
      "not json",
    );
    expect(await new CheckpointStore().snapshot(game)).toBe(first);

    await write(game.workspacePath, {
      "src/game.ts": "export const changed = true;\n",
    });
    expect(await store.snapshot(game)).not.toBe(first);
  });

  it("keeps its store outside the workspace and writes nothing into the workspace", async () => {
    const files = { "index.html": "<main></main>" };
    const game = await project(files);
    await new CheckpointStore().snapshot(game);
    expect(await contents(game.workspacePath)).toEqual(files);
    expect(storeDirectory(game)).toBe(
      path.join(game.storagePath, "checkpoint-store"),
    );
    expect((await readdir(game.storagePath)).sort()).toEqual([
      "checkpoint-store",
      "checkpoint-store.json",
      "workspace",
    ]);
  });

  it("leaves dependencies, version control, build output and caches out and never touches them", async () => {
    const kept = {
      "node_modules/phaser/index.js": "module.exports = 1;\n",
      "packages/ui/node_modules/react/index.js": "module.exports = 2;\n",
      ".git/HEAD": "ref: refs/heads/main\n",
      "vendor/engine/.Git/config": "[core]\n",
      "dist/index.js": "built",
      "build/index.js": "built",
      "out/index.js": "built",
      ".ohmygame/local/thumbnails/scene.png": "thumbnail",
      ".ohmygame-install-pending": "",
      ".ohmygame/local/attachments/notes.txt": "attachment",
    };
    const game = await project({
      ...kept,
      "src/game.ts": "one",
      "src/dist/tiles.json": "one",
      ".ohmygame/assets.json": '{"one":true}',
    });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);

    const edited = Object.fromEntries(
      Object.keys(kept).map((file) => [file, "changed after the snapshot"]),
    );
    await write(game.workspacePath, {
      ...edited,
      "node_modules/added/index.js": "new",
      "src/game.ts": "two",
      "src/dist/tiles.json": "two",
      ".ohmygame/assets.json": "{}",
    });

    const restored = await store.restore(game, before);
    expect(restored.changed).toEqual([
      ".ohmygame/assets.json",
      "src/dist/tiles.json",
      "src/game.ts",
    ]);
    expect(await contents(game.workspacePath)).toEqual({
      ...edited,
      "node_modules/added/index.js": "new",
      "src/game.ts": "one",
      "src/dist/tiles.json": "one",
      ".ohmygame/assets.json": '{"one":true}',
    });
  });

  it("leaves out what the workspace's .gitignore files ignore and never touches it", async () => {
    const game = await project({
      ".gitignore": "*.log\nvenv/\n",
      "assets/.gitignore": "generated/\n!keep.log\n",
      "assets/hero.png": "hero",
      "assets/keep.log": "kept",
      "assets/generated/one.png": "one",
      "venv/lib.py": "one",
      "debug.log": "one",
    });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    for (const ignored of [
      "assets/generated/one.png",
      "venv/lib.py",
      "debug.log",
    ])
      expect(await store.read(game, before, ignored)).toBeUndefined();
    expect(
      Buffer.from(
        (await store.read(game, before, "assets/keep.log"))!,
      ).toString(),
    ).toBe("kept");

    const changed = {
      "assets/hero.png": "changed",
      "assets/keep.log": "changed",
      "assets/generated/one.png": "two",
      "venv/lib.py": "two",
      "debug.log": "two",
    };
    await write(game.workspacePath, changed);
    expect(
      paths(await store.diff(game, before, await store.snapshot(game))),
    ).toEqual(["assets/hero.png", "assets/keep.log"]);
    await store.restore(game, before);
    expect(await contents(game.workspacePath)).toEqual({
      ".gitignore": "*.log\nvenv/\n",
      "assets/.gitignore": "generated/\n!keep.log\n",
      ...changed,
      "assets/hero.png": "hero",
      "assets/keep.log": "kept",
    });
  });

  it.each(["", "levels/"])(
    "preserves existing files when %s.gitignore changes while a snapshot reads it",
    async (prefix) => {
      const game = await project({
        [`${prefix}.gitignore`]: "notes.txt\n",
        [`${prefix}notes.txt`]: "existing notes",
      });
      const store = new CheckpointStore();
      const ignoreFile = path.join(game.workspacePath, `${prefix}.gitignore`);
      interception.afterRead = async (file) => {
        if (file !== ignoreFile) return;
        interception.afterRead = undefined;
        await writeFile(ignoreFile, "");
      };

      const before = await store.snapshot(game);
      const after = await store.snapshot(game);
      await store.restore(game, before);
      expect(
        await readFile(
          path.join(game.workspacePath, `${prefix}notes.txt`),
          "utf8",
        ),
      ).toBe("existing notes");
      expect(paths(await store.diff(game, before, after))).not.toContain(
        `${prefix}notes.txt`,
      );
    },
  );

  it("records a symlinked .gitignore without following its rules", async () => {
    const game = await project({
      "rules.txt": "notes.txt\n",
      "notes.txt": "notes",
    });
    await symlink("rules.txt", path.join(game.workspacePath, ".gitignore"));
    const store = new CheckpointStore();
    const commit = await store.snapshot(game);
    expect(
      Buffer.from((await store.read(game, commit, ".gitignore"))!).toString(),
    ).toBe("rules.txt");
    expect(
      Buffer.from((await store.read(game, commit, "notes.txt"))!).toString(),
    ).toBe("notes");
  });

  it("keeps OhMyGame's own files and every .gitignore whatever a .gitignore says", async () => {
    const game = await project({
      ".gitignore": ".data/\ncanvas/\n.gitignore\n*.json\n",
      ".ohmygame/assets.json": "{}",
      "canvas/board.json": "{}",
      "levels/one.json": "{}",
      "levels/.gitignore": "*\n",
      "levels/two.txt": "two",
    });
    const store = new CheckpointStore();
    const commit = await store.snapshot(game);
    for (const kept of [
      ".gitignore",
      ".ohmygame/assets.json",
      "canvas/board.json",
      "levels/.gitignore",
    ])
      expect(await store.read(game, commit, kept)).toBeDefined();
    for (const ignored of ["levels/one.json", "levels/two.txt"])
      expect(await store.read(game, commit, ignored)).toBeUndefined();
  });

  it("neither shows nor takes back a file that the .gitignore of only one side ignores", async () => {
    const game = await project({
      ".gitignore": "*.log\n",
      "cache/data.bin": "one",
      "game.ts": "one",
    });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    // The turn starts to ignore one file and stops ignoring another.
    await write(game.workspacePath, {
      ".gitignore": "cache/\n",
      "cache/data.bin": "two",
      "app.log": "new",
      "game.ts": "two",
    });
    const after = await store.snapshot(game);
    expect(paths(await store.diff(game, before, after))).toEqual([
      ".gitignore",
      "game.ts",
    ]);
    expect(await store.undo(game, { before, after })).toMatchObject({
      changed: [".gitignore", "game.ts"],
      conflicts: [],
    });
    expect(await contents(game.workspacePath)).toEqual({
      ".gitignore": "*.log\n",
      "cache/data.bin": "two",
      "app.log": "new",
      "game.ts": "one",
    });
  });

  it("names a file of the turn that a later .gitignore ignores as one an undo cannot put back", async () => {
    const game = await project({ "notes.txt": "one", "game.ts": "one" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, { "notes.txt": "two", "game.ts": "two" });
    const after = await store.snapshot(game);
    await write(game.workspacePath, { ".gitignore": "notes.txt\n" });

    const error = await store
      .undo(game, { before, after })
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(CheckpointConflictError);
    expect((error as CheckpointConflictError).blocked).toEqual(["notes.txt"]);
    expect(
      await store.undo(game, { before, after }, { conflicts: "keep" }),
    ).toMatchObject({ changed: ["game.ts"], conflicts: ["notes.txt"] });
    expect(await contents(game.workspacePath)).toEqual({
      ".gitignore": "notes.txt\n",
      "notes.txt": "two",
      "game.ts": "one",
    });
  });

  it("does not put back an ignored file from a snapshot taken before it was ignored", async () => {
    const game = await project({ "venv/lib.py": "one", "game.ts": "one" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    expect(await store.read(game, before, "venv/lib.py")).toBeDefined();
    await write(game.workspacePath, {
      ".gitignore": "venv/\n",
      "venv/lib.py": "two",
      "game.ts": "two",
    });
    expect(await store.restore(game, before)).toMatchObject({
      changed: [".gitignore", "game.ts"],
    });
    expect(await contents(game.workspacePath)).toEqual({
      "venv/lib.py": "two",
      "game.ts": "one",
    });
  });

  it("never removes ignored files that are where a file must come back", async () => {
    const game = await project({ ".gitignore": "*.log\n", export: "a file" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await rm(path.join(game.workspacePath, "export"));
    await write(game.workspacePath, { "export/trace.log": "trace" });
    const error = await store
      .restore(game, before)
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(CheckpointConflictError);
    expect((error as CheckpointConflictError).blocked).toEqual(["export"]);
    expect(await contents(game.workspacePath)).toEqual({
      ".gitignore": "*.log\n",
      "export/trace.log": "trace",
    });
  });

  it("restores a file where a folder was and a folder where a file was", async () => {
    const files = {
      levels: "all levels in one file",
      "enemies/boss.ts": "boss",
      "enemies/minion.ts": "minion",
    };
    const game = await project(files);
    const store = new CheckpointStore();
    const before = await store.snapshot(game);

    await rm(path.join(game.workspacePath, "levels"));
    await rm(path.join(game.workspacePath, "enemies"), { recursive: true });
    await write(game.workspacePath, {
      "levels/one.json": "{}",
      "levels/two.json": "{}",
      enemies: "all enemies in one file",
    });

    await store.restore(game, before);
    expect(await contents(game.workspacePath)).toEqual(files);
  });

  it.skipIf(process.platform === "win32")(
    "keeps executable files and symbolic links as they were",
    async () => {
      const game = await project({
        "tools/build.sh": "#!/bin/sh\n",
        "src/game.ts": "export {};\n",
      });
      await chmod(path.join(game.workspacePath, "tools/build.sh"), 0o755);
      await symlink("src/game.ts", path.join(game.workspacePath, "entry.ts"));
      const store = new CheckpointStore();
      const before = await store.snapshot(game);

      await chmod(path.join(game.workspacePath, "tools/build.sh"), 0o644);
      await rm(path.join(game.workspacePath, "entry.ts"));
      await writeFile(
        path.join(game.workspacePath, "entry.ts"),
        "no longer a link",
      );

      await store.restore(game, before);
      expect(
        (await lstat(path.join(game.workspacePath, "tools/build.sh"))).mode &
          0o111,
      ).not.toBe(0);
      expect(await readlink(path.join(game.workspacePath, "entry.ts"))).toBe(
        "src/game.ts",
      );
    },
  );

  it("can take a restore back", async () => {
    const game = await project({ "src/game.ts": "one" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, {
      "src/game.ts": "two",
      "src/added.ts": "added",
    });

    const restored = await store.restore(game, before);
    expect(await contents(game.workspacePath)).toEqual({
      "src/game.ts": "one",
    });
    await store.restore(game, restored.previous);
    expect(await contents(game.workspacePath)).toEqual({
      "src/game.ts": "two",
      "src/added.ts": "added",
    });
  });

  it("changes nothing when asked for a snapshot it does not have", async () => {
    const files = { "src/game.ts": "one" };
    const game = await project(files);
    const store = new CheckpointStore();
    await store.snapshot(game);
    await write(game.workspacePath, { "src/game.ts": "two" });
    await expect(store.restore(game, "0".repeat(40))).rejects.toThrow();
    expect(await contents(game.workspacePath)).toEqual({
      "src/game.ts": "two",
    });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "puts files back when a restore fails part way",
    async () => {
      const game = await project({ "a/one.ts": "one", "locked/two.ts": "two" });
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      const after = {
        "a/one.ts": "changed one",
        "locked/two.ts": "changed two",
      };
      await write(game.workspacePath, after);
      // The restore can rewrite a/one.ts but cannot replace locked/two.ts.
      await chmod(path.join(game.workspacePath, "locked"), 0o555);
      try {
        await expect(store.restore(game, before)).rejects.toThrow();
      } finally {
        await chmod(path.join(game.workspacePath, "locked"), 0o755);
      }
      expect(await contents(game.workspacePath)).toEqual(after);
    },
  );

  it("runs snapshots and restores of one project one at a time", async () => {
    const game = await project(
      Object.fromEntries(
        Array.from({ length: 40 }, (_, index) => [
          `src/file-${index}.ts`,
          `export const value = ${index};\n`,
        ]),
      ),
    );
    const store = new CheckpointStore();
    const commits = await Promise.all(
      Array.from({ length: 6 }, () => store.snapshot(game)),
    );
    expect(new Set(commits).size).toBe(1);

    await write(game.workspacePath, { "src/file-0.ts": "changed" });
    const [restored, snapshot] = await Promise.all([
      store.restore(game, commits[0]!),
      store.snapshot(game),
    ]);
    expect(restored.changed).toEqual(["src/file-0.ts"]);
    // The snapshot queued behind the restore sees the restored workspace.
    expect(await store.restore(game, snapshot)).toMatchObject({ changed: [] });
  });

  it("tells when no operation of a project is under way or waiting any more", async () => {
    const game = await project(
      Object.fromEntries(
        Array.from({ length: 40 }, (_, index) => [
          `src/file-${index}.ts`,
          `export const value = ${index};\n`,
        ]),
      ),
    );
    const store = new CheckpointStore();
    await store.settled(game);
    const first = await store.snapshot(game);
    await write(game.workspacePath, { "src/file-0.ts": "changed" });

    const done: string[] = [];
    const operations = [
      store.snapshot(game).then(() => done.push("snapshot")),
      store.restore(game, first).then(() => done.push("restore")),
      store.restore(game, "0".repeat(40)).catch(() => done.push("refused")),
    ];
    const settled = store.settled(game);
    // One that is asked for while the others are waited for counts as well.
    operations.push(store.snapshot(game).then(() => done.push("late")));
    await settled;
    expect(done).toEqual(["snapshot", "restore", "refused", "late"]);

    // The project can be removed now: nothing is left that would write its store anew.
    await rm(game.storagePath, { recursive: true });
    await Promise.all(operations);
    expect(existsSync(game.storagePath)).toBe(false);
  });

  it("fails for a project whose workspace is gone, and does not make its store anew", async () => {
    const game = await project({ "src/game.ts": "one" });
    const store = new CheckpointStore();
    const commit = await store.snapshot(game);
    await rm(game.storagePath, { recursive: true });
    await expect(store.snapshot(game)).rejects.toThrow();
    await expect(store.restore(game, commit)).rejects.toThrow();
    await expect(
      store.undo(game, { before: commit, after: commit }),
    ).rejects.toThrow();
    expect(existsSync(game.storagePath)).toBe(false);
  });

  it("makes no store for a removed project whose workspace is a folder elsewhere, nor for a workspace that is a file", async () => {
    const elsewhere = await project({ "src/game.ts": "one" });
    const game = {
      workspacePath: elsewhere.workspacePath,
      storagePath: (await project({})).storagePath,
    };
    const store = new CheckpointStore();
    await store.snapshot(game);
    // Removing such a project leaves the user's own folder alone, so a turn that ends late still finds its workspace.
    await rm(game.storagePath, { recursive: true });
    await expect(store.snapshot(game)).rejects.toThrow();
    expect(existsSync(game.storagePath)).toBe(false);

    const file = {
      workspacePath: path.join(elsewhere.workspacePath, "src/game.ts"),
      storagePath: elsewhere.storagePath,
    };
    await expect(store.snapshot(file)).rejects.toThrow("ENOTDIR");
    expect(existsSync(storeDirectory(file))).toBe(false);
    expect(existsSync(descriptorFile(file))).toBe(false);
  });

  it("trusts its file cache only for files that had time to settle", async () => {
    const game = await project({
      "index.html": "<main></main>",
      "src/game.ts": "one",
    });
    const cache = async () =>
      JSON.parse(
        await readFile(
          path.join(await historyDirectory(game), "stat-cache.json"),
          "utf8",
        ),
      ) as Record<
        string,
        { oid: string }
      >;
    const store = new CheckpointStore();
    const text = async (commit: string, file: string) =>
      Buffer.from((await store.read(game, commit, file))!).toString("utf8");
    const written = Math.max(
      ...(await Promise.all(
        ["index.html", "src/game.ts"].map(
          async (file) =>
            (await lstat(path.join(game.workspacePath, file))).ctimeMs,
        ),
      )),
    );

    // A second after they were written the files may still change again without their size or times showing it.
    vi.useFakeTimers({ toFake: ["Date"], now: written + 1_000 });
    const first = await store.snapshot(game);
    expect(Object.keys(await cache())).toEqual([]);

    vi.setSystemTime(written + 3_000);
    expect(await store.snapshot(game)).toBe(first);
    const cached = await cache();
    expect(Object.keys(cached).sort()).toEqual(["index.html", "src/game.ts"]);

    // A cached file is not read again: the snapshot takes what the cache says is in it.
    const cacheFile = path.join(await historyDirectory(game), "stat-cache.json");
    await writeFile(
      cacheFile,
      JSON.stringify({
        ...cached,
        "index.html": {
          ...cached["index.html"],
          oid: cached["src/game.ts"]!.oid,
        },
      }),
    );
    const trusted = await store.snapshot(game);
    expect(await text(trusted, "index.html")).toBe("one");

    // A cached file that changes is read again, also when its size stays the same.
    await writeFile(cacheFile, JSON.stringify(cached));
    await write(game.workspacePath, { "src/game.ts": "two" });
    const second = await store.snapshot(game);
    expect(await store.diff(game, first, second)).toEqual([
      { path: "src/game.ts", kind: "modified" },
    ]);
    expect(await text(second, "src/game.ts")).toBe("two");
  });

  it("lists what changed between two snapshots and reads either side", async () => {
    const game = await project({
      "index.html": "<main></main>",
      "src/game.ts": "one",
      "src/levels/one.json": "{}",
      notes: "a file",
    });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    expect(await store.diff(game, before, before)).toEqual([]);

    await write(game.workspacePath, {
      "src/game.ts": "two",
      "src/enemies/boss.ts": "boss",
    });
    await rm(path.join(game.workspacePath, "src/levels"), { recursive: true });
    await rm(path.join(game.workspacePath, "notes"));
    await write(game.workspacePath, { "notes/today.md": "a folder" });
    const after = await store.snapshot(game);

    expect(await store.diff(game, before, after)).toEqual([
      { path: "notes", kind: "removed" },
      { path: "notes/today.md", kind: "added" },
      { path: "src/enemies/boss.ts", kind: "added" },
      { path: "src/game.ts", kind: "modified" },
      { path: "src/levels/one.json", kind: "removed" },
    ]);
    expect(await store.diff(game, after, before)).toEqual([
      { path: "notes", kind: "added" },
      { path: "notes/today.md", kind: "removed" },
      { path: "src/enemies/boss.ts", kind: "removed" },
      { path: "src/game.ts", kind: "modified" },
      { path: "src/levels/one.json", kind: "added" },
    ]);

    const text = async (commit: string, file: string) => {
      const content = await store.read(game, commit, file);
      return content && Buffer.from(content).toString("utf8");
    };
    expect(await text(before, "src/game.ts")).toBe("one");
    expect(await text(after, "src/game.ts")).toBe("two");
    expect(await text(before, "src/enemies/boss.ts")).toBeUndefined();
    expect(await text(after, "src/levels/one.json")).toBeUndefined();
    // A folder is not a file, and a file has nothing below it.
    expect(await text(after, "src")).toBeUndefined();
    expect(await text(before, "notes/today.md")).toBeUndefined();
    await expect(store.diff(game, before, "0".repeat(40))).rejects.toThrow();
  });

  it("undoes one turn and keeps what was changed elsewhere afterwards", async () => {
    const game = await project({
      "index.html": "<main></main>",
      "src/game.ts": "one",
      "src/old.ts": "old",
      "README.md": "readme",
    });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, {
      "src/game.ts": "two",
      "src/added.ts": "added",
    });
    await rm(path.join(game.workspacePath, "src/old.ts"));
    const after = await store.snapshot(game);
    // Later work in files the turn did not touch.
    await write(game.workspacePath, {
      "README.md": "edited later",
      "src/later.ts": "later",
    });

    const undone = await store.undo(game, { before, after });
    expect(undone.conflicts).toEqual([]);
    expect(undone.changed).toEqual([
      "src/added.ts",
      "src/game.ts",
      "src/old.ts",
    ]);
    expect(await contents(game.workspacePath)).toEqual({
      "index.html": "<main></main>",
      "src/game.ts": "one",
      "src/old.ts": "old",
      "README.md": "edited later",
      "src/later.ts": "later",
    });

    // The undo can be taken back, and a second undo of the same turn then does the same again.
    await store.restore(game, undone.previous);
    expect(await contents(game.workspacePath)).toMatchObject({
      "src/game.ts": "two",
      "src/added.ts": "added",
      "README.md": "edited later",
    });
    expect((await store.undo(game, { before, after })).changed).toEqual([
      "src/added.ts",
      "src/game.ts",
      "src/old.ts",
    ]);
    expect(await store.undo(game, { before, after })).toMatchObject({
      changed: [],
      conflicts: [],
    });
  });

  it("undoes an earlier turn below a later one", async () => {
    const game = await project({ "a.ts": "a0", "b.ts": "b0" });
    const store = new CheckpointStore();
    const first = await store.snapshot(game);
    await write(game.workspacePath, { "a.ts": "a1" });
    const second = await store.snapshot(game);
    await write(game.workspacePath, { "b.ts": "b1" });
    await store.snapshot(game);

    expect(
      await store.undo(game, { before: first, after: second }),
    ).toMatchObject({ changed: ["a.ts"], conflicts: [] });
    expect(await contents(game.workspacePath)).toEqual({
      "a.ts": "a0",
      "b.ts": "b1",
    });
  });

  it("refuses an undo that would overwrite later changes, and touches nothing", async () => {
    const game = await project({
      "edited.ts": "one",
      "removed.ts": "one",
      "clean.ts": "one",
      "by-hand.ts": "one",
    });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, {
      "edited.ts": "two",
      "clean.ts": "two",
      "by-hand.ts": "two",
      "added.ts": "two",
      "added-then-removed.ts": "two",
    });
    await rm(path.join(game.workspacePath, "removed.ts"));
    const after = await store.snapshot(game);
    // Afterwards: two of the turn's files are edited again, one it removed is written anew,
    // one is put back by hand, and one it added is removed.
    const later = {
      "edited.ts": "three",
      "added.ts": "three",
      "removed.ts": "three",
      "by-hand.ts": "one",
    };
    await write(game.workspacePath, later);
    await rm(path.join(game.workspacePath, "added-then-removed.ts"));
    const current = { ...later, "clean.ts": "two" };

    const refused = await store
      .undo(game, { before, after })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(CheckpointConflictError);
    expect((refused as CheckpointConflictError).conflicts).toEqual([
      "added.ts",
      "edited.ts",
      "removed.ts",
    ]);
    expect(await contents(game.workspacePath)).toEqual(current);

    const kept = await store.undo(
      game,
      { before, after },
      { conflicts: "keep" },
    );
    expect(kept).toMatchObject({
      changed: ["clean.ts"],
      conflicts: ["added.ts", "edited.ts", "removed.ts"],
    });
    expect(await contents(game.workspacePath)).toEqual({
      ...later,
      "clean.ts": "one",
    });

    await store.restore(game, kept.previous);
    const overwritten = await store.undo(
      game,
      { before, after },
      { conflicts: { overwrite: ["added.ts", "edited.ts", "removed.ts"] } },
    );
    expect(overwritten.conflicts).toEqual([
      "added.ts",
      "edited.ts",
      "removed.ts",
    ]);
    expect(overwritten.changed).toEqual([
      "added.ts",
      "clean.ts",
      "edited.ts",
      "removed.ts",
    ]);
    expect(await contents(game.workspacePath)).toEqual({
      "edited.ts": "one",
      "removed.ts": "one",
      "clean.ts": "one",
      "by-hand.ts": "one",
    });
    // What was overwritten is still in the snapshot taken just before.
    await store.restore(game, overwritten.previous);
    expect(await contents(game.workspacePath)).toEqual(current);
  });

  it("treats a later file in the way of an undo as a conflict", async () => {
    const files = {
      levels: "all levels in one file",
      "enemies/boss.ts": "boss",
    };
    const game = await project(files);
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    // The turn turns a file into a folder and removes a folder.
    await rm(path.join(game.workspacePath, "levels"));
    await rm(path.join(game.workspacePath, "enemies"), { recursive: true });
    await write(game.workspacePath, { "levels/one.json": "{}" });
    const after = await store.snapshot(game);

    const clean = await store.undo(game, { before, after });
    expect(clean.conflicts).toEqual([]);
    expect(await contents(game.workspacePath)).toEqual(files);
    await store.restore(game, clean.previous);

    // Afterwards a file is added to the new folder, and a file takes the name of the removed folder.
    const later = {
      "levels/two.json": "{}",
      enemies: "all enemies in one file",
    };
    await write(game.workspacePath, later);
    const current = { ...later, "levels/one.json": "{}" };

    const refused = await store
      .undo(game, { before, after })
      .catch((error: unknown) => error);
    // The files that cannot come back are named, and so are the later files that are in their way.
    expect((refused as CheckpointConflictError).conflicts).toEqual([
      "enemies",
      "enemies/boss.ts",
      "levels",
      "levels/two.json",
    ]);
    expect(await contents(game.workspacePath)).toEqual(current);

    // Keeping the conflicts still removes what the turn added and nobody changed since.
    const kept = await store.undo(
      game,
      { before, after },
      { conflicts: "keep" },
    );
    expect(kept.changed).toEqual(["levels/one.json"]);
    expect(await contents(game.workspacePath)).toEqual(later);

    await store.restore(game, kept.previous);
    const overwritten = await store.undo(
      game,
      { before, after },
      {
        conflicts: {
          overwrite: [
            "enemies",
            "enemies/boss.ts",
            "levels",
            "levels/two.json",
          ],
        },
      },
    );
    expect(overwritten.changed).toEqual([
      "enemies",
      "enemies/boss.ts",
      "levels",
      "levels/one.json",
      "levels/two.json",
    ]);
    expect(await contents(game.workspacePath)).toEqual(files);
    await store.restore(game, overwritten.previous);
    expect(await contents(game.workspacePath)).toEqual(current);
  });

  it("names the later files in the way of an undo, and overwrites only when it was told of every conflict", async () => {
    const files = { "old.txt": "old", "src/game.ts": "one" };
    const game = await project(files);
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await rm(path.join(game.workspacePath, "old.txt"));
    await write(game.workspacePath, { "src/game.ts": "two" });
    const after = await store.snapshot(game);
    // Afterwards a folder takes the name of the removed file, with a file of the user's in it.
    await write(game.workspacePath, { "old.txt/mine.txt": "mine" });
    const current = { "old.txt/mine.txt": "mine", "src/game.ts": "two" };
    const refusedWith = async (overwrite?: string[]) => {
      const refused = await store
        .undo(
          game,
          { before, after },
          overwrite ? { conflicts: { overwrite } } : {},
        )
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(CheckpointConflictError);
      // Nothing here is in the way for good: the caller may overwrite all of it.
      expect((refused as CheckpointConflictError).blocked).toEqual([]);
      return (refused as CheckpointConflictError).conflicts;
    };

    expect(await refusedWith()).toEqual(["old.txt", "old.txt/mine.txt"]);
    // A list without the file in the way does not let the undo remove that file.
    expect(await refusedWith(["old.txt"])).toEqual([
      "old.txt",
      "old.txt/mine.txt",
    ]);
    expect(await contents(game.workspacePath)).toEqual(current);

    // Nor does a list that was made before another file of the turn was changed again.
    await write(game.workspacePath, { "src/game.ts": "three" });
    expect(await refusedWith(["old.txt", "old.txt/mine.txt"])).toEqual([
      "old.txt",
      "old.txt/mine.txt",
      "src/game.ts",
    ]);
    expect(await contents(game.workspacePath)).toEqual({
      ...current,
      "src/game.ts": "three",
    });

    // A path in the list that is no conflict does not matter.
    const overwritten = await store.undo(
      game,
      { before, after },
      {
        conflicts: {
          overwrite: [
            "README.md",
            "old.txt",
            "old.txt/mine.txt",
            "src/game.ts",
          ],
        },
      },
    );
    expect(overwritten).toMatchObject({
      changed: ["old.txt", "old.txt/mine.txt", "src/game.ts"],
      conflicts: ["old.txt", "old.txt/mine.txt", "src/game.ts"],
    });
    expect(await contents(game.workspacePath)).toEqual(files);
    await store.restore(game, overwritten.previous);
    expect(await contents(game.workspacePath)).toEqual({
      ...current,
      "src/game.ts": "three",
    });
  });

  it("tells with the first refusal which conflicts no choice can put back", async () => {
    const game = await project({
      "old.txt": "old",
      tools: "all tools in one file",
      "src/game.ts": "one",
    });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await rm(path.join(game.workspacePath, "old.txt"));
    await rm(path.join(game.workspacePath, "tools"));
    await write(game.workspacePath, { "src/game.ts": "two" });
    const after = await store.snapshot(game);
    // Afterwards folders take the names of the removed files. Both hold a file of the user's, and one holds dependencies as well.
    const later = {
      "old.txt/mine.txt": "mine",
      "tools/mine.txt": "mine",
      "tools/node_modules/dep/index.js": "module.exports = 1;\n",
    };
    await write(game.workspacePath, later);
    const conflicts = [
      "old.txt",
      "old.txt/mine.txt",
      "tools",
      "tools/mine.txt",
    ];

    // A caller that has not chosen yet learns at once that `tools` cannot come back, and need not offer to overwrite it.
    for (const refused of [
      store.undo(game, { before, after }),
      store.undo(
        game,
        { before, after },
        { conflicts: { overwrite: conflicts } },
      ),
    ]) {
      const error = await refused.catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(CheckpointConflictError);
      expect((error as CheckpointConflictError).conflicts).toEqual(conflicts);
      expect((error as CheckpointConflictError).blocked).toEqual(["tools"]);
    }
    expect(await contents(game.workspacePath)).toEqual({
      ...later,
      "src/game.ts": "two",
    });
  });

  it("takes nothing but a list of paths for leave to overwrite", async () => {
    const game = await project({ a: "one", b: "one" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, { a: "two", b: "two" });
    const after = await store.snapshot(game);
    const current = { a: "three", b: "three" };
    await write(game.workspacePath, current);

    // From code without types anything can come in the place of the list. A text is not the list of its letters.
    for (const conflicts of [
      { overwrite: "ab" },
      { overwrite: { a: true, b: true } },
      {},
      "overwrite",
      1,
      null,
    ]) {
      await expect(
        store.undo(game, { before, after }, { conflicts } as never),
      ).rejects.toBeInstanceOf(CheckpointConflictError);
      expect(await contents(game.workspacePath)).toEqual(current);
    }
    expect(
      await store.undo(game, { before: after, after }, {
        conflicts: null,
      } as never),
    ).toMatchObject({ changed: [], conflicts: [] });
    expect(
      await store.undo(
        game,
        { before, after },
        { conflicts: { overwrite: ["a", "b"] } },
      ),
    ).toMatchObject({ changed: ["a", "b"] });
  });

  it("leaves excluded files alone when it undoes", async () => {
    const game = await project({
      "src/game.ts": "one",
      "node_modules/phaser/index.js": "one",
      "dist/index.js": "one",
    });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, {
      "src/game.ts": "two",
      "node_modules/phaser/index.js": "two",
      "dist/index.js": "two",
    });
    const after = await store.snapshot(game);

    expect(await store.diff(game, before, after)).toEqual([
      { path: "src/game.ts", kind: "modified" },
    ]);
    await store.undo(game, { before, after });
    expect(await contents(game.workspacePath)).toEqual({
      "src/game.ts": "one",
      "node_modules/phaser/index.js": "two",
      "dist/index.js": "two",
    });
  });

  it("changes nothing when asked to undo snapshots it does not have", async () => {
    const game = await project({ "src/game.ts": "one" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, { "src/game.ts": "two" });
    await expect(
      store.undo(game, { before, after: "0".repeat(40) }),
    ).rejects.toThrow();
    expect(await contents(game.workspacePath)).toEqual({
      "src/game.ts": "two",
    });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "puts files back when an undo fails part way",
    async () => {
      const game = await project({ "a/one.ts": "one", "locked/two.ts": "two" });
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      const changed = {
        "a/one.ts": "changed one",
        "locked/two.ts": "changed two",
      };
      await write(game.workspacePath, changed);
      const after = await store.snapshot(game);
      await chmod(path.join(game.workspacePath, "locked"), 0o555);
      try {
        await expect(store.undo(game, { before, after })).rejects.toThrow();
      } finally {
        await chmod(path.join(game.workspacePath, "locked"), 0o755);
      }
      expect(await contents(game.workspacePath)).toEqual(changed);
    },
  );

  it("counts a file the turn added and that was changed later as being in the way", async () => {
    const game = await project({ levels: "all levels in one file" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await rm(path.join(game.workspacePath, "levels"));
    await write(game.workspacePath, { "levels/one.json": "{}" });
    const after = await store.snapshot(game);
    const later = { "levels/one.json": '{ "edited": true }' };
    await write(game.workspacePath, later);

    const refused = await store
      .undo(game, { before, after })
      .catch((error: unknown) => error);
    expect((refused as CheckpointConflictError).conflicts).toEqual([
      "levels",
      "levels/one.json",
    ]);
    expect(
      await store.undo(game, { before, after }, { conflicts: "keep" }),
    ).toMatchObject({ changed: [] });
    expect(await contents(game.workspacePath)).toEqual(later);
  });

  it("removes every folder an undo emptied", async () => {
    const game = await project({ "index.html": "<main></main>" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, { "src/levels/world/one.json": "{}" });
    const after = await store.snapshot(game);
    await store.undo(game, { before, after });
    expect(await readdir(game.workspacePath)).toEqual(["index.html"]);
  });

  it("never removes excluded files that are where a file must come back", async () => {
    const game = await project({
      tools: "a file",
      levels: "a file",
      "src/game.ts": "one",
    });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await rm(path.join(game.workspacePath, "tools"));
    await rm(path.join(game.workspacePath, "levels"));
    await write(game.workspacePath, { "src/game.ts": "two" });
    const after = await store.snapshot(game);
    // Afterwards a folder with nothing but dependencies takes one name, and empty folders take the other.
    const dependencies = {
      "tools/node_modules/dep/index.js": "module.exports = 1;\n",
    };
    await write(game.workspacePath, dependencies);
    await mkdir(path.join(game.workspacePath, "levels/world/one"), {
      recursive: true,
    });
    const current = { ...dependencies, "src/game.ts": "two" };

    for (const refused of [
      store.restore(game, before),
      store.undo(game, { before, after }),
      store.undo(
        game,
        { before, after },
        { conflicts: { overwrite: ["tools"] } },
      ),
    ]) {
      const error = await refused.catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(CheckpointConflictError);
      expect((error as CheckpointConflictError).conflicts).toEqual(["tools"]);
      expect(await contents(game.workspacePath)).toEqual(current);
    }

    // Empty folders are not worth keeping: the file comes back in their place.
    expect(
      await store.undo(game, { before, after }, { conflicts: "keep" }),
    ).toMatchObject({
      changed: ["levels", "src/game.ts"],
      conflicts: ["tools"],
    });
    expect(await contents(game.workspacePath)).toEqual({
      ...dependencies,
      levels: "a file",
      "src/game.ts": "one",
    });
  });

  it.skipIf(!caseInsensitive)(
    "does not overwrite a file whose name differs only in case",
    async () => {
      const game = await project({
        "README.md": "old readme",
        "Game.ts": "game",
      });
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      // The turn removes one file and gives the other a name in lower case.
      await rm(path.join(game.workspacePath, "README.md"));
      await rm(path.join(game.workspacePath, "Game.ts"));
      await write(game.workspacePath, { "game.ts": "game" });
      const after = await store.snapshot(game);

      const renamed = await store.undo(game, { before, after });
      expect(renamed.conflicts).toEqual([]);
      expect((await readdir(game.workspacePath)).sort()).toEqual([
        "Game.ts",
        "README.md",
      ]);
      await store.restore(game, renamed.previous);

      // Afterwards a new file takes the removed file's name in another case, and the renamed file is edited.
      const later = { "Readme.md": "new readme", "game.ts": "edited later" };
      await write(game.workspacePath, later);
      const refused = await store
        .undo(game, { before, after })
        .catch((error: unknown) => error);
      expect((refused as CheckpointConflictError).conflicts).toEqual([
        "Game.ts",
        "README.md",
        "game.ts",
      ]);
      // `Game.ts` comes back once `game.ts` is overwritten. Nothing removes `Readme.md`, which no snapshot holds under the name that is wanted.
      expect((refused as CheckpointConflictError).blocked).toEqual([
        "README.md",
      ]);
      expect(
        await store.undo(game, { before, after }, { conflicts: "keep" }),
      ).toMatchObject({ changed: [] });
      expect((await readdir(game.workspacePath)).sort()).toEqual([
        "Readme.md",
        "game.ts",
      ]);
      expect(await contents(game.workspacePath)).toEqual(later);
    },
  );

  it("skips a file that is gone by the time a snapshot reads it", async () => {
    const game = await project({
      "src/game.ts": "one",
      "vite.config.ts.timestamp.mjs": "temporary",
    });
    const temporary = path.join(
      game.workspacePath,
      "vite.config.ts.timestamp.mjs",
    );
    interception.before = async (operation, target) => {
      if (operation !== "lstat" || target !== temporary) return;
      interception.before = undefined;
      await rm(temporary);
    };
    const store = new CheckpointStore();
    const commit = await store.snapshot(game);
    expect(
      await store.read(game, commit, "vite.config.ts.timestamp.mjs"),
    ).toBeUndefined();
    expect(await store.read(game, commit, "src/game.ts")).toBeDefined();
  });

  it("refuses to replace a file that changed after the workspace was recorded", async () => {
    const game = await project({ "a.ts": "one", "b.ts": "one" });
    const file = (name: string) => path.join(game.workspacePath, name);
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, { "a.ts": "two", "b.ts": "two" });
    const untouched = (await lstat(file("b.ts"))).ino;

    // Another writer saves a.ts right after the restore has recorded the workspace. The file keeps its size.
    interception.before = async (operation, target) => {
      if (
        operation !== "rename" ||
        path.basename(target) !== "stat-cache.json"
      )
        return;
      interception.before = undefined;
      await writeFile(file("a.ts"), "TWO");
    };
    const refused = await store
      .restore(game, before)
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(CheckpointChangedError);
    expect((refused as CheckpointChangedError).path).toBe("a.ts");
    expect(await contents(game.workspacePath)).toEqual({
      "a.ts": "TWO",
      "b.ts": "two",
    });
    // The restore saw that before it changed anything.
    expect((await lstat(file("b.ts"))).ino).toBe(untouched);
    expect(await store.unfinished(game)).toBeUndefined();
  });

  it("refuses to go on when the workspace changes while it is being restored", async () => {
    const game = await project({
      "a.ts": "one",
      levels: "a file",
      "new.ts": "new",
    });
    const file = (name: string) => path.join(game.workspacePath, name);
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    // To get back, the restore removes two files, replaces a.ts, and creates new.ts and levels, where an empty folder is now.
    const current = { "a.ts": "two", "extra.ts": "extra", "more.ts": "more1" };
    const prepare = async () => {
      await rm(game.workspacePath, { recursive: true });
      await mkdir(file("levels/world"), { recursive: true });
      await write(game.workspacePath, current);
    };
    // Another writer steps in when the restore removes its first file.
    const duringFirstRemoval = (act: (removed: string) => Promise<void>) => {
      interception.before = async (operation, target) => {
        if (
          operation !== "rm" ||
          (target !== file("extra.ts") && target !== file("more.ts"))
        )
          return;
        interception.before = undefined;
        await act(path.basename(target));
      };
    };
    const refusedFor = async () => {
      const refused = await store
        .restore(game, before)
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(CheckpointChangedError);
      // What the restore had removed by then is back, and nothing says a restore is unfinished.
      expect(await store.unfinished(game)).toBeUndefined();
      return (refused as CheckpointChangedError).path;
    };

    await prepare();
    duringFirstRemoval(() => writeFile(file("a.ts"), "TWO"));
    expect(await refusedFor()).toBe("a.ts");
    expect(await contents(game.workspacePath)).toEqual({
      ...current,
      "a.ts": "TWO",
    });

    await prepare();
    let other = "";
    duringFirstRemoval(async (removed) => {
      other = removed === "extra.ts" ? "more.ts" : "extra.ts";
      await writeFile(file(other), "saved");
    });
    expect(await refusedFor()).toBe(other);
    expect(await contents(game.workspacePath)).toEqual({
      ...current,
      [other]: "saved",
    });

    await prepare();
    duringFirstRemoval(() => writeFile(file("new.ts"), "appeared meanwhile"));
    expect(await refusedFor()).toBe("new.ts");
    expect(await contents(game.workspacePath)).toEqual({
      ...current,
      "new.ts": "appeared meanwhile",
    });

    await prepare();
    duringFirstRemoval(() =>
      write(game.workspacePath, {
        "levels/world/node_modules/dep.js": "appeared meanwhile",
      }),
    );
    await expect(store.restore(game, before)).rejects.toThrow();
    expect(await contents(game.workspacePath)).toEqual({
      ...current,
      "levels/world/node_modules/dep.js": "appeared meanwhile",
    });

    await prepare();
    await store.restore(game, before);
    expect(await contents(game.workspacePath)).toEqual({
      "a.ts": "one",
      levels: "a file",
      "new.ts": "new",
    });
  });

  it("knows a file that was saved again by its content when its size and times do not tell", async () => {
    const game = await project({ "a.ts": "one" });
    const file = path.join(game.workspacePath, "a.ts");
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, { "a.ts": "two" });

    // The file is saved again right after the restore has recorded it, and looks no different for it.
    interception.before = async (operation, target) => {
      if (
        operation !== "rename" ||
        path.basename(target) !== "stat-cache.json"
      )
        return;
      interception.before = undefined;
      interception.frozen.set(file, await lstat(file));
      await writeFile(file, "TWO");
    };
    await expect(store.restore(game, before)).rejects.toBeInstanceOf(
      CheckpointChangedError,
    );
    expect(await contents(game.workspacePath)).toEqual({ "a.ts": "TWO" });
  });

  it("does not replace a file that had settled and was saved again with the same size", async () => {
    const game = await project({ "a.ts": "one", "b.ts": "one" });
    const file = (name: string) => path.join(game.workspacePath, name);
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, { "a.ts": "two", "b.ts": "two" });
    const written = Math.max(
      ...(await Promise.all(
        ["a.ts", "b.ts"].map(async (name) => (await lstat(file(name))).ctimeMs),
      )),
    );
    // Three seconds on the files have settled: they are known by their size and times alone, not by their content.
    vi.useFakeTimers({ toFake: ["Date"], now: written + 3_000 });
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Another writer saves a.ts right after the restore has recorded the workspace. The file keeps its size.
    interception.before = async (operation, target) => {
      if (
        operation !== "rename" ||
        path.basename(target) !== "stat-cache.json"
      )
        return;
      interception.before = undefined;
      await writeFile(file("a.ts"), "TWO");
    };
    await expect(store.restore(game, before)).rejects.toBeInstanceOf(
      CheckpointChangedError,
    );
    expect(await contents(game.workspacePath)).toEqual({
      "a.ts": "TWO",
      "b.ts": "two",
    });
  });

  it("does not replace a file that is saved while its old content is being written out", async () => {
    const game = await project({ "a.ts": "one" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, { "a.ts": "two" });

    // The old content is ready beside the file; another writer saves the file just before it would be replaced.
    interception.before = async (operation, target) => {
      if (
        operation !== "rename" ||
        target !== path.join(game.workspacePath, "a.ts")
      )
        return;
      throw new Error("the file was replaced without a last look at it");
    };
    let looks = 0;
    const lastLook = interception.before;
    interception.before = async (operation, target) => {
      if (
        operation === "lstat" &&
        target === path.join(game.workspacePath, "a.ts") &&
        (await readdir(game.workspacePath)).some((name) =>
          name.endsWith(".tmp"),
        )
      ) {
        looks += 1;
        if (looks === 1) await writeFile(target, "TWO");
      }
      await lastLook(operation, target);
    };
    await expect(store.restore(game, before)).rejects.toBeInstanceOf(
      CheckpointChangedError,
    );
    interception.before = undefined;
    expect(await contents(game.workspacePath)).toEqual({ "a.ts": "TWO" });
  });

  it("says so when it cannot put back what a failed restore changed", async () => {
    const game = await project({ "kept.ts": "one" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    const current = { "kept.ts": "two", "added.ts": "added" };
    await write(game.workspacePath, current);

    // No file can be put in place any more, neither by the restore nor when it takes its changes back.
    interception.before = async (operation, target) => {
      if (operation === "rename" && target.startsWith(game.workspacePath))
        throw new Error("disk failure");
    };
    const failed = await store
      .restore(game, before)
      .catch((error: unknown) => error);
    interception.before = undefined;
    expect(failed).toBeInstanceOf(CheckpointIncompleteError);
    expect((failed as CheckpointIncompleteError).cause).toMatchObject({
      message: "disk failure",
    });
    expect(await contents(game.workspacePath)).toEqual({ "kept.ts": "two" });

    // The snapshot it names is the workspace from before the restore, and the store remembers it, also after a restart.
    const previous = (failed as CheckpointIncompleteError).previous;
    expect(await new CheckpointStore().unfinished(game)).toBe(previous);
    await store.restore(game, previous);
    expect(await contents(game.workspacePath)).toEqual(current);
    expect(await store.unfinished(game)).toBeUndefined();
  });

  it("remembers a restore that is under way, and clears away what one that was cut off left behind", async () => {
    const game = await project({ "src/game.ts": "one" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, {
      "src/game.ts": "two",
      "src/added.ts": "added",
    });

    let during: string | undefined;
    interception.before = async (operation, target) => {
      if (
        operation !== "rm" ||
        target !== path.join(game.workspacePath, "src/added.ts")
      )
        return;
      interception.before = undefined;
      during = await store.unfinished(game);
    };
    const restored = await store.restore(game, before);
    expect(during).toBe(restored.previous);
    expect(await store.unfinished(game)).toBeUndefined();

    // A process that stops in the middle leaves its temporary files; the next snapshot removes them and records none.
    const left = {
      "src/.ohmygame-checkpoint-0f8b7c9e.tmp": "half of a file",
      ".ohmygame-checkpoint-1a2b3c4d.tmp": "half of a file",
    };
    await write(game.workspacePath, left);
    expect(await store.diff(game, before, await store.snapshot(game))).toEqual(
      [],
    );
    expect(await contents(game.workspacePath)).toEqual({
      "src/game.ts": "one",
    });
  });

  it("keeps the way back to the last whole state when a second operation fails as well", async () => {
    const game = await project({ "kept.ts": "one" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    const whole = { "kept.ts": "two", "added.ts": "added" };
    await write(game.workspacePath, whole);

    // No file can be put in place any more, neither by an operation nor when it takes its changes back.
    interception.before = async (operation, target) => {
      if (operation === "rename" && target.startsWith(game.workspacePath))
        throw new Error("disk failure");
    };
    const first = await store
      .restore(game, before)
      .catch((error: unknown) => error);
    const previous = (first as CheckpointIncompleteError).previous;
    expect((first as CheckpointIncompleteError).found).toBe(previous);
    expect(await contents(game.workspacePath)).toEqual({ "kept.ts": "two" });

    // The restore that is to repair this fails too. It had changed nothing yet, so it has nothing to take back,
    // and the note still names the state to return to.
    await expect(store.restore(game, previous)).rejects.toMatchObject({
      previous,
      cause: expect.objectContaining({ message: "disk failure" }),
    });
    expect(await store.unfinished(game)).toBe(previous);

    // An operation that cannot take back what it changed names that state as well, not the one it started from.
    await write(game.workspacePath, { "extra.ts": "extra" });
    const second = await store
      .restore(game, previous)
      .catch((error: unknown) => error);
    expect(second).toBeInstanceOf(CheckpointIncompleteError);
    expect((second as CheckpointIncompleteError).previous).toBe(previous);
    expect(await contents(game.workspacePath)).toEqual({ "kept.ts": "two" });
    // What was done in between is not in that state. It is in the workspace as the operation found it, which it names too.
    const found = (second as CheckpointIncompleteError).found;
    expect(
      Buffer.from((await store.read(game, found, "extra.ts"))!).toString(
        "utf8",
      ),
    ).toBe("extra");
    expect(await store.read(game, previous, "extra.ts")).toBeUndefined();
    expect(await new CheckpointStore().unfinished(game)).toBe(previous);

    interception.before = undefined;
    await store.restore(game, previous);
    expect(await contents(game.workspacePath)).toEqual(whole);
    expect(await store.unfinished(game)).toBeUndefined();
  });

  it("leaves the note of an unfinished restore to stand when it undoes, and removes it after a restore", async () => {
    const game = await project({ "kept.ts": "one", "src/game.ts": "one" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, { "kept.ts": "two", "added.ts": "added" });
    interception.before = async (operation, target) => {
      if (operation === "rename" && target.startsWith(game.workspacePath))
        throw new Error("disk failure");
    };
    const failed = await store
      .restore(game, before)
      .catch((error: unknown) => error);
    interception.before = undefined;
    const previous = (failed as CheckpointIncompleteError).previous;

    const first = await store.snapshot(game);
    await write(game.workspacePath, { "src/game.ts": "two" });
    const second = await store.snapshot(game);
    for (const range of [
      { before: first, after: first },
      { before: first, after: second },
    ]) {
      await expect(store.undo(game, range)).rejects.toMatchObject({ previous });
      expect(await store.unfinished(game)).toBe(previous);
    }
    await expect(store.restore(game, second)).rejects.toMatchObject({
      previous,
    });
    await store.restore(game, previous);
    const third = await store.snapshot(game);
    expect(await store.unfinished(game)).toBeUndefined();

    // An undo that finds no note writes its own, and removes it when it is done.
    await write(game.workspacePath, { "src/later.ts": "later" });
    let during: string | undefined;
    interception.before = async (operation, target) => {
      if (
        operation !== "rm" ||
        target !== path.join(game.workspacePath, "src/later.ts")
      )
        return;
      interception.before = undefined;
      during = await store.unfinished(game);
    };
    const undone = await store.undo(game, {
      before: third,
      after: await store.snapshot(game),
    });
    expect(during).toBe(undone.previous);
    expect(await store.unfinished(game)).toBeUndefined();
  });

  it("refuses to ignore a malformed or damaged recovery record", async () => {
    const game = await project({ "src/game.ts": "one" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    const note = path.join(await historyDirectory(game), "unfinished.json");
    // The id of a file's content is not the id of a snapshot, and neither is an id the store does not hold.
    const blob = createHash("sha1").update("blob 3\0one").digest("hex");
    for (const content of [
      "not json",
      "{}",
      '{"previous":7}',
      JSON.stringify({ previous: "../../config" }),
      JSON.stringify({ previous: "0".repeat(40) }),
      JSON.stringify({ previous: blob }),
    ]) {
      await writeFile(note, content);
      await expect(store.unfinished(game)).rejects.toThrow();
    }
    await writeFile(note, JSON.stringify({ previous: before }));
    expect(await store.unfinished(game)).toBe(before);

    // A missing note allows the next operation to record its own recovery state.
    await rm(note);
    await write(game.workspacePath, { "src/added.ts": "added" });
    const after = await store.snapshot(game);
    let during: string | undefined;
    interception.before = async (operation, target) => {
      if (
        operation !== "rm" ||
        target !== path.join(game.workspacePath, "src/added.ts")
      )
        return;
      interception.before = undefined;
      during = await store.unfinished(game);
    };
    const undone = await store.undo(game, { before, after });
    expect(during).toBe(undone.previous);
    expect(await store.unfinished(game)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "does not take a note it cannot read for none",
    async () => {
      const game = await project({ "kept.ts": "one" });
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      const note = path.join(await historyDirectory(game), "unfinished.json");
      await write(game.workspacePath, {
        "kept.ts": "two",
        "added.ts": "added",
      });
      interception.before = async (operation, target) => {
        if (operation === "rename" && target.startsWith(game.workspacePath))
          throw new Error("disk failure");
      };
      const failed = await store
        .restore(game, before)
        .catch((error: unknown) => error);
      interception.before = undefined;
      const previous = (failed as CheckpointIncompleteError).previous;

      // The note may well name the last whole state. An operation that wrote its own over it would lose the way back.
      await locked([note], async () => {
        await expect(store.restore(game, before)).rejects.toThrow("EACCES");
        await expect(
          store.undo(game, { before: previous, after: before }),
        ).rejects.toThrow("EACCES");
        // Inspection also reports the failure, so the UI cannot hide pending recovery.
        await expect(store.unfinished(game)).rejects.toThrow("EACCES");
      });
      expect(await contents(game.workspacePath)).toEqual({ "kept.ts": "two" });
      expect(await store.unfinished(game)).toBe(previous);
    },
  );

  it("counts a file as changed from the moment it is in place, also when it cannot be looked at afterwards", async () => {
    const game = await project({ "a.ts": "one", "b.ts": "one" });
    const file = path.join(game.workspacePath, "a.ts");
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    const current = { "a.ts": "two", "b.ts": "two", "extra.ts": "extra" };
    await write(game.workspacePath, current);

    // The old content takes the place of a.ts, and the look at the file that follows fails.
    let placed = false;
    interception.before = async (operation, target) => {
      if (target !== file) return;
      if (operation === "rename") placed = true;
      if (operation !== "lstat" || !placed) return;
      interception.before = undefined;
      throw Object.assign(new Error("input/output error"), { code: "EIO" });
    };
    const failed = await store
      .restore(game, before)
      .catch((error: unknown) => error);
    // Nothing tells any more that the file is the one that was written, so it is not taken back, and the restore says so.
    expect(failed).toBeInstanceOf(CheckpointIncompleteError);
    expect((failed as CheckpointIncompleteError).cause).toMatchObject({
      message: "input/output error",
    });
    expect(await contents(game.workspacePath)).toEqual({
      ...current,
      "a.ts": "one",
    });

    const previous = (failed as CheckpointIncompleteError).previous;
    expect(await store.unfinished(game)).toBe(previous);
    await store.restore(game, previous);
    expect(await contents(game.workspacePath)).toEqual(current);
  });

  it("does not write a damaged object into the workspace", async () => {
    const game = await project({ "src/game.ts": "one", "src/other.ts": "one" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    const current = { "src/game.ts": "two", "src/other.ts": "two" };
    await write(game.workspacePath, current);

    const oid = createHash("sha1").update("blob 3\0one").digest("hex");
    // Once cut short, and once whole but with other content than its name stands for.
    for (const damaged of [Buffer.from("o"), Buffer.from("two")]) {
      await damageObject(game, oid, damaged);
      await expect(store.restore(game, before)).rejects.toThrow();
      expect(await contents(game.workspacePath)).toEqual(current);
      await expect(store.read(game, before, "src/game.ts")).rejects.toThrow();
    }
  });

  it("takes only checkpoint ids", async () => {
    const game = await project({ "src/game.ts": "one" });
    const store = new CheckpointStore();
    const commit = await store.snapshot(game);
    for (const id of [
      "",
      "HEAD",
      "../../config",
      commit.toUpperCase(),
      `${commit}/..`,
    ]) {
      await expect(store.diff(game, id, commit)).rejects.toThrow(
        "Not a checkpoint id",
      );
      await expect(store.restore(game, id)).rejects.toThrow(
        "Not a checkpoint id",
      );
    }
    // The id of a file's content is not the id of a snapshot.
    const blob = createHash("sha1").update("blob 3\0one").digest("hex");
    await expect(store.restore(game, blob)).rejects.toThrow("is not a commit");
    await expect(store.diff(game, commit, blob)).rejects.toThrow(
      "is not a commit",
    );
  });

  it("stores and restores files that are too large to hold in memory at once", async () => {
    const game = await project({ "src/game.ts": "one" });
    const asset = path.join(game.workspacePath, "assets/pack.bin");
    const original = Buffer.concat([
      randomBytes(3 * 1024 * 1024),
      Buffer.alloc(3 * 1024 * 1024, "a"),
    ]);
    await mkdir(path.dirname(asset));
    await writeFile(asset, original);
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    expect(
      Buffer.from((await store.read(game, before, "assets/pack.bin"))!).equals(
        original,
      ),
    ).toBe(true);

    await writeFile(asset, randomBytes(5 * 1024 * 1024));
    const after = await store.snapshot(game);
    expect(await store.diff(game, before, after)).toEqual([
      { path: "assets/pack.bin", kind: "modified" },
    ]);
    const undone = await store.undo(game, { before, after });
    expect((await readFile(asset)).equals(original)).toBe(true);

    // A damaged large object is not written into the workspace either.
    const replaced = await readFile(asset);
    const object = (content: Buffer) => {
      const oid = createHash("sha1")
        .update(`blob ${content.length}\0`)
        .update(content)
        .digest("hex");
      return blobFile(game, oid);
    };
    await store.restore(game, undone.previous);
    const current = await readFile(asset);
    await copyFile(object(current), object(replaced));
    await expect(store.restore(game, before)).rejects.toThrow("damaged");
    expect((await readFile(asset)).equals(current)).toBe(true);
    expect(await readdir(path.dirname(asset))).toEqual(["pack.bin"]);
  });

  it.skipIf(process.platform === "win32")(
    "keeps the permissions of a file it replaces",
    async () => {
      const game = await project({
        ".env": "KEY=one",
        "run.sh": "#!/bin/sh\n",
        "plain.txt": "one",
      });
      const mode = async (file: string) =>
        (await lstat(path.join(game.workspacePath, file))).mode & 0o777;
      await chmod(path.join(game.workspacePath, ".env"), 0o600);
      await chmod(path.join(game.workspacePath, "run.sh"), 0o700);
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      await write(game.workspacePath, {
        ".env": "KEY=two",
        "run.sh": "#!/bin/sh\nexit 1\n",
        "plain.txt": "two",
      });
      await chmod(path.join(game.workspacePath, "run.sh"), 0o600);
      await chmod(path.join(game.workspacePath, "plain.txt"), 0o755);

      await store.restore(game, before);
      expect(await contents(game.workspacePath)).toEqual({
        ".env": "KEY=one",
        "run.sh": "#!/bin/sh\n",
        "plain.txt": "one",
      });
      expect([
        await mode(".env"),
        await mode("run.sh"),
        await mode("plain.txt"),
      ]).toEqual([0o600, 0o700, 0o644]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "handles names that git and JavaScript objects treat specially",
    async () => {
      const files = Object.fromEntries(
        [
          "a/x",
          "a-b",
          "a.txt",
          "a0",
          "__proto__",
          "constructor",
          "src/__proto__",
          "assets\\hero.png",
          "git~1",
          ".git.",
          ".gitignore",
          "notes/.gitx/y",
          "new\nline.txt",
          "emoji-🎮.txt",
          "n".repeat(255),
        ].map((file) => [file, `content of ${file}`]),
      );
      const game = await project(files);
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      expect(await store.snapshot(game)).toBe(before);

      await write(
        game.workspacePath,
        Object.fromEntries(Object.keys(files).map((file) => [file, "changed"])),
      );
      const after = await store.snapshot(game);
      expect(
        (await store.diff(game, before, after)).map((change) => change.path),
      ).toEqual(
        Object.keys(files).sort((left, right) => (left < right ? -1 : 1)),
      );
      expect((await store.undo(game, { before, after })).changed).toHaveLength(
        Object.keys(files).length,
      );
      expect(await contents(game.workspacePath)).toEqual(files);
    },
  );

  it.skipIf(!hasGit || process.platform === "win32")(
    "writes a store that git accepts",
    async () => {
      const files = Object.fromEntries(
        Array.from({ length: 300 }, (_, index) => [
          `src/module-${index % 12}/part-${index % 5}/file-${index}.ts`,
          `export const value = ${index};\n`,
        ]),
      );
      const game = await project({
        ...files,
        "a/x": "x",
        "a-b": "b",
        "a.txt": "t",
        "tools/build.sh": "#!/bin/sh\n",
        "empty.txt": "",
      });
      await chmod(path.join(game.workspacePath, "tools/build.sh"), 0o755);
      await symlink("src/module-0", path.join(game.workspacePath, "entry"));
      await writeFile(
        path.join(game.workspacePath, "pack.bin"),
        randomBytes(5 * 1024 * 1024),
      );
      const store = new CheckpointStore();
      const first = await store.snapshot(game);
      await write(game.workspacePath, {
        "src/module-0/part-0/file-0.ts": "changed",
        "added.ts": "added",
      });
      const second = await store.snapshot(game);
      await store.restore(game, first);

      const gitdir = await asGitRepository(game);
      roots.push(gitdir);
      const git = (...parameters: string[]) =>
        execFileSync(
          "git",
          ["--git-dir", gitdir, ...parameters],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      expect(git("fsck", "--strict", "--no-dangling")).toBe("");
      expect(git("rev-parse", "refs/heads/checkpoints").trim()).toBe(second);
      expect(git("rev-list", "--count", second).trim()).toBe("2");
      expect(
        git("diff", "--name-status", first, second).trim().split("\n"),
      ).toEqual(["A\tadded.ts", "M\tsrc/module-0/part-0/file-0.ts"]);
      expect(
        git("ls-tree", first, "entry", "tools/build.sh")
          .trim()
          .split("\n")
          .map((line) => line.split(" ")[0]),
      ).toEqual(["120000", "100755"]);
    },
  );

  it("records again an object that no longer holds what a file is about to lose", async () => {
    const game = await project({ "src/game.ts": "one" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, { "src/game.ts": "two" });
    await store.snapshot(game);

    // The object for the current content is damaged, as a power cut can leave it; only the file itself still has that content.
    const oid = createHash("sha1").update("blob 3\0two").digest("hex");
    for (const damaged of [Buffer.alloc(0), Buffer.from("xxx")]) {
      await damageObject(game, oid, damaged);
      const restored = await store.restore(game, before);
      expect(await contents(game.workspacePath)).toEqual({
        "src/game.ts": "one",
      });
      await store.restore(game, restored.previous);
      expect(await contents(game.workspacePath)).toEqual({
        "src/game.ts": "two",
      });
    }
  });

  it("reads a file again when it changes while it is read", async () => {
    const game = await project({ "src/game.ts": "one" });
    const file = path.join(game.workspacePath, "src/game.ts");
    let looks = 0;
    interception.before = async (operation, target) => {
      if (operation !== "lstat" || target !== file) return;
      looks += 1;
      // The second look is the one after the content was read.
      if (looks === 2) await writeFile(file, "two");
    };
    const store = new CheckpointStore();
    const commit = await store.snapshot(game);
    interception.before = undefined;
    expect(
      Buffer.from((await store.read(game, commit, "src/game.ts"))!).toString(
        "utf8",
      ),
    ).toBe("two");
    expect(await store.snapshot(game)).toBe(commit);
  });

  it("fails a snapshot when a file cannot be read for a reason it does not know", async () => {
    const game = await project({ "src/game.ts": "one", "src/other.ts": "one" });
    interception.before = async (operation, target) => {
      if (
        operation === "lstat" &&
        target === path.join(game.workspacePath, "src/other.ts")
      )
        throw Object.assign(new Error("input/output error"), { code: "EIO" });
    };
    await expect(new CheckpointStore().snapshot(game)).rejects.toThrow(
      "input/output error",
    );
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "leaves out a file it may not read, and never replaces it",
    async () => {
      const game = await project({ "src/game.ts": "one", "secret.key": "key" });
      const secret = path.join(game.workspacePath, "secret.key");
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      await write(game.workspacePath, { "src/game.ts": "two" });
      await chmod(secret, 0o000);
      try {
        const after = await store.snapshot(game);
        // The snapshot does not tell what became of the file, so it does not show as removed.
        expect(await store.diff(game, before, after)).toEqual([
          { path: "src/game.ts", kind: "modified" },
        ]);
        // What the earlier snapshot holds cannot come back in the place of a file that cannot be read.
        const refused = await store
          .restore(game, before)
          .catch((error: unknown) => error);
        expect((refused as CheckpointConflictError).conflicts).toEqual([
          "secret.key",
        ]);
        expect((refused as CheckpointConflictError).blocked).toEqual([
          "secret.key",
        ]);
        // Nor is the file part of the turn.
        expect(
          await store.undo(game, { before, after }, { conflicts: "keep" }),
        ).toMatchObject({ changed: ["src/game.ts"], conflicts: [] });
      } finally {
        await chmod(secret, 0o600);
      }
      expect(await contents(game.workspacePath)).toEqual({
        "src/game.ts": "one",
        "secret.key": "key",
      });
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "never removes or replaces a file that a snapshot could not read",
    async () => {
      const game = await project({ "src/game.ts": "one", "secret.key": "key" });
      const store = new CheckpointStore();
      const before = await locked(
        [path.join(game.workspacePath, "secret.key")],
        () => store.snapshot(game),
      );
      expect(await unreadable(game, before)).toEqual(["secret.key"]);
      expect(await store.read(game, before, "secret.key")).toBeUndefined();

      // The file can be read again, so the next snapshot holds it. It was there all the time, and nobody touched it.
      await write(game.workspacePath, { "src/game.ts": "two" });
      const after = await store.snapshot(game);
      expect(await store.read(game, after, "secret.key")).toBeDefined();
      expect(await store.diff(game, before, after)).toEqual([
        { path: "src/game.ts", kind: "modified" },
      ]);
      expect(await store.diff(game, after, before)).toEqual([
        { path: "src/game.ts", kind: "modified" },
      ]);

      expect(await store.undo(game, { before, after })).toMatchObject({
        changed: ["src/game.ts"],
        conflicts: [],
      });
      expect(await contents(game.workspacePath)).toEqual({
        "src/game.ts": "one",
        "secret.key": "key",
      });
      // A restore does not take the file for one that was added either, whatever it holds by now.
      await write(game.workspacePath, {
        "src/game.ts": "three",
        "secret.key": "another key",
      });
      expect((await store.restore(game, before)).changed).toEqual([
        "src/game.ts",
      ]);
      expect(await contents(game.workspacePath)).toEqual({
        "src/game.ts": "one",
        "secret.key": "another key",
      });
    },
  );

  it("leaves out a file that another program holds open, and says so in the snapshot", async () => {
    const game = await project({
      "src/game.ts": "one",
      "save.db": "data",
      "vite.config.ts.timestamp.mjs": "temporary",
    });
    const held = path.join(game.workspacePath, "save.db");
    const temporary = path.join(
      game.workspacePath,
      "vite.config.ts.timestamp.mjs",
    );
    const store = new CheckpointStore();
    interception.before = async (operation, target) => {
      // What Windows answers for a file that another program has opened for itself alone.
      if (operation === "lstat" && target === held)
        throw Object.assign(new Error("resource busy or locked"), {
          code: "EBUSY",
        });
      if (operation === "lstat" && target === temporary)
        await rm(temporary, { force: true });
    };
    const before = await store.snapshot(game);
    interception.before = undefined;
    // A file that is gone is not one that could not be read: the snapshot says nothing about it.
    expect(await unreadable(game, before)).toEqual(["save.db"]);
    expect(await store.read(game, before, "save.db")).toBeUndefined();

    const after = await store.snapshot(game);
    expect(await unreadable(game, after)).toEqual([]);
    expect(await store.diff(game, before, after)).toEqual([]);
    expect(await store.restore(game, before)).toMatchObject({ changed: [] });
    expect(await contents(game.workspacePath)).toEqual({
      "src/game.ts": "one",
      "save.db": "data",
    });
  });

  it("leaves a path that a snapshot could not read alone under another spelling of its name", async () => {
    const game = await project({
      "src/game.ts": "one",
      "Secret.key": "key",
      "cafe\u0301.key": "key",
      "Saves/slot.db": "data",
    });
    const file = (name: string) => path.join(game.workspacePath, name);
    const store = new CheckpointStore();
    const held = ["Secret.key", "cafe\u0301.key", "Saves"].map(file);
    interception.before = async (operation, target) => {
      if (operation === "lstat" && held.includes(target))
        throw Object.assign(new Error("resource busy or locked"), {
          code: "EBUSY",
        });
    };
    const before = await store.snapshot(game);
    interception.before = undefined;
    expect(await unreadable(game, before)).toEqual([
      "Saves",
      "Secret.key",
      "cafe\u0301.key",
    ]);

    // Many file systems take names that differ in case, or in how an accented letter is put together, for one name.
    // Each of the three gets its name in such another spelling, and nobody touches what is in them.
    await rename(file("Secret.key"), file("secret.key"));
    await rename(file("Saves"), file("saves"));
    await rm(file("cafe\u0301.key"));
    await write(game.workspacePath, {
      "caf\u00e9.key": "key",
      "src/game.ts": "two",
    });
    const kept = {
      "secret.key": "key",
      "caf\u00e9.key": "key",
      "saves/slot.db": "data",
    };
    const after = await store.snapshot(game);
    expect(await store.diff(game, before, after)).toEqual([
      { path: "src/game.ts", kind: "modified" },
    ]);

    expect(await store.undo(game, { before, after })).toMatchObject({
      changed: ["src/game.ts"],
      conflicts: [],
    });
    expect(await contents(game.workspacePath)).toEqual({
      ...kept,
      "src/game.ts": "one",
    });
    await write(game.workspacePath, { "src/game.ts": "three" });
    expect((await store.restore(game, before)).changed).toEqual([
      "src/game.ts",
    ]);
    expect(await contents(game.workspacePath)).toEqual({
      ...kept,
      "src/game.ts": "one",
    });
  });

  it("does not refuse a restore for a file the snapshot holds beside another spelling of its name that it could not read", async () => {
    const game = await project({ "src/game.ts": "one", Makefile: "one" });
    const store = new CheckpointStore();
    const commit = await store.snapshot(game);
    // A file system that tells such names apart can hold `makefile` beside `Makefile`. This snapshot could not read it.
    const text = (await storeObjects(game).read(commit, "commit")).toString("utf8");
    const target = await writeStoreObject(
      game,
      "commit",
      Buffer.from(
        `${text.slice(0, text.indexOf("\n\n") + 2)}checkpoint\n\nunreadable: ["makefile"]\n`,
      ),
    );
    await write(game.workspacePath, { "src/game.ts": "two", Makefile: "two" });

    // Either spelling is left alone. The place can be read now, so nothing is in the way of the rest.
    expect(await store.restore(game, target)).toMatchObject({
      changed: ["src/game.ts"],
    });
    expect(await contents(game.workspacePath)).toEqual({
      "src/game.ts": "one",
      Makefile: "two",
    });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names what it may not read by the path where reading stopped, and a folder only once",
    async () => {
      const game = await project({
        "src/game.ts": "one",
        "secret.key": "key",
        "private/a.txt": "a",
        "private/deep/b.txt": "b",
        "listed/a.txt": "a",
        "listed/b.txt": "b",
      });
      const file = (name: string) => path.join(game.workspacePath, name);
      const store = new CheckpointStore();
      // One folder can be listed while nothing in it can be looked at. The other cannot be listed.
      await chmod(file("listed"), 0o444);
      const commit = await locked([file("secret.key"), file("private")], () =>
        store.snapshot(game),
      ).finally(() => chmod(file("listed"), 0o755));
      expect(await unreadable(game, commit)).toEqual([
        "listed/a.txt",
        "listed/b.txt",
        "private",
        "secret.key",
      ]);
      expect(await store.read(game, commit, "src/game.ts")).toBeDefined();
      expect(await store.read(game, commit, "private/a.txt")).toBeUndefined();
      // Nothing below such a folder shows as added once it can be read, and going back removes none of it.
      expect(
        await store.diff(game, commit, await store.snapshot(game)),
      ).toEqual([]);
      expect(await store.restore(game, commit)).toMatchObject({ changed: [] });
      expect(Object.keys(await contents(game.workspacePath))).toHaveLength(6);
      // A workspace that cannot be listed is not an empty one: there is no snapshot of it.
      await expect(
        locked([game.workspacePath], () => store.snapshot(game)),
      ).rejects.toThrow("EACCES");
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names a file it may not read that is too large to hold in memory",
    async () => {
      const game = await project({ "src/game.ts": "one" });
      const asset = path.join(game.workspacePath, "pack.bin");
      await writeFile(asset, randomBytes(5 * 1024 * 1024));
      const store = new CheckpointStore();
      const commit = await locked([asset], () => store.snapshot(game));
      expect(await unreadable(game, commit)).toEqual(["pack.bin"]);
      expect(
        await store.diff(game, commit, await store.snapshot(game)),
      ).toEqual([]);
      expect(await store.restore(game, commit)).toMatchObject({ changed: [] });
      expect((await lstat(asset)).size).toBe(5 * 1024 * 1024);
    },
  );

  // Only macOS gives a symbolic link permissions of its own.
  it.skipIf(process.platform !== "darwin" || process.getuid?.() === 0)(
    "names a symbolic link it may not read",
    async () => {
      const game = await project({ "src/game.ts": "one" });
      const entry = path.join(game.workspacePath, "entry");
      await symlink("src/game.ts", entry);
      execFileSync("chmod", ["-h", "000", entry]);
      const store = new CheckpointStore();
      const commit = await store.snapshot(game);
      expect(await unreadable(game, commit)).toEqual(["entry"]);
      expect(await store.read(game, commit, "entry")).toBeUndefined();
      expect(await store.snapshot(game)).toBe(commit);
      expect(await store.restore(game, commit)).toMatchObject({ changed: [] });
      expect(
        await readlink(entry).catch(
          (error: NodeJS.ErrnoException) => error.code,
        ),
      ).toBe("EACCES");
    },
  );

  it("writes the paths it could not read into the commit, and a new commit when nothing but they changes", async () => {
    const game = await project({ "src/game.ts": "one" });
    const store = new CheckpointStore();
    const message = async (commit: string) => {
      const text = (await storeObjects(game).read(commit, "commit")).toString(
        "utf8",
      );
      return text.slice(text.indexOf("\n\n") + 2);
    };
    const first = await store.snapshot(game);
    expect(await message(first)).toBe("checkpoint\n");

    // Two files appear that cannot be read. The snapshot holds the same files as the one before and is another one all the same.
    const held = ["save.db", "cache.db"].map((name) =>
      path.join(game.workspacePath, name),
    );
    await write(game.workspacePath, { "save.db": "data", "cache.db": "data" });
    interception.before = async (operation, target) => {
      if (operation === "lstat" && held.includes(target))
        throw Object.assign(new Error("resource busy or locked"), {
          code: "EBUSY",
        });
    };
    const second = await store.snapshot(game);
    expect(second).not.toBe(first);
    expect(await message(second)).toBe(
      'checkpoint\n\nunreadable: ["cache.db","save.db"]\n',
    );
    expect(await store.snapshot(game)).toBe(second);

    // The files go away again: the same files once more, and nothing that could not be read.
    interception.before = undefined;
    await Promise.all(held.map((file) => rm(file)));
    const third = await store.snapshot(game);
    expect(third).not.toBe(second);
    expect(await message(third)).toBe("checkpoint\n");
    expect(await store.snapshot(game)).toBe(third);
  });

  it.skipIf(
    !hasGit || process.platform === "win32" || process.getuid?.() === 0,
  )(
    "writes a store that git accepts when a snapshot names paths it could not read",
    async () => {
      const game = await project({
        "src/game.ts": "one",
        "secret.key": "key",
        "new\nline.key": "key",
        "line\u2028separator.key": "key",
        "private/a.txt": "a",
      });
      const store = new CheckpointStore();
      await store.snapshot(game);
      const commit = await locked(
        [
          "secret.key",
          "new\nline.key",
          "line\u2028separator.key",
          "private",
        ].map((name) => path.join(game.workspacePath, name)),
        () => store.snapshot(game),
      );
      expect(await unreadable(game, commit)).toEqual([
        "line\u2028separator.key",
        "new\nline.key",
        "private",
        "secret.key",
      ]);

      const gitdir = await asGitRepository(game);
      roots.push(gitdir);
      const git = (...parameters: string[]) =>
        execFileSync(
          "git",
          ["--git-dir", gitdir, ...parameters],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      expect(git("fsck", "--strict", "--no-dangling")).toBe("");
      expect(git("rev-list", "--count", commit).trim()).toBe("2");
      // A line break in a name does not break the line.
      expect(
        git("cat-file", "commit", commit).endsWith(
          '\n\ncheckpoint\n\nunreadable: ["line\u2028separator.key","new\\nline.key","private","secret.key"]\n',
        ),
      ).toBe(true);
    },
  );

  it("fails when a commit does not say clearly which paths could not be read", async () => {
    const game = await project({ "src/game.ts": "one", "save.db": "data" });
    const store = new CheckpointStore();
    const commit = await store.snapshot(game);
    const text = (await storeObjects(game).read(commit, "commit")).toString("utf8");
    const withMessage = (message: string) =>
      writeStoreObject(
        game,
        "commit",
        Buffer.from(`${text.slice(0, text.indexOf("\n\n") + 2)}${message}`),
      );
    expect(
      await unreadable(
        game,
        await withMessage('checkpoint\n\nunreadable: ["save.db"]\n'),
      ),
    ).toEqual(["save.db"]);

    // Taken for a snapshot that could read everything, any of these would let a restore remove a file.
    const unclear = [
      "unreadable: save.db",
      'unreadable: {"save.db":true}',
      'unreadable: ["save.db",1]',
      'unreadable: ["save.db"]\nand more',
      'Unreadable: ["save.db"]',
    ];
    // Neither does the store write lists like these. A path that is spelled a little off would stand for no file at all.
    const off = [
      "[]",
      ' ["save.db"]',
      '["save.db", "z"]',
      '["z","save.db"]',
      '["save.db","save.db"]',
      '[""]',
      '["save.db/"]',
      '["/save.db"]',
      '["./save.db"]',
      '["src/../save.db"]',
    ];
    for (const message of [
      ...[...unclear, ...off.map((list) => `unreadable: ${list}`)].map(
        (line) => `checkpoint\n\n${line}\n`,
      ),
      "something else\n",
    ]) {
      const other = await withMessage(message);
      await expect(store.diff(game, other, commit)).rejects.toThrow(
        "does not say what could not be read",
      );
      await expect(store.restore(game, other)).rejects.toThrow(
        "does not say what could not be read",
      );
      await expect(
        store.undo(game, { before: other, after: commit }),
      ).rejects.toThrow("does not say what could not be read");
    }
    expect(await contents(game.workspacePath)).toEqual({
      "src/game.ts": "one",
      "save.db": "data",
    });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "does not count a file as part of a turn when the snapshot after it could not read the file",
    async () => {
      const game = await project({
        "src/game.ts": "one",
        "secret.key": "key",
        levels: "all levels in one file",
      });
      const file = (name: string) => path.join(game.workspacePath, name);
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      // The turn edits one file and turns another into a folder. Two files cannot be read when it ends.
      await write(game.workspacePath, { "src/game.ts": "two" });
      await rm(file("levels"));
      await write(game.workspacePath, { "levels/one.json": "{}" });
      const after = await locked(
        [file("secret.key"), file("levels/one.json")],
        () => store.snapshot(game),
      );
      expect(await unreadable(game, after)).toEqual([
        "levels/one.json",
        "secret.key",
      ]);
      expect(await store.diff(game, before, after)).toEqual([
        { path: "levels", kind: "removed" },
        { path: "src/game.ts", kind: "modified" },
      ]);
      // Afterwards both can be read again, and one of them was saved meanwhile.
      await write(game.workspacePath, { "secret.key": "another key" });
      const current = {
        "src/game.ts": "two",
        "secret.key": "another key",
        "levels/one.json": "{}",
      };

      // `levels` cannot come back. Nothing tells that the file in its place is the turn's, so that file stays, whatever the caller lists.
      for (const refused of [
        store.undo(game, { before, after }),
        store.undo(
          game,
          { before, after },
          {
            conflicts: {
              overwrite: ["levels", "levels/one.json", "secret.key"],
            },
          },
        ),
      ]) {
        const error = await refused.catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(CheckpointConflictError);
        expect((error as CheckpointConflictError).conflicts).toEqual([
          "levels",
        ]);
        expect((error as CheckpointConflictError).blocked).toEqual(["levels"]);
        expect(await contents(game.workspacePath)).toEqual(current);
      }
      expect(
        await store.undo(game, { before, after }, { conflicts: "keep" }),
      ).toMatchObject({ changed: ["src/game.ts"], conflicts: ["levels"] });
      expect(await contents(game.workspacePath)).toEqual({
        ...current,
        "src/game.ts": "one",
      });
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses a restore when what the snapshot holds is in a place that cannot be read now",
    async () => {
      const files = {
        "src/game.ts": "one",
        "private/a.txt": "a",
        "private/deep/b.txt": "b",
      };
      const game = await project(files);
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      await write(game.workspacePath, { "src/game.ts": "two" });
      await locked([path.join(game.workspacePath, "private")], async () => {
        const refused = await store
          .restore(game, before)
          .catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(CheckpointConflictError);
        expect((refused as CheckpointConflictError).conflicts).toEqual([
          "private/a.txt",
          "private/deep/b.txt",
        ]);
        expect((refused as CheckpointConflictError).blocked).toEqual([
          "private/a.txt",
          "private/deep/b.txt",
        ]);
      });
      // Nothing was touched, and nothing says a restore is unfinished.
      expect(await contents(game.workspacePath)).toEqual({
        ...files,
        "src/game.ts": "two",
      });
      expect(await store.unfinished(game)).toBeUndefined();
      expect((await store.restore(game, before)).changed).toEqual([
        "src/game.ts",
      ]);
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps a file of the turn that cannot be read now, and refuses to overwrite it",
    async () => {
      const game = await project({ "src/game.ts": "one", "edited.key": "one" });
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      const changed = {
        "src/game.ts": "two",
        "edited.key": "two",
        "added.key": "two",
      };
      await write(game.workspacePath, changed);
      const after = await store.snapshot(game);

      await locked(
        ["edited.key", "added.key"].map((name) =>
          path.join(game.workspacePath, name),
        ),
        async () => {
          for (const refused of [
            store.undo(game, { before, after }),
            store.undo(
              game,
              { before, after },
              { conflicts: { overwrite: ["added.key", "edited.key"] } },
            ),
          ]) {
            const error = await refused.catch((cause: unknown) => cause);
            expect(error).toBeInstanceOf(CheckpointConflictError);
            expect((error as CheckpointConflictError).conflicts).toEqual([
              "added.key",
              "edited.key",
            ]);
            expect((error as CheckpointConflictError).blocked).toEqual([
              "added.key",
              "edited.key",
            ]);
          }
          expect(
            await store.undo(game, { before, after }, { conflicts: "keep" }),
          ).toMatchObject({
            changed: ["src/game.ts"],
            conflicts: ["added.key", "edited.key"],
          });
        },
      );
      expect(await contents(game.workspacePath)).toEqual({
        ...changed,
        "src/game.ts": "one",
      });
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "does not put a file back where a folder holds something that cannot be read",
    async () => {
      const game = await project({
        levels: "all levels in one file",
        tools: "all tools in one file",
        "src/game.ts": "one",
      });
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      await rm(path.join(game.workspacePath, "levels"));
      await rm(path.join(game.workspacePath, "tools"));
      await write(game.workspacePath, { "src/game.ts": "two" });
      const after = await store.snapshot(game);
      // Afterwards folders take the names of the removed files. One holds a file that may not be read, the other a folder that may not be listed.
      const later = {
        "levels/secret.json": "{}",
        "tools/private/key.txt": "key",
      };
      await write(game.workspacePath, later);

      await locked(
        ["levels/secret.json", "tools/private"].map((name) =>
          path.join(game.workspacePath, name),
        ),
        async () => {
          for (const refused of [
            store.restore(game, before),
            store.undo(game, { before, after }),
            store.undo(
              game,
              { before, after },
              { conflicts: { overwrite: ["levels", "tools"] } },
            ),
          ]) {
            const error = await refused.catch((cause: unknown) => cause);
            expect(error).toBeInstanceOf(CheckpointConflictError);
            expect((error as CheckpointConflictError).conflicts).toEqual([
              "levels",
              "tools",
            ]);
            expect((error as CheckpointConflictError).blocked).toEqual([
              "levels",
              "tools",
            ]);
          }
          expect(
            await store.undo(game, { before, after }, { conflicts: "keep" }),
          ).toMatchObject({
            changed: ["src/game.ts"],
            conflicts: ["levels", "tools"],
          });
        },
      );
      expect(await contents(game.workspacePath)).toEqual({
        ...later,
        "src/game.ts": "one",
      });
    },
  );

  it.skipIf(
    !caseInsensitive ||
      process.platform === "win32" ||
      process.getuid?.() === 0,
  )(
    "does not put a file back where a folder whose name differs only in case cannot be read",
    async () => {
      const game = await project({
        Levels: "all levels in one file",
        Tools: "all tools in one file",
        "src/game.ts": "one",
      });
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      await rm(path.join(game.workspacePath, "Levels"));
      await rm(path.join(game.workspacePath, "Tools"));
      await write(game.workspacePath, { "src/game.ts": "two" });
      const after = await store.snapshot(game);
      // Afterwards folders take the names of the removed files in lower case. One holds a folder that may not be listed, the other may not be listed itself.
      const later = { "levels/private/key.txt": "key", "tools/key.txt": "key" };
      await write(game.workspacePath, later);

      await locked(
        ["levels/private", "tools"].map((name) =>
          path.join(game.workspacePath, name),
        ),
        async () => {
          for (const refused of [
            store.restore(game, before),
            store.undo(game, { before, after }),
            store.undo(
              game,
              { before, after },
              { conflicts: { overwrite: ["Levels", "Tools"] } },
            ),
          ]) {
            const error = await refused.catch((cause: unknown) => cause);
            expect(error).toBeInstanceOf(CheckpointConflictError);
            expect((error as CheckpointConflictError).conflicts).toEqual([
              "Levels",
              "Tools",
            ]);
            expect((error as CheckpointConflictError).blocked).toEqual([
              "Levels",
              "Tools",
            ]);
          }
          expect(
            await store.undo(game, { before, after }, { conflicts: "keep" }),
          ).toMatchObject({
            changed: ["src/game.ts"],
            conflicts: ["Levels", "Tools"],
          });
        },
      );
      expect(await contents(game.workspacePath)).toEqual({
        ...later,
        "src/game.ts": "one",
      });
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names a file as blocked when the folder it must come back into cannot be entered",
    async () => {
      const game = await project({
        "src/game.ts": "one",
        "listed/removed.txt": "one",
        "listed/edited.txt": "one",
      });
      const file = (name: string) => path.join(game.workspacePath, name);
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      await rm(file("listed/removed.txt"));
      await write(game.workspacePath, {
        "src/game.ts": "two",
        "listed/edited.txt": "two",
      });
      const after = await store.snapshot(game);
      // Afterwards the other file of the turn is removed as well, and the folder can still be listed but no longer entered.
      await rm(file("listed/edited.txt"));
      const gone = ["listed/edited.txt", "listed/removed.txt"];

      await chmod(file("listed"), 0o444);
      try {
        for (const refused of [
          store.restore(game, before),
          store.undo(game, { before, after }),
          store.undo(
            game,
            { before, after },
            { conflicts: { overwrite: gone } },
          ),
        ]) {
          const error = await refused.catch((cause: unknown) => cause);
          expect(error).toBeInstanceOf(CheckpointConflictError);
          expect((error as CheckpointConflictError).conflicts).toEqual(gone);
          expect((error as CheckpointConflictError).blocked).toEqual(gone);
        }
        expect(
          await store.undo(game, { before, after }, { conflicts: "keep" }),
        ).toMatchObject({ changed: ["src/game.ts"], conflicts: gone });
      } finally {
        await chmod(file("listed"), 0o755);
      }
      expect(await contents(game.workspacePath)).toEqual({
        "src/game.ts": "one",
      });
    },
  );

  it("does not clear away a folder that the snapshot after a turn could not read, also when it is empty by now", async () => {
    const game = await project({
      tools: "all tools in one file",
      "src/game.ts": "one",
    });
    const file = (name: string) => path.join(game.workspacePath, name);
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await rm(file("tools"));
    await write(game.workspacePath, {
      "tools/private/key.txt": "key",
      "src/game.ts": "two",
    });
    interception.before = async (operation, target) => {
      if (operation === "lstat" && target === file("tools/private"))
        throw Object.assign(new Error("resource busy or locked"), {
          code: "EBUSY",
        });
    };
    const after = await store.snapshot(game);
    interception.before = undefined;
    expect(await unreadable(game, after)).toEqual(["tools/private"]);
    // Empty folders are not worth keeping otherwise. But nothing tells that this one is the turn's.
    await rm(file("tools/private/key.txt"));

    const refused = await store
      .undo(game, { before, after })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(CheckpointConflictError);
    expect((refused as CheckpointConflictError).blocked).toEqual(["tools"]);
    expect(
      await store.undo(game, { before, after }, { conflicts: "keep" }),
    ).toMatchObject({ changed: ["src/game.ts"], conflicts: ["tools"] });
    expect(await readdir(file("tools"))).toEqual(["private"]);
  });

  it("names a file that cannot be looked at again after it was read", async () => {
    const game = await project({ "src/game.ts": "one", "save.db": "data" });
    const file = path.join(game.workspacePath, "save.db");
    let looks = 0;
    interception.before = async (operation, target) => {
      if (operation !== "lstat" || target !== file) return;
      looks += 1;
      // The second look is the one that tells whether the file held still while it was read.
      if (looks === 2)
        throw Object.assign(new Error("resource busy or locked"), {
          code: "EBUSY",
        });
    };
    const store = new CheckpointStore();
    const commit = await store.snapshot(game);
    expect(await unreadable(game, commit)).toEqual(["save.db"]);
    expect(await store.read(game, commit, "save.db")).toBeUndefined();
  });

  it("names a file that does not hold still and cannot be copied either", async () => {
    const game = await project({ "src/game.ts": "one" });
    const file = path.join(game.workspacePath, "pack.bin");
    await writeFile(file, randomBytes(5 * 1024 * 1024));
    // The file looks a byte longer than it is, as one that is being written can, so every read of it comes up short.
    const stats = await lstat(file);
    interception.frozen.set(
      file,
      Object.assign(stats, { size: stats.size + 1 }),
    );
    interception.before = async (operation, target) => {
      if (operation === "copyFile" && target === file)
        throw Object.assign(new Error("resource busy or locked"), {
          code: "EBUSY",
        });
    };
    // On a file system that cannot clone the file, it is copied.
    const store = new CheckpointStore({ clone: async () => false });
    const commit = await store.snapshot(game);
    expect(await unreadable(game, commit)).toEqual(["pack.bin"]);
    expect(await store.read(game, commit, "pack.bin")).toBeUndefined();
    expect(
      [
        ...(await readdir(await historyDirectory(game))),
        ...(await readdir(path.join(storeDirectory(game), "tmp"))),
      ].filter((name) => name.startsWith("tmp_")),
    ).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "does not take an excluded file for one it removes when both are the same file",
    async () => {
      const game = await project({ levels: "a file" });
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      await rm(path.join(game.workspacePath, "levels"));
      await write(game.workspacePath, { "levels/one.json": "{}" });
      const after = await store.snapshot(game);
      await mkdir(path.join(game.workspacePath, "levels/node_modules"));
      await link(
        path.join(game.workspacePath, "levels/one.json"),
        path.join(game.workspacePath, "levels/node_modules/one.json"),
      );
      const current = {
        "levels/one.json": "{}",
        "levels/node_modules/one.json": "{}",
      };

      const refused = await store
        .undo(game, { before, after })
        .catch((error: unknown) => error);
      expect((refused as CheckpointConflictError).conflicts).toEqual([
        "levels",
      ]);
      expect(await contents(game.workspacePath)).toEqual(current);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not take a file that a snapshot could not read for one it removes when both are the same file",
    async () => {
      const game = await project({ levels: "a file" });
      const file = (name: string) => path.join(game.workspacePath, name);
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      await rm(file("levels"));
      await write(game.workspacePath, { "levels/one.json": "{}" });
      await link(file("levels/one.json"), file("levels/held.db"));
      interception.before = async (operation, target) => {
        if (operation === "lstat" && target === file("levels/held.db"))
          throw Object.assign(new Error("operation not permitted"), {
            code: "EPERM",
          });
      };
      const after = await store.snapshot(game);
      interception.before = undefined;
      expect(await unreadable(game, after)).toEqual(["levels/held.db"]);
      const current = { "levels/one.json": "{}", "levels/held.db": "{}" };

      const refused = await store
        .undo(game, { before, after })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(CheckpointConflictError);
      expect((refused as CheckpointConflictError).conflicts).toEqual([
        "levels",
      ]);
      expect(await contents(game.workspacePath)).toEqual(current);
      // The two names are still one file.
      expect((await lstat(file("levels/one.json"))).ino).toBe(
        (await lstat(file("levels/held.db"))).ino,
      );
      expect(
        await store.undo(game, { before, after }, { conflicts: "keep" }),
      ).toMatchObject({ changed: ["levels/one.json"], conflicts: ["levels"] });
      expect(await contents(game.workspacePath)).toEqual({
        "levels/held.db": "{}",
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a symbolic link whose target is not text",
    async () => {
      const game = await project({ "src/game.ts": "one" });
      const target = Buffer.from([0x62, 0x61, 0x64, 0xff, 0xfe, 0x2f, 0x78]);
      const entry = path.join(game.workspacePath, "entry");
      await symlink(target, entry);
      const store = new CheckpointStore();
      const before = await store.snapshot(game);
      await rm(entry);
      await store.restore(game, before);
      expect(
        (await readlink(entry, { encoding: "buffer" })).equals(target),
      ).toBe(true);
      expect(
        await store.diff(game, before, await store.snapshot(game)),
      ).toEqual([]);
    },
  );

  it.each([
    ["clones", undefined],
    ["copies", async () => false],
  ] as const)(
    "%s a large file only while it is the file it was told of, and leaves nothing behind otherwise",
    async (_, clone) => {
      const game = await project({});
      const file = path.join(game.workspacePath, "pack.bin");
      const content = randomBytes(5 * 1024 * 1024 + 1);
      await writeFile(file, content);
      const store = new ContentStore(storeDirectory(game), clone);
      store.check(true);
      const objects = store.writer();
      const stats = await lstat(file);
      expect(await objects.writeFile(file, stats)).toBe(
        createHash("sha1")
          .update(`blob ${content.length}\0`)
          .update(content)
          .digest("hex"),
      );
      // A file that is not the size it was seen to have changed since.
      for (const size of [stats.size - 1, stats.size + 1])
        await expect(
          objects.writeFile(file, Object.assign(Object.create(stats), { size })),
        ).rejects.toBeInstanceOf(FileChangedError);
      objects.end();
      expect(
        (await readdir(storeDirectory(game), { recursive: true })).filter((name) =>
          path.basename(name).startsWith("tmp_"),
        ),
      ).toEqual([]);
    },
  );
  it.each([
    ["clones", undefined],
    ["copies", async () => false],
  ] as const)(
    "%s a large file: a clone as it is, sharing its room; a copy compressed when that pays; and restores it",
    async (_, clone) => {
      const size = 6 * 1024 * 1024 + 3;
      const text = Buffer.alloc(size, "a level of the game\n");
      const media = randomBytes(size);
      const game = await project({});
      await writeFile(path.join(game.workspacePath, "level.txt"), text);
      await writeFile(path.join(game.workspacePath, "music.bin"), media);
      const store = new CheckpointStore({ clone });
      const before = await store.snapshot(game);
      const id = (content: Buffer) =>
        createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
      // Where the file system cannot clone, the default clones nothing either.
      const cloned = storedObject(game, id(text))!.shared;
      if (clone) expect(cloned).toBe(false);
      if (cloned) {
        // A clone takes no room of its own: compressing it would take room.
        expect(blobFile(game, id(text))).not.toMatch(/\.zst$/);
        expect(storedObject(game, id(media))!.shared).toBe(true);
      } else {
        expect(blobFile(game, id(text))).toMatch(/\.zst$/);
        expect((await lstat(blobFile(game, id(text)))).size).toBeLessThan(size / 10);
        expect(blobFile(game, id(media))).not.toMatch(/\.zst$/);
      }
      await rm(path.join(game.workspacePath, "level.txt"));
      await rm(path.join(game.workspacePath, "music.bin"));
      await store.restore(game, before);
      expect((await readFile(path.join(game.workspacePath, "level.txt"))).equals(text)).toBe(true);
      expect((await readFile(path.join(game.workspacePath, "music.bin"))).equals(media)).toBe(true);
      expect((await storeObjects(game).readBlobLimited(id(text), size)).equals(text)).toBe(true);
      if (cloned) return;
      // A frame whose recorded size is not the content's is found out.
      const packed = await readFile(blobFile(game, id(text)));
      packed.writeUInt32LE(size - 1, 6);
      await writeFile(blobFile(game, id(text)), packed);
      await expect(
        new ContentStore(storeDirectory(game)).writeBlobTo(
          id(text),
          path.join(game.workspacePath, "copy.txt"),
        ),
      ).rejects.toBeInstanceOf(DamagedObjectError);
    },
  );
});

  it("records the size of compressed content in its frame, and reads a frame that does not say it", async () => {
    const content = Buffer.alloc(3000, "a line of dialogue\n");
    const game = await project({ "script.txt": content.toString() });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    const oid = createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
    expect(storedObject(game, oid)).toMatchObject({ place: Place.Inline, packed: true });
    // The frame header's descriptor says the size is there: Node leaves it out unless told the size.
    const descriptor = new StoreIndex(storeDirectory(game)).data(oid)!.data![4]!;
    expect(descriptor >> 6 !== 0 || ((descriptor >> 5) & 1) === 1).toBe(true);
    await damageObject(
      game,
      oid,
      zstdCompressSync(content, { params: { [zlibConstants.ZSTD_c_contentSizeFlag]: 0 } }),
    );
    await rm(path.join(game.workspacePath, "script.txt"));
    await new CheckpointStore().restore(game, before);
    expect(await readFile(path.join(game.workspacePath, "script.txt"))).toEqual(content);
    expect((await storeObjects(game).readBlobLimited(oid, content.length)).equals(content)).toBe(true);
  });

describe("Reapply plans", () => {
  it("restores added, deleted, binary, permissions and file-folder changes from the pre-undo snapshot", async () => {
    const game = await project({
      removed: "old",
      shape: "file",
      "script.sh": "before",
    });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await rm(path.join(game.workspacePath, "removed"));
    await rm(path.join(game.workspacePath, "shape"));
    await write(game.workspacePath, {
      "shape/child": "child",
      "script.sh": "after",
    });
    await writeFile(
      path.join(game.workspacePath, "binary.bin"),
      Buffer.from([0, 255, 1]),
    );
    if (process.platform !== "win32")
      await chmod(path.join(game.workspacePath, "script.sh"), 0o755);
    const after = await store.snapshot(game);
    const undone = await store.undo(game, { before, after });
    const reapply = Object.fromEntries(
      undone.changed.map((file) => [file, undone.previous]),
    );
    await store.undo(game, { before, after }, { reapply });
    expect(await contents(game.workspacePath)).toMatchObject({
      "shape/child": "child",
      "script.sh": "after",
    });
    await expect(
      readFile(path.join(game.workspacePath, "removed")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(game.workspacePath, "binary.bin"))).toEqual(
      Buffer.from([0, 255, 1]),
    );
    if (process.platform !== "win32")
      expect(
        (await lstat(path.join(game.workspacePath, "script.sh"))).mode & 0o111,
      ).toBe(0o111);
    expect(await store.diff(game, after, await store.snapshot(game))).toEqual(
      [],
    );
  });

  it("rolls back the whole Reapply when writing a later snapshot group fails", async () => {
    const game = await project({ "a.txt": "before a", "b.txt": "before b" });
    const store = new CheckpointStore();
    const before = await store.snapshot(game);
    await write(game.workspacePath, { "a.txt": "after a", "b.txt": "after b" });
    const after = await store.snapshot(game);
    await write(game.workspacePath, { "b.txt": "later b" });
    const first = await store.undo(
      game,
      { before, after },
      { conflicts: "keep" },
    );
    const rest = await store.undo(
      game,
      { before, after },
      { conflicts: { overwrite: ["b.txt"] } },
    );
    let failed = false;
    interception.before = async (operation, target) => {
      if (
        !failed &&
        operation === "rename" &&
        target === path.join(game.workspacePath, "b.txt")
      ) {
        failed = true;
        throw new Error("disk failure during Reapply");
      }
    };
    await expect(
      store.undo(
        game,
        { before, after },
        { reapply: { "a.txt": first.previous, "b.txt": rest.previous } },
      ),
    ).rejects.toThrow("disk failure during Reapply");
    interception.before = undefined;
    expect(failed).toBe(true);
    expect(await contents(game.workspacePath)).toEqual({
      "a.txt": "before a",
      "b.txt": "before b",
    });
    expect(await store.unfinished(game)).toBeUndefined();
    await store.undo(
      game,
      { before, after },
      { reapply: { "a.txt": first.previous, "b.txt": rest.previous } },
    );
    expect(await contents(game.workspacePath)).toEqual({
      "a.txt": "after a",
      "b.txt": "later b",
    });
  });
});

describe("pruning", () => {
  const DAY = 24 * 60 * 60 * 1000;

  /** The ids of every object the store holds. */
  async function objects(game: {
    workspacePath: string;
    storagePath: string;
  }): Promise<string[]> {
    return await storedObjects(game);
  }

  /** Lets the store see everything it holds as written more than a day ago. */
  function later(): void {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * DAY });
  }

  async function text(
    store: CheckpointStore,
    game: { workspacePath: string; storagePath: string },
    commit: string,
    file: string,
  ): Promise<string> {
    return Buffer.from((await store.read(game, commit, file))!).toString();
  }

  it("shares an in-flight prune and protects snapshots issued while it waits", async () => {
    const game = await project({ "level.bin": "one" });
    const store = new CheckpointStore();
    const first = await store.snapshot(game);
    later();
    let release!: (roots: string[]) => void;
    const ready = new Promise<string[]>((resolve) => {
      release = resolve;
    });
    const references = vi.fn(() => ready);
    const pruning = store.prune(game, references);
    await vi.waitFor(() => expect(references).toHaveBeenCalledOnce());
    const concurrent = store.prune(game, references);
    try {
      expect(await store.snapshot(game)).toBe(first);
      await write(game.workspacePath, { "level.bin": "two" });
      await store.snapshot(game);
    } finally {
      release([]);
    }
    expect(await Promise.all([pruning, concurrent])).toEqual([
      { removed: 0, bytes: 0 },
      { removed: 0, bytes: 0 },
    ]);
    expect(references).toHaveBeenCalledOnce();
    expect(await text(store, game, first, "level.bin")).toBe("one");
  });

  it("can retry a prune whose reference scan failed", async () => {
    const game = await project({ "level.bin": "one" });
    const store = new CheckpointStore();
    await store.snapshot(game);
    const references = vi
      .fn()
      .mockRejectedValueOnce(new Error("Read failed"))
      .mockResolvedValue([]);
    await expect(store.prune(game, references)).rejects.toThrow("Read failed");
    expect(await store.prune(game, references)).toEqual({
      removed: 0,
      bytes: 0,
    });
    expect(references).toHaveBeenCalledTimes(2);
  });

  it("removes what no named snapshot needs and keeps what one does", async () => {
    const game = await project({ "level.bin": "one", "game.ts": "same" });
    const store = new CheckpointStore();
    const first = await store.snapshot(game);
    await write(game.workspacePath, { "level.bin": "two" });
    const second = await store.snapshot(game);
    await write(game.workspacePath, { "level.bin": "three" });
    const newest = await store.snapshot(game);
    const held = await objects(game);

    later();
    const result = await store.prune(game, async () => [first]);
    // The second snapshot's commit, its tree and the file only it held.
    expect(result?.removed).toBe(3);
    expect(result?.bytes).toBeGreaterThan(0);
    expect((await objects(game)).length).toBe(held.length - 3);
    expect(await text(store, game, first, "level.bin")).toBe("one");
    expect(await text(store, game, first, "game.ts")).toBe("same");
    // The newest snapshot is kept although nothing names it.
    expect(await text(store, game, newest, "level.bin")).toBe("three");
    await expect(store.read(game, second, "level.bin")).rejects.toThrow();

    await store.restore(game, first);
    expect(await contents(game.workspacePath)).toEqual({
      "level.bin": "one",
      "game.ts": "same",
    });
  });

  it("keeps everything written in the last day, with all it needs", async () => {
    const game = await project({ "level.bin": "one" });
    const store = new CheckpointStore();
    const first = await store.snapshot(game);
    await write(game.workspacePath, { "level.bin": "two" });
    await store.snapshot(game);
    const old = new Set(await objects(game));
    await write(game.workspacePath, { "level.bin": "one" });
    // This snapshot is written last, and its file is the one of the old snapshot that nothing names.
    const recent = await store.snapshot(game);
    await write(game.workspacePath, { "level.bin": "three" });
    await store.snapshot(game);
    // File times cannot be set back, so what is written last is set ahead: the store sees it as written just now.
    const now = new Date(Date.now() + 2 * DAY);
    for (const oid of await objects(game))
      if (!old.has(oid)) await setWritten(game, oid, now.getTime());

    later();
    // The two old commits go, and the tree and the file only the second one held. The old tree and file that the
    // recent snapshot shares with the first stay, although nothing names the first.
    expect((await store.prune(game, async () => []))?.removed).toBe(4);
    await expect(store.read(game, first, "level.bin")).rejects.toThrow();
    expect(await text(store, game, recent, "level.bin")).toBe("one");
  });

  it("keeps a snapshot it hands out while it works, also one that nothing named before", async () => {
    const game = await project({ "level.bin": "one" });
    const store = new CheckpointStore();
    const first = await store.snapshot(game);
    later();
    let handed: string | undefined;
    const result = await store.prune(game, async () => {
      // Nothing changed, so this hands out the old snapshot again, and the next one moves on from it.
      handed = await store.snapshot(game);
      await write(game.workspacePath, { "level.bin": "two" });
      await store.snapshot(game);
      return [];
    });
    expect(handed).toBe(first);
    expect(result?.removed).toBe(0);
    expect(await text(store, game, first, "level.bin")).toBe("one");
  });

  it("removes nothing and notes nothing when the removal is not to happen", async () => {
    const game = await project({ "level.bin": "one" });
    const store = new CheckpointStore();
    await store.snapshot(game);
    await write(game.workspacePath, { "level.bin": "two" });
    await store.snapshot(game);
    await write(game.workspacePath, { "level.bin": "three" });
    await store.snapshot(game);
    const held = await objects(game);
    later();
    expect(
      await store.prune(game, async () => [], { proceed: () => false }),
    ).toBeUndefined();
    expect(await objects(game)).toEqual(held);
    expect(
      existsSync(path.join(await historyDirectory(game), "pruned.json")),
    ).toBe(false);
    expect(
      (await store.prune(game, async () => [], { proceed: () => true }))
        ?.removed,
    ).toBeGreaterThan(0);
  });

  it("keeps the snapshot an unfinished restore goes back to", async () => {
    const game = await project({ "level.bin": "one" });
    const store = new CheckpointStore();
    const first = await store.snapshot(game);
    await write(game.workspacePath, { "level.bin": "two" });
    await store.snapshot(game);
    await writeFile(
      path.join(await historyDirectory(game), "unfinished.json"),
      JSON.stringify({ previous: first }),
    );
    later();
    expect((await store.prune(game, async () => []))?.removed).toBe(0);
    expect(await text(store, game, first, "level.bin")).toBe("one");
  });

  it("passes over a named snapshot that is not there, and removes nothing when one cannot be read", async () => {
    const game = await project({ "level.bin": "one" });
    const store = new CheckpointStore();
    const first = await store.snapshot(game);
    await write(game.workspacePath, { "level.bin": "two" });
    const second = await store.snapshot(game);
    await write(game.workspacePath, { "level.bin": "three" });
    await store.snapshot(game);
    later();
    expect(
      (await store.prune(game, async () => ["0".repeat(40), first]))?.removed,
    ).toBe(3);

    const held = await objects(game);
    const tree = (await readCommit(storeObjects(game), first)).tree;
    await damageObject(game, tree, Buffer.from("damaged"));
    await expect(
      store.prune(game, async () => [first, second]),
    ).rejects.toThrow();
    expect(await objects(game)).toEqual(held);
  });

  it("prunes at most once in an interval, and makes no store for a project without one", async () => {
    const game = await project({ "level.bin": "one" });
    const store = new CheckpointStore();
    expect(await store.prune(game, async () => [])).toEqual({
      removed: 0,
      bytes: 0,
    });
    expect(existsSync(storeDirectory(game))).toBe(false);

    await store.snapshot(game);
    expect(
      await store.prune(game, async () => [], { interval: DAY }),
    ).toBeDefined();
    expect(
      await store.prune(game, async () => [], { interval: DAY }),
    ).toBeUndefined();
    later();
    expect(
      await store.prune(game, async () => [], { interval: DAY }),
    ).toBeDefined();
  });

  it("clears, at the user's request, all that the snapshots to keep do not need", async () => {
    const game = await project({ "level.bin": "one" });
    const store = new CheckpointStore();
    const first = await store.snapshot(game);
    await write(game.workspacePath, { "level.bin": "two" });
    const second = await store.snapshot(game);
    const old = new Set(await objects(game));
    later();
    const before = Date.now() - DAY;
    try {
      await write(game.workspacePath, { "level.bin": "three" });
      const newest = await store.snapshot(game);
      // File times cannot be set back, so what is written last is set ahead: the store sees it as written just now.
      const now = new Date(Date.now() + 1_000);
      for (const oid of await objects(game))
        if (!old.has(oid)) await setWritten(game, oid, now.getTime());
      // What the caller keeps whole: the snapshot of the time of the clear or later.
      const kept = async () => [newest];

      // What a clear would remove is known first, beside the size of the whole store.
      const usage = await store.usage(game, kept);
      expect(usage.removed).toBeGreaterThan(0);
      expect(usage.bytes).toBeGreaterThan(0);
      expect(usage.held).toBeGreaterThan(usage.bytes);
      expect((await store.usage(game)).held).toBe(usage.held);
      expect(await store.cleared(game)).toBeUndefined();

      const result = await store.clear(game, kept, { before });
      expect(result).toEqual({ removed: usage.removed, bytes: usage.bytes });
      // The older snapshots go, however they were named: their turns can no longer be undone.
      await expect(store.read(game, first, "level.bin")).rejects.toThrow();
      await expect(store.read(game, second, "level.bin")).rejects.toThrow();
      expect(await text(store, game, newest, "level.bin")).toBe("three");
      expect(await store.cleared(game)).toBe(before);
      const after = await store.usage(game, kept);
      expect(after).toMatchObject({ removed: 0, bytes: 0 });
      expect(after.held).toBe(usage.held - usage.bytes);

      // A clear for an earlier time finds nothing, and does not take the recorded time back.
      expect(await store.clear(game, kept, { before: before - DAY / 24 })).toEqual({ removed: 0, bytes: 0 });
      expect(await store.cleared(game)).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not remove objects when an existing clear record is invalid", async () => {
    const game = await project({ "level.bin": "one" });
    const store = new CheckpointStore();
    await store.snapshot(game);
    later();
    const before = Date.now() - DAY;
    const beforeObjects = await objects(game);
    await writeFile(
      path.join(await historyDirectory(game), "cleared.json"),
      "{broken",
    );
    await expect(
      store.clear(game, async () => [], { before }),
    ).rejects.toThrow("clear record is invalid or unsupported");
    expect(await objects(game)).toEqual(beforeObjects);
  });

  it("preserves the previous cutoff and commits when their replacement fails", async () => {
    const game = await project({ "level.bin": "one" });
    const store = new CheckpointStore();
    const first = await store.snapshot(game);
    await write(game.workspacePath, { "level.bin": "two" });
    const second = await store.snapshot(game);
    later();
    const cutoff = Date.now() - 3 * DAY;
    await store.clear(game, async () => [first, second], { before: cutoff });
    const commits = path.join(await historyDirectory(game), "commits");
    const previous = await readFile(commits, "utf8");
    const before = Date.now();
    interception.before = async (operation, target) => {
      if (operation === "rename" && target === commits)
        throw Object.assign(new Error("commit list busy"), { code: "EBUSY" });
    };
    await expect(store.clear(game, async () => [], { before })).rejects.toThrow("commit list busy");
    const reopened = new CheckpointStore();
    expect(await reopened.cleared(game)).toBe(cutoff);
    expect(await readFile(commits, "utf8")).toBe(previous);
    expect(await text(reopened, game, first, "level.bin")).toBe("one");
    interception.before = undefined;
    await reopened.clear(game, async () => [], { before });
    await reopened.prune(game, async () => []);
    expect(await reopened.cleared(game)).toBe(before);
    expect(await reopened.held(game, first)).toBe(false);
  });

  // A folder without write permission stands in for a file another program holds open, as a virus scanner does on Windows.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "records a clear before removing, and leaves a file it cannot remove for a later pass",
    async () => {
      const game = await project({});
      // Large and random, so that each version is a file of its own, which a delta would not replace.
      const level = path.join(game.workspacePath, "level.bin");
      const content = randomBytes(INLINE_MAX_BYTES + 1);
      await writeFile(level, content);
      const store = new CheckpointStore();
      await store.snapshot(game);
      await writeFile(level, randomBytes(INLINE_MAX_BYTES + 1));
      const newest = await store.snapshot(game);
      await store.settled(game);
      const first = createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
      const all = await objects(game);
      later();
      const before = Date.now() - DAY;
      // The folder of the first version's file cannot be written to, so the file cannot be removed.
      const held = path.dirname(blobFile(game, first));
      await chmod(held, 0o555);
      try {
        const result = await store.clear(game, async () => [newest], { before });
        expect(result!.removed).toBeGreaterThan(0);
        expect(await store.cleared(game)).toBe(before);
        expect(await objects(game)).toContain(first);
        expect(all.length).toBeGreaterThan(result!.removed);
        await chmod(held, 0o755);
        // Once it can be removed, the next clear takes it.
        expect((await store.clear(game, async () => [newest], { before }))!.removed).toBeGreaterThan(0);
        expect(await objects(game)).not.toContain(first);
      } finally {
        // The second clear may have removed the folder with its last file.
        await chmod(held, 0o755).catch(() => {});
        vi.useRealTimers();
      }
    },
  );

  it("clears away what an object write that was cut off left behind long ago", async () => {
    const game = await project({ "level.bin": "one" });
    const store = new CheckpointStore();
    await store.snapshot(game);
    const folder = path.join(storeDirectory(game), "files", "ab");
    await mkdir(folder, { recursive: true });
    const existing = await readdir(folder);
    await writeFile(path.join(folder, "tmp_obj_left"), "partial");
    const published = "a".repeat(38);
    await writeFile(path.join(folder, published), "published object with missing metadata");
    await writeFile(path.join(folder, "README"), "not an object");
    later();
    await store.usage(game, async () => []);
    expect(existsSync(path.join(folder, "tmp_obj_left"))).toBe(true);
    await store.prune(game, async () => []);
    expect((await readdir(folder)).sort()).toEqual(
      [...existing, "README", published].sort(),
    );
  });
});

describe("plugin writes", () => {
  const setup = async (busy = false) => {
    const game = {
      ...(await project({ "level.txt": "one" })),
      id: "plugin-writes",
    } as unknown as ProjectState;
    const store = new CheckpointStore();
    const writes = new ProjectWrites();
    const announced: string[][] = [];
    const plugins = new PluginWrites({
      writes,
      checkpoints: store,
      snapshot: (target) => store.snapshot(target),
      busy: () => busy,
      announce: (_project, _version, changed) => announced.push(changed),
    });
    return { game, store, writes, plugins, announced };
  };

  it("records a command's writes as one change that can be undone on its own", async () => {
    const { game, plugins, writes, announced } = await setup();
    let held = false;
    const { result, change } = await plugins.run(
      game,
      { plugin: "acme/tiles", action: "command:tidy", title: "Tidy up" },
      async () => {
        held = writes.isMutating(game.id);
        await writeFile(path.join(game.workspacePath, "level.txt"), "two");
        return "tidied";
      },
    );
    expect(held).toBe(true);
    expect(result).toBe("tidied");
    expect(change).toMatchObject({ plugin: "acme/tiles", changed: ["level.txt"] });
    expect(announced).toEqual([["level.txt"]]);
    expect(await readWorkspaceNotice(game)).toContain('"Tidy up" changed');

    // Nothing changed: no entry.
    expect((await plugins.run(game, { plugin: "acme/tiles", action: "command:look", title: "Look" }, async () => 1)).change).toBeUndefined();
    expect((await plugins.history(game)).map((entry) => entry.id)).toEqual([change!.id]);
    expect([...(await plugins.snapshots(game))]).toEqual([change!.before, change!.after]);

    // Other files changed since are kept.
    await writeFile(path.join(game.workspacePath, "notes.txt"), "mine");
    expect(await plugins.undo(game, change!.id)).toMatchObject({ undone: true });
    expect(await readFile(path.join(game.workspacePath, "level.txt"), "utf8")).toBe("one");
    expect(await readFile(path.join(game.workspacePath, "notes.txt"), "utf8")).toBe("mine");
    await expect(plugins.undo(game, change!.id)).rejects.toThrow("already undone");
  });

  it("keeps a change made after a cleared time whole, though it began with an older snapshot", async () => {
    const { game, store, plugins } = await setup();
    const DAY = 24 * 60 * 60 * 1000;
    // The workspace was last snapshotted long before the change, which begins with that snapshot.
    const old = await store.snapshot(game);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3 * DAY });
    try {
      const { change } = await plugins.run(
        game,
        { plugin: "acme/tiles", action: "command:tidy", title: "Tidy up" },
        () => writeFile(path.join(game.workspacePath, "level.txt"), "two"),
      );
      expect(change!.before).toBe(old);
      const cutoff = Date.now() - DAY;
      expect([...(await plugins.snapshots(game, cutoff))]).toEqual([old, change!.after]);
      await store.clear(game, () => plugins.snapshots(game, cutoff), { before: cutoff });
      expect(Buffer.from((await store.read(game, old, "level.txt"))!).toString()).toBe("one");
      expect((await plugins.history(game))[0]?.cleared).toBeUndefined();

      // Cleared from a time after the change, it says so and can no longer be undone.
      vi.setSystemTime(Date.now() + 60 * 60 * 1000);
      const later = Date.now();
      expect([...(await plugins.snapshots(game, later))]).toEqual([]);
      await store.clear(game, () => plugins.snapshots(game, later), { before: later });
      expect((await plugins.history(game))[0]).toMatchObject({ id: change!.id, cleared: true });
      await expect(plugins.undo(game, change!.id)).rejects.toThrow("cleared");
      expect(await readFile(path.join(game.workspacePath, "level.txt"), "utf8")).toBe("two");
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses an undo over later edits and a command while the project is busy", async () => {
    const { game, plugins } = await setup();
    const { change } = await plugins.run(
      game,
      { plugin: "acme/tiles", action: "command:tidy", title: "Tidy up" },
      () => writeFile(path.join(game.workspacePath, "level.txt"), "two"),
    );
    await writeFile(path.join(game.workspacePath, "level.txt"), "three");
    await expect(plugins.undo(game, change!.id)).rejects.toBeInstanceOf(
      CheckpointConflictError,
    );
    expect(await readFile(path.join(game.workspacePath, "level.txt"), "utf8")).toBe("three");

    // A command that writes and then fails still leaves an undoable change.
    await expect(
      plugins.run(game, { plugin: "acme/tiles", action: "command:break", title: "Break" }, async () => {
        await writeFile(path.join(game.workspacePath, "broken.txt"), "half");
        throw new Error("crashed");
      }),
    ).rejects.toThrow("crashed");
    const [failed] = await plugins.history(game);
    expect(failed).toMatchObject({ failed: "crashed", changed: ["broken.txt"] });
    await plugins.undo(game, failed!.id);
    await expect(readFile(path.join(game.workspacePath, "broken.txt"))).rejects.toThrow();

    const busy = await setup(true);
    await expect(
      busy.plugins.run(busy.game, { plugin: "acme/tiles", action: "command:tidy", title: "Tidy up" }, async () => {}),
    ).rejects.toThrow("Wait for the agent");
  });

  it("keeps a change it couldn't record, and records it once it can", async () => {
    const game = { ...(await project({ "level.txt": "one" })), id: "plugin-writes-late" } as unknown as ProjectState;
    const store = new CheckpointStore();
    const writes = new ProjectWrites();
    let failSnapshots = 0;
    const plugins = new PluginWrites({
      writes,
      checkpoints: store,
      snapshot: (target) => {
        if (failSnapshots > 0 && --failSnapshots === 0) return Promise.reject(new Error(`ENOSPC, write '${game.workspacePath}'`));
        return store.snapshot(target);
      },
      busy: () => false,
      announce: () => {},
    });
    const level = path.join(game.workspacePath, "level.txt");
    const tidy = { plugin: "acme/tiles", action: "command:tidy", title: "Tidy up" };

    // The second snapshot fails: the change stays, and the error says so without naming a path.
    failSnapshots = 2;
    const failure = await plugins.run(game, tidy, () => writeFile(level, "two")).catch((error: unknown) => error as PluginChangeError);
    expect(failure).toBeInstanceOf(PluginChangeError);
    expect((failure as PluginChangeError).message).toContain("couldn't be recorded for Undo");
    expect((failure as PluginChangeError).message).not.toContain(game.workspacePath);
    expect(await readFile(level, "utf8")).toBe("two");

    // Its first snapshot is kept, and while it still can't be recorded the list says so.
    const note = JSON.parse(await readFile(path.join(game.storagePath ?? path.join(game.workspacePath, ".data"), "plugin-changes.json"), "utf8")) as { pending: { before: string } };
    expect([...(await plugins.snapshots(game))]).toEqual([note.pending.before]);
    failSnapshots = 1;
    expect(await plugins.history(game)).toMatchObject([{ title: "Tidy up", unrecorded: true, changed: [] }]);

    // Nor does another plugin write start, before anything changes.
    failSnapshots = 1;
    const ran = vi.fn();
    await expect(plugins.run(game, tidy, ran)).rejects.toThrow("earlier plugin change");
    expect(ran).not.toHaveBeenCalled();

    // Once it can, opening the list records it, marked late, and it can be undone.
    const [late, ...others] = await plugins.history(game);
    expect(others).toEqual([]);
    expect(late).toMatchObject({ title: "Tidy up", changed: ["level.txt"], late: true });
    expect(late!.unrecorded).toBeUndefined();
    expect(await readWorkspaceNotice(game)).toContain("recorded late");
    await plugins.undo(game, late!.id);
    expect(await readFile(level, "utf8")).toBe("one");

    // A command that fails keeps its own error, and the reason stays with the note.
    failSnapshots = 2;
    await expect(plugins.run(game, tidy, async () => {
      await writeFile(level, "half");
      throw new Error("crashed");
    })).rejects.toThrow("crashed");
    await plugins.settle(game);
    expect((await plugins.history(game))[0]).toMatchObject({ failed: "crashed", changed: ["level.txt"], late: true });

    // A write that changed nothing leaves no entry and no note.
    const count = (await plugins.history(game)).length;
    failSnapshots = 2;
    await plugins.run(game, tidy, async () => {}).catch(() => {});
    expect((await plugins.history(game)).length).toBe(count);

    // The app stopping partway leaves the note too; another run of the app records it. While one runs, it isn't listed.
    let during: unknown[] = [];
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    const again = new PluginWrites({ writes: new ProjectWrites(), checkpoints: store, snapshot: (target) => store.snapshot(target), busy: () => false, announce: () => {} });
    const running = plugins.run(game, tidy, async () => {
      await writeFile(level, "crash");
      during = await plugins.history(game);
      stop();
      await new Promise(() => {});
    });
    void running;
    await stopped;
    expect(during.length).toBe(count);
    const [recovered] = await again.history(game);
    expect(recovered).toMatchObject({ changed: ["level.txt"], late: true });
  });

  it("doesn't record a change twice when only the notice fails", async () => {
    const { game, plugins, announced } = await setup();
    // A folder with something in it, where the notice goes, can't be written over.
    const notice = path.join(game.storagePath!, "workspace-restore-notice.txt");
    await mkdir(path.join(notice, "blocked"), { recursive: true });
    const level = path.join(game.workspacePath, "level.txt");
    await expect(plugins.run(game, { plugin: "acme/tiles", action: "command:break", title: "Break" }, async () => {
      await writeFile(level, "two");
      throw new Error("crashed");
    })).rejects.toThrow("crashed");
    await plugins.settle(game);
    const entries = await plugins.history(game);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ failed: "crashed", changed: ["level.txt"] });
    expect(entries[0]!.late).toBeUndefined();
    expect(announced).toEqual([["level.txt"]]);
    await rm(notice, { recursive: true });
    // Without the command's error, the change is reported as made, not as left unrecorded.
    await mkdir(path.join(notice, "blocked"), { recursive: true });
    await expect(plugins.run(game, { plugin: "acme/tiles", action: "command:tidy", title: "Tidy" }, () => writeFile(level, "three"))).rejects.not.toBeInstanceOf(PluginChangeError);
    expect(await plugins.history(game)).toHaveLength(2);
  });

  it("announces a late change that would otherwise carry on through open editors", async () => {
    const game = { ...(await project({ "tuning.json": "{}" })), id: "plugin-writes-in-place" } as unknown as ProjectState;
    const store = new CheckpointStore();
    const writes = new ProjectWrites();
    const announced: string[][] = [];
    let fail = 0;
    const plugins = new PluginWrites({
      writes,
      checkpoints: store,
      snapshot: (target) => (fail > 0 && --fail === 0 ? Promise.reject(new Error("full")) : store.snapshot(target)),
      busy: () => false,
      announce: (_project, _version, changed) => announced.push(changed),
    });
    fail = 2;
    await plugins.run(game, { plugin: "ohmygame/tuning", action: "tuning:save", title: "Save", inPlace: true }, () => writeFile(path.join(game.workspacePath, "tuning.json"), '{"a":1}')).catch(() => {});
    await writeFile(path.join(game.workspacePath, "other.txt"), "theirs");
    const [late] = await plugins.history(game);
    expect(late).toMatchObject({ late: true, changed: ["other.txt", "tuning.json"] });
    expect(late!.inPlace).toBeUndefined();
    expect(announced).toEqual([["other.txt", "tuning.json"]]);
  });

  it("lets nothing else land in a change it can't record yet", async () => {
    const game = { ...(await project({ "level.txt": "one" })), id: "plugin-writes-held" } as unknown as ProjectState;
    const store = new CheckpointStore();
    let fail = 0;
    const plugins = new PluginWrites({
      writes: new ProjectWrites(),
      checkpoints: store,
      snapshot: (target) => (fail > 0 && --fail === 0 ? Promise.reject(new Error("full")) : store.snapshot(target)),
      busy: () => false,
      announce: () => {},
    });
    const level = path.join(game.workspacePath, "level.txt");
    const tidy = { plugin: "acme/tiles", action: "command:tidy", title: "Tidy up" };
    const { change } = await plugins.run(game, tidy, () => writeFile(level, "two"));
    fail = 2;
    await plugins.run(game, tidy, () => writeFile(level, "three")).catch(() => {});

    fail = 1;
    await expect(plugins.settle(game)).rejects.toThrow("earlier plugin change");
    fail = 1;
    await expect(plugins.undo(game, change!.id)).rejects.toThrow("earlier plugin change");
    expect(await readFile(level, "utf8")).toBe("three");

    // A history that can't be read has no note to act on, and doesn't stop a turn or a restore.
    await writeFile(path.join(game.storagePath ?? path.join(game.workspacePath, ".data"), "plugin-changes.json"), "{");
    await expect(plugins.settle(game)).resolves.toBeUndefined();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps a change's note while a file it may hold can't be read",
    async () => {
      const game = { ...(await project({ "level.txt": "one" })), id: "plugin-writes-locked" } as unknown as ProjectState;
      const store = new CheckpointStore();
      let fail = 0;
      const plugins = new PluginWrites({
        writes: new ProjectWrites(),
        checkpoints: store,
        snapshot: (target) => (fail > 0 && --fail === 0 ? Promise.reject(new Error("full")) : store.snapshot(target)),
        busy: () => false,
        announce: () => {},
      });
      const level = path.join(game.workspacePath, "level.txt");
      fail = 2;
      await plugins.run(game, { plugin: "acme/tiles", action: "command:tidy", title: "Tidy up" }, () => writeFile(level, "two")).catch(() => {});

      await chmod(level, 0o000);
      await expect(plugins.settle(game)).rejects.toThrow("earlier plugin change");
      expect(await plugins.history(game)).toMatchObject([{ title: "Tidy up", unrecorded: true }]);

      await chmod(level, 0o644);
      const [late] = await plugins.history(game);
      expect(late).toMatchObject({ changed: ["level.txt"], late: true });
      await plugins.undo(game, late!.id);
      expect(await readFile(level, "utf8")).toBe("one");
    },
  );

  it("changes nothing when it can't note a change first", async () => {
    const { game, plugins } = await setup();
    const storage = game.storagePath ?? path.join(game.workspacePath, ".data");
    await mkdir(path.dirname(storage), { recursive: true });
    await rm(storage, { recursive: true, force: true });
    await writeFile(storage, "not a folder");
    const ran = vi.fn();
    await expect(plugins.run(game, { plugin: "acme/tiles", action: "command:tidy", title: "Tidy up" }, ran)).rejects.toThrow();
    expect(ran).not.toHaveBeenCalled();
  });
});

describe("the store projects share", () => {
  const DAY = 24 * 60 * 60 * 1000;

  /** An app's data folder with these projects in it, each with these files. */
  async function data(...projects: Array<Record<string, string>>) {
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-checkpoint-data-"));
    roots.push(directory);
    const games = [];
    for (const [index, files] of projects.entries()) {
      const storagePath = path.join(directory, "projects", `project-${index}`);
      const workspacePath = path.join(storagePath, "workspace");
      await mkdir(workspacePath, { recursive: true });
      await write(workspacePath, files);
      games.push({ workspacePath, storagePath });
    }
    return { directory, games };
  }

  /** The ids of the files' contents a store holds. */
  async function blobs(store: string): Promise<string[]> {
    if (!existsSync(path.join(store, INDEX_FILE))) return [];
    return new StoreIndex(store)
      .all()
      .filter((row) => row.type === "blob")
      .map((row) => row.oid)
      .sort();
  }

  /** Lets the store see everything it holds as written more than a day ago. */
  function later(): void {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * DAY });
  }

  it("does not initialize retention while an existing projects directory is unreadable", async () => {
    const { directory } = await data({ "level.txt": "existing" });
    const projects = path.join(directory, "projects");
    const settings = new FileHistorySettingsStore(directory);
    interception.before = async (operation, target) => {
      if (operation === "readdir" && target === projects)
        throw Object.assign(new Error("projects unavailable"), { code: "EACCES" });
    };
    await expect(settings.settle()).rejects.toThrow("projects unavailable");
    expect((await settings.get()).autoClearDays).toBe(0);
    expect(existsSync(path.join(directory, "file-history-settings.json"))).toBe(false);
    interception.before = undefined;
    const reopened = new FileHistorySettingsStore(directory);
    await reopened.settle();
    expect((await reopened.get()).autoClearDays).toBe(0);
  });

  it("keeps the projects of the app's data in one store, and content they share once", async () => {
    const shared = randomBytes(64 * 1024).toString("base64");
    const { directory, games } = await data(
      { "art.txt": shared, "a.ts": "one" },
      { "art.txt": shared, "b.ts": "two" },
    );
    const [a, b] = games as [(typeof games)[0], (typeof games)[0]];
    const store = new CheckpointStore({ dataDirectory: directory });
    await store.snapshot(a);
    await store.snapshot(b);
    const [first, second] = [(await store.location(a))!, (await store.location(b))!];
    expect(first.store).toBe(path.join(directory, "checkpoint-store"));
    expect(second.store).toBe(first.store);
    expect(second.history).not.toBe(first.history);
    // The shared file, and the two that differ.
    expect(await blobs(first.store)).toHaveLength(3);
    expect((await readdir(a.storagePath)).sort()).toEqual(["checkpoint-store.json", "workspace"]);
  });

  describe("on another volume", () => {
    /** A folder that stands for the root of another volume, which the store is told the workspaces are on. */
    async function volume() {
      const root = await mkdtemp(path.join(tmpdir(), "ohmygame-checkpoint-volume-"));
      roots.push(root);
      return root;
    }
    // A clone that works, whatever the file system of the test.
    const cloning = async (source: string, target: string) => {
      await copyFile(source, target);
      return true;
    };

    it("keeps the history there when files can be cloned there, one store for the projects on it", async () => {
      const { directory, games } = await data({ "level.txt": "one" }, { "level.txt": "two" });
      const [a, b] = games as [(typeof games)[0], (typeof games)[0]];
      const root = await volume();
      const store = new CheckpointStore({ dataDirectory: directory, clone: cloning, volume: async () => root });
      const first = await store.snapshot(a);
      await store.snapshot(b);
      const installation = JSON.parse(await readFile(path.join(directory, "checkpoint-store", "store.json"), "utf8")).installation;
      const expected = path.join(root, ".ohmygame-checkpoints", installation);
      expect((await store.location(a))!.store).toBe(expected);
      expect((await store.location(b))!.store).toBe(expected);
      // What checked that the volume can clone is gone.
      expect(await readdir(path.join(root, ".ohmygame-checkpoints"))).toEqual([installation]);
      expect(Buffer.from((await store.read(a, first, "level.txt"))!).toString()).toBe("one");
    });

    it("keeps the history in the app's data, and never in the workspace, when the volume cannot clone", async () => {
      const { directory, games } = await data({ "level.txt": "one" });
      const [game] = games as [(typeof games)[0]];
      const root = await volume();
      const store = new CheckpointStore({ dataDirectory: directory, clone: async () => false, volume: async () => root });
      await store.snapshot(game);
      expect((await store.location(game))!.store).toBe(path.join(directory, "checkpoint-store"));
      // The folder it made to find that out is taken away again, and nothing is left in the workspace.
      expect(await readdir(root)).toEqual([]);
      expect(existsSync(path.join(game.workspacePath, ".ohmygame"))).toBe(false);
    });

    it("makes the folder of the volume's stores again when it was removed while the volume is attached", async () => {
      const { directory, games } = await data({ "level.txt": "one" });
      const [game] = games as [(typeof games)[0]];
      const root = await volume();
      const options = { dataDirectory: directory, clone: cloning, volume: async () => root };
      const store = new CheckpointStore(options);
      await store.snapshot(game);
      const { store: where } = (await store.location(game))!;
      // As a cleaning tool, or the user tidying hidden folders, would.
      await rm(path.join(root, ".ohmygame-checkpoints"), { recursive: true });
      await write(game.workspacePath, { "level.txt": "two" });
      const after = await store.snapshot(game);
      const reopened = new CheckpointStore(options);
      expect((await reopened.location(game))?.store).toBe(where);
      expect(Buffer.from((await reopened.read(game, after, "level.txt"))!).toString()).toBe("two");
    });

    it("leaves a folder of that name that was there already as it was", async () => {
      const { directory, games } = await data({ "level.txt": "one" });
      const [game] = games as [(typeof games)[0]];
      const root = await volume();
      await mkdir(path.join(root, ".ohmygame-checkpoints"));
      await writeFile(path.join(root, ".ohmygame-checkpoints", "other.txt"), "another installation's");
      const store = new CheckpointStore({ dataDirectory: directory, clone: async () => false, volume: async () => root });
      await store.snapshot(game);
      expect((await store.location(game))!.store).toBe(path.join(directory, "checkpoint-store"));
      expect(await readdir(path.join(root, ".ohmygame-checkpoints"))).toEqual(["other.txt"]);
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "keeps the history in the app's data when the volume's root cannot be written",
      async () => {
        const { directory, games } = await data({ "level.txt": "one" });
        const [game] = games as [(typeof games)[0]];
        const root = await volume();
        await chmod(root, 0o555);
        try {
          const store = new CheckpointStore({ dataDirectory: directory, clone: cloning, volume: async () => root });
          await store.snapshot(game);
          expect((await store.location(game))!.store).toBe(path.join(directory, "checkpoint-store"));
          expect(existsSync(path.join(game.workspacePath, ".ohmygame"))).toBe(false);
        } finally {
          await chmod(root, 0o755);
        }
      },
    );
  });

  it("never lets one project's prune take the temporary clone another one's snapshot is reading", async () => {
    const big = randomBytes(INLINE_MAX_BYTES + 1);
    const { directory, games } = await data({ "level.txt": "one" }, {});
    const [a, b] = games as [(typeof games)[0], (typeof games)[0]];
    const art = path.join(a.workspacePath, "art.bin");
    await writeFile(art, big);
    // A file the workspace has held for two days, whose clone looks as old: on Windows a clone keeps even its change time.
    const old = new Date(Date.now() - 2 * DAY);
    await utimes(art, old, old);
    let clones = 0;
    let reached!: () => void;
    let release!: () => void;
    const cloning = {
      waiting: new Promise<void>((resolve) => (reached = resolve)),
      released: new Promise<void>((resolve) => (release = resolve)),
    };
    const store = new CheckpointStore({
      dataDirectory: directory,
      // A clone takes the times of the file it was made from, which may be old: here, two days.
      clone: async (source, target) => {
        clones += 1;
        await copyFile(source, target);
        const copied = await lstat(target);
        const times: Record<PropertyKey, unknown> = {
          mtime: old, mtimeMs: (await lstat(source)).mtimeMs, ctime: old, ctimeMs: old.getTime(),
        };
        interception.frozen.set(
          target,
          new Proxy(copied, {
            get: (stats, key) => {
              if (key in times) return times[key];
              const value = Reflect.get(stats, key, stats);
              return typeof value === "function" ? value.bind(stats) : value;
            },
          }),
        );
        reached();
        await cloning.released;
        return true;
      },
    });
    await store.snapshot(b);
    const snapshot = store.snapshot(a);
    await cloning.waiting;
    await store.prune(b, async () => [], { interval: 0 });
    release();
    const taken = await snapshot;
    interception.frozen.clear();
    expect(Buffer.from((await store.read(a, taken, "art.bin"))!).equals(big)).toBe(true);
    // The clone it was reading was left to it, so it was read once.
    expect(clones).toBe(1);
  });

  it("never lets one project's restore or clear take what another one needs", async () => {
    const { directory, games } = await data({ "level.txt": "one" }, { "level.txt": "one" });
    const [a, b] = games as [(typeof games)[0], (typeof games)[0]];
    const store = new CheckpointStore({ dataDirectory: directory });
    const firstA = await store.snapshot(a);
    const firstB = await store.snapshot(b);
    await write(a.workspacePath, { "level.txt": "two" });
    await store.snapshot(a);

    // Putting one project back changes its workspace alone; the content it shares stays as it is.
    await store.restore(a, firstA);
    expect(await contents(a.workspacePath)).toEqual({ "level.txt": "one" });
    await write(a.workspacePath, { "level.txt": "changed in place" });
    expect(await contents(b.workspacePath)).toEqual({ "level.txt": "one" });
    expect(Buffer.from((await store.read(b, firstB, "level.txt"))!).toString()).toBe("one");
    await store.snapshot(a);

    // Clearing all of one project's history keeps what the other one's snapshots need, which here is its first.
    later();
    const cleared = await store.clear(a, async () => [], { before: Date.now() });
    expect(cleared!.removed).toBeGreaterThan(0);
    expect(Buffer.from((await store.read(b, firstB, "level.txt"))!).toString()).toBe("one");
    await write(b.workspacePath, { "level.txt": "three" });
    await store.restore(b, firstB);
    expect(await contents(b.workspacePath)).toEqual({ "level.txt": "one" });
  });

  it("keeps what a snapshot under way has found while a collection removes the rest", async () => {
    const game = await project({});
    const objects = new ContentStore(storeDirectory(game));
    objects.check(true);
    const writer = objects.writer();
    const named = await writer.write("blob", Buffer.from("named before"));
    const loose = await writer.write("blob", Buffer.from("named by nobody"));
    writer.end();
    const snapshot = objects.writer();
    expect(await snapshot.has(named, "blob")).toBe(true);
    const during = objects.writer();
    const removed = await objects.collect(async (collection) => {
      // Found while the collection runs, by a snapshot that started after it.
      expect(await during.has(loose, "blob")).toBe(true);
      return [
        await collection.remove(named),
        await collection.remove(loose),
      ];
    });
    snapshot.end();
    during.end();
    expect(removed).toEqual([false, false]);
    expect(await objects.has(named, "blob")).toBe(true);
    // Once nothing under way names it, it goes.
    expect(await objects.collect((collection) => collection.remove(loose))).toBe(true);
    expect(await objects.has(loose, "blob")).toBe(false);
  });

  it("dates content it clones now, so that a collection takes it for new", async () => {
    const game = await project({});
    const file = path.join(game.workspacePath, "pack.bin");
    await writeFile(file, randomBytes(5 * 1024 * 1024));
    await utimes(file, new Date(2020, 0, 1), new Date(2020, 0, 1));
    const started = Date.now();
    const store = new CheckpointStore();
    const commit = await store.snapshot(game);
    const tree = await readCommit(storeObjects(game), commit);
    const [entry] = await readTree(storeObjects(game), tree.tree);
    expect((await lstat(blobFile(game, entry!.oid))).mtimeMs).toBeGreaterThanOrEqual(started - 1_000);
    expect(storedObject(game, entry!.oid)!.written).toBeGreaterThanOrEqual(started - 1_000);
    // What comes back to the workspace is dated now as well.
    await writeFile(file, "changed");
    await store.restore(game, commit);
    expect((await lstat(file)).mtimeMs).toBeGreaterThanOrEqual(started - 1_000);
  });

  it("gives a copy of a project's folder a history of its own", async () => {
    const { directory, games } = await data({ "level.txt": "one" });
    const [a] = games as [(typeof games)[0]];
    const store = new CheckpointStore({ dataDirectory: directory });
    const first = await store.snapshot(a);
    const copy = { storagePath: path.join(directory, "projects", "copy"), workspacePath: "" };
    copy.workspacePath = path.join(copy.storagePath, "workspace");
    await cp(a.storagePath, copy.storagePath, { recursive: true });
    await write(copy.workspacePath, { "level.txt": "copy" });
    const copied = await store.snapshot(copy);
    expect((await store.location(copy))!.history).not.toBe((await store.location(a))!.history);
    // Each goes on from where it was; the copy still has what it was copied with.
    expect(await store.snapshot(a)).toBe(first);
    expect(await store.diff(copy, first, copied)).toEqual([{ path: "level.txt", kind: "modified" }]);
  });

  it("takes the history of a project whose folder was moved along with it", async () => {
    const { directory, games } = await data({ "level.txt": "one" });
    const [a] = games as [(typeof games)[0]];
    const first = await new CheckpointStore({ dataDirectory: directory }).snapshot(a);
    const history = (await new CheckpointStore({ dataDirectory: directory }).location(a))!.history;
    const moved = { storagePath: path.join(directory, "projects", "moved"), workspacePath: "" };
    moved.workspacePath = path.join(moved.storagePath, "workspace");
    await rename(a.storagePath, moved.storagePath);
    const store = new CheckpointStore({ dataDirectory: directory });
    expect((await store.location(moved))!.history).toBe(history);
    expect(await store.snapshot(moved)).toBe(first);
  });

  it("keeps shared history when the remaining project's descriptor cannot be read", async () => {
    const { directory, games } = await data({ "level.txt": "retained" }, { "level.txt": "other" });
    const [original, other] = games as [(typeof games)[0], (typeof games)[0]];
    const store = new CheckpointStore({ dataDirectory: directory });
    const commit = await store.snapshot(original);
    await store.snapshot(other);
    const storagePath = path.join(directory, "projects", "moved");
    const moved = { storagePath, workspacePath: path.join(storagePath, "workspace") };
    const { history } = (await store.location(original))!;
    await rename(original.storagePath, moved.storagePath);
    later();
    interception.afterRead = async (file) => {
      if (file === descriptorFile(moved))
        throw Object.assign(new Error("descriptor unavailable"), { code: "EACCES" });
    };
    try {
      expect(await store.prune(other, async () => [])).toBeDefined();
      expect(existsSync(history)).toBe(true);
    } finally {
      interception.afterRead = undefined;
    }
    expect(Buffer.from((await store.read(moved, commit, "level.txt"))!).toString()).toBe("retained");
  });

  it("keeps a moved project's history before the project opens at its new location", async () => {
    const { directory, games } = await data({ "level.txt": "moved" }, { "level.txt": "other" });
    const [game, other] = games as [(typeof games)[0], (typeof games)[0]];
    const store = new CheckpointStore({ dataDirectory: directory });
    const commit = await store.snapshot(game);
    await store.snapshot(other);
    const { history } = (await store.location(game))!;
    const storagePath = path.join(directory, "projects", "moved");
    const moved = { storagePath, workspacePath: path.join(storagePath, "workspace") };
    await rename(game.storagePath, moved.storagePath);
    later();
    expect(await store.prune(other, async () => [])).toBeDefined();
    expect((await store.location(moved))?.history).toBe(history);
    expect(Buffer.from((await store.read(moved, commit, "level.txt"))!).toString()).toBe("moved");
  });

  it("copies the committed history after a concurrent clear", async () => {
    const { directory, games } = await data({ "level.txt": "old" });
    const [game] = games as [(typeof games)[0]];
    const store = new CheckpointStore({ dataDirectory: directory });
    const first = await store.snapshot(game);
    await write(game.workspacePath, { "level.txt": "latest" });
    const latest = await store.snapshot(game);
    const { history } = (await store.location(game))!;
    const storagePath = path.join(directory, "projects", "copy");
    const copy = { storagePath, workspacePath: path.join(storagePath, "workspace") };
    expect(await store.location(copy)).toBeUndefined();
    await cp(game.storagePath, storagePath, { recursive: true });
    later();
    const queued = deferred();
    const original = ContentStore.prototype.registerHistory;
    const register = vi.spyOn(ContentStore.prototype, "registerHistory").mockImplementation(function (
      this: ContentStore,
      run,
    ) {
      const pending = original.call(this, run);
      queued.resolve();
      return pending;
    });
    let opened: Promise<Array<CheckpointLocation | undefined>> | undefined;
    interception.before = async (operation, target) => {
      if (operation !== "rename" || target !== path.join(history, "commits")) return;
      opened = Promise.all([store.location(copy), store.location(copy)]);
      await Promise.race([queued.promise, opened]);
    };
    try {
      const before = Date.now();
      expect((await store.clear(game, async () => [], { before }))?.removed).toBeGreaterThan(0);
      const [location, parallel] = (await opened)!;
      expect(location?.history).toBeDefined();
      expect(parallel?.history).toBe(location?.history);
      expect(location!.history).not.toBe(history);
      expect(await readFile(path.join(location!.history, "commits"), "utf8")).not.toContain(first);
      expect(await store.cleared(copy)).toBe(before);
      expect(Buffer.from((await store.read(copy, latest, "level.txt"))!).toString()).toBe("latest");
    } finally {
      await opened?.catch(() => {});
      register.mockRestore();
    }
  });

  it("removes a project's history with the project, and then what only it needed", async () => {
    const { directory, games } = await data({ "only-a.txt": "a" }, { "b.txt": "b" });
    const [a, b] = games as [(typeof games)[0], (typeof games)[0]];
    const store = new CheckpointStore({ dataDirectory: directory });
    await store.snapshot(a);
    await store.snapshot(b);
    const { history, store: root } = (await store.location(a))!;
    later();
    await store.removing(a, () => rm(a.storagePath, { recursive: true }));
    expect(existsSync(history)).toBe(false);
    await vi.waitFor(async () => expect(await blobs(root)).toHaveLength(1));
  });

  it("keeps a history when deleting the original before opening its copy", async () => {
    const { directory, games } = await data({ "level.txt": "copied" });
    const [game] = games as [(typeof games)[0]];
    const store = new CheckpointStore({ dataDirectory: directory });
    const commit = await store.snapshot(game);
    const storagePath = path.join(directory, "projects", "copy");
    const copy = { storagePath, workspacePath: path.join(storagePath, "workspace") };
    await cp(game.storagePath, storagePath, { recursive: true });
    later();
    await store.removing(game, () => rm(game.storagePath, { recursive: true }));
    await store.idle();
    expect(Buffer.from((await store.read(copy, commit, "level.txt"))!).toString()).toBe("copied");
  });

  it("removes the history of a project that went without saying so", async () => {
    const { directory, games } = await data({ "only-a.txt": "a" }, { "b.txt": "b" });
    const [a, b] = games as [(typeof games)[0], (typeof games)[0]];
    const store = new CheckpointStore({ dataDirectory: directory });
    await store.snapshot(a);
    await store.snapshot(b);
    const { history } = (await store.location(a))!;
    await rm(a.storagePath, { recursive: true });
    // A history this young may be one whose descriptor is about to be written.
    await store.prune(b, async () => [], { interval: 0 });
    expect(existsSync(history)).toBe(true);
    later();
    await store.prune(b, async () => [], { interval: 0 });
    expect(existsSync(history)).toBe(false);
  });

  describe("checkpoints kept in a project's git repository by earlier versions", () => {
    /**
     * A repository as earlier versions kept a project's checkpoints in:
     * two snapshots of these files, the second one newest.
     */
    async function legacy(
      game: { workspacePath: string; storagePath: string },
      first: Record<string, string>,
      second: Record<string, string>,
    ) {
      const directory = path.join(game.storagePath, "checkpoints");
      const objects = new LooseObjects(directory);
      const commit = async (files: Record<string, string>, parent?: string) => {
        const entries = [];
        for (const [name, content] of Object.entries(files))
          entries.push({ mode: "100644", name, oid: await objects.write("blob", Buffer.from(content)) });
        const tree = await writeTree(objects, entries);
        return await writeCommit(objects, tree, parent, []);
      };
      const before = await commit(first);
      const after = await commit(second, before);
      await mkdir(path.join(directory, "refs", "heads"), { recursive: true });
      await writeFile(path.join(directory, "HEAD"), "ref: refs/heads/checkpoints\n");
      await writeFile(path.join(directory, "refs", "heads", "checkpoints"), `${after}\n`);
      await writeFile(path.join(directory, "ohmygame-cleared.json"), JSON.stringify({ version: 1, before: 1234 }));
      return { directory, before, after, objects };
    }

    it("moves them into the store with the same ids, reading them where they are meanwhile", async () => {
      const { directory, games } = await data({ "level.txt": "two" });
      const [game] = games as [(typeof games)[0]];
      const repository = await legacy(game, { "level.txt": "one" }, { "level.txt": "two" });
      const store = new CheckpointStore({ dataDirectory: directory });
      // Holding off the move shows the reads go to the repository until it is done.
      expect(await store.diff(game, repository.before, repository.after)).toEqual([
        { path: "level.txt", kind: "modified" },
      ]);
      expect(await store.migrate(game)).toBe(true);
      expect(existsSync(repository.directory)).toBe(false);
      expect((await store.location(game))!.migrating).toBe(false);
      expect(await store.cleared(game)).toBe(1234);
      expect(Buffer.from((await store.read(game, repository.before, "level.txt"))!).toString()).toBe("one");
      // The newest snapshot is still the newest, and undoing the change between them works as it did.
      expect(await store.snapshot(game)).toBe(repository.after);
      await store.undo(game, { before: repository.before, after: repository.after });
      expect(await contents(game.workspacePath)).toEqual({ "level.txt": "one" });
    });

    it("clears nothing of another project of the store, and records nothing, while one is migrating", async () => {
      const { directory, games } = await data({ "level.txt": "two" }, { "notes.txt": "one" });
      const [old, other] = games as [(typeof games)[0], (typeof games)[0]];
      const repository = await legacy(old, { "level.txt": "one" }, { "level.txt": "two" });
      const store = new CheckpointStore({ dataDirectory: directory });
      const first = await store.snapshot(other);
      await write(other.workspacePath, { "notes.txt": "two" });
      await store.snapshot(other);
      // Another program holds the old repository's objects, so its move stays unfinished.
      interception.before = async (operation, target) => {
        if (operation === "rm" && target.startsWith(repository.directory + path.sep))
          throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
      };
      expect(await store.migrate(old)).toBe(false);
      expect((await store.location(old))!.migrating).toBe(true);
      const { history } = (await store.location(other))!;
      const commits = await readFile(path.join(history, "commits"), "utf8");
      // What a clear would take is not known meanwhile; what the history holds is.
      expect((await store.usage(other, async () => [])).held).toBeGreaterThan(0);
      expect(await store.clear(other, async () => [], { before: Date.now() + 1000 })).toBeUndefined();
      expect(existsSync(path.join(history, "cleared.json"))).toBe(false);
      expect(await readFile(path.join(history, "commits"), "utf8")).toBe(commits);
      expect(await store.cleared(other)).toBeUndefined();
      expect(Buffer.from((await store.read(other, first, "notes.txt"))!).toString()).toBe("one");
      // Once the move is done, the clear goes ahead.
      interception.before = undefined;
      expect(await store.migrate(old)).toBe(true);
      expect(await store.clear(other, async () => [], { before: Date.now() + 1000 })).toBeDefined();
      expect(await store.cleared(other)).toBeGreaterThan(0);
    });

    it("reads what was cleared of a project whose workspace is gone, and moves its checkpoints all the same", async () => {
      const { directory, games } = await data({ "level.txt": "two" });
      const [game] = games as [(typeof games)[0]];
      const repository = await legacy(game, { "level.txt": "one" }, { "level.txt": "two" });
      // As a workspace on a drive that is not attached, or removed outside the app.
      await rm(game.workspacePath, { recursive: true });
      const store = new CheckpointStore({ dataDirectory: directory });
      expect(await store.cleared(game)).toBe(1234);
      expect((await store.location(game))!.store).toBe(path.join(directory, "checkpoint-store"));
      expect(await store.migrate(game)).toBe(true);
      expect(Buffer.from((await store.read(game, repository.before, "level.txt"))!).toString()).toBe("one");
    });

    it("finishes a clear before a new migration can take objects from the shared store", async () => {
      const { directory, games } = await data({ "level.txt": "shared" }, { "notes.txt": "latest" });
      const [game, old] = games as [(typeof games)[0], (typeof games)[0]];
      const store = new CheckpointStore({ dataDirectory: directory });
      const first = await store.snapshot(game);
      await write(game.workspacePath, { "level.txt": "replacement" });
      await store.snapshot(game);
      const { history } = (await store.location(game))!;
      const repository = await legacy(old, { "notes.txt": "shared" }, { "notes.txt": "latest" });
      const queued = deferred();
      const originalRegister = ContentStore.prototype.registerHistory;
      const register = vi.spyOn(ContentStore.prototype, "registerHistory").mockImplementation(function (
        this: ContentStore,
        run,
      ) {
        const pending = originalRegister.call(this, run);
        queued.resolve();
        return pending;
      });
      let migration: Promise<boolean> | undefined;
      interception.before = async (operation, target) => {
        if (operation !== "rename" || target !== path.join(history, "commits")) return;
        migration = store.migrate(old);
        void migration.catch(() => {});
        await queued.promise;
        // The migration reached the shared store, but its history must be published after this clear.
        expect(existsSync(descriptorFile(old))).toBe(false);
      };
      later();
      try {
        const before = Date.now();
        expect((await store.clear(game, async () => [], { before }))?.removed).toBeGreaterThan(0);
        expect(await store.cleared(game)).toBe(before);
        expect(await store.held(game, first)).toBe(false);
        expect(await migration).toBe(true);
        expect(existsSync(repository.directory)).toBe(false);
        expect(Buffer.from((await store.read(old, repository.before, "notes.txt"))!).toString()).toBe("shared");
      } finally {
        await migration?.catch(() => {});
        register.mockRestore();
      }
    });

    it("collects an abandoned migration once its project is gone", async () => {
      const { directory, games } = await data({ "notes.txt": "one" }, { "level.txt": "new" });
      const [game, old] = games as [(typeof games)[0], (typeof games)[0]];
      const repository = await legacy(old, { "level.txt": "old" }, { "level.txt": "new" });
      const store = new CheckpointStore({ dataDirectory: directory });
      const first = await store.snapshot(game);
      await write(game.workspacePath, { "notes.txt": "two" });
      await store.snapshot(game);
      interception.before = async (operation, target) => {
        if (operation === "rm" && target.startsWith(repository.directory + path.sep))
          throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
      };
      expect(await store.migrate(old)).toBe(false);
      const { history, migrating } = (await store.location(old))!;
      expect(migrating).toBe(true);
      await store.idle();
      interception.before = undefined;
      await rm(old.storagePath, { recursive: true });
      later();
      expect((await store.clear(game, async () => [], { before: Date.now() }))?.removed).toBeGreaterThan(0);
      expect(existsSync(history)).toBe(false);
      expect(await store.held(game, first)).toBe(false);
    });

    it("goes on where it stopped, and keeps a damaged object aside", async () => {
      const { directory, games } = await data({ "level.txt": "two", "notes.txt": "x" });
      const [game] = games as [(typeof games)[0]];
      const repository = await legacy(
        game,
        { "level.txt": "one", "notes.txt": "x" },
        { "level.txt": "two", "notes.txt": "x" },
      );
      const damaged = repository.objects.file(createHash("sha1").update("blob 1\0x").digest("hex"));
      await writeFile(damaged, "not deflated");
      const one = repository.objects.file(createHash("sha1").update("blob 3\0one").digest("hex"));
      // Another program holds one object of the repository, so the first move cannot finish.
      interception.before = async (operation, target) => {
        if (operation === "rm" && target === one)
          throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
      };
      const store = new CheckpointStore({ dataDirectory: directory });
      expect(await store.migrate(game)).toBe(false);
      expect((await store.location(game))!.migrating).toBe(true);
      expect(Buffer.from((await store.read(game, repository.before, "level.txt"))!).toString()).toBe("one");
      interception.before = undefined;
      expect(await new CheckpointStore({ dataDirectory: directory }).migrate(game)).toBe(true);
      const { history } = (await store.location(game))!;
      expect(await readdir(path.join(history, "quarantine"))).toHaveLength(1);
      expect(existsSync(repository.directory)).toBe(false);
      expect(Buffer.from((await store.read(game, repository.before, "level.txt"))!).toString()).toBe("one");
    });

    it("keeps a damaged object until it can be copied into quarantine across volumes", async () => {
      const { directory, games } = await data({ "level.txt": "two", "notes.txt": "x" });
      const [game] = games as [(typeof games)[0]];
      const repository = await legacy(
        game,
        { "level.txt": "one", "notes.txt": "x" },
        { "level.txt": "two", "notes.txt": "x" },
      );
      const oid = createHash("sha1").update("blob 1\0x").digest("hex");
      const damaged = repository.objects.file(oid);
      await writeFile(damaged, "not deflated");
      let canCopy = false;
      interception.before = async (operation, target, source) => {
        if (operation === "rename" && source === damaged)
          throw Object.assign(new Error("different volumes"), { code: "EXDEV" });
        if (operation === "copyFile" && target === damaged && !canCopy)
          throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      };
      const store = new CheckpointStore({ dataDirectory: directory });
      await expect(store.migrate(game)).rejects.toThrow("disk full");
      expect(await readFile(damaged, "utf8")).toBe("not deflated");

      canCopy = true;
      expect(await store.migrate(game)).toBe(true);
      const { history } = (await store.location(game))!;
      expect(await readFile(path.join(history, "quarantine", oid), "utf8")).toBe("not deflated");
      expect(existsSync(repository.directory)).toBe(false);
    });

    it("stops moving them as the app closes or the project is removed, and goes on the next time", async () => {
      const files = (version: string) =>
        Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`level${index}.txt`, `${version} ${index}`]));
      const { directory, games } = await data(files("two"), files("two"));
      const [game, removed] = games as [(typeof games)[0], (typeof games)[0]];
      const repository = await legacy(game, files("one"), files("two"));
      await legacy(removed, files("one"), files("two"));
      const store = new CheckpointStore({ dataDirectory: directory });
      let closed: Promise<void> | undefined;
      interception.before = async (operation, target) => {
        if (operation === "rm" && target.startsWith(repository.directory + path.sep)) closed ??= store.close();
      };
      expect(await store.migrate(game)).toBe(false);
      await closed;
      interception.before = undefined;
      // What was left of the move stays where it was, and the snapshots read as they did.
      expect((await readdir(path.join(repository.directory, "objects"))).length).toBeGreaterThan(0);
      expect(Buffer.from((await store.read(game, repository.before, "level3.txt"))!).toString()).toBe("one 3");
      expect(await new CheckpointStore({ dataDirectory: directory }).migrate(game)).toBe(true);

      // A project removed while it is migrating is gone once the removal is done, and nothing writes into it after.
      const again = new CheckpointStore({ dataDirectory: directory });
      let removing: Promise<void> | undefined;
      interception.before = async (operation, target) => {
        if (operation === "rm" && target.startsWith(path.join(removed.storagePath, "checkpoints") + path.sep))
          removing ??= again.removing(removed, () => rm(removed.storagePath, { recursive: true, force: true }));
      };
      const migrating = again.migrate(removed);
      expect(await migrating).toBe(false);
      await removing;
      interception.before = undefined;
      await again.idle();
      expect(existsSync(removed.storagePath)).toBe(false);
      expect(Buffer.from((await again.read(game, repository.before, "level3.txt"))!).toString()).toBe("one 3");
    });

    it("takes in a repository an earlier version made again, keeping the newer snapshot newest", async () => {
      const { directory, games } = await data({ "level.txt": "one" });
      const [game] = games as [(typeof games)[0]];
      const store = new CheckpointStore({ dataDirectory: directory });
      const ours = await store.snapshot(game);
      // An earlier version, run again after this one, keeps its snapshots where it always did.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5_000 });
      const repository = await legacy(game, { "level.txt": "one" }, { "level.txt": "older app" });
      vi.useRealTimers();
      expect(await new CheckpointStore({ dataDirectory: directory }).migrate(game)).toBe(true);
      const again = new CheckpointStore({ dataDirectory: directory });
      expect(await again.diff(game, ours, repository.after)).toEqual([{ path: "level.txt", kind: "modified" }]);
      const { history } = (await again.location(game))!;
      expect((await readFile(path.join(history, "head"), "utf8")).trim()).toBe(repository.after);
    });

    it("removes nothing from the repository before the store holds it whole", async () => {
      const large = "a line of the level script\n".repeat(4000);
      const { directory, games } = await data({ "level.txt": large });
      const [game] = games as [(typeof games)[0]];
      const repository = await legacy(game, { "level.txt": "one" }, { "level.txt": large });
      const oid = createHash("sha1").update(`blob ${large.length}\0`).update(large).digest("hex");
      const files = path.join(directory, "checkpoint-store", "files");
      // The disk of the store fails as the large file is put in place.
      interception.before = async (operation, target) => {
        if (operation === "rename" && target.startsWith(files)) throw new Error("disk unavailable");
      };
      const store = new CheckpointStore({ dataDirectory: directory });
      await expect(store.migrate(game)).rejects.toThrow("disk unavailable");
      expect(existsSync(repository.objects.file(oid))).toBe(true);
      expect((await store.location(game))!.migrating).toBe(true);
      // Reads still find every snapshot, wherever its objects are.
      expect(Buffer.from((await store.read(game, repository.after, "level.txt"))!).toString()).toBe(large);
      interception.before = undefined;
      expect(await new CheckpointStore({ dataDirectory: directory }).migrate(game)).toBe(true);
      expect(existsSync(repository.directory)).toBe(false);
      expect(Buffer.from((await store.read(game, repository.after, "level.txt"))!).toString()).toBe(large);
    });

    it("records what it moved, and then keeps older versions as what changed", async () => {
      const older = Array.from({ length: 3000 }, (_, index) => `line ${index} of the level script\n`).join("");
      const newer = older.replace("line 1500 of", "line 1500, edited, of");
      const { directory, games } = await data({ "level.txt": newer });
      const [game] = games as [(typeof games)[0]];
      const repository = await legacy(game, { "level.txt": older }, { "level.txt": newer });
      const store = new CheckpointStore({ dataDirectory: directory });
      expect(await store.migrate(game)).toBe(true);
      const { history, store: root } = (await store.location(game))!;
      expect(JSON.parse(await readFile(path.join(history, "migrated.json"), "utf8"))).toMatchObject({
        version: 1,
        moved: 6,
        quarantined: 0,
        optimized: true,
      });
      const id = (content: string) =>
        createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest("hex");
      const index = new StoreIndex(root);
      expect(index.row(id(older))).toMatchObject({ place: Place.Delta, base: id(newer) });
      expect(index.row(id(older))!.stored).toBeLessThan(200);
      expect(Buffer.from((await store.read(game, repository.before, "level.txt"))!).toString()).toBe(older);
    });

    it("keeps the newest version of a large file as a clone of the workspace file, where the disk can clone", async () => {
      const large = randomBytes(INLINE_MAX_BYTES + 1).toString("base64");
      const { directory, games } = await data({ "art.txt": large });
      const [game] = games as [(typeof games)[0]];
      await legacy(game, { "art.txt": "sketch" }, { "art.txt": large });
      const store = new CheckpointStore({ dataDirectory: directory });
      expect(await store.migrate(game)).toBe(true);
      const oid = createHash("sha1").update(`blob ${large.length}\0`).update(large).digest("hex");
      const probe = path.join(directory, "probe");
      await writeFile(probe, "probe");
      const clones = await cloneFile(probe, `${probe}-clone`);
      expect(new StoreIndex((await store.location(game))!.store).row(oid)).toMatchObject({
        place: Place.File,
        shared: clones,
      });
      expect(Buffer.from((await store.read(game, (await store.snapshot(game)), "art.txt"))!).toString()).toBe(large);
    });

    it("refuses a repository with packs and keeps its original HEAD and objects", async () => {
      const { directory, games } = await data({ "level.txt": "two" });
      const [game] = games as [(typeof games)[0]];
      const repository = await legacy(game, { "level.txt": "one" }, { "level.txt": "two" });
      await mkdir(path.join(repository.directory, "objects", "pack"), { recursive: true });
      await writeFile(path.join(repository.directory, "objects", "pack", "pack-1.pack"), "PACK");
      const store = new CheckpointStore({ dataDirectory: directory });
      const originalHead = await readFile(path.join(repository.directory, "HEAD"), "utf8");
      await expect(store.migrate(game)).rejects.toThrow("packed Git objects");
      expect(existsSync(path.join(repository.directory, "objects", "pack", "pack-1.pack"))).toBe(true);
      expect(await readFile(path.join(repository.directory, "HEAD"), "utf8")).toBe(originalHead);
      expect(await readCommit(repository.objects, repository.before)).toBeDefined();
      expect(existsSync(descriptorFile(game))).toBe(false);
    });

    it("keeps a malformed legacy cutoff without blocking its snapshots", async () => {
      const { directory, games } = await data({ "level.txt": "two" });
      const [game] = games as [(typeof games)[0]];
      const repository = await legacy(game, { "level.txt": "one" }, { "level.txt": "two" });
      await writeFile(path.join(repository.directory, "ohmygame-cleared.json"), "{truncated");
      const store = new CheckpointStore({ dataDirectory: directory });
      expect(await store.migrate(game)).toBe(true);
      const { history } = (await store.location(game))!;
      expect(await readFile(path.join(history, "cleared.json"), "utf8")).toBe("{truncated");
      expect(Buffer.from((await store.read(game, repository.before, "level.txt"))!).toString()).toBe("one");
      expect(await store.snapshot(game)).toBe(repository.after);
      await expect(store.clear(game, async () => [], { before: Date.now() }))
        .rejects.toThrow("clear record is invalid or unsupported");
    });

    it("retains a future cutoff record when merging an older repository", async () => {
      const { directory, games } = await data({ "level.txt": "two" });
      const [game] = games as [(typeof games)[0]];
      const store = new CheckpointStore({ dataDirectory: directory });
      await store.snapshot(game);
      const filename = path.join((await store.location(game))!.history, "cleared.json");
      const future = JSON.stringify({ version: 99, before: 9999 });
      await writeFile(filename, future);
      await legacy(game, { "level.txt": "one" }, { "level.txt": "two" });
      expect(await store.migrate(game)).toBe(true);
      expect(await readFile(filename, "utf8")).toBe(future);
    });
  });
});

describe("keeping history small", () => {
  const DAY = 24 * 60 * 60 * 1000;
  afterEach(() => {
    vi.useRealTimers();
  });

  const id = (content: string | Buffer) =>
    createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest("hex");
  const script = (lines: number, edit = -1) =>
    Array.from({ length: lines }, (_, index) =>
      index === edit ? `line ${index} of the level script, edited\n` : `line ${index} of the level script\n`,
    ).join("");

  it("keeps the older version of a changed file as what changed, and the newest whole", async () => {
    const older = script(8000);
    const newer = script(8000, 4000);
    const game = await project({ "script.txt": older });
    const store = new CheckpointStore();
    const first = await store.snapshot(game);
    await write(game.workspacePath, { "script.txt": newer });
    await store.snapshot(game);
    await store.settled(game);
    expect(storedObject(game, id(older))).toMatchObject({ place: Place.Delta, base: id(newer), depth: 1 });
    expect(storedObject(game, id(older))!.stored).toBeLessThan(200);
    expect(storedObject(game, id(newer))!.place).not.toBe(Place.Delta);
    expect(Buffer.from((await store.read(game, first, "script.txt"))!).toString()).toBe(older);
    await store.restore(game, first);
    expect(await contents(game.workspacePath)).toEqual({ "script.txt": older });
  });

  it("keeps a folder whose one file changed as what changed", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`levels/level-${index}.json`, `{ "level": ${index} }`]),
    );
    const game = await project(files);
    const store = new CheckpointStore();
    const first = await store.snapshot(game);
    const folder = async (commit: string) =>
      (await readTree(storeObjects(game), (await readCommit(storeObjects(game), commit)).tree)).find(
        (entry) => entry.name === "levels",
      )!.oid;
    await write(game.workspacePath, { "levels/level-7.json": '{ "level": 7, "edited": true }' });
    const second = await store.snapshot(game);
    await store.settled(game);
    expect(storedObject(game, await folder(first))).toMatchObject({ place: Place.Delta, base: await folder(second) });
    expect(await store.diff(game, first, second)).toEqual([{ path: "levels/level-7.json", kind: "modified" }]);
  });

  it("retries a preview when the stored file becomes a delta during the read", async () => {
    const older = "fixed line contents\n".repeat(5000);
    const game = await project({ "script.txt": older });
    const store = new CheckpointStore({ clone: async () => false });
    const first = await store.snapshot(game);
    const oid = id(older);
    expect(storedObject(game, oid)).toMatchObject({ place: Place.File, packed: true });
    const packed = blobFile(game, oid);
    const opening = deferred();
    const resume = deferred();
    interception.before = async (operation, target) => {
      if (operation !== "open" || target !== packed) return;
      interception.before = undefined;
      opening.resolve();
      await resume.promise;
    };
    const preview = store.read(game, first, "script.txt", 200_000);
    void preview.catch(() => {});
    try {
      await opening.promise;
      await write(game.workspacePath, { "script.txt": older + "new line\n" });
      await store.snapshot(game);
      expect(storedObject(game, oid)).toMatchObject({ place: Place.Delta });
    } finally {
      resume.resolve();
    }
    expect(Buffer.from((await preview)!).toString()).toBe(older);
  });

  it("bounds the deltas that lead to a version, and reads every version back", async () => {
    const game = await project({ "script.txt": script(600) });
    const store = new CheckpointStore();
    const versions: Array<{ commit: string; content: string }> = [];
    for (let edit = 0; edit < MAX_DELTA_DEPTH + 12; edit += 1) {
      const content = script(600, edit);
      await write(game.workspacePath, { "script.txt": content });
      versions.push({ commit: await store.snapshot(game), content });
    }
    await store.settled(game);
    const rows = versions.map(({ content }) => storedObject(game, id(content))!);
    expect(Math.max(...rows.map((row) => row.depth))).toBeLessThanOrEqual(MAX_DELTA_DEPTH);
    // Some older version is kept whole, where a chain would grow too long.
    expect(rows.slice(0, -1).some((row) => row.place !== Place.Delta)).toBe(true);
    for (const { commit, content } of versions)
      expect(Buffer.from((await store.read(game, commit, "script.txt"))!).toString()).toBe(content);
  });

  it("compresses a large version kept whole, past the deepest a chain goes or once the workspace drops it", async () => {
    const lines = 4000;
    expect(script(lines).length).toBeGreaterThan(INLINE_MAX_BYTES);
    const game = await project({ "level.txt": script(lines) });
    const store = new CheckpointStore();
    const versions: Array<{ commit: string; content: string }> = [];
    for (let edit = 0; edit < MAX_DELTA_DEPTH + 3; edit += 1) {
      const content = script(lines, edit);
      await write(game.workspacePath, { "level.txt": content });
      versions.push({ commit: await store.snapshot(game), content });
    }
    await store.settled(game);
    const whole = versions.slice(0, -1).map(({ content }) => storedObject(game, id(content))!).filter((row) => row.place !== Place.Delta);
    expect(whole.length).toBeGreaterThan(0);
    for (const row of whole) {
      expect(row).toMatchObject({ place: Place.File, packed: true, shared: false });
      expect(row.stored).toBeLessThan(row.size / 2);
    }
    // A file taken out of the workspace is not shared any more either.
    const last = versions.at(-1)!;
    await rm(path.join(game.workspacePath, "level.txt"));
    await store.snapshot(game);
    await store.settled(game);
    expect(storedObject(game, id(last.content))).toMatchObject({ place: Place.File, packed: true, shared: false });
    for (const { commit, content } of versions)
      expect(Buffer.from((await store.read(game, commit, "level.txt"))!).toString()).toBe(content);
  });

  it("keeps a version the workspace goes back to whole, without a chain that leads back to it", async () => {
    const a = script(800);
    const b = script(800, 400);
    const game = await project({ "script.txt": a });
    const store = new CheckpointStore();
    const commits: string[] = [await store.snapshot(game)];
    for (const content of [b, a, b, a]) {
      await write(game.workspacePath, { "script.txt": content });
      commits.push(await store.snapshot(game));
      await store.settled(game);
    }
    expect(storedObject(game, id(a))!.place).not.toBe(Place.Delta);
    expect(storedObject(game, id(b))).toMatchObject({ place: Place.Delta, base: id(a) });
    for (const [index, commit] of commits.entries())
      expect(Buffer.from((await store.read(game, commit, "script.txt"))!).toString()).toBe(index % 2 ? b : a);
  });

  it("keeps whole what is kept as a delta from a version that goes", async () => {
    const versions = [script(800), script(800, 100), script(800, 200)];
    const game = await project({ "script.txt": versions[0]! });
    const store = new CheckpointStore();
    const first = await store.snapshot(game);
    for (const content of versions.slice(1)) {
      await write(game.workspacePath, { "script.txt": content });
      await store.snapshot(game);
    }
    await store.settled(game);
    expect(storedObject(game, id(versions[0]!))).toMatchObject({ place: Place.Delta, base: id(versions[1]!) });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * DAY });
    // Only the first snapshot is named, so the second goes: the first is kept from it.
    const index = new StoreIndex(storeDirectory(game));
    const logicalBytes = () => index.all().reduce((sum, row) => sum + (row.shared ? 0 : row.stored), 0);
    const before = logicalBytes();
    const previousBase = index.row(id(versions[1]!))!.stored;
    const estimate = await store.usage(game, async () => [first]);
    const pruned = (await store.prune(game, async () => [first]))!;
    expect(pruned.removed).toBeGreaterThan(0);
    expect(pruned.bytes).toBe(Math.max(0, before - logicalBytes()));
    expect(estimate.bytes).toBeLessThanOrEqual(pruned.bytes);
    expect(pruned.bytes).toBeLessThan(previousBase);
    expect(storedObject(game, id(versions[1]!))).toBeUndefined();
    expect(storedObject(game, id(versions[0]!))!.place).not.toBe(Place.Delta);
    expect(Buffer.from((await store.read(game, first, "script.txt"))!).toString()).toBe(versions[0]);
    await store.idle();
  });

  it("leaves versions of media files as they are", async () => {
    const older = randomBytes(INLINE_MAX_BYTES + 1);
    const game = await project({});
    const file = path.join(game.workspacePath, "music.ogg");
    await writeFile(file, older);
    const store = new CheckpointStore();
    await store.snapshot(game);
    await writeFile(file, randomBytes(INLINE_MAX_BYTES + 1));
    await store.snapshot(game);
    await store.settled(game);
    expect(storedObject(game, id(older))).toMatchObject({ place: Place.File, shared: false });
  });

  it("keeps a packed object whole if the delta would use more storage", async () => {
    const first = "A\n".repeat(50_000);
    const game = await project({ "level.txt": first });
    const store = new CheckpointStore({ clone: async () => false });
    await store.snapshot(game);
    const before = storedObject(game, id(first))!;
    expect(before).toMatchObject({ place: Place.File, packed: true });
    await write(game.workspacePath, { "level.txt": "B\n".repeat(50_000) });
    await store.snapshot(game);
    expect(storedObject(game, id(first))).toMatchObject({ place: Place.File, stored: before.stored });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "captures a large read-only file through a clone without changing the source mode",
    async () => {
      const game = await project({});
      const source = path.join(game.workspacePath, "readonly.dat");
      const data = randomBytes(INLINE_MAX_BYTES + 1);
      await writeFile(source, data);
      const timestamp = new Date(2024, 0, 1);
      await utimes(source, timestamp, timestamp);
      await chmod(source, 0o444);
      const store = new CheckpointStore({
        clone: async (from, to) => {
          await copyFile(from, to);
          await chmod(to, 0o444);
          await utimes(to, timestamp, timestamp);
          return true;
        },
      });
      const commit = await store.snapshot(game);
      expect(Buffer.from((await store.read(game, commit, "readonly.dat"))!)).toEqual(data);
      expect(storedObject(game, id(data))?.shared).toBe(true);
      expect((await stat(source)).mode & 0o777).toBe(0o444);
    },
  );

  it.skipIf(process.platform !== "win32" || !canClone())(
    "takes and restores checkpoints for long Windows paths with the native module loaded",
    async () => {
      const game = await project({});
      const relative = Array.from({ length: 10 }, (_, i) => `folder-${i}-${"x".repeat(32)}`).join("/") + "/asset.bin";
      const file = path.join(game.workspacePath, relative);
      expect(file.length).toBeGreaterThan(260);
      await mkdir(path.dirname(file), { recursive: true });
      const original = randomBytes(INLINE_MAX_BYTES + 1);
      await writeFile(file, original);
      const store = new CheckpointStore();
      const first = await store.snapshot(game);
      expect(Buffer.from((await store.read(game, first, relative))!)).toEqual(original);
      await writeFile(file, "changed");
      await store.restore(game, first);
      expect(await readFile(file)).toEqual(original);
    },
  );

  it("leaves the workspace unchanged if a cached source is damaged during cloning", async () => {
    const game = await project({});
    const source = path.join(game.workspacePath, "asset.bin");
    const original = randomBytes(INLINE_MAX_BYTES + 1);
    const damaged = Buffer.from(original);
    damaged[0] = damaged[0]! ^ 1;
    const current = randomBytes(original.length);
    const oid = id(original);
    let corruptOnClone = false;
    let attempted = false;
    const store = new CheckpointStore({
      clone: async (from, to) => {
        if (!corruptOnClone || path.basename(from) !== oid.slice(2)) return false;
        attempted = true;
        await writeFile(from, damaged);
        await copyFile(from, to);
        return true;
      },
    });
    await writeFile(source, original);
    const first = await store.snapshot(game);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5000 });
    expect(await store.snapshot(game)).toBe(first);
    await writeFile(source, current);
    corruptOnClone = true;
    await expect(store.restore(game, first)).rejects.toThrow("is damaged");
    expect(attempted).toBe(true);
    expect(await readFile(source)).toEqual(current);
    expect(await store.unfinished(game)).toBeUndefined();
  });

  it.each(["missing", "empty"])("preserves saved blobs when the index is %s", async (kind) => {
    const game = await project({});
    const bytes = randomBytes(INLINE_MAX_BYTES + 1);
    await writeFile(path.join(game.workspacePath, "asset.bin"), bytes);
    const options = { clone: async () => false };
    const store = new CheckpointStore(options);
    const commit = await store.snapshot(game);
    const asset = blobFile(game, id(bytes));
    const index = new StoreIndex(storeDirectory(game));
    index.close();
    const backup = path.join(game.storagePath, "index.backup");
    await rename(index.file, backup);
    if (kind === "empty") await writeFile(index.file, "");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * DAY });
    const reopened = new CheckpointStore(options);
    await expect(reopened.usage(game, async () => [commit])).rejects.toThrow("cannot be read");
    await expect(store.snapshot(game)).rejects.toThrow("cannot be read");
    await expect(reopened.prune(game, async () => [commit])).rejects.toThrow("cannot be read");
    expect(await readFile(asset)).toEqual(bytes);
    if (kind === "missing") expect(existsSync(index.file)).toBe(false);
    else expect((await stat(index.file)).size).toBe(0);
    await rename(backup, index.file);
    expect(Buffer.from((await reopened.read(game, commit, "asset.bin"))!)).toEqual(bytes);
  });

  it.skipIf(process.platform === "win32")("reopens a replaced SQLite index before persisting a snapshot", async () => {
    const game = await project({ "level.txt": "one" });
    const store = new CheckpointStore();
    await store.snapshot(game);
    const root = storeDirectory(game);
    const index = new StoreIndex(root);
    const database = new DatabaseSync(index.file);
    try {
      database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      database.close();
    }
    const replacement = path.join(game.storagePath, "replacement");
    await cp(root, replacement, {
      recursive: true,
      filter: (file) => !file.endsWith("-wal") && !file.endsWith("-shm"),
    });
    await rename(root, path.join(game.storagePath, "previous-store"));
    await rename(replacement, root);
    await write(game.workspacePath, { "level.txt": "two" });
    const commit = await store.snapshot(game);
    index.close();
    const reopened = new CheckpointStore();
    expect(Buffer.from((await reopened.read(game, commit, "level.txt"))!).toString()).toBe("two");
  });

  it.each(["null", "false", "0", '""'])("keeps invalid store metadata %s intact", async (record) => {
    const game = await project({ "level.txt": "one" });
    await new CheckpointStore().snapshot(game);
    const metadata = path.join(storeDirectory(game), "store.json");
    await writeFile(metadata, record);
    await expect(new CheckpointStore().snapshot(game)).rejects.toThrow("cannot be read");
    expect(await readFile(metadata, "utf8")).toBe(record);
  });

  it("counts a clone as taking no room of its own until the workspace file changes", async () => {
    const older = randomBytes(INLINE_MAX_BYTES + 1);
    const game = await project({});
    const file = path.join(game.workspacePath, "art.png");
    await writeFile(file, older);
    const store = new CheckpointStore();
    await store.snapshot(game);
    const cloned = storedObject(game, id(older))!.shared;
    const totals = await storeObjects(game).totals();
    expect(totals.shared).toBe(cloned ? older.length : 0);
    // What the index keeps counts once, as the room its file takes.
    const index = (await Promise.all(["", "-wal"].map((suffix) => stat(indexFile(game) + suffix).then((stats) => stats.size, () => 0))))
      .reduce((sum, size) => sum + size, 0);
    expect(totals.bytes).toBe(index + (cloned ? 0 : storedObject(game, id(older))!.stored));
    expect((await store.usage(game)).held).toBeLessThan(cloned ? older.length : Infinity);
    await writeFile(file, randomBytes(INLINE_MAX_BYTES + 1));
    await store.snapshot(game);
    await store.settled(game);
    expect(storedObject(game, id(older))!.shared).toBe(false);
    // The older version now takes room of its own, and only the new one is shared.
    const after = await storeObjects(game).totals();
    expect(after.bytes).toBeGreaterThanOrEqual(older.length);
    expect(after.shared).toBe(cloned ? INLINE_MAX_BYTES + 1 : 0);
  });

  it("keeps many small edits of a large file in little room", async () => {
    const game = await project({ "script.txt": script(10_000) });
    const store = new CheckpointStore();
    let content = script(10_000);
    await store.snapshot(game);
    for (let edit = 0; edit < 40; edit += 1) {
      content = content.replace(`line ${edit * 200} of`, `line ${edit * 200}, edited, of`);
      await write(game.workspacePath, { "script.txt": content });
      await store.snapshot(game);
    }
    await store.settled(game);
    const history = new StoreIndex(storeDirectory(game))
      .all()
      .filter((row) => row.type === "blob" && row.oid !== id(content));
    expect(history).toHaveLength(40);
    // Each version takes about what changed, where keeping it whole would take its compressed size.
    expect(history.reduce((sum, row) => sum + row.stored, 0)).toBeLessThan(40 * 200);
  });

  it("touches neither an index from a newer version nor one it cannot read", async () => {
    for (const damage of ["newer", "unreadable"] as const) {
      const game = await project({ "level.txt": "one" });
      await new CheckpointStore().snapshot(game);
      const file = indexFile(game);
      new StoreIndex(storeDirectory(game)).close();
      if (damage === "newer") {
        const database = new DatabaseSync(file);
        database.exec("PRAGMA user_version = 99");
        database.close();
      } else await writeFile(file, "not a database");
      const before = await readFile(file);
      await expect(new CheckpointStore().snapshot(game)).rejects.toThrow(
        damage === "newer" ? "newer version" : "cannot be read",
      );
      expect((await readFile(file)).equals(before)).toBe(true);
    }
  });
});
