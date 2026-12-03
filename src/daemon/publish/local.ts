import type { GameArchive } from "./archive.js";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import yauzl, { type Entry, type ZipFile } from "yauzl";
import type { CommunityGame, ProjectState, PublishResult } from "../../shared/contracts.js";
import { LOCAL_DEBUG_ACCESS_TOKEN, LOCAL_DEBUG_USER } from "../../shared/local-debug.js";
import {
  COMMUNITY_COMMENT_MAX_LENGTH,
  type CommunityAuthor,
  type CommunityComment,
  type CommunityCommentPage,
  type CommunityGameStats,
  type CommunityGamesQuery,
  type CommunityProfile,
  type CreateCommunityCommentResult,
  type ManagedCommunityGame,
  PUBLISH_GAME_COVER_PATH,
} from "../../shared/publish-v1.js";
import { LoopbackFileServer } from "../loopback-file-server.js";
import { RemotePublishError } from "./client.js";

interface LocalPublishedGame {
  game: CommunityGame;
  firstListedAt: string;
  updatedAt: string;
  viewCount: number;
  liked: boolean;
  /** Newest first. */
  comments: CommunityComment[];
}

/** Development publications are snapshots served only for this daemon session. */
export class LocalPublisher {
  readonly #files = new LoopbackFileServer();
  readonly #games = new Map<string, LocalPublishedGame>();
  readonly #directories = new Map<string, { gameId: string; directory: string; token: string }>();
  #name = LOCAL_DEBUG_USER.name;

