import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ProjectState } from "../shared/contracts.js";
import {
  isMultiplayerManifestConfig,
  sameMultiplayerConfig,
  type MultiplayerManifestConfig,
} from "@ohmygame/game-sdk/protocol";
import { resolveStartupDirectory } from "./projects.js";
import { multiplayerSdkResources } from "./multiplayer-sdk.js";
import type { LocalGameServices } from "./local-multiplayer.js";

/** Whether a URL is on this computer, as the local service's addresses are. */
function isLoopbackUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(value).hostname);
  } catch {
    return false;
  }
}
/**
 * The manifest with the local service's sign-in, saves and leaderboards. A game that names
 * services of its own, off this computer, keeps them.
 */
function withLocalServices(manifest: Record<string, unknown>, services?: LocalGameServices): Record<string, unknown> {
  if (!services) return manifest;
  const next = { ...manifest };
  const account = manifest.account as { issuer?: unknown } | undefined;
  const cloud = manifest.cloud as { serverUrl?: unknown } | undefined;
  if (account === undefined || isLoopbackUrl(account?.issuer)) next.account = services.account;
  if (cloud === undefined || isLoopbackUrl(cloud?.serverUrl)) next.cloud = services.cloud;
  return next;
}

/**
 * Points a game's local sign-in, saves and leaderboards at the local service's current
 * address, after OhMyGame restarted. Only a game that already uses local ones changes.
 */
export async function moveLocalGameServices(
  project: Pick<ProjectState, "workspacePath" | "startupDirectory">,
  services: () => Promise<LocalGameServices>,
): Promise<void> {
  const { absolutePath: root } = await resolveStartupDirectory(project.workspacePath, project.startupDirectory ?? ".");
  const file = path.join(root, "public", "manifest.json");
  const manifest = await readJsonObject(file);
  const account = manifest?.account as { issuer?: unknown } | undefined;
  const cloud = manifest?.cloud as { serverUrl?: unknown } | undefined;
  if (!manifest || (!isLoopbackUrl(account?.issuer) && !isLoopbackUrl(cloud?.serverUrl))) return;
  const current = await services();
  const next = { ...manifest };
  if (isLoopbackUrl(account?.issuer)) next.account = current.account;
  if (isLoopbackUrl(cloud?.serverUrl)) next.cloud = { ...current.cloud, gameId: (cloud as { gameId?: string }).gameId ?? current.cloud.gameId };
  if (JSON.stringify(next) !== JSON.stringify(manifest)) await writeFile(file, `${JSON.stringify(next, null, 2)}\n`);
}

export async function installMultiplayerWorkspace(
  project: Pick<ProjectState, "workspacePath" | "startupDirectory">,
  config: MultiplayerManifestConfig,
  services?: LocalGameServices,
) {
  if (!isMultiplayerManifestConfig(config, { allowLocalhost: true }))
    throw new Error("Invalid multiplayer deployment.");
  const { absolutePath: root } = await resolveStartupDirectory(
    project.workspacePath,
    project.startupDirectory ?? ".",
  );
  let resources: Record<string, string>;
  try {
    const { sdk, games } = await multiplayerSdkResources();
    resources = { ...sdk, ...(Object.hasOwn(games, config.adapterId) ? games[config.adapterId] : {}) };
  } catch {
    throw new Error(
      "The multiplayer SDK is missing. Run bun run build:host and restart the app.",
    );
  }
  let manifest: Record<string, unknown> = {};
  const manifestPath = path.join(root, "public", "manifest.json");
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
    throw new Error(
      "This project does not have a supported Web Game manifest.",
    );
  const sdkPath = path.join(root, "src", "ohmygame");
  await mkdir(sdkPath, { recursive: true });
  for (const [name, contents] of Object.entries(resources)) {
    if (!/^[a-z-]+\.(?:js|d\.ts)$/.test(name) || typeof contents !== "string")
      throw new Error("Invalid bundled multiplayer SDK.");
    await writeFile(path.join(sdkPath, name), contents);
  }
  await mkdir(path.dirname(manifestPath), { recursive: true });
  await writeFile(
    manifestPath,
    `${JSON.stringify(withLocalServices({ ...manifest, version: 1, multiplayer: config }, services), null, 2)}\n`,
  );
  await writeFile(
    path.join(root, "multiplayer.json"),
    `${JSON.stringify({ multiplayer: config }, null, 2)}\n`,
  );
  const guidePath = path.join(sdkPath, "README.md");
  await writeFile(guidePath, `${MULTIPLAYER_WORKSPACE_GUIDE}\n${CLOUD_SAVES_GUIDE}`);
  return {
    manifest: config,
    sdkPath: workspaceRelative(root, sdkPath),
    manifestPath: workspaceRelative(root, manifestPath),
    guidePath: workspaceRelative(root, guidePath),
  };
}

