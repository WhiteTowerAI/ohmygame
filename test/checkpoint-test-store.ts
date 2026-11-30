import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deflateSync } from "node:zlib";
import { ContentStore } from "../src/daemon/checkpoint-content.js";
import { INDEX_FILE, Place, StoreIndex, type ObjectRow } from "../src/daemon/checkpoint-index.js";
import { CheckpointStore } from "../src/daemon/checkpoints.js";

/**
 * Where the checkpoints of a test project are on disk. A store made without
 * the app's data folder keeps one store for each project, beside its
 * workspace, so a test can look at its files.
 */
export interface TestProject {
  workspacePath: string;
  storagePath?: string;
}

export function storageDirectory(project: TestProject): string {
  return project.storagePath ?? path.dirname(project.workspacePath);
}

/** The folder of the project's store. */
export function storeDirectory(project: TestProject): string {
  return path.join(storageDirectory(project), "checkpoint-store");
}

/** The file that names the project's store and history. */
export function descriptorFile(project: TestProject): string {
  return path.join(storageDirectory(project), "checkpoint-store.json");
}

/** The index of the project's store. */
export function indexFile(project: TestProject): string {
  return path.join(storeDirectory(project), INDEX_FILE);
}

/** The folder of the project's own records, such as `unfinished.json`. The project must have a history. */
export async function historyDirectory(project: TestProject): Promise<string> {
  const location = await new CheckpointStore().location(project);
  if (!location) throw new Error("The project has no checkpoints yet");
  return location.history;
}

/** The project's objects, for reading and writing them directly. */
export function storeObjects(project: TestProject): ContentStore {
  return new ContentStore(storeDirectory(project));
}

/** Writes one object straight into the project's store. */
export async function writeStoreObject(
  project: TestProject,
  type: "blob" | "tree" | "commit",
  content: Buffer,
): Promise<string> {
  const store = storeObjects(project);
  store.check(true);
  const writer = store.writer();
  try {
    return await writer.write(type, content);
  } finally {
    writer.end();
  }
}

/** How the store keeps an object, or undefined when it does not. */
export function storedObject(project: TestProject, oid: string): ObjectRow | undefined {
  return new StoreIndex(storeDirectory(project)).row(oid);
}

/** The file of a blob kept in a file of its own: as it is, or compressed. */
export function blobFile(project: TestProject, oid: string): string {
  const row = storedObject(project, oid);
  if (row?.place !== Place.File) throw new Error(`${oid} is not kept in a file`);
  return path.join(storeDirectory(project), "files", oid.slice(0, 2), oid.slice(2) + (row.packed ? ".zst" : ""));
}

/**
 * Damages an object as a failing disk or another program would: `missing`
 * takes it away, bytes put them where its content is kept.
 */
export async function damageObject(
  project: TestProject,
  oid: string,
  damage: "missing" | Buffer,
): Promise<void> {
  const row = storedObject(project, oid);
  if (!row) throw new Error(`${oid} is not stored`);
  if (row.place === Place.File) {
    const file = blobFile(project, oid);
    if (damage === "missing") await rm(file);
    else await writeFile(file, damage);
    return;
  }
  const database = new DatabaseSync(indexFile(project));
  try {
    database.exec("PRAGMA busy_timeout = 10000");
    if (damage === "missing") database.prepare("DELETE FROM objects WHERE oid = ?").run(oid);
    else database.prepare("UPDATE objects SET data = ? WHERE oid = ?").run(damage, oid);
  } finally {
    database.close();
  }
}

/** Sets when the store takes an object to have been written, as a collection reads it. */
export async function setWritten(project: TestProject, oid: string, time: number): Promise<void> {
  const database = new DatabaseSync(indexFile(project));
  try {
    database.exec("PRAGMA busy_timeout = 10000");
    database.prepare("UPDATE objects SET written = ? WHERE oid = ?").run(time, oid);
  } finally {
    database.close();
  }
}

/** The ids of every object the project's store holds, in order. */
export async function storedObjects(project: TestProject): Promise<string[]> {
  if (!existsSync(indexFile(project))) return [];
  return new StoreIndex(storeDirectory(project))
    .all()
    .map((row) => row.oid)
    .sort();
}

/**
 * The project's checkpoints as a bare git repository, so that `git` can
 * check them: the store's objects are git's own, kept differently. The
 * branch `checkpoints` points at the newest snapshot.
 */
export async function asGitRepository(project: TestProject): Promise<string> {
  const store = storeObjects(project);
  const gitdir = await mkdtemp(path.join(tmpdir(), "ohmygame-checkpoints-git-"));
  await mkdir(path.join(gitdir, "refs", "heads"), { recursive: true });
  await writeFile(path.join(gitdir, "HEAD"), "ref: refs/heads/checkpoints\n");
  await writeFile(
    path.join(gitdir, "config"),
    "[core]\n\trepositoryformatversion = 0\n\tbare = true\n",
  );
  for (const oid of await storedObjects(project)) {
    const type = await store.type(oid);
    const content = await store.read(oid, type);
    const target = path.join(gitdir, "objects", oid.slice(0, 2), oid.slice(2));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(
      target,
      deflateSync(Buffer.concat([Buffer.from(`${type} ${content.length}\0`), content])),
    );
  }
  const head = (await readFile(path.join(await historyDirectory(project), "head"), "utf8")).trim();
  await writeFile(path.join(gitdir, "refs", "heads", "checkpoints"), `${head}\n`);
  return gitdir;
}