  /** Takes the artifact, or a function that builds it for the game's ID, as RemotePublisher does. */
  async publish(
    project: ProjectState,
    artifact: GameArchive | ((gameId: string) => Promise<GameArchive>),
    accessToken: string,
    metadata: { title: string; description?: string },
  ): Promise<PublishResult> {
    if (accessToken !== LOCAL_DEBUG_ACCESS_TOKEN) throw new RemotePublishError("Sign in with the local debug account", 401);
    const gameId = project.publication?.gameId.startsWith("local-") ? project.publication.gameId : `local-${randomUUID()}`;
    if (typeof artifact === "function") artifact = await artifact(gameId);
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-local-publish-"));
    let mount: { token: string; url: string } | undefined;
    try {
      await extractArtifact(artifact.file, directory);
      const deploymentId = `local-${randomUUID()}`;
      mount = await this.#files.mount(directory, () => {
        const current = this.#games.get(gameId);
        if (current?.game.deploymentId === deploymentId) current.viewCount += 1;
      });
      const playUrl = `${mount.url}index.html`;
      const cover = await readFile(path.join(directory, PUBLISH_GAME_COVER_PATH)).catch(() => undefined);
      const coverUrl = cover ? `${mount.url}${PUBLISH_GAME_COVER_PATH}` : undefined;
      const publishedAt = new Date().toISOString();
      const game = {
        id: gameId,
        title: metadata.title,
        description: metadata.description ?? "",
        deploymentId,
        playUrl,
        ...(coverUrl ? { coverUrl } : {}),
        publishedAt,
      };
      const previous = this.#games.get(gameId);
      this.#games.set(gameId, {
        game: { ...game, author: this.#author() },
        firstListedAt: previous?.firstListedAt ?? publishedAt,
        updatedAt: publishedAt,
        viewCount: previous?.viewCount ?? 0,
        liked: previous?.liked ?? false,
        comments: previous?.comments ?? [],
      });
      this.#directories.set(deploymentId, { gameId, directory, token: mount.token });
      return {
        game,
        deployment: {
          id: deploymentId,
          gameId,
          artifactSha256: artifact.sha256,
          versionUrl: playUrl,
          ...(coverUrl ? { coverUrl } : {}),
          publishedAt,
        },
      };
    } catch (cause) {
      if (mount) this.#files.unmount(mount.token);
      await rm(directory, { recursive: true, force: true });
      throw cause;
    }
  }

  async community(metrics = false, accessToken?: string, options: CommunityGamesQuery = {}): Promise<CommunityGame[]> {
    if (accessToken) this.#authorize(accessToken);
    return [...this.#games.values()].reverse()
      .filter(record => record.game.id !== options.excludeGameId)
      .slice(0, options.limit)
      .map(record => this.#publicGame(record, metrics));
  }

  async communityGame(gameId: string, metrics = false, accessToken?: string): Promise<CommunityGame> {
    if (accessToken) this.#authorize(accessToken);
    return this.#publicGame(this.#listedGame(gameId), metrics);
  }

  async profile(authorId: string, accessToken?: string): Promise<CommunityProfile> {
    if (accessToken) this.#authorize(accessToken);
    const records = [...this.#games.values()].reverse();
    if (authorId !== LOCAL_DEBUG_USER.id || !records.length) throw new RemotePublishError("Creator has no public games", 404);
    return this.#profile(records);
  }

  async accountProfile(accessToken: string): Promise<CommunityAuthor> {
    this.#authorize(accessToken);
    return this.#author();
  }

  /** Renames the debug account and its games here; the name lasts while the daemon runs. */
  async renameAccount(accessToken: string, displayName: string): Promise<CommunityAuthor> {
    this.#authorize(accessToken);
    this.#name = displayName;
    for (const record of this.#games.values()) record.game.author = this.#author();
    return this.#author();
  }

  #author(): CommunityAuthor {
    return { id: LOCAL_DEBUG_USER.id, displayName: this.#name };
  }

  async myGames(accessToken: string): Promise<CommunityProfile> {
    this.#authorize(accessToken);
    return this.#profile([...this.#games.values()].reverse());
  }

  async unpublish(gameId: string, accessToken: string): Promise<void> {
    this.#authorize(accessToken);
    this.#games.delete(gameId);
    for (const [deploymentId, deployment] of this.#directories) {
      if (deployment.gameId !== gameId) continue;
      this.#files.unmount(deployment.token);
      await rm(deployment.directory, { recursive: true, force: true });
      this.#directories.delete(deploymentId);
    }
  }

  async updateCommunityGame(gameId: string, accessToken: string, metadata: { title: string; description?: string }): Promise<void> {
    this.#authorize(accessToken);
    const record = this.#games.get(gameId);
    if (!record) throw new RemotePublishError("Local game not found", 404);
    record.game = { ...record.game, title: metadata.title.trim(), description: metadata.description?.trim() ?? "" };
    record.updatedAt = new Date().toISOString();
  }

  async setGameName(): Promise<never> {
    throw new RemotePublishError("Local games have no page names", 501);
  }

  async gameNameAvailability(): Promise<never> {
    throw new RemotePublishError("Local games have no page names", 501);
  }

  async setLike(gameId: string, accessToken: string | undefined, liked: boolean): Promise<CommunityGameStats> {
    // Likes need an account, as in Cloud.
    if (!accessToken) throw new RemotePublishError("Sign in to like games.", 401, "authentication_required");
    this.#authorize(accessToken);
    const record = this.#listedGame(gameId);
    record.liked = liked;
    return this.#stats(record);
  }

  /** One page holds every local comment. */
  async comments(gameId: string): Promise<CommunityCommentPage> {
    return { comments: structuredClone(this.#listedGame(gameId).comments) };
  }

  async addComment(gameId: string, accessToken: string, body: string): Promise<CreateCommunityCommentResult> {
    this.#authorize(accessToken);
    const record = this.#listedGame(gameId);
    const text = body.trim();
    if (!text || [...text].length > COMMUNITY_COMMENT_MAX_LENGTH)
      throw new RemotePublishError(`A comment must have 1 to ${COMMUNITY_COMMENT_MAX_LENGTH} characters`, 400, "validation_failed");
    const comment: CommunityComment = {
      id: randomUUID(), body: text, createdAt: new Date().toISOString(),
      author: this.#author(),
    };
    record.comments.unshift(comment);
    return { comment: structuredClone(comment), commentCount: record.comments.length };
  }

  async deleteComment(commentId: string, accessToken: string): Promise<void> {
    this.#authorize(accessToken);
    for (const record of this.#games.values()) {
      const index = record.comments.findIndex(comment => comment.id === commentId);
      if (index >= 0) { record.comments.splice(index, 1); return; }
    }
    throw new RemotePublishError("Comment not found", 404);
  }

  #listedGame(gameId: string): LocalPublishedGame {
    const record = this.#games.get(gameId);
    if (!record) throw new RemotePublishError("Local game not found", 404);
    return record;
  }

  #stats(record: LocalPublishedGame): CommunityGameStats {
    return { viewCount: record.viewCount, likeCount: record.liked ? 1 : 0,
      liked: record.liked, commentCount: record.comments.length };
  }

  #publicGame(record: LocalPublishedGame, metrics: boolean): CommunityGame {
    return { ...record.game, ...(metrics ? { stats: this.#stats(record), firstListedAt: record.firstListedAt } : {}) };
  }

  #profile(records: LocalPublishedGame[]): CommunityProfile {
    const games: ManagedCommunityGame[] = records.map(record => ({
      ...this.#publicGame(record, true), listingStatus: "listed", updatedAt: record.updatedAt,
    }));
    return { author: this.#author(),
      totalLikes: games.reduce((sum, game) => sum + (game.stats?.likeCount ?? 0), 0),
      games };
  }

  #authorize(accessToken: string): void {
    if (accessToken !== LOCAL_DEBUG_ACCESS_TOKEN) throw new RemotePublishError("Sign in with the local debug account", 401);
  }

  async communityGameCover(gameId: string, deploymentId: string, accessToken?: string): Promise<Buffer> {
    if (accessToken) this.#authorize(accessToken);
    if (!this.#games.has(gameId)) throw new RemotePublishError("Local cover not found", 404);
    const deployment = this.#directories.get(deploymentId);
    if (deployment?.gameId !== gameId) throw new RemotePublishError("Local cover not found", 404);
    return readFile(path.join(deployment.directory, PUBLISH_GAME_COVER_PATH)).catch(() => {
      throw new RemotePublishError("Local cover not found", 404);
    });
  }

  async close(): Promise<void> {
    await this.#files.close();
    await Promise.all([...this.#directories.values()].map(({ directory }) => rm(directory, { recursive: true, force: true })));
    this.#directories.clear();
    this.#games.clear();
  }
}

async function extractArtifact(file: string, directory: string): Promise<void> {
  const zip = await new Promise<ZipFile>((resolve, reject) => {
    yauzl.open(file, { autoClose: false, lazyEntries: true, validateEntrySizes: true }, (error, result) => {
      if (error || !result) reject(error ?? new Error("Invalid publish archive"));
      else resolve(result);
    });
  });
  try {
    while (true) {
      const entry = await nextEntry(zip);
      if (!entry) break;
      const target = path.resolve(directory, entry.fileName);
      const relative = path.relative(directory, target);
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error("Invalid publish archive path");
      }
      if (entry.fileName.endsWith("/")) {
        await mkdir(target, { recursive: true });
        continue;
      }
      await mkdir(path.dirname(target), { recursive: true });
      const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
        zip.openReadStream(entry, (error, result) => {
          if (error || !result) reject(error ?? new Error("Could not read publish archive"));
          else resolve(result);
        });
      });
      await pipeline(stream, createWriteStream(target, { flags: "wx" }));
    }
  } finally {
    const closed = once(zip, "close");
    zip.close();
    await closed;
  }
}

function nextEntry(zip: ZipFile): Promise<Entry | undefined> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { zip.off("entry", onEntry); zip.off("end", onEnd); zip.off("error", onError); };
    const onEntry = (entry: Entry) => { cleanup(); resolve(entry); };
    const onEnd = () => { cleanup(); resolve(undefined); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    zip.once("entry", onEntry); zip.once("end", onEnd); zip.once("error", onError); zip.readEntry();
  });
}
