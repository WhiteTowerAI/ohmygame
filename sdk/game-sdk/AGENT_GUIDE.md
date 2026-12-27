# @ohmygame/game-sdk — guide for coding agents

This guide is for an agent writing or changing a browser game that uses
`@ohmygame/game-sdk`. It says what to call, in what order, and what not to do. Type
signatures are in the package's `.d.ts` files; the repository's
[multiplayer](https://github.com/WhiteTowerAI/ohmygame/blob/main/sdk/multiplayer.md),
[cloud saves](https://github.com/WhiteTowerAI/ohmygame/blob/main/sdk/cloud-saves.md)
and [game sign-in](https://github.com/WhiteTowerAI/ohmygame/blob/main/sdk/game-sign-in.md)
guides describe the service side.

## Rules that always apply

- Call `init()` once at startup. Every feature comes from the object it returns.
- `init()` reads `manifest.json` beside the page. OhMyGame writes that file when
  it sets up or publishes a game. **Never edit `multiplayer`, `account` or
  `cloud` in it by hand**: publishing replaces them and checks that the build and
  the registered deployment match. Ship `public/manifest.json` in the build output.
- Pass `allowLocalhost: true` to `init()` only in local playtests (for example
  `allowLocalhost: ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)`),
  never unconditionally in a published build.
- The SDK runs in browsers (and WebViews). It does not run in Node, mini-program
  or native runtimes.
- Every error the SDK throws or reports is an `OhMyGameError`. Branch on
  `error.code` (see [errors](#errors)); messages are for people and may change.
- Rules code (`defineGame`, `defineRealtimeGame`) uses neither the DOM nor Node
  APIs, and never `Math.random` or `Date.now`: use `ctx.random()`, `ctx.shuffle()`
  and `ctx.now()`.

## Entries

| Import                           | Use it for                                            |
| -------------------------------- | ----------------------------------------------------- |
| `@ohmygame/game-sdk`                  | `init`, `auth`, `storage`, `leaderboard`, `shareUrl`, errors |
| `@ohmygame/game-sdk/multiplayer`      | `createMultiplayerClient` and the room client         |
| `@ohmygame/game-sdk/game`             | `defineGame`, `defineRealtimeGame` for a game's rules |
| `@ohmygame/game-sdk/protocol`         | Manifest, snapshot and room types and limits          |
| `@ohmygame/game-sdk/cloud-protocol`   | Save and leaderboard limits and types                 |
| `@ohmygame/game-sdk/account-protocol` | Account settings and player types                     |
| `@ohmygame/game-sdk/testing`          | `simulateRoom`: play a game's own rules in a test     |
| `@ohmygame/game-sdk/rules`, `/host`   | Runtime internals; games do not import them           |

A single-player game imports only `@ohmygame/game-sdk`, so it carries no room client.

## Startup

```ts
// Static OhMyGame project: import from "./ohmygame/client.js" (built project: "./src/ohmygame/client.js" or "@ohmygame/game-sdk")
import { init, isOhMyGameError } from "@ohmygame/game-sdk";

const game = await init({
  allowLocalhost: ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname),
}); // { auth, storage, leaderboard, multiplayer?, cloud? }
```

`init()` throws `not_configured` when `manifest.json` is missing or invalid. In
the sign-in popup window, `init()` never resolves: the window hands the result
back and closes, so do not start the game before `init()` resolves.

## Sign-in: `game.auth`

| Member       | Behaviour                                                               |
| ------------ | ----------------------------------------------------------------------- |
| `available`  | `true` when account config and browser support are present (including local preview test accounts); `false` otherwise |
| `player`     | `{ id, name }` when signed in, else `undefined` (the player is a guest) |
| `signIn()`   | Opens OhMyGame sign-in (popup, or a redirect where popups are blocked)  |
| `getToken()` | The current game token, or `undefined` for a guest                      |
| `signOut()`  | Signs out in every tab; the player is a guest                       |
| `onAuthChange(listener)` | Calls `listener(player \| undefined)` on each change; returns a stop function |

```ts
signInButton.addEventListener("click", async () => {
  if (!game.auth.available || game.auth.player) return;
  try {
    await game.auth.signIn();
  } catch (error) {
    if (!isOhMyGameError(error, "cancelled")) throw error;
  }
});
```

Call `signIn()` from a click handler so the popup is not blocked. It throws
`unsupported` when sign-in is unavailable. Players who do not sign in play as guests; that
is the default, and guests can use saves, leaderboards and rooms that allow them.
When a guest signs in, their saves and scores in this game move into the
account. A save the account already has stays the account's; the guest keeps
their copy and finds it again after `signOut()`. Redraw the player's name and sign-in button from `onAuthChange`, which also
hears a sign-in or sign-out in another tab. In rooms, leave `displayName` out
for a signed-in player to show their account name.

## Saves: `game.storage`

Every write lands in the browser first and then on the game service when the
manifest has `cloud`. Offline writes are sent later automatically.

| Call              | Notes                                                         |
| ----------------- | ------------------------------------------------------------- |
| `get<T>(key)`     | Service copy when reachable; an unsent local write wins       |
| `set(key, value)` | Plain JSON only                                               |
| `remove(key)`     |                                                               |
| `keys()`          |                                                               |
| `sync()`          | Sends offline writes now; the SDK also does this on reconnect |
| `cloud`           | `false` when saves stay in this browser                       |

Limits: keys are 1–64 ASCII letters, digits, `.`, `-`, `_` (excluding `.` and `..`); at most `SAVE_MAX_KEYS` (32)
keys per player and `SAVE_MAX_BYTES` (64 KB of UTF-8 JSON) per save. Beyond them
`set` rejects with `quota_exceeded`. Keep one save per concern (`"progress"`,
`"settings"`), not one key per item.

## Leaderboards: `game.leaderboard`

```ts
if (game.leaderboard.available) {
  const result = await game.leaderboard.submit("high-score", 1200); // { score, rank, public, improved, at }
  const top = await game.leaderboard.top("high-score", { limit: 10 });
  const me = await game.leaderboard.me("high-score");
}
```

- `available` is `false` without a game service; every call then rejects with
  `not_configured`.
- A board's order is fixed by its first score: `"desc"` (default, higher wins)
  or `"asc"` (lower wins, for times): `submit("speedrun", ms, { order: "asc" })`.
  Naming the other order later rejects with `conflict`.
- Only signed-in players appear in `top()`. A guest's score is kept for them;
  `me()` returns `public: false` and the rank it would have.
- `submit` rejects with `rate_limited` after 10 scores a minute
  (`SCORE_SUBMITS_PER_MINUTE`). Submit at the end of a run, not every frame.
- Boards named `match.*` are written by the service; games cannot submit to them.

## Multiplayer

### Pick a mode

The manifest's `multiplayer.adapterId` decides who runs the rules. OhMyGame's
`multiplayer_setup` tool writes it; the game code must match it.

| `adapterId`                         | Who runs the game                           | Use for                                                   | Pass `rules`? |
| ----------------------------------- | ------------------------------------------- | --------------------------------------------------------- | ------------- |
| `gomoku`, `stones`, `arena`, `roam` | The service (built-in rules)                | Those exact games; games with winners rank on `match.wins` (`roam` has no finish) | No            |
| `host`                              | One player's browser, the room host         | Turn-based games, hidden information (`playerView` hides data from non-host peers) | Yes           |
| `lockstep`                          | Every browser, the same deterministic rules | Realtime games where every screen must agree              | Yes           |
| `owner`                             | Each page runs its own player               | Casual or co-op realtime games, physics, low-latency feel | No            |

`mode` is `"turn-based"` or `"realtime"`. `roomPolicy` is one of:

- `"invite-or-public"`: the owner creates the room and starts it; it is listed by
  `publicRooms()` while waiting, and anyone with its ID or invite code joins until
  the match starts.
- `"invite-only"`: never listed; joining takes the invite code.
- `"drop-in"` (realtime only): no owner; `quickPlay` joins the fullest room with a
  free seat, or a new one, even during a round, and rounds start and restart on
  their own.

`"public"` is an older name for `"invite-or-public"`. `lockstep` deployments carry
a `tickMs` that must equal the rules' `tickMs`; `owner` deployments carry a `tickMs` for state updates (no shared rules).

Only built-in rules with match winners count toward `match.*` leaderboards (ordinary score submissions are separate). `host`, `lockstep` and `owner`
run in players' browsers, so a player can cheat; use them for casual play.

### Client lifecycle

```ts
// Static OhMyGame project: import from "./ohmygame/client.js" and "./ohmygame/multiplayer.js"
import { init } from "@ohmygame/game-sdk";
import { createMultiplayerClient } from "@ohmygame/game-sdk/multiplayer";
import rules from "../server/rules.js"; // only for host and lockstep

const game = await init({
  allowLocalhost: ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname),
});
const client = createMultiplayerClient(
  game,
  {
    onStatus: (status) => {}, // idle | connecting | connected | reconnecting | closed | error
    onReady: (playerId, inviteCode) => {},
    onSnapshot: (snapshot) => render(snapshot),
    onCommandResult: (result) => {}, // { commandId, accepted, error? }
    onHost: (hosting) => {}, // host mode: this page started or stopped running the rules
    onMessage: (from, message) => {}, // another player's emit()
    onError: (error) => showError(error),
  },
  { rules }, // omit for built-in and owner modes
);

// For invite rooms: honor ?room=<code>, else try reconnect(), else let player create/join.
// For drop-in rooms: use client.quickPlay({ displayName }).
if (!(await client.reconnect())) await client.createRoom({ displayName });
```

| Call                                                                 | Notes                                                              |
| -------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `createRoom({ displayName })`                                        | Not in drop-in rooms                                               |
| `joinRoom({ roomCode })`                                             | Join by invite code; fails when full                               |
| `quickPlay({ displayName })`                                         | Drop-in only: fullest open room, or a new one; retries room limits |
| `reconnect()`                                                        | Back to the seat saved in this browser; `false` when there is none |
| `publicRooms()`                                                      | Open public rooms                                                  |
| `leave()`, `dispose()`                                               | Leave the room; dispose also stops the client for good             |
| `sendCommand(type, payload?)`                                        | `start`, `restart`, `close`, `kick` (owner only), or `action`      |
| `status`, `playerId`, `roomCode`, `snapshot`, `hosting`, `confirmed` | Current values                                                     |
| `tickMs`                                                             | The room's tick: how often others' updates arrive at most          |
| `emit(message)`                                                      | One-off message to the room's other players; see below             |

Build invite links with `shareUrl({ room: inviteCode })` from `@ohmygame/game-sdk`,
never from `location`: a published game runs inside its OhMyGame page, which
passes the query on to the game.

Try `reconnect()` first on page load: one browser is one player across tabs
and refreshes. Starting: the room owner sends `client.sendCommand("start")` once
`players.min` players are connected; after a match ends, `sendCommand("restart")`.
Drop-in rooms start and restart on their own.

`client.emit({ emote: "wave" })` sends every other player in the room a small
JSON object (≤ 1024 chars), which arrives through `onMessage(from, message)`.
It works in every mode, also before the match starts, for emotes, quick phrases
or ready checks, and reaches the players in the same room; there is no channel
across rooms. Messages are not saved, so there is no chat history: a player who
is away, reloads or joins later misses them. A message never reaches the rules,
so the game itself changes through moves, inputs and actions; in lockstep,
pages get a message at different moments. More
than 5 a second throws `rate_limited`. The sender does not receive its own
message, so a chat adds its own line itself; check every field that arrives in
`onMessage`, since other pages send it. A game that wants chat history can keep it
as a move (`{ run, by: "any" }`) holding the last few dozen lines in `G`.

### Snapshot

```ts
snapshot.state = {
  phase: "lobby" | "playing" | "finished" | "closed",
  ownerId, currentPlayerId, turnDeadline,
  winnerPlayerId, winnerPlayerIds,     // empty winners after a finish means a draw
  players: [{ playerId, displayName, connected, x, y }],
  hostPlayerId?,                       // host mode
  game?,                               // the rules' G, or that player's playerView
};
```

Render from `snapshot.state`; never keep a second copy of the game state that
the page changes itself (owner mode's `setState` is the exception).

In OhMyGame's playtests (the page's URL has `ohmygamePlaytest=1`), the client
offers this page's room as `globalThis.__OHMYGAME_PLAYTEST__.snapshot()`, so
the agent can compare what every player's page received: `{ multiplayer: {
playerId, status, roomId, roomCode, sequence, confirmedSequence, phase,
ownerId, currentPlayerId, winnerPlayerId, players, game } }`. It is the room's
data, not where the page draws things. Note: if a starter template installed a
function on `window.__OHMYGAME_PLAYTEST__ = () => (...)`, the SDK skips
installing `.snapshot()`—remove that function or attach custom methods alongside
`.snapshot()` without replacing the object. `dispose()` removes the SDK's own hook.

### Turn-based rules (`host`)

```ts
// server/rules.ts
import { defineGame } from "@ohmygame/game-sdk/game";

export default defineGame({
  players: { min: 2, max: 4 },
  setup: (ctx, previous) => ({ remaining: 21, scores: previous?.scores ?? {} }),
  moves: {
    take: (G, _ctx, payload: { count?: number }) => {
      const count = payload?.count;
      if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > Math.min(3, G.remaining)) {
        throw new Error("Take 1 to 3 available stones."); // message reaches the player
      }
      G.remaining -= count;
    },
  },
  endIf: (G, ctx) =>
    G.remaining <= 0 ? { winners: [ctx.currentPlayer] } : undefined,
  turnSeconds: 60,
});
```

On the page: `client.moves.take({ count: 2 })`, typed from the rules. A normal
current-player move passes the turn unless it calls `ctx.setCurrentPlayer`;
`by: "owner"` and `by: "any"` moves keep the current turn by default. Add
`playerView(G, ctx, playerId)` to hide information such as hands from non-host peers.

### Realtime rules (`host` or `lockstep`)

```ts
import { defineRealtimeGame } from "@ohmygame/game-sdk/game";

export default defineRealtimeGame({
  players: { min: 1, max: 8 },
  tickMs: 100, // 20 to 1000; must match the manifest
  setup: (ctx) => ({
    snakes: Object.fromEntries(ctx.players.map((id) => [id, spawn(ctx)])),
  }),
  input: (value) => ({ dir: parseDir(value.dir) }), // throw to reject
  action: (value) => ({ boost: value.boost === true }),
  join: (G, ctx, playerId) => {
    G.snakes[playerId] = spawn(ctx);
  }, // seats taken mid-round
  leave: (G, ctx, playerId) => {
    delete G.snakes[playerId];
  },
  tick: (G, ctx, inputs, dt, actions) => {
    /* advance by dt seconds */
  },
  endIf: (G, ctx) => undefined,
});
```

- `client.sendInput(input)`: what the player holds now. Safe to call every
  frame; the SDK sends the latest about once a tick, and a change at once. A player who stops
  sending drops out of `inputs` after five ticks, so keep anything lasting (a
  heading) in `G`.
- `client.sendAction(action)`: something done once (fire, jump). Call once per
  press. Returns `false` when no room is connected; actions are never queued.
- Inputs and actions are plain JSON of at most 512 characters, without the key
  `inputId`. Too many messages close the connection (code 4002).

**Lockstep determinism.** Every page runs the same rules from the same seed and
must reach the same state:

- Use only `G`, `ctx`, `inputs`, `actions` and `dt`. No `Math.random`,
  `Date.now`, `performance.now`, DOM, or module-level mutable state.
- Avoid `Math.sin`, `Math.cos`, `Math.exp` and similar, whose last digits differ
  between browsers; prefer integers and grid positions.
- Iterate in a fixed order (`ctx.players`), not over object keys built in
  arrival order from outside the rules.

**Lockstep display.** The page runs ahead of the service so the player's own
input shows at once. `client.snapshot` is that guess, and other players in it
may jump when a frame corrects it. `client.confirmed` is the newest frame from
the service, a round trip behind but never corrected. To avoid jumps, draw the
local player from `client.snapshot` and other players from `client.confirmed`.
Collisions between players are then decided slightly later than they appear.

**Rules the service runs.** When a self-hosted service runs the realtime rules
itself, pass them anyway, `createMultiplayerClient(game, callbacks, { rules })`:
the SDK steps them with each input so the player's own moves show at once in
`client.snapshot`, and replays what the service has not read on each snapshot.
`client.confirmed` is the service's newest. Only inputs are predicted, not
actions; rules with `playerView` are not predicted.

### Testing rules

Test a game's own rules (`host` and `lockstep`) in memory with
`simulateRoom(rules, { players: ["a", "b"] })` from `@ohmygame/game-sdk/testing`:
the same code a room runs, a clock only the test moves, and seeded random
numbers. Check at least that legal moves are accepted, illegal ones and moves
out of turn are refused with a clear message, the match ends with the right
winners, each player's `view(id)` holds nothing hidden from them, timeouts do
what the rules say, and, for realtime rules, ticks, `join` and `leave`.

Register tests with `test(name, fn)` from the same module; a test fails when
it throws, for example from `node:assert`. In OhMyGame, put them in
`server/rules.test.ts` (or `.js`/`.mjs`), import from `../ohmygame/testing.js`
(or `../src/ohmygame/testing.js` for built projects), and run them with
`omg multiplayer test` (MCP: `multiplayer_test`).

```ts
test("moves take turns", () => {
  const room = simulateRoom(rules, { players: ["a", "b"] }).start();
  room.move("a", "take", { count: 2 });
  assert.throws(() => room.move("a", "take", { count: 1 }), /another player's turn/);
});
```

### Owner rooms (`owner`)

No shared rules. Each page simulates its own player like a single-player game.

```ts
client.setState({ x, y, dir }); // this player's public state, ≤ 4096 chars of JSON
const { players, shared } = client.snapshot.state.game; // players by playerId
const took = await client.updateShared([
  // all changes apply, or none
  { key: "food:3", expect: { x: 4, y: 7 } }, // remove only if it still holds this value
]);
client.emit({ hit: otherId }); // others receive it via onMessage
client.finishRound([winnerId]); // the first page to report decides
```

- Call `setState` whenever the player changes; only changed top-level keys are
  sent, at most once a tick. Split rarely-changing data into its own key.
- `updateShared` resolves `true` when applied, `false` when a condition failed,
  the round ended, or no answer came in 5 seconds. Use `expect` or
  `expectAbsent` for anything two players could take at once.
- Shared data: up to 256 keys, each value up to 1024 characters.
- Each page decides what happens to its own player (for example, its own death
  on a collision it sees). Screens may differ slightly.
- Every round starts with empty states and shared data; the round's first page
  seeds shared data (for example with `expectAbsent`).
- Faster for players who can connect directly, in owner deployments only:
  `createMultiplayerClient(game, callbacks, { p2p: true })` also sends states
  and `emit` messages straight to other pages
  over WebRTC, without waiting for the service's tick. Everything still goes through
  the service, so nothing changes for players who cannot connect (often office or
  mobile IPv4 networks). Players see each other's network addresses: turn it on
  only for fast-paced owner games. `client.peers` shows, by playerId,
  `"connecting"`, `"open"` or `"failed"`. States arrive sooner, not evenly: draw
  other players as below either way. Any deployment whose `adapterId` is not
  `"owner"`, built-in or custom rules (`"host"`, `"lockstep"`), ignores it: the
  game connects through the service only, and the console warns that
  p2p is for owner deployments. Remove `p2p` when a game's deployment changes from owner to
  anything else.

### Drawing other players smoothly

Other players' positions arrive at most once a tick (`client.tickMs`), and not
evenly: two can come almost together, then none for two ticks. Drawing each as it
arrives, or sliding toward each over a fixed time, makes them stop and jump; feed
them to a `Smoother` and draw what it gives each frame:

```ts
import { Smoother } from "./ohmygame/multiplayer.js";
const others = new Smoother({ intervalMs: client.tickMs });
// onSnapshot: for each other player, others.push(playerId, { x, y });
// every frame: const drawn = others.get(playerId); // { x, y }, or undefined at first
```

- `mode: "interpolate"` (default) draws one update behind along the exact path.
  `"extrapolate"` draws ahead along the last movement: sooner, but overshoots a
  player who stops. `"damped"` eases toward the newest update.
- `snapDistance` draws a jump larger than it, such as a respawn, at once;
  `angles: ["a"]` turns angle fields the short way round.
- Call `others.retain(ids)` with the players still in the room. Draw the local
  player from its own state, not through the Smoother.
- For movement in steps, such as a snake on a grid, queue each step a player's
  state reports and play the queue at the game's step rate, one step behind the
  newest; play faster while more than three wait, and on a large jump, such as a
  respawn, empty it and draw the new state at once.

## Errors

| Code                 | Typical cause and response                                              |
| -------------------- | ----------------------------------------------------------------------- |
| `not_configured`     | No `manifest.json`, or no `multiplayer`/`cloud` in it                   |
| `invalid_option`     | Bad argument, input too large, rules `tickMs` ≠ manifest `tickMs`       |
| `sign_in_required`   | Deployment is `account-required`; call `auth.signIn()`                  |
| `not_connected`      | Call made before the room is connected                                  |
| `busy`               | Another join is in progress, or 32 commands are pending                 |
| `unsupported`        | Not allowed by this room policy or environment (for example sign-in disabled) |
| `timeout`, `offline` | Show a retry                                                            |
| `room_limit`         | Service full; retry later                                               |
| `protocol_unsupported` | Game and multiplayer service share no protocol version; the message says which to update |
| `request_failed`     | The service refused, such as an expired invite code                     |
| `quota_exceeded`     | Too many saves, or a save too large                                     |
| `rate_limited`       | Too many requests; back off before retrying                             |
| `conflict`           | Data changed meanwhile, or leaderboard order mismatch                   |
| `connection_closed`  | Room closed or connection dropped; offer to rejoin                      |
| `cancelled`          | The player closed sign-in, or a newer call replaced this one            |
| `invalid_response`   | The service answered something unexpected                               |

## Local and published

- **In OhMyGame**: `omg sdk setup` (MCP: `sdk_setup`) adds saves and leaderboards and
  `omg multiplayer setup` (MCP: `multiplayer_setup`) adds rooms. Local preview injects
  the local game service; publishing rewrites the uploaded copy for the online service.
  Never hardcode production URLs in `manifest.json`.
- **Outside OhMyGame**: run the open-source service from this repository's
  `sdk/server` yourself (`ohmygame-server dev <game-directory>`, or
  `createMultiplayerServer` in your own code) and write `manifest.json` for it. OhMyGame accounts and OhMyGame's hosted
  service are available only to games published on OhMyGame.

## Checklist before finishing a change

- [ ] `init()` runs once, before anything else, and its errors are shown.
- [ ] `manifest.json` is copied to the build output and was not edited by hand.
- [ ] Rules use `ctx.random`/`ctx.now` and, for lockstep, are deterministic.
- [ ] A game's own rules have tests with `simulateRoom` for its moves, results and views.
- [ ] The page passes `rules` for `host` and `lockstep`, not for built-in or `owner`.
- [ ] `sendInput` is called every frame while input is held; `sendAction` once per press.
- [ ] The page handles `onError`, `connection_closed`, and tries `reconnect()` on load.
- [ ] Scores are submitted at the end of a run, not every frame.
