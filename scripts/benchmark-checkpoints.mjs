// node --conditions=ohmygame-source --import tsx scripts/benchmark-checkpoints.mjs <base checkout> <head checkout> [files per project] [projects]
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const [base, head, files = "6000", count = "1"] = process.argv.slice(2);
if (!base || !head)
  throw new Error("Expected the base and head checkout paths");
const projects = [];
const root = await mkdtemp(path.join(tmpdir(), "ohmygame-checkpoint-bench-"));
let blobReads = 0;
const createReadStream = fs.createReadStream;
fs.createReadStream = function (file, ...options) {
  if (
    typeof file === "string" &&
    file.includes(path.sep + "objects" + path.sep)
  )
    blobReads++;
  return createReadStream.call(this, file, ...options);
};
syncBuiltinESMExports();
try {
  const classes = [];
  for (const checkout of [base, head]) {
    const { CheckpointStore } = await import(
      pathToFileURL(path.resolve(checkout, "src/daemon/checkpoints.ts"))
    );
    classes.push(CheckpointStore);
  }
  for (let p = 0; p < Number(count); p++) {
    const project = {
      workspacePath: path.join(root, "source" + p),
      storagePath: path.join(root, "meta" + p),
    };
    await mkdir(project.storagePath);
    for (let start = 0; start < Number(files); start += 40) {
      const folder = path.join(project.workspacePath, "assets", String(start));
      await mkdir(folder, { recursive: true });
      await Promise.all(
        Array.from({ length: Math.min(40, Number(files) - start) }, (_, i) =>
          writeFile(
            path.join(folder, i + ".txt"),
            p + "-" + (i + start) + "-" + "a".repeat(1000),
          ),
        ),
      );
    }
    projects.push(project);
  }
  const initializer = new classes[0]();
  const stores = classes.map((Store) => new Store());
  const snapshots = [];
  for (const p of projects) snapshots.push(await initializer.snapshot(p));
  // Only settled objects are cacheable. Both stores begin with the same immutable object bytes.
  await setTimeout(2150);
  for (let round = 0; round < 6; round++) {
    for (const version of round % 2 ? [1, 0] : [0, 1]) {
      for (const [project, p] of projects.entries()) {
        blobReads = 0;
        const start = performance.now();
        const commit = await stores[version].snapshot(p);
        const ms = Math.round(performance.now() - start);
        assert.equal(commit, snapshots[project]);
        console.log(
          JSON.stringify({
            round,
            version: version ? "head" : "base",
            project,
            files: Number(files),
            ms,
            blobReads,
          }),
        );
      }
    }
  }
  for (const [i, project] of projects.entries()) {
    await writeFile(
      path.join(project.workspacePath, "assets", "0", "0.txt"),
      "external edit",
    );
    const changed = await stores[0].snapshot(project);
    assert.notEqual(changed, snapshots[i]);
    assert.equal(await stores[1].snapshot(project), changed);
  }
} finally {
  fs.createReadStream = createReadStream;
  syncBuiltinESMExports();
  await rm(root, { recursive: true, force: true });
}
