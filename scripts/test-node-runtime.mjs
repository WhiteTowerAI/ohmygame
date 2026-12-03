import { MODEL3D_MIGRATION_PACKAGES } from "../dist/daemon/model3d-migration-package.js";
import { DOUBAO_MIGRATION_PACKAGES } from "../dist/daemon/doubao-migration-package.js";
import { ELEVENLABS_MIGRATION_PACKAGES } from "../dist/daemon/elevenlabs-migration-package.js";
import { SEEDANCE_MIGRATION_PACKAGES } from "../dist/daemon/seedance-migration-package.js";
import * as seedanceTransaction from "../dist/daemon/seedance-settings-transaction.js";
import { snapshot as seedanceSnapshot } from "../dist/daemon/seedance-settings-snapshot.js";
import { MINIMAX_MIGRATION_PACKAGES } from "../dist/daemon/minimax-migration-package.js";
import { createAssetGenerationNode } from "../dist/shared/asset-canvas.js";
import { PluginIndex } from "../dist/daemon/plugin-index.js";
import { capabilityGrants } from "../dist/daemon/project-plugins.js";
import { prepareSettingsTransaction, resumeSettingsTransaction, SETTINGS_TRANSACTION_FILE, SETTINGS_TRANSACTION_BACKUP } from "../dist/daemon/minimax-settings-transaction.js";
import { snapshot as settingsSnapshot } from "../dist/daemon/minimax-settings-snapshot.js";
import assert from "node:assert/strict";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { ExtensionHosts } from "../dist/daemon/extension-hosts.js";
import { checkPixelArt } from "../dist/daemon/pixel-art-check.js";
import { fixPixelArt } from "../dist/daemon/pixel-art-fixer.js";
import { startDaemon } from "../dist/desktop/daemon-process.js";

