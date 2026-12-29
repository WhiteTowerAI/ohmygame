// Copied from sdk/server/src/store.ts at 8dfa67abb by scripts/game-server.ts; don't edit, copy again.
import { DatabaseSync } from "node:sqlite";
import type {
  MultiplayerManifestConfig,
  MultiplayerSnapshot,
  TurnCommand,
  TurnCommandResult,
} from "@ohmygame/game-sdk/protocol";

export interface StoredMember {
  playerId: string;
  userId: string;
  banned?: boolean;
}
export interface StoredRoom {
  config: MultiplayerManifestConfig;
  snapshot: MultiplayerSnapshot;
  members: StoredMember[];
  inviteCodeHash: string;
  creationKeyHash: string;
  updatedAt: number;
  /** What each seat may see of the game, from the hosting player's rules; "" for a spectator. */
  views?: Record<string, Record<string, unknown>>;
}

/** Snapshot and command result commit together; retries survive process restarts. */
export class RoomStore {
  private readonly db: DatabaseSync;
  private readonly saveRoomStmt;
  private readonly saveCommandStmt;
  private readonly getResultStmt;
  private readonly listRoomsStmt;
  private readonly deleteRoomStmt;
  private readonly saveDeploymentStmt;
  private readonly listDeploymentsStmt;
  private readonly countDeploymentsStmt;

  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS commands (room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE, player_id TEXT NOT NULL, command_id TEXT NOT NULL, command TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY (room_id, player_id, command_id));
      CREATE TABLE IF NOT EXISTS deployments (room_type TEXT PRIMARY KEY, game_id TEXT NOT NULL, config TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS deployments_game_id ON deployments(game_id);`);
    this.saveRoomStmt = this.db.prepare("INSERT INTO rooms VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data");
    this.saveCommandStmt = this.db.prepare("INSERT INTO commands VALUES (?, ?, ?, ?, ?)");
    this.getResultStmt = this.db.prepare("SELECT result FROM commands WHERE room_id=? AND player_id=? AND command_id=?");
    this.listRoomsStmt = this.db.prepare("SELECT id, data FROM rooms");
    this.deleteRoomStmt = this.db.prepare("DELETE FROM rooms WHERE id=?");
    this.saveDeploymentStmt = this.db.prepare("INSERT INTO deployments VALUES (?, ?, ?) ON CONFLICT(room_type) DO NOTHING");
    this.listDeploymentsStmt = this.db.prepare("SELECT config FROM deployments");
    this.countDeploymentsStmt = this.db.prepare("SELECT count(*) AS n FROM deployments WHERE game_id = ?");
  }
  save(
    room: StoredRoom,
    command?: {
      playerId: string;
      value: TurnCommand;
      result: TurnCommandResult;
    },
  ): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.saveRoomStmt.run(room.snapshot.roomId, JSON.stringify(room));
      if (command)
        this.saveCommandStmt.run(
          room.snapshot.roomId,
          command.playerId,
          command.value.commandId,
          JSON.stringify(command.value),
          JSON.stringify(command.result),
        );
      this.db.exec("COMMIT");
    } catch (cause) {
      this.db.exec("ROLLBACK");
      throw cause;
    }
  }
  /** Records a rejected command result without rewriting the full room snapshot blob. */
  saveCommandResult(
    roomId: string,
    command: {
      playerId: string;
      value: TurnCommand;
      result: TurnCommandResult;
    },
  ): void {
    this.saveCommandStmt.run(
      roomId,
      command.playerId,
      command.value.commandId,
      JSON.stringify(command.value),
      JSON.stringify(command.result),
    );
  }
  result(
    roomId: string,
    playerId: string,
    commandId: string,
  ): TurnCommandResult | undefined {
    const row = this.getResultStmt.get(roomId, playerId, commandId);
    return row
      ? (JSON.parse(String(row.result)) as TurnCommandResult)
      : undefined;
  }
  rooms(): StoredRoom[] {
    return this.listRoomsStmt
      .all()
      .map((row) => JSON.parse(String(row.data)) as StoredRoom);
  }
  prune(before: number, excludeIds?: ReadonlySet<string>): void {
    const toDelete: string[] = [];
    for (const row of this.listRoomsStmt.all()) {
      const id = String(row.id);
      if (excludeIds?.has(id)) continue;
      try {
        const room = JSON.parse(String(row.data)) as StoredRoom;
        if (room.updatedAt < before) toDelete.push(id);
      } catch {
        // Never delete unreadable records during pruning.
      }
    }
    if (!toDelete.length) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of toDelete) this.deleteRoomStmt.run(id);
      this.db.exec("COMMIT");
    } catch (cause) {
      this.db.exec("ROLLBACK");
      throw cause;
    }
  }
  /** Deployments publishers registered, which outlive restarts like rooms do. */
  saveDeployment(roomType: string, config: MultiplayerManifestConfig): void {
    this.saveDeploymentStmt.run(roomType, config.gameId, JSON.stringify(config));
  }
  deployments(): MultiplayerManifestConfig[] {
    return this.listDeploymentsStmt.all().map((row) => JSON.parse(String(row.config)) as MultiplayerManifestConfig);
  }
  deploymentCount(gameId: string): number {
    return Number(this.countDeploymentsStmt.get(gameId)?.n ?? 0);
  }
  close(): void {
    this.db.close();
    // Bun's node:sqlite keeps a closed database's files open until its prepared statements
    // are collected, and Windows cannot delete files that are open. Node closes them at once.
    (globalThis as { Bun?: { gc(sync: boolean): void } }).Bun?.gc(true);
  }
}
