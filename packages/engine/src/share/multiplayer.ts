// `omg multiplayer setup`: OhMyGame's multiplayer rooms in a game, as the OhMyGame app's multiplayer_setup did. It
// adds the SDK (as `omg sdk setup`) with its room client, and writes the game's local deployment into manifest.json
// as `multiplayer`: which rules, how many seats, how players join. The preview registers it with the game service on
// this computer and points it there (preview/game-service.ts); sharing registers it with OhMyGame's.
//
// Unlike the app, nothing else is written: the app kept a second copy in multiplayer.json because publishing
// rewrote manifest.json; Next only changes the uploaded copy. And the port in the file needn't be right: the preview
// serves the address the service has now.
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { HOST_ADAPTER_ID } from "@ohmygame/game-sdk/host";
import { isMultiplayerManifestConfig, LOCKSTEP_ADAPTER_ID, MULTIPLAYER_MAX_CLIENTS, OWNER_ADAPTER_ID, type MultiplayerManifestConfig } from "@ohmygame/game-sdk/protocol";
import { checkTickMs, createRoomAdapter, tickMsOf } from "@ohmygame/game-sdk/rules";
import { defineEntry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { localGameId } from "../preview/game-service.ts";
import { projectRoot } from "../project/paths.ts";
import { firstFile, inspectRules, RULES_FILES, RULES_TEST_FILES, runRulesTests, type RulesShape } from "./rules.ts";
import { gameSdkSetup, packageFile, places } from "./sdk.ts";

const BUILT_IN = ["gomoku", "stones", "arena", "roam"] as const;
type Rules = (typeof BUILT_IN)[number] | "custom" | "owner";
/** Generated games stay small until larger rooms have rules and load tests, as in OhMyGame. */
const MIN_CLIENTS = 2;
const MAX_CLIENTS = 8;
const DEFAULT_CLIENTS = 4;
const OWNER_TICK_MS = 50;
/** The room client, and what a game's own rules and their tests import (with their types). */
const ROOM_FILES: Record<string, string> = {
  "multiplayer.js": "@ohmygame/game-sdk/dist/browser/multiplayer.js",
  ...Object.fromEntries(
    ["define-game", "testing", "host", "rules", "multiplayer-protocol"].flatMap((name) => [
      [`${name}.js`, `@ohmygame/game-sdk/dist/${name}.js`],
      [`${name}.d.ts`, `@ohmygame/game-sdk/dist/${name}.d.ts`],
    ]),
  ),
};

const RULES_HELP: Record<Rules, string> = {
  gomoku: "five in a row, 2 players, turn-based; runs on the game service",
  stones: "turn-based take-away game (take 1–3 stones, last taker wins); runs on the game service",
  arena: "realtime arena; runs on the game service",
  roam: "a shared place to walk around, realtime, players drop in; runs on the game service",
  custom: "the game's own rules in server/rules.js/.mjs (or server/rules.ts with a build step), run in players' browsers",
  owner: "no shared rules: each page simulates its own player and the service relays states (casual, co-op, physics)",
};

const relative = (root: string, file: string) => path.relative(root, file).split(path.sep).join("/");

/** The deployment for these rules and settings; each size and policy is its own deployment, as deployments don't change. */
export async function localDeployment(root: string, rules: Rules, options: { players?: number; dropIn?: boolean; tickMs?: number }, port: number): Promise<{ config: MultiplayerManifestConfig; rulesFile?: string }> {
  let shape: Pick<RulesShape, "mode" | "players" | "tickMs" | "playerView">;
  let rulesFile: string | undefined;
  if (rules === "custom") {
    // The page imports the rules too; without a build step the browser loads them as they are, so as JavaScript.
    const built = path.relative(root, (await places(root)).sdk) === path.join("src", "ohmygame");
    const wanted = built ? "server/rules.ts" : "server/rules.js";
    rulesFile = await firstFile(root, built ? RULES_FILES : RULES_FILES.filter((file) => !file.endsWith(".ts")));
    if (!rulesFile && !built && (await firstFile(root, ["server/rules.ts"])))
      throw new EngineError("invalid_input", "This game has no build step, so browsers load server/rules.ts as it is and can't run TypeScript. Write the rules as JavaScript in server/rules.js.");
    const guidePath = relative(root, path.join((await places(root)).sdk, "AGENT_GUIDE.md"));
    if (!rulesFile) throw new EngineError("invalid_input", `Write ${wanted} first: export default defineGame({ … }) for turn-based rules or defineRealtimeGame({ … }) for realtime ones, from the SDK's define-game.js. ${guidePath} (after \`omg sdk setup\`) shows how.`);
    shape = await inspectRules(rulesFile);
  } else if (rules === "owner") {
    const tickMs = options.tickMs ?? OWNER_TICK_MS;
    try {
      checkTickMs(tickMs);
    } catch (cause) {
      throw new EngineError("invalid_input", (cause as Error).message);
    }
    shape = { ...createRoomAdapter("realtime", { min: 1, max: MULTIPLAYER_MAX_CLIENTS }), tickMs, playerView: false };
  } else {
    const { createBuiltInAdapters } = await import("@omg/game-server");
    shape = { ...createBuiltInAdapters()[rules], playerView: false };
  }
  if (options.tickMs !== undefined && rules !== "owner") throw new EngineError("invalid_input", "--tick is for owner rooms; other rules set their own tick.");
  const { mode } = shape;
  // A place to wander is drop-in unless the game asks otherwise.
  const dropIn = options.dropIn ?? rules === "roam";
  if (dropIn && mode !== "realtime") throw new EngineError("invalid_input", "Drop-in rooms need realtime rules: arena, roam, owner or the game's own defineRealtimeGame. Turn-based games use rooms with invitations.");
  const min = Math.max(MIN_CLIENTS, shape.players.min);
  const max = Math.min(MAX_CLIENTS, shape.players.max);
  const range = min === max ? `exactly ${min}` : `${min} to ${max}`;
  if (min > max) throw new EngineError("invalid_input", `These rules need ${shape.players.min === shape.players.max ? `exactly ${shape.players.min}` : `${shape.players.min} to ${shape.players.max}`} players; rooms here hold ${MIN_CLIENTS} to ${MAX_CLIENTS}.`);
  const maxClients = options.players ?? Math.min(Math.max(DEFAULT_CLIENTS, min), max);
  if (maxClients < min || maxClients > max) throw new EngineError("invalid_input", `${rules} rooms hold ${range} players.`);
  // Every browser runs realtime rules in step when nobody's view is private; otherwise one player's browser hosts.
  const lockstep = rules === "custom" && mode === "realtime" && !shape.playerView;
  const tickMs = lockstep || rules === "owner" ? tickMsOf(shape) : undefined;
  const config: MultiplayerManifestConfig = {
    enabled: true,
    mode,
    gameId: localGameId(root),
    deploymentId: `local-${lockstep ? `lockstep-${tickMs}ms` : rules === "owner" ? `owner-${tickMs}ms` : rules === "custom" ? `host-${mode}` : rules}-${maxClients}p${dropIn ? "-dropin" : ""}-v1`,
    protocolVersion: 1,
    serverUrl: `http://127.0.0.1:${port}`,
    authPolicy: "anonymous",
    roomPolicy: dropIn ? "drop-in" : "invite-or-public",
    maxClients,
    // A wanderer who closed the tab needn't hold a seat for long; turn-based seats wait.
    reconnectSeconds: dropIn ? 15 : 120,
    adapterId: lockstep ? LOCKSTEP_ADAPTER_ID : rules === "owner" ? OWNER_ADAPTER_ID : rules === "custom" ? HOST_ADAPTER_ID : rules,
    ...(tickMs === undefined ? {} : { tickMs }),
  };
  if (!isMultiplayerManifestConfig(config, { allowLocalhost: true })) throw new EngineError("failed", "The deployment came out invalid; this is a bug in OhMyGame.");
  return { config, ...(rulesFile ? { rulesFile } : {}) };
}

export const multiplayerSetup = defineEntry({
  name: "multiplayer_setup",
  command: ["multiplayer", "setup"],
  summary: "Make the game multiplayer: online rooms with built-in rules, the game's own, or none",
  description: `Adds the game SDK (as \`omg sdk setup\`) with its room client, and writes the game's room settings into manifest.json ("multiplayer"). The preview and playtests run the rooms on this computer; \`omg share publish\` registers them with OhMyGame's game service. Rules: ${Object.entries(RULES_HELP)
    .map(([name, help]) => `${name} (${help})`)
    .join("; ")}. Run it again after changing server/rules.ts between turn-based and realtime, or for another room size.`,
  risk: "write",
  scope: "project",
  positional: ["rules"],
  input: Type.Object({
    rules: Type.Union([...BUILT_IN, "custom", "owner"].map((name) => Type.Literal(name)), { description: "Who runs the game: gomoku, stones, arena, roam, custom (server/rules.js/.mjs or .ts with a build step) or owner" }),
    players: Type.Optional(Type.Integer({ minimum: MIN_CLIENTS, maximum: MAX_CLIENTS, description: "Seats in a room (default 4, or what the rules allow)" })),
    dropIn: Type.Optional(Type.Boolean({ description: "Players join a running round without an invitation (realtime only; roam's default)" })),
    tick: Type.Optional(Type.Integer({ minimum: 20, maximum: 1000, description: "owner rooms: milliseconds between state updates (default 50)" })),
  }),
  async run(input, context) {
    const root = await projectRoot(context.cwd ?? process.cwd());
    const { GAME_SERVICE_PORT } = await import("@omg/game-server");
    const { config, rulesFile } = await localDeployment(root, input.rules as Rules, { ...(input.players ? { players: input.players } : {}), ...(input.dropIn !== undefined ? { dropIn: input.dropIn } : {}), ...(input.tick ? { tickMs: input.tick } : {}) }, GAME_SERVICE_PORT);
    await gameSdkSetup.run({}, context);
    const { sdk: folder, manifest } = await places(root);
    for (const [name, spec] of Object.entries(ROOM_FILES)) {
      const source = await packageFile(spec);
      if (!source) throw new EngineError("unavailable", `This installation has no ${spec}.`);
      await copyFile(source, path.join(folder, name));
    }
    let existing: Record<string, unknown>;
    try {
      existing = JSON.parse(await readFile(manifest, "utf8")) as Record<string, unknown>;
    } catch {
      throw new EngineError("invalid_input", `${relative(root, manifest)} isn't valid JSON. Fix it, or remove it and run this again.`);
    }
    if (typeof existing !== "object" || existing === null || Array.isArray(existing)) throw new EngineError("invalid_input", `${relative(root, manifest)} must be a JSON object.`);
    await mkdir(path.dirname(manifest), { recursive: true });
    await writeFile(manifest, `${JSON.stringify({ ...existing, multiplayer: config }, null, 2)}\n`);
    const client = relative(root, path.join(folder, "multiplayer.js"));
    const sdkFolder = relative(root, folder);
    const own = config.adapterId === HOST_ADAPTER_ID || config.adapterId === LOCKSTEP_ADAPTER_ID;
    const how = own ? `the game's rules in ${relative(root, rulesFile!)} run in ${config.adapterId === HOST_ADAPTER_ID ? "the room host's browser" : "every browser, in step"}` : config.adapterId === OWNER_ADAPTER_ID ? `each page runs its own player; states go out every ${config.tickMs} ms` : `the ${config.adapterId} rules run on the game service`;
    return {
      text: [
        `Set up ${config.mode} rooms for ${config.maxClients} players (${config.roomPolicy === "drop-in" ? "drop-in" : "invite or public"}): ${how}.`,
        `Added the game SDK (as \`omg sdk setup\` does) with its room client ${client}, and wrote "multiplayer" in ${relative(root, manifest)}.`,
        `Use it: import { init } from "./${sdkFolder}/client.js"; import { createMultiplayerClient } from "./${client}";${own ? ` import rules from "./${relative(root, rulesFile!)}";` : ""} const game = await init({ allowLocalhost: ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname) }); const client = createMultiplayerClient(game, callbacks${own ? ", { rules }" : ""}); (adjust relative paths). ${sdkFolder}/AGENT_GUIDE.md, "Multiplayer", has the client, rooms and limits.`,
        own ? `Test the rules with \`omg multiplayer test\`: ${RULES_TEST_FILES[0]} (or .js/.mjs) imports { test, simulateRoom } from "${relative(path.join(root, "server"), path.join(folder, "testing.js"))}".` : "",
        "Rooms run locally while the engine is running. Playtest multiple players with `omg play --players 2` (a second tab in the same browser is the same player).",
      ]
        .filter(Boolean)
        .join("\n"),
      data: { multiplayer: config, manifest: relative(root, manifest), client, ...(rulesFile ? { rules: relative(root, rulesFile) } : {}) },
    };
  },
});

export const multiplayerTest = defineEntry({
  name: "multiplayer_test",
  command: ["multiplayer", "test"],
  summary: "Run the tests of the game's own multiplayer rules (server/rules.test.ts/.js/.mjs)",
  description:
    "Runs the tests in server/rules.test.ts (or .js/.mjs, or the file given): tests registered with test(name, fn) from the game's ohmygame/testing.js, usually playing the rules with simulateRoom. They run in a worker on this computer, one after another, cut off after 30 seconds in all.",
  risk: "read",
  scope: "project",
  positional: ["file"],
  input: Type.Object({
    file: Type.Optional(Type.String({ minLength: 1, description: "The test file, relative to the project (default server/rules.test.ts)" })),
  }),
  async run(input, context) {
    const root = await projectRoot(context.cwd ?? process.cwd());
    const file = input.file ? path.resolve(context.cwd ?? root, input.file) : await firstFile(root, RULES_TEST_FILES);
    if (!file) throw new EngineError("invalid_input", `Write ${RULES_TEST_FILES[0]} first: tests registered with test(name, fn), importing { test, simulateRoom } from the game's ohmygame/testing.js and the rules from ./rules.ts.`);
    if (relative(root, file).startsWith("..")) throw new EngineError("invalid_input", "The test file must be inside the project.");
    if (!(await firstFile(path.dirname(file), [path.basename(file)]))) throw new EngineError("invalid_input", `There is no ${relative(root, file)}.`);
    const run = await runRulesTests(file);
    const failed = run.results.filter((result) => !result.ok);
    const lines = run.results.map((result) => `${result.ok ? "ok" : "FAILED"} - ${result.name}${result.error ? `: ${result.error.slice(0, 600)}` : ""}`);
    if (run.timedOut !== undefined) lines.push(`TIMED OUT - ${run.timedOut}: still running after 30 seconds, so the tests after it didn't run. Look for a loop that never ends.`);
    if (!run.results.length && run.timedOut === undefined) lines.push("No tests ran. Register them with test(name, fn) from the game's ohmygame/testing.js.");
    const summary = `${run.results.length - failed.length} passed, ${failed.length} failed${run.timedOut === undefined ? "" : ", 1 timed out"}.`;
    if (failed.length || run.timedOut !== undefined) throw new EngineError("failed", `${relative(root, file)}: ${summary}\n${lines.join("\n")}`);
    return { text: `${relative(root, file)}: ${summary}\n${lines.join("\n")}`, data: { file: relative(root, file), ...run } };
  },
});