assert(
  !process.versions.bun,
  "The application runtime check must execute with Node.js",
);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-node-runtime-"));
const daemonOptions = {
  daemonEntry: path.join(root, "dist", "daemon", "server.js"),
  dataDirectory: path.join(directory, "data"),
  piAgentDirectory: path.join(directory, "pi-agent"),
  token: "node-runtime-check",
  allowedOrigins: [],
};
let daemon;
try {
  for (const receiptName of [SETTINGS_TRANSACTION_FILE, seedanceTransaction.SETTINGS_TRANSACTION_FILE]) {
    const blockedData = path.join(directory, `blocked-data-${receiptName}`), blockedPi = path.join(directory, `blocked-pi-${receiptName}`);
    await mkdir(blockedData);
    const unknownReceipt = JSON.stringify({ version: 2, secret: "do-not-print-recovery-input" });
    await writeFile(path.join(blockedData, receiptName), unknownReceipt);
    let unexpected;
    try {
      await assert.rejects(async () => {
        unexpected = await startDaemon({ ...daemonOptions, dataDirectory: blockedData, piAgentDirectory: blockedPi });
      }, (error) => {
        assert.match(error.message, /Unsupported migration journal/);
        assert(!error.message.includes("do-not-print-recovery-input"));
        return true;
      });
    } finally { await unexpected?.stop(); }
    assert.equal(await readFile(path.join(blockedData, receiptName), "utf8"), unknownReceipt);
    for (const file of [path.join(blockedPi, "skills"), path.join(blockedData, "plugin-store")])
      await assert.rejects(access(file), { code: "ENOENT" });
  }
  // Simulate a killed migration before the real server loads its settings.
  await mkdir(daemonOptions.dataDirectory, { recursive: true });
  const originalPreferences = JSON.stringify({ version: 1, hidden: { "volcengine-ark": ["doubao-seedream-5-0-flash-260915"] }, future: "keep", disabled: ["minimax-video-cn"] });
  await writeFile(path.join(daemonOptions.dataDirectory, "model-visibility.json"), originalPreferences);
  const recoveryCases = [
    { prepare: prepareSettingsTransaction, resume: resumeSettingsTransaction, snapshot: settingsSnapshot, file: SETTINGS_TRANSACTION_FILE },
    { prepare: seedanceTransaction.prepareSettingsTransaction, resume: seedanceTransaction.resumeSettingsTransaction, snapshot: seedanceSnapshot, file: seedanceTransaction.SETTINGS_TRANSACTION_FILE },
  ];
  for (const [index, recovery] of recoveryCases.entries()) {
    await recovery.prepare(daemonOptions.dataDirectory, await recovery.snapshot(daemonOptions.dataDirectory), new Map([
      ["model-visibility.json", Buffer.from(JSON.stringify({ version: 1, hidden: {}, disabled: ["plugin.ohmygame.minimax.cn"] }))],
      ["plugin-store/configuration.json", Buffer.from(JSON.stringify({ version: 1, plugins: {} }))],
    ]));
    await recovery.resume(daemonOptions.dataDirectory);
    daemon = await startDaemon(daemonOptions);
    assert.equal(await readFile(path.join(daemonOptions.dataDirectory, "model-visibility.json"), "utf8"), originalPreferences);
    for (const file of [recovery.file, "plugin-store/configuration.json"])
      await assert.rejects(access(path.join(daemonOptions.dataDirectory, file)), { code: "ENOENT" });
    if (index < recoveryCases.length - 1) await daemon.stop();
  }
  // Real server entry points must acquire ownership before loading any settings.
  for (const options of [daemonOptions, { ...daemonOptions, dataDirectory: path.join(directory, "other-data") }]) {
    let unexpected;
    try {
      await assert.rejects(async () => { unexpected = await startDaemon(options); }, /data directory is already in use/);
    } finally { await unexpected?.stop(); }
  }
  const health = await fetch(`${daemon.runtime.url}/health`, { headers: { authorization: `Bearer ${daemon.runtime.token}` } });
  assert.equal(health.status, 200, "Rejected contenders must not disturb the running daemon");
  await daemon.stop();
  // Explicitly enabled official packages exist before startup.
  // No adapter is run and the canary keys never leave this temporary profile.
  const pluginIndex = new PluginIndex(path.join(daemonOptions.dataDirectory, "plugin-store/index.json"));
  await pluginIndex.load();
  const origins = {}, grants = {};
  for (const pin of [MINIMAX_MIGRATION_PACKAGES.at(-1), SEEDANCE_MIGRATION_PACKAGES.at(-1), ELEVENLABS_MIGRATION_PACKAGES.at(-1), DOUBAO_MIGRATION_PACKAGES.at(-1), ...MODEL3D_MIGRATION_PACKAGES]) {
    const packageRoot = path.join(daemonOptions.dataDirectory, "plugin-store/packages", pin.id, pin.version);
    await cp(path.join(root, `.runtime/${pin.pluginId}-packages`, pin.version, "source"), packageRoot, { recursive: true });
    const indexed = await pluginIndex.add(packageRoot);
    assert(indexed.ok);
    origins[`${pin.id}@${pin.version}`] = pin.type === "release"
      ? { type: "github", repository: "WhiteTowerAI/ohmygame-plugins", release: `${pin.id.split("/")[1]}-v${pin.version}` }
      : { type: "npm", package: pin.package, version: pin.version, registry: "npmjs" };
    grants[pin.id] = { enabled: true, everyProject: true, allowed: capabilityGrants(indexed.entry.manifest) };
  }
  await writeFile(path.join(daemonOptions.dataDirectory, "plugin-store/origins.json"), JSON.stringify(origins));
  await writeFile(path.join(daemonOptions.dataDirectory, "plugin-store/grants.json"), JSON.stringify({ schema: 2, plugins: grants, projects: {} }));
  const legacyKeys = JSON.stringify({ version: 1, cnApiKey: "startup-cn-canary", globalApiKey: "startup-global-canary" });
  const seedanceKeys = JSON.stringify({ version: 1, volcengineApiKey: "startup-ark-canary", byteplusApiKey: "startup-byteplus-canary", future: "keep" });
  await writeFile(path.join(daemonOptions.dataDirectory, "minimax.json"), legacyKeys);
  await writeFile(path.join(daemonOptions.dataDirectory, "seedance.json"), seedanceKeys);
  await writeFile(path.join(daemonOptions.dataDirectory, "elevenlabs.json"), JSON.stringify({ version: 1, apiKey: "startup-elevenlabs-canary" }));
  await writeFile(path.join(daemonOptions.dataDirectory, "doubao-voice.json"), JSON.stringify({ version: 1, apiKey: "startup-doubao-canary", services: {}, defaultVoiceId: "saved-voice" }));
  for (const { provider } of MODEL3D_MIGRATION_PACKAGES)
    await writeFile(path.join(daemonOptions.dataDirectory, `${provider}.json`), JSON.stringify({ version: 1, apiKey: `startup-${provider}-canary` }));
  // Plugin media switches have their own store; built-in Seedance lists are read-only.
  const mediaChoices = JSON.stringify({ version: 1, providers: { "plugin.ohmygame.seedance.ark": { image: { added: [], hidden: ["doubao-seedream-5-0-flash-260915"] } } }, future: "keep" });
  await writeFile(path.join(daemonOptions.dataDirectory, "plugin-media-models.json"), mediaChoices);
  daemon = await startDaemon(daemonOptions);
  assert.equal(await readFile(path.join(daemonOptions.dataDirectory, "minimax.json"), "utf8"), legacyKeys);
  await access(path.join(daemonOptions.dataDirectory, SETTINGS_TRANSACTION_BACKUP));
  const pluginConfigFile = path.join(daemonOptions.dataDirectory, "plugin-store/configuration.json");
  const committedConfig = await readFile(pluginConfigFile);
  await daemon.stop();
  daemon = await startDaemon(daemonOptions);
  assert((await readFile(pluginConfigFile)).equals(committedConfig), "Restart must preserve the committed plugin configuration");
  const migrationHeaders = { authorization: `Bearer ${daemon.runtime.token}` };
  const configuration = await fetch(`${daemon.runtime.url}/plugin-store/ohmygame/minimax/configuration`, { headers: migrationHeaders }).then(r => r.json());
  assert.deepEqual(configuration.globalApiKey, { type: "secret", configured: true });
  assert(!JSON.stringify(configuration).includes("canary"));
  await access(path.join(daemonOptions.dataDirectory, seedanceTransaction.SETTINGS_TRANSACTION_BACKUP));
  assert.equal(await readFile(path.join(daemonOptions.dataDirectory, "seedance.json"), "utf8"), seedanceKeys);
  assert.deepEqual(JSON.parse(await readFile(path.join(daemonOptions.dataDirectory, "plugin-media-models.json"), "utf8")), { ...JSON.parse(mediaChoices), version: 2 });
  const seedanceConfiguration = await fetch(`${daemon.runtime.url}/plugin-store/ohmygame/seedance/configuration`, { headers: migrationHeaders }).then(r => r.json());
  assert.deepEqual(seedanceConfiguration.arkApiKey, { type: "secret", configured: true });
  assert.deepEqual(seedanceConfiguration.byteplusApiKey, { type: "secret", configured: true });
  assert(!JSON.stringify(seedanceConfiguration).includes("canary"));
  const { models: images } = await fetch(`${daemon.runtime.url}/image-models/catalog`, { headers: migrationHeaders }).then(r => r.json());
  assert(images.some(model => model.provider === "plugin.ohmygame.seedance.ark" && model.id === "doubao-seedream-5-0-pro-260628"));
  assert(!images.some(model => model.provider === "plugin.ohmygame.seedance.ark" && model.id === "doubao-seedream-5-0-flash-260915"), "Existing plugin image choice survives startup migration");
  const { models: videos } = await fetch(`${daemon.runtime.url}/video-models/catalog`, { headers: migrationHeaders }).then(r => r.json());
  assert(videos.some(model => model.provider === "plugin.ohmygame.minimax.global"));
  assert(videos.some(model => model.provider === "plugin.ohmygame.seedance.ark"));
  assert(videos.some(model => model.provider === "plugin.ohmygame.seedance.byteplus"));
  assert(!videos.some(model => model.provider === "plugin.ohmygame.minimax.cn"), "Old provider's disabled choice survives initial cache construction");
  assert(!videos.some(model => model.provider.startsWith("minimax-video-")), "Cutover hides built-in video models");
  const connections = await fetch(`${daemon.runtime.url}/settings/providers`, { headers: migrationHeaders }).then(r => r.json());
  const models3D = await fetch(`${daemon.runtime.url}/model3d-models/catalog`, { headers: migrationHeaders }).then(r => r.json());
  for (const { provider } of MODEL3D_MIGRATION_PACKAGES) {
    assert(models3D.models.some(model => model.provider === `plugin.ohmygame.${provider}.${provider}`));
    assert(!connections.some(item => item.id === provider));
    assert(!models3D.models.some(model => model.provider === provider));
  }
  const audio = await fetch(`${daemon.runtime.url}/audio-models/catalog`, { headers: migrationHeaders }).then(r => r.json());
  assert(audio.models.some(model => model.provider === "plugin.ohmygame.elevenlabs.elevenlabs" && model.id === "scribe_v2"));
  assert(!audio.models.some(model => model.provider === "elevenlabs"));
  assert(audio.models.some(model => model.provider === "plugin.ohmygame.doubao-voice.doubao-voice" && model.id === "seed-tts-2.0"));
  assert(!connections.some(provider => provider.id === "volcengine-tts" || provider.id === "volcengine-seed-audio"));
  assert(!connections.some(provider => provider.id === "elevenlabs"));
  assert(!connections.some(provider => provider.id.startsWith("minimax-video-")), "Cutover hides built-in credential setup");
  for (const provider of ["volcengine-ark", "byteplus-modelark"]) {
    assert(!images.some(model => model.provider === provider));
    assert(!videos.some(model => model.provider === provider));
    assert(!connections.some(item => item.id === provider));
    const retired = await fetch(`${daemon.runtime.url}/settings/models/providers/${provider}/seedance-key`, { method: "DELETE", headers: migrationHeaders });
    assert.equal(retired.status, 409);
  }
  assert.equal(await readFile(path.join(daemonOptions.dataDirectory, "seedance.json"), "utf8"), seedanceKeys);
  const retiredKey = await fetch(`${daemon.runtime.url}/settings/models/providers/minimax-video-global/minimax-key`, { method: "DELETE", headers: migrationHeaders });
  assert.equal(retiredKey.status, 409);
  assert.equal(await readFile(path.join(daemonOptions.dataDirectory, "minimax.json"), "utf8"), legacyKeys);
  const unauthorized = await fetch(`${daemon.runtime.url}/projects`);
  assert.equal(unauthorized.status, 401);
  for (const route of ["/health", "/projects"]) {
    const response = await fetch(`${daemon.runtime.url}${route}`, {
      headers: { authorization: `Bearer ${daemon.runtime.token}` },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, 200, `${route} must be available on Node`);
    const body = await response.json();
    if (route === "/projects") assert.deepEqual(body, []);
  }
  const headers = { authorization: `Bearer ${daemon.runtime.token}`, "content-type": "application/json" };
  const started = await fetch(`${daemon.runtime.url}/projects`, { method: "POST", headers, body: JSON.stringify({ name: "Archive check", type: "web-game" }) });
  assert.equal(started.status, 201, "A project must start before checking project archives");
  const original = await started.json();
  const canvasBase = `${daemon.runtime.url}/projects/${original.id}/canvas`;
  const workspaceResponse = await fetch(`${canvasBase}/workspace`, { headers });
  assert.equal(workspaceResponse.status, 200);
  const workspace = await workspaceResponse.json(), boardId = workspace.boards[0].id;
  const boardFile = path.join(original.workspacePath, "canvas", "boards", `${boardId}.json`);
  const board = JSON.parse(await readFile(boardFile, "utf8"));
  const video = createAssetGenerationNode("video", { x: 200, y: 100 });
  video.data.model = { provider: "minimax-video-global", id: "MiniMax-H3" };
  video.data.prompt = "No generation: migrate this saved selection only";
  const seedream = createAssetGenerationNode("image", { x: 400, y: 100 });
  seedream.data.model = { provider: "volcengine-ark", id: "doubao-seedream-5-0-pro-260628" };
  const seedance = createAssetGenerationNode("video", { x: 600, y: 100 });
  seedance.data.model = { provider: "byteplus-modelark", id: "dreamina-seedance-2-0-260128" };
  board.nodes.push(video, seedream, seedance);
  await writeFile(boardFile, JSON.stringify(board));
  const migratedBoardResponse = await fetch(`${canvasBase}/boards/${boardId}`, { headers });
  assert.equal(migratedBoardResponse.status, 200);
  const migratedBoard = await migratedBoardResponse.json();
  assert.equal(migratedBoard.board.nodes.find(node => node.id === video.id).data.model.provider, "plugin.ohmygame.minimax.global");
  assert.equal(JSON.parse(await readFile(boardFile, "utf8")).nodes.find(node => node.id === video.id).data.model.provider, "plugin.ohmygame.minimax.global");
  for (const [node, provider] of [[seedream, "plugin.ohmygame.seedance.ark"], [seedance, "plugin.ohmygame.seedance.byteplus"]]) {
    assert.equal(migratedBoard.board.nodes.find(item => item.id === node.id).data.model.provider, provider);
    assert.equal(JSON.parse(await readFile(boardFile, "utf8")).nodes.find(item => item.id === node.id).data.model.provider, provider);
  }
  assert.deepEqual(JSON.parse(await readFile(boardFile, "utf8")).nodes.find(node => node.id === seedance.id).position, seedance.position);

  const projectSettingsFile = path.join(original.workspacePath, ".ohmygame/settings.json");
  // A new project writes its settings once one is saved, such as its name.
  const renamed = await fetch(`${daemon.runtime.url}/projects/${original.id}`, { method: "PATCH", headers, body: JSON.stringify({ name: original.name }) });
  assert.equal(renamed.status, 200, "Renaming the project must save its settings");
  const projectSettings = JSON.parse(await readFile(projectSettingsFile, "utf8"));
  const videoDefault = { provider: "plugin.ohmygame.minimax.global", id: "MiniMax-H3" };
  const imageDefault = { provider: "plugin.ohmygame.seedance.ark", id: "doubao-seedream-5-0-pro-260628" };
  await writeFile(projectSettingsFile, JSON.stringify({ ...projectSettings, future: { keep: "portable" }, mediaModelDefaults: { video: { ...videoDefault, provider: "minimax-video-global" }, image: { ...imageDefault, provider: "volcengine-ark" } } }));
  // Export refreshes owned settings and must persist migration before creating the archive.
  const exported = await fetch(`${daemon.runtime.url}/projects/${original.id}/export`, {
    method: "POST", headers: { authorization: headers.authorization }, signal: AbortSignal.timeout(10_000),
  });
  assert.equal(exported.status, 200, "Project export must work on Node");
  const imported = await fetch(`${daemon.runtime.url}/projects/import`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/vnd.ohmygame.project-archive" },
    body: await exported.arrayBuffer(), signal: AbortSignal.timeout(10_000),
  });
  assert.equal(imported.status, 201, "Project import must work on Node");
  const copy = await imported.json();
  assert.notEqual(copy.id, original.id);
  assert.equal(copy.type, original.type);
  assert.equal(copy.name, original.name);
  assert.deepEqual(copy.mediaModelDefaults, { video: videoDefault, image: imageDefault });
  assert.deepEqual(JSON.parse(await readFile(projectSettingsFile, "utf8")).mediaModelDefaults, { video: videoDefault, image: imageDefault });
  assert.deepEqual(JSON.parse(await readFile(projectSettingsFile, "utf8")).future, { keep: "portable" });
  const createdResponse = await fetch(`${daemon.runtime.url}/connections`, {
    method: "POST", headers, body: JSON.stringify({ displayName: "Node runtime fixture", definition: {
      command: process.execPath, args: [path.join(root, "test", "fixtures", "plugin-mcp-server.mjs")],
    } }), signal: AbortSignal.timeout(10_000),
  });
  const created = await createdResponse.text();
  assert.equal(createdResponse.status, 201, created);
  const connection = JSON.parse(created);
  const tested = await fetch(`${daemon.runtime.url}/connections/${encodeURIComponent(connection.id)}/test`, {
    method: "POST", headers, body: "{}", signal: AbortSignal.timeout(30_000),
  });
  assert.equal(tested.status, 200);
  const result = await tested.json();
  assert.equal(result.status, "connected", JSON.stringify(result));
  assert.equal(result.toolCount, 1);
  await checkExtensionHosts(path.join(directory, "native-plugin"));
  await checkPixelArtWorker();
} finally {
  await daemon?.stop();
  await rm(directory, { recursive: true, force: true });
}
console.log(
  `Node.js ${process.versions.node}: daemon settings recovery and profile exclusion/restart, authenticated API, project export/import, native MCP runtime, extension hosts, pixel art worker and graceful shutdown passed`,
);