/**
 * Writes the browser SDK and its guide into a Web Game for saves, leaderboards and sign-in,
 * and makes sure the game has a manifest for init() to load. A game set up for multiplayer
 * keeps its multiplayer deployment and guide.
 */
export async function installGameSdk(project: Pick<ProjectState, "workspacePath" | "startupDirectory">, services?: LocalGameServices) {
  const { absolutePath: root } = await resolveStartupDirectory(project.workspacePath, project.startupDirectory ?? ".");
  let sdk: Record<string, string>;
  try {
    ({ sdk } = await multiplayerSdkResources());
  } catch {
    throw new Error("The OhMyGame SDK is missing. Run bun run build:host and restart the app.");
  }
  const manifestPath = path.join(root, "public", "manifest.json");
  const existing = await readFile(manifestPath, "utf8").then(
    (text) => JSON.parse(text) as unknown,
    (cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return {};
      throw cause;
    },
  );
  if (!existing || typeof existing !== "object" || Array.isArray(existing))
    throw new Error("This project does not have a supported Web Game manifest.");
  const sdkPath = path.join(root, "src", "ohmygame");
  await mkdir(sdkPath, { recursive: true });
  const multiplayer = await readWorkspaceMultiplayer(project);
  for (const [name, contents] of Object.entries(sdk)) {
    if (!/^[a-z-]+\.(?:js|d\.ts)$/.test(name) || typeof contents !== "string") throw new Error("Invalid bundled SDK.");
    // Rules tests are for multiplayer games, which have rules.
    if (!multiplayer && name.startsWith("testing.")) continue;
    await writeFile(path.join(sdkPath, name), contents);
  }
  await mkdir(path.dirname(manifestPath), { recursive: true });
  await writeFile(manifestPath, `${JSON.stringify(withLocalServices({ version: 1, ...existing }, services), null, 2)}\n`);
  const guidePath = path.join(sdkPath, "README.md");
  await writeFile(guidePath, multiplayer ? `${MULTIPLAYER_WORKSPACE_GUIDE}\n${CLOUD_SAVES_GUIDE}` : `${SDK_WORKSPACE_GUIDE}\n${CLOUD_SAVES_GUIDE}`);
  return {
    sdkPath: workspaceRelative(root, sdkPath),
    manifestPath: workspaceRelative(root, manifestPath),
    guidePath: workspaceRelative(root, guidePath),
  };
}

/**
 * Runs a game's tests of its own rules, server/rules.test.ts unless it names another file
 * in its folder, and describes the outcome for the agent.
 */
