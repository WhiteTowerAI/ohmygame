// Copied from sdk/server/src/service.ts at 8dfa67abb by scripts/game-server.ts; don't edit, copy again.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import express from "express";
import { matchMaker, Server } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import {
  describeProtocolMismatch,
  isMultiplayerManifestConfig,
  isRecord,
  MULTIPLAYER_PROTOCOL_UNSUPPORTED_CODE,
  MULTIPLAYER_ROOM_LIMIT_CODE,
  multiplayerRoomType,
  negotiateProtocolVersion,
  sameMultiplayerConfig,
  type MultiplayerManifestConfig,
} from "@ohmygame/game-sdk/protocol";
import { MultiplayerAuth, type MultiplayerAuthOptions } from "./auth.ts";
import { RoomStore, type StoredRoom } from "./store.ts";
import { GameRoom, hashInviteCode, ROOM_IDLE_MS, ROUND_RESTART_MS, type RoomIdentity } from "./turn-room.ts";
import { resolveGameAdapter, type GameAdapter } from "./adapters.ts";
import { mountGameData, type GameDataOptions } from "./game-data-routes.ts";
import { HOST_MESSAGE_MAX_BYTES } from "@ohmygame/game-sdk/host";
import { createLocalAccounts, mountGameDataViewer } from "./local-accounts.ts";
import { checkClientAddressOptions, clientAddress, normalizeForwardingHeaders, rateLimitAddress, trustForwardingHeaders, type ClientAddressOptions } from "./client-address.ts";
import { deploymentFor, isDeploymentRequest, type DeploymentRegistrationOptions } from "./deployment-registration.ts";
import { MemoryGameDataStore } from "./game-data.ts";

export interface MultiplayerServerOptions {
  deployments: MultiplayerManifestConfig[];
  auth: MultiplayerAuthOptions;
  databasePath: string;
  host?: string;
  port?: number;
  publicAddress?: string;
  maxRooms?: number;
  logger?: boolean;
  allowLocalhost?: boolean;
  adapters?: Record<string, GameAdapter>;
  /** Pause between drop-in rounds; tests shorten it. */
  roundRestartMs?: number;
  /** Cloud saves and leaderboards. Without it the service offers rooms only. */
  gameData?: GameDataOptions;
  /**
   * Whether the service allows new rooms and room lookups for this game. Defaults to
   * gameData.allowGame when configured, or every game otherwise.
   */
  allowGame?(gameId: string): boolean | Promise<boolean>;
  /**
   * Local development only, with allowLocalhost: a stand-in account service where anyone
   * signs in as a test player, and a page per game showing its saves and leaderboards at
   * /dev/games/:gameId. See local-accounts.ts.
   */
  localAccounts?: boolean;
  /**
   * How to find a request's real client behind a reverse proxy, for per-address limits.
   * Without it the service uses the connecting address and ignores forwarding headers.
   */
  clientAddress?: ClientAddressOptions;
  /**
   * Lets publishers register their games' deployments at publish time, kept with the
   * rooms. Without it only the deployments given here exist.
   */
  registration?: DeploymentRegistrationOptions;
}

/** Fixed windows are bounded with LRU eviction so high-cardinality traffic never fails closed globally. */
export class RateLimit {
  private readonly entries = new Map<string, { count: number; until: number }>();
  private readonly maxEntries: number;
  private readonly windowMs: number;

  constructor(maxEntries = 10_000, windowMs = 60_000) {
    this.maxEntries = maxEntries;
    this.windowMs = windowMs;
  }

  take(key: string, limit: number): boolean {
    const now = Date.now();
    let entry = this.entries.get(key);
    if (entry && entry.until > now) {
      this.entries.delete(key);
      this.entries.set(key, entry);
      return ++entry.count <= limit;
    }
    if (entry) this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    entry = { count: 1, until: now + this.windowMs };
    this.entries.set(key, entry);
    return entry.count <= limit;
  }
}

