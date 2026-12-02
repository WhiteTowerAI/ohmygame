// From each checkout, run this same script with node --conditions=ohmygame-source --import tsx.
// The caller supplies a temporary data directory, reused on subsequent runs.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [profile, prepared] = process.argv.slice(2);
if (!profile || !prepared)
  throw new Error(
    "Expected a temporary profile path and a prepared plugin directory",
  );
const moduleAt = (name) =>
  pathToFileURL(path.resolve("src/daemon", name + ".ts")).href;
const { PreinstalledPluginManager } = await import(
  moduleAt("preinstalled-plugins")
);
const { PluginServices } = await import(moduleAt("plugin-services"));
const { PluginSources } = await import(moduleAt("plugin-sources"));
const packages = JSON.parse(
  await readFile(path.join(prepared, "index.json"), "utf8"),
).plugins;
const directory = path.join(profile, "plugin-store");
const services = new PluginServices({ directory });
try {
  const manager = new PreinstalledPluginManager(prepared, profile);
  const sources = new PluginSources(
    services,
    path.join(directory, "origins.json"),
  );
  await Promise.all([services.ready(), manager.load()]);
  const start = performance.now();
  const errors = await manager.seed(services, sources);
  const seedMs = performance.now() - start;
  assert.deepEqual(errors, []);
  for (const { id, version, origin } of packages) {
    const installed = services.index.get(id, version);
    assert.ok(installed);
    assert.deepEqual(manager.origin(id, version, installed.digest), origin);
  }
  console.log(
    JSON.stringify({
      packages: packages.length,
      seedMs: Math.round(seedMs * 10) / 10,
    }),
  );
} finally {
  await services.close();
}