export async function runWorkspaceRulesTests(
  project: Pick<ProjectState, "workspacePath" | "startupDirectory">,
  file?: string,
): Promise<{ text: string; passed: number; failed: number; timedOut?: string }> {
  const { absolutePath: root } = await resolveStartupDirectory(project.workspacePath, project.startupDirectory ?? ".");
  const { GAME_RULES_TEST_FILE, RULES_TEST_TIMEOUT_MS, runGameRulesTests } = await import("@ohmygame/server");
  const relative = file ?? GAME_RULES_TEST_FILE;
  const target = path.resolve(root, relative);
  if (path.relative(root, target).startsWith("..") || path.isAbsolute(path.relative(root, target)))
    throw new Error("The test file must be inside the game's folder.");
  if (!await readFile(target, "utf8").then(() => true, () => false))
    throw new Error(`Write ${relative} first: import { test, simulateRoom } from "../src/ohmygame/testing.js" and the rules, as src/ohmygame/README.md describes.`);
  const run = await runGameRulesTests(target);
  const failed = run.results.filter((result) => !result.ok);
  const lines = run.results.map((result) => `${result.ok ? "ok" : "FAILED"} - ${result.name}${result.error ? `: ${result.error.slice(0, 600)}` : ""}`);
  if (run.timedOut !== undefined)
    lines.push(`TIMED OUT - ${run.timedOut}: still running after ${RULES_TEST_TIMEOUT_MS / 1000} seconds, so the tests after it did not run. Look for a loop that never ends in the rules or the test.`);
  if (!run.results.length && run.timedOut === undefined)
    lines.push(`No tests ran. Register them with test(name, fn) from src/ohmygame/testing.js.`);
  const summary = `${run.results.length - failed.length} passed, ${failed.length} failed${run.timedOut === undefined ? "" : ", 1 timed out"}.`;
  return {
    text: `${workspaceRelative(root, target)}: ${summary}\n${lines.join("\n")}`,
    passed: run.results.length - failed.length,
    failed: failed.length,
    ...(run.timedOut === undefined ? {} : { timedOut: run.timedOut }),
  };
}

/** A path in the game's folder as the agent writes it in imports: with forward slashes on every system. */
function workspaceRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join("/");
}

/** The files that carry a game's deployment: the source declaration and the manifest the page loads. */
async function multiplayerFiles(project: Pick<ProjectState, "workspacePath" | "startupDirectory">) {
  const { absolutePath: root } = await resolveStartupDirectory(project.workspacePath, project.startupDirectory ?? ".");
  return [path.join(root, "multiplayer.json"), path.join(root, "public", "manifest.json")];
}

