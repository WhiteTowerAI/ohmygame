import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createApp } from "../src/daemon/app.js";
import { migrateModel3DSettings } from "../src/daemon/model3d-settings-migration.js";
import { reviewedVendorPlugin } from "../src/daemon/vendor-plugins.js";
import { VENDOR_PLUGINS } from "../src/shared/vendor-plugins.js";
import { DOUBAO_MIGRATION_PACKAGES } from "../src/daemon/doubao-migration-package.js";
import { ELEVENLABS_MIGRATION_PACKAGES } from "../src/daemon/elevenlabs-migration-package.js";
import { MINIMAX_MIGRATION_PACKAGES } from "../src/daemon/minimax-migration-package.js";
import { MODEL3D_MIGRATION_PACKAGES } from "../src/daemon/model3d-migration-package.js";
import { SEEDANCE_MIGRATION_PACKAGES } from "../src/daemon/seedance-migration-package.js";
import type { ProviderSummary } from "../src/shared/contracts.js";

const PREPARED = ".runtime/preinstalled-plugins";
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

async function temporary(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

it("offers exactly the plugins the reviewed vendor migrations move to, Hyper3D aside", () => {
  const migrated = new Set([...DOUBAO_MIGRATION_PACKAGES, ...ELEVENLABS_MIGRATION_PACKAGES, ...MINIMAX_MIGRATION_PACKAGES, ...MODEL3D_MIGRATION_PACKAGES, ...SEEDANCE_MIGRATION_PACKAGES]
    .map((item) => item.id));
  migrated.delete("ohmygame/hyper3d");
  expect(new Set(Object.values(VENDOR_PLUGINS))).toEqual(migrated);
  for (const item of MODEL3D_MIGRATION_PACKAGES) if (item.provider !== "hyper3d") expect(VENDOR_PLUGINS[item.provider]).toBe(item.id);
});

it("ships each vendor's plugin at a version its settings migration accepts", async () => {
  const lock = JSON.parse(await readFile("config/preinstalled-plugins.json", "utf8")) as { plugins: Array<{ release?: { id: string; version: string } }> };
  for (const plugin of new Set(Object.values(VENDOR_PLUGINS))) {
    const shipped = lock.plugins.filter((entry) => entry.release?.id === plugin);
    expect(shipped, plugin).toHaveLength(1);
    expect(reviewedVendorPlugin(plugin, shipped[0]!.release!.version), plugin).toBe(true);
  }
});

it("turns on the shipped plugin of a vendor in use, keeps its empty provider out of sight, and the next launch moves the key", async () => {
  const dataDirectory = await temporary("ohmygame-vendor-move-");
  // Only Meshy's prepared release, as the app ships it.
  const prepared = await temporary("ohmygame-vendor-prepared-");
  const index = JSON.parse(await readFile(path.join(PREPARED, "index.json"), "utf8")) as { version: 1; plugins: Array<{ id: string; artifactFile: string }> };
  const meshy = index.plugins.find((entry) => entry.id === "ohmygame/meshy")!;
  await copyFile(path.join(PREPARED, meshy.artifactFile), path.join(prepared, meshy.artifactFile));
  await writeFile(path.join(prepared, "index.json"), JSON.stringify({ version: 1, plugins: [meshy] }));
  await writeFile(path.join(dataDirectory, "meshy.json"), `${JSON.stringify({ version: 1, apiKey: "msy-test-key" })}\n`);

  const app = createApp({ dataDirectory, piAgentDirectory: dataDirectory, bundledPluginsDirectory: await temporary("ohmygame-vendor-bundled-"), preinstalledPluginsDirectory: prepared, publishFetch: async () => Response.json([]) });
  try {
    await app.ready();
    const grants = JSON.parse(await readFile(path.join(dataDirectory, "plugin-store", "grants.json"), "utf8"));
    expect(grants.plugins["ohmygame/meshy"]).toMatchObject({ enabled: true, everyProject: true });
    // Until the key moves, only the built-in connection shows.
    const providers = (await app.inject({ method: "GET", url: "/settings/providers" })).json() as ProviderSummary[];
    expect(providers.filter((provider) => provider.plugin?.id === "ohmygame/meshy")).toEqual([]);
    expect(providers.find((provider) => provider.id === "meshy")).toMatchObject({ configured: true });
  } finally {
    await app.close();
  }

  // The next launch's startup migration accepts the shipped release and moves the key.
  expect(await migrateModel3DSettings(dataDirectory, "meshy")).toMatchObject({ status: "migrated" });
});

it("leaves the shipped plugin off for a vendor nobody set up", async () => {
  const dataDirectory = await temporary("ohmygame-vendor-idle-");
  const prepared = await temporary("ohmygame-vendor-prepared-");
  const index = JSON.parse(await readFile(path.join(PREPARED, "index.json"), "utf8")) as { version: 1; plugins: Array<{ id: string; artifactFile: string }> };
  const meshy = index.plugins.find((entry) => entry.id === "ohmygame/meshy")!;
  await copyFile(path.join(PREPARED, meshy.artifactFile), path.join(prepared, meshy.artifactFile));
  await writeFile(path.join(prepared, "index.json"), JSON.stringify({ version: 1, plugins: [meshy] }));

  const app = createApp({ dataDirectory, piAgentDirectory: dataDirectory, bundledPluginsDirectory: await temporary("ohmygame-vendor-bundled-"), preinstalledPluginsDirectory: prepared, publishFetch: async () => Response.json([]) });
  try {
    await app.ready();
    const grants = JSON.parse(await readFile(path.join(dataDirectory, "plugin-store", "grants.json"), "utf8").catch(() => '{"plugins":{}}'));
    expect(grants.plugins["ohmygame/meshy"]?.everyProject).toBeUndefined();
  } finally {
    await app.close();
  }
});
