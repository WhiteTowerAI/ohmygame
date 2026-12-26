import pg from "pg";
import { MATCH_BOARD_PREFIX, type LeaderboardOrder } from "@ohmygame/game-sdk/cloud-protocol";
import { better, ConflictError, orderConflict, publicPlayerId, QuotaError, type ServerStore } from "./game-data.js";

/**
 * Each migration runs once, in order, inside a transaction; ohmygame_schema records the
 * last one applied. Add new steps at the end and never change an applied one.
 */
const MIGRATIONS = [
  `CREATE TABLE ohmygame_saves (
     game_id text NOT NULL, player_id text NOT NULL, key text NOT NULL,
     value text NOT NULL, bytes integer NOT NULL, version integer NOT NULL, updated_at bigint NOT NULL,
     PRIMARY KEY (game_id, player_id, key));
   CREATE INDEX ohmygame_saves_player ON ohmygame_saves (player_id);
   CREATE TABLE ohmygame_boards (
     game_id text NOT NULL, board text NOT NULL, rank_order text NOT NULL CHECK (rank_order IN ('desc', 'asc')),
     PRIMARY KEY (game_id, board));
   CREATE TABLE ohmygame_scores (
     game_id text NOT NULL, board text NOT NULL, player_id text NOT NULL,
     name text NOT NULL, score double precision NOT NULL, at bigint NOT NULL, public boolean NOT NULL,
     PRIMARY KEY (game_id, board, player_id),
     FOREIGN KEY (game_id, board) REFERENCES ohmygame_boards ON DELETE CASCADE);
   CREATE INDEX ohmygame_scores_rank ON ohmygame_scores (game_id, board, public, score, at);
   CREATE INDEX ohmygame_scores_player ON ohmygame_scores (player_id);
   CREATE TABLE ohmygame_players (
     game_id text NOT NULL, player_id text NOT NULL, last_seen bigint NOT NULL,
     PRIMARY KEY (game_id, player_id));
   CREATE INDEX ohmygame_players_seen ON ohmygame_players (last_seen);`,
  `CREATE INDEX IF NOT EXISTS ohmygame_scores_rank_desc ON ohmygame_scores (game_id, board, score DESC, at ASC, player_id COLLATE "C" ASC) WHERE public;
   CREATE INDEX IF NOT EXISTS ohmygame_scores_rank_asc ON ohmygame_scores (game_id, board, score ASC, at ASC, player_id COLLATE "C" ASC) WHERE public;
   CREATE INDEX IF NOT EXISTS ohmygame_players_player ON ohmygame_players (player_id);`,
];

export interface PostgresGameDataStoreOptions {
  /** A postgres:// connection string, or an existing pool the store will not close. */
  connection: string | pg.Pool;
}

/** Cloud saves and leaderboards in Postgres, for a hosted game service. */
export class PostgresGameDataStore implements ServerStore {
  private readonly pool: pg.Pool;
  private readonly ownsPool: boolean;
  private ready?: Promise<void>;

  constructor(options: PostgresGameDataStoreOptions) {
    this.ownsPool = typeof options.connection === "string";
    this.pool = typeof options.connection === "string"
      ? new pg.Pool({ connectionString: options.connection, max: 10, connectionTimeoutMillis: 10_000 })
      : options.connection;
    if (this.ownsPool) {
      this.pool.on("error", (cause) => console.error("Postgres pool idle client error", cause));
    }
  }

  /** Creates or upgrades the tables. Every other call waits for it. */
  migrate(): Promise<void> {
    this.ready ??= this.transaction(async (client) => {
      // One service instance migrates at a time.
      await client.query("SELECT pg_advisory_xact_lock(4207311)");
      await client.query("CREATE TABLE IF NOT EXISTS ohmygame_schema (version integer NOT NULL)");
      const { rows } = await client.query<{ version: number }>("SELECT version FROM ohmygame_schema");
      let version = rows[0]?.version ?? 0;
      if (!rows.length) await client.query("INSERT INTO ohmygame_schema VALUES (0)");
      for (; version < MIGRATIONS.length; version++) {
        await client.query(MIGRATIONS[version]!);
        await client.query("UPDATE ohmygame_schema SET version = $1", [version + 1]);
      }
    }).catch((cause: unknown) => {
      this.ready = undefined;
      throw cause;
    });
    return this.ready;
  }