// The built host runs plugins' native code, and its heap limit holds on Node.
async function checkExtensionHosts(folder) {
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "index.mjs"), `export function activate(context) {
    context.registerTool("ping", (input) => ({ pong: input }));
    context.registerTool("hog", () => { const kept = []; for (;;) kept.push(new Array(1e5).fill(1)); });
  }`);
  const hosts = new ExtensionHosts({ maxHeapMb: 32, crashLimit: 1 });
  const plugin = { id: "check/native", version: "1.0.0", root: folder, entry: "index.mjs", tools: ["ping", "hog"], commands: [], projectTypes: [] };
  try {
    assert.deepEqual(await hosts.invoke({ scope: "app", plugin, tool: "ping", input: 1 }), { pong: 1 });
    const crash = await hosts.invoke({ scope: "app", plugin, tool: "hog", timeoutMs: 20_000 }).then(() => undefined, error => error);
    assert.equal(crash?.code, "crashed", "Running out of heap must crash only the extension host");
    assert.equal(hosts.quarantined("check/native"), true);
  } finally {
    await hosts.dispose();
  }
}

// The built pixel art fixer and check run their loops on a worker thread,
// which must load from the built files on Node.
async function checkPixelArtWorker() {
  const columns = 32, rows = 24, scale = 16;
  const pixels = Buffer.alloc(columns * rows * 4);
  for (let index = 0; index < columns * rows; index++)
    pixels.set([(index * 37) % 256, (index * 91) % 256, (index * 13) % 256, 255], index * 4);
  const png = await sharp(pixels, { raw: { width: columns, height: rows, channels: 4 } })
    .resize(columns * scale, rows * scale, { kernel: "nearest" }).png().toBuffer();
  const fixed = await fixPixelArt(png);
  assert.deepEqual([fixed.width, fixed.height], [columns * scale, rows * scale]);
  const report = await checkPixelArt(fixed.bytes, { width: columns, height: rows });
  assert.equal(report.scale, scale);
  assert.equal(report.items.find((item) => item.id === "size")?.status, "pass", JSON.stringify(report));
}