async function readJsonObject(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** The local deployment declared in multiplayer.json, if the game has one. */
export async function readWorkspaceMultiplayer(
  project: Pick<ProjectState, "workspacePath" | "startupDirectory">,
): Promise<MultiplayerManifestConfig | undefined> {
  const [declaration] = await multiplayerFiles(project);
  const config = (await readJsonObject(declaration!))?.multiplayer;
  return isMultiplayerManifestConfig(config, { allowLocalhost: true }) ? config : undefined;
}

/** Points the game at the local service's current address, in each file that still declares `previous`. */
export async function moveWorkspaceMultiplayer(
  project: Pick<ProjectState, "workspacePath" | "startupDirectory">,
  previous: MultiplayerManifestConfig,
  config: MultiplayerManifestConfig,
): Promise<void> {
  for (const file of await multiplayerFiles(project)) {
    const value = await readJsonObject(file);
    const declared = value?.multiplayer;
    if (!isMultiplayerManifestConfig(declared, { allowLocalhost: true }) || !sameMultiplayerConfig(declared, previous)) continue;
    await writeFile(file, `${JSON.stringify({ ...value, multiplayer: config }, null, 2)}\n`);
  }
}

const SHARED_SDK_STARTUP_AND_AUTH = `Start with \`const game = await init({ allowLocalhost: true })\` from \`./client.js\`.
- \`init()\` loads \`./manifest.json\` relative to \`document.baseURI\`: keep \`public/manifest.json\` in the build output and never hand-edit its service fields.
- Pass literal \`allowLocalhost: true\` (never import.meta.env.DEV or another build flag): local publish runs the production build against OhMyGame's local service, and public publish replaces loopback entries automatically.
- Keep game/room controls disabled until \`init()\` resolves (in the sign-in popup window \`init()\` hands back the token and never resolves), and render \`error.message\` on failure. A single-player page that never imports \`./multiplayer.js\` carries no room client.
- **Errors**: Every SDK error is an \`OhMyGameError\` (\`not_configured\`, \`invalid_option\`, \`sign_in_required\`, \`not_connected\`, \`timeout\`, \`offline\`, \`room_limit\`, \`quota_exceeded\`, \`rate_limited\`, \`conflict\`, \`connection_closed\`, \`invalid_response\`). Show \`error.message\` to the player and branch on \`error.code\`, never on message text.
- **Sign-in (\`game.auth\`)**: Offer sign-in only when \`game.auth.available\` is \`true\`. \`game.auth.player\` is \`{ id, name } | undefined\`; \`signIn()\` (call from a click handler; locally any name signs in as a shared test account across browsers), \`signOut()\` (signs out every tab back to a new guest), and \`onAuthChange(listener)\` (returns an unsubscribe function — redraw player name and auth controls from it across tabs). On sign-in, guest saves and scores move into the account automatically (existing account keys win; the guest copy stays available after \`signOut()\`).`;

const MULTIPLAYER_WORKSPACE_GUIDE = `# OhMyGame multiplayer

Use the Colyseus client \`createMultiplayerClient(game, callbacks, options?)\` from \`./multiplayer.js\` with \`init\` and shared types from \`./client.js\` (keep both files together). Do not replace it with PeerJS, custom WebRTC, public signaling, or ad-hoc browser state; the only direct browser path is the SDK's \`{ p2p: true }\` option for \`owner\` rooms below.

${SHARED_SDK_STARTUP_AND_AUTH}

## Room lifecycle and seats

- **Identity**: Guest identity and seat recovery live in \`localStorage\` (one browser = one player across tabs; test extra players in private windows or separate browsers, never \`sessionStorage\`). Omit \`displayName\` for signed-in players to show their account name.
- **Callbacks**: \`onStatus(status)\`, \`onReady(playerId, inviteCode)\`, \`onSnapshot(snapshot)\`, \`onCommandResult(result)\`, \`onHost(active)\`, \`onMessage(from, message)\`, \`onError(error)\`. Show \`connecting\`/\`reconnecting\`/\`closed\` states and command rejections (\`invalid_response\` means \`src/ohmygame\` is older than the service — re-run \`multiplayer_setup\`). Connection stalls time out after 15s; check \`snapshot.state.players\` and \`snapshot.state.phase\` (\`lobby | playing | finished | closed\`), not transport status alone.
- **Standard rooms**: Try \`await client.reconnect()\` on load (seats stay reserved for \`manifest.reconnectSeconds\`), otherwise \`await createRoom({ displayName })\` or \`await joinRoom({ roomCode, displayName })\`. Room codes are **16 hexadecimal** characters (not 6). Owner calls \`sendCommand("start")\` once \`players.min\` join, and \`sendCommand("restart")\` (show "Play again" to owner only when \`phase === "finished"\`). Render authoritative \`snapshot.state\` only; call \`leave()\` to exit and \`dispose()\` on unload.
- **Drop-in rooms (\`manifest.roomPolicy === "drop-in"\`)**: Show one Play button calling \`await quickPlay({ displayName })\` (joins fullest open room or creates one, even mid-round; retries brief \`room_limit\` errors — show message + Retry on rejection). Hide owner start/kick/close controls; rounds start and restart automatically. Share \`inviteCode\` from \`onReady\` via \`joinRoom({ roomCode })\` (rejects when full). Solo drop-in players are auto-merged into active rooms without closing: \`onReady\` fires with a new \`playerId\`, so always look up the local player by the latest \`onReady\` id (never cache the first) and display room ID + connected count.

## Built-in adapters

Read \`manifest.maxClients\` (2–8, always 2 for \`gomoku\`) for seat/spawn/scoreboard layout instead of hard-coding counts. Published \`gomoku\`, \`stones\`, and \`arena\` games record wins on service leaderboard \`"match.wins"\` (read via \`game.leaderboard.top("match.wins")\` / \`me("match.wins")\`; never \`submit\` to \`match.*\`).

| \`adapterId\` | State & controls |
| --- | --- |
| \`gomoku\` (2p) | Validate \`snapshot.state.game\` with \`isGomokuState\` (\`./gomoku.js\`, with \`GOMOKU_SIZE\`). Flat 15×15 \`board\` (\`0\` empty, \`1\` black = \`players[0]\`, \`2\` white), \`{ r, c }\` \`history\`/\`winningLine\`, \`blackWins\`/\`whiteWins\`, \`forfeit\` (\`1\` or \`2\` on timeout), \`state.currentPlayerId\`. Move: \`sendCommand("action", { action: "move", point: { r, c } })\`; owner \`sendCommand("restart")\` keeps scores. |
| \`stones\` (2–8p) | \`snapshot.state.game.remaining\` starts at 21. On turn: \`sendCommand("action", { action: "take", count })\` (\`1\`, \`2\`, or \`3\`, no pass). Last stone taken wins; owner \`sendCommand("restart")\` resets pile. |
| \`arena\` (realtime) | 100×100 server world (\`state.players[].x\`, \`.y\`). Call \`sendInput({ x, y })\` (\`-1..1\` per axis, no extra keys) every frame while held and \`{ x: 0, y: 0 }\` on release (SDK throttles per tick). Reaching center ends round (\`state.winnerPlayerIds\`) and respawns on a ring. |
| \`roam\` (realtime) | Same \`sendInput({ x, y })\` in 100×100 world (~8s across), 1+ players, never ends; client-only obstacles are visual and cannot block server movement. |

## Room messages (\`emit\` / \`onMessage\`)

- \`client.emit(message)\` sends a plain JSON object (≤ 1024 chars) to other players in the same room and any phase via \`onMessage(from, message)\` (seated players send; spectators receive; returns \`false\` if disconnected, throws \`invalid_option\` for invalid payloads, throws \`rate_limited\` past 5/sec).
- For chat, append locally too (sender does not receive its own \`emit\`) and resolve names from \`snapshot.state.players\`. Messages are ephemeral with no history on reload/join (for persistent chat history, store bounded lines in \`G\` via a \`{ run, by: "any" }\` move).
- Messages bypass rules: never mutate authoritative game state from \`onMessage\` (causes lockstep drift). Validate field types/lengths and strip control characters from untrusted peer data.

## Custom rules (\`adapterId: "custom"\`)

Write \`server/rules.ts\` (\`defineGame\` for turn-based, \`defineRealtimeGame\` for realtime) before calling \`multiplayer_setup\` with \`adapterId: "custom"\`, and re-run \`multiplayer_setup\` whenever rules, \`tickMs\`, or \`playerView\` change. Pass \`{ rules }\` on every client (\`import rules from "../server/rules"; createMultiplayerClient(game, callbacks, { rules })\`). Custom/owner rules run in browsers (casual play — never submit results to \`game.leaderboard\`) and must not touch Node APIs, the DOM, \`Math.random\`, or \`Date.now\` (use \`ctx.random()\`, \`ctx.shuffle()\`, \`ctx.now()\`).

- **\`host\` deployment** (turn-based, or realtime with \`playerView\`): Runs on one player's browser (owner or fallback seat; \`client.hosting\`, \`onHost(active)\`, \`snapshot.state.hostPlayerId\`; suggest keeping realtime host tabs in foreground). Service manages seats/turns/reconnect and filters views via \`playerView\`.
- **\`lockstep\` deployment** (realtime without \`playerView\`): Every browser steps deterministic rules from service-ordered input frames (\`client.hosting\` is \`false\`; never pass \`p2p\`). Avoid \`Math.sin\`/\`Math.cos\`/\`Math.pow\` float drift, prefer integer/grid positions, and iterate \`ctx.players\` deterministically. Draw the local player from predicted \`snapshot.state\` and other players smoothly from \`client.confirmed.state\` over \`tickMs\`.

\`\`\`ts
import { defineGame } from "../src/ohmygame/define-game.js";
export default defineGame({
  players: { min: 3, max: 3 },
  setup: (ctx, previous) => ({ hands: deal(ctx.shuffle(DECK), ctx.players), scores: previous?.scores ?? {} }),
  moves: {
    play(G, ctx, { cards }: { cards: string[] }) {
      if (!canPlay(G, ctx.playerId, cards)) throw new Error("Those cards cannot be played now.");
    },
  },
  endIf: (G) => (finished(G) ? { winners: winnersOf(G) } : undefined),
  playerView: (G, _ctx, playerId) => ({ ...G, hands: onlyOwnHand(G.hands, playerId) }),
});
\`\`\`

- **Turn-based (\`defineGame\`)**: \`setup(ctx, previous)\` runs on \`start\`/\`restart\` (\`G\` must be plain JSON). Moves throw \`Error\` to reject (message shown to player), default to \`ctx.currentPlayer\` then advance seat (override with \`ctx.setCurrentPlayer(id)\`, or \`{ run, by: "owner" | "any", afterEnd: true }\`), and are called via typed \`client.moves.<name>(args)\`. \`endIf\` returns \`{ winners }\` or \`{ winners: [], draw: true }\`; \`playerView\` receives \`playerId === undefined\` for spectators; \`turnSeconds\` (default 60) advances turn after optional \`timeout(G, ctx)\`.

\`\`\`ts
import { defineRealtimeGame } from "../src/ohmygame/define-game.js";
export default defineRealtimeGame({
  players: { min: 1, max: 8 },
  tickMs: 120, // 20..1000 (default 50)
  setup: (ctx) => ({ snakes: Object.fromEntries(ctx.players.map((id, i) => [id, spawn(i)])) }),
  input: (v) => ({ dir: parseDir(v.dir) }),
  action: (v) => ({ boost: v.boost === true }),
  tick(G, ctx, inputs, dt, actions) { /* step by dt seconds; persist headings in G */ },
  join: (G, ctx, id) => { G.snakes[id] = spawn(ctx.players.length - 1); },
  leave: (G, _ctx, id) => { delete G.snakes[id]; },
  endIf: (G) => undefined,
});
\`\`\`

- **Realtime (\`defineRealtimeGame\`)**: \`client.sendInput(val)\` sends held state (throttled per tick; expires from \`inputs\` after 5 idle ticks, so persist headings in compact \`G\`). \`client.sendAction(val)\` sends one-shot events once per press (arrives once in \`actions\` as \`{ playerId, action }\`; returns \`false\` if disconnected). \`join\`/\`leave\` handle mid-round seats (pass \`dropIn: true\` in \`multiplayer_setup\` for drop-in rooms).
- **Testing rules**: Write \`server/rules.test.ts\` importing \`{ test, simulateRoom }\` from \`../src/ohmygame/testing.js\` and run \`multiplayer_rules_test\` after every rule edit until green. Use \`room.move\`, \`room.input\`, \`room.action\`, \`room.tick\`, \`room.advance(ms)\`, \`room.view(id)\`, \`{ dropIn: true, seed, now }\` to verify legal/illegal/out-of-turn/post-end plays, winners, hidden \`playerView\` data, timeouts (no infinite loops), and join/leave.

## Owner rooms (\`adapterId: "owner"\`)

For casual/co-op realtime games where each page simulates its own player without \`server/rules.ts\`:
- Call \`client.setState({ ... })\` (≤ 4096 chars JSON; diffed by top-level keys per \`manifest.tickMs\`; re-set each round) while \`phase === "playing"\`, and read \`snapshot.state.game.players\`.
- Mutate shared items in \`snapshot.state.game.shared\` (≤ 256 keys, keys ≤ 100 chars, JSON ≤ 1024 chars) atomically with \`await client.updateShared([{ key, value?, expect?, expectAbsent? }])\` (resolves \`true\` when applied; seed initial items with \`expectAbsent: true\`).
- Resolve self-hits locally, broadcast cross-player hits via \`client.emit\`, and end rounds via \`client.finishRound([winnerId, ...])\`.
- **Direct WebRTC (\`owner\` only)**: For fast action games, pass \`createMultiplayerClient(game, callbacks, { p2p: true })\` to send states and \`emit\` messages directly over WebRTC where reachable while keeping the Colyseus service fallback (\`client.peers\` reports \`"connecting" | "open" | "failed"\`; exposes peer network addresses, so leave off for slow games). Non-owner deployments (\`host\`, \`lockstep\`, built-in) ignore it and warn that p2p is for owner deployments — remove \`{ p2p: true }\` if changing adapters.

## Drawing other players

Updates arrive at most every \`client.tickMs\` with network jitter — never snap or fixed-time lerp raw snapshots:
- **Continuous positions**: \`import { Smoother } from "./multiplayer.js"; const others = new Smoother({ intervalMs: client.tickMs, snapDistance: 20 });\` — \`others.push(id, { x, y })\` on snapshot, \`others.get(id)\` per frame, \`others.retain(ids)\` on roster changes (\`mode\`: \`"interpolate" | "extrapolate" | "damped"\`, \`angles: ["a"]\`). Draw the local player directly, never through \`Smoother\`.
- **Grid steps**: Queue incoming steps per remote player and play 1 step behind at step rate (speed up if >3 queued; clear and snap on respawn). Apply \`onMessage\` events immediately.

## Testing with \`game_use\` & publishing

- Open one \`game_use\` session per player (separate guest browsers), test room create/join, valid/invalid commands, and \`actTogether\` + \`samples\` for realtime movement; note loopback/latency limits in your summary.
- Under \`ohmygamePlaytest=1\`, the client provides \`globalThis.__OHMYGAME_PLAYTEST__.snapshot()\` (\`{ multiplayer: { playerId, status, roomId, roomCode, sequence, confirmedSequence, phase, ownerId, currentPlayerId, winnerPlayerId, players, game } }\`); extend rather than overwrite that object if adding \`reset\`/\`setSeed\`/\`step\` or custom visual fields.
- Local setup runs an ephemeral loopback Colyseus backend inside the OhMyGame daemon (no cloud deploy needed). Publishing to OhMyGame registers the deployment with OhMyGame's hosted service (only external exports need \`ohmygame-server\`). Report missing service/rules errors explicitly without switching stacks.
`;

const SDK_WORKSPACE_GUIDE = `# OhMyGame SDK

${SHARED_SDK_STARTUP_AND_AUTH}
`;

const CLOUD_SAVES_GUIDE = `## Saves and leaderboards

- **Saves (\`game.storage\`)**: \`await game.storage.set(key, value)\` (plain JSON ≤ 64 KB/save, ≤ 32 keys of \`[A-Za-z0-9._-]\` per player; keep coarse keys like \`"progress"\` and \`"settings"\`), \`get(key)\`, \`remove(key)\`, \`keys()\`, \`sync()\`. Writes save to the browser first and sync to the service when \`game.storage.cloud\` is \`true\` (including offline recovery and guest-to-account migration on \`get\`); never branch on \`cloud\` to decide whether to save, and save at milestones rather than per frame. Suggest sign-in for cross-device sync when \`game.auth.available && !game.auth.player\`.
- **Leaderboards (\`game.leaderboard\`)**: Hide UI when \`game.leaderboard.available\` is \`false\` (calls reject with \`not_configured\`). Submit at run end via \`await game.leaderboard.submit(board, score, { order?: "desc" | "asc" })\` (board order locks on first score; ≤ 10 submits/min before \`rate_limited\`; resolves \`{ score, rank, public, improved }\`), and read \`top(board, { limit, offset })\` / \`me(board)\`. Only signed-in players appear in \`top()\` (guests keep \`public: false\` and preview rank). Locally, inspect saves and boards at \`<cloud.serverUrl>dev/games/<cloud.gameId>\`.
`;