export function createMultiplayerServer(options: MultiplayerServerOptions) {
  const host = options.host ?? "0.0.0.0";
  const port = options.port ?? 43130;
  const maxRooms = options.maxRooms ?? 100;
  if (options.allowLocalhost && !["127.0.0.1", "::1", "localhost"].includes(host))
    throw new Error("Local multiplayer must listen on a loopback address.");
  if (!Number.isInteger(maxRooms) || maxRooms < 1)
    throw new Error("maxRooms must be a positive integer.");
  const deployments = new Map<string, MultiplayerManifestConfig>();
  for (const config of options.deployments) {
    if (
      !isMultiplayerManifestConfig(config, { allowLocalhost: options.allowLocalhost }) ||
      deployments.has(multiplayerRoomType(config))
    )
      throw new Error("Invalid or duplicate multiplayer deployment.");
    deployments.set(multiplayerRoomType(config), config);
    resolveGameAdapter(config, options.adapters);
  }
  if (options.localAccounts && !options.allowLocalhost) throw new Error("Local test accounts are only for a local service.");
  const localAccounts = options.localAccounts ? createLocalAccounts() : undefined;
  const addressing = options.clientAddress ?? {};
  checkClientAddressOptions(addressing);
  // Reuse the address resolved at the HTTP dispatch boundary before forwarding headers are normalized for Colyseus.
  const resolvedClientIp = new WeakMap<object, string>();
  const clientOf = (request: { headers: import("node:http").IncomingHttpHeaders; socket: { remoteAddress?: string } }) =>
    rateLimitAddress(resolvedClientIp.get(request) ?? clientAddress(request.headers, request.socket.remoteAddress, addressing));
  const auth = new MultiplayerAuth({ ...options.auth, ...(localAccounts ? { localAccountKey: localAccounts.publicKey } : {}) });
  const store = new RoomStore(options.databasePath);
  if (options.registration && !isMultiplayerManifestConfig(deploymentFor("check", { mode: "turn-based", adapterId: "host", maxClients: 2, roomPolicy: "invite-or-public", reconnectSeconds: 60 }, options.registration.publicUrl)))
    throw new Error("The registration publicUrl must be this service's HTTPS origin.");
  // Deployments publishers registered come back after a restart, like their rooms.
  for (const config of store.deployments()) {
    const key = multiplayerRoomType(config);
    if (deployments.has(key)) continue;
    try {
      resolveGameAdapter(config, options.adapters);
      deployments.set(key, config);
    } catch (cause) {
      console.error(`A registered deployment no longer has its rules: ${key}`, cause);
    }
  }
  store.prune(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const restoring = new Map<string, StoredRoom>();
  // Isolate rate-limit buckets so high-cardinality traffic on one surface cannot evict another.
  const buckets = new Map<string, RateLimit>();
  const rate = {
    take(key: string, limit: number): boolean {
      const colon = key.indexOf(":");
      const bucketName = colon > 0 ? key.slice(0, colon) : "default";
      let bucket = buckets.get(bucketName);
      if (!bucket) {
        bucket = new RateLimit();
        buckets.set(bucketName, bucket);
      }
      return bucket.take(key, limit);
    },
  };
  const activeRooms = new Set<string>();
  /** O(1) invite code index: `${roomType}\0${inviteCodeHash}` -> roomId, plus reverse index by roomId. */
  const inviteIndex = new Map<string, string>();
  const roomInviteKey = new Map<string, string>();
  const allowGame = options.allowGame ?? options.gameData?.allowGame;
  const isGameAllowed = async (gameId: string): Promise<boolean> => {
    if (!allowGame) return true;
    return Boolean(await allowGame(gameId));
  };
  const transport = new WebSocketTransport({
    // A hosting player's answers carry the room's state, and its views for each seat.
    maxPayload: HOST_MESSAGE_MAX_BYTES + 16 * 1024,
    pingInterval: 10_000,
    pingMaxRetries: 3,
    beforeUpgrade: (_request, context) =>
      rate.take(`ws:${rateLimitAddress(context.ip ?? "unknown")}`, 60)
        ? undefined
        : new Response("Too many connections", { status: 429 }),
  });
  // Upgrades carry the client address the service trusts, which the limit above reads.
  if (transport.server) trustForwardingHeaders(transport.server, addressing);
  let draining = false;
  let pruneGameData: (() => Promise<void>) | undefined;
  const server = new Server({
    transport,
    greet: false,
    gracefullyShutdown: false,
    ...(options.publicAddress ? { publicAddress: options.publicAddress } : {}),
    ...(options.logger === false ? { logger: false } : {}),
    express(app) {
      // Saves take larger bodies than room requests, so their routes parse their own.
      if (options.gameData) pruneGameData = mountGameData(app, options.gameData, auth, rate).prune;
      app.use(express.json({ limit: "16kb" }));
      localAccounts?.mount(app);
      if (options.allowLocalhost && options.gameData?.store instanceof MemoryGameDataStore)
        mountGameDataViewer(app, options.gameData.store);
      app.get("/healthz", (_request, response) =>
        response.status(draining ? 503 : 200).json({ ok: !draining }),
      );
      app.post("/v1/guests", (request, response) => {
        if (!rate.take(`guest:${clientOf(request)}`, 20)) {
          response.status(429).json({ error: "Too many guest sessions." });
          return;
        }
        // A returning guest sends their old token and stays the same guest.
        response.status(201).json(auth.issueGuest(bearer(request.headers.authorization)));
      });
      // A publisher registers the deployment their published game names.
      app.post("/v1/games/:gameId/deployments", async (request, response) => {
        const registration = options.registration;
        if (!registration) {
          response.status(404).json({ error: "This service does not take registrations." });
          return;
        }
        const gameId = String(request.params.gameId);
        const token = bearer(request.headers.authorization);
        const body = request.body as unknown;
        if (!isDeploymentRequest(body) || !/^[A-Za-z0-9_-]{1,100}$/.test(gameId)) {
          response.status(400).json({ error: "Send mode, adapterId, maxClients, roomPolicy and reconnectSeconds, and tickMs for a lockstep deployment." });
          return;
        }
        if (!rate.take(`register:${clientOf(request)}`, 20)) {
          response.status(429).json({ error: "Too many registrations." });
          return;
        }
        try {
          if (!token || !(await registration.verifyOwner(gameId, token))) {
            response.status(403).json({ error: "Only the game's publisher may register its deployments." });
            return;
          }
        } catch {
          response.status(503).json({ error: "The service cannot check the game's publisher right now. Try again shortly." });
          return;
        }
        const config = deploymentFor(gameId, body, registration.publicUrl);
        const key = multiplayerRoomType(config);
        const existing = deployments.get(key);
        if (existing) {
          response.json(existing);
          return;
        }
        if (store.deploymentCount(gameId) >= (registration.maxPerGame ?? 50)) {
          response.status(409).json({ error: "This game has registered its most deployments." });
          return;
        }
        try {
          if (!isMultiplayerManifestConfig(config)) throw new Error("The deployment settings are invalid.");
          resolveGameAdapter(config, options.adapters);
        } catch (cause) {
          response.status(400).json({ error: publicError(cause) });
          return;
        }
        store.saveDeployment(key, config);
        deployments.set(key, config);
        defineDeployment(config);
        response.status(201).json(config);
      });
      app.get(
        "/v1/games/:gameId/deployments/:deploymentId",
        (request, response) => {
          const config = deployments.get(multiplayerRoomType(request.params));
          if (!config) {
            response.status(404).json({ error: "Deployment not found." });
            return;
          }
          response.json(config);
        },
      );
      app.get("/v1/games/:gameId/rooms", async (request, response) => {
        const config = deployments.get(
          multiplayerRoomType({
            gameId: request.params.gameId,
            deploymentId: String(request.query.deploymentId ?? ""),
          }),
        );
        if (!config) {
          response.status(404).json({ error: "Deployment not found." });
          return;
        }
        try {
          if (!(await isGameAllowed(config.gameId))) {
            response.status(404).json({ error: "Game not found." });
            return;
          }
        } catch {
          response.status(503).json({ error: "The service cannot check this game right now. Try again shortly." });
          return;
        }
        if (config.roomPolicy === "invite-only") {
          response.json([]);
          return;
        }
        const rooms = await matchMaker.query({
          name: multiplayerRoomType(config),
          locked: false,
          private: false,
        });
        response.json(
          rooms.slice(0, 100).map((room) => ({
            roomId: room.roomId,
            clients: room.clients,
            maxClients: room.maxClients,
          })),
        );
      });
      app.post("/v1/games/:gameId/rooms", async (request, response) => {
        const body = request.body as unknown;
        const config =
          isRecord(body) && typeof body.deploymentId === "string"
            ? deployments.get(
                multiplayerRoomType({
                  gameId: request.params.gameId,
                  deploymentId: body.deploymentId,
                }),
              )
            : undefined;
        if (!config || !isRecord(body)) {
          response.status(400).json({ error: "Unknown game deployment." });
          return;
        }
        try {
          const reservation = await matchMaker.create(
            multiplayerRoomType(config),
            body,
            {
              token: bearer(request.headers.authorization),
              headers: new Headers(),
              ip: clientOf(request),
            },
          );
          response.status(201).json(reservation);
        } catch (cause) {
          const code = isRecord(cause) ? cause.code : undefined;
          const status =
            code === MULTIPLAYER_ROOM_LIMIT_CODE ? 503
            : code === MULTIPLAYER_PROTOCOL_UNSUPPORTED_CODE ? 426
            : 403;
          response.status(status).json({ error: publicError(cause) });
        }
      });
      app.post("/v1/rooms/resolve", async (request, response) => {
        const body = request.body as unknown;
        if (
          !isRecord(body) ||
          typeof body.gameId !== "string" ||
          typeof body.deploymentId !== "string" ||
          typeof body.roomCode !== "string"
        ) {
          response.status(400).json({ error: "Invalid invitation." });
          return;
        }
        const config = deployments.get(
          multiplayerRoomType({
            gameId: body.gameId,
            deploymentId: body.deploymentId,
          }),
        );
        if (!config) {
          response.status(404).json({ error: "Room not found." });
          return;
        }
        try {
          if (!(await isGameAllowed(config.gameId))) {
            response.status(404).json({ error: "Room not found." });
            return;
          }
        } catch {
          response.status(503).json({ error: "The service cannot check this game right now. Try again shortly." });
          return;
        }
        try {
          await auth.authenticate(bearer(request.headers.authorization), config);
          if (!rate.take(`resolve:${clientOf(request)}`, 30)) {
            response
              .status(429)
              .json({ error: "Too many invitation attempts." });
            return;
          }
          const code = body.roomCode.trim();
          if (/^[a-f0-9]{16}$/i.test(code)) {
            const roomType = multiplayerRoomType(config);
            const indexed = inviteIndex.get(`${roomType}\u0000${hashInviteCode(code)}`);
            if (indexed && activeRooms.has(indexed)) {
              response.json({ roomId: indexed });
              return;
            }
          }
          response.status(404).json({ error: "Room not found." });
        } catch {
          response
            .status(403)
            .json({ error: "A valid player token is required." });
        }
      });
      app.get("/v1/rooms/:roomId/snapshot", async (request, response) => {
        try {
          const room = await matchMaker
            .query({ roomId: request.params.roomId })
            .then((rooms) => rooms[0]);
          const config = room && deployments.get(room.name);
          if (!config || !(await isGameAllowed(config.gameId))) {
            response.status(404).json({ error: "Room not found." });
            return;
          }
          const identity = await auth.authenticate(bearer(request.headers.authorization), config);
          response.json(
            await matchMaker.remoteRoomCall(
              room!.roomId,
              "authorizedSnapshot",
              [identity.userId],
            ),
          );
        } catch {
          response.status(403).json({ error: "Room membership is required." });
        }
      });
      // JSON error handler so malformed JSON or oversized bodies return JSON rather than Express HTML.
      app.use((cause: unknown, _request: express.Request, response: express.Response, next: express.NextFunction) => {
        if (response.headersSent) return next(cause);
        const status =
          isRecord(cause) && typeof cause.status === "number" && cause.status >= 400 && cause.status < 600
            ? cause.status
            : 500;
        const code = status === 413 ? "quota_exceeded" : "invalid_request";
        const message =
          status === 413
            ? "The request body is too large."
            : status === 400
              ? "The request body must be valid JSON."
              : "The request failed.";
        if (status === 500) console.error(cause);
        response.status(status).json({ error: message, code });
      });
    },
  });
  /** Rules a local playtest registered with its deployment, by room type. */
  const localAdapters = new Map<string, GameAdapter>();
  function defineDeployment(config: MultiplayerManifestConfig) {
    const roomType = multiplayerRoomType(config);
    const releaseRoom = (roomId: string) => {
      activeRooms.delete(roomId);
      const key = roomInviteKey.get(roomId);
      if (key !== undefined) {
        roomInviteKey.delete(roomId);
        if (inviteIndex.get(key) === roomId) inviteIndex.delete(key);
      }
    };
    class DeploymentRoom extends GameRoom {
      protected services = {
        config,
        store,
        restoring,
        // Read when each room opens, so a local playtest's reloaded rules reach new rooms.
        adapter: localAdapters.get(roomType) ?? resolveGameAdapter(config, options.adapters),
        reserve: (roomId: string) => {
          if (activeRooms.size >= maxRooms) return false;
          activeRooms.add(roomId);
          return true;
        },
        release: releaseRoom,
        onInvite: (roomId: string, inviteCodeHash: string) => {
          const key = `${roomType}\u0000${inviteCodeHash}`;
          roomInviteKey.set(roomId, key);
          inviteIndex.set(key, roomId);
        },
        roundRestartMs: options.roundRestartMs ?? ROUND_RESTART_MS,
        ...(options.gameData ? { results: { store: options.gameData.store, allowGame: options.gameData.allowGame } } : {}),
      };
      static async onAuth(token: string, value: unknown) {
        if (
          !isRecord(value) ||
          value.gameId !== config.gameId ||
          value.deploymentId !== config.deploymentId
        )
          throw new Error("The game deployment does not match.");
        const protocolVersion = negotiateProtocolVersion(value);
        if (protocolVersion === undefined)
          throw Object.assign(new Error(describeProtocolMismatch(value)), { code: MULTIPLAYER_PROTOCOL_UNSUPPORTED_CODE });
        const identity = await auth.authenticate(token, config);
        if (!rate.take(`player:${identity.userId}`, 60))
          throw new Error("Too many room requests.");
        if (!(await isGameAllowed(config.gameId)))
          throw new Error("This game is not published.");
        // A reconnection keeps the auth, so the room speaks the same version to it again.
        return { ...identity, protocolVersion } satisfies RoomIdentity;
      }
    }
    server
      .define(roomType, DeploymentRoom)
      // Quick play fills the fullest open room first, so players gather instead of spreading out.
      .sortBy({ clients: -1 })
      .on("dispose", (room) => releaseRoom(room.roomId));
  }
  for (const config of deployments.values()) defineDeployment(config);
  let started = false;
  let closed = false;
  let pruneTimer: ReturnType<typeof setInterval> | undefined;
  return {
    server,
    host,
    /**
     * Local testing only. adapter is the game's own rules for config.adapterId; registering
     * the same deployment again with new rules applies them to rooms opened afterwards.
     */
    registerLocalDeployment(config: MultiplayerManifestConfig, adapter?: GameAdapter) {
      if (!options.allowLocalhost || !isMultiplayerManifestConfig(config, { allowLocalhost: true }))
        throw new Error("Dynamic registration is only available for local testing.");
      const key = multiplayerRoomType(config);
      const previous = deployments.get(key);
      if (previous && !sameMultiplayerConfig(previous, config)) throw new Error("A deployment is immutable. Use a new deployment ID.");
      // Checks the seats and mode the same way as a deployment registered at startup.
      resolveGameAdapter(config, adapter ? { ...options.adapters, [config.adapterId ?? ""]: adapter } : options.adapters);
      if (adapter) localAdapters.set(key, adapter);
      if (previous) return;
      deployments.set(key, config);
      defineDeployment(config);
    },
    get port(): number {
      const address = transport.server?.address();
      return typeof address === "object" && address ? address.port : port;
    },
    async start() {
      if (started) return;
      await server.listen(port, host);
      // Wrap HTTP dispatch in a single boundary AFTER Colyseus binds its /matchmake router so
      // rate limiting, draining, trusted forwarding headers, and /matchmake body caps apply uniformly.
      if (transport.server) {
        const httpServer = transport.server;
        const downstream = httpServer.listeners("request").slice() as ((req: IncomingMessage, res: ServerResponse) => void)[];
        httpServer.removeAllListeners("request");
        httpServer.on("request", (request: IncomingMessage, response: ServerResponse) => {
          const trustedIp = normalizeForwardingHeaders(request, addressing);
          resolvedClientIp.set(request, trustedIp);
          response.setHeader("Access-Control-Allow-Origin", "*");
          response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
          response.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
          response.setHeader("Cache-Control", "no-store");
          if (request.method === "OPTIONS") {
            response.statusCode = 204;
            response.end();
            return;
          }
          if (!rate.take(`http:${rateLimitAddress(trustedIp)}`, 240)) {
            response.statusCode = 429;
            response.setHeader("Content-Type", "application/json");
            response.end(JSON.stringify({ error: "Too many requests." }));
            return;
          }
          if (draining && request.method !== "GET") {
            response.statusCode = 503;
            response.setHeader("Content-Type", "application/json");
            response.end(JSON.stringify({ error: "The service is restarting." }));
            return;
          }
          if (request.url?.startsWith("/matchmake/")) {
            const declared = Number(request.headers["content-length"] ?? 0);
            if (Number.isFinite(declared) && declared > 32 * 1024) {
              response.statusCode = 413;
              response.setHeader("Content-Type", "application/json");
              response.end(JSON.stringify({ error: "Matchmaking request too large." }));
              return;
            }
          }
          for (const handler of downstream) handler.call(httpServer, request, response);
        });
      }
      started = true;
      const runPeriodicPrune = () => {
        store.prune(Date.now() - 7 * 24 * 60 * 60 * 1000, activeRooms);
        if (pruneGameData) void pruneGameData();
      };
      if (pruneGameData) void pruneGameData();
      pruneTimer = setInterval(runPeriodicPrune, 60 * 60 * 1000);
      pruneTimer.unref();
      for (const record of store.rooms()) {
        if (record.snapshot.state.phase === "closed") continue;
        const config = deployments.get(multiplayerRoomType(record.config));
        if (!config || !sameMultiplayerConfig(config, record.config))
          throw new Error(
            "A saved deployment was removed or changed. Keep immutable deployment entries until their rooms expire.",
          );
        if (
          record.config.mode === "realtime" ||
          Date.now() - record.updatedAt > ROOM_IDLE_MS
        ) {
          record.snapshot.state.phase = "closed";
          record.snapshot.sequence++;
          record.snapshot.serverTime = new Date().toISOString();
          store.save(record);
        } else {
          if (activeRooms.size >= maxRooms)
            throw new Error(
              "The room limit is lower than the number of rooms to restore.",
            );
          const restoreToken = randomUUID();
          restoring.set(restoreToken, record);
          await matchMaker.createRoom(multiplayerRoomType(config), {
            restoreToken,
          });
        }
      }
    },
    async stop() {
      if (closed) return;
      closed = true;
      draining = true;
      clearInterval(pruneTimer);
      if (started) {
        await server.gracefullyShutdown(false);
        started = false;
      }
      store.close();
      await options.gameData?.store.close();
    },
  };
}
function bearer(header: string | undefined): string | undefined {
  return header?.startsWith("Bearer ") ? header.slice(7) : undefined;
}
function publicError(cause: unknown): string {
  return cause instanceof Error ? cause.message : "The room request failed.";
}
