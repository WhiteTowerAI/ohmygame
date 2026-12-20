import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@colyseus/sdk";
import { describe, expect, it, vi } from "vitest";
import { HOST_ADAPTER_ID, HostLoop, mergeHostState, runHostRequest } from "@ohmygame/game-sdk/host";
import { MultiplayerClient } from "@ohmygame/game-sdk/multiplayer";
import { compileGame, createMultiplayerServer, defineGame, defineRealtimeGame } from "@ohmygame/server";
import type { LockstepFrame, MultiplayerGameState, MultiplayerManifestConfig } from "@ohmygame/game-sdk/protocol";
import { LockstepRunner } from "../game-sdk/src/lockstep.js";
import { OwnPrediction } from "../game-sdk/src/prediction.js";
import { createBuiltInAdapter } from "@ohmygame/games";

function room(phase: MultiplayerGameState["phase"]): MultiplayerGameState {
  return {
    phase,
    ownerId: "a",
    currentPlayerId: "a",
    winnerPlayerId: "",
    turnDeadline: 1000,
    players: [
      { playerId: "a", displayName: "A", connected: true, x: 0, y: 0 },
      { playerId: "b", displayName: "B", connected: false, x: 0, y: 0 },
    ],
    game: { score: 0 },
  };
}

describe("hosted rules", () => {
  it("takes only the game's part of a hosting player's answer", () => {
    const forged: MultiplayerGameState = {
      ...room("finished"),
      ownerId: "intruder",
      currentPlayerId: "b",
      winnerPlayerId: "intruder",
      winnerPlayerIds: ["a", "intruder"],
      players: [
        { playerId: "a", displayName: "Renamed", connected: false, x: 7, y: 8 },
        { playerId: "intruder", displayName: "Intruder", connected: true, x: 1, y: 1 },
      ],
      game: { score: 99 },
    };
    const merged = mergeHostState(forged, room("playing"), room("playing"));
    // Seats, names, connections and the owner stay the room's; winners must hold a seat.
    expect(merged.ownerId).toBe("a");
    expect(merged.players).toEqual([
      { playerId: "a", displayName: "A", connected: true, x: 7, y: 8 },
      { playerId: "b", displayName: "B", connected: false, x: 0, y: 0 },
    ]);
    expect(merged.winnerPlayerIds).toEqual(["a"]);
    expect(merged.winnerPlayerId).toBe("");
    expect(merged).toMatchObject({ phase: "finished", currentPlayerId: "b", game: { score: 99 } });

    // A host cannot close the room, and the room's own phase change wins over a late answer.
    expect(mergeHostState({ ...forged, phase: "closed" }, room("playing"), room("playing")).phase).toBe("playing");
    expect(mergeHostState(forged, room("lobby"), room("playing")).phase).toBe("lobby");
    // A realtime tick changes the phase only while a round plays.
    expect(mergeHostState(forged, room("playing")).phase).toBe("finished");
    expect(mergeHostState({ ...forged, phase: "playing" }, room("finished")).phase).toBe("finished");
  });

  it("applies a command as the service would, with its seat check and the rules' refusal", () => {
    const adapter = compileGame(defineGame({
      players: { min: 2, max: 2 },
      setup: () => ({ moves: 0 }),
      moves: { go: (G: { moves: number }) => void G.moves++ },
    }));
    const lobby = { ...room("lobby"), currentPlayerId: "" };
    delete lobby.game;
    const start = { commandId: "s", expectedSequence: 0, type: "start" as const };
    expect(runHostRequest(adapter, { requestId: "1", kind: "command", playerId: "a", command: start, state: lobby, now: 0 }, false))
      .toEqual({ requestId: "1", error: "This game needs exactly 2 connected players to start." });
    const both = { ...lobby, players: lobby.players.map((player) => ({ ...player, connected: true })) };
    const started = runHostRequest(adapter, { requestId: "2", kind: "command", playerId: "a", command: start, state: both, now: 0 }, false);
    expect(started.state).toMatchObject({ phase: "playing", currentPlayerId: "a", game: { moves: 0 } });
    const late = runHostRequest(adapter, {
      requestId: "3",
      kind: "command",
      playerId: "b",
      command: { commandId: "g", expectedSequence: 1, type: "action", payload: { action: "go" } },
      state: started.state!,
      now: 0,
    }, false);
    expect(late).toEqual({ requestId: "3", error: "It is another player's turn." });
  });

  it("shows each tick of its loop at once and makes up ticks a held-back timer missed", () => {
    vi.useFakeTimers();
    try {
      const adapter = compileGame(defineRealtimeGame({
        players: { min: 1, max: 2 },
        tickMs: 100,
        setup: () => ({ ticks: 0 }),
        input: (value) => ({ go: value.go === true }),
        tick: (G: { ticks: number }) => void G.ticks++,
      }));
      const sent: number[] = [];
      const shown: number[] = [];
      const ticks = (state: MultiplayerGameState) => (state.game as { ticks: number }).ticks;
      const loop = new HostLoop(adapter, 100, false, (state) => sent.push(ticks(state)), (state) => shown.push(ticks(state)));
      loop.start({ ...room("playing"), game: { ticks: 0 } });
      expect(shown).toEqual([0]);
      vi.advanceTimersByTime(200);
      expect(sent).toEqual([1, 2]);
      // The page's timer slept for most of a second, as a hidden page's does: the next
      // wake-up makes up the ticks, at most five, and sends only the result.
      vi.setSystemTime(Date.now() + 700);
      vi.advanceTimersByTime(100);
      expect(sent).toEqual([1, 2, 7]);
      expect(shown).toEqual([0, 1, 2, 7]);
      vi.advanceTimersByTime(100);
      expect(sent.at(-1)).toBe(8);
      loop.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("lockstep rules", () => {
  it("shows a player's own input before its frame arrives, and corrects a guess about others", () => {
    const adapter = compileGame(defineRealtimeGame({
      players: { min: 1, max: 2 },
      tickMs: 100,
      setup: (ctx) => ({ x: Object.fromEntries(ctx.players.map((id) => [id, 0])) as Record<string, number> }),
      input: (value) => ({ dx: Number(value.dx) }),
      tick(G: { x: Record<string, number> }, ctx, inputs) {
        for (const id of ctx.players) G.x[id]! += inputs[id]?.dx ?? 0;
      },
    }));
    let now = 0;
    const shown: Record<string, number>[] = [];
    const runner = new LockstepRunner(adapter, {
      show: (state) => shown.push({ ...(state.game as { x: Record<string, number> }).x }),
      finish: () => {},
      checkpoint: () => {},
      reporter: () => false,
      resync: () => {},
      ping: () => {},
      playerId: () => "b",
      every: () => () => {},
    }, () => now);
    const x = () => shown.at(-1)!;
    const start = { ...room("playing"), players: room("playing").players.map((player) => ({ ...player, connected: true })), seed: 7 };
    runner.sync({ round: 1, tickMs: 100, start: { state: start, startedAt: 0 }, frames: [] });
    // Frames arrive 50 ms after the service sends them; player a holds dx 1 from frame 1.
    const frame = (n: number, inputs: LockstepFrame["inputs"], acks?: LockstepFrame["acks"]) => {
      now = n * 100 + 50;
      runner.receive({ round: 1, frame: n, inputs, ...(acks ? { acks } : {}) });
    };
    frame(1, { a: { dx: 1 } }, { a: 0 });
    frame(2, { a: { dx: 1 } });
    // Before the round trip is known, the page shows the newest frame.
    expect(x()).toEqual({ a: 2, b: 0 });
    runner.pong(now - 100);
    expect(runner.roundTrip).toBe(100);
    // Now it runs ahead to the frame an input sent now would count in: frame 3.
    expect((runner.shown!.game as { x: Record<string, number> }).x).toEqual({ a: 3, b: 0 });
    // b's input is for frame 4, and shows as soon as the page reaches it, before the service says so.
    expect(runner.input(0, { dx: 1 })).toEqual({ inputId: 0, frame: 4, input: { dx: 1 } });
    now = 330;
    expect((runner.shown!.game as { x: Record<string, number> }).x).toEqual({ a: 4, b: 1 });
    // The service counts it in frame 4 as asked: the frames agree with what was shown.
    frame(3, { a: { dx: 1 } });
    frame(4, { a: { dx: 1 }, b: { dx: 1 } }, { b: 0 });
    expect(runner.current!.game).toEqual({ x: { a: 4, b: 1 } });
    // a turned back in frame 5, which the guess could not know: the next frame corrects it.
    now = 520;
    expect((runner.shown!.game as { x: Record<string, number> }).x).toEqual({ a: 6, b: 3 });
    frame(5, { a: { dx: -1 }, b: { dx: 1 } }, { a: 1 });
    expect(x()).toEqual({ a: 2, b: 3 });
    // The service passes a's next input on as soon as it arrives, for frame 7: guessing up
    // to frame 8, the page turns a back at 7, so the frames that follow agree and nothing jumps.
    runner.receiveEarly({ round: 1, playerId: "a", inputId: 2, frame: 7, input: { dx: 1 } });
    now = 720;
    expect((runner.shown!.game as { x: Record<string, number> }).x).toEqual({ a: 4, b: 5 });
    frame(6, { a: { dx: -1 }, b: { dx: 1 } });
    frame(7, { a: { dx: 1 }, b: { dx: 1 } }, { a: 2 });
    expect(runner.current!.game).toEqual({ x: { a: 3, b: 4 } });
    expect(x()).toEqual({ a: 4, b: 5 });
  });

  it("caches predicted frames incrementally and coalesces bursts of early inputs", async () => {
    const baseAdapter = compileGame(defineRealtimeGame({
      players: { min: 1, max: 3 },
      tickMs: 100,
      setup: (ctx) => ({ x: Object.fromEntries(ctx.players.map((id) => [id, 0])) as Record<string, number> }),
      input: (value) => ({ dx: Number(value.dx) }),
      tick(G: { x: Record<string, number> }, ctx, inputs) {
        for (const id of ctx.players) G.x[id]! += inputs[id]?.dx ?? 0;
      },
    }));
    let steps = 0;
    const adapter = {
      ...baseAdapter,
      step: (...args: Parameters<NonNullable<typeof baseAdapter.step>>) => {
        steps++;
        return baseAdapter.step!(...args);
      },
    };
    let now = 0;
    let shows = 0;
    const runner = new LockstepRunner(adapter, {
      show: () => { shows++; },
      finish: () => {},
      checkpoint: () => {},
      reporter: () => false,
      resync: () => {},
      ping: () => {},
      playerId: () => "c",
      every: () => () => {},
    }, () => now);
    const start: MultiplayerGameState = {
      ...room("playing"),
      players: [
        { playerId: "a", displayName: "A", connected: true, x: 0, y: 0 },
        { playerId: "b", displayName: "B", connected: true, x: 0, y: 0 },
        { playerId: "c", displayName: "C", connected: true, x: 0, y: 0 },
      ],
      seed: 9,
    };
    runner.sync({ round: 1, tickMs: 100, start: { state: start, startedAt: 0 }, frames: [] });
    now = 150;
    runner.receive({ round: 1, frame: 1, inputs: { a: { dx: 1 } }, acks: { a: 0 } });
    runner.pong(now - 300); // 300 ms RTT -> 4 frames ahead
    steps = 0;
    // First read computes frames 2..4 (3 steps); repeated reads at same time hit cache (0 steps) without aliasing.
    const first = runner.shown!;
    expect(steps).toBe(3);
    expect(runner.shown).toEqual(first);
    expect(steps).toBe(3);
    (first.game as { x: Record<string, number> }).x.a = 9999;
    expect((runner.shown!.game as { x: Record<string, number> }).x.a).toBe(4);
    expect(steps).toBe(3);
    // Advancing one tick computes only 1 additional frame (frame 5), not all 4 from scratch.
    now = 250;
    const next = runner.shown!;
    expect(steps).toBe(4);
    expect((next.game as { x: Record<string, number> }).x.a).toBe(5);
    // Burst of early inputs from multiple players in the same turn triggers one coalesced show(),
    // while runner.shown reflects both immediately.
    shows = 0;
    runner.receiveEarly({ round: 1, playerId: "a", inputId: 1, frame: 4, input: { dx: -1 } });
    runner.receiveEarly({ round: 1, playerId: "b", inputId: 1, frame: 4, input: { dx: 2 } });
    expect((runner.shown!.game as { x: Record<string, number> }).x).toEqual({ a: 1, b: 4, c: 0 });
    expect(shows).toBe(0);
    await Promise.resolve();
    expect(shows).toBe(1);

    // An early input arriving at the exact predicted round-end frame (keep === predicted.length) clears predictedEnded.
    let endAt = 3;
    const endingAdapter: typeof adapter = {
      ...adapter,
      onRoundStart: (state) => ({ ...state, game: { n: 0 } }),
      step(state, inputs) {
        const cur = (state.game as { n: number }).n;
        const dx = (inputs.get("a")?.input.dx as number | undefined) ?? 0;
        const nextN = cur + 1 + dx;
        return { ...state, phase: nextN >= endAt ? "finished" : "playing", game: { n: nextN } };
      },
    };
    let endNow = 150;
    const endRunner = new LockstepRunner(endingAdapter, {
      show: () => {},
      finish: () => {},
      checkpoint: () => {},
      reporter: () => false,
      resync: () => {},
      ping: () => {},
      playerId: () => "c",
      every: () => () => {},
    }, () => endNow);
    endRunner.sync({ round: 1, tickMs: 100, start: { state: { ...start, game: { n: 0 } }, startedAt: 0 }, frames: [] });
    endRunner.receive({ round: 1, frame: 1, inputs: {}, acks: {} }); // n = 1
    endRunner.pong(endNow - 300); // target frame = 4
    // Frame 2 -> n=2 (cached, length 1), frame 3 -> n=3 (finished -> predictedEnded = true).
    expect((endRunner.shown!.game as { n: number }).n).toBe(2);
    // Early input at frame 3 (keep = 3 - 2 = 1 === predicted.length) prevents finishing (dx = -0.5 -> frame 3: 2.5, frame 4: 3).
    endAt = 3.5;
    endRunner.receiveEarly({ round: 1, playerId: "a", inputId: 1, frame: 3, input: { dx: -0.5 } });
    expect((endRunner.shown!.game as { n: number }).n).toBe(3);
  });
});

describe("per-seat snapshot.delta for playerView realtime rooms", () => {
  it("streams per-seat deltas while isolating private views on both server-run and hosted realtime rooms", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-seat-delta-"));
    const rules = defineRealtimeGame({
      players: { min: 2, max: 2 },
      tickMs: 40,
      setup: (ctx) => ({
        tick: 0,
        secrets: Object.fromEntries(ctx.players.map((id, index) => [id, `secret-${index}`])),
        pos: Object.fromEntries(ctx.players.map((id) => [id, 0])),
      }),
      input: (value) => ({ dx: Number(value.dx ?? 0) }),
      tick(G: { tick: number; secrets: Record<string, string>; pos: Record<string, number> }, ctx, inputs) {
        G.tick++;
        for (const id of ctx.players) G.pos[id] = (G.pos[id] ?? 0) + (inputs[id]?.dx ?? 0);
      },
      join(G, _ctx, id) {
        G.secrets[id] = `secret-${Object.keys(G.secrets).length}`;
        G.pos[id] = 0;
      },
      playerView: (G, _ctx, playerId) => ({
        tick: G.tick,
        pos: G.pos,
        mySecret: playerId ? G.secrets[playerId] : undefined,
      }),
    });
    const service = createMultiplayerServer({
      deployments: [
        {
          enabled: true,
          mode: "realtime",
          gameId: "fog-game",
          deploymentId: "fog-v1",
          protocolVersion: 1,
          serverUrl: "http://127.0.0.1:1",
          authPolicy: "anonymous",
          roomPolicy: "drop-in",
          maxClients: 2,
          reconnectSeconds: 5,
          adapterId: "fog",
        },
        {
          enabled: true,
          mode: "realtime",
          gameId: "fog-host",
          deploymentId: "fog-host-v1",
          protocolVersion: 1,
          serverUrl: "http://127.0.0.1:1",
          authPolicy: "anonymous",
          roomPolicy: "drop-in",
          maxClients: 2,
          reconnectSeconds: 5,
          adapterId: HOST_ADAPTER_ID,
        },
      ],
      adapters: { fog: compileGame(rules) },
      auth: { guestSecret: "b".repeat(32) },
      databasePath: path.join(directory, "rooms.sqlite"),
      host: "127.0.0.1",
      port: 0,
      allowLocalhost: true,
      logger: false,
    });
    await service.start();
    const serverUrl = `http://127.0.0.1:${service.port}`;
    const clients: MultiplayerClient[] = [];
    try {
      // 1. Server-run realtime playerView room: wrap transport to count raw snapshot vs snapshot.delta frames.
      const counts = new Map<string, { full: number; delta: number }>();
      const makeClient = (label: string, manifest: MultiplayerManifestConfig, withRules?: typeof rules) => {
        const transport = new Client(serverUrl);
        const origJoinOrCreate = transport.joinOrCreate.bind(transport);
        const origJoinById = transport.joinById.bind(transport);
        counts.set(label, { full: 0, delta: 0 });
        const wrap = async <T extends { onMessage: (type: string, cb: (v: unknown) => void) => unknown }>(promise: Promise<T>): Promise<T> => {
          const r = await promise;
          r.onMessage("snapshot", () => { counts.get(label)!.full++; });
          r.onMessage("snapshot.delta", () => { counts.get(label)!.delta++; });
          return r;
        };
        transport.joinOrCreate = ((...args: Parameters<typeof origJoinOrCreate>) => wrap(origJoinOrCreate(...args))) as typeof transport.joinOrCreate;
        transport.joinById = ((...args: Parameters<typeof origJoinById>) => wrap(origJoinById(...args))) as typeof transport.joinById;
        const client = new MultiplayerClient({
          manifest,
          transport,
          allowLocalhost: true,
          ...(withRules ? { rules: withRules } : {}),
        });
        clients.push(client);
        return client;
      };

      const serverManifest: MultiplayerManifestConfig = {
        enabled: true,
        mode: "realtime",
        gameId: "fog-game",
        deploymentId: "fog-v1",
        protocolVersion: 1,
        serverUrl,
        authPolicy: "anonymous",
        roomPolicy: "drop-in",
        maxClients: 2,
        reconnectSeconds: 5,
        adapterId: "fog",
      };
      const p1 = makeClient("p1", serverManifest);
      const p2 = makeClient("p2", serverManifest);
      await p1.quickPlay({ displayName: "P1" });
      await p2.quickPlay({ displayName: "P2" });
      await vi.waitFor(() => expect(p1.snapshot?.state.phase).toBe("playing"));
      await vi.waitFor(() => expect(p2.snapshot?.state.phase).toBe("playing"));
      p1.sendInput({ dx: 2 });
      p2.sendInput({ dx: 5 });
      await vi.waitFor(() => expect((p1.snapshot?.state.game as { tick?: number })?.tick ?? 0).toBeGreaterThanOrEqual(4));
      await vi.waitFor(() => expect((p2.snapshot?.state.game as { tick?: number })?.tick ?? 0).toBeGreaterThanOrEqual(4));

      // Both clients received per-seat snapshot.delta frames, not full snapshots per tick.
      expect(counts.get("p1")!.delta).toBeGreaterThanOrEqual(3);
      expect(counts.get("p2")!.delta).toBeGreaterThanOrEqual(3);
      expect(counts.get("p1")!.full).toBeLessThanOrEqual(3);
      expect(counts.get("p2")!.full).toBeLessThanOrEqual(3);
      // Each seat sees only its own secret and never the other seat's secret.
      const g1 = p1.snapshot!.state.game as { mySecret: string; secrets?: unknown; pos: Record<string, number> };
      const g2 = p2.snapshot!.state.game as { mySecret: string; secrets?: unknown; pos: Record<string, number> };
      expect(g1.mySecret).toBe("secret-0");
      expect(g2.mySecret).toBe("secret-1");
      expect(g1.secrets).toBeUndefined();
      expect(g2.secrets).toBeUndefined();
      expect(g1.pos[p1.playerId!]).toBeGreaterThan(0);
      expect(g2.pos[p2.playerId!]).toBeGreaterThan(0);

      // 2. Hosted realtime playerView room: guest receives per-seat snapshot.delta frames with isolated view.
      const hostManifest: MultiplayerManifestConfig = {
        ...serverManifest,
        gameId: "fog-host",
        deploymentId: "fog-host-v1",
        adapterId: HOST_ADAPTER_ID,
      };
      const h1 = makeClient("h1", hostManifest, rules);
      const h2 = makeClient("h2", hostManifest, rules);
      await h1.quickPlay({ displayName: "H1" });
      await h2.quickPlay({ displayName: "H2" });
      await vi.waitFor(() => expect((h2.snapshot?.state.game as { tick?: number })?.tick ?? 0).toBeGreaterThanOrEqual(4), { timeout: 3000 });
      expect(counts.get("h2")!.delta).toBeGreaterThanOrEqual(3);
      expect((h2.snapshot!.state.game as { mySecret: string; secrets?: unknown }).mySecret).toBe("secret-1");
      expect((h2.snapshot!.state.game as { secrets?: unknown }).secrets).toBeUndefined();
    } finally {
      for (const client of clients) client.dispose();
      await service.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("lockstep actions", () => {
  it("shows a player's own action before its frame arrives, once, and drops one no frame carries", () => {
    const adapter = compileGame(defineRealtimeGame({
      players: { min: 1, max: 2 },
      tickMs: 100,
      setup: () => ({ jumps: {} as Record<string, number> }),
      input: () => ({}),
      action: (value) => ({ jump: value.jump === true }),
      tick(G: { jumps: Record<string, number> }, _ctx, _inputs, _dt, actions) {
        for (const { playerId } of actions) G.jumps[playerId] = (G.jumps[playerId] ?? 0) + 1;
      },
    }));
    let now = 0;
    const runner = new LockstepRunner(adapter, {
      show: () => {},
      finish: () => {},
      checkpoint: () => {},
      reporter: () => false,
      resync: () => {},
      ping: () => {},
      playerId: () => "b",
      every: () => () => {},
    }, () => now);
    const jumps = () => (runner.shown!.game as { jumps: Record<string, number> }).jumps;
    const start = { ...room("playing"), players: room("playing").players.map((player) => ({ ...player, connected: true })), seed: 7 };
    runner.sync({ round: 1, tickMs: 100, start: { state: start, startedAt: 0 }, frames: [] });
    const frame = (n: number, actions?: LockstepFrame["actions"]) => {
      now = n * 100 + 50;
      runner.receive({ round: 1, frame: n, inputs: {}, ...(actions ? { actions } : {}) });
    };
    frame(1);
    frame(2);
    runner.pong(now - 100);
    // Sent now, the jump counts in frame 4, which the page shows from 330 ms.
    runner.action({ jump: true });
    expect(jumps()).toEqual({});
    now = 330;
    expect(jumps()).toEqual({ b: 1 });
    frame(3);
    frame(4, [{ playerId: "b", action: { jump: true } }]);
    // The frame carried it: the guess does not count it a second time.
    expect(runner.current!.game).toEqual({ jumps: { b: 1 } });
    now = 520;
    expect(jumps()).toEqual({ b: 1 });
    // A jump no frame carries within the furthest the page runs ahead was refused.
    runner.action({ jump: true });
    now = 720;
    expect(jumps()).toEqual({ b: 2 });
    for (let n = 5; n <= 17; n++) frame(n);
    expect(jumps()).toEqual({ b: 1 });
  });
});

describe("predicting a player's own moves in a room the service runs", () => {
  const snapshot = (sequence: number, x: number, acks?: number[]) => ({
    roomId: "r", gameId: "g", deploymentId: "d", mode: "realtime" as const, sequence, serverTime: new Date().toISOString(),
    state: { ...room("playing"), players: [{ playerId: "a", displayName: "A", connected: true, x, y: 50 }] },
    ...(acks ? { acks } : {}),
  });

  it("steps each input at once, and replays the ones the service has not read on its snapshots", () => {
    // Roam walks 12 units a second: 0.6 a 50 ms tick.
    const prediction = new OwnPrediction(createBuiltInAdapter("roam"), { playerId: () => "a", tickMs: () => 50 });
    prediction.confirm(snapshot(1, 50));
    prediction.sent(0, { x: 1, y: 0 });
    prediction.sent(1, { x: 1, y: 0 });
    expect(prediction.state!.players[0]!.x).toBeCloseTo(51.2);
    // The service read input 0; input 1 is replayed on its position.
    prediction.confirm(snapshot(2, 50.6, [0]));
    expect(prediction.state!.players[0]!.x).toBeCloseTo(51.2);
    // Where the service disagrees, its position wins.
    prediction.confirm(snapshot(3, 50.5, [0]));
    expect(prediction.state!.players[0]!.x).toBeCloseTo(51.1);
    prediction.confirm(snapshot(4, 51.1, [1]));
    expect(prediction.state!.players[0]!.x).toBeCloseTo(51.1);
    // A snapshot without acks, such as a seat taken, keeps the last one.
    prediction.sent(2, { x: 1, y: 0 });
    prediction.confirm(snapshot(5, 51.1));
    expect(prediction.state!.players[0]!.x).toBeCloseTo(51.7);
    // Outside a round nothing is guessed.
    prediction.confirm({ ...snapshot(6, 51.1), state: { ...snapshot(6, 51.1).state, phase: "finished" } });
    expect(prediction.state!.phase).toBe("finished");
  });
});
