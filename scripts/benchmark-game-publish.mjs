// Run this same script from the base and candidate checkouts with
// node --expose-gc --conditions=ohmygame-source --import tsx /path/to/benchmark-game-publish.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const moduleUrl = (name) =>
  pathToFileURL(path.resolve("src/daemon/publish", name)).href;
const { ArtifactBuilder } = await import(moduleUrl("archive.ts"));
const { RemotePublisher } = await import(moduleUrl("client.ts"));
const root = await mkdtemp(
  path.join(tmpdir(), "ohmygame-benchmark-publish-"),
);
const workspacePath = path.join(root, "workspace");
let archive;
try {
  await mkdir(workspacePath);
  const block = Buffer.alloc(1024 * 1024);
  for (let index = 0; index < block.length; index++) block[index] = index % 256;
  const media = await open(path.join(workspacePath, "clip.mp4"), "wx", 0o644);
  try {
    for (let index = 0; index < 64; index++) await media.writeFile(block);
  } finally {
    await media.close();
  }
  await writeFile(
    path.join(workspacePath, "index.html"),
    "<html><title>game</title></html>",
    { mode: 0o644 },
  );
  const project = { id: "fixture", type: "web-game", workspacePath };
  const game = { id: "g", title: "fixture" };
  let metadata;
  const publisher = new RemotePublisher({
    apiUrl: "https://fixture.invalid",
    fetch: async (url, request) => {
      if (!url.endsWith("/deployments")) return Response.json(game);
      const file = request.body.get("artifact");
      metadata = JSON.parse(request.body.get("metadata"));
      const hash = createHash("sha256");
      for await (const chunk of file.stream()) hash.update(chunk);
      assert.equal(hash.digest("hex"), metadata.artifactSha256);
      assert.equal(file.size, metadata.artifactBytes);
      return Response.json({ game, deployment: { id: "deployment" } });
    },
  });
  const builder = new ArtifactBuilder({ dataDirectory: path.join(root, "profile") });
  globalThis.gc?.();
  const start = performance.now();
  await publisher.publish(
    project,
    async () => (archive = await builder.create(project)),
    "fixture",
    { title: game.title },
  );
  assert.ok(metadata);
  console.log(
    JSON.stringify({
      ...metadata,
      ms: performance.now() - start,
      peakRssMiB: process.resourceUsage().maxRSS / 1024,
    }),
  );
} finally {
  await archive?.dispose?.();
  await rm(root, { recursive: true, force: true });
}