  async getSave(gameId: string, playerId: string, key: string) {
    const { rows } = await this.query<{ value: string; version: number; updated_at: string }>(
      "SELECT value, version, updated_at FROM ohmygame_saves WHERE game_id = $1 AND player_id = $2 AND key = $3",
      [gameId, playerId, key],
    );
    const row = rows[0];
    return row ? { key, value: JSON.parse(row.value) as unknown, version: row.version, updatedAt: Number(row.updated_at) } : undefined;
  }
  async listSaves(gameId: string, playerId: string) {
    const { rows } = await this.query<{ key: string; version: number; updated_at: string; bytes: number }>(
      `SELECT key, version, updated_at, bytes FROM ohmygame_saves WHERE game_id = $1 AND player_id = $2 ORDER BY key COLLATE "C"`,
      [gameId, playerId],
    );
    return rows.map((row) => ({ key: row.key, version: row.version, updatedAt: Number(row.updated_at), bytes: row.bytes }));
  }
  async putSave(gameId: string, playerId: string, key: string, value: string, options: { maxKeys: number; ifVersion?: number; now: number }) {
    await this.migrate();
    return this.transaction(async (client) => {
      // Serializes writes by one player to one game, so the key count and guest merges hold.
      await lockPlayerScope(client, gameId, [playerId]);
      const { rows } = await client.query<{ version: number }>(
        "SELECT version FROM ohmygame_saves WHERE game_id = $1 AND player_id = $2 AND key = $3",
        [gameId, playerId, key],
      );
      const current = rows[0]?.version;
      if (options.ifVersion !== undefined && options.ifVersion !== (current ?? 0))
        throw new ConflictError("The save changed since it was read.");
      if (current === undefined) {
        const count = await client.query<{ count: string }>(
          "SELECT count(*) FROM ohmygame_saves WHERE game_id = $1 AND player_id = $2",
          [gameId, playerId],
        );
        if (Number(count.rows[0]!.count) >= options.maxKeys) throw new QuotaError(`A player keeps at most ${options.maxKeys} saves in a game.`);
      }
      const version = (current ?? 0) + 1;
      await client.query(
        `INSERT INTO ohmygame_saves VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (game_id, player_id, key) DO UPDATE SET value = $4, bytes = $5, version = $6, updated_at = $7`,
        [gameId, playerId, key, value, Buffer.byteLength(value), version, options.now],
      );
      return { key, value: JSON.parse(value) as unknown, version, updatedAt: options.now };
    });
  }
  async deleteSave(gameId: string, playerId: string, key: string) {
    const result = await this.query("DELETE FROM ohmygame_saves WHERE game_id = $1 AND player_id = $2 AND key = $3", [gameId, playerId, key]);
    return (result.rowCount ?? 0) > 0;
  }
  async submitScore(gameId: string, board: string, score: { playerId: string; name: string; value: number; public: boolean; order?: LeaderboardOrder; now: number }) {
    await this.migrate();
    return this.transaction(async (client) => {
      await lockPlayerScope(client, gameId, [score.playerId]);
      await client.query("INSERT INTO ohmygame_boards VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [gameId, board, score.order ?? "desc"]);
      const { rows } = await client.query<{ rank_order: LeaderboardOrder }>(
        "SELECT rank_order FROM ohmygame_boards WHERE game_id = $1 AND board = $2",
        [gameId, board],
      );
      const order = rows[0]!.rank_order;
      if (score.order && order !== score.order) throw orderConflict(order);
      const existing = await client.query<{ score: number }>(
        "SELECT score FROM ohmygame_scores WHERE game_id = $1 AND board = $2 AND player_id = $3 FOR UPDATE",
        [gameId, board, score.playerId],
      );
      const previous = existing.rows[0]?.score;
      const improved = previous === undefined || better(order, score.value, previous);
      if (previous === undefined) {
        await client.query(
          "INSERT INTO ohmygame_scores VALUES ($1, $2, $3, $4, $5, $6, $7)",
          [gameId, board, score.playerId, score.name, score.value, score.now, score.public],
        );
      } else if (improved) {
        await client.query(
          "UPDATE ohmygame_scores SET name = $4, public = $5, score = $6, at = $7 WHERE game_id = $1 AND board = $2 AND player_id = $3",
          [gameId, board, score.playerId, score.name, score.public, score.value, score.now],
        );
      } else {
        await client.query(
          "UPDATE ohmygame_scores SET name = $4, public = $5 WHERE game_id = $1 AND board = $2 AND player_id = $3 AND (name IS DISTINCT FROM $4 OR public IS DISTINCT FROM $5)",
          [gameId, board, score.playerId, score.name, score.public],
        );
      }
      return { improved };
    });
  }
  async addScore(gameId: string, board: string, score: { playerId: string; name: string; delta: number; public: boolean; now: number }) {
    await this.migrate();
    await this.transaction(async (client) => {
      await lockPlayerScope(client, gameId, [score.playerId]);
      await client.query("INSERT INTO ohmygame_boards VALUES ($1, $2, 'desc') ON CONFLICT DO NOTHING", [gameId, board]);
      const { rows } = await client.query<{ rank_order: LeaderboardOrder }>(
        "SELECT rank_order FROM ohmygame_boards WHERE game_id = $1 AND board = $2",
        [gameId, board],
      );
      if (rows[0]!.rank_order !== "desc") throw orderConflict(rows[0]!.rank_order);
      await client.query(
        `INSERT INTO ohmygame_scores AS s VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (game_id, board, player_id) DO UPDATE SET
           name = EXCLUDED.name, public = EXCLUDED.public, score = s.score + EXCLUDED.score, at = EXCLUDED.at`,
        [gameId, board, score.playerId, score.name, score.delta, score.now, score.public],
      );
      await client.query(
        `INSERT INTO ohmygame_players VALUES ($1, $2, $3)
         ON CONFLICT (game_id, player_id) DO UPDATE SET last_seen = EXCLUDED.last_seen
         WHERE ohmygame_players.last_seen < EXCLUDED.last_seen`,
        [gameId, score.playerId, score.now],
      );
    });
  }
  async topScores(gameId: string, board: string, limit: number, offset: number) {
    const order = await this.order(gameId, board);
    if (!order) return [];
    const { rows } = await this.query<{ player_id: string; name: string; score: number; at: string }>(
      `SELECT player_id, name, score, at FROM ohmygame_scores
       WHERE game_id = $1 AND board = $2 AND public
       ORDER BY score ${order === "desc" ? "DESC" : "ASC"}, at ASC, player_id COLLATE "C" ASC LIMIT $3 OFFSET $4`,
      [gameId, board, limit, offset],
    );
    return rows.map((row, index) => ({ rank: offset + index + 1, playerId: publicPlayerId(row.player_id), name: row.name, score: row.score, at: Number(row.at) }));
  }
  async playerScore(gameId: string, board: string, playerId: string) {
    const order = await this.order(gameId, board);
    if (!order) return undefined;
    const ahead = order === "desc" ? "o.score > s.score" : "o.score < s.score";
    const { rows } = await this.query<{ score: number; at: string; public: boolean; ahead: string }>(
      `SELECT s.score, s.at, s.public,
         (SELECT count(*) FROM ohmygame_scores o
          WHERE o.game_id = s.game_id AND o.board = s.board AND o.public AND o.player_id <> s.player_id
            AND (${ahead} OR (o.score = s.score AND (o.at < s.at OR (o.at = s.at AND o.player_id COLLATE "C" < s.player_id COLLATE "C"))))) AS ahead
       FROM ohmygame_scores s WHERE s.game_id = $1 AND s.board = $2 AND s.player_id = $3`,
      [gameId, board, playerId],
    );
    const row = rows[0];
    return row ? { score: row.score, at: Number(row.at), rank: Number(row.ahead) + 1, public: row.public } : undefined;
  }
  async touch(gameId: string, playerId: string, now: number) {
    await this.query(
      `INSERT INTO ohmygame_players VALUES ($1, $2, $3)
       ON CONFLICT (game_id, player_id) DO UPDATE SET last_seen = EXCLUDED.last_seen
       WHERE ohmygame_players.last_seen < EXCLUDED.last_seen`,
      [gameId, playerId, now],
    );
  }
  async mergeGuest(gameId: string, guestId: string, account: { playerId: string; name: string }, options: { maxKeys: number; now: number }) {
    await this.migrate();
    return this.transaction(async (client) => {
      // Acquire 64-bit advisory locks in deterministic sorted order so concurrent merges/writes never deadlock.
      await lockPlayerScope(client, gameId, [account.playerId, guestId]);
      const count = await client.query<{ count: string }>(
        "SELECT count(*) FROM ohmygame_saves WHERE game_id = $1 AND player_id = $2",
        [gameId, account.playerId],
      );
      const room = Math.max(0, options.maxKeys - Number(count.rows[0]!.count));
      const moved = await client.query<{ key: string }>(
        `INSERT INTO ohmygame_saves
         SELECT g.game_id, $3, g.key, g.value, g.bytes, 1, g.updated_at FROM ohmygame_saves g
         WHERE g.game_id = $1 AND g.player_id = $2
           AND NOT EXISTS (SELECT 1 FROM ohmygame_saves a WHERE a.game_id = $1 AND a.player_id = $3 AND a.key = g.key)
         ORDER BY g.key COLLATE "C" LIMIT $4
         RETURNING key`,
        [gameId, guestId, account.playerId, room],
      );
      // Only what moved leaves the guest: a save the account already had, or had no room
      // for, stays theirs.
      const keys = moved.rows.map((row) => row.key);
      await client.query("DELETE FROM ohmygame_saves WHERE game_id = $1 AND player_id = $2 AND key = ANY($3)", [gameId, guestId, keys]);
      const kept = await client.query<{ key: string }>(
        `SELECT key FROM ohmygame_saves WHERE game_id = $1 AND player_id = $2 ORDER BY key COLLATE "C"`,
        [gameId, guestId],
      );
      const { rows } = await client.query<{ board: string; score: number; at: string; rank_order: LeaderboardOrder; own_score: number | null; own_at: string | null }>(
        `SELECT g.board, g.score, g.at, b.rank_order, a.score AS own_score, a.at AS own_at
         FROM ohmygame_scores g
         JOIN ohmygame_boards b ON b.game_id = g.game_id AND b.board = g.board
         LEFT JOIN ohmygame_scores a ON a.game_id = g.game_id AND a.board = g.board AND a.player_id = $3
         WHERE g.game_id = $1 AND g.player_id = $2`,
        [gameId, guestId, account.playerId],
      );
      for (const row of rows) {
        const guest = { score: row.score, at: Number(row.at) };
        const own = row.own_score === null ? undefined : { score: row.own_score, at: Number(row.own_at) };
        const kept =
          !own ? guest
          : row.board.startsWith(MATCH_BOARD_PREFIX) ? { score: own.score + guest.score, at: Math.max(own.at, guest.at) }
          : better(row.rank_order, guest.score, own.score) ? guest
          : own;
        await client.query(
          `INSERT INTO ohmygame_scores VALUES ($1, $2, $3, $4, $5, $6, true)
           ON CONFLICT (game_id, board, player_id) DO UPDATE SET name = $4, score = $5, at = $6, public = true`,
          [gameId, row.board, account.playerId, account.name, kept.score, kept.at],
        );
      }
      await client.query("DELETE FROM ohmygame_scores WHERE game_id = $1 AND player_id = $2", [gameId, guestId]);
      // A guest who kept saves is still pruned by when they last played.
      if (!kept.rows.length) await client.query("DELETE FROM ohmygame_players WHERE game_id = $1 AND player_id = $2", [gameId, guestId]);
      return { saves: keys.length, scores: rows.length, kept: kept.rows.map((row) => row.key) };
    });
  }
  async deletePlayer(playerId: string) {
    await this.migrate();
    await this.transaction(async (client) => {
      for (const table of ["ohmygame_saves", "ohmygame_scores", "ohmygame_players"])
        await client.query(`DELETE FROM ${table} WHERE player_id = $1`, [playerId]);
    });
  }
  async prune(before: { guest: number; account: number }) {
    await this.migrate();
    await this.transaction(async (client) => {
      const { rows } = await client.query<{ game_id: string; player_id: string }>(
        `DELETE FROM ohmygame_players
         WHERE last_seen < GREATEST($1::bigint, $2::bigint)
           AND ((player_id LIKE 'guest:%' AND last_seen < $1::bigint)
             OR (player_id NOT LIKE 'guest:%' AND last_seen < $2::bigint))
         RETURNING game_id, player_id`,
        [before.guest, before.account],
      );
      if (!rows.length) return;
      const games = rows.map((row) => row.game_id);
      const players = rows.map((row) => row.player_id);
      for (const table of ["ohmygame_saves", "ohmygame_scores"])
        await client.query(
          `DELETE FROM ${table} t USING unnest($1::text[], $2::text[]) AS gone(game_id, player_id)
           WHERE t.game_id = gone.game_id AND t.player_id = gone.player_id`,
          [games, players],
        );
    });
  }
  async close() {
    if (this.ownsPool) await this.pool.end();
  }

  private async order(gameId: string, board: string): Promise<LeaderboardOrder | undefined> {
    const { rows } = await this.query<{ rank_order: LeaderboardOrder }>(
      "SELECT rank_order FROM ohmygame_boards WHERE game_id = $1 AND board = $2",
      [gameId, board],
    );
    return rows[0]?.rank_order;
  }
  private async query<Row extends pg.QueryResultRow>(text: string, values: unknown[]): Promise<pg.QueryResult<Row>> {
    await this.migrate();
    return this.pool.query<Row>(text, values);
  }
  private async transaction<T>(run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await run(client);
      await client.query("COMMIT");
      return result;
    } catch (cause) {
      await client.query("ROLLBACK").catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }
}

/** Acquires 64-bit transaction-scoped advisory locks in sorted order to avoid collisions and ABBA deadlocks. */
async function lockPlayerScope(client: pg.PoolClient, gameId: string, playerIds: string[]): Promise<void> {
  const unique = [...new Set(playerIds)];
  // Neither gameId ([A-Za-z0-9_-]) nor playerId ((account|guest):[A-Za-z0-9_-]) contains "/", and Postgres forbids chr(0).
  await client.query(
    `SELECT pg_advisory_xact_lock(lock_key)
     FROM (
       SELECT hashtextextended($1 || '/' || pid, 0) AS lock_key
       FROM unnest($2::text[]) AS pid
       ORDER BY lock_key ASC
     ) AS ordered`,
    [gameId, unique],
  );
}
